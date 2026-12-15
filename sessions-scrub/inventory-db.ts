/**
 * מקור המסד של inventory.ts: messages (text, extra) ו-message_heavy, קריאה בלבד.
 * המסד נבחר כמו ב-scrub.ts: --db, ‏SESSIONS_DB_URL, ‏AGENT_SESSIONS_DB, או db_path בקונפיג;
 * heavy בשרת נקרא דרך SESSIONS_DB_HEAVY_URL.
 */
import type { Client } from "@libsql/client";
import { inflateSync } from "node:zlib";
import { dbTarget, openHeavy, openReadIndex } from "../agent-sessions-export/connection";
import { detectSecrets } from "../agent-sessions-export/redact";
import { decodeWtf8 } from "./core";
import type { Collector } from "./inventory";

const BIG = 4_000_000;
const PART = 512 * 1024;

async function q(db: Client, sql: string, args: any[]) {
  for (let tries = 0; ; ) {
    try { return await db.execute({ sql, args }); }
    catch (err) { if (++tries > 6) throw err; await Bun.sleep(1500 * tries); }
  }
}
async function chunked(db: Client, table: string, col: string, key: string, val: unknown): Promise<Uint8Array> {
  const len = Number((await q(db, `SELECT length(CAST(${col} AS BLOB)) AS n FROM ${table} WHERE ${key} = ?`, [val])).rows[0]?.n ?? 0);
  const parts: Uint8Array[] = [];
  for (let off = 1; off <= len; off += PART)
    parts.push(Buffer.from((await q(db, `SELECT substr(CAST(${col} AS BLOB), ?, ?) AS d FROM ${table} WHERE ${key} = ?`, [off, PART, val])).rows[0].d as ArrayBuffer));
  return Buffer.concat(parts);
}
const col = (c: string) => `length(CAST(${c} AS BLOB)) AS ${c}_n, CASE WHEN length(CAST(${c} AS BLOB)) > ${BIG} THEN NULL ELSE CAST(${c} AS BLOB) END AS ${c}`;
const asText = (v: unknown) => v == null ? null : typeof v === "string" ? v
  : decodeWtf8(v instanceof Uint8Array ? v : new Uint8Array(v as ArrayBuffer)).text;

export async function collectFromDb(c: Collector, o: { db?: string; heavy: boolean }) {
  const target = dbTarget(o.db);
  const index = await openReadIndex(target);
  const heavy = o.heavy && target.path === undefined && process.env.SESSIONS_DB_HEAVY_URL ? openHeavy(target as never) : undefined;
  const sessions = new Map<string, { machine?: string; project?: string }>();
  for (const r of (await q(index, "SELECT session_id, machine, project FROM sessions", [])).rows)
    sessions.set(String(r.session_id), { machine: r.machine == null ? undefined : String(r.machine), project: r.project == null ? undefined : String(r.project) });
  const src = (sid: string, ts: number | null, field: string) => ({ session: sid, ...sessions.get(sid), ts, field });

  let after = -1, n = 0;
  for (let limit = 500; ; ) {
    let r;
    try { r = await index.execute({ sql: `SELECT rowid AS rid, session_id, ts, ${col("text")}, ${col("extra")} FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?`, args: [after, limit] }); }
    catch { if (limit > 1) { limit >>= 1; continue; } await Bun.sleep(3000); continue; }
    if (!r.rows.length) break;
    for (const row of r.rows) {
      const sid = String(row.session_id), ts = row.ts == null ? null : Number(row.ts);
      const text = row.text == null && Number(row.text_n) > 0 ? await chunked(index, "messages", "text", "rowid", row.rid) : row.text;
      const extra = row.extra == null && Number(row.extra_n) > 0 ? await chunked(index, "messages", "extra", "rowid", row.rid) : row.extra;
      c.add(asText(text), src(sid, ts, "text"));
      c.add(asText(extra), src(sid, ts, "extra"), true);
      after = Number(row.rid);
    }
    n += r.rows.length;
    if (limit < 500) limit = Math.min(500, limit * 2);
    if (n % 100000 < r.rows.length) console.error(`messages: ${n}`);
  }
  console.error(`messages: ${n}`);

  if (!heavy) return;
  let hafter: string | null = null, hn = 0;
  for (let limit = 200; ; ) {
    let r;
    try {
      r = await heavy.execute({ sql: `SELECT message_id, ${col("heavy")} FROM message_heavy ${hafter === null ? "" : "WHERE message_id > ?"} ORDER BY message_id LIMIT ?`,
        args: hafter === null ? [limit] : [hafter, limit] });
    } catch { if (limit > 1) { limit >>= 1; continue; } await Bun.sleep(3000); continue; }
    if (!r.rows.length) break;
    for (const row of r.rows) {
      const id = String(row.message_id);
      hafter = id;
      let blob = row.heavy == null && Number(row.heavy_n) > 0 ? await chunked(heavy, "message_heavy", "heavy", "message_id", id) : row.heavy as Uint8Array | null;
      if (Number(row.heavy_n) === 0) {
        // הורה ריק: heavy גדול שנשמר ב-message_heavy_parts
        const chunks: Buffer[] = [];
        for (let part = 0; ; part++) {
          const { rows: [p] } = await heavy.execute({ sql: "SELECT part, data FROM message_heavy_parts WHERE message_id = ? AND part >= ? ORDER BY part LIMIT 1", args: [id, part] });
          if (!p) break;
          if (Number(p.part) !== part) throw new Error("gap in heavy parts " + id);
          chunks.push(Buffer.from(p.data as ArrayBuffer));
        }
        if (!chunks.length) continue;
        blob = Buffer.concat(chunks);
      }
      if (!blob) continue;
      let json: string;
      try { json = inflateSync(Buffer.from(blob)).toString("utf8"); } catch { continue; }
      if (!detectSecrets(json, false).length) continue;
      const m = (await q(index, "SELECT session_id, ts FROM messages WHERE id = ?", [id])).rows[0];
      c.add(json, src(m ? String(m.session_id) : "?", m?.ts == null ? null : Number(m.ts), "heavy"), true);
    }
    hn += r.rows.length;
    if (limit < 200) limit = Math.min(200, limit * 2);
    if (hn % 100000 < r.rows.length) console.error(`heavy: ${hn}`);
  }
  console.error(`heavy: ${hn}`);
}
