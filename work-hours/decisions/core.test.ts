import { expect, test } from "bun:test";
import { answer, NONE, parseAnswer } from "./core";

test("only an answer to a question that is asked is accepted", () => {
  const asked = new Set(["a"]);
  expect(parseAnswer({ key: "a", choice: "work" }, asked)).toEqual({ key: "a", choice: "work" });
  for (const bad of [null, 1, "a", {}, { key: "b", choice: "work" }, { key: "a", choice: "maybe" }, { key: ["a"], choice: "work" }]) expect(parseAnswer(bad, asked)).toBeNull();
});
test("an answer can be changed and taken back, and the log keeps every step", () => {
  const first = answer(NONE, { key: "a", choice: "work" }, "1"), second = answer(first, { key: "a", choice: "exclude" }, "2"), last = answer(second, { key: "a", choice: "" }, "3");
  expect(second.decisions).toEqual({ a: { choice: "exclude", at: "2" } });
  expect(last.decisions).toEqual({});
  expect(last.log.map((l) => l.choice)).toEqual(["work", "exclude", ""]);
  expect(NONE).toEqual({ decisions: {}, log: [] });
});
