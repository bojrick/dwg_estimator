from collections import deque
from datetime import datetime, timezone
import json
import logging
from logging.handlers import RotatingFileHandler
import os
import queue
import sys
import threading
import time
import traceback
from typing import Any, Dict, List, Optional
import urllib.request

import structlog

from app.database import STORAGE_DIR

LOG_DIR = STORAGE_DIR / "logs"
LOG_FILE = LOG_DIR / "backend.jsonl"
FRONTEND_LOG_FILE = LOG_DIR / "frontend.jsonl"

APP_ENV = os.getenv("APP_ENV", "dev")
VICTORIALOGS_URL = os.getenv("VICTORIALOGS_URL", "http://127.0.0.1:9428").strip()

# Circular buffer for real-time interactive log inspection (last 1000 items)
_MAX_BUFFER = 1000
_LOG_BUFFER: deque = deque(maxlen=_MAX_BUFFER)
_LOG_COUNTER = 0
_BUFFER_LOCK = threading.Lock()


def _infer_category(logger_name: str, explicit: Optional[str] = None) -> str:
    if explicit:
        return explicit
    name = (logger_name or "").lower()
    if name.startswith("ezdxf") or "dxf" in name or "dwg" in name:
        return "cad_pipeline"
    if "auth" in name:
        return "auth"
    if "structural_ai" in name or "deepinfra" in name:
        return "ai"
    if "storage" in name:
        return "storage"
    if "sqlalchemy" in name or "database" in name:
        return "db"
    if name.startswith("uvicorn.access"):
        return "http"
    return "system"


def _normalize_event_dict(
    _logger: Any, _method_name: str, event_dict: Dict[str, Any]
) -> Dict[str, Any]:
    """Normalize structlog event keys to the unified VictoriaLogs schema."""
    msg = event_dict.pop("event", "")
    logger_name = event_dict.pop("logger", None) or "planvault"
    level = str(event_dict.pop("level", "info")).upper()
    ts = event_dict.pop("ts", None) or datetime.now(timezone.utc).isoformat()
    category = _infer_category(logger_name, event_dict.pop("category", None))
    source = event_dict.pop("source", "backend")
    env = event_dict.pop("env", APP_ENV)

    exc_text = event_dict.pop("exception", None)
    if exc_text and "stack" not in event_dict:
        event_dict["stack"] = exc_text

    # Keep _record / _from_structlog for ProcessorFormatter.remove_processors_meta
    record_meta = event_dict.pop("_record", None)
    from_structlog_meta = event_dict.pop("_from_structlog", None)

    out: Dict[str, Any] = {
        "ts": ts,
        "source": source,
        "env": env,
        "category": category,
        "level": level,
        "logger": logger_name,
        "msg": msg,
    }
    for k, v in event_dict.items():
        if v is not None:
            out[k] = v
    if record_meta is not None:
        out["_record"] = record_meta
    if from_structlog_meta is not None:
        out["_from_structlog"] = from_structlog_meta
    return out


class VictoriaLogsShipper:
    """Non-blocking background shipper pushing NDJSON batches to VictoriaLogs."""

    def __init__(
        self,
        base_url: str,
        batch_size: int = 50,
        flush_interval_s: float = 1.0,
        max_queue: int = 2000,
    ):
        self.base_url = (base_url or "").rstrip("/")
        self.batch_size = batch_size
        self.flush_interval_s = flush_interval_s
        self._queue: queue.Queue = queue.Queue(maxsize=max_queue)
        self._last_err_ts = 0.0
        self._started = False
        self._lock = threading.Lock()

    @property
    def enabled(self) -> bool:
        return bool(self.base_url) and not os.getenv("PYTEST_CURRENT_TEST")

    @property
    def ingest_url(self) -> str:
        return (
            f"{self.base_url}/insert/jsonline"
            "?_stream_fields=source,env,category&_msg_field=msg&_time_field=ts"
        )

    def start(self) -> None:
        with self._lock:
            if self._started:
                return
            self._started = True
            t = threading.Thread(target=self._run, name="victorialogs-shipper", daemon=True)
            t.start()

    def enqueue(self, record: Dict[str, Any]) -> None:
        if not self.enabled:
            return
        if not self._started:
            self.start()
        try:
            self._queue.put_nowait(record)
        except queue.Full:
            try:
                self._queue.get_nowait()
            except queue.Empty:
                pass
            try:
                self._queue.put_nowait(record)
            except queue.Full:
                pass

    def ship_batch(self, batch: List[Dict[str, Any]]) -> bool:
        if not batch or not self.base_url:
            return False
        payload = ("\n".join(json.dumps(item, default=str) for item in batch) + "\n").encode("utf-8")
        req = urllib.request.Request(
            self.ingest_url,
            data=payload,
            headers={"Content-Type": "application/x-ndjson"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=2.0) as resp:
                return 200 <= resp.status < 300
        except Exception as exc:
            now = time.monotonic()
            if now - self._last_err_ts >= 60.0:
                self._last_err_ts = now
                print(
                    f"[victorialogs-shipper] failed to push {len(batch)} logs to {self.base_url}: {exc}",
                    file=sys.stderr,
                )
            return False

    def _run(self) -> None:
        batch: List[Dict[str, Any]] = []
        last_flush = time.monotonic()
        while True:
            timeout = max(0.05, self.flush_interval_s - (time.monotonic() - last_flush))
            try:
                item = self._queue.get(timeout=timeout)
                batch.append(item)
                while len(batch) < self.batch_size:
                    try:
                        batch.append(self._queue.get_nowait())
                    except queue.Empty:
                        break
            except queue.Empty:
                pass

            now = time.monotonic()
            if batch and (len(batch) >= self.batch_size or now - last_flush >= self.flush_interval_s):
                self.ship_batch(batch)
                batch = []
                last_flush = now


_shipper = VictoriaLogsShipper(VICTORIALOGS_URL)


class StructuredLogRecord:
    def __init__(
        self,
        id: int,
        timestamp: str,
        level: str,
        logger: str,
        message: str,
        traceback_str: Optional[str] = None,
        extra: Optional[Dict[str, Any]] = None,
    ):
        self.id = id
        self.timestamp = timestamp
        self.level = level
        self.logger = logger
        self.message = message
        self.traceback = traceback_str
        self.extra = extra or {}

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "timestamp": self.timestamp,
            "level": self.level,
            "logger": self.logger,
            "message": self.message,
            "traceback": self.traceback,
            "extra": self.extra,
        }


def _append_buffer(payload: Dict[str, Any]) -> None:
    global _LOG_COUNTER
    with _BUFFER_LOCK:
        _LOG_COUNTER += 1
        extra = {
            k: v
            for k, v in payload.items()
            if k not in ("ts", "level", "logger", "msg", "stack")
        }
        _LOG_BUFFER.append(
            StructuredLogRecord(
                id=_LOG_COUNTER,
                timestamp=str(payload.get("ts") or datetime.now(timezone.utc).isoformat()),
                level=str(payload.get("level", "INFO")),
                logger=str(payload.get("logger", "planvault")),
                message=str(payload.get("msg", "")),
                traceback_str=payload.get("stack"),
                extra=extra,
            )
        )


class UnifiedSinkHandler(logging.Handler):
    """Pushes structured JSON log records into the circular buffer and VictoriaLogs shipper."""

    def __init__(self, json_renderer: structlog.processors.JSONRenderer):
        super().__init__()
        self._renderer = json_renderer

    def emit(self, record: logging.LogRecord) -> None:
        try:
            formatted = self.format(record)
            payload = json.loads(formatted)
            _append_buffer(payload)
            _shipper.enqueue(payload)
        except Exception:
            self.handleError(record)


def _build_shared_processors() -> List[Any]:
    return [
        structlog.contextvars.merge_contextvars,
        structlog.stdlib.ExtraAdder(),
        structlog.stdlib.add_logger_name,
        structlog.stdlib.add_log_level,
        structlog.processors.TimeStamper(fmt="iso", utc=True, key="ts"),
        structlog.processors.StackInfoRenderer(),
        structlog.processors.format_exc_info,
        _normalize_event_dict,
    ]


_SHARED_PROCESSORS = _build_shared_processors()
_JSON_RENDERER = structlog.processors.JSONRenderer()

structlog.configure(
    processors=[
        *_SHARED_PROCESSORS,
        structlog.stdlib.ProcessorFormatter.wrap_for_formatter,
    ],
    logger_factory=structlog.stdlib.LoggerFactory(),
    wrapper_class=structlog.stdlib.BoundLogger,
    cache_logger_on_first_use=True,
)

_json_formatter = structlog.stdlib.ProcessorFormatter(
    foreign_pre_chain=_SHARED_PROCESSORS,
    processors=[
        structlog.stdlib.ProcessorFormatter.remove_processors_meta,
        _JSON_RENDERER,
    ],
)

_console_formatter = structlog.stdlib.ProcessorFormatter(
    foreign_pre_chain=_SHARED_PROCESSORS,
    processors=[
        structlog.stdlib.ProcessorFormatter.remove_processors_meta,
        structlog.dev.ConsoleRenderer(colors=False)
        if APP_ENV == "dev"
        else _JSON_RENDERER,
    ],
)


def _setup_logging() -> None:
    root_logger = logging.getLogger()
    root_logger.setLevel(logging.INFO)
    root_logger.handlers.clear()

    console_handler = logging.StreamHandler()
    console_handler.setFormatter(_console_formatter)
    root_logger.addHandler(console_handler)

    try:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        file_handler = RotatingFileHandler(
            str(LOG_FILE), maxBytes=10 * 1024 * 1024, backupCount=5, encoding="utf-8"
        )
        file_handler.setFormatter(_json_formatter)
        root_logger.addHandler(file_handler)
    except OSError as exc:
        print(f"[planvault] File logging disabled ({LOG_FILE}): {exc}", file=sys.stderr)

    sink_handler = UnifiedSinkHandler(_JSON_RENDERER)
    sink_handler.setFormatter(_json_formatter)
    root_logger.addHandler(sink_handler)

    # Prevent ezdxf.virtual_entities() from emitting thousands of ACDB_BLOCKREPRESENTATION_DATA warnings per DWG
    logging.getLogger("ezdxf").setLevel(logging.ERROR)


_frontend_file_logger = logging.getLogger("planvault.frontend_jsonl")
_frontend_file_logger.propagate = False
_frontend_file_logger.setLevel(logging.INFO)
try:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    _fe_handler = RotatingFileHandler(
        str(FRONTEND_LOG_FILE), maxBytes=10 * 1024 * 1024, backupCount=5, encoding="utf-8"
    )
    _fe_handler.setFormatter(logging.Formatter("%(message)s"))
    _frontend_file_logger.handlers.clear()
    _frontend_file_logger.addHandler(_fe_handler)
except OSError:
    pass


_setup_logging()

app_logger = logging.getLogger("planvault")


def emit_frontend_log(record: Dict[str, Any]) -> None:
    """Persist a frontend log event to frontend.jsonl, memory buffer, and VictoriaLogs."""
    payload: Dict[str, Any] = {
        "ts": record.get("ts") or datetime.now(timezone.utc).isoformat(),
        "source": "frontend",
        "env": record.get("env") or APP_ENV,
        "category": record.get("category") or "runtime_error",
        "level": str(record.get("level") or "INFO").upper(),
        "logger": "frontend",
        "msg": str(record.get("msg") or ""),
    }
    for key in (
        "request_id",
        "session_id",
        "user_id",
        "plan_id",
        "route",
        "duration_ms",
        "status_code",
        "error_type",
        "stack",
        "client_ip",
        "extra",
    ):
        val = record.get(key)
        if val is not None and val != {}:
            payload[key] = val

    _frontend_file_logger.info(json.dumps(payload, default=str))
    _append_buffer(payload)
    _shipper.enqueue(payload)


def log_event(
    level: str,
    message: str,
    logger_name: str = "planvault",
    exc: Optional[BaseException] = None,
    extra: Optional[Dict[str, Any]] = None,
) -> None:
    logger = logging.getLogger(logger_name)
    lvl = getattr(logging, level.upper(), logging.INFO)
    exc_info = (type(exc), exc, exc.__traceback__) if exc else None
    logger.log(lvl, message, exc_info=exc_info, extra=extra or {})


def get_logs(
    level: Optional[str] = None,
    search: Optional[str] = None,
    limit: int = 150,
    source: Optional[str] = None,
) -> Dict[str, Any]:
    with _BUFFER_LOCK:
        records: List[StructuredLogRecord] = list(_LOG_BUFFER)
    records.reverse()

    if source:
        src = source.lower()
        records = [r for r in records if str(r.extra.get("source", "backend")).lower() == src]

    if level and level.upper() != "ALL":
        target = level.upper()
        records = [r for r in records if r.level == target]

    if search and search.strip():
        q = search.strip().lower()
        records = [
            r
            for r in records
            if q in r.message.lower()
            or q in r.logger.lower()
            or (r.traceback and q in r.traceback.lower())
            or (r.extra and q in json.dumps(r.extra, default=str).lower())
        ]

    total_matched = len(records)
    records = records[:limit]

    counts = {"ALL": len(_LOG_BUFFER), "ERROR": 0, "WARNING": 0, "INFO": 0}
    with _BUFFER_LOCK:
        snapshot = list(_LOG_BUFFER)
    for r in snapshot:
        if r.level in counts:
            counts[r.level] += 1

    return {
        "total": total_matched,
        "counts": counts,
        "log_file": str(LOG_FILE),
        "logs": [r.to_dict() for r in records],
    }
