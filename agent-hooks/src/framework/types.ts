export type Vendor = "claude" | "cursor";

export type EventRoute =
  | "pre-bash"
  | "post-tool"
  | "post-failure"
  | "temp-rules";

export type HookId =
  | "kill-by-name"
  | "rule-trigger"
  | "drive-coding-state"
  | "temp-rules";

export type JsonRecord = Record<string, unknown>;

export interface HookInput {
  rawStdin: string;
  payload: JsonRecord;
  vendor: Vendor;
  event: string;
  sessionId: string;
  agentId: string;
  cwd: string;
  toolName: string;
  command: string;
}

export interface HookOutcome {
  kind: "allow" | "context" | "block" | "deny";
  context?: string;
  stderr?: string;
  denyReason?: string;
  priority?: number;
  fallback?: boolean;
  detail?: string;
}

export interface RuleTriggerHookConfig {
  registry?: string;
  log?: string;
}

export interface PythonFallbackConfig {
  python?: string;
  script?: string;
  config?: string;
  timeoutMs?: number;
}

export interface HooksConfigSection {
  "rule-trigger"?: RuleTriggerHookConfig;
  "drive-coding-state"?: PythonFallbackConfig;
  "temp-rules"?: PythonFallbackConfig;
}

export interface VendorRouteMap {
  "pre-bash"?: string[];
  "post-tool"?: string[];
  "post-failure"?: string[];
  "temp-rules"?: string[];
}

export interface EnabledConfig {
  claude?: VendorRouteMap;
  codex?: VendorRouteMap;
  cursor?: VendorRouteMap;
}

export interface AgentHooksConfig {
  enabled?: EnabledConfig;
  maxContextChars?: number;
  metricsLog?: string;
  hooks?: HooksConfigSection;
}

export interface HookRuntime {
  config: AgentHooksConfig;
  configPath: string;
  route: string;
}
