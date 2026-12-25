/** Instance settings. Paths, projects and private markers belong to the instance, not to this repository. */
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";

export type Config = {
  /** `ask` prints paths relative to this directory. The user's own, unless a test sets another. */
  home: string;
  /** Where private output is kept. Outside Git and outside every search index. */
  stateDir: string;
  sessions: { claude: string; codex: string[] };
  /** T3 Code state database, for parent and child threads. `null` when the machine has none. */
  t3Database: string | null;
  /** The session exporter's routing. Only its technical repository is accepted. */
  routing: { config: string; repo: string };
  /** Allow list. A session is read only when its working directory is inside one of these. */
  projects: { name: string; paths: string[] }[];
  /** General directories without a subject of their own. Their sessions are not used, but one of them may have opened a session that is. */
  parents?: string[];
  /** Working directories that are fine to visit during a session, such as scratch directories. */
  scratch: string[];
  /**
   * Regular expressions. A match in a working directory, a tool input, a tool name or the user's words rejects the session.
   * `words`: ordinary words, looked for only in search terms, thread titles and what the user said, not in code or documents.
   * `keepBefore`: a match says nothing about the subject of the work, so what ended before it may still be used.
   */
  deny: { name: string; pattern: string; words?: boolean; keepBefore?: boolean }[];
  knowledge: {
    repo: string; ref: string;
    /** Path prefixes whose text may be shown to the model, and exceptions to them. */
    include: string[]; exclude: string[];
    /** Directories whose commits are reported. */
    commits: string[];
  };
  claude: { bin: string; account: string; model: string; effort: string; minFreePercent: number; timeoutSeconds: number };
  limits: { cases: number; proposals: number; inputChars: number; rawDays: number };
  /** The check of the pages themselves, with its own budget. Without it the check is off. */
  pages?: { proposals: number; inputChars: number; pageChars: number; timeoutSeconds: number; changedDays: number };
};

const expand = (p: string) => p.replace(/^~(?=\/|$)/, process.env.HOME ?? homedir());

export function loadConfig(path: string): Config {
  const c = JSON.parse(readFileSync(path, "utf8")) as Config;
  for (const key of ["stateDir", "sessions", "routing", "projects", "scratch", "deny", "knowledge", "claude", "limits"] as const) {
    if (c[key] === undefined) throw new Error(`config: missing ${key}`);
  }
  if (c.t3Database === undefined) throw new Error("config: missing t3Database");
  if (c.pages) for (const key of ["proposals", "inputChars", "pageChars", "timeoutSeconds", "changedDays"] as const) {
    if (!(c.pages[key] > 0)) throw new Error(`config: missing pages.${key}`);
  }
  c.home ??= expand("~");
  c.stateDir = expand(c.stateDir);
  c.sessions = { claude: expand(c.sessions.claude), codex: c.sessions.codex.map(expand) };
  c.t3Database &&= expand(c.t3Database);
  c.routing.config = expand(c.routing.config);
  const home = expand("~");
  c.projects = c.projects.map((p) => ({ name: p.name, paths: p.paths.map(expand) }));
  for (const p of c.projects) for (const path of p.paths) {
    if (path === "/" || home === path || home.startsWith(path + "/")) throw new Error(`config: ${path} is not a project`);
  }
  c.scratch = c.scratch.map(expand); c.parents = (c.parents ?? []).map(expand);
  c.knowledge.repo = expand(c.knowledge.repo);
  c.claude.bin = expand(c.claude.bin);
  c.deny.forEach((d) => new RegExp(d.pattern));
  return c;
}

type Route = { match?: string; match_source?: string; repo: string | null };
const glob = (g: string) => new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");

/** Same decision as `routeOf` in agent-sessions-export/export.ts, for a known working directory. */
export function routeTo(path: string): (cwd: string) => string | null {
  const cfg = JSON.parse(readFileSync(path, "utf8")) as { default: string; routes?: Route[]; resolve_symlinks?: boolean };
  return (cwd) => {
    if (cfg.resolve_symlinks) try { cwd = realpathSync(cwd); } catch { /* The directory may be gone. */ }
    for (const r of cfg.routes ?? []) if (r.match && (glob(r.match).test(cwd) || glob(r.match + "/*").test(cwd))) return r.repo;
    return cfg.default;
  };
}
