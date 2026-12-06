import { describe, it, expect } from 'vitest';
import {
  applyOverlayTransform,
  computeDefaultOverlayTransform,
  computeOnePointTransform,
  computeTwoPointSimilarityTransform,
  IDENTITY_OVERLAY_TRANSFORM,
  invertOverlayTransform,
} from '../shared/revisionOverlay';

describe('revisionOverlay math', () => {
  it('auto-selects WCS identity for overlapping bboxes and bbox-center shift for disjoint bboxes', () => {
    const base = { bbox_raw: { min_x: 0, min_y: 0, max_x: 100, max_y: 80 } };
    const overlapping = { bbox_raw: { min_x: 10, min_y: 5, max_x: 110, max_y: 85 } };
    const disjoint = { bbox_raw: { min_x: 200, min_y: 100, max_x: 300, max_y: 180 } };

    expect(computeDefaultOverlayTransform(base, overlapping, 'auto')).toEqual(
      IDENTITY_OVERLAY_TRANSFORM
    );

    // Base center (50, 40), Disjoint center (250, 140) -> shift (-200, -100)
    expect(computeDefaultOverlayTransform(base, disjoint, 'auto')).toEqual({
      dx: -200,
      dy: -100,
      scale: 1,
      rotationRad: 0,
    });

    // Explicit WCS keeps identity even when disjoint
    expect(computeDefaultOverlayTransform(base, disjoint, 'wcs')).toEqual(
      IDENTITY_OVERLAY_TRANSFORM
    );

    // Explicit bbox forces center alignment even when overlapping
    expect(computeDefaultOverlayTransform(base, overlapping, 'bbox')).toEqual({
      dx: -10,
      dy: -5,
      scale: 1,
      rotationRad: 0,
    });
  });

  it('computes 1-point pure translation accurately', () => {
    const t = computeOnePointTransform([15, 25], [5, 10]);
    expect(t).toEqual({ dx: 10, dy: 15, scale: 1, rotationRad: 0 });
    expect(applyOverlayTransform([5, 10], t)).toEqual([15, 25]);
  });

  it('computes 2-point similarity transform (translation, rotation, uniform scale) and inverts cleanly', () => {
    // Overlay segment: (1, 1) -> (3, 1) (length 2 along +X)
    // Base segment: (10, 20) -> (10, 24) (length 4 along +Y -> scale 2, rotation +90 deg)
    const ov1: [number, number] = [1, 1];
    const ov2: [number, number] = [3, 1];
    const base1: [number, number] = [10, 20];
    const base2: [number, number] = [10, 24];

    const t = computeTwoPointSimilarityTransform(base1, ov1, base2, ov2);
    expect(t.scale).toBeCloseTo(2, 6);
    expect(t.rotationRad).toBeCloseTo(Math.PI / 2, 6);

    const mapped1 = applyOverlayTransform(ov1, t);
    const mapped2 = applyOverlayTransform(ov2, t);
    expect(mapped1[0]).toBeCloseTo(base1[0], 6);
    expect(mapped1[1]).toBeCloseTo(base1[1], 6);
    expect(mapped2[0]).toBeCloseTo(base2[0], 6);
    expect(mapped2[1]).toBeCloseTo(base2[1], 6);

    const roundTrip = invertOverlayTransform(mapped2, t);
    expect(roundTrip[0]).toBeCloseTo(ov2[0], 6);
    expect(roundTrip[1]).toBeCloseTo(ov2[1], 6);
  });

  it('falls back to 1-point shift when 2-point segment is degenerate without NaN', () => {
    const t = computeTwoPointSimilarityTransform([10, 20], [4, 5], [10, 20], [8, 9]);
    expect(Number.isFinite(t.dx)).toBe(true);
    expect(Number.isFinite(t.scale)).toBe(true);
    expect(t).toEqual({ dx: 6, dy: 15, scale: 1, rotationRad: 0 });
  });
});
