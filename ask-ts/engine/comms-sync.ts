// ‏`ask --comms --sync`: בקשה מ־`comms-index sync-watch` לריצה קצרה של gmcli, והמתנה לתוצאה.
// הקובץ בלי ייבוא: ההחלטות טהורות, והשעון, הקבצים וה־DB מגיעים כ־ports מ־comms.ts.

/** מה ש־sync-watch רשם על הניסיון האחרון של חשבון rcs. הזמנים במילישניות. */
export interface SyncState { tryMs: number | null; okMs: number | null; error: string }

/** הזמנים בשניות, כמו last_update בפלט ה־JSON. */
export type SyncReport =
  | { status: "ok"; at: number }
  | { status: "failed"; reason: string; at: number; last_ok: number | null }
  | { status: "timeout"; last_ok: number | null }
  | { status: "unavailable" };

export interface SyncPorts {
  now(): number;
  /** יוצר בקשה ומחזיר את המזהה שלה, או null כשאין כאן sync-watch. */
  publish(): string | null;
  state(): SyncState;
  wait(ms: number, signal?: AbortSignal): Promise<void>;
  withdraw(request: string): void;
}

export const SYNC_BUDGET_MS = 60_000;
const SYNC_POLL_MS = 250;

/**
 * הדיווח על בקשה שנוצרה ב־requestedMs, או null כדי להמשיך לחכות. ניסיון עונה על הבקשה רק אם
 * התחיל אחריה: ניסיון מוקדם יותר אולי קרא את רשימת השיחות לפני שההודעה הגיעה.
 * @internal
 */
export function syncOutcome(state: SyncState, requestedMs: number, nowMs: number, deadlineMs: number): SyncReport | null {
  const lastOk = state.okMs === null ? null : state.okMs / 1000;
  if (state.tryMs !== null && state.tryMs >= requestedMs) {
    return state.error ? { status: "failed", reason: state.error, at: state.tryMs / 1000, last_ok: lastOk }
      : { status: "ok", at: state.tryMs / 1000 };
  }
  return nowMs >= deadlineMs ? { status: "timeout", last_ok: lastOk } : null;
}

/** מפרסם בקשה ומחכה לניסיון שעונה עליה. הבקשה נמחקת בכל יציאה, גם בביטול ובכשל. */
export async function awaitSync(io: SyncPorts, signal?: AbortSignal, budgetMs = SYNC_BUDGET_MS): Promise<SyncReport> {
  signal?.throwIfAborted();
  // הזמן נלקח לפני הפרסום. ‏sync-watch מתחיל ריצה רק אחרי שראה את הבקשה, ולכן זמן ההתחלה שלה לא יקדים את הזמן הזה.
  const requestedMs = io.now();
  const request = io.publish();
  if (request === null) return { status: "unavailable" };
  try {
    for (;;) {
      const outcome = syncOutcome(io.state(), requestedMs, io.now(), requestedMs + budgetMs);
      if (outcome) return outcome;
      await io.wait(SYNC_POLL_MS, signal);
    }
  } finally {
    io.withdraw(request);
  }
}

/** אילו הודעות טריות התוצאה יכולה להכיל: rcs, ‏sms בלי rcs, או אף אחת מהן (ווטסאפ בלבד). */
export type HintScope = "rcs" | "sms" | null;

/** רמז ל־--sync בתוצאה בלי --sync. ‏ageMs מאז תחילת הסנכרון המוצלח האחרון עם הטלפון. */
export interface SyncHint { ageMs: number; scope: "rcs" | "sms"; error: string }

export const SYNC_HINT_AFTER_MS = 120_000;

/**
 * הערוצים שהתוצאה מכסה, ורשימה ריקה היא כולם. ‏SMS חדש נכנס קודם לערוץ rcs, דרך Google Messages,
 * ולכן תוצאה של sms בלבד מקבלת רמז משלה.
 */
export function hintScope(channels: readonly string[]): HintScope {
  if (!channels.length || channels.includes("rcs")) return "rcs";
  return channels.includes("sms") ? "sms" : null;
}

/**
 * הרמז, או null. בלי sync-watch, או כשלא היה סנכרון מוצלח, אין רמז: ‏lagWarnings מתריע על כך.
 */
export function syncHint(state: SyncState, scope: HintScope, nowMs: number): SyncHint | null {
  if (!scope || state.tryMs === null || state.okMs === null) return null;
  const ageMs = nowMs - state.okMs;
  return ageMs >= SYNC_HINT_AFTER_MS ? { ageMs, scope, error: state.error } : null;
}

export function syncHintText(hint: SyncHint): string {
  const minutes = Math.floor(hint.ageMs / 60_000), hours = Math.floor(minutes / 60);
  const age = minutes < 60 ? `${minutes} דקות` : hours === 1 ? "שעה" : `${hours} שעות`;
  const failed = hint.error ? ` (הניסיון האחרון נכשל: ${hint.error})` : "";
  const next = hint.scope === "rcs" ? "SMS ו־RCS שהגיעו אחריו עוד לא באינדקס: להוסיף --sync"
    : "SMS חדש נכנס קודם לערוץ rcs: להוסיף rcs ל־--channel ואת --sync";
  return `הסנכרון האחרון עם הטלפון היה לפני ${age}${failed}. ${next}`;
}

/**
 * אזהרות עדכניות לכל חשבון, מה־state שהאינדקס רושם. ‏now בשניות. ב־rcs שיש לו sync-watch
 * הקובע הוא הסנכרון עם הטלפון: הייבוא רץ כל כמה דקות גם כש־gmcli לא הביא דבר.
 */
export function lagWarnings(rows: readonly (readonly [string, string, string, string])[], now: number): string[] {
  const states = new Map<string, { channel: string; account: string; state: Map<string, string> }>();
  for (const [channel, account, key, value] of rows) {
    const id = channel + "\0" + account;
    if (!states.has(id)) states.set(id, { channel, account, state: new Map() });
    states.get(id)!.state.set(key, value);
  }
  const warnings: string[] = [];
  for (const { channel, account, state } of states.values()) {
    const age = (key: string, scale = 1) => Number(state.get(key)) ? (now - Number(state.get(key)) / scale) / 3600 : null;
    const updated = age("last_update");
    if (channel === "rcs" && state.has("last_sync_try_ms")) {
      const synced = age("last_sync_ok_ms", 1000), error = state.get("last_sync_error");
      if (synced === null || synced > 1) {
        warnings.push(`rcs/${account} ` + (synced === null ? "לא סונכרן עם הטלפון אף פעם" : `לא סונכרן עם הטלפון ${synced.toFixed(0)} שעות`) +
          (error ? ` (${error})` : ""));
      }
    } else if ((channel === "wa" || channel === "rcs") && (updated === null || updated > 1)) {
      warnings.push(`${channel}/${account} ` + (updated === null ? "לא עודכן אף פעם" : `לא עודכן ${updated.toFixed(0)} שעות`));
    }
    if (channel === "sms") {
      const pulled = age("last_pull_ok"), ran = age("phone_last_run");
      if (pulled === null || pulled > 24) {
        warnings.push(`sms/${account}: העותק מהטלפון ` + (pulled === null ? "לא נמשך אף פעם" : `בן ${pulled.toFixed(0)} שעות`));
      } else if (ran === null || ran > 24) {
        warnings.push(`sms/${account}: הארכיון בטלפון ` + (ran === null ? "לא רץ אף פעם" : `בן ${ran.toFixed(0)} שעות`));
      }
    }
  }
  return warnings;
}
