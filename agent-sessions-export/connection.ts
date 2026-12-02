import { createClient, type Client } from "@libsql/client";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function configuredDbPath(): string | undefined {
  try {
    const config = JSON.parse(readFileSync(join(homedir(), ".config", "agent-sessions", "config.json"), "utf8"));
    return typeof config.db_path === "string" ? config.db_path : undefined;
  } catch {
    return undefined;
  }
}

type FileTarget = { path: string; url: string };
type ServerTarget = { path?: undefined; url: string; host?: string };
export type DbTarget = FileTarget | ServerTarget;

function serverUrl(name: string, value: string): string {
  const invalid = () => new Error(`${name} must be a full HTTP(S) or libsql URL without credentials, query, or fragment`);
  let url: URL;
  try { url = new URL(value); }
  catch { throw invalid(); }
  if (!["http:", "https:", "libsql:"].includes(url.protocol) || !url.hostname
      || url.username || url.password || url.search || url.hash) throw invalid();
  return url.href;
}

function serverTarget(prefix: string, value: string): ServerTarget {
  const url = serverUrl(`${prefix}_URL`, value);
  const host = process.env[`${prefix}_HOST`] || undefined;
  if (host && !/^[a-z0-9_.-]+$/i.test(host)) {
    throw new Error(`${prefix}_HOST must be a hostname`);
  }
  return { url, host };
}

export function dbTarget(explicitPath?: string, configPath = configuredDbPath()): DbTarget {
  const configuredUrl = explicitPath === undefined ? process.env.SESSIONS_DB_URL : undefined;
  if (configuredUrl && !configuredUrl.startsWith("file:")) {
    return serverTarget("SESSIONS_DB", configuredUrl);
  }
  const input = explicitPath ?? configuredUrl ?? process.env.AGENT_SESSIONS_DB ?? configPath
    ?? join(homedir(), ".cache", "agent-sessions", "sessions.db");
  const path = input.startsWith("file:") ? fileURLToPath(new URL(input, pathToFileURL(process.cwd() + "/"))) : resolve(
    input.startsWith("~/") ? join(homedir(), input.slice(2)) : input,
  );
  return { path, url: pathToFileURL(path).href };
}

export function serverTargetKey(target: ServerTarget): string {
  return target.host ? `${target.url}\n${target.host.toLowerCase()}` : target.url;
}

function authToken(prefix: string): string | undefined {
  const name = `${prefix}_AUTH_TOKEN`;
  const tokenPath = process.env[`${name}_FILE`];
  if (!tokenPath) return process.env[name];
  const token = readFileSync(tokenPath, "utf8").trim();
  if (!token) throw new Error(`${name}_FILE is empty`);
  return token;
}

function openServer(target: ServerTarget, prefix: string): Client {
  const { url, host } = target;
  return createClient({
    url, authToken: authToken(prefix),
    fetch: host ? (input, init) => {
      const request = new Request(input, init);
      request.headers.set("Host", host);
      return fetch(request);
    } : undefined,
  });
}

export function openIndex(target: DbTarget): Client {
  return target.path === undefined ? openServer(target, "SESSIONS_DB") : createClient({ url: target.url });
}

export function openHeavy(index: ServerTarget): Client {
  const name = "SESSIONS_DB_HEAVY_URL";
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for server-side heavy access`);
  const heavy = serverTarget("SESSIONS_DB_HEAVY", value);
  const indexUrl = new URL(index.url);
  const heavyUrl = new URL(heavy.url);
  const namespace = (target: ServerTarget, url: URL) =>
    (target.host ?? url.hostname).toLowerCase().split(".")[0];
  if (indexUrl.protocol === heavyUrl.protocol && indexUrl.host === heavyUrl.host
      && namespace(index, indexUrl) === namespace(heavy, heavyUrl)) {
    throw new Error(`${name} and SESSIONS_DB_HEAVY_HOST must address a separate namespace`);
  }
  return openServer(heavy, "SESSIONS_DB_HEAVY");
}

export async function openReadIndex(target: DbTarget): Promise<Client> {
  const client = openIndex(target);
  try {
    if (target.path !== undefined) await client.execute("PRAGMA query_only=ON");
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}
