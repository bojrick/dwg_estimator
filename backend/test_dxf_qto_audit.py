import tempfile
from pathlib import Path
import ezdxf
import pytest

from app.services.dxf_parser import extract_dxf_raw_entities


def _build_audit_dxf(path: Path) -> None:
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 6  # Meters
    msp = doc.modelspace()

    for layer_name in ("TITEL BLOCK", "WALL", "S-COL", "SUNK", "DOOR & WIN.", "SLAB", "TEXT"):
        if layer_name not in doc.layers:
            doc.layers.add(layer_name)

    # 1. Block definition for DOOR1 (0.90 m door leaf + sill reference + swing arc)
    door_blk = doc.blocks.new(name="DOOR1")
    door_blk.add_line((0, 0), (0, 0.90))
    door_blk.add_line((0, 0), (0.90, 0))
    door_blk.add_arc(center=(0, 0), radius=0.90, start_angle=0, end_angle=90)

    # 2. Sheet 1: Typical Floor Working Plan inside TITEL BLOCK frame (48 x 30 m)
    msp.add_lwpolyline(
        [(0, 0), (48, 0), (48, 30), (0, 30), (0, 0)],
        close=True,
        dxfattribs={"layer": "TITEL BLOCK"},
    )
    msp.add_text("TYPICAL FLOOR WORKING PLAN", dxfattribs={"layer": "TITEL BLOCK", "height": 0.45}).set_placement((2, 1.5))
    msp.add_text("BED ROOM", dxfattribs={"layer": "TEXT", "height": 0.25}).set_placement((10, 15))
    msp.add_text("3.50 X 4.00", dxfattribs={"layer": "TEXT", "height": 0.22}).set_placement((10, 14.5))

    # Double-line wall
    msp.add_line((8, 12), (14, 12), dxfattribs={"layer": "WALL"})
    msp.add_line((8, 12.115), (14, 12.115), dxfattribs={"layer": "WALL"})

    # Column polyline + HATCH
    col_pts = [(8.0, 12.0), (8.23, 12.0), (8.23, 12.45), (8.0, 12.45)]
    msp.add_lwpolyline(col_pts, close=True, dxfattribs={"layer": "S-COL"})
    col_hatch = msp.add_hatch(color=1, dxfattribs={"layer": "S-COL"})
    col_hatch.paths.add_polyline_path(col_pts, is_closed=True)

    # Sunken slab boundary + HATCH
    sunk_pts = [(15.0, 12.0), (17.0, 12.0), (17.0, 14.5), (15.0, 14.5)]
    msp.add_lwpolyline(sunk_pts, close=True, dxfattribs={"layer": "SUNK"})
    sunk_hatch = msp.add_hatch(color=30, dxfattribs={"layer": "SUNK"})
    sunk_hatch.paths.add_polyline_path(sunk_pts, is_closed=True)

    # Door INSERT
    msp.add_blockref("DOOR1", (11.0, 12.0), dxfattribs={"layer": "DOOR & WIN.", "rotation": 90.0})

    # 3. Sheet 2: Section - BB frame offset in X (30 x 28 m)
    msp.add_lwpolyline(
        [(60, 0), (90, 0), (90, 28), (60, 28), (60, 0)],
        close=True,
        dxfattribs={"layer": "TITEL BLOCK"},
    )
    msp.add_text("SECTION - BB", dxfattribs={"layer": "TITEL BLOCK", "height": 0.45}).set_placement((62, 1.5))
    msp.add_text("+3.80", dxfattribs={"layer": "TEXT", "height": 0.25}).set_placement((64, 5.0))
    msp.add_text("+6.80", dxfattribs={"layer": "TEXT", "height": 0.25}).set_placement((64, 8.0))
    msp.add_lwpolyline(
        [(66, 5.0), (84, 5.0), (84, 5.15), (66, 5.15)],
        close=True,
        dxfattribs={"layer": "SLAB"},
    )

    doc.saveas(str(path))


def test_extract_dxf_raw_entities_preserves_sheets_hatches_and_inserts():
    with tempfile.TemporaryDirectory(prefix="dxf_audit_") as tmp:
        dxf_path = Path(tmp) / "audit_multi_sheet.dxf"
        _build_audit_dxf(dxf_path)

        payload = extract_dxf_raw_entities(dxf_path)

        assert payload["unit_name"] == "m"
        assert payload["scale_to_m"] == 1.0

        # Multi-sheet detection preserves floor_plan & section categories + view_type + layer
        sheets = payload["sheets"]
        assert len(sheets) >= 2, f"Expected >=2 sheets, got {sheets}"
        categories = {s["category"] for s in sheets}
        view_types = {s["view_type"] for s in sheets}
        assert "floor_plan" in categories
        assert "section" in categories
        assert "floor_plan" in view_types
        assert "vertical_section" in view_types
        for sh in sheets:
            assert sh["layer"] == "TITEL BLOCK"
            assert sh["bbox"]["width"] > 20
            assert sh["bbox"]["height"] > 20

        # Hatches preserved with boundary loops and layer
        hatch_layers = {h["layer"] for h in payload["hatches"]}
        assert "S-COL" in hatch_layers
        assert "SUNK" in hatch_layers
        for h in payload["hatches"]:
            assert len(h["points"]) >= 3

        # Block INSERT preserved with dimensions, bbox, and expanded primitives
        door_inserts = [ins for ins in payload["inserts"] if ins["block_name"] == "DOOR1"]
        assert len(door_inserts) == 1
        ins = door_inserts[0]
        assert ins["layer"] == "DOOR & WIN."
        assert ins["width_raw"] > 0.5
        assert ins["depth_raw"] > 0.5
        assert len(ins["bbox"]) == 4

        # Expanded block arc and wall lines present
        assert any(ac.get("block") == "DOOR1" and ac["type"] == "ARC" for ac in payload["arcs_circles"])
        assert any(ln["layer"] == "WALL" for ln in payload["lines"])
        assert len(payload["layers"]) >= 5


def test_extract_dxf_raw_entities_scale_override():
    with tempfile.TemporaryDirectory(prefix="dxf_audit_override_") as tmp:
        dxf_path = Path(tmp) / "override.dxf"
        _build_audit_dxf(dxf_path)

        payload = extract_dxf_raw_entities(dxf_path, override_scale_to_m=0.001)
        assert payload["scale_to_m"] == 0.001
        assert payload["unit_name"] == "mm"


def test_geometric_view_type_classification_without_section_title():
    with tempfile.TemporaryDirectory(prefix="dxf_audit_view_") as tmp:
        dxf_path = Path(tmp) / "view_types.dxf"
        doc = ezdxf.new("R2010")
        doc.header["$INSUNITS"] = 6
        msp = doc.modelspace()
        for lyr in ("TITEL BLOCK", "SLAB", "TEXT", "WINDOW"):
            if lyr not in doc.layers:
                doc.layers.add(lyr)

        # Sheet A: vertical section with NO 'SECTION' title text — purely datum ladder + slab bands
        msp.add_lwpolyline([(0, 0), (30, 0), (30, 28), (0, 28)], close=True, dxfattribs={"layer": "TITEL BLOCK"})
        msp.add_text("CROSS CUT A-A", dxfattribs={"layer": "TITEL BLOCK", "height": 0.4}).set_placement((2, 1.5))
        for idx, elev in enumerate((3.80, 6.80, 9.80, 12.80)):
            y = 5.0 + idx * 3.0
            msp.add_text(f"+{elev:.2f} MT.", dxfattribs={"layer": "TEXT", "height": 0.25}).set_placement((24, y))
            msp.add_lwpolyline(
                [(4, y), (22, y), (22, y + 0.15), (4, y + 0.15)],
                close=True,
                dxfattribs={"layer": "SLAB"},
            )

        # Sheet B: facade elevation
        msp.add_lwpolyline([(40, 0), (75, 0), (75, 28), (40, 28)], close=True, dxfattribs={"layer": "TITEL BLOCK"})
        msp.add_text("FRONT ELEVATION", dxfattribs={"layer": "TITEL BLOCK", "height": 0.4}).set_placement((42, 1.5))
        for idx, elev in enumerate((3.80, 6.80, 9.80, 12.80)):
            y = 5.0 + idx * 3.0
            msp.add_text(f"+{elev:.2f} MT.", dxfattribs={"layer": "TEXT", "height": 0.25}).set_placement((70, y))

        doc.saveas(str(dxf_path))
        payload = extract_dxf_raw_entities(dxf_path)
        by_title = {s["title"]: s for s in payload["sheets"]}
        assert by_title["CROSS CUT A-A"]["view_type"] == "vertical_section"
        assert by_title["FRONT ELEVATION"]["view_type"] == "facade_elevation"


def test_multi_sheet_entity_bboxes_stay_disjoint():
    with tempfile.TemporaryDirectory(prefix="dxf_audit_crop_") as tmp:
        dxf_path = Path(tmp) / "audit_multi_sheet.dxf"
        _build_audit_dxf(dxf_path)

        payload = extract_dxf_raw_entities(dxf_path)
        sheets = payload["sheets"]
        plan_sheet = next(s for s in sheets if s["category"] == "floor_plan")
        sec_sheet = next(s for s in sheets if s["category"] == "section")

        pb = plan_sheet["bbox"]
        sb = sec_sheet["bbox"]
        # Floor plan walls lie inside plan bbox only; section slabs lie inside section bbox only
        wall_xs = [ln["start"][0] for ln in payload["lines"] if ln.get("layer") == "WALL"]
        slab_xs = [pt[0] for pl in payload["polylines"] if pl.get("layer") == "SLAB" for pt in pl["points"]]
        assert wall_xs and all(pb["min_x"] <= x <= pb["max_x"] for x in wall_xs)
        assert slab_xs and all(sb["min_x"] <= x <= sb["max_x"] for x in slab_xs)


def test_imperial_unitless_uccs_inches_scale_inference():
    with tempfile.TemporaryDirectory(prefix="dxf_audit_uccs_") as tmp:
        dxf_path = Path(tmp) / "uccs_unitless_inches.dxf"
        doc = ezdxf.new("R2010")
        doc.header["$INSUNITS"] = 0  # Unitless DXF drawn in inches (e.g. 144" x 120" room, 36" x 84" door)
        msp = doc.modelspace()
        msp.add_lwpolyline([(0, 0), (600, 0), (600, 480), (0, 480)], close=True, dxfattribs={"layer": "TITEL BLOCK"})
        msp.add_text("GROUND FLOOR PLAN", dxfattribs={"layer": "TITEL BLOCK", "height": 12}).set_placement((24, 24))
        msp.add_lwpolyline([(100, 100), (244, 100), (244, 220), (100, 220)], close=True, dxfattribs={"layer": "WALL"})
        msp.add_text("CONF. ROOM 12'-0\" X 10'-0\"", dxfattribs={"layer": "TEXT", "height": 8}).set_placement((120, 160))
        msp.add_text("D1 36\" X 84\"", dxfattribs={"layer": "TEXT", "height": 6}).set_placement((150, 96))
        doc.saveas(str(dxf_path))

        payload = extract_dxf_raw_entities(dxf_path)
        assert abs(payload["scale_to_m"] - 0.0254) < 0.002
        assert payload["unit_name"] == "in"


def test_merge_dwg_views_preserves_inserts_and_border_polylines():
    from app.services.dxf_parser import merge_dwg_views_to_single_plan

    files_data = {
        "file_0": {
            "filename": "first_floor.dwg",
            "raw_data": {
                "scale_to_m": 1.0,
                "sheets": [{"id": "sheet_1", "name": "FIRST FLOOR", "bbox": {"min_x": 0, "min_y": 0, "max_x": 20, "max_y": 15, "width": 20, "height": 15}}],
                "layers": [{"name": "E-CONDUIT", "color": "#22d3ee"}],
                "lines": [{"layer": "E-CONDUIT", "start": [2, 2], "end": [12, 2]}],
                "polylines": [{"layer": "E-CONDUIT", "closed": False, "points": [[1, 1], [21.5, 1]]}],
                "arcs_circles": [],
                "texts": [],
                "hatches": [],
                "inserts": [{"layer": "E-LTG", "name": "LIGHTS", "block_name": "CEILING :: LIGHTS", "pos": [5, 5], "width_raw": 0.4, "depth_raw": 0.4, "bbox": [4.8, 4.8, 5.2, 5.2]}],
            },
        },
        "file_1": {
            "filename": "ground_floor.dwg",
            "raw_data": {
                "scale_to_m": 1.0,
                "sheets": [{"id": "sheet_1", "name": "GROUND FLOOR", "bbox": {"min_x": -50, "min_y": -40, "max_x": -30, "max_y": -25, "width": 20, "height": 15}}],
                "layers": [{"name": "E-AC", "color": "#f43f5e"}],
                "lines": [{"layer": "E-AC", "start": [-45, -35], "end": [-44, -35]}],
                "polylines": [],
                "arcs_circles": [],
                "texts": [],
                "hatches": [],
                "inserts": [{"layer": "E-SB", "name": "SB", "block_name": "SWITCH BOARD", "pos": [-40, -32], "width_raw": 0.3, "depth_raw": 0.2, "bbox": [-40.15, -32.1, -39.85, -31.9]}],
            },
        },
    }
    selected = [
        {"id": "file_0__sheet_1", "name": "FIRST FLOOR", "file_id": "file_0", "bbox": {"min_x": 0, "min_y": 0, "max_x": 20, "max_y": 15, "width": 20, "height": 15}},
        {"id": "file_1__sheet_1", "name": "GROUND FLOOR", "file_id": "file_1", "bbox": {"min_x": -50, "min_y": -40, "max_x": -30, "max_y": -25, "width": 20, "height": 15}},
    ]
    merged = merge_dwg_views_to_single_plan(selected, files_data)
    assert len(merged["sheets"]) == 2
    assert len(merged["polylines"]) == 1  # border-straddling polyline preserved
    assert len(merged["inserts"]) == 2
    assert merged["inserts"][0]["block_name"] == "CEILING :: LIGHTS"
    assert merged["inserts"][1]["block_name"] == "SWITCH BOARD"
    assert "bbox" in merged["inserts"][1]


def test_nested_shtmu_frames_height_priority_and_split_sheet_number():
    with tempfile.TemporaryDirectory(prefix="dxf_audit_shtmu_") as tmp:
        dxf_path = Path(tmp) / "nested_shtmu.dxf"
        doc = ezdxf.new("R2010")
        doc.header["$INSUNITS"] = 6  # Meters
        msp = doc.modelspace()
        doc.layers.add("SHTMU")

        # Outer 98 x 70 m sheet frame on SHTMU
        msp.add_lwpolyline(
            [(0, 0), (98, 0), (98, 70), (0, 70)],
            close=True,
            dxfattribs={"layer": "SHTMU"},
        )
        # Inner 31 x 14 m table/notes box also on SHTMU (must be swallowed by outer sheet)
        msp.add_lwpolyline(
            [(4, 4), (35, 4), (35, 18), (4, 18)],
            close=True,
            dxfattribs={"layer": "SHTMU"},
        )
        # Small-height note matching keyword vs larger-height main title
        msp.add_text(
            "FIRE HYDRANT FLOOR PLAN NOTE",
            dxfattribs={"layer": "SHTMU", "height": 0.18},
        ).set_placement((6, 10))
        msp.add_text(
            "GROUND FLOOR PLAN",
            dxfattribs={"layer": "SHTMU", "height": 0.45},
        ).set_placement((72, 6))
        msp.add_text(
            "BLOCK:- A+D",
            dxfattribs={"layer": "SHTMU", "height": 0.35},
        ).set_placement((72, 4))
        # Split sheet number texts in bottom-right title corner
        msp.add_text("4", dxfattribs={"layer": "SHTMU", "height": 0.37}).set_placement((95.0, 2.0))
        msp.add_text("/18", dxfattribs={"layer": "SHTMU", "height": 0.37}).set_placement((95.6, 2.0))

        doc.saveas(str(dxf_path))
        payload = extract_dxf_raw_entities(dxf_path)
        sheets = payload["sheets"]
        assert len(sheets) == 1, f"Expected 1 outer sheet, got {sheets}"
        sh = sheets[0]
        assert sh["layer"] == "SHTMU"
        assert sh["sheet_number"] == "4/18"
        assert "GROUND FLOOR PLAN" in sh["name"]
        assert "4/18" in sh["name"]
        assert sh["category"] == "floor_plan"


if __name__ == "__main__":
    test_extract_dxf_raw_entities_preserves_sheets_hatches_and_inserts()
    test_extract_dxf_raw_entities_scale_override()
    test_geometric_view_type_classification_without_section_title()
    test_multi_sheet_entity_bboxes_stay_disjoint()
    print("test_dxf_qto_audit passed!")
