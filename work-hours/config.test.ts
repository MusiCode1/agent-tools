import { expect, test } from "bun:test";
import example from "./config.example.json";
import { parseConfig } from "./config";

test("the example is valid", () => {
  const c = parseConfig(example);
  expect(c.sources).toHaveLength(3);
  expect(c.rules.find((r) => r.label === "הדרכה")).toMatchObject({ as: "work", from: Date.UTC(2026, 2, 5, 9), to: Date.UTC(2026, 2, 5, 13) });
});
test.each([
  ["a misspelled field", { rules: [{ machin: "office", as: "work" }] }, "machin is unknown"],
  ["an unknown kind of rule", { rules: [{ as: "maybe" }] }, "rules[0].as"],
  ["a day that does not exist", { rules: [{ as: "work", from: "2026-02-30" }] }, "rules[0].from"],
  ["a broken pattern", { automated: { patterns: ["("] } }, "automated.patterns[0]"],
  ["a rate that is a text", { rate: "50" }, "config.rate"],
])("%s is refused with its place", (_name, change, message) => expect(() => parseConfig({ ...example, ...change })).toThrow(message));
test("the sheet and the screening are optional", () => {
  const { sheet: _s, screening: _c, ...rest } = example;
  expect(parseConfig(rest)).toMatchObject({ sheet: null, screening: null });
});
