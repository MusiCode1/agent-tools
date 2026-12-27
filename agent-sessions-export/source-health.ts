#!/usr/bin/env bun
/**
 * source-health.ts — האם כל שיחה שנמצאת על הדיסק הגיעה למסד.
 *
 * בדיקת הסכמות רואה רשומה שהשתנתה. היא לא רואה קורא שמחזיר אפס שיחות, קובץ
 * שאף קורא לא פותח, או שיחה שנקראה ולא נשמרה. כאן סופרים כל מקור בנפרד מהקורא
 * שלו, ומשווים שלושה מספרים: כמה יש על הדיסק, כמה הקורא מחזיר, כמה במסד.
 *
 *   bun source-health.ts --state-dir DIR     # כותב health.md ו-health.json, ורושם שינויים ל-health-events.jsonl
 *   bun source-health.ts                     # מדפיס בלבד
 *
 * קריאה בלבד: המקורות נפתחים readonly, והמסד נפתח דרך אותה תצורת קריאה של `ask`.
 * הדוח מכיל מזהי שיחות, נתיבים וספירות, בלי תוכן. הוא רק מתעד; קוד היציאה 0 גם כשיש בעיות.
 */
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { findAntigravity, readAntigravity } from "./antigravity-store";
import { codexTitles, indexCodexSessions, readCodexSession } from "./codex-store";
import { dbTarget, openReadIndex } from "./connection";
import { findStores, readStore } from "./cursor-store";
import { indexClaudeJsonl, readJsonlSession } from "./jsonl-meta";
import { opencodeDbPath, readOpencode } from "./opencode-store";

import { keepMessage, keepSession } from "./message-filter";

type Msg = { role: string; content: string; lean?: string };
/** שיחה אחת כפי שהיא על הדיסק. `read` מחזיר null כשהקורא לא מזהה שיחה. */
type Found = { title?: string; id: string; path: string; changed: number; read: () => { id: string; messages: Msg[] } | null; hasTalk: () => boolean };
type ProblemKind = "unopened" | "failed" | "empty" | "missing" | "behind";
export type Problem = { source: string; kind: ProblemKind; id: string; path: string; detail?: string };
export type SourceCount = { onDisk: number; inDb: number; noTalk: number; tooNew: number; problems: number; newest?: string };
export type Health = { date: string; db: "ok" | "unreachable"; sources: Record<string, SourceCount>; problems: Problem[] };

const HOUR = 3_600_000;
/** המשיכה רצה כל 20 דקות; שיחה שזזה בשעה וחצי האחרונות עוד לא אמורה להיות שלמה במסד. */
const GRACE = 1.5 * HOUR;
/** ספירת ההודעות נבדקת רק בשיחות שזזו בשבוע האחרון. */
const RECENT = 7 * 24 * HOUR;

export const LABEL: Record<ProblemKind, string> = {
  unopened: "שיחה שאף קורא לא פותח",
  failed: "הקורא נכשל",
  empty: "יש שיחה על הדיסק, והקורא מחזיר אפס הודעות",
  missing: "נקראת, ולא הגיעה למסד",
  behind: "במסד פחות הודעות ממה שהקורא מחזיר",
};

function files(root: string, match: (name: string) => boolean): string[] {
  const out: string[] = [];
  const stack = existsSync(root) ? [root] : [];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { continue; }
    for (const e of entries) {
      const p = join(dir, e);
      try { if (statSync(p).isDirectory()) stack.push(p); else if (match(e)) out.push(p); } catch { /* נמחק בינתיים */ }
    }
  }
  return out.sort();
}

const mtime = (p: string) => { try { return statSync(p).mtimeMs; } catch { return 0; } };
const contains = (p: string, re: RegExp) => { try { return re.test(readFileSync(p, "utf8")); } catch { return true; } };
const stored = (messages: Msg[]) => messages.filter(m => keepMessage(m.role, m.lean ?? m.content)).length;

/** קובצי JSONL: הספירה היא של כל הקבצים תחת השורש, והאינדקס של הקורא נבדק מולה. */
function jsonl(roots: string[], index: Map<string, string>, talk: RegExp, read: (p: string) => { messages: Msg[] } | null): { found: Found[]; unopened: string[] } {
  const known = new Map([...index].map(([id, p]) => [p, id]));
  const all = roots.flatMap((r) => files(r, (e) => e.endsWith(".jsonl")));
  return {
    unopened: all.filter((p) => !known.has(p) && contains(p, talk)),
    found: all.filter((p) => known.has(p)).map((path) => {
      const id = known.get(path)!;
      return { id, path, changed: mtime(path), hasTalk: () => contains(path, talk), read: () => { const r = read(path); return r && { id, messages: r.messages }; } };
    }),
  };
}

/** OpenCode: כל טבלה שיש בה session_id ו-data נחשבת טבלת שיחה, כולל טבלה שהקורא עוד לא מכיר. */
function opencodeTalk(path: string): Map<string, number> {
  const out = new Map<string, number>();
  const db = new Database(path, { readonly: true });
  try {
    db.exec("pragma busy_timeout=5000");
    for (const { name } of db.query("select name from sqlite_master where type='table'").all() as { name: string }[]) {
      const cols = (db.query(`pragma table_info("${name}")`).all() as { name: string }[]).map((c) => c.name);
      if (!/message|part/.test(name) || !cols.includes("session_id")) continue;
      const time = cols.includes("time_updated") ? "max(time_updated)" : "0";
      for (const r of db.query(`select session_id id, ${time} t from "${name}" group by 1`).all() as { id: string; t: number }[]) {
        out.set(r.id, Math.max(out.get(r.id) ?? 0, Number(r.t)));
      }
    }
  } finally { db.close(); }
  return out;
}

export function scan(home: string, antigravitySince = 0): { source: string; found: Found[]; unopened: string[]; failed?: string }[] {
  const claude = join(home, ".claude", "projects");
  const codex = [join(home, ".codex", "sessions"), join(home, ".codex", "archived_sessions")];
  const out: ReturnType<typeof scan> = [
    { source: "claude_code", ...jsonl([claude], indexClaudeJsonl(home), /"type":\s*"(user|assistant)"/, readJsonlSession) },
    // אותה שיחה יכולה להימצא גם ב-sessions וגם בארכיון; הקורא פותח עותק אחד בכוונה.
    { source: "codex", ...jsonl(codex, indexCodexSessions(home), /"role":\s*"(user|assistant)"/, readCodexSession) },
  ];
  const titles = codexTitles(home);
  for (const f of out[1]!.found) f.title = titles.get(f.id);
  const codexIds = out[1]!.found.map((f) => f.id);
  out[1]!.unopened = out[1]!.unopened.filter((p) => !codexIds.some((id) => basename(p).includes(id)));

  const known = new Set(findStores(home).map((s) => s.path));
  out.push({
    source: "cursor",
    unopened: files(join(home, ".cursor"), (e) => e === "store.db").filter((p) => !known.has(p)),
    found: findStores(home).map(({ path, kind }) => ({
      id: basename(dirname(path)), path, changed: Math.max(mtime(path), mtime(path + "-wal")),
      hasTalk: () => { const db = new Database(path, { readonly: true }); try { return Boolean(db.query("select 1 from blobs where length(data) > 2 limit 1").get()); } finally { db.close(); } },
      read: () => { const s = readStore(path, kind); return s && { id: s.agentId ?? basename(dirname(path)), messages: s.messages }; },
    })),
  });
  out.push({
    source: "antigravity", unopened: [],
    found: findAntigravity(home, antigravitySince).map(({ id, path, title }) => ({
      id, path, title, changed: mtime(path), hasTalk: () => contains(path, /"USER_EXPLICIT"/),
      read: () => { const r = readAntigravity(path); return r && { id, messages: r.messages }; },
    })),
  });

  const db = opencodeDbPath(home);
  if (existsSync(db)) {
    const row: (typeof out)[number] = { source: "opencode", unopened: [], found: [] };
    const read = new Map<string, Msg[]>();
    try { for (const s of readOpencode(db)) read.set(s.id, s.messages); }
    catch (e) { row.failed = e instanceof Error ? e.message : String(e); }
    try {
      row.found = [...opencodeTalk(db)].map(([id, changed]) => ({
        id, path: db, changed, hasTalk: () => true, read: () => { const messages = read.get(id); return messages ? { id, messages } : null; },
      }));
    } catch (e) { row.failed ??= e instanceof Error ? e.message : String(e); }
    out.push(row);
  }
  return out;
}

export type Lookup = { has: (id: string) => boolean; counts: (ids: string[]) => Promise<Map<string, number>> };

/** הבדיקה עצמה. בלי `lookup` (המסד לא נגיש) נבדקים רק הדיסק והקוראים. */
export async function check(home: string, lookup: Lookup | null, now = Date.now(), antigravitySince = 0): Promise<Health> {
  const health: Health = { date: new Date(now).toISOString(), db: lookup ? "ok" : "unreachable", sources: {}, problems: [] };
  for (const { source, found, unopened, failed } of scan(home, antigravitySince)) {
    const c: SourceCount = { onDisk: found.length + unopened.length, inDb: 0, noTalk: 0, tooNew: 0, problems: 0 };
    const add = (kind: ProblemKind, id: string, path: string, detail?: string) => { c.problems++; health.problems.push({ source, kind, id, path, detail }); };
    if (failed) add("failed", "*", source, failed);
    for (const p of unopened) add("unopened", basename(p), p);
    const expect = new Map<string, { n: number; f: Found }>();
    let newest = 0;
    for (const f of found) {
      if (!keepSession(f.title)) { c.noTalk++; continue; }
      newest = Math.max(newest, f.changed);
      let there = lookup?.has(f.id) ?? false;
      const recent = now - f.changed < RECENT;
      if (there && !recent) { c.inDb++; continue; }
      if (now - f.changed < GRACE) { if (there) c.inDb++; else c.tooNew++; continue; }
      if (failed) continue; // כבר דווח פעם אחת על המקור כולו
      try {
        const r = f.read();
        there ||= Boolean(r && lookup?.has(r.id));
        const n = r ? stored(r.messages) : 0;
        if (there) { c.inDb++; if (n) expect.set(r!.id, { n, f }); }
        if (!n) {
          if (!there && !r?.messages.length && f.hasTalk()) add("empty", f.id, f.path);
          else if (!there) c.noTalk++;
        } else if (!there && lookup) add("missing", r!.id, f.path);
      } catch (e) { add("failed", f.id, f.path, e instanceof Error ? e.message : String(e)); }
    }
    if (lookup && expect.size) {
      const counts = await lookup.counts([...expect.keys()]);
      for (const [id, { n, f }] of expect) if ((counts.get(id) ?? 0) < n) add("behind", id, f.path, `${counts.get(id) ?? 0} / ${n}`);
    }
    if (newest) c.newest = new Date(newest).toISOString();
    health.sources[source] = c;
  }
  return health;
}

async function lookupDb(): Promise<Lookup> {
  const db = await openReadIndex(dbTarget());
  const ids = new Set((await db.execute("select session_id from sessions")).rows.map((r) => String(r.session_id)));
  return {
    has: (id) => ids.has(id),
    counts: async (wanted) => {
      const out = new Map<string, number>();
      for (let i = 0; i < wanted.length; i += 50) {
        const part = wanted.slice(i, i + 50);
        const { rows } = await db.execute({ sql: `select session_id id, count(*) n from messages where session_id in (${part.map(() => "?")}) group by 1`, args: part });
        for (const r of rows) out.set(String(r.id), Number(r.n));
      }
      return out;
    },
  };
}

const key = (p: Problem) => [p.source, p.kind, p.id, p.path].join(" ");

export function report(h: Health): string {
  const lines = [
    `# שלמות איסוף הסשנים`, ``,
    `נבדק: ${h.date}. בעיות: ${h.problems.length}.` + (h.db === "ok" ? "" : " ⚠️ המסד לא נגיש, ולכן נבדקו רק הדיסק והקוראים."), ``,
    `| מקור | על הדיסק | במסד | בלי שיחה | חדש מכדי לבדוק | בעיות | שינוי אחרון |`, `|---|---:|---:|---:|---:|---:|---|`,
    ...Object.entries(h.sources).map(([s, c]) => `| ${s} | ${c.onDisk} | ${c.inDb} | ${c.noTalk} | ${c.tooNew} | ${c.problems} | ${c.newest?.slice(0, 16) ?? ""} |`),
  ];
  for (const kind of Object.keys(LABEL) as ProblemKind[]) {
    const ps = h.problems.filter((p) => p.kind === kind);
    if (!ps.length) continue;
    lines.push(``, `## ${LABEL[kind]} (${ps.length})`, ``, ...ps.slice(0, 50).map((p) => `- ${p.source} \`${p.id}\`${p.detail ? ` · ${p.detail}` : ""} · ${p.path}`));
    if (ps.length > 50) lines.push(`- ועוד ${ps.length - 50}; הרשימה המלאה ב-health.json`);
  }
  return lines.join("\n") + "\n";
}

/** כותב את המצב ורושם רק מה שהופיע או נעלם מאז הריצה הקודמת. */
export function record(h: Health, dir: string) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "health.json");
  const prev: Problem[] = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).problems : [];
  const before = new Set(prev.map(key)), after = new Set(h.problems.map(key));
  const events = [
    ...h.problems.filter((p) => !before.has(key(p))).map((p) => ({ date: h.date, event: "appeared", ...p })),
    // בלי מסד אי אפשר לדעת שמשהו נפתר.
    ...(h.db === "ok" ? prev.filter((p) => !after.has(key(p))).map((p) => ({ date: h.date, event: "gone", ...p })) : []),
    ...(h.db === "ok" ? [] : [{ date: h.date, event: "db-unreachable" }]),
  ];
  if (events.length) appendFileSync(join(dir, "health-events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  if (h.db !== "ok") for (const p of prev) if (!after.has(key(p))) h.problems.push(p);
  writeFileSync(path, JSON.stringify(h, null, 2) + "\n");
  writeFileSync(join(dir, "health.md"), report(h));
}

if (import.meta.main) {
  const i = process.argv.indexOf("--state-dir");
  let since = 0;
  try { since = Date.parse(JSON.parse(readFileSync(join(homedir(), ".config", "agent-sessions", "config.json"), "utf8")).antigravity_since ?? "") || 0; } catch { /* בלי תצורה */ }
  let lookup: Lookup | null = null;
  try { lookup = await lookupDb(); } catch (e) { console.error(`✗ המסד לא נגיש: ${e instanceof Error ? e.message : String(e)}`); }
  const h = await check(homedir(), lookup, Date.now(), since);
  if (i >= 0) record(h, process.argv[i + 1]!);
  console.log(report(h));
}
