import io
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from typing import Any, Dict, List, Optional, Tuple

from PIL import Image

from app.services.storage import put_object

RASTER_EXTENSIONS = {".pdf", ".png", ".jpg", ".jpeg"}

_SWIFT_PDF_RENDER_SCRIPT = r'''
import Foundation
import PDFKit
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
guard args.count >= 5,
      let doc = PDFDocument(url: URL(fileURLWithPath: args[1])),
      let maxPages = Int(args[3]),
      let dpi = Double(args[4]) else {
    exit(2)
}

let outDir = URL(fileURLWithPath: args[2], isDirectory: true)
let count = min(doc.pageCount, maxPages)
let scale = CGFloat(dpi / 72.0)
let colorSpace = CGColorSpaceCreateDeviceRGB()

for idx in 0..<count {
    guard let page = doc.page(at: idx) else { continue }
    let bounds = page.bounds(for: .mediaBox)
    let w = max(1, Int(ceil(bounds.width * scale)))
    let h = max(1, Int(ceil(bounds.height * scale)))
    guard let ctx = CGContext(
        data: nil,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: w * 4,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        exit(3)
    }
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.scaleBy(x: scale, y: scale)
    ctx.translateBy(x: -bounds.origin.x, y: -bounds.origin.y)
    page.draw(with: .mediaBox, to: ctx)
    guard let cgImg = ctx.makeImage() else { exit(4) }
    let outUrl = outDir.appendingPathComponent("page_\(idx + 1).png")
    guard let dest = CGImageDestinationCreateWithURL(outUrl as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        exit(5)
    }
    CGImageDestinationAddImage(dest, cgImg, nil)
    if !CGImageDestinationFinalize(dest) { exit(6) }
}
'''


def is_raster_filename(filename: Optional[str]) -> bool:
    if not filename:
        return False
    return Path(filename).suffix.lower() in RASTER_EXTENSIONS


def _render_pdf_pages_to_pngs(
    file_bytes: bytes,
    max_pages: int = 20,
    dpi: int = 150,
) -> List[Tuple[bytes, int, int]]:
    try:
        import fitz  # PyMuPDF

        doc = fitz.open(stream=file_bytes, filetype="pdf")
        try:
            page_count = min(len(doc), max_pages)
            if page_count == 0:
                raise ValueError("Uploaded PDF contains no pages")
            zoom = dpi / 72.0
            mat = fitz.Matrix(zoom, zoom)
            rendered: List[Tuple[bytes, int, int]] = []
            for idx in range(page_count):
                page = doc.load_page(idx)
                pix = page.get_pixmap(matrix=mat, alpha=False)
                rendered.append((pix.tobytes("png"), int(pix.width), int(pix.height)))
            return rendered
        finally:
            doc.close()
    except ImportError:
        pass

    if sys.platform == "darwin" and shutil.which("swift"):
        with tempfile.TemporaryDirectory(prefix="planvault_pdf_") as tmp_dir:
            tmp_path = Path(tmp_dir)
            in_pdf = tmp_path / "input.pdf"
            out_dir = tmp_path / "pages"
            out_dir.mkdir(parents=True, exist_ok=True)
            in_pdf.write_bytes(file_bytes)
            subprocess.run(
                ["swift", "-", str(in_pdf), str(out_dir), str(max_pages), str(dpi)],
                input=_SWIFT_PDF_RENDER_SCRIPT,
                text=True,
                capture_output=True,
                check=True,
                timeout=60,
            )
            page_files = sorted(
                out_dir.glob("page_*.png"),
                key=lambda p: int(p.stem.split("_")[1]),
            )
            if not page_files:
                raise ValueError("Uploaded PDF contains no pages")
            rendered = []
            for pf in page_files:
                png_bytes = pf.read_bytes()
                with Image.open(io.BytesIO(png_bytes)) as im:
                    w, h = im.size
                rendered.append((png_bytes, int(w), int(h)))
            return rendered

    raise RuntimeError("PDF rendering requires PyMuPDF (pip install pymupdf)")


def build_raster_sheet_payload(
    full_raw: Dict[str, Any],
    sheet_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Builds the lightweight cleaned_parsed payload for a single raster sheet."""
    sheets = full_raw.get("sheets") or []
    active = None
    if sheet_id:
        for s in sheets:
            if s.get("id") == sheet_id:
                active = s
                break
    if active is None and sheets:
        active = sheets[0]

    if active is None:
        bbox = {"min_x": 0.0, "min_y": 0.0, "max_x": 100.0, "max_y": 100.0, "width": 100.0, "height": 100.0}
        return {
            "source_kind": "raster",
            "unit_name": "px",
            "scale_to_m": 1.0,
            "is_calibrated": False,
            "sheets": [],
            "active_sheet": None,
            "bbox_raw": bbox,
            "bbox_full": bbox,
            "width_px": 100,
            "height_px": 100,
            "image_url": "",
            "layers": [],
            "lines": [],
            "polylines": [],
            "arcs_circles": [],
            "texts": [],
            "hatches": [],
        }

    is_calibrated = bool(active.get("is_calibrated", False))
    scale_to_m = float(active.get("scale_to_m") or 1.0)
    bbox = active["bbox"]
    return {
        "source_kind": "raster",
        "unit_name": "m" if is_calibrated else "px",
        "scale_to_m": scale_to_m,
        "is_calibrated": is_calibrated,
        "sheets": sheets,
        "active_sheet": active,
        "bbox_raw": bbox,
        "bbox_full": bbox,
        "width_px": int(active["width_px"]),
        "height_px": int(active["height_px"]),
        "image_url": active["image_url"],
        "layers": [],
        "lines": [],
        "polylines": [],
        "arcs_circles": [],
        "texts": [],
        "hatches": [],
    }


def ingest_raster_blueprint(
    file_bytes: bytes,
    filename: str,
    plan_id: int,
    max_pages: int = 20,
    dpi: int = 150,
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """
    Renders a standalone PDF (up to max_pages at dpi) or raster image (PNG/JPG) into
    PNG page objects stored via storage.put_object, returning (full_raw, active_cleaned_raw).
    """
    ext = Path(filename).suffix.lower()
    sheets: List[Dict[str, Any]] = []

    if ext == ".pdf":
        pages = _render_pdf_pages_to_pngs(file_bytes, max_pages=max_pages, dpi=dpi)
        for idx, (png_bytes, w, h) in enumerate(pages):
            sheet_id = f"page_{idx + 1}"
            image_key = put_object(
                f"plans/plan_{plan_id}/raster_{sheet_id}.png",
                png_bytes,
                content_type="image/png",
            )
            sheets.append(
                {
                    "id": sheet_id,
                    "name": f"Page {idx + 1}",
                    "bbox": {
                        "min_x": 0.0,
                        "min_y": 0.0,
                        "max_x": float(w),
                        "max_y": float(h),
                        "width": float(w),
                        "height": float(h),
                    },
                    "width_px": w,
                    "height_px": h,
                    "image_key": image_key,
                    "image_url": f"/api/plans/{plan_id}/raster/{sheet_id}",
                    "scale_to_m": 1.0,
                    "is_calibrated": False,
                }
            )
    elif ext in {".png", ".jpg", ".jpeg"}:
        img = Image.open(io.BytesIO(file_bytes))
        if img.mode not in ("RGB", "RGBA"):
            img = img.convert("RGB")
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        png_bytes = buf.getvalue()
        w, h = img.size
        sheet_id = "page_1"
        image_key = put_object(
            f"plans/plan_{plan_id}/raster_{sheet_id}.png",
            png_bytes,
            content_type="image/png",
        )
        sheets.append(
            {
                "id": sheet_id,
                "name": Path(filename).stem or "Blueprint Image",
                "bbox": {
                    "min_x": 0.0,
                    "min_y": 0.0,
                    "max_x": float(w),
                    "max_y": float(h),
                    "width": float(w),
                    "height": float(h),
                },
                "width_px": int(w),
                "height_px": int(h),
                "image_key": image_key,
                "image_url": f"/api/plans/{plan_id}/raster/{sheet_id}",
                "scale_to_m": 1.0,
                "is_calibrated": False,
            }
        )
    else:
        raise ValueError(f"Unsupported raster file type: {ext}")

    full_raw: Dict[str, Any] = {
        "source_kind": "raster",
        "unit_name": "px",
        "scale_to_m": 1.0,
        "is_calibrated": False,
        "sheets": sheets,
        "active_sheet": sheets[0],
        "bbox_raw": sheets[0]["bbox"],
        "bbox_full": sheets[0]["bbox"],
        "width_px": sheets[0]["width_px"],
        "height_px": sheets[0]["height_px"],
        "image_url": sheets[0]["image_url"],
        "layers": [],
        "lines": [],
        "polylines": [],
        "arcs_circles": [],
        "texts": [],
        "hatches": [],
    }
    cleaned_raw = build_raster_sheet_payload(full_raw, sheets[0]["id"])
    return full_raw, cleaned_raw
