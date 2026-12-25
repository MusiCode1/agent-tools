/**
 * Words of a search that the documents do not use. A session in a technical project can still be about a person or a
 * private matter, and such words are what gives it away. They are hidden, and the rest of the search stays useful.
 */
const WORD = /\p{Lu}+(?!\p{Ll})|\p{Lu}?\p{Ll}+|\p{Lo}+/gu;
const SHORT = 3;

/** The word, and what is left of it without the short Hebrew words, such as "and" and "in", that are joined to it. */
function forms(word: string): string[] {
  const out = [word.toLowerCase()];
  while (out.length < 3 && /^[ושבלכמה]/.test(out.at(-1)!) && out.at(-1)!.length > SHORT) out.push(out.at(-1)!.slice(1));
  return out;
}

export function vocabulary(texts: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const text of texts) for (const w of text.match(WORD) ?? []) if (w.length >= SHORT) for (const f of forms(w)) out.add(f);
  return out;
}

/** Identity, account and phone numbers in any notation, and hashes. A date of this century is not one. */
const HASH = /(?<![\p{L}\p{N}])(?=[a-f]*\d)[\da-f]{20,}(?![\p{L}\p{N}])/giu;
const NUMBER = /(?<!\d)(?!20\d\d-\d\d-\d\d(?![\d-]))\d(?:[ .\/-]{0,2}\d){6,}/g;

export function hideUnknown(text: string, known: Set<string>): string {
  return text.replace(HASH, "0000000").replace(NUMBER, "0000000").replace(WORD, (word) => word.length < SHORT || forms(word).some((f) => known.has(f)) ? word : "[word]")
    .replace(/0000000/g, "[number]").replace(/\[word\](?:[-_.\s]*\[word\])+/g, "[word]");
}
