"""Word matching and context windows shared by sessions and comms."""
import re

HEB = "\u05d0-\u05ea"
WORDCH = "\\w\u0590-\u05ff"          # אות לצורך גבול-מילה, כולל ניקוד וטעמים
HEB_PREFIX = "[ובהלמשכ]{0,3}"        # ו/ה/ב/ל/מ/ש/כ נצמדות למילה, גם בצירופים (וכש, שב, מה)
FTS_OPS = {"AND", "OR", "NOT", "NEAR"}


def term_parts(term):
    """מונח → חלקים לסינון. ביטוי במרכאות הוא חלק אחד; כל מילה אחרת חלק משלה.

    🛑 תחביר FTS (מרכאות, סוגריים, AND/OR/NOT) אינו טקסט: גרסה קודמת חיפשה את תו
    המרכאה עצמו, ו-'"worktree prune"' השאיר 5 תוצאות מתוך 674.
    """
    parts = [p.split() for p in re.findall(r'"([^"]*)"', term) if p.split()]
    rest = re.sub(r'"[^"]*"', " ", term).replace('"', " ")
    parts += [[w] for w in (t.strip("()") for t in rest.split()) if w and w not in FTS_OPS]
    return parts


def part_re(words, whole_word=True):
    """חלק → regex. מילה שלמה, ולפני מילה עברית מותרות תחיליות.

    🔑 בעברית ו/ה/ב/ל/מ/ש/כ נצמדות למילה: "פגישה" צריך למצוא גם "בפגישה". גבול-מילה
    קשיח זרק אותן — נמדד: ‏29 מתוך 40 תוצאות על "פגישה" נעלמו. כוכבית בסוף = בלי
    גבול מימין. whole_word=False: רצף התווים בלבד, למרכוז הקטע.
    """
    star = words[-1].endswith("*")
    words = [w.strip("*") for w in words if w.strip("*")]
    if not words:
        return None
    body = r"\s+".join(re.escape(w) for w in words)
    if not whole_word:
        return re.compile(body, re.I)
    lead = HEB_PREFIX if re.match(f"[{HEB}]", words[0]) else ""
    tail = "" if star else f"(?![{WORDCH}])"
    return re.compile(f"(?<![{WORDCH}]){lead}{body}{tail}", re.I)


def word_filter(term, need_all):
    """פרדיקט מילה-שלמה. need_all: כל החלקים בטקסט (הודעה שלמה); אחרת די באחד —
    קטע מתוך שיחה ארוכה אינו מכיל בהכרח את כל המילים."""
    regs = [r for r in (part_re(p) for p in term_parts(term)) if r]
    if not regs:
        return None
    if not need_all or re.search(r"\b(OR|NOT)\b", term):
        return lambda text: any(r.search(text) for r in regs)
    return lambda text: all(r.search(text) for r in regs)


def window(text, regs, ctx):
    """קטע של ctx מילים מכל צד סביב ההתאמה הראשונה."""
    flat = " ".join(text.split())
    m = next((m for m in (r.search(flat) for r in regs) if m), None)
    if not m:
        words = flat.split()
        return " ".join(words[:ctx * 2]) + (" …" if len(words) > ctx * 2 else "")
    s, e = m.start(), m.end()
    for _ in range(ctx):
        k = flat.rfind(" ", 0, max(s - 1, 0))
        if k < 0:
            s = 0
            break
        s = k + 1
    for _ in range(ctx):
        k = flat.find(" ", e + 1)
        if k < 0:
            e = len(flat)
            break
        e = k
    return ("… " if s > 0 else "") + flat[s:e] + (" …" if e < len(flat) else "")
