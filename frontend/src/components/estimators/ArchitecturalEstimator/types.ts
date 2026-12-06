import type { TracedLinearRun } from '../shared/CadEstimatorCanvas';

export type FloorFinishType = 'vitrified_tile' | 'marble' | 'granite' | 'wooden' | 'concrete';
export type BlockType = 'aac' | 'clay_brick' | 'concrete_block';
export type OpeningType = 'door' | 'sliding_door' | 'window' | 'ventilator' | 'opening';

export interface OpeningInstanceGeometry {
  bbox: { min_x: number; min_y: number; max_x: number; max_y: number };
  center: [number, number];
  widthM: number;
  tag?: string;
}

export type RoomDerivationMethod =
  | 'cad_polygon'
  | 'cad_dims'
  | 'wall_enclosure'
  | 'user_picked'
  | 'manual';

export interface RoomDefinition {
  id: string;
  name: string;
  areaM2: number;
  perimeterM: number;
  floorFinish: FloorFinishType;
  included?: boolean; // default true; false excludes room from takeoff
  widthM?: number;
  lengthM?: number;
  derivationMethod?: RoomDerivationMethod;
  dimensionText?: string;
  sourceLayer?: string;
  isVerified?: boolean;
  bbox?: { min_x: number; min_y: number; max_x: number; max_y: number };
  boundaryPolygon?: [number, number][]; // Exact polygon vertices in CAD world coordinates
  holes?: [number, number][][]; // Interior cutouts (e.g. S-COL columns inside open parking bays)
  parapetLengthM?: number; // Length of boundary formed by parapet walls
  isParapetEnclosed?: boolean; // True if room is a balcony / terrace bounded by parapet
}

export interface ExcludedVoidPolygon {
  label: string;
  kind: 'lift' | 'cutout';
  areaM2: number;
  perimeterM?: number;
  shaftPlasterM2?: number;
  boundaryPolygon: [number, number][];
  bbox: { min_x: number; min_y: number; max_x: number; max_y: number };
}

export interface DetectedColumnGeometry {
  id: string;
  pts: [number, number][];
  bbox: { min_x: number; min_y: number; max_x: number; max_y: number };
  widthMm: number;
  depthMm: number;
  isLShaped: boolean;
  areaM2: number;
  perimeterM: number;
  volumeM3: number;
  shutteringM2: number;
  layer: string;
}

export interface DetectedSunkSlab {
  id: string;
  kind: 'toilet' | 'wash' | 'balcony' | 'wet';
  pts: [number, number][];
  bbox: { min_x: number; min_y: number; max_x: number; max_y: number };
  areaM2: number;
  depthMm: number;
  cobaVolumeM3: number;
  layer: string;
}

export interface DetectedProjectionRibbon {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  lengthM: number;
  widthM: number;
  areaM2: number;
  layer: string;
}

export interface DetectedStaircaseCore {
  id: string;
  bbox: { min_x: number; min_y: number; max_x: number; max_y: number };
  areaM2: number;
  treadCount: number;
  riserCount: number;
  flightWidthM: number;
  railingLengthM: number;
  treadLines: { x1: number; y1: number; x2: number; y2: number }[];
}

export interface OpeningDefinition {
  id: string;
  mark: string; // e.g. D1, D2, W1
  type: OpeningType;
  widthM: number;
  heightM: number;
  count: number;
  description?: string;
  included?: boolean; // default true
  unitRate?: number; // rate per unit (₹/no)
  sourceLayer?: string;
  sillHeightM?: number;
  instances?: OpeningInstanceGeometry[];
}

export interface ArchitecturalParameters {
  floorHeightM: number;
  beamDepthM?: number;
  heightSourceNote?: string;
  extWallLengthM: number;
  intWallLengthM: number;
  exteriorEnvelopeWallLengthM?: number; // 115mm infill walls facing open exterior sky (1 ext + 1 int plaster face)
  extWallThicknessM: number;
  intWallThicknessM: number;
  blockType: BlockType;
  blockLengthMm: number;
  blockHeightMm: number;
  blockWidthMm: number;
  mortarJointMm: number;
  wastagePct: number;
  internalPlasterThicknessMm: number;
  externalPlasterThicknessMm: number;
  masonryRatePerM3: number;
  plasterRatePerM2: number;
  paintRatePerM2: number;
  flooringRatePerM2: number;
  vitrifiedRatePerM2?: number;
  graniteRatePerM2?: number;
  marbleRatePerM2?: number;
  woodenRatePerM2?: number;
  concreteFloorRatePerM2?: number;
  skirtingRatePerM?: number;
  doorRatePerM2?: number;
  windowRatePerM2?: number;
  slidingDoorRatePerM2?: number;
  shutterRatePerM2?: number;
  parapetWallHeightM?: number; // e.g. 1.0m for balcony/terrace parapet
  parapetWallThicknessM?: number; // e.g. 0.115m (4.5")
  parapetWallLengthM?: number; // total parapet length across sheet
  parapetMasonryRatePerM3?: number;
  railingLengthM?: number; // total glass/SS railing length (m)
  railingHeightM?: number; // e.g. 1.15m glass balustrade
  railingRatePerM?: number;
  // Ancillary wet-area / structural finish rates & toggles (enabled by default when extracted)
  waterproofingRatePerM2?: number;
  cobaRatePerM3?: number;
  chajjaRatePerM2?: number;
  stairRailingRatePerM?: number;
  toiletDadoHeightM?: number;
  dadoRatePerM2?: number;
  kitchenCounterLengthPerUnitM?: number;
  kitchenCounterRatePerM?: number;
  includeShaftPlaster?: boolean;
  includeSunkenWaterproofing?: boolean;
  includeChajja?: boolean;
  includeStaircaseFinishes?: boolean;
  includeToiletDado?: boolean;
  includeKitchenCounter?: boolean;
  currency: string;
}

export interface ArchFlooringBreakdownRow {
  finish: FloorFinishType;
  label: string;
  areaM2: number;
  ratePerM2: number;
  amount: number;
}

export interface ArchAncillaryScheduleRow {
  id: 'shaft_plaster' | 'sunken_wp' | 'chajja' | 'staircase' | 'toilet_dado' | 'kitchen_counter';
  label: string;
  countLabel: string;
  qtyLabel: string;
  amount: number;
  included: boolean;
  toggleKey: keyof ArchitecturalParameters;
}

export interface OpeningScheduleRow {
  id: string;
  mark: string;
  type: OpeningType;
  description: string;
  sizeLabel: string;
  widthM: number;
  heightM: number;
  unitAreaM2: number;
  count: number;
  totalAreaM2: number;
  unitRate: number;
  amount: number;
}

export interface MaterialOrderQuantity {
  id: string;
  category: 'masonry' | 'cement' | 'sand' | 'flooring' | 'paint' | 'openings' | 'railing';
  item: string;
  netQuantity: number;
  netUnit: string;
  orderQuantity: number;
  commercialUnit: string;
  specification: string;
  estimatedCost: number;
}

export interface ArchTakeoffSummary {
  clearWallHeightM: number;
  grossWallAreaM2: number;
  totalOpeningsAreaM2: number;
  netExtWallAreaM2: number;
  netIntWallAreaM2: number;
  extMasonryVolumeM3: number;
  intMasonryVolumeM3: number;
  parapetMasonryVolumeM3?: number;
  parapetWallLengthM?: number;
  railingLengthM: number;
  railingCost: number;
  totalMasonryVolumeM3: number;
  singleBlockVolumeM3: number;
  totalBlocksRequired: number;
  internalPlasterAreaM2: number;
  externalPlasterAreaM2: number;
  ceilingPlasterAreaM2: number;
  totalFlooringAreaM2: number;
  totalSkirtingLengthM: number;
  flooringCost: number;
  skirtingCost: number;
  ancillaryCost: number;
  flooringBreakdown: ArchFlooringBreakdownRow[];
  ancillarySchedules: ArchAncillaryScheduleRow[];
  doorsCount: number;
  windowsCount: number;
  ventilatorsCount: number;
  openingsCost: number;
  openingSchedule: OpeningScheduleRow[];
  orderQuantities: MaterialOrderQuantity[];
  totalCost: number;
}

export const CURRENT_ARCH_INFERENCE_VERSION = 3;

export interface SheetEstimateRecord {
  sheetId: string;
  sheetName: string;
  updatedAt: string;
  inferenceVersion?: number;
  parameters: ArchitecturalParameters;
  rooms: RoomDefinition[];
  openings: OpeningDefinition[];
  roleOverrides?: Record<string, string>;
  scanBox?: { min_x: number; min_y: number; max_x: number; max_y: number } | null;
  summary: ArchTakeoffSummary;
  notes?: string;
  wallSegments?: {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    lengthM: number;
    thicknessMm: number;
    kind: 'ext_wall' | 'int_wall' | 'parapet' | 'railing';
    layer: string;
    isExteriorEnvelope?: boolean;
  }[];
  excludedVoids?: ExcludedVoidPolygon[];
  columns?: DetectedColumnGeometry[];
  sunkSlabs?: DetectedSunkSlab[];
  projections?: DetectedProjectionRibbon[];
  staircases?: DetectedStaircaseCore[];
  tracedRuns?: TracedLinearRun[];
  floorMultiplier?: number;
  lastScanNote?: string;
}

export interface BuildingFloorLevel {
  label: string;
  elevationM: number;
  storeyHeightM: number;
  clearHeightM: number;
  kind: 'plinth' | 'typical' | 'terrace' | 'roof';
}

export interface BuildingStackProfile {
  sourceSheetId?: string;
  sourceSheetName: string;
  plinthHeightM: number;
  typicalStoreyHeightM: number;
  beamDepthM: number;
  clearTypicalHeightM: number;
  clearPlinthHeightM: number;
  totalUpperFloors: number;
  levels: BuildingFloorLevel[];
}

export interface EstimateVersion {
  id: string;
  versionNumber: number;
  timestamp: string;
  label?: string;
  sheetId?: string;
  sheetName?: string;
  totalCost: number;
  notes?: string;
  snapshot: any;
}
