import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findStores, readStore } from "./cursor-store";
import { check, record, type Health, type Lookup } from "./source-health";

const NOW = Date.parse("2026-01-10T12:00:00Z");
const HOUR = 3_600_000;
let home: string;

const claude = (rel: string, hoursAgo: number, n = 2) => {
  const p = join(home, ".claude", "projects", rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, Array.from({ length: n }, (_, i) => JSON.stringify({
    type: "user", uuid: `u${i}`, sessionId: "s", timestamp: "2026-01-01T00:00:00Z", cwd: "/x", message: { role: "user", content: `text ${i}` },
  })).join("\n") + "\n");
  utimesSync(p, (NOW - hoursAgo * HOUR) / 1000, (NOW - hoursAgo * HOUR) / 1000);
};
const db = (counts: Record<string, number>): Lookup => ({ has: (id) => id in counts, counts: async () => new Map(Object.entries(counts)) });
const problems = (h: Health) => h.problems.map((p) => `${p.source} ${p.kind} ${p.id}`);

beforeAll(() => {
  home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "health-"));
  claude("p/stored.jsonl", 5);
  claude("p/behind.jsonl", 5);
  claude("p/lost.jsonl", 5);
  claude("p/live.jsonl", 0.1);
  claude("a/b/c/d/e/deep.jsonl", 5);
  writeFileSync(join(home, ".claude", "projects", "p", "meta.jsonl"), '{"type":"summary"}\n');
  utimesSync(join(home, ".claude", "projects", "p", "meta.jsonl"), 1, 1);
  const sdk = join(home, ".cursor", "projects", "p", "sdk-agent-store", "x");
  mkdirSync(join(sdk, "agents", "hash"), { recursive: true });
  const index = new Database(join(sdk, "index.db"));
  index.exec("create table agents (agent_id text, workspace_ref text); insert into agents values ('agent-1', '/w')");
  index.close();
  const store = new Database(join(sdk, "agents", "hash", "store.db"));
  store.exec("create table meta (key text, value text); create table blobs (id text, data blob)");
  store.query("insert into meta values ('0', ?)").run(Buffer.from(JSON.stringify({ agentId: "agent-1" })).toString("hex"));
  store.query("insert into blobs values ('1', ?)").run(Buffer.from(JSON.stringify({ role: "user", content: "text" })));
  store.close();
  utimesSync(join(sdk, "agents", "hash", "store.db"), (NOW - 5 * HOUR) / 1000, (NOW - 5 * HOUR) / 1000);
  const oc = join(home, ".local", "share", "opencode");
  mkdirSync(oc, { recursive: true });
  // A future layout: the conversation sits in a table the reader has never heard of.
  const d = new Database(join(oc, "opencode.db"));
  d.exec("create table session (id text, title text); create table message_v9 (session_id text, time_updated integer, data text)");
  d.query("insert into message_v9 values ('ses_new', ?, '{}')").run(NOW - 5 * HOUR);
  d.close();
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

test("every way a conversation can be lost is reported", async () => {
  const h = await check(home, db({ "agent-1": 1, stored: 2, behind: 1 }), NOW);
  expect(problems(h).sort()).toEqual([
    "claude_code behind behind", "claude_code missing lost", "claude_code unopened deep.jsonl", "opencode empty ses_new",
  ]);
  expect(h.sources.claude_code).toMatchObject({ onDisk: 6, inDb: 2, noTalk: 1, tooNew: 1, problems: 3 });
});

test("an unreachable database hides nothing that is already known", async () => {
  const dir = mkdtempSync(join(home, "state-"));
  record(await check(home, db({ "agent-1": 1, stored: 2, behind: 1 }), NOW), dir);
  const down = await check(home, null, NOW);
  expect(problems(down).sort()).toEqual(["claude_code unopened deep.jsonl", "opencode empty ses_new"]);
  record(down, dir);
  expect(JSON.parse(readFileSync(join(dir, "health.json"), "utf8")).problems.length).toBe(4);
  record(await check(home, db({ "agent-1": 1, stored: 2, behind: 2, lost: 2 }), NOW), dir);
  const events = readFileSync(join(dir, "health-events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(events.map((e) => e.event)).toEqual(["appeared", "appeared", "appeared", "appeared", "db-unreachable", "gone", "gone"]);
});

test("health counts dialogue without marker rows or Guardian review sessions", async () => {
  const temp = mkdtempSync(join(home, "filtered-"));
  const sid = "01a00000-0000-7000-8000-000000000001";
  const review = "01a00000-0000-7000-8000-000000000002";
  const codex = join(temp, ".codex");
  const sessions = join(codex, "archived_sessions");
  mkdirSync(sessions, { recursive: true });
  const put = (id: string, records: unknown[]) => {
    const path = join(sessions, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
    writeFileSync(path, records.map(record => JSON.stringify(record)).join("\n") + "\n");
    utimesSync(path, (NOW - 5 * HOUR) / 1000, (NOW - 5 * HOUR) / 1000);
  };
  const item = (payload: unknown) => ({ type: "response_item", timestamp: "2026-01-01T00:00:00Z", payload });
  const dialogue = item({ type: "message", role: "user", content: [{ type: "input_text", text: "Question" }] });
  put(sid, [dialogue, item({ type: "function_call", name: "test", arguments: "{}" }),
    item({ type: "message", role: "assistant", content: [{ type: "output_text", text: "[thinking: omitted]" }] })]);
  put(review, [dialogue]);
  writeFileSync(join(codex, "session_index.jsonl"), JSON.stringify({ id: review, thread_name: "Guardian review" }) + "\n");
  const health = await check(temp, db({ [sid]: 1 }), NOW);
  expect(health.problems).toEqual([]);
  expect(health.sources.codex).toMatchObject({ inDb: 1, noTalk: 1 });
});

test("Cursor SDK stores are read with their agent id and workspace", () => {
  const [st] = findStores(home);
  expect(st!.kind).toBe("sdk");
  expect(readStore(st!.path, st!.kind)).toMatchObject({ agentId: "agent-1", cwd: "/w", messages: [{ role: "user", content: "text" }] });
});
