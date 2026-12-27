const OMITTED_ROLES = new Set(["control", "tool", "developer", "system", "synthetic"]);
const OMITTED_PREFIXES = ["[Tool:", "[tool_result:", "[thinking:", "[redacted_thinking:", "[reasoning:", "[image"];
// Legacy image markers can occur on their own or before actual dialogue.
const IMAGE_MARKERS = /^(?:\[Image:[^\]\r\n]*\]\s*)+$/;

export const keepSession = (title: unknown) => title !== "Guardian review";

export function keepMessage(role: unknown, text: string): boolean {
  return text.length > 0 && !OMITTED_ROLES.has(String(role))
    && !OMITTED_PREFIXES.some(prefix => text.startsWith(prefix)) && !IMAGE_MARKERS.test(text);
}
