/** Decides which stored messages the user really wrote, and joins the sources into one list. */

export type Message = { id: string; at: number; machine: string; source: string; thread: string; title: string; project: string; text: string };
/** A message as T3 Code keeps it. */
export type T3Row = { id: string; thread: string; at: number; title: string; project: string; text: string; createdBy: string; origin: string; automatic: boolean };
/** A message as the sessions database keeps it. */
export type DbRow = { id: string; session: string; at: number; machine: string; cli: string; title: string; project: string; text: string; subagent: boolean; meta: boolean };
/** Openings that this user's own agents write. The ones that the tools write are below. */
export type Automated = { prefixes: string[]; patterns: RegExp[] };

const T3_IMPORT = ["<", "# AGENTS.md", "[T3 Code:", "Delegated task", "[Historical", "Context handoff", "This session is being", "Review target", "Caveat",
  "Note: ", "Base directory", "[SYSTEM", "watch-dispatch"];
const CLIENT = [...T3_IMPORT, "Continue where you left", "[Request interrupted", "Note:", "The following is the Codex", "Update on pull", "Background command",
  "Subagent completed", "You are ", "[tool", "[Tool", "# Trigger", "Stop hook"];
const REPEAT = 10 * 60_000;

const automated = (text: string, builtIn: string[], own: Automated) => {
  const start = text.trimStart();
  return [...builtIn, ...own.prefixes].some((p) => start.startsWith(p)) || own.patterns.some((p) => p.test(start));
};

/** T3 marks what it sent by itself. Only messages that it imported from a client must be judged by their text. */
export function fromT3(rows: T3Row[], machine: string, own: Automated): Message[] {
  return rows.flatMap((r) => {
    const imported = r.origin === "server" && !r.id.startsWith("async-answer");
    if (r.createdBy !== "user" || r.automatic || (imported && automated(r.text, T3_IMPORT, own))) return [];
    return [{ id: r.id, at: r.at, machine, source: imported ? "import" : r.origin, thread: r.thread, title: r.title, project: r.project, text: r.text }];
  });
}

/** The same text is stored with other spaces and marks in each source. */
const sameText = (text: string) => text.replace(/[^\p{L}\p{N}_]+/gu, "").slice(0, 60);

/** What the user wrote outside T3. `t3` holds every T3 text, also those that were dropped, so their copies are dropped too. */
export function fromDb(rows: DbRow[], t3: string[], machines: Record<string, string>, own: Automated): Message[] {
  const known = new Set(t3.map(sameText)), last = new Map<string, number>();
  const toolResults = new Set(rows.filter((r) => r.text.startsWith("[tool_result")).map((r) => `${r.session} ${r.at}`));
  return [...rows].sort((a, b) => a.at - b.at).flatMap((r) => {
    const key = sameText(r.text);
    if (r.subagent || r.meta || !key || known.has(key) || toolResults.has(`${r.session} ${r.at}`) || automated(r.text, CLIENT, own)) return [];
    const before = last.get(key);
    if (before !== undefined && r.at - before < REPEAT) return [];
    last.set(key, r.at);
    const machine = machines[r.machine];
    if (!machine) throw new Error(`The sessions database has a machine that the settings do not name: ${r.machine}`);
    return [{ id: r.id, at: r.at, machine, source: `cli-${r.cli}`, thread: r.session, title: r.title, project: r.project, text: r.text }];
  });
}
