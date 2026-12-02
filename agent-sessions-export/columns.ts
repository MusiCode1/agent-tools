export const SESSION_COLUMNS = [
  "session_id", "machine", "cli", "project", "cwd", "title", "started_at", "ended_at",
  "model", "model_provider", "parent_session_id", "usage", "meta",
];
export const MESSAGE_COLUMNS = [
  "id", "content_hash", "session_id", "seq", "role", "model", "ts", "parent_id",
  "text", "extra", "heavy", "updated_at",
];

const INTEGER_COLUMNS = new Set(["started_at", "ended_at", "seq", "ts", "updated_at"]);
export const isTextColumn = (column: string) => !INTEGER_COLUMNS.has(column) && column !== "heavy";
export const sqlParameter = (column: string) => isTextColumn(column) ? "CAST(? AS TEXT)" : "?";
export const sqlBytes = (columns: string[]) => columns.map(column =>
  isTextColumn(column) ? `CAST(${column} AS BLOB) AS ${column}` : column).join(",");
