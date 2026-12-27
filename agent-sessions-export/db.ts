/**
 * db.ts — שכבת DB נגזרת לסשני הסוכנים.
 *
 * מקבילה ל-.md/.json, לא מחליפה אותם: הקבצים נשארים מקור-האמת העמיד
 * (README §"פורמט פתוח"), וה-DB בר-בנייה-מחדש מהם. לכן הוא יושב מחוץ לגיט.
 *
 * סכמה היברידית — ליבה רלציונית + `extra` כ-JSON לייחודי-ל-CLI. הנימוקים
 * (למה id מסונתז ולא נייטיבי, למה חותמת אחת, למה trigram) נמדדו לאורך
 * חקירת שחזור-השעות ב-agents-config/personal-assistant/data.
 *
 *   - id מסונתז מ-hash(machine|cli|session|seq|content) — המזהה הנייטיבי
 *     חסר ב-0% מהודעות assistant וב-94% מהודעות user ב-Claude.
 *   - content_hash מזהה כפילות בין מקורות (אותה הודעה משני CLIs).
 *   - FTS5 tokenize=trigram — פותר תחיליות עברית (ב/ה/ו/ל/מ/ש): נמדד
 *     ש-'שעות' מוצא 'בשעות', מה ש-unicode61 מפספס.
 *   - שומרים דיאלוג ומאנדקסים הודעות user+assistant.
 */
import type { Client, InStatement, InValue, ResultSet } from "@libsql/client";
import { dbTarget, openIndex, type DbTarget } from "./connection";
import { CLOCK_KEY, REMOTE_TIMESTAMP, WRITE_BATCH_BYTES, WRITE_BATCH_ROWS, writeBatch } from "./write-batch";
import { createHash } from "node:crypto";
import { messageId } from "./message-id";
import { redact } from "./redact";
import { ensureToolTrail, insertToolTrail, pruneToolTrail, toolTrailStart, type ToolInput } from "./tool-trail";
import { keepMessage, keepSession } from "./message-filter";
import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, openSync, readlinkSync, realpathSync, statfsSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

/** ─── בדיקת-סכמה: גילוי בלבד, ולכן **אופציונלית לחלוטין**. ───
 *  🛑 הייצוא הוא גם הגיבוי. אם `arktype` חסר, פגום, או שה-probe זורק —
 *     הכתיבה ל-DB חייבת להימשך כרגיל. לכן ייבוא דינמי בתוך try, ו-
 *     `probe = null` כברירת-מחדל. `--no-probe` מכבה גם כשהוא כן זמין.
 */
type ProbeFns = typeof import("./db-schemas.ts");
let probe: ProbeFns | null = null;
export let probeStats: ReturnType<ProbeFns["newProbeStats"]> | null = null;
const PROBE_OFF = process.argv.includes("--no-probe");
if (!PROBE_OFF) {
  try {
    probe = require("./db-schemas.ts") as ProbeFns;
    probeStats = probe.newProbeStats();
  } catch { probe = null; probeStats = null; }
}
/** דוח הגילוי, או null כשה-probe לא רץ. נקרא מ-export.ts. */
export function schemaProbeReport(): string | null {
  return probe && probeStats ? probe.probeReport(probeStats) : null;
}

export type DbMsg = {
  role: string;
  author?: string | null;
  created_at?: string | null; // ISO
  content: string;
  model?: string | null;
  /** טקסט ל-DB/FTS. פלט-כלי מוחלף בסימון — 74% מהטקסט המאונדקס היה
   *  תוכן-כלים, לא-דחוס. הארכיון מקבל את content המלא. */
  lean?: string;
  extra?: Record<string, unknown>;  // מטא שלם — נשמר גלוי
  heavy?: unknown[];                // מטען המקור של אירועי כלים וחשיבה
  toolTrail?: ToolInput[];
  /** מזהה ההודעה נגזר ממיקומה בסשן, ולכן סוג רשומה שהקורא מתחיל לשמור באמצע הדרך
   *  היה מזיז את כל מה שאחריו ומכפיל סשנים שכבר נשמרו. רשומה כזו מקבלת את המיקום של
   *  ההודעה שלפניה, עם מונה משלה, ומוצגת מיד אחריה. */
  aside?: true;
};

export type DbSession = {
  external_id?: string | null;
  machine: string;
  agent: string; // ה-CLI (claude/codex/cursor/...)
  project: string;
  workspace?: string | null; // cwd
  title?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  primary_model?: string | null;
  meta?: Record<string, unknown>; // טוקנים/ספירות/וכו' → JSON
  [k: string]: unknown;           // שדות נוספים מה-handler (jsonl_meta, total_*_tokens…)
};

export const INDEXED_ROLES = new Set(["user", "assistant"]);

export async function hasWordsFts(db: Client): Promise<boolean> {
  const { rows } = await db.execute(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'messages_words_fts'",
  );
  return rows.length > 0;
}

/** Append after the message INSERT in the same write batch. */
export function indexMessage(id: string, wordsFts: boolean, insertMayBeIgnored: boolean): InStatement[] {
  const inserted = insertMayBeIgnored ? " AND changes() > 0" : "";
  const trigram = "INSERT INTO messages_fts(rowid, text) SELECT rowid, text FROM messages WHERE id = ?";
  if (!wordsFts) return [{ sql: trigram + inserted, args: [id] }];

  // Only the first index statement may consult the message INSERT's changes().
  // For INSERT OR IGNORE, use FTS5's default columnsize tables as point lookups
  // for actual index membership. An external-content table scan reads messages.
  const needsTrigram = insertMayBeIgnored
    ? ` AND EXISTS (SELECT 1 FROM messages_words_fts_docsize WHERE id = messages.rowid)
        AND NOT EXISTS (SELECT 1 FROM messages_fts_docsize WHERE id = messages.rowid)`
    : "";
  return [{
    sql: "INSERT INTO messages_words_fts(rowid, text) SELECT rowid, text FROM messages WHERE id = ?" + inserted,
    args: [id],
  }, {
    sql: trigram + needsTrigram,
    args: [id],
  }];
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS export_state (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS sessions (
  session_id  TEXT PRIMARY KEY,
  machine     TEXT,
  cli         TEXT,
  project     TEXT,
  cwd         TEXT,
  title       TEXT,
  started_at  INTEGER,
  ended_at    INTEGER,
  model       TEXT,       -- opencode 100% · Claude primary · codex דליל · cursor אין
  model_provider TEXT,
  parent_session_id TEXT, -- DAG: opencode parent_id · codex parent_thread_id
  usage       TEXT,       -- JSON: tokens מצטברים (Claude) או cost/tokens (cass/opencode)
  meta        TEXT
);
-- שדות ברמת-סשן (cli, machine, project, cwd) חיים ב-sessions בלבד, לא כאן.
-- נמדד: join ל-sessions = 5.4ms (הטבלה זעירה + session_id מאונדקס) מול 248ms
-- לסריקת עמודה משוכפלת לא-מאונדקסת. ⇒ שכפול היה גם איטי וגם 39MB מבוזבזים.
CREATE TABLE IF NOT EXISTS messages (
  id           TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  session_id   TEXT,
  seq          INTEGER,
  role         TEXT,
  model        TEXT,
  ts           INTEGER,
  parent_id    TEXT,      -- עץ-השיחה: parentUuid (Claude) / thread-parent (codex)
  text         TEXT NOT NULL,   -- חילוץ לחיפוש (פלט-כלי מקוצר)
  extra        TEXT,      -- JSON גלוי — כל המטא, ניתן ל-json_extract
  heavy        BLOB,      -- עמודה היסטורית עבור קוראי פורמט הייצוא
  updated_at   INTEGER    -- חותמת-שינוי לדלתא: נקבעת גם בהוספה וגם בהעשרה
);
-- external-content FTS: לא משכפל טקסט; מאוכלס ידנית רק ל-user+assistant.
-- ⚠️ count(*) וסריקת rowid משקפים את טבלת-התוכן, אבל MATCH מוצא רק שורות
--    שהוכנסו (נמדד: מונחי-כלי לא נמצאים). append-only ⇒ בלי טריגרים.
--    rebuild חייב לאכלס סלקטיבית — לא להריץ 'rebuild' המובנה של FTS5.
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text, content='messages', content_rowid='rowid', tokenize='trigram'
);
`;

export const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_msg_session ON messages(session_id);
CREATE INDEX IF NOT EXISTS idx_msg_ts      ON messages(ts);
CREATE INDEX IF NOT EXISTS idx_msg_chash   ON messages(content_hash);
CREATE INDEX IF NOT EXISTS idx_msg_parent  ON messages(parent_id);
CREATE INDEX IF NOT EXISTS idx_msg_upd     ON messages(updated_at);
`;

/** עמודות שנוספו אחרי שה-DB כבר נוצר. ‏CREATE TABLE IF NOT EXISTS
 *  אינו מוסיף אותן לטבלה קיימת — צריך ALTER מפורש. */
const MIGRATIONS: Record<string, [string, string][]> = {
  messages: [["model", "TEXT"], ["parent_id", "TEXT"], ["heavy", "BLOB"],
             ["updated_at", "INTEGER"]],
  sessions: [["model", "TEXT"], ["model_provider", "TEXT"],
             ["parent_session_id", "TEXT"], ["usage", "TEXT"]],
};

/** שדות שכבר נקראו לעמודות משלהם. ‏`meta` אוסף את **כל** השאר.
 *  🔑 נמדד 23/10/2026: הכתיבה הייתה `s.meta ? … : null`, ואין יצרן שמגדיר
 *  `meta` — כולם מספקים שמות ייחודיים (`jsonl_meta`, `estimated_cost_usd`,
 *  `cursor_mode`, `opencode_agent`…). ⇒ העמודה נכתבה null ב-4,460 מתוך
 *  4,460, ו-15 שדות נזרקו. `[k: string]: unknown` ב-DbSession מכשיר כל שם,
 *  ולכן המהדר לא יכול לתפוס אי-התאמה כזו. רשימה לבנה הייתה חוזרת על
 *  הבאג בכל שדה חדש; דלי הוא מה שסוגר את המחלקה.
 *  הכוונה המקורית (e684386, "שום מטא לא נזרק") הייתה סימטרית ל-`extra`
 *  ברמת-ההודעה — ושם היא כן יושמה. */
const SESSION_CONSUMED = new Set([
  "external_id", "machine", "agent", "project", "workspace", "title",
  "started_at", "ended_at", "primary_model", "model", "model_provider",
  "parent_session_id", "parent_id", "meta",
]);

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const tsMs = (iso?: string | null): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

/**
 * הטקסט שנכתב לעמודה `text` ול-FTS. ‏`lean` קודם ל-`content`, ולכן גם הוא חייב
 * לעבור הסתרה. עד 2026-12-15 מסלולי Claude ו-Codex הסתירו רק את `content`,
 * ו-`lean` נכתב כמו שהוא. ההסתרה כאן היא רשת ביטחון לכל מסלול: redact אידמפוטנטי,
 * ולכן טקסט שכבר הוסתר אינו משתנה ומזהה ההודעה נשמר.
 */
export function indexedText(m: { lean?: string; content?: string | null }): string {
  return redact(m.lean ?? m.content ?? "");
}

/** usage כ-JSON מכמה מקורות: Claude מצבר ב-jsonl_meta.usage; cass/opencode
 *  נותנים שדות-טוקנים top-level. מחזיר null אם אין נתוני-usage. */
/** כל שדה שאינו נצרך לעמודה → JSON גלוי ב-`sessions.meta`.
 *  🛑 גלוי ולא דחוס, בכוונה: `extra`/`meta` נועדו ל-`json_extract`, ודחוס
 *  הוא אטום. */
function sessionMeta(s: DbSession): string | null {
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (SESSION_CONSUMED.has(k)) continue;
    if (v === undefined) continue;
    rest[k] = v;
  }
  if (s.meta && typeof s.meta === "object") Object.assign(rest, s.meta);
  return Object.keys(rest).length ? JSON.stringify(rest) : null;
}

function extractUsage(s: DbSession): string | null {
  const jm = s.jsonl_meta as { usage?: unknown } | undefined;
  if (jm?.usage) return JSON.stringify(jm.usage);
  const keys = [
    "total_input_tokens", "total_output_tokens", "total_cache_read_tokens",
    "total_cache_creation_tokens", "grand_total_tokens", "approx_tokens",
    "estimated_cost_usd", "api_call_count", "tool_call_count", "tokens_reasoning",
  ];
  const u: Record<string, unknown> = {};
  for (const k of keys) if (s[k] != null) u[k] = s[k];
  return Object.keys(u).length ? JSON.stringify(u) : null;
}

function canonicalWriterDbPath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // realpath needs an existing file. Resolve the directory for a new DB, and
  // follow an existing symlink even if its target has not been created yet.
  const parent = realpathSync(dirname(path));
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    const target = readlinkSync(path);
    return canonicalWriterDbPath(isAbsolute(target) ? target : parent + "/" + target);
  }
  return join(parent, basename(path));
}

export function acquireWriterLock(dbPath: string): () => void {
  mkdirSync(dirname(dbPath), { recursive: true });
  // Match sessions_sync.py. Keep the file so all waiters lock the same inode.
  const lockPath = canonicalWriterDbPath(dbPath) + ".writer.lock";
  const fd = openSync(lockPath, "a", 0o600);
  try {
    // flock inherits our open file description as fd 3. The lock remains held
    // by Bun after the helper exits and is released when Bun closes its fd.
    const result = spawnSync("/usr/bin/flock", ["-x", "3"], {
      stdio: ["ignore", "ignore", "inherit", fd],
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error("Cannot acquire SQLite writer lock " + lockPath
        + " (flock " + (result.signal ?? result.status) + ")");
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return () => closeSync(fd);
}

// Live session values win when present. Archive rebuild only fills nulls.
const UPSERT_SESSION = `INSERT INTO sessions
       (session_id, machine, cli, project, cwd, title, started_at, ended_at,
        model, model_provider, parent_session_id, usage, meta)
       VALUES ($session,$machine,$cli,$project,$cwd,$title,$started,$ended,
               $model,$provider,$parent,$usage,$meta)
       ON CONFLICT(session_id) DO UPDATE SET
         machine           = COALESCE(excluded.machine,           machine),
         cli               = COALESCE(excluded.cli,               cli),
         project           = COALESCE(excluded.project,           project),
         cwd               = COALESCE(excluded.cwd,               cwd),
         title             = COALESCE(excluded.title,             title),
         started_at        = COALESCE(excluded.started_at,        started_at),
         ended_at          = COALESCE(excluded.ended_at,          ended_at),
         model             = COALESCE(excluded.model,             model),
         model_provider    = COALESCE(excluded.model_provider,    model_provider),
         parent_session_id = COALESCE(excluded.parent_session_id, parent_session_id),
         usage             = COALESCE(excluded.usage,             usage),
         meta              = COALESCE(excluded.meta,              meta)`;
const FILL_SESSION = `INSERT INTO sessions
       (session_id, machine, cli, project, cwd, title, started_at, ended_at,
        model, model_provider, parent_session_id, usage, meta)
       VALUES ($session,$machine,$cli,$project,$cwd,$title,$started,$ended,
               $model,$provider,$parent,$usage,$meta)
       ON CONFLICT(session_id) DO UPDATE SET
         machine           = CASE WHEN machine IS NULL THEN excluded.machine ELSE machine END,
         cli               = CASE WHEN cli IS NULL THEN excluded.cli ELSE cli END,
         project           = CASE WHEN project IS NULL THEN excluded.project ELSE project END,
         cwd               = CASE WHEN cwd IS NULL THEN excluded.cwd ELSE cwd END,
         title             = CASE WHEN title IS NULL THEN excluded.title ELSE title END,
         started_at        = CASE WHEN started_at IS NULL THEN excluded.started_at ELSE started_at END,
         ended_at          = CASE WHEN ended_at IS NULL THEN excluded.ended_at ELSE ended_at END,
         model             = CASE WHEN model IS NULL THEN excluded.model ELSE model END,
         model_provider    = CASE WHEN model_provider IS NULL THEN excluded.model_provider ELSE model_provider END,
         parent_session_id = CASE WHEN parent_session_id IS NULL THEN excluded.parent_session_id ELSE parent_session_id END,
         usage             = CASE WHEN usage IS NULL THEN excluded.usage ELSE usage END,
         meta              = CASE WHEN meta IS NULL THEN excluded.meta ELSE meta END`;

function stageReceipt(id: unknown, role: unknown, model: unknown, parent: unknown, ts: unknown, extra: unknown): Buffer {
  // The final field preserves compatibility with earlier receipts for lean rows.
  return createHash("sha256").update(JSON.stringify([id, role, model, parent, ts, extra, false])).digest();
}

function mergeStageExtra(old: string | null, incoming: string | null): string | null {
  if (old === null || incoming === null || old === incoming) return old ?? incoming;
  function merge(before: unknown, after: unknown): unknown {
    if (before == null) return after;
    if (!before || !after || typeof before !== "object" || typeof after !== "object"
        || Array.isArray(before) || Array.isArray(after)) return before;
    const values = new Map(Object.entries(before));
    let changed = false;
    for (const [key, value] of Object.entries(after)) {
      const current = values.get(key);
      const next = merge(current, value);
      if (!values.has(key) || next !== current) {
        values.set(key, next);
        changed = true;
      }
    }
    return changed ? Object.fromEntries(values) : before;
  }
  try {
    const before = JSON.parse(old);
    const merged = merge(before, JSON.parse(incoming));
    return merged === before ? old : JSON.stringify(merged);
  } catch {
    return old;
  }
}

export class StageBatchReady extends Error {}
// The next acknowledged batch must move the cursor past the previous batch
// by the full retention interval plus the receiver's two-minute overlap.
const STAGE_INTERVAL_MS = 32 * 60_000;

function* positioned(messages: DbMsg[]) {
  let seq = -1, asides = 0;
  for (const [index, message] of messages.entries()) {
    if (message.aside) asides++;
    else { seq++; asides = 0; }
    yield { index, message, seq: Math.max(seq, 0), position: message.aside ? `${seq}+${asides}` : seq };
  }
}

function captureSignature({ toolTrail, ...message }: DbMsg): string {
  return JSON.stringify(message);
}

export class SessionsDb {
  private readonly trailEnabled = toolTrailStart() !== undefined;
  private stagedBytes = 0;
  private stageSince: number | undefined;
  private stageRetryAt = 0;
  private constructor(private db: Client, private remote: boolean, private wordsFts: boolean,
    private staging = false, private stageBudget?: { path: string; bytes: number }) {}
  enrichedTotal = 0;
  fillOnly = false;

  static async open(target: DbTarget | string, stageMiB?: number, acknowledgement?: { since: number; machine: string }): Promise<SessionsDb> {
    if (typeof target === "string") target = dbTarget(target);
    if (target.path !== undefined) mkdirSync(dirname(target.path), { recursive: true });
    const db = openIndex(target);
    try {
      if (target.path === undefined) {
        if (toolTrailStart() !== undefined) await ensureToolTrail(db, false);
        return new SessionsDb(db, true, await hasWordsFts(db));
      }

      if (stageMiB !== undefined) {
        const mode = await db.execute("PRAGMA journal_mode=DELETE");
        if (mode.rows[0].journal_mode !== "delete") throw new Error("cannot bound staging journal");
        const budget = stageMiB * 1024 * 1024;
        const free = statfsSync(dirname(target.path));
        const size = Number((await db.execute("PRAGMA page_size")).rows[0].page_size);
        const pages = Math.floor(budget / size);
        const count = Number((await db.execute("PRAGMA page_count")).rows[0].page_count);
        // Reserve room for the rollback journal, possible DB growth and other work.
        if (count > pages || free.bavail * free.bsize < 2 * budget + 64 * 1024 * 1024) {
          throw new Error("insufficient disk headroom for source staging");
        }
        const limit = await db.execute(`PRAGMA max_page_count=${pages}`);
        if (Number(limit.rows[0].max_page_count) !== pages) throw new Error("cannot cap staging pages");
        await db.execute("PRAGMA temp_store=MEMORY");
        if (toolTrailStart() !== undefined) await ensureToolTrail(db, true);
        if (acknowledgement) {
          const columns = async (table: string) => new Set(
            (await db.execute(`PRAGMA table_info(${table})`)).rows.map(row => row.name),
          );
          const messages = await columns("messages");
          const sessions = await columns("sessions");
          const state = await columns("export_state");
          const canDrain = sessions.has("session_id") && sessions.has("machine") &&
            state.has("key") && state.has("value") &&
            ["id", "session_id", "updated_at", "role", "model", "parent_id", "ts", "text", "extra", "heavy"]
              .every(name => messages.has(name));
          if (canDrain && (!messages.has("source_fingerprint") || !messages.has("previous_fingerprint"))) {
            const upgrading = new SessionsDb(db, false, false, true, { path: target.path, bytes: budget });
            await upgrading.drainStage(acknowledgement.since, acknowledgement.machine);
          }
        }
      } else {
        await db.execute("PRAGMA journal_mode=WAL");
        await db.execute("PRAGMA synchronous=NORMAL");
      }
      await db.executeMultiple(SCHEMA);
      for (const [table, cols] of Object.entries(MIGRATIONS)) {
        const { rows } = await db.execute(`PRAGMA table_info(${table})`);
        const have = new Set(rows.map(row => row.name));
        for (const [col, decl] of cols) {
          if (!have.has(col)) await db.execute(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
        }
      }
      if (stageMiB !== undefined) {
        const { rows } = await db.execute("PRAGMA table_info(messages)");
        for (const column of ["source_fingerprint", "previous_fingerprint"]) {
          if (!rows.some(row => row.name === column)) {
            await db.execute(`ALTER TABLE messages ADD COLUMN ${column} BLOB`);
          }
        }
      }
      await db.executeMultiple(INDEXES);
      if (toolTrailStart() !== undefined) {
        if (stageMiB === undefined) await ensureToolTrail(db, false);
        else await pruneToolTrail(db);
      }
      return new SessionsDb(db, false, stageMiB === undefined && await hasWordsFts(db), stageMiB !== undefined,
        stageMiB === undefined ? undefined : { path: target.path, bytes: stageMiB * 1024 * 1024 });
    } catch (error) {
      db.close();
      throw error;
    }
  }

  async drainStage(since: number, machine: string): Promise<void> {
    if (!this.staging) throw new Error("reclaim requires the dedicated source stage");
    const floorKey = "staging:replay_floor";
    const overlap = 30 * 60 * 1000;
    // file: client.transaction() detaches its connection. Capture must
    // continue on this one to keep its max_page_count and temp_store.
    await this.db.execute("BEGIN IMMEDIATE");
    try {
      const { rows: trail } = await this.db.execute(
        "SELECT 1 FROM sqlite_schema WHERE name = 'tool_trail' AND type = 'table'",
      );
      const { rows: [state] } = await this.db.execute({
        sql: `SELECT (SELECT value FROM export_state WHERE key = ?) AS floor,
                     ${REMOTE_TIMESTAMP} AS clock,
                     max(coalesce(MAX(updated_at),-1), ${trail.length
                      ? "coalesce((SELECT MAX(stage_updated_at) FROM tool_trail),-1)" : "-1"}) AS newest FROM messages`,
        args: [floorKey],
      });
      const floor = Number(state.floor ?? -1);
      const clock = Number(state.clock ?? 0);
      const newest = Number(state.newest ?? -1);
      if (!Number.isSafeInteger(floor) || floor < -1) throw new Error("invalid staging replay floor");
      if (since < floor) throw new Error(`staging cursor ${since} is below replay floor ${floor}; recover from backup`);
      if (since > Math.max(Date.now(), clock, newest)) throw new Error("staging cursor is in the future");

      // Only a prior capture could have been acknowledged. Keep the whole
      // overlap even if the request runs ahead of this stage's newest row.
      const cutoff = Math.min(since, newest) - overlap;
      if (cutoff > floor) {
        const reclaimed = await this.collectStageReceipts(cutoff, machine);
        const { rowsAffected } = await this.db.execute({
          sql: `DELETE FROM messages WHERE updated_at <= ?
                AND session_id IN (SELECT session_id FROM sessions WHERE machine = ?)`,
          args: [cutoff, machine],
        });
        // The central copy keeps its TTL. Staging keeps only the replay window
        // after acknowledgement so delivered tool inputs can free stage pages.
        const removedTools = trail.length ? (await this.db.execute({
          sql: `DELETE FROM tool_trail WHERE stage_updated_at <= ?
                AND session_id IN (SELECT session_id FROM sessions WHERE machine = ?)`,
          args: [cutoff, machine],
        })).rowsAffected : 0;
        if (rowsAffected > 0 || removedTools > 0) {
          await this.saveStageReceipts(reclaimed);
          await this.db.execute({
            sql: "INSERT OR REPLACE INTO export_state(key, value) VALUES (?, ?)",
            args: [floorKey, String(cutoff)],
          });
        }
      }

      // Each newly captured row must be visible to this request, including a
      // bootstrap from a legitimate cursor ahead of the stage's own clock.
      if (since > clock) {
        await this.db.execute({
          sql: "INSERT OR REPLACE INTO export_state(key, value) VALUES (?, ?)",
          args: [CLOCK_KEY, String(since)],
        });
      }
      await this.db.execute("COMMIT");
      this.stageSince = since;
      const { rows: [latest] } = await this.db.execute({
        sql: `SELECT MAX(m.updated_at) AS value FROM messages m JOIN sessions s USING(session_id)
              WHERE s.machine = ?`,
        args: [machine],
      });
      this.stageRetryAt = Number(latest.value ?? 0) + STAGE_INTERVAL_MS;
    } catch (error) {
      // SQLite may have rolled back already, for example on SQLITE_FULL.
      await this.db.execute("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }

  private async collectStageReceipts(cutoff: number, machine: string): Promise<Array<{ digest: Buffer; bytes: number }>> {
    // Limit replay evidence independently within the same page budget.
    // Prefer records whose replay could consume the space needed by a new row.
    const limit = Math.floor((this.stageBudget?.bytes ?? 0) / 2048);
    const { rows: candidates } = await this.db.execute({
      sql: `SELECT rowid, length(CAST(text AS BLOB)) + coalesce(length(CAST(extra AS BLOB)),0) AS bytes
            FROM messages WHERE updated_at <= ?
            AND session_id IN (SELECT session_id FROM sessions WHERE machine = ?)
            ORDER BY bytes DESC, rowid LIMIT ?`,
      args: [cutoff, machine, limit],
    });
    const columns = new Set((await this.db.execute("PRAGMA table_info(messages)")).rows.map(row => row.name));
    const fingerprints = ["source_fingerprint", "previous_fingerprint"].map(
      name => columns.has(name) ? name : `NULL AS ${name}`,
    );
    const receipts: Array<{ digest: Buffer; bytes: number }> = [];
    for (let start = 0; start < candidates.length; start += 32) {
      const group = candidates.slice(start, start + 32);
      const { rows } = await this.db.execute({
        sql: `SELECT rowid, id, role, model, parent_id, ts, extra, ${fingerprints.join(", ")} FROM messages
              WHERE rowid IN (${group.map(() => "?").join(",")})`,
        args: group.map(row => row.rowid),
      });
      const byRowid = new Map(rows.map(row => [Number(row.rowid), row]));
      for (const candidate of group) {
        const row = byRowid.get(Number(candidate.rowid))!;
        const bytes = Number(candidate.bytes);
        const digest = stageReceipt(row.id, row.role, row.model, row.parent_id, row.ts, row.extra);
        receipts.push({ digest, bytes });
        for (const value of [row.source_fingerprint, row.previous_fingerprint]) {
          if (value instanceof ArrayBuffer) {
            const raw = Buffer.from(value);
            if (!raw.equals(digest)) receipts.push({ digest: raw, bytes });
          }
        }
      }
    }
    return receipts;
  }

  private async saveStageReceipts(reclaimed: Array<{ digest: Buffer; bytes: number }>) {
    if (!reclaimed.length) return;
    const freePages = Number((await this.db.execute("PRAGMA freelist_count")).rows[0].freelist_count);
    const pages = Number((await this.db.execute("PRAGMA page_count")).rows[0].page_count);
    const cap = Number((await this.db.execute("PRAGMA max_page_count")).rows[0].max_page_count);
    const pageSize = Number((await this.db.execute("PRAGMA page_size")).rows[0].page_size);
    const room = Math.max(0, freePages + cap - pages - 4) * pageSize;
    const count = Math.min(reclaimed.length, Math.floor(room / 256));
    if (!count) return;
    await this.db.execute(`CREATE TABLE IF NOT EXISTS stage_delivered (
      receipt_no INTEGER PRIMARY KEY, fingerprint BLOB NOT NULL UNIQUE, payload_bytes INTEGER NOT NULL
    )`);
    for (let start = 0; start < count; start += 128) {
      const batch = reclaimed.slice(start, Math.min(start + 128, count));
      await this.db.execute({
        sql: "INSERT OR IGNORE INTO stage_delivered(fingerprint, payload_bytes) VALUES "
          + batch.map(() => "(?, ?)").join(", "),
        args: batch.flatMap(receipt => [receipt.digest, receipt.bytes]),
      });
    }
    await this.db.execute({
      sql: `DELETE FROM stage_delivered WHERE receipt_no IN
            (SELECT receipt_no FROM stage_delivered ORDER BY payload_bytes DESC, receipt_no DESC LIMIT -1 OFFSET ?)`,
      args: [Math.floor((this.stageBudget?.bytes ?? 0) / 2048)],
    });
  }

  async upsertSession(s: DbSession, msgs: DbMsg[], captureSource?: string, verifiedHistory = 0): Promise<number> {
    if (!keepSession(s.title)) return 0;
    if (probe && probeStats) {
      try { probe.schemaProbe(s, msgs.map(({ toolTrail, ...message }) => message), probeStats); } catch { /* גילוי בלבד */ }
    }
    const sid = String(s.external_id ?? `${s.machine}:${s.agent}:${s.title ?? ""}`);
    const session = {
      sql: this.fillOnly ? FILL_SESSION : UPSERT_SESSION,
      args: {
        $session: sid, $machine: s.machine, $cli: s.agent, $project: s.project,
        $cwd: s.workspace ?? null, $title: s.title ?? null,
        $started: tsMs(s.started_at), $ended: tsMs(s.ended_at),
        $model: (s.primary_model ?? s.model ?? null) as string | null,
        $provider: (s.model_provider ?? null) as string | null,
        $parent: (s.parent_session_id ?? s.parent_id ?? null) as string | null,
        $usage: extractUsage(s), $meta: sessionMeta(s),
      },
    };
    const progressKey = this.staging
      ? "staging:prefix:v1:" + sha(JSON.stringify([captureSource ?? null, s.machine, s.agent, sid]))
      : undefined;
    const prefix = progressKey ? createHash("sha256") : undefined;
    const addToPrefix = (message: DbMsg) => prefix?.update(captureSignature(message)).update("\n");
    let completed = 0;
    if (progressKey && prefix) {
      const { rows } = await this.db.execute({
        sql: "SELECT value FROM export_state WHERE key = ?", args: [progressKey],
      });
      if (rows.length) {
        const match = /^(0|[1-9][0-9]*):([a-f0-9]{64})$/.exec(String(rows[0].value));
        if (!match) throw new Error("invalid staged capture prefix");
        const length = Number(match[1]);
        if (length <= msgs.length) {
          for (let i = 0; i < length; i++) addToPrefix(msgs[i]);
          if (prefix.copy().digest("hex") === match[2]) completed = length;
        }
      }
    }
    const progress = completed ? prefix : progressKey ? createHash("sha256") : undefined;
    while (completed < verifiedHistory) {
      progress?.update(captureSignature(msgs[completed])).update("\n");
      completed++;
    }
    let checkpoints: string[] = [];
    let stageUpdates: Array<{ args: Record<string, InValue>; role: string }> = [];
    const hasReceipts = this.staging && (await this.db.execute(
      "SELECT 1 FROM sqlite_schema WHERE name = 'stage_delivered' AND type = 'table'",
    )).rows.length > 0;
    let statements: InStatement[] = [session];
    let updates: number[] = [];
    let inserts: number[] = [];
    let bytes = 0;
    let rowCosts: number[] = [];
    let replayBatchLimit = Infinity;
    if (this.stageBudget && this.stageSince !== undefined && Date.now() <= this.stageRetryAt) {
      const { rows: [space] } = await this.db.execute(`
        SELECT (SELECT page_count FROM pragma_page_count()) AS page_count,
               (SELECT freelist_count FROM pragma_freelist_count()) AS freelist_count,
               (SELECT page_size FROM pragma_page_size()) AS page_size
      `);
      const used = (Number(space.page_count) - Number(space.freelist_count) + 4)
        * Number(space.page_size);
      replayBatchLimit = Math.max(0, this.stageBudget.bytes / 3 - used);
    }
    let added = 0;
    let enriched = 0;
    const write = async (batch: InStatement[], start: number, end: number, offset: number): Promise<ResultSet[]> => {
      const value = checkpoints[end - 1];
      try {
        if (progressKey && value !== undefined) {
          // A checkpoint is committed with the messages it describes. A failed
          // suffix can neither advance it nor invalidate an earlier batch.
          const checkpoint = {
            sql: "INSERT OR REPLACE INTO export_state(key, value) VALUES (?, ?)",
            args: [progressKey, value],
          };
          return (await writeBatch(this.db, [...batch, checkpoint], true)).slice(0, -1);
        }
        return await writeBatch(this.db, batch, this.remote || this.staging);
      } catch (error) {
        if (!this.stageBudget || !(error instanceof Error) || !("code" in error) || error.code !== "SQLITE_FULL") {
          throw error;
        }
        const free = statfsSync(dirname(this.stageBudget.path));
        if (free.bavail * free.bsize < 2 * this.stageBudget.bytes + 64 * 1024 * 1024) throw error;
        if (end - start <= 1) {
          if (hasReceipts) {
            const { rowsAffected } = await this.db.execute(
              "DELETE FROM stage_delivered WHERE receipt_no IN " +
              "(SELECT receipt_no FROM stage_delivered ORDER BY payload_bytes, receipt_no LIMIT 1024)",
            );
            if (rowsAffected) return write(batch, start, end, offset);
          }
          if (this.stageSince !== undefined) {
            const { rows: [space] } = await this.db.execute(`
              SELECT (SELECT page_count FROM pragma_page_count()) AS page_count,
                     (SELECT freelist_count FROM pragma_freelist_count()) AS freelist_count,
                     (SELECT page_size FROM pragma_page_size()) AS page_size,
                     (SELECT MAX(updated_at) FROM messages) AS latest
            `);
            const available = this.stageBudget.bytes
              - (Number(space.page_count) - Number(space.freelist_count)) * Number(space.page_size);
            const cutoff = Math.min(this.stageSince, Number(space.latest ?? -1)) - 30 * 60_000;
            const { rows: [reclaimable] } = await this.db.execute({
              sql: `SELECT COUNT(*) AS rows, COALESCE(SUM(length(CAST(m.text AS BLOB)) +
                      COALESCE(length(CAST(m.extra AS BLOB)),0)),0) AS bytes
                    FROM messages m JOIN sessions s USING(session_id)
                    WHERE s.machine = ? AND m.updated_at <= ?`,
              args: [s.machine, cutoff],
            });
            console.error(`staging capacity blocked: cutoff=${cutoff}, available_bytes=${available}, `
              + `pending_estimated_bytes=${rowCosts[start] ?? 0}, reclaimable_rows=${reclaimable.rows}, `
              + `reclaimable_payload_bytes=${reclaimable.bytes}, disk_available_bytes=${free.bavail * free.bsize}`);
          }
          throw error;
        }
        // SQLite rolls back the failed batch. Try its prefix first so any
        // committed part can be sent without jumping over the failed record.
        const mid = start + Math.floor((end - start) / 2);
        const cut = updates[mid] - offset;
        const prefix = await write(batch.slice(0, cut), start, mid, offset);
        const suffix = await write(batch.slice(cut), mid, end, offset + cut);
        return prefix.concat(suffix);
      }
    };
    const flush = async () => {
      if (stageUpdates.length) {
        const { rows } = await this.db.execute({
          sql: `SELECT rowid, id, content_hash, session_id, seq, role, model, ts, parent_id,
                       CAST(text AS BLOB) AS text, extra, updated_at, source_fingerprint,
                       previous_fingerprint FROM messages
                WHERE id IN (${stageUpdates.map(() => "?").join(",")})`,
          args: stageUpdates.map(({ args }) => args.$id),
        });
        const prior = new Map(rows.map(row => [String(row.id), row]));
        for (const [offset, { args, role }] of stageUpdates.entries()) {
          const old = prior.get(String(args.$id));
          if (!old) continue;
          statements[inserts[offset]] = { sql: "SELECT NULL WHERE false" };
          const alias = (old.role === "agent" && role === "assistant")
            || (old.role === "assistant" && role === "agent");
          if (old.role !== role && !alias) throw new Error("stage message role differs for an existing identity");
          const extra = mergeStageExtra(old.extra as string | null, args.$extra as string | null);
          const model = old.model ?? args.$model;
          const parent = old.parent_id ?? args.$parent;
          const ts = old.ts ?? args.$ts;
          const changed = model !== old.model || parent !== old.parent_id || ts !== old.ts
            || extra !== old.extra;
          const incoming = args.$receipt as Buffer;
          const seen = old.source_fingerprint instanceof ArrayBuffer ? Buffer.from(old.source_fingerprint)
            : stageReceipt(old.id, old.role, old.model, old.parent_id, old.ts, old.extra);
          const previous = old.previous_fingerprint instanceof ArrayBuffer ? Buffer.from(old.previous_fingerprint) : null;
          if (!changed && incoming.equals(seen)) continue;
          // Reuse the old overflow pages in the same transaction. SQLite UPDATE
          // can allocate a second payload before releasing the first one.
          statements[updates[offset]] = {
            sql: "DELETE FROM messages WHERE rowid = ?" + (changed ? " RETURNING id" : ""),
            args: [old.rowid],
          };
          statements[inserts[offset]] = {
            sql: `INSERT INTO messages (rowid,id,content_hash,session_id,seq,role,model,ts,parent_id,
                                        text,extra,updated_at,source_fingerprint,previous_fingerprint)
                  VALUES (?,?,?,?,?,?,?,?,?,CAST(? AS TEXT),?,${changed ? stamp : "?"},?,?)`,
            args: [old.rowid, old.id, old.content_hash, old.session_id, old.seq, old.role, model, ts, parent,
              old.text, extra, ...(changed ? [] : [old.updated_at]), incoming,
              incoming.equals(seen) ? previous : seen],
          };
        }
      }
      if (this.stageBudget && this.stageSince !== undefined) {
        const { rows: [space] } = await this.db.execute(`
          SELECT (SELECT page_count FROM pragma_page_count()) AS page_count,
                     (SELECT freelist_count FROM pragma_freelist_count()) AS freelist_count,
                     (SELECT page_size FROM pragma_page_size()) AS page_size,
                     (SELECT MAX(updated_at) FROM messages) AS latest
        `);
        const available = this.stageBudget.bytes
          - (Number(space.page_count) - Number(space.freelist_count)) * Number(space.page_size);
        const estimate = bytes / 2;
        const withinReplayInterval = Date.now() <= this.stageRetryAt;
        const remaining = available - estimate - 4 * Number(space.page_size);
        const consumesReplayReserve = withinReplayInterval && estimate < this.stageBudget.bytes
          && remaining < this.stageBudget.bytes * 2 / 3;
        const exceedsBatch = this.stagedBytes + estimate > this.stageBudget.bytes / 3;
        const needsReserve = remaining < this.stageBudget.bytes / 4;
        if (this.stagedBytes > 0 && (exceedsBatch || needsReserve || consumesReplayReserve)
            && Number(space.latest) - 120_000 > this.stageSince) {
          throw new StageBatchReady();
        }
        if (consumesReplayReserve) {
          const retryAt = new Date(this.stageRetryAt + 1).toISOString();
          throw new Error(`source staging deferred; retry at ${retryAt}`);
        }
      }
      const results = await write(statements, 0, updates.length, 0);
      const updated = new Set(updates.flatMap(i => results[i].rows.map(row => row.id)));
      const inserted = new Set(inserts.flatMap(i => results[i].rows.map(row => row.id)));
      if (this.staging && (inserted.size || updated.size)) this.stagedBytes += bytes / 2;
      added += inserted.size;
      enriched += updated.size;
      statements = [];
      updates = [];
      inserts = [];
      checkpoints = [];
      stageUpdates = [];
      bytes = 0;
      rowCosts = [];
    };
    const usesWriteClock = this.remote || this.staging;
    const stamp = usesWriteClock ? REMOTE_TIMESTAMP : "$now";
    const receiptColumn = this.staging ? ", source_fingerprint" : "";
    const receiptValue = this.staging ? ", $receipt" : "";
    // Existing messages keep their text and FTS rowid. Reindex only when the
    // immediately preceding INSERT added a row, inside the same transaction.
    const updateSql = `UPDATE messages SET model = COALESCE($model, model),
      parent_id = COALESCE($parent, parent_id), extra = COALESCE($extra, extra),
      updated_at = ${stamp}
      WHERE id = $id AND ((model IS NULL AND $model IS NOT NULL)
        OR (parent_id IS NULL AND $parent IS NOT NULL) OR (extra IS NULL AND $extra IS NOT NULL)) RETURNING id`;
    const values = `$id,$ch,$session,$seq,$role,$model,$ts,$parent,$text,$extra,${stamp}${receiptValue}`;
    const insertSource = hasReceipts
      ? `SELECT ${values} WHERE NOT EXISTS (SELECT 1 FROM stage_delivered WHERE fingerprint = $receipt)`
      : `VALUES (${values})`;
    const insertSql = `INSERT OR IGNORE INTO messages
      (id, content_hash, session_id, seq, role, model, ts, parent_id, text, extra, updated_at${receiptColumn})
      ${insertSource} RETURNING id`;

    for (const { index, message: m, seq, position } of positioned(msgs)) {
      if (index < completed) continue;
      progress?.update(captureSignature(m)).update("\n");
      if (!keepMessage(m.role, m.lean ?? m.content)) continue;
      const text = indexedText(m);
      const ch = sha(text);
      const id = messageId(s.machine, s.agent, sid, position, ch);
      const extra: Record<string, unknown> = { ...(m.extra ?? {}) };
      if (m.author) extra.author = m.author;
      if (m.created_at) extra.created_at_raw = m.created_at;
      const parent = (extra.parentUuid ?? extra.parent_thread_id ?? null) as string | null;
      const extraJson = Object.keys(extra).length ? JSON.stringify(extra) : null;
      const rowBytes = Buffer.byteLength(text) * 2 + Buffer.byteLength(extraJson ?? "") * 2;
      const batchLimit = Math.min(WRITE_BATCH_BYTES, replayBatchLimit * 2,
        this.stageSince === undefined ? Infinity : this.stageBudget!.bytes * 2 / 3);
      if (inserts.length >= WRITE_BATCH_ROWS || (inserts.length && bytes + rowBytes > batchLimit)) {
        await flush();
      }
      bytes += rowBytes;
      rowCosts.push(rowBytes / 2);
      const args: Record<string, InValue> = { $id: id, $model: m.model ?? null, $parent: parent, $extra: extraJson };
      if (!usesWriteClock) args.$now = Date.now();
      if (this.staging) {
        args.$ts = tsMs(m.created_at);
        // Keep the observed form as well as the stored merge result. After
        // acknowledgement either can prove an unchanged replay.
        args.$receipt = stageReceipt(id, m.role, m.model ?? null, parent, args.$ts, extraJson);
        stageUpdates.push({ args, role: m.role });
      }
      updates.push(statements.length);
      statements.push(this.staging ? { sql: "SELECT NULL WHERE false" } : { sql: updateSql, args });
      inserts.push(statements.length);
      statements.push({ sql: insertSql, args: {
        ...args,
        $ch: ch, $session: sid, $seq: seq, $role: m.role, $ts: tsMs(m.created_at), $text: text,
      } });
      if (progress) checkpoints.push(`${index + 1}:${progress.copy().digest("hex")}`);
      if (!this.staging && INDEXED_ROLES.has(m.role)) {
        statements.push(...indexMessage(id, this.wordsFts, true));
      }
    }
    if (statements.length) await flush();
    if (this.trailEnabled) {
      let trail: InStatement[] = [];
      for (const { message, seq, position } of positioned(msgs)) {
        const ts = tsMs(message.created_at);
        if (ts === null || !message.toolTrail) continue;
        for (const [index, input] of message.toolTrail.entries()) {
          const id = sha(JSON.stringify([s.machine, s.agent, sid, position, index, input.tool])).slice(0, 32);
          trail.push(insertToolTrail(id, sid, seq, ts, input, this.staging));
          if (trail.length >= WRITE_BATCH_ROWS) {
            await writeBatch(this.db, trail, this.staging);
            trail = [];
          }
        }
      }
      if (trail.length) await writeBatch(this.db, trail, this.staging);
    }
    this.enrichedTotal += enriched;
    return added;
  }

  async close() {
    try {
      if (!this.remote && !this.staging) await this.db.execute("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch { /* ignore */ }
    finally {
      this.db.close();
    }
  }
}
