import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { extname, join } from "node:path";
import { asRecord } from "./status";
import { validRevision } from "./knowledge-status";

const MAX_DOCUMENTS = 600;
const MAX_CANDIDATES = 12;
const MAX_SNAPSHOT_BYTES = 8_000_000;
const WORD = /[\p{L}\p{N}]+(?:[-_.][\p{L}\p{N}]+)*/gu;
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const DIGEST = /^[\da-f]{64}$/;
export const KEYWORDS = new Set(["keywords_he", "keywords_en"]);
const SEARCH_FIELDS = ["keywords_he", "keywords_en", "aliases", "symptoms", "questions", "entities", "intents"];
const GENERIC = new Set("guide documentation readme overview setup information help troubleshooting technical מדריך תיעוד עזרה מידע הגדרות הוראות כללי תקלה".split(" "));

export type EnrichmentMatch = { field: string; value: string; terms: string[] };
export type Hint = {
  repository: string; path: string; revision: string; sha256: string; description: string;
  matches: EnrichmentMatch[]; source_offsets: unknown; keywords: string[];
};

export function readEnrichmentJson(path: string): [Record<string, unknown>, string] {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(MAX_SNAPSHOT_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, null);
    if (length > MAX_SNAPSHOT_BYTES) throw new Error("JSON too large");
    const bytes = buffer.subarray(0, length);
    const value = JSON.parse(bytes.toString("utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
    return [value, createHash("sha256").update(bytes).digest("hex")];
  } finally {
    closeSync(fd);
  }
}

export function syncedRevisions(state: string): Map<string, string> {
  if (existsSync(join(state, "checkout.json"))) return new Map();
  const [receipt] = readEnrichmentJson(join(state, "repos.json"));
  const revisions = new Map<string, string>();
  if (receipt.schema !== 1) return revisions;
  for (const [repo, raw] of Object.entries(asRecord(receipt.repositories))) {
    const row = asRecord(raw);
    const revision = row.sync_status === "ok" ? validRevision(row.synced_revision) : null;
    if (revision) revisions.set(repo, revision);
  }
  return revisions;
}

export function approvedPaths(policy: Record<string, unknown>): Map<string, Set<string>> {
  if (policy.schema !== 1 || asRecord(policy.repositories) !== policy.repositories) throw new Error("Invalid enrichment policy");
  const approved = new Map<string, Set<string>>();
  let count = 0;
  for (const [repo, files] of Object.entries(asRecord(policy.repositories))) {
    if (!REPO.test(repo) || !Array.isArray(files)) throw new Error("Invalid repository allowlist");
    const paths = new Set<string>();
    for (const value of files) {
      if (typeof value !== "string" || value.split("/").some((part) => !part || part.startsWith(".")) ||
          /[\r\n\0\\"]/.test(value) || ![".md", ".txt", ".rst", ".adoc"].includes(extname(value).toLowerCase())) {
        throw new Error("Invalid document path");
      }
      paths.add(value);
    }
    count += paths.size;
    approved.set(repo, paths);
  }
  if (count > MAX_DOCUMENTS) throw new Error("Too many approved documents");
  return approved;
}

export function tokens(value: string): string[] {
  return (value.normalize("NFC").match(WORD) ?? []).map((word) => word.toLowerCase());
}

export function normalized(value: string): string {
  return tokens(value).join(" ");
}

export function rankedMatches(snapshot: Record<string, unknown>, policy: Record<string, unknown>, policyHash: string,
  indexed: Map<string, string>, synced: Map<string, string>, words: string[]): Hint[] {
  if (snapshot.schema !== 1 || snapshot.policy_sha256 !== policyHash) return [];
  const query = tokens(words.join(" ")).filter((word) => !GENERIC.has(word));
  if (!query.length) return [];
  const permitted = approvedPaths(policy);
  const documents = snapshot.documents;
  if (!Array.isArray(documents) || documents.length > MAX_DOCUMENTS) return [];
  const matches: { score: [number, number, number]; hint: Hint }[] = [];
  for (const raw of documents) {
    const row = asRecord(raw);
    const { repository, path, sha256 } = row;
    const revision = validRevision(row.revision);
    if (typeof repository !== "string" || typeof path !== "string" || !permitted.get(repository)?.has(path) ||
        !revision || indexed.get(repository) !== revision || synced.get(repository) !== revision ||
        typeof sha256 !== "string" || !DIGEST.test(sha256)) continue;
    const metadata = asRecord(row.metadata);
    if (typeof metadata.description !== "string" ||
        SEARCH_FIELDS.some((field) => !Array.isArray(metadata[field]) || (metadata[field] as unknown[]).length > 8)) continue;
    const evidence = new Map<string, EnrichmentMatch>();
    const covered = new Set<string>();
    const keywords = new Set<string>();
    for (const field of SEARCH_FIELDS) {
      for (const value of metadata[field] as unknown[]) {
        if (typeof value !== "string" || Array.from(value).length > 110) continue;
        const found = [...new Set(tokens(value).filter((word) => query.includes(word)))].sort();
        if (!found.length) continue;
        for (const term of found) {
          covered.add(term);
          if (KEYWORDS.has(field) || field === "aliases") keywords.add(term);
        }
        evidence.set(JSON.stringify([field, value]), { field, value, terms: found });
      }
    }
    if (!covered.size) continue;
    const explanations = [...evidence.values()];
    matches.push({ score: [covered.size, Number(explanations.some((item) => normalized(item.value) === query.join(" "))), keywords.size],
      hint: { repository, path, revision, sha256, description: metadata.description, matches: explanations,
        source_offsets: metadata.source_offsets, keywords: [...KEYWORDS].flatMap((field) =>
          (metadata[field] as unknown[]).filter((value): value is string => typeof value === "string" && Array.from(value).length <= 110)) } });
  }
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return matches.sort((a, b) => b.score[0] - a.score[0] || b.score[1] - a.score[1] || b.score[2] - a.score[2] ||
    compare(a.hint.repository, b.hint.repository) || compare(a.hint.path, b.hint.path)).slice(0, MAX_CANDIDATES).map(({ hint }) => hint);
}

export function complementaryMatches(hint: Hint, words: string[], sourceTerms: Set<string>): EnrichmentMatch[] {
  const missing = new Set(words.map((word) => word.toLowerCase()).filter((word) => !sourceTerms.has(word)));
  const matches = hint.matches.map((entry) => ({ ...entry, terms: entry.terms.filter((term) => missing.has(term)) }))
    .filter((entry) => entry.terms.length);
  if (!matches.length || new Set(matches.flatMap((entry) => entry.terms)).size !== missing.size) return [];
  return matches.filter((entry) => {
    if (!entry.terms.some((term) => missing.has(term))) return false;
    for (const term of entry.terms) missing.delete(term);
    return true;
  });
}
