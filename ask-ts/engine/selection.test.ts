import { expect, test } from "bun:test";
import { parseArgs } from "./args";
import { Engine } from "./engine";
import { searchKnowledge, type RecollDoc } from "./knowledge-query";
import type { RecollLease } from "./recoll-pool";
import { failure, type SourceResult } from "./render";
import { Search } from "../server/search";

// Recoll returns candidates in index order. Record which details actually get fetched.
const current = { space: "wiki", lifecycle: "current", kind: "guide", audience: "agents" };
function index(docs: RecollDoc[], metadata = true) {
  const ranks: number[] = [];
  const queries: string[] = [];
  const db: RecollLease = {
    confdir: "/synthetic-ask-index",
    async request<T>({ op, expr, ranks: requested }: Parameters<RecollLease["request"]>[0]): Promise<T> {
      if (op === "xquery") return { xquery: expr } as T;
      if (op === "details") {
        ranks.push(...requested as number[]);
        return { rows: [] } as T;
      }
      if (op !== "query") throw Error("Unexpected operation " + op);
      if (expr === "kind:* space:* lifecycle:*" || expr === "audience:*") {
        return { docs: metadata ? [current] : [] } as T;
      }
      queries.push(String(expr));
      return { docs, total: docs.length } as T;
    },
  };
  return { ranks, queries, async run(limit: number, ...flags: string[]) {
    const args = parseArgs(["widget", "--knowledge", ...flags], null);
    if (args.command !== "search") throw Error("Expected a query");
    return searchKnowledge(db, "widget", limit, 12, false, args.knowledge_options);
  }};
}

const guide = { ...current, url: "/wiki/guide.md", title: "widget" };
const book = { ...current, kind: "runbook", url: "/agents/start.md", title: "setup" };
const archived = { ...guide, url: "/wiki/archive/old.md" };

test("howto chooses an active agent runbook before a better lexical hit and falls back explicitly", async () => {
  const source = index([archived, guide, { ...book, url: "/agents/other.md", audience: "humans" }, book]);
  const result = await source.run(1, "--howto");
  expect(result.hits.map(hit => hit.path)).toEqual([book.url]);
  expect(source.ranks).toEqual([3]);
  expect(result.fallback).toBeUndefined();
  const fallback = await index([archived, guide]).run(1, "--howto");
  expect(fallback.hits.map(hit => hit.path)).toEqual([guide.url]);
  expect(fallback.fallback).toBe("guides_or_entities");
});

test("selection excludes history by default and rotates between distinct groups before repeating", async () => {
  const source = index([archived, guide, guide, { ...guide, url: "/wiki/extra.md" }, { url: "/src/widget.ts" }]);
  const result = await source.run(2);
  expect(result.hits.map(hit => hit.path)).toEqual([guide.url, "/src/widget.ts"]);
  expect(source.ranks).toEqual([1, 4]);
  expect(result.truncated).toBe(true);
  const full = await source.run(10);
  expect(full.hits.map(hit => hit.path)).toEqual([guide.url, "/src/widget.ts", "/wiki/extra.md"]);
  expect(full.truncated).toBe(false);
  const history = await source.run(2, "--history");
  expect(history.hits.map(hit => hit.path)).toEqual([archived.url]);
  expect(history.hits[0].classification_source).toBe("path");
});

test("missing required metadata stops selection before requesting candidate details", async () => {
  const source = index([book], false);
  const result = await source.run(3, "--howto");
  expect(result.error_code).toBe("METADATA_UNAVAILABLE");
  expect(result.hits).toEqual([]);
  expect(source.queries).toEqual(["askstatusprobe"]);
  expect(source.ranks).toEqual([]);
});

test("partial results keep healthy hits and distinguish degradation from total failure", async () => {
  for (const mode of ["ok", "language", "knowledge", "sessions", "both", "denied"]) {
    const engine = new Engine({
      knowledge: async () => {
        if (mode === "both" || mode === "knowledge") throw Error("offline");
        return { source: "knowledge", total: 1, hits: [{ path: guide.url }],
          language: { status: mode === "language" ? "partial" : "ok" } };
      },
      sessions: async () => {
        if (mode === "sessions" || mode === "both") throw Error("offline");
        if (mode === "denied") return failure("sessions", "PERMISSION_DENIED", "denied");
        return { source: "sessions", total: 1, hits: [{ session: "one", text: "widget" }] };
      },
    });
    const reply = await engine.cli(["widget", "--json"], null);
    const data = JSON.parse(reply.stdout);
    expect(reply.code).toBe(mode === "denied" ? 2 : mode === "both" ? 1 : 0);
    expect(data.status).toBe(mode === "ok" ? "ok" : mode === "both" ? "error" : "partial");
    const [docs, sessions] = data.results;
    expect(docs.hits).toEqual(["knowledge", "both"].includes(mode) ? [] : [{ path: guide.url }]);
    expect(sessions.hits).toEqual(["sessions", "both", "denied"].includes(mode) ? [] : [{ session: "one", text: "widget" }]);
    expect((data.warning_details ?? []).map((row: SourceResult) => row.source))
      .toEqual(data.results.filter((row: SourceResult) => row.error).map((row: SourceResult) => row.source));
  }
});

test("technical search keeps the available part and scopes each failure and freshness warning", async () => {
  const engine = new Engine({
    knowledge: async () => failure("knowledge", "DATABASE_UNAVAILABLE", "offline"),
    sessions: async () => ({ source: "sessions", total: 1, groups: [{ hit_index: 0 }],
      hits: [{ session: "one", text: "widget", title: "Example", ts: 1, project: "demo", cli: "cli" }] }),
    delayedSessions: () => ["fixture"],
  });
  const search = new Search({ roots: [], obsidian: {}, indexed_repositories: {}, access: null,
    clients: [], listen: [] }, Buffer.alloc(32), 5, engine.cli.bind(engine));
  try {
    expect(await search.search("technical", "widget", "", 4, "troubleshoot", false)).toEqual({
      parts: { docs: { error: "failed" }, sessions: { stale: true, hits: [
        { id: "one", text: "widget", title: "Example", ts: 1, project: "demo", cli: "cli" },
      ] } },
    });
  } finally { search.close(); }
});
