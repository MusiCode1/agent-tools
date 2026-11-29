import { request } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { ROUTES_PATH, routeHost, routeId } from "./routes.ts";

const MAX_ATTEMPTS = 8;
const TIMEOUT_MS = 5_000;

type AdminResponse = { status: number; etag?: string; body: string };

class AdminTransportError extends Error {}

async function call(socketPath: string, method: "GET" | "PATCH", body?: string, etag?: string): Promise<AdminResponse> {
  return new Promise((resolve, reject) => {
    const transportFailure = () => reject(new AdminTransportError("Caddy Admin API connection failed."));
    const headers: Record<string, string> = {};
    if (etag) headers["If-Match"] = etag;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(body));
    }
    const req = request({ socketPath, method, path: ROUTES_PATH, headers }, (res) => {
      const chunks: string[] = [];
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => chunks.push(chunk));
      res.on("error", transportFailure);
      res.on("end", () => resolve({
        status: res.statusCode ?? 0,
        etag: res.headers.etag,
        body: chunks.join(""),
      }));
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(Error("Caddy Admin API request timed out.")));
    req.on("error", transportFailure);
    req.end(body);
  });
}

async function update(socket: string, edit: (routes: unknown[]) => unknown[] | undefined) {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await pause(Math.min(20 * 2 ** (attempt - 1), 400));
    try {
      const current = await call(socket, "GET");
      if (current.status !== 200 || !current.etag) {
        throw Error(`Could not read the dedicated Caddy preview routes (HTTP ${current.status}).`);
      }
      const routes: unknown = JSON.parse(current.body);
      if (!Array.isArray(routes)) throw Error("Expected a list of dedicated Caddy preview routes.");
      const updated = edit(routes);
      if (!updated) return;
      const result = await call(socket, "PATCH", JSON.stringify(updated), current.etag);
      if (result.status === 412) continue;
      if (result.status !== 200) throw Error(`Caddy rejected the preview update (HTTP ${result.status}).`);
      return;
    } catch (error) {
      // Reloading can briefly recycle the socket, even after a PATCH took effect.
      // Read the current state before retrying the same registration or removal.
      if (!(error instanceof AdminTransportError) || attempt === MAX_ATTEMPTS - 1) throw error;
    }
  }
  throw Error("Caddy preview routes changed repeatedly. Try the command again.");
}

export function addRoute(socket: string, route: unknown) {
  const host = routeHost(route);
  const id = routeId(route);
  return update(socket, (existing) => {
    const registered = existing.find((item) => routeHost(item) === host);
    if (registered) {
      if (routeId(registered) === id) return;
      throw Error(`A preview is already registered for ${host}.`);
    }
    return [...existing, route];
  });
}

export function removeRoute(socket: string, id: string) {
  return update(socket, (existing) => {
    const updated = existing.filter((route) => routeId(route) !== id);
    return updated.length === existing.length ? undefined : updated;
  });
}
