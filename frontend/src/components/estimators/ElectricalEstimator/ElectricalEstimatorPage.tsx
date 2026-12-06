import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { SiblingPlanOption } from '../shared/revisionOverlay';
import { isRasterRawData } from '../shared/rasterCalibration';
import {
  Save,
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
  MapPin,
} from 'lucide-react';
import {
  CURRENT_ELEC_INFERENCE_VERSION,
  ElectricalParameters,
  ElectricalPointItem,
  ElectricalPointType,
} from './types';

export function isElecCacheStale(record: any): boolean {
  if (!record) return false;
  const hasData = Array.isArray(record.points) && record.points.length > 0;
  return hasData && (Number(record.inferenceVersion) || 0) < CURRENT_ELEC_INFERENCE_VERSION;
}

const ELEC_MARKER_META: Record<
  ElectricalPointType,
  { color: string; fill: string; short: string; label: string }
> = {
  light: { color: '#34d399', fill: 'rgba(52, 211, 153, 0.25)', short: 'L', label: 'Lights' },
  fan: { color: '#22d3ee', fill: 'rgba(34, 211, 238, 0.25)', short: 'F', label: 'Fans' },
  socket_6a: { color: '#fbbf24', fill: 'rgba(251, 191, 36, 0.25)', short: '6A', label: '6A / Aux' },
  switchboard: { color: '#f59e0b', fill: 'rgba(245, 158, 11, 0.30)', short: 'SB', label: 'Switchboards' },
  socket_16a: { color: '#fb7185', fill: 'rgba(251, 113, 133, 0.28)', short: '16A', label: '16A Power' },
  ac_point: { color: '#f43f5e', fill: 'rgba(244, 63, 94, 0.32)', short: 'AC', label: 'AC Units' },
  distribution_board: { color: '#a78bfa', fill: 'rgba(167, 139, 250, 0.35)', short: 'DB', label: 'MCB DB' },
};
import { calculateElectricalTakeoff } from './electricalMath';
import { cropRawDataToSheet } from '../../SheetSelectorModal';
import {
  CadEstimatorCanvas,
  CadEstimatorCanvasHandle,
  WorldBBox,
  TracedLinearRun,
  drawTracedLinearRuns,
  toggleCountPin,
  drawCountPins,
} from '../shared/CadEstimatorCanvas';
import { exportTakeoffReport, ReportExportPayload } from '../shared/reportExport';
import { TracedRunsChip } from '../shared/TracedRunsChip';
import { RatePresetBar } from '../shared/RatePresetBar';
import { mergeRatePresetIntoParams, useAutoApplyDefaultPreset } from '../shared/ratePresets';
import {
  analyzeCadLayers,
  inferElectricalFromCad,
  MepMeasurementMode,
} from '../shared/cadLayerInference';
import { EstimatorWorkstationShell } from '../shared/EstimatorWorkstationShell';

interface ElectricalEstimatorPageProps {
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

type ElecStep = 'scope' | 'points' | 'specs' | 'takeoff';

const DEFAULT_PARAMS: ElectricalParameters = {
  floorHeightM: 3.0,
  averageRunBetweenPointsM: 3.2,
  loopingWastagePct: 15,
  rateConduitPerM: 110,
  rateWire1_5PerM: 18,
  rateWire2_5PerM: 28,
  rateWire4_0PerM: 45,
  ratePerPointLabor: 350,
  currency: '₹',
};

const ELEC_ROLE_OPTIONS: { value: string; label: string }[] = [
  { value: 'conduit', label: 'Conduit / cable run' },
  { value: 'light', label: 'Lighting fixture' },
  { value: 'fan', label: 'Ceiling / exhaust fan' },
  { value: 'socket', label: '6A socket / switchboard' },
  { value: 'power', label: '16A power / AC point' },
  { value: 'db', label: 'Distribution board (DB)' },
  { value: 'annotation', label: 'Annotation / ignore' },
  { value: 'general', label: 'General geometry' },
];

export const ElectricalEstimatorPage: React.FC<ElectricalEstimatorPageProps> = ({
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
  const savedState = plan?.discipline_estimates?.electrical || plan?.electrical_estimate || {};

  const sheets = useMemo<any[]>(
    () => plan?.sheets || fullRawData?.sheets || rawData?.sheets || [],
    [plan?.sheets, fullRawData?.sheets, rawData?.sheets]
  );
  const [activeSheetId, setActiveSheetId] = useState<string>(() => {
    const initialSheets = plan?.sheets || fullRawData?.sheets || rawData?.sheets || [];
    return savedState.active_sheet_id || plan?.active_sheet_id || initialSheets[0]?.id || 'all';
  });
  const initialRecord = savedState.by_sheet?.[activeSheetId] || savedState;
  const isInitialCacheStale = isElecCacheStale(initialRecord);
  const hasSavedEstimate = Boolean(
    !isInitialCacheStale && initialRecord?.points && initialRecord.points.length > 0
  );

  const [step, setStep] = useState<ElecStep>('scope');
  const [notes, setNotes] = useState<string>(() => initialRecord?.notes || savedState.notes || '');
  const [bySheet, setBySheet] = useState<Record<string, any>>(() => savedState.by_sheet || {});
  const [versions, setVersions] = useState<any[]>(() => savedState.versions || []);

  const [params, setParams] = useState<ElectricalParameters>(() => ({
    ...DEFAULT_PARAMS,
    ...(initialRecord?.parameters || savedState.parameters || {}),
  }));
  const [points, setPoints] = useState<(ElectricalPointItem & { sourceLayer?: string })[]>(
    () => (hasSavedEstimate ? initialRecord?.points || [] : [])
  );
  const [roleOverrides, setRoleOverrides] = useState<Record<string, string>>(
    () => initialRecord?.roleOverrides || savedState.roleOverrides || {}
  );
  const [scanBox, setScanBox] = useState<WorldBBox | null>(
    () => initialRecord?.scanBox || savedState.scanBox || null
  );
  const [measurementMode, setMeasurementMode] = useState<MepMeasurementMode>(
    () => initialRecord?.measurementMode || savedState.measurementMode || 'measured'
  );
  const [lastScanNote, setLastScanNote] = useState<string>('');

  const [highlightedLayers, setHighlightedLayers] = useState<string[]>([]);
  const [highlightedMark, setHighlightedMark] = useState<string | null>(null);
  const [pointFilterType, setPointFilterType] = useState<ElectricalPointType | 'all'>('all');
  const [isSelectingBox, setIsSelectingBox] = useState(false);
  const [pickingAvgRun, setPickingAvgRun] = useState(false);
  const [pickingConduit, setPickingConduit] = useState(false);
  const [countTargetId, setCountTargetId] = useState<string | null>(null);
  const [tracedRuns, setTracedRuns] = useState<TracedLinearRun[]>(
    () => savedState.by_sheet?.[activeSheetId]?.tracedRuns || savedState.tracedRuns || []
  );
  const [isSaving, setIsSaving] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const canvasRef = useRef<CadEstimatorCanvasHandle | null>(null);
  const activeCountPoint = useMemo(
    () => (countTargetId ? points.find((p) => p.id === countTargetId) || null : null),
    [countTargetId, points]
  );

  const masterRawData = useMemo(() => fullRawData || rawData || null, [fullRawData, rawData]);
  const activeSheet = useMemo(
    () => sheets.find((s) => s.id === activeSheetId),
    [sheets, activeSheetId]
  );
  const activeSheetName = useMemo(
    () => (activeSheetId === 'all' ? 'All sheets combined' : activeSheet?.name || 'Sheet 1'),
    [activeSheetId, activeSheet]
  );
  const activeRaw = useMemo(() => {
    if (!masterRawData) return null;
    if (!activeSheet || activeSheetId === 'all') return masterRawData;
    return cropRawDataToSheet(masterRawData, activeSheet);
  }, [masterRawData, activeSheet, activeSheetId]);

  const handleSelectSheet = (newSheetId: string) => {
    if (newSheetId === activeSheetId) return;
    setBySheet((prev) => ({
      ...prev,
      [activeSheetId]: {
        sheetId: activeSheetId,
        sheetName: activeSheetName,
        parameters: params,
        points,
        roleOverrides,
        scanBox,
        measurementMode,
        tracedRuns,
        notes,
        summary,
        updatedAt: new Date().toISOString(),
      },
    }));
    const target = bySheet[newSheetId];
    const targetStale = isElecCacheStale(target);
    setActiveSheetId(newSheetId);
    if (newSheetId === 'all' && sheets.length > 1 && masterRawData) {
      setScanBox(null);
      const mergedByType = new Map<ElectricalPointType, ElectricalPointItem>();
      let totalConduit = 0;
      let anyMeasured = false;
      for (const sh of sheets) {
        const savedSh = sh.id === activeSheetId ? { points, parameters: params, measurementMode } : bySheet[sh.id];
        const useSaved = savedSh && !isElecCacheStale(savedSh) && savedSh.points?.length > 0;
        const shPts: ElectricalPointItem[] = useSaved
          ? savedSh.points
          : (() => {
              const r = inferElectricalFromCad(cropRawDataToSheet(masterRawData, sh), null, roleOverrides);
              if (r.measurementMode === 'measured') anyMeasured = true;
              totalConduit += r.measuredConduitM || 0;
              return r.points;
            })();
        if (useSaved) {
          if (savedSh.measurementMode === 'measured') anyMeasured = true;
          totalConduit += Number(savedSh.parameters?.measuredConduitM) || 0;
        }
        for (const p of shPts) {
          const cur = mergedByType.get(p.type);
          if (cur) {
            cur.count += p.count;
            cur.coords = [...(cur.coords || []), ...(p.coords || [])];
          } else {
            mergedByType.set(p.type, { ...p, coords: [...(p.coords || [])] });
          }
        }
      }
      const combinedPts = Array.from(mergedByType.values());
      const roundedCond = Math.round(totalConduit * 10) / 10;
      setPoints(combinedPts);
      setMeasurementMode(anyMeasured ? 'measured' : 'parametric_allowance');
      setParams((prev) => ({
        ...prev,
        measuredConduitM: roundedCond,
        useMeasuredConduit: roundedCond > 0,
      }));
      setLastScanNote(
        `Combined ${sheets.length} sheet(s): ${combinedPts.reduce((a, p) => a + p.count, 0)} points · ${roundedCond} m measured conduit`
      );
      return;
    }

    if (target && !targetStale) {
      setParams({ ...DEFAULT_PARAMS, ...(target.parameters || {}) });
      setPoints(target.points || []);
      setRoleOverrides(target.roleOverrides || {});
      setScanBox(target.scanBox || null);
      setMeasurementMode(target.measurementMode || 'measured');
      setTracedRuns(target.tracedRuns || []);
      setNotes(target.notes || '');
    } else if (masterRawData) {
      setTracedRuns([]);
      const targetBox = targetStale ? target?.scanBox || null : null;
      const targetOv = targetStale ? target?.roleOverrides || roleOverrides : roleOverrides;
      setScanBox(targetBox);
      setRoleOverrides(targetOv);
      const nextSheet = sheets.find((s) => s.id === newSheetId);
      const nextRaw =
        !nextSheet || newSheetId === 'all'
          ? masterRawData
          : cropRawDataToSheet(masterRawData, nextSheet);
      if (nextRaw) {
        const res = inferElectricalFromCad(nextRaw, targetBox, targetOv);
        setPoints(res.points);
        setMeasurementMode(res.measurementMode);
        setParams((prev) => ({
          ...DEFAULT_PARAMS,
          currency: prev.currency,
          ...res.paramPatch,
        }));
        setLastScanNote(res.summaryNote);
      }
    }
  };

  const layerStats = useMemo(
    () => analyzeCadLayers(activeRaw, 'electrical', scanBox, roleOverrides),
    [activeRaw, scanBox, roleOverrides]
  );

  const runCadInference = useCallback(
    (boxOverride?: WorldBBox | null, overridesOverride?: Record<string, string>, silent?: boolean) => {
      if (!activeRaw || isRasterRawData(activeRaw)) return;
      const res = inferElectricalFromCad(
        activeRaw,
        boxOverride !== undefined ? boxOverride : scanBox,
        overridesOverride || roleOverrides
      );
      setMeasurementMode(res.measurementMode);
      setPoints(res.points);
      setParams((prev) => ({ ...prev, ...res.paramPatch }));
      setLastScanNote(res.summaryNote);
      if (!silent) showToast(res.summaryNote);
    },
    [activeRaw, scanBox, roleOverrides, showToast]
  );

  useEffect(() => {
    if (!hasSavedEstimate && activeRaw && points.length === 0) {
      runCadInference(scanBox, roleOverrides, true);
      if (isInitialCacheStale) {
        showToast('Refreshed outdated electrical takeoff to v2 CAD engine');
      }
    }
  }, [hasSavedEstimate, activeRaw]); // eslint-disable-line react-hooks/exhaustive-deps

  const summary = useMemo(
    () => calculateElectricalTakeoff(params, points),
    [params, points]
  );

  const updateParam = <K extends keyof ElectricalParameters>(
    key: K,
    val: ElectricalParameters[K]
  ) => {
    setParams((prev) => ({ ...prev, [key]: val }));
  };

  useAutoApplyDefaultPreset('electrical', !hasSavedEstimate, (rates) => {
    setParams((prev) => mergeRatePresetIntoParams(prev, rates, 'electrical'));
  });

  const handleRoleChange = (layerName: string, newRole: string) => {
    const next = { ...roleOverrides, [layerName]: newRole };
    setRoleOverrides(next);
    runCadInference(scanBox, next, false);
  };

  const handleSave = async () => {
    setIsSaving(true);
    try {
      const updatedBySheet = {
        ...bySheet,
        [activeSheetId]: {
          sheetId: activeSheetId,
          sheetName: activeSheetName,
          inferenceVersion: CURRENT_ELEC_INFERENCE_VERSION,
          parameters: params,
          points,
          roleOverrides,
          scanBox,
          measurementMode,
          tracedRuns,
          notes,
          summary,
          updatedAt: new Date().toISOString(),
        },
      };
      const newVersion = {
        versionId: `v_${Date.now()}`,
        versionNumber: versions.length + 1,
        createdAt: new Date().toISOString(),
        sheetId: activeSheetId,
        sheetName: activeSheetName,
        notes,
        totalCost: summary.totalCost,
        snapshot: {
          activeSheetId,
          sheetName: activeSheetName,
          inferenceVersion: CURRENT_ELEC_INFERENCE_VERSION,
          parameters: params,
          points,
          roleOverrides,
          scanBox,
          measurementMode,
          tracedRuns,
          notes,
          summary,
        },
      };
      const nextVersions = [...versions, newVersion].slice(-20);
      setBySheet(updatedBySheet);
      setVersions(nextVersions);

      await onSaveEstimate({
        electrical_estimate: {
          active_sheet_id: activeSheetId,
          sheetName: activeSheetName,
          inferenceVersion: CURRENT_ELEC_INFERENCE_VERSION,
          notes,
          parameters: params,
          points,
          roleOverrides,
          scanBox,
          measurementMode,
          tracedRuns,
          summary,
          by_sheet: updatedBySheet,
          versions: nextVersions,
          updatedAt: new Date().toISOString(),
        },
      });
      showToast(`Saved Electrical estimate v${newVersion.versionNumber} (${activeSheetName})`);
    } catch {
      showToast('Failed to save estimate');
    } finally {
      setIsSaving(false);
    }
  };

  const handleRestoreVersion = (v: any) => {
    if (!v?.snapshot) return;
    const snap = v.snapshot;
    if (snap.activeSheetId) setActiveSheetId(snap.activeSheetId);
    if (snap.parameters) setParams({ ...DEFAULT_PARAMS, ...snap.parameters });
    if (snap.points) setPoints(snap.points);
    if (snap.roleOverrides) setRoleOverrides(snap.roleOverrides);
    setScanBox(snap.scanBox || null);
    setTracedRuns(snap.tracedRuns || []);
    setNotes(snap.notes || '');
    showToast(`Restored v${v.versionNumber} (${v.sheetName})`);
  };

  const handleExportCsv = () => {
    const rows = [
      ['Sheet', activeSheetName, '', '', ''],
      ['Estimator notes', notes || '-', '', '', ''],
      ['Item', 'Quantity', 'Unit', 'Rate', 'Amount'],
      [
        '25mm HMS PVC conduit & accessories',
        summary.totalConduitLengthM.toFixed(1),
        'm',
        String(params.rateConduitPerM),
        String(Math.round(summary.totalConduitLengthM * params.rateConduitPerM)),
      ],
      [
        '1.5 sq.mm FRLS copper wire (lighting/fan)',
        String(summary.wire1_5M),
        'm',
        String(params.rateWire1_5PerM),
        String(Math.round(summary.wire1_5M * params.rateWire1_5PerM)),
      ],
      [
        '2.5 sq.mm FRLS copper wire (6A circuit)',
        String(summary.wire2_5M),
        'm',
        String(params.rateWire2_5PerM),
        String(Math.round(summary.wire2_5M * params.rateWire2_5PerM)),
      ],
      [
        '4.0 sq.mm FRLS copper wire (16A / AC)',
        String(summary.wire4_0M),
        'm',
        String(params.rateWire4_0PerM),
        String(Math.round(summary.wire4_0M * params.rateWire4_0PerM)),
      ],
      ['Green copper earth wire', String(summary.earthWireM), 'm', '14', String(summary.earthWireM * 14)],
      [
        'Point wiring labor',
        String(summary.totalPoints),
        'pts',
        String(params.ratePerPointLabor),
        String(summary.totalLaborCost),
      ],
      ['Total estimated cost', '', '', '', String(summary.totalCost)],
    ];
    const csv = rows.map((r) => r.map((c) => `"${c}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(plan?.title || plan?.name || 'electrical').replace(/\s+/g, '_')}_Electrical_BOQ.csv`;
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
    const payload: ReportExportPayload = {
      plan_name: plan?.title || plan?.name || 'Electrical Plan',
      project_name: plan?.project_name || '',
      sheet_name: activeSheetName,
      discipline: 'Electrical',
      currency: params.currency,
      notes: notes.trim(),
      summary_metrics: [
        { label: 'Total Points', value: String(summary.totalPoints) },
        { label: 'Conduit Length', value: `${summary.totalConduitLengthM.toFixed(1)} m` },
        { label: 'Total FRLS Wire', value: `${summary.wire1_5M + summary.wire2_5M + summary.wire4_0M} m` },
      ],
      line_items: [
        { category: 'Conduit', item: '25mm HMS PVC conduit & accessories', qty: summary.totalConduitLengthM, unit: 'm', rate: params.rateConduitPerM },
        { category: 'Wiring', item: '1.5 sq.mm FRLS copper wire (lighting/fan)', qty: summary.wire1_5M, unit: 'm', rate: params.rateWire1_5PerM },
        { category: 'Wiring', item: '2.5 sq.mm FRLS copper wire (6A circuit)', qty: summary.wire2_5M, unit: 'm', rate: params.rateWire2_5PerM },
        { category: 'Wiring', item: '4.0 sq.mm FRLS copper wire (16A / AC)', qty: summary.wire4_0M, unit: 'm', rate: params.rateWire4_0PerM },
        { category: 'Earthing', item: 'Green copper earth wire', qty: summary.earthWireM, unit: 'm', rate: 14 },
        { category: 'Labor', item: 'Point wiring labor', qty: summary.totalPoints, unit: 'pts', rate: params.ratePerPointLabor },
      ],
      schedules: [
        {
          title: 'Electrical Point Schedule',
          headers: ['Point Group', 'Type', 'Qty', 'Wall Drop (m)'],
          rows: points.map((p) => [p.name, p.type, p.count, p.dropHeightM]),
        },
      ],
      legend_items: [
        ...(Object.values(ELEC_MARKER_META).map((m) => ({ label: m.label, color: m.color }))),
        ...(tracedRuns.length > 0 ? [{ label: 'Traced Conduit Runs', color: '#22d3ee' }] : []),
      ],
      canvas_png_base64: canvasPng,
    };
    setIsExporting(true);
    try {
      await exportTakeoffReport(
        format,
        payload,
        `${plan?.title || plan?.name || 'electrical'}_${activeSheetName}_BOQ`
      );
      showToast(`Exported ${format.toUpperCase()} report`);
    } catch (err: any) {
      showToast(err?.message || `Failed to export ${format.toUpperCase()}`);
    } finally {
      setIsExporting(false);
    }
  };

  // IS 732 circuit loading audit
  const auditChecks = useMemo(() => {
    const lightFanPts = points
      .filter((p) => p.type === 'light' || p.type === 'fan' || p.type === 'socket_6a')
      .reduce((a, p) => a + p.count, 0);
    const minLightCircuits = Math.max(1, Math.ceil(lightFanPts / 10));
    const dbCount = points
      .filter((p) => p.type === 'distribution_board')
      .reduce((a, p) => a + p.count, 0);

    return [
      {
        ok: lightFanPts <= minLightCircuits * 10,
        title: 'IS 732 sub-circuit point limit (max 10 pts / 800W)',
        detail: `${lightFanPts} light/fan/6A points → recommend at least ${minLightCircuits} lighting sub-circuit(s)`,
      },
      {
        ok: dbCount >= 1,
        title: 'MCB distribution board provision',
        detail:
          dbCount >= 1
            ? `${dbCount} distribution board(s) included in schedule`
            : 'No DB listed — add at least 1 MCB distribution board for circuit protection',
      },
      {
        ok: summary.earthWireM > 0,
        title: 'IS 3043 continuous protective earthing',
        detail: `${summary.earthWireM} m dedicated FRLS earth conductor included across ${summary.totalConduitLengthM} m conduit`,
      },
    ];
  }, [points, summary]);

  const renderElecOverlay = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      worldToScreen: (wx: number, wy: number) => [number, number],
      zoom: number
    ) => {
      for (const pt of points) {
        if (!pt.coords || pt.coords.length === 0) continue;
        if (pointFilterType !== 'all' && pt.type !== pointFilterType) continue;
        const meta = ELEC_MARKER_META[pt.type];
        const isHi =
          Boolean(pt.sourceLayer && highlightedLayers.includes(pt.sourceLayer)) ||
          pointFilterType === pt.type ||
          (highlightedMark === 'DB' && pt.type === 'distribution_board');

        const baseRadius = pt.type === 'distribution_board' || pt.type === 'ac_point' ? 7 : 5.5;
        const rad = Math.max(4, Math.min(13, baseRadius + Math.log10(Math.max(1, zoom)) * 2.5));

        ctx.save();
        ctx.strokeStyle = meta.color;
        ctx.fillStyle = meta.fill;
        ctx.lineWidth = isHi ? 2.4 : 1.5;

        for (const [wx, wy] of pt.coords) {
          const [sx, sy] = worldToScreen(wx, wy);
          ctx.beginPath();
          if (pt.type === 'distribution_board' || pt.type === 'switchboard') {
            ctx.rect(sx - rad, sy - rad, rad * 2, rad * 2);
          } else {
            ctx.arc(sx, sy, rad, 0, Math.PI * 2);
          }
          ctx.fill();
          ctx.stroke();

          if (zoom >= 8 || isHi) {
            ctx.font = '600 9px ui-monospace, monospace';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'bottom';
            ctx.fillStyle = meta.color;
            ctx.fillText(meta.short, sx, sy - rad - 2);
            ctx.fillStyle = meta.fill;
          }
        }
        ctx.restore();
      }
      if (tracedRuns.length > 0) {
        drawTracedLinearRuns(ctx, worldToScreen, zoom, tracedRuns);
      }
      if (countTargetId) {
        const activePt = points.find((p) => p.id === countTargetId);
        if (activePt?.coords?.length) {
          drawCountPins(
            ctx,
            worldToScreen,
            activePt.coords,
            ELEC_MARKER_META[activePt.type].color,
            true
          );
        }
      }
    },
    [points, pointFilterType, highlightedLayers, highlightedMark, tracedRuns, countTargetId]
  );

  return (
    <EstimatorWorkstationShell
      onBack={onBack}
      title={plan?.title || plan?.name || 'Electrical takeoff'}
      subtitle="Electrical · IS 732"
      headerCenter={
        <div className="hidden xl:flex items-center gap-6 text-xs tabular-nums">
          <div>
            <span className="text-zinc-500 mr-1.5">Points</span>
            <span className="text-zinc-100 font-medium">{summary.totalPoints}</span>
          </div>
          <div>
            <span className="text-zinc-500 mr-1.5">Conduit</span>
            <span className="text-zinc-100 font-medium">{summary.totalConduitLengthM} m</span>
          </div>
          <div>
            <span className="text-zinc-500 mr-1.5">FRLS wire</span>
            <span className="text-zinc-100 font-medium">
              {summary.wire1_5M + summary.wire2_5M + summary.wire4_0M} m
            </span>
          </div>
          <div>
            <span className="text-zinc-500 mr-1.5">Estimate</span>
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
      onExportCsv={handleExportCsv}
      onExportXlsx={() => handleExportReport('xlsx')}
      onExportPdf={() => handleExportReport('pdf')}
      isExporting={isExporting}
      onSave={handleSave}
      isSaving={isSaving}
      steps={[
        { id: 'scope', num: '1', label: 'Scope & layers' },
        { id: 'points', num: '2', label: 'Point schedule' },
        { id: 'specs', num: '3', label: 'Conduit & rates' },
        { id: 'takeoff', num: '4', label: 'BOQ & audit' },
      ]}
      activeStep={step}
      onStepChange={setStep}
      isCanvasToolActive={isSelectingBox || pickingAvgRun || pickingConduit || Boolean(countTargetId)}
      canvas={
        <CadEstimatorCanvas
          ref={canvasRef}
          rawData={activeRaw}
          fullRawData={masterRawData}
          sheets={sheets}
          activeSheetId={activeSheetId}
          onSelectSheetId={(nextId) => {
            setCountTargetId(null);
            handleSelectSheet(nextId);
          }}
          siblingPlans={siblingPlans}
          onLoadSiblingPlanRaw={onLoadSiblingPlanRaw}
          onCalibrateScale={onCalibrateScale}
          shareToken={plan?.share_token}
          highlightedLayers={highlightedLayers}
          highlightedMark={highlightedMark}
          layoutBox={scanBox}
          boxSelectLabel={isSelectingBox ? 'Drag box around electrical layout to scope points' : null}
          onBoxSelected={(bbox) => {
            setScanBox(bbox);
            setIsSelectingBox(false);
            runCadInference(bbox, roleOverrides, false);
          }}
          twoPointPickLabel={
            pickingAvgRun ? 'Click 2 points on CAD to measure typical conduit run between points' : null
          }
          onTwoPointPicked={(distM) => {
            updateParam('averageRunBetweenPointsM', Math.round(distM * 100) / 100);
            setPickingAvgRun(false);
            showToast(`Set average point run to ${distM.toFixed(2)} m`);
          }}
          polylinePickLabel={
            pickingConduit ? 'Trace conduit run corners on CAD (OSNAP)' : null
          }
          polylinePickColor="#22d3ee"
          onPolylinePicked={({ points: pts, totalLengthM }) => {
            if (pts.length < 2 || totalLengthM < 0.05) {
              showToast('Traced conduit run must be at least 0.05 m — undo or add another corner');
              return false;
            }
            const addedM = Math.round(totalLengthM * 10) / 10;
            const newRun: TracedLinearRun = {
              id: `elec_run_${Date.now()}`,
              category: 'measuredConduitM',
              points: pts,
              lengthM: addedM,
              color: '#22d3ee',
            };
            setTracedRuns((prev) => [...prev, newRun]);
            const cur = params.measuredConduitM ?? 0;
            setParams((prev) => ({
              ...prev,
              measuredConduitM: Math.round((cur + addedM) * 10) / 10,
              useMeasuredConduit: true,
            }));
            setPickingConduit(false);
            showToast(`Added ${addedM.toFixed(1)} m conduit run (${pts.length - 1} segs)`);
          }}
          countPickLabel={
            activeCountPoint ? `Click on CAD to count "${activeCountPoint.name}"` : null
          }
          countPickCount={activeCountPoint?.count ?? 0}
          countPickColor={
            activeCountPoint ? ELEC_MARKER_META[activeCountPoint.type].color : '#f59e0b'
          }
          onCountClickWorld={(wx, wy, hitRadiusWorld) => {
            if (!activeCountPoint) return;
            const { nextCoords, action } = toggleCountPin(
              activeCountPoint.coords || [],
              wx,
              wy,
              hitRadiusWorld
            );
            setPoints((prev) =>
              prev.map((p) =>
                p.id === activeCountPoint.id
                  ? {
                      ...p,
                      coords: nextCoords.length > 0 ? nextCoords : undefined,
                      count: action === 'added' ? p.count + 1 : Math.max(0, p.count - 1),
                    }
                  : p
              )
            );
          }}
          onCountUndo={() => {
            if (!activeCountPoint?.coords?.length) return;
            setPoints((prev) =>
              prev.map((p) =>
                p.id === activeCountPoint.id && p.coords?.length
                  ? {
                      ...p,
                      coords: p.coords.length > 1 ? p.coords.slice(0, -1) : undefined,
                      count: Math.max(0, p.count - 1),
                    }
                  : p
              )
            );
          }}
          renderCustomOverlay={renderElecOverlay}
          onCancelExternalTool={() => {
            setIsSelectingBox(false);
            setPickingAvgRun(false);
            setPickingConduit(false);
            setCountTargetId(null);
          }}
        />
      }
      panel={
        <>
          {step === 'scope' && (
            <>
              {isRasterRawData(activeRaw) && (
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-400/30 text-[11px] text-amber-200">
                  Raster blueprint — calibrate scale on the drawing above, then use Polyline conduit trace and Count Pins to digitize electrical quantities.
                </div>
              )}
              <div className="p-3.5 rounded-xl bg-zinc-900/70 border border-white/[0.08] space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-xs font-medium text-zinc-100">Electrical layer & symbol detection</h2>
                      <span
                        className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                          measurementMode === 'parametric_allowance'
                            ? 'bg-amber-400/15 text-amber-300 border-amber-400/30'
                            : 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                        }`}
                      >
                        {measurementMode === 'parametric_allowance' ? 'Parametric allowance' : 'Measured from CAD'}
                      </span>
                    </div>
                    <p className="text-[11px] text-zinc-400 mt-0.5">
                      Counts fixture symbols, switchboard tags, and conduit polylines; falls back to room-by-room load inference on architectural plans
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => setIsSelectingBox((v) => !v)}
                      className={`inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-2.5 py-1.5 rounded-lg text-xs border ${isSelectingBox
                          ? 'bg-amber-400/15 text-amber-300 border-amber-400/40'
                          : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border-white/[0.08]'
                        }`}
                    >
                      <Crop className="w-3.5 h-3.5" />
                      <span>{scanBox ? 'Re-crop' : 'Crop area'}</span>
                    </button>
                    {scanBox && (
                      <button
                        onClick={() => {
                          setScanBox(null);
                          runCadInference(null, roleOverrides, false);
                        }}
                        className="min-w-[40px] min-h-[40px] sm:min-w-0 sm:min-h-0 p-2 sm:p-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-400 border border-white/[0.08] inline-flex items-center justify-center"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <button
                      onClick={() => runCadInference(scanBox, roleOverrides, false)}
                      className="inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-amber-400 hover:bg-amber-300 text-zinc-950"
                    >
                      <Scan className="w-3.5 h-3.5" />
                      <span>Scan CAD</span>
                    </button>
                  </div>
                </div>
                {measurementMode === 'parametric_allowance' && (
                  <div className="flex items-start gap-2.5 text-[11px] text-amber-200 bg-amber-400/10 border border-amber-400/30 rounded-lg px-3 py-2">
                    <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <div className="font-medium text-amber-300">
                        No MEP Layers Found — Parametric Allowance Mode
                      </div>
                      <p className="text-amber-200/80 mt-0.5">
                        No dedicated electrical layers or symbol callouts exist on this sheet (0.0 m CAD-measured conduit). Point counts use editable room-based allowances until electrical layers are mapped below.
                      </p>
                    </div>
                  </div>
                )}
                {lastScanNote && (
                  <div className="text-[11px] text-zinc-300 bg-zinc-950/80 border border-white/[0.06] rounded-lg px-3 py-2 tabular-nums">
                    {lastScanNote}
                  </div>
                )}
                {points.some((p) => p.coords && p.coords.length > 0) && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px]">
                    <span className="text-zinc-500 mr-0.5">Overlay:</span>
                    <button
                      onClick={() => setPointFilterType('all')}
                      className={`px-2 py-0.5 rounded border ${
                        pointFilterType === 'all'
                          ? 'bg-zinc-800 text-zinc-100 border-white/20'
                          : 'bg-zinc-950 text-zinc-400 border-white/[0.06]'
                      }`}
                    >
                      All pts
                    </button>
                    {(Object.keys(ELEC_MARKER_META) as ElectricalPointType[]).map((tKey) => {
                      const count = points
                        .filter((p) => p.type === tKey)
                        .reduce((a, p) => a + p.count, 0);
                      if (count === 0) return null;
                      const m = ELEC_MARKER_META[tKey];
                      const active = pointFilterType === tKey;
                      return (
                        <button
                          key={tKey}
                          onClick={() => setPointFilterType(active ? 'all' : tKey)}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border tabular-nums ${
                            active
                              ? 'bg-zinc-800 text-zinc-100 border-white/25'
                              : 'bg-zinc-950 text-zinc-300 border-white/[0.06]'
                          }`}
                        >
                          <span
                            className="w-2 h-2 rounded-full"
                            style={{ backgroundColor: m.color }}
                          />
                          <span>
                            {m.label} ({count})
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-white/[0.08] bg-zinc-900/40 overflow-hidden">
                <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-medium text-zinc-200">
                    <Layers className="w-3.5 h-3.5 text-zinc-400" />
                    <span>CAD layers ({layerStats.length})</span>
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
                <div className="max-h-[360px] overflow-y-auto divide-y divide-white/[0.05]">
                  {layerStats.map((st) => {
                    const isHi = highlightedLayers.includes(st.name);
                    return (
                      <div
                        key={st.name}
                        onClick={() =>
                          setHighlightedLayers((prev) => (prev.includes(st.name) ? [] : [st.name]))
                        }
                        className={`px-3.5 py-2 flex items-center justify-between gap-2 text-xs cursor-pointer ${isHi ? 'bg-amber-400/10' : 'hover:bg-zinc-900/80'
                          }`}
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <span
                            className="w-2.5 h-2.5 rounded-sm shrink-0 border border-white/20"
                            style={{ backgroundColor: st.color }}
                          />
                          <span className="text-zinc-200 truncate font-mono text-[11px]">{st.name}</span>
                        </div>
                        <div className="flex items-center gap-2 sm:gap-3 shrink-0 tabular-nums">
                          <span className="text-[11px] text-zinc-400">
                            {st.circleArcCount > 0
                              ? `${st.circleArcCount} sym`
                              : `${st.lineLengthM} m`}
                          </span>
                          <select
                            value={st.inferredRole}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => handleRoleChange(st.name, e.target.value)}
                            className="bg-zinc-950 text-zinc-200 text-[11px] rounded-md px-2 py-1.5 sm:py-1 border border-white/[0.08] max-w-[130px] sm:max-w-none"
                          >
                            {ELEC_ROLE_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          )}

          {step === 'points' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-zinc-300">
                  Detected electrical points ({summary.totalPoints})
                </span>
                <button
                  onClick={() =>
                    setPoints((prev) => [
                      ...prev,
                      {
                        id: `ep_${Date.now()}`,
                        name: 'Additional point group',
                        type: 'light',
                        count: 4,
                        dropHeightM: 0.4,
                      },
                    ])
                  }
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-white/[0.08]"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add point row</span>
                </button>
              </div>

              {points.map((pt) => (
                <div
                  key={pt.id}
                  onClick={() => {
                    if (pt.sourceLayer) setHighlightedLayers([pt.sourceLayer]);
                    setHighlightedMark(pt.type === 'distribution_board' ? 'DB' : null);
                  }}
                  className="p-3 rounded-xl bg-zinc-900/60 hover:bg-zinc-900 border border-white/[0.08] space-y-2 cursor-pointer"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <input
                      value={pt.name}
                      onChange={(e) =>
                        setPoints((prev) =>
                          prev.map((p) => (p.id === pt.id ? { ...p, name: e.target.value } : p))
                        )
                      }
                      className="bg-zinc-950 text-xs font-medium text-zinc-100 px-2.5 py-1.5 sm:py-1 rounded-md border border-white/[0.08] flex-1 min-w-[140px]"
                    />
                    {pt.sourceLayer && (
                      <span className="text-[10px] font-mono text-zinc-400 px-1.5 py-0.5 rounded bg-zinc-950 border border-white/[0.06] truncate max-w-[120px]">
                        {pt.sourceLayer}
                      </span>
                    )}
                    <button
                      type="button"
                      title="Click on CAD to count pins for this point group"
                      onClick={(e) => {
                        e.stopPropagation();
                        setIsSelectingBox(false);
                        setPickingAvgRun(false);
                        setPickingConduit(false);
                        setCountTargetId(pt.id);
                      }}
                      className={`min-h-[36px] sm:min-h-0 px-2 py-1 rounded inline-flex items-center gap-1 text-[11px] font-medium transition-colors ${
                        countTargetId === pt.id
                          ? 'bg-amber-400 text-zinc-950'
                          : 'bg-zinc-800 hover:bg-amber-400 hover:text-zinc-950 text-zinc-200'
                      }`}
                    >
                      <MapPin className="w-3 h-3" />
                      <span>Count</span>
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        if (countTargetId === pt.id) setCountTargetId(null);
                        setPoints((prev) => prev.filter((p) => p.id !== pt.id));
                      }}
                      className="min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 p-1 text-zinc-500 hover:text-rose-400 inline-flex items-center justify-center"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  {pt.coords && pt.coords.length > 0 && (
                    <div className="flex items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-950 text-zinc-300 border border-white/[0.08] tabular-nums">
                        <span
                          className="w-2 h-2 rounded-full"
                          style={{ backgroundColor: ELEC_MARKER_META[pt.type].color }}
                        />
                        <span>
                          {pt.coords.length} {pt.coords.length === 1 ? 'pin' : 'pins'}
                        </span>
                        <button
                          type="button"
                          title="Clear pins and subtract from quantity"
                          onClick={(e) => {
                            e.stopPropagation();
                            const pinCount = pt.coords?.length || 0;
                            setPoints((prev) =>
                              prev.map((p) =>
                                p.id === pt.id
                                  ? {
                                      ...p,
                                      coords: undefined,
                                      count: Math.max(0, p.count - pinCount),
                                    }
                                  : p
                              )
                            );
                            showToast(`Cleared ${pinCount} pin(s) from ${pt.name}`);
                          }}
                          className="min-w-[24px] min-h-[24px] sm:min-w-0 sm:min-h-0 ml-0.5 text-zinc-400 hover:text-rose-400 inline-flex items-center justify-center"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs tabular-nums">
                    <label className="space-y-1">
                      <span className="text-[11px] text-zinc-400">Category</span>
                      <select
                        value={pt.type}
                        onChange={(e) =>
                          setPoints((prev) =>
                            prev.map((p) =>
                              p.id === pt.id
                                ? { ...p, type: e.target.value as ElectricalPointType }
                                : p
                            )
                          )
                        }
                        className="w-full bg-zinc-950 text-zinc-100 px-2 py-1 rounded border border-white/[0.08]"
                      >
                        <option value="light">Light point</option>
                        <option value="fan">Fan point</option>
                        <option value="socket_6a">6A socket</option>
                        <option value="socket_16a">16A power</option>
                        <option value="ac_point">AC point</option>
                        <option value="switchboard">Switchboard</option>
                        <option value="distribution_board">MCB DB</option>
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] text-zinc-400">Quantity</span>
                      <input
                        type="number"
                        min="0"
                        value={pt.count}
                        onChange={(e) =>
                          setPoints((prev) =>
                            prev.map((p) =>
                              p.id === pt.id ? { ...p, count: Number(e.target.value) || 0 } : p
                            )
                          )
                        }
                        className="w-full bg-zinc-950 text-zinc-100 px-2 py-1 rounded border border-white/[0.08]"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] text-zinc-400">Wall drop (m)</span>
                      <input
                        type="number"
                        step="0.1"
                        value={pt.dropHeightM}
                        onChange={(e) =>
                          setPoints((prev) =>
                            prev.map((p) =>
                              p.id === pt.id
                                ? { ...p, dropHeightM: Number(e.target.value) || 0 }
                                : p
                            )
                          )
                        }
                        className="w-full bg-zinc-950 text-zinc-100 px-2 py-1 rounded border border-white/[0.08]"
                      />
                    </label>
                  </div>
                </div>
              ))}
            </div>
          )}

          {step === 'specs' && (
            <div className="space-y-4 text-xs tabular-nums">
              <RatePresetBar
                discipline="electrical"
                currentParams={params}
                onApplyRates={(rates) =>
                  setParams((prev) => mergeRatePresetIntoParams(prev, rates, 'electrical'))
                }
                showToast={showToast}
              />
              <div className="p-3.5 rounded-xl bg-zinc-900/60 border border-white/[0.08] space-y-3">
                <h3 className="font-medium text-zinc-200">Conduit routing & looping parameters</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="space-y-1">
                    <span className="text-zinc-400">Avg horizontal run / pt (m)</span>
                    <div className="flex gap-1">
                      <input
                        type="number"
                        step="0.1"
                        value={params.averageRunBetweenPointsM}
                        onChange={(e) =>
                          updateParam('averageRunBetweenPointsM', Number(e.target.value) || 3)
                        }
                        className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                      />
                      <button
                        type="button"
                        onClick={() => setPickingAvgRun(true)}
                        className="px-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200"
                        title="Measure run on CAD"
                      >
                        <Ruler className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Looping & termination (%)</span>
                    <input
                      type="number"
                      value={params.loopingWastagePct}
                      onChange={(e) => updateParam('loopingWastagePct', Number(e.target.value) || 0)}
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <div className="space-y-1 sm:col-span-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-zinc-400">CAD-measured horizontal conduit (m)</span>
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-zinc-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={params.useMeasuredConduit !== false && (params.measuredConduitM || 0) > 0}
                          onChange={(e) => updateParam('useMeasuredConduit', e.target.checked)}
                          className="rounded border-white/20 bg-zinc-950 accent-amber-400"
                        />
                        <span>Use CAD conduit run</span>
                      </label>
                    </div>
                    <div className="flex gap-1">
                      <input
                        type="number"
                        step="0.5"
                        min="0"
                        value={params.measuredConduitM ?? 0}
                        onChange={(e) => {
                          const v = Math.max(0, Number(e.target.value) || 0);
                          updateParam('measuredConduitM', v);
                          if (v > 0) updateParam('useMeasuredConduit', true);
                        }}
                        className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setPickingAvgRun(false);
                          setPickingConduit(true);
                        }}
                        className="min-h-[34px] sm:min-h-0 px-2.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 inline-flex items-center gap-1 text-[11px] font-medium shrink-0"
                        title="Trace multi-segment conduit run on CAD (OSNAP)"
                      >
                        <Ruler className="w-3.5 h-3.5" />
                        <span>Trace on CAD</span>
                      </button>
                    </div>
                    <TracedRunsChip
                      runs={tracedRuns.filter((r) => r.category === 'measuredConduitM')}
                      color="#22d3ee"
                      onDeleteRun={(runId) => {
                        const target = tracedRuns.find((r) => r.id === runId);
                        if (!target) return;
                        setTracedRuns((prev) => prev.filter((r) => r.id !== runId));
                        const cur = params.measuredConduitM ?? 0;
                        updateParam(
                          'measuredConduitM',
                          Math.max(0, Math.round((cur - target.lengthM) * 10) / 10)
                        );
                        showToast(`Removed conduit run (-${target.lengthM.toFixed(1)} m)`);
                      }}
                    />
                  </div>
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-zinc-900/60 border border-white/[0.08] space-y-3">
                <h3 className="font-medium text-zinc-200">Unit rates ({params.currency})</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="space-y-1">
                    <span className="text-zinc-400">25mm PVC conduit / m</span>
                    <input
                      type="number"
                      value={params.rateConduitPerM}
                      onChange={(e) => updateParam('rateConduitPerM', Number(e.target.value) || 0)}
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">Point wiring labor / pt</span>
                    <input
                      type="number"
                      value={params.ratePerPointLabor}
                      onChange={(e) => updateParam('ratePerPointLabor', Number(e.target.value) || 0)}
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">1.5 sq.mm FRLS / m</span>
                    <input
                      type="number"
                      value={params.rateWire1_5PerM}
                      onChange={(e) => updateParam('rateWire1_5PerM', Number(e.target.value) || 0)}
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">2.5 sq.mm FRLS / m</span>
                    <input
                      type="number"
                      value={params.rateWire2_5PerM}
                      onChange={(e) => updateParam('rateWire2_5PerM', Number(e.target.value) || 0)}
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-zinc-400">4.0 sq.mm FRLS / m</span>
                    <input
                      type="number"
                      value={params.rateWire4_0PerM}
                      onChange={(e) => updateParam('rateWire4_0PerM', Number(e.target.value) || 0)}
                      className="w-full bg-zinc-950 px-2.5 py-1.5 rounded-lg border border-white/[0.08]"
                    />
                  </label>
                </div>
              </div>
            </div>
          )}

          {step === 'takeoff' && (
            <div className="space-y-4">
              <div className="rounded-xl border border-white/[0.08] bg-zinc-900/50 overflow-hidden">
                <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center justify-between">
                  <div>
                    <span className="text-xs font-medium text-zinc-200">Electrical bill of quantities</span>
                    <span className="ml-2 text-[10px] font-mono text-amber-300 bg-amber-400/10 border border-amber-400/20 px-1.5 py-0.5 rounded">
                      {activeSheetName}
                    </span>
                    <span
                      className={`ml-1.5 text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                        measurementMode === 'parametric_allowance'
                          ? 'bg-amber-400/15 text-amber-300 border-amber-400/30'
                          : 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                      }`}
                    >
                      {measurementMode === 'parametric_allowance' ? 'Parametric' : 'Measured'}
                    </span>
                  </div>
                  <span className="text-xs font-semibold text-amber-400 tabular-nums">
                    {params.currency}
                    {summary.totalCost.toLocaleString()}
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[380px] text-xs tabular-nums">
                    <thead className="text-zinc-400 border-b border-white/[0.06] text-left">
                      <tr>
                        <th className="py-2 px-3 font-normal">Item</th>
                        <th className="py-2 px-2 font-normal text-right">Qty</th>
                        <th className="py-2 px-3 font-normal text-right">Amount</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.05]">
                      <tr>
                        <td className="py-2 px-3 text-zinc-200">
                          25mm HMS PVC conduit{' '}
                          <span className="text-[10px] text-zinc-400">
                            ({summary.usedMeasuredConduit ? 'Measured CAD' : 'Parametric'})
                          </span>
                        </td>
                        <td className="py-2 px-2 text-right text-zinc-300">
                          {summary.totalConduitLengthM} m
                        </td>
                        <td className="py-2 px-3 text-right text-zinc-100">
                          {params.currency}
                          {Math.round(
                            summary.totalConduitLengthM * params.rateConduitPerM
                          ).toLocaleString()}
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 px-3 text-zinc-200">1.5 sq.mm FRLS copper wire</td>
                        <td className="py-2 px-2 text-right text-zinc-300">{summary.wire1_5M} m</td>
                        <td className="py-2 px-3 text-right text-zinc-100">
                          {params.currency}
                          {Math.round(summary.wire1_5M * params.rateWire1_5PerM).toLocaleString()}
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 px-3 text-zinc-200">2.5 sq.mm FRLS copper wire</td>
                        <td className="py-2 px-2 text-right text-zinc-300">{summary.wire2_5M} m</td>
                        <td className="py-2 px-3 text-right text-zinc-100">
                          {params.currency}
                          {Math.round(summary.wire2_5M * params.rateWire2_5PerM).toLocaleString()}
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 px-3 text-zinc-200">4.0 sq.mm FRLS copper wire</td>
                        <td className="py-2 px-2 text-right text-zinc-300">{summary.wire4_0M} m</td>
                        <td className="py-2 px-3 text-right text-zinc-100">
                          {params.currency}
                          {Math.round(summary.wire4_0M * params.rateWire4_0PerM).toLocaleString()}
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 px-3 text-zinc-200">Protective earth conductor</td>
                        <td className="py-2 px-2 text-right text-zinc-300">{summary.earthWireM} m</td>
                        <td className="py-2 px-3 text-right text-zinc-100">
                          {params.currency}
                          {(summary.earthWireM * 14).toLocaleString()}
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 px-3 text-zinc-200">Point wiring installation labor</td>
                        <td className="py-2 px-2 text-right text-zinc-300">
                          {summary.totalPoints} pts
                        </td>
                        <td className="py-2 px-3 text-right text-zinc-100">
                          {params.currency}
                          {summary.totalLaborCost.toLocaleString()}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="p-3 rounded-xl bg-zinc-900/50 border border-white/[0.08] space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-zinc-300 font-medium">Estimator notes ({activeSheetName})</span>
                </div>
                <textarea
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Add circuit grouping assumptions, DB location notes, or cable tray exclusions..."
                  className="w-full bg-zinc-950 text-xs text-zinc-100 px-2.5 py-1.5 rounded-lg border border-white/[0.08] resize-none"
                />
              </div>

              <div className="space-y-2">
                <h3 className="text-xs font-medium text-zinc-300">IS 732 / IS 3043 checks</h3>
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
                      <div className="text-zinc-400 text-[11px] mt-0.5 tabular-nums">{c.detail}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      }
      footer={
        <>
          <span className="text-zinc-500 tabular-nums truncate min-w-0">
            {summary.totalPoints} points · {summary.totalConduitLengthM} m conduit
          </span>
          {step !== 'takeoff' ? (
            <button
              onClick={() =>
                setStep(
                  step === 'scope' ? 'points' : step === 'points' ? 'specs' : 'takeoff'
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
              <span>Save takeoff</span>
            </button>
          )}
        </>
      }
    />
  );
};
