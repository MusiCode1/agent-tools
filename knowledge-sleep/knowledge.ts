/** Read-only access to the knowledge repository, always at one recorded commit. */
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config";

export function run(argv: string[], options: { input?: string | Buffer; timeout?: number; cwd?: string; env?: Record<string, string> } = {}) {
  const p = Bun.spawnSync(argv, {
    stdin: options.input === undefined ? "ignore" : Buffer.from(options.input as string), stdout: "pipe", stderr: "pipe",
    timeout: options.timeout ?? 60_000, cwd: options.cwd, env: options.env,
  });
  return { ok: p.exitCode === 0, stdout: p.stdout, stderr: p.stderr.toString() };
}

export class Knowledge {
  readonly revision: string;
  readonly fetched: boolean;
  constructor(private config: Config["knowledge"], fetch = true) {
    const slash = config.ref.indexOf("/");
    this.fetched = fetch && this.git(["fetch", "--quiet", config.ref.slice(0, slash), config.ref.slice(slash + 1)]).ok;
    const head = this.git(["rev-parse", "--verify", config.ref + "^{commit}"]);
    if (!head.ok) throw new Error("knowledge revision not found");
    this.revision = head.stdout.toString().trim();
  }
  private git(args: string[], input?: string) {
    return run(["git", "-C", this.config.repo, "-c", "core.quotePath=false", ...args], { input });
  }
  /** Text of these paths may be shown to the model. */
  allowed(path: string): boolean {
    return path.endsWith(".md") && !path.split("/").includes("..") && this.config.include.some((p) => path.startsWith(p)) && !this.config.exclude.some((p) => path.startsWith(p));
  }
  /** Whether the subject of a commit that changed this path may be shown. Outside the directories that are followed there is code and configuration. */
  describable(path: string): boolean {
    return this.allowed(path) || ![...this.config.commits.map((c) => c + "/"), ...this.config.exclude].some((p) => path.startsWith(p));
  }
  private tree?: Set<string>;
  has(path: string): boolean {
    this.tree ??= new Set(this.git(["ls-tree", "-r", "--name-only", this.revision]).stdout.toString().split("\n"));
    return this.tree.has(path);
  }
  type(path: string): "blob" | "tree" | null {
    const r = this.git(["cat-file", "-t", `${this.revision}:${path}`]);
    return r.ok ? r.stdout.toString().trim() as "blob" | "tree" : null;
  }
  read(path: string): string | null {
    if (!this.allowed(path)) return null;
    const r = this.git(["show", `${this.revision}:${path}`]);
    if (!r.ok || r.stdout.length > 2_000_000 || r.stdout.includes(0)) return null;
    return r.stdout.toString("utf8");
  }
  /** All pages that may be shown, read in one call. */
  pages(): { path: string; blob: string; body: string }[] {
    const list = this.git(["ls-tree", "-r", this.revision]).stdout.toString().split("\n").flatMap((line) => {
      const m = /^100\d+ blob (\w+)\t(.+)$/.exec(line);
      return m && this.allowed(m[2]!) ? [{ blob: m[1]!, path: m[2]! }] : [];
    });
    const out = this.git(["cat-file", "--batch"], list.map((p) => p.blob).join("\n") + "\n").stdout;
    const pages = [];
    let at = 0;
    for (const p of list) {
      const end = out.indexOf(10, at), [hash, , size] = out.subarray(at, end).toString().split(" ");
      if (hash !== p.blob) throw new Error("git cat-file failed");
      const body = out.subarray(end + 1, end + 1 + Number(size));
      at = end + 2 + Number(size);
      if (!body.includes(0)) pages.push({ ...p, body: body.toString("utf8") });
    }
    return pages;
  }
  commits(since: number, until: number): { hash: string; subject: string; paths: string[] }[] {
    const r = this.git(["log", `--since=${new Date(since).toISOString()}`, `--until=${new Date(until).toISOString()}`, "--no-merges",
      "--format=%x01%h%x02%s", "--name-only", "--full-diff", this.revision, "--", ...this.config.commits]);
    if (!r.ok) throw new Error("git log failed");
    return r.stdout.toString().split("\x01").filter(Boolean).map((block) => {
      const [first = "", ...paths] = block.trim().split("\n").filter(Boolean);
      const [hash = "", subject = ""] = first.split("\x02");
      return { hash, subject, paths };
    });
  }
  /** Pages without a recognised check date, by the repository's own rule. `null` when it could not be measured. */
  undated(scratch: string): string[] | null {
    const root = mkdtempSync(join(scratch, "pages-"));
    try {
      const archive = this.git(["archive", this.revision, "wiki", "agents/infra/scripts", "agents/infra/config/knowledge-layout.json"]);
      if (!archive.ok || !run(["tar", "-xf", "-", "-C", root], { input: archive.stdout }).ok) return null;
      const r = run(["python3", "-B", join(root, "agents/infra/scripts/knowledge_tools.py"), "entity-pages", "--root", root]);
      if (!r.ok) return null;
      return [...r.stdout.toString().matchAll(/^במבט אחד בלי תאריך בדיקה: (.+)$/gm)].map((m) => m[1]!);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
}
