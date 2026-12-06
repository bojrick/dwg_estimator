import json
import os
import socket
import tempfile
import threading
import time
import urllib.error
import urllib.request

_TMP_DIR = tempfile.TemporaryDirectory(prefix="planvault_preset_test_")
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


def _req(base_url: str, path: str, method: str = "GET", headers=None, body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    h = dict(headers or {})
    if body is not None:
        h["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw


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


def test_rate_presets_crud_upsert_default_and_ownership():
    init_db()
    server, base_url = _start_server()
    try:
        token_a = _ensure_user("preset_a@test.com", "preset-user-a")
        token_b = _ensure_user("preset_b@test.com", "preset-user-b")
        headers_a = {"Authorization": f"Bearer {token_a}"}
        headers_b = {"Authorization": f"Bearer {token_b}"}

        # Unauthenticated access rejected
        status, _ = _req(base_url, "/api/rate-presets")
        assert status == 401

        # Create first default preset for architectural
        status, data1 = _req(
            base_url,
            "/api/rate-presets",
            method="POST",
            headers=headers_a,
            body={
                "discipline": "architectural",
                "name": "Mumbai 2026",
                "rates": {"masonryRatePerM3": 4800, "currency": "₹"},
                "is_default": True,
            },
        )
        assert status == 200
        p1 = data1["preset"]
        assert p1["name"] == "Mumbai 2026"
        assert p1["is_default"] is True
        assert p1["rates"]["masonryRatePerM3"] == 4800

        # Create second preset as default -> clears p1.is_default
        status, data2 = _req(
            base_url,
            "/api/rate-presets",
            method="POST",
            headers=headers_a,
            body={
                "discipline": "architectural",
                "name": "Pune Spec",
                "rates": {"masonryRatePerM3": 4400},
                "is_default": True,
            },
        )
        assert status == 200
        p2 = data2["preset"]
        assert p2["is_default"] is True

        # Case-insensitive upsert updates existing Mumbai 2026 without duplicating
        status, data_up = _req(
            base_url,
            "/api/rate-presets",
            method="POST",
            headers=headers_a,
            body={
                "discipline": "architectural",
                "name": "mumbai 2026",
                "rates": {"masonryRatePerM3": 5100},
                "is_default": False,
            },
        )
        assert status == 200
        assert data_up["preset"]["id"] == p1["id"]
        assert data_up["preset"]["rates"]["masonryRatePerM3"] == 5100

        # Create structural preset to verify independent per-discipline defaults
        status, _ = _req(
            base_url,
            "/api/rate-presets",
            method="POST",
            headers=headers_a,
            body={
                "discipline": "structural",
                "name": "Fe500D M25",
                "rates": {"steelRatePerKg": 72},
                "is_default": True,
            },
        )
        assert status == 200

        status, listed_arch = _req(
            base_url, "/api/rate-presets?discipline=architectural", headers=headers_a
        )
        assert status == 200
        arch_presets = listed_arch["presets"]
        assert len(arch_presets) == 2
        assert arch_presets[0]["id"] == p2["id"]
        assert arch_presets[0]["is_default"] is True
        assert arch_presets[1]["is_default"] is False

        # User B sees empty list and gets 404 on User A's preset
        _, b_list = _req(base_url, "/api/rate-presets", headers=headers_b)
        assert b_list["presets"] == []
        s_patch_b, _ = _req(
            base_url,
            f"/api/rate-presets/{p1['id']}",
            method="PATCH",
            headers=headers_b,
            body={"name": "Stolen"},
        )
        assert s_patch_b == 404
        s_del_b, _ = _req(
            base_url, f"/api/rate-presets/{p1['id']}", method="DELETE", headers=headers_b
        )
        assert s_del_b == 404

        # Rename & set default via PATCH
        status, patched = _req(
            base_url,
            f"/api/rate-presets/{p1['id']}",
            method="PATCH",
            headers=headers_a,
            body={"name": "Mumbai Revised", "is_default": True},
        )
        assert status == 200
        assert patched["preset"]["name"] == "Mumbai Revised"
        assert patched["preset"]["is_default"] is True

        # Delete preset
        status, deleted = _req(
            base_url, f"/api/rate-presets/{p2['id']}", method="DELETE", headers=headers_a
        )
        assert status == 200
        assert deleted["deleted"] is True
        _, remaining = _req(
            base_url, "/api/rate-presets?discipline=architectural", headers=headers_a
        )
        assert [p["id"] for p in remaining["presets"]] == [p1["id"]]
    finally:
        server.should_exit = True
