import asyncio
import hashlib
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from acp.exceptions import RequestError
from acp.experimental.v2 import schema as s
from musegadget.link_client import HttpStreamError, Outcome
from musegadget.muse_api import WakeAnswer

from muse_personal import link, tools, wake
from muse_personal.agent import MuseAgent
from muse_personal.history import History
from muse_personal.link import Answer, Exchange


class Stub:
    def __init__(self):
        self.sent = []
        self.confirmed = True
        self.entered = asyncio.Event()

    async def ask(self, sid, text, image, stream, progress):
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


class ReconnectTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, MUSE_ACP_WEB_WAKE_HELPER=""))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.lock = Path(tmp.name) / "account.lock"
        self.data = {"pairing_id": "owner", "node_id": "node", "access_token": "device-token"}
        self.vm = {"vm_id": "vm", "vm_auth_token": "first"}
        self.gadget = link.Gadget("owner", self.lock, AsyncMock())
        self.enterContext(patch.object(link, "pairing", return_value=self.data))
        self.owned = self.enterContext(patch.object(link.config, "pairing_is", return_value=True))
        self.fetch = self.enterContext(
            patch.object(link.muse_api, "fetch_vms_with_status", return_value=([self.vm], 200))
        )
        self.wake = self.enterContext(
            patch.object(link.muse_api, "wake_vm", return_value=WakeAnswer(200))
        )
        self.connect = self.enterContext(patch.object(link.link_client, "LinkSession"))
        self.sleep = self.enterContext(patch.object(link.asyncio, "sleep", new_callable=AsyncMock))
        self.send = self.enterContext(patch.object(Exchange, "ask", return_value=Answer("ok", True)))

    @staticmethod
    def session(outcome=None):
        session = AsyncMock()
        if outcome:
            session.run.return_value = outcome
            session.wait_registered.side_effect = ConnectionError
        else:

            async def run(stop):
                await stop.wait()
                return Outcome.STOPPED

            session.run.side_effect = run
        return session

    async def ask(self, progress=None):
        return await self.gadget.ask("side", "hello", None, AsyncMock(), progress)

    async def test_wakes_before_sending_once_with_fresh_vm_lease(self):
        self.connect.side_effect = [
            self.session(Outcome.UNREACHABLE),
            self.session(Outcome.UNREACHABLE),
            self.session(),
        ]
        self.fetch.side_effect = [([self.vm], 200)] * 2 + [([{**self.vm, "vm_auth_token": "new"}], 200)]
        self.assertEqual(await self.ask(), Answer("ok", True))
        self.wake.assert_called_once_with("device-token", "vm", link.muse_api.API_BASE)
        self.assertEqual(self.connect.call_args.kwargs["vm_auth_token"], "new")
        self.send.assert_awaited_once_with("hello", None)

    async def test_refusal_survives_restart_but_does_not_block_reconnection(self):
        self.wake.return_value = WakeAnswer(401)
        self.connect.side_effect = [self.session(Outcome.UNREACHABLE) for _ in range(6)] + [
            self.session()
        ]
        progress = AsyncMock()
        with self.assertRaisesRegex(link.LinkError, "401.*not sent"):
            await self.ask(progress)
        self.assertIn("401", progress.await_args.args[0])
        self.send.assert_not_awaited()
        self.gadget.refresh.assert_not_awaited()
        self.gadget = link.Gadget("owner", self.lock, AsyncMock())
        await self.ask()
        self.wake.assert_called_once()
        self.send.assert_awaited_once()

    async def test_does_not_wake_on_auth_failure_or_retry_after_delivery(self):
        self.connect.side_effect = [self.session(Outcome.AUTH_REJECTED), self.session()]
        with self.assertRaisesRegex(link.LinkError, "register"):
            await self.ask()
        self.send.side_effect = ConnectionError("lost reply")
        with self.assertRaises(ConnectionError):
            await self.ask()
        self.wake.assert_not_called()
        self.send.assert_awaited_once()
        self.assertEqual(self.connect.call_count, 2)

    def browser(self, code=0):
        self.enterContext(
            patch.dict(
                os.environ,
                MUSE_ACP_WEB_WAKE_HELPER="/trusted/helper",
                MUSE_ACP_WEB_WAKE_VM_SHA256=hashlib.sha256(b"vm").hexdigest(),
                MUSEGADGET_SDK_TOKEN="private",
            )
        )
        run = self.enterContext(patch.object(wake.subprocess, "run"))
        run.return_value.returncode = code
        return run

    async def test_browser_only_after_refusal_for_pinned_vm_and_before_delivery(self):
        run = self.browser()
        self.wake.return_value = WakeAnswer(401)
        self.connect.side_effect = [self.session(Outcome.UNREACHABLE), self.session()] * 2
        progress = AsyncMock()
        await self.ask(progress)
        self.assertIn("accepted", progress.await_args.args[0])
        self.send.assert_awaited_once()
        await self.ask()
        run.assert_called_once()
        self.assertEqual(run.call_args.args, (["/trusted/helper"],))
        self.assertEqual(run.call_args.kwargs["input"], b"vm")
        self.assertNotIn("MUSEGADGET_SDK_TOKEN", run.call_args.kwargs["env"])
        self.assertEqual(self.send.await_count, 2)

    async def test_browser_never_substitutes_for_auth_or_server_backoff(self):
        run = self.browser()
        for answer in (WakeAnswer(200), WakeAnswer(429, 120), WakeAnswer(503, 60)):
            self.wake.return_value = answer
            self.connect.side_effect = [self.session(Outcome.UNREACHABLE), self.session()]
            await self.ask()
            self.lock.with_suffix(".wake.json").unlink()
        self.wake.return_value = WakeAnswer(403)
        self.vm["vm_id"] = "different"
        self.connect.side_effect = [self.session(Outcome.UNREACHABLE), self.session()]
        await self.ask()
        run.assert_not_called()

    async def test_browser_login_expiry_waits_for_real_link_and_throttles_across_restarts(self):
        run = self.browser(10)
        clock = self.enterContext(patch.object(wake.time, "time", return_value=1000))
        self.wake.return_value = WakeAnswer(401)
        self.connect.return_value = self.session(Outcome.UNREACHABLE)
        with self.assertRaisesRegex(link.LinkError, "Sign in.*not sent"):
            await self.ask()
        self.send.assert_not_awaited()
        clock.return_value += 60
        self.gadget = link.Gadget("owner", self.lock, AsyncMock())
        self.connect.side_effect = [self.session(Outcome.UNREACHABLE), self.session()]
        await self.ask()
        run.assert_called_once()
        self.send.assert_awaited_once()

    async def test_cancel_during_backoff_stops_before_send(self):
        self.connect.return_value = self.session(Outcome.UNREACHABLE)
        self.sleep.side_effect = asyncio.CancelledError
        with self.assertRaises(asyncio.CancelledError):
            await self.ask()
        self.connect.assert_called_once()
        self.send.assert_not_awaited()

    async def test_acp_reports_wait_without_inserting_it_into_the_reply(self):
        self.connect.side_effect = [self.session(Outcome.UNREACHABLE), self.session()]
        self.wake.return_value = WakeAnswer(403)
        history = History(self.lock.parent / "history.sqlite")
        self.addCleanup(history.close)
        agent = MuseAgent(history, self.gadget)
        self.addAsyncCleanup(agent.shutdown)
        client = AsyncMock()
        agent.on_connect(client)
        sid = (await agent.new_session(str(self.lock.parent))).session_id
        await agent.prompt(sid, [s.TextContentBlock(type="text", text="hello")])
        await agent.session(sid).task
        updates = [call.kwargs["update"] for call in client.session_update.await_args_list]
        self.assertEqual(updates[-1].stop_reason, "end_turn")
        self.assertIn(
            "403", next(u for u in updates if u.session_update == "agent_thought").content[0].text
        )
        self.assertEqual(
            [u.content[0].text for u in updates if u.session_update == "agent_message"], ["ok"]
        )
        self.send.assert_awaited_once()

    async def test_changed_environment_stops_before_send(self):
        self.connect.return_value = self.session(Outcome.UNREACHABLE)
        self.fetch.side_effect = [([self.vm], 200), ([{**self.vm, "vm_id": "other"}], 200)]
        with self.assertRaisesRegex(link.LinkError, "environment changed"):
            await self.ask()
        self.send.assert_not_awaited()
        self.connect.assert_called_once()

    async def test_pairing_replaced_before_wake(self):
        self.owned.side_effect = [True, False, False]
        self.connect.return_value = self.session(Outcome.UNREACHABLE)
        with self.assertRaisesRegex(link.LinkError, "pairing changed"):
            await self.ask()
        self.wake.assert_not_called()
        self.send.assert_not_awaited()

    def test_wake_budget_is_shared_but_limits_are_per_vm(self):
        clock = self.enterContext(patch.object(wake.time, "time", return_value=1000))
        self.enterContext(patch.object(wake.random, "uniform", return_value=1))
        self.wake.side_effect = [
            WakeAnswer(429, 120),
            WakeAnswer(200),
            WakeAnswer(429),
            WakeAnswer(429),
        ]

        def request(vm="vm"):
            return wake.request(self.lock, "owner", self.data, vm)

        self.assertEqual(request(), 429)
        clock.return_value += 29
        self.assertIsNone(request("other"))
        clock.return_value += 1
        self.assertEqual(request("other"), 200)
        clock.return_value = 1119
        self.assertEqual(request(), 429)
        self.assertEqual(self.wake.call_count, 2)
        clock.return_value = 1120
        request()
        clock.return_value += 59
        request()
        self.assertEqual(self.wake.call_count, 3)
        clock.return_value += 1
        request()
        clock.return_value += 119
        request()
        self.assertEqual(self.wake.call_count, 4)
