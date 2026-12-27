# agent-tools

מונוריפו של **תשתית-הכלים לסוכני-קוד** (קוד/קונפיג בלבד — בלי דאטה).

## רכיבים
| תיקייה | מה |
|---|---|
| `agent-sessions-export/` | כלי שמירת/ייצוא סשני-סוכן (Cursor/opencode → Markdown+meta) |
| `agents-kb-tools/` | כלי בסיס-הידע (`kb-build-agents`, `kb-wiki-index`, `kb-hygiene`…) |
| `linux-gui/` | קונטיינר דפדפן (webtop+Chrome+playwright-cli) |
| `android-unlock/` | הזנת תבנית/PIN/סיסמה למכשיר אנדרואיד מרוחק — TS/Bun, SSH או ADB, מסלול עץ-נגישות (קרדנציאל מביטוורדן או ישיר) |
| [`shizuku-sshd/`](shizuku-sshd/README.md) | שרת SSH סטטי וקל־משקל (`dropbear`, ‏`aarch64`) שרץ על Android תחת `uid 2000` דרך Shizuku+ בלי Termux ברקע |
| [`bw-mcp/`](bw-mcp/README.md) | עטיפת Bitwarden CLI ופקודות לפתיחה ונעילה של סשן משותף עם MCP |
| [`sessions-scrub/`](sessions-scrub/README.md) | הסתרת סודות שכבר נמצאים במסד הסשנים, עם דוח בלי ערכים והמלצה על מפתחות להחלפה |
| `ask/` | חיפוש מאוחד בכל מאגרי הידע, עם הקשר סביב המילה (`ask "מונח"`) |
| [`ask-web/`](ask-web/README.md) | דף חיפוש פרטי לבני אדם מעל `ask`: הודעות, יומן, מסמכים ושיחות עם סוכנים |
| [`ask-ts/`](ask-ts/README.md) | מימוש נייטיבי ללא Python של `ask` ו־`ask-web` (`scriptc` + `Bun 1.5 AOT` + עובד Recoll ב־C++), כולל תמונת GHCR ו־Releases ל־Linux |
| `comms-index/` | אינדקס מקומי להודעות אישיות (ווטסאפ, SMS מארכיון על הטלפון) עבור `ask --comms` — מפורש בלבד |
| [`chat-listen/`](chat-listen/README.md) | רישום שיחה של T3 Code להודעות של שיחת ווטסאפ: הודעה חדשה מעירה את הסוכן, והוא יכול לענות |
| [`agent-hooks/`](agent-hooks/README.md) | מריץ הוקים נייטיבי ומודולרי ב־TypeScript + `scriptc` עבור Claude Code, Codex ו־Cursor (מאחד `kill-by-name`, `rule-trigger`, `drive-coding-state` ו־`temp-rules` בבינארי אחד) |
| `drive-coding-hooks/` | הוקים לסוכן שמפעיל סוכנים אחרים דרך drive-coding — בדיקת מצב ההרשאות של צאצא לפני שליחת פרומפט |
| `reply-language-gate/` | הוק Stop ל-Claude Code לבדיקת שפת התשובה, עם חריגים לפי סשן |
| [`temp-rules/`](temp-rules/README.md) | הנחיות זמניות לכל הסוכנים, עם מועד סיום: פקודה אחת מפיצה דרך GitHub, והוק מוסר אותן לשיחות חדשות ופתוחות |
| `heavy-run/` | תור למכונה, תקרת זיכרון וסביבה נקייה לפקודות כבדות שסוכנים מריצים במקביל (טסטים, build, מדידות) |
| [`work-hours/`](work-hours/README.md) | חישוב שעות עבודה מההודעות שכתבת לסוכנים, השוואה לגיליון נוכחות והצעת שורות חסרות. לא כותב לגיליון |
| [`knowledge-sleep/`](knowledge-sleep/README.md) | תהליך לילי שלומד מחיפושי `ask` של סוכנים ומציע תיקונים למאגר הידע, בלי לשנות אותו |
| `git-sync/` | סנכרון Git מפורש בשלושה מצבים: פתקים בעץ בלעדי, מראה לקריאה בלבד (fast-forward בלבד), ויומן append-only שנדחף דרך worktree פרטי — ושומר קומיט לעץ מראה |
| `recoll/` | מסנני Recoll לשימוש חוזר ותצלומי תצורה ישנים; תצורת אינדקס של פריסה מסוימת נשמרת לצד מבנה התוכן שלה |
| `prompts/` | פרומפטים משותפים לסוכנים, גנריים לכל מכונה; כל פרומפט בתיקייה משלו עם README |

## איך הם מתחברים
נכון ל־2026-11-05, `agent-sessions-export` יכול לעדכן מסד SQLite ו־`ask`
קורא ממנו סשנים ישירות. Recoll מאנדקס מסמכי ידע בנפרד. קובצי
`recoll.conf.canonical`, ‏`fields` ו־`recoll-sessions.conf` שבתיקיית
`recoll/` אינם מותקנים אוטומטית; הם מתעדים תצורות קודמות. בפריסה חדשה
יש לבחור תצורה לצד מאגר התוכן ולבדוק שדות, שורשי סריקה והחרגות.
`linux-gui` הוא הדפדפן לאוטומציה ולאימות.

**בלי דאטה:** אינדקסי recoll (`xapiandb`), קובצי-סשן שיוצאו, ומאגרי-זיכרון —
חיים במקומם (ריפו-דאטה / מקומי), לא כאן.

## תחזוקה
כל רכיב עצמאי בתת-התיקייה שלו.
