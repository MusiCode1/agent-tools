import { basename } from "node:path";
import { Pool, WorkerTimeout } from "./bridge/pool";
import { expandHome, type Config, type Source } from "./config";
import { Documents, INDEXED, IndexedDocumentUnavailable } from "./documents";
import { encodeJson } from "./json";
import { clip, HIDDEN_TITLES, partPattern, Sessions, SessionsConnectionError, SessionsPermissionError, titleOf } from "./sessions";

const CLI_SECONDS = 120;
const INTENTS: Record<string, string[]> = {
  howto: ["--howto"], runbooks: ["--runbooks", "--lifecycle", "current"],
  troubleshoot: ["--troubleshoot"], facts: ["--facts"], decisions: ["--decisions"],
  docs: ["--docs"], code: ["--code"], history: ["--history"],
};
const DOCUMENT_TYPES = ["text/markdown", "text/html", "application/pdf", "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.oasis.opendocument.text"];
const HIT_FIELDS = ["group", "kind", "effective_lifecycle", "decision_status", "verified_on", "decided_on"];
const UPDATE_FIELDS = ["update_status", "last_outcome", "last_checked_at", "last_success_at",
  "check_age_seconds", "success_age_seconds", "warning_after_seconds"];
const REPO_FIELDS = ["id", "status", "sync_status", "last_checked_at", "last_synced_at",
  "synced_revision", "indexed_revision", "last_indexed_at", "index_age_seconds", ...UPDATE_FIELDS];

type RecordData = Record<string, unknown>;
type Snippet = { text: string; provenance?: string; match?: [number, number] };
type Hit = RecordData & {
  path: string; title: string; kbtitle?: string; kbdescription?: string; rbdesc?: string;
  session: string; text: string; ts: number; project: string; cli: string;
  document_proof?: { path?: string; repository?: string; revision?: string; sha256?: string };
  snippets?: Snippet[];
  match_provenance?: { matches?: Array<{ form: string; locations: string[] }> };
};
type Item = RecordData & {
  source?: string; hits: Hit[]; error?: string; error_code?: string;
  groups?: Array<{ representative?: Hit; hit_index: number }>;
  language?: RecordData & { additions?: Array<{ term: string; alternatives: string[] }> };
};
type Result = {
  results: Item[]; status?: string; warnings?: unknown[]; output_truncated?: boolean;
  warning_details?: Array<{ source: string; code: string }>;
};
type SearchReply = RecordData & { hits: unknown[] };
export type CliReply = { code: number; stdout: string; stderr: string };
export class SearchError extends Error {}
export class UnsupportedSearch extends SearchError {}

function selectFields(record: RecordData, fields: string[], defaults = false): RecordData {
  return Object.fromEntries(fields.filter((key) => defaults || key in record).map((key) => [key, record[key] ?? null]));
}

function cliError(stderr: string, code = 2): CliReply {
  return { stdout: "", stderr, code };
}

function statusWarning(result: Result, source: string, code: string): boolean {
  return (result.warning_details ?? []).some((row) => row.source === source && row.code === code);
}

function attachSuggestion(reply: SearchReply, item: Item, result: Result): void {
  if (result.status === "ok" && !result.warnings?.length && !result.output_truncated &&
      !reply.hits.length && !reply.error && item.query_suggestion) {
    reply.query_suggestion = item.query_suggestion;
  }
}

function excerpt(text: string, maximum: number, match?: [number, number]): string {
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

function knowledgeExplanation(hit: Hit, intent: string): { kind: string; text: string } | undefined {
  const normalized = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const title = normalized(hit.kbtitle || hit.title || basename(hit.path));
  const snippets = hit.snippets ?? [];
  const descriptions = [hit.kbdescription, hit.rbdesc];
  const matches = snippets.filter((snippet) => snippet.provenance !== "index_preview");
  const choices: Array<[string, Array<Snippet | string | undefined>]> =
    [["description", descriptions], ["match", matches]];
  if (["facts", "troubleshoot", "code", "decisions"].includes(intent)) choices.reverse();
  choices.push(["index_preview", snippets.filter((snippet) => snippet.provenance === "index_preview")]);
  for (const [kind, texts] of choices) {
    for (const entry of texts) {
      const text = typeof entry === "string" ? entry : entry?.text;
      if (!text) continue;
      const meaning = normalized(text);
      if (meaning && meaning !== title) {
        return { kind, text: excerpt(text.trim().replace(/\s+/g, " "), 180,
                                     typeof entry === "string" ? undefined : entry?.match) };
      }
    }
  }
}

function sessionReply(result: Item): SearchReply {
  if (result.error) throw new SearchError(result.error_code === "PERMISSION_DENIED" ? "denied" : "unreachable");
  const seen = new Set<string>();
  const hits = [];
  for (const group of result.groups ?? []) {
    const hit = group.representative ?? result.hits[group.hit_index];
    if (HIDDEN_TITLES.includes(hit.title) || seen.has(hit.session)) continue;
    hits.push({ id: hit.session, title: titleOf(hit.title), text: hit.text, ts: hit.ts, project: hit.project, cli: hit.cli });
    seen.add(hit.session);
  }
  return { hits };
}

function searchStatus(result: RecordData): RecordData {
  const legacy = result.error ? "error" : result.status ?? result.text_status;
  return { search_status: (result.search_status ?? legacy) || "unknown",
           search_checked_at: result.search_checked_at ?? null };
}

export class Search {
  readonly documents: Documents;
  readonly sessions = new Sessions();
  private readonly pool: Pool;
  private capabilities?: Promise<{ language: boolean }>;

  constructor(config: Config, key: Buffer, workerScript: string, private readonly cliSeconds = CLI_SECONDS) {
    this.documents = new Documents(config.roots, config.obsidian, config.indexed_repositories, key);
    this.pool = new Pool(expandHome(config.ask), workerScript);
  }

  close(): void {
    this.pool.close();
  }

  private supportsLanguage(): Promise<boolean> {
    this.capabilities ??= this.pool.run<{ language: boolean }>({ op: "capabilities" })
      .catch((error) => { this.capabilities = undefined; throw error; });
    return this.capabilities.then((value) => value.language);
  }

  private async ask(...argv: string[]): Promise<Result> {
    const reply = await this.pool.run<CliReply>({ op: "cli", argv, env_overrides: { ASK_SOURCES: null }, inherit: true })
      .catch((error) => { throw new SearchError(error instanceof WorkerTimeout ? "timeout" : "failed"); });
    const flags = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;
    if (reply.code !== 0 && !([1, 2].includes(reply.code) && flags.includes("--json") && reply.stdout.trim())) {
      throw new SearchError("failed");
    }
    try {
      return JSON.parse(reply.stdout) as Result;
    } catch {
      throw new SearchError("failed");
    }
  }

  async search(source: string, term: string, since: string, limit: number, intent: string, original: boolean) {
    if (intent || source === "technical") {
      const allowed = Object.hasOwn(INTENTS, intent) && source === "docs" ||
        intent === "troubleshoot" && (source === "technical" || source === "sessions") ||
        intent === "sessions" && source === "sessions";
      if (!allowed) throw new UnsupportedSearch("unsupported");
    }
    if (source === "technical") {
      if (since) throw new UnsupportedSearch("unsupported");
      return this.troubleshoot(term, limit, original);
    }
    if (source === "sessions" && intent !== "troubleshoot") {
      try {
        const hits = await this.sessions.search(term, since, limit);
        const delayed = await this.pool.run<boolean>({ op: "sessions_delayed" });
        return { hits, ...(delayed ? { stale: true } : {}) };
      } catch (error) {
        if (error instanceof SessionsConnectionError) {
          throw new SearchError(error instanceof SessionsPermissionError ? "denied" : "unreachable");
        }
        throw error;
      }
    }
    const extra = since ? ["--since", since] : [];
    if (source === "sessions") {
      if (await this.pool.run<boolean>({ op: "recoll_fields", term })) throw new UnsupportedSearch("knowledge_query");
      const result = await this.ask("--json", "--sessions", "--troubleshoot", "-n", String(limit), ...extra, "--", term);
      return { ...sessionReply(result.results[0]), stale: statusWarning(result, "sessions", "UPDATE_DELAYED") };
    }
    if (source === "comms") {
      const result = await this.ask("--json", "--comms", "-n", String(limit), ...extra, "--", term);
      if (result.results[0].error) throw new SearchError("failed");
      return { hits: result.results[0].hits, stale: Boolean(result.warnings?.length) };
    }
    if (source !== "docs" && source !== "diary") throw new SearchError("failed");

    let query = term;
    const documentOptions: string[] = [];
    if (source === "docs" && await this.supportsLanguage()) {
      if (since) documentOptions.push("--document-since", since);
      if (!intent) documentOptions.push("--document-media");
      if (original) documentOptions.push("--original");
    } else {
      if (since) query = `${intent ? "(" + term + ")" : term} date:${since}/`;
      if (source === "docs" && !intent) query += DOCUMENT_TYPES.map((type) => " mime:" + type).join("");
    }
    if (source === "docs") documentOptions.push(...this.documents.proofPrefixes());
    const flags = Object.hasOwn(INTENTS, intent) ? INTENTS[intent] : [];
    const result = await this.ask("--json", source === "docs" ? "--knowledge" : "--diary", ...flags, "-n", String(limit),
                                  "--context", "16", ...documentOptions, "--", query);
    const item = result.results[0];
    const reply: SearchReply = { ...this.documentReply(item, source === "docs" ? intent : undefined),
      stale: source === "docs" ? statusWarning(result, "knowledge", "UPDATE_DELAYED") : Boolean(result.warnings?.length) };
    if (source === "docs" && statusWarning(result, "knowledge", "METADATA_UNAVAILABLE")) reply.metadata_unavailable = true;
    if (source === "docs" && !original && !since) attachSuggestion(reply, item, result);
    return reply;
  }

  private async troubleshoot(term: string, limit: number, original: boolean) {
    const fields = await this.pool.run<boolean>({ op: "recoll_fields", term });
    const mode = original && await this.supportsLanguage() ? ["--original"] : [];
    const result = await this.ask("--json", "--src", fields ? "knowledge" : "knowledge,sessions", "--troubleshoot",
                                  "-n", String(limit), "--context", "16", ...mode, ...this.documents.proofPrefixes(), "--", term);
    const parts: Record<string, SearchReply | { error: string }> = {};
    for (const item of result.results) {
      const docs = item.source === "knowledge";
      parts[docs ? "docs" : "sessions"] = item.error ? {
        error: item.error_code === "PERMISSION_DENIED" ? "denied" : docs ? "failed" : "unreachable",
      } : docs ? this.documentReply(item, "troubleshoot") : sessionReply(item);
    }
    if (fields) parts.sessions = { error: "knowledge_query" };
    if (parts.sessions && "hits" in parts.sessions) parts.sessions.stale = statusWarning(result, "sessions", "UPDATE_DELAYED");
    if (parts.docs && "hits" in parts.docs) {
      parts.docs.stale = statusWarning(result, "knowledge", "UPDATE_DELAYED");
      if (statusWarning(result, "knowledge", "METADATA_UNAVAILABLE")) parts.docs.metadata_unavailable = true;
      if (!original && !fields && !Object.values(parts).some(({ error }) => error)) {
        const item = result.results.find((row) => row.source === "knowledge")!;
        attachSuggestion(parts.docs, item, result);
      }
    }
    return { parts };
  }

  private documentReply(item: Item, intent?: string): SearchReply {
    if (item.error) throw new SearchError(item.error_code === "PERMISSION_DENIED" ? "denied" : "failed");
    const hits = new Map<string, RecordData>();
    const evidence: string[] = [];
    for (const hit of item.hits) {
      const mapping = this.documents.mapping(hit.path);
      let description;
      if (mapping) {
        if (item.source !== "knowledge") continue;
        const [row, verified] = this.documents.indexedHit(mapping, hit.document_proof, hit.source_anchor);
        if (!verified) {
          if (row && !hits.has(row.path)) hits.set(row.path, { ...row, title: row.name, text: "", source_anchor: null });
          continue;
        }
        description = row;
      } else {
        const target = this.documents.locate(hit.path);
        description = target && this.documents.describe(target);
      }
      if (!description || hits.has(description.path)) continue;
      const row: RecordData = { ...description, ...selectFields(hit, HIT_FIELDS), title: hit.kbtitle || hit.title,
                                text: hit.snippets?.map((snippet) => snippet.text).join(" … ") ?? "" };
      if (item.source === "knowledge") {
        Object.assign(row, selectFields(hit, ["match_provenance", "enrichment"]));
        row.source_anchor ??= null;
      }
      if (hit.snippets?.some((snippet) => "provenance" in snippet)) {
        row.snippets = hit.snippets.map(({ text, provenance }) => ({ text, provenance: provenance ?? null }));
      }
      if (intent !== undefined) {
        const explanation = knowledgeExplanation(hit, intent);
        if (explanation) row.explanation = explanation;
      }
      hits.set(description.path, row);
      if (hit.language_expanded) {
        evidence.push(String(row.title),
          ...((row.snippets as Snippet[] | undefined) ?? []).filter(({ provenance }) => provenance === "indexed").map(({ text }) => text),
          ...(hit.match_provenance?.matches ?? []).filter(({ locations }) => locations.some((loc) =>
            loc !== "index_preview" && loc !== "path")).map(({ form }) => form));
      }
    }
    const reply: SearchReply = { hits: [...hits.values()] };
    if (item.fallback) reply.fallback = true;
    if (item.language) {
      const additions = (item.language.additions ?? []).map(({ term, alternatives }) => ({
        term, alternatives: alternatives.filter((form) => {
          const pattern = partPattern([form]);
          return pattern && evidence.some((candidate) => pattern.test(candidate));
        }),
      })).filter(({ alternatives }) => alternatives.length);
      reply.language = { ...item.language, additions };
    }
    if (item.scan_capped) reply.scan_capped = true;
    return reply;
  }

  async readDocument(path: string) {
    const mapping = this.documents.mapping(path);
    if (!mapping) return this.documents.read(path);
    if (!mapping.inner) throw new IndexedDocumentUnavailable();
    const target = mapping.repo.indexRoot + "/" + mapping.inner;
    const slash = target.lastIndexOf("/");
    const query = `filename:${JSON.stringify(target.slice(slash + 1))} dir:${JSON.stringify(target.slice(0, slash))}`;
    let result: Result;
    try {
      result = await this.ask("--json", "--knowledge", "--original", "-n", "60", ...this.documents.proofPrefixes(), "--", query);
    } catch (error) {
      if (error instanceof SearchError) throw new IndexedDocumentUnavailable();
      throw error;
    }
    for (const item of result.results) {
      if (item.source !== "knowledge") continue;
      for (const hit of item.hits ?? []) {
        if (hit.document_proof?.path !== target) continue;
        const [row] = this.documents.indexedHit(mapping, hit.document_proof);
        if (row?.reader) return this.documents.read(row.reader);
      }
    }
    throw new IndexedDocumentUnavailable();
  }

  private async statusResult(source: string): Promise<RecordData> {
    const result = (await this.ask("--json", "--" + source, "--status")).results.find((row) => row.source === source) ?? {};
    if ("search_status" in result && result.search_status === "denied" ||
        "error_code" in result && result.error_code === "PERMISSION_DENIED") {
      return { search_status: "denied", search_checked_at: (result as Item).search_checked_at ?? null };
    }
    return result;
  }

  async knowledgeStatus() {
    const result = await this.statusResult("knowledge");
    const repositories = (result.repositories as RecordData[] | undefined ?? []).map((row) => selectFields(row, REPO_FIELDS, true));
    return {
      ...searchStatus(result), ...selectFields(result, ["text_status", "metadata", "last_index_success"], true),
      repositories,
      ...(result.index_update ? { index_update: selectFields(result.index_update as RecordData, UPDATE_FIELDS, true) } : {}),
      ...(result.index_refresh ? { index_refresh: selectFields(result.index_refresh as RecordData, ["status", "at"], true) } : {}),
    };
  }

  async sessionsStatus() {
    const result = await this.statusResult("sessions");
    const machines = (result.machines as RecordData[] | undefined ?? []).map((row) => selectFields(row, ["id", ...UPDATE_FIELDS], true));
    return { ...searchStatus(result), machines };
  }

  async cli(argv: string[], sources: Source[] | null): Promise<CliReply> {
    if (argv[0] === "doc" && (argv[1] === "--help" || argv[1]?.startsWith(INDEXED))) {
      return this.cliDocument(argv.slice(1), sources);
    }
    const stop = argv.includes("--") ? argv.indexOf("--") : argv.length;
    const flags = argv.slice(0, stop);
    const receipts = flags.includes("--reader-receipts");
    if (receipts) {
      if (!flags.includes("--json")) return cliError("ask: --reader-receipts דורש --json\n");
      if (flags.some((arg) => arg === "--max-output" || arg.startsWith("--max-output="))) {
        return cliError("ask: --reader-receipts זמין בלי --max-output\n");
      }
      argv = [...flags.filter((arg) => arg !== "--reader-receipts"), ...this.documents.proofPrefixes(), ...argv.slice(stop)];
    }
    try {
      const reply = await this.pool.run<CliReply>({
        op: "cli", argv, env_overrides: { ASK_SOURCES: sources === null ? null : sources.join(",") }, inherit: false,
      }, this.cliSeconds * 1000);
      if (receipts && reply.code === 0) reply.stdout = this.readerReceipts(reply.stdout);
      return reply;
    } catch (error) {
      return error instanceof WorkerTimeout ? cliError(`ask: no reply within ${this.cliSeconds} seconds\n`, 124)
        : cliError("ask: request worker failed\n", 1);
    }
  }

  private readerReceipts(output: string): string {
    let result: Result;
    try {
      result = JSON.parse(output) as Result;
    } catch {
      return output;
    }
    if (!result || typeof result !== "object" || Array.isArray(result)) return output;
    for (const source of result.results ?? []) {
      if (source.source !== "knowledge") continue;
      for (const hit of source.hits.slice(0, 5)) {
        const mapping = this.documents.mapping(hit.path);
        if (mapping) {
          const [row, verified] = this.documents.indexedHit(mapping, hit.document_proof, hit.source_anchor);
          if (verified && row?.reader) hit.reader = row.reader;
        }
      }
    }
    return encodeJson(result) + "\n";
  }

  private cliDocument(args: string[], sources: Source[] | null): CliReply {
    const usage = "ask doc <reader> [--start N]\n";
    if (args.length === 1 && args[0] === "--help") return { stdout: usage, stderr: "", code: 0 };
    if (sources !== null && !sources.includes("knowledge")) return cliError("ask: המקור knowledge סגור ללקוח הזה\n");
    if (args.length !== 1 && (args.length !== 3 || args[1] !== "--start" || !/^[1-9][0-9]{0,6}$/.test(args[2]))) {
      return cliError(usage);
    }
    try {
      const doc = this.documents.readIndexed(args[0]);
      const start = args.length === 3 ? Number(args[2]) : Math.max(1, (doc.source_anchor?.start_line ?? 1) - 8);
      const lines = doc.text.split("\n");
      if (start > lines.length) return cliError("ask: שורת הפתיחה מחוץ למסמך\n");
      const stop = Math.min(start + 47, lines.length);
      let heading = `${doc.path} · ${doc.revision} · שורות ${start}–${stop}`;
      if (!doc.source_anchor) heading += " · אין עוגן מאומת במקור";
      const output = [heading, ...lines.slice(start - 1, stop).map((line, i) => `${start + i}: ${line.replace(/\r+$/, "")}`)];
      if (stop < lines.length) output.push(`המשך באמצעות --start ${stop + 1}`);
      return { stdout: output.join("\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "�") + "\n", stderr: "", code: 0 };
    } catch (error) {
      if (!(error instanceof IndexedDocumentUnavailable)) throw error;
      return cliError("ask: גרסת המקור אינה זמינה\n", 1);
    }
  }

  message(ref: string, around: number): Promise<Result> | null {
    if (!/^[\da-fA-F]{4,40}$/.test(ref)) return null;
    return this.ask("msg", ref, "--around", String(around), "--json");
  }
}
