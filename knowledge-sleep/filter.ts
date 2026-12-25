/**
 * Decides which sessions may be used at all. The default answer is no.
 * A session is judged by its whole file and by every session it is related to.
 */
import { Database } from "bun:sqlite";
import type { Config } from "./config";
import { routeTo } from "./config";
import { askCalls, parseShell, readsPrivate, resultSources } from "./ask";
import { directories } from "./shell";
import { readSession, type SessionFile } from "./sessions";

/** Personal sources of `ask`. These hold on every instance, so they are not configurable. */
const PRIVATE_SOURCE = [
  /--(?:comm?s?|di(?:a(?:ry?)?)?)(?!\w)/,
  /\bask["',\s]+(?:msg|chats|contacts)\b/,
  /--sr?c?[=\s"',]+[^\s;|]*\b(?:comms|diary)\b/,
];
const PRIVATE_RESULTS = new Set(["comms", "diary"]);
/** This process must never read its own sessions. */
const OWN = /knowledge-sleep/;

export type Scan = { size: number; mtimeMs: number; reasons: string[]; relatives: string[]; asks: number };
export type ScanCache = Record<string, Scan>;

const inside = (path: string, root: string) => path === root || path.startsWith(root + "/");

export function projectOf(cwd: string, config: Config): string | null {
  return config.projects.find((p) => p.paths.some((root) => inside(cwd, root)))?.name ?? null;
}

export class Filter {
  private deny: { name: string; re: RegExp }[];
  private route: (cwd: string) => string | null;

  constructor(private config: Config) {
    this.deny = config.deny.map((d) => ({ name: d.name, re: new RegExp(d.pattern, "iu") }));
    this.route = routeTo(config.routing.config);
  }

  private denied(text: string): string[] {
    return this.deny.filter((d) => d.re.test(text)).map((d) => `deny:${d.name}`);
  }

  cwdReasons(cwds: Iterable<string>): string[] {
    const reasons = new Set<string>();
    let index = 0;
    for (const cwd of cwds) {
      this.denied(cwd).forEach((r) => reasons.add(r));
      if (OWN.test(cwd)) reasons.add("own_process");
      if (projectOf(cwd, this.config)) {
        if (this.route(cwd) !== this.config.routing.repo) reasons.add("routed_elsewhere");
      } else if (index === 0 || !this.config.scratch.some((s) => inside(cwd, s))) reasons.add("unlisted_directory");
      index++;
    }
    if (!index) reasons.add("no_directory");
    return [...reasons];
  }

  /** Directories that a command moved to. The client does not always record them. */
  private visited(paths: Iterable<string>): string[] {
    const inScratch = (p: string) => this.config.scratch.some((s) => inside(p, s));
    return [...new Set([...paths].filter((p) => !inScratch(p)).flatMap((p) => this.cwdReasons([p])))];
  }

  /** Reads one file completely. The result holds reasons and ids, never content. */
  scan(file: SessionFile): Scan {
    const reasons = new Set<string>();
    const visited = new Set<string>();
    let asks = 0;
    const head = readSession(file, (e) => {
      if (e.kind === "tool") {
        const text = e.raw + "\n" + e.commands.join("\n");
        if (PRIVATE_SOURCE.some((re) => re.test(text))) reasons.add("private_source");
        if (OWN.test(text)) reasons.add("own_process");
        this.denied(e.name + "\n" + text).forEach((r) => reasons.add(r));
        const workdir = e.name.startsWith("exec") ? /\bworkdir["']?\s*:\s*["'`](\/[^"'`$]+)["'`]/.exec(e.raw)?.[1] : undefined;
        if (workdir) visited.add(workdir.replace(/(.)\/$/, "$1"));
        for (const c of e.commands) {
          if (!/\bask\b|\bcd\b/.test(c)) continue;
          const commands = parseShell(c);
          if (readsPrivate(commands, text)) reasons.add("private_source");
          asks += askCalls(commands).length;
          for (const d of directories(commands, workdir ?? e.cwd)) visited.add(d);
        }
      } else if (e.kind === "result" && e.text.includes("ctx=") || e.kind === "result" && e.text.includes('"sources"')) {
        if (resultSources(e.text).some((s) => PRIVATE_RESULTS.has(s))) reasons.add("private_source");
      }
    });
    this.visited(visited).forEach((r) => reasons.add(r));
    this.cwdReasons(head.cwds).forEach((r) => reasons.add(r));
    if (head.bad) reasons.add("unreadable_records");
    return { size: file.size, mtimeMs: file.mtimeMs, reasons: [...reasons].sort(), relatives: [...head.relatives], asks };
  }
}

/** Parent, child and fork relations that T3 Code knows about. Throws when the database cannot be read. */
export function threadLinks(path: string): [string, string][] {
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout=20000");
    const links: [string, string][] = [];
    for (const row of db.query("SELECT thread_id a, child_thread_id b FROM orchestration_v2_projection_subagents WHERE child_thread_id IS NOT NULL").all() as { a: string; b: string }[]) {
      links.push([`t3:${row.a}`, `t3:${row.b}`]);
    }
    const threads = db.query(`SELECT provider_thread_id id, thread_id a, json_extract(payload_json,'$.nativeThreadRef.nativeId') native,
      json_extract(payload_json,'$.forkedFrom.providerThreadId') fork FROM orchestration_v2_projection_provider_threads`).all() as Record<"id" | "a" | "native" | "fork", string | null>[];
    for (const row of threads) {
      links.push([`provider:${row.id}`, `t3:${row.a}`]);
      if (row.native) links.push([`provider:${row.id}`, row.native]);
      if (row.fork) links.push([`provider:${row.id}`, `provider:${row.fork}`]);
    }
    return links;
  } finally { db.close(); }
}
