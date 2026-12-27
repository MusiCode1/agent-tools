/** Every text that the page script shows. */
import { ltr } from "./format";

const many = (n: number, one: string, more: string, two?: string) => (n === 1 ? one : n === 2 && two ? two : `${n} ${more}`);
const days = (n: number) => many(n, "יום אחד", "ימים", "יומיים");
export const WEEKDAYS = ["א׳", "ב׳", "ג׳", "ד׳", "ה׳", "ו׳", "ש׳"];

export const T = {
  title: (month: string) => `שעות ${month}`,
  updated: (when: string, messages: string) => `עודכן ${ltr(when)} · ${messages} הודעות`,
  light: "מצב בהיר", dark: "מצב כהה",
  minutes: (n: number) => `${n} דקות`,
  axisHint: (hour: string) => `משנה את גובה הציר האנכי (${ltr(`${hour}–${hour}`)})`,

  inSheet: "כבר בגיליון", toAdd: "להוספה", total: "סך הכול",
  rows: (n: number) => many(n, "שורה אחת", "שורות"),
  noDays: (least: string) => `אין ימים של ${ltr(least)} ומעלה`,
  exact: (d: string) => `במדויק ${d}`,
  perHour: (rate: string) => `לפי ${ltr(rate)} לשעה`,
  left: (d: string, goal: number) => `נשארו ${ltr(d)} עד ${goal}`,
  passed: (d: string, goal: number) => `עברת את ${goal} ב־${ltr(d)}`,
  goalName: (goal: number, label: string) => `יעד ${goal}${label ? ` (${label})` : ""}`,
  leftToGoal: (d: string, goal: string) => `נשארו ${ltr(d)} עד ${goal}`,
  goalInSheet: (goal: string) => `${goal} מכוסה כבר בשעות שבגיליון`,
  goalIfAdded: (goal: string) => `${goal} מכוסה רק אם תאשר`,
  barLabel: (recorded: string, added: string, goal: number | undefined) => `${recorded} בגיליון ועוד ${added} להוספה${goal ? `, מתוך ${goal}` : ""}`,
  waiting: (n: number) => many(n, "שיחה אחת מחכה להכרעה", "שיחות מחכות להכרעה"),
  notInSum: " ועוד לא בסכום",
  fromAnswers: (d: string) => `${ltr(d)} מהסכום הגיעו משיחות שסימנת כעבודה`,
  shortDays: (d: string, least: string) => `${ltr(d)} בימים קצרים מ־${ltr(least)} לא נספרו`,
  mirror: (total: string, rest: string) => `סך הכול ${ltr(total)}${rest ? `, ${rest}` : ""}`,

  stillOpen: (open: number, all: number) => `${open} מתוך ${all} עוד פתוחות`, allAnswered: "הכול הוכרע",
  messages: (n: number) => many(n, "הודעה אחת", "הודעות"),
  noLabel: "פרויקט לא משויך", noReason: "נדרש סיווג ידני",
  choices: [["work", "עבודה"], ["exclude", "לא עבודה"], ["", "עוד לא החלטתי"]] as const,
  choiceFor: (title: string) => `סיווג לשיחה ${title}`, toMessages: "להודעות",
  saving: "שומר", saved: "נשמר",
  notSavedReset: "ההכרעה לא נשמרה, והמסך חזר למצב השמור. אפשר לנסות שוב.",
  notSaved: "ההכרעה לא נשמרה. כדאי לבדוק את החיבור וללחוץ שוב.",

  draftCount: (d: string, n: number) => `${ltr(d)} ${n > 2 ? "ב־" : "ב"}${days(n)}`,
  draftHead: ["תאריך", "כניסה", "יציאה", "פרויקטים", "משך"],
  draftNote: (least: string, until: string) =>
    `שורה אחת לכל יום של ${ltr(least)} ומעלה. שעת היציאה היא הכניסה ועוד המשך שחושב.${until ? ` כל מה שעד ${ltr(until)} כבר דווח ולא נספר שוב.` : ""}`,
  overlaps: "חופפת לשורה בגיליון", weekday: (w: string) => `יום ${w}`,
  emptyTitle: (least: string) => `אין ימים חדשים של ${ltr(least)} ומעלה בטווח שנבחר`,
  emptyShort: (d: string) => `נמצאו ${ltr(d)} בימים קצרים שאינם מוצעים כשורה. אפשר לשנות טווח תאריכים או סף איחוד בהגדרות.`,
  empty: "אין פעילות עבודה חדשה בטווח שנבחר. אפשר להרחיב את טווח התאריכים או לסווג שיחות פתוחות.",

  showDay: (d: string, w: string) => `הצג את כל הודעות יום ${d} (יום ${w})`,
  newOnDay: (d: string, counted: boolean) => (counted ? `חדש מוצע: ${d}` : `יום קצר (לא נספר): ${d}`),
  sheetOnDay: (d: string) => `רשום בגיליון: ${d}`,
  estimate: "אומדן, עוד לא בגיליון", notWork: "הודעה שאינה עבודה",
  barSheet: "כבר בגיליון", barNew: (d: string) => `אומדן ${d}`,
  explanation: (hour: string, pad: number) =>
    `כל עמודה היא יום עבודה, מ־${ltr(hour)} עד ${ltr(hour)}. הבלוק כולו הוא חלון הפעילות, והחלק הצבוע שבו הוא מה שנספר${pad ? ` ועוד ${pad} דקות לחלון` : ""}. לחיצה על חלון או על תאריך פותחת את ההודעות.`,

  windowsHead: ["יום", "תחילה", "סיום", "חלון פעילות", "אומדן", "הודעות", "עבודה", "פרויקט", "מצב"],
  existing: "קיים", draft: "טיוטה",
  state: { work: "עבודה", other: "אישי או אחר", ask: "הכרעה נדרשת", excluded: "לא עבודה" },
  anchor: (thread: string, id: string) => `שיחה ${ltr(thread)} · הודעה ${ltr(id)}`,
  noText: "(הטקסט לא מוצג במסך)",
  sheetWindow: "חלון שכבר בגיליון", newWindow: "חלון מוצע",
  sheetHint: (row: number, d: string, note: string) => `שורה ${row} בגיליון · משך ${ltr(d)}${note ? ` · ${note}` : ""} · לא נספר שוב`,
  newHint: (elapsed: string, counted: string, work: number, all: number, labels: string) =>
    `חלון פעילות ${ltr(elapsed)} · אומדן ${ltr(counted)} · ${work} הודעות עבודה מתוך ${all} · ${labels}`,
  dayTitle: (d: string, w: string, hour: string) => `${ltr(d)} (יום ${w}) · כל הודעות היום (${ltr(`${hour}–${hour}`)})`,
  questionTitle: (title: string) => `שיחה להכרעה · ${title}`,
  noMessages: "לא נמצאו הודעות להצגה.",
  tipNew: (elapsed: string, counted: string, labels: string) => `חלון ${ltr(elapsed)} · אומדן ${ltr(counted)} · ${labels}`,
  tipSheet: (d: string) => `כבר בגיליון · ${ltr(d)}`,
  openRows: (rows: string) => `בגיליון יש שורות בלי שעת יציאה תקינה, והזמן שלהן לא נחשב כמדווח: ${rows}`,

  loadFailed: (status: number) => `טעינת הנתונים נכשלה (${status})`, loadError: "שגיאת טעינה",
};
