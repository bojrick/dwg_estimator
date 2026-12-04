import { describe, expect, test } from 'vitest';
import {
  analyzeCadLayers,
  classifySheetViewType,
  inferArchitecturalFromCad,
  inferElectricalFromCad,
  inferLayerRole,
} from '../shared/cadLayerInference';
import { calculateArchTakeoff } from '../ArchitecturalEstimator/archMath';
import { calculateElectricalTakeoff } from '../ElectricalEstimator/electricalMath';
import { isElecCacheStale } from '../ElectricalEstimator/ElectricalEstimatorPage';
import { CURRENT_ELEC_INFERENCE_VERSION } from '../ElectricalEstimator/types';
import {
  ARCH_ROLE_OPTIONS,
  isArchCacheStale,
} from '../ArchitecturalEstimator/ArchitecturalEstimatorPage';
import {
  CURRENT_ARCH_INFERENCE_VERSION,
  type ArchitecturalParameters,
} from '../ArchitecturalEstimator/types';
import { loadCadFixture } from './fixtures/loadFixture';

const DEFAULT_ARCH_PARAMS: ArchitecturalParameters = {
  floorHeightM: 3.0,
  extWallLengthM: 40.0,
  intWallLengthM: 25.0,
  extWallThicknessM: 0.23,
  intWallThicknessM: 0.115,
  parapetWallHeightM: 1.0,
  parapetWallThicknessM: 0.115,
  parapetWallLengthM: 0,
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

const plan18TypicalRaw = loadCadFixture('plan18_sheet12_typical_floor.json.gz');
const plan18GroundRaw = loadCadFixture('plan18_sheet18_ground_floor.json.gz');
const plan20ElecRaw = loadCadFixture('plan20_sheet1_electrical.json.gz');
const plan22StructRaw = loadCadFixture('plan22_structural_slabs_beams.json.gz');

const p18TypInf = inferArchitecturalFromCad(plan18TypicalRaw, null, {});
const p18TypTakeoff = calculateArchTakeoff(
  { ...DEFAULT_ARCH_PARAMS, ...p18TypInf.paramPatch },
  p18TypInf.rooms,
  p18TypInf.openings
);
const p18GndInf = inferArchitecturalFromCad(plan18GroundRaw, null, {});
const p20ElecInf = inferElectricalFromCad(plan20ElecRaw, null, {});

describe('Round-2 Multi-Plan & Cross-Discipline Golden Suite (Issue #10)', () => {
  test('sanitized Plan #18, Plan #20, and Plan #22 fixtures load cleanly with zero PII', () => {
    expect(plan18TypicalRaw.active_sheet?.id).toBe('sheet_12');
    expect(plan18GroundRaw.active_sheet?.id).toBe('sheet_18');
    expect(plan20ElecRaw.active_sheet?.id).toBe('sheet_1');
    expect((plan22StructRaw.sheets || []).length).toBeGreaterThanOrEqual(2);

    const serialized = [
      ...(plan18TypicalRaw.texts || []).map((t: any) => t.text || ''),
      ...(plan18GroundRaw.texts || []).map((t: any) => t.text || ''),
      ...(plan20ElecRaw.texts || []).map((t: any) => t.text || ''),
      ...(plan22StructRaw.texts || []).map((t: any) => t.text || ''),
    ].join('\n');
    expect(serialized).not.toMatch(/\bSHREEM\b/i);
    expect(serialized).not.toMatch(/\bMANSA\b/i);
    expect(serialized).not.toMatch(/PRAJAPATI/i);
    expect(serialized).not.toMatch(/(?:\+91[\s-]?)?[6-9]\d{9}\b/);
  });

  test('prints Round-2 Cross-Plan QTO Scorecard', () => {
    const p18Shops = p18GndInf.rooms.filter((r) => /\bshop\b/i.test(r.name)).length;
    const p18FalseEnclosed = p18GndInf.rooms.filter(
      (r) => /^Enclosed Room/i.test(r.name) && r.areaM2 > 200
    ).length;
    const p18Stores = p18TypInf.rooms.filter((r) => /\bstore\b/i.test(r.name)).length;
    const elecTotalPts = p20ElecInf.points.reduce((a, p) => a + p.count, 0);

    console.table([
      {
        Benchmark: 'Plan #18 Typical Stores',
        Current: String(p18Stores),
        Target: '8 (Issues #12)',
      },
      {
        Benchmark: 'Plan #18 Typical Flooring (m²)',
        Current: p18TypTakeoff.totalFlooringAreaM2.toFixed(1),
        Target: '~655–725 m²',
      },
      {
        Benchmark: 'Plan #18 Ground Parking / False Enclosed >200m²',
        Current: `${p18GndInf.rooms.length} room (${p18Shops} Shops) / ${p18FalseEnclosed} setback leak`,
        Target: '0 setback leaks, H.P PARKING concrete (#12)',
      },
      {
        Benchmark: 'Plan #20 Electrical Mode & Conduit (m)',
        Current: `${p20ElecInf.measurementMode} (${p20ElecInf.measuredConduitM}m)`,
        Target: 'measured · >0m E-CONDUIT (#14)',
      },
      {
        Benchmark: 'Plan #20 Electrical Points',
        Current: String(elecTotalPts),
        Target: 'E-AC, E-5A RAW, E-LDB, E-CEILING LTG (#14)',
      },
      {
        Benchmark: 'Plan #22 Structural Sheets',
        Current: String((plan22StructRaw.sheets || []).length),
        Target: 'Slabs + Beams + Floor Plan (#15)',
      },
    ]);
    expect(plan20ElecRaw.lines.length).toBeGreaterThan(500);
  });

  // --- Strict Issue #11-#16 target gates (auto-promote to passing test() as each issue is fixed) ---

  test('[Issue #11] A-WALL-EXT / A-WALL-INT AIA layers polygonize into closed DCEL rooms', () => {
    const aiaRaw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 12, max_y: 10, width: 12, height: 10 },
      lines: [
        // Closed 4m x 5m room on A-WALL-EXT (ext_wall) & A-WALL-INT (int_wall)
        { layer: 'A-WALL-EXT', start: [2, 2], end: [6, 2] },
        { layer: 'A-WALL-EXT', start: [6, 2], end: [6, 7] },
        { layer: 'A-WALL-INT', start: [6, 7], end: [2, 7] },
        { layer: 'A-WALL-INT', start: [2, 7], end: [2, 2] },
      ],
      polylines: [],
      arcs_circles: [],
      texts: [{ layer: 'A-TEXT', text: 'OFFICE ROOM', x: 4, y: 4.5 }],
      hatches: [],
      inserts: [],
    };
    expect(inferLayerRole('A-WALL-EXT', 'architectural')).toBe('ext_wall');
    expect(inferLayerRole('A-WALL-INT', 'architectural')).toBe('int_wall');
    const res = inferArchitecturalFromCad(aiaRaw, null, {});
    expect(res.rooms.length).toBeGreaterThanOrEqual(1);
    expect(res.rooms[0]?.areaM2).toBeCloseTo(20, 0);
  });

  test('[Issue #11] NSAC title-stamped floor plan with DETAIL/SCHEDULE subtitle classifies as floor_plan with rooms > 0', () => {
    const nsacRaw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 24, max_y: 18, width: 24, height: 18 },
      active_sheet: {
        id: 'nsac_f1',
        name: 'FIRST FLOOR PLAN & DOOR WINDOW SCHEDULE DETAILS',
        title: 'FIRST FLOOR PLAN & DOOR WINDOW SCHEDULE DETAILS',
      },
      sheets: [
        {
          id: 'nsac_f1',
          name: 'FIRST FLOOR PLAN & DOOR WINDOW SCHEDULE DETAILS',
          title: 'FIRST FLOOR PLAN & DOOR WINDOW SCHEDULE DETAILS',
          bbox: { min_x: 0, min_y: 0, max_x: 24, max_y: 18, width: 24, height: 18 },
        },
      ],
      lines: [
        { layer: 'WALL', start: [2, 2], end: [12, 2] },
        { layer: 'WALL', start: [12, 2], end: [12, 10] },
        { layer: 'WALL', start: [12, 10], end: [2, 10] },
        { layer: 'WALL', start: [2, 10], end: [2, 2] },
        { layer: 'WALL', start: [7, 2], end: [7, 10] },
      ],
      polylines: [],
      arcs_circles: [],
      texts: [
        { layer: 'TEXT', text: 'BED ROOM', x: 4.5, y: 6 },
        { layer: 'TEXT', text: 'LIVING', x: 9.5, y: 6 },
      ],
      hatches: [],
      inserts: [],
    };
    const cls = classifySheetViewType(nsacRaw);
    expect(cls.viewType).toBe('floor_plan');
    const res = inferArchitecturalFromCad(nsacRaw, null, {});
    expect(res.rooms.length).toBeGreaterThanOrEqual(2);
  });

  test('[Issue #11] ChemLab multi-line DOOR INSERT blocks group by insert position without exploding into phantom D_UNLABELED doors', () => {
    // One door block expanded into 3 parallel/framed lines on DOOR layer inside an insert bbox
    const inserts = [1, 2, 3].map((idx) => ({
      block_name: 'CHEM_DOOR_900',
      layer: 'DOOR',
      x: idx * 3,
      y: 4,
      width_raw: 0.9,
      depth_raw: 0.9,
      bbox: [idx * 3 - 0.1, 3.9, idx * 3 + 0.95, 4.95],
    }));
    const lines = inserts.flatMap((ins) => [
      { layer: 'DOOR', start: [ins.x, ins.y], end: [ins.x, ins.y + 0.9] },
      { layer: 'DOOR', start: [ins.x + 0.04, ins.y], end: [ins.x + 0.04, ins.y + 0.9] },
      { layer: 'DOOR', start: [ins.x, ins.y + 0.9], end: [ins.x + 0.04, ins.y + 0.9] },
    ]);
    const chemRaw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 16, max_y: 12, width: 16, height: 12 },
      lines,
      polylines: [
        { layer: 'WALL', closed: true, points: [[1, 1], [15, 1], [15, 11], [1, 11]] },
      ],
      arcs_circles: [],
      texts: [{ layer: 'TEXT', text: 'LAB 1', x: 8, y: 8 }],
      hatches: [],
      inserts,
    };
    const res = inferArchitecturalFromCad(chemRaw, null, {});
    const totalDoors = res.openings.reduce((a, o) => a + (o.count || 0), 0);
    // Today each parallel line in the door block becomes a separate door (6 instead of 3)
    expect(totalDoors).toBe(3);
  });

  test('[Issue #11] Elevation +0.00m datum rejects distant 5TH FLOOR SLAB LVL label and MEP counts INSERT fixture blocks', () => {
    const elevRaw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 30, max_y: 25, width: 30, height: 25 },
      active_sheet: { id: 'elev1', name: 'FRONT ELEVATION' },
      lines: [],
      polylines: [],
      arcs_circles: [],
      texts: [
        { layer: 'TEXT', text: '+0.00 MT.', x: 25, y: 1.0 },
        { layer: 'TEXT', text: '5TH. FLOOR SLAB LVL.', x: 24, y: 1.6 },
        { layer: 'TEXT', text: 'PLINTH LVL.', x: 24, y: 1.05 },
      ],
    };
    const cls = classifySheetViewType(elevRaw);
    expect(cls.viewType).toBe('facade_elevation');
    const zeroDatum = cls.sectionDatums.find((d) => Math.abs(d.elevationM) < 0.05);
    expect(zeroDatum?.label).toContain('PLINTH');
    expect(zeroDatum?.label).not.toContain('5TH');

    const mepInsertRaw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 10, max_y: 10, width: 10, height: 10 },
      lines: [],
      polylines: [],
      arcs_circles: [],
      texts: [],
      inserts: [
        { block_name: 'CEILING :: LIGHTS', layer: 'E-LTG', pos: [2, 2], width_raw: 0.4, depth_raw: 0.4 },
        { block_name: 'CEILING :: LIGHTS', layer: 'E-LTG', pos: [5, 2], width_raw: 0.4, depth_raw: 0.4 },
        { block_name: 'SWITCH BOARD', layer: 'E-SB', pos: [1, 5], width_raw: 0.2, depth_raw: 0.2 },
      ],
    };
    const elec = inferElectricalFromCad(mepInsertRaw);
    expect(elec.measurementMode).toBe('measured');
    expect(elec.points.find((p) => p.type === 'light')?.count).toBe(2);
    expect(elec.points.find((p) => p.type === 'socket_6a')?.count).toBe(1);
  });

  test('[Issue #12] Plan #18 eliminates Block C+D Stores leak & 416m² setback leak; synthetic 0-layer shop bay, Step 1 roles & v2 cache check pass', () => {
    expect(p18TypInf.rooms.filter((r) => /\bstore\b/i.test(r.name)).length).toBe(8);
    const bigEnclosed = p18GndInf.rooms.filter(
      (r) => /^Enclosed Room/i.test(r.name) && r.areaM2 > 200
    );
    expect(bigEnclosed.length).toBe(0);
    const p18Parking = p18GndInf.rooms.find((r) => /parking/i.test(r.name));
    expect(p18Parking?.floorFinish).toBe('concrete');

    // Synthetic '0'-layer commercial shop strip inside S-COL bounds detects all 5 Shops
    const shopRaw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 30, max_y: 12, width: 30, height: 12 },
      lines: [
        { layer: 'WALL', start: [2, 2], end: [22, 2] },
        { layer: 'WALL', start: [2, 8], end: [22, 8] },
        { layer: 'WALL', start: [2, 2], end: [2, 8] },
        { layer: 'DOOR & WIN.', start: [22, 2], end: [22, 8] },
        { layer: '0', start: [6, 2], end: [6, 8] },
        { layer: '0', start: [10, 2], end: [10, 8] },
        { layer: '0', start: [14, 2], end: [14, 8] },
        { layer: '0', start: [18, 2], end: [18, 8] },
      ],
      polylines: [],
      arcs_circles: [],
      texts: [
        { layer: 'TEXT', text: '1', x: 4, y: 5 },
        { layer: 'TEXT', text: '2', x: 8, y: 5 },
        { layer: 'TEXT', text: '3', x: 12, y: 5 },
        { layer: 'TEXT', text: '4', x: 16, y: 5 },
        { layer: 'TEXT', text: '5', x: 20, y: 5 },
      ],
    };
    const shopInf = inferArchitecturalFromCad(shopRaw, null, {});
    expect(shopInf.rooms.filter((r) => /\bshop\b/i.test(r.name)).length).toBe(5);

    // Step 1 role dropdown includes sunk_slab & projection + stale v1 cache detection
    const roleVals = new Set(ARCH_ROLE_OPTIONS.map((o) => o.value));
    expect(roleVals.has('sunk_slab')).toBe(true);
    expect(roleVals.has('projection')).toBe(true);
    expect(inferLayerRole('SUNK', 'architectural')).toBe('sunk_slab');
    expect(inferLayerRole('PROJECTINO', 'architectural')).toBe('projection');
    expect(isArchCacheStale({} as any)).toBe(false);
    expect(isArchCacheStale({ rooms: [{ id: 'r1' }] } as any)).toBe(true);
    expect(isArchCacheStale({ rooms: [{ id: 'r1' }], inferenceVersion: 1 } as any)).toBe(true);
    expect(
      isArchCacheStale({
        rooms: [{ id: 'r1' }],
        inferenceVersion: CURRENT_ARCH_INFERENCE_VERSION,
      } as any)
    ).toBe(false);
  });

  test('[Issue #14] Plan #20 classifies E-AC/E-5A RAW/E-LDB, clusters & dedups symbols, honors measured E-CONDUIT & handles NSAC/ChemLab + v2 cache', () => {
    const layers = analyzeCadLayers(plan20ElecRaw, 'electrical', null, {});
    const byName = new Map(layers.map((l) => [l.name, l.inferredRole]));
    expect(byName.get('E-AC')).toBe('power');
    expect(byName.get('E-5A RAW')).toBe('socket');
    expect(byName.get('E-LDB')).toBe('db');
    expect(byName.get('E-bracket light')).toBe('light');
    expect(byName.get('E-fan')).toBe('fan');
    expect(inferLayerRole('E-CAMERA', 'electrical')).toBe('socket');
    expect(inferLayerRole('E-5-15A RAW', 'electrical')).toBe('power');
    expect(inferLayerRole('E-CHIMNEY POINT', 'electrical')).toBe('power');
    expect(inferLayerRole('E-TV POINT', 'electrical')).toBe('socket');
    expect(p20ElecInf.measurementMode).toBe('measured');
    expect(p20ElecInf.measuredConduitM).toBeGreaterThan(100);
    expect(p20ElecInf.points.some((p) => p.type === 'distribution_board' && p.count >= 5)).toBe(true);
    expect(p20ElecInf.points.some((p) => p.type === 'ac_point' && p.count === 5)).toBe(true);
    expect(p20ElecInf.points.some((p) => p.type === 'socket_6a' && p.count > 10)).toBe(true);
    // E-T5 LTGG (33) + E-T5 CIRCLE (33) deduplicate within 0.45m; E-bracket light (30) + E-CEILING LTG (2) = 65 lights (no double-count)
    const lightItem = p20ElecInf.points.find((p) => p.type === 'light');
    expect(lightItem?.count).toBeGreaterThanOrEqual(60);
    expect(lightItem?.count).toBeLessThanOrEqual(70);
    expect((lightItem?.coords || []).length).toBe(lightItem?.count);

    const boq = calculateElectricalTakeoff(
      {
        floorHeightM: 3.0,
        averageRunBetweenPointsM: 3.5,
        loopingWastagePct: 15,
        rateConduitPerM: 110,
        rateWire1_5PerM: 18,
        rateWire2_5PerM: 28,
        rateWire4_0PerM: 45,
        ratePerPointLabor: 350,
        currency: '₹',
        ...p20ElecInf.paramPatch,
      },
      p20ElecInf.points
    );
    expect(boq.usedMeasuredConduit).toBe(true);
    expect(boq.wire2_5M).toBeGreaterThan(0);
    expect(boq.wire4_0M).toBeGreaterThan(0);

    // NSAC rectangular luminaire polylines + ChemLab INSERT electrical blocks (0 arcs)
    const nsacChemElec = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 20, max_y: 12, width: 20, height: 12 },
      lines: [],
      polylines: [
        { layer: 'E-LED-PANEL', closed: true, points: [[2, 2], [2.6, 2], [2.6, 2.6], [2, 2.6]] },
        { layer: 'E-LED-PANEL', closed: true, points: [[6, 2], [6.6, 2], [6.6, 2.6], [6, 2.6]] },
      ],
      arcs_circles: [],
      texts: [],
      inserts: [
        { block_name: 'SWITCH BOARD 12M', layer: 'E-SB', pos: [10, 4] },
        { block_name: 'CEILING LIGHTS', layer: 'E-LTG', pos: [14, 6] },
      ],
    };
    const nsacRes = inferElectricalFromCad(nsacChemElec, null, {});
    expect(nsacRes.points.find((p) => p.type === 'light')?.count).toBe(3);
    expect(nsacRes.points.find((p) => p.type === 'socket_6a' || p.type === 'switchboard')?.count).toBeGreaterThanOrEqual(1);

    expect(isElecCacheStale({} as any)).toBe(false);
    expect(isElecCacheStale({ points: [{ id: 'p1', count: 5 }] } as any)).toBe(true);
    expect(
      isElecCacheStale({
        points: [{ id: 'p1', count: 5 }],
        inferenceVersion: CURRENT_ELEC_INFERENCE_VERSION,
      } as any)
    ).toBe(false);
  });
});
