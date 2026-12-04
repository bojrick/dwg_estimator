import { describe, expect, test } from 'vitest';
import { calculateElectricalTakeoff } from '../electricalMath';
import type { ElectricalParameters, ElectricalPointItem } from '../types';

const BASE_PARAMS: ElectricalParameters = {
  floorHeightM: 3.0,
  averageRunBetweenPointsM: 3.5,
  loopingWastagePct: 15,
  rateConduitPerM: 120,
  rateWire1_5PerM: 18,
  rateWire2_5PerM: 28,
  rateWire4_0PerM: 45,
  ratePerPointLabor: 350,
  currency: '₹',
};

describe('Electrical Math Tests (Issue #10 / #14)', () => {
  test('calculates point counts, conduit length, wire runs, earth wire, and costs', () => {
    const points: ElectricalPointItem[] = [
      { id: 'p1', name: 'Lights', type: 'light', count: 10, dropHeightM: 0.4 },
      { id: 'p2', name: '6A', type: 'socket_6a', count: 4, dropHeightM: 1.5 },
      { id: 'p3', name: 'AC', type: 'ac_point', count: 2, dropHeightM: 0.6 },
    ];
    const sum = calculateElectricalTakeoff(BASE_PARAMS, points);
    expect(sum.totalPoints).toBe(16);
    expect(sum.totalConduitLengthM).toBeCloseTo(67.2, 1);
    expect(sum.wire1_5M).toBeGreaterThan(0);
    expect(sum.wire2_5M).toBeGreaterThan(0);
    expect(sum.wire4_0M).toBeGreaterThan(0);
    expect(sum.earthWireM).toBeGreaterThan(0);
    expect(sum.totalLaborCost).toBe(16 * 350);
    expect(sum.totalCost).toBe(sum.totalMaterialCost + sum.totalLaborCost);
  });

  test('[Issue #14] Honors explicit measuredConduitM (+ looping & drops) and supports useMeasuredConduit toggle', () => {
    const points: ElectricalPointItem[] = [
      { id: 'p1', name: 'Lights', type: 'light', count: 10, dropHeightM: 0.4 },
    ];
    const paramsWithMeasured = {
      ...BASE_PARAMS,
      measuredConduitM: 248.6,
      useMeasuredConduit: true,
    } as ElectricalParameters;
    const sum = calculateElectricalTakeoff(paramsWithMeasured, points);
    expect(sum.usedMeasuredConduit).toBe(true);
    expect(sum.totalConduitLengthM).toBeGreaterThanOrEqual(248.6);

    const sumFallback = calculateElectricalTakeoff(
      { ...paramsWithMeasured, useMeasuredConduit: false },
      points
    );
    expect(sumFallback.usedMeasuredConduit).toBe(false);
    expect(sumFallback.totalConduitLengthM).toBeCloseTo(39, 1);
  });
});
