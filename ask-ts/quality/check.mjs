import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { files } from "./files.mjs";
import { graph } from "./graph.mjs";
import { guarded, isSource, difference } from "./policy.mjs";
import { scan, lint, types } from "./scan.mjs";
import { contracts, checkMutations, branchCoverage } from "./contracts.mjs";

const mode = process.argv[2] ?? "--check";
if (!["--staged","--check","--ci","--review"].includes(mode)) throw Error("Unknown check " + mode);
const git = (...args) => execFileSync("git", args, {cwd:"..", encoding:"utf8"}).trimEnd();
const scope = ["ask-ts", ".github/workflows/ask-ts-release.yml"];
const sha = () => git("rev-parse","HEAD");
function clean() {
  if (git("status","--porcelain","--untracked-files=all","--",...scope)) {
    throw Error("Review needs a clean ASK snapshot, including the quality workflow");
  }
  return sha();
}
const report = ".quality-output/review.json";
const audit = mode === "--review" || mode === "--ci";
if (audit) rmSync(report, {force:true});
const commit = audit ? clean() : null;
const base = process.env.ASK_BASE;
const changes = process.argv.slice(3);
if (audit) {
  if (base && !/^[0-9a-f]{40}$/.test(base)) throw Error("Expected ASK_BASE commit");
  const prev = base && !/^0+$/.test(base) ? base : git("hash-object","-t","tree","/dev/null");
  changes.push(...git("diff","--name-only","--no-renames","-z",prev,"HEAD","--",...scope)
    .split("\0").filter(Boolean).map(f => f.startsWith("ask-ts/") ? f.slice(7) : "../" + f));
}
const policyChanges = changes.filter(guarded);
if (policyChanges.length) console.warn("Review gate/config/test changes:", JSON.stringify(policyChanges));
const staged = mode === "--staged";
const selected = staged && !policyChanges.length ? files.filter(f => changes.includes(f)) : files;
await lint(selected);
const dependencies = graph(files);
console.log("ASK:", selected.length, "linted,", dependencies.runtime.length, "production files,", dependencies.edges.length, "imports");
if (dependencies.dynamic.length) console.warn("Review computed imports:", dependencies.dynamic);
if (!staged) {
  types(files);
  const all = scan(files, "all");
  const production = scan(files, "production");
  execFileSync(process.execPath, ["--test", "quality/policy.test.mjs"], {stdio:"inherit"});
  contracts();
  if (audit) {
    checkMutations();
    const coverage = branchCoverage(dependencies.runtime);
    const risks = Object.entries(coverage).map(([file, info]) =>
      ({file, loaded:info.loaded, uncovered:info.total - info.hit})).sort((a,b) => b.uncovered - a.uncovered);
    const tree = git("ls-tree","-r","-z",commit,"--",...scope).split("\0").filter(Boolean);
    const tracked = tree.map(row => row.slice(row.indexOf("\t") + 1)).filter(path => path.startsWith("ask-ts/"))
      .map(path => path.slice(7)).filter(isSource);
    if (difference(tracked, files).length || difference(files, tracked).length) throw Error("Source inventory differs from Git");
    if (clean() !== commit) throw Error("ASK changed during review");
    mkdirSync(".quality-output", {recursive:true});
    writeFileSync(report, JSON.stringify({commit, base:base || null, tree, policyChanges,
      tools:{node:process.version,bun:execFileSync("bun",["--version"],{encoding:"utf8"}).trim()},
      checks:["eslint","typescript","policy","contracts","mutations"], all, production,
      dependencies, coverage, risks}, null, 2) + "\n");
    const totals = Object.values(coverage);
    console.log("Instrumented branches:", totals.reduce((n,r) => n+r.hit,0), "/", totals.reduce((n,r) => n+r.total,0));
    console.log("Review packet:",report,commit);
  }
} else if (policyChanges.length || changes.some(f => f.startsWith("engine/"))) {
  execFileSync("bun",["test","engine/core.test.ts"],{stdio:"inherit"});
}
