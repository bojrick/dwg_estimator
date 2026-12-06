import React from 'react';
import { Crosshair, GitCompare, X } from 'lucide-react';
import {
  OverlayAlignMode,
  OverlayColorMode,
  SiblingPlanOption,
} from './revisionOverlay';

export interface RevisionOverlayPopoverProps {
  sheets: any[];
  activeSheetId: string;
  siblingPlans?: SiblingPlanOption[];
  sourceKind: 'sheet' | 'plan';
  selectedSourceId: string | null;
  onSelectSheet: (sheetId: string) => void;
  onSelectPlan: (planId: number) => void;
  isLoadingSource?: boolean;
  sourceError?: string | null;
  colorMode: OverlayColorMode;
  onChangeColorMode: (mode: OverlayColorMode) => void;
  opacity: number;
  onChangeOpacity: (v: number) => void;
  alignMode: OverlayAlignMode;
  onChangeAlignMode: (mode: Exclude<OverlayAlignMode, 'manual'>) => void;
  onStartTwoPointAlign: () => void;
  onClear: () => void;
  onClose: () => void;
}

export const RevisionOverlayPopover: React.FC<RevisionOverlayPopoverProps> = ({
  sheets,
  activeSheetId,
  siblingPlans = [],
  sourceKind,
  selectedSourceId,
  onSelectSheet,
  onSelectPlan,
  isLoadingSource = false,
  sourceError = null,
  colorMode,
  onChangeColorMode,
  opacity,
  onChangeOpacity,
  alignMode,
  onChangeAlignMode,
  onStartTwoPointAlign,
  onClear,
  onClose,
}) => {
  const otherSheets = (sheets || []).filter((s) => s && s.id && s.id !== activeSheetId);
  const hasOverlay = Boolean(selectedSourceId);

  return (
    <div
      className="w-72 sm:w-80 rounded-xl bg-zinc-900 border border-zinc-700/80 p-3 space-y-3 z-50 text-xs text-zinc-200 shadow-xl"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/[0.08]">
        <div className="flex items-center gap-1.5 font-medium text-zinc-100">
          <GitCompare className="w-3.5 h-3.5 text-amber-400" />
          <span>Compare revision</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-1 rounded-md text-zinc-400 hover:text-white hover:bg-zinc-800"
          aria-label="Close compare popover"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Sheet in this plan */}
      <div className="space-y-1">
        <label className="block text-[11px] text-zinc-400">Sheet in this plan</label>
        <select
          value={sourceKind === 'sheet' && selectedSourceId ? selectedSourceId : ''}
          onChange={(e) => {
            if (e.target.value) onSelectSheet(e.target.value);
          }}
          disabled={otherSheets.length === 0}
          className="w-full min-h-[34px] px-2.5 py-1 rounded-lg bg-zinc-950 border border-white/[0.08] text-xs text-zinc-200 focus:outline-none focus:border-amber-400/60 disabled:opacity-50"
        >
          <option value="">
            {otherSheets.length === 0 ? 'No other sheets in this plan' : 'Select sheet to overlay…'}
          </option>
          {otherSheets.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name || s.id}
            </option>
          ))}
        </select>
      </div>

      {/* Sibling plan in project */}
      {siblingPlans.length > 0 && (
        <div className="space-y-1">
          <label className="block text-[11px] text-zinc-400">Plan in this project</label>
          <select
            value={sourceKind === 'plan' && selectedSourceId ? selectedSourceId : ''}
            onChange={(e) => {
              const id = Number(e.target.value);
              if (Number.isFinite(id) && id > 0) onSelectPlan(id);
            }}
            className="w-full min-h-[34px] px-2.5 py-1 rounded-lg bg-zinc-950 border border-white/[0.08] text-xs text-zinc-200 focus:outline-none focus:border-amber-400/60"
          >
            <option value="">Select sibling plan…</option>
            {siblingPlans.map((p) => (
              <option key={p.id} value={String(p.id)}>
                {p.name}
                {p.discipline ? ` (${p.discipline})` : ''}
              </option>
            ))}
          </select>
        </div>
      )}

      {isLoadingSource && (
        <p className="text-[11px] text-zinc-400">Loading comparison drawing…</p>
      )}
      {sourceError && (
        <p className="text-[11px] text-rose-400">{sourceError}</p>
      )}

      {/* Color Mode */}
      <div className="space-y-1">
        <span className="block text-[11px] text-zinc-400">Color mode</span>
        <div className="grid grid-cols-3 gap-1 p-0.5 rounded-lg bg-zinc-950 border border-white/[0.08]">
          {[
            { id: 'diff' as const, label: 'Cyan / Red' },
            { id: 'swap' as const, label: 'Swap' },
            { id: 'neutral' as const, label: 'Neutral' },
          ].map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => onChangeColorMode(m.id)}
              className={`py-1 px-1.5 rounded-md text-[11px] font-medium transition-colors ${
                colorMode === m.id
                  ? 'bg-zinc-800 text-zinc-100 border border-white/[0.1]'
                  : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      {/* Opacity */}
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-zinc-400">Overlay opacity</span>
          <span className="font-mono tabular-nums text-zinc-300">
            {Math.round(opacity * 100)}%
          </span>
        </div>
        <input
          type="range"
          min={10}
          max={100}
          step={5}
          value={Math.round(opacity * 100)}
          onChange={(e) => onChangeOpacity(Number(e.target.value) / 100)}
          className="w-full accent-amber-400"
        />
      </div>

      {/* Alignment Controls */}
      <div className="space-y-1.5">
        <span className="block text-[11px] text-zinc-400">Alignment</span>
        <div className="grid grid-cols-4 gap-1">
          {(['auto', 'wcs', 'bbox'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              disabled={!hasOverlay}
              onClick={() => onChangeAlignMode(mode)}
              className={`py-1.5 px-1.5 rounded-md text-[11px] font-medium border transition-colors disabled:opacity-40 ${
                alignMode === mode
                  ? 'bg-zinc-800 text-zinc-100 border-white/[0.14]'
                  : 'bg-zinc-950 text-zinc-400 hover:text-zinc-200 border-white/[0.06]'
              }`}
            >
              {mode === 'auto' ? 'Auto' : mode === 'wcs' ? 'WCS' : 'Bbox'}
            </button>
          ))}
          <button
            type="button"
            disabled={!hasOverlay}
            onClick={onStartTwoPointAlign}
            className={`py-1.5 px-1.5 rounded-md text-[11px] font-medium border inline-flex items-center justify-center gap-1 transition-colors disabled:opacity-40 ${
              alignMode === 'manual'
                ? 'bg-amber-400/15 text-amber-300 border-amber-400/40'
                : 'bg-zinc-950 text-zinc-300 hover:text-white border-white/[0.06]'
            }`}
            title="Align using 1 or 2 shared reference points"
          >
            <Crosshair className="w-3 h-3" />
            <span>2-pt</span>
          </button>
        </div>
      </div>

      {/* Clear */}
      {hasOverlay && (
        <div className="pt-1 border-t border-white/[0.08] flex justify-end">
          <button
            type="button"
            onClick={onClear}
            className="px-2.5 py-1 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-white/[0.08] text-[11px] text-zinc-300 hover:text-white"
          >
            Clear overlay
          </button>
        </div>
      )}
    </div>
  );
};
