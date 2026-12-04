import { describe, expect, test } from 'vitest';
import { calculateFireTakeoff } from '../fireMath';
import { inferFireFromCad } from '../../shared/cadLayerInference';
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

  // Issue #16 promoted gates & new coverage
  test('[Issue #16] Explicit 0m riser/branch piping yields 0m instead of 0 || 45 / 0 || 120 = 165m', () => {
    const zeroPipeParams: FireProtectionParameters = {
      ...BASE_PARAMS,
      riserPipeLengthM: 0,
      branchPipeLengthM: 0,
    };
    const sum = calculateFireTakeoff(zeroPipeParams, []);
    expect(sum.totalPipingM).toBe(0);
    expect(sum.pipeCost).toBe(0);
  });

  test('[Issue #16] Prices landing_valve, alarm_valve, and fire_pump items in Fire BOQ cost', () => {
    const zeroAllExceptValves: FireProtectionParameters = {
      ...BASE_PARAMS,
      totalFloorAreaM2: 12,
      riserPipeLengthM: 1,
      branchPipeLengthM: 1,
      rateLandingValve: 6500,
      rateAlarmValve: 35000,
      rateFirePump: 185000,
    };
    const withoutValves = calculateFireTakeoff(zeroAllExceptValves, [
      { id: 's', name: 'Sprinklers', type: 'sprinkler', count: 1 },
    ]);
    const withValves = calculateFireTakeoff(zeroAllExceptValves, [
      { id: 's', name: 'Sprinklers', type: 'sprinkler', count: 1 },
      { id: 'lv', name: 'Landing Valves', type: 'landing_valve', count: 2 },
      { id: 'av', name: 'Alarm Valves', type: 'alarm_valve', count: 1 },
      { id: 'fp', name: 'Fire Pump', type: 'fire_pump', count: 1 },
    ]);
    expect(withValves.landingValvesCount).toBe(2);
    expect(withValves.alarmValvesCount).toBe(1);
    expect(withValves.firePumpsCount).toBe(1);
    const addedMat = 2 * 6500 + 35000 + 185000;
    expect(withValves.materialCost - withoutValves.materialCost).toBe(addedMat);
    expect(withValves.totalCost).toBeGreaterThan(withoutValves.totalCost);
  });

  test('[Issue #16] inferFireFromCad does not crash on WC inserts and uses DCEL room area over bbox', () => {
    // 10m x 10m room inside a huge 50m x 50m bounding box (0.68 * 2500 = 1700 m² vs 100 m² DCEL)
    const rawData = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 50, max_y: 50 },
      lines: [
        { start: [0, 0], end: [10, 0], layer: 'A-WALL' },
        { start: [10, 0], end: [10, 10], layer: 'A-WALL' },
        { start: [10, 10], end: [0, 10], layer: 'A-WALL' },
        { start: [0, 10], end: [0, 0], layer: 'A-WALL' },
      ],
      polylines: [],
      texts: [{ text: 'HALL', x: 5, y: 5, layer: 'A-ANNO' }],
      inserts: [{ block_name: 'WC', pos: [2, 2], layer: 'P-SAN' }],
    };
    const res = inferFireFromCad(rawData);
    expect(res.paramPatch.totalFloorAreaM2).toBeLessThan(200);
  });
});
