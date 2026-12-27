/** The user's answers, and every change that was ever made to them. */
import type { Choice, Decisions } from "../contract";

export type Saved = { decisions: Decisions; log: { key: string; choice: Choice; at: string }[] };
export const NONE: Saved = { decisions: {}, log: [] };

/** What the page may send. Only a question that is asked now can be answered. */
export function parseAnswer(body: unknown, asked: ReadonlySet<string>): { key: string; choice: Choice } | null {
  if (typeof body !== "object" || body === null) return null;
  const { key, choice } = body as Record<string, unknown>;
  return typeof key === "string" && asked.has(key) && (choice === "work" || choice === "exclude" || choice === "") ? { key, choice } : null;
}

export function answer(saved: Saved, { key, choice }: { key: string; choice: Choice }, at: string): Saved {
  const { [key]: _, ...others } = saved.decisions;
  return { decisions: choice ? { ...others, [key]: { choice, at } } : others, log: [...saved.log, { key, choice, at }].slice(-5000) };
}
