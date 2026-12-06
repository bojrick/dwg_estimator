import math
import re
import zlib
from collections import Counter, defaultdict
from pathlib import Path
from typing import Dict, List, Any, Optional, Tuple
import ezdxf
from ezdxf import colors
from ezdxf import path as ezpath
from ezdxf.math import bulge_to_arc
from app.services.dwg_converter import load_ezdxf_doc


LAYER_ROLE_KEYWORDS: Dict[str, List[str]] = {
    "wall": ["WALL", "A-WALL", "BRICK", "MASONRY", "PARTITION", "ARCH-WALL", "MUR", "PERA WALL"],
    "column": ["COL", "S-COL", "COLUMN", "PILLAR", "RCC-COL"],
    "beam": ["BEAM", "S-BEAM", "PLINTH", "LINTEL", "RCC-BEAM"],
    "dimension": ["DIM", "A-ANNO-DIMS", "MEAS"],
    "text": ["TEXT", "ANNO", "LABEL", "ROOM", "NOTE", "SCHEDULE", "SECT", "TITEL", "TITLE", "LVL"],
}

VALID_DISCIPLINES = ("architectural", "electrical", "structural", "plumbing", "fire")

DISCIPLINE_PATTERNS: List[Tuple[str, re.Pattern]] = [
    ("electrical", re.compile(r"(?:^|[\s_\-\.])(elec\w*|power|lighting|conduit|wiring|panel|switch\w*|sldb|mddb)(?:$|[\s_\-\.])", re.I)),
    ("structural", re.compile(r"(?:^|[\s_\-\.])(struct\w*|column\w*|col|beam\w*|footing\w*|foundation\w*|rcc|slab|khunt|centerline|lintel|plinth)(?:$|[\s_\-\.])", re.I)),
    ("plumbing", re.compile(r"(?:^|[\s_\-\.])(plumb\w*|sanitary|drain\w*|sewer\w*|water|pipe\w*|phe|stp|ugt|oht)(?:$|[\s_\-\.])", re.I)),
    ("fire", re.compile(r"(?:^|[\s_\-\.])(fire\w*|sprinkler\w*|hydrant\w*|smoke|alarm\w*|hose|fhc)(?:$|[\s_\-\.])", re.I)),
]

_PROJECT_STOP_RE = re.compile(
    r"\b(block|working|plan|layout|ground|first|second|third|fourth|1st|2nd|3rd|4th|terrace|typical|floor|sheet|"
    r"elec\w*|struct\w*|plumb\w*|fire\w*|arch\w*|section\w*|elevation\w*|detail\w*|centerline|column\w*|footing\w*)\b",
    re.I,
)


def infer_discipline(*names: Optional[str]) -> str:
    combined = " ".join(Path(n).stem if "." in n else n for n in names if n)
    for disc, pattern in DISCIPLINE_PATTERNS:
        if pattern.search(combined):
            return disc
    return "architectural"


def infer_project_name(filename: Optional[str], existing_projects: Optional[List[str]] = None) -> str:
    if not filename:
        return "Default Project"
    stem = Path(filename).stem.replace("_", " ").replace("-", " ")
    m = _PROJECT_STOP_RE.search(stem)
    prefix = stem[: m.start()] if m else stem
    cleaned = " ".join(prefix.split()).strip()
    if not cleaned:
        return "Default Project"
    titled = " ".join(w if w.isupper() and len(w) > 1 else w.capitalize() for w in cleaned.split())
    if existing_projects:
        low = titled.lower()
        for proj in existing_projects:
            if proj and proj != "Default Project":
                pl = proj.lower()
                if pl == low or pl.startswith(low + " ") or low.startswith(pl + " "):
                    return proj
    return titled

INSUNITS_TO_SCALE_M: Dict[int, Tuple[str, float]] = {
    0: ("unitless", 1.0),
    1: ("in", 0.0254),
    2: ("ft", 0.3048),
    4: ("mm", 0.001),
    5: ("cm", 0.01),
    6: ("m", 1.0),
}

SCALE_M_TO_UNIT_NAME: List[Tuple[float, str]] = [
    (1.0, "m"),
    (0.01, "cm"),
    (0.001, "mm"),
    (0.3048, "ft"),
    (0.0254, "in"),
]

ACI_BRIGHT_PALETTE: Dict[int, str] = {
    1: "#ff5252",   # Red
    2: "#facc15",   # Yellow
    3: "#4ade80",   # Green
    4: "#22d3ee",   # Cyan
    5: "#60a5fa",   # Blue
    6: "#e879f9",   # Magenta
    7: "#f1f5f9",   # White / Default
    8: "#94a3b8",   # Dark Grey
    9: "#cbd5e1",   # Light Grey
    30: "#fb923c",  # Orange
    40: "#f59e0b",  # Amber/Gold
}


def aci_to_hex(aci: Optional[int]) -> str:
    """Converts an AutoCAD Color Index (ACI 1..255) into a high-contrast hex color for dark CAD canvas."""
    if aci is None:
        return "#f1f5f9"
    code = abs(int(aci))
    if code in (0, 7, 256):
        return "#f1f5f9"
    if code in ACI_BRIGHT_PALETTE:
        return ACI_BRIGHT_PALETTE[code]
    if 1 <= code <= 255:
        try:
            r, g, b = colors.aci2rgb(code)
            lum = 0.299 * r + 0.587 * g + 0.114 * b
            if lum < 65:
                boost = int(65 - lum) + 35
                r = min(255, r + boost)
                g = min(255, g + boost)
                b = min(255, b + boost)
            return f"#{r:02x}{g:02x}{b:02x}"
        except Exception:
            pass
    return "#f1f5f9"


def clean_cad_text(raw: str) -> str:
    """Translates AutoCAD %% control codes and strips MTEXT formatting codes."""
    if not raw:
        return ""
    s = raw
    s = re.sub(r"%%[cC]", "Ø", s)
    s = re.sub(r"%%[dD]", "°", s)
    s = re.sub(r"%%[pP]", "±", s)
    s = re.sub(r"%%[uUoO]", "", s)
    s = re.sub(r"\\[A-Za-z][^;]*;", "", s)
    s = s.replace("\\P", "\n").replace("{", "").replace("}", "")
    return s.strip()


def classify_layer_name(layer_name: str) -> str:
    upper = layer_name.upper()
    for role, keywords in LAYER_ROLE_KEYWORDS.items():
        for kw in keywords:
            if kw in upper:
                return role
    return "unclassified"


def _expand_lwpolyline_points(entity) -> Tuple[List[List[float]], bool]:
    """Extracts [x, y] vertices from an LWPOLYLINE, interpolating any bulged (arc) segments."""
    pts_xyb = list(entity.get_points("xyb"))
    is_closed = bool(entity.closed)
    if len(pts_xyb) < 2:
        return [], is_closed

    has_bulge = any(abs(p[2]) > 1e-3 for p in pts_xyb)
    if not has_bulge:
        pts = [[round(float(p[0]), 4), round(float(p[1]), 4)] for p in pts_xyb]
        if len(pts) >= 3 and math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) < 1e-3:
            is_closed = True
        return pts, is_closed

    out_pts: List[List[float]] = []
    n = len(pts_xyb)
    seg_count = n if is_closed else n - 1
    for i in range(seg_count):
        x1, y1, b = float(pts_xyb[i][0]), float(pts_xyb[i][1]), float(pts_xyb[i][2])
        x2, y2, _ = float(pts_xyb[(i + 1) % n][0]), float(pts_xyb[(i + 1) % n][1]), float(pts_xyb[(i + 1) % n][2])
        out_pts.append([round(x1, 4), round(y1, 4)])
        if abs(b) > 1e-3 and math.hypot(x2 - x1, y2 - y1) > 1e-5:
            try:
                center, _, _, radius = bulge_to_arc((x1, y1), (x2, y2), b)
                cx, cy = float(center[0]), float(center[1])
                r = float(radius)
                inc_angle = 4.0 * math.atan(b)
                a0 = math.atan2(y1 - cy, x1 - cx)
                steps = max(4, min(14, int(abs(inc_angle) / (math.pi / 12))))
                for s in range(1, steps):
                    ang = a0 + inc_angle * (s / steps)
                    out_pts.append([round(cx + r * math.cos(ang), 4), round(cy + r * math.sin(ang), 4)])
            except Exception:
                pass
    if not is_closed:
        out_pts.append([round(float(pts_xyb[-1][0]), 4), round(float(pts_xyb[-1][1]), 4)])
    return out_pts, is_closed


_DATUM_RE = re.compile(r"(?:^|[\s:(])([+-]\s*\d+\.\d{1,3})\s*(?:M|MT|MTR)?(?:\b|$)", re.I)
_DATUM_LABEL_RE = re.compile(r"\b(SLAB\s*LVL|PLINTH\s*LVL|BEAM\s*BOTTOM|TERRACE\s*LVL|PARAPET\s*LVL|ROAD\s*LVL)\b", re.I)
_DETAIL_TITLE_RE = re.compile(r"\b(SCHEDULE|DETAIL|KHUNT|LINEOUT|CENTERLINE|FOOTING|FOUNDATION|REINFORCEMENT)\b", re.I)
_SHEET_TOTAL_RE = re.compile(r"^\s*/\s*(\d{1,3})\s*$")
_SHEET_JOINED_RE = re.compile(r"^\s*(\d{1,3})\s*/\s*(\d{1,3})\s*$")
_SHEET_NUM_RE = re.compile(r"^\s*(\d{1,3})\s*$")
_PLAN_WORD_RE = re.compile(r"\bPLAN\b")


def _find_sheet_number(
    raw_texts: List[Dict[str, Any]], x1: float, y1: float, x2: float, y2: float
) -> Optional[str]:
    """Find N/M sheet number inside frame (joined or adjacent 'N' + '/M' texts near title block corners)."""
    inside = [t for t in raw_texts if x1 <= t["x"] <= x2 and y1 <= t["y"] <= y2]
    found: List[Tuple[Dict[str, Any], str]] = []
    for t in inside:
        txt = t.get("text") or ""
        hgt = float(t.get("height") or 0.25)
        m = _SHEET_JOINED_RE.match(txt)
        if m and 0 < int(m.group(1)) <= int(m.group(2)):
            found.append((t, f"{int(m.group(1))}/{int(m.group(2))}"))
            continue
        m = _SHEET_TOTAL_RE.match(txt)
        if not m:
            continue
        total = int(m.group(1))
        nums = [
            n
            for n in inside
            if _SHEET_NUM_RE.match(n.get("text") or "")
            and abs(n["y"] - t["y"]) < max(hgt * 2.5, 0.5)
            and 0 <= t["x"] - n["x"] < max(hgt * 8.0, 2.0)
            and 0 < int((n.get("text") or "").strip()) <= total
        ]
        if nums:
            n = min(nums, key=lambda n_item: t["x"] - n_item["x"])
            found.append((t, f"{int(n['text'].strip())}/{total}"))
    if not found:
        return None
    return min(
        found,
        key=lambda ft: (x2 - ft[0]["x"]) + min(abs(ft[0]["y"] - y1), abs(y2 - ft[0]["y"])),
    )[1]


def _classify_sheet_view_type(
    category: str,
    main_title: str,
    in_texts: List[Dict[str, Any]],
    in_polylines: List[Dict[str, Any]],
    scale_to_m: float,
    room_keywords_found: int,
) -> str:
    """Classify a CAD sheet into floor_plan, vertical_section, facade_elevation, or detail_schedule."""
    tu_main = (main_title or "").upper()
    if category == "floor_plan" or any(k in tu_main for k in ("FLOOR PLAN", "WORKING PLAN", "LAYOUT PLAN", "TERRACE", "STAIR CABIN", "ROOF PLAN", "BASEMENT")):
        return "floor_plan"
    if category == "section" or "SECTION" in tu_main:
        return "vertical_section"
    if category == "elevation" or "ELEVATION" in tu_main:
        return "facade_elevation"

    unique_datum_ys = set()
    for t in in_texts:
        txt = t.get("text", "")
        if _DATUM_RE.search(txt) or _DATUM_LABEL_RE.search(txt):
            unique_datum_ys.add(round(float(t["y"]) * scale_to_m, 1))

    slab_bands = 0
    for pl in in_polylines:
        pts = pl.get("points") or []
        if len(pts) < 4:
            continue
        if "SLAB" in str(pl.get("layer", "")).upper():
            slab_bands += 1
            continue
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        w_m = (max(xs) - min(xs)) * scale_to_m
        h_m = (max(ys) - min(ys)) * scale_to_m
        if w_m >= 4.0 and 0.0 < h_m <= 0.6 and (w_m / max(h_m, 1e-4)) >= 8.0:
            slab_bands += 1

    if len(unique_datum_ys) >= 3 and slab_bands >= 3 and room_keywords_found < 3:
        return "vertical_section"
    if len(unique_datum_ys) >= 4 and slab_bands < 3 and room_keywords_found < 3:
        return "facade_elevation"
    if (category == "structural_plan" or _DETAIL_TITLE_RE.search(tu_main)) and room_keywords_found < 3:
        return "detail_schedule"
    return "floor_plan"


_MAJOR_TITLE_RE = re.compile(
    r"\b(?:FLOOR\s*PLAN|TERRACE(?:\s*FLOOR)?(?:\s*PLAN)?|STAIR\s*CABIN(?:\s*TERRACE)?|"
    r"WORKING\s*PLAN|LAYOUT\s*PLAN|FRAMING\s*PLAN|CENTERLINE\s*PLAN|LINEOUT\s*PLAN|"
    r"FOUNDATION\s*PLAN|FOOTING\s*PLAN|ROOF\s*PLAN|BASEMENT\s*PLAN|"
    r"ELEVATION(?:\s*[-:]\s*[A-Z0-9]+)?|SECTION(?:\s*[-:]\s*[A-Z0-9-]+)?|"
    r"SCHEDULE|DETAIL)\b",
    re.I,
)
_TITLE_SKIP_RE = re.compile(
    r"\b(?:COMMENCEMENT|CONSIDER|DIMENSION|AMBIGUITY|ARCHITECT|SLAB\s*LVL|FINISHED\s*FLOOR|"
    r"GROUND\s*FLOOR\s*SLAB|FIRST\s*FLOOR\s*SLAB|BEAM\s*BOTTOM|LVL\s*:)\b",
    re.I,
)


def _build_sheet_entry(
    *,
    sheet_id: str,
    x1: float,
    y1: float,
    x2: float,
    y2: float,
    lyr: str,
    raw_texts: List[Dict[str, Any]],
    raw_polylines: List[Dict[str, Any]],
    scale_to_m: float,
    detection_source: str,
    entity_count: int,
    preferred_title: Optional[str] = None,
    fallback_idx: int = 1,
    require_title_or_min_texts: bool = True,
) -> Optional[Dict[str, Any]]:
    in_texts = [
        t for t in raw_texts
        if x1 <= t["x"] <= x2 and y1 <= t["y"] <= y2 and len((t.get("text") or "").strip()) >= 2
    ]
    if require_title_or_min_texts and len(in_texts) < 2 and not preferred_title:
        return None

    title_keywords = [
        "WORKING PLAN",
        "FLOOR PLAN",
        "CENTERLINE PLAN",
        "LINEOUT PLAN",
        "KHUNT PLAN",
        "LAYOUT PLAN",
        "FRAMING PLAN",
        "STRUCTURAL",
        "BEAM",
        "COLUMN",
        "FOOTING",
        "FOUNDATION",
        "PLINTH",
        "SLAB",
        "SCHEDULE",
        "REINFORCEMENT",
        "ELEVATION",
        "SECTION",
        "DETAIL",
        "TERRACE",
        "STAIR CABIN",
    ]

    main_title = preferred_title.strip() if preferred_title and preferred_title.strip() else None
    main_title_prio: Tuple[float, int] = (0.0, 99)
    block_label = None
    room_keywords_found = 0
    structural_keywords_found = 0
    title_block_candidates: List[str] = []

    w_frame = max(1.0, x2 - x1)
    h_frame = max(1.0, y2 - y1)

    # Prioritize tallest texts first so title_block_texts always retains prominent headings
    for t in sorted(in_texts, key=lambda item: -float(item.get("height") or 0.0)):
        txt_clean = " ".join(str(t.get("text") or "").split())
        tu = txt_clean.upper()
        t_lyr_u = str(t.get("layer") or "").upper()
        is_title_lyr = any(
            k in t_lyr_u for k in ["TITEL", "TITLE", "BORDER", "SHEET", "HEADER", "SHT", "NAME PLATE", "NAMEPLATE", "FORMET"]
        )
        in_title_corner = (t["x"] >= x1 + 0.55 * w_frame) or (t["y"] <= y1 + 0.25 * h_frame)
        if (is_title_lyr or in_title_corner or float(t.get("height") or 0.0) >= 0.35 / max(scale_to_m, 1e-5)) and 2 <= len(tu) <= 80:
            if txt_clean not in title_block_candidates and len(title_block_candidates) < 15:
                title_block_candidates.append(txt_clean)

        if _TITLE_SKIP_RE.search(tu):
            continue
        if "BLOCK" in tu and len(tu) <= 28 and (is_title_lyr or block_label is None):
            block_label = txt_clean
        elif not main_title and (any(k in tu for k in title_keywords) or _PLAN_WORD_RE.search(tu)) and len(tu) <= 64:
            prio = (-round(float(t.get("height") or 0), 3), 1 if is_title_lyr else (2 if in_title_corner else 3))
            if prio < main_title_prio:
                main_title = txt_clean
                main_title_prio = prio
        if any(rk in tu for rk in ["BED ROOM", "KITCHEN", "TOILET", "LIVING", "DRG.ROOM", "DINING", "CLASS ROOM", "CLASSROOM", "CORRIDOR", "VERANDAH", "PASSAGE"]):
            room_keywords_found += 1
        if any(sk in tu for sk in ["STIRRUP", "REBAR", "C/C", "T12", "T16", "T20", "FE500", "M25"]):
            structural_keywords_found += 1

    if preferred_title and preferred_title.strip() and preferred_title.strip() not in title_block_candidates:
        title_block_candidates.insert(0, preferred_title.strip())
        title_block_candidates = title_block_candidates[:15]

    if not main_title:
        if room_keywords_found >= 2:
            main_title = "ARCHITECTURAL FLOOR PLAN"
        elif structural_keywords_found >= 2:
            main_title = f"STRUCTURAL SHEET {fallback_idx}"
        elif block_label:
            main_title = f"DRAWING SHEET ({block_label})"
        elif len(in_texts) >= 5:
            main_title = title_block_candidates[0] if title_block_candidates else f"DRAWING SHEET {fallback_idx}"
        elif detection_source == "island" and entity_count >= 40:
            main_title = title_block_candidates[0] if title_block_candidates else f"UNTITLED VIEW {fallback_idx}"
        else:
            return None

    tu_main = main_title.upper()
    if any(k in tu_main for k in ["GROUND", "1ST", "2ND", "3RD", "4TH", "5TH", "TYPICAL", "TERRACE", "STAIR CABIN", "FLOOR PLAN", "WORKING PLAN", "LAYOUT PLAN", "BASEMENT", "ROOF"]):
        category = "floor_plan"
        sort_order = 1
    elif any(k in tu_main for k in ["CENTERLINE", "LINEOUT", "KHUNT", "COLUMN", "FOOTING", "FOUNDATION", "BEAM", "PLINTH", "SLAB", "FRAMING", "SCHEDULE", "STRUCTURAL"]):
        category = "structural_plan"
        sort_order = 2
    elif "SECTION" in tu_main or "DETAIL" in tu_main:
        category = "section"
        sort_order = 3
    elif "ELEVATION" in tu_main:
        category = "elevation"
        sort_order = 4
    else:
        category = "other"
        sort_order = 5

    in_polylines = [
        pl for pl in raw_polylines
        if pl.get("points") and all(x1 <= p[0] <= x2 and y1 <= p[1] <= y2 for p in pl["points"])
    ]
    view_type = _classify_sheet_view_type(
        category, main_title, in_texts, in_polylines, scale_to_m, room_keywords_found
    )

    display_name = f"{main_title} ({block_label})" if block_label and block_label not in main_title else main_title
    sheet_no = _find_sheet_number(raw_texts, x1, y1, x2, y2)
    if sheet_no:
        display_name = f"{display_name} · {sheet_no}"

    return {
        "id": sheet_id,
        "name": display_name,
        "title": main_title,
        "subtitle": block_label or "",
        "sheet_number": sheet_no or "",
        "category": category,
        "view_type": view_type,
        "sort_order": sort_order,
        "layer": lyr,
        "detection_source": detection_source,
        "entity_count": entity_count,
        "title_block_texts": title_block_candidates[:15],
        "bbox": {
            "min_x": round(x1, 3),
            "min_y": round(y1, 3),
            "max_x": round(x2, 3),
            "max_y": round(y2, 3),
            "width": round(x2 - x1, 3),
            "height": round(y2 - y1, 3),
        },
        "text_count": len(in_texts),
    }


def _split_island_by_titles(
    prims: List[Tuple[List[List[float]], float, float, float, float, float, float]],
    anchors: List[Dict[str, Any]],
    to_units: Any,
    depth: int = 0,
) -> List[Tuple[List[Tuple[List[List[float]], float, float, float, float, float, float]], List[Dict[str, Any]]]]:
    """Recursively splits a multi-title spatial island at lowest-density valleys between title anchors."""
    if len(anchors) <= 1 or not prims or depth >= 3:
        return [(prims, anchors)]

    xs = [float(a["x"]) for a in anchors]
    ys = [float(a["y"]) for a in anchors]
    span_x = max(xs) - min(xs)
    span_y = max(ys) - min(ys)
    if max(span_x, span_y) < to_units(6.0):
        return [(prims, anchors)]

    use_x = span_x >= span_y
    coord = (lambda a: float(a["x"])) if use_x else (lambda a: float(a["y"]))
    prim_coord = (lambda pr: pr[5]) if use_x else (lambda pr: pr[6])
    sorted_anchors = sorted(anchors, key=coord)

    # Find consecutive anchor pairs separated along this axis by >= 6m
    split_groups: List[Tuple[float, List[Dict[str, Any]]]] = []
    cur_group = [sorted_anchors[0]]
    for anc in sorted_anchors[1:]:
        if coord(anc) - coord(cur_group[-1]) >= to_units(6.0):
            split_groups.append((coord(cur_group[-1]), cur_group))
            cur_group = [anc]
        else:
            cur_group.append(anc)
    split_groups.append((coord(cur_group[0]), cur_group))

    if len(split_groups) <= 1:
        # Try the orthogonal axis if dominant axis had anchors aligned
        if depth == 0 and min(span_x, span_y) >= to_units(6.0):
            return _split_island_by_titles(prims, anchors, to_units, depth=1)
        return [(prims, anchors)]

    bin_size = max(to_units(0.5), 1e-4)
    margin = to_units(1.0)
    cut_positions: List[float] = []
    prim_vals = [prim_coord(pr) for pr in prims]

    for idx in range(len(split_groups) - 1):
        left_pos = max(coord(a) for a in split_groups[idx][1])
        right_pos = min(coord(a) for a in split_groups[idx + 1][1])
        lo = left_pos + margin
        hi = right_pos - margin
        if lo >= hi:
            cut_positions.append((left_pos + right_pos) / 2.0)
            continue

        n_bins = max(2, int((hi - lo) / bin_size))
        bins = [0] * n_bins
        for pv in prim_vals:
            if lo <= pv <= hi:
                b_idx = min(n_bins - 1, max(0, int((pv - lo) / (hi - lo) * n_bins)))
                bins[b_idx] += 1
        mid_bin = n_bins / 2.0
        best_bin = min(range(n_bins), key=lambda b: (bins[b], abs(b + 0.5 - mid_bin)))
        cut_positions.append(lo + (best_bin + 0.5) * (hi - lo) / n_bins)

    buckets: List[List[Tuple[List[List[float]], float, float, float, float, float, float]]] = [
        [] for _ in range(len(split_groups))
    ]
    for pr in prims:
        val = prim_coord(pr)
        b_idx = 0
        while b_idx < len(cut_positions) and val > cut_positions[b_idx]:
            b_idx += 1
        buckets[b_idx].append(pr)

    results: List[Tuple[List[Tuple[List[List[float]], float, float, float, float, float, float]], List[Dict[str, Any]]]] = []
    for b_prims, (_, b_anchors) in zip(buckets, split_groups):
        if not b_prims:
            continue
        results.extend(_split_island_by_titles(b_prims, b_anchors, to_units, depth=depth + 1))
    return results if results else [(prims, anchors)]


def _detect_drawing_sheets(
    raw_polylines: List[Dict[str, Any]],
    raw_texts: List[Dict[str, Any]],
    scale_to_m: float,
    raw_lines: Optional[List[Dict[str, Any]]] = None,
    doc: Optional[Any] = None,
) -> List[Dict[str, Any]]:
    """
    Hybrid multi-pass CAD sheet detector:
    Pass 1: Strict-confidence titleblock frames in Modelspace.
    Pass 2: Residual spatial-island clustering + title-anchored valley splitting for unframed views.
    Pass 3: PaperSpace VIEWPORT fallback when Modelspace yields 0 sheets.
    """
    s = max(scale_to_m, 1e-5)
    to_units = lambda m: m / s  # noqa: E731

    candidate_frames: List[Tuple[float, float, float, float, str, int, float, float]] = []
    min_sheet_span = to_units(12.0)
    max_sheet_span = to_units(260.0)

    for pl in raw_polylines:
        pts = pl.get("points", [])
        if len(pts) < 4:
            continue
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        minx, maxx = min(xs), max(xs)
        miny, maxy = min(ys), max(ys)
        w = maxx - minx
        h = maxy - miny
        if not (min_sheet_span <= w <= max_sheet_span and min_sheet_span <= h <= max_sheet_span):
            continue

        on_perim = sum(
            1
            for p in pts
            if min(abs(p[0] - minx), abs(p[0] - maxx)) < w * 0.08
            or min(abs(p[1] - miny), abs(p[1] - maxy)) < h * 0.08
        )
        if on_perim < len(pts) * 0.75:
            continue

        lyr_u = str(pl.get("layer") or "").upper()
        is_title_layer = any(k in lyr_u for k in ["TITEL", "TITLE", "BORDER", "FRAME", "SHEET", "SHT", "FORMET", "FORMAT"])
        priority = 1 if is_title_layer else 2
        candidate_frames.append((minx, miny, maxx, maxy, pl["layer"], priority, w, h))

    # Largest area first within each priority so outer sheet frames beat inner table/notes boxes
    candidate_frames.sort(key=lambda f: (f[5], -f[6] * f[7]))

    def _inside(a: Tuple[float, ...], b: Tuple[float, ...]) -> bool:
        tx = (b[2] - b[0]) * 0.015
        ty = (b[3] - b[1]) * 0.015
        return a[0] >= b[0] - tx and a[1] >= b[1] - ty and a[2] <= b[2] + tx and a[3] <= b[3] + ty

    deduped_frames: List[Tuple[float, float, float, float, str, int, float, float]] = []
    for f in candidate_frames:
        (x1, y1, x2, y2, lyr, prio, w, h) = f
        tol_x, tol_y = w * 0.12, h * 0.12
        if any(
            abs(fx1 - x1) < tol_x and abs(fy1 - y1) < tol_y and abs(fx2 - x2) < tol_x and abs(fy2 - y2) < tol_y
            for (fx1, fy1, fx2, fy2, _, _, _, _) in deduped_frames
        ):
            continue
        if any(_inside(f, d) for d in deduped_frames):
            continue
        if prio > 1:
            overlaps_existing = any(
                not (x2 < fx1 or x1 > fx2 or y2 < fy1 or y1 > fy2)
                for (fx1, fy1, fx2, fy2, _, _, _, _) in deduped_frames
            )
            if overlaps_existing:
                continue
        deduped_frames.append(f)

    # Pass 1: Strict frame confidence gate so building footprints (e.g. plinth/wall rectangles) are rejected
    building_layer_kws = ("WALL", "SILL", "PLINTH", "SLAB", "BEAM", "COL", "ELEVATION", "HATCH", "DIM")
    meta_kws = ("DRG", "DWG", "SCALE", "REV", "DATE", "CLIENT", "PROJECT", "SHEET", "TITLE")
    sheets: List[Dict[str, Any]] = []
    accepted_frames: List[Tuple[float, float, float, float]] = []

    for idx, (x1, y1, x2, y2, lyr, prio, w, h) in enumerate(deduped_frames):
        lyr_u = lyr.upper()
        is_title_layer = prio == 1
        is_building_layer = any(k in lyr_u for k in building_layer_kws)
        in_texts = [
            t for t in raw_texts
            if x1 <= t["x"] <= x2 and y1 <= t["y"] <= y2 and len((t.get("text") or "").strip()) >= 2
        ]
        sheet_no = _find_sheet_number(raw_texts, x1, y1, x2, y2)
        repeat_count = sum(
            1 for (_, _, _, _, _, _, cw, ch) in candidate_frames
            if abs(cw - w) <= w * 0.03 and abs(ch - h) <= h * 0.03
        )
        has_title_kw = any(
            _MAJOR_TITLE_RE.search(t.get("text") or "") or _PLAN_WORD_RE.search((t.get("text") or "").upper())
            for t in in_texts
        )
        meta_hits = sum(
            1 for k in meta_kws
            if any(k in (t.get("text") or "").upper() for t in in_texts)
        )
        large_frame_with_meta = (w >= to_units(25.0) and h >= to_units(18.0) and meta_hits >= 2)
        confident = (
            is_title_layer
            or bool(sheet_no)
            or (repeat_count >= 2 and not is_building_layer and (has_title_kw or len(in_texts) >= 15))
            or (large_frame_with_meta and not is_building_layer)
        )
        if not confident:
            continue

        ent_cnt = sum(
            1 for ln in (raw_lines or [])
            if x1 <= (ln["start"][0] + ln["end"][0]) * 0.5 <= x2
            and y1 <= (ln["start"][1] + ln["end"][1]) * 0.5 <= y2
        ) + sum(
            1 for pl in raw_polylines
            if pl.get("points") and x1 <= pl["points"][0][0] <= x2 and y1 <= pl["points"][0][1] <= y2
        )

        entry = _build_sheet_entry(
            sheet_id=f"sheet_{len(sheets) + 1}",
            x1=x1,
            y1=y1,
            x2=x2,
            y2=y2,
            lyr=lyr,
            raw_texts=raw_texts,
            raw_polylines=raw_polylines,
            scale_to_m=scale_to_m,
            detection_source="frame",
            entity_count=ent_cnt,
            fallback_idx=idx + 1,
            require_title_or_min_texts=True,
        )
        if entry:
            sheets.append(entry)
            accepted_frames.append((x1, y1, x2, y2))

    # Pass 2: Residual spatial-island clustering on Modelspace entities not covered by Pass 1 frames
    def _pt_in_accepted(px: float, py: float) -> bool:
        for fx1, fy1, fx2, fy2 in accepted_frames:
            tx = (fx2 - fx1) * 0.015
            ty = (fy2 - fy1) * 0.015
            if fx1 - tx <= px <= fx2 + tx and fy1 - ty <= py <= fy2 + ty:
                return True
        return False

    max_border_span = to_units(100.0)
    uncovered_prims: List[Tuple[List[List[float]], float, float, float, float, float, float]] = []
    for ln in (raw_lines or []):
        sx, sy = ln["start"][0], ln["start"][1]
        ex, ey = ln["end"][0], ln["end"][1]
        if abs(ex - sx) > max_border_span or abs(ey - sy) > max_border_span:
            continue
        mx, my = (sx + ex) * 0.5, (sy + ey) * 0.5
        if _pt_in_accepted(mx, my):
            continue
        uncovered_prims.append(([[sx, sy], [ex, ey]], min(sx, ex), min(sy, ey), max(sx, ex), max(sy, ey), mx, my))

    for pl in raw_polylines:
        pts = pl.get("points") or []
        if len(pts) < 2:
            continue
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        minx, maxx = min(xs), max(xs)
        miny, maxy = min(ys), max(ys)
        if (maxx - minx) > max_border_span or (maxy - miny) > max_border_span:
            continue
        mx, my = (minx + maxx) * 0.5, (miny + maxy) * 0.5
        if _pt_in_accepted(mx, my):
            continue
        uncovered_prims.append((pts, minx, miny, maxx, maxy, mx, my))

    if len(uncovered_prims) >= 25:
        cell = max(to_units(2.5), 1e-4)
        cell_to_prims: Dict[Tuple[int, int], List[int]] = defaultdict(list)
        prim_to_cells: List[List[Tuple[int, int]]] = []
        for p_idx, (pts, _, _, _, _, _, _) in enumerate(uncovered_prims):
            cset = set()
            for pt in pts:
                cset.add((int(math.floor(pt[0] / cell)), int(math.floor(pt[1] / cell))))
            clist = list(cset)
            prim_to_cells.append(clist)
            for c in clist:
                cell_to_prims[c].append(p_idx)

        visited_cells = set()
        raw_islands: List[List[Tuple[List[List[float]], float, float, float, float, float, float]]] = []
        for start_cell in list(cell_to_prims.keys()):
            if start_cell in visited_cells:
                continue
            q = [start_cell]
            visited_cells.add(start_cell)
            comp_prim_ids = set()
            while q:
                cx, cy = q.pop()
                for p_idx in cell_to_prims.get((cx, cy), ()):
                    if p_idx not in comp_prim_ids:
                        comp_prim_ids.add(p_idx)
                        for pc in prim_to_cells[p_idx]:
                            if pc not in visited_cells:
                                visited_cells.add(pc)
                                q.append(pc)
                for dx in (-1, 0, 1):
                    for dy in (-1, 0, 1):
                        nb = (cx + dx, cy + dy)
                        if nb in cell_to_prims and nb not in visited_cells:
                            visited_cells.add(nb)
                            q.append(nb)

            comp_prims = [uncovered_prims[i] for i in comp_prim_ids]
            total_pts = sum(len(pr[0]) for pr in comp_prims)
            if total_pts < 25:
                continue
            ix1 = min(pr[1] for pr in comp_prims)
            iy1 = min(pr[2] for pr in comp_prims)
            ix2 = max(pr[3] for pr in comp_prims)
            iy2 = max(pr[4] for pr in comp_prims)
            iw, ih = ix2 - ix1, iy2 - iy1
            if (iw < to_units(4.0) and ih < to_units(4.0)) or iw < to_units(1.8) or ih < to_units(1.8):
                continue
            raw_islands.append(comp_prims)

        # Collect major title anchors outside accepted Pass 1 frames
        title_anchors: List[Dict[str, Any]] = []
        min_title_h = to_units(0.38)
        for t in raw_texts:
            if _pt_in_accepted(t["x"], t["y"]):
                continue
            txt_clean = " ".join(str(t.get("text") or "").split())
            if not txt_clean or len(txt_clean) > 64 or _TITLE_SKIP_RE.search(txt_clean):
                continue
            if not _MAJOR_TITLE_RE.search(txt_clean):
                continue
            t_lyr_u = str(t.get("layer") or "").upper()
            is_title_lyr = any(k in t_lyr_u for k in ("TITEL", "TITLE", "NAME PLATE", "NAMEPLATE", "DEFPOINTS", "HEADER", "FORMET"))
            hgt = float(t.get("height") or 0.0)
            if hgt >= min_title_h or is_title_lyr:
                title_anchors.append({**t, "clean_text": txt_clean})

        # Assign each title anchor to its best-matching raw island
        island_bboxes = [
            (
                min(pr[1] for pr in isl),
                min(pr[2] for pr in isl),
                max(pr[3] for pr in isl),
                max(pr[4] for pr in isl),
            )
            for isl in raw_islands
        ]
        island_anchors: List[List[Dict[str, Any]]] = [[] for _ in raw_islands]
        tol_x_left = to_units(5.0)
        tol_x_right = to_units(8.0)
        tol_below = to_units(8.0)
        tol_above = to_units(2.0)

        for anc in title_anchors:
            ax, ay = float(anc["x"]), float(anc["y"])
            best_idx = None
            best_score = float("inf")
            for i_idx, (ix1, iy1, ix2, iy2) in enumerate(island_bboxes):
                if ix1 - tol_x_left <= ax <= ix2 + tol_x_right and iy1 - tol_below <= ay <= iy2 + tol_above:
                    in_y = iy1 <= ay <= iy2
                    dist_y = 0.0 if in_y else min(abs(ay - iy1), abs(ay - iy2))
                    cx_dist = max(0.0, ix1 - ax, ax - ix2)
                    score = dist_y + cx_dist * 2.0 + (0.0 if in_y else to_units(0.5))
                    if score < best_score:
                        best_score = score
                        best_idx = i_idx
            if best_idx is not None:
                island_anchors[best_idx].append(anc)

        # Valley-split islands that hold multiple distinct major title anchors
        pad = to_units(1.5)
        for isl_prims, isl_ancs in zip(raw_islands, island_anchors):
            # Deduplicate anchors closer than 3m (keep tallest)
            dedup_ancs: List[Dict[str, Any]] = []
            for anc in sorted(isl_ancs, key=lambda a: -float(a.get("height") or 0.0)):
                if all(math.hypot(anc["x"] - d["x"], anc["y"] - d["y"]) >= to_units(3.0) for d in dedup_ancs):
                    dedup_ancs.append(anc)

            sub_islands = _split_island_by_titles(isl_prims, dedup_ancs, to_units)
            for sub_prims, sub_ancs in sub_islands:
                if sum(len(pr[0]) for pr in sub_prims) < 20:
                    continue
                sx1 = min(pr[1] for pr in sub_prims)
                sy1 = min(pr[2] for pr in sub_prims)
                sx2 = max(pr[3] for pr in sub_prims)
                sy2 = max(pr[4] for pr in sub_prims)
                for anc in sub_ancs:
                    sx1 = min(sx1, float(anc["x"]))
                    sy1 = min(sy1, float(anc["y"]))
                    sx2 = max(sx2, float(anc["x"]))
                    sy2 = max(sy2, float(anc["y"]))
                sx1 -= pad
                sy1 -= pad
                sx2 += pad
                sy2 += pad

                pref_title = None
                if sub_ancs:
                    best_anc = max(sub_ancs, key=lambda a: float(a.get("height") or 0.0))
                    pref_title = best_anc["clean_text"]

                entry = _build_sheet_entry(
                    sheet_id=f"sheet_{len(sheets) + 1}",
                    x1=sx1,
                    y1=sy1,
                    x2=sx2,
                    y2=sy2,
                    lyr="MODELSPACE",
                    raw_texts=raw_texts,
                    raw_polylines=raw_polylines,
                    scale_to_m=scale_to_m,
                    detection_source="island",
                    entity_count=len(sub_prims),
                    preferred_title=pref_title,
                    fallback_idx=len(sheets) + 1,
                    require_title_or_min_texts=False,
                )
                if entry:
                    sheets.append(entry)

    # Pass 3: PaperSpace VIEWPORT fallback if Modelspace yielded 0 sheets
    if not sheets and doc is not None:
        for layout in getattr(doc, "layouts", []):
            if getattr(layout, "name", "Model") == "Model":
                continue
            for ent in layout:
                if ent.dxftype() != "VIEWPORT":
                    continue
                vp_id = int(getattr(ent.dxf, "id", 0) or 0)
                if vp_id <= 1:
                    continue
                vh = float(getattr(ent.dxf, "view_height", 0.0) or 0.0)
                pw = float(getattr(ent.dxf, "width", 0.0) or 0.0)
                ph = float(getattr(ent.dxf, "height", 0.0) or 0.0)
                vcenter = getattr(ent.dxf, "view_center_point", None)
                if vh <= 0 or pw <= 0 or ph <= 0 or vcenter is None:
                    continue
                vw = vh * (pw / ph)
                cx, cy = float(vcenter[0]), float(vcenter[1])
                vx1, vy1, vx2, vy2 = cx - vw * 0.5, cy - vh * 0.5, cx + vw * 0.5, cy + vh * 0.5
                entry = _build_sheet_entry(
                    sheet_id=f"sheet_{len(sheets) + 1}",
                    x1=vx1,
                    y1=vy1,
                    x2=vx2,
                    y2=vy2,
                    lyr=layout.name,
                    raw_texts=raw_texts,
                    raw_polylines=raw_polylines,
                    scale_to_m=scale_to_m,
                    detection_source="layout",
                    entity_count=0,
                    preferred_title=layout.name,
                    fallback_idx=len(sheets) + 1,
                    require_title_or_min_texts=False,
                )
                if entry:
                    sheets.append(entry)

    sheets.sort(key=lambda sh: (sh["sort_order"], -sh["bbox"]["min_y"], sh["bbox"]["min_x"]))
    for i, sh in enumerate(sheets):
        sh["index"] = i + 1
        sh["id"] = f"sheet_{i + 1}"
    return sheets


def extract_dxf_raw_entities(
    dxf_path: Path,
    override_scale_to_m: Optional[float] = None,
    doc: Any = None,
) -> Dict[str, Any]:
    """
    Reads a DXF file via ezdxf and extracts all geometric primitives, layers, blocks, dimensions,
    hatches, texts, and detected sheet frames.
    """
    if doc is None:
        doc = load_ezdxf_doc(dxf_path)
    msp = doc.modelspace()

    insunits = int(doc.header.get("$INSUNITS", 0) or 0)
    dxf_version = doc.header.get("$ACADVER", "AC1024")
    header_unit_name, header_scale_to_m = INSUNITS_TO_SCALE_M.get(insunits, ("unitless", 1.0))

    layer_stats: Dict[str, Dict[str, Any]] = {}
    for layer in doc.layers:
        lname = layer.dxf.name
        raw_aci = getattr(layer.dxf, "color", 7)
        is_off = raw_aci < 0 or layer.is_off() or layer.is_frozen()
        color_hex = aci_to_hex(raw_aci)
        layer_stats[lname] = {
            "name": lname,
            "role": classify_layer_name(lname),
            "color": abs(int(raw_aci or 7)),
            "color_hex": color_hex,
            "is_off_in_cad": bool(is_off),
            "entity_count": 0,
            "entity_types": {},
        }

    def ensure_layer(lname: str) -> Dict[str, Any]:
        if lname not in layer_stats:
            layer_stats[lname] = {
                "name": lname,
                "role": classify_layer_name(lname),
                "color": 7,
                "color_hex": "#f1f5f9",
                "is_off_in_cad": False,
                "entity_count": 0,
                "entity_types": {},
            }
        return layer_stats[lname]

    def record_layer(lname: str, etype: str):
        info = ensure_layer(lname)
        info["entity_count"] += 1
        info["entity_types"][etype] = info["entity_types"].get(etype, 0) + 1

    def resolve_color_hex(entity, lname: str, inherited_hex: Optional[str] = None) -> str:
        ent_col = getattr(entity.dxf, "color", 256)
        if ent_col not in (None, 0, 256):
            return aci_to_hex(ent_col)
        if ent_col == 0 and inherited_hex:
            return inherited_hex
        return ensure_layer(lname)["color_hex"]

    raw_lines: List[Dict[str, Any]] = []
    raw_polylines: List[Dict[str, Any]] = []
    raw_arcs_circles: List[Dict[str, Any]] = []
    raw_inserts: List[Dict[str, Any]] = []
    raw_texts: List[Dict[str, Any]] = []
    raw_hatches: List[Dict[str, Any]] = []
    raw_tables: List[Dict[str, Any]] = []

    all_x: List[float] = []
    all_y: List[float] = []
    top_level_counts: Counter = Counter()
    expanded_counts: Counter = Counter()

    # Compiled block template cache: (block_name, remaining_depth) -> template dict or None (fallback)
    _block_tpl_cache: Dict[Tuple[str, int], Optional[Dict[str, Any]]] = {}

    def _finite_xy(px: float, py: float) -> bool:
        return math.isfinite(px) and math.isfinite(py)

    def _entity_color_spec(ent) -> Tuple[int, Optional[str]]:
        ent_col = getattr(ent.dxf, "color", 256)
        if ent_col is None or ent_col == 256:
            return 256, None
        if ent_col == 0:
            return 0, None
        return 1, aci_to_hex(ent_col)

    def _can_fast_insert(ins_ent) -> Optional[Tuple[float, float, float, float, float, float]]:
        try:
            rcount = int(getattr(ins_ent.dxf, "row_count", 1) or 1)
            ccount = int(getattr(ins_ent.dxf, "column_count", 1) or 1)
            if rcount > 1 or ccount > 1:
                return None
            ext = getattr(ins_ent.dxf, "extrusion", None)
            if ext is not None and (
                abs(float(ext.x)) > 1e-5
                or abs(float(ext.y)) > 1e-5
                or abs(float(ext.z) - 1.0) > 1e-5
            ):
                return None
            sx = float(getattr(ins_ent.dxf, "xscale", 1.0) or 1.0)
            sy = float(getattr(ins_ent.dxf, "yscale", 1.0) or 1.0)
            rot = float(getattr(ins_ent.dxf, "rotation", 0.0) or 0.0)
            ins_pt = ins_ent.dxf.insert
            ix, iy = float(ins_pt.x), float(ins_pt.y)
            if not all(math.isfinite(v) for v in (sx, sy, rot, ix, iy)):
                return None
            if abs(sx) <= 1e-8 or abs(sy) <= 1e-8:
                return None
            return ix, iy, sx, sy, rot, 0.0
        except Exception:
            return None

    def _compile_block_template(bname: str, remaining_depth: int) -> Optional[Dict[str, Any]]:
        cache_key = (bname, remaining_depth)
        if cache_key in _block_tpl_cache:
            return _block_tpl_cache[cache_key]
        if bname not in doc.blocks:
            _block_tpl_cache[cache_key] = None
            return None

        bdef = doc.blocks.get(bname)
        bx, by = 0.0, 0.0
        try:
            bp = getattr(bdef.block.dxf, "base_point", None)
            if bp is not None and math.isfinite(float(bp.x)) and math.isfinite(float(bp.y)):
                bx, by = float(bp.x), float(bp.y)
        except Exception:
            bx, by = 0.0, 0.0

        tpl_lines: List[Tuple[str, int, Optional[str], str, float, float, float, float]] = []
        tpl_polys: List[Tuple[str, int, Optional[str], str, Optional[str], List[Tuple[float, float]], bool]] = []
        tpl_arcs: List[Tuple[str, int, Optional[str], str, str, float, float, float, float, float]] = []
        tpl_texts: List[Tuple[str, int, Optional[str], str, str, float, float, float, float]] = []
        tpl_hatches: List[Tuple[str, int, Optional[str], List[Tuple[float, float]], bool]] = []
        prim_counts: Counter = Counter()
        has_arcs = False

        def _compile_leaf(sub_ent, ov_layer: Optional[str] = None, ov_cmode: Optional[int] = None, ov_chex: Optional[str] = None, src_tag: str = "block", blk_tag: str = bname) -> bool:
            nonlocal has_arcs
            st = sub_ent.dxftype()
            if st in ("ATTDEF", "POINT", "WIPEOUT", "XLINE", "RAY", "IMAGE", "OLE2FRAME"):
                prim_counts[st] += 1
                return True
            if st in ("ACAD_TABLE", "TABLE", "3DSOLID", "REGION", "MESH", "BODY"):
                return False

            s_lname = getattr(sub_ent.dxf, "layer", "0") or "0"
            if ov_layer is not None and s_lname == "0":
                s_lname = ov_layer
            cmode, chex = _entity_color_spec(sub_ent)
            if ov_cmode is not None and cmode == 0:
                cmode, chex = ov_cmode, ov_chex

            prim_counts[st] += 1
            try:
                if st == "LINE":
                    s_pt = sub_ent.dxf.start
                    e_pt = sub_ent.dxf.end
                    x1, y1 = float(s_pt.x) - bx, float(s_pt.y) - by
                    x2, y2 = float(e_pt.x) - bx, float(e_pt.y) - by
                    if _finite_xy(x1, y1) and _finite_xy(x2, y2) and math.hypot(x2 - x1, y2 - y1) > 1e-6:
                        tpl_lines.append((s_lname, cmode, chex, blk_tag, x1, y1, x2, y2))
                elif st in ("LWPOLYLINE", "POLYLINE"):
                    if st == "LWPOLYLINE":
                        pts, is_closed = _expand_lwpolyline_points(sub_ent)
                    else:
                        pts = [[float(v.dxf.location.x), float(v.dxf.location.y)] for v in sub_ent.vertices]
                        is_closed = bool(sub_ent.is_closed)
                        if len(pts) >= 3 and _finite_xy(pts[0][0], pts[0][1]) and _finite_xy(pts[-1][0], pts[-1][1]) and math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) < 1e-3:
                            is_closed = True
                    sh_pts = [(p[0] - bx, p[1] - by) for p in pts if _finite_xy(p[0], p[1])]
                    if len(sh_pts) >= 2:
                        tpl_polys.append((s_lname, cmode, chex, blk_tag, src_tag, sh_pts, is_closed))
                elif st in ("SPLINE", "ELLIPSE"):
                    sh_pts = [
                        (float(v.x) - bx, float(v.y) - by)
                        for v in sub_ent.flattening(0.05, segments=6)
                        if _finite_xy(float(v.x), float(v.y))
                    ]
                    if len(sh_pts) >= 2:
                        tpl_polys.append((s_lname, cmode, chex, blk_tag, src_tag, sh_pts, bool(getattr(sub_ent, "closed", False))))
                elif st in ("CIRCLE", "ARC"):
                    c_pt = sub_ent.dxf.center
                    r = float(sub_ent.dxf.radius)
                    cx, cy = float(c_pt.x) - bx, float(c_pt.y) - by
                    if _finite_xy(cx, cy) and math.isfinite(r) and r > 1e-5:
                        sa, ea = 0.0, 360.0
                        if st == "ARC":
                            sa = float(sub_ent.dxf.start_angle)
                            ea = float(sub_ent.dxf.end_angle)
                            if not (math.isfinite(sa) and math.isfinite(ea)):
                                sa, ea = 0.0, 360.0
                        has_arcs = True
                        tpl_arcs.append((s_lname, cmode, chex, blk_tag, st, cx, cy, r, sa, ea))
                elif st in ("TEXT", "MTEXT", "ATTRIB"):
                    if st in ("TEXT", "ATTRIB"):
                        txt = clean_cad_text(getattr(sub_ent.dxf, "text", ""))
                        loc = sub_ent.dxf.insert
                        ht = float(getattr(sub_ent.dxf, "height", 0.2) or 0.2)
                        rot_v = float(getattr(sub_ent.dxf, "rotation", 0.0) or 0.0)
                    else:
                        txt = clean_cad_text(sub_ent.plain_text())
                        loc = sub_ent.dxf.insert
                        ht = float(getattr(sub_ent.dxf, "char_height", 0.2) or 0.2)
                        rot_v = float(getattr(sub_ent.dxf, "rotation", 0.0) or 0.0)
                    if not math.isfinite(ht):
                        ht = 0.2
                    if not math.isfinite(rot_v):
                        rot_v = 0.0
                    if txt:
                        tx, ty = float(loc.x) - bx, float(loc.y) - by
                        if _finite_xy(tx, ty):
                            tpl_texts.append((s_lname, cmode, chex, blk_tag, txt, tx, ty, ht, rot_v))
                elif st in ("SOLID", "TRACE"):
                    s_pts: List[Tuple[float, float]] = []
                    for vname in ("vtx0", "vtx1", "vtx2", "vtx3"):
                        if hasattr(sub_ent.dxf, vname):
                            v = getattr(sub_ent.dxf, vname)
                            vx, vy = float(v.x) - bx, float(v.y) - by
                            if _finite_xy(vx, vy):
                                pt = (vx, vy)
                                if not s_pts or pt != s_pts[-1]:
                                    s_pts.append(pt)
                    if len(s_pts) >= 3:
                        tpl_hatches.append((s_lname, cmode, chex, s_pts, True))
                elif st == "HATCH":
                    for p_idx, hpath in enumerate(sub_ent.paths):
                        if p_idx > 40:
                            break
                        h_pts: List[Tuple[float, float]] = []
                        if hasattr(hpath, "vertices"):
                            for v in hpath.vertices:
                                vx, vy = float(v[0]) - bx, float(v[1]) - by
                                if _finite_xy(vx, vy):
                                    h_pts.append((vx, vy))
                        else:
                            try:
                                ep = ezpath.from_hatch_boundary_path(hpath)
                                h_pts = [
                                    (float(v.x) - bx, float(v.y) - by)
                                    for v in ep.flattening(0.08, segments=6)
                                    if _finite_xy(float(v.x), float(v.y))
                                ]
                            except Exception:
                                h_pts = []
                        if 3 <= len(h_pts) <= 300:
                            tpl_hatches.append((s_lname, cmode, chex, h_pts, False))
            except Exception:
                pass
            return True

        for sub_ent in bdef:
            st = sub_ent.dxftype()
            if st == "INSERT":
                prim_counts["INSERT"] += 1
                if remaining_depth <= 0:
                    continue
                child_name = getattr(sub_ent.dxf, "name", "BLOCK")
                if child_name not in doc.blocks:
                    continue
                fast_params = _can_fast_insert(sub_ent)
                if fast_params is None:
                    _block_tpl_cache[cache_key] = None
                    return None
                c_tpl = _compile_block_template(child_name, remaining_depth - 1)
                if c_tpl is None:
                    _block_tpl_cache[cache_key] = None
                    return None
                c_ix, c_iy, c_sx, c_sy, c_rot, _ = fast_params
                if c_tpl["has_arcs"] and (c_sx < 0 or c_sy < 0 or abs(c_sx - c_sy) > 1e-4):
                    _block_tpl_cache[cache_key] = None
                    return None

                sub_lname = getattr(sub_ent.dxf, "layer", "0") or "0"
                sub_cmode, sub_chex = _entity_color_spec(sub_ent)
                if sub_cmode == 256 and sub_lname != "0":
                    resolved_sub_hex = ensure_layer(sub_lname)["color_hex"]
                    eff_byblock_mode, eff_byblock_hex = 1, resolved_sub_hex
                elif sub_cmode == 256 and sub_lname == "0":
                    eff_byblock_mode, eff_byblock_hex = 2, None  # outer INSERT's layer color
                else:
                    eff_byblock_mode, eff_byblock_hex = sub_cmode, sub_chex

                c_rad = math.radians(c_rot)
                c_ca, c_sa = math.cos(c_rad), math.sin(c_rad)
                cm00, cm01 = c_sx * c_ca, -c_sy * c_sa
                cm10, cm11 = c_sx * c_sa, c_sy * c_ca
                tx_off, ty_off = c_ix - bx, c_iy - by
                abs_csx, abs_csy = abs(c_sx), abs(c_sy)
                prim_counts.update(c_tpl["prim_counts"])
                if c_tpl["has_arcs"]:
                    has_arcs = True

                def _merge_style(c_layer: str, c_cmode: int, c_chex: Optional[str]) -> Tuple[str, int, Optional[str]]:
                    m_layer = sub_lname if c_layer == "0" else c_layer
                    if c_cmode == 1:
                        return m_layer, 1, c_chex
                    if c_cmode == 0:
                        return m_layer, eff_byblock_mode, eff_byblock_hex
                    if c_cmode == 2:
                        if sub_lname != "0":
                            return m_layer, 1, ensure_layer(sub_lname)["color_hex"]
                        return m_layer, 2, None
                    # c_cmode == 256 (BYLAYER on child)
                    if c_layer != "0":
                        return m_layer, 1, ensure_layer(c_layer)["color_hex"]
                    return m_layer, 256, None

                for cl_layer, cl_cm, cl_ch, cl_blk, x1, y1, x2, y2 in c_tpl["lines"]:
                    ml, mcm, mch = _merge_style(cl_layer, cl_cm, cl_ch)
                    tpl_lines.append((
                        ml, mcm, mch, cl_blk,
                        tx_off + cm00 * x1 + cm01 * y1,
                        ty_off + cm10 * x1 + cm11 * y1,
                        tx_off + cm00 * x2 + cm01 * y2,
                        ty_off + cm10 * x2 + cm11 * y2,
                    ))
                for cp_layer, cp_cm, cp_ch, cp_blk, cp_src, c_pts, c_closed in c_tpl["polylines"]:
                    ml, mcm, mch = _merge_style(cp_layer, cp_cm, cp_ch)
                    tpl_polys.append((
                        ml, mcm, mch, cp_blk, cp_src,
                        [(tx_off + cm00 * px + cm01 * py, ty_off + cm10 * px + cm11 * py) for px, py in c_pts],
                        c_closed,
                    ))
                for ca_layer, ca_cm, ca_ch, ca_blk, ca_type, cx, cy, r, sa_v, ea_v in c_tpl["arcs_circles"]:
                    ml, mcm, mch = _merge_style(ca_layer, ca_cm, ca_ch)
                    tpl_arcs.append((
                        ml, mcm, mch, ca_blk, ca_type,
                        tx_off + cm00 * cx + cm01 * cy,
                        ty_off + cm10 * cx + cm11 * cy,
                        r * abs_csx,
                        (sa_v + c_rot) % 360.0 if ca_type == "ARC" else 0.0,
                        (ea_v + c_rot) % 360.0 if ca_type == "ARC" else 360.0,
                    ))
                for ct_layer, ct_cm, ct_ch, ct_blk, txt, tx, ty, ht, rot_v in c_tpl["texts"]:
                    ml, mcm, mch = _merge_style(ct_layer, ct_cm, ct_ch)
                    tpl_texts.append((
                        ml, mcm, mch, ct_blk, txt,
                        tx_off + cm00 * tx + cm01 * ty,
                        ty_off + cm10 * tx + cm11 * ty,
                        ht * abs_csy,
                        (rot_v + c_rot) % 360.0 if c_rot else rot_v,
                    ))
                for ch_layer, ch_cm, ch_ch, ch_pts, ch_has_src in c_tpl["hatches"]:
                    ml, mcm, mch = _merge_style(ch_layer, ch_cm, ch_ch)
                    tpl_hatches.append((
                        ml, mcm, mch,
                        [(tx_off + cm00 * px + cm01 * py, ty_off + cm10 * px + cm11 * py) for px, py in ch_pts],
                        ch_has_src,
                    ))
                for attr in getattr(sub_ent, "attribs", []):
                    if not _compile_leaf(attr, ov_layer=sub_lname, ov_cmode=eff_byblock_mode, ov_chex=eff_byblock_hex, blk_tag=child_name):
                        _block_tpl_cache[cache_key] = None
                        return None
            elif st in ("DIMENSION", "LEADER"):
                prim_counts[st] += 1
                if remaining_depth < 1:
                    continue
                d_lname = getattr(sub_ent.dxf, "layer", "0") or "0"
                d_cmode, d_chex = _entity_color_spec(sub_ent)
                d_src = "dimension" if st == "DIMENSION" else "leader"
                try:
                    for ve in sub_ent.virtual_entities():
                        if not _compile_leaf(ve, ov_layer=d_lname, ov_cmode=d_cmode, ov_chex=d_chex, src_tag=d_src, blk_tag=""):
                            _block_tpl_cache[cache_key] = None
                            return None
                except Exception:
                    pass
            else:
                if not _compile_leaf(sub_ent):
                    _block_tpl_cache[cache_key] = None
                    return None

        tpl = {
            "lines": tpl_lines,
            "polylines": tpl_polys,
            "arcs_circles": tpl_arcs,
            "texts": tpl_texts,
            "hatches": tpl_hatches,
            "has_arcs": has_arcs,
            "prim_counts": prim_counts,
        }
        _block_tpl_cache[cache_key] = tpl
        return tpl

    def process_primitive(
        entity,
        parent_layer: Optional[str] = None,
        parent_color_hex: Optional[str] = None,
        source_kind: str = "modelspace",
        block_name: Optional[str] = None,
        depth: int = 0,
        bbox_collector: Optional[List[List[float]]] = None,
    ):
        etype = entity.dxftype()
        raw_lname = getattr(entity.dxf, "layer", "0") or "0"
        lname = parent_layer if (raw_lname == "0" and parent_layer) else raw_lname
        linfo = ensure_layer(lname)
        role = linfo["role"]
        color_hex = resolve_color_hex(entity, lname, parent_color_hex)

        if depth == 0:
            top_level_counts[etype] += 1
            record_layer(lname, etype)
        else:
            expanded_counts[etype] += 1

        def _finite(*vals: float) -> bool:
            return all(math.isfinite(v) for v in vals)

        def collect_pt(px: float, py: float):
            if math.isfinite(px) and math.isfinite(py):
                all_x.append(px)
                all_y.append(py)
                if bbox_collector is not None:
                    bbox_collector[0].append(px)
                    bbox_collector[1].append(py)

        try:
            if etype == "LINE":
                s = entity.dxf.start
                e = entity.dxf.end
                x1, y1 = round(float(s.x), 4), round(float(s.y), 4)
                x2, y2 = round(float(e.x), 4), round(float(e.y), 4)
                if _finite(x1, y1, x2, y2) and math.hypot(x2 - x1, y2 - y1) > 1e-6:
                    item: Dict[str, Any] = {
                        "layer": lname,
                        "role": role,
                        "color": color_hex,
                        "start": [x1, y1],
                        "end": [x2, y2],
                    }
                    if source_kind != "modelspace":
                        item["source"] = source_kind
                    if block_name:
                        item["block"] = block_name
                    raw_lines.append(item)
                    collect_pt(x1, y1)
                    collect_pt(x2, y2)

            elif etype in ("LWPOLYLINE", "POLYLINE"):
                if etype == "LWPOLYLINE":
                    pts, is_closed = _expand_lwpolyline_points(entity)
                else:
                    pts = []
                    for v in entity.vertices:
                        loc = v.dxf.location
                        pts.append([round(float(loc.x), 4), round(float(loc.y), 4)])
                    is_closed = bool(entity.is_closed)
                    if len(pts) >= 3 and _finite(pts[0][0], pts[0][1], pts[-1][0], pts[-1][1]) and math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) < 1e-3:
                        is_closed = True

                pts = [p for p in pts if _finite(p[0], p[1])]
                if len(pts) >= 2:
                    item = {
                        "layer": lname,
                        "role": role,
                        "color": color_hex,
                        "points": pts,
                        "closed": is_closed,
                    }
                    if source_kind != "modelspace":
                        item["source"] = source_kind
                    if block_name:
                        item["block"] = block_name
                    raw_polylines.append(item)
                    for p in pts:
                        collect_pt(p[0], p[1])

            elif etype in ("SPLINE", "ELLIPSE"):
                pts = [
                    [round(float(v.x), 4), round(float(v.y), 4)]
                    for v in entity.flattening(0.05, segments=6)
                    if _finite(float(v.x), float(v.y))
                ]
                if len(pts) >= 2:
                    item = {
                        "layer": lname,
                        "role": role,
                        "color": color_hex,
                        "points": pts,
                        "closed": bool(getattr(entity, "closed", False)),
                        "source": etype.lower() if source_kind == "modelspace" else source_kind,
                    }
                    if block_name:
                        item["block"] = block_name
                    raw_polylines.append(item)
                    for p in pts:
                        collect_pt(p[0], p[1])

            elif etype in ("CIRCLE", "ARC"):
                c = entity.dxf.center
                r = round(float(entity.dxf.radius), 4)
                cx, cy = round(float(c.x), 4), round(float(c.y), 4)
                if _finite(cx, cy, r) and r > 1e-5:
                    if etype == "ARC":
                        sa = float(entity.dxf.start_angle)
                        ea = float(entity.dxf.end_angle)
                        if not _finite(sa, ea):
                            sa, ea = 0.0, 360.0
                    item = {
                        "type": etype,
                        "layer": lname,
                        "role": role,
                        "color": color_hex,
                        "center": [cx, cy],
                        "radius": r,
                    }
                    if etype == "ARC":
                        item["start_angle"] = round(sa, 2)
                        item["end_angle"] = round(ea, 2)
                    if source_kind != "modelspace":
                        item["source"] = source_kind
                    if block_name:
                        item["block"] = block_name
                    raw_arcs_circles.append(item)
                    collect_pt(cx, cy)

            elif etype in ("TEXT", "MTEXT", "ATTRIB"):
                if etype in ("TEXT", "ATTRIB"):
                    txt = clean_cad_text(getattr(entity.dxf, "text", ""))
                    loc = entity.dxf.insert
                    ht = float(getattr(entity.dxf, "height", 0.2) or 0.2)
                    rot = float(getattr(entity.dxf, "rotation", 0.0) or 0.0)
                else:
                    txt = clean_cad_text(entity.plain_text())
                    loc = entity.dxf.insert
                    ht = float(getattr(entity.dxf, "char_height", 0.2) or 0.2)
                    rot = float(getattr(entity.dxf, "rotation", 0.0) or 0.0)

                if not math.isfinite(ht):
                    ht = 0.2
                if not math.isfinite(rot):
                    rot = 0.0
                if txt:
                    tx, ty = round(float(loc.x), 4), round(float(loc.y), 4)
                    if _finite(tx, ty):
                        item = {
                            "layer": lname,
                            "role": role,
                            "color": color_hex,
                            "text": txt,
                            "x": tx,
                            "y": ty,
                            "height": round(ht, 4),
                            "rotation": round(rot, 2),
                        }
                        if source_kind != "modelspace":
                            item["source"] = source_kind
                        if block_name:
                            item["block"] = block_name
                        raw_texts.append(item)
                        collect_pt(tx, ty)

            elif etype in ("SOLID", "TRACE"):
                pts = []
                for vname in ("vtx0", "vtx1", "vtx2", "vtx3"):
                    if hasattr(entity.dxf, vname):
                        v = getattr(entity.dxf, vname)
                        vx, vy = float(v.x), float(v.y)
                        if _finite(vx, vy):
                            pt = [round(vx, 4), round(vy, 4)]
                            if not pts or pt != pts[-1]:
                                pts.append(pt)
                if len(pts) >= 3:
                    raw_hatches.append({
                        "layer": lname,
                        "role": role,
                        "color": color_hex,
                        "points": pts,
                        "source": source_kind,
                    })
                    for p in pts:
                        collect_pt(p[0], p[1])

            elif etype == "HATCH":
                for p_idx, hpath in enumerate(entity.paths):
                    if p_idx > 40:
                        break
                    pts = []
                    if hasattr(hpath, "vertices"):
                        for v in hpath.vertices:
                            vx, vy = float(v[0]), float(v[1])
                            if _finite(vx, vy):
                                pts.append([round(vx, 4), round(vy, 4)])
                    else:
                        try:
                            ep = ezpath.from_hatch_boundary_path(hpath)
                            pts = [
                                [round(float(v.x), 4), round(float(v.y), 4)]
                                for v in ep.flattening(0.08, segments=6)
                                if _finite(float(v.x), float(v.y))
                            ]
                        except Exception:
                            pts = []
                    if 3 <= len(pts) <= 300:
                        raw_hatches.append({
                            "layer": lname,
                            "role": role,
                            "color": color_hex,
                            "points": pts,
                        })

            elif etype == "INSERT" and depth < 3:
                bname = getattr(entity.dxf, "name", "BLOCK")
                rot = float(getattr(entity.dxf, "rotation", 0.0) or 0.0)
                if not math.isfinite(rot):
                    rot = 0.0
                ins = entity.dxf.insert
                ix, iy = round(float(ins.x), 4), round(float(ins.y), 4)
                if not _finite(ix, iy):
                    return

                fast_params = _can_fast_insert(entity)
                tpl = _compile_block_template(bname, 2 - depth) if fast_params is not None else None
                if tpl is not None and fast_params is not None:
                    _, _, f_sx, f_sy, f_rot, _ = fast_params
                    if tpl["has_arcs"] and (f_sx < 0 or f_sy < 0 or abs(f_sx - f_sy) > 1e-4):
                        tpl = None

                b_minx = math.inf
                b_maxx = -math.inf
                b_miny = math.inf
                b_maxy = -math.inf
                has_blk_pts = False

                if tpl is not None and fast_params is not None:
                    f_ix, f_iy, f_sx, f_sy, f_rot, _ = fast_params
                    expanded_counts.update(tpl["prim_counts"])
                    rad = math.radians(f_rot)
                    ca, sa = math.cos(rad), math.sin(rad)
                    m00, m01 = f_sx * ca, -f_sy * sa
                    m10, m11 = f_sx * sa, f_sy * ca
                    abs_sx, abs_sy = abs(f_sx), abs(f_sy)
                    outer_layer_hex = linfo["color_hex"]
                    style_memo: Dict[Tuple[str, int, Optional[str]], Tuple[str, str, str]] = {}

                    def _resolve_tpl_style(r_layer: str, cmode: int, chex: Optional[str]) -> Tuple[str, str, str]:
                        sk = (r_layer, cmode, chex)
                        cached_s = style_memo.get(sk)
                        if cached_s is not None:
                            return cached_s
                        eff_layer = lname if r_layer == "0" else r_layer
                        eff_linfo = linfo if eff_layer == lname else ensure_layer(eff_layer)
                        eff_role = eff_linfo["role"]
                        if cmode == 1 and chex:
                            eff_hex = chex
                        elif cmode == 0:
                            eff_hex = color_hex
                        elif cmode == 2:
                            eff_hex = outer_layer_hex
                        else:
                            eff_hex = eff_linfo["color_hex"]
                        res_s = (eff_layer, eff_role, eff_hex)
                        style_memo[sk] = res_s
                        return res_s

                    def _record_blk_pt(px: float, py: float) -> None:
                        nonlocal b_minx, b_maxx, b_miny, b_maxy, has_blk_pts
                        all_x.append(px)
                        all_y.append(py)
                        if bbox_collector is not None:
                            bbox_collector[0].append(px)
                            bbox_collector[1].append(py)
                        if not has_blk_pts:
                            b_minx = b_maxx = px
                            b_miny = b_maxy = py
                            has_blk_pts = True
                        else:
                            if px < b_minx:
                                b_minx = px
                            elif px > b_maxx:
                                b_maxx = px
                            if py < b_miny:
                                b_miny = py
                            elif py > b_maxy:
                                b_maxy = py

                    for r_layer, cmode, chex, blk_tag, lx1, ly1, lx2, ly2 in tpl["lines"]:
                        x1 = round(f_ix + m00 * lx1 + m01 * ly1, 4)
                        y1 = round(f_iy + m10 * lx1 + m11 * ly1, 4)
                        x2 = round(f_ix + m00 * lx2 + m01 * ly2, 4)
                        y2 = round(f_iy + m10 * lx2 + m11 * ly2, 4)
                        if math.hypot(x2 - x1, y2 - y1) > 1e-6:
                            el, er, eh = _resolve_tpl_style(r_layer, cmode, chex)
                            raw_lines.append({
                                "layer": el,
                                "role": er,
                                "color": eh,
                                "start": [x1, y1],
                                "end": [x2, y2],
                                "source": "block",
                                "block": blk_tag,
                            })
                            _record_blk_pt(x1, y1)
                            _record_blk_pt(x2, y2)

                    for r_layer, cmode, chex, blk_tag, src_tag, lpts, is_closed in tpl["polylines"]:
                        el, er, eh = _resolve_tpl_style(r_layer, cmode, chex)
                        tpts = [
                            [round(f_ix + m00 * px + m01 * py, 4), round(f_iy + m10 * px + m11 * py, 4)]
                            for px, py in lpts
                        ]
                        p_item: Dict[str, Any] = {
                            "layer": el,
                            "role": er,
                            "color": eh,
                            "points": tpts,
                            "closed": is_closed,
                            "source": src_tag or "block",
                        }
                        if blk_tag:
                            p_item["block"] = blk_tag
                        raw_polylines.append(p_item)
                        for pt in tpts:
                            _record_blk_pt(pt[0], pt[1])

                    for r_layer, cmode, chex, blk_tag, ac_type, lcx, lcy, lr, lsa, lea in tpl["arcs_circles"]:
                        cx = round(f_ix + m00 * lcx + m01 * lcy, 4)
                        cy = round(f_iy + m10 * lcx + m11 * lcy, 4)
                        r_new = round(lr * abs_sx, 4)
                        if r_new > 1e-5:
                            el, er, eh = _resolve_tpl_style(r_layer, cmode, chex)
                            ac_item: Dict[str, Any] = {
                                "type": ac_type,
                                "layer": el,
                                "role": er,
                                "color": eh,
                                "center": [cx, cy],
                                "radius": r_new,
                                "source": "block",
                            }
                            if ac_type == "ARC":
                                ac_item["start_angle"] = round((lsa + f_rot) % 360.0, 2)
                                ac_item["end_angle"] = round((lea + f_rot) % 360.0, 2)
                            if blk_tag:
                                ac_item["block"] = blk_tag
                            raw_arcs_circles.append(ac_item)
                            _record_blk_pt(cx, cy)

                    for r_layer, cmode, chex, blk_tag, txt, ltx, lty, lht, lrot in tpl["texts"]:
                        tx = round(f_ix + m00 * ltx + m01 * lty, 4)
                        ty = round(f_iy + m10 * ltx + m11 * lty, 4)
                        el, er, eh = _resolve_tpl_style(r_layer, cmode, chex)
                        t_item: Dict[str, Any] = {
                            "layer": el,
                            "role": er,
                            "color": eh,
                            "text": txt,
                            "x": tx,
                            "y": ty,
                            "height": round(lht * abs_sy, 4),
                            "rotation": round((lrot + f_rot) % 360.0 if f_rot else lrot, 2),
                            "source": "block",
                        }
                        if blk_tag:
                            t_item["block"] = blk_tag
                        raw_texts.append(t_item)
                        _record_blk_pt(tx, ty)

                    for r_layer, cmode, chex, hpts, has_src in tpl["hatches"]:
                        el, er, eh = _resolve_tpl_style(r_layer, cmode, chex)
                        thpts = [
                            [round(f_ix + m00 * px + m01 * py, 4), round(f_iy + m10 * px + m11 * py, 4)]
                            for px, py in hpts
                        ]
                        h_item: Dict[str, Any] = {
                            "layer": el,
                            "role": er,
                            "color": eh,
                            "points": thpts,
                        }
                        if has_src:
                            h_item["source"] = "block"
                            for pt in thpts:
                                _record_blk_pt(pt[0], pt[1])
                        raw_hatches.append(h_item)

                    # Still process per-instance ATTRIB tags (room/door/column marks vary per INSERT)
                    attr_coords: List[List[float]] = [[], []]
                    for attrib in getattr(entity, "attribs", []):
                        process_primitive(
                            attrib,
                            parent_layer=lname,
                            parent_color_hex=color_hex,
                            source_kind="block",
                            block_name=bname,
                            depth=depth + 1,
                            bbox_collector=attr_coords,
                        )
                    if attr_coords[0] and attr_coords[1]:
                        for apx, apy in zip(attr_coords[0], attr_coords[1]):
                            if bbox_collector is not None:
                                bbox_collector[0].append(apx)
                                bbox_collector[1].append(apy)
                            if not has_blk_pts:
                                b_minx = b_maxx = apx
                                b_miny = b_maxy = apy
                                has_blk_pts = True
                            else:
                                b_minx = min(b_minx, apx)
                                b_maxx = max(b_maxx, apx)
                                b_miny = min(b_miny, apy)
                                b_maxy = max(b_maxy, apy)

                    if has_blk_pts:
                        world_pos = [round((b_minx + b_maxx) / 2.0, 4), round((b_miny + b_maxy) / 2.0, 4)]
                        w_raw = round(b_maxx - b_minx, 4)
                        d_raw = round(b_maxy - b_miny, 4)
                        bbox_list = [round(b_minx, 4), round(b_miny, 4), round(b_maxx, 4), round(b_maxy, 4)]
                    else:
                        world_pos = [ix, iy]
                        w_raw = 0.0
                        d_raw = 0.0
                        bbox_list = [ix, iy, ix, iy]
                        collect_pt(ix, iy)
                else:
                    blk_coords: List[List[float]] = [[], []]
                    try:
                        for ve in entity.virtual_entities():
                            process_primitive(
                                ve,
                                parent_layer=lname,
                                parent_color_hex=color_hex,
                                source_kind="block",
                                block_name=bname,
                                depth=depth + 1,
                                bbox_collector=blk_coords,
                            )
                        for attrib in getattr(entity, "attribs", []):
                            process_primitive(
                                attrib,
                                parent_layer=lname,
                                parent_color_hex=color_hex,
                                source_kind="block",
                                block_name=bname,
                                depth=depth + 1,
                                bbox_collector=blk_coords,
                            )
                    except Exception:
                        pass

                    if blk_coords[0] and blk_coords[1]:
                        b_minx, b_maxx = min(blk_coords[0]), max(blk_coords[0])
                        b_miny, b_maxy = min(blk_coords[1]), max(blk_coords[1])
                        world_pos = [round((b_minx + b_maxx) / 2.0, 4), round((b_miny + b_maxy) / 2.0, 4)]
                        w_raw = round(b_maxx - b_minx, 4)
                        d_raw = round(b_maxy - b_miny, 4)
                        bbox_list = [round(b_minx, 4), round(b_miny, 4), round(b_maxx, 4), round(b_maxy, 4)]
                    else:
                        world_pos = [ix, iy]
                        w_raw = 0.0
                        d_raw = 0.0
                        bbox_list = [ix, iy, ix, iy]
                        collect_pt(ix, iy)

                if depth == 0:
                    raw_inserts.append({
                        "layer": lname,
                        "role": role,
                        "color": color_hex,
                        "block_name": bname,
                        "pos": world_pos,
                        "insert_pt": [ix, iy],
                        "bbox": bbox_list,
                        "rotation": round(rot, 2),
                        "width_raw": w_raw,
                        "depth_raw": d_raw,
                    })

            elif etype in ("DIMENSION", "LEADER") and depth < 2:
                src_label = "dimension" if etype == "DIMENSION" else "leader"
                try:
                    for ve in entity.virtual_entities():
                        process_primitive(
                            ve,
                            parent_layer=lname,
                            parent_color_hex=color_hex,
                            source_kind=src_label,
                            block_name=None,
                            depth=depth + 1,
                            bbox_collector=bbox_collector,
                        )
                except Exception:
                    pass

            elif etype in ("ACAD_TABLE", "TABLE"):
                try:
                    from ezdxf.entities import read_acad_table_content
                    matrix = read_acad_table_content(entity)
                    if matrix and len(matrix) >= 2:
                        raw_tables.append({
                            "layer": lname,
                            "role": role,
                            "color": color_hex,
                            "headers": [str(c or "").strip() for c in matrix[0]],
                            "rows": [[str(c or "").strip() for c in r] for r in matrix[1:]],
                            "source": source_kind,
                        })
                except Exception:
                    pass

        except Exception:
            pass

    for entity in msp:
        process_primitive(entity, depth=0)

    if all_x and all_y:
        sx = sorted(all_x)
        sy = sorted(all_y)
        n_pts = len(sx)
        full_min_x, full_max_x = sx[0], sx[-1]
        full_min_y, full_max_y = sy[0], sy[-1]

        if n_pts >= 200:
            p_low = max(0, int(n_pts * 0.002))
            p_high = min(n_pts - 1, int(n_pts * 0.998))
            rob_min_x, rob_max_x = sx[p_low], sx[p_high]
            rob_min_y, rob_max_y = sy[p_low], sy[p_high]
            rob_span_x = max(1e-3, rob_max_x - rob_min_x)
            rob_span_y = max(1e-3, rob_max_y - rob_min_y)
            min_x = rob_min_x if (rob_min_x - full_min_x) > rob_span_x * 0.5 else full_min_x
            max_x = rob_max_x if (full_max_x - rob_max_x) > rob_span_x * 0.5 else full_max_x
            min_y = rob_min_y if (rob_min_y - full_min_y) > rob_span_y * 0.5 else full_min_y
            max_y = rob_max_y if (full_max_y - rob_max_y) > rob_span_y * 0.5 else full_max_y
        else:
            min_x, max_x = full_min_x, full_max_x
            min_y, max_y = full_min_y, full_max_y
    else:
        min_x = min_y = full_min_x = full_min_y = 0.0
        max_x = max_y = full_max_x = full_max_y = 10.0

    unit_name = header_unit_name
    scale_to_m = header_scale_to_m
    unit_detection_reason = f"DXF Header $INSUNITS={insunits} ({header_unit_name})"

    if override_scale_to_m is not None:
        scale_to_m = override_scale_to_m
        unit_name = next((n for s, n in SCALE_M_TO_UNIT_NAME if abs(s - scale_to_m) < 1e-5), "m")
        unit_detection_reason = "User manual unit override"
    else:
        explicit_unit = None
        imperial_token_hits = 0
        imperial_token_re = re.compile(r"\d+\s*'\s*-?\s*\d*\s*(?:\"|in)?|\b\d{2,3}\s*\"\s*[xX×]\s*\d{2,3}\s*\"")
        for t in raw_texts:
            txt_raw = t["text"]
            tu = txt_raw.upper()
            if imperial_token_re.search(txt_raw):
                imperial_token_hits += 1
            if "DIMENSION" in tu and ("IN MT" in tu or "IN METER" in tu or "IN METRE" in tu):
                explicit_unit = ("m", 1.0, f"General Note: '{txt_raw[:50]}'")
                break
            if "DIMENSION" in tu and ("IN MM" in tu or "IN MILLIMETER" in tu):
                explicit_unit = ("mm", 0.001, f"General Note: '{txt_raw[:50]}'")
                break
            if ("FEET" in tu and "INCH" in tu) or ("DIMENSION" in tu and "IN INCH" in tu):
                explicit_unit = ("in", 0.0254, f"General Note: '{txt_raw[:50]}'")
                break
            if "DIMENSION" in tu and ("IN FEET" in tu or "IN FT" in tu):
                explicit_unit = ("ft", 0.3048, f"General Note: '{txt_raw[:50]}'")
                break

        wall_lens = [
            math.hypot(l["end"][0] - l["start"][0], l["end"][1] - l["start"][1])
            for l in raw_lines
            if l["role"] == "wall" and l.get("source") != "dimension"
        ]
        col_dims = []
        for pl in raw_polylines:
            if pl["role"] == "column" and len(pl["points"]) >= 4:
                pxs = [p[0] for p in pl["points"]]
                pys = [p[1] for p in pl["points"]]
                cw, cd = max(pxs) - min(pxs), max(pys) - min(pys)
                if cw > 1e-4 and cd > 1e-4:
                    col_dims.append(min(cw, cd))
        door_spans = [
            max(float(ins.get("width_raw", 0) or 0), float(ins.get("depth_raw", 0) or 0))
            for ins in raw_inserts
            if "DOOR" in str(ins.get("block_name", "")).upper() or "DOOR" in str(ins.get("layer", "")).upper()
        ]
        door_spans = [d for d in door_spans if d > 0]

        if explicit_unit is not None:
            unit_name, scale_to_m, unit_detection_reason = explicit_unit
        elif insunits == 0 and (
            imperial_token_hits >= 2
            or (
                imperial_token_hits >= 1
                and (
                    (col_dims and 10.0 <= sorted(col_dims)[len(col_dims) // 2] <= 26.0)
                    or (door_spans and 28.0 <= sorted(door_spans)[len(door_spans) // 2] <= 44.0)
                    or (max_x - min_x) >= 120.0
                )
            )
        ):
            unit_name, scale_to_m = "in", 0.0254
            unit_detection_reason = f"Imperial inches heuristic ({imperial_token_hits} ft/in tokens)"
        elif col_dims:
            col_dims.sort()
            med_col = col_dims[len(col_dims) // 2]
            if 0.15 <= med_col <= 1.2:
                unit_name, scale_to_m = "m", 1.0
                unit_detection_reason = f"Column width median = {med_col:.2f} units (Meters)"
            elif 15.0 <= med_col <= 120.0:
                unit_name, scale_to_m = "cm", 0.01
                unit_detection_reason = f"Column width median = {med_col:.1f} units (Centimeters)"
            elif 150.0 <= med_col <= 1500.0:
                unit_name, scale_to_m = "mm", 0.001
                unit_detection_reason = f"Column width median = {med_col:.0f} units (Millimeters)"
        elif wall_lens:
            wall_lens.sort()
            med_wall = wall_lens[len(wall_lens) // 2]
            if 0.25 <= med_wall <= 12.0:
                unit_name, scale_to_m = "m", 1.0
                unit_detection_reason = f"Wall segment median = {med_wall:.2f} units (Meters)"
            elif 25.0 <= med_wall <= 250.0:
                unit_name, scale_to_m = "cm", 0.01
                unit_detection_reason = f"Wall segment median = {med_wall:.1f} units (Centimeters)"
            elif med_wall > 250.0:
                unit_name, scale_to_m = "mm", 0.001
                unit_detection_reason = f"Wall segment median = {med_wall:.0f} units (Millimeters)"
        elif insunits == 0:
            bbox_span = max(max_x - min_x, max_y - min_y)
            if bbox_span > 1500:
                unit_name, scale_to_m = "mm", 0.001
                unit_detection_reason = f"Drawing span = {bbox_span:.0f} units (inferred Millimeters)"
            elif bbox_span > 150:
                unit_name, scale_to_m = "cm", 0.01
                unit_detection_reason = f"Drawing span = {bbox_span:.1f} units (inferred Centimeters)"
            else:
                unit_name, scale_to_m = "m", 1.0
                unit_detection_reason = f"Drawing span = {bbox_span:.2f} units (inferred Meters)"

    detected_sheets = _detect_drawing_sheets(raw_polylines, raw_texts, scale_to_m, raw_lines=raw_lines, doc=doc)

    active_layers = [v for v in layer_stats.values() if v["entity_count"] > 0]
    active_layers.sort(key=lambda x: -x["entity_count"])

    return {
        "unit_name": unit_name,
        "scale_to_m": scale_to_m,
        "unit_detection_reason": unit_detection_reason,
        "dxf_version": dxf_version,
        "header_insunits": insunits,
        "bbox_raw": {
            "min_x": round(min_x, 3),
            "min_y": round(min_y, 3),
            "max_x": round(max_x, 3),
            "max_y": round(max_y, 3),
            "width": round(max_x - min_x, 3),
            "height": round(max_y - min_y, 3),
        },
        "bbox_full": {
            "min_x": round(full_min_x, 3),
            "min_y": round(full_min_y, 3),
            "max_x": round(full_max_x, 3),
            "max_y": round(full_max_y, 3),
        },
        "diagnostics": {
            "top_level_entity_counts": dict(top_level_counts),
            "expanded_primitive_counts": dict(expanded_counts),
            "total_top_level_entities": sum(top_level_counts.values()),
            "total_rendered_primitives": (
                len(raw_lines) + len(raw_polylines) + len(raw_arcs_circles) + len(raw_texts) + len(raw_hatches)
            ),
            "layers_count": len(active_layers),
            "blocks_definitions_count": len(doc.blocks),
            "sheets_detected_count": len(detected_sheets),
        },
        "sheets": detected_sheets,
        "layers": active_layers,
        "lines": raw_lines,
        "polylines": raw_polylines,
        "arcs_circles": raw_arcs_circles,
        "inserts": raw_inserts,
        "texts": raw_texts,
        "hatches": raw_hatches,
        "tables": raw_tables,
    }


def extract_pdf_text_and_aspect(pdf_bytes: bytes, pdf_filename: str = "") -> Tuple[str, Optional[float]]:
    """
    Extracts plain text strings and page aspect ratio (width/height) from a PDF using stdlib zlib + regex.
    shortcut: parses standard FlateDecode/ASCII text streams; scanned image-only PDFs fall back to filename & aspect ratio.
    """
    chunks: List[str] = [Path(pdf_filename).stem.replace("_", " ").replace("-", " ")]
    aspect: Optional[float] = None

    mb = re.search(rb"/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]", pdf_bytes)
    if mb:
        try:
            w = abs(float(mb.group(3)) - float(mb.group(1)))
            h = abs(float(mb.group(4)) - float(mb.group(2)))
            if w > 1 and h > 1:
                aspect = w / h
        except Exception:
            pass

    def _collect_text_ops(buf: bytes):
        for m in re.finditer(rb"\(([^()\\]{2,120})\)", buf):
            try:
                s = m.group(1).decode("latin-1", errors="ignore").strip()
                if sum(c.isalnum() for c in s) >= 2:
                    chunks.append(s)
            except Exception:
                pass

    _collect_text_ops(pdf_bytes[:200000])
    for sm in re.finditer(rb"stream\r?\n(.*?)\r?\nendstream", pdf_bytes, re.DOTALL):
        raw_stream = sm.group(1)
        if len(raw_stream) > 2_000_000:
            continue
        try:
            decompressed = zlib.decompress(raw_stream)
            _collect_text_ops(decompressed)
        except Exception:
            pass

    return " ".join(chunks).upper(), aspect


def match_sheet_for_pdf(
    sheets: List[Dict[str, Any]],
    raw_texts: List[Dict[str, Any]],
    pdf_bytes: Optional[bytes] = None,
    pdf_filename: str = "",
) -> Tuple[Optional[Dict[str, Any]], str]:
    """
    Finds the sheet in a multi-sheet DWG that matches the uploaded PDF view.
    If no PDF text matches (or no PDF is uploaded yet), defaults to the primary Floor Plan sheet.
    """
    if not sheets:
        return None, "Single view DWG (full drawing shown)"

    if len(sheets) == 1:
        return sheets[0], f"Cleaned to sheet border: {sheets[0]['name']}"

    if pdf_bytes or pdf_filename:
        pdf_text_u, pdf_aspect = extract_pdf_text_and_aspect(pdf_bytes or b"", pdf_filename)
        best_sheet = None
        best_score = -1.0

        for s in sheets:
            score = 0.0
            s_name_u = s["name"].upper()
            s_title_u = s.get("title", "").upper()

            if s_title_u and s_title_u in pdf_text_u:
                score += 50.0
            if s_name_u and s_name_u in pdf_text_u:
                score += 40.0

            # Token overlap on key architectural/structural sheet identifiers
            tokens = [tok for tok in re.split(r"[^A-Z0-9]+", s_name_u) if len(tok) >= 2]
            for tok in tokens:
                if re.search(rf"\b{re.escape(tok)}\b", pdf_text_u):
                    score += 8.0 if tok in ("GROUND", "1ST", "2ND", "3RD", "4TH", "5TH", "TYPICAL", "TERRACE", "CENTERLINE", "LINEOUT", "KHUNT", "SECTION", "ELEVATION") else 3.0

            # Check distinct text callouts inside this sheet bbox
            b = s["bbox"]
            sheet_texts = [
                t["text"].upper()
                for t in raw_texts
                if b["min_x"] <= t["x"] <= b["max_x"] and b["min_y"] <= t["y"] <= b["max_y"] and 4 <= len(t["text"]) <= 40
            ]
            matched_inner = sum(1 for st in sheet_texts[:80] if st in pdf_text_u)
            score += min(25.0, matched_inner * 2.5)

            if pdf_aspect and b["height"] > 0:
                s_aspect = b["width"] / b["height"]
                if abs(s_aspect - pdf_aspect) < 0.25:
                    score += 4.0

            if score > best_score:
                best_score = score
                best_sheet = s

        if best_sheet and best_score >= 10.0:
            return best_sheet, f"Matched PDF view: {best_sheet['name']} (isolated 1 of {len(sheets)} plans in DWG)"

    primary = sheets[0]
    return primary, f"Cleaned DWG to primary view: {primary['name']} (1 of {len(sheets)} plans in DWG)"


def clean_raw_data_to_sheet(
    full_raw: Dict[str, Any],
    sheet_id: Optional[str],
    override_scale_to_m: Optional[float] = None,
    custom_sheet: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Crops and cleans parsed DWG entities so only the target sheet view (matching the PDF or custom window) is shown,
    discarding all other plans, elevations, sections, and stray modelspace entities outside the sheet.
    """
    sheets = full_raw.get("sheets", [])
    target_sheet = custom_sheet
    if not target_sheet and sheet_id and sheet_id != "all":
        target_sheet = next((s for s in sheets if s["id"] == sheet_id), None)

    scale_to_m = override_scale_to_m if override_scale_to_m is not None else full_raw.get("scale_to_m", 1.0)
    unit_name = next((n for s, n in SCALE_M_TO_UNIT_NAME if abs(s - scale_to_m) < 1e-5), full_raw.get("unit_name", "m"))
    orig_total = full_raw.get("diagnostics", {}).get("total_rendered_primitives", 0)

    if not target_sheet:
        out = dict(full_raw)
        out["scale_to_m"] = scale_to_m
        out["unit_name"] = unit_name
        out["active_sheet"] = None
        out["cleanup_stats"] = {
            "is_cropped": False,
            "original_primitives": orig_total,
            "cleaned_primitives": orig_total,
            "total_sheets_in_dwg": len(sheets),
        }
        return out

    b = target_sheet["bbox"]
    bw = b.get("width", abs(b["max_x"] - b["min_x"]))
    bh = b.get("height", abs(b["max_y"] - b["min_y"]))
    pad_x = max(0.5, bw * 0.025)
    pad_y = max(0.5, bh * 0.025)
    x1, y1 = b["min_x"] - pad_x, b["min_y"] - pad_y
    x2, y2 = b["max_x"] + pad_x, b["max_y"] + pad_y

    def in_box(px: float, py: float) -> bool:
        return x1 <= px <= x2 and y1 <= py <= y2

    lines = [
        ln for ln in full_raw.get("lines", [])
        if in_box(ln["start"][0], ln["start"][1]) and in_box(ln["end"][0], ln["end"][1])
    ]
    polylines = [
        pl for pl in full_raw.get("polylines", [])
        if pl.get("points") and any(in_box(pt[0], pt[1]) for pt in pl["points"])
    ]
    arcs_circles = [
        ac for ac in full_raw.get("arcs_circles", [])
        if in_box(ac["center"][0], ac["center"][1])
    ]
    texts = [
        t for t in full_raw.get("texts", [])
        if in_box(t["x"], t["y"])
    ]
    inserts = [
        ins for ins in full_raw.get("inserts", [])
        if in_box(ins["pos"][0], ins["pos"][1])
    ]
    hatches = [
        h for h in full_raw.get("hatches", [])
        if h.get("points") and in_box(h["points"][0][0], h["points"][0][1])
    ]

    layer_counts: Counter = Counter()
    for coll in (lines, polylines, arcs_circles, texts, hatches):
        for item in coll:
            layer_counts[item["layer"]] += 1

    cleaned_layers = []
    for lyr in full_raw.get("layers", []):
        cnt = layer_counts.get(lyr["name"], 0)
        if cnt > 0:
            cleaned_layers.append({**lyr, "entity_count": cnt})
    cleaned_layers.sort(key=lambda x: -x["entity_count"])

    cleaned_total = len(lines) + len(polylines) + len(arcs_circles) + len(texts) + len(hatches)

    return {
        "unit_name": unit_name,
        "scale_to_m": scale_to_m,
        "unit_detection_reason": full_raw.get("unit_detection_reason", ""),
        "dxf_version": full_raw.get("dxf_version", ""),
        "bbox_raw": b,
        "bbox_full": full_raw.get("bbox_full", b),
        "active_sheet": target_sheet,
        "cleanup_stats": {
            "is_cropped": True,
            "sheet_id": target_sheet["id"],
            "sheet_name": target_sheet["name"],
            "original_primitives": orig_total,
            "cleaned_primitives": cleaned_total,
            "removed_primitives": max(0, orig_total - cleaned_total),
            "total_sheets_in_dwg": len(sheets),
        },
        "diagnostics": {
            **full_raw.get("diagnostics", {}),
            "total_rendered_primitives": cleaned_total,
            "layers_count": len(cleaned_layers),
        },
        "sheets": sheets,
        "layers": cleaned_layers,
        "lines": lines,
        "polylines": polylines,
        "arcs_circles": arcs_circles,
        "inserts": inserts,
        "texts": texts,
        "hatches": hatches,
        "tables": full_raw.get("tables", []),
    }


def build_preview_lod_raw(full_raw: Dict[str, Any], max_primitives: int = 90_000) -> Dict[str, Any]:
    """
    Returns a lightweight preview payload for SheetSelectorModal when a drawing exceeds
    max_primitives, while keeping 100% of sheets, layers, texts, and primary structural/wall
    geometry intact. Lossless full_raw remains stored on disk for Save/Takeoffs.
    """
    lines = full_raw.get("lines") or []
    polylines = full_raw.get("polylines") or []
    arcs_circles = full_raw.get("arcs_circles") or []
    texts = full_raw.get("texts") or []
    hatches = full_raw.get("hatches") or []
    total = len(lines) + len(polylines) + len(arcs_circles) + len(texts) + len(hatches)
    if total <= max_primitives:
        return full_raw

    primary_roles = {"wall", "column", "beam"}
    primary_kw = ("WALL", "COL", "BEAM", "SLAB", "FOOTING", "SHEET", "TITLE", "FRAME", "GRID")

    def _is_primary(item: Dict[str, Any]) -> bool:
        if item.get("role") in primary_roles:
            return True
        lu = str(item.get("layer") or "").upper()
        return any(kw in lu for kw in primary_kw)

    # 1. Drop hatches in preview overview (sheet selector only needs linework & text frames)
    lod_hatches: List[Dict[str, Any]] = []
    lod_texts = texts
    if len(lod_texts) > 30_000:
        non_blk_texts = [t for t in lod_texts if t.get("source") != "block"]
        blk_texts = sorted(
            (t for t in lod_texts if t.get("source") == "block"),
            key=lambda t: float(t.get("height") or 0.0),
            reverse=True,
        )[: max(5000, 25_000 - len(non_blk_texts))]
        lod_texts = non_blk_texts + blk_texts

    lod_lines = lines
    lod_polys = polylines
    lod_arcs = arcs_circles

    # 2. Drop tiny (<80mm) block micro-details on non-primary layers
    cur_total = len(lod_lines) + len(lod_polys) + len(lod_arcs) + len(lod_texts)
    if cur_total > max_primitives:
        scale_to_m = max(float(full_raw.get("scale_to_m") or 1.0), 1e-6)
        min_len = 0.08 / scale_to_m
        lod_lines = [
            ln for ln in lod_lines
            if ln.get("source") != "block"
            or _is_primary(ln)
            or math.hypot(ln["end"][0] - ln["start"][0], ln["end"][1] - ln["start"][1]) >= min_len
        ]
        kept_polys = []
        for pl in lod_polys:
            if pl.get("source") != "block" or _is_primary(pl):
                kept_polys.append(pl)
                continue
            pts = pl.get("points") or []
            if len(pts) >= 2:
                xs = [p[0] for p in pts]
                ys = [p[1] for p in pts]
                if max(max(xs) - min(xs), max(ys) - min(ys)) >= min_len:
                    kept_polys.append(pl)
        lod_polys = kept_polys
        lod_arcs = [
            ac for ac in lod_arcs
            if ac.get("source") != "block"
            or _is_primary(ac)
            or float(ac.get("radius") or 0.0) * 2.0 >= min_len
        ]

    # 3. Stride-sample remaining secondary lines/polylines/arcs (and block primary if still over budget)
    cur_total = len(lod_lines) + len(lod_polys) + len(lod_arcs) + len(lod_texts)
    if cur_total > max_primitives:
        prim_lines = [ln for ln in lod_lines if _is_primary(ln)]
        sec_lines = [ln for ln in lod_lines if not _is_primary(ln)]
        prim_polys = [pl for pl in lod_polys if _is_primary(pl)]
        sec_polys = [pl for pl in lod_polys if not _is_primary(pl)]
        prim_arcs = [ac for ac in lod_arcs if _is_primary(ac)]
        sec_arcs = [ac for ac in lod_arcs if not _is_primary(ac)]

        fixed_count = len(prim_lines) + len(prim_polys) + len(prim_arcs) + len(lod_texts)
        budget = max(5_000, max_primitives - fixed_count)
        sec_total = len(sec_lines) + len(sec_polys) + len(sec_arcs)
        if sec_total > budget:
            step = max(2, math.ceil(sec_total / budget))
            sec_lines = sec_lines[::step]
            sec_polys = sec_polys[::step]
            sec_arcs = sec_arcs[::step]
        lod_lines = prim_lines + sec_lines
        lod_polys = prim_polys + sec_polys
        lod_arcs = prim_arcs + sec_arcs

    new_total = len(lod_lines) + len(lod_polys) + len(lod_arcs) + len(lod_texts)
    return {
        **full_raw,
        "lines": lod_lines,
        "polylines": lod_polys,
        "arcs_circles": lod_arcs,
        "texts": lod_texts,
        "hatches": lod_hatches,
        "is_preview_lod": True,
        "preview_lod_stats": {
            "full_primitives": total,
            "preview_primitives": new_total,
        },
    }


def crop_dxf_file_to_bbox(src_dxf: Path, dst_dxf: Path, bbox: Dict[str, float], doc: Any = None) -> None:
    """Writes a cleaned DXF file containing only modelspace entities inside bbox."""
    if doc is None:
        doc = load_ezdxf_doc(src_dxf)
    msp = doc.modelspace()
    pad_x = max(0.5, bbox["width"] * 0.025)
    pad_y = max(0.5, bbox["height"] * 0.025)
    x1, y1 = bbox["min_x"] - pad_x, bbox["min_y"] - pad_y
    x2, y2 = bbox["max_x"] + pad_x, bbox["max_y"] + pad_y

    def _entity_anchor(e) -> Optional[Tuple[float, float]]:
        et = e.dxftype()
        try:
            if et == "LINE":
                return (float(e.dxf.start.x), float(e.dxf.start.y))
            if et == "LWPOLYLINE":
                pts = list(e.get_points("xy"))
                return (float(pts[0][0]), float(pts[0][1])) if pts else None
            if et in ("CIRCLE", "ARC"):
                return (float(e.dxf.center.x), float(e.dxf.center.y))
            if et in ("TEXT", "MTEXT", "INSERT"):
                return (float(e.dxf.insert.x), float(e.dxf.insert.y))
        except Exception:
            return None
        return None

    to_delete = []
    for ent in msp:
        pt = _entity_anchor(ent)
        if pt is not None and not (x1 <= pt[0] <= x2 and y1 <= pt[1] <= y2):
            to_delete.append(ent)

    for ent in to_delete:
        try:
            msp.delete_entity(ent)
        except Exception:
            pass

    dst_dxf.parent.mkdir(parents=True, exist_ok=True)
    doc.saveas(str(dst_dxf))


def render_sheet_to_pdf_bytes(cleaned_raw: Dict[str, Any], title: str) -> bytes:
    """
    Renders a cleaned CAD view into a lightweight vector PDF (with dark blueprint background
    and embedded title/room texts) so every plan has a viewable PDF matching its isolated DWG view.
    """
    b = cleaned_raw["bbox_raw"]
    w_cad = max(1e-3, b["width"])
    h_cad = max(1e-3, b["height"])
    page_w = 842.0
    page_h = max(420.0, min(1190.0, round(page_w * (h_cad / w_cad), 1)))
    margin = 28.0
    scale = min((page_w - 2 * margin) / w_cad, (page_h - 2 * margin) / h_cad)
    ox = margin + ((page_w - 2 * margin) - w_cad * scale) / 2.0
    oy = margin + ((page_h - 2 * margin) - h_cad * scale) / 2.0

    def tx(x: float) -> float:
        return ox + (x - b["min_x"]) * scale

    def ty(y: float) -> float:
        return oy + (y - b["min_y"]) * scale

    ops: List[str] = [
        "0.04 0.08 0.16 rg",
        f"0 0 {page_w:.1f} {page_h:.1f} re f",
        "0.45 w",
        "0.75 0.86 0.98 RG",
    ]

    for ln in cleaned_raw.get("lines", [])[:6000]:
        x1, y1 = tx(ln["start"][0]), ty(ln["start"][1])
        x2, y2 = tx(ln["end"][0]), ty(ln["end"][1])
        ops.append(f"{x1:.2f} {y1:.2f} m {x2:.2f} {y2:.2f} l S")

    ops.append("0.65 w 0.35 0.78 0.98 RG")
    for pl in cleaned_raw.get("polylines", [])[:3000]:
        pts = pl.get("points", [])
        if len(pts) < 2:
            continue
        segs = [f"{tx(pts[0][0]):.2f} {ty(pts[0][1]):.2f} m"]
        for p in pts[1:]:
            segs.append(f"{tx(p[0]):.2f} {ty(p[1]):.2f} l")
        segs.append("s" if pl.get("closed") else "S")
        ops.append(" ".join(segs))

    ops.append("0.95 0.97 1.0 rg")
    safe_title = re.sub(r"[^A-Za-z0-9 ._()+-]", "", title)[:80]
    ops.append(f"BT /F1 11 Tf {margin:.1f} {page_h - 20:.1f} Td ({safe_title}) Tj ET")

    for t in cleaned_raw.get("texts", [])[:350]:
        clean_t = re.sub(r"[^A-Za-z0-9 .:/+-]", "", t.get("text", ""))[:40].strip()
        if not clean_t:
            continue
        px, py = tx(t["x"]), ty(t["y"])
        fsize = max(5.0, min(11.0, (t.get("height", 0.25) or 0.25) * scale))
        ops.append(f"BT /F1 {fsize:.1f} Tf {px:.2f} {py:.2f} Td ({clean_t}) Tj ET")

    stream_bytes = zlib.compress("\n".join(ops).encode("latin-1"))

    objs: List[bytes] = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        f"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {page_w:.1f} {page_h:.1f}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n".encode("latin-1"),
        b"4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n",
        f"5 0 obj\n<< /Length {len(stream_bytes)} /Filter /FlateDecode >>\nstream\n".encode("latin-1") + stream_bytes + b"\nendstream\nendobj\n",
    ]

    out = bytearray(b"%PDF-1.4\n")
    offsets: List[int] = []
    for o in objs:
        offsets.append(len(out))
        out.extend(o)
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("latin-1"))
    for off in offsets:
        out.extend(f"{off:010d} 00000 n \n".encode("latin-1"))
    out.extend(
        f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("latin-1")
    )
    return bytes(out)


def merge_dwg_views_to_single_plan(
    selected_sheets: List[Dict[str, Any]],
    files_data: Dict[str, Dict[str, Any]],
) -> Dict[str, Any]:
    """
    Merges selected sheet views from one or multiple DWG/DXF files into a single unified plan modelspace.
    Each sheet view is isolated, normalized to meters, and laid out side-by-side with clean spacing
    so the user can view individual sheets or zoom out to see all floors in one unified plan.
    """
    if not selected_sheets:
        first_file = next(iter(files_data.values()), {}) if files_data else {}
        return dict(first_file.get("raw_data", {}))

    new_lines: List[Dict[str, Any]] = []
    new_polylines: List[Dict[str, Any]] = []
    new_arcs_circles: List[Dict[str, Any]] = []
    new_texts: List[Dict[str, Any]] = []
    new_hatches: List[Dict[str, Any]] = []
    new_inserts: List[Dict[str, Any]] = []
    merged_sheets: List[Dict[str, Any]] = []

    current_cursor_x = 0.0

    # Index files by both file_id and filename for resilient lookup
    file_lookup: Dict[str, Dict[str, Any]] = {}
    for k, v in files_data.items():
        file_lookup[k] = v
        fn = v.get("filename")
        if fn:
            file_lookup[fn] = v

    for idx, s in enumerate(selected_sheets):
        file_key = s.get("file_id") or s.get("source_file") or s.get("filename")
        file_info = file_lookup.get(file_key)
        if not file_info:
            file_info = next(iter(files_data.values()), {})

        source_raw = file_info.get("raw_data", {})
        scale_to_m = float(source_raw.get("scale_to_m", 1.0) or 1.0)

        # Crop entities to this sheet's boundary in its native coordinates
        has_matching_sheet = any(x.get("id") == s.get("id") for x in source_raw.get("sheets", []))
        cropped = clean_raw_data_to_sheet(
            source_raw,
            sheet_id=s.get("id"),
            custom_sheet=s if (s.get("is_custom_window") or not has_matching_sheet) else None,
        )

        b = s.get("bbox") or cropped.get("bbox_raw") or {"min_x": 0, "min_y": 0, "max_x": 50, "max_y": 50, "width": 50, "height": 50}
        orig_min_x = float(b["min_x"])
        orig_min_y = float(b["min_y"])
        orig_max_x = float(b["max_x"])
        orig_max_y = float(b["max_y"])

        # Convert to meters
        scaled_min_x = orig_min_x * scale_to_m
        scaled_min_y = orig_min_y * scale_to_m
        scaled_max_x = orig_max_x * scale_to_m
        scaled_max_y = orig_max_y * scale_to_m
        w = max(0.5, abs(scaled_max_x - scaled_min_x))
        h = max(0.5, abs(scaled_max_y - scaled_min_y))

        # Position at current cursor on baseline y = 0
        target_min_x = current_cursor_x
        target_max_x = current_cursor_x + w
        target_min_y = 0.0
        target_max_y = h
        dx = target_min_x - scaled_min_x
        dy = target_min_y - scaled_min_y

        for ln in cropped.get("lines", []):
            new_lines.append({
                "layer": ln.get("layer", "0"),
                "color": ln.get("color", "#f1f5f9"),
                "start": [round(ln["start"][0] * scale_to_m + dx, 4), round(ln["start"][1] * scale_to_m + dy, 4)],
                "end": [round(ln["end"][0] * scale_to_m + dx, 4), round(ln["end"][1] * scale_to_m + dy, 4)],
            })

        for pl in cropped.get("polylines", []):
            new_pts = [[round(pt[0] * scale_to_m + dx, 4), round(pt[1] * scale_to_m + dy, 4)] for pt in pl.get("points", [])]
            new_polylines.append({
                "layer": pl.get("layer", "0"),
                "color": pl.get("color", "#f1f5f9"),
                "closed": pl.get("closed", False),
                "points": new_pts,
            })

        for ac in cropped.get("arcs_circles", []):
            new_arcs_circles.append({
                "layer": ac.get("layer", "0"),
                "color": ac.get("color", "#f1f5f9"),
                "type": ac.get("type", "CIRCLE"),
                "center": [round(ac["center"][0] * scale_to_m + dx, 4), round(ac["center"][1] * scale_to_m + dy, 4)],
                "radius": round(ac["radius"] * scale_to_m, 4),
                "start_angle": ac.get("start_angle", 0),
                "end_angle": ac.get("end_angle", 360),
            })

        for t in cropped.get("texts", []):
            new_texts.append({
                "layer": t.get("layer", "0"),
                "color": t.get("color", "#f1f5f9"),
                "text": t.get("text", ""),
                "x": round(t["x"] * scale_to_m + dx, 4),
                "y": round(t["y"] * scale_to_m + dy, 4),
                "height": round((t.get("height", 0.25) or 0.25) * scale_to_m, 4),
                "rotation": t.get("rotation", 0),
            })

        for hatch in cropped.get("hatches", []):
            new_h_pts = [[round(pt[0] * scale_to_m + dx, 4), round(pt[1] * scale_to_m + dy, 4)] for pt in hatch.get("points", [])]
            new_hatches.append({
                "layer": hatch.get("layer", "0"),
                "color": hatch.get("color", "#f1f5f9"),
                "points": new_h_pts,
            })

        for ins in cropped.get("inserts", []):
            pos = ins.get("pos") or [0.0, 0.0]
            tx = round(pos[0] * scale_to_m + dx, 4)
            ty = round(pos[1] * scale_to_m + dy, 4)
            new_ins: Dict[str, Any] = {
                "layer": ins.get("layer", "0"),
                "name": ins.get("name", ""),
                "block_name": ins.get("block_name") or ins.get("name", ""),
                "pos": [tx, ty],
            }
            if ins.get("rotation") is not None:
                new_ins["rotation"] = ins["rotation"]
            if ins.get("width_raw") is not None:
                new_ins["width_raw"] = round(ins["width_raw"] * scale_to_m, 4)
            if ins.get("depth_raw") is not None:
                new_ins["depth_raw"] = round(ins["depth_raw"] * scale_to_m, 4)
            if isinstance(ins.get("bbox"), list) and len(ins["bbox"]) >= 4:
                new_ins["bbox"] = [
                    round(ins["bbox"][0] * scale_to_m + dx, 4),
                    round(ins["bbox"][1] * scale_to_m + dy, 4),
                    round(ins["bbox"][2] * scale_to_m + dx, 4),
                    round(ins["bbox"][3] * scale_to_m + dy, 4),
                ]
            new_inserts.append(new_ins)

        sheet_id = s.get("id") or f"sheet_{idx + 1}"
        merged_sheets.append({
            "id": sheet_id,
            "name": s.get("name") or f"Sheet {idx + 1}",
            "description": s.get("description", ""),
            "source_file": file_info.get("filename") or s.get("source_file", ""),
            "bbox": {
                "min_x": round(target_min_x, 3),
                "min_y": round(target_min_y, 3),
                "max_x": round(target_max_x, 3),
                "max_y": round(target_max_y, 3),
                "width": round(w, 3),
                "height": round(h, 3),
            },
            "is_custom_window": s.get("is_custom_window", False),
        })

        # Advance cursor with handsome margin between floor plans
        spacing = max(15.0, max(w, h) * 0.12)
        current_cursor_x = target_max_x + spacing

    # Calculate unified master bounding box
    max_x = max((s["bbox"]["max_x"] for s in merged_sheets), default=100.0)
    max_y = max((s["bbox"]["max_y"] for s in merged_sheets), default=100.0)
    bbox_full = {
        "min_x": 0.0,
        "min_y": 0.0,
        "max_x": round(max_x, 3),
        "max_y": round(max_y, 3),
        "width": round(max_x, 3),
        "height": round(max_y, 3),
    }

    # Consolidated layers
    layer_counts: Counter = Counter()
    for coll in (new_lines, new_polylines, new_arcs_circles, new_texts, new_hatches):
        for item in coll:
            layer_counts[item["layer"]] += 1

    layer_colors: Dict[str, str] = {}
    for f in files_data.values():
        for lyr in f.get("raw_data", {}).get("layers", []):
            if lyr.get("name") and lyr.get("color"):
                layer_colors[lyr["name"]] = lyr["color"]

    merged_layers = []
    for lyr_name, count in layer_counts.most_common():
        merged_layers.append({
            "name": lyr_name,
            "color": layer_colors.get(lyr_name, "#f1f5f9"),
            "entity_count": count,
            "visible": True,
        })

    total_primitives = (
        len(new_lines) + len(new_polylines) + len(new_arcs_circles) + len(new_texts) + len(new_hatches)
    )

    return {
        "unit_name": "m",
        "scale_to_m": 1.0,
        "unit_detection_reason": "Unified meters across merged multi-DWG sheets",
        "dxf_version": "Merged Plan",
        "bbox_raw": bbox_full,
        "bbox_full": bbox_full,
        "sheets": merged_sheets,
        "layers": merged_layers,
        "lines": new_lines,
        "polylines": new_polylines,
        "arcs_circles": new_arcs_circles,
        "inserts": new_inserts,
        "texts": new_texts,
        "hatches": new_hatches,
        "diagnostics": {
            "total_rendered_primitives": total_primitives,
            "layers_count": len(merged_layers),
            "merged_files_count": len(files_data),
            "merged_sheets_count": len(merged_sheets),
        },
    }

