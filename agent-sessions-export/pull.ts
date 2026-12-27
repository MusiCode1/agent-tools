#!/usr/bin/env bun
/** Pull the existing pull-only wire streams into the central database. */
import type { Client, InStatement, InValue, Row } from "@libsql/client";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { MESSAGE_COLUMNS, SESSION_COLUMNS, isTextColumn, sqlBytes, sqlParameter } from "./columns";
import { dbTarget, openIndex } from "./connection";
import { INDEXED_ROLES, acquireWriterLock, hasWordsFts, indexMessage } from "./db";
import { REMOTE_TIMESTAMP, WRITE_BATCH_BYTES, WRITE_BATCH_ROWS, writeBatch } from "./write-batch";

import { ensureToolTrail, insertToolTrail, RETENTION_MS, TOOL_TRAIL_COLUMNS, toolTrailStart } from "./tool-trail";
import { redact } from "./redact";
import { keepMessage, keepSession } from "./message-filter";

const MARGIN_MS = 120_000;
const WIRE_TOOL_COLUMNS = [...TOOL_TRAIL_COLUMNS, "updated_at"];
const INDEX_MESSAGE_COLUMNS = MESSAGE_COLUMNS.filter(c => c !== "heavy");
type WireRow = Record<string, InValue>;
type Peer = { name: string; direction: string; machine: string; ssh: string[] };

function bytes(value: InValue): Buffer | undefined {
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}
const text = (value: InValue) => bytes(value)?.toString("utf8") ?? value;
function equals(left: InValue, right: InValue): boolean {
  if (left === right) return true;
  const a = bytes(left), b = bytes(right);
  return a !== undefined && b !== undefined && a.equals(b);
}
function id(value: InValue): string {
  const raw = bytes(value);
  const decoded = raw?.toString("utf8") ?? value;
  if (typeof decoded !== "string" || !decoded || decoded.includes("\0") || (raw && !raw.equals(Buffer.from(decoded)))) {
    throw new Error("invalid session or message ID in source stream");
  }
  return decoded;
}

function readRow(columns: string[], payload: unknown): WireRow {
  if (!Array.isArray(payload) || payload.length !== columns.length) throw new Error("invalid wire row");
  return Object.fromEntries(columns.map((column, i) => {
    const value = payload[i];
    if (column === "heavy" || value === null) return [column, null];
    if (!isTextColumn(column) && Number.isSafeInteger(value)) return [column, value];
    if (value && typeof value.bytes === "string" && isTextColumn(column)) {
      const decoded = Buffer.from(value.bytes, "base64");
      if (decoded.toString("base64") === value.bytes) return [column, decoded];
    }
    throw new Error(`invalid ${column} in source stream`);
  }));
}

async function existingRows(db: Client, table: string, columns: string[], key: string, ids: string[]) {
  const { rows } = await db.execute({
    sql: `SELECT ${sqlBytes(columns)} FROM ${table} WHERE ${key} IN (${ids.map(() => "?").join(",")})`,
    args: ids,
  });
  return new Map(rows.map(row => [id(row[key]), row]));
}

function sourceSession(row: WireRow, machine: string, old?: Row): InStatement {
  const previous = old && text(old.cli);
  const incoming = text(row.cli);
  const clis = new Set([previous, incoming]);
  if (old && (text(old.machine) !== machine || (previous !== incoming
      && !(clis.has("cursor") && clis.has("cursor-chats"))))) {
    throw new Error("session identity collision: " + id(row.session_id));
  }
  return {
    sql: `INSERT INTO sessions(${SESSION_COLUMNS.join(",")}) VALUES (${SESSION_COLUMNS.map(sqlParameter).join(",")})
          ON CONFLICT(session_id) DO UPDATE SET ${SESSION_COLUMNS.slice(1).map(col =>
            `${col}=COALESCE(excluded.${col}, ${col})`).join(",")}`,
    args: SESSION_COLUMNS.map(col => row[col]),
  };
}

function mergeExtra(old: InValue, incoming: InValue): InValue {
  if (old === null || incoming === null || equals(old, incoming)) return old ?? incoming;
  function merge(old: unknown, incoming: unknown): unknown {
    if (!old || !incoming || typeof old !== "object" || typeof incoming !== "object"
        || Array.isArray(old) || Array.isArray(incoming)) return old;
    const merged = new Map(Object.entries(old));
    let changed = false;
    for (const [key, value] of Object.entries(incoming)) {
      const previous = merged.get(key);
      const next = previous == null ? value : merge(previous, value);
      if (!merged.has(key) || next !== previous) {
        merged.set(key, next);
        changed = true;
      }
    }
    return changed ? Object.fromEntries(merged) : old;
  }
  try {
    const before = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes(old)));
    const fromSource = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes(incoming)));
    const after = merge(before, fromSource);
    if (after !== before) return Buffer.from(JSON.stringify(after));
  } catch { /* preserve opaque JSON bytes */ }
  return old;
}

function sourceMessage(row: WireRow, wordsFts: boolean, old?: Row): InStatement[] {
  const messageId = id(row.id);
  if (!old) {
    const statements: InStatement[] = [{
      sql: `INSERT INTO messages(${INDEX_MESSAGE_COLUMNS.join(",")})
            VALUES (${INDEX_MESSAGE_COLUMNS.slice(0, -1).map(sqlParameter).join(",")}, ${REMOTE_TIMESTAMP})`,
      args: INDEX_MESSAGE_COLUMNS.slice(0, -1).map(col => row[col]),
    }];
    if (INDEXED_ROLES.has(String(text(row.role)))) {
      statements.push(...indexMessage(messageId, wordsFts, false));
    }
    return statements;
  }
  const differing = ["content_hash", "session_id", "seq", "role", "text"].filter(col => !equals(row[col], old[col]));
  const roleVariant = differing.length === 1 && differing[0] === "role"
    && text(old.role) === "agent" && text(row.role) === "assistant";
  if (differing.length && !roleVariant) {
    throw new Error(`message identity/content collision: ${messageId} (${differing.join(",")})`);
  }
  const extra = mergeExtra(old.extra, row.extra);
  if ((old.model === null && row.model !== null) || (old.ts === null && row.ts !== null)
      || (old.parent_id === null && row.parent_id !== null) || !equals(old.extra, extra)) {
    return [{
      sql: `UPDATE messages SET model = COALESCE(model, CAST(? AS TEXT)),
            ts = COALESCE(ts, ?), parent_id = COALESCE(parent_id, CAST(? AS TEXT)),
            extra = CAST(? AS TEXT), updated_at = ${REMOTE_TIMESTAMP} WHERE id = ?`,
      args: [row.model, row.ts, row.parent_id, extra, messageId],
    }];
  }
  return [];
}

export async function importSource(index: Client, peer: Peer, since: number) {
  const wordsFts = await hasWordsFts(index);
  const trailStart = toolTrailStart();
  const oldest = trailStart === undefined ? undefined : Math.max(trailStart, Date.now() - RETENTION_MS);
  if (oldest !== undefined) await ensureToolTrail(index, false);
  // The source command and wire format are the same as the legacy pull.
  const proc = Bun.spawn([...peer.ssh, `export --since ${since}`], {
    stdin: "ignore", stdout: "pipe", stderr: "inherit",
  });
  const reader = createInterface({ input: Readable.from(proc.stdout), crlfDelay: Infinity });
  try {
    const hash = createHash("sha256");
    const seenSessions = new Map<string, boolean>();
    const counts = { session: 0, message: 0, tool: 0 };
    let maxTime = since;
    let footer: Record<string, unknown> | undefined;
    let sessions: WireRow[] = [], messages: WireRow[] = [], tools: InStatement[] = [];
    let batchBytes = 0;
    async function flush() {
      if (sessions.length) {
        const old = await existingRows(index, "sessions", ["session_id", "machine", "cli"], "session_id",
          sessions.map(row => id(row.session_id)));
        await index.batch(sessions.map(row => sourceSession(row, peer.machine, old.get(id(row.session_id)))), "write");
      }
      if (messages.length) {
        const old = await existingRows(index, "messages", INDEX_MESSAGE_COLUMNS, "id",
          messages.map(row => id(row.id)));
        const statements = messages.flatMap(row => sourceMessage(row, wordsFts, old.get(id(row.id))));
        if (statements.length) await writeBatch(index, statements, true);
      }
      if (tools.length) await index.batch(tools, "write");
      sessions = [];
      messages = [];
      tools = [];
      batchBytes = 0;
    }

    for await (const line of reader) {
      if (footer) throw new Error("data after source footer");
      const [kind, payload] = JSON.parse(line);
      if (kind === "end") {
        if (!payload || payload.machine !== peer.machine || payload.since !== since
            || payload.sessions !== counts.session || payload.messages !== counts.message
            || (payload.tools ?? 0) !== counts.tool
            || payload.max_updated_at !== maxTime || payload.sha256 !== hash.digest("hex")) {
          throw new Error("invalid source footer, counts, or checksum");
        }
        footer = payload;
        continue;
      }
      if (kind !== "session" && kind !== "message" && kind !== "tool") throw new Error("unknown source record");
      hash.update(line + "\n");
      counts[kind]++;
      const row = readRow(kind === "session" ? SESSION_COLUMNS : kind === "message" ? MESSAGE_COLUMNS : WIRE_TOOL_COLUMNS, payload);
      if (batchBytes + Buffer.byteLength(line) > WRITE_BATCH_BYTES || sessions.length + messages.length + tools.length >= WRITE_BATCH_ROWS) {
        await flush();
      }
      batchBytes += Buffer.byteLength(line);
      if (kind === "session") {
        if (text(row.machine) !== peer.machine) throw new Error("source stream contains another machine");
        const sessionId = id(row.session_id);
        if (seenSessions.has(sessionId) || counts.message || counts.tool) throw new Error("duplicate or late session in source stream");
        const keep = keepSession(text(row.title));
        seenSessions.set(sessionId, keep);
        if (keep) sessions.push(row);
      } else {
        const rowId = id(row.id);
        if ((since >= 0 && (typeof row.updated_at !== "number" || row.updated_at <= since))
            || (typeof row.updated_at === "number" && row.updated_at < 0)) {
          throw new Error("message timestamp outside source cursor range");
        }
        const sessionId = id(row.session_id);
        const keep = seenSessions.get(sessionId);
        if (keep === undefined) throw new Error("message without an owning source session");
        maxTime = Math.max(maxTime, Number(row.updated_at ?? since));
        if (kind === "tool") {
          const tool = text(row.tool), summary = text(row.summary);
          if (typeof row.seq !== "number" || row.seq < 0 || typeof row.ts !== "number"
              || typeof tool !== "string" || !tool || [...tool].length > 100
              || typeof summary !== "string" || [...summary].length > 200) {
            throw new Error("invalid tool trail record in source stream");
          }
          if (keep && oldest !== undefined && row.ts >= oldest) {
            tools.push(insertToolTrail(rowId, sessionId, row.seq, row.ts,
              { tool: [...redact(tool)].slice(0, 100).join(""), summary: [...redact(summary)].slice(0, 200).join("") }));
          }
        } else {
          if (counts.tool) throw new Error("message after tool trail in source stream");
          const body = text(row.text);
          if (keep && typeof body === "string" && keepMessage(text(row.role), body)) messages.push(row);
        }
      }
    }
    const rc = await proc.exited;
    if (rc !== 0 || !footer) throw new Error(`source export incomplete (exit ${rc})`);
    await flush();
    return { ...counts, maxTime };
  } catch (error) {
    if (proc.exitCode === null) proc.kill();
    await proc.exited;
    throw error;
  } finally { reader.close(); }
}

async function main() {
  const [flag, peerName, ...extra] = process.argv.slice(2);
  if (flag !== "--peer" || !peerName || extra.length) throw new Error("usage: bun pull.ts --peer NAME");
  const home = homedir();
  const configRoot = join(home, ".config", "agent-sessions");
  const peers = JSON.parse(readFileSync(process.env.AGENT_SESSIONS_SYNC_CONFIG
    ?? join(configRoot, "sync.json"), "utf8")).peers as Peer[];
  const matching = peers.filter(p => p.name === peerName);
  const [peer] = matching;
  if (matching.length !== 1 || typeof peer.machine !== "string" || !peer.machine || peer.direction !== "pull"
      || !Array.isArray(peer.ssh) || !peer.ssh.length || !peer.ssh.every(arg => typeof arg === "string" && arg)) {
    throw new Error(`expected a single ${peerName} peer with a machine, direction=pull and an SSH command array`);
  }
  const own = JSON.parse(readFileSync(process.env.AGENT_SESSIONS_CONFIG
    ?? join(configRoot, "config.json"), "utf8")).machine;
  const writerMachine = process.env.AGENT_SESSIONS_WRITER_MACHINE;
  if (typeof own !== "string" || !own || (writerMachine && own !== writerMachine)) {
    throw new Error("central pull requires the configured writer machine");
  }
  const machine = peer.machine;
  if (own === machine) throw new Error("central pull requires a different source machine");
  const target = dbTarget();
  if (target.path !== undefined) throw new Error("central pull requires a server SESSIONS_DB_URL");
  const key = `sync:pulled:${machine}`;
  const release = acquireWriterLock(join(home, ".local", "state", "agent-sessions", "sync", "central-pull"));
  try {
    const index = openIndex(target);
    try {
      const current = await index.execute({ sql: "SELECT value FROM export_state WHERE key = ?", args: [key] });
      const since = Number(current.rows[0]?.value ?? -1);
      if (!Number.isSafeInteger(since) || since < -1) throw new Error("invalid source cursor");
      const stats = await importSource(index, peer, since);
      const next = Math.max(since, stats.maxTime - MARGIN_MS);
      await index.execute({
        sql: `INSERT INTO export_state(key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value
              WHERE CAST(excluded.value AS INTEGER) > CAST(export_state.value AS INTEGER)`,
        args: [key, String(next)],
      });
      console.log(JSON.stringify({ machine, ...stats, since, next }));
    } finally { index.close(); }
  } finally { release(); }
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    console.error(`sessions pull: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
