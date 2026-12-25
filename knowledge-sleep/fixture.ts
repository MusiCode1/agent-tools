/** A complete synthetic machine for the tests: sessions of both clients, a knowledge repository and a fake client. */
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, type Config } from "./config";

export const HOUR = 3600_000;
export const NOW = Date.UTC(2030, 0, 10, 2, 0, 0);
export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export function ask(term: string, options: { paths?: string[]; projects?: string[]; sources?: string; warning?: string } = {}): string {
  const { paths = [], projects = [] } = options;
  return [
    `${term} · knowledge ≈${paths.length} · sessions ${projects.length}    [מקורות: ${options.sources ?? "knowledge,sessions"} · ctx=12]`,
    paths.length ? "── knowledge ── 1ms" : "— knowledge: אין תוצאות", ...paths.map((p) => `  A title · ${p.startsWith("wiki/") ? "Projects/kb/" : ""}${p}   [wiki]`),
    projects.length ? "── sessions ── 1ms" : "— sessions: אין תוצאות", ...projects.map((p) => `  2030-01-01 10:00 · ${p} · codex · user    ask session abc`),
    ...(options.warning ? [`⚠️ ${options.warning}`] : []),
  ].join("\n");
}

export type Step = { user: string } | { text: string } | { run: string; out?: string; truncated?: boolean; workdir?: string } | { read: string } | { tool: string; input: unknown } | { wait: number };
export type Made = { client: "claude" | "codex"; id: string; cwd?: string; steps: Step[]; start?: number; parent?: string; dir?: string; prefix?: string };

export class Machine {
  readonly home = mkdtempSync(join(tmpdir(), "ks-test-"));
  readonly repo = join(this.home, "Projects/kb");
  readonly config: Config;
  readonly configPath = join(this.home, "config.json");
  private calls = 0;

  constructor(change: (raw: any) => void = () => {}) {
    const h = this.home;
    for (const d of ["claude/projects", "codex/sessions", "codex/archived", "seen", "bin", "Projects/app", "Projects/kb"]) mkdirSync(join(h, d), { recursive: true });
    this.file("routing.json", JSON.stringify({ default: "tech", routes: [{ match: `${h}/Projects/app/secret`, repo: "private" }] }));
    this.page("wiki/tools/widget.md", "---\ntitle: Widget\n---\n# Widget\n\nThe widget listens on port 1111.\n\nSECRETLINE diary-place holds more.\n");
    this.page("wiki/tools/gear.md", "# Gear\n\nThe gear moved the widget to port 2222.\n");
    this.page("wiki/people/someone.md", "# Someone\n\nCANARY_PERSON widget\n");
    this.git("init", "-q", "-b", "main"); this.commit("first");
    const db = new Database(join(h, "t3.sqlite"));
    db.exec(`CREATE TABLE orchestration_v2_projection_subagents(thread_id TEXT, child_thread_id TEXT); CREATE TABLE orchestration_v2_projection_provider_threads(provider_thread_id TEXT, thread_id TEXT, first_run_ordinal INTEGER, last_run_ordinal INTEGER, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, project_id TEXT, payload_json TEXT); CREATE TABLE projection_projects(project_id TEXT, workspace_root TEXT);
      CREATE TABLE orchestration_v2_projection_messages(thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT)`);
    db.query("INSERT INTO projection_projects VALUES ('app', ?), ('other', ?), ('general', ?)").run(join(h, "Projects/app"), join(h, "Projects/other"), join(h, "Projects/general"));
    db.close();
    const raw = {
      home: h,
      stateDir: join(h, "state"), sessions: { claude: join(h, "claude/projects"), codex: [join(h, "codex/sessions"), join(h, "codex/archived")] },
      t3Database: join(h, "t3.sqlite"), routing: { config: join(h, "routing.json"), repo: "tech" },
      projects: [{ name: "kb", paths: [join(h, "Projects/kb"), join(h, "worktrees/kb")] }, { name: "app", paths: [join(h, "Projects/app")] }],
      parents: [join(h, "Projects/general")], scratch: ["/tmp/scratch"], deny: [{ name: "diary_vault", pattern: "diary-place" }, { name: "messages", pattern: "\\bchatcli\\b|mcp__mail" }, { name: "experiments", pattern: "lab-run", keepBefore: true }, { name: "personal_life", pattern: "wedding", words: true }],
      knowledge: { repo: this.repo, ref: "origin/main", include: ["wiki/"], exclude: ["wiki/people/"], commits: ["wiki"] },
      claude: { bin: join(h, "bin/claude"), account: "agent@example.test", model: "model-x", effort: "high", minFreePercent: 20, timeoutSeconds: 20 },
      limits: { cases: 20, proposals: 5, inputChars: 100_000, rawDays: 14 },
    };
    change(raw);
    this.file("config.json", JSON.stringify(raw));
    this.config = loadConfig(this.configPath);
    this.git("remote", "add", "origin", this.repo); this.git("fetch", "-q", "origin");
    this.client({});
  }

  file(path: string, text: string) { const p = join(this.home, path); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); return p; }
  page(path: string, text: string) { this.file(`Projects/kb/${path}`, text); }
  git(...args: string[]) {
    const p = Bun.spawnSync(["git", "-C", this.repo, "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args],
      { env: { PATH: process.env.PATH!, HOME: this.home, GIT_CONFIG_NOSYSTEM: "1", GIT_COMMITTER_DATE: new Date(NOW - 5 * HOUR).toISOString() } });
    if (p.exitCode) throw new Error(p.stderr.toString());
    return p.stdout.toString();
  }
  commit(message: string) { this.git("add", "--", "wiki"); this.git("commit", "-q", "-m", message); }
  t3(...rows: [string, ...(string | number | null)[]][]) {
    const db = new Database(join(this.home, "t3.sqlite"));
    for (const [table, ...values] of rows) db.query(`INSERT INTO ${table} VALUES (${values.map(() => "?").join(",")})`).run(...values);
    db.close();
  }
  /** A T3 thread with the sessions that ran in it, in order. */
  thread(id: string, sessions: string[], o: { project?: string; payload?: object } = {}) {
    this.t3(["orchestration_v2_projection_threads", id, o.project ?? "app", JSON.stringify({ lineage: { parentThreadId: null, relationshipToParent: null }, createdBy: "user", title: "", ...o.payload })],
      ...sessions.map((s, i): [string, ...(string | number)[]] => ["orchestration_v2_projection_provider_threads", `pt-${id}-${s}`, id, i + 1, i + 1, JSON.stringify({ nativeThreadRef: { nativeId: s }, forkedFrom: null })]));
  }
  link(parent: string, child: string) {
    this.thread("p-" + parent, [parent]); this.thread("c-" + child, [child]);
    this.t3(["orchestration_v2_projection_subagents", "p-" + parent, "c-" + child]);
  }

  /** The fake client keeps its input in `seen/`, so a test can look for what must not be there. */
  client(o: { used?: number; usage?: string; account?: object; answer?: unknown; exit?: number; save?: boolean; sleep?: number; pages?: unknown; pagesExit?: number }) {
    const usage = o.usage ?? `Current session: 3% used · resets\nCurrent week (all models): ${o.used ?? 10}% used · resets`;
    this.file("answer.json", JSON.stringify(o.answer ?? { verdicts: [], proposals: [] }));
    this.file("pages-answer.json", JSON.stringify(o.pages ?? { verdicts: [], proposals: [] }));
    const path = this.file("bin/claude", `#!${process.execPath}
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2), home = ${JSON.stringify(this.home)};
appendFileSync(home + "/seen/calls", JSON.stringify({ args, env: Object.keys(process.env) }) + "\\n");
if (args[0] === "auth") console.log(${JSON.stringify(JSON.stringify(o.account ?? { email: "agent@example.test", authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" }))});
else if (args[1] === "/usage") console.log(JSON.stringify({ result: ${JSON.stringify(usage)} }));
else {
  const pages = args[args.indexOf("--system-prompt") + 1].startsWith("You compare pages");
  appendFileSync(home + (pages ? "/seen/pages" : "/seen/input"), readFileSync(0, "utf8"));
  if (pages && ${o.pagesExit ?? 0}) process.exit(${o.pagesExit ?? 0});
  if (${Boolean(o.save)}) { mkdirSync(home + "/claude/projects/x"); writeFileSync(home + "/claude/projects/x/session-7.jsonl", ""); }
  if (${o.sleep ?? 0}) await Bun.sleep(${o.sleep ?? 0});
  if (${o.exit ?? 0}) { console.error("CANARY_STDERR"); process.exit(${o.exit ?? 0}); }
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "session-7", modelUsage: { "model-x": {} }, usage: { input_tokens: 5, output_tokens: 7 }, structured_output: JSON.parse(readFileSync(home + (pages ? "/pages-answer.json" : "/answer.json"), "utf8")) }));
}
`);
    chmodSync(path, 0o755);
  }

  session(m: Made): string {
    const cwd = m.cwd ?? join(this.home, "Projects/app");
    let t = m.start ?? NOW - 5 * HOUR;
    const at = () => new Date(t += 1000).toISOString();
    const out: object[] = [];
    if (m.client === "codex") out.push({ timestamp: at(), type: "session_meta", payload: { id: m.id, cwd, ...(m.parent ? { forked_from_id: m.parent } : {}) } }, { timestamp: at(), type: "turn_context", payload: { cwd } });
    const claude = (type: string, content: unknown, more = {}) => out.push({ type, cwd, sessionId: m.id, timestamp: at(), message: { role: type, content }, ...more });
    const codex = (payload: object) => out.push({ timestamp: at(), type: "response_item", payload });
    for (const s of m.steps) {
      const id = `${m.prefix ?? m.id}-${this.calls++}`;
      if ("wait" in s) t += s.wait;
      else if ("user" in s) m.client === "claude" ? claude("user", s.user) : codex({ type: "message", role: "user", content: [{ type: "input_text", text: s.user }] });
      else if ("text" in s) m.client === "claude" ? claude("assistant", [{ type: "text", text: s.text }]) : codex({ type: "message", role: "assistant", content: [{ type: "output_text", text: s.text }] });
      else if (m.client === "claude") {
        const [name, input] = "run" in s ? ["Bash", { command: s.run }] : "read" in s ? ["Read", { file_path: s.read }] : [s.tool, s.input];
        claude("assistant", [{ type: "tool_use", id, name, input }]);
        claude("user", [{ type: "tool_result", tool_use_id: id, content: "run" in s ? s.out ?? "" : "" }], "run" in s && s.truncated ? { toolUseResult: { persistedOutputPath: "/x" } } : {});
      } else {
        const cmd = "run" in s ? s.run : "read" in s ? `cat ${s.read}` : "";
        const input = "tool" in s ? `await tools.${s.tool}(${JSON.stringify(s.input)})` : `const r = await tools.exec_command({cmd: ${JSON.stringify(cmd)}, workdir: ${JSON.stringify("run" in s ? s.workdir ?? cwd : cwd)}}); text(r.output);`;
        codex({ type: "custom_tool_call", name: "exec", call_id: id, input });
        codex({ type: "custom_tool_call_output", call_id: id, output: [{ type: "input_text", text: "Script completed\nOutput:\n" }, { type: "input_text", text: "run" in s ? s.out ?? "" : "" }] });
      }
    }
    const path = this.file(m.client === "claude" ? `claude/projects/${m.dir ?? "-app"}/${m.id}.jsonl` : `codex/sessions/${m.dir ?? "2030/01/10"}/rollout-2030-01-10T00-00-00-${m.id}.jsonl`,
      out.map((o) => JSON.stringify(o)).join("\n") + "\n");
    utimesSync(path, t / 1000, t / 1000);
    return path;
  }
}
