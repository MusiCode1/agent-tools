import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../store";
import { handler } from "./server";

const state = mkdtempSync(join(tmpdir(), "work-hours-")), store = openStore(state, "2026-03");
afterAll(() => rmSync(state, { recursive: true, force: true }));
store.write("data", { questions: [{ key: "a" }, { key: "b#ask" }] });
const serve = await handler(state, "/secret", () => "2026-03");
const get = (path: string, method = "GET") => serve(new Request(`http://x${path}`, { method }));
const post = (body: string, headers: Record<string, string> = {}, path = "/secret/decisions.json") =>
  serve(new Request(`http://x${path}`, { method: "POST", body, headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)), ...headers } }));

test("the page and its files are served only under the private address", async () => {
  for (const name of ["", "page.js", "page.css", "heebo.woff2", "data.json", "decisions.json"]) expect((await get(`/secret/${name}`)).status).toBe(200);
  for (const path of ["/", "/secret", "/wrong/", "/data.json", "/secret/messages.json", "/secret/../token", "/secret/%2e%2e/token"]) expect((await get(path)).status).toBe(404);
  const page = await get("/secret/");
  expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(page.headers.get("cache-control")).toContain("no-store");
});
test("other methods are refused", async () => {
  for (const method of ["PUT", "DELETE", "HEAD", "PATCH", "OPTIONS"]) expect((await get("/secret/decisions.json", method)).status).toBe(405);
});
test("an answer is saved, changed and taken back, in a file that only the user can read", async () => {
  expect(await (await post('{"key":"a","choice":"work"}')).json()).toMatchObject({ a: { choice: "work" } });
  await Promise.all([post('{"key":"a","choice":"exclude"}'), post('{"key":"b#ask","choice":"work"}')]);
  expect(await (await get("/secret/decisions.json")).json()).toMatchObject({ a: { choice: "exclude" }, "b#ask": { choice: "work" } });
  await post('{"key":"a","choice":""}');
  const file = join(state, "2026-03", "decisions.json"), saved = JSON.parse(readFileSync(file, "utf8"));
  expect(Object.keys(saved.decisions)).toEqual(["b#ask"]);
  expect(saved.log).toHaveLength(4);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});
test("anything else is refused and changes nothing", async () => {
  const before = await (await get("/secret/decisions.json")).text();
  const good = '{"key":"a","choice":"work"}';
  expect((await post(good, {}, "/secret/data.json")).status).toBe(404);
  expect((await post(good, {}, "/decisions.json")).status).toBe(404);
  expect((await post(good, { "Content-Type": "text/plain" })).status).toBe(415);
  expect((await post(JSON.stringify({ key: "a", choice: "work", more: "x".repeat(5000) }))).status).toBe(413);
  for (const body of ["{", "null", '{"key":"zzz","choice":"work"}', '{"key":"a","choice":"maybe"}']) expect((await post(body)).status).toBe(400);
  expect(await (await get("/secret/decisions.json")).text()).toBe(before);
});
test("a month that was not prepared says so", async () => {
  const empty = await handler(state, "/secret", () => "2026-04");
  expect((await empty(new Request("http://x/secret/data.json"))).status).toBe(503);
});
