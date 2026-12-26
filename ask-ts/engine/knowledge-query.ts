import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, normalize, relative, resolve } from "node:path";
import { recollFieldsIn, type Intent, type KnowledgeOptions } from "./args";
import { complementaryMatches, KEYWORDS, normalized, type Hint } from "./enrichment";
import { indexCycle } from "./knowledge-status";
import { CODE_BASENAMES, excerptPatterns, framingWord, matchEvidence, recoveryIdentifier, searchWords, type Addition } from "./language";
import { RecollQueryError, type RecollLease } from "./recoll-pool";
import { failure, KNOWLEDGE_GROUPS, type Hit, type Snippet, type SourceResult } from "./render";
import { asRecord } from "./status";
import { clip, clipExcerpt, lexicalMatch, partRe, unescapeHtml, words } from "./text";

const CLASSIFIER_FIELDS = ["rbdesc", "kbtitle", "kbdescription", "verified_on", "kind", "space",
  "lifecycle", "audience", "tags", "entities", "tool", "domain", "env"];
const CORE_FIELDS = ["kind", "space", "lifecycle"];
const DECISION_FIELDS = ["kbstatus", "decided_on"];
const FIELDS = [...CLASSIFIER_FIELDS, ...DECISION_FIELDS, "kbtags", "keywords", "url", "ipath", "title", "mtype", "dbytes", "abstract"];
const HISTORY_DIRS = new Set(["history", "archive", "archives", "היסטוריה", "ארכיון"]);
const HISTORY_VALUES = new Set(["history", "historical", "archived", "superseded"]);
const DOC_ROOTS = new Set(["agents", "wiki", "library", "docs", "documentation", "סוכנים", "ויקי", "ספרייה"]);
const DOC_SUFFIXES = new Set(".md .markdown .mdx .rst .adoc .pdf .doc .docx .odt .rtf .txt".split(" "));
const CODE_SUFFIXES = new Set(".c .h .cc .cpp .cs .py .rb .rs .go .java .kt .ts .tsx .js .jsx .mjs .cjs .vue .svelte .swift .sh .bash .zsh .ps1 .lua .php .sql .json .jsonc .yaml .yml .toml .ini .cfg .conf .xml .css .scss .tf .service".split(" "));
const DOCUMENT_TYPES = ["text/markdown", "text/html", "application/pdf", "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.oasis.opendocument.text"];
const INDEXED_TEXT_LIMIT = 256000;
const INDEXED_TEXT_RESULTS = 24;
const DOCUMENT_PROOF_BYTES = 2000000;

export type RecollDoc = Record<string, string | null | undefined>;
type RawSnippet = [number, string, string];
interface Detail {
  rank: number;
  url: string;
  ipath: string;
  mtype: string;
  dbytes: string;
  text: string;
  snippets: RawSnippet[];
}
export type NativeQuery = { total: number; docs: RecollDoc[]; snippets?: RawSnippet[][] };
export interface KnowledgeHit extends Hit {
  path: string;
  group: string;
  kind?: string;
  ipath?: string;
  copies?: string[];
  snippets?: Snippet[];
  document_proof?: { path: string; repository: string; revision: string; sha256: string };
  enrichment?: { description?: string; keywords: string[]; matched_keywords?: string[]; matches?: Hint["matches"] };
}
export type KnowledgeResult = Omit<SourceResult, "hits" | "total" | "language"> & SourceResult & {
  hits: KnowledgeHit[]; total: number; shown?: number; language?: SourceResult["language"] & {
    scanned?: number; error_code?: string; flexible?: boolean;
  };
};
type Candidate = { hit: KnowledgeHit; doc: RecollDoc; rank: number };
type Options = KnowledgeOptions & { revisions?: Map<string, string> };
type Mode = "literal" | "language" | "expanded" | "partial";
type Discovery = Hint & { words: string[] };

const classifierValue = (doc: RecollDoc, field: string) => field === "tags"
  ? doc.kbtags || doc.tags || doc.keywords || null : doc[field] || null;
const fileUnder = (path: string, root: string) => path.startsWith(root.replace(/\/$/, "") + "/");
export const showPath = (path: string) => {
  const home = process.env.HOME || homedir();
  return fileUnder(path, home) ? relative(home, path) : path;
};

export function recollPath(url: string): string {
  if (url.includes("://") && !url.startsWith("file://")) return url;
  let path = url;
  if (url.startsWith("file://")) {
    path = url.slice(7).replace(/(?:%[0-9a-f]{2})+/gi, (encoded) =>
      Buffer.from(encoded.replaceAll("%", ""), "hex").toString("utf8"));
  }
  return path ? normalize(path).replace(/(?<=.)\/$/, "") : "";
}

function docIdentity(doc: { url?: string | null; ipath?: string | null }): [string, string] {
  return [recollPath(doc.url ?? ""), doc.ipath ?? ""];
}

export function hitIdentity(hit: KnowledgeHit): string {
  return JSON.stringify([hit.path, hit.ipath || ""]);
}

export function groupCounts(hits: KnowledgeHit[]) {
  return KNOWLEDGE_GROUPS.flatMap((group) => {
    const shown = hits.filter((hit) => hit.group === group).length;
    return shown ? [{ group, shown }] : [];
  });
}

function knowledgeHit(doc: RecollDoc, path: string): KnowledgeHit {
  const meta = Object.fromEntries(CLASSIFIER_FIELDS.map((field) => [field, classifierValue(doc, field)]));
  const decisionMeta: Record<string, string | null> = Object.fromEntries(DECISION_FIELDS
    .flatMap((field) => doc[field] ? [[field, doc[field]!]] : []));
  const suffix = extname(path).toLowerCase();
  const owners = path.toLowerCase().split("/").slice(0, -1);
  const kind = (meta.kind ?? "").toLowerCase();
  let lifecycle = (meta.lifecycle ?? "").toLowerCase();
  let code = kind === "code" || kind === "config" || CODE_SUFFIXES.has(suffix) || CODE_BASENAMES.has(basename(path).toLowerCase());
  if ((suffix === ".html" || suffix === ".htm") && owners.some((dir) => dir === "src" || dir === "app") && !(kind || meta.space)) code = true;
  const document = !code && (DOC_SUFFIXES.has(suffix) || ["application/pdf", "text/markdown", "text/html"].includes(doc.mtype ?? "") ||
    basename(path).toLowerCase() === "readme");
  const archive = document && owners.some((name, index) => {
    const parents = owners.slice(0, index);
    return HISTORY_DIRS.has(name) && (meta.space || parents.some((part) => DOC_ROOTS.has(part))) &&
      !parents.some((part) => ["src", "node_modules", "vendor"].includes(part));
  });
  let group: string;
  let evidence: string | null = lifecycle ? "metadata" : null;
  if (HISTORY_VALUES.has(lifecycle) || HISTORY_VALUES.has(kind) || archive) {
    group = "history";
    evidence = HISTORY_VALUES.has(lifecycle) || HISTORY_VALUES.has(kind) ? "metadata" : "path";
    lifecycle = "history";
  } else if (kind === "runbook" && lifecycle === "current") group = "runbooks";
  else if (code) group = "code";
  else if (meta.space || kind || lifecycle) group = "knowledge";
  else group = document ? "documents" : "unclassified";
  let decision = decisionMeta.kbstatus || (["proposal", "accepted", "superseded"].includes(kind) ? kind : null);
  if (decision === "proposal") decision = "proposed";
  if (decision || kind === "decision" || kind === "adr") decisionMeta.decision_status = decision;
  return { ...meta, ...decisionMeta, path: showPath(path), title: doc.title || "", space: meta.space || "",
    lifecycle: meta.lifecycle || "", mtype: doc.mtype || "", group,
    effective_lifecycle: lifecycle || null, classification_source: evidence } as KnowledgeHit;
}

type Layout = [string, string];
function gitCheckout(folder: string, cache: Map<string, Layout | null>): Layout | null {
  if (cache.has(folder)) return cache.get(folder)!;
  const parent = dirname(folder);
  if (folder === parent) return null;
  const marker = folder + "/.git";
  let layout: Layout | null = null;
  try {
    const stat = statSync(marker, { throwIfNoEntry: false });
    if (stat?.isDirectory()) layout = [folder, realpathSync(marker)];
    else if (stat?.isFile()) {
      const origin = readFileSync(marker, "utf8").trim().replace(/^gitdir: /, "");
      const gitdir = realpathSync(resolve(folder, origin));
      const common = dirname(dirname(gitdir));
      if (basename(dirname(gitdir)) === "worktrees" && basename(common) === ".git" &&
          readFileSync(gitdir + "/gitdir", "utf8").trim() === marker &&
          readFileSync(gitdir + "/commondir", "utf8").trim() === "../..") layout = [folder, common];
    } else layout = gitCheckout(parent, cache);
  } catch {
    // A worktree marker must resolve to its registered checkout.
  }
  cache.set(folder, layout);
  return layout;
}

function readSmallRegular(path: string): Buffer | null {
  if (realpathSync(path) !== path) return null;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > DOCUMENT_PROOF_BYTES) return null;
    const raw = Buffer.alloc(stat.size + 1);
    const length = readSync(fd, raw, 0, raw.length, null);
    return length === stat.size ? raw.subarray(0, length) : null;
  } finally {
    closeSync(fd);
  }
}

function sameFileContent(path: string, other: string): boolean {
  try {
    const left = readSmallRegular(path);
    const right = left && readSmallRegular(other);
    return Boolean(left && right && left.equals(right));
  } catch {
    return false;
  }
}

function branchDuplicate(path: string, hit: KnowledgeHit, others: [string, KnowledgeHit][], cache: Map<string, Layout | null>) {
  if (!isAbsolute(path)) return;
  const layout = gitCheckout(dirname(path), cache);
  if (!layout) return;
  const [root, common] = layout;
  for (const [otherPath, other] of others.slice(0, 32)) {
    const otherLayout = gitCheckout(dirname(otherPath), cache);
    if (!otherLayout) continue;
    const [otherRoot, otherCommon] = otherLayout;
    if (common === otherCommon && root !== otherRoot && relative(root, path) === relative(otherRoot, otherPath) &&
        ["effective_lifecycle", "space", "kind", "audience", "group"].every((key) => hit[key] === other[key]) &&
        sameFileContent(path, otherPath)) return other;
  }
}

function eligibleKnowledge(hit: KnowledgeHit, path: string, options: Options): boolean {
  const { intent, filters } = options;
  const kind = (hit.kind ?? "").toLowerCase();
  const lifecycle = hit.effective_lifecycle;
  if (Object.entries(filters).some(([field, value]) => {
    const actual = String((field === "lifecycle" ? lifecycle : hit[field]) ?? "").toLowerCase();
    return field === "entities" ? !words(actual).includes(value.toLowerCase()) : actual !== value.toLowerCase();
  })) return false;
  const group = hit.group;
  if (intent === "history") return group === "history";
  if (group === "history" && !options.allow_history) return false;
  if (intent === "code") return group === "code";
  if (intent === "docs") return group !== "code" && group !== "unclassified" && !CODE_SUFFIXES.has(extname(path).toLowerCase());
  if (intent === "facts") {
    const known = ["entity", "fact", "reference", "concept", "glossary"].includes(kind) ||
      hit.space === "wiki" && ["", "note", "page"].includes(kind);
    return known && (lifecycle === "current" || lifecycle === "history");
  }
  if (intent === "decisions") return ["decision", "proposal", "accepted", "superseded", "adr"].includes(kind) ||
    group === "history" && path.toLowerCase().split("/").slice(0, -1).includes("decisions");
  if (intent === "howto") {
    return group === "runbooks" && words(String(hit.audience ?? "").toLowerCase()).includes("agents") ||
      (group === "knowledge" || group === "documents") &&
      (["guide", "manual", "tutorial", "entity", "reference", "howto"].includes(kind) ||
       ["", "note", "page"].includes(kind) && (hit.space === "wiki" || hit.space === "library")) && lifecycle !== "history";
  }
  return true;
}

function selectKnowledge(candidates: Candidate[], limit: number, intent: Intent | null, regs: RegExp[], phrase: string): Candidate[] {
  const score = (hit: KnowledgeHit) => lexicalMatch(regs, phrase,
    [hit.kbtitle, hit.title, hit.kbdescription, hit.rbdesc, basename(hit.path), hit.entities as string]);
  const rank = ({ hit: left }: Candidate, { hit: right }: Candidate) => {
    const a = score(left), b = score(right);
    return Number(b[0]) - Number(a[0]) || b[1] - a[1];
  };
  if (intent === "howto") return candidates.slice().sort((a, b) =>
    Number(b.hit.group === "runbooks") - Number(a.hit.group === "runbooks") || rank(a, b)).slice(0, limit);
  if (intent !== null && intent !== "troubleshoot") return candidates.slice().sort(rank).slice(0, limit);
  let queues = KNOWLEDGE_GROUPS.map((group) => candidates.filter(({ hit }) => hit.group === group).sort(rank)).filter((group) => group.length);
  const selected: Candidate[] = [];
  while (queues.length && selected.length < limit) {
    for (const queue of queues) {
      selected.push(queue.shift()!);
      if (selected.length >= limit) break;
    }
    queues = queues.filter((queue) => queue.length);
  }
  return selected;
}

function authority(hit: KnowledgeHit, intent: Intent | null): number {
  const kind = (hit.kind ?? "").toLowerCase();
  const lifecycle = hit.effective_lifecycle;
  if (intent === "history") return hit.classification_source === "metadata" ? 6 : 0;
  if (lifecycle === "history") return -10;
  let score = lifecycle === "current" ? 4 : 0;
  if ((intent === "howto" || intent === "troubleshoot") && hit.group === "runbooks") score += 10;
  if (intent === "facts" && ["entity", "fact", "reference"].includes(kind)) score += 8;
  if (intent === "decisions") {
    const status = (hit.decision_status ?? "").toLowerCase();
    score += status === "accepted" ? 10 : status === "proposed" ? -4 : status === "superseded" ? -8 : 0;
  }
  return score;
}

function selectExperimentalKnowledge(candidates: Candidate[], limit: number, intent: Intent | null,
  regs: RegExp[], phrase: string, previews: Map<number, Detail>): Candidate[] {
  const remaining = candidates.map((candidate) => {
    const { hit, doc, rank } = candidate;
    const metadata = [hit.kbtitle, hit.title, hit.kbdescription, hit.rbdesc, hit.entities as string, basename(hit.path)];
    const body = regs.length ? recollSnippets(previews.get(rank)?.snippets ?? []).map((snippet) => snippet.text) : [];
    const [metaPhrase, metaWords] = lexicalMatch(regs, phrase, metadata);
    const [bodyPhrase, bodyWords] = lexicalMatch(regs, phrase, body);
    const identity = docIdentity(doc);
    return { candidate, group: hit.group, directory: dirname(identity[0]), identity: identity.join("\0"),
      score: 32 * Number(bodyPhrase) + 4 * Number(metaPhrase) +
        Math.floor((24 * bodyWords + 12 * metaWords) / Math.max(1, regs.length)) + authority(hit, intent) };
  });
  const selected: Candidate[] = [];
  const groups = new Map<string, number>();
  const directories = new Map<string, number>();
  const score = (row: typeof remaining[number]) => row.score -
    Math.min(3, groups.get(row.group) ?? 0) - Math.min(6, 3 * (directories.get(row.directory) ?? 0));
  while (remaining.length && selected.length < limit) {
    remaining.sort((a, b) => score(b) - score(a) || (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));
    const { group, directory, candidate } = remaining.shift()!;
    selected.push(candidate);
    groups.set(group, (groups.get(group) ?? 0) + 1);
    directories.set(directory, (directories.get(directory) ?? 0) + 1);
  }
  return selected;
}

export function recollSnippets(input: RawSnippet[]): Snippet[] {
  return input.slice(0, 2).map(([line, , text]) => ({ line, text: clip(words(unescapeHtml(text)).join(" "), 8000) }));
}

function proof(doc: Detail, text: string, revisions: Map<string, string>) {
  if (!doc.url?.startsWith("file://") || doc.ipath || !["text/markdown", "text/plain"].includes(doc.mtype ?? "") || !text) return;
  const path = recollPath(doc.url);
  for (const [prefix, revision] of revisions) {
    if (!fileUnder(path, prefix)) continue;
    const raw = Buffer.from(text);
    if (raw.length <= DOCUMENT_PROOF_BYTES && doc.dbytes === String(raw.length)) {
      return { path, repository: basename(prefix), revision, sha256: createHash("sha256").update(raw).digest("hex") };
    }
  }
}

function rawSourceAnchor(text: string, start: number, end: number) {
  if (!(0 <= start && start < end && end <= text.length)) return;
  const first = start ? text.lastIndexOf("\n", start - 1) + 1 : 0;
  const last = text.indexOf("\n", end - 1);
  const quote = text.slice(first, last < 0 ? undefined : last).replace(/\r+$/, "");
  const start_line = text.slice(0, first).split("\n").length;
  const lines = quote.split("\n");
  const end_line = start_line + lines.length - 1;
  if (quote && Array.from(quote).length <= 360 && end_line - start_line <= 4) {
    return { start_line, end_line, text: lines.map((line) => line.replace(/\r+$/, "")).join("\n") };
  }
}

function sourceAnchor(text: string, [start, end]: [number, number]) {
  let offset = 0;
  let rawStart: number | undefined;
  for (const token of clip(text, INDEXED_TEXT_LIMIT).matchAll(/\S+/g)) {
    const flatEnd = offset + token[0].length;
    if (rawStart === undefined && offset <= start && start < flatEnd) rawStart = token.index + start - offset;
    if (rawStart !== undefined && offset < end && end <= flatEnd) {
      return rawSourceAnchor(text, rawStart, token.index + end - offset);
    }
    offset = flatEnd + 1;
  }
}

function isFullMatch(pattern: RegExp, value: string): boolean {
  const match = pattern.exec(value);
  return Boolean(match && match[0] === value);
}

function indexedExcerpt(text: string, patterns: RegExp[], preferred: RegExp[], native: Snippet[], ctx: number) {
  const flat = words(clip(text, INDEXED_TEXT_LIMIT)).join(" ");
  const hint = native.map((snippet) => snippet.text).join(" ");
  const matches = patterns.flatMap((pattern) => {
    const match = pattern.exec(flat);
    if (!match) return [];
    const start = match.index;
    const good = Number(!preferred.some((pattern) => isFullMatch(pattern, match[0])));
    const flag = Number(flat.slice(Math.max(0, start - 2), start) !== "--" && !match[0].startsWith("--"));
    const visible = Number(!patterns.some((pattern) => pattern.test(hint) && isFullMatch(pattern, match[0])));
    return [{ start, end: start + match[0].length, good, flag, visible }];
  });
  const first = matches.sort((a, b) => a.good - b.good || a.flag - b.flag || a.visible - b.visible || a.start - b.start)[0];
  if (!first) return;
  const { end } = first;
  let { start } = first;
  while (start && flat[start - 1] === "-") start--;
  const before = flat.slice(0, start).split(" ");
  const after = flat.slice(end).split(" ");
  const left = before.length <= ctx + 1 ? "" : "…";
  const right = after.length <= ctx + 1 ? "" : "…";
  const prefix = before.slice(-(ctx + 1)).join(" "), suffix = after.slice(0, ctx + 1).join(" ");
  const matched = flat.slice(start, end);
  let value = left + prefix + matched + suffix + right;
  let at = Array.from(left + prefix).length;
  const span = Array.from(matched).length;
  if (Array.from(value).length > 8000) {
    value = clipExcerpt(value, 8000, [at, at + span]);
    const index = value.indexOf(matched);
    at = index < 0 ? -1 : Array.from(value.slice(0, index)).length;
  }
  const snippet: Snippet = { line: 0, text: value, provenance: "indexed", match: [at, at + span] };
  return { snippet, position: [first.start, end] as [number, number] };
}

function displayEnrichment(hit: KnowledgeHit, text: string, hint: Discovery) {
  const evidence = matchEvidence(hit, hint.words, [], text);
  const identifiers = new Set(evidence.filter((match) => match.locations.some((where) => where === "path" || where === "source_text"))
    .map((match) => match.term.toLowerCase()));
  if (hint.words.some((word) => recoveryIdentifier(word) && !identifiers.has(word.toLowerCase()))) return;
  const matches = complementaryMatches(hint, hint.words, new Set(evidence.map((match) => match.term.toLowerCase())));
  if (!matches.length) return;
  delete hit.source_anchor;
  hit.snippets = [];
  const offsets = asRecord(hint.source_offsets);
  for (const match of matches) {
    const offset = offsets[normalized(match.value)];
    if (!Array.isArray(offset) || offset.length !== 2 || !offset.every(Number.isInteger)) continue;
    const [start, end] = offset.map((index) => clip(text, index).length);
    const anchor = rawSourceAnchor(text, start, end);
    if (!anchor) continue;
    hit.source_anchor = anchor;
    hit.snippets = [{ text: anchor.text, line: anchor.start_line, provenance: "indexed" }];
    break;
  }
  hit.match_provenance = { mode: "enrichment", matches: evidence };
  hit.enrichment = { description: hint.description, keywords: hint.keywords, matched_keywords: matches
    .filter((match) => KEYWORDS.has(match.field)).map((match) => match.value), matches };
}

async function nativeQuery(db: RecollLease, expr: string, limit: number, fields: string[], stemming = 0, ctx?: number) {
  return db.request<NativeQuery>({ op: "query", expr, limit, fields, stemming,
    ...(ctx === undefined ? {} : { with_snippets: true, ctxwords: ctx, maxoccs: 2 }) });
}

async function details(db: RecollLease, expr: string, stem: boolean, ctx: number, ranks: number[], textRanks: number[]) {
  const { rows } = await db.request<{ rows: Detail[] }>({
    op: "details", expr, stemming: Number(stem), ctxwords: ctx, maxoccs: 2, ranks, text_ranks: textRanks,
  });
  return new Map(rows.map((row) => [row.rank, row]));
}

async function recollMetadata(db: RecollLease, required: Set<string>) {
  const { index_cycle, last_index_success } = indexCycle(db.confdir);
  let stored = false;
  const missing = new Set(required);
  try {
    const { docs } = await nativeQuery(db, "kind:* space:* lifecycle:*", 8, CORE_FIELDS);
    stored = docs.some((doc) => CORE_FIELDS.every((key) => doc[key]));
    missing.clear();
    if (required.size) {
      const expression = "askfieldcapabilityprobe";
      const baseline = await db.request<{ xquery: string }>({ op: "xquery", expr: expression, stemming: 0 });
      for (const field of [...required].sort()) {
        const { xquery } = await db.request<{ xquery: string }>({ op: "xquery", expr: field + ":" + expression, stemming: 0 });
        if (xquery === baseline.xquery) missing.add(field);
      }
    }
    for (const field of [...required].sort()) {
      if (CORE_FIELDS.includes(field) || missing.has(field)) continue;
      const { docs } = await nativeQuery(db, field + ":*", 8, [...new Set([field, "kbtags", "tags", "keywords"])]);
      if (!docs.some((doc) => classifierValue(doc, field))) missing.add(field);
    }
  } catch (error) {
    if (!(error instanceof RecollQueryError) || error.code === "PERMISSION_DENIED") throw error;
    stored = false;
  }
  if (!stored) for (const core of CORE_FIELDS) if (required.has(core)) missing.add(core);
  return { metadata: index_cycle !== "error" && stored && !missing.size ? "ok" : "error",
    index_cycle, last_index_success, missing_metadata_fields: [...missing].sort(), text_status: "ok" };
}

export async function searchDiary(db: RecollLease, term: string, limit: number, ctx: number, stem: boolean): Promise<SourceResult> {
  const cap = Math.max(limit * 6, 40);
  const { total, docs } = await nativeQuery(db, term, cap, ["url", "title", "space", "lifecycle", "mtype"], Number(stem));
  const selected: { hit: Hit; rank: number }[] = [];
  const seen = new Map<string, Hit>();
  let scanned = 0;
  for (const doc of docs) {
    const rank = scanned++;
    const path = recollPath(doc.url ?? "");
    const key = basename(path);
    const duplicate = seen.get(key);
    if (duplicate) duplicate.dupes = (duplicate.dupes ?? 0) + 1;
    else {
      const hit = { path: showPath(path), title: doc.title || "", space: doc.space || "", lifecycle: doc.lifecycle || "",
        mtype: doc.mtype || "", snippets: [] as Snippet[] };
      selected.push({ hit, rank });
      seen.set(key, hit);
    }
    if (selected.length >= limit) break;
  }
  if (selected.length) {
    const previews = await details(db, term, stem, ctx, selected.map(({ rank }) => rank), []);
    for (const { hit, rank } of selected) hit.snippets = recollSnippets(previews.get(rank)?.snippets ?? []);
  }
  return { source: "diary", total, hits: selected.map(({ hit }) => hit), scanned };
}

interface QueryOptions {
  expression?: string;
  additions?: Addition[];
  excluded?: Set<string>;
  include?: Set<string>;
  words?: string[];
  mode?: Mode;
  discovery?: Map<string, Discovery>;
  experimentalRanking?: boolean;
}

export async function searchKnowledge(db: RecollLease, term: string, limit: number, ctx: number, stem: boolean,
  options: Options, query: QueryOptions = {}): Promise<KnowledgeResult> {
  const { intent, filters } = options;
  const { expression, additions = [], excluded, include, words: matchWords = [], mode = "literal", discovery } = query;
  const expanded = expression !== undefined;
  const required = new Set([...Object.keys(filters), ...recollFieldsIn(term)
    .map(([field]) => field).filter((field) => [...CLASSIFIER_FIELDS, ...DECISION_FIELDS, "kbtags"].includes(field))]);
  if (intent && ["howto", "facts", "decisions", "history"].includes(intent)) for (const key of CORE_FIELDS) required.add(key);
  if (intent === "howto") required.add("audience");

  const health = await recollMetadata(db, required);
  if (options.status || required.size && health.metadata === "error") {
    await nativeQuery(db, "askstatusprobe", 0, []);
    if (required.size && health.metadata === "error") {
      return { ...failure("knowledge", "METADATA_UNAVAILABLE", "שדות הסיווג של Recoll אינם זמינים"), ...health } as KnowledgeResult;
    }
    return { source: "knowledge", ...health, hits: [], total: 0 };
  }

  const native = Object.entries(filters).filter(([key, val]) => key !== "lifecycle" || val !== "history")
    .map(([key, val]) => `${key}:"${val}"`);
  if (options.document_since) native.push("date:" + options.document_since + "/");
  if (options.document_media) native.push("(" + DOCUMENT_TYPES.map((kind) => "mime:" + kind).join(" OR ") + ")");
  const raw = expression ?? term;
  if (raw) native.unshift(native.length ? `(${raw})` : raw);
  const expr = native.join(" ") || (intent === "history" || options.allow_history
    ? "lifecycle:history OR ext:md OR ext:markdown OR ext:mdx OR ext:rst OR ext:adoc OR ext:html OR ext:htm OR ext:txt OR ext:pdf"
    : "lifecycle:*");
  const cap = Math.min(expanded ? 120 : 800, Math.max(80, limit * 12));
  const { docs, total } = await nativeQuery(db, expr, cap + 1, FIELDS, Number(stem));
  const scanned = Math.min(cap, docs.length);
  const capped = docs.length > cap;
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const byName = new Map<string, [string, KnowledgeHit][]>();
  const cache = new Map<string, Layout | null>();
  for (let rank = 0; rank < scanned; rank++) {
    const doc = docs[rank];
    const [path, ipath] = docIdentity(doc);
    if (!path || include && (!include.has(path) || ipath)) continue;
    const hit = knowledgeHit(doc, path);
    if (health.metadata === "error" && hit.group === "runbooks") hit.group = "knowledge";
    if (!eligibleKnowledge(hit, path, options)) continue;
    if (expanded && (excluded?.has(hit.path) || hit.group === "code" || hit.group === "unclassified")) continue;
    const identity = JSON.stringify([path, ipath]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    if (ipath) hit.ipath = ipath;
    const name = basename(path);
    const sameName = byName.get(name) ?? [];
    const duplicate = !ipath && sameName.length ? branchDuplicate(path, hit, sameName, cache) : null;
    if (duplicate) {
      (duplicate.copies ??= []).push(hit.path);
      duplicate.dupes = duplicate.copies.length;
      continue;
    }
    if (!ipath) {
      sameName.push([path, hit]);
      byName.set(name, sameName);
    }
    candidates.push({ hit, doc, rank });
  }

  const [regs, phrase] = searchWords(term);
  let selected = options.exact_query && !intent ? candidates.slice(0, limit)
    : selectKnowledge(candidates, limit, intent, regs, phrase);
  const experimental = query.experimentalRanking && !options.exact_query;
  if (experimental && candidates.length) {
    const previews = regs.length ? await details(db, expr, stem, 24, candidates.map(({ rank }) => rank), []) : new Map();
    selected = selectExperimentalKnowledge(candidates, limit, intent, regs, phrase, previews);
  }
  if ((mode === "expanded" || mode === "partial") && matchWords.length && candidates.length) {
    const previews = await details(db, expr, stem, ctx, candidates.map(({ rank }) => rank), []);
    const ranked = candidates.map((candidate) => {
      const { hit, rank } = candidate;
      const preview = recollSnippets(previews.get(rank)?.snippets ?? []).map((snippet) => snippet.text);
      const evidence = matchEvidence(hit, matchWords, additions, "", preview);
      const weighted = new Map(matchWords.filter((word) => !framingWord(word)).map((word) => [word, 0]));
      for (const match of evidence) {
        const weight = weighted.get(match.term);
        if (weight !== undefined) weighted.set(match.term, Math.max(weight, match.locations.includes("index_preview") ? 3 : 2));
      }
      const weights = [...weighted.values()];
      return { candidate, coverage: weights.filter(Boolean).length, weight: weights.reduce((sum, value) => sum + value, 0),
        authority: authority(hit, intent), id: docIdentity(candidate.doc).join("\0") };
    });
    selected = ranked.sort((a, b) => b.coverage - a.coverage || b.weight - a.weight || b.authority - a.authority ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, limit).map(({ candidate }) => candidate);
  }

  const preferred = additions.flatMap((row) => row.alternatives).map((form) => partRe([form])).filter((re): re is RegExp => re !== null);
  const patterns = [...preferred, ...excerptPatterns(term)];
  const revisions = options.revisions ?? new Map<string, string>();
  const requests = selected.map(({ doc, rank }, index) => ({
    rank, excerpt: index < INDEXED_TEXT_RESULTS && patterns.length > 0,
    proof: [...revisions.keys()].some((root) => fileUnder(docIdentity(doc)[0], root)),
  }));
  const shown = new Map<number, Snippet[]>();
  const stored = new Map<number, Detail>();
  // Bound IPC reads even when many selected documents have large stored bodies.
  for (let start = 0; start < requests.length; start += 8) {
    const batch = requests.slice(start, start + 8);
    const rows = await details(db, expr, stem, ctx, batch.map(({ rank }) => rank),
      batch.filter(({ excerpt, proof }) => excerpt || proof).map(({ rank }) => rank));
    for (const [rank, row] of rows) {
      shown.set(rank, recollSnippets(row.snippets));
      stored.set(rank, row);
    }
  }
  const pairs = selected.map(({ hit, doc, rank }, index) => {
    hit.snippets = shown.get(rank) ?? [];
    const visible = Object.fromEntries(Object.entries(hit).filter(([, value]) => value !== null)) as KnowledgeHit;
    return { hit: visible, doc, rank, request: requests[index],
      phrase: lexicalMatch(regs, phrase, (visible.snippets ?? []).map((snippet) => snippet.text))[0] };
  });
  for (const { hit, doc, rank, request } of pairs) {
    const fallback = (hit.snippets ?? []).map((snippet) => ({ ...snippet, provenance: "index_preview" }));
    hit.snippets = fallback;
    const preview = fallback.map((snippet) => snippet.text);
    if (matchWords.length) {
      if ((mode === "expanded" || mode === "partial") && additions.length) hit.language_expanded = true;
      hit.match_provenance = { mode, matches: matchEvidence(hit, matchWords, additions, "", preview) };
    }
    const row = stored.get(rank);
    if ((!request.proof && !request.excerpt) || !row || docIdentity(row).join("\0") !== docIdentity(doc).join("\0")) continue;
    const text = row.text || "";
    const receipt = request.proof ? proof(row, text, revisions) : null;
    if (receipt) hit.document_proof = receipt;
    if (hit.match_provenance && request.excerpt) {
      hit.match_provenance.matches = matchEvidence(hit, matchWords, additions, clip(text, INDEXED_TEXT_LIMIT), preview);
    }
    const excerpt = (request.excerpt || receipt && patterns.length) ? indexedExcerpt(text, patterns, preferred, fallback, ctx) : null;
    if (excerpt) {
      hit.snippets = [excerpt.snippet];
      const anchor = receipt ? sourceAnchor(text, excerpt.position) : null;
      if (anchor) hit.source_anchor = anchor;
    }
    const hint = discovery?.get(docIdentity(doc)[0]);
    if (hint && hit.document_proof?.sha256 === hint.sha256) displayEnrichment(hit, text, hint);
  }

  if (intent === "troubleshoot" && phrase && !experimental && mode !== "expanded" && mode !== "partial") {
    pairs.sort((a, b) => Number(b.phrase) - Number(a.phrase));
  }
  let hits = pairs.map(({ hit }) => hit);
  const identifiers = matchWords.filter(recoveryIdentifier);
  if (identifiers.length && (mode === "expanded" || mode === "partial")) {
    hits = hits.filter((hit) => identifiers.every((word) => hit.match_provenance?.matches?.some((match) =>
      match.term === word && match.form === match.term)));
  }
  if (mode === "partial") {
    for (const hit of hits) {
      if (!hit.match_provenance) continue;
      const witnessed = new Set(hit.match_provenance.matches?.map((match) => match.term));
      const unconfirmed = matchWords.filter((word) => !witnessed.has(word) && !framingWord(word));
      if (unconfirmed.length) hit.match_provenance.unconfirmed_terms = unconfirmed;
    }
  }
  return { source: "knowledge", total, total_is_estimate: true, ...health, hits, groups: groupCounts(hits), scanned, shown: hits.length,
    scan_capped: capped, truncated: capped || candidates.length > hits.length,
    ...(intent === "howto" && hits.length && !hits.some((hit) => hit.group === "runbooks") ? { fallback: "guides_or_entities" } : {}) };
}
