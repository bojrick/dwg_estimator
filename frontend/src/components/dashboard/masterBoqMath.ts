export type MasterBoqDiscipline =
  | 'structural'
  | 'architectural'
  | 'electrical'
  | 'plumbing'
  | 'fire';

export interface MasterBoqSheetItem {
  sheet_id: string;
  sheet_name: string;
  total_cost: number;
  updated_at?: string | null;
}

export interface MasterBoqRow {
  row_id: string;
  plan_id: number;
  plan_name: string;
  discipline: MasterBoqDiscipline;
  is_estimated: boolean;
  total_cost: number;
  currency: string | null;
  sheet_count: number;
  sheet_breakdown: MasterBoqSheetItem[];
  updated_at: string;
}

export interface TenderMarkups {
  overheadPct: number;
  contingencyPct: number;
  taxPct: number;
}

export interface DisciplineGroupSummary {
  discipline: MasterBoqDiscipline;
  label: string;
  color: string;
  totalCost: number;
  sharePct: number;
  includedCount: number;
  rows: MasterBoqRow[];
}

export interface MasterBoqResult {
  activeCurrency: string;
  detectedCurrencies: string[];
  hasCurrencyMismatch: boolean;
  mismatchedRowIds: string[];
  directSubtotal: number;
  overheadAmount: number;
  contingencyAmount: number;
  preTaxSubtotal: number;
  taxAmount: number;
  grandTotal: number;
  disciplineGroups: DisciplineGroupSummary[];
  includedEstimatedCount: number;
  totalPlanCount: number;
  estimatedPlanCount: number;
}

export interface MasterBoqPrefs {
  markups: TenderMarkups;
  excludedRowIds: string[];
  activeCurrency?: string;
  allowMismatchedCurrency?: boolean;
}

export const DEFAULT_TENDER_MARKUPS: TenderMarkups = {
  overheadPct: 10,
  contingencyPct: 5,
  taxPct: 18,
};

export const DISCIPLINE_META: {
  discipline: MasterBoqDiscipline;
  label: string;
  color: string;
}[] = [
  { discipline: 'structural', label: 'Structural', color: '#f59e0b' },
  { discipline: 'architectural', label: 'Architectural', color: '#10b981' },
  { discipline: 'electrical', label: 'Electrical', color: '#38bdf8' },
  { discipline: 'plumbing', label: 'Plumbing', color: '#818cf8' },
  { discipline: 'fire', label: 'Fire', color: '#fb7185' },
];

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const round1 = (n: number) => Math.round((n + Number.EPSILON) * 10) / 10;

/**
 * Picks the most common currency among estimated rows (tie-breaking by first appearance).
 */
export function detectMajorityCurrency(rows: MasterBoqRow[]): string {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (!row.is_estimated || !row.currency) continue;
    counts.set(row.currency, (counts.get(row.currency) ?? 0) + 1);
  }
  let best = '₹';
  let bestCount = -1;
  for (const [curr, count] of counts.entries()) {
    if (count > bestCount) {
      best = curr;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Aggregates plan/discipline rows into trade totals and applies non-compounding
 * Overhead + Contingency on Direct Subtotal, followed by Tax/GST on Pre-Tax Subtotal.
 */
export function computeMasterProjectBoq(
  rows: MasterBoqRow[],
  includedRowIds: Set<string> | string[],
  markups: TenderMarkups,
  options?: { activeCurrency?: string; allowMismatchedCurrency?: boolean }
): MasterBoqResult {
  const includedSet =
    includedRowIds instanceof Set ? includedRowIds : new Set(includedRowIds);

  const detectedCurrencies: string[] = [];
  for (const row of rows) {
    if (row.is_estimated && row.currency && !detectedCurrencies.includes(row.currency)) {
      detectedCurrencies.push(row.currency);
    }
  }

  const activeCurrency = options?.activeCurrency || detectMajorityCurrency(rows);
  const hasCurrencyMismatch = detectedCurrencies.length > 1;
  const allowMismatch = Boolean(options?.allowMismatchedCurrency);

  const mismatchedRowIds: string[] = [];
  for (const row of rows) {
    if (row.is_estimated && row.currency && row.currency !== activeCurrency) {
      mismatchedRowIds.push(row.row_id);
    }
  }

  const mismatchedSet = new Set(mismatchedRowIds);
  const isContributing = (row: MasterBoqRow) =>
    row.is_estimated &&
    includedSet.has(row.row_id) &&
    (allowMismatch || !mismatchedSet.has(row.row_id));

  let directSubtotalRaw = 0;
  let includedEstimatedCount = 0;
  const rowsByDisc = new Map<MasterBoqDiscipline, MasterBoqRow[]>();
  const costByDisc = new Map<MasterBoqDiscipline, number>();
  const countByDisc = new Map<MasterBoqDiscipline, number>();

  const uniquePlans = new Set<number>();
  const estimatedPlans = new Set<number>();

  for (const row of rows) {
    uniquePlans.add(row.plan_id);
    if (row.is_estimated) estimatedPlans.add(row.plan_id);

    const disc: MasterBoqDiscipline = DISCIPLINE_META.some(
      (d) => d.discipline === row.discipline
    )
      ? row.discipline
      : 'architectural';

    const list = rowsByDisc.get(disc) ?? [];
    list.push(row);
    rowsByDisc.set(disc, list);

    if (isContributing(row)) {
      const cost = Number(row.total_cost) || 0;
      directSubtotalRaw += cost;
      includedEstimatedCount += 1;
      costByDisc.set(disc, (costByDisc.get(disc) ?? 0) + cost);
      countByDisc.set(disc, (countByDisc.get(disc) ?? 0) + 1);
    }
  }

  const directSubtotal = round2(directSubtotalRaw);
  const overheadPct = Math.max(0, Number(markups.overheadPct) || 0);
  const contingencyPct = Math.max(0, Number(markups.contingencyPct) || 0);
  const taxPct = Math.max(0, Number(markups.taxPct) || 0);

  const overheadAmount = round2(directSubtotal * (overheadPct / 100));
  const contingencyAmount = round2(directSubtotal * (contingencyPct / 100));
  const preTaxSubtotal = round2(directSubtotal + overheadAmount + contingencyAmount);
  const taxAmount = round2(preTaxSubtotal * (taxPct / 100));
  const grandTotal = round2(preTaxSubtotal + taxAmount);

  const disciplineGroups: DisciplineGroupSummary[] = DISCIPLINE_META.map((meta) => {
    const totalCost = round2(costByDisc.get(meta.discipline) ?? 0);
    const sharePct =
      directSubtotal > 0 ? round1((totalCost / directSubtotal) * 100) : 0;
    return {
      discipline: meta.discipline,
      label: meta.label,
      color: meta.color,
      totalCost,
      sharePct,
      includedCount: countByDisc.get(meta.discipline) ?? 0,
      rows: rowsByDisc.get(meta.discipline) ?? [],
    };
  });

  return {
    activeCurrency,
    detectedCurrencies,
    hasCurrencyMismatch,
    mismatchedRowIds,
    directSubtotal,
    overheadAmount,
    contingencyAmount,
    preTaxSubtotal,
    taxAmount,
    grandTotal,
    disciplineGroups,
    includedEstimatedCount,
    totalPlanCount: uniquePlans.size,
    estimatedPlanCount: estimatedPlans.size,
  };
}

const PREF_KEY_PREFIX = 'planvault_master_boq_v1:';

export function loadMasterBoqPrefs(projectName: string): MasterBoqPrefs | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(`${PREF_KEY_PREFIX}${projectName}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      markups: {
        overheadPct: Number(parsed.markups?.overheadPct ?? DEFAULT_TENDER_MARKUPS.overheadPct),
        contingencyPct: Number(parsed.markups?.contingencyPct ?? DEFAULT_TENDER_MARKUPS.contingencyPct),
        taxPct: Number(parsed.markups?.taxPct ?? DEFAULT_TENDER_MARKUPS.taxPct),
      },
      excludedRowIds: Array.isArray(parsed.excludedRowIds) ? parsed.excludedRowIds : [],
      activeCurrency: typeof parsed.activeCurrency === 'string' ? parsed.activeCurrency : undefined,
      allowMismatchedCurrency: Boolean(parsed.allowMismatchedCurrency),
    };
  } catch {
    return null;
  }
}

export function saveMasterBoqPrefs(projectName: string, prefs: MasterBoqPrefs): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(`${PREF_KEY_PREFIX}${projectName}`, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}
