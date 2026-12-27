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
const REPEAT = 10 * 60_000, DELIVERY = 60_000;
const REVIEWER = "Guardian review"; // The title that Codex gives to its own approval checks.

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

/**
 * What the user wrote outside T3. T3 hands each message to a client, which keeps a copy, often with quotes and context around it.
 * So a copy is known by its text or by its time: `texts` holds every T3 text, also those that were dropped, and `t3` what the user wrote there.
 */
export function fromDb(rows: DbRow[], texts: string[], t3: Message[], machines: Record<string, string>, own: Automated): Message[] {
  const known = new Set(texts.map(sameText)), last = new Map<string, number>();
  const toolResults = new Set(rows.filter((r) => r.text.startsWith("[tool_result")).map((r) => `${r.session} ${r.at}`));
  const typed = Map.groupBy(t3.filter((m) => m.source !== "import"), (m) => m.machine);
  return [...rows].sort((a, b) => a.at - b.at).flatMap((r) => {
    const key = sameText(r.text);
    if (r.subagent || r.meta || r.title === REVIEWER || !key || known.has(key) || toolResults.has(`${r.session} ${r.at}`) || automated(r.text, CLIENT, own)) return [];
    const machine = machines[r.machine];
    if (!machine) throw new Error(`The sessions database has a machine that the settings do not name: ${r.machine}`);
    if (typed.get(machine)?.some((m) => Math.abs(m.at - r.at) <= DELIVERY)) return [];
    const before = last.get(key);
    if (before !== undefined && r.at - before < REPEAT) return [];
    last.set(key, r.at);
    return [{ id: r.id, at: r.at, machine, source: `cli-${r.cli}`, thread: r.session, title: r.title, project: r.project, text: r.text }];
  });
}
