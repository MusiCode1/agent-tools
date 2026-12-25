/** Recognises `ask` calls in commands, and reads the results that `ask` printed. */
import { basename } from "node:path";
import { join, parseShell, type Simple } from "./shell";

export type Query = { term: string; flags: string[]; dynamic: boolean; piped: boolean; toolId: string; t: number; result?: Result };
export type SourceResult = { source: string; hits: number; zero: boolean };
export type Result = { term: string; sources: SourceResult[]; paths: string[]; sessionProjects: string[]; problems: Problem[] };
export type Problem = "zero" | "partial" | "error" | "truncated";

const WITH_VALUE = new Set(["-n", "--limit", "--context", "--kind", "--space", "--entity", "--lifecycle", "--src", "--project", "--cli",
  "--role", "--since", "--until", "--channel", "--chat", "--from", "--max-output", "--max-output-bytes", "--document-media", "--document-since"]);

const PRIVATE = /^(?:comms|diary)$/;
/**
 * Whether a command can read personal sources. Judged on the parsed words, so line breaks, quotes and spaces do not
 * hide it. A word that is only known when the command runs counts when the same text names such a source.
 */
export function readsPrivate(commands: Simple[], text: string, depth = 0): boolean {
  const named = /(?<![\w-])(?:comms|diary|msg|chats|contacts)(?![\w-])/.test(text);
  return commands.some(({ argv }) => {
    // A command for another shell, such as `ssh host "ask …"`, is one word here.
    if (depth < 4 && argv.some((w) => /\bask\s/.test(w) && readsPrivate(parseShell(w), text, depth + 1))) return true;
    const at = argv.findIndex((w) => basename(w) === "ask");
    if (at < 0) return false;
    const rest = argv.slice(at + 1);
    if (/^(?:msg|chats|contacts)$/.test(rest.find((w) => !w.startsWith("-")) ?? "")) return true;
    if (named && rest.some((w) => w.includes("$"))) return true;
    return rest.some((w, i) => /^--(?:c|co|com|comm|comms|di|dia|diar|diary)$/.test(w)
      || (/^--sr?c?=/.test(w) ? w.replace(/^[^=]*=/, "") : /^--sr?c?$/.test(rest[i - 1] ?? "") ? w : "").split(/[,\s]+/).some((s) => PRIVATE.test(s)));
  });
}

/** Whether a search looks at old sessions. Without a flag that names documents, it does. */
export const searchesSessions = (flags: string[]) => flags.some((f) => /^--(?:sessions|troubleshoot)$/.test(f) || /^--src=.*sessions/.test(f))
  || !flags.some((f) => /^--(?:knowledge|howto|runbooks|facts|decisions|docs|code|history|src=)/.test(f));

/** Whether a command runs `ask` in a way that `askCalls` does not follow, such as `xargs ask` or `ssh host "ask …"`. */
export const hidesAsk = (commands: Simple[]) => commands.some(({ argv }) => argv.slice(1).some((w) => basename(w) === "ask" || /(?:^|[\s;&|(/])ask\s/.test(w)));

/** Commands and tools that bring in the text of another session. */
export const READS_SESSION = /session_(?:state|read|get|messages|history|events|wait)|\.(?:codex|claude)\/?["'\s]|rollout-|\bask\b[^\n;|&]*\bsession\b|\bsq\s|\.codex\/(?:archived_)?sessions|\.claude\/projects|agent-sessions|thread_(?:read|search|wait)|read_thread|task_status|statev2|list_events/;

export function askCalls(commands: Simple[]): { term: string; flags: string[]; dynamic: boolean; piped: boolean }[] {
  const calls = [];
  for (const { argv, dynamic, pipedTo } of commands) {
    if (basename(argv[0] ?? "") !== "ask") continue;
    const flags: string[] = [], words: string[] = [];
    let literal = false;
    for (let i = 1; i < argv.length; i++) {
      const word = argv[i]!;
      if (literal || !/^-{1,2}[a-z]/.test(word)) words.push(word);
      else if (WITH_VALUE.has(word)) flags.push(`${word}=${argv[++i] ?? ""}`);
      else flags.push(word);
      if (word === "--") literal = true;
    }
    if (words[0] === "--") words.shift();
    const lookup = !literal && ["session", "msg", "chats", "contacts"].includes(words[0] ?? "");
    if (lookup || flags.includes("--help") || flags.includes("-h") || flags.includes("--status")) continue;
    if (!words.length && !flags.length) continue;
    calls.push({ term: words.join(" "), flags, dynamic, piped: /^(?:head|tail|grep|rg|sed|cut|awk)$/.test(pipedTo ?? "") });
  }
  return calls;
}

const HEADER = /^(.*?) · (?:knowledge|sessions|comms|diary)\b.*\[מקורות: ([^\]]*?) · ctx=\d+\]\s*$/;
/** `  title · path   [tags]  (+2 copies)`. Only the path is always there. Context lines are indented further. */
const HIT = /^ {2}(?=\S)(?:.* · )?((?:~?\/)?[^\s·/[(][^·[]*?\/[^·[]*?)(?: {3}\[[^\]]*\])?(?: {2}\(\+\d[^)]*\))?\s*$/;
/** Everything `ask` prints inside a section. Another line belongs to the next command, so the section is over. */
const IN_SECTION = /^(?: {2}\S| {5}|$)/;
/** Only an empty document search counts. A search in old sessions says nothing about the documents. */
const isEmpty = (sources: SourceResult[]) => {
  const documents = sources.filter((s) => s.source === "knowledge");
  return documents.length > 0 && documents.every((s) => s.zero);
};
const SESSION_HIT = /^ {2}[^·]+ · ([^·]+) · [^·]+(?: · [^·]+)? {4}ask session /;

/** Whether a tool result shows parts of old sessions, no matter which command printed it. */
export const showsSessions = (text: string, results: Result[]) => /\bask session [\w-]/.test(text)
  || results.some((r) => r.sources.some((s) => s.source === "sessions" && !s.zero));

/** Tool output may wrap the text of a command in JSON. Returns every string that can hold `ask` output. */
export function unwrap(text: string): string[] {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return [text];
  const found: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === "string") found.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && "results" in parsed && "term" in parsed) return [text];
    walk(parsed);
    return found;
  } catch { return [text]; }
}

/** Private sources that a result was read from, no matter how the command was written. */
export function resultSources(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\[מקורות: ([^\]\n]*?) · ctx=\d+\]/g)) m[1]!.split(/[,\s·]+/).forEach((s) => out.add(s));
  for (const m of text.matchAll(/"sources":\[([^\]]*)\],"context"/g)) m[1]!.split(",").forEach((s) => out.add(s.replace(/["\\]/g, "")));
  return [...out].filter(Boolean);
}

function fromJson(line: string): Result | null {
  let data;
  try { data = JSON.parse(line); } catch { return null; }
  if (!data || typeof data.term !== "string" || !Array.isArray(data.results)) return null;
  const problems = new Set<Problem>();
  if (data.output_truncated) problems.add("truncated");
  const sources: SourceResult[] = [], paths: string[] = [], sessionProjects: string[] = [];
  for (const r of data.results) {
    const hits = Array.isArray(r.hits) ? r.hits : [];
    if (r.status === "partial" || r.scan_capped) problems.add("partial");
    if (r.status === "error" || r.error) problems.add("error");
    sources.push({ source: r.source, hits: hits.length, zero: !hits.length });
    for (const h of hits) {
      if (r.source === "knowledge" && typeof h.path === "string") paths.push(h.path);
      if (r.source === "sessions") sessionProjects.push(String(h.project ?? "?"));
    }
  }
  if (isEmpty(sources)) problems.add("zero");
  return { term: data.term, sources, paths, sessionProjects, problems: [...problems] };
}

export function parseResults(text: string): Result[] {
  const out: Result[] = [];
  for (const chunk of unwrap(text)) {
    let current: Result | null = null, section = "";
    const finish = () => {
      if (!current) return;
      if (isEmpty(current.sources)) current.problems.push("zero");
      current.problems = [...new Set(current.problems)];
      out.push(current); current = null;
    };
    for (const line of chunk.split("\n")) {
      if (line.startsWith('{"term":')) { finish(); const r = fromJson(line); if (r) out.push(r); continue; }
      const header = HEADER.exec(line);
      if (header) { finish(); current = { term: header[1]!, sources: [], paths: [], sessionProjects: [], problems: [] }; section = ""; continue; }
      if (!current) continue;
      const c: Result = current;
      const empty = /^— (\w+): (אין תוצאות|לא הוצגו תוצאות)/.exec(line);
      if (empty) {
        const none = empty[2] === "אין תוצאות"; // The other wording means that hits were left out.
        if (!none) c.problems.push("partial");
        c.sources.push({ source: empty[1]!, hits: 0, zero: none }); section = ""; continue;
      }
      const start = /^── (\w+) ──/.exec(line);
      if (start) {
        section = start[1]!; c.sources.push({ source: section, hits: 0, zero: false });
        if (line.includes("מגבלת הסריקה הושגה")) c.problems.push("partial");
        continue;
      }
      if (line.startsWith("⚠️")) {
        if (/קוצר|תקציב/.test(line)) c.problems.push("truncated");
        else if (/זמין|שגיא|נכשל/.test(line)) c.problems.push("error");
        continue;
      }
      if (/^ {2}(?:חיפוש מורחב חלקי|מגבלת הסריקה)/.test(line)) { c.problems.push("partial"); continue; }
      if (!IN_SECTION.test(line)) { section = ""; continue; }
      const last = c.sources.at(-1);
      if (section === "knowledge" && last) { const m = HIT.exec(line); if (m) { c.paths.push(m[1]!); last.hits++; } }
      if (section === "sessions" && last) { const m = SESSION_HIT.exec(line); if (m) { c.sessionProjects.push(m[1]!.trim()); last.hits++; } }
    }
    finish();
  }
  return out;
}

/** Files that a read-only command names. */
export function openedFiles(commands: Simple[], cwd: string): string[] {
  const out: string[] = [];
  let dir = cwd;
  for (const { argv } of commands) {
    const name = basename(argv[0] ?? "");
    if (name === "cd" && argv[1] && !argv[1].includes("$")) { dir = join(dir, argv[1]); continue; }
    if (!/^(?:cat|sed|head|tail|less|nl|bat|awk|grep|rg|jq|git)$/.test(name)) continue;
    let words = argv.slice(1).filter((w) => !w.startsWith("-"));
    if (/^(?:sed|awk|grep|rg|jq)$/.test(name)) words = words.slice(1);
    if (name === "git") {
      if (!argv.includes("show")) continue;
      words = words.flatMap((w) => /^[^:]+:(.+)$/.exec(w)?.[1] ?? []);
    }
    for (const word of words) if (/\.[A-Za-z0-9]{1,8}$/.test(word) && !/[*$\n]|:\/\//.test(word)) out.push(join(dir, word));
  }
  return out;
}

export { parseShell };
