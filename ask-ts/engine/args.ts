import helpAsk from "./help-ask.txt" with { type: "text" };
import helpSession from "./help-session.txt" with { type: "text" };
import helpMsg from "./help-msg.txt" with { type: "text" };
import helpChats from "./help-chats.txt" with { type: "text" };
import helpContacts from "./help-contacts.txt" with { type: "text" };
import { SOURCES, type Source } from "../server/config";
import { markGershayim } from "./text";

const help = { ask: helpAsk, session: helpSession, msg: helpMsg, chats: helpChats, contacts: helpContacts };
type Parser = keyof typeof help;
const intents = ["howto", "troubleshoot", "facts", "decisions", "docs", "code", "history"] as const;
export type Intent = typeof intents[number];
export type Field = [name: string, value: string, negated: boolean];
export type Bounds = [start: number | null, end: number | null];
export type CliReply = { code: number; stdout: string; stderr: string };

export class CliExit extends Error {
  constructor(readonly reply: CliReply) {
    super(reply.stderr);
  }
}

export function die(message: string, code = 2): never {
  throw new CliExit({ code, stdout: "", stderr: `ask: ${message}\n` });
}

export function parserError(message: string, parser: Parser = "ask", preceding = ""): never {
  const name = parser === "ask" ? "ask" : "ask " + parser;
  throw new CliExit({ code: 2, stdout: "", stderr: preceding + help[parser].split("\n\n")[0] +
    `\n${name}: error: ${message}\n` });
}

export function allowed(source: Source, sources: readonly Source[] | null): boolean {
  return sources === null || sources.includes(source);
}

export function requireSource(source: Source, sources: readonly Source[] | null): void {
  if (!allowed(source, sources)) die(`המקור ${source} סגור ללקוח הזה`);
}

const filterSources = {
  project: ["sessions"], cli: ["sessions"], role: ["sessions"],
  since: ["sessions", "comms"], channel: ["comms"], chat: ["comms"],
  sender: ["comms"], until: ["comms"], live: ["comms"], sync: ["comms"],
  all_matches: ["sessions"],
  kind: ["knowledge"], space: ["knowledge"], entity: ["knowledge"],
  lifecycle: ["knowledge"], runbooks: ["knowledge"],
  document_media: ["knowledge"], document_since: ["knowledge"],
} satisfies Record<string, Source[]>;

export interface KnowledgeOptions {
  intent: Intent | null;
  filters: Record<string, string>;
  status: boolean;
  original: boolean;
  document_media: boolean;
  document_since: string | null;
  document_proof_prefix: string[];
  allow_history: boolean;
  exact_query: boolean;
}

export interface SearchArgs {
  command: "search";
  term: string | null;
  knowledge: boolean;
  sessions: boolean;
  comms: boolean;
  diary: boolean;
  src: string | null;
  intent: Intent | null;
  runbooks: boolean;
  kind: string | null;
  space: string | null;
  entity: string | null;
  lifecycle: string | null;
  original: boolean;
  document_media: boolean;
  document_since: string | null;
  document_proof_prefix: string[];
  all_matches: boolean;
  max_output: number;
  channel: string | null;
  chat: string | null;
  sender: string | null;
  until: string | null;
  live: boolean;
  sync: boolean;
  limit: number;
  context: number;
  project: string | null;
  cli: string | null;
  role: string | null;
  since: string | null;
  no_word: boolean;
  stem: boolean;
  json: boolean;
  compact: boolean;
  status: boolean;
  used: Source[];
  excluded: Source[];
  ignored: Partial<Record<Source, string[]>>;
  knowledge_options: KnowledgeOptions;
  reading_comms: boolean;
  bounds: Bounds;
}

export type Command =
  | { command: "session"; id: string; json: boolean; tools: boolean }
  | { command: "msg"; ref: string; around: number; json: boolean }
  | { command: "chats"; query: string; kind: string | null; channel: string | null; limit: number; json: boolean }
  | { command: "contacts"; query: string; json: boolean }
  | SearchArgs;

type Option = { key: string; type: "flag" | "integer" | "text" | "append"; choices?: readonly string[] };
type Options = Record<string, Option>;

const searchOptions: Options = {};
for (const name of [...SOURCES, "runbooks", "original", "document-media", "all-matches",
  "live", "sync", "no-word", "stem", "json", "compact", "status"]) {
  searchOptions["--" + name] = { key: name.replaceAll("-", "_"), type: "flag" };
}
for (const name of ["kind", "space", "entity", "lifecycle", "document-since", "src", "channel",
  "chat", "until", "project", "cli", "role", "since"]) {
  searchOptions["--" + name] = { key: name.replaceAll("-", "_"), type: "text" };
}
searchOptions["--space"].choices = ["wiki", "library", "agents"];
searchOptions["--lifecycle"].choices = ["current", "history"];
Object.assign(searchOptions, {
  "--from": { key: "sender", type: "text" },
  "--document-proof-prefix": { key: "document_proof_prefix", type: "append" },
  "-n": { key: "limit", type: "integer" },
  "--limit": { key: "limit", type: "integer" },
  "--context": { key: "context", type: "integer" },
  "--max-output": { key: "max_output", type: "integer" },
  "--max-output-bytes": { key: "max_output", type: "integer" },
});
for (const intent of intents) searchOptions["--" + intent] = { key: "intent", type: "flag" };

const json: Option = { key: "json", type: "flag" };
const comms: Option = { key: "comms", type: "flag" };
const optionsByParser: Record<Parser, Options> = {
  ask: searchOptions,
  session: { "--json": json, "--tools": { key: "tools", type: "flag" } },
  msg: { "--json": json, "--around": { key: "around", type: "integer" } },
  chats: {
    "--json": json, "--comms": comms, "--kind": { key: "kind", type: "text", choices: ["group", "direct"] },
    "--channel": { key: "channel", type: "text" }, "-n": searchOptions["-n"], "--limit": searchOptions["--limit"],
  },
  contacts: { "--json": json, "--comms": comms },
};

export function pythonRepr(value: string): string {
  const delimiter = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = value.replace(/[\\\x00-\x1f\x7f]/g, (c) =>
    ({ "\\": "\\\\", "\n": "\\n", "\t": "\\t", "\r": "\\r" })[c] ??
    "\\x" + c.charCodeAt(0).toString(16).padStart(2, "0"));
  return delimiter + escaped.replaceAll(delimiter, "\\" + delimiter) + delimiter;
}

function readOptions(parser: Parser, argv: string[]) {
  const options = optionsByParser[parser];
  const values: Record<string, string | boolean | number | string[]> = {};
  const recognized = [...Object.keys(options), "--help"];
  const positionals: string[] = [];
  const extras: string[] = [];
  let previousIntent: string | undefined;
  let flags = true;
  const isFlag = (arg: string) => arg.startsWith("-") && arg !== "-" && !/^-\d+(?:\.\d+)?$/.test(arg);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (flags && arg === "--") {
      flags = false;
      continue;
    }
    if (!flags || !isFlag(arg)) {
      if (!positionals.length) positionals.push(arg);
      else extras.push(arg);
      continue;
    }
    let [name, explicit] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : /^-n.+/.test(arg) && options["-n"] ? ["-n", arg.slice(2)] : [arg, undefined];
    if (name.startsWith("--") && !recognized.includes(name)) {
      const candidates = recognized.filter((option) => option.startsWith(name));
      if (candidates.length > 1) parserError(`ambiguous option: ${arg} could match ${candidates.join(", ")}`, parser);
      if (candidates.length === 1) name = candidates[0];
    }
    if (name === "--help" || name === "-h") {
      if (explicit !== undefined) parserError(`argument -h/--help: ignored explicit argument ${pythonRepr(explicit)}`, parser);
      throw new CliExit({ code: 0, stdout: help[parser], stderr: "" });
    }
    const option = Object.hasOwn(options, name) ? options[name] : undefined;
    if (!option) {
      extras.push(arg);
      continue;
    }
    const aliases = Object.entries(options).filter(([, value]) => value.key === option.key).map(([key]) => key);
    const label = option.key === "intent" ? name : aliases.join("/");
    if (option.type === "flag") {
      if (explicit !== undefined) parserError(`argument ${label}: ignored explicit argument ${pythonRepr(explicit)}`, parser);
      if (option.key === "intent") {
        if (previousIntent && previousIntent !== name) parserError(`argument ${name}: not allowed with argument ${previousIntent}`, parser);
        previousIntent = name;
        values.intent = name.slice(2);
      } else {
        const conflict = option.key === "json" ? "compact" : option.key === "compact" ? "json" : null;
        if (conflict && values[conflict]) parserError(`argument ${name}: not allowed with argument --${conflict}`, parser);
        values[option.key] = true;
      }
      continue;
    }
    if (explicit === undefined) {
      if (i + 1 === argv.length || isFlag(argv[i + 1])) parserError(`argument ${label}: expected one argument`, parser);
      explicit = argv[++i];
    }
    if (option.type === "integer") {
      if (!/^[+-]?\d+(?:_\d+)*$/.test(explicit.trim())) {
        parserError(`argument ${label}: invalid int value: ${pythonRepr(explicit)}`, parser);
      }
      values[option.key] = Number(explicit.replaceAll("_", ""));
    } else if (option.type === "append") {
      values[option.key] = [...((values[option.key] as string[] | undefined) ?? []), explicit];
    } else {
      if (option.choices && !option.choices.includes(explicit)) {
        parserError(`argument ${label}: invalid choice: ${pythonRepr(explicit)} (choose from ${option.choices.map(pythonRepr).join(", ")})`, parser);
      }
      values[option.key] = explicit;
    }
  }
  const required = [];
  if ((parser === "chats" || parser === "contacts") && !values.comms) required.push("--comms");
  if (!positionals.length) {
    if (parser === "session") required.push("id");
    if (parser === "msg") required.push("ref");
    if (parser === "contacts") required.push("query");
  }
  if (required.length) parserError("the following arguments are required: " + required.join(", "), parser);
  if (extras.length) parserError("unrecognized arguments: " + extras.join(" "), parser);
  return { values, positional: positionals[0] };
}

const qualifier = /(?<![^\s(])(-?)([a-zA-Z_][\p{L}\p{N}_]*):("(?:\\.|[^"\\])*"|[^\s()"]+)|"(?:\\.|[^"\\])*"/gu;
const historyValues = new Set(["history", "historical", "archived", "superseded"]);
const historyDirs = new Set(["history", "archive", "archives", "היסטוריה", "ארכיון"]);

export function recollFieldsIn(term: string | null): Field[] {
  return [...markGershayim(term ?? "").matchAll(qualifier)].flatMap(([, negated, key, value]) => {
    if (!key || value.startsWith("//") || (key.length === 1 && /^[\/\\]/.test(value))) return [];
    return [[key.toLowerCase(), value.replace(/^"+|"+$/g, ""), Boolean(negated)]];
  });
}

export function rawHistory(fields: Field[]): boolean {
  return fields.some(([key, raw, negated]) => {
    const value = raw.toLowerCase();
    return !negated && ((key === "kind" || key === "lifecycle") && historyValues.has(value)
      || key === "dir" && value.split("/").some((part) => historyDirs.has(part)));
  });
}

type SearchInput = Omit<SearchArgs, "used" | "excluded" | "ignored" | "knowledge_options" | "reading_comms" | "bounds">;

export function searchSources(args: SearchInput, fields: Field[], sources: readonly Source[] | null) {
  const flags = SOURCES.filter((source) => args[source]);
  let explicit = flags;
  if (args.src !== null) {
    const requested = [...new Set(args.src.split(",").map((source) => source.trim()).filter(Boolean))];
    if (!requested.length || requested.some((source) => !SOURCES.includes(source as Source))) {
      parserError("--src דורש רשימת מקורות מוכרים");
    }
    explicit = requested as Source[];
    for (const source of [...explicit, ...flags]) requireSource(source, sources);
    if (flags.some((source) => !explicit.includes(source))) parserError("--src אינו כולל את כל המקורות שהתבקשו במפורש");
  } else {
    for (const source of explicit) requireSource(source, sources);
  }

  const filters = Object.entries(filterSources) as Array<[keyof typeof filterSources, Source[]]>;
  const exclusive = (source: Source) => filters.some(([key, list]) => args[key] && list.length === 1 && list[0] === source);
  if (exclusive("comms") && !explicit.includes("comms")) {
    parserError("מסנני הודעות דורשים --comms מפורש או --src comms");
  }
  const scope: Source[] = args.intent && args.intent !== "troubleshoot" || !args.intent && exclusive("knowledge")
    ? ["knowledge"] : ["knowledge", "sessions"];
  if (args.intent && explicit.some((source) => !scope.includes(source))) parserError("הכוונה סותרת את המקורות שהתבקשו");
  let used = explicit.length ? explicit : scope.filter((source) => allowed(source, sources));
  const excluded: Source[] = fields.length ? used.filter((source) => source !== "knowledge" && source !== "diary") : [];
  if (excluded.length) {
    if (explicit.length && !explicit.some((source) => source === "knowledge" || source === "diary")) {
      parserError("שאילתת שדות Recoll דורשת מקור knowledge או diary");
    }
    used = used.filter((source) => !excluded.includes(source));
  }
  if (!used.length) parserError("אין מקור מורשה שמתאים לבקשה");
  return { used, excluded };
}

const filterFlags: Record<string, string> = { sender: "--from", all_matches: "--all-matches" };

export function appliedFilters(args: SearchInput, used: Source[]): Partial<Record<Source, string[]>> {
  const ignored: Partial<Record<Source, string[]>> = {};
  for (const [name, supported] of Object.entries(filterSources) as Array<[keyof typeof filterSources, Source[]]>) {
    if (args[name] === null || args[name] === false) continue;
    const flag = filterFlags[name] ?? "--" + name;
    if (!used.some((source) => supported.includes(source))) parserError(`${flag} זמין במקור ${supported.join(", ")}`);
    for (const source of used) {
      if (!supported.includes(source)) (ignored[source] ??= []).push(flag);
    }
  }
  return ignored;
}

function calendarDate(input: string): Date | null {
  const match = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(input);
  if (!match || !/^\d{4}(?:-\d{2}-\d{2}|\d{4})$/.test(input)) return null;
  const [, yr, mo, day] = match;
  const date = new Date(0);
  date.setFullYear(Number(yr), Number(mo) - 1, Number(day));
  date.setHours(0, 0, 0, 0);
  return Number(yr) && date.getFullYear() === Number(yr) && date.getMonth() === Number(mo) - 1
    && date.getDate() === Number(day) ? date : null;
}

export function timestampLimits(since: string | null, until: string | null): Bounds {
  const start = since === null ? null : calendarDate(since);
  const end = until === null ? null : calendarDate(until);
  if (since !== null && !start || until !== null && !end) {
    die("יש להעביר תאריך בפורמט YYYY-MM-DD ל־--since ו־--until");
  }
  if (end) end.setDate(end.getDate() + 1);
  if (start && end && +start >= +end) die("--since חייב להיות לפני --until או באותו יום");
  return [start ? +start / 1000 : null, end ? +end / 1000 : null];
}

export function knowledgeOptions(args: SearchInput, fields: Field[]): KnowledgeOptions {
  const entries = [["kind", args.kind], ["space", args.space], ["entities", args.entity], ["lifecycle", args.lifecycle]] as const;
  const filters: Record<string, string> = Object.fromEntries(entries.flatMap(([key, value]) => value === null ? [] : [[key, value]]));
  if (args.runbooks) {
    if (args.kind && args.kind.toLowerCase() !== "runbook") parserError("--runbooks דורש --kind runbook");
    filters.kind = "runbook";
  }
  for (const [field, value] of Object.entries(filters)) {
    if (!/^[\p{L}\p{N}_-]+(?:[./][\p{L}\p{N}_-]+)*$/u.test(value)) parserError(`ערך מסנן לא תקין עבור ${field}`);
  }
  const explicitHistory = rawHistory(fields);
  if (args.intent === "history" && args.lifecycle === "current") parserError("--history סותר את --lifecycle current");
  if (args.intent === "howto" && (args.lifecycle === "history" || explicitHistory)) parserError("--howto דורש חומר בתוקף");
  if (args.intent && ["code", "facts", "decisions"].includes(args.intent) && filters.kind === "runbook") {
    parserError("הכוונה שנבחרה סותרת את סינון הנהלים");
  }
  if (!/\bOR\b/.test(args.term ?? "")) {
    for (const [field, val, negated] of fields) {
      const expected = Object.hasOwn(filters, field) ? filters[field] : null;
      if (expected && /^[\p{L}\p{N}_]+$/u.test(expected) && /^[\p{L}\p{N}_]+$/u.test(val)) {
        const same = expected.toLowerCase() === val.toLowerCase();
        if (negated && same || field !== "entities" && !negated && !same) parserError(`מסנן ${field} סותר את שאילתת השדות`);
      }
      if (field === "lifecycle" && !negated && val === "current" && args.intent === "history") {
        parserError("--history סותר את lifecycle:current");
      }
    }
  }
  if (args.document_since && (!/^\d{4}-\d{2}-\d{2}$/.test(args.document_since) || !calendarDate(args.document_since))) {
    parserError("--document-since דורש תאריך YYYY-MM-DD");
  }
  return {
    intent: args.intent, filters, status: args.status, original: args.original,
    document_media: args.document_media, document_since: args.document_since,
    document_proof_prefix: args.document_proof_prefix,
    allow_history: args.intent === "history" || args.lifecycle === "history" || explicitHistory,
    exact_query: Boolean(fields.length || args.document_media || args.document_since),
  };
}

export function parseArgs(argv: string[], sources: readonly Source[] | null): Command {
  const [first, second] = argv;
  if (second && first === "session" &&
      (!second.startsWith("-") || second === "--" || second === "--tools" ||
        second === "--json" && (argv.slice(2).includes("--") || argv.slice(2).includes("--tools")))) {
    const { values, positional } = readOptions("session", argv.slice(1));
    requireSource("sessions", sources);
    return { command: "session", id: positional, json: Boolean(values.json), tools: Boolean(values.tools) };
  }
  if (second && first === "msg" && (!second.startsWith("-") || second === "--")) {
    const { values, positional } = readOptions("msg", argv.slice(1));
    requireSource("comms", sources);
    return { command: "msg", ref: positional, around: Math.max(0, Number(values.around ?? 8)), json: Boolean(values.json) };
  }
  const separator = argv.indexOf("--");
  if (second && (first === "chats" || first === "contacts") &&
      (argv.slice(1, separator < 0 ? undefined : separator).includes("--comms") ||
        ["--", "-h", "--help"].includes(second) || !second.startsWith("-"))) {
    if (second !== "--help" && second !== "-h") requireSource("comms", sources);
    const { values, positional } = readOptions(first, argv.slice(1));
    const query = positional?.trim() ?? "";
    if (first === "contacts") {
      if (!query) parserError("חיפוש אנשי קשר דורש שם, מספר או מזהה", first);
      return { command: first, query, json: Boolean(values.json) };
    }
    const limit = Number(values.limit ?? 20);
    if (limit < 1) parserError("-n חייב להיות חיובי", first);
    return { command: first, query, kind: (values.kind as string | undefined) ?? null,
      channel: (values.channel as string | undefined) ?? null, limit, json: Boolean(values.json) };
  }
  const { values, positional } = readOptions("ask", first === "--" ? argv.slice(1) : argv);
  const args: SearchInput = {
    command: "search", term: positional?.trim() ?? null, knowledge: false, sessions: false, comms: false, diary: false,
    src: null, intent: null, runbooks: false, kind: null, space: null, entity: null, lifecycle: null,
    original: false, document_media: false, document_since: null, document_proof_prefix: [],
    all_matches: false, max_output: 320000, channel: null, chat: null,
    sender: null, until: null, live: false, sync: false, limit: 0, context: 12, project: null, cli: null, role: null,
    since: null, no_word: false, stem: false, json: false, compact: false, status: false, ...values,
  };
  if (args.status && (args.term !== null || args.intent ||
      (Object.keys(filterSources) as Array<keyof typeof filterSources>).some((key) => args[key]))) {
    parserError("--status מיועד לבדיקת מקור ואינו מקבל מונח, כוונה או מסננים");
  }
  if (args.max_output < 1) parserError("--max-output חייב להיות חיובי");
  if (values.limit !== undefined && args.limit < 1) parserError("-n חייב להיות חיובי");
  if (args.compact && args.status) parserError("--compact מיועד לחיפוש תוצאות");

  const fields = recollFieldsIn(args.term);
  const { used, excluded } = searchSources(args, fields, sources);
  const knowledge_options = knowledgeOptions(args, fields);
  const ignored = appliedFilters(args, used);
  const fieldOnly = (Object.keys(knowledge_options.filters).length || args.intent === "history") &&
    used.length === 1 && used[0] === "knowledge";
  const reading_comms = !args.term && !args.status && !fieldOnly;
  if (args.compact && reading_comms) parserError("--compact מיועד לחיפוש תוצאות");
  const bounds = args.since || args.until ? timestampLimits(args.since, args.until) : [null, null] satisfies Bounds;
  if (reading_comms || args.sender !== null || args.until !== null || args.live) {
    if (!args.comms || reading_comms && (used.length !== 1 || used[0] !== "comms")) {
      parserError("קריאת הודעות והדגלים --from, --until ו־--live דורשים --comms מפורש כמקור יחיד");
    }
    for (const field of ["chat", "sender"] as const) {
      if (args[field] === null) continue;
      args[field] = args[field].trim();
      if (!args[field]) parserError("--chat ו־--from דורשים ערך");
    }
  }
  if (reading_comms && !(args.chat || args.sender)) parserError("קריאת הודעות בלי מונח דורשת --chat או --from");
  if (!reading_comms && args.live) parserError("--live מיועד לקריאת הודעות בלי מונח חיפוש");
  if (args.sync && args.live) parserError("--sync מסנכרן את Google Messages, ו־--live קורא את ווטסאפ ישירות");
  args.limit ||= reading_comms ? 20 : 8;
  return { ...args, used, excluded, ignored, knowledge_options, reading_comms, bounds };
}

export function withoutRecollFields(term: string): string {
  return term.replace(qualifier, (token, _negated, field) => field ? " " : token);
}
