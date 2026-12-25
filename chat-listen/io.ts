/** The real `ask`, doorbell, T3 server and files behind the ports. */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Chat, type Doorbell, type Listener, type Message, type WacliMessage, extraOf } from "./core";
import type { Bell, Chats, Store, T3, Thread } from "./ports";

export type Config = { doorbell: { url: string; tokenFile: string }; wacli: string[]; timeZone?: string; t3?: { home?: string } };

const expand = (path: string) => path.replace(/^~(?=\/)/, homedir());

export function loadConfig(path: string): Config {
  const config = JSON.parse(readFileSync(path, "utf8")) as Partial<Config>;
  if (typeof config.doorbell?.url !== "string" || typeof config.doorbell.tokenFile !== "string") throw new Error(`${path}: missing doorbell`);
  if (!Array.isArray(config.wacli) || !config.wacli.length) throw new Error(`${path}: missing wacli`);
  return config as Config;
}

async function run(command: string[], timeout = 20_000): Promise<string> {
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`${command[0]}: ${err.trim() || out.trim() || `exit ${code}`}`);
  return out;
}

/** A send that is cut off here may still go out there, so files get more time than they need. */
const FILE_TIMEOUT = 300_000;

type AskMessage = { ref: string; ts: number; sender: string; from_me: boolean | number; text: string };

/** `ask` finds a chat by its name and reads it. `wacli` sends, downloads, and knows the buttons, which `ask` leaves out. */
export function askChats(wacli: string[]): Chats {
  // The ref that `ask` gives the same message.
  const refOf = (chat: Chat, messageId: string) =>
    createHash("sha1").update(`${chat.channel}|${chat.account}|${chat.id}/${messageId}`).digest("hex").slice(0, 12);
  const sent = async (chat: Chat, args: string[], timeout = 60_000) => {
    const reply = JSON.parse(await run([...wacli, "send", ...args, "--to", chat.id, "--json"], timeout)) as { data?: { id?: string }; error?: string | null };
    if (!reply.data?.id) throw new Error(`ההודעה לא נשלחה: ${reply.error ?? "אין מזהה בתשובה"}`);
    return refOf(chat, reply.data.id);
  };
  const read = async (chat: string, limit: number, sender?: string) => {
    const out = await run(["ask", "--comms", "--chat", chat, ...(sender ? ["--from", sender] : []), "--live", "--json", "-n", String(limit)]);
    const reply = JSON.parse(out) as { conversation: Chat; messages: AskMessage[] };
    return {
      chat: reply.conversation,
      messages: reply.messages.map((m): Message => ({ ref: m.ref, ts: m.ts, sender: m.sender, fromMe: !!m.from_me, text: m.text })),
    };
  };
  return {
    open: async (query, limit) => {
      const { chat, messages } = await read(query, limit);
      return { chat: { id: chat.id, name: chat.name || chat.id, channel: chat.channel, account: chat.account }, messages };
    },
    latest: async (chat, limit, sender) => (await read(chat.id, limit, sender)).messages,
    contacts: async (query) => {
      const { contacts } = JSON.parse(await run(["ask", "contacts", "--comms", "--json", query])) as { contacts: { channel: string; jid: string | null; name: string }[] };
      return contacts.flatMap((c) => c.channel === "wa" && c.jid ? [{ id: c.jid, name: c.name }] : []);
    },
    send: (chat, text) => sent(chat, ["text", "--message", text]),
    sendFile: async (chat, { path, name, caption }) => {
      if (!statSync(path).isFile()) throw new Error(`${path} אינו קובץ`);
      return await sent(chat, ["file", "--file", path, ...(name ? ["--filename", name] : []), ...(caption ? ["--caption", caption] : [])], FILE_TIMEOUT);
    },
    choose: (chat, messageId, optionId) => sent(chat, ["select", "--id", messageId, "--button-id", optionId]),
    extras: async (chat, limit) => {
      const out = await run([...wacli, "--read-only", "messages", "list", "--chat", chat.id, "--limit", String(limit), "--json"]);
      const { data } = JSON.parse(out) as { data: { messages: WacliMessage[] | null } };
      return new Map((data.messages ?? []).flatMap((m) => {
        const extra = extraOf(m);
        return extra ? [[refOf(chat, m.MsgID), extra] as const] : [];
      }));
    },
    download: async (chat, messageId, path) => {
      await run([...wacli, "--read-only", "media", "download", "--chat", chat.id, "--id", messageId, "--output", path, "--json"], FILE_TIMEOUT);
    },
  };
}

export function httpBell({ url, tokenFile }: Config["doorbell"]): Bell {
  const call = async (method: string, id: string, body?: unknown) => {
    const reply = await fetch(`${url}/listeners/${id}`, {
      method, headers: { Authorization: `Bearer ${readFileSync(expand(tokenFile), "utf8").trim()}` },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(8000),
    });
    const parsed = await reply.json() as { error?: string };
    if (reply.status === 404 && method === "GET") return null;
    if (!reply.ok) throw new Error(`הפעמון ענה ${reply.status}: ${parsed.error}`);
    return parsed;
  };
  return {
    status: async (id) => await call("GET", id) as Doorbell,
    put: async (id, body) => { await call("PUT", id, body); },
    remove: async (id) => { await call("DELETE", id); },
  };
}

/** Effect RPC over the WebSocket of the running server. `t3` has no command for scheduled tasks. */
export class T3Server implements T3, AsyncDisposable {
  #socket: Promise<WebSocket> | undefined;
  #sequence = 0;
  constructor(readonly home = process.env.T3CODE_HOME ?? join(homedir(), ".t3")) {}

  async #connect(): Promise<WebSocket> {
    const { origin } = JSON.parse(readFileSync(join(expand(this.home), "userdata/server-runtime.json"), "utf8")) as { origin: string };
    const token = (await run(["t3", "auth", "session", "issue", "--scope", "orchestration:read", "--scope", "orchestration:operate",
      "--ttl", "5m", "--label", "chat-listen", "--token-only"])).trim();
    const socket = new WebSocket(`${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=2`, { headers: { Authorization: `Bearer ${token}` } } as never);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = socket.onclose = () => reject(new Error("T3 לא קיבל את החיבור"));
      setTimeout(() => reject(new Error("T3 לא ענה לחיבור")), 10_000).unref();
    });
    return socket;
  }

  async #call(method: string, payload: unknown): Promise<any> {
    const socket = await (this.#socket ??= this.#connect()), id = String(++this.#sequence);
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => done(() => reject(new Error(`${method}: אין תשובה מ־T3`))), 20_000);
      const done = (settle: () => void) => { clearTimeout(timer); socket.removeEventListener("message", onMessage); settle(); };
      const onMessage = ({ data }: MessageEvent) => {
        const frame = JSON.parse(String(data));
        if (frame._tag !== "Exit" || frame.requestId !== id) return;
        const error = frame.exit.cause?.reasons?.[0]?.error;
        done(() => frame.exit._tag === "Success" ? resolve(frame.exit.value) : reject(new Error(`${method}: ${error?.message ?? error?._tag ?? "נכשל"}`)));
      };
      socket.addEventListener("message", onMessage);
      socket.send(JSON.stringify({ _tag: "Request", id, tag: method, payload, headers: [] }));
    });
  }

  async thread(id: string): Promise<Thread> {
    const { thread } = JSON.parse(await run(["t3", "thread", "show", id, "--json"]));
    return {
      threadId: thread.threadId, projectId: thread.projectId, instanceId: thread.providerInstanceId, model: thread.model,
      runtimeMode: thread.runtimeMode, interactionMode: thread.interactionMode, archived: thread.archived,
    };
  }

  async save(thread: Thread, task: Parameters<T3["save"]>[1]): Promise<string | undefined> {
    const { threadId, projectId, instanceId, model, runtimeMode, interactionMode } = thread;
    const result = await this.#call("scheduledTasks.upsert", {
      ...task, enabled: true, projectId, threadId, threadMode: "continue", sendMode: "auto", workspaceStrategy: { type: "root" },
      modelSelection: { instanceId, model }, runtimeMode, interactionMode, createdBy: "agent", creationSource: "mcp",
    });
    return result.task.webhook?.path;
  }

  async remove(taskId: string) { await this.#call("scheduledTasks.delete", { id: taskId }); }

  async [Symbol.asyncDispose]() { (await this.#socket?.catch(() => undefined))?.close(); }
}

/** One private file per listener, and a private folder for what was downloaded from its chat. */
export function fileStore(dir: string): Store {
  const path = (id: string) => join(dir, `${id}.json`), valid = (id: string) => /^[a-z0-9-]+$/.test(id);
  const get = (id: string): Listener | undefined => {
    if (!valid(id)) return undefined;
    try { return JSON.parse(readFileSync(path(id), "utf8")) as Listener; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  };
  const save = (listener: Listener) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const scratch = `${path(listener.id)}.${process.pid}.tmp`;
    writeFileSync(scratch, JSON.stringify(listener, null, 1), { mode: 0o600 });
    renameSync(scratch, path(listener.id));
  };
  return {
    get, save,
    all: () => {
      let names: string[] = [];
      try { names = readdirSync(dir); } catch { /* Nothing was registered yet. */ }
      return names.filter((n) => n.endsWith(".json")).sort().flatMap((n) => get(n.slice(0, -5)) ?? []);
    },
    change: (id, change) => { const listener = get(id); if (listener) save({ ...listener, ...change(listener) }); },
    place: (id, name) => {
      mkdirSync(join(dir, id), { recursive: true, mode: 0o700 });
      return join(dir, id, name);
    },
    remove: (id) => {
      if (!valid(id)) return;
      rmSync(join(dir, id), { recursive: true, force: true });
      rmSync(path(id), { force: true });
    },
  };
}

export const random = (bytes: number) => randomBytes(bytes).toString("hex");
