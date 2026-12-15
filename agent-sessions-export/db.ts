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
 *   - מאנדקסים רק user+assistant. פלט-כלי הוא 34% מהטקסט ורעש-חיפוש;
 *     הוא נשמר בטבלה אך לא נכנס ל-FTS.
 */
import type { Client, InStatement, InValue } from "@libsql/client";
import { dbTarget, openHeavy, openIndex, type DbTarget } from "./connection";
import { CLOCK_KEY, REMOTE_TIMESTAMP, WRITE_BATCH_BYTES, WRITE_BATCH_ROWS, writeBatch, type HeavyRecord } from "./write-batch";
import { createHash } from "node:crypto";
import { messageId } from "./message-id";
import { redact } from "./redact";
import { deflateSync } from "node:zlib";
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
  heavy?: unknown[];                // I/O מלא של כלים — נדחס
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

export const WORDS_FTS_SCHEMA = `CREATE VIRTUAL TABLE IF NOT EXISTS messages_words_fts USING fts5(
  text, content='messages', content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 0 tokenchars _ categories ''L* N*'''
);`;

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
  heavy        BLOB,      -- JSON דחוס (zlib) — I/O מלא של כלים + thinking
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
 *  הוא אטום. דחיסה חיה ב-`heavy` בלבד (e684386). */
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

export class SessionsDb {
  private constructor(
    private db: Client, private wordsFts: boolean, private heavy?: Client, private staging = false,
  ) {}
  enrichedTotal = 0;
  fillOnly = false;

  static async open(target: DbTarget | string, stageMiB?: number): Promise<SessionsDb> {
    if (typeof target === "string") target = dbTarget(target);
    if (target.path !== undefined) mkdirSync(dirname(target.path), { recursive: true });
    const db = openIndex(target);
    try {
      if (target.path === undefined) return new SessionsDb(db, await hasWordsFts(db), openHeavy(target));

      const staging = stageMiB !== undefined;
      if (staging) {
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
      } else {
        await db.execute("PRAGMA journal_mode=WAL");
        await db.execute("PRAGMA synchronous=NORMAL");
      }
      let wordsFts = false;
      let schema = SCHEMA;
      if (!staging) {
        const { rows } = await db.execute(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('messages', 'messages_words_fts')",
        );
        if (!rows.some(row => row.name === "messages")) {
          schema += WORDS_FTS_SCHEMA;
          wordsFts = true;
        } else {
          wordsFts = rows.some(row => row.name === "messages_words_fts");
        }
      }
      await db.executeMultiple(schema);
      for (const [table, cols] of Object.entries(MIGRATIONS)) {
        const { rows } = await db.execute(`PRAGMA table_info(${table})`);
        const have = new Set(rows.map(row => row.name));
        for (const [col, decl] of cols) {
          if (!have.has(col)) await db.execute(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
        }
      }
      await db.executeMultiple(INDEXES);
      return new SessionsDb(db, wordsFts, undefined, staging);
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
      const { rows: [state] } = await this.db.execute({
        sql: `SELECT (SELECT value FROM export_state WHERE key = ?) AS floor,
                     ${REMOTE_TIMESTAMP} AS clock,
                     MAX(updated_at) AS newest FROM messages`,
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
        const { rowsAffected } = await this.db.execute({
          sql: `DELETE FROM messages WHERE updated_at <= ?
                AND session_id IN (SELECT session_id FROM sessions WHERE machine = ?)`,
          args: [cutoff, machine],
        });
        if (rowsAffected > 0) {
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
    } catch (error) {
      // SQLite may have rolled back already, for example on SQLITE_FULL.
      await this.db.execute("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }

  async upsertSession(s: DbSession, msgs: DbMsg[]): Promise<number> {
    if (probe && probeStats) {
      try { probe.schemaProbe(s, msgs, probeStats); } catch { /* גילוי בלבד */ }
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
    let statements: InStatement[] = [session];
    let blobs: HeavyRecord[] = [];
    let updates: number[] = [];
    let inserts: number[] = [];
    let bytes = 0;
    let added = 0;
    let enriched = 0;
    const flush = async () => {
      const results = await writeBatch(this.db, this.heavy, statements, blobs, this.staging);
      const updated = new Set(updates.flatMap(i => results[i].rows.map(row => row.id)));
      const inserted = new Set(inserts.flatMap(i => results[i].rows.map(row => row.id)));
      if (this.heavy && blobs.length) {
        for (const row of results[statements.length].rows) {
          if (!inserted.has(row.id)) updated.add(row.id);
        }
      }
      added += inserted.size;
      enriched += updated.size;
      statements = [];
      blobs = [];
      updates = [];
      inserts = [];
      bytes = 0;
    };
    const stamp = this.heavy || this.staging ? REMOTE_TIMESTAMP : "$now";
    const heavyColumn = this.heavy ? "" : ", heavy";
    const heavyValue = this.heavy ? "" : ", $heavy";
    // Existing messages keep their text and FTS rowid. Reindex only when the
    // immediately preceding INSERT added a row, inside the same transaction.
    const updateSql = `UPDATE messages SET model = COALESCE($model, model),
      parent_id = COALESCE($parent, parent_id), extra = COALESCE($extra, extra),
      ${this.heavy ? "" : "heavy = COALESCE($heavy, heavy),"} updated_at = ${stamp}
      WHERE id = $id AND ((model IS NULL AND $model IS NOT NULL)
        OR (parent_id IS NULL AND $parent IS NOT NULL) OR (extra IS NULL AND $extra IS NOT NULL)
        ${this.heavy ? "" : "OR (heavy IS NULL AND $heavy IS NOT NULL)"}) RETURNING id`;
    const insertSql = `INSERT OR IGNORE INTO messages
      (id, content_hash, session_id, seq, role, model, ts, parent_id, text, extra, updated_at${heavyColumn})
      VALUES ($id,$ch,$session,$seq,$role,$model,$ts,$parent,$text,$extra,${stamp}${heavyValue}) RETURNING id`;

    let seq = -1, asides = 0;
    for (const m of msgs) {
      if (m.aside) asides++;
      else { seq++; asides = 0; }
      const position = m.aside ? `${seq}+${asides}` : seq;
      const text = indexedText(m);
      if (!text && !m.heavy?.length) continue;
      const ch = sha(text);
      const id = messageId(s.machine, s.agent, sid, position, ch);
      const extra: Record<string, unknown> = { ...(m.extra ?? {}) };
      if (m.author) extra.author = m.author;
      if (m.created_at) extra.created_at_raw = m.created_at;
      const parent = (extra.parentUuid ?? extra.parent_thread_id ?? null) as string | null;
      const extraJson = Object.keys(extra).length ? JSON.stringify(extra) : null;
      const blob = m.heavy?.length ? deflateSync(Buffer.from(JSON.stringify(m.heavy), "utf8")) : null;
      const rowBytes = Buffer.byteLength(text) * 2 + Buffer.byteLength(extraJson ?? "") * 2 + (blob?.length ?? 0) * 2;
      if (inserts.length >= WRITE_BATCH_ROWS || (inserts.length && bytes + rowBytes > WRITE_BATCH_BYTES)) {
        await flush();
      }
      bytes += rowBytes;
      const args: Record<string, InValue> = { $id: id, $model: m.model ?? null, $parent: parent, $extra: extraJson };
      if (!this.heavy) {
        args.$heavy = blob;
        if (!this.staging) args.$now = Date.now();
      } else if (blob) {
        blobs.push({ id, blob });
      }
      updates.push(statements.length);
      statements.push({ sql: updateSql, args });
      inserts.push(statements.length);
      statements.push({ sql: insertSql, args: {
        ...args, $ch: ch, $session: sid, $seq: Math.max(seq, 0), $role: m.role, $ts: tsMs(m.created_at), $text: text,
      } });
      if (!this.staging && INDEXED_ROLES.has(m.role)) {
        statements.push(...indexMessage(id, this.wordsFts, true));
      }
    }
    if (statements.length) await flush();
    this.enrichedTotal += enriched;
    return added;
  }

  async close() {
    try {
      if (!this.heavy && !this.staging) await this.db.execute("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch { /* ignore */ }
    finally {
      this.heavy?.close();
      this.db.close();
    }
  }
}
