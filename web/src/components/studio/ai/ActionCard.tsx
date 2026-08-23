"use client";

import { useState } from "react";
import { AlertTriangle, Check, Loader2, RotateCcw, X } from "lucide-react";
import clsx from "clsx";
import { useStudio } from "@/state/store";
import { applyProposal, rejectProposal } from "@/lib/ai/orchestrator";
import { withEditedParam, type ProposedAction } from "@/lib/ai/actions";
import { validateAction } from "@/lib/ai/validator";

/**
 * The confirmation surface for a single AI action.
 *
 * Requirements this satisfies:
 *   - the user sees exactly what will change, in their own terms, before it happens
 *   - destructive actions are visually distinct and never one-click
 *   - the user can edit the value before applying, and that edit is recorded as
 *     "modified" feedback rather than a plain accept (§35)
 *   - applying creates a checkpoint, so Revert is always available afterwards
 */
export function ActionCard({
  proposal,
  onResolved,
}: {
  proposal: ProposedAction;
  onResolved?(status: "applied" | "rejected"): void;
}) {
  const doc = useStudio((s) => s.doc);
  const toast = useStudio((s) => s.toast);
  const [current, setCurrent] = useState(proposal);
  const [state, setState] = useState<"pending" | "applying" | "applied" | "rejected" | "failed">("pending");
  const [error, setError] = useState<string | null>(null);
  const [appliedRecordId, setAppliedRecordId] = useState<string | null>(null);
  const [edited, setEdited] = useState(false);

  // re-validate live so the card reflects the current document, not the moment it was made
  const validation = doc ? validateAction(doc, current.action) : null;
  const stale = validation && !validation.ok;

  async function apply() {
    setState("applying");
    setError(null);
    const result = await applyProposal(current, { modified: edited });
    if (result.ok) {
      setState("applied");
      setAppliedRecordId(result.record?.id ?? null);
      onResolved?.("applied");
    } else {
      setState("failed");
      setError(result.reason ?? "Unknown error");
    }
  }

  async function reject() {
    await rejectProposal(current);
    setState("rejected");
    onResolved?.("rejected");
  }

  async function revert() {
    const record = useStudio.getState().aiActions.find((a) => a.id === appliedRecordId);
    if (!record) return;
    const { revertAction } = await import("@/lib/ai/orchestrator");
    const r = await revertAction(record);
    if (r.ok) {
      setState("pending");
      setAppliedRecordId(null);
    } else {
      toast({ kind: "error", title: "Could not revert", detail: r.reason, ttl: 6000 });
    }
  }

  const riskStyles = {
    safe: "border-ink-750",
    moderate: "border-warn/40",
    destructive: "border-danger/50",
  }[current.risk];

  return (
    <div className={clsx("panel p-2.5", riskStyles, state === "rejected" && "opacity-45")}>
      <div className="flex items-start gap-2">
        <div className="flex-1 min-w-0">
          <div className="text-2xs text-ink-100 leading-relaxed">
            {validation?.ok ? validation.summary : current.summary}
          </div>

          {current.risk === "destructive" && (
            <div className="flex items-center gap-1.5 mt-1.5 text-[9px] text-danger">
              <AlertTriangle size={10} />
              Destructive — a checkpoint is saved first, so this stays revertible.
            </div>
          )}

          {current.rationale && (
            <div className="text-[10px] text-ink-400 mt-1.5 leading-relaxed">{current.rationale}</div>
          )}
        </div>

        {state === "applied" && (
          <span className="chip text-accent border-accent-dim/40 shrink-0">
            <Check size={9} /> applied
          </span>
        )}
      </div>

      {/* editable parameters */}
      {state === "pending" && current.editable.length > 0 && (
        <div className="mt-2 space-y-1.5">
          {current.editable.map((p) => (
            <div key={p.path} className="flex items-center gap-2">
              <span className="text-[9px] text-ink-400 w-16 shrink-0 truncate">{p.label}</span>
              {p.kind === "number" ? (
                <>
                  <input
                    type="range"
                    className="slider flex-1"
                    min={p.min ?? 0}
                    max={p.max ?? 1}
                    step={p.step ?? 0.01}
                    value={Number(currentValue(current, p.path, p.value))}
                    onChange={(e) => {
                      setEdited(true);
                      setCurrent({
                        ...current,
                        action: withEditedParam(current.action, p.path, Number(e.target.value)),
                        editable: current.editable.map((x) =>
                          x.path === p.path ? { ...x, value: Number(e.target.value) } : x,
                        ),
                      });
                    }}
                  />
                  <span className="mono text-[9px] text-ink-200 w-14 text-right shrink-0">
                    {Number(currentValue(current, p.path, p.value)).toFixed(2)}
                    {p.unit ? ` ${p.unit}` : ""}
                  </span>
                </>
              ) : (
                <input
                  className="input h-5 text-[10px]"
                  value={String(currentValue(current, p.path, p.value))}
                  onChange={(e) => {
                    setEdited(true);
                    setCurrent({
                      ...current,
                      action: withEditedParam(current.action, p.path, e.target.value),
                      editable: current.editable.map((x) =>
                        x.path === p.path ? { ...x, value: e.target.value } : x,
                      ),
                    });
                  }}
                />
              )}
            </div>
          ))}
          {edited && (
            <div className="text-[9px] text-ink-500">
              Edited — this is recorded as a correction, which is more useful feedback than a plain accept.
            </div>
          )}
        </div>
      )}

      {stale && state === "pending" && (
        <div className="mt-2 text-[10px] text-warn flex items-start gap-1.5">
          <AlertTriangle size={10} className="mt-0.5 shrink-0" />
          <span>No longer applicable: {validation.reason}</span>
        </div>
      )}

      {error && (
        <div className="mt-2 text-[10px] text-danger flex items-start gap-1.5">
          <AlertTriangle size={10} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="flex items-center gap-1.5 mt-2">
        {state === "pending" && (
          <>
            <button
              className={clsx("btn h-6", current.risk === "destructive" ? "btn-danger" : "btn-primary")}
              onClick={() => void apply()}
              disabled={!!stale}
            >
              Apply
            </button>
            <button className="btn btn-ghost h-6" onClick={() => void reject()}>
              <X size={11} />
              Dismiss
            </button>
          </>
        )}
        {state === "applying" && (
          <span className="text-[10px] text-ink-400 flex items-center gap-1.5">
            <Loader2 size={10} className="animate-spin" />
            Applying…
          </span>
        )}
        {state === "applied" && appliedRecordId && (
          <>
            <button className="btn btn-ghost h-6" onClick={() => void revert()}>
              <RotateCcw size={11} />
              Revert
            </button>
            <Rating actionId={appliedRecordId} />
          </>
        )}
        {state === "failed" && (
          <button className="btn h-6" onClick={() => setState("pending")}>
            Try again
          </button>
        )}
      </div>
    </div>
  );
}

function currentValue(p: ProposedAction, path: string, fallback: number | string) {
  const parts = path.split(".");
  let cursor: unknown = p.action;
  for (const part of parts) {
    if (typeof cursor !== "object" || cursor === null) return fallback;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor === undefined ? fallback : (cursor as number | string);
}

/** Star rating on applied actions — the explicit half of the feedback dataset. */
function Rating({ actionId }: { actionId: string }) {
  const [value, setValue] = useState(0);
  return (
    <div className="flex items-center gap-0.5 ml-auto" title="Was this a good suggestion?">
      {[1, 2, 3].map((n) => (
        <button
          key={n}
          className={clsx("text-[11px]", n <= value ? "text-warn" : "text-ink-600 hover:text-ink-400")}
          onClick={async () => {
            setValue(n);
            const { rateAction } = await import("@/lib/ai/orchestrator");
            await rateAction(actionId, n);
          }}
        >
          ★
        </button>
      ))}
    </div>
  );
}
