#!/usr/bin/env bun
/**
 * מצאי החלפה: לכל סוד שנמצא, הקשר בלי הערך, סשנים, תאריכים, איפה הוא עדיין בשימוש,
 * והאם הוא כבר במאגר הסודות המתים (dead.ts). קריאה בלבד.
 *
 *   bun inventory.ts collect --out FILE.json [מקורות] [--registry FILE]... [--bitwarden]
 *        [--disk-local MACHINE] [--disk-hashes FILE:MACHINE]...
 *     מקורות, אחד או יותר:
 *       --from-db [--db PATH] [--no-heavy]   מסד הסשנים, כמו scrub.ts
 *       --git DIR                            כל גרסה של כל קובץ בהיסטוריה (data/<machine>/…)
 *       --files PATH --machine M             קבצים ותיקיות (jsonl, json, md, txt)
 *   bun inventory.ts render FILE.json OUT.md --title T [--machines a,b] [--not-machines c] [--date YYYY-MM-DD]
 *
 * הערכים עצמם לא נכתבים לשום מקום. לכל ממצא נשמרים HMAC (המפתח של dead.ts), טביעה של
 * 8 תווים לטוקנים כמו בסמן של המייצא, ומזהה אטום pw-NNN לסיסמאות.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { detectSecrets, fingerprint, redact, type Finding } from "../agent-sessions-export/redact";
import { configFiles, configWords, loadKey, loadRegistry, registryPaths, secretHash } from "./dead";

// ── ליבה: איסוף ממצאים מטקסט ───────────────────────────────────────────
export type Entry = {
  hash: string; fp: string; rule: string; password: boolean; labels: Set<string>; count: number;
  sessions: Set<string>; machines: Set<string>; projects: Set<string>; fields: Set<string>;
  first: number | null; last: number | null; contexts: string[]; jwt?: string;
  onDisk: Map<string, Set<string>>; inBitwarden: Set<string>;
};
export type Source = { session: string; machine?: string; project?: string; ts?: number | null; field: string };

export function jwtClaims(t: string): string | undefined {
  try {
    const c = JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString("utf8"));
    const exp = typeof c.exp === "number" ? new Date(c.exp * 1000).toISOString().slice(0, 10) : "none";
    const keep = (v: unknown) => typeof v === "string" ? v.slice(0, 80) : Array.isArray(v) ? v.slice(0, 2).join("|").slice(0, 80) : "";
    return `iss=${keep(c.iss) || "-"} aud=${keep(c.aud) || "-"} exp=${exp}`;
  } catch { return undefined; }
}

const OPEN = "\u0001", CLOSE = "\u0002";

export class Collector {
  readonly entries = new Map<string, Entry>();
  constructor(private key: Buffer, private maxContexts = 3) {}

  add(text: string | null | undefined, src: Source, json = false): number {
    if (!text) return 0;
    const found = detectSecrets(text, json).filter((f): f is Finding & { secret: string } => !!f.secret);
    if (!found.length) return 0;
    const bySecret = new Map<string, Entry>();
    for (const f of found) {
      const hash = secretHash(f.secret, this.key);
      let e = this.entries.get(hash);
      if (!e) this.entries.set(hash, e = {
        hash, fp: fingerprint(f.secret), rule: f.rule, password: !!f.password, labels: new Set(), count: 0,
        sessions: new Set(), machines: new Set(), projects: new Set(), fields: new Set(), first: null, last: null,
        contexts: [], onDisk: new Map(), inBitwarden: new Set(),
      });
      if (f.rule === "jwt" && !e.jwt) e.jwt = jwtClaims(f.secret);
      e.count++; e.sessions.add(src.session); e.fields.add(src.field);
      if (f.label) e.labels.add(f.label);
      if (f.password) e.password = true;
      if (src.machine) e.machines.add(src.machine);
      if (src.project) e.projects.add(src.project);
      if (src.ts != null) { e.first = e.first == null ? src.ts : Math.min(e.first, src.ts); e.last = e.last == null ? src.ts : Math.max(e.last, src.ts); }
      bySecret.set(f.secret, e);
    }
    if ([...bySecret.values()].every((e) => e.contexts.length >= this.maxContexts)) return found.length;
    // הקשר: כל ערך שנמצא מוחלף בממלא מקום, השאר עובר redact, ורק אז חותכים חלון.
    // כך חלון שחותך באמצע ערך אינו יכול לחשוף חצי ממנו.
    const secrets = [...bySecret.keys()].sort((a, b) => b.length - a.length);
    let t = text;
    secrets.forEach((s, i) => { t = t.split(s).join(`${OPEN}${i}${CLOSE}`); });
    t = redact(t);
    for (const m of t.matchAll(new RegExp(`${OPEN}(\\d+)${CLOSE}`, "g"))) {
      const e = bySecret.get(secrets[Number(m[1])])!;
      if (e.contexts.length >= this.maxContexts) continue;
      const a = Math.max(0, m.index! - 160), b = Math.min(t.length, m.index! + m[0].length + 100);
      const ctx = t.slice(a, b)
        .replace(new RegExp(`^[^${OPEN}]*?${CLOSE}|${OPEN}[^${CLOSE}]*$`, "g"), "…")
        .replace(new RegExp(`${OPEN}(\\d+)${CLOSE}`, "g"), (_x, j) => {
          const o = bySecret.get(secrets[Number(j)])!;
          return o.password ? `[REDACTED:${o.rule}]` : `[REDACTED:${o.rule}:${o.fp}]`;
        })
        .replace(/\\n|\s+/g, " ").trim();
      if (!e.contexts.some((c) => c.slice(0, 80) === ctx.slice(0, 80))) e.contexts.push(ctx);
    }
    return found.length;
  }

  private disk(e: Entry | undefined, path: string, machine: string) {
    if (!e) return;
    if (!e.onDisk.has(machine)) e.onDisk.set(machine, new Set());
    if (e.onDisk.get(machine)!.size < 4) e.onDisk.get(machine)!.add(path);
  }

  /** שורות "hash\tpath" מ-dead.ts disk-hashes. */
  markDisk(lines: string, machine: string) {
    for (const line of lines.split("\n")) {
      const [h, path] = line.split("\t");
      if (h && path) this.disk(this.entries.get(h), path, machine);
    }
  }

  /** מילים מקובץ מקומי, בלי לבנות שורות hash. */
  markDiskWords(words: Iterable<string>, path: string, machine: string) {
    for (const w of words) this.disk(this.entries.get(secretHash(w, this.key)), path, machine);
  }

  markBitwarden(items: { name: string; values: string[] }[]) {
    for (const it of items) for (const v of it.values)
      for (const w of new Set([v, ...configWords(v)])) this.entries.get(secretHash(w, this.key))?.inBitwarden.add(it.name);
  }
}

export function toJson(c: Collector, registry: ReturnType<typeof loadRegistry>) {
  let pwn = 0;
  const fmt = (t: number | null) => t == null ? null : new Date(t > 1e12 ? t : t * 1000).toISOString().slice(0, 10);
  const ordered = [...c.entries.values()].sort((a, b) => (a.first ?? 0) - (b.first ?? 0) || a.hash.localeCompare(b.hash));
  return ordered.map((e) => {
    const dead = registry.get(e.hash);
    return {
      id: e.password ? `pw-${String(++pwn).padStart(3, "0")}` : e.fp, hash: e.hash, rule: e.rule, password: e.password,
      labels: [...e.labels].sort(), count: e.count, sessions: e.sessions.size, session_ids: [...e.sessions].slice(0, 8),
      machines: [...e.machines].sort(), projects: [...e.projects].sort(), fields: [...e.fields].sort(),
      first: fmt(e.first), last: fmt(e.last), in_bitwarden: [...e.inBitwarden].sort(),
      on_disk: Object.fromEntries([...e.onDisk].map(([m, s]) => [m, [...s]])), jwt: e.jwt ?? null,
      dead: dead ? { status: dead.status, label: dead.label, date: dead.date } : null, contexts: e.contexts,
    };
  });
}
export type InventoryRow = ReturnType<typeof toJson>[number];

// ── render: מסמך Markdown בלי ערכים ───────────────────────────────────────
const PROVIDER: Record<string, string> = {
  "telegram-bot": "Telegram (BotFather)", google: "Google API key", "google-oauth": "Google OAuth", elevenlabs: "ElevenLabs",
  pem: "מפתח פרטי PEM", "private-key": "מפתח פרטי", "aws-temp": "AWS (זמני)", "bw-session": "Bitwarden session", bearer: "Bearer token",
  openai: "OpenAI", anthropic: "Anthropic", github: "GitHub", "github-pat": "GitHub", cursor: "Cursor", slack: "Slack", hf: "Hugging Face",
  npm: "npm", tailscale: "Tailscale", aws: "AWS", "aws-secret": "AWS",
};
const SELF_EXPIRING = new Set(["aws-temp", "bw-session"]);

export function priority(e: InventoryRow, today: string): [number, string] {
  if (e.dead) return [9, `מת: ${e.dead.status}`];
  const exp = /exp=(\S+)/.exec(e.jwt ?? "")?.[1];
  if (e.rule === "jwt" && exp && exp !== "none" && exp < today) return [3, "פג (exp עבר)"];
  if (SELF_EXPIRING.has(e.rule)) return [3, "פג מעצמו"];
  if (Object.keys(e.on_disk).length) return [0, "בשימוש: נמצא בדיסק"];
  if (e.in_bitwarden.length) return [0, "רשום בביטוורדן"];
  if (e.rule in PROVIDER || (e.rule === "jwt" && (!exp || exp === "none" || exp >= today))) return [1, "מפתח של ספק או JWT בתוקף"];
  return [2, "לבדוק"];
}

function groupOf(e: InventoryRow): string {
  if (e.rule === "jwt") {
    if (!e.jwt) return "JWT · לא מפוענח";
    return `JWT · iss ${/iss=(\S+)/.exec(e.jwt)![1]} · aud ${/aud=(\S+)/.exec(e.jwt)![1]}`;
  }
  if (e.labels.length) return `${e.rule} · ${e.labels.slice(0, 3).join(" / ")}`;
  return PROVIDER[e.rule] ?? e.rule;
}

const esc = (s: unknown) => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");

export function render(rows: InventoryRow[], intro: string, today: string, machineName: (m: string) => string = (m) => m): string {
  const groups = new Map<string, InventoryRow[]>();
  for (const e of rows) { const g = groupOf(e); if (!groups.has(g)) groups.set(g, []); groups.get(g)!.push(e); }
  const pr = (e: InventoryRow) => priority(e, today);
  const order = [...groups].sort(([an, a], [bn, b]) =>
    Math.min(...a.map((e) => pr(e)[0])) - Math.min(...b.map((e) => pr(e)[0]))
    || b.reduce((s, e) => s + e.sessions, 0) - a.reduce((s, e) => s + e.sessions, 0) || an.localeCompare(bn));
  const counts = new Map<string, [number, number]>();
  for (const e of rows) { const [p, l] = pr(e); counts.set(l, [p, (counts.get(l)?.[1] ?? 0) + 1]); }
  const out = [intro, "", "## סיכום", "", "| עדיפות | רשומות |", "|---|---|"];
  for (const [l, [, n]] of [...counts].sort((a, b) => a[1][0] - b[1][0])) out.push(`| ${l} | ${n} |`);
  out.push("", `סך הכול ${rows.length} רשומות ב־${groups.size} קבוצות. סיסמאות: ${rows.filter((e) => e.password).length}.`, "");
  for (const [name, es] of order) {
    es.sort((a, b) => pr(a)[0] - pr(b)[0] || b.sessions - a.sessions);
    out.push(`## ${esc(name)}`, "",
      "| מזהה | עדיפות | הופעות | סשנים | מכונות | פרויקטים | ראשון–אחרון | ביטוורדן | בשימוש בדיסק | JWT |",
      "|---|---|---|---|---|---|---|---|---|---|");
    for (const e of es) {
      const disk = Object.entries(e.on_disk).map(([m, ps]) => `${machineName(m)}: ${ps.slice(0, 2).join(", ")}`).join("; ");
      out.push(`| \`${e.id}\` | ${pr(e)[1]} | ${e.count} | ${e.sessions} | ${e.machines.map(machineName).join(", ") || "?"} | `
        + `${esc(e.projects.slice(0, 3).map((p) => p.split("/").pop()).join(", ")) || "-"} | ${e.first ?? "?"}–${e.last ?? "?"} | `
        + `${esc(e.in_bitwarden.slice(0, 2).join(", ")) || "-"} | ${esc(disk) || "-"} | ${esc(e.jwt ?? "-")} |`);
    }
    const ctx = es.flatMap((e) => e.contexts.slice(0, 1)).slice(0, 3);
    if (ctx.length) out.push("", "הקשר (הערכים הוחלפו בסמן):", "", ...ctx.map((c) => `- \`${esc(c.slice(0, 220)).replace(/`/g, "'")}\``));
    const sids = [...new Set(es.flatMap((e) => e.session_ids))].sort().slice(0, 6);
    out.push("", "סשנים: " + sids.map((s) => `\`${s.slice(0, 8)}\``).join(", "), "");
  }
  return out.join("\n") + "\n";
}

// ── מקורות ────────────────────────────────────────────────────────────────
const TEXT_EXT = /\.(?:jsonl|json|md|txt|log)$/i;

export function walkFiles(path: string): string[] {
  const st = statSync(path);
  if (st.isFile()) return [path];
  return readdirSync(path, { withFileTypes: true }).flatMap((d) =>
    d.name === ".git" || d.name === "node_modules" ? [] : d.isDirectory() ? walkFiles(join(path, d.name)) : TEXT_EXT.test(d.name) ? [join(path, d.name)] : []);
}

/** כל blob של קובץ טקסט בהיסטוריה של ריפו, עם הנתיב שבו הופיע לראשונה. */
export function* gitBlobs(dir: string): Generator<{ path: string; text: string }> {
  const list = spawnSync("git", ["-C", dir, "rev-list", "--objects", "--all"], { encoding: "utf8", maxBuffer: 2 ** 30 });
  if (list.status !== 0) throw new Error(list.stderr);
  const seen = new Map<string, string>();
  for (const line of list.stdout.split("\n")) {
    const sp = line.indexOf(" ");
    if (sp < 0) continue;
    const sha = line.slice(0, sp), path = line.slice(sp + 1);
    if (TEXT_EXT.test(path) && !seen.has(sha)) seen.set(sha, path);
  }
  // cat-file --batch בקבוצות של 500, כדי לא להחזיק את כל ההיסטוריה בזיכרון
  const shas = [...seen.keys()];
  for (let i = 0; i < shas.length; i += 500) {
    const part = shas.slice(i, i + 500);
    const r = spawnSync("git", ["-C", dir, "cat-file", "--batch"], { input: part.join("\n") + "\n", maxBuffer: 2 ** 31 });
    if (r.status !== 0) throw new Error(r.stderr.toString());
    const buf = r.stdout as Buffer;
    let off = 0;
    for (const sha of part) {
      const nl = buf.indexOf(10, off);
      const [, type, size] = buf.subarray(off, nl).toString().split(" ");
      const n = Number(size);
      if (type === "blob") yield { path: seen.get(sha)!, text: buf.subarray(nl + 1, nl + 1 + n).toString("utf8") };
      off = nl + 1 + (type === "missing" ? 0 : n + 1);
    }
  }
}

/** סשן ומכונה מנתיב בארכיון: data/<machine>/<sessions|meta>/…/<session>.<ext> */
export function archiveSource(path: string): Pick<Source, "session" | "machine"> {
  const m = /^data\/([^/]+)\/[^/]+\/(?:.*\/)?([^/]+?)\.[a-z]+$/i.exec(path);
  return m ? { machine: m[1], session: m[2] } : { session: path };
}

// ── CLI ──────────────────────────────────────────────────────────────────
if (import.meta.main) {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const opt = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const opts = (name: string) => argv.flatMap((a, i) => (a === name && argv[i + 1] ? [argv[i + 1]] : []));
  const today = opt("--date") ?? new Date().toISOString().slice(0, 10);

  if (cmd === "render") {
    const [, input, output] = argv;
    const only = opt("--machines")?.split(","), not = opt("--not-machines")?.split(",");
    let rows: InventoryRow[] = JSON.parse(readFileSync(input, "utf8"));
    if (only) rows = rows.filter((e) => e.machines.length && e.machines.every((m) => only.includes(m)));
    if (not) rows = rows.filter((e) => !(e.machines.length && e.machines.every((m) => not.includes(m))));
    // הקשר מסשן של מכונה שהוצאה מהמסמך אינו נכנס אליו
    if (not) for (const e of rows) if (e.machines.some((m) => not.includes(m))) e.contexts = [];
    const title = opt("--title") ?? "מצאי סודות להחלפה";
    const intro = `---\ntitle: "${title}"\naudience: [agents]\n---\n\n# ${title}\n\n`
      + `נבנה ב־${today} ב־\`sessions-scrub/inventory.ts\`, בלי ערכים. מזהה של טוקן הוא 8 התווים הראשונים של SHA-256 של הערך, `
      + `כמו בסמן \`[REDACTED:rule:fp]\` של המייצא; לסיסמה מזהה אטום \`pw-NNN\`. רשומה שנמצאת במאגר הסודות המתים מסומנת "מת".`;
    writeFileSync(output, render(rows, intro, today));
    console.error(`render: ${rows.length} rows → ${output}`);
  } else if (cmd === "collect") {
    const out = opt("--out");
    if (!out) { console.error("--out FILE.json is required"); process.exit(2); }
    const key = loadKey();
    const c = new Collector(key);

    for (const dir of opts("--git")) {
      let n = 0, hits = 0;
      for (const b of gitBlobs(dir)) {
        const src = archiveSource(b.path);
        hits += c.add(b.text, { ...src, field: "archive" }, b.path.endsWith(".json"));
        if (++n % 5000 === 0) console.error(`git ${dir}: ${n} blobs`);
      }
      console.error(`git ${dir}: ${n} blobs, ${hits} findings`);
    }
    const machines = opts("--machine");
    opts("--files").forEach((p, i) => {
      let n = 0;
      for (const f of walkFiles(p)) {
        let t: string;
        try { t = readFileSync(f, "utf8"); } catch { continue; }
        c.add(t, { session: f.replace(homedir(), "~"), machine: machines[i] ?? machines[0], field: "file" }, f.endsWith(".json"));
        n++;
      }
      console.error(`files ${p}: ${n}`);
    });
    if (argv.includes("--from-db")) {
      const { collectFromDb } = await import("./inventory-db");
      await collectFromDb(c, { db: opt("--db"), heavy: !argv.includes("--no-heavy") });
    }

    if (argv.includes("--bitwarden")) {
      const r = spawnSync("bw-mcp-cli", ["list", "items"], { encoding: "utf8", maxBuffer: 1 << 28 });
      if (r.status !== 0) { console.error("bitwarden: bw-mcp-cli failed"); process.exit(1); }
      const items = (JSON.parse(r.stdout) as any[]).map((it) => ({
        name: String(it.name),
        values: [it.login?.password, it.notes, it.sshKey?.privateKey, ...(it.fields ?? []).map((f: any) => f.value)].filter((v): v is string => typeof v === "string" && v.length >= 4),
      }));
      c.markBitwarden(items);
      console.error(`bitwarden: ${items.length} items`);
    }
    const local = opt("--disk-local");
    if (local) {
      for (const f of configFiles([])) {
        let t: string;
        try { if (statSync(f).size > 2_000_000) continue; t = readFileSync(f, "utf8"); } catch { continue; }
        c.markDiskWords(configWords(t), f.replace(homedir(), "~"), local);
      }
    }
    for (const spec of opts("--disk-hashes")) {
      const at = spec.lastIndexOf(":");
      c.markDisk(readFileSync(spec.slice(0, at), "utf8"), spec.slice(at + 1));
    }
    const rows = toJson(c, loadRegistry(registryPaths(opts("--registry"))));
    writeFileSync(out, JSON.stringify(rows, null, 1), { mode: 0o600 });
    console.error(`entries: ${rows.length} (passwords ${rows.filter((r) => r.password).length}); dead ${rows.filter((r) => r.dead).length}; `
      + `in bitwarden ${rows.filter((r) => r.in_bitwarden.length).length}; on disk ${rows.filter((r) => Object.keys(r.on_disk).length).length}`);
  } else {
    console.error("Usage: inventory.ts collect --out FILE.json [--git DIR] [--files PATH --machine M] [--from-db] … | render FILE.json OUT.md");
    process.exit(2);
  }
}
