/**
 * מסתיר סודות מתוכן לפני כתיבה לארכיון.
 *
 * הרקע: הניתוב לריפואים הוא לפי **נתיב**, לא לפי תוכן. סוד שנשפך לתוך
 * סשן ב-project-a יגיע ל-technical בלי שום עצירה. נצרב כשמפתח
 * API של Cursor מ-~/.cursor/sdk/auth.json הודפס לתמליל סשן חי.
 *
 * גיט לא שוכח — לכן הסינון קורה לפני הכתיבה, לא אחריה.
 *
 * שני מעברים, בסדר קבוע:
 * 1. LEGACY_RULES — 12 הכללים המקוריים. הפלט שלהם קבוע בבייט: מזהה הודעה
 *    במסד נגזר מה-hash של הטקסט אחרי ההסתרה (message-id.ts), ושינוי בפלט
 *    היה יוצר כפילויות בייצוא חוזר של סשן שממשיך לגדול.
 * 2. RULES — כללים שנוספו ב-2026-12-11. הם רצים אחרי הראשונים ולעולם אינם
 *    תופסים סימון [REDACTED…] קיים, ולכן redact(x) == redact(legacyRedact(x)).
 *    על זה נשען sessions-scrub: הוא מריץ את redact על טקסט שכבר במסד ומקבל
 *    בדיוק את מה שהייצוא יפיק מהמקור.
 */

import { createHash } from "node:crypto";

type LegacyRule = { name: string; re: RegExp };

const LEGACY_RULES: LegacyRule[] = [
  { name: "cursor",     re: /\bcrsr_[A-Za-z0-9]{16,}/g },
  { name: "openai",     re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/g },
  { name: "anthropic",  re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: "github",     re: /\bgh[pousr]_[A-Za-z0-9]{16,}/g },
  { name: "google",     re: /\bAIza[0-9A-Za-z_-]{20,}/g },
  { name: "slack",      re: /\bxox[baprs]-[0-9A-Za-z-]{10,}/g },
  { name: "aws",        re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "elevenlabs", re: /\b(?:sk_)[a-f0-9]{32,}/g },
  { name: "hf",         re: /\bhf_[A-Za-z0-9]{20,}/g },
  { name: "bearer",     re: /\b[Bb]earer\s+[A-Za-z0-9._-]{24,}/g },
  { name: "pem",        re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
  // מפתח בתוך JSON: "apiKey": "…"  /  "token": "…"
  { name: "json-key",   re: /"(?:api_?[Kk]ey|access_?[Tt]oken|secret|password|passphrase)"\s*:\s*"[^"]{12,}"/g },
];

/**
 * כלל חדש. `secret` היא קבוצת הלכידה שמוסתרת; מה שלפניה ואחריה בהתאמה נשמר.
 * `fingerprint` רק לטוקנים אקראיים: לסיסמה חלשה, 8 תווים של hash מאפשרים
 * לאמת ניחוש, ולכן אין לה טביעה.
 */
type Rule = { name: string; re: RegExp; fingerprint: boolean; nameGroup?: boolean };

// ערך שהוא הפניה או מציין מקום, לא סוד
const PLACEHOLDER = /^(?:\$|%|<|\{\{|\[|op:\/\/|\/|~\/|\.\/|\d+$|x{3,}$|\*{3,}$|\.{3,}$|(?:changeme|example|placeholder|redacted|dummy|test|null|none|true|false|undefined|password|passwd|pass|secret|s3cret|token)$|your[_-])/i;

const RULES: Rule[] = [
  { name: "github-pat",   re: /\b(github_pat_[A-Za-z0-9_]{40,})/g, fingerprint: true },
  { name: "telegram-bot", re: /\b(\d{8,10}:AA[A-Za-z0-9_-]{33})(?![A-Za-z0-9_-])/g, fingerprint: true },
  { name: "jwt",          re: /\b(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, fingerprint: true },
  { name: "tailscale",    re: /\b(tskey-[A-Za-z0-9-]{20,})/g, fingerprint: true },
  { name: "google-oauth", re: /\b(ya29\.[A-Za-z0-9_-]{30,}|1\/\/0[A-Za-z0-9_-]{30,})/g, fingerprint: true },
  { name: "npm",          re: /\b(npm_[A-Za-z0-9]{36})\b/g, fingerprint: true },
  { name: "private-key",  re: /(-----BEGIN (?:DSA |ENCRYPTED |PGP )PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:DSA |ENCRYPTED |PGP )PRIVATE KEY(?: BLOCK)?-----)/g, fingerprint: true },
  { name: "bw-session",   re: /\bBW_SESSION\s*=\s*["']?([A-Za-z0-9+/=]{40,})/g, fingerprint: true },
  { name: "aws-secret",   re: /\baws_secret_access_key\s*[=:]\s*["']?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])/gi, fingerprint: true },
  { name: "aws-temp",     re: /\b((?:ASIA|ABIA|ACCA|A3T[A-Z0-9])[A-Z0-9]{16})\b/g, fingerprint: true },
  // כותרת אימות בשם מפורש. השם נשמר; Basic הוא סיסמה ולכן בלי טביעה
  { name: "http-header",  re: /\b((?:Proxy-)?Authorization|X-Api-Key|X-Auth-Token|X-Access-Token|X-Goog-Api-Key|xi-api-key|PRIVATE-TOKEN|Api-Key)\s*:\s*(?:(?:Basic|Token|Bot|ApiKey)\s+)?["']?([A-Za-z0-9+\/=._~-]{12,})/gi, fingerprint: true, nameGroup: true },
  // סיסמה בכתובת: scheme://user:PASSWORD@host
  { name: "url-password", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s\/:@'"`\[\]]+:([^\s\/@'"`\[\]]{3,})@/g, fingerprint: false },
  // סיסמה בשורת פקודה
  { name: "cli-password", re: /(?:--password(?:=|\s+)|\bsshpass\s+-p\s*)(["']?)([^\s"']{4,})\1/g, fingerprint: false },
  // משתנה סביבה בסגנון KEY=value. השם נשמר; רק הערך מוסתר.
  { name: "env",          re: /\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*)\s*=\s*["']?([^\s"'`<>{}\[\]]{8,})/g, fingerprint: true, nameGroup: true },
];

export type RedactStats = Record<string, number>;

/**
 * ממצא בלי הערך עצמו. label: מה הסוד שייך אליו (שם המשתנה, או scheme://user), בלי הערך.
 * secret ו-password ממולאים רק דרך detectSecrets, לכלי מצאי שמחשב hash בזיכרון.
 */
export type Finding = { rule: string; fingerprint?: string; label?: string; secret?: string; password?: boolean };

// מופעל רק בתוך detectSecrets. הקריאה סינכרונית, ולכן אין דליפה בין קריאות.
let capture = false;

export function fingerprint(secret: string): string {
  return createHash("sha256").update(secret).digest("hex").slice(0, 8);
}

function legacySecret(rule: string, m: string): { secret: string; password: boolean } {
  if (rule === "json-key") return { secret: (m.match(/:\s*"([^"]*)"$/) ?? [])[1] ?? m, password: /^"(?:password|passphrase)"/.test(m) };
  if (rule === "bearer") return { secret: m.replace(/^[Bb]earer\s+/, ""), password: false };
  return { secret: m, password: false };
}

function legacyPass(text: string, stats?: RedactStats, findings?: Finding[]): string {
  let out = text;
  for (const r of LEGACY_RULES) {
    out = out.replace(r.re, (m) => {
      if (stats) stats[r.name] = (stats[r.name] ?? 0) + 1;
      findings?.push({ rule: r.name, ...(capture ? legacySecret(r.name, m) : {}) });
      // שומרים את הצורה כדי שיהיה ברור מה הוסתר, בלי הערך
      return r.name === "json-key"
        ? m.replace(/:\s*"[^"]*"/, ': "[REDACTED]"')
        : `[REDACTED:${r.name}]`;
    });
  }
  return out;
}

function rulesPass(text: string, stats?: RedactStats, findings?: Finding[]): string {
  let out = text;
  for (const r of RULES) {
    out = out.replace(r.re, (...args: unknown[]) => {
      const match = args[0] as string;
      const groups = args.slice(1, -2) as (string | undefined)[];
      const offset = args[args.length - 2] as number;
      const whole = args[args.length - 1] as string;
      const secret = groups[groups.length - 1];
      if (!secret || secret.startsWith("[REDACTED") || PLACEHOLDER.test(secret)) return match;
      // שם שמתאר הגדרה ולא סוד: נתיב, משך, קידומת, דגל
      if (r.nameGroup && /_(?:FILE|PATH|DIR|URL|ENV|NAME|ID|MS|SECONDS|TTL|ENDPOINT|PREFIX|LENGTH)$|^(?:ARG|DISALLOW|DISABLE|ENABLE|HAS|IS|USE)_/.test(groups[0] ?? "")) return match;
      // ערך של משתנה שהוא קוד (קריאה, ;, $ מוברח) או שם של משתנה אחר אינו סוד
      if (r.name === "env" && /[();]|^\\|^[A-Z][A-Z0-9_]*$|^0x[0-9a-fA-F]+$/.test(secret)) return match;
      if (r.name === "url-password") {
        // host:port שנראה כמו user:password, ביטוי רגולרי או תבנית, וכתובות של דוגמאות
        const user = match.slice(match.indexOf("://") + 3, match.lastIndexOf(":", match.length - secret.length - 1));
        if (/^(?:\d{1,3}\.){3}\d{1,3}$|^\d{1,3}(?:\\+\.\d{1,3}){3}$|^localhost$|[{}$]/i.test(user)) return match;
        const host = (whole.slice(offset + match.length).match(/^[^\s\/:?#'"`]+/) ?? [""])[0];
        if (/(?:^|\.)(?:example(?:\.(?:com|org|net))?|test|invalid)$/i.test(host)) return match;
      }
      // כותרת שערכה מזהה בקוד (Schema.String, TriangleAlertIcon): לטוקן אמיתי יש ספרות
      if (r.name === "http-header" && (/^bearer$/i.test(secret) || !/\d/.test(secret))) return match;
      // metavar או סוג בטקסט עזרה: --password PASSWORD], -p, --password string
      if (r.name === "cli-password" && /^(?:[A-Z][A-Z_]*\]?|string|str|text|value|pwd|<\w+>)$/.test(secret)) return match;
      const name = r.nameGroup ? groups[0] ?? "" : "";
      const isPassword = (r.name === "env" && /PASSWORD|PASSWD/.test(name))
        || (r.name === "http-header" && /:\s*Basic\s/i.test(match));
      const fp = r.fingerprint && !isPassword ? fingerprint(secret) : undefined;
      if (stats) stats[r.name] = (stats[r.name] ?? 0) + 1;
      const label = r.nameGroup ? name
        : r.name === "url-password" ? match.slice(0, match.indexOf(":", match.indexOf("://") + 3)) // רק scheme://user; הסיסמה עשויה להכיל ":"
        : r.name === "cli-password" ? (/sshpass/.test(match) ? "sshpass" : "--password") : undefined;
      findings?.push({ rule: r.name, ...(fp ? { fingerprint: fp } : {}), ...(label ? { label } : {}),
        ...(capture ? { secret, password: isPassword || !r.fingerprint } : {}) });
      const marker = fp ? `[REDACTED:${r.name}:${fp}]` : `[REDACTED:${r.name}]`;
      // הסוד הוא המופע האחרון של הקבוצה האחרונה בהתאמה
      const at = match.lastIndexOf(secret);
      return match.slice(0, at) + marker + match.slice(at + secret.length);
    });
  }
  return out;
}

export function redact(text: string, stats?: RedactStats, findings?: Finding[]): string {
  if (!text) return text;
  return rulesPass(legacyPass(text, stats, findings), stats, findings);
}

/** שמות כל הכללים, לפי סדר ההפעלה. */
export const RULE_NAMES = [...LEGACY_RULES.map((r) => r.name), ...RULES.map((r) => r.name)];

/**
 * redact על טקסט JSON, בלי לשבור אותו. קודם על המחרוזת כולה (כמו הייצוא);
 * אם התוצאה אינה JSON תקין, למשל כשהתאמה חתכה escape, עוברים על כל
 * מחרוזת במבנה בנפרד. מחזיר null כשגם המקור אינו JSON.
 */
export function redactJsonText(json: string, stats?: RedactStats, findings?: Finding[]): string | null {
  const local: Finding[] = [];
  const localStats: RedactStats = {};
  const whole = redact(json, localStats, local);
  if (whole === json) return json;
  try {
    JSON.parse(whole);
    for (const [k, v] of Object.entries(localStats)) if (stats) stats[k] = (stats[k] ?? 0) + v;
    findings?.push(...local);
    return whole;
  } catch { /* נופלים להליכה על המבנה */ }
  let value: unknown;
  try { value = JSON.parse(json); } catch { return null; }
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redact(v, stats, findings);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  return JSON.stringify(walk(value));
}

/**
 * הממצאים בטקסט, כולל הערכים עצמם, בלי לשנות את הפלט של redact.
 * לשימוש כלי מצאי בלבד: הערכים לא נכתבים לשום מקום, רק hash שלהם.
 */
export function detectSecrets(text: string, json = false): Finding[] {
  const found: Finding[] = [];
  capture = true;
  try {
    if (json) { if (redactJsonText(text, undefined, found) === null) redact(text, undefined, found); }
    else redact(text, undefined, found);
  } finally { capture = false; }
  return found;
}
