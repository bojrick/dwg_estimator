import { WorldBBox } from './CadEstimatorCanvas';
import {
  RoomDefinition,
  ExcludedVoidPolygon,
  DetectedColumnGeometry,
  DetectedSunkSlab,
  DetectedProjectionRibbon,
  DetectedStaircaseCore,
  OpeningDefinition,
  OpeningInstanceGeometry,
  OpeningType,
  ArchitecturalParameters,
  BuildingFloorLevel,
  BuildingStackProfile,
  SheetEstimateRecord,
  OpeningScheduleRow,
} from '../ArchitecturalEstimator/types';
import {
  ElectricalPointItem,
  ElectricalPointType,
  ElectricalParameters,
} from '../ElectricalEstimator/types';
import {
  PlumbingFixtureItem,
  PlumbingFixtureType,
  PlumbingParameters,
} from '../PlumbingEstimator/types';
import {
  FireProtectionItem,
  FireItemType,
  FireProtectionParameters,
} from '../FireEstimator/types';

export interface LayerStat {
  name: string;
  color: string;
  entityCount: number;
  lineLengthM: number;
  closedAreaM2: number;
  circleArcCount: number;
  textCount: number;
  inferredRole: string;
}

export interface TitleBlockFence {
  excludedZones: WorldBBox[];
  sheetFrameBoxes: WorldBBox[];
}

export type SheetViewType =
  | 'floor_plan'
  | 'vertical_section'
  | 'facade_elevation'
  | 'detail_schedule';

export interface SectionDatum {
  label: string;
  elevationM: number;
  y: number;
}

export interface SheetViewClassification {
  viewType: SheetViewType;
  reason: string;
  sectionDatums: SectionDatum[];
  inferredFloorHeightM?: number;
  inferredPlinthHeightM?: number;
  inferredBeamDepthM?: number;
}

const ANNOTATION_LAYER_RE =
  /(GRID|AXIS|DIM|TEXT|ANNO|TITLE|TITEL|BORDER|FRAME|SHEET|DEFPOINTS|HATCH)/i;

const TITLE_NOTES_META_RE =
  /(GENERAL\s*NOTES|\bNOTES?\b|PROJECT|SCALE|DRG\.?\s*NO|DRAWING\s*NO|ARCHITECT|COMMENCEMENT|AMBIGUITY|ALL\s+DIMENSIONS|REFER\s+STRUCTURAL|FINISHED\s+FLOOR|CONSULTANT)/i;

function inBox(x: number, y: number, box?: WorldBBox | null): boolean {
  if (!box) return true;
  return x >= box.min_x && x <= box.max_x && y >= box.min_y && y <= box.max_y;
}

function getEffectiveSheetBox(rawData: any, box?: WorldBBox | null): WorldBBox | null {
  const b = box || rawData?.active_sheet?.bbox || rawData?.bbox_raw || rawData?.bbox_full;
  if (!b) return null;
  const min_x = Math.min(b.min_x, b.max_x);
  const max_x = Math.max(b.min_x, b.max_x);
  const min_y = Math.min(b.min_y, b.max_y);
  const max_y = Math.max(b.min_y, b.max_y);
  if (max_x - min_x <= 0 || max_y - min_y <= 0) return null;
  return { min_x, min_y, max_x, max_y, width: max_x - min_x, height: max_y - min_y };
}

function bboxOfPoints(pts: number[][]): WorldBBox {
  let min_x = Infinity;
  let min_y = Infinity;
  let max_x = -Infinity;
  let max_y = -Infinity;
  for (const p of pts) {
    if (p[0] < min_x) min_x = p[0];
    if (p[0] > max_x) max_x = p[0];
    if (p[1] < min_y) min_y = p[1];
    if (p[1] > max_y) max_y = p[1];
  }
  return { min_x, min_y, max_x, max_y, width: max_x - min_x, height: max_y - min_y };
}

function isRectPolyline(pts: number[][], scaleToM: number, closed?: boolean): boolean {
  if (!pts || pts.length < 4) return false;
  const isClosed =
    Boolean(closed) ||
    Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) *
    scaleToM <
    0.25;
  if (!isClosed) return false;
  const b = bboxOfPoints(pts);
  const w = b.width || 0;
  const h = b.height || 0;
  if (w <= 0 || h <= 0) return false;
  const tolX = Math.max(w * 0.02, 0.05 / Math.max(scaleToM, 1e-5));
  const tolY = Math.max(h * 0.02, 0.05 / Math.max(scaleToM, 1e-5));
  return pts.every(
    (p) =>
      Math.min(Math.abs(p[0] - b.min_x), Math.abs(p[0] - b.max_x)) <= tolX ||
      Math.min(Math.abs(p[1] - b.min_y), Math.abs(p[1] - b.max_y)) <= tolY
  );
}

/**
 * Layer-agnostic geometric detector for outer sheet borders and peripheral
 * title-block / General Notes boxes along sheet margins.
 */
export function detectTitleBlockZones(rawData: any, box?: WorldBBox | null): TitleBlockFence {
  const sb = getEffectiveSheetBox(rawData, box);
  if (!sb) return { excludedZones: [], sheetFrameBoxes: [] };
  const scaleToM = Number(rawData?.scale_to_m) || 1.0;
  const sbW = sb.width || sb.max_x - sb.min_x;
  const sbH = sb.height || sb.max_y - sb.min_y;
  const padTol = Math.max(0.5 / Math.max(scaleToM, 1e-5), Math.max(sbW, sbH) * 0.03);

  const sheetFrameBoxes: WorldBBox[] = [];
  type EdgeSide = 'bottom' | 'top' | 'left' | 'right';
  interface PeriphCandidate {
    bbox: WorldBBox;
    side: EdgeSide;
    layer: string;
    hasMeta: boolean;
    hasRoomOnly: boolean;
  }
  const candidates: PeriphCandidate[] = [];
  const allTexts: any[] = rawData?.texts || [];

  for (const pl of rawData?.polylines || []) {
    const pts = pl.points;
    if (!isRectPolyline(pts, scaleToM, pl.closed)) continue;
    if (!pts.some((p: number[]) => inBox(p[0], p[1], sb))) continue;
    const pb = bboxOfPoints(pts);
    const pw = pb.width || 0;
    const ph = pb.height || 0;

    // Outer sheet border frame
    if (pw >= sbW * 0.85 && ph >= sbH * 0.85) {
      sheetFrameBoxes.push(pb);
      continue;
    }

    let side: EdgeSide | null = null;
    if (Math.abs(pb.min_y - sb.min_y) <= padTol && ph <= sbH * 0.25 && pw >= sbW * 0.05) {
      side = 'bottom';
    } else if (Math.abs(pb.max_y - sb.max_y) <= padTol && ph <= sbH * 0.25 && pw >= sbW * 0.05) {
      side = 'top';
    } else if (Math.abs(pb.min_x - sb.min_x) <= padTol && pw <= sbW * 0.28 && ph >= sbH * 0.05) {
      side = 'left';
    } else if (Math.abs(pb.max_x - sb.max_x) <= padTol && pw <= sbW * 0.28 && ph >= sbH * 0.05) {
      side = 'right';
    }
    if (!side) continue;

    const insideTexts = allTexts.filter(
      (t) => typeof t?.x === 'number' && typeof t?.y === 'number' && inBox(t.x, t.y, pb)
    );
    let numberedNotes = 0;
    let metaHits = 0;
    let roomHits = 0;
    for (const t of insideTexts) {
      const txt = stripDxfMtext(String(t.text || ''));
      if (!txt) continue;
      if (/^\s*\d{1,2}\.\s+[A-Z]/i.test(txt)) numberedNotes++;
      if (TITLE_NOTES_META_RE.test(txt)) metaHits++;
      if (/\b(bedroom|bed\s*room|toilet|bath|kitchen|living|drawing|store|wash)\b/i.test(txt)) {
        roomHits++;
      }
    }
    const isTitleLayer = /TITLE|TITEL|BORDER|FRAME|SHEET/i.test(String(pl.layer || ''));
    const hasMeta = isTitleLayer || metaHits >= 1 || numberedNotes >= 2;
    const hasRoomOnly = !hasMeta && roomHits >= 2;
    if (!hasRoomOnly) {
      candidates.push({ bbox: pb, side, layer: String(pl.layer || '0'), hasMeta, hasRoomOnly });
    }
  }

  // Group edge-tiled peripheral strips of >=2 adjacent cells with matching thickness
  const fencedSet = new Set<number>();
  candidates.forEach((c, idx) => {
    if (c.hasMeta) fencedSet.add(idx);
  });

  for (const side of ['bottom', 'top', 'left', 'right'] as EdgeSide[]) {
    const idxs = candidates
      .map((c, i) => ({ c, i }))
      .filter((item) => item.c.side === side);
    if (idxs.length < 2) continue;
    const horizontal = side === 'bottom' || side === 'top';
    const edgeSpan = horizontal ? sbW : sbH;
    // Cluster by matching strip thickness (height for bottom/top, width for left/right)
    for (let a = 0; a < idxs.length; a++) {
      const thickA = horizontal ? idxs[a].c.bbox.height! : idxs[a].c.bbox.width!;
      const group = idxs.filter(({ c }) => {
        const thickB = horizontal ? c.bbox.height! : c.bbox.width!;
        return Math.abs(thickA - thickB) / Math.max(thickA, thickB, 1e-6) <= 0.15;
      });
      if (group.length < 2) continue;
      const totalSpan = group.reduce(
        (acc, { c }) => acc + (horizontal ? c.bbox.width! : c.bbox.height!),
        0
      );
      if (totalSpan >= edgeSpan * 0.4) {
        for (const g of group) fencedSet.add(g.i);
      }
    }
  }

  const excludedZones: WorldBBox[] = [];
  fencedSet.forEach((idx) => {
    const b = candidates[idx].bbox;
    // Deduplicate identical boxes
    const dup = excludedZones.some(
      (z) =>
        Math.abs(z.min_x - b.min_x) < 1e-3 &&
        Math.abs(z.min_y - b.min_y) < 1e-3 &&
        Math.abs(z.max_x - b.max_x) < 1e-3 &&
        Math.abs(z.max_y - b.max_y) < 1e-3
    );
    if (!dup) excludedZones.push(b);
  });

  return { excludedZones, sheetFrameBoxes };
}

function isPointInExcludedZones(x: number, y: number, fence: TitleBlockFence, pad = 0): boolean {
  for (const z of fence.excludedZones) {
    if (x >= z.min_x - pad && x <= z.max_x + pad && y >= z.min_y - pad && y <= z.max_y + pad) {
      return true;
    }
  }
  return false;
}

function isPointOnFrameBorder(
  x: number,
  y: number,
  frame: WorldBBox,
  tol: number
): boolean {
  const withinX = x >= frame.min_x - tol && x <= frame.max_x + tol;
  const withinY = y >= frame.min_y - tol && y <= frame.max_y + tol;
  if (!withinX || !withinY) return false;
  return (
    Math.abs(x - frame.min_x) <= tol ||
    Math.abs(x - frame.max_x) <= tol ||
    Math.abs(y - frame.min_y) <= tol ||
    Math.abs(y - frame.max_y) <= tol
  );
}

function isSegmentExcludedByFence(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  fence: TitleBlockFence,
  scaleToM: number
): boolean {
  if (fence.excludedZones.length === 0 && fence.sheetFrameBoxes.length === 0) return false;
  const pad = 0.05 / Math.max(scaleToM, 1e-5);
  const mx = (x1 + x2) * 0.5;
  const my = (y1 + y2) * 0.5;
  if (
    isPointInExcludedZones(mx, my, fence, pad) ||
    (isPointInExcludedZones(x1, y1, fence, pad) && isPointInExcludedZones(x2, y2, fence, pad))
  ) {
    return true;
  }
  const frameTol = 0.15 / Math.max(scaleToM, 1e-5);
  for (const f of fence.sheetFrameBoxes) {
    if (isPointOnFrameBorder(x1, y1, f, frameTol) && isPointOnFrameBorder(x2, y2, f, frameTol)) {
      return true;
    }
  }
  return false;
}

function isPolyExcludedByFence(
  pts: number[][],
  fence: TitleBlockFence,
  scaleToM: number
): boolean {
  if (!pts || pts.length === 0) return false;
  if (fence.excludedZones.length === 0 && fence.sheetFrameBoxes.length === 0) return false;
  const pad = 0.05 / Math.max(scaleToM, 1e-5);
  if (pts.every((p) => isPointInExcludedZones(p[0], p[1], fence, pad))) {
    return true;
  }
  const pb = bboxOfPoints(pts);
  const frameTol = 0.25 / Math.max(scaleToM, 1e-5);
  for (const f of fence.sheetFrameBoxes) {
    if (
      Math.abs(pb.min_x - f.min_x) <= frameTol &&
      Math.abs(pb.max_x - f.max_x) <= frameTol &&
      Math.abs(pb.min_y - f.min_y) <= frameTol &&
      Math.abs(pb.max_y - f.max_y) <= frameTol
    ) {
      return true;
    }
  }
  return false;
}

function polyLengthWorld(pts: number[][], closed?: boolean): number {
  if (!pts || pts.length < 2) return 0;
  let len = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    len += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
  }
  if (closed && pts.length >= 3) {
    len += Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]);
  }
  return len;
}

function polyAreaWorld(pts: number[][]): number {
  if (!pts || pts.length < 3) return 0;
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s) * 0.5;
}

export function analyzeCadLayers(
  rawData: any,
  discipline: 'architectural' | 'electrical' | 'plumbing' | 'fire',
  box?: WorldBBox | null,
  roleOverrides: Record<string, string> = {},
  precomputedFence?: TitleBlockFence
): LayerStat[] {
  if (!rawData) return [];
  const scaleToM = Number(rawData.scale_to_m) || 1.0;
  const fence = precomputedFence ?? detectTitleBlockZones(rawData, box);
  const map = new Map<string, LayerStat>();

  const ensure = (lname?: string, color?: string): LayerStat => {
    const key = lname || '0';
    let entry = map.get(key);
    if (!entry) {
      entry = {
        name: key,
        color: color || '#94a3b8',
        entityCount: 0,
        lineLengthM: 0,
        closedAreaM2: 0,
        circleArcCount: 0,
        textCount: 0,
        inferredRole: roleOverrides[key] || inferLayerRole(key, discipline),
      };
      map.set(key, entry);
    }
    return entry;
  };

  for (const ln of rawData.lines || []) {
    if (!inBox(ln.start[0], ln.start[1], box) && !inBox(ln.end[0], ln.end[1], box)) continue;
    if (isSegmentExcludedByFence(ln.start[0], ln.start[1], ln.end[0], ln.end[1], fence, scaleToM)) {
      continue;
    }
    const st = ensure(ln.layer, ln.color);
    st.entityCount++;
    st.lineLengthM += Math.hypot(ln.end[0] - ln.start[0], ln.end[1] - ln.start[1]) * scaleToM;
  }

  for (const pl of rawData.polylines || []) {
    if (!pl.points || pl.points.length < 2) continue;
    if (!pl.points.some((p: number[]) => inBox(p[0], p[1], box))) continue;
    if (isPolyExcludedByFence(pl.points, fence, scaleToM)) continue;
    const st = ensure(pl.layer, pl.color);
    st.entityCount++;
    st.lineLengthM += polyLengthWorld(pl.points, pl.closed) * scaleToM;
    const isClosed =
      pl.closed ||
      (pl.points.length >= 4 &&
        Math.hypot(
          pl.points[0][0] - pl.points[pl.points.length - 1][0],
          pl.points[0][1] - pl.points[pl.points.length - 1][1]
        ) *
        scaleToM <
        0.15);
    if (isClosed) {
      st.closedAreaM2 += polyAreaWorld(pl.points) * scaleToM * scaleToM;
    }
  }

  for (const ac of rawData.arcs_circles || []) {
    if (!ac.center || !inBox(ac.center[0], ac.center[1], box)) continue;
    if (isPointInExcludedZones(ac.center[0], ac.center[1], fence)) continue;
    const st = ensure(ac.layer, ac.color);
    st.entityCount++;
    st.circleArcCount++;
  }

  for (const t of rawData.texts || []) {
    if (!inBox(t.x, t.y, box)) continue;
    if (isPointInExcludedZones(t.x, t.y, fence)) continue;
    const st = ensure(t.layer, t.color);
    st.entityCount++;
    st.textCount++;
  }

  for (const h of rawData.hatches || []) {
    const pts = h.points;
    if (!pts || pts.length < 3) continue;
    if (!pts.some((p: number[]) => inBox(p[0], p[1], box))) continue;
    if (isPolyExcludedByFence(pts, fence, scaleToM)) continue;
    const st = ensure(h.layer, h.color);
    st.entityCount++;
  }

  for (const ins of rawData.inserts || []) {
    const pos = ins.pos || ins.insert || [ins.x, ins.y];
    if (typeof pos?.[0] !== 'number' || typeof pos?.[1] !== 'number') continue;
    if (!inBox(pos[0], pos[1], box)) continue;
    if (isPointInExcludedZones(pos[0], pos[1], fence)) continue;
    const st = ensure(ins.layer, ins.color);
    st.entityCount++;
  }

  return Array.from(map.values())
    .map((s) => ({
      ...s,
      lineLengthM: Math.round(s.lineLengthM * 10) / 10,
      closedAreaM2: Math.round(s.closedAreaM2 * 10) / 10,
      inferredRole: roleOverrides[s.name] || s.inferredRole,
    }))
    .sort((a, b) => b.entityCount - a.entityCount);
}

export type MepMeasurementMode = 'measured' | 'parametric_allowance';

export function inferLayerRole(
  layerName: string,
  discipline: 'architectural' | 'electrical' | 'plumbing' | 'fire'
): string {
  const s = layerName.toUpperCase();
  if (ANNOTATION_LAYER_RE.test(s)) return 'annotation';

  if (discipline === 'architectural') {
    if (/(SUNK|SUNKEN|DEPRESS)/.test(s)) return 'sunk_slab';
    if (/(PROJECTION|PROJECTINO|CHAJJA|OVERHANG|SUNSHADE)/.test(s)) return 'projection';
    if (/(RAILING|GLASS.*RAIL|SS.*RAIL|HANDRAIL|BALUSTRADE)/.test(s)) return 'railing';
    if (/(PARAPET|PRPT|PERA.*WALL|BALCONY.*WALL|TERRACE.*WALL)/.test(s)) return 'parapet';
    if (/(EXT.*WALL|WALL.*EXT|OUTER.*WALL|230|200.*WALL)/.test(s)) return 'ext_wall';
    if (/(INT.*WALL|WALL.*INT|PART|115|100.*WALL)/.test(s)) return 'int_wall';
    if (/(WALL|BRICK|MASON|BLK|BLOCK|AAC)/.test(s)) return 'wall';
    if (/(?:^|[^A-Z0-9])(DOOR|DOORS|DR|OPEN|OPENING)(?:$|[^A-Z0-9])/.test(s)) return 'door';
    if (/(WIN|WDW|GLAZ|VENT)/.test(s)) return 'window';
    if (/(ROOM|AREA|SPACE|FLOOR|TILE|FINISH)/.test(s)) return 'room';
    return 'general';
  }

  // Guard MEP disciplines against architectural/structural layers (e.g. "ms pipe", walls, railings, drawings)
  const hasExplicitMepPrefix =
    /^(?:P|PLB|PHE|SAN|E|EL|ELEC|FP|FF|FIRE|MEP)[-_\s]/.test(s);
  const isNonMepArchLayer =
    /(?:^|[^A-Z0-9])(MS[\s_-]*PIPE|WALL|DOOR|WINDOW|WDW|RAILING|HANDRAIL|BALUSTRADE|PARAPET|COLUMN|COL|BEAM|SLAB|CHAJJA|PROJECTION|PROJECTINO|SUNK|SUNKEN|STAIR|LIFT|ROOM|FURN|FACADE|ELEV|SECTION|DRAWING|PLOT|BOUNDARY)(?:$|[^A-Z0-9])/.test(
      s
    );
  if (!hasExplicitMepPrefix && isNonMepArchLayer) return 'general';

  if (discipline === 'electrical') {
    if (/(?:^|[^A-Z0-9])(COND|CONDUIT|WIRE|WIRING|CABLE|CIRC|CIRCUIT|LOOP|TRAY)(?:$|[^A-Z0-9])/.test(s)) {
      return 'conduit';
    }
    if (/(?:^|[^A-Z0-9])(LIGHT|LTG|LTGG|LED|LAMP|FIXT|LUM|T5|BRACKET|CHANDELIER)(?:$|[^A-Z0-9])/.test(s)) {
      return 'light';
    }
    if (/(?:^|[^A-Z0-9])(FAN|EX[\s_.-]*FAN|CEILING[\s_-]*FAN|EXH|EXHAUST)(?:$|[^A-Z0-9])/.test(s)) {
      return 'fan';
    }
    if (/(?:^|[^A-Z0-9])(15A|16A|20A|5-15A|5_15A|POWER|PWR|RAW[\s_-]*POWER|AC|AC[\s_-]*PT|AC[\s_-]*UNIT|HVAC|GEYSER|CHIMNEY|HOB)(?:$|[^A-Z0-9])/.test(s)) {
      return 'power';
    }
    if (/(?:^|[^A-Z0-9])(5A|6A|SOCK|SOCKET|PLUG|RAW|SW|SWITCH|SB|SWITCHBOARD|TV|DATA|RJ45|CAMERA|CCTV|BELL|CALLBELL|JUNCTION|JUNC|MTR|METER|TELE|WIFI)(?:$|[^A-Z0-9])/.test(s)) {
      return 'socket';
    }
    if (/(?:^|[^A-Z0-9])(DB|LDB|PDB|FDB|CDB|MDB|SDB|PANEL|DIST|SFU|BUSBAR)(?:$|[^A-Z0-9])/.test(s)) {
      return 'db';
    }
    return 'general';
  }

  if (discipline === 'plumbing') {
    const hasPlumbPipeCtx =
      /(?:^|[^A-Z0-9])(CPVC|UPVC|PVC|SWR|SOIL|WASTE|DRAIN|SUPPLY|WATER|WTR|CWS|HWS|PLUMB|PLB|PHE|SAN|SEWER)(?:$|[^A-Z0-9])/.test(
        s
      );
    if (
      /(?:^|[^A-Z0-9])(SOIL|SVP|SEWER|FOUL)(?:$|[^A-Z0-9])/.test(s) ||
      (hasPlumbPipeCtx && /(?:^|[^A-Z0-9])110(?:MM)?(?:$|[^A-Z0-9])/.test(s))
    ) {
      return 'drain_110';
    }
    if (
      /(?:^|[^A-Z0-9])(WASTE|WVP|SULLAGE|DRAIN|SWR|RWP)(?:$|[^A-Z0-9])/.test(s) ||
      (hasPlumbPipeCtx && /(?:^|[^A-Z0-9])75(?:MM)?(?:$|[^A-Z0-9])/.test(s))
    ) {
      return 'drain_75';
    }
    if (
      /(?:^|[^A-Z0-9])(MAIN[\s_-]*WTR|RISER[\s_-]*WTR|HEADER)(?:$|[^A-Z0-9])/.test(s) ||
      (hasPlumbPipeCtx && /(?:^|[^A-Z0-9])25(?:MM)?(?:$|[^A-Z0-9])/.test(s))
    ) {
      return 'supply_25';
    }
    if (
      /(?:^|[^A-Z0-9])(HOT[\s_-]*WTR|HWS|HW[\s_-]*PIPE)(?:$|[^A-Z0-9])/.test(s) ||
      (hasPlumbPipeCtx && /(?:^|[^A-Z0-9])20(?:MM)?(?:$|[^A-Z0-9])/.test(s))
    ) {
      return 'supply_20';
    }
    if (
      /(?:^|[^A-Z0-9])(CPVC|UPVC|CWS|COLD[\s_-]*WTR|WTR|WATER[\s_-]*LINE|WATER[\s_-]*SUPPLY|SUPPLY[\s_-]*PIPE|PLB[\s_-]*PIPE|PHE[\s_-]*PIPE)(?:$|[^A-Z0-9])/.test(
        s
      )
    ) {
      return 'supply_15';
    }
    if (/(?:^|[^A-Z0-9])(SAN|SANITARY|FIXT|WC|PLUMB|PHE|BASIN|SINK|TRAP)(?:$|[^A-Z0-9])/.test(s)) {
      return 'fixture';
    }
    return 'general';
  }

  if (discipline === 'fire') {
    const hasFirePipeCtx =
      /(?:^|[^A-Z0-9])(FIRE|FF|FP|SPR|SPRINKLER|HYD|HYDRANT|WET[\s_-]*RISER|HOSE)(?:$|[^A-Z0-9])/.test(
        s
      );
    if (
      /(?:^|[^A-Z0-9])(SPR[\s_-]*RISER|FIRE[\s_-]*RISER|WET[\s_-]*RISER|RISER[\s_-]*PIPE)(?:$|[^A-Z0-9])/.test(
        s
      ) ||
      (hasFirePipeCtx && /(?:^|[^A-Z0-9])(MAIN|HEADER|150|100)(?:$|[^A-Z0-9])/.test(s))
    ) {
      return 'riser_pipe';
    }
    if (
      /(?:^|[^A-Z0-9])(SPR[\s_-]*PIPE|FIRE[\s_-]*PIPE|BRANCH[\s_-]*PIPE|FF[\s_-]*PIPE|FP[\s_-]*PIPE)(?:$|[^A-Z0-9])/.test(
        s
      ) ||
      (hasFirePipeCtx && /(?:^|[^A-Z0-9])(BRANCH|PIPE|65|50|40|32|25)(?:$|[^A-Z0-9])/.test(s))
    ) {
      return 'branch_pipe';
    }
    if (/(?:^|[^A-Z0-9])(SPR|SPRINKLER|HEAD|PEND|UPRIGHT)(?:$|[^A-Z0-9])/.test(s)) {
      return 'sprinkler';
    }
    if (/(?:^|[^A-Z0-9])(FHR|HOSE|REEL|FHC)(?:$|[^A-Z0-9])/.test(s)) {
      return 'hose_reel';
    }
    if (/(?:^|[^A-Z0-9])(HYD|HYDRANT|LANDING[\s_-]*VALVE|VALVE)(?:$|[^A-Z0-9])/.test(s)) {
      return 'landing_valve';
    }
    if (/(?:^|[^A-Z0-9])(EXT|EXTINGUISHER|FE|ABC|CO2)(?:$|[^A-Z0-9])/.test(s)) {
      return 'extinguisher';
    }
    return 'general';
  }

  return 'general';
}

function stripDxfMtext(raw: string): string {
  return String(raw || '')
    .replace(/\\P/gi, '\n')
    .replace(/\\X/gi, '\n')
    .replace(/\\[fFcCHWTQApS][^;]*;/g, '')
    .replace(/[{}]/g, '')
    .trim();
}

export function parseDimTokenWithLabel(
  rawInput: string
): { wM: number; hM: number; label: string } | null {
  const str = stripDxfMtext(rawInput);

  const ftInRe =
    /(\d{1,2}(?:\.\d+)?)\s*['’]\s*(?:[-–—]?\s*(\d{1,2}(?:\.\d+)?)\s*(?:["”]|''|in\b)?)?\s*[xX×*]\s*(\d{1,2}(?:\.\d+)?)\s*['’]\s*(?:[-–—]?\s*(\d{1,2}(?:\.\d+)?)\s*(?:["”]|''|in\b)?)?/;
  const ftMatch = str.match(ftInRe);
  if (ftMatch) {
    const f1 = parseFloat(ftMatch[1]) + (ftMatch[2] ? parseFloat(ftMatch[2]) / 12 : 0);
    const f2 = parseFloat(ftMatch[3]) + (ftMatch[4] ? parseFloat(ftMatch[4]) / 12 : 0);
    const w = Math.round(f1 * 0.3048 * 1000) / 1000;
    const h = Math.round(f2 * 0.3048 * 1000) / 1000;
    if (w >= 0.35 && h >= 0.35 && w <= 45 && h <= 45) {
      return { wM: w, hM: h, label: ftMatch[0].trim() };
    }
  }

  const numRe =
    /(\d+(?:\.\d+)?)\s*(mm|cm|m|ft|feet)?\s*[xX×*]\s*(\d+(?:\.\d+)?)\s*(mm|cm|m|ft|feet)?/i;
  const numMatch = str.match(numRe);
  if (numMatch) {
    let a = parseFloat(numMatch[1]);
    let b = parseFloat(numMatch[3]);
    const unit = (numMatch[2] || numMatch[4] || '').toLowerCase();

    if (unit === 'mm' || (a >= 350 && b >= 350)) {
      a /= 1000;
      b /= 1000;
    } else if (unit === 'cm' || (a >= 65 && b >= 65 && a < 350 && b < 350)) {
      a /= 100;
      b /= 100;
    } else if (
      unit === 'ft' ||
      unit === 'feet' ||
      (a > 7.5 && b > 7.5 && a <= 45 && b <= 45 && !str.includes('.'))
    ) {
      a *= 0.3048;
      b *= 0.3048;
    }
    if (a >= 0.35 && b >= 0.35 && a <= 50 && b <= 50) {
      return {
        wM: Math.round(a * 1000) / 1000,
        hM: Math.round(b * 1000) / 1000,
        label: numMatch[0].trim(),
      };
    }
  }
  return null;
}

function parseDimTokenToMeters(str: string): [number, number] | null {
  const parsed = parseDimTokenWithLabel(str);
  return parsed ? [parsed.wM, parsed.hM] : null;
}

export function pointInPoly(x: number, y: number, pts: number[][]): boolean {
  if (!pts || pts.length < 3) return false;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0],
      yi = pts[i][1];
    const xj = pts[j][0],
      yj = pts[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export interface WallBoundaryEnclosure {
  boundaryPolygon: [number, number][]; // in CAD world coords
  areaM2: number;
  perimeterM: number;
  parapetLengthM: number;
  isParapetEnclosed: boolean;
  widthM: number;
  lengthM: number;
  bbox: WorldBBox;
}

function perpDistance(p: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  return Math.abs(dy * p[0] - dx * p[1] + b[0] * a[1] - b[1] * a[0]) / Math.sqrt(lenSq);
}

function rdpSimplifyOpen(pts: [number, number][], tol: number): [number, number][] {
  if (pts.length <= 2) return pts;
  let maxD = 0;
  let maxIdx = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = perpDistance(pts[i], pts[0], pts[pts.length - 1]);
    if (d > maxD) {
      maxD = d;
      maxIdx = i;
    }
  }
  if (maxD > tol) {
    const left = rdpSimplifyOpen(pts.slice(0, maxIdx + 1), tol);
    const right = rdpSimplifyOpen(pts.slice(maxIdx), tol);
    return left.slice(0, -1).concat(right);
  }
  return [pts[0], pts[pts.length - 1]];
}

function rdpSimplifyPolygon(pts: [number, number][], tol: number): [number, number][] {
  if (pts.length <= 3) return pts;
  let maxD = 0;
  let splitIdx = 1;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]);
    if (d > maxD) {
      maxD = d;
      splitIdx = i;
    }
  }
  const half1 = rdpSimplifyOpen(pts.slice(0, splitIdx + 1), tol);
  const half2 = rdpSimplifyOpen(pts.slice(splitIdx).concat([pts[0]]), tol);
  const merged = half1.slice(0, -1).concat(half2.slice(0, -1));
  return merged.length >= 3 ? merged : pts;
}

export function traceWallBoundaryEnclosure(
  seedX: number,
  seedY: number,
  rawData: any,
  scaleToM: number,
  box?: WorldBBox | null,
  roleOverrides: Record<string, string> = {},
  precomputedFence?: TitleBlockFence
): WallBoundaryEnclosure | null {
  interface WallSeg {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    isParapet: boolean;
    layer: string;
  }
  const fence = precomputedFence ?? detectTitleBlockZones(rawData, box);
  const segments: WallSeg[] = [];

  const addSeg = (x1: number, y1: number, x2: number, y2: number, layer: string = '0') => {
    if (!inBox(x1, y1, box) && !inBox(x2, y2, box)) return;
    if (isSegmentExcludedByFence(x1, y1, x2, y2, fence, scaleToM)) return;
    const lenM = Math.hypot(x2 - x1, y2 - y1) * scaleToM;
    if (lenM < 0.2) return;
    const s = layer.toUpperCase();
    if (ANNOTATION_LAYER_RE.test(s)) return;
    const role = roleOverrides[layer] || inferLayerRole(layer, 'architectural');
    if (role === 'annotation') return;
    const isParapet =
      role === 'parapet' ||
      role === 'railing' ||
      /(PARAPET|PRPT|BALCONY.*WALL|TERRACE.*WALL|RAILING)/i.test(s) ||
      /(PARAPET|PRPT|BALCONY|TERRACE|RAILING)/i.test(role);
    segments.push({ x1, y1, x2, y2, isParapet, layer });
  };

  for (const ln of rawData?.lines || []) {
    addSeg(ln.start[0], ln.start[1], ln.end[0], ln.end[1], ln.layer);
  }
  for (const pl of rawData?.polylines || []) {
    const pts = pl.points;
    if (!pts || pts.length < 2) continue;
    for (let i = 0; i < pts.length - 1; i++) {
      addSeg(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], pl.layer);
    }
    if (pl.closed && pts.length >= 3) {
      addSeg(pts[pts.length - 1][0], pts[pts.length - 1][1], pts[0][0], pts[0][1], pl.layer);
    }
  }

  if (segments.length === 0) return null;

  // Door opening bridge segments (close small gaps 0.65m - 1.4m between wall endpoints near seed)
  const localEndpoints: { x: number; y: number }[] = [];
  for (const seg of segments) {
    if (Math.hypot(seg.x1 - seedX, seg.y1 - seedY) * scaleToM <= 16.0) {
      localEndpoints.push({ x: seg.x1, y: seg.y1 });
    }
    if (Math.hypot(seg.x2 - seedX, seg.y2 - seedY) * scaleToM <= 16.0) {
      localEndpoints.push({ x: seg.x2, y: seg.y2 });
    }
  }
  for (let i = 0; i < localEndpoints.length; i++) {
    for (let j = i + 1; j < localEndpoints.length; j++) {
      const dM =
        Math.hypot(localEndpoints[i].x - localEndpoints[j].x, localEndpoints[i].y - localEndpoints[j].y) *
        scaleToM;
      if (dM >= 0.65 && dM <= 1.35) {
        segments.push({
          x1: localEndpoints[i].x,
          y1: localEndpoints[i].y,
          x2: localEndpoints[j].x,
          y2: localEndpoints[j].y,
          isParapet: false,
          layer: 'VIRTUAL_DOOR_CLOSURE',
        });
      }
    }
  }

  const maxSearchDist = 20.0 / scaleToM;
  const minHitDist = 0.12 / scaleToM;
  const rayAngles: number[] = [];

  // 1) 90 radial rays at 4-degree intervals
  const numRegular = 90;
  for (let i = 0; i < numRegular; i++) {
    rayAngles.push((i * 2 * Math.PI) / numRegular);
  }

  // 2) Rays towards segment endpoints within search distance
  for (const seg of segments) {
    for (const [px, py] of [
      [seg.x1, seg.y1],
      [seg.x2, seg.y2],
    ]) {
      const dist = Math.hypot(px - seedX, py - seedY);
      if (dist > minHitDist && dist < maxSearchDist) {
        const ang = Math.atan2(py - seedY, px - seedX);
        const normAng = ang < 0 ? ang + 2 * Math.PI : ang;
        rayAngles.push(normAng);
        rayAngles.push((normAng - 0.001 + 2 * Math.PI) % (2 * Math.PI));
        rayAngles.push((normAng + 0.001) % (2 * Math.PI));
      }
    }
  }

  rayAngles.sort((a, b) => a - b);

  const rawHitPoints: { pt: [number, number]; isParapet: boolean; dist: number }[] = [];
  let prevAngle = -1;

  for (const ang of rayAngles) {
    if (prevAngle >= 0 && Math.abs(ang - prevAngle) < 1e-4) continue;
    prevAngle = ang;
    const dx = Math.cos(ang);
    const dy = Math.sin(ang);

    let closestT = Infinity;
    let hitParapet = false;

    for (const seg of segments) {
      const deltaX = seg.x2 - seg.x1;
      const deltaY = seg.y2 - seg.y1;
      const det = deltaX * dy - deltaY * dx;
      if (Math.abs(det) < 1e-9) continue;

      const t = (deltaX * (seg.y1 - seedY) - deltaY * (seg.x1 - seedX)) / det;
      if (t <= minHitDist || t >= closestT || t >= maxSearchDist) continue;

      const u = (dx * (seg.y1 - seedY) - dy * (seg.x1 - seedX)) / det;
      if (u >= -0.002 && u <= 1.002) {
        closestT = t;
        hitParapet = seg.isParapet;
      }
    }

    if (closestT < maxSearchDist) {
      rawHitPoints.push({
        pt: [seedX + closestT * dx, seedY + closestT * dy],
        isParapet: hitParapet,
        dist: closestT,
      });
    }
  }

  if (rawHitPoints.length < 8) return null;

  // Deduplicate points within 0.05m
  const deduped: [number, number][] = [];
  for (const h of rawHitPoints) {
    if (
      deduped.length === 0 ||
      Math.hypot(h.pt[0] - deduped[deduped.length - 1][0], h.pt[1] - deduped[deduped.length - 1][1]) * scaleToM > 0.05
    ) {
      deduped.push(h.pt);
    }
  }

  if (deduped.length < 3) return null;

  // Simplify using Ramer-Douglas-Peucker with 0.06m tolerance
  const simplified = rdpSimplifyPolygon(deduped, 0.06 / scaleToM);
  if (simplified.length < 3) return null;

  // Shoelace Area & Euclidean Perimeter
  let areaSum = 0;
  let perimSum = 0;
  const xs: number[] = [];
  const ys: number[] = [];

  for (let i = 0; i < simplified.length; i++) {
    const p1 = simplified[i];
    const p2 = simplified[(i + 1) % simplified.length];
    areaSum += p1[0] * p2[1] - p2[0] * p1[1];
    perimSum += Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    xs.push(p1[0]);
    ys.push(p1[1]);
  }

  const areaM2 = Math.round(Math.abs(areaSum) * 0.5 * scaleToM * scaleToM * 100) / 100;
  const perimeterM = Math.round(perimSum * scaleToM * 100) / 100;

  if (areaM2 < 1.2 || areaM2 > 500) return null;

  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const widthM = Math.round((maxX - minX) * scaleToM * 100) / 100;
  const lengthM = Math.round((maxY - minY) * scaleToM * 100) / 100;

  // Detect parapet boundary length along simplified edges
  let parapetLengthM = 0;
  for (let i = 0; i < simplified.length; i++) {
    const p1 = simplified[i];
    const p2 = simplified[(i + 1) % simplified.length];
    const mx = (p1[0] + p2[0]) * 0.5;
    const my = (p1[1] + p2[1]) * 0.5;
    const edgeLenM = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) * scaleToM;

    for (const seg of segments) {
      if (!seg.isParapet) continue;
      const d = perpDistance([mx, my], [seg.x1, seg.y1], [seg.x2, seg.y2]) * scaleToM;
      if (d < 0.25) {
        parapetLengthM += edgeLenM;
        break;
      }
    }
  }
  parapetLengthM = Math.round(parapetLengthM * 10) / 10;
  const isParapetEnclosed = parapetLengthM >= 0.8;

  return {
    boundaryPolygon: simplified,
    areaM2,
    perimeterM,
    parapetLengthM,
    isParapetEnclosed,
    widthM,
    lengthM,
    bbox: {
      min_x: minX,
      min_y: minY,
      max_x: maxX,
      max_y: maxY,
      width: maxX - minX,
      height: maxY - minY,
    },
  };
}

function raycastRoomEnclosure(
  tx: number,
  ty: number,
  rawData: any,
  scaleToM: number,
  box?: WorldBBox | null,
  precomputedFence?: TitleBlockFence
): { wM: number; hM: number; bbox: WorldBBox } | null {
  const fence = precomputedFence ?? detectTitleBlockZones(rawData, box);
  const maxSearchWorld = 16.0 / scaleToM;
  const minSearchWorld = 0.35 / scaleToM;
  const doorGapTolWorld = 0.55 / scaleToM;

  let xLeft: number | null = null;
  let xRight: number | null = null;
  let yBottom: number | null = null;
  let yTop: number | null = null;

  const testSeg = (x1: number, y1: number, x2: number, y2: number, layer?: string) => {
    if (layer && ANNOTATION_LAYER_RE.test(layer)) return;
    if (isSegmentExcludedByFence(x1, y1, x2, y2, fence, scaleToM)) return;
    const dx = Math.abs(x2 - x1);
    const dy = Math.abs(y2 - y1);
    const lenM = Math.hypot(dx, dy) * scaleToM;
    if (lenM < 0.45) return;

    if (dx <= dy * 0.08) {
      const vx = (x1 + x2) * 0.5;
      const minY = Math.min(y1, y2) - doorGapTolWorld;
      const maxY = Math.max(y1, y2) + doorGapTolWorld;
      if (ty >= minY && ty <= maxY) {
        const dist = vx - tx;
        if (dist < -minSearchWorld && dist > -maxSearchWorld) {
          if (xLeft === null || vx > xLeft) xLeft = vx;
        } else if (dist > minSearchWorld && dist < maxSearchWorld) {
          if (xRight === null || vx < xRight) xRight = vx;
        }
      }
    } else if (dy <= dx * 0.08) {
      const hy = (y1 + y2) * 0.5;
      const minX = Math.min(x1, x2) - doorGapTolWorld;
      const maxX = Math.max(x1, x2) + doorGapTolWorld;
      if (tx >= minX && tx <= maxX) {
        const dist = hy - ty;
        if (dist < -minSearchWorld && dist > -maxSearchWorld) {
          if (yBottom === null || hy > yBottom) yBottom = hy;
        } else if (dist > minSearchWorld && dist < maxSearchWorld) {
          if (yTop === null || hy < yTop) yTop = hy;
        }
      }
    }
  };

  for (const ln of rawData?.lines || []) {
    if (!inBox(ln.start[0], ln.start[1], box) && !inBox(ln.end[0], ln.end[1], box)) continue;
    testSeg(ln.start[0], ln.start[1], ln.end[0], ln.end[1], ln.layer);
  }
  for (const pl of rawData?.polylines || []) {
    const pts = pl.points;
    if (!pts || pts.length < 2) continue;
    if (!pts.some((p: number[]) => inBox(p[0], p[1], box))) continue;
    for (let i = 0; i < pts.length - 1; i++) {
      testSeg(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], pl.layer);
    }
    if (pl.closed && pts.length >= 3) {
      testSeg(pts[pts.length - 1][0], pts[pts.length - 1][1], pts[0][0], pts[0][1], pl.layer);
    }
  }

  if (xLeft !== null && xRight !== null && yBottom !== null && yTop !== null) {
    const wM = Math.round((xRight - xLeft) * scaleToM * 100) / 100;
    const hM = Math.round((yTop - yBottom) * scaleToM * 100) / 100;
    if (wM >= 0.85 && hM >= 0.85 && wM <= 24 && hM <= 24 && wM * hM >= 1.5 && wM * hM <= 320) {
      return {
        wM,
        hM,
        bbox: {
          min_x: xLeft,
          min_y: yBottom,
          max_x: xRight,
          max_y: yTop,
          width: xRight - xLeft,
          height: yTop - yBottom,
        },
      };
    }
  }
  return null;
}

// ============================================================================
// 1. ARCHITECTURAL LAYER & GEOMETRY INFERENCE
// ============================================================================
export interface DetectedWallSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  lengthM: number;
  thicknessMm: number;
  kind: 'ext_wall' | 'int_wall' | 'parapet' | 'railing';
  layer: string;
  isExteriorEnvelope?: boolean;
}

export interface ArchInferenceResult {
  rooms: RoomDefinition[];
  openings: OpeningDefinition[];
  paramPatch: Partial<ArchitecturalParameters>;
  summaryNote: string;
  viewType: SheetViewType;
  viewReason: string;
  sectionDatums: SectionDatum[];
  inferredFloorHeightM?: number;
  inferredPlinthHeightM?: number;
  inferredBeamDepthM?: number;
  excludedTitleZones: WorldBBox[];
  excludedVoids?: ExcludedVoidPolygon[];
  wallSegments: DetectedWallSegment[];
  columnFootprints: WorldBBox[];
  columns?: DetectedColumnGeometry[];
  sunkSlabs?: DetectedSunkSlab[];
  projections?: DetectedProjectionRibbon[];
  staircases?: DetectedStaircaseCore[];
}

const COLUMN_LAYER_RE = /(?:^|[^A-Z])(S-COL|RCC-COL|COL|COLUMN|PILLAR)(?:$|[^A-Z])/i;

/**
 * Extracts closed rectangular and L-shaped RCC column footprints from polylines and solid hatches.
 */
export function extractRccColumns(
  rawData: any,
  scaleToM: number,
  box: WorldBBox | null | undefined,
  fence: TitleBlockFence,
  floorHeightM = 3.0
): DetectedColumnGeometry[] {
  const candidates: { pts: [number, number][]; layer: string }[] = [];
  const collect = (rawPts: number[][], layer?: string) => {
    if (!rawPts || rawPts.length < 3) return;
    if (!COLUMN_LAYER_RE.test(String(layer || ''))) return;
    if (!rawPts.some((p) => inBox(p[0], p[1], box))) return;
    if (isPolyExcludedByFence(rawPts, fence, scaleToM)) return;
    const areaM2 = polyAreaWorld(rawPts) * scaleToM * scaleToM;
    if (areaM2 < 0.03 || areaM2 > 4.0) return;
    candidates.push({
      pts: rawPts.map((p) => [p[0], p[1]] as [number, number]),
      layer: String(layer || 'S-COL'),
    });
  };
  for (const pl of rawData?.polylines || []) collect(pl.points, pl.layer);
  for (const h of rawData?.hatches || []) collect(h.points, h.layer);

  // Deduplicate hatch + polyline overlaps for the same column by centroid proximity
  const dedupM = 0.12;
  const seenCentroids: [number, number][] = [];
  const out: DetectedColumnGeometry[] = [];

  for (const cand of candidates) {
    const bbox = bboxOfPoints(cand.pts);
    const cx = (bbox.min_x + bbox.max_x) * 0.5;
    const cy = (bbox.min_y + bbox.max_y) * 0.5;
    if (
      seenCentroids.some(
        ([sx, sy]) => Math.hypot((sx - cx) * scaleToM, (sy - cy) * scaleToM) < dedupM
      )
    ) {
      continue;
    }
    seenCentroids.push([cx, cy]);

    const bwM = Math.abs(bbox.max_x - bbox.min_x) * scaleToM;
    const bhM = Math.abs(bbox.max_y - bbox.min_y) * scaleToM;
    const areaM2 = Math.round(polyAreaWorld(cand.pts) * scaleToM * scaleToM * 1000) / 1000;
    const perimeterM = Math.round(polyLengthWorld(cand.pts, true) * scaleToM * 100) / 100;
    const rectFill = areaM2 / Math.max(bwM * bhM, 1e-6);
    const isLShaped = cand.pts.length >= 6 && rectFill < 0.85;

    out.push({
      id: `col_${out.length + 1}`,
      pts: cand.pts,
      bbox,
      widthMm: Math.round(Math.min(bwM, bhM) * 1000),
      depthMm: Math.round(Math.max(bwM, bhM) * 1000),
      isLShaped,
      areaM2,
      perimeterM,
      volumeM3: Math.round(areaM2 * floorHeightM * 1000) / 1000,
      shutteringM2: Math.round(perimeterM * floorHeightM * 100) / 100,
      layer: cand.layer,
    });
  }
  return out;
}

/**
 * Extracts sunken wet-area and balcony slab boxes and binds sunken depths from General Notes.
 */
export function extractSunkenSlabs(
  rawData: any,
  scaleToM: number,
  box: WorldBBox | null | undefined,
  fence: TitleBlockFence,
  roleByLayer: Map<string, string>,
  allSheetTexts: any[]
): DetectedSunkSlab[] {
  let toiletDepthMm = 150;
  let washDepthMm = 150;
  let balconyDepthMm = 75;

  for (const t of allSheetTexts || []) {
    const s = stripDxfMtext(String(t?.text || ''));
    if (!s) continue;
    const mT = s.match(/(\d{2,3})\s*MM\s*SUNK\s*(?:IN\s*)?(?:TOILET|BATH|WC)/i);
    if (mT) toiletDepthMm = Number(mT[1]) || 150;
    const mW = s.match(/(\d{2,3})\s*MM\s*SUNK\s*(?:IN\s*)?(?:WASH|UTILITY)/i);
    if (mW) washDepthMm = Number(mW[1]) || 150;
    const mB = s.match(/(\d{2,3})\s*MM\s*SUNK\s*(?:IN\s*)?(?:BALCONY|TERRACE)/i);
    if (mB) balconyDepthMm = Number(mB[1]) || 75;
  }

  const candidates: { pts: [number, number][]; layer: string; areaM2: number; bbox: WorldBBox }[] = [];
  const collect = (rawPts: number[][], layer?: string) => {
    if (!rawPts || rawPts.length < 3) return;
    const lay = String(layer || '');
    const role = roleByLayer.get(lay);
    if (role !== 'sunk_slab' && !/(SUNK|SUNKEN|DEPRESS)/i.test(lay)) return;
    if (!rawPts.some((p) => inBox(p[0], p[1], box))) return;
    if (isPolyExcludedByFence(rawPts, fence, scaleToM)) return;
    const areaM2 = polyAreaWorld(rawPts) * scaleToM * scaleToM;
    // Skip tiny legend swatches (< 0.60 m²) and sheet-wide frames (> 50 m²)
    if (areaM2 < 0.6 || areaM2 > 50) return;
    const pts = rawPts.map((p) => [p[0], p[1]] as [number, number]);
    candidates.push({ pts, layer: lay || 'SUNK', areaM2, bbox: bboxOfPoints(pts) });
  };

  for (const pl of rawData?.polylines || []) collect(pl.points, pl.layer);
  for (const h of rawData?.hatches || []) collect(h.points, h.layer);

  const seenCentroids: [number, number][] = [];
  const out: DetectedSunkSlab[] = [];
  for (const cand of candidates) {
    const cx = (cand.bbox.min_x + cand.bbox.max_x) * 0.5;
    const cy = (cand.bbox.min_y + cand.bbox.max_y) * 0.5;
    if (
      seenCentroids.some(
        ([sx, sy]) => Math.hypot((sx - cx) * scaleToM, (sy - cy) * scaleToM) < 0.25
      )
    ) {
      continue;
    }
    seenCentroids.push([cx, cy]);

    const upper = cand.layer.toUpperCase();
    let kind: DetectedSunkSlab['kind'] = 'toilet';
    let depthMm = toiletDepthMm;
    if (/(BALCONY|TERRACE)/.test(upper)) {
      kind = 'balcony';
      depthMm = balconyDepthMm;
    } else if (/(WASH|UTILITY)/.test(upper)) {
      kind = 'wash';
      depthMm = washDepthMm;
    }

    const areaM2 = Math.round(cand.areaM2 * 100) / 100;
    out.push({
      id: `sunk_${out.length + 1}`,
      kind,
      pts: cand.pts,
      bbox: cand.bbox,
      areaM2,
      depthMm,
      cobaVolumeM3: Math.round(areaM2 * (depthMm / 1000) * 1000) / 1000,
      layer: cand.layer,
    });
  }
  return out;
}

/**
 * Extracts exterior chajja / sunshade projection ribbons (excluding cutout diagonal X-crosses)
 * and binds each ribbon to its nearest projection width note (e.g. 0.300 m or 0.600 m).
 */
export function extractChajjaProjections(
  rawData: any,
  scaleToM: number,
  box: WorldBBox | null | undefined,
  fence: TitleBlockFence,
  texts: any[]
): DetectedProjectionRibbon[] {
  const widthNotes: { x: number; y: number; widthM: number }[] = [];
  for (const t of texts || []) {
    const s = stripDxfMtext(String(t?.text || ''));
    if (!s || !/proj/i.test(s)) continue;
    const m = s.match(/(\d+(?:\.\d+)?)\s*(mm|cm|m|mt|mtr|m\.|mt\.)/i);
    if (!m) continue;
    let val = parseFloat(m[1]);
    const unit = m[2].toLowerCase();
    if (unit === 'mm') val /= 1000;
    else if (unit === 'cm') val /= 100;
    if (val >= 0.1 && val <= 2.5) {
      widthNotes.push({ x: t.x, y: t.y, widthM: Math.round(val * 100) / 100 });
    }
  }

  const out: DetectedProjectionRibbon[] = [];
  const considerSeg = (x1: number, y1: number, x2: number, y2: number, layer: string) => {
    const upper = layer.toUpperCase();
    if (/TEXT|DIM|ANNO/.test(upper)) return;
    if (!/(PROJECTION|PROJECTINO|CHAJJA|OVERHANG|SUNSHADE)/.test(upper)) return;
    if (!inBox(x1, y1, box) && !inBox(x2, y2, box)) return;
    const mx = (x1 + x2) * 0.5;
    const my = (y1 + y2) * 0.5;
    if (isPointInExcludedZones(mx, my, fence)) return;

    const dx = Math.abs(x2 - x1);
    const dy = Math.abs(y2 - y1);
    const len = Math.hypot(dx, dy);
    const lenM = len * scaleToM;
    if (lenM < 0.3) return;
    // Exclude diagonal X-cross cutout markers drawn on PROJECTION layer
    if (dx > 0.25 * len && dy > 0.25 * len) return;

    let widthM = 0.3;
    let bestDist = 4.5;
    for (const wn of widthNotes) {
      const dist = Math.hypot((wn.x - mx) * scaleToM, (wn.y - my) * scaleToM);
      if (dist < bestDist) {
        bestDist = dist;
        widthM = wn.widthM;
      }
    }

    const roundedLen = Math.round(lenM * 100) / 100;
    out.push({
      id: `proj_${out.length + 1}`,
      x1,
      y1,
      x2,
      y2,
      lengthM: roundedLen,
      widthM,
      areaM2: Math.round(roundedLen * widthM * 100) / 100,
      layer,
    });
  };

  for (const l of rawData?.lines || []) {
    if (!l.start || !l.end) continue;
    considerSeg(l.start[0], l.start[1], l.end[0], l.end[1], String(l.layer || ''));
  }
  for (const pl of rawData?.polylines || []) {
    const pts = pl.points;
    if (!pts || pts.length < 2) continue;
    const lay = String(pl.layer || '');
    const count = pl.closed ? pts.length : pts.length - 1;
    for (let i = 0; i < count; i++) {
      considerSeg(pts[i][0], pts[i][1], pts[(i + 1) % pts.length][0], pts[(i + 1) % pts.length][1], lay);
    }
  }

  return out;
}

/**
 * Detects dog-legged / straight staircase cores from parallel tread arrays and STAIRCASE rooms.
 */
export function extractStaircaseCores(
  rawData: any,
  scaleToM: number,
  box: WorldBBox | null | undefined,
  fence: TitleBlockFence,
  rooms: RoomDefinition[],
  floorHeightM = 3.0
): DetectedStaircaseCore[] {
  interface TreadSeg {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    cx: number;
    cy: number;
    ux: number;
    uy: number;
    lenM: number;
  }
  const cands: TreadSeg[] = [];
  for (const l of rawData?.lines || []) {
    if (!l.start || !l.end) continue;
    const lay = String(l.layer || '').toUpperCase();
    if (/TEXT|TEAX|DIM|ANNO|TITEL|TITLE/.test(lay)) continue;
    if (!/STAIR/.test(lay)) continue;
    if (!inBox(l.start[0], l.start[1], box) && !inBox(l.end[0], l.end[1], box)) continue;
    const cx = (l.start[0] + l.end[0]) * 0.5;
    const cy = (l.start[1] + l.end[1]) * 0.5;
    if (isPointInExcludedZones(cx, cy, fence)) continue;
    const dx = l.end[0] - l.start[0];
    const dy = l.end[1] - l.start[1];
    const len = Math.hypot(dx, dy);
    const lenM = len * scaleToM;
    if (lenM < 0.7 || lenM > 2.4) continue;
    cands.push({
      x1: l.start[0],
      y1: l.start[1],
      x2: l.end[0],
      y2: l.end[1],
      cx,
      cy,
      ux: dx / len,
      uy: dy / len,
      lenM,
    });
  }

  // Cluster parallel treads (step 0.16..0.40 m, angle <= 5 deg) into flights
  const visited = new Uint8Array(cands.length);
  interface Flight {
    segs: TreadSeg[];
    bbox: WorldBBox;
    flightWidthM: number;
    runM: number;
  }
  const flights: Flight[] = [];

  for (let i = 0; i < cands.length; i++) {
    if (visited[i]) continue;
    const queue = [i];
    visited[i] = 1;
    const group: TreadSeg[] = [];
    while (queue.length > 0) {
      const curIdx = queue.pop()!;
      const a = cands[curIdx];
      group.push(a);
      for (let j = 0; j < cands.length; j++) {
        if (visited[j]) continue;
        const b = cands[j];
        if (Math.abs(a.ux * b.ux + a.uy * b.uy) < 0.996) continue;
        const vx = b.cx - a.cx;
        const vy = b.cy - a.cy;
        const perpM = Math.abs(vx * -a.uy + vy * a.ux) * scaleToM;
        const alongM = Math.abs(vx * a.ux + vy * a.uy) * scaleToM;
        if (perpM >= 0.15 && perpM <= 0.45 && alongM <= 0.55) {
          visited[j] = 1;
          queue.push(j);
        }
      }
    }
    if (group.length >= 4) {
      const pts = group.flatMap((g) => [[g.x1, g.y1], [g.x2, g.y2]]);
      const bbox = bboxOfPoints(pts);
      const sortedLens = group.map((g) => g.lenM).sort((x, y) => x - y);
      const flightWidthM = sortedLens[Math.floor(sortedLens.length / 2)];
      const nx = -group[0].uy;
      const ny = group[0].ux;
      const projs = group.map((g) => (g.cx * nx + g.cy * ny) * scaleToM);
      const runM = Math.max(...projs) - Math.min(...projs);
      flights.push({ segs: group, bbox, flightWidthM, runM });
    }
  }

  // Group nearby flights into staircase cores (gap <= 2.6 m)
  const coreVisited = new Uint8Array(flights.length);
  const cores: DetectedStaircaseCore[] = [];
  const stairRooms = rooms.filter((r) => /\bstair/i.test(r.name) && r.bbox);

  for (let i = 0; i < flights.length; i++) {
    if (coreVisited[i]) continue;
    const queue = [i];
    coreVisited[i] = 1;
    const coreFlights: Flight[] = [];
    while (queue.length > 0) {
      const curIdx = queue.pop()!;
      const fa = flights[curIdx];
      coreFlights.push(fa);
      const cax = (fa.bbox.min_x + fa.bbox.max_x) * 0.5;
      const cay = (fa.bbox.min_y + fa.bbox.max_y) * 0.5;
      for (let j = 0; j < flights.length; j++) {
        if (coreVisited[j]) continue;
        const fb = flights[j];
        const cbx = (fb.bbox.min_x + fb.bbox.max_x) * 0.5;
        const cby = (fb.bbox.min_y + fb.bbox.max_y) * 0.5;
        if (Math.hypot((cbx - cax) * scaleToM, (cby - cay) * scaleToM) <= 3.6) {
          coreVisited[j] = 1;
          queue.push(j);
        }
      }
    }

    const allSegs = coreFlights.flatMap((fl) => fl.segs);
    const bbox = bboxOfPoints(allSegs.flatMap((s) => [[s.x1, s.y1], [s.x2, s.y2]]));
    const ccx = (bbox.min_x + bbox.max_x) * 0.5;
    const ccy = (bbox.min_y + bbox.max_y) * 0.5;
    const matchingRoom = stairRooms.find(
      (r) =>
        r.bbox &&
        ccx >= r.bbox.min_x - 1.5 / Math.max(scaleToM, 1e-5) &&
        ccx <= r.bbox.max_x + 1.5 / Math.max(scaleToM, 1e-5) &&
        ccy >= r.bbox.min_y - 1.5 / Math.max(scaleToM, 1e-5) &&
        ccy <= r.bbox.max_y + 1.5 / Math.max(scaleToM, 1e-5)
    );
    const bboxAreaM2 =
      Math.round(
        Math.abs(bbox.max_x - bbox.min_x) *
        scaleToM *
        Math.abs(bbox.max_y - bbox.min_y) *
        scaleToM *
        100
      ) / 100;
    const flightWidthM =
      Math.round(
        (coreFlights.reduce((a, fl) => a + fl.flightWidthM, 0) / coreFlights.length) * 100
      ) / 100;
    const treadCount = allSegs.length;
    const riserCount = Math.max(treadCount + coreFlights.length, Math.round(floorHeightM / 0.15));
    const railingLengthM =
      Math.round(
        (coreFlights.reduce((a, fl) => a + Math.max(fl.runM, 2.2), 0) + flightWidthM * 0.8) * 10
      ) / 10;

    cores.push({
      id: `stair_${cores.length + 1}`,
      bbox,
      areaM2: matchingRoom ? matchingRoom.areaM2 : bboxAreaM2,
      treadCount,
      riserCount,
      flightWidthM,
      railingLengthM,
      treadLines: allSegs.map((s) => ({ x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 })),
    });
  }

  return cores;
}

function pointInAnyBox(x: number, y: number, boxes: WorldBBox[], pad = 0): boolean {
  for (const b of boxes) {
    if (x >= b.min_x - pad && x <= b.max_x + pad && y >= b.min_y - pad && y <= b.max_y + pad) {
      return true;
    }
  }
  return false;
}

function snapNominalWallThicknessM(avgMm: number): number {
  if (avgMm <= 105) return 0.1;
  if (avgMm <= 130) return 0.115;
  if (avgMm <= 165) return 0.15;
  if (avgMm <= 215) return 0.2;
  return 0.23;
}

function pairParallelWallRibbons(
  rawData: any,
  scaleToM: number,
  box: WorldBBox | null | undefined,
  roleByLayer: Map<string, string>,
  fence: TitleBlockFence,
  colBoxes: WorldBBox[]
): {
  extWallLengthM: number;
  intWallLengthM: number;
  parapetWallLengthM: number;
  railingLengthM: number;
  measuredExtThicknessM?: number;
  measuredIntThicknessM?: number;
  wallSegments: DetectedWallSegment[];
  hadWallEntities: boolean;
} {
  interface RawSeg {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    layer: string;
    role: string;
    degBucket: number;
  }

  const wallSegs: RawSeg[] = [];
  const barrierSegs: RawSeg[] = [];
  let hadWallEntities = false;

  const pushSeg = (x1: number, y1: number, x2: number, y2: number, layer = '0') => {
    if (!inBox(x1, y1, box) && !inBox(x2, y2, box)) return;
    if (isSegmentExcludedByFence(x1, y1, x2, y2, fence, scaleToM)) return;
    const role = roleByLayer.get(layer) || inferLayerRole(layer, 'architectural');
    const isWall = role === 'wall' || role === 'ext_wall' || role === 'int_wall';
    const isBarrier = role === 'parapet' || role === 'railing';
    if (!isWall && !isBarrier) return;
    if (isWall) hadWallEntities = true;

    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenM = Math.hypot(dx, dy) * scaleToM;
    if (lenM <= 0.26) return; // Skip 110–230 mm end-caps

    const deg = ((Math.atan2(dy, dx) * 180) / Math.PI + 180) % 180;
    const degBucket = Math.round(deg) % 180;
    const item: RawSeg = { x1, y1, x2, y2, layer, role, degBucket };
    if (isWall) wallSegs.push(item);
    else barrierSegs.push(item);
  };

  for (const ln of rawData?.lines || []) {
    pushSeg(ln.start[0], ln.start[1], ln.end[0], ln.end[1], ln.layer || '0');
  }
  for (const pl of rawData?.polylines || []) {
    const pts = pl.points;
    if (!pts || pts.length < 2) continue;
    for (let i = 0; i < pts.length - 1; i++) {
      pushSeg(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], pl.layer || '0');
    }
    if (pl.closed && pts.length >= 3) {
      pushSeg(pts[pts.length - 1][0], pts[pts.length - 1][1], pts[0][0], pts[0][1], pl.layer || '0');
    }
  }

  interface SubRibbon {
    ta: number;
    tb: number;
    nMid: number;
    thicknessMm: number;
    kind: DetectedWallSegment['kind'];
    layer: string;
    ux: number;
    uy: number;
    nx: number;
    ny: number;
  }

  const emittedSubs: SubRibbon[] = [];
  const minRibbonWorld = 0.07 / Math.max(scaleToM, 1e-5);
  const maxRibbonWorld = 0.36 / Math.max(scaleToM, 1e-5);
  const dedupWallWorld = 0.005 / Math.max(scaleToM, 1e-5);
  const dedupBarrierWorld = 0.003 / Math.max(scaleToM, 1e-5);
  const colNearPadWorld = 0.25 / Math.max(scaleToM, 1e-5);
  const barrierClusterWorld = 0.25 / Math.max(scaleToM, 1e-5);

  const sweepBucket = (segs: RawSeg[], mode: 'wall' | 'barrier') => {
    const byAngle = new Map<number, RawSeg[]>();
    for (const s of segs) {
      const arr = byAngle.get(s.degBucket);
      if (arr) arr.push(s);
      else byAngle.set(s.degBucket, [s]);
    }

    byAngle.forEach((group, deg) => {
      const rad = (deg * Math.PI) / 180;
      const ux = Math.cos(rad);
      const uy = Math.sin(rad);
      const nx = -uy;
      const ny = ux;

      const proj = group.map((s) => {
        const t1 = s.x1 * ux + s.y1 * uy;
        const t2 = s.x2 * ux + s.y2 * uy;
        const n = 0.5 * ((s.x1 + s.x2) * nx + (s.y1 + s.y2) * ny);
        return {
          tMin: Math.min(t1, t2),
          tMax: Math.max(t1, t2),
          n,
          layer: s.layer,
          role: s.role,
        };
      });

      const breakVals = proj.flatMap((p) => [p.tMin, p.tMax]);
      const colSpanTol = 0.4 / Math.max(scaleToM, 1e-5);
      for (const cb of colBoxes) {
        const ts = [
          cb.min_x * ux + cb.min_y * uy,
          cb.max_x * ux + cb.min_y * uy,
          cb.min_x * ux + cb.max_y * uy,
          cb.max_x * ux + cb.max_y * uy,
        ];
        const ns = [
          cb.min_x * nx + cb.min_y * ny,
          cb.max_x * nx + cb.min_y * ny,
          cb.min_x * nx + cb.max_y * ny,
          cb.max_x * nx + cb.max_y * ny,
        ];
        const ctMin = Math.min(...ts);
        const ctMax = Math.max(...ts);
        const cnMin = Math.min(...ns) - colSpanTol;
        const cnMax = Math.max(...ns) + colSpanTol;
        if (proj.some((p) => p.tMin < ctMax && p.tMax > ctMin && p.n >= cnMin && p.n <= cnMax)) {
          breakVals.push(ctMin, ctMax);
        }
      }
      const breaks = Array.from(new Set(breakVals)).sort((a, b) => a - b);
      for (let k = 0; k < breaks.length - 1; k++) {
        const ta = breaks[k];
        const tb = breaks[k + 1];
        const spanM = (tb - ta) * scaleToM;
        if (spanM < 0.02) continue;
        const tMid = 0.5 * (ta + tb);
        const active = proj
          .filter((p) => p.tMin <= tMid && p.tMax >= tMid)
          .sort((a, b) => a.n - b.n);
        if (active.length === 0) continue;

        const dedupTol = mode === 'wall' ? dedupWallWorld : dedupBarrierWorld;
        const dedup: typeof active = [];
        for (const item of active) {
          if (dedup.length === 0 || Math.abs(item.n - dedup[dedup.length - 1].n) > dedupTol) {
            dedup.push(item);
          }
        }

        if (mode === 'wall') {
          let i = 0;
          while (i < dedup.length) {
            const next = i + 1 < dedup.length ? dedup[i + 1] : null;
            const sep = next ? next.n - dedup[i].n : Infinity;
            if (next && sep >= minRibbonWorld && sep <= maxRibbonWorld) {
              const nMid = 0.5 * (dedup[i].n + next.n);
              const wx = tMid * ux + nMid * nx;
              const wy = tMid * uy + nMid * ny;
              if (!pointInAnyBox(wx, wy, colBoxes)) {
                const thkMm = Math.round(sep * scaleToM * 1000);
                const r1 = dedup[i].role;
                const r2 = next.role;
                let kind: 'ext_wall' | 'int_wall' = thkMm <= 165 ? 'int_wall' : 'ext_wall';
                if (r1 === 'ext_wall' && r2 === 'ext_wall') kind = 'ext_wall';
                else if (r1 === 'int_wall' && r2 === 'int_wall') kind = 'int_wall';
                emittedSubs.push({
                  ta,
                  tb,
                  nMid,
                  thicknessMm: thkMm,
                  kind,
                  layer: dedup[i].layer,
                  ux,
                  uy,
                  nx,
                  ny,
                });
              }
              i += 2;
            } else {
              const nMid = dedup[i].n;
              const wx = tMid * ux + nMid * nx;
              const wy = tMid * uy + nMid * ny;
              if (!pointInAnyBox(wx, wy, colBoxes, colNearPadWorld)) {
                const kind: 'ext_wall' | 'int_wall' =
                  dedup[i].role === 'ext_wall' ? 'ext_wall' : 'int_wall';
                emittedSubs.push({
                  ta,
                  tb,
                  nMid,
                  thicknessMm: kind === 'ext_wall' ? 230 : 115,
                  kind,
                  layer: dedup[i].layer,
                  ux,
                  uy,
                  nx,
                  ny,
                });
              }
              i += 1;
            }
          }
        } else {
          let i = 0;
          while (i < dedup.length) {
            let j = i;
            while (j + 1 < dedup.length && dedup[j + 1].n - dedup[i].n <= barrierClusterWorld) {
              j++;
            }
            const cluster = dedup.slice(i, j + 1);
            const nMid = 0.5 * (dedup[i].n + dedup[j].n);
            const wx = tMid * ux + nMid * nx;
            const wy = tMid * uy + nMid * ny;
            if (!pointInAnyBox(wx, wy, colBoxes)) {
              const hasRailingRole = cluster.some((c) => c.role === 'railing');
              const kind: 'parapet' | 'railing' =
                hasRailingRole || cluster.length >= 3 ? 'railing' : 'parapet';
              const spanThickMm =
                cluster.length >= 2
                  ? Math.max(75, Math.round((dedup[j].n - dedup[i].n) * scaleToM * 1000))
                  : 115;
              emittedSubs.push({
                ta,
                tb,
                nMid,
                thicknessMm: kind === 'railing' ? 25 : spanThickMm,
                kind,
                layer: dedup[i].layer,
                ux,
                uy,
                nx,
                ny,
              });
            }
            i = j + 1;
          }
        }
      }
    });
  };

  sweepBucket(wallSegs, 'wall');
  sweepBucket(barrierSegs, 'barrier');

  // Merge adjacent collinear sub-ribbons into clean centerline segments
  const mergeKey = (s: SubRibbon) =>
    `${s.kind}|${s.layer}|${Math.round(s.ux * 1000)},${Math.round(s.uy * 1000)}|${Math.round(s.nMid * scaleToM * 200)}|${s.thicknessMm}`;
  const grouped = new Map<string, SubRibbon[]>();
  for (const sub of emittedSubs) {
    const k = mergeKey(sub);
    const arr = grouped.get(k);
    if (arr) arr.push(sub);
    else grouped.set(k, [sub]);
  }

  const wallSegments: DetectedWallSegment[] = [];
  const gapTolWorld = 0.02 / Math.max(scaleToM, 1e-5);
  grouped.forEach((arr) => {
    arr.sort((a, b) => a.ta - b.ta);
    let cur = { ...arr[0] };
    const flush = () => {
      const lenM = Math.round((cur.tb - cur.ta) * scaleToM * 1000) / 1000;
      if (lenM <= 0.02) return;
      wallSegments.push({
        x1: Math.round((cur.ta * cur.ux + cur.nMid * cur.nx) * 10000) / 10000,
        y1: Math.round((cur.ta * cur.uy + cur.nMid * cur.ny) * 10000) / 10000,
        x2: Math.round((cur.tb * cur.ux + cur.nMid * cur.nx) * 10000) / 10000,
        y2: Math.round((cur.tb * cur.uy + cur.nMid * cur.ny) * 10000) / 10000,
        lengthM: lenM,
        thicknessMm: cur.thicknessMm,
        kind: cur.kind,
        layer: cur.layer,
      });
    };
    for (let i = 1; i < arr.length; i++) {
      if (arr[i].ta <= cur.tb + gapTolWorld) {
        cur.tb = Math.max(cur.tb, arr[i].tb);
      } else {
        flush();
        cur = { ...arr[i] };
      }
    }
    flush();
  });

  let extLen = 0;
  let extThkSum = 0;
  let intLen = 0;
  let intThkSum = 0;
  let parapetLen = 0;
  let railingLen = 0;

  for (const s of wallSegments) {
    if (s.kind === 'ext_wall') {
      extLen += s.lengthM;
      extThkSum += s.lengthM * s.thicknessMm;
    } else if (s.kind === 'int_wall') {
      intLen += s.lengthM;
      intThkSum += s.lengthM * s.thicknessMm;
    } else if (s.kind === 'parapet') {
      parapetLen += s.lengthM;
    } else if (s.kind === 'railing') {
      railingLen += s.lengthM;
    }
  }

  return {
    extWallLengthM: Math.round(extLen * 10) / 10,
    intWallLengthM: Math.round(intLen * 10) / 10,
    parapetWallLengthM: Math.round(parapetLen * 100) / 100,
    railingLengthM: Math.round(railingLen * 100) / 100,
    measuredExtThicknessM: extLen > 0 ? snapNominalWallThicknessM(extThkSum / extLen) : undefined,
    measuredIntThicknessM: intLen > 0 ? snapNominalWallThicknessM(intThkSum / intLen) : undefined,
    wallSegments,
    hadWallEntities,
  };
}

const ROOM_NAME_RE =
  /\b(living|dining|drawing|hall|lounge|foyer|lobby|verandah|sit\s*out|bedroom|master\s*bed|guest\s*bed|kids\s*bed|children\s*bed|bed\s*room|m\.?\s*bed|kitchen|utility|wash|store|pantry|pooja|puja|mandir|study|office|cabin|conference|reception|toilet|bath|w\.?c\.?|powder|dress|balcony|deck|terrace|corridor|passage|stair|lift|parking|porch|garage|servant|maid)\b/i;

const DATUM_ELEV_RE = /(?:^|[\s:(])([+-]\s*\d+\.\d{1,3})\s*(?:m|mt|mtr|m\.|mt\.)\b/i;
const DATUM_LVL_RE = /\bLVL\.?\s*([+-]?\s*\d+\.\d{1,3})\b/i;
const SLAB_BAND_LABEL_RE = /\b(SLAB\s*LVL|PLINTH\s*LVL|BEAM\s*BOTTOM|TERRACE\s*LVL|PARAPET\s*LVL|ROAD\s*LVL)\b/i;
const DETAIL_SHEET_RE =
  /\b(SCHEDULE|DETAIL|KHUNT|LINEOUT|CENTERLINE|FOOTING|FOUNDATION|REINFORCEMENT|COLUMN\s+.*PLAN)\b/i;

/**
 * Classifies a CAD sheet into floor_plan, vertical_section, facade_elevation, or detail_schedule
 * using both sheet metadata and purely geometric datum/slab-band evidence.
 */
export function classifySheetViewType(
  rawData: any,
  box?: WorldBBox | null,
  precomputedFence?: TitleBlockFence
): SheetViewClassification {
  const scaleToM = Number(rawData?.scale_to_m) || 1.0;
  const fence = precomputedFence ?? detectTitleBlockZones(rawData, box);
  const sheet = rawData?.active_sheet || (Array.isArray(rawData?.sheets) && rawData.sheets.length === 1 ? rawData.sheets[0] : null);
  const sheetTitle = `${sheet?.title || ''} ${sheet?.name || ''}`.trim();
  const sheetCategory = String(sheet?.category || '').toLowerCase();
  const explicitViewType = sheet?.view_type as SheetViewType | undefined;

  const textsInScope = (rawData?.texts || []).filter(
    (t: any) =>
      t?.text &&
      typeof t.x === 'number' &&
      typeof t.y === 'number' &&
      inBox(t.x, t.y, box) &&
      !isPointInExcludedZones(t.x, t.y, fence)
  );

  // Extract elevation datums (e.g. "+3.80 MT.", "+6.80 MT.") and associate closest level text on same Y band
  const rawDatums: { elev: number; y: number; text: string }[] = [];
  const labelTexts: { y: number; text: string }[] = [];
  let roomTextCount = 0;

  for (const t of textsInScope) {
    const cleaned = stripDxfMtext(String(t.text || ''));
    if (!cleaned) continue;
    const mElev = cleaned.match(DATUM_ELEV_RE) || cleaned.match(DATUM_LVL_RE);
    if (mElev) {
      const val = parseFloat(mElev[1].replace(/\s+/g, ''));
      if (Number.isFinite(val) && val >= -10 && val <= 120) {
        rawDatums.push({ elev: Math.round(val * 100) / 100, y: t.y, text: cleaned });
      }
    }
    if (SLAB_BAND_LABEL_RE.test(cleaned) || /\bFLOOR\b/i.test(cleaned)) {
      labelTexts.push({ y: t.y, text: cleaned });
    }
    if (
      cleaned.length >= 2 &&
      cleaned.length <= 48 &&
      ROOM_NAME_RE.test(cleaned) &&
      !/\b(schedule|note|detail|section|elevation|scale|drawing|slab|lvl|parapet)\b/i.test(cleaned)
    ) {
      roomTextCount++;
    }
  }

  const datumByElev = new Map<number, SectionDatum>();
  for (const d of rawDatums) {
    if (datumByElev.has(d.elev)) continue;
    const isNearZero = Math.abs(d.elev) <= 0.05;
    const nearbyLabel = labelTexts
      .filter((lt) => {
        if (/beam\s*bottom/i.test(lt.text)) return false;
        if (isNearZero && /\b(1ST|2ND|3RD|4TH|5TH|6TH|7TH|8TH|TERRACE|ROOF)\b/i.test(lt.text)) {
          return false;
        }
        const maxDy = isNearZero ? 0.35 : 0.65;
        return Math.abs(lt.y - d.y) * scaleToM <= maxDy;
      })
      .sort((a, b) => {
        if (isNearZero) {
          const aPref = /\b(PLINTH|GROUND|ROAD)\b/i.test(a.text) ? 0 : 1;
          const bPref = /\b(PLINTH|GROUND|ROAD)\b/i.test(b.text) ? 0 : 1;
          if (aPref !== bPref) return aPref - bPref;
        }
        return Math.abs(a.y - d.y) - Math.abs(b.y - d.y);
      })[0];
    datumByElev.set(d.elev, {
      label: nearbyLabel ? `${nearbyLabel.text} (${d.elev >= 0 ? '+' : ''}${d.elev.toFixed(2)} m)` : `${d.elev >= 0 ? '+' : ''}${d.elev.toFixed(2)} m`,
      elevationM: d.elev,
      y: d.y,
    });
  }
  const sectionDatums = Array.from(datumByElev.values()).sort((a, b) => a.elevationM - b.elevationM);
  const uniqueDatumYs = new Set(sectionDatums.map((d) => Math.round(d.y * scaleToM * 2) / 2));

  // Extract beam depth near BEAM BOTTOM LVL labels (e.g. 0.45 m on Section-BB)
  const beamBottomLabels = textsInScope.filter((t: any) =>
    /\bbeam\s*bottom\b/i.test(stripDxfMtext(String(t.text || '')))
  );
  const numericDims: { x: number; y: number; valM: number }[] = [];
  for (const t of textsInScope) {
    const s = stripDxfMtext(String(t.text || '')).trim();
    const m = s.match(/^(\d+(?:\.\d{1,3})?)\s*(?:m|mt|mtr|m\.|mt\.)?$/i);
    if (!m) continue;
    let valM = parseFloat(m[1]);
    if (valM >= 200 && valM <= 950) valM /= 1000;
    if (valM >= 0.25 && valM <= 0.9) {
      numericDims.push({ x: t.x, y: t.y, valM: Math.round(valM * 100) / 100 });
    }
  }
  const beamDepthSamples: number[] = [];
  for (const bl of beamBottomLabels) {
    let bestVal: number | undefined;
    let bestScore = Infinity;
    for (const nd of numericDims) {
      const dxM = Math.abs(nd.x - bl.x) * scaleToM;
      const dyM = Math.abs(nd.y - bl.y) * scaleToM;
      if (dyM <= 1.2 && dxM <= 6.0) {
        const sc = dyM * 2 + dxM * 0.2;
        if (sc < bestScore) {
          bestScore = sc;
          bestVal = nd.valM;
        }
      }
    }
    if (bestVal !== undefined) beamDepthSamples.push(bestVal);
  }
  beamDepthSamples.sort((a, b) => a - b);
  const inferredBeamDepthM =
    beamDepthSamples.length > 0
      ? beamDepthSamples[Math.floor(beamDepthSamples.length / 2)]
      : undefined;

  // Count horizontal SLAB cut bands
  let slabBands = 0;
  for (const pl of rawData?.polylines || []) {
    if (!pl?.points || pl.points.length < 4) continue;
    if (!pl.points.some((p: number[]) => inBox(p[0], p[1], box))) continue;
    if (isPolyExcludedByFence(pl.points, fence, scaleToM)) continue;
    if (/SLAB/i.test(String(pl.layer || ''))) {
      slabBands++;
      continue;
    }
    const b = bboxOfPoints(pl.points);
    const wM = (b.width || 0) * scaleToM;
    const hM = (b.height || 0) * scaleToM;
    if (wM >= 4.0 && hM > 0 && hM <= 0.6 && wM / Math.max(hM, 1e-4) >= 8) {
      slabBands++;
    }
  }

  // Derive plinth & typical storey height from sorted positive datums
  const positiveDatums = sectionDatums.filter((d) => d.elevationM >= 2.0);
  const inferredPlinthHeightM =
    positiveDatums.find((d) => d.elevationM >= 2.4 && d.elevationM <= 6.0)?.elevationM;
  const storeyDeltas: number[] = [];
  for (let i = 1; i < positiveDatums.length; i++) {
    const diff = Math.round((positiveDatums[i].elevationM - positiveDatums[i - 1].elevationM) * 100) / 100;
    if (diff >= 2.4 && diff <= 4.5) storeyDeltas.push(diff);
  }
  storeyDeltas.sort((a, b) => a - b);
  const inferredFloorHeightM =
    storeyDeltas.length > 0 ? storeyDeltas[Math.floor(storeyDeltas.length / 2)] : undefined;

  let viewType: SheetViewType = 'floor_plan';
  let reason = 'Architectural floor plan view';

  // Guard against false detail_schedule wipeout on floor plans with structural/schedule subtitle notes
  let wallLenInScopeM = 0;
  for (const ln of rawData?.lines || []) {
    if (!ln?.start || !ln?.end) continue;
    if (!inBox(ln.start[0], ln.start[1], box) && !inBox(ln.end[0], ln.end[1], box)) continue;
    if (isSegmentExcludedByFence(ln.start[0], ln.start[1], ln.end[0], ln.end[1], fence, scaleToM)) {
      continue;
    }
    const r = inferLayerRole(String(ln.layer || '0'), 'architectural');
    if (r === 'wall' || r === 'ext_wall' || r === 'int_wall') {
      wallLenInScopeM += Math.hypot(ln.end[0] - ln.start[0], ln.end[1] - ln.start[1]) * scaleToM;
    }
  }
  const hasRealFloorPlanEvidence = roomTextCount >= 3 || wallLenInScopeM >= 15;

  if (
    explicitViewType === 'vertical_section' ||
    sheetCategory === 'section' ||
    (/\bSECTION\b/i.test(sheetTitle) && !/\bFLOOR\s*PLAN\b/i.test(sheetTitle))
  ) {
    viewType = 'vertical_section';
    reason = `Section view (${sectionDatums.length} elevation datums, ${slabBands} slab cut bands)`;
  } else if (
    explicitViewType === 'facade_elevation' ||
    sheetCategory === 'elevation' ||
    /\bELEVATION\b/i.test(sheetTitle)
  ) {
    viewType = 'facade_elevation';
    reason = `Facade elevation view (${sectionDatums.length} elevation datums)`;
  } else if (uniqueDatumYs.size >= 3 && slabBands >= 3 && roomTextCount < 3) {
    viewType = 'vertical_section';
    reason = `Geometric section view (${uniqueDatumYs.size} stacked datums + ${slabBands} slab bands)`;
  } else if (uniqueDatumYs.size >= 4 && slabBands < 3 && roomTextCount < 3) {
    viewType = 'facade_elevation';
    reason = `Geometric elevation view (${uniqueDatumYs.size} stacked datums)`;
  } else if (
    explicitViewType === 'detail_schedule' ||
    ((sheetCategory === 'structural_plan' || DETAIL_SHEET_RE.test(sheetTitle)) &&
      !hasRealFloorPlanEvidence)
  ) {
    viewType = 'detail_schedule';
    reason = `Detail or structural layout sheet (${sheetTitle || 'schedule'})`;
  }

  return {
    viewType,
    reason,
    sectionDatums,
    inferredFloorHeightM,
    inferredPlinthHeightM,
    inferredBeamDepthM: viewType === 'vertical_section' ? inferredBeamDepthM : undefined,
  };
}

/**
 * Extracts a structured vertical BuildingStackProfile from a section CAD sheet.
 */
export function extractBuildingStackFromSection(
  sectionRaw: any,
  sheetName = 'Section',
  sheetId?: string
): BuildingStackProfile | null {
  if (!sectionRaw) return null;
  const view = classifySheetViewType(sectionRaw);
  if (view.viewType !== 'vertical_section' || view.sectionDatums.length < 2) {
    return null;
  }

  const beamDepthM = view.inferredBeamDepthM ?? 0.45;
  const plinthHeightM = view.inferredPlinthHeightM ?? 3.8;
  const typicalStoreyHeightM = view.inferredFloorHeightM ?? 3.0;
  const positiveDatums = view.sectionDatums.filter((d) => d.elevationM >= 2.0);
  const levels: BuildingFloorLevel[] = [];

  for (let i = 0; i < positiveDatums.length; i++) {
    const d = positiveDatums[i];
    const prevElev = i === 0 ? 0 : positiveDatums[i - 1].elevationM;
    const storeyHeightM = Math.round((d.elevationM - prevElev) * 100) / 100;
    const clearHeightM = Math.round(Math.max(0.5, storeyHeightM - beamDepthM) * 100) / 100;
    const low = d.label.toLowerCase();

    let kind: BuildingFloorLevel['kind'] = 'typical';
    if (i === 0 && d.elevationM <= 5.5) {
      kind = 'plinth';
    } else if (/stair\s*cabin|ohwt|o\.?h\.?w\.?t|water\s*tank|mumty|head\s*room/i.test(low)) {
      kind = 'roof';
    } else if (/terrace/i.test(low)) {
      kind = 'terrace';
    } else if (storeyHeightM < 2.5 || storeyHeightM > 4.5) {
      kind = 'roof';
    }

    levels.push({
      label: d.label,
      elevationM: d.elevationM,
      storeyHeightM,
      clearHeightM,
      kind,
    });
  }

  const totalUpperFloors = Math.max(
    1,
    levels.filter((l) => l.kind === 'typical').length
  );

  return {
    sourceSheetId: sheetId,
    sourceSheetName: sheetName,
    plinthHeightM,
    typicalStoreyHeightM,
    beamDepthM,
    clearTypicalHeightM: Math.round(Math.max(0.5, typicalStoreyHeightM - beamDepthM) * 100) / 100,
    clearPlinthHeightM: Math.round(Math.max(0.5, plinthHeightM - beamDepthM) * 100) / 100,
    totalUpperFloors,
    levels,
  };
}

/**
 * Scans all sheets in a multi-sheet DXF for Section sheets (e.g. SECTION - BB)
 * and synthesizes the canonical 3D BuildingStackProfile for height propagation.
 */
export function synthesizeBuildingStack(
  masterRawData: any,
  sheets: any[] = [],
  cropFn?: (fullRaw: any, sheet: any) => any
): BuildingStackProfile | null {
  if (!masterRawData) return null;
  if (!sheets || sheets.length === 0) {
    const activeName =
      masterRawData?.active_sheet?.name || masterRawData?.active_sheet?.title || 'Section';
    return extractBuildingStackFromSection(masterRawData, activeName, masterRawData?.active_sheet?.id);
  }

  const prioritized = [...sheets].sort((a, b) => {
    const aSec =
      String(a?.category || '').toLowerCase() === 'section' ||
        /\bsection\b/i.test(`${a?.name || ''} ${a?.title || ''}`)
        ? 1
        : 0;
    const bSec =
      String(b?.category || '').toLowerCase() === 'section' ||
        /\bsection\b/i.test(`${b?.name || ''} ${b?.title || ''}`)
        ? 1
        : 0;
    return bSec - aSec;
  });

  let best: BuildingStackProfile | null = null;
  for (const s of prioritized) {
    const sRaw = cropFn ? cropFn(masterRawData, s) : masterRawData;
    const name = s?.name || s?.title || 'Section';
    const profile = extractBuildingStackFromSection(sRaw, name, s?.id);
    if (!profile) continue;
    if (!best || profile.levels.length > best.levels.length) {
      best = profile;
    }
  }
  return best;
}

/**
 * Infers repeat floor count for a sheet inside a multi-floor building stack
 * (e.g. Typical Floor repeats across unassigned upper storeys, Ground/Terrace = 1).
 */
export function inferFloorMultiplierForSheet(
  sheetName: string,
  allFloorPlanNames: string[] = [],
  stack?: BuildingStackProfile | null
): number {
  const name = String(sheetName || '');
  if (/\b(ground|plinth|stilt|parking|terrace|roof|basement)\b/i.test(name)) return 1;
  if (/\b(?:1st|2nd|3rd|4th|5th|6th|7th|8th|9th|first|second|third|fourth|fifth)\b/i.test(name)) {
    return 1;
  }
  if (/\btypical\b/i.test(name) && stack && stack.totalUpperFloors > 1) {
    const explicitUpper = allFloorPlanNames.filter((other) => {
      if (!other || other === name) return false;
      return /\b(?:1st|2nd|3rd|4th|5th|6th|7th|8th|9th|first|second|third|fourth|fifth)\b/i.test(
        other
      ) && !/\btypical\b/i.test(other);
    }).length;
    return Math.max(1, stack.totalUpperFloors - explicitUpper);
  }
  return 1;
}

export interface BuildingStackSheetRow {
  sheetId: string;
  sheetName: string;
  floorMultiplier: number;
  floorHeightM: number;
  beamDepthM: number;
  clearHeightM: number;
  flooringM2: number;
  masonryM3: number;
  sheetTotalCost: number;
  rolledUpCost: number;
}

/**
 * Aggregates multi-floor sheet QTO records weighted by each sheet's floorMultiplier.
 */
export function computeBuildingStackRollup(records: SheetEstimateRecord[]) {
  let masonryM3 = 0;
  let blocksCount = 0;
  let flooringM2 = 0;
  let intPlasterM2 = 0;
  let extPlasterM2 = 0;
  let skirtingM = 0;
  let totalCost = 0;
  let totalFloorsCount = 0;

  const openingMap = new Map<string, OpeningScheduleRow>();
  const orderMap = new Map<
    string,
    { item: string; orderQuantity: number; commercialUnit: string; estimatedCost: number }
  >();
  const sheetRows: BuildingStackSheetRow[] = [];

  for (const rec of records) {
    const mult = Math.max(1, Math.round(rec.floorMultiplier ?? 1));
    const s = rec.summary;
    if (!s) continue;

    totalFloorsCount += mult;
    masonryM3 += (s.totalMasonryVolumeM3 || 0) * mult;
    blocksCount += (s.totalBlocksRequired || 0) * mult;
    flooringM2 += (s.totalFlooringAreaM2 || 0) * mult;
    intPlasterM2 += (s.internalPlasterAreaM2 || 0) * mult;
    extPlasterM2 += (s.externalPlasterAreaM2 || 0) * mult;
    skirtingM += (s.totalSkirtingLengthM || 0) * mult;
    const rolledCost = (s.totalCost || 0) * mult;
    totalCost += rolledCost;

    const beamD = rec.parameters.beamDepthM || 0;
    const flH = rec.parameters.floorHeightM || 3.0;
    sheetRows.push({
      sheetId: rec.sheetId,
      sheetName: rec.sheetName,
      floorMultiplier: mult,
      floorHeightM: flH,
      beamDepthM: beamD,
      clearHeightM: Math.round(Math.max(0.5, flH - beamD) * 100) / 100,
      flooringM2: Math.round((s.totalFlooringAreaM2 || 0) * mult * 100) / 100,
      masonryM3: Math.round((s.totalMasonryVolumeM3 || 0) * mult * 100) / 100,
      sheetTotalCost: Math.round(s.totalCost || 0),
      rolledUpCost: Math.round(rolledCost),
    });

    for (const op of s.openingSchedule || []) {
      const key = `${op.mark}_${op.sizeLabel}`;
      const cur = openingMap.get(key);
      if (cur) {
        cur.count += op.count * mult;
        cur.totalAreaM2 = Math.round((cur.totalAreaM2 + op.totalAreaM2 * mult) * 100) / 100;
        cur.amount += op.amount * mult;
      } else {
        openingMap.set(key, {
          ...op,
          count: op.count * mult,
          totalAreaM2: Math.round(op.totalAreaM2 * mult * 100) / 100,
          amount: op.amount * mult,
        });
      }
    }

    for (const ord of s.orderQuantities || []) {
      const cur = orderMap.get(ord.id);
      if (cur) {
        cur.orderQuantity = Math.round((cur.orderQuantity + ord.orderQuantity * mult) * 10) / 10;
        cur.estimatedCost += ord.estimatedCost * mult;
      } else {
        orderMap.set(ord.id, {
          item: ord.item,
          orderQuantity: Math.round(ord.orderQuantity * mult * 10) / 10,
          commercialUnit: ord.commercialUnit,
          estimatedCost: ord.estimatedCost * mult,
        });
      }
    }
  }

  return {
    sheetCount: sheetRows.length,
    totalFloorsCount,
    masonryM3: Math.round(masonryM3 * 100) / 100,
    blocksCount,
    flooringM2: Math.round(flooringM2 * 100) / 100,
    intPlasterM2: Math.round(intPlasterM2 * 100) / 100,
    extPlasterM2: Math.round(extPlasterM2 * 100) / 100,
    skirtingM: Math.round(skirtingM * 100) / 100,
    totalCost: Math.round(totalCost),
    sheetRows,
    openings: Array.from(openingMap.values()),
    orders: Array.from(orderMap.values()),
  };
}

interface OpeningHeightNotes {
  doorHeightM: number;
  sliderHeightM: number;
  windowHeightM: number;
  windowSillM: number;
  kitchenWindowHeightM?: number;
  kitchenWindowSillM?: number;
  ventHeightM: number;
  parapetHeightM?: number;
}

function parseLengthNoteToMeters(rawVal: number, unit?: string): number {
  const u = (unit || '').toLowerCase();
  if (u === 'mm' || (!u && rawVal >= 100)) return rawVal / 1000;
  if (u === 'cm' || (!u && rawVal >= 20)) return rawVal / 100;
  return rawVal;
}

function parseOpeningHeightNotes(
  rawData: any,
  box: WorldBBox | null | undefined,
  clearWallHeightM: number
): OpeningHeightNotes {
  let doorHeightM = 2.1;
  let sliderToBeamBottom = false;
  let windowSillM: number | undefined;
  let kitchenWindowSillM: number | undefined;
  let parapetHeightM: number | undefined;

  for (const t of rawData?.texts || []) {
    if (!t?.text || !inBox(t.x, t.y, box)) continue;
    const cleaned = stripDxfMtext(String(t.text));
    for (const line of cleaned.split('\n')) {
      const mDoor = line.match(/DOOR\s+HEIGHT\s*[:=]?\s*(\d{1,4}(?:\.\d+)?)\s*(MM|CM|M)?/i);
      if (mDoor) {
        const h = parseLengthNoteToMeters(parseFloat(mDoor[1]), mDoor[2]);
        if (h >= 1.8 && h <= 3.5) doorHeightM = Math.round(h * 100) / 100;
      }
      if (/SD\.?\s*BEAM\s*BOTTOM|SLIDING\s*DOOR.*BEAM/i.test(line)) {
        sliderToBeamBottom = true;
      }
      const mPara =
        line.match(/PARAPET(?:\s+AND\s+BALCONY\s+RAILING)?\s+(?:HEIGHT|HT\.?)\s*[:=]?\s*(\d{1,4}(?:\.\d+)?)\s*(MM|CM|MT\.?|M)?/i) ||
        line.match(/(\d+(?:\.\d+)?)\s*(MM|CM|MT\.?|M)\s*(?:HT\.?|HIGH|HEIGHT)\s*PARAPET/i);
      if (mPara) {
        const pH = parseLengthNoteToMeters(parseFloat(mPara[1]), mPara[2]);
        if (pH >= 0.6 && pH <= 2.0) parapetHeightM = Math.round(pH * 100) / 100;
      }
      const mSill = line.match(
        /WINDOW\s+SILL\s+(?:HEIGHT|HT\.?|LVL)?\s*[:=]?\s*(\d{1,4}(?:\.\d+)?)\s*(MM|CM|M)?/i
      );
      if (mSill) {
        const sill = parseLengthNoteToMeters(parseFloat(mSill[1]), mSill[2]);
        if (sill >= 0.1 && sill <= 2.2) {
          if (/KITCHEN/i.test(line)) {
            kitchenWindowSillM = Math.round(sill * 100) / 100;
          } else {
            windowSillM = Math.round(sill * 100) / 100;
          }
        }
      }
    }
  }

  const windowHeightM =
    windowSillM !== undefined
      ? Math.max(0.6, Math.round((clearWallHeightM - windowSillM) * 100) / 100)
      : 1.2;
  const kitchenWindowHeightM =
    kitchenWindowSillM !== undefined
      ? Math.max(0.5, Math.round((clearWallHeightM - kitchenWindowSillM) * 100) / 100)
      : undefined;

  return {
    doorHeightM,
    sliderHeightM: sliderToBeamBottom ? Math.round(clearWallHeightM * 100) / 100 : doorHeightM,
    windowHeightM,
    windowSillM: windowSillM ?? 0.9,
    kitchenWindowHeightM,
    kitchenWindowSillM,
    ventHeightM: 0.6,
    parapetHeightM,
  };
}

const OPENING_TAG_RE =
  /^(MD\d*'?|FD\d*'?|SD\d*'?|D\d{1,2}'?|W\d{1,2}'?|KW\d*'?|V\d{1,2}'?|D'|W'|D|W|V)(?:$|[\s(:-])/i;

function medianOf(nums: number[]): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function detectGeometricOpenings(
  rawData: any,
  scaleToM: number,
  box: WorldBBox | null | undefined,
  roleByLayer: Map<string, string>,
  fence: TitleBlockFence,
  texts: any[],
  clearWallHeightM: number
): OpeningDefinition[] {
  const scheduleSizeByMark = new Map<string, [number, number]>();
  const schedLineRe =
    /\b(MD\d*'?|FD\d*'?|SD\d*'?|D\d{1,2}'?|W\d{1,2}'?|KW\d*'?|V\d{1,2}'?)\b[\s:=\-–]*(.+)/i;
  for (const t of texts) {
    const cleaned = stripDxfMtext(String(t.text || ''));
    for (const line of cleaned.split('\n')) {
      const m = line.match(schedLineRe);
      if (m) {
        const mark = m[1].toUpperCase();
        const dims = parseDimTokenToMeters(m[2]);
        if (dims && dims[0] >= 0.4 && dims[0] <= 4.5 && dims[1] >= 0.4 && dims[1] <= 3.5) {
          scheduleSizeByMark.set(mark, dims);
        }
      }
    }
  }

  const notes = parseOpeningHeightNotes(rawData, box, clearWallHeightM);

  interface GeomInstance {
    kind: 'door' | 'window' | 'opening';
    bbox: WorldBBox;
    center: [number, number];
    widthM: number;
    layer: string;
    assignedMark?: string;
    boundTagCoord?: [number, number];
  }

  const geomInstances: GeomInstance[] = [];
  const halfPadDoor = 0.08 / Math.max(scaleToM, 1e-5);
  const halfPadThin = 0.055 / Math.max(scaleToM, 1e-5);

  // 1.0) Group primary door/window CAD INSERT blocks & suppress expanded primitives inside their bboxes
  const insertSuppressBoxes: WorldBBox[] = [];
  const parseInsertBBox = (ins: any): WorldBBox | null => {
    if (Array.isArray(ins.bbox) && ins.bbox.length >= 4) {
      return { min_x: ins.bbox[0], min_y: ins.bbox[1], max_x: ins.bbox[2], max_y: ins.bbox[3] };
    }
    if (ins.bbox && typeof ins.bbox.min_x === 'number') return ins.bbox;
    const pos = ins.pos || ins.insert || [ins.x, ins.y];
    if (typeof pos?.[0] === 'number' && typeof pos?.[1] === 'number') {
      const w = Math.max(0.2, Number(ins.width_raw) || 0.9);
      const d = Math.max(0.2, Number(ins.depth_raw) || 0.9);
      return { min_x: pos[0] - 0.1, min_y: pos[1] - 0.1, max_x: pos[0] + w + 0.1, max_y: pos[1] + d + 0.1 };
    }
    return null;
  };
  const pointInSuppressBox = (x: number, y: number): boolean => {
    const pad = 0.05 / Math.max(scaleToM, 1e-5);
    return insertSuppressBoxes.some(
      (b) => x >= b.min_x - pad && x <= b.max_x + pad && y >= b.min_y - pad && y <= b.max_y + pad
    );
  };

  for (const ins of rawData?.inserts || []) {
    const bb = parseInsertBBox(ins);
    if (!bb) continue;
    const cx = 0.5 * (bb.min_x + bb.max_x);
    const cy = 0.5 * (bb.min_y + bb.max_y);
    if (!inBox(cx, cy, box) || isPointInExcludedZones(cx, cy, fence)) continue;
    const blk = String(ins.block_name || ins.name || '').toUpperCase();
    const layer = String(ins.layer || '0');
    const role = roleByLayer.get(layer) || inferLayerRole(layer, 'architectural');

    const isAccessory = /(HANDLE|HARDWARE|LOCK|HINGE|STOPPER|CLOSER|LATCH)/i.test(blk);
    const isDoorBlk = /(DOOR|\bDR\b)/i.test(blk) || role === 'door';
    const isWinBlk = /(WIN|WDW|VENT|SHUTTER|GLAZ)/i.test(blk) || role === 'window';
    if (!isDoorBlk && !isWinBlk && !isAccessory) continue;

    insertSuppressBoxes.push(bb);
    if (isAccessory) continue;

    const wRaw = Number(ins.width_raw) || Math.abs(bb.max_x - bb.min_x);
    const dRaw = Number(ins.depth_raw) || Math.abs(bb.max_y - bb.min_y);
    const spanM = Math.max(wRaw, dRaw) * scaleToM;
    if (spanM < 0.4 || spanM > 4.5) continue;

    geomInstances.push({
      kind: isWinBlk && !isDoorBlk ? 'window' : 'door',
      bbox: bb,
      center: [cx, cy],
      widthM: Math.round(spanM * 100) / 100,
      layer,
    });
  }

  // 1a) Physical DOOR leaf lines (0.50..2.40m) and wide rolling shutters (2.45..4.50m on DOOR / DOOR & WIN.)
  const shutterTextRe = /\b(SHOP|PARKING|COMMERCIAL|STILT|GROUND)\b/i;
  const hasCommercialCtx = texts.some((t: any) => shutterTextRe.test(String(t.text || '')));
  for (const ln of rawData?.lines || []) {
    if (!ln?.start || !ln?.end) continue;
    if (!inBox(ln.start[0], ln.start[1], box) && !inBox(ln.end[0], ln.end[1], box)) continue;
    if (isSegmentExcludedByFence(ln.start[0], ln.start[1], ln.end[0], ln.end[1], fence, scaleToM)) {
      continue;
    }
    const mx = 0.5 * (ln.start[0] + ln.end[0]);
    const my = 0.5 * (ln.start[1] + ln.end[1]);
    if (insertSuppressBoxes.length > 0 && pointInSuppressBox(mx, my)) continue;
    const layer = ln.layer || '0';
    if (/\bOPEN\b/i.test(layer)) continue;
    const role = roleByLayer.get(layer) || inferLayerRole(layer, 'architectural');
    if (role !== 'door') continue;
    const lenM = Math.hypot(ln.end[0] - ln.start[0], ln.end[1] - ln.start[1]) * scaleToM;
    const isRollingShutter =
      hasCommercialCtx && /DOOR\s*&\s*WIN/i.test(layer) && lenM >= 2.45 && lenM <= 4.5;
    if ((lenM < 0.5 || lenM > 2.4) && !isRollingShutter) continue;
    const minX = Math.min(ln.start[0], ln.end[0]);
    const maxX = Math.max(ln.start[0], ln.end[0]);
    const minY = Math.min(ln.start[1], ln.end[1]);
    const maxY = Math.max(ln.start[1], ln.end[1]);
    geomInstances.push({
      kind: 'door',
      bbox: {
        min_x: minX - halfPadDoor,
        min_y: minY - halfPadDoor,
        max_x: maxX + halfPadDoor,
        max_y: maxY + halfPadDoor,
      },
      center: [0.5 * (minX + maxX), 0.5 * (minY + maxY)],
      widthM: Math.round(lenM * 100) / 100,
      layer,
      assignedMark: isRollingShutter ? 'RS' : undefined,
    });
  }

  // 1b) Door swing ARCs (for drawings using ARC swings without leaf lines)
  for (const ac of rawData?.arcs_circles || []) {
    if (ac.type !== 'ARC' || !ac.center || !inBox(ac.center[0], ac.center[1], box)) continue;
    if (isPointInExcludedZones(ac.center[0], ac.center[1], fence)) continue;
    if (insertSuppressBoxes.length > 0 && pointInSuppressBox(ac.center[0], ac.center[1])) continue;
    const rM = (ac.radius || 0) * scaleToM;
    const layer = ac.layer || 'ARC-SWING';
    const role = roleByLayer.get(layer) || inferLayerRole(layer, 'architectural');
    if (rM < 0.6 || rM > 1.4 || (role !== 'door' && role !== 'wall' && role !== 'general')) {
      continue;
    }
    const alreadyHasDoor = geomInstances.some(
      (g) =>
        g.kind === 'door' &&
        Math.hypot(g.center[0] - ac.center[0], g.center[1] - ac.center[1]) * scaleToM <= rM + 0.45
    );
    if (alreadyHasDoor) continue;
    const r = ac.radius || 0;
    geomInstances.push({
      kind: 'door',
      bbox: {
        min_x: ac.center[0] - r,
        min_y: ac.center[1] - r,
        max_x: ac.center[0] + r,
        max_y: ac.center[1] + r,
      },
      center: [ac.center[0], ac.center[1]],
      widthM: Math.round(rM * 100) / 100,
      layer,
    });
  }

  // 1c) Group parallel frame lines for WINDOW / SD / V and OPEN cased openings
  const bundleParallelLines = (kind: 'window' | 'opening', minLenM: number) => {
    interface FrameSeg {
      horiz: boolean;
      minX: number;
      maxX: number;
      minY: number;
      maxY: number;
      len: number;
      layer: string;
    }
    const segs: FrameSeg[] = [];
    for (const ln of rawData?.lines || []) {
      if (!ln?.start || !ln?.end) continue;
      if (!inBox(ln.start[0], ln.start[1], box) && !inBox(ln.end[0], ln.end[1], box)) continue;
      if (isSegmentExcludedByFence(ln.start[0], ln.start[1], ln.end[0], ln.end[1], fence, scaleToM)) {
        continue;
      }
      if (
        insertSuppressBoxes.length > 0 &&
        pointInSuppressBox(0.5 * (ln.start[0] + ln.end[0]), 0.5 * (ln.start[1] + ln.end[1]))
      ) {
        continue;
      }
      const layer = ln.layer || '0';
      const isOpenLayer = /\bOPEN\b/i.test(layer);
      const role = roleByLayer.get(layer) || inferLayerRole(layer, 'architectural');
      if (kind === 'opening' && !isOpenLayer) continue;
      if (kind === 'window' && (isOpenLayer || role !== 'window')) continue;
      const dx = Math.abs(ln.end[0] - ln.start[0]);
      const dy = Math.abs(ln.end[1] - ln.start[1]);
      const len = Math.hypot(dx, dy);
      if (len * scaleToM < minLenM) continue;
      segs.push({
        horiz: dy <= dx,
        minX: Math.min(ln.start[0], ln.end[0]),
        maxX: Math.max(ln.start[0], ln.end[0]),
        minY: Math.min(ln.start[1], ln.end[1]),
        maxY: Math.max(ln.start[1], ln.end[1]),
        len,
        layer,
      });
    }
    if (segs.length === 0) return;

    const parent = segs.map((_, i) => i);
    const find = (i: number): number => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]];
        i = parent[i];
      }
      return i;
    };
    const maxTransGapWorld = 0.16 / Math.max(scaleToM, 1e-5);
    for (let i = 0; i < segs.length; i++) {
      const a = segs[i];
      for (let j = i + 1; j < segs.length; j++) {
        const b = segs[j];
        if (a.horiz !== b.horiz) continue;
        const ov = a.horiz
          ? Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX)
          : Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
        const tGap = a.horiz
          ? Math.max(0, Math.max(a.minY, b.minY) - Math.min(a.maxY, b.maxY))
          : Math.max(0, Math.max(a.minX, b.minX) - Math.min(a.maxX, b.maxX));
        if (ov >= 0.7 * Math.min(a.len, b.len) && tGap <= maxTransGapWorld) {
          const ri = find(i);
          const rj = find(j);
          if (ri !== rj) parent[ri] = rj;
        }
      }
    }

    const groups = new Map<number, FrameSeg[]>();
    segs.forEach((s, i) => {
      const root = find(i);
      const arr = groups.get(root);
      if (arr) arr.push(s);
      else groups.set(root, [s]);
    });

    groups.forEach((grp) => {
      const minX = Math.min(...grp.map((s) => s.minX));
      const maxX = Math.max(...grp.map((s) => s.maxX));
      const minY = Math.min(...grp.map((s) => s.minY));
      const maxY = Math.max(...grp.map((s) => s.maxY));
      const spanM = Math.max(maxX - minX, maxY - minY) * scaleToM;
      if (spanM < minLenM || spanM > 5.0) return;
      geomInstances.push({
        kind,
        bbox: {
          min_x: maxX - minX < halfPadThin * 2 ? minX - halfPadThin : minX,
          min_y: maxY - minY < halfPadThin * 2 ? minY - halfPadThin : minY,
          max_x: maxX - minX < halfPadThin * 2 ? maxX + halfPadThin : maxX,
          max_y: maxY - minY < halfPadThin * 2 ? maxY + halfPadThin : maxY,
        },
        center: [0.5 * (minX + maxX), 0.5 * (minY + maxY)],
        widthM: Math.round(spanM * 100) / 100,
        layer: grp[0].layer,
        assignedMark: kind === 'opening' ? 'OPEN' : undefined,
      });
    });
  };

  bundleParallelLines('window', 0.25);
  bundleParallelLines('opening', 0.5);

  // 2) Extract opening tags (preserving prime marks like D2')
  interface TagToken {
    mark: string;
    x: number;
    y: number;
    layer: string;
    kindHint: 'door' | 'window' | 'sliding_door';
  }
  const tags: TagToken[] = [];
  for (const t of texts) {
    const line0 = stripDxfMtext(String(t.text || '')).split('\n')[0].trim();
    const m = line0.match(OPENING_TAG_RE);
    if (!m) continue;
    const mark = m[1].toUpperCase();
    const kindHint: TagToken['kindHint'] = mark.startsWith('SD')
      ? 'sliding_door'
      : mark.startsWith('W') || mark.startsWith('KW') || mark.startsWith('V')
        ? 'window'
        : 'door';
    tags.push({ mark, x: t.x, y: t.y, layer: t.layer || '0', kindHint });
  }

  // 3) Greedy 1-to-1 nearest tag-to-geometry binding
  const candPairs: { score: number; distM: number; gi: number; ti: number }[] = [];
  for (let gi = 0; gi < geomInstances.length; gi++) {
    const g = geomInstances[gi];
    if (g.kind === 'opening' || g.assignedMark === 'RS') continue;
    for (let ti = 0; ti < tags.length; ti++) {
      const tag = tags[ti];
      const compatible =
        (g.kind === 'door' && (tag.kindHint === 'door' || tag.kindHint === 'sliding_door')) ||
        (g.kind === 'window' && (tag.kindHint === 'window' || tag.kindHint === 'sliding_door'));
      if (!compatible) continue;
      const distM = Math.hypot(tag.x - g.center[0], tag.y - g.center[1]) * scaleToM;
      if (distM > 1.65) continue;
      let penalty = 0;
      if (tag.kindHint === 'sliding_door' && g.kind === 'window' && g.widthM < 1.1) penalty += 5;
      if (tag.mark.startsWith('V') && g.widthM > 1.1) penalty += 5;
      if (tag.mark === 'W' && g.widthM < 0.75) penalty += 3;
      candPairs.push({ score: distM + penalty, distM, gi, ti });
    }
  }
  candPairs.sort((a, b) => a.score - b.score || a.distM - b.distM);

  const usedGeom = new Set<number>();
  const usedTag = new Set<number>();
  for (const p of candPairs) {
    if (usedGeom.has(p.gi) || usedTag.has(p.ti)) continue;
    usedGeom.add(p.gi);
    usedTag.add(p.ti);
    geomInstances[p.gi].assignedMark = tags[p.ti].mark;
    geomInstances[p.gi].boundTagCoord = [tags[p.ti].x, tags[p.ti].y];
  }

  // 4) Cross-check numeric dimension texts (e.g. 01_Shreem_Dim) within 0.85m
  const dimNums: { val: number; x: number; y: number }[] = [];
  for (const t of texts) {
    const s = stripDxfMtext(String(t.text || '')).trim();
    if (!/^\d+(?:\.\d{1,3})?$/.test(s)) continue;
    const val = parseFloat(s);
    if (val >= 0.35 && val <= 4.5) dimNums.push({ val, x: t.x, y: t.y });
  }
  for (const g of geomInstances) {
    let bestDim: { val: number; d: number } | null = null;
    for (const dn of dimNums) {
      if (Math.abs(dn.val - g.widthM) > 0.03) continue;
      const d = Math.hypot(dn.x - g.center[0], dn.y - g.center[1]) * scaleToM;
      if (d <= 0.85 && (!bestDim || d < bestDim.d)) bestDim = { val: dn.val, d };
    }
    if (bestDim) g.widthM = Math.round(bestDim.val * 100) / 100;
  }

  // 5) Inherit closest labeled mark (±30 mm) for unlabeled physical doors / windows
  const inheritUnlabeled = (kind: 'door' | 'window', fallbackMark: string) => {
    const widthsByMark = new Map<string, number[]>();
    for (const g of geomInstances) {
      if (g.kind !== kind || !g.assignedMark) continue;
      const arr = widthsByMark.get(g.assignedMark);
      if (arr) arr.push(g.widthM);
      else widthsByMark.set(g.assignedMark, [g.widthM]);
    }
    const markStats = Array.from(widthsByMark.entries()).map(([mark, ws]) => ({
      mark,
      medianW: medianOf(ws),
      count: ws.length,
    }));
    for (const g of geomInstances) {
      if (g.kind !== kind || g.assignedMark) continue;
      const matches = markStats
        .filter((ms) => Math.abs(ms.medianW - g.widthM) <= 0.031)
        .sort(
          (a, b) =>
            Math.abs(a.medianW - g.widthM) - Math.abs(b.medianW - g.widthM) || b.count - a.count
        );
      g.assignedMark = matches.length > 0 ? matches[0].mark : fallbackMark;
    }
  };
  inheritUnlabeled('door', 'D_UNLABELED');
  inheritUnlabeled('window', 'W_UNLABELED');

  // 6) Tag-only fallback for sheets without physical door/window leaf geometry
  const fallbackBoxHalf = 0.25 / Math.max(scaleToM, 1e-5);
  tags.forEach((tag, ti) => {
    if (usedTag.has(ti)) return;
    let w = 0.9;
    if (tag.mark.startsWith('W') || tag.mark.startsWith('KW')) {
      w = tag.mark === 'W1' ? 1.5 : tag.mark === 'W2' ? 1.2 : 1.0;
    } else if (tag.mark.startsWith('V')) {
      w = 0.6;
    } else if (tag.mark.startsWith('SD')) {
      w = 1.8;
    } else if (tag.mark.startsWith('MD')) {
      w = 1.05;
    } else if (tag.mark.startsWith('D2') || tag.mark.startsWith('D3')) {
      w = 0.75;
    }
    const sched = scheduleSizeByMark.get(tag.mark);
    if (sched) w = Math.round(sched[0] * 100) / 100;
    geomInstances.push({
      kind: tag.kindHint === 'window' ? 'window' : 'door',
      bbox: {
        min_x: tag.x - fallbackBoxHalf,
        min_y: tag.y - fallbackBoxHalf,
        max_x: tag.x + fallbackBoxHalf,
        max_y: tag.y + fallbackBoxHalf,
      },
      center: [tag.x, tag.y],
      widthM: w,
      layer: tag.layer,
      assignedMark: tag.mark,
      boundTagCoord: [tag.x, tag.y],
    });
  });

  // 7) Group instances by mark and resolve note-driven heights
  const byMark = new Map<string, GeomInstance[]>();
  for (const g of geomInstances) {
    const mark = g.assignedMark || 'OPEN';
    const arr = byMark.get(mark);
    if (arr) arr.push(g);
    else byMark.set(mark, [g]);
  }

  const orderRank = (mark: string) => {
    if (mark === 'OPEN') return 5;
    if (mark === 'RS' || mark.startsWith('SD')) return 2;
    if (mark.startsWith('W') || mark.startsWith('KW')) return 3;
    if (mark.startsWith('V')) return 4;
    return 1;
  };

  const sortedMarks = Array.from(byMark.keys()).sort(
    (a, b) => orderRank(a) - orderRank(b) || a.localeCompare(b)
  );

  return sortedMarks.map((mark, idx) => {
    const list = byMark.get(mark)!;
    const first = list[0];
    let type: OpeningType = 'door';
    if (mark === 'OPEN' || first.kind === 'opening') type = 'opening';
    else if (mark.startsWith('SD')) type = 'sliding_door';
    else if (mark.startsWith('V')) type = 'ventilator';
    else if (mark.startsWith('W') || mark.startsWith('KW')) type = 'window';

    let w = Math.round(medianOf(list.map((g) => g.widthM)) * 100) / 100;
    let h =
      mark === 'RS'
        ? Math.round(Math.max(2.4, clearWallHeightM - 0.15) * 100) / 100
        : type === 'opening'
          ? Math.round(clearWallHeightM * 100) / 100
          : type === 'sliding_door'
            ? notes.sliderHeightM
            : type === 'ventilator'
              ? notes.ventHeightM
              : type === 'window'
                ? notes.windowHeightM
                : notes.doorHeightM;
    let sillHeightM: number | undefined = type === 'window' ? notes.windowSillM : undefined;

    if (
      type === 'window' &&
      notes.kitchenWindowHeightM !== undefined &&
      (mark === 'W1' || mark.startsWith('KW') || w < 0.7)
    ) {
      h = notes.kitchenWindowHeightM;
      sillHeightM = notes.kitchenWindowSillM;
    }

    const sched = scheduleSizeByMark.get(mark);
    if (sched) {
      w = Math.round(sched[0] * 100) / 100;
      h = Math.round(sched[1] * 100) / 100;
    }

    const instances: OpeningInstanceGeometry[] = list.map((g) => ({
      bbox: g.bbox,
      center: g.center,
      widthM: g.widthM,
      tag: g.assignedMark,
    }));

    const desc =
      mark === 'RS'
        ? `Rolling Shutter (${w.toFixed(2)}m × ${h.toFixed(2)}m)`
        : type === 'opening'
          ? `Cased Opening (${w.toFixed(2)}m × ${h.toFixed(2)}m)`
          : type === 'sliding_door'
            ? `Glazed Sliding Door (${w.toFixed(2)}m × ${h.toFixed(2)}m)`
            : type === 'window'
              ? `CAD Window (${w.toFixed(2)}m × ${h.toFixed(2)}m)`
              : type === 'ventilator'
                ? `CAD Ventilator (${w.toFixed(2)}m × ${h.toFixed(2)}m)`
                : `CAD Door (${w.toFixed(2)}m × ${h.toFixed(2)}m)`;

    return {
      id: `op_${idx + 1}_${mark}`,
      mark,
      type,
      widthM: w,
      heightM: h,
      count: list.length,
      included: true,
      description: desc,
      sourceLayer: first.layer,
      sillHeightM,
      instances,
    };
  });
}

interface DcelSegInput {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  isParapetOrRailing: boolean;
  isWallEdge: boolean;
}

interface PolygonizedFace {
  pts: [number, number][];
  holes?: [number, number][][];
  areaM2: number;
  perimM: number;
  parapetLengthM: number;
  bbox: WorldBBox;
}

function pointSegDistSq(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) return (px - x1) * (px - x1) + (py - y1) * (py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  const qx = x1 + t * dx;
  const qy = y1 + t * dy;
  return (px - qx) * (px - qx) + (py - qy) * (py - qy);
}

function simplifyClosedPoly(pts: [number, number][]): [number, number][] {
  if (pts.length <= 3) return pts;
  const out: [number, number][] = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    const dx1 = curr[0] - prev[0];
    const dy1 = curr[1] - prev[1];
    const dx2 = next[0] - curr[0];
    const dy2 = next[1] - curr[1];
    const l1 = Math.hypot(dx1, dy1);
    const l2 = Math.hypot(dx2, dy2);
    if (l1 < 1e-6 || l2 < 1e-6) continue;
    const cross = Math.abs(dx1 * dy2 - dy1 * dx2) / (l1 * l2);
    const dot = (dx1 * dx2 + dy1 * dy2) / (l1 * l2);
    if (cross < 0.02 && dot > 0) continue; // Collinear straight continuation
    out.push(curr);
  }
  return out.length >= 3 ? out : pts;
}

function extractColumnPolygons(
  rawData: any,
  scaleToM: number,
  box: WorldBBox | null | undefined,
  fence: TitleBlockFence
): { pts: [number, number][]; cx: number; cy: number; areaM2: number; bbox: WorldBBox }[] {
  const cols: { pts: [number, number][]; cx: number; cy: number; areaM2: number; bbox: WorldBBox }[] = [];
  const pushPoly = (rawPts: number[][], layer?: string) => {
    if (!rawPts || rawPts.length < 3) return;
    if (!COLUMN_LAYER_RE.test(String(layer || ''))) return;
    if (!rawPts.some((p) => inBox(p[0], p[1], box))) return;
    if (isPolyExcludedByFence(rawPts, fence, scaleToM)) return;
    const areaM2 = polyAreaWorld(rawPts) * scaleToM * scaleToM;
    if (areaM2 < 0.03 || areaM2 > 4.0) return;
    const pts = rawPts.map((p) => [p[0], p[1]] as [number, number]);
    const b = bboxOfPoints(pts);
    const cx = (b.min_x + b.max_x) * 0.5;
    const cy = (b.min_y + b.max_y) * 0.5;
    if (
      cols.some(
        (c) => Math.hypot((c.cx - cx) * scaleToM, (c.cy - cy) * scaleToM) < 0.12
      )
    ) {
      return;
    }
    cols.push({ pts, cx, cy, areaM2, bbox: b });
  };
  for (const pl of rawData?.polylines || []) pushPoly(pl.points, pl.layer);
  for (const h of rawData?.hatches || []) pushPoly(h.points, h.layer);
  return cols;
}

function bridgeWallEndGaps(
  wallSegs: { x1: number; y1: number; x2: number; y2: number }[],
  scaleToM: number,
  allBarrierSegs: DcelSegInput[]
): DcelSegInput[] {
  const invScale = 1 / Math.max(scaleToM, 1e-5);
  const snapCell = 0.025 * invScale;
  const tolSq = snapCell * snapCell;

  interface IncidentSeg {
    idx: number;
    dx: number; // unit vector pointing AWAY from endpoint
    dy: number;
    lenM: number;
  }
  const vertMap = new Map<string, { x: number; y: number; inc: IncidentSeg[] }>();
  const getKey = (x: number, y: number) =>
    `${Math.round(x / snapCell)},${Math.round(y / snapCell)}`;

  for (let i = 0; i < wallSegs.length; i++) {
    const s = wallSegs[i];
    const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
    const lenM = len * scaleToM;
    if (lenM < 0.04) continue;
    const ux = (s.x2 - s.x1) / len;
    const uy = (s.y2 - s.y1) / len;

    const k1 = getKey(s.x1, s.y1);
    const v1 = vertMap.get(k1) || { x: s.x1, y: s.y1, inc: [] };
    v1.inc.push({ idx: i, dx: ux, dy: uy, lenM });
    vertMap.set(k1, v1);

    const k2 = getKey(s.x2, s.y2);
    const v2 = vertMap.get(k2) || { x: s.x2, y: s.y2, inc: [] };
    v2.inc.push({ idx: i, dx: -ux, dy: -uy, lenM });
    vertMap.set(k2, v2);
  }

  // Non-wall barriers (WINDOW, DOOR, OPEN, PARAPET, RAILING) already sealing an end-cap
  const nonWallBarriers = allBarrierSegs.filter((b) => !b.isWallEdge);
  const touchesNonWall = (x: number, y: number) =>
    nonWallBarriers.some((b) => pointSegDistSq(x, y, b.x1, b.y1, b.x2, b.y2) <= tolSq);

  interface TermTip {
    x: number;
    y: number;
    outX: number;
    outY: number;
    c1?: [number, number];
    c2?: [number, number];
  }
  const tips: TermTip[] = [];

  // Case A: True double-line CAD wall end-caps (0.08–0.26m short segment with parallel back walls and NO perpendicular T-junction wall)
  for (let i = 0; i < wallSegs.length; i++) {
    const s = wallSegs[i];
    const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
    const lenM = len * scaleToM;
    if (lenM < 0.08 || lenM > 0.27) continue;

    const v1 = vertMap.get(getKey(s.x1, s.y1));
    const v2 = vertMap.get(getKey(s.x2, s.y2));
    if (!v1 || !v2) continue;

    const tx = (s.x2 - s.x1) / len;
    const ty = (s.y2 - s.y1) / len;
    const nx = -ty;
    const ny = tx;

    const inc1 = v1.inc.filter((e) => e.idx !== i && e.lenM >= 0.14);
    const inc2 = v2.inc.filter((e) => e.idx !== i && e.lenM >= 0.14);
    if (inc1.length === 0 || inc2.length === 0) continue;

    // Must not have any continuous sideways/cross wall sticking out beyond 0.25m at either cap corner
    const hasSideways = [...inc1, ...inc2].some(
      (e) => e.lenM > 0.26 && Math.abs(e.dx * tx + e.dy * ty) > 0.35
    );
    if (hasSideways) continue;

    // All back segments at v1 and v2 must point into the SAME half-plane side (+n or -n)
    const signs = [...inc1, ...inc2].map((e) => e.dx * nx + e.dy * ny);
    const allPos = signs.every((d) => d > 0.85);
    const allNeg = signs.every((d) => d < -0.85);
    if (!allPos && !allNeg) continue;

    // Outward direction into empty space is opposite the wall body side
    const outX = allPos ? -nx : nx;
    const outY = allPos ? -ny : ny;
    const mx = (s.x1 + s.x2) * 0.5;
    const my = (s.y1 + s.y2) * 0.5;
    if (touchesNonWall(mx, my)) continue;

    tips.push({
      x: mx,
      y: my,
      outX,
      outY,
      c1: [s.x1, s.y1],
      c2: [s.x2, s.y2],
    });
  }

  // Case B: Degree-1 free wall endpoints (e.g. single-line walls or uncapped nibs)
  for (const v of vertMap.values()) {
    if (v.inc.length !== 1) continue;
    const e = v.inc[0];
    if (e.lenM < 0.25) continue;
    if (touchesNonWall(v.x, v.y)) continue;
    tips.push({ x: v.x, y: v.y, outX: -e.dx, outY: -e.dy });
  }

  const bridges: DcelSegInput[] = [];
  const usedPairs = new Set<string>();
  const pairedTips = new Set<number>();
  const extWorld = 0.06 * invScale;
  const minGapM = 0.45;
  const maxGapM = 3.85;
  const maxPerpM = 0.18;

  const isGapClear = (ax: number, ay: number, bx: number, by: number): boolean => {
    const mx = (ax + bx) * 0.5;
    const my = (ay + by) * 0.5;
    const midTolSq = (0.14 * invScale) ** 2;
    return !allBarrierSegs.some((seg) => {
      const slen = Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1) * scaleToM;
      if (slen < 0.2) return false;
      return pointSegDistSq(mx, my, seg.x1, seg.y1, seg.x2, seg.y2) <= midTolSq;
    });
  };

  for (let i = 0; i < tips.length; i++) {
    const a = tips[i];
    let bestJ = -1;
    let bestScore = Infinity;

    for (let j = 0; j < tips.length; j++) {
      if (i === j) continue;
      const b = tips[j];
      if (a.outX * b.outX + a.outY * b.outY > -0.94) continue;
      const vx = b.x - a.x;
      const vy = b.y - a.y;
      const along = (vx * a.outX + vy * a.outY) * scaleToM;
      if (along < minGapM || along > maxGapM) continue;
      const perp = Math.abs(vx * -a.outY + vy * a.outX) * scaleToM;
      if (perp > maxPerpM) continue;
      const score = along + perp * 4;
      if (score < bestScore) {
        bestScore = score;
        bestJ = j;
      }
    }

    if (bestJ < 0) continue;
    const lo = Math.min(i, bestJ);
    const hi = Math.max(i, bestJ);
    const pairId = `${lo}_${hi}`;
    if (usedPairs.has(pairId)) continue;

    const b = tips[bestJ];
    if (!isGapClear(a.x, a.y, b.x, b.y)) continue;

    usedPairs.add(pairId);
    pairedTips.add(i);
    pairedTips.add(bestJ);

    // Bridge along cap midpoint extended slightly onto both cap bodies, AND snap both cap face lines if double-line
    const dirX = b.x - a.x;
    const dirY = b.y - a.y;
    const dLen = Math.hypot(dirX, dirY) || 1;
    const ux = dirX / dLen;
    const uy = dirY / dLen;
    bridges.push({
      x1: a.x - ux * extWorld,
      y1: a.y - uy * extWorld,
      x2: b.x + ux * extWorld,
      y2: b.y + uy * extWorld,
      isParapetOrRailing: false,
      isWallEdge: false,
    });
  }

  // Also allow an unpaired wall-end cap (up to 3.65m for Kitchen/Drawing archways) or degree-1 wall nib (up to 1.50m for Store alcoves)
  // to close against an opposing perpendicular wall face when no intermediate barrier crosses the ray.
  for (let i = 0; i < tips.length; i++) {
    if (pairedTips.has(i)) continue;
    const a = tips[i];
    const maxRayM = a.c1 && a.c2 ? 3.65 : 1.5;
    let bestT = Infinity;
    for (const s of wallSegs) {
      const sdx = s.x2 - s.x1;
      const sdy = s.y2 - s.y1;
      const slen = Math.hypot(sdx, sdy);
      if (slen * scaleToM < 0.3) continue;
      // Target wall should be roughly perpendicular to our outward ray
      const ux = sdx / slen;
      const uy = sdy / slen;
      if (Math.abs(a.outX * ux + a.outY * uy) > 0.25) continue;
      const denom = a.outX * sdy - a.outY * sdx;
      if (Math.abs(denom) < 1e-6) continue;
      const t = ((s.x1 - a.x) * sdy - (s.y1 - a.y) * sdx) / denom;
      const u = ((s.x1 - a.x) * a.outY - (s.y1 - a.y) * a.outX) / denom;
      const distM = t * scaleToM;
      if (distM >= 0.45 && distM <= maxRayM && u >= -0.02 && u <= 1.02 && t < bestT) {
        bestT = t;
      }
    }
    if (Number.isFinite(bestT)) {
      const tx = a.x + a.outX * bestT;
      const ty = a.y + a.outY * bestT;
      if (!isGapClear(a.x, a.y, tx, ty)) continue;
      bridges.push({
        x1: a.x - a.outX * extWorld,
        y1: a.y - a.outY * extWorld,
        x2: tx + a.outX * extWorld,
        y2: ty + a.outY * extWorld,
        isParapetOrRailing: false,
        isWallEdge: false,
      });
    }
  }

  return bridges;
}

function buildDcelFaces(segments: DcelSegInput[], scaleToM: number): PolygonizedFace[] {
  if (segments.length < 3) return [];
  const invScale = 1 / Math.max(scaleToM, 1e-5);
  const eps = 0.025 * invScale; // 25 mm snap tolerance
  const epsSq = eps * eps;

  // 1) Collect all segment split parameters t in (0, 1) using a uniform spatial grid
  const splitTs: number[][] = segments.map(() => [0, 1]);
  const cellSize = 1.2 * invScale;
  const grid = new Map<string, number[]>();

  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const gx0 = Math.floor((Math.min(s.x1, s.x2) - eps) / cellSize);
    const gx1 = Math.floor((Math.max(s.x1, s.x2) + eps) / cellSize);
    const gy0 = Math.floor((Math.min(s.y1, s.y2) - eps) / cellSize);
    const gy1 = Math.floor((Math.max(s.y1, s.y2) + eps) / cellSize);
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gy = gy0; gy <= gy1; gy++) {
        const k = `${gx},${gy}`;
        const arr = grid.get(k);
        if (arr) arr.push(i);
        else grid.set(k, [i]);
      }
    }
  }

  const tested = new Set<number>();
  const nSeg = segments.length;

  for (const bucket of grid.values()) {
    for (let bi = 0; bi < bucket.length; bi++) {
      const i = bucket[bi];
      const a = segments[i];
      const adx = a.x2 - a.x1;
      const ady = a.y2 - a.y1;
      const al2 = adx * adx + ady * ady;
      if (al2 <= epsSq) continue;

      for (let bj = bi + 1; bj < bucket.length; bj++) {
        const j = bucket[bj];
        const lo = i < j ? i : j;
        const hi = i < j ? j : i;
        const pairKey = lo * nSeg + hi;
        if (tested.has(pairKey)) continue;
        tested.add(pairKey);

        const b = segments[j];
        if (
          Math.max(a.x1, a.x2) + eps < Math.min(b.x1, b.x2) ||
          Math.max(b.x1, b.x2) + eps < Math.min(a.x1, a.x2) ||
          Math.max(a.y1, a.y2) + eps < Math.min(b.y1, b.y2) ||
          Math.max(b.y1, b.y2) + eps < Math.min(a.y1, a.y2)
        ) {
          continue;
        }

        const bdx = b.x2 - b.x1;
        const bdy = b.y2 - b.y1;
        const bl2 = bdx * bdx + bdy * bdy;
        if (bl2 <= epsSq) continue;

        const denom = adx * bdy - ady * bdx;
        if (Math.abs(denom) > 1e-6 * Math.sqrt(al2 * bl2)) {
          // Non-parallel proper/near-T intersection
          const t = ((b.x1 - a.x1) * bdy - (b.y1 - a.y1) * bdx) / denom;
          const u = ((b.x1 - a.x1) * ady - (b.y1 - a.y1) * adx) / denom;
          const tolA = eps / Math.sqrt(al2);
          const tolB = eps / Math.sqrt(bl2);
          if (t >= -tolA && t <= 1 + tolA && u >= -tolB && u <= 1 + tolB) {
            if (t > tolA && t < 1 - tolA) splitTs[i].push(Math.max(0, Math.min(1, t)));
            if (u > tolB && u < 1 - tolB) splitTs[j].push(Math.max(0, Math.min(1, u)));
          }
        } else {
          // Collinear overlap: project endpoints onto the other segment
          const projOntoA = (px: number, py: number) => {
            const t = ((px - a.x1) * adx + (py - a.y1) * ady) / al2;
            if (t <= 0 || t >= 1) return;
            const qx = a.x1 + t * adx;
            const qy = a.y1 + t * ady;
            if ((px - qx) * (px - qx) + (py - qy) * (py - qy) <= epsSq) {
              splitTs[i].push(t);
            }
          };
          const projOntoB = (px: number, py: number) => {
            const u = ((px - b.x1) * bdx + (py - b.y1) * bdy) / bl2;
            if (u <= 0 || u >= 1) return;
            const qx = b.x1 + u * bdx;
            const qy = b.y1 + u * bdy;
            if ((px - qx) * (px - qx) + (py - qy) * (py - qy) <= epsSq) {
              splitTs[j].push(u);
            }
          };
          projOntoA(b.x1, b.y1);
          projOntoA(b.x2, b.y2);
          projOntoB(a.x1, a.y1);
          projOntoB(a.x2, a.y2);
        }
      }
    }
  }

  // 2) Vertex clustering within 25 mm
  const vertsX: number[] = [];
  const vertsY: number[] = [];
  const vGrid = new Map<string, number[]>();
  const getOrCreateVert = (x: number, y: number): number => {
    const cx = Math.floor(x / eps);
    const cy = Math.floor(y / eps);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = vGrid.get(`${cx + dx},${cy + dy}`);
        if (!list) continue;
        for (const vid of list) {
          const ddx = vertsX[vid] - x;
          const ddy = vertsY[vid] - y;
          if (ddx * ddx + ddy * ddy <= epsSq) return vid;
        }
      }
    }
    const id = vertsX.length;
    vertsX.push(x);
    vertsY.push(y);
    const key = `${cx},${cy}`;
    const arr = vGrid.get(key);
    if (arr) arr.push(id);
    else vGrid.set(key, [id]);
    return id;
  };

  // 3) Deduplicated undirected edges -> directed half-edges
  const edgeMap = new Map<string, { u: number; v: number; isParapet: boolean }>();
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const ts = splitTs[i].sort((p, q) => p - q);
    const uniqTs: number[] = [ts[0]];
    for (let k = 1; k < ts.length; k++) {
      if (ts[k] - uniqTs[uniqTs.length - 1] > 1e-4) uniqTs.push(ts[k]);
    }
    let prevVid = getOrCreateVert(s.x1, s.y1);
    for (let k = 1; k < uniqTs.length; k++) {
      const t = uniqTs[k];
      const nextVid = getOrCreateVert(
        s.x1 + t * (s.x2 - s.x1),
        s.y1 + t * (s.y2 - s.y1)
      );
      if (prevVid !== nextVid) {
        const u = Math.min(prevVid, nextVid);
        const v = Math.max(prevVid, nextVid);
        const eKey = `${u}_${v}`;
        const existing = edgeMap.get(eKey);
        if (existing) {
          if (s.isParapetOrRailing) existing.isParapet = true;
        } else {
          edgeMap.set(eKey, { u, v, isParapet: s.isParapetOrRailing });
        }
      }
      prevVid = nextVid;
    }
  }

  interface HalfEdge {
    id: number;
    u: number;
    v: number;
    twin: number;
    angle: number;
    isParapet: boolean;
    next: number;
    visited: boolean;
  }
  const halfEdges: HalfEdge[] = [];
  const outgoing: number[][] = Array.from({ length: vertsX.length }, () => []);

  for (const e of edgeMap.values()) {
    const dx = vertsX[e.v] - vertsX[e.u];
    const dy = vertsY[e.v] - vertsY[e.u];
    const lenSq = dx * dx + dy * dy;
    if (lenSq <= epsSq * 0.25) continue;

    const idA = halfEdges.length;
    const idB = idA + 1;
    halfEdges.push({
      id: idA,
      u: e.u,
      v: e.v,
      twin: idB,
      angle: Math.atan2(dy, dx),
      isParapet: e.isParapet,
      next: -1,
      visited: false,
    });
    halfEdges.push({
      id: idB,
      u: e.v,
      v: e.u,
      twin: idA,
      angle: Math.atan2(-dy, -dx),
      isParapet: e.isParapet,
      next: -1,
      visited: false,
    });
    outgoing[e.u].push(idA);
    outgoing[e.v].push(idB);
  }

  // Sort outgoing half-edges CCW around each vertex and link DCEL `next` pointers
  const posInOutgoing = new Int32Array(halfEdges.length);
  for (let vid = 0; vid < outgoing.length; vid++) {
    const list = outgoing[vid];
    if (list.length === 0) continue;
    list.sort((a, b) => halfEdges[a].angle - halfEdges[b].angle);
    for (let idx = 0; idx < list.length; idx++) {
      posInOutgoing[list[idx]] = idx;
    }
  }

  for (const he of halfEdges) {
    const outV = outgoing[he.v];
    if (outV.length === 0) continue;
    const twinPos = posInOutgoing[he.twin];
    const nextIdx = (twinPos - 1 + outV.length) % outV.length;
    he.next = outV[nextIdx];
  }

  // 4) Walk minimal CCW bounded cycles
  const faces: PolygonizedFace[] = [];
  for (let startId = 0; startId < halfEdges.length; startId++) {
    if (halfEdges[startId].visited) continue;
    const cycle: HalfEdge[] = [];
    let cur = startId;
    let steps = 0;
    let closed = true;
    while (!halfEdges[cur].visited) {
      halfEdges[cur].visited = true;
      cycle.push(halfEdges[cur]);
      cur = halfEdges[cur].next;
      if (cur < 0 || ++steps > 6000) {
        closed = false;
        break;
      }
      if (cur === startId) break;
    }
    if (!closed || cur !== startId || cycle.length < 3) continue;

    let signedArea = 0;
    let perimWorld = 0;
    let parapetWorld = 0;
    const rawPts: [number, number][] = [];

    for (const he of cycle) {
      const x1 = vertsX[he.u];
      const y1 = vertsY[he.u];
      const x2 = vertsX[he.v];
      const y2 = vertsY[he.v];
      signedArea += x1 * y2 - x2 * y1;
      const segLen = Math.hypot(x2 - x1, y2 - y1);
      perimWorld += segLen;
      if (he.isParapet) parapetWorld += segLen;
      rawPts.push([x1, y1]);
    }
    signedArea *= 0.5;
    if (signedArea <= 0) continue; // Discard unbounded outer face & island CW boundaries

    const areaM2 = signedArea * scaleToM * scaleToM;
    const perimM = perimWorld * scaleToM;
    if (areaM2 < 0.9 || areaM2 > 1800) continue;
    if (areaM2 / Math.max(perimM, 1e-4) < 0.14) continue; // Reject 115/230mm wall ribbon cavities

    const pts = simplifyClosedPoly(rawPts);
    const bbox = bboxOfPoints(pts);
    const wM = (bbox.width || 0) * scaleToM;
    const hM = (bbox.height || 0) * scaleToM;
    if (Math.min(wM, hM) < 0.45) continue;

    faces.push({
      pts,
      areaM2,
      perimM,
      parapetLengthM: parapetWorld * scaleToM,
      bbox,
    });
  }

  return faces;
}

// Bridge unobstructed 0.15-1.95m T-junction doorway gaps around STORE labels that leaked into parent rooms
function closeLeakedStorePockets(
  usableFaces: PolygonizedFace[],
  texts: any[],
  barrierSegs: DcelSegInput[],
  scaleToM: number
): DcelSegInput[] {
  const s = Math.max(scaleToM, 1e-5);
  const leakedStores: [number, number][] = [];
  for (const t of texts) {
    if (!/^stores?$/i.test(stripDxfMtext(String(t?.text || '')))) continue;
    const tx = Number(t.x);
    const ty = Number(t.y);
    if (!Number.isFinite(tx) || !Number.isFinite(ty)) continue;
    const host = usableFaces.find((f) => pointInPoly(tx, ty, f.pts));
    if (host && host.areaM2 > 6.0) leakedStores.push([tx, ty]);
  }
  if (leakedStores.length === 0) return [];

  const winW = 3.4 / s;
  const maxStoreEndpointDist = 2.2 / s;
  const minHit = 0.15 / s;
  const maxHit = 1.95 / s;
  const epsCont = 0.03 / s;
  const added: DcelSegInput[] = [];

  for (const [tx, ty] of leakedStores) {
    const localSegs = barrierSegs.filter(
      (b) =>
        Math.max(b.x1, b.x2) >= tx - winW &&
        Math.min(b.x1, b.x2) <= tx + winW &&
        Math.max(b.y1, b.y2) >= ty - winW &&
        Math.min(b.y1, b.y2) <= ty + winW
    );
    const candidates: { seg: DcelSegInput; distM: number }[] = [];
    for (const seg of localSegs) {
      if (!seg.isWallEdge) continue;
      const dx = seg.x2 - seg.x1;
      const dy = seg.y2 - seg.y1;
      const len = Math.hypot(dx, dy);
      if (len * s < 0.08) continue;
      if (Math.abs(dx) / len < 0.985 && Math.abs(dy) / len < 0.985) continue;

      const ends: [number, number, number, number][] = [
        [seg.x1, seg.y1, -dx / len, -dy / len],
        [seg.x2, seg.y2, dx / len, dy / len],
      ];
      for (const [px, py, ux, uy] of ends) {
        if (Math.hypot(px - tx, py - ty) > maxStoreEndpointDist) continue;
        // Skip if seg already continues past P in the outward +u direction
        const hasContinuation = localSegs.some((o) => {
          if (o === seg) return false;
          for (const [qx, qy] of [
            [o.x1, o.y1],
            [o.x2, o.y2],
          ]) {
            const proj = (qx - px) * ux + (qy - py) * uy;
            const perp = Math.abs((qx - px) * -uy + (qy - py) * ux);
            if (proj > epsCont && proj <= minHit && perp <= epsCont) return true;
          }
          return false;
        });
        if (hasContinuation) continue;

        let bestT = Infinity;
        for (const o of localSegs) {
          if (o === seg) continue;
          const ox = o.x2 - o.x1;
          const oy = o.y2 - o.y1;
          const oLen = Math.hypot(ox, oy);
          if (oLen < 1e-6) continue;
          const denom = ux * oy - uy * ox;
          if (Math.abs(denom / oLen) < 0.35) continue;
          const rx = o.x1 - px;
          const ry = o.y1 - py;
          const t = (rx * oy - ry * ox) / denom;
          const v = (rx * uy - ry * ux) / denom;
          const vTol = (0.02 / s) / oLen;
          if (t >= minHit && t <= maxHit && v >= -vTol && v <= 1 + vTol && t < bestT) {
            bestT = t;
          }
        }
        if (!Number.isFinite(bestT)) continue;
        const qx = px + ux * bestT;
        const qy = py + uy * bestT;
        const distM = Math.hypot((px + qx) * 0.5 - tx, (py + qy) * 0.5 - ty) * s;
        if (distM <= 1.8) {
          candidates.push({
            seg: { x1: px, y1: py, x2: qx, y2: qy, isParapetOrRailing: false, isWallEdge: true },
            distM,
          });
        }
      }
    }

    candidates.sort((a, b) => a.distM - b.distM);
    for (const c of candidates) {
      const testFaces = buildDcelFaces([...localSegs, c.seg], scaleToM);
      if (testFaces.some((f) => f.areaM2 >= 0.9 && f.areaM2 <= 5.5 && pointInPoly(tx, ty, f.pts))) {
        added.push(c.seg);
        break;
      }
    }
  }
  return added;
}

function polygonizePlanarRooms(
  rawData: any,
  scaleToM: number,
  box: WorldBBox | null | undefined,
  roleByLayer: Map<string, string>,
  fence: TitleBlockFence,
  texts: any[],
  openings: OpeningDefinition[]
): { rooms: RoomDefinition[]; excludedVoids: ExcludedVoidPolygon[] } {
  const barrierSegs: DcelSegInput[] = [];
  const wallSegsForBridging: { x1: number; y1: number; x2: number; y2: number }[] = [];
  const doorMidpoints: [number, number][] = [];
  const colPolys = extractColumnPolygons(rawData, scaleToM, box, fence);

  const pushSeg = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    isParapetOrRailing: boolean,
    isWallEdge: boolean
  ) => {
    if (!inBox(x1, y1, box) && !inBox(x2, y2, box)) return;
    const mx = (x1 + x2) * 0.5;
    const my = (y1 + y2) * 0.5;
    if (isPointInExcludedZones(mx, my, fence)) return;
    if (Math.hypot(x2 - x1, y2 - y1) * scaleToM < 0.02) return;
    barrierSegs.push({ x1, y1, x2, y2, isParapetOrRailing, isWallEdge });
    if (isWallEdge) wallSegsForBridging.push({ x1, y1, x2, y2 });
  };

  for (const l of rawData?.lines || []) {
    if (!l.start || !l.end) continue;
    const lay = String(l.layer || '0');
    const upper = lay.toUpperCase();
    if (/(SUNK|PROJECTION|PROJECTINO|PROJ\.TEXT|PIPE|STAIR|DIM|TEXT|ANNO|TITEL|TITLE|LOGO)/i.test(upper)) {
      continue;
    }
    const role = roleByLayer.get(lay) || inferLayerRole(lay, 'architectural');
    const isWall = role === 'wall' || role === 'ext_wall' || role === 'int_wall';
    const isPara = role === 'parapet' || role === 'railing';
    const isOpeningBarrier =
      role === 'window' ||
      role === 'door' ||
      /^(OPEN|DOOR\s*&\s*WIN\.?)$/i.test(lay.trim());
    const isLayer0Outline =
      lay === '0' && Math.hypot(l.end[0] - l.start[0], l.end[1] - l.start[1]) * scaleToM >= 0.45;
    if (!isWall && !isPara && !isOpeningBarrier && !isLayer0Outline) continue;
    pushSeg(l.start[0], l.start[1], l.end[0], l.end[1], isPara, isWall);
    if (role === 'door') {
      const mx = (l.start[0] + l.end[0]) * 0.5;
      const my = (l.start[1] + l.end[1]) * 0.5;
      if (inBox(mx, my, box) && !isPointInExcludedZones(mx, my, fence)) {
        doorMidpoints.push([mx, my]);
      }
    }
  }

  for (const pl of rawData?.polylines || []) {
    const pts = pl.points;
    if (!pts || pts.length < 2) continue;
    if (isPolyExcludedByFence(pts, fence, scaleToM)) continue;
    const lay = String(pl.layer || '0');
    const upper = lay.toUpperCase();
    if (/(SUNK|PROJECTION|PROJECTINO|PROJ\.TEXT|PIPE|STAIR|DIM|TEXT|ANNO|TITEL|TITLE|LOGO)/i.test(upper)) {
      continue;
    }
    const role = roleByLayer.get(lay) || inferLayerRole(lay, 'architectural');
    const isWall = role === 'wall' || role === 'ext_wall' || role === 'int_wall';
    const isPara = role === 'parapet' || role === 'railing';
    const isCol = COLUMN_LAYER_RE.test(lay);
    const isOpeningBarrier =
      role === 'window' ||
      role === 'door' ||
      /^(OPEN|DOOR\s*&\s*WIN\.?)$/i.test(lay.trim());
    const isLayer0Outline =
      lay === '0' && polyLengthWorld(pts, Boolean(pl.closed)) * scaleToM >= 2.0;
    if (!isWall && !isPara && !isCol && !isOpeningBarrier && !isLayer0Outline) continue;

    const count = pl.closed ? pts.length : pts.length - 1;
    for (let i = 0; i < count; i++) {
      const p1 = pts[i];
      const p2 = pts[(i + 1) % pts.length];
      pushSeg(p1[0], p1[1], p2[0], p2[1], isPara, isWall);
    }
  }

  // Bridge detected Stage 3 doorway / sliding-door / cased-opening spans across wall jambs
  const extWorld = 0.06 / Math.max(scaleToM, 1e-5);
  for (const op of openings) {
    if (op.type !== 'door' && op.type !== 'sliding_door' && op.type !== 'opening') continue;
    for (const inst of op.instances || []) {
      const bw = inst.bbox.max_x - inst.bbox.min_x;
      const bh = inst.bbox.max_y - inst.bbox.min_y;
      const cx = inst.center[0];
      const cy = inst.center[1];
      // Door leaf/arc bbox is ~W×W; try both axes? Better: leave exact doorway bridging to bridgeWallEndGaps
      // EXCEPT non-swing openings (`sliding_door` / `opening`) have elongated directional frames
      if (op.type === 'sliding_door' || op.type === 'opening') {
        if (bw >= bh) {
          pushSeg(inst.bbox.min_x - extWorld, cy, inst.bbox.max_x + extWorld, cy, false, false);
        } else {
          pushSeg(cx, inst.bbox.min_y - extWorld, cx, inst.bbox.max_y + extWorld, false, false);
        }
      }
    }
  }

  // Collinear wall-end bridging (0.55-3.85 m across doorways & cased open archways)
  const bridges = bridgeWallEndGaps(wallSegsForBridging, scaleToM, barrierSegs);
  for (const br of bridges) barrierSegs.push(br);

  const computeUsableFaces = (segs: DcelSegInput[]): PolygonizedFace[] => {
    const rawFaces = buildDcelFaces(segs, scaleToM);
    if (rawFaces.length === 0) return [];
    const nonColFaces = rawFaces.filter((f) => {
      const cx = (f.bbox.min_x + f.bbox.max_x) * 0.5;
      const cy = (f.bbox.min_y + f.bbox.max_y) * 0.5;
      return !colPolys.some((c) => pointInPoly(cx, cy, c.pts));
    });
    const out: PolygonizedFace[] = [];
    const sorted = [...nonColFaces].sort((a, b) => a.areaM2 - b.areaM2);
    for (const f of sorted) {
      let childAreaSum = 0;
      let childCount = 0;
      for (const prev of out) {
        if (prev.areaM2 >= f.areaM2 * 0.92) continue;
        const pcx = (prev.bbox.min_x + prev.bbox.max_x) * 0.5;
        const pcy = (prev.bbox.min_y + prev.bbox.max_y) * 0.5;
        if (pointInPoly(pcx, pcy, f.pts)) {
          childAreaSum += prev.areaM2;
          childCount++;
        }
      }
      if (childCount >= 2 && childAreaSum >= f.areaM2 * 0.55) continue;
      out.push(f);
    }
    return out;
  };

  let usableFaces = computeUsableFaces(barrierSegs);
  if (usableFaces.length === 0) return { rooms: [], excludedVoids: [] };

  const storeBridges = closeLeakedStorePockets(usableFaces, texts, barrierSegs, scaleToM);
  if (storeBridges.length > 0) {
    for (const sb of storeBridges) barrierSegs.push(sb);
    usableFaces = computeUsableFaces(barrierSegs);
  }

  // Collect diagonal X-cross lines for Cutout void detection + Stair segments
  const diagSegs: { x1: number; y1: number; x2: number; y2: number; mx: number; my: number }[] = [];
  const stairSegCenters: [number, number][] = [];
  for (const l of rawData?.lines || []) {
    if (!l.start || !l.end) continue;
    if (!inBox(l.start[0], l.start[1], box) && !inBox(l.end[0], l.end[1], box)) continue;
    const lay = String(l.layer || '0').toUpperCase();
    if (/STAIR/.test(lay)) {
      stairSegCenters.push([(l.start[0] + l.end[0]) * 0.5, (l.start[1] + l.end[1]) * 0.5]);
    }
    if (/(DIM|TITEL|TITLE|TEXT|ANNO)/.test(lay)) continue;
    const dx = Math.abs(l.end[0] - l.start[0]);
    const dy = Math.abs(l.end[1] - l.start[1]);
    const len = Math.hypot(dx, dy);
    if (len * scaleToM >= 0.5 && dx > 0.25 * len && dy > 0.25 * len) {
      diagSegs.push({
        x1: l.start[0],
        y1: l.start[1],
        x2: l.end[0],
        y2: l.end[1],
        mx: (l.start[0] + l.end[0]) * 0.5,
        my: (l.start[1] + l.end[1]) * 0.5,
      });
    }
  }

  // Stage 4b: Separate Lift / Cutout voids from usable rooms
  const excludedVoids: ExcludedVoidPolygon[] = [];
  const candidateFaces: PolygonizedFace[] = [];
  for (const f of usableFaces) {
    const insideTexts = texts.filter((t: any) => pointInPoly(t.x, t.y, f.pts));
    const hasLift = insideTexts.some((t: any) =>
      /\blift\b/i.test(stripDxfMtext(String(t.text || '')))
    );
    const hasCutoutText = insideTexts.some((t: any) =>
      /\bcut\s*out\b/i.test(stripDxfMtext(String(t.text || '')))
    );
    const insideDiags = diagSegs.filter((d) => pointInPoly(d.mx, d.my, f.pts));
    let hasXCross = false;
    for (let i = 0; i < insideDiags.length && !hasXCross; i++) {
      for (let j = i + 1; j < insideDiags.length; j++) {
        const a = insideDiags[i];
        const b = insideDiags[j];
        const s1 = Math.sign((a.x2 - a.x1) * (a.y2 - a.y1));
        const s2 = Math.sign((b.x2 - b.x1) * (b.y2 - b.y1));
        if (s1 !== 0 && s2 !== 0 && s1 !== s2) {
          hasXCross = true;
          break;
        }
      }
    }

    if (hasLift || hasCutoutText || hasXCross) {
      excludedVoids.push({
        label: hasLift ? 'LIFT' : 'CUTOUT',
        kind: hasLift ? 'lift' : 'cutout',
        areaM2: Math.round(f.areaM2 * 100) / 100,
        boundaryPolygon: f.pts,
        bbox: f.bbox,
      });
      continue;
    }

    // Stage 4c: Subtract interior S-COL columns cleanly as polygon holes
    const interiorCols = colPolys.filter(
      (c) => c.areaM2 < f.areaM2 * 0.45 && pointInPoly(c.cx, c.cy, f.pts)
    );
    if (interiorCols.length > 0) {
      const colArea = interiorCols.reduce((a, c) => a + c.areaM2, 0);
      f.areaM2 = Math.max(0.5, f.areaM2 - colArea);
      f.holes = interiorCols.map((c) => c.pts);
    }
    candidateFaces.push(f);
  }

  // Stage 5: Spatial Label Binding
  interface BoundRoom {
    face: PolygonizedFace;
    name: string;
    finish: RoomDefinition['floorFinish'];
    sourceLayer: string;
    aspect: number;
    isParapetEnclosed: boolean;
    labeledByText: boolean;
  }

  const bound: (BoundRoom | null)[] = new Array(candidateFaces.length).fill(null);

  for (let i = 0; i < candidateFaces.length; i++) {
    const f = candidateFaces[i];
    const wM = (f.bbox.width || 0) * scaleToM;
    const hM = (f.bbox.height || 0) * scaleToM;
    const aspect = Math.min(wM, hM) / Math.max(wM, hM, 1e-4);
    const cx = (f.bbox.min_x + f.bbox.max_x) * 0.5;
    const cy = (f.bbox.min_y + f.bbox.max_y) * 0.5;

    const insideTexts = texts.filter((t: any) => pointInPoly(t.x, t.y, f.pts));
    const roomNameHits = insideTexts
      .map((t: any) => {
        const cleaned = stripDxfMtext(String(t.text || ''));
        if (!cleaned || cleaned.length < 2 || cleaned.length > 72) return null;
        if (
          /(schedule|note|detail|section|elevation|scale|\bdrawing\s*(?:no|number|list|title)\b|projection|parapet|railing|sunk|beam\b)/i.test(
            cleaned
          )
        ) {
          return null;
        }
        if (!ROOM_NAME_RE.test(cleaned)) return null;
        const firstLine = cleaned.split('\n')[0] || cleaned;
        const name =
          firstLine
            .replace(/(\d+\s*['’"”xX×*].*)/, '')
            .replace(/[_-]+/g, ' ')
            .trim() || firstLine;
        const dist = Math.hypot(t.x - cx, t.y - cy);
        return { name, layer: String(t.layer || '0'), dist };
      })
      .filter(Boolean) as { name: string; layer: string; dist: number }[];

    let roomName = '';
    let sourceLayer = 'WALL';
    let labeledByText = false;

    if (roomNameHits.length > 0) {
      // Group identical labels inside one connected face (e.g. 4x H.P PARKING vs 2x FOYER), preferring highest frequency then centroid proximity
      const grouped = new Map<string, { count: number; minDist: number; layer: string; name: string }>();
      for (const h of roomNameHits) {
        const key = h.name.toUpperCase();
        const prev = grouped.get(key);
        if (prev) {
          prev.count++;
          if (h.dist < prev.minDist) {
            prev.minDist = h.dist;
            prev.layer = h.layer;
          }
        } else {
          grouped.set(key, { count: 1, minDist: h.dist, layer: h.layer, name: h.name });
        }
      }
      const ranked = Array.from(grouped.values()).sort((a, b) => {
        if (f.areaM2 >= 80) {
          const ap = /parking|stilt|hall|living/i.test(a.name) ? 1 : 0;
          const bp = /parking|stilt|hall|living/i.test(b.name) ? 1 : 0;
          if (ap !== bp) return bp - ap;
        }
        return b.count - a.count || a.minDist - b.minDist;
      });
      roomName = ranked[0].name;
      sourceLayer = ranked[0].layer;
      labeledByText = true;
    } else {
      const hasUpDn = insideTexts.some((t: any) =>
        /^(UP|DN|DOWN|STAIR(CASE)?)$/i.test(stripDxfMtext(String(t.text || '')))
      );
      const stairLinesInside = stairSegCenters.filter(([sx, sy]) =>
        pointInPoly(sx, sy, f.pts)
      ).length;
      if ((hasUpDn || stairLinesInside >= 4) && f.areaM2 >= 4.0) {
        roomName = 'STAIRCASE';
        sourceLayer = 'STAIR';
        labeledByText = true;
      } else {
        const shopHit = insideTexts.find((t: any) => {
          const lay = String(t.layer || '').toUpperCase();
          if (/(STAIR|DIM|TITEL|TITLE|DOOR)/.test(lay)) return false;
          return /^[1-9]\d?$/.test(stripDxfMtext(String(t.text || '')));
        });
        if (shopHit) {
          roomName = `SHOP ${stripDxfMtext(String(shopHit.text || ''))}`;
          sourceLayer = String(shopHit.layer || '0');
          labeledByText = true;
        }
      }
    }

    if (roomName) {
      const parapetFrac = f.parapetLengthM / Math.max(f.perimM, 1e-4);
      const isParapetEnclosed =
        parapetFrac >= 0.25 || /\b(balcony|terrace|verandah|sit\s*out)\b/i.test(roomName);
      const finish: RoomDefinition['floorFinish'] = /master\s*bed|lounge/i.test(roomName)
        ? 'wooden'
        : /parking|stilt/i.test(roomName)
          ? 'concrete'
          : /lobby|foyer|stair|porch|shop/i.test(roomName)
            ? 'granite'
            : isParapetEnclosed
              ? 'concrete'
              : 'vitrified_tile';
      bound[i] = {
        face: f,
        name: roomName,
        finish,
        sourceLayer,
        aspect,
        isParapetEnclosed,
        labeledByText,
      };
    }
  }

  // Compute padded structural S-COL footprint to discard unlabelled plot setback / perimeter strips
  let structColBox: WorldBBox | null = null;
  if (colPolys.length >= 4) {
    const colPadWorld = 1.85 / Math.max(scaleToM, 1e-5);
    let min_x = Infinity;
    let min_y = Infinity;
    let max_x = -Infinity;
    let max_y = -Infinity;
    for (const c of colPolys) {
      for (const p of c.pts) {
        if (p[0] < min_x) min_x = p[0];
        if (p[1] < min_y) min_y = p[1];
        if (p[0] > max_x) max_x = p[0];
        if (p[1] > max_y) max_y = p[1];
      }
    }
    structColBox = {
      min_x: min_x - colPadWorld,
      min_y: min_y - colPadWorld,
      max_x: max_x + colPadWorld,
      max_y: max_y + colPadWorld,
    };
  }

  // Typical-flat symmetry matching (±12% area & ±15% aspect ratio) for unlabeled repeats
  const doorTolSq = (0.2 / Math.max(scaleToM, 1e-5)) ** 2;
  const faceHasDoor = (pts: [number, number][]): boolean => {
    if (doorMidpoints.length === 0) return true;
    const n = pts.length;
    for (const [dx, dy] of doorMidpoints) {
      for (let k = 0; k < n; k++) {
        const p1 = pts[k];
        const p2 = pts[(k + 1) % n];
        if (pointSegDistSq(dx, dy, p1[0], p1[1], p2[0], p2[1]) <= doorTolSq) return true;
      }
    }
    return false;
  };

  const labeledRefs = bound.filter((b): b is BoundRoom => b !== null && b.labeledByText);
  let fallbackCounter = 1;
  for (let i = 0; i < candidateFaces.length; i++) {
    if (bound[i]) continue;
    const f = candidateFaces[i];
    if (f.areaM2 < 1.15) continue;
    const wM = (f.bbox.width || 0) * scaleToM;
    const hM = (f.bbox.height || 0) * scaleToM;
    const minSideM = Math.min(wM, hM);
    const aspect = minSideM / Math.max(wM, hM, 1e-4);
    const hasDoor = faceHasDoor(f.pts);

    let bestRef: BoundRoom | null = null;
    let bestErr = Infinity;
    for (const ref of labeledRefs) {
      if (/staircase/i.test(ref.name)) continue;
      // Never match an un-parapeted interior face to a BALCONY
      if (/\b(balcony|terrace|verandah)\b/i.test(ref.name) && f.parapetLengthM < 0.3) continue;
      // Never match an inaccessible door-less exterior plumbing shaft to a TOILET
      if (doorMidpoints.length > 0 && /\b(toilet|bath|wc)\b/i.test(ref.name) && !hasDoor) continue;
      const areaErr = Math.abs(f.areaM2 - ref.face.areaM2) / Math.max(ref.face.areaM2, 0.5);
      const aspErr = Math.abs(aspect - ref.aspect) / Math.max(ref.aspect, 0.15);
      if (areaErr <= 0.12 && aspErr <= 0.15) {
        const err = areaErr + aspErr * 0.5;
        if (err < bestErr) {
          bestErr = err;
          bestRef = ref;
        }
      }
    }

    const cx = (f.bbox.min_x + f.bbox.max_x) * 0.5;
    const cy = (f.bbox.min_y + f.bbox.max_y) * 0.5;
    // Drop exterior plot setback polygons ('0' layer site boundaries outside S-COL) & narrow overhang gaps
    if (!bestRef && structColBox && !inBox(cx, cy, structColBox)) {
      continue;
    }
    if (!bestRef && (minSideM <= 0.72 || f.areaM2 < 1.8 || (doorMidpoints.length > 0 && !hasDoor && f.areaM2 < 4.5))) {
      continue;
    }

    const name = bestRef ? bestRef.name : `Enclosed Room ${fallbackCounter++}`;
    const parapetFrac = f.parapetLengthM / Math.max(f.perimM, 1e-4);
    const isParapetEnclosed =
      parapetFrac >= 0.25 || /\b(balcony|terrace|verandah|sit\s*out)\b/i.test(name);
    const finish: RoomDefinition['floorFinish'] = bestRef
      ? bestRef.finish
      : isParapetEnclosed
        ? 'concrete'
        : 'vitrified_tile';
    bound[i] = {
      face: f,
      name,
      finish,
      sourceLayer: bestRef ? bestRef.sourceLayer : 'WALL',
      aspect,
      isParapetEnclosed,
      labeledByText: Boolean(bestRef),
    };
  }

  const rooms: RoomDefinition[] = [];
  for (let i = 0; i < bound.length; i++) {
    const b = bound[i];
    if (!b) continue;
    const f = b.face;
    const areaM2 = Math.round(f.areaM2 * 100) / 100;
    const perimeterM = Math.round(f.perimM * 100) / 100;
    const widthM = Math.round(Math.abs((f.bbox.max_x - f.bbox.min_x) * scaleToM) * 100) / 100;
    const lengthM = Math.round(Math.abs((f.bbox.max_y - f.bbox.min_y) * scaleToM) * 100) / 100;
    const parapetLengthM =
      f.parapetLengthM >= 0.3 ? Math.round(f.parapetLengthM * 100) / 100 : undefined;

    rooms.push({
      id: `rm_${rooms.length + 1}_${i}`,
      name: b.name,
      areaM2,
      perimeterM,
      widthM,
      lengthM,
      floorFinish: b.finish,
      included: true,
      derivationMethod: 'wall_enclosure',
      dimensionText: b.isParapetEnclosed
        ? `Parapet Balcony (${areaM2} m² · ${parapetLengthM ?? 0}m parapet)`
        : `Planar Enclosure (${widthM.toFixed(2)}m × ${lengthM.toFixed(2)}m)`,
      sourceLayer: b.sourceLayer,
      isVerified: true,
      bbox: f.bbox,
      boundaryPolygon: f.pts,
      holes: f.holes,
      parapetLengthM,
      isParapetEnclosed: b.isParapetEnclosed,
    });
  }

  return { rooms, excludedVoids };
}

export function inferArchitecturalFromCad(
  rawData: any,
  box?: WorldBBox | null,
  roleOverrides: Record<string, string> = {},
  options?: { forceFloorPlan?: boolean }
): ArchInferenceResult {
  const scaleToM = Number(rawData?.scale_to_m) || 1.0;
  const fence = detectTitleBlockZones(rawData, box);
  const view = classifySheetViewType(rawData, box, fence);

  if (view.viewType !== 'floor_plan' && !options?.forceFloorPlan) {
    const heightSummary =
      view.viewType === 'vertical_section' && (view.inferredPlinthHeightM || view.inferredFloorHeightM)
        ? ` (${[
          view.inferredPlinthHeightM ? `Plinth ${view.inferredPlinthHeightM.toFixed(2)}m` : null,
          view.inferredFloorHeightM ? `Storey ${view.inferredFloorHeightM.toFixed(2)}m` : null,
        ]
          .filter(Boolean)
          .join(' · ')})`
        : '';
    return {
      rooms: [],
      openings: [],
      paramPatch: {
        extWallLengthM: 0,
        intWallLengthM: 0,
        parapetWallLengthM: 0,
        railingLengthM: 0,
        ...(view.inferredFloorHeightM ? { floorHeightM: view.inferredFloorHeightM } : {}),
      },
      summaryNote: `${view.reason}${heightSummary} — floor/wall QTO disabled`,
      viewType: view.viewType,
      viewReason: view.reason,
      sectionDatums: view.sectionDatums,
      inferredFloorHeightM: view.inferredFloorHeightM,
      inferredPlinthHeightM: view.inferredPlinthHeightM,
      inferredBeamDepthM: view.inferredBeamDepthM,
      excludedTitleZones: fence.excludedZones,
      excludedVoids: [],
      wallSegments: [],
      columnFootprints: [],
      columns: [],
      sunkSlabs: [],
      projections: [],
      staircases: [],
    };
  }

  const layerStats = analyzeCadLayers(rawData, 'architectural', box, roleOverrides, fence);
  const roleByLayer = new Map(layerStats.map((l) => [l.name, l.inferredRole]));
  const floorHeightM = view.inferredFloorHeightM || 3.0;

  // 1) Parallel-ribbon wall pairing, measured thickness split, column deduction & railing vs parapet split
  const columns = extractRccColumns(rawData, scaleToM, box, fence, floorHeightM);
  const padWorld = 0.01 / Math.max(scaleToM, 1e-5);
  const columnFootprints: WorldBBox[] = columns.map((c) => ({
    min_x: c.bbox.min_x - padWorld,
    min_y: c.bbox.min_y - padWorld,
    max_x: c.bbox.max_x + padWorld,
    max_y: c.bbox.max_y + padWorld,
  }));
  const ribbon = pairParallelWallRibbons(
    rawData,
    scaleToM,
    box,
    roleByLayer,
    fence,
    columnFootprints
  );
  let extWallLengthM = ribbon.extWallLengthM;
  let intWallLengthM = ribbon.intWallLengthM;
  let parapetWallLengthM = ribbon.parapetWallLengthM;
  const railingLengthM = ribbon.railingLengthM;

  const texts = (rawData?.texts || []).filter(
    (t: any) => t.text && inBox(t.x, t.y, box) && !isPointInExcludedZones(t.x, t.y, fence)
  );

  const hasRccFrame =
    columnFootprints.length > 0 ||
    layerStats.some((st) => /(S-BEAM|RCC-BEAM|BEAM|S-COL|RCC-COL)/i.test(st.name));
  const clearWallHeightM = Math.max(
    0.5,
    (view.inferredFloorHeightM || 3.0) - (hasRccFrame ? 0.45 : 0)
  );

  // 2) Geometric Opening Detector (Doors, Windows, Vents, Sliders, Cased Openings) + General Notes Binder
  const openings: OpeningDefinition[] = detectGeometricOpenings(
    rawData,
    scaleToM,
    box,
    roleByLayer,
    fence,
    texts,
    clearWallHeightM
  );

  // 3) Planar Half-Edge (DCEL) Room Polygonization, Void Exclusion & Spatial Label Binding
  const dcelResult = polygonizePlanarRooms(
    rawData,
    scaleToM,
    box,
    roleByLayer,
    fence,
    texts,
    openings
  );

  const rooms: RoomDefinition[] = [...dcelResult.rooms];
  const excludedVoids: ExcludedVoidPolygon[] = dcelResult.excludedVoids;

  // Fallback for synthetic text-only / pre-drawn closed polyline plans with no enclosed wall barriers
  if (rooms.length === 0 && excludedVoids.length === 0) {
    const closedRoomPolys: {
      pts: number[][];
      areaM2: number;
      perimM: number;
      layer: string;
      bbox: WorldBBox;
    }[] = [];

    for (const pl of rawData?.polylines || []) {
      if (!pl.points || pl.points.length < 4) continue;
      if (!pl.points.some((p: number[]) => inBox(p[0], p[1], box))) continue;
      if (isPolyExcludedByFence(pl.points, fence, scaleToM)) continue;
      if (/(SUNK|TITEL|TITLE|COL|ANNO|DIM|TEXT|PROJ)/i.test(String(pl.layer || ''))) continue;
      const plRole = roleOverrides[pl.layer || '0'] || inferLayerRole(pl.layer || '0', 'architectural');
      if (plRole === 'annotation') continue;
      const isClosed =
        pl.closed ||
        Math.hypot(
          pl.points[0][0] - pl.points[pl.points.length - 1][0],
          pl.points[0][1] - pl.points[pl.points.length - 1][1]
        ) *
        scaleToM <
        0.25;
      if (!isClosed) continue;
      const areaM2 = polyAreaWorld(pl.points) * scaleToM * scaleToM;
      if (areaM2 < 1.2 || areaM2 > 420) continue;
      const perimM = polyLengthWorld(pl.points, true) * scaleToM;
      const xs = pl.points.map((p: number[]) => p[0]);
      const ys = pl.points.map((p: number[]) => p[1]);
      closedRoomPolys.push({
        pts: pl.points,
        areaM2,
        perimM,
        layer: pl.layer || '0',
        bbox: {
          min_x: Math.min(...xs),
          min_y: Math.min(...ys),
          max_x: Math.max(...xs),
          max_y: Math.max(...ys),
        },
      });
    }

    const seenRoomCoords: [number, number][] = [];
    for (const t of texts) {
      const cleanedText = stripDxfMtext(String(t.text || ''));
      if (cleanedText.length < 2 || cleanedText.length > 72) continue;
      if (!ROOM_NAME_RE.test(cleanedText)) continue;
      if (/\b(schedule|note|detail|section|elevation|scale|drawing|lift|cutout)\b/i.test(cleanedText)) {
        continue;
      }
      if (
        seenRoomCoords.some(
          ([rx, ry]) => Math.hypot((rx - t.x) * scaleToM, (ry - t.y) * scaleToM) < 0.95
        )
      ) {
        continue;
      }

      let parsedDims = parseDimTokenWithLabel(cleanedText);
      if (!parsedDims) {
        const candidates = texts
          .filter((other: any) => {
            if (other === t) return false;
            const otherText = stripDxfMtext(String(other.text || ''));
            const otherLayer = other.layer || '0';
            const otherRole = roleOverrides[otherLayer] || inferLayerRole(otherLayer, 'architectural');
            if (otherRole === 'door' || otherRole === 'window') return false;
            if (/\b(M?D\d*|FD\d*|SD\d*|K?W\d*|F?V\d*|C\d+|B\d+|door|window|vent)\b/i.test(otherText)) {
              return false;
            }
            if (ROOM_NAME_RE.test(otherText)) return false;
            const dxM = Math.abs(other.x - t.x) * scaleToM;
            const dyM = (other.y - t.y) * scaleToM;
            return dxM <= 2.4 && dyM >= -2.5 && dyM <= 1.2;
          })
          .map((other: any) => {
            const d = parseDimTokenWithLabel(String(other.text || ''));
            if (!d) return null;
            const distScore =
              Math.abs(other.x - t.x) * scaleToM * 1.3 + Math.abs(other.y - t.y) * scaleToM;
            return { ...d, distScore };
          })
          .filter(Boolean) as { wM: number; hM: number; label: string; distScore: number }[];
        candidates.sort((a, b) => a.distScore - b.distScore);
        if (candidates.length > 0) parsedDims = candidates[0];
      }

      const enclosingPoly = closedRoomPolys
        .filter((cp) => pointInPoly(t.x, t.y, cp.pts))
        .sort((a, b) => a.areaM2 - b.areaM2)[0];

      let areaM2 = 0;
      let perimeterM = 0;
      let widthM: number | undefined;
      let lengthM: number | undefined;
      let derivationMethod: RoomDefinition['derivationMethod'] = 'manual';
      let dimensionText: string | undefined;
      let boundaryPolygon: [number, number][] | undefined = enclosingPoly
        ? (enclosingPoly.pts as [number, number][])
        : undefined;
      let roomBbox: WorldBBox | undefined = enclosingPoly?.bbox;
      let isVerified = false;

      if (parsedDims) {
        widthM = Math.round(parsedDims.wM * 100) / 100;
        lengthM = Math.round(parsedDims.hM * 100) / 100;
        areaM2 = Math.round(parsedDims.wM * parsedDims.hM * 100) / 100;
        perimeterM = Math.round(2 * (parsedDims.wM + parsedDims.hM) * 100) / 100;
        derivationMethod = 'cad_dims';
        dimensionText = `${parsedDims.label} (${widthM.toFixed(2)}m × ${lengthM.toFixed(2)}m)`;
        isVerified = true;
        if (!roomBbox) {
          const hw = parsedDims.wM / (2 * scaleToM);
          const hh = parsedDims.hM / (2 * scaleToM);
          roomBbox = { min_x: t.x - hw, min_y: t.y - hh, max_x: t.x + hw, max_y: t.y + hh };
        }
      } else if (enclosingPoly) {
        areaM2 = Math.round(enclosingPoly.areaM2 * 100) / 100;
        perimeterM = Math.round(enclosingPoly.perimM * 100) / 100;
        widthM =
          Math.round(Math.abs(enclosingPoly.bbox.max_x - enclosingPoly.bbox.min_x) * scaleToM * 100) /
          100;
        lengthM =
          Math.round(Math.abs(enclosingPoly.bbox.max_y - enclosingPoly.bbox.min_y) * scaleToM * 100) /
          100;
        derivationMethod = 'cad_polygon';
        boundaryPolygon = enclosingPoly.pts as [number, number][];
        dimensionText = `CAD Polygon (${widthM.toFixed(2)}m × ${lengthM.toFixed(2)}m)`;
        isVerified = true;
      } else {
        const low = cleanedText.toLowerCase();
        if (/toilet|bath|wc|powder|store|pooja|puja|utility/.test(low)) {
          widthM = 1.8;
          lengthM = 2.4;
        } else if (/kitchen|balcony|foyer|study|passage|corridor/.test(low)) {
          widthM = 2.8;
          lengthM = 3.4;
        } else if (/living|dining|hall|lounge|conference/.test(low)) {
          widthM = 4.2;
          lengthM = 5.2;
        } else {
          widthM = 3.6;
          lengthM = 4.0;
        }
        areaM2 = Math.round(widthM * lengthM * 100) / 100;
        perimeterM = Math.round(2 * (widthM + lengthM) * 100) / 100;
        derivationMethod = 'manual';
        dimensionText = 'Needs CAD verification';
        isVerified = false;
        const hw = widthM / (2 * scaleToM);
        const hh = lengthM / (2 * scaleToM);
        roomBbox = { min_x: t.x - hw, min_y: t.y - hh, max_x: t.x + hw, max_y: t.y + hh };
      }

      const firstLine = cleanedText.split('\n')[0] || cleanedText;
      const cleanName =
        firstLine
          .replace(/(\d+\s*['’"”xX×*].*)/, '')
          .replace(/[_-]+/g, ' ')
          .trim() || firstLine;
      const finish = /master\s*bed|lounge/i.test(cleanName)
        ? 'wooden'
        : /lobby|foyer|stair|parking|porch/i.test(cleanName)
          ? 'granite'
          : /balcony|terrace|verandah|sit\s*out/i.test(cleanName)
            ? 'concrete'
            : 'vitrified_tile';

      seenRoomCoords.push([t.x, t.y]);
      rooms.push({
        id: `rm_${rooms.length + 1}_${Date.now().toString(36)}`,
        name: cleanName.length >= 2 ? cleanName : firstLine,
        areaM2,
        perimeterM,
        widthM,
        lengthM,
        floorFinish: finish,
        included: true,
        derivationMethod,
        dimensionText,
        sourceLayer: t.layer || '0',
        isVerified,
        bbox: roomBbox,
        boundaryPolygon,
      });
    }

    if (rooms.length === 0 && closedRoomPolys.length > 0) {
      closedRoomPolys.slice(0, 16).forEach((cp, idx) => {
        const wM = Math.round(Math.abs(cp.bbox.max_x - cp.bbox.min_x) * scaleToM * 100) / 100;
        const hM = Math.round(Math.abs(cp.bbox.max_y - cp.bbox.min_y) * scaleToM * 100) / 100;
        rooms.push({
          id: `rm_poly_${idx + 1}`,
          name: `Enclosed Space ${idx + 1}`,
          areaM2: Math.round(cp.areaM2 * 100) / 100,
          perimeterM: Math.round(cp.perimM * 100) / 100,
          widthM: wM,
          lengthM: hM,
          floorFinish: 'vitrified_tile',
          included: true,
          derivationMethod: 'cad_polygon',
          dimensionText: `CAD Polygon (${wM}m × ${hM}m)`,
          sourceLayer: cp.layer,
          isVerified: true,
          bbox: cp.bbox,
          boundaryPolygon: cp.pts as [number, number][],
        });
      });
    }
  }

  // Derive fallback wall lengths from detected rooms/bbox only if no wall segments existed
  if (extWallLengthM === 0 && intWallLengthM === 0 && !ribbon.hadWallEntities) {
    const b = box || rawData?.bbox_raw;
    if (b) {
      const bwM = Math.abs(b.max_x - b.min_x) * scaleToM;
      const bhM = Math.abs(b.max_y - b.min_y) * scaleToM;
      if (bwM > 2 && bhM > 2 && bwM < 200 && bhM < 200) {
        extWallLengthM = Math.round(2 * (bwM + bhM) * 0.75 * 10) / 10;
      }
    }
    const roomsPerim = rooms.reduce((a, r) => a + r.perimeterM, 0);
    if (roomsPerim > 0) {
      intWallLengthM = Math.round(Math.max(8, (roomsPerim - extWallLengthM) * 0.5) * 10) / 10;
    }
  }

  if (parapetWallLengthM === 0 && railingLengthM === 0) {
    const roomParapetSum = Math.round(
      rooms.reduce((a, r) => a + (r.parapetLengthM || 0), 0) * 10
    ) / 10;
    if (roomParapetSum > 0) parapetWallLengthM = roomParapetSum;
  }

  const openingNotes = parseOpeningHeightNotes(rawData, box, clearWallHeightM);
  const hasTerraceTitle = (rawData?.texts || []).some((t: any) => {
    if (!t?.text || !inBox(t.x, t.y, box)) return false;
    return /\b(terrace\s*(?:floor|working)?\s*plan|roof\s*plan|mumty\s*plan)\b/i.test(
      stripDxfMtext(String(t.text))
    );
  });
  const hasHabitableFloorRooms = rooms.some((r) =>
    /\b(living|bed\s*room|kitchen|parking|stilt|shop)\b/i.test(r.name)
  );
  const isTerraceSheet =
    !hasHabitableFloorRooms &&
    (hasTerraceTitle ||
      rooms.some((r) => /\b(open\s*terrace|terrace\s*slab|roof)\b/i.test(r.name)));

  for (const r of rooms) {
    const isStairOrCabin = /\b(stair|lift|mumty|cabin|machine|toilet|bath|wc)\b/i.test(r.name);
    if (
      /\b(open\s*terrace|terrace|roof)\b/i.test(r.name) ||
      (isTerraceSheet && !isStairOrCabin)
    ) {
      r.floorFinish = 'concrete';
      r.isParapetEnclosed = true;
      r.dimensionText =
        r.widthM && r.lengthM
          ? `Terrace Waterproofing & China Mosaic (${r.widthM}m × ${r.lengthM}m)`
          : 'Terrace Waterproofing & China Mosaic';
    }
  }

  const paramPatch: Partial<ArchitecturalParameters> = {};
  if (extWallLengthM > 0 || intWallLengthM > 0 || ribbon.hadWallEntities) {
    paramPatch.extWallLengthM = extWallLengthM;
    paramPatch.intWallLengthM = intWallLengthM;
  }
  if (ribbon.measuredExtThicknessM) paramPatch.extWallThicknessM = ribbon.measuredExtThicknessM;
  if (ribbon.measuredIntThicknessM) paramPatch.intWallThicknessM = ribbon.measuredIntThicknessM;
  if (parapetWallLengthM > 0 || railingLengthM > 0) {
    paramPatch.parapetWallLengthM = parapetWallLengthM;
    paramPatch.railingLengthM = railingLengthM;
  }
  if (openingNotes.parapetHeightM) {
    paramPatch.parapetWallHeightM = openingNotes.parapetHeightM;
  }
  if (isTerraceSheet) {
    paramPatch.beamDepthM = 0;
  } else if (hasRccFrame) {
    paramPatch.beamDepthM = 0.45;
  }

  const sunkSlabs = extractSunkenSlabs(
    rawData,
    scaleToM,
    box,
    fence,
    roleByLayer,
    rawData?.texts || []
  );
  const projections = extractChajjaProjections(rawData, scaleToM, box, fence, texts);
  const staircases = extractStaircaseCores(rawData, scaleToM, box, fence, rooms, floorHeightM);
  const enrichedVoids: ExcludedVoidPolygon[] = excludedVoids.map((v) => {
    const perimeterM = Math.round(polyLengthWorld(v.boundaryPolygon, true) * scaleToM * 100) / 100;
    return {
      ...v,
      perimeterM,
      shaftPlasterM2: Math.round(perimeterM * floorHeightM * 100) / 100,
    };
  });

  // Identify outer building-envelope perimeter walls among int_wall/ext_wall segments
  // (1 normal side inside enclosed room/void/staircase, opposite side open exterior sky)
  const enclosedPolys: [number, number][][] = [];
  for (const r of rooms) {
    if (r.boundaryPolygon && r.boundaryPolygon.length >= 3) enclosedPolys.push(r.boundaryPolygon);
  }
  for (const v of enrichedVoids) {
    if (v.boundaryPolygon && v.boundaryPolygon.length >= 3) enclosedPolys.push(v.boundaryPolygon);
  }
  const pointInEnclosed = (px: number, py: number): boolean => {
    if (enclosedPolys.some((poly) => pointInPoly(px, py, poly))) return true;
    return staircases.some(
      (sc) =>
        px >= sc.bbox.min_x && px <= sc.bbox.max_x && py >= sc.bbox.min_y && py <= sc.bbox.max_y
    );
  };
  let exteriorEnvelopeLenM = 0;
  if (enclosedPolys.length > 0) {
    const probeDists = [0.35 / Math.max(scaleToM, 1e-5), 0.75 / Math.max(scaleToM, 1e-5)];
    for (const seg of ribbon.wallSegments) {
      if (seg.kind !== 'int_wall' && seg.kind !== 'ext_wall') continue;
      const dx = seg.x2 - seg.x1;
      const dy = seg.y2 - seg.y1;
      const wLen = Math.hypot(dx, dy);
      if (wLen < 1e-6) continue;
      const nx = -dy / wLen;
      const ny = dx / wLen;
      const mx = (seg.x1 + seg.x2) * 0.5;
      const my = (seg.y1 + seg.y2) * 0.5;
      const plusIn = probeDists.some((d) => pointInEnclosed(mx + d * nx, my + d * ny));
      const minusIn = probeDists.some((d) => pointInEnclosed(mx - d * nx, my - d * ny));
      if (plusIn !== minusIn) {
        seg.isExteriorEnvelope = true;
        if (seg.kind === 'int_wall') exteriorEnvelopeLenM += seg.lengthM;
      }
    }
  }
  if (exteriorEnvelopeLenM > 0) {
    paramPatch.exteriorEnvelopeWallLengthM = Math.round(exteriorEnvelopeLenM * 10) / 10;
  }

  return {
    rooms,
    openings,
    paramPatch,
    summaryNote: `Inferred ${rooms.length} room(s), ${openings.reduce((a, o) => a + o.count, 0)} opening(s), Ext Wall ${extWallLengthM}m, Int Wall ${intWallLengthM}m${parapetWallLengthM > 0 ? `, Parapet ${parapetWallLengthM}m` : ''}${railingLengthM > 0 ? `, Railing ${railingLengthM}m` : ''}${columns.length > 0 ? `, ${columns.length} col(s)` : ''}`,
    viewType: view.viewType,
    viewReason: view.reason,
    sectionDatums: view.sectionDatums,
    inferredFloorHeightM: view.inferredFloorHeightM,
    inferredPlinthHeightM: view.inferredPlinthHeightM,
    inferredBeamDepthM: view.inferredBeamDepthM,
    excludedTitleZones: fence.excludedZones,
    excludedVoids: enrichedVoids,
    wallSegments: ribbon.wallSegments,
    columnFootprints,
    columns,
    sunkSlabs,
    projections,
    staircases,
  };
}

// ============================================================================
// 2. ELECTRICAL LAYER & SYMBOL INFERENCE
// ============================================================================
export interface ElectricalInferenceResult {
  points: (ElectricalPointItem & { sourceLayer?: string })[];
  measuredConduitM: number;
  measurementMode: MepMeasurementMode;
  paramPatch: Partial<ElectricalParameters>;
  summaryNote: string;
}

function clusterLayerSymbolCoords(
  rawData: any,
  layerName: string,
  box: WorldBBox | null | undefined,
  fence: TitleBlockFence,
  scaleToM: number,
  radiusM = 0.55
): [number, number][] {
  const s = Math.max(scaleToM, 1e-5);
  const pts: [number, number][] = [];
  const target = layerName.toUpperCase();

  for (const ln of rawData?.lines || []) {
    if (String(ln.layer || '0').toUpperCase() !== target || !ln.start || !ln.end) continue;
    const lenM = Math.hypot(ln.end[0] - ln.start[0], ln.end[1] - ln.start[1]) * s;
    if (lenM > 1.6) continue;
    const mx = (ln.start[0] + ln.end[0]) * 0.5;
    const my = (ln.start[1] + ln.end[1]) * 0.5;
    if (inBox(mx, my, box) && !isPointInExcludedZones(mx, my, fence)) pts.push([mx, my]);
  }

  for (const pl of rawData?.polylines || []) {
    if (String(pl.layer || '0').toUpperCase() !== target || !pl.points?.length) continue;
    const b = bboxOfPoints(pl.points);
    const spanM = Math.max((b.width || 0) * s, (b.height || 0) * s);
    if (spanM > 1.6) continue;
    const cx = (b.min_x + b.max_x) * 0.5;
    const cy = (b.min_y + b.max_y) * 0.5;
    if (inBox(cx, cy, box) && !isPointInExcludedZones(cx, cy, fence)) pts.push([cx, cy]);
  }

  for (const ac of rawData?.arcs_circles || []) {
    if (String(ac.layer || '0').toUpperCase() !== target || !ac.center) continue;
    if ((Number(ac.radius) || 0) * s > 1.0) continue;
    const [cx, cy] = ac.center;
    if (inBox(cx, cy, box) && !isPointInExcludedZones(cx, cy, fence)) pts.push([cx, cy]);
  }

  for (const h of rawData?.hatches || []) {
    if (String(h.layer || '0').toUpperCase() !== target || !h.points?.length) continue;
    const b = bboxOfPoints(h.points);
    const spanM = Math.max((b.width || 0) * s, (b.height || 0) * s);
    if (spanM > 1.8) continue;
    const cx = (b.min_x + b.max_x) * 0.5;
    const cy = (b.min_y + b.max_y) * 0.5;
    if (inBox(cx, cy, box) && !isPointInExcludedZones(cx, cy, fence)) pts.push([cx, cy]);
  }

  const rWorld = radiusM / s;
  const clusters: { x: number; y: number; n: number }[] = [];
  for (const [px, py] of pts) {
    let hit = false;
    for (const c of clusters) {
      if (Math.hypot(px - c.x, py - c.y) <= rWorld) {
        const nextN = c.n + 1;
        c.x = (c.x * c.n + px) / nextN;
        c.y = (c.y * c.n + py) / nextN;
        c.n = nextN;
        hit = true;
        break;
      }
    }
    if (!hit) clusters.push({ x: px, y: py, n: 1 });
  }
  return clusters.map((c) => [c.x, c.y]);
}

export function inferElectricalFromCad(
  rawData: any,
  box?: WorldBBox | null,
  roleOverrides: Record<string, string> = {}
): ElectricalInferenceResult {
  const scaleToM = Number(rawData?.scale_to_m) || 1.0;
  const sInv = 1 / Math.max(scaleToM, 1e-5);
  const fence = detectTitleBlockZones(rawData, box);
  const layerStats = analyzeCadLayers(rawData, 'electrical', box, roleOverrides, fence);

  let measuredConduitM = 0;
  const bucket = new Map<
    ElectricalPointType,
    { name: string; count: number; dropHeightM: number; layers: Set<string>; coords: [number, number][] }
  >();

  const dedupRadWorld = 0.45 * sInv;
  const addPointCoord = (
    type: ElectricalPointType,
    name: string,
    coord: [number, number] | null,
    countFallback: number,
    dropH: number,
    layer: string
  ) => {
    let cur = bucket.get(type);
    if (!cur) {
      cur = { name, count: 0, dropHeightM: dropH, layers: new Set([layer]), coords: [] };
      bucket.set(type, cur);
    } else {
      cur.layers.add(layer);
    }
    if (coord) {
      const dup = cur.coords.some(
        ([ex, ey]) => Math.hypot(ex - coord[0], ey - coord[1]) <= dedupRadWorld
      );
      if (!dup) {
        cur.coords.push(coord);
        cur.count++;
      }
    } else if (countFallback > 0) {
      cur.count += countFallback;
    }
  };

  for (const st of layerStats) {
    if (st.inferredRole === 'conduit') {
      measuredConduitM += st.lineLengthM;
      continue;
    }
    if (!['light', 'fan', 'socket', 'power', 'db'].includes(st.inferredRole)) continue;

    const coords = clusterLayerSymbolCoords(rawData, st.name, box, fence, scaleToM, 0.55);
    const upper = st.name.toUpperCase();
    let ptType: ElectricalPointType = 'socket_6a';
    let label = `Fixtures (${st.name})`;
    let dropH = 1.5;

    if (st.inferredRole === 'light') {
      ptType = 'light';
      label = `LED Light Fixtures (${st.name})`;
      dropH = 0.4;
    } else if (st.inferredRole === 'fan') {
      ptType = 'fan';
      label = `Ceiling / Exhaust Fans (${st.name})`;
      dropH = 0.3;
    } else if (st.inferredRole === 'power') {
      if (/(?:^|[^A-Z0-9])(AC|HVAC)(?:$|[^A-Z0-9])/.test(upper)) {
        ptType = 'ac_point';
        label = `AC Power Units (${st.name})`;
        dropH = 0.6;
      } else {
        ptType = 'socket_16a';
        label = `16A Heavy Power Points (${st.name})`;
        dropH = 1.5;
      }
    } else if (st.inferredRole === 'socket') {
      if (/(?:^|[^A-Z0-9])(SB|SWITCHBOARD)(?:$|[^A-Z0-9])/.test(upper)) {
        ptType = 'switchboard';
        label = `Modular Switchboards (${st.name})`;
        dropH = 1.5;
      } else {
        ptType = 'socket_6a';
        label = `6A Convenience & Low-Current Points (${st.name})`;
        dropH = 1.8;
      }
    } else if (st.inferredRole === 'db') {
      ptType = 'distribution_board';
      label = `Distribution Boards (${st.name})`;
      dropH = 1.2;
    }

    if (coords.length > 0) {
      for (const c of coords) addPointCoord(ptType, label, c, 0, dropH, st.name);
    } else if (st.inferredRole === 'db' && st.entityCount > 0) {
      addPointCoord(ptType, label, null, Math.max(1, Math.min(8, st.textCount || 1)), dropH, st.name);
    }
  }

  // Scan CAD INSERT fixture blocks (LIGHTS, SWITCH BOARD, FAN, AC, DB)
  for (const ins of rawData?.inserts || []) {
    const pos = ins.pos || ins.insert || [ins.x, ins.y];
    if (
      typeof pos?.[0] !== 'number' ||
      typeof pos?.[1] !== 'number' ||
      !inBox(pos[0], pos[1], box) ||
      isPointInExcludedZones(pos[0], pos[1], fence)
    ) {
      continue;
    }
    const coord: [number, number] = [pos[0], pos[1]];
    const blk = String(ins.block_name || ins.name || '').toUpperCase();
    const lyr = String(ins.layer || '0');
    if (/(LIGHT|LTG|LED|TUBE|DOWNLIGHT|CEILING.*LIGHT)/.test(blk)) {
      addPointCoord('light', `Lighting Fixtures (${ins.block_name || lyr})`, coord, 0, 0.4, lyr);
    } else if (/(FAN|EXHAUST)/.test(blk)) {
      addPointCoord('fan', `Fan Fixtures (${ins.block_name || lyr})`, coord, 0, 0.3, lyr);
    } else if (/(SWITCH\s*BOARD|\bSB\b|SOCKET|RECEPTACLE)/.test(blk)) {
      addPointCoord('socket_6a', `Switchboards / Sockets (${ins.block_name || lyr})`, coord, 0, 1.5, lyr);
    } else if (/(\bDB\b|\bLDB\b|\bMDB\b|\bPDB\b|DIST.*BOARD)/.test(blk)) {
      addPointCoord('distribution_board', `Distribution Boards (${ins.block_name || lyr})`, coord, 0, 1.2, lyr);
    } else if (/(\bAC\b|SPLIT\s*AC|CASSETTE)/.test(blk)) {
      addPointCoord('ac_point', `AC Power Units (${ins.block_name || lyr})`, coord, 0, 0.6, lyr);
    }
  }

  const texts = (rawData?.texts || []).filter(
    (t: any) => t.text && inBox(t.x, t.y, box) && !isPointInExcludedZones(t.x, t.y, fence)
  );
  for (const t of texts) {
    const s = stripDxfMtext(String(t.text || '')).trim().toUpperCase();
    const lyr = t.layer || '0';
    const coord: [number, number] = [t.x, t.y];
    if (/^(MDB|SDB|DB[-_\s]?\d*|LDB|PDB)$/.test(s)) {
      addPointCoord('distribution_board', 'MCB Distribution Boards (DB)', coord, 0, 1.2, lyr);
    } else if (/^SB[-_\s]?\d+$/.test(s)) {
      addPointCoord('switchboard', 'Modular Switchboards (SB)', coord, 0, 1.5, lyr);
    } else if (/^(AC[-_\s]?\d*|SPLIT\s*AC|CASSETTE\s*AC)$/.test(s)) {
      addPointCoord('ac_point', 'AC Power Units (20A SPN)', coord, 0, 0.6, lyr);
    } else if (/^(15A|16A|20A|5-15A|GEYSER|MW|OVEN|HOB|WM|CHIMNEY)$/.test(s)) {
      addPointCoord('socket_16a', '16A Power Sockets', coord, 0, 1.5, lyr);
    } else if (/^(5A|6A|TV|DATA|RJ45)$/.test(s)) {
      addPointCoord('socket_6a', '6A Convenience Sockets', coord, 0, 1.8, lyr);
    } else if (/^(CF|FAN|EXH|EF)$/.test(s)) {
      addPointCoord('fan', 'Ceiling & Exhaust Fan Points', coord, 0, 0.3, lyr);
    } else if (/^(DL\d*|LED|TUBE|BATTEN|CHANDELIER|WL\d*|PL\d*)$/.test(s)) {
      addPointCoord('light', 'Lighting Points (Callout Tags)', coord, 0, 0.4, lyr);
    }
  }

  const hasExplicitElectrical = bucket.size > 0 || measuredConduitM > 0;
  const measurementMode: MepMeasurementMode = hasExplicitElectrical
    ? 'measured'
    : 'parametric_allowance';

  // If drawing is architectural (room tags present, no explicit electrical symbols yet), infer baseline per room!
  if (bucket.size === 0) {
    const archRes = inferArchitecturalFromCad(rawData, box);
    if (archRes.rooms.length > 0) {
      let lights = 0;
      let fans = 0;
      let s6 = 0;
      let s16 = 0;
      let ac = 0;
      for (const r of archRes.rooms) {
        const low = r.name.toLowerCase();
        lights += Math.max(2, Math.ceil(r.areaM2 / 6));
        if (!/toilet|bath|wc|store|pooja/.test(low)) fans += Math.max(1, Math.floor(r.areaM2 / 14) || 1);
        s6 += /living|bed|office|kitchen/.test(low) ? 3 : 1;
        if (/kitchen|toilet|bath|utility/.test(low)) s16 += 2;
        if (/bed|living|office|cabin/.test(low)) ac += 1;
      }
      const fallbackLayer = archRes.rooms[0]?.sourceLayer || '0';
      addPointCoord('light', 'Inferred Room Lighting Points', null, lights, 0.4, fallbackLayer);
      addPointCoord('fan', 'Inferred Ceiling / Exhaust Fans', null, fans, 0.3, fallbackLayer);
      addPointCoord('socket_6a', 'Inferred 6A Convenience Sockets', null, s6, 1.8, fallbackLayer);
      addPointCoord('socket_16a', 'Inferred 16A Kitchen / Geyser Sockets', null, Math.max(1, s16), 1.5, fallbackLayer);
      if (ac > 0) addPointCoord('ac_point', 'Inferred AC Power Points', null, ac, 0.6, fallbackLayer);
      addPointCoord('switchboard', 'Inferred Room Switchboards', null, archRes.rooms.length, 1.5, fallbackLayer);
      addPointCoord('distribution_board', 'Main Distribution Board (MCB DB)', null, 1, 1.2, fallbackLayer);
    }
  }

  const points: (ElectricalPointItem & { sourceLayer?: string })[] = Array.from(bucket.entries())
    .filter(([, info]) => info.count > 0)
    .map(([type, info], idx) => ({
      id: `ep_${idx + 1}_${type}`,
      name: info.name,
      type,
      count: info.count,
      dropHeightM: info.dropHeightM,
      sourceLayer: Array.from(info.layers)[0],
      ...(info.coords.length > 0 ? { coords: info.coords } : {}),
    }));

  const totalPts = points.reduce((a, p) => a + p.count, 0);
  const roundedConduit = Math.round(measuredConduitM * 10) / 10;
  const paramPatch: Partial<ElectricalParameters> = {
    measuredConduitM: roundedConduit,
    useMeasuredConduit: roundedConduit > 0,
  };
  if (roundedConduit > 0 && totalPts > 0) {
    paramPatch.averageRunBetweenPointsM = Math.max(1.5, Math.round((roundedConduit / totalPts) * 100) / 100);
  } else if (rawData?.bbox_raw) {
    const b = box || rawData.bbox_raw;
    const spanM = Math.hypot((b.max_x - b.min_x) * scaleToM, (b.max_y - b.min_y) * scaleToM);
    if (spanM > 3 && spanM < 150) {
      paramPatch.averageRunBetweenPointsM = Math.round(Math.max(2.5, Math.min(7.5, spanM * 0.14)) * 10) / 10;
    }
  }

  return {
    points,
    measuredConduitM: Math.round(measuredConduitM * 10) / 10,
    measurementMode,
    paramPatch,
    summaryNote:
      measurementMode === 'parametric_allowance'
        ? `No MEP layers found — Parametric allowance (${totalPts} room-based point(s), 0.0m measured conduit)`
        : `Detected ${totalPts} electrical point(s)${measuredConduitM > 0 ? ` & ${measuredConduitM.toFixed(1)}m conduit runs` : ''
        }`,
  };
}

// ============================================================================
// 3. PLUMBING & SANITARY LAYER INFERENCE
// ============================================================================
export interface PlumbingInferenceResult {
  fixtures: (PlumbingFixtureItem & { sourceLayer?: string })[];
  measuredPipeM: number;
  measurementMode: MepMeasurementMode;
  paramPatch: Partial<PlumbingParameters>;
  summaryNote: string;
}

export function inferPlumbingFromCad(
  rawData: any,
  box?: WorldBBox | null,
  roleOverrides: Record<string, string> = {}
): PlumbingInferenceResult {
  const layerStats = analyzeCadLayers(rawData, 'plumbing', box, roleOverrides);

  let cpvc15 = 0;
  let cpvc20 = 0;
  let cpvc25 = 0;
  let pvc75 = 0;
  let pvc110 = 0;

  for (const st of layerStats) {
    if (st.inferredRole === 'supply_15') cpvc15 += st.lineLengthM;
    else if (st.inferredRole === 'supply_20') cpvc20 += st.lineLengthM;
    else if (st.inferredRole === 'supply_25') cpvc25 += st.lineLengthM;
    else if (st.inferredRole === 'drain_75') pvc75 += st.lineLengthM;
    else if (st.inferredRole === 'drain_110') pvc110 += st.lineLengthM;
  }

  const fixMap = new Map<PlumbingFixtureType, { name: string; count: number; layer: string }>();
  const bumpFix = (type: PlumbingFixtureType, name: string, n: number, layer: string) => {
    const cur = fixMap.get(type);
    if (cur) cur.count += n;
    else fixMap.set(type, { name, count: n, layer });
  };

  // Scan CAD INSERT sanitary fixture blocks (WC, BASIN, SINK, SHOWER, TRAP)
  for (const ins of rawData?.inserts || []) {
    const pos = ins.pos || ins.insert || [ins.x, ins.y];
    if (typeof pos?.[0] !== 'number' || typeof pos?.[1] !== 'number' || !inBox(pos[0], pos[1], box)) {
      continue;
    }
    const blk = String(ins.block_name || ins.name || '').toUpperCase();
    const lyr = String(ins.layer || '0');
    if (/(\bWC\b|WATER\s*CLOSET|COMMODE)/.test(blk)) bumpFix('wc', 'Water Closets (Block)', 1, lyr);
    else if (/(WASH\s*BASIN|\bBASIN\b|\bWB\b)/.test(blk)) bumpFix('basin', 'Wash Basins (Block)', 1, lyr);
    else if (/(\bSINK\b)/.test(blk)) bumpFix('sink', 'Kitchen / Lab Sinks (Block)', 1, lyr);
    else if (/(SHOWER)/.test(blk)) bumpFix('shower', 'Shower Units (Block)', 1, lyr);
    else if (/(URINAL)/.test(blk)) bumpFix('urinal', 'Urinals (Block)', 1, lyr);
    else if (/(FLOOR\s*TRAP|NAHANI)/.test(blk)) bumpFix('floor_trap', 'Floor Traps (Block)', 1, lyr);
    else if (/(BIB[\s_-]*COCK|ANGLE[\s_-]*VALVE|STOP[\s_-]*COCK|\bTAP\b|FAUCET|GEYSER|WASHING[\s_-]*MACHINE|\bWM\b|\bBC\d*\b)/.test(blk)) bumpFix('bib_cock', 'Bib Cocks / WS Valves (Block)', 1, lyr);
  }

  const texts = (rawData?.texts || []).filter((t: any) => t.text && inBox(t.x, t.y, box));
  for (const t of texts) {
    const s = String(t.text || '').trim().toUpperCase();
    const lyr = t.layer || '0';
    if (/^(WC|EWC|IWC|WATER\s*CLOSET)$/.test(s)) bumpFix('wc', 'Water Closets (EWC)', 1, lyr);
    else if (/^(WB|WASH\s*BASIN|BASIN|WHB)$/.test(s)) bumpFix('basin', 'Wash Basins', 1, lyr);
    else if (/^(KS|SINK|KITCHEN\s*SINK)$/.test(s)) bumpFix('sink', 'Kitchen / Utility Sinks', 1, lyr);
    else if (/^(SH|SHOWER)$/.test(s)) bumpFix('shower', 'Shower Mixer Units', 1, lyr);
    else if (/^(UR|URINAL)$/.test(s)) bumpFix('urinal', 'Wall-Hung Urinals', 1, lyr);
    else if (/^(FT|FD|NT|NAHANI|FLOOR\s*TRAP|GULLY|GT)$/.test(s)) bumpFix('floor_trap', 'Nahani / Floor Traps', 1, lyr);
    else if (/^(BC\d*|BIB\s*COCK|AV|ANGLE\s*VALVE|SC|STOP\s*COCK|TAP|GEYSER|WM)$/.test(s)) bumpFix('bib_cock', 'Bib Cocks / WS Points', 1, lyr);
  }

  const measuredPipeM = Math.round((cpvc15 + cpvc20 + cpvc25 + pvc75 + pvc110) * 10) / 10;
  const hasExplicitPlumbing = fixMap.size > 0 || measuredPipeM > 0;
  const measurementMode: MepMeasurementMode = hasExplicitPlumbing
    ? 'measured'
    : 'parametric_allowance';

  // Fallback: infer sanitary fixtures from detected Toilets / Baths / Kitchens on architectural layers
  if (fixMap.size === 0) {
    const archRes = inferArchitecturalFromCad(rawData, box);
    let toilets = 0;
    let kitchens = 0;
    let layerHint = '0';
    for (const r of archRes.rooms) {
      const low = r.name.toLowerCase();
      if (/toilet|bath|wc|powder/.test(low)) {
        toilets++;
        layerHint = r.sourceLayer || layerHint;
      } else if (/kitchen|utility|wash|pantry/.test(low)) {
        kitchens++;
        layerHint = r.sourceLayer || layerHint;
      }
    }
    if (toilets > 0 || kitchens > 0) {
      if (toilets > 0) {
        bumpFix('wc', 'Inferred Water Closets (from Toilet Rooms)', toilets, layerHint);
        bumpFix('basin', 'Inferred Wash Basins', toilets, layerHint);
        bumpFix('shower', 'Inferred Shower Units', toilets, layerHint);
      }
      if (kitchens > 0) {
        bumpFix('sink', 'Inferred Kitchen / Utility Sinks', kitchens, layerHint);
      }
      bumpFix('floor_trap', 'Inferred Floor / Nahani Traps', toilets * 2 + kitchens, layerHint);
    }
  }

  const fixtures: (PlumbingFixtureItem & { sourceLayer?: string })[] = Array.from(fixMap.entries()).map(
    ([type, info], idx) => ({
      id: `pf_${idx + 1}_${type}`,
      name: info.name,
      type,
      count: info.count,
      sourceLayer: info.layer,
    })
  );

  const wcCount = fixMap.get('wc')?.count || 0;
  const totalFix = fixtures.reduce((a, f) => a + f.count, 0);

  // If pipe layers weren't drawn explicitly, estimate run lengths proportional to fixture count
  if (cpvc15 + cpvc20 + cpvc25 === 0 && totalFix > 0) {
    cpvc15 = Math.round(totalFix * 4.5);
    cpvc20 = Math.round(totalFix * 3.0);
    cpvc25 = Math.round(Math.max(12, totalFix * 2.2));
  }
  if (pvc75 + pvc110 === 0 && totalFix > 0) {
    pvc75 = Math.round(totalFix * 3.5);
    pvc110 = Math.round(Math.max(15, wcCount * 9 + 10));
  }

  const paramPatch: Partial<PlumbingParameters> = {
    supplyCpvc15M: Math.round(cpvc15 * 10) / 10,
    supplyCpvc20M: Math.round(cpvc20 * 10) / 10,
    supplyCpvc25M: Math.round(cpvc25 * 10) / 10,
    drainPvc75M: Math.round(pvc75 * 10) / 10,
    drainPvc110M: Math.round(pvc110 * 10) / 10,
  };
  if (wcCount > 0) {
    paramPatch.numOccupants = Math.max(4, wcCount * 3);
  }

  return {
    fixtures,
    measuredPipeM,
    measurementMode,
    paramPatch,
    summaryNote:
      measurementMode === 'parametric_allowance'
        ? `No MEP layers found — Parametric allowance (${totalFix} room-inferred fixture(s), 0.0m CAD pipe · est. Supply ${(cpvc15 + cpvc20 + cpvc25).toFixed(1)}m / Drain ${(pvc75 + pvc110).toFixed(1)}m)`
        : `Detected ${totalFix} sanitary fixture(s), Supply ${(cpvc15 + cpvc20 + cpvc25).toFixed(1)}m, Drain ${(pvc75 + pvc110).toFixed(1)}m`,
  };
}

// ============================================================================
// 4. FIRE PROTECTION LAYER & COVERAGE INFERENCE
// ============================================================================
export interface FireInferenceResult {
  items: (FireProtectionItem & { sourceLayer?: string })[];
  measuredPipeM: number;
  measurementMode: MepMeasurementMode;
  paramPatch: Partial<FireProtectionParameters>;
  summaryNote: string;
}

export function inferFireFromCad(
  rawData: any,
  box?: WorldBBox | null,
  roleOverrides: Record<string, string> = {}
): FireInferenceResult {
  const scaleToM = Number(rawData?.scale_to_m) || 1.0;
  const layerStats = analyzeCadLayers(rawData, 'fire', box, roleOverrides);

  let riserM = 0;
  let branchM = 0;
  const itemMap = new Map<FireItemType, { name: string; count: number; specs: string; layer: string }>();

  const bump = (type: FireItemType, name: string, n: number, specs: string, layer: string) => {
    if (n <= 0) return;
    const cur = itemMap.get(type);
    if (cur) cur.count += n;
    else itemMap.set(type, { name, count: n, specs, layer });
  };

  for (const st of layerStats) {
    if (st.inferredRole === 'riser_pipe') riserM += st.lineLengthM;
    else if (st.inferredRole === 'branch_pipe') branchM += st.lineLengthM;
    else if (st.inferredRole === 'sprinkler' && st.circleArcCount > 0) {
      bump('sprinkler', `Pendant Sprinklers (${st.name})`, st.circleArcCount, '68°C Glass Bulb K-80', st.name);
    } else if (st.inferredRole === 'hose_reel' && st.entityCount > 0) {
      bump('hose_reel', `First-Aid Fire Hose Reels (${st.name})`, Math.max(1, st.circleArcCount || st.textCount || 1), '30m × 20mm IS 884', st.name);
    } else if (st.inferredRole === 'landing_valve' && st.entityCount > 0) {
      bump('landing_valve', `Single Hydrant Landing Valves (${st.name})`, Math.max(1, st.circleArcCount || st.textCount || 1), '63mm Gunmetal IS 5290', st.name);
    } else if (st.inferredRole === 'extinguisher' && st.entityCount > 0) {
      bump('extinguisher', `Fire Extinguishers (${st.name})`, Math.max(1, st.circleArcCount || st.textCount || 1), 'ABC 4kg / CO2 4.5kg', st.name);
    }
  }

  // Scan CAD INSERT fire blocks (PENDENT SPRINKLER, HOSE REEL, HYDRANT, SMOKE DETECTOR / EXTINGUISHER)
  for (const ins of rawData?.inserts || []) {
    const pos = ins.pos || ins.insert || [ins.x, ins.y];
    if (typeof pos?.[0] !== 'number' || typeof pos?.[1] !== 'number' || !inBox(pos[0], pos[1], box)) {
      continue;
    }
    const blk = String(ins.block_name || ins.name || '').toUpperCase();
    const lyr = String(ins.layer || '0');
    if (/(SPRINKLER|PENDENT|PENDANT)/.test(blk)) {
      bump('sprinkler', 'Pendant Sprinklers (Block)', 1, '68°C Glass Bulb K-80', lyr);
    } else if (/(HOSE\s*REEL|\bFHR\b)/.test(blk)) {
      bump('hose_reel', 'Fire Hose Reels (Block)', 1, '30m × 20mm IS 884', lyr);
    } else if (/(LANDING\s*VALVE|HYDRANT)/.test(blk)) {
      bump('landing_valve', 'Hydrant Landing Valves (Block)', 1, '63mm Gunmetal IS 5290', lyr);
    } else if (/(ALARM\s*VALVE|\bICV\b)/.test(blk)) {
      bump('alarm_valve', 'Installation Alarm Valves (Block)', 1, '150mm Wet Alarm Valve', lyr);
    } else if (/(FIRE\s*PUMP|JOCKEY\s*PUMP|HYDRANT\s*PUMP)/.test(blk)) {
      bump('fire_pump', 'Fire & Jockey Pump Set (Block)', 1, 'Main + Jockey Pump', lyr);
    } else if (/(EXTINGUISHER|SMOKE.*DETECTOR)/.test(blk)) {
      bump('extinguisher', 'Fire Extinguishers / Detectors (Block)', 1, 'IS 15683 Marked', lyr);
    }
  }

  // Scan CAD text tags (SPR, FHC, FHR, HYD, LV, ICV, FE, ABC, CO2)
  const texts = (rawData?.texts || []).filter((t: any) => t.text && inBox(t.x, t.y, box));
  for (const t of texts) {
    const s = String(t.text || '').trim().toUpperCase();
    const lyr = t.layer || '0';
    if (/^(SPR\d*|SPRINKLER)$/.test(s)) bump('sprinkler', 'Pendant Sprinklers (68°C)', 1, 'K-80 Quartzoid Bulb', lyr);
    else if (/^(FHR\d*|FHC\d*|HOSE\s*REEL)$/.test(s)) bump('hose_reel', 'Fire Hose Reel Drums', 1, '30m Rubber Hose', lyr);
    else if (/^(HYD\d*|LV\d*|LANDING\s*VALVE)$/.test(s)) bump('landing_valve', 'Hydrant Landing Valves (63mm)', 1, 'IS 5290 Type A', lyr);
    else if (/^(ICV\d*|ALARM\s*VALVE)$/.test(s)) bump('alarm_valve', 'Installation Alarm Valves', 1, '150mm Wet Alarm Valve', lyr);
    else if (/^(FP\d*|FIRE\s*PUMP|JOCKEY\s*PUMP)$/.test(s)) bump('fire_pump', 'Fire & Jockey Pump Set', 1, 'Main + Jockey Pump', lyr);
    else if (/^(FE\d*|ABC|CO2|EXTINGUISHER)$/.test(s)) bump('extinguisher', 'Portable Fire Extinguishers', 1, 'IS 15683 Marked', lyr);
  }

  const measuredPipeM = Math.round((riserM + branchM) * 10) / 10;
  const hasExplicitFire = itemMap.size > 0 || measuredPipeM > 0;
  const measurementMode: MepMeasurementMode = hasExplicitFire
    ? 'measured'
    : 'parametric_allowance';

  // Prefer true DCEL architectural floor area over 0.68 * bboxArea heuristic
  let floorAreaM2 = 0;
  const archRes = inferArchitecturalFromCad(rawData, box);
  const dcelArea = archRes.rooms.reduce((sum, r) => sum + (r.areaM2 || 0), 0);
  if (dcelArea > 0) {
    floorAreaM2 = Math.round(dcelArea);
  } else {
    const b = box || rawData?.bbox_raw;
    if (b) {
      const bw = Math.abs(b.max_x - b.min_x) * scaleToM;
      const bh = Math.abs(b.max_y - b.min_y) * scaleToM;
      if (bw > 3 && bh > 3 && bw < 250 && bh < 250) {
        floorAreaM2 = Math.round(bw * bh * 0.68);
      }
    }
  }
  if (floorAreaM2 <= 0) floorAreaM2 = 420;

  // If drawing is architectural with no explicit fire layer symbols yet, size per NBC Part 4 / IS 15105!
  if (itemMap.size === 0) {
    const reqSpr = Math.max(4, Math.ceil(floorAreaM2 / 12));
    const cores = Math.max(1, Math.ceil(floorAreaM2 / 500));
    bump('sprinkler', 'Inferred Sprinklers (NBC 12m² Grid)', reqSpr, '68°C Glass Bulb K-80', '0');
    bump('extinguisher', 'ABC + CO2 Extinguisher Pairs', cores * 2 + 2, '4kg ABC + 4.5kg CO2', '0');
    bump('hose_reel', 'Staircase Fire Hose Reels', cores, '30m × 20mm IS 884', '0');
    bump('landing_valve', 'Wet Riser Landing Valves', cores, '63mm Gunmetal IS 5290', '0');
  }

  const sprCount = itemMap.get('sprinkler')?.count || Math.ceil(floorAreaM2 / 12);
  if (riserM === 0) riserM = Math.max(18, Math.round(Math.sqrt(floorAreaM2) * 1.4));
  if (branchM === 0) branchM = Math.round(sprCount * 3.4);

  const items: (FireProtectionItem & { sourceLayer?: string })[] = Array.from(itemMap.entries()).map(
    ([type, info], idx) => ({
      id: `fp_${idx + 1}_${type}`,
      name: info.name,
      type,
      count: info.count,
      specs: info.specs,
      sourceLayer: info.layer,
    })
  );

  return {
    items,
    measuredPipeM,
    measurementMode,
    paramPatch: {
      totalFloorAreaM2: floorAreaM2,
      riserPipeLengthM: Math.round(riserM * 10) / 10,
      branchPipeLengthM: Math.round(branchM * 10) / 10,
    },
    summaryNote:
      measurementMode === 'parametric_allowance'
        ? `No MEP layers found — Parametric allowance (~${floorAreaM2}m² NBC footprint · 0.0m CAD pipe · est. ${(riserM + branchM).toFixed(1)}m MS piping)`
        : `Floor footprint ~${floorAreaM2}m² · ${items.reduce((a, i) => a + i.count, 0)} fire apparatus · ${(riserM + branchM).toFixed(1)}m MS piping`,
  };
}

