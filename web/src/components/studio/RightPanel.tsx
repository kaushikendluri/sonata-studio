"use client";

import clsx from "clsx";
import { GitBranch, LibraryBig, MessageSquare, Settings2, Sparkles } from "lucide-react";
import { useStudio, type RightPanel as PanelId } from "@/state/store";
import { AiPanel } from "./ai/AiPanel";
import { Inspector } from "./Inspector";
import { VersionsPanel } from "./VersionsPanel";
import { SamplesPanel } from "./SamplesPanel";
import { CommentsPanel } from "./CommentsPanel";

const TABS: { id: PanelId; label: string; icon: React.ReactNode }[] = [
  { id: "ai", label: "AI", icon: <Sparkles size={12} /> },
  { id: "inspector", label: "Inspector", icon: <Settings2 size={12} /> },
  { id: "versions", label: "Versions", icon: <GitBranch size={12} /> },
  { id: "samples", label: "Samples", icon: <LibraryBig size={12} /> },
  { id: "comments", label: "Notes", icon: <MessageSquare size={12} /> },
];

export function RightPanel() {
  const panel = useStudio((s) => s.rightPanel);
  const setPanel = useStudio((s) => s.setRightPanel);
  const commentCount = useStudio((s) => s.comments.filter((c) => !c.resolved).length);

  return (
    <div className="h-full flex flex-col bg-ink-900">
      <div className="h-8 shrink-0 border-b border-ink-800 flex items-center px-1.5 gap-0.5">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={clsx(
              "btn btn-ghost h-6 px-1.5 relative",
              panel === t.id && "btn-active",
            )}
            onClick={() => setPanel(t.id)}
            title={t.label}
          >
            {t.icon}
            <span className="hidden xl:inline">{t.label}</span>
            {t.id === "comments" && commentCount > 0 && (
              <span className="absolute -top-0.5 -right-0.5 w-3.5 h-3.5 rounded-full bg-accent text-ink-950 text-[8px] grid place-items-center font-semibold">
                {commentCount}
              </span>
            )}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-hidden min-h-0">
        {panel === "ai" && <AiPanel />}
        {panel === "inspector" && <Inspector />}
        {panel === "versions" && <VersionsPanel />}
        {panel === "samples" && <SamplesPanel />}
        {panel === "comments" && <CommentsPanel />}
        {panel === "none" && (
          <div className="h-full grid place-items-center text-2xs text-ink-500">
            Pick a tab above.
          </div>
        )}
      </div>
    </div>
  );
}
