import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync } from "node:fs";
import { resolve } from "node:path";
import { createInstrumenter } from "istanbul-lib-instrument";

const mutations = [
  { file: "engine/knowledge-query.ts", before: 'if (intent === "howto") return candidates.slice().sort',
    after: 'if (false) return candidates.slice().sort', test: "engine/selection.test.ts", title: "howto chooses an active" },
  { file: "engine/knowledge-query.ts", before: 'if (group === "history" && !options.allow_history) return false;',
    after: "", test: "engine/selection.test.ts", title: "selection excludes history" },
  { file: "engine/knowledge-query.ts", before: 'if (options.status || required.size && health.metadata === "error")',
    after: "if (options.status)", test: "engine/selection.test.ts", title: "missing required metadata" },
  { file: "engine/engine.ts", before: "used.length === healthy.length && !incomplete",
    after: "used.length === healthy.length", test: "engine/selection.test.ts", title: "partial results keep healthy hits" },
  { file: "server/search.ts", before: 'parts.sessions.stale = statusWarning(result, "sessions", "UPDATE_DELAYED")',
    after: 'parts.sessions.stale = statusWarning(result, "knowledge", "UPDATE_DELAYED")',
    test: "engine/selection.test.ts", title: "technical search keeps the available part" },
  { file: "server/sessions.ts", before: "const visible = readable(raw, Boolean(mixed));",
    after: 'const visible = raw ?? "";', test: "engine/core.test.ts", title: "session search rejects hidden matches" },
  { file: "engine/engine.ts", before: "signal?.throwIfAborted();\n    let result: SourceResult;",
    after: "let result: SourceResult;", test: "engine/core.test.ts", title: "search cancellation prevents new lookups" },
  { file: "engine/text.ts", before: 'const GERSHAYIM = "״"', after: 'const GERSHAYIM = "X"',
    test: "engine/core.test.ts", title: "accepts Hebrew prefixes and both abbreviation spellings" },
  { file: "engine/recoll-pool.ts", before: '      if (this.closed) throw new RecollWorkerFailure("Recoll pool closed");',
    after: "", test: "engine/recoll-pool.test.ts", title: "closing after a lease handoff" },
];

export function contracts(cwd = ".", extra = []) {
  const tests = ["engine/core.test.ts", "engine/recoll-pool.test.ts", "engine/selection.test.ts"];
  const p = spawnSync("bun", ["test", ...extra, ...tests], {cwd, stdio: "inherit"});
  if (p.status !== 0) throw p.error ?? Error("ASK behavior tests failed");
}

// Copies use only the product and synthetic fixtures. No writes to the original files.
function inCopy(check) {
  mkdirSync(".quality-output", { recursive: true });
  const dir = mkdtempSync(resolve(".quality-output/trial-"));
  try {
    for (const name of ["client", "server", "engine"]) cpSync(name, dir + "/" + name, {recursive:true});
    return check(dir);
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
}

export function checkMutations() {
  for (const {file, before, after, test, title} of mutations) {
    inCopy(dir => {
      const source = readFileSync(file, "utf8");
      if (source.split(before).length !== 2) throw Error("Review changed mutation target " + file);
      writeFileSync(dir + "/" + file, source.replace(before, after));
      const p = spawnSync("bun", ["test", test, "-t", title], {cwd:dir, encoding:"utf8", env:{...process.env, NO_COLOR:"1"}});
      const output = p.stdout + p.stderr;
      const failed = output.split("\n").filter(line => line.includes("(fail)"));
      if (p.status !== 1 || failed.length !== 1 || !failed[0].includes(title) || !output.includes("expect(")) {
        throw Error("Mutation survived or failed for another reason: " + file + "\n" + output);
      }
      console.log("Detected mutation in " + file + " via " + title);
    });
  }
}

export function branchCoverage(runtime) {
  return inCopy(dir => {
    const instrument = createInstrumenter({parserPlugins:["typescript","importAttributes"],
      esModules:true, compact:false, coverageVariable:"__askCoverage", ignoreClassMethods:[]});
    const counts = {};
    for (const file of runtime) {
      const path = dir + "/" + file;
      const transformed = instrument.instrumentSync(readFileSync(path,"utf8"), file);
      writeFileSync(path, transformed);
      counts[file] = instrument.lastFileCoverage();
    }
    writeFileSync(dir + "/save.mjs", `
      import { writeFileSync } from "node:fs";
      import { afterAll } from "bun:test";
      afterAll(() => writeFileSync("counts.json", JSON.stringify(globalThis.__askCoverage)));
    `);
    contracts(dir, ["--preload", "./save.mjs"]);
    const executed = JSON.parse(readFileSync(dir + "/counts.json","utf8"));
    if (!executed["engine/text.ts"] || !executed["engine/recoll-pool.ts"]) throw Error("Missing instrumented modules");
    return Object.fromEntries(runtime.map(file => {
      const data = executed[file] ?? counts[file];
      const branches = Object.entries(data.branchMap).flatMap(([key, info]) =>
        info.locations.map((loc, arm) => ({line:loc.start.line ?? info.line, kind:info.type, arm, hits:data.b[key][arm]})));
      return [file, {loaded:Boolean(executed[file]), total:branches.length,
        hit:branches.filter(b => b.hits > 0).length, branches}];
    }));
  });
}
