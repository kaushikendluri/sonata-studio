"""
Collaboration relay.

Deliberately dumb: it forwards envelopes between the peers connected to a project and
keeps no document state. Conflict resolution lives in the client (see
`web/src/lib/collab/ops.ts`), because the client is where the document, the undo history
and the audio graph already are — and because a relay that also merged would be a second
implementation of the merge rules to keep in sync with the first.

What it does add is the one thing a relay is genuinely needed for: routing. It knows who
is in a room, delivers directed messages (`sync-reply`) only to their addressee, and
tells everyone when a peer disconnects rather than waiting for a presence timeout.
"""

from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass, field

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

log = logging.getLogger("headroom.collab")

router = APIRouter()

# a single envelope should never be this large; a document sync of a big project is the
# realistic maximum and sits well under it
MAX_MESSAGE_BYTES = 8 * 1024 * 1024
MAX_PEERS_PER_ROOM = 16


@dataclass
class Room:
    project_id: str
    peers: dict[str, WebSocket] = field(default_factory=dict)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


class Relay:
    def __init__(self) -> None:
        self._rooms: dict[str, Room] = {}
        self._lock = asyncio.Lock()

    async def room(self, project_id: str) -> Room:
        async with self._lock:
            room = self._rooms.get(project_id)
            if room is None:
                room = Room(project_id=project_id)
                self._rooms[project_id] = room
            return room

    async def join(self, project_id: str, peer_id: str, socket: WebSocket) -> Room:
        room = await self.room(project_id)
        async with room.lock:
            if len(room.peers) >= MAX_PEERS_PER_ROOM:
                raise ValueError(f"room is full ({MAX_PEERS_PER_ROOM} peers)")
            room.peers[peer_id] = socket
        log.info("peer %s joined %s (%d in room)", peer_id, project_id, len(room.peers))
        return room

    async def leave(self, project_id: str, peer_id: str) -> None:
        room = self._rooms.get(project_id)
        if not room:
            return
        async with room.lock:
            room.peers.pop(peer_id, None)
            empty = not room.peers
        if empty:
            async with self._lock:
                # only drop the room if nobody rejoined while we were waiting
                current = self._rooms.get(project_id)
                if current is room and not current.peers:
                    del self._rooms[project_id]
        log.info("peer %s left %s", peer_id, project_id)

    async def broadcast(
        self,
        project_id: str,
        payload: str,
        *,
        exclude: str | None = None,
        only: str | None = None,
    ) -> None:
        room = self._rooms.get(project_id)
        if not room:
            return
        async with room.lock:
            targets = list(room.peers.items())

        dead: list[str] = []
        for peer_id, socket in targets:
            if only is not None and peer_id != only:
                continue
            if only is None and exclude is not None and peer_id == exclude:
                continue
            try:
                await socket.send_text(payload)
            except Exception:
                # a peer that cannot receive is gone; reap it rather than retrying
                dead.append(peer_id)

        for peer_id in dead:
            await self.leave(project_id, peer_id)


relay = Relay()


@router.websocket("/collab/{project_id}")
async def collab(websocket: WebSocket, project_id: str) -> None:
    await websocket.accept()

    peer_id: str | None = None
    joined = False

    try:
        while True:
            raw = await websocket.receive_text()
            if len(raw) > MAX_MESSAGE_BYTES:
                await websocket.close(code=1009, reason="message too large")
                return

            try:
                envelope = json.loads(raw)
            except json.JSONDecodeError:
                continue  # a malformed frame is not worth dropping the connection over

            kind = envelope.get("type")

            # the first identifiable message registers the peer
            if peer_id is None:
                peer_id = _peer_id_of(envelope)
                if peer_id is None:
                    continue
                try:
                    await relay.join(project_id, peer_id, websocket)
                    joined = True
                except ValueError as exc:
                    await websocket.close(code=1013, reason=str(exc))
                    return

            # sync-reply is addressed to one peer; everything else goes to the room
            if kind == "sync-reply":
                await relay.broadcast(project_id, raw, only=envelope.get("toPeerId"))
            else:
                await relay.broadcast(project_id, raw, exclude=peer_id)

    except WebSocketDisconnect:
        pass
    except Exception:
        log.exception("collab socket failed for project %s", project_id)
    finally:
        if peer_id and joined:
            await relay.leave(project_id, peer_id)
            # tell the room immediately instead of making everyone wait for a timeout
            await relay.broadcast(
                project_id, json.dumps({"type": "bye", "peerId": peer_id})
            )


def _peer_id_of(envelope: dict) -> str | None:
    """Peer id lives in a different place depending on the envelope type."""
    if "peerId" in envelope and isinstance(envelope["peerId"], str):
        return envelope["peerId"]
    presence = envelope.get("presence")
    if isinstance(presence, dict) and isinstance(presence.get("peerId"), str):
        return presence["peerId"]
    change_set = envelope.get("set")
    if isinstance(change_set, dict) and isinstance(change_set.get("peerId"), str):
        return change_set["peerId"]
    return None


def room_stats() -> dict[str, int]:
    """Peer count per room, for the health endpoint."""
    return {pid: len(room.peers) for pid, room in relay._rooms.items()}
