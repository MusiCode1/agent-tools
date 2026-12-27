/** What the server and the page share. Every time is epoch milliseconds, and the page turns it into local time. */
export type State = "work" | "other" | "ask";
export type Choice = "work" | "exclude" | "";
export type Decisions = Record<string, { choice: Choice; at: string }>;

/** `key` is the conversation, or the part of it that waits for the user's answer. `text` is null when it must not reach the page. */
export type PageMessage = { at: number; key: string; state: State; label: number; machine: number; source: number; text: string | null; id: string };
export type SheetRow = { start: number; end: number; row: number; note: string };
export type Question = { key: string; title: string; label: string; reason: string; count: number; from: number; to: number };
export type Goal = { hours: number; label: string };

export type PageData = {
  generated: number; timeZone: string; dayStartHour: number; month: string; from: number; to: number;
  gapMinutes: number; minRowMinutes: number; rate: number; currency: string; goals: Goal[];
  labels: string[]; machines: string[]; sources: string[]; messages: PageMessage[];
  rows: SheetRow[]; /** Rows of the sheet without a usable end. */ openRows: number[]; coverage: { from: number; to: number }[]; reportedUntil: number | null;
  questions: Question[]; notes: string[];
};
