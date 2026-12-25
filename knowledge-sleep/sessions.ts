/** Reads local Claude Code and Codex session files into one event list. Read-only, line by line. */
import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { jsStrings } from "./shell";

export type Client = "claude" | "codex";
export type Event =
  | { kind: "user" | "text"; t: number; text: string }
  | { kind: "tool"; t: number; id: string; name: string; commands: string[]; files: string[]; cwd: string; raw: string }
  | { kind: "result"; t: number; id: string; text: string; truncated: boolean };
export type SessionFile = { client: Client; id: string; path: string; size: number; mtimeMs: number };
export type Head = { cwds: Set<string>; relatives: Set<string>; bad: number };

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

export function listSessions(roots: { claude: string; codex: string[] }): SessionFile[] {
  const out: SessionFile[] = [];
  const walk = (client: Client, dir: string) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(client, path);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        let st;
        try { st = statSync(path); } catch { continue; } // Moved to the archive between the two calls.
        const ids = entry.name.match(UUID);
        out.push({ client, path, id: ids?.at(-1) ?? basename(entry.name, ".jsonl"), size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  };
  walk("claude", roots.claude);
  roots.codex.forEach((dir) => walk("codex", dir));
  return out;
}

/** Complete lines up to the size the file had when it was opened. A line still being written is left for later. */
export function* lines(path: string, size = 1 << 20): Generator<Buffer> {
  const fd = openSync(path, "r");
  try {
    const end = fstatSync(fd).size;
    const chunk = Buffer.allocUnsafe(size);
    let rest: Buffer[] = [];
    for (let at = 0; at < end;) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, end - at), at);
      if (!n) break;
      at += n;
      let from = 0;
      for (let nl; (nl = chunk.subarray(0, n).indexOf(10, from)) >= 0; from = nl + 1) {
        const piece = chunk.subarray(from, nl);
        yield rest.length ? Buffer.concat([...rest, piece]) : piece;
        rest = [];
      }
      if (from < n) rest.push(Buffer.from(chunk.subarray(from, n)));
    }
  } finally { closeSync(fd); }
}

const textOf = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((c) => typeof c === "string" ? c : typeof c?.text === "string" ? c.text : "").join("\n") : "";

/** Text that the client adds in the user's name. It does not end an episode. */
const injected = (text: string) => /^\s*(?:<|# AGENTS\.md|Caveat:|\[Request interrupted)/.test(text);

/** Reads the whole file: a session is judged by everything in it, not only by the night's window. */
export function readSession(file: SessionFile, visit: (event: Event) => void): Head {
  const head: Head = { cwds: new Set(), relatives: new Set(), bad: 0 };
  const read = file.client === "claude" ? claudeRecord : codexRecord;
  if (file.client === "claude") for (const id of file.path.match(UUID) ?? []) if (id !== file.id) head.relatives.add(id);
  for (const line of lines(file.path)) {
    if (!line.length) continue;
    if (!INTERESTING[file.client].some((key) => line.includes(key))) continue;
    let record;
    try { record = JSON.parse(line.toString("utf8")); } catch { head.bad++; continue; }
    read(record, file, head, visit);
  }
  head.relatives.delete(file.id);
  return head;
}

/** Relations that one file declares, without reading its events. Every file is asked, also those that did not change. */
export function relativesOf(file: SessionFile): string[] {
  const ids = new Set<string>();
  if (file.client === "claude") {
    for (const id of file.path.match(UUID) ?? []) ids.add(id);
    for (const line of lines(file.path)) if (line.includes('"type":"derived-from"')) for (const id of line.toString("utf8").match(UUID) ?? []) ids.add(id);
  } else for (const line of lines(file.path, 1 << 16)) {
    const head: Head = { cwds: new Set(), relatives: ids, bad: 0 };
    try { codexRecord(JSON.parse(line.toString("utf8")), file, head, () => {}); } catch { /* The full scan reports it. */ }
    break;
  }
  ids.delete(file.id);
  return [...ids];
}

const INTERESTING: Record<Client, string[]> = {
  claude: ['"type":"user"', '"type":"assistant"', '"type":"derived-from"'],
  codex: ['"type":"session_meta"', '"type":"turn_context"', '"type":"response_item"'],
};

function claudeRecord(r: any, _file: SessionFile, head: Head, visit: (e: Event) => void) {
  if (typeof r.cwd === "string" && (r.type === "user" || r.type === "assistant")) head.cwds.add(r.cwd);
  if (r.type === "derived-from") { for (const id of JSON.stringify(r).match(UUID) ?? []) head.relatives.add(id); return; }
  if (r.type !== "user" && r.type !== "assistant") return;
  const t = Date.parse(r.timestamp);
  const content = r.message?.content;
  if (typeof content === "string") {
    if (r.type === "assistant") visit({ kind: "text", t, text: content });
    else if (!r.isMeta && !injected(content)) visit({ kind: "user", t, text: "" });
    return;
  }
  for (const b of Array.isArray(content) ? content : []) {
    if (b.type === "text" && r.type === "assistant") visit({ kind: "text", t, text: b.text });
    else if (b.type === "text" && !r.isMeta && !injected(b.text)) visit({ kind: "user", t, text: "" });
    else if (b.type === "tool_use") {
      const input = b.input ?? {};
      visit({
        kind: "tool", t, id: b.id, name: b.name, raw: JSON.stringify(input), cwd: r.cwd ?? "",
        commands: b.name === "Bash" && typeof input.command === "string" ? [input.command] : [],
        files: b.name === "Read" && typeof input.file_path === "string" ? [input.file_path] : [],
      });
    } else if (b.type === "tool_result") {
      visit({ kind: "result", t, id: b.tool_use_id, text: textOf(b.content), truncated: Boolean(r.toolUseResult?.persistedOutputPath) });
    }
  }
}

function codexRecord(r: any, _file: SessionFile, head: Head, visit: (e: Event) => void) {
  const p = r.payload ?? {};
  if (r.type === "session_meta") {
    if (typeof p.cwd === "string") head.cwds.add(p.cwd);
    // A fork starts with a copy of its parent's records, including the parent's own session_meta.
    for (const id of [p.id, p.session_id, p.parent_thread_id, p.forked_from_id, p.source?.subagent?.thread_spawn?.parent_thread_id]) {
      if (typeof id === "string") head.relatives.add(id);
    }
    return;
  }
  if (r.type === "turn_context") { if (typeof p.cwd === "string") head.cwds.add(p.cwd); return; }
  if (r.type !== "response_item") return;
  const t = Date.parse(r.timestamp);
  if (p.type === "message") {
    const text = textOf(p.content);
    if (p.role === "assistant") visit({ kind: "text", t, text });
    else if (p.role === "user" && !injected(text)) visit({ kind: "user", t, text: "" });
  } else if (p.type === "custom_tool_call" || p.type === "function_call" || p.type === "local_shell_call") {
    const raw = typeof p.input === "string" ? p.input : typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.action ?? {});
    const called = [...raw.matchAll(/tools\.(\w+)\(/g)].map((m) => m[1]);
    visit({
      kind: "tool", t, id: p.call_id, name: [p.namespace, p.namespace && `${p.namespace}${p.name}`, p.name, ...called].filter(Boolean).join(" "), raw, files: [], cwd: [...head.cwds].at(-1) ?? "",
      commands: p.name === "exec" ? jsStrings(raw).filter((s) => !s.startsWith("*** Begin Patch"))
        : p.type === "local_shell_call" ? [(p.action?.command ?? []).at(-1) ?? ""] : jsStrings(raw),
    });
  } else if (p.type === "custom_tool_call_output" || p.type === "function_call_output") {
    const blocks = Array.isArray(p.output) ? p.output.map((b: any) => b?.text ?? "") : [String(p.output ?? "")];
    for (const text of blocks) visit({ kind: "result", t, id: p.call_id, text, truncated: text.includes("Warning: truncated output") });
  }
}
