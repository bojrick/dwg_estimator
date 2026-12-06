from datetime import datetime, timezone
import json
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlmodel import Session, select

from app.database import get_session
from app.models.schema import RatePreset
from app.services.auth import get_current_user_id

VALID_DISCIPLINES = {"architectural", "structural", "electrical", "plumbing", "fire"}

router = APIRouter(prefix="/api/rate-presets", tags=["rate-presets"])


class CreateRatePresetRequest(BaseModel):
    discipline: str
    name: str
    rates: Dict[str, Any] = Field(default_factory=dict)
    is_default: bool = False


class UpdateRatePresetRequest(BaseModel):
    name: Optional[str] = None
    rates: Optional[Dict[str, Any]] = None
    is_default: Optional[bool] = None


def _serialize(preset: RatePreset) -> Dict[str, Any]:
    try:
        rates = json.loads(preset.rates_json or "{}")
    except Exception:
        rates = {}
    return {
        "id": preset.id,
        "discipline": preset.discipline,
        "name": preset.name,
        "rates": rates,
        "is_default": bool(preset.is_default),
        "created_at": preset.created_at.isoformat() if preset.created_at else None,
        "updated_at": preset.updated_at.isoformat() if preset.updated_at else None,
    }


def _clear_sibling_defaults(
    session: Session,
    user_id: str,
    discipline: str,
    exclude_id: Optional[int] = None,
) -> None:
    siblings = session.exec(
        select(RatePreset).where(
            RatePreset.user_id == user_id,
            RatePreset.discipline == discipline,
            RatePreset.is_default == True,  # noqa: E712
        )
    ).all()
    for s in siblings:
        if exclude_id is not None and s.id == exclude_id:
            continue
        s.is_default = False
        session.add(s)


@router.get("")
def list_rate_presets(
    discipline: Optional[str] = Query(default=None),
    user_id: str = Depends(get_current_user_id),
    session: Session = Depends(get_session),
):
    stmt = select(RatePreset).where(RatePreset.user_id == user_id)
    if discipline is not None:
        clean_disc = discipline.strip().lower()
        if clean_disc not in VALID_DISCIPLINES:
            raise HTTPException(status_code=400, detail="Invalid discipline")
        stmt = stmt.where(RatePreset.discipline == clean_disc)
    presets = session.exec(stmt).all()
    presets.sort(
        key=lambda p: (
            0 if p.is_default else 1,
            -(p.updated_at.timestamp() if p.updated_at else 0.0),
        )
    )
    return {"presets": [_serialize(p) for p in presets]}


@router.post("")
def upsert_rate_preset(
    body: CreateRatePresetRequest,
    user_id: str = Depends(get_current_user_id),
    session: Session = Depends(get_session),
):
    clean_disc = (body.discipline or "").strip().lower()
    if clean_disc not in VALID_DISCIPLINES:
        raise HTTPException(status_code=400, detail="Invalid discipline")
    clean_name = (body.name or "").strip()
    if not clean_name:
        raise HTTPException(status_code=400, detail="Preset name is required")

    now = datetime.now(timezone.utc)
    existing_all = session.exec(
        select(RatePreset).where(
            RatePreset.user_id == user_id,
            RatePreset.discipline == clean_disc,
        )
    ).all()
    existing = next(
        (p for p in existing_all if p.name.strip().lower() == clean_name.lower()),
        None,
    )

    if body.is_default:
        _clear_sibling_defaults(
            session,
            user_id,
            clean_disc,
            exclude_id=existing.id if existing else None,
        )

    if existing is not None:
        existing.name = clean_name
        existing.rates_json = json.dumps(body.rates or {})
        existing.is_default = bool(body.is_default)
        existing.updated_at = now
        session.add(existing)
        session.commit()
        session.refresh(existing)
        return {"preset": _serialize(existing)}

    preset = RatePreset(
        user_id=user_id,
        discipline=clean_disc,
        name=clean_name,
        rates_json=json.dumps(body.rates or {}),
        is_default=bool(body.is_default),
        created_at=now,
        updated_at=now,
    )
    session.add(preset)
    session.commit()
    session.refresh(preset)
    return {"preset": _serialize(preset)}


@router.patch("/{preset_id}")
def update_rate_preset(
    preset_id: int,
    body: UpdateRatePresetRequest,
    user_id: str = Depends(get_current_user_id),
    session: Session = Depends(get_session),
):
    preset = session.get(RatePreset, preset_id)
    if not preset or preset.user_id != user_id:
        raise HTTPException(status_code=404, detail="Rate preset not found")

    if body.name is not None:
        clean_name = body.name.strip()
        if not clean_name:
            raise HTTPException(status_code=400, detail="Preset name cannot be empty")
        preset.name = clean_name

    if body.rates is not None:
        preset.rates_json = json.dumps(body.rates)

    if body.is_default is not None:
        if body.is_default:
            _clear_sibling_defaults(session, user_id, preset.discipline, exclude_id=preset.id)
        preset.is_default = bool(body.is_default)

    preset.updated_at = datetime.now(timezone.utc)
    session.add(preset)
    session.commit()
    session.refresh(preset)
    return {"preset": _serialize(preset)}


@router.delete("/{preset_id}")
def delete_rate_preset(
    preset_id: int,
    user_id: str = Depends(get_current_user_id),
    session: Session = Depends(get_session),
):
    preset = session.get(RatePreset, preset_id)
    if not preset or preset.user_id != user_id:
        raise HTTPException(status_code=404, detail="Rate preset not found")
    session.delete(preset)
    session.commit()
    return {"deleted": True, "id": preset_id}
