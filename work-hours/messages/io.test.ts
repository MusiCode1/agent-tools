import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, lines } from "./io";

test("an answer that was cut is refused", () => {
  expect(lines('{"a":1}\n{"done":1}\n')).toEqual([{ a: 1 }]);
  expect(() => lines('{"a":1}\n')).toThrow("cut");
  expect(() => lines("")).toThrow("cut");
});

const dir = mkdtempSync(join(tmpdir(), "work-hours-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const source = (name: string, body: string) => {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\ncat >/dev/null\n${body}\n`); chmodSync(file, 0o700);
  return { kind: "t3" as const, machine: name, command: [file] };
};
const row = '{"id":"m1","thread":"t","at":"2026-03-01T10:00:00.000Z","text":"hi","createdBy":"user","origin":"web"}';
const none = { prefixes: [], patterns: [] }, range = { from: 0, to: 1 };

test("all sources together make the month", async () => {
  const got = await collect({ sources: [source("good", `echo '${row}'; echo '{"done":1}'`), source("quiet", `echo '{"done":0}'`)], automated: none }, range);
  expect(got.map((m) => [m.machine, m.at])).toEqual([["good", Date.UTC(2026, 2, 1, 10)]]);
});
test("every source that failed is named, and nothing is returned", async () => {
  const sources = [source("good", `echo '{"done":0}'`), source("down", "echo 'no route' >&2; exit 3"), source("cut", `echo '${row}'`)];
  const error = await collect({ sources, automated: none }, range).catch((e: Error) => e.message);
  expect(error).toContain("T3 down: no route");
  expect(error).toContain("T3 cut: the answer was cut");
  expect(error).not.toContain("good");
});
