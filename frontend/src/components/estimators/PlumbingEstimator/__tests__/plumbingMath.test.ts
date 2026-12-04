import { describe, expect, test } from 'vitest';
import {
  calculatePlumbingTakeoff,
  DEFAULT_FIXTURE_SUPPLY_RATES,
  isTypicalFloorSheetName,
} from '../plumbingMath';
import { inferPlumbingFromCad } from '../../shared/cadLayerInference';
import type { PlumbingFixtureItem, PlumbingParameters } from '../types';

const BASE_PLUMBING: PlumbingParameters = {
  numOccupants: 8,
  dailyDemandLitersPerHead: 135,
  ohtReserveDays: 1.0,
  ugtReserveDays: 1.5,
  supplyCpvc15M: 20,
  supplyCpvc20M: 10,
  supplyCpvc25M: 10,
  drainPvc75M: 15,
  drainPvc110M: 15,
  rateCpvcPerM: 95,
  ratePvcPerM: 160,
  ratePerFixtureLabor: 1200,
  currency: '₹',
};

describe('Plumbing Math & CAD Inference Tests (Issue #16)', () => {
  test('Typical Floor sheets exclude building OHT/UGT tank capital cost', () => {
    expect(isTypicalFloorSheetName('TYPICAL FLOOR PLAN')).toBe(true);
    expect(isTypicalFloorSheetName('1st Floor Plan')).toBe(true);
    expect(isTypicalFloorSheetName('GROUND FLOOR PLAN')).toBe(false);
    expect(isTypicalFloorSheetName('Terrace & Tank Layout')).toBe(false);

    const typicalSum = calculatePlumbingTakeoff(
      { ...BASE_PLUMBING, includeBuildingTanks: false },
      [{ id: 'wc1', name: 'WC', type: 'wc', count: 2 }]
    );
    expect(typicalSum.tanksIncluded).toBe(false);
    expect(typicalSum.ohtCapacityLiters).toBe(0);
    expect(typicalSum.ugtCapacityLiters).toBe(0);
    expect(typicalSum.tankCost).toBe(0);

    const buildingSum = calculatePlumbingTakeoff(
      { ...BASE_PLUMBING, includeBuildingTanks: true },
      [{ id: 'wc1', name: 'WC', type: 'wc', count: 2 }]
    );
    expect(buildingSum.tanksIncluded).toBe(true);
    expect(buildingSum.tankCost).toBeGreaterThan(0);
    expect(buildingSum.materialCost - typicalSum.materialCost).toBe(buildingSum.tankCost);
  });

  test('Computes sanitaryware fixture supply cost including bib_cock and custom rates', () => {
    const fixtures: PlumbingFixtureItem[] = [
      { id: 'f1', name: 'WC', type: 'wc', count: 2 },
      { id: 'f2', name: 'Bib Cock', type: 'bib_cock', count: 4 },
    ];
    const sum = calculatePlumbingTakeoff({ ...BASE_PLUMBING, includeBuildingTanks: false }, fixtures);
    const expectedSupply =
      2 * DEFAULT_FIXTURE_SUPPLY_RATES.wc + 4 * DEFAULT_FIXTURE_SUPPLY_RATES.bib_cock;
    expect(sum.fixtureSupplyCost).toBe(expectedSupply);

    const customSum = calculatePlumbingTakeoff(
      {
        ...BASE_PLUMBING,
        includeBuildingTanks: false,
        fixtureSupplyRates: { wc: 10000, bib_cock: 1200 },
      },
      fixtures
    );
    expect(customSum.fixtureSupplyCost).toBe(2 * 10000 + 4 * 1200);
  });

  test('inferPlumbingFromCad extracts water-supply (bib_cock) blocks and tags', () => {
    const res = inferPlumbingFromCad({
      scale_to_m: 1.0,
      lines: [],
      polylines: [],
      inserts: [{ block_name: 'BIB_COCK_15', pos: [1, 1], layer: 'P-WS' }],
      texts: [
        { text: 'BC', x: 2, y: 2, layer: 'P-WS' },
        { text: 'GEYSER', x: 3, y: 3, layer: 'P-WS' },
      ],
    });
    const bib = res.fixtures.find((f) => f.type === 'bib_cock');
    expect(bib).toBeDefined();
    expect(bib!.count).toBe(3);
  });
});
