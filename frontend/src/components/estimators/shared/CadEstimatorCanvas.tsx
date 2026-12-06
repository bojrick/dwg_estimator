import React, {
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback,
  forwardRef,
  useImperativeHandle,
} from 'react';
import {
  Layers,
  GitCompare,
  Ruler,
  ZoomIn,
  ZoomOut,
  Maximize2,
  Eye,
  EyeOff,
  X,
  Check,
  Undo2,
  Crosshair,
} from 'lucide-react';
import { cropRawDataToSheet } from '../../SheetSelectorModal';
import { RevisionOverlayPopover } from './RevisionOverlayPopover';
import {
  CalibrationUnit,
  computeScaleToMFromTwoPoints,
  isRasterRawData,
  useRasterBackdropImage,
} from './rasterCalibration';
import {
  OverlayAlignMode,
  OverlayColorMode,
  OverlayTransform,
  SiblingPlanOption,
  applyOverlayTransform,
  collectOverlaySnapPoints,
  computeDefaultOverlayTransform,
  computeOnePointTransform,
  computeTwoPointSimilarityTransform,
  drawRevisionOverlayEntities,
  IDENTITY_OVERLAY_TRANSFORM,
  invertOverlayTransform,
} from './revisionOverlay';

export interface WorldBBox {
  min_x: number;
  min_y: number;
  max_x: number;
  max_y: number;
  width?: number;
  height?: number;
}

export interface PolygonPickResult {
  points: [number, number][];
  areaM2: number;
  perimeterM: number;
  bbox: WorldBBox;
}

export interface CadEstimatorCanvasHandle {
  captureCanvasPng: () => string | null;
}

export interface CadEstimatorCanvasProps {
  rawData: any; // Active cropped raw data (already cropped or full)
  fullRawData?: any;
  sheets?: any[];
  activeSheetId: string;
  onSelectSheetId: (sheetId: string) => void;
  siblingPlans?: SiblingPlanOption[];
  onLoadSiblingPlanRaw?: (planId: number) => Promise<any>;
  onCalibrateScale?: (scaleToM: number, applyAllSheets: boolean) => Promise<void> | void;
  shareToken?: string;
  highlightedLayers?: string[];
  highlightedMark?: string | null;
  layoutBox?: WorldBBox | null;
  boxSelectLabel?: string | null; // When non-null, canvas enters box-select mode
  onBoxSelected?: (bbox: WorldBBox) => void;
  onCancelExternalTool?: () => void;
  twoPointPickLabel?: string | null; // When non-null, canvas enters 2-point span pick mode
  polygonPickLabel?: string | null; // When non-null, canvas enters OSNAP polygon pick mode
  polygonPickVariant?: 'add' | 'subtract'; // Visual variant ('add' amber, 'subtract' rose)
  polylinePickLabel?: string | null; // When non-null, canvas enters OSNAP multi-segment polyline pick mode
  polylinePickColor?: string; // Stroke & accent color for polyline pick mode (default '#f59e0b')
  countPickLabel?: string | null; // When non-null, canvas enters continuous point-and-click count mode
  countPickCount?: number; // Live item count displayed in floating count HUD
  countPickColor?: string; // Pin & HUD accent color for count mode (default '#f59e0b')
  singlePointPickLabel?: string | null; // When non-null, canvas displays banner and routes click to onClickWorld
  onTwoPointPicked?: (distMeters: number, p1: [number, number], p2: [number, number]) => void;
  onPolygonPicked?: (result: PolygonPickResult) => boolean | void;
  onPolylinePicked?: (result: PolylinePickResult) => boolean | void;
  onCountClickWorld?: (wx: number, wy: number, hitRadiusWorld: number) => void;
  onCountUndo?: () => void;
  onClickWorld?: (wx: number, wy: number) => boolean | void;
  renderCustomOverlay?: (
    ctx: CanvasRenderingContext2D,
    worldToScreen: (wx: number, wy: number) => [number, number],
    zoom: number
  ) => void;
  hiddenLayersExternal?: Set<string>;
  onChangeHiddenLayers?: (hidden: Set<string>) => void;
}

type MeasureMode = 'off' | 'distance' | 'area';

function polygonAreaWorld(pts: [number, number][]): number {
  if (pts.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    sum += x1 * y2 - x2 * y1;
  }
  return Math.abs(sum) * 0.5;
}

/**
 * Compute world bounding box, area (m²), and closed perimeter (m) for a polygon.
 */
export function computePolygonMetrics(
  pts: [number, number][],
  scaleToM: number
): { areaM2: number; perimeterM: number; bbox: WorldBBox } {
  if (pts.length === 0) {
    return {
      areaM2: 0,
      perimeterM: 0,
      bbox: { min_x: 0, min_y: 0, max_x: 0, max_y: 0, width: 0, height: 0 },
    };
  }
  let min_x = Infinity;
  let min_y = Infinity;
  let max_x = -Infinity;
  let max_y = -Infinity;
  for (const [x, y] of pts) {
    if (x < min_x) min_x = x;
    if (y < min_y) min_y = y;
    if (x > max_x) max_x = x;
    if (y > max_y) max_y = y;
  }
  const bbox: WorldBBox = {
    min_x,
    min_y,
    max_x,
    max_y,
    width: max_x - min_x,
    height: max_y - min_y,
  };
  if (pts.length < 3) {
    return { areaM2: 0, perimeterM: 0, bbox };
  }
  const areaM2 = polygonAreaWorld(pts) * scaleToM * scaleToM;
  let perimWorld = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    perimWorld += Math.hypot(x2 - x1, y2 - y1);
  }
  return { areaM2, perimeterM: perimWorld * scaleToM, bbox };
}

/**
 * Compute net room area (m²) after subtracting polygon hole cutouts, clamped at 0.
 */
export function computeNetRoomAreaM2(
  grossAreaM2: number,
  holes: [number, number][][],
  scaleToM: number
): number {
  const deducted = holes.reduce(
    (sum, h) => sum + computePolygonMetrics(h, scaleToM).areaM2,
    0
  );
  return Math.max(0, grossAreaM2 - deducted);
}

export interface TracedLinearRun {
  id: string;
  category: string;
  points: [number, number][];
  lengthM: number;
  color: string;
}

export interface PolylinePickResult {
  points: [number, number][];
  totalLengthM: number;
  segmentLengthsM: number[];
}

/**
 * Compute cumulative and per-segment lengths (m) for a multi-vertex polyline.
 */
export function computePolylineMetrics(
  pts: [number, number][],
  scaleToM: number
): { totalLengthM: number; segmentLengthsM: number[] } {
  if (pts.length < 2) return { totalLengthM: 0, segmentLengthsM: [] };
  const segmentLengthsM: number[] = [];
  let totalLengthM = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const seg = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) * scaleToM;
    segmentLengthsM.push(seg);
    totalLengthM += seg;
  }
  return { totalLengthM, segmentLengthsM };
}

/**
 * Render persisted traced linear runs onto a CAD canvas overlay with endpoint ticks and length tags.
 */
export function drawTracedLinearRuns(
  ctx: CanvasRenderingContext2D,
  worldToScreen: (wx: number, wy: number) => [number, number],
  _zoom: number,
  runs: TracedLinearRun[]
): void {
  if (!runs || runs.length === 0) return;
  for (const run of runs) {
    if (!run.points || run.points.length < 2) continue;
    const screenPts = run.points.map(([wx, wy]) => worldToScreen(wx, wy));
    ctx.save();
    ctx.strokeStyle = run.color || '#f59e0b';
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    screenPts.forEach(([sx, sy], idx) => {
      if (idx === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    });
    ctx.stroke();

    // Perpendicular endpoint ticks
    const drawTick = (a: [number, number], b: [number, number]) => {
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 1) return;
      const nx = (-dy / len) * 5;
      const ny = (dx / len) * 5;
      ctx.beginPath();
      ctx.moveTo(a[0] - nx, a[1] - ny);
      ctx.lineTo(a[0] + nx, a[1] + ny);
      ctx.stroke();
    };
    drawTick(screenPts[0], screenPts[1]);
    drawTick(screenPts[screenPts.length - 1], screenPts[screenPts.length - 2]);

    // Vertex dots
    ctx.fillStyle = run.color || '#f59e0b';
    for (const [sx, sy] of screenPts) {
      ctx.beginPath();
      ctx.arc(sx, sy, 3, 0, Math.PI * 2);
      ctx.fill();
    }

    // Midpoint total length badge on the longest segment when zoomed in
    let bestLen = 0;
    let bestMid: [number, number] | null = null;
    for (let i = 0; i < screenPts.length - 1; i++) {
      const slen = Math.hypot(
        screenPts[i + 1][0] - screenPts[i][0],
        screenPts[i + 1][1] - screenPts[i][1]
      );
      if (slen > bestLen) {
        bestLen = slen;
        bestMid = [
          (screenPts[i][0] + screenPts[i + 1][0]) * 0.5,
          (screenPts[i][1] + screenPts[i + 1][1]) * 0.5,
        ];
      }
    }
    if (bestMid && bestLen >= 42) {
      const label = `${run.lengthM.toFixed(1)}m`;
      ctx.font = '600 10px ui-monospace, SFMono-Regular, monospace';
      const tw = ctx.measureText(label).width + 10;
      const bx = bestMid[0] - tw / 2;
      const by = bestMid[1] - 9;
      ctx.fillStyle = 'rgba(24, 24, 27, 0.88)';
      ctx.fillRect(bx, by, tw, 18);
      ctx.strokeStyle = run.color || '#f59e0b';
      ctx.lineWidth = 1;
      ctx.strokeRect(bx, by, tw, 18);
      ctx.fillStyle = '#f4f4f5';
      ctx.fillText(label, bx + 5, by + 12.5);
    }
    ctx.restore();
  }
}

/**
 * Toggle a symbol count pin at (wx, wy): removes closest pin within hitRadiusWorld, else appends.
 */
export function toggleCountPin(
  coords: [number, number][],
  wx: number,
  wy: number,
  hitRadiusWorld: number
): { nextCoords: [number, number][]; action: 'added' | 'removed'; removedIndex?: number } {
  let bestIdx = -1;
  let bestDist = hitRadiusWorld;
  for (let i = 0; i < coords.length; i++) {
    const d = Math.hypot(coords[i][0] - wx, coords[i][1] - wy);
    if (d <= bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0) {
    return {
      nextCoords: coords.filter((_, idx) => idx !== bestIdx),
      action: 'removed',
      removedIndex: bestIdx,
    };
  }
  return {
    nextCoords: [...coords, [wx, wy]],
    action: 'added',
  };
}

/**
 * Render numbered, color-coded circular pin badges on a CAD canvas overlay.
 */
export function drawCountPins(
  ctx: CanvasRenderingContext2D,
  worldToScreen: (wx: number, wy: number) => [number, number],
  coords: [number, number][],
  color: string,
  isActive = false
): void {
  if (!coords || coords.length === 0) return;
  ctx.save();
  const r = isActive ? 10 : 8.5;
  ctx.font = `700 ${isActive ? 10 : 9}px ui-monospace, SFMono-Regular, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < coords.length; i++) {
    const [sx, sy] = worldToScreen(coords[i][0], coords[i][1]);
    if (isActive) {
      ctx.beginPath();
      ctx.arc(sx, sy, r + 3.5, 0, Math.PI * 2);
      ctx.strokeStyle = `${color}88`;
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = '#09090b';
    ctx.lineWidth = 1.8;
    ctx.stroke();
    ctx.fillStyle = '#09090b';
    ctx.fillText(String(i + 1), sx, sy + 0.5);
  }
  ctx.restore();
}

function isExactCadMark(raw: string, targetUpper: string): boolean {
  if (!raw || !targetUpper) return false;
  const clean = raw.trim().toUpperCase();
  if (clean === targetUpper) return true;
  const escaped = targetUpper.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(^|[^A-Z0-9\\-_'])(${escaped})([^A-Z0-9\\-_']|$)`);
  return regex.test(clean);
}

export const CadEstimatorCanvas = forwardRef<CadEstimatorCanvasHandle, CadEstimatorCanvasProps>(
  (
    {
      rawData,
      fullRawData,
      sheets = [],
      activeSheetId,
      onSelectSheetId,
      siblingPlans = [],
      onLoadSiblingPlanRaw,
      onCalibrateScale,
      shareToken,
      highlightedLayers = [],
      highlightedMark = null,
      layoutBox = null,
      boxSelectLabel = null,
      onBoxSelected,
      onCancelExternalTool,
      twoPointPickLabel = null,
      polygonPickLabel = null,
      polygonPickVariant = 'add',
      polylinePickLabel = null,
      polylinePickColor = '#f59e0b',
      countPickLabel = null,
      countPickCount = 0,
      countPickColor = '#f59e0b',
      singlePointPickLabel = null,
      onTwoPointPicked,
      onPolygonPicked,
      onPolylinePicked,
      onCountClickWorld,
      onCountUndo,
      onClickWorld,
      renderCustomOverlay,
      hiddenLayersExternal,
      onChangeHiddenLayers,
    },
    ref
  ) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useImperativeHandle(
    ref,
    () => ({
      captureCanvasPng: () => {
        const c = canvasRef.current;
        if (!c || c.clientWidth === 0 || c.clientHeight === 0 || c.width === 0 || c.height === 0) {
          return null;
        }
        try {
          return c.toDataURL('image/png');
        } catch {
          return null;
        }
      },
    }),
    []
  );

  const [canvasSize, setCanvasSize] = useState<{ w: number; h: number }>({ w: 720, h: 520 });
  const [viewCenter, setViewCenter] = useState<[number, number]>([0, 0]);
  const [zoom, setZoom] = useState<number>(1);

  // Layer visibility state
  const [internalHiddenLayers, setInternalHiddenLayers] = useState<Set<string>>(new Set());
  const hiddenLayers = hiddenLayersExternal ?? internalHiddenLayers;
  const setHiddenLayers = useCallback(
    (updater: (prev: Set<string>) => Set<string>) => {
      const next = updater(hiddenLayers);
      if (onChangeHiddenLayers) onChangeHiddenLayers(next);
      else setInternalHiddenLayers(next);
    },
    [hiddenLayers, onChangeHiddenLayers]
  );
  const [showLayerPanel, setShowLayerPanel] = useState(false);
  const [layerFilter, setLayerFilter] = useState('');

  // Revision Overlay (Rev A vs Rev B) read-only comparison state
  const [showComparePopover, setShowComparePopover] = useState(false);
  const [compareSourceKind, setCompareSourceKind] = useState<'sheet' | 'plan'>('sheet');
  const [compareSourceId, setCompareSourceId] = useState<string | null>(null);
  const [compareRaw, setCompareRaw] = useState<any>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [compareColorMode, setCompareColorMode] = useState<OverlayColorMode>('diff');
  const [compareOpacity, setCompareOpacity] = useState<number>(0.75);
  const [compareAlignMode, setCompareAlignMode] = useState<OverlayAlignMode>('auto');
  const [manualTransform, setManualTransform] = useState<OverlayTransform | null>(null);
  const [alignStep, setAlignStep] = useState<0 | 1 | 2 | 3 | 4>(0);
  const [alignPts, setAlignPts] = useState<{
    base1?: [number, number];
    ov1Raw?: [number, number];
    base2?: [number, number];
  }>({});
  const planRawCacheRef = useRef<Map<number, any>>(new Map());

  const activeOverlayTransform = useMemo<OverlayTransform>(() => {
    if (!compareRaw) return IDENTITY_OVERLAY_TRANSFORM;
    if (compareAlignMode === 'manual' && manualTransform) return manualTransform;
    return computeDefaultOverlayTransform(
      rawData,
      compareRaw,
      compareAlignMode === 'manual' ? 'auto' : compareAlignMode
    );
  }, [rawData, compareRaw, compareAlignMode, manualTransform]);

  const clearCompareOverlay = useCallback(() => {
    setCompareSourceId(null);
    setCompareRaw(null);
    setCompareError(null);
    setCompareLoading(false);
    setCompareAlignMode('auto');
    setManualTransform(null);
    setAlignStep(0);
    setAlignPts({});
  }, []);

  const handleSelectCompareSheet = useCallback(
    (sheetId: string) => {
      const target = (sheets || []).find((s) => s.id === sheetId);
      const sourcePool = fullRawData || rawData;
      if (!target || !sourcePool) return;
      setCompareSourceKind('sheet');
      setCompareSourceId(sheetId);
      setCompareError(null);
      setCompareLoading(false);
      setCompareAlignMode('auto');
      setManualTransform(null);
      setAlignStep(0);
      setAlignPts({});
      setCompareRaw(cropRawDataToSheet(sourcePool, target));
    },
    [sheets, fullRawData, rawData]
  );

  const handleSelectComparePlan = useCallback(
    async (planId: number) => {
      if (!onLoadSiblingPlanRaw) return;
      setCompareSourceKind('plan');
      setCompareSourceId(String(planId));
      setCompareError(null);
      setCompareAlignMode('auto');
      setManualTransform(null);
      setAlignStep(0);
      setAlignPts({});
      const cached = planRawCacheRef.current.get(planId);
      if (cached) {
        setCompareRaw(cached);
        setCompareLoading(false);
        return;
      }
      setCompareLoading(true);
      try {
        const loaded = await onLoadSiblingPlanRaw(planId);
        if (!loaded) throw new Error('Comparison plan has no CAD geometry');
        planRawCacheRef.current.set(planId, loaded);
        setCompareRaw(loaded);
      } catch (err: any) {
        setCompareError(err?.message || 'Failed to load comparison plan');
        setCompareRaw(null);
      } finally {
        setCompareLoading(false);
      }
    },
    [onLoadSiblingPlanRaw]
  );

  // Clear sheet-based overlay if user switches onto the same sheet
  useEffect(() => {
    if (compareSourceKind === 'sheet' && compareSourceId === activeSheetId) {
      clearCompareOverlay();
    }
  }, [activeSheetId, compareSourceKind, compareSourceId, clearCompareOverlay]);

  // Built-in Measure state (matches OpenCadViewer)
  const [measureMode, setMeasureMode] = useState<MeasureMode>('off');
  const [measurePts, setMeasurePts] = useState<[number, number][]>([]);
  const [cursorWorld, setCursorWorld] = useState<[number, number] | null>(null);
  const [snapPt, setSnapPt] = useState<[number, number] | null>(null);

  // Raster blueprint backdrop & 2-point scale calibration state
  const rasterImg = useRasterBackdropImage(rawData, shareToken);
  const [calibrating, setCalibrating] = useState(false);
  const [calPts, setCalPts] = useState<[number, number][]>([]);
  const [calDistInput, setCalDistInput] = useState('3.0');
  const [calUnit, setCalUnit] = useState<CalibrationUnit>('m');
  const [calApplyAll, setCalApplyAll] = useState(true);
  const [calSaving, setCalSaving] = useState(false);

  useEffect(() => {
    setCalibrating(false);
    setCalPts([]);
  }, [activeSheetId]);

  // External 2-point, polygon, polyline & box-marquee state
  const [pickFirstPt, setPickFirstPt] = useState<[number, number] | null>(null);
  const [polygonPts, setPolygonPts] = useState<[number, number][]>([]);
  const [polylinePts, setPolylinePts] = useState<[number, number][]>([]);
  const [marquee, setMarquee] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);

  useEffect(() => {
    if (!twoPointPickLabel) setPickFirstPt(null);
  }, [twoPointPickLabel]);

  useEffect(() => {
    setPolygonPts([]);
  }, [polygonPickLabel]);

  useEffect(() => {
    setPolylinePts([]);
  }, [polylinePickLabel]);

  useEffect(() => {
    if (boxSelectLabel || twoPointPickLabel || polygonPickLabel || polylinePickLabel || countPickLabel) {
      setMeasureMode('off');
      setMeasurePts([]);
    }
  }, [boxSelectLabel, twoPointPickLabel, polygonPickLabel, polylinePickLabel, countPickLabel]);

  const unitScaleToM = Number(rawData?.scale_to_m) || 1.0;
  const isSubtractPoly = polygonPickVariant === 'subtract';

  const commitPolygon = useCallback(() => {
    if (!polygonPickLabel || !onPolygonPicked || polygonPts.length < 3) return;
    const { areaM2, perimeterM, bbox } = computePolygonMetrics(polygonPts, unitScaleToM);
    const res = onPolygonPicked({ points: polygonPts, areaM2, perimeterM, bbox });
    if (res !== false) {
      setPolygonPts([]);
    }
  }, [polygonPickLabel, onPolygonPicked, polygonPts, unitScaleToM]);

  const commitPolyline = useCallback(() => {
    if (!polylinePickLabel || !onPolylinePicked || polylinePts.length < 2) return;
    const { totalLengthM, segmentLengthsM } = computePolylineMetrics(polylinePts, unitScaleToM);
    const res = onPolylinePicked({ points: polylinePts, totalLengthM, segmentLengthsM });
    if (res !== false) {
      setPolylinePts([]);
    }
  }, [polylinePickLabel, onPolylinePicked, polylinePts, unitScaleToM]);

  useEffect(() => {
    if (!polygonPickLabel && !polylinePickLabel && !countPickLabel) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'Backspace') {
        e.preventDefault();
        if (polygonPickLabel) setPolygonPts((prev) => prev.slice(0, -1));
        else if (polylinePickLabel) setPolylinePts((prev) => prev.slice(0, -1));
        else if (countPickLabel) onCountUndo?.();
      } else if (e.key === 'Enter') {
        if (polygonPickLabel && polygonPts.length >= 3) {
          e.preventDefault();
          commitPolygon();
        } else if (polylinePickLabel && polylinePts.length >= 2) {
          e.preventDefault();
          commitPolyline();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setPolygonPts([]);
        setPolylinePts([]);
        onCancelExternalTool?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    polygonPickLabel,
    polylinePickLabel,
    countPickLabel,
    polygonPts.length,
    polylinePts.length,
    commitPolygon,
    commitPolyline,
    onCountUndo,
    onCancelExternalTool,
  ]);

  const layersList = useMemo<any[]>(() => {
    if (rawData?.layers && Array.isArray(rawData.layers) && rawData.layers.length > 0) {
      return rawData.layers;
    }
    const counts = new Map<string, { name: string; color: string; entity_count: number }>();
    const bump = (lname?: string, col?: string) => {
      const key = lname || '0';
      const cur = counts.get(key);
      if (cur) cur.entity_count++;
      else counts.set(key, { name: key, color: col || '#94a3b8', entity_count: 1 });
    };
    (rawData?.lines || []).forEach((e: any) => bump(e.layer, e.color));
    (rawData?.polylines || []).forEach((e: any) => bump(e.layer, e.color));
    (rawData?.arcs_circles || []).forEach((e: any) => bump(e.layer, e.color));
    (rawData?.texts || []).forEach((e: any) => bump(e.layer, e.color));
    return Array.from(counts.values()).sort((a, b) => b.entity_count - a.entity_count);
  }, [rawData]);

  const highlightedLayerSet = useMemo(
    () => new Set(highlightedLayers.map((l) => l.toUpperCase())),
    [highlightedLayers]
  );

  const isLayerVisible = useCallback(
    (layerName?: string) => !hiddenLayers.has(layerName || '0'),
    [hiddenLayers]
  );

  // Resize observer
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 20 && r.height > 20) {
        setCanvasSize({ w: Math.floor(r.width), h: Math.floor(r.height) });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const worldToScreen = useCallback(
    (wx: number, wy: number): [number, number] => [
      canvasSize.w / 2 + (wx - viewCenter[0]) * zoom,
      canvasSize.h / 2 - (wy - viewCenter[1]) * zoom,
    ],
    [canvasSize.w, canvasSize.h, viewCenter, zoom]
  );

  const screenToWorld = useCallback(
    (sx: number, sy: number): [number, number] => [
      viewCenter[0] + (sx - canvasSize.w / 2) / zoom,
      viewCenter[1] - (sy - canvasSize.h / 2) / zoom,
    ],
    [canvasSize.w, canvasSize.h, viewCenter, zoom]
  );

  const fitToView = useCallback(() => {
    const b = rawData?.bbox_raw || rawData?.bbox_full;
    if (!b) return;
    const bw = Math.max(b.width || Math.abs(b.max_x - b.min_x), 1e-3);
    const bh = Math.max(b.height || Math.abs(b.max_y - b.min_y), 1e-3);
    const pad = 28;
    const availW = Math.max(120, canvasSize.w - pad * 2);
    const availH = Math.max(120, canvasSize.h - pad * 2);
    const nextZoom = Math.max(1e-5, Math.min(availW / bw, availH / bh));
    setZoom(nextZoom);
    setViewCenter([(b.min_x + b.max_x) / 2, (b.min_y + b.max_y) / 2]);
  }, [rawData, canvasSize.w, canvasSize.h]);

  useEffect(() => {
    fitToView();
  }, [activeSheetId, rawData]);

  // OSNAP endpoint / midpoint / center finder for Measure & 2-point pick
  const findNearestSnap = useCallback(
    (wx: number, wy: number, isTouch = false): [number, number] | null => {
      if (!rawData) return null;
      const tol = (isTouch ? 32 : 16) / Math.max(zoom, 1e-6);
      let best: [number, number] | null = null;
      let bestD = tol;
      const check = (px: number, py: number, weight = 1) => {
        const d = Math.hypot(px - wx, py - wy) * weight;
        if (d < bestD) {
          bestD = d;
          best = [px, py];
        }
      };

      // During Align 2-pt steps 2 & 4, snap to the overlay drawing's transformed entities
      if ((alignStep === 2 || alignStep === 4) && compareRaw) {
        const ovPts = collectOverlaySnapPoints(compareRaw, activeOverlayTransform);
        for (let i = 0; i < ovPts.length; i++) {
          check(ovPts[i][0], ovPts[i][1], 1);
        }
        return best;
      }

      for (const ln of rawData.lines || []) {
        if (!isLayerVisible(ln.layer)) continue;
        check(ln.start[0], ln.start[1], 1);
        check(ln.end[0], ln.end[1], 1);
        check((ln.start[0] + ln.end[0]) / 2, (ln.start[1] + ln.end[1]) / 2, 1.35);
      }
      for (const pl of rawData.polylines || []) {
        if (!isLayerVisible(pl.layer) || !pl.points) continue;
        for (let i = 0; i < pl.points.length; i++) {
          check(pl.points[i][0], pl.points[i][1], 1);
        }
      }
      for (const ac of rawData.arcs_circles || []) {
        if (!isLayerVisible(ac.layer) || !ac.center) continue;
        check(ac.center[0], ac.center[1], 1.2);
      }
      return best;
    },
    [rawData, zoom, isLayerVisible, alignStep, compareRaw, activeOverlayTransform]
  );

  // Main CAD render pass (matches OpenCadViewer settings + clean text LOD)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = canvasSize.w * dpr;
    canvas.height = canvasSize.h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#09090b';
    ctx.fillRect(0, 0, canvasSize.w, canvasSize.h);

    if (!rawData) return;

    const [wMinX, wMaxY] = screenToWorld(0, 0);
    const [wMaxX, wMinY] = screenToWorld(canvasSize.w, canvasSize.h);
    const padX = (wMaxX - wMinX) * 0.08;
    const padY = (wMaxY - wMinY) * 0.08;
    const cullMinX = wMinX - padX;
    const cullMaxX = wMaxX + padX;
    const cullMinY = wMinY - padY;
    const cullMaxY = wMaxY + padY;

    // Subtle CAD grid
    const rawStep = Math.pow(10, Math.floor(Math.log10(110 / Math.max(zoom, 1e-9))));
    const gridStep = rawStep * zoom < 40 ? rawStep * 5 : rawStep * zoom < 80 ? rawStep * 2 : rawStep;
    if (gridStep * zoom >= 20) {
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.045)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      const startX = Math.floor(wMinX / gridStep) * gridStep;
      for (let gx = startX; gx <= wMaxX; gx += gridStep) {
        const [sx] = worldToScreen(gx, 0);
        ctx.moveTo(sx, 0);
        ctx.lineTo(sx, canvasSize.h);
      }
      const startY = Math.floor(wMinY / gridStep) * gridStep;
      for (let gy = startY; gy <= wMaxY; gy += gridStep) {
        const [, sy] = worldToScreen(0, gy);
        ctx.moveTo(0, sy);
        ctx.lineTo(canvasSize.w, sy);
      }
      ctx.stroke();
    }

    // Raster PDF/Image blueprint backdrop (world Y-up: (0, height_px) -> top-left, (width_px, 0) -> bottom-right)
    if (rasterImg && isRasterRawData(rawData)) {
      const rw = Number(rawData.width_px) || rasterImg.naturalWidth || rasterImg.width;
      const rh = Number(rawData.height_px) || rasterImg.naturalHeight || rasterImg.height;
      if (rw > 0 && rh > 0) {
        const [sx0, sy0] = worldToScreen(0, rh);
        const [sx1, sy1] = worldToScreen(rw, 0);
        ctx.drawImage(rasterImg, sx0, sy0, sx1 - sx0, sy1 - sy0);
      }
    }

    const baseTint = compareRaw
      ? compareColorMode === 'diff'
        ? '#38bdf8'
        : compareColorMode === 'swap'
        ? '#f43f5e'
        : null
      : null;

    const resolveColor = (colorHex?: string, layerName?: string) => {
      if (baseTint) return baseTint;
      if (highlightedLayerSet.size > 0) {
        const isHi = highlightedLayerSet.has((layerName || '0').toUpperCase());
        if (isHi) return '#38bdf8';
        return 'rgba(113, 113, 122, 0.35)';
      }
      if (!colorHex || colorHex === '#000000' || colorHex === '#09090b') return '#d4d4d8';
      return colorHex;
    };

    // Hatches
    if (rawData.hatches) {
      ctx.save();
      ctx.globalAlpha = 0.14;
      for (const h of rawData.hatches) {
        if (!isLayerVisible(h.layer) || !h.points || h.points.length < 3) continue;
        const p0 = h.points[0];
        if (p0[0] < cullMinX || p0[0] > cullMaxX || p0[1] < cullMinY || p0[1] > cullMaxY) continue;
        ctx.fillStyle = resolveColor(h.color, h.layer);
        ctx.beginPath();
        const [sx0, sy0] = worldToScreen(p0[0], p0[1]);
        ctx.moveTo(sx0, sy0);
        for (let i = 1; i < h.points.length; i++) {
          const [sxi, syi] = worldToScreen(h.points[i][0], h.points[i][1]);
          ctx.lineTo(sxi, syi);
        }
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    // Batched Lines
    if (rawData.lines) {
      const buckets = new Map<string, number[][]>();
      for (const ln of rawData.lines) {
        if (!isLayerVisible(ln.layer)) continue;
        const [x1, y1] = ln.start;
        const [x2, y2] = ln.end;
        if (
          Math.max(x1, x2) < cullMinX ||
          Math.min(x1, x2) > cullMaxX ||
          Math.max(y1, y2) < cullMinY ||
          Math.min(y1, y2) > cullMaxY
        ) {
          continue;
        }
        const col = resolveColor(ln.color, ln.layer);
        let b = buckets.get(col);
        if (!b) {
          b = [];
          buckets.set(col, b);
        }
        b.push([x1, y1, x2, y2]);
      }
      for (const [col, segs] of buckets.entries()) {
        ctx.strokeStyle = col;
        ctx.lineWidth = col === '#38bdf8' ? 1.8 : 1.05;
        ctx.beginPath();
        for (let i = 0; i < segs.length; i++) {
          const s = segs[i];
          const [sx1, sy1] = worldToScreen(s[0], s[1]);
          const [sx2, sy2] = worldToScreen(s[2], s[3]);
          ctx.moveTo(sx1, sy1);
          ctx.lineTo(sx2, sy2);
        }
        ctx.stroke();
      }
    }

    // Polylines
    if (rawData.polylines) {
      const polyBuckets = new Map<string, any[]>();
      for (const pl of rawData.polylines) {
        if (!isLayerVisible(pl.layer) || !pl.points || pl.points.length < 2) continue;
        const col = resolveColor(pl.color, pl.layer);
        let b = polyBuckets.get(col);
        if (!b) {
          b = [];
          polyBuckets.set(col, b);
        }
        b.push(pl);
      }
      for (const [col, pls] of polyBuckets.entries()) {
        ctx.strokeStyle = col;
        ctx.lineWidth = col === '#38bdf8' ? 1.8 : 1.05;
        ctx.beginPath();
        for (const pl of pls) {
          const pts = pl.points;
          const [sx0, sy0] = worldToScreen(pts[0][0], pts[0][1]);
          ctx.moveTo(sx0, sy0);
          for (let j = 1; j < pts.length; j++) {
            const [sxj, syj] = worldToScreen(pts[j][0], pts[j][1]);
            ctx.lineTo(sxj, syj);
          }
          if (pl.closed) ctx.closePath();
        }
        ctx.stroke();
      }
    }

    // Arcs & Circles
    if (rawData.arcs_circles) {
      for (const ac of rawData.arcs_circles) {
        if (!isLayerVisible(ac.layer) || !ac.center) continue;
        const [cx, cy] = ac.center;
        const r = ac.radius || 0;
        if (cx + r < cullMinX || cx - r > cullMaxX || cy + r < cullMinY || cy - r > cullMaxY) continue;
        const sr = r * zoom;
        if (sr < 0.6) continue;
        const [sx, sy] = worldToScreen(cx, cy);
        const col = resolveColor(ac.color, ac.layer);
        ctx.strokeStyle = col;
        ctx.lineWidth = col === '#38bdf8' ? 1.8 : 1.05;
        ctx.beginPath();
        if (ac.type === 'CIRCLE') {
          ctx.arc(sx, sy, sr, 0, Math.PI * 2);
        } else {
          const startRad = -(ac.start_angle || 0) * (Math.PI / 180);
          const endRad = -(ac.end_angle || 0) * (Math.PI / 180);
          ctx.arc(sx, sy, sr, startRad, endRad, true);
        }
        ctx.stroke();
      }
    }

    // Texts with Clean LOD (identical to OpenCadViewer: never oversized when zoomed out)
    if (rawData.texts) {
      ctx.save();
      const markUpper = highlightedMark?.trim().toUpperCase() || null;
      for (const t of rawData.texts) {
        if (!isLayerVisible(t.layer)) continue;
        if (t.x < cullMinX || t.x > cullMaxX || t.y < cullMinY || t.y > cullMaxY) continue;
        const isMarkMatch =
          markUpper && isExactCadMark(String(t.text || ''), markUpper);
        const pxHeight = (t.height || 0.2) * zoom;
        if (!isMarkMatch && pxHeight < 7.5) continue;
        const [sx, sy] = worldToScreen(t.x, t.y);
        const fontPx = isMarkMatch ? Math.max(11, Math.min(26, pxHeight)) : Math.min(26, pxHeight);
        ctx.font = `${isMarkMatch || fontPx > 12 ? '600' : '400'} ${fontPx.toFixed(1)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
        ctx.fillStyle = isMarkMatch ? '#38bdf8' : resolveColor(t.color, t.layer);
        if (t.rotation) {
          ctx.save();
          ctx.translate(sx, sy);
          ctx.rotate((-t.rotation * Math.PI) / 180);
          ctx.fillText(t.text, 0, 0);
          ctx.restore();
        } else {
          ctx.fillText(t.text, sx, sy);
        }
        if (isMarkMatch) {
          ctx.strokeStyle = '#38bdf8';
          ctx.lineWidth = 1.5;
          ctx.strokeRect(sx - 3, sy - fontPx, fontPx * String(t.text).length * 0.65 + 6, fontPx + 5);
        }
      }
      ctx.restore();
    }

    // Revision Comparison Overlay Pass (strictly read-only)
    if (compareRaw) {
      const overlayTint =
        compareColorMode === 'diff'
          ? '#f43f5e'
          : compareColorMode === 'swap'
          ? '#38bdf8'
          : null;
      drawRevisionOverlayEntities(
        ctx,
        compareRaw,
        activeOverlayTransform,
        worldToScreen,
        zoom,
        { color: overlayTint, opacity: compareOpacity }
      );
    }

    // 2-Point Overlay Alignment Pick Markers
    if (alignStep > 0) {
      const drawMarker = (pt: [number, number], color: string, label: string) => {
        const [sx, sy] = worldToScreen(pt[0], pt[1]);
        ctx.save();
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(sx, sy, 5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(label, sx + 8, sy - 6);
        ctx.restore();
      };
      if (alignPts.base1) drawMarker(alignPts.base1, '#38bdf8', 'B1');
      if (alignPts.ov1Raw) {
        drawMarker(applyOverlayTransform(alignPts.ov1Raw, activeOverlayTransform), '#f43f5e', 'O1');
      }
      if (alignPts.base2) drawMarker(alignPts.base2, '#38bdf8', 'B2');
    }

    // 2-Point Scale Calibration preview
    if (calibrating && calPts.length >= 1) {
      ctx.save();
      const p1 = calPts[0];
      const [sx1, sy1] = worldToScreen(p1[0], p1[1]);
      const p2 = calPts.length >= 2 ? calPts[1] : snapPt || cursorWorld;
      if (p2) {
        const [sx2, sy2] = worldToScreen(p2[0], p2[1]);
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 2;
        if (calPts.length < 2) ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(sx1, sy1);
        ctx.lineTo(sx2, sy2);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#fbbf24';
        ctx.beginPath();
        ctx.arc(sx2, sy2, 4.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = '#fbbf24';
      ctx.beginPath();
      ctx.arc(sx1, sy1, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Layout scan bounding box if present
    if (layoutBox) {
      const [sMinX, sMaxY] = worldToScreen(layoutBox.min_x, layoutBox.max_y);
      const [sMaxX, sMinY] = worldToScreen(layoutBox.max_x, layoutBox.min_y);
      ctx.save();
      ctx.fillStyle = 'rgba(16, 185, 129, 0.06)';
      ctx.fillRect(sMinX, sMinY, sMaxX - sMinX, sMaxY - sMinY);
      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 6]);
      ctx.strokeRect(sMinX, sMinY, sMaxX - sMinX, sMaxY - sMinY);
      ctx.restore();
    }

    // Custom discipline overlay (e.g. Structural cross-sections / member highlights)
    if (renderCustomOverlay) {
      ctx.save();
      renderCustomOverlay(ctx, worldToScreen, zoom);
      ctx.restore();
    }

    // 2-Point Span Pick preview
    if (twoPointPickLabel && pickFirstPt) {
      const [sx1, sy1] = worldToScreen(pickFirstPt[0], pickFirstPt[1]);
      ctx.fillStyle = '#f59e0b';
      ctx.beginPath();
      ctx.arc(sx1, sy1, 5, 0, Math.PI * 2);
      ctx.fill();
      const target = snapPt || cursorWorld;
      if (target) {
        const [sx2, sy2] = worldToScreen(target[0], target[1]);
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 1.8;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(sx1, sy1);
        ctx.lineTo(sx2, sy2);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // Polygon Area Pick preview
    if (polygonPickLabel && polygonPts.length >= 1) {
      ctx.save();
      const polyFill = isSubtractPoly ? 'rgba(244, 63, 94, 0.16)' : 'rgba(245, 158, 11, 0.14)';
      const polyStroke = isSubtractPoly ? '#f43f5e' : '#f59e0b';
      const polySoftStroke = isSubtractPoly ? 'rgba(244, 63, 94, 0.55)' : 'rgba(245, 158, 11, 0.55)';
      const polyRingBright = isSubtractPoly ? '#fda4af' : '#fde68a';
      const polyRingSoft = isSubtractPoly ? 'rgba(253, 164, 175, 0.7)' : 'rgba(253, 230, 138, 0.7)';
      const areaPrefix = isSubtractPoly ? '-' : '';

      const live = snapPt || cursorWorld;
      const [sx0, sy0] = worldToScreen(polygonPts[0][0], polygonPts[0][1]);
      let hoveringClose = false;
      if (live && polygonPts.length >= 3) {
        const [slx, sly] = worldToScreen(live[0], live[1]);
        hoveringClose = Math.hypot(slx - sx0, sly - sy0) <= 12;
      }
      const previewPts = live && !hoveringClose ? [...polygonPts, live] : polygonPts;

      if (previewPts.length >= 3) {
        ctx.beginPath();
        previewPts.forEach(([wx, wy], idx) => {
          const [sx, sy] = worldToScreen(wx, wy);
          if (idx === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        });
        ctx.closePath();
        ctx.fillStyle = polyFill;
        ctx.fill();
      }

      if (polygonPts.length >= 2) {
        ctx.beginPath();
        polygonPts.forEach(([wx, wy], idx) => {
          const [sx, sy] = worldToScreen(wx, wy);
          if (idx === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        });
        ctx.strokeStyle = polyStroke;
        ctx.lineWidth = 1.8;
        ctx.stroke();
      }

      const lastPt = polygonPts[polygonPts.length - 1];
      const [sLastX, sLastY] = worldToScreen(lastPt[0], lastPt[1]);
      if (live) {
        const [sLiveX, sLiveY] = hoveringClose ? [sx0, sy0] : worldToScreen(live[0], live[1]);
        ctx.strokeStyle = polyStroke;
        ctx.lineWidth = 1.6;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(sLastX, sLastY);
        ctx.lineTo(sLiveX, sLiveY);
        ctx.stroke();
        if (!hoveringClose && polygonPts.length >= 2) {
          ctx.strokeStyle = polySoftStroke;
          ctx.beginPath();
          ctx.moveTo(sLiveX, sLiveY);
          ctx.lineTo(sx0, sy0);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      } else if (polygonPts.length >= 3) {
        ctx.strokeStyle = polyStroke;
        ctx.lineWidth = 1.6;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(sLastX, sLastY);
        ctx.lineTo(sx0, sy0);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      for (const [wx, wy] of polygonPts) {
        const [sx, sy] = worldToScreen(wx, wy);
        ctx.fillStyle = polyStroke;
        ctx.beginPath();
        ctx.arc(sx, sy, 4, 0, Math.PI * 2);
        ctx.fill();
      }

      if (polygonPts.length >= 3) {
        ctx.strokeStyle = hoveringClose ? polyRingBright : polyRingSoft;
        ctx.lineWidth = hoveringClose ? 2 : 1.4;
        ctx.beginPath();
        ctx.arc(sx0, sy0, 8, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (previewPts.length >= 3) {
        const metrics = computePolygonMetrics(previewPts, unitScaleToM);
        const cx = previewPts.reduce((acc, p) => acc + p[0], 0) / previewPts.length;
        const cy = previewPts.reduce((acc, p) => acc + p[1], 0) / previewPts.length;
        const [scx, scy] = worldToScreen(cx, cy);
        const label = `${areaPrefix}${metrics.areaM2.toFixed(2)} m² · P: ${metrics.perimeterM.toFixed(1)}m`;
        ctx.font = '600 11px ui-monospace, SFMono-Regular, monospace';
        const tw = ctx.measureText(label).width + 14;
        const bx = Math.max(8, Math.min(canvasSize.w - tw - 8, scx - tw / 2));
        const by = Math.max(52, Math.min(canvasSize.h - 28, scy - 11));
        ctx.fillStyle = 'rgba(24, 24, 27, 0.92)';
        ctx.fillRect(bx, by, tw, 22);
        ctx.strokeStyle = polyStroke;
        ctx.lineWidth = 1.2;
        ctx.strokeRect(bx, by, tw, 22);
        ctx.fillStyle = polyRingBright;
        ctx.fillText(label, bx + 7, by + 15);
      }
      ctx.restore();
    }

    // Multi-Segment Linear (Polyline) Pick preview
    if (polylinePickLabel && polylinePts.length >= 1) {
      ctx.save();
      const lineCol = polylinePickColor || '#f59e0b';
      const screenPts = polylinePts.map(([wx, wy]) => worldToScreen(wx, wy));

      if (screenPts.length >= 2) {
        ctx.strokeStyle = lineCol;
        ctx.lineWidth = 2.2;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        screenPts.forEach(([sx, sy], idx) => {
          if (idx === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        });
        ctx.stroke();

        for (let i = 0; i < screenPts.length - 1; i++) {
          const [sx1, sy1] = screenPts[i];
          const [sx2, sy2] = screenPts[i + 1];
          if (Math.hypot(sx2 - sx1, sy2 - sy1) >= 36) {
            const segM =
              Math.hypot(polylinePts[i + 1][0] - polylinePts[i][0], polylinePts[i + 1][1] - polylinePts[i][1]) *
              unitScaleToM;
            const label = `${segM.toFixed(2)}m`;
            ctx.font = '600 10px ui-monospace, SFMono-Regular, monospace';
            const tw = ctx.measureText(label).width + 10;
            const bx = (sx1 + sx2) * 0.5 - tw / 2;
            const by = (sy1 + sy2) * 0.5 - 9;
            ctx.fillStyle = 'rgba(24, 24, 27, 0.9)';
            ctx.fillRect(bx, by, tw, 18);
            ctx.strokeStyle = lineCol;
            ctx.lineWidth = 1;
            ctx.strokeRect(bx, by, tw, 18);
            ctx.fillStyle = '#f4f4f5';
            ctx.fillText(label, bx + 5, by + 12.5);
          }
        }
      }

      const live = snapPt || cursorWorld;
      const lastWorld = polylinePts[polylinePts.length - 1];
      const [sLastX, sLastY] = screenPts[screenPts.length - 1];
      if (live) {
        const [sLiveX, sLiveY] = worldToScreen(live[0], live[1]);
        ctx.strokeStyle = lineCol;
        ctx.lineWidth = 1.8;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(sLastX, sLastY);
        ctx.lineTo(sLiveX, sLiveY);
        ctx.stroke();
        ctx.setLineDash([]);
        if (Math.hypot(sLiveX - sLastX, sLiveY - sLastY) >= 36) {
          const segM = Math.hypot(live[0] - lastWorld[0], live[1] - lastWorld[1]) * unitScaleToM;
          const label = `${segM.toFixed(2)}m`;
          ctx.font = '600 10px ui-monospace, SFMono-Regular, monospace';
          const tw = ctx.measureText(label).width + 10;
          const bx = (sLastX + sLiveX) * 0.5 - tw / 2;
          const by = (sLastY + sLiveY) * 0.5 - 9;
          ctx.fillStyle = 'rgba(24, 24, 27, 0.9)';
          ctx.fillRect(bx, by, tw, 18);
          ctx.strokeStyle = lineCol;
          ctx.lineWidth = 1;
          ctx.strokeRect(bx, by, tw, 18);
          ctx.fillStyle = '#f4f4f5';
          ctx.fillText(label, bx + 5, by + 12.5);
        }
      }

      ctx.fillStyle = lineCol;
      for (const [sx, sy] of screenPts) {
        ctx.beginPath();
        ctx.arc(sx, sy, 4, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // Marquee selection box
    if (marquee) {
      const rx = Math.min(marquee.x1, marquee.x2);
      const ry = Math.min(marquee.y1, marquee.y2);
      const rw = Math.abs(marquee.x2 - marquee.x1);
      const rh = Math.abs(marquee.y2 - marquee.y1);
      ctx.fillStyle = 'rgba(59, 130, 246, 0.14)';
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = '#3b82f6';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.setLineDash([]);
    }

    // Built-in Measure Overlay (Distance & Polygon Area with OSNAP)
    if (measureMode !== 'off' || twoPointPickLabel || polygonPickLabel || polylinePickLabel || alignStep > 0 || calibrating) {
      ctx.save();
      if (snapPt) {
        const [spx, spy] = worldToScreen(snapPt[0], snapPt[1]);
        ctx.strokeStyle = '#34d399';
        ctx.lineWidth = 1.8;
        ctx.strokeRect(spx - 5, spy - 5, 10, 10);
      }

      const drawBadge = (sx: number, sy: number, label: string) => {
        ctx.font = '600 11px ui-monospace, SFMono-Regular, monospace';
        const tw = ctx.measureText(label).width + 14;
        const bx = Math.max(8, Math.min(canvasSize.w - tw - 8, sx - tw / 2));
        const by = Math.max(46, Math.min(canvasSize.h - 28, sy - 12));
        ctx.fillStyle = 'rgba(6, 78, 59, 0.94)';
        ctx.fillRect(bx, by, tw, 22);
        ctx.strokeStyle = '#34d399';
        ctx.lineWidth = 1.2;
        ctx.strokeRect(bx, by, tw, 22);
        ctx.fillStyle = '#ecfdf5';
        ctx.fillText(label, bx + 7, by + 15);
      };

      if (measureMode === 'distance' && measurePts.length >= 1) {
        const p1 = measurePts[0];
        const p2 = measurePts.length >= 2 ? measurePts[1] : snapPt || cursorWorld;
        const [sx1, sy1] = worldToScreen(p1[0], p1[1]);
        ctx.fillStyle = '#34d399';
        ctx.beginPath();
        ctx.arc(sx1, sy1, 4.5, 0, Math.PI * 2);
        ctx.fill();
        if (p2) {
          const [sx2, sy2] = worldToScreen(p2[0], p2[1]);
          ctx.strokeStyle = '#34d399';
          ctx.lineWidth = 2;
          ctx.setLineDash(measurePts.length < 2 ? [5, 4] : []);
          ctx.beginPath();
          ctx.moveTo(sx1, sy1);
          ctx.lineTo(sx2, sy2);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.arc(sx2, sy2, 4.5, 0, Math.PI * 2);
          ctx.fill();
          const distM = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) * unitScaleToM;
          drawBadge((sx1 + sx2) / 2, (sy1 + sy2) / 2, `${distM.toFixed(3)} m (${Math.round(distM * 1000)} mm)`);
        }
      } else if (measureMode === 'area' && measurePts.length >= 1) {
        const live = snapPt || cursorWorld;
        const pts = measurePts.length < 3 && live ? [...measurePts, live] : measurePts;
        ctx.beginPath();
        pts.forEach((pt, idx) => {
          const [sx, sy] = worldToScreen(pt[0], pt[1]);
          if (idx === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        });
        if (pts.length >= 3) {
          ctx.closePath();
          ctx.fillStyle = 'rgba(16, 185, 129, 0.16)';
          ctx.fill();
        }
        ctx.strokeStyle = '#34d399';
        ctx.lineWidth = 1.8;
        ctx.stroke();
        for (const pt of measurePts) {
          const [sx, sy] = worldToScreen(pt[0], pt[1]);
          ctx.fillStyle = '#34d399';
          ctx.beginPath();
          ctx.arc(sx, sy, 4, 0, Math.PI * 2);
          ctx.fill();
        }
        if (pts.length >= 3) {
          const areaM2 = polygonAreaWorld(pts) * unitScaleToM * unitScaleToM;
          const cx = pts.reduce((a, p) => a + p[0], 0) / pts.length;
          const cy = pts.reduce((a, p) => a + p[1], 0) / pts.length;
          const [scx, scy] = worldToScreen(cx, cy);
          drawBadge(scx, scy, `${areaM2.toFixed(2)} m² (${(areaM2 * 10.7639).toFixed(1)} sq.ft)`);
        }
      }
      ctx.restore();
    }
  }, [
    rawData,
    canvasSize,
    viewCenter,
    zoom,
    hiddenLayers,
    highlightedLayerSet,
    highlightedMark,
    layoutBox,
    renderCustomOverlay,
    twoPointPickLabel,
    polygonPickLabel,
    isSubtractPoly,
    polylinePickLabel,
    polylinePickColor,
    pickFirstPt,
    polygonPts,
    polylinePts,
    marquee,
    measureMode,
    measurePts,
    cursorWorld,
    snapPt,
    unitScaleToM,
    worldToScreen,
    screenToWorld,
    isLayerVisible,
    compareRaw,
    compareColorMode,
    compareOpacity,
    activeOverlayTransform,
    alignStep,
    alignPts,
    rasterImg,
    calibrating,
    calPts,
  ]);

  // Pointer & touch interactions
  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    startCenter: [number, number];
    pinchDist: number | null;
    startZoom: number;
  }>({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    startCenter: [0, 0],
    pinchDist: null,
    startZoom: 1,
  });

  const handlePointTrigger = (sx: number, sy: number, isTouch = false) => {
    const [rawWx, rawWy] = screenToWorld(sx, sy);

    if (countPickLabel && onCountClickWorld) {
      const hitRadiusWorld = (isTouch ? 20 : 12) / Math.max(zoom, 1e-6);
      onCountClickWorld(rawWx, rawWy, hitRadiusWorld);
      return;
    }

    const snapped = findNearestSnap(rawWx, rawWy, isTouch) || [rawWx, rawWy];

    if (calibrating) {
      setCalPts((prev) => (prev.length >= 2 ? [snapped] : [...prev, snapped]));
      return;
    }

    if (alignStep > 0 && compareRaw) {
      if (alignStep === 1) {
        setAlignPts({ base1: snapped });
        setAlignStep(2);
      } else if (alignStep === 2) {
        const ov1Raw = invertOverlayTransform(snapped, activeOverlayTransform);
        setAlignPts((prev) => ({ ...prev, ov1Raw }));
        setAlignStep(3);
      } else if (alignStep === 3) {
        setAlignPts((prev) => ({ ...prev, base2: snapped }));
        setAlignStep(4);
      } else if (alignStep === 4 && alignPts.base1 && alignPts.ov1Raw && alignPts.base2) {
        const ov2Raw = invertOverlayTransform(snapped, activeOverlayTransform);
        const nextTransform = computeTwoPointSimilarityTransform(
          alignPts.base1,
          alignPts.ov1Raw,
          alignPts.base2,
          ov2Raw
        );
        setManualTransform(nextTransform);
        setCompareAlignMode('manual');
        setAlignStep(0);
        setAlignPts({});
      }
      return;
    }

    if (polygonPickLabel && onPolygonPicked) {
      if (polygonPts.length >= 3) {
        const [sx0, sy0] = worldToScreen(polygonPts[0][0], polygonPts[0][1]);
        if (Math.hypot(sx - sx0, sy - sy0) <= (isTouch ? 20 : 12)) {
          commitPolygon();
          return;
        }
      }
      if (polygonPts.length >= 1) {
        const last = polygonPts[polygonPts.length - 1];
        const [sxp, syp] = worldToScreen(last[0], last[1]);
        if (Math.hypot(sx - sxp, sy - syp) < (isTouch ? 6 : 2)) {
          return;
        }
      }
      setPolygonPts((prev) => [...prev, snapped]);
      return;
    }

    if (polylinePickLabel && onPolylinePicked) {
      if (polylinePts.length >= 1) {
        const last = polylinePts[polylinePts.length - 1];
        const [sxp, syp] = worldToScreen(last[0], last[1]);
        if (Math.hypot(sx - sxp, sy - syp) < (isTouch ? 6 : 2)) {
          return;
        }
      }
      setPolylinePts((prev) => [...prev, snapped]);
      return;
    }

    if (twoPointPickLabel && onTwoPointPicked) {
      if (!pickFirstPt) {
        setPickFirstPt(snapped);
      } else {
        const distM = Math.hypot(snapped[0] - pickFirstPt[0], snapped[1] - pickFirstPt[1]) * unitScaleToM;
        onTwoPointPicked(distM, pickFirstPt, snapped);
        setPickFirstPt(null);
      }
      return;
    }

    if (measureMode === 'distance') {
      setMeasurePts((prev) => (prev.length === 0 || prev.length >= 2 ? [snapped] : [prev[0], snapped]));
      return;
    }
    if (measureMode === 'area') {
      setMeasurePts((prev) => [...prev, snapped]);
      return;
    }

    if (onClickWorld) {
      onClickWorld(rawWx, rawWy);
    }
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    if (boxSelectLabel) {
      setMarquee({ x1: sx, y1: sy, x2: sx, y2: sy });
      return;
    }

    dragRef.current = {
      active: true,
      moved: false,
      startX: sx,
      startY: sy,
      startCenter: [...viewCenter],
      pinchDist: null,
      startZoom: zoom,
    };
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    if (boxSelectLabel && marquee) {
      setMarquee((prev) => (prev ? { ...prev, x2: sx, y2: sy } : null));
      return;
    }

    if (measureMode !== 'off' || twoPointPickLabel || polygonPickLabel || polylinePickLabel || alignStep > 0 || calibrating) {
      const [wx, wy] = screenToWorld(sx, sy);
      setCursorWorld([wx, wy]);
      setSnapPt(findNearestSnap(wx, wy, false));
    }

    if (dragRef.current.active) {
      const dx = sx - dragRef.current.startX;
      const dy = sy - dragRef.current.startY;
      if (Math.hypot(dx, dy) > 5) dragRef.current.moved = true;
      if (dragRef.current.moved) {
        setViewCenter([
          dragRef.current.startCenter[0] - dx / zoom,
          dragRef.current.startCenter[1] + dy / zoom,
        ]);
      }
    }
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    if (boxSelectLabel && marquee) {
      const x1 = Math.min(marquee.x1, marquee.x2);
      const x2 = Math.max(marquee.x1, marquee.x2);
      const y1 = Math.min(marquee.y1, marquee.y2);
      const y2 = Math.max(marquee.y1, marquee.y2);
      setMarquee(null);
      if (x2 - x1 > 16 && y2 - y1 > 16 && onBoxSelected) {
        const [w1x, w1y] = screenToWorld(x1, y2);
        const [w2x, w2y] = screenToWorld(x2, y1);
        const min_x = Math.min(w1x, w2x);
        const max_x = Math.max(w1x, w2x);
        const min_y = Math.min(w1y, w2y);
        const max_y = Math.max(w1y, w2y);
        onBoxSelected({
          min_x,
          min_y,
          max_x,
          max_y,
          width: max_x - min_x,
          height: max_y - min_y,
        });
      }
      return;
    }

    const wasMoved = dragRef.current.moved;
    dragRef.current.active = false;
    if (!wasMoved) {
      handlePointTrigger(sx, sy, false);
    }
  };

  const handleDoubleClick = () => {
    if (polygonPickLabel && polygonPts.length >= 3) {
      commitPolygon();
    } else if (polylinePickLabel && polylinePts.length >= 2) {
      commitPolyline();
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const [wx, wy] = screenToWorld(sx, sy);
    const factor = e.deltaY < 0 ? 1.15 : 0.87;
    const nextZoom = Math.max(1e-5, Math.min(10000, zoom * factor));
    setZoom(nextZoom);
    setViewCenter([wx - (sx - canvasSize.w / 2) / nextZoom, wy + (sy - canvasSize.h / 2) / nextZoom]);
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      dragRef.current = {
        active: true,
        moved: true,
        startX: 0,
        startY: 0,
        startCenter: [...viewCenter],
        pinchDist: Math.max(10, Math.hypot(dx, dy)),
        startZoom: zoom,
      };
    } else if (e.touches.length === 1) {
      if (e.touches[0].clientX <= 22) return;
      const sx = e.touches[0].clientX - rect.left;
      const sy = e.touches[0].clientY - rect.top;
      if (boxSelectLabel) {
        setMarquee({ x1: sx, y1: sy, x2: sx, y2: sy });
        return;
      }
      dragRef.current = {
        active: true,
        moved: false,
        startX: sx,
        startY: sy,
        startCenter: [...viewCenter],
        pinchDist: null,
        startZoom: zoom,
      };
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (e.touches.length === 1 && boxSelectLabel && marquee) {
      const sx = e.touches[0].clientX - rect.left;
      const sy = e.touches[0].clientY - rect.top;
      setMarquee((prev) => (prev ? { ...prev, x2: sx, y2: sy } : null));
      return;
    }
    if (!dragRef.current.active) return;
    if (e.touches.length === 2 && dragRef.current.pinchDist) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.max(10, Math.hypot(dx, dy));
      setZoom(Math.max(1e-5, Math.min(10000, dragRef.current.startZoom * (dist / dragRef.current.pinchDist))));
      return;
    }
    if (e.touches.length === 1) {
      const sx = e.touches[0].clientX - rect.left;
      const sy = e.touches[0].clientY - rect.top;
      const dx = sx - dragRef.current.startX;
      const dy = sy - dragRef.current.startY;
      if (Math.hypot(dx, dy) > 12) dragRef.current.moved = true;
      if (dragRef.current.moved) {
        setViewCenter([
          dragRef.current.startCenter[0] - dx / zoom,
          dragRef.current.startCenter[1] + dy / zoom,
        ]);
      }
    }
  };

  const handleTouchEnd = () => {
    if (boxSelectLabel && marquee) {
      const x1 = Math.min(marquee.x1, marquee.x2);
      const x2 = Math.max(marquee.x1, marquee.x2);
      const y1 = Math.min(marquee.y1, marquee.y2);
      const y2 = Math.max(marquee.y1, marquee.y2);
      setMarquee(null);
      if (x2 - x1 > 16 && y2 - y1 > 16 && onBoxSelected) {
        const [w1x, w1y] = screenToWorld(x1, y2);
        const [w2x, w2y] = screenToWorld(x2, y1);
        const min_x = Math.min(w1x, w2x);
        const max_x = Math.max(w1x, w2x);
        const min_y = Math.min(w1y, w2y);
        const max_y = Math.max(w1y, w2y);
        onBoxSelected({ min_x, min_y, max_x, max_y, width: max_x - min_x, height: max_y - min_y });
      }
      return;
    }
    if (!dragRef.current.active) return;
    const wasMoved = dragRef.current.moved;
    const sx = dragRef.current.startX;
    const sy = dragRef.current.startY;
    dragRef.current.active = false;
    if (!wasMoved) {
      handlePointTrigger(sx, sy, true);
    }
  };

  const measuredDistM =
    measureMode === 'distance' && measurePts.length === 2
      ? Math.hypot(measurePts[1][0] - measurePts[0][0], measurePts[1][1] - measurePts[0][1]) * unitScaleToM
      : null;

  const measuredAreaM2 =
    measureMode === 'area' && measurePts.length >= 3
      ? polygonAreaWorld(measurePts) * unitScaleToM * unitScaleToM
      : null;

  const livePolygonMetrics =
    polygonPickLabel && polygonPts.length >= 3
      ? computePolygonMetrics(polygonPts, unitScaleToM)
      : null;

  const livePolylineMetrics =
    polylinePickLabel && polylinePts.length >= 2
      ? computePolylineMetrics(polylinePts, unitScaleToM)
      : null;

  const filteredLayers = layersList.filter((l) =>
    !layerFilter.trim() ? true : String(l.name).toLowerCase().includes(layerFilter.toLowerCase())
  );

  const isCrosshair = Boolean(
    boxSelectLabel ||
      twoPointPickLabel ||
      polygonPickLabel ||
      polylinePickLabel ||
      countPickLabel ||
      singlePointPickLabel ||
      measureMode !== 'off'
  );

  return (
    <div className="w-full h-full flex flex-col relative bg-zinc-950 select-none">
      {/* Top Toolbar: Sheet Dropdown + Measure + Layers + Zoom */}
      <div className="min-h-[42px] sm:h-9 px-2 py-1 bg-zinc-950 border-b border-zinc-800/80 flex items-center justify-between gap-1.5 text-xs shrink-0">
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          {sheets.length > 0 ? (
            <>
              <span className="text-[11px] text-zinc-400 shrink-0 hidden sm:inline">Sheet:</span>
              <select
                value={activeSheetId}
                onChange={(e) => onSelectSheetId(e.target.value)}
                className="bg-zinc-900 hover:bg-zinc-800/90 text-zinc-100 text-[11px] font-medium rounded-lg px-2 py-1.5 sm:py-1 min-h-[34px] sm:min-h-0 border border-zinc-700/80 focus:outline-none focus:border-amber-400 w-full min-w-0 max-w-[220px] sm:max-w-[320px] truncate transition-colors"
                title="Select drawing sheet for takeoff scope"
              >
                {sheets.map((s: any, idx: number) => (
                  <option key={s.id || idx} value={s.id}>
                    {idx + 1}. {s.name || `Sheet ${idx + 1}`}
                  </option>
                ))}
                <option value="all">All Sheets Combined ({sheets.length})</option>
              </select>
            </>
          ) : (
            <span className="text-zinc-400 text-[11px] px-1 truncate">Full Drawing Modelspace</span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {onCalibrateScale && (
            <button
              type="button"
              onClick={() => {
                setCalibrating((v) => !v);
                setCalPts([]);
                setMeasureMode('off');
              }}
              className={`min-h-[34px] min-w-[34px] sm:min-h-0 sm:min-w-0 px-2 py-1.5 sm:py-1 rounded-lg flex items-center justify-center gap-1 text-[11px] font-medium transition border ${
                calibrating || (isRasterRawData(rawData) && !rawData.is_calibrated)
                  ? 'bg-amber-400/15 text-amber-300 border-amber-400/35'
                  : 'border-transparent text-zinc-300 hover:bg-zinc-800 hover:text-white'
              }`}
              title="Calibrate drawing scale from 2 known points"
            >
              <Crosshair className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Calibrate scale</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              if (measureMode === 'off') {
                onCancelExternalTool?.();
                setMeasureMode('distance');
                setMeasurePts([]);
              } else {
                setMeasureMode('off');
                setMeasurePts([]);
              }
            }}
            className={`min-h-[34px] min-w-[34px] sm:min-h-0 sm:min-w-0 px-2 py-1.5 sm:py-1 rounded-lg flex items-center justify-center gap-1 text-[11px] font-medium transition ${measureMode !== 'off'
                ? 'bg-amber-400 text-zinc-950'
                : 'text-zinc-300 hover:bg-zinc-800 hover:text-white'
              }`}
            title="Measure distance & area on CAD drawing (OSNAP)"
          >
            <Ruler className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Measure</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setShowComparePopover((v) => !v);
              setShowLayerPanel(false);
            }}
            className={`min-h-[34px] min-w-[34px] sm:min-h-0 sm:min-w-0 px-2 py-1.5 sm:py-1 rounded-lg flex items-center justify-center gap-1 text-[11px] font-medium transition border ${
              showComparePopover || compareRaw
                ? 'bg-amber-400/15 text-amber-300 border-amber-400/30'
                : 'border-transparent text-zinc-300 hover:bg-zinc-800 hover:text-white'
            }`}
            title="Compare drawing revisions (overlay)"
          >
            <GitCompare className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Compare</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setShowLayerPanel((v) => !v);
              setShowComparePopover(false);
            }}
            className={`min-h-[34px] min-w-[34px] sm:min-h-0 sm:min-w-0 px-2 py-1.5 sm:py-1 rounded-lg flex items-center justify-center gap-1 text-[11px] font-medium transition border ${showLayerPanel || hiddenLayers.size > 0
                ? 'bg-amber-400/15 text-amber-300 border-amber-400/30'
                : 'border-transparent text-zinc-300 hover:bg-zinc-800 hover:text-white'
              }`}
            title="Inspect & filter CAD layers"
          >
            <Layers className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Layers</span>
          </button>

          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(10000, z * 1.25))}
            className="min-h-[34px] min-w-[34px] sm:min-h-0 sm:min-w-0 px-2 py-1.5 sm:p-1 rounded-lg flex items-center justify-center hover:bg-zinc-800 text-zinc-400 hover:text-white transition"
            title="Zoom in"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(1e-5, z * 0.8))}
            className="min-h-[34px] min-w-[34px] sm:min-h-0 sm:min-w-0 px-2 py-1.5 sm:p-1 rounded-lg flex items-center justify-center hover:bg-zinc-800 text-zinc-400 hover:text-white transition"
            title="Zoom out"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={fitToView}
            className="min-h-[34px] min-w-[34px] sm:min-h-0 sm:min-w-0 px-2 py-1.5 sm:p-1 rounded-lg flex items-center justify-center hover:bg-zinc-800 text-zinc-400 hover:text-white transition"
            title="Fit drawing"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Canvas Viewport */}
      <div ref={containerRef} className="flex-1 w-full h-full relative overflow-hidden">
        {/* Native iOS left-edge swipe guard */}
        <div className="absolute inset-y-0 left-0 w-5 z-10 sm:hidden" />

        {/* Uncalibrated Raster Prompt Banner */}
        {isRasterRawData(rawData) && !rawData.is_calibrated && !calibrating && onCalibrateScale && (
          <div className="absolute top-2.5 inset-x-2.5 z-20 bg-amber-500/15 backdrop-blur-md border border-amber-400/40 rounded-xl px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-[11px] font-medium text-amber-200">
              Blueprint scale not calibrated — click 2 points on a known dimension before measuring
            </span>
            <button
              type="button"
              onClick={() => {
                setCalibrating(true);
                setCalPts([]);
                setMeasureMode('off');
              }}
              className="px-2.5 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-zinc-950 text-[11px] font-medium shrink-0"
            >
              Calibrate scale
            </button>
          </div>
        )}

        {/* 2-Point Scale Calibration HUD */}
        {calibrating && onCalibrateScale && (
          <div className="absolute top-2.5 inset-x-2.5 z-20 bg-zinc-900/95 border border-amber-400/40 rounded-xl px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-[11px] font-medium text-zinc-100">
              {calPts.length === 0 && 'Calibrate 1/2: Click start of a known dimension line'}
              {calPts.length === 1 && 'Calibrate 2/2: Click end of the known dimension line'}
              {calPts.length === 2 &&
                `Span: ${Math.hypot(calPts[1][0] - calPts[0][0], calPts[1][1] - calPts[0][1]).toFixed(1)} px — enter real length:`}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {calPts.length === 2 && (
                <>
                  <input
                    type="number"
                    min={0.001}
                    step="any"
                    value={calDistInput}
                    onChange={(e) => setCalDistInput(e.target.value)}
                    aria-label="Known real-world distance"
                    className="w-20 px-2 py-1 rounded-lg bg-zinc-950 border border-white/[0.1] text-xs text-zinc-100 tabular-nums focus:outline-none focus:border-amber-400"
                  />
                  <select
                    aria-label="Calibration unit"
                    value={calUnit}
                    onChange={(e) => setCalUnit(e.target.value as CalibrationUnit)}
                    className="px-2 py-1 rounded-lg bg-zinc-950 border border-white/[0.1] text-xs text-zinc-200 focus:outline-none"
                  >
                    <option value="m">m</option>
                    <option value="mm">mm</option>
                    <option value="cm">cm</option>
                    <option value="ft">ft</option>
                    <option value="in">in</option>
                  </select>
                  {sheets.length > 1 && (
                    <label className="inline-flex items-center gap-1 text-[11px] text-zinc-300 px-1">
                      <input
                        type="checkbox"
                        checked={calApplyAll}
                        onChange={(e) => setCalApplyAll(e.target.checked)}
                        className="rounded border-zinc-700 bg-zinc-950 text-amber-400"
                      />
                      <span>All sheets</span>
                    </label>
                  )}
                  <button
                    type="button"
                    disabled={calSaving}
                    onClick={async () => {
                      const scaleToM = computeScaleToMFromTwoPoints(
                        calPts[0],
                        calPts[1],
                        Number(calDistInput),
                        calUnit
                      );
                      if (!scaleToM) return;
                      setCalSaving(true);
                      try {
                        await onCalibrateScale(scaleToM, calApplyAll);
                        setCalibrating(false);
                        setCalPts([]);
                      } finally {
                        setCalSaving(false);
                      }
                    }}
                    className="px-2.5 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 disabled:opacity-50 text-zinc-950 text-[11px] font-medium"
                  >
                    {calSaving ? 'Saving…' : 'Apply scale'}
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  setCalibrating(false);
                  setCalPts([]);
                }}
                className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[11px] font-medium"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Built-in Measure HUD */}
        {measureMode !== 'off' && (
          <div className="absolute top-2.5 inset-x-2.5 z-20 bg-zinc-900/95 border border-zinc-700/80 rounded-xl px-2.5 sm:px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-1 bg-zinc-950 p-0.5 rounded-lg border border-zinc-800">
              <button
                type="button"
                onClick={() => {
                  setMeasureMode('distance');
                  setMeasurePts([]);
                }}
                className={`px-2.5 py-1.5 sm:py-1 min-h-[32px] sm:min-h-0 rounded-md text-[11px] font-medium transition ${measureMode === 'distance' ? 'bg-amber-400 text-zinc-950' : 'text-zinc-400 hover:text-white'
                  }`}
              >
                Distance
              </button>
              <button
                type="button"
                onClick={() => {
                  setMeasureMode('area');
                  setMeasurePts([]);
                }}
                className={`px-2.5 py-1.5 sm:py-1 min-h-[32px] sm:min-h-0 rounded-md text-[11px] font-medium transition ${measureMode === 'area' ? 'bg-amber-400 text-zinc-950' : 'text-zinc-400 hover:text-white'
                  }`}
              >
                Polygon Area
              </button>
            </div>

            <div className="font-mono text-[11px] text-amber-300 tabular-nums">
              {measureMode === 'distance' ? (
                measuredDistM !== null ? (
                  <span>
                    <strong className="font-medium">{measuredDistM.toFixed(3)} m</strong> · {(measuredDistM * 3.28084).toFixed(2)} ft · ΔX:{' '}
                    {(Math.abs(measurePts[1][0] - measurePts[0][0]) * unitScaleToM).toFixed(2)}m ΔY:{' '}
                    {(Math.abs(measurePts[1][1] - measurePts[0][1]) * unitScaleToM).toFixed(2)}m
                  </span>
                ) : (
                  <span className="text-zinc-300">
                    {measurePts.length === 0 ? 'Click 1st point (OSNAP)' : 'Click 2nd point'}
                  </span>
                )
              ) : measuredAreaM2 !== null ? (
                <span>
                  <strong className="font-medium">{measuredAreaM2.toFixed(2)} m²</strong> · {(measuredAreaM2 * 10.7639).toFixed(1)} sq.ft ({measurePts.length} pts)
                </span>
              ) : (
                <span className="text-zinc-300">Click 3+ corner points ({measurePts.length} pts)</span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {measurePts.length > 0 && (
                <button
                  type="button"
                  onClick={() => setMeasurePts([])}
                  className="px-2.5 py-1.5 sm:px-2 sm:py-0.5 min-h-[32px] sm:min-h-0 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-[11px] text-zinc-200"
                >
                  Clear
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setMeasureMode('off');
                  setMeasurePts([]);
                }}
                className="p-1.5 sm:p-1 min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 flex items-center justify-center rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Polygon Area Pick Floating HUD */}
        {polygonPickLabel && (
          <div
            className={`absolute top-2.5 inset-x-2.5 z-20 bg-zinc-900/95 border rounded-xl px-2.5 sm:px-3 py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs ${
              isSubtractPoly ? 'border-rose-400/40' : 'border-amber-400/40'
            }`}
          >
            <div className="flex items-center justify-between sm:justify-start gap-2 min-w-0">
              <span
                className={`text-[11px] font-medium truncate ${
                  isSubtractPoly ? 'text-rose-200' : 'text-amber-200'
                }`}
              >
                {polygonPickLabel}
              </span>
              <span
                className={`font-mono text-[11px] tabular-nums shrink-0 ${
                  isSubtractPoly ? 'text-rose-300' : 'text-amber-300'
                }`}
              >
                {livePolygonMetrics
                  ? `${isSubtractPoly ? '-' : ''}${livePolygonMetrics.areaM2.toFixed(2)} m² · P: ${livePolygonMetrics.perimeterM.toFixed(1)}m (${polygonPts.length} pts)`
                  : `${polygonPts.length} ${polygonPts.length === 1 ? 'pt' : 'pts'}`}
              </span>
            </div>
            <div className="flex items-center justify-end gap-1.5 shrink-0">
              <button
                type="button"
                disabled={polygonPts.length === 0}
                onClick={() => setPolygonPts((prev) => prev.slice(0, -1))}
                className="min-h-[36px] sm:min-h-0 px-2.5 py-1.5 sm:py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 disabled:pointer-events-none text-zinc-200 text-[11px] font-medium inline-flex items-center gap-1 transition"
                title="Remove last corner (Backspace)"
              >
                <Undo2 className="w-3 h-3" />
                <span>Undo</span>
                <span className="hidden sm:inline text-zinc-400 text-[10px]">⌫</span>
              </button>
              <button
                type="button"
                disabled={polygonPts.length < 3}
                onClick={commitPolygon}
                className={`min-h-[36px] sm:min-h-0 px-2.5 py-1.5 sm:py-1 rounded-lg disabled:opacity-40 disabled:pointer-events-none text-[11px] font-medium inline-flex items-center gap-1 transition ${
                  isSubtractPoly
                    ? 'bg-rose-500 hover:bg-rose-400 text-white'
                    : 'bg-amber-400 hover:bg-amber-300 text-zinc-950'
                }`}
                title="Finish room polygon (Enter)"
              >
                <Check className="w-3 h-3" />
                <span>Done</span>
                <span className="hidden sm:inline opacity-70 text-[10px]">↵</span>
              </button>
              {onCancelExternalTool && (
                <button
                  type="button"
                  onClick={() => {
                    setPolygonPts([]);
                    onCancelExternalTool();
                  }}
                  className="min-h-[36px] sm:min-h-0 px-2.5 py-1.5 sm:py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[11px] font-medium inline-flex items-center gap-1 transition"
                  title="Cancel polygon pick (Esc)"
                >
                  <X className="w-3 h-3" />
                  <span>Cancel</span>
                  <span className="hidden sm:inline text-zinc-400 text-[10px]">Esc</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Multi-Segment Linear (Polyline) Pick Floating HUD */}
        {polylinePickLabel && (
          <div
            style={{ borderColor: `${polylinePickColor}66` }}
            className="absolute top-2.5 inset-x-2.5 z-20 bg-zinc-900/95 border rounded-xl px-2.5 sm:px-3 py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs"
          >
            <div className="flex items-center justify-between sm:justify-start gap-2 min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <span
                  className="w-2.5 h-2.5 rounded-full shrink-0"
                  style={{ backgroundColor: polylinePickColor }}
                />
                <span className="text-[11px] font-medium text-zinc-100 truncate">{polylinePickLabel}</span>
              </div>
              <span className="font-mono text-[11px] text-amber-300 tabular-nums shrink-0">
                {livePolylineMetrics
                  ? `${livePolylineMetrics.totalLengthM.toFixed(2)} m · ${polylinePts.length - 1} ${polylinePts.length - 1 === 1 ? 'seg' : 'segs'}`
                  : `${polylinePts.length} ${polylinePts.length === 1 ? 'pt' : 'pts'}`}
              </span>
            </div>
            <div className="flex items-center justify-end gap-1.5 shrink-0">
              <button
                type="button"
                disabled={polylinePts.length === 0}
                onClick={() => setPolylinePts((prev) => prev.slice(0, -1))}
                className="min-h-[36px] sm:min-h-0 px-2.5 py-1.5 sm:py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 disabled:pointer-events-none text-zinc-200 text-[11px] font-medium inline-flex items-center gap-1 transition"
                title="Remove last corner (Backspace)"
              >
                <Undo2 className="w-3 h-3" />
                <span>Undo</span>
                <span className="hidden sm:inline text-zinc-400 text-[10px]">⌫</span>
              </button>
              <button
                type="button"
                disabled={polylinePts.length < 2}
                onClick={commitPolyline}
                className="min-h-[36px] sm:min-h-0 px-2.5 py-1.5 sm:py-1 rounded-lg bg-amber-400 hover:bg-amber-300 disabled:opacity-40 disabled:pointer-events-none text-zinc-950 text-[11px] font-medium inline-flex items-center gap-1 transition"
                title="Finish linear run (Enter)"
              >
                <Check className="w-3 h-3" />
                <span>Done</span>
                <span className="hidden sm:inline opacity-70 text-[10px]">↵</span>
              </button>
              {onCancelExternalTool && (
                <button
                  type="button"
                  onClick={() => {
                    setPolylinePts([]);
                    onCancelExternalTool();
                  }}
                  className="min-h-[36px] sm:min-h-0 px-2.5 py-1.5 sm:py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[11px] font-medium inline-flex items-center gap-1 transition"
                  title="Cancel linear trace (Esc)"
                >
                  <X className="w-3 h-3" />
                  <span>Cancel</span>
                  <span className="hidden sm:inline text-zinc-400 text-[10px]">Esc</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Continuous Symbol Count Floating HUD */}
        {countPickLabel && (
          <div
            style={{ borderColor: `${countPickColor}66` }}
            className="absolute top-2.5 inset-x-2.5 z-20 bg-zinc-900/95 border rounded-xl px-2.5 sm:px-3 py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs"
          >
            <div className="flex items-center justify-between sm:justify-start gap-2 min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <span
                  className="w-2.5 h-2.5 rounded-full shrink-0"
                  style={{ backgroundColor: countPickColor }}
                />
                <span className="text-[11px] font-medium text-zinc-100 truncate">{countPickLabel}</span>
              </div>
              <span className="font-mono text-[11px] text-amber-300 tabular-nums shrink-0">
                Count: {countPickCount}
              </span>
            </div>
            <div className="flex items-center justify-end gap-1.5 shrink-0">
              {onCountUndo && (
                <button
                  type="button"
                  disabled={countPickCount <= 0}
                  onClick={onCountUndo}
                  className="min-h-[36px] sm:min-h-0 px-2.5 py-1.5 sm:py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 disabled:pointer-events-none text-zinc-200 text-[11px] font-medium inline-flex items-center gap-1 transition"
                  title="Undo last pin (Backspace)"
                >
                  <Undo2 className="w-3 h-3" />
                  <span>Undo</span>
                  <span className="hidden sm:inline text-zinc-400 text-[10px]">⌫</span>
                </button>
              )}
              {onCancelExternalTool && (
                <button
                  type="button"
                  onClick={onCancelExternalTool}
                  className="min-h-[36px] sm:min-h-0 px-2.5 py-1.5 sm:py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-zinc-950 text-[11px] font-medium inline-flex items-center gap-1 transition"
                  title="Finish counting (Esc)"
                >
                  <Check className="w-3 h-3" />
                  <span>Done</span>
                  <span className="hidden sm:inline opacity-70 text-[10px]">Esc</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* External Box / 2-Point / Single-Point Tool Banner */}
        {!polygonPickLabel && !polylinePickLabel && !countPickLabel && (boxSelectLabel || twoPointPickLabel || singlePointPickLabel) && (
          <div className="absolute top-2.5 left-2.5 z-20 px-3 py-1.5 rounded-lg bg-amber-400 text-zinc-950 text-[11px] font-medium flex items-center gap-2 border border-amber-300/40 max-w-[calc(100%-20px)]">
            <span className="truncate">{boxSelectLabel || twoPointPickLabel || singlePointPickLabel}</span>
            {onCancelExternalTool && (
              <button
                type="button"
                onClick={() => {
                  setPickFirstPt(null);
                  setMarquee(null);
                  onCancelExternalTool();
                }}
                className="underline text-[10px] font-medium shrink-0"
              >
                Cancel
              </button>
            )}
          </div>
        )}

        {/* 2-Point Revision Overlay Alignment HUD */}
        {alignStep > 0 && compareRaw && (
          <div className="absolute top-2.5 inset-x-2.5 z-20 bg-zinc-900/95 border border-amber-400/40 rounded-xl px-3 py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs">
            <span className="text-[11px] font-medium text-zinc-100">
              {alignStep === 1 && 'Align Step 1/4: Click reference point 1 on active drawing'}
              {alignStep === 2 && 'Align Step 2/4: Click matching point 1 on overlay revision'}
              {alignStep === 3 && 'Align Step 3/4: Click reference point 2 on active drawing (or apply 1-pt shift)'}
              {alignStep === 4 && 'Align Step 4/4: Click matching point 2 on overlay revision'}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              {alignStep === 3 && alignPts.base1 && alignPts.ov1Raw && (
                <button
                  type="button"
                  onClick={() => {
                    setManualTransform(computeOnePointTransform(alignPts.base1!, alignPts.ov1Raw!));
                    setCompareAlignMode('manual');
                    setAlignStep(0);
                    setAlignPts({});
                  }}
                  className="px-2.5 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-zinc-950 text-[11px] font-medium"
                >
                  Apply 1-pt shift
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setAlignStep(0);
                  setAlignPts({});
                }}
                className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[11px] font-medium"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Compare Revision Overlay Popover */}
        {showComparePopover && (
          <div className="absolute top-2.5 right-2 z-30">
            <RevisionOverlayPopover
              sheets={sheets}
              activeSheetId={activeSheetId}
              siblingPlans={siblingPlans}
              sourceKind={compareSourceKind}
              selectedSourceId={compareSourceId}
              onSelectSheet={handleSelectCompareSheet}
              onSelectPlan={handleSelectComparePlan}
              isLoadingSource={compareLoading}
              sourceError={compareError}
              colorMode={compareColorMode}
              onChangeColorMode={setCompareColorMode}
              opacity={compareOpacity}
              onChangeOpacity={setCompareOpacity}
              alignMode={compareAlignMode}
              onChangeAlignMode={(mode) => {
                setCompareAlignMode(mode);
                setManualTransform(null);
                setAlignStep(0);
                setAlignPts({});
              }}
              onStartTwoPointAlign={() => {
                setShowComparePopover(false);
                setAlignPts({});
                setAlignStep(1);
              }}
              onClear={clearCompareOverlay}
              onClose={() => setShowComparePopover(false)}
            />
          </div>
        )}

        {/* Layer Visibility Popover */}
        {showLayerPanel && (
          <div className="absolute top-2.5 right-2 z-30 w-64 max-w-[calc(100%-16px)] max-h-[65%] bg-zinc-900/95 backdrop-blur-md border border-zinc-700/80 rounded-xl flex flex-col overflow-hidden">
            <div className="px-3 py-2 border-b border-zinc-800 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-white truncate">CAD layers ({layersList.length})</span>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setHiddenLayers(() => new Set())}
                  className="text-[11px] text-amber-400 hover:text-amber-300 font-medium px-1 py-0.5"
                >
                  All On
                </button>
                <span className="text-zinc-700">·</span>
                <button
                  type="button"
                  onClick={() => setHiddenLayers(() => new Set(layersList.map((l) => l.name)))}
                  className="text-[11px] text-zinc-400 hover:text-zinc-200 px-1 py-0.5"
                >
                  All Off
                </button>
                <button
                  type="button"
                  onClick={() => setShowLayerPanel(false)}
                  className="p-1.5 sm:p-0.5 min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 flex items-center justify-center rounded text-zinc-400 hover:text-white ml-0.5"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
            <div className="p-2 border-b border-zinc-800">
              <input
                type="text"
                value={layerFilter}
                onChange={(e) => setLayerFilter(e.target.value)}
                placeholder="Filter layers..."
                className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 sm:py-1 text-base sm:text-[11px] text-white placeholder-zinc-500 focus:outline-none focus:border-amber-400"
              />
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-zinc-800/50">
              {filteredLayers.map((lyr) => {
                const visible = !hiddenLayers.has(lyr.name);
                return (
                  <button
                    key={lyr.name}
                    type="button"
                    onClick={() =>
                      setHiddenLayers((prev) => {
                        const next = new Set(prev);
                        if (next.has(lyr.name)) next.delete(lyr.name);
                        else next.add(lyr.name);
                        return next;
                      })
                    }
                    className="w-full px-3 py-2 sm:py-1.5 flex items-center justify-between gap-2 hover:bg-zinc-800/60 text-left text-xs sm:text-[11px]"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-2.5 h-2.5 rounded-xs shrink-0"
                        style={{ backgroundColor: lyr.color || '#94a3b8' }}
                      />
                      <span className={`truncate ${visible ? 'text-zinc-200' : 'text-zinc-500 line-through'}`}>
                        {lyr.name}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className="text-[10px] font-mono text-zinc-500 tabular-nums">{lyr.entity_count}</span>
                      {visible ? (
                        <Eye className="w-3 h-3 text-zinc-400" />
                      ) : (
                        <EyeOff className="w-3 h-3 text-zinc-600" />
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <canvas
          ref={canvasRef}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onDoubleClick={handleDoubleClick}
          onWheel={handleWheel}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          className={`w-full h-full block touch-none select-none ${isCrosshair ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'
            }`}
        />
      </div>
    </div>
  );
});

