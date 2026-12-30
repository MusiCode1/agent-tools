"""Only module that handles Muse credentials and Link transport."""

import asyncio
import fcntl
import os
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path

from musegadget import __version__, config, link_client, muse_api, server_hosts, service
from musegadget.muse_turn import MuseTurn, Reply

from . import wake


class LinkError(Exception):
    """Sanitized for display over ACP."""


@dataclass(frozen=True)
class Answer:
    text: str
    confirmed: bool
    partial: bool = False


def pairing():
    status, data = config.pairing_state()
    if status != config.VALID or not data or not config.pairing_owner(data):
        raise LinkError("Muse Gadget is not paired. Check the existing device pairing.")
    return data


@asynccontextmanager
async def exclusive(path: Path):
    with path.open("a") as lock:
        async with asyncio.timeout(180):
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    await asyncio.sleep(0.1)
        yield


async def lookup(owner, refresh):
    data = pairing()
    if config.pairing_owner(data) != owner:
        raise LinkError("The Muse account has changed. Start a new session.")
    root = muse_api.api_root(data.get("api_url_v2", ""))
    vms, status = await asyncio.to_thread(muse_api.fetch_vms_with_status, data["access_token"], root)
    if status == 401 and data.get("refresh_token"):
        token = await refresh()
        # The SDK journals token rotation. Never release the cross-process lock mid-rotation.
        rotation = asyncio.create_task(
            asyncio.to_thread(service.rotate_tokens, data, data["node_id"], root, token)
        )
        try:
            outcome, data = await asyncio.shield(rotation)
        except asyncio.CancelledError:
            await rotation
            raise
        if outcome != service.Rotation.SAVED:
            raise LinkError("Muse could not refresh the paired account. Check the SDK token.")
        vms, status = await asyncio.to_thread(
            muse_api.fetch_vms_with_status, data["access_token"], root
        )
    if not config.pairing_is(owner):
        raise LinkError("The Muse pairing changed during connection.")
    if status != 200 or not vms:
        raise LinkError("Muse is unavailable. Open Muse on the phone and check the connection.")
    vm = service.select_vm(vms, data.get("preferred_vm_id"))
    if not vm or not muse_api.vm_session_id(vm) or not vm.get("vm_auth_token"):
        raise LinkError("No active Muse environment.")
    return data, vm


class Exchange:
    """Observe the SDK's single subscription. Never open a second reader or re-send."""

    def __init__(self, link, sid, stream):
        self.link = link
        self.sid = sid
        self.stream = stream
        self.turn = MuseTurn(sid)
        self.confirmed = False

    async def observe(self, events):
        if any(isinstance(ev, Reply) and ev.bound for ev in events):
            text = "\n\n".join(r.text for r in self.turn.replies.values() if r.bound and r.text)
            if text:
                await self.stream(text)

    async def subscribe_chat(self, session_id, *, opened):
        async for event in self.link.subscribe_chat(session_id, opened=opened):
            yield event
            await self.observe(self.turn.feed(event))

    async def ask(self, text, image):
        async def send():
            result = await (
                self.link.send_image(*image, session_id=self.sid, message=text)
                if image
                else self.link.send_chat(text, session_id=self.sid)
            )
            if result.get("ok"):
                ack = link_client.acknowledgement(result)
                detail = ack.get("result", ack)
                if detail.get("session_id") not in (None, self.sid):
                    raise LinkError("Muse acknowledged a different conversation. Stopping.")
                self.confirmed = (
                    detail.get("session_id") == self.sid and detail.get("is_thread") is True
                )
                await self.observe(self.turn.acknowledge(ack))
            return result

        result = await service.send_and_wait(self, send, self.sid, 150)
        if not result.get("ok") or not result.get("reply"):
            raise LinkError("No confirmed Muse reply. Check the side chat before sending again.")
        text = result["reply"]
        bound = any(r.bound and r.done and r.text == text for r in self.turn.replies.values())
        return Answer(text, self.confirmed and bound, bool(result.get("partial")))


class Gadget:
    def __init__(self, owner, lock, refresh):
        self.owner = owner
        self.lock = lock
        self.refresh = refresh

    @asynccontextmanager
    async def _attempt(self, data, vm):
        link = link_client.LinkSession(
            noise_host=server_hosts.noise_host(data.get("noise_host")),
            vm_id=muse_api.vm_session_id(vm),
            vm_auth_token=vm["vm_auth_token"],
            device=link_client.DeviceDescription(data["node_id"], "Muse Gadget", __version__, {}),
            # Device callbacks carry no chat identity. All tools go through the ACP turn.
            run_command=lambda *_: {"ok": False, "error": "Device commands disabled"},
            owner_guard=lambda: config.pairing_is(self.owner),
        )
        stop = asyncio.Event()
        worker = asyncio.create_task(link.run(stop))
        try:
            try:
                await link.wait_registered(30)
            except (ConnectionError, TimeoutError):
                pass
            else:
                yield link
                return
        finally:
            stop.set()
            if not (await asyncio.wait({worker}, timeout=5))[0]:
                worker.cancel()
            (outcome,) = await asyncio.gather(worker, return_exceptions=True)
        if outcome is not link_client.Outcome.UNREACHABLE:
            raise LinkError("Could not register with Muse. The message was not sent.")
        yield None

    async def _wake_step(self, action, *args):
        task = asyncio.create_task(asyncio.to_thread(action, self.lock, self.owner, *args))
        try:
            result = await asyncio.shield(task)
        except asyncio.CancelledError:
            # Keep the pairing lock until the worker has persisted the server's cooldown.
            await task
            raise
        if not config.pairing_is(self.owner):
            raise LinkError("Muse pairing changed. The message was not sent.")
        return result

    async def _wake(self, data, vm_id):
        status = await self._wake_step(wake.request, data, vm_id)
        if status in wake.REFUSED:
            detail = await self._wake_step(wake.browser, vm_id)
            return detail or f"Muse declined device wake (HTTP {status})."
        if status in (429, 503):
            return "Muse wake is temporarily unavailable."
        return "Waiting for Muse to become reachable."

    @asynccontextmanager
    async def connected(self, progress=None):
        async with exclusive(self.lock):
            data, vm = await lookup(self.owner, self.refresh)
            async with self._attempt(data, vm) as link:
                if link is not None:
                    yield link
                    return

            vm_id = muse_api.vm_session_id(vm)
            detail = await self._wake(data, vm_id)
            if progress:
                await progress(detail + " Reconnecting automatically.")
            backoff = service.Backoff()
            for _ in range(4):
                await asyncio.sleep(backoff.next_delay())
                data, vm = await lookup(self.owner, self.refresh)
                if muse_api.vm_session_id(vm) != vm_id:
                    raise LinkError("Muse environment changed. The message was not sent.")
                async with self._attempt(data, vm) as link:
                    if link is not None:
                        yield link
                        return
            raise LinkError(f"{detail} Open Muse and try again. The message was not sent.")

    async def ask(self, sid, text, image, stream, progress=None):
        if not sid:
            raise LinkError("A side chat ID is required.")
        async with self.connected(progress) as link:
            return await Exchange(link, sid, stream).ask(text, image)


async def refresh_token():
    token = config.sdk_token()
    helper = os.environ.get("MUSE_ACP_SDK_TOKEN_HELPER")
    if token or not helper:
        return token
    if not os.path.isabs(helper):
        raise LinkError("Use an absolute SDK token helper path.")
    process = await asyncio.create_subprocess_exec(
        helper,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        cwd="/",
    )
    try:
        async with asyncio.timeout(25):
            value, _ = await process.communicate()
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode or not value.strip():
        raise LinkError("Unable to read the SDK token. Check the credential helper.")
    return value.decode().strip()
