/** Serves the page and the prepared month on this machine only. The one thing that the page can write is an answer to a question. */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config";
import type { PageData } from "../contract";
import { parseAnswer } from "../decisions/core";
import { saveAnswer } from "../decisions/io";
import { decisionsOf } from "../month";
import { openStore } from "../store";

const PAGE = join(import.meta.dir, "page"), LARGEST = 4096;
const HEADERS = {
  "Cache-Control": "no-store, max-age=0", "X-Robots-Tag": "noindex, nofollow, noarchive", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const reply = (status: number, body: string | Uint8Array<ArrayBuffer>, type = "text/plain") => new Response(body, { status, headers: { ...HEADERS, "Content-Type": `${type}; charset=utf-8` } });
const json = (value: unknown) => reply(200, JSON.stringify(value), "application/json");

/** Part of the address, because the page may be reached through a tunnel. It stays the same after a restart. */
function token(state: string): string {
  const file = join(state, "token");
  if (!existsSync(file)) { mkdirSync(state, { recursive: true, mode: 0o700 }); writeFileSync(file, Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url"), { mode: 0o600 }); }
  chmodSync(file, 0o600);
  const value = readFileSync(file, "utf8").trim();
  if (value.length < 24) throw new Error(`${file} is too short to keep the page private`);
  return value;
}

export async function handler(state: string, base: string, month: () => string): Promise<(r: Request) => Promise<Response>> {
  const built = await Bun.build({ entrypoints: [join(PAGE, "page.ts")], minify: true, target: "browser" });
  if (!built.success) throw new Error(`The page could not be built: ${built.logs.join("\n")}`);
  const files = new Map([
    ["", { type: "text/html", body: new Uint8Array(readFileSync(join(PAGE, "index.html"))) }], ["page.css", { type: "text/css", body: new Uint8Array(readFileSync(join(PAGE, "page.css"))) }],
    ["heebo.woff2", { type: "font/woff2", body: new Uint8Array(readFileSync(join(PAGE, "heebo.woff2"))) }], ["page.js", { type: "text/javascript", body: new Uint8Array(await built.outputs[0]!.arrayBuffer()) }],
  ]);
  const save = async (r: Request) => {
    // A page of another site cannot send this content type without asking first, and that question is refused.
    if (r.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase() !== "application/json") return reply(415, "JSON only\n");
    const size = Number(r.headers.get("content-length") ?? NaN);
    if (!(size > 0 && size <= LARGEST)) return reply(413, "Bad size\n");
    let body: unknown;
    try { body = await r.json(); } catch { return reply(400, "Bad request\n"); }
    const store = openStore(state, month()), data = store.read<PageData | null>("data", null);
    const given = parseAnswer(body, new Set(data?.questions.map((q) => q.key)));
    return given ? json(saveAnswer(store, given, Date.now())) : reply(400, "Unknown question or choice\n");
  };
  return async (r) => {
    try {
      const path = new URL(r.url).pathname, name = path.startsWith(`${base}/`) ? path.slice(base.length + 1) : null;
      if (r.method === "POST") return name === "decisions.json" ? await save(r) : reply(404, "Not found\n");
      if (r.method !== "GET") return reply(405, "Not allowed\n");
      const file = name === null ? undefined : files.get(name);
      if (file) return reply(200, file.body, file.type);
      if (name === "decisions.json") return json(decisionsOf(openStore(state, month())));
      if (name === "data.json") { const data = openStore(state, month()).read<PageData | null>("data", null); return data ? json(data) : reply(503, "Not prepared yet\n"); }
      return reply(404, "Not found\n");
    } catch (e) { console.error((e as Error).message); return reply(500, "Failed\n"); }
  };
}

export async function serve(config: Config, month: () => string): Promise<void> {
  const base = `/${token(config.state)}`, fetch = await handler(config.state, base, month);
  const server = Bun.serve({ hostname: "127.0.0.1", port: config.port, maxRequestBodySize: 65_536, fetch });
  console.log(`http://127.0.0.1:${server.port}/, and the private part of the address is in ${join(config.state, "token")}`);
}
