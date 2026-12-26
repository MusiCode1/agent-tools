import { readFileSync, realpathSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { relative, resolve } from "node:path";
import { ESLint } from "eslint";
import { classify, difference, fixtures, isSource, isTest, production, roots } from "./policy.mjs";

function assertScope(label, expected, actual) {
  const missing = difference(expected, actual), extra = difference(actual, expected);
  if (!actual.length || missing.length || extra.length) throw Error(label + ": " + JSON.stringify({missing, extra}));
}

export async function lint(files) {
  if (!files.length) return;
  const eslint = new ESLint({allowInlineConfig: false});
  const results = await eslint.lintFiles(files);
  assertScope("ESLint", files, results.map(r => relative(".", r.filePath)));
  if (results.some(r => r.errorCount || r.warningCount)) {
    throw Error((await eslint.loadFormatter("stylish")).format(results));
  }
}

export function types(files) {
  const listing = execFileSync("node_modules/.bin/tsc", ["-p", "tsconfig.json", "--listFilesOnly"], {encoding:"utf8"});
  const typescript = f => isSource(f) && /\.[cm]?tsx?$/.test(f);
  assertScope("TypeScript", files.filter(typescript),
    listing.trim().split("\n").map(p => relative(".", p)).filter(p => !p.includes("node_modules/") && typescript(p)));
  execFileSync("node_modules/.bin/tsc", ["-p", "tsconfig.json", "--noEmit"], {stdio:"inherit"});
}

export function scan(files, mode) {
  const prod = mode === "production";
  const args = ["--config", "quality/knip.mjs", "--debug", "--reporter", "json"];
  if (prod) args.push("--production");
  const p = spawnSync("node_modules/.bin/knip", args, {encoding:"utf8", maxBuffer:16*1024*1024, env:{...process.env,NO_COLOR:"1"}});
  if (p.error || ![0,1].includes(p.status)) throw p.error ?? Error(p.stderr);
  const lines = p.stdout.trimEnd().split("\n");
  const report = JSON.parse(lines.pop());
  if (report.suppressed?.length || Boolean(p.status) !== Boolean(report.issues.length)) throw Error("Unexpected Knip report");
  // Knip 6.58.0 exposes the selected sets in debug mode. Fail closed if that format changes.
  function paths(kind) {
    const heading = "[.] Finding " + kind + " paths";
    const i = lines.lastIndexOf(heading);
    if (i < 0) throw Error("Missing " + heading);
    const section = lines.slice(i+1).join("\n").split("\n[",1)[0].split("paths: Set(")[1];
    if (!section) throw Error("Missing path list for " + kind);
    return [...section.matchAll(/'([^'\n]+)'/g)].map(m => relative(realpathSync("."), m[1])).sort();
  }
  const project = paths("project"), entries = paths("entry");
  assertScope("Knip " + mode, prod ? files.filter(production) : files, project);
  const expected = prod ? roots : [...roots, ...fixtures, ...files.filter(isTest),
    "eslint.config.mjs","quality/check.mjs","quality/install.mjs","quality/hook.mjs","quality/knip.mjs"];
  assertScope("Knip roots " + mode, expected, entries);
  const baseline = JSON.parse(readFileSync(resolve("quality/baseline.json"), "utf8"));
  const delta = classify(mode, report.issues, baseline);
  console.log("Knip", mode, project.length, "files,", entries.length, "entries,", JSON.stringify(delta));
  return {project, entries, ...delta, issues: report.issues};
}
