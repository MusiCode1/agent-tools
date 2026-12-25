import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { basename, join } from "node:path";
import { askCalls, parseResults, resultSources } from "./ask";
import { clean } from "./clean";
import { collect } from "./collect";
import { score } from "./episodes";
import { ask, HOUR, Machine, NOW, uuid, type Step } from "./fixture";
import { night } from "./main";
import { load } from "./state";
import { jsStrings, parseShell } from "./shell";

const machines: Machine[] = [];
const machine = (change?: (raw: any) => void) => { const m = new Machine(change); machines.push(m); return m; };
afterAll(() => machines.forEach((m) => rmSync(m.home, { recursive: true, force: true })));

const fresh = { version: 1 as const, cursor: null, floor: 0, seen: {}, deferred: [], pending: [], proposals: [], scans: { key: "", files: {} } };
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
    for (const form of [text, JSON.stringify({ output: text })]) expect(parseResults(form)[0]).toMatchObject({ term: "t", paths: ["wiki/a.md", "wiki/b.md"], sessionProjects: ["app"], problems: [] });
    expect(parseResults(ask("t"))[0]!.problems).toEqual(["zero"]);
    expect(parseResults(ask("t", { projects: ["app"] }))[0]!.problems).toEqual(["zero"]);
    expect(parseResults(ask("t").replace("knowledge: אין תוצאות", "knowledge: לא הוצגו תוצאות (נסרקו 9)"))[0]!.problems).toEqual(["partial"]);
    const bare = ask("t", { paths: ["x"] }).replace("  A title · x   [wiki]", "  kb/wiki/a.md  (+2 more)\n           context wiki/c.md\n  kb/wiki/b.md\n  T · kb/wiki/d.md  (+1 more)   [wiki · x]");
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
    expect(episodes[0]).toMatchObject({ client, project: "app", before: "Looking for the port.", after: "It is there.", opened: [{ project: "kb", path: "wiki/tools/widget.md" }] });
    expect(episodes[0]!.queries.map((q) => [q.term, q.problems, q.paths])).toEqual([["widget", ["zero"], []], ["widget port", [], ["wiki/tools/gear.md"]]]);
    expect(score(episodes[0]!).signals).toEqual(["zero_results", "reformulated", "opened_file_never_listed"]);
    expect(JSON.stringify(episodes)).not.toContain("CANARY");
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
    ["this process", "own_process", () => ({ steps: [search, { run: "ls ~/.local/state/knowledge-sleep" }] })],
  ];
  for (const [name, reason, change] of refused) test(`refuses ${name}`, () => {
    const m = machine();
    m.session({ client, id: uuid(1), steps: [search], ...change(m) });
    const { episodes, counts } = gather(m);
    expect(episodes).toEqual([]);
    expect(Object.keys(counts.rejected)).toContain(reason);
  });

  test("refuses the whole family of a private session, also through a middle one", () => {
    const m = machine();
    m.session({ client, id: uuid(1), steps: [search] });
    m.session({ client, id: uuid(2), steps: [{ text: "x" }], start: NOW - 90 * 24 * HOUR });
    m.session({ client: "codex", id: uuid(3), steps: [{ run: "ls /diary-place" }], start: NOW - 90 * 24 * HOUR });
    m.link(uuid(2), uuid(1));
    const before = gather(m);
    expect(before.counts.accepted).toBe(1);
    m.link(uuid(3), uuid(2));
    expect(gather(m).counts).toMatchObject({ accepted: 0, rejectedByRelative: 1 });
  });

  test("withholds agent text after results from another project", () => {
    const m = machine();
    m.session({ client, id: uuid(1), steps: [{ text: "CANARY_A" }, { run: "ask widget", out: ask("widget", { projects: ["elsewhere"] }) }, { text: "CANARY_B" }] });
    const { episodes } = gather(m);
    expect(episodes[0]!.textWithheld).toBe(true);
    expect(JSON.stringify(episodes)).not.toContain("CANARY");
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
    ["private_content", { change: "write to someone@example.test" }],
  ];
  test("drops proposals that cannot be proved, by reason", () => {
    for (const [reason, change] of bad) {
      const m = machine(); one(m); m.client({ answer: { verdicts: [], proposals: [proposal(change)] } });
      expect(run(m)).toMatchObject({ shown: 0, rejectedProposals: { [reason]: 1 }, unjudged: 1 });
    }
  });

  test("shows at most the configured number", () => {
    const m = machine((raw) => { raw.limits.proposals = 1; }); one(m);
    m.client({ answer: { verdicts: [], proposals: [proposal({ confidence: "low" }), proposal({ target: "wiki/tools/gear.md", category: "hard_to_find" })] } });
    expect(run(m)).toMatchObject({ shown: 1, rejectedProposals: { over_limit: 1 } });
    expect(load(join(m.home, "state")).proposals[0]!.target).toBe("wiki/tools/gear.md");
  });
});

describe("privacy", () => {
  test("cleaning", () => {
    expect(clean("mail a.b@example.test, call 050-123-4567, id 123456789")).toBe("mail [email], call [phone], id [number]");
    expect(clean("ghp_" + "a1B2".repeat(9))).not.toContain("a1B2");
  });

  test("a secret at the cutting point is not left in half", () => {
    const m = machine();
    const token = "ghp_" + "Zz9Yy8Xx7W".repeat(4);
    m.session({ client: "claude", id: uuid(1), steps: [{ text: token + " " + "x".repeat(480) }, search, { text: "y".repeat(480) + " " + token }] });
    expect(JSON.stringify(gather(m).episodes)).not.toMatch(/Zz9Yy8|Xx7W/);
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
    expect(JSON.parse(p.stdout.toString())).toMatchObject({ status: "complete", selected: 2, collected: { accepted: 2, rejectedByRelative: 1 } });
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
