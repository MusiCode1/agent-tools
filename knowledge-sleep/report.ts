/** The private report, in Hebrew, and the numbers-only summary that may be copied elsewhere. */
import type { Bundle } from "./bundle";
import type { Quota } from "./claude";
import type { Counts } from "./collect";
import type { Proposal, Verdict } from "./validate";

export type Summary = {
  run: string; scheduled: boolean; started: string; seconds: number; status: "complete" | "analysis_skipped" | "analysis_failed" | "failed"; reason?: string;
  collected?: Counts; selected?: number; leftOut?: number; withoutSignal?: number; carried?: number; expiredCases?: number; withdrawnCases?: number; rejectedByCleaning?: number; overBudget?: number;
  revision?: string; revisionFresh?: boolean; commits?: number; undatedPages?: number | null;
  model?: string; effort?: string; quotaBefore?: Quota; quotaAfter?: Quota; tokens?: { input: number; output: number }; sessionSaved?: boolean;
  proposed?: number; shown?: number; rejectedProposals?: Record<string, number>; verdicts?: Record<string, number>; unjudged?: number; expiredRuns?: number;
};

const CATEGORY: Record<string, string> = { missing_knowledge: "ידע חסר", stale_knowledge: "ידע שהתיישן", hard_to_find: "מסמך שקשה למצוא", truncated_or_unused: "פלט שנקטע או ראיה שלא נוצלה", no_problem: "אין בעיה" };
const CONFIDENCE = { low: "נמוכה", medium: "בינונית", high: "גבוהה" };
const STATUS = { complete: "הושלמה", analysis_skipped: "הניתוח דולג", analysis_failed: "הניתוח נכשל", failed: "נכשלה" };
const REASON: Record<string, string> = {
  low_quota: "פחות מהמכסה הפנויה שנדרשת", quota_unreadable: "אי אפשר היה למדוד את המכסה", wrong_account: "חשבון לא מאושר", not_a_subscription: "החיבור אינו דרך המנוי",
  account_unknown: "החשבון לא אומת", no_cases: "אין מקרים לניתוח", disabled: "הניתוח כבוי בהרצה הזאת",
  "deny:identity_registry": "מרשם הזהויות", "deny:diary_vault": "כספת היומן ומרחבים אישיים", "deny:messages": "הודעות אישיות או העוזר האישי", "deny:mail_and_calendar": "דואר, יומן ודרייב",
  "deny:organization": "מאגר או מכונה ארגוניים", "deny:study": "חומר לימודים", "deny:personal_projects": "פרויקט אישי", "deny:search_experiments": "ניסויי ask",
  private_source: "מקור פרטי של ask", own_process: "התהליך הזה עצמו", unlisted_directory: "תיקייה שלא נרשמה", routed_elsewhere: "ניתוב שאינו טכני", no_directory: "בלי תיקיית עבודה", unreadable_records: "רשומות שלא נקראו",
  schema: "מבנה שגוי", unknown_case: "מקרה לא קיים", target_path: "נתיב אסור", target_missing: "יעד לא קיים", quote_not_found: "ציטוט שאינו במקור", no_case_evidence: "בלי ראיה מהמקרה",
  stale_without_contradiction: "התיישנות בלי ראיה סותרת", private_content: "תוכן שדורש הסתרה", duplicate: "כפילות", over_limit: "מעבר למכסת ההצעות",
};
const name = (key: string) => REASON[key] ?? CATEGORY[key] ?? key;
const table = (counts: Record<string, number> | undefined) => Object.entries(counts ?? {}).sort((a, b) => b[1] - a[1]).map(([k, n]) => `| ${name(k)} | ${n} |`).join("\n");
const usage = (q?: Quota) => !q ? "לא נמדדה" : q.ok ? `${q.free}% פנויים (${q.windows.map((w) => `${w.name}: ${w.used}% בשימוש`).join(", ")})` : name(q.reason);
/** Text that came from a model or a session is shown as text, never as active Markdown. */
const plain = (s: string) => s.replace(/\s+/g, " ").replace(/[<>`*_[\]|\\]/g, (c) => `\\${c}`);

export function markdown(s: Summary, proposals: Proposal[], verdicts: Verdict[], bundle?: Bundle): string {
  const c = s.collected;
  const out = [`# סוכן השינה — ${s.started}`, "",
    `ההרצה ${STATUS[s.status]}${s.reason ? `: ${name(s.reason)}` : ""}. ${proposals.length ? `יש ${proposals.length} הצעות.` : "אין הצעות."}`, ""];
  proposals.forEach((p, i) => {
    out.push(`## ${i + 1}. ${CATEGORY[p.category]} · ${plain(p.target)}`, "", `**הבעיה.** ${plain(p.problem)}`, "", `**ההצעה.** ${plain(p.change)}`, "", "**הראיות.**", "",
      ...p.evidence.map((e) => `- "${plain(e.quote)}" — ${plain(e.location ?? e.source)}. ${plain(e.shows)}`), "",
      `**מה עלול להפריך.** ${plain(p.could_refute)}`, "", `**ביטחון.** ${CONFIDENCE[p.confidence]} · מקרים: ${p.cases.map((id) => {
        const e = bundle?.cases.find((x) => x.id === id)?.episode;
        return e ? `${id} (${e.client}, ${e.session}, ${new Date(e.start).toISOString()})` : id;
      }).join(", ")}`, "");
  });
  if (verdicts.length) out.push("## סיווג המקרים", "", "| מקרה | סיווג | נימוק |", "|---|---|---|", ...verdicts.map((v) => `| ${v.case} | ${CATEGORY[v.verdict]} | ${plain(v.reason)} |`), "");
  out.push("## ספירות", "", "| מדד | ערך |", "|---|---|",
    ...(c ? [`| קבצים שהשתנו | ${c.files} |`, `| סשנים עם חיפוש | ${c.withSearch} |`, `| סשנים שהתקבלו | ${c.accepted} |`, `| נפסלו בגלל סשן קשור | ${c.rejectedByRelative} |`,
      `| סשנים עם אפיזודה פתוחה, נדחו ללילה הבא | ${c.deferred} |`, `| אפיזודות חדשות | ${c.episodes} |`, `| אפיזודות שכבר נאספו | ${c.repeated} |`] : []),
    `| מקרים שנבחרו | ${s.selected ?? 0} |`, `| מהם מלילה קודם שלא נותח | ${s.carried ?? 0} |`, `| מקרים מלילה קודם שפג תוקפם בלי ניתוח | ${s.expiredCases ?? 0} |`, `| מקרים מלילה קודם שהסשן שלהם נפסל מאז | ${s.withdrawnCases ?? 0} |`, `| מקרים שנשארו בחוץ | ${s.leftOut ?? 0} |`, `| אפיזודות בלי סימן לבעיה | ${s.withoutSignal ?? 0} |`,
    `| נפסלו בהסתרה | ${s.rejectedByCleaning ?? 0} |`, `| לא נכנסו בתקציב הקלט | ${s.overBudget ?? 0} |`, `| הצעות מהמודל | ${s.proposed ?? 0} |`, `| הצעות שמוצגות | ${s.shown ?? 0} |`,
    `| מקרים בלי סיווג | ${s.unjudged ?? 0} |`, `| קומיטים בנתיבי הידע | ${s.commits ?? "לא נמדד"} |`, `| דפים בלי תאריך בדיקה מזוהה | ${s.undatedPages ?? "לא נמדד"} |`, "");
  if (Object.keys(c?.rejected ?? {}).length) out.push("## סשנים שנפסלו", "", "סשן יכול להיפסל מכמה סיבות.", "", "| סיבה | סשנים |", "|---|---|", table(c!.rejected), "");
  if (Object.keys(s.rejectedProposals ?? {}).length) out.push("## הצעות שנפסלו", "", "| סיבה | הצעות |", "|---|---|", table(s.rejectedProposals), "");
  out.push("## ההרצה", "", `- מכסה לפני: ${usage(s.quotaBefore)}`, `- מכסה אחרי: ${usage(s.quotaAfter)}`, `- מודל: ${s.model ?? "לא הופעל"}${s.effort ? ` · מאמץ ${s.effort}` : ""}`,
    `- טוקנים: ${s.tokens ? `${s.tokens.input} קלט, ${s.tokens.output} פלט` : "אין"}`, `- סשן הניתוח נשמר בדיסק: ${s.sessionSaved === undefined ? "לא רלוונטי" : s.sessionSaved ? "כן, תקלה" : "לא"}`,
    `- גרסת הידע: ${s.revision ?? "לא ידועה"}${s.revisionFresh === false ? " (לא רועננה מהשרת)" : ""}`, `- משך: ${s.seconds} שניות`, "");
  return out.join("\n");
}
