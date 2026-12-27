import { describe, expect, test } from "bun:test";
import { CliExit, parseArgs, recollFieldsIn } from "./args";
import { awaitSync, hintScope, lagWarnings, syncHint, syncHintText, syncOutcome, type SyncPorts, type SyncState } from "./comms-sync";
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

describe("comms sync", () => {
  const none: SyncState = { tryMs: null, okMs: null, error: "" };

  test("only an attempt that started after the request answers it", () => {
    const cases: [SyncState, number, ReturnType<typeof syncOutcome>][] = [
      [none, 1_000, null],
      [none, 61_000, { status: "timeout", last_ok: null }],
      [{ tryMs: 999, okMs: 999, error: "" }, 1_000, null],
      [{ tryMs: 999, okMs: 500, error: "" }, 61_000, { status: "timeout", last_ok: 0.5 }],
      [{ tryMs: 1_000, okMs: 1_000, error: "" }, 1_000, { status: "ok", at: 1 }],
      [{ tryMs: 2_000, okMs: 500, error: "unpaired" }, 2_000, { status: "failed", reason: "unpaired", at: 2, last_ok: 0.5 }],
      [{ tryMs: 2_000, okMs: null, error: "timeout" }, 70_000, { status: "failed", reason: "timeout", at: 2, last_ok: null }],
    ];
    for (const [state, now, want] of cases) expect([state, now, syncOutcome(state, 1_000, now, 61_000)]).toEqual([state, now, want]);
  });

  function ports(states: SyncState[], options: { publish?: string | null; abortAt?: number; fail?: Error } = {}) {
    const calls: string[] = [];
    let clock = 1_000, reads = 0;
    const io: SyncPorts = {
      now: () => (calls.push("now"), clock),
      publish: () => (calls.push("publish"), options.publish === undefined ? "r1" : options.publish),
      state: () => {
        calls.push("state");
        if (options.fail) throw options.fail;
        return states[Math.min(reads++, states.length - 1)];
      },
      wait: async (ms, signal) => {
        calls.push("wait");
        clock += ms;
        if (options.abortAt !== undefined && clock >= options.abortAt) throw signal?.reason ?? new Error("aborted");
      },
      withdraw: (request) => void calls.push("withdraw " + request),
    };
    return { io, calls };
  }

  test("reads the clock before publishing and withdraws after the answer", async () => {
    const { io, calls } = ports([none, none, { tryMs: 1_100, okMs: 1_100, error: "" }]);
    expect(await awaitSync(io)).toEqual({ status: "ok", at: 1.1 });
    expect(calls).toEqual(["now", "publish", "state", "now", "wait", "state", "now", "wait", "state", "now", "withdraw r1"]);
  });

  test("gives up after the budget and still withdraws once", async () => {
    const { io, calls } = ports([{ tryMs: 900, okMs: 900, error: "" }]);
    expect(await awaitSync(io, undefined, 1_000)).toEqual({ status: "timeout", last_ok: 0.9 });
    expect(calls.filter((call) => call === "wait")).toHaveLength(4);
    expect(calls.filter((call) => call.startsWith("withdraw"))).toEqual(["withdraw r1"]);
    expect(calls.at(-1)).toBe("withdraw r1");
  });

  test("cancellation while waiting stops reading and withdraws", async () => {
    const controller = new AbortController();
    controller.abort(new Error("client gone"));
    const { io, calls } = ports([none], { abortAt: 1_250 });
    const live = new AbortController();
    await expect(awaitSync(io, live.signal)).rejects.toThrow("aborted");
    expect(calls).toEqual(["now", "publish", "state", "now", "wait", "withdraw r1"]);
    const early = ports([none]);
    await expect(awaitSync(early.io, controller.signal)).rejects.toThrow("client gone");
    expect(early.calls).toEqual([]);
  });

  test("a failed read withdraws and propagates", async () => {
    const { io, calls } = ports([none], { fail: new Error("database is locked") });
    await expect(awaitSync(io)).rejects.toThrow("database is locked");
    expect(calls).toEqual(["now", "publish", "state", "withdraw r1"]);
  });

  test("without a watcher nothing is published or awaited", async () => {
    const { io, calls } = ports([none], { publish: null });
    expect(await awaitSync(io)).toEqual({ status: "unavailable" });
    expect(calls).toEqual(["now", "publish"]);
  });

  test("rcs freshness follows the phone sync once sync-watch runs", () => {
    const now = 100_000;
    const rows = (account: string, state: Record<string, number | string>) =>
      Object.entries(state).map(([key, value]) => ["rcs", account, key, String(value)] as const);
    expect(lagWarnings([...rows("legacy", { last_update: now - 7_200 })], now)).toEqual(["rcs/legacy לא עודכן 2 שעות"]);
    expect(lagWarnings([...rows("fresh", { last_update: now - 60, last_sync_try_ms: (now - 30) * 1000,
      last_sync_ok_ms: (now - 1_800) * 1000, last_sync_error: "" })], now)).toEqual([]);
    expect(lagWarnings([...rows("stale", { last_update: now - 60, last_sync_try_ms: (now - 60) * 1000,
      last_sync_ok_ms: (now - 10_800) * 1000, last_sync_error: "unpaired" })], now))
      .toEqual(["rcs/stale לא סונכרן עם הטלפון 3 שעות (unpaired)"]);
    expect(lagWarnings([...rows("never", { last_update: now, last_sync_try_ms: now * 1000, last_sync_error: "timeout" })], now))
      .toEqual(["rcs/never לא סונכרן עם הטלפון אף פעם (timeout)"]);
    const later = 1_000_000;
    expect(lagWarnings([["wa", "personal", "last_update", ""], ["sms", "phone", "last_pull_ok", String(later - 3_600)],
      ["sms", "phone", "phone_last_run", String(later - 100_800)]], later))
      .toEqual(["wa/personal לא עודכן אף פעם", "sms/phone: הארכיון בטלפון בן 28 שעות"]);
  });

  test("a result without --sync points to it once the phone sync is two minutes old", () => {
    expect([[], ["rcs"], ["wa", "rcs"], ["sms"], ["wa", "sms"], ["wa"]].map(hintScope)).toEqual(["rcs", "rcs", "rcs", "sms", "sms", null]);
    const at = (okMs: number | null, error = "", tryMs: number | null = okMs) => ({ tryMs, okMs, error });
    const cases: [SyncState, ReturnType<typeof hintScope>, number, ReturnType<typeof syncHint>][] = [
      [at(1_000), "rcs", 120_999, null],
      [at(1_000), "rcs", 121_000, { ageMs: 120_000, scope: "rcs", error: "" }],
      [at(1_000), "sms", 121_000, { ageMs: 120_000, scope: "sms", error: "" }],
      [at(1_000), null, 10_000_000, null],
      [at(1_000, "unpaired", 900_000), "rcs", 1_000_000, { ageMs: 999_000, scope: "rcs", error: "unpaired" }],
      [none, "rcs", 10_000_000, null],
      [at(null, "timeout", 1_000), "rcs", 10_000_000, null],
    ];
    for (const [state, scope, now, want] of cases) expect([state, scope, now, syncHint(state, scope, now)]).toEqual([state, scope, now, want]);
    expect(syncHintText({ ageMs: 23 * 60_000 + 59_000, scope: "rcs", error: "" }))
      .toBe("הסנכרון האחרון עם הטלפון היה לפני 23 דקות. SMS ו־RCS שהגיעו אחריו עוד לא באינדקס: להוסיף --sync");
    expect(syncHintText({ ageMs: 61 * 60_000, scope: "sms", error: "unpaired" }))
      .toBe("הסנכרון האחרון עם הטלפון היה לפני שעה (הניסיון האחרון נכשל: unpaired). SMS חדש נכנס קודם לערוץ rcs: להוסיף rcs ל־--channel ואת --sync");
    expect(syncHintText({ ageMs: 3 * 3_600_000, scope: "rcs", error: "" })).toContain("לפני 3 שעות.");
  });

  test("--sync belongs to comms and not to the live WhatsApp reader", () => {
    expect(parseArgs(["--comms", "--chat", "example", "--sync"], null)).toMatchObject({ sync: true, reading_comms: true });
    expect(parseArgs(["קוד", "--comms", "--sync"], null)).toMatchObject({ sync: true, used: ["comms"] });
    expect(() => parseArgs(["קוד", "--sync"], null)).toThrow(CliExit);
    expect(() => parseArgs(["--comms", "--chat", "example", "--sync", "--live"], null)).toThrow(CliExit);
  });

  test("--sync refuses a channel filter that hides fresh SMS", async () => {
    const { syncComms } = await import("./comms");
    const args = parseArgs(["--comms", "--chat", "x", "--channel", "wa,sms", "--sync"], null);
    await expect(syncComms(args as Parameters<typeof syncComms>[0])).rejects.toThrow(CliExit);
  });
});
