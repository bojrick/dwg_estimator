import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  Maximize2,
  ZoomIn,
  ZoomOut,
  Plus,
  Trash2,
  Check,
  X,
  FileCode2,
  Square,
  Eye,
  Layers,
  Files,
  CheckSquare,
  Wand2,
  RefreshCw,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import { authFetch } from '../auth';
import { logWarn } from '../utils/logger';

export interface SheetConfig {
  id: string;
  name: string;
  description: string;
  file_id?: string;
  source_file?: string;
  layer?: string;
  category?: string;
  view_type?: string;
  sheet_number?: string;
  detection_source?: 'frame' | 'island' | 'layout';
  entity_count?: number;
  title_block_texts?: string[];
  ai_keep?: boolean;
  ai_reason?: string;
  bbox: {
    min_x: number;
    min_y: number;
    max_x: number;
    max_y: number;
    width: number;
    height: number;
  };
  is_custom_window?: boolean;
}

export interface CadFileInfo {
  fileId: string;
  filename: string;
  name?: string;
  rawData: any;
  sheets?: any[];
  scaleToM?: number;
  unitName?: string;
}

interface SheetSelectorModalProps {
  planTitle: string;
  dwgFilename: string;
  rawData: any;
  initialSheets?: any[];
  filesData?: CadFileInfo[];
  onConfirm: (data: {
    planTitle: string;
    sheets: SheetConfig[];
    activeSheetId: string;
  }) => void;
  onCancel: () => void;
  saving?: boolean;
  saveError?: string | null;
  onDismissSaveError?: () => void;
}

export const SheetSelectorModal: React.FC<SheetSelectorModalProps> = ({
  planTitle: initialPlanTitle,
  dwgFilename,
  rawData,
  initialSheets = [],
  filesData,
  onConfirm,
  onCancel,
  saving = false,
  saveError = null,
  onDismissSaveError,
}) => {
  const hasMultipleFiles = Boolean(filesData && filesData.length > 1);

  const normalizedFiles = filesData?.map((f: any, idx: number) => ({
    ...f,
    fileId: f.fileId || f.file_id || `file_${idx}`,
    rawData: f.rawData || f.raw_data,
  }));

  // Active file being inspected
  const [activeFileId, setActiveFileId] = useState<string>(() => {
    return normalizedFiles && normalizedFiles[0] ? normalizedFiles[0].fileId : 'file_0';
  });

  const activeFileInfo = hasMultipleFiles
    ? normalizedFiles?.find((f) => f.fileId === activeFileId) || normalizedFiles?.[0]
    : null;

  const currentRawData = activeFileInfo ? activeFileInfo.rawData : rawData;
  const currentFilename = activeFileInfo ? activeFileInfo.filename : dwgFilename;

  const [planTitle, setPlanTitle] = useState(
    initialPlanTitle || dwgFilename.replace(/\.[^/.]+$/, '')
  );

  // Initialize sheets from auto-detected sheets or modelspace bbox
  const [sheets, setSheets] = useState<SheetConfig[]>(() => {
    if (hasMultipleFiles && normalizedFiles) {
      const all: SheetConfig[] = [];
      normalizedFiles.forEach((f, fIdx) => {
        const fid = f.fileId;
        if (f.sheets && f.sheets.length > 0) {
          f.sheets.forEach((s: any, sIdx: number) => {
            const rawId = s.id || `sheet_${sIdx + 1}`;
            const uniqueId = String(rawId).startsWith(`${fid}__`) ? rawId : `${fid}__${rawId}`;
            all.push({
              id: uniqueId,
              name: s.name || `${f.name || f.filename} - Sheet ${sIdx + 1}`,
              description: s.description || '',
              file_id: fid,
              source_file: f.filename,
              layer: s.layer || '',
              category: s.category || '',
              view_type: s.view_type || '',
              sheet_number: s.sheet_number || '',
              detection_source: s.detection_source,
              entity_count: s.entity_count,
              title_block_texts: s.title_block_texts,
              bbox: { ...s.bbox },
              is_custom_window: false,
            });
          });
        } else {
          const b = f.rawData?.bbox_raw || { min_x: 0, min_y: 0, max_x: 100, max_y: 100, width: 100, height: 100 };
          all.push({
            id: `${fid}__sheet_1`,
            name: `${f.name || f.filename} View`,
            description: `Full view from ${f.filename}`,
            file_id: fid,
            source_file: f.filename,
            bbox: {
              min_x: b.min_x,
              min_y: b.min_y,
              max_x: b.max_x,
              max_y: b.max_y,
              width: b.width || Math.abs(b.max_x - b.min_x),
              height: b.height || Math.abs(b.max_y - b.min_y),
            },
            is_custom_window: false,
          });
        }
      });
      return all;
    }

    if (initialSheets && initialSheets.length > 0) {
      return initialSheets.map((s, idx) => ({
        id: s.id || `sheet_${idx + 1}`,
        name: s.name || `Sheet ${idx + 1}`,
        description: s.description || (s.title ? `${s.title} ${s.subtitle || ''}`.trim() : ''),
        file_id: 'file_0',
        source_file: dwgFilename,
        layer: s.layer || '',
        category: s.category || '',
        view_type: s.view_type || '',
        sheet_number: s.sheet_number || '',
        detection_source: s.detection_source,
        entity_count: s.entity_count,
        title_block_texts: s.title_block_texts,
        bbox: { ...s.bbox },
        is_custom_window: false,
      }));
    }

    const b = rawData?.bbox_raw || { min_x: 0, min_y: 0, max_x: 100, max_y: 100, width: 100, height: 100 };
    return [
      {
        id: 'sheet_1',
        name: 'Main Plan View',
        description: 'Primary DWG floor plan view',
        file_id: 'file_0',
        source_file: dwgFilename,
        bbox: {
          min_x: b.min_x,
          min_y: b.min_y,
          max_x: b.max_x,
          max_y: b.max_y,
          width: b.width || Math.abs(b.max_x - b.min_x),
          height: b.height || Math.abs(b.max_y - b.min_y),
        },
        is_custom_window: false,
      },
    ];
  });

  const [activeSheetId, setActiveSheetId] = useState<string>(() => {
    return (sheets && sheets[0]?.id) || 'sheet_1';
  });

  // Selection state: user selects which sheets to KEEP and which to DISCARD (removes clutter)
  const [selectedSheetIds, setSelectedSheetIds] = useState<Set<string>>(() => {
    if (sheets.length <= 1) {
      return new Set(sheets.map((s) => s.id));
    }
    // Default to keeping sheet 1 so user starts with clean focus, not 22 cluttered sheets
    return new Set([sheets[0].id]);
  });

  const activeSheet = sheets.find((s) => s.id === activeSheetId) || sheets[0] || null;

  // Canvas state
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [viewCenter, setViewCenter] = useState<[number, number]>([0, 0]);
  const [zoom, setZoom] = useState<number>(1);
  const [canvasSize, setCanvasSize] = useState<{ w: number; h: number }>({ w: 800, h: 600 });
  const [viewingFullDrawing, setViewingFullDrawing] = useState<boolean>(false);

  // Mode: 'pan' or 'draw-window'
  const [mode, setMode] = useState<'pan' | 'draw-window'>('pan');
  const [sheetSnapshots, setSheetSnapshots] = useState<Record<string, string>>({});
  const [aiCleaning, setAiCleaning] = useState<boolean>(false);
  const [aiStatusMsg, setAiStatusMsg] = useState<string | null>(null);
  const [aiStatusTone, setAiStatusTone] = useState<'neutral' | 'error'>('neutral');
  const [showFilteredDrafts, setShowFilteredDrafts] = useState<boolean>(false);
  const autoCleanedFilesRef = useRef<Set<string>>(new Set());

  // Offscreen CAD bitmap cache & rAF refs for 60fps pan/zoom on huge drawings
  const cadCacheRef = useRef<HTMLCanvasElement | null>(null);
  const panOffsetRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const cacheRafRef = useRef<number | null>(null);
  const overlayRafRef = useRef<number | null>(null);
  const wheelRafRef = useRef<number | null>(null);
  const wheelAccumRef = useRef<{ sx: number; sy: number; factor: number } | null>(null);
  const viewStateRef = useRef({ viewCenter, zoom, canvasSize });
  viewStateRef.current = { viewCenter, zoom, canvasSize };
  const modeRef = useRef<'pan' | 'draw-window'>(mode);
  modeRef.current = mode;

  // Precompute polyline & hatch bounding boxes once per drawing for O(1) viewport culling
  const polylineBounds = useMemo(() => {
    const pls = currentRawData?.polylines;
    if (!Array.isArray(pls)) return [] as Array<[number, number, number, number] | null>;
    return pls.map((pl: any) => {
      const pts = pl?.points;
      if (!Array.isArray(pts) || pts.length < 2) return null;
      let minX = pts[0][0];
      let maxX = pts[0][0];
      let minY = pts[0][1];
      let maxY = pts[0][1];
      for (let i = 1; i < pts.length; i++) {
        const x = pts[i][0];
        const y = pts[i][1];
        if (x < minX) minX = x;
        else if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        else if (y > maxY) maxY = y;
      }
      return [minX, minY, maxX, maxY] as [number, number, number, number];
    });
  }, [currentRawData]);

  const hatchBounds = useMemo(() => {
    const hs = currentRawData?.hatches;
    if (!Array.isArray(hs)) return [] as Array<[number, number, number, number] | null>;
    return hs.map((h: any) => {
      const pts = h?.points;
      if (!Array.isArray(pts) || pts.length < 3) return null;
      let minX = pts[0][0];
      let maxX = pts[0][0];
      let minY = pts[0][1];
      let maxY = pts[0][1];
      for (let i = 1; i < pts.length; i++) {
        const x = pts[i][0];
        const y = pts[i][1];
        if (x < minX) minX = x;
        else if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        else if (y > maxY) maxY = y;
      }
      return [minX, minY, maxX, maxY] as [number, number, number, number];
    });
  }, [currentRawData]);

  const getRawForSheet = useCallback(
    (s: SheetConfig) => {
      if (hasMultipleFiles && normalizedFiles && s.file_id) {
        const found = normalizedFiles.find((f) => f.fileId === s.file_id);
        if (found?.rawData) return found.rawData;
      }
      return currentRawData;
    },
    [hasMultipleFiles, normalizedFiles, currentRawData]
  );

  const extractTextsInBox = useCallback((raw: any, bbox: SheetConfig['bbox']): string[] => {
    if (!raw?.texts || !bbox) return [];
    const matched = raw.texts.filter(
      (t: any) =>
        t.text &&
        t.x >= bbox.min_x &&
        t.x <= bbox.max_x &&
        t.y >= bbox.min_y &&
        t.y <= bbox.max_y
    );
    matched.sort((a: any, b: any) => (Number(b.height) || 0) - (Number(a.height) || 0));
    return matched
      .map((t: any) => String(t.text || '').trim())
      .filter(Boolean)
      .slice(0, 25);
  }, []);

  // Dragging / Window drawing refs
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    startCenter: [number, number];
    boxStartWorld: [number, number] | null;
    currentWorld: [number, number] | null;
  }>({
    active: false,
    startX: 0,
    startY: 0,
    startCenter: [0, 0],
    boxStartWorld: null,
    currentWorld: null,
  });

  const [drawingBox, setDrawingBox] = useState<{
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  } | null>(null);

  // Resize canvas observer
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 20 && rect.height > 20) {
        setCanvasSize({ w: Math.floor(rect.width), h: Math.floor(rect.height) });
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Coordinate projections
  const worldToScreen = useCallback(
    (wx: number, wy: number): [number, number] => [
      (wx - viewCenter[0]) * zoom + canvasSize.w / 2,
      -(wy - viewCenter[1]) * zoom + canvasSize.h / 2,
    ],
    [viewCenter, zoom, canvasSize.w, canvasSize.h]
  );

  const screenToWorld = useCallback(
    (sx: number, sy: number): [number, number] => [
      (sx - canvasSize.w / 2) / zoom + viewCenter[0],
      -(sy - canvasSize.h / 2) / zoom + viewCenter[1],
    ],
    [viewCenter, zoom, canvasSize.w, canvasSize.h]
  );

  // Zoom to a specific sheet bbox cleanly (matching Image 2)
  const zoomToSheet = useCallback(
    (s: SheetConfig) => {
      const b = s.bbox;
      const spanX = Math.max(1e-3, b.width);
      const spanY = Math.max(1e-3, b.height);
      const cx = (b.min_x + b.max_x) / 2;
      const cy = (b.min_y + b.max_y) / 2;
      const zx = (canvasSize.w * 0.85) / spanX;
      const zy = (canvasSize.h * 0.85) / spanY;
      setViewCenter([cx, cy]);
      setZoom(Math.max(1e-5, Math.min(zx, zy)));
      setViewingFullDrawing(false);
    },
    [canvasSize.w, canvasSize.h]
  );

  // Fit full DWG into view
  const fitDrawing = useCallback(() => {
    const b = currentRawData?.bbox_raw;
    if (!b) return;
    const spanX = Math.max(1e-3, b.max_x - b.min_x);
    const spanY = Math.max(1e-3, b.max_y - b.min_y);
    const cx = (b.min_x + b.max_x) / 2;
    const cy = (b.min_y + b.max_y) / 2;
    const zx = (canvasSize.w * 0.9) / spanX;
    const zy = (canvasSize.h * 0.88) / spanY;
    setViewCenter([cx, cy]);
    setZoom(Math.max(1e-5, Math.min(zx, zy)));
    setViewingFullDrawing(true);
  }, [currentRawData, canvasSize.w, canvasSize.h]);

  // On mount or when changing active file: focus on first active sheet cleanly!
  useEffect(() => {
    if (activeSheet && (!hasMultipleFiles || activeSheet.file_id === activeFileId)) {
      zoomToSheet(activeSheet);
    } else {
      fitDrawing();
    }
  }, [activeFileId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Color mapper helper: preserves exact CAD ACI & layer colors
  const getEntityColor = useCallback((rawHex: string | undefined): string => {
    return rawHex || '#f1f5f9';
  }, []);

  // Filter sheets visible in current file's canvas
  const visibleSheetsInFile = useMemo(
    () =>
      sheets.filter((s) => {
        if (!hasMultipleFiles) return true;
        return (s.file_id || 'file_0') === activeFileId;
      }),
    [sheets, hasMultipleFiles, activeFileId]
  );

  // Sheet selection helpers
  // In default single-sheet mode, clicking any sheet card switches the single kept sheet to that view.
  // Clicking checkboxes enters multi-select mode so users can cherry-pick 2+ views across sheets/files.
  const [multiSelectMode, setMultiSelectMode] = useState<boolean>(false);

  const toggleSheetSelection = (id: string) => {
    setMultiSelectMode(true);
    setSelectedSheetIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const selectOnlyCurrent = () => {
    if (activeSheetId) {
      setMultiSelectMode(false);
      setSelectedSheetIds(new Set([activeSheetId]));
    }
  };

  const selectAll = () => {
    setMultiSelectMode(true);
    setSelectedSheetIds(new Set(sheets.map((s) => s.id)));
  };

  const resetSelection = () => {
    if (activeSheetId) {
      setMultiSelectMode(false);
      setSelectedSheetIds(new Set([activeSheetId]));
    }
  };

  const drawingBoxRef = useRef<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  drawingBoxRef.current = drawingBox;

  // Lightweight overlay renderer: blits cached CAD bitmap + draws sheet boxes & draw-window box
  const renderOverlay = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || !currentRawData) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = canvasSize.w * dpr;
    const targetH = canvasSize.h * dpr;
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#060b14';
    ctx.fillRect(0, 0, canvasSize.w, canvasSize.h);

    const { dx, dy } = panOffsetRef.current;
    if (cadCacheRef.current && cadCacheRef.current.width > 0 && cadCacheRef.current.height > 0) {
      ctx.drawImage(cadCacheRef.current, dx, dy, canvasSize.w, canvasSize.h);
    }

    ctx.save();
    if (dx !== 0 || dy !== 0) {
      ctx.translate(dx, dy);
    }
    visibleSheetsInFile.forEach((s) => {
      const isSelected = s.id === activeSheetId;
      const isKept = selectedSheetIds.has(s.id);
      const b = s.bbox;
      const [sx1, sy1] = worldToScreen(b.min_x, b.max_y);
      const [sx2, sy2] = worldToScreen(b.max_x, b.min_y);
      const sw = Math.abs(sx2 - sx1);
      const sh = Math.abs(sy2 - sy1);

      ctx.save();
      if (isSelected) {
        ctx.fillStyle = isKept ? 'rgba(56, 189, 248, 0.08)' : 'rgba(100, 116, 139, 0.04)';
        ctx.strokeStyle = isKept ? '#38bdf8' : '#94a3b8';
        ctx.lineWidth = 2.5;
        ctx.fillRect(Math.min(sx1, sx2), Math.min(sy1, sy2), sw, sh);
        ctx.strokeRect(Math.min(sx1, sx2), Math.min(sy1, sy2), sw, sh);

        const badgeX = Math.min(sx1, sx2);
        const badgeY = Math.max(16, Math.min(sy1, sy2) - 24);
        ctx.fillStyle = isKept ? '#0284c7' : '#475569';
        ctx.fillRect(badgeX, badgeY, Math.min(sw, 200), 22);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 11px ui-monospace, monospace';
        ctx.fillText(isKept ? `View: ${s.name}` : `(Excluded): ${s.name}`, badgeX + 6, badgeY + 15);
      } else if (isKept) {
        ctx.fillStyle = 'rgba(56, 189, 248, 0.03)';
        ctx.strokeStyle = '#0284c7';
        ctx.lineWidth = 1.4;
        ctx.setLineDash([4, 4]);
        ctx.strokeRect(Math.min(sx1, sx2), Math.min(sy1, sy2), sw, sh);

        ctx.fillStyle = '#38bdf8';
        ctx.font = '500 10px ui-monospace, monospace';
        ctx.fillText(`✓ ${s.name}`, Math.min(sx1, sx2) + 4, Math.min(sy1, sy2) - 4);
      } else {
        ctx.strokeStyle = 'rgba(100, 116, 139, 0.25)';
        ctx.lineWidth = 1;
        ctx.setLineDash([6, 6]);
        ctx.strokeRect(Math.min(sx1, sx2), Math.min(sy1, sy2), sw, sh);
      }
      ctx.restore();
    });
    ctx.restore();

    const activeDrawBox = drawingBoxRef.current;
    if (activeDrawBox) {
      const [sx1, sy1] = worldToScreen(activeDrawBox.x1, activeDrawBox.y1);
      const [sx2, sy2] = worldToScreen(activeDrawBox.x2, activeDrawBox.y2);
      const sw = Math.abs(sx2 - sx1);
      const sh = Math.abs(sy2 - sy1);

      ctx.save();
      ctx.fillStyle = 'rgba(16, 185, 129, 0.16)';
      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 4]);
      ctx.fillRect(Math.min(sx1, sx2), Math.min(sy1, sy2), sw, sh);
      ctx.strokeRect(Math.min(sx1, sx2), Math.min(sy1, sy2), sw, sh);

      ctx.fillStyle = '#10b981';
      ctx.font = 'bold 11px ui-monospace, monospace';
      ctx.fillText('+ New Sheet Window Box', Math.min(sx1, sx2) + 6, Math.min(sy1, sy2) - 6);
      ctx.restore();
    }
  }, [currentRawData, visibleSheetsInFile, activeSheetId, selectedSheetIds, canvasSize, worldToScreen]);

  const renderOverlayRef = useRef(renderOverlay);
  renderOverlayRef.current = renderOverlay;

  const scheduleOverlayRender = useCallback(() => {
    if (overlayRafRef.current !== null) return;
    overlayRafRef.current = window.requestAnimationFrame(() => {
      overlayRafRef.current = null;
      renderOverlayRef.current();
    });
  }, []);

  // Heavy CAD geometry pass: renders to offscreen bitmap with viewport culling + sub-pixel LOD
  useEffect(() => {
    if (!currentRawData) return;
    if (cacheRafRef.current !== null) {
      window.cancelAnimationFrame(cacheRafRef.current);
    }

    cacheRafRef.current = window.requestAnimationFrame(() => {
      cacheRafRef.current = null;
      let cache = cadCacheRef.current;
      if (!cache) {
        cache = document.createElement('canvas');
        cadCacheRef.current = cache;
      }
      const dpr = window.devicePixelRatio || 1;
      cache.width = canvasSize.w * dpr;
      cache.height = canvasSize.h * dpr;
      const ctx = cache.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      ctx.fillStyle = '#060b14';
      ctx.fillRect(0, 0, canvasSize.w, canvasSize.h);

      const [wMinX, wMaxY] = screenToWorld(0, 0);
      const [wMaxX, wMinY] = screenToWorld(canvasSize.w, canvasSize.h);
      const padX = (wMaxX - wMinX) * 0.1;
      const padY = (wMaxY - wMinY) * 0.1;
      const cullMinX = wMinX - padX;
      const cullMaxX = wMaxX + padX;
      const cullMinY = wMinY - padY;
      const cullMaxY = wMaxY + padY;
      const minSpanWorld = 0.75 / Math.max(zoom, 1e-9);

      // Subtle CAD Grid
      const rawStep = Math.pow(10, Math.floor(Math.log10(110 / Math.max(zoom, 1e-9))));
      const gridStep = rawStep * zoom < 40 ? rawStep * 5 : rawStep * zoom < 80 ? rawStep * 2 : rawStep;
      if (gridStep * zoom >= 20) {
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.05)';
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

      // Hatches (viewport-culled & sub-pixel skipped)
      if (currentRawData.hatches) {
        ctx.save();
        ctx.globalAlpha = 0.15;
        const hatches = currentRawData.hatches;
        for (let idx = 0; idx < hatches.length; idx++) {
          const h = hatches[idx];
          const hb = hatchBounds[idx];
          if (!hb) continue;
          if (hb[2] < cullMinX || hb[0] > cullMaxX || hb[3] < cullMinY || hb[1] > cullMaxY) continue;
          if (hb[2] - hb[0] < minSpanWorld && hb[3] - hb[1] < minSpanWorld) continue;
          ctx.fillStyle = getEntityColor(h.color);
          ctx.beginPath();
          const [sx0, sy0] = worldToScreen(h.points[0][0], h.points[0][1]);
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

      // Lines batched by true color (viewport-culled & sub-pixel skipped)
      if (currentRawData.lines) {
        const buckets = new Map<string, number[][]>();
        for (const ln of currentRawData.lines) {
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
          if (Math.abs(x2 - x1) < minSpanWorld && Math.abs(y2 - y1) < minSpanWorld) {
            continue;
          }
          const col = getEntityColor(ln.color);
          let b = buckets.get(col);
          if (!b) {
            b = [];
            buckets.set(col, b);
          }
          b.push([x1, y1, x2, y2]);
        }
        ctx.lineWidth = 1.05;
        for (const [col, segs] of buckets.entries()) {
          ctx.strokeStyle = col;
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

      // Polylines batched by true color (viewport-culled using precomputed bounds & sub-pixel skipped)
      if (currentRawData.polylines) {
        const polyBuckets = new Map<string, any[]>();
        const pls = currentRawData.polylines;
        for (let idx = 0; idx < pls.length; idx++) {
          const pb = polylineBounds[idx];
          if (!pb) continue;
          if (pb[2] < cullMinX || pb[0] > cullMaxX || pb[3] < cullMinY || pb[1] > cullMaxY) {
            continue;
          }
          if (pb[2] - pb[0] < minSpanWorld && pb[3] - pb[1] < minSpanWorld) {
            continue;
          }
          const pl = pls[idx];
          const col = getEntityColor(pl.color);
          let b = polyBuckets.get(col);
          if (!b) {
            b = [];
            polyBuckets.set(col, b);
          }
          b.push(pl);
        }
        ctx.lineWidth = 1.15;
        for (const [col, plsBatch] of polyBuckets.entries()) {
          ctx.strokeStyle = col;
          ctx.beginPath();
          for (const pl of plsBatch) {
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

      // Circles & Arcs
      if (currentRawData.arcs_circles) {
        ctx.lineWidth = 1.05;
        for (const ac of currentRawData.arcs_circles) {
          const [cx, cy] = ac.center;
          const r = ac.radius;
          if (cx + r < cullMinX || cx - r > cullMaxX || cy + r < cullMinY || cy - r > cullMaxY) continue;
          const sr = r * zoom;
          if (sr < 0.5) continue;
          const [sx, sy] = worldToScreen(cx, cy);
          ctx.strokeStyle = getEntityColor(ac.color);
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

      // Text with LOD culling & rotation
      if (currentRawData.texts) {
        ctx.save();
        for (const t of currentRawData.texts) {
          if (t.x < cullMinX || t.x > cullMaxX || t.y < cullMinY || t.y > cullMaxY) continue;
          const pxHeight = (t.height || 0.2) * zoom;
          if (pxHeight < 7.5) continue;
          const [sx, sy] = worldToScreen(t.x, t.y);
          const fontPx = Math.min(26, pxHeight);
          ctx.font = `${fontPx > 12 ? '600' : '400'} ${fontPx.toFixed(1)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
          ctx.fillStyle = getEntityColor(t.color);
          if (t.rotation) {
            ctx.save();
            ctx.translate(sx, sy);
            ctx.rotate((-t.rotation * Math.PI) / 180);
            ctx.fillText(t.text, 0, 0);
            ctx.restore();
          } else {
            ctx.fillText(t.text, sx, sy);
          }
        }
        ctx.restore();
      }

      renderOverlayRef.current();
    });

    return () => {
      if (cacheRafRef.current !== null) {
        window.cancelAnimationFrame(cacheRafRef.current);
        cacheRafRef.current = null;
      }
    };
  }, [
    currentRawData,
    polylineBounds,
    hatchBounds,
    canvasSize,
    worldToScreen,
    screenToWorld,
    zoom,
    getEntityColor,
  ]);

  // Overlay-only redraw when sheet list, selection, or custom box changes
  useEffect(() => {
    scheduleOverlayRender();
  }, [visibleSheetsInFile, activeSheetId, selectedSheetIds, drawingBox, canvasSize, scheduleOverlayRender]);

  useEffect(() => {
    return () => {
      if (overlayRafRef.current !== null) window.cancelAnimationFrame(overlayRafRef.current);
      if (wheelRafRef.current !== null) window.cancelAnimationFrame(wheelRafRef.current);
    };
  }, []);

  const captureBoxSnapshot = useCallback(
    (bbox: SheetConfig['bbox']): string | null => {
      const src = canvasRef.current;
      if (!src) return null;
      const [sx1, sy1] = worldToScreen(bbox.min_x, bbox.max_y);
      const [sx2, sy2] = worldToScreen(bbox.max_x, bbox.min_y);
      const dpr = window.devicePixelRatio || 1;
      const rx = Math.max(0, Math.floor(Math.min(sx1, sx2) * dpr));
      const ry = Math.max(0, Math.floor(Math.min(sy1, sy2) * dpr));
      const rw = Math.min(src.width - rx, Math.floor(Math.abs(sx2 - sx1) * dpr));
      const rh = Math.min(src.height - ry, Math.floor(Math.abs(sy2 - sy1) * dpr));
      if (rw < 8 || rh < 8) return null;
      try {
        const off = document.createElement('canvas');
        off.width = 200;
        off.height = 120;
        const octx = off.getContext('2d');
        if (!octx) return null;
        octx.fillStyle = '#09090b';
        octx.fillRect(0, 0, 200, 120);
        const scale = Math.min(200 / rw, 120 / rh);
        const dw = rw * scale;
        const dh = rh * scale;
        octx.drawImage(src, rx, ry, rw, rh, (200 - dw) / 2, (120 - dh) / 2, dw, dh);
        return off.toDataURL('image/png');
      } catch {
        return null;
      }
    },
    [worldToScreen]
  );

  const dragWindowCleanupRef = useRef<(() => void) | null>(null);

  const updateDragAtClientPos = useCallback(
    (clientX: number, clientY: number) => {
      if (!dragRef.current.active) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const sx = clientX - rect.left;
      const sy = clientY - rect.top;

      if (modeRef.current === 'draw-window' && dragRef.current.boxStartWorld) {
        const [wx, wy] = screenToWorld(sx, sy);
        const [bx, by] = dragRef.current.boxStartWorld;
        const nextBox = { x1: bx, y1: by, x2: wx, y2: wy };
        drawingBoxRef.current = nextBox;
        setDrawingBox(nextBox);
      } else {
        panOffsetRef.current = {
          dx: sx - dragRef.current.startX,
          dy: sy - dragRef.current.startY,
        };
        scheduleOverlayRender();
      }
    },
    [screenToWorld, scheduleOverlayRender]
  );

  const finishDrag = useCallback(() => {
    if (dragWindowCleanupRef.current) {
      dragWindowCleanupRef.current();
      dragWindowCleanupRef.current = null;
    }
    if (!dragRef.current.active) return;
    dragRef.current.active = false;

    if (modeRef.current === 'draw-window' && drawingBoxRef.current) {
      const box = drawingBoxRef.current;
      const minX = Math.min(box.x1, box.x2);
      const maxX = Math.max(box.x1, box.x2);
      const minY = Math.min(box.y1, box.y2);
      const maxY = Math.max(box.y1, box.y2);
      const width = maxX - minX;
      const height = maxY - minY;

      if (width > 0.1 && height > 0.1) {
        const newId = `sheet_${Date.now()}`;
        const bboxObj = {
          min_x: round3(minX),
          min_y: round3(minY),
          max_x: round3(maxX),
          max_y: round3(maxY),
          width: round3(width),
          height: round3(height),
        };
        const snap = captureBoxSnapshot(bboxObj);
        if (snap) {
          setSheetSnapshots((prev) => ({ ...prev, [newId]: snap }));
        }
        const newSheet: SheetConfig = {
          id: newId,
          name: `View ${sheets.length + 1}`,
          description: `Custom window from ${currentFilename}`,
          file_id: activeFileId,
          source_file: currentFilename,
          bbox: bboxObj,
          is_custom_window: true,
        };
        setSheets((prev) => [...prev, newSheet]);
        setActiveSheetId(newId);
        setSelectedSheetIds((prev) => (multiSelectMode ? new Set([...prev, newId]) : new Set([newId])));
        setMode('pan');
      }
      drawingBoxRef.current = null;
      setDrawingBox(null);
      return;
    }

    const { dx, dy } = panOffsetRef.current;
    panOffsetRef.current = { dx: 0, dy: 0 };
    if (dx !== 0 || dy !== 0) {
      const z = Math.max(1e-9, viewStateRef.current.zoom);
      setViewCenter([
        dragRef.current.startCenter[0] - dx / z,
        dragRef.current.startCenter[1] + dy / z,
      ]);
    }
  }, [activeFileId, captureBoxSnapshot, currentFilename, multiSelectMode, sheets.length]);

  const finishDragRef = useRef(finishDrag);
  finishDragRef.current = finishDrag;
  const updateDragRef = useRef(updateDragAtClientPos);
  updateDragRef.current = updateDragAtClientPos;

  useEffect(() => {
    return () => {
      if (dragWindowCleanupRef.current) {
        dragWindowCleanupRef.current();
        dragWindowCleanupRef.current = null;
      }
    };
  }, []);

  // Pointer events
  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const [wx, wy] = screenToWorld(sx, sy);

    panOffsetRef.current = { dx: 0, dy: 0 };
    if (mode === 'draw-window') {
      dragRef.current = {
        active: true,
        startX: sx,
        startY: sy,
        startCenter: [...viewCenter],
        boxStartWorld: [wx, wy],
        currentWorld: [wx, wy],
      };
      const initBox = { x1: wx, y1: wy, x2: wx, y2: wy };
      drawingBoxRef.current = initBox;
      setDrawingBox(initBox);
    } else {
      dragRef.current = {
        active: true,
        startX: sx,
        startY: sy,
        startCenter: [...viewCenter],
        boxStartWorld: null,
        currentWorld: null,
      };
    }

    if (dragWindowCleanupRef.current) {
      dragWindowCleanupRef.current();
    }
    const onWinMove = (ev: MouseEvent) => updateDragRef.current(ev.clientX, ev.clientY);
    const onWinUp = () => finishDragRef.current();
    window.addEventListener('mousemove', onWinMove);
    window.addEventListener('mouseup', onWinUp);
    window.addEventListener('blur', onWinUp);
    dragWindowCleanupRef.current = () => {
      window.removeEventListener('mousemove', onWinMove);
      window.removeEventListener('mouseup', onWinUp);
      window.removeEventListener('blur', onWinUp);
    };
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!dragRef.current.active) return;
    updateDragAtClientPos(e.clientX, e.clientY);
  };

  const handleMouseUp = () => {
    finishDrag();
  };

  // Touch adapters reuse the drag helpers; 2 fingers pinch-zoom
  const pinchRef = useRef<{ d: number; z: number } | null>(null);
  const asMouse = (t: React.Touch) =>
    ({ clientX: t.clientX, clientY: t.clientY } as unknown as React.MouseEvent<HTMLCanvasElement>);
  const pinchDist = (e: React.TouchEvent) =>
    Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
  const handleTouchStart = (e: React.TouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 2) {
      dragRef.current.active = false;
      panOffsetRef.current = { dx: 0, dy: 0 };
      drawingBoxRef.current = null;
      setDrawingBox(null);
      pinchRef.current = { d: Math.max(10, pinchDist(e)), z: zoom };
    } else if (e.touches.length === 1) {
      handleMouseDown(asMouse(e.touches[0]));
    }
  };
  const handleTouchMove = (e: React.TouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 2 && pinchRef.current) {
      const next = pinchRef.current.z * (pinchDist(e) / pinchRef.current.d);
      setZoom(Math.max(1e-5, Math.min(1000, next)));
    } else if (e.touches.length === 1 && !pinchRef.current) {
      updateDragAtClientPos(e.touches[0].clientX, e.touches[0].clientY);
    }
  };
  const handleTouchEnd = (e: React.TouchEvent<HTMLCanvasElement>) => {
    if (pinchRef.current) {
      if (e.touches.length === 0) pinchRef.current = null;
      return;
    }
    finishDrag();
  };

  // Non-passive, rAF-throttled wheel zoom
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const stepFactor = e.deltaY < 0 ? 1.15 : 0.87;
      const prevFactor = wheelAccumRef.current?.factor ?? 1;
      wheelAccumRef.current = { sx, sy, factor: prevFactor * stepFactor };

      if (wheelRafRef.current === null) {
        wheelRafRef.current = window.requestAnimationFrame(() => {
          wheelRafRef.current = null;
          const acc = wheelAccumRef.current;
          wheelAccumRef.current = null;
          if (!acc) return;
          const { viewCenter: vc, zoom: curZoom, canvasSize: cs } = viewStateRef.current;
          const wx = (acc.sx - cs.w / 2) / curZoom + vc[0];
          const wy = -(acc.sy - cs.h / 2) / curZoom + vc[1];
          const newZoom = Math.max(1e-5, Math.min(1000, curZoom * acc.factor));
          setZoom(newZoom);
          setViewCenter([wx - (acc.sx - cs.w / 2) / newZoom, wy + (acc.sy - cs.h / 2) / newZoom]);
        });
      }
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, []);

  const handleAiCleanSheets = async () => {
    if (aiCleaning || visibleSheetsInFile.length === 0) return;
    setAiCleaning(true);
    setAiStatusTone('neutral');
    setAiStatusMsg('Analyzing sheets with DeepSeek-V3...');
    try {
      const payloadSheets = visibleSheetsInFile.map((s) => {
        const b = s.bbox;
        // Expand below min_y by 15% for unframed island views so below-view titles are always captured
        const padBelow = s.detection_source === 'island' ? (b.height || 0) * 0.15 : 0;
        const boxTexts = extractTextsInBox(getRawForSheet(s), {
          ...b,
          min_y: b.min_y - padBelow,
        });
        const mergedTexts = Array.from(
          new Set([...(s.title_block_texts || []), ...boxTexts])
        ).slice(0, 15);
        return {
          id: s.id,
          name: s.name,
          layer: s.layer || '',
          sheet_number: s.sheet_number || '',
          category: s.category || '',
          view_type: s.view_type || '',
          detection_source: s.detection_source || 'frame',
          entity_count: s.entity_count || 0,
          text_count: mergedTexts.length,
          bbox: s.bbox,
          texts: mergedTexts,
        };
      });
      const res = await authFetch('/api/plans/ai-clean-sheets', {
        method: 'POST',
        body: JSON.stringify({
          filename: currentFilename,
          sheets: payloadSheets,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !Array.isArray(data.sheets)) {
        throw new Error(data.detail || 'AI sheet cleaning failed');
      }

      const byId = new Map<string, any>();
      for (const item of data.sheets) {
        if (item?.id) byId.set(String(item.id), item);
      }

      setSheets((prev) =>
        prev.map((s) => {
          const ai = byId.get(s.id);
          if (!ai) return s;
          return {
            ...s,
            name: ai.name || s.name,
            description: ai.description || s.description,
            category: ai.category || s.category,
            view_type: ai.view_type || s.view_type,
            sheet_number: ai.sheet_number ?? s.sheet_number,
            ai_keep: ai.keep !== false,
            ai_reason: ai.reason || '',
          };
        })
      );

      const keptVisibleIds = visibleSheetsInFile
        .filter((s) => byId.get(s.id)?.keep !== false)
        .map((s) => s.id);
      const finalVisibleKept =
        keptVisibleIds.length > 0 ? keptVisibleIds : [visibleSheetsInFile[0].id];

      const visibleIdSet = new Set(visibleSheetsInFile.map((s) => s.id));
      setSelectedSheetIds((prev) => {
        const next = new Set<string>();
        prev.forEach((id) => {
          if (!visibleIdSet.has(id)) next.add(id);
        });
        finalVisibleKept.forEach((id) => next.add(id));
        if (next.size > 1) setMultiSelectMode(true);
        return next;
      });
      if (!finalVisibleKept.includes(activeSheetId) && finalVisibleKept[0]) {
        setActiveSheetId(finalVisibleKept[0]);
      }

      if (data.source === 'cache') {
        setAiStatusTone('neutral');
        setAiStatusMsg(`Cached · ${finalVisibleKept.length}/${visibleSheetsInFile.length} sheets kept`);
      } else if (data.source === 'ai') {
        setAiStatusTone('neutral');
        const rawModel = String(data.usage?.model || 'DeepInfra');
        const shortModel = rawModel.includes('/') ? rawModel.split('/').pop() : rawModel;
        const cost = Number(data.usage?.estimated_cost_usd || 0).toFixed(4);
        setAiStatusMsg(
          `${shortModel} · ${finalVisibleKept.length}/${visibleSheetsInFile.length} sheets · $${cost}`
        );
      } else {
        setAiStatusTone('error');
        setAiStatusMsg(
          data.error_reason
            ? `AI unavailable: ${data.error_reason}`
            : 'AI unavailable — kept deterministic sheets'
        );
      }
    } catch (err: any) {
      setAiStatusTone('error');
      setAiStatusMsg(err?.message || 'AI unavailable — kept deterministic sheets');
    } finally {
      setAiCleaning(false);
    }
  };

  const handleAiCleanRef = useRef(handleAiCleanSheets);
  handleAiCleanRef.current = handleAiCleanSheets;

  // Auto-trigger AI sheet cleaning once per file when unframed spatial-island views are detected
  useEffect(() => {
    const fileKey = activeFileId || 'file_0';
    if (autoCleanedFilesRef.current.has(fileKey) || visibleSheetsInFile.length <= 1) return;
    const hasFramedSheet = visibleSheetsInFile.some((s) => s.detection_source === 'frame');
    const hasIslandSheet = visibleSheetsInFile.some((s) => s.detection_source === 'island');
    if (!hasFramedSheet && hasIslandSheet) {
      autoCleanedFilesRef.current.add(fileKey);
      handleAiCleanRef.current();
    }
  }, [activeFileId, visibleSheetsInFile]);

  const updateActiveSheet = (updates: Partial<SheetConfig>) => {
    if (!activeSheet) return;
    setSheets((prev) =>
      prev.map((s) => (s.id === activeSheet.id ? { ...s, ...updates } : s))
    );
  };

  const deleteSheet = (id: string) => {
    if (sheets.length <= 1) return;
    const remaining = sheets.filter((s) => s.id !== id);
    setSheets(remaining);
    setSelectedSheetIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      if (next.size === 0 && remaining.length > 0) {
        next.add(remaining[0].id);
      }
      return next;
    });
    if (activeSheetId === id) {
      setActiveSheetId(remaining[0].id);
    }
  };

  const keptCount = selectedSheetIds.size;

  const handleFinish = () => {
    const keptSheets = sheets.filter((s) => selectedSheetIds.has(s.id));
    if (keptSheets.length === 0) return;
    const finalActiveId = selectedSheetIds.has(activeSheetId) ? activeSheetId : keptSheets[0].id;
    onConfirm({
      planTitle: planTitle.trim() || 'Untitled Plan',
      sheets: keptSheets,
      activeSheetId: finalActiveId,
    });
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/85 backdrop-blur-xs flex items-center justify-center p-0 sm:p-4">
      <div className="bg-zinc-900 border-0 sm:border sm:border-zinc-800 rounded-none sm:rounded-xl w-full max-w-6xl h-[100dvh] sm:h-[94dvh] flex flex-col overflow-hidden">

        {/* Top Header */}
        <div className="px-3 sm:px-4 pb-3 pt-[max(12px,env(safe-area-inset-top))] sm:py-3 border-b border-zinc-800 bg-zinc-950 flex flex-wrap items-center justify-between gap-2.5 sm:gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 rounded-lg bg-zinc-900 border border-zinc-800 text-amber-400 shrink-0">
              {hasMultipleFiles ? <Files className="w-5 h-5" /> : <FileCode2 className="w-5 h-5" />}
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-medium text-white truncate flex items-center gap-2">
                <span className="truncate">Sheets and views</span>
                <span className="px-2 py-0.5 rounded bg-amber-400/10 border border-amber-400/25 text-amber-300 font-mono text-[10px] font-medium tabular-nums shrink-0">
                  {keptCount} of {sheets.length} kept
                </span>
              </h2>
              <p className="text-[11px] text-zinc-400 truncate">
                Keep the sheet views you need; the rest are discarded
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={onCancel}
              disabled={saving}
              className="px-3 py-2 sm:py-1.5 min-h-[40px] sm:min-h-0 rounded-lg bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 border border-zinc-700/60 text-xs font-medium text-zinc-300 transition"
            >
              Cancel
            </button>
            <button
              onClick={handleFinish}
              disabled={keptCount === 0 || saving}
              className="flex items-center gap-1.5 px-4 py-2 sm:py-1.5 min-h-[40px] sm:min-h-0 rounded-lg bg-zinc-100 hover:bg-white disabled:opacity-40 text-xs font-medium text-zinc-950 transition"
            >
              {saving ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
              <span>
                {saving
                  ? 'Saving...'
                  : `Keep ${keptCount} ${keptCount === 1 ? 'sheet' : 'sheets'}`}
              </span>
            </button>
          </div>
        </div>

        {saveError && (
          <div className="px-3 sm:px-4 py-2 bg-red-950/70 border-b border-red-800/70 flex items-center justify-between gap-2 text-xs text-red-200 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
              <span className="break-words">{saveError}</span>
            </div>
            {onDismissSaveError && (
              <button
                type="button"
                onClick={onDismissSaveError}
                className="p-1 rounded hover:bg-red-900/60 text-red-300 shrink-0"
                title="Dismiss error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        )}

        {/* Master Plan Name & Multi-file bar */}
        <div className="px-3 sm:px-4 py-2 bg-zinc-900/90 border-b border-zinc-800/80 flex flex-wrap items-center justify-between gap-2.5 sm:gap-3 text-xs shrink-0">
          <div className="flex items-center gap-2 min-w-0 w-full sm:w-auto sm:flex-1">
            <label className="font-medium text-zinc-300 shrink-0">Plan title:</label>
            <input
              type="text"
              value={planTitle}
              onChange={(e) => setPlanTitle(e.target.value)}
              className="min-w-0 flex-1 bg-zinc-950 border border-zinc-700/80 rounded-lg px-2.5 py-2 sm:py-1 text-base sm:text-xs text-white font-medium focus:outline-none focus:border-amber-400"
              placeholder="e.g. Ground Floor & Structural Layout"
            />
          </div>

          {/* Multi-DWG File Tabs Selector */}
          {hasMultipleFiles && normalizedFiles && (
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar max-w-full w-full sm:w-auto">
              <span className="text-[11px] font-medium text-zinc-400 mr-0.5 flex items-center gap-1 shrink-0">
                <Layers className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span>DWG source:</span>
              </span>
              {normalizedFiles.map((f) => {
                const isCurrent = f.fileId === activeFileId;
                const fileSheets = sheets.filter((s) => (s.file_id || 'file_0') === f.fileId);
                const keptFileSheets = fileSheets.filter((s) => selectedSheetIds.has(s.id)).length;
                return (
                  <button
                    key={f.fileId}
                    type="button"
                    onClick={() => {
                      setActiveFileId(f.fileId);
                      const firstSheet = sheets.find((s) => (s.file_id || 'file_0') === f.fileId);
                      if (firstSheet) {
                        setActiveSheetId(firstSheet.id);
                        zoomToSheet(firstSheet);
                      }
                    }}
                    className={`flex items-center gap-1.5 px-2.5 py-1.5 min-h-[36px] sm:min-h-0 rounded-lg text-xs font-medium transition truncate shrink-0 max-w-[200px] ${isCurrent
                        ? 'bg-amber-400 text-zinc-950'
                        : 'bg-zinc-950 border border-zinc-800 text-zinc-400 hover:text-zinc-200'
                      }`}
                    title={f.filename}
                  >
                    <span className="truncate">{f.name || f.filename}</span>
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums ${isCurrent ? 'bg-black/15 text-zinc-950' : 'bg-zinc-900 text-zinc-400'
                        }`}
                    >
                      {keptFileSheets}/{fileSheets.length}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Main Body: Left CAD Canvas + Right Sheets Sidebar */}
        <div className="flex-1 flex flex-col md:flex-row min-h-0 overflow-hidden">

          {/* Canvas Area */}
          <div ref={containerRef} className="flex-1 relative bg-zinc-950 overflow-hidden flex flex-col min-h-[200px]">

            {/* Canvas Toolbar overlay */}
            <div className="absolute top-3 left-3 z-10 flex items-center gap-1 bg-zinc-900/95 backdrop-blur-xs border border-zinc-700/80 rounded-xl p-1 max-w-[calc(100%-24px)] overflow-x-auto no-scrollbar">
              <button
                type="button"
                onClick={() => setMode('pan')}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 sm:py-1 min-h-[36px] sm:min-h-0 rounded-lg text-xs font-medium shrink-0 transition ${mode === 'pan' ? 'bg-amber-400 text-zinc-950' : 'text-zinc-400 hover:text-white'
                  }`}
                title="Pan & Zoom around modelspace"
              >
                <span>Pan</span>
              </button>
              <button
                type="button"
                onClick={() => setMode('draw-window')}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 sm:py-1 min-h-[36px] sm:min-h-0 rounded-lg text-xs font-medium shrink-0 transition ${mode === 'draw-window'
                    ? 'bg-amber-400 text-zinc-950'
                    : 'text-zinc-300 hover:text-white hover:bg-zinc-800'
                  }`}
                title="Click and drag on the drawing to create a new sheet view window"
              >
                <Square className="w-3.5 h-3.5" />
                <span>Draw box</span>
              </button>
              <div className="w-px h-4 bg-zinc-700 mx-0.5 shrink-0" />
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(1000, z * 1.25))}
                className="min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center p-1.5 sm:p-1 rounded-lg text-zinc-400 hover:text-white shrink-0"
                title="Zoom In"
              >
                <ZoomIn className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(1e-5, z * 0.8))}
                className="min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center p-1.5 sm:p-1 rounded-lg text-zinc-400 hover:text-white shrink-0"
                title="Zoom Out"
              >
                <ZoomOut className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={activeSheet ? () => zoomToSheet(activeSheet) : fitDrawing}
                className={`flex items-center gap-1 px-2 py-1.5 sm:py-1 min-h-[36px] sm:min-h-0 rounded-lg text-xs font-medium shrink-0 transition ${!viewingFullDrawing ? 'bg-zinc-800 text-amber-400' : 'text-zinc-400 hover:text-white'
                  }`}
                title="Frame Selected Sheet View"
              >
                <Eye className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Focus Sheet</span>
              </button>
              <button
                type="button"
                onClick={fitDrawing}
                className={`min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center p-1.5 sm:p-1 rounded-lg shrink-0 transition ${viewingFullDrawing ? 'bg-zinc-800 text-amber-400' : 'text-zinc-400 hover:text-white'
                  }`}
                title="Fit Full Drawing Modelspace"
              >
                <Maximize2 className="w-4 h-4" />
              </button>
            </div>

            {/* Instruction banner in draw mode */}
            {mode === 'draw-window' && (
              <div className="absolute top-14 left-3 z-10 bg-zinc-900/95 border border-amber-400/40 text-amber-200 text-xs px-3 py-1.5 rounded-lg flex items-center gap-1.5 max-w-[calc(100%-24px)]">
                <Square className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span className="truncate">Drag a rectangle to define a new sheet boundary</span>
              </div>
            )}

            <canvas
              ref={canvasRef}
              style={{ width: `${canvasSize.w}px`, height: `${canvasSize.h}px` }}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onTouchStart={handleTouchStart}
              onTouchMove={handleTouchMove}
              onTouchEnd={handleTouchEnd}
              onTouchCancel={handleTouchEnd}
              className={`w-full h-full block touch-none ${mode === 'draw-window' ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'
                }`}
            />
          </div>

          {/* Right Sheet Configuration Sidebar */}
          <div className="w-full md:w-80 lg:w-96 max-h-[54dvh] md:max-h-none overflow-y-auto md:overflow-hidden border-t md:border-t-0 md:border-l border-zinc-800 bg-zinc-900/80 flex flex-col shrink-0">

            <div className="p-3 border-b border-zinc-800 space-y-2 shrink-0">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="text-xs font-medium text-white flex items-center gap-1.5">
                    <CheckSquare className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    <span className="truncate">Sheets & views</span>
                  </h3>
                  <p className="text-[11px] text-amber-400 font-medium font-mono tabular-nums">
                    {keptCount} of {sheets.length} kept in plan
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleAiCleanSheets}
                    disabled={aiCleaning || visibleSheetsInFile.length === 0}
                    className="flex items-center gap-1 px-2.5 py-1.5 min-h-[36px] sm:min-h-0 rounded-lg bg-amber-400/15 hover:bg-amber-400/25 disabled:opacity-50 border border-amber-400/30 text-amber-300 text-xs font-medium transition shrink-0"
                    title="Filter clutter, name sheets cleanly, and generate descriptions with DeepInfra AI"
                  >
                    {aiCleaning ? (
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Wand2 className="w-3.5 h-3.5" />
                    )}
                    <span>{aiCleaning ? 'Cleaning...' : 'AI Clean Sheets'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode('draw-window')}
                    className="flex items-center gap-1 px-2.5 py-1.5 min-h-[36px] sm:min-h-0 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-200 text-xs font-medium transition shrink-0"
                    title="Draw a new sheet window box"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add Box</span>
                  </button>
                </div>
              </div>

              {/* Quick view selection actions */}
              <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px]">
                <button
                  type="button"
                  onClick={selectOnlyCurrent}
                  className="px-2.5 py-1.5 sm:px-2 sm:py-0.5 rounded bg-amber-400/15 hover:bg-amber-400/25 text-amber-300 font-medium transition border border-amber-400/30"
                  title="Keep only this active sheet and discard all other clutter"
                >
                  Only This View
                </button>
                <button
                  type="button"
                  onClick={selectAll}
                  className="px-2.5 py-1.5 sm:px-2 sm:py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 transition"
                >
                  Select All
                </button>
                <button
                  type="button"
                  onClick={resetSelection}
                  className="px-2.5 py-1.5 sm:px-2 sm:py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-400 transition"
                >
                  Reset
                </button>
              </div>
              {aiStatusMsg && (
                <p
                  className={`text-[11px] font-mono tabular-nums break-words ${
                    aiStatusTone === 'error' ? 'text-amber-300' : 'text-zinc-400'
                  }`}
                  title={aiStatusMsg}
                >
                  {aiStatusMsg}
                </p>
              )}
            </div>

            {/* Sheet Tabs / List with Checkboxes */}
            <div className="p-3 space-y-2 overflow-y-auto max-h-36 md:max-h-64 border-b border-zinc-800 shrink-0">
              {(() => {
                const primarySheets = sheets.filter((s) => s.ai_keep !== false);
                const filteredSheets = sheets.filter((s) => s.ai_keep === false);
                const renderSheetCard = (s: SheetConfig, isDraftRow = false) => {
                  const isSelected = s.id === activeSheetId;
                  const isKept = selectedSheetIds.has(s.id);
                  return (
                    <div
                      key={s.id}
                      onClick={() => {
                        setActiveSheetId(s.id);
                        if (!multiSelectMode) {
                          setSelectedSheetIds(new Set([s.id]));
                        }
                        if (hasMultipleFiles && s.file_id && s.file_id !== activeFileId) {
                          setActiveFileId(s.file_id);
                        }
                        zoomToSheet(s);
                      }}
                      className={`p-2.5 rounded-xl border text-left cursor-pointer transition flex items-center justify-between gap-2.5 ${isSelected
                          ? 'bg-amber-400/10 border-amber-400/50 text-white'
                          : isKept
                            ? 'bg-zinc-950/60 border-zinc-800 hover:border-zinc-700 text-zinc-200'
                            : 'bg-zinc-950/30 border-zinc-900 opacity-60 text-zinc-500'
                        }`}
                    >
                      {/* Prominent Inclusion Checkbox */}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleSheetSelection(s.id);
                        }}
                        className={`w-6 h-6 sm:w-4 sm:h-4 rounded flex items-center justify-center border transition shrink-0 ${isKept
                            ? 'bg-amber-400 border-amber-400 text-zinc-950'
                            : 'bg-zinc-900 border-zinc-700 text-transparent hover:border-zinc-500'
                          }`}
                        title={isKept ? 'Included in plan (click to exclude)' : 'Excluded from plan (click to include)'}
                      >
                        <Check className="w-3 h-3 stroke-[3]" />
                      </button>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 font-medium text-xs truncate">
                          <span className={`truncate ${!isKept ? 'line-through text-zinc-500' : ''}`}>
                            {s.name}
                          </span>
                          {s.is_custom_window && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-400/15 border border-amber-400/25 text-amber-300 text-[9px] font-mono font-medium shrink-0">
                              Custom Box
                            </span>
                          )}
                          {!isKept && (
                            <span className="px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-500 text-[9px] font-medium shrink-0">
                              Excluded
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 mt-0.5 text-[10px] text-zinc-400 truncate">
                          {hasMultipleFiles && s.source_file && (
                            <span className="text-amber-400/90 font-mono truncate">
                              [{s.source_file.replace(/\.[^/.]+$/, '')}]
                            </span>
                          )}
                          <span className="truncate">
                            {isDraftRow && s.ai_reason
                              ? s.ai_reason
                              : s.description || 'No description added'}
                          </span>
                        </div>
                      </div>

                      {sheets.length > 1 && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            deleteSheet(s.id);
                          }}
                          className="p-1.5 sm:p-1 rounded-lg text-zinc-500 hover:text-rose-400 hover:bg-rose-500/10 transition shrink-0"
                          title="Delete view"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  );
                };

                return (
                  <>
                    {primarySheets.map((s) => renderSheetCard(s, false))}
                    {filteredSheets.length > 0 && (
                      <div className="pt-1">
                        <button
                          type="button"
                          onClick={() => setShowFilteredDrafts((v) => !v)}
                          className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-zinc-950/60 border border-zinc-800/80 hover:border-zinc-700 text-[11px] text-zinc-400 hover:text-zinc-200 transition"
                        >
                          <span className="flex items-center gap-1.5">
                            {showFilteredDrafts ? (
                              <ChevronDown className="w-3.5 h-3.5 text-zinc-500" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5 text-zinc-500" />
                            )}
                            <span>Filtered / Drafts</span>
                          </span>
                          <span className="font-mono tabular-nums text-zinc-500">
                            {filteredSheets.length}
                          </span>
                        </button>
                        {showFilteredDrafts && (
                          <div className="mt-1.5 space-y-1.5">
                            {filteredSheets.map((s) => renderSheetCard(s, true))}
                          </div>
                        )}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>

            {/* Active Sheet Metadata Editor */}
            {activeSheet && (
              <div className="p-4 pb-[max(16px,env(safe-area-inset-bottom))] md:pb-4 md:flex-1 flex flex-col space-y-3 md:overflow-y-auto bg-zinc-950/50">
                <div className="text-xs font-medium text-zinc-200 flex items-center justify-between gap-2">
                  <span>Edit selected view #{sheets.findIndex((s) => s.id === activeSheet.id) + 1}</span>
                  {selectedSheetIds.has(activeSheet.id) ? (
                    <span className="text-[11px] text-zinc-300 font-medium flex items-center gap-1 shrink-0">
                      <Check className="w-3 h-3 text-amber-400" />
                      <span>Included in plan</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => toggleSheetSelection(activeSheet.id)}
                      className="text-[11px] text-amber-400 hover:text-amber-300 font-medium shrink-0"
                    >
                      + Include in Plan
                    </button>
                  )}
                </div>

                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-zinc-400">
                    Sheet name
                  </label>
                  <input
                    type="text"
                    value={activeSheet.name}
                    onChange={(e) => updateActiveSheet({ name: e.target.value })}
                    className="w-full bg-zinc-900 border border-zinc-700/80 rounded-lg px-2.5 py-2 sm:py-1.5 text-base sm:text-xs text-white focus:outline-none focus:border-amber-400"
                    placeholder="e.g. Ground Floor Plan"
                  />
                  {sheetSnapshots[activeSheet.id] && (
                    <div className="flex items-center gap-2 p-1.5 rounded-lg bg-zinc-900/80 border border-zinc-800">
                      <img
                        src={sheetSnapshots[activeSheet.id]}
                        alt="Selected layout reference"
                        className="w-16 h-10 object-contain rounded border border-zinc-800 bg-zinc-950 shrink-0"
                      />
                      <span className="text-[10px] text-zinc-400">
                        Captured layout box reference
                      </span>
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-zinc-400 mb-1">
                    Sheet description (what this view represents)
                  </label>
                  <textarea
                    rows={3}
                    value={activeSheet.description}
                    onChange={(e) => updateActiveSheet({ description: e.target.value })}
                    className="w-full bg-zinc-900 border border-zinc-700/80 rounded-lg p-2.5 text-base sm:text-xs text-white focus:outline-none focus:border-amber-400 resize-none"
                    placeholder="e.g., Working plan showing room boundaries, external columns, staircase details..."
                  />
                </div>

                <div className="p-2.5 rounded-xl bg-zinc-900 border border-zinc-800 text-[10px] text-zinc-400 space-y-1 font-mono tabular-nums">
                  <div>Window bounds:</div>
                  <div className="text-zinc-300">
                    X: [{activeSheet.bbox.min_x.toFixed(1)}, {activeSheet.bbox.max_x.toFixed(1)}] | Y: [{activeSheet.bbox.min_y.toFixed(1)}, {activeSheet.bbox.max_y.toFixed(1)}]
                  </div>
                  <div>
                    Span: {activeSheet.bbox.width.toFixed(1)} × {activeSheet.bbox.height.toFixed(1)} units
                  </div>
                </div>

                <div className="pt-1 flex items-center justify-between">
                  <button
                    type="button"
                    onClick={() => zoomToSheet(activeSheet)}
                    className="text-[11px] text-amber-400 hover:text-amber-300 flex items-center gap-1 font-medium py-1"
                  >
                    <Maximize2 className="w-3 h-3" />
                    <span>Focus View on Canvas</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

      </div>
    </div>
  );
};

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function cropRawDataToSheet(fullRaw: any, targetSheet: SheetConfig) {
  if (!fullRaw || !targetSheet) return fullRaw;
  if (fullRaw.source_kind === 'raster') {
    const sh: any = targetSheet;
    const isCal = Boolean(sh.is_calibrated ?? fullRaw.is_calibrated);
    const b = sh.bbox || fullRaw.bbox_raw || { min_x: 0, min_y: 0, max_x: sh.width_px || 100, max_y: sh.height_px || 100 };
    return {
      ...fullRaw,
      source_kind: 'raster',
      image_url: sh.image_url || fullRaw.image_url,
      width_px: sh.width_px ?? fullRaw.width_px,
      height_px: sh.height_px ?? fullRaw.height_px,
      scale_to_m: Number(sh.scale_to_m ?? fullRaw.scale_to_m ?? 1.0),
      is_calibrated: isCal,
      unit_name: isCal ? 'm' : 'px',
      bbox_raw: b,
      bbox_full: b,
      active_sheet: targetSheet,
    };
  }
  const rawB = targetSheet.bbox || fullRaw.bbox_raw || { min_x: 0, min_y: 0, max_x: 100, max_y: 100 };
  const b = {
    ...rawB,
    width: rawB.width ?? Math.abs(rawB.max_x - rawB.min_x),
    height: rawB.height ?? Math.abs(rawB.max_y - rawB.min_y),
  };
  const padX = Math.max(0.5, (b.width || 50) * 0.025);
  const padY = Math.max(0.5, (b.height || 50) * 0.025);
  const minX = Math.min(b.min_x, b.max_x) - padX;
  const maxX = Math.max(b.min_x, b.max_x) + padX;
  const minY = Math.min(b.min_y, b.max_y) - padY;
  const maxY = Math.max(b.min_y, b.max_y) + padY;
  const inBox = (x: number, y: number) => x >= minX && x <= maxX && y >= minY && y <= maxY;

  const lines = (fullRaw.lines || []).filter(
    (ln: any) =>
      ln?.start?.length >= 2 &&
      ln?.end?.length >= 2 &&
      inBox(ln.start[0], ln.start[1]) &&
      inBox(ln.end[0], ln.end[1])
  );
  const polylines = (fullRaw.polylines || []).filter(
    (pl: any) =>
      Array.isArray(pl?.points) &&
      pl.points.length > 0 &&
      pl.points.some((pt: any) => pt?.length >= 2 && inBox(pt[0], pt[1]))
  );
  const arcs_circles = (fullRaw.arcs_circles || []).filter(
    (ac: any) => ac?.center?.length >= 2 && inBox(ac.center[0], ac.center[1])
  );
  const texts = (fullRaw.texts || []).filter(
    (t: any) => typeof t?.x === 'number' && typeof t?.y === 'number' && inBox(t.x, t.y)
  );
  const hatches = (fullRaw.hatches || []).filter(
    (h: any) =>
      Array.isArray(h?.points) &&
      h.points.length > 0 &&
      h.points[0]?.length >= 2 &&
      inBox(h.points[0][0], h.points[0][1])
  );
  const inserts = (fullRaw.inserts || []).filter((ins: any) => {
    const pos = ins?.pos || ins?.insert || [ins?.x, ins?.y];
    return typeof pos?.[0] === 'number' && typeof pos?.[1] === 'number' && inBox(pos[0], pos[1]);
  });

  // Guard single-sheet already-cropped payload whose active_sheet matches targetSheet
  const croppedCount =
    lines.length + polylines.length + arcs_circles.length + texts.length + hatches.length + inserts.length;
  const origCount =
    (fullRaw.lines?.length || 0) +
    (fullRaw.polylines?.length || 0) +
    (fullRaw.arcs_circles?.length || 0) +
    (fullRaw.texts?.length || 0) +
    (fullRaw.inserts?.length || 0);
  if (croppedCount === 0 && origCount > 0 && fullRaw.active_sheet?.id === targetSheet.id) {
    logWarn('cad_render', `Sheet crop fallback used for ${targetSheet.id}`, {
      extra: { sheetId: targetSheet.id, origCount },
    });
    return fullRaw;
  }

  const layerCounts: Record<string, number> = {};
  for (const item of [...lines, ...polylines, ...arcs_circles, ...texts, ...hatches, ...inserts]) {
    if (item.layer) layerCounts[item.layer] = (layerCounts[item.layer] || 0) + 1;
  }
  const filteredLayers = (fullRaw.layers || [])
    .filter((lyr: any) => (layerCounts[lyr.name] || 0) > 0)
    .map((lyr: any) => ({ ...lyr, entity_count: layerCounts[lyr.name] || 0 }));

  return {
    ...fullRaw,
    bbox_raw: b,
    bbox_full: b,
    active_sheet: targetSheet,
    sheets: [targetSheet],
    layers: filteredLayers.length > 0 ? filteredLayers : fullRaw.layers,
    lines,
    polylines,
    arcs_circles,
    texts,
    hatches,
    inserts,
    tables: fullRaw.tables || [],
    cleanup_stats: {
      is_cropped: true,
      sheet_id: targetSheet.id,
      sheet_name: targetSheet.name,
      cleaned_primitives:
        lines.length + polylines.length + arcs_circles.length + texts.length + hatches.length,
    },
  };
}
