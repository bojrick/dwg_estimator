import json
import os
from pathlib import Path
from unittest.mock import patch

import ezdxf

from app.services.dxf_parser import _detect_drawing_sheets, extract_dxf_raw_entities
from app.services.structural_ai import ai_refine_detected_sheets


def _add_dense_box_grid(msp, x0: float, y0: float, w: float, h: float, layer: str = "A-GRID", n_lines: int = 16) -> None:
    """Adds enough lines inside [x0, x0+w] x [y0, y0+h] to form a spatial island."""
    for i in range(n_lines):
        frac = (i + 1) / (n_lines + 1)
        msp.add_line((x0 + w * frac, y0), (x0 + w * frac, y0 + h), dxfattribs={"layer": layer})
        msp.add_line((x0, y0 + h * frac), (x0 + w, y0 + h * frac), dxfattribs={"layer": layer})


def test_unframed_islands_valley_split_and_plinth_rejection(tmp_path: Path):
    """
    Reproduces unframed Modelspace layout:
    - Plinth protection closed LWPOLYLINEs on '3 SILL LEVEL' must NOT be accepted as framed sheets.
    - Unframed floor plans with titles placed below them are detected and named properly.
    - Two closely spaced elevations sharing an island cluster are valley-split by their title anchors.
    """
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 6  # Meters
    msp = doc.modelspace()

    # 1. Ground Floor Plan with plinth-protection outline inside + title below
    msp.add_lwpolyline([(0, 100), (24.9, 100), (24.9, 112.35), (0, 112.35)], close=True, dxfattribs={"layer": "3 SILL LEVEL"})
    _add_dense_box_grid(msp, 0, 100, 24.9, 12.35, layer="01 BRICK WALL", n_lines=16)
    msp.add_text("PLINTH PROTECTION LVL : +0.45", height=0.25, dxfattribs={"layer": "4 TEXT GENERAL"}).set_placement((5, 105))
    msp.add_text("CLASS ROOM 6.10 X 7.30", height=0.25, dxfattribs={"layer": "4 TEXT GENERAL"}).set_placement((10, 106))
    msp.add_text("GROUND FLOOR PLAN", height=0.75, dxfattribs={"layer": "NAME PLATE"}).set_placement((8, 95))

    # 2. Two elevations placed ~3.5m apart horizontally with separate title anchors below
    _add_dense_box_grid(msp, 0, 20, 20, 10, layer="ELEVATION", n_lines=14)
    msp.add_text("ELEVATION - A", height=0.45, dxfattribs={"layer": "Defpoints"}).set_placement((8, 17))
    _add_dense_box_grid(msp, 23.5, 20, 20, 10, layer="ELEVATION", n_lines=14)
    msp.add_text("ELEVATION - C", height=0.45, dxfattribs={"layer": "Defpoints"}).set_placement((31, 17))

    dxf_path = tmp_path / "unframed_test.dxf"
    doc.saveas(dxf_path)

    raw = extract_dxf_raw_entities(dxf_path)
    sheets = raw["sheets"]
    names = [s["name"] for s in sheets]

    assert all(s["detection_source"] == "island" for s in sheets), f"Plinth outline leaked as frame: {sheets}"
    assert any("GROUND FLOOR PLAN" in n for n in names), f"Missing Ground Floor Plan in {names}"
    assert any("ELEVATION - A" in n for n in names), f"Missing Elevation A in {names}"
    assert any("ELEVATION - C" in n for n in names), f"Missing Elevation C in {names}"

    gf = next(s for s in sheets if "GROUND FLOOR PLAN" in s["name"])
    assert gf["view_type"] == "floor_plan"


def test_framed_titleblock_sheets_preserved_without_duplicate_islands(tmp_path: Path):
    """Standard framed titleblock sheets remain Pass 1 'frame' sheets with no duplicate islands."""
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 6
    msp = doc.modelspace()

    for idx, (ox, title, snum) in enumerate([
        (0, "GROUND FLOOR PLAN", "1/2"),
        (60, "FIRST FLOOR PLAN", "2/2"),
    ]):
        msp.add_lwpolyline([(ox, 0), (ox + 42, 0), (ox + 42, 30), (ox, 30)], close=True, dxfattribs={"layer": "TITLE_BORDER"})
        _add_dense_box_grid(msp, ox + 4, 4, 30, 20, layer="A-GRID", n_lines=12)
        msp.add_text(title, height=0.8, dxfattribs={"layer": "TITLE_TEXT"}).set_placement((ox + 28, 3))
        msp.add_text(snum, height=0.5, dxfattribs={"layer": "TITLE_TEXT"}).set_placement((ox + 38, 2))

    dxf_path = tmp_path / "framed_test.dxf"
    doc.saveas(dxf_path)
    raw = extract_dxf_raw_entities(dxf_path)
    sheets = raw["sheets"]

    assert len(sheets) == 2
    assert all(s["detection_source"] == "frame" for s in sheets)
    assert sheets[0]["sheet_number"] == "1/2"
    assert sheets[1]["sheet_number"] == "2/2"


def test_mixed_framed_and_unframed_dwg(tmp_path: Path):
    """Mixed DWG detects both Pass 1 framed sheets and Pass 2 residual unframed islands."""
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 6
    msp = doc.modelspace()

    # Framed sheet
    msp.add_lwpolyline([(0, 0), (40, 0), (40, 30), (0, 30)], close=True, dxfattribs={"layer": "TITLE_FRAME"})
    _add_dense_box_grid(msp, 5, 5, 25, 18, layer="A-GRID", n_lines=10)
    msp.add_text("GROUND FLOOR PLAN", height=0.7, dxfattribs={"layer": "TITLE"}).set_placement((25, 3))
    msp.add_text("1/1", height=0.4, dxfattribs={"layer": "TITLE"}).set_placement((36, 2))

    # Unframed island far to the right
    _add_dense_box_grid(msp, 100, 0, 22, 12, layer="ELEVATION", n_lines=14)
    msp.add_text("ELEVATION - A", height=0.45, dxfattribs={"layer": "Defpoints"}).set_placement((108, -3))

    dxf_path = tmp_path / "mixed_test.dxf"
    doc.saveas(dxf_path)
    raw = extract_dxf_raw_entities(dxf_path)
    sources = {s["detection_source"] for s in raw["sheets"]}
    assert sources == {"frame", "island"}


def test_mm_scaled_unframed_islands(tmp_path: Path):
    """Scale normalization works cleanly for millimeter-unit unframed DWGs ($INSUNITS=4)."""
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 4  # Millimeters
    msp = doc.modelspace()

    _add_dense_box_grid(msp, 0, 0, 20000, 12000, layer="A-GRID", n_lines=14)
    msp.add_text("FIRST FLOOR PLAN", height=600, dxfattribs={"layer": "NAME PLATE"}).set_placement((7000, -3000))

    dxf_path = tmp_path / "mm_unframed.dxf"
    doc.saveas(dxf_path)
    raw = extract_dxf_raw_entities(dxf_path)
    assert abs(raw["scale_to_m"] - 0.001) < 1e-6
    assert len(raw["sheets"]) == 1
    assert raw["sheets"][0]["name"] == "FIRST FLOOR PLAN"
    assert raw["sheets"][0]["detection_source"] == "island"


def test_paperspace_viewport_fallback():
    """PaperSpace VIEWPORT fallback triggers only when Modelspace yields 0 sheets."""
    doc = ezdxf.new("R2010")
    layout = doc.layouts.new("A1-FloorPlan")
    layout.add_viewport(center=(10, 10), size=(20, 14), view_center_point=(50, 60), view_height=28)

    sheets = _detect_drawing_sheets([], [], 1.0, raw_lines=[], doc=doc)
    assert len(sheets) == 1
    assert sheets[0]["detection_source"] == "layout"
    assert sheets[0]["name"] == "A1-FloorPlan"
    assert sheets[0]["bbox"]["min_x"] == 30.0
    assert sheets[0]["bbox"]["max_x"] == 70.0


def test_ai_refine_detected_sheets_v2_payload_and_keep_false():
    """ai_refine_detected_sheets sends detection_source/entity_count/center and honors keep=false."""
    sample_sheets = [
        {
            "id": "sheet_1",
            "name": "GROUND FLOOR PLAN",
            "layer": "MODELSPACE",
            "detection_source": "island",
            "entity_count": 1685,
            "text_count": 172,
            "title_block_texts": ["GROUND FLOOR PLAN", "CLASS ROOM"],
            "bbox": {"min_x": -13.8, "min_y": 333.0, "max_x": 28.8, "max_y": 360.6, "width": 42.6, "height": 27.6},
        },
        {
            "id": "sheet_2",
            "name": "PLINTH PROTECTION LVL : +0.45",
            "layer": "MODELSPACE",
            "detection_source": "island",
            "entity_count": 682,
            "text_count": 58,
            "title_block_texts": ["PLINTH PROTECTION LVL : +0.45"],
            "bbox": {"min_x": -77.1, "min_y": 338.3, "max_x": -34.9, "max_y": 358.6, "width": 42.2, "height": 20.3},
        },
    ]

    captured = {}

    def fake_http(**kwargs):
        captured["payload"] = json.loads(kwargs["canonical_payload"])
        return (
            {
                "sheets": [
                    {
                        "id": "sheet_1",
                        "keep": True,
                        "reason": "",
                        "name": "Ground Floor Plan",
                        "sheet_number": "",
                        "category": "floor_plan",
                        "view_type": "floor_plan",
                        "description": "Main ground floor classroom layout",
                    },
                    {
                        "id": "sheet_2",
                        "keep": False,
                        "reason": "Untitled working draft duplicate",
                        "name": "Draft Floor Plan",
                        "sheet_number": "",
                        "category": "structural_plan",
                        "view_type": "floor_plan",
                        "description": "Draft working copy",
                    },
                ]
            },
            120,
            60,
            180,
            45.0,
            None,
        )

    with patch.dict(os.environ, {"DEEPINFRA_API": "test-key"}), patch(
        "app.services.structural_ai._http_deepinfra_json", side_effect=fake_http
    ):
        res = ai_refine_detected_sheets(None, sample_sheets, filename="sample.dwg")

    assert res["source"] == "ai"
    sent = captured["payload"]["sheets"]
    assert sent[0]["detection_source"] == "island"
    assert sent[0]["entity_count"] == 1685
    assert "center_x" in sent[0] and "center_y" in sent[0]
    assert res["sheets"][0]["keep"] is True
    assert res["sheets"][1]["keep"] is False
    assert res["sheets"][1]["reason"] == "Untitled working draft duplicate"
