#!/usr/bin/env bun
/**
 * sessions-scrub — הסתרת סודות שכבר נמצאים במסד הסשנים.
 *
 *   bun scrub.ts scan  [--db PATH] [--out FILE] [--gitleaks] [--no-heavy]
 *   bun scrub.ts apply [--db PATH] [--out FILE] [--no-heavy] [--apply --writers-stopped]
 *                      [--optimize-fts] [--vacuum]
 *
 * scan קורא בלבד וכותב דוח בלי ערכים. apply בלי --apply הוא ריצת ניסיון:
 * הוא מחשב את אותו דוח, ובנוסף את שינויי המזהים שיבוצעו.
 * המסד נבחר כמו ב-agent-sessions-export: --db, ‏SESSIONS_DB_URL, ‏AGENT_SESSIONS_DB,
 * או db_path בקונפיג. בשרת, heavy נקרא דרך SESSIONS_DB_HEAVY_URL.
 */
import type { Client, InStatement, InValue } from "@libsql/client";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dbTarget, openHeavy, openIndex, openReadIndex, type DbTarget } from "../agent-sessions-export/connection";
import { INDEXED_ROLES, acquireWriterLock } from "../agent-sessions-export/db";
import { REMOTE_TIMESTAMP, WRITE_BATCH_BYTES, writeBatch } from "../agent-sessions-export/write-batch";
import { redact, redactJsonText, type Finding } from "../agent-sessions-export/redact";
import { decodeWtf8, planMessage, redactHeavyBlob, type FieldFinding, type MessagePlan, type MessageRow, type SessionInfo } from "./core";

// ── ארגומנטים ────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const command = argv[0];
const flag = (name: string) => argv.includes(name);
const option = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith(name + "="))?.slice(name.length + 1);
};
if (command !== "scan" && command !== "apply") {
  console.error("Usage: scrub.ts scan|apply [--db PATH] [--out FILE] [--gitleaks] [--no-heavy] [--apply --writers-stopped] [--optimize-fts] [--vacuum]");
  process.exit(2);
}
const write = command === "apply" && flag("--apply");
if (write && !flag("--writers-stopped") && option("--db") === undefined && process.env.SESSIONS_DB_URL) {
  console.error("apply --apply on the server requires --writers-stopped: stop the write timers and take a backup first");
  process.exit(2);
}

const STATE_DIR = process.env.SESSIONS_SCRUB_STATE ?? join(homedir(), ".local", "state", "sessions-scrub");
mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
chmodSync(STATE_DIR, 0o700);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");

const target: DbTarget = dbTarget(option("--db"));
const isServer = target.path === undefined;
const dbLabel = target.path ?? target.url;
const release = write && target.path ? acquireWriterLock(target.path) : () => {};
const index: Client = write ? openIndex(target) : await openReadIndex(target);
const heavyClient: Client | undefined = isServer && !flag("--no-heavy") && process.env.SESSIONS_DB_HEAVY_URL
  ? openHeavy(target as Exclude<DbTarget, { path: string }>) : undefined;
if (target.path && write) await index.execute("PRAGMA secure_delete=ON");

// ── קריאה במנות, עם הקטנה כשהתשובה גדולה מדי ─────────────────────────────
const TOO_LARGE = /RESPONSE_TOO_LARGE|too large|exceeds/i;
const TRANSIENT = /SERVER_ERROR|HTTP status 5\d\d|fetch failed|ECONNRESET|ETIMEDOUT|socket/i;

async function pages<T>(fetch: (after: T | null, limit: number) => Promise<{ rows: Record<string, unknown>[]; last: T | null }>,
                        onRows: (rows: Record<string, unknown>[]) => Promise<void>, start = 500): Promise<void> {
  let after: T | null = null;
  let limit = start;
  let failures = 0;
  for (;;) {
    let page;
    try { page = await fetch(after, limit); failures = 0; }
    catch (error) {
      const msg = String(error);
      if (limit > 1 && TOO_LARGE.test(msg)) { limit = Math.max(1, limit >> 1); continue; }
      // שגיאת שרת או רשת: מקטינים את המנה ומנסים שוב, עד 6 פעמים ברצף
      if (TRANSIENT.test(msg) && ++failures <= 6) {
        console.error(`retry ${failures} after error (limit ${limit}): ${msg.slice(0, 120)}`);
        limit = Math.max(1, limit >> 1);
        await Bun.sleep(1000 * 2 ** (failures - 1));
        continue;
      }
      throw error;
    }
    if (!page.rows.length) return;
    await onRows(page.rows);
    after = page.last;
    if (limit < start) limit = Math.min(start, limit * 2);
  }
}

/** ערך גדול מדי לתשובה אחת נקרא בחלקים, כמו ב-dump.ts. */
async function readChunked(db: Client, table: string, column: string, key: string, value: InValue,
                           asText: boolean): Promise<string | Uint8Array> {
  const len = Number((await db.execute({ sql: `SELECT length(${column}) AS n FROM ${table} WHERE ${key} = ?`, args: [value] })).rows[0]?.n ?? 0);
  const step = 512 * 1024;
  const parts: (string | Uint8Array)[] = [];
  for (let off = 1; off <= len; off += step) {
    const r = await db.execute({ sql: `SELECT substr(${column}, ?, ?) AS d FROM ${table} WHERE ${key} = ?`, args: [off, step, value] });
    parts.push(r.rows[0]?.d as string | Uint8Array);
  }
  if (asText) return (parts as string[]).join("");
  return Buffer.concat((parts as Uint8Array[]).map((p) => Buffer.from(p)));
}

// ── סשנים ─────────────────────────────────────────────────────────────────
const sessions = new Map<string, SessionInfo>();
await pages<string>(async (after, limit) => {
  const r = await index.execute({
    sql: `SELECT session_id, machine, cli, project, started_at FROM sessions
          ${after === null ? "" : "WHERE session_id > ?"} ORDER BY session_id LIMIT ?`,
    args: after === null ? [limit] : [after, limit],
  });
  return { rows: r.rows as Record<string, unknown>[], last: r.rows.length ? String(r.rows[r.rows.length - 1].session_id) : null };
}, async (rows) => {
  for (const r of rows) sessions.set(String(r.session_id), {
    machine: String(r.machine ?? ""), cli: String(r.cli ?? ""),
    project: r.project == null ? null : String(r.project),
    started_at: r.started_at == null ? null : Number(r.started_at),
  });
}, 2000);

// ── דוח ───────────────────────────────────────────────────────────────────
type FpEntry = { rule: string; count: number; sessions: Set<string>; machines: Set<string>; labels: Set<string>; first: number | null; last: number | null };
const report = {
  db: dbLabel, command, write, started: new Date().toISOString(),
  rows_scanned: 0, rows_affected: 0, skipped_lone_surrogate: 0, skipped_rows: [] as number[], heavy_scanned: 0, heavy_parts: 0, heavy_affected: 0, heavy_unreadable: 0,
  sessions_affected: 0, id_changes: 0, id_unresolved: 0, duplicates_removed: 0, fts_skipped_not_indexed: 0,
  by_rule: {} as Record<string, number>,
  by_field: {} as Record<string, number>,
  by_machine: {} as Record<string, number>,
  gitleaks: null as null | { by_rule: Record<string, number>; sessions: number },
};
const fps = new Map<string, FpEntry>();
// לכל תווית (שם משתנה, scheme://user): כמה פעמים ובכמה סשנים. כולל סיסמאות, שאין להן טביעה
const labels = new Map<string, { rule: string; count: number; sessions: Set<string>; machines: Set<string> }>();
const affectedSessions = new Map<string, { rules: Set<string>; count: number }>();

function record(findings: FieldFinding[], sessionId: string | null, ts: number | null) {
  const s = sessionId ? sessions.get(sessionId) : undefined;
  for (const f of findings) {
    report.by_rule[f.rule] = (report.by_rule[f.rule] ?? 0) + 1;
    report.by_field[f.field] = (report.by_field[f.field] ?? 0) + 1;
    const m = s?.machine ?? "?";
    report.by_machine[m] = (report.by_machine[m] ?? 0) + 1;
    if (sessionId) {
      const a = affectedSessions.get(sessionId) ?? { rules: new Set(), count: 0 };
      a.rules.add(f.rule); a.count++;
      affectedSessions.set(sessionId, a);
    }
    if (f.label) {
      const key = `${f.rule}\t${f.label}`;
      const l = labels.get(key) ?? { rule: f.rule, count: 0, sessions: new Set(), machines: new Set() };
      l.count++;
      if (sessionId) l.sessions.add(sessionId);
      if (s) l.machines.add(s.machine);
      labels.set(key, l);
    }
    if (f.fingerprint) {
      const e = fps.get(f.fingerprint) ?? { rule: f.rule, count: 0, sessions: new Set(), machines: new Set(), labels: new Set(), first: null, last: null };
      e.count++;
      if (f.label) e.labels.add(f.label);
      if (sessionId) e.sessions.add(sessionId);
      if (s) e.machines.add(s.machine);
      if (ts != null) { e.first = e.first == null ? ts : Math.min(e.first, ts); e.last = e.last == null ? ts : Math.max(e.last, ts); }
      fps.set(f.fingerprint, e);
    }
  }
}

// ── gitleaks: מה שהכללים שלנו מפספסים ─────────────────────────────────────
const gitleaksOn = flag("--gitleaks");
const gitleaksByRule: Record<string, number> = {};
const gitleaksSessions = new Set<string>();
let glChunk: string[] = [];
let glOwners: { line: number; session: string }[] = [];
let glLines = 0;
let glBytes = 0;

function gitleaksFlush() {
  if (!glChunk.length) return;
  const reportPath = join(STATE_DIR, `gitleaks-${process.pid}.json`);
  const r = spawnSync("gitleaks", ["stdin", "--no-banner", "--redact", "--exit-code", "0", "--log-level", "error",
    "--report-format", "json", "--report-path", reportPath], { input: glChunk.join(""), maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`gitleaks failed: ${r.stderr?.toString().slice(0, 300)}`);
  const found = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, "utf8")) as { RuleID: string; StartLine: number }[] : [];
  rmSync(reportPath, { force: true });
  for (const f of found) {
    gitleaksByRule[f.RuleID] = (gitleaksByRule[f.RuleID] ?? 0) + 1;
    let lo = 0, hi = glOwners.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (glOwners[mid].line <= f.StartLine) lo = mid; else hi = mid - 1; }
    if (glOwners[lo]) gitleaksSessions.add(glOwners[lo].session);
  }
  glChunk = []; glOwners = []; glLines = 0; glBytes = 0;
}

function gitleaksFeed(text: string, session: string) {
  if (!gitleaksOn || !text) return;
  glOwners.push({ line: glLines + 1, session });
  const piece = text.endsWith("\n") ? text : text + "\n";
  glChunk.push(piece);
  glLines += (piece.match(/\n/g) ?? []).length;
  glBytes += piece.length;
  if (glBytes > 32 * 1024 * 1024) gitleaksFlush();
}

// ── יומן שינויי מזהים: מאפשר להריץ שוב את שלב heavy אחרי הפסקה ───────────
const journalPath = join(STATE_DIR, `journal-${stamp}.jsonl`);
function journal(entry: { old: string; new: string; dup?: boolean }) {
  if (!write) return;
  appendFileSync(journalPath, JSON.stringify({ db: dbLabel, ...entry }) + "\n", { mode: 0o600 });
}
function loadIdMoves(): Map<string, { new: string; dup: boolean }> {
  const moves = new Map<string, { new: string; dup: boolean }>();
  for (const name of readdirSync(STATE_DIR).filter((n) => n.startsWith("journal-")).sort()) {
    for (const line of readFileSync(join(STATE_DIR, name), "utf8").split("\n")) {
      if (!line) continue;
      const e = JSON.parse(line);
      if (e.db === dbLabel) moves.set(e.old, { new: e.new, dup: !!e.dup });
    }
  }
  return moves;
}

// ── שלב 0: תנאים לכתיבה ───────────────────────────────────────────────────
const hasHeavyColumn = (await index.execute("SELECT * FROM messages LIMIT 0")).columns.includes("heavy");
const hasDocsize = (await index.execute("SELECT name FROM sqlite_master WHERE name = 'messages_fts_docsize'")).rows.length > 0;
// אינדקס מילים (unicode61) לצד ה-trigram; גם הוא external content על messages
const hasWords = (await index.execute("SELECT name FROM sqlite_master WHERE name = 'messages_words_fts_docsize'")).rows.length > 0;
// heavy גדול נשמר בחלקים: הורה ריק ב-message_heavy ושורות ב-message_heavy_parts
const hasParts = heavyClient
  ? (await heavyClient.execute("SELECT name FROM sqlite_master WHERE name = 'message_heavy_parts'")).rows.length > 0 : false;
if (write) {
  const pending = await index.execute("SELECT count(*) AS n FROM export_state WHERE key LIKE 'sessions:pending_heavy:%'");
  if (Number(pending.rows[0]?.n ?? 0) > 0) {
    console.error("open pending_heavy receipts: finish the export cycle before scrubbing");
    process.exit(3);
  }
}

// ── שלב 1: הודעות ─────────────────────────────────────────────────────────
const BIG = 1024 * 1024;
// טקסט נקרא כ-BLOB: ערך שאינו UTF-8 תקין (surrogate בודד) מפיל את הלקוח המקומי ומחזיר 500 מ-sqld
const textCol = (c: string) =>
  `length(CAST(${c} AS BLOB)) AS ${c}_n, CASE WHEN length(CAST(${c} AS BLOB)) > ${BIG} THEN NULL ELSE CAST(${c} AS BLOB) END AS ${c}`;
function asText(v: unknown, onLone?: () => void): string | null {
  if (v == null) return null;
  if (typeof v === "string") return v;
  const d = decodeWtf8(v instanceof Uint8Array ? v : new Uint8Array(v as ArrayBuffer));
  if (d.loneSurrogates) onLone?.();
  return d.text;
}
const cols = `rowid AS rid, id, content_hash, session_id, seq, role, ts,
  ${textCol("text")}, ${textCol("extra")}
  ${hasHeavyColumn ? `, length(heavy) AS heavy_n, CASE WHEN length(heavy) > ${BIG} THEN NULL ELSE heavy END AS heavy` : ""}`;

async function inIndex(table: string, rid: number): Promise<boolean> {
  return (await index.execute({ sql: `SELECT 1 FROM ${table}_docsize WHERE id = ?`, args: [rid] })).rows.length > 0;
}

async function applyMessage(row: MessageRow, plan: MessagePlan): Promise<void> {
  const statements: InStatement[] = [];
  // החברות באינדקס נבדקת בפועל: מחיקה מ-external content עם טקסט שלא אונדקס משבשת אותו
  const indexed = hasDocsize && plan.text !== undefined && await inIndex("messages_fts", row.rid);
  const indexedWords = hasWords && plan.text !== undefined && await inIndex("messages_words_fts", row.rid);
  if (plan.text !== undefined && INDEXED_ROLES.has(row.role) && !indexed) report.fts_skipped_not_indexed++;
  const unindex = () => {
    if (indexed) statements.push({ sql: "INSERT INTO messages_fts(messages_fts, rowid, text) VALUES('delete', ?, ?)", args: [row.rid, row.text] });
    if (indexedWords) statements.push({ sql: "INSERT INTO messages_words_fts(messages_words_fts, rowid, text) VALUES('delete', ?, ?)", args: [row.rid, row.text] });
  };

  let targetId = plan.newId ?? row.id;
  if (plan.newId && plan.newId !== row.id) {
    const clash = await index.execute({ sql: "SELECT rowid AS rid FROM messages WHERE id = ?", args: [plan.newId] });
    if (clash.rows.length) {
      // ייצוא חוזר עם הכללים החדשים כבר הכניס את הגרסה הנקייה: מוחקים את הישנה
      journal({ old: row.id, new: plan.newId, dup: true });
      unindex();
      statements.push({ sql: "DELETE FROM messages WHERE rowid = ? AND id = ?", args: [row.rid, row.id] });
      await writeBatch(index, undefined, statements, [], true);
      report.duplicates_removed++;
      return;
    }
    journal({ old: row.id, new: plan.newId });
    report.id_changes++;
  } else {
    targetId = row.id;
  }

  unindex();
  const sets = ["id = ?", `updated_at = ${REMOTE_TIMESTAMP}`];
  const args: InValue[] = [targetId];
  if (plan.text !== undefined) { sets.push("text = ?", "content_hash = ?"); args.push(plan.text, plan.contentHash!); }
  if (plan.extra !== undefined) { sets.push("extra = ?"); args.push(plan.extra); }
  if (plan.heavy !== undefined && hasHeavyColumn) { sets.push("heavy = ?"); args.push(plan.heavy); }
  statements.push({ sql: `UPDATE messages SET ${sets.join(", ")} WHERE rowid = ? AND id = ?`, args: [...args, row.rid, row.id] });
  if (indexed) statements.push({ sql: "INSERT INTO messages_fts(rowid, text) VALUES(?, ?)", args: [row.rid, plan.text!] });
  if (indexedWords) statements.push({ sql: "INSERT INTO messages_words_fts(rowid, text) VALUES(?, ?)", args: [row.rid, plan.text!] });
  await writeBatch(index, undefined, statements, [], true);
}

await pages<number>(async (after, limit) => {
  const r = await index.execute({ sql: `SELECT ${cols} FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?`, args: [after ?? 0, limit] });
  return { rows: r.rows as Record<string, unknown>[], last: r.rows.length ? Number(r.rows[r.rows.length - 1].rid) : null };
}, async (rows) => {
  for (const r0 of rows) {
    const raw: Record<string, unknown> = { ...r0 };
    // ערך גדול מדי לתשובה אחת נקרא בחלקים
    if (raw.text == null && Number(raw.text_n) > 0) raw.text = await readChunked(index, "messages", "CAST(text AS BLOB)", "rowid", Number(raw.rid), false);
    if (raw.extra == null && Number(raw.extra_n) > 0) raw.extra = await readChunked(index, "messages", "CAST(extra AS BLOB)", "rowid", Number(raw.rid), false);
    if (hasHeavyColumn && raw.heavy == null && Number(raw.heavy_n) > 0) raw.heavy = await readChunked(index, "messages", "heavy", "rowid", Number(raw.rid), false);
    let lone = false;
    const text = asText(raw.text, () => { lone = true; }) ?? "";
    const extra = asText(raw.extra, () => { lone = true; });
    const row: MessageRow = {
      rid: Number(raw.rid), id: String(raw.id), content_hash: String(raw.content_hash),
      session_id: String(raw.session_id ?? ""), seq: Number(raw.seq ?? 0), role: String(raw.role ?? ""),
      text, extra,
      heavy: hasHeavyColumn && raw.heavy != null ? Buffer.from(raw.heavy as Uint8Array) : null,
    };
    report.rows_scanned++;
    const s = sessions.get(row.session_id);
    const plan = planMessage(row, s);
    if (plan.changed) {
      report.rows_affected++;
      if (plan.idUnresolved) report.id_unresolved++;
      record(plan.findings, row.session_id, raw.ts != null ? Number(raw.ts) : s?.started_at ?? null);
      // surrogate בודד: כתיבה חוזרת עלולה לשנות בתים ולשבור את מחיקת ה-FTS. נשאר לטיפול ידני
      if (lone) { report.skipped_lone_surrogate++; report.skipped_rows.push(row.rid); }
      else if (write) await applyMessage(row, plan);
      else if (plan.newId && plan.newId !== row.id) report.id_changes++;
    }
    gitleaksFeed(plan.text ?? row.text, row.session_id);
  }
  if (report.rows_scanned % 50000 < rows.length) console.error(`messages: ${report.rows_scanned}`);
}, 300);

// ── שלב 2: סשנים (כותרת ו-meta) ───────────────────────────────────────────
await pages<string>(async (after, limit) => {
  const r = await index.execute({
    sql: `SELECT session_id, CAST(title AS BLOB) AS title, CAST(meta AS BLOB) AS meta FROM sessions ${after === null ? "" : "WHERE session_id > ?"} ORDER BY session_id LIMIT ?`,
    args: after === null ? [limit] : [after, limit],
  });
  return { rows: r.rows as Record<string, unknown>[], last: r.rows.length ? String(r.rows[r.rows.length - 1].session_id) : null };
}, async (rows) => {
  for (const r of rows) {
    const sid = String(r.session_id);
    const found: FieldFinding[] = [];
    const t: Finding[] = [], m: Finding[] = [];
    let lone = false;
    const rawTitle = asText(r.title, () => { lone = true; }), rawMeta = asText(r.meta, () => { lone = true; });
    const title = rawTitle == null ? null : redact(rawTitle, undefined, t);
    const meta = rawMeta == null ? null : redactJsonText(rawMeta, undefined, m) ?? redact(rawMeta, undefined, m);
    found.push(...t.map((f) => ({ ...f, field: "title" as const })), ...m.map((f) => ({ ...f, field: "meta" as const })));
    if (!found.length) continue;
    record(found, sid, sessions.get(sid)?.started_at ?? null);
    if (lone) { report.skipped_lone_surrogate++; continue; }
    if (write) await index.execute({ sql: "UPDATE sessions SET title = ?, meta = ? WHERE session_id = ?", args: [title, meta, sid] });
  }
}, 500);

// ── שלב 3: heavy בשרת (namespace נפרד) ───────────────────────────────────
/** קורא heavy שנשמר בחלקים, חלק אחד בכל תשובה, ומאמת רצף וגודל כמו dump.ts. */
async function readHeavyParts(id: string): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let total = 0, bytes = 0;
  for (let part = 0; ; part++) {
    const { rows: [row] } = await heavyClient!.execute({
      sql: "SELECT part, total_bytes, data FROM message_heavy_parts WHERE message_id = ? AND part >= ? ORDER BY part LIMIT 1",
      args: [id, part],
    });
    if (!row) break;
    const size = Number(row.total_bytes);
    const data = Buffer.from(row.data as ArrayBuffer);
    if (Number(row.part) !== part || (part > 0 && size !== total) || !data.byteLength || bytes + data.byteLength > size) {
      throw new Error(`invalid heavy parts for message ${id}`);
    }
    total = size; bytes += data.byteLength; chunks.push(data);
  }
  if (!chunks.length) return undefined;
  if (bytes !== total) throw new Error(`incomplete heavy parts for message ${id}`);
  return Buffer.concat(chunks, total);
}

/** כותב heavy כמו write-batch.ts: עד WRITE_BATCH_BYTES בשורה, ומעליו הורה ריק וחלקים. */
async function writeHeavy(id: string, blob: Uint8Array) {
  if (!heavyClient) return;
  const tx = await heavyClient.transaction("write");
  try {
    if (hasParts) await tx.execute({ sql: "DELETE FROM message_heavy_parts WHERE message_id = ?", args: [id] });
    if (blob.byteLength <= WRITE_BATCH_BYTES) {
      await tx.execute({ sql: "INSERT OR REPLACE INTO message_heavy(message_id, heavy) VALUES (?, ?)", args: [id, blob] });
    } else {
      await tx.execute({ sql: "INSERT OR REPLACE INTO message_heavy(message_id, heavy) VALUES (?, X'')", args: [id] });
      for (let off = 0, part = 0; off < blob.byteLength; off += WRITE_BATCH_BYTES, part++) {
        const data = blob.subarray(off, off + WRITE_BATCH_BYTES);
        await tx.execute(hasParts
          ? { sql: "INSERT INTO message_heavy_parts(message_id, part, total_bytes, data) VALUES (?, ?, ?, ?)", args: [id, part, blob.byteLength, data] }
          : { sql: "UPDATE message_heavy SET heavy = CAST(heavy || ? AS BLOB) WHERE message_id = ?", args: [data, id] });
      }
    }
    await tx.commit();
  } finally { tx.close(); }
}

async function deleteHeavy(id: string) {
  await heavyClient!.batch([
    ...(hasParts ? [{ sql: "DELETE FROM message_heavy_parts WHERE message_id = ?", args: [id] }] : []),
    { sql: "DELETE FROM message_heavy WHERE message_id = ?", args: [id] },
  ], "write");
}

if (heavyClient) {
  const moves = write ? loadIdMoves() : new Map<string, { new: string; dup: boolean }>();
  const heavyFindings = new Map<string, FieldFinding[]>();
  await pages<string>(async (after, limit) => {
    const r = await heavyClient.execute({
      sql: `SELECT message_id, CASE WHEN length(heavy) > ? THEN NULL ELSE heavy END AS heavy, length(heavy) AS n
            FROM message_heavy ${after === null ? "" : "WHERE message_id > ?"} ORDER BY message_id LIMIT ?`,
      args: after === null ? [WRITE_BATCH_BYTES, limit] : [WRITE_BATCH_BYTES, after, limit],
    });
    return { rows: r.rows as Record<string, unknown>[], last: r.rows.length ? String(r.rows[r.rows.length - 1].message_id) : null };
  }, async (rows) => {
    for (const r of rows) {
      const id = String(r.message_id);
      report.heavy_scanned++;
      const blob = r.heavy != null && Number(r.n) > 0 ? Buffer.from(r.heavy as Uint8Array)
        : Number(r.n) > 0 ? await readChunked(heavyClient, "message_heavy", "heavy", "message_id", id, false) as Uint8Array
        : hasParts ? await readHeavyParts(id) ?? Buffer.alloc(0)
        : Buffer.alloc(0);
      if (Number(r.n) === 0 && blob.byteLength) report.heavy_parts++;
      const findings: FieldFinding[] = [];
      const out = redactHeavyBlob(blob, undefined, findings);
      if (out.unreadable) report.heavy_unreadable++;
      const move = moves.get(id);
      if (out.changed) { report.heavy_affected++; heavyFindings.set(id, findings); }
      if (!write) continue;
      if (move?.dup) {
        await deleteHeavy(id);
      } else if (move) {
        await writeHeavy(move.new, out.blob);
        await deleteHeavy(id);
      } else if (out.changed) {
        await writeHeavy(id, out.blob);
      }
    }
    if (report.heavy_scanned % 20000 < rows.length) console.error(`heavy: ${report.heavy_scanned}`);
  }, 200);
  // שיוך ממצאי heavy לסשנים
  const ids = [...heavyFindings.keys()];
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    const r = await index.execute({ sql: `SELECT id, session_id, ts FROM messages WHERE id IN (${part.map(() => "?").join(",")})`, args: part });
    const owner = new Map(r.rows.map((x) => [String(x.id), x]));
    for (const id of part) {
      const o = owner.get(id);
      record(heavyFindings.get(id)!, o ? String(o.session_id) : null, o?.ts == null ? null : Number(o.ts));
    }
  }
}

// ── סיום ──────────────────────────────────────────────────────────────────
if (gitleaksOn) {
  gitleaksFlush();
  report.gitleaks = { by_rule: gitleaksByRule, sessions: gitleaksSessions.size };
}
if (write && flag("--optimize-fts")) {
  await index.execute("INSERT INTO messages_fts(messages_fts) VALUES('optimize')");
  if (hasWords) await index.execute("INSERT INTO messages_words_fts(messages_words_fts) VALUES('optimize')");
}
if (write && target.path) {
  await index.execute("PRAGMA wal_checkpoint(TRUNCATE)");
  if (flag("--vacuum")) await index.execute("VACUUM");
}
release();
index.close();
heavyClient?.close();

report.sessions_affected = affectedSessions.size;
const out = {
  ...report,
  finished: new Date().toISOString(),
  // אותו מפתח בכמה סשנים או מכונות: מועמד ראשון להחלפה
  fingerprints: [...fps.entries()].map(([fp, e]) => ({
    fingerprint: fp, rule: e.rule, labels: [...e.labels].sort(), count: e.count, sessions: e.sessions.size, machines: [...e.machines].sort(),
    first: e.first == null ? null : new Date(e.first).toISOString(), last: e.last == null ? null : new Date(e.last).toISOString(),
  })).sort((a, b) => (b.last ?? "").localeCompare(a.last ?? "") || b.count - a.count),
  labels: [...labels.entries()].map(([key, l]) => ({
    rule: l.rule, label: key.split("\t")[1], count: l.count, sessions: l.sessions.size, machines: [...l.machines].sort(),
  })).sort((a, b) => b.sessions - a.sessions || b.count - a.count),
  sessions: [...affectedSessions.entries()].map(([sid, a]) => {
    const s = sessions.get(sid);
    return { session_id: sid, machine: s?.machine ?? null, cli: s?.cli ?? null, project: s?.project ?? null,
      started: s?.started_at == null ? null : new Date(s.started_at).toISOString(), findings: a.count, rules: [...a.rules].sort() };
  }).sort((a, b) => b.findings - a.findings),
};
const outPath = option("--out") ?? join(STATE_DIR, `report-${command}-${stamp}.json`);
writeFileSync(outPath, JSON.stringify(out, null, 2), { mode: 0o600 });

const line = (k: string, v: unknown) => console.log(`${k.padEnd(22)} ${v}`);
line("db", dbLabel);
line("mode", write ? "apply" : command === "apply" ? "apply (dry run)" : "scan");
line("messages scanned", report.rows_scanned);
line("messages affected", report.rows_affected);
line("skipped (lone surrogate)", report.skipped_lone_surrogate);
line("heavy scanned", heavyClient ? report.heavy_scanned : hasHeavyColumn ? "(in messages)" : "skipped");
line("heavy in parts", report.heavy_parts);
line("heavy affected", report.heavy_affected);
line("sessions affected", affectedSessions.size);
line("id changes", report.id_changes);
line("id unresolved", report.id_unresolved);
if (write) line("duplicates removed", report.duplicates_removed);
line("distinct tokens", fps.size);
console.log("by rule:  " + Object.entries(report.by_rule).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(" "));
console.log("by field: " + Object.entries(report.by_field).map(([k, v]) => `${k}=${v}`).join(" "));
if (report.gitleaks) console.log("gitleaks (missed by our rules): " + Object.entries(report.gitleaks.by_rule).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(" "));
console.log(`report: ${outPath}`);
