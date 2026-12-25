/** Reads local Claude Code and Codex session files into one event list. Read-only, line by line. */
import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { jsStrings } from "./shell";

export type Client = "claude" | "codex";
/** `note` is text that came in without ending an episode. Text of `user` and `note` is only judged, never kept. */
export type Event =
  | { kind: "cwd" | "user" | "note" | "text"; t: number; text: string }
  | { kind: "tool"; t: number; id: string; name: string; commands: string[]; files: string[]; cwd: string; raw: string }
  | { kind: "result"; t: number; id: string; text: string; truncated: boolean };
export type SessionFile = { client: Client; id: string; path: string; size: number; mtimeMs: number };
/** A session that this one came from. `inherits` tells that its history was copied, not only that it gave the task. */
export type Parent = { id: string; inherits: boolean };
export type Head = { cwds: Set<string>; cwd: string; parents: Map<string, boolean>; bad: number };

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
/** Standing instructions name private sources in every session, so they say nothing about this one. */
const standing = (text: string) => /^\s*(?:# AGENTS\.md|<(?:environment_context|user_instructions|system-reminder|local-command-caveat)\b|Caveat:)/.test(text);

const parent = (head: Head, id: unknown, inherits: boolean) => { if (typeof id === "string") head.parents.set(id, inherits || head.parents.get(id) === true); };
function moved(head: Head, cwd: unknown, t: number, visit: (e: Event) => void) {
  if (typeof cwd !== "string") return;
  head.cwd = cwd;
  if (head.cwds.has(cwd)) return;
  head.cwds.add(cwd); visit({ kind: "cwd", t, text: cwd });
}
function said(text: string, t: number, visit: (e: Event) => void) {
  if (!standing(text)) visit({ kind: injected(text) ? "note" : "user", t, text });
}

/** Reads the whole file: a session is judged by everything in it, not only by the night's window. */
export function readSession(file: SessionFile, visit: (event: Event) => void): Head {
  const head: Head = { cwds: new Set(), cwd: "", parents: new Map(), bad: 0 };
  const read = file.client === "claude" ? claudeRecord : codexRecord;
  if (file.client === "claude") for (const id of file.path.match(UUID) ?? []) parent(head, id, true); // A subagent can start with a copy.
  for (const line of lines(file.path)) {
    if (!line.length) continue;
    if (!INTERESTING[file.client].some((key) => line.includes(key))) continue;
    let record;
    try { record = JSON.parse(line.toString("utf8")); } catch { head.bad++; continue; }
    read(record, file, head, visit);
  }
  head.parents.delete(file.id);
  return head;
}

/** The parents that one file declares, without judging its events. Every file is asked, also those that did not change. */
export function parentsOf(file: SessionFile): Parent[] {
  const head: Head = { cwds: new Set(), cwd: "", parents: new Map(), bad: 0 };
  if (file.client === "claude") {
    for (const id of file.path.match(UUID) ?? []) parent(head, id, true);
    for (const line of lines(file.path)) if (line.includes('"type":"derived-from"')) for (const id of line.toString("utf8").match(UUID) ?? []) parent(head, id, true);
  } else for (const line of lines(file.path, 1 << 16)) { // The first record names them all.
    try { codexRecord(JSON.parse(line.toString("utf8")), file, head, () => {}); } catch { /* The full scan reports it. */ }
    break;
  }
  head.parents.delete(file.id);
  return [...head.parents].map(([id, inherits]) => ({ id, inherits }));
}

const INTERESTING: Record<Client, string[]> = {
  claude: ['"type":"user"', '"type":"assistant"', '"type":"derived-from"', '"queued_command"'],
  codex: ['"type":"session_meta"', '"type":"turn_context"', '"type":"response_item"'],
};

function claudeRecord(r: any, _file: SessionFile, head: Head, visit: (e: Event) => void) {
  if (r.type === "derived-from") { for (const id of JSON.stringify(r).match(UUID) ?? []) parent(head, id, true); return; }
  const t = Date.parse(r.timestamp);
  // What the user, or a finished background task, said while the agent was working.
  if (r.type === "attachment" && r.attachment?.type === "queued_command") { visit({ kind: "note", t, text: textOf(r.attachment.prompt) }); return; }
  if (r.type !== "user" && r.type !== "assistant") return;
  moved(head, r.cwd, t, visit);
  const content = r.message?.content;
  if (typeof content === "string") {
    if (r.type === "assistant") visit({ kind: "text", t, text: content });
    else if (!r.isMeta) said(content, t, visit);
    return;
  }
  for (const b of Array.isArray(content) ? content : []) {
    if (b.type === "text" && r.type === "assistant") visit({ kind: "text", t, text: b.text });
    else if (b.type === "text" && !r.isMeta) said(b.text, t, visit);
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
  const t = Date.parse(r.timestamp);
  if (r.type === "session_meta") {
    // A fork starts with a copy of its parent's records, including the parent's own session_meta.
    parent(head, p.id, true); parent(head, p.forked_from_id, true);
    for (const id of [p.session_id, p.parent_thread_id, p.source?.subagent?.thread_spawn?.parent_thread_id]) parent(head, id, false);
    moved(head, p.cwd, t, visit);
    return;
  }
  if (r.type === "turn_context") { moved(head, p.cwd, t, visit); return; }
  if (r.type !== "response_item") return;
  if (p.type === "message") {
    const text = textOf(p.content);
    if (p.role === "assistant") visit({ kind: "text", t, text });
    else if (p.role === "user") for (const part of Array.isArray(p.content) ? p.content : [p.content]) said(textOf([part]), t, visit);
  } else if (p.type === "agent_message") visit({ kind: "note", t, text: JSON.stringify(p) });
  else if (p.type === "custom_tool_call" || p.type === "function_call" || p.type === "local_shell_call") {
    const raw = typeof p.input === "string" ? p.input : typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.action ?? {});
    const called = [...raw.matchAll(/tools\.(\w+)\(/g)].map((m) => m[1]);
    visit({
      kind: "tool", t, id: p.call_id, name: [p.namespace, p.namespace && `${p.namespace}${p.name}`, p.name, ...called].filter(Boolean).join(" "), raw, files: [], cwd: head.cwd,
      commands: p.name === "exec" ? jsStrings(raw).filter((s) => !s.startsWith("*** Begin Patch"))
        : p.type === "local_shell_call" ? [(p.action?.command ?? []).at(-1) ?? ""] : jsStrings(raw),
    });
  } else if (p.type === "custom_tool_call_output" || p.type === "function_call_output") {
    const blocks = Array.isArray(p.output) ? p.output.map((b: any) => b?.text ?? "") : [String(p.output ?? "")];
    for (const text of blocks) visit({ kind: "result", t, id: p.call_id, text, truncated: text.includes("Warning: truncated output") });
  }
}
