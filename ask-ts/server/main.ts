import { readFileSync, realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, resolve } from "node:path";
import { Access, Clients, createToken, deviceCookie, isDevice, newPairCode, pairCodeValid, signingKey } from "./auth";
import { expandHome, loadConfig, stateDir, type Config } from "./config";
import { IndexedDocumentUnavailable } from "./documents";
import { encodeJson } from "./json";
import { Search, SearchError, UnsupportedSearch } from "./search";
import { clip } from "./sessions";

const CLI_BODY = 64 * 1024;
const MAX_ARGV = 64;
const ARG_LIMIT = 4096;
const SEARCH_SLOTS = 8;
const TYPES: Record<string, string> = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
};
const HEADERS = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

type Reply = (code: number, value: unknown, type?: string, headers?: Record<string, string>) => void;
type Dependencies = { fetchKeys?: (url: string, init: RequestInit) => Promise<Response>; cliSeconds?: number };

function cleanTerm(raw: string): string {
  let term = clip(raw.trim().replace(/\s+/g, " "), 500);
  const syntax = term.replace(/(?<=[א-ת])"(?=[א-ת])/g, "");
  if ((syntax.match(/"/g)?.length ?? 0) % 2) {
    term = term.replace(/(?<![א-ת])"|"(?![א-ת])/g, " ").trim();
  }
  return /[\p{L}\p{N}_]/u.test(term) ? term : "";
}

function validArgv(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_ARGV &&
    value.every((arg) => typeof arg === "string" && !arg.includes("\0") && Array.from(arg).length <= ARG_LIMIT);
}

async function body(request: IncomingMessage, limit: number): Promise<Record<string, unknown> | null> {
  const size = Number(request.headers["content-length"]);
  if (size > limit) {
    request.resume();
    return null;
  }
  const chunks: Buffer[] = [];
  let read = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      read += chunk.length;
      if (read > limit) {
        request.resume();
        return null;
      }
      chunks.push(chunk);
    }
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function queryParams(raw: string) {
  const params = new URLSearchParams(raw);
  const get = (key: string) => params.getAll(key).find((value) => value !== "") ?? "";
  const number = (key: string, fallback: number, maximum: number) => {
    const value = get(key);
    return /^\d{1,6}$/.test(value) ? Math.min(maximum, Math.max(1, Number(value))) : fallback;
  };
  return { get, number };
}

function api(search: Search, route: string, raw: string): unknown {
  const { get, number } = queryParams(raw);
  switch (route) {
    case "search": {
      const source = get("src");
      const term = source === "docs" || source === "technical" ? clip(get("q").trim(), 500) : cleanTerm(get("q"));
      const since = get("since");
      if (!term || since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) return { hits: [] };
      return search.search(source, term, since, number("n", 30, 60), get("intent"), get("mode") === "original");
    }
    case "knowledge-status": return search.knowledgeStatus();
    case "sessions-status": return search.sessionsStatus();
    case "doc": return search.readDocument(get("path"));
    case "session": return search.sessions.read(get("id"));
    case "message": return search.message(get("ref"), number("around", 10, 300));
    default: return null;
  }
}

function staticFile(root: string, name: string, send: Reply): void {
  let file: string;
  try {
    file = realpathSync(resolve(root, name));
    if (!file.startsWith(root + "/") || !statSync(file).isFile()) throw new Error("invalid static file");
  } catch {
    send(404, { error: "missing" });
    return;
  }
  send(200, readFileSync(file), TYPES[extname(file)] ?? "application/octet-stream");
}

export function start(config: Config, state: string, dependencies: Dependencies = {}) {
  const key = signingKey(state);
  const access = config.access ? new Access(config.access, dependencies.fetchKeys) : null;
  const clients = new Clients(config.clients);
  const hosts = new Set(config.listen);
  if (config.access) hosts.add(config.access.host);
  const staticRoot = realpathSync(expandHome(process.env.ASK_WEB_STATIC ?? "ask-web/static"));
  const worker = expandHome(process.env.ASK_WEB_WORKER ?? "ask-ts/server/bridge/ask_warm_worker.py");
  const search = new Search(config, key, resolve(worker), dependencies.cliSeconds);
  let active = 0;
  const waiting: Array<() => void> = [];

  async function limited<T>(action: () => T | Promise<T>): Promise<T> {
    if (active >= SEARCH_SLOTS) await new Promise<void>((ready) => { waiting.push(ready); });
    else active++;
    try {
      return await action();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const send: Reply = (status, data, contentType = "application/json", headers = {}) => {
      const payload = Buffer.isBuffer(data) ? data : Buffer.from(encodeJson(data));
      response.sendDate = true;
      response.writeHead(status, {
        ...HEADERS, ...headers, "Server": "ask-web", "Content-Type": contentType + "; charset=utf-8",
        "Content-Length": String(payload.length),
      });
      response.end(request.method === "HEAD" ? undefined : payload);
    };
    if (!hosts.has(request.headers.host ?? "")) {
      request.resume();
      send(421, { error: "host" });
      return;
    }
    const url = request.url ?? "";
    const question = url.indexOf("?");
    const path = question < 0 ? url : url.slice(0, question);
    const query = question < 0 ? "" : url.slice(question + 1);
    try {
      if (request.method === "POST") {
        if (url === "/api/cli") {
          const client = clients.find(request.headers.authorization ?? "");
          if (!client) {
            request.resume();
            send(401, { error: "token" });
            return;
          }
          const argv = (await body(request, CLI_BODY))?.argv;
          if (!validArgv(argv)) {
            send(400, { error: "argv" });
            return;
          }
          send(200, await limited(() => search.cli(argv, client.sources)));
        } else if (url === "/pair") {
          if (!pairCodeValid(state, (await body(request, 4096))?.code)) {
            send(403, { error: "code" });
            return;
          }
          send(200, { ok: true }, "application/json", { "Set-Cookie": deviceCookie(key) });
        } else {
          request.resume();
          send(404, { error: "missing" });
        }
        return;
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        request.resume();
        send(501, { error: "method" });
        return;
      }
      if (!path.startsWith("/api/")) {
        staticFile(staticRoot, path === "/" || path === "/pair" ? "index.html" : path.replace(/^\/+/, ""), send);
        return;
      }
      const assertion = request.headers["cf-access-jwt-assertion"];
      if (!isDevice(key, request.headers.cookie ?? "") &&
          !(access && typeof assertion === "string" && await access.allows(assertion))) {
        send(401, { error: "device" });
        return;
      }
      const data = await limited(() => api(search, path.slice("/api/".length), query));
      if (data === null || data === undefined) send(404, { error: "missing" });
      else send(200, data);
    } catch (error) {
      if (response.headersSent || response.destroyed) return;
      if (error instanceof IndexedDocumentUnavailable) send(404, { error: "indexed_document_unavailable" });
      else if (error instanceof UnsupportedSearch) send(400, { error: error.message });
      else if (error instanceof SearchError) send(502, { error: error.message });
      else {
        console.error("ask-web: request failed");
        send(500, { error: "failed" });
      }
    }
  }

  if (!config.listen.length) throw new Error("missing listen address");
  const servers = config.listen.map((address) => {
    const separator = address.lastIndexOf(":");
    const hostname = address.slice(0, separator).replace(/^\[|\]$/g, "");
    const portText = address.slice(separator + 1);
    if (separator <= 0 || !/^\d+$/.test(portText) || Number(portText) > 65535) throw new Error("invalid listen address");
    const server = createServer({ headersTimeout: 60_000, requestTimeout: 130_000, keepAliveTimeout: 60_000 }, handle);
    server.setTimeout(130_000);
    server.listen(Number(portText), hostname);
    return server;
  });
  const close = () => {
    search.close();
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
  };
  return { servers, close };
}

export function run(dependencies?: Dependencies): void {
  const args = process.argv.slice(2);
  if (args[0] === "token" && args.length === 2) {
    console.log(createToken(args[1]));
  } else if (args[0] === "pair" && args.length === 1) {
    const config = loadConfig();
    const code = newPairCode(stateDir());
    for (const address of config.listen) console.log(`http://${address}/pair#${code}`);
  } else if (args[0] === "serve" && args.length === 1) {
    const app = start(loadConfig(), stateDir(), dependencies);
    process.once("SIGINT", app.close);
    process.once("SIGTERM", app.close);
  } else {
    console.error("usage: ask-web serve | pair | token FILE");
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  try {
    run();
  } catch {
    console.error("ask-web: startup failed");
    process.exitCode = 1;
  }
}
