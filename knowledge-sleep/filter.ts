/**
 * Decides which part of a session may be used. The default answer is no.
 * A session has to start in a listed project. It may be used up to the first event that touches anything else, and not at
 * all when any event shows that the work is about a private subject.
 */
import { Database } from "bun:sqlite";
import type { Config } from "./config";
import { routeTo } from "./config";
import { askCalls, parseResults, parseShell, readsPrivate, resultSources } from "./ask";
import { inside, projectOf } from "./places";
import { directories, workdirs } from "./shell";
import { readSession, strings, type Parent, type SessionFile } from "./sessions";

/** Personal sources of `ask`. These hold on every instance, so they are not configurable. */
const PRIVATE_SOURCE = [
  /--(?:comm?s?|di(?:a(?:ry?)?)?)(?!\w)/,
  /\bask["',\s]+(?:msg|chats|contacts)\b/,
  /--sr?c?[=\s"',]+[^\s;|]*\b(?:comms|diary)\b/,
];
const PRIVATE_RESULTS = new Set(["comms", "diary"]);
/** Tools whose input is a request in ordinary words. In Codex the name can be inside the script. */
const REQUEST = /web_?search|^agent$|^task$|delegate_task|spawn_agent|create_threads|thread_launch|thread_send/i;
/** This process must never read its own sessions. */
const OWN = /knowledge-sleep/;

export type Scan = {
  size: number; mtimeMs: number;
  /** Whether it started in a listed project, and whether a session that it opened may be used. */
  origin: boolean; parent: boolean;
  /** The first event that must not be used, by its place in the file and its time. Null when there is none. */
  until: { n: number; t: number } | null;
  /** Why. Names of rules, never content. */
  reasons: string[];
  parents: Parent[]; asks: number;
};
export type ScanCache = Record<string, Scan>;

export class Filter {
  private deny: { reason: string; re: RegExp; words: boolean }[];
  /** Reasons that say nothing about the subject of the work. After any other one, also the searches before it may be about that subject. */
  private neutral: Set<string>;
  private route: (cwd: string) => string | null;

  constructor(private config: Config) {
    this.deny = config.deny.map((d) => ({ reason: `deny:${d.name}`, re: new RegExp(d.pattern, "iu"), words: d.words === true }));
    this.neutral = new Set(["own_process", ...config.deny.filter((d) => d.keepBefore).map((d) => `deny:${d.name}`)]);
    this.route = routeTo(config.routing.config);
  }

  /** `words` tells that people chose the words: a search, a title or a message. */
  denied(text: string, words = false): string[] {
    return this.deny.filter((d) => (words || !d.words) && d.re.test(text)).map((d) => d.reason);
  }

  /** Why a directory may not be worked in. A session can visit a scratch directory, but not start there. */
  directory(path: string, start = false): string[] {
    const reasons = this.denied(path);
    if (OWN.test(path)) reasons.push("own_process");
    if (projectOf(path, this.config)) { if (this.route(path) !== this.config.routing.repo) reasons.push("routed_elsewhere"); }
    else if (start || !this.config.scratch.some((s) => inside(path, s))) reasons.push("unlisted_directory");
    return reasons;
  }

  /** Where a session that opened another one may have started. */
  opener(path: string): boolean {
    return !this.directory(path, true).length || !this.denied(path).length && this.config.parents!.some((p) => inside(path, p)) && this.route(path) === this.config.routing.repo;
  }

  /** Reads one file completely. The result holds reasons and ids, never content. */
  scan(file: SessionFile): Scan {
    let n = 0, asks = 0, origin = false, parent = false, until: Scan["until"] = null, reasons: string[] = [], subject = false, general = false;
    const head = readSession(file, (e) => {
      n++;
      const why: string[] = [];
      let commands: ReturnType<typeof parseShell>[] = [], searches: string[] = [];
      if (e.kind === "tool") {
        commands = e.commands.map((c) => /\bask\b|\bcd\b|\bpushd\b|\bgit\b/.test(c) ? parseShell(c) : []);
        searches = commands.flatMap((c) => askCalls(c).map((q) => q.term));
        asks += searches.length;
      }
      if (e.kind === "cwd") { why.push(...this.directory(e.text, n === 1)); if (n === 1) { origin = !why.length; parent = this.opener(e.text); general = parent && !origin; } }
      else if (!origin) why.push("no_directory");
      // The user may bring in private content before any tool touches it. The text itself is never used.
      if (e.kind === "user" || e.kind === "note") { why.push(...this.denied(e.text, true)); if (OWN.test(e.text)) why.push("own_process"); }
      if (e.kind === "tool") {
        // Decoded too: in JSON a line break is `\n`, and its `n` would join the word after it.
        const text = [e.raw, ...e.commands, ...strings(e.raw)].join("\n");
        if (PRIVATE_SOURCE.some((re) => re.test(text)) || commands.some((c) => readsPrivate(c, text))) why.push("private_source");
        if (OWN.test(text)) why.push("own_process");
        why.push(...this.denied(e.name + "\n" + text), ...this.denied(searches.join("\n"), true));
        if ([e.name, ...[...e.raw.matchAll(/\btools\.(\w+)\(/g)].map((m) => m[1]!)].some((name) => REQUEST.test(name))) why.push(...this.denied(text, true));
        const started = /^(?:exec|shell|local_shell|unified_exec)/.test(e.name) ? workdirs(e.raw, e.cwd) : [];
        for (const d of [...started, ...commands.flatMap((c) => directories(c, started[0] ?? e.cwd))]) why.push(...this.directory(d));
      }
      if (e.kind === "result" && (e.text.includes("ctx=") || e.text.includes('"sources"'))) {
        if (resultSources(e.text).some((s) => PRIVATE_RESULTS.has(s))) why.push("private_source");
        // A term that came from a variable is only known here.
        why.push(...this.denied(parseResults(e.text).map((r) => r.term).join("\n"), true));
      }
      if (!why.length) return;
      // A general conversation about a private subject may open a session about it. Its own directories say nothing.
      if (general && why.some((r) => !this.neutral.has(r) && r !== "unlisted_directory" && r !== "no_directory")) parent = false;
      if (why.some((r) => !this.neutral.has(r))) { subject = true; reasons.push(...why); }
      if (until) return;
      // A time that cannot be read is before everything.
      until = { n, t: Number.isFinite(e.t) ? e.t : 0 }; reasons.push(...why);
    });
    // An agent searches the documents first and opens the private source later, so nothing of such a session is used.
    if (subject) until = { n: 0, t: 0 };
    if (!n) { until = { n: 0, t: 0 }; reasons = ["no_directory"]; }
    if (head.bad) { until = { n: 0, t: 0 }; reasons = ["unreadable_records"]; }
    return { size: file.size, mtimeMs: file.mtimeMs, origin, parent, until, reasons: [...new Set(reasons)].sort(), asks, parents: [...head.parents].map(([id, inherits]) => ({ id, inherits })) };
  }
}

/** What T3 Code knows about its threads. An unreadable database throws. */
export type Threads = {
  /** Sessions of each thread, in the order in which they took it over. */
  sessions: Map<string, string[]>;
  /** Where the project of a thread is. */
  root: Map<string, string>;
  title: Map<string, string>;
  parents: { child: string; parent: string; inherits: boolean }[];
  /** Threads that exchanged messages. */
  links: [string, string][];
};
/** Stands for a parent that is not known. It never has a session. */
export const NOBODY = "nobody";

export function readThreads(path: string): Threads {
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout=20000");
    const all = <T>(q: string) => db.query(q).all() as T[];
    const out: Threads = { sessions: new Map(), root: new Map(), title: new Map(), parents: [], links: [] };
    // A field that was renamed would read as "no relation".
    for (const [table, ...keys] of [["provider_threads", "nativeThreadRef", "forkedFrom"], ["provider_threads WHERE json_type(payload_json,'$.nativeThreadRef')='object'", "nativeThreadRef.nativeId"], ["provider_threads WHERE json_type(payload_json,'$.forkedFrom')='object'", "forkedFrom.providerThreadId"],
      ["threads", "lineage.parentThreadId", "lineage.relationshipToParent", "createdBy", "title"]]) for (const key of keys)
      if (all(`SELECT 1 FROM orchestration_v2_projection_${table} ${table!.includes(" ") ? "AND" : "WHERE"} json_type(payload_json,'$.${key}') IS NULL LIMIT 1`).length) throw new Error("the T3 database has another format");
    const natives = new Map<string, string>();
    const rows = all<{ id: string; thread: string; native: string | null; fork: string | null; run: number | null; last: number | null }>(`SELECT provider_thread_id id, thread_id thread, first_run_ordinal run, last_run_ordinal last,
      json_extract(payload_json,'$.nativeThreadRef.nativeId') native, json_extract(payload_json,'$.forkedFrom.providerThreadId') fork
      FROM orchestration_v2_projection_provider_threads ORDER BY first_run_ordinal IS NULL, first_run_ordinal`);
    const previous = new Map<string, { id: string; run: number | null; last: number | null }[]>();
    for (const r of rows) {
      const id = r.native ?? `missing:${r.id}`;
      natives.set(r.id, id);
      const before = previous.get(r.thread) ?? [];
      // A client that takes over a thread gets what was said before it. Without an order, each may have come first.
      for (const b of before) if (b.id !== id) {
        out.parents.push({ child: id, parent: b.id, inherits: true });
        // It also gets what was said since, when the thread comes back to it.
        if (b.run === null || r.run === null || b.last === null || b.last >= r.run) out.parents.push({ child: b.id, parent: id, inherits: true });
      }
      previous.set(r.thread, [...before, { id, run: r.run, last: r.last }]);
    }
    for (const [thread, sessions] of previous) out.sessions.set(thread, sessions.map((s) => s.id));
    for (const r of rows) if (r.fork) out.parents.push({ child: natives.get(r.id)!, parent: natives.get(r.fork) ?? NOBODY, inherits: true });
    const spawned = (child: string, parent: string, inherits: boolean) => out.parents.push({ child: `t3:${child}`, parent: parent === NOBODY ? NOBODY : `t3:${parent}`, inherits });
    for (const r of all<{ a: string; b: string }>("SELECT thread_id a, child_thread_id b FROM orchestration_v2_projection_subagents WHERE child_thread_id IS NOT NULL")) spawned(r.b, r.a, false);
    const senders = new Map<string, string>();
    for (const r of all<{ thread: string; sender: string }>(`SELECT thread_id thread, json_extract(payload_json,'$.senderThreadId') sender FROM orchestration_v2_projection_messages
      WHERE role='user' AND json_extract(payload_json,'$.senderThreadId') IS NOT NULL ORDER BY created_at`)) {
      if (r.sender === r.thread) continue;
      if (!senders.has(r.thread)) senders.set(r.thread, r.sender);
      out.links.push([`t3:${r.thread}`, `t3:${r.sender}`]);
    }
    // From a linked machine. What that thread is cannot be known here.
    for (const r of all<{ thread: string }>("SELECT DISTINCT thread_id thread FROM orchestration_v2_projection_messages WHERE json_extract(payload_json,'$.linkedSender') IS NOT NULL")) out.links.push([`t3:${r.thread}`, NOBODY]);
    for (const r of all<{ id: string; by: string | null; parent: string | null; relation: string | null; root: string | null; title: string | null }>(`SELECT t.thread_id id, json_extract(t.payload_json,'$.title') title, json_extract(t.payload_json,'$.createdBy') by,
      json_extract(t.payload_json,'$.lineage.parentThreadId') parent, json_extract(t.payload_json,'$.lineage.relationshipToParent') relation, p.workspace_root root
      FROM orchestration_v2_projection_threads t LEFT JOIN projection_projects p USING (project_id)`)) {
      if (r.root) out.root.set(`t3:${r.id}`, r.root);
      if (r.title) out.title.set(`t3:${r.id}`, r.title);
      if (r.parent) spawned(r.id, r.parent, r.relation !== "subagent");
      else if (r.by !== "user") spawned(r.id, senders.get(r.id) ?? NOBODY, false); // Another agent opened it, and wrote its first message.
    }
    return out;
  } finally { db.close(); }
}
