"""Rate-limit device and optional browser wake across short-lived ACP processes."""

import hashlib
import os
import random
import subprocess
import time
from pathlib import Path

from musegadget import config, muse_api, service

REFUSED = (401, 403, 404)


def _after(seconds):
    return time.time() + seconds * random.uniform(1, 1.25)


def request(lock: Path, owner, data, vm_id: str) -> int | None:
    """Called under the pairing lock. A refused wake never invalidates the device token."""
    name = lock.with_suffix(".wake.json").name
    state = config.load_json(name, lock.parent) or {}
    key = hashlib.sha256(vm_id.encode()).hexdigest()
    holds = state.setdefault("holds", {})
    hold = holds.get(key, {})
    now = time.time()
    if now < max(state.get("next", 0), hold.get("until", 0)):
        return hold.get("status")

    state["next"] = _after(service.WAKE_INTERVAL_S)
    config.save_json(name, state, lock.parent)
    root = muse_api.api_root(data.get("api_url_v2", ""))
    if not config.pairing_is(owner):
        return None
    answer = muse_api.wake_vm(data["access_token"], vm_id, root)
    status = answer.status
    backoff = hold.get("backoff", 0)
    wait = 0
    if status in REFUSED:
        wait = service.WAKE_REFUSED_INTERVAL_S
        backoff = 0
    elif status == 429 or (status == 503 and answer.retry_after is not None):
        if answer.retry_after is None:
            backoff = min(2 * (backoff or service.WAKE_INTERVAL_S), service.WAKE_LIMITED_MAX_S)
            wait = backoff
        else:
            wait = min(max(answer.retry_after, service.WAKE_INTERVAL_S), service.WAKE_LIMITED_MAX_S)
    elif status is not None and 200 <= status < 300:
        backoff = 0
    holds[key] = {"until": _after(wait), "backoff": backoff, "status": status}
    config.save_json(name, state, lock.parent)
    return status


def browser(lock: Path, owner, vm_id: str) -> str | None:
    """Only the previously verified target may use the signed-in browser."""
    helper = os.environ.get("MUSE_ACP_WEB_WAKE_HELPER")
    if not helper:
        return None
    if not os.path.isabs(helper) or hashlib.sha256(vm_id.encode()).hexdigest() != os.environ.get(
        "MUSE_ACP_WEB_WAKE_VM_SHA256"
    ):
        return "Browser wake is not configured for this environment."

    name = lock.with_suffix(".wake.json").name
    state = config.load_json(name, lock.parent) or {}
    if time.time() < state.get("browser_until", 0):
        return "Browser wake is cooling down."
    if not config.pairing_is(owner):
        return None
    state["browser_until"] = _after(service.WAKE_INTERVAL_S)
    config.save_json(name, state, lock.parent)
    try:
        result = subprocess.run(
            [helper],
            input=vm_id.encode(),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            cwd="/",
            env={k: os.environ[k] for k in ("HOME", "PATH", "SSH_AUTH_SOCK") if k in os.environ},
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return "Could not reach the Muse browser."
    if result.returncode == 0:
        return "Muse accepted the browser wake request."
    if result.returncode in (10, 11, 12, 13):
        delay = (
            service.WAKE_LIMITED_MAX_S if result.returncode == 13 else service.WAKE_REFUSED_INTERVAL_S
        )
        state["browser_until"] = _after(delay)
        config.save_json(name, state, lock.parent)
    return {
        10: "Sign in to Muse in the configured browser.",
        11: "Browser wake skipped for a different Muse environment.",
        12: "Muse declined browser wake.",
        13: "Muse rate-limited browser wake.",
        14: "Muse is already running or starting.",
    }.get(result.returncode, "Browser wake could not be confirmed.")
