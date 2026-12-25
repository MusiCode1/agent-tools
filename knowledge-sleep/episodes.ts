/** Turns the events of one accepted session into search episodes. */
import { createHash } from "node:crypto";
import { clean } from "./clean";
import type { Config } from "./config";
import { askCalls, openedFiles, parseResults, parseShell, type Problem, type Query } from "./ask";
import { locate } from "./places";
import { join, workdirs } from "./shell";
import { readSession, type Client, type Event, type SessionFile } from "./sessions";

export type Opened = { project: string; path: string; t: number };
export type Episode = {
  /** Ids of the `ask` tool calls. A forked session copies them, so they identify an episode across files. */
  calls: string[];
  client: Client; session: string; project: string;
  /** `end` is the last search, and `last` the last thing that is kept: a result or an opened file. */
  start: number; end: number; last: number;
  queries: { term: string; flags: string[]; problems: Problem[]; sources: Record<string, number>; paths: string[]; observed: boolean; piped: boolean }[];
  opened: Opened[]; openedElsewhere: number;
};

/** An episode ends when the user speaks, after this long without a search, or when the subject changes. */
export const QUIET_MS = 30 * 60_000;
const GAP_MS = 15 * 60_000;
const MAX_OPENED = 15;

const words = (term: string) => new Set(term.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
const related = (a: string, b: string) => { const other = words(b); return [...words(a)].some((w) => other.has(w)); };

type Open = { queries: Query[]; opened: Opened[]; elsewhere: number; search: number; last: number };

export type Limits = {
  /** A fixed point in time. Nothing after it is read, so a session that is still running gives the same episodes tonight and tomorrow. */
  boundary: number;
  /** The first event that must not be used, counted as in the scan. An episode that is open there is dropped whole. */
  until?: number;
};

/** `deferred` tells that an episode was still open at the boundary. */
export function extract(file: SessionFile, project: string, config: Config, { boundary, until = Infinity }: Limits): { episodes: Episode[]; deferred: boolean } {
  const episodes: Episode[] = [];
  let open: Open | null = null;
  const close = () => {
    if (!open) return;
    const e = open; open = null;
    episodes.push({
      calls: [...new Set(e.queries.map((q) => q.toolId))], client: file.client, session: file.id, project,
      start: e.queries[0]!.t, end: e.search, last: e.last,
      queries: e.queries.map((q) => ({
        term: q.result?.term ?? q.term, flags: q.flags, piped: q.piped, observed: Boolean(q.result),
        problems: q.result?.problems ?? [], paths: q.result?.paths ?? [],
        sources: Object.fromEntries((q.result?.sources ?? []).map((s) => [s.source, s.hits])),
      })),
      opened: e.opened, openedElsewhere: e.elsewhere,
    });
  };
  let n = 0;
  const visit = (e: Event) => {
    if (++n > until) return;
    if (n === until) {
      // Only what had ended before this event is kept. The user's next message ends an episode, whatever it says.
      if (open && (e.kind === "user" || e.kind !== "result" && e.t - open.search > GAP_MS)) close();
      open = null; return;
    }
    if (e.kind === "cwd" || e.kind === "note" || e.kind === "text" || !(e.t < boundary)) return;
    if (open && e.t - open.search > GAP_MS && e.kind !== "result") close();
    if (e.kind === "user") { close(); return; }
    if (e.kind === "tool") {
      const commands = e.commands.flatMap(parseShell);
      const calls = askCalls(commands);
      for (const call of calls) {
        if (open && open.opened.length && !call.dynamic && !open.queries.some((q) => related(q.term, call.term))) close();
        open ??= { queries: [], opened: [], elsewhere: 0, search: e.t, last: e.t };
        open.queries.push({ ...call, toolId: e.id, t: e.t });
        open.search = open.last = e.t;
      }
      const files = [...e.files, ...openedFiles(commands, workdirs(e.raw, e.cwd)[0] ?? e.cwd)];
      if (open && open.opened.length < MAX_OPENED) {
        for (const path of files) {
          const at = locate(path, config);
          if (!at) open.elsewhere++;
          else if (!open.opened.some((o) => o.path === at.path && o.project === at.project)) { open.opened.push({ ...at, t: e.t }); open.last = Math.max(open.last, e.t); }
        }
      }
      return;
    }
    if (e.kind !== "result") return;
    const results = e.text.includes("ctx=") || e.text.includes('"term"') ? parseResults(e.text) : [];
    if (!open) return;
    const o: Open = open;
    for (const r of results) {
      r.paths = r.paths.flatMap((p) => { const at = locate(join(config.home, p), config); return at ? [`${at.project}/${at.path}`] : []; });
      const waiting = o.queries.filter((q) => !q.result);
      const q = waiting.find((q) => q.term === r.term) ?? waiting.find((q) => q.toolId === e.id && (q.dynamic || waiting.length === results.length));
      if (!q) continue;
      q.result = r; o.last = Math.max(o.last, e.t);
      if (e.truncated && !r.problems.includes("truncated")) r.problems.push("truncated");
    }
  };
  readSession(file, visit);
  const last = (open as Open | null)?.search;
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
