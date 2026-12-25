/** Turns the events of one accepted session into search episodes. */
import { createHash } from "node:crypto";
import { clean } from "./clean";
import type { Config } from "./config";
import { askCalls, openedFiles, parseResults, parseShell, hidesAsk, READS_SESSION, showsSessions, type Problem, type Query } from "./ask";
import { locate } from "./places";
import { join, workdirs } from "./shell";
import { readSession, type Client, type Event, type SessionFile } from "./sessions";

export type Opened = { project: string; path: string; t: number };
export type Episode = {
  /** Ids of the `ask` tool calls. A forked session copies them, so they identify an episode across files. */
  calls: string[];
  client: Client; session: string; project: string;
  start: number; end: number;
  queries: { term: string; flags: string[]; problems: Problem[]; sources: Record<string, number>; paths: string[]; observed: boolean; piped: boolean }[];
  opened: Opened[]; openedElsewhere: number;
  before: string; after: string; textWithheld: boolean;
};

/** An episode ends when the user speaks, after this long without a search, or when the subject changes. */
export const QUIET_MS = 30 * 60_000;
const GAP_MS = 15 * 60_000;
const MAX_OPENED = 15;
const TEXT_CHARS = 500;

const words = (term: string) => new Set(term.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
const related = (a: string, b: string) => { const other = words(b); return [...words(a)].some((w) => other.has(w)); };

/** Whether a file is one that the agent's words may be about: in a listed project, and not a page that is kept out. */
function usableFile(path: string, config: Config, denied: RegExp[]): boolean {
  const at = locate(path, config);
  if (!at || denied.some((re) => re.test(path))) return false;
  return at.project !== config.knowledge.repo.split("/").pop() || !config.knowledge.exclude.some((x) => at.path.startsWith(x));
}

type Open = { queries: Query[]; opened: Opened[]; elsewhere: number; before: string; beforeWithheld: boolean; after: string; last: number };

export type Limits = {
  /** A fixed point in time. Nothing after it is read, so a session that is still running gives the same episodes tonight and tomorrow. */
  boundary: number;
  /** The first event that must not be used, counted as in the scan. An episode that is open there is dropped whole. */
  until?: number;
  relatives?: boolean;
};

/** `deferred` tells that an episode was still open at the boundary. */
export function extract(file: SessionFile, project: string, config: Config, { boundary, until = Infinity, relatives = false }: Limits): { episodes: Episode[]; deferred: boolean } {
  const episodes: Episode[] = [];
  const denied = config.deny.map((d) => new RegExp(d.pattern, "iu"));
  let open: Open | null = null, lastText = "";
  // Once text of other sessions came in, the agent may repeat it at any later point. This is never switched off.
  // A related session may have passed on what it read, so its relatives start this way.
  let foreign = relatives;
  const close = () => {
    if (!open) return;
    const e = open; open = null;
    // What a pipe left of the output may be text without its origin.
    if (e.queries.some((q) => !q.result || q.piped)) foreign = true;
    let withheld = false;
    // Clean before cutting: half a secret is no longer recognised as one.
    const usable = (text: string, hidden: boolean) => {
      try { if (!hidden && !denied.some((re) => re.test(text))) return clean(text); } catch { /* Withheld below. */ }
      withheld = true; return "";
    };
    const before = usable(e.before, e.beforeWithheld).slice(-TEXT_CHARS), after = usable(e.after, foreign).slice(0, TEXT_CHARS);
    episodes.push({
      calls: [...new Set(e.queries.map((q) => q.toolId))], client: file.client, session: file.id, project,
      start: e.queries[0]!.t, end: e.last,
      queries: e.queries.map((q) => ({
        term: q.result?.term ?? q.term, flags: q.flags, piped: q.piped, observed: Boolean(q.result),
        problems: q.result?.problems ?? [], paths: q.result?.paths ?? [],
        sources: Object.fromEntries((q.result?.sources ?? []).map((s) => [s.source, s.hits])),
      })),
      opened: e.opened, openedElsewhere: e.elsewhere,
      before, after, textWithheld: withheld,
    });
  };
  let n = 0;
  const visit = (e: Event) => {
    if (++n > until) return;
    if (n === until) {
      // Only what had ended before this event is kept. The user's next message ends an episode, whatever it says.
      if (open && (e.kind === "user" || e.kind !== "result" && e.t - open.last > GAP_MS)) close();
      open = null; return;
    }
    if (e.kind === "cwd" || e.kind === "note" || !(e.t < boundary)) return;
    if (open && e.t - open.last > GAP_MS && e.kind !== "result") close();
    if (e.kind === "user") { close(); lastText = ""; return; }
    if (e.kind === "text") {
      lastText = e.text;
      if (open && !open.after && open.queries.some((q) => q.result)) open.after = e.text;
      return;
    }
    if (e.kind === "tool") {
      const commands = e.commands.flatMap(parseShell);
      if (READS_SESSION.test(e.name + "\n" + e.commands.join("\n") + "\n" + e.files.join("\n") + (e.commands.length ? "" : e.raw))) foreign = true;
      const calls = askCalls(commands);
      for (const call of calls) {
        if (open && open.opened.length && !call.dynamic && !open.queries.some((q) => related(q.term, call.term))) close();
        open ??= { queries: [], opened: [], elsewhere: 0, before: lastText, beforeWithheld: foreign, after: "", last: e.t };
        open.queries.push({ ...call, toolId: e.id, t: e.t });
        open.last = e.t; open.after = "";
      }
      if (hidesAsk(commands) || config.knowledge.exclude.some((x) => e.raw.includes(x))) foreign = true;
      const files = [...e.files, ...openedFiles(commands, workdirs(e.raw, e.cwd)[0] ?? e.cwd)];
      if (files.some((f) => !config.scratch.some((s) => f.startsWith(s + "/")) && !usableFile(f, config, denied))) foreign = true;
      if (open && open.opened.length < MAX_OPENED) {
        for (const path of files) {
          const at = locate(path, config);
          if (!at) open.elsewhere++;
          else if (!open.opened.some((o) => o.path === at.path && o.project === at.project)) open.opened.push({ ...at, t: e.t });
        }
      }
      return;
    }
    if (e.kind !== "result") return;
    const results = e.text.includes("ctx=") || e.text.includes('"term"') ? parseResults(e.text) : [];
    // The printed parts can come from a session that was refused, so a listed project does not make them usable.
    if (showsSessions(e.text, results)) foreign = true;
    if (results.some((r) => r.paths.some((p) => !usableFile(join(config.home, p), config, denied)))) foreign = true;
    if (!open) return;
    const o: Open = open;
    for (const r of results) {
      r.paths = r.paths.flatMap((p) => { const at = locate(join(config.home, p), config); return at ? [`${at.project}/${at.path}`] : []; });
      const waiting = o.queries.filter((q) => !q.result);
      const q = waiting.find((q) => q.term === r.term) ?? waiting.find((q) => q.toolId === e.id && (q.dynamic || waiting.length === results.length));
      if (!q) continue;
      q.result = r;
      if (e.truncated && !r.problems.includes("truncated")) r.problems.push("truncated");
    }
  };
  readSession(file, visit);
  const last = (open as Open | null)?.last;
  const deferred = last !== undefined && last + QUIET_MS >= boundary;
  if (!deferred) close();
  return { episodes: episodes.filter((e) => e.queries.length), deferred };
}

/** Removes secrets and contact details before anything is stored. Throws when that is not possible. */
export const cleanEpisode = (e: Episode): Episode => ({
  ...e,
  queries: e.queries.map((q) => ({ ...q, term: clean(q.term), flags: q.flags.map(clean), paths: q.paths.map(clean) })),
});

export const fingerprint = (call: string) => createHash("sha256").update(call).digest("hex").slice(0, 24);

/**
 * Deterministic order of interest. Every signal is something that was observed, and "the last file opened" is only
 * a candidate for the answer. The weights are listed in the README.
 */
export function score(e: Episode): { score: number; signals: string[] } {
  const signals: string[] = [];
  let total = 0;
  const add = (points: number, name: string) => { total += points; signals.push(name); };
  const has = (p: Problem) => e.queries.some((q) => q.problems.includes(p));
  if (has("zero")) add(3, "zero_results");
  if (has("error")) add(3, "error");
  if (has("truncated")) add(1, "truncated");
  if (e.queries.length > 1) add(2 * Math.min(e.queries.length - 1, 4), "reformulated");
  const files = e.opened.map((o) => o.path);
  const listed = (paths: string[]) => (file: string) => paths.some((p) => p === file || p.endsWith("/" + file));
  if (files.length && e.queries[0]!.observed) {
    if (!files.some(listed(e.queries.flatMap((q) => q.paths)))) add(3, "opened_file_never_listed");
    else if (!files.some(listed(e.queries[0]!.paths))) add(2, "opened_file_missing_from_first_list");
    else if (total && !files.some(listed(e.queries[0]!.paths.slice(0, 3)))) add(1, "opened_file_ranked_low");
  }
  if (!files.length && !e.openedElsewhere && e.queries.some((q) => q.observed && q.paths.length)) add(1, "nothing_opened");
  return { score: total, signals };
}

export function rank(episodes: Episode[]) {
  return episodes.map((episode) => ({ episode, ...score(episode) }))
    .sort((a, b) => b.score - a.score || a.episode.start - b.episode.start || (a.episode.calls[0]! < b.episode.calls[0]! ? -1 : 1));
}
