export type FireItemType =
  | 'sprinkler'
  | 'extinguisher'
  | 'hose_reel'
  | 'landing_valve'
  | 'alarm_valve'
  | 'fire_pump'
  | 'riser_pipe';
export type HazardClass = 'light' | 'ordinary' | 'high';

export interface FireProtectionItem {
  id: string;
  name: string;
  type: FireItemType;
  count: number;
  specs?: string;
  coords?: [number, number][];
}

export interface FireProtectionParameters {
  totalFloorAreaM2: number;
  hazardClass: HazardClass;
  sprinklerCoverageM2: number;
  riserPipeLengthM: number;
  branchPipeLengthM: number;
  rateSprinkler: number;
  rateExtinguisher: number;
  rateHoseReel: number;
  ratePipePerM: number;
  rateLandingValve?: number;
  rateAlarmValve?: number;
  rateFirePump?: number;
  currency: string;
}

export interface FireTakeoffSummary {
  minRecommendedSprinklers: number;
  sprinklersInstalled: number;
  extinguishersCount: number;
  hoseReelsCount: number;
  landingValvesCount: number;
  alarmValvesCount: number;
  firePumpsCount: number;
  totalPipingM: number;
  pipeCost: number;
  materialCost: number;
  laborCost: number;
  totalCost: number;
}

