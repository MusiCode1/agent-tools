import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../main";
import type { CliRunner } from "../search";

const endpoint = process.env.FIXTURE_JWKS;
const root = process.env.FIXTURE_ROOT!;
const runner: CliRunner = async (args, sources, signal) => {
  const success = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value) + "\n", stderr: "" });
  if (args[0] === "timeout") {
    await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }
  if (args[0] === "msg") {
    return success({ conversation: { name: "Example" }, messages: [{ ref: args[1], text: "hi" }] });
  }
  const term = args.at(-1) ?? "";
  if (term === "broken") return { code: 2, stdout: "", stderr: "" };
  if (args.includes("--status")) {
    const source = args.includes("--sessions") ? "sessions" : "knowledge";
    if (sources && !sources.includes(source)) return { code: 2, stdout: "", stderr: "source closed\n" };
    const status = JSON.parse(readFileSync(join(root, source + ".json"), "utf8"));
    return { ...success({ results: [status] }), code: status.error ? 1 : 0 };
  }
  const file = join(root, "results.json");
  if (existsSync(file)) {
    const result = JSON.parse(readFileSync(file, "utf8"));
    const from = args.indexOf("--src");
    if (from >= 0 && args[from + 1] === "knowledge") {
      result.results = result.results.filter((part: { source: string }) => part.source === "knowledge");
    }
    return success(result);
  }
  if (args.includes("--comms")) return success({ results: [{ hits: [] }] });
  return success({ results: [{ source: args.includes("--diary") ? "diary" : "knowledge", hits: [
    { path: join(root, "docs", "note.md"), title: "Doc", snippets: [{ text: term }] },
    { path: join(root, "outside.md"), title: "outside", snippets: [] },
  ] }] });
};

run({
  cliSeconds: 1,
  fetchKeys: (_url, init) => fetch(endpoint!, init),
  ...(process.env.FIXTURE_SEARCH === "1" ? { runner } : {}),
});
