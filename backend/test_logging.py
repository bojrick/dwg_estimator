import json
import os
import socket
import tempfile
import threading
import time
import urllib.error
import urllib.request
from unittest.mock import MagicMock, patch

_TMP_DIR = tempfile.TemporaryDirectory(prefix="planvault_log_test_")
os.environ["STORAGE_DIR"] = _TMP_DIR.name
os.environ.pop("DATABASE_URL", None)

import uvicorn  # noqa: E402

from app.main import app  # noqa: E402
from app.routers import logs as logs_router_mod  # noqa: E402
from app.services import logger as logger_mod  # noqa: E402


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


def test_request_id_echo_and_backend_structured_logs():
    server, base_url = _start_server()
    try:
        req = urllib.request.Request(
            f"{base_url}/api/plans",
            headers={"X-Request-ID": "trace-req-123"},
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            assert resp.status == 200
            assert resp.headers.get("X-Request-ID") == "trace-req-123"

        data = logger_mod.get_logs(source="backend", search="trace-req-123", limit=20)
        assert data["total"] >= 1
        rec = data["logs"][0]
        assert rec["extra"]["source"] == "backend"
        assert rec["extra"]["category"] == "http"
        assert rec["extra"]["request_id"] == "trace-req-123"
        assert rec["extra"]["status_code"] == 200
    finally:
        server.should_exit = True


def test_frontend_log_ingest_and_rate_limit():
    logs_router_mod._ip_hits.clear()
    server, base_url = _start_server()
    try:
        payload = json.dumps(
            {
                "events": [
                    {
                        "level": "ERROR",
                        "category": "runtime_error",
                        "msg": "Canvas crash during zoom",
                        "request_id": "fe-req-999",
                        "session_id": "sess-abc",
                        "plan_id": 21,
                        "route": "/?planId=21",
                        "error_type": "TypeError",
                    }
                ]
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            f"{base_url}/api/logs/frontend",
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            assert resp.status == 202
            body = json.loads(resp.read().decode("utf-8"))
            assert body["accepted"] == 1

        fe_logs = logger_mod.get_logs(source="frontend", search="Canvas crash", limit=10)
        assert fe_logs["total"] >= 1
        rec = fe_logs["logs"][0]
        assert rec["level"] == "ERROR"
        assert rec["extra"]["source"] == "frontend"
        assert rec["extra"]["category"] == "runtime_error"
        assert rec["extra"]["request_id"] == "fe-req-999"

        # Rate limit check: exhaust remaining 59 slots then verify 429
        for _ in range(59):
            with urllib.request.urlopen(req, timeout=5) as resp:
                assert resp.status == 202

        try:
            urllib.request.urlopen(req, timeout=5)
            assert False, "Expected HTTP 429 after 60 requests in 60s"
        except urllib.error.HTTPError as exc:
            assert exc.code == 429
    finally:
        server.should_exit = True
        logs_router_mod._ip_hits.clear()


def test_victorialogs_shipper_batching_and_offline_fallback():
    shipper = logger_mod.VictoriaLogsShipper("http://127.0.0.1:9999", batch_size=2, flush_interval_s=0.1)
    assert "_stream_fields=source,env,category" in shipper.ingest_url

    mock_resp = MagicMock()
    mock_resp.status = 204
    mock_resp.__enter__.return_value = mock_resp
    mock_resp.__exit__.return_value = False

    with patch("urllib.request.urlopen", return_value=mock_resp) as mock_open:
        ok = shipper.ship_batch(
            [
                {"ts": "2026-12-03T00:00:00Z", "source": "backend", "env": "dev", "category": "http", "msg": "one"},
                {"ts": "2026-12-03T00:00:01Z", "source": "frontend", "env": "dev", "category": "api", "msg": "two"},
            ]
        )
        assert ok is True
        assert mock_open.call_count == 1
        sent_req = mock_open.call_args[0][0]
        lines = sent_req.data.decode("utf-8").strip().splitlines()
        assert len(lines) == 2
        assert json.loads(lines[0])["source"] == "backend"
        assert json.loads(lines[1])["source"] == "frontend"

    # Graceful offline fallback: returns False without raising
    with patch("urllib.request.urlopen", side_effect=OSError("Connection refused")):
        ok_offline = shipper.ship_batch([{"msg": "offline"}])
        assert ok_offline is False
