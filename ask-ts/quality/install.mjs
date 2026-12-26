import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

function git(...args) {
  return execFileSync("git", args, { encoding:"utf8", cwd:".." }).trim();
}
const target = "ask-ts/quality/hooks";
if (git("rev-parse","--show-toplevel") !== resolve("..")) throw Error("Expected repository root above ask-ts");
const previous = git("rev-parse","--git-path","hooks");
if (previous !== target) {
  const dir = resolve("..",previous);
  if (!dir.endsWith("/.git/hooks")) throw Error("Custom Git hooks path: " + dir);
  if (existsSync(dir) && readdirSync(dir).some(f => !f.endsWith(".sample"))) {
    throw Error("Existing Git hooks found at " + dir + ". Integrate them explicitly.");
  }
  git("config","--local","core.hooksPath",target);
}
console.log("ASK hooks:", git("config","--get","core.hooksPath"));
