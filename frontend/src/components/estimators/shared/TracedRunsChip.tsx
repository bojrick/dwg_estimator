import React, { useState } from 'react';
import { X } from 'lucide-react';
import type { TracedLinearRun } from './CadEstimatorCanvas';

interface TracedRunsChipProps {
  runs: TracedLinearRun[];
  onDeleteRun: (runId: string) => void;
  color?: string;
}

/**
 * Compact expandable chip displaying traced CAD linear runs with per-run delete.
 */
export const TracedRunsChip: React.FC<TracedRunsChipProps> = ({ runs, onDeleteRun, color }) => {
  const [expanded, setExpanded] = useState(false);

  if (!runs || runs.length === 0) return null;

  const totalM = runs.reduce((sum, r) => sum + (Number(r.lengthM) || 0), 0);
  const dotColor = color || runs[0]?.color || '#f59e0b';

  return (
    <div className="pt-1 space-y-1">
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setExpanded((v) => !v);
        }}
        className="inline-flex items-center gap-1.5 text-[10px] font-mono px-2 py-1 sm:px-1.5 sm:py-0.5 rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-white/[0.1] transition-colors tabular-nums"
        title="Click to inspect or remove traced CAD runs"
      >
        <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: dotColor }} />
        <span>
          {runs.length} traced {runs.length === 1 ? 'run' : 'runs'} · {totalM.toFixed(1)}m
        </span>
      </button>

      {expanded && (
        <div className="space-y-1">
          {runs.map((run, idx) => {
            const segCount = Math.max(1, (run.points?.length || 2) - 1);
            return (
              <div
                key={run.id}
                className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-zinc-950/90 border border-white/[0.08] text-[11px] font-mono text-zinc-300 tabular-nums"
              >
                <span className="inline-flex items-center gap-1.5 truncate">
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: run.color || dotColor }}
                  />
                  <span>
                    Run {idx + 1} · {run.lengthM.toFixed(1)}m ({segCount}{' '}
                    {segCount === 1 ? 'seg' : 'segs'})
                  </span>
                </span>
                <button
                  type="button"
                  title="Remove traced run and subtract length"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteRun(run.id);
                  }}
                  className="min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 p-1 text-zinc-400 hover:text-rose-400 inline-flex items-center justify-center rounded shrink-0"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
