"""Rate-limit the SDK's wake request across short-lived ACP processes."""

import hashlib
import random
import time
from pathlib import Path

from musegadget import config, muse_api, service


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
    if status in (401, 403, 404):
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
