---
name: agent-sessions
description: Search local coding-agent session history in Hebrew or English via ask, across Claude Code, Codex, Cursor, opencode and Antigravity, plus older sessions of other CLIs. Use when an agent needs to find what was done in a previous session, recover a conversation whose source file was deleted, read per-session metadata, or make the current conversation searchable right now.
---

# agent-sessions

ארכיון מקומי של סשני סוכנים, ניתן לחיפוש **בעברית ובאנגלית**.

נאספים היום: Claude Code · Codex · Cursor (‏acp-sessions + chats + SDK) · opencode ·
Antigravity (ה־CLI והשיחות שלו ב־T3 Code).

יש רק שיחות ישנות, בלי איסוף חדש: grok · pi · omp · hermes · openclaw · cline.
הן נאספו דרך cass, שהוסר ב־2026-09-06.

## 🛑 שני כללים קשיחים

> 🔴 **`~/.recoll-sessions` נמחק ב-2026-10-24. אין יותר אינדקס recoll לסשנים.**
> הוא לא התעדכן מאז 09/09 — נמדד שאין לו שום מעדכן: `nightly-search-index`
> מאנדקס את `~/.recoll` ואת `~/.recoll-diary`, ואותו לא. ⇒ הוא החזיר
> תוצאות בנות שישה שבועות בשקט.
>
> **לסשנים — `ask` (קורא את ה־DB).** הכרעת-משתמש: recoll אינו מאנדקס סשנים.
> ‏`~/.recoll` הוא **ידע בלבד** (זו הסיבה המקורית לפיצול ב-08/09: 25,917
> קבצי סשנים מול ~794 מסמכי ידע דחקו את הרנבוקים ל-2.5% מהתוצאות).
>
> 🛑 **ומה שנשאר פתוח:** `skippedPaths` ב-`~/.recoll` מחריג את ריפואי
> הסשנים — **חוץ מ-`tzlev-agent-sessions`** (נוצר 12/10, ההחרגה נשארה
> על הנתיב הישן). נמדד: 2,101 קבצי-סשנים משם עדיין מאונדקסים.

1. **לחיפוש סשנים בעברית — `ask`.** ‏`cass search` מחזירה אפס תוצאות בעברית,
   ו־`recollq` כבר אינו מחפש באינדקס סשנים פעיל.
2. **לחיפוש ידע — `recollq -c ~/.recoll`.** ב־Recoll אין stemming עברי;
   כשמחפשים שם, נסה כמה נטיות. `ask` מחפש גם בו כברירת מחדל.


## חיפוש סשנים ב־`ask`

ה־DB הוא מסד הסשנים המרכזי ב־netcup-01, ומתעדכן שם כל 20 דקות. `ask` מחפש בו
ובאינדקס הידע; `--sessions` מצמצם לסשנים בלבד. הוא מציג קטע הקשר ומזהה
קצר שאפשר להעביר ל־`ask session`.

```bash
ask 'שיבוץ' --sessions
ask 'שיבוץ' --sessions --role user --project tzlev --since 2026-09-01 -n 5
ask session <short>          # השיחה המלאה; קיצור מפלט החיפוש
ask 'שיבוץ' --sessions --json # פלט למכונה
```

### המסד

`ask` הוא נקודת הכניסה לחיפוש ולקריאת סשן. `ask session --json`
מחזיר גם את כל שדות רשומת הסשן מה־DB. מזהה מלא שמתחיל במקף מעבירים
אחרי `--`: ‏`ask session --json -- "$SID"`.

🛑 **המסד הוא המסד המרכזי ב־netcup-01 מ־2.12.2026, לא קובץ מקומי.** ‏`sq` רץ
דרך `~/.local/lib/agent-sessions/central-run` עם `~/.config/agent-sessions/central/reader.env`,
ו־`ask` ב־violate9 שולח את הבקשה לשירות ask בקונטיינר `ask-stack` ב־netcup-01. ב־violate9 המסד
המקומי `~/.local/state/agent-sessions/sessions.db` נמחק ב־3.12 אחרי גיבוי מאומת, ו־`~/.cache/agent-sessions/`
אינו קיים. היעדרם אינו תקלה. גם המסד המקומי הישן בקונטיינר `agents` ב־netcup-01 נמחק, ב־11.12.

- **שאילתת SQL** (טווח זמן, ספירות, הצלבות): סקריפט Bun בסביבת הקריאה, לפי הסעיף
  "שאילתת SQL מול המסד המרכזי" ב־`agents-config/wiki/software/basic-memory/runbooks/agent-sessions-archive.md`.
  תשובה גדולה נכשלת ב־`RESPONSE_TOO_LARGE`, ולכן מחלקים לפרוסות זמן.
- **תוויות המכונה:** ‏`srv1812097` הוא violate9, ‏`netcup-tzlev` הוא mission13, ו־`netcup-01`
  כולל רק סשנים שרצו בתוך קונטיינר `agents`.
- 🛑 **שאריות שאינן מקור:** נקודת הייצוא הישנה `sessions-sync@` ב־netcup-01 פרשה ב־11.12
  ומחזירה הודעת פרישה בקוד 69. יחידת `agent-sessions-sync` הועברה לתיקיית החזרה.
- 🛑 **אין להריץ `export.ts --apply` ב־violate9 או בקונטיינר `agents`.** הכתיבה שמורה למחזור התחזוקה. בלי
  `SESSIONS_DB_URL` היצואן חוזר לשרשרת שלהלן ויוצר מסד מקומי יתום.

שרשרת הקדימות של היצואן (`connection.ts`, ‏`dbTarget`):

```
--db <path>  →  $SESSIONS_DB_URL (שרת, או file:)  →  $AGENT_SESSIONS_DB
             →  db_path ב-~/.config/agent-sessions/config.json  →  ~/.cache/agent-sessions/sessions.db
```

⚠️ **ואל תתבלבל עם** `~/.local/share/coding-agent-search/agent_search.db` —
זה המסד של **`cass`**, כלי אחר. תוכנו קפוא מ-06/09/2026, אבל `export.ts`
פותח אותו readonly ו**מת בלעדיו** ⇒ **אין למחוק אותו**: זה יעצור את
עדכון ה־DB כל 20 דקות.

**הדפוס הישן:** `recollq` → נתיב → פתיחת ה-`.md` → `grep` בתוכו.
**עם `ask`:** התוצאה כוללת קטע הקשר, CLI, פרויקט ופקודת קריאה לסשן.

🛑 **בקונטיינר של mission13 אין להשאיר אותו ב-`~/.cache`** — שם זה **אינו
bind**, וה-DB נמחק בכל restart (ובנייה מחדש היא ~28 דקות). שם `db_path`
מצביע ל-`~/projects/.agent-sessions/`, שהוא כן bind. אותו שיקול חל על
העטיפה: היא חיה **בתוך הריפו** ולא ב-`~/.local/bin`, שגם הוא אינו bind.

ה־DB משתמש ב־`trigram`, ולכן הוא עשוי למצוא גם תת־מחרוזות. `ask` מסנן
כברירת מחדל התאמות שאינן מילה שלמה; `--no-word` מבטל את הסינון כשצריך.

### מתי `ask` או `recollq`

| | |
|---|---|
| **`ask`** | חיפוש בידע ובסשנים; `--sessions` לסשנים בלבד; `ask session <short>` לשיחה מלאה |
| **`recollq -c ~/.recoll`** | חיפוש ישיר בידע כשנחוצים דגלים או פלט גולמי שאינם ב־`ask` |
| ~~`recollq -c ~/.recoll-sessions`~~ | 🔴 **בוטל 24/10/2026.** האינדקס נמחק; הפקודה תחזיר אפס תוצאות |

🛑 **מה שאין ב-DB:** פלט-כלי מלא יושב ב-`heavy` (דחוס, לא מאונדקס);
ב-`text` יש רק סימון `[Tool: name]`. חיפוש אחרי תוכן של פלט-כלי לא
יימצא ב־`ask`. ⚠️ **וגם לא ב-recoll יותר** — האינדקס של הסשנים נמחק.
לחיפוש בתוך פלט-כלי: `rg` ישירות על ריפו-הארכיון.

## חיפוש

```bash
ask 'מונח'                            # ידע וסשנים
ask 'מונח' --sessions                 # סשנים בלבד
ask 'מונח' --sessions --json          # לעיבוד
```

🛑 **הפקודות הישנות `recollq -c ~/.recoll-sessions` אינן עובדות יותר** —
האינדקס נמחק 24/10/2026 (ראו למעלה). לסשן מלא משתמשים ב־`ask session <short>`;
הוא מציג את השיחה מתוך ה־DB, ואינו מחזיר נתיב לקובץ הארכיון.

צמצום לפרויקט או ל־CLI נעשה בדגלים של `ask`:

```bash
ask 'ArkType' --sessions --project project-a
ask 'משימה' --sessions --cli cursor-acp
```

`--project` מסנן לפי שם הפרויקט; ‏`--cli` דורש את שם ה־CLI המדויק
שמופיע בתוצאות החיפוש.

## מטא-דאטה מלאה

מזהה הסשן מתקבל מתוצאת החיפוש. `ask session` מחזיר את השיחה גם כ־JSON.
לשדות מלאים של רשומת ה־DB, כגון `usage` ו־`meta`, משתמשים ב־`ask`
עם המזהה המלא שנמצא בפלט החיפוש. `--` נדרש כשהמזהה מתחיל במקף:

```bash
SID=$(ask 'מונח' --sessions --json | jq -r '.results[0].hits[0].session // empty')
ask session --json -- "$SID" | jq -r '.messages[] | "\(.role): \(.text)"'
ask session --json -- "$SID" | jq '.session'              # מטא-דאטה מלאה
```

אם `SID` ריק, לא נמצאה תוצאה; משנים את השאילתה לפני קריאת הסשן.

## לרענן עכשיו

אין רענון מיידי מ־violate9. מחזור התחזוקה ב־netcup-01 מושך את violate9 ואת mission13
כל 20 דקות, ושיחה חדשה מופיעה ב־`ask` אחרי המחזור הבא. ‏`agent-sessions-refresh`
רק מדפיס הודעה על כך. הפעלה ידנית של המחזור נעשית במארח netcup-01, באישור תפעולי.

## מה יש בארכיון שאין במקור

**‏~1,150 שיחות Claude Code שקבצי המקור שלהן נמחקו.** ‏Claude מוחק תמלילים
לפי `cleanupPeriodDays` (ברירת מחדל 30 יום). הארכיון הוא העותק היחיד שלהן —
`grep` על `~/.claude/projects` לא ימצא אותן.

## שלושה ריפואים — לפי רגישות

```
~/Projects/agent-sessions            technical (ברירת מחדל)
~/Projects/agent-sessions-work       team · project-d
~/Projects/agent-sessions-personal   project-b · project-c · project-e
```

הניתוב הוא **לפי נתיב ה-workspace, לא לפי תוכן**. סוד שנשפך לסשן ב-
`project-a` יגיע ל-technical. יש `redact.ts` שמסתיר 12 סוגי מפתחות
לפני הכתיבה — אבל **אל תדפיס סודות לתמליל** מלכתחילה; הוא נסרק ומיוצא.

## תפעול

| יחידה | איפה | מתי |
|---|---|---|
| `sessions-db-maintain.timer` | מארח netcup-01 | כל 20 דק׳: ייצוא מ־`agents`, משיכה מ־mission13 ומ־violate9, גיבוי |
| `agent-sessions-health.timer` | violate9 ו־netcup-01 | לילי — השוואת המקורות שעל הדיסק למסד |
| `nightly-search-index.timer` | violate9 | 04:00 — אינדקסי Recoll של הידע והיומן |
| `recoll-full-rebuild.timer` | violate9 | 1 לחודש — `recollindex -z` |

```bash
systemctl --user list-timers | grep -E 'agent-sessions|recoll|nightly'
```

**רנבוקים:** `agents-config/agents/infra/netcup-01/sessions-db/README.md` (המסד המרכזי),
`agents-config/wiki/software/basic-memory/runbooks/agent-sessions-archive.md`
ו־`agents-config/wiki/vendors/cursor/runbooks/cursor-store-db-format.md`.
