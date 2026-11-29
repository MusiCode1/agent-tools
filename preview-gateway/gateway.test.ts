import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COOKIE, ENTRY, ROUTES_PATH, bootstrap } from "./routes.ts";

const hostA = "a.preview.example";
const hostB = "b.preview.example";
const binary = process.env.CADDY_BIN ?? "caddy";
const command = new URL("./preview.ts", import.meta.url).pathname;
let directory: string;
let socket: string;
let publicPort: number;
let caddy: ReturnType<typeof Bun.spawn> | undefined;

function app(name: string) {
  let nextEvent = name;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (path === "/terminal" && server.upgrade(request)) return;
      if (path === "/events") {
        let timer: ReturnType<typeof setInterval>;
        return new Response(new ReadableStream({
          start(controller) {
            const tick = () => controller.enqueue(new TextEncoder().encode(`data: ${nextEvent}\n\n`));
            timer = setInterval(tick, 100);
            tick();
          },
          cancel() { clearInterval(timer); },
        }), { headers: { "Content-Type": "text/event-stream" } });
      }
      if (path === "/document.pdf" && request.headers.get("Range") === "bytes=0-3") {
        return new Response("%PDF", { status: 206, headers: { "Content-Range": "bytes 0-3/4" } });
      }
      return Response.json({
        name,
        cookie: request.headers.get("Cookie"),
        method: request.method,
        proto: request.headers.get("X-Forwarded-Proto"),
      });
    },
    websocket: {
      message(ws, message) { ws.send(`${name}:${message}`); },
    },
  });
  return { server, setEvent: (value: string) => { nextEvent = value; } };
}

const a = app("a");
const b = app("b");

function request(host: string, path = "/", init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Host", host);
  return fetch(`http://127.0.0.1:${publicPort}${path}`, { ...init, headers });
}

async function cli(...args: string[]) {
  const child = Bun.spawn([process.execPath, command, ...args, "--admin-socket", socket], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

async function add(host: string, port: number, file: string, ttl = "60s") {
  const result = await cli("add", "--host", host, "--port", String(port), "--ttl", ttl, "--link-file", file);
  if (result.code !== 0) throw Error(result.stderr);
  return JSON.parse(result.stdout) as { id: string; expiresAt: string };
}

async function enter(host: string, file: string) {
  const token = new URL((await readFile(file, "utf8")).trim()).hash.slice(1);
  const response = await request(host, ENTRY, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Origin: `https://${host}` },
  });
  expect(response.status).toBe(204);
  const cookie = response.headers.get("Set-Cookie");
  expect(Boolean(cookie?.startsWith(`${COOKIE}=`) && cookie.includes("Secure; HttpOnly; SameSite=Lax"))).toBe(true);
  if (!cookie) throw Error("Caddy did not issue a cookie.");
  return cookie.split(";")[0]!;
}

function terminal(host: string, cookie: string, origin = `https://${host}`) {
  return new WebSocket(`ws://127.0.0.1:${publicPort}/terminal`, {
    headers: { Host: host, Cookie: cookie, Origin: origin },
  });
}

function event(target: EventTarget, type: string) {
  return new Promise<Event>((resolve) => target.addEventListener(type, resolve, { once: true }));
}

async function echo(ws: WebSocket, text: string) {
  const response = event(ws, "message");
  ws.send(text);
  return (await response as MessageEvent).data;
}

async function waitForEvent(reader: ReadableStreamDefaultReader<Uint8Array>, value: string) {
  const decoder = new TextDecoder();
  for (let attempt = 0; attempt < 25; attempt++) {
    const frame = await reader.read();
    if (frame.done) throw Error("Event stream closed before the new marker arrived.");
    if (decoder.decode(frame.value).includes(`data: ${value}\n\n`)) return;
  }
  throw Error("The event stream did not deliver the new marker.");
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "pg-"));
  socket = join(directory, "admin.sock");
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  publicPort = reservation.port!;
  await reservation.stop(true);
  const config = join(directory, "caddy.json");
  await writeFile(config, JSON.stringify(bootstrap(socket, publicPort)), { mode: 0o600 });
  caddy = Bun.spawn([binary, "run", "--config", config], {
    env: { ...process.env, XDG_CONFIG_HOME: directory, XDG_DATA_HOME: directory },
    stdout: "ignore",
    stderr: "inherit",
  });
  for (let attempt = 0; attempt < 75; attempt++) {
    if (caddy.exitCode !== null) throw Error(`Caddy exited with ${caddy.exitCode}.`);
    if ((await request("unknown.preview.example").catch(() => undefined))?.status === 404) return;
    await Bun.sleep(30);
  }
  throw Error("Caddy did not become ready.");
});

afterAll(async () => {
  await a.server.stop(true);
  await b.server.stop(true);
  caddy?.kill();
  await caddy?.exited;
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("registers two concurrent previews and enforces host, cookie, expiry, and origin", async () => {
  const linkA = join(directory, "a.url");
  const linkB = join(directory, "b.url");
  const [registeredA, registeredB] = await Promise.all([
    add(hostA, a.server.port!, linkA),
    add(hostB, b.server.port!, linkB),
  ]);
  expect((await stat(socket)).mode & 0o777).toBe(0o600);
  expect((await stat(linkA)).mode & 0o777).toBe(0o600);

  const page = await request(hostA, ENTRY);
  expect(page.status).toBe(200);
  expect(page.headers.get("Cache-Control")).toBe("no-store");
  expect(await page.text()).toContain('headers: { Authorization: "Bearer " + token }');
  expect((await request(hostA, "/settings", { headers: { "Sec-Fetch-Mode": "navigate" } })).status).toBe(200);
  expect((await request(hostA, "/api/foo", { headers: { "Sec-Fetch-Mode": "navigate" } })).status).toBe(401);
  expect((await request(hostA, "/terminal", { headers: { Upgrade: "websocket" } })).status).toBe(401);
  const noCookie = terminal(hostA, "");
  await event(noCookie, "error");
  const wrongToken = await request(hostA, ENTRY, { method: "POST", headers: { Authorization: "Bearer invalid", Origin: `https://${hostA}` } });
  expect(wrongToken.status).toBe(401);
  expect(wrongToken.headers.get("Set-Cookie")).toBeNull();

  const [cookieA, cookieB] = await Promise.all([enter(hostA, linkA), enter(hostB, linkB)]);
  expect((await request(hostA, "/", { headers: { Cookie: cookieB } })).status).toBe(401);
  expect((await request("unknown.preview.example", "/", { headers: { Cookie: cookieA } })).status).toBe(404);
  expect((await request(hostA, "/api", { method: "POST", headers: { Cookie: cookieA, Origin: "https://other.example" } })).status).toBe(403);
  const foreign = terminal(hostA, cookieA, "https://other.example");
  await event(foreign, "error");
  const write = await request(hostA, "/api", { method: "POST", headers: { Cookie: `app=one; ${cookieA}; second=two`, Origin: `https://${hostA}` } });
  expect(await write.json()).toEqual({ name: "a", cookie: "app=one; second=two", method: "POST", proto: "https" });
  const pdf = await request(hostB, "/document.pdf", { headers: { Cookie: cookieB, Range: "bytes=0-3" } });
  expect(pdf.status).toBe(206);
  expect(await pdf.text()).toBe("%PDF");

  const ws = terminal(hostA, cookieA);
  await event(ws, "open");
  expect(await echo(ws, "before")).toBe("a:before");
  const stream = await request(hostA, "/events", { headers: { Cookie: cookieA } });
  const reader = stream.body!.getReader();
  try {
    await waitForEvent(reader, "a");
    const endpoint = `http://localhost${ROUTES_PATH}`;
    const prior = await fetch(endpoint, { unix: socket });
    const etag = prior.headers.get("ETag");
    if (!etag) throw Error("Caddy did not provide a configuration tag.");
    const rejected = await fetch(endpoint, {
      unix: socket,
      method: "PATCH",
      headers: { "Content-Type": "application/json", "If-Match": etag },
      body: JSON.stringify([{ handle: [{ handler: "not-a-caddy-module" }] }]),
    });
    expect(rejected.ok).toBe(false);
    expect((await request(hostA, ENTRY)).status).toBe(200);
    expect((await request(hostB, ENTRY)).status).toBe(200);
    expect((await cli("remove", "--id", registeredB.id)).code).toBe(0);
    const replacement = await add(hostB, b.server.port!, join(directory, "b-new.url"));
    expect((await cli("remove", "--id", registeredB.id)).code).toBe(0);
    expect((await request(hostB, ENTRY)).status).toBe(200);
    expect(await echo(ws, "after")).toBe("a:after");
    a.setEvent("after reloading");
    await waitForEvent(reader, "after reloading");
    expect((await cli("remove", "--id", replacement.id)).code).toBe(0);
  } finally {
    await reader.cancel();
    ws.close();
    await cli("remove", "--id", registeredA.id);
  }
}, 15000);

test("rolls back failed delivery and refuses a credential after TTL even before cleanup", async () => {
  const existing = join(directory, "existing.url");
  await writeFile(existing, "preserved");
  const error = await cli("add", "--host", hostB, "--port", String(b.server.port), "--ttl", "60s", "--link-file", existing);
  expect(error.code).toBe(1);
  expect(await readFile(existing, "utf8")).toBe("preserved");
  expect((await request(hostB, ENTRY)).status).toBe(404);
  const expiring = app("expiring");
  const linkA = join(directory, "unaffected.url");
  const linkB = join(directory, "expires.url");
  const live = await add(hostA, a.server.port!, linkA);
  const { id, expiresAt } = await add(hostB, expiring.server.port!, linkB, "3s");
  const wsA = terminal(hostA, await enter(hostA, linkA));
  const readyA = event(wsA, "open");
  const cookieB = await enter(hostB, linkB);
  const wsB = terminal(hostB, cookieB);
  await Promise.all([readyA, event(wsB, "open")]);
  const closedB = event(wsB, "close");
  const streamB = await request(hostB, "/events", { headers: { Cookie: cookieB } });
  const reader = streamB.body!.getReader();
  try {
    await waitForEvent(reader, "expiring");
    await Bun.sleep(Math.max(0, Date.parse(expiresAt) - Date.now() + 120));
    expect((await request(hostB, "/", { headers: { Cookie: cookieB } })).status).toBe(401);
    const expired = terminal(hostB, cookieB);
    await event(expired, "error");
    expect((await cli("remove", "--id", id)).code).toBe(0);
    await expiring.server.stop(true);
    await closedB;
    while (!(await reader.read().catch(() => ({ done: true }))).done) {
      // Drain buffered events; the upstream may close the stream with an error or EOF.
    }
    expect(await echo(wsA, "still here")).toBe("a:still here");
  } finally {
    wsA.close();
    wsB.close();
    await expiring.server.stop(true);
    await cli("remove", "--id", live.id);
  }
}, 12000);
