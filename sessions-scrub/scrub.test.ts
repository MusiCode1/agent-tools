import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { dbTarget, openIndex } from "../agent-sessions-export/connection";
import { INDEXED_ROLES, SessionsDb, type DbSession } from "../agent-sessions-export/db";
import { messageId, sha } from "../agent-sessions-export/message-id";
import { redact } from "../agent-sessions-export/redact";
import { decodeWtf8 } from "./core";

// כל בדיקה מריצה את scrub כתהליך נפרד; תחת עומס זה לוקח יותר מ-5 שניות
setDefaultTimeout(60_000);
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
    await db.upsertSession(session, rawMessages());
    await db.close();
    // ייצוא ישן: מאז 2026-12-15 הכתיבה עצמה מסתירה את text (indexedText), ולכן
    // משחזרים את מה שמייצא ישן היה כותב: הטקסט הגולמי, ומזהה שנגזר ממנו
    const idx = openIndex(dbTarget(dbPath));
    const raw = rawMessages();
    const tool = raw[2];
    await idx.execute({
      sql: "INSERT INTO messages(id,content_hash,session_id,seq,role,text) VALUES(?,?,?,1,'tool',?)",
      args: [messageId(session.machine, session.agent, "sess-1", "1+1", sha(tool.content)), sha(tool.content), "sess-1", tool.content],
    });
    await idx.execute({
      sql: "UPDATE messages SET heavy=? WHERE role='assistant' AND seq=1",
      args: [deflateSync(Buffer.from(JSON.stringify(raw[1].heavy)))],
    });
    const ordered = [raw[0], raw[1], raw[3], tool];
    const positions = ["0", "1", "2", "1+1"];
    const rows = (await idx.execute("SELECT rowid, id, session_id, role, text FROM messages ORDER BY rowid")).rows;
    for (const [i, r] of rows.entries()) {
      const text = ordered[i].content;
      if (text === r.text) continue;
      const id = messageId(session.machine, session.agent, String(r.session_id), positions[i], sha(text));
      const fts = INDEXED_ROLES.has(String(r.role));
      if (fts) await idx.execute({ sql: "INSERT INTO messages_fts(messages_fts, rowid, text) VALUES('delete', ?, ?)", args: [r.rowid, r.text] });
      await idx.execute({ sql: "UPDATE messages SET text = ?, content_hash = ?, id = ? WHERE rowid = ?", args: [text, sha(text), id, r.rowid] });
      if (fts) await idx.execute({ sql: "INSERT INTO messages_fts(rowid, text) VALUES(?, ?)", args: [r.rowid, text] });
    }
    await idx.execute("CREATE VIRTUAL TABLE messages_words_fts USING fts5(text, content='messages', content_rowid='rowid')");
    await idx.execute("INSERT INTO messages_words_fts(rowid,text) SELECT rowid,text FROM messages WHERE role IN ('user','assistant')");
    idx.close();
    expect(await allBytes()).toContain(tokenValue);
    expect(await allBytes()).toContain("Sup3rSecretPw");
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
    expect(report.fingerprints[0].labels).toEqual(["CLOUDFLARE_API_TOKEN"]);
    const labels = report.labels.map((l: { label: string }) => l.label);
    expect(labels).toContain("postgres://app");
    expect(labels).toContain("CLOUDFLARE_API_TOKEN");
  });

  test("apply removes every copy, keeps FTS consistent, and is idempotent", async () => {
    const report = run("apply", "--apply");
    expect(report.rows_affected).toBe(4);
    const bytes = await allBytes();
    expect(bytes).not.toContain(tokenValue);
    expect(bytes).not.toContain("Sup3rSecretPw");
    const db = openIndex(dbTarget(dbPath));
    await db.execute("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')");
    await db.execute("INSERT INTO messages_words_fts(messages_words_fts) VALUES('integrity-check')");
    expect((await db.execute("SELECT count(*) AS n FROM messages_words_fts WHERE messages_words_fts MATCH 'please'")).rows[0].n).toBe(1);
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
  test("a lone surrogate in stored text is read without crashing and left for manual handling", async () => {
    const enc = new TextEncoder();
    // "hi " + ED A0 80 (surrogate בודד) + " " + השורה הסודית
    const bytes = new Uint8Array([...enc.encode("hi "), 0xed, 0xa0, 0x80, ...enc.encode(` ${secretLine}`)]);
    const db = openIndex(dbTarget(dbPath));
    await db.execute({ sql: `INSERT INTO messages(id, content_hash, session_id, seq, role, ts, text)
      SELECT 'lone-1', 'h', session_id, 99, 'user', 0, CAST(? AS TEXT) FROM sessions LIMIT 1`, args: [bytes] });
    db.close();
    const report = run("apply", "--apply");
    expect(report.skipped_lone_surrogate).toBe(1);
    const db2 = openIndex(dbTarget(dbPath));
    const r = await db2.execute("SELECT hex(text) AS h FROM messages WHERE id = 'lone-1'");
    db2.close();
    expect(r.rows[0].h).toBe(Buffer.from(bytes).toString("hex").toUpperCase());
  });
});

test("decodeWtf8 keeps valid text and maps lone surrogates", () => {
  expect(decodeWtf8(new TextEncoder().encode("שלום abc"))).toEqual({ text: "שלום abc", loneSurrogates: false });
  const d = decodeWtf8(new Uint8Array([0x61, 0xed, 0xa0, 0x80, 0x62]));
  expect(d.loneSurrogates).toBe(true);
  expect(d.text).toBe("a\ud800b");
});
