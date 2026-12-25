#!/usr/bin/env python3
"""Hook: tell a conversation which temporary directives apply to it.

It never blocks. Any failure is logged and the conversation goes on without a notice.
"""

from datetime import datetime, timezone
import json
import sys

import local


# Where Cursor puts additional_context in front of the model.
CURSOR = {
    "sessionStart": "SessionStart", "beforeSubmitPrompt": "UserPromptSubmit",
    "preToolUse": "PreToolUse", "postToolUse": "PostToolUse",
}


def notices(payload):
    event = payload.get("hook_event_name") or ""
    cursor = "cursor_version" in payload
    if cursor:
        event = CURSOR.get(event)
    session = payload.get("session_id") or payload.get("conversation_id")
    if not event or not session:
        return {}
    config = local.load_config()
    conversation = local.Conversation(session, payload.get("agent_id"))
    files = local.read_directives(config)
    if not files and not conversation.exists():
        return {}

    import core  # only when there is something to decide: this runs before every shell command

    now = datetime.now(timezone.utc)
    directives, unreadable = core.parse_all(files)
    again = event == "SessionStart" and payload.get("source") != "resume"
    during_tool = event in ("PreToolUse", "PostToolUse")
    with conversation.locked():
        delivered = conversation.load()
        found, known = core.decide(
            core.active_on(directives, config.machine, now), delivered, now, again, during_tool, unreadable, config.source)
        if known != delivered:
            conversation.save(known)
    where = {"event": event, "session": session, "agent": payload.get("agent_id"), "cursor": cursor}
    for kind, identifier, _ in found:
        local.log(action=kind, id=identifier, **where)
    if not found:
        return {}
    text = core.context(found, config.timezone, during_tool)
    if cursor:
        return {"additional_context": text}
    return {"hookSpecificOutput": {"hookEventName": event, "additionalContext": text}}


def main():
    try:
        output = notices(json.load(sys.stdin))
    except Exception as error:
        output = {}
        try:
            local.log(action="error", error=repr(error))
        except Exception:
            pass
    # Codex reports a hook that prints nothing as failed.
    sys.stdout.write(json.dumps(output, ensure_ascii=False))


if __name__ == "__main__":
    main()
