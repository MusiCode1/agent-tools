import { expect, test } from "bun:test";
import { redact } from "./redact";
import { repairStagedJson } from "./staged-json";

test.each(["DEMO_TOKEN=fixture-12345", "--password=fixture-12345"])(
  "repairs filtered strings while keeping sibling credentials hidden (%s)",
  (prefix) => {
    const fixture = { password: "example-password-value", array: [
      { tool: prefix + '" first', count: 2 },
      prefix + '"',
      prefix + '" before comma, ' + prefix + '" again',
    ] };
    const raw = JSON.stringify(fixture);
    const filtered = redact(raw);
    expect(() => JSON.parse(filtered)).toThrow();
    const repaired = repairStagedJson(raw, filtered) as typeof fixture;
    expect(repaired.password).toBe("[REDACTED]");
    expect(repaired.array).toHaveLength(3);
    expect(JSON.stringify(repaired)).not.toContain("fixture-12345");
    expect(redact(JSON.stringify(repaired))).toBe(JSON.stringify(repaired));
  },
);

test("rejects altered keys, trailing fragments and partially masked fields", () => {
  const raw = JSON.stringify({
    password: "example-password-value",
    tool: 'DEMO_TOKEN=fixture-12345" tail',
  });
  const filtered = redact(raw);
  for (const mismatch of [
    filtered.replace('"tool"', '"other"'),
    filtered + " ",
    filtered.replace('"[REDACTED]"', '"[REDACTED] tail"'),
    filtered.replace(',"tool"', '"tool"'),
  ]) {
    expect(() => repairStagedJson(raw, mismatch)).toThrow(
      "could not safely sanitize staged JSON payload",
    );
  }
});

test("discards the actual residual value of a field selected by json-key", () => {
  const raw = JSON.stringify({ password: 'synthetic-password" misleading tail', sibling: [5, "retained"] });
  const filtered = redact(raw);
  expect(() => JSON.parse(filtered)).toThrow();
  expect(repairStagedJson(raw, filtered)).toEqual({ password: "[REDACTED]", sibling: [5, "retained"] });
  expect(() => repairStagedJson(raw, filtered.replace("misleading", "injected"))).toThrow();
});
