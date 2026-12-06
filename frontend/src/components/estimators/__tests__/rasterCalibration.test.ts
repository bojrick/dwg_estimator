import { describe, it, expect } from 'vitest';
import {
  computeScaleToMFromTwoPoints,
  isRasterFile,
  isRasterRawData,
} from '../shared/rasterCalibration';

describe('rasterCalibration', () => {
  it('computes scale_to_m accurately across m, mm, cm, ft, and in', () => {
    // 200 px span
    const p1: [number, number] = [100, 100];
    const p2: [number, number] = [300, 100];

    expect(computeScaleToMFromTwoPoints(p1, p2, 10, 'm')).toBeCloseTo(0.05, 8);
    expect(computeScaleToMFromTwoPoints(p1, p2, 10000, 'mm')).toBeCloseTo(0.05, 8);
    expect(computeScaleToMFromTwoPoints(p1, p2, 1000, 'cm')).toBeCloseTo(0.05, 8);
    expect(computeScaleToMFromTwoPoints(p1, p2, 10, 'ft')).toBeCloseTo(0.01524, 8);
    expect(computeScaleToMFromTwoPoints(p1, p2, 120, 'in')).toBeCloseTo(0.01524, 8);
  });

  it('returns null for zero pixel span or non-positive distance', () => {
    expect(computeScaleToMFromTwoPoints([10, 10], [10, 10], 5, 'm')).toBeNull();
    expect(computeScaleToMFromTwoPoints([0, 0], [100, 0], 0, 'm')).toBeNull();
    expect(computeScaleToMFromTwoPoints([0, 0], [100, 0], -3, 'ft')).toBeNull();
  });

  it('identifies raster payloads and raster filenames properly', () => {
    expect(isRasterRawData({ source_kind: 'raster', image_url: '/api/plans/1/raster/page_1' })).toBe(true);
    expect(isRasterRawData({ source_kind: 'raster' })).toBe(false);
    expect(isRasterRawData({ lines: [] })).toBe(false);

    expect(isRasterFile(new File([''], 'floor.pdf'))).toBe(true);
    expect(isRasterFile(new File([''], 'plan.PNG'))).toBe(true);
    expect(isRasterFile(new File([''], 'scan.jpeg'))).toBe(true);
    expect(isRasterFile(new File([''], 'cad.dwg'))).toBe(false);
    expect(isRasterFile(new File([''], 'cad.dxf'))).toBe(false);
  });
});
