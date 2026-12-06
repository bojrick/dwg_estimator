import { describe, it, expect } from 'vitest';
import {
  computeMasterProjectBoq,
  detectMajorityCurrency,
  MasterBoqRow,
} from '../masterBoqMath';

const makeRow = (overrides: Partial<MasterBoqRow>): MasterBoqRow => ({
  row_id: '1:architectural',
  plan_id: 1,
  plan_name: 'Plan 1',
  discipline: 'architectural',
  is_estimated: true,
  total_cost: 100000,
  currency: '₹',
  sheet_count: 1,
  sheet_breakdown: [{ sheet_id: 's1', sheet_name: 'Sheet 1', total_cost: 100000 }],
  updated_at: '2026-12-05T10:00:00Z',
  ...overrides,
});

describe('computeMasterProjectBoq', () => {
  it('aggregates all 5 disciplines with accurate share percentages and non-compounding markups', () => {
    const rows: MasterBoqRow[] = [
      makeRow({ row_id: '1:structural', plan_id: 1, discipline: 'structural', total_cost: 500000 }),
      makeRow({ row_id: '2:architectural', plan_id: 2, discipline: 'architectural', total_cost: 300000 }),
      makeRow({ row_id: '3:electrical', plan_id: 3, discipline: 'electrical', total_cost: 100000 }),
      makeRow({ row_id: '4:plumbing', plan_id: 4, discipline: 'plumbing', total_cost: 60000 }),
      makeRow({ row_id: '5:fire', plan_id: 5, discipline: 'fire', total_cost: 40000 }),
    ];

    const res = computeMasterProjectBoq(
      rows,
      rows.map((r) => r.row_id),
      { overheadPct: 10, contingencyPct: 5, taxPct: 18 }
    );

    expect(res.activeCurrency).toBe('₹');
    expect(res.hasCurrencyMismatch).toBe(false);
    expect(res.directSubtotal).toBe(1000000);
    // Overhead (10% of 1M) = 100k, Contingency (5% of 1M) = 50k -> Pre-tax = 1,150,000
    expect(res.overheadAmount).toBe(100000);
    expect(res.contingencyAmount).toBe(50000);
    expect(res.preTaxSubtotal).toBe(1150000);
    // GST (18% of 1,150,000) = 207,000 -> Grand = 1,357,000
    expect(res.taxAmount).toBe(207000);
    expect(res.grandTotal).toBe(1357000);

    const byDisc = Object.fromEntries(res.disciplineGroups.map((g) => [g.discipline, g]));
    expect(byDisc.structural.sharePct).toBe(50);
    expect(byDisc.architectural.sharePct).toBe(30);
    expect(byDisc.electrical.sharePct).toBe(10);
    expect(byDisc.plumbing.sharePct).toBe(6);
    expect(byDisc.fire.sharePct).toBe(4);
    expect(res.totalPlanCount).toBe(5);
    expect(res.estimatedPlanCount).toBe(5);
  });

  it('respects excluded rows, multi-discipline single plans, and unestimated plans', () => {
    const rows: MasterBoqRow[] = [
      makeRow({ row_id: '10:electrical', plan_id: 10, discipline: 'electrical', total_cost: 80000 }),
      makeRow({ row_id: '10:plumbing', plan_id: 10, discipline: 'plumbing', total_cost: 40000 }),
      makeRow({
        row_id: '11:fire',
        plan_id: 11,
        discipline: 'fire',
        is_estimated: false,
        total_cost: 0,
        currency: null,
        sheet_count: 0,
        sheet_breakdown: [],
      }),
    ];

    const res = computeMasterProjectBoq(
      rows,
      ['10:electrical', '11:fire'], // exclude 10:plumbing, 11:fire is unestimated
      { overheadPct: 0, contingencyPct: 0, taxPct: 0 }
    );

    expect(res.directSubtotal).toBe(80000);
    expect(res.grandTotal).toBe(80000);
    expect(res.includedEstimatedCount).toBe(1);
    expect(res.totalPlanCount).toBe(2);
    expect(res.estimatedPlanCount).toBe(1);
  });

  it('detects currency mismatch, defaults to majority currency, and auto-excludes conflicting rows unless overridden', () => {
    const rows: MasterBoqRow[] = [
      makeRow({ row_id: '1:structural', plan_id: 1, discipline: 'structural', total_cost: 200000, currency: '₹' }),
      makeRow({ row_id: '2:architectural', plan_id: 2, discipline: 'architectural', total_cost: 150000, currency: '₹' }),
      makeRow({ row_id: '3:plumbing', plan_id: 3, discipline: 'plumbing', total_cost: 5000, currency: '$' }),
    ];

    expect(detectMajorityCurrency(rows)).toBe('₹');

    const autoRes = computeMasterProjectBoq(
      rows,
      rows.map((r) => r.row_id),
      { overheadPct: 10, contingencyPct: 0, taxPct: 0 }
    );
    expect(autoRes.activeCurrency).toBe('₹');
    expect(autoRes.hasCurrencyMismatch).toBe(true);
    expect(autoRes.detectedCurrencies).toEqual(['₹', '$']);
    expect(autoRes.mismatchedRowIds).toEqual(['3:plumbing']);
    expect(autoRes.directSubtotal).toBe(350000);

    const switchedRes = computeMasterProjectBoq(
      rows,
      rows.map((r) => r.row_id),
      { overheadPct: 0, contingencyPct: 0, taxPct: 0 },
      { activeCurrency: '$' }
    );
    expect(switchedRes.activeCurrency).toBe('$');
    expect(switchedRes.mismatchedRowIds).toEqual(['1:structural', '2:architectural']);
    expect(switchedRes.directSubtotal).toBe(5000);

    const overrideRes = computeMasterProjectBoq(
      rows,
      rows.map((r) => r.row_id),
      { overheadPct: 0, contingencyPct: 0, taxPct: 0 },
      { allowMismatchedCurrency: true }
    );
    expect(overrideRes.directSubtotal).toBe(355000);
  });
});
