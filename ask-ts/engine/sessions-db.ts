import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expandHome } from "../server/config";

export class SessionsConnectionError extends Error {}
export class SessionsPermissionError extends SessionsConnectionError {}

export type SqlParam = string | number;
type Cell = string | number | null | Uint8Array;
export type Row = Cell[];
type Statement = [sql: string, params: SqlParam[]];
type Result = { columns: string[]; rows: Row[] };
interface Query {
  (sql: string, params: SqlParam[]): Promise<Row[]>;
  batch(statements: Statement[]): Promise<Result[]>;
  remote: boolean;
}

function decode(cell: { type: string; value: string; base64: string }): Cell {
  switch (cell.type) {
    case "null": return null;
    case "integer":
    case "float": return Number(cell.value);
    case "text": return cell.value;
    case "blob": return Buffer.from(cell.base64, "base64");
    default: throw new SessionsConnectionError("unexpected Hrana value type");
  }
}

function remoteQuery(rawUrl: string, signal?: AbortSignal): Query {
  const endpoint = new URL(rawUrl.startsWith("libsql:") ? "https:" + rawUrl.slice(7) : rawUrl);
  if (!["http:", "https:"].includes(endpoint.protocol) || !endpoint.hostname ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new SessionsConnectionError("invalid SESSIONS_DB_URL");
  }
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") + "/v3/pipeline";
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const host = process.env.SESSIONS_DB_HOST;
  if (host) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(host)) throw new SessionsConnectionError("invalid SESSIONS_DB_HOST");
    headers.Host = host;
  }
  const tokenPath = process.env.SESSIONS_DB_AUTH_TOKEN_FILE;
  const token = tokenPath ? readFileSync(tokenPath, "utf8").trim() : process.env.SESSIONS_DB_AUTH_TOKEN;
  if (tokenPath && !token) throw new SessionsConnectionError("empty sessions bearer token file");
  if (token) headers.Authorization = "Bearer " + token;

  const batch = async (statements: Statement[]): Promise<Result[]> => {
    const requests = statements.map(([sql, params]) => ({
      type: "execute", stmt: { sql, args: params.map((value) => typeof value === "number" ?
        { type: "integer", value: String(value) } : { type: "text", value }) },
    }));
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetch(endpoint, {
      method: "POST", headers, redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      body: JSON.stringify({ requests: [...requests, { type: "close" }] }),
    });
    if (response.status === 401 || response.status === 403) throw new SessionsPermissionError("הגישה למסד הסשנים נדחתה");
    if (!response.ok) throw new SessionsConnectionError(`libSQL HTTP ${response.status}`);
    const { results } = await response.json() as { results: Array<{
      type: string;
      error?: { code: string };
      response?: { result: { cols?: { name: string }[]; rows: Parameters<typeof decode>[0][][] } };
    }> };
    if (results.length !== requests.length + 1 || results.at(-1)?.type !== "ok") {
      throw new SessionsConnectionError("invalid libSQL HTTP response");
    }
    return results.slice(0, -1).map((item) => {
      if (item.type === "error") throw new SessionsConnectionError(`libSQL query failed (${item.error?.code || "SQL_ERROR"})`);
      if (item.type !== "ok" || !item.response) throw new SessionsConnectionError("invalid libSQL HTTP response");
      const { cols, rows } = item.response.result;
      return { columns: cols?.map((column) => column.name) ?? [], rows: rows.map((row) => row.map(decode)) };
    });
  };
  return Object.assign(async (sql: string, params: SqlParam[]) => (await batch([[sql, params]]))[0].rows,
    { batch, remote: true });
}

function localPath(rawUrl?: string): string {
  if (rawUrl) {
    const url = new URL(rawUrl);
    if (url.search || url.hash) throw new SessionsConnectionError("invalid SQLite file URL");
    return fileURLToPath(url);
  }
  let configured: string | undefined;
  try {
    configured = JSON.parse(readFileSync(expandHome("~/.config/agent-sessions/config.json"), "utf8")).db_path;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new SessionsConnectionError("קונפיג agent-sessions פגום");
  }
  return expandHome(configured || "~/.local/state/agent-sessions/sessions.db");
}

export async function withConnection<T>(
  fn: (query: Query) => Promise<T>,
  signal?: AbortSignal,
  preserveSqlError = false,
): Promise<T> {
  const rawUrl = process.env.SESSIONS_DB_URL;
  let local = false;
  try {
    signal?.throwIfAborted();
    if (rawUrl && !rawUrl.startsWith("file:")) return await fn(remoteQuery(rawUrl, signal));
    const path = localPath(rawUrl);
    if (!existsSync(path)) throw new SessionsConnectionError(`אין DB ב-${path}`);
    const db = new Database(path, { readonly: true });
    local = true;
    try {
      const batch = async (statements: Statement[]): Promise<Result[]> => statements.map(([sql, params]) => {
        signal?.throwIfAborted();
        const statement = db.query(sql);
        const rows = statement.values(...params) as Row[];
        return { rows, columns: statement.columnNames };
      });
      return await fn(Object.assign(async (sql: string, params: SqlParam[]) => (await batch([[sql, params]]))[0].rows,
        { batch, remote: false }));
    } finally {
      db.close();
    }
  } catch (error) {
    if (signal?.aborted || error instanceof SessionsConnectionError || local && preserveSqlError) throw error;
    throw new SessionsConnectionError("session lookup failed");
  }
}
