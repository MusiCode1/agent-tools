import type { Choice, Decisions } from "../contract";
import type { Store } from "../store";
import { answer, NONE, type Saved } from "./core";

/** Read, change and write happen without a pause between them, so two answers that arrive together are both kept. */
export function saveAnswer(store: Store, given: { key: string; choice: Choice }, now: number): Decisions {
  const saved = answer(store.read<Saved>("decisions", NONE), given, new Date(now).toISOString());
  store.write("decisions", saved);
  return saved.decisions;
}
