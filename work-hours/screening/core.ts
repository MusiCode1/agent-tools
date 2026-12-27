/** Decides which conversations may be shown to a decision model, in what words, and which of them the user is asked about. */
import { createHash } from "node:crypto";
import type { State } from "../contract";
import type { Range } from "../hours/core";
import type { Clock } from "../time";
import type { Example } from "./classifier";

export type Masking = { names: string[]; replace: { pattern: RegExp; with: string }[]; sensitive: RegExp[]; skipProjects: string[] };
type Told = { at: number; thread: string; title: string; project: string; text: string };

type Judged = Told & { state: State; open: boolean };
/**
 * What the local classifier learns from and scores: each conversation, once for every work day. It is work when most of its messages are.
 * `answers` holds the user's decisions by conversation. A conversation that still waits for one says nothing about work, so it is left out.
 */
export function examples(messages: Judged[], answers: ReadonlyMap<string, boolean>, clock: Clock): Example[] {
  const judged = messages.flatMap((m) => {
    const decided = m.state === "ask" || m.open ? answers.get(m.thread) : undefined;
    return m.state === "ask" && decided === undefined ? [] : [{ ...m, work: decided ?? m.state === "work" }];
  });
  return [...Map.groupBy(judged, (m) => `${m.thread} ${clock.day(m.at)}`).values()].map((list) => ({
    group: list[0]!.thread, work: list.filter((m) => m.work).length * 2 > list.length,
    text: [list[0]!.title, ...list.map((m) => m.text.slice(0, 500))].join("\n").slice(0, 6000),
  }));
}

/** Conversations that no rule and no answer decided, that could change the total, and that look like work. `scores` is null when nothing could be learned. */
export function candidates<M extends Judged>(messages: M[], answers: ReadonlyMap<string, boolean>, covered: Range[], scores: ReadonlyMap<string, number> | null, cut: number): M[][] {
  const reported = (m: M) => covered.some((c) => m.at >= c.from && m.at <= c.to);
  return [...Map.groupBy(messages.filter((m) => m.open && !answers.has(m.thread)), (m) => m.thread)]
    .filter(([thread, list]) => !list.every(reported) && (scores === null || (scores.get(thread) ?? 0) >= cut)).map(([, list]) => list);
}

const HIDDEN = " […] ";
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function masker(m: Masking): (text: string) => string {
  const names = m.names.length ? new RegExp(`(?<![א-תA-Za-z])[ובלהמכש]{0,2}(?:${[...m.names].sort((a, b) => b.length - a.length).map(escape).join("|")})(?![א-תA-Za-z])`, "giu") : null;
  return (text) => {
    let t = text.replace(/<[^>]*>|```[\s\S]*?```/g, " ")
      .replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+|(?:~|\/)[\w./\-\u0590-\u05ff]{4,}/gu, HIDDEN)
      .replace(/(?:sk-|gh[pousr]_|github_pat_|eyJ|AIza)[\w.-]+|\b[A-Za-z0-9_-]{20,}\b|\S*\d{4,}\S*/g, HIDDEN);
    for (const r of m.replace) t = t.replace(r.pattern, ` ${r.with} `);
    return (names ? t.replace(names, HIDDEN) : t).replace(/\s+/g, " ").trim();
  };
}

export type Snippet = { thread: string; title: string; text: string; hash: string };
/** A few short pieces of a conversation. `null` when it is too private to send even so. */
export function snippet(messages: Told[], m: Masking, mask: (text: string) => string, words: { title: string; project: string; messages: string }): Snippet | null {
  const { thread, title, project } = messages[0]!, sensitive = (t: string) => m.sensitive.some((p) => p.test(t));
  const long = messages.filter((x) => x.text.length > 25).map((x) => x.text);
  if (m.skipProjects.includes(project) || sensitive(title) || long.filter(sensitive).length > 2) return null;
  const usable = long.filter((t) => !sensitive(t)), step = Math.max(1, Math.floor(usable.length / 5));
  const pieces = usable.filter((_, i) => i % step === 0).slice(0, 5).map((t) => mask(t).slice(0, 170));
  const text = `${words.title}: ${mask(title).slice(0, 90)}\n${words.project}: ${mask(project)}\n${words.messages}: ${pieces.join(" | ")}`;
  return { thread, title: title.slice(0, 90), text, hash: createHash("sha256").update(text).digest("hex") };
}

export type Review = { hash: string; send: boolean; label?: string | undefined; reason?: string | undefined };
/** Only the exact text that was read and approved may be sent. After any change it must be read again. */
export function gate(snippets: Snippet[], reviews: Readonly<Record<string, Review>>): { send: Snippet[]; waiting: Snippet[] } {
  const read = (s: Snippet) => reviews[s.thread]?.hash === s.hash;
  return { send: snippets.filter((s) => read(s) && reviews[s.thread]!.send), waiting: snippets.filter((s) => !read(s)) };
}

export type Suggestion = { score: number; label?: string | undefined; reason?: string | undefined };
/**
 * The conversations to ask about. What the user already answered stays, because an answer without its question would be lost.
 * Of the others only the most likely ones are asked, so the list stays short.
 */
export function suggest(scored: { thread: string; score: number }[], before: Readonly<Record<string, Suggestion>>, answered: ReadonlySet<string>,
  reviews: Readonly<Record<string, Review>>, o: { cut: number; max: number }): Record<string, Suggestion> {
  const kept = Object.entries(before).filter(([thread]) => answered.has(thread));
  const fresh = scored.filter((s) => s.score >= o.cut && !answered.has(s.thread)).sort((a, b) => b.score - a.score).slice(0, o.max)
    .map((s): [string, Suggestion] => [s.thread, { score: s.score, label: reviews[s.thread]?.label, reason: reviews[s.thread]?.reason }]);
  return Object.fromEntries([...kept, ...fresh]);
}
