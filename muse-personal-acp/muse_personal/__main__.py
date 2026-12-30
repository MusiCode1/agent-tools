import asyncio
import hashlib
import logging
import os
from pathlib import Path

from acp.experimental import v2
from musegadget import config

from .agent import MuseAgent
from .history import History
from .link import Gadget, LinkError, pairing, refresh_token


async def serve():
    owner = config.pairing_owner(pairing())
    account = hashlib.sha256(str(owner).encode()).hexdigest()
    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "muse-personal-acp"
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    history = History(state / account / "history.sqlite")
    agent = MuseAgent(history, Gadget(owner, state / (account + ".lock"), refresh_token))
    try:
        await v2.run_agent(agent)
    finally:
        await agent.shutdown()
        history.close()


def main():
    os.umask(0o077)
    logging.getLogger("websockets").setLevel(logging.WARNING)
    try:
        asyncio.run(serve())
    except LinkError as exc:
        raise SystemExit(str(exc)) from None


if __name__ == "__main__":
    main()
