import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { dbTarget, openIndex } from "../agent-sessions-export/connection";
import { SessionsDb, type DbSession } from "../agent-sessions-export/db";
import { redact } from "../agent-sessions-export/redact";

const dir = mkdtempSync(join(tmpdir(), "sessions-scrub-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const dbPath = join(dir, "sessions.db");
const state = join(dir, "state");

// ערכים סינתטיים בלבד
const tokenValue = "Q".repeat(6) + "ab12CD34ef56GH78ij90KL12mn34OP56";
const secretLine = `export CLOUDFLARE_API_TOKEN=${tokenValue}`;
const pwLine = `psql postgres://app:Sup3rSecretPw@db/x`;
const legacyLine = `key sk-proj-${"z".repeat(40)}`;

const session: DbSession = {
  external_id: "sess-1", machine: "m1", agent: "codex", project: "p", workspace: "/w",
  title: `run ${secretLine}`, started_at: "2026-12-01T10:00:00Z",
};
type Msg = Parameters<SessionsDb["upsertSession"]>[1][number];
const rawMessages = (): Msg[] => [
  { role: "user", content: `please run ${secretLine}`, created_at: "2026-12-01T10:00:01Z" },
  { role: "assistant", content: "ok", created_at: "2026-12-01T10:00:02Z",
    heavy: [{ type: "tool_result", output: `${pwLine}\n${secretLine}` }] as never },
  { role: "tool", content: `tool output ${pwLine}`, aside: true, created_at: "2026-12-01T10:00:03Z" },
  { role: "assistant", content: legacyLine.replace(/sk-proj-z+/, "[REDACTED:openai]"), created_at: "2026-12-01T10:00:04Z",
    extra: { note: secretLine } },
];

function run(...args: string[]) {
  const env = { ...process.env, SESSIONS_SCRUB_STATE: state };
  delete env.SESSIONS_DB_URL; delete env.AGENT_SESSIONS_DB; delete env.SESSIONS_DB_HEAVY_URL;
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "scrub.ts"), ...args, "--db", dbPath], { env });
  const stdout = r.stdout.toString();
  if (r.exitCode !== 0) throw new Error(`scrub ${args.join(" ")} failed: ${r.stderr.toString()}\n${stdout}`);
  const path = stdout.match(/^report: (.+)$/m)![1];
  return JSON.parse(readFileSync(path, "utf8"));
}

async function allBytes(): Promise<string> {
  const db = openIndex(dbTarget(dbPath));
  const m = await db.execute("SELECT text, extra, heavy FROM messages");
  const s = await db.execute("SELECT title, meta FROM sessions");
  db.close();
  const heavy = m.rows.map((r) => r.heavy ? inflateSync(Buffer.from(r.heavy as Uint8Array)).toString() : "");
  return JSON.stringify([m.rows.map((r) => [r.text, r.extra]), heavy, s.rows]);
}

describe("sessions-scrub on a local database", () => {
  test("an old export left secrets that the new rules catch", async () => {
    const db = await SessionsDb.open(dbPath);
    // ייצוא ישן: הטקסט כפי שהכללים הישנים השאירו אותו
    await db.upsertSession(session, rawMessages());
    await db.close();
    expect(await allBytes()).toContain(tokenValue);
  });

  test("scan reports without writing and without values", async () => {
    const before = await allBytes();
    const report = run("scan");
    expect(await allBytes()).toBe(before);
    expect(report.rows_affected).toBe(4);
    expect(report.by_rule.env).toBeGreaterThan(0);
    expect(report.by_rule["url-password"]).toBeGreaterThan(0);
    expect(report.id_unresolved).toBe(0);
    expect(JSON.stringify(report)).not.toContain(tokenValue);
    expect(JSON.stringify(report)).not.toContain("Sup3rSecretPw");
    expect(report.fingerprints.length).toBe(1);
    expect(report.fingerprints[0].count).toBeGreaterThan(1);
  });

  test("apply removes every copy, keeps FTS consistent, and is idempotent", async () => {
    const report = run("apply", "--apply");
    expect(report.rows_affected).toBe(4);
    const bytes = await allBytes();
    expect(bytes).not.toContain(tokenValue);
    expect(bytes).not.toContain("Sup3rSecretPw");
    const db = openIndex(dbTarget(dbPath));
    await db.execute("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')");
    const hit = await db.execute({ sql: "SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH ?", args: [`"${tokenValue.slice(6, 20)}"`] });
    expect(Number(hit.rows[0].n)).toBe(0);
    const clean = await db.execute({ sql: "SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH ?", args: ['"please run"'] });
    expect(Number(clean.rows[0].n)).toBe(1);
    db.close();
    expect(run("apply", "--apply").rows_affected).toBe(0);
  });

  test("a re-export with the new rules adds no duplicates", async () => {
    const db = openIndex(dbTarget(dbPath));
    const before = Number((await db.execute("SELECT count(*) AS n FROM messages")).rows[0].n);
    db.close();
    const sdb = await SessionsDb.open(dbPath);
    const added = await sdb.upsertSession(session, rawMessages().map((m) => ({ ...m, content: redact(m.content ?? "") })));
    await sdb.close();
    expect(added).toBe(0);
    const db2 = openIndex(dbTarget(dbPath));
    expect(Number((await db2.execute("SELECT count(*) AS n FROM messages")).rows[0].n)).toBe(before);
    db2.close();
  });
});
