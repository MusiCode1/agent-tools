/**
 * How sessions are related, and what that means for one of them. A session is judged by itself, with two exceptions:
 * where the task came from, and whose history it holds.
 */
import type { Scan, Threads } from "./filter";

export type Family = {
  /** Why no part of the session may be used, or null. */
  refused: (id: string) => "private_origin" | "denied_thread" | "inherited" | null;
  /** Whether another session could have passed something on to it. */
  related: (id: string) => boolean;
  /** Whether a related session, near or far, was rejected or cannot be read. */
  doubtful: (id: string) => boolean;
};

const isThread = (id: string) => id.startsWith("t3:");

export function family(files: Map<string, unknown[]>, scan: (id: string) => Scan[], declared: Iterable<{ child: string; parent: string; inherits: boolean }>, threads: Threads | null, listed: (dir: string) => boolean, denied: (title: string) => boolean): Family {
  const parents = new Map<string, Map<string, boolean>>(), near = new Map<string, Set<string>>();
  const link = (a: string, b: string) => { for (const [x, y] of [[a, b], [b, a]] as const) { let s = near.get(x); if (!s) near.set(x, s = new Set()); s.add(y); } };
  const add = (e: { child: string; parent: string; inherits: boolean }) => {
    let m = parents.get(e.child); if (!m) parents.set(e.child, m = new Map());
    m.set(e.parent, e.inherits || m.get(e.parent) === true); link(e.child, e.parent);
  };
  const threadOf = new Map<string, string[]>();
  for (const e of declared) add(e);
  for (const e of threads?.parents ?? []) add(e);
  for (const [a, b] of threads?.links ?? []) link(a, b);
  for (const [thread, sessions] of threads?.sessions ?? []) for (const s of sessions) { link(`t3:${thread}`, s); threadOf.set(s, [...threadOf.get(s) ?? [], `t3:${thread}`]); }
  const sessionsOf = (thread: string) => threads?.sessions.get(thread.slice(3)) ?? [];

  /** A full scan can find a parent that the first look at the file did not. */
  const judge = (id: string): Scan[] => {
    const scans = scan(id);
    for (const s of scans) for (const p of s.parents) if (!parents.get(id)?.has(p.id) || p.inherits && !parents.get(id)!.get(p.id)) add({ child: id, parent: p.id, inherits: p.inherits });
    return scans;
  };
  /** Everything above a session: the parents of the session and of its thread, and so on. */
  const above = (start: string, inherited: boolean): Set<string> => {
    const seen = new Set<string>();
    const visit = (id: string) => {
      if (!isThread(id)) judge(id);
      for (const at of isThread(id) ? [id, ...sessionsOf(id)] : [id, ...threadOf.get(id) ?? []]) for (const [parent, inherits] of parents.get(at) ?? []) {
        if (inherited && !inherits || seen.has(parent) || parent === start) continue;
        seen.add(parent); visit(parent);
      }
    };
    visit(start);
    return seen;
  };
  const startedWell = (id: string): boolean => {
    if (isThread(id)) {
      const root = threads?.root.get(id), sessions = sessionsOf(id);
      return root !== undefined && listed(root) && sessions.every((s) => !files.has(s) || startedWell(s));
    }
    // A session of a client that is not read here still has a thread with a project.
    return files.has(id) ? judge(id).every((s) => s.parent) : (threadOf.get(id) ?? []).some((t) => { const root = threads!.root.get(t); return root !== undefined && listed(root); });
  };
  const clean = (id: string): boolean => isThread(id) ? sessionsOf(id).length > 0 && sessionsOf(id).every(clean) : files.has(id) && judge(id).every((s) => !s.until);

  /** Relations go in every direction here, so all members of one family share the answer. */
  const doubts = new Map<string, boolean>();
  const doubtful = (start: string): boolean => {
    if (doubts.has(start)) return doubts.get(start)!;
    const seen = new Set([start]);
    let doubt = false;
    for (const id of seen) {
      if (!isThread(id)) judge(id);
      if (!clean(id)) doubt = true;
      for (const other of near.get(id) ?? []) seen.add(other);
    }
    for (const id of seen) doubts.set(id, doubt);
    return doubt;
  };
  /** The title of a thread says what the work is about, also when no command does. */
  const about = (id: string): boolean => (isThread(id) ? [id] : threadOf.get(id) ?? []).some((t) => denied(threads!.title.get(t) ?? ""));
  return {
    refused: (id) => ![...above(id, false)].every(startedWell) ? "private_origin" : [id, ...above(id, false)].some(about) ? "denied_thread" : ![...above(id, true)].every(clean) ? "inherited" : null,
    related: (start) => {
      judge(start);
      const seen = new Set([start]);
      for (const id of seen) for (const other of near.get(id) ?? []) { if (other !== start && !(threadOf.get(start) ?? []).includes(other)) return true; seen.add(other); }
      return false;
    },
    doubtful,
  };
}
