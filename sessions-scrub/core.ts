/**
 * ליבה טהורה של sessions-scrub: מה צריך להשתנות בשורה, בלי גישה למסד.
 */
import { deflateSync, inflateSync } from "node:zlib";
import { redact, redactJsonText, type Finding, type RedactStats } from "../agent-sessions-export/redact";
import { messageId, sha } from "../agent-sessions-export/message-id";

export type MessageRow = {
  rid: number;
  id: string;
  content_hash: string;
  session_id: string;
  seq: number;
  role: string;
  text: string;
  extra: string | null;
  heavy?: Uint8Array | null; // רק במסד מקומי; בשרת heavy ב-namespace נפרד
};

export type SessionInfo = { machine: string; cli: string; project: string | null; started_at: number | null };

export type FieldFinding = Finding & { field: "text" | "extra" | "heavy" | "title" | "meta" };

export type MessagePlan = {
  changed: boolean;
  text?: string;
  extra?: string | null;
  heavy?: Uint8Array | null;
  contentHash?: string;
  newId?: string;        // שונה מ-id כשהטקסט השתנה והמיקום שוחזר
  idUnresolved?: boolean; // הטקסט השתנה, אבל לא נמצא מיקום שמשחזר את המזהה הישן
  findings: FieldFinding[];
};

const MAX_ASIDES = 64;

/**
 * המיקום שממנו נגזר המזהה אינו שמור במסד: עמודת seq שומרת max(seq,0), והודעת
 * צד מקבלת `${seq}+${k}`. משחזרים אותו כך שהמזהה הישן יתקבל בדיוק מחדש.
 */
export function recoverPosition(row: Pick<MessageRow, "id" | "content_hash" | "session_id" | "seq">,
                                s: Pick<SessionInfo, "machine" | "cli">): number | string | null {
  const id = (p: number | string) => messageId(s.machine, s.cli, row.session_id, p, row.content_hash);
  if (id(row.seq) === row.id) return row.seq;
  const bases = row.seq === 0 ? [0, -1] : [row.seq];
  for (const base of bases) {
    for (let k = 1; k <= MAX_ASIDES; k++) {
      const p = `${base}+${k}`;
      if (id(p) === row.id) return p;
    }
  }
  return null;
}

function tag(findings: Finding[], field: FieldFinding["field"]): FieldFinding[] {
  return findings.map((f) => ({ ...f, field }));
}

export function redactHeavyBlob(blob: Uint8Array, stats?: RedactStats, findings?: FieldFinding[]):
    { blob: Uint8Array; changed: boolean; unreadable?: boolean } {
  if (!blob.byteLength) return { blob, changed: false };
  let json: string;
  try { json = inflateSync(blob).toString("utf8"); } catch { return { blob, changed: false, unreadable: true }; }
  const local: Finding[] = [];
  const out = redactJsonText(json, stats, local);
  findings?.push(...tag(local, "heavy"));
  if (out === null) return { blob, changed: false, unreadable: true };
  if (out === json) return { blob, changed: false };
  return { blob: deflateSync(Buffer.from(out, "utf8")), changed: true };
}

export function planMessage(row: MessageRow, s: SessionInfo | undefined, stats?: RedactStats): MessagePlan {
  const findings: FieldFinding[] = [];
  const plan: MessagePlan = { changed: false, findings };

  const textFindings: Finding[] = [];
  const text = redact(row.text, stats, textFindings);
  findings.push(...tag(textFindings, "text"));
  if (text !== row.text) {
    plan.changed = true;
    plan.text = text;
    plan.contentHash = sha(text);
    const position = s ? recoverPosition(row, s) : null;
    if (position === null || !s) plan.idUnresolved = true;
    else plan.newId = messageId(s.machine, s.cli, row.session_id, position, plan.contentHash);
  }

  if (row.extra) {
    const extraFindings: Finding[] = [];
    // extra שאינו JSON: מטפלים בו כטקסט
    const next = redactJsonText(row.extra, stats, extraFindings) ?? redact(row.extra, stats, extraFindings);
    findings.push(...tag(extraFindings, "extra"));
    if (next !== row.extra) { plan.changed = true; plan.extra = next; }
  }

  if (row.heavy && row.heavy.byteLength) {
    const r = redactHeavyBlob(row.heavy, stats, findings);
    if (r.changed) { plan.changed = true; plan.heavy = r.blob; }
  }
  return plan;
}

/**
 * פענוח WTF-8: UTF-8 שמתיר surrogates בודדים (ED A0–BF xx), כמו שנכתבו ממחרוזת JS
 * פגומה. הלקוח המקומי של libsql קורס על ערך כזה, ולכן במסד מקומי קוראים BLOB.
 * בתים שאינם תקינים גם כ-WTF-8 הופכים ל-U+FFFD.
 */
export function decodeWtf8(bytes: Uint8Array): { text: string; loneSurrogates: boolean } {
  const fatal = new TextDecoder("utf-8", { fatal: true });
  try { return { text: fatal.decode(bytes), loneSurrogates: false }; } catch { /* נמשיך ידנית */ }
  const lenient = new TextDecoder("utf-8");
  let out = "", start = 0, lone = false;
  for (let i = 0; i + 2 < bytes.length; i++) {
    const b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2];
    if (b0 === 0xed && b1 >= 0xa0 && b1 <= 0xbf && (b2 & 0xc0) === 0x80) {
      out += lenient.decode(bytes.subarray(start, i));
      out += String.fromCharCode(0xd000 | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
      lone = true;
      i += 2; start = i + 1;
    }
  }
  out += lenient.decode(bytes.subarray(start));
  return { text: out, loneSurrogates: lone };
}
