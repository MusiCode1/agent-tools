import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AgentHooksConfig,
  EnabledConfig,
  HooksConfigSection,
  PythonFallbackConfig,
  RuleTriggerHookConfig,
  VendorRouteMap,
} from "./types.ts";

export function expandHome(inputPath: string): string {
  const home = process.env.HOME || homedir();
  if (inputPath === "~") return home;
  if (inputPath.startsWith("~/")) return join(home, inputPath.slice(2));
  return inputPath;
}

export function xdgPath(kind: "CONFIG" | "STATE" | "CACHE", fallbackRel: string, parts: string[]): string {
  const envName = "XDG_" + kind + "_HOME";
  const envVal = process.env[envName];
  const root = envVal && envVal.length > 0 ? expandHome(envVal) : expandHome(fallbackRel);
  let out = root;
  for (let i = 0; i < parts.length; i++) {
    out = join(out, parts[i]!);
  }
  return out;
}

export function defaultConfigPath(): string {
  const override = process.env.AGENT_HOOKS_CONFIG;
  if (override && override.length > 0) return expandHome(override);
  return xdgPath("CONFIG", "~/.config", ["agent-hooks", "config.json"]);
}

function asObj(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asStrArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item === "string") out.push(item);
  }
  return out;
}

function parseVendorRouteMap(value: unknown): VendorRouteMap | undefined {
  const obj = asObj(value);
  if (obj === null) return undefined;
  const map: VendorRouteMap = {};
  const pb = asStrArray(obj["pre-bash"]);
  if (pb !== undefined) map["pre-bash"] = pb;
  const pt = asStrArray(obj["post-tool"]);
  if (pt !== undefined) map["post-tool"] = pt;
  const pf = asStrArray(obj["post-failure"]);
  if (pf !== undefined) map["post-failure"] = pf;
  const tr = asStrArray(obj["temp-rules"]);
  if (tr !== undefined) map["temp-rules"] = tr;
  return map;
}

function parsePythonFallback(value: unknown): PythonFallbackConfig | undefined {
  const obj = asObj(value);
  if (obj === null) return undefined;
  const cfg: PythonFallbackConfig = {};
  if (typeof obj.python === "string") cfg.python = obj.python;
  if (typeof obj.script === "string") cfg.script = obj.script;
  if (typeof obj.config === "string") cfg.config = obj.config;
  if (typeof obj.timeoutMs === "number") cfg.timeoutMs = obj.timeoutMs;
  return cfg;
}

function parseRuleTriggerCfg(value: unknown): RuleTriggerHookConfig | undefined {
  const obj = asObj(value);
  if (obj === null) return undefined;
  const cfg: RuleTriggerHookConfig = {};
  if (typeof obj.registry === "string") cfg.registry = obj.registry;
  if (typeof obj.log === "string") cfg.log = obj.log;
  return cfg;
}

function parseConfig(raw: unknown): AgentHooksConfig {
  const obj = asObj(raw);
  if (obj === null) return {};
  const out: AgentHooksConfig = {};
  if (typeof obj.maxContextChars === "number") {
    out.maxContextChars = obj.maxContextChars;
  }
  if (typeof obj.metricsLog === "string") {
    out.metricsLog = obj.metricsLog;
  }
  const enabledObj = asObj(obj.enabled);
  if (enabledObj !== null) {
    const enabled: EnabledConfig = {};
    const c = parseVendorRouteMap(enabledObj.claude);
    if (c !== undefined) enabled.claude = c;
    const x = parseVendorRouteMap(enabledObj.codex);
    if (x !== undefined) enabled.codex = x;
    const u = parseVendorRouteMap(enabledObj.cursor);
    if (u !== undefined) enabled.cursor = u;
    out.enabled = enabled;
  }
  const hooksObj = asObj(obj.hooks);
  if (hooksObj !== null) {
    const hooks: HooksConfigSection = {};
    const rt = parseRuleTriggerCfg(hooksObj["rule-trigger"]);
    if (rt !== undefined) hooks["rule-trigger"] = rt;
    const dc = parsePythonFallback(hooksObj["drive-coding-state"]);
    if (dc !== undefined) hooks["drive-coding-state"] = dc;
    const tr = parsePythonFallback(hooksObj["temp-rules"]);
    if (tr !== undefined) hooks["temp-rules"] = tr;
    out.hooks = hooks;
  }
  return out;
}

export function loadAgentHooksConfig(): { config: AgentHooksConfig; configPath: string } {
  const configPath = defaultConfigPath();
  if (!existsSync(configPath)) {
    return { config: {}, configPath };
  }
  try {
    const raw = readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return { config: parseConfig(parsed), configPath };
  } catch {
    return { config: {}, configPath };
  }
}

export function fileStamp(path: string): string {
  try {
    const st = statSync(path);
    return String(Math.trunc(st.mtimeMs)) + ":" + String(st.size);
  } catch {
    return "missing";
  }
}
