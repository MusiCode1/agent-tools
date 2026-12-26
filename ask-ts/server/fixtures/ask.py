"""Small, deterministic ask engine for server contract tests."""
import json
import os
from pathlib import Path
import sys
import time


class SessionsConnectionError(Exception):
    pass


def recoll_fields_in(term):
    return term.startswith("kind:")


def delayed_session_sources():
    return ["fixture"] if os.getenv("FIXTURE_STALE") else []


def isolated_recoll(*args, **kwargs):
    raise AssertionError("real subprocess implementation should be replaced by the bridge")


def failure(source, code, message):
    return {"source": source, "error_code": code, "error": message}


def language_partial(checkpoint, reason):
    return {**checkpoint, "partial": reason}


def recoll_worker():
    _, mode, *_ = json.load(sys.stdin)
    if mode == "checkpoint":
        print(json.dumps({"checkpoint": True}), flush=True)
        time.sleep(2)
    if mode == "crash":
        os._exit(23)
    print(json.dumps({"pid": os.getpid(), "sources": os.environ.get("ASK_SOURCES")}), flush=True)


def main():
    args = sys.argv[1:]
    root = Path(os.environ["FIXTURE_ROOT"])
    if args and args[0] == "env":
        print(json.dumps({"pid": os.getpid(), "argv": args[1:], "sources": os.getenv("ASK_SOURCES"),
                          "remote": os.getenv("ASK_REMOTE"), "refresh": os.getenv("ASK_REFRESH_STATE"),
                          "receipt": os.getenv("ASK_SESSIONS_STATUS_FILE")}))
        return 5
    if args == ["mutate"]:
        os.environ["ASK_SOURCES"] = "diary"
        os.environ["FIXTURE_ROOT"] = ""
        sys.argv[:] = []
        print("changed")
        return 0
    if args == ["timeout"]:
        time.sleep(10)
    if args and args[0] == "recoll":
        return print(json.dumps(isolated_recoll("knowledge", args[1], 2, 8, False, timeout=0.3)))
    if args and args[0] == "msg":
        return print(json.dumps({"conversation": {"name": "Example"}, "messages": [{"ref": args[1], "text": "hi"}]}))
    if args and args[-1] == "broken":
        return 2
    if "--status" in args:
        source = "sessions" if "--sessions" in args else "knowledge"
        if os.getenv("ASK_SOURCES") not in (None, source):
            print(f"ask: המקור {source} סגור ללקוח הזה", file=sys.stderr)
            return 2
        status = json.loads((root / (source + ".json")).read_text())
        print(json.dumps({"results": [status]}, ensure_ascii=False))
        return 1 if status.get("error") else 0
    data = root / "results.json"
    if data.exists():
        payload = json.loads(data.read_text())
        if "--src" in args and args[args.index("--src") + 1] == "knowledge":
            payload["results"] = [part for part in payload["results"] if part["source"] == "knowledge"]
    elif "--comms" in args:
        payload = {"results": [{"hits": []}]}
    else:
        payload = {"results": [{"source": "knowledge", "hits": [
            {"path": str(root / "docs" / "note.md"), "title": "Doc", "snippets": [{"text": args[-1]}]},
            {"path": str(root / "outside.md"), "title": "outside", "snippets": []},
        ]}]}
    print(json.dumps(payload, ensure_ascii=False))


if __name__ == "__main__":
    sys.exit(main())
