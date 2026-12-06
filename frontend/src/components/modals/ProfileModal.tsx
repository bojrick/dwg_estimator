import React, { useEffect, useState, useCallback } from 'react';
import { Settings, X, Star, Trash2, Pencil, Check } from 'lucide-react';
import { AuthSession, updateUserProfile } from '../../auth';
import {
  PRESET_DISCIPLINE_LABELS,
  PresetDiscipline,
  RatePresetRecord,
  listRatePresets,
  updateRatePreset,
  deleteRatePreset,
} from '../estimators/shared/ratePresets';

interface ProfileModalProps {
  isOpen: boolean;
  onClose: () => void;
  authSession: AuthSession | null;
  setAuthSession: React.Dispatch<React.SetStateAction<AuthSession | null>>;
  showToast: (msg: string) => void;
}

export const ProfileModal: React.FC<ProfileModalProps> = ({
  isOpen,
  onClose,
  authSession,
  setAuthSession,
  showToast,
}) => {
  const [presets, setPresets] = useState<RatePresetRecord[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');

  const refreshPresets = useCallback(async () => {
    try {
      const list = await listRatePresets();
      setPresets(list);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      refreshPresets();
      setEditingId(null);
    }
  }, [isOpen, refreshPresets]);

  if (!isOpen) return null;

  const disciplinesOrder: PresetDiscipline[] = [
    'architectural',
    'structural',
    'electrical',
    'plumbing',
    'fire',
  ];

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div className="w-full sm:max-w-md bg-zinc-900 border-t sm:border border-zinc-800 rounded-t-2xl sm:rounded-xl p-5 pb-[max(20px,env(safe-area-inset-bottom))] sm:pb-5 space-y-5 max-h-[90dvh] overflow-y-auto">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-zinc-950 border border-zinc-800 flex items-center justify-center shrink-0">
              <Settings className="w-4 h-4 text-amber-400" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-medium text-zinc-100">Profile preferences</h3>
              <p className="text-[11px] text-zinc-400 font-mono truncate">{authSession?.user?.email}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-3">
          <label className="block text-xs font-medium text-zinc-300">
            Default takeoff measurement unit
          </label>
          <div className="grid grid-cols-2 gap-2">
            {[
              { id: 'm', label: 'Meters (m)', desc: 'Metric standard' },
              { id: 'mm', label: 'Millimeters (mm)', desc: 'Architectural details' },
              { id: 'ft', label: 'Feet (ft)', desc: 'Imperial standard' },
              { id: 'in', label: 'Inches (in)', desc: 'Imperial engineering' },
            ].map((u) => {
              const active = (authSession?.user?.default_unit || 'm') === u.id;
              return (
                <button
                  key={u.id}
                  type="button"
                  onClick={async () => {
                    try {
                      const updated = await updateUserProfile(u.id as any);
                      setAuthSession((s) => (s ? { ...s, user: updated } : null));
                      showToast(`Default unit set to ${u.label}`);
                    } catch {
                      showToast('Failed to update unit preference');
                    }
                  }}
                  className={`min-h-[56px] p-3 rounded-xl border text-left transition ${
                    active
                      ? 'bg-amber-400/10 border-amber-400/60 text-zinc-100'
                      : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-100 hover:border-zinc-700'
                  }`}
                >
                  <div className="text-xs font-medium">{u.label}</div>
                  <div className="text-[10px] text-zinc-400 mt-0.5">{u.desc}</div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-2.5 pt-2 border-t border-white/[0.08]">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-300">Saved rate presets</span>
            <span className="text-[11px] font-mono text-zinc-500 tabular-nums">
              {presets.length}
            </span>
          </div>

          {presets.length === 0 ? (
            <p className="text-[11px] text-zinc-500">
              Save a rate preset from Step 3 (Specs &amp; rates) in any estimator to reuse it across projects.
            </p>
          ) : (
            <div className="space-y-2.5">
              {disciplinesOrder.map((disc) => {
                const group = presets.filter((p) => p.discipline === disc);
                if (group.length === 0) return null;
                return (
                  <div key={disc} className="space-y-1">
                    <div className="text-[10px] font-medium text-zinc-400">
                      {PRESET_DISCIPLINE_LABELS[disc]}
                    </div>
                    <div className="space-y-1">
                      {group.map((p) => {
                        const isEditing = editingId === String(p.id);
                        return (
                          <div
                            key={p.id}
                            className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-xs"
                          >
                            {isEditing ? (
                              <form
                                onSubmit={async (e) => {
                                  e.preventDefault();
                                  if (!editingName.trim()) return;
                                  try {
                                    await updateRatePreset(p.id, { name: editingName.trim() });
                                    setEditingId(null);
                                    await refreshPresets();
                                    showToast(`Renamed preset to "${editingName.trim()}"`);
                                  } catch {
                                    showToast('Failed to rename preset');
                                  }
                                }}
                                className="flex items-center gap-1 flex-1 min-w-0"
                              >
                                <input
                                  value={editingName}
                                  onChange={(e) => setEditingName(e.target.value)}
                                  className="flex-1 min-w-0 bg-zinc-900 text-zinc-100 text-xs px-2 py-1 rounded border border-amber-400/50 focus:outline-none"
                                  autoFocus
                                />
                                <button
                                  type="submit"
                                  className="min-w-[30px] min-h-[30px] sm:min-w-0 sm:min-h-0 p-1 text-emerald-400 hover:text-emerald-300 inline-flex items-center justify-center"
                                  title="Save name"
                                >
                                  <Check className="w-3.5 h-3.5" />
                                </button>
                              </form>
                            ) : (
                              <span className="text-zinc-200 truncate flex-1">{p.name}</span>
                            )}
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                title={p.is_default ? 'Default for new plans' : 'Set as default'}
                                onClick={async () => {
                                  try {
                                    await updateRatePreset(p.id, { is_default: !p.is_default });
                                    await refreshPresets();
                                    showToast(
                                      !p.is_default
                                        ? `"${p.name}" set as default`
                                        : `Cleared default on "${p.name}"`
                                    );
                                  } catch {
                                    showToast('Failed to update default');
                                  }
                                }}
                                className={`min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 p-1 rounded inline-flex items-center justify-center ${
                                  p.is_default
                                    ? 'text-amber-300'
                                    : 'text-zinc-500 hover:text-amber-300'
                                }`}
                              >
                                <Star
                                  className="w-3.5 h-3.5"
                                  fill={p.is_default ? 'currentColor' : 'none'}
                                />
                              </button>
                              {!isEditing && (
                                <button
                                  type="button"
                                  title="Rename preset"
                                  onClick={() => {
                                    setEditingId(String(p.id));
                                    setEditingName(p.name);
                                  }}
                                  className="min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 p-1 rounded text-zinc-400 hover:text-zinc-100 inline-flex items-center justify-center"
                                >
                                  <Pencil className="w-3 h-3" />
                                </button>
                              )}
                              <button
                                type="button"
                                title="Delete preset"
                                onClick={async () => {
                                  try {
                                    await deleteRatePreset(p.id);
                                    await refreshPresets();
                                    showToast(`Deleted "${p.name}"`);
                                  } catch {
                                    showToast('Failed to delete preset');
                                  }
                                }}
                                className="min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 p-1 rounded text-zinc-400 hover:text-rose-400 inline-flex items-center justify-center"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="pt-2 border-t border-white/[0.08] flex justify-end">
          <button
            onClick={onClose}
            className="px-4 min-h-[42px] rounded-lg bg-zinc-100 hover:bg-white text-zinc-950 text-xs font-medium transition"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};

