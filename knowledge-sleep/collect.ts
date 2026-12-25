/** Finds the new episodes of accepted sessions. No model is involved. */
import { createHash } from "node:crypto";
import type { Config } from "./config";
import { extract, fingerprint, type Episode } from "./episodes";
import { Filter, projectOf, threadLinks, type Scan } from "./filter";
import { listSessions, readSession, relativesOf, type SessionFile } from "./sessions";
import type { State } from "./state";

export type Counts = { files: number; withSearch: number; accepted: number; rejected: Record<string, number>; rejectedByRelative: number; deferred: number; repeated: number; episodes: number };
export type Collected = { episodes: Episode[]; counts: Counts; next: State; /** Judges a session again, by what is known now. */ allowed: (session: string) => boolean };

export function collect(config: Config, state: State, boundary: number, firstDays: number): Collected {
  const from = state.cursor ?? boundary - firstDays * 864e5;
  const floor = state.cursor === null ? from : state.floor;
  const filter = new Filter(config);
  const files = listSessions(config.sessions);
  const byId = new Map<string, SessionFile[]>();
  for (const f of files) byId.set(f.id, [...(byId.get(f.id) ?? []), f]);

  // A changed rule must judge every session again.
  const key = createHash("sha256").update(JSON.stringify([config.projects, config.scratch, config.deny, config.routing, "rules-4"])).digest("hex");
  const cache = state.scans.key === key ? state.scans.files : {};
  const scans: Record<string, Scan> = {}, relatives: State["relatives"] = {};
  const scan = (f: SessionFile): Scan => {
    const id = fingerprint(f.path), old = cache[id];
    return scans[id] ??= old?.size === f.size && old.mtimeMs === f.mtimeMs ? old : filter.scan(f);
  };

  // Relations come from every file. A child that did not change tonight still belongs to its parent.
  const links = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    for (const [x, y] of [[a, b], [b, a]] as const) { let s = links.get(x); if (!s) links.set(x, s = new Set()); s.add(y); }
  };
  if (config.t3Database) for (const [a, b] of threadLinks(config.t3Database)) link(a, b);
  for (const f of files) {
    const id = fingerprint(f.path), old = state.relatives[id];
    relatives[id] = old?.size === f.size && old.mtimeMs === f.mtimeMs ? old : { size: f.size, mtimeMs: f.mtimeMs, ids: relativesOf(f) };
    for (const other of relatives[id]!.ids) link(f.id, other);
  }
  /** Follows every relation from one session. A relative that cannot be read is not known to be clean. */
  const familyIsClean = (start: string): boolean => {
    const seen = new Set([start]);
    for (const id of seen) {
      const own = byId.get(id);
      const near = [...links.get(id) ?? []];
      // A T3 thread that leads to no session file cannot be judged.
      if (id.startsWith("t3:") ? !near.some((n) => n.startsWith("provider:")) : id.startsWith("provider:") ? !near.some((n) => !/^(?:t3|provider):/.test(n)) : !own) return false;
      for (const f of own ?? []) {
        const s = scan(f);
        if (s.reasons.length) return false;
        for (const other of s.relatives) { link(id, other); seen.add(other); }
      }
      for (const other of near) seen.add(other);
    }
    return true;
  };

  const hasRelatives = (start: string): boolean => {
    const seen = new Set([start]);
    for (const id of seen) for (const other of links.get(id) ?? []) {
      if (other !== start && byId.has(other)) return true;
      seen.add(other);
    }
    return false;
  };

  const deferredBefore = new Set(state.deferred);
  const candidates = files.filter((f) => f.mtimeMs >= from - 60_000 || deferredBefore.has(f.id));
  const counts: Counts = { files: candidates.length, withSearch: 0, accepted: 0, rejected: {}, rejectedByRelative: 0, deferred: 0, repeated: 0, episodes: 0 };
  const seen = { ...state.seen }, deferred: string[] = [], episodes: Episode[] = [];
  for (const f of candidates) {
    const own = scan(f);
    if (!own.asks) continue;
    counts.withSearch++;
    if (own.reasons.length) { for (const r of own.reasons) counts.rejected[r] = (counts.rejected[r] ?? 0) + 1; continue; }
    if (!familyIsClean(f.id)) { counts.rejectedByRelative++; continue; }
    counts.accepted++;
    // A session without a listed directory was rejected above.
    const project = projectOf([...readSession(f, () => {}).cwds][0]!, config)!;
    const found = extract(f, project, config, boundary, hasRelatives(f.id));
    if (found.deferred) { deferred.push(f.id); counts.deferred++; }
    for (const e of found.episodes) {
      if (e.end < floor) continue;
      const ids = e.calls.map(fingerprint);
      if (ids.some((id) => id in seen)) { counts.repeated++; continue; }
      for (const id of ids) seen[id] = boundary;
      episodes.push(e);
    }
  }
  counts.episodes = episodes.length;
  const present = new Set(files.map((f) => fingerprint(f.path)));
  const kept = Object.fromEntries(Object.entries({ ...cache, ...scans }).filter(([id]) => present.has(id)));
  return { episodes, counts, next: { ...state, cursor: boundary, floor, seen, deferred, scans: { key, files: kept }, relatives }, allowed: familyIsClean };
}
