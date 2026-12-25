/** Which listed project a path belongs to. */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Config } from "./config";

export type Place = { project: string; path: string };
export const inside = (path: string, root: string) => path === root || path.startsWith(root + "/");

const attempt = <T>(f: () => T): T | null => { try { return f(); } catch { return null; } };
const text = (path: string) => readFileSync(path, "utf8").trim();

/** The shared Git directory of a linked worktree, when Git knows the worktree under this very path. */
function sharedGit(root: string): string | null {
  return attempt(() => {
    const own = resolve(root, /^gitdir: (.+)$/m.exec(text(`${root}/.git`))![1]!);
    if (realpathSync(text(`${own}/gitdir`)) !== realpathSync(`${root}/.git`)) return null;
    return realpathSync(resolve(own, text(`${own}/commondir`)));
  });
}

const listed = new WeakMap<Config, { repos: Map<string, string>; roots: Map<string, { project: string; root: string } | null> }>();
/** A worktree of a listed repository belongs to its project wherever it is. The name of the directory proves nothing. */
function worktree(path: string, config: Config): { project: string; root: string } | null {
  let known = listed.get(config);
  if (!known) {
    const repos = config.projects.flatMap((p) => p.paths.flatMap((root) => {
      const git = attempt(() => statSync(`${root}/.git`).isDirectory() ? realpathSync(`${root}/.git`) : null);
      return git ? [[git, p.name] as const] : [];
    }));
    listed.set(config, known = { repos: new Map(repos), roots: new Map() });
  }
  const visit = (dir: string): { project: string; root: string } | null => {
    if (dir === "/" || dir === ".") return null;
    if (known.roots.has(dir)) return known.roots.get(dir)!;
    const git = attempt(() => statSync(`${dir}/.git`));
    const project = git?.isFile() ? known.repos.get(sharedGit(dir) ?? "") : undefined;
    const found = project ? { project, root: dir } : git ? null : visit(dirname(dir));
    known.roots.set(dir, found);
    return found;
  };
  return visit(path);
}

export function projectOf(cwd: string, config: Config): string | null {
  return config.projects.find((p) => p.paths.some((root) => inside(cwd, root)))?.name ?? worktree(cwd, config)?.project ?? null;
}

/** Position of a file inside its project, with worktree directories removed. */
export function locate(path: string, config: Config): Place | null {
  for (const p of config.projects) for (const root of p.paths) {
    if (!path.startsWith(root + "/")) continue;
    let rel = path.slice(root.length + 1);
    if (root.includes("/worktrees/")) rel = rel.replace(/^[^/]+\/?/, "");
    rel = rel.replace(/^(?:.*\/)?\.worktrees\/[^/]+\//, "");
    if (rel) return { project: p.name, path: rel };
  }
  const tree = worktree(dirname(path), config);
  return tree ? { project: tree.project, path: path.slice(tree.root.length + 1) } : null;
}
