/**
 * Stops private values from entering the public history of this folder.
 *   staged            the files of the next commit
 *   push < refs       every commit that is about to be pushed: its files, their names and its message
 *   tree              the files as they are now
 * Only commits that touch this folder are checked. Without the private settings there is nothing to compare with, so those are refused.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CONFIG } from "../config";
import { type Finding, finder, privateTerms } from "./core";

const FOLDER = "work-hours", ROOT = resolve(import.meta.dir, "../..");
const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
const names = (out: string) => out.split("\0").filter(Boolean);

function search() {
  if (!existsSync(CONFIG)) throw new Error(`The private settings are missing (${CONFIG}), so changes in ${FOLDER}/ cannot be checked`);
  const registry = process.env.DOC_AIRLOCK_REGISTRY ?? join(homedir(), "Projects/agents-config/agents/infra/doc-airlock-vault/registry.jsonl");
  const lines = existsSync(registry) ? readFileSync(registry, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)) : [];
  return finder(privateTerms(JSON.parse(readFileSync(CONFIG, "utf8")), JSON.parse(readFileSync(join(import.meta.dir, "../config.example.json"), "utf8")), lines));
}

function check(mode: string | undefined): Finding[] {
  if (mode === "tree") {
    const files = names(git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", FOLDER));
    if (!files.length) throw new Error(`No files found in ${FOLDER}/`);
    const find = search();
    return files.filter((f) => existsSync(join(ROOT, f))).flatMap((f) => find(f, readFileSync(join(ROOT, f), "utf8")));
  }
  if (mode === "staged") {
    const files = names(git("diff", "--cached", "--name-only", "--diff-filter=d", "--no-renames", "-z", "--", FOLDER));
    if (!files.length) return [];
    const find = search();
    return files.flatMap((f) => find(f, git("show", `:${f}`)));
  }
  if (mode !== "push") throw new Error("Use: staged, push or tree");
  const refs = readFileSync(0, "utf8").split("\n").filter(Boolean).map((l) => l.split(" "));
  const heads = refs.map((r) => r[1]!).filter((sha) => !/^0+$/.test(sha));
  if (!heads.length) return [];
  const commits = git("rev-list", ...heads, "--not", "--remotes=origin", "--", FOLDER).split("\n").filter(Boolean);
  if (!commits.length) return [];
  const find = search();
  return commits.flatMap((c) => [
    ...find(`${c.slice(0, 8)} message`, git("log", "-1", "--format=%B", c)),
    ...names(git("diff-tree", "-r", "-m", "--root", "--no-commit-id", "--name-only", "--diff-filter=d", "--no-renames", "-z", c, "--", FOLDER))
      .flatMap((f) => find(f, git("show", `${c}:${f}`)).map((x) => ({ ...x, path: `${c.slice(0, 8)} ${x.path}` }))),
  ]);
}

try {
  const found = check(process.argv[2]);
  for (const f of found) console.error(`${f.path}:${f.line} holds a private value (${f.kind})`);
  if (found.length) { console.error(`${FOLDER}: ${found.length} private values. This repository is public.`); process.exitCode = 1; }
} catch (e) { console.error(`${FOLDER} private check: ${(e as Error).message}`); process.exitCode = 1; }
