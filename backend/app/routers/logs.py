from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
import time
from typing import Any, Dict, List, Literal, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field
from sqlmodel import Session, select

from app.database import get_session
from app.models.schema import LlmUsageLog
from app.services.auth import get_optional_user_id
from app.services.logger import APP_ENV, emit_frontend_log

router = APIRouter(prefix="/api/logs", tags=["logs"])

_RATE_LIMIT_MAX = 60
_RATE_LIMIT_WINDOW_S = 60.0
_ip_hits: Dict[str, deque] = defaultdict(deque)


class FrontendLogEvent(BaseModel):
    level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"
    category: Literal["runtime_error", "api", "cad_render", "estimator"]
    msg: str = Field(..., min_length=1, max_length=2000)
    ts: Optional[str] = Field(default=None, max_length=64)
    request_id: Optional[str] = Field(default=None, max_length=128)
    session_id: Optional[str] = Field(default=None, max_length=128)
    plan_id: Optional[int] = None
    route: Optional[str] = Field(default=None, max_length=512)
    duration_ms: Optional[float] = None
    status_code: Optional[int] = None
    error_type: Optional[str] = Field(default=None, max_length=256)
    stack: Optional[str] = Field(default=None, max_length=8000)
    extra: Optional[Dict[str, Any]] = None


class FrontendLogBatch(BaseModel):
    events: List[FrontendLogEvent] = Field(..., min_length=1, max_length=50)


def _check_rate_limit(client_ip: str) -> None:
    now = time.monotonic()
    q = _ip_hits[client_ip]
    while q and now - q[0] > _RATE_LIMIT_WINDOW_S:
        q.popleft()
    if len(q) >= _RATE_LIMIT_MAX:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Frontend log rate limit exceeded",
        )
    q.append(now)


@router.post("/frontend", status_code=status.HTTP_202_ACCEPTED)
async def ingest_frontend_logs(
    batch: FrontendLogBatch,
    request: Request,
    user_id: Optional[str] = Depends(get_optional_user_id),
) -> Dict[str, int]:
    client_ip = request.client.host if request.client else "unknown"
    _check_rate_limit(client_ip)

    for ev in batch.events:
        record = ev.model_dump(exclude_none=True)
        record["source"] = "frontend"
        record["env"] = APP_ENV
        record["client_ip"] = client_ip
        if user_id:
            record["user_id"] = user_id
        emit_frontend_log(record)

    return {"accepted": len(batch.events)}


@router.get("/llm-usage")
def get_llm_usage_summary(
    days: int = Query(default=30, ge=1, le=365),
    limit: int = Query(default=50, ge=1, le=500),
    task: Optional[str] = Query(default=None),
    model: Optional[str] = Query(default=None),
    session: Session = Depends(get_session),
) -> Dict[str, Any]:
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    stmt = select(LlmUsageLog).where(LlmUsageLog.created_at >= cutoff)
    if task:
        stmt = stmt.where(LlmUsageLog.task == task)
    if model:
        stmt = stmt.where(LlmUsageLog.model == model)
    rows = session.exec(stmt.order_by(LlmUsageLog.id.desc())).all()

    total_calls = len(rows)
    cache_hits = sum(1 for r in rows if r.cache_hit)
    error_count = sum(1 for r in rows if r.status == "error")
    fallback_count = sum(1 for r in rows if r.status == "fallback")
    prompt_tokens = sum(r.prompt_tokens for r in rows)
    completion_tokens = sum(r.completion_tokens for r in rows)
    total_tokens = sum(r.total_tokens for r in rows)
    estimated_cost_usd = round(sum(r.estimated_cost_usd for r in rows), 8)
    avg_latency_ms = round(sum(r.latency_ms for r in rows) / total_calls, 2) if total_calls else 0.0
    cache_hit_rate = round(cache_hits / total_calls, 4) if total_calls else 0.0

    def _group_rows(key_fn):
        groups: Dict[str, Dict[str, Any]] = {}
        for r in rows:
            k = key_fn(r) or "unknown"
            g = groups.setdefault(
                k,
                {
                    "key": k,
                    "calls": 0,
                    "cache_hits": 0,
                    "error_count": 0,
                    "prompt_tokens": 0,
                    "completion_tokens": 0,
                    "total_tokens": 0,
                    "estimated_cost_usd": 0.0,
                    "_lat_sum": 0.0,
                },
            )
            g["calls"] += 1
            if r.cache_hit:
                g["cache_hits"] += 1
            if r.status == "error":
                g["error_count"] += 1
            g["prompt_tokens"] += r.prompt_tokens
            g["completion_tokens"] += r.completion_tokens
            g["total_tokens"] += r.total_tokens
            g["estimated_cost_usd"] = round(g["estimated_cost_usd"] + r.estimated_cost_usd, 8)
            g["_lat_sum"] += r.latency_ms
        out = []
        for g in groups.values():
            lat_sum = g.pop("_lat_sum")
            g["avg_latency_ms"] = round(lat_sum / g["calls"], 2) if g["calls"] else 0.0
            out.append(g)
        out.sort(key=lambda item: (-item["calls"], item["key"]))
        return out

    return {
        "window_days": days,
        "summary": {
            "total_calls": total_calls,
            "cache_hits": cache_hits,
            "cache_hit_rate": cache_hit_rate,
            "error_count": error_count,
            "fallback_count": fallback_count,
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": total_tokens,
            "estimated_cost_usd": estimated_cost_usd,
            "avg_latency_ms": avg_latency_ms,
        },
        "by_model": _group_rows(lambda r: r.model),
        "by_task": _group_rows(lambda r: r.task),
        "recent": [
            {
                "id": r.id,
                "task": r.task,
                "model": r.model,
                "prompt_tokens": r.prompt_tokens,
                "completion_tokens": r.completion_tokens,
                "total_tokens": r.total_tokens,
                "estimated_cost_usd": r.estimated_cost_usd,
                "latency_ms": r.latency_ms,
                "cache_hit": r.cache_hit,
                "status": r.status,
                "error_message": r.error_message,
                "user_id": r.user_id,
                "plan_id": r.plan_id,
                "filename": r.filename,
                "created_at": r.created_at.isoformat() if r.created_at else None,
            }
            for r in rows[:limit]
        ],
    }
