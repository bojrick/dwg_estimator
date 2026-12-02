import { describe, expect, test } from 'vitest';
import {
  calculateCuttingLengthM,
  calculateDiameterSummary,
  calculateTakeoffTotals,
  generateBbsFromMemberDefinitions,
  getUnitWeightKgM,
  recalculateBarItem,
} from '../bbsMath';
import type { StructuralEstimateState, StructuralMemberDefinition } from '../types';

describe('Structural BBS Math Tests (Issue #10 / #15)', () => {
  test('computes IS 2502 unit weights and cutting lengths accurately', () => {
    expect(getUnitWeightKgM(12)).toBeCloseTo(0.887, 3);
    expect(getUnitWeightKgM(16)).toBeCloseTo(1.578, 3);

    expect(calculateCuttingLengthM('straight', 12, 4000)).toBeCloseTo(4.0, 3);
    expect(calculateCuttingLengthM('l_bend', 12, 4000, 300)).toBeCloseTo(4.276, 3);
    expect(calculateCuttingLengthM('stirrup_rect', 8, 170, 390)).toBeCloseTo(1.28, 3);
    // 14m straight bar adds 1 lap splice (50 * 16 = 800mm) on 12m stock
    expect(calculateCuttingLengthM('straight', 16, 14000)).toBeCloseTo(14.8, 3);

    const item = recalculateBarItem({
      memberId: 'B1',
      memberType: 'beam',
      mark: 'Bottom Main',
      diameter: 16,
      shape: 'straight',
      dimA: 5000,
      numMembers: 2,
      barsPerMember: 3,
    });
    expect(item.totalBars).toBe(6);
    expect(item.totalLengthM).toBeCloseTo(30.0, 2);
    expect(item.totalWeightKg).toBeCloseTo(47.34, 1);

    const diamSummary = calculateDiameterSummary([item]);
    const totals = calculateTakeoffTotals(diamSummary, {
      wastagePct: 3.0,
      bindingWirePct: 1.0,
      steelRatePerKg: 75,
    } as StructuralEstimateState['parameters']);
    expect(totals.netWeightKg).toBeCloseTo(47.3, 1);
    expect(totals.totalWeightWithWastageKg).toBeCloseTo(48.7, 1);
  });

  // Strict Issue #15 target gates (promoted to passing test() when Issue #15 lands)
  test.fails('[Issue #15 gate] Slab Long Span Distribution uses actual slab span (~3-4m), never 0.41m beam depth', () => {
    const slab: StructuralMemberDefinition = {
      id: 's1',
      mark: 'S1',
      category: 'slab',
      countOnLayout: 2,
      widthMm: 3500,
      depthMm: 0, // When omitted / zero from slab scan, depthMm previously fell back to 450 - 2*20 = 0.41m
      thicknessMm: 150,
      spanMm: 3500,
      clearCoverMm: 20,
      detectedGeometry: {
        type: 'rect',
        widthMm: 3500,
        lengthMm: 4500,
        sourceConfidence: 'high',
      },
      mainBars: { count: 1, diameter: 10 },
      secondaryBars: { count: 1, diameter: 8 },
      stirrups: { diameter: 8, spacingMm: 150 },
    };
    const items = generateBbsFromMemberDefinitions([slab]);
    const dist = items.find((i) => i.mark.includes('Long Span Distribution'));
    expect(dist).toBeDefined();
    expect(dist!.cuttingLengthM).toBeGreaterThanOrEqual(3.0);
  });

  test.fails('[Issue #15 gate] Unlinked beam with spanMm = 0 does not silently fabricate 3000mm bars', () => {
    const unlinkedBeam: StructuralMemberDefinition = {
      id: 'b0',
      mark: 'B-UNLINKED',
      category: 'beam',
      countOnLayout: 1,
      widthMm: 230,
      depthMm: 450,
      spanMm: 0,
      clearCoverMm: 25,
      mainBars: { count: 3, diameter: 16 },
    };
    const items = generateBbsFromMemberDefinitions([unlinkedBeam]);
    const main = items.find((i) => i.mark.includes('Bottom Main'));
    expect(!main || main.cuttingLengthM === 0).toBe(true);
  });
});
