"use client";

import { useEffect, useState } from "react";
import { Cast, Loader2, Users, WifiOff } from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { getCollabSession, type SessionState } from "@/lib/collab/session";

/**
 * Presence indicator and session control for the transport bar.
 *
 * "This browser" uses BroadcastChannel and genuinely works right now — open the same
 * project in a second tab and edits flow both ways. "Server" needs the relay in
 * server/app/collab.py to be running.
 */
export function CollabBar() {
  const [state, setState] = useState<SessionState | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const toast = useStudio((s) => s.toast);
  const endpoint = useStudio((s) => s.settings.aiEndpoint);

  useEffect(() => {
    const unsubscribe = getCollabSession().subscribe(setState);
    return () => {
      unsubscribe();
    };
  }, []);

  // a session belongs to one project; leaving the studio ends it
  useEffect(() => {
    return () => {
      if (getCollabSession().isActive) getCollabSession().stop();
    };
  }, []);

  if (!state) return null;

  const start = (mode: "local" | "remote") => {
    try {
      getCollabSession().start(mode);
      setMenuOpen(false);
      toast({
        kind: "info",
        title: mode === "local" ? "Sharing with this browser" : "Connecting to the relay",
        detail:
          mode === "local"
            ? "Open this project in another tab or window and edits sync both ways."
            : `Connecting to ${endpoint}. The relay must be running.`,
        ttl: 6000,
      });
    } catch (err) {
      toast({
        kind: "error",
        title: "Could not start the session",
        detail: err instanceof Error ? err.message : String(err),
        ttl: 7000,
      });
    }
  };

  const peerCount = state.peers.length;

  return (
    <div className="relative flex items-center gap-1.5">
      {state.active && peerCount > 0 && (
        <div className="flex items-center -space-x-1.5">
          {state.peers.slice(0, 4).map((p) => (
            <span
              key={p.peerId}
              className="w-4 h-4 rounded-full border border-ink-900 grid place-items-center text-[8px] font-semibold text-ink-950"
              style={{ background: p.color }}
              title={`${p.name}${p.playhead !== null ? " — playing" : ""}`}
            >
              {p.name.slice(0, 1).toUpperCase()}
            </span>
          ))}
          {peerCount > 4 && (
            <span className="w-4 h-4 rounded-full bg-ink-700 border border-ink-900 grid place-items-center text-[8px] text-ink-200">
              +{peerCount - 4}
            </span>
          )}
        </div>
      )}

      <button
        className={clsx(
          "btn btn-ghost h-6 px-1.5",
          state.active && state.status === "connected" && "text-accent",
          state.status === "error" && "text-danger",
        )}
        onClick={() => setMenuOpen((v) => !v)}
        title={
          state.active
            ? `${state.status} · ${state.label}${state.detail ? ` — ${state.detail}` : ""}`
            : "Share this project"
        }
      >
        {!state.active ? (
          <Users size={12} />
        ) : state.status === "connecting" ? (
          <Loader2 size={12} className="animate-spin" />
        ) : state.status === "connected" ? (
          <Cast size={12} />
        ) : (
          <WifiOff size={12} />
        )}
        {state.active && <span className="mono text-2xs">{peerCount}</span>}
      </button>

      {menuOpen && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setMenuOpen(false)} />
          <div className="absolute right-0 top-7 z-40 w-72 panel p-2.5 shadow-2xl">
            <div className="label mb-2">Collaboration</div>

            {!state.active ? (
              <>
                <button className="btn w-full justify-start mb-1.5" onClick={() => start("local")}>
                  <Users size={11} />
                  Share with this browser
                </button>
                <p className="text-[10px] text-ink-500 leading-relaxed mb-2.5">
                  Syncs across tabs and windows on this machine over BroadcastChannel. No
                  server, no account — open the project in a second window and try it.
                </p>

                <button className="btn w-full justify-start mb-1.5" onClick={() => start("remote")}>
                  <Cast size={11} />
                  Connect to relay
                </button>
                <p className="text-[10px] text-ink-500 leading-relaxed">
                  Connects to <span className="mono">{endpoint}</span> for collaborators on other
                  machines. Requires the relay in <span className="mono">server/</span> to be
                  running; set the address in Settings › AI.
                </p>
              </>
            ) : (
              <>
                <div className="flex items-center gap-2 mb-2">
                  <span
                    className={clsx(
                      "w-1.5 h-1.5 rounded-full",
                      state.status === "connected"
                        ? "bg-accent"
                        : state.status === "connecting"
                          ? "bg-warn"
                          : "bg-danger",
                    )}
                  />
                  <span className="text-2xs text-ink-200 capitalize">{state.status}</span>
                  <span className="text-[10px] text-ink-500 truncate">{state.label}</span>
                </div>
                {state.detail && (
                  <div className="text-[10px] text-ink-500 mb-2">{state.detail}</div>
                )}

                <div className="space-y-1 mb-2.5">
                  {state.self && <PeerRow presence={state.self} isSelf />}
                  {state.peers.map((p) => (
                    <PeerRow key={p.peerId} presence={p} />
                  ))}
                  {state.peers.length === 0 && (
                    <div className="text-[10px] text-ink-500 py-1">
                      Nobody else is here yet.
                      {state.mode === "local"
                        ? " Open this project in another tab."
                        : " Share the project id with a collaborator."}
                    </div>
                  )}
                </div>

                <button
                  className="btn btn-danger w-full"
                  onClick={() => {
                    getCollabSession().stop();
                    setMenuOpen(false);
                  }}
                >
                  Leave session
                </button>
              </>
            )}

            <p className="text-[9px] text-ink-600 leading-relaxed mt-2.5 pt-2 border-t border-ink-800">
              Edits merge per entity with last-writer-wins. Two people editing different
              tracks always both survive; two people dragging the same clip resolve to one
              of the two, deterministically. Notes inside a single MIDI clip are not
              merged note-by-note.
            </p>
          </div>
        </>
      )}
    </div>
  );
}

function PeerRow({ presence, isSelf }: { presence: { peerId: string; name: string; color: string; playhead: number | null; selectedTrackIds: string[] }; isSelf?: boolean }) {
  const doc = useStudio((s) => s.doc);
  const trackName =
    presence.selectedTrackIds.length && doc
      ? doc.tracks.find((t) => t.id === presence.selectedTrackIds[0])?.name
      : null;

  return (
    <div className="flex items-center gap-2">
      <span
        className="w-3.5 h-3.5 rounded-full grid place-items-center text-[8px] font-semibold text-ink-950 shrink-0"
        style={{ background: presence.color }}
      >
        {presence.name.slice(0, 1).toUpperCase()}
      </span>
      <span className="text-2xs text-ink-200 truncate">
        {presence.name}
        {isSelf && <span className="text-ink-500"> (you)</span>}
      </span>
      <span className="text-[9px] text-ink-500 ml-auto truncate">
        {presence.playhead !== null ? "playing" : trackName ? `on ${trackName}` : "idle"}
      </span>
    </div>
  );
}
