import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import type { SearchArgs } from "./args";
import { approvedPaths, KEYWORDS, rankedMatches, readEnrichmentJson, syncedRevisions } from "./enrichment";
import { groupCounts, hitIdentity, searchDiary, searchKnowledge, type KnowledgeHit, type KnowledgeResult } from "./knowledge-query";
import { documentProofRevisions, indexCycle, recollServiceStatus, refreshState, refreshStatus } from "./knowledge-status";
import { contentWords, expandLanguage, flexibleQuery, flexibleWords, languageWords, querySuggestion, recoveryWords, type Addition } from "./language";
import { RecollPool, RecollQueryError, RecollTimeout, RecollWorkerFailure, type RecollLease } from "./recoll-pool";
import { failure, type SourceResult } from "./render";
import { partRe } from "./text";

type Telemetry = Record<string, { reason: string; attempted: boolean; new_candidates: number; ranking_changed: boolean }>;
type Checkpoint = (result: KnowledgeResult) => void;

function searchStage(telemetry: Telemetry | null, stage: string, reason: string, before: KnowledgeHit[] = [],
  after: KnowledgeHit[] = [], attempted = false): void {
  if (!telemetry) return;
  const previous = before.map(hitIdentity);
  const current = after.map(hitIdentity);
  telemetry[stage] = { reason, attempted, new_candidates: new Set(current.filter((id) => !previous.includes(id))).size,
    ranking_changed: JSON.stringify(previous) !== JSON.stringify(current) };
}

function withTelemetry(result: KnowledgeResult, telemetry: Telemetry | null): KnowledgeResult {
  return telemetry ? { ...result, search_telemetry: structuredClone(telemetry) } : result;
}

function languagePartial(result: KnowledgeResult, code: string): KnowledgeResult {
  return { ...result, language: { status: "partial", error_code: code } };
}

function mergeCandidates(primary: KnowledgeHit[], additional: KnowledgeHit[], limit: number): KnowledgeHit[] {
  const merged: KnowledgeHit[] = [];
  const seen = new Set<string>();
  for (const hit of [...primary, ...additional]) {
    const identity = hitIdentity(hit);
    if (seen.has(identity)) continue;
    if (merged.length === limit) break;
    merged.push(hit);
    seen.add(identity);
    for (const path of hit.copies ?? []) seen.add(JSON.stringify([path, ""]));
  }
  return merged;
}
const excludedPaths = (hits: KnowledgeHit[]) => new Set(hits.flatMap((hit) => [hit.path, ...hit.copies ?? []]));

function promotePartial(hit: KnowledgeHit, candidate: KnowledgeHit): KnowledgeHit | null {
  const existing = hit.match_provenance?.matches ?? [];
  const witnessed = new Set(existing.map((match) => match.term.toLowerCase()));
  const enrichment = candidate.enrichment!;
  const matches = (enrichment.matches ?? []).map((entry) => ({ ...entry, terms: entry.terms.filter((term) => !witnessed.has(term)) }))
    .filter((entry) => entry.terms.length);
  if (!matches.length) return null;
  const keywords = matches.filter((entry) => KEYWORDS.has(entry.field)).map((entry) => entry.value);
  const additional = (candidate.match_provenance?.matches ?? []).filter((match) =>
    !existing.some((item) => JSON.stringify(item) === JSON.stringify(match)));
  const promoted: KnowledgeHit = { ...hit, document_proof: candidate.document_proof,
    match_provenance: { mode: "enrichment", matches: [...existing, ...additional] },
    enrichment: { ...enrichment, matches, matched_keywords: keywords } };
  if (!hit.source_anchor && candidate.source_anchor && JSON.stringify(matches) === JSON.stringify(enrichment.matches)) {
    promoted.source_anchor = candidate.source_anchor;
    promoted.snippets = candidate.snippets;
  }
  return promoted;
}

function mergeEnrichment(result: KnowledgeResult, candidates: Map<string, KnowledgeHit>, limit: number): KnowledgeResult {
  const complete: KnowledgeHit[] = [];
  const partial: KnowledgeHit[] = [];
  const existing = new Set<string>();
  const discoveries = new Map(candidates);
  for (const hit of result.hits) {
    const id = hitIdentity(hit);
    existing.add(id);
    for (const path of hit.copies ?? []) existing.add(JSON.stringify([path, ""]));
    const hint = candidates.get(id);
    if (hit.match_provenance?.mode === "partial") {
      const promoted = hint ? promotePartial(hit, hint) : null;
      if (promoted) {
        discoveries.set(id, promoted);
        existing.delete(id);
      } else partial.push(hit);
      continue;
    }
    complete.push(hint?.enrichment ? { document_proof: hint.document_proof, ...hit,
      enrichment: { description: hint.enrichment.description, keywords: hint.enrichment.keywords } } : hit);
  }
  const fresh = [...discoveries].flatMap(([id, hit]) => existing.has(id) ? [] : [hit]);
  const hits = mergeCandidates(complete, [...fresh, ...partial], limit);
  return { ...result, hits, groups: groupCounts(hits), shown: hits.length,
    truncated: result.truncated || complete.length + fresh.length + partial.length > limit,
    total: Math.max(result.total, hits.length) };
}

export class Knowledge {
  constructor(private readonly pool = new RecollPool()) {}

  close(): void {
    this.pool.close();
  }

  private async withEnrichment(db: RecollLease, args: SearchArgs, ctx: number, result: KnowledgeResult,
    input: string[], telemetry: Telemetry | null, knowledgeBase: string): Promise<KnowledgeResult> {
    const snapshot = process.env.ASK_ENRICHMENT_INDEX ?? "";
    const policy = process.env.ASK_ENRICHMENT_POLICY ?? "";
    const projects = process.env.ASK_ENRICHMENT_PROJECTS ?? "";
    const state = process.env.ASK_REFRESH_STATE ?? "";
    if (![snapshot, policy, projects, state].every(isAbsolute)) {
      searchStage(telemetry, "enrichment", "invalid_configuration");
      return result;
    }
    searchStage(telemetry, "enrichment", "unavailable", [], [], true);
    let candidates: Map<string, KnowledgeHit>;
    try {
      const [approved, policyHash] = readEnrichmentJson(policy);
      const [sidecar] = readEnrichmentJson(snapshot);
      const roots = [...approvedPaths(approved).keys()].map((repo) => join(projects, repo));
      const revisions = documentProofRevisions(db.confdir, knowledgeBase, roots);
      const indexed = new Map([...revisions].map(([root, revision]) => [basename(root), revision]));
      const synced = syncedRevisions(state);
      if (sidecar.policy_sha256 !== policyHash) {
        searchStage(telemetry, "enrichment", "policy_changed");
        return result;
      }
      if (![...indexed].some(([repo, revision]) => synced.get(repo) === revision)) {
        searchStage(telemetry, "enrichment", "generation_unavailable");
        return result;
      }
      const hints = rankedMatches(sidecar, approved, policyHash, indexed, synced, input);
      candidates = new Map();
      for (const hint of hints) {
        const path = join(projects, hint.repository, hint.path);
        if (/[\r\n\\"]/.test(path)) continue;
        const expression = `dir:"${dirname(path)}" filename:"${basename(path)}"`;
        const verified = await searchKnowledge(db, args.term ?? "", 1, ctx, args.stem,
          { ...args.knowledge_options, revisions }, { expression, include: new Set([path]),
            discovery: new Map([[path, { ...hint, words: input }]]) });
        const hit = verified.hits[0];
        const proof = hit?.document_proof;
        if (!hit?.enrichment || !proof || proof.path !== path || proof.repository !== hint.repository ||
            proof.revision !== hint.revision || proof.sha256 !== hint.sha256) continue;
        candidates.set(hitIdentity(hit), hit);
        if (candidates.size >= 6) break;
      }
      if (readEnrichmentJson(policy)[1] !== policyHash) {
        searchStage(telemetry, "enrichment", "policy_changed", [], [], true);
        return result;
      }
      const current = syncedRevisions(state);
      for (const [id, hit] of candidates) {
        const proof = hit.document_proof!;
        if (current.get(proof.repository) !== proof.revision) candidates.delete(id);
      }
    } catch (error) {
      if (error instanceof RecollTimeout || error instanceof RecollWorkerFailure) throw error;
      return result;
    }
    const merged = mergeEnrichment(result, candidates, args.limit);
    searchStage(telemetry, "enrichment", candidates.size ? "matched" : "no_match", result.hits, merged.hits, true);
    return merged;
  }

  private async flexibleSearch(db: RecollLease, args: SearchArgs, ctx: number, baseline: KnowledgeResult,
    input: string[], expression: string, additions: Addition[], telemetry: Telemetry | null,
    checkpoint: Checkpoint, revisions: Map<string, string>): Promise<KnowledgeResult> {
    const limit = args.limit;
    let hits = baseline.hits;
    const attempts: KnowledgeResult[] = [];
    const collect = async (value: string, mode: "expanded" | "partial") => {
      const remaining = limit - hits.length;
      const result = await searchKnowledge(db, args.term ?? "", mode === "partial" ? Math.min(5, remaining) : remaining, ctx,
        args.stem, { ...args.knowledge_options, revisions },
        { expression: value, additions, mode, words: input, excluded: excludedPaths(hits) });
      if (!result.error) attempts.push(result);
      return result;
    };
    if (additions.length && input.length <= 8) {
      const extra = await collect(expression, "expanded");
      if (extra.error) {
        searchStage(telemetry, "flexible", "search_error", [], [], true);
        return languagePartial(baseline, extra.error_code!);
      }
      hits = mergeCandidates(hits, extra.hits, limit);
    }
    const capped = baseline.scan_capped || attempts.some((attempt) => attempt.scan_capped);
    const enough = hits.length >= Math.min(3, limit) || input.length > 8 && hits.length > 0;
    const retry = capped || enough ? null : flexibleQuery(input, additions);
    const before = hits;
    if (retry) {
      if (telemetry) {
        searchStage(telemetry, "partial_retry", "timeout", [], [], true);
        checkpoint(withTelemetry(baseline, telemetry));
      }
      const extra = await collect(retry, "partial");
      if (extra.error) {
        searchStage(telemetry, "partial_retry", "search_error", [], [], true);
        searchStage(telemetry, "flexible", "search_error", [], [], true);
        return languagePartial(baseline, extra.error_code!);
      }
      hits = mergeCandidates(hits, extra.hits, limit);
    }
    const unchanged = capped ? "scan_capped" : enough ? "enough_hits" : "no_retry";
    const differs = (a: KnowledgeHit[], b: KnowledgeHit[]) => JSON.stringify(a) !== JSON.stringify(b);
    searchStage(telemetry, "partial_retry", retry ? differs(hits, before) ? "matched" : "no_match" : unchanged, before, hits, Boolean(retry));
    searchStage(telemetry, "flexible", differs(hits, baseline.hits) ? "matched" : attempts.length ? "no_match" : unchanged,
      baseline.hits, hits, Boolean(attempts.length));
    if (!attempts.length) return baseline;
    const visible = new Set(hits.filter((hit) => hit.match_provenance?.mode !== "literal").flatMap((hit) =>
      (hit.match_provenance?.matches ?? []).filter((match) => match.locations.some((loc) => loc !== "index_preview" && loc !== "path"))
        .map((match) => JSON.stringify([match.term, match.form]))));
    const shownForms = additions.map((row) => ({ term: row.term,
      alternatives: row.alternatives.filter((form) => visible.has(JSON.stringify([row.term, form]))) }));
    const result: KnowledgeResult = { ...baseline, hits, groups: groupCounts(hits), shown: hits.length,
      truncated: baseline.truncated || attempts.some((attempt) => attempt.truncated),
      total: Math.max(baseline.total, hits.length, ...attempts.map((attempt) => attempt.total)),
      language: { status: "expanded", flexible: true, additions: shownForms.filter((form) => form.alternatives.length),
        scanned: attempts.reduce((sum, attempt) => sum + (attempt.scanned ?? 0), 0),
        scan_capped: attempts.some((attempt) => attempt.scan_capped) } };
    if (args.intent === "howto") {
      if (hits.some((hit) => hit.group === "runbooks")) delete result.fallback;
      else if (hits.length) result.fallback = "guides_or_entities";
    }
    return result;
  }

  private async lexicalKnowledge(db: RecollLease, args: SearchArgs, ctx: number, telemetry: Telemetry | null,
    checkpoint: Checkpoint, revisions: Map<string, string>): Promise<KnowledgeResult> {
    const { stem, limit, knowledge_options: options } = args;
    const term = args.term ?? "";
    const enabled = process.env.ASK_FLEXIBLE_SEARCH === "1";
    const flex = enabled ? flexibleWords(term, stem, options) : [];
    const baseline = await searchKnowledge(db, term, limit, ctx, stem, { ...options, revisions }, { words: flex });
    searchStage(telemetry, "flexible", enabled ? "ineligible" : "disabled");
    const words = languageWords(term, stem, options);
    if (options.status || baseline.error) return baseline;
    if ((baseline.shown ?? 0) >= limit) {
      if (flex.length) searchStage(telemetry, "flexible", "limit_reached");
      return baseline;
    }
    if (!words.length && !flex.length) return baseline;
    if (flex.length) searchStage(telemetry, "flexible", "timeout", [], [], true);
    checkpoint(withTelemetry(baseline, telemetry));
    let extra: KnowledgeResult;
    let additions: Addition[];
    try {
      let expression: string;
      [expression, additions] = await expandLanguage(db, words.length ? words : contentWords(flex), Boolean(flex.length));
      if (flex.length) return await this.flexibleSearch(db, args, ctx, baseline, flex, expression, additions, telemetry, checkpoint, revisions);
      if (!additions.length) return baseline;
      extra = await searchKnowledge(db, term, limit - (baseline.shown ?? 0), ctx, stem, { ...options, revisions },
        { expression, additions, words, mode: "language", excluded: excludedPaths(baseline.hits) });
      if (extra.error) return languagePartial(baseline, extra.error_code!);
    } catch (error) {
      if (error instanceof RecollTimeout || error instanceof RecollWorkerFailure) throw error;
      if (flex.length) searchStage(telemetry, "flexible", "expansion_error");
      return languagePartial(baseline, "EXPANSION_FAILED");
    }
    const hits = [...baseline.hits, ...extra.hits.map((hit): KnowledgeHit => ({ ...hit as KnowledgeHit, language_expanded: true }))];
    const evidence = extra.hits.flatMap((hit) => [hit.title, hit.kbtitle,
      ...(hit.snippets ?? []).filter((snippet) => snippet.provenance === "indexed").map((snippet) => snippet.text)]);
    const visible = additions.map(({ term, alternatives }) => ({ term,
      alternatives: alternatives.filter((form) => evidence.some((text) => text && partRe([form])?.test(text))) }));
    return { ...baseline, hits, shown: hits.length, total: Math.max(baseline.total, extra.total),
      groups: groupCounts(hits), truncated: baseline.truncated || extra.truncated, language: {
        status: "expanded", additions: visible.filter((row) => row.alternatives.length),
        scanned: extra.scanned, scan_capped: extra.scan_capped,
      } };
  }

  async search(args: SearchArgs, ctx: number, signal?: AbortSignal): Promise<SourceResult> {
    return this.run("knowledge", args, ctx, signal);
  }

  async diary(args: SearchArgs, ctx: number, signal?: AbortSignal): Promise<SourceResult> {
    return this.run("diary", args, ctx, signal);
  }

  private async run(source: "knowledge" | "diary", args: SearchArgs, ctx: number, signal?: AbortSignal): Promise<SourceResult> {
    const confdir = join(process.env.HOME || homedir(), source === "knowledge" ? ".recoll" : ".recoll-diary");
    const state = source === "knowledge" ? refreshState() : null;
    let checkpoint: KnowledgeResult | undefined;
    let result: SourceResult;
    let selected = confdir;
    try {
      if (!statSync(confdir, { throwIfNoEntry: false })?.isDirectory()) {
        result = failure(source, "INDEX_UNAVAILABLE", "אינדקס Recoll חסר");
      } else {
        result = await this.pool.run(confdir, state !== null, async (db) => {
          selected = db.confdir;
          if (source === "diary") return searchDiary(db, args.status ? "askstatusprobe" : args.term ?? "", args.limit, ctx, args.stem);
          const telemetry = process.env.ASK_SEARCH_TELEMETRY === "1" ? {} : null;
          const options = args.knowledge_options;
          const prefixes = [...options.document_proof_prefix,
            ...(process.env.ASK_DOCUMENT_PROOF_PREFIXES ?? "").split(delimiter).filter(isAbsolute)];
          const revisions = state && prefixes.length && !args.status ? documentProofRevisions(db.confdir, confdir, prefixes) : new Map();
          const save = (baseline: KnowledgeResult) => { checkpoint = baseline; };
          let result: SourceResult;
          try {
            let found = await this.lexicalKnowledge(db, args, ctx, telemetry, save, revisions);
            if (!args.status) {
              const input = contentWords(recoveryWords(args.term ?? "", args.stem, options));
              if (!process.env.ASK_ENRICHMENT_INDEX) searchStage(telemetry, "enrichment", "disabled");
              else if (found.error) searchStage(telemetry, "enrichment", "search_error");
              else if (input.length < 1 || input.length > 12) searchStage(telemetry, "enrichment", "ineligible");
              else {
                searchStage(telemetry, "enrichment", "timeout", [], [], true);
                save(withTelemetry(found, telemetry));
                found = await this.withEnrichment(db, args, ctx, found, input, telemetry, confdir);
              }
            }
            result = withTelemetry(found, args.status ? null : telemetry);
          } catch (error) {
            if (!args.status || !(error instanceof RecollQueryError) || error.code === "PERMISSION_DENIED") throw error;
            result = failure(source, "INDEX_UNAVAILABLE", "שאילתת Recoll נכשלה");
          }
          if (args.status) {
            if (!("index_cycle" in result)) Object.assign(result, indexCycle(db.confdir));
            if (state) {
              const { repos, refresh } = refreshStatus(state, db.confdir,
                typeof result.last_index_success === "string" ? result.last_index_success : null);
              result.repositories = repos as unknown as SourceResult["repositories"];
              if (refresh) result.index_refresh = refresh;
            }
          } else {
            const suggestion = querySuggestion(args.term ?? "", args.stem, options, result, state, db.confdir);
            if (suggestion) result.query_suggestion = suggestion;
          }
          if (process.env.ASK_STUDY_VERIFY_INDEX === "1") {
            const receipt = readFileSync(join(db.confdir, "ask-index-status.json"));
            result.index_identity = { generation: basename(db.confdir), receipt_sha256: createHash("sha256").update(receipt).digest("hex") };
          }
          return result;
        }, signal);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof RecollTimeout) return checkpoint ? languagePartial(checkpoint, "EXPANSION_TIMEOUT")
        : failure(source, "TIMEOUT", "שאילתת Recoll חרגה ממגבלת הזמן");
      if (error instanceof RecollWorkerFailure) return failure(source, "WORKER_FAILED", "תהליך Recoll הופסק");
      if (error instanceof RecollQueryError && error.code === "PERMISSION_DENIED" ||
          (error as NodeJS.ErrnoException).code === "EACCES") {
        return failure(source, "PERMISSION_DENIED", "הגישה למקור נדחתה");
      }
      result = failure(source, "INDEX_UNAVAILABLE", "שאילתת Recoll נכשלה");
    }
    if (args.status) {
      const services = await recollServiceStatus(confdir);
      // A receipt belongs to the resolved generation. Only consult the local
      // service timestamp when no generation receipt supplied an index cycle.
      result.monitor = services.monitor;
      if (source === "knowledge" && !("index_cycle" in result)) {
        Object.assign(result, indexCycle(selected));
        if (state) {
          const { repos, refresh } = refreshStatus(state, selected,
            typeof result.last_index_success === "string" ? result.last_index_success : null);
          result.repositories = repos as unknown as SourceResult["repositories"];
          if (refresh) result.index_refresh = refresh;
        }
      }
      result.service_index_success = services.last_index_success;
    }
    return result;
  }
}

export function diaryLag(): number | null {
  const dir = join(process.env.HOME || homedir(), ".recoll-diary");
  try {
    const latest = Math.max(...readdirSync(dir).filter((name) => name.startsWith("xapiandb"))
      .map((name) => statSync(join(dir, name)).mtimeMs));
    const hours = (Date.now() - latest) / 3600000;
    return Number.isFinite(hours) && hours > 24 ? hours : null;
  } catch {
    return null;
  }
}
