/**
 * Collaboration transports.
 *
 * Two implementations behind one interface:
 *
 *   BroadcastChannelTransport — other tabs and windows of the same browser. Needs no
 *     server, works offline, and is genuinely useful: it is how you run the studio on
 *     two monitors, and it makes the whole sync path testable without infrastructure.
 *
 *   WebSocketTransport — the relay in server/app/collab.py, for collaborators on other
 *     machines.
 *
 * The session layer above does not know which is in use.
 */

import type { ChangeSet } from "./ops";

export interface Presence {
  peerId: string;
  name: string;
  color: string;
  /** transport position, seconds — null when not playing */
  playhead: number | null;
  selectedTrackIds: string[];
  /** epoch ms of the last message from this peer */
  lastSeen: number;
}

export type Envelope =
  | { type: "hello"; presence: Presence; clock: number }
  | { type: "bye"; peerId: string }
  | { type: "presence"; presence: Presence }
  | { type: "changes"; set: ChangeSet }
  /** a newly-joined peer asking for the current document */
  | { type: "sync-request"; peerId: string; projectId: string }
  /** full document, sent in reply to sync-request */
  | { type: "sync-reply"; peerId: string; toPeerId: string; projectId: string; doc: unknown; clock: number };

export type TransportStatus = "connecting" | "connected" | "disconnected" | "error";

export interface Transport {
  readonly kind: "local" | "remote";
  readonly label: string;
  send(message: Envelope): void;
  close(): void;
  onMessage(handler: (message: Envelope) => void): void;
  onStatus(handler: (status: TransportStatus, detail?: string) => void): void;
}

/* ───────────────────────── same-browser transport ──────────────────────── */

export class BroadcastChannelTransport implements Transport {
  readonly kind = "local" as const;
  readonly label = "This browser";

  private channel: BroadcastChannel | null = null;
  private handler: ((m: Envelope) => void) | null = null;
  private statusHandler: ((s: TransportStatus, d?: string) => void) | null = null;

  constructor(projectId: string) {
    if (typeof BroadcastChannel === "undefined") {
      throw new Error("This browser does not support BroadcastChannel");
    }
    this.channel = new BroadcastChannel(`headroom:${projectId}`);
    this.channel.onmessage = (ev: MessageEvent<Envelope>) => this.handler?.(ev.data);
    // BroadcastChannel has no handshake; it is usable the moment it exists
    queueMicrotask(() => this.statusHandler?.("connected"));
  }

  send(message: Envelope) {
    try {
      this.channel?.postMessage(message);
    } catch (err) {
      this.statusHandler?.("error", err instanceof Error ? err.message : String(err));
    }
  }

  close() {
    this.channel?.close();
    this.channel = null;
    this.statusHandler?.("disconnected");
  }

  onMessage(handler: (m: Envelope) => void) {
    this.handler = handler;
  }

  onStatus(handler: (s: TransportStatus, d?: string) => void) {
    this.statusHandler = handler;
  }
}

/* ─────────────────────────── websocket transport ───────────────────────── */

export class WebSocketTransport implements Transport {
  readonly kind = "remote" as const;
  readonly label: string;

  private socket: WebSocket | null = null;
  private handler: ((m: Envelope) => void) | null = null;
  private statusHandler: ((s: TransportStatus, d?: string) => void) | null = null;
  private queue: Envelope[] = [];
  private closed = false;
  private retries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private url: string;

  constructor(endpoint: string, projectId: string) {
    const base = endpoint.replace(/^http/, "ws").replace(/\/$/, "");
    this.url = `${base}/collab/${encodeURIComponent(projectId)}`;
    this.label = base;
    this.connect();
  }

  private connect() {
    if (this.closed) return;
    this.statusHandler?.("connecting");
    try {
      this.socket = new WebSocket(this.url);
    } catch (err) {
      this.scheduleRetry(err instanceof Error ? err.message : String(err));
      return;
    }

    this.socket.onopen = () => {
      this.retries = 0;
      this.statusHandler?.("connected");
      // anything queued while disconnected goes out now
      const pending = this.queue;
      this.queue = [];
      for (const m of pending) this.send(m);
    };

    this.socket.onmessage = (ev) => {
      try {
        this.handler?.(JSON.parse(ev.data as string) as Envelope);
      } catch {
        /* a peer sent something unparseable; ignoring it is safer than throwing */
      }
    };

    this.socket.onerror = () => {
      this.statusHandler?.("error", `Could not reach ${this.label}`);
    };

    this.socket.onclose = () => {
      if (!this.closed) this.scheduleRetry("connection closed");
    };
  }

  /** Exponential backoff, capped — a server that is down should not be hammered. */
  private scheduleRetry(detail: string) {
    this.statusHandler?.("disconnected", detail);
    if (this.closed) return;
    const delay = Math.min(30_000, 1000 * Math.pow(2, this.retries++));
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  send(message: Envelope) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    } else if (message.type === "changes") {
      // presence is ephemeral and not worth queueing; edits are
      this.queue.push(message);
      if (this.queue.length > 200) this.queue.shift();
    }
  }

  close() {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.socket?.close();
    this.socket = null;
    this.statusHandler?.("disconnected");
  }

  onMessage(handler: (m: Envelope) => void) {
    this.handler = handler;
  }

  onStatus(handler: (s: TransportStatus, d?: string) => void) {
    this.statusHandler = handler;
  }
}

/* ────────────────────────────────── misc ───────────────────────────────── */

const PEER_COLORS = [
  "#6ee7c4",
  "#7cb8ff",
  "#c8a2ff",
  "#ff9ec4",
  "#ffb46b",
  "#f5e07a",
  "#8de88d",
  "#6fd7e8",
];

/** Stable colour per peer, so a collaborator keeps the same colour across a session. */
export function peerColor(peerId: string): string {
  let hash = 0;
  for (let i = 0; i < peerId.length; i++) hash = (hash * 31 + peerId.charCodeAt(i)) >>> 0;
  return PEER_COLORS[hash % PEER_COLORS.length];
}
