import { describe, it, expect } from 'vitest';
import {
  computePolygonMetrics,
  computeNetRoomAreaM2,
  computePolylineMetrics,
  toggleCountPin,
} from '../shared/CadEstimatorCanvas';

describe('computePolygonMetrics', () => {
  it('computes exact area, perimeter, and bbox for a rectangular room (scaleToM = 1)', () => {
    const rect: [number, number][] = [
      [0, 0],
      [4, 0],
      [4, 3],
      [0, 3],
    ];
    const res = computePolygonMetrics(rect, 1);
    expect(res.areaM2).toBeCloseTo(12, 6);
    expect(res.perimeterM).toBeCloseTo(14, 6);
    expect(res.bbox).toEqual({
      min_x: 0,
      min_y: 0,
      max_x: 4,
      max_y: 3,
      width: 4,
      height: 3,
    });
  });

  it('computes exact area, perimeter, and bbox for an L-shaped 6-vertex room', () => {
    // 6x4 box minus 2x2 notch => area 24 - 4 = 20 m², perimeter = 20 m
    const lShape: [number, number][] = [
      [0, 0],
      [6, 0],
      [6, 2],
      [4, 2],
      [4, 4],
      [0, 4],
    ];
    const res = computePolygonMetrics(lShape, 1);
    expect(res.areaM2).toBeCloseTo(20, 6);
    expect(res.perimeterM).toBeCloseTo(20, 6);
    expect(res.bbox).toEqual({
      min_x: 0,
      min_y: 0,
      max_x: 6,
      max_y: 4,
      width: 6,
      height: 4,
    });
  });

  it('converts millimeter CAD coordinates using scaleToM = 0.001', () => {
    const rectMm: [number, number][] = [
      [1000, 2000],
      [5000, 2000],
      [5000, 5000],
      [1000, 5000],
    ];
    const res = computePolygonMetrics(rectMm, 0.001);
    expect(res.areaM2).toBeCloseTo(12, 6);
    expect(res.perimeterM).toBeCloseTo(14, 6);
    expect(res.bbox).toEqual({
      min_x: 1000,
      min_y: 2000,
      max_x: 5000,
      max_y: 5000,
      width: 4000,
      height: 3000,
    });
  });

  it('returns zero area and perimeter with safe bbox for < 3 vertices', () => {
    expect(computePolygonMetrics([], 1)).toEqual({
      areaM2: 0,
      perimeterM: 0,
      bbox: { min_x: 0, min_y: 0, max_x: 0, max_y: 0, width: 0, height: 0 },
    });

    const onePt = computePolygonMetrics([[3, 5]], 1);
    expect(onePt.areaM2).toBe(0);
    expect(onePt.perimeterM).toBe(0);
    expect(onePt.bbox).toEqual({ min_x: 3, min_y: 5, max_x: 3, max_y: 5, width: 0, height: 0 });

    const twoPts = computePolygonMetrics([[0, 0], [4, 0]], 1);
    expect(twoPts.areaM2).toBe(0);
    expect(twoPts.perimeterM).toBe(0);
    expect(twoPts.bbox).toEqual({ min_x: 0, min_y: 0, max_x: 4, max_y: 0, width: 4, height: 0 });
  });

  it('returns zero area for collinear 3 points', () => {
    const collinear: [number, number][] = [
      [0, 0],
      [2, 0],
      [5, 0],
    ];
    const res = computePolygonMetrics(collinear, 1);
    expect(res.areaM2).toBe(0);
    expect(res.perimeterM).toBeCloseTo(10, 6);
  });
});

describe('computeNetRoomAreaM2', () => {
  it('subtracts a single cutout from gross room area', () => {
    const shaft: [number, number][] = [
      [1, 1],
      [2, 1],
      [2, 2.5],
      [1, 2.5],
    ];
    expect(computeNetRoomAreaM2(20, [shaft], 1)).toBeCloseTo(18.5, 6);
  });

  it('subtracts multiple cutouts from gross room area', () => {
    const hole1: [number, number][] = [
      [0, 0],
      [1.5, 0],
      [1.5, 1],
      [0, 1],
    ];
    const hole2: [number, number][] = [
      [2, 0],
      [4, 0],
      [4, 1],
      [2, 1],
    ];
    expect(computeNetRoomAreaM2(20, [hole1, hole2], 1)).toBeCloseTo(16.5, 6);
  });

  it('applies scaleToM = 0.001 for millimeter hole coordinates', () => {
    const holeMm: [number, number][] = [
      [0, 0],
      [1000, 0],
      [1000, 1500],
      [0, 1500],
    ];
    expect(computeNetRoomAreaM2(20, [holeMm], 0.001)).toBeCloseTo(18.5, 6);
  });

  it('clamps net area to 0 when cutouts exceed gross area', () => {
    const hugeHole: [number, number][] = [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ];
    expect(computeNetRoomAreaM2(20, [hugeHole], 1)).toBe(0);
  });
});

describe('computePolylineMetrics', () => {
  it('computes length for a single 2-point diagonal segment', () => {
    const res = computePolylineMetrics(
      [
        [0, 0],
        [3, 4],
      ],
      1
    );
    expect(res.totalLengthM).toBeCloseTo(5, 6);
    expect(res.segmentLengthsM).toHaveLength(1);
    expect(res.segmentLengthsM[0]).toBeCloseTo(5, 6);
  });

  it('computes cumulative and per-segment lengths for a multi-segment L/U run', () => {
    const res = computePolylineMetrics(
      [
        [0, 0],
        [4, 0],
        [4, 3],
        [1, 3],
      ],
      1
    );
    expect(res.totalLengthM).toBeCloseTo(10, 6);
    expect(res.segmentLengthsM).toEqual([4, 3, 3]);
  });

  it('converts millimeter CAD coordinates using scaleToM = 0.001', () => {
    const res = computePolylineMetrics(
      [
        [1000, 1000],
        [6000, 1000],
        [6000, 3500],
      ],
      0.001
    );
    expect(res.totalLengthM).toBeCloseTo(7.5, 6);
    expect(res.segmentLengthsM).toEqual([5, 2.5]);
  });

  it('returns zero length and empty segments for < 2 vertices', () => {
    expect(computePolylineMetrics([], 1)).toEqual({ totalLengthM: 0, segmentLengthsM: [] });
    expect(computePolylineMetrics([[1, 2]], 1)).toEqual({ totalLengthM: 0, segmentLengthsM: [] });
  });
});

describe('toggleCountPin', () => {
  it('appends a pin on an empty canvas', () => {
    const res = toggleCountPin([], 10, 20, 0.5);
    expect(res.action).toBe('added');
    expect(res.nextCoords).toEqual([[10, 20]]);
  });

  it('removes the existing pin when clicked within hitRadiusWorld', () => {
    const res = toggleCountPin([[10, 20]], 10.3, 20.3, 0.5);
    expect(res.action).toBe('removed');
    expect(res.removedIndex).toBe(0);
    expect(res.nextCoords).toEqual([]);
  });

  it('appends a new pin when clicked outside hitRadiusWorld', () => {
    const res = toggleCountPin([[10, 20]], 11, 20, 0.5);
    expect(res.action).toBe('added');
    expect(res.nextCoords).toEqual([
      [10, 20],
      [11, 20],
    ]);
  });

  it('removes only the single closest pin when multiple pins exist', () => {
    const coords: [number, number][] = [
      [0, 0],
      [5, 0],
      [5.4, 0],
    ];
    const res = toggleCountPin(coords, 5.35, 0.05, 0.5);
    expect(res.action).toBe('removed');
    expect(res.removedIndex).toBe(2);
    expect(res.nextCoords).toEqual([
      [0, 0],
      [5, 0],
    ]);
  });
});
