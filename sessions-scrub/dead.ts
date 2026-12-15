#!/usr/bin/env bun
/**
 * מאגר סודות מתים: סודות שבוטלו, פגו, התבררו כערכי דוגמה, או שהוחלט להשאיר.
 * המצאי (inventory.ts) מסמן ממצא שנמצא כאן ומוציא אותו מרשימת ההחלפה.
 *
 * המאגר הוא JSONL בלי ערכים. כל ערך נשמר כ-HMAC-SHA256 עם מפתח מקומי, גם טוקנים
 * וגם סיסמאות: hash פשוט של סיסמה חלשה ניתן לניחוש, וסיסמה שבוטלה כאן עשויה לשמש
 * במקום אחר. המפתח נשמר בקובץ (ברירת מחדל ~/.config/sessions-scrub/hmac.key),
 * וכדאי לגבות אותו: בלעדיו אי אפשר להתאים ערכים למאגר.
 *
 *   bun dead.ts init-key
 *   bun dead.ts add --registry FILE --label L --status S --evidence E [--id ID] [--rule R] [--password] [--note N] < value
 *   bun dead.ts check [--registry FILE]... < value
 *   bun dead.ts add-from-inventory INVENTORY.json ID --registry FILE --label L --status S --evidence E [--note N]
 *   bun dead.ts hash < value
 *   bun dead.ts disk-hashes [PATH]...          # hash לכל מילה בקובצי הגדרות, לבדיקת שימוש
 *
 * הערך תמיד ב-stdin, כדי שלא יופיע בשורת הפקודה, ב-ps או בתמליל. add-from-inventory לוקח את
 * ה-hash מפלט של inventory.ts, לסוד שהערך שלו נשאר רק במקור שנסרק (למשל היסטוריה של ריפו).
 * המאגרים נבחרים ב---registry או ב-SESSIONS_DEAD_REGISTRY (מופרדים ב-":").
 */
import { createHmac, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

export const STATUSES = ["revoked", "expired", "example", "accepted"] as const;
export type DeadStatus = (typeof STATUSES)[number];

export type DeadEntry = {
  hash: string;           // HMAC-SHA256 של הערך
  id?: string;            // טביעה מהמצאי (8 תווים) או pw-NNN, לחיבור לדוחות
  rule?: string;          // כלל ההסתרה שתפס אותו
  label: string;          // מה זה, בלי הערך
  status: DeadStatus;
  date: string;           // YYYY-MM-DD
  evidence: string;       // איך אומת
  password?: boolean;
  note?: string;
};

export function keyPath(): string {
  return process.env.SESSIONS_SCRUB_KEY_FILE ?? join(homedir(), ".config", "sessions-scrub", "hmac.key");
}

export function loadKey(path = keyPath()): Buffer {
  if (!existsSync(path)) throw new Error(`no HMAC key at ${path}; run: bun dead.ts init-key`);
  const hex = readFileSync(path, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`bad HMAC key in ${path}`);
  return Buffer.from(hex, "hex");
}

export function secretHash(value: string, key: Buffer): string {
  return createHmac("sha256", key).update(value).digest("hex");
}

export function registryPaths(explicit: string[] = []): string[] {
  if (explicit.length) return explicit;
  return (process.env.SESSIONS_DEAD_REGISTRY ?? "").split(":").filter(Boolean);
}

export function loadRegistry(paths: string[]): Map<string, DeadEntry & { source: string }> {
  const out = new Map<string, DeadEntry & { source: string }>();
  for (const p of paths) {
    if (!existsSync(p)) continue;
    readFileSync(p, "utf8").split("\n").forEach((line, i) => {
      if (!line.trim()) return;
      let e: DeadEntry;
      try { e = JSON.parse(line); } catch { throw new Error(`${p}:${i + 1}: not JSON`); }
      if (!/^[0-9a-f]{64}$/.test(e.hash ?? "") || !STATUSES.includes(e.status)) throw new Error(`${p}:${i + 1}: bad entry`);
      out.set(e.hash, { ...e, source: p });
    });
  }
  return out;
}

export function validateEntry(e: Partial<DeadEntry>): asserts e is DeadEntry {
  if (!e.hash || !/^[0-9a-f]{64}$/.test(e.hash)) throw new Error("hash: 64 hex chars");
  if (!e.label) throw new Error("label is required");
  if (!e.status || !STATUSES.includes(e.status)) throw new Error(`status: one of ${STATUSES.join(", ")}`);
  if (!e.date || !/^\d{4}-\d{2}-\d{2}$/.test(e.date)) throw new Error("date: YYYY-MM-DD");
  if (!e.evidence) throw new Error("evidence is required");
}

/** מוסיף או מחליף רשומה לפי hash. מחזיר true אם הרשומה חדשה. */
export function addEntry(path: string, e: DeadEntry): boolean {
  validateEntry(e);
  mkdirSync(dirname(path), { recursive: true });
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l.trim()) : [];
  const kept = lines.filter((l) => JSON.parse(l).hash !== e.hash);
  const clean = Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined && v !== ""));
  writeFileSync(path, [...kept, JSON.stringify(clean)].join("\n") + "\n");
  return kept.length === lines.length;
}

/** מילים מועמדות בקובץ הגדרות: כל רצף בין רווחים ומפרידים, באורך 6 ומעלה. */
export function configWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const x of text.split(/[\s"'=,;`]+/)) if (x.length >= 6) out.add(x);
  return out;
}

// תיקיות של נתונים, הקלטות וגיבויים: ערך שמופיע שם אינו "בשימוש", והן מנפחות את הסריקה פי מאה
const SKIP = ["node_modules", ".git", "Cache*", "*cache*", "chromium", "google-chrome", "recordings", "wire-recordings",
  "backups", "history", "gmail-attachments", "migration-*", "containers"].map((d) => `-g '!**/${d}/**'`).join(" ");

/** קובצי ההגדרות שבהם ערך בשימוש נמצא בדרך כלל. */
export function configFiles(roots: string[]): string[] {
  const H = homedir();
  const dirs = roots.length ? roots : [`${H}/.config`, `${H}/.ssh`, `${H}/.local/share/keyrings`];
  const cmd = [
    `rg --files --hidden ${SKIP} ${dirs.map((d) => `'${d}'`).join(" ")} 2>/dev/null`,
    roots.length ? "" : `ls -1d ${H}/.env* ${H}/.netrc ${H}/.docker/config.json ${H}/.npmrc ${H}/.bashrc ${H}/.zshrc ${H}/.profile 2>/dev/null`,
    roots.length ? "" : `rg --files --hidden -g '.env*' -g '*.env' -g '.dev.vars*' -g '*credentials*' -g '*secret*' ${SKIP} '${H}/Projects' '${H}/projects' '${H}/.local' 2>/dev/null`,
  ].filter(Boolean).join("; ");
  const r = spawnSync("bash", ["-c", `{ ${cmd}; } | sort -u`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return r.stdout.split("\n").filter(Boolean);
}

// ── CLI ──────────────────────────────────────────────────────────────────
async function readValue(): Promise<string> {
  const v = (await new Response(Bun.stdin.stream()).text()).replace(/\r?\n$/, "");
  if (!v) { console.error("no value on stdin"); process.exit(2); }
  return v;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const opt = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const opts = (name: string) => argv.flatMap((a, i) => (a === name && argv[i + 1] ? [argv[i + 1]] : []));
  const today = new Date().toISOString().slice(0, 10);

  if (cmd === "init-key") {
    const p = keyPath();
    if (existsSync(p)) { console.error(`key exists: ${p}`); process.exit(1); }
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    writeFileSync(p, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
    chmodSync(p, 0o600);
    console.log(`created ${p}; back it up (without it the registry cannot be matched)`);
  } else if (cmd === "hash") {
    console.log(secretHash(await readValue(), loadKey()));
  } else if (cmd === "add") {
    const path = opt("--registry") ?? registryPaths()[0];
    if (!path) { console.error("--registry FILE or SESSIONS_DEAD_REGISTRY"); process.exit(2); }
    const e: DeadEntry = {
      hash: secretHash(await readValue(), loadKey()),
      id: opt("--id"), rule: opt("--rule"), label: opt("--label") ?? "",
      status: (opt("--status") ?? "") as DeadStatus, date: opt("--date") ?? today,
      evidence: opt("--evidence") ?? "", password: argv.includes("--password") || undefined, note: opt("--note"),
    };
    const fresh = addEntry(path, e);
    console.log(`${fresh ? "added" : "updated"}: ${e.label} (${e.status}) → ${path}`);
  } else if (cmd === "add-from-inventory") {
    const [, inv, id] = argv;
    const path = opt("--registry") ?? registryPaths()[0];
    if (!inv || !id || !path) { console.error("add-from-inventory INVENTORY.json ID --registry FILE …"); process.exit(2); }
    const rows = JSON.parse(readFileSync(inv, "utf8")) as { id: string; hash: string; rule: string; password: boolean }[];
    const hit = rows.filter((r) => r.id === id || r.hash === id);
    if (hit.length !== 1) { console.error(`${hit.length} rows match ${id}`); process.exit(1); }
    const e: DeadEntry = {
      hash: hit[0].hash, id: hit[0].id, rule: hit[0].rule, label: opt("--label") ?? "",
      status: (opt("--status") ?? "") as DeadStatus, date: opt("--date") ?? today,
      evidence: opt("--evidence") ?? "", password: hit[0].password || undefined, note: opt("--note"),
    };
    const fresh = addEntry(path, e);
    console.log(`${fresh ? "added" : "updated"}: ${e.label} (${e.status}) → ${path}`);
  } else if (cmd === "check") {
    const reg = loadRegistry(registryPaths(opts("--registry")));
    const hit = reg.get(secretHash(await readValue(), loadKey()));
    if (!hit) { console.log("unknown"); process.exit(1); }
    console.log(`${hit.status}: ${hit.label} (${hit.date}; ${hit.evidence}) [${hit.source}]`);
  } else if (cmd === "disk-hashes") {
    const key = loadKey();
    const roots = argv.slice(1);
    let n = 0;
    for (const f of configFiles(roots)) {
      let t: string;
      try { if (statSync(f).size > 2_000_000) continue; t = readFileSync(f, "utf8"); } catch { continue; }
      n++;
      for (const w of configWords(t)) process.stdout.write(`${secretHash(w, key)}\t${f.replace(homedir(), "~")}\n`);
    }
    console.error(`disk-hashes: ${n} files`);
  } else {
    console.error("Usage: dead.ts init-key | hash | add | check | disk-hashes   (value on stdin)");
    process.exit(2);
  }
}
