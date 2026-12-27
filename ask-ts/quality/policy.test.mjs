import test from "node:test";
import assert from "node:assert/strict";
import { classify, forbiddenEdges, production, guarded, difference } from "./policy.mjs";

test("paying off one issue never hides a new one with the same count", () => {
  const debt = { production: [["engine/a.ts","exports","one"]] };
  const report = [{ file:"engine/a.ts", exports:[{name:"two",line:4}] }];
  assert.deepEqual(classify("production", report, debt), {
    added:[["engine/a.ts","exports","two"]], removed:debt.production,
  });
  assert.deepEqual(classify("production", [{file:"engine/a.ts",exports:[{name:"one",line:50}]}], debt),
    {added:[],removed:[]});
});

test("new modules default to production, even after a move", () => {
  assert.equal(production("other/place/part.mts"), true);
  assert.deepEqual(difference(["one.ts","two.ts"], ["one.ts","three.ts"]), ["two.ts"]);
  for (const to of ["engine/a.test.ts", "server/fixtures/contract-entry.ts", "quality/files.mjs"]) {
    const bad = {from:"engine/part.ts", to};
    assert.deepEqual(forbiddenEdges([bad, {from:to, to:bad.from}]), [bad]);
    assert.ok(guarded(to));
  }
  for (const path of ["../ask/test_ask.py","../ask/ask","server/test_server.py","Dockerfile","recoll-worker/Makefile","tsconfig.json","quality/baseline.json","quality/hooks/pre-push","client/build.sh",
    "eslint.config.mjs","../.github/workflows/ask-ts-release.yml"]) assert.ok(guarded(path),path);
});
