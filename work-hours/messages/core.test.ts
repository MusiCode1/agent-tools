import { expect, test } from "bun:test";
import { type DbRow, type T3Row, fromDb, fromT3 } from "./core";

const own = { prefixes: ["NIGHTLY-JOB"], patterns: [/^Run slice \d+/u] };
const t3 = (fields: Partial<T3Row>): T3Row => ({ id: "m", thread: "t", at: 1, title: "", project: "", text: "hello", createdBy: "user", origin: "web", automatic: false, ...fields });
const db = (fields: Partial<DbRow>): DbRow => ({ id: "m", session: "s", at: 1, machine: "host", cli: "codex", title: "", project: "", text: "hello", subagent: false, meta: false, ...fields });
const kept = (...rows: Partial<DbRow>[]) => fromDb(rows.map(db), ["Already in T3!"], fromT3([t3({ at: 9_000_000 })], "laptop", own), { host: "laptop", other: "office" }, own).map((m) => m.text);

test("a T3 message counts only when the user wrote it", () => {
  const texts = (...rows: Partial<T3Row>[]) => fromT3(rows.map(t3), "laptop", own).map((m) => m.text);
  expect(texts({}, { createdBy: "agent" }, { automatic: true })).toEqual(["hello"]);
  expect(texts({ origin: "server", text: "<notice>" }, { origin: "server", text: " NIGHTLY-JOB x" }, { origin: "server", text: "Run slice 4 now" }, { origin: "server", text: "typed in the terminal" })).toEqual(["typed in the terminal"]);
  expect(texts({ text: "<b> is what I typed" }, { origin: "server", id: "async-answer:1", text: "<yes>" })).toEqual(["<b> is what I typed", "<yes>"]);
});
test("outside T3, copies and automatic messages are dropped", () => {
  expect(kept({ text: "Already, in T3" }, { text: "You are a tester" }, { subagent: true }, { meta: true }, { text: "?!" }, { text: "real" })).toEqual(["real"]);
});
test("a tool result hides what was stored at the same moment of its session only", () => {
  expect(kept({ text: "[tool_result: 1]", at: 5 }, { text: "part of it", at: 5 }, { text: "other session", at: 5, session: "z" })).toEqual(["other session"]);
});
test("a repeat within ten minutes is one message, in any input order", () => {
  const minute = 60_000;
  expect(kept({ text: "go", at: 10 * minute }, { text: "go", at: 0 }, { text: "Go", at: 1 })).toEqual(["go", "Go", "go"]);
  expect(kept({ text: "go", at: 10 * minute - 1 }, { text: "go", at: 0 })).toEqual(["go"]);
});
test("an unknown machine stops the run", () => expect(() => kept({ machine: "new-host" })).toThrow("new-host"));
test("what T3 handed to a client on the same machine is not a second message", () => {
  expect(kept({ text: "quote and hello", at: 9_060_000 }, { text: "a minute later", at: 9_060_001 }, { text: "elsewhere", at: 9_000_000, machine: "other" })).toEqual(["elsewhere", "a minute later"]);
  expect(kept({ text: "check this", title: "Guardian review" })).toEqual([]);
});
