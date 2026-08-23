"use client";

import { useState } from "react";
import { Check, MapPin, MessageSquare, Send, Trash2, Users } from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { formatTime } from "@/lib/project";

/**
 * Project notes / comments.
 *
 * Persisted per project and anchored optionally to a track and timeline position.
 * Real-time multi-user presence is a backend feature (see server/collab.py) — until a
 * collaboration server is connected this is honestly presented as single-user notes
 * rather than pretending other people are online.
 */
export function CommentsPanel() {
  const doc = useStudio((s) => s.doc)!;
  const comments = useStudio((s) => s.comments);
  const addComment = useStudio((s) => s.addComment);
  const toggleResolved = useStudio((s) => s.toggleCommentResolved);
  const removeComment = useStudio((s) => s.removeComment);
  const position = useStudio((s) => s.position);
  const selection = useStudio((s) => s.selection);
  const seek = useStudio((s) => s.seek);
  const select = useStudio((s) => s.select);

  const [body, setBody] = useState("");
  const [anchor, setAnchor] = useState(true);
  const [showResolved, setShowResolved] = useState(false);

  const visible = comments.filter((c) => showResolved || !c.resolved);
  const anchoredTrack = selection.trackIds[0] ?? null;

  return (
    <div className="h-full flex flex-col">
      <div className="h-8 shrink-0 border-b border-ink-800 flex items-center px-2 gap-2">
        <span className="text-2xs text-ink-300">
          {comments.filter((c) => !c.resolved).length} open
        </span>
        <button
          className={clsx("btn btn-ghost h-5 !text-[9px] ml-auto", showResolved && "btn-active")}
          onClick={() => setShowResolved((v) => !v)}
        >
          {showResolved ? "Hide resolved" : "Show resolved"}
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
        {visible.length === 0 && (
          <div className="text-center pt-8 px-3">
            <MessageSquare size={18} className="text-ink-600 mx-auto mb-2" />
            <div className="text-2xs text-ink-200 mb-1">No notes yet</div>
            <p className="text-[10px] text-ink-500 leading-relaxed">
              Leave yourself notes anchored to a moment in the track — &ldquo;vocal pitchy
              here&rdquo;, &ldquo;drop the pad in the second chorus&rdquo;. They persist with the
              project.
            </p>
          </div>
        )}

        {visible.map((c) => {
          const track = c.trackId ? doc.tracks.find((t) => t.id === c.trackId) : null;
          return (
            <div key={c.id} className={clsx("panel p-2", c.resolved && "opacity-50")}>
              <div className="flex items-start gap-1.5">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5 mb-1">
                    <span className="text-[9px] text-ink-400">{c.author}</span>
                    <span className="text-[9px] text-ink-600">
                      {new Date(c.createdAt).toLocaleString()}
                    </span>
                  </div>
                  <div className="text-2xs text-ink-200 leading-relaxed whitespace-pre-wrap">
                    {c.body}
                  </div>
                  {(c.time !== null || track) && (
                    <button
                      className="flex items-center gap-1 mt-1.5 text-[9px] text-accent hover:underline"
                      onClick={() => {
                        if (c.time !== null) seek(c.time);
                        if (c.trackId) select({ trackIds: [c.trackId] });
                      }}
                    >
                      <MapPin size={8} />
                      {track ? track.name : "project"}
                      {c.time !== null && ` · ${formatTime(c.time, false)}`}
                    </button>
                  )}
                </div>
                <div className="flex flex-col gap-1 shrink-0">
                  <button
                    className={clsx("text-ink-600 hover:text-accent", c.resolved && "text-accent")}
                    onClick={() => void toggleResolved(c.id)}
                    title={c.resolved ? "Reopen" : "Resolve"}
                  >
                    <Check size={11} />
                  </button>
                  <button
                    className="text-ink-600 hover:text-danger"
                    onClick={() => void removeComment(c.id)}
                  >
                    <Trash2 size={10} />
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <div className="shrink-0 border-t border-ink-800 p-2 space-y-1.5">
        <textarea
          className="input !h-auto py-1.5 resize-none leading-relaxed"
          rows={2}
          placeholder="Leave a note…"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && body.trim()) {
              e.preventDefault();
              void addComment(body, anchor ? anchoredTrack : null, anchor ? position : null);
              setBody("");
            }
          }}
        />
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-[9px] text-ink-400">
            <input type="checkbox" checked={anchor} onChange={(e) => setAnchor(e.target.checked)} />
            Anchor to {formatTime(position, false)}
            {anchoredTrack && ` on ${doc.tracks.find((t) => t.id === anchoredTrack)?.name}`}
          </label>
          <button
            className="btn btn-primary h-6 ml-auto"
            disabled={!body.trim()}
            onClick={() => {
              void addComment(body, anchor ? anchoredTrack : null, anchor ? position : null);
              setBody("");
            }}
          >
            <Send size={10} />
            Post
          </button>
        </div>

        <div className="flex items-start gap-1.5 text-[9px] text-ink-600 leading-relaxed pt-1 border-t border-ink-800">
          <Users size={9} className="mt-0.5 shrink-0" />
          <span>
            Single-user notes. Live multi-user presence needs the collaboration server —
            see <code className="text-ink-500">server/</code> in the repo.
          </span>
        </div>
      </div>
    </div>
  );
}
