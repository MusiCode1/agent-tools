/** Finds private values in text that is about to become public. A finding names the place and the kind, never the value. */

export type Term = { text: string; kind: string };
export type Finding = { path: string; line: number; kind: string };

function* leaves(value: unknown, path: string): Generator<Term> {
  if (typeof value === "string") yield { text: value, kind: path };
  else if (Array.isArray(value)) for (const v of value) yield* leaves(v, path);
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) {
    yield { text: k, kind: `${path} key` };
    yield* leaves(v, `${path}.${k}`);
  }
}

/**
 * Every text in the private settings is private, except what the public example also has and what `guard.allow` names.
 * So a new kind of setting is protected without a change here. `guard.terms` adds words that appear only inside longer texts.
 */
export function privateTerms(settings: unknown, example: unknown, registry: { token: string; aliases: string[] }[]): Term[] {
  const guard = (settings as { guard?: { allow?: string[]; terms?: string[] } }).guard ?? {};
  const open = new Set([...leaves(example, ""), ...(guard.allow ?? []).map((text) => ({ text, kind: "" }))].map((t) => t.text.toLowerCase()));
  const { guard: _guard, ...rest } = settings as Record<string, unknown>;
  const all = [...leaves(rest, "config"), ...(guard.terms ?? []).map((text) => ({ text, kind: "config.guard.terms" })),
    ...registry.flatMap((r) => r.aliases.map((text) => ({ text, kind: `registry ${r.token}` })))];
  const terms = new Map<string, Term>();
  for (const t of all) {
    const key = t.text.trim().toLowerCase();
    if (key.length >= 3 && !/^[\d.:-]+$/.test(key) && !open.has(key) && !terms.has(key)) terms.set(key, { text: key, kind: t.kind });
  }
  return [...terms.values()];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A short word inside a longer one is not a match, but a Hebrew word with a prefix such as "ל" is. */
export function finder(terms: Term[]): (path: string, text: string) => Finding[] {
  const kinds = new Map(terms.map((t) => [t.text, t.kind]));
  if (!terms.length) throw new Error("There are no private terms to look for");
  const any = new RegExp(`(?<![\\p{L}\\p{N}])[ובהלמכשד]{0,3}(${[...kinds.keys()].sort((a, b) => b.length - a.length).map(escape).join("|")})(?![\\p{L}\\p{N}])`, "giu");
  return (path, text) => [...`${path}\n${text}`.matchAll(any)].map((m) => ({
    path, line: `${path}\n${text}`.slice(0, m.index).split("\n").length - 1, kind: kinds.get(m[1]!.toLowerCase()) ?? "private",
  }));
}
