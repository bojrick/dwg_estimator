import { describe, expect, test } from 'vitest';
import {
  calculateConcreteAndFormwork,
  calculateCuttingLengthM,
  calculateDiameterSummary,
  calculateTakeoffTotals,
  generateBbsFromMemberDefinitions,
  getUnitWeightKgM,
  recalculateBarItem,
} from '../bbsMath';
import { parseMultiGroupRebar, parseSpacingRebar } from '../rebarTextParser';
import { scanGeneralNotesAndSections } from '../tagScanner';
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

  // Issue #15 promoted gates & new coverage
  test('[Issue #15] Slab Long Span Distribution uses actual slab span (~3-4m), never 0.41m beam depth', () => {
    const slab: StructuralMemberDefinition = {
      id: 's1',
      mark: 'S1',
      category: 'slab',
      countOnLayout: 2,
      widthMm: 3500,
      depthMm: 0, // Never falls back to 450 - 2*20 = 0.41m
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
    expect(dist!.cuttingLengthM).toBeCloseTo(4.46, 2);
  });

  test('[Issue #15] Slab S1 (3.0m x 4.0m x 125mm, T8@150 / T8@200) yields Cut L = 3.96m and Phi 8', () => {
    const mainSp = parseSpacingRebar('T8@150');
    const distSp = parseSpacingRebar('T8@200');
    expect(mainSp).toEqual({ diameter: 8, spacingMm: 150, legs: 2 });
    expect(distSp).toEqual({ diameter: 8, spacingMm: 200, legs: 2 });

    const slab: StructuralMemberDefinition = {
      id: 's1_exact',
      mark: 'S1',
      category: 'slab',
      countOnLayout: 1,
      widthMm: 3000,
      depthMm: 450, // even if a stale 450 sits in depthMm, shortSpanMm/longSpanMm govern
      shortSpanMm: 3000,
      longSpanMm: 4000,
      thicknessMm: 125,
      spanMm: 3000,
      clearCoverMm: 20,
      mainBars: { count: 1, diameter: mainSp!.diameter },
      secondaryBars: { count: 1, diameter: distSp!.diameter },
      stirrups: { diameter: mainSp!.diameter, spacingMm: mainSp!.spacingMm },
    };
    const items = generateBbsFromMemberDefinitions([slab]);
    const dist = items.find((i) => i.mark.includes('Long Span Distribution'));
    expect(dist).toBeDefined();
    expect(dist!.diameter).toBe(8);
    expect(dist!.cuttingLengthM).toBeCloseTo(3.96, 2);
  });

  test('[Issue #15] Unlinked beam with spanMm = 0 does not silently fabricate 3000mm bars unless opted in', () => {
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

    const optedIn = generateBbsFromMemberDefinitions([unlinkedBeam], {
      includeParametricBeamAllowance: true,
    });
    const optedMain = optedIn.find((i) => i.mark.includes('Bottom Main'));
    expect(optedMain).toBeDefined();
    expect(optedMain!.cuttingLengthM).toBeGreaterThan(2.5);
  });

  test('[Issue #15] Splits multi-group rebar callouts (4-T32+24-T25) and parses 3-16T + stacked L-sections', () => {
    expect(parseMultiGroupRebar('4-T32+24-T25')).toEqual([
      { count: 4, diameter: 32 },
      { count: 24, diameter: 25 },
    ]);
    expect(parseMultiGroupRebar('3-16T')).toEqual([{ count: 3, diameter: 16 }]);

    const { sectionClusters } = scanGeneralNotesAndSections(
      {
        texts: [
          { text: 'B1-1 (230x450)', x: 10, y: 10, height: 0.25 },
          { text: '3-16T TOP', x: 11, y: 9.5, height: 0.25 },
          { text: '3-16T BTM', x: 11, y: 9.0, height: 0.25 },
          { text: '2L-T8@150', x: 11, y: 8.5, height: 0.25 },
        ],
      },
      [{ id: 's1', bbox: { min_x: 0, min_y: 0, max_x: 100, max_y: 100 } }]
    );
    expect(sectionClusters.length).toBe(1);
    expect(sectionClusters[0].widthMm).toBe(230);
    expect(sectionClusters[0].depthMm).toBe(450);
    expect(sectionClusters[0].bottomBars).toEqual({ count: 3, diameter: 16 });
    expect(sectionClusters[0].topBars).toEqual({ count: 3, diameter: 16 });
    expect(sectionClusters[0].stirrups).toEqual({ diameter: 8, spacingMm: 150, legs: 2 });
  });

  test('[Issue #15] Computes Staircase inclined BBS and Concrete (m³) + Formwork (m²) BOQ', () => {
    const stair: StructuralMemberDefinition = {
      id: 'st1',
      mark: 'FLIGHT-1',
      category: 'staircase',
      countOnLayout: 2,
      widthMm: 1200,
      depthMm: 1500, // rise
      spanMm: 3000, // horizontal run
      thicknessMm: 150, // waist
      clearCoverMm: 20,
      mainBars: { count: 9, diameter: 12 },
      secondaryBars: { count: 1, diameter: 8 },
      stirrups: { diameter: 12, spacingMm: 150 },
    };
    const bbs = generateBbsFromMemberDefinitions([stair]);
    const main = bbs.find((i) => i.mark.includes('Waist Slab Main'));
    expect(main).toBeDefined();
    expect(main!.cuttingLengthM).toBeGreaterThan(3.4);

    const boq = calculateConcreteAndFormwork([stair], {
      concreteRatePerM3: 6500,
      formworkRatePerM2: 450,
    });
    expect(boq.totalConcreteM3).toBeGreaterThan(5.0);
    expect(boq.totalFormworkM2).toBeGreaterThan(10.0);
    expect(boq.concreteCost).toBeGreaterThan(0);
    expect(boq.formworkCost).toBeGreaterThan(0);
  });
});
