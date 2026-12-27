import { Database } from "bun:sqlite";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { expandHome } from "../server/config";
import { encodeJson } from "../server/json";
import { CliExit, die, parserError, pythonRepr, type Command, type SearchArgs } from "./args";
import { awaitSync, hintScope, lagWarnings, SYNC_BUDGET_MS, syncHint, syncHintText, type SyncHint, type SyncPorts, type SyncReport,
  type SyncState } from "./comms-sync";
import { failure, mediaDownloadLine, type Download, type SourceResult } from "./render";
import { fmtDt, ftsPhrase, ftsQuery, partRe, spellings, termParts, window, wordFilter } from "./text";

const run = promisify(execFile);
const CHANNELS = new Map([["wa", "wa"], ["whatsapp", "wa"], ["sms", "sms"], ["rcs", "rcs"], ["gm", "rcs"]]);
const COMMS_SCAN_STEPS = [40, 200, 1000, 5000];
const CAP_COUNT = 10000;
type SqlParam = string | number;

interface CommsConfig { db_path?: string; whatsapp?: { account: string; db: string }[]; rcs?: { account?: string } }
interface BaseMessage { ref: string; sender: string; from_me: boolean; ts: number | null; text: string; download?: Download }
interface Message extends BaseMessage { channel: string; account: string; conv_id?: string; conv: string }
interface Chat {
  channel: string; account: string; id: string; name: string; kind: string; phone?: string;
  message_count: number | null; last_ts: number | null;
}
interface Contact {
  channel: string; account: string; name: string; id: string | null; phone: string | null; jid: string | null; last_ts: number | null;
}
interface WacliMessage {
  Text?: string; MediaCaption?: string; Filename?: string; MediaType?: string; DirectPath?: string;
  Revoked: boolean; DeletedForMe: boolean; ChatJID: string; MsgID: string; ChatName: string;
  SenderName: string; SenderJID: string; FromMe: boolean; Timestamp: string;
}

export class CommsConfigError extends Error {}

function commsConfig(): CommsConfig {
  try {
    return JSON.parse(readFileSync(expandHome("~/.config/comms-index/config.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new CommsConfigError("קונפיג comms-index פגום");
  }
}

function commsDb(): string {
  return expandHome(commsConfig().db_path || "~/.local/state/comms-index/comms.db");
}

function open(path: string): Database {
  return new Database(path, { readonly: true });
}

function columns(db: Database): Set<string> {
  return new Set(db.query<{ name: string }, []>("pragma table_info(messages)").all().map(({ name }) => name));
}

function downloadableColumn(db: Database): string {
  return columns(db).has("media_downloadable") ? "media_downloadable" : "0";
}

function mediaDownloadInfo(channel: string, account: string, id: string, extendedId: string, available: unknown) {
  const prefix = id + "/";
  if (channel === "wa" && available && id && extendedId.startsWith(prefix) && extendedId.length > prefix.length) {
    return { download: { account, chat_jid: id, message_id: extendedId.slice(prefix.length) } };
  }
  return {};
}

const placeholders = (params: readonly unknown[]) => params.map(() => "?").join(",");
const values = <T>(db: Database, sql: string, params: SqlParam[] = []) => db.query(sql).values(...params) as T[];

function commsFts(term: string, parts: string[][]): string {
  if (/\b(?:OR|NOT|NEAR)\b/.test(term)) return ftsQuery(term);
  return parts.map((part) => ftsPhrase(part.map(stripStar).join(" "))).join(" AND ");
}
const stripStar = (word: string) => word.replace(/^\*+|\*+$/g, "");

export function searchComms(args: SearchArgs, ctx: number): SourceResult {
  const path = commsDb();
  if (!existsSync(path)) return failure("comms", "INDEX_UNAVAILABLE", "אין אינדקס הודעות — להריץ comms-index update");
  const db = open(path);
  try {
    const term = args.term ?? "";
    const parts = termParts(term);
    if (!parts.length) die("מונח ריק");
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (parts.every((part) => Array.from(part.join(" ").replaceAll("*", "")).length >= 3)) {
      where.push("m.id in (select rowid from messages_fts where messages_fts match ?)");
      params.push(commsFts(term, parts));
    } else {
      for (const part of parts) {
        const forms = spellings(part.map(stripStar).join(" "));
        where.push("(" + forms.map(() => "m.text like ?").join(" or ") + ")");
        params.push(...forms.map((form) => `%${form}%`));
      }
    }
    if (args.channel) {
      const channels = [...new Set(args.channel.split(",").map((value) => value.trim().toLowerCase()).filter(Boolean)
        .map((channel) => CHANNELS.get(channel) ?? channel))].sort();
      where.push(`m.source in (${placeholders(channels)})`);
      params.push(...channels);
    }
    if (args.chat) {
      where.push("(m.conv_name like ? or m.sender like ?)");
      params.push(`%${args.chat}%`, `%${args.chat}%`);
    }
    if (args.bounds[0] !== null) {
      where.push("m.ts >= ?");
      params.push(args.bounds[0]);
    }
    if (args.bounds[1] !== null) {
      where.push("m.ts < ?");
      params.push(args.bounds[1]);
    }
    if (args.sender) where.push(senderFilter(db, args.sender));
    const condition = where.join(" and ");
    let total: number;
    try {
      [[total]] = values<[number]>(db, `select count(*) from (select 1 from messages m where ${condition} limit ${CAP_COUNT})`, params);
    } catch {
      return failure("comms", "QUERY_FAILED", "שאילתת ההודעות נכשלה");
    }
    const ok = args.no_word ? null : wordFilter(term, true);
    const patterns = parts.map((part) => partRe(part, !args.no_word)).filter((re): re is RegExp => re !== null);
    const sql = "select m.ref, m.source, m.account, m.conv_name, m.sender, m.from_me, m.ts, m.text, " +
      `m.conv_id, m.ext_id, ${downloadableColumn(db)} from messages m where ${condition} order by m.ts desc, m.id desc limit ?`;
    let hits: Message[] = [];
    let scanned = 0;
    for (const cap of COMMS_SCAN_STEPS) {
      const rows = values<[string, string, string, string, string, number, number, string, string, string, number]>(db, sql, [...params, cap]);
      hits = [];
      scanned = rows.length;
      for (const [ref, channel, account, conv, sender, fromMe, ts, text, id, extId, downloadable] of rows) {
        if (ok && !ok(text)) continue;
        hits.push({ ref, channel, account, conv, sender, from_me: Boolean(fromMe), ts,
          text: window(text, patterns, ctx), ...mediaDownloadInfo(channel, account, id, extId, downloadable) });
        if (hits.length >= args.limit) break;
      }
      if (hits.length >= args.limit || scanned < cap) break;
    }
    return { source: "comms", total, capped: total >= CAP_COUNT, hits: hits.map((hit) => ({ ...hit })), scanned };
  } finally {
    db.close();
  }
}

function accountKey(channel: string, account: string): string {
  return JSON.stringify([channel, account]);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function commsLags(): string[] {
  const path = commsDb();
  let rows: [string, string, string, string][];
  try {
    const db = open(path);
    try {
      rows = values(db, "select source, account, key, value from state order by source, account");
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
  return lagWarnings(rows, Date.now() / 1000);
}

// החוזה עם comms-index sync-watch: קובץ ‎.req‏ ריק בתיקייה שליד האינדקס, ומפתחות last_sync_* ב־state.
function syncPorts(account: string): SyncPorts {
  const dir = join(dirname(commsDb()), "sync-requests");
  return {
    now: () => Date.now(),
    publish() {
      if (!existsSync(dir)) return null;
      const request = join(dir, randomUUID() + ".req");
      writeFileSync(request, "", { flag: "wx", mode: 0o600 });
      return request;
    },
    state(): SyncState {
      const path = commsDb();
      if (!existsSync(path)) return { tryMs: null, okMs: null, error: "" };
      const db = open(path);
      try {
        const state = new Map(values<[string, string]>(db, "select key, value from state where source='rcs' and account=?", [account]));
        const ms = (key: string) => Number(state.get(key)) || null;
        return { tryMs: ms("last_sync_try_ms"), okMs: ms("last_sync_ok_ms"), error: state.get("last_sync_error") ?? "" };
      } finally {
        db.close();
      }
    },
    wait: (ms, signal) => delay(ms, undefined, { signal }),
    withdraw: (request) => rmSync(request, { force: true }),
  };
}

export async function syncComms(args: SearchArgs, signal?: AbortSignal): Promise<SyncReport> {
  const channels = commsChannels(args.channel);
  if (channels.length && !channels.includes("rcs")) {
    parserError("--sync מביא הודעות חדשות מ־Google Messages, והן נכנסות לערוץ rcs גם כשהן SMS. יש לכלול rcs ב־--channel");
  }
  const rcs = commsConfig().rcs;
  return rcs ? awaitSync(syncPorts(rcs.account || "google"), signal) : { status: "unavailable" };
}

/** הרמז ל־--sync בתוצאה בלי --sync. ‏channels הם הערוצים שהתוצאה מכסה, ורשימה ריקה היא כולם. */
function hintFor(channels: readonly string[]): SyncHint | null {
  const rcs = commsConfig().rcs;
  return rcs ? syncHint(syncPorts(rcs.account || "google").state(), hintScope(channels), Date.now()) : null;
}

export function commsSyncHint(args: SearchArgs): string | null {
  const hint = hintFor(commsChannels(args.channel));
  return hint && syncHintText(hint);
}

export function syncText(report: SyncReport): string {
  const lastOk = (ts: number | null) => " · סנכרון מוצלח אחרון " + (ts ? localIso(ts) : "אין");
  if (report.status === "ok") return "סנכרון עם הטלפון הושלם · " + localIso(report.at);
  if (report.status === "failed") return `סנכרון עם הטלפון נכשל (${report.reason})` + lastOk(report.last_ok);
  if (report.status === "timeout") return `סנכרון עם הטלפון לא הסתיים תוך ${SYNC_BUDGET_MS / 1000} שניות` + lastOk(report.last_ok);
  return "אין כאן סנכרון עם הטלפון (comms-index sync-watch)";
}

function commsChannels(value: string | null): string[] {
  const channels = value ? [...new Set(value.split(",").map((channel) => CHANNELS.get(channel.trim().toLowerCase())))] : [];
  if (channels.includes(undefined)) die("--channel: הערוצים האפשריים הם wa,sms,rcs");
  return channels as string[];
}

function phoneDigits(value: string | null): string {
  if (!value || !/^[+\d\s().-]+$/.test(value)) return "";
  const digits = value.replace(/\D/g, "");
  return digits.length === 12 && digits.startsWith("972") ? "0" + digits.slice(3) : digits;
}

function jidPhone(jid: string): string {
  return jid.endsWith("@s.whatsapp.net") ? jid.split(/[@:]/, 1)[0] : "";
}

function identityMatches(raw: string, name: string, id: string, phone: string): boolean {
  const query = raw.toLowerCase();
  if ([name, id, phone].some((value) => (value ?? "").toLowerCase().includes(query))) return true;
  const digits = phoneDigits(query);
  return Boolean(digits && [phone, name, jidPhone(id ?? "")].some((value) => phoneDigits(value).includes(digits)));
}

function identityColumns(db: Database) {
  const available = columns(db);
  const fields = Object.fromEntries(["conv_kind", "conv_phone", "sender_id", "sender_phone"]
    .map((field) => [field, available.has(field) ? field : "''"]));
  fields.conv_kind = `coalesce(nullif(${fields.conv_kind}, ''), case when source='wa' and conv_id like '%@g.us' then 'group' ` +
    "when source in ('wa','sms') then 'direct' else 'unknown' end)";
  return fields;
}

function senderFilter(db: Database, query: string): string {
  const cols = identityColumns(db);
  db.function("matches_sender", (name: string, id: string, phone: string) => Number(identityMatches(query, name, id, phone)));
  const direct = `source='wa' and from_me=0 and ${cols.conv_kind}='direct'`;
  return `matches_sender(sender, coalesce(nullif(${cols.sender_id}, ''), case when ${direct} then conv_id else '' end), ${cols.sender_phone})`;
}

function indexedChats(db: Database, channels: string[], query: string): Chat[] {
  const cols = identityColumns(db);
  const where = channels.length ? `where source in (${placeholders(channels)})` : "";
  const rows = db.query<Chat, string[]>(
    "select channel, account, id, name, kind, phone, message_count, last_ts from (" +
    `select source as channel, account, conv_id as id, conv_name as name, ${cols.conv_kind} as kind, ${cols.conv_phone} as phone, ts as last_ts, ` +
    "count(*) over (partition by source, account, conv_id) as message_count, " +
    "row_number() over (partition by source, account, conv_id order by ts desc, id desc) as latest " +
    `from messages ${where}) where latest=1 order by last_ts desc, channel, account, id`,
  ).all(...channels);
  return query ? rows.filter((row) => identityMatches(query, row.name, row.id, row.phone ?? "")) : rows;
}

function chatLine(chat: Chat): string {
  return `${chat.channel}/${chat.account} · ${chat.name || chat.id} · ${chat.id} · ${chat.kind} · ${chat.message_count ?? "?"} · ${fmtDt(chat.last_ts)}`;
}

function chooseChat(chats: Chat[], query: string): Chat {
  const exact = chats.filter((chat) => chat.id.toLowerCase() === query.toLowerCase());
  const choices = exact.length ? exact : chats;
  if (choices.length > 1) {
    const stderr = choices.map(chatLine).join("\n") + "\nask: נמצאו כמה שיחות. יש לבחור מזהה שיחה או לצמצם עם --channel.\n";
    throw new CliExit({ code: 2, stdout: "", stderr });
  }
  if (!choices.length) die("לא נמצאה שיחה תואמת");
  return choices[0];
}

function contactRecord(channel: string, account: string, name: string, id: string, phone: string | null, ts: number | null = null): Contact {
  return { channel, account, name, id: id || null, phone: phone || jidPhone(id) || (phoneDigits(name) ? name : null),
    jid: channel === "wa" && id.includes("@") ? id : null, last_ts: ts };
}

function indexedContacts(db: Database, query: string): Contact[] {
  const cols = identityColumns(db);
  const rows = values<[string, string, string, string, string, number]>(db,
    "select source, account, name, ident, phone, max(ts) as last_ts from (" +
    "select source, account, conv_name as name, case when source='wa' then conv_id else '' end as ident, " +
    `${cols.conv_phone} as phone, ts from messages where ${cols.conv_kind}='direct' union all ` +
    `select source, account, sender, ${cols.sender_id}, ${cols.sender_phone} , ts from messages ` +
    `where from_me=0 and (sender != '' or ${cols.sender_id} != '') and (source != 'wa' or ${cols.conv_kind}='group')) ` +
    "group by source, account, name, ident, phone order by last_ts desc, source, account, name, ident, phone");
  return rows.flatMap(([channel, account, name, id, phone, ts]) =>
    identityMatches(query, name, id, phone) ? [contactRecord(channel, account, name, id, phone, ts)] : []);
}

function recentMessages(db: Database, args: SearchArgs, channels: string[], chat: Chat | null): Message[] {
  const where: string[] = [];
  const params: SqlParam[] = [];
  if (chat) {
    where.push("source=? and account=? and conv_id=?");
    params.push(chat.channel, chat.account, chat.id);
  } else if (channels.length) {
    where.push(`source in (${placeholders(channels)})`);
    params.push(...channels);
  }
  if (args.sender) where.push(senderFilter(db, args.sender));
  for (const [op, value] of [[">=", args.bounds[0]], ["<", args.bounds[1]]] as const) {
    if (value !== null) {
      where.push(`ts ${op} ?`);
      params.push(value);
    }
  }
  return values<[string, string, string, string, string, string, number, number, string, string, number]>(db,
    "select ref, source, account, conv_id, conv_name, sender, from_me, ts, text, ext_id, " +
    `${downloadableColumn(db)} from messages where ${where.join(" and ")} order by ts desc, id desc limit ?`,
    [...params, args.limit]).reverse().map(([ref, channel, account, id, conv, sender, fromMe, ts, text, extendedId, media]) => ({
      ref, channel, account, conv_id: id, conv, sender, from_me: Boolean(fromMe), ts, text,
      ...mediaDownloadInfo(channel, account, id, extendedId, media),
    }));
}

function stores(): Map<string, string> {
  return new Map((commsConfig().whatsapp ?? []).map(({ account, db }) => [account, resolve(expandHome(db))]));
}

async function wacli<T>(store: string, signal: AbortSignal | undefined, ...args: string[]): Promise<T | null> {
  try {
    signal?.throwIfAborted();
    if (basename(store) !== "wacli.db" || !statSync(store).isFile()) return null;
    const result = await run("wacli", ["--read-only", "--store", dirname(store), "--json", ...args],
      { timeout: 30_000, maxBuffer: 32 * 1024 * 1024, signal, killSignal: "SIGKILL" });
    const data = JSON.parse(result.stdout);
    return data.success ? data.data ?? [] : null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

async function wacliContacts(account: string, store: string, query: string, signal?: AbortSignal, required = false): Promise<Contact[]> {
  type Raw = { jid: string; alias?: string; name?: string; system_name?: string; phone?: string }[];
  let rows = await wacli<Raw>(store, signal, "contacts", "search", "--", query);
  if (!rows && required) die(`חיפוש שולח ב־wacli נכשל (${account})`);
  const digits = phoneDigits(query);
  if (!rows?.length && digits) {
    const variants = /^0\d{9}$/.test(digits) ? [digits, "972" + digits.slice(1)] : [digits];
    for (const variant of variants.filter((value) => value !== query)) {
      rows = await wacli<Raw>(store, signal, "contacts", "search", "--", variant);
      if (rows?.length) break;
    }
  }
  return (rows ?? []).filter((row) => row.jid?.endsWith("@s.whatsapp.net") || row.jid?.endsWith("@lid"))
    .map((row) => contactRecord("wa", account, row.alias || row.name || row.system_name || "", row.jid, row.phone ?? null));
}

function wacliTimestamp(value: string): number | null {
  return value && Number(value.slice(0, 4)) > 1 ? Math.trunc(Date.parse(value) / 1000) : null;
}

async function liveChatCandidates(indexed: Chat[], available: Map<string, string>, query: string, signal?: AbortSignal): Promise<Chat[]> {
  const key = (chat: Chat) => JSON.stringify([chat.channel, chat.account, chat.id]);
  const chats = new Map(indexed.map((chat) => [key(chat), chat]));
  type Raw = { jid: string; name: string; last_message_ts: string }[];
  for (const [account, store] of available) {
    const rows = await wacli<Raw>(store, signal, "chats", "list", "--query", query, "--limit", "2147483647");
    if (rows === null) die(`קריאת רשימת שיחות ב־wacli נכשלה (${account})`);
    if (phoneDigits(query)) {
      for (const contact of await wacliContacts(account, store, query, signal)) {
        rows.push(...(await wacli<Raw>(store, signal, "chats", "list", "--query", contact.jid!, "--limit", "2") ?? []));
      }
    }
    for (const row of rows) {
      const chat: Chat = { channel: "wa", account, id: row.jid, name: row.name,
        kind: row.jid.endsWith("@g.us") ? "group" : "direct", message_count: null, last_ts: wacliTimestamp(row.last_message_ts) };
      if (!chats.has(key(chat))) chats.set(key(chat), chat);
    }
  }
  return [...chats.values()];
}

const mediaLabels: Record<string, string> = { image: "📷 תמונה", video: "🎬 סרטון", gif: "🎞️ GIF", audio: "🎤 הקלטה",
  document: "📎 קובץ", sticker: "🏷️ מדבקה", location: "📍 מיקום", live_location: "📍 מיקום חי" };

function liveMessageText(row: WacliMessage): string {
  const [text, caption, filename] = [row.Text, row.MediaCaption, row.Filename].map((value) => value?.trim() ?? "");
  const parts = [text, caption !== text ? caption : ""].filter(Boolean);
  const type = row.MediaType?.trim().toLowerCase();
  if (type) {
    const label = Object.hasOwn(mediaLabels, type) ? mediaLabels[type] : "📎 מדיה";
    parts.unshift(filename ? label + " " + filename : label);
  } else if (filename) parts.push(filename);
  return parts.join("\n");
}

function liveDownload(db: Database, store: string, account: string, row: WacliMessage) {
  if (!row.MediaType || !row.DirectPath) return {};
  const jid = row.ChatJID, id = row.MsgID;
  const found = values<[number]>(db, "select length(media_key)>0 from messages where chat_jid=? and msg_id=?", [jid, id])[0];
  const info = mediaDownloadInfo("wa", account, jid, `${jid}/${id}`, found?.[0]);
  return info.download ? { download: { ...info.download, store: dirname(store) } } : {};
}

async function liveMessages(db: Database | null, args: SearchArgs, chat: Chat | null, available: Map<string, string>, signal?: AbortSignal) {
  const indexed = args.sender && db ? indexedContacts(db, args.sender) : [];
  const messages = new Map<string, Message>();
  for (const [account, store] of available) {
    if (chat && chat.account !== account) continue;
    const flags = chat ? ["--chat", chat.id] : [];
    for (const [flag, value] of [["--after", args.bounds[0]], ["--before", args.bounds[1]]] as const) {
      if (value === null) continue;
      const sec = flag === "--after" ? value - 1 : value;
      flags.push(flag, new Date(sec * 1000).toISOString().replace(".000Z", "+00:00"));
    }
    let senders: (string | null)[] = [null];
    if (args.sender) {
      const candidates = new Set(indexed.filter((contact) => contact.channel === "wa" && contact.account === account && contact.jid)
        .map((contact) => contact.jid!));
      for (const contact of await wacliContacts(account, store, args.sender, signal, true)) candidates.add(contact.jid!);
      if (/^[\d:]+@(?:s\.whatsapp\.net|lid)$/.test(args.sender)) candidates.add(args.sender);
      const digits = phoneDigits(args.sender);
      if (/^0\d{9}$/.test(digits)) candidates.add(`972${digits.slice(1)}@s.whatsapp.net`);
      else if (args.sender.startsWith("+") && digits.length >= 7 && digits.length <= 15) candidates.add(digits + "@s.whatsapp.net");
      senders = [...candidates].sort();
    }
    for (const sender of senders) {
      const senderFlags = sender ? ["--sender", sender] : [];
      let limit = args.limit;
      let selected: { row: WacliMessage; body: string }[];
      while (true) {
        const data = await wacli<{ messages?: WacliMessage[] }>(store, signal, "messages", "list", ...flags, ...senderFlags, "--limit", String(limit));
        if (data === null) die(`קריאת הודעות ב־wacli נכשלה (${account})`);
        const rows = data.messages ?? [];
        selected = rows.filter((row) => !row.Revoked && !row.DeletedForMe)
          .map((row) => ({ row, body: liveMessageText(row) })).filter(({ body }) => body);
        if (selected.length >= args.limit || rows.length < limit) break;
        limit *= 2;
      }
      const source = open(store);
      try {
        for (const { row, body } of selected.slice(0, args.limit)) {
          const jid = row.ChatJID, id = row.MsgID;
          const ref = createHash("sha1").update(`wa|${account}|${jid}/${id}`).digest("hex").slice(0, 12);
          messages.set(JSON.stringify([account, jid, id]), { ref, channel: "wa", account, conv_id: jid, conv: row.ChatName || jid,
            sender: row.SenderName || row.SenderJID, from_me: row.FromMe, ts: wacliTimestamp(row.Timestamp), text: body,
            ...liveDownload(source, store, account, row) });
        }
      } finally {
        source.close();
      }
    }
  }
  return [...messages.values()].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0)).slice(0, args.limit).reverse();
}

function indexUpdates(db: Database | null, pairs: [string, string][]) {
  const state = (key: string) => new Map((db ? values<[string, string, string]>(db, "select source, account, value from state where key=?", [key]) : [])
    .map(([channel, account, value]) => [accountKey(channel, account), Number(value) || null]));
  const updates = state("last_update"), tried = state("last_sync_try_ms"), synced = state("last_sync_ok_ms");
  return pairs.sort((a, b) => compareText(a[0], b[0]) || compareText(a[1], b[1])).map(([channel, account]) => {
    const key = accountKey(channel, account);
    // ב־rcs הייבוא רץ גם כש־gmcli לא הביא דבר, ולכן מוצג גם הסנכרון האחרון עם הטלפון.
    const phone = tried.has(key) ? { last_phone_sync: (synced.get(key) ?? 0) / 1000 || null } : {};
    return { channel, account, last_update: updates.get(key) ?? null, ...phone };
  });
}

function localIso(ts: number): string {
  const date = new Date(ts * 1000);
  const offset = -date.getTimezoneOffset();
  const local = new Date((ts + offset * 60) * 1000).toISOString().slice(0, 19);
  const pad = (n: number) => String(n).padStart(2, "0");
  return local + (offset < 0 ? "-" : "+") + pad(Math.floor(Math.abs(offset) / 60)) + ":" + pad(Math.abs(offset) % 60);
}

export async function showRecent(args: SearchArgs, signal?: AbortSignal, sync?: SyncReport): Promise<string> {
  const channels = commsChannels(args.channel);
  if (args.live && channels.some((channel) => channel !== "wa")) parserError("--live זמין רק בווטסאפ (wa)");
  const path = commsDb();
  const exists = existsSync(path);
  if (!args.live && !exists) die(`אין אינדקס הודעות ב-${path} — להריץ comms-index update`);
  const db = exists ? open(path) : null;
  try {
    db?.run("begin");
    const available = stores();
    let chat: Chat | null = null;
    if (args.chat) {
      let candidates = db ? indexedChats(db, channels, args.chat) : [];
      if (args.live) candidates = await liveChatCandidates(candidates, available, args.chat, signal);
      chat = chooseChat(candidates, args.chat);
    }
    let messages: Message[];
    if (args.live) {
      if (chat && chat.channel !== "wa") die("--live זמין רק בווטסאפ (wa)");
      if (!available.size || chat && !available.has(chat.account)) die("אין מאגר wacli מוגדר לקריאה עם --live");
      messages = await liveMessages(db, args, chat, available, signal);
    } else {
      messages = recentMessages(db!, args, channels, chat);
      for (const message of messages) {
        const store = available.get(message.account);
        if (message.download && store && basename(store) === "wacli.db") message.download.store = dirname(store);
      }
    }
    let pairs: [string, string][];
    if (chat) pairs = [[chat.channel, chat.account]];
    else if (args.live) pairs = [...available.keys()].map((account) => ["wa", account]);
    else {
      pairs = values<[string, string]>(db!, "select distinct source, account from messages union select distinct source, account from state")
        .filter(([channel]) => !channels.length || channels.includes(channel));
      for (const channel of channels) if (!pairs.some(([value]) => value === channel)) pairs.push([channel, ""]);
    }
    const updates = indexUpdates(db, pairs);
    // עם --sync השורה הראשונה כבר מדווחת על הסנכרון, ו־--live קורא את ווטסאפ ישירות.
    const hint = sync || args.live ? null : hintFor(chat ? [chat.channel] : channels);
    if (args.json) {
      return encodeJson({ mode: args.live ? "live" : "index", index_updates: updates, ...sync ? { sync } : {},
        ...hint ? { sync_hint: syncHintText(hint) } : {}, conversation: chat, messages }) + "\n";
    }
    const lines = sync ? [(sync.status === "ok" ? "🔒 " : "⚠️ ") + syncText(sync)] : [];
    lines.push(...updates.map((update) => `🔒 עדכון אינדקס אחרון · ${[update.channel, update.account].filter(Boolean).join("/")} · ` +
      (update.last_update ? localIso(update.last_update) : "לא ידוע") +
      ("last_phone_sync" in update ? " · סנכרון עם הטלפון " + (update.last_phone_sync ? localIso(update.last_phone_sync) : "לא הצליח") : "")));
    if (hint) lines.push("⚠️ " + syncHintText(hint));
    if (args.live) lines.push("מקור ההודעות · wacli --read-only");
    if (!messages.length) lines.push("אין הודעות תואמות");
    for (const message of messages) {
      lines.push(`${fmtDt(message.ts)} · ${message.channel}/${message.account} · ${message.conv} · ${message.from_me ? "אני" : message.sender}`, message.text);
      if (message.download) lines.push(mediaDownloadLine(message.download, "    "));
    }
    return lines.join("\n") + "\n";
  } finally {
    db?.close();
  }
}

export function showMsg(ref: string, around: number, json: boolean): string {
  if (!/^[\da-fA-F]{4,40}$/.test(ref)) die(`מזהה הודעה לא תקין: ${pythonRepr(ref)}`);
  const path = commsDb();
  if (!existsSync(path)) die(`אין אינדקס הודעות ב-${path}`);
  const db = open(path);
  try {
    const rows = values<[number, string, string, string, string, number]>(db,
      "select id, source, account, conv_id, conv_name, ts from messages where ref like ?", [ref.toLowerCase() + "%"]);
    if (!rows.length) die(`אין הודעה התואמת ${pythonRepr(ref)}`);
    if (rows.length > 1) throw new CliExit({ code: 2, stdout: "", stderr: `${rows.length} הודעות תואמות — להאריך את המזהה\n` });
    const [target, channel, account, id, name, ts] = rows[0];
    const cols = `id, ref, sender, from_me, ts, text, ext_id, ${downloadableColumn(db)}`;
    const same = "source=? and account=? and conv_id=?";
    const params = [channel, account, id, ts, ts, target, around];
    type Row = [number, string, string, number, number, string, string, number];
    const before = values<Row>(db, `select ${cols} from messages where ${same} and (ts < ? or (ts = ? and id < ?)) ` +
      "order by ts desc, id desc limit ?", params);
    const middle = values<Row>(db, `select ${cols} from messages where id=?`, [target]);
    const after = values<Row>(db, `select ${cols} from messages where ${same} and (ts > ? or (ts = ? and id > ?)) order by ts, id limit ?`, params);
    const messages = [...before.reverse(), ...middle, ...after].map(([row, ref, sender, fromMe, ts, text, extendedId, media]) => ({
      ref, sender, from_me: Boolean(fromMe), ts, text, match: row === target, ...mediaDownloadInfo(channel, account, id, extendedId, media),
    }));
    if (json) return encodeJson({ conversation: { channel, account, id, name }, messages }) + "\n";
    const output = [`# ${name} · ${channel}/${account}`, "─".repeat(60)];
    for (const message of messages) {
      const who = message.from_me ? "אני" : message.sender || name;
      const lines = (message.text ?? "").replace(/(?:\r\n|[\n\r])$/, "").split(/\r\n|[\n\r]/);
      output.push(`${message.match ? "▶" : " "} ${fmtDt(message.ts)}  ${who}: ${lines[0]}`);
      for (const line of lines.slice(1)) output.push(" ".repeat(18) + line);
      if (message.download) output.push(mediaDownloadLine(message.download, " ".repeat(18)));
    }
    return output.join("\n") + "\n";
  } finally {
    db.close();
  }
}

export function showChats(args: Extract<Command, { command: "chats" }>): string {
  const path = commsDb();
  if (!existsSync(path)) die(`אין אינדקס הודעות ב-${path}`);
  const db = open(path);
  try {
    const chats = indexedChats(db, commsChannels(args.channel), args.query)
      .filter((chat) => !args.kind || chat.kind === args.kind).slice(0, args.limit);
    if (args.json) return encodeJson({ chats }) + "\n";
    return [`🔒 שיחות · ${chats.length}`, ...chats.map(chatLine)].join("\n") + "\n";
  } finally {
    db.close();
  }
}

export async function showContacts(args: Extract<Command, { command: "contacts" }>, signal?: AbortSignal): Promise<string> {
  const path = commsDb();
  const contacts: Contact[] = [];
  if (existsSync(path)) {
    const db = open(path);
    try {
      contacts.push(...indexedContacts(db, args.query));
    } finally {
      db.close();
    }
  }
  for (const [account, store] of stores()) {
    if (!contacts.some((contact) => contact.channel === "wa" && contact.account === account && contact.jid && contact.phone)) {
      contacts.push(...await wacliContacts(account, store, args.query, signal));
    }
  }
  const seen = new Set<string>();
  const unique = contacts.filter((contact) => {
    const id = contact.channel === "wa" ? contact.jid : phoneDigits(contact.phone);
    const key = JSON.stringify([contact.channel, contact.account, id || contact.id || contact.name.toLowerCase()]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (args.json) return encodeJson({ contacts: unique }) + "\n";
  return [`🔒 אנשי קשר · ${unique.length}`, ...unique.map((contact) =>
    [`${contact.channel}/${contact.account}`, contact.name, contact.phone, contact.jid || contact.id].filter(Boolean).join(" · "))].join("\n") + "\n";
}
