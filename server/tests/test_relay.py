"""
End-to-end verification of the collaboration relay.

Run:  python -m tests.test_relay        (from the server/ directory, venv active)

Starts the real app on a free port and drives it with real WebSocket clients, checking
the routing guarantees the browser client depends on:

  - a change set reaches every other peer but never echoes to its sender
  - a directed `sync-reply` reaches only its addressee
  - a disconnect produces an immediate `bye` rather than a presence timeout
  - malformed frames are ignored instead of dropping the connection
  - the health endpoint reports live room occupancy
"""

from __future__ import annotations

import asyncio
import json
import socket
import sys
import threading
import time
from typing import Any

import uvicorn
import websockets
from websockets.exceptions import ConnectionClosed

from app.main import app

PASSED = 0
FAILED = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global PASSED, FAILED
    print(f"  {'pass' if ok else 'FAIL'} {name}{f' — {detail}' if detail else ''}")
    if ok:
        PASSED += 1
    else:
        FAILED += 1


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class Server:
    def __init__(self, port: int) -> None:
        config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
        self.server = uvicorn.Server(config)
        self.thread = threading.Thread(target=self.server.run, daemon=True)

    def start(self) -> None:
        self.thread.start()
        for _ in range(100):
            if self.server.started:
                return
            time.sleep(0.05)
        raise RuntimeError("server did not start")

    def stop(self) -> None:
        self.server.should_exit = True
        self.thread.join(timeout=5)


async def recv(ws, timeout: float = 1.0) -> dict[str, Any] | None:
    """Receive one JSON envelope, or None if nothing arrives in `timeout`."""
    try:
        raw = await asyncio.wait_for(ws.recv(), timeout=timeout)
        return json.loads(raw)
    except (asyncio.TimeoutError, ConnectionClosed):
        return None


def presence(peer_id: str, name: str) -> dict[str, Any]:
    return {
        "type": "presence",
        "presence": {
            "peerId": peer_id,
            "name": name,
            "color": "#6ee7c4",
            "playhead": None,
            "selectedTrackIds": [],
            "lastSeen": 0,
        },
    }


def hello(peer_id: str, name: str) -> dict[str, Any]:
    return {"type": "hello", "clock": 0, "presence": presence(peer_id, name)["presence"]}


def change_set(peer_id: str, project_id: str, bpm: int) -> dict[str, Any]:
    return {
        "type": "changes",
        "set": {
            "clock": 1,
            "peerId": peer_id,
            "projectId": project_id,
            "label": "tempo",
            "changes": [{"op": "scalar", "key": "bpm", "value": bpm}],
        },
    }


async def run(port: int) -> None:
    base = f"ws://127.0.0.1:{port}/collab"
    project = "prj_test"
    url = f"{base}/{project}"

    async with websockets.connect(url) as a, websockets.connect(url) as b:
        # A peer is only registered once it has sent something, so anything broadcast
        # before it arrives is missed. That is why the client protocol has newcomers
        # send `hello` and existing peers reply with `presence` — this mirrors it
        # exactly, rather than asserting a weaker property the client does not rely on.
        await a.send(json.dumps(hello("peer-a", "Ada")))
        await asyncio.sleep(0.1)
        await b.send(json.dumps(hello("peer-b", "Bo")))

        a_saw_hello = False
        for _ in range(3):
            msg = await recv(a)
            if msg and msg.get("type") == "hello" and msg["presence"]["peerId"] == "peer-b":
                a_saw_hello = True
                break
        check("a newcomer's hello reaches the peer already in the room", a_saw_hello)

        # the client answers a hello with its own presence, which is how the newcomer
        # learns about peers that were connected before it
        await a.send(json.dumps(presence("peer-a", "Ada")))
        seen_a = False
        for _ in range(3):
            msg = await recv(b)
            if msg and msg.get("presence", {}).get("peerId") == "peer-a":
                seen_a = True
                break
        check("the reply teaches the newcomer about the existing peer", seen_a)

        # drain anything still queued for a
        while await recv(a, 0.2):
            pass

        # ── a change set is relayed, and not echoed ──
        await a.send(json.dumps(change_set("peer-a", project, 140)))
        got = await recv(b)
        check(
            "a change set reaches the other peer",
            got is not None and got.get("type") == "changes",
            str(got and got.get("type")),
        )
        check(
            "the relayed change set is unmodified",
            got is not None and got["set"]["changes"][0]["value"] == 140,
        )
        echo = await recv(a, 0.4)
        check("the sender does not receive its own change set", echo is None, str(echo))

        # ── directed sync-reply ──
        async with websockets.connect(url) as c:
            await c.send(json.dumps(presence("peer-c", "Cy")))
            while await recv(a, 0.2):
                pass
            while await recv(b, 0.2):
                pass

            await a.send(
                json.dumps(
                    {
                        "type": "sync-reply",
                        "peerId": "peer-a",
                        "toPeerId": "peer-b",
                        "projectId": project,
                        "doc": {"id": project, "name": "Test"},
                        "clock": 3,
                    }
                )
            )
            to_b = await recv(b)
            to_c = await recv(c, 0.4)
            check(
                "a directed sync-reply reaches its addressee",
                to_b is not None and to_b.get("type") == "sync-reply",
                str(to_b and to_b.get("type")),
            )
            check("a directed sync-reply reaches nobody else", to_c is None, str(to_c))

            # ── malformed frames are survivable ──
            await a.send("this is not json")
            await a.send(json.dumps(change_set("peer-a", project, 95)))
            after = await recv(b)
            check(
                "a malformed frame does not break the connection",
                after is not None and after["set"]["changes"][0]["value"] == 95,
            )

        # c's context manager exited — the relay should announce it
        bye = None
        for _ in range(4):
            msg = await recv(b, 1.0)
            if msg and msg.get("type") == "bye":
                bye = msg
                break
        check(
            "a disconnect produces an immediate bye",
            bye is not None and bye.get("peerId") == "peer-c",
            str(bye),
        )

        # ── health reports live occupancy ──
        import urllib.request

        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5) as r:
            health = json.loads(r.read())
        check(
            "health reports connected peers",
            "peer(s) in" in health.get("detail", ""),
            health.get("detail", ""),
        )

    # both sockets closed; the room should be reaped
    await asyncio.sleep(0.3)
    import urllib.request

    with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5) as r:
        health = json.loads(r.read())
    check(
        "the room is released when the last peer leaves",
        "peer(s) in" not in health.get("detail", ""),
        health.get("detail", ""),
    )


def main() -> int:
    port = free_port()
    server = Server(port)
    server.start()
    print(f"\nCollaboration relay (127.0.0.1:{port})")
    try:
        asyncio.run(run(port))
    finally:
        server.stop()

    print(f"\n{PASSED}/{PASSED + FAILED} checks passed")
    if FAILED:
        print(f"{FAILED} FAILED")
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
