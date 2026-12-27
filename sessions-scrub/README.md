# sessions-scrub

הסתרת סודות שכבר נמצאים במסד הסשנים של `agent-sessions-export`: טוקנים, מפתחות
וסיסמאות שנכנסו לתמלילים לפני שכללי ההסתרה ידעו לתפוס אותם.

הכלל הוא אחד: **אותה פונקציית `redact` שהייצוא מריץ לפני הכתיבה**
(`../agent-sessions-export/redact.ts`). הכלי מריץ אותה על מה שכבר במסד, ולכן
ייצוא חוזר של סשן שנוקה מפיק בדיוק את אותן שורות ואינו יוצר כפילויות.

## פקודות

```bash
bun scrub.ts scan  [--db PATH] [--out FILE] [--gitleaks] [--no-heavy]
bun scrub.ts apply [--db PATH] [--out FILE] [--no-heavy]                       # ריצת ניסיון
bun scrub.ts apply [--db PATH] --apply [--writers-stopped] [--optimize-fts] [--vacuum]
```

- **בחירת המסד** זהה לייצוא: `--db`, ‏`SESSIONS_DB_URL`, ‏`AGENT_SESSIONS_DB`, או `db_path`
  בקונפיג. בארכיוני שרת ישנים ניתן לקרוא `heavy` מה־namespace הנפרד באמצעות `SESSIONS_DB_HEAVY_URL`.
- **הדוח** נכתב ל־`~/.local/state/sessions-scrub/` (הרשאות 600; משתנה `SESSIONS_SCRUB_STATE`
  לשינוי). אין בו ערכים, רק ספירות לפי כלל, שדה ומכונה, רשימת סשנים מושפעים,
  וטביעות (8 תווים מ־sha256) לטוקנים אקראיים. טביעה שמופיעה בכמה סשנים או מכונות
  היא המועמדת הראשונה להחלפה. לסיסמאות אין טביעה.
- **`--gitleaks`** מעביר את הטקסט, אחרי ההסתרה, דרך `gitleaks stdin --redact`, ומדווח
  רק מה שהכללים שלנו פספסו, לפי כלל של gitleaks. משמש למציאת כללים חסרים.

## מה `apply --apply` עושה

לכל הודעה שנמצא בה סוד:

1. מחשב את הטקסט החדש ואת המזהה החדש (`message-id.ts`). המיקום בסשן אינו שמור
   במסד, ולכן משחזרים אותו כך שהמזהה הישן מתקבל בדיוק; אם זה לא מצליח, הטקסט
   מנוקה והמזהה נשאר (`id_unresolved` בדוח).
2. אם מזהה חדש כבר קיים, כלומר ייצוא חוזר כבר הכניס את הגרסה הנקייה, השורה הישנה
   נמחקת.
3. אחרת: מחיקה מ־FTS עם הטקסט הישן, עדכון `text`, ‏`content_hash`, ‏`id`, ‏`extra`
   (ו־`heavy` במסד מקומי) ו־`updated_at`, והכנסה מחדש לאינדקסי ה־FTS שבהם ההודעה הופיעה.
4. בשרת: שלב נפרד עובר על כל `message_heavy`, מנקה ומעביר למזהה החדש לפי יומן
   ההעברות (`journal-*.jsonl` בתיקיית המצב). אפשר להריץ שוב אחרי הפסקה.
5. כותרת ו־`meta` של סשנים מנוקים במקום.

`--optimize-fts` בונה מחדש את אינדקס החיפוש, כדי שגם trigrams של הערך הישן ייעלמו.
במסד מקומי הכלי מפעיל `secure_delete`, ובסוף `wal_checkpoint(TRUNCATE)`, ועם `--vacuum`
גם `VACUUM`.

## תנאים לכתיבה

- במסד מקומי: נעילת הכותב של הייצוא (`acquireWriterLock`).
- בשרת: `--writers-stopped` חובה. לפני ההרצה מכבים את טיימרי הכתיבה ולוקחים גיבוי,
  לפי נוהל המסד המרכזי. הכלי מסרב לרוץ כשיש קבלות `pending_heavy` פתוחות.
- **סדר הפריסה אינו קריטי:** ייצוא עם הכללים החדשים לפני הניקוי יוצר שורות כפולות,
  והניקוי מסיר את הישנות (שלב 2).

## מצאי ומאגר סודות מתים

אחרי הניקוי צריך לדעת מה להחליף, ואחרי ההחלפה צריך שהסודות שטופלו לא יחזרו לרשימה.

```bash
bun dead.ts init-key                                    # פעם אחת; לגבות את המפתח
bun inventory.ts collect --out inv.json --git ARCHIVE.git --registry dead.jsonl --bitwarden --disk-local violate9
bun inventory.ts collect --out inv.json --from-db --registry dead.jsonl          # מהמסד, לפני ניקוי
bun inventory.ts collect --out inv.json --files ~/.claude/projects --machine violate9
bun inventory.ts render inv.json מצאי.md --title "מצאי סודות להחלפה" [--not-machines X]
bun dead.ts add --registry dead.jsonl --label "בוט pingme" --status revoked --evidence "getMe מחזיר 401" < value
bun dead.ts check --registry dead.jsonl < value
```

- **המאגר** הוא JSONL בלי ערכים. כל ערך נשמר כ־HMAC-SHA256 עם מפתח מקומי
  (`~/.config/sessions-scrub/hmac.key`, או `SESSIONS_SCRUB_KEY_FILE`). גם לטוקנים: טביעה של 8
  תווים מספיקה לזיהוי בדוח, אבל לא כדי לקבוע שסוד מת, כי התנגשות תסתיר סוד חי. ולסיסמאות, כי
  hash פשוט של סיסמה חלשה ניתן לניחוש והיא עשויה לשמש במקום אחר.
- **סטטוסים:** `revoked` (בוטל אצל הספק, אומת), `expired`, `example` (ערך דוגמה), `accepted`
  (הוחלט להשאיר, עם סיבה ב־`evidence`).
- **הערך תמיד ב־stdin**, כדי שלא יופיע בשורת פקודה, ב־`ps` או בתמליל.
- **שימוש במכונה אחרת:** `bun dead.ts disk-hashes` שם, עם אותו מפתח, מדפיס `hash\tpath` לכל מילה
  בקובצי ההגדרות. את הפלט מעבירים ל־`collect --disk-hashes FILE:MACHINE`.
- המצאי מקבל את הערכים דרך `detectSecrets` של `redact.ts`, שמחזיר אותם רק לקורא הזה ואינו משנה
  את הפלט של `redact`. ההקשר בדוח נבנה אחרי שכל ערך הוחלף בממלא מקום, כך שחלון שנחתך באמצע
  ערך אינו חושף חלק ממנו.

## מה הכלי אינו מכסה

קובצי המקור של ה־CLI (JSONL של Claude ו־Codex, ‏`~/.codex/*.sqlite`, ‏`store.db` של
Cursor), גיבויים, צילומי מערכת קבצים וריפואי ארכיון ב־Git. העתקים שם נשארים עד
שמטפלים בהם בנפרד. הכלי גם אינו מחליף אישורים, רק מדווח מה כדאי להחליף.

## בדיקות

```bash
bun test ../agent-sessions-export/redact.test.ts ./scrub.test.ts ./dead.test.ts
```

`scrub.test.ts` בונה מסד מקומי בעזרת `SessionsDb` של הייצוא, עם ערכים סינתטיים,
ובודק: סריקה בלי כתיבה ובלי ערכים, ניקוי של כל העותקים כולל FTS, ‏`integrity-check`,
הרצה חוזרת בלי שינוי, וייצוא חוזר בלי כפילויות.
