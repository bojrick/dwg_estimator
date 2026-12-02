import { describe, expect, test } from 'vitest';
import {
  analyzeCadLayers,
  inferArchitecturalFromCad,
  inferLayerRole,
  parseDimTokenWithLabel,
  pointInPoly,
} from '../shared/cadLayerInference';
import { calculateArchTakeoff } from '../ArchitecturalEstimator/archMath';
import type { ArchitecturalParameters, OpeningDefinition, RoomDefinition } from '../ArchitecturalEstimator/types';
import { extractLegendSectionSizes, isExactTokenMatch } from '../../StructuralEstimator/tagScanner';

describe('CAD Core Pure Logic Smoke Tests', () => {
  test('inferLayerRole classifies architectural, MEP, and annotation layers', () => {
    expect(inferLayerRole('WALL', 'architectural')).toBe('wall');
    expect(inferLayerRole('EXT-WALL-230', 'architectural')).toBe('ext_wall');
    expect(inferLayerRole('INT_WALL_115', 'architectural')).toBe('int_wall');
    expect(inferLayerRole('PARAPET', 'architectural')).toBe('parapet');
    expect(inferLayerRole('DOOR', 'architectural')).toBe('door');
    expect(inferLayerRole('WINDOW', 'architectural')).toBe('window');
    expect(inferLayerRole('01_DIM_TEXT', 'architectural')).toBe('annotation');
    expect(inferLayerRole('TITEL BLOCK', 'architectural')).toBe('annotation');
    expect(inferLayerRole('CONDUIT_MAIN', 'electrical')).toBe('conduit');
    expect(inferLayerRole('SOIL_110', 'plumbing')).toBe('drain_110');
    expect(inferLayerRole('SPRINKLER_HEAD', 'fire')).toBe('sprinkler');
  });

  test('parseDimTokenWithLabel handles metric and imperial room dimensions', () => {
    expect(parseDimTokenWithLabel('3.05 X 3.66')).toEqual({
      wM: 3.05,
      hM: 3.66,
      label: '3.05 X 3.66',
    });
    expect(parseDimTokenWithLabel('3050 x 3660 mm')).toEqual({
      wM: 3.05,
      hM: 3.66,
      label: '3050 x 3660 mm',
    });
    const imp = parseDimTokenWithLabel(`10'-0" x 12'-0"`);
    expect(imp).not.toBeNull();
    expect(imp!.wM).toBeCloseTo(3.048, 2);
    expect(imp!.hM).toBeCloseTo(3.658, 2);
  });

  test('pointInPoly checks containment accurately', () => {
    const square = [
      [0, 0],
      [4, 0],
      [4, 3],
      [0, 3],
    ];
    expect(pointInPoly(2, 1.5, square)).toBe(true);
    expect(pointInPoly(-0.1, 1.5, square)).toBe(false);
    expect(pointInPoly(4.1, 1.5, square)).toBe(false);
  });

  test('analyzeCadLayers and inferArchitecturalFromCad extract synthetic room & openings', () => {
    const syntheticRaw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 10, max_y: 8, width: 10, height: 8 },
      lines: [
        { layer: 'WALL', start: [0, 0], end: [4, 0] },
        { layer: 'WALL', start: [0, 0.23], end: [4, 0.23] },
      ],
      polylines: [
        {
          layer: 'ROOM',
          closed: true,
          points: [
            [0, 0],
            [4, 0],
            [4, 3.5],
            [0, 3.5],
          ],
        },
      ],
      arcs_circles: [],
      texts: [
        { layer: 'TEXT', text: 'MASTER BEDROOM', x: 2.0, y: 1.8 },
        { layer: 'DOOR', text: 'D1', x: 1.2, y: 0.1 },
        { layer: 'WINDOW', text: 'W1', x: 3.2, y: 3.5 },
      ],
      hatches: [],
      inserts: [],
    };

    const stats = analyzeCadLayers(syntheticRaw, 'architectural');
    expect(stats.find((s) => s.name === 'WALL')?.lineLengthM).toBeCloseTo(8, 3);

    const res = inferArchitecturalFromCad(syntheticRaw);
    expect(res.rooms.length).toBe(1);
    expect(res.rooms[0].areaM2).toBeCloseTo(14, 2);
    expect(res.openings.map((o) => o.mark).sort()).toEqual(['D1', 'W1']);
  });

  test('calculateArchTakeoff computes masonry, floor area, and opening deductions', () => {
    const params: ArchitecturalParameters = {
      floorHeightM: 3.0,
      extWallLengthM: 20,
      intWallLengthM: 10,
      extWallThicknessM: 0.23,
      intWallThicknessM: 0.115,
      parapetWallHeightM: 1.0,
      parapetWallThicknessM: 0.115,
      parapetWallLengthM: 4,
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
      doorRatePerM2: 4200,
      windowRatePerM2: 3600,
      currency: '₹',
    };
    const rooms: RoomDefinition[] = [
      {
        id: 'r1',
        name: 'Bedroom',
        areaM2: 12,
        perimeterM: 14,
        floorFinish: 'vitrified_tile',
        included: true,
      },
    ];
    const openings: OpeningDefinition[] = [
      { id: 'd1', mark: 'D1', type: 'door', widthM: 0.9, heightM: 2.1, count: 1, included: true },
      { id: 'w1', mark: 'W', type: 'window', widthM: 1.5, heightM: 1.2, count: 1, included: true },
    ];

    const takeoff = calculateArchTakeoff(params, rooms, openings);
    expect(takeoff.totalFlooringAreaM2).toBeCloseTo(12, 2);
    expect(takeoff.doorsCount).toBe(1);
    expect(takeoff.windowsCount).toBe(1);
    expect(takeoff.totalOpeningsAreaM2).toBeCloseTo(3.69, 2);
    expect(takeoff.totalMasonryVolumeM3).toBeGreaterThan(15);
  });

  test('tagScanner exact token matching and legend size extraction', () => {
    expect(isExactTokenMatch('S1 (125 THK)', 'S1')).toBe(true);
    expect(isExactTokenMatch('SLAB S1, S2', 'S1')).toBe(true);
    expect(isExactTokenMatch('S11', 'S1')).toBe(false);
    expect(isExactTokenMatch('NS1', 'S1')).toBe(false);
    expect(isExactTokenMatch('S1-A', 'S1')).toBe(false);

    const sizes = extractLegendSectionSizes(
      [{ id: 't1', title: 'BEAM SCHEDULE', headers: ['MARK', 'SIZE'], rows: [['B1', '230x450'], ['B2', '12x18']] }],
      [{ text: 'C1 (300x600)' }]
    );
    expect(sizes.map((s) => `${s.widthMm}x${s.depthMm}`)).toEqual(['230x450', '300x600', '305x457']);
  });

  test('peripheral title-block fence excludes General Notes on arbitrary layer 0', () => {
    const rawWithLayer0TitleBlock = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 50, max_y: 30, width: 50, height: 30 },
      lines: [
        // Real 10 m double-line wall on WALL layer (20 m line length -> 10 m centerline)
        { layer: 'WALL', start: [5, 10], end: [15, 10] },
        { layer: 'WALL', start: [5, 10.115], end: [15, 10.115] },
        // Grid lines inside bottom-right title cell on layer '0' (must be fenced out)
        { layer: '0', start: [36, 1], end: [49, 1] },
        { layer: '0', start: [36, 2], end: [49, 2] },
      ],
      polylines: [
        // Outer border on layer '0'
        { layer: '0', closed: true, points: [[0, 0], [50, 0], [50, 30], [0, 30]] },
        // Bottom-left General Notes box on layer '0' (35 x 3.4 m)
        { layer: '0', closed: true, points: [[0, 0], [35, 0], [35, 3.4], [0, 3.4]] },
        // Adjacent bottom-right title box on layer '0'
        { layer: '0', closed: true, points: [[35, 0], [50, 0], [50, 3.4], [35, 3.4]] },
      ],
      arcs_circles: [],
      texts: [
        { layer: '0', text: '1. ALL DIMENSIONS ARE IN METERS.', x: 4, y: 2.5 },
        { layer: '0', text: '2. BALCONY RAILING & KITCHEN PLATFORM AS PER DETAIL.', x: 4, y: 1.5 },
        { layer: '0', text: 'BALCONY', x: 18, y: 1.5 },
      ],
      hatches: [],
      inserts: [],
    };

    const layerStats = analyzeCadLayers(rawWithLayer0TitleBlock, 'architectural');
    const layer0 = layerStats.find((l) => l.name === '0');
    expect(layer0?.lineLengthM ?? 0).toBe(0);
    expect(layer0?.closedAreaM2 ?? 0).toBe(0);

    const res = inferArchitecturalFromCad(rawWithLayer0TitleBlock);
    expect(res.excludedTitleZones.length).toBeGreaterThanOrEqual(1);
    expect(res.rooms.length).toBe(0);
    expect((res.paramPatch.extWallLengthM ?? 0) + (res.paramPatch.intWallLengthM ?? 0)).toBeCloseTo(10, 1);
  });

  test('purely geometric vertical_section and facade_elevation gate QTO to zero', () => {
    const geometricSection = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 30, max_y: 28, width: 30, height: 28 },
      active_sheet: { id: 's_sec', name: 'CROSS CUT A-A', title: 'CROSS CUT A-A', category: 'other' },
      lines: [],
      polylines: [3.8, 6.8, 9.8, 12.8].map((_, idx) => ({
        layer: 'SLAB',
        closed: true,
        points: [
          [4, 5 + idx * 3],
          [22, 5 + idx * 3],
          [22, 5.15 + idx * 3],
          [4, 5.15 + idx * 3],
        ],
      })),
      arcs_circles: [],
      texts: [3.8, 6.8, 9.8, 12.8].map((elev, idx) => ({
        layer: 'TEXT',
        text: `+${elev.toFixed(2)} MT.`,
        x: 24,
        y: 5 + idx * 3,
      })),
      hatches: [],
      inserts: [],
    };

    const secRes = inferArchitecturalFromCad(geometricSection);
    expect(secRes.viewType).toBe('vertical_section');
    expect(secRes.inferredFloorHeightM).toBeCloseTo(3.0, 2);
    expect(secRes.rooms.length).toBe(0);
    expect(secRes.paramPatch.extWallLengthM).toBe(0);
    expect(secRes.paramPatch.intWallLengthM).toBe(0);

    const elevRes = inferArchitecturalFromCad({
      ...geometricSection,
      active_sheet: { id: 's_el', name: 'FRONT ELEVATION', title: 'FRONT ELEVATION', category: 'elevation' },
      polylines: [],
    });
    expect(elevRes.viewType).toBe('facade_elevation');
    expect(elevRes.rooms.length).toBe(0);
    expect(elevRes.paramPatch.extWallLengthM).toBe(0);
  });

  test('parallel-ribbon pairing splits 110/115/230mm walls, deducts S-COL junctions, and separates 3-line railing vs 2-line parapet', () => {
    const raw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 30, max_y: 20, width: 30, height: 20 },
      lines: [
        // 110 mm partition wall (6 m)
        { layer: 'WALL', start: [2, 4], end: [8, 4] },
        { layer: 'WALL', start: [2, 4.11], end: [8, 4.11] },
        // 115 mm partition wall (4 m)
        { layer: 'WALL', start: [2, 7], end: [6, 7] },
        { layer: 'WALL', start: [2, 7.115], end: [6, 7.115] },
        // 230 mm exterior wall (8 m interrupted in middle by a 0.60 m wide S-COL column -> net 7.4 m)
        { layer: 'WALL', start: [10, 4], end: [18, 4] },
        { layer: 'WALL', start: [10, 4.23], end: [18, 4.23] },
        // 2-line masonry parapet (2.5 m, 115 mm)
        { layer: 'PARAPET', start: [2, 12], end: [4.5, 12] },
        { layer: 'PARAPET', start: [2, 12.115], end: [4.5, 12.115] },
        // 3-line glass railing (3.05 m, 40 mm spacing)
        { layer: 'GLASS RAILING', start: [6, 12], end: [9.05, 12] },
        { layer: 'GLASS RAILING', start: [6, 12.04], end: [9.05, 12.04] },
        { layer: 'GLASS RAILING', start: [6, 12.08], end: [9.05, 12.08] },
      ],
      polylines: [
        // 0.60 x 0.25 m RCC column sitting across the 230 mm wall at x = 13.7..14.3
        {
          layer: 'S-COL',
          closed: true,
          points: [[13.7, 3.98], [14.3, 3.98], [14.3, 4.25], [13.7, 4.25]],
        },
      ],
      arcs_circles: [],
      texts: [],
      hatches: [],
      inserts: [],
    };

    const res = inferArchitecturalFromCad(raw);
    expect(res.paramPatch.intWallLengthM).toBeCloseTo(10.0, 1);
    expect(res.paramPatch.extWallLengthM).toBeCloseTo(7.4, 1);
    expect(res.paramPatch.intWallThicknessM).toBe(0.115);
    expect(res.paramPatch.extWallThicknessM).toBe(0.23);
    expect(res.paramPatch.beamDepthM).toBe(0.45);
    expect(res.paramPatch.parapetWallLengthM).toBeCloseTo(2.5, 2);
    expect(res.paramPatch.railingLengthM).toBeCloseTo(3.05, 2);
  });
});
