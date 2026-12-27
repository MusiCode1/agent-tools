/** What counts as work, and how long it took. The page and the commands both use these functions. */
import type { SheetRow, State } from "../contract";
import type { Clock } from "../time";

/** Every field that is set must match. A thread matches by the start of its id, a source by the start of its name. */
export type Rule = {
  machine?: string | undefined; project?: string | undefined; thread?: string[] | undefined; source?: string | undefined;
  from?: number | undefined; to?: number | undefined;
  as: State | "ignore"; label?: string | undefined; reason?: string | undefined; hide?: boolean | undefined;
};
export type Classified = { state: State; label?: string | undefined; reason?: string | undefined; hide: boolean; /** No rule decided. */ open: boolean };
type Subject = { at: number; machine: string; source: string; thread: string; project: string };

/** The first rule that matches decides. A suggestion only turns "other" by default into a question. `null` drops the message. */
export function classify(m: Subject, rules: Rule[], suggested: ReadonlyMap<string, { label?: string | undefined; reason?: string | undefined }>): Classified | null {
  const rule = rules.find((r) =>
    (r.machine === undefined || r.machine === m.machine) && (r.project === undefined || r.project === m.project)
    && (r.source === undefined || m.source.startsWith(r.source)) && (r.thread === undefined || r.thread.some((t) => m.thread.startsWith(t)))
    && (r.from === undefined || m.at >= r.from) && (r.to === undefined || m.at < r.to));
  if (rule) return rule.as === "ignore" ? null : { state: rule.as, label: rule.label, reason: rule.reason, hide: rule.hide === true, open: false };
  const suggestion = suggested.get(m.thread);
  return suggestion ? { state: "ask", label: suggestion.label, reason: suggestion.reason, hide: false, open: true } : { state: "other", hide: false, open: true };
}

/** A conversation that only partly waits for an answer gets a key of its own for that part. */
export const ASK = "#ask";
export function askKeys(messages: { thread: string; state: State }[]): string[] {
  const states = new Map<string, Set<State>>();
  for (const m of messages) states.set(m.thread, (states.get(m.thread) ?? new Set()).add(m.state));
  return messages.map((m) => m.state === "ask" && states.get(m.thread)!.size > 1 ? m.thread + ASK : m.thread);
}

/** Whether a message counts. Only the user's answer counts a message that waits for one. */
export const counts = (m: { key: string; state: State }, answers: ReadonlyMap<string, boolean>) =>
  m.state === "ask" ? answers.get(m.key) === true : m.state === "work";

export type Range = { from: number; to: number };
type Timed = { at: number; label: number };
export type Block<M> = {
  start: number; end: number; day: number; elapsed: number; charge: number; workCount: number;
  firstWork: number; labels: number[]; messages: M[];
};

/**
 * Splits all messages, of every conversation together, into windows of activity. A window counts by the share of its messages that are work,
 * so parallel conversations never count twice. Time that was already reported is cut out. `elapsed` and `charge` are milliseconds.
 */
export function blocks<M extends Timed>(messages: M[], isWork: (m: M) => boolean, covered: Range[], o: { gap: number; pad: number; clock: Clock }): Block<M>[] {
  const windows: M[][] = [];
  for (const m of [...messages].sort((a, b) => a.at - b.at)) {
    const last = windows.at(-1);
    if (last && m.at - last.at(-1)!.at <= o.gap) last.push(m); else windows.push([m]);
  }
  return windows.flatMap((window) => without({ from: window[0]!.at, to: window.at(-1)!.at }, covered).flatMap(({ from, to }) => {
    const inside = window.filter((m) => m.at >= from && m.at <= to), work = inside.filter(isWork);
    if (!work.length) return [];
    const perLabel = new Map<number, number>();
    for (const m of work) perLabel.set(m.label, (perLabel.get(m.label) ?? 0) + 1);
    return [{
      start: from, end: to, day: o.clock.day(from), elapsed: to - from, charge: (to - from) * work.length / inside.length + o.pad,
      workCount: work.length, firstWork: work[0]!.at, labels: [...perLabel].sort((a, b) => b[1] - a[1]).map(([label]) => label), messages: inside,
    }];
  }));
}

/** A window with one message has no length, and is kept only when it is outside the covered time. */
export function without(range: Range, covered: Range[]): Range[] {
  if (range.from === range.to) return covered.some((c) => range.from >= c.from && range.from <= c.to) ? [] : [range];
  return covered.reduce((parts, c) => parts.flatMap((p) =>
    [{ from: p.from, to: Math.min(p.to, c.from) }, { from: Math.max(p.from, c.to), to: p.to }].filter((x) => x.from < x.to)), [range]);
}

export type ProposedRow = { day: number; start: number; end: number; labels: number[]; /** No start was found that is clear of the sheet. */ overlaps: boolean };
export type Proposal = { rows: ProposedRow[]; /** Time on days that are too short for a row. */ short: number };

/** One row for each day that reaches `minimum`. It starts at the day's first work, and is as long as the counted time. */
export function propose(all: Block<unknown>[], sheet: SheetRow[], minimum: number): Proposal {
  const days = Map.groupBy(all, (b) => b.day);
  const out: Proposal = { rows: [], short: 0 };
  for (const [day, list] of [...days].sort((a, b) => a[0] - b[0])) {
    const length = list.reduce((sum, b) => sum + b.charge, 0);
    if (length < minimum) { out.short += length; continue; }
    const clear = (start: number) => !sheet.some((r) => r.start < start + length && r.end > start);
    const real = list.filter((b) => b.charge > 108_000); // A row should not start at a stray message hours before the work.
    const first = real.find((b) => clear(b.firstWork)) ?? real[0] ?? list[0]!;
    out.rows.push({
      day, start: first.firstWork, end: first.firstWork + length, labels: [...new Set(list.flatMap((b) => b.labels))], overlaps: !clear(first.firstWork),
    });
  }
  return out;
}

export const coveredBy = (rows: SheetRow[], coverage: Range[], reportedUntil: number | null): Range[] =>
  [...rows.map((r) => ({ from: r.start, to: r.end })), ...coverage, ...(reportedUntil === null ? [] : [{ from: 0, to: reportedUntil }])];
