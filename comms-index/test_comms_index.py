#!/usr/bin/env python3
"""בדיקות ל-comms-index ולארכיון ה-SMS שבטלפון. נתונים סינתטיים בלבד."""
from contextlib import closing
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import shlex
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
TOOL = HERE / "comms-index"
PHONE = HERE / "phone" / "sms-archive.py"


def load_tool():
    loader = importlib.machinery.SourceFileLoader("comms_index_mod", str(TOOL))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


ci = load_tool()

WACLI_SCHEMA = """
create table chats (jid text primary key, kind text, name text);
create table contacts (jid text primary key, phone text, push_name text, full_name text, first_name text,
                       business_name text, system_name text, updated_at integer);
create table contact_aliases (jid text primary key, alias text not null, notes text, updated_at integer);
create table messages (rowid integer primary key autoincrement, chat_jid text not null, chat_name text,
                       msg_id text not null, sender_jid text, sender_name text, ts integer not null,
                       from_me integer not null, text text, display_text text, media_type text,
                       media_caption text, filename text, direct_path text, media_key blob,
                       revoked integer not null default 0, deleted_for_me integer not null default 0,
                       unique(chat_jid, msg_id));
"""


def make_wacli(path):
    con = sqlite3.connect(path)
    con.executescript(WACLI_SCHEMA)
    con.executemany("insert into chats(jid, kind, name) values (?,?,?)", [
        ("111@s.whatsapp.net", "dm", "דנה"),
        ("999@g.us", "group", "ועד הבית"),
    ])
    con.executemany("insert into contacts(jid, push_name) values (?,?)", [("222@s.whatsapp.net", "Example Shop")])
    rows = [
        ("111@s.whatsapp.net", "m1", "111@s.whatsapp.net", "", 1700000000, 0, "נקבעה פגישה ביום שני", "", ""),
        ("111@s.whatsapp.net", "m2", "", "", 1700000100, 1, "אני מאחר לפגישה", "", ""),
        ("999@g.us", "m3", "222@s.whatsapp.net", "", 1700000200, 0, "", "חשבונית מצורפת", "invoice.pdf"),
        ("999@g.us", "m4", "333@s.whatsapp.net", "שכן", 1700000300, 0, "", "", ""),   # תבנית בלבד
        ("999@g.us", "m5", "333@s.whatsapp.net", "שכן", 1700000400, 0, "הודעה שנמחקה", "", ""),
    ]
    con.executemany("insert into messages(chat_jid, msg_id, sender_jid, sender_name, ts, from_me, text, "
                    "media_caption, filename, display_text) values (?,?,?,?,?,?,?,?,?, '(message)')", rows)
    con.execute("update messages set revoked=1 where msg_id='m5'")
    con.commit()
    con.close()


class WhatsAppSyncTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="comms-index-test-")
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.wa = self.dir / "wacli.db"
        make_wacli(self.wa)
        self.con = ci.open_db(str(self.dir / "comms.db"))
        self.addCleanup(self.con.close)

    def sync(self, **kw):
        res = ci.sync_rows(self.con, "wa", "personal", ci.wa_rows(str(self.wa)), **kw)
        self.con.commit()
        return res

    def fts(self, q):
        return [r[0] for r in self.con.execute(
            "select m.ext_id from messages m join messages_fts f on f.rowid=m.id where messages_fts match ?", (q,))]

    def test_initial_sync_skips_deleted_and_template_rows(self):
        ins, upd, dele, total = self.sync()
        self.assertEqual((ins, upd, dele, total), (3, 0, 0, 3))
        got = {r[0]: r[1:] for r in self.con.execute(
            "select ext_id, conv_name, sender, from_me, text from messages")}
        self.assertEqual(got["111@s.whatsapp.net/m1"], ("דנה", "דנה", 0, "נקבעה פגישה ביום שני"))
        self.assertEqual(got["111@s.whatsapp.net/m2"], ("דנה", "", 1, "אני מאחר לפגישה"))
        self.assertEqual(got["999@g.us/m3"], ("ועד הבית", "Example Shop", 0, "חשבונית מצורפת\ninvoice.pdf"))
        self.assertNotIn("999@g.us/m4", got)
        self.assertNotIn("999@g.us/m5", got)
        self.assertEqual(sorted(self.fts('"פגישה"')), ["111@s.whatsapp.net/m1", "111@s.whatsapp.net/m2"])

    def test_existing_index_gains_media_and_preserves_refs(self):
        self.sync()
        document_ref = self.con.execute("select ref from messages where ext_id='999@g.us/m3'").fetchone()[0]
        with closing(sqlite3.connect(self.wa)) as src, src:
            src.execute("update messages set media_type='document', text=media_caption where msg_id='m3'")
            src.execute("update messages set media_type='image' where msg_id='m5'")
            src.executemany(
                "insert into messages(chat_jid, msg_id, ts, from_me, media_type, display_text, deleted_for_me) "
                "values ('999@g.us', ?, 1700000500, 0, ?, ?, ?)",
                [("photo", "image", "Sent image", 0),
                 ("voice", "audio", "Sent audio", 0),
                 ("new-type", "future-media", "(message)", 0),
                 ("deleted", "image", "Sent image", 1)],
            )
        self.assertEqual(self.sync(), (3, 1, 0, 6))
        got = dict(self.con.execute("select ext_id, text from messages"))
        self.assertEqual(got["999@g.us/m3"], "📎 קובץ invoice.pdf\nחשבונית מצורפת")
        self.assertEqual(got["999@g.us/photo"], "📷 תמונה")
        self.assertEqual(got["999@g.us/voice"], "🎤 הקלטה")
        self.assertEqual(got["999@g.us/new-type"], "📎 מדיה")
        self.assertNotIn("999@g.us/m4", got)
        self.assertNotIn("999@g.us/m5", got)
        self.assertNotIn("999@g.us/deleted", got)
        self.assertEqual(self.con.execute("select ref from messages where ext_id='999@g.us/m3'").fetchone()[0],
                         document_ref)
        self.assertEqual(self.fts('"תמונה"'), ["999@g.us/photo"])
        self.assertEqual(self.fts('"invoice.pdf"'), ["999@g.us/m3"])
        self.assertEqual(self.sync(), (0, 0, 0, 6))

    def test_edit_and_revoke_are_mirrored(self):
        self.sync()
        ref_before = self.con.execute("select ref from messages where ext_id='111@s.whatsapp.net/m1'").fetchone()
        src = sqlite3.connect(self.wa)
        src.execute("update messages set text='הפגישה נדחתה' where msg_id='m1'")
        src.execute("update messages set revoked=1 where msg_id='m2'")
        src.commit()
        src.close()
        ins, upd, dele, total = self.sync()
        self.assertEqual((ins, upd, dele, total), (0, 1, 1, 2))
        self.assertEqual(self.fts('"נדחתה"'), ["111@s.whatsapp.net/m1"])
        self.assertEqual(self.fts('"מאחר"'), [])
        ref_after = self.con.execute("select ref from messages where ext_id='111@s.whatsapp.net/m1'").fetchone()
        self.assertEqual(ref_before, ref_after, "המזהה חייב להישאר יציב אחרי עריכה")

    def test_empty_source_does_not_wipe_index(self):
        self.sync()
        with self.assertRaises(ci.ShrinkError):
            ci.sync_rows(self.con, "wa", "personal", [])
        self.assertEqual(self.con.execute("select count(*) from messages").fetchone()[0], 3)
        ci.sync_rows(self.con, "wa", "personal", [], allow_shrink=True)
        self.con.commit()
        self.assertEqual(self.con.execute("select count(*) from messages").fetchone()[0], 0)

    def test_large_deletion_is_refused(self):
        rows = [(f"c/{i}", "c", "conv", "s", 0, 1700000000 + i, f"הודעה מספר {i}") for i in range(300)]
        ci.sync_rows(self.con, "wa", "big", rows)
        self.con.commit()
        with self.assertRaises(ci.ShrinkError):
            ci.sync_rows(self.con, "wa", "big", rows[:150])
        self.assertEqual(self.con.execute("select count(*) from messages where account='big'").fetchone()[0], 300)

    def test_missing_wacli_db_is_a_source_error(self):
        with self.assertRaises(ci.SourceError):
            ci.wa_rows(str(self.dir / "nope.db"))


def make_archive(path, sms, contacts):
    con = sqlite3.connect(path)
    con.executescript("""
      create table sms(id integer not null, received text not null, ts integer not null, thread_id integer,
                       type text, read integer, address text, body text, first_seen integer not null,
                       primary key (id, received));
      create table contacts(number text not null, name text not null);
      create table meta(key text primary key, value text);""")
    con.executemany("insert into sms values (?,?,?,?,?,?,?,?,0)", sms)
    con.executemany("insert into contacts values (?,?)", contacts)
    con.execute("insert into meta values ('last_run', '1700000000')")
    con.commit()
    con.close()


class SmsImportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="comms-index-sms-")
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.sms = [
            (1, "2026-01-01 10:00:00", 1767254400, 7, "inbox", 1, "0500000001", "התור שלך נקבע"),
            (2, "2026-01-01 10:05:00", 1767254700, 7, "sent", 1, "+972500000001", "תודה"),
            (3, "2026-01-02 09:00:00", 1767337200, 8, "inbox", 0, "EXAMPLEBANK", "קוד אימות 1234"),
            (4, "2026-01-02 09:01:00", 1767337260, 8, "inbox", 0, "EXAMPLEBANK", "   "),
        ]
        make_archive(self.dir / "archive.db", self.sms, [("+972-50-000-0001", "דנה")])

    def test_rows_resolve_contacts_and_direction(self):
        rows = {r[0]: r for r in ci.sms_rows(str(self.dir / "archive.db"))}
        self.assertEqual(set(rows), {"1:2026-01-01 10:00:00", "2:2026-01-01 10:05:00", "3:2026-01-02 09:00:00"})
        _, conv_id, conv, sender, from_me, ts, text, _, identity = rows["1:2026-01-01 10:00:00"]
        self.assertEqual((conv_id, conv, sender, from_me), ("7", "דנה", "דנה", False))
        self.assertEqual(identity[0], "direct")
        self.assertEqual(ci.norm_number(identity[1]), "0500000001")
        self.assertEqual(ci.norm_number(identity[3]), "0500000001")
        self.assertEqual(rows["2:2026-01-01 10:05:00"][2:5], ("דנה", "", True))
        self.assertEqual(rows["3:2026-01-02 09:00:00"][2], "EXAMPLEBANK")

    def test_norm_number(self):
        self.assertEqual(ci.norm_number("+972-50-000-0001"), "0500000001")
        self.assertEqual(ci.norm_number("050 000 0001"), "0500000001")
        self.assertEqual(ci.norm_number("ExampleBank"), "examplebank")

    def test_existing_sms_snapshot_gains_identity_without_new_mtime(self):
        archive = self.dir / "archive.db"
        db = self.dir / "comms.db"
        cfg = {"sms": {"account": "phone", "local_copy": str(archive)}}
        legacy_schema = ci.SCHEMA
        for field in ("conv_kind", "conv_phone", "sender_id", "sender_phone"):
            legacy_schema = legacy_schema.replace(f",\n  {field} text not null default ''", "")
        with closing(sqlite3.connect(db)) as legacy, legacy:
            legacy.executescript(legacy_schema)
            legacy.execute("insert into meta(key,value) values ('schema_version','1')")
            legacy.execute("insert into messages(ref,source,account,ext_id,conv_id,ts,text,sig) "
                           "values ('old-ref','sms','phone','1:2026-01-01 10:00:00','7',1767254400,'example','')")
            ci.state_set(legacy, "sms", "phone", imported_mtime=archive.stat().st_mtime_ns)
        with closing(ci.open_db(str(db))) as con:
            args = SimpleNamespace(no_pull=True, force_import=False, allow_shrink=False, quiet=True)
            self.assertTrue(ci.update_sms(cfg, con, args))
            self.assertEqual(con.execute("select ref, conv_kind, conv_phone, sender_phone from messages where "
                                         "ext_id='1:2026-01-01 10:00:00'").fetchone(),
                             ("old-ref", "direct", "0500000001", "0500000001"))
            self.assertEqual(ci.state_get(con, "sms", "phone")["identity_version"], "1")

    def test_pull_validates_and_refuses_shrink(self):
        local = self.dir / "state" / "sms-archive.db"
        cfg = {"db_path": str(self.dir / "state" / "comms.db"),
               "sms": {"account": "phone", "pull_interval_min": 15, "local_copy": str(local),
                       "routes": [{"type": "ssh", "host": "phone.invalid"}]}}
        con = ci.open_db(cfg["db_path"])
        source = {"path": self.dir / "archive.db"}
        orig = ci.phone_fetch
        ci.phone_fetch = lambda route, dest: shutil.copyfile(source["path"], dest)
        self.addCleanup(setattr, ci, "phone_fetch", orig)
        self.assertEqual(ci.pull_sms(cfg, con, force=True, quiet=True), "ok")
        self.assertTrue(local.exists())
        self.assertEqual(ci.pull_sms(cfg, con), "skip", "בתוך המרווח אין משיכה")
        make_archive(self.dir / "small.db", self.sms[:1], [])
        source["path"] = self.dir / "small.db"
        before = local.read_bytes()
        with self.assertRaises(ci.PullError):
            ci.pull_sms(cfg, con, force=True, quiet=True)
        self.assertEqual(local.read_bytes(), before, "עותק קטן יותר לא מחליף את הקיים")
        (self.dir / "junk.db").write_bytes(b"not a database at all" * 300)
        source["path"] = self.dir / "junk.db"
        with self.assertRaises(ci.PullError):
            ci.pull_sms(cfg, con, force=True, quiet=True)
        st = ci.state_get(con, "sms", "phone")
        self.assertIn("SQLite", st["last_pull_error"])
        self.assertEqual(st["archive_rows"], "4")


GMCLI_SCHEMA = """
  create table contacts (participant_id text, source_platform text, contact_id text, name text,
                         e164 text, formatted_number text, avatar_color text, is_me integer, updated_at integer);
  create table conversations (conversation_id text, source_platform text, name text, is_group integer,
                              participants_json text, last_message_ts integer, unread integer,
                              pinned integer, archived integer, updated_at integer);
  create table messages (message_id text, conversation_id text, source_platform text, sender_id text,
                         body text, timestamp_ms integer, status integer, is_from_me integer,
                         media_id text, mime_type text, decryption_key blob, reactions_json text,
                         reply_to_id text, raw_proto blob, updated_at integer);
"""


def make_gmcli(path, messages):
    """DB של gmcli עם שיחה ישירה אחת (c1, ‏p1)."""
    con = sqlite3.connect(path)
    con.executescript(GMCLI_SCHEMA)
    con.execute("insert into contacts(participant_id, name, e164) values ('p1', 'דנה', '+972500000001')")
    con.execute("insert into conversations(conversation_id, name, participants_json) values "
                "('c1', '', '[{\"id\": \"p1\", \"name\": \"דנה\", \"is_me\": false}]')")
    con.executemany("insert into messages(message_id, conversation_id, sender_id, body, timestamp_ms, "
                    "is_from_me) values (?,?,?,?,?,?)", messages)
    con.commit()
    con.close()


class RcsSourceTest(unittest.TestCase):
    def test_gm_rows_skip_messages_already_in_sms_archive(self):
        with tempfile.TemporaryDirectory(prefix="comms-index-rcs-") as d:
            d = Path(d)
            make_archive(d / "archive.db", [(1, "2026-01-01 10:00:00", 1767254400, 7, "inbox", 1,
                                             "0500000001", "התור שלך נקבע")], [])
            make_gmcli(d / "gmcli.db", [
                ("m1", "c1", "p1", "התור שלך נקבע", 1767254400 * 1000 + 30_000, 0),   # כבר ב-SMS
                ("m2", "c1", "p1", "הודעת RCS חדשה", 1767254500 * 1000, 0),
                ("m3", "c1", "", "תשובה שלי", 1767254600 * 1000, 1),
                ("m4", "c1", "p1", "", 1767254700 * 1000, 0),
            ])
            rows = {r[0]: r for r in ci.gm_rows(str(d / "gmcli.db"), str(d / "archive.db"))}
            self.assertEqual(set(rows), {"m2", "m3"})
            self.assertEqual(rows["m2"][1:5], ("c1", "דנה", "דנה", False))
            self.assertEqual(rows["m3"][3:5], ("", True))
            self.assertEqual(rows["m2"][8], ("direct", "+972500000001", "p1", "+972500000001"))
            self.assertEqual(rows["m3"][8], ("direct", "+972500000001", "", ""))
            self.assertEqual(len(ci.gm_rows(str(d / "gmcli.db"))), 3, "בלי ארכיון — אין סינון")


FAKE_SMS_LIST = textwrap.dedent("""\
    #!/usr/bin/env python3
    import json, os, sys
    if os.environ.get("FAKE_SMS_ERROR"):
        print(json.dumps({"error": "permission denied"})); sys.exit(0)
    msgs = json.load(open(os.environ["FAKE_SMS"]))
    args = sys.argv[1:]
    for a in args:
        if a.startswith("--message-selection") and "=" not in a:
            sys.exit(64)                                                # כמו האמיתי: רק הצורה עם '='
    if "--message-selection=length(address)>0" in args:
        msgs = [m for m in msgs if m["address"]]
    limit = int(args[args.index("-l") + 1]) if "-l" in args else 10
    offset = int(args[args.index("-o") + 1]) if "-o" in args else 0
    msgs.sort(key=lambda m: (m["received"], m["_id"]), reverse=True)   # date DESC, כמו ב-Android
    page = msgs[offset:offset + limit][::-1]                            # וה-API הופך את הסדר
    out = []
    for m in page:
        if not m["address"]:                                            # האמיתי נופל באמצע הפלט
            sys.stdout.write("[" + ",".join(json.dumps(x) for x in out)); sys.exit(0)
        out.append(m)
    print(json.dumps(out))
""")
FAKE_RISH = textwrap.dedent("""\
    #!/usr/bin/env python3
    import json, os, re, sys, time
    cmd = sys.argv[2]
    if os.environ.get("FAKE_RISH_FLAKY"):                               # כמו האמיתי: פלט שנעלם
        counter = os.environ["FAKE_RISH_FLAKY"]
        n = int(open(counter).read()) if os.path.exists(counter) else 0
        open(counter, "w").write(str(n + 1))
        if n % 3 == 1:
            sys.exit(0)
    msgs = [m for m in json.load(open(os.environ["FAKE_SMS"])) if not m["address"]]
    one = re.search(r"_id=(\\d+)'", cmd)
    if one:
        msgs = [m for m in msgs if m["_id"] == int(one.group(1))]
        for i, m in enumerate(msgs):
            date = int(time.mktime(time.strptime(m["received"], "%Y-%m-%d %H:%M:%S"))) * 1000 + 123
            print(f"Row: {i} _id={m['_id']}, thread_id={m['threadid']}, type=1, read=0, date={date}, body={m['body']}")
    else:
        for i, m in enumerate(msgs):
            print(f"Row: {i} _id={m['_id']}")
""")
FAKE_CONTACTS = textwrap.dedent("""\
    #!/usr/bin/env python3
    import json
    print(json.dumps([{"name": "דנה", "number": "+972 50-000-0001"}]))
""")


class PhoneArchiveTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="sms-archive-test-")
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.bin = self.dir / "bin"
        self.bin.mkdir()
        for name, body in (("termux-sms-list", FAKE_SMS_LIST), ("termux-contact-list", FAKE_CONTACTS),
                           ("rish", FAKE_RISH)):
            (self.bin / name).write_text(body)
            (self.bin / name).chmod(0o755)
        self.fixture = self.dir / "sms.json"
        self.archive = self.dir / "home" / "sms-archive"

    def write_msgs(self, msgs):
        self.fixture.write_text(json.dumps(msgs, ensure_ascii=False))

    @staticmethod
    def msg(i, day=1, minute=None):
        minute = i % 60 if minute is None else minute
        return {"_id": i, "threadid": i % 5, "type": "inbox", "read": True, "address": "0500000001",
                "number": "0500000001", "received": f"2026-01-{day:02d} {i // 60 % 24:02d}:{minute:02d}:00",
                "body": f"הודעה סינתטית {i}"}

    def run_archive(self, *args, error=False, rish=True, flaky=False):
        env = {**os.environ, "HOME": str(self.dir / "home"), "SMS_ARCHIVE_BIN": str(self.bin),
               "SMS_ARCHIVE_RISH": str(self.bin / ("rish" if rish else "no-such-rish")),
               "FAKE_SMS": str(self.fixture), "TZ": "Asia/Jerusalem"}
        if error:
            env["FAKE_SMS_ERROR"] = "1"
        if flaky:
            env["FAKE_RISH_FLAKY"] = str(self.dir / "rish-calls")
        return subprocess.run([sys.executable, str(PHONE), *args], env=env, text=True, capture_output=True)

    def test_no_address_messages_come_through_rish(self):
        msgs = [self.msg(i) for i in range(1, 700)]
        blank = {**self.msg(650, day=3), "_id": 9001, "address": "", "number": "", "body": "הודעת מערכת"}
        self.write_msgs(msgs + [blank])
        r = self.run_archive("run", "--full", rish=False)
        self.assertEqual(r.returncode, 0, r.stderr)
        n, meta = self.rows()
        self.assertEqual(n, 699, "הקריאה הראשית לא נקטעת בגלל הודעה בלי כתובת")
        self.assertIn("FileNotFoundError", meta["no_address_error"])
        self.assertNotIn("הודעת מערכת", (self.archive / "archive.log").read_text(), "בלי תוכן בלוג")
        r = self.run_archive("run", "--full")
        self.assertEqual(r.returncode, 0, r.stderr)
        n, meta = self.rows()
        self.assertEqual((n, meta["no_address_error"]), (700, ""))
        con = sqlite3.connect(self.archive / "sms.snapshot.db")
        row = con.execute("select address, body, received from sms where id=9001").fetchone()
        con.close()
        self.assertEqual(row, ("", "הודעת מערכת", blank["received"]))

    def test_flaky_rish_still_archives_every_no_address_message(self):
        blanks = [{**self.msg(600 + k, day=3), "_id": 9000 + k, "address": "", "number": "",
                   "body": f"הודעת מערכת {k}"} for k in range(3)]
        self.write_msgs([self.msg(i) for i in range(1, 20)] + blanks)
        r = self.run_archive("run", "--full", flaky=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        n, meta = self.rows()
        self.assertEqual((n, meta["no_address_error"]), (22, ""))

    def rows(self):
        con = sqlite3.connect(self.archive / "sms.snapshot.db")
        try:
            return (con.execute("select count(*) from sms").fetchone()[0],
                    dict(con.execute("select key, value from meta")))
        finally:
            con.close()

    def test_full_then_incremental_with_reused_id(self):
        self.write_msgs([self.msg(i) for i in range(1, 1201)])
        r = self.run_archive("run", "--full")
        self.assertEqual(r.returncode, 0, r.stderr)
        n, meta = self.rows()
        self.assertEqual((n, meta["total"], meta["last_new"]), (1200, "1200", "1200"))
        contacts = sqlite3.connect(self.archive / "sms.snapshot.db").execute("select * from contacts").fetchall()
        self.assertEqual(contacts, [("+972 50-000-0001", "דנה")])
        # ההודעה האחרונה נמחקה בטלפון, וה-_id שלה ניתן להודעה חדשה: שתיהן נשמרות
        msgs = [self.msg(i) for i in range(1, 1200)] + [self.msg(1200, day=2), self.msg(1201, day=2)]
        self.write_msgs(msgs)
        r = self.run_archive("run")
        self.assertEqual(r.returncode, 0, r.stderr)
        n, meta = self.rows()
        self.assertEqual((n, meta["last_new"]), (1202, "2"))
        self.assertIn("ok new=2", (self.archive / "archive.log").read_text())

    def test_unchanged_run_keeps_snapshot(self):
        self.write_msgs([self.msg(i) for i in range(1, 30)])
        self.assertEqual(self.run_archive("run").returncode, 0)
        before = (self.archive / "sms.snapshot.db").stat().st_mtime_ns
        self.assertEqual(self.run_archive("run").returncode, 0)
        self.assertEqual((self.archive / "sms.snapshot.db").stat().st_mtime_ns, before)

    def test_api_error_is_recorded_in_snapshot(self):
        self.write_msgs([self.msg(i) for i in range(1, 5)])
        self.assertEqual(self.run_archive("run").returncode, 0)
        r = self.run_archive("run", error=True)
        self.assertEqual(r.returncode, 1)
        n, meta = self.rows()
        self.assertEqual(n, 4)
        self.assertIn("permission denied", meta["last_error"])
        status = json.loads(self.run_archive("status").stdout)
        self.assertEqual(status["total"], 4)
        self.assertIn("permission denied", status["last_error"])


class CliTest(unittest.TestCase):
    def test_media_is_searchable_and_appears_in_message_context(self):
        with tempfile.TemporaryDirectory(prefix="comms-index-media-") as d:
            home = Path(d)
            wa = home / "wacli.db"
            make_wacli(wa)
            with closing(sqlite3.connect(wa)) as src, src:
                src.execute("update messages set media_type='image', display_text='Sent image', "
                            "direct_path='/synthetic', media_key=zeroblob(32) where msg_id='m4'")
                src.execute("update messages set media_type='document', direct_path='/synthetic' where msg_id='m3'")
            cfg = home / ".config" / "comms-index" / "config.json"
            cfg.parent.mkdir(parents=True)
            db = home / "comms.db"
            account = "test'account"
            cfg.write_text(json.dumps({"db_path": str(db),
                                       "whatsapp": [{"account": account, "db": str(wa)}]}))
            env = {**os.environ, "HOME": str(home), "COMMS_INDEX_CONFIG": str(cfg)}
            ask = HERE.parent / "ask" / "ask"

            def run(tool, *args):
                result = subprocess.run([sys.executable, str(tool), *args], env=env, text=True, capture_output=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                return result.stdout

            with closing(sqlite3.connect(db)) as legacy, legacy:
                legacy.executescript(ci.SCHEMA.replace(",\n  media_downloadable integer not null default 0", ""))
                legacy.execute("insert into meta(key,value) values ('schema_version','1')")
                legacy.execute("insert into messages(ref,source,account,ext_id,conv_id,ts,text,sig) "
                               "values ('deadbeefdead','wa',?,'999@g.us/m1','999@g.us',1,'legacy text','')",
                               (account,))
            legacy_search = json.loads(run(ask, "legacy", "--comms", "--json"))
            self.assertEqual(legacy_search["results"][0]["hits"][0]["ref"], "deadbeefdead")
            legacy_context = json.loads(run(ask, "msg", "deadbeefdead", "--around", "0", "--json"))
            self.assertNotIn("download", legacy_context["messages"][0])

            run(TOOL, "update", "--source", "wa")
            search = json.loads(run(ask, "תמונה", "--comms", "--channel", "wa", "--json"))
            [photo] = search["results"][0]["hits"]
            self.assertIn("📷", photo["text"])
            download = {"account": account, "chat_jid": "999@g.us", "message_id": "m4"}
            self.assertEqual(photo["download"], download)
            context = json.loads(run(ask, "msg", photo["ref"], "--around", "1", "--json"))
            self.assertEqual([msg["text"] for msg in context["messages"]],
                             ["📎 קובץ invoice.pdf\nחשבונית מצורפת", "📷 תמונה"])
            self.assertEqual([msg["match"] for msg in context["messages"]], [False, True])
            self.assertNotIn("download", context["messages"][0])
            self.assertEqual(context["messages"][1]["download"], download)
            for output in (run(ask, "תמונה", "--comms"), run(ask, "msg", context["messages"][0]["ref"])):
                [command] = [line.strip() for line in output.splitlines() if line.strip().startswith("wacli ")]
                self.assertEqual(shlex.split(command), ["wacli", "--read-only", "--account", account,
                                 "media", "download", "--chat", "999@g.us", "--id", "m4",
                                 "--output", "<path>", "--json"])

            with closing(sqlite3.connect(wa)) as src, src:
                src.execute("update messages set media_key=null where msg_id='m4'")
            run(TOOL, "update", "--source", "wa")
            context = json.loads(run(ask, "msg", photo["ref"], "--around", "0", "--json"))
            self.assertNotIn("download", context["messages"][0])
            self.assertEqual(context["messages"][0]["text"], "📷 תמונה")

    def test_update_and_status(self):
        with tempfile.TemporaryDirectory(prefix="comms-index-cli-") as d:
            d = Path(d)
            make_wacli(d / "wacli.db")
            cfg = d / "config.json"
            cfg.write_text(json.dumps({"db_path": str(d / "state" / "comms.db"),
                                       "whatsapp": [{"account": "personal", "db": str(d / "wacli.db")}]}))
            env = {**os.environ, "COMMS_INDEX_CONFIG": str(cfg), "HOME": str(d)}
            r = subprocess.run([sys.executable, str(TOOL), "update"], env=env, text=True, capture_output=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("wa/personal: 3", r.stdout)
            self.assertEqual(oct((d / "state" / "comms.db").stat().st_mode & 0o777), "0o600")
            r = subprocess.run([sys.executable, str(TOOL), "status", "--json"], env=env, text=True,
                               capture_output=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            src = json.loads(r.stdout)["sources"][0]
            self.assertEqual((src["source"], src["account"], src["messages"]), ("wa", "personal", 3))

    def test_ssh_run_as_route_wraps_exec_and_fetch(self):
        captured = []

        def fake_run(cmd, **kw):
            captured.append(cmd)
            if kw.get("stdout") and hasattr(kw["stdout"], "write"):
                kw["stdout"].write(b"SQLite format 3\x00")
                return subprocess.CompletedProcess(cmd, 0, None, b"")
            return subprocess.CompletedProcess(cmd, 0, "ok", "")

        route = {"type": "ssh", "host": "192.0.2.10", "port": 2222, "user": "shell",
                 "run_as": "com.termux", "key": "~/.ssh/k"}
        self.assertEqual(ci.route_label(route), "ssh:192.0.2.10:2222")
        orig = ci.subprocess.run
        ci.subprocess.run = fake_run
        self.addCleanup(setattr, ci.subprocess, "run", orig)
        rc, so, _ = ci.phone_exec(route, "echo hi")
        self.assertEqual((rc, so), (0, "ok"))
        self.assertIn("-p", captured[0])
        self.assertIn("2222", captured[0])
        self.assertIn("shell@192.0.2.10", captured[0])
        self.assertIn("run-as com.termux sh -c", captured[0][-1])
        self.assertIn("echo hi", captured[0][-1])
        with tempfile.TemporaryDirectory() as d:
            dest = Path(d) / "snap.db"
            ci.phone_fetch(route, str(dest))
            self.assertEqual(dest.read_bytes(), b"SQLite format 3\x00")
        self.assertEqual(captured[1][-1], f"run-as com.termux cat files/home/{ci.SNAPSHOT}")


# ── סנכרון Google Messages ───────────────────────────────────────────────

HISTORY = {"level": "info", "conversations": 5, "messages": 12, "message": "Imported recent conversation history"}
GOOD = {"imported": True, "conversations": 5, "messages": 12, "failed": False}
QUICK, PERIODIC = ci.SYNC_PASSES["quick"], ci.SYNC_PASSES["periodic"]


class SyncDecisionTest(unittest.TestCase):
    def test_request_comes_before_the_periodic_pass(self):
        for args, want in [((True, 50, 100), "quick"), ((True, 200, 100), "quick"),
                           ((False, 100, 100), "periodic"), ((False, 99.9, 100), None)]:
            self.assertEqual(ci.sync_next(*args), want, args)

    def test_summary_reads_counts_and_skips_other_lines(self):
        lines = ["Connecting to Google Messages relay...", "[1]", "",
                 json.dumps({"level": "info", "contacts": 3, "message": "Imported contacts"}), json.dumps(HISTORY)]
        self.assertEqual(ci.gm_sync_summary(lines), GOOD)
        failed = ci.gm_sync_summary([json.dumps({"level": "warn", "error": "x", "message": "Conversation import failed"})])
        self.assertEqual(failed, {"imported": False, "conversations": 0, "messages": 0, "failed": True})

    def test_classify(self):
        empty = ci.gm_sync_summary([json.dumps({**HISTORY, "conversations": 0, "messages": 0})])
        failed = {**GOOD, "failed": True}
        for args, want in [((0, False, GOOD), (True, "")),
                           ((0, True, GOOD), (False, "timeout")),
                           ((-15, True, GOOD), (False, "timeout")),
                           ((3, False, GOOD), (False, "unpaired")),
                           ((1, False, GOOD), (False, "exit-1")),
                           ((127, False, ci.gm_sync_summary([])), (False, "exit-127")),
                           ((0, False, failed), (False, "no-history")),
                           ((0, False, ci.gm_sync_summary([])), (False, "no-history")),
                           ((0, False, empty), (False, "no-conversations"))]:
            self.assertEqual(ci.sync_classify(*args), want, args)

    def test_state_keys_floor_to_milliseconds(self):
        self.assertEqual(ci.sync_state(100.0019, 107.5, True, ""), {
            "last_sync_try_ms": 100001, "last_sync_done_ms": 107500, "last_sync_error": "", "last_sync_ok_ms": 100001})
        self.assertEqual(ci.sync_state(100, 101, False, "timeout"), {
            "last_sync_try_ms": 100000, "last_sync_done_ms": 101000, "last_sync_error": "timeout"})


class FakeSyncIO:
    """ports מתעדים ל-sync_watch: כל קריאה נרשמת לפי הסדר, והשעון זז רק בקריאות."""

    def __init__(self, requests=(), runs=(), locks=(), imports=(), stop_after_sleeps=1, on_run=None, on_sleep=None):
        self.t = 1000.0
        self.calls = []
        self.pending = list(requests)
        self.runs, self.locks, self.imports = list(runs), list(locks), list(imports)
        self.stop, self.held = False, False
        self.sleeps, self.stop_after = 0, stop_after_sleeps
        self.on_run, self.on_sleep = on_run, on_sleep

    def now(self):
        self.t += 1
        return self.t

    def stopping(self):
        return self.stop

    def sleep(self, seconds):
        self.calls.append(("sleep",))
        self.t += seconds
        self.sleeps += 1
        if self.on_sleep:
            self.on_sleep(self)
        if self.sleeps >= self.stop_after:
            self.stop = True

    def requests(self):
        self.calls.append(("requests", *self.pending))
        return list(self.pending)

    def run_pass(self, spec):
        self.calls.append(("run", "quick" if spec is QUICK else "periodic"))
        if self.on_run:
            self.on_run(self)
        return self.runs.pop(0) if self.runs else (0, False, GOOD)

    def lock(self):
        got = self.locks.pop(0) if self.locks else True
        self.calls.append(("lock", got))
        self.held = got
        return got

    def unlock(self):
        assert self.held
        self.held = False
        self.calls.append(("unlock",))

    def import_rcs(self):
        assert self.held
        result = self.imports.pop(0) if self.imports else True
        if isinstance(result, Exception):
            raise result
        self.calls.append(("import", result))
        return result

    def record(self, kind, keys, summary):
        assert self.held
        self.calls.append(("record", kind, keys["last_sync_error"]))

    def forget(self, names):
        self.calls.append(("forget", *names))
        for name in names:
            self.pending.remove(name)


def finish(kind, error=""):
    steps = [("lock", True)] + ([("import", True)] if not error else []) + [("record", kind, error), ("unlock",)]
    return steps


class SyncWatchTest(unittest.TestCase):
    def test_startup_runs_the_periodic_pass_then_idles(self):
        io = FakeSyncIO()
        ci.sync_watch(io, interval=1800)
        self.assertEqual(io.calls, [("requests",), ("run", "periodic"), *finish("periodic"), ("forget",),
                                    ("requests",), ("sleep",), ("requests",)])

    def test_request_is_served_first_and_forgotten_after_the_record(self):
        io = FakeSyncIO(requests=["a.req"])
        ci.sync_watch(io, interval=1800)
        self.assertEqual(io.calls, [("requests", "a.req"), ("run", "quick"), *finish("quick"), ("forget", "a.req"),
                                    ("requests",), ("run", "periodic"), *finish("periodic"), ("forget",),
                                    ("requests",), ("sleep",), ("requests",)])

    def test_request_that_arrives_during_a_pass_gets_its_own_pass(self):
        def arrive(io):
            if "b.req" not in io.pending and not any(c[0] == "forget" for c in io.calls):
                io.pending.append("b.req")
        io = FakeSyncIO(requests=["a.req"], on_run=arrive)
        ci.sync_watch(io, interval=1800)
        self.assertEqual(io.calls[:14], [("requests", "a.req"), ("run", "quick"), *finish("quick"), ("forget", "a.req"),
                                         ("requests", "b.req"), ("run", "quick"), *finish("quick"),
                                         ("forget", "b.req")])
        self.assertEqual(io.pending, [])

    def test_failed_pass_is_recorded_without_import(self):
        io = FakeSyncIO(requests=["a.req"], runs=[(1, False, GOOD), (None, True, GOOD)])
        ci.sync_watch(io, interval=1800)
        self.assertEqual(io.calls[:12], [("requests", "a.req"), ("run", "quick"), *finish("quick", "exit-1"),
                                         ("forget", "a.req"), ("requests",), ("run", "periodic"),
                                         *finish("periodic", "timeout"), ("forget",)])

    def test_import_failure_marks_the_attempt_failed(self):
        io = FakeSyncIO(imports=[False])
        ci.sync_watch(io, interval=1800)
        self.assertEqual(io.calls[:6], [("requests",), ("run", "periodic"), ("lock", True), ("import", False),
                                        ("record", "periodic", "import-failed"), ("unlock",)])

    def test_import_waits_for_the_lock(self):
        io = FakeSyncIO(locks=[False, False], stop_after_sleeps=3)
        ci.sync_watch(io, interval=1800)
        self.assertEqual(io.calls[:10], [("requests",), ("run", "periodic"), ("lock", False), ("sleep",),
                                        ("lock", False), ("sleep",), *finish("periodic")])

    def test_stop_during_a_pass_keeps_the_requests(self):
        io = FakeSyncIO(requests=["a.req"], runs=[None])
        ci.sync_watch(io, interval=1800)
        self.assertEqual(io.calls, [("requests", "a.req"), ("run", "quick")])
        self.assertEqual(io.pending, ["a.req"])

    def test_stop_while_waiting_for_the_lock(self):
        io = FakeSyncIO(requests=["a.req"], locks=[False, False])
        ci.sync_watch(io, interval=1800)
        self.assertEqual(io.calls, [("requests", "a.req"), ("run", "quick"), ("lock", False), ("sleep",),
                                    ("lock", False)])
        self.assertEqual(io.pending, ["a.req"])

    def test_stop_that_arrives_while_listing_starts_no_pass(self):
        io = FakeSyncIO(requests=["a.req"])
        listing = io.requests

        def stop_while_listing():
            io.stop = True
            return listing()
        io.requests = stop_while_listing
        ci.sync_watch(io, interval=1800)
        self.assertEqual(io.calls, [("requests", "a.req")])

    def test_lock_is_released_when_the_import_raises(self):
        io = FakeSyncIO(requests=["a.req"], imports=[sqlite3.OperationalError("disk I/O error")])
        with self.assertRaises(sqlite3.OperationalError):
            ci.sync_watch(io, interval=1800)
        self.assertEqual(io.calls[-2:], [("lock", True), ("unlock",)])
        self.assertEqual(io.pending, ["a.req"])

    def test_quick_passes_do_not_move_the_periodic_schedule(self):
        def request_once(io):
            if io.sleeps == 1:
                io.pending.append("a.req")
        io = FakeSyncIO(stop_after_sleeps=2, on_sleep=request_once)
        ci.sync_watch(io, interval=6)
        self.assertEqual([c[1] for c in io.calls if c[0] == "run"], ["periodic", "quick", "periodic"])


class SyncInterleavingTest(unittest.TestCase):
    """כל סדרי האירועים עד עומק חסום, על sync_watch עצמו: בקשות, עצירה, תוצאות, נעילה וייבוא."""
    DEPTH = 11

    def test_every_order_serves_requests_with_a_later_pass(self):
        explored, stack = 0, [[]]
        while stack:
            env = ExploreIO(stack.pop(), self.DEPTH)
            try:
                ci.sync_watch(env, interval=5)
            except ExploreDone:
                pass
            env.check(self)
            stack.extend(env.branches())
            explored += 1
        self.assertGreater(explored, 1000)


class ExploreDone(Exception):
    pass


class ExploreIO:
    """סביבה שכל הכרעה בה נבחרת לפי prefix; מעבר לעומק נבחרת ברירת המחדל: אין אירוע, הצלחה."""

    def __init__(self, prefix, depth):
        self.prefix, self.depth = prefix, depth
        self.taken, self.widths = [], []
        self.t, self.steps = 0, 0
        self.created, self.pending = {}, []
        self.stop = self.held = False
        self.stop_chosen = False
        self.last_try = None
        self.violations = []

    def choose(self, width):
        i = len(self.taken)
        pick = self.prefix[i] if i < len(self.prefix) else 0
        self.taken.append(pick)
        self.widths.append(width)
        return pick

    def branches(self):
        out = []
        for i in range(len(self.prefix), min(len(self.taken), self.depth)):
            out += [self.taken[:i] + [k] for k in range(1, self.widths[i])]
        return out

    def step(self):
        self.steps += 1
        if self.steps > 400:
            self.violations.append("אין התקדמות")
            raise ExploreDone

    def external(self):
        pick = self.choose(3)
        if pick == 1:
            name = f"r{len(self.created)}.req"
            self.created[name] = self.t + 0.5
            self.pending.append(name)
        elif pick == 2:
            self.stop = self.stop_chosen = True

    def now(self):
        self.t += 1
        return self.t

    def stopping(self):
        return self.stop

    def sleep(self, seconds):
        self.step()
        self.t += seconds
        if len(self.taken) >= self.depth and not self.pending and not self.stop:
            raise ExploreDone                    # שקט מעבר לעומק: אין עוד מה לבדוק
        self.external()

    def requests(self):
        self.step()
        self.external()
        return list(self.pending)

    def run_pass(self, spec):
        self.step()
        if self.stop_chosen:
            self.violations.append("ריצה התחילה אחרי עצירה")
        self.external()
        if self.stop:
            return None
        return (0, False, GOOD) if self.choose(2) == 0 else (1, False, GOOD)

    def lock(self):
        self.step()
        if self.held:
            self.violations.append("נעילה כפולה")
        self.held = self.choose(2) == 0
        return self.held

    def unlock(self):
        if not self.held:
            self.violations.append("שחרור בלי נעילה")
        self.held = False

    def import_rcs(self):
        if not self.held:
            self.violations.append("ייבוא בלי נעילה")
        return self.choose(2) == 0

    def record(self, kind, keys, summary):
        if not self.held:
            self.violations.append("רישום בלי נעילה")
        self.last_try = keys["last_sync_try_ms"] / 1000

    def forget(self, names):
        for name in names:
            if self.last_try is None or not self.created[name] < self.last_try:
                self.violations.append(f"{name} נמחקה בלי ריצה שהתחילה אחריה")
            self.pending.remove(name)

    def check(self, test):
        if not self.stop_chosen and self.pending:
            self.violations.append("בקשה נשארה בלי ריצה")
        if self.held:
            self.violations.append("הנעילה לא שוחררה")
        test.assertEqual(self.violations, [], self.taken)


FAKE_GMCLI = textwrap.dedent("""\
    #!/bin/sh
    echo "$@" > "$FAKE_GM_DIR/args"
    case "$FAKE_GM_MODE" in
      ok) echo "Connecting to Google Messages relay..." >&2
          echo '{"level":"info","conversations":5,"messages":12,"message":"Imported recent conversation history"}' >&2 ;;
      unpaired) exit 3 ;;
      slow) trap 'echo term > "$FAKE_GM_DIR/mark"; exit 143' TERM
            sleep 30 & wait ;;
      stubborn) trap '' TERM
                sleep 30 ;;
    esac
""")


class GmcliSyncAdapterTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="comms-index-sync-")
        self.d = Path(self.tmp.name)
        self.gmcli = self.d / "bin" / "gmcli"
        self.gmcli.parent.mkdir()
        self.gmcli.write_text(FAKE_GMCLI)
        self.gmcli.chmod(0o755)
        os.environ["FAKE_GM_DIR"] = str(self.d)
        self.cfg = {"db_path": str(self.d / "state" / "comms.db"),
                    "rcs": {"account": "google", "db": str(self.d / "gmcli.db")}}
        self.io = ci.GmcliSync(self.cfg, gmcli=str(self.gmcli))
        self.io.grace, self.io.poll = 0.5, 0.02

    def tearDown(self):
        os.environ.pop("FAKE_GM_MODE", None)
        os.environ.pop("FAKE_GM_DIR", None)
        self.tmp.cleanup()

    def run_mode(self, mode, timeout=5):
        os.environ["FAKE_GM_MODE"] = mode
        return self.io.run_pass({"conversations": 5, "recent": 10, "timeout": timeout})

    def test_pass_reads_counts_and_runs_read_only(self):
        self.assertEqual(self.run_mode("ok"), (0, False, GOOD))
        self.assertEqual((self.d / "args").read_text().split(),
                         ["--read-only", "--json", "sync", "--conversations", "5", "--recent", "10"])
        self.assertEqual(self.run_mode("unpaired")[:2], (3, False))

    def test_timeout_ends_the_pass_with_term(self):
        code, timed_out, _ = self.run_mode("slow", timeout=0.3)
        self.assertEqual((code, timed_out), (143, True))
        self.assertEqual((self.d / "mark").read_text().strip(), "term")

    def test_pass_that_ignores_term_is_killed_after_the_grace(self):
        code, timed_out, _ = self.run_mode("stubborn", timeout=0.2)
        self.assertEqual((code, timed_out), (-9, True))

    def test_stop_ends_the_pass_and_returns_nothing(self):
        import threading
        timer = threading.Timer(0.3, lambda: setattr(self.io, "stop", True))
        timer.start()
        try:
            self.assertIsNone(self.run_mode("slow"))
        finally:
            timer.cancel()
        self.assertEqual((self.d / "mark").read_text().strip(), "term")

    def test_missing_binary(self):
        self.io.gmcli = str(self.d / "none")
        self.assertEqual(self.run_mode("ok"), (127, False, ci.gm_sync_summary([])))

    def test_requests_lists_only_finished_request_files(self):
        Path(self.io.dir).mkdir(parents=True)
        for name in ("b.req", "a.req", ".tmp-c", "d.txt"):
            (Path(self.io.dir) / name).touch()
        self.assertEqual(self.io.requests(), ["a.req", "b.req"])
        self.io.forget(["a.req", "gone.req"])
        self.assertEqual(self.io.requests(), ["b.req"])

    def test_lock_is_the_update_lock(self):
        held = ci.try_lock(self.cfg["db_path"])
        self.assertIsNotNone(held)
        try:
            self.assertFalse(self.io.lock())
        finally:
            os.close(held)
        self.assertTrue(self.io.lock())
        self.assertIsNone(ci.try_lock(self.cfg["db_path"]))
        self.io.unlock()

    def test_import_and_record_show_in_status(self):
        make_gmcli(self.d / "gmcli.db", [("m2", "c1", "p1", "הודעת RCS חדשה", 1767254500 * 1000, 0)])
        self.assertTrue(self.io.lock())
        self.assertTrue(self.io.import_rcs())
        now = time.time()
        self.io.record("quick", ci.sync_state(now - 7, now, True, ""), GOOD)
        self.io.unlock()
        Path(self.io.dir).mkdir()
        (Path(self.io.dir) / "x.req").touch()
        cfg = self.d / "config.json"
        cfg.write_text(json.dumps(self.cfg))
        env = {**os.environ, "COMMS_INDEX_CONFIG": str(cfg), "HOME": str(self.d)}
        r = subprocess.run([sys.executable, str(TOOL), "status"], env=env, text=True, capture_output=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("rcs/google: 1 הודעות", r.stdout)
        self.assertIn("סנכרון עם הטלפון: הצליח לפני", r.stdout)
        self.assertIn("בקשות סנכרון ממתינות: 1", r.stdout)
        r = subprocess.run([sys.executable, str(TOOL), "status", "--json"], env=env, text=True, capture_output=True)
        rcs = json.loads(r.stdout)["sources"][0]
        self.assertEqual((rcs["last_sync_error"], rcs["last_sync_ok_ms"]), ("", rcs["last_sync_try_ms"]))

    def test_sync_watch_serves_a_request_and_stops_on_term(self):
        import signal, time as clock
        make_gmcli(self.d / "gmcli.db", [("m2", "c1", "p1", "הודעת RCS חדשה", 1767254500 * 1000, 0)])
        cfg = self.d / "config.json"
        cfg.write_text(json.dumps(self.cfg))
        env = {**os.environ, "COMMS_INDEX_CONFIG": str(cfg), "HOME": str(self.d), "FAKE_GM_MODE": "ok",
               "PATH": f"{self.gmcli.parent}:{os.environ['PATH']}"}
        proc = subprocess.Popen([sys.executable, str(TOOL), "sync-watch"], env=env, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            requests = Path(self.io.dir)
            deadline = clock.monotonic() + 10
            while not requests.is_dir() and clock.monotonic() < deadline:
                clock.sleep(0.05)
            asked = int(clock.time() * 1000)
            (requests / "agent.req").touch()
            served = None
            while clock.monotonic() < deadline:
                if os.path.exists(self.cfg["db_path"]):
                    with closing(sqlite3.connect(self.cfg["db_path"])) as con:
                        row = con.execute("select value from state where source='rcs' and key='last_sync_try_ms'").fetchone()
                    if row and int(row[0]) >= asked and not (requests / "agent.req").exists():
                        served = int(row[0])
                        break
                clock.sleep(0.05)
            self.assertIsNotNone(served, "הבקשה לא קיבלה ריצה")
            proc.send_signal(signal.SIGTERM)
            out, err = proc.communicate(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        self.assertEqual(proc.returncode, 0, err)
        self.assertIn("gmcli periodic: הצליח · 5 שיחות · 12 הודעות", out)
        self.assertIn("gmcli quick: הצליח", out)
        self.assertNotIn("הודעת RCS חדשה", out + err)



if __name__ == "__main__":
    unittest.main()
