/** Private files. Directories are 0700 and files 0600, and each file is replaced in one step. */
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Previous } from "./validate";
import type { ScanCache } from "./filter";
import type { Parent } from "./sessions";
import type { Coverage } from "./pages";

export type State = {
  version: 1;
  /** Everything before this moment was collected. Null before the first run. */
  cursor: number | null;
  /** Episodes that ended before this are outside the experiment. */
  floor: number;
  /** Fingerprint of each collected `ask` call, with the time it was seen. */
  seen: Record<string, number>;
  /** Sessions with an episode that was still open. They are read again even if nothing was added or the file moved. */
  deferred: string[];
  /** Runs whose selected cases have not been analysed yet. */
  pending: string[];
  proposals: (Previous & { run: string })[];
  /** What each session file was judged to be. The keys are hashes, so names of rejected projects are not kept. */
  scans: { key: string; files: ScanCache };
  /** Pairs of page versions that were compared. Missing in a state from before the page check. */
  pages?: Coverage;
  /** Used by older versions only. It stays empty, so that one of them can still read the file. */
  relatives: object;
  parents?: Record<string, { size: number; mtimeMs: number; parents: Parent[] }>;
};

export function directory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

export function write(path: string, content: string) {
  directory(dirname(path));
  const scratch = `${path}.${process.pid}.tmp`;
  const fd = openSync(scratch, "w", 0o600);
  try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(scratch, path);
}

export function load(root: string): State {
  const path = join(root, "state.json");
  if (!existsSync(path)) return { version: 1, cursor: null, floor: 0, seen: {}, deferred: [], pending: [], proposals: [], scans: { key: "", files: {} }, relatives: {} };
  const state = JSON.parse(readFileSync(path, "utf8")) as State; // A damaged file stops the run. Starting over would repeat cases.
  if (state.version !== 1) throw new Error("unknown state version");
  return state;
}

export const save = (root: string, state: State) => write(join(root, "state.json"), JSON.stringify(state));

/** Run directories are named by date, so age does not depend on file times that a copy would change. */
export function expire(root: string, days: number, now: number): number {
  const raw = join(root, "raw");
  if (!existsSync(raw)) return 0;
  let removed = 0;
  for (const name of readdirSync(raw)) {
    const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(name);
    if (m && now - Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) > days * 864e5) { rmSync(join(raw, name), { recursive: true }); removed++; }
  }
  return removed;
}
