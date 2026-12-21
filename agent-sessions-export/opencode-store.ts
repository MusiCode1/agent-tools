/**
 * קורא את ~/.local/share/opencode/opencode.db — מאגר SQLite יחיד לכל
 * הסשנים של opencode.
 *
 * שני מבנים באותו קובץ:
 *   ישן  session → message (role) → part (תוכן).
 *   v2   session_v2 → session_message, והתוכן כולו ב-data.
 * OpenCode מעתיק שיחות ישנות ל-v2 ושומר עליהן את אותם מזהים, ולכן שיחה שקיימת
 * במבנה הישן נקראת ממנו: כך המיקום והטקסט של כל הודעה נשארים כפי שכבר נשמרו.
 *
 * העמודות נבחרות לפי מה שקיים בפועל. עד 2026-12-07 עמודה אחת שנעלמה הפילה את
 * השאילתה, והקורא החזיר רשימה ריקה בלי שגיאה. עכשיו כשל נזרק.
 *
 * אותם כללי בטיחות כמו ב-cursor-store: mode=ro, busy_timeout=5000,
 * בלי immutable (הוא מתעלם מה-WAL).
 */
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

export type OcMsg = { role: string; content: string; created_at?: string; model?: string };
export type OcSession = {
  id: string; title?: string; directory?: string; agent?: string;
  createdAt?: number; updatedAt?: number;
  cost?: number; tokensIn?: number; tokensOut?: number;
  tokensReasoning?: number; tokensCacheRead?: number; tokensCacheWrite?: number;
  model?: string; parentId?: string; forkSessionId?: string;
  messages: OcMsg[];
};
type Json = Record<string, unknown>;

export function opencodeDbPath(home: string): string {
  return join(home, ".local", "share", "opencode", "opencode.db");
}

/** חתימת שינוי — כולל ה-WAL, שהוא מה שזז בשיחה פעילה. */
export function opencodeSignature(db: string): string {
  const part = (p: string) => {
    try { const s = statSync(p); return `${s.size}:${Math.floor(s.mtimeMs)}`; } catch { return "-"; }
  };
  return `${part(db)}|${part(db + "-wal")}`;
}

const parse = (raw: unknown): Json => {
  try {
    const o = JSON.parse(String(raw ?? ""));
    return o && typeof o === "object" ? o as Json : {};
  } catch { return {}; }
};

/** מחלץ טקסט קריא מ-part. reasoning ו-step-* אינם תוכן שיחה. */
function partText(o: Json): string | null {
  if (o.type === "text" && typeof o.text === "string") return o.text;
  if (o.type !== "tool") return null;
  const st = (o.state ?? {}) as Json;
  const output = typeof st.output === "string" ? st.output
    : Array.isArray(st.content) ? st.content.map((c) => (c as Json | null)?.text).filter((t) => typeof t === "string").join("\n")
    : (st.error as Json | undefined)?.message;
  const bits = [o.tool ?? o.name, st.title, typeof output === "string" ? output.slice(0, 2000) : ""]
    .filter((x) => typeof x === "string" && x) as string[];
  return bits.length ? bits.join(" · ") : null;
}

/** הודעה במבנה v2, או null כשאין בה תוכן שיחה (idle, model-switched). */
function v2Message(type: string, o: Json, created: unknown): OcMsg | null {
  const content = type === "compaction" ? o.summary
    : Array.isArray(o.content) ? o.content.map((p) => p && typeof p === "object" ? partText(p as Json) : null).filter(Boolean).join("\n")
    : o.text;
  if (typeof content !== "string" || !content) return null;
  const model = (o.model as Json | undefined)?.id;
  return {
    role: type, content, model: typeof model === "string" ? model : undefined,
    created_at: Number(created) ? new Date(Number(created)).toISOString() : undefined,
  };
}

/** זורק כשאי אפשר לקרוא את המאגר; רשימה ריקה פירושה שאין קובץ או שאין שיחות. */
export function readOpencode(dbPath: string): OcSession[] {
  if (!existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("pragma busy_timeout=5000");
    const columns = (table: string) =>
      new Set((db.query(`pragma table_info("${table}")`).all() as { name: string }[]).map((c) => c.name));
    const rows = (sql: string) => db.query(sql).all() as Json[];

    const sessions = new Map<string, Json>();
    let layouts = 0;
    for (const table of ["session_v2", "session"]) {   // הישן גובר, כמו בהודעות
      const have = columns(table);
      if (!have.size) continue;
      layouts++;
      const wanted = ["id", "title", "directory", "agent", "model", "parent_id", "fork_session_id",
        "time_created", "time_updated", "cost", "tokens_input", "tokens_output",
        "tokens_reasoning", "tokens_cache_read", "tokens_cache_write"].filter((c) => have.has(c));
      for (const s of rows(`select ${wanted.join(", ")} from ${table}`)) sessions.set(String(s.id), { ...sessions.get(String(s.id)), ...s });
    }
    if (!layouts) throw new Error("no known session table");

    const bySession = new Map<string, OcMsg[]>();
    const push = (sid: string, m: OcMsg) => {
      const arr = bySession.get(sid);
      if (arr) arr.push(m); else bySession.set(sid, [m]);
    };

    const legacy = columns("part").size > 0 && columns("message").size > 0;
    if (legacy) {
      // כל ה-parts בשאילתה אחת, ממוינים — זול יותר מ-N שאילתות
      const parts = rows(
        "select p.session_id, p.message_id, p.data, " +
        "case when json_valid(m.data) then (select json_object('role', case j.type when 'true' then json('true') when 'false' then json('false') when 'array' then json(j.value) when 'object' then json(j.value) else j.value end) from json_each(m.data) j where j.key = 'role' order by j.id desc limit 1) end as mdata from part p " +
        "left join message m on m.id = p.message_id order by p.session_id, p.time_created");
      let lastMsg = "", buf: string[] = [], role = "unknown", sid = "";
      const flush = () => {
        if (buf.length && sid) push(sid, { role, content: buf.join("\n") });
        buf = [];
      };
      for (const p of parts) {
        const mid = String(p.message_id ?? "");
        if (mid !== lastMsg) {
          flush();
          lastMsg = mid; sid = String(p.session_id ?? "");
          role = String(parse(p.mdata).role ?? "unknown");
        }
        const t = partText(parse(p.data));
        if (t) buf.push(t);
      }
      flush();
    }

    if (columns("session_message").size) {
      const fresh = legacy ? "where s.id not in (select id from message) " +
        // שיחה ישנה ממשיכה ב-v2 רק אחרי ההודעה הישנה האחרונה; רשומות המערכת שהועתקו איתה אינן חדשות.
        "and s.time_created > coalesce((select max(m.time_created) from message m where m.session_id = s.session_id), 0) " : "";
      for (const r of rows(
        `select s.session_id, s.type, s.data, s.time_created from session_message s ${fresh}order by s.session_id, s.seq`)) {
        const m = v2Message(String(r.type), parse(r.data), r.time_created);
        if (m) push(String(r.session_id), m);
      }
    }

    const out: OcSession[] = [];
    for (const [id, msgs] of bySession) {
      const s = sessions.get(id) ?? {};
      out.push({
        id, title: s.title as string | undefined,
        directory: s.directory as string | undefined, agent: s.agent as string | undefined,
        createdAt: Number(s.time_created) || undefined, updatedAt: Number(s.time_updated) || undefined,
        cost: Number(s.cost) || undefined,
        tokensIn: Number(s.tokens_input) || undefined, tokensOut: Number(s.tokens_output) || undefined,
        tokensReasoning: Number(s.tokens_reasoning) || undefined,
        tokensCacheRead: Number(s.tokens_cache_read) || undefined,
        tokensCacheWrite: Number(s.tokens_cache_write) || undefined,
        model: (s.model as string) || undefined,
        parentId: (s.parent_id as string) || undefined,
        forkSessionId: (s.fork_session_id as string) || undefined,
        messages: msgs,
      });
    }
    return out;
  } finally { try { db.close(); } catch { /* ignore */ } }
}
