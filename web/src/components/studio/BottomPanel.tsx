"use client";

import clsx from "clsx";
import { Activity, ChevronDown, Piano, SlidersHorizontal } from "lucide-react";
import { useStudio, type BottomPanel as PanelId } from "@/state/store";
import { Mixer } from "./Mixer";
import { PianoRoll } from "./PianoRoll";
import { Analyzer } from "./Analyzer";

const TABS: { id: PanelId; label: string; icon: React.ReactNode }[] = [
  { id: "mixer", label: "Mixer", icon: <SlidersHorizontal size={12} /> },
  { id: "piano", label: "Piano Roll", icon: <Piano size={12} /> },
  { id: "analyzer", label: "Analyzer", icon: <Activity size={12} /> },
];

export function BottomPanel({ height }: { height: number }) {
  const panel = useStudio((s) => s.bottomPanel);
  const setPanel = useStudio((s) => s.setBottomPanel);

  return (
    <div className="h-full flex flex-col bg-ink-900 border-t border-ink-800">
      <div className="h-8 shrink-0 border-b border-ink-800 flex items-center px-2 gap-1">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={clsx("btn btn-ghost h-6", panel === t.id && "btn-active")}
            onClick={() => setPanel(t.id)}
          >
            {t.icon}
            {t.label}
          </button>
        ))}
        <button
          className="btn btn-ghost btn-icon ml-auto"
          onClick={() => setPanel("none")}
          title="Collapse panel"
        >
          <ChevronDown size={13} />
        </button>
      </div>

      <div className="flex-1 overflow-hidden min-h-0">
        {panel === "mixer" && <Mixer />}
        {panel === "piano" && <PianoRoll height={height - 32} />}
        {panel === "analyzer" && <Analyzer />}
        {panel === "none" && (
          <div className="h-full grid place-items-center text-2xs text-ink-500">
            Panel collapsed — pick a tab above.
          </div>
        )}
      </div>
    </div>
  );
}
