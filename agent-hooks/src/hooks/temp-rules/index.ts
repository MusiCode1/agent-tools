import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { expandHome, fileStamp, xdgPath } from "../../framework/config.ts";
import { asRecord, asString } from "../../framework/protocol.ts";
import { runCommand } from "../../framework/subprocess.ts";
import type { HookInput, HookOutcome, HookRuntime } from "../../framework/types.ts";

interface TempRulesStore {
  branch?: string;
  dir?: string;
}

interface TempRulesEnv {
  hostname?: string;
  store?: string;
  clone?: string;
  tool?: string;
}

interface TempRulesConfig {
  stores?: Record<string, TempRulesStore>;
  environments?: Record<string, TempRulesEnv>;
}

interface EmptyCacheEntry {
  key?: string;
  empty?: boolean;
}

const HEX_40_RX = /^[0-9a-f]{40}$/i;

function mapCursorEvent(event: string): string {
  if (event === "sessionStart") return "SessionStart";
  if (event === "beforeSubmitPrompt") return "UserPromptSubmit";
  if (event === "preToolUse") return "PreToolUse";
  if (event === "postToolUse") return "PostToolUse";
  return "";
}

function conversationFilePath(sessionId: string, agentId: string): string {
  const parts: string[] = [];
  if (sessionId.length > 0) {
    parts.push(sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80));
  }
  if (agentId.length > 0) {
    parts.push(agentId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80));
  }
  return xdgPath("STATE", "~/.local/state", ["temp-rules", "conversations", parts.join(".") + ".json"]);
}

function emptyCachePath(): string {
  return xdgPath("CACHE", "~/.cache", ["agent-hooks-temp-rules-empty.json"]);
}

function readLooseRefOid(cloneDir: string, refName: string): string {
  const gitDir = join(cloneDir, ".git");
  try {
    if (!statSync(gitDir).isDirectory()) return "";
  } catch {
    return "";
  }
  const refPath = join(gitDir, refName);
  try {
    const text = readFileSync(refPath, "utf8").trim();
    if (HEX_40_RX.test(text)) return text.toLowerCase();
  } catch {
    return "";
  }
  return "";
}

function readEmptyCacheKey(): string {
  const cacheFile = emptyCachePath();
  if (!existsSync(cacheFile)) return "";
  try {
    const parsed = asRecord(JSON.parse(readFileSync(cacheFile, "utf8")) as unknown);
    if (parsed !== null && parsed.empty === true && typeof parsed.key === "string") {
      return parsed.key;
    }
  } catch {
    // ignore corrupt cache
  }
  return "";
}

function writeEmptyCacheAtomic(key: string): void {
  const cacheFile = emptyCachePath();
  try {
    mkdirSync(dirname(cacheFile), { recursive: true });
    const tmp = cacheFile + ".tmp." + String(process.pid);
    writeFileSync(tmp, JSON.stringify({ key, empty: true }), "utf8");
    renameSync(tmp, cacheFile);
  } catch {
    // non-fatal
  }
}

function checkDirectivesDirEmpty(cloneDir: string, oid: string, dirPath: string): "empty" | "nonempty" | "error" {
  const cleanDir = dirPath.replace(/\/+$/, "") + "/";
  const res = runCommand("git", ["-C", cloneDir, "ls-tree", "-z", oid, "--", cleanDir], undefined, 2500, true);
  if (res.error || res.timedOut || res.status !== 0) {
    return "error";
  }
  const entries = res.stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length === 0) continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const relPath = entry.slice(tab + 1);
    const slash = relPath.lastIndexOf("/");
    const name = slash >= 0 ? relPath.slice(slash + 1) : relPath;
    if (name.endsWith(".md") && name !== "README.md") {
      return "nonempty";
    }
  }
  return "empty";
}

function delegateToPython(input: HookInput, runtime: HookRuntime, fallbackToolDir: string): HookOutcome {
  const cfg = runtime.config.hooks?.["temp-rules"];
  let script = cfg?.script ? expandHome(cfg.script) : "";
  if (script.length === 0 && fallbackToolDir.length > 0) {
    script = join(expandHome(fallbackToolDir), "gate.py");
  }
  if (script.length === 0 || !existsSync(script)) {
    return { kind: "allow" };
  }
  const pythonBin = cfg?.python && cfg.python.length > 0 ? cfg.python : "python3";
  const timeoutMs = cfg?.timeoutMs !== undefined && cfg.timeoutMs > 0 ? cfg.timeoutMs : 12000;
  const res = runCommand(pythonBin, [script], input.rawStdin, timeoutMs, false);
  if (res.error || res.timedOut || res.stdout.trim().length === 0) {
    return { kind: "allow", fallback: true, detail: res.timedOut ? "tr:timeout" : "tr:py-err" };
  }
  try {
    const parsed = asRecord(JSON.parse(res.stdout.trim()) as unknown);
    if (parsed === null) return { kind: "allow", fallback: true, detail: "tr:py" };
    const hso = asRecord(parsed.hookSpecificOutput);
    if (hso !== null) {
      const ctx = asString(hso.additionalContext);
      if (ctx.length > 0) {
        return { kind: "context", context: ctx, priority: 10, fallback: true, detail: "tr:py-ctx" };
      }
    }
    const cursorCtx = asString(parsed.additional_context);
    if (cursorCtx.length > 0) {
      return { kind: "context", context: cursorCtx, priority: 10, fallback: true, detail: "tr:py-ctx" };
    }
  } catch {
    // fail-open
  }
  return { kind: "allow", fallback: true, detail: "tr:py" };
}

export function runTempRules(input: HookInput, runtime: HookRuntime): HookOutcome {
  const effectiveEvent = input.vendor === "cursor" ? mapCursorEvent(input.event) : input.event;
  if (effectiveEvent.length === 0 || input.sessionId.length === 0) {
    return { kind: "allow" };
  }

  const cfgPathRaw = runtime.config.hooks?.["temp-rules"]?.config;
  const cfgPath = cfgPathRaw && cfgPathRaw.length > 0
    ? expandHome(cfgPathRaw)
    : xdgPath("CONFIG", "~/.config", ["temp-rules", "config.json"]);

  let trConfigObj: Record<string, unknown> | null = null;
  try {
    trConfigObj = asRecord(JSON.parse(readFileSync(cfgPath, "utf8")) as unknown);
  } catch {
    return delegateToPython(input, runtime, "");
  }
  if (trConfigObj === null) {
    return delegateToPython(input, runtime, "");
  }

  const host = hostname();
  let machineName = "";
  let envStore = "";
  let envClone = "";
  let toolDir = "";
  const envsObj = asRecord(trConfigObj.environments);
  if (envsObj !== null) {
    const names = Object.keys(envsObj);
    for (let i = 0; i < names.length; i++) {
      const name = names[i]!;
      const item = asRecord(envsObj[name]);
      if (item !== null && asString(item.hostname) === host) {
        machineName = name;
        envStore = asString(item.store);
        envClone = asString(item.clone);
        toolDir = asString(item.tool);
        break;
      }
    }
  }
  if (envStore.length === 0 || envClone.length === 0) {
    return delegateToPython(input, runtime, "");
  }

  // If a conversation state file already exists, always delegate to Python
  // so cancellations, expiries, and repeated notices are handled accurately.
  const convPath = conversationFilePath(input.sessionId, input.agentId);
  if (existsSync(convPath)) {
    return delegateToPython(input, runtime, toolDir);
  }

  const storesObj = asRecord(trConfigObj.stores);
  const storeObj = storesObj !== null ? asRecord(storesObj[envStore]) : null;
  const storeBranch = storeObj !== null ? asString(storeObj.branch) : "";
  const storeDir = storeObj !== null ? asString(storeObj.dir) : "";
  if (storeBranch.length === 0 || storeDir.length === 0) {
    return delegateToPython(input, runtime, toolDir);
  }

  const cloneDir = expandHome(envClone);
  const refName = "refs/remotes/origin/" + storeBranch;
  const oid = readLooseRefOid(cloneDir, refName);
  if (oid.length === 0) {
    // packed-refs, worktree .git file, symref, or unreadable: let Python handle it
    return delegateToPython(input, runtime, toolDir);
  }

  const cacheKey =
    fileStamp(cfgPath) +
    "|" +
    machineName +
    "|" +
    cloneDir +
    "|" +
    refName +
    "|" +
    storeDir +
    "|" +
    oid;

  if (readEmptyCacheKey() === cacheKey) {
    return { kind: "allow", detail: "tr:cache" };
  }

  const dirState = checkDirectivesDirEmpty(cloneDir, oid, storeDir);
  if (dirState === "empty") {
    // Re-verify ref OID before publishing cache to avoid race with repo-sync.
    const oidAfter = readLooseRefOid(cloneDir, refName);
    if (oidAfter === oid) {
      writeEmptyCacheAtomic(cacheKey);
    }
    return { kind: "allow", detail: "tr:git-empty" };
  }

  return delegateToPython(input, runtime, toolDir);
}
