"use client";

/**
 * Collaboration session — wires the transport and merge logic to the store.
 *
 * Flow:
 *   local edit  → store.mutate → diffDocs → forWire → transport.send
 *   remote edit → transport    → mergeChangeSet → store adopts the merged document
 *
 * Two details that matter:
 *
 *  - Remote merges must not be broadcast back, or two peers ping-pong forever. A flag
 *    suppresses the outbound diff while a remote change is being applied.
 *
 *  - Remote merges must not enter the undo stack. Undo means "undo what *I* did"; if a
 *    collaborator's edit landed in your history, Ctrl-Z would silently revert their work.
 */

import { newId } from "@/lib/id";
import { useStudio } from "@/state/store";
import type { ProjectDoc } from "@/lib/types";
import { getEngine } from "@/lib/audio/engine";
import {
  changeKey,
  diffDocs,
  forWire,
  mergeChangeSet,
  tickClock,
  type ChangeSet,
  type WriteLog,
} from "./ops";
import {
  BroadcastChannelTransport,
  peerColor,
  WebSocketTransport,
  type Envelope,
  type Presence,
  type Transport,
  type TransportStatus,
} from "./transport";

export interface SessionState {
  active: boolean;
  status: TransportStatus;
  detail: string;
  mode: "local" | "remote";
  label: string;
  peers: Presence[];
  self: Presence | null;
}

type Listener = (state: SessionState) => void;

const PRESENCE_INTERVAL = 2000;
/** A peer that has not been heard from in this long is treated as gone. */
const PEER_TIMEOUT = 8000;

class CollabSession {
  private transport: Transport | null = null;
  private peerId = newId("peer");
  private clock = 0;
  private log: WriteLog = new Map();
  private peers = new Map<string, Presence>();
  private listeners = new Set<Listener>();
  private applyingRemote = false;
  private lastDoc: ProjectDoc | null = null;
  private unsubscribeStore: (() => void) | null = null;
  private presenceTimer: ReturnType<typeof setInterval> | null = null;
  private status: TransportStatus = "disconnected";
  private detail = "";
  private projectId: string | null = null;

  get isActive() {
    return this.transport !== null;
  }

  get id() {
    return this.peerId;
  }

  subscribe(fn: Listener) {
    this.listeners.add(fn);
    fn(this.snapshot());
    return () => this.listeners.delete(fn);
  }

  private snapshot(): SessionState {
    return {
      active: this.transport !== null,
      status: this.status,
      detail: this.detail,
      mode: this.transport?.kind ?? "local",
      label: this.transport?.label ?? "",
      peers: [...this.peers.values()].sort((a, b) => a.name.localeCompare(b.name)),
      self: this.transport ? this.presence() : null,
    };
  }

  private emit() {
    const s = this.snapshot();
    for (const fn of this.listeners) fn(s);
  }

  private presence(): Presence {
    const store = useStudio.getState();
    return {
      peerId: this.peerId,
      name: store.settings.userName || "Anonymous",
      color: peerColor(this.peerId),
      playhead: store.playing ? store.position : null,
      selectedTrackIds: store.selection.trackIds,
      lastSeen: Date.now(),
    };
  }

  /* ────────────────────────────── lifecycle ───────────────────────────── */

  start(mode: "local" | "remote") {
    const store = useStudio.getState();
    const doc = store.doc;
    if (!doc) throw new Error("Open a project before starting a session");
    this.stop();

    this.projectId = doc.id;
    try {
      this.transport =
        mode === "remote"
          ? new WebSocketTransport(store.settings.aiEndpoint, doc.id)
          : new BroadcastChannelTransport(doc.id);
    } catch (err) {
      this.status = "error";
      this.detail = err instanceof Error ? err.message : String(err);
      this.emit();
      throw err;
    }

    this.transport.onStatus((status, detail) => {
      this.status = status;
      this.detail = detail ?? "";
      if (status === "connected") {
        // announce ourselves and ask whoever is already here for the current document
        this.transport?.send({ type: "hello", presence: this.presence(), clock: this.clock });
        this.transport?.send({
          type: "sync-request",
          peerId: this.peerId,
          projectId: this.projectId!,
        });
      }
      this.emit();
    });

    this.transport.onMessage((m) => this.receive(m));

    this.lastDoc = doc;
    this.unsubscribeStore = useStudio.subscribe((state) => this.onStoreChange(state.doc));

    this.presenceTimer = setInterval(() => {
      this.transport?.send({ type: "presence", presence: this.presence() });
      this.reapStalePeers();
    }, PRESENCE_INTERVAL);

    this.emit();
  }

  stop() {
    if (this.transport) {
      this.transport.send({ type: "bye", peerId: this.peerId });
      this.transport.close();
    }
    this.transport = null;
    this.unsubscribeStore?.();
    this.unsubscribeStore = null;
    if (this.presenceTimer) clearInterval(this.presenceTimer);
    this.presenceTimer = null;
    this.peers.clear();
    this.log.clear();
    this.lastDoc = null;
    this.status = "disconnected";
    this.detail = "";
    this.emit();
  }

  private reapStalePeers() {
    const now = Date.now();
    let changed = false;
    for (const [id, p] of this.peers) {
      if (now - p.lastSeen > PEER_TIMEOUT) {
        this.peers.delete(id);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  /* ───────────────────────────── outbound ─────────────────────────────── */

  private onStoreChange(doc: ProjectDoc | null) {
    if (!this.transport || !doc) return;
    if (this.applyingRemote) return; // never echo a remote change back
    if (doc.id !== this.projectId) {
      // the user navigated to a different project; a session belongs to one project
      this.stop();
      return;
    }
    const prev = this.lastDoc;
    this.lastDoc = doc;
    if (!prev || prev === doc) return;

    const changes = forWire(diffDocs(prev, doc));
    if (changes.length === 0) return;

    this.clock = tickClock(this.clock);
    for (const c of changes) {
      this.log.set(changeKey(c), { clock: this.clock, peerId: this.peerId });
    }

    const set: ChangeSet = {
      clock: this.clock,
      peerId: this.peerId,
      projectId: doc.id,
      label: "edit",
      changes,
    };
    this.transport.send({ type: "changes", set });
  }

  /* ───────────────────────────── inbound ──────────────────────────────── */

  private receive(message: Envelope) {
    const store = useStudio.getState();

    switch (message.type) {
      case "hello":
        this.peers.set(message.presence.peerId, { ...message.presence, lastSeen: Date.now() });
        this.clock = tickClock(this.clock, message.clock);
        // reply so the newcomer sees us too
        this.transport?.send({ type: "presence", presence: this.presence() });
        this.emit();
        break;

      case "presence":
        if (message.presence.peerId === this.peerId) break;
        this.peers.set(message.presence.peerId, { ...message.presence, lastSeen: Date.now() });
        this.emit();
        break;

      case "bye":
        this.peers.delete(message.peerId);
        this.emit();
        break;

      case "sync-request": {
        if (message.peerId === this.peerId) break;
        const doc = store.doc;
        if (!doc || doc.id !== message.projectId) break;
        // strip peaks: they are large, derived, and the receiver rebuilds them
        const payload = { ...doc, files: doc.files.map((f) => ({ ...f, peaks: null })) };
        this.transport?.send({
          type: "sync-reply",
          peerId: this.peerId,
          toPeerId: message.peerId,
          projectId: doc.id,
          doc: payload,
          clock: this.clock,
        });
        break;
      }

      case "sync-reply": {
        if (message.toPeerId !== this.peerId) break;
        const doc = store.doc;
        if (!doc || doc.id !== message.projectId) break;
        // only adopt a remote document if ours is empty — otherwise we would discard
        // local work just because someone else answered first
        if (doc.clips.length > 0 || doc.tracks.length > 1) break;
        this.clock = tickClock(this.clock, message.clock);
        this.adopt(message.doc as ProjectDoc, "Joined session");
        break;
      }

      case "changes": {
        if (message.set.peerId === this.peerId) break;
        const doc = store.doc;
        if (!doc || doc.id !== message.set.projectId) break;

        this.clock = tickClock(this.clock, message.set.clock);
        const result = mergeChangeSet(doc, message.set, this.log);
        if (result.applied === 0) break;

        const peer = this.peers.get(message.set.peerId);
        this.adopt(result.doc, `${peer?.name ?? "A collaborator"} edited the project`);
        break;
      }
    }
  }

  /**
   * Replace the store's document with a merged one, without creating an undo entry and
   * without re-broadcasting.
   */
  private adopt(doc: ProjectDoc, label: string) {
    this.applyingRemote = true;
    try {
      this.lastDoc = doc;
      useStudio.setState({ doc, dirty: true });
      getEngine().applyDoc(doc, true);
    } finally {
      // release on a microtask so the store subscription fires while still suppressed
      queueMicrotask(() => {
        this.applyingRemote = false;
      });
    }
    void label;
    void useStudio.getState().saveNow();
  }
}

let instance: CollabSession | null = null;

export function getCollabSession(): CollabSession {
  instance ??= new CollabSession();
  return instance;
}
