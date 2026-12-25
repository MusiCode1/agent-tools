/** The private report, in Hebrew, and the numbers-only summary that may be copied elsewhere. */
import type { Bundle } from "./bundle";
import type { Quota } from "./claude";
import type { Counts } from "./collect";
import type { Group } from "./pages";
import type { Proposal, Verdict } from "./validate";

export type PagesSummary = {
  status: "complete" | "analysis_skipped" | "analysis_failed" | "failed"; reason?: string; seconds: number;
  known?: number; links?: number; coveredBefore?: number; coveredAfter?: number;
  groups?: number; pages?: number; byQueue?: Record<string, number>; withheld?: number; cut?: number;
  quotaBefore?: Quota; quotaAfter?: Quota; tokens?: { input: number; output: number }; sessionSaved?: boolean;
  proposed?: number; shown?: number; rejectedProposals?: Record<string, number>; verdicts?: Record<string, number>; unjudged?: number;
};
export type Part = { proposals: Proposal[]; verdicts: Verdict[] };

export type Summary = {
  run: string; scheduled: boolean; started: string; seconds: number; status: "complete" | "analysis_skipped" | "analysis_failed" | "failed"; reason?: string;
  collected?: Counts; selected?: number; leftOut?: number; withoutSignal?: number; carried?: number; expiredCases?: number; withdrawnCases?: number; rejectedByCleaning?: number; overBudget?: number;
  revision?: string; revisionFresh?: boolean; commits?: number; undatedPages?: number | null;
  model?: string; effort?: string; quotaBefore?: Quota; quotaAfter?: Quota; tokens?: { input: number; output: number }; sessionSaved?: boolean;
  proposed?: number; shown?: number; rejectedProposals?: Record<string, number>; verdicts?: Record<string, number>; unjudged?: number; expiredRuns?: number;
  pages?: PagesSummary;
};

const CATEGORY: Record<string, string> = { missing_knowledge: "ידע חסר", stale_knowledge: "ידע שהתיישן", hard_to_find: "מסמך שקשה למצוא", truncated_or_unused: "פלט שנקטע או ראיה שלא נוצלה", no_problem: "אין בעיה",
  contradiction: "סתירה בין דפים", superseded_reference: "הפניה למידע שהוחלף", superseded_instruction: "הוראה שהוחלפה" };
const WAY = { clean: "סשן שכל משפחתו נקייה", related: "סשן נקי עם קרוב פסול", before: "החלק שלפני הנגיעה", related_before: "החלק שלפני הנגיעה, עם קרוב פסול" };
const QUEUE: Record<string, string> = { changed: "דפים שהשתנו לאחרונה", history: "דפים היסטוריים ומי שמפנה אליהם", unscanned: "דפים שטרם נסרקו", given: "קבוצות שנבחרו ידנית" };
const CONFIDENCE = { low: "נמוכה", medium: "בינונית", high: "גבוהה" };
const STATUS = { complete: "הושלמה", analysis_skipped: "הניתוח דולג", analysis_failed: "הניתוח נכשל", failed: "נכשלה" };
const REASON: Record<string, string> = {
  low_quota: "פחות מהמכסה הפנויה שנדרשת", quota_unreadable: "אי אפשר היה למדוד את המכסה", wrong_account: "חשבון לא מאושר", not_a_subscription: "החיבור אינו דרך המנוי",
  account_unknown: "החשבון לא אומת", no_cases: "אין מקרים לניתוח", disabled: "הניתוח כבוי בהרצה הזאת", not_requested: "לא התבקשה בהרצה הזאת",
  "deny:identity_registry": "מרשם הזהויות", "deny:diary_vault": "כספת היומן ומרחבים אישיים", "deny:messages": "הודעות אישיות או העוזר האישי", "deny:mail_and_calendar": "דואר, יומן ודרייב",
  "deny:organization": "מאגר או מכונה ארגוניים", "deny:study": "חומר לימודים", "deny:personal_projects": "פרויקט אישי", "deny:personal_life": "נושא אישי", "deny:search_experiments": "ניסויי ask",
  private_source: "מקור פרטי של ask", own_process: "התהליך הזה עצמו", unlisted_directory: "תיקייה שלא נרשמה", routed_elsewhere: "ניתוב שאינו טכני", no_directory: "בלי תיקיית עבודה", unreadable_records: "רשומות שלא נקראו",
  denied_thread: "שרשור שהכותרת שלו או של אב שלו מתאימה לביטוי אסור", private_origin: "נפתח מסשן שלא ידוע שהתחיל בפרויקט מותר", inherited: "ממשיך היסטוריה של סשן פסול",
  schema: "מבנה שגוי", unknown_case: "מקרה לא קיים", target_path: "נתיב אסור", target_missing: "יעד לא קיים", quote_not_found: "ציטוט שאינו במקור", no_case_evidence: "בלי ראיה מהמקרה",
  stale_without_contradiction: "התיישנות בלי ראיה סותרת", private_content: "תוכן שדורש הסתרה", duplicate: "כפילות", one_sided: "בלי ציטוט משני הצדדים", no_groups: "אין דפים שטרם הושוו", over_limit: "מעבר למכסת ההצעות",
};
const name = (key: string) => REASON[key] ?? CATEGORY[key] ?? key;
const table = (counts: Record<string, number> | undefined) => Object.entries(counts ?? {}).sort((a, b) => b[1] - a[1]).map(([k, n]) => `| ${name(k)} | ${n} |`).join("\n");
const usage = (q?: Quota) => !q ? "לא נמדדה" : q.ok ? `${q.free}% פנויים (${q.windows.map((w) => `${w.name}: ${w.used}% בשימוש`).join(", ")})` : name(q.reason);
/** Text that came from a model or a session is shown as text, never as active Markdown. */
const plain = (s: string) => s.replace(/\s+/g, " ").replace(/[<>`*_[\]|\\]/g, (c) => `\\${c}`);

function show(p: Proposal, i: number, bundle?: Bundle, groups?: Group[]): string[] {
  return [`### ${i + 1}. ${CATEGORY[p.category]} · ${plain(p.target)}`, "", `**הבעיה.** ${plain(p.problem)}`, "", `**ההצעה.** ${plain(p.change)}`, "", "**הראיות.**", "",
    ...p.evidence.map((e) => `- "${plain(e.quote)}" — ${plain(e.location ?? e.source)}. ${plain(e.shows)}`), "",
    `**מה עלול להפריך.** ${plain(p.could_refute)}`, "", `**ביטחון.** ${CONFIDENCE[p.confidence]} · ${groups ? "קבוצות" : "מקרים"}: ${p.cases.map((id) => {
      const e = bundle?.cases.find((x) => x.id === id)?.episode;
      return e ? `${id} (${e.client}, ${e.session}, ${new Date(e.start).toISOString()})` : id;
    }).join(", ")}`, ""];
}

const rejectedTable = (r?: Record<string, number>) => Object.keys(r ?? {}).length ? ["**הצעות שנפסלו**", "", "| סיבה | הצעות |", "|---|---|", table(r), ""] : [];

function pagesPart(p: PagesSummary, part: Part, groups: Group[]): string[] {
  return ["## סריקת המסמכים", "", `הסריקה ${STATUS[p.status]}${p.reason ? `: ${name(p.reason)}` : ""}. ${part.proposals.length ? `יש ${part.proposals.length} הצעות.` : "אין הצעות."}`, "",
    ...part.proposals.flatMap((x, i) => show(x, i, undefined, groups)),
    ...(groups.length ? ["| קבוצה | דפים | סיווג | נימוק |", "|---|---|---|---|", ...groups.map((g) => {
      const v = part.verdicts.find((x) => x.case === g.id);
      return `| ${g.id} | ${g.paths.map(plain).join("<br>")} | ${v ? CATEGORY[v.verdict] : "לא סווג"} | ${v ? plain(v.reason) : ""} |`;
    }), ""] : []),
    "| מדד | ערך |", "|---|---|", `| דפים שמותר לסרוק | ${p.known ?? "לא נמדד"} |`, `| זוגות מקושרים, מתוכם הושוו לפני ואחרי | ${p.links ?? 0}, ${p.coveredBefore ?? 0} ← ${p.coveredAfter ?? 0} |`,
    `| קבוצות, דפים | ${p.groups ?? 0}, ${p.pages ?? 0} |`, ...Object.entries(p.byQueue ?? {}).map(([q, n]) => `| קבוצות: ${QUEUE[q] ?? q} | ${n} |`),
    `| דפים שהושמטו בסינון | ${p.withheld ?? 0} |`, `| דפים שנחתכו באורך | ${p.cut ?? 0} |`, `| הצעות מהמודל, מוצגות | ${p.proposed ?? 0}, ${p.shown ?? 0} |`, `| קבוצות בלי סיווג | ${p.unjudged ?? 0} |`, "",
    ...rejectedTable(p.rejectedProposals),
    `מכסה לפני: ${usage(p.quotaBefore)}. אחרי: ${usage(p.quotaAfter)}. טוקנים: ${p.tokens ? `${p.tokens.input} קלט, ${p.tokens.output} פלט` : "אין"}. הסשן נשמר בדיסק: ${p.sessionSaved === undefined ? "לא רלוונטי" : p.sessionSaved ? "כן, תקלה" : "לא"}. משך: ${p.seconds} שניות.`, ""];
}

export function markdown(s: Summary, { proposals, verdicts }: Part, bundle?: Bundle, pages?: Part & { groups: Group[] }): string {
  const c = s.collected;
  const out = [`# סוכן השינה — ${s.started}`, "", `הצעות מהחיפושים: ${proposals.length}. הצעות מסריקת המסמכים: ${pages?.proposals.length ?? 0}.`, "", "## חיפושי הסוכנים", "",
    `ההרצה ${STATUS[s.status]}${s.reason ? `: ${name(s.reason)}` : ""}. ${proposals.length ? `יש ${proposals.length} הצעות.` : "אין הצעות."}`, ""];
  proposals.forEach((p, i) => out.push(...show(p, i, bundle)));
  if (verdicts.length) out.push("### סיווג המקרים", "", "| מקרה | סיווג | נימוק |", "|---|---|---|", ...verdicts.map((v) => `| ${v.case} | ${CATEGORY[v.verdict]} | ${plain(v.reason)} |`), "");
  out.push("### ספירות", "", "| מדד | ערך |", "|---|---|",
    ...(c ? [`| קבצים שהשתנו | ${c.files} |`, `| סשנים עם חיפוש | ${c.withSearch} |`, `| סשנים שהתקבלו | ${c.accepted} |`, `| סשנים שנלקח רק החלק שלפני הנגיעה | ${c.partly} |`, `| אפיזודות שנפסלו בגלל מונח | ${c.rejectedTerms} |`,
      ...Object.entries(c.searches).map(([way, n]) => `| חיפושים, ${WAY[way as keyof typeof WAY]} | ${n} |`),
      `| סשנים עם אפיזודה פתוחה, נדחו ללילה הבא | ${c.deferred} |`, `| אפיזודות חדשות | ${c.episodes} |`, `| אפיזודות שכבר נאספו | ${c.repeated} |`] : []),
    `| מקרים שנבחרו | ${s.selected ?? 0} |`, `| מהם מלילה קודם שלא נותח | ${s.carried ?? 0} |`, `| מקרים מלילה קודם שפג תוקפם בלי ניתוח | ${s.expiredCases ?? 0} |`, `| מקרים מלילה קודם שהסשן שלהם נפסל מאז | ${s.withdrawnCases ?? 0} |`, `| מקרים שנשארו בחוץ | ${s.leftOut ?? 0} |`, `| אפיזודות בלי סימן לבעיה | ${s.withoutSignal ?? 0} |`,
    `| נפסלו בהסתרה | ${s.rejectedByCleaning ?? 0} |`, `| לא נכנסו בתקציב הקלט | ${s.overBudget ?? 0} |`, `| הצעות מהמודל | ${s.proposed ?? 0} |`, `| הצעות שמוצגות | ${s.shown ?? 0} |`,
    `| מקרים בלי סיווג | ${s.unjudged ?? 0} |`, `| קומיטים בנתיבי הידע | ${s.commits ?? "לא נמדד"} |`, `| דפים בלי תאריך בדיקה מזוהה | ${s.undatedPages ?? "לא נמדד"} |`, "");
  const refused = { ...c?.rejected, ...c?.rejectedByOrigin };
  if (Object.keys(refused).length) out.push("### סשנים שנפסלו", "", "סשן יכול להיפסל מכמה סיבות. נספרת רק הנגיעה הראשונה.", "", "| סיבה | סשנים |", "|---|---|", table(refused), "");
  out.push(...rejectedTable(s.rejectedProposals));
  if (s.pages) out.push(...pagesPart(s.pages, pages ?? { proposals: [], verdicts: [] }, pages?.groups ?? []));
  out.push("## ההרצה", "", `- מכסה לפני: ${usage(s.quotaBefore)}`, `- מכסה אחרי: ${usage(s.quotaAfter)}`, `- מודל: ${s.model ?? "לא הופעל"}${s.effort ? ` · מאמץ ${s.effort}` : ""}`,
    `- טוקנים: ${s.tokens ? `${s.tokens.input} קלט, ${s.tokens.output} פלט` : "אין"}`, `- סשן הניתוח נשמר בדיסק: ${s.sessionSaved === undefined ? "לא רלוונטי" : s.sessionSaved ? "כן, תקלה" : "לא"}`,
    `- גרסת הידע: ${s.revision ?? "לא ידועה"}${s.revisionFresh === false ? " (לא רועננה מהשרת)" : ""}`, `- משך: ${s.seconds} שניות`, "");
  return out.join("\n");
}
