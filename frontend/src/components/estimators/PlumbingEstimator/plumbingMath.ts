import {
  PlumbingParameters,
  PlumbingFixtureItem,
  PlumbingFixtureType,
  PlumbingTakeoffSummary,
} from './types';

export const DEFAULT_FIXTURE_SUPPLY_RATES: Record<PlumbingFixtureType, number> = {
  wc: 8500,
  basin: 4500,
  sink: 4200,
  shower: 3800,
  urinal: 5500,
  floor_trap: 650,
  bib_cock: 950,
};

/**
 * Returns true when a sheet name represents a repeating/typical/upper floor rather than ground/terrace/all-sheets.
 */
export function isTypicalFloorSheetName(sheetName?: string): boolean {
  if (!sheetName) return false;
  const s = sheetName.trim();
  if (/\b(ground|terrace|roof|basement|all\s*sheets)\b/i.test(s)) return false;
  return /\b(typical|typ\.?|upper|1st|2nd|3rd|4th|5th|6th|7th|8th|9th|10th|first|second|third|fourth|fifth)\s*(?:flr|floor)?\b/i.test(
    s
  );
}

export function calculatePlumbingTakeoff(
  params: PlumbingParameters,
  fixtures: PlumbingFixtureItem[]
): PlumbingTakeoffSummary {
  const totalFixtures = fixtures.reduce((acc, f) => acc + (f.count || 0), 0);

  // Daily water demand (IS 1172)
  const occupants = params.numOccupants || 8;
  const lpdPerHead = params.dailyDemandLitersPerHead || 135;
  const dailyWaterDemandLpd = occupants * lpdPerHead;

  // Tank sizing: building-level only unless disabled on Typical Floor sheets
  const tanksIncluded = params.includeBuildingTanks !== false;
  const ohtCapacityLiters = tanksIncluded
    ? Math.ceil((dailyWaterDemandLpd * (params.ohtReserveDays || 1.0)) / 500) * 500
    : 0;
  const ugtCapacityLiters = tanksIncluded
    ? Math.ceil((dailyWaterDemandLpd * (params.ugtReserveDays || 1.5)) / 1000) * 1000
    : 0;

  // Piping totals
  const totalSupplyPipeM =
    (params.supplyCpvc15M || 0) + (params.supplyCpvc20M || 0) + (params.supplyCpvc25M || 0);
  const totalDrainPipeM = (params.drainPvc75M || 0) + (params.drainPvc110M || 0);

  // Costs
  const supplyPipeCost = totalSupplyPipeM * (params.rateCpvcPerM || 95);
  const drainPipeCost = totalDrainPipeM * (params.ratePvcPerM || 160);
  const tankCost = tanksIncluded ? Math.round(ohtCapacityLiters * 6.5 + ugtCapacityLiters * 5.0) : 0;
  const fixtureSupplyCost = Math.round(
    fixtures.reduce((acc, f) => {
      const unitRate =
        params.fixtureSupplyRates?.[f.type] ?? DEFAULT_FIXTURE_SUPPLY_RATES[f.type] ?? 0;
      return acc + (f.count || 0) * unitRate;
    }, 0)
  );
  const materialCost = Math.round(supplyPipeCost + drainPipeCost + tankCost + fixtureSupplyCost);
  const laborCost = Math.round(totalFixtures * (params.ratePerFixtureLabor || 1200));
  const totalCost = materialCost + laborCost;

  return {
    totalFixtures,
    dailyWaterDemandLpd,
    ohtCapacityLiters,
    ugtCapacityLiters,
    totalSupplyPipeM,
    totalDrainPipeM,
    tankCost,
    fixtureSupplyCost,
    tanksIncluded,
    materialCost,
    laborCost,
    totalCost,
  };
}

