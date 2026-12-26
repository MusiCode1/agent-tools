#!/usr/bin/env python3
"""Run the existing ask engine through a private NDJSON pipe."""
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import runpy
import select
import subprocess
import sys
import time

sys.dont_write_bytecode = True
MODE, ASK = sys.argv[1:3]
BASE_ENV = os.environ.copy()
PROTOCOL = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
with open(os.devnull, "wb") as quiet:
    os.dup2(quiet.fileno(), 1)
    if MODE == "recoll":
        os.dup2(quiet.fileno(), 2)


def emit(result):
    print(json.dumps(result), file=PROTOCOL, flush=True)


def load_engine():
    sys.path.insert(0, os.path.dirname(os.path.realpath(ASK)))
    loader = importlib.machinery.SourceFileLoader("ask_engine", ASK)
    engine = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(engine)
    return engine


@contextlib.contextmanager
def request_state(argv, env, stdin=""):
    saved = sys.argv, sys.stdin, sys.path[:], os.getcwd(), os.environ.copy()
    try:
        sys.argv = [ASK, *argv]
        sys.stdin = io.StringIO(stdin)
        os.environ.clear()
        os.environ.update(env)
        yield
    finally:
        sys.argv, sys.stdin, path, cwd, environment = saved
        sys.path[:] = path
        if os.getcwd() != cwd:
            os.chdir(cwd)
        os.environ.clear()
        os.environ.update(environment)


class CheckpointWriter(io.TextIOBase):
    def __init__(self):
        self.pending = ""

    def write(self, text):
        self.pending += text
        while "\n" in self.pending:
            line, self.pending = self.pending.split("\n", 1)
            if line:
                emit({"event": "output", "value": json.loads(line)})
        return len(text)


class RecollBridge:
    def __init__(self, engine):
        self.engine = engine
        self.process = None
        self.pending = b""

    def close(self):
        if self.process is not None:
            if self.process.poll() is None:
                self.process.kill()
            self.process.wait()
            self.process.stdin.close()
            self.process.stdout.close()
            self.process = None
        self.pending = b""

    def start(self):
        self.close()
        self.process = subprocess.Popen([sys.executable, __file__, "recoll", ASK],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL, env=BASE_ENV)
        os.set_blocking(self.process.stdin.fileno(), False)

    def write(self, payload, deadline):
        fd = self.process.stdin.fileno()
        remaining = memoryview(payload)
        while remaining:
            timeout = deadline - time.monotonic()
            if timeout <= 0 or not select.select([], [fd], [], timeout)[1]:
                raise TimeoutError
            try:
                written = os.write(fd, remaining)
            except BlockingIOError:
                continue
            remaining = remaining[written:]

    def readline(self, deadline):
        while b"\n" not in self.pending:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([self.process.stdout], [], [], remaining)[0]:
                raise TimeoutError
            chunk = os.read(self.process.stdout.fileno(), 65536)
            if not chunk:
                raise EOFError
            self.pending += chunk
        line, self.pending = self.pending.split(b"\n", 1)
        return json.loads(line)

    def __call__(self, source, term, limit, ctx, stem, timeout=8, options=None):
        checkpoint = None
        deadline = time.monotonic() + timeout
        try:
            if self.process is None or self.process.poll() is not None:
                self.start()
            payload = {"args": [source, term, limit, ctx, stem, options], "env": dict(os.environ)}
            self.write(json.dumps(payload).encode() + b"\n", deadline)
            while True:
                result = self.readline(deadline)
                if result["event"] == "output":
                    checkpoint = result["value"]
                elif result["event"] == "done" and checkpoint is not None:
                    return checkpoint
                else:
                    raise ValueError("invalid Recoll result")
        except TimeoutError:
            self.close()
            if source == "knowledge" and checkpoint is not None:
                return self.engine.language_partial(checkpoint, "EXPANSION_TIMEOUT")
            return self.engine.failure(source, "TIMEOUT", "שאילתת Recoll חרגה ממגבלת הזמן")
        except (OSError, EOFError, ValueError, KeyError):
            self.close()
            return self.engine.failure(source, "WORKER_FAILED", "תהליך Recoll החזיר פלט לא תקין")


CLI_ENV = (
    "ASK_REFRESH_STATE", "ASK_LANGUAGE_ALIASES", "ASK_FLEXIBLE_SEARCH", "ASK_DOCUMENT_PROOF_PREFIXES",
    "ASK_ENRICHMENT_INDEX", "ASK_ENRICHMENT_POLICY", "ASK_ENRICHMENT_PROJECTS", "ASK_SEARCH_TELEMETRY",
)
SESSION_ENV = ("ASK_SESSIONS_STATUS_FILE", "ASK_SESSIONS_STATUS_SOURCES")


def environment(request):
    if request.get("inherit"):
        return BASE_ENV.copy()
    env = {key: value for key, value in BASE_ENV.items() if not key.startswith("ASK_")}
    sources = request["env_overrides"].get("ASK_SOURCES")
    keys = CLI_ENV + (SESSION_ENV if sources is None or "sessions" in sources.split(",") else ())
    env.update((key, BASE_ENV[key]) for key in keys if BASE_ENV.get(key))
    if sources is not None:
        env["ASK_SOURCES"] = sources
    return env


def run_cli(engine, request):
    out, err = io.StringIO(), io.StringIO()
    with (request_state(request["argv"], environment(request)),
          contextlib.redirect_stdout(out), contextlib.redirect_stderr(err)):
        try:
            if hasattr(engine, "main"):
                value = engine.main()
            else:
                runpy.run_path(ASK, run_name="__main__")
                value = None
        except SystemExit as error:
            value = error.code
        if value is None:
            code = 0
        elif isinstance(value, int):
            code = int(value) % 256
        else:
            print(value, file=sys.stderr)
            code = 1
    return {"stdout": out.getvalue(), "stderr": err.getvalue(), "code": code}


def cli_request(engine, request):
    op = request["op"]
    if op == "cli":
        return run_cli(engine, request)
    if op == "capabilities":
        return {"language": hasattr(engine, "language_words")}
    if op == "sessions_delayed":
        delayed = getattr(engine, "delayed_session_sources", None)
        return bool(delayed and delayed())
    if op == "recoll_fields":
        return bool(engine.recoll_fields_in(request["term"]))
    raise ValueError("unknown worker operation")


def serve():
    engine = load_engine()
    bridge = None
    if MODE == "cli" and hasattr(engine, "isolated_recoll"):
        bridge = RecollBridge(engine)
        engine.isolated_recoll = bridge
    try:
        for line in sys.stdin:
            try:
                request = json.loads(line)
                if MODE == "recoll":
                    with (request_state([], request["env"], json.dumps(request["args"])),
                          contextlib.redirect_stdout(CheckpointWriter())):
                        engine.recoll_worker()
                    emit({"event": "done"})
                else:
                    emit({"result": cli_request(engine, request)})
            except SystemExit:
                emit({"error": "engine exit"})
            except Exception:
                # The exception can include query text and must not enter service logs.
                emit({"error": "engine request failed"})
    finally:
        if bridge is not None:
            bridge.close()


if __name__ == "__main__":
    serve()
