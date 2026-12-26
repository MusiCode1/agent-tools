// Run from the repository root. Read only the index or the actual object being pushed.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";

const git = (...args) => execFileSync("git",args,{encoding:"utf8"}).trimEnd();
const scope = ["ask-ts", ".github/workflows/ask-ts-release.yml"];
const empty = () => git("hash-object","-t","tree","/dev/null");
function check(base, tree, staged) {
  const changes = git("diff","--name-only","--no-renames","-z",base,tree,"--",...scope)
    .split("\0").filter(Boolean).map(f => f.startsWith("ask-ts/") ? f.slice(7) : "../" + f);
  if (!changes.length) return;
  const output = resolve("ask-ts/.quality-output");
  mkdirSync(output,{recursive:true});
  const dir = mkdtempSync(output + "/snapshot-");
  try {
    const archive = execFileSync("git",["archive","--format=tar",tree,"--",...scope],{maxBuffer:64*1024*1024});
    execFileSync("tar",["-xf","-","-C",dir],{input:archive});
    const cwd = dir + "/ask-ts";
    const modules = resolve("ask-ts/node_modules");
    if (!existsSync(modules + "/.bin/knip") ||
        !readFileSync(cwd + "/package-lock.json").equals(readFileSync("ask-ts/package-lock.json"))) {
      throw Error("Install matching tools in this checkout: npm ci --prefix ask-ts --ignore-scripts");
    }
    symlinkSync(modules,cwd + "/node_modules","dir");
    execFileSync(process.execPath,["quality/check.mjs",staged ? "--staged" : "--check",...changes],{cwd,stdio:"inherit"});
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
}
if (process.argv[2] === "pre-commit") {
  if (!git("diff","--cached","--name-only","--",...scope)) process.exit(0);
  let base;
  try { base = git("rev-parse","--verify","--quiet","HEAD"); } catch { base = empty(); }
  check(base,git("write-tree"),true);
} else {
  for (const line of readFileSync(0,"utf8").split("\n").filter(Boolean)) {
    const [,local,ref,remote] = line.split(" ");
    if (/^0+$/.test(local) || !(ref.startsWith("refs/heads/") || ref.startsWith("refs/tags/ask-ts-v"))) continue;
    let base = remote;
    if (/^0+$/.test(remote)) {
      try { base = git("merge-base",local,"refs/remotes/origin/main"); } catch { base = empty(); }
    }
    check(base,local,false);
  }
}
