import { useEffect, useRef } from 'react';
import { apiUrl, getStoredSession } from '../../../auth';

export type PresetDiscipline =
  | 'architectural'
  | 'structural'
  | 'electrical'
  | 'plumbing'
  | 'fire';

export const PRESET_DISCIPLINE_LABELS: Record<PresetDiscipline, string> = {
  architectural: 'Architectural',
  structural: 'Structural',
  electrical: 'Electrical',
  plumbing: 'Plumbing',
  fire: 'Fire protection',
};

export interface RatePresetRecord {
  id: number | string;
  discipline: PresetDiscipline;
  name: string;
  rates: Record<string, any>;
  is_default: boolean;
  isLocal?: boolean;
  created_at?: string;
  updated_at?: string;
}

export const RATE_SPEC_KEYS: Record<PresetDiscipline, readonly string[]> = {
  architectural: [
    'floorHeightM',
    'beamDepthM',
    'extWallThicknessM',
    'intWallThicknessM',
    'blockType',
    'blockLengthMm',
    'blockHeightMm',
    'blockWidthMm',
    'mortarJointMm',
    'wastagePct',
    'internalPlasterThicknessMm',
    'externalPlasterThicknessMm',
    'masonryRatePerM3',
    'plasterRatePerM2',
    'paintRatePerM2',
    'flooringRatePerM2',
    'vitrifiedRatePerM2',
    'graniteRatePerM2',
    'marbleRatePerM2',
    'woodenRatePerM2',
    'concreteFloorRatePerM2',
    'skirtingRatePerM',
    'doorRatePerM2',
    'windowRatePerM2',
    'slidingDoorRatePerM2',
    'shutterRatePerM2',
    'parapetWallHeightM',
    'parapetWallThicknessM',
    'parapetMasonryRatePerM3',
    'railingHeightM',
    'railingRatePerM',
    'waterproofingRatePerM2',
    'cobaRatePerM3',
    'chajjaRatePerM2',
    'stairRailingRatePerM',
    'toiletDadoHeightM',
    'dadoRatePerM2',
    'kitchenCounterLengthPerUnitM',
    'kitchenCounterRatePerM',
    'includeShaftPlaster',
    'includeSunkenWaterproofing',
    'includeChajja',
    'includeStaircaseFinishes',
    'includeToiletDado',
    'includeKitchenCounter',
    'currency',
  ],
  structural: [
    'wastagePct',
    'bindingWirePct',
    'steelRatePerKg',
    'concreteRatePerM3',
    'formworkRatePerM2',
    'currency',
    'maxStockLengthM',
    'allowedDiameters',
    'concreteGrade',
    'steelGrade',
    'lapLengthMultiplier',
    'hookAllowanceMultiplier',
    'defaultFloorHeightMm',
    'seismicDuctileDetailing',
    'defaultCoverMm',
  ],
  electrical: [
    'floorHeightM',
    'averageRunBetweenPointsM',
    'loopingWastagePct',
    'rateConduitPerM',
    'rateWire1_5PerM',
    'rateWire2_5PerM',
    'rateWire4_0PerM',
    'ratePerPointLabor',
    'currency',
  ],
  plumbing: [
    'dailyDemandLitersPerHead',
    'ohtReserveDays',
    'ugtReserveDays',
    'rateCpvcPerM',
    'ratePvcPerM',
    'ratePerFixtureLabor',
    'includeBuildingTanks',
    'fixtureSupplyRates',
    'currency',
  ],
  fire: [
    'hazardClass',
    'sprinklerCoverageM2',
    'rateSprinkler',
    'rateExtinguisher',
    'rateHoseReel',
    'ratePipePerM',
    'rateLandingValve',
    'rateAlarmValve',
    'rateFirePump',
    'currency',
  ],
};

/**
 * Extract only allowlisted rate/spec/wastage/currency keys for a discipline.
 */
export function extractRateSpecPayload(
  params: Record<string, any>,
  discipline: PresetDiscipline
): Record<string, any> {
  const out: Record<string, any> = {};
  for (const key of RATE_SPEC_KEYS[discipline]) {
    if (params[key] !== undefined) {
      out[key] = params[key];
    }
  }
  return out;
}

/**
 * Safely merge preset rate/spec keys into current params without touching CAD quantities.
 */
export function mergeRatePresetIntoParams<T extends Record<string, any>>(
  currentParams: T,
  presetRates: Record<string, any>,
  discipline: PresetDiscipline
): T {
  const next: Record<string, any> = { ...currentParams };
  for (const key of RATE_SPEC_KEYS[discipline]) {
    if (presetRates[key] === undefined) continue;
    const val = presetRates[key];
    if (
      val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      next[key] &&
      typeof next[key] === 'object' &&
      !Array.isArray(next[key])
    ) {
      next[key] = { ...next[key], ...val };
    } else {
      next[key] = val;
    }
  }
  return next as T;
}

const LOCAL_STORAGE_KEY = 'planvault_local_rate_presets_v1';

function readLocalPresets(): RatePresetRecord[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalPresets(items: RatePresetRecord[]): void {
  try {
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(items));
  } catch {
    // ignore quota errors
  }
}

function getAuthToken(): string | null {
  return getStoredSession()?.access_token || null;
}

function sortPresets(items: RatePresetRecord[]): RatePresetRecord[] {
  return [...items].sort((a, b) => {
    if (a.is_default !== b.is_default) return a.is_default ? -1 : 1;
    return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
  });
}

export async function listRatePresets(discipline?: PresetDiscipline): Promise<RatePresetRecord[]> {
  const token = getAuthToken();
  if (!token) {
    const all = readLocalPresets().map((p) => ({ ...p, isLocal: true }));
    const filtered = discipline ? all.filter((p) => p.discipline === discipline) : all;
    return sortPresets(filtered);
  }
  const qs = discipline ? `?discipline=${encodeURIComponent(discipline)}` : '';
  const res = await fetch(apiUrl(`/api/rate-presets${qs}`), {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error('Failed to load rate presets');
  const data = await res.json();
  return Array.isArray(data.presets) ? data.presets : [];
}

export async function saveRatePreset(
  discipline: PresetDiscipline,
  name: string,
  rates: Record<string, any>,
  isDefault = false
): Promise<RatePresetRecord> {
  const cleanName = name.trim();
  if (!cleanName) throw new Error('Preset name is required');

  const token = getAuthToken();
  if (!token) {
    const now = new Date().toISOString();
    let items = readLocalPresets();
    const existingIdx = items.findIndex(
      (p) => p.discipline === discipline && p.name.trim().toLowerCase() === cleanName.toLowerCase()
    );
    const targetId = existingIdx >= 0 ? items[existingIdx].id : `local_${Date.now()}`;
    if (isDefault) {
      items = items.map((p) =>
        p.discipline === discipline && p.id !== targetId ? { ...p, is_default: false } : p
      );
    }
    const record: RatePresetRecord = {
      id: targetId,
      discipline,
      name: cleanName,
      rates,
      is_default: isDefault,
      isLocal: true,
      created_at: existingIdx >= 0 ? items[existingIdx].created_at || now : now,
      updated_at: now,
    };
    if (existingIdx >= 0) items[existingIdx] = record;
    else items.unshift(record);
    writeLocalPresets(items);
    return record;
  }

  const res = await fetch(apiUrl('/api/rate-presets'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ discipline, name: cleanName, rates, is_default: isDefault }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'Failed to save rate preset');
  }
  const data = await res.json();
  return data.preset;
}

export async function updateRatePreset(
  id: number | string,
  patch: { name?: string; rates?: Record<string, any>; is_default?: boolean }
): Promise<RatePresetRecord> {
  const token = getAuthToken();
  if (!token) {
    let items = readLocalPresets();
    const target = items.find((p) => String(p.id) === String(id));
    if (!target) throw new Error('Preset not found');
    const now = new Date().toISOString();
    if (patch.is_default) {
      items = items.map((p) =>
        p.discipline === target.discipline && String(p.id) !== String(id)
          ? { ...p, is_default: false }
          : p
      );
    }
    const updated: RatePresetRecord = {
      ...target,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.rates !== undefined ? { rates: patch.rates } : {}),
      ...(patch.is_default !== undefined ? { is_default: patch.is_default } : {}),
      isLocal: true,
      updated_at: now,
    };
    items = items.map((p) => (String(p.id) === String(id) ? updated : p));
    writeLocalPresets(items);
    return updated;
  }

  const res = await fetch(apiUrl(`/api/rate-presets/${id}`), {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || 'Failed to update rate preset');
  }
  const data = await res.json();
  return data.preset;
}

export async function deleteRatePreset(id: number | string): Promise<void> {
  const token = getAuthToken();
  if (!token) {
    const items = readLocalPresets().filter((p) => String(p.id) !== String(id));
    writeLocalPresets(items);
    return;
  }
  const res = await fetch(apiUrl(`/api/rate-presets/${id}`), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error('Failed to delete rate preset');
}

/**
 * Automatically apply the discipline's default preset once on mount when opening a fresh plan.
 */
export function useAutoApplyDefaultPreset(
  discipline: PresetDiscipline,
  enabled: boolean,
  onApplyRates: (rates: Record<string, any>, presetName: string) => void
): void {
  const appliedRef = useRef(false);
  const cbRef = useRef(onApplyRates);
  cbRef.current = onApplyRates;

  useEffect(() => {
    if (!enabled || appliedRef.current) return;
    appliedRef.current = true;
    let cancelled = false;
    listRatePresets(discipline)
      .then((presets) => {
        if (cancelled) return;
        const def = presets.find((p) => p.is_default);
        if (def) {
          cbRef.current(def.rates, def.name);
        }
      })
      .catch(() => {
        // ignore silent preset auto-apply failure
      });
    return () => {
      cancelled = true;
    };
  }, [discipline, enabled]);
}
