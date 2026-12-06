export interface OverlayTransform {
  dx: number;
  dy: number;
  scale: number;
  rotationRad: number;
}

export type OverlayColorMode = 'diff' | 'swap' | 'neutral';
export type OverlayAlignMode = 'auto' | 'wcs' | 'bbox' | 'manual';

export interface SiblingPlanOption {
  id: number;
  name: string;
  discipline?: string;
}

export interface RawBBox {
  min_x: number;
  min_y: number;
  max_x: number;
  max_y: number;
}

export const IDENTITY_OVERLAY_TRANSFORM: OverlayTransform = {
  dx: 0,
  dy: 0,
  scale: 1,
  rotationRad: 0,
};

/**
 * Computes the world bounding box of raw parsed CAD data from `bbox_raw` or vector entities.
 */
export function computeRawBBox(rawData: any): RawBBox | null {
  if (!rawData) return null;
  const br = rawData.bbox_raw || rawData.bbox_full;
  if (Array.isArray(br) && br.length >= 4 && br.every((n) => Number.isFinite(Number(n)))) {
    return {
      min_x: Number(br[0]),
      min_y: Number(br[1]),
      max_x: Number(br[2]),
      max_y: Number(br[3]),
    };
  }
  if (
    br &&
    typeof br === 'object' &&
    Number.isFinite(br.min_x) &&
    Number.isFinite(br.min_y) &&
    Number.isFinite(br.max_x) &&
    Number.isFinite(br.max_y)
  ) {
    return {
      min_x: Number(br.min_x),
      min_y: Number(br.min_y),
      max_x: Number(br.max_x),
      max_y: Number(br.max_y),
    };
  }

  let min_x = Infinity;
  let min_y = Infinity;
  let max_x = -Infinity;
  let max_y = -Infinity;
  const expand = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < min_x) min_x = x;
    if (y < min_y) min_y = y;
    if (x > max_x) max_x = x;
    if (y > max_y) max_y = y;
  };

  for (const ln of rawData.lines || []) {
    if (ln.start && ln.end) {
      expand(ln.start[0], ln.start[1]);
      expand(ln.end[0], ln.end[1]);
    } else if (ln.x1 !== undefined) {
      expand(ln.x1, ln.y1);
      expand(ln.x2, ln.y2);
    }
  }
  for (const pl of rawData.polylines || []) {
    for (const pt of pl.points || []) {
      expand(pt[0], pt[1]);
    }
  }
  for (const ac of rawData.arcs_circles || []) {
    if (ac.center) {
      const r = Number(ac.radius) || 0;
      expand(ac.center[0] - r, ac.center[1] - r);
      expand(ac.center[0] + r, ac.center[1] + r);
    }
  }

  if (!Number.isFinite(min_x) || !Number.isFinite(max_x)) return null;
  return { min_x, min_y, max_x, max_y };
}

export function bboxesOverlap(a: RawBBox, b: RawBBox): boolean {
  return a.min_x <= b.max_x && a.max_x >= b.min_x && a.min_y <= b.max_y && a.max_y >= b.min_y;
}

/**
 * Computes the default alignment transform between base and overlay CAD sheets.
 * In 'auto' mode, uses WCS identity when bounding boxes overlap and bbox-center shift when disjoint.
 */
export function computeDefaultOverlayTransform(
  baseRaw: any,
  overlayRaw: any,
  mode: Exclude<OverlayAlignMode, 'manual'> = 'auto'
): OverlayTransform {
  if (mode === 'wcs' || !baseRaw || !overlayRaw) {
    return IDENTITY_OVERLAY_TRANSFORM;
  }
  const baseBox = computeRawBBox(baseRaw);
  const ovBox = computeRawBBox(overlayRaw);
  if (!baseBox || !ovBox) return IDENTITY_OVERLAY_TRANSFORM;

  if (mode === 'auto' && bboxesOverlap(baseBox, ovBox)) {
    return IDENTITY_OVERLAY_TRANSFORM;
  }

  const baseCx = (baseBox.min_x + baseBox.max_x) * 0.5;
  const baseCy = (baseBox.min_y + baseBox.max_y) * 0.5;
  const ovCx = (ovBox.min_x + ovBox.max_x) * 0.5;
  const ovCy = (ovBox.min_y + ovBox.max_y) * 0.5;
  return {
    dx: baseCx - ovCx,
    dy: baseCy - ovCy,
    scale: 1,
    rotationRad: 0,
  };
}

export function applyOverlayTransform(
  pt: [number, number],
  t: OverlayTransform
): [number, number] {
  const c = Math.cos(t.rotationRad);
  const s = Math.sin(t.rotationRad);
  return [
    t.scale * (c * pt[0] - s * pt[1]) + t.dx,
    t.scale * (s * pt[0] + c * pt[1]) + t.dy,
  ];
}

export function invertOverlayTransform(
  pt: [number, number],
  t: OverlayTransform
): [number, number] {
  const scale = Math.abs(t.scale) < 1e-9 ? 1 : t.scale;
  const tx = (pt[0] - t.dx) / scale;
  const ty = (pt[1] - t.dy) / scale;
  const c = Math.cos(-t.rotationRad);
  const s = Math.sin(-t.rotationRad);
  return [c * tx - s * ty, s * tx + c * ty];
}

/**
 * Pure translation aligning raw overlay point `overlayP1` onto `baseP1`.
 */
export function computeOnePointTransform(
  baseP1: [number, number],
  overlayP1: [number, number]
): OverlayTransform {
  return {
    dx: baseP1[0] - overlayP1[0],
    dy: baseP1[1] - overlayP1[1],
    scale: 1,
    rotationRad: 0,
  };
}

/**
 * Computes a 2D similarity transform (dx, dy, uniform scale, rotationRad) mapping
 * `overlayP1 -> baseP1` and `overlayP2 -> baseP2`. Falls back to 1-point translation if degenerate.
 */
export function computeTwoPointSimilarityTransform(
  baseP1: [number, number],
  overlayP1: [number, number],
  baseP2: [number, number],
  overlayP2: [number, number]
): OverlayTransform {
  const bvx = baseP2[0] - baseP1[0];
  const bvy = baseP2[1] - baseP1[1];
  const ovx = overlayP2[0] - overlayP1[0];
  const ovy = overlayP2[1] - overlayP1[1];

  const bLen = Math.hypot(bvx, bvy);
  const oLen = Math.hypot(ovx, ovy);
  if (bLen < 1e-6 || oLen < 1e-6) {
    return computeOnePointTransform(baseP1, overlayP1);
  }

  const scale = bLen / oLen;
  const rotationRad = Math.atan2(bvy, bvx) - Math.atan2(ovy, ovx);
  const c = Math.cos(rotationRad);
  const s = Math.sin(rotationRad);
  const rx1 = scale * (c * overlayP1[0] - s * overlayP1[1]);
  const ry1 = scale * (s * overlayP1[0] + c * overlayP1[1]);

  return {
    dx: baseP1[0] - rx1,
    dy: baseP1[1] - ry1,
    scale,
    rotationRad,
  };
}

/**
 * Collects transformed OSNAP candidate points from overlay vector entities.
 */
export function collectOverlaySnapPoints(
  overlayRaw: any,
  t: OverlayTransform,
  limit = 20000
): [number, number][] {
  if (!overlayRaw) return [];
  const pts: [number, number][] = [];

  for (const ln of overlayRaw.lines || []) {
    if (pts.length >= limit) break;
    if (ln.start && ln.end) {
      pts.push(applyOverlayTransform([ln.start[0], ln.start[1]], t));
      pts.push(applyOverlayTransform([ln.end[0], ln.end[1]], t));
    } else if (ln.x1 !== undefined) {
      pts.push(applyOverlayTransform([ln.x1, ln.y1], t));
      pts.push(applyOverlayTransform([ln.x2, ln.y2], t));
    }
  }

  for (const pl of overlayRaw.polylines || []) {
    if (pts.length >= limit) break;
    for (const p of pl.points || []) {
      pts.push(applyOverlayTransform([p[0], p[1]], t));
      if (pts.length >= limit) break;
    }
  }

  for (const ac of overlayRaw.arcs_circles || []) {
    if (pts.length >= limit) break;
    if (ac.center) {
      pts.push(applyOverlayTransform([ac.center[0], ac.center[1]], t));
    }
  }

  return pts;
}

/**
 * Renders the comparison revision's lines, polylines, and arcs/circles with the active transform,
 * tint color (or original entity colors in neutral mode), and opacity.
 */
export function drawRevisionOverlayEntities(
  ctx: CanvasRenderingContext2D,
  overlayRaw: any,
  transform: OverlayTransform,
  worldToScreen: (wx: number, wy: number) => [number, number],
  zoom: number,
  opts: { color: string | null; opacity: number; lineWidth?: number }
): void {
  if (!overlayRaw) return;
  ctx.save();
  ctx.globalAlpha = Math.max(0.05, Math.min(1, opts.opacity));
  ctx.lineWidth = opts.lineWidth ?? 1.25;

  const rotDeg = (transform.rotationRad * 180) / Math.PI;
  const fallbackColor = '#e4e4e7';

  // Lines
  if (overlayRaw.lines?.length) {
    if (opts.color) {
      ctx.strokeStyle = opts.color;
      ctx.beginPath();
      for (const ln of overlayRaw.lines) {
        const p1: [number, number] = ln.start
          ? [ln.start[0], ln.start[1]]
          : [ln.x1, ln.y1];
        const p2: [number, number] = ln.end
          ? [ln.end[0], ln.end[1]]
          : [ln.x2, ln.y2];
        const [wx1, wy1] = applyOverlayTransform(p1, transform);
        const [wx2, wy2] = applyOverlayTransform(p2, transform);
        const [sx1, sy1] = worldToScreen(wx1, wy1);
        const [sx2, sy2] = worldToScreen(wx2, wy2);
        ctx.moveTo(sx1, sy1);
        ctx.lineTo(sx2, sy2);
      }
      ctx.stroke();
    } else {
      const buckets = new Map<string, number[][]>();
      for (const ln of overlayRaw.lines) {
        const col = typeof ln.color === 'string' && ln.color ? ln.color : fallbackColor;
        const p1: [number, number] = ln.start ? [ln.start[0], ln.start[1]] : [ln.x1, ln.y1];
        const p2: [number, number] = ln.end ? [ln.end[0], ln.end[1]] : [ln.x2, ln.y2];
        const [wx1, wy1] = applyOverlayTransform(p1, transform);
        const [wx2, wy2] = applyOverlayTransform(p2, transform);
        const arr = buckets.get(col) ?? [];
        arr.push([wx1, wy1, wx2, wy2]);
        buckets.set(col, arr);
      }
      for (const [col, segs] of buckets.entries()) {
        ctx.strokeStyle = col;
        ctx.beginPath();
        for (const s of segs) {
          const [sx1, sy1] = worldToScreen(s[0], s[1]);
          const [sx2, sy2] = worldToScreen(s[2], s[3]);
          ctx.moveTo(sx1, sy1);
          ctx.lineTo(sx2, sy2);
        }
        ctx.stroke();
      }
    }
  }

  // Polylines
  if (overlayRaw.polylines?.length) {
    if (opts.color) {
      ctx.strokeStyle = opts.color;
      ctx.beginPath();
      for (const pl of overlayRaw.polylines) {
        const pts = pl.points;
        if (!pts || pts.length < 2) continue;
        const [wx0, wy0] = applyOverlayTransform([pts[0][0], pts[0][1]], transform);
        const [sx0, sy0] = worldToScreen(wx0, wy0);
        ctx.moveTo(sx0, sy0);
        for (let i = 1; i < pts.length; i++) {
          const [wxi, wyi] = applyOverlayTransform([pts[i][0], pts[i][1]], transform);
          const [sxi, syi] = worldToScreen(wxi, wyi);
          ctx.lineTo(sxi, syi);
        }
        if (pl.closed) ctx.closePath();
      }
      ctx.stroke();
    } else {
      for (const pl of overlayRaw.polylines) {
        const pts = pl.points;
        if (!pts || pts.length < 2) continue;
        ctx.strokeStyle = typeof pl.color === 'string' && pl.color ? pl.color : fallbackColor;
        ctx.beginPath();
        const [wx0, wy0] = applyOverlayTransform([pts[0][0], pts[0][1]], transform);
        const [sx0, sy0] = worldToScreen(wx0, wy0);
        ctx.moveTo(sx0, sy0);
        for (let i = 1; i < pts.length; i++) {
          const [wxi, wyi] = applyOverlayTransform([pts[i][0], pts[i][1]], transform);
          const [sxi, syi] = worldToScreen(wxi, wyi);
          ctx.lineTo(sxi, syi);
        }
        if (pl.closed) ctx.closePath();
        ctx.stroke();
      }
    }
  }

  // Arcs & Circles
  if (overlayRaw.arcs_circles?.length) {
    for (const ac of overlayRaw.arcs_circles) {
      if (!ac.center) continue;
      const r = (Number(ac.radius) || 0) * Math.abs(transform.scale);
      const sr = r * zoom;
      if (sr < 0.6) continue;
      const [wx, wy] = applyOverlayTransform([ac.center[0], ac.center[1]], transform);
      const [sx, sy] = worldToScreen(wx, wy);
      ctx.strokeStyle =
        opts.color || (typeof ac.color === 'string' && ac.color ? ac.color : fallbackColor);
      ctx.beginPath();
      if (ac.type === 'CIRCLE') {
        ctx.arc(sx, sy, sr, 0, Math.PI * 2);
      } else {
        const startRad = -((ac.start_angle || 0) + rotDeg) * (Math.PI / 180);
        const endRad = -((ac.end_angle || 0) + rotDeg) * (Math.PI / 180);
        ctx.arc(sx, sy, sr, startRad, endRad, true);
      }
      ctx.stroke();
    }
  }

  ctx.restore();
}
