import { describe, expect, test } from "bun:test";
import { CliExit, parseArgs, recollFieldsIn } from "./args";
import { renderWithBudget, type SourceResult } from "./render";
import { byteExcerpt, clean, ftsQuery, window, wordFilter } from "./text";

describe("CLI arguments", () => {
  test("keeps literal command words and constrains source selection", () => {
    expect(parseArgs(["--", "session"], null)).toMatchObject({ term: "session", used: ["knowledge", "sessions"] });
    expect(parseArgs(["session", "--json", "--", "-fixture"], ["sessions"]))
      .toEqual({ command: "session", json: true, id: "-fixture", tools: false });
    expect(parseArgs(["--src", "sessions,knowledge,sessions", "kind:runbook widget"], null))
      .toMatchObject({ used: ["knowledge"], excluded: ["sessions"] });
    expect(parseArgs(["widget"], ["knowledge", "comms"])).toMatchObject({ used: ["knowledge"] });
    expect(() => parseArgs(["widget", "--sessions"], ["knowledge"])).toThrow(CliExit);
    expect(() => parseArgs(["widget", "--chat", "example"], null)).toThrow(CliExit);
  });

  test("keeps phrase qualifiers separate from URLs and quoted text", () => {
    expect(recollFieldsIn('https://example.test "kind:fixture" -dir:"fixture dir" lifecycle:current'))
      .toEqual([["dir", "fixture dir", true], ["lifecycle", "current", false]]);
  });
});

describe("query text", () => {
  test("accepts Hebrew prefixes and both abbreviation spellings at word boundaries", () => {
    expect(ftsQuery('מחיר מע"מ')).toBe('"מחיר" AND ("מע""מ" OR "מע״מ")');
    const match = wordFilter('מע"מ', true)!;
    expect(match('והמע"מ נוסף')).toBe(true);
    expect(match("מע״מ")).toBe(true);
    expect(match("ומע״מיות")).toBe(false);
    expect(wordFilter("rust", true)!("trust")).toBe(false);
    expect(wordFilter('"worktree prune"', true)!("worktree  prune")).toBe(true);
    expect(wordFilter("פגיש*", true)!("בפגישות")).toBe(true);
  });

  test("selects context before clipping with a byte budget", () => {
    expect(window("one two three four five", [/three/], 1)).toBe("… two three four …");
    expect(clean("t«r»ust &amp; text")).toBe("trust & text");
    expect(clean("&copy; &notin; &notit; &#x80; &#31;")).toBe("© ∉ ¬it; € ");
    const text = "פתיחה קצרה אחר כך התאמה ועוד מילים";
    const result = byteExcerpt(text, 24, "התאמה");
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(24);
    expect(result).toContain("התאמה");
    expect(result).not.toContain("�");
  });
});

test("output limits keep openable paths and account for UTF-8", () => {
  const args = parseArgs(["--knowledge", "--compact", "--max-output", "320", "widget"], null);
  if (args.command !== "search") throw new Error("expected a search");
  const results: SourceResult[] = [{ source: "knowledge", total: 2, hits: [
    { path: "/fixture/one.md", kind: "article", kbdescription: "מילים ".repeat(120) },
    { path: "/fixture/two.md", kind: "article", kbdescription: "מילים ".repeat(120) },
  ] }];
  const output = renderWithBudget(args, results, args.used, 12, [], [], "ok");
  expect(output).toContain("/fixture/one.md");
  expect(output).toContain("/fixture/two.md");
  expect(Buffer.byteLength(output)).toBeLessThanOrEqual(args.max_output);
  expect(() => renderWithBudget({ ...args, max_output: 1 }, results, args.used, 12, [], [], "ok")).toThrow(CliExit);
});

test("starts both public search sources before waiting and preserves their requested order", async () => {
  const { Engine } = await import("./engine");
  const started: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const engine = new Engine({
    knowledge: async () => {
      started.push("knowledge");
      await gate;
      return { source: "knowledge", hits: [], total: 0 };
    },
    sessions: async () => {
      started.push("sessions");
      return { source: "sessions", hits: [], total: 0, groups: [] };
    },
  });
  const pending = engine.cli(["widget", "--json"], null);
  expect(started).toEqual(["knowledge", "sessions"]);
  release();
  const reply = await pending;
  expect(JSON.parse(reply.stdout).results.map((result: SourceResult) => result.source)).toEqual(started);
});

test("search cancellation prevents new lookups and follow-up status reads", async () => {
  const { Engine } = await import("./engine");
  for (const timing of ["before", "between", "during", "failure", "ok"]) {
    const calls: string[] = [];
    const scope = new AbortController();
    const reason = new Error("cancelled");
    const engine = new Engine({
      knowledge: async () => {
        calls.push("knowledge");
        if (timing === "between") scope.abort(reason);
        return { source: "knowledge", total: 0, hits: [] };
      },
      sessions: async () => {
        calls.push("sessions");
        await Promise.resolve();
        if (timing === "failure") throw new Error("unavailable");
        if (timing === "during") scope.abort(reason);
        return { source: "sessions", total: 0, hits: [] };
      },
      delayedSessions: () => { calls.push("lag"); return []; },
    });
    if (timing === "before") scope.abort(reason);
    const pending = engine.cli(["widget", "--json"], null, scope.signal);
    if (timing === "ok" || timing === "failure") {
      const result = JSON.parse((await pending).stdout);
      expect(result.status).toBe(timing === "ok" ? "ok" : "partial");
    } else {
      await expect(pending).rejects.toBe(reason);
    }
    const expected = timing === "before" ? [] : timing === "between" ? ["knowledge"] : ["knowledge", "sessions"];
    if (timing === "ok") expected.push("lag");
    expect(calls).toEqual(expected);
  }
});

test("session text keeps real requests and discards injected context before selecting a snippet", async () => {
  const { conversationText } = await import("./session-text");
  expect(conversationText("<system-reminder>internalonly</system-reminder>answer")).toBe("answer");
  expect(conversationText("<rules>internalonly</rules>")).toBe("");
  expect(conversationText("<rules>partial")).toBe("");
  expect(conversationText("tail of context", true)).toBe("");
  expect(conversationText("context<user_request>real</user_request>", true)).toBe("real");
  expect(conversationText("<user_query>question</user_query>")).toBe("question");
  expect(conversationText("plain")).toBe("plain");
});

test("session search rejects hidden matches in both the CLI and the server", async () => {
  const { Database } = await import("bun:sqlite");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { searchSessions } = await import("./sessions-cli");
  const { Sessions } = await import("../server/sessions");
  const root = mkdtempSync(join(tmpdir(), "ask-session-test-"));
  const path = join(root, "fixture.db");
  const previous = process.env.SESSIONS_DB_URL;
  try {
    process.env.SESSIONS_DB_URL = pathToFileURL(path).href;
    const db = new Database(path, { create: true });
    try {
      db.exec(`
        create table sessions (session_id text, project text, cli text, title text, cwd text);
        create table messages (session_id text, role text, ts integer, text text);
        create virtual table messages_fts using fts5(text, content='messages', content_rowid='rowid', tokenize='trigram');
        insert into sessions values ('example', 'project', 'cli', 'Title', '/fixture');
        insert into messages values ('example', 'user', 1, '<system-reminder>internalonly</system-reminder>genuineanswer');
        insert into messages values ('example', 'user', 2, '<user_info>internalonly</user_info><user_request>realquery</user_request>');
        insert into messages_fts(messages_fts) values ('rebuild');
      `);
    } finally {
      db.close();
    }
    const server = new Sessions();
    for (const term of ["internalonly", "genuineanswer", "realquery"]) {
      const expected = term === "internalonly" ? [] : [term];
      const args = parseArgs([term, "--sessions"], null);
      if (args.command !== "search") throw new Error("expected a search");
      const cli = await searchSessions(args, 12);
      expect(cli.error).toBeUndefined();
      expect(cli.hits?.map(hit => hit.text)).toEqual(expected);
      expect((await server.search(term, "", 10)).map(hit => hit.text)).toEqual(expected);
    }
  } finally {
    if (previous === undefined) delete process.env.SESSIONS_DB_URL;
    else process.env.SESSIONS_DB_URL = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
