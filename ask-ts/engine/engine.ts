import { knowledgeUpdateStatus } from "./knowledge-status";
import { timestamp } from "./status";
import type { Source } from "../server/config";
import { CliExit, parseArgs, type CliReply, type Command, type SearchArgs } from "./args";
import { CommsConfigError, commsLags, commsSyncHint, searchComms, showChats, showContacts, showMsg, showRecent, syncComms, syncText } from "./comms";
import { failure, renderWithBudget, type SourceResult, type WarningDetail } from "./render";

type SearchSource = (args: SearchArgs, context: number, signal?: AbortSignal) => Promise<SourceResult>;
export interface Backends {
  sessions?: SearchSource;
  session?: (id: string, json: boolean, tools: boolean, signal?: AbortSignal) => Promise<string>;
  knowledge?: SearchSource;
  diary?: SearchSource;
  delayedSessions?: () => string[];
  diaryLag?: () => number | null;
  indexWarningSeconds?: () => number;
}

const statusFields = ["source", "error", "error_code", "last_sync", "latest_message_ms", "metadata", "index_cycle",
  "last_index_success", "text_status", "missing_metadata_fields", "repositories", "index_refresh", "index_update",
  "machines", "search_checked_at", "monitor"];

export class Engine {
  constructor(private readonly backends: Backends = {}) {}

  async cli(argv: string[], sources: readonly Source[] | null, signal?: AbortSignal): Promise<CliReply> {
    try {
      return await this.execute(parseArgs(argv, sources), signal);
    } catch (error) {
      if (error instanceof CliExit) return error.reply;
      if (error instanceof CommsConfigError) return { code: 2, stdout: "", stderr: "ask: " + error.message + "\n" };
      throw error;
    }
  }

  private async runSource(source: Source, args: SearchArgs, context: number, signal?: AbortSignal): Promise<SourceResult> {
    signal?.throwIfAborted();
    let result: SourceResult;
    try {
      if (source === "comms") {
        result = searchComms(args.status ? { ...args, term: "askstatusprobe" } : args, context);
      } else {
        const backend = this.backends[source];
        result = backend ? await backend(args, context, signal) : failure(source, "DATABASE_UNAVAILABLE", "מסד הסשנים אינו זמין");
      }
    } catch (error) {
      if (error instanceof CliExit || signal?.aborted) throw error;
      result = failure(source, "QUERY_FAILED", "הבדיקה נכשלה במקור הנתונים");
    }
    signal?.throwIfAborted();
    if (args.status) {
      const serviceIndexSuccess = result.service_index_success;
      result = Object.fromEntries(Object.entries(result).filter(([key]) => statusFields.includes(key))) as SourceResult;
      const monitor = result.monitor;
      delete result.monitor;
      result.backend = source === "knowledge" || source === "diary" ? "recoll"
        : source === "sessions" && !(process.env.SESSIONS_DB_URL ?? "file:").startsWith("file:") ? "libsql" : "sqlite";
      const denied = result.error_code === "PERMISSION_DENIED";
      if (source === "knowledge" || source === "diary") {
        if (!denied) {
          result.monitor = monitor ?? null;
          if (result.index_cycle == null) result.last_index_success = serviceIndexSuccess ?? null;
        }
        result.text_status ??= result.error ? "error" : "ok";
        if (source === "knowledge" && !denied) knowledgeUpdateStatus(result, Date.now());
      }
      result.search_checked_at ??= timestamp();
      result.search_status = denied ? "denied" : result.error ? "error" : "ok";
    }
    result.status = result.error ? "error" : "ok";
    return result;
  }

  async execute(command: Command, signal?: AbortSignal): Promise<CliReply> {
    signal?.throwIfAborted();
    if (command.command === "msg") return { code: 0, stdout: showMsg(command.ref, command.around, command.json), stderr: "" };
    if (command.command === "chats") return { code: 0, stdout: showChats(command), stderr: "" };
    if (command.command === "contacts") return { code: 0, stdout: await showContacts(command, signal), stderr: "" };
    if (command.command === "session") {
      const session = this.backends.session;
      if (!session) throw new Error("session reader unavailable");
      return { code: 0, stdout: await session(command.id, command.json, command.tools, signal), stderr: "" };
    }
    // הסנכרון לפני הקריאה, כדי שהתוצאות והאזהרות כבר יכללו את מה שהגיע ממנו.
    const sync = command.sync ? await syncComms(command, signal) : undefined;
    if (command.reading_comms) return { code: 0, stdout: await showRecent(command, signal, sync), stderr: "" };

    const { used, excluded, ignored } = command;
    const context = Math.min(120, Math.max(1, command.context));
    const results = await Promise.all(used.map((source) => this.runSource(source, command, context, signal)));
    signal?.throwIfAborted();
    const healthy = results.filter((result) => result.status === "ok").map((result) => result.source);
    const incomplete = results.some((result) => result.language?.status === "partial");
    const status = used.length === healthy.length && !incomplete ? "ok" : healthy.length ? "partial" : "error";
    const warnings: string[] = [];
    const details: WarningDetail[] = [];
    const warn = (source: Source, code: string, message: string, extra?: Pick<WarningDetail, "machines" | "filters">) => {
      warnings.push(`${source}: ${message}`);
      details.push({ source, code, message, ...extra });
    };
    for (const result of results) {
      if (result.error) warn(result.source, result.error_code!, result.error);
    }
    for (const source of excluded) warn(source, "QUERY_NOT_APPLIED", "תחביר שדות Recoll חל רק במקורות Recoll");
    for (const result of results) {
      const { source } = result;
      const filters = ignored[source];
      if (filters?.length) {
        result.unfiltered = filters;
        warn(source, "FILTER_NOT_APPLIED", "מסננים שלא חלו במקור זה " + filters.join(", "), { filters });
      }
      if (result.metadata === "error" && !result.error) {
        warn(source, "METADATA_UNAVAILABLE", "שדות הסיווג חסרים או שמחזור האינדוקס דיווח על תקלה");
      }
    }
    if (!command.status) {
      const diaryLag = healthy.includes("diary") ? this.backends.diaryLag?.() : null;
      if (diaryLag) warnings.push(`תיקיית האינדקס diary לא השתנתה ${diaryLag.toFixed(0)} שעות`);
      const completed = healthy.includes("knowledge")
        ? results.find((result) => result.source === "knowledge")?.last_index_success : null;
      if (typeof completed === "string") {
        const seconds = (Date.now() - Date.parse(completed)) / 1000;
        if (seconds >= (this.backends.indexWarningSeconds?.() ?? 7200)) {
          const message = `מחזור האינדוקס המוצלח האחרון של knowledge היה לפני ${(seconds / 3600).toFixed(0)} שעות`;
          warnings.push(message);
          details.push({ source: "knowledge", code: "UPDATE_DELAYED", message });
        }
      }
      const delayed = healthy.includes("sessions") ? this.backends.delayedSessions?.() : null;
      if (delayed?.length) {
        const message = "ייתכן שחסרות שיחות חדשות ממקורות עם עיכוב או כשל בעדכון " + delayed.join(", ");
        warnings.push(message);
        details.push({ source: "sessions", code: "UPDATE_DELAYED", message, machines: delayed });
      }
      if (sync && sync.status !== "ok") warnings.push("comms: " + syncText(sync));
      if (healthy.includes("comms")) {
        try {
          const hint = sync ? null : commsSyncHint(command);
          if (hint) warn("comms", "SYNC_HINT", hint);
          warnings.push(...commsLags().map((warning) => "comms: " + warning));
        } catch {
          warnings.push("comms: אין מידע על עדכניות");
        }
      }
    }
    return {
      stdout: renderWithBudget(command, results, used, context, warnings, details, status), stderr: "",
      code: results.some((result) => result.error_code === "PERMISSION_DENIED") ? 2 : healthy.length ? 0 : 1,
    };
  }
}
