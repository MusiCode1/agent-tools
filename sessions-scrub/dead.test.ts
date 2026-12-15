import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectSecrets, redact } from "../agent-sessions-export/redact";
import { addEntry, loadRegistry, secretHash } from "./dead";
import { Collector, archiveSource, priority, render, toJson } from "./inventory";

// ערכים סינתטיים שנבנים בזמן ריצה, כדי שסורקי סודות לא יתפסו את קובץ הבדיקה
const key = Buffer.alloc(32, 7);
const ghToken = "ghp_" + "A1b2C3d4".repeat(5);
const envLine = (v: string) => "DEMO_API" + "_KEY=" + v;
const tokenValue = "q9" + "Zx7Wv5Ut3Sr1".repeat(2);
const pw = "Hunter" + "-2-" + "Plum";

test("detectSecrets returns values without changing redact output", () => {
  const text = `use ${ghToken} and ${envLine(tokenValue)} then sshpass -p ${pw} ssh host`;
  const before = redact(text);
  const found = detectSecrets(text);
  expect(redact(text)).toBe(before);
  expect(found.map((f) => f.secret).sort()).toEqual([ghToken, pw, tokenValue].sort());
  expect(found.find((f) => f.secret === pw)?.password).toBe(true);
  expect(found.find((f) => f.secret === tokenValue)?.password).toBe(false);
  // בלי detectSecrets אין ערכים בממצאים
  const plain: any[] = [];
  redact(text, undefined, plain);
  expect(plain.every((f) => f.secret === undefined && f.password === undefined)).toBe(true);
});

test("registry add, replace and lookup by HMAC", () => {
  const dir = mkdtempSync(join(tmpdir(), "dead-"));
  const reg = join(dir, "dead.jsonl");
  const h = secretHash(tokenValue, key);
  expect(h).toMatch(/^[0-9a-f]{64}$/);
  expect(secretHash(tokenValue, Buffer.alloc(32, 8))).not.toBe(h);
  expect(addEntry(reg, { hash: h, label: "demo", status: "revoked", date: "2026-12-15", evidence: "401" })).toBe(true);
  expect(addEntry(reg, { hash: h, label: "demo", status: "example", date: "2026-12-15", evidence: "docs" })).toBe(false);
  const m = loadRegistry([reg]);
  expect(m.size).toBe(1);
  expect(m.get(h)?.status).toBe("example");
  expect(readFileSync(reg, "utf8")).not.toContain(tokenValue);
  expect(() => addEntry(reg, { hash: h, label: "x", status: "gone" as any, date: "2026-12-15", evidence: "e" })).toThrow();
});

test("inventory groups findings, hides values in context, and marks dead entries", () => {
  const c = new Collector(key);
  c.add(`first ${envLine(tokenValue)} and sshpass -p ${pw} ssh box`, { session: "s1", machine: "m1", field: "text" });
  c.add(`again ${envLine(tokenValue)}`, { session: "s2", machine: "m2", field: "text" });
  c.markDisk(`${secretHash(tokenValue, key)}\t~/.config/demo.env\n`, "m1");
  const dir = mkdtempSync(join(tmpdir(), "dead-"));
  const reg = join(dir, "dead.jsonl");
  addEntry(reg, { hash: secretHash(pw, key), label: "box", status: "revoked", date: "2026-12-15", evidence: "changed" });
  const rows = toJson(c, loadRegistry([reg]));
  expect(rows.length).toBe(2);
  const tok = rows.find((r) => !r.password)!;
  expect(tok.sessions).toBe(2);
  expect(tok.machines).toEqual(["m1", "m2"]);
  expect(tok.on_disk).toEqual({ m1: ["~/.config/demo.env"] });
  expect(priority(tok, "2026-12-15")[1]).toBe("בשימוש: נמצא בדיסק");
  const p = rows.find((r) => r.password)!;
  expect(p.id).toBe("pw-001");
  expect(p.dead?.status).toBe("revoked");
  expect(priority(p, "2026-12-15")[0]).toBe(9);
  const json = JSON.stringify(rows);
  expect(json).not.toContain(tokenValue);
  expect(json).not.toContain(pw);
  expect(tok.contexts[0]).toContain(`[REDACTED:env:${tok.id}]`);
  const md = render(rows, "intro", "2026-12-15");
  expect(md).not.toContain(tokenValue);
  expect(md).toContain("מת: revoked");
});

test("context window never exposes part of a value", () => {
  const c = new Collector(key, 50);
  const filler = "x ".repeat(200);
  c.add(`${envLine(tokenValue)} ${filler} ${ghToken} ${filler} ${envLine(tokenValue)}`, { session: "s", field: "text" });
  for (const r of toJson(c, new Map())) for (const ctx of r.contexts) {
    expect(ctx).not.toContain(tokenValue.slice(0, 10));
    expect(ctx).not.toContain(ghToken.slice(4, 14));
  }
});

test("archive paths map to machine and session", () => {
  expect(archiveSource("data/violate9/sessions/2026/abc-123.json")).toEqual({ machine: "violate9", session: "abc-123" });
  expect(archiveSource("README.md")).toEqual({ session: "README.md" });
});
