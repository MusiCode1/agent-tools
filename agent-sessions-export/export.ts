#!/usr/bin/env bun
/**
 * agent-sessions-export — מייצא סשני סוכנים מארכיון cass לריפו דאטה.
 *
 * קורא מ-agent_search.db בקריאה-בלבד. לא מריץ cass, לא נועל, לא כותב אליה.
 * append-only: סשן שכבר יוצא לא נכתב מחדש.
 *
 * dry-run כברירת מחדל. --apply כדי לכתוב.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, existsSync, readFileSync, writeFileSync, appendFileSync, realpathSync, renameSync, lstatSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { messageId, sha } from "./message-id";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { findStores, readStore, storeSignature } from "./cursor-store";
import { redact, type RedactStats } from "./redact";
import { repairStagedJson } from "./staged-json";
import { readOpencode, opencodeDbPath, opencodeSignature } from "./opencode-store";
import { indexClaudeJsonl, readJsonlMeta, readJsonlSession } from "./jsonl-meta";
import { findAntigravity, readAntigravity } from "./antigravity-store";
import { RETENTION_MS, toolInputs, toolTrailStart } from "./tool-trail";
import { indexCodexSessions, readCodexSession, codexTitles } from "./codex-store";
import { acquireWriterLock, SessionsDb, StageBatchReady, schemaProbeReport, type DbMsg, type DbSession } from "./db";
import { dbTarget, serverTargetKey } from "./connection";

type Route = { match?: string; match_source?: string; repo: string | null; label?: string };
type Config = {
  machine: string;
  project_roots: string[];
  resolve_symlinks: boolean;
  repos: Record<string, string>;
  default: string;
  routes: Route[];
  cass_db?: string;
  /** דילוג על שיחות Antigravity שקובץ התמליל שלהן לא השתנה מאז המועד הזה (ISO).
   *  למכונה שה-home שלה הועתק ממכונה אחרת: בלי זה אותן שיחות נשמרות פעמיים. */
  antigravity_since?: string;
  db_path?: string;
};

const HOME = homedir();
const CONFIG_PATH = process.env.AGENT_SESSIONS_CONFIG ?? join(HOME, ".config", "agent-sessions", "config.json");
const APPLY = process.argv.includes("--apply");

// ---------- בורר פלט: קבצים / DB / שניהם ----------
const OUT_RAW = process.argv.find((a) => a.startsWith("--out="))?.split("=")[1] ?? "both";
if (!["files", "db", "both"].includes(OUT_RAW)) die(`--out לא חוקי: ${OUT_RAW} (files|db|both)`);
const OUT = OUT_RAW as "files" | "db" | "both";
/** מאכלס את ה-DB מהמקורות החיים, בלי לכתוב קבצים ובלי דילוגי-"כבר קיים".
 *  נחוץ כי השדות החדשים (extra/heavy/usage) חיים ב-raw ולא בארכיון. */
const DB_BACKFILL = process.argv.includes("--db-backfill");
const WANT_FILES = DB_BACKFILL ? false : OUT !== "db";
const WANT_DB = DB_BACKFILL ? true : OUT !== "files";
const REBUILD_DB = process.argv.includes("--rebuild-db");

/** גרסת סכימת הייצוא. העלאה גורמת לכתיבה מחדש של קבצים ישנים בריצה הבאה,
 *  כך ששינוי פורמט לא מותיר חצי ארכיון בגרסה ישנה.
 *  2 = נוספה jsonl_meta (agent_setting, git_branch, is_sidechain, …) */
const EXPORT_VERSION = 3;

function die(msg: string): never {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

// ---------- config ----------
if (!existsSync(CONFIG_PATH)) die(`אין קונפיג ב-${CONFIG_PATH}`);
const cfg: Config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
for (const k of ["machine", "project_roots", "repos", "default"] as const) {
  if (!cfg[k]) die(`חסר שדה '${k}' ב-${CONFIG_PATH}`);
}
// שורש שהוגדר ולא קיים = השערה שגויה על המכונה. נכשלים בקול.
for (const r of cfg.project_roots) {
  if (!existsSync(r)) die(`project_root לא קיים: ${r}\nהקונפיג לא מתאים למכונה הזאת. לא ממשיך.`);
}
if (!cfg.repos[cfg.default]) die(`default '${cfg.default}' אינו ברשימת repos`);

const stageArg = process.argv.find(a => a.startsWith("--stage-max-mib="));
const stageMiB = stageArg === undefined ? undefined : Number(stageArg.slice("--stage-max-mib=".length));
const stageSinceArg = process.argv.find(a => a.startsWith("--stage-since="));
const stageSince = stageSinceArg === undefined ? undefined : Number(stageSinceArg.slice("--stage-since=".length));
const stageSeed = process.argv.find(a => a.startsWith("--stage-seed="))?.slice("--stage-seed=".length);
const dbPathArg = process.argv.find(a => a.startsWith("--db-path="))?.slice("--db-path=".length);
const stagePath = join(HOME, ".local", "state", "agent-sessions", "source-stage.sqlite3");
if (stageMiB !== undefined && (!Number.isSafeInteger(stageMiB) || stageMiB < 1 || stageMiB > 128
    || !APPLY || OUT !== "db" || DB_BACKFILL || REBUILD_DB
    || dbPathArg !== undefined || process.argv.some(a => a.startsWith("--machine=")))) {
  die("staging requires --apply --out=db and a budget of 1–128 MiB");
}
if ((stageSeed !== undefined || stageSince !== undefined) && stageMiB === undefined) {
  die("--stage-seed and --stage-since require --stage-max-mib");
}
if (stageSince !== undefined && (!Number.isSafeInteger(stageSince) || stageSince < -1
    || stageSinceArg !== `--stage-since=${stageSince}`)) {
  die("invalid staging acknowledgement cursor");
}
const staging = stageMiB !== undefined;
const target = dbTarget(staging ? stagePath : dbPathArg, cfg.db_path);
const targetLabel = target.path ?? target.url;
const remoteWriter = WANT_DB && target.path === undefined;
const writerMachine = process.env.AGENT_SESSIONS_WRITER_MACHINE;
if (writerMachine && target.path === undefined && (REBUILD_DB || (APPLY && WANT_DB))
    && cfg.machine !== writerMachine) {
  die("central export writes require the configured writer machine");
}
const useDbSignatures = remoteWriter || staging;
const stateSuffix = remoteWriter && target.path === undefined
  ? ".libsql-" + createHash("sha256").update(serverTargetKey(target)).digest("hex").slice(0, 16) + (WANT_FILES ? "" : "-db")
  : "";
const statePath = staging ? stagePath + ".signatures.json"
  : join(HOME, ".config", "agent-sessions", `export-state${stateSuffix}.json`);
const lockPath = target.path ?? statePath;
/** עקיפת שם-המכונה — לטעינת ארכיון של מכונה אחרת לאותו DB. */
const MACHINE = process.argv.find((a) => a.startsWith("--machine="))?.split("=")[1] ?? cfg.machine;

// ---------- rebuild-db: בונה את ה-DB מהארכיון הקיים (meta/*.json), בלי cass ----------
if (REBUILD_DB) {
  const releaseWriterLock = acquireWriterLock(lockPath);
  let files = 0, added = 0, bad = 0;
  try {
    const sdb = await SessionsDb.open(target);
    try {
      sdb.fillOnly = true;
      for (const root of Object.values(cfg.repos)) {
        if (!root) continue;
        const metaDir = join(root, "data", MACHINE, "meta");
        if (!existsSync(metaDir)) continue;
        for (const rel of new Bun.Glob("**/*.json").scanSync(metaDir)) {
          let entry: { session: DbSession; messages: DbMsg[] };
          try { entry = JSON.parse(readFileSync(join(metaDir, rel), "utf8")); }
          catch { bad++; continue; }
          if (!entry?.session || !Array.isArray(entry.messages)) { bad++; continue; }
          added += await sdb.upsertSession(entry.session, entry.messages);
          files++;
        }
      }
    } finally { await sdb.close(); }
  } finally { releaseWriterLock(); }
  console.log(`rebuild-db [${MACHINE}] → ${targetLabel}\n  ${files} קבצי-מטא · ${added} הודעות חדשות · ${bad} דילוגים`);
  process.exit(0);
}

const DB_PATH = cfg.cass_db ?? join(HOME, ".local/share/coding-agent-search/agent_search.db");
// cass is one source among several. A machine without it still has the direct readers below —
// Claude JSONL, Codex, Antigravity, Cursor, opencode — so a missing cass DB is skipped out loud instead of
// stopping the whole export. Measured 2026-11-18: on a machine whose cass index had been stale
// for two months, every newer session had come from the direct readers.
const HAVE_CASS = existsSync(DB_PATH);
if (!HAVE_CASS) console.error(`⚠️ ארכיון cass לא נמצא (${DB_PATH}); מדלג עליו, וממשיך עם הקוראים הישירים`);

// ---------- helpers ----------
const globToRe = (g: string) => new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");

function resolvePath(p: string): string {
  if (!cfg.resolve_symlinks) return p;
  try { return realpathSync(p); } catch { return p; }
}

/** מנתב לריפו לפי workspace, ובהיעדרו לפי source_path. null = דילוג. */
function routeOf(ws: string | null, src: string | null): { repo: string | null; label?: string } {
  const hit = (pat: string, v: string) => globToRe(pat).test(v) || globToRe(pat + "/*").test(v);
  const gate = (r: { repo: string | null; label?: string }) =>
    r.repo && offlineRepos.has(r.repo) ? { repo: null } : r;
  for (const r of cfg.routes ?? []) {
    if (ws && r.match && hit(r.match, ws)) return gate({ repo: r.repo, label: r.label });
    if (!ws && src && r.match_source && hit(r.match_source, src)) return gate({ repo: r.repo, label: r.label });
  }
  return gate({ repo: cfg.default });
}

/** סולם גזירת התווית. מחזיר גם איזה נתיב לרשום בטבלה (null = לא לרשום). */
function labelOf(ws: string | null, paths: Record<string, string>): { label: string; registerPath: string | null } {
  if (!ws) return { label: "unknown", registerPath: null };
  // 1. טבלת הניתוב — תחילית ארוכה ביותר
  let best = "", bestLabel = "";
  for (const [p, label] of Object.entries(paths)) {
    if ((ws === p || ws.startsWith(p + "/")) && p.length > best.length) { best = p; bestLabel = label; }
  }
  if (bestLabel) return { label: bestLabel, registerPath: null };
  // 2. שורש פרויקטים — הסגמנט הראשון תחתיו. רק כאן רושמים.
  const roots = [...cfg.project_roots].sort((a, b) => b.length - a.length);
  for (const root of roots) {
    if (ws.startsWith(root + "/")) {
      const seg = ws.slice(root.length + 1).split("/")[0];
      if (seg) return { label: seg, registerPath: root + "/" + seg };
    }
  }
  // 3-4. דליים גנריים — לעולם לא נרשמים כתחילית, אחרת הם בולעים הכול
  if (ws === HOME || ws.startsWith(HOME + "/")) return { label: "home", registerPath: null };
  const seg = ws.split("/").filter(Boolean)[0];
  return { label: seg || "unknown", registerPath: null };
}

/** קובץ קיים נחשב עדכני רק אם הוא בגרסת הסכימה הנוכחית *וגם* לא איבד הודעות. */
function isCurrent(p: string, msgCount: number): boolean {
  try {
    const prev = JSON.parse(readFileSync(p, "utf8"));
    const v = prev?.session?.export_version ?? 1;
    return v >= EXPORT_VERSION && (prev?.session?.message_count ?? 0) >= msgCount;
  } catch { return false; }   // קובץ פגום — נכתוב מחדש
}

/** Sanitize structured payloads before serializing them into the archive. */
function redactDeep<T>(v: T | undefined, stats: RedactStats): T | undefined {
  if (v == null) return undefined;
  if (!staging) {
    try { return JSON.parse(redact(JSON.stringify(v), stats)) as T; }
    catch { return undefined; }
  }

  const raw = JSON.stringify(v);
  const filtered = redact(raw, stats);
  try { return JSON.parse(filtered) as T; }
  catch { return repairStagedJson(raw, filtered) as T; }
}

const safeName = (id: string) => (id.split("/").pop() || id).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
const iso = (ms: number | null) => (ms == null ? null : new Date(ms > 1e11 ? ms : ms * 1000).toISOString());

// ---------- repo configs ----------
type RepoState = { root: string; paths: Record<string, string>; dirty: boolean; indexLines: string[] };
const repoState: Record<string, RepoState> = {};
/** ריפו ששורשו אינו קיים — מדלגים עליו, לא כותבים.
 *
 * 🛑 למה זה קיים: ריפו `vault` יושב על **mount של rclone**
 * (`/path/to/private-vault`). כשה-mount נופל, הנתיב עדיין "קיים"
 * כתיקיית-עגינה ריקה — ו-`mkdirSync` היה כותב סשנים לדיסק המקומי,
 * מתחת לנקודת העגינה. הם נעלמים מהעין ברגע שה-mount חוזר, ואף אחד
 * לא מקבל שגיאה.
 *
 * הסימן הוא תת-התיקייה: `sessions/` קיימת **רק** כשה-mount מחובר.
 * ריפו לא-זמין → `routeOf` מחזיר `null` → דילוג. הסשן לא אובד: הוא
 * לא נרשם ב-`index.jsonl`, ולכן ייוצא בריצה הבאה אחרי שה-mount חוזר.
 */
const offlineRepos = new Set<string>();
for (const [name, root] of Object.entries(cfg.repos)) {
  if (!existsSync(root)) {
    offlineRepos.add(name);
    console.error(`⚠️  ריפו '${name}' לא זמין (${root}) — מדלג. ייוצא בריצה הבאה.`);
  }
  const cp = join(root, "data", cfg.machine, "config.json");
  let paths: Record<string, string> = {};
  if (existsSync(cp)) paths = JSON.parse(readFileSync(cp, "utf8")).paths ?? {};
  repoState[name] = { root, paths, dirty: false, indexLines: [] };
}

if (staging && offlineRepos.size) die("staging requires all configured archive routes to be online");

// ---------- read archive ----------
const db = HAVE_CASS ? new Database(DB_PATH, { readonly: true }) : null;
const convs = !db ? [] : db.query(`
  SELECT c.*, a.name AS agent_name, w.path AS workspace_path
  FROM conversations c
  LEFT JOIN agents a ON a.id = c.agent_id
  LEFT JOIN workspaces w ON w.id = c.workspace_id
  ORDER BY c.started_at
`).all() as any[];
const msgStmt = db?.query(`SELECT role, author, created_at, content FROM messages WHERE conversation_id = ? ORDER BY idx`);

// אינדקס .jsonl של Claude — מטא-דאטה שקיימת במקור ו-cass לא שימרה
// (agent_setting, git_branch, is_sidechain, cli_version, ספירת attachments).
// נמדד: cass מחזיקה extra_json ל-2.6% מההודעות בלבד. העלות: 3.5s ל-536 קבצים.
const jsonlIdx = indexClaudeJsonl(HOME);
const codexIdx = indexCodexSessions(HOME);
const codexTitleMap = codexTitles(HOME);

// ---------- plan ----------
type Stat = { convs: number; bytes: number };
const stats: Record<string, Record<string, Stat>> = {};
let skippedRoute = 0, alreadyDone = 0, written = 0, totalBytes = 0;
const redactStats: RedactStats = {};
// DB נגזר — מקביל לקבצים. upsert אידמפוטנטי; מאוכלס רק לסשנים שנכתבים
// בריצה הזו. לאכלוס מהארכיון הקיים: --rebuild-db.
const releaseWriterLock = APPLY && WANT_DB ? acquireWriterLock(lockPath) : null;
let state: Record<string, string> = {};
if (staging) {
  const stageFile = lstatSync(stagePath, { throwIfNoEntry: false });
  if (stageFile && (!stageFile.isFile() || stageFile.nlink !== 1)) die("unsafe staging DB path");
  const legacy = dbTarget(cfg.db_path ?? join(HOME, ".cache", "agent-sessions", "sessions.db"));
  const legacyFile = legacy.path && statSync(legacy.path, { throwIfNoEntry: false });
  if (legacy.path === stagePath
      || (stageFile && legacyFile && stageFile.dev === legacyFile.dev && stageFile.ino === legacyFile.ino)) {
    die("staging DB aliases the legacy DB");
  }
  const hasState = existsSync(statePath);
  if (hasState && !stageFile) die("staging DB is missing while its signatures still exist");
  const seedPath = hasState ? statePath : stageSeed;
  if (!seedPath) die("first staging run requires --stage-seed from a verified baseline");
  state = JSON.parse(readFileSync(seedPath, "utf8"));
  if (!state || typeof state !== "object" || Array.isArray(state)
      || Object.values(state).some(value => typeof value !== "string")) {
    die("invalid staging signatures");
  }
} else if (existsSync(statePath)) {
  try { state = JSON.parse(readFileSync(statePath, "utf8")); } catch { state = {}; }
}
const trailStart = toolTrailStart();
const trailOldest = trailStart === undefined ? undefined : Math.max(trailStart, Date.now() - RETENTION_MS);
const sdb = releaseWriterLock ? await SessionsDb.open(target, stageMiB, stageSince === undefined ? undefined : { since: stageSince, machine: cfg.machine }) : null;
if (sdb && stageSince !== undefined) {
  try {
    await sdb.drainStage(stageSince, cfg.machine);
  } catch (error) {
    await sdb.close();
    releaseWriterLock?.();
    throw error;
  }
}
async function captureSession(...args: Parameters<SessionsDb["upsertSession"]>) {
  try {
    return await sdb!.upsertSession(...args);
  } catch (error) {
    if (!(error instanceof StageBatchReady)) throw error;
    await sdb!.close();
    releaseWriterLock?.();
    console.error("source staging paused after a committed batch; backlog remains");
    // The committed prefix is ready to stream; source signatures stay untouched.
    process.exit(0);
  }
}

const historyKey = "staging:history:v1:";
const nextState: Record<string, string> = staging
  ? Object.fromEntries(Object.entries(state).filter(([key]) => key.startsWith(historyKey)))
  : {};

function verifiedSnapshot(path: string, cli: string, sid: string) {
  const serialized = staging && state[historyKey + sha(JSON.stringify([cfg.machine, cli, sid]))];
  if (!serialized) return undefined;
  const anchor = JSON.parse(serialized);
  const bytes = readFileSync(path);
  if (!Number.isSafeInteger(anchor.bytes) || anchor.bytes <= 0 || anchor.bytes > bytes.length ||
      bytes[anchor.bytes - 1] !== 10 || !Number.isSafeInteger(anchor.messages) || anchor.messages < 0) {
    throw new Error("invalid staged history bounds");
  }
  const prefixBytes = bytes.subarray(0, anchor.bytes);
  if (createHash("sha256").update(prefixBytes).digest("hex") !== anchor.sha256) {
    throw new Error("staged history bytes changed");
  }
  const prefix = prefixBytes.toString("utf8");
  const reader = cli === "codex" ? readCodexSession : readJsonlSession;
  const old = reader(path, false, prefix);
  if (!old || old.messages.length !== anchor.messages) throw new Error("staged history message count changed");
  let seq = -1;
  let asides = 0;
  const ids = createHash("sha256");
  for (const message of old.messages) {
    if (message.aside) asides++;
    else { seq++; asides = 0; }
    const text = redact(redact(message.lean ?? message.content ?? ""));
    if (text || message.heavy?.length) {
      ids.update(messageId(cfg.machine, cli, sid, message.aside ? seq + "+" + asides : seq, sha(text))).update("\n");
    }
  }
  if (ids.digest("hex") !== anchor.idsSha256) throw new Error("staged history identities changed");
  return { text: bytes.toString("utf8"), characters: prefix.length, messages: old.messages, appended: bytes.length > anchor.bytes };
}
function saveSignatures(signatures: Record<string, string>) {
  mkdirSync(dirname(statePath), { recursive: true });
  const tempState = `${statePath}.${process.pid}.tmp`;
  writeFileSync(tempState, JSON.stringify(signatures, null, 2));
  renameSync(tempState, statePath);
}

function stagedFileVersion(path: string) {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return undefined;
  }
}

let incompleteStagedFiles = 0;

function stableStagedRead(path: string, version: string | undefined, complete: boolean) {
  if (complete && version !== undefined && stagedFileVersion(path) === version) return true;
  incompleteStagedFiles++;
  return false;
}

function finishStagedFile(key: string, path: string, version: string) {
  if (!staging || !APPLY || !sdb) return;
  if (stagedFileVersion(path) !== version) {
    delete nextState[key];
    incompleteStagedFiles++;
    return;
  }
  state[key] = version;
  saveSignatures(state);
}

function currentArchive(jsonPath: string, mdPath: string, messageCount: number): boolean {
  return !staging && !DB_BACKFILL && existsSync(jsonPath) && (!useDbSignatures || existsSync(mdPath))
    && isCurrent(jsonPath, messageCount);
}
let dbAdded = 0;

for (const c of convs) {
  const wsRaw: string | null = c.workspace_path ?? null;
  const ws = wsRaw ? resolvePath(wsRaw) : null;

  const routed = routeOf(ws, c.source_path ?? null);
  const repoName = routed.repo;
  if (repoName === null) { skippedRoute++; continue; }
  const st = repoState[repoName];
  if (!st) die(`route מצביע לריפו '${repoName}' שאינו ב-repos`);

  const derived = labelOf(ws, st.paths);
  const project = routed.label ?? derived.label;
  const registerPath = routed.label ? null : derived.registerPath;
  const agent = c.agent_name ?? "unknown";
  const base = safeName(String(c.external_id ?? c.id));
  const mdDir = join(st.root, "data", cfg.machine, "sessions", project, agent);
  const jsonDir = join(st.root, "data", cfg.machine, "meta", project, agent);
  const jsonPath = join(jsonDir, base + ".json");
  const mdPath = join(mdDir, base + ".md");

  const msgs = msgStmt!.all(c.id) as any[];
  const cassKey = `cass:${repoName}/${String(c.id)}`;
  const cassSignature = JSON.stringify([c.external_id, c.ended_at, msgs.length, c.title, c.primary_model]);
  if (useDbSignatures && !DB_BACKFILL && state[cassKey] === cassSignature) {
    nextState[cassKey] = cassSignature;
    alreadyDone++;
    continue;
  }
  const archiveCurrent = currentArchive(jsonPath, mdPath, msgs.length);
  if (archiveCurrent && (!sdb || !useDbSignatures)) { alreadyDone++; continue; }
  const session = {
    export_version: EXPORT_VERSION,
    external_id: c.external_id, title: c.title, agent, machine: cfg.machine, project,
    workspace: wsRaw, workspace_resolved: ws !== wsRaw ? ws : undefined,
    source_path: c.source_path, origin_host: c.origin_host,
    started_at: iso(c.started_at), ended_at: iso(c.ended_at),
    primary_model: c.primary_model, estimated_cost_usd: c.estimated_cost_usd,
    total_input_tokens: c.total_input_tokens, total_output_tokens: c.total_output_tokens,
    total_cache_read_tokens: c.total_cache_read_tokens,
    total_cache_creation_tokens: c.total_cache_creation_tokens,
    grand_total_tokens: c.grand_total_tokens, approx_tokens: c.approx_tokens,
    api_call_count: c.api_call_count, tool_call_count: c.tool_call_count,
    user_message_count: c.user_message_count, assistant_message_count: c.assistant_message_count,
    message_count: msgs.length,
    ...(() => {
      const ext = c.external_id ? String(c.external_id).split("/").pop()!.replace(/\.jsonl$/, "") : null;
      const p = ext ? jsonlIdx.get(ext) : undefined;
      const m = p ? readJsonlMeta(p) : null;
      return m ? { jsonl_meta: m } : {};
    })(),
  };
  const safeMsgs = msgs.map(m => ({
    role: m.role, author: m.author, created_at: iso(m.created_at),
    content: redact(m.content ?? "", redactStats) }));
  if (sdb) dbAdded += await captureSession(session, safeMsgs, cassKey);
  if (useDbSignatures) nextState[cassKey] = cassSignature;
  if (archiveCurrent) { alreadyDone++; continue; }
  if (staging) continue;
  const jsonBody = JSON.stringify({ session, messages: safeMsgs }, null, 2);

  const md = [
    `# ${c.title ?? "(ללא כותרת)"}`, "",
    `*${agent} · ${project} · ${iso(c.started_at) ?? "?"}*`, "",
    wsRaw ? `*${wsRaw}*` : "", "", "---", "",
    ...safeMsgs.flatMap(m => [`## ${m.role === "user" ? "User" : m.role === "assistant" ? "Assistant" : m.role}`, "", m.content, "", "---", ""]),
  ].join("\n");

  const bytes = Buffer.byteLength(jsonBody) + Buffer.byteLength(md);
  (stats[repoName] ??= {});
  const s = (stats[repoName][project] ??= { convs: 0, bytes: 0 });
  s.convs++; s.bytes += bytes;
  written++; totalBytes += bytes;

  // רישום נתיב חדש בטבלת הניתוב של הריפו
  if (registerPath && !(registerPath in st.paths)) {
    st.paths[registerPath] = project; st.dirty = true;
  }
  st.indexLines.push(JSON.stringify({
    external_id: c.external_id, agent, project, workspace: wsRaw, title: c.title,
    started_at: iso(c.started_at), messages: msgs.length,
    md:   `data/${cfg.machine}/sessions/${project}/${agent}/${base}.md`,
    json: `data/${cfg.machine}/meta/${project}/${agent}/${base}.json`,
  }));

  if (APPLY && WANT_FILES) {
    mkdirSync(mdDir, { recursive: true });
    mkdirSync(jsonDir, { recursive: true });
    writeFileSync(jsonPath, jsonBody);
    writeFileSync(mdPath, md);
  }
}

// ---------- מקור שני: מאגרי store.db של Cursor ש-cass לא נוגעת בהם ----------
// קריאת כל 342 המאגרים עולה ~67 שניות גם כשאין שינוי, ולכן יש דילוג
// לפי חתימת גודל+mtime של ה-DB וה-WAL. מצב נשמר ב-.export-state.json
// שיושב מחוץ לגיט (הוא מקומי למכונה ומשתנה בכל ריצה).

const stores = findStores(HOME);
let cursorRead = 0, cursorSkipped = 0, cursorUnchanged = 0;
for (const st of stores) {
  const sig = storeSignature(st.path);
  nextState[st.path] = sig;
  if (!DB_BACKFILL && state[st.path] === sig) { cursorUnchanged++; continue; }
  const s = readStore(st.path, st.kind);
  if (!s || !s.messages.length) {
    if (useDbSignatures && !s) delete nextState[st.path];
    cursorSkipped++;
    continue;
  }
  cursorRead++;
  const wsRaw = s.cwd ?? null;
  const ws = wsRaw ? resolvePath(wsRaw) : null;
  const routed = routeOf(ws, st.path);
  const repoName = routed.repo;
  if (repoName === null) { skippedRoute++; continue; }
  const rs = repoState[repoName];
  if (!rs) continue;
  const derived = labelOf(ws, rs.paths);
  const project = routed.label ?? derived.label;
  const registerPath = routed.label ? null : derived.registerPath;
  const agent = st.kind === "chats" ? "cursor-chats" : st.kind === "sdk" ? "cursor-sdk" : "cursor-acp";
  const base = safeName(s.agentId ?? st.path.split("/").slice(-2)[0]!);
  const mdDir = join(rs.root, "data", cfg.machine, "sessions", project, agent);
  const jsonDir = join(rs.root, "data", cfg.machine, "meta", project, agent);
  const jsonPath = join(jsonDir, base + ".json");
  const mdPath = join(mdDir, base + ".md");
  const archiveCurrent = currentArchive(jsonPath, mdPath, s.messages.length);
  if (archiveCurrent && (!sdb || !useDbSignatures)) { alreadyDone++; continue; }

  const session = {
    export_version: EXPORT_VERSION,
    external_id: s.agentId, title: s.title, agent, machine: cfg.machine, project,
    workspace: wsRaw, source_path: st.path, store_kind: st.kind,
    started_at: iso(s.createdAt ?? null), message_count: s.messages.length,
    parent_session_id: s.parentAgentId, cursor_mode: s.mode,
    blob_stats: s.blobStats,
  };
  const safeCursor = s.messages.map((m) => ({ ...m, content: redact(m.content, redactStats) }));
  if (sdb) dbAdded += await captureSession(session, safeCursor, st.path);
  if (archiveCurrent) { alreadyDone++; continue; }
  if (staging) continue;
  const jsonBody = JSON.stringify({ session, messages: safeCursor }, null, 2);
  const md = [
    `# ${s.title ?? "(ללא כותרת)"}`, "",
    `*${agent} · ${project} · ${iso(s.createdAt ?? null) ?? "?"}*`, "",
    wsRaw ? `*${wsRaw}*` : "", "", "---", "",
    ...safeCursor.flatMap((m) => [`## ${m.role}`, "", m.content, "", "---", ""]),
  ].join("\n");

  const bytes = Buffer.byteLength(jsonBody) + Buffer.byteLength(md);
  (stats[repoName] ??= {});
  const stt = (stats[repoName][project] ??= { convs: 0, bytes: 0 });
  stt.convs++; stt.bytes += bytes;
  written++; totalBytes += bytes;
  if (registerPath && !(registerPath in rs.paths)) { rs.paths[registerPath] = project; rs.dirty = true; }
  rs.indexLines.push(JSON.stringify({
    external_id: s.agentId, agent, project, workspace: wsRaw, title: s.title,
    started_at: iso(s.createdAt ?? null), messages: s.messages.length,
    md: `data/${cfg.machine}/sessions/${project}/${agent}/${base}.md`,
    json: `data/${cfg.machine}/meta/${project}/${agent}/${base}.json`,
  }));
  if (APPLY && WANT_FILES) {
    mkdirSync(mdDir, { recursive: true });
    mkdirSync(jsonDir, { recursive: true });
    writeFileSync(jsonPath, jsonBody);
    writeFileSync(mdPath, md);
  }
}


// ---------- מקור שלישי: opencode.db ----------
// מאגר SQLite יחיד לכל הסשנים. cass קוראת אותו, אבל רק לילית — וכמו
// Cursor, אין לו קבצים שה-recoll יכול לאנדקס חי. חתימה אחת לכל ה-DB:
// אם ה-WAL או ה-DB לא זזו, אין מה לבדוק.
const ocDb = opencodeDbPath(HOME);
let ocRead = 0, ocUnchanged = 0, ocFailed = false;
const ocSig = opencodeSignature(ocDb);
nextState[ocDb] = ocSig;
if (!DB_BACKFILL && state[ocDb] === ocSig) ocUnchanged = 1;
let ocSessions: ReturnType<typeof readOpencode> = [];
if (!ocUnchanged) {
  try { ocSessions = readOpencode(ocDb); }
  catch (error) {
    // One unreadable source must not stop the others. Without a signature the next run retries.
    ocFailed = true;
    delete nextState[ocDb];
    console.error(`✗ opencode.db לא נקרא: ${error instanceof Error ? error.message : String(error)}`);
  }
}
// The file signature covers the whole store. Each session also has its own, so that a new
// conversation does not rewrite old ones, some of which cass stored with different text.
if (ocUnchanged || ocFailed) for (const [key, sig] of Object.entries(state)) if (key.startsWith("opencode:")) nextState[key] = sig;
for (const s of ocSessions) {
  const sigKey = `opencode:${s.id}`;
  const sig = `${s.messages.length}:${s.messages.reduce((n, m) => n + m.content.length, 0)}`;
  nextState[sigKey] = sig;
  if (!DB_BACKFILL && state[sigKey] === sig) continue;
  const wsRaw = s.directory ?? null;
  const ws = wsRaw ? resolvePath(wsRaw) : null;
  const routed = routeOf(ws, ocDb);
  const repoName = routed.repo;
  if (repoName === null) { skippedRoute++; continue; }
  const rs = repoState[repoName];
  if (!rs) continue;
  const derived = labelOf(ws, rs.paths);
  const project = routed.label ?? derived.label;
  const registerPath = routed.label ? null : derived.registerPath;
  const agent = "opencode";
  const base = safeName(s.id);
  const mdDir = join(rs.root, "data", cfg.machine, "sessions", project, agent);
  const jsonDir = join(rs.root, "data", cfg.machine, "meta", project, agent);
  const jsonPath = join(jsonDir, base + ".json");
  const mdPath = join(mdDir, base + ".md");
  const archiveCurrent = currentArchive(jsonPath, mdPath, s.messages.length);
  if (archiveCurrent && (!sdb || !useDbSignatures)) { alreadyDone++; continue; }
  ocRead++;
  const session = {
    export_version: EXPORT_VERSION,
    external_id: s.id, title: s.title, agent, machine: cfg.machine, project,
    workspace: wsRaw, source_path: ocDb, opencode_agent: s.agent,
    started_at: iso(s.createdAt ?? null), ended_at: iso(s.updatedAt ?? null),
    estimated_cost_usd: s.cost, total_input_tokens: s.tokensIn, total_output_tokens: s.tokensOut,
    total_cache_read_tokens: s.tokensCacheRead, total_cache_creation_tokens: s.tokensCacheWrite,
    tokens_reasoning: s.tokensReasoning, model: s.model,
    parent_session_id: s.parentId, fork_session_id: s.forkSessionId,
    message_count: s.messages.length,
  };
  const safe = s.messages.map((m) => ({ ...m, content: redact(m.content, redactStats) }));
  if (sdb) dbAdded += await captureSession(session, safe, sigKey);
  if (archiveCurrent) { alreadyDone++; continue; }
  if (staging) continue;
  const jsonBody = JSON.stringify({ session, messages: safe }, null, 2);
  const md = [
    `# ${s.title ?? "(ללא כותרת)"}`, "",
    `*${agent} · ${project} · ${iso(s.createdAt ?? null) ?? "?"}*`, "",
    wsRaw ? `*${wsRaw}*` : "", "", "---", "",
    ...safe.flatMap((m) => [`## ${m.role}`, "", m.content, "", "---", ""]),
  ].join("\n");
  const bytes = Buffer.byteLength(jsonBody) + Buffer.byteLength(md);
  (stats[repoName] ??= {});
  const stt = (stats[repoName][project] ??= { convs: 0, bytes: 0 });
  stt.convs++; stt.bytes += bytes;
  written++; totalBytes += bytes;
  if (registerPath && !(registerPath in rs.paths)) { rs.paths[registerPath] = project; rs.dirty = true; }
  rs.indexLines.push(JSON.stringify({
    external_id: s.id, agent, project, workspace: wsRaw, title: s.title,
    started_at: iso(s.createdAt ?? null), messages: s.messages.length,
    md: `data/${cfg.machine}/sessions/${project}/${agent}/${base}.md`,
    json: `data/${cfg.machine}/meta/${project}/${agent}/${base}.json`,
  }));
  if (APPLY && WANT_FILES) {
    mkdirSync(mdDir, { recursive: true });
    mkdirSync(jsonDir, { recursive: true });
    writeFileSync(jsonPath, jsonBody);
    writeFileSync(mdPath, md);
  }
}


// ---------- מקור רביעי: Claude Code ישירות מה-.jsonl ----------
// מחליף את cass כמקור ל-claude_code. cass נתנה 1,686 שיחות בלי מודל ובלי
// ענף; כאן 536 קבצים חיים עם מודל, ענף, פרסונה וחותמות זמן — 5.7 שניות.
// (הפער במספרים הוא בכוונה: cass מחזיקה גם ~1,151 שנמחקו מהדיסק, והן
// כבר יוצאו. המקור הזה מכסה את מה שקיים עכשיו, לפני המחיקה הבאה.)
let claudeRead = 0;
for (const [sid, jsonlPath] of jsonlIdx) {
  const sigKey = `jsonl:${jsonlPath}`;
  const sig = staging ? stagedFileVersion(jsonlPath) : storeSignature(jsonlPath);
  if (sig === undefined) {
    incompleteStagedFiles++;
    continue;
  }
  if (!DB_BACKFILL && state[sigKey] === sig) {
    nextState[sigKey] = sig;
    continue;
  }
  const history = verifiedSnapshot(jsonlPath, "claude_code", sid);
  const r = readJsonlSession(jsonlPath, staging, history?.text, history?.characters);
  if (staging && !stableStagedRead(jsonlPath, sig, r?.complete ?? false)) continue;
  if (!r) {
    if (!useDbSignatures) nextState[sigKey] = sig;
    continue;
  }
  nextState[sigKey] = sig;
  const oldCount = history?.messages.length ?? 0;
  if (history) {
    if (r.messages.length < oldCount) throw new Error("staged history order changed");
    r.messages.splice(0, oldCount, ...history.messages);
    if (r.messages.length === oldCount && !history.appended) {
      finishStagedFile(sigKey, jsonlPath, sig);
      continue;
    }
  }
  const wsRaw = r.meta.cwd ?? null;
  const ws = wsRaw ? resolvePath(wsRaw) : null;
  const routed = routeOf(ws, jsonlPath);
  const repoName = routed.repo;
  if (repoName === null) { skippedRoute++; continue; }
  const rs = repoState[repoName];
  if (!rs) continue;
  const derived = labelOf(ws, rs.paths);
  const project = routed.label ?? derived.label;
  const registerPath = routed.label ? null : derived.registerPath;
  const agent = "claude_code";
  const base = safeName(sid);
  const mdDir = join(rs.root, "data", cfg.machine, "sessions", project, agent);
  const jsonDir = join(rs.root, "data", cfg.machine, "meta", project, agent);
  const jsonPath = join(jsonDir, base + ".json");
  const mdPath = join(mdDir, base + ".md");
  const archiveCurrent = currentArchive(jsonPath, mdPath, r.messages.length);
  if (archiveCurrent && (!sdb || !useDbSignatures)) { alreadyDone++; continue; }
  claudeRead++;
  const session = {
    export_version: EXPORT_VERSION,
    external_id: sid, title: r.messages[0]?.content.slice(0, 80), agent,
    machine: cfg.machine, project, workspace: wsRaw, source_path: jsonlPath,
    started_at: r.meta.started_at, ended_at: r.meta.ended_at,
    primary_model: r.meta.primary_model, message_count: r.messages.length,
    jsonl_meta: r.meta,
  };
  const safe = r.messages.map((m, index) => index < oldCount ? m : ({
    ...m,
    content: redact(m.content, redactStats),
    // lean הוא מה שנכתב לעמודה text במסד (db.ts) ול-JSON של הארכיון
    lean: m.lean === undefined ? undefined : redact(m.lean, redactStats),
    extra: redactDeep(m.extra, redactStats),
    heavy: undefined,
    toolTrail: toolInputs(m, trailOldest),
  }));
  if (sdb) dbAdded += await captureSession(session, safe, sigKey, oldCount);
  finishStagedFile(sigKey, jsonlPath, sig);
  if (archiveCurrent) { alreadyDone++; continue; }
  if (staging) continue;
  const jsonBody = JSON.stringify(
    { session, messages: safe.map(({ heavy, toolTrail, ...rest }) => rest) }, null, 2);
  const md = [
    `# ${session.title ?? "(ללא כותרת)"}`, "",
    `*${agent} · ${project} · ${r.meta.started_at?.slice(0, 19) ?? "?"}*`, "",
    wsRaw ? `*${wsRaw}*` : "", "", "---", "",
    ...safe.flatMap((m) => [`## ${m.role}`, "", m.content, "", "---", ""]),
  ].join("\n");
  const bytes = Buffer.byteLength(jsonBody) + Buffer.byteLength(md);
  (stats[repoName] ??= {});
  const stt = (stats[repoName][project] ??= { convs: 0, bytes: 0 });
  stt.convs++; stt.bytes += bytes;
  written++; totalBytes += bytes;
  if (registerPath && !(registerPath in rs.paths)) { rs.paths[registerPath] = project; rs.dirty = true; }
  rs.indexLines.push(JSON.stringify({
    external_id: sid, agent, project, workspace: wsRaw, title: session.title,
    started_at: r.meta.started_at, messages: r.messages.length,
    md: `data/${cfg.machine}/sessions/${project}/${agent}/${base}.md`,
    json: `data/${cfg.machine}/meta/${project}/${agent}/${base}.json`,
  }));
  if (APPLY && WANT_FILES) {
    mkdirSync(mdDir, { recursive: true });
    mkdirSync(jsonDir, { recursive: true });
    writeFileSync(jsonPath, jsonBody);
    writeFileSync(mdPath, md);
  }
}

// ---------- מקור חמישי: Codex ישירות מה-rollouts ----------
// עד 06/09/2026 codex נכנס רק דרך cass; כשהיא פרשה הקליטה מתה בשקט
// (אפס סשני codex מאז 01/09 כאן, ואפס אי-פעם ב-mission13). הסכמה הייתה
// כתובה בסכמות (היום בריפו agent-session-schemas) אבל קורא לא נכתב. המפתח הוא ה-session_id הילידי.
let codexRead = 0;
for (const [sid, rolloutPath] of codexIdx) {
  const sigKey = `codex:${rolloutPath}`;
  const sig = staging ? stagedFileVersion(rolloutPath) : storeSignature(rolloutPath);
  if (sig === undefined) {
    incompleteStagedFiles++;
    continue;
  }
  if (!DB_BACKFILL && state[sigKey] === sig) {
    nextState[sigKey] = sig;
    continue;
  }
  const history = verifiedSnapshot(rolloutPath, "codex", sid);
  const r = readCodexSession(rolloutPath, staging, history?.text, history?.characters);
  if (staging && !stableStagedRead(rolloutPath, sig, r?.complete ?? false)) continue;
  if (!r) {
    if (!useDbSignatures) nextState[sigKey] = sig;
    continue;
  }
  if (r.waiting) console.error("source staging pending: open voice session");
  else nextState[sigKey] = sig;
  if (!r.messages.length) {
    if (!r.waiting) finishStagedFile(sigKey, rolloutPath, sig);
    continue;
  }
  const oldCount = history?.messages.length ?? 0;
  if (history) {
    if (r.messages.length < oldCount) throw new Error("staged history order changed");
    r.messages.splice(0, oldCount, ...history.messages);
    if (r.messages.length === oldCount && !history.appended) {
      if (!r.waiting) finishStagedFile(sigKey, rolloutPath, sig);
      continue;
    }
  }
  const wsRaw = r.meta.cwd ?? null;
  const ws = wsRaw ? resolvePath(wsRaw) : null;
  const routed = routeOf(ws, rolloutPath);
  const repoName = routed.repo;
  if (repoName === null) { skippedRoute++; continue; }
  const rs = repoState[repoName];
  if (!rs) continue;
  const derived = labelOf(ws, rs.paths);
  const project = routed.label ?? derived.label;
  const registerPath = routed.label ? null : derived.registerPath;
  const agent = "codex";
  const base = safeName(sid);
  const mdDir = join(rs.root, "data", cfg.machine, "sessions", project, agent);
  const jsonDir = join(rs.root, "data", cfg.machine, "meta", project, agent);
  const jsonPath = join(jsonDir, base + ".json");
  const mdPath = join(mdDir, base + ".md");
  const archiveCurrent = currentArchive(jsonPath, mdPath, r.messages.length);
  if (archiveCurrent && (!sdb || !useDbSignatures)) { alreadyDone++; continue; }
  codexRead++;
  // כותרת: thread_name מ-session_index אם יש; אחרת ההודעה האמיתית הראשונה
  // (ולא רשומת-בקרה, שהיא לרוב הראשונה בקובץ).
  const firstReal = r.messages.find((m) => m.role !== "control" && !m.content.startsWith("["));
  const session = {
    export_version: EXPORT_VERSION,
    external_id: sid, title: codexTitleMap.get(sid) ?? firstReal?.content.slice(0, 80), agent,
    machine: cfg.machine, project, workspace: wsRaw, source_path: rolloutPath,
    started_at: r.meta.started_at, ended_at: r.meta.ended_at,
    primary_model: r.meta.primary_model, message_count: r.messages.length,
    jsonl_meta: r.meta,
  };
  const safe = r.messages.map((m, index) => index < oldCount ? m : ({
    ...m,
    content: redact(m.content, redactStats),
    // lean הוא מה שנכתב לעמודה text במסד (db.ts) ול-JSON של הארכיון
    lean: m.lean === undefined ? undefined : redact(m.lean, redactStats),
    extra: redactDeep(m.extra, redactStats),
    heavy: undefined,
    toolTrail: toolInputs(m, trailOldest),
  }));
  if (sdb) dbAdded += await captureSession(session, safe, sigKey, oldCount);
  if (!r.waiting) finishStagedFile(sigKey, rolloutPath, sig);
  if (archiveCurrent) { alreadyDone++; continue; }
  if (staging) continue;
  const jsonBody = JSON.stringify(
    { session, messages: safe.map(({ heavy, toolTrail, ...rest }) => rest) }, null, 2);
  const md = [
    `# ${session.title ?? "(ללא כותרת)"}`, "",
    `*${agent} · ${project} · ${r.meta.started_at?.slice(0, 19) ?? "?"}*`, "",
    wsRaw ? `*${wsRaw}*` : "", "", "---", "",
    ...safe.flatMap((m) => [`## ${m.role}`, "", m.content, "", "---", ""]),
  ].join("\n");
  const bytes = Buffer.byteLength(jsonBody) + Buffer.byteLength(md);
  (stats[repoName] ??= {});
  const stt = (stats[repoName][project] ??= { convs: 0, bytes: 0 });
  stt.convs++; stt.bytes += bytes;
  written++; totalBytes += bytes;
  if (registerPath && !(registerPath in rs.paths)) { rs.paths[registerPath] = project; rs.dirty = true; }
  rs.indexLines.push(JSON.stringify({
    external_id: sid, agent, project, workspace: wsRaw, title: session.title,
    started_at: r.meta.started_at, messages: r.messages.length,
    md: `data/${cfg.machine}/sessions/${project}/${agent}/${base}.md`,
    json: `data/${cfg.machine}/meta/${project}/${agent}/${base}.json`,
  }));
  if (APPLY && WANT_FILES) {
    mkdirSync(mdDir, { recursive: true });
    mkdirSync(jsonDir, { recursive: true });
    writeFileSync(jsonPath, jsonBody);
    writeFileSync(mdPath, md);
  }
}

// ---------- מקור שישי: Antigravity, מה-CLI ומתוך T3 Code ----------
// עד 06/09/2026 נכנס רק דרך cass, כמו Codex, ונשאר בלי קורא אחריה.
let antigravityRead = 0;
const antigravitySince = cfg.antigravity_since ? Date.parse(cfg.antigravity_since) : 0;
if (Number.isNaN(antigravitySince)) die(`antigravity_since אינו תאריך תקין: ${cfg.antigravity_since}`);
for (const { id: sid, path: transcriptPath, info } of findAntigravity(HOME, antigravitySince)) {
  const sigKey = `antigravity:${transcriptPath}`;
  const sig = storeSignature(transcriptPath);
  nextState[sigKey] = sig;
  if (!DB_BACKFILL && state[sigKey] === sig) continue;
  const r = readAntigravity(transcriptPath);
  if (!r) {
    if (useDbSignatures) delete nextState[sigKey];
    continue;
  }
  const wsRaw = info.cwd ?? null;
  const ws = wsRaw ? resolvePath(wsRaw) : null;
  const routed = routeOf(ws, transcriptPath);
  const repoName = routed.repo;
  if (repoName === null) { skippedRoute++; continue; }
  const rs = repoState[repoName];
  if (!rs) continue;
  const derived = labelOf(ws, rs.paths);
  const project = routed.label ?? derived.label;
  const registerPath = routed.label ? null : derived.registerPath;
  const agent = "antigravity";
  const base = safeName(sid);
  const mdDir = join(rs.root, "data", cfg.machine, "sessions", project, agent);
  const jsonDir = join(rs.root, "data", cfg.machine, "meta", project, agent);
  const jsonPath = join(jsonDir, base + ".json");
  const mdPath = join(mdDir, base + ".md");
  const archiveCurrent = currentArchive(jsonPath, mdPath, r.messages.length);
  if (archiveCurrent && (!sdb || !useDbSignatures)) { alreadyDone++; continue; }
  antigravityRead++;
  const session = {
    export_version: EXPORT_VERSION,
    external_id: sid, title: redact(info.title ?? r.messages.find((m) => m.role === "user")?.content.slice(0, 80) ?? "") || undefined, agent,
    machine: cfg.machine, project, workspace: wsRaw, source_path: transcriptPath,
    started_at: r.meta.started_at, ended_at: r.meta.ended_at,
    primary_model: r.meta.primary_model, message_count: r.messages.length,
    parent_session_id: info.parent, antigravity_agent: info.agent,
    jsonl_meta: r.meta,
  };
  const safe = r.messages.map((m) => ({
    ...m,
    content: redact(m.content, redactStats),
    lean: m.lean === undefined ? undefined : redact(m.lean, redactStats),
    extra: redactDeep(m.extra, redactStats),
    heavy: undefined,
    toolTrail: toolInputs(m, trailOldest),
  }));
  if (sdb) dbAdded += await captureSession(session, safe, sigKey);
  if (archiveCurrent) { alreadyDone++; continue; }
  if (staging) continue;
  const jsonBody = JSON.stringify(
    { session, messages: safe.map(({ heavy, toolTrail, ...rest }) => rest) }, null, 2);
  const md = [
    `# ${session.title ?? "(ללא כותרת)"}`, "",
    `*${agent} · ${project} · ${r.meta.started_at?.slice(0, 19) ?? "?"}*`, "",
    wsRaw ? `*${wsRaw}*` : "", "", "---", "",
    ...safe.flatMap((m) => [`## ${m.role}`, "", m.content, "", "---", ""]),
  ].join("\n");
  const bytes = Buffer.byteLength(jsonBody) + Buffer.byteLength(md);
  (stats[repoName] ??= {});
  const stt = (stats[repoName][project] ??= { convs: 0, bytes: 0 });
  stt.convs++; stt.bytes += bytes;
  written++; totalBytes += bytes;
  if (registerPath && !(registerPath in rs.paths)) { rs.paths[registerPath] = project; rs.dirty = true; }
  rs.indexLines.push(JSON.stringify({
    external_id: sid, agent, project, workspace: wsRaw, title: session.title,
    started_at: r.meta.started_at, messages: r.messages.length,
    md: `data/${cfg.machine}/sessions/${project}/${agent}/${base}.md`,
    json: `data/${cfg.machine}/meta/${project}/${agent}/${base}.json`,
  }));
  if (APPLY && WANT_FILES) {
    mkdirSync(mdDir, { recursive: true });
    mkdirSync(jsonDir, { recursive: true });
    writeFileSync(jsonPath, jsonBody);
    writeFileSync(mdPath, md);
  }
}

// ---------- persist ----------
const dbEnriched = sdb?.enrichedTotal ?? 0;
if (sdb) await sdb.close();
if (APPLY) {
  // index.jsonl ו-config.json הם ארטיפקטים של ארכיון-הקבצים — רק אם כותבים קבצים.
  if (WANT_FILES) for (const [name, st] of Object.entries(repoState)) {
    if (!st.indexLines.length && !st.dirty) continue;
    const base = join(st.root, "data", cfg.machine);
    mkdirSync(base, { recursive: true });
    if (st.dirty) writeFileSync(join(base, "config.json"), JSON.stringify({ paths: st.paths }, null, 2));
    if (st.indexLines.length) appendFileSync(join(base, "index.jsonl"), st.indexLines.join("\n") + "\n");
  }
  // Commit source signatures only after all database and archive writes.
  // An offline route has unprocessed sessions, even when its source signature changed.
  if (!DB_BACKFILL && (!useDbSignatures || !offlineRepos.size)) {
    saveSignatures(nextState);
  }
}
releaseWriterLock?.();
if (incompleteStagedFiles) {
  throw new Error(`staging input incomplete or changed: ${incompleteStagedFiles} JSONL files`);
}

// ---------- report ----------
const mb = (b: number) => (b / 1024 / 1024).toFixed(1) + "MB";
console.log(`\n${APPLY ? "כתיבה" : "ריצה יבשה"} — מכונה ${cfg.machine}\n`);
for (const [repo, projects] of Object.entries(stats)) {
  const tc = Object.values(projects).reduce((a, s) => a + s.convs, 0);
  const tb = Object.values(projects).reduce((a, s) => a + s.bytes, 0);
  console.log(`■ ${repo}  →  ${repoState[repo]!.root}`);
  console.log(`  ${tc} שיחות · ${mb(tb)}`);
  for (const [p, s] of Object.entries(projects).sort((a, b) => b[1].convs - a[1].convs))
    console.log(`      ${String(s.convs).padStart(5)}  ${p.padEnd(34)} ${mb(s.bytes).padStart(8)}`);
  console.log();
}
console.log(`\nפלט: ${DB_BACKFILL ? "backfill" : OUT}${WANT_DB ? ` · DB ${targetLabel}${sdb ? ` · ${dbAdded} חדשות · ${dbEnriched} הועשרו` : ""}` : ""}`);
console.log(`סה"כ לכתיבה: ${written} שיחות · ${mb(totalBytes)}`);
console.log(`כבר קיימים (דילוג): ${alreadyDone}`);
console.log(`דולגו ע"י routing (repo:null): ${skippedRoute}`);
console.log(`Claude .jsonl ישיר: ${claudeRead} סשנים`);
console.log(`Codex: ${codexRead} סשנים`);
console.log(`Antigravity: ${antigravityRead} סשנים`);
console.log(`opencode.db: ${ocRead} סשנים${ocUnchanged ? " · ללא שינוי" : ocFailed ? " · הקריאה נכשלה" : ""}`);
console.log(`מאגרי Cursor store.db: ${cursorRead} נקראו · ${cursorUnchanged} ללא שינוי · ${cursorSkipped} ריקים/כשלו`);
const rTot = Object.values(redactStats).reduce((a, b) => a + b, 0);
if (rTot) console.log(`\n🔒 סודות שהוסתרו: ${rTot} — ${JSON.stringify(redactStats)}`);
const probeOut = schemaProbeReport();
if (probeOut) console.log("\n" + probeOut);
if (!APPLY) console.log(`\nלא נכתב כלום. להרצה אמיתית: bun export.ts --apply`);
