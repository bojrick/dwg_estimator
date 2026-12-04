import { describe, expect, test } from 'vitest';
import {
  inferArchitecturalFromCad,
  analyzeCadLayers,
  extractBuildingStackFromSection,
  computeBuildingStackRollup,
  inferPlumbingFromCad,
  inferElectricalFromCad,
  inferFireFromCad,
} from '../shared/cadLayerInference';
import { calculateArchTakeoff } from '../ArchitecturalEstimator/archMath';
import { formatOpeningTypeLabel } from '../ArchitecturalEstimator/ArchitecturalEstimatorPage';
import type { ArchitecturalParameters, SheetEstimateRecord } from '../ArchitecturalEstimator/types';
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

const sheet3Raw = loadCadFixture('plan21_sheet3_typical_floor.json.gz');
const sheet5Raw = loadCadFixture('plan21_sheet5_ground_floor.json.gz');
const sheet6Raw = loadCadFixture('plan21_sheet6_section_bb.json.gz');

function runTakeoff(raw: any) {
  const inf = inferArchitecturalFromCad(raw, null, {});
  const params: ArchitecturalParameters = {
    ...DEFAULT_ARCH_PARAMS,
    ...inf.paramPatch,
  };
  const takeoff = calculateArchTakeoff(params, inf.rooms, inf.openings, inf);
  const layers = analyzeCadLayers(raw, 'architectural', null, {});
  return { inf, params, takeoff, layers };
}

// Evaluate each sheet once so the suite completes quickly while keeping assertions isolated.
const s3 = runTakeoff(sheet3Raw);
const s5 = runTakeoff(sheet5Raw);
const s6 = runTakeoff(sheet6Raw);

describe('Plan #21 Golden QTO Benchmark Suite', () => {
  test('sanitized Plan #21 fixtures load cleanly with expected geometry and zero PII', () => {
    expect(sheet3Raw.active_sheet?.id).toBe('sheet_14');
    expect(sheet5Raw.active_sheet?.id).toBe('sheet_19');
    expect(sheet6Raw.active_sheet?.id).toBe('sheet_3');

    const sheet3Cols = (sheet3Raw.polylines || []).filter(
      (p: any) => String(p.layer || '').toUpperCase() === 'S-COL'
    );
    const sheet5Cols = (sheet5Raw.polylines || []).filter(
      (p: any) => String(p.layer || '').toUpperCase() === 'S-COL'
    );
    const sheet6Slabs = (sheet6Raw.polylines || []).filter(
      (p: any) => String(p.layer || '').toUpperCase() === 'SLAB'
    );

    expect(sheet3Cols.length).toBe(74);
    expect(sheet5Cols.length).toBe(75);
    expect(sheet6Slabs.length).toBeGreaterThan(50);

    for (const raw of [sheet3Raw, sheet5Raw, sheet6Raw]) {
      const joined = (raw.texts || []).map((t: any) => String(t.text || '')).join('\n').toLowerCase();
      expect(joined).not.toContain('rakesh');
      expect(joined).not.toContain('prajapati');
      expect(joined).not.toContain('9275056078');
      expect(joined).not.toContain('mansa');
    }
  });

  test('prints Plan #21 True CAD vs PlanVault delta scorecard', () => {
    const wOpening = s3.inf.openings.find((o) => o.mark === 'W');
    const w1Opening = s3.inf.openings.find((o) => o.mark === 'W1');
    const d1Opening = s3.inf.openings.find((o) => o.mark === 'D1');

    const fmtDelta = (actual: number, target: number) => {
      if (target === 0) return actual === 0 ? '0%' : `+${actual.toFixed(1)} (fake)`;
      const pct = ((actual - target) / target) * 100;
      return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
    };

    const rows = [
      {
        Component: 'Sheet #3 Rooms Count',
        TrueCAD: '86',
        PlanVault: String(s3.inf.rooms.length),
        Delta: fmtDelta(s3.inf.rooms.length, 86),
        Gate: 'Issue #5',
      },
      {
        Component: 'Sheet #3 Floor Area (m²)',
        TrueCAD: '~655.0',
        PlanVault: s3.takeoff.totalFlooringAreaM2.toFixed(1),
        Delta: fmtDelta(s3.takeoff.totalFlooringAreaM2, 655),
        Gate: 'Issue #5 (±5%)',
      },
      {
        Component: 'Sheet #3 Ext Wall 230mm (m)',
        TrueCAD: '0.0',
        PlanVault: s3.params.extWallLengthM.toFixed(1),
        Delta: fmtDelta(s3.params.extWallLengthM, 0),
        Gate: 'Issue #3 (0 m)',
      },
      {
        Component: 'Sheet #3 Int Wall 115mm (m)',
        TrueCAD: '~394.0',
        PlanVault: s3.params.intWallLengthM.toFixed(1),
        Delta: fmtDelta(s3.params.intWallLengthM, 394),
        Gate: 'Issue #3',
      },
      {
        Component: 'Sheet #3 Masonry Vol (m³)',
        TrueCAD: '~105.0',
        PlanVault: s3.takeoff.totalMasonryVolumeM3.toFixed(2),
        Delta: fmtDelta(s3.takeoff.totalMasonryVolumeM3, 105),
        Gate: 'Issue #3 (±10%)',
      },
      {
        Component: 'Sheet #3 Parapet / Glass (m)',
        TrueCAD: '17.8 / 24.38',
        PlanVault: `${(s3.params.parapetWallLengthM ?? 0).toFixed(2)} / ${(s3.params.railingLengthM ?? 0).toFixed(2)}`,
        Delta: fmtDelta(s3.params.parapetWallLengthM ?? 0, 17.8),
        Gate: 'Issue #3',
      },
      {
        Component: 'Sheet #3 Opening W (m)',
        TrueCAD: '1.50 × 1.79',
        PlanVault: wOpening ? `${wOpening.widthM.toFixed(2)} × ${wOpening.heightM.toFixed(2)}` : 'missing',
        Delta: wOpening ? fmtDelta(wOpening.widthM * wOpening.heightM, 1.5 * 1.79) : '-100%',
        Gate: 'Issue #4',
      },
      {
        Component: 'Sheet #3 Opening W1 (m)',
        TrueCAD: '0.44 × 1.33',
        PlanVault: w1Opening ? `${w1Opening.widthM.toFixed(2)} × ${w1Opening.heightM.toFixed(2)}` : 'missing',
        Delta: w1Opening ? fmtDelta(w1Opening.widthM * w1Opening.heightM, 0.44 * 1.33) : '-100%',
        Gate: 'Issue #4',
      },
      {
        Component: 'Sheet #3 Opening D1 Count',
        TrueCAD: '24',
        PlanVault: String(d1Opening?.count ?? 0),
        Delta: fmtDelta(d1Opening?.count ?? 0, 24),
        Gate: 'Issue #4',
      },
      {
        Component: 'Sheet #5 Ground Rooms',
        TrueCAD: '6 (Parking + 5 Shops)',
        PlanVault: String(s5.inf.rooms.length),
        Delta: fmtDelta(s5.inf.rooms.length, 6),
        Gate: 'Issue #5',
      },
      {
        Component: 'Sheet #6 Section-BB Floor (m²)',
        TrueCAD: '0.0',
        PlanVault: s6.takeoff.totalFlooringAreaM2.toFixed(1),
        Delta: fmtDelta(s6.takeoff.totalFlooringAreaM2, 0),
        Gate: 'Issue #2 (0 m²)',
      },
    ];

    console.log('\n=== Plan #21 Golden QTO Scorecard (True CAD vs PlanVault) ===');
    console.table(rows);

    expect(Number.isFinite(s3.takeoff.totalFlooringAreaM2)).toBe(true);
    expect(Number.isFinite(s3.takeoff.totalMasonryVolumeM3)).toBe(true);
    expect(Number.isFinite(s5.takeoff.totalFlooringAreaM2)).toBe(true);
    expect(Number.isFinite(s6.takeoff.totalFlooringAreaM2)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // Stage 1 Gates (Issue #2 — promoted from test.fails to active test)
  // ---------------------------------------------------------------------------

  test('[Issue #2] Sheet #6 (Section - BB) classifies as vertical_section with 0 rooms & 0 m² floor area', () => {
    expect(s6.inf.viewType).toBe('vertical_section');
    expect(s6.inf.sectionDatums.length).toBeGreaterThanOrEqual(3);
    expect(s6.inf.inferredFloorHeightM).toBeCloseTo(3.0, 1);
    expect(s6.inf.rooms.length).toBe(0);
    expect(s6.takeoff.totalFlooringAreaM2).toBe(0);
    expect(s6.takeoff.totalMasonryVolumeM3).toBe(0);
  });

  test('[Issue #2] Sheet #3 excludes TITEL BLOCK notes & border lines from rooms and wall lengths', () => {
    const titelBlockLayer = s3.layers.find((l) => l.name === 'TITEL BLOCK');
    if (titelBlockLayer) {
      expect(titelBlockLayer.inferredRole).toBe('annotation');
    }
    expect(s3.inf.excludedTitleZones.length).toBeGreaterThanOrEqual(1);
    // No ~120 m² General Notes box highlighted as fake rooms
    const fakeNoteRooms = s3.inf.rooms.filter((r) => r.areaM2 > 100 && r.areaM2 < 140);
    expect(fakeNoteRooms.length).toBe(0);
    // Excluding ~265m of TITEL BLOCK border/grid lines drops total measured wall length well below 692m
    expect(s3.params.extWallLengthM + s3.params.intWallLengthM).toBeLessThan(460);
  });

  // ---------------------------------------------------------------------------
  // Stage 2-3 Gates (Issue #3 — promoted from test.fails to active test)
  // ---------------------------------------------------------------------------

  test('[Issue #3] Sheet #3 masonry volume reflects 0 m of 230 mm exterior wall & 394 m ± 5% infill wall at 2.55m clear height', () => {
    expect(s3.params.extWallLengthM).toBe(0);
    expect(s3.params.intWallLengthM).toBeGreaterThanOrEqual(374.3);
    expect(s3.params.intWallLengthM).toBeLessThanOrEqual(413.7);
    expect(s3.takeoff.clearWallHeightM).toBeCloseTo(2.55, 2);
    expect(s3.takeoff.totalMasonryVolumeM3).toBeGreaterThanOrEqual(80);
    expect(s3.takeoff.totalMasonryVolumeM3).toBeLessThanOrEqual(90);
  });

  test('[Issue #3] Sheet #3 separates parapet (~17.8 m ± 5%) from glass railing (~24.38 m ± 5%)', () => {
    expect(s3.params.parapetWallLengthM).toBeGreaterThanOrEqual(16.9);
    expect(s3.params.parapetWallLengthM).toBeLessThanOrEqual(18.7);
    expect(s3.params.railingLengthM).toBeGreaterThanOrEqual(23.16);
    expect(s3.params.railingLengthM).toBeLessThanOrEqual(25.6);
    const glassLayer = s3.layers.find((l) => l.name === 'GLASS RAILING');
    expect(glassLayer?.inferredRole).toBe('railing');
    expect(s3.inf.wallSegments.some((s) => s.kind === 'railing')).toBe(true);
    expect(s3.inf.wallSegments.some((s) => s.kind === 'parapet')).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // Downstream Stage Tolerance Gates (encoded as test.fails until each issue lands)
  // ---------------------------------------------------------------------------

  test('[Issue #4] Sheet #3 opening counts, spans, General Notes heights & physical frame instances match CAD', () => {
    const byMark = new Map(s3.inf.openings.map((o) => [o.mark, o]));

    const d = byMark.get('D');
    expect(d?.count).toBe(8);
    expect(d?.widthM).toBeCloseTo(1.07, 1);
    expect(d?.heightM).toBeCloseTo(2.14, 1);
    expect(d?.instances?.length).toBe(8);

    const d1 = byMark.get('D1');
    expect(d1?.count).toBe(24);
    expect(d1?.widthM).toBeCloseTo(0.9, 1);
    expect(d1?.heightM).toBeCloseTo(2.14, 1);
    expect(d1?.instances?.length).toBe(24);

    const d2 = byMark.get('D2');
    expect(d2?.count).toBeGreaterThanOrEqual(28);
    expect(d2?.count).toBeLessThanOrEqual(32);
    expect(d2?.widthM).toBeCloseTo(0.76, 1);
    expect(d2?.heightM).toBeCloseTo(2.14, 1);

    const d2p = byMark.get("D2'");
    expect(d2p?.count).toBe(2);
    expect(d2p?.widthM).toBeCloseTo(0.79, 1);
    expect(d2p?.heightM).toBeCloseTo(2.14, 1);

    const d3 = byMark.get('D3');
    expect(d3?.count).toBe(2);
    expect(d3?.widthM).toBeCloseTo(0.75, 1);
    expect(d3?.heightM).toBeCloseTo(2.14, 1);

    const sd = byMark.get('SD');
    expect(sd?.type).toBe('sliding_door');
    expect(sd?.count).toBe(8);
    expect(sd?.widthM).toBeCloseTo(1.83, 1);
    expect(sd?.heightM).toBeCloseTo(2.55, 1);
    expect(sd?.instances?.length).toBe(8);

    const w = byMark.get('W');
    expect(w?.count).toBe(24);
    expect(w?.widthM).toBeCloseTo(1.5, 1);
    expect(w?.heightM).toBeCloseTo(1.79, 1);
    expect(w?.instances?.length).toBe(24);

    const w1 = byMark.get('W1');
    expect(w1?.count).toBe(4);
    expect(w1?.widthM).toBeCloseTo(0.44, 1);
    expect(w1?.heightM).toBeCloseTo(1.33, 1);
    expect(w1?.instances?.length).toBe(4);

    const v = byMark.get('V');
    expect(v?.count).toBe(24);
    expect(v?.widthM).toBeCloseTo(0.45, 1);
    expect(v?.heightM).toBeCloseTo(0.6, 1);
    expect(v?.instances?.length).toBe(24);

    const open = byMark.get('OPEN');
    expect(open?.type).toBe('opening');
    expect(open?.count).toBe(8);
    expect(open?.widthM).toBeCloseTo(3.05, 1);
    expect(open?.heightM).toBeCloseTo(2.55, 1);
    expect(open?.instances?.length).toBe(8);
  });

  test('[Issue #5] Sheet #3 DCEL room polygons match physical DXF geometry (8 Drawing, 24 Bed, 24 Toilet, 8 Kitchen, 8 Wash, 8 Balcony, 2 Stair, 0 Lift area)', () => {
    // True wall-bounded DXF polygons enclose ~16.8 m²/flat for Kitchen/Dining+inner-hallway + 2 common Foyers (~723 m² total across 88 spaces; Blk B Store recesses share Kitchen face).
    expect(s3.takeoff.totalFlooringAreaM2).toBeGreaterThanOrEqual(680);
    expect(s3.takeoff.totalFlooringAreaM2).toBeLessThanOrEqual(745);

    const byName = (re: RegExp) => s3.inf.rooms.filter((r) => re.test(r.name));
    expect(byName(/\bdrawing\b/i).length).toBe(8);
    expect(byName(/\bbed/i).length).toBe(24);
    expect(byName(/\btoilet\b/i).length).toBe(24);
    expect(byName(/\bkitchen\b/i).length).toBe(8);
    expect(byName(/\bstore\b/i).length).toBeGreaterThanOrEqual(4);
    expect(byName(/\bwash\b/i).length).toBe(8);
    expect(byName(/\bbalcony\b/i).length).toBe(8);
    expect(byName(/\bstair/i).length).toBe(2);
    expect(byName(/\blift\b/i).reduce((a, r) => a + r.areaM2, 0)).toBe(0);
    expect((s3.inf.excludedVoids || []).filter((v) => v.kind === 'lift').length).toBe(2);
  });

  test('[Issue #5] Sheet #5 Ground Floor detects all 5 Shop bays (1-5) and clean H.P PARKING', () => {
    const shops = s5.inf.rooms.filter((r) => /\bshop\b/i.test(r.name));
    expect(shops.length).toBe(5);
    const parking = s5.inf.rooms.filter((r) => /parking/i.test(r.name));
    expect(parking.length).toBe(1);
    expect((parking[0]?.holes || []).length).toBeGreaterThanOrEqual(10);
  });

  test('[Issue #6] Sheet #3 extracts 74 S-COL columns, ~40 sunk boxes, 32 chajja ribbons, 2 staircase cores & shaft plaster', () => {
    const cols = s3.inf.columns || [];
    const colArea = cols.reduce((a, c) => a + c.areaM2, 0);
    expect(cols.length).toBe(74);
    expect(colArea).toBeGreaterThanOrEqual(17.8);
    expect(colArea).toBeLessThanOrEqual(18.9);

    const sunk = s3.inf.sunkSlabs || [];
    const sunkArea = sunk.reduce((a, s) => a + s.areaM2, 0);
    expect(sunk.length).toBeGreaterThanOrEqual(39);
    expect(sunk.length).toBeLessThanOrEqual(42);
    expect(sunkArea).toBeGreaterThanOrEqual(98);
    expect(sunkArea).toBeLessThanOrEqual(106);

    const projs = s3.inf.projections || [];
    const projRun = projs.reduce((a, p) => a + p.lengthM, 0);
    const projArea = projs.reduce((a, p) => a + p.areaM2, 0);
    expect(projs.length).toBe(32);
    expect(projRun).toBeGreaterThanOrEqual(72);
    expect(projRun).toBeLessThanOrEqual(76);
    expect(projArea).toBeGreaterThanOrEqual(25);

    const stairs = s3.inf.staircases || [];
    expect(stairs.length).toBe(2);

    const lifts = (s3.inf.excludedVoids || []).filter((v) => v.kind === 'lift');
    expect(lifts.length).toBe(2);
    expect(lifts.every((v) => (v.perimeterM || 0) > 0 && (v.shaftPlasterM2 || 0) > 0)).toBe(true);
  });

  test('[Issue #7] Section - BB synthesizes 3.80m plinth, 3.00m storey, 0.45m beam depth (2.55m clear) across 5 upper floors & stack rollup', () => {
    const stack = extractBuildingStackFromSection(
      sheet6Raw,
      sheet6Raw.active_sheet?.name || 'SECTION - BB (BLOCK :- A +B)',
      sheet6Raw.active_sheet?.id
    );
    expect(stack).not.toBeNull();
    expect(stack!.plinthHeightM).toBeCloseTo(3.8, 2);
    expect(stack!.typicalStoreyHeightM).toBeCloseTo(3.0, 2);
    expect(stack!.beamDepthM).toBeCloseTo(0.45, 2);
    expect(stack!.clearTypicalHeightM).toBeCloseTo(2.55, 2);
    expect(stack!.clearPlinthHeightM).toBeCloseTo(3.35, 2);
    expect(stack!.totalUpperFloors).toBe(5);
    expect(stack!.levels.length).toBeGreaterThanOrEqual(7);

    const gParams: ArchitecturalParameters = {
      ...s5.params,
      floorHeightM: stack!.plinthHeightM,
      beamDepthM: stack!.beamDepthM,
    };
    const gTakeoff = calculateArchTakeoff(gParams, s5.inf.rooms, s5.inf.openings);
    const records: SheetEstimateRecord[] = [
      {
        sheetId: 'sheet_19',
        sheetName: 'GROUND FLOOR WORKING PLAN (BLOCK - A + B)',
        updatedAt: '',
        parameters: gParams,
        rooms: s5.inf.rooms,
        openings: s5.inf.openings,
        summary: gTakeoff,
        floorMultiplier: 1,
      },
      {
        sheetId: 'sheet_14',
        sheetName: 'TYPICAL FLOOR WORKING PLAN (BLOCK - A + B)',
        updatedAt: '',
        parameters: s3.params,
        rooms: s3.inf.rooms,
        openings: s3.inf.openings,
        summary: s3.takeoff,
        floorMultiplier: stack!.totalUpperFloors,
      },
    ];
    const rollup = computeBuildingStackRollup(records);
    expect(rollup.totalFloorsCount).toBe(6);
    expect(rollup.masonryM3).toBeCloseTo(
      gTakeoff.totalMasonryVolumeM3 + s3.takeoff.totalMasonryVolumeM3 * 5,
      1
    );
    expect(rollup.flooringM2).toBeCloseTo(
      gTakeoff.totalFlooringAreaM2 + s3.takeoff.totalFlooringAreaM2 * 5,
      1
    );
  });

  test('[Issue #8] Plan #21 Sheet #3 MEP estimators enter parametric_allowance mode with zero ms pipe hijacking', () => {
    const plumb = inferPlumbingFromCad(sheet3Raw, null, {});
    expect(plumb.measurementMode).toBe('parametric_allowance');
    expect(plumb.measuredPipeM).toBe(0);

    const elec = inferElectricalFromCad(sheet3Raw, null, {});
    expect(elec.measurementMode).toBe('parametric_allowance');
    expect(elec.measuredConduitM).toBe(0);

    const fire = inferFireFromCad(sheet3Raw, null, {});
    expect(fire.measurementMode).toBe('parametric_allowance');
    expect(fire.measuredPipeM).toBe(0);
  });

  test('[Issue #11] Sheet #3 analyzeCadLayers includes Wall hatch in Step 1', () => {
    const names = new Set(s3.layers.map((l) => l.name));
    expect(names.has('Wall hatch')).toBe(true);
    expect(s3.layers.length).toBeGreaterThanOrEqual(23);
  });

  // Strict Issue #12 passed + Issue #13 target gates
  test('[Issue #12] Sheet #3 captures all 8 STORE bays (4 Block A + 4 Block B) & 1.15m parapet height', () => {
    const stores = s3.inf.rooms.filter((r) => /\bstore\b/i.test(r.name));
    expect(stores.length).toBe(8);
    expect(s3.inf.paramPatch.parapetWallHeightM).toBeCloseTo(1.15, 2);
  });

  test('[Issue #13] Sheet #3 masonry deducts 100% openings (~84.7m³ + parapet), expands external facade plaster, prices finishes/skirting/schedules & orders 115mm blocks', () => {
    expect(s3.takeoff.netIntWallAreaM2).toBeCloseTo(736.62, 1);
    expect(s3.takeoff.totalMasonryVolumeM3).toBeGreaterThanOrEqual(80);
    expect(s3.takeoff.totalMasonryVolumeM3).toBeLessThanOrEqual(90);
    expect(s3.params.exteriorEnvelopeWallLengthM).toBeGreaterThan(60);
    expect(s3.takeoff.externalPlasterAreaM2).toBeGreaterThan(140);

    const aacOrd = s3.takeoff.orderQuantities.find((o) => o.category === 'masonry');
    expect(aacOrd?.item).toContain('115mm');
    expect(aacOrd?.item).not.toContain('150mm');

    expect(s3.takeoff.skirtingCost).toBeGreaterThan(100000);
    expect(s3.takeoff.ancillarySchedules.length).toBe(6);
    expect(s3.takeoff.ancillaryCost).toBeGreaterThan(500000);
    expect(formatOpeningTypeLabel('sliding_door')).toBe('Sliding door');

    // Finish rate sensitivity + toggleable ancillary exclusion
    const graniteRooms = s3.inf.rooms.map((r, i) =>
      i === 0 ? { ...r, floorFinish: 'granite' as const } : r
    );
    const graniteTakeoff = calculateArchTakeoff(s3.params, graniteRooms, s3.inf.openings, s3.inf);
    expect(graniteTakeoff.totalCost).toBeGreaterThan(s3.takeoff.totalCost);

    const noDadoTakeoff = calculateArchTakeoff(
      { ...s3.params, includeToiletDado: false },
      s3.inf.rooms,
      s3.inf.openings,
      s3.inf
    );
    expect(noDadoTakeoff.totalCost).toBeLessThan(s3.takeoff.totalCost);

    // Dual 230mm + 115mm AAC block order split when both walls exist
    const dualTakeoff = calculateArchTakeoff(
      { ...s3.params, extWallLengthM: 120 },
      s3.inf.rooms,
      s3.inf.openings
    );
    const masonryRows = dualTakeoff.orderQuantities.filter((o) => o.category === 'masonry');
    expect(masonryRows.length).toBe(2);
    expect(masonryRows.some((r) => r.item.includes('230mm'))).toBe(true);
    expect(masonryRows.some((r) => r.item.includes('115mm'))).toBe(true);
  });

  test('[Issue #12] Sheet #5 Ground Floor eliminates exterior setback Enclosed Room leaks, detects 5 RS shutters & marks H.P PARKING concrete', () => {
    const exteriorEnclosed = s5.inf.rooms.filter(
      (r) => /^Enclosed Room/i.test(r.name) && (r.areaM2 > 15 || (r.bbox?.max_x || 0) > 168.5)
    );
    expect(exteriorEnclosed.length).toBe(0);
    const rs = s5.inf.openings.find((o) => o.mark === 'RS');
    expect(rs?.count).toBe(5);
    expect(rs?.widthM).toBeGreaterThanOrEqual(2.7);
    const parking = s5.inf.rooms.find((r) => /parking/i.test(r.name));
    expect(parking?.floorFinish).toBe('concrete');
  });

  test('[Issue #12] Terrace / Roof plan classifies open terrace as concrete waterproofing, parses 1.15m parapet & 0m beam depth', () => {
    const terraceRaw = {
      scale_to_m: 1.0,
      bbox_raw: { min_x: 0, min_y: 0, max_x: 20, max_y: 16, width: 20, height: 16 },
      lines: [
        { layer: 'PARAPET', start: [2, 2], end: [18, 2] },
        { layer: 'PARAPET', start: [18, 2], end: [18, 12] },
        { layer: 'PARAPET', start: [18, 12], end: [2, 12] },
        { layer: 'PARAPET', start: [2, 12], end: [2, 2] },
      ],
      polylines: [],
      arcs_circles: [],
      texts: [
        { layer: 'TITLE', text: 'TERRACE FLOOR WORKING PLAN', x: 10, y: 14 },
        { layer: 'NOTE', text: 'PARAPET AND BALCONY RAILING HEIGHT 1150 MM.', x: 10, y: 13.2 },
        { layer: 'ROOM', text: 'OPEN TERRACE', x: 10, y: 7 },
      ],
      hatches: [],
      inserts: [],
    };
    const res = inferArchitecturalFromCad(terraceRaw, null, {});
    expect(res.paramPatch.parapetWallHeightM).toBeCloseTo(1.15, 2);
    expect(res.paramPatch.beamDepthM).toBe(0);
    const openTerrace = res.rooms.find((r) => /terrace/i.test(r.name));
    expect(openTerrace?.floorFinish).toBe('concrete');
    expect(openTerrace?.isParapetEnclosed).toBe(true);
    expect(openTerrace?.dimensionText).toContain('Waterproofing');

    // Mixed floor (habitable rooms + podium OPEN TERRACE) keeps STORE/BEDROOM non-waterproofing
    const mixedRaw = {
      ...terraceRaw,
      lines: [
        { layer: 'WALL', start: [2, 2], end: [2, 12] },
        { layer: 'WALL', start: [2, 12], end: [8, 12] },
        { layer: 'WALL', start: [8, 12], end: [8, 2] },
        { layer: 'WALL', start: [8, 2], end: [2, 2] },
        { layer: 'PARAPET', start: [8, 2], end: [18, 2] },
        { layer: 'PARAPET', start: [18, 2], end: [18, 12] },
        { layer: 'PARAPET', start: [18, 12], end: [8, 12] },
      ],
      texts: [
        { layer: 'NOTE', text: 'PARAPET AND BALCONY RAILING HEIGHT 1150 MM.', x: 10, y: 13.2 },
        { layer: 'ROOM', text: 'BEDROOM', x: 5, y: 7 },
        { layer: 'ROOM', text: 'OPEN TERRACE', x: 13, y: 7 },
      ],
    };
    const mixedRes = inferArchitecturalFromCad(mixedRaw, null, {});
    const bed = mixedRes.rooms.find((r) => /bedroom/i.test(r.name));
    const podium = mixedRes.rooms.find((r) => /terrace/i.test(r.name));
    expect(bed?.floorFinish).toBe('vitrified_tile');
    expect(podium?.floorFinish).toBe('concrete');
  });
});
