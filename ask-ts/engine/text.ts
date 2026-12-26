import htmlEntities from "./html-entities.json";

export const GERSHAYIM = "״";
export const FTS_OPS = new Set(["AND", "OR", "NOT", "NEAR"]);
export const HEB = "א-ת";
const WORDCH = "[\\p{L}\\p{N}_\\u0590-\\u05ff]";
const HEB_PREFIX = "[ובהלמשכ]{0,3}";

export function markGershayim(text: string): string {
  return text.replace(/(?<=[א-ת])"(?=[א-ת])/g, GERSHAYIM);
}

export function spellings(text: string): string[] {
  return text.includes(GERSHAYIM) ? [text.replaceAll(GERSHAYIM, '"'), text] : [text];
}

export function ftsPhrase(text: string): string {
  const quoted = spellings(text).map((form) => '"' + form.replaceAll('"', '""') + '"');
  return quoted.length === 1 ? quoted[0] : "(" + quoted.join(" OR ") + ")";
}

export function ftsQuery(raw: string): string {
  const term = markGershayim(raw);
  if (term.includes(GERSHAYIM)) {
    const tokens = term.match(/"[^"]*"|[^\s"]+/g) ?? [];
    const explicit = tokens.some((token) => FTS_OPS.has(token));
    return tokens.map((token) => token.replace(/^"+|"+$/g, "")).filter(Boolean)
      .map((token) => FTS_OPS.has(token) ? token : ftsPhrase(token))
      .join(explicit ? " " : " AND ");
  }
  if (term.includes('"')) return term;
  return words(term).map((token) => /^[\p{L}\p{N}_]+$/u.test(token) ? token : '"' + token + '"').join(" ");
}

export function words(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}

export function termParts(term: string): string[][] {
  const marked = markGershayim(term);
  const quoted = [...marked.matchAll(/"([^"]*)"/g)].map((match) => words(match[1])).filter((part) => part.length);
  const rest = marked.replace(/"[^"]*"/g, " ").replace(/"/g, " ");
  return quoted.concat(words(rest).map((token) => token.replace(/^[()]+|[()]+$/g, ""))
    .filter((token) => token && !FTS_OPS.has(token)).map((token) => [token]));
}

export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function partRe(part: string[], wholeWord = true): RegExp | null {
  const star = part.at(-1)?.endsWith("*");
  const actual = part.map((word) => word.replace(/^\*+|\*+$/g, "")).filter(Boolean);
  if (!actual.length) return null;
  const body = actual.map((word) => escapeRegex(word).replaceAll(GERSHAYIM, '["״]')).join("\\s+");
  if (!wholeWord) return new RegExp(body, "iu");
  const prefix = /^[א-ת]/.test(actual[0]) ? HEB_PREFIX : "";
  return new RegExp(`(?<!${WORDCH})${prefix}${body}${star ? "" : `(?!${WORDCH})`}`, "iu");
}

export function wordFilter(term: string, needAll: boolean): ((text: string) => boolean) | null {
  const patterns = termParts(term).map((part) => partRe(part)).filter((p): p is RegExp => p !== null);
  if (!patterns.length) return null;
  if (!needAll || /\b(?:OR|NOT)\b/.test(term)) return (text) => patterns.some((re) => re.test(text));
  return (text) => patterns.every((re) => re.test(text));
}

export function window(text: string, patterns: RegExp[], context: number): string {
  const flat = words(text).join(" ");
  const match = patterns.map((re) => re.exec(flat)).find(Boolean);
  if (!match) {
    const tokens = words(flat);
    return tokens.slice(0, context * 2).join(" ") + (tokens.length > context * 2 ? " …" : "");
  }
  let start = match.index;
  let end = start + match[0].length;
  for (let i = 0; i < context; i++) {
    const space = start < 2 ? -1 : flat.lastIndexOf(" ", start - 2);
    start = space + 1;
    if (space < 0) break;
  }
  for (let i = 0; i < context; i++) {
    const space = flat.indexOf(" ", end + 1);
    end = space < 0 ? flat.length : space;
    if (space < 0) break;
  }
  return (start ? "… " : "") + flat.slice(start, end) + (end < flat.length ? " …" : "");
}

// HTML named character references use the same standard data as html.unescape.
const entities: Record<string, string> = htmlEntities;
const numericControls = Array.from("€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ");
const reference = /&(#(?:[0-9]+|[xX][0-9a-fA-F]+);?|[^\t\n\f <&#;]{1,32};?)/g;

export function clean(text: string): string {
  return unescapeHtml(text.replace(/[«»]/g, ""));
}

export function unescapeHtml(text: string): string {
  return text.replace(reference, (whole, entity: string) => {
    if (!entity.startsWith("#")) {
      for (let length = entity.length; length > 1; length--) {
        const name = entity.slice(0, length);
        if (Object.hasOwn(entities, name)) return entities[name] + entity.slice(length);
      }
      return whole;
    }
    const hex = entity[1].toLowerCase() === "x";
    const value = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (!value || value > 0x10ffff || value >= 0xd800 && value <= 0xdfff) return "�";
    if (value >= 0x80 && value <= 0x9f) return numericControls[value - 0x80];
    if (value < 9 || value === 11 || value >= 14 && value <= 31 || value === 127 ||
        value >= 0xfdd0 && value <= 0xfdef || (value & 0xffff) >= 0xfffe) return "";
    return String.fromCodePoint(value);
  });
}

export function clip(text: string, limit: number): string {
  return Array.from(text).slice(0, limit).join("");
}

export function clipExcerpt(text: string, maximum: number, match?: [number, number]): string {
  const chars = Array.from(text);
  if (chars.length <= maximum) return text;
  let start = match ? Math.max(0, match[0] - Math.floor(maximum / 3)) : 0;
  let end = start + maximum - 2;
  if (start && match) {
    const space = chars.indexOf(" ", start);
    if (space >= 0 && space < match[0]) start = space + 1;
  }
  if (end < chars.length) {
    const space = chars.lastIndexOf(" ", end - 1);
    if (space >= (match?.[1] ?? 0)) end = space;
  }
  return (start ? "…" : "") + chars.slice(start, end).join("") + (end < chars.length ? "…" : "");
}

export function byteExcerpt(text: string, available: number, anchor?: string): string {
  const encoded = Buffer.from(text);
  const markBytes = Buffer.byteLength("…");
  if (encoded.length <= available) return text;
  const anchorBytes = anchor ? Buffer.byteLength(anchor) : 0;
  if (anchor && anchorBytes <= available && available < anchorBytes + 2 * markBytes) return anchor;
  available -= 2 * markBytes;
  if (available < 6) return "";
  const at = anchor ? text.indexOf(anchor) : -1;
  const start = at >= 0 ? Buffer.byteLength(text.slice(0, at)) : 0;
  const span = at >= 0 ? anchorBytes : 0;
  if (span > available) return "";
  const left = Math.max(0, start - Math.min(Math.floor((available - span) / 3), 24));
  const right = left + available;
  let first = left;
  while (first < right && (encoded[first] & 0xc0) === 0x80) first++;
  let last = Math.min(right, encoded.length);
  while (last > first && (encoded[last] & 0xc0) === 0x80) last--;
  return (left ? "…" : "") + encoded.toString("utf8", first, last) + (right < encoded.length ? "…" : "");
}

const pad = (value: number) => String(value).padStart(2, "0");

export function fmtTs(ms: number | null): string {
  if (!ms) return "?";
  const date = new Date(ms);
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}`;
}

export function fmtDt(sec: number | null): string {
  if (!sec) return "?";
  const date = new Date(sec * 1000);
  return `${fmtTs(sec * 1000)}/${pad(date.getFullYear() % 100)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function shellQuote(text: string): string {
  if (/^[\w@%+=:,./-]+$/.test(text)) return text;
  return "'" + text.replaceAll("'", "'\"'\"'") + "'";
}

export function lexicalMatch(patterns: RegExp[], phrase: string, values: (string | null | undefined)[]): [boolean, number] {
  const texts = values.filter((value): value is string => Boolean(value))
    .map((value) => value.replaceAll(GERSHAYIM, '"').toLowerCase());
  return [Boolean(phrase && texts.some((value) => value.includes(phrase))),
    patterns.filter((pattern) => texts.some((value) => pattern.test(value))).length];
}
