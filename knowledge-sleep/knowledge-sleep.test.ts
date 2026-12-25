import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { askCalls, parseResults, resultSources } from "./ask";
import { clean } from "./clean";
import { find } from "./validate";
import { collect } from "./collect";
import { score } from "./episodes";
import { ask, HOUR, Machine, NOW, uuid, type Step } from "./fixture";
import { night } from "./main";
import { choose, covers, current, readPages } from "./pages";
import { Knowledge } from "./knowledge";
import { load } from "./state";
import { jsStrings, parseShell, workdirs } from "./shell";

const machines: Machine[] = [];
const machine = (change?: (raw: any) => void) => { const m = new Machine(change); machines.push(m); return m; };
afterAll(() => machines.forEach((m) => rmSync(m.home, { recursive: true, force: true })));

const fresh = { version: 1 as const, cursor: null, floor: 0, seen: {}, deferred: [], pending: [], proposals: [], scans: { key: "", files: {} }, relatives: {} };
const gather = (m: Machine, state: Parameters<typeof collect>[1] = fresh, now = NOW) => collect(m.config, state, now, 7);
const run = (m: Machine, options: Partial<Parameters<typeof night>[1]> = {}) => night(m.config, { analysis: true, scheduled: false, firstDays: 7, now: NOW, ...options });
const search: Step = { run: 'ask --howto "widget port"', out: ask("widget port", { paths: ["wiki/tools/gear.md"] }) };
const files = (dir: string): string[] => existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).map((f) => join(dir, f)).filter((f) => statSync(f).isFile()) : [];
const seen = (m: Machine) => existsSync(join(m.home, "seen/input")) ? readFileSync(join(m.home, "seen/input"), "utf8") : "";
const calls = (m: Machine) => readFileSync(join(m.home, "seen/calls"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; env: string[] });

describe("commands", () => {
  const terms = (s: string) => askCalls(parseShell(s)).map((c) => c.term);
  test("finds searches in compound commands", () => {
    expect(terms(`cd /x && ask --howto "a b" -n 5 | head -20; if true; then ask 'c'; fi`)).toEqual(["a b", "c"]);
    expect(terms("x=$(ask inner)")).toEqual(["inner"]);
    expect(terms("timeout 20 ask --kind runbook late")).toEqual(["late"]);
  });
  test("ignores text that only mentions ask", () => {
    expect(terms(`echo "ask me"; rg ask .; cat <<'E'\nask nothing\nE\nask --help; ask session abc # ask no`)).toEqual([]);
  });
  test("reads commands out of Codex JavaScript", () => {
    expect(jsStrings('// "no"\ntools.exec_command({cmd: "ask \\"q\\u0041\\""}); tools.x({cmd: `ask ${v} z`})')).toEqual(['ask "qA"', "ask $ z"]);
  });
  test("reads both output formats, plain and wrapped in JSON", () => {
    const text = ask("t", { paths: ["wiki/a.md", "wiki/b.md"], projects: ["app"] });
    for (const form of [text, JSON.stringify({ output: text })]) expect(parseResults(form)[0]).toMatchObject({ term: "t", paths: ["Projects/kb/wiki/a.md", "Projects/kb/wiki/b.md"], sessionProjects: ["app"], problems: [] });
    expect(parseResults(ask("t"))[0]!.problems).toEqual(["zero"]);
    expect(parseResults(ask("t", { projects: ["app"] }))[0]!.problems).toEqual(["zero"]);
    expect(parseResults(ask("t").replace("knowledge: אין תוצאות", "knowledge: לא הוצגו תוצאות (נסרקו 9)"))[0]!.problems).toEqual(["partial"]);
    const bare = ask("t", { paths: ["x"] }).replace("  A title · x   [wiki]", "  kb/wiki/a.md  (+2 עותקים)\n           context wiki/c.md\n  kb/wiki/b.md\n  T · kb/wiki/d.md   [wiki · x]  (+1 עותקים)");
    expect(parseResults(bare)[0]!.paths).toEqual(["kb/wiki/a.md", "kb/wiki/b.md", "kb/wiki/d.md"]);
    expect(parseResults(ask("t", { paths: ["a.md"], warning: "sessions לא זמין" }))[0]!.problems).toEqual(["error"]);
    expect(parseResults(ask("t", { paths: ["a.md"], warning: "הפלט קוצר" }))[0]!.problems).toEqual(["truncated"]);
    expect(parseResults(JSON.stringify({ term: "t", results: [{ source: "knowledge", hits: [] }], output_truncated: true }))[0]!.problems.sort()).toEqual(["truncated", "zero"]);
    expect(resultSources(ask("t", { sources: "knowledge,comms" }))).toEqual(["knowledge", "comms"]);
  });
});

for (const client of ["claude", "codex"] as const) describe(`${client} sessions`, () => {
  test("one episode with its queries, results and opened file", () => {
    const m = machine();
    m.session({ client, id: uuid(1), steps: [{ user: "CANARY_USER" }, { text: "Looking for the port." },
      { run: 'ask "widget"', out: ask("widget") }, search, { read: join(m.repo, "wiki/tools/widget.md") }, { text: "It is there." }] });
    const { episodes, counts } = gather(m);
    expect(counts).toMatchObject({ accepted: 1, episodes: 1, rejected: {} });
    expect(episodes[0]).toMatchObject({ client, project: "app", opened: [{ project: "kb", path: "wiki/tools/widget.md" }] });
    expect(episodes[0]!.queries.map((q) => [q.term, q.problems, q.paths])).toEqual([["widget", ["zero"], []], ["widget port", [], ["kb/wiki/tools/gear.md"]]]);
    expect(score(episodes[0]!).signals).toEqual(["zero_results", "reformulated", "opened_file_never_listed"]);
    expect(JSON.stringify(episodes)).not.toMatch(/CANARY|Looking|It is there/);
  });

  test("a user message, a long pause and a new subject each start another episode", () => {
    const m = machine();
    const q = (t: string): Step => ({ run: `ask "${t}"`, out: ask(t, { paths: ["wiki/tools/gear.md"] }) });
    m.session({ client, id: uuid(1), steps: [q("alpha one"), { user: "next" }, q("alpha two"), { wait: HOUR / 2 }, q("alpha three"), { read: join(m.repo, "wiki/tools/gear.md") }, q("beta four")] });
    expect(gather(m).episodes.map((e) => e.queries[0]!.term)).toEqual(["alpha one", "alpha two", "alpha three", "beta four"]);
  });

  const refused: [string, string, (m: Machine) => Partial<Parameters<Machine["session"]>[0]>][] = [
    ["a directory that is not listed", "unlisted_directory", (m) => ({ cwd: join(m.home, "Projects/other") })],
    ["a directory with a listed name as prefix", "unlisted_directory", (m) => ({ cwd: join(m.home, "Projects/app-private") })],
    ["a route to another archive", "routed_elsewhere", (m) => ({ cwd: join(m.home, "Projects/app/secret") })],
    ["a scratch directory as the start", "unlisted_directory", () => ({ cwd: "/tmp/scratch" })],
    ["a private path in a command", "deny:diary_vault", () => ({ steps: [search, { run: "ls /mnt/diary-place" }] })],
    ["a private tool", "deny:messages", () => ({ steps: [search, { tool: "mcp__mail_read", input: {} }] })],
    ["a personal source", "private_source", () => ({ steps: [search, { run: "ask x --comms" }] })],
    ["a shortened personal source", "private_source", () => ({ steps: [search, { run: "ask x --dia" }] })],
    ["a personal source by --src", "private_source", () => ({ steps: [search, { run: "ask x --src knowledge,diary" }] })],
    ["a personal subcommand", "private_source", () => ({ steps: [search, { run: "ask contacts y" }] })],
    ["personal results from a hidden command", "private_source", () => ({ steps: [search, { run: "./script", out: ask("x", { sources: "comms" }) }] })],
    ["a personal subcommand on the next line", "private_source", () => ({ steps: [search, { run: "ask \\\n  msg abc" }] })],
    ["a personal subcommand from a loop", "private_source", () => ({ steps: [search, { run: "for c in chats contacts; do ask $c x; done" }] })],
    ["a personal source after a space", "private_source", () => ({ steps: [search, { run: 'ask x --src "knowledge, comms" | tail' }] })],
    ["a personal source on the next line", "private_source", () => ({ steps: [search, { run: "ask x --src \\\n comms | tail" }] })],
    ["a personal source from a variable", "private_source", () => ({ steps: [search, { run: "S=comms; ask x --src $S | tail" }] })],
    ["a move to a directory that is not listed", "unlisted_directory", () => ({ steps: [search, { run: "cd /srv/other && ls" }] })],
    ["this process", "own_process", () => ({ steps: [search, { run: "ls ~/.local/state/knowledge-sleep" }] })],
  ];
  for (const [name, reason, change] of refused) test(`refuses ${name}`, () => {
    const m = machine();
    m.session({ client, id: uuid(1), steps: [search], ...change(m) });
    const { episodes, counts } = gather(m);
    expect(episodes).toEqual([]);
    expect(Object.keys(counts.rejected)).toContain(reason);
  });

  test("a private relative does not refuse a clean session", () => {
    const m = machine();
    m.session({ client, id: uuid(1), steps: [{ text: "CANARY" }, search] });
    m.session({ client, id: uuid(2), steps: [{ text: "x" }], start: NOW - 90 * 24 * HOUR });
    m.session({ client: "codex", id: uuid(3), steps: [{ run: "ls /diary-place" }], start: NOW - 90 * 24 * HOUR });
    m.link(uuid(2), uuid(1));
    expect(gather(m).counts).toMatchObject({ accepted: 1, searches: { clean: 1 } });
    m.thread("other", [uuid(3)]); m.t3(["orchestration_v2_projection_subagents", "p-" + uuid(2), "other"]);
    const { counts, episodes } = gather(m);
    expect(counts).toMatchObject({ accepted: 1, searches: { related: 1 } });
    expect(JSON.stringify(episodes)).not.toContain("CANARY");
  });

  const before: [string, Step][] = [["an experiment", { run: "ls lab-run" }], ["words of the user", { user: "look in lab-run" }], ["a notice in the user's name", { user: "<task-notification>lab-run</task-notification>" }]];
  test("only what ended before the first event that says nothing about the subject is taken, also on later nights", () => {
    for (const [name, event] of before) {
      const m = machine(), late: Step = { run: "ask 'CANARY late'", out: ask("CANARY late") };
      m.session({ client, id: uuid(1), steps: [search, { user: "next" }, late, ...("user" in event && !event.user.startsWith("<") ? [{ user: "x" }] : []), event, { user: "next" }, late] });
      const first = gather(m), terms = first.episodes.map((e) => e.queries[0]!.term);
      if (name !== "words of the user") expect([name, terms]).toEqual([name, ["widget port"]]);
      else expect(terms).toEqual(["widget port", "CANARY late"]); // The message before it had closed the second one.
      expect(first.counts).toMatchObject({ partly: 1, accepted: 0 });
      m.session({ client, id: uuid(1), steps: [search, { user: "next" }, late, event, { user: "next" }, late, { wait: 20 * HOUR }, late] });
      const later = gather(m, first.next, NOW + 24 * HOUR).episodes.flatMap((e) => e.queries.map((q) => q.term));
      expect([name, later]).toEqual([name, name === "words of the user" ? ["widget port", "CANARY late"] : ["widget port"]]); // The fixture gives every call a new id.
    }
  });

  const subject: [string, Step][] = [["a directory that is not listed", { run: "cd ~/Projects/other" }], ["a private path", { run: "ls /mnt/diary-place" }],
    ["ordinary words in a web search", { tool: "WebSearch", input: { query: "the wedding" } }], ["ordinary words in a request to another agent", { tool: "Agent", input: { prompt: "the wedding" } }], ["a term from a variable", { run: 'ask "$T"', out: ask("wedding list") }], ["a private tool", { tool: "mcp__mail_read", input: {} }], ["private results", { run: "./script", out: ask("x", { sources: "comms" }) }],
    ["words of the user", { user: "look in diary-place" }], ["ordinary words of the user", { user: "the wedding" }], ["ordinary words in a search", { run: "ask 'wedding list'" }], ["words after a reminder", { user: "<system-reminder>x</system-reminder>\nlook in diary-place" }],
    ["words after a caveat", { user: "Caveat: look in diary-place" }], ["a decoded line break", { tool: "Agent", input: { prompt: "first\nchatcli sync" } }]];
  test("a private subject leaves nothing, also of what came long before and when another event came first", () => {
    for (const [name, event] of subject) for (const first of [[], [{ run: "ls lab-run" }]] as Step[][]) {
      const m = machine();
      m.session({ client, id: uuid(1), steps: [search, { user: "next" }, { wait: HOUR }, ...first, event] });
      expect([name, gather(m).counts]).toMatchObject([name, { partly: 0, accepted: 0, episodes: 0 }]);
    }
    const m = machine(); // Ordinary words are common in code.
    m.session({ client, id: uuid(1), steps: [search, { run: "cat wedding.ts" }] });
    expect(gather(m).counts.accepted).toBe(1);
  });

  test("the answer to a question is judged as the user's words", () => {
    const m = machine(), path = m.session({ client, id: uuid(1), steps: [search, { tool: client === "claude" ? "AskUserQuestion" : "request_user_input", input: { q: "where?" } }] });
    const lines = readFileSync(path, "utf8").trim().split("\n"), last = JSON.parse(lines.pop()!);
    if (client === "claude") last.message.content[0].content = "the wedding"; else last.payload.output = [{ type: "input_text", text: "the wedding" }];
    writeFileSync(path, [...lines, JSON.stringify(last)].join("\n") + "\n"); utimesSync(path, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
    expect(gather(m).counts.rejected).toEqual({ "deny:personal_life": 1 });
  });

  test("another file of the same session sets the limit too", () => {
    for (const [event, left] of [["ls /diary-place", 0], ["cd /srv/other", 0], ["ls lab-run", 1]] as const) {
      const m = machine();
      m.session({ client, id: uuid(1), dir: client === "claude" ? "-one" : "2030/01/09", start: NOW - 9 * HOUR, steps: [search, { user: "next" }, { run: event }] });
      m.session({ client, id: uuid(1), steps: [{ run: "ask 'CANARY later'", out: ask("CANARY later") }] });
      const { episodes } = gather(m);
      expect([event, episodes.length, JSON.stringify(episodes).includes("CANARY")]).toEqual([event, left, false]);
    }
  });

  test("a start that is not listed leaves nothing, and neither does an event without a time", () => {
    const m = machine();
    m.session({ client, id: uuid(1), cwd: join(m.home, "Projects/other"), steps: [search, { user: "next" }, search] });
    expect(gather(m).counts).toMatchObject({ partly: 0, accepted: 0, rejected: { unlisted_directory: 1 } });
  });

  test("a damaged record refuses the session, and a line still being written does not", () => {
    const m = machine();
    const path = m.session({ client, id: uuid(1), steps: [search] });
    const kind = client === "claude" ? '"type":"user"' : '"type":"response_item"';
    const touch = () => utimesSync(path, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
    appendFileSync(path, `{${kind}`); touch();
    expect(gather(m).counts.accepted).toBe(1);
    appendFileSync(path, "\n"); touch();
    expect(gather(m).counts.rejected).toEqual({ unreadable_records: 1 });
  });
});

describe("findings of the review", () => {
  test("a private child leaves its parent usable, and a private parent does not leave its fork usable", () => {
    for (const client of ["claude", "codex"] as const) {
      const m = machine();
      const child = client === "claude" ? { client, id: "agent-x", dir: `-app/${uuid(1)}/subagents` } : { client, id: uuid(2), parent: uuid(1) };
      m.session({ client, id: uuid(1), steps: [{ text: "x" }, search] });
      m.session({ ...child, steps: [{ run: "ls /diary-place" }] });
      expect(gather(m).counts).toMatchObject({ accepted: 1, searches: { related: 1 } });
      const n = machine();
      n.session({ client, id: uuid(1), steps: [{ text: "x" }, { run: "ls /diary-place" }] });
      n.session({ ...child, steps: [search] });
      expect(gather(n).counts).toMatchObject({ accepted: 0, partly: 0, rejectedByOrigin: { inherited: 1 } });
    }
  });

  test("a session is refused when anything above it started elsewhere, is unknown, or is about a private subject", () => {
    const other = (m: Machine) => m.session({ client: "codex", id: uuid(2), cwd: join(m.home, "Projects/other"), steps: [{ text: "x" }] });
    const good = (m: Machine) => m.session({ client: "codex", id: uuid(2), steps: [{ text: "x" }] });
    const child = { lineage: { parentThreadId: "p", relationshipToParent: "subagent" } };
    const cases: [string, string | null, (m: Machine) => void][] = [
      ["good parent", null, (m) => { good(m); m.thread("p", [uuid(2)]); m.thread("c", [uuid(1)], { payload: child }); }],
      ["parent elsewhere", "private_origin", (m) => { other(m); m.thread("p", [uuid(2)]); m.thread("c", [uuid(1)], { payload: child }); }],
      ["project of the parent elsewhere", "private_origin", (m) => { good(m); m.thread("p", [uuid(2)], { project: "other" }); m.thread("c", [uuid(1)], { payload: child }); }],
      ["parent of a client that is not read", null, (m) => { m.thread("p", [uuid(8)]); m.thread("c", [uuid(1)], { payload: child }); }],
      ["parent in a general directory", null, (m) => { m.session({ client: "codex", id: uuid(2), cwd: join(m.home, "Projects/general"), steps: [search] }); m.thread("p", [uuid(2)], { project: "general" }); m.thread("c", [uuid(1)], { payload: child }); }],
      ["parent in a general directory with a private subject", "private_origin", (m) => { m.session({ client: "codex", id: uuid(2), cwd: join(m.home, "Projects/general"), steps: [{ user: "the wedding" }] }); m.thread("p", [uuid(2)], { project: "general" }); m.thread("c", [uuid(1)], { payload: child }); }],
      ["parent in a general directory that visited others", null, (m) => { m.session({ client: "codex", id: uuid(2), cwd: join(m.home, "Projects/general"), steps: [{ run: "cd /srv/other" }] }); m.thread("p", [uuid(2)], { project: "general" }); m.thread("c", [uuid(1)], { payload: child }); }],
      ["fork from a general directory", "inherited", (m) => { m.session({ client: "codex", id: uuid(2), cwd: join(m.home, "Projects/general"), steps: [search] }); m.thread("p", [uuid(2)], { project: "general" }); m.thread("c", [uuid(1)], { payload: { lineage: { parentThreadId: "p", relationshipToParent: "fork" } } }); }],
      ["parent that is gone", "private_origin", (m) => { m.thread("c", [uuid(1)], { payload: child }); }],
      ["grandparent elsewhere", "private_origin", (m) => { good(m); m.thread("g", [uuid(9)], { project: "other" }); m.thread("p", [uuid(2)], { payload: { lineage: { parentThreadId: "g", relationshipToParent: "subagent" } } }); m.thread("c", [uuid(1)], { payload: child }); }],
      ["opened by an unknown agent", "private_origin", (m) => m.thread("c", [uuid(1)], { payload: { createdBy: "agent" } })],
      ["opened by an agent elsewhere", "private_origin", (m) => { other(m); m.thread("p", [uuid(2)]); m.thread("c", [uuid(1)], { payload: { createdBy: "agent" } }); m.t3(["orchestration_v2_projection_messages", "c", "user", "2030", JSON.stringify({ senderThreadId: "p" })]); }],
      ["opened by the user", null, (m) => m.thread("c", [uuid(1)], { payload: { createdBy: "user" } })],
      ["private title", "denied_thread", (m) => m.thread("c", [uuid(1)], { payload: { title: "about diary-place" } })],
      ["private title above", "denied_thread", (m) => { good(m); m.thread("p", [uuid(2)], { payload: { title: "about diary-place" } }); m.thread("c", [uuid(1)], { payload: child }); }],
      ["fork of a thread that was rejected", "inherited", (m) => { m.session({ client: "codex", id: uuid(2), steps: [{ run: "ls /diary-place" }] }); m.thread("p", [uuid(2)]); m.thread("c", [uuid(1)], { payload: { lineage: { parentThreadId: "p", relationshipToParent: "fork" } } }); }],
      ["fork of a session that is gone", "inherited", (m) => { m.thread("p", [uuid(8)]); m.thread("c", [uuid(1)], { payload: { lineage: { parentThreadId: "p", relationshipToParent: "fork" } } }); }],
      ["took over a thread from a rejected session", "inherited", (m) => { m.session({ client: "claude", id: uuid(2), steps: [{ run: "ls /diary-place" }] }); m.thread("c", [uuid(2), uuid(1)]); }],
      ["a rejected session in between", "inherited", (m) => { m.session({ client: "claude", id: uuid(2), steps: [{ run: "ls /diary-place" }] }); m.thread("c", [uuid(1), uuid(2)]);
        const db = new Database(join(m.home, "t3.sqlite")); db.exec(`UPDATE orchestration_v2_projection_provider_threads SET last_run_ordinal=3 WHERE provider_thread_id='pt-c-${uuid(1)}'`); db.close(); }],
      ["a rejected session took over later", null, (m) => { m.session({ client: "claude", id: uuid(2), steps: [{ run: "ls /diary-place" }] }); m.thread("c", [uuid(1), uuid(2)]); }],
    ];
    for (const [name, reason, prepare] of cases) {
      const m = machine();
      m.session({ client: "codex", id: uuid(1), steps: [search] }); prepare(m);
      const { counts } = gather(m);
      expect([name, counts.rejectedByOrigin, counts.accepted]).toEqual([name, reason ? { [reason]: 1 } : {}, reason ? 0 : 1]);
    }
  });

  test("in a doubtful family a term that needs any correction drops the episode", () => {
    for (const [term, kept] of [["widget port", true], ["mail a.b@example.test", false], ["call 050-123-4567", false]] as const) {
      const m = machine();
      m.session({ client: "codex", id: uuid(1), steps: [{ run: `ask '${term}'`, out: ask(term) }] });
      m.session({ client: "codex", id: uuid(2), steps: [{ run: "ls /diary-place" }] });
      expect(gather(m).counts).toMatchObject({ episodes: 1 });
      m.link(uuid(2), uuid(1));
      expect([term, gather(m).counts]).toMatchObject([term, { episodes: kept ? 1 : 0, rejectedTerms: kept ? 0 : 1 }]);
    }
    const m = machine(); // The printed term is known only from the output.
    m.session({ client: "codex", id: uuid(1), steps: [{ run: 'ask "$T"', out: ask("diary-place") }] });
    m.session({ client: "codex", id: uuid(2), steps: [{ run: "ls /diary-place" }] }); m.link(uuid(2), uuid(1));
    expect(gather(m).counts).toMatchObject({ episodes: 0, rejected: { "deny:diary_vault": 1 } });
  });

  test("a message that was sent while the agent worked is judged", () => {
    const m = machine(), path = m.session({ client: "claude", id: uuid(1), steps: [search, { user: "next" }, search] });
    const lines = readFileSync(path, "utf8").trim().split("\n");
    lines.splice(4, 0, JSON.stringify({ type: "attachment", timestamp: new Date(NOW - 5 * HOUR + 3500).toISOString(), attachment: { type: "queued_command", commandMode: "prompt", prompt: "see lab-run" } }));
    m.file("claude/projects/-app/" + basename(path), lines.join("\n") + "\n"); utimesSync(path, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
    expect(gather(m).counts).toMatchObject({ partly: 1, episodes: 1 });
  });

  test("standing instructions do not count as words of the user", () => {
    const m = machine();
    m.session({ client: "codex", id: uuid(1), steps: [{ user: "# AGENTS.md instructions for /x\n\n<INSTRUCTIONS>\ndiary-place\n</INSTRUCTIONS>" }, { user: "<environment_context>diary-place</environment_context>" }, search] });
    expect(gather(m).counts.accepted).toBe(1);
  });

  test("a worktree belongs to its repository only when Git says so", () => {
    const m = machine(), tree = join(m.home, "elsewhere/any-name"), fake = join(m.home, "elsewhere/kb");
    m.git("worktree", "add", "-q", tree, "-b", "side");
    m.file("elsewhere/kb/.git", readFileSync(join(tree, ".git"), "utf8")); // Points to a real worktree of the repository, from another place.
    m.session({ client: "codex", id: uuid(1), cwd: join(tree, "wiki"), steps: [{ run: "ask widget", out: ask("widget") }, { read: join(tree, "wiki/tools/widget.md") }] });
    m.session({ client: "codex", id: uuid(2), cwd: fake, steps: [search] });
    m.session({ client: "codex", id: uuid(3), cwd: join(m.home, "elsewhere"), steps: [search] });
    const { counts, episodes } = gather(m);
    expect(counts).toMatchObject({ accepted: 1, rejected: { unlisted_directory: 2 } });
    expect(episodes[0]).toMatchObject({ project: "kb", opened: [{ project: "kb", path: "wiki/tools/widget.md" }] });
  });

  test("a parent without a file refuses the session", () => {
    const m = machine();
    m.session({ client: "codex", id: uuid(1), parent: uuid(9), steps: [search] });
    expect(gather(m).counts).toMatchObject({ accepted: 0, rejectedByOrigin: { private_origin: 1 } });
  });

  test("output of another command is not taken for a result", () => {
    const m = machine();
    m.session({ client: "codex", id: uuid(1), steps: [{ run: "ask --docs widget; cat notes.md", out: ask("widget", { paths: ["wiki/tools/gear.md"] }) + "\n  - CANARY user/pass text\n# x\n  CANARY/b.md\n" }] });
    expect(run(m)).toMatchObject({ status: "complete" });
    expect(seen(m)).toContain("listed: wiki/tools/gear.md");
    for (const f of [seen(m), ...files(join(m.home, "state")).map((f) => readFileSync(f, "utf8"))]) expect(f).not.toContain("CANARY");
  });

  test("Codex: a working directory that is not listed, and the namespace of a tool", () => {
    const m = machine();
    m.session({ client: "codex", id: uuid(1), steps: [search, { run: "ls", workdir: "/srv/other" }] });
    expect(gather(m).counts.rejected).toEqual({ unlisted_directory: 1 });
    const path = m.session({ client: "codex", id: uuid(1), steps: [search] });
    appendFileSync(path, JSON.stringify({ timestamp: new Date(NOW - HOUR).toISOString(), type: "response_item", payload: { type: "function_call", namespace: "lab-", name: "run", call_id: "z", arguments: "{}" } }) + "\n");
    utimesSync(path, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
    expect(gather(m).counts).toMatchObject({ partly: 1, accepted: 0, episodes: 1 }); // The search was over hours before.
  });

  test("a waiting case stays when its session went elsewhere later, is dropped when its subject is private or the session was refused whole, and counted when it expired", () => {
    const m = machine();
    const empty: Step = { run: "ask widget", out: ask("widget") };
    const path = m.session({ client: "codex", id: uuid(1), steps: [empty] });
    m.client({ used: 90 });
    run(m);
    appendFileSync(path, JSON.stringify({ timestamp: new Date(NOW + 15 * HOUR).toISOString(), type: "response_item", payload: { type: "function_call", name: "x", call_id: "z", arguments: "lab-run" } }) + "\n");
    expect(run(m, { now: NOW + 24 * HOUR })).toMatchObject({ carried: 1, withdrawnCases: 0, selected: 1 });
    m.thread("c", [uuid(1)], { payload: { createdBy: "agent" } });
    expect(run(m, { now: NOW + 48 * HOUR })).toMatchObject({ carried: 0, withdrawnCases: 1, selected: 0 });
    const p = machine(), file = p.session({ client: "codex", id: uuid(1), steps: [empty] });
    p.client({ used: 90 });
    run(p);
    appendFileSync(file, JSON.stringify({ timestamp: new Date(NOW + 15 * HOUR).toISOString(), type: "realtime_item", payload: { type: "transcript_segment", role: "user", text: "the wedding" } }) + "\n");
    expect(run(p, { now: NOW + 24 * HOUR })).toMatchObject({ carried: 0, withdrawnCases: 1, selected: 0 });
    const n = machine();
    n.session({ client: "codex", id: uuid(1), steps: [empty] });
    n.client({ used: 90 });
    run(n);
    expect(run(n, { now: NOW + 5 * 24 * HOUR })).toMatchObject({ expiredCases: 1, selected: 0 });
    expect(run(n, { now: NOW + 6 * 24 * HOUR })).toMatchObject({ expiredCases: 0 });
  });

  test("a document about a private subject is left out whole, and only Markdown is read", () => {
    const m = machine((raw) => { raw.knowledge.include.push("data/"); });
    m.page("wiki/tools/widget.md", "# Widget\nCANARY widget near\ndiary-place\nCANARY next widget\n\nThe widget is fine.\n");
    m.page("wiki/tools/gear.md", "# Gear\ndiary-place\n\ndiary-place\n\ndiary-place\n\nCANARY widget\n");
    m.page("wiki/tools/list.jsonl", "CANARY widget\n");
    m.commit("second"); m.git("fetch", "-q", "origin");
    m.session({ client: "codex", id: uuid(1), steps: [{ run: "ask widget", out: ask("widget") }, ...["widget.md", "gear.md", "list.jsonl"].map((f) => ({ read: join(m.repo, "wiki/tools", f) }))] });
    expect(run(m).status).toBe("complete");
    expect(seen(m)).toContain("The widget is fine.");
    expect(seen(m)).not.toContain("CANARY");
  });

  test("commits count towards the input budget", () => {
    const m = machine((raw) => { raw.limits.inputChars = 1500; });
    for (let i = 0; i < 30; i++) { m.page("wiki/tools/widget.md", `# Widget\n\nwidget ${i}\n`); m.commit(`change ${i} ${"x".repeat(100)}`); }
    m.git("fetch", "-q", "origin");
    m.session({ client: "codex", id: uuid(1), steps: [{ run: "ask widget", out: ask("widget") }, { read: join(m.repo, "wiki/tools/widget.md") }] });
    expect(run(m).selected).toBe(1);
    expect(seen(m)).toContain("[K1]");
    expect(seen(m).length).toBeLessThan(2000);
  });

  test("a quotation has to be inside one line", () => {
    const source = { id: "D1", kind: "document" as const, label: "a.md", lines: [{ n: 3, text: "the first line" }, { n: 90, text: "the last line" }] };
    expect(find(source, "90| the last line")).toBe("a.md:90");
    expect(find(source, "first line the last")).toBeNull();
  });

  test("a directory that is not listed is found in every form", () => {
    for (const client of ["claude", "codex"] as const) for (const run of ["git -C /srv/other log", "git -c a=b -C /srv/other log", "(cd /srv/other && ls)", "bash -lc 'cd /srv/other && ls'", "eval 'cd /srv/other'"]) {
      const m = machine();
      m.session({ client, id: uuid(1), steps: [search, { run }] });
      expect([run, gather(m).counts.rejected]).toEqual([run, { unlisted_directory: 1 }]);
    }
    const at = "/home/a";
    expect(workdirs('exec({cmd: "a", workdir: "/x"}); exec({cmd: "b", workdir: "/y/"})', at)).toEqual(["/x", "/y"]);
    expect(workdirs('const d = "/x"; exec({cmd: "a", workdir: d})', at)).toEqual(["/x"]);
    expect(workdirs("const workdir = '/x'; exec({cmd: 'a', workdir})", at)).toEqual(["/x"]);
    expect(workdirs('{"cmd":"a","workdir":"sub"}', at)).toEqual(["/home/a/sub"]);
  });

  test("a personal subcommand inside another shell", () => {
    for (const run of ["bash -c 'ask \\\n msg abc'", "ssh host 'ask \\\n msg abc'", 'bash -c "ask \\\n msg abc"']) {
      const m = machine();
      m.session({ client: "claude", id: uuid(1), steps: [search, { run }] });
      expect([run, gather(m).counts.rejected]).toEqual([run, { private_source: 1 }]);
    }
  });

  test("a T3 child that leads to no session makes its family doubtful", () => {
    const m = machine();
    m.session({ client: "codex", id: uuid(1), steps: [search] });
    m.session({ client: "codex", id: uuid(2), steps: [search] });
    m.link(uuid(1), uuid(2));
    expect(gather(m).counts).toMatchObject({ accepted: 2, searches: { clean: 2 } });
    m.t3(["orchestration_v2_projection_subagents", "p-" + uuid(1), "c-unknown"]);
    expect(gather(m).counts).toMatchObject({ accepted: 2, searches: { related: 2 } });
  });

  test("a message from another machine makes a session doubtful, and a T3 database of another format stops the collection", () => {
    const m = machine();
    m.session({ client: "codex", id: uuid(1), steps: [search] }); m.thread("c", [uuid(1)]);
    expect(gather(m).counts.searches).toEqual({ clean: 1 });
    m.t3(["orchestration_v2_projection_messages", "c", "user", "2030", JSON.stringify({ linkedSender: { threadId: "far" } })]);
    expect(gather(m).counts.searches).toEqual({ related: 1 });
    m.t3(["orchestration_v2_projection_threads", "d", "app", JSON.stringify({ lineage: {}, title: "" })]);
    expect(() => gather(m)).toThrow("another format");
  });

  test("words of a search that no document uses are hidden from the model, and names of code that documents use are not", () => {
    const m = machine();
    m.page("wiki/tools/gear.md", "# Gear\n\nThe widget listens to requestTimeout. המכשיר נמצא במטבח.\n"); m.commit("second"); m.git("fetch", "-q", "origin");
    m.session({ client: "codex", id: uuid(1), steps: [{ run: "ask --project Grubnik 'Widget Zebulon Karpaty request מטבח ולמטבח זבולון 42'", out: ask("Widget Zebulon Karpaty request מטבח ולמטבח זבולון 42") }] });
    expect(run(m).status).toBe("complete");
    expect(seen(m)).toContain("query 1: Widget [word] request מטבח ולמטבח [word] 42\n");
    expect(seen(m)).toContain("flags: --project=[word]");
    for (const f of files(join(m.home, "state/reports"))) expect(readFileSync(f, "utf8")).not.toMatch(/Zebulon|Karpaty|Grubnik|זבולון/);
  });

  test("an opened path, an unknown flag and long numbers are hidden like the words of a search", () => {
    const m = machine(), hash = "ab12cd34ab12cd34ab12cd34ab12cd34";
    m.session({ client: "codex", id: uuid(1), steps: [{ run: `ask widget --xZebulon --docs --since 2030-01-02 'port 12-345 678.9 ${hash} 2030-01-02'`, out: ask(`widget port 12-345 678.9 ${hash} 2030-01-02`) }, { read: join(m.home, "Projects/app/notes/Zebulon-letter.md") }] });
    expect(run(m).status).toBe("complete");
    expect(seen(m)).not.toMatch(/zebulon|ab12cd|345/i);
    expect(seen(m)).toContain("flags: [flag] --docs --since=2030-01-02");
    expect(seen(m)).toContain("port [number]");
    expect(seen(m)).toMatch(/opened later: app: \S*\[word\]/);
  });

  test("the subject of a commit is shown only when every file and the ordinary words allow it", () => {
    for (const [subject, page, shown] of [["fine widget", null, true], ["CANARY widget", "wiki/people/someone.md", false], ["CANARY wedding", null, false], ["CANARY picture", "wiki/tools/list.json", false], ["fine code", "wiki/../src.ts", true]] as const) {
      const m = machine();
      m.page("wiki/tools/widget.md", "# Widget\n\nThe widget.\n");
      if (page) { m.page(page, "changed\n"); m.git("add", "--", page); }
      m.commit(subject); m.git("fetch", "-q", "origin");
      m.session({ client: "codex", id: uuid(1), steps: [{ run: "ask widget", out: ask("widget") }, { read: join(m.repo, "wiki/tools/widget.md") }] });
      expect(run(m).status).toBe("complete");
      expect([subject, seen(m).includes(subject)]).toEqual([subject, shown]);
    }
  });

  test("a page that is left out whole is not named", () => {
    const m = machine();
    m.page("wiki/tools/canary.md", "# x\ndiary-place\n\ndiary-place\n\ndiary-place\n"); m.commit("second"); m.git("fetch", "-q", "origin");
    m.session({ client: "codex", id: uuid(1), steps: [search, { run: "ask widget", out: ask("widget", { paths: ["wiki/tools/canary.md"] }) }, { read: join(m.repo, "wiki/tools/canary.md") }] });
    expect(run(m).status).toBe("complete");
    expect(seen(m)).not.toContain("canary");
  });

  test("a copied Claude session names its source", () => {
    const m = machine(), path = m.session({ client: "claude", id: uuid(1), steps: [search] });
    m.session({ client: "claude", id: uuid(2), steps: [{ run: "ls /diary-place" }] });
    writeFileSync(path, readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.stringify({ ...JSON.parse(l), forkedFrom: { sessionId: uuid(2), messageUuid: uuid(77) } })).join("\n") + "\n"); utimesSync(path, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
    expect(gather(m).counts.rejectedByOrigin).toEqual({ inherited: 1 });
  });

  test("a section under a denied heading is left out, and a document with a denied front matter", () => {
    const m = machine();
    m.page("wiki/tools/widget.md", "# Widget\n\nThe widget is fine.\n\n## About diary-place\n\ntext\n\nCANARY widget\n\n```\n# comment\n```\n\nCANARY widget\n\n### More\n\nCANARY widget\n\n## Next\n\nAnother widget here.\n");
    m.page("wiki/tools/gear.md", "---\ntitle: diary-place\n---\n# Gear\n\nCANARY widget\n");
    m.commit("second"); m.git("fetch", "-q", "origin");
    m.session({ client: "codex", id: uuid(1), steps: [{ run: "ask widget", out: ask("widget") }, ...["widget.md", "gear.md"].map((f) => ({ read: join(m.repo, "wiki/tools", f) }))] });
    expect(run(m).status).toBe("complete");
    for (const kept of ["The widget is fine.", "Another widget here."]) expect(seen(m)).toContain(kept);
    expect(seen(m)).not.toContain("CANARY");
  });

  test("names of session files are not kept", () => {
    const m = machine();
    m.session({ client: "claude", id: uuid(1), dir: "-CANARY-project", cwd: "/srv/CANARY", steps: [search] });
    run(m);
    expect(readFileSync(join(m.home, "state/state.json"), "utf8")).not.toContain("CANARY");
  });
});

describe("nights", () => {
  test("a repeated night adds nothing and a missed night loses nothing", () => {
    const m = machine();
    m.session({ client: "codex", id: uuid(1), steps: [search] });
    const first = gather(m);
    expect(first.episodes).toHaveLength(1);
    expect(gather(m, first.next).episodes).toHaveLength(0);
    m.session({ client: "claude", id: uuid(2), steps: [search], start: NOW + 20 * HOUR });
    const late = gather(m, first.next, NOW + 72 * HOUR);
    expect(late.episodes.map((e) => e.session)).toEqual([uuid(2)]);
    expect(gather(m, late.next, NOW + 73 * HOUR).episodes).toHaveLength(0);
  });

  test("an open episode waits, even when the file is archived meanwhile", () => {
    const m = machine();
    const path = m.session({ client: "codex", id: uuid(1), steps: [search], start: NOW - 60_000 });
    const first = gather(m);
    expect(first).toMatchObject({ episodes: [], counts: { deferred: 1 }, next: { deferred: [uuid(1)] } });
    renameSync(path, join(m.home, "codex/archived", basename(path)));
    const second = gather(m, first.next, NOW + 24 * HOUR);
    expect(second.episodes).toHaveLength(1);
    expect(second.next.deferred).toEqual([]);
  });

  test("a fork does not repeat its parent's episode", () => {
    const m = machine();
    const path = m.session({ client: "codex", id: uuid(1), steps: [search] });
    const fork = m.file(`codex/sessions/2030/01/10/rollout-2030-01-10T01-00-00-${uuid(2)}.jsonl`,
      JSON.stringify({ timestamp: new Date(NOW - 4 * HOUR).toISOString(), type: "session_meta", payload: { id: uuid(2), forked_from_id: uuid(1), cwd: join(m.home, "Projects/app") } }) + "\n" + readFileSync(path, "utf8"));
    utimesSync(fork, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
    expect(gather(m).counts).toMatchObject({ accepted: 2, episodes: 1, repeated: 1 });
  });

  test("cases of a skipped night are analysed the next night, once", () => {
    const m = machine();
    m.session({ client: "codex", id: uuid(1), steps: [{ run: "ask widget", out: ask("widget") }] });
    m.client({ used: 85 });
    expect(run(m)).toMatchObject({ status: "analysis_skipped", reason: "low_quota", selected: 1 });
    m.client({});
    expect(run(m, { now: NOW + 24 * HOUR })).toMatchObject({ status: "complete", carried: 1, selected: 1 });
    expect(run(m, { now: NOW + 48 * HOUR })).toMatchObject({ status: "analysis_skipped", reason: "no_cases", selected: 0 });
  });

  test("raw material expires and reports stay", () => {
    const m = machine();
    run(m);
    expect(files(join(m.home, "state/raw")).length).toBeGreaterThan(0);
    expect(run(m, { now: NOW + 15 * 24 * HOUR }).expiredRuns).toBe(1);
    expect(readdirSync(join(m.home, "state/raw"))).toHaveLength(1);
    expect(readdirSync(join(m.home, "state/reports"))).toHaveLength(4);
  });
});

describe("analysis", () => {
  const one = (m: Machine) => m.session({ client: "codex", id: uuid(1), steps: [{ run: "ask 'widget port'", out: ask("widget port", { paths: ["wiki/tools/gear.md"], warning: "sessions לא זמין" }) }, { read: join(m.repo, "wiki/tools/widget.md") }] });
  const proposal = (change = {}) => ({ cases: ["C1"], category: "stale_knowledge", target: "wiki/tools/widget.md", problem: "הפורט בדף שגוי", change: "לכתוב 2222",
    evidence: [{ source: "C1", quote: "query 1: widget port", shows: "a" }, { source: "D1", quote: "The widget listens on port 1111.", shows: "b" }, { source: "D2", quote: "7| The gear moved the widget to port 2222.".slice(3), shows: "c" }],
    could_refute: "ד", confidence: "high", ...change });

  test("skips below the threshold, without a reading, and for another account or a paid key", () => {
    for (const [client, reason] of [[{ used: 81 }, "low_quota"], [{ usage: "nothing" }, "quota_unreadable"], [{ account: { email: "other@example.test" } }, "wrong_account"],
      [{ account: { email: "agent@example.test", authMethod: "api_key", apiProvider: "firstParty" } }, "not_a_subscription"]] as const) {
      const m = machine(); one(m); m.client(client);
      expect(run(m)).toMatchObject({ status: "analysis_skipped", reason });
      expect(seen(m)).toBe("");
      expect(files(join(m.home, "state/reports"))).toHaveLength(2);
    }
  });

  test("runs without tools, customisation, a saved session or an API key", () => {
    process.env.ANTHROPIC_API_KEY = "x";
    const m = machine(); one(m);
    try { expect(run(m)).toMatchObject({ status: "complete", sessionSaved: false }); } finally { delete process.env.ANTHROPIC_API_KEY; }
    const analysis = calls(m).find((c) => c.args.includes("--json-schema"))!;
    for (const flag of ["--safe-mode", "--strict-mcp-config", "--no-session-persistence"]) expect(analysis.args).toContain(flag);
    expect(analysis.args[analysis.args.indexOf("--tools") + 1]).toBe("");
    expect(calls(m).some((c) => c.env.includes("ANTHROPIC_API_KEY"))).toBe(false);
  });

  test("reports a saved session, a failed client and a client that hangs", () => {
    const saved = machine(); one(saved); saved.client({ save: true });
    expect(run(saved).sessionSaved).toBe(true);
    const failed = machine(); one(failed); failed.client({ exit: 3 });
    expect(run(failed)).toMatchObject({ status: "analysis_failed", reason: "client_failed_or_timed_out" });
    expect(load(join(failed.home, "state")).pending).toHaveLength(1);
    const slow = machine((raw) => { raw.claude.timeoutSeconds = 1; }); one(slow); slow.client({ sleep: 5000 });
    expect(run(slow)).toMatchObject({ status: "analysis_failed" });
  });

  test("shows a proposal whose evidence holds, and not again the next night", () => {
    const m = machine(); one(m); m.client({ answer: { verdicts: [{ case: "C1", verdict: "stale_knowledge", reason: "r" }], proposals: [proposal()] } });
    expect(run(m)).toMatchObject({ proposed: 1, shown: 1, rejectedProposals: {}, unjudged: 0 });
    const report = readFileSync(files(join(m.home, "state/reports")).find((f) => f.endsWith(".md"))!, "utf8");
    expect(report).toContain("wiki/tools/widget.md:6");
    m.session({ client: "codex", id: uuid(5), start: NOW + HOUR, steps: [{ run: "ask 'widget port'", out: ask("widget port", { paths: ["wiki/tools/gear.md"], warning: "sessions לא זמין" }) }, { read: join(m.repo, "wiki/tools/widget.md") }] });
    expect(run(m, { now: NOW + 24 * HOUR })).toMatchObject({ shown: 0, rejectedProposals: { duplicate: 1 } });
  });

  const bad: [string, object][] = [
    ["schema", { extra: 1 }], ["schema", { confidence: "certain" }], ["unknown_case", { cases: ["C9"] }],
    ["target_path", { target: "wiki/people/someone.md" }], ["target_path", { target: "wiki/../secret.md" }], ["target_path", { target: "/etc/passwd" }],
    ["target_missing", { target: "wiki/tools/none.md" }], ["target_missing", { target: "wiki/nowhere/new.md", category: "missing_knowledge" }],
    ["quote_not_found", { evidence: [{ source: "D1", quote: "The widget listens on port 9999.", shows: "x" }] }],
    ["quote_not_found", { evidence: [{ source: "D9", quote: "The widget listens on port 1111.", shows: "x" }] }],
    ["no_case_evidence", { evidence: [{ source: "D1", quote: "The widget listens on port 1111.", shows: "x" }] }],
    ["stale_without_contradiction", { evidence: [{ source: "C1", quote: "query 1: widget port", shows: "x" }] }],
    ["stale_without_contradiction", { evidence: [{ source: "C1", quote: "query 1: widget port", shows: "x" }, { source: "D1", quote: "The widget listens on port 1111.", shows: "x" }] }],
    ["private_content", { change: "write to someone@example.test" }],
  ];
  bad.forEach(([reason, change], i) => {
    test(`drops a proposal that cannot be proved: ${reason} ${i}`, () => {
      const m = machine(); one(m); m.client({ answer: { verdicts: [], proposals: [proposal(change)] } });
      expect(run(m)).toMatchObject({ shown: 0, rejectedProposals: { [reason]: 1 }, unjudged: 1 });
    });
  });

  test("shows at most the configured number", () => {
    const m = machine((raw) => { raw.limits.proposals = 1; }); one(m);
    m.client({ answer: { verdicts: [], proposals: [proposal({ confidence: "low" }), proposal({ target: "wiki/tools/gear.md", category: "hard_to_find", evidence: proposal().evidence.filter((e) => e.source !== "D1") })] } });
    expect(run(m)).toMatchObject({ shown: 1, rejectedProposals: { over_limit: 1 } });
    expect(load(join(m.home, "state")).proposals[0]!.target).toBe("wiki/tools/gear.md");
  });
});

describe("privacy", () => {
  test("cleaning", () => {
    expect(clean("mail a.b@example.test, call 050-123-4567, id 123456789")).toBe("mail [email], call [phone], id [number]");
    expect(() => clean("-----BEGIN PRIVATE KEY-----\nabc")).toThrow();
    expect(clean("ghp_" + "a1B2".repeat(9))).not.toContain("a1B2");
  });

  test("markers of forbidden content reach neither the model, the reports, the output nor the repository", () => {
    const m = machine();
    const start = Date.now() - 5 * HOUR; // A separate process uses the real clock.
    const secret = "ghp_" + "Qq1Ww2Ee3R".repeat(4);
    const bait: Step[] = [{ user: "CANARY_USER" }, { text: `Token ${secret}, mail canary.mail@example.test, phone 050-765-4321` },
      { run: "ask 'widget port'", out: ask("widget port", { paths: ["wiki/tools/widget.md", "wiki/people/someone.md", "diary-place/CANARY_PATH.md"] }) + "\n  CANARY_HIT_BODY" },
      { run: "cat notes.txt", out: "CANARY_TOOL_OUTPUT" }, { run: "echo CANARY_COMMAND" }, { read: "/srv/CANARY_FILE.md" }, { text: "diary-place CANARY_AFTER" }];
    for (const [i, client] of (["claude", "codex"] as const).entries()) {
      m.session({ start, client, id: uuid(10 + i), steps: bait });
      m.session({ start, client, id: uuid(20 + i), cwd: join(m.home, "Projects/CANARY_OTHER"), steps: [{ text: "CANARY_UNLISTED" }, search] });
      m.session({ start, client, id: uuid(30 + i), steps: [{ text: "CANARY_DIARY" }, { run: "ask CANARY_TERM --diary", out: ask("CANARY_TERM", { sources: "diary" }) }, search] });
    }
    m.session({ start, client: "codex", id: uuid(40), steps: [{ text: "CANARY_CHILD" }, search] }); m.link(uuid(30), uuid(40));
    m.client({ exit: 0, answer: { verdicts: [{ case: "C1", verdict: "no_problem", reason: "ok" }], proposals: [] } });
    const before = m.git("status", "--porcelain", "--ignored");
    const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "main.ts"), `--config=${m.configPath}`], { stdout: "pipe", stderr: "pipe", env: { ...process.env, HOME: m.home } });
    const printed = p.stdout.toString() + p.stderr.toString();
    expect(p.exitCode).toBe(0);
    expect(JSON.parse(p.stdout.toString())).toMatchObject({ status: "complete", selected: 3, collected: { accepted: 3 } });
    const everything = [seen(m), printed, readFileSync(join(m.home, "seen/calls"), "utf8"), ...files(join(m.home, "state")).map((f) => f + readFileSync(f, "utf8"))];
    expect(everything[0]).toContain("widget port");
    for (const text of everything) {
      // The raw case list keeps the listed paths, and it never leaves the private directory.
      const allowed = text.replaceAll("CANARY_PATH", "").replaceAll("wiki/people/someone.md", "");
      expect(allowed).not.toMatch(/CANARY|Qq1Ww2|canary\.mail|765-4321|SECRETLINE/);
    }
    for (const text of [everything[0]!, printed, ...files(join(m.home, "state/reports")).map((f) => readFileSync(f, "utf8"))]) expect(text).not.toMatch(/CANARY|diary-place|someone\.md/);
    expect(m.git("status", "--porcelain", "--ignored")).toBe(before);
  });

  test("only the owner can read the output, and a failure does not print content", () => {
    const m = machine();
    m.session({ client: "codex", id: uuid(1), steps: [{ run: "ask widget", out: ask("widget") }] });
    m.client({ answer: "CANARY_ANSWER" });
    const summary = run(m);
    expect(summary).toMatchObject({ status: "failed", reason: "validate:Error" });
    for (const f of files(join(m.home, "state"))) expect(statSync(f).mode & 0o777).toBe(0o600);
    for (const d of ["state", "state/raw", "state/reports", `state/raw/${summary.run}`]) expect(statSync(join(m.home, d)).mode & 0o777).toBe(0o700);
    for (const f of files(join(m.home, "state/reports"))) expect(readFileSync(f, "utf8")).not.toContain("CANARY");
  });
});

describe("the page check", () => {
  const limits = { proposals: 5, inputChars: 50_000, pageChars: 5000, timeoutSeconds: 20, changedDays: 14 };
  const pagesSeen = (m: Machine) => existsSync(join(m.home, "seen/pages")) ? readFileSync(join(m.home, "seen/pages"), "utf8") : "";
  const wiki = (more: (raw: any) => void = () => {}) => {
    const m = machine((raw) => { raw.pages = { ...limits }; more(raw); });
    m.page("wiki/tools/widget.md", "---\ntitle: Widget\n---\n# Widget\n\nThe widget listens on port 1111. See [[Old gear]].\n\nSECRETLINE diary-place holds more.\n");
    m.page("wiki/tools/gear.md", "# Gear\n\nThe gear moved the widget to port 2222. See [the widget](widget.md) and [someone](../people/someone.md).\n");
    m.page("wiki/tools/old.md", "---\ntitle: Old gear\nlifecycle: history\n---\n# Old gear\n\nRemoved in 2029.\n");
    m.page("wiki/tools/lonely.md", "# Lonely\n\nNo links.\n");
    m.page("wiki/people/someone.md", "# Someone\n\nCANARY_PERSON [[Widget]]\n");
    m.commit("second"); m.git("fetch", "-q", "origin");
    return m;
  };
  const proposal = (change = {}) => ({ cases: ["G1"], category: "contradiction", target: "wiki/tools/widget.md", problem: "הפורט שונה", change: "לכתוב 2222",
    evidence: [{ source: "D1", quote: "The widget listens on port 1111.", shows: "a" }, { source: "D3", quote: "The gear moved the widget to port 2222.", shows: "b" }], could_refute: "ג", confidence: "high", ...change });
  const ids = (m: Machine) => Object.fromEntries([...readFileSync(files(join(m.home, "state/raw")).find((f) => f.endsWith("pages-input.txt"))!, "utf8").matchAll(/^\[(D\d+)\] (.+)$/gm)].map((x) => [x[2]!, x[1]!]));
  /** The proposal with the ids that this night gave to the pages. */
  const real = (m: Machine, change = {}) => { run(m, { analysis: false, only: "pages" }); const id = ids(m); const p = proposal(); p.evidence[0]!.source = id["wiki/tools/widget.md"]!; p.evidence[1]!.source = id["wiki/tools/gear.md"]!; return { ...p, ...change }; };

  test("links are found by name and by path, and a forbidden page is not one of them", () => {
    const m = wiki(), pages = readPages(new Knowledge(m.config.knowledge, false));
    expect([...pages.keys()].sort()).toEqual(["gear", "lonely", "old", "widget"].map((n) => `wiki/tools/${n}.md`));
    expect([...pages.get("wiki/tools/widget.md")!.links]).toEqual(["wiki/tools/old.md"]);
    expect([...pages.get("wiki/tools/gear.md")!.links]).toEqual(["wiki/tools/widget.md"]);
    expect(pages.get("wiki/tools/old.md")!.history).toBe(true);
  });

  test("the choice is fixed, advances, and returns to a page only when it or its neighbour changed", () => {
    const m = wiki(), read = () => readPages(new Knowledge(m.config.knowledge, false)), pages = read();
    const all = [...choose(pages, ["wiki/tools/gear.md"], {})];
    expect(all).toEqual([...choose(read(), ["wiki/tools/gear.md"], {})]);
    expect(all).toEqual([{ queue: "changed", paths: ["wiki/tools/gear.md", "wiki/tools/widget.md"] }, { queue: "history", paths: ["wiki/tools/widget.md", "wiki/tools/old.md"] }]);
    const covered = covers(all.map((g, i) => ({ id: `G${i}`, ...g })), pages, "r");
    expect([...choose(pages, ["wiki/tools/gear.md"], covered)]).toEqual([]);
    m.page("wiki/tools/gear.md", "# Gear\n\nNow port 3333. See [the widget](widget.md).\n"); m.commit("third"); m.git("fetch", "-q", "origin");
    const later = read(), kept = current(covered, later);
    expect(Object.keys(kept.covered)).toHaveLength(1);
    expect([...choose(later, [], kept.covered)].map((g) => g.paths.toSorted())).toEqual([["wiki/tools/gear.md", "wiki/tools/widget.md"]]);
  });

  test("a night shows a proposal with both sides, remembers it, and does not compare the same versions again", () => {
    const m = wiki(), p = real(m);
    m.client({ pages: { verdicts: [{ case: "G1", verdict: "contradiction", reason: "r" }, { case: "G2", verdict: "no_problem", reason: "r" }], proposals: [p] } });
    const s = run(m);
    expect(s.pages).toMatchObject({ status: "complete", groups: 2, shown: 1, unjudged: 0, coveredBefore: 0, coveredAfter: 2, links: 2, sessionSaved: false });
    expect(pagesSeen(m)).toContain("6| The widget listens on port 1111.");
    expect(pagesSeen(m)).not.toMatch(/CANARY|diary-place|SECRETLINE/);
    const report = readFileSync(files(join(m.home, "state/reports")).filter((f) => f.endsWith(".md")).at(-1)!, "utf8");
    expect(report).toContain("wiki/tools/widget.md:6"); expect(report).toContain("wiki/tools/gear.md:3");
    expect(run(m, { now: NOW + 24 * HOUR }).pages).toMatchObject({ status: "analysis_skipped", reason: "no_groups", coveredBefore: 2 });
  });

  test("a group without a verdict and a night without analysis are compared again", () => {
    const m = wiki();
    m.client({ used: 90 });
    expect(run(m).pages).toMatchObject({ status: "analysis_skipped", reason: "low_quota", coveredAfter: 0 });
    m.client({ pages: { verdicts: [{ case: "G1", verdict: "no_problem", reason: "r" }], proposals: [] } });
    expect(run(m, { now: NOW + 24 * HOUR }).pages).toMatchObject({ groups: 2, unjudged: 1, coveredAfter: 1 });
    expect(run(m, { now: NOW + 48 * HOUR }).pages).toMatchObject({ groups: 1, coveredBefore: 1 });
  });

  test("one part fails without the other", () => {
    const search = (m: Machine) => m.session({ client: "codex", id: uuid(1), steps: [{ run: "ask widget", out: ask("widget") }] });
    const m = wiki(); search(m); m.client({ pagesExit: 3 });
    expect(run(m)).toMatchObject({ status: "complete", pages: { status: "analysis_failed", coveredAfter: 0 } });
    const n = wiki(); search(n); n.client({ exit: 3 });
    // The fake client exits for both, so only the reading of the sessions is broken here.
    rmSync(join(n.home, "t3.sqlite")); n.client({});
    expect(run(n)).toMatchObject({ status: "failed", pages: { status: "complete" } });
    expect(load(join(n.home, "state"))).toMatchObject({ cursor: null, pending: [] });
    const o = wiki(); search(o); o.client({ pages: "CANARY_ANSWER" });
    expect(run(o)).toMatchObject({ status: "complete", pages: { status: "failed", reason: "validate:Error" } });
    expect(load(join(o.home, "state")).cursor).toBe(NOW);
  });

  test("drops page proposals that cannot be proved, by reason", () => {
    const one = (m: Machine, i: number) => real(m).evidence[i]!;
    const bad: [string, (m: Machine) => object][] = [
      ["one_sided", (m) => ({ evidence: [one(m, 0)] })], ["one_sided", (m) => ({ evidence: [one(m, 1)] })],
      ["schema", () => ({ category: "stale_knowledge" })], ["target_path", () => ({ target: "wiki/tools/lonely.md" })], ["target_path", () => ({ target: "wiki/people/someone.md" })],
      ["unknown_case", () => ({ cases: ["G7"] })], ["quote_not_found", (m) => ({ evidence: [one(m, 0), { ...one(m, 1), quote: "The gear moved nothing." }] })],
    ];
    for (const [reason, change] of bad) {
      const m = wiki(); m.client({ pages: { verdicts: [], proposals: [real(m, change(m))] } });
      expect([reason, run(m).pages!.rejectedProposals]).toEqual([reason, { [reason]: 1 }]);
    }
  });

  test("the same finding from both parts is shown once", () => {
    const m = wiki();
    m.session({ client: "codex", id: uuid(1), steps: [{ run: "ask 'widget port'", out: ask("widget port", { paths: ["wiki/tools/gear.md"], warning: "sessions לא זמין" }) }, { read: join(m.repo, "wiki/tools/widget.md") }] });
    const p = real(m);
    m.client({ pages: { verdicts: [], proposals: [{ ...p, problem: "ניסוח אחר לגמרי", change: "משהו אחר" }] }, answer: { verdicts: [], proposals: [{ ...p, cases: ["C1"], category: "stale_knowledge",
      evidence: [{ source: "C1", quote: "query 1: widget port", shows: "a" }, { source: "D1", quote: "The widget listens on port 1111.", shows: "a" }, { source: "D2", quote: "The gear moved the widget to port 2222.", shows: "b" }] }] } });
    expect(run(m)).toMatchObject({ shown: 1, pages: { shown: 0, rejectedProposals: { duplicate: 1 } } });
  });

  test("a state from before the page check is read, and a long page is cut and counted", () => {
    const m = wiki((raw) => { raw.pages.pageChars = 60; });
    m.file("state/state.json", JSON.stringify({ ...fresh, cursor: NOW - HOUR }));
    expect(run(m).pages).toMatchObject({ status: "complete", cut: 3 });
    expect(pagesSeen(m)).toContain("[the rest of this page is not shown]");
  });
});
