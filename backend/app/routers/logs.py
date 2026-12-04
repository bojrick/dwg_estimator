from collections import defaultdict, deque
import time
from typing import Any, Dict, List, Literal, Optional
from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field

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
