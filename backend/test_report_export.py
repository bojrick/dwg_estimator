import base64
import io
import json
import os
import socket
import struct
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zlib

_TMP_DIR = tempfile.TemporaryDirectory(prefix="planvault_report_test_")
os.environ["STORAGE_DIR"] = _TMP_DIR.name
os.environ.pop("DATABASE_URL", None)

from openpyxl import load_workbook  # noqa: E402
from sqlmodel import Session, select  # noqa: E402
import uvicorn  # noqa: E402

from app.database import engine, init_db  # noqa: E402
from app.main import app  # noqa: E402
from app.models.schema import User  # noqa: E402
from app.services.auth import create_access_token, hash_password  # noqa: E402
from app.services.report_exporter import (  # noqa: E402
    ReportExportPayload,
    ReportLegendItem,
    ReportLineItem,
    ReportMetricItem,
    ReportSheetTab,
    ReportTableSection,
    build_boq_xlsx,
    build_takeoff_pdf,
)


def _make_valid_1x1_png() -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    raw_scanline = b"\x00\xff\x00\x00"
    idat = zlib.compress(raw_scanline)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _start_server():
    port = _free_port()
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.time() + 10.0
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=1) as resp:
                if resp.status == 200:
                    return server, f"http://127.0.0.1:{port}"
        except Exception:
            time.sleep(0.1)
    raise RuntimeError("Test server failed to start")


def _post_raw(base_url: str, path: str, body: dict, headers=None):
    data = json.dumps(body).encode("utf-8")
    h = {"Content-Type": "application/json", **(headers or {})}
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=h, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


def _ensure_user(email: str, user_id: str) -> str:
    with Session(engine) as session:
        user = session.exec(select(User).where(User.email == email)).first()
        if not user:
            p_hash, salt = hash_password("password123")
            user = User(id=user_id, email=email, password_hash=p_hash, salt=salt)
            session.add(user)
            session.commit()
            session.refresh(user)
        return create_access_token(user.id, user.email)


def _sample_payload(include_png: bool = True) -> dict:
    png_b64 = base64.b64encode(_make_valid_1x1_png()).decode("ascii") if include_png else None
    return {
        "plan_name": "1086 Mansa Tower",
        "project_name": "Mansa Residency",
        "sheet_name": "Typical Floor",
        "discipline": "Architectural",
        "currency": "₹",
        "notes": "Verified typical floor rooms and wall lengths.",
        "summary_metrics": [
            {"label": "Floor Area", "value": "722.9 m²"},
            {"label": "Masonry", "value": "87.1 m³"},
        ],
        "line_items": [
            {"category": "Masonry", "item": "AAC Block Masonry", "qty": 87.1, "unit": "m³", "rate": 4500},
            {"category": "Finishes", "item": "Vitrified Tile Flooring", "qty": 722.9, "unit": "m²", "rate": 750},
        ],
        "schedules": [
            {
                "title": "Opening Schedule",
                "headers": ["Mark", "Type", "Size", "Count"],
                "rows": [["D1", "Door", "0.90 × 2.14", 24], ["W", "Window", "1.50 × 1.79", 24]],
            }
        ],
        "material_orders": [
            {
                "title": "Material Order Quantities",
                "headers": ["Material", "Qty", "Unit"],
                "rows": [["AAC Blocks", 7200, "nos"]],
            }
        ],
        "per_sheet_tabs": [
            {
                "sheet_name": "Ground Floor",
                "line_items": [
                    {"category": "Masonry", "item": "Ground Wall", "qty": 12.0, "unit": "m³", "rate": 4500}
                ],
            }
        ],
        "legend_items": [
            {"label": "Rooms", "color": "#10b981"},
            {"label": "Walls", "color": "#f59e0b"},
            {"label": "Openings", "color": "#38bdf8"},
        ],
        "canvas_png_base64": f"data:image/png;base64,{png_b64}" if png_b64 else None,
    }


def test_build_boq_xlsx_has_tabs_and_live_formulas():
    payload = ReportExportPayload(**_sample_payload(include_png=False))
    xlsx_bytes = build_boq_xlsx(payload)
    wb = load_workbook(io.BytesIO(xlsx_bytes), data_only=False)
    assert wb.sheetnames == ["Summary", "Line Items", "Schedules", "Material Orders", "Ground Floor"]

    ws_items = wb["Line Items"]
    assert ws_items.freeze_panes == "A2"
    assert ws_items["F2"].value == "=C2*E2"
    assert ws_items["F3"].value == "=C3*E3"
    assert ws_items["F4"].value == "=SUM(F2:F3)"

    ws_sum = wb["Summary"]
    summary_formulas = [cell.value for row in ws_sum.iter_rows() for cell in row if isinstance(cell.value, str) and cell.value.startswith("=")]
    assert "='Line Items'!F4" in summary_formulas


def test_build_takeoff_pdf_embeds_png_and_boq():
    payload = ReportExportPayload(**_sample_payload(include_png=True))
    pdf_bytes = build_takeoff_pdf(payload)
    assert pdf_bytes.startswith(b"%PDF-")
    assert len(pdf_bytes) > 1500


def test_report_export_endpoints_auth_mime_and_size_cap():
    init_db()
    server, base_url = _start_server()
    try:
        token = _ensure_user("report_tester@test.com", "report-user-1")
        headers = {"Authorization": f"Bearer {token}"}
        body = _sample_payload(include_png=True)

        # Unauthenticated rejected
        s_unauth_x, _, _ = _post_raw(base_url, "/api/reports/export-xlsx", body)
        s_unauth_p, _, _ = _post_raw(base_url, "/api/reports/export-pdf", body)
        assert s_unauth_x == 401
        assert s_unauth_p == 401

        # Authenticated XLSX
        s_x, h_x, b_x = _post_raw(base_url, "/api/reports/export-xlsx", body, headers=headers)
        assert s_x == 200
        assert "spreadsheetml.sheet" in (h_x.get("Content-Type") or h_x.get("content-type", ""))
        wb = load_workbook(io.BytesIO(b_x), data_only=False)
        assert "Line Items" in wb.sheetnames

        # Authenticated PDF
        s_p, h_p, b_p = _post_raw(base_url, "/api/reports/export-pdf", body, headers=headers)
        assert s_p == 200
        assert "application/pdf" in (h_p.get("Content-Type") or h_p.get("content-type", ""))
        assert b_p.startswith(b"%PDF-")

        # Oversized PNG (> 8 MB) rejected with 413
        oversized = base64.b64encode(b"\x89PNG\r\n\x1a\n" + (b"0" * (8 * 1024 * 1024 + 64))).decode("ascii")
        bad_body = {**body, "canvas_png_base64": oversized}
        s_big, _, _ = _post_raw(base_url, "/api/reports/export-pdf", bad_body, headers=headers)
        assert s_big == 413
    finally:
        server.should_exit = True
