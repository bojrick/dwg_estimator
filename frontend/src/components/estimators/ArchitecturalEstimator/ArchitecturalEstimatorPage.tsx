import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { SiblingPlanOption } from '../shared/revisionOverlay';
import { isRasterRawData } from '../shared/rasterCalibration';
import {
  Save,
  Download,
  Plus,
  Trash2,
  Scan,
  Crop,
  Ruler,
  Layers,
  CheckCircle2,
  AlertTriangle,
  ArrowRight,
  X,
  Crosshair,
  Scissors,
  MapPin,
  FileSpreadsheet,
  PackageCheck,
} from 'lucide-react';
import {
  ArchitecturalParameters,
  RoomDefinition,
  ExcludedVoidPolygon,
  DetectedColumnGeometry,
  DetectedSunkSlab,
  DetectedProjectionRibbon,
  DetectedStaircaseCore,
  OpeningDefinition,
  FloorFinishType,
  BlockType,
  OpeningType,
  SheetEstimateRecord,
  EstimateVersion,
  BuildingStackProfile,
  CURRENT_ARCH_INFERENCE_VERSION,
} from './types';

export function isArchCacheStale(record: any): boolean {
  if (!record) return false;
  const hasData =
    (Array.isArray(record.rooms) && record.rooms.length > 0) ||
    (Array.isArray(record.openings) && record.openings.length > 0);
  return hasData && (Number(record.inferenceVersion) || 0) < CURRENT_ARCH_INFERENCE_VERSION;
}

function openingPinColor(type: OpeningType): string {
  if (type === 'door') return '#fbbf24';
  if (type === 'sliding_door') return '#34d399';
  if (type === 'opening') return '#c084fc';
  return '#38bdf8';
}
import { calculateArchTakeoff } from './archMath';
import { cropRawDataToSheet } from '../../SheetSelectorModal';
import {
  CadEstimatorCanvas,
  CadEstimatorCanvasHandle,
  WorldBBox,
  TracedLinearRun,
  drawTracedLinearRuns,
  toggleCountPin,
  drawCountPins,
  computePolygonMetrics,
  computeNetRoomAreaM2,
} from '../shared/CadEstimatorCanvas';
import {
  exportTakeoffReport,
  ReportExportPayload,
  ReportLineItem,
} from '../shared/reportExport';
import { TracedRunsChip } from '../shared/TracedRunsChip';
import { RatePresetBar } from '../shared/RatePresetBar';
import { mergeRatePresetIntoParams, useAutoApplyDefaultPreset } from '../shared/ratePresets';
import {
  analyzeCadLayers,
  inferArchitecturalFromCad,
  pointInPoly,
  traceWallBoundaryEnclosure,
  synthesizeBuildingStack,
  inferFloorMultiplierForSheet,
  computeBuildingStackRollup,
  SheetViewClassification,
  DetectedWallSegment,
} from '../shared/cadLayerInference';
import { EstimatorWorkstationShell } from '../shared/EstimatorWorkstationShell';

interface ArchitecturalEstimatorPageProps {
  plan: any;
  rawData: any;
  fullRawData?: any;
  siblingPlans?: SiblingPlanOption[];
  onLoadSiblingPlanRaw?: (planId: number) => Promise<any>;
  onCalibrateScale?: (scaleToM: number, applyAllSheets: boolean) => Promise<void> | void;
  isGuest?: boolean;
  onBack: () => void;
  onSaveEstimate: (estimate: any) => Promise<void>;
  showToast: (msg: string) => void;
}

type ArchStep = 'scope' | 'elements' | 'specs' | 'takeoff';

const DEFAULT_PARAMS: ArchitecturalParameters = {
  floorHeightM: 3.0,
  beamDepthM: 0.45,
  extWallLengthM: 40.0,
  intWallLengthM: 25.0,
  extWallThicknessM: 0.23,
  intWallThicknessM: 0.115,
  parapetWallHeightM: 1.0,
  parapetWallThicknessM: 0.115,
  parapetWallLengthM: 0,
  railingLengthM: 0,
  railingHeightM: 1.15,
  railingRatePerM: 3200,
  blockType: 'aac',
  blockLengthMm: 600,
  blockHeightMm: 200,
  blockWidthMm: 150,
  mortarJointMm: 10,
  wastagePct: 5,
  internalPlasterThicknessMm: 12,
  externalPlasterThicknessMm: 18,
  masonryRatePerM3: 4500,
  plasterRatePerM2: 180,
  paintRatePerM2: 140,
  flooringRatePerM2: 750,
  vitrifiedRatePerM2: 750,
  graniteRatePerM2: 1450,
  marbleRatePerM2: 1850,
  woodenRatePerM2: 1350,
  concreteFloorRatePerM2: 420,
  skirtingRatePerM: 180,
  doorRatePerM2: 4200,
  windowRatePerM2: 3600,
  slidingDoorRatePerM2: 5200,
  shutterRatePerM2: 3800,
  waterproofingRatePerM2: 650,
  cobaRatePerM3: 4200,
  chajjaRatePerM2: 1850,
  stairRailingRatePerM: 2400,
  toiletDadoHeightM: 2.1,
  dadoRatePerM2: 850,
  kitchenCounterLengthPerUnitM: 3.0,
  kitchenCounterRatePerM: 5500,
  includeShaftPlaster: true,
  includeSunkenWaterproofing: true,
  includeChajja: true,
  includeStaircaseFinishes: true,
  includeToiletDado: true,
  includeKitchenCounter: true,
  currency: '₹',
};

export function formatOpeningTypeLabel(type: string): string {
  if (type === 'sliding_door') return 'Sliding door';
  if (type === 'opening') return 'Cased opening';
  if (type === 'ventilator') return 'Ventilator';
  if (type === 'window') return 'Window';
  if (type === 'door') return 'Door';
  return type;
}

export const ARCH_ROLE_OPTIONS: { value: string; label: string }[] = [
  { value: 'ext_wall', label: 'External wall' },
  { value: 'int_wall', label: 'Internal wall' },
  { value: 'wall', label: 'Wall (auto split)' },
  { value: 'parapet', label: 'Parapet / balcony wall' },
  { value: 'railing', label: 'Glass / SS railing' },
  { value: 'sunk_slab', label: 'Sunken slab / WP' },
  { value: 'projection', label: 'Chajja / projection' },
  { value: 'door', label: 'Door / swing' },
  { value: 'window', label: 'Window / glazing' },
  { value: 'room', label: 'Room boundary' },
  { value: 'annotation', label: 'Annotation / ignore' },
  { value: 'general', label: 'General geometry' },
];

export const ArchitecturalEstimatorPage: React.FC<ArchitecturalEstimatorPageProps> = ({
  plan,
  rawData,
  fullRawData,
  siblingPlans,
  onLoadSiblingPlanRaw,
  onCalibrateScale,
  onBack,
  onSaveEstimate,
  showToast,
}) => {
  const savedState = plan?.discipline_estimates?.architectural || plan?.architectural_estimate || {};

  const sheets = useMemo<any[]>(
    () => plan?.sheets || fullRawData?.sheets || rawData?.sheets || [],
    [plan?.sheets, fullRawData?.sheets, rawData?.sheets]
  );

  // Default to the first isolated sheet (not 'all') so wall lengths & rooms are scoped to one sheet
  const [activeSheetId, setActiveSheetId] = useState<string>(
    () => savedState.active_sheet_id || plan?.active_sheet_id || sheets[0]?.id || 'all'
  );

  const activeSheet = useMemo(
    () => sheets.find((s) => s.id === activeSheetId),
    [sheets, activeSheetId]
  );
  const activeSheetName = useMemo(
    () =>
      activeSheetId === 'all'
        ? `All Sheets (${sheets.length || 1})`
        : activeSheet?.name || savedState.sheetName || 'Selected Sheet',
    [activeSheetId, activeSheet, sheets.length, savedState.sheetName]
  );

  const [bySheet, setBySheet] = useState<Record<string, SheetEstimateRecord>>(
    () => savedState.by_sheet || {}
  );
  const [versions, setVersions] = useState<EstimateVersion[]>(() => savedState.versions || []);

  const initialSheetRecord = savedState.by_sheet?.[activeSheetId] || savedState;
  const isInitialCacheStale = isArchCacheStale(initialSheetRecord);
  const hasSavedForInitialSheet = Boolean(
    !isInitialCacheStale &&
    ((initialSheetRecord?.rooms && initialSheetRecord.rooms.length > 0) ||
      (initialSheetRecord?.openings && initialSheetRecord.openings.length > 0))
  );

  const [step, setStep] = useState<ArchStep>('scope');
  const [elementSubTab, setElementSubTab] = useState<'rooms' | 'openings'>('rooms');
  const [takeoffSubTab, setTakeoffSubTab] = useState<'boq' | 'orders' | 'combined'>('boq');

  const [params, setParams] = useState<ArchitecturalParameters>(() => ({
    ...DEFAULT_PARAMS,
    ...(initialSheetRecord?.parameters || {}),
  }));
  const [rooms, setRooms] = useState<RoomDefinition[]>(() => initialSheetRecord?.rooms || []);
  const [openings, setOpenings] = useState<OpeningDefinition[]>(
    () => initialSheetRecord?.openings || []
  );
  const [roleOverrides, setRoleOverrides] = useState<Record<string, string>>(
    () => initialSheetRecord?.roleOverrides || {}
  );
  const [scanBox, setScanBox] = useState<WorldBBox | null>(
    () => initialSheetRecord?.scanBox || null
  );
  const [notes, setNotes] = useState<string>(() => initialSheetRecord?.notes || '');
  const [lastScanNote, setLastScanNote] = useState<string>('');
  const [sheetViewInfo, setSheetViewInfo] = useState<SheetViewClassification | null>(null);
  const [forceFloorPlan, setForceFloorPlan] = useState<boolean>(false);
  const [wallSegments, setWallSegments] = useState<DetectedWallSegment[]>([]);
  const [excludedVoids, setExcludedVoids] = useState<ExcludedVoidPolygon[]>([]);
  const [columns, setColumns] = useState<DetectedColumnGeometry[]>([]);
  const [sunkSlabs, setSunkSlabs] = useState<DetectedSunkSlab[]>([]);
  const [projections, setProjections] = useState<DetectedProjectionRibbon[]>([]);
  const [staircases, setStaircases] = useState<DetectedStaircaseCore[]>([]);
  type OverlayKey =
    | 'rooms'
    | 'walls'
    | 'parapetRailings'
    | 'openings'
    | 'columns'
    | 'stairs'
    | 'sunkSlabs'
    | 'projections'
    | 'voids';
  const [overlayOverride, setOverlayOverride] = useState<Partial<Record<OverlayKey, boolean>>>({});
  const [hoveredOverlayKey, setHoveredOverlayKey] = useState<OverlayKey | null>(null);
  const [hoveredRoomId, setHoveredRoomId] = useState<string | null>(null);

  const overlayVisibility = useMemo<Record<OverlayKey, boolean>>(() => {
    const isScope = step === 'scope';
    const isOpeningsTab = step === 'elements' && elementSubTab === 'openings';
    return {
      rooms: overlayOverride.rooms ?? true,
      walls: overlayOverride.walls ?? isScope,
      parapetRailings: overlayOverride.parapetRailings ?? isScope,
      openings: overlayOverride.openings ?? isOpeningsTab,
      columns: overlayOverride.columns ?? isScope,
      stairs: overlayOverride.stairs ?? isScope,
      sunkSlabs: overlayOverride.sunkSlabs ?? isScope,
      projections: overlayOverride.projections ?? isScope,
      voids: overlayOverride.voids ?? true,
    };
  }, [overlayOverride, step, elementSubTab]);

  const showWallOverlay = overlayVisibility.walls || overlayVisibility.parapetRailings;
  const showComponentsOverlay =
    overlayVisibility.columns ||
    overlayVisibility.stairs ||
    overlayVisibility.sunkSlabs ||
    overlayVisibility.projections ||
    overlayVisibility.voids;

  const toggleOverlayKey = (key: OverlayKey) =>
    setOverlayOverride((prev) => ({ ...prev, [key]: !overlayVisibility[key] }));

  const toggleOverlayGroup = (keys: OverlayKey[], targetState: boolean) =>
    setOverlayOverride((prev) => {
      const next = { ...prev };
      for (const k of keys) next[k] = targetState;
      return next;
    });

  // Interactive CAD canvas states
  const [highlightedLayers, setHighlightedLayers] = useState<string[]>([]);
  const [highlightedMark, setHighlightedMark] = useState<string | null>(null);
  const [hoveredOpeningMark, setHoveredOpeningMark] = useState<string | null>(null);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [expandedCutoutRoomId, setExpandedCutoutRoomId] = useState<string | null>(null);
  const [tracedRuns, setTracedRuns] = useState<TracedLinearRun[]>(
    () => initialSheetRecord?.tracedRuns || savedState.tracedRuns || []
  );
  const [isSelectingBox, setIsSelectingBox] = useState(false);
  const [pickTarget, setPickTarget] = useState<
    | null
    | {
      kind:
      | 'extWall'
      | 'intWall'
      | 'parapetWall'
      | 'roomPerim'
      | 'verifyRoomPoly'
      | 'newRoomPoly'
      | 'addRoomCutout'
      | 'countOpening'
      | 'traceWallBoundary';
      roomId?: string;
      openingId?: string;
      label: string;
    }
  >(null);
  const activeCountOpening = useMemo(
    () =>
      pickTarget?.kind === 'countOpening' && pickTarget.openingId
        ? openings.find((o) => o.id === pickTarget.openingId) || null
        : null,
    [pickTarget, openings]
  );
  const [isSaving, setIsSaving] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const canvasRef = useRef<CadEstimatorCanvasHandle | null>(null);

  const masterRawData = useMemo(() => fullRawData || rawData || null, [fullRawData, rawData]);
  const buildingStack = useMemo<BuildingStackProfile | null>(
    () => synthesizeBuildingStack(masterRawData, sheets, cropRawDataToSheet),
    [masterRawData, sheets]
  );
  const allSheetNames = useMemo(
    () => sheets.map((s) => String(s?.name || s?.title || '')).filter(Boolean),
    [sheets]
  );
  const [floorMultiplier, setFloorMultiplier] = useState<number>(
    () =>
      initialSheetRecord?.floorMultiplier ??
      inferFloorMultiplierForSheet(activeSheetName, allSheetNames, buildingStack)
  );
  const applyStackHeightsToPatch = useCallback(
    (patch: Partial<ArchitecturalParameters>, sheetName: string, isFloorPlan: boolean) => {
      if (!isFloorPlan) return patch;
      const isTerraceOrRoof = /\b(terrace|roof|mumty)\b/i.test(sheetName);
      if (isTerraceOrRoof) {
        const sc = (buildingStack?.levels || []).find((l) => /stair|cabin|mumty/i.test(l.label));
        const cabinH = sc && sc.storeyHeightM >= 2.1 && sc.storeyHeightM <= 3.5 ? sc.storeyHeightM : 2.6;
        return {
          ...patch,
          floorHeightM: cabinH,
          beamDepthM: 0,
          heightSourceNote: buildingStack
            ? `Terrace stair cabin (${buildingStack.sourceSheetName})`
            : 'Terrace stair cabin height',
        };
      }
      if (!buildingStack) return patch;
      const isGroundOrPlinth = /\b(ground|plinth|stilt|parking)\b/i.test(sheetName);
      return {
        ...patch,
        floorHeightM: isGroundOrPlinth
          ? buildingStack.plinthHeightM
          : buildingStack.typicalStoreyHeightM,
        beamDepthM: buildingStack.beamDepthM,
        heightSourceNote: `From ${buildingStack.sourceSheetName}`,
      };
    },
    [buildingStack]
  );
  const activeRaw = useMemo(() => {
    if (!masterRawData) return null;
    if (!activeSheet || activeSheetId === 'all') return masterRawData;
    return cropRawDataToSheet(masterRawData, activeSheet);
  }, [masterRawData, activeSheet, activeSheetId]);

  const layerStats = useMemo(
    () => analyzeCadLayers(activeRaw, 'architectural', scanBox, roleOverrides),
    [activeRaw, scanBox, roleOverrides]
  );

  const runCadInference = useCallback(
    (
      targetRaw: any,
      boxOverride?: WorldBBox | null,
      overridesOverride?: Record<string, string>,
      silent?: boolean,
      forceOverride?: boolean
    ) => {
      if (!targetRaw || isRasterRawData(targetRaw)) return;
      const force = forceOverride !== undefined ? forceOverride : forceFloorPlan;
      const res = inferArchitecturalFromCad(
        targetRaw,
        boxOverride !== undefined ? boxOverride : scanBox,
        overridesOverride || roleOverrides,
        { forceFloorPlan: force }
      );
      setSheetViewInfo({
        viewType: res.viewType,
        reason: res.viewReason,
        sectionDatums: res.sectionDatums,
        inferredFloorHeightM: res.inferredFloorHeightM,
        inferredPlinthHeightM: res.inferredPlinthHeightM,
      });
      setRooms(res.rooms);
      setOpenings(res.openings);
      setWallSegments(res.wallSegments || []);
      setExcludedVoids(res.excludedVoids || []);
      setColumns(res.columns || []);
      setSunkSlabs(res.sunkSlabs || []);
      setProjections(res.projections || []);
      setStaircases(res.staircases || []);
      const isFloorPlan = res.viewType === 'floor_plan' || force;
      const patched = applyStackHeightsToPatch(res.paramPatch, activeSheetName, isFloorPlan);
      setFloorMultiplier(
        inferFloorMultiplierForSheet(activeSheetName, allSheetNames, buildingStack)
      );
      if (res.viewType !== 'floor_plan' && !force) {
        setParams((prev) => ({ ...DEFAULT_PARAMS, currency: prev.currency, ...patched }));
      } else if (Object.keys(patched).length > 0) {
        setParams((prev) => ({ ...prev, ...patched }));
      }
      setLastScanNote(res.summaryNote);
      if (!silent) showToast(res.summaryNote);
    },
    [
      scanBox,
      roleOverrides,
      forceFloorPlan,
      showToast,
      activeSheetName,
      allSheetNames,
      buildingStack,
      applyStackHeightsToPatch,
    ]
  );

  // Auto-infer on initial mount if current sheet has no saved rooms/openings OR saved cache is pre-v2 DCEL
  useEffect(() => {
    if (!hasSavedForInitialSheet && activeRaw && !sheetViewInfo) {
      runCadInference(activeRaw, scanBox, roleOverrides, true, false);
      if (isInitialCacheStale) {
        showToast('Refreshed outdated cached takeoff to v2 DCEL engine');
      }
    }
  }, [hasSavedForInitialSheet, activeRaw, sheetViewInfo]); // eslint-disable-line react-hooks/exhaustive-deps

  const summary = useMemo(
    () =>
      calculateArchTakeoff(params, rooms, openings, {
        sunkSlabs,
        projections,
        staircases,
        excludedVoids,
      }),
    [params, rooms, openings, sunkSlabs, projections, staircases, excludedVoids]
  );

  // Snapshot current sheet into `bySheet` whenever user switches sheets
  const currentSheetRecord = useMemo<SheetEstimateRecord>(
    () => ({
      sheetId: activeSheetId,
      sheetName: activeSheetName,
      updatedAt: new Date().toISOString(),
      inferenceVersion: CURRENT_ARCH_INFERENCE_VERSION,
      parameters: params,
      rooms,
      openings,
      roleOverrides,
      scanBox,
      summary,
      notes,
      wallSegments,
      excludedVoids,
      columns,
      sunkSlabs,
      projections,
      staircases,
      tracedRuns,
      floorMultiplier,
      lastScanNote,
    }),
    [
      activeSheetId,
      activeSheetName,
      params,
      rooms,
      openings,
      roleOverrides,
      scanBox,
      summary,
      notes,
      wallSegments,
      excludedVoids,
      columns,
      sunkSlabs,
      projections,
      staircases,
      tracedRuns,
      floorMultiplier,
      lastScanNote,
    ]
  );

  const handleSelectSheet = (nextSheetId: string) => {
    if (nextSheetId === activeSheetId) return;
    const updatedMap = { ...bySheet, [activeSheetId]: currentSheetRecord };
    setBySheet(updatedMap);
    setActiveSheetId(nextSheetId);
    setSelectedRoomId(null);
    setHighlightedMark(null);
    setForceFloorPlan(false);

    const existing = updatedMap[nextSheetId];
    const stale = isArchCacheStale(existing);
    if (existing && !stale && (existing.rooms.length > 0 || existing.openings.length > 0)) {
      setParams({ ...DEFAULT_PARAMS, ...existing.parameters });
      setRooms(existing.rooms);
      setOpenings(existing.openings);
      setRoleOverrides(existing.roleOverrides || {});
      setScanBox(existing.scanBox || null);
      setNotes(existing.notes || '');
      setLastScanNote(existing.lastScanNote || '');
      setSheetViewInfo(null);
      setWallSegments(existing.wallSegments || []);
      setExcludedVoids(existing.excludedVoids || []);
      setColumns(existing.columns || []);
      setSunkSlabs(existing.sunkSlabs || []);
      setProjections(existing.projections || []);
      setStaircases(existing.staircases || []);
      setTracedRuns(existing.tracedRuns || []);
      setFloorMultiplier(
        existing.floorMultiplier ??
          inferFloorMultiplierForSheet(existing.sheetName, allSheetNames, buildingStack)
      );
      showToast(`Loaded estimate for ${existing.sheetName}`);
    } else if (masterRawData) {
      const nextSheet = sheets.find((s) => s.id === nextSheetId);
      const nextRaw =
        !nextSheet || nextSheetId === 'all'
          ? masterRawData
          : cropRawDataToSheet(masterRawData, nextSheet);
      const targetScanBox = stale ? existing?.scanBox || null : null;
      const targetOverrides = stale ? existing?.roleOverrides || roleOverrides : roleOverrides;
      setScanBox(targetScanBox);
      setRoleOverrides(targetOverrides);
      setNotes(stale ? existing?.notes || '' : '');
      const res = inferArchitecturalFromCad(nextRaw, targetScanBox, targetOverrides, { forceFloorPlan: false });
      setSheetViewInfo({
        viewType: res.viewType,
        reason: res.viewReason,
        sectionDatums: res.sectionDatums,
        inferredFloorHeightM: res.inferredFloorHeightM,
        inferredPlinthHeightM: res.inferredPlinthHeightM,
      });
      setRooms(res.rooms);
      setOpenings(res.openings);
      setWallSegments(res.wallSegments || []);
      setExcludedVoids(res.excludedVoids || []);
      setColumns(res.columns || []);
      setSunkSlabs(res.sunkSlabs || []);
      setProjections(res.projections || []);
      setStaircases(res.staircases || []);
      setTracedRuns(existing?.tracedRuns || []);
      const nextSheetName = nextSheet?.name || 'sheet';
      const patched = applyStackHeightsToPatch(
        res.paramPatch,
        nextSheetName,
        res.viewType === 'floor_plan'
      );
      setFloorMultiplier(
        inferFloorMultiplierForSheet(nextSheetName, allSheetNames, buildingStack)
      );
      setParams((prev) => ({ ...DEFAULT_PARAMS, currency: prev.currency, ...patched }));
      setLastScanNote(res.summaryNote);
      showToast(`Scanned ${nextSheet?.name || 'sheet'}: ${res.summaryNote}`);
    }
  };

  // Combined multi-sheet report aggregation (weighted by floorMultiplier)
  const allSheetRecords = useMemo<SheetEstimateRecord[]>(() => {
    const mergedMap: Record<string, SheetEstimateRecord> = {
      ...bySheet,
      [activeSheetId]: currentSheetRecord,
    };
    return Object.values(mergedMap).filter(
      (rec) => rec && (rec.rooms?.length > 0 || rec.openings?.length > 0)
    );
  }, [bySheet, activeSheetId, currentSheetRecord]);

  const combinedReport = useMemo(
    () => computeBuildingStackRollup(allSheetRecords),
    [allSheetRecords]
  );

  const handleScanAllFloorSheets = useCallback(() => {
    const masterRaw = fullRawData || rawData;
    if (!masterRaw || sheets.length === 0) return;

    const nextBySheet: Record<string, SheetEstimateRecord> = {
      ...bySheet,
      [activeSheetId]: currentSheetRecord,
    };
    let scannedCount = 0;

    for (const sh of sheets) {
      if (!sh?.id || sh.id === 'all' || sh.id === activeSheetId) continue;
      const existing = nextBySheet[sh.id];
      const hasFreshData =
        existing &&
        !isArchCacheStale(existing) &&
        ((existing.rooms?.length || 0) > 0 || (existing.openings?.length || 0) > 0);
      if (hasFreshData) continue;

      const cropped = cropRawDataToSheet(masterRaw, sh);
      const res = inferArchitecturalFromCad(cropped, existing?.scanBox || null, existing?.roleOverrides || roleOverrides, {
        forceFloorPlan: false,
      });
      if (res.viewType !== 'floor_plan') continue;

      const sheetName = sh.name || 'sheet';
      const patched = applyStackHeightsToPatch(res.paramPatch, sheetName, true);
      const sheetParams: ArchitecturalParameters = {
        ...DEFAULT_PARAMS,
        currency: params.currency,
        ...(existing?.parameters || {}),
        ...patched,
      };
      const mult =
        existing?.floorMultiplier ??
        inferFloorMultiplierForSheet(sheetName, allSheetNames, buildingStack);
      const sheetSummary = calculateArchTakeoff(sheetParams, res.rooms, res.openings, {
        sunkSlabs: res.sunkSlabs,
        projections: res.projections,
        staircases: res.staircases,
        excludedVoids: res.excludedVoids,
      });

      nextBySheet[sh.id] = {
        sheetId: sh.id,
        sheetName,
        updatedAt: new Date().toISOString(),
        inferenceVersion: CURRENT_ARCH_INFERENCE_VERSION,
        parameters: sheetParams,
        rooms: res.rooms,
        openings: res.openings,
        roleOverrides: existing?.roleOverrides || roleOverrides,
        scanBox: existing?.scanBox || null,
        summary: sheetSummary,
        notes: existing?.notes,
        wallSegments: res.wallSegments || [],
        excludedVoids: res.excludedVoids || [],
        columns: res.columns || [],
        sunkSlabs: res.sunkSlabs || [],
        projections: res.projections || [],
        staircases: res.staircases || [],
        floorMultiplier: mult,
        lastScanNote: res.summaryNote,
      };
      scannedCount++;
    }

    setBySheet(nextBySheet);
    showToast(
      scannedCount > 0
        ? `Scanned ${scannedCount} floor sheet(s) for Combined Plan`
        : 'All floor-plan sheets are already populated'
    );
  }, [
    fullRawData,
    rawData,
    sheets,
    bySheet,
    activeSheetId,
    currentSheetRecord,
    roleOverrides,
    applyStackHeightsToPatch,
    params.currency,
    allSheetNames,
    buildingStack,
    showToast,
  ]);

  const updateParam = <K extends keyof ArchitecturalParameters>(
    key: K,
    val: ArchitecturalParameters[K]
  ) => {
    setParams((prev) => ({
      ...prev,
      [key]: val,
      ...(key === 'floorHeightM' || key === 'beamDepthM' ? { heightSourceNote: undefined } : {}),
    }));
  };

  useAutoApplyDefaultPreset('architectural', !hasSavedForInitialSheet, (rates) => {
    setParams((prev) => mergeRatePresetIntoParams(prev, rates, 'architectural'));
  });

  const handleRoleChange = (layerName: string, newRole: string) => {
    const next = { ...roleOverrides, [layerName]: newRole };
    setRoleOverrides(next);
    runCadInference(activeRaw, scanBox, next, false);
  };

  const handleSave = async () => {
    setIsSaving(true);
    try {
      const nextBySheet = { ...bySheet, [activeSheetId]: currentSheetRecord };
      setBySheet(nextBySheet);

      const newVersion: EstimateVersion = {
        id: `v_${Date.now()}`,
        versionNumber: versions.length + 1,
        timestamp: new Date().toISOString(),
        sheetId: activeSheetId,
        sheetName: activeSheetName,
        totalCost: summary.totalCost,
        notes: notes.trim() || undefined,
        snapshot: {
          active_sheet_id: activeSheetId,
          sheetName: activeSheetName,
          parameters: params,
          rooms,
          openings,
          roleOverrides,
          scanBox,
          notes,
          tracedRuns,
          inferenceVersion: CURRENT_ARCH_INFERENCE_VERSION,
          by_sheet: nextBySheet,
        },
      };
      const nextVersions = [...versions.slice(-19), newVersion];
      setVersions(nextVersions);

      await onSaveEstimate({
        architectural_estimate: {
          active_sheet_id: activeSheetId,
          sheetName: activeSheetName,
          inferenceVersion: CURRENT_ARCH_INFERENCE_VERSION,
          parameters: params,
          rooms,
          openings,
          roleOverrides,
          scanBox,
          notes,
          tracedRuns,
          summary,
          by_sheet: nextBySheet,
          versions: nextVersions,
          updatedAt: new Date().toISOString(),
        },
      });
      showToast(`Saved ${activeSheetName} (v${newVersion.versionNumber})`);
    } catch {
      showToast('Failed to save estimate');
    } finally {
      setIsSaving(false);
    }
  };

  const handleRestoreVersion = (ver: EstimateVersion) => {
    const snap = ver.snapshot;
    if (!snap) return;
    if (snap.active_sheet_id) setActiveSheetId(snap.active_sheet_id);
    if (snap.parameters) setParams({ ...DEFAULT_PARAMS, ...snap.parameters });
    if (snap.rooms) setRooms(snap.rooms);
    if (snap.openings) setOpenings(snap.openings);
    if (snap.roleOverrides) setRoleOverrides(snap.roleOverrides);
    setScanBox(snap.scanBox || null);
    setNotes(snap.notes || '');
    setTracedRuns(snap.tracedRuns || snap.by_sheet?.[snap.active_sheet_id || activeSheetId]?.tracedRuns || []);
    if (snap.by_sheet) setBySheet(snap.by_sheet);
    showToast(`Restored v${ver.versionNumber} (${ver.sheetName || 'sheet'})`);
  };

  const handleExportCsv = (combined = false) => {
    const rows: string[][] = [];
    if (combined) {
      rows.push(['Combined Multi-Sheet Architectural BOQ', plan?.title || plan?.name || 'Plan']);
      rows.push([
        'Sheets Included',
        combinedReport.sheetRows.map((r) => `${r.sheetName} (×${r.floorMultiplier})`).join(' + '),
      ]);
      rows.push([]);
      rows.push(['Sheet Name', 'Floors (×N)', 'Floor Ht (m)', 'Clear Ht (m)', 'Masonry (m3)', 'Flooring (m2)', 'Cost']);
      for (const row of combinedReport.sheetRows) {
        rows.push([
          row.sheetName,
          String(row.floorMultiplier),
          row.floorHeightM.toFixed(2),
          row.clearHeightM.toFixed(2),
          row.masonryM3.toFixed(2),
          row.flooringM2.toFixed(2),
          String(row.rolledUpCost),
        ]);
      }
      rows.push([]);
      rows.push(['Combined Door & Window Schedule', 'Type', 'Size', 'Count', 'Total Area (m2)', 'Amount']);
      for (const op of combinedReport.openings) {
        rows.push([
          op.mark,
          formatOpeningTypeLabel(op.type),
          op.sizeLabel,
          String(op.count),
          op.totalAreaM2.toFixed(2),
          String(op.amount),
        ]);
      }
      rows.push([]);
      rows.push(['Combined Material Order Quantities', 'Order Qty', 'Commercial Unit', 'Estimated Cost']);
      for (const ord of combinedReport.orders) {
        rows.push([
          ord.item,
          String(ord.orderQuantity),
          ord.commercialUnit,
          String(ord.estimatedCost),
        ]);
      }
      rows.push(['Grand Total Plan Cost', '', '', String(combinedReport.totalCost)]);
    } else {
      rows.push(['Sheet Name', activeSheetName]);
      if (notes.trim()) rows.push(['Estimator Notes', notes.trim()]);
      rows.push([]);
      rows.push(['Work Item', 'Quantity', 'Unit', 'Rate', 'Amount']);
      rows.push([
        `External masonry (${Math.round(params.extWallThicknessM * 1000)}mm ${params.blockType.toUpperCase()})`,
        summary.extMasonryVolumeM3.toFixed(2),
        'm3',
        String(params.masonryRatePerM3),
        String(Math.round(summary.extMasonryVolumeM3 * params.masonryRatePerM3)),
      ]);
      rows.push([
        `Internal masonry (${Math.round(params.intWallThicknessM * 1000)}mm ${params.blockType.toUpperCase()})`,
        summary.intMasonryVolumeM3.toFixed(2),
        'm3',
        String(params.masonryRatePerM3),
        String(Math.round(summary.intMasonryVolumeM3 * params.masonryRatePerM3)),
      ]);
      rows.push([
        `Internal & ceiling plaster (${params.internalPlasterThicknessMm}mm)`,
        summary.internalPlasterAreaM2.toFixed(2),
        'm2',
        String(params.plasterRatePerM2),
        String(Math.round(summary.internalPlasterAreaM2 * params.plasterRatePerM2)),
      ]);
      rows.push([
        `External plaster (${params.externalPlasterThicknessMm}mm)`,
        summary.externalPlasterAreaM2.toFixed(2),
        'm2',
        String(params.plasterRatePerM2),
        String(Math.round(summary.externalPlasterAreaM2 * params.plasterRatePerM2)),
      ]);
      rows.push([
        'Wall & ceiling paint',
        (summary.internalPlasterAreaM2 + summary.externalPlasterAreaM2).toFixed(2),
        'm2',
        String(params.paintRatePerM2),
        String(
          Math.round(
            (summary.internalPlasterAreaM2 + summary.externalPlasterAreaM2) * params.paintRatePerM2
          )
        ),
      ]);
      for (const fb of summary.flooringBreakdown) {
        rows.push([
          `Flooring — ${fb.label}`,
          fb.areaM2.toFixed(2),
          'm2',
          String(fb.ratePerM2),
          String(fb.amount),
        ]);
      }
      if (summary.totalSkirtingLengthM > 0) {
        rows.push([
          'Floor skirting (100mm matching)',
          summary.totalSkirtingLengthM.toFixed(2),
          'm',
          String(params.skirtingRatePerM ?? 180),
          String(summary.skirtingCost),
        ]);
      }
      if (summary.railingLengthM > 0) {
        rows.push([
          'Glass / SS balustrade railing',
          summary.railingLengthM.toFixed(2),
          'm',
          String(params.railingRatePerM ?? 3200),
          String(summary.railingCost),
        ]);
      }
      for (const anc of summary.ancillarySchedules) {
        if (!anc.included) continue;
        rows.push([anc.label, anc.qtyLabel, '-', '-', String(anc.amount)]);
      }
      rows.push([]);
      rows.push(['Door & Window Schedule', 'Type', 'Size', 'Count', 'Total Area (m2)', 'Unit Rate', 'Amount']);
      for (const op of summary.openingSchedule) {
        rows.push([
          op.mark,
          formatOpeningTypeLabel(op.type),
          op.sizeLabel,
          String(op.count),
          op.totalAreaM2.toFixed(2),
          String(op.unitRate),
          String(op.amount),
        ]);
      }
      rows.push([]);
      rows.push(['Material Order Quantities', 'Net Qty', 'Order Qty', 'Commercial Packaging', 'Est. Cost']);
      for (const ord of summary.orderQuantities) {
        rows.push([
          ord.item,
          `${ord.netQuantity} ${ord.netUnit}`,
          String(ord.orderQuantity),
          ord.commercialUnit,
          String(ord.estimatedCost),
        ]);
      }
      rows.push(['Total Sheet Cost', '', '', '', String(summary.totalCost)]);
    }

    const csv = rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(plan?.title || plan?.name || 'architectural').replace(/\s+/g, '_')}_${combined ? 'Combined_Plan' : activeSheetName.replace(/\s+/g, '_')
      }_BOQ.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportReport = async (format: 'xlsx' | 'pdf') => {
    let canvasPng: string | null = null;
    if (format === 'pdf') {
      canvasPng = canvasRef.current?.captureCanvasPng() ?? null;
      if (!canvasPng) {
        showToast('Switch to Drawing or Split view first to capture the CAD snapshot for PDF export');
        return;
      }
    }

    const lineItems: ReportLineItem[] = [
      {
        category: 'Masonry',
        item: `External masonry (${Math.round(params.extWallThicknessM * 1000)}mm ${params.blockType.toUpperCase()})`,
        qty: summary.extMasonryVolumeM3,
        unit: 'm³',
        rate: params.masonryRatePerM3,
      },
      {
        category: 'Masonry',
        item: `Internal masonry (${Math.round(params.intWallThicknessM * 1000)}mm ${params.blockType.toUpperCase()})`,
        qty: summary.intMasonryVolumeM3,
        unit: 'm³',
        rate: params.masonryRatePerM3,
      },
      ...(summary.parapetMasonryVolumeM3 > 0
        ? [
            {
              category: 'Masonry',
              item: 'Parapet masonry',
              qty: summary.parapetMasonryVolumeM3,
              unit: 'm³',
              rate: params.parapetMasonryRatePerM3 ?? params.masonryRatePerM3,
            },
          ]
        : []),
      {
        category: 'Plaster & Paint',
        item: `Internal & ceiling plaster (${params.internalPlasterThicknessMm}mm)`,
        qty: summary.internalPlasterAreaM2,
        unit: 'm²',
        rate: params.plasterRatePerM2,
      },
      {
        category: 'Plaster & Paint',
        item: `External plaster (${params.externalPlasterThicknessMm}mm)`,
        qty: summary.externalPlasterAreaM2,
        unit: 'm²',
        rate: params.plasterRatePerM2,
      },
      {
        category: 'Plaster & Paint',
        item: 'Wall & ceiling paint',
        qty: summary.internalPlasterAreaM2 + summary.externalPlasterAreaM2,
        unit: 'm²',
        rate: params.paintRatePerM2,
      },
      ...summary.flooringBreakdown.map((fb) => ({
        category: 'Flooring',
        item: fb.label,
        qty: fb.areaM2,
        unit: 'm²',
        rate: fb.ratePerM2,
      })),
      ...(summary.totalSkirtingLengthM > 0
        ? [
            {
              category: 'Flooring',
              item: 'Floor skirting (100mm matching)',
              qty: summary.totalSkirtingLengthM,
              unit: 'm',
              rate: params.skirtingRatePerM ?? 180,
            },
          ]
        : []),
      ...(summary.railingLengthM > 0
        ? [
            {
              category: 'Railings',
              item: 'Glass / SS balustrade railing',
              qty: summary.railingLengthM,
              unit: 'm',
              rate: params.railingRatePerM ?? 3200,
            },
          ]
        : []),
      ...summary.openingSchedule.map((op) => ({
        category: 'Openings',
        item: `${op.mark} (${formatOpeningTypeLabel(op.type)} · ${op.sizeLabel})`,
        qty: op.count,
        unit: 'nos',
        rate: op.unitRate,
      })),
      ...summary.ancillarySchedules
        .filter((a) => a.included && a.amount > 0)
        .map((a) => ({
          category: 'Ancillary',
          item: `${a.label} (${a.qtyLabel})`,
          qty: 1,
          unit: 'LS',
          rate: a.amount,
        })),
    ];

    const legendItems = [
      overlayVisibility.rooms ? { label: 'Rooms', color: '#10b981' } : null,
      overlayVisibility.walls ? { label: 'Walls', color: '#f59e0b' } : null,
      overlayVisibility.parapetRailings ? { label: 'Parapet & Rail', color: '#38bdf8' } : null,
      overlayVisibility.openings ? { label: 'Openings', color: '#60a5fa' } : null,
      overlayVisibility.columns ? { label: 'Columns', color: '#f43f5e' } : null,
      overlayVisibility.voids ? { label: 'Cutouts / Voids', color: '#fb7185' } : null,
      tracedRuns.length > 0 ? { label: 'Traced Linear Runs', color: '#f97316' } : null,
      openings.some((o) => (o.instances?.length || 0) > 0)
        ? { label: 'Opening Count Pins', color: '#fbbf24' }
        : null,
    ].filter(Boolean) as { label: string; color: string }[];

    const payload: ReportExportPayload = {
      plan_name: plan?.title || plan?.name || 'Architectural Plan',
      project_name: plan?.project_name || '',
      sheet_name: activeSheetName,
      discipline: 'Architectural',
      currency: params.currency,
      notes: notes.trim(),
      summary_metrics: [
        { label: 'Flooring Area', value: `${summary.totalFlooringAreaM2.toFixed(1)} m²` },
        { label: 'Masonry Volume', value: `${summary.totalMasonryVolumeM3.toFixed(1)} m³` },
        { label: 'Rooms Included', value: String(rooms.filter((r) => r.included !== false).length) },
        {
          label: 'Openings',
          value: `${summary.doorsCount} Doors / ${summary.windowsCount} Windows`,
        },
      ],
      line_items: lineItems,
      schedules: [
        {
          title: 'Door & Window Schedule',
          headers: ['Mark', 'Type', 'Size', 'Count', 'Total Area (m²)', 'Unit Rate', 'Amount'],
          rows: summary.openingSchedule.map((op) => [
            op.mark,
            formatOpeningTypeLabel(op.type),
            op.sizeLabel,
            op.count,
            Number(op.totalAreaM2.toFixed(2)),
            op.unitRate,
            op.amount,
          ]),
        },
      ],
      material_orders: [
        {
          title: 'Material Order Quantities',
          headers: ['Material', 'Net Qty', 'Order Qty', 'Packaging Unit', 'Est. Cost'],
          rows: summary.orderQuantities.map((ord) => [
            ord.item,
            `${ord.netQuantity} ${ord.netUnit}`,
            ord.orderQuantity,
            ord.commercialUnit,
            ord.estimatedCost,
          ]),
        },
      ],
      per_sheet_tabs:
        combinedReport.sheetRows.length > 1
          ? combinedReport.sheetRows.map((sr) => ({
              sheet_name: sr.sheetName,
              line_items: [
                {
                  category: 'Masonry',
                  item: `Masonry (×${sr.floorMultiplier} floors)`,
                  qty: sr.masonryM3,
                  unit: 'm³',
                  rate: params.masonryRatePerM3,
                },
                {
                  category: 'Flooring',
                  item: `Flooring (×${sr.floorMultiplier} floors)`,
                  qty: sr.flooringM2,
                  unit: 'm²',
                  rate: params.vitrifiedRatePerM2 ?? params.flooringRatePerM2,
                },
              ],
            }))
          : [],
      legend_items: legendItems,
      canvas_png_base64: canvasPng,
    };

    setIsExporting(true);
    try {
      await exportTakeoffReport(
        format,
        payload,
        `${plan?.title || plan?.name || 'architectural'}_${activeSheetName}_BOQ`
      );
      showToast(`Exported ${format.toUpperCase()} report`);
    } catch (err: any) {
      showToast(err?.message || `Failed to export ${format.toUpperCase()}`);
    } finally {
      setIsExporting(false);
    }
  };

  // Visual 9-component overlay on CAD canvas + hover/click highlight emphasis
  const renderRoomOverlay = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      worldToScreen: (wx: number, wy: number) => [number, number],
      zoom = 1
    ) => {
      const alphaFor = (k: OverlayKey) =>
        hoveredOverlayKey && hoveredOverlayKey !== k ? 0.22 : 1;
      const emphWidth = (k: OverlayKey, base: number) =>
        hoveredOverlayKey === k ? base + 1.2 : base;

      if ((overlayVisibility.walls || overlayVisibility.parapetRailings) && wallSegments.length > 0) {
        const scaleToM = Number(activeRaw?.scale_to_m) || 1.0;
        const pxPerM = zoom / Math.max(scaleToM, 1e-5);
        ctx.save();
        ctx.lineCap = 'butt';
        for (const seg of wallSegments) {
          const groupKey: OverlayKey =
            seg.kind === 'railing' || seg.kind === 'parapet' ? 'parapetRailings' : 'walls';
          if (!overlayVisibility[groupKey]) continue;
          ctx.globalAlpha = alphaFor(groupKey);
          const [sx1, sy1] = worldToScreen(seg.x1, seg.y1);
          const [sx2, sy2] = worldToScreen(seg.x2, seg.y2);
          ctx.beginPath();
          ctx.moveTo(sx1, sy1);
          ctx.lineTo(sx2, sy2);
          if (seg.kind === 'railing') {
            ctx.strokeStyle = 'rgba(52, 211, 153, 0.95)';
            ctx.setLineDash([6, 4]);
            ctx.lineWidth = emphWidth('parapetRailings', 2.4);
          } else if (seg.kind === 'parapet') {
            ctx.strokeStyle = 'rgba(56, 189, 248, 0.9)';
            ctx.setLineDash([]);
            ctx.lineWidth = emphWidth(
              'parapetRailings',
              Math.max(2.2, Math.min(8, (seg.thicknessMm / 1000) * pxPerM))
            );
          } else if (seg.kind === 'ext_wall') {
            ctx.strokeStyle = 'rgba(249, 115, 22, 0.9)';
            ctx.setLineDash([]);
            ctx.lineWidth = emphWidth(
              'walls',
              Math.max(2.5, Math.min(11, (seg.thicknessMm / 1000) * pxPerM))
            );
          } else {
            ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
            ctx.setLineDash([]);
            ctx.lineWidth = emphWidth(
              'walls',
              Math.max(2, Math.min(9, (seg.thicknessMm / 1000) * pxPerM))
            );
          }
          ctx.stroke();
        }
        ctx.restore();
      }

      if (overlayVisibility.sunkSlabs && sunkSlabs.length > 0) {
        ctx.save();
        ctx.globalAlpha = alphaFor('sunkSlabs');
        for (const s of sunkSlabs) {
          if (!s.pts || s.pts.length < 3) continue;
          ctx.beginPath();
          s.pts.forEach(([wx, wy], idx) => {
            const [sx, sy] = worldToScreen(wx, wy);
            if (idx === 0) ctx.moveTo(sx, sy);
            else ctx.lineTo(sx, sy);
          });
          ctx.closePath();
          ctx.fillStyle =
            s.kind === 'balcony' ? 'rgba(56, 189, 248, 0.14)' : 'rgba(99, 102, 241, 0.18)';
          ctx.fill();
          ctx.strokeStyle =
            s.kind === 'balcony' ? 'rgba(56, 189, 248, 0.72)' : 'rgba(129, 140, 248, 0.78)';
          ctx.setLineDash([4, 3]);
          ctx.lineWidth = emphWidth('sunkSlabs', 1.1);
          ctx.stroke();
        }
        ctx.restore();
      }

      if (overlayVisibility.columns && columns.length > 0) {
        ctx.save();
        ctx.globalAlpha = alphaFor('columns');
        for (const col of columns) {
          if (!col.pts || col.pts.length < 3) continue;
          ctx.beginPath();
          col.pts.forEach(([wx, wy], idx) => {
            const [sx, sy] = worldToScreen(wx, wy);
            if (idx === 0) ctx.moveTo(sx, sy);
            else ctx.lineTo(sx, sy);
          });
          ctx.closePath();
          ctx.fillStyle = hoveredOverlayKey === 'columns' ? 'rgba(239, 68, 68, 0.48)' : 'rgba(239, 68, 68, 0.36)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(248, 113, 113, 0.92)';
          ctx.lineWidth = emphWidth('columns', 1.2);
          ctx.stroke();
        }
        ctx.restore();
      }

      if (overlayVisibility.projections && projections.length > 0) {
        ctx.save();
        ctx.globalAlpha = alphaFor('projections');
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.85)';
        ctx.setLineDash([5, 3]);
        ctx.lineWidth = emphWidth('projections', 2.2);
        for (const pr of projections) {
          const [sx1, sy1] = worldToScreen(pr.x1, pr.y1);
          const [sx2, sy2] = worldToScreen(pr.x2, pr.y2);
          ctx.beginPath();
          ctx.moveTo(sx1, sy1);
          ctx.lineTo(sx2, sy2);
          ctx.stroke();
        }
        ctx.restore();
      }

      if (overlayVisibility.stairs && staircases.length > 0) {
        ctx.save();
        ctx.globalAlpha = alphaFor('stairs');
        ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
        for (const st of staircases) {
          ctx.strokeStyle = 'rgba(192, 132, 252, 0.75)';
          ctx.lineWidth = emphWidth('stairs', 1.1);
          ctx.setLineDash([]);
          for (const tl of st.treadLines) {
            const [sx1, sy1] = worldToScreen(tl.x1, tl.y1);
            const [sx2, sy2] = worldToScreen(tl.x2, tl.y2);
            ctx.beginPath();
            ctx.moveTo(sx1, sy1);
            ctx.lineTo(sx2, sy2);
            ctx.stroke();
          }
          const [bx1, by1] = worldToScreen(st.bbox.min_x, st.bbox.max_y);
          const [bx2, by2] = worldToScreen(st.bbox.max_x, st.bbox.min_y);
          const rx = Math.min(bx1, bx2);
          const ry = Math.min(by1, by2);
          const rw = Math.abs(bx2 - bx1);
          const rh = Math.abs(by2 - by1);
          if (rw >= 20 && rh >= 14) {
            ctx.strokeStyle = 'rgba(167, 139, 250, 0.85)';
            ctx.setLineDash([4, 3]);
            ctx.lineWidth = emphWidth('stairs', 1.2);
            ctx.strokeRect(rx, ry, rw, rh);
            const tag = `STAIR · ${st.riserCount}R`;
            const tw = ctx.measureText(tag).width + 8;
            ctx.fillStyle = 'rgba(9, 9, 11, 0.85)';
            ctx.fillRect(rx, ry - 14, tw, 13);
            ctx.fillStyle = 'rgba(196, 181, 253, 0.95)';
            ctx.fillText(tag, rx + 4, ry - 4);
          }
        }
        ctx.restore();
      }

      if (overlayVisibility.rooms || selectedRoomId || hoveredRoomId) {
        for (const rm of rooms) {
          const isSel = selectedRoomId === rm.id || hoveredRoomId === rm.id;
          if (!overlayVisibility.rooms && !isSel) continue;
          const isInc = rm.included !== false;

          if (rm.boundaryPolygon && rm.boundaryPolygon.length >= 3) {
            ctx.save();
            ctx.globalAlpha = isSel ? 1 : alphaFor('rooms');
            ctx.beginPath();
            rm.boundaryPolygon.forEach(([wx, wy], idx) => {
              const [sx, sy] = worldToScreen(wx, wy);
              if (idx === 0) ctx.moveTo(sx, sy);
              else ctx.lineTo(sx, sy);
            });
            ctx.closePath();

            if (rm.holes && rm.holes.length > 0) {
              for (const hole of rm.holes) {
                if (hole.length < 3) continue;
                hole.forEach(([hx, hy], idx) => {
                  const [sx, sy] = worldToScreen(hx, hy);
                  if (idx === 0) ctx.moveTo(sx, sy);
                  else ctx.lineTo(sx, sy);
                });
                ctx.closePath();
              }
            }

            if (!isInc) {
              ctx.strokeStyle = 'rgba(113, 113, 122, 0.45)';
              ctx.setLineDash([4, 4]);
              ctx.lineWidth = 1;
              ctx.stroke();
            } else if (isSel) {
              ctx.fillStyle = 'rgba(245, 158, 11, 0.22)';
              ctx.fill('evenodd');
              ctx.strokeStyle = '#fbbf24';
              ctx.lineWidth = 2;
              ctx.stroke();
            } else if (rm.isParapetEnclosed) {
              ctx.fillStyle = 'rgba(14, 165, 233, 0.12)';
              ctx.fill('evenodd');
              ctx.strokeStyle = 'rgba(56, 189, 248, 0.75)';
              ctx.lineWidth = emphWidth('rooms', 1.4);
              ctx.stroke();
            } else if (rm.isVerified) {
              ctx.fillStyle = 'rgba(16, 185, 129, 0.10)';
              ctx.fill('evenodd');
              ctx.strokeStyle = 'rgba(52, 211, 153, 0.70)';
              ctx.lineWidth = emphWidth('rooms', 1.3);
              ctx.stroke();
            } else {
              ctx.fillStyle = 'rgba(245, 158, 11, 0.08)';
              ctx.fill('evenodd');
              ctx.strokeStyle = 'rgba(251, 191, 36, 0.60)';
              ctx.setLineDash([5, 3]);
              ctx.lineWidth = emphWidth('rooms', 1.2);
              ctx.stroke();
            }

            if (rm.holes && rm.holes.length > 0) {
              ctx.beginPath();
              for (const hole of rm.holes) {
                if (hole.length < 3) continue;
                hole.forEach(([hx, hy], idx) => {
                  const [sx, sy] = worldToScreen(hx, hy);
                  if (idx === 0) ctx.moveTo(sx, sy);
                  else ctx.lineTo(sx, sy);
                });
                ctx.closePath();
              }
              ctx.strokeStyle = isSel ? '#fb7185' : 'rgba(244, 63, 94, 0.75)';
              ctx.setLineDash([4, 3]);
              ctx.lineWidth = isSel ? 1.5 : 1.1;
              ctx.stroke();
            }
            ctx.restore();
            continue;
          }

          if (!rm.bbox) continue;
          const [x1, y1] = worldToScreen(rm.bbox.min_x, rm.bbox.min_y);
          const [x2, y2] = worldToScreen(rm.bbox.max_x, rm.bbox.max_y);
          const rx = Math.min(x1, x2);
          const ry = Math.min(y1, y2);
          const rw = Math.abs(x2 - x1);
          const rh = Math.abs(y2 - y1);
          if (rw < 14 || rh < 10) continue;

          ctx.save();
          ctx.globalAlpha = isSel ? 1 : alphaFor('rooms');
          if (!isInc) {
            ctx.strokeStyle = 'rgba(113, 113, 122, 0.5)';
            ctx.setLineDash([4, 4]);
            ctx.lineWidth = 1;
            ctx.strokeRect(rx, ry, rw, rh);
          } else if (isSel) {
            ctx.fillStyle = 'rgba(245, 158, 11, 0.18)';
            ctx.fillRect(rx, ry, rw, rh);
            ctx.strokeStyle = '#fbbf24';
            ctx.lineWidth = 2;
            ctx.strokeRect(rx, ry, rw, rh);
          } else if (rm.isVerified) {
            ctx.fillStyle = 'rgba(16, 185, 129, 0.08)';
            ctx.fillRect(rx, ry, rw, rh);
            ctx.strokeStyle = 'rgba(52, 211, 153, 0.65)';
            ctx.lineWidth = emphWidth('rooms', 1.2);
            ctx.strokeRect(rx, ry, rw, rh);
          } else {
            ctx.fillStyle = 'rgba(245, 158, 11, 0.07)';
            ctx.fillRect(rx, ry, rw, rh);
            ctx.strokeStyle = 'rgba(251, 191, 36, 0.55)';
            ctx.setLineDash([5, 3]);
            ctx.lineWidth = emphWidth('rooms', 1.2);
            ctx.strokeRect(rx, ry, rw, rh);
          }
          ctx.restore();
        }
      }

      if (overlayVisibility.voids && excludedVoids.length > 0) {
        ctx.save();
        ctx.globalAlpha = alphaFor('voids');
        ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
        for (const v of excludedVoids) {
          if (!v.boundaryPolygon || v.boundaryPolygon.length < 3) continue;
          ctx.beginPath();
          v.boundaryPolygon.forEach(([wx, wy], idx) => {
            const [sx, sy] = worldToScreen(wx, wy);
            if (idx === 0) ctx.moveTo(sx, sy);
            else ctx.lineTo(sx, sy);
          });
          ctx.closePath();
          ctx.fillStyle = 'rgba(15, 23, 42, 0.26)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(244, 63, 94, 0.55)';
          ctx.setLineDash([4, 4]);
          ctx.lineWidth = emphWidth('voids', 1.1);
          ctx.stroke();

          const [x1, y1] = worldToScreen(v.bbox.min_x, v.bbox.max_y);
          const [x2, y2] = worldToScreen(v.bbox.max_x, v.bbox.min_y);
          const vw = Math.abs(x2 - x1);
          const vh = Math.abs(y2 - y1);
          if (vw >= 26 && vh >= 18) {
            ctx.strokeStyle = 'rgba(244, 63, 94, 0.28)';
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.moveTo(x1, y2);
            ctx.lineTo(x2, y1);
            ctx.stroke();

            const tag = `VOID · ${v.label}`;
            const tw = ctx.measureText(tag).width + 8;
            const cx = (x1 + x2) * 0.5;
            const cy = (y1 + y2) * 0.5;
            ctx.fillStyle = 'rgba(9, 9, 11, 0.84)';
            ctx.fillRect(cx - tw * 0.5, cy - 7, tw, 13);
            ctx.fillStyle = 'rgba(251, 113, 133, 0.9)';
            ctx.fillText(tag, cx - tw * 0.5 + 4, cy + 3);
          }
        }
        ctx.restore();
      }

      // Draw quiet horizontal datum lines on vertical section views (no floor-tile fill)
      if (
        sheetViewInfo?.viewType === 'vertical_section' &&
        !forceFloorPlan &&
        sheetViewInfo.sectionDatums.length > 0 &&
        activeRaw?.bbox_raw
      ) {
        const b = activeRaw.bbox_raw;
        const xStart = Math.min(b.min_x, b.max_x);
        const xEnd = Math.max(b.min_x, b.max_x);
        ctx.save();
        ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
        for (const d of sheetViewInfo.sectionDatums) {
          const [sx1, sy] = worldToScreen(xStart, d.y);
          const [sx2] = worldToScreen(xEnd, d.y);
          ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
          ctx.setLineDash([6, 4]);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(sx1, sy);
          ctx.lineTo(sx2, sy);
          ctx.stroke();

          const tag = `${d.elevationM >= 0 ? '+' : ''}${d.elevationM.toFixed(2)} m`;
          const tw = ctx.measureText(tag).width + 10;
          const lx = Math.max(sx1 + 6, sx2 - tw - 8);
          ctx.fillStyle = 'rgba(9, 9, 11, 0.85)';
          ctx.fillRect(lx, sy - 16, tw, 15);
          ctx.fillStyle = 'rgba(125, 211, 252, 0.92)';
          ctx.fillText(tag, lx + 5, sy - 4);
        }
        ctx.restore();
      }

      // Draw quiet outlines + active geometric frame highlights for openings
      const activeOpeningMark =
        hoveredOpeningMark ||
        (openings.some((o) => o.mark === highlightedMark) ? highlightedMark : null);
      const showAllOpeningOutlines = overlayVisibility.openings;
      if (showAllOpeningOutlines || activeOpeningMark) {
        ctx.save();
        ctx.globalAlpha = activeOpeningMark ? 1 : alphaFor('openings');
        ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
        for (const op of openings) {
          if (op.included === false || !op.instances?.length) continue;
          const isTarget = activeOpeningMark === op.mark;
          if (!isTarget && !showAllOpeningOutlines) continue;

          const strokeCol =
            op.type === 'door'
              ? '#fbbf24'
              : op.type === 'sliding_door'
              ? '#34d399'
              : op.type === 'opening'
              ? '#c084fc'
              : '#38bdf8';
          const fillCol =
            op.type === 'door'
              ? 'rgba(251, 191, 36, 0.26)'
              : op.type === 'sliding_door'
              ? 'rgba(52, 211, 153, 0.26)'
              : op.type === 'opening'
              ? 'rgba(192, 132, 252, 0.22)'
              : 'rgba(56, 189, 248, 0.28)';

          for (const inst of op.instances) {
            const [sx1, sy1] = worldToScreen(inst.bbox.min_x, inst.bbox.max_y);
            const [sx2, sy2] = worldToScreen(inst.bbox.max_x, inst.bbox.min_y);
            let rx = Math.min(sx1, sx2);
            let ry = Math.min(sy1, sy2);
            let rw = Math.abs(sx2 - sx1);
            let rh = Math.abs(sy2 - sy1);
            if (isTarget) {
              if (rw < 7) {
                rx -= (7 - rw) * 0.5;
                rw = 7;
              }
              if (rh < 7) {
                ry -= (7 - rh) * 0.5;
                rh = 7;
              }
              ctx.fillStyle = fillCol;
              ctx.fillRect(rx, ry, rw, rh);
              ctx.strokeStyle = strokeCol;
              ctx.lineWidth = 2;
              ctx.setLineDash(op.type === 'opening' ? [4, 3] : []);
              ctx.strokeRect(rx, ry, rw, rh);

              if (Math.max(rw, rh) >= 18) {
                const pill = `${op.mark} · ${inst.widthM.toFixed(2)}m`;
                const pw = ctx.measureText(pill).width + 8;
                ctx.fillStyle = 'rgba(9, 9, 11, 0.88)';
                ctx.fillRect(rx, ry - 15, pw, 14);
                ctx.fillStyle = strokeCol;
                ctx.fillText(pill, rx + 4, ry - 4);
              }
            } else {
              ctx.strokeStyle =
                hoveredOverlayKey === 'openings'
                  ? strokeCol
                  : 'rgba(148, 163, 184, 0.42)';
              ctx.lineWidth = emphWidth('openings', 1);
              ctx.setLineDash([]);
              ctx.strokeRect(rx, ry, Math.max(rw, 2), Math.max(rh, 2));
            }
          }
        }
        ctx.restore();
      }

      if (tracedRuns.length > 0) {
        drawTracedLinearRuns(ctx, worldToScreen, zoom, tracedRuns);
      }

      if (pickTarget?.kind === 'countOpening' || overlayVisibility.openings) {
        for (const op of openings) {
          if (op.included === false || !op.instances?.length) continue;
          const isCountActive = pickTarget?.kind === 'countOpening' && pickTarget.openingId === op.id;
          const isMarkActive =
            highlightedMark === op.mark || hoveredOpeningMark === op.mark;
          if (isCountActive || isMarkActive) {
            drawCountPins(
              ctx,
              worldToScreen,
              op.instances.map((i) => i.center),
              openingPinColor(op.type),
              isCountActive
            );
          }
        }
      }
    },
    [
      rooms,
      excludedVoids,
      selectedRoomId,
      hoveredRoomId,
      hoveredOverlayKey,
      overlayVisibility,
      sheetViewInfo,
      forceFloorPlan,
      activeRaw,
      wallSegments,
      columns,
      sunkSlabs,
      projections,
      staircases,
      tracedRuns,
      openings,
      highlightedMark,
      hoveredOpeningMark,
      pickTarget,
    ]
  );

  // Clicking on the CAD canvas selects or unselects a room, or traces wall boundary
  const handleCanvasClickWorld = useCallback(
    (wx: number, wy: number) => {
      if (pickTarget?.kind === 'traceWallBoundary') {
        const scaleToM = Number(activeRaw?.scale_to_m) || 1.0;
        const res = traceWallBoundaryEnclosure(wx, wy, activeRaw, scaleToM, scanBox, roleOverrides);
        if (res) {
          const newRm: RoomDefinition = {
            id: `rm_wall_${Date.now()}`,
            name: res.isParapetEnclosed ? `Balcony ${rooms.length + 1}` : `Room ${rooms.length + 1}`,
            widthM: res.widthM,
            lengthM: res.lengthM,
            areaM2: res.areaM2,
            perimeterM: res.perimeterM,
            floorFinish: res.isParapetEnclosed ? 'concrete' : 'vitrified_tile',
            included: true,
            derivationMethod: 'wall_enclosure',
            dimensionText: res.isParapetEnclosed
              ? `Parapet Balcony (${res.areaM2} m² · ${res.parapetLengthM}m parapet)`
              : `Wall Enclosure (${res.widthM.toFixed(2)}m × ${res.lengthM.toFixed(2)}m)`,
            isVerified: true,
            bbox: res.bbox,
            boundaryPolygon: res.boundaryPolygon,
            parapetLengthM: res.parapetLengthM,
            isParapetEnclosed: res.isParapetEnclosed,
          };
          setRooms((prev) => [...prev, newRm]);
          setSelectedRoomId(newRm.id);
          showToast(
            `Traced wall boundary: ${res.areaM2} m² (${res.isParapetEnclosed ? 'Balcony' : 'Enclosure'})`
          );
        } else {
          showToast('No closed wall boundary found around click point. Check wall layers or crop box.');
        }
        setPickTarget(null);
        return true;
      }

      const hit = rooms.find((r) => {
        if (r.boundaryPolygon && r.boundaryPolygon.length >= 3) {
          if (!pointInPoly(wx, wy, r.boundaryPolygon)) return false;
          if (r.holes?.some((h) => pointInPoly(wx, wy, h))) return false;
          return true;
        }
        return (
          r.bbox &&
          wx >= r.bbox.min_x &&
          wx <= r.bbox.max_x &&
          wy >= r.bbox.min_y &&
          wy <= r.bbox.max_y
        );
      });
      if (hit) {
        setSelectedRoomId((prev) => (prev === hit.id ? null : hit.id));
        setHighlightedMark((prev) => (prev === hit.name ? null : hit.name));
        return true;
      }
      if (selectedRoomId || highlightedMark) {
        setSelectedRoomId(null);
        setHighlightedMark(null);
      }
      return false;
    },
    [rooms, selectedRoomId, highlightedMark, pickTarget, activeRaw, scanBox, roleOverrides, showToast]
  );

  const activeRoomsCount = rooms.filter((r) => r.included !== false).length;
  const unverifiedRoomsCount = rooms.filter((r) => r.included !== false && !r.isVerified).length;

  const auditChecks = useMemo(() => {
    const openingRatio =
      summary.grossWallAreaM2 > 0
        ? (summary.totalOpeningsAreaM2 / summary.grossWallAreaM2) * 100
        : 0;
    return [
      {
        ok: unverifiedRoomsCount === 0 && activeRoomsCount > 0,
        title: 'Room geometry verification check',
        detail:
          unverifiedRoomsCount === 0
            ? `All ${activeRoomsCount} included room(s) have verified CAD geometry (${summary.totalFlooringAreaM2.toFixed(1)} m²)`
            : `${unverifiedRoomsCount} room(s) lacked explicit CAD dimension tags — click "Verify on CAD" in Step 2 to confirm`,
      },
      {
        ok: openingRatio <= 45,
        title: 'IS 1200 Part 3 opening deduction check',
        detail: `${summary.doorsCount} doors, ${summary.windowsCount} windows, ${summary.ventilatorsCount} ventilators deduct ${summary.totalOpeningsAreaM2.toFixed(
          1
        )} m² (${openingRatio.toFixed(1)}% of gross wall area)`,
      },
      {
        ok: activeSheetId !== 'all' || sheets.length <= 1,
        title: 'Sheet-scoped wall measurement check',
        detail:
          activeSheetId !== 'all' || sheets.length <= 1
            ? `Scoped to "${activeSheetName}" (Ext ${params.extWallLengthM}m · Int ${params.intWallLengthM}m)`
            : 'Currently viewing All Sheets Combined — select an individual floor sheet in the dropdown to avoid summing multiple floors',
      },
    ];
  }, [
    unverifiedRoomsCount,
    activeRoomsCount,
    summary,
    activeSheetId,
    sheets.length,
    activeSheetName,
    params.extWallLengthM,
    params.intWallLengthM,
  ]);

  return (
    <EstimatorWorkstationShell
      onBack={onBack}
      title={plan?.title || plan?.name || 'Architectural takeoff'}
      subtitle={activeSheetName}
      subtitleAccent
      headerCenter={
        <div className="hidden xl:flex items-center gap-5 text-xs tabular-nums">
          <div>
            <span className="text-zinc-500 mr-1.5">Flooring</span>
            <span className="text-zinc-100 font-medium">{summary.totalFlooringAreaM2.toFixed(1)} m²</span>
          </div>
          <div>
            <span className="text-zinc-500 mr-1.5">Masonry</span>
            <span className="text-zinc-100 font-medium">{summary.totalMasonryVolumeM3.toFixed(1)} m³</span>
          </div>
          <div>
            <span className="text-zinc-500 mr-1.5">Doors / Win</span>
            <span className="text-zinc-100 font-medium">
              {summary.doorsCount}D · {summary.windowsCount}W
            </span>
          </div>
          <div>
            <span className="text-zinc-500 mr-1.5">Sheet total</span>
            <span className="text-amber-400 font-medium">
              {params.currency}
              {summary.totalCost.toLocaleString()}
            </span>
          </div>
        </div>
      }
      versions={versions}
      currency={params.currency}
      onRestoreVersion={handleRestoreVersion}
      onExportCsv={() => handleExportCsv(takeoffSubTab === 'combined')}
      onExportXlsx={() => handleExportReport('xlsx')}
      onExportPdf={() => handleExportReport('pdf')}
      isExporting={isExporting}
      onSave={handleSave}
      isSaving={isSaving}
      steps={[
        { id: 'scope', num: '1', label: 'Sheet & layers' },
        { id: 'elements', num: '2', label: 'Rooms & openings' },
        { id: 'specs', num: '3', label: 'Specs & rates' },
        { id: 'takeoff', num: '4', label: 'BOQ & reports' },
      ]}
      activeStep={step}
      onStepChange={setStep}
      isCanvasToolActive={isSelectingBox || Boolean(pickTarget)}
      canvas={
        <CadEstimatorCanvas
          ref={canvasRef}
          rawData={activeRaw}
          fullRawData={masterRawData}
          sheets={sheets}
          activeSheetId={activeSheetId}
          onSelectSheetId={handleSelectSheet}
          siblingPlans={siblingPlans}
          onLoadSiblingPlanRaw={onLoadSiblingPlanRaw}
          onCalibrateScale={onCalibrateScale}
          shareToken={plan?.share_token}
          highlightedLayers={highlightedLayers}
          highlightedMark={highlightedMark}
          layoutBox={scanBox}
          boxSelectLabel={
            isSelectingBox ? 'Drag box around floor plan area to scope walls & rooms' : null
          }
          onBoxSelected={(bbox) => {
            setScanBox(bbox);
            setIsSelectingBox(false);
            runCadInference(activeRaw, bbox, roleOverrides, false);
          }}
          twoPointPickLabel={
            pickTarget && pickTarget.kind === 'roomPerim' ? pickTarget.label : null
          }
          polygonPickLabel={
            pickTarget &&
            (pickTarget.kind === 'verifyRoomPoly' ||
              pickTarget.kind === 'newRoomPoly' ||
              pickTarget.kind === 'addRoomCutout')
              ? pickTarget.label
              : null
          }
          polygonPickVariant={pickTarget?.kind === 'addRoomCutout' ? 'subtract' : 'add'}
          polylinePickLabel={
            pickTarget &&
            (pickTarget.kind === 'extWall' ||
              pickTarget.kind === 'intWall' ||
              pickTarget.kind === 'parapetWall')
              ? pickTarget.label
              : null
          }
          polylinePickColor={
            pickTarget?.kind === 'extWall'
              ? '#f59e0b'
              : pickTarget?.kind === 'intWall'
                ? '#f97316'
                : pickTarget?.kind === 'parapetWall'
                  ? '#38bdf8'
                  : '#f59e0b'
          }
          countPickLabel={activeCountOpening ? pickTarget?.label || null : null}
          countPickCount={activeCountOpening?.count ?? 0}
          countPickColor={activeCountOpening ? openingPinColor(activeCountOpening.type) : '#f59e0b'}
          onCountClickWorld={(wx, wy, hitRadiusWorld) => {
            if (!activeCountOpening) return;
            const scaleToM = Number(activeRaw?.scale_to_m) || 1.0;
            const centers = (activeCountOpening.instances || []).map((i) => i.center);
            const { action, removedIndex } = toggleCountPin(centers, wx, wy, hitRadiusWorld);
            setOpenings((prev) =>
              prev.map((o) => {
                if (o.id !== activeCountOpening.id) return o;
                const prevInst = o.instances || [];
                if (action === 'removed' && removedIndex !== undefined) {
                  const nextInst = prevInst.filter((_, idx) => idx !== removedIndex);
                  return {
                    ...o,
                    instances: nextInst.length > 0 ? nextInst : undefined,
                    count: Math.max(0, o.count - 1),
                  };
                }
                const half = (o.widthM || 0.9) / (2 * scaleToM);
                const newInst = {
                  center: [wx, wy] as [number, number],
                  bbox: {
                    min_x: wx - half,
                    min_y: wy - half,
                    max_x: wx + half,
                    max_y: wy + half,
                  },
                  widthM: o.widthM || 0.9,
                  tag: o.mark,
                };
                return {
                  ...o,
                  instances: [...prevInst, newInst],
                  count: o.count + 1,
                };
              })
            );
          }}
          onCountUndo={() => {
            if (!activeCountOpening) return;
            setOpenings((prev) =>
              prev.map((o) => {
                if (o.id !== activeCountOpening.id) return o;
                const prevInst = o.instances || [];
                if (prevInst.length === 0) return o;
                const nextInst = prevInst.slice(0, -1);
                return {
                  ...o,
                  instances: nextInst.length > 0 ? nextInst : undefined,
                  count: Math.max(0, o.count - 1),
                };
              })
            );
          }}
          singlePointPickLabel={
            pickTarget && pickTarget.kind === 'traceWallBoundary' ? pickTarget.label : null
          }
          onPolylinePicked={({ points, totalLengthM }) => {
            if (!pickTarget) return;
            if (points.length < 2 || totalLengthM < 0.05) {
              showToast('Traced run must be at least 0.05 m — undo or add another corner');
              return false;
            }
            const addedM = Math.round(totalLengthM * 10) / 10;
            const color =
              pickTarget.kind === 'extWall'
                ? '#f59e0b'
                : pickTarget.kind === 'intWall'
                  ? '#f97316'
                  : '#38bdf8';
            const newRun: TracedLinearRun = {
              id: `run_${Date.now()}`,
              category: pickTarget.kind,
              points,
              lengthM: addedM,
              color,
            };
            setTracedRuns((prev) => [...prev, newRun]);
            if (pickTarget.kind === 'extWall') {
              updateParam('extWallLengthM', Math.round((params.extWallLengthM + addedM) * 10) / 10);
              showToast(`Added ${addedM.toFixed(1)} m external wall run (${points.length - 1} segs)`);
            } else if (pickTarget.kind === 'intWall') {
              updateParam('intWallLengthM', Math.round((params.intWallLengthM + addedM) * 10) / 10);
              showToast(`Added ${addedM.toFixed(1)} m internal wall run (${points.length - 1} segs)`);
            } else if (pickTarget.kind === 'parapetWall') {
              updateParam(
                'parapetWallLengthM',
                Math.round(((params.parapetWallLengthM || 0) + addedM) * 10) / 10
              );
              showToast(`Added ${addedM.toFixed(1)} m parapet wall run (${points.length - 1} segs)`);
            }
            setPickTarget(null);
          }}
          onPolygonPicked={({ points, areaM2, perimeterM, bbox }) => {
            if (!pickTarget) return;
            if (points.length < 3 || areaM2 < 0.05) {
              showToast('Polygon area must be at least 0.05 m² — undo or add more corners');
              return false;
            }
            const scaleToM = Number(activeRaw?.scale_to_m) || 1.0;
            const roundedArea = Math.round(areaM2 * 100) / 100;
            const roundedPerim = Math.round(perimeterM * 100) / 100;
            const wM = Math.round(Math.abs(bbox.max_x - bbox.min_x) * scaleToM * 100) / 100;
            const hM = Math.round(Math.abs(bbox.max_y - bbox.min_y) * scaleToM * 100) / 100;

            if (pickTarget.kind === 'verifyRoomPoly' && pickTarget.roomId) {
              setRooms((prev) =>
                prev.map((r) =>
                  r.id === pickTarget.roomId
                    ? {
                      ...r,
                      widthM: wM,
                      lengthM: hM,
                      areaM2: roundedArea,
                      perimeterM: roundedPerim,
                      boundaryPolygon: points,
                      holes: undefined,
                      derivationMethod: 'user_picked',
                      dimensionText: `CAD Polygon (${points.length} pts)`,
                      isVerified: true,
                      included: true,
                      bbox,
                    }
                    : r
                )
              );
              showToast(
                `Verified room polygon (${points.length} pts): ${roundedArea.toFixed(2)} m² · P: ${roundedPerim.toFixed(1)} m`
              );
            } else if (pickTarget.kind === 'newRoomPoly') {
              const newRm: RoomDefinition = {
                id: `rm_pick_${Date.now()}`,
                name: `Room ${rooms.length + 1}`,
                widthM: wM,
                lengthM: hM,
                areaM2: roundedArea,
                perimeterM: roundedPerim,
                boundaryPolygon: points,
                floorFinish: 'vitrified_tile',
                included: true,
                derivationMethod: 'user_picked',
                dimensionText: `CAD Polygon (${points.length} pts)`,
                isVerified: true,
                bbox,
              };
              setRooms((prev) => [...prev, newRm]);
              setSelectedRoomId(newRm.id);
              showToast(`Added room polygon (${points.length} pts): ${roundedArea.toFixed(2)} m²`);
            } else if (pickTarget.kind === 'addRoomCutout' && pickTarget.roomId) {
              const targetRm = rooms.find((r) => r.id === pickTarget.roomId);
              const cx = points.reduce((s, p) => s + p[0], 0) / points.length;
              const cy = points.reduce((s, p) => s + p[1], 0) / points.length;
              const isOutsideBbox = Boolean(
                targetRm?.bbox &&
                  (cx < targetRm.bbox.min_x ||
                    cx > targetRm.bbox.max_x ||
                    cy < targetRm.bbox.min_y ||
                    cy > targetRm.bbox.max_y)
              );
              setRooms((prev) =>
                prev.map((r) => {
                  if (r.id !== pickTarget.roomId) return r;
                  const nextHoles = [...(r.holes || []), points];
                  const nextArea = Math.max(0, Math.round((r.areaM2 - areaM2) * 100) / 100);
                  return { ...r, holes: nextHoles, areaM2: nextArea };
                })
              );
              if (isOutsideBbox) {
                showToast(
                  `Added -${roundedArea.toFixed(2)} m² cutout to "${targetRm?.name || 'room'}" (warning: cutout center is outside room bounds)`
                );
              } else {
                showToast(
                  `Subtracted ${roundedArea.toFixed(2)} m² cutout from "${targetRm?.name || 'room'}"`
                );
              }
            }
            setPickTarget(null);
          }}
          onTwoPointPicked={(distM) => {
            if (!pickTarget) return;
            if (pickTarget.kind === 'roomPerim' && pickTarget.roomId) {
              setRooms((prev) =>
                prev.map((r) =>
                  r.id === pickTarget.roomId
                    ? { ...r, perimeterM: Math.round(distM * 100) / 100 }
                    : r
                )
              );
              showToast(`Updated room perimeter to ${distM.toFixed(2)} m`);
            }
            setPickTarget(null);
          }}
          onClickWorld={handleCanvasClickWorld}
          renderCustomOverlay={renderRoomOverlay}
          onCancelExternalTool={() => {
            setIsSelectingBox(false);
            setPickTarget(null);
          }}
        />
      }
      panel={
        <>
          {step === 'scope' && (
            <>
              {isRasterRawData(activeRaw) && (
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-400/30 text-[11px] text-amber-200">
                  Raster blueprint — calibrate scale on the drawing above, then use Polygon Area, Cutout, Polyline, or Count Pins to digitize quantities.
                </div>
              )}
              <div className="p-3.5 rounded-xl bg-zinc-900/70 border border-white/[0.08] space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-xs font-medium text-zinc-100">
                      Active scope: {activeSheetName}
                    </h2>
                    <p className="text-[11px] text-zinc-400 mt-0.5">
                      Wall lengths, room enclosures, and door/window tags are measured strictly within the selected sheet or cropped box
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => setIsSelectingBox((v) => !v)}
                      className={`inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-2.5 py-1.5 rounded-lg text-xs border transition-colors ${isSelectingBox
                        ? 'bg-amber-400/15 text-amber-300 border-amber-400/40'
                        : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border-white/[0.08]'
                        }`}
                    >
                      <Crop className="w-3.5 h-3.5" />
                      <span>{scanBox ? 'Re-crop area' : 'Crop area'}</span>
                    </button>
                    {scanBox && (
                      <button
                        onClick={() => {
                          setScanBox(null);
                          runCadInference(activeRaw, null, roleOverrides, false);
                        }}
                        className="min-w-[40px] min-h-[40px] sm:min-w-0 sm:min-h-0 p-2 sm:p-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 border border-white/[0.08] inline-flex items-center justify-center"
                        title="Clear crop region"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <button
                      onClick={() =>
                        toggleOverlayGroup(['walls', 'parapetRailings'], !showWallOverlay)
                      }
                      className={`inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-2.5 py-1.5 rounded-lg text-xs border transition-colors ${showWallOverlay
                        ? 'bg-zinc-800 text-zinc-100 border-amber-400/50'
                        : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border-white/[0.08]'
                        }`}
                    >
                      <span>Walls & railings</span>
                    </button>
                    <button
                      onClick={() =>
                        toggleOverlayGroup(
                          ['columns', 'stairs', 'sunkSlabs', 'projections', 'voids'],
                          !showComponentsOverlay
                        )
                      }
                      className={`inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-2.5 py-1.5 rounded-lg text-xs border transition-colors ${showComponentsOverlay
                        ? 'bg-zinc-800 text-zinc-100 border-amber-400/50'
                        : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border-white/[0.08]'
                        }`}
                    >
                      <span>Components</span>
                    </button>
                    <button
                      onClick={() => runCadInference(activeRaw, scanBox, roleOverrides, false)}
                      className="inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-amber-400 hover:bg-amber-300 text-zinc-950 transition-colors"
                    >
                      <Scan className="w-3.5 h-3.5" />
                      <span>Scan sheet</span>
                    </button>
                  </div>
                </div>

                {/* Multi-Component Interactive Highlight Inspector */}
                <div className="pt-1 border-t border-white/[0.06] space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-zinc-400">
                    <span>Canvas highlight inspector</span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          toggleOverlayGroup(
                            [
                              'rooms',
                              'walls',
                              'parapetRailings',
                              'openings',
                              'columns',
                              'stairs',
                              'sunkSlabs',
                              'projections',
                              'voids',
                            ],
                            true
                          )
                        }
                        className="hover:text-zinc-200 transition-colors"
                      >
                        All
                      </button>
                      <span className="text-zinc-700">·</span>
                      <button
                        type="button"
                        onClick={() =>
                          toggleOverlayGroup(
                            [
                              'rooms',
                              'walls',
                              'parapetRailings',
                              'openings',
                              'columns',
                              'stairs',
                              'sunkSlabs',
                              'projections',
                              'voids',
                            ],
                            false
                          )
                        }
                        className="hover:text-zinc-200 transition-colors"
                      >
                        None
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
                    {(
                      [
                        {
                          key: 'rooms' as OverlayKey,
                          label: `Rooms (${activeRoomsCount})`,
                          swatch: 'bg-emerald-400',
                          hasData: rooms.length > 0,
                        },
                        {
                          key: 'walls' as OverlayKey,
                          label: `Walls (${(params.extWallLengthM + params.intWallLengthM).toFixed(0)}m)`,
                          swatch: 'bg-amber-400',
                          hasData: wallSegments.some((s) => s.kind === 'ext_wall' || s.kind === 'int_wall'),
                        },
                        {
                          key: 'parapetRailings' as OverlayKey,
                          label: `Parapet & Rail (${((params.parapetWallLengthM ?? 0) + (params.railingLengthM ?? 0)).toFixed(0)}m)`,
                          swatch: 'bg-sky-400',
                          hasData: wallSegments.some((s) => s.kind === 'parapet' || s.kind === 'railing'),
                        },
                        {
                          key: 'openings' as OverlayKey,
                          label: `Openings (${summary.doorsCount + summary.windowsCount + summary.ventilatorsCount})`,
                          swatch: 'bg-sky-300',
                          hasData: openings.some((o) => (o.instances?.length || 0) > 0),
                        },
                        {
                          key: 'columns' as OverlayKey,
                          label: `Columns (${columns.length})`,
                          swatch: 'bg-red-400',
                          hasData: columns.length > 0,
                        },
                        {
                          key: 'stairs' as OverlayKey,
                          label: `Stairs (${staircases.length})`,
                          swatch: 'bg-violet-400',
                          hasData: staircases.length > 0,
                        },
                        {
                          key: 'sunkSlabs' as OverlayKey,
                          label: `Sunk (${sunkSlabs.length})`,
                          swatch: 'bg-indigo-400',
                          hasData: sunkSlabs.length > 0,
                        },
                        {
                          key: 'projections' as OverlayKey,
                          label: `Projections (${projections.length})`,
                          swatch: 'bg-amber-500',
                          hasData: projections.length > 0,
                        },
                        {
                          key: 'voids' as OverlayKey,
                          label: `Voids (${excludedVoids.length})`,
                          swatch: 'bg-rose-400',
                          hasData: excludedVoids.length > 0,
                        },
                      ]
                    ).map((chip) => {
                      const active = overlayVisibility[chip.key];
                      return (
                        <button
                          key={chip.key}
                          type="button"
                          onClick={() => toggleOverlayKey(chip.key)}
                          onMouseEnter={() => setHoveredOverlayKey(chip.key)}
                          onMouseLeave={() =>
                            setHoveredOverlayKey((prev) => (prev === chip.key ? null : prev))
                          }
                          className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md border transition-colors ${
                            active
                              ? 'bg-zinc-800/90 text-zinc-100 border-white/20'
                              : 'bg-zinc-950/60 text-zinc-500 border-white/[0.06] hover:text-zinc-300'
                          } ${!chip.hasData ? 'opacity-55' : ''}`}
                        >
                          <span className={`w-2 h-2 rounded-sm shrink-0 ${chip.swatch}`} />
                          <span>{chip.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {params.heightSourceNote && (
                  <div className="flex items-center justify-between gap-2 text-[11px] text-sky-300 bg-sky-500/10 border border-sky-400/25 rounded-lg px-3 py-1.5 tabular-nums">
                    <span className="truncate">
                      {params.heightSourceNote} · {params.floorHeightM.toFixed(2)}m storey −{' '}
                      {(params.beamDepthM ?? 0).toFixed(2)}m beam ={' '}
                      {summary.clearWallHeightM.toFixed(2)}m clear
                    </span>
                    <span className="font-mono text-sky-200 shrink-0">×{floorMultiplier}</span>
                  </div>
                )}

                {lastScanNote && (
                  <div className="text-[11px] text-zinc-300 bg-zinc-950/80 border border-white/[0.06] rounded-lg px-3 py-2 tabular-nums">
                    {lastScanNote}
                  </div>
                )}
              </div>

              {sheetViewInfo && sheetViewInfo.viewType !== 'floor_plan' && !forceFloorPlan && (
                <div className="p-3.5 rounded-xl bg-zinc-900/70 border border-white/[0.08] space-y-2.5 text-xs">
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1 min-w-0">
                      <div className="text-xs font-medium text-zinc-100">
                        {sheetViewInfo.viewType === 'vertical_section'
                          ? 'Section view — datum extraction only'
                          : sheetViewInfo.viewType === 'facade_elevation'
                            ? 'Elevation view — floor QTO disabled'
                            : 'Detail or schedule sheet — floor QTO disabled'}
                      </div>
                      <p className="text-[11px] text-zinc-400">{sheetViewInfo.reason}</p>
                      {sheetViewInfo.viewType === 'vertical_section' &&
                        (sheetViewInfo.inferredPlinthHeightM || sheetViewInfo.inferredFloorHeightM) && (
                          <div className="text-[11px] text-zinc-200 font-mono tabular-nums pt-0.5">
                            {[
                              sheetViewInfo.inferredPlinthHeightM
                                ? `Plinth ${sheetViewInfo.inferredPlinthHeightM.toFixed(2)} m`
                                : null,
                              sheetViewInfo.inferredFloorHeightM
                                ? `Typical storey ${sheetViewInfo.inferredFloorHeightM.toFixed(2)} m`
                                : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        )}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setForceFloorPlan(true);
                        runCadInference(activeRaw, scanBox, roleOverrides, false, true);
                      }}
                      className="shrink-0 px-2.5 py-1.5 rounded-lg text-[11px] text-zinc-300 hover:text-white bg-zinc-950 border border-white/[0.08] hover:border-white/20 transition-colors"
                    >
                      Force floor-plan scan
                    </button>
                  </div>
                  {sheetViewInfo.sectionDatums.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {sheetViewInfo.sectionDatums.slice(0, 10).map((d, i) => (
                        <span
                          key={`${d.elevationM}_${i}`}
                          className="px-2 py-0.5 rounded bg-zinc-950 border border-white/[0.06] text-[11px] font-mono text-zinc-300 tabular-nums"
                        >
                          {d.label}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* CAD Layer Classification Table */}
              <div className="rounded-xl border border-white/[0.08] bg-zinc-900/40 overflow-hidden">
                <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-medium text-zinc-200">
                    <Layers className="w-3.5 h-3.5 text-zinc-400" />
                    <span>Sheet CAD layers ({layerStats.length})</span>
                  </div>
                  {highlightedLayers.length > 0 && (
                    <button
                      onClick={() => setHighlightedLayers([])}
                      className="text-[11px] text-amber-400 hover:underline"
                    >
                      Clear highlight
                    </button>
                  )}
                </div>
                <div className="max-h-[340px] overflow-y-auto divide-y divide-white/[0.05]">
                  {layerStats.length === 0 ? (
                    <div className="p-6 text-center text-xs text-zinc-500">
                      No CAD vector layers detected on this sheet.
                    </div>
                  ) : (
                    layerStats.map((st) => {
                      const isHi = highlightedLayers.includes(st.name);
                      return (
                        <div
                          key={st.name}
                          onClick={() =>
                            setHighlightedLayers((prev) =>
                              prev.includes(st.name) ? [] : [st.name]
                            )
                          }
                          className={`px-3.5 py-2 flex items-center justify-between gap-2 text-xs cursor-pointer transition-colors ${isHi ? 'bg-amber-400/10' : 'hover:bg-zinc-900/80'
                            }`}
                        >
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <span
                              className="w-2.5 h-2.5 rounded-sm shrink-0 border border-white/20"
                              style={{ backgroundColor: st.color }}
                            />
                            <span className="text-zinc-200 truncate font-mono text-[11px]">
                              {st.name}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 sm:gap-3 shrink-0 tabular-nums">
                            <span className="text-[11px] text-zinc-400">
                              {st.lineLengthM > 0 ? `${st.lineLengthM} m` : `${st.entityCount} ent`}
                            </span>
                            <select
                              value={st.inferredRole}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => handleRoleChange(st.name, e.target.value)}
                              className="bg-zinc-950 text-zinc-200 text-[11px] rounded-md px-2 py-1.5 sm:py-1 border border-white/[0.08] focus:outline-none focus:border-amber-400 max-w-[130px] sm:max-w-none"
                            >
                              {ARCH_ROLE_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </>
          )}

          {step === 'elements' && (
            <>
              {sheetViewInfo && sheetViewInfo.viewType !== 'floor_plan' && !forceFloorPlan && (
                <div className="p-3.5 rounded-xl bg-zinc-900/70 border border-white/[0.08] space-y-2 text-xs">
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1 min-w-0">
                      <div className="text-xs font-medium text-zinc-100">
                        {sheetViewInfo.viewType === 'vertical_section'
                          ? 'Section view — floor and wall QTO disabled'
                          : sheetViewInfo.viewType === 'facade_elevation'
                            ? 'Elevation view — floor and wall QTO disabled'
                            : 'Detail or schedule sheet — floor and wall QTO disabled'}
                      </div>
                      <p className="text-[11px] text-zinc-400">
                        {sheetViewInfo.reason}
                        {sheetViewInfo.inferredFloorHeightM
                          ? ` · Storey ${sheetViewInfo.inferredFloorHeightM.toFixed(2)} m`
                          : ''}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setForceFloorPlan(true);
                        runCadInference(activeRaw, scanBox, roleOverrides, false, true);
                      }}
                      className="shrink-0 px-2.5 py-1.5 rounded-lg text-[11px] text-zinc-300 hover:text-white bg-zinc-950 border border-white/[0.08] hover:border-white/20 transition-colors"
                    >
                      Force floor-plan scan
                    </button>
                  </div>
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex rounded-lg p-0.5 bg-zinc-900 border border-white/[0.08]">
                  <button
                    onClick={() => setElementSubTab('rooms')}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors tabular-nums ${elementSubTab === 'rooms'
                      ? 'bg-zinc-800 text-zinc-100'
                      : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                  >
                    Rooms ({activeRoomsCount}/{rooms.length})
                  </button>
                  <button
                    onClick={() => setElementSubTab('openings')}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors tabular-nums ${elementSubTab === 'openings'
                      ? 'bg-zinc-800 text-zinc-100'
                      : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                  >
                    Doors & windows ({summary.doorsCount + summary.windowsCount + summary.ventilatorsCount})
                  </button>
                </div>

                {elementSubTab === 'rooms' ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(selectedRoomId || highlightedMark) && (
                      <button
                        onClick={() => {
                          setSelectedRoomId(null);
                          setHighlightedMark(null);
                          setHighlightedLayers([]);
                        }}
                        className="min-h-[38px] sm:min-h-0 px-2 py-1.5 rounded-lg text-[11px] text-zinc-400 hover:text-white bg-zinc-900 border border-white/[0.08]"
                      >
                        Unselect highlight
                      </button>
                    )}
                    <button
                      onClick={() => {
                        const anyUnchecked = rooms.some((r) => r.included === false);
                        setRooms((prev) => prev.map((r) => ({ ...r, included: anyUnchecked })));
                      }}
                      className="min-h-[38px] sm:min-h-0 px-2 py-1.5 rounded-lg text-[11px] text-zinc-300 hover:text-white bg-zinc-900 border border-white/[0.08]"
                    >
                      {rooms.some((r) => r.included === false) ? 'Select all' : 'Unselect all'}
                    </button>
                    <button
                      onClick={() =>
                        setPickTarget({
                          kind: 'traceWallBoundary',
                          label: 'Click inside any room or balcony to trace wall/parapet boundary',
                        })
                      }
                      className="inline-flex items-center gap-1 min-h-[38px] sm:min-h-0 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-amber-400 hover:bg-amber-300 text-zinc-950"
                      title="Click inside room or balcony on CAD to auto-trace wall/parapet boundary"
                    >
                      <Scan className="w-3.5 h-3.5" />
                      <span>Trace boundary</span>
                    </button>
                    <button
                      onClick={() =>
                        setPickTarget({
                          kind: 'newRoomPoly',
                          label: 'Click 3+ room corners on CAD (OSNAP) to add room',
                        })
                      }
                      className="inline-flex items-center gap-1 min-h-[38px] sm:min-h-0 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-white/[0.08]"
                      title="Trace 3+ room corners with OSNAP"
                    >
                      <Crosshair className="w-3.5 h-3.5" />
                      <span>Polygon area</span>
                    </button>
                    <button
                      onClick={() =>
                        setRooms((prev) => [
                          ...prev,
                          {
                            id: `rm_${Date.now()}`,
                            name: `Room ${prev.length + 1}`,
                            areaM2: 12.0,
                            perimeterM: 14.0,
                            floorFinish: 'vitrified_tile',
                            included: true,
                            derivationMethod: 'manual',
                            isVerified: true,
                          },
                        ])
                      }
                      className="min-w-[38px] min-h-[38px] sm:min-w-0 sm:min-h-0 p-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-white/[0.08] inline-flex items-center justify-center"
                      title="Add blank room row"
                    >
                      <Plus className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() =>
                      setOpenings((prev) => [
                        ...prev,
                        {
                          id: `op_${Date.now()}`,
                          mark: `D${prev.length + 1}`,
                          type: 'door',
                          widthM: 0.9,
                          heightM: 2.1,
                          count: 1,
                          included: true,
                        },
                      ])
                    }
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-white/[0.08]"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add door / window</span>
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
                <span className="text-zinc-500 mr-1">Layers:</span>
                {(
                  [
                    { key: 'rooms' as OverlayKey, label: 'Rooms', swatch: 'bg-emerald-400' },
                    { key: 'walls' as OverlayKey, label: 'Walls', swatch: 'bg-amber-400' },
                    { key: 'parapetRailings' as OverlayKey, label: 'Parapet & Rail', swatch: 'bg-sky-400' },
                    { key: 'openings' as OverlayKey, label: 'Openings', swatch: 'bg-sky-300' },
                    { key: 'columns' as OverlayKey, label: 'Columns', swatch: 'bg-red-400' },
                    { key: 'stairs' as OverlayKey, label: 'Stairs', swatch: 'bg-violet-400' },
                    { key: 'sunkSlabs' as OverlayKey, label: 'Sunk', swatch: 'bg-indigo-400' },
                    { key: 'projections' as OverlayKey, label: 'Chajja', swatch: 'bg-amber-500' },
                    { key: 'voids' as OverlayKey, label: 'Voids', swatch: 'bg-rose-400' },
                  ]
                ).map((chip) => {
                  const active = overlayVisibility[chip.key];
                  return (
                    <button
                      key={chip.key}
                      type="button"
                      onClick={() => toggleOverlayKey(chip.key)}
                      onMouseEnter={() => setHoveredOverlayKey(chip.key)}
                      onMouseLeave={() =>
                        setHoveredOverlayKey((prev) => (prev === chip.key ? null : prev))
                      }
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border transition-colors ${
                        active
                          ? 'bg-zinc-800/90 text-zinc-100 border-white/20'
                          : 'bg-zinc-950/60 text-zinc-500 border-white/[0.06] hover:text-zinc-300'
                      }`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-sm shrink-0 ${chip.swatch}`} />
                      <span>{chip.label}</span>
                    </button>
                  );
                })}
              </div>

              {elementSubTab === 'rooms' ? (
                <div className="space-y-2">
                  {rooms.map((rm) => {
                    const isInc = rm.included !== false;
                    const isSel = selectedRoomId === rm.id;
                    return (
                      <div
                        key={rm.id}
                        onMouseEnter={() => setHoveredRoomId(rm.id)}
                        onMouseLeave={() => setHoveredRoomId((prev) => (prev === rm.id ? null : prev))}
                        onClick={() => {
                          if (isSel) {
                            setSelectedRoomId(null);
                            setHighlightedMark(null);
                          } else {
                            setSelectedRoomId(rm.id);
                            setHighlightedMark(rm.name);
                            if (rm.sourceLayer) setHighlightedLayers([rm.sourceLayer]);
                          }
                        }}
                        className={`p-3 rounded-xl border space-y-2 transition-colors cursor-pointer ${!isInc
                          ? 'bg-zinc-950/50 border-white/[0.04] opacity-55'
                          : isSel
                            ? 'bg-amber-400/10 border-amber-400/40'
                            : 'bg-zinc-900/60 hover:bg-zinc-900 border-white/[0.08]'
                          }`}
                      >
                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <div className="flex items-center gap-2 flex-1 min-w-[170px]">
                              <input
                                type="checkbox"
                                checked={isInc}
                                title="Include room in takeoff"
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) =>
                                  setRooms((prev) =>
                                    prev.map((r) =>
                                      r.id === rm.id ? { ...r, included: e.target.checked } : r
                                    )
                                  )
                                }
                                className="w-4 h-4 accent-amber-400 rounded cursor-pointer shrink-0"
                              />
                              <input
                                value={rm.name}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) =>
                                  setRooms((prev) =>
                                    prev.map((r) =>
                                      r.id === rm.id ? { ...r, name: e.target.value } : r
                                    )
                                  )
                                }
                                className="bg-zinc-950 text-xs font-medium text-zinc-100 px-2 py-1.5 sm:py-1 rounded-md border border-white/[0.08] flex-1 min-w-[140px]"
                              />
                            </div>

                            <div className="flex items-center flex-wrap justify-end gap-1.5 shrink-0 ml-auto">
                              <button
                                type="button"
                                title="Click inside room on CAD to trace surrounding walls/parapets"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setPickTarget({
                                    kind: 'traceWallBoundary',
                                    roomId: rm.id,
                                    label: `Click inside "${rm.name}" on CAD to trace wall boundary`,
                                  });
                                }}
                                className="inline-flex items-center gap-1 min-h-[36px] sm:min-h-0 px-2.5 sm:px-2 py-1 rounded bg-zinc-800 hover:bg-amber-400 hover:text-zinc-950 text-zinc-200 text-[11px] font-medium transition-colors"
                              >
                                <Scan className="w-3 h-3" />
                                <span>Trace</span>
                              </button>
                              <button
                                type="button"
                                title="Verify / measure exact room polygon on CAD (OSNAP)"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setPickTarget({
                                    kind: 'verifyRoomPoly',
                                    roomId: rm.id,
                                    label: `Click 3+ corners of "${rm.name}" on CAD (OSNAP)`,
                                  });
                                }}
                                className="inline-flex items-center gap-1 min-h-[36px] sm:min-h-0 px-2.5 sm:px-2 py-1 rounded bg-zinc-800 hover:bg-amber-400 hover:text-zinc-950 text-zinc-200 text-[11px] font-medium transition-colors"
                              >
                                <Crosshair className="w-3 h-3" />
                                <span>Polygon</span>
                              </button>
                              <button
                                type="button"
                                title="Subtract cutout (shaft, stairwell, column, island) from room area"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setPickTarget({
                                    kind: 'addRoomCutout',
                                    roomId: rm.id,
                                    label: `Trace 3+ cutout corners inside "${rm.name}" (OSNAP)`,
                                  });
                                }}
                                className="inline-flex items-center gap-1 min-h-[36px] sm:min-h-0 px-2.5 sm:px-2 py-1 rounded bg-zinc-800 hover:bg-rose-500 hover:text-white text-zinc-200 text-[11px] font-medium transition-colors"
                              >
                                <Scissors className="w-3 h-3" />
                                <span>Cutout</span>
                              </button>
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setRooms((prev) => prev.filter((r) => r.id !== rm.id));
                                }}
                                className="min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-1.5 sm:p-1 text-zinc-500 hover:text-rose-400 inline-flex items-center justify-center"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>

                          {(() => {
                            const scaleToM = Number(activeRaw?.scale_to_m) || 1.0;
                            const holes = rm.holes || [];
                            const holeAreas = holes.map((h) => computePolygonMetrics(h, scaleToM).areaM2);
                            const totalCutoutArea = holeAreas.reduce((a, b) => a + b, 0);
                            const isCutoutExpanded = expandedCutoutRoomId === rm.id;
                            return (
                              <>
                                <div className="flex items-center gap-1.5 flex-wrap pl-6">
                                  {rm.boundaryPolygon && rm.boundaryPolygon.length > 2 && (
                                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-950 text-zinc-300 border border-zinc-700/80">
                                      {rm.boundaryPolygon.length}-pt poly
                                    </span>
                                  )}
                                  {Boolean(rm.parapetLengthM && rm.parapetLengthM > 0) && (
                                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-950 text-zinc-300 border border-zinc-700/80">
                                      Parapet {rm.parapetLengthM!.toFixed(1)}m
                                    </span>
                                  )}
                                  {holes.length > 0 && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setExpandedCutoutRoomId((prev) => (prev === rm.id ? null : rm.id));
                                      }}
                                      className="text-[10px] font-mono px-2 py-1 sm:px-1.5 sm:py-0.5 rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/30 transition-colors tabular-nums"
                                      title="Click to inspect or remove cutouts"
                                    >
                                      {holes.length} {holes.length === 1 ? 'cutout' : 'cutouts'} · -{totalCutoutArea.toFixed(2)} m²
                                    </button>
                                  )}
                                  <span
                                    className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${rm.isVerified
                                      ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                                      : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                      }`}
                                  >
                                    {rm.dimensionText || (rm.isVerified ? 'Verified' : 'Verify on CAD')}
                                  </span>
                                </div>

                                {isCutoutExpanded && holes.length > 0 && (
                                  <div
                                    className="pl-6 pt-1 space-y-1"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    {holes.map((_, idx) => {
                                      const removedArea = holeAreas[idx];
                                      return (
                                        <div
                                          key={idx}
                                          className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-zinc-950/90 border border-rose-500/20 text-[11px] font-mono text-zinc-300 tabular-nums"
                                        >
                                          <span>
                                            Cutout {idx + 1} · -{removedArea.toFixed(2)} m²
                                          </span>
                                          <button
                                            type="button"
                                            title="Remove cutout and restore room area"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              const remaining = holes.filter((_, i) => i !== idx);
                                              let nextArea: number;
                                              if (rm.boundaryPolygon && rm.boundaryPolygon.length >= 3) {
                                                const gross = computePolygonMetrics(
                                                  rm.boundaryPolygon,
                                                  scaleToM
                                                ).areaM2;
                                                nextArea =
                                                  Math.round(
                                                    computeNetRoomAreaM2(gross, remaining, scaleToM) *
                                                      100
                                                  ) / 100;
                                              } else {
                                                nextArea =
                                                  Math.round((rm.areaM2 + removedArea) * 100) / 100;
                                              }
                                              setRooms((prev) =>
                                                prev.map((r) =>
                                                  r.id === rm.id
                                                    ? {
                                                        ...r,
                                                        holes:
                                                          remaining.length > 0
                                                            ? remaining
                                                            : undefined,
                                                        areaM2: nextArea,
                                                      }
                                                    : r
                                                )
                                              );
                                              if (remaining.length === 0) {
                                                setExpandedCutoutRoomId(null);
                                              }
                                              showToast(
                                                `Removed cutout ${idx + 1} (+${removedArea.toFixed(2)} m² restored)`
                                              );
                                            }}
                                            className="min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 p-1 text-zinc-400 hover:text-rose-400 inline-flex items-center justify-center rounded"
                                          >
                                            <X className="w-3 h-3" />
                                          </button>
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </>
                            );
                          })()}
                        </div>

                        <div
                          className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs tabular-nums"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <label className="space-y-1">
                            <span className="text-[11px] text-zinc-400">
                              Area (m² · {Math.round(rm.areaM2 * 10.7639)} sq.ft)
                            </span>
                            <input
                              type="number"
                              step="0.1"
                              value={rm.areaM2}
                              onChange={(e) =>
                                setRooms((prev) =>
                                  prev.map((r) =>
                                    r.id === rm.id
                                      ? {
                                        ...r,
                                        areaM2: Number(e.target.value) || 0,
                                        isVerified: true,
                                      }
                                      : r
                                  )
                                )
                              }
                              className="w-full bg-zinc-950 text-zinc-100 px-2 py-1 rounded border border-white/[0.08]"
                            />
                          </label>
                          <label className="space-y-1">
                            <span className="text-[11px] text-zinc-400">Perimeter (m)</span>
                            <div className="flex gap-1">
                              <input
                                type="number"
                                step="0.1"
                                value={rm.perimeterM}
                                onChange={(e) =>
                                  setRooms((prev) =>
                                    prev.map((r) =>
                                      r.id === rm.id
                                        ? { ...r, perimeterM: Number(e.target.value) || 0 }
                                        : r
                                    )
                                  )
                                }
                                className="w-full bg-zinc-950 text-zinc-100 px-2 py-1 rounded border border-white/[0.08]"
                              />
                              <button
                                type="button"
                                title="Pick length on CAD"
                                onClick={() =>
                                  setPickTarget({
                                    kind: 'roomPerim',
                                    roomId: rm.id,
                                    label: `Pick perimeter length for ${rm.name}`,
                                  })
                                }
                                className="px-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
                              >
                                <Ruler className="w-3 h-3" />
                              </button>
                            </div>
                          </label>
                          <label className="space-y-1">
                            <span className="text-[11px] text-zinc-400">Finish</span>
                            <select
                              value={rm.floorFinish}
                              onChange={(e) =>
                                setRooms((prev) =>
                                  prev.map((r) =>
                                    r.id === rm.id
                                      ? { ...r, floorFinish: e.target.value as FloorFinishType }
                                      : r
                                  )
                                )
                              }
                              className="w-full bg-zinc-950 text-zinc-100 px-2 py-1 rounded border border-white/[0.08]"
                            >
                              <option value="vitrified_tile">Vitrified tile</option>
                              <option value="marble">Marble</option>
                              <option value="granite">Granite</option>
                              <option value="wooden">Wooden</option>
                              <option value="concrete">IPS / Concrete</option>
                            </select>
                          </label>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="hidden sm:grid sm:grid-cols-6 gap-2 px-3 text-[11px] text-zinc-400">
                    <span>Mark</span>
                    <span>Type</span>
                    <span>Width (m)</span>
                    <span>Height (m)</span>
                    <span>Count</span>
                    <span className="text-right">Area</span>
                  </div>
                  {openings.map((op) => {
                    const isInc = op.included !== false;
                    const isActive = highlightedMark === op.mark;
                    return (
                      <div
                        key={op.id}
                        onMouseEnter={() => setHoveredOpeningMark(op.mark)}
                        onMouseLeave={() => setHoveredOpeningMark((prev) => (prev === op.mark ? null : prev))}
                        onClick={() => {
                          const next = highlightedMark === op.mark ? null : op.mark;
                          setHighlightedMark(next);
                          setHighlightedLayers(next && op.sourceLayer ? [op.sourceLayer] : []);
                        }}
                        className={`p-2.5 rounded-xl border transition-colors cursor-pointer ${!isInc
                          ? 'bg-zinc-950/50 border-white/[0.04] opacity-55'
                          : isActive
                          ? 'bg-zinc-900 border-sky-400/60'
                          : 'bg-zinc-900/60 hover:bg-zinc-900 border-white/[0.08]'
                          }`}
                      >
                        <div
                          className="grid grid-cols-2 sm:grid-cols-6 gap-2 items-center text-xs tabular-nums"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div>
                            <span className="block sm:hidden text-[10px] text-zinc-500 mb-0.5">Mark</span>
                            <div className="flex items-center gap-1.5">
                              <input
                                type="checkbox"
                                checked={isInc}
                                onChange={(e) =>
                                  setOpenings((prev) =>
                                    prev.map((o) =>
                                      o.id === op.id ? { ...o, included: e.target.checked } : o
                                    )
                                  )
                                }
                                className="w-4 h-4 accent-amber-400 rounded shrink-0"
                              />
                              <input
                                value={op.mark}
                                onChange={(e) =>
                                  setOpenings((prev) =>
                                    prev.map((o) =>
                                      o.id === op.id ? { ...o, mark: e.target.value } : o
                                    )
                                  )
                                }
                                className="w-full min-w-0 bg-zinc-950 text-zinc-100 font-mono px-2 py-1.5 sm:py-1 rounded border border-white/[0.08]"
                              />
                            </div>
                          </div>
                          <div>
                            <span className="block sm:hidden text-[10px] text-zinc-500 mb-0.5">Type</span>
                            <select
                              value={op.type}
                              onChange={(e) =>
                                setOpenings((prev) =>
                                  prev.map((o) =>
                                    o.id === op.id
                                      ? { ...o, type: e.target.value as OpeningType }
                                      : o
                                  )
                                )
                              }
                              className="w-full bg-zinc-950 text-zinc-100 px-2 py-1.5 sm:py-1 rounded border border-white/[0.08]"
                            >
                              <option value="door">Door</option>
                              <option value="sliding_door">Sliding door (glazed)</option>
                              <option value="window">Window</option>
                              <option value="ventilator">Ventilator</option>
                              <option value="opening">Cased opening</option>
                            </select>
                          </div>
                          <div>
                            <span className="block sm:hidden text-[10px] text-zinc-500 mb-0.5">Width (m)</span>
                            <input
                              type="number"
                              step="0.05"
                              value={op.widthM}
                              onChange={(e) =>
                                setOpenings((prev) =>
                                  prev.map((o) =>
                                    o.id === op.id
                                      ? { ...o, widthM: Number(e.target.value) || 0 }
                                      : o
                                  )
                                )
                              }
                              className="w-full bg-zinc-950 text-zinc-100 px-2 py-1.5 sm:py-1 rounded border border-white/[0.08]"
                            />
                          </div>
                          <div>
                            <span className="block sm:hidden text-[10px] text-zinc-500 mb-0.5">Height (m)</span>
                            <input
                              type="number"
                              step="0.05"
                              value={op.heightM}
                              onChange={(e) =>
                                setOpenings((prev) =>
                                  prev.map((o) =>
                                    o.id === op.id
                                      ? { ...o, heightM: Number(e.target.value) || 0 }
                                      : o
                                  )
                                )
                              }
                              className="w-full bg-zinc-950 text-zinc-100 px-2 py-1.5 sm:py-1 rounded border border-white/[0.08]"
                            />
                          </div>
                          <div>
                            <span className="block sm:hidden text-[10px] text-zinc-500 mb-0.5">Count</span>
                            <input
                              type="number"
                              min="0"
                              value={op.count}
                              onChange={(e) =>
                                setOpenings((prev) =>
                                  prev.map((o) =>
                                    o.id === op.id
                                      ? { ...o, count: Number(e.target.value) || 0 }
                                      : o
                                  )
                                )
                              }
                              className="w-full bg-zinc-950 text-zinc-100 px-2 py-1.5 sm:py-1 rounded border border-white/[0.08]"
                            />
                          </div>
                          <div className="flex items-center justify-end gap-1 pt-3 sm:pt-0">
                            <span className="text-[11px] text-zinc-300 font-mono">
                              {(op.widthM * op.heightM * op.count).toFixed(1)}m²
                            </span>
                            <button
                              type="button"
                              title="Click on CAD to count opening pins"
                              onClick={(e) => {
                                e.stopPropagation();
                                setHighlightedMark(op.mark);
                                setPickTarget({
                                  kind: 'countOpening',
                                  openingId: op.id,
                                  label: `Click on CAD to count "${op.mark}" (${op.type})`,
                                });
                              }}
                              className={`min-h-[36px] sm:min-h-0 px-2 py-1 rounded inline-flex items-center gap-1 text-[11px] font-medium transition-colors ${
                                pickTarget?.kind === 'countOpening' && pickTarget.openingId === op.id
                                  ? 'bg-amber-400 text-zinc-950'
                                  : 'bg-zinc-800 hover:bg-amber-400 hover:text-zinc-950 text-zinc-200'
                              }`}
                            >
                              <MapPin className="w-3 h-3" />
                              <span>Count</span>
                            </button>
                            <button
                              onClick={() =>
                                setOpenings((prev) => prev.filter((o) => o.id !== op.id))
                              }
                              className="min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-1 text-zinc-500 hover:text-rose-400 inline-flex items-center justify-center"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                        {op.instances && op.instances.length > 0 && (
                          <div className="mt-1.5 flex items-center gap-1.5">
                            <span
                              className="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-950 text-zinc-300 border border-white/[0.08] tabular-nums"
                              title="CAD opening pins"
                            >
                              <span
                                className="w-2 h-2 rounded-full"
                                style={{ backgroundColor: openingPinColor(op.type) }}
                              />
                              <span>
                                {op.instances.length} {op.instances.length === 1 ? 'pin' : 'pins'}
                              </span>
                              <button
                                type="button"
                                title="Clear pins and subtract from count"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  const pinCount = op.instances?.length || 0;
                                  setOpenings((prev) =>
                                    prev.map((o) =>
                                      o.id === op.id
                                        ? {
                                            ...o,
                                            instances: undefined,
                                            count: Math.max(0, o.count - pinCount),
                                          }
                                        : o
                                    )
                                  );
                                  showToast(`Cleared ${pinCount} pin(s) from ${op.mark}`);
                                }}
                                className="min-w-[24px] min-h-[24px] sm:min-w-0 sm:min-h-0 ml-0.5 text-zinc-400 hover:text-rose-400 inline-flex items-center justify-center"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {step === 'specs' && (
            <div className="space-y-4 text-xs tabular-nums">
              <RatePresetBar
                discipline="architectural"
                currentParams={params}
                onApplyRates={(rates) =>
                  setParams((prev) => mergeRatePresetIntoParams(prev, rates, 'architectural'))
                }
                showToast={showToast}
              />
              <div className="p-3.5 rounded-xl bg-zinc-900/60 border border-white/[0.08] space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-medium text-zinc-200">
                    Sheet wall geometry & masonry unit ({activeSheetName})
                  </h3>
                  {params.heightSourceNote && (
                    <span className="px-2 py-0.5 rounded bg-sky-500/10 border border-sky-400/25 text-[11px] text-sky-300">
                      {params.heightSourceNote}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="space-y-1">
                    <span className="text-zinc-400">Floor height (m)</span>
                    <input
                      type="number"
                      step="0.05"
                      value={params.floorHeightM}
                      onChange={(e) => updateParam('floorHeightM', Number(e.target.value) || 3)}
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">
                      Beam depth (m) · Clear {summary.clearWallHeightM.toFixed(2)} m
                    </span>
                    <input
                      type="number"
                      step="0.05"
                      min="0"
                      value={params.beamDepthM ?? 0.45}
                      onChange={(e) =>
                        updateParam('beamDepthM', Math.max(0, Number(e.target.value) || 0))
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Block / brick type</span>
                    <select
                      value={params.blockType}
                      onChange={(e) => updateParam('blockType', e.target.value as BlockType)}
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    >
                      <option value="aac">AAC block (600×200)</option>
                      <option value="clay_brick">Clay brick (230×115×75)</option>
                      <option value="concrete_block">Solid concrete block</option>
                    </select>
                  </label>
                  <div className="space-y-1">
                    <span className="text-zinc-400">External wall length (m)</span>
                    <div className="flex gap-1">
                      <input
                        type="number"
                        step="0.5"
                        value={params.extWallLengthM}
                        onChange={(e) =>
                          updateParam('extWallLengthM', Number(e.target.value) || 0)
                        }
                        className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setPickTarget({
                            kind: 'extWall',
                            label: 'Trace external wall corners on CAD (OSNAP)',
                          })
                        }
                        className="min-w-[34px] px-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 inline-flex items-center justify-center"
                        title="Trace multi-segment external wall on CAD"
                      >
                        <Ruler className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <TracedRunsChip
                      runs={tracedRuns.filter((r) => r.category === 'extWall')}
                      color="#f59e0b"
                      onDeleteRun={(runId) => {
                        const target = tracedRuns.find((r) => r.id === runId);
                        if (!target) return;
                        setTracedRuns((prev) => prev.filter((r) => r.id !== runId));
                        updateParam(
                          'extWallLengthM',
                          Math.max(0, Math.round((params.extWallLengthM - target.lengthM) * 10) / 10)
                        );
                        showToast(`Removed external wall run (-${target.lengthM.toFixed(1)} m)`);
                      }}
                    />
                  </div>
                  <div className="space-y-1">
                    <span className="text-zinc-400">Internal wall length (m)</span>
                    <div className="flex gap-1">
                      <input
                        type="number"
                        step="0.5"
                        value={params.intWallLengthM}
                        onChange={(e) =>
                          updateParam('intWallLengthM', Number(e.target.value) || 0)
                        }
                        className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setPickTarget({
                            kind: 'intWall',
                            label: 'Trace internal wall corners on CAD (OSNAP)',
                          })
                        }
                        className="min-w-[34px] px-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 inline-flex items-center justify-center"
                        title="Trace multi-segment internal wall on CAD"
                      >
                        <Ruler className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <TracedRunsChip
                      runs={tracedRuns.filter((r) => r.category === 'intWall')}
                      color="#f97316"
                      onDeleteRun={(runId) => {
                        const target = tracedRuns.find((r) => r.id === runId);
                        if (!target) return;
                        setTracedRuns((prev) => prev.filter((r) => r.id !== runId));
                        updateParam(
                          'intWallLengthM',
                          Math.max(0, Math.round((params.intWallLengthM - target.lengthM) * 10) / 10)
                        );
                        showToast(`Removed internal wall run (-${target.lengthM.toFixed(1)} m)`);
                      }}
                    />
                  </div>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Ext wall thickness (m)</span>
                    <input
                      type="number"
                      step="0.015"
                      value={params.extWallThicknessM}
                      onChange={(e) =>
                        updateParam('extWallThicknessM', Number(e.target.value) || 0.23)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Int wall thickness (m)</span>
                    <input
                      type="number"
                      step="0.015"
                      value={params.intWallThicknessM}
                      onChange={(e) =>
                        updateParam('intWallThicknessM', Number(e.target.value) || 0.115)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <div className="space-y-1">
                    <span className="text-zinc-400">Parapet wall length (m)</span>
                    <div className="flex gap-1">
                      <input
                        type="number"
                        step="0.5"
                        value={params.parapetWallLengthM ?? 0}
                        onChange={(e) =>
                          updateParam('parapetWallLengthM', Number(e.target.value) || 0)
                        }
                        className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setPickTarget({
                            kind: 'parapetWall',
                            label: 'Trace parapet wall corners on CAD (OSNAP)',
                          })
                        }
                        className="min-w-[34px] px-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 inline-flex items-center justify-center"
                        title="Trace multi-segment parapet on CAD"
                      >
                        <Ruler className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <TracedRunsChip
                      runs={tracedRuns.filter((r) => r.category === 'parapetWall')}
                      color="#38bdf8"
                      onDeleteRun={(runId) => {
                        const target = tracedRuns.find((r) => r.id === runId);
                        if (!target) return;
                        setTracedRuns((prev) => prev.filter((r) => r.id !== runId));
                        updateParam(
                          'parapetWallLengthM',
                          Math.max(
                            0,
                            Math.round(((params.parapetWallLengthM || 0) - target.lengthM) * 10) / 10
                          )
                        );
                        showToast(`Removed parapet wall run (-${target.lengthM.toFixed(1)} m)`);
                      }}
                    />
                  </div>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Parapet height (m)</span>
                    <input
                      type="number"
                      step="0.1"
                      value={params.parapetWallHeightM ?? 1.0}
                      onChange={(e) =>
                        updateParam('parapetWallHeightM', Number(e.target.value) || 1.0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Parapet thickness (m)</span>
                    <input
                      type="number"
                      step="0.015"
                      value={params.parapetWallThicknessM ?? 0.115}
                      onChange={(e) =>
                        updateParam('parapetWallThicknessM', Number(e.target.value) || 0.115)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Glass / SS railing length (m)</span>
                    <input
                      type="number"
                      step="0.5"
                      min="0"
                      value={params.railingLengthM ?? 0}
                      onChange={(e) =>
                        updateParam('railingLengthM', Math.max(0, Number(e.target.value) || 0))
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-zinc-900/60 border border-white/[0.08] space-y-3">
                <h3 className="font-medium text-zinc-200">Unit rates ({params.currency})</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="space-y-1">
                    <span className="text-zinc-400">Masonry / m³</span>
                    <input
                      type="number"
                      value={params.masonryRatePerM3}
                      onChange={(e) =>
                        updateParam('masonryRatePerM3', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Parapet masonry / m³</span>
                    <input
                      type="number"
                      value={params.parapetMasonryRatePerM3 ?? params.masonryRatePerM3}
                      onChange={(e) =>
                        updateParam('parapetMasonryRatePerM3', Number(e.target.value) || 0)
                      }
                      placeholder={String(params.masonryRatePerM3)}
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Plaster / m²</span>
                    <input
                      type="number"
                      value={params.plasterRatePerM2}
                      onChange={(e) =>
                        updateParam('plasterRatePerM2', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Paint / m²</span>
                    <input
                      type="number"
                      value={params.paintRatePerM2}
                      onChange={(e) =>
                        updateParam('paintRatePerM2', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Vitrified tile / m²</span>
                    <input
                      type="number"
                      value={params.vitrifiedRatePerM2 ?? params.flooringRatePerM2}
                      onChange={(e) => {
                        const v = Number(e.target.value) || 0;
                        updateParam('vitrifiedRatePerM2', v);
                        updateParam('flooringRatePerM2', v);
                      }}
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Granite / m²</span>
                    <input
                      type="number"
                      value={params.graniteRatePerM2 ?? 1450}
                      onChange={(e) =>
                        updateParam('graniteRatePerM2', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Marble / m²</span>
                    <input
                      type="number"
                      value={params.marbleRatePerM2 ?? 1850}
                      onChange={(e) =>
                        updateParam('marbleRatePerM2', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Wooden floor / m²</span>
                    <input
                      type="number"
                      value={params.woodenRatePerM2 ?? 1350}
                      onChange={(e) =>
                        updateParam('woodenRatePerM2', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">IPS / Concrete floor / m²</span>
                    <input
                      type="number"
                      value={params.concreteFloorRatePerM2 ?? 420}
                      onChange={(e) =>
                        updateParam('concreteFloorRatePerM2', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Skirting / m</span>
                    <input
                      type="number"
                      value={params.skirtingRatePerM ?? 180}
                      onChange={(e) =>
                        updateParam('skirtingRatePerM', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Doors / m²</span>
                    <input
                      type="number"
                      value={params.doorRatePerM2 ?? 4200}
                      onChange={(e) => updateParam('doorRatePerM2', Number(e.target.value) || 0)}
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Sliding door / m²</span>
                    <input
                      type="number"
                      value={params.slidingDoorRatePerM2 ?? 5200}
                      onChange={(e) =>
                        updateParam('slidingDoorRatePerM2', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Windows / m²</span>
                    <input
                      type="number"
                      value={params.windowRatePerM2 ?? 3600}
                      onChange={(e) =>
                        updateParam('windowRatePerM2', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Rolling shutter / m²</span>
                    <input
                      type="number"
                      value={params.shutterRatePerM2 ?? 3800}
                      onChange={(e) =>
                        updateParam('shutterRatePerM2', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Glass / SS railing / m</span>
                    <input
                      type="number"
                      value={params.railingRatePerM ?? 3200}
                      onChange={(e) =>
                        updateParam('railingRatePerM', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Sunken WP / m²</span>
                    <input
                      type="number"
                      value={params.waterproofingRatePerM2 ?? 650}
                      onChange={(e) =>
                        updateParam('waterproofingRatePerM2', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Brick-bat coba / m³</span>
                    <input
                      type="number"
                      value={params.cobaRatePerM3 ?? 4200}
                      onChange={(e) =>
                        updateParam('cobaRatePerM3', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Chajja / m²</span>
                    <input
                      type="number"
                      value={params.chajjaRatePerM2 ?? 1850}
                      onChange={(e) =>
                        updateParam('chajjaRatePerM2', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Toilet dado / m²</span>
                    <input
                      type="number"
                      value={params.dadoRatePerM2 ?? 850}
                      onChange={(e) =>
                        updateParam('dadoRatePerM2', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Kitchen counter / m</span>
                    <input
                      type="number"
                      value={params.kitchenCounterRatePerM ?? 5500}
                      onChange={(e) =>
                        updateParam('kitchenCounterRatePerM', Number(e.target.value) || 0)
                      }
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                </div>
              </div>
            </div>
          )}

          {step === 'takeoff' && (
            <div className="space-y-4">
              {/* Step 4 Sub-navigation: Sheet BOQ vs Order Quantities vs Combined Plan Report */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex flex-wrap rounded-lg p-0.5 bg-zinc-900 border border-white/[0.08] max-w-full">
                  <button
                    onClick={() => setTakeoffSubTab('boq')}
                    className={`px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors ${takeoffSubTab === 'boq'
                      ? 'bg-zinc-800 text-zinc-100'
                      : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                  >
                    Sheet BOQ & openings
                  </button>
                  <button
                    onClick={() => setTakeoffSubTab('orders')}
                    className={`px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors inline-flex items-center gap-1 ${takeoffSubTab === 'orders'
                      ? 'bg-zinc-800 text-zinc-100'
                      : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                  >
                    <PackageCheck className="w-3.5 h-3.5" />
                    <span>Order quantities</span>
                  </button>
                  <button
                    onClick={() => setTakeoffSubTab('combined')}
                    className={`px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors inline-flex items-center gap-1 ${takeoffSubTab === 'combined'
                      ? 'bg-amber-400 text-zinc-950'
                      : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5" />
                    <span>Combined plan ({allSheetRecords.length})</span>
                  </button>
                </div>
              </div>

              {takeoffSubTab === 'boq' && (
                <>
                  {/* Civil Bill of Quantities */}
                  <div className="rounded-xl border border-white/[0.08] bg-zinc-900/50 overflow-hidden">
                    <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center justify-between">
                      <div>
                        <span className="text-xs font-medium text-zinc-200">
                          Sheet BOQ — {activeSheetName}
                        </span>
                      </div>
                      <span className="text-xs font-semibold text-amber-400 tabular-nums">
                        {params.currency}
                        {summary.totalCost.toLocaleString()}
                      </span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[400px] text-xs tabular-nums">
                        <thead className="text-zinc-400 border-b border-white/[0.06] text-left">
                          <tr>
                            <th className="py-2 px-3 font-normal">Work item</th>
                            <th className="py-2 px-2 font-normal text-right">Qty</th>
                            <th className="py-2 px-3 font-normal text-right">Amount</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/[0.05]">
                          <tr>
                            <td className="py-2 px-3 text-zinc-200">
                              Masonry ({summary.totalBlocksRequired.toLocaleString()} units)
                            </td>
                            <td className="py-2 px-2 text-right text-zinc-300">
                              {summary.totalMasonryVolumeM3.toFixed(2)} m³
                            </td>
                            <td className="py-2 px-3 text-right text-zinc-100">
                              {params.currency}
                              {Math.round(
                                summary.totalMasonryVolumeM3 * params.masonryRatePerM3
                              ).toLocaleString()}
                            </td>
                          </tr>
                          <tr>
                            <td className="py-2 px-3 text-zinc-200">Internal & ceiling plaster</td>
                            <td className="py-2 px-2 text-right text-zinc-300">
                              {summary.internalPlasterAreaM2.toFixed(1)} m²
                            </td>
                            <td className="py-2 px-3 text-right text-zinc-100">
                              {params.currency}
                              {Math.round(
                                summary.internalPlasterAreaM2 * params.plasterRatePerM2
                              ).toLocaleString()}
                            </td>
                          </tr>
                          <tr>
                            <td className="py-2 px-3 text-zinc-200">External sand-faced plaster</td>
                            <td className="py-2 px-2 text-right text-zinc-300">
                              {summary.externalPlasterAreaM2.toFixed(1)} m²
                            </td>
                            <td className="py-2 px-3 text-right text-zinc-100">
                              {params.currency}
                              {Math.round(
                                summary.externalPlasterAreaM2 * params.plasterRatePerM2
                              ).toLocaleString()}
                            </td>
                          </tr>
                          <tr>
                            <td className="py-2 px-3 text-zinc-200">Interior & exterior paint</td>
                            <td className="py-2 px-2 text-right text-zinc-300">
                              {(
                                summary.internalPlasterAreaM2 + summary.externalPlasterAreaM2
                              ).toFixed(1)}{' '}
                              m²
                            </td>
                            <td className="py-2 px-3 text-right text-zinc-100">
                              {params.currency}
                              {Math.round(
                                (summary.internalPlasterAreaM2 + summary.externalPlasterAreaM2) *
                                params.paintRatePerM2
                              ).toLocaleString()}
                            </td>
                          </tr>
                          {summary.flooringBreakdown.map((fb) => (
                            <tr key={fb.finish}>
                              <td className="py-2 px-3 text-zinc-200">
                                Flooring — {fb.label} ({params.currency}
                                {fb.ratePerM2}/m²)
                              </td>
                              <td className="py-2 px-2 text-right text-zinc-300">
                                {fb.areaM2.toFixed(1)} m²
                              </td>
                              <td className="py-2 px-3 text-right text-zinc-100">
                                {params.currency}
                                {fb.amount.toLocaleString()}
                              </td>
                            </tr>
                          ))}
                          {summary.totalSkirtingLengthM > 0 && (
                            <tr>
                              <td className="py-2 px-3 text-zinc-200">
                                Floor skirting ({params.currency}
                                {params.skirtingRatePerM ?? 180}/m)
                              </td>
                              <td className="py-2 px-2 text-right text-zinc-300">
                                {summary.totalSkirtingLengthM.toFixed(1)} m
                              </td>
                              <td className="py-2 px-3 text-right text-zinc-100">
                                {params.currency}
                                {summary.skirtingCost.toLocaleString()}
                              </td>
                            </tr>
                          )}
                          {summary.railingLengthM > 0 && (
                            <tr>
                              <td className="py-2 px-3 text-zinc-200">
                                Glass / SS balustrade railing ({params.railingHeightM || 1.15}m ht)
                              </td>
                              <td className="py-2 px-2 text-right text-zinc-300">
                                {summary.railingLengthM.toFixed(2)} m
                              </td>
                              <td className="py-2 px-3 text-right text-zinc-100">
                                {params.currency}
                                {summary.railingCost.toLocaleString()}
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Itemized Door & Window Schedule in BOQ */}
                  <div className="rounded-xl border border-white/[0.08] bg-zinc-900/50 overflow-hidden">
                    <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center justify-between">
                      <span className="text-xs font-medium text-zinc-200">
                        Door & window schedule ({summary.openingSchedule.length} types ·{' '}
                        {summary.doorsCount} doors, {summary.windowsCount} windows,{' '}
                        {summary.ventilatorsCount} vent.)
                      </span>
                      <span className="text-xs font-mono text-zinc-200 tabular-nums">
                        {params.currency}
                        {summary.openingsCost.toLocaleString()}
                      </span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[400px] text-xs tabular-nums">
                        <thead className="text-zinc-400 border-b border-white/[0.06] text-left">
                          <tr>
                            <th className="py-2 px-3 font-normal">Mark & type</th>
                            <th className="py-2 px-2 font-normal">Size (W × H)</th>
                            <th className="py-2 px-2 font-normal text-right">Nos</th>
                            <th className="py-2 px-2 font-normal text-right">Area</th>
                            <th className="py-2 px-3 font-normal text-right">Amount</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/[0.05]">
                          {summary.openingSchedule.map((op) => (
                            <tr key={op.id}>
                              <td className="py-2 px-3 text-zinc-200">
                                <span className="font-mono font-medium text-amber-300 mr-1.5">
                                  {op.mark}
                                </span>
                                <span className="text-zinc-400">
                                  {formatOpeningTypeLabel(op.type)}
                                </span>
                              </td>
                              <td className="py-2 px-2 text-zinc-300 font-mono">{op.sizeLabel}</td>
                              <td className="py-2 px-2 text-right text-zinc-100 font-medium">
                                {op.count}
                              </td>
                              <td className="py-2 px-2 text-right text-zinc-300">
                                {op.totalAreaM2.toFixed(2)} m²
                              </td>
                              <td className="py-2 px-3 text-right text-zinc-100">
                                {params.currency}
                                {op.amount.toLocaleString()}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {(columns.length > 0 || summary.ancillarySchedules.length > 0) && (
                    <div className="rounded-xl border border-white/[0.08] bg-zinc-900/50 overflow-hidden">
                      <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center justify-between">
                        <span className="text-xs font-medium text-zinc-200">
                          Wet-area, facade & ancillary finishes (toggled in Sheet BOQ)
                        </span>
                        <span className="text-xs font-mono text-zinc-200 tabular-nums">
                          {params.currency}
                          {summary.ancillaryCost.toLocaleString()}
                        </span>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full min-w-[420px] text-xs tabular-nums">
                          <thead className="text-zinc-400 border-b border-white/[0.06] text-left">
                            <tr>
                              <th className="py-2 px-3 font-normal">Component</th>
                              <th className="py-2 px-2 font-normal text-right">Measured QTO</th>
                              <th className="py-2 px-3 font-normal text-right">Amount</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-white/[0.05]">
                            {summary.ancillarySchedules.map((row) => {
                              const overlayKey =
                                row.id === 'sunken_wp'
                                  ? 'sunkSlabs'
                                  : row.id === 'chajja'
                                  ? 'projections'
                                  : row.id === 'staircase'
                                  ? 'stairs'
                                  : row.id === 'shaft_plaster'
                                  ? 'voids'
                                  : null;
                              return (
                                <tr
                                  key={row.id}
                                  onMouseEnter={() => overlayKey && setHoveredOverlayKey(overlayKey)}
                                  onMouseLeave={() => overlayKey && setHoveredOverlayKey(null)}
                                  onClick={() =>
                                    overlayKey &&
                                    setOverlayOverride((prev) => ({ ...prev, [overlayKey]: true }))
                                  }
                                  className="hover:bg-zinc-800/50 cursor-pointer transition-colors"
                                >
                                  <td className="py-2 px-3 text-zinc-200">
                                    <label
                                      className="inline-flex items-center gap-2 cursor-pointer"
                                      onClick={(e) => e.stopPropagation()}
                                    >
                                      <input
                                        type="checkbox"
                                        checked={row.included}
                                        onChange={(e) =>
                                          updateParam(row.toggleKey, e.target.checked as any)
                                        }
                                        className="rounded border-white/20 bg-zinc-950 accent-amber-400"
                                      />
                                      <span className={row.included ? 'text-zinc-200' : 'text-zinc-500 line-through'}>
                                        {row.label}
                                      </span>
                                    </label>
                                  </td>
                                  <td className="py-2 px-2 text-right text-zinc-300">
                                    {row.countLabel} · {row.qtyLabel}
                                  </td>
                                  <td className="py-2 px-3 text-right text-zinc-100">
                                    {row.included ? (
                                      `${params.currency}${row.amount.toLocaleString()}`
                                    ) : (
                                      <span className="text-zinc-500">Excluded</span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                            {columns.length > 0 && (
                              <tr
                                onMouseEnter={() => setHoveredOverlayKey('columns')}
                                onMouseLeave={() => setHoveredOverlayKey(null)}
                                onClick={() =>
                                  setOverlayOverride((prev) => ({ ...prev, columns: true }))
                                }
                                className="hover:bg-zinc-800/50 cursor-pointer transition-colors"
                              >
                                <td className="py-2 px-3 text-zinc-400">
                                  RCC columns (structural takeoff reference)
                                </td>
                                <td className="py-2 px-2 text-right text-zinc-400">
                                  {columns.length} cols ({columns.reduce((a, c) => a + c.areaM2, 0).toFixed(2)} m²)
                                </td>
                                <td className="py-2 px-3 text-right text-zinc-500">
                                  {columns.reduce((a, c) => a + c.volumeM3, 0).toFixed(2)} m³ · Structural BOQ
                                </td>
                              </tr>
                            )}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* Estimator Notes */}
                  <div className="p-3.5 rounded-xl bg-zinc-900/50 border border-white/[0.08] space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-zinc-200">
                        Estimator notes ({activeSheetName})
                      </span>
                      <span className="text-[11px] text-zinc-500">Saved with sheet & CSV</span>
                    </div>
                    <textarea
                      rows={2}
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      placeholder="Add assumptions, finish specs, exclusions, or revision remarks for this sheet..."
                      className="w-full bg-zinc-950 text-xs text-zinc-100 placeholder-zinc-500 rounded-lg px-3 py-2 border border-white/[0.08] focus:outline-none focus:border-amber-400"
                    />
                  </div>

                  {/* Audit Checks */}
                  <div className="space-y-2">
                    <h3 className="text-xs font-medium text-zinc-300">Verification checks</h3>
                    {auditChecks.map((c, idx) => (
                      <div
                        key={idx}
                        className="p-3 rounded-xl bg-zinc-900/50 border border-white/[0.08] flex items-start gap-2.5 text-xs"
                      >
                        {c.ok ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                        ) : (
                          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                        )}
                        <div>
                          <div className="text-zinc-200 font-medium">{c.title}</div>
                          <div className="text-zinc-400 text-[11px] mt-0.5 tabular-nums">
                            {c.detail}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {takeoffSubTab === 'orders' && (
                <div className="rounded-xl border border-white/[0.08] bg-zinc-900/50 overflow-hidden">
                  <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center justify-between">
                    <div>
                      <span className="text-xs font-medium text-zinc-200">
                        Material procurement order quantities ({activeSheetName})
                      </span>
                      <p className="text-[11px] text-zinc-400">
                        Commercial order units including standard wastage & IS 2250 mix factors
                      </p>
                    </div>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[400px] text-xs tabular-nums">
                      <thead className="text-zinc-400 border-b border-white/[0.06] text-left">
                        <tr>
                          <th className="py-2 px-3 font-normal">Material</th>
                          <th className="py-2 px-2 font-normal text-right">Net takeoff</th>
                          <th className="py-2 px-3 font-normal text-right">Order quantity</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/[0.05]">
                        {summary.orderQuantities.map((ord) => (
                          <tr key={ord.id}>
                            <td className="py-2.5 px-3">
                              <div className="text-zinc-100 font-medium">{ord.item}</div>
                              <div className="text-[11px] text-zinc-400">{ord.specification}</div>
                            </td>
                            <td className="py-2.5 px-2 text-right text-zinc-400 font-mono">
                              {ord.netQuantity} {ord.netUnit}
                            </td>
                            <td className="py-2.5 px-3 text-right">
                              <div className="text-amber-300 font-semibold font-mono">
                                {ord.orderQuantity.toLocaleString()}
                              </div>
                              <div className="text-[11px] text-zinc-300">{ord.commercialUnit}</div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {takeoffSubTab === 'combined' && (
                <div className="space-y-4">
                  <div className="p-3.5 rounded-xl bg-zinc-900/60 border border-white/[0.08] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div>
                      <h3 className="text-xs font-medium text-zinc-100">
                        Combined whole-plan report ({allSheetRecords.length} sheet
                        {allSheetRecords.length === 1 ? '' : 's'})
                      </h3>
                      <p className="text-[11px] text-zinc-400 mt-0.5">
                        Aggregates every sheet estimate saved in this plan into one consolidated takeoff
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        onClick={handleScanAllFloorSheets}
                        className="inline-flex items-center justify-center gap-1.5 min-h-[38px] sm:min-h-0 px-3 py-1.5 rounded-lg text-xs font-medium bg-zinc-800 hover:bg-zinc-700 text-zinc-100 border border-white/[0.1]"
                      >
                        <Scan className="w-3.5 h-3.5" />
                        <span>Scan all floor sheets</span>
                      </button>
                      <button
                        onClick={() => handleExportCsv(true)}
                        className="inline-flex items-center justify-center gap-1.5 min-h-[38px] sm:min-h-0 px-3 py-1.5 rounded-lg text-xs font-medium bg-amber-400 hover:bg-amber-300 text-zinc-950"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Export combined CSV</span>
                      </button>
                    </div>
                  </div>

                  {/* Sheet-by-Sheet & Multi-Floor Building Stack Breakdown */}
                  {buildingStack && (
                    <div className="p-3.5 rounded-xl bg-zinc-900/50 border border-white/[0.08] space-y-2">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-zinc-200">
                          3D Building stack ({buildingStack.sourceSheetName})
                        </span>
                        <span className="text-[11px] text-sky-300 font-mono tabular-nums">
                          Plinth {buildingStack.plinthHeightM.toFixed(2)}m · Typical{' '}
                          {buildingStack.typicalStoreyHeightM.toFixed(2)}m · Beam{' '}
                          {buildingStack.beamDepthM.toFixed(2)}m · Clear{' '}
                          {buildingStack.clearTypicalHeightM.toFixed(2)}m
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {buildingStack.levels.map((lvl, idx) => (
                          <span
                            key={`${lvl.elevationM}_${idx}`}
                            className="px-2 py-0.5 rounded bg-zinc-950 border border-white/[0.06] text-[11px] font-mono text-zinc-300 tabular-nums"
                          >
                            +{lvl.elevationM.toFixed(2)}m ({lvl.kind})
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="rounded-xl border border-white/[0.08] bg-zinc-900/50 overflow-hidden">
                    <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center justify-between">
                      <span className="text-xs font-medium text-zinc-200">
                        Breakdown by sheet ({combinedReport.totalFloorsCount} total floors)
                      </span>
                      <span className="text-xs font-semibold text-amber-400 tabular-nums">
                        Grand total: {params.currency}
                        {combinedReport.totalCost.toLocaleString()}
                      </span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[460px] text-xs tabular-nums">
                        <thead className="text-zinc-400 border-b border-white/[0.06] text-left">
                          <tr>
                            <th className="py-2 px-3 font-normal">Sheet name</th>
                            <th className="py-2 px-2 font-normal text-center">Floors</th>
                            <th className="py-2 px-2 font-normal text-right">Masonry</th>
                            <th className="py-2 px-2 font-normal text-right">Flooring</th>
                            <th className="py-2 px-3 font-normal text-right">Rolled cost</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/[0.05]">
                          {allSheetRecords.map((rec) => {
                            const mult = Math.max(1, Math.round(rec.floorMultiplier ?? 1));
                            const rolledMasonry = (rec.summary.totalMasonryVolumeM3 || 0) * mult;
                            const rolledFloor = (rec.summary.totalFlooringAreaM2 || 0) * mult;
                            const rolledCost = (rec.summary.totalCost || 0) * mult;
                            const isCurrent = rec.sheetId === activeSheetId;
                            return (
                              <tr key={rec.sheetId}>
                                <td className="py-2 px-3">
                                  <div className="text-zinc-100 font-medium">{rec.sheetName}</div>
                                  <div className="text-[11px] text-zinc-400">
                                    {(rec.parameters.floorHeightM || 3).toFixed(2)}m storey ·{' '}
                                    {(rec.parameters.beamDepthM ?? 0).toFixed(2)}m beam
                                  </div>
                                </td>
                                <td className="py-2 px-2 text-center">
                                  <input
                                    type="number"
                                    min={1}
                                    max={50}
                                    aria-label={`Floor multiplier for ${rec.sheetName}`}
                                    value={mult}
                                    onChange={(e) => {
                                      const nextMult = Math.max(1, parseInt(e.target.value, 10) || 1);
                                      if (isCurrent) {
                                        setFloorMultiplier(nextMult);
                                      } else {
                                        setBySheet((prev) => ({
                                          ...prev,
                                          [rec.sheetId]: { ...rec, floorMultiplier: nextMult },
                                        }));
                                      }
                                    }}
                                    className="w-12 bg-zinc-950 text-center text-zinc-100 px-1 py-0.5 rounded border border-white/[0.08]"
                                  />
                                </td>
                                <td className="py-2 px-2 text-right text-zinc-300">
                                  {rolledMasonry.toFixed(1)} m³
                                </td>
                                <td className="py-2 px-2 text-right text-zinc-300">
                                  {rolledFloor.toFixed(1)} m²
                                </td>
                                <td className="py-2 px-3 text-right text-zinc-100 font-medium">
                                  {params.currency}
                                  {rolledCost.toLocaleString()}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Combined Procurement Rollup */}
                  <div className="rounded-xl border border-white/[0.08] bg-zinc-900/50 overflow-hidden">
                    <div className="px-3.5 py-2 border-b border-white/[0.08] text-xs font-medium text-zinc-200">
                      Consolidated plan order quantities
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[360px] text-xs tabular-nums">
                        <tbody className="divide-y divide-white/[0.05]">
                          {combinedReport.orders.map((ord, i) => (
                            <tr key={i}>
                              <td className="py-2 px-3 text-zinc-200">{ord.item}</td>
                              <td className="py-2 px-3 text-right">
                                <span className="text-amber-300 font-semibold font-mono mr-1.5">
                                  {ord.orderQuantity.toLocaleString()}
                                </span>
                                <span className="text-[11px] text-zinc-400">
                                  {ord.commercialUnit}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      }
      footer={
        <>
          <span className="text-zinc-400 tabular-nums truncate min-w-0">
            {activeSheetName} · {activeRoomsCount} rooms · {summary.doorsCount}D/{summary.windowsCount}W
          </span>
          {step !== 'takeoff' ? (
            <button
              onClick={() =>
                setStep(
                  step === 'scope' ? 'elements' : step === 'elements' ? 'specs' : 'takeoff'
                )
              }
              className="inline-flex items-center gap-1.5 min-h-[38px] sm:min-h-0 px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-100 border border-white/[0.08] shrink-0"
            >
              <span>Next step</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          ) : (
            <button
              onClick={handleSave}
              disabled={isSaving}
              className="inline-flex items-center gap-1.5 min-h-[38px] sm:min-h-0 px-3 py-1.5 rounded-lg bg-zinc-100 hover:bg-white text-zinc-950 font-medium shrink-0 disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              <span>Save sheet & version</span>
            </button>
          )}
        </>
      }
    />
  );
};
