"use client";

import { AlertTriangle, CheckCircle2, Info, Loader2, X } from "lucide-react";
import { useStudio } from "@/state/store";
import clsx from "clsx";

/**
 * Every long-running or fallible operation reports through here — imports, analysis,
 * exports, save failures. Errors are sticky (ttl 0) so a failure is never missed.
 */
export function Toasts() {
  const toasts = useStudio((s) => s.toasts);
  const dismiss = useStudio((s) => s.dismissToast);

  if (!toasts.length) return null;

  return (
    <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 w-80 pointer-events-none">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={clsx(
            "pointer-events-auto panel px-3 py-2.5 shadow-xl animate-in",
            t.kind === "error" && "border-danger/50 bg-danger/5",
            t.kind === "success" && "border-accent-dim/50",
          )}
          role={t.kind === "error" ? "alert" : "status"}
        >
          <div className="flex items-start gap-2">
            <span className="mt-0.5 shrink-0">
              {t.kind === "error" && <AlertTriangle size={14} className="text-danger" />}
              {t.kind === "success" && <CheckCircle2 size={14} className="text-accent" />}
              {t.kind === "info" && <Info size={14} className="text-ink-300" />}
              {t.kind === "progress" && (
                <Loader2 size={14} className="text-accent animate-spin" />
              )}
            </span>
            <div className="flex-1 min-w-0">
              <div className="text-xs font-medium text-ink-100">{t.title}</div>
              {t.detail && (
                <div className="text-2xs text-ink-300 mt-0.5 leading-relaxed break-words">
                  {t.detail}
                </div>
              )}
              {t.progress !== undefined && (
                <div className="mt-1.5 h-0.5 bg-ink-750 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-accent transition-all duration-300"
                    style={{ width: `${Math.round(t.progress * 100)}%` }}
                  />
                </div>
              )}
              {t.action && (
                <button
                  className="btn btn-primary mt-2 h-6"
                  onClick={() => {
                    t.action!.run();
                    dismiss(t.id);
                  }}
                >
                  {t.action.label}
                </button>
              )}
            </div>
            <button
              className="text-ink-400 hover:text-ink-100 shrink-0"
              onClick={() => dismiss(t.id)}
              aria-label="Dismiss"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
