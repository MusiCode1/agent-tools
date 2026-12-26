#!/usr/bin/env python3
"""Exercise the compiled client over HTTP with a synthetic server."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import unittest

BINARY = Path(sys.argv.pop(1)).resolve()
FIXTURE_TOKEN = "fixture-token"
NO_CONNECTION = "ask: אין חיבור לשרת ask\n"
NO_TOKEN = "ask: ASK_REMOTE מוגדר, אבל ASK_REMOTE_TOKEN_FILE אינו מפנה לקובץ טוקן קריא\n"


@contextmanager
def serve(status=200, reply=None):
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            data = self.rfile.read(int(self.headers["Content-Length"]))
            seen.append((self.path, self.headers["Authorization"], self.headers["Content-Type"],
                         json.loads(data)))
            self.send_response(status)
            if status == 302:
                self.send_header("Location", "/redirect-target")
            body = reply if isinstance(reply, bytes) else json.dumps(reply, ensure_ascii=False).encode()
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            seen.append((self.path, self.headers["Authorization"]))
            self.send_error(404)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", seen
        finally:
            server.shutdown()
            thread.join()


class ClientContract(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="ask-client-", dir=os.getenv("ASK_TEST_TMPDIR"))
        self.addCleanup(temp.cleanup)
        home = Path(temp.name)
        (home / ".token").write_text(f"  {FIXTURE_TOKEN}\n")
        self.env = {**os.environ, "HOME": str(home), "ASK_REMOTE_TOKEN_FILE": "~/.token"}

    def invoke(self, base, *argv, **env):
        result = subprocess.run([BINARY, *argv], env={**self.env, "ASK_REMOTE": base, **env},
                                capture_output=True, encoding="utf-8", timeout=10)
        return result.returncode, result.stdout, result.stderr

    def test_utf8_forwarding_and_large_output(self):
        for stdout, stderr, code in (
            ("תוצאה\n", "אזהרה\n", 3),
            ("ת" * 100_001 + "\n", "ש" * 99_999 + "\n", 0),
        ):
            with self.subTest(code=code), serve(reply={"stdout": stdout, "stderr": stderr, "code": code}) as (base, seen):
                argv = ("--knowledge", "--compact", "-n", "3", "מונח", "")
                self.assertEqual(self.invoke(base + "/prefix///", *argv), (code, stdout, stderr))
                self.assertEqual(seen, [("/prefix/api/cli", f"Bearer {FIXTURE_TOKEN}", "application/json",
                                         {"argv": list(argv)})])

    def test_default_exit_code(self):
        with serve(reply={"stdout": "ok\n"}) as (base, _):
            self.assertEqual(self.invoke(base), (1, "ok\n", ""))

    def test_missing_and_empty_token(self):
        (Path(self.env["HOME"]) / "empty").write_text(" \n")
        with serve() as (base, seen):
            for token_file in ("~/absent", "~/empty", ""):
                self.assertEqual(self.invoke(base, ASK_REMOTE_TOKEN_FILE=token_file), (2, "", NO_TOKEN))
            self.assertEqual(seen, [])

    def test_http_errors_and_no_redirect(self):
        for status in (201, 302, 401, 403, 500):
            with self.subTest(status=status), serve(status=status) as (base, seen):
                self.assertEqual(self.invoke(base), (2, "", f"ask: שרת ask החזיר HTTP {status}\n"))
                self.assertEqual(len(seen), 1)

    def test_unavailable_bad_url_and_bad_json(self):
        with socket.socket() as unavailable:
            unavailable.bind(("127.0.0.1", 0))
            base = f"http://127.0.0.1:{unavailable.getsockname()[1]}"
            self.assertEqual(self.invoke(base), (2, "", NO_CONNECTION))
        for base in ("", "not a URL", "file:///example"):
            self.assertEqual(self.invoke(base), (2, "", NO_CONNECTION))
        for body in (b"not JSON", b"null", b"[]", b'{"stdout":true}'):
            with serve(reply=body) as (base, _):
                self.assertEqual(self.invoke(base), (2, "", NO_CONNECTION))


if __name__ == "__main__":
    unittest.main()
