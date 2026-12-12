# remote-test

`remote-test` מעביר קומיט ל־runner ומריץ עליו פקודה בתור `heavy-run`. הכלי עומד בפני עצמו, כדי שהפעלת התור המקומי תישאר מפורשת באותה צורה בכל ריפו.

```bash
# משורש worktree נקי בריפו שמוגדר לעבודה מול ה-runner
remote-test --label backend-suite -- bun run test packages/backend
remote-test status
```

הלקוח דורש `HEAD` מקומט ו־worktree נקי, כולל קבצים לא מנוהלים שאינם ignored. הוא מדפיס את פקודות ה־`git push` וה־`ssh` לפני הביצוע, עם quoting שמתאים להדבקה ל־shell. ה־push מכוון לענף `refs/heads/rt/<worktree-id>` נפרד לכל worktree ומציין את ה־SHA שנמדד לפני ה־push. אותו SHA משמש גם ב־SSH. דחיפת הקלט ל־runner משתמשת ב־`--no-verify` כדי למנוע הפעלה מקומית של סוויטות או typecheck דרך ה־`pre-push`. בדחיפות רגילות ה־hooks של Git חלים כרגיל.

ה־runner יוצר תיקייה נפרדת לכל הרצה עבור עותק הקוד, התלויות המקומיות
ו־`TMPDIR`. הוא מתקין תלויות Bun מהמטמון המשותף כאשר יש lockfile.
הפקודה מקבלת את ה־stdin המקומי, וה־stdout וה־stderr חוזרים תוך כדי הריצה.
את התוצרים שנחוצים בהמשך מעבירים ליעדם כחלק מהפקודה המרוחקת, לפני שהיא מסתיימת.

אחרי הצלחה או כשל ה־runner מפנה את תיקיית ההרצה לפני שליחת הודעת הסיום.
אם נותר תהליך עם נעילת ההרצה, הניקוי נדחה עד להרצה הבאה שבה הנעילה פנויה.
הרצה חדשה אוספת באותו אופן שאריות מקריסה, ויכולה לרוץ לצד הרצה אחרת.
מראת Git ומטמון החבילות משותפים להרצות.

- אם ה־worktree מלוכלך, הלקוח מחזיר 2 ומציג הודעה לקמט תחילה.
- כשל ב־push, ב־SSH או בהכנת ה־checkout מחזיר 3 עם הודעת השגיאה המקורית.
- כשל בבדיקה מחזיר את הקוד שלה, לרבות 3 או 255, גם כשהניקוי נדחה.
- אם הבדיקה הצליחה אבל הניקוי לא הושלם, הלקוח מדווח על שני המצבים ומחזיר 3.

## התקנה

```bash
install -Dm755 remote-test/remote-test ~/.local/bin/remote-test
git remote add runner heavy-run-runner:drive-coding.git
```

בעת שדרוג מתקינים תחילה את צד השרת, שמקבל גם את פקודת ההרצה מהלקוח הקודם. נדרש יעד SSH בשם `heavy-run-runner` שמפעיל את `remote-test/runner` כפקודה כפויה עם Git, Bun ו־`heavy-run` ב־PATH. ה־runner דורש מראת Git bare ב־`~/.cache/heavy-run/remote-test/drive-coding.git` עם הרשאות כתיבה למשתמש ההרצה. הגדר במראה pre-receive hook שמאפשר עדכונים רק ב־`refs/heads/rt/<worktree-id>`. השתמש בחשבון runner מבודד עבור קוד בדיקות שמורשה לרוץ בו. אפשר לאמת את החיבור עם `remote-test status`.

## בדיקות

```bash
python3 -m unittest discover -s remote-test -p 'test_*.py'
```
