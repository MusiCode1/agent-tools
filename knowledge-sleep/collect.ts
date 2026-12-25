/** Finds the new episodes of accepted sessions. No model is involved. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Config } from "./config";
import { extract, fingerprint, type Episode } from "./episodes";
import { family } from "./family";
import { Filter, readThreads, type Scan } from "./filter";
import { projectOf } from "./places";
import { listSessions, parentsOf, readSession, type SessionFile } from "./sessions";
import type { State } from "./state";
import { clean } from "./clean";

/** Why an episode could be used: its whole family is clean, only it is, or only its part before the first rejected event. */
export type Way = "clean" | "related" | "before" | "related_before";
export type Counts = {
  files: number; withSearch: number;
  /** Sessions that may be used whole, and those that may be used up to a point. */
  accepted: number; partly: number;
  rejected: Record<string, number>; rejectedByOrigin: Record<string, number>; rejectedTerms: number;
  deferred: number; repeated: number; episodes: number; searches: Partial<Record<Way, number>>;
};
export type Collected = { episodes: Episode[]; counts: Counts; next: State; /** Judges a collected episode again, by what is known now. */ allowed: (episode: Pick<Episode, "session" | "last" | "queries">) => boolean };

export function collect(config: Config, state: State, boundary: number, firstDays: number): Collected {
  const from = state.cursor ?? boundary - firstDays * 864e5;
  const floor = state.cursor === null ? from : state.floor;
  const filter = new Filter(config);
  const files = listSessions(config.sessions);
  const byId = new Map<string, SessionFile[]>();
  for (const f of files) byId.set(f.id, [...(byId.get(f.id) ?? []), f]);

  // A changed rule must judge every session again.
  const key = createHash("sha256").update(JSON.stringify([config.projects, config.parents, config.scratch, config.deny, config.routing, readFileSync(config.routing.config, "utf8"), "rules-6"])).digest("hex");
  const cache = state.scans.key === key ? state.scans.files : {};
  const scans: Record<string, Scan> = {}, parents: NonNullable<State["parents"]> = {};
  const same = (f: SessionFile, old?: { size: number; mtimeMs: number }) => old?.size === f.size && old.mtimeMs === f.mtimeMs;
  const scan = (f: SessionFile): Scan => {
    const id = fingerprint(f.path), old = cache[id];
    if (scans[id]) return scans[id]!;
    if (same(f, old)) return scans[id] = old!;
    const found = filter.scan(f);
    // A file only grows. If the rejected event is gone, the limit stays where it was.
    if (old?.until && !(found.until && found.until.n <= old.until.n)) { found.until = old.until; found.reasons = old.reasons; }
    return scans[id] = found;
  };
  // Relations come from every file. A child that did not change tonight still belongs to its parent.
  const declared = files.flatMap((f) => {
    const id = fingerprint(f.path), old = state.parents?.[id];
    parents[id] = same(f, old) ? old! : { size: f.size, mtimeMs: f.mtimeMs, parents: parentsOf(f) };
    return parents[id]!.parents.map((p) => ({ child: f.id, parent: p.id, inherits: p.inherits }));
  });
  const kin = family(byId, (id) => (byId.get(id) ?? []).map(scan), declared, config.t3Database ? readThreads(config.t3Database) : null, (dir) => filter.opener(dir), (title) => filter.denied(title, true).length > 0);

  const deny = config.deny.map((d) => new RegExp(d.pattern, "iu"));
  const passes = (text: string) => { try { return !deny.some((re) => re.test(text)) && clean(text) === text; } catch { return false; } };
  /** A search term can repeat what a related session read. In a doubtful family it must need no correction at all. */
  const termsPass = (e: Pick<Episode, "session" | "queries">) => !kin.doubtful(e.session) || e.queries.every((q) => [q.term, ...q.flags].every(passes));

  /** By time, for another file of the same session and for a case of an earlier night. */
  const endsBefore = (e: Pick<Episode, "last">, s: Scan) => !s.until || e.last < s.until.t;

  const deferredBefore = new Set(state.deferred);
  const candidates = files.filter((f) => f.mtimeMs >= from - 60_000 || deferredBefore.has(f.id));
  const counts: Counts = { files: candidates.length, withSearch: 0, accepted: 0, partly: 0, rejected: {}, rejectedByOrigin: {}, rejectedTerms: 0, deferred: 0, repeated: 0, episodes: 0, searches: {} };
  const seen = { ...state.seen }, deferred: string[] = [], episodes: Episode[] = [];
  for (const f of candidates) {
    const own = scan(f);
    if (!own.asks) continue;
    counts.withSearch++;
    const refused = kin.refused(f.id);
    if (refused) { counts.rejectedByOrigin[refused] = (counts.rejectedByOrigin[refused] ?? 0) + 1; continue; }
    const related = kin.related(f.id);
    const project = own.origin ? projectOf([...readSession(f, () => {}).cwds][0]!, config) : null;
    const found = project && own.until?.n !== 0 ? extract(f, project, config, { boundary, until: own.until?.n }) : { episodes: [], deferred: false };
    if (own.until && !found.episodes.length) { for (const r of own.reasons) counts.rejected[r] = (counts.rejected[r] ?? 0) + 1; continue; }
    if (own.until) counts.partly++; else counts.accepted++;
    if (found.deferred) { deferred.push(f.id); counts.deferred++; }
    const way: Way = related && kin.doubtful(f.id) ? own.until ? "related_before" : "related" : own.until ? "before" : "clean";
    for (const e of found.episodes) {
      if (e.end < floor || !byId.get(f.id)!.every((other) => other === f || endsBefore(e, scan(other)))) continue;
      const ids = e.calls.map(fingerprint);
      if (ids.some((id) => id in seen)) { counts.repeated++; continue; }
      if (!termsPass(e)) { counts.rejectedTerms++; continue; }
      for (const id of ids) seen[id] = boundary;
      counts.searches[way] = (counts.searches[way] ?? 0) + e.queries.length;
      episodes.push(e);
    }
  }
  counts.episodes = episodes.length;
  const present = new Set(files.map((f) => fingerprint(f.path)));
  const kept = Object.fromEntries(Object.entries({ ...cache, ...scans }).filter(([id]) => present.has(id)));
  const allowed: Collected["allowed"] = (e) => {
    const own = byId.get(e.session);
    // An event that says nothing about the subject does not reach back. A session that is gone cannot be judged.
    return own !== undefined && !kin.refused(e.session) && own.every((f) => { const s = scan(f); return s.origin && endsBefore(e, s); }) && termsPass(e);
  };
  return { episodes, counts, next: { ...state, cursor: boundary, floor, seen, deferred, scans: { key, files: kept }, relatives: {}, parents }, allowed };
}
