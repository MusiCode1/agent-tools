# temp-rules

הנחיה זמנית לכל סוכני הקוד, עם מועד סיום. למשל "ב־8 השעות הקרובות משתמשים רק בספק הזה". פקודה אחת כותבת את ההנחיה ל־GitHub, מעדכנת את כל הסביבות ומדווחת איפה היא פעילה. הוק מוסר אותה לכל שיחה, חדשה או פתוחה, ומודיע כשהיא משתנה, מתבטלת או מסתיימת.

```sh
temp-rule add quiet-hours --title "בלי התראות" --for 8h \
  --overrides 30-notify --quote "בלי התראות עד הלילה" <<'TEXT'
לא שולחים התראות לטלפון, גם לא בסיום משימה.
TEXT
temp-rule extend quiet-hours --until "2026-01-31 22:00" --quote "תאריך עד עשר"
temp-rule end quiet-hours --quote "אפשר לחזור לשלוח"
temp-rule status
```

`--quote` הוא חובה: הנחיה נכתבת רק כשהמשתמש ביקש אותה, והציטוט נשמר איתה. `--only` ו־`--skip` בוחרים סביבות. קוד היציאה הוא 0 רק כשההנחיה פעילה בכל הסביבות שלה. 1 אומר שחלק מהן לא עודכנו, ו־2 שדבר לא נכתב.

## איך זה עובד

- כל הנחיה היא קובץ Markdown בתיקייה אחת ב־`main`, עם `valid_until`. הכתיבה עוברת דרך ה־API של GitHub (`gh`), ולכן היא לא נוגעת בעץ עבודה של אף סוכן.
- ההוק קורא את ההנחיות מהענף המרוחק כפי שנמשך לאחרונה (`origin/main`), ולא מהקבצים ב־checkout. לכן `git fetch` מספיק כדי להפיץ הנחיה, גם כשה־checkout מפגר או באמצע עבודה.
- ההוק בודק את השעה בעצמו. בסיום אין צורך בקומיט, וקבצים שפג תוקפם נמחקים בכתיבה הבאה.
- כל שיחה שומעת הנחיה פעם אחת. היא נמסרת שוב אחרי דחיסת הקשר ולכל תת־סוכן. שיחה ששמעה הנחיה מקבלת הודעה כשהיא משתנה או נגמרת.
- הנחיה שהגיעה באמצע תור, ליד פלט של כלי, נמסרת שוב עם ההודעה הבאה של המשתמש. במדידה עם מודל קטן חלק מהריצות התעלמו מהוראה שהופיעה רק שם.
- ההוק אינו חוסם פעולות. בתקלה הוא רושם שגיאה ביומן, והשיחה ממשיכה בלי ההודעה.

| אירוע | מה נמסר |
|---|---|
| `SessionStart` | כל ההנחיות הפעילות. ב־`resume` רק מה שהשתנה |
| `UserPromptSubmit` | מה שהשתנה מאז ההודעה הקודמת |
| `SubagentStart` | כל ההנחיות הפעילות, לתת־הסוכן |
| `PreToolUse` על `Bash` ועל כלים שמשגרים סוכנים | מה שהשתנה באמצע התור |

אותו הוק מתאים ל־Claude Code, ל־Codex ול־Cursor. ‏Cursor קורא גם את ההוקים שב־`~/.claude/settings.json`.

## התקנה

נדרשים Python 3.9 ומעלה (נבדק ב־3.13), `git`, ו־`gh` מחובר עם הרשאת כתיבה במאגר.

1. כתבו תצורה ב־`${XDG_CONFIG_HOME:-~/.config}/temp-rules/config.json`. היא יכולה להיות קישור לקובץ משותף: כל מכונה מזהה את עצמה לפי `hostname`.
2. הריצו `temp-rule install claude` בכל סביבה, וב־Codex גם `temp-rule install codex`. הפקודה מוסיפה רשומות בסוף הקובץ ושומרת גיבוי. ‏Codex מריץ הוק חדש רק אחרי אישור במסך `/hooks`.
3. קשרו את הפקודה: `ln -s /path/to/temp-rules/temp-rule ~/.local/bin/temp-rule`.

```json
{
  "timezone": "Asia/Jerusalem",
  "max_days": 14,
  "stores": {
    "own": {"github": "me/notes", "branch": "main", "dir": "rules/temporary"},
    "team": {"github": "team/docs", "branch": "main", "dir": "agents/temporary", "requests": false}
  },
  "environments": {
    "laptop": {"hostname": "laptop", "store": "own", "clone": "/home/me/notes", "tool": "/home/me/agent-tools/temp-rules", "clients": ["claude", "codex"]},
    "server": {"hostname": "server", "store": "team", "clone": "/srv/docs", "tool": "/srv/agent-tools/temp-rules", "clients": ["claude"]}
  },
  "routes": {
    "laptop": {"server": ["ssh", "-o", "BatchMode=yes", "server", "{command}"]}
  }
}
```

- `stores`: המאגרים שמחזיקים הנחיות. הנחיה לכל הסביבות נכתבת לכל מאגר שיש סביבה שקוראת אותו. `requests: false` משמיט את ציטוט המשתמש ממאגר שאחרים רואים.
- `environments`: לכל סביבה המאגר שהיא קוראת, העותק המקומי שלו, תיקיית הכלי והלקוחות שצריכים הוק.
- `routes`: איך מריצים פקודה בסביבה אחרת, לפי הסביבה שממנה יוצאים. `{command}` מוחלף בפקודה.

הנחיה מוגבלת ל־`max_days` ימים ול־1,500 תווים. מה שצריך להישאר לאורך זמן הוא כלל קבוע.

## קבצים מקומיים

| נתיב | תוכן |
|---|---|
| `~/.local/state/temp-rules/conversations/` | מה כל שיחה כבר שמעה. נמחק אחרי 30 יום |
| `~/.cache/temp-rules.jsonl` | יומן: `new`, `changed`, `repeated`, `ended`, `cancelled`, `error` |

## מבנה ובדיקות

`core.py` טהור ומחזיק את כל ההחלטות. `local.py` ו־`github.py` מבצעים קריאה וכתיבה, ו־`gate.py` ו־`temp-rule` הם נקודות הכניסה. הבדיקות משתמשות במאגרי Git זמניים ובתחליף ל־`gh`:

```sh
python3 -m unittest test_core test_flow
```
