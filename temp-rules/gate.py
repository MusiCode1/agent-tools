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
    session, agent = payload.get("session_id") or payload.get("conversation_id"), payload.get("agent_id")
    if not event or not session:
        return {}
    config = local.load_config()
    conversation = local.Conversation(session, agent)
    if not conversation.exists() and not local.read_directives(config):
        return {}

    import core  # only when there is something to decide: this runs before every shell command

    during_tool = event in ("PreToolUse", "PostToolUse")
    again = event == "SessionStart" and payload.get("source") != "resume"
    found = []
    try:
        with conversation.locked():
            # Read under the lock. What was true before the wait can be older than what the
            # conversation already knows, and would look like a cancellation.
            directives, unreadable = core.parse_all(local.read_directives(config))
            now, delivered = datetime.now(timezone.utc), conversation.load()
            active = core.active_on(directives, config.machine, now)
            found, known = core.decide(active, delivered, now, again, during_tool, unreadable, config.source)
            if known != delivered:
                conversation.save(known)
    except OSError as error:
        # Nothing remembers what is told now, so it is told again with every message.
        # Before every command that would be too much.
        local.log(action="error", error=repr(error))
        if during_tool:
            return {}
    for kind, identifier, _ in found:
        local.log(action=kind, id=identifier, event=event, session=session, agent=agent, cursor=cursor)
    if not found:
        return {}
    text = core.context(found, config.timezone, during_tool)
    if cursor:
        return {"additional_context": text}
    return {"hookSpecificOutput": {"hookEventName": event, "additionalContext": text}}


def main():
    try:
        output = notices(json.loads(sys.stdin.buffer.read()))
    except Exception as error:
        output = {}
        local.log(action="error", error=repr(error))
    # Codex reports a hook that prints nothing as failed.
    sys.stdout.buffer.write(json.dumps(output, ensure_ascii=False).encode())


if __name__ == "__main__":
    main()
