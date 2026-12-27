import { runDriveCodingState } from "./hooks/drive-coding-state/index.ts";
import { runKillByName } from "./hooks/kill-by-name/index.ts";
import { runRuleTrigger } from "./hooks/rule-trigger/index.ts";
import { runTempRules } from "./hooks/temp-rules/index.ts";
import type { EventRoute, HookId, HookInput, HookOutcome, HookRuntime, VendorRouteMap } from "./framework/types.ts";

export type HookHandler = (input: HookInput, runtime: HookRuntime) => HookOutcome;

export const ALL_HOOK_IDS: HookId[] = [
  "kill-by-name",
  "rule-trigger",
  "drive-coding-state",
  "temp-rules",
];

export const ALL_ROUTES: EventRoute[] = [
  "pre-bash",
  "post-tool",
  "post-failure",
  "temp-rules",
];

export function runHookById(id: string, input: HookInput, runtime: HookRuntime): HookOutcome {
  if (id === "kill-by-name") return runKillByName(input, runtime);
  if (id === "rule-trigger") return runRuleTrigger(input, runtime);
  if (id === "drive-coding-state") return runDriveCodingState(input, runtime);
  if (id === "temp-rules") return runTempRules(input, runtime);
  return { kind: "allow" };
}

export function resolveRouteHooks(
  routeMap: VendorRouteMap | undefined,
  route: string,
): string[] {
  if (!routeMap) return [];
  if (route === "pre-bash") return Array.isArray(routeMap["pre-bash"]) ? routeMap["pre-bash"] : [];
  if (route === "post-tool") return Array.isArray(routeMap["post-tool"]) ? routeMap["post-tool"] : [];
  if (route === "post-failure") return Array.isArray(routeMap["post-failure"]) ? routeMap["post-failure"] : [];
  if (route === "temp-rules") return Array.isArray(routeMap["temp-rules"]) ? routeMap["temp-rules"] : [];
  return [];
}
