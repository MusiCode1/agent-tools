// Some exporters put the first user request after a large instruction block.
export const REQUEST_PREFIXES = ["# AGENTS.md instructions", "<t3_code_instructions>", "<user_info>",
  "<environment_context>", "<INSTRUCTIONS>"];
export const INJECTED = ["<model_switch>", "<skills_instructions>", "<recommended_plugins>", "<permissions", "<collaboration_mode>",
  "<local-command-", "<command-name>", "[tool_result", "[Tool:", "[reasoning:", "[thinking:", "Base directory for this skill",
  "The following is the Codex agent", "<turn_aborted>", "[Previous conversation summary]",
  "This session is being continued", "Context handoff"];
const WRAPPERS = ["system-reminder", "system_reminder", "environment_context", "t3_code_instructions",
  "user_info", "timestamp", "agent_skills", "rules", "git_status", "open_and_recently_viewed_files", "INSTRUCTIONS"];
export const MIXED = [...new Set([...REQUEST_PREFIXES, ...WRAPPERS.map(tag => `<${tag}>`)])];
const WRAPPED = new RegExp(`<(${WRAPPERS.join("|")})\\b[^>]*>.*?(?:</\\1>|$)`, "gs");
const REQUEST = /<(user_query|user_request)>(.*?)(?:<\/\1>|$)/s;

// An excerpt from the tail of an instruction block cannot be treated as plain text.
export function conversationText(text: string, requireRequest = false): string {
  const request = REQUEST.exec(text);
  if (!request && requireRequest) return "";
  return (request?.[2] ?? text).replace(WRAPPED, "").trim();
}
