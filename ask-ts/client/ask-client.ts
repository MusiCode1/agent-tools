import { readFileSync, writeSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { request as secureRequest } from "node:https";

const noConnection = "אין חיבור לשרת ask";
const tokenError = "ASK_REMOTE מוגדר, אבל ASK_REMOTE_TOKEN_FILE אינו מפנה לקובץ טוקן קריא";
const requestTimeout = 150_000;

function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error("could not write output");
    offset += written;
  }
}

function fail(message: string): void {
  writeAll(2, "ask: " + message + "\n");
  process.exitCode = 2;
}

function readToken(): string {
  const configured = process.env.ASK_REMOTE_TOKEN_FILE ?? "";
  const home = process.env.HOME ?? "";
  const path = configured.startsWith("~/") && home ? home + configured.slice(1) : configured;
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

type Reply = { stdout?: string; stderr?: string; code?: number | string | boolean };

function printReply(chunks: Buffer[]): void {
  let reply: Reply;
  let code: number;
  try {
    reply = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Reply;
    if (reply === null || typeof reply !== "object" || Array.isArray(reply)) {
      throw new Error("invalid CLI reply");
    }
    const value = reply.code === undefined ? 1 : reply.code;
    code = typeof value === "number" ? Math.trunc(value) : Number(value);
    if (!Number.isInteger(code) || value === null ||
        (typeof value === "string" && !/^[+-]?\d+$/.test(value.trim())) ||
        (reply.stdout !== undefined && typeof reply.stdout !== "string") ||
        (reply.stderr !== undefined && typeof reply.stderr !== "string")) {
      throw new Error("invalid CLI reply");
    }
  } catch {
    fail(noConnection);
    return;
  }
  writeAll(1, reply.stdout ?? "");
  writeAll(2, reply.stderr ?? "");
  process.exitCode = (code % 256 + 256) % 256;
}

function send(target: URL, token: string): void {
  const body = JSON.stringify({ argv: process.argv.slice(2) });
  const options = {
    hostname: target.hostname.replace(/^\[|\]$/g, ""),
    port: target.port ? Number(target.port) : (target.protocol === "https:" ? 443 : 80),
    path: target.pathname + target.search,
    method: "POST",
    headers: {
      "Authorization": "Bearer " + token,
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(body)),
    },
  };

  let done = false;
  function finish(): boolean {
    if (done) return false;
    done = true;
    clearTimeout(timer);
    return true;
  }
  function networkError(): void {
    if (finish()) fail(noConnection);
  }
  function receive(response: IncomingMessage): void {
    if (response.statusCode !== 200) {
      if (finish()) fail("שרת ask החזיר HTTP " + String(response.statusCode));
      response.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    response.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    response.on("aborted", networkError);
    response.on("error", networkError);
    response.on("end", () => { if (finish()) printReply(chunks); });
  }
  const req = target.protocol === "https:" ? secureRequest(options, receive) : request(options, receive);
  const timer = setTimeout(() => {
    networkError();
    req.destroy();
  }, requestTimeout);
  req.on("error", networkError);
  try {
    req.end(body);
  } catch {
    networkError();
    req.destroy();
  }
}

function main(): void {
  const base = process.env.ASK_REMOTE ?? "";
  try {
    if (!base) throw new Error("missing ASK_REMOTE");
    const target = new URL(base);
    if (target.protocol !== "http:" && target.protocol !== "https:" ||
        target.username || target.password || target.search || target.hash) {
      throw new Error("invalid ASK_REMOTE");
    }
    target.pathname = target.pathname.replace(/\/+$/, "") + "/api/cli";
    const token = readToken();
    if (!token) {
      fail(tokenError);
      return;
    }
    send(target, token);
  } catch {
    fail(noConnection);
  }
}

main();
