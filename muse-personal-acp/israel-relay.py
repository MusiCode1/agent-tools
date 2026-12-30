#!/usr/bin/env python3
"""CONNECT relay: one browser host, sign-in and Muse domains only, through one upstream proxy.

israel-relay.py <listen host> <port> <browser host> <upstream host> <upstream port>
"""

import asyncio
import socket
import sys

SUFFIXES = (
    "muse.ai",
    "meta.com",
    "meta.ai",
    "facebook.com",
    "facebook.net",
    "fbcdn.net",
    "instagram.com",
    "cdninstagram.com",
    "accounts.google.com",
    "gstatic.com",
)
EXACT = ("www.cloudflare.com",)


def allowed(dest: str) -> bool:
    host, _, port = dest.lower().rpartition(":")
    return port == "443" and (
        host in EXACT or any(host == s or host.endswith("." + s) for s in SUFFIXES)
    )


async def pipe(reader, writer):
    while chunk := await reader.read(65536):
        writer.write(chunk)
        await writer.drain()


async def relay(reader, writer, client, upstream):
    up = None
    try:
        if writer.get_extra_info("peername")[0] != client:
            return
        async with asyncio.timeout(20):
            head = await reader.readuntil(b"\r\n\r\n")
            method, dest, _ = head.split(b"\r\n")[0].decode("ascii").split()
            if method != "CONNECT" or not allowed(dest):
                print("denied", dest[:120], flush=True)
                writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                await writer.drain()
                return
            source, up = await asyncio.open_connection(*upstream, family=socket.AF_INET)
            up.write(f"CONNECT {dest} HTTP/1.1\r\nHost: {dest}\r\n\r\n".encode())
            answer = await source.readuntil(b"\r\n\r\n")
        if answer.split()[1] != b"200":
            writer.write(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
            await writer.drain()
            return
        writer.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
        tasks = [asyncio.create_task(pipe(reader, up)), asyncio.create_task(pipe(source, writer))]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
    except (OSError, ValueError, TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
        pass
    finally:
        if up:
            up.close()
        writer.close()


async def main(listen, port, browser, upstream, upstream_port):
    client = socket.gethostbyname(browser)
    server = await asyncio.start_server(
        lambda r, w: relay(r, w, client, (upstream, int(upstream_port))),
        socket.gethostbyname(listen),
        int(port),
    )
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main(*sys.argv[1:]))
