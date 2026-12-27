/** Prepares one month for the page, and sums it up. The page and the commands get the same numbers from `sumUp`. */
import type { Config } from "../config";
import type { Decisions, PageData, PageMessage, Question } from "../contract";
import { ASK, askKeys, type Block, blocks, type Classified, classify, counts, coveredBy, type Proposal, propose } from "../hours/core";
import type { Message } from "../messages/core";
import type { Suggestion } from "../screening/core";
import type { ReadRows } from "../sheet/core";
import { type Clock, MINUTE, monthRange } from "../time";

export type Known = Message & Classified & { key: string };
/** Every message that a rule does not drop, with the key that the user's answer is saved under. */
export function know(messages: Message[], rules: Config["rules"], suggested: Readonly<Record<string, Suggestion>>): Known[] {
  const bySuggestion = new Map(Object.entries(suggested));
  const kept = messages.flatMap((m) => { const c = classify(m, rules, bySuggestion); return c ? [{ ...m, ...c }] : []; });
  const keys = askKeys(kept);
  return kept.map((m, i) => ({ ...m, key: keys[i]! }));
}

/** The conversation that a saved answer belongs to. */
export const threadOf = (key: string) => (key.endsWith(ASK) ? key.slice(0, -ASK.length) : key);

const indexer = () => { const names: string[] = []; return { names, of: (name: string) => { const i = names.indexOf(name); return i < 0 ? names.push(name) - 1 : i; } }; };

export function pageData(known: Known[], sheet: ReadRows, config: Config, month: string, now: number, clean: (text: string) => string): PageData {
  const labels = indexer(), machines = indexer(), sources = indexer(), range = monthRange(month, config.clock);
  const messages = known.map((m): PageMessage => ({
    at: m.at, key: m.key, state: m.state, id: m.id, machine: machines.of(m.machine), source: sources.of(m.source),
    label: labels.of(m.label ?? config.projects[m.project] ?? m.project), text: m.state === "other" || m.hide ? null : clean(m.text),
  }));
  const questions = [...Map.groupBy(known.filter((m) => m.state === "ask"), (m) => m.key)].map(([key, list]): Question => ({
    key, title: clean(list[0]!.title), label: list[0]!.label ?? "", reason: list[0]!.reason ?? "", count: list.length, from: list[0]!.at, to: list.at(-1)!.at,
  }));
  return {
    generated: now, timeZone: config.timeZone, dayStartHour: config.dayStartHour, month, from: range.from, to: Math.max(range.from, Math.min(now, range.to - 1)),
    gapMinutes: config.gapMinutes, minRowMinutes: config.minRowMinutes, rate: config.rate, currency: config.currency, goals: config.goals,
    labels: labels.names, machines: machines.names, sources: sources.names, messages, rows: sheet.rows, openRows: sheet.open,
    coverage: config.sheet?.coverage ?? [], reportedUntil: config.sheet?.reportedUntil ?? null, questions, notes: config.notes,
  };
}

/** The user's answers to the questions that this month still asks. */
export const answersOf = (data: PageData, decisions: Decisions): Map<string, boolean> =>
  new Map(data.questions.flatMap((q) => { const c = decisions[q.key]?.choice; return c ? [[q.key, c === "work"] as const] : []; }));

export type Sum = { blocks: Block<PageMessage>[]; proposal: Proposal; recorded: number; proposed: number };
/** `days` are work days, both ends included. */
export function sumUp(data: PageData, answers: ReadonlyMap<string, boolean>, clock: Clock, o: { gapMinutes: number; padMinutes: number; days: { from: number; to: number } }): Sum {
  const inDays = (at: number) => { const d = clock.day(at); return d >= o.days.from && d <= o.days.to; };
  const found = blocks(data.messages, (m) => counts(m, answers), coveredBy(data.rows, data.coverage, data.reportedUntil),
    { gap: o.gapMinutes * MINUTE, pad: o.padMinutes * MINUTE, clock }).filter((b) => inDays(b.start));
  const proposal = propose(found, data.rows, data.minRowMinutes * MINUTE);
  return {
    blocks: found, proposal, recorded: data.rows.filter((r) => inDays(r.start)).reduce((s, r) => s + r.end - r.start, 0),
    proposed: proposal.rows.reduce((s, r) => s + r.end - r.start, 0),
  };
}
