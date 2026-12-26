import { existsSync } from "node:fs";
import { withoutRecollFields, type KnowledgeOptions } from "./args";
import { refreshStatus } from "./knowledge-status";
import type { RecollLease } from "./recoll-pool";
import type { Hit, SourceResult } from "./render";
import { readJson, utcStamp } from "./status";
import { FTS_OPS, escapeRegex, markGershayim, partRe, termParts, words } from "./text";
import { basename } from "node:path";

const LANGUAGE_WORD = /^[A-Za-zא-ת][A-Za-z0-9א-ת]*(?:[-־][A-Za-z0-9א-ת]+)*$/;
const OPERATORS = new Set([...FTS_OPS, "EXCL", "ADJ"]);
const PREFIXES = "ובהלמשכ";
export const CODE_BASENAMES = new Set(["makefile", "dockerfile", "containerfile", "procfile", "jenkinsfile"]);
const framing = new Set("a an the of about how what where when why is are do does did can could should i we to for in with and please find show me information search על איך כיצד מה זה איפה מתי למה האם מידע חיפוש אחר אפשר צריך של את עם אני לי יש לדעת אם אחרי".split(" "));
const errors = new Set("error exception traceback fatal panic failed failure timeout errno warning stack trace שגיאה שגיאת נכשל כשל תקלה תסמין".split(" "));
export interface Addition { term: string; alternatives: string[]; aliases?: string[] }

export function languageWords(term: string, stem: boolean, options: KnowledgeOptions): string[] {
  const tokens = words(term);
  if (stem || options.original || options.intent === "code" || tokens.length < 1 || tokens.length > 8 ||
      tokens.some((word) => word.length > 48 || !LANGUAGE_WORD.test(word) ||
        OPERATORS.has(word.toUpperCase()) || CODE_BASENAMES.has(word.toLowerCase()))) return [];
  return tokens;
}

export function querySuggestion(term: string, stem: boolean, options: KnowledgeOptions,
  result: SourceResult, state: string | null, confdir: string) {
  const now = Date.now();
  const completed = utcStamp(result.last_index_success, now);
  if (!state || !completed || result.error || result.text_status !== "ok" || result.metadata !== "ok" ||
      !result.hits || result.hits.length || result.scan_capped || result.truncated ||
      result.language?.scan_capped || result.language?.status === "partial" || Object.keys(options.filters).length ||
      options.document_since || now - Date.parse(completed) > 86400000 || !languageWords(term, stem, options).length) return;
  const match = /^(?:מידע על|מה ידוע על|מה זה|חיפוש אחר|information about|what is|search for)\s+(\S.*)$/i.exec(term);
  if (!match) return;
  const { repos, refresh } = refreshStatus(state, confdir, String(result.last_index_success));
  if (refresh || !repos.length || repos.some((row) => row.status !== "ready" || !row.last_checked_at ||
      now - Date.parse(row.last_checked_at) > 300000)) return;
  return { query: match[1], kind: "remove_framing" };
}

type Alias = { context: string[]; term: string; aliases: string[] };

function languageAliases(): Alias[] {
  const filename = process.env.ASK_LANGUAGE_ALIASES;
  if (!filename) return [];
  const aliases = readJson(filename, 32768);
  if (!Array.isArray(aliases) || aliases.length > 64 || !existsSync(filename)) throw new Error("invalid language aliases");
  for (const row of aliases) {
    if (!row || typeof row !== "object" || Object.keys(row).sort().join(",") !== "aliases,context,term" ||
        [row.context, row.aliases].some((value) => !Array.isArray(value) || value.length < 1 || value.length > 4) ||
        [row.term, ...row.context, ...row.aliases].some((word) => typeof word !== "string" || word.length > 48 ||
          !LANGUAGE_WORD.test(word) || OPERATORS.has(word.toUpperCase())) ||
        row.context.some((word: string) => word.toLowerCase() === row.term.toLowerCase())) {
      throw new Error("invalid language alias");
    }
  }
  return aliases;
}

async function indexedVariants(db: RecollLease, raw: string): Promise<string[]> {
  if (/^[A-Z0-9]+$/.test(raw)) return [];
  const word = raw.toLowerCase();
  const base = word.replace(/^[ובהלמשכ]{1,3}[-־](?=[a-z])/, "");
  let pattern: RegExp;
  let wildcard: string;
  if (/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(base) && base.length >= 4) {
    pattern = new RegExp(`^(?:[${PREFIXES}]{1,3}[-־])?${escapeRegex(base)}$`);
    wildcard = (base === word ? `[${PREFIXES}]*` : "*") + base;
  } else if (/^[א-ת]{4,}$/.test(word)) {
    pattern = new RegExp(`^[${PREFIXES}]{1,2}[-־]?${escapeRegex(word)}$`);
    wildcard = `[${PREFIXES}]*` + word;
  } else if (/[א-ת]/.test(word) && /[-־]/.test(word)) {
    return [word.includes("־") ? word.replaceAll("־", "-") : word.replaceAll("-", "־")];
  } else {
    return [];
  }
  const { terms } = await db.request<{ terms: string[] }>({ op: "term_match", pattern: wildcard, maxlen: 32 });
  return [...new Set(terms.filter((candidate) => candidate !== word && pattern.test(candidate)))]
    .sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
}

export async function expandLanguage(db: RecollLease, words: string[], explain: boolean): Promise<[string, Addition[]]> {
  const folded = new Set(words.map((word) => word.toLowerCase()));
  const aliases = languageAliases();
  const clauses = [];
  const additions: Addition[] = [];
  let room = 8;
  for (const word of words) {
    if (explain && recoveryIdentifier(word)) {
      clauses.push(recoveryClause(word));
      continue;
    }
    const key = word.toLowerCase();
    const scoped = aliases.filter((row) => row.term.toLowerCase() === key &&
      row.context.every((context) => folded.has(context.toLowerCase()))).flatMap((row) => row.aliases);
    const variants = room ? [...new Set([...scoped, ...await indexedVariants(db, word)])]
      .filter((value) => value.toLowerCase() !== key).slice(0, Math.min(3, room)) : [];
    clauses.push(variants.length ? "(" + [word, ...variants.map((value) => `"${value}"`)].join(" OR ") + ")" : word);
    if (!variants.length) continue;
    additions.push({ term: word, alternatives: variants, ...(explain ? { aliases: variants.filter((value) => scoped.includes(value)) } : {}) });
    room -= variants.length;
  }
  return [clauses.join(" "), additions];
}

export const recoveryIdentifier = (word: string) => /[-־]/.test(word);
export const framingWord = (word: string) => framing.has(word.toLowerCase());
export const contentWords = (input: string[]) => input.filter((word) => !framingWord(word));
const recoveryClause = (word: string) => recoveryIdentifier(word) ? `"${word}"` : word;

export function recoveryWords(term: string, stem: boolean, options: KnowledgeOptions): string[] {
  if (stem || options.original || options.intent === "code" || options.status) return [];
  const tokens = words(term);
  if (!tokens.length || tokens.length > 24 || tokens.some((word) =>
    word.length > 48 || !LANGUAGE_WORD.test(word) || OPERATORS.has(word.toUpperCase()) ||
    CODE_BASENAMES.has(word.toLowerCase()) || errors.has(word.toLowerCase()) || word.length < 2 && !framingWord(word) ||
    /\d/.test(word) && !recoveryIdentifier(word))) return [];
  const seen = new Set<string>();
  return tokens.filter((word) => {
    const key = word.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function flexibleWords(term: string, stem: boolean, options: KnowledgeOptions): string[] {
  const tokens = recoveryWords(term, stem, options);
  const count = contentWords(tokens).length;
  return count >= 2 && count <= 12 ? tokens : [];
}

export function flexibleQuery(input: string[], additions: Addition[]): string | null {
  const byWord = new Map(additions.map((row) => [row.term, row.alternatives]));
  const clauses = new Map(input.map((word) => {
    const alternatives = byWord.get(word);
    const clause = recoveryClause(word);
    return [word, alternatives ? "(" + [clause, ...alternatives.map((form) => `"${form}"`)].join(" OR ") + ")" : clause];
  }));
  const content = contentWords(input);
  let attempts: string[][];
  if (content.length < input.length) attempts = [content];
  else {
    if (content.length < 3) return null;
    const optional = content.filter((word) => !recoveryIdentifier(word) && (/^[א-ת]+$/.test(word) ||
      word === word.toLowerCase() && word !== word.toUpperCase()));
    attempts = optional.slice(0, 8).map((omitted) => content.filter((word) => word !== omitted));
  }
  return attempts.length ? attempts.map((attempt) => "(" + attempt.map((word) => clauses.get(word)).join(" ") + ")").join(" OR ") : null;
}

export function matchEvidence(hit: Hit, input: string[], additions: Addition[], body = "", preview: string[] = []) {
  const byWord = new Map(additions.map((row) => [row.term, row]));
  const fields: Record<string, (string | null | undefined)[]> = {
    source_text: [body], tags: [hit.tags as string | undefined],
    metadata: [hit.title, hit.kbtitle, hit.kbdescription, hit.rbdesc, hit.entities as string | undefined],
    path: [basename(hit.path ?? "")], index_preview: preview,
  };
  const evidence = [];
  for (const term of input) {
    const alternate = byWord.get(term);
    for (const form of new Set([term, ...alternate?.alternatives ?? []])) {
      const pattern = recoveryIdentifier(term) ?
        new RegExp(`(?<![\\p{L}\\p{N}_־-])${escapeRegex(form)}(?![\\p{L}\\p{N}_־-])`, "iu") : partRe([form]);
      const locations: string[] = [];
      for (const [name, values] of Object.entries(fields)) {
        if (name === "index_preview" && locations.includes("source_text")) continue;
        if (values.some((value) => value && pattern?.test(value))) locations.push(name);
      }
      if (!locations.length) continue;
      const kind = term === form ? "query_term" : !alternate?.aliases ? "alternative"
        : alternate.aliases.includes(form) ? "alias" : "indexed_variant";
      evidence.push({ term, form, kind, locations });
    }
  }
  return evidence;
}

export function searchWords(term: string): [RegExp[], string] {
  const parts = termParts(withoutRecollFields(term));
  const phrase = parts.flat().join(" ").replaceAll("״", '"').toLowerCase().replace(/^\*+|\*+$/g, "");
  return [parts.map((part) => partRe(part)).filter((re): re is RegExp => re !== null), phrase];
}

export function excerptPatterns(term: string): RegExp[] {
  const marked = markGershayim(term);
  if (/(?:^|[\s(])(?:-|NOT\s*)\(/i.test(marked)) return [];
  const tokens = withoutRecollFields(marked).match(/-?"(?:\\.|[^"\\])*"|[^\s()]+/g) ?? [];
  const patterns: RegExp[] = [];
  let negate = false;
  for (const token of tokens) {
    if (token === "NOT") { negate = true; continue; }
    if (!negate && (!token.startsWith("-") || token.startsWith("--")) && !OPERATORS.has(token)) {
      const pattern = partRe(words(token.replace(/^"+|"+$/g, "")));
      if (pattern) patterns.push(pattern);
    }
    negate = false;
  }
  return patterns;
}
