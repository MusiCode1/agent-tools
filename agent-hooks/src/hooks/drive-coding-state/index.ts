import { existsSync } from "node:fs";
import { expandHome } from "../../framework/config.ts";
import { asRecord, asString } from "../../framework/protocol.ts";
import { runCommand } from "../../framework/subprocess.ts";
import type { HookInput, HookOutcome, HookRuntime } from "../../framework/types.ts";

function isBashLikeTool(toolName: string): boolean {
  return toolName === "Bash" || toolName === "Shell";
}

function mightTargetDriveCodingRpc(command: string): boolean {
  // Conservative filter matching agent_state_gate.py:target_from_bash
  return command.indexOf("session/prompt") >= 0 || command.indexOf('"prompt"') >= 0;
}

export function runDriveCodingState(input: HookInput, runtime: HookRuntime): HookOutcome {
  const isDcTool =
    input.toolName.indexOf("drive-coding") >= 0 ||
    asString(input.payload.mcp_server_name) === "drive-coding";

  // Fast-path: 99.99% of Bash/Shell commands do not prompt a drive-coding child over RPC.
  if (!isDcTool && isBashLikeTool(input.toolName)) {
    if (!mightTargetDriveCodingRpc(input.command)) {
      return { kind: "allow", detail: "dc:fast" };
    }
  } else if (!isDcTool) {
    return { kind: "allow", detail: "dc:skip" };
  }

  const cfg = runtime.config.hooks?.["drive-coding-state"];
  const script = cfg?.script ? expandHome(cfg.script) : "";
  if (script.length === 0 || !existsSync(script)) {
    return { kind: "allow" };
  }

  const pythonBin = cfg?.python && cfg.python.length > 0 ? cfg.python : "python3";
  const timeoutMs = cfg?.timeoutMs !== undefined && cfg.timeoutMs > 0 ? cfg.timeoutMs : 4500;
  const res = runCommand(pythonBin, [script], input.rawStdin, timeoutMs, false);
  if (res.error || res.timedOut || res.stdout.trim().length === 0) {
    return { kind: "allow", fallback: true, detail: res.timedOut ? "dc:timeout" : "dc:py-err" };
  }

  try {
    const parsed = asRecord(JSON.parse(res.stdout.trim()) as unknown);
    if (parsed === null) return { kind: "allow", fallback: true, detail: "dc:py" };

    if (asString(parsed.permission) === "deny") {
      return {
        kind: "deny",
        denyReason: asString(parsed.agent_message) || asString(parsed.user_message),
        fallback: true,
        detail: "dc:py-deny",
      };
    }

    const hso = asRecord(parsed.hookSpecificOutput);
    if (hso !== null) {
      if (asString(hso.permissionDecision) === "deny") {
        return {
          kind: "deny",
          denyReason: asString(hso.permissionDecisionReason),
          fallback: true,
          detail: "dc:py-deny",
        };
      }
      const ctx = asString(hso.additionalContext);
      if (ctx.length > 0) {
        return { kind: "context", context: ctx, priority: 30, fallback: true, detail: "dc:py-warn" };
      }
    }

    const cursorCtx = asString(parsed.additional_context);
    if (cursorCtx.length > 0) {
      return { kind: "context", context: cursorCtx, priority: 30, fallback: true, detail: "dc:py-warn" };
    }
  } catch {
    // fail-open
  }
  return { kind: "allow", fallback: true, detail: "dc:py" };
}
