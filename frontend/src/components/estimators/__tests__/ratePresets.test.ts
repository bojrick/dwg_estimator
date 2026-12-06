import { describe, it, expect } from 'vitest';
import {
  extractRateSpecPayload,
  mergeRatePresetIntoParams,
} from '../shared/ratePresets';

describe('ratePresets allowlist safety', () => {
  it('extractRateSpecPayload strips measured CAD quantities across disciplines', () => {
    const archPayload = extractRateSpecPayload(
      {
        extWallLengthM: 120.5,
        intWallLengthM: 245.0,
        parapetWallLengthM: 32.0,
        masonryRatePerM3: 5200,
        paintRatePerM2: 160,
        currency: '₹',
      },
      'architectural'
    );
    expect(archPayload).toEqual({
      masonryRatePerM3: 5200,
      paintRatePerM2: 160,
      currency: '₹',
    });
    expect(archPayload.extWallLengthM).toBeUndefined();
    expect(archPayload.intWallLengthM).toBeUndefined();
    expect(archPayload.parapetWallLengthM).toBeUndefined();

    const elecPayload = extractRateSpecPayload(
      {
        measuredConduitM: 248.6,
        useMeasuredConduit: true,
        rateConduitPerM: 185,
        averageRunBetweenPointsM: 3.5,
      },
      'electrical'
    );
    expect(elecPayload).toEqual({
      rateConduitPerM: 185,
      averageRunBetweenPointsM: 3.5,
    });
    expect(elecPayload.measuredConduitM).toBeUndefined();

    const plumbPayload = extractRateSpecPayload(
      {
        numOccupants: 24,
        supplyCpvc15M: 88.5,
        drainPvc110M: 42.0,
        rateCpvcPerM: 220,
        fixtureSupplyRates: { wc: 8500 },
      },
      'plumbing'
    );
    expect(plumbPayload).toEqual({
      rateCpvcPerM: 220,
      fixtureSupplyRates: { wc: 8500 },
    });

    const firePayload = extractRateSpecPayload(
      {
        totalFloorAreaM2: 950,
        riserPipeLengthM: 45,
        branchPipeLengthM: 160,
        rateSprinkler: 550,
        hazardClass: 'high',
      },
      'fire'
    );
    expect(firePayload).toEqual({
      rateSprinkler: 550,
      hazardClass: 'high',
    });
  });

  it('mergeRatePresetIntoParams never overwrites CAD-measured lengths or areas', () => {
    const currentArch = {
      extWallLengthM: 112.4,
      intWallLengthM: 380.7,
      parapetWallLengthM: 17.75,
      masonryRatePerM3: 4500,
      plasterRatePerM2: 180,
      currency: '₹',
    };
    const mergedArch = mergeRatePresetIntoParams(
      currentArch,
      {
        extWallLengthM: 0,
        intWallLengthM: 999,
        masonryRatePerM3: 5400,
        currency: 'AED',
      },
      'architectural'
    );
    expect(mergedArch.extWallLengthM).toBe(112.4);
    expect(mergedArch.intWallLengthM).toBe(380.7);
    expect(mergedArch.parapetWallLengthM).toBe(17.75);
    expect(mergedArch.masonryRatePerM3).toBe(5400);
    expect(mergedArch.plasterRatePerM2).toBe(180);
    expect(mergedArch.currency).toBe('AED');
  });

  it('mergeRatePresetIntoParams deep-merges nested rate/cover objects without losing omitted keys', () => {
    const currentPlumb = {
      supplyCpvc15M: 50,
      rateCpvcPerM: 190,
      fixtureSupplyRates: { wc: 7500, basin: 3500 },
    };
    const mergedPlumb = mergeRatePresetIntoParams(
      currentPlumb,
      {
        supplyCpvc15M: 999,
        rateCpvcPerM: 240,
        fixtureSupplyRates: { wc: 9000 },
      },
      'plumbing'
    );
    expect(mergedPlumb.supplyCpvc15M).toBe(50);
    expect(mergedPlumb.rateCpvcPerM).toBe(240);
    expect(mergedPlumb.fixtureSupplyRates).toEqual({ wc: 9000, basin: 3500 });

    const currentStruct = {
      steelRatePerKg: 68,
      defaultCoverMm: { footing: 50, column: 40, beam: 25, slab: 20, staircase: 20 },
    };
    const mergedStruct = mergeRatePresetIntoParams(
      currentStruct,
      {
        steelRatePerKg: 74,
        defaultCoverMm: { beam: 30 },
      },
      'structural'
    );
    expect(mergedStruct.steelRatePerKg).toBe(74);
    expect(mergedStruct.defaultCoverMm).toEqual({
      footing: 50,
      column: 40,
      beam: 30,
      slab: 20,
      staircase: 20,
    });
  });
});
