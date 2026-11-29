import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

export const ENTRY = "/_preview/enter";
export const COOKIE = "__Host-preview";
export const ROUTES_PATH = "/config/apps/http/servers/previews/routes/0/handle/0/routes";
export const MAX_TTL = 24 * 60 * 60;
const STREAM_CLOSE_DELAY_NS = (MAX_TTL + 60 * 60) * 1_000_000_000;
const page = readFileSync(new URL("./entry.html", import.meta.url), "utf8")
  .replaceAll("{", "\\{")
  .replaceAll("}", "\\}");

export function port(value: string | undefined): number {
  if (!value || !/^\d+$/.test(value)) throw Error("A port number is required.");
  const number = Number(value);
  if (number < 1 || number > 65535) throw Error("Port must be between 1 and 65535.");
  return number;
}

export function hostname(value: string | undefined): string {
  const host = value?.toLowerCase();
  if (!host || host.length > 253 || !host.includes(".") || !/[a-z]/.test(host.split(".").at(-1) ?? "")) {
    throw Error("A DNS hostname is required, without a scheme or port.");
  }
  for (const label of host.split(".")) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      throw Error("A DNS hostname is required, without a scheme or port.");
    }
  }
  return host;
}

export function duration(value: string | undefined): number {
  const match = value?.match(/^(\d+)([smh])$/);
  if (!match) throw Error("Specify --ttl with a unit (e.g. 45m).");
  const unit = match[2] as "s" | "m" | "h";
  const seconds = Number(match[1]) * { s: 1, m: 60, h: 3600 }[unit];
  if (seconds < 1 || seconds > MAX_TTL) throw Error("TTL must be between 1s and 24h.");
  return seconds;
}

export function checkSocket(socket: string): string {
  if (!isAbsolute(socket) || /[|\r\n\0]/.test(socket) || Buffer.byteLength(socket) > 100) {
    throw Error("Provide a short absolute path to the private Unix socket.");
  }
  return socket;
}

export function bootstrap(socket: string, listenPort: number) {
  return {
    admin: { listen: `unix/${checkSocket(socket)}|0600`, config: { persist: false } },
    apps: {
      http: {
        servers: {
          previews: {
            listen: [`127.0.0.1:${listenPort}`],
            automatic_https: { disable: true },
            routes: [
              { handle: [{ handler: "subroute", routes: [] }] },
              { handle: [response(404, "Unknown preview.")] },
            ],
          },
        },
      },
    },
  };
}

type Matcher = {
  path?: string[];
  method?: string[];
  expression?: string;
  header?: Record<string, string[]>;
  vars?: Record<string, string[]>;
  not?: Matcher[];
};

type Handler = { handler: string } & Record<string, unknown>;

type ManagedRoute = {
  "@id": string;
  match: [{ host: [string] }];
  terminal: true;
  handle: [{ handler: "subroute"; routes: Array<{ match?: Matcher[]; handle: Handler[] }> }];
};

function response(statusCode: number, body: string, headers: Record<string, string[]> = {}): Handler {
  return {
    handler: "static_response",
    status_code: statusCode,
    headers: { "Cache-Control": ["no-store"], ...headers },
    body,
  };
}

const loginPage = response(200, page, {
  "Content-Type": ["text/html; charset=utf-8"],
  "Content-Security-Policy": ["default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"],
  "X-Content-Type-Options": ["nosniff"],
});

const upgrade = { header: { Upgrade: ["*"] } };

export function makePreview(host: string, upstreamPort: number, ttl: number, now = Date.now()) {
  const id = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const cookie = randomBytes(32).toString("base64url");
  const expires = Math.floor(now / 1000) + ttl;
  const expiration = new Date(expires * 1000);
  const origin = `https://${host}`;
  const link = `${origin}${ENTRY}#${token}`;
  const credential = {
    expression: `int({time.now.unix}) < ${expires}`,
    vars: { [`{http.request.cookie.${COOKIE}}`]: [cookie] },
  };
  const proxy: Handler = {
    handler: "reverse_proxy",
    upstreams: [{ dial: `127.0.0.1:${upstreamPort}` }],
    stream_close_delay: STREAM_CLOSE_DELAY_NS,
    headers: {
      request: {
        set: { "X-Forwarded-Proto": ["https"] },
        replace: {
          Cookie: [
            { search_regexp: `^${COOKIE}=[^;]*(;[ \t]*|$)` },
            { search_regexp: `;[ \t]*${COOKIE}=[^;]*` },
          ],
        },
      },
    },
  };
  const route: ManagedRoute = {
    "@id": id,
    match: [{ host: [host] }],
    terminal: true,
    handle: [{
      handler: "subroute",
      routes: [
        {
          match: [{ expression: `int({time.now.unix}) >= ${expires}` }],
          handle: [response(401, "This preview has expired.")],
        },
        {
          match: [{
            path: [ENTRY],
            method: ["POST"],
            header: { Authorization: [`Bearer ${token}`], Origin: [origin] },
          }],
          handle: [response(204, "", {
            "Set-Cookie": [`${COOKIE}=${cookie}; Expires=${expiration.toUTCString()}; Path=/; Secure; HttpOnly; SameSite=Lax`],
          })],
        },
        { match: [{ path: [ENTRY], method: ["GET"] }], handle: [loginPage] },
        { match: [{ path: [ENTRY] }], handle: [response(401, "Invalid preview access link.")] },
        {
          match: [
            { ...credential, header: { Origin: [origin] } },
            { ...credential, method: ["GET", "HEAD"], not: [upgrade] },
          ],
          handle: [proxy],
        },
        { match: [credential], handle: [response(403, "Invalid preview origin.")] },
        {
          match: [{
            method: ["GET"],
            header: { "Sec-Fetch-Mode": ["navigate"] },
            not: [upgrade, { path: ["/api", "/api/*"] }],
          }],
          handle: [loginPage],
        },
        { handle: [response(401, "Preview access required.")] },
      ],
    }],
  };
  return { id, expiresAt: expiration.toISOString(), link, route };
}

export function routeId(route: unknown): string {
  if (typeof route === "object" && route && "@id" in route && typeof route["@id"] === "string") {
    return route["@id"];
  }
  throw Error("Unexpected route in the dedicated preview configuration.");
}

export function routeHost(route: unknown): string {
  if (typeof route === "object" && route && "match" in route && Array.isArray(route.match)) {
    const match: unknown = route.match[0];
    if (typeof match === "object" && match && "host" in match && Array.isArray(match.host) &&
        typeof match.host[0] === "string") {
      return match.host[0];
    }
  }
  throw Error("Unexpected host in the dedicated preview configuration.");
}
