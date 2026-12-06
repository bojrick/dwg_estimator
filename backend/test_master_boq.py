import json
import os
import socket
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

_TMP_DIR = tempfile.TemporaryDirectory(prefix="planvault_master_boq_test_")
os.environ["STORAGE_DIR"] = _TMP_DIR.name
os.environ.pop("DATABASE_URL", None)

from sqlmodel import Session, select  # noqa: E402
import uvicorn  # noqa: E402

from app.database import engine, init_db  # noqa: E402
from app.main import app  # noqa: E402
from app.models.schema import Plan, User  # noqa: E402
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


def _get(base_url: str, path: str, headers=None):
    req = urllib.request.Request(f"{base_url}{path}", headers=dict(headers or {}), method="GET")
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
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


def test_master_boq_aggregation_auth_and_isolation():
    init_db()
    server, base_url = _start_server()
    try:
        token_a = _ensure_user("boq_a@test.com", "boq-user-a")
        token_b = _ensure_user("boq_b@test.com", "boq-user-b")
        headers_a = {"Authorization": f"Bearer {token_a}"}

        project_name = "Tower Alpha"
        encoded_proj = urllib.parse.quote(project_name)

        # 1. Unauthenticated request returns 401
        status, _ = _get(base_url, f"/api/projects/{encoded_proj}/master-boq")
        assert status == 401

        with Session(engine) as session:
            # Plan 1: Architectural with multi-sheet by_sheet
            p_arch = Plan(
                user_id="boq-user-a",
                name="Arch Working Plan",
                project_name=project_name,
                discipline="architectural",
                structural_estimate_json=json.dumps({
                    "_disciplines": {
                        "architectural_estimate": {
                            "parameters": {"currency": "₹"},
                            "updatedAt": "2026-12-05T10:00:00Z",
                            "by_sheet": {
                                "s1": {"sheetName": "Ground Floor", "summary": {"totalCost": 150000}},
                                "s2": {"sheetName": "Typical Floor", "summary": {"totalCost": 250000}},
                            },
                        }
                    }
                }),
            )
            # Plan 2: Single plan estimated in both Electrical and Plumbing
            p_mep = Plan(
                user_id="boq-user-a",
                name="MEP Combined Plan",
                project_name=project_name,
                discipline="electrical",
                structural_estimate_json=json.dumps({
                    "_disciplines": {
                        "electrical_estimate": {
                            "parameters": {"currency": "₹"},
                            "summary": {"totalCost": 80000},
                            "sheetName": "Lighting Layout",
                        },
                        "plumbing_estimate": {
                            "parameters": {"currency": "$"},
                            "by_sheet": {
                                "p1": {"sheetName": "Water Supply", "summary": {"totalCost": 1200}},
                            },
                        },
                    }
                }),
            )
            # Plan 3: Structural plan with versions[-1].totalCost
            p_str = Plan(
                user_id="boq-user-a",
                name="Foundation & Columns",
                project_name=project_name,
                discipline="structural",
                structural_estimate_json=json.dumps({
                    "parameters": {"currency": "₹"},
                    "sheetName": "Footing Layout",
                    "definedMembers": [{"id": "C1"}],
                    "versions": [
                        {"versionNumber": 1, "totalCost": 400000, "createdAt": "2026-12-04T09:00:00Z"},
                        {"versionNumber": 2, "totalCost": 520000, "createdAt": "2026-12-05T09:00:00Z"},
                    ],
                }),
            )
            # Plan 4: Unestimated Fire plan
            p_fire = Plan(
                user_id="boq-user-a",
                name="Fire Protection Plan",
                project_name=project_name,
                discipline="fire",
                structural_estimate_json="{}",
            )
            # Plan 5: Other user's plan in same project name (must be isolated)
            p_other = Plan(
                user_id="boq-user-b",
                name="Other User Plan",
                project_name=project_name,
                discipline="architectural",
                structural_estimate_json=json.dumps({
                    "_disciplines": {
                        "architectural_estimate": {
                            "parameters": {"currency": "₹"},
                            "summary": {"totalCost": 999999},
                        }
                    }
                }),
            )
            session.add_all([p_arch, p_mep, p_str, p_fire, p_other])
            session.commit()

        status, body = _get(base_url, f"/api/projects/{encoded_proj}/master-boq", headers=headers_a)
        assert status == 200
        assert body["project_name"] == project_name
        assert body["total_plans"] == 4
        assert body["estimated_plans"] == 3

        rows = body["rows"]
        # Arch (1) + MEP Elec & Plumb (2) + Str (1) + Fire unestimated (1) = 5 rows
        assert len(rows) == 5
        assert all(r["plan_name"] != "Other User Plan" for r in rows)

        by_key = {(r["plan_name"], r["discipline"]): r for r in rows}

        arch_row = by_key[("Arch Working Plan", "architectural")]
        assert arch_row["is_estimated"] is True
        assert arch_row["total_cost"] == 400000.0
        assert arch_row["sheet_count"] == 2
        assert len(arch_row["sheet_breakdown"]) == 2

        elec_row = by_key[("MEP Combined Plan", "electrical")]
        plumb_row = by_key[("MEP Combined Plan", "plumbing")]
        assert elec_row["total_cost"] == 80000.0
        assert elec_row["currency"] == "₹"
        assert plumb_row["total_cost"] == 1200.0
        assert plumb_row["currency"] == "$"

        str_row = by_key[("Foundation & Columns", "structural")]
        assert str_row["total_cost"] == 520000.0
        assert str_row["is_estimated"] is True

        fire_row = by_key[("Fire Protection Plan", "fire")]
        assert fire_row["is_estimated"] is False
        assert fire_row["total_cost"] == 0.0
        assert fire_row["currency"] is None
    finally:
        server.should_exit = True
