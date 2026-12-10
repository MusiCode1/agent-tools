"""What a git-sync result means for the person who ran it, and what to do next.

git_sync.py reports a stable `reason`; this module turns it into Hebrew text. Every reason that
git_sync.py can raise has an entry here (test_explain.py checks it).
"""
from __future__ import annotations

MANUAL = "צריך למזג ידנית."
PROFILE = "הפרופיל אינו תקין ({reason})."
NOTES_ONLY = "הסנכרון מעביר ומוחק רק פתקי md ב־library וב־wiki."
MAX_PROBLEMS = 20
MAX_LISTED = 10
# git status codes, for the few that reach a person.
CHANGES = {" D": "נמחק", " T": "סוג הקובץ השתנה", " A": "נוסף", "UU": "התנגשות"}
KEPT = {
    "edited_remotely": "לא נמחק, כי בינתיים נערך בשרת: {path}",
    "moved_remotely": "לא נמחק, כי בינתיים הועבר בשרת: {path}",
    "deleted_remotely": "נמחק בשרת, אבל נשמר כי העברת אותו: {path}",
}

REASONS = {
    # The state of the working copy.
    "staged_changes": "יש שינויים אחרי git add שעוד לא נכנסו לקומיט. לקמט אותם או להוציא אותם, ולהריץ שוב.",
    "git_operation_in_progress": "פעולת git אחרת לא הסתיימה ({operation}). לסיים או לבטל אותה, ולהריץ שוב.",
    "wrong_branch": "העותק נמצא על ענף אחר: {branch}. לעבור לענף שבפרופיל ולהריץ שוב.",
    "not_repository_root": "התיקייה שבפרופיל אינה שורש של ריפו.",
    "remote_identity_changed": "כתובת השרת אינה זו שבפרופיל. לבדוק עם: git remote -v",
    "missing_git_identity": "ל־git לא מוגדרים שם ומייל. להגדיר עם: {fix}",
    "sparse_checkout_unsupported": "העותק חלקי (sparse checkout), והכלי אינו תומך בזה.",
    "knowledge_contract_missing": "חסרים בעותק קובצי הבדיקה של מאגר הידע.",
    "insecure_state_directory": "תיקיית המצב פתוחה למשתמשים אחרים. לתקן עם chmod 700.",
    "sync_already_running": "סנכרון אחר כבר רץ. לחכות שיסתיים.",
    # Local files.
    "unsupported_local_change": "שינוי שהסנכרון לא מטפל בו ({change_text}): {path}\n" + NOTES_ONLY
                                + "\nלהחזיר את הקובץ עם git restore, או לדחוף את השינוי הזה ב־git בעצמך.",
    "many_deletions": "{count} פתקים נמחקו בבת אחת, וזה יותר מדי כדי להניח שזה מכוון.\n"
                      "אם זה מכוון, להריץ שוב עם --allow-deletions. אם לא, להחזיר אותם עם git restore.",
    "protected_local_change": "השתנה קובץ שאינו פתק: {path}\nלקמט אותו ידנית או לבטל את השינוי.",
    "unsupported_file_type": "לא קובץ רגיל: {path}",
    "executable_note": "הפתק מסומן כקובץ הרצה: {path}\nלתקן עם chmod -x.",
    "binary_note": "הקובץ אינו טקסט: {path}",
    "symlink_path": "הנתיב עובר דרך קישור סימבולי: {path}",
    "path_outside_repository": "הנתיב יוצא מהריפו: {path}",
    "invalid_path": "נתיב לא תקין: {path}",
    "editing_not_quiet": "הפתק נערך ממש עכשיו: {path}\nלחכות כמה שניות ולהריץ שוב.",
    "worktree_changed": "קבצים השתנו תוך כדי הסנכרון. לעצור את העריכה ולהריץ שוב.",
    "index_changed": "תהליך אחר הריץ git add תוך כדי הסנכרון. להריץ שוב.",
    "exclusive_paused_editor_required": "הפרופיל אינו מסומן exclusive_worktree, או שחסר הדגל --editor-paused.",
    # Content checks.
    "validation_failed": "בדיקת התוכן נכשלה ({command}).",
    "generated_output_failed": "בניית ההנחיות של המכונה {machine} נכשלה.",
    "generation_contract_changed": "מבנה התוצרים במאגר השתנה, והכלי צריך עדכון.",
    "unexpected_generated_change": "בניית האינדקסים שינתה קובץ לא צפוי.",
    "unexpected_staging": "התוכן שהוכן לקומיט שונה ממה שנבדק. להריץ שוב.",
    "unexpected_commit": "הקומיט יצא שונה ממה שנבדק. ייתכן ש־hook שינה אותו.",
    # Merging.
    "parallel_rename": "קובץ ששינית כאן הועבר בשרת למקום אחר:\n{path}\n" + MANUAL,
    "parallel_folder_move": "התיקייה של פתק חדש שלך הועברה בשרת.\nהפתק: {note}\nההעברה: {path}\n" + MANUAL,
    "local_deletion_or_rename": "קומיט מקומי מחק או העביר קובץ שאינו פתק: {path}\n" + NOTES_ONLY
                                + "\nאת השינוי הזה צריך לדחוף ב־git בעצמך.",
    "rename_conflict": "אותו פתק הועבר כאן ובשרת לשני מקומות שונים.\nהפתק: {path}\nכאן: {here}\nבשרת: {there}\n"
                       "כדי להמשיך, להעביר אותו גם כאן ל־{there}, או להחליט אחרת ולהריץ שוב.",
    "move_collision": "העברת פתק ל־{path}, ובשרת כבר יש שם קובץ אחר.\nלהעביר אותו כאן לשם אחר ולהריץ שוב.",
    "structural_conflict": "הקובץ השתנה גם כאן וגם בשרת, ואי אפשר לשלב לבד: {path}\n" + MANUAL,
    "protected_parallel_edit": "קובץ שאינו פתק השתנה גם כאן וגם בשרת: {path}\n" + MANUAL,
    "binary_conflict": "קובץ שאינו טקסט השתנה גם כאן וגם בשרת: {path}\n" + MANUAL,
    "text_merge_failed": "שילוב הגרסאות של הקובץ נכשל: {path}\n" + MANUAL,
    "merge_failed": "המיזוג עם השרת נכשל. " + MANUAL,
    "merge_did_not_preserve_content": "המיזוג היה מאבד שורות, ולכן נעצר: {path}\n" + MANUAL,
    "unhandled_conflict": "התנגשות שאי אפשר לפתור לבד: {paths}\n" + MANUAL,
    "unresolved_index": "נשארה התנגשות לא פתורה. " + MANUAL,
    "ambiguous_merge_base": "ההיסטוריה המקומית והמרוחקת מפוצלות באופן שהכלי לא מטפל בו. " + MANUAL,
    "conflict_copy_collision": "כבר קיים עותק התנגשות עם תוכן אחר: {path}",
    "conflict_metadata_missing": "אי אפשר ליצור עותק התנגשות, כי לפתק אין כותרת: {path}",
    "conflict_metadata_invalid": "אי אפשר ליצור עותק התנגשות, כי כותרת הפתק אינה תקינה: {path}",
    # The network and git itself.
    "fetch_failed": "לא הצלחתי להביא עדכונים מהשרת. לבדוק את הרשת ואת ההרשאה, ולהריץ שוב.",
    "push_not_accepted": "השרת לא קיבל את הדחיפה. להריץ שוב.",
    "command_timeout": "הפקודה {command} לא הסתיימה בזמן. להריץ שוב.",
    "git_failed": "הפקודה git {command} נכשלה (קוד {returncode}).",
    # mirror and append modes.
    "dirty": "במראה יש שינויים מקומיים, ולכן היא לא עודכנה.",
    "diverged": "במראה יש {ahead} קומיטים שאינם בשרת, ולכן היא לא עודכנה.",
    "pending_not_movable": "אי אפשר להעביר את קובץ הממתינים ({detail}).",
    "invalid_json_line": "שורה {line} בקובץ הממתינים אינה JSON תקין.",
    "commit_failed": "הקומיט נכשל, כנראה בגלל hook.",
    # The profile.
    **dict.fromkeys(("invalid_identifier", "missing_remote_identity", "invalid_branch", "invalid_limits",
                     "invalid_quiet_window", "invalid_mode", "wrong_mode", "missing_commit_message",
                     "state_must_be_outside_worktree", "state_must_be_outside_gitdir",
                     "pending_must_be_outside_worktree", "protected_root", "invalid_extra_note"), PROFILE),
    "run_interrupted": "הסנכרון בוטל.",
}


class Fields(dict):
    def __missing__(self, key):
        return "?"


def problem_lines(problem):
    """One content problem: its code, the file, whose it is, what is wrong and how to fix it."""
    lines = [f"[{problem.get('code', '?')}]  {problem.get('path', '')}".rstrip()]
    mine = problem.get("mine")
    message = problem.get("message", "")
    if mine is False:
        # Not this person's to fix here, so without the paste-in fix.
        return lines + ["  לא מהשינויים שלך: הקובץ כבר היה בריפו.", "  " + message.rstrip(":")]
    if problem.get("header_added"):
        # The sync wrote the template into the note: nothing to paste, only the title to fill in.
        return lines + ["  פתק שלך. הוספתי בראשו תבנית כותרת. " + (
            "נשאר למלא בה את title (ב־Obsidian: בחלונית Properties) ולהריץ שוב." if problem.get("code") == "missing_title"
            else message)]
    lines.append("  " + ("פתק שלך. " if mine else "") + message)
    # Not indented: it is copied into the note, where a header must start at the first column.
    return lines + problem.get("fix", "").splitlines()


def validation_lines(result):
    problems = sorted(result["problems"], key=lambda p: p.get("mine") is False)
    files = len({p.get("path") for p in problems})
    lines = ["✗ הסנכרון נעצר: " + ("קובץ אחד לא עבר בדיקה." if files == 1 else f"{files} קבצים לא עברו בדיקה.")]
    lines += state_lines(result)
    for problem in problems[:MAX_PROBLEMS]:
        lines += ["", *problem_lines(problem)]
    if len(problems) > MAX_PROBLEMS:
        lines += ["", f"ועוד {len(problems) - MAX_PROBLEMS}."]
    if all(p.get("mine") is False for p in problems):
        lines += ["", "אין לך מה לתקן בפתקים שלך. אחרי שהקבצים האלה יתוקנו בשרת, להריץ שוב."]
    return lines


def state_lines(result):
    if "saved_locally" not in result:
        return []
    return ["  הפתקים שלך נשמרו במכשיר הזה, אבל עוד לא נדחפו." if result["saved_locally"]
            else "  לא נדחף כלום, והפתקים שלך במקומם."]


def failure(result, detail=""):
    """The text for a stopped run. `detail` describes an unexpected exception."""
    reason = result.get("reason", "")
    if result.get("problems"):
        lines = validation_lines(result)
    else:
        if reason in REASONS:
            change = result.get("change", "")
            text = REASONS[reason].format_map(Fields({**result, "paths": ", ".join(result.get("paths", [])),
                                                      "change_text": CHANGES.get(change, change.strip())}))
        else:
            text = f"שגיאה לא צפויה: {detail or reason}"
        head, *rest = text.splitlines()
        lines = ["✗ הסנכרון נעצר: " + head, *("  " + line for line in rest), *state_lines(result)]
        for change in result.get("changes", []):
            lines.append("  " + str(change.get("path", "")))
        if result.get("output"):
            lines += ["", *("  " + line for line in result["output"].splitlines())]
    lines += ["", f"קוד: {reason}" + (f" · יומן הריצה: {result['recovery']}" if result.get("recovery") else "")]
    return "\n".join(lines)


def listed(paths):
    shown = ["  " + path for path in paths[:MAX_LISTED]]
    return shown + ([f"  ועוד {len(paths) - MAX_LISTED}."] if len(paths) > MAX_LISTED else [])


def moves_lines(result):
    """What a sync did with local moves and deletions."""
    lines = listed([f"הועבר: {m['from']} → {m['to']}" for m in result.get("moved", [])])
    lines += listed(["נמחק: " + path for path in result.get("deleted", [])])
    lines += ["  " + KEPT.get(k.get("why"), "נשמר: {path}").format_map(Fields(k)) for k in result.get("kept", [])]
    lines += ["  נוספה כותרת: " + h["path"] + (f" (title: {h['title']})" if h.get("title") else "")
              for h in result.get("headers", [])]
    relinked = result.get("relinked", [])
    if relinked:
        lines.append("  עודכנו קישורים בקובץ אחד: " + relinked[0] if len(relinked) == 1 else
                     f"  עודכנו קישורים ב־{len(relinked)} קבצים.")
    broken = result.get("broken_links", [])
    if broken:
        lines += ["  ⚠ קישורים לפתק שנמחק:", *("  " + x for x in listed([f"{b['path']} → {b['target']}" for b in broken]))]
    return lines


def success(result):
    status, pushed = result.get("status"), result.get("pushed_commits", 0)
    if status == "copies_created":
        return "\n".join(["✓ מסונכרן. אותו פתק נערך גם כאן וגם בשרת, ולכן נשמר עותק נוסף:",
                          *("  " + path for path in result["copies"]), *moves_lines(result)])
    return "\n".join([first_line(result, status, pushed), *moves_lines(result)])


def first_line(result, status, pushed):
    return {
        "synced": "✓ מסונכרן. " + ("לא היה מה לדחוף." if not pushed else
                                    "נדחף קומיט אחד." if pushed == 1 else f"נדחפו {pushed} קומיטים."),
        "local_changes_pending": "✓ מסונכרן, אבל פתק השתנה תוך כדי. להריץ שוב.",
        "up_to_date": "✓ המראה מעודכנת.",
        "updated": f"✓ המראה עודכנה ב־{result.get('pulled_commits', 0)} קומיטים.",
        "nothing_pending": "✓ אין שורות ממתינות.",
        "already_present": "✓ כל השורות הממתינות כבר בשרת.",
        "pushed": f"✓ נדחפו {result.get('lines', 0)} שורות.",
    }.get(status, f"✓ {status}")
