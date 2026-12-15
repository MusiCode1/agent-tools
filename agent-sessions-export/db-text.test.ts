import { describe, expect, test } from "bun:test";
import { indexedText } from "./db";
import { redact } from "./redact";

// ערכים סינתטיים בלבד, נבנים בזמן הריצה
const rnd = (n: number, seed = 7654321) => {
  const a = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let x = seed, out = "";
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) % 2147483648; out += a[x % a.length]; }
  return out;
};
const key = "sk-proj-" + rnd(32);
const pass = rnd(15, 99);
const samples = [
  `export OPENAI_API_KEY=${key}`,
  `curl -d '{"identity":"agent@example.test","password": "${pass}"}' http://127.0.0.1:8090`,
  `mysql -u root --password ${pass} db`,
  `Authorization: Bearer ${rnd(40, 3)}`,
];

describe("indexedText — מה שנכתב לעמודה text", () => {
  test("lean עובר הסתרה גם כשה-content כבר הוסתר", () => {
    for (const s of samples) {
      const out = indexedText({ lean: s, content: redact(s) });
      expect(out).toBe(redact(s));
      expect(out).not.toContain(key);
      expect(out).not.toContain(pass);
    }
  });
  test("בלי lean נלקח content, גם הוא מוסתר", () => {
    expect(indexedText({ content: samples[0] })).not.toContain(key);
    expect(indexedText({})).toBe("");
  });
  test("redact אידמפוטנטי, ולכן טקסט מוסתר שומר על מזהה ההודעה", () => {
    for (const s of samples) expect(redact(redact(s))).toBe(redact(s));
  });
});
