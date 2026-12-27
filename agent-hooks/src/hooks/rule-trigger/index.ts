import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expandHome, xdgPath } from "../../framework/config.ts";
import { appendJsonl } from "../../framework/log.ts";
import { asString } from "../../framework/protocol.ts";
import type { HookInput, HookOutcome, HookRuntime } from "../../framework/types.ts";

interface TriggerRule {
  id: string;
  on?: string;
  trigger: string;
  paths: string[];
  text: string;
}

interface TriggerRegistry {
  rules?: TriggerRule[];
}

function stateDir(sessionId: string, agentId: string): string {
  const base = process.env.XDG_RUNTIME_DIR && process.env.XDG_RUNTIME_DIR.length > 0
    ? process.env.XDG_RUNTIME_DIR
    : "/tmp";
  const parts: string[] = [sessionId.length > 0 ? sessionId : "nosession"];
  if (agentId.length > 0) parts.push(agentId);
  const sanitized = parts.join(".").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 160);
  return join(base, "agent-rules", sanitized);
}

function buildHaystack(input: HookInput): string {
  const parts: string[] = [input.toolName, input.command];
  const ti = input.payload.tool_input;
  if (ti !== undefined && ti !== null) {
    try {
      parts.push(JSON.stringify(ti));
    } catch {
      parts.push(String(ti));
    }
  }
  return parts.join("\n");
}

function resolveRegistryPath(runtime: HookRuntime): string {
  const fromCfg = runtime.config.hooks?.["rule-trigger"]?.registry;
  if (fromCfg && fromCfg.length > 0) return expandHome(fromCfg);
  const fromEnv = process.env.AGENT_HOOKS_RULE_TRIGGERS;
  if (fromEnv && fromEnv.length > 0) return expandHome(fromEnv);
  return "";
}

function resolveLogPath(runtime: HookRuntime): string {
  const fromCfg = runtime.config.hooks?.["rule-trigger"]?.log;
  if (fromCfg && fromCfg.length > 0) return expandHome(fromCfg);
  return xdgPath("CACHE", "~/.cache", ["rule-trigger-gate.jsonl"]);
}

function loadRules(registryPath: string): TriggerRule[] {
  if (registryPath.length === 0 || !existsSync(registryPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(registryPath, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const rec = parsed as Record<string, unknown>;
    if (!Array.isArray(rec.rules)) return [];
    const out: TriggerRule[] = [];
    for (let i = 0; i < rec.rules.length; i++) {
      const item = rec.rules[i];
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      if (typeof r.id !== "string" || typeof r.trigger !== "string") continue;
      const paths: string[] = [];
      if (Array.isArray(r.paths)) {
        for (let j = 0; j < r.paths.length; j++) {
          if (typeof r.paths[j] === "string") paths.push(r.paths[j] as string);
        }
      }
      const rule: TriggerRule = {
        id: r.id,
        trigger: r.trigger,
        paths,
        text: typeof r.text === "string" ? r.text : "",
      };
      if (typeof r.on === "string") rule.on = r.on;
      out.push(rule);
    }
    return out;
  } catch {
    // fail-open
  }
  return [];
}

function nowSeconds(): number {
  return Date.now() / 1000;
}

export function runRuleTrigger(input: HookInput, runtime: HookRuntime): HookOutcome {
  const registryPath = resolveRegistryPath(runtime);
  const rules = loadRules(registryPath);
  if (rules.length === 0) return { kind: "allow" };

  const logFile = resolveLogPath(runtime);
  const kind = input.event.toLowerCase();
  const sdir = stateDir(input.sessionId, input.agentId);

  if (kind === "posttooluse") {
    const hay = buildHaystack(input);
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i]!;
      const paths = Array.isArray(rule.paths) ? rule.paths : [];
      let matched = false;
      for (let j = 0; j < paths.length; j++) {
        if (hay.indexOf(paths[j]!) >= 0) {
          matched = true;
          break;
        }
      }
      if (matched) {
        try {
          mkdirSync(sdir, { recursive: true });
          const ts = nowSeconds();
          writeFileSync(join(sdir, rule.id), "read " + String(Math.floor(ts)) + "\n", "utf8");
          appendJsonl(logFile, {
            ts,
            vendor: input.vendor,
            event: input.event,
            rule: rule.id,
            action: "mark-read",
          });
        } catch {
          // fail-open
        }
      }
    }
    return { kind: "allow" };
  }

  let targetOn = "";
  let hay = "";
  if (kind === "posttoolusefailure") {
    targetOn = "failure";
    hay = asString(input.payload.error) || asString(input.payload.error_message);
  } else if (kind === "pretooluse") {
    targetOn = "pretool";
    hay = buildHaystack(input);
  } else {
    return { kind: "allow" };
  }

  const firedTexts: string[] = [];
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!;
    const ruleOn = rule.on && rule.on.length > 0 ? rule.on : "pretool";
    if (ruleOn !== targetOn) continue;

    let rx: RegExp;
    try {
      rx = new RegExp(rule.trigger, "i");
    } catch {
      continue;
    }
    if (!rx.test(hay)) continue;

    const marker = join(sdir, rule.id);
    if (existsSync(marker)) {
      let why = "seen";
      try {
        const content = readFileSync(marker, "utf8").trim();
        const first = content.split(/\s+/)[0];
        if (first && first.length > 0) why = first;
      } catch {
        // keep default
      }
      appendJsonl(logFile, {
        ts: nowSeconds(),
        vendor: input.vendor,
        event: input.event,
        rule: rule.id,
        action: "silent",
        why,
      });
      continue;
    }

    try {
      mkdirSync(sdir, { recursive: true });
      const ts = nowSeconds();
      writeFileSync(marker, "injected " + String(Math.floor(ts)) + "\n", "utf8");
      const text = typeof rule.text === "string" ? rule.text.trim() : "";
      if (text.length > 0) firedTexts.push(text);
      appendJsonl(logFile, {
        ts,
        vendor: input.vendor,
        event: input.event,
        rule: rule.id,
        action: "inject",
        model: input.payload.model !== undefined ? input.payload.model : null,
      });
    } catch {
      // fail-open
    }
  }

  if (firedTexts.length === 0) return { kind: "allow" };
  return {
    kind: "context",
    context: firedTexts.join("\n\n"),
    priority: 20,
  };
}
