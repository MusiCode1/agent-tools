#!/usr/bin/env bun
/**
 * dump.ts — ייצוא **דלתא** של ה-DB כ-SQL דחוס.
 *
 * למה דלתא ולא dump מלא: ‏dump מונוליטי נכתב מחדש בכל ריצה, ולכן git
 * שומר blob חדש בכל קומיט. קובץ-דלתא נכתב **פעם אחת ולעולם לא שוב**,
 * ולכן אפשר לקמט ולדחוף בתדירות אמיתית בלי לנפח כלום.
 *
 * 🔑 וזה מה שסוגר את חור-הגיבוי: נמדד שהארכיון קומט 6 פעמים בלבד על
 *    6,448 קבצים, והאחרון לפני 5 שבועות — כלומר ה-churn הנמוך שלו היה
 *    תוצר של אי-גיבוי, לא של עיצוב.
 *
 * הדלתא נשענת על `messages.updated_at`, שנקבע גם בהוספה וגם בהעשרה —
 * ולכן היא תופסת גם שורות שהועשרו מאוחר יותר, לא רק חדשות.
 * היא גם נושאת את `heavy`, שכלל אינו קיים בארכיון ה-.json.
 *
 *   bun dump.ts --dir ~/Projects/agent-sessions/dumps
 *   bun dump.ts --dir X --since 0        # מאפס — דלתא מלאה
 *   bun dump.ts --dir X --dry            # כמה היה יוצא, בלי לכתוב
 *
 * שחזור: ‏zcat dumps/*.sql.gz | sqlite3 new.db
 */
import type { Client, InValue } from "@libsql/client";
import { dbTarget, openHeavy, openIndex, serverTargetKey } from "./connection";
import { MESSAGE_COLUMNS, SESSION_COLUMNS, isTextColumn, sqlBytes } from "./columns";
import { WRITE_BATCH_BYTES } from "./write-batch";
import { acquireWriterLock, SCHEMA, INDEXES, WORDS_FTS_SCHEMA } from "./db.ts";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { gzipSync } from "node:zlib";

const argv = process.argv.slice(2);
const flag = (k: string, d?: string) => {
  const i = argv.findIndex((a) => a === `--${k}` || a.startsWith(`--${k}=`));
  if (i < 0) return d;
  const a = argv[i]!;
  return a.includes("=") ? a.split("=").slice(1).join("=") : argv[i + 1] ?? d;
};
const has = (k: string) => argv.some((a) => a === `--${k}` || a.startsWith(`--${k}=`));

const target = dbTarget(flag("db"));
const DIR = flag("dir");
const DRY = has("dry");
/** תקרת-קטע ב-MB **לא-דחוסים**. ‏🛑 GitHub דוחה קובץ מעל 100MB, ומזהיר מעל 50.
 *  נמדד 12/10/2026 על 6 קטעים: היחס **אינו אחיד** — ‏2.63:1 בממוצע, אבל
 *  ‏1.875:1 בקטע שרוב-רובו `heavy` (‏zlib שכבר דחוס אינו נדחס שוב), ושם
 *  ‏120MB גולמי הפיקו **64MB ארוז**. ⇒ התקרה נגזרת מהמקרה הגרוע:
 *  ‏90MB × 1.875 ≈ 48MB ארוז. */
const MAX_MB = Number(flag("max-mb", "90"));
if (!DIR && !DRY) { console.error("✗ חסר --dir <תיקיית dumps>  (או --dry)"); process.exit(2); }
if (target.path !== undefined && !existsSync(target.path)) {
  console.error(`✗ אין DB ב-${target.path}`); process.exit(1);
}
if (!Number.isFinite(MAX_MB) || MAX_MB <= 0) throw new Error("--max-mb must be positive");

// Restore as legacy SQLite with inline heavy; undecodable archive text and
// embedded NULs retain their original bytes rather than crossing JSON as text.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function quote(value: unknown, asText: boolean): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    const bytes = Buffer.from(value instanceof Uint8Array ? value : new Uint8Array(value));
    const blob = `X'${bytes.toString("hex")}'`;
    if (!asText) return blob;
    try {
      const decoded = utf8.decode(bytes);
      if (!decoded.includes("\0")) return quote(decoded, true);
    } catch { /* use original bytes below */ }
    return `CAST(${blob} AS TEXT)`;
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * 🛑 ה-FTS הוא external-content ו**מאוכלס סלקטיבית** — רק `user`+`assistant`
 *    (‏`INDEXED_ROLES` ב-db.ts). ‏`VALUES('rebuild')` המובנה של FTS5 היה
 *    מאנדקס **גם** שורות-כלים, כלומר DB משוחזר שמתנהג אחרת מהמקור.
 *    לכן השחזור מאכלס במפורש, ולכן הקובץ הזה נכתב ליד הקטעים.
 */
const RESTORE_DOC = `# שחזור ה-DB מקטעי הדלתא

\`\`\`bash
# 1. להחיל את הקטעים **לפי הסדר**. כל קטע נושא את הסכמה (IF NOT EXISTS),
#    ולכן אין צורך ליצור DB מראש.
for f in $(ls dumps/*.sql.gz | sort); do zcat "$f" | sqlite3 restored.db; done

# 2. לאכלס את ה-FTS. 🛑 **לא** 'rebuild' המובנה — הוא מאנדקס גם שורות-כלים.
#    🛑 וגם לא \`DELETE FROM messages_fts\` — על external-content הוא מחזיר
#       SQLITE_CORRUPT_VTAB (\"database disk image is malformed\"). נמדד 12/10/2026.
sqlite3 -bail restored.db <<'FTS_SQL'
  BEGIN;
  ${WORDS_FTS_SCHEMA}
  INSERT INTO messages_fts(messages_fts) VALUES('delete-all');
  INSERT INTO messages_fts(rowid, text)
    SELECT rowid, text FROM messages WHERE role IN ('user','assistant');
  INSERT INTO messages_words_fts(messages_words_fts) VALUES('delete-all');
  INSERT INTO messages_words_fts(rowid, text)
    SELECT rowid, text FROM messages WHERE role IN ('user','assistant');
  COMMIT;
FTS_SQL

# 3. אימות
sqlite3 restored.db "select count(*) from messages; select count(*) from sessions;"
sqlite3 restored.db "select count(*) from messages_fts where messages_fts match 'שיבוץ';"
sqlite3 restored.db "select count(*) from messages_words_fts where messages_words_fts match 'שיבוץ';"
\`\`\`

הקטעים הם append-only: קובץ שנכתב לעולם אינו נדרס, ולכן אפשר להחיל
תוספת חדשה על DB שכבר שוחזר בלי להתחיל מחדש.
`;

const WM_KEY = "dump_watermark";
const statePath = target.path === undefined ? resolve(flag("state") ?? join(homedir(), ".local", "state",
  "agent-sessions", "dumps", createHash("sha256").update(serverTargetKey(target)).digest("hex").slice(0, 16) + ".watermark")) : undefined;
const releaseWriterLock = statePath && DRY ? undefined : acquireWriterLock(statePath ?? target.path!);

function atomicWrite(path: string, value: string | Buffer) {
  const temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try { writeFileSync(fd, value); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(temp, path);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function syncDirectory(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

async function readHeavyParts(heavy: Client, id: string): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let total = 0, bytes = 0;
  // Limit each Hrana response independently of the size of the full payload.
  for (let part = 0; ; part++) {
    const { rows: [row] } = await heavy.execute({
      sql: `SELECT part, total_bytes, data FROM message_heavy_parts
            WHERE message_id = ? ${part > 0 ? "AND part >= ?" : ""} ORDER BY part LIMIT 1`,
      args: part > 0 ? [id, part] : [id],
    });
    if (!row) break;
    const size = Number(row.total_bytes);
    const data = Buffer.from(row.data as ArrayBuffer);
    if (Number(row.part) !== part || !Number.isSafeInteger(size) || size <= 0
        || (part > 0 && size !== total) || !data.byteLength || data.byteLength > WRITE_BATCH_BYTES
        || bytes + data.byteLength > size) {
      throw new Error(`invalid heavy parts for message ${id}`);
    }
    total = size;
    bytes += data.byteLength;
    chunks.push(data);
  }
  if (!chunks.length) return undefined; // Legacy empty inline BLOB.
  if (bytes !== total) throw new Error(`incomplete heavy parts for message ${id}`);
  return Buffer.concat(chunks, total);
}

try {
  const db = openIndex(target);
  try {
    const heavy = target.path === undefined ? openHeavy(target) : undefined;
    try {
      if (!heavy && !DRY) await db.execute("CREATE TABLE IF NOT EXISTS export_state (key TEXT PRIMARY KEY, value TEXT)");
      const prior = flag("since") ?? (statePath
        ? (existsSync(statePath) ? readFileSync(statePath, "utf8").trim() : -1)
        : (await db.execute({ sql: "SELECT value FROM export_state WHERE key = ?", args: [WM_KEY] })).rows[0]?.value ?? -1);
      const since = Number(prior);
      if (!Number.isSafeInteger(since)) throw new Error("--since and dump_watermark must be integer milliseconds");
      // Writers assign updated_at inside their index transaction. New commits
      // sort after this bound. A row enriched mid-dump belongs to a later delta.
      const upper = (await db.execute("SELECT MAX(updated_at) AS ceiling FROM messages")).rows[0].ceiling;
      const hasHeavyParts = heavy && (await heavy.execute(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'message_heavy_parts'",
      )).rows.length > 0;
      const messageColumns = heavy ? MESSAGE_COLUMNS.filter(c => c !== "heavy") : MESSAGE_COLUMNS;
      const pageSize = 100;
      const sessIdsSeen = new Set<string>();
      const runStamp = new Date().toISOString().replace(/[:T.]/g, "-").slice(0, -1) + "-" + randomUUID().slice(0, 8);
      let maxWm = since;
      let totalRows = 0, rawBytes = 0, gzBytes = 0, part = 0;

      const insert = (table: string, columns: string[], row: Record<string, unknown>) =>
        `INSERT OR REPLACE INTO ${table}(${columns.join(",")}) VALUES(${columns.map(c => quote(row[c], isTextColumn(c))).join(",")});`;
      const newChunk = () => ({
        lines: [SCHEMA.trim(), WORDS_FTS_SCHEMA, INDEXES.trim(), "PRAGMA foreign_keys=OFF;", "BEGIN;"],
        bytes: 0, sessions: new Set<string>(), messages: 0,
      });
      let chunk = newChunk();
      function saveChunk() {
        if (!chunk.messages) return;
        part++;
        const body = Buffer.from([
          `-- agent-sessions delta part ${part} · ${new Date().toISOString()}`,
          `-- since=${since} → ${maxWm} · ${chunk.sessions.size} סשנים · ${chunk.messages} הודעות`,
          ...chunk.lines, "COMMIT;", "",
        ].join("\n"), "utf8");
        const gz = gzipSync(body, { level: 9 });
        rawBytes += body.length;
        gzBytes += gz.length;
        if (!DRY) {
          mkdirSync(DIR!, { recursive: true });
          if (part === 1) writeFileSync(join(DIR!, "RESTORE.md"), RESTORE_DOC);
          const out = join(DIR!, `${runStamp}-part${String(part).padStart(6, "0")}.sql.gz`);
          atomicWrite(out, gz);
          console.log(`${out}  (${(gz.length / 1e6).toFixed(1)}MB · ${chunk.messages} הודעות)`);
        }
        chunk = newChunk();
      }

      // NULL updated_at predates the delta mechanism and belongs to a full dump.
      for (const historical of since < 0 ? [true, false] : [false]) {
        let rowid = Number.MIN_SAFE_INTEGER;
        let time = since;
        while (historical || upper !== null) {
          const where = historical ? "updated_at IS NULL AND rowid > ?"
            : "updated_at > ? AND updated_at <= ? AND (updated_at, rowid) > (?, ?)";
          const args: InValue[] = historical ? [rowid] : [since, upper, time, rowid];
          const { rows } = await db.execute({
            sql: `SELECT rowid, ${sqlBytes(messageColumns)} FROM messages WHERE ${where}
                  ORDER BY updated_at, rowid LIMIT ${pageSize}`,
            args,
          });
          if (!rows.length) break;

          const ids = [...new Set(rows.filter(row => row.session_id !== null)
            .map(row => Buffer.from(row.session_id as ArrayBuffer).toString("base64")))];
          const sessions = new Map<string, string>();
          if (ids.length) {
            const found = await db.execute({
              sql: `SELECT ${sqlBytes(SESSION_COLUMNS)} FROM sessions
                    WHERE session_id IN (${ids.map(() => "CAST(? AS TEXT)").join(",")})`,
              args: ids.map(id => Buffer.from(id, "base64")),
            });
            for (const session of found.rows) {
              sessions.set(Buffer.from(session.session_id as ArrayBuffer).toString("base64"),
                insert("sessions", SESSION_COLUMNS, session));
            }
          }
          const heavyById = new Map<string, unknown>();
          if (heavy) {
            const ids = rows.map(row => Buffer.from(row.id as ArrayBuffer).toString("utf8"));
            const columns = `FROM message_heavy WHERE message_id IN (${ids.map(() => "?").join(",")})`;
            const lengths = (await heavy.execute({
              sql: `SELECT message_id, length(heavy) AS size ${columns}`, args: ids,
            })).rows;
            let group: string[] = [];
            let size = 0;
            const fetchBlobs = async () => {
              if (!group.length) return;
              const found = await heavy.execute({
                sql: `SELECT message_id, heavy FROM message_heavy WHERE message_id IN (${group.map(() => "?").join(",")})`,
                args: group,
              });
              if (found.rows.length !== group.length) throw new Error("heavy changed while dumping");
              for (const entry of found.rows) heavyById.set(String(entry.message_id), entry.heavy);
              group = [];
              size = 0;
            };
            for (const entry of lengths) {
              const blobSize = Number(entry.size);
              const id = String(entry.message_id);
              if (size + blobSize > WRITE_BATCH_BYTES) await fetchBlobs();
              if (blobSize === 0 && hasHeavyParts) {
                heavyById.set(id, await readHeavyParts(heavy, id) ?? Buffer.alloc(0));
              } else if (blobSize > WRITE_BATCH_BYTES) {
                const chunks: Buffer[] = [];
                for (let offset = 0; offset < blobSize; offset += WRITE_BATCH_BYTES) {
                  const { rows } = await heavy.execute({
                    sql: "SELECT substr(heavy, ?, ?) AS data FROM message_heavy WHERE message_id = ?",
                    args: [offset + 1, WRITE_BATCH_BYTES, id],
                  });
                  if (!rows.length) throw new Error("heavy changed while dumping");
                  chunks.push(Buffer.from(rows[0].data as ArrayBuffer));
                }
                const blob = Buffer.concat(chunks);
                if (blob.byteLength !== blobSize) throw new Error("heavy changed while dumping");
                heavyById.set(id, blob);
              } else {
                group.push(id);
                size += blobSize;
              }
            }
            await fetchBlobs();
          }

          for (const row of rows) {
            const id = Buffer.from(row.id as ArrayBuffer).toString("utf8");
            const sid = row.session_id === null ? "" : Buffer.from(row.session_id as ArrayBuffer).toString("base64");

            const sessionLine = sessions.get(sid);
            const messageLine = insert("messages", MESSAGE_COLUMNS, heavy ? { ...row, heavy: heavyById.get(id) ?? null } : row);
            const lineBytes = (line: string) => Buffer.byteLength(line) + 1;
            const addBytes = lineBytes(messageLine) + (sessionLine && !chunk.sessions.has(sid) ? lineBytes(sessionLine) : 0);
            if (chunk.messages && chunk.bytes + addBytes > MAX_MB * 1e6) saveChunk();
            if (sessionLine && !chunk.sessions.has(sid)) {
              chunk.lines.push(sessionLine);
              chunk.sessions.add(sid);
              sessIdsSeen.add(sid);
              chunk.bytes += lineBytes(sessionLine);
            }
            chunk.lines.push(messageLine);
            chunk.bytes += lineBytes(messageLine);
            chunk.messages++;
            totalRows++;
            rowid = Number(row.rowid);
            time = Number(row.updated_at ?? 0);
            maxWm = Math.max(maxWm, time);
          }
          if (rows.length < pageSize) break;
        }
      }
      saveChunk();
      if (!DRY && totalRows) {
        syncDirectory(DIR!);
        if (statePath) {
          atomicWrite(statePath, String(maxWm) + "\n");
          syncDirectory(dirname(statePath));
        } else {
          await db.execute({
            sql: "INSERT OR REPLACE INTO export_state(key, value) VALUES (?, ?)",
            args: [WM_KEY, String(maxWm)],
          });
        }
      }
      console.log(`${totalRows} הודעות · ${sessIdsSeen.size} סשנים · ${(rawBytes / 1e6).toFixed(2)}MB → ${(gzBytes / 1e6).toFixed(2)}MB ארוז · ${part} קטעים`);
      if (!totalRows) console.log("אין שינוי מאז הדלתא הקודמת — לא נכתב קובץ.");
      else if (!DRY) console.log(`watermark → ${maxWm}`);
    } finally { heavy?.close(); }
  } finally { db.close(); }
} finally { releaseWriterLock?.(); }
