import io
import json
import os
import socket
import tempfile
import threading
import time
import urllib.error
import urllib.request

from PIL import Image
from reportlab.pdfgen import canvas as rl_canvas

_TMP_DIR = tempfile.TemporaryDirectory(prefix="planvault_raster_test_")
os.environ["STORAGE_DIR"] = _TMP_DIR.name
os.environ.pop("DATABASE_URL", None)

from sqlmodel import Session, select  # noqa: E402
import uvicorn  # noqa: E402

from app.database import engine, init_db  # noqa: E402
from app.main import app  # noqa: E402
from app.models.schema import User  # noqa: E402
from app.services.auth import create_access_token, hash_password  # noqa: E402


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


def _multipart_upload(base_url: str, filename: str, content: bytes, content_type: str, headers=None):
    boundary = "----PlanVaultTestBoundary12345"
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="dwg_file"; filename="{filename}"\r\n'
        f"Content-Type: {content_type}\r\n\r\n"
    ).encode("utf-8") + content + f"\r\n--{boundary}--\r\n".encode("utf-8")

    req_headers = dict(headers or {})
    req_headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
    req = urllib.request.Request(f"{base_url}/api/plans", data=body, headers=req_headers, method="POST")
    with urllib.request.urlopen(req, timeout=15) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


def _json_req(base_url: str, path: str, method: str = "GET", headers=None, body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    h = dict(headers or {})
    if body is not None:
        h["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def _make_png_bytes(w: int = 320, h: int = 240) -> bytes:
    img = Image.new("RGB", (w, h), color=(240, 240, 240))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_2page_pdf_bytes() -> bytes:
    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(400, 300))
    c.drawString(50, 200, "Page 1 Floor Plan")
    c.showPage()
    c.drawString(50, 200, "Page 2 Section")
    c.showPage()
    c.save()
    return buf.getvalue()


def test_raster_png_and_pdf_upload_serve_and_calibrate():
    init_db()
    server, base_url = _start_server()
    try:
        token_a = _ensure_user("raster_a@test.com", "raster-user-a")
        token_b = _ensure_user("raster_b@test.com", "raster-user-b")
        headers_a = {"Authorization": f"Bearer {token_a}"}
        headers_b = {"Authorization": f"Bearer {token_b}"}

        # 1. PNG blueprint upload
        status, png_payload = _multipart_upload(
            base_url, "blueprint.png", _make_png_bytes(400, 300), "image/png", headers=headers_a
        )
        assert status == 200
        assert png_payload["raw"]["source_kind"] == "raster"
        assert png_payload["raw"]["is_calibrated"] is False
        assert png_payload["raw"]["width_px"] == 400
        assert png_payload["raw"]["height_px"] == 300
        png_plan_id = png_payload["plan"]["id"]
        share_tok = png_payload["plan"]["share_token"]

        # Serve PNG: unauthenticated rejected, wrong user rejected, owner & share_token allowed
        s_unauth, _ = _json_req(base_url, f"/api/plans/{png_plan_id}/raster/page_1")
        assert s_unauth == 401
        s_other, _ = _json_req(base_url, f"/api/plans/{png_plan_id}/raster/page_1", headers=headers_b)
        assert s_other == 404
        s_owner, img_bytes = _json_req(base_url, f"/api/plans/{png_plan_id}/raster/page_1", headers=headers_a)
        assert s_owner == 200
        assert img_bytes[:8] == b"\x89PNG\r\n\x1a\n"
        s_share, share_bytes = _json_req(
            base_url, f"/api/plans/{png_plan_id}/raster/page_1?share_token={share_tok}"
        )
        assert s_share == 200
        assert share_bytes[:8] == b"\x89PNG\r\n\x1a\n"

        # 2. Multi-page PDF blueprint upload -> 2 selectable sheets
        status, pdf_payload = _multipart_upload(
            base_url, "arch_set.pdf", _make_2page_pdf_bytes(), "application/pdf", headers=headers_a
        )
        assert status == 200
        pdf_plan_id = pdf_payload["plan"]["id"]
        sheets = pdf_payload["plan"]["sheets"]
        assert len(sheets) == 2
        assert sheets[0]["id"] == "page_1"
        assert sheets[1]["id"] == "page_2"

        # Calibrate page_1 only
        s_cal, cal_raw = _json_req(
            base_url,
            f"/api/plans/{pdf_plan_id}",
            method="PATCH",
            headers=headers_a,
            body={"active_sheet_id": "page_1", "scale_to_m": 0.005, "apply_scale_all_sheets": False},
        )
        assert s_cal == 200
        cal_data = json.loads(cal_raw.decode("utf-8"))
        assert cal_data["raw"]["is_calibrated"] is True
        assert cal_data["raw"]["scale_to_m"] == 0.005
        assert cal_data["plan"]["sheets"][1]["is_calibrated"] is False

        # Calibrate all sheets
        s_all, all_raw = _json_req(
            base_url,
            f"/api/plans/{pdf_plan_id}",
            method="PATCH",
            headers=headers_a,
            body={"active_sheet_id": "page_2", "scale_to_m": 0.012, "apply_scale_all_sheets": True},
        )
        assert s_all == 200
        all_data = json.loads(all_raw.decode("utf-8"))
        assert all_data["raw"]["active_sheet"]["id"] == "page_2"
        assert all_data["raw"]["scale_to_m"] == 0.012
        assert all(sh["is_calibrated"] is True and sh["scale_to_m"] == 0.012 for sh in all_data["plan"]["sheets"])
    finally:
        server.should_exit = True
