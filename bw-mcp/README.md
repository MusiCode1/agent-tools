# Bitwarden CLI עם סשן משותף ל־MCP

הפקודה `bw-mcp-cli` מעבירה ארגומנטים ל־Bitwarden CLI ומעבירה לו את אסימון הסשן כשיש קובץ סשן קריא. `bw-mcp-unlock` פותחת את הכספת וכותבת את האסימון לקובץ בהרשאת `0600`. `bw-mcp-lock` נועלת את הכספת. הקובץ נמחק אחרי `lock` או `logout` מוצלחים דרך העטיפה.

## התקנה

נדרשים Linux, ‏Bash, ‏`systemd-ask-password` ו־Bitwarden CLI ב־`/usr/bin/bw`. משורש הריפו העתיקו את שלושת הקבצים לאותה תיקייה שמופיעה ב־`PATH`.

```bash
install -d "$HOME/.local/bin"
install -m 0700 bw-mcp/bw-mcp-cli bw-mcp/bw-mcp-unlock bw-mcp/bw-mcp-lock "$HOME/.local/bin/"
```

כדי ששרת MCP ישתמש בעטיפה, הגדירו את `BW_CLI_PATH` לנתיב המלא של `bw-mcp-cli` המותקן. הריצו את השרת ואת הפקודות תחת אותו משתמש ועם אותה תיקיית זמן ריצה.

## שימוש

אחרי כניסה לחשבון ב־Bitwarden CLI, פתחו את הכספת ידנית בטרמינל עם `bw-mcp-unlock` והזינו את סיסמת האב בהנחיה של `systemd-ask-password`. אפשר לבדוק את מצב הכספת עם `bw-mcp-cli status` ולנעול אותה במפורש עם `bw-mcp-lock`.

קובץ הסשן נשמר ב־`$XDG_RUNTIME_DIR/bitwarden-mcp/session`. אם `XDG_RUNTIME_DIR` אינו מוגדר או ריק, משתמשים ב־`/run/user/<uid>/bitwarden-mcp/session`. תהליכים שרצים תחת אותו משתמש ויכולים לקרוא את הקובץ יכולים להשתמש בסשן. כשקובץ הסשן נעלם, פתחו את הכספת מחדש בטרמינל.
