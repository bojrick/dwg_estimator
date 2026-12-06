import json
import os
import socket
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import MagicMock, patch

_TMP_DIR = tempfile.TemporaryDirectory(prefix="planvault_vps_opt_test_")
os.environ["STORAGE_DIR"] = _TMP_DIR.name
os.environ.pop("DATABASE_URL", None)

import ezdxf  # noqa: E402
import uvicorn  # noqa: E402
from sqlmodel import Session  # noqa: E402

from app.database import engine, init_db  # noqa: E402
from app.main import app  # noqa: E402
from app.models.schema import Plan  # noqa: E402
from app.services import storage  # noqa: E402
from app.services.structural_ai import ai_refine_detected_sheets  # noqa: E402


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _post_json(base_url: str, path: str, body: dict):
    req = urllib.request.Request(
        f"{base_url}{path}",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode("utf-8"))


def _post_multipart(base_url: str, path: str, files=None, fields=None, headers=None):
    boundary = f"----PlanVaultOptBoundary{int(time.time() * 1000)}"
    chunks = []
    for name, value in (fields or []):
        chunks.append(f"--{boundary}\r\n".encode("utf-8"))
        chunks.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8"))
        chunks.append(str(value).encode("utf-8"))
        chunks.append(b"\r\n")
    for field_name, filename, content_bytes in (files or []):
        chunks.append(f"--{boundary}\r\n".encode("utf-8"))
        chunks.append(
            f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'
            "Content-Type: application/octet-stream\r\n\r\n".encode("utf-8")
        )
        chunks.append(content_bytes)
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("utf-8"))
    body = b"".join(chunks)

    req_headers = {"Content-Type": f"multipart/form-data; boundary={boundary}", **(headers or {})}
    req = urllib.request.Request(f"{base_url}{path}", data=body, headers=req_headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode("utf-8"))


def test_storage_json_gzip_and_legacy_backwards_compatibility(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "CLOUD_FALLBACK_DIR", tmp_path)
    monkeypatch.setenv("R2_BUCKET", "")
    monkeypatch.setenv("R2_ACCESS_KEY_ID", "")
    monkeypatch.setenv("R2_SECRET_ACCESS_KEY", "")

    payload = {"unit_name": "m", "lines": [{"start": [0, 0], "end": [10, 5]}]}
    gz_key = storage.put_json_object("plans/plan_1/parsed.json", payload)
    assert gz_key == "plans/plan_1/parsed.json.gz"

    stored_bytes = (tmp_path / "plans" / "plan_1" / "parsed.json.gz").read_bytes()
    assert stored_bytes[:2] == b"\x1f\x8b"
    assert storage.get_json_object(gz_key) == payload

    # Legacy uncompressed .json still loads transparently
    legacy_key = "plans/plan_1/legacy.json"
    storage.put_object(legacy_key, json.dumps(payload).encode("utf-8"), content_type="application/json")
    assert storage.get_json_object(legacy_key) == payload


def test_preview_token_save_avoids_reparse_and_deduplicates_keys():
    init_db()
    with tempfile.TemporaryDirectory() as td:
        dxf_path = Path(td) / "sample_opt.dxf"
        doc = ezdxf.new("R2010")
        msp = doc.modelspace()
        msp.add_line((0, 0), (10, 0))
        msp.add_line((10, 0), (10, 8))
        msp.add_text("GROUND FLOOR PLAN", dxfattribs={"height": 0.4}).set_placement((2, 4))
        doc.saveas(str(dxf_path))
        dxf_bytes = dxf_path.read_bytes()

    port = _free_port()
    base_url = f"http://127.0.0.1:{port}"
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    t = threading.Thread(target=server.run, daemon=True)
    t.start()
    try:
        for _ in range(40):
            try:
                with urllib.request.urlopen(f"{base_url}/api/health", timeout=1):
                    break
            except Exception:
                time.sleep(0.1)

        email = f"opt_{os.getpid()}@example.com"
        sc, su = _post_json(base_url, "/api/auth/signup", {"email": email, "password": "password123"})
        if sc != 200:
            sc, su = _post_json(base_url, "/api/auth/signin", {"email": email, "password": "password123"})
        assert sc == 200
        headers = {"Authorization": f"Bearer {su['access_token']}"}

        prev_sc, prev_data = _post_multipart(
            base_url,
            "/api/plans/preview-guest",
            files=[("dwg_file", "sample_opt.dxf", dxf_bytes)],
        )
        assert prev_sc == 200
        preview_token = prev_data.get("preview_token")
        assert preview_token

        sheets = prev_data["sheets"] or [
            {
                "id": "sheet_1",
                "name": "Ground Floor",
                "bbox": {"min_x": 0, "min_y": 0, "max_x": 10, "max_y": 8, "width": 10, "height": 8},
            }
        ]
        with patch("app.routers.plans.ensure_dxf", side_effect=AssertionError("should not re-run ensure_dxf")):
            save_sc, saved = _post_multipart(
                base_url,
                "/api/plans",
                fields=[
                    ("name", "Token Saved Plan"),
                    ("discipline", "architectural"),
                    ("sheets_json", json.dumps(sheets)),
                    ("active_sheet_id", sheets[0]["id"]),
                    ("preview_token", preview_token),
                ],
                headers=headers,
            )
        assert save_sc == 200, saved
        assert saved["raw"] is not None
        assert saved["fullRaw"] is None

        plan_id = saved["plan"]["id"]
        with Session(engine) as session:
            db_plan = session.get(Plan, plan_id)
            assert db_plan is not None
            assert db_plan.parsed_json_key == db_plan.full_parsed_json_key
            assert db_plan.parsed_json_key.endswith(".json.gz")

        bad_sc, bad_body = _post_multipart(
            base_url,
            "/api/plans",
            fields=[("name", "Bad Token"), ("preview_token", "0" * 32)],
            headers=headers,
        )
        assert bad_sc == 400
        assert "expired" in bad_body["detail"].lower()
    finally:
        server.should_exit = True
        t.join(timeout=5)


def test_ai_clean_sheets_chunks_by_12_and_returns_error_reason():
    sheets = [
        {
            "id": f"s_{i}",
            "name": f"SHEET {i}",
            "layer": "SHTMU",
            "bbox": {"min_x": 0, "min_y": 0, "max_x": 50, "max_y": 40, "width": 50, "height": 40},
            "texts": [f"FLOOR PLAN {i}"],
        }
        for i in range(25)
    ]

    def _fake_urlopen(req, timeout=60):
        assert timeout == 60
        body = json.loads(req.data.decode("utf-8"))
        user_payload = json.loads(body["messages"][1]["content"])
        chunk_sheets = user_payload["sheets"]
        assert len(chunk_sheets) <= 12
        resp_json = {
            "sheets": [
                {
                    "id": s["id"],
                    "keep": True,
                    "reason": "Main plan",
                    "name": f"Clean {s['id']}",
                    "sheet_number": "",
                    "category": "floor_plan",
                    "view_type": "floor_plan",
                    "description": "Floor plan",
                }
                for s in chunk_sheets
            ]
        }
        mock_resp = MagicMock()
        mock_resp.read.return_value = json.dumps(
            {
                "choices": [{"message": {"content": json.dumps(resp_json)}}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150},
            }
        ).encode("utf-8")
        mock_resp.__enter__.return_value = mock_resp
        mock_resp.__exit__.return_value = False
        return mock_resp

    with patch.dict(os.environ, {"DEEPINFRA_API": "test-key"}):
        with patch("urllib.request.urlopen", side_effect=_fake_urlopen) as mock_open:
            res = ai_refine_detected_sheets(None, sheets, filename="many.dwg")
            assert mock_open.call_count == 3
    assert res["source"] == "ai"
    assert res["error_reason"] is None
    assert len(res["sheets"]) == 25

    with patch.dict(os.environ, {"DEEPINFRA_API": "", "DEEPINFRA_API_KEY": ""}):
        res_nokey = ai_refine_detected_sheets(None, sheets[:2], filename="nokey.dwg")
    assert res_nokey["source"] == "fallback"
    assert "DEEPINFRA_API" in (res_nokey["error_reason"] or "")

    with patch.dict(os.environ, {"DEEPINFRA_API": "test-key"}):
        with patch("urllib.request.urlopen", side_effect=socket.timeout("timed out")):
            res_timeout = ai_refine_detected_sheets(None, sheets[:2], filename="timeout.dwg")
    assert res_timeout["source"] == "fallback"
    assert "timed out" in (res_timeout["error_reason"] or "").lower()


def test_compiled_block_template_cache_parity_and_lod():
    from app.services.dxf_parser import build_preview_lod_raw, extract_dxf_raw_entities

    with tempfile.TemporaryDirectory() as td:
        dxf_path = Path(td) / "nested_blocks.dxf"
        doc = ezdxf.new("R2010")
        doc.layers.add("WALL", color=1)
        doc.layers.add("FURN", color=3)

        child = doc.blocks.new("CHAIR")
        child.add_line((0, 0), (1, 0), dxfattribs={"layer": "0", "color": 0})  # BYBLOCK + layer 0
        child.add_circle((0.5, 0.5), 0.25, dxfattribs={"layer": "FURN", "color": 256})  # BYLAYER on FURN

        parent = doc.blocks.new("ROOM_MOD")
        parent.add_blockref("CHAIR", (2, 3), dxfattribs={"layer": "WALL", "color": 0, "rotation": 90})
        parent.add_line((0, 0), (5, 0), dxfattribs={"layer": "WALL", "color": 256})
        parent.add_arc((2, 2), 1.0, 0, 90, dxfattribs={"layer": "0", "color": 2})

        msp = doc.modelspace()
        msp.add_blockref("ROOM_MOD", (10, 20), dxfattribs={"layer": "WALL", "color": 4, "xscale": 1.0, "yscale": 1.0})
        # Non-uniform scale with arc -> must fall back to virtual_entities cleanly without crashing
        msp.add_blockref("ROOM_MOD", (30, 20), dxfattribs={"layer": "WALL", "xscale": 2.0, "yscale": 1.0})
        doc.saveas(str(dxf_path))

        raw = extract_dxf_raw_entities(dxf_path)
        assert len(raw["lines"]) >= 4
        # 1st ROOM_MOD (uniform 1:1) yields 1 CIRCLE + 1 ARC; 2nd ROOM_MOD (2:1 scale) converts curved shapes to ELLIPSE polylines
        assert len(raw["arcs_circles"]) == 2
        assert any(p.get("source") in ("ellipse", "block") for p in raw["polylines"])
        # Nested child line on layer "0" inside FURN/WALL resolved to WALL and inherited parent color
        wall_lines = [ln for ln in raw["lines"] if ln["layer"] == "WALL"]
        assert len(wall_lines) >= 2

    # LOD thinning test (>90k primitives drops hatches and thins block micro-details)
    huge_raw = {
        "unit_name": "m",
        "scale_to_m": 1.0,
        "sheets": [{"id": "s1", "name": "Sheet 1", "bbox": {"min_x": 0, "min_y": 0, "max_x": 50, "max_y": 50, "width": 50, "height": 50}}],
        "layers": [],
        "lines": [{"layer": "FURN", "role": "unclassified", "start": [0, 0], "end": [0.02, 0], "source": "block"} for _ in range(95_000)]
        + [{"layer": "WALL", "role": "wall", "start": [0, 0], "end": [10, 0]}],
        "polylines": [],
        "arcs_circles": [],
        "texts": [{"layer": "TEXT", "role": "text", "text": "ROOM", "x": 1, "y": 1, "height": 0.3}],
        "hatches": [{"layer": "WALL", "role": "wall", "points": [[0, 0], [1, 0], [1, 1]]} for _ in range(500)],
        "inserts": [],
        "tables": [],
    }
    lod = build_preview_lod_raw(huge_raw, max_primitives=90_000)
    assert lod["is_preview_lod"] is True
    assert len(lod["hatches"]) == 0
    assert len(lod["texts"]) == 1
    assert any(ln["role"] == "wall" for ln in lod["lines"])
    assert lod["preview_lod_stats"]["preview_primitives"] < 10_000


def test_async_cad_job_flow_and_slim_plan_list():
    init_db()
    with tempfile.TemporaryDirectory() as td:
        dxf_path = Path(td) / "async_sample.dxf"
        doc = ezdxf.new("R2010")
        msp = doc.modelspace()
        msp.add_line((0, 0), (12, 0))
        msp.add_line((12, 0), (12, 10))
        msp.add_text("FIRST FLOOR PLAN", dxfattribs={"height": 0.4}).set_placement((3, 5))
        doc.saveas(str(dxf_path))
        dxf_bytes = dxf_path.read_bytes()

    port = _free_port()
    base_url = f"http://127.0.0.1:{port}"
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    t = threading.Thread(target=server.run, daemon=True)
    t.start()
    try:
        for _ in range(40):
            try:
                with urllib.request.urlopen(f"{base_url}/api/health", timeout=1):
                    break
            except Exception:
                time.sleep(0.1)

        email = f"async_{os.getpid()}@example.com"
        sc, su = _post_json(base_url, "/api/auth/signup", {"email": email, "password": "password123"})
        if sc != 200:
            sc, su = _post_json(base_url, "/api/auth/signin", {"email": email, "password": "password123"})
        assert sc == 200
        headers = {"Authorization": f"Bearer {su['access_token']}"}

        # 1. Async preview -> 202
        sc, accepted = _post_multipart(
            base_url,
            "/api/plans/preview-guest?async_job=1",
            files=[("dwg_file", "async_sample.dxf", dxf_bytes)],
        )
        assert sc == 202, accepted
        job_id = accepted["job_id"]

        # 2. Poll job status until done
        status_obj = None
        for _ in range(100):
            with urllib.request.urlopen(f"{base_url}/api/plans/jobs/{job_id}", timeout=5) as resp:
                status_obj = json.loads(resp.read().decode("utf-8"))
            if status_obj["status"] in ("done", "error"):
                break
            time.sleep(0.15)
        assert status_obj and status_obj["status"] == "done", status_obj

        # 3. Fetch gzipped result stream
        req_res = urllib.request.Request(
            f"{base_url}/api/plans/jobs/{job_id}/result",
            headers={"Accept-Encoding": "gzip"},
        )
        with urllib.request.urlopen(req_res, timeout=10) as resp:
            assert resp.headers.get("Content-Encoding") == "gzip"
            import gzip as _gzip
            preview_payload = json.loads(_gzip.decompress(resp.read()).decode("utf-8"))
        preview_token = preview_payload["preview_token"]
        assert preview_token

        # 4. Async save with preview_token -> 202 -> poll -> result
        sheets = preview_payload["sheets"] or [
            {"id": "s1", "name": "First Floor", "bbox": {"min_x": 0, "min_y": 0, "max_x": 12, "max_y": 10, "width": 12, "height": 10}}
        ]
        sc, save_acc = _post_multipart(
            base_url,
            "/api/plans?async_job=1",
            fields=[
                ("name", "Async Saved Plan"),
                ("discipline", "architectural"),
                ("sheets_json", json.dumps(sheets)),
                ("active_sheet_id", sheets[0]["id"]),
                ("preview_token", preview_token),
            ],
            headers=headers,
        )
        assert sc == 202, save_acc
        save_job = save_acc["job_id"]
        save_st = None
        for _ in range(80):
            with urllib.request.urlopen(f"{base_url}/api/plans/jobs/{save_job}", timeout=5) as resp:
                save_st = json.loads(resp.read().decode("utf-8"))
            if save_st["status"] in ("done", "error"):
                break
            time.sleep(0.1)
        assert save_st and save_st["status"] == "done", save_st

        with urllib.request.urlopen(f"{base_url}/api/plans/jobs/{save_job}/result", timeout=10) as resp:
            saved_payload = json.loads(resp.read().decode("utf-8"))
        plan_id = saved_payload["plan"]["id"]

        # 5. Zero-copy GET /api/plans/{id}
        req_get = urllib.request.Request(f"{base_url}/api/plans/{plan_id}", headers=headers)
        with urllib.request.urlopen(req_get, timeout=10) as resp:
            fetched = json.loads(resp.read().decode("utf-8"))
        assert fetched["plan"]["id"] == plan_id
        assert len(fetched["raw"]["lines"]) >= 2

        # 6. Slim GET /api/plans card list omits heavy blobs
        req_list = urllib.request.Request(f"{base_url}/api/plans", headers=headers)
        with urllib.request.urlopen(req_list, timeout=10) as resp:
            listed = json.loads(resp.read().decode("utf-8"))
        assert len(listed["plans"]) >= 1
        card = next(p for p in listed["plans"] if p["id"] == plan_id)
        assert card["name"] == "Async Saved Plan"
        assert "structural_estimate" not in card
        assert "measurements" not in card
    finally:
        server.should_exit = True
        t.join(timeout=5)

