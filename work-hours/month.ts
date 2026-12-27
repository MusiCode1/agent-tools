/** The steps that change the saved month. Each one leaves complete files behind, so a later step that fails loses nothing. */
import { redact } from "../agent-sessions-export/redact";
import type { Config } from "./config";
import type { Decisions, PageData } from "./contract";
import { NONE, type Saved } from "./decisions/core";
import { coveredBy } from "./hours/core";
import type { Message } from "./messages/core";
import { collect } from "./messages/io";
import { know, pageData, threadOf } from "./review/core";
import { outsideScores } from "./screening/classifier";
import { candidates, examples, gate, masker, type Review, type Snippet, snippet, suggest, type Suggestion } from "./screening/core";
import { askJev } from "./screening/jev";
import { question, WORDS } from "./screening/words";
import type { ReadRows } from "./sheet/core";
import { readSheet } from "./sheet/io";
import { openStore, type Store } from "./store";
import { monthRange } from "./time";

type Collected = { at: number; messages: Message[] };
type Scores = { question: string; scores: Record<string, number> };

export const decisionsOf = (store: Store): Decisions => store.read<Saved>("decisions", NONE).decisions;
const answersByThread = (store: Store) => new Map(Object.entries(decisionsOf(store)).map(([key, d]) => [threadOf(key), d.choice === "work"]));

function publish(config: Config, month: string, store: Store): PageData {
  const { at, messages } = store.read<Collected>("messages", { at: 0, messages: [] }), sheet = store.read<ReadRows>("sheet", { rows: [], open: [] });
  const data = pageData(know(messages, config.rules, store.read<Record<string, Suggestion>>("suggestions", {})), sheet, config, month, at, (t) => redact(t));
  store.write("data", data);
  return data;
}

/** Reads all sources and the sheet. Nothing is saved unless all of them answered. */
export async function refresh(config: Config, month: string, now: number): Promise<PageData> {
  const store = openStore(config.state, month), range = monthRange(month, config.clock);
  const [messages, sheet] = await Promise.all([collect(config, range), config.sheet ? readSheet(config.sheet, month, config.clock) : { rows: [], open: [] }]);
  store.write("messages", { at: now, messages } satisfies Collected);
  store.write("sheet", sheet);
  return publish(config, month, store);
}

/** Chooses, on this machine only, which conversations are worth a question, and writes their masked text for reading. */
export function prepare(config: Config, month: string, screening: NonNullable<Config["screening"]>): void {
  const store = openStore(config.state, month), answers = answersByThread(store), sheet = store.read<ReadRows>("sheet", { rows: [], open: [] });
  const read = (s: Store) => know(s.read<Collected>("messages", { at: 0, messages: [] }).messages, config.rules, {});
  const before = openStore(config.state, new Date(Date.parse(`${month}-01`) - 1).toISOString().slice(0, 7)); // At the start of a month there is little to learn from.
  const messages = read(store), known = examples(messages, answers, config.clock);
  const found = outsideScores(known, examples(read(before), answersByThread(before), config.clock));
  const scores = found && new Map<string, number>();
  found?.forEach((score, i) => { const { group } = known[i]!; scores!.set(group, Math.max(score, scores!.get(group) ?? 0)); });
  const covered = coveredBy(sheet.rows, config.sheet?.coverage ?? [], config.sheet?.reportedUntil ?? null), mask = masker(screening.masking);
  const clean = (t: string) => mask(redact(t));
  store.write("snippets", candidates(messages, answers, covered, scores, screening.localCut).flatMap((list) => snippet(list, screening.masking, clean, WORDS) ?? []));
}

export type Screened = { sent: number; cost: number; waiting: Snippet[]; data: PageData };
/** Sends the texts that were read and approved, and updates the questions on the page. */
export async function ask(config: Config, month: string, screening: NonNullable<Config["screening"]>): Promise<Screened> {
  const store = openStore(config.state, month), snippets = store.read<Snippet[]>("snippets", []), reviews = store.read<Record<string, Review>>("reviews", {});
  const { send, waiting } = gate(snippets, reviews), text = question(screening.work), saved = store.read<Scores>("scores", { question: text, scores: {} });
  const scores = saved.question === text ? saved.scores : {}, fresh = send.filter((s) => scores[s.hash] === undefined);
  let cost = 0;
  try { cost = await askJev(fresh, text, screening.keyFile, screening.maxUsd, (hash, score) => { scores[hash] = score; }); }
  finally { store.write("scores", { question: text, scores } satisfies Scores); } // An answer that was paid for is kept even when a later one fails.
  const scored = send.flatMap((s) => { const score = scores[s.hash]; return score === undefined ? [] : [{ thread: s.thread, score }]; });
  store.write("suggestions", suggest(scored, store.read("suggestions", {}), new Set(answersByThread(store).keys()), reviews, screening));
  return { sent: fresh.length, cost, waiting, data: publish(config, month, store) };
}
