"use client";

import { useEffect } from "react";
import { useStudio } from "@/state/store";
import { Toasts } from "./Toasts";
import { CommandPalette } from "./CommandPalette";

/**
 * Boots the store once, mounts the always-available overlays (toasts, command
 * palette) and installs the global keyboard layer.
 *
 * Kept deliberately thin: it must not re-render on transport ticks, so it reads
 * nothing that changes during playback.
 */
export function AppShell({ children }: { children: React.ReactNode }) {
  const init = useStudio((s) => s.init);

  useEffect(() => {
    void init();
  }, [init]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);

      const mod = e.metaKey || e.ctrlKey;

      // Command palette works even while typing — that's the point of it.
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        const s = useStudio.getState();
        s.setCommandPalette(!s.commandPaletteOpen);
        return;
      }

      if (typing) return;
      const s = useStudio.getState();

      if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        s.undo();
        return;
      }
      if (mod && (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))) {
        e.preventDefault();
        s.redo();
        return;
      }
      if (mod && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void s.saveNow();
        return;
      }

      if (!s.doc) return;

      switch (e.key) {
        case " ":
          e.preventDefault();
          void s.togglePlay();
          break;
        case "Enter":
          e.preventDefault();
          s.seek(0);
          break;
        case "Escape":
          s.clearSelection();
          break;
        case "l":
        case "L":
          s.toggleLoop();
          break;
        case "m":
        case "M":
          s.toggleMetronome();
          break;
        case "r":
        case "R":
          void s.startRecord();
          break;
      }
    };

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Warn before losing unsaved work.
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (useStudio.getState().dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  return (
    <div className="h-full w-full flex flex-col bg-ink-950">
      {children}
      <Toasts />
      <CommandPalette />
    </div>
  );
}
