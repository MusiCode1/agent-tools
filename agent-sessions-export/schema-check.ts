#!/usr/bin/env bun
/**
 * schema-check.ts — מריץ את סכמות-הארכיטייפ על כל הקורפוס.
 *
 * הסכמות, ה-validators (ArkType) והקורא של הקורפוס יושבים בריפו הציבורי
 * agent-session-schemas (https://github.com/MusiCode1/agent-session-schemas),
 * בגרסה נעוצה ב-package.json. כאן רק התצוגה בעברית.
 *
 * כל שדה שאינו בסכמה, טיפוס שאינו תואם, או שדה-חובה חסר — מדווח.
 * חריגה אינה בהכרח באג בנתונים: היא אומרת שהסכמה אינה מדויקת,
 * וזו בדיוק המטרה. יציאה != 0 כשיש חריגות, כדי שאפשר יהיה לתלות בזה
 * בדיקה אוטומטית. עדכון הסכמה עצמה נעשה בריפו הסכמות.
 *
 *   bun schema-check.ts                 # הכול
 *   bun schema-check.ts --cli claude --limit 200
 *   bun schema-check.ts --examples 3    # דוגמה לכל סוג חריגה
 */
import { checkCorpus, EMPTY_RECORD, SOURCES, type Source, type ViolationKind } from "agent-session-schemas";

const arg = (k: string, d?: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1] ??
  (process.argv.includes(`--${k}`) ? process.argv[process.argv.indexOf(`--${k}`) + 1] : undefined) ?? d;
const ONLY = arg("cli") as Source | undefined;
if (ONLY && !SOURCES.includes(ONLY)) { console.error(`--cli: ${SOURCES.join(" | ")}`); process.exit(2); }

const KIND: Record<ViolationKind, string> = {
  "missing-required": "שדה-חובה חסר",
  "wrong-type": "טיפוס שגוי",
  "unknown-field": "שדה לא מוכר",
  "unknown-record": "סוג-רשומה לא מוכר",
};

const r = checkCorpus({ only: ONLY, limit: Number(arg("limit", "0")), examples: Number(arg("examples", "2")) });

// ───── דיווח ─────
console.log(`נבדקו ${r.totalRecords.toLocaleString("he-IL")} רשומות` +
  (r.nonMessageBlobs ? ` · ${r.nonMessageBlobs.toLocaleString("he-IL")} בלובי-JSON שאינם הודעות (דולגו)` : ""));
for (const [cli, n] of Object.entries(r.records).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${cli.padEnd(20)} ${n.toLocaleString("he-IL")}`);
}
if (!r.violations.length) { console.log("\n✅ אין חריגות — הסכמות תואמות את כל הקורפוס."); process.exit(0); }

console.log(`\n🔴 ${r.violations.length} סוגי חריגה:\n`);
for (const v of [...r.violations].sort((a, b) => b.count - a.count)) {
  const record = v.record === EMPTY_RECORD ? "(ריק)" : v.record;
  console.log(`  ${String(v.count).padStart(8)}  ${v.cli} · ${record} · ${v.field} · ${KIND[v.kind]}${v.got ? ` (${v.got})` : ""}`);
  for (const ex of v.examples) console.log(`            ↳ ${ex}`);
}
const total = r.violations.reduce((a, v) => a + v.count, 0);
console.log(`\nסה"כ ${total.toLocaleString("he-IL")} חריגות. כל אחת = הסכמה שלנו אינה מדויקת, או שהפורמט זז.`);
process.exit(1);
