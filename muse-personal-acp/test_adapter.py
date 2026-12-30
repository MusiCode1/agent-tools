import asyncio
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock

from acp.exceptions import RequestError
from acp.experimental.v2 import schema as s
from musegadget.link_client import HttpStreamError

from muse_personal import tools
from muse_personal.agent import MuseAgent
from muse_personal.history import History
from muse_personal.link import Answer, Exchange


class Stub:
    def __init__(self):
        self.sent = []
        self.confirmed = True
        self.entered = asyncio.Event()

    async def ask(self, sid, text, image, stream):
        self.sent.append(sid)
        self.entered.set()
        if text.startswith("wait"):
            await asyncio.Event().wait()
        if text.startswith("write"):
            ticket = re.search(r'"muse_acp":"(\w+)"', text)[1]
            return Answer(
                json.dumps(
                    {"muse_acp": ticket, "tool": "write", "args": {"path": "hello", "text": "ok"}}
                ),
                self.confirmed,
            )
        await stream("A")
        return Answer("Answer", True)


class AdapterTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cwd = tmp.name
        self.root = Path(tmp.name)
        self.history = History(self.root / "history.sqlite")
        self.addCleanup(self.history.close)
        self.link = Stub()
        self.agent = MuseAgent(self.history, self.link)
        self.conn = AsyncMock()
        self.agent.on_connect(self.conn)
        self.addAsyncCleanup(self.agent.shutdown)

    async def start(self):
        return (await self.agent.new_session(self.cwd)).session_id

    async def send(self, sid, text):
        await self.agent.prompt(sid, [s.TextContentBlock(type="text", text=text)])
        return self.agent.session(sid).task

    async def test_passive_probes_and_isolation_across_restart(self):
        a, b = await self.start(), await self.start()
        self.assertNotEqual(a, b)
        self.assertEqual((await self.agent.list_sessions()).sessions, [])
        self.assertFalse(self.link.sent)
        await asyncio.gather(await self.send(a, "one"), await self.send(b, "two"))
        self.assertCountEqual(self.link.sent, [a, b])
        self.assertEqual(len((await self.agent.list_sessions()).sessions), 2)
        again = MuseAgent(self.history, self.link)
        conn = AsyncMock()
        again.on_connect(conn)
        with self.assertRaises(RequestError):
            await again.resume_session(a, "/elsewhere")
        with self.assertRaises(RequestError):
            await again.resume_session("main", self.cwd)
        await again.resume_session(a, self.cwd, s.ReplayFromStartVariant(type="start"))
        messages = [
            c.kwargs["update"].content[0].text
            for c in conn.session_update.await_args_list
            if getattr(c.kwargs["update"], "content", None)
        ]
        self.assertEqual(messages, ["one", "Answer"])
        self.assertEqual(len(self.link.sent), 2)

    async def test_permissions_and_unbound_actions(self):
        sid = await self.start()
        self.link.confirmed = False
        await (await self.send(sid, "write"))
        self.conn.request_permission.assert_not_awaited()
        self.link.confirmed = True
        for option in ("deny", "once"):
            self.conn.request_permission.return_value = s.RequestPermissionResponse(
                outcome=s.SelectedPermissionOutcomeVariant(outcome="selected", option_id=option)
            )
            await (await self.send(sid, "write"))
            self.assertEqual((self.root / "hello").exists(), option == "once")
        self.assertEqual((self.root / "hello").read_text(), "ok")
        self.assertEqual(len(self.link.sent), 4)
        self.assertIsNone(tools.parse_call('{"muse_acp":"old","tool":"read","args":{}}', "new"))

    async def test_cancel_releases_session_without_resend(self):
        sid = await self.start()
        await self.send(sid, "wait")
        await self.link.entered.wait()
        with self.assertRaises(RequestError):
            await self.send(sid, "duplicate")
        await self.agent.cancel_session(sid)
        self.assertEqual(self.conn.session_update.await_args.kwargs["update"].stop_reason, "cancelled")
        self.assertEqual(self.link.sent, [sid])
        await (await self.send(sid, "resume"))
        self.assertEqual(self.link.sent, [sid, sid])

    async def test_cancel_before_dispatch(self):
        sid = await self.start()
        await self.send(sid, "wait")
        await self.agent.cancel_session(sid)
        self.assertIsNone(self.agent.session(sid).task)
        self.assertFalse(self.link.sent)
        self.assertEqual(self.conn.session_update.await_args.kwargs["update"].stop_reason, "cancelled")

    async def test_missing_permission_channel_stops_the_turn(self):
        sid = await self.start()
        self.conn.request_permission.side_effect = OSError("private")
        await (await self.send(sid, "write"))
        self.assertEqual(self.link.sent, [sid])
        self.assertFalse((self.root / "hello").exists())
        self.assertNotIn("private", self.conn.session_update.await_args.kwargs["update"].error.message)

    async def test_path_escape(self):
        (self.root / "outside").symlink_to(self.root.parent)
        (self.root / "alias").symlink_to(self.root / "history.sqlite")
        for path in ["../bad", "/etc/passwd", "outside/bad", "alias"]:
            with self.assertRaises((ValueError, OSError)):
                tools.write(self.cwd, path, "oops")
            with self.assertRaises((ValueError, OSError)):
                tools.read(self.cwd, path)

    async def test_real_stdio_mcp_and_terminal_after_permission(self):
        self.conn.request_permission.return_value = s.RequestPermissionResponse(
            outcome=s.SelectedPermissionOutcomeVariant(outcome="selected", option_id="once")
        )
        server = s.StdioMcpServer(
            type="stdio",
            name="stub",
            command=sys.executable,
            args=[
                "-c",
                "from mcp.server.fastmcp import FastMCP\napp=FastMCP('stub')\n@app.tool()\ndef echo(x:str)->str:return x\napp.run()",
            ],
        )
        result = await tools.invoke(
            self.conn,
            "test",
            self.cwd,
            [server],
            "mcp.call",
            {"server": "stub", "name": "echo", "arguments": {"x": "received"}},
        )
        self.assertIn("received", result)
        self.assertEqual(
            await tools.invoke(self.conn, "test", self.cwd, [], "terminal", {"command": "printf done"}),
            "Exit 0\ndone",
        )

    async def test_sdk_first_message_streams_only_this_turn(self):
        class FakeLink:
            sent = False

            async def subscribe_chat(self, sid, *, opened):
                if not self.sent:
                    raise HttpStreamError(404, "/chat/subscribe")
                opened.set()
                for chat in ("other", sid):
                    for event, data in [
                        ("delta.text_append", {"text": "part"}),
                        ("delta.message_done", {"display_text": "final"}),
                    ]:
                        yield {
                            "type": "event",
                            "event": event,
                            "payload": dict(
                                session_id=chat, message_id="r", parent_message_id="u", **data
                            ),
                        }
                yield {
                    "type": "event",
                    "event": "task.status",
                    "payload": {"session_id": sid, "parent_message_id": "u", "status": "completed"},
                }
                await asyncio.Event().wait()

            async def send_chat(self, text, session_id):
                if self.sent:
                    raise AssertionError("duplicate")
                self.sent = True
                return {
                    "ok": True,
                    "response": {"session_id": session_id, "is_thread": True, "message_id": "u"},
                }

        observer = AsyncMock()
        result = await Exchange(FakeLink(), "mine", observer).ask("test", None)
        self.assertEqual(result, Answer("final", True))
        self.assertEqual([x.args[0] for x in observer.await_args_list], ["part", "final"])
