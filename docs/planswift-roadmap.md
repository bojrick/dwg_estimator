# PlanSwift-Inspired Digital Takeoff & Estimating Roadmap

Umbrella Epic: [#18 — Epic: PlanSwift-Inspired Digital Takeoff & Estimating Roadmap](https://github.com/bojrick/dwg_estimator/issues/18)

---

## Stepped Phases (Easiest → Largest)

| Phase | Issue | Scope | Effort | Depends On | Status |
|---|---|---|---|---|---|
| **Phase 0** | [#19](https://github.com/bojrick/dwg_estimator/issues/19) | Architectural Estimator Step 2: Replace 2-Point Box with Polygon Area Tool | Lowest | — | Open |
| **Phase 1** | [#20](https://github.com/bojrick/dwg_estimator/issues/20) | Manual Room Cutout / Subtract Area Tool (PlanSwift Cutout) | Lowest | #19 | Open |
| **Phase 2** | [#21](https://github.com/bojrick/dwg_estimator/issues/21) | Multi-Segment Linear (Polyline) Takeoff for Walls, Pipes & Conduits | Low | — | Open |
| **Phase 3** | [#22](https://github.com/bojrick/dwg_estimator/issues/22) | Point-and-Click Symbol Count Pins (PlanSwift Count) | Low–Med | — | Open |
| **Phase 4** | [#23](https://github.com/bojrick/dwg_estimator/issues/23) | Reusable Rate & Spec Presets Library (PlanSwift Assemblies / Rate Cards) | Medium | — | Open |
| **Phase 5** | [#24](https://github.com/bojrick/dwg_estimator/issues/24) | Formatted Excel (`.xlsx`) BOQ & Visual Takeoff PDF Export | Medium | — | Open |
| **Phase 6** | [#25](https://github.com/bojrick/dwg_estimator/issues/25) | Cross-Discipline Master Project BOQ Rollup (PlanSwift Job Summary) | Med–High | #24 *(optional)* | Open |
| **Phase 7A** | [#26](https://github.com/bojrick/dwg_estimator/issues/26) | Plan Revision Overlay — Rev A vs Rev B Visual Diff | High | — | Open |
| **Phase 7B** | [#27](https://github.com/bojrick/dwg_estimator/issues/27) | Standalone PDF / Image Blueprint Takeoff + 2-Pt Scale Calibration | High | #19, #21, #22 | Open |

---

## Already Implemented in PlanVault (Intentionally Skipped)

| PlanSwift Feature | Already Exists In | Notes |
|---|---|---|
| Auto Takeoff / Auto Scale / Sheet Splitting | `dxf_parser.py`, `cadLayerInference.ts`, unit switcher (`m/mm/cm/ft/in`) | Skipped |
| Distance & Polygon Area Measure + Ortho/OTrack + Saved Measurements | `OpenCadViewer.tsx` (F8/F11, saved measurements), `CadEstimatorCanvas.tsx` | Skipped |
| Crop / Isolate Region | `Crop area` (`boxSelectLabel`) across estimators | Skipped |
| Project & Multi-Sheet Organization | `ProjectSidebar.tsx`, `SheetSelectorModal.tsx`, sheet dropdown | Skipped |
| Free Viewer / Share Link | `/plans/share/{share_token}` + guest CAD preview | Skipped |
| Version History / Snapshots | `VersionHistoryControl.tsx` | Skipped |
| Single-Discipline Multi-Sheet Rollup & CSV Export | `computeBuildingStackRollup` + `onExportCsv` | Skipped |
| Auto Column Holes (`S-COL`) in Rooms | `cadLayerInference.ts` Stage 4c + `evenodd` fill | Auto skipped; manual cutout UI tracked in #20 |
| Companion Reference PDF Attachment | `/plans/{id}/pdf` + `/generate-pdf` | Attachment skipped; standalone PDF/image takeoff + 2-pt calibration tracked in #27 |
