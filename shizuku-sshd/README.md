# shizuku-sshd

שרת SSH קל־משקל וסטטי (`dropbear`, ‏`aarch64-linux-musl`, ~380 KB) שרץ על Android ללא root תחת `uid 2000` (`shell`) — ומופעל אוטומטית דרך **סקריפטים להפעלה ול־Watchdog** של Shizuku+ (או מ־ADB).

## למה זה קיים

- **משאבים מזעריים:** תהליך C יחיד (~260 KB PSS, ~90 KB זיכרון פרטי, 0.0% CPU במנוחה, אפס wakelocks) — בלי להחזיק את אפליקציית Termux או את ה־JVM שלה ברקע.
- **עמידות להקפאת אפליקציות:** רץ ב־cgroup של `shell` (`PPID=1`), ולא מוקפא או נהרג כמו אפליקציית משתמש ברקע.
- **גישת `uid 2000` ישירה:** כל חיבור SSH נכנס ישירות כ־`shell` (`pm`, `dumpsys`, `content`, `settings`, `input`, `screencap`), וגם מאפשר הרצה לפי דרישה בתוך אפליקציה `debuggable` דרך `run-as` (למשל `run-as com.termux ...`).
- **אימות מפתח בלבד:** אימות סיסמה מבוטל בזמן קומפילציה (`DROPBEAR_SVR_PASSWORD_AUTH 0`), התחברות `root` חסומה (`-w`), ונדרש מפתח ציבורי ב־`.ssh/authorized_keys` (הרשאות `700`/`600`).
- **תמיכה מלאה:** פקודות לא־אינטראקטיביות, PTY אינטראקטיבי (`/dev/pts/*`), ‏`scp -O`, ו־SSH port forwarding (`-L`/`-R`).

## קבצים

| נתיב | תפקיד |
|---|---|
| `Dockerfile` | בנייה חוזרת של בינארי סטטי `aarch64-linux-musl` עם `zig cc` בתוך `alpine:edge` |
| `localoptions.h` | הגדרות הידור ל־Dropbear (ללא סיסמה, ללא syslog, ‏`DEFAULT_PATH` של Android) |
| `patches/android-nonroot.patch` | טלאי מינימלי ל־Android ללא `/etc/passwd` ו־`/etc/shells`, דילוג על `pty_setowner` כ־non-root, וסגירת FDs ירושים מ־`ShizukuRemoteProcess` |
| `device/start.sh`, `device/stop.sh` | הפעלה אידמפוטנטית ועצירה נקייה על המכשיר תחת `/data/local/tmp/shizuku-sshd` |
| `scripts/build.sh` | מריץ את הבנייה ב־Docker ומוציא את `dist/dropbearmulti` |
| `scripts/deploy.sh` | פורס את הבינארי, הסקריפטים ומפתחות ה־SSH אל המכשיר דרך ADB (ומריץ בדיקת הפעלה) |

## שימוש

### 1. בנייה (דורש Docker)

```bash
./scripts/build.sh
# תוצר: dist/dropbearmulti (ELF 64-bit ARM aarch64, statically linked, stripped)
```

### 2. פריסה למכשיר (דרך ADB)

```bash
./scripts/deploy.sh --serial <adb-serial> --pubkey ~/.ssh/id_ed25519.pub
# אופציונלי: יבוא מפתחות מורשים שכבר קיימים ב-Termux (בבניית GitHub debuggable):
./scripts/deploy.sh --serial <adb-serial> --pubkey ~/.ssh/id_ed25519.pub --import-termux-keys
```

### 3. התחברות

```bash
ssh -p 2222 shell@<device-ip>
# העתקת קובץ (פרוטוקול SCP קלאסי):
scp -O -P 2222 local.txt shell@<device-ip>:/data/local/tmp/
```

### 4. הפעלה אוטומטית ב־Shizuku+

ב־Shizuku+: **הגדרות ← הפעלה והתנהגות ← סקריפטים להפעלה ול־Watchdog** ← הוספת סקריפט עם הפעלה אוטומטית:

```sh
/data/local/tmp/shizuku-sshd/start.sh
```

הסקריפט אידמפוטנטי (אם השרת כבר רץ הוא יוצא מיד עם קוד 0), ו־`dropbear` סוגר FDs ירושים לפני הפעלה כך שהפקודה חוזרת מיד בלי לחכות ל־timeout של Shizuku+.

### תצורה אופציונלית על המכשיר

אפשר ליצור `/data/local/tmp/shizuku-sshd/config.env` כדי לשנות פורט, כתובת האזנה או שם משתמש:

```sh
PORT=2222
BIND=100.x.y.z          # אופציונלי: הגבלה לממשק יחיד (למשל כתובת VPN); ריק = כל הממשקים
SHIZUKU_SSH_USER=shell
```
