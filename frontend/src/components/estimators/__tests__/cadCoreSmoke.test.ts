import { describe, expect, test } from 'vitest';
import {
  analyzeCadLayers,
  inferArchitecturalFromCad,
  inferLayerRole,
  parseDimTokenWithLabel,
  pointInPoly,
  extractBuildingStackFromSection,
  inferFloorMultiplierForSheet,
  computeBuildingStackRollup,
  inferPlumbingFromCad,
  inferElectricalFromCad,
  inferFireFromCad,
} from '../shared/cadLayerInference';
import { calculateArchTakeoff } from '../ArchitecturalEstimator/archMath';
import type {
  ArchitecturalParameters,
  OpeningDefinition,
  RoomDefinition,
  SheetEstimateRecord,
} from '../ArchitecturalEstimator/types';
import {
  extractLegendSectionSizes,
  isExactTokenMatch,
  scanStructuralTagsWithVerification,
} from '../../StructuralEstimator/tagScanner';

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

  test('[Issue #4] binds General Notes heights, parallel W/W1/V/SD/OPEN geometry, prime marks & unlabeled doors', () => {
    const raw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 24, max_y: 12, width: 24, height: 12 },
      texts: [
        // Fenced title block & general notes
        { text: 'GENERAL NOTES :-', x: 18.5, y: 6.0, layer: 'TEXT', height: 0.15 },
        { text: 'ALL DOOR HEIGHT 2140MM  &  (SD. BEAM BOTTOM)', x: 18.5, y: 5.5, layer: 'TEXT', height: 0.12 },
        { text: 'WINDOW SILL HEIGHT 760 MM.', x: 18.5, y: 5.0, layer: 'TEXT', height: 0.12 },
        { text: 'KITCHEN WINDOW SILL HEIGHT 1220 MM.', x: 18.5, y: 4.5, layer: 'TEXT', height: 0.12 },
        // Plan opening marks
        { text: 'W', x: 2.0, y: 0.8, layer: 'TEXT', height: 0.12 },
        { text: 'W1', x: 5.22, y: 0.8, layer: 'TEXT', height: 0.12 },
        { text: 'V', x: 7.225, y: 0.8, layer: 'TEXT', height: 0.12 },
        { text: 'V', x: 7.225, y: 2.0, layer: 'TEXT', height: 0.12 },
        { text: 'SD', x: 10.915, y: 0.8, layer: 'TEXT', height: 0.12 },
        { text: 'OPEN', x: 14.525, y: 0.8, layer: 'TEXT', height: 0.12 },
        { text: 'D1', x: 2.0, y: 5.2, layer: 'TEXT', height: 0.12 },
        { text: "D2'", x: 6.0, y: 5.2, layer: 'TEXT', height: 0.12 },
      ],
      lines: [
        // Fenced TITEL BLOCK border
        { layer: 'TITEL BLOCK', start: [18.0, 1.0], end: [23.5, 1.0] },
        { layer: 'TITEL BLOCK', start: [23.5, 1.0], end: [23.5, 7.0] },
        { layer: 'TITEL BLOCK', start: [23.5, 7.0], end: [18.0, 7.0] },
        { layer: 'TITEL BLOCK', start: [18.0, 7.0], end: [18.0, 1.0] },
        // W: 1.50m (x 1.25..2.75, y 1.00..1.12)
        { layer: 'WINDOW', start: [1.25, 1.0], end: [2.75, 1.0] },
        { layer: 'WINDOW', start: [1.25, 1.12], end: [2.75, 1.12] },
        // W1: 0.44m kitchen window (x 5.00..5.44, y 1.00..1.12)
        { layer: 'WINDOW', start: [5.0, 1.0], end: [5.44, 1.0] },
        { layer: 'WINDOW', start: [5.0, 1.12], end: [5.44, 1.12] },
        // Adjacent V pairs separated by 0.80m (> 0.16m gap) so they do not merge
        { layer: 'WINDOW', start: [7.0, 1.0], end: [7.45, 1.0] },
        { layer: 'WINDOW', start: [7.0, 1.1], end: [7.45, 1.1] },
        { layer: 'WINDOW', start: [7.0, 1.9], end: [7.45, 1.9] },
        { layer: 'WINDOW', start: [7.0, 2.0], end: [7.45, 2.0] },
        // SD: 1.83m sliding door (x 10.00..11.83, y 1.00..1.10)
        { layer: 'WINDOW', start: [10.0, 1.0], end: [11.83, 1.0] },
        { layer: 'WINDOW', start: [10.0, 1.1], end: [11.83, 1.1] },
        // OPEN: 3.05m cased opening (x 13.00..16.05, y 1.00..1.12)
        { layer: 'OPEN', start: [13.0, 1.0], end: [16.05, 1.0] },
        { layer: 'OPEN', start: [13.0, 1.12], end: [16.05, 1.12] },
        // D1 labeled (0.90m)
        { layer: 'DOOR', start: [2.0, 5.0], end: [2.0, 5.9] },
        // Unlabeled 0.90m door -> inherits D1
        { layer: 'DOOR', start: [4.0, 5.0], end: [4.0, 5.9] },
        // D2' labeled (0.79m)
        { layer: 'DOOR', start: [6.0, 5.0], end: [6.0, 5.79] },
      ],
      polylines: [],
      arcs_circles: [],
      hatches: [],
      inserts: [],
    };

    const res = inferArchitecturalFromCad(raw);
    const byMark = new Map(res.openings.map((o) => [o.mark, o]));

    expect(byMark.get('W')?.widthM).toBeCloseTo(1.5, 2);
    expect(byMark.get('W')?.heightM).toBeCloseTo(2.24, 2);
    expect(byMark.get('W')?.instances?.length).toBe(1);

    expect(byMark.get('W1')?.widthM).toBeCloseTo(0.44, 2);
    expect(byMark.get('W1')?.heightM).toBeCloseTo(1.78, 2);

    expect(byMark.get('V')?.count).toBe(2);
    expect(byMark.get('V')?.heightM).toBeCloseTo(0.6, 2);

    expect(byMark.get('SD')?.type).toBe('sliding_door');
    expect(byMark.get('SD')?.widthM).toBeCloseTo(1.83, 2);
    expect(byMark.get('SD')?.heightM).toBeCloseTo(3.0, 2);

    expect(byMark.get('OPEN')?.type).toBe('opening');
    expect(byMark.get('OPEN')?.widthM).toBeCloseTo(3.05, 2);
    expect(byMark.get('OPEN')?.heightM).toBeCloseTo(3.0, 2);

    expect(byMark.get('D1')?.count).toBe(2);
    expect(byMark.get("D2'")?.count).toBe(1);
    expect(byMark.get("D2'")?.widthM).toBeCloseTo(0.79, 2);
  });

  test('[Issue #5] DCEL polygonizer handles L-rooms, 3.05m bridges, column holes, symmetry repeats, SHOP 1 & LIFT/CUTOUT voids', () => {
    const raw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 30, max_y: 20, width: 30, height: 20 },
      texts: [
        { text: 'BEDROOM', x: 2.0, y: 2.0, layer: 'ROOM TEXT' },
        // Symmetry repeat at x=6..10, y=0..3 has NO text label!
        { text: 'DRAWING ROOM', x: 14.0, y: 2.0, layer: 'ROOM TEXT' },
        { text: 'LIFT', x: 21.0, y: 1.5, layer: 'ROOM TEXT' },
        // X-crossed cutout at x=20..22, y=3..5 with NO text label
        // SHOP 1 at x=24..28, y=0..4
        { text: '1', x: 26.0, y: 2.0, layer: 'S - COP COL' },
        // Open H.P PARKING with 2 repeated labels + 1 interior column
        { text: 'H.P PARKING', x: 4.0, y: 10.0, layer: 'ROOM TEXT' },
        { text: 'H.P PARKING', x: 12.0, y: 10.0, layer: 'ROOM TEXT' },
      ],
      lines: [
        // Labeled BEDROOM 4x3 = 12 m² (x:0..4, y:0..3)
        { layer: 'WALL', start: [0, 0], end: [4, 0] },
        { layer: 'WALL', start: [4, 0], end: [4, 3] },
        { layer: 'WALL', start: [4, 3], end: [0, 3] },
        { layer: 'WALL', start: [0, 3], end: [0, 0] },
        // Unlabeled symmetry BEDROOM 4x3 = 12 m² (x:6..10, y:0..3)
        { layer: 'WALL', start: [6, 0], end: [10, 0] },
        { layer: 'WALL', start: [10, 0], end: [10, 3] },
        { layer: 'WALL', start: [10, 3], end: [6, 3] },
        { layer: 'WALL', start: [6, 3], end: [6, 0] },
        // DRAWING ROOM 5x4 with a 3.05 m OPEN gap along bottom (x:13..16.05 open)
        { layer: 'WALL', start: [12, 0], end: [13, 0] },
        { layer: 'OPEN', start: [13, 0], end: [16.05, 0] },
        { layer: 'WALL', start: [16.05, 0], end: [17, 0] },
        { layer: 'WALL', start: [17, 0], end: [17, 4] },
        { layer: 'WALL', start: [17, 4], end: [12, 4] },
        { layer: 'WALL', start: [12, 4], end: [12, 0] },
        // LIFT box (x:20..22, y:0..3)
        { layer: 'WALL', start: [20, 0], end: [22, 0] },
        { layer: 'WALL', start: [22, 0], end: [22, 3] },
        { layer: 'WALL', start: [22, 3], end: [20, 3] },
        { layer: 'WALL', start: [20, 3], end: [20, 0] },
        // Diagonal X-crossed CUTOUT box (x:20..22, y:3..5)
        { layer: 'WALL', start: [22, 3], end: [22, 5] },
        { layer: 'WALL', start: [22, 5], end: [20, 5] },
        { layer: 'WALL', start: [20, 5], end: [20, 3] },
        { layer: 'PROJECTION', start: [20, 3], end: [22, 5] },
        { layer: 'PROJECTION', start: [20, 5], end: [22, 3] },
        // SHOP 1 box sealed by DOOR & WIN. shutter (x:24..28, y:0..4)
        { layer: 'WALL', start: [24, 0], end: [28, 0] },
        { layer: 'DOOR & WIN.', start: [28, 0], end: [28, 4] },
        { layer: 'WALL', start: [28, 4], end: [24, 4] },
        { layer: 'WALL', start: [24, 4], end: [24, 0] },
        // Open H.P PARKING perimeter (x:2..16, y:8..14 -> 84 m²)
        { layer: 'WALL', start: [2, 8], end: [16, 8] },
        { layer: 'WALL', start: [16, 8], end: [16, 14] },
        { layer: 'WALL', start: [16, 14], end: [2, 14] },
        { layer: 'WALL', start: [2, 14], end: [2, 8] },
      ],
      polylines: [
        // Interior S-COL 0.5x0.5 = 0.25 m² inside H.P PARKING -> net area 83.75 m²
        {
          layer: 'S-COL',
          closed: true,
          points: [[8, 10], [8.5, 10], [8.5, 10.5], [8, 10.5]],
        },
      ],
      arcs_circles: [],
      hatches: [],
      inserts: [],
    };

    const res = inferArchitecturalFromCad(raw);
    const bedrooms = res.rooms.filter((r) => r.name === 'BEDROOM');
    const drawings = res.rooms.filter((r) => r.name === 'DRAWING ROOM');
    const shops = res.rooms.filter((r) => r.name === 'SHOP 1');
    const parkings = res.rooms.filter((r) => r.name === 'H.P PARKING');

    expect(bedrooms.length).toBe(2);
    expect(drawings.length).toBe(1);
    expect(drawings[0].areaM2).toBeCloseTo(20, 1);
    expect(shops.length).toBe(1);
    expect(parkings.length).toBe(1);
    expect(parkings[0].holes?.length).toBe(1);
    expect(parkings[0].areaM2).toBeCloseTo(83.75, 1);
    expect(res.excludedVoids?.some((v) => v.kind === 'lift')).toBe(true);
    expect(res.excludedVoids?.some((v) => v.kind === 'cutout')).toBe(true);
  });

  test('[Issue #6] extracts S-COL columns, SUNK slabs, Chajja projections, STAIR cores, shaft plaster, and Structural tag fallback', () => {
    expect(inferLayerRole('SUNK', 'architectural')).toBe('sunk_slab');
    expect(inferLayerRole('BALCONY SUNK', 'architectural')).toBe('sunk_slab');
    expect(inferLayerRole('PROJECTINO', 'architectural')).toBe('projection');
    expect(inferLayerRole('PROJ.TEXT', 'architectural')).toBe('annotation');

    const raw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 24, max_y: 16, width: 24, height: 16 },
      texts: [
        { text: '150 MM SUNK IN TOILET', x: 20.5, y: 2.0, layer: 'TITEL BLOCK' },
        { text: '75 MM SUNK IN BALCONY', x: 20.5, y: 1.5, layer: 'TITEL BLOCK' },
        { text: '0.600 mt. wide Projection @ bb Lvl.', x: 4.0, y: 12.6, layer: 'ROOM TEXT' },
        { text: 'LIFT', x: 16.0, y: 11.0, layer: 'ROOM TEXT' },
        { text: 'UP', x: 11.5, y: 9.0, layer: 'ROOM TEXT' },
      ],
      lines: [
        // Fenced title block holding a tiny 0.40 m² sunk swatch that must be ignored
        { layer: 'TITEL BLOCK', start: [19, 0.5], end: [23.5, 0.5] },
        { layer: 'TITEL BLOCK', start: [23.5, 0.5], end: [23.5, 4.0] },
        { layer: 'TITEL BLOCK', start: [23.5, 4.0], end: [19, 4.0] },
        { layer: 'TITEL BLOCK', start: [19, 4.0], end: [19, 0.5] },
        // Orthogonal chajja projection + diagonal X-cross cutout line (must be excluded)
        { layer: 'PROJECTINO', start: [2.0, 12.0], end: [6.0, 12.0] },
        { layer: 'PROJECTION', start: [14.0, 1.0], end: [16.0, 3.0] },
        { layer: 'PROJECTION', start: [14.0, 3.0], end: [16.0, 1.0] },
        // Parallel STAIR treads (6 treads @ 0.25m, 1.2m wide)
        ...[0, 1, 2, 3, 4, 5].map((i) => ({
          layer: 'STAIR',
          start: [10.0 + i * 0.25, 8.0],
          end: [10.0 + i * 0.25, 9.2],
        })),
        // LIFT box
        { layer: 'WALL', start: [15, 10], end: [17, 10] },
        { layer: 'WALL', start: [17, 10], end: [17, 12] },
        { layer: 'WALL', start: [17, 12], end: [15, 12] },
        { layer: 'WALL', start: [15, 12], end: [15, 10] },
      ],
      polylines: [
        // Rectangular 0.30x0.60 S-COL column + L-shaped S-COL column
        {
          layer: 'S-COL',
          closed: true,
          points: [[2, 2], [2.3, 2], [2.3, 2.6], [2, 2.6]],
        },
        {
          layer: 'S-COL',
          closed: true,
          points: [[4, 2], [4.9, 2], [4.9, 2.3], [4.3, 2.3], [4.3, 2.9], [4, 2.9]],
        },
        // Toilet sunk (2.0 x 1.2 = 2.4 m²) & Balcony sunk (3.0 x 1.1 = 3.3 m²) + tiny swatch inside fence
        {
          layer: 'SUNK',
          closed: true,
          points: [[1, 6], [3, 6], [3, 7.2], [1, 7.2]],
        },
        {
          layer: 'BALCONY SUNK',
          closed: true,
          points: [[5, 6], [8, 6], [8, 7.1], [5, 7.1]],
        },
        {
          layer: 'SUNK',
          closed: true,
          points: [[19.5, 2.5], [20.3, 2.5], [20.3, 3.0], [19.5, 3.0]],
        },
      ],
      hatches: [
        // Overlapping S-COL hatch on [2,2] (deduplicated!) + standalone WASH SUNK hatch (1.5 x 1.5 = 2.25 m²)
        {
          layer: 'S-COL',
          points: [[2, 2], [2.3, 2], [2.3, 2.6], [2, 2.6]],
        },
        {
          layer: 'WASH SUNK',
          points: [[10, 2], [11.5, 2], [11.5, 3.5], [10, 3.5]],
        },
      ],
      arcs_circles: [],
      inserts: [],
    };

    const res = inferArchitecturalFromCad(raw);
    expect(res.columns?.length).toBe(2);
    expect(res.columns?.some((c) => c.isLShaped)).toBe(true);
    expect(res.columns?.[0].widthMm).toBe(300);
    expect(res.columns?.[0].depthMm).toBe(600);

    expect(res.sunkSlabs?.length).toBe(3);
    const toiletSunk = res.sunkSlabs?.find((s) => s.kind === 'toilet');
    const balSunk = res.sunkSlabs?.find((s) => s.kind === 'balcony');
    const washSunk = res.sunkSlabs?.find((s) => s.kind === 'wash');
    expect(toiletSunk?.depthMm).toBe(150);
    expect(toiletSunk?.areaM2).toBeCloseTo(2.4, 1);
    expect(balSunk?.depthMm).toBe(75);
    expect(balSunk?.areaM2).toBeCloseTo(3.3, 1);
    expect(washSunk?.depthMm).toBe(150);

    expect(res.projections?.length).toBe(1);
    expect(res.projections?.[0].lengthM).toBeCloseTo(4.0, 2);
    expect(res.projections?.[0].widthM).toBeCloseTo(0.6, 2);
    expect(res.projections?.[0].areaM2).toBeCloseTo(2.4, 2);

    expect(res.staircases?.length).toBe(1);
    expect(res.staircases?.[0].treadCount).toBe(6);

    const liftVoid = res.excludedVoids?.find((v) => v.kind === 'lift');
    expect(liftVoid?.perimeterM).toBeCloseTo(8.0, 1);
    expect(liftVoid?.shaftPlasterM2).toBeCloseTo(24.0, 1);

    // Structural tagScanner geometric S-COL fallback (no C1/C2 texts present)
    const structCols = scanStructuralTagsWithVerification(raw.texts, 'column', [], {
      polylines: raw.polylines,
      hatches: raw.hatches,
      scaleToM: 1.0,
    });
    expect(structCols.length).toBe(2);
    expect(structCols.reduce((a, c) => a + c.countOnLayout, 0)).toBe(2);
    expect(structCols[0].sizeSource).toBe('geometry');
  });

  test('[Issue #7] extracts 3.80m plinth, 3.00m storey & 0.45m beam depth from Section and rolls up multi-floor stack', () => {
    const secRaw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 30, max_y: 28, width: 30, height: 28 },
      active_sheet: { id: 's_sec', name: 'SECTION - BB', category: 'section' },
      lines: [],
      polylines: [3.8, 6.8, 9.8, 12.8, 15.8, 18.8].map((y) => ({
        layer: 'SLAB',
        closed: true,
        points: [
          [4, y],
          [22, y],
          [22, y + 0.15],
          [4, y + 0.15],
        ],
      })),
      arcs_circles: [],
      texts: [
        { layer: 'text', text: '+3.80 MT.', x: 25, y: 3.8 },
        { layer: 'text', text: 'GROUND FLOOR SLAB LVL.', x: 24, y: 4.1 },
        { layer: 'text', text: 'BEAM BOTTOM LVL', x: 24, y: 3.25 },
        { layer: '01_Shreem_Dim', text: '0.45', x: 22.5, y: 3.6 },
        ...[6.8, 9.8, 12.8, 15.8, 18.8].flatMap((y, idx) => [
          { layer: 'text', text: `+${y.toFixed(2)} MT.`, x: 25, y },
          { layer: 'text', text: `${idx + 1} FLOOR SLAB LVL.`, x: 24, y: y + 0.3 },
          { layer: 'text', text: 'BEAM BOTTOM LVL', x: 24, y: y - 0.5 },
          { layer: '01_Shreem_Dim', text: '0.45', x: 22.5, y: y - 0.1 },
        ]),
        { layer: 'text', text: '+21.40 MT.', x: 25, y: 21.4 },
        { layer: 'text', text: 'STAIR CABIN SLAB LVL.', x: 24, y: 21.7 },
      ],
      hatches: [],
      inserts: [],
    };

    const stack = extractBuildingStackFromSection(secRaw, 'SECTION - BB', 's_sec');
    expect(stack).not.toBeNull();
    expect(stack!.plinthHeightM).toBeCloseTo(3.8, 2);
    expect(stack!.typicalStoreyHeightM).toBeCloseTo(3.0, 2);
    expect(stack!.beamDepthM).toBeCloseTo(0.45, 2);
    expect(stack!.clearTypicalHeightM).toBeCloseTo(2.55, 2);
    expect(stack!.clearPlinthHeightM).toBeCloseTo(3.35, 2);
    expect(stack!.totalUpperFloors).toBe(5);

    const floorNames = [
      'GROUND FLOOR',
      '1ST FLOOR',
      'TYPICAL FLOOR PLAN',
      '5TH FLOOR',
      'TERRACE FLOOR',
    ];
    expect(inferFloorMultiplierForSheet('GROUND FLOOR', floorNames, stack)).toBe(1);
    expect(inferFloorMultiplierForSheet('1ST FLOOR', floorNames, stack)).toBe(1);
    expect(inferFloorMultiplierForSheet('TYPICAL FLOOR PLAN', floorNames, stack)).toBe(3);

    const mkSummary = (masonry: number, floor: number, cost: number) => ({
      clearWallHeightM: 2.55,
      grossWallAreaM2: 100,
      totalOpeningsAreaM2: 10,
      netExtWallAreaM2: 45,
      netIntWallAreaM2: 45,
      extMasonryVolumeM3: masonry * 0.5,
      intMasonryVolumeM3: masonry * 0.5,
      railingLengthM: 0,
      railingCost: 0,
      totalMasonryVolumeM3: masonry,
      singleBlockVolumeM3: 0.018,
      totalBlocksRequired: masonry * 55,
      internalPlasterAreaM2: 80,
      externalPlasterAreaM2: 40,
      ceilingPlasterAreaM2: floor,
      totalFlooringAreaM2: floor,
      totalSkirtingLengthM: 20,
      doorsCount: 2,
      windowsCount: 2,
      ventilatorsCount: 0,
      openingsCost: 10000,
      openingSchedule: [
        {
          id: 'op1',
          mark: 'D1',
          type: 'door' as const,
          description: 'Door',
          sizeLabel: '0.90 × 2.14 m',
          widthM: 0.9,
          heightM: 2.14,
          unitAreaM2: 1.93,
          count: 4,
          totalAreaM2: 7.72,
          unitRate: 4200,
          amount: 32424,
        },
      ],
      orderQuantities: [
        {
          id: 'blocks',
          category: 'masonry' as const,
          item: 'AAC Blocks',
          netQuantity: masonry * 55,
          netUnit: 'nos',
          orderQuantity: masonry * 55,
          commercialUnit: 'nos',
          specification: '600x200x150',
          estimatedCost: masonry * 4500,
        },
      ],
      flooringCost: 0,
      skirtingCost: 0,
      ancillaryCost: 0,
      flooringBreakdown: [],
      ancillarySchedules: [],
      totalCost: cost,
    });

    const baseParams = { floorHeightM: 3.0, beamDepthM: 0.45 } as ArchitecturalParameters;
    const records: SheetEstimateRecord[] = [
      {
        sheetId: 'g',
        sheetName: 'GROUND FLOOR',
        updatedAt: '',
        parameters: { ...baseParams, floorHeightM: 3.8 },
        rooms: [],
        openings: [],
        summary: mkSummary(20, 100, 500000),
        floorMultiplier: 1,
      },
      {
        sheetId: 'typ',
        sheetName: 'TYPICAL FLOOR PLAN',
        updatedAt: '',
        parameters: baseParams,
        rooms: [],
        openings: [],
        summary: mkSummary(100, 600, 2000000),
        floorMultiplier: 3,
      },
    ];

    const rollup = computeBuildingStackRollup(records);
    expect(rollup.totalFloorsCount).toBe(4);
    expect(rollup.masonryM3).toBeCloseTo(320, 1);
    expect(rollup.flooringM2).toBeCloseTo(1900, 1);
    expect(rollup.totalCost).toBe(6500000);
    expect(rollup.openings[0].count).toBe(16);
  });

  test('[Issue #8] MEP layer inference rejects architectural layers (ms pipe, walls, drawing) and distinguishes measured vs parametric_allowance', () => {
    // Non-MEP architectural/structural layers must not hijack MEP roles
    expect(inferLayerRole('ms pipe', 'plumbing')).toBe('general');
    expect(inferLayerRole('ms pipe', 'fire')).toBe('general');
    expect(inferLayerRole('DRAWING', 'electrical')).toBe('general');
    expect(inferLayerRole('FACADE', 'electrical')).toBe('general');
    expect(inferLayerRole('100MM WALL', 'plumbing')).toBe('general');
    expect(inferLayerRole('GLASS RAILING', 'fire')).toBe('general');

    // Genuine MEP layers still classify accurately
    expect(inferLayerRole('P-CPVC-20', 'plumbing')).toBe('supply_20');
    expect(inferLayerRole('PHE-SWR-110', 'plumbing')).toBe('drain_110');
    expect(inferLayerRole('E-LIGHT', 'electrical')).toBe('light');
    expect(inferLayerRole('E-CONDUIT', 'electrical')).toBe('conduit');
    expect(inferLayerRole('FP-SPRINKLER', 'fire')).toBe('sprinkler');
    expect(inferLayerRole('FF-RISER-150', 'fire')).toBe('riser_pipe');
    expect(inferLayerRole('FIRE-BRANCH-50', 'fire')).toBe('branch_pipe');

    const archOnlyRaw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 10, max_y: 8, width: 10, height: 8 },
      lines: [
        { layer: 'ms pipe', start: [0, 0], end: [10, 0] },
        { layer: 'WALL', start: [0, 0], end: [0, 8] },
        { layer: 'WALL', start: [0, 8], end: [10, 8] },
        { layer: 'WALL', start: [10, 8], end: [10, 0] },
        { layer: 'WALL', start: [10, 0], end: [0, 0] },
      ],
      polylines: [],
      arcs_circles: [],
      texts: [{ layer: 'ROOM TEXT', text: 'TOILET', x: 5, y: 4 }],
    };

    const plumbParam = inferPlumbingFromCad(archOnlyRaw);
    expect(plumbParam.measurementMode).toBe('parametric_allowance');
    expect(plumbParam.measuredPipeM).toBe(0);

    const elecParam = inferElectricalFromCad(archOnlyRaw);
    expect(elecParam.measurementMode).toBe('parametric_allowance');
    expect(elecParam.measuredConduitM).toBe(0);

    const fireParam = inferFireFromCad(archOnlyRaw);
    expect(fireParam.measurementMode).toBe('parametric_allowance');
    expect(fireParam.measuredPipeM).toBe(0);

    const explicitMepRaw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 10, max_y: 8, width: 10, height: 8 },
      lines: [
        { layer: 'P-CPVC-20', start: [0, 1], end: [8, 1] },
        { layer: 'E-CONDUIT', start: [0, 2], end: [9, 2] },
        { layer: 'FF-RISER-150', start: [1, 0], end: [1, 8] },
      ],
      polylines: [],
      arcs_circles: [{ layer: 'E-LIGHT', center: [3, 3], radius: 0.2 }],
      texts: [],
    };
    expect(inferPlumbingFromCad(explicitMepRaw).measurementMode).toBe('measured');
    expect(inferPlumbingFromCad(explicitMepRaw).measuredPipeM).toBeCloseTo(8, 1);
    expect(inferElectricalFromCad(explicitMepRaw).measurementMode).toBe('measured');
    expect(inferElectricalFromCad(explicitMepRaw).measuredConduitM).toBeCloseTo(9, 1);
    expect(inferFireFromCad(explicitMepRaw).measurementMode).toBe('measured');
    expect(inferFireFromCad(explicitMepRaw).measuredPipeM).toBeCloseTo(8, 1);
  });
});
