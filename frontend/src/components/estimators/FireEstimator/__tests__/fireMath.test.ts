import { describe, expect, test } from 'vitest';
import { calculateFireTakeoff } from '../fireMath';
import type { FireProtectionItem, FireProtectionParameters } from '../types';

const BASE_PARAMS: FireProtectionParameters = {
  totalFloorAreaM2: 600,
  hazardClass: 'ordinary',
  sprinklerCoverageM2: 12,
  riserPipeLengthM: 30,
  branchPipeLengthM: 100,
  rateSprinkler: 450,
  rateExtinguisher: 2200,
  rateHoseReel: 8500,
  ratePipePerM: 450,
  currency: '₹',
};

describe('Fire Protection Math Tests (Issue #10 / #16)', () => {
  test('calculates sprinklers, hose reels, extinguishers, piping, and 25% labor', () => {
    const items: FireProtectionItem[] = [
      { id: 'f1', name: 'Sprinklers', type: 'sprinkler', count: 55 },
      { id: 'f2', name: 'Extinguishers', type: 'extinguisher', count: 4 },
      { id: 'f3', name: 'Hose reels', type: 'hose_reel', count: 2 },
    ];
    const sum = calculateFireTakeoff(BASE_PARAMS, items);
    expect(sum.minRecommendedSprinklers).toBe(50);
    expect(sum.sprinklersInstalled).toBe(55);
    expect(sum.extinguishersCount).toBe(4);
    expect(sum.hoseReelsCount).toBe(2);
    expect(sum.totalPipingM).toBe(130);
    const expectedMat = 55 * 450 + 4 * 2200 + 2 * 8500 + 130 * 450;
    expect(sum.materialCost).toBe(expectedMat);
    expect(sum.laborCost).toBe(Math.round(expectedMat * 0.25));
  });

  // Strict Issue #16 target gates (promoted once Issue #16 lands)
  test.fails('[Issue #16 gate] Explicit 0m riser/branch piping yields 0m instead of 0 || 45 / 0 || 120 = 165m', () => {
    const zeroPipeParams: FireProtectionParameters = {
      ...BASE_PARAMS,
      riserPipeLengthM: 0,
      branchPipeLengthM: 0,
    };
    const sum = calculateFireTakeoff(zeroPipeParams, []);
    expect(sum.totalPipingM).toBe(0);
  });

  test.fails('[Issue #16 gate] Prices landing_valve items instead of silently omitting them from Fire BOQ cost', () => {
    const zeroAllExceptValves: FireProtectionParameters = {
      ...BASE_PARAMS,
      totalFloorAreaM2: 12,
      riserPipeLengthM: 1,
      branchPipeLengthM: 1,
    };
    const withoutValves = calculateFireTakeoff(zeroAllExceptValves, [
      { id: 's', name: 'Sprinklers', type: 'sprinkler', count: 1 },
    ]);
    const withValves = calculateFireTakeoff(zeroAllExceptValves, [
      { id: 's', name: 'Sprinklers', type: 'sprinkler', count: 1 },
      { id: 'lv', name: 'Landing Valves', type: 'landing_valve', count: 2 },
    ]);
    expect(withValves.totalCost).toBeGreaterThan(withoutValves.totalCost);
  });
});
