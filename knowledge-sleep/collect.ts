/** Finds the new episodes of accepted sessions. No model is involved. */
import { createHash } from "node:crypto";
import type { Config } from "./config";
import { extract, fingerprint, type Episode } from "./episodes";
import { family, Filter, projectOf, threadLinks, type Scan } from "./filter";
import { listSessions, readSession, type SessionFile } from "./sessions";
import type { State } from "./state";

export type Counts = { files: number; withSearch: number; accepted: number; rejected: Record<string, number>; rejectedByRelative: number; deferred: number; repeated: number; episodes: number };

export function collect(config: Config, state: State, boundary: number, firstDays: number): { episodes: Episode[]; counts: Counts; next: State } {
  const from = state.cursor ?? boundary - firstDays * 864e5;
  const floor = state.cursor === null ? from : state.floor;
  const filter = new Filter(config);
  const files = listSessions(config.sessions);
  const byId = new Map<string, SessionFile[]>();
  for (const f of files) byId.set(f.id, [...(byId.get(f.id) ?? []), f]);

  // A changed rule must judge every session again.
  const key = createHash("sha256").update(JSON.stringify([config.projects, config.scratch, config.deny, config.routing, "rules-1"])).digest("hex");
  const cache = state.scans.key === key ? state.scans.files : {};
  const scans: Record<string, Scan> = {};
  const scan = (f: SessionFile): Scan => scans[f.path] ??= cache[f.path]?.size === f.size && cache[f.path]?.mtimeMs === f.mtimeMs ? cache[f.path]! : filter.scan(f);

  const deferredBefore = new Set(state.deferred);
  const candidates = files.filter((f) => f.mtimeMs >= from - 60_000 || deferredBefore.has(f.id));
  const links = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    for (const [x, y] of [[a, b], [b, a]] as const) { let s = links.get(x); if (!s) links.set(x, s = new Set()); s.add(y); }
  };
  if (config.t3Database) for (const [a, b] of threadLinks(config.t3Database)) link(a, b);
  for (const f of candidates) for (const other of scan(f).relatives) link(f.id, other);

  const counts: Counts = { files: candidates.length, withSearch: 0, accepted: 0, rejected: {}, rejectedByRelative: 0, deferred: 0, repeated: 0, episodes: 0 };
  const seen = { ...state.seen }, deferred: string[] = [], episodes: Episode[] = [];
  for (const f of candidates) {
    const own = scan(f);
    if (!own.asks) continue;
    counts.withSearch++;
    if (own.reasons.length) { for (const r of own.reasons) counts.rejected[r] = (counts.rejected[r] ?? 0) + 1; continue; }
    const relatives = family(f.id, links).filter((id) => id !== f.id);
    // Relations found in a relative's own file lead to more relatives, so follow them until nothing is added.
    for (let i = 0; i < relatives.length; i++) for (const r of byId.get(relatives[i]!) ?? []) for (const next of scan(r).relatives) {
      if (next !== f.id && !relatives.includes(next)) relatives.push(next);
    }
    if ([f.id, ...relatives].some((id) => (byId.get(id) ?? []).some((r) => scan(r).reasons.length))) { counts.rejectedByRelative++; continue; }
    counts.accepted++;
    const cwd = readFirstDirectory(f);
    const project = cwd && projectOf(cwd, config);
    if (!project) { counts.rejected.no_directory = (counts.rejected.no_directory ?? 0) + 1; continue; }
    const found = extract(f, project, config, boundary);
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
  const present = new Set(files.map((f) => f.path));
  const kept = Object.fromEntries(Object.entries({ ...cache, ...scans }).filter(([path]) => present.has(path)));
  return { episodes, counts, next: { ...state, cursor: boundary, floor, seen, deferred, scans: { key, files: kept } } };
}

function readFirstDirectory(f: SessionFile): string | undefined {
  return [...readSession(f, () => {}).cwds][0];
}
