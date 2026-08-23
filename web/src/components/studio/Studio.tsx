"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Loader2 } from "lucide-react";
import { useStudio } from "@/state/store";
import { TransportBar } from "./TransportBar";
import { TrackArea } from "./TrackArea";
import { BottomPanel } from "./BottomPanel";
import { RightPanel } from "./RightPanel";

/**
 * Studio layout.
 *
 *  ┌────────────────────────────────────────────────────┐
 *  │ TransportBar                                       │
 *  ├──────────────┬──────────────────────┬──────────────┤
 *  │ track heads  │ timeline (canvas)    │ right panel  │
 *  ├──────────────┴──────────────────────┴──────────────┤
 *  │ bottom panel — mixer / piano roll / analyzer       │
 *  └────────────────────────────────────────────────────┘
 *
 * Panels are resizable and every one reads from the same store.
 */
export function Studio({ projectId }: { projectId: string }) {
  const router = useRouter();
  const doc = useStudio((s) => s.doc);
  const openProject = useStudio((s) => s.openProject);
  const closeProject = useStudio((s) => s.closeProject);
  const loadingId = useStudio((s) => s.loadingProjectId);
  const loadError = useStudio((s) => s.loadError);
  const projectsLoaded = useStudio((s) => s.projectsLoaded);

  const [notFound, setNotFound] = useState(false);
  const [bottomHeight, setBottomHeight] = useState(248);
  const [rightWidth, setRightWidth] = useState(360);

  useEffect(() => {
    if (!projectsLoaded) return;
    if (doc?.id === projectId) return;
    let cancelled = false;
    void openProject(projectId).then((ok) => {
      if (!cancelled && !ok) setNotFound(true);
    });
    return () => {
      cancelled = true;
    };
  }, [projectId, projectsLoaded, doc?.id, openProject]);

  // Stop audio and release decoded buffers when leaving the studio.
  useEffect(() => {
    return () => {
      closeProject();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (notFound) {
    return (
      <div className="h-full grid place-items-center">
        <div className="text-center max-w-sm">
          <AlertTriangle size={22} className="text-warn mx-auto mb-3" />
          <div className="text-sm text-ink-100 mb-1.5">Project not found</div>
          <div className="text-xs text-ink-400 mb-4">
            {loadError ?? `No project with the id "${projectId}" exists in this browser's storage.`}
          </div>
          <button className="btn btn-primary" onClick={() => router.push("/")}>
            Back to projects
          </button>
        </div>
      </div>
    );
  }

  if (!doc || loadingId === projectId) {
    return (
      <div className="h-full grid place-items-center text-ink-400 text-xs gap-2">
        <Loader2 size={18} className="animate-spin" />
        Loading project…
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <TransportBar />

      <div className="flex-1 flex overflow-hidden min-h-0">
        <div className="flex-1 flex flex-col overflow-hidden min-w-0">
          <div className="flex-1 overflow-hidden min-h-0">
            <TrackArea />
          </div>

          <Divider
            orientation="horizontal"
            onDelta={(d) => setBottomHeight((h) => Math.max(0, Math.min(620, h - d)))}
          />

          <div style={{ height: bottomHeight }} className="shrink-0 overflow-hidden">
            <BottomPanel height={bottomHeight} />
          </div>
        </div>

        <Divider
          orientation="vertical"
          onDelta={(d) => setRightWidth((w) => Math.max(0, Math.min(680, w - d)))}
        />

        <div style={{ width: rightWidth }} className="shrink-0 overflow-hidden border-l border-ink-800">
          <RightPanel />
        </div>
      </div>
    </div>
  );
}

/** Drag handle for the resizable panel edges. */
function Divider({
  orientation,
  onDelta,
}: {
  orientation: "horizontal" | "vertical";
  onDelta(delta: number): void;
}) {
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!dragging) return;
    const move = (e: MouseEvent) => {
      onDelta(orientation === "horizontal" ? e.movementY : e.movementX);
    };
    const up = () => setDragging(false);
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
    document.body.style.cursor = orientation === "horizontal" ? "row-resize" : "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [dragging, onDelta, orientation]);

  return (
    <div
      role="separator"
      aria-orientation={orientation}
      className={
        orientation === "horizontal"
          ? "h-1 shrink-0 cursor-row-resize bg-ink-800 hover:bg-accent-dim transition-colors"
          : "w-1 shrink-0 cursor-col-resize bg-ink-800 hover:bg-accent-dim transition-colors"
      }
      onMouseDown={() => setDragging(true)}
    />
  );
}
