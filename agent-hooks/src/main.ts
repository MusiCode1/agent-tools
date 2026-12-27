import { loadAgentHooksConfig } from "./framework/config.ts";
import {
  formatContextJson,
  formatDenyJson,
  mergeContexts,
  parseHookInput,
  readStdinUtf8,
  writeAll,
} from "./framework/protocol.ts";
import type { HookOutcome, HookRuntime, VendorRouteMap } from "./framework/types.ts";
import { ALL_HOOK_IDS, ALL_ROUTES, resolveRouteHooks, runHookById } from "./registry.ts";

const DEFAULT_MAX_CONTEXT_CHARS = 9500;

interface CliArgs {
  mode: "route" | "hook" | "list" | "help";
  target: string;
  vendorOverride: string;
}

function parseArgs(argv: string[]): CliArgs {
  let mode: "route" | "hook" | "list" | "help" = "help";
  let target = "";
  let vendorOverride = "";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      return { mode: "help", target: "", vendorOverride: "" };
    }
    if (arg === "--list") {
      return { mode: "list", target: "", vendorOverride: "" };
    }
    if (arg === "--hook" && i + 1 < argv.length) {
      mode = "hook";
      target = argv[i + 1]!;
      i++;
      continue;
    }
    if (arg === "--vendor" && i + 1 < argv.length) {
      vendorOverride = argv[i + 1]!;
      i++;
      continue;
    }
    if (!arg.startsWith("-") && target.length === 0) {
      mode = "route";
      target = arg;
    }
  }
  return { mode, target, vendorOverride };
}

function selectVendorMap(runtime: HookRuntime, vendorKey: string): VendorRouteMap | undefined {
  const enabled = runtime.config.enabled;
  if (!enabled) return undefined;
  if (vendorKey === "codex") return enabled.codex;
  if (vendorKey === "cursor") return enabled.cursor;
  return enabled.claude;
}

function emitOutcome(
  outcomes: HookOutcome[],
  vendor: "claude" | "cursor",
  event: string,
  maxContextChars: number,
): number {
  for (let i = 0; i < outcomes.length; i++) {
    const o = outcomes[i]!;
    if (o.kind === "block") {
      writeAll(2, o.stderr || "Blocked by hook.\n");
      return 2;
    }
  }
  for (let i = 0; i < outcomes.length; i++) {
    const o = outcomes[i]!;
    if (o.kind === "deny") {
      writeAll(1, formatDenyJson(vendor, event, o.denyReason || "Denied by hook."));
      return 0;
    }
  }
  const merged = mergeContexts(outcomes, maxContextChars);
  if (merged.length > 0) {
    writeAll(1, formatContextJson(vendor, event, merged));
    return 0;
  }
  writeAll(1, "{}");
  return 0;
}

function main(): number {
  const cli = parseArgs(process.argv.slice(2));

  if (cli.mode === "help") {
    writeAll(
      1,
      "Usage:\n" +
        "  agent-hooks <route> [--vendor claude|codex|cursor]\n" +
        "  agent-hooks --hook <name> [--vendor claude|codex|cursor]\n" +
        "  agent-hooks --list\n",
    );
    return 0;
  }

  if (cli.mode === "list") {
    writeAll(
      1,
      "Routes: " + ALL_ROUTES.join(", ") + "\n" + "Hooks: " + ALL_HOOK_IDS.join(", ") + "\n",
    );
    return 0;
  }

  const rawStdin = readStdinUtf8();
  const input = parseHookInput(rawStdin);

  // Fast path for isolated blocking gate: zero config file I/O needed.
  if (cli.mode === "hook" && cli.target === "kill-by-name") {
    const runtime: HookRuntime = { config: {}, configPath: "", route: "hook:kill-by-name" };
    const outcome = runHookById("kill-by-name", input, runtime);
    return emitOutcome([outcome], input.vendor, input.event, DEFAULT_MAX_CONTEXT_CHARS);
  }

  const loaded = loadAgentHooksConfig();
  const runtime: HookRuntime = {
    config: loaded.config,
    configPath: loaded.configPath,
    route: cli.mode === "hook" ? "hook:" + cli.target : cli.target,
  };
  const maxChars =
    loaded.config.maxContextChars !== undefined && loaded.config.maxContextChars > 0
      ? loaded.config.maxContextChars
      : DEFAULT_MAX_CONTEXT_CHARS;

  let hookIds: string[] = [];
  if (cli.mode === "hook") {
    hookIds = [cli.target];
  } else {
    const vendorKey =
      cli.vendorOverride.length > 0
        ? cli.vendorOverride
        : input.vendor === "cursor"
          ? "cursor"
          : "claude";
    hookIds = resolveRouteHooks(selectVendorMap(runtime, vendorKey), cli.target);
  }

  const outcomes: HookOutcome[] = [];
  for (let i = 0; i < hookIds.length; i++) {
    const id = hookIds[i]!;
    let outcome: HookOutcome = { kind: "allow" };
    try {
      outcome = runHookById(id, input, runtime);
    } catch {
      outcome = { kind: "allow" };
    }
    outcomes.push(outcome);
    // Stop early on blocking/deny so downstream hooks do not mutate delivery state.
    if (outcome.kind === "block" || outcome.kind === "deny") {
      break;
    }
  }

  return emitOutcome(outcomes, input.vendor, input.event, maxChars);
}

try {
  process.exitCode = main();
} catch {
  // Always fail-open on unexpected framework error.
  writeAll(1, "{}");
  process.exitCode = 0;
}
