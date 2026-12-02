#!/usr/bin/env python3
"""Create idempotent GitHub labels and Plan #21 v2 audit issues via gh CLI."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from typing import Dict, List, Tuple

DEFAULT_REPO = "bojrick/dwg_estimator"

LABELS: Dict[str, Tuple[str, str]] = {
    "epic": ("5319e7", "Umbrella tracking issue"),
    "audit:plan21": ("0052cc", "Derived from Plan #21 v2 highlighting & QTO root-cause audit"),
    "qto-accuracy": ("d93f0b", "Quantity takeoff accuracy / overcount / undercount fixes"),
    "canvas-highlighting": ("0e8a16", "CAD canvas visual overlay & selection highlight fixes"),
    "cad-engine": ("1d76db", "Core geometry, DXF parsing, and layer inference engine"),
    "structural": ("fbca04", "Structural columns, shuttering, and tag scanner"),
    "mep": ("c5def5", "Electrical, plumbing, and fire estimator guardrails"),
    "testing": ("bfd4f2", "Golden QTO tests and visual screenshot regression harness"),
    "priority:p0": ("b60205", "Severe QTO distortion (>50% error) or foundational blocker"),
    "priority:p1": ("d93f0b", "Major missing component extractor or highlight gap"),
    "priority:p2": ("fbca04", "Cross-sheet synthesis or secondary enhancement"),
}

CHILD_ISSUES: List[Dict[str, object]] = [
    {
        "title": "[Testing] Add Plan #21 Golden QTO Benchmark Suite & Canvas Highlight Screenshot Harness",
        "labels": ["testing", "audit:plan21", "priority:p0"],
        "body": """## Audit Evidence
Plan #21 (`1086 mansa BLOCK - A+B working plan`) revealed systematic regressions across Sheet #3 (Typical Floor), Sheet #5 (Ground Floor), and Sheet #6 (`Section - BB`), including `+68.7%` room area inflation (`1,104.7 m²` vs `~655.0 m²`), `+207%` masonry overcount (`322.77 m³` vs `~105 m³`), `-55.3%` to `+207.6%` opening errors, `0%` highlight on structural/sunk/chajja/stair components, and `6,159.5 m²` cyan flood on `Section - BB`.

Currently `backend/` has Python tests (`backend/test_*.py`), whereas `frontend/package.json` has no automated test runner (`dev`, `build`, `preview` only). We need a repeatable golden benchmark + visual screenshot verification harness so every subsequent fix has an objective pass/fail gate.

## Affected Files
- `frontend/package.json`
- `frontend/src/components/estimators/__tests__/` (new golden QTO tests & fixtures)
- `backend/test_dxf_qto_audit.py` (new DXF parser payload verification)

## Actionable Checklist
- [ ] Add `vitest` and a `test` script to `frontend/package.json` to run pure geometry and inference tests (`cadLayerInference.ts`, `archMath.ts`, `tagScanner.ts`).
- [ ] Capture sanitized raw CAD JSON fixtures (or minimal DXF equivalents) representing Plan #21 Sheet #3 (Typical Floor), Sheet #5 (Ground Floor parking + shops), and Sheet #6 (`Section - BB`) for offline CI runs.
- [ ] Add `backend/test_dxf_qto_audit.py` asserting `extract_dxf_raw_entities` preserves `hatches`, `inserts`, `sheets`, and view metadata cleanly.
- [ ] Add a repeatable visual capture script or Playwright/DevTools checklist producing zoomed PNGs for the 4 audit views:
  1. Sheet #3 Flat + Core highlights
  2. Sheet #3 Doors & Windows click-highlight state
  3. Sheet #5 Ground Floor `H.P PARKING` + Shops 1–5
  4. Sheet #6 `Section - BB`

## Automated Test Acceptance Criteria
- `npm test` in `frontend/` runs and passes baseline harness tests cleanly.
- `pytest` in `backend/` passes `test_dxf_qto_audit.py` alongside existing tests.
- Golden benchmark runner outputs a per-component delta summary (True CAD vs PlanVault) with explicit tolerance assertions for downstream stages.

## Screenshot Verification Checklist
- [ ] Confirm reproducible capture of all 4 baseline audit views before subsequent geometry changes land:
  - [ ] Sheet #3 (`Typical Floor`): 3BHK Flat + Central Core zoom
  - [ ] Sheet #3 (`Typical Floor`): Doors & Windows tab click-state close-up
  - [ ] Sheet #5 (`Ground Floor`): `H.P PARKING` + Shops 1–5 view
  - [ ] Sheet #6 (`Section - BB`): full section view
""",
    },
    {
        "title": "[Stage 1] Geometric View-Type Classifier (Floor Plan vs Section vs Elevation) & Peripheral Title-Block Frame Fence",
        "labels": ["cad-engine", "qto-accuracy", "canvas-highlighting", "audit:plan21", "priority:p0"],
        "body": """## Audit Evidence
1. **No View-Type Detection (`Section - BB` & Elevations)**:
   - On Sheet #6 (`Section - BB`), the entire 6-storey vertical cross-section is flooded bright cyan and counted as **`6,159.5 m²` of floor tiles (₹76.91 Lakh)**; Facade Elevations are counted as brickwork rooms.
2. **Keyword-Only Title Block Exclusion (`TITEL BLOCK`)**:
   - `inferLayerRole` (`frontend/src/components/estimators/shared/cadLayerInference.ts:147`) checks `TITLE`, missing the drafter typo `TITEL BLOCK`.
   - Result on Sheet #3: `530.67 m` of title-block border/grid lines are mapped to `Wall (auto split)` (**`265.3 m` wall = `38.3%` of all measured walls**), and the `35.13 × 3.41 m` (`119.78 m²`) General Notes box is highlighted **4×** (`#80–#83`) as **`479.12 m²` fake rooms** (`43.4%` of total floor area) + **`308.4 m` fake skirting** because General Notes text contains `"BALCONY"` and `"KITCHEN"`.

## Affected Files
- `backend/app/services/dxf_parser.py` (`_detect_drawing_sheets`, `extract_dxf_raw_entities`)
- `frontend/src/components/estimators/shared/cadLayerInference.ts` (`inferLayerRole`, `inferArchitecturalFromCad`)

## Actionable Checklist
- [ ] Implement a geometric view-type classifier (`floor_plan` | `vertical_section` | `facade_elevation` | `detail_schedule`) detecting horizontal datum ladders (`+3.80`, `+6.80`, `SLAB` bands, `SECTION`) and stacked multi-storey elevation window grids (`ELEVATION`).
- [ ] Gate floor/room/wall QTO so `vertical_section` sheets extract only floor heights, slab levels, and beam depths (never floor tiles/rooms) and `facade_elevation` sheets never run floor-plan masonry or tile QTO.
- [ ] Implement a geometric Peripheral Rectangular Table-Grid Detector that fences off sheet-edge title blocks and numbered General Notes frames containing key-value metadata (`PROJECT`, `SCALE`, `DRG NO`, numbered `NOTES`) regardless of layer name (`TITEL BLOCK`, `0`, `XYZ`).
- [ ] Exclude fenced title-block geometry and text tokens from wall lengths, room seeding, and `closedRoomPolys`.

## Automated Test Acceptance Criteria
- Sheet #6 (`Section - BB`) fixture classifies as `vertical_section` -> `rooms.length === 0`, `floorAreaM2 === 0`, `masonryM3 === 0`.
- Peripheral title-block rectangle on arbitrary layer (`TITEL BLOCK` or `0`) containing `"BALCONY"` / `"KITCHEN"` notes -> `0` seeded rooms, `0` `closedRoomPolys`, and `0 m` wall length.

## Screenshot Verification Checklist
- [ ] **Sheet #6 (`Section - BB`)**: Before = bright cyan flood (`6,159.5 m²` floor tiles). After = zero cyan room flood, with a clear Section View indicator (datum/height extraction only).
- [ ] **Sheet #3 (`Typical Floor`)**: Title-block Notes box (`35.13 × 3.41 m`) and title-block grid lines show zero room or wall highlights.
""",
    },
    {
        "title": "[Stage 2-3] Parallel-Ribbon Wall Pairing, Measured Thickness Split, Column/Beam Deductions & Glass Railing vs Parapet Separation",
        "labels": ["cad-engine", "qto-accuracy", "audit:plan21", "priority:p0"],
        "body": """## Audit Evidence
On Plan #21 Sheet #3 (`Typical Floor`), true masonry is **`~105 m³`** (`~394.0 m` @ `110–115 mm`, `0.00 m` of `230 mm` outer walls since `S-COL` blade columns carry the facade, clear wall height `2.55 m` below `0.45 m` beams). PlanVault reports **`322.77 m³` (`+207%` overcount)**:
- `cadLayerInference.ts:682-683` divides raw line length by `2` and applies a blind **`45% / 55%` split**, fabricating **`311.5 m` of `230 mm` exterior wall** where `0.00 m` exists, while `TITEL BLOCK` contributes `265.3 m` (`38.3%`).
- `0` deduction for `0.45 m` beam depth (`3.00 m` vs `2.55 m` clear height = `+17.6%` inflation) and `74` `S-COL` column junctions.
- `GLASS RAILING` (`73.15 m` of `3` parallel lines across `8 × 3.05 m` = **`24.38 m` glass railing**) is merged by `inferLayerRole:150` with `PARAPET` (`35.57 m` double-line = **`17.8 m` masonry parapet**), yielding `54.4 m` priced as brick/AAC masonry (`0.0 m` glass railing).

## Affected Files
- `frontend/src/components/estimators/shared/cadLayerInference.ts` (`inferLayerRole`, `inferArchitecturalFromCad`)
- `frontend/src/components/estimators/ArchitecturalEstimator/archMath.ts`
- `frontend/src/components/estimators/ArchitecturalEstimator/ArchitecturalEstimatorPage.tsx`

## Actionable Checklist
- [ ] Replace `rawLength / 2` + fixed `45%/55%` split with a parallel-ribbon wall pairing algorithm that pairs antiparallel/parallel opposite wall faces (`75–350 mm` apart) to emit wall centerline segments with measured thickness (`110`, `115`, `150`, `200`, `230 mm`).
- [ ] Support `1`-line partition fallback without fabricating `230 mm` exterior walls when no `230 mm` ribbon pairs exist.
- [ ] Separate `3–4` parallel-line railing symbols (`GLASS RAILING` / `SS RAILING`) into a dedicated `railing` role distinct from `2`-line masonry `parapet`.
- [ ] Deduct beam depth (`0.45 m` default/section-derived) from clear masonry height (`3.00 -> 2.55 m`) and subtract intersecting `S-COL` column junction lengths/volumes from masonry QTO.
- [ ] Export detected wall/parapet/railing centerline segments with thickness metadata for canvas overlay rendering.

## Automated Test Acceptance Criteria
- Unit tests verify parallel-ribbon pairing at `110 mm`, `115 mm`, and `230 mm`, plus `3`-line railing (`24.38 m`) vs `2`-line parapet (`17.8 m`) separation.
- Plan #21 Sheet #3 regression: `230 mm` wall `= 0 m`, `110–115 mm` wall `= 394 m ± 5%`, net masonry volume `= 105 m³ ± 10%`, masonry parapet `= 17.8 m ± 5%`, glass railing `= 24.38 m ± 5%`.

## Screenshot Verification Checklist
- [ ] **Sheet #3 (`Typical Floor`)**: Wall overlay enabled showing `110–115 mm` infill walls, `PARAPET`, and `GLASS RAILING` color-coded distinctly, with zero wall highlights on `TITEL BLOCK` or `S-COL` column footprints.
""",
    },
    {
        "title": "[Stage 3] Geometric Opening Detector (Doors, Windows, Vents, Cased Openings), Dimension/Note Binder & Canvas Frame Highlights",
        "labels": ["cad-engine", "qto-accuracy", "canvas-highlighting", "audit:plan21", "priority:p0"],
        "body": """## Audit Evidence
Text-only opening scraping (`cadLayerInference.ts:936-1011`) and text-only canvas selection (`CadEstimatorCanvas.tsx:61,428` via `isExactCadMark`) cause severe mark-by-mark errors on Sheet #3 and **zero geometric frame highlights**:
- **`D` (Main Entrance)**: `8 × 1.07 × 2.14 m` (`18.32 m²`) -> PlanVault `8 × 0.90 × 2.10` (`15.12 m²`, **`-17.5%`**)
- **`D1` (Bedroom)**: `24 × 0.90 × 2.14 m` (`46.22 m²`) -> PlanVault `21 × 0.90 × 2.10` (`39.69 m²`, **`3` unlabeled doors missed, `-14.1%`**)
- **`D2` / `D2'` (Toilet/Wash)**: `28 D2 (0.76m) + 2 D2' (0.79m) + 1 (0.75m)` (`50.48 m²`) -> `30 × 0.75 × 2.10` (`D2'` prime stripped, **`-6.1%`**)
- **`SD` (Balcony 3-Track Slider)**: `8 × 1.83 × 2.55 m` (`37.33 m²`) -> `8 × 1.80 × 2.10` (`30.24 m²`, **`-19.0%` + priced as wooden door**)
- **`W` (Bedroom/Living Window)**: `24 × 1.50 × 1.79 m` (`64.44 m²`) -> `24 × 1.00 × 1.20` (`28.80 m²`, **width `-33.3%`, area `-55.3%`**)
- **`W1` (Kitchen Slit Window)**: `4 × 0.44 × 1.33 m` (`2.34 m²`) -> `4 × 1.50 × 1.20` (`7.20 m²`, **width `+240.9%`, area `+207.6%`**)
- **`V` (Ventilator)**: `24 × 0.45 × 0.60 m` (`6.46 m²`) -> `24 × 0.60 × 0.60` (`8.64 m²`, **width `+33.3%`**)
- **`OPEN` (Living–Kitchen Cased Opening)**: `8 × 3.05 × 2.55 m` (`16` lines) -> `0` rows (unbridged `3.05 m` gap breaks room polygons!)

## Affected Files
- `frontend/src/components/estimators/shared/cadLayerInference.ts`
- `frontend/src/components/estimators/shared/CadEstimatorCanvas.tsx` (`isExactCadMark` & highlight rendering)
- `frontend/src/components/estimators/ArchitecturalEstimator/ArchitecturalEstimatorPage.tsx`

## Actionable Checklist
- [ ] Detect physical opening geometry first: `DOOR` swing arcs + leaf lines, `WINDOW` multi-line sill frames along wall gaps, `V` ventilator frames, `SD` 3-track slider frames, and `OPEN` collinear wall-end cased openings (`0.60–3.50 m`).
- [ ] Measure exact drawn span width from CAD frame geometry instead of mark-name lookup (`W = 1.0m`, `W1 = 1.5m`), catching unlabeled physical doors (`3` missing `D1`s).
- [ ] Bind nearby `DOOR TEX` tags and dimension entities (`01_Shreem_Dim`) to each physical opening instance; preserve prime/variant marks (`D2'` distinct from `D2`) and classify `SD` as glazed sliding door rather than timber door.
- [ ] Parse General Notes / Schedule text for door height (`2140MM`), sill heights (`760MM`, `1220MM`), and beam-bottom lintel rules (`SD. BEAM BOTTOM` -> `2.55 m`).
- [ ] Store world-space bounding boxes/polygons per opening instance and render geometric frame highlights on `CadEstimatorCanvas` when hovering or clicking an opening row.

## Automated Test Acceptance Criteria
- Plan #21 Sheet #3 opening assertions pass within `±3%` on width/height/area and exact counts: `D` (`8`), `D1` (`24`), `D2`/`D2'` (`28+2+1`), `D3` (`2`), `SD` (`8`), `W` (`24`), `W1` (`4`), `V` (`24`), `OPEN` (`8`).
- Clicking/selecting an opening mark returns physical frame bounding geometries in world coordinates (not just `TEXT` positions).

## Screenshot Verification Checklist
- [ ] **Sheet #3 Close-Up (Doors & Windows Tab)**: Before = clicking `W` produces zero geometric highlight on window frames. After = clicking `W`, `W1`, `D1`, and `SD` renders crisp highlight boxes directly over all matching CAD window/door frames.
""",
    },
    {
        "title": "[Stage 4-5] Replace Ray-Casting with Planar Half-Edge (DCEL) Room Polygonization, Void Exclusion & Spatial Label Binding",
        "labels": ["cad-engine", "qto-accuracy", "canvas-highlighting", "audit:plan21", "priority:p0"],
        "body": """## Audit Evidence
Text-seed-first discovery (`ROOM_NAME_RE`) + 360° visibility ray-casting (`traceWallBoundaryEnclosure`) + unfiltered `closedRoomPolys` produces **`+68.7%` net room inflation on Sheet #3 (`1,104.7 m²` vs `~655.0 m²` true across `86` usable spaces)**:
- **Drawing Rooms**: `0 / 8` highlighted (`0.00 m²` vs `134.50 m²`, **`-134.5 m²` lost**; rejected due to `3.05 m` `OPEN` gap).
- **Kitchen / Dining**: `8 / 8` bloated **`2.75×`** (`203.20 m²` vs `74.00 m²`, green diagonal ray-leaks into Drawing Room).
- **Store Rooms**: `8 / 8` bloated **`3.40×`** (`54.33 m²` vs `16.00 m²`, rays leak into Kitchen & Foyer).
- **Bedrooms**: `21 / 24` (`221.30 m²` vs `269.12 m²`; `3` unlabeled Blk B bedrooms `100%` dark; others have chamfered column corners & flip to `Parapet Balcony` `IPS / Concrete` on single railing ray-hit).
- **Wash Areas**: `6 / 8` (`13.38 m²` vs `17.15 m²`; `2` Blk B wash boxes unlabeled -> missed).
- **Staircases**: `0 / 2` (`0.00 m²` vs `23.00 m²`; `UP`/`DN` ignored).
- **Hollow Lift Shafts**: `2` voids highlighted green & tiled (`9.79 m²` vs `0.00 m²`).
- **Sheet #5 (`Ground Floor`)**: `H.P PARKING` explodes into 4 overlapping spiderweb triangles around `S-COL` columns (`803.6 m²`), while all `5` enclosed Shop bays (`1–5`) remain `100%` dark.

## Affected Files
- `frontend/src/components/estimators/shared/cadLayerInference.ts` (`traceWallBoundaryEnclosure`, `ROOM_NAME_RE`, `closedRoomPolys`, `inferArchitecturalFromCad`)
- `frontend/src/components/estimators/ArchitecturalEstimator/ArchitecturalEstimatorPage.tsx`

## Actionable Checklist
- [ ] Replace `traceWallBoundaryEnclosure` ray-casting with a Planar Half-Edge (`DCEL`) minimal-face polygonizer built from Wall Centerlines (Stage 2-3) + Closed Window Spans + Bridged Door & Cased-Opening Spans (Stage 3, bridging `0.60–3.50 m` collinear wall-end gaps).
- [ ] Extract 100% of minimal enclosed polygonal faces purely from geometry (catching unlabeled bedrooms, wash boxes, and numbered Shop bays `1–5` with zero ray leaks, chamfered corners, or spiderwebs).
- [ ] Subtract internal `S-COL` column footprints cleanly as interior holes/islands (fixing `H.P PARKING` spiderwebs) and exclude vertical voids (`LIFT` shafts and diagonal `X`-crossed `CUTOUT`s).
- [ ] Remove unfiltered `closedRoomPolys` grabbing of `SUNK` and `TITEL BLOCK` rectangles.
- [ ] Bind room labels (`ROOM TEXT`, numeric shop tags `1–5`, typical-flat symmetry for unlabeled repeats) and finish types *after* face extraction, preventing single railing contact from flipping indoor rooms to `Parapet Balcony` (`IPS / Concrete`).

## Automated Test Acceptance Criteria
- Unit tests verify: L-shaped room polygonization, wide `3.05 m` cased-opening bridging, open bay with interior column islands (zero spiderwebs), unlabeled room discovery, and `X`-crossed / Lift void exclusion.
- Plan #21 Sheet #3 regression: `86` real usable spaces, total area `~655 m² ± 5%`, `8/8` Drawing Rooms (`~134.5 m²`), `24/24` Bedrooms (`~269.1 m²`), `8/8` Kitchen (`~74.0 m²`), `8/8` Store (`~16.0 m²`), `8/8` Wash (`~17.15 m²`), `0` Lift floor area.
- Plan #21 Sheet #5 regression: `5/5` Shop bays extracted; `H.P PARKING` clean polygon without overlapping triangles.

## Screenshot Verification Checklist
- [ ] **Sheet #3 Zoom (Flat + Core)**: Before = 8 Drawing Rooms & 2 Staircases pitch-black, Kitchen/Store diagonal leaks, Lift shafts green. After = all 8 Drawing Rooms, 24 Bedrooms, 8 Wash areas cleanly highlighted; zero leaks; Lift shafts marked Void (un-tiled).
- [ ] **Sheet #5 (`Ground Floor`)**: Before = `H.P PARKING` spiderweb triangles (`803.6 m²`) & 5 dark Shop bays. After = clean `H.P PARKING` fill around columns + all 5 Shop bays highlighted.
""",
    },
    {
        "title": "[Stage 2 & 6] Universal Geometry Extractors for RCC Columns (S-COL), Sunken Slabs (SUNK), Chajja Projections, Staircases & Shafts/Cutouts",
        "labels": ["cad-engine", "structural", "qto-accuracy", "canvas-highlighting", "audit:plan21", "priority:p1"],
        "body": """## Audit Evidence
All 5 of these components have exact closed CAD geometry on Sheet #3 yet currently receive **`0%` highlight and `0` QTO**:
1. **RCC Columns (`S-COL`)**: `74` closed polylines (`62 × 0.30×0.60`, `8 × 0.30×0.75`, `2 × 0.23×0.60`, `2` L-cols = **`18.32 m²` footprint** -> **`54.96 m³` RCC @ `3.0 m`** + **`406.8 m²` shuttering**). `frontend/src/components/StructuralEstimator/tagScanner.ts` only scans `TEXT` (`C1`, `C2`).
2. **Sunken Slabs (`SUNK`, `WASH SUNK`, `BALCONY SUNK`)**: `24` toilet boxes (`58.80 m²` @ `150 mm`), `8` wash boxes (`17.15 m²` @ `150 mm`), `8` balcony boxes (`26.82 m²` @ `75 mm`) = **`102.77 m²` waterproofing + `13.40 m³` coba filling** (currently hijacked as duplicate room floor polygons).
3. **Chajja / Projections (`PROJECTION` + `PROJECTINO`)**: `20 + 16 = 36` entities = **`87.1 m` run @ `0.300 m`** (`PROJ.TEXT`) -> **`26.13 m²` RCC chajja slab, `87.1 m` drip-mould, `52.3 m²` plaster/paint**.
4. **Dog-Legged Staircases (`STAIR` + `STAIR TEAX`)**: `45` tread/landing lines (`80.9 m`) across **`2` stair cores (`~23.0 m²`)**, `20` risers/floor (`0.15 m × 0.25 m`) -> **`40` granite treads/risers, `2` landing slabs, `~14 m` SS railing, waist-slab RCC**.
5. **Shafts & Cutouts (`LIFT` + `CUTOUT` + `OPEN`)**: `2` Lift shafts (**`12.62 m²`**) + `3` OTS `CUTOUT`s with diagonal `X` crosses -> slab/flooring void deduction, shaft plaster, **`2` Lift units**.

## Affected Files
- `backend/app/services/dxf_parser.py` (preserve `HATCH` & `INSERT` geometry in API payload)
- `frontend/src/components/StructuralEstimator/tagScanner.ts`
- `frontend/src/components/estimators/shared/cadLayerInference.ts`
- `frontend/src/components/estimators/ArchitecturalEstimator/ArchitecturalEstimatorPage.tsx`

## Actionable Checklist
- [ ] Verify `dxf_parser.py` preserves `HATCH` boundary paths and `INSERT` block geometry cleanly in `raw`/`fullRaw` API responses and pass them into frontend inference.
- [ ] **RCC Columns**: Detect closed rectangular/L polylines and solid hatches on column layers (fuzzy layer match + geometric size/aspect filter) to compute count, footprint `m²`, RCC `m³`, and shuttering `m²` even without `C1/C2` text tags.
- [ ] **Sunken Slabs**: Add `sunk_slab` role and extractor binding toilet/wash/balcony boxes to sunk depths (`150 mm` wet / `75 mm` balcony) from notes for waterproofing `m²` & coba `m³`.
- [ ] **Chajja Projections**: Fuzzy-match projection layers (`PROJECTION`, `PROJECTINO`, `CHAJJA`), extract exterior offset ribbons, and bind nearby width notes (`0.300 mt.`).
- [ ] **Staircases**: Implement geometric parallel tread-array detector (`8–12` parallel lines spaced `0.22–0.32 m` + `UP`/`DN`) computing flights, treads/risers, landings, and railing length.
- [ ] **Shafts & Cutouts**: Detect diagonal `X`-cross void rectangles and `LIFT` cores for void deduction, shaft plaster, and lift unit count.

## Automated Test Acceptance Criteria
- Unit tests verify each of the 5 geometric extractors independently.
- Plan #21 Sheet #3 assertions: `74` columns (`~18.32 m²`), `40` sunk boxes (`~102.77 m²`), `~87.1 m` chajja projection (`~26.13 m²`), `2` staircases (`~23.0 m²`), and `2` lift shafts (`~12.62 m²`) + `3` cutouts.

## Screenshot Verification Checklist
- [ ] **Sheet #3 Zoom (Flat + Core)**: Distinct visual overlays render accurately over all `S-COL` columns, `SUNK` wet slabs, `PROJECTION` chajja ribbons, `STAIR` flights, and `LIFT`/`CUTOUT` X-voids.
""",
    },
    {
        "title": "[Stage 6] Cross-Sheet 3D Building Stack Synthesis (Extract Floor Heights & Beam Depths from Sections AA/BB)",
        "labels": ["cad-engine", "qto-accuracy", "audit:plan21", "priority:p2"],
        "body": """## Audit Evidence
On Plan #21, Sections AA/BB explicitly draw floor-to-floor elevations (**`Plinth 3.80 m`**, **`Storey 3.00 m`**) and **beam depth (`0.45 m`)**, yet Floor Plan estimators hardcode `3.00 m` wall height (`+17.6%` masonry height inflation vs `2.55 m` clear height) and do not synthesize multi-floor stack rollups (`Plinth + 1st + Typical×3 + 5th + Terrace`) across sheets.

## Affected Files
- `backend/app/services/dxf_parser.py`
- `frontend/src/components/estimators/shared/cadLayerInference.ts`
- `frontend/src/components/estimators/ArchitecturalEstimator/ArchitecturalEstimatorPage.tsx`

## Actionable Checklist
- [ ] Parse elevation datum ladders (`+0.00`, `+3.80`, `+6.80`, etc.), slab thicknesses, and beam depths (`0.45 m`) from sheets classified as `vertical_section` (Stage 1).
- [ ] Propagate extracted storey heights and clear wall height (`storeyHeight - beamDepth`) into Floor Plan estimator parameters with traceable source metadata (`"From Section BB"`).
- [ ] Add cross-sheet floor-stack synthesis (`Plinth/Ground`, `1st`, `Typical × N`, `5th`, `Terrace`) for building-wide QTO rollup.

## Automated Test Acceptance Criteria
- Section datum parser unit test extracts `3.80 m` plinth, `3.00 m` typical storey, and `0.45 m` beam depth -> `2.55 m` clear wall height.
- Building stack rollup test verifies multi-floor totals match floor counts and per-sheet areas/volumes.

## Screenshot Verification Checklist
- [ ] **Architectural Estimator Parameters & Summary**: UI displays auto-populated `3.00 m` storey height / `0.45 m` beam depth (`2.55 m` clear) attributed to `Section - BB`, plus multi-sheet floor stack summary.
""",
    },
    {
        "title": "[Stage 7] Multi-Component Interactive Canvas Highlight Inspector, MEP Parametric Guardrail & Room Table UI Fix",
        "labels": ["canvas-highlighting", "mep", "audit:plan21", "priority:p1"],
        "body": """## Audit Evidence
1. **Blind Canvas Overlay**: `ArchitecturalEstimatorPage.tsx:917` only passes `renderRoomOverlay` to `CadEstimatorCanvas`. Detected walls (by thickness), openings, columns, stairs, sunk slabs, railings, and projections are never rendered on canvas, hiding contamination such as `TITEL BLOCK` walls.
2. **Silent MEP Fabrication**: On architectural-only drawings (no Plumbing/Electrical/Fire CAD layers), MEP estimators silently generate room-based parametric quantities and `inferLayerRole` suffers from false layer hijacking (e.g., `ms pipe`).
3. **Crushed UI Input**: Balcony room name `<input>` in the Architectural room table is crushed to `18 px` width.

## Affected Files
- `frontend/src/components/estimators/shared/CadEstimatorCanvas.tsx`
- `frontend/src/components/estimators/ArchitecturalEstimator/ArchitecturalEstimatorPage.tsx`
- `frontend/src/components/estimators/PlumbingEstimator/PlumbingEstimatorPage.tsx`
- `frontend/src/components/estimators/ElectricalEstimator/ElectricalEstimatorPage.tsx`
- `frontend/src/components/estimators/FireEstimator/FireEstimatorPage.tsx`
- `frontend/src/components/estimators/shared/cadLayerInference.ts` (`inferElectricalFromCad`, `inferPlumbingFromCad`, `inferFireFromCad`)

## Actionable Checklist
- [ ] Extend `CadEstimatorCanvas` / `ArchitecturalEstimatorPage` with toggleable, color-coded interactive highlight overlays for: `Rooms`, `Walls by Thickness`, `Parapet & Railings`, `Doors/Windows/Vents/Openings`, `Columns (S-COL)`, `Stairs`, `Sunk Slabs`, `Projections`, and `Voids`.
- [ ] Support clicking or hovering any row in any estimator table to highlight and focus its exact CAD geometry on canvas.
- [ ] Fix MEP layer matching in `inferLayerRole` / `inferPlumbingFromCad` / `inferElectricalFromCad` / `inferFireFromCad` to eliminate false layer hijacking (`ms pipe` on architectural drawings) and emit `measurementMode: 'measured' | 'parametric_allowance'`.
- [ ] Render an explicit **"No MEP Layers Found — Parametric Allowance Mode"** banner (and Measured vs Parametric badge) whenever an MEP estimator falls back to room-based allowances.
- [ ] Fix room-table CSS flex/grid sizing so room name `<input>` maintains a readable minimum width (never crushed to `18 px`).

## Automated Test Acceptance Criteria
- MEP inference unit tests on Plan #21 Sheet #3 (architectural-only layers) assert `0` hijacked pipe lengths and `measurementMode === 'parametric_allowance'`.
- `npm run build` in `frontend/` passes with zero TypeScript errors.

## Screenshot Verification Checklist
- [ ] **Sheet #3 Multi-Layer Canvas**: Layer toggle controls active with color-coded Rooms, Walls, Openings, Columns, Stairs, Sunk Slabs, and Railings visible.
- [ ] **Room Table UI**: Balcony row displays a fully readable room name `<input>` (`>= 120 px` wide).
- [ ] **Plumbing / Electrical / Fire Tabs on Plan #21**: Explicit `"No MEP Layers Found — Parametric Allowance Mode"` banner is visible and pipe lengths are not silently fabricated from architectural layers.
""",
    },
]


def build_epic_body(child_refs: List[Tuple[str, str]]) -> str:
    task_lines = "\n".join(f"- [ ] {ref} {title}" for ref, title in child_refs)
    return f"""## Goal
Umbrella tracking issue for upgrading PlanVault from text-and-regex guesswork to the **7-Stage Universal Computational-Geometry & Multi-Component Canvas Highlighting Engine** audited in `plan21_highlighting_and_qto_root_cause_audit_v2.md` (`1086 mansa BLOCK - A+B working plan`).

Every child issue below is only considered resolved when **both** its automated QTO/geometry tests pass and its **Before/After Canvas Highlight Screenshots** confirm zero ray-leaks, zero dark missed rooms/openings, and zero phantom highlights.

## Sub-Issues Progress
{task_lines}

## Plan #21 Master Scorecard (Baseline vs Target)
| Component (Sheet #3 unless noted) | True CAD Geometry | PlanVault Baseline | Baseline Error | Target Acceptance |
| :--- | :--- | :--- | :--- | :--- |
| **Title-Block Notes / Grid** | `0` rooms, `0 m` wall | `479.12 m²` (`4×` box) + `265.3 m` wall | `38.3%` walls / `43.4%` floor fake | `0` rooms, `0 m` walls |
| **Room Enclosures (`86` spaces)** | `~655.0 m²` (`8` Drawing, `24` Bed, `8` Kitchen, `8` Store, `8` Wash, `2` Stair, `0` Lift) | `1,104.7 m²` (`0/8` Drawing, `21/24` Bed, `2.75×` Kitchen, `3.40×` Store, `0/2` Stair, `9.79 m²` Lift) | **`+68.7%` net** (`+655.6 m²` fake minus `-195.8 m²` missed) | `~655 m² ± 5%`, `86/86` spaces, `0` Lift area |
| **Masonry Walls (`110–115 mm` / `230 mm`)** | `~394.0 m` @ `110–115 mm`, `0.0 m` @ `230 mm`, `2.55 m` clear ht -> `~105 m³` | `380.7 m` @ `115 mm` + `311.5 m` @ `230 mm`, `3.00 m` ht -> `322.77 m³` | **`+207%` (`3.1×` overcount)** | `0 m` `230 mm`, `~105 m³ ± 10%` |
| **Parapet vs Glass Railing** | `17.8 m` masonry parapet + `24.38 m` glass railing | `54.4 m` brick parapet + `0.0 m` glass railing | Mixed & priced as AAC brick | Separated (`17.8 m` / `24.38 m ± 5%`) |
| **Doors, Windows & Openings** | `D` `1.07×2.14`, `D1` `24×0.90`, `SD` `1.83×2.55`, `W` `1.50×1.79`, `W1` `0.44×1.33`, `V` `0.45×0.60`, `OPEN` `8×3.05m` | `W` `1.00×1.20` (`-55.3%`), `W1` `1.50×1.20` (`+207.6%`), `21/24` `D1`, `0` frame highlights | **`-55%` to `+208%`** + `0` canvas box | Exact geometric spans ±3% + frame highlights |
| **Columns, Sunk, Chajja, Stairs, Cutouts** | `74` `S-COL` (`18.32 m²`), `40` `SUNK` (`102.77 m²`), `36` `PROJECTION` (`87.1 m`), `2` Stairs (`23.0 m²`), `2` Lifts + `3` Cutouts | `0%` highlighted (`0` QTO) | **`-100%` missed** | All 5 extracted & highlighted on canvas |
| **Sheet #5 (`Ground Floor`)** | Clean `H.P PARKING` around `S-COL` + `5` Shop bays (`1–5`) | `4` spiderweb triangles (`803.6 m²`) + `0/5` Shop bays | Spiderweb explosion + `0/5` Shops | Clean `H.P PARKING` + `5/5` Shops |
| **Sheet #6 (`Section - BB`)** | Vertical section (`Plinth 3.80m`, `Storey 3.00m`, `Beam 0.45m` only) | `6,159.5 m²` floor tiles (₹76.91 Lakh) | **100% false cyan floor flood** | `0 m²` floor tiles; heights extracted |

## 4-View Visual Screenshot Sign-Off Matrix
- [ ] **View 1 — Sheet #3 (3BHK Flat + Core Zoom)**: All 8 Drawing Rooms, 24 Bedrooms, 8 Wash areas, 2 Staircases highlighted; zero Kitchen/Store ray-leaks; Lift shafts un-tiled; columns/sunk/projections overlaid.
- [ ] **View 2 — Sheet #3 (Doors & Windows Close-Up)**: Clicking `W`, `W1`, `D1`, `SD` draws frame highlights directly on CAD window/door geometry.
- [ ] **View 3 — Sheet #5 (Ground Floor)**: `H.P PARKING` renders cleanly around `S-COL` columns (zero spiderwebs) and all 5 Shop bays (`1–5`) are highlighted.
- [ ] **View 4 — Sheet #6 (`Section - BB`)**: Zero cyan floor-tile flood; section datum heights (`3.80 m`, `3.00 m`, `0.45 m`) linked to building stack.
"""


def validate_definitions() -> None:
    assert len(CHILD_ISSUES) == 8, f"Expected 8 child issues, found {len(CHILD_ISSUES)}"
    epic_title = "[Epic] Universal Computational-Geometry QTO & Multi-Component Canvas Highlighting Engine (Plan #21 Audit v2)"
    all_titles = [epic_title] + [str(i["title"]) for i in CHILD_ISSUES]
    assert len(set(all_titles)) == len(all_titles), "Issue titles must be unique"

    required_sections = [
        "## Audit Evidence",
        "## Affected Files",
        "## Actionable Checklist",
        "- [ ]",
        "## Automated Test Acceptance Criteria",
        "## Screenshot Verification Checklist",
    ]
    for issue in CHILD_ISSUES:
        labels = issue["labels"]
        assert isinstance(labels, list) and labels, f"Missing labels on {issue['title']}"
        for lbl in labels:
            assert lbl in LABELS, f"Unknown label '{lbl}' on '{issue['title']}'"
        body = str(issue["body"])
        for marker in required_sections:
            assert marker in body, f"Missing '{marker}' in '{issue['title']}'"

    for lbl in ("epic", "audit:plan21", "priority:p0"):
        assert lbl in LABELS, f"Unknown epic label '{lbl}'"


def run_gh(args: List[str]) -> str:
    proc = subprocess.run(["gh", *args], capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"gh {' '.join(args)} failed ({proc.returncode}): {proc.stderr.strip() or proc.stdout.strip()}")
    return proc.stdout.strip()


def fetch_existing_issues(repo: str) -> Dict[str, Tuple[int, str]]:
    out = run_gh([
        "issue", "list",
        "--repo", repo,
        "--state", "all",
        "--limit", "500",
        "--json", "number,title,url",
    ])
    items = json.loads(out or "[]")
    return {item["title"]: (int(item["number"]), str(item["url"])) for item in items}


def create_issue(repo: str, title: str, body: str, labels: List[str]) -> Tuple[int, str]:
    with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False, encoding="utf-8") as tmp:
        tmp.write(body)
        tmp_path = tmp.name
    try:
        cmd = ["issue", "create", "--repo", repo, "--title", title, "--body-file", tmp_path]
        for lbl in labels:
            cmd.extend(["--label", lbl])
        url = run_gh(cmd)
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)

    m = re.search(r"/issues/(\d+)\s*$", url)
    if not m:
        raise RuntimeError(f"Could not parse issue number from gh output: {url!r}")
    return int(m.group(1)), url.strip()


def main() -> int:
    parser = argparse.ArgumentParser(description="Create Plan #21 v2 audit labels & issues via gh CLI.")
    parser.add_argument("--repo", default=DEFAULT_REPO, help=f"Target GitHub repo (default: {DEFAULT_REPO})")
    parser.add_argument("--dry-run", action="store_true", help="Validate and print plan without calling gh")
    args = parser.parse_args()

    validate_definitions()

    if args.dry_run:
        print(f"[DRY RUN] Validated {len(LABELS)} labels, {len(CHILD_ISSUES)} child issues, and 1 epic for {args.repo}.")
        for name, (color, desc) in LABELS.items():
            print(f"  label: {name} (#{color}) - {desc}")
        placeholder_refs: List[Tuple[str, str]] = []
        for idx, issue in enumerate(CHILD_ISSUES, start=1):
            print(f"  child #{idx}: {issue['title']} [{', '.join(issue['labels'])}]")
            placeholder_refs.append((f"#TBD-{idx}", str(issue["title"])))
        epic_body = build_epic_body(placeholder_refs)
        assert "## Sub-Issues Progress" in epic_body
        print("  epic: [Epic] Universal Computational-Geometry QTO & Multi-Component Canvas Highlighting Engine (Plan #21 Audit v2)")
        return 0

    if not shutil.which("gh"):
        print("Error: 'gh' CLI not found on PATH. Install with 'brew install gh' and run 'gh auth login'.", file=sys.stderr)
        return 1

    run_gh(["auth", "status"])

    for name, (color, desc) in LABELS.items():
        run_gh([
            "label", "create", name,
            "--repo", args.repo,
            "--color", color,
            "--description", desc,
            "--force",
        ])
        print(f"Ensured label: {name}")

    existing = fetch_existing_issues(args.repo)
    child_refs: List[Tuple[str, str]] = []
    created_or_found: List[Tuple[int, str, str, str]] = []

    for issue in CHILD_ISSUES:
        title = str(issue["title"])
        labels = [str(l) for l in issue["labels"]]
        body = str(issue["body"])
        if title in existing:
            num, url = existing[title]
            status = "existing"
        else:
            num, url = create_issue(args.repo, title, body, labels)
            status = "created"
        child_refs.append((f"#{num}", title))
        created_or_found.append((num, status, title, url))
        print(f"[{status}] #{num}: {title} -> {url}")

    epic_title = "[Epic] Universal Computational-Geometry QTO & Multi-Component Canvas Highlighting Engine (Plan #21 Audit v2)"
    epic_labels = ["epic", "audit:plan21", "priority:p0"]
    epic_body = build_epic_body(child_refs)

    if epic_title in existing:
        epic_num, epic_url = existing[epic_title]
        run_gh(["issue", "edit", str(epic_num), "--repo", args.repo, "--body", epic_body])
        epic_status = "updated"
    else:
        epic_num, epic_url = create_issue(args.repo, epic_title, epic_body, epic_labels)
        epic_status = "created"

    print(f"[{epic_status}] #{epic_num}: {epic_title} -> {epic_url}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
