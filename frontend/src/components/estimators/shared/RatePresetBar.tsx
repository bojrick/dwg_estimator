import React, { useEffect, useState, useCallback } from 'react';
import { Bookmark, Star, Trash2, Check, X } from 'lucide-react';
import {
  PresetDiscipline,
  RatePresetRecord,
  extractRateSpecPayload,
  listRatePresets,
  saveRatePreset,
  updateRatePreset,
  deleteRatePreset,
} from './ratePresets';
import { getStoredSession } from '../../../auth';

interface RatePresetBarProps {
  discipline: PresetDiscipline;
  currentParams: Record<string, any>;
  onApplyRates: (rates: Record<string, any>, presetName: string) => void;
  showToast: (msg: string) => void;
}

/**
 * Compact toolbar in Step 3 (Specs & rates) to save, apply, default, and delete rate presets.
 */
export const RatePresetBar: React.FC<RatePresetBarProps> = ({
  discipline,
  currentParams,
  onApplyRates,
  showToast,
}) => {
  const [presets, setPresets] = useState<RatePresetRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [showSaveForm, setShowSaveForm] = useState(false);
  const [presetName, setPresetName] = useState('');
  const [saveAsDefault, setSaveAsDefault] = useState(false);
  const [busy, setBusy] = useState(false);
  const isGuest = !getStoredSession()?.access_token;

  const refreshPresets = useCallback(async () => {
    try {
      const list = await listRatePresets(discipline);
      setPresets(list);
      const def = list.find((p) => p.is_default);
      if (def && !selectedId) {
        setSelectedId(String(def.id));
      }
    } catch {
      // keep existing state on transient error
    }
  }, [discipline, selectedId]);

  useEffect(() => {
    refreshPresets();
  }, [refreshPresets]);

  const selectedPreset = presets.find((p) => String(p.id) === selectedId) || null;

  const handleSelectChange = (val: string) => {
    setSelectedId(val);
    const chosen = presets.find((p) => String(p.id) === val);
    if (!chosen) return;
    onApplyRates(chosen.rates, chosen.name);
    showToast(`Applied rate preset "${chosen.name}"`);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = presetName.trim();
    if (!clean) {
      showToast('Enter a preset name');
      return;
    }
    setBusy(true);
    try {
      const payload = extractRateSpecPayload(currentParams, discipline);
      const saved = await saveRatePreset(discipline, clean, payload, saveAsDefault);
      const list = await listRatePresets(discipline);
      setPresets(list);
      setSelectedId(String(saved.id));
      setShowSaveForm(false);
      setPresetName('');
      showToast(`Saved "${saved.name}" rate preset`);
    } catch (err: any) {
      showToast(err?.message || 'Failed to save rate preset');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleDefault = async () => {
    if (!selectedPreset) return;
    setBusy(true);
    try {
      const nextDefault = !selectedPreset.is_default;
      await updateRatePreset(selectedPreset.id, { is_default: nextDefault });
      const list = await listRatePresets(discipline);
      setPresets(list);
      showToast(
        nextDefault
          ? `"${selectedPreset.name}" set as default for new plans`
          : `Cleared default flag on "${selectedPreset.name}"`
      );
    } catch {
      showToast('Failed to update default preset');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedPreset) return;
    setBusy(true);
    try {
      await deleteRatePreset(selectedPreset.id);
      const list = await listRatePresets(discipline);
      setPresets(list);
      setSelectedId('');
      showToast(`Deleted rate preset "${selectedPreset.name}"`);
    } catch {
      showToast('Failed to delete preset');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-2.5 sm:p-3 rounded-xl bg-zinc-900/70 border border-white/[0.08] space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <div className="inline-flex items-center gap-1.5 text-zinc-300 font-medium mr-1">
          <Bookmark className="w-3.5 h-3.5 text-amber-400" />
          <span>Rate presets</span>
          {isGuest && (
            <span
              className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-950 text-zinc-400 border border-white/[0.08]"
              title="Stored locally in this browser; sign in to sync across devices"
            >
              Local
            </span>
          )}
        </div>

        <select
          value={selectedId}
          onChange={(e) => handleSelectChange(e.target.value)}
          className="min-h-[36px] sm:min-h-0 flex-1 min-w-[150px] bg-zinc-950 text-zinc-100 text-[11px] rounded-lg px-2.5 py-1.5 sm:py-1 border border-white/[0.08] focus:outline-none focus:border-amber-400"
          title="Apply a saved rate & spec preset"
        >
          <option value="">Select saved preset…</option>
          {presets.map((p) => (
            <option key={p.id} value={String(p.id)}>
              {p.is_default ? '★ ' : ''}
              {p.name}
            </option>
          ))}
        </select>

        {selectedPreset && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={handleToggleDefault}
              title={selectedPreset.is_default ? 'Default for new plans' : 'Set as default for new plans'}
              className={`min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-1.5 rounded-lg border inline-flex items-center justify-center transition-colors ${
                selectedPreset.is_default
                  ? 'bg-amber-400/15 border-amber-400/40 text-amber-300'
                  : 'bg-zinc-950 border-white/[0.08] text-zinc-400 hover:text-amber-300'
              }`}
            >
              <Star
                className="w-3.5 h-3.5"
                fill={selectedPreset.is_default ? 'currentColor' : 'none'}
              />
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={handleDelete}
              title={`Delete "${selectedPreset.name}"`}
              className="min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-1.5 rounded-lg bg-zinc-950 border border-white/[0.08] text-zinc-400 hover:text-rose-400 inline-flex items-center justify-center transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </>
        )}

        <button
          type="button"
          onClick={() => {
            setShowSaveForm((v) => !v);
            if (!showSaveForm && selectedPreset) {
              setPresetName(selectedPreset.name);
              setSaveAsDefault(selectedPreset.is_default);
            }
          }}
          className="min-h-[36px] sm:min-h-0 px-2.5 py-1.5 sm:py-1 rounded-lg bg-zinc-800 hover:bg-amber-400 hover:text-zinc-950 text-zinc-100 text-[11px] font-medium transition-colors shrink-0"
        >
          Save preset
        </button>
      </div>

      {showSaveForm && (
        <form
          onSubmit={handleSave}
          className="pt-2 border-t border-white/[0.06] flex flex-col sm:flex-row sm:items-center gap-2"
        >
          <input
            type="text"
            value={presetName}
            onChange={(e) => setPresetName(e.target.value)}
            placeholder="Preset name (e.g. Mumbai 2026)"
            className="flex-1 min-w-0 bg-zinc-950 text-zinc-100 text-xs sm:text-[11px] px-2.5 py-1.5 sm:py-1 rounded-lg border border-white/[0.1] focus:outline-none focus:border-amber-400"
            autoFocus
          />
          <label className="inline-flex items-center gap-1.5 text-[11px] text-zinc-300 cursor-pointer shrink-0">
            <input
              type="checkbox"
              checked={saveAsDefault}
              onChange={(e) => setSaveAsDefault(e.target.checked)}
              className="rounded border-white/20 bg-zinc-950 accent-amber-400"
            />
            <span>Default for new plans</span>
          </label>
          <div className="flex items-center justify-end gap-1.5 shrink-0">
            <button
              type="submit"
              disabled={busy}
              className="min-h-[34px] sm:min-h-0 px-2.5 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-zinc-950 text-[11px] font-medium inline-flex items-center gap-1"
            >
              <Check className="w-3 h-3" />
              <span>Save</span>
            </button>
            <button
              type="button"
              onClick={() => setShowSaveForm(false)}
              className="min-h-[34px] sm:min-h-0 px-2 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-[11px] inline-flex items-center gap-1"
            >
              <X className="w-3 h-3" />
              <span>Cancel</span>
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
