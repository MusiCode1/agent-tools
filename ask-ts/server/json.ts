// Keep Python's object and array separators in responses and CLI receipts.
export function encodeJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(encodeJson).join(", ") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.entries(value).filter(([, item]) => item !== undefined)
      .map(([key, item]) => JSON.stringify(key) + ": " + encodeJson(item)).join(", ") + "}";
  }
  return JSON.stringify(value) ?? "null";
}
