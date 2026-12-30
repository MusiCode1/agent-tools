import asyncio
import base64
import json
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

from acp.exceptions import RequestError
from acp.experimental import v2
from acp.experimental.v2 import schema as s
from musegadget.link_client import check_image

from . import tools
from .history import History
from .link import Gadget, LinkError, exclusive

NAME = "Muse Personal"
MODEL = "muse-personal"
OPTIONS = [
    s.SelectSessionConfigOption(
        type="select",
        category="model",
        name="Model",
        config_id="model",
        current_value=MODEL,
        options=[s.SessionConfigSelectOption(value=MODEL, name=NAME)],
    )
]


def message(role, mid, text):
    cls = s.UserMessageUpdate if role == "user" else s.AgentMessageUpdate
    return cls(
        session_update=role + "_message",
        message_id=mid,
        content=[s.TextContentBlock(type="text", text=text)],
    )


def decode(blocks):
    parts = []
    image = None
    for block in blocks:
        if isinstance(block, s.TextContentBlock):
            parts.append(block.text)
        elif isinstance(block, s.ResourceContentBlock):
            parts.append(f"{block.name}: {block.uri}")
        elif isinstance(block, s.ImageContentBlock) and image is None:
            try:
                image = (base64.b64decode(block.data, validate=True), block.mime_type)
                check_image(*image)
            except ValueError as exc:
                raise RequestError(-32602, "Unsupported or oversized image.") from exc
        else:
            raise RequestError(-32602, "Expected text, resource references or one image.")
    text = "\n".join(parts)
    if not text.strip() and image is None:
        raise RequestError(-32602, "Missing prompt.")
    return text, image


@dataclass
class Session:
    cwd: str
    servers: list
    task: asyncio.Task | None = None


class MuseAgent:
    def __init__(self, history: History, gadget: Gadget):
        self.history = history
        self.gadget = gadget
        self.sessions: dict[str, Session] = {}

    def on_connect(self, conn):
        self.conn = conn

    async def initialize(self, protocol_version, **kw):
        return s.InitializeResponse(
            protocol_version=v2.PROTOCOL_VERSION,
            info=s.Implementation(name=NAME, version="0.1.0"),
            capabilities=s.AgentCapabilities(
                session=s.SessionCapabilities(
                    prompt=s.PromptCapabilities(image=s.PromptImageCapabilities()),
                    mcp=s.McpCapabilities(stdio=s.McpStdioCapabilities()),
                    options=s.SessionOptionsCapabilities(),
                )
            ),
        )

    def session(self, sid):
        if sid not in self.sessions:
            raise RequestError(-32002, "Unknown Muse session.")
        return self.sessions[sid]

    async def session_options(self, cwd, session_id=None, **kw):
        if session_id and not (
            self.history.exists(session_id, cwd)
            or (session_id in self.sessions and self.sessions[session_id].cwd == cwd)
        ):
            raise RequestError(-32002, "Unknown Muse session.")
        return s.SessionOptionsResponse(config_options=OPTIONS)

    async def set_config_option(self, session_id, config_id, value, **kw):
        self.session(session_id)
        if config_id != "model" or value != MODEL:
            raise RequestError(-32602, "Muse Personal manages its own model.")
        return s.SetSessionConfigOptionResponse(config_options=OPTIONS)

    def attach(self, sid, cwd, mcp_servers, config_options):
        if not Path(cwd).is_absolute() or any(
            not isinstance(server, s.StdioMcpServer) for server in mcp_servers or []
        ):
            raise RequestError(-32602, "Expected an absolute workspace and stdio MCP servers.")
        if any(o.config_id == "model" and o.value != MODEL for o in config_options or []):
            raise RequestError(-32602, "Unknown Muse model.")
        if sid in self.sessions and self.sessions[sid].task:
            raise RequestError(-32000, "Session is busy.")
        self.sessions[sid] = Session(cwd, mcp_servers or [])

    async def new_session(self, cwd, mcp_servers=None, config_options=None, **kw):
        sid = str(uuid4())
        self.attach(sid, cwd, mcp_servers, config_options)
        return s.NewSessionResponse(session_id=sid, config_options=OPTIONS)

    async def list_sessions(self, cwd=None, cursor=None, archived=None, **kw):
        if cursor is not None and (len(cursor) > 9 or not cursor.isascii() or not cursor.isdigit()):
            raise RequestError(-32602, "Invalid session cursor.")
        offset = int(cursor or 0)
        rows = self.history.recent(cwd, offset, 51) if archived != "only" else []
        return s.ListSessionsResponse(
            sessions=[
                s.SessionInfo(session_id=sid, cwd=root, title=f"{NAME} · {sid[:8]}", updated_at=updated)
                for sid, root, updated in rows[:50]
            ],
            next_cursor=str(offset + 50) if len(rows) > 50 else None,
        )

    async def emit(self, sid, update):
        await self.conn.session_update(session_id=sid, update=update)

    async def resume_session(
        self, session_id, cwd, replay_from=None, mcp_servers=None, config_options=None, **kw
    ):
        if not self.history.exists(session_id, cwd):
            raise RequestError(-32002, "Unknown Muse session for this workspace.")
        if replay_from and replay_from.type != "start":
            raise RequestError(-32602, "Only replay from start is supported.")
        self.attach(session_id, cwd, mcp_servers, config_options)
        if replay_from:
            for row in self.history.replay(session_id):
                await self.emit(session_id, message(*row))
            await self.emit(session_id, s.SessionReplayComplete(session_update="replay_complete"))
        return s.ResumeSessionResponse(config_options=OPTIONS)

    async def close_session(self, session_id, **kw):
        await self.cancel_session(session_id)
        self.sessions.pop(session_id, None)
        return s.CloseSessionResponse()

    async def cancel_session(self, session_id, **kw):
        session = self.sessions.get(session_id)
        if session and session.task:
            task = session.task
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            # A task cancelled before its coroutine starts never runs its finally block.
            if session.task is task:
                session.task = None
                await self.emit(
                    session_id,
                    s.IdleSessionStateUpdate(
                        session_update="state_update", state="idle", stop_reason="cancelled"
                    ),
                )

    async def shutdown(self):
        await asyncio.gather(*(self.cancel_session(sid) for sid in list(self.sessions)))

    async def prompt(self, session_id, prompt, **kw):
        session = self.session(session_id)
        if session.task is not None:
            raise RequestError(-32000, "Wait for the current turn to finish.")
        text, image = decode(prompt)
        mid = str(uuid4())
        session.task = asyncio.create_task(self.run(session_id, session, mid, text, image))
        return s.PromptResponse(message_id=mid)

    async def run(self, sid, session, mid, text, image):
        reason = "end_turn"
        error = None
        try:
            await self.emit(
                sid, s.RunningSessionStateUpdate(session_update="state_update", state="running")
            )
            user_text = text + ("\n[Image]" if image else "")
            async with exclusive(self.history.turn_lock(sid)):
                self.history.record(sid, session.cwd, "user", mid, user_text)
                await self.emit(sid, message("user", mid, user_text))
                await self.respond(sid, session, text, image)
        except asyncio.CancelledError:
            reason = "cancelled"
        except Exception as exc:  # noqa: BLE001 - every accepted ACP prompt must reach idle
            reason = "error"
            detail = (
                str(exc)
                if isinstance(exc, LinkError)
                else (
                    f"Muse connection failed ({type(exc).__name__}). Check the side chat before retrying."
                )
            )
            error = s.Error(code=-32603, message=detail)
        finally:
            session.task = None
            await self.emit(
                sid,
                s.IdleSessionStateUpdate(
                    session_update="state_update", state="idle", stop_reason=reason, error=error
                ),
            )

    async def respond(self, sid, session, text, image):
        reply_id = str(uuid4())
        last = ""

        async def stream(part):
            nonlocal last
            if part != last and not part.lstrip().startswith("{"):
                last = part
                await self.emit(sid, message("agent", reply_id, part))

        async def progress(detail):
            await self.emit(
                sid,
                s.AgentThoughtUpdate(
                    session_update="agent_thought",
                    message_id=str(uuid4()),
                    content=[s.TextContentBlock(type="text", text=detail)],
                ),
            )

        for _ in range(16):
            ticket = uuid4().hex
            answer = await self.gadget.ask(
                sid, text + tools.guide(ticket, session.servers), image, stream, progress
            )
            if answer.partial:
                raise LinkError("Muse returned an incomplete reply. Check the side chat.")
            call = tools.parse_call(answer.text, ticket)
            if not call:
                self.history.record(sid, session.cwd, "agent", reply_id, answer.text)
                if last != answer.text:
                    await self.emit(sid, message("agent", reply_id, answer.text))
                return
            if not answer.confirmed:
                raise LinkError("Cannot verify the side chat and requesting turn. Action refused.")
            name, args = call
            result = await tools.invoke(self.conn, sid, session.cwd, session.servers, name, args)
            text = json.dumps({"tool_result": name, "result": result}, ensure_ascii=False)
            image = None
        raise LinkError("Tool call limit reached.")
