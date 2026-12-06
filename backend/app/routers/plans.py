from datetime import datetime, timezone
import gc
import gzip
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any, Dict, List, Optional, Tuple
import urllib.parse
import uuid
from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, Query, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import defer
from sqlmodel import Session, select

from app.database import TMP_WORK_DIR, engine, get_session
from app.models.schema import Plan, User
from app.services.auth import (
    create_access_token,
    extract_bearer_token,
    get_current_user_id,
    get_optional_user_id,
    get_supabase_config,
    hash_password,
    is_auth_enabled,
    is_supabase_enabled,
    sign_in_supabase,
    verify_password,
    verify_token,
)
from app.services.dwg_converter import ensure_dxf, load_ezdxf_doc
from app.services.logger import app_logger
from app.services.dxf_parser import (
    VALID_DISCIPLINES,
    build_preview_lod_raw,
    clean_raw_data_to_sheet,
    crop_dxf_file_to_bbox,
    extract_dxf_raw_entities,
    infer_discipline,
    infer_project_name,
    match_sheet_for_pdf,
    merge_dwg_views_to_single_plan,
    render_sheet_to_pdf_bytes,
)
from app.services.fast_json import dumps_bytes, loads_bytes
from app.services.storage import (
    delete_object,
    get_decompressed_json_bytes,
    get_json_object,
    get_local_cached_path,
    get_object_bytes,
    get_storage_backend_name,
    put_json_object,
    put_object,
)
from app.services.structural_ai import (
    ai_refine_detected_sheets,
    analyze_sheets_and_specs,
    associate_sections_and_callouts,
    audit_bbs_is456,
    infer_longitudinal_section_ai,
    normalize_schedule_tables,
)
from app.services.report_exporter import (
    PayloadTooLargeError,
    ReportExportPayload,
    build_boq_xlsx,
    build_takeoff_pdf,
)
from app.services.raster_plan import (
    build_raster_sheet_payload,
    ingest_raster_blueprint,
    is_raster_filename,
)

router = APIRouter(prefix="/api", tags=["plans"])


class SheetUpdateRequest(BaseModel):
    id: str
    name: str
    description: Optional[str] = ""
    bbox: Optional[Dict[str, float]] = None


class RenameProjectRequest(BaseModel):
    new_name: str


class UpdatePlanRequest(BaseModel):
    name: Optional[str] = None
    project_name: Optional[str] = None
    discipline: Optional[str] = None
    active_sheet_id: Optional[str] = None
    scale_to_m: Optional[float] = None
    apply_scale_all_sheets: Optional[bool] = False
    sheets: Optional[List[Dict[str, Any]]] = None
    structural_estimate: Optional[Dict[str, Any]] = None
    measurements: Optional[List[Dict[str, Any]]] = None


class SaveStructuralEstimateRequest(BaseModel):
    structural_estimate: Optional[Dict[str, Any]] = None
    architectural_estimate: Optional[Dict[str, Any]] = None
    electrical_estimate: Optional[Dict[str, Any]] = None
    plumbing_estimate: Optional[Dict[str, Any]] = None
    fire_estimate: Optional[Dict[str, Any]] = None


class ShareTableRequest(BaseModel):
    table: Dict[str, Any]


class AnalyzeSheetsSpecsRequest(BaseModel):
    sheets: List[Dict[str, Any]] = []
    general_notes_texts: List[str] = []


class AiCleanSheetsRequest(BaseModel):
    filename: str = ""
    plan_id: Optional[int] = None
    sheets: List[Dict[str, Any]] = []


class NormalizeTablesRequest(BaseModel):
    tables: List[Dict[str, Any]] = []
    known_layout_marks: List[str] = []


class MatchSectionsAuditRequest(BaseModel):
    members: List[Dict[str, Any]] = []
    section_clusters: List[Dict[str, Any]] = []
    parameters: Dict[str, Any] = {}


class InferLongitudinalSectionRequest(BaseModel):
    window_texts: List[str] = []
    spatial_tokens: Optional[List[Dict[str, Any]]] = None
    measured_spans: Optional[List[Dict[str, Any]]] = None
    candidate_beams: List[str] = []
    scale_to_m: float = 0.001



class AuthPayload(BaseModel):
    email: str
    password: str


class UpdateProfileRequest(BaseModel):
    default_unit: Optional[str] = None


def _build_summary(cleaned_raw: Dict[str, Any]) -> Dict[str, Any]:
    stats = cleaned_raw.get("cleanup_stats", {})
    return {
        "unit_name": cleaned_raw.get("unit_name", "m"),
        "scale_to_m": cleaned_raw.get("scale_to_m", 1.0),
        "layers_count": len(cleaned_raw.get("layers", [])),
        "lines_count": len(cleaned_raw.get("lines", [])),
        "polylines_count": len(cleaned_raw.get("polylines", [])),
        "texts_count": len(cleaned_raw.get("texts", [])),
        "cleaned_primitives": stats.get("cleaned_primitives", 0),
        "original_primitives": stats.get("original_primitives", 0),
        "removed_primitives": stats.get("removed_primitives", 0),
        "total_sheets_in_dwg": stats.get("total_sheets_in_dwg", 0),
        "is_cropped": stats.get("is_cropped", False),
    }


def _serialize_plan(plan: Plan) -> Dict[str, Any]:
    est_blob = json.loads(getattr(plan, "structural_estimate_json", "{}") or "{}")
    disciplines_map = est_blob.get("_disciplines", {}) if isinstance(est_blob, dict) else {}
    return {
        "id": plan.id,
        "name": plan.name,
        "project_name": plan.project_name or "Default Project",
        "discipline": plan.discipline or "architectural",
        "share_token": plan.share_token,
        "dwg_filename": plan.dwg_filename,
        "has_dwg": bool(plan.dwg_key and plan.parsed_json_key),
        "pdf_filename": plan.pdf_filename,
        "has_pdf": bool(plan.pdf_key),
        "active_sheet_id": plan.active_sheet_id,
        "active_sheet_name": plan.active_sheet_name,
        "match_reason": plan.match_reason,
        "sheets": json.loads(plan.sheets_json or "[]"),
        "measurements": json.loads(getattr(plan, "measurements_json", "[]") or "[]"),
        "summary": json.loads(plan.summary_json or "{}"),
        "structural_estimate": est_blob,
        "architectural_estimate": disciplines_map.get("architectural_estimate", {}),
        "electrical_estimate": disciplines_map.get("electrical_estimate", {}),
        "plumbing_estimate": disciplines_map.get("plumbing_estimate", {}),
        "fire_estimate": disciplines_map.get("fire_estimate", {}),
        "discipline_estimates": {
            "architectural": disciplines_map.get("architectural_estimate", {}),
            "electrical": disciplines_map.get("electrical_estimate", {}),
            "plumbing": disciplines_map.get("plumbing_estimate", {}),
            "fire": disciplines_map.get("fire_estimate", {}),
        },
        "unit_name": plan.unit_name,
        "scale_to_m": plan.scale_to_m,
        "storage_backend": plan.storage_backend,
        "created_at": plan.created_at.isoformat(),
        "updated_at": plan.updated_at.isoformat(),
    }


def _serialize_plan_card(plan: Plan) -> Dict[str, Any]:
    """Lightweight serializer for dashboard plan list (skips multi-MB estimate/measurement blobs)."""
    return {
        "id": plan.id,
        "name": plan.name,
        "project_name": plan.project_name or "Default Project",
        "discipline": plan.discipline or "architectural",
        "share_token": plan.share_token,
        "dwg_filename": plan.dwg_filename,
        "has_dwg": bool(plan.dwg_key and plan.parsed_json_key),
        "pdf_filename": plan.pdf_filename,
        "has_pdf": bool(plan.pdf_key),
        "active_sheet_id": plan.active_sheet_id,
        "active_sheet_name": plan.active_sheet_name,
        "match_reason": plan.match_reason,
        "summary": loads_bytes(plan.summary_json or "{}"),
        "unit_name": plan.unit_name,
        "scale_to_m": plan.scale_to_m,
        "storage_backend": plan.storage_backend,
        "created_at": plan.created_at.isoformat(),
        "updated_at": plan.updated_at.isoformat(),
    }


def _process_dwg_for_plan(
    plan: Plan,
    dwg_bytes: bytes,
    dwg_filename: str,
    pdf_bytes: Optional[bytes] = None,
    pdf_filename: str = "",
    custom_sheets: Optional[List[Dict[str, Any]]] = None,
    preferred_active_sheet_id: Optional[str] = None,
    preloaded_full_raw: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    work_dir = TMP_WORK_DIR / f"plan_{plan.id}"
    work_dir.mkdir(parents=True, exist_ok=True)
    try:
        safe_dwg_name = Path(dwg_filename).name
        if preloaded_full_raw is not None:
            full_raw = dict(preloaded_full_raw)
        else:
            orig_path = work_dir / safe_dwg_name
            orig_path.write_bytes(dwg_bytes)

            dxf_path, _ = ensure_dxf(orig_path, work_dir)
            doc = load_ezdxf_doc(dxf_path, source_dwg=orig_path)
            full_raw = extract_dxf_raw_entities(dxf_path, doc=doc)
            del doc

        matched_sheet = None
        reason = ""
        dedup_full_and_cleaned = False

        if custom_sheets:
            sheets_to_use = custom_sheets
            if len(sheets_to_use) == 1:
                matched_sheet = sheets_to_use[0]
                sheet_id = matched_sheet["id"]
                reason = f"User selected sheet view: {matched_sheet.get('name', 'Selected view')}"
                full_raw["sheets"] = sheets_to_use
                cleaned_raw = clean_raw_data_to_sheet(full_raw, sheet_id, custom_sheet=matched_sheet)
                cleaned_raw["sheets"] = sheets_to_use
                cleaned_raw["bbox_full"] = matched_sheet["bbox"]
                dedup_full_and_cleaned = True
            else:
                # 2+ sheets selected: isolate and merge only those selected sheets side-by-side, discarding all other clutter
                merged_subset = merge_dwg_views_to_single_plan(
                    sheets_to_use,
                    {"file_0": {"filename": safe_dwg_name, "raw_data": full_raw}},
                )
                full_raw = merged_subset
                sheets_to_use = full_raw.get("sheets", sheets_to_use)
                matched_sheet = None
                sheet_id = "all"
                reason = f"Merged {len(sheets_to_use)} selected sheet views"
                cleaned_raw = clean_raw_data_to_sheet(full_raw, "all")
                dedup_full_and_cleaned = True
        else:
            sheets_to_use = full_raw.get("sheets", [])
            full_raw["sheets"] = sheets_to_use
            if preferred_active_sheet_id:
                matched_sheet = next((s for s in sheets_to_use if s["id"] == preferred_active_sheet_id), None)
                if matched_sheet:
                    reason = f"User selected sheet: {matched_sheet.get('name', 'Selected view')}"

            if not matched_sheet:
                matched_sheet, reason = match_sheet_for_pdf(
                    sheets=sheets_to_use,
                    raw_texts=full_raw.get("texts", []),
                    pdf_bytes=pdf_bytes,
                    pdf_filename=pdf_filename,
                )
            sheet_id = matched_sheet["id"] if matched_sheet else None
            cleaned_raw = clean_raw_data_to_sheet(full_raw, sheet_id, custom_sheet=matched_sheet)
            if not matched_sheet:
                dedup_full_and_cleaned = True

        # Defer cleaned DXF file export until user requests /file/dxf download
        plan.cleaned_dxf_key = None

        prefix = f"plans/plan_{plan.id}"
        plan.dwg_filename = safe_dwg_name
        plan.dwg_key = put_object(f"{prefix}/{safe_dwg_name}", dwg_bytes)
        if dedup_full_and_cleaned:
            shared_key = put_json_object(f"{prefix}/parsed.json.gz", cleaned_raw)
            plan.full_parsed_json_key = shared_key
            plan.parsed_json_key = shared_key
        else:
            plan.full_parsed_json_key = put_json_object(f"{prefix}/full_parsed.json.gz", full_raw)
            plan.parsed_json_key = put_json_object(f"{prefix}/cleaned_parsed.json.gz", cleaned_raw)
        del full_raw

        plan.active_sheet_id = sheet_id or "all"
        plan.active_sheet_name = matched_sheet["name"] if matched_sheet else "Full Drawing View"
        plan.match_reason = reason
        plan.sheets_json = json.dumps(sheets_to_use)
        plan.unit_name = cleaned_raw.get("unit_name", "m")
        plan.scale_to_m = float(cleaned_raw.get("scale_to_m", 1.0))
        plan.summary_json = json.dumps(_build_summary(cleaned_raw))
        plan.storage_backend = get_storage_backend_name()
        return cleaned_raw
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
        gc.collect()


def _resolve_uid(user_id: Any) -> Optional[str]:
    return user_id if isinstance(user_id, str) else None


def _get_owned_plan(session: Session, plan_id: int, user_id: Optional[str]) -> Plan:
    uid = _resolve_uid(user_id)
    if not uid:
        raise HTTPException(status_code=401, detail="Authentication required to access plan")
    plan = session.get(Plan, plan_id)
    if not plan or plan.user_id != uid:
        raise HTTPException(status_code=404, detail="Plan not found")
    return plan


@router.get("/auth/config")
def get_auth_config():
    cfg = get_supabase_config()
    return {
        "enabled": True,
        "type": "foss",
        "supabase_enabled": is_supabase_enabled(),
        "supabase_url": cfg["url"],
        "supabase_anon_key": cfg["anon_key"],
    }


@router.post("/auth/signup")
def auth_signup(payload: AuthPayload, session: Session = Depends(get_session)):
    email = payload.email.strip().lower()
    if not email or "@" not in email:
        raise HTTPException(status_code=400, detail="A valid email address is required")
    if len(payload.password) < 6:
        raise HTTPException(status_code=400, detail="Password must be at least 6 characters")

    existing = session.exec(select(User).where(User.email == email)).first()
    if existing:
        raise HTTPException(status_code=400, detail="An account with this email already exists")

    pwd_hash, salt = hash_password(payload.password)
    user = User(email=email, password_hash=pwd_hash, salt=salt, default_unit="m")
    session.add(user)
    session.commit()
    session.refresh(user)

    token = create_access_token(user.id, user.email)
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {
            "id": user.id,
            "email": user.email,
            "default_unit": user.default_unit,
        },
    }


@router.post("/auth/signin")
def auth_signin(payload: AuthPayload, session: Session = Depends(get_session)):
    email = payload.email.strip().lower()
    user = session.exec(select(User).where(func.lower(User.email) == email)).first()
    authenticated = bool(
        user
        and user.salt
        and user.password_hash
        and verify_password(payload.password, user.salt, user.password_hash)
    )

    if not authenticated and is_supabase_enabled():
        supa_user = sign_in_supabase(email, payload.password)
        if supa_user:
            pwd_hash, salt = hash_password(payload.password)
            if not user:
                user = session.get(User, supa_user["id"])
            if not user:
                user = User(
                    id=supa_user["id"],
                    email=supa_user["email"] or email,
                    password_hash=pwd_hash,
                    salt=salt,
                    default_unit="m",
                )
            else:
                if not user.email:
                    user.email = supa_user["email"] or email
                user.password_hash = pwd_hash
                user.salt = salt
                user.updated_at = datetime.now(timezone.utc)
            session.add(user)
            session.commit()
            session.refresh(user)
            authenticated = True

    if not authenticated or not user:
        raise HTTPException(status_code=401, detail="Invalid email or password")

    token = create_access_token(user.id, user.email)
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {
            "id": user.id,
            "email": user.email,
            "default_unit": user.default_unit,
        },
    }


@router.get("/auth/me")
def get_auth_profile(
    session: Session = Depends(get_session),
    user_id: str = Depends(get_current_user_id),
):
    user = session.get(User, user_id)
    if not user:
        if not is_supabase_enabled():
            raise HTTPException(status_code=401, detail="User account not found, please sign in again")
        return {"id": user_id, "email": "", "default_unit": "m"}
    return {
        "id": user.id,
        "email": user.email,
        "default_unit": user.default_unit,
    }


@router.patch("/auth/profile")
def update_auth_profile(
    req: UpdateProfileRequest,
    session: Session = Depends(get_session),
    user_id: str = Depends(get_current_user_id),
):
    user = session.get(User, user_id)
    if not user:
        # Create minimal user record if it was a Supabase ID
        user = User(id=user_id, email=f"{user_id}@supabase.local", password_hash="", salt="", default_unit="m")
        session.add(user)
    if req.default_unit and req.default_unit in ("m", "mm", "ft", "in"):
        user.default_unit = req.default_unit
        user.updated_at = datetime.now(timezone.utc)
        session.add(user)
        session.commit()
        session.refresh(user)
    return {
        "id": user.id,
        "email": user.email,
        "default_unit": user.default_unit,
    }


PREVIEW_CACHE_TTL_SEC = 1800
_PREVIEW_TOKEN_RE = re.compile(r"^[a-f0-9]{16,64}$")
_BACKEND_ROOT_DIR = Path(__file__).resolve().parent.parent.parent
_ACTIVE_JOB_PROCS: Dict[str, subprocess.Popen] = {}


def _preview_cache_dir() -> Path:
    return TMP_WORK_DIR / "preview_cache"


def _cad_jobs_dir() -> Path:
    return TMP_WORK_DIR / "cad_jobs"


def _cleanup_expired_dir(base_dir: Path, ttl_sec: int = PREVIEW_CACHE_TTL_SEC) -> None:
    try:
        if not base_dir.exists():
            return
        now = time.time()
        for entry in base_dir.iterdir():
            if not entry.is_dir():
                continue
            for meta_name in ("meta.json", "status.json"):
                mf = entry / meta_name
                if mf.exists():
                    try:
                        meta = loads_bytes(mf.read_bytes())
                        ts = float(meta.get("created_at") or meta.get("updated_at") or 0.0)
                        if now - ts > ttl_sec:
                            shutil.rmtree(entry, ignore_errors=True)
                    except Exception:
                        pass
                    break
            else:
                try:
                    if now - entry.stat().st_mtime > ttl_sec:
                        shutil.rmtree(entry, ignore_errors=True)
                except Exception:
                    pass
    except Exception:
        pass


def _save_preview_cache(items: List[Tuple[Path, str, Dict[str, Any]]]) -> str:
    """Persists original CAD file(s) and gzipped parsed JSON for fast Save without re-parsing."""
    base_dir = _preview_cache_dir()
    _cleanup_expired_dir(base_dir)
    token = uuid.uuid4().hex
    cache_dir = base_dir / token
    cache_dir.mkdir(parents=True, exist_ok=True)
    files_meta: List[Dict[str, str]] = []
    for idx, (orig_path, filename, parsed_data) in enumerate(items):
        ext = Path(filename).suffix.lower() or orig_path.suffix.lower() or ".dwg"
        orig_rel = f"file_{idx}{ext}"
        parsed_rel = f"file_{idx}_parsed.json.gz"
        shutil.copy2(orig_path, cache_dir / orig_rel)
        raw_bytes = dumps_bytes(parsed_data)
        (cache_dir / parsed_rel).write_bytes(gzip.compress(raw_bytes, compresslevel=5))
        files_meta.append({
            "file_id": f"file_{idx}",
            "filename": filename,
            "orig_rel": orig_rel,
            "parsed_rel": parsed_rel,
        })
    (cache_dir / "meta.json").write_bytes(
        dumps_bytes({"created_at": time.time(), "files": files_meta})
    )
    return token


def _load_preview_cache(token: Optional[str]) -> Optional[List[Dict[str, Any]]]:
    if not token or not _PREVIEW_TOKEN_RE.match(token.strip()):
        return None
    cache_dir = _preview_cache_dir() / token.strip()
    meta_file = cache_dir / "meta.json"
    if not meta_file.exists():
        return None
    try:
        meta = loads_bytes(meta_file.read_bytes())
        if time.time() - float(meta.get("created_at", 0.0)) > PREVIEW_CACHE_TTL_SEC:
            shutil.rmtree(cache_dir, ignore_errors=True)
            return None
        resolved: List[Dict[str, Any]] = []
        for f in meta.get("files", []):
            orig_path = cache_dir / str(f.get("orig_rel", ""))
            parsed_path = cache_dir / str(f.get("parsed_rel", ""))
            if not (orig_path.exists() and parsed_path.exists()):
                return None
            resolved.append({
                "file_id": f["file_id"],
                "filename": f["filename"],
                "orig_path": orig_path,
                "parsed_path": parsed_path,
            })
        return resolved or None
    except Exception:
        return None


def _read_gz_json(path: Path) -> Dict[str, Any]:
    data = path.read_bytes()
    if data[:2] == b"\x1f\x8b":
        data = gzip.decompress(data)
    return loads_bytes(data)


def _make_job_dir() -> Tuple[str, Path]:
    base = _cad_jobs_dir()
    _cleanup_expired_dir(base)
    job_id = uuid.uuid4().hex
    job_dir = base / job_id
    job_dir.mkdir(parents=True, exist_ok=True)
    return job_id, job_dir


def _write_job_status_atomic(
    job_dir: Path,
    *,
    status: str,
    pct: int,
    stage: str,
    detail: Optional[str] = None,
) -> None:
    payload: Dict[str, Any] = {
        "status": status,
        "pct": max(0, min(100, int(pct))),
        "stage": stage,
        "updated_at": time.time(),
    }
    if detail:
        payload["detail"] = detail
    tmp = job_dir / "status.json.tmp"
    tmp.write_bytes(dumps_bytes(payload))
    os.replace(tmp, job_dir / "status.json")


def _spawn_cad_subprocess_job(job_id: str, job_dir: Path, spec: Dict[str, Any]) -> None:
    (job_dir / "job_spec.json").write_bytes(dumps_bytes(spec))
    _write_job_status_atomic(job_dir, status="queued", pct=22, stage="Queued for CAD worker...")
    log_path = job_dir / "worker.log"
    log_fh = log_path.open("wb")
    child_env = os.environ.copy()
    child_env["PLANVAULT_TMP_WORK_DIR"] = str(TMP_WORK_DIR)
    try:
        proc = subprocess.Popen(
            [sys.executable, "-m", "app.services.cad_worker", str(job_dir)],
            cwd=str(_BACKEND_ROOT_DIR),
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            env=child_env,
            start_new_session=True,
        )
        _ACTIVE_JOB_PROCS[job_id] = proc
    finally:
        log_fh.close()


def _make_temp_work_dir(prefix: str) -> Path:
    candidate = Path(TMP_WORK_DIR) / f"{prefix}_{uuid.uuid4().hex[:12]}"
    try:
        candidate.mkdir(parents=True, exist_ok=True)
        return candidate
    except OSError:
        return Path(tempfile.mkdtemp(prefix=f"{prefix}_"))


def _safe_cad_filename(raw_name: Optional[str]) -> str:
    return Path((raw_name or "").replace("\\", "/")).name


async def _save_upload_to_path(upload: UploadFile, dest: Path) -> int:
    dest.parent.mkdir(parents=True, exist_ok=True)
    total = 0
    with dest.open("wb") as fh:
        while True:
            chunk = await upload.read(1024 * 1024)
            if not chunk:
                break
            fh.write(chunk)
            total += len(chunk)
    return total


def _parse_cad_path(in_path: Path, work_dir: Path) -> Dict[str, Any]:
    work_dir.mkdir(parents=True, exist_ok=True)
    dxf_path, _ = ensure_dxf(in_path, work_dir)
    doc = load_ezdxf_doc(dxf_path, source_dwg=in_path)
    raw_data = extract_dxf_raw_entities(dxf_path, doc=doc)
    cleaned_raw = clean_raw_data_to_sheet(raw_data, None)
    del doc
    if cleaned_raw is not raw_data:
        del raw_data
    gc.collect()
    return cleaned_raw


def _preview_single_sync(in_path: Path, work_dir: Path, safe_name: str) -> Tuple[Dict[str, Any], Optional[str]]:
    cleaned_raw = _parse_cad_path(in_path, work_dir)
    try:
        token: Optional[str] = _save_preview_cache([(in_path, safe_name, cleaned_raw)])
    except Exception:
        token = None
    return build_preview_lod_raw(cleaned_raw), token


def _preview_multi_sync(file_items: List[Tuple[Path, str, Path]]) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    out_files = []
    cache_items: List[Tuple[Path, str, Dict[str, Any]]] = []
    for idx, (in_path, f_name, sub_dir) in enumerate(file_items):
        cleaned_raw = _parse_cad_path(in_path, sub_dir)
        cache_items.append((in_path, f_name, cleaned_raw))
        summary = _build_summary(cleaned_raw)
        lod_raw = build_preview_lod_raw(cleaned_raw)
        file_id = f"file_{idx}"
        out_files.append({
            "file_id": file_id,
            "fileId": file_id,
            "filename": f_name,
            "name": Path(f_name).stem.replace("_", " ").strip(),
            "raw_data": lod_raw,
            "rawData": lod_raw,
            "summary": summary,
            "sheets": [
                {
                    **s,
                    "id": f"{file_id}__{s.get('id', f'sheet_{s_idx + 1}')}",
                    "file_id": file_id,
                    "source_file": f_name,
                }
                for s_idx, s in enumerate(cleaned_raw.get("sheets", []))
            ],
            "unit_name": cleaned_raw.get("unit_name", "m"),
            "scale_to_m": cleaned_raw.get("scale_to_m", 1.0),
        })
    try:
        token: Optional[str] = _save_preview_cache(cache_items)
    except Exception:
        token = None
    return out_files, token


def _merge_preview_sync(
    file_items: List[Tuple[Path, str, Path]],
    selected_sheets: List[Dict[str, Any]],
    cached_items: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    files_data: Dict[str, Dict[str, Any]] = {}
    if cached_items is not None:
        for item in cached_items:
            cleaned_raw = _read_gz_json(item["parsed_path"])
            file_id = item["file_id"]
            f_name = item["filename"]
            files_data[file_id] = {
                "file_id": file_id,
                "filename": f_name,
                "raw_data": cleaned_raw,
            }
            files_data[f_name] = files_data[file_id]
    else:
        for idx, (in_path, f_name, sub_dir) in enumerate(file_items):
            cleaned_raw = _parse_cad_path(in_path, sub_dir)
            file_id = f"file_{idx}"
            files_data[file_id] = {
                "file_id": file_id,
                "filename": f_name,
                "raw_data": cleaned_raw,
            }
            files_data[f_name] = files_data[file_id]

    merged_full = merge_dwg_views_to_single_plan(selected_sheets, files_data)
    merged_sheets = merged_full.get("sheets", [])
    target_sheet_id = merged_sheets[0]["id"] if len(merged_sheets) == 1 else "all"
    cleaned_raw = clean_raw_data_to_sheet(merged_full, target_sheet_id)
    summary = _build_summary(cleaned_raw)
    return {
        "name": "Merged CAD Plan",
        "raw_data": cleaned_raw,
        "full_raw_data": merged_full,
        "summary": summary,
        "sheets": merged_sheets,
        "active_sheet_id": target_sheet_id,
        "unit_name": "m",
        "scale_to_m": 1.0,
    }


@router.post("/plans/preview-guest")
async def preview_guest_cad(
    dwg_file: UploadFile = File(...),
    async_job: bool = Query(default=False),
):
    safe_name = _safe_cad_filename(dwg_file.filename)
    if not safe_name:
        raise HTTPException(status_code=400, detail="CAD file is required")
    ext = Path(safe_name).suffix.lower()
    if ext not in (".dwg", ".dxf"):
        raise HTTPException(status_code=400, detail="CAD file must be .dwg or .dxf")

    if async_job:
        job_id, job_dir = _make_job_dir()
        in_path = job_dir / f"input{ext}"
        try:
            written = await _save_upload_to_path(dwg_file, in_path)
            if written == 0:
                shutil.rmtree(job_dir, ignore_errors=True)
                raise HTTPException(status_code=400, detail="Uploaded CAD file is empty")
            _spawn_cad_subprocess_job(job_id, job_dir, {
                "mode": "preview_single",
                "input_path": str(in_path),
                "filename": safe_name,
            })
            return JSONResponse(status_code=202, content={"job_id": job_id, "status": "queued"})
        except HTTPException:
            raise
        except Exception as exc:
            shutil.rmtree(job_dir, ignore_errors=True)
            raise HTTPException(status_code=400, detail=f"Failed to queue CAD preview: {exc}")

    temp_dir = _make_temp_work_dir("guest")
    try:
        in_path = temp_dir / f"input{ext}"
        written = await _save_upload_to_path(dwg_file, in_path)
        if written == 0:
            raise HTTPException(status_code=400, detail="Uploaded CAD file is empty")
        cleaned_raw, preview_token = await run_in_threadpool(_preview_single_sync, in_path, temp_dir, safe_name)
        summary = _build_summary(cleaned_raw)
        return {
            "name": Path(safe_name).stem.replace("_", " ").strip(),
            "dwg_filename": safe_name,
            "preview_token": preview_token,
            "raw_data": cleaned_raw,
            "summary": summary,
            "sheets": cleaned_raw.get("sheets", []),
            "unit_name": cleaned_raw.get("unit_name", "m"),
            "scale_to_m": cleaned_raw.get("scale_to_m", 1.0),
        }
    except HTTPException:
        raise
    except Exception as exc:
        app_logger.exception(
            "Guest CAD preview failed for %s",
            safe_name,
            extra={"category": "cad_pipeline"},
        )
        raise HTTPException(status_code=400, detail=f"Failed to parse CAD file: {exc}")
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


@router.post("/plans/preview-multi")
async def preview_multi_cad(
    dwg_files: List[UploadFile] = File(...),
    async_job: bool = Query(default=False),
):
    valid_files = []
    for f in dwg_files:
        safe_name = _safe_cad_filename(f.filename)
        if safe_name and Path(safe_name).suffix.lower() in (".dwg", ".dxf"):
            valid_files.append((f, safe_name))
    if not valid_files:
        raise HTTPException(status_code=400, detail="At least one .dwg or .dxf file is required")

    if async_job:
        job_id, job_dir = _make_job_dir()
        try:
            spec_files: List[Dict[str, str]] = []
            for idx, (f, safe_name) in enumerate(valid_files):
                ext = Path(safe_name).suffix.lower()
                in_path = job_dir / f"file_{idx}{ext}"
                written = await _save_upload_to_path(f, in_path)
                if written == 0:
                    shutil.rmtree(job_dir, ignore_errors=True)
                    raise HTTPException(status_code=400, detail=f"Uploaded CAD file '{safe_name}' is empty")
                spec_files.append({"input_path": str(in_path), "filename": safe_name})
            _spawn_cad_subprocess_job(job_id, job_dir, {"mode": "preview_multi", "files": spec_files})
            return JSONResponse(status_code=202, content={"job_id": job_id, "status": "queued"})
        except HTTPException:
            raise
        except Exception as exc:
            shutil.rmtree(job_dir, ignore_errors=True)
            raise HTTPException(status_code=400, detail=f"Failed to queue CAD preview: {exc}")

    temp_dir = _make_temp_work_dir("multi_preview")
    try:
        file_items: List[Tuple[Path, str, Path]] = []
        for idx, (f, safe_name) in enumerate(valid_files):
            sub_dir = temp_dir / f"file_{idx}"
            ext = Path(safe_name).suffix.lower()
            in_path = sub_dir / f"input{ext}"
            written = await _save_upload_to_path(f, in_path)
            if written == 0:
                raise HTTPException(status_code=400, detail=f"Uploaded CAD file '{safe_name}' is empty")
            file_items.append((in_path, safe_name, sub_dir))

        out_files, preview_token = await run_in_threadpool(_preview_multi_sync, file_items)
        return {"files": out_files, "preview_token": preview_token}
    except HTTPException:
        raise
    except Exception as exc:
        app_logger.exception(
            "Multi-file guest CAD preview failed",
            extra={"category": "cad_pipeline"},
        )
        raise HTTPException(status_code=400, detail=f"Failed to parse CAD files: {exc}")
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


@router.post("/plans/merge-preview")
async def merge_preview_cad(
    dwg_files: Optional[List[UploadFile]] = File(None),
    sheets_json: str = Form(...),
    active_sheet_id: Optional[str] = Form(None),
    preview_token: Optional[str] = Form(None),
    async_job: bool = Query(default=False),
):
    cached_items = _load_preview_cache(preview_token) if preview_token else None
    valid_files = []
    if cached_items is None:
        for f in (dwg_files or []):
            safe_name = _safe_cad_filename(f.filename)
            if safe_name and Path(safe_name).suffix.lower() in (".dwg", ".dxf"):
                valid_files.append((f, safe_name))
        if not valid_files:
            detail = (
                "Preview session expired — please re-upload the CAD files"
                if preview_token
                else "At least one .dwg or .dxf file is required"
            )
            raise HTTPException(status_code=400, detail=detail)

    try:
        selected_sheets = json.loads(sheets_json)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid sheets_json format")

    if async_job:
        job_id, job_dir = _make_job_dir()
        try:
            spec_files: List[Dict[str, str]] = []
            if cached_items is None:
                for idx, (f, safe_name) in enumerate(valid_files):
                    ext = Path(safe_name).suffix.lower()
                    in_path = job_dir / f"file_{idx}{ext}"
                    written = await _save_upload_to_path(f, in_path)
                    if written == 0:
                        shutil.rmtree(job_dir, ignore_errors=True)
                        raise HTTPException(status_code=400, detail=f"Uploaded CAD file '{safe_name}' is empty")
                    spec_files.append({"input_path": str(in_path), "filename": safe_name})
            _spawn_cad_subprocess_job(job_id, job_dir, {
                "mode": "merge_preview",
                "preview_token": preview_token if cached_items is not None else None,
                "selected_sheets": selected_sheets,
                "files": spec_files,
            })
            return JSONResponse(status_code=202, content={"job_id": job_id, "status": "queued"})
        except HTTPException:
            raise
        except Exception as exc:
            shutil.rmtree(job_dir, ignore_errors=True)
            raise HTTPException(status_code=400, detail=f"Failed to queue CAD merge: {exc}")

    temp_dir = _make_temp_work_dir("merge_preview")
    try:
        file_items: List[Tuple[Path, str, Path]] = []
        if cached_items is None:
            for idx, (f, safe_name) in enumerate(valid_files):
                sub_dir = temp_dir / f"file_{idx}"
                ext = Path(safe_name).suffix.lower()
                in_path = sub_dir / f"input{ext}"
                written = await _save_upload_to_path(f, in_path)
                if written == 0:
                    raise HTTPException(status_code=400, detail=f"Uploaded CAD file '{safe_name}' is empty")
                file_items.append((in_path, safe_name, sub_dir))

        return await run_in_threadpool(_merge_preview_sync, file_items, selected_sheets, cached_items)
    except HTTPException:
        raise
    except Exception as exc:
        app_logger.exception(
            "Merge guest CAD preview failed",
            extra={"category": "cad_pipeline"},
        )
        raise HTTPException(status_code=400, detail=f"Failed to merge CAD files: {exc}")
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


@router.get("/plans/jobs/{job_id}")
def get_cad_job_status(job_id: str):
    if not _PREVIEW_TOKEN_RE.match(job_id.strip()):
        raise HTTPException(status_code=400, detail="Invalid job id")
    job_dir = _cad_jobs_dir() / job_id.strip()
    status_path = job_dir / "status.json"
    if not status_path.exists():
        raise HTTPException(status_code=404, detail="Job not found or expired")

    st = loads_bytes(status_path.read_bytes())
    proc = _ACTIVE_JOB_PROCS.get(job_id)
    if proc is not None:
        rc = proc.poll()
        if rc is not None:
            _ACTIVE_JOB_PROCS.pop(job_id, None)
            st = loads_bytes(status_path.read_bytes())
            if st.get("status") in ("queued", "running"):
                err_detail = f"CAD worker exited unexpectedly (code {rc})"
                if rc == -9:
                    err_detail = "CAD worker ran out of server memory (exit -9). Try saving fewer sheets or simplifying the drawing."
                else:
                    log_path = job_dir / "worker.log"
                    if log_path.exists():
                        tail = log_path.read_text(encoding="utf-8", errors="replace").strip()[-300:]
                        if tail:
                            err_detail = f"{err_detail}: {tail}"
                _write_job_status_atomic(job_dir, status="error", pct=100, stage="Failed", detail=err_detail)
                st = loads_bytes(status_path.read_bytes())
    elif st.get("status") in ("queued", "running") and isinstance(st.get("pid"), int):
        # Cross-worker dead-process check
        try:
            os.kill(int(st["pid"]), 0)
        except ProcessLookupError:
            st = loads_bytes(status_path.read_bytes())
            if st.get("status") in ("queued", "running"):
                err_detail = "CAD worker terminated unexpectedly (likely server memory limit)."
                log_path = job_dir / "worker.log"
                if log_path.exists():
                    tail = log_path.read_text(encoding="utf-8", errors="replace").strip()[-300:]
                    if tail:
                        err_detail = f"{err_detail} ({tail})"
                _write_job_status_atomic(job_dir, status="error", pct=100, stage="Failed", detail=err_detail)
                st = loads_bytes(status_path.read_bytes())
        except PermissionError:
            pass

    return st


@router.get("/plans/jobs/{job_id}/result")
def get_cad_job_result(job_id: str, request: Request):
    if not _PREVIEW_TOKEN_RE.match(job_id.strip()):
        raise HTTPException(status_code=400, detail="Invalid job id")
    job_dir = _cad_jobs_dir() / job_id.strip()
    result_path = job_dir / "result.json.gz"
    if not result_path.exists():
        status_path = job_dir / "status.json"
        if status_path.exists():
            st = loads_bytes(status_path.read_bytes())
            if st.get("status") == "error":
                raise HTTPException(status_code=400, detail=st.get("detail") or "CAD job failed")
            raise HTTPException(status_code=409, detail="CAD job is still running")
        raise HTTPException(status_code=404, detail="Job result not found or expired")

    gz_bytes = result_path.read_bytes()
    accept_enc = (request.headers.get("accept-encoding") or "").lower()
    if "gzip" in accept_enc:
        return Response(
            content=gz_bytes,
            media_type="application/json",
            headers={"Content-Encoding": "gzip", "Vary": "Accept-Encoding"},
        )
    return Response(content=gzip.decompress(gz_bytes), media_type="application/json")


@router.get("/plans")
def list_plans(
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_optional_user_id),
    authorization: Optional[str] = Header(default=None),
):
    uid = _resolve_uid(user_id)
    if not uid:
        if isinstance(authorization, str) and extract_bearer_token(authorization):
            raise HTTPException(status_code=401, detail="Invalid or expired session, please sign in again")
        return {
            "storage_backend": get_storage_backend_name(),
            "projects": [],
            "plans": [],
        }

    stmt = (
        select(Plan)
        .options(
            defer(Plan.structural_estimate_json),
            defer(Plan.measurements_json),
            defer(Plan.sheets_json),
        )
        .where(Plan.user_id == uid)
        .order_by(Plan.updated_at.desc())
    )
    plans = session.exec(stmt).all()
    projects = sorted({p.project_name or "Default Project" for p in plans})
    return {
        "storage_backend": get_storage_backend_name(),
        "projects": projects,
        "plans": [_serialize_plan_card(p) for p in plans],
    }


def _create_merged_plan_sync(
    plan: Plan,
    source_items: List[Tuple[str, bytes, Optional[Dict[str, Any]]]],
    sheets_json: Optional[str],
) -> Dict[str, Any]:
    prefix = f"plans/plan_{plan.id}"
    temp_dir = Path(TMP_WORK_DIR) / f"plan_{plan.id}_merge_{uuid.uuid4().hex[:8]}"
    temp_dir.mkdir(parents=True, exist_ok=True)
    try:
        files_data: Dict[str, Dict[str, Any]] = {}
        for idx, (f_name, f_bytes, preloaded_raw) in enumerate(source_items):
            if preloaded_raw is not None:
                cleaned_entities = preloaded_raw
            else:
                f_path = temp_dir / f_name
                f_path.write_bytes(f_bytes)
                dxf_path, _ = ensure_dxf(f_path, temp_dir)
                doc = load_ezdxf_doc(dxf_path, source_dwg=f_path)
                raw_entities = extract_dxf_raw_entities(dxf_path, doc=doc)
                del doc
                cleaned_entities = clean_raw_data_to_sheet(raw_entities, None)
            file_id = f"file_{idx}"
            files_data[file_id] = {
                "file_id": file_id,
                "filename": f_name,
                "raw_data": cleaned_entities,
                "bytes": f_bytes,
            }
            files_data[f_name] = files_data[file_id]

        custom_sheets_parsed: List[Dict[str, Any]] = []
        if sheets_json and sheets_json.strip():
            try:
                custom_sheets_parsed = json.loads(sheets_json)
            except Exception:
                pass
        if not custom_sheets_parsed:
            for f_id, f_data in files_data.items():
                if not f_id.startswith("file_"):
                    continue
                for s in f_data["raw_data"].get("sheets", []):
                    custom_sheets_parsed.append({
                        **s,
                        "source_file": f_data["filename"],
                        "file_id": f_id,
                    })

        merged_full_raw = merge_dwg_views_to_single_plan(custom_sheets_parsed, files_data)
        merged_sheets = merged_full_raw.get("sheets", [])
        target_sheet_id = merged_sheets[0]["id"] if len(merged_sheets) == 1 else "all"
        cleaned_raw = clean_raw_data_to_sheet(merged_full_raw, target_sheet_id)

        primary_name = source_items[0][0]
        plan.dwg_filename = f"{len(source_items)} DWG Files ({primary_name} + {len(source_items)-1} others)"
        plan.dwg_key = put_object(f"{prefix}/{primary_name}", files_data["file_0"]["bytes"])
        for f_id, f_data in files_data.items():
            if f_id.startswith("file_"):
                put_object(f"{prefix}/sources/{f_data['filename']}", f_data["bytes"])

        if target_sheet_id == "all":
            shared_key = put_json_object(f"{prefix}/parsed.json.gz", cleaned_raw)
            plan.full_parsed_json_key = shared_key
            plan.parsed_json_key = shared_key
        else:
            plan.full_parsed_json_key = put_json_object(f"{prefix}/full_parsed.json.gz", merged_full_raw)
            plan.parsed_json_key = put_json_object(f"{prefix}/cleaned_parsed.json.gz", cleaned_raw)

        del merged_full_raw
        active_sheet = cleaned_raw.get("active_sheet")
        plan.active_sheet_id = active_sheet["id"] if active_sheet else "all"
        plan.active_sheet_name = active_sheet["name"] if active_sheet else f"Merged ({len(merged_sheets)} Views)"
        plan.match_reason = f"Merged {len(merged_sheets)} views from {len(source_items)} DWG files"
        plan.sheets_json = json.dumps(merged_sheets)
        plan.unit_name = "m"
        plan.scale_to_m = 1.0
        plan.summary_json = json.dumps(_build_summary(cleaned_raw))
        plan.storage_backend = get_storage_backend_name()
        return cleaned_raw
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
        gc.collect()


def _build_plan_payload_bytes(
    plan: Plan,
    preloaded_raw: Optional[Dict[str, Any]] = None,
) -> bytes:
    plan_bytes = dumps_bytes(_serialize_plan(plan))
    if preloaded_raw is not None:
        raw_bytes = dumps_bytes(preloaded_raw)
    elif plan.parsed_json_key:
        try:
            raw_bytes = get_decompressed_json_bytes(plan.parsed_json_key)
        except Exception:
            raw_bytes = b"null"
    else:
        raw_bytes = b"null"

    full_bytes = b"null"
    if plan.full_parsed_json_key and plan.full_parsed_json_key != plan.parsed_json_key:
        try:
            full_bytes = get_decompressed_json_bytes(plan.full_parsed_json_key)
        except Exception:
            full_bytes = b"null"
    elif plan.full_parsed_json_key and raw_bytes == b"null":
        try:
            full_bytes = get_decompressed_json_bytes(plan.full_parsed_json_key)
        except Exception:
            full_bytes = b"null"

    return b'{"plan":' + plan_bytes + b',"raw":' + raw_bytes + b',"fullRaw":' + full_bytes + b"}"


def _build_plan_http_response(
    plan: Plan,
    preloaded_raw: Optional[Dict[str, Any]] = None,
) -> Response:
    return Response(
        content=_build_plan_payload_bytes(plan, preloaded_raw=preloaded_raw),
        media_type="application/json",
    )


def _execute_create_plan_sync(
    *,
    session: Session,
    uid: Optional[str],
    default_title: str,
    resolved_project: str,
    resolved_discipline: str,
    name: Optional[str],
    sheets_json: Optional[str],
    active_sheet_id: Optional[str],
    pdf_bytes: Optional[bytes],
    pdf_name: str,
    cached_files: Optional[List[Dict[str, Any]]],
    uploaded_dwg_items: List[Tuple[str, bytes]],
    is_raster_upload: bool,
    status_cb: Optional[Any] = None,
) -> Tuple[Plan, Optional[Dict[str, Any]]]:
    plan = Plan(
        user_id=uid,
        name=default_title,
        project_name=resolved_project,
        discipline=resolved_discipline,
        storage_backend=get_storage_backend_name(),
    )
    session.add(plan)
    session.commit()
    session.refresh(plan)

    prefix = f"plans/plan_{plan.id}"
    cleaned_raw: Optional[Dict[str, Any]] = None

    try:
        if pdf_bytes:
            plan.pdf_filename = pdf_name
            plan.pdf_key = put_object(f"{prefix}/{pdf_name}", pdf_bytes, content_type="application/pdf")

        if cached_files and not is_raster_upload:
            if status_cb:
                status_cb(45, "Isolating & compressing selected sheets...")
            if len(cached_files) > 1:
                source_items = [
                    (
                        Path(c["filename"]).name,
                        Path(c["orig_path"]).read_bytes(),
                        _read_gz_json(c["parsed_path"]),
                    )
                    for c in cached_files
                ]
                cleaned_raw = _create_merged_plan_sync(plan, source_items, sheets_json)
            else:
                c0 = cached_files[0]
                custom_sheets_parsed = None
                if sheets_json and sheets_json.strip():
                    try:
                        custom_sheets_parsed = json.loads(sheets_json)
                    except Exception:
                        pass
                preloaded_raw = _read_gz_json(c0["parsed_path"])
                orig_bytes = Path(c0["orig_path"]).read_bytes()
                cleaned_raw = _process_dwg_for_plan(
                    plan=plan,
                    dwg_bytes=orig_bytes,
                    dwg_filename=Path(c0["filename"]).name,
                    pdf_bytes=pdf_bytes,
                    pdf_filename=pdf_name,
                    custom_sheets=custom_sheets_parsed,
                    preferred_active_sheet_id=active_sheet_id,
                    preloaded_full_raw=preloaded_raw,
                )
                if not (name or "").strip() and plan.active_sheet_name and plan.active_sheet_name != "Full Drawing View":
                    plan.name = plan.active_sheet_name
        elif len(uploaded_dwg_items) > 1:
            if status_cb:
                status_cb(45, "Converting & merging CAD files...")
            source_items = [(fname, fbytes, None) for fname, fbytes in uploaded_dwg_items]
            cleaned_raw = _create_merged_plan_sync(plan, source_items, sheets_json)
        elif len(uploaded_dwg_items) == 1 and is_raster_upload:
            if status_cb:
                status_cb(45, "Processing raster blueprint...")
            raster_name, raster_bytes = uploaded_dwg_items[0]
            plan.dwg_filename = raster_name
            full_raw, cleaned_raw = ingest_raster_blueprint(
                file_bytes=raster_bytes,
                filename=raster_name,
                plan_id=plan.id,
            )
            plan.full_parsed_json_key = put_json_object(f"{prefix}/full_parsed.json.gz", full_raw)
            plan.parsed_json_key = put_json_object(f"{prefix}/cleaned_parsed.json.gz", cleaned_raw)
            active_sheet = cleaned_raw.get("active_sheet")
            plan.sheets_json = json.dumps(full_raw.get("sheets", []))
            plan.active_sheet_id = active_sheet["id"] if active_sheet else "page_1"
            plan.active_sheet_name = active_sheet["name"] if active_sheet else "Page 1"
            plan.match_reason = "Raster blueprint (uncalibrated)"
            plan.unit_name = "px"
            plan.scale_to_m = 1.0
            plan.summary_json = json.dumps({
                "source_kind": "raster",
                "unit_name": "px",
                "scale_to_m": 1.0,
                "is_calibrated": False,
                "total_sheets_in_dwg": len(full_raw.get("sheets", [])),
            })
            plan.storage_backend = get_storage_backend_name()
        elif len(uploaded_dwg_items) == 1:
            if status_cb:
                status_cb(45, "Converting & extracting CAD drawing...")
            dwg_name, dwg_bytes = uploaded_dwg_items[0]
            custom_sheets_parsed = None
            if sheets_json and sheets_json.strip():
                try:
                    custom_sheets_parsed = json.loads(sheets_json)
                except Exception:
                    pass
            cleaned_raw = _process_dwg_for_plan(
                plan=plan,
                dwg_bytes=dwg_bytes,
                dwg_filename=dwg_name,
                pdf_bytes=pdf_bytes,
                pdf_filename=pdf_name,
                custom_sheets=custom_sheets_parsed,
                preferred_active_sheet_id=active_sheet_id,
            )
            if not (name or "").strip() and plan.active_sheet_name and plan.active_sheet_name != "Full Drawing View":
                plan.name = plan.active_sheet_name

        plan.updated_at = datetime.now(timezone.utc)
        session.add(plan)
        session.commit()
        session.refresh(plan)
        return plan, cleaned_raw
    except Exception:
        try:
            session.delete(plan)
            session.commit()
        except Exception:
            session.rollback()
        raise


@router.post("/plans")
async def create_plan(
    dwg_files: Optional[List[UploadFile]] = File(None),
    dwg_file: Optional[UploadFile] = File(None),
    pdf_file: Optional[UploadFile] = File(None),
    name: Optional[str] = Form(None),
    project_name: Optional[str] = Form(None),
    discipline: Optional[str] = Form(None),
    sheets_json: Optional[str] = Form(None),
    active_sheet_id: Optional[str] = Form(None),
    preview_token: Optional[str] = Form(None),
    async_job: bool = Query(default=False),
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    uid = _resolve_uid(user_id)
    collected_dwgs: List[UploadFile] = []
    if dwg_files:
        collected_dwgs.extend([f for f in dwg_files if f and f.filename])
    if dwg_file and dwg_file.filename and dwg_file not in collected_dwgs:
        collected_dwgs.append(dwg_file)

    cached_files = _load_preview_cache(preview_token) if preview_token else None
    if preview_token and cached_files is None and not collected_dwgs and not pdf_file:
        raise HTTPException(
            status_code=400,
            detail="Preview session expired — please retry saving or re-upload the drawing",
        )

    if not collected_dwgs and not cached_files and not pdf_file:
        raise HTTPException(status_code=400, detail="Please upload a DWG/DXF file, a PDF file, or both.")

    dwg_name = ""
    is_raster_upload = (
        len(collected_dwgs) == 1 and is_raster_filename(collected_dwgs[0].filename)
    )
    if is_raster_upload and len(collected_dwgs) > 1:
        raise HTTPException(status_code=400, detail="Upload one PDF or image blueprint at a time")
    for f in collected_dwgs:
        ext = Path(f.filename).suffix.lower()
        if is_raster_filename(f.filename):
            if len(collected_dwgs) > 1:
                raise HTTPException(status_code=400, detail="PDF/image blueprints cannot be merged with DWG files")
        elif ext not in (".dwg", ".dxf"):
            raise HTTPException(
                status_code=400,
                detail=f"File {f.filename} must be .dwg, .dxf, .pdf, .png, .jpg, or .jpeg",
            )
    if collected_dwgs:
        dwg_name = Path(collected_dwgs[0].filename).name
    elif cached_files:
        dwg_name = Path(cached_files[0]["filename"]).name

    pdf_bytes: Optional[bytes] = None
    pdf_name = ""
    if pdf_file and pdf_file.filename:
        ext = Path(pdf_file.filename).suffix.lower()
        if ext != ".pdf":
            raise HTTPException(status_code=400, detail="Associated document must be a .pdf file")
        pdf_name = Path(pdf_file.filename).name
        pdf_bytes = await pdf_file.read()

    uploaded_dwg_items: List[Tuple[str, bytes]] = []
    if not (cached_files and not is_raster_upload):
        for f in collected_dwgs:
            uploaded_dwg_items.append((Path(f.filename).name, await f.read()))

    default_title = (
        (name or "").strip()
        or Path(pdf_name or dwg_name).stem.replace("_", " ").strip()
        or "Untitled Plan"
    )

    proj_stmt = select(Plan.project_name).where(Plan.user_id == uid) if uid else select(Plan.project_name)
    existing_projects = [
        pn for pn in session.exec(proj_stmt).all() if pn and pn != "Default Project"
    ]
    resolved_project = (
        (project_name or "").strip()
        or infer_project_name(dwg_name or pdf_name or default_title, existing_projects)
    )
    raw_disc = (discipline or "").strip().lower()
    resolved_discipline = (
        raw_disc
        if raw_disc in VALID_DISCIPLINES
        else infer_discipline(dwg_name, pdf_name, default_title)
    )

    if async_job:
        job_id, job_dir = _make_job_dir()
        _write_job_status_atomic(job_dir, status="running", pct=28, stage="Saving plan to Cloud Vault...")

        def _bg_save() -> None:
            try:
                def _cb(pct: int, stage: str) -> None:
                    _write_job_status_atomic(job_dir, status="running", pct=pct, stage=stage)

                with Session(engine) as bg_session:
                    bg_plan, bg_cleaned = _execute_create_plan_sync(
                        session=bg_session,
                        uid=uid,
                        default_title=default_title,
                        resolved_project=resolved_project,
                        resolved_discipline=resolved_discipline,
                        name=name,
                        sheets_json=sheets_json,
                        active_sheet_id=active_sheet_id,
                        pdf_bytes=pdf_bytes,
                        pdf_name=pdf_name,
                        cached_files=cached_files,
                        uploaded_dwg_items=uploaded_dwg_items,
                        is_raster_upload=is_raster_upload,
                        status_cb=_cb,
                    )
                    _write_job_status_atomic(job_dir, status="running", pct=92, stage="Packaging plan payload...")
                    payload_bytes = _build_plan_payload_bytes(bg_plan, preloaded_raw=bg_cleaned)
                    del bg_cleaned
                    gc.collect()
                    gz_bytes = gzip.compress(payload_bytes, compresslevel=5)
                    tmp = job_dir / "result.json.gz.tmp"
                    tmp.write_bytes(gz_bytes)
                    os.replace(tmp, job_dir / "result.json.gz")
                    _write_job_status_atomic(job_dir, status="done", pct=100, stage="Plan saved")
            except Exception as exc:
                app_logger.exception("Async create_plan job failed", extra={"category": "cad_pipeline"})
                _write_job_status_atomic(job_dir, status="error", pct=100, stage="Failed", detail=str(exc))

        threading.Thread(target=_bg_save, name=f"plan-save-{job_id[:8]}", daemon=True).start()
        return JSONResponse(status_code=202, content={"job_id": job_id, "status": "queued"})

    try:
        plan, cleaned_raw = await run_in_threadpool(
            _execute_create_plan_sync,
            session=session,
            uid=uid,
            default_title=default_title,
            resolved_project=resolved_project,
            resolved_discipline=resolved_discipline,
            name=name,
            sheets_json=sheets_json,
            active_sheet_id=active_sheet_id,
            pdf_bytes=pdf_bytes,
            pdf_name=pdf_name,
            cached_files=cached_files,
            uploaded_dwg_items=uploaded_dwg_items,
            is_raster_upload=is_raster_upload,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    return _build_plan_http_response(plan, preloaded_raw=cleaned_raw)


def _load_plan_payload(plan: Plan, preloaded_raw: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    raw_data = preloaded_raw
    if raw_data is None and plan.parsed_json_key:
        try:
            raw_data = get_json_object(plan.parsed_json_key)
        except Exception:
            raw_data = None
    full_raw_data = None
    if plan.full_parsed_json_key and plan.full_parsed_json_key != plan.parsed_json_key:
        try:
            full_raw_data = get_json_object(plan.full_parsed_json_key)
        except Exception:
            full_raw_data = None
    elif plan.full_parsed_json_key and raw_data is None:
        try:
            full_raw_data = get_json_object(plan.full_parsed_json_key)
        except Exception:
            full_raw_data = None
    return {
        "plan": _serialize_plan(plan),
        "raw": raw_data,
        "fullRaw": full_raw_data,
    }


@router.get("/plans/{plan_id}")
def get_plan(
    plan_id: int,
    share: Optional[str] = None,
    request: Request = None,  # type: ignore[assignment]
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_optional_user_id),
):
    plan = session.get(Plan, plan_id)
    if not plan:
        raise HTTPException(status_code=404, detail="Plan not found")
    if share and share == plan.share_token:
        return _build_plan_http_response(plan) if request is not None else _load_plan_payload(plan)

    uid = _resolve_uid(user_id)
    if not uid:
        raise HTTPException(status_code=401, detail="Authentication required to access plan")
    if plan.user_id != uid:
        raise HTTPException(status_code=404, detail="Plan not found")
    return _build_plan_http_response(plan) if request is not None else _load_plan_payload(plan)


@router.get("/plans/{plan_id}/raster/{sheet_id}")
def get_plan_raster_sheet(
    plan_id: int,
    sheet_id: str,
    share_token: Optional[str] = None,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_optional_user_id),
):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", sheet_id):
        raise HTTPException(status_code=400, detail="Invalid sheet id")
    plan = session.get(Plan, plan_id)
    if not plan:
        raise HTTPException(status_code=404, detail="Plan not found")
    if not (share_token and share_token == plan.share_token):
        uid = _resolve_uid(user_id)
        if not uid:
            raise HTTPException(status_code=401, detail="Authentication required")
        if plan.user_id != uid:
            raise HTTPException(status_code=404, detail="Plan not found")
    key = f"plans/plan_{plan.id}/raster_{sheet_id}.png"
    try:
        png_bytes = get_object_bytes(key)
    except Exception:
        raise HTTPException(status_code=404, detail="Raster blueprint sheet not found")
    return Response(
        content=png_bytes,
        media_type="image/png",
        headers={"Cache-Control": "private, max-age=3600"},
    )


@router.get("/plans/share/{share_token}")
def get_shared_plan(
    share_token: str,
    request: Request = None,  # type: ignore[assignment]
    session: Session = Depends(get_session),
):
    plan = session.exec(select(Plan).where(Plan.share_token == share_token)).first()
    if not plan:
        raise HTTPException(status_code=404, detail="Shared plan link not found")
    return _build_plan_http_response(plan) if request is not None else _load_plan_payload(plan)


@router.post("/plans/{plan_id}/pdf")
async def attach_or_replace_pdf(
    plan_id: int,
    pdf_file: UploadFile = File(...),
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    """Uploads or replaces the associated PDF for a Plan and re-cleans the DWG to match the PDF view."""
    plan = _get_owned_plan(session, plan_id, user_id)

    if not pdf_file.filename or Path(pdf_file.filename).suffix.lower() != ".pdf":
        raise HTTPException(status_code=400, detail="Please upload a valid .pdf file")

    pdf_name = Path(pdf_file.filename).name
    pdf_bytes = await pdf_file.read()
    prefix = f"plans/plan_{plan.id}"

    if plan.pdf_key and plan.pdf_key != f"{prefix}/{pdf_name}":
        delete_object(plan.pdf_key)

    plan.pdf_filename = pdf_name
    plan.pdf_key = put_object(f"{prefix}/{pdf_name}", pdf_bytes, content_type="application/pdf")

    cleaned_raw = None
    if plan.full_parsed_json_key:
        try:
            full_raw = get_json_object(plan.full_parsed_json_key)
            matched_sheet, reason = match_sheet_for_pdf(
                sheets=full_raw.get("sheets", []),
                raw_texts=full_raw.get("texts", []),
                pdf_bytes=pdf_bytes,
                pdf_filename=pdf_name,
            )
            sheet_id = matched_sheet["id"] if matched_sheet else plan.active_sheet_id
            cleaned_raw = clean_raw_data_to_sheet(full_raw, sheet_id, override_scale_to_m=plan.scale_to_m)
            plan.parsed_json_key = put_json_object(f"{prefix}/cleaned_parsed.json.gz", cleaned_raw)
            if matched_sheet:
                plan.active_sheet_id = matched_sheet["id"]
                plan.active_sheet_name = matched_sheet["name"]
            plan.match_reason = reason
            plan.summary_json = json.dumps(_build_summary(cleaned_raw))
        except Exception:
            pass

    plan.updated_at = datetime.now(timezone.utc)
    session.add(plan)
    session.commit()
    session.refresh(plan)
    return _load_plan_payload(plan, preloaded_raw=cleaned_raw)


@router.post("/plans/{plan_id}/dwg")
async def attach_or_replace_dwg(
    plan_id: int,
    dwg_file: UploadFile = File(...),
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    """Uploads or replaces the DWG/DXF file for a Plan and cleans it to match the associated PDF."""
    plan = _get_owned_plan(session, plan_id, user_id)

    if not dwg_file.filename or Path(dwg_file.filename).suffix.lower() not in (".dwg", ".dxf"):
        raise HTTPException(status_code=400, detail="Please upload a .dwg or .dxf file")

    dwg_name = Path(dwg_file.filename).name
    dwg_bytes = await dwg_file.read()

    pdf_bytes = None
    if plan.pdf_key:
        try:
            pdf_bytes = get_object_bytes(plan.pdf_key)
        except Exception:
            pdf_bytes = None

    try:
        cleaned_raw = await run_in_threadpool(
            _process_dwg_for_plan,
            plan=plan,
            dwg_bytes=dwg_bytes,
            dwg_filename=dwg_name,
            pdf_bytes=pdf_bytes,
            pdf_filename=plan.pdf_filename or "",
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    plan.updated_at = datetime.now(timezone.utc)
    session.add(plan)
    session.commit()
    session.refresh(plan)
    return _load_plan_payload(plan, preloaded_raw=cleaned_raw)


@router.post("/plans/{plan_id}/generate-pdf")
def generate_associated_pdf_from_dwg(
    plan_id: int,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    """Generates a clean vector PDF matching the isolated DWG sheet when the user hasn't uploaded one yet."""
    plan = _get_owned_plan(session, plan_id, user_id)
    if not plan.parsed_json_key:
        raise HTTPException(status_code=404, detail="Plan DWG data not found")

    cleaned_raw = get_json_object(plan.parsed_json_key)
    pdf_bytes = render_sheet_to_pdf_bytes(cleaned_raw, plan.active_sheet_name or plan.name)
    safe_stem = "".join(c if c.isalnum() or c in " -_" else "_" for c in (plan.active_sheet_name or plan.name)).strip()
    pdf_name = f"{safe_stem or 'Plan_View'}.pdf"
    prefix = f"plans/plan_{plan.id}"

    plan.pdf_filename = pdf_name
    plan.pdf_key = put_object(f"{prefix}/{pdf_name}", pdf_bytes, content_type="application/pdf")
    plan.updated_at = datetime.now(timezone.utc)
    session.add(plan)
    session.commit()
    session.refresh(plan)
    return {"plan": _serialize_plan(plan)}


@router.patch("/plans/{plan_id}")
def update_plan_view_or_units(
    plan_id: int,
    req: UpdatePlanRequest,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    """Updates plan name, switches which sheet view from the DWG is isolated, or calibrates measurement units."""
    plan = _get_owned_plan(session, plan_id, user_id)

    if req.name is not None and req.name.strip():
        plan.name = req.name.strip()
    if req.project_name is not None and req.project_name.strip():
        plan.project_name = req.project_name.strip()
    if req.discipline is not None and req.discipline.strip().lower() in VALID_DISCIPLINES:
        plan.discipline = req.discipline.strip().lower()
    if req.sheets is not None:
        plan.sheets_json = json.dumps(req.sheets)
    if req.structural_estimate is not None:
        plan.structural_estimate_json = json.dumps(req.structural_estimate)
    if req.measurements is not None:
        plan.measurements_json = json.dumps(req.measurements)

    cleaned_raw = None
    if (req.sheets is not None or req.active_sheet_id is not None or req.scale_to_m is not None) and plan.full_parsed_json_key:
        full_raw = get_json_object(plan.full_parsed_json_key)
        if full_raw.get("source_kind") == "raster":
            if req.sheets is not None:
                full_raw["sheets"] = req.sheets
            target_sheet_id = req.active_sheet_id if req.active_sheet_id is not None else plan.active_sheet_id
            if req.scale_to_m is not None and req.scale_to_m > 0:
                calibrated_scale = float(req.scale_to_m)
                for sh in full_raw.get("sheets", []):
                    if req.apply_scale_all_sheets or sh.get("id") == target_sheet_id:
                        sh["scale_to_m"] = calibrated_scale
                        sh["is_calibrated"] = True
                full_raw["scale_to_m"] = calibrated_scale
                full_raw["is_calibrated"] = True
            prefix = f"plans/plan_{plan.id}"
            plan.full_parsed_json_key = put_json_object(f"{prefix}/full_parsed.json.gz", full_raw)
            plan.sheets_json = json.dumps(full_raw.get("sheets", []))
            cleaned_raw = build_raster_sheet_payload(full_raw, sheet_id=target_sheet_id)
            plan.parsed_json_key = put_json_object(f"{prefix}/cleaned_parsed.json.gz", cleaned_raw)
            active_sheet = cleaned_raw.get("active_sheet")
            plan.active_sheet_id = active_sheet["id"] if active_sheet else plan.active_sheet_id
            plan.active_sheet_name = active_sheet["name"] if active_sheet else plan.active_sheet_name
            plan.unit_name = cleaned_raw.get("unit_name", plan.unit_name)
            plan.scale_to_m = float(cleaned_raw.get("scale_to_m", plan.scale_to_m))
            plan.match_reason = (
                "Raster blueprint (calibrated)"
                if cleaned_raw.get("is_calibrated")
                else "Raster blueprint (uncalibrated)"
            )
            plan.summary_json = json.dumps({
                "source_kind": "raster",
                "unit_name": plan.unit_name,
                "scale_to_m": plan.scale_to_m,
                "is_calibrated": bool(cleaned_raw.get("is_calibrated")),
                "total_sheets_in_dwg": len(full_raw.get("sheets", [])),
            })
        else:
            if req.sheets is not None:
                full_raw["sheets"] = req.sheets
                prefix = f"plans/plan_{plan.id}"
                plan.full_parsed_json_key = put_json_object(f"{prefix}/full_parsed.json.gz", full_raw)

            target_sheet_id = req.active_sheet_id if req.active_sheet_id is not None else plan.active_sheet_id
            target_scale = req.scale_to_m if req.scale_to_m is not None else plan.scale_to_m

            cleaned_raw = clean_raw_data_to_sheet(
                full_raw,
                sheet_id=target_sheet_id,
                override_scale_to_m=target_scale,
            )
            prefix = f"plans/plan_{plan.id}"
            plan.parsed_json_key = put_json_object(f"{prefix}/cleaned_parsed.json.gz", cleaned_raw)
            active_sheet = cleaned_raw.get("active_sheet")
            plan.active_sheet_id = active_sheet["id"] if active_sheet else "all"
            plan.active_sheet_name = active_sheet["name"] if active_sheet else "Full Uncropped Modelspace"
            if req.active_sheet_id is not None or req.sheets is not None:
                plan.cleaned_dxf_key = None
                plan.match_reason = (
                    f"Isolated view: {active_sheet['name']}"
                    if active_sheet
                    else "Showing full uncropped DWG modelspace"
                )
            plan.unit_name = cleaned_raw.get("unit_name", plan.unit_name)
            plan.scale_to_m = float(cleaned_raw.get("scale_to_m", plan.scale_to_m))
            plan.summary_json = json.dumps(_build_summary(cleaned_raw))

    plan.updated_at = datetime.now(timezone.utc)
    session.add(plan)
    session.commit()
    session.refresh(plan)

    return _load_plan_payload(plan, preloaded_raw=cleaned_raw)


@router.get("/plans/{plan_id}/structural-estimate")
def get_structural_estimate(
    plan_id: int,
    share: Optional[str] = None,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_optional_user_id),
):
    if share:
        plan = session.exec(select(Plan).where(Plan.id == plan_id, Plan.share_token == share)).first()
        if not plan:
            raise HTTPException(status_code=404, detail="Plan not found")
    else:
        plan = _get_owned_plan(session, plan_id, user_id)
    return {
        "plan_id": plan.id,
        "structural_estimate": json.loads(getattr(plan, "structural_estimate_json", "{}") or "{}"),
    }


@router.put("/plans/{plan_id}/structural-estimate")
def save_structural_estimate(
    plan_id: int,
    req: SaveStructuralEstimateRequest,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    plan = _get_owned_plan(session, plan_id, user_id)
    existing_blob = json.loads(getattr(plan, "structural_estimate_json", "{}") or "{}")
    if not isinstance(existing_blob, dict):
        existing_blob = {}
    disciplines_map = dict(existing_blob.get("_disciplines") or {})

    if req.structural_estimate is not None:
        existing_blob = dict(req.structural_estimate)
    for key in ("architectural_estimate", "electrical_estimate", "plumbing_estimate", "fire_estimate"):
        val = getattr(req, key, None)
        if val is not None:
            disciplines_map[key] = val
    if disciplines_map:
        existing_blob["_disciplines"] = disciplines_map

    plan.structural_estimate_json = json.dumps(existing_blob)
    plan.updated_at = datetime.now(timezone.utc)
    session.add(plan)
    session.commit()
    session.refresh(plan)
    serialized = _serialize_plan(plan)
    return {
        "status": "ok",
        "plan_id": plan.id,
        "structural_estimate": serialized["structural_estimate"],
        "architectural_estimate": serialized["architectural_estimate"],
        "electrical_estimate": serialized["electrical_estimate"],
        "plumbing_estimate": serialized["plumbing_estimate"],
        "fire_estimate": serialized["fire_estimate"],
        "discipline_estimates": serialized["discipline_estimates"],
        "updated_at": plan.updated_at.isoformat(),
    }


@router.post("/projects/{project_name}/share-table")
def share_table_with_project(
    project_name: str,
    req: ShareTableRequest,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    uid = _resolve_uid(user_id)
    if not uid:
        raise HTTPException(status_code=401, detail="Authentication required")
    query = select(Plan).where(Plan.project_name == project_name, Plan.user_id == uid)
    plans = session.exec(query).all()
    if not plans:
        raise HTTPException(status_code=404, detail=f"No plans found in project '{project_name}'")

    shared_table = req.table
    table_id = shared_table.get("id")
    updated_count = 0

    for plan in plans:
        est = json.loads(getattr(plan, "structural_estimate_json", "{}") or "{}")
        tables = est.get("scheduleTables", [])
        # Merge or replace existing table with same id
        filtered = [t for t in tables if t.get("id") != table_id]
        filtered.append(shared_table)
        est["scheduleTables"] = filtered
        plan.structural_estimate_json = json.dumps(est)
        plan.updated_at = datetime.now(timezone.utc)
        session.add(plan)
        updated_count += 1

    session.commit()
    return {
        "status": "ok",
        "project_name": project_name,
        "updated_plans": updated_count,
        "table_id": table_id,
    }


@router.get("/plans/{plan_id}/file/{kind}")
def get_plan_file(
    plan_id: int,
    kind: str,
    share: Optional[str] = None,
    token: Optional[str] = None,
    authorization: Optional[str] = Header(default=None),
    session: Session = Depends(get_session),
):
    plan = session.get(Plan, plan_id)
    if not plan:
        raise HTTPException(status_code=404, detail="Plan not found")

    if not (share and share == plan.share_token):
        raw_token = extract_bearer_token(authorization if isinstance(authorization, str) else None) or token
        if not raw_token:
            raise HTTPException(status_code=401, detail="Authentication required")
        try:
            uid = verify_token(raw_token)["id"]
        except Exception:
            raise HTTPException(status_code=401, detail="Invalid or expired session token")
        if plan.user_id != uid:
            raise HTTPException(status_code=404, detail="Plan not found")

    if kind == "pdf":
        if not plan.pdf_key:
            raise HTTPException(status_code=404, detail="No PDF attached to this plan")
        path = get_local_cached_path(plan.pdf_key)
        return FileResponse(
            str(path),
            media_type="application/pdf",
            headers={"Content-Disposition": f'inline; filename="{plan.pdf_filename or "plan.pdf"}"'},
        )
    if kind == "dwg":
        if not plan.dwg_key:
            raise HTTPException(status_code=404, detail="No DWG attached to this plan")
        path = get_local_cached_path(plan.dwg_key)
        return FileResponse(str(path), filename=plan.dwg_filename or path.name)
    if kind == "dxf":
        if not plan.cleaned_dxf_key and plan.dwg_key:
            work_dir = TMP_WORK_DIR / f"dxf_export_{plan.id}"
            work_dir.mkdir(parents=True, exist_ok=True)
            try:
                dwg_src = get_local_cached_path(plan.dwg_key)
                dxf_path, _ = ensure_dxf(dwg_src, work_dir)
                cleaned_dxf_path = work_dir / f"plan_{plan.id}_cleaned.dxf"
                sheets = json.loads(plan.sheets_json or "[]")
                matched = next((s for s in sheets if s.get("id") == plan.active_sheet_id), None)
                if matched and matched.get("bbox"):
                    crop_dxf_file_to_bbox(dxf_path, cleaned_dxf_path, matched["bbox"])
                else:
                    shutil.copy2(dxf_path, cleaned_dxf_path)
                plan.cleaned_dxf_key = put_object(
                    f"plans/plan_{plan.id}/cleaned_view.dxf",
                    cleaned_dxf_path.read_bytes(),
                    content_type="application/dxf",
                )
                session.add(plan)
                session.commit()
            finally:
                shutil.rmtree(work_dir, ignore_errors=True)
        if not plan.cleaned_dxf_key:
            raise HTTPException(status_code=404, detail="No cleaned DXF available")
        path = get_local_cached_path(plan.cleaned_dxf_key)
        stem = Path(plan.dwg_filename or "plan").stem
        return FileResponse(str(path), filename=f"{stem}_cleaned.dxf")

    raise HTTPException(status_code=400, detail="Unsupported file kind")


@router.delete("/plans/{plan_id}")
def delete_plan(
    plan_id: int,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    plan = _get_owned_plan(session, plan_id, user_id)

    for key in (
        plan.dwg_key,
        plan.cleaned_dxf_key,
        plan.full_parsed_json_key,
        plan.parsed_json_key,
        plan.pdf_key,
    ):
        delete_object(key)

    session.delete(plan)
    session.commit()
    return {"deleted": True, "id": plan_id}


@router.patch("/projects/{project_name}")
def rename_project(
    project_name: str,
    req: RenameProjectRequest,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    uid = _resolve_uid(user_id)
    if not uid:
        raise HTTPException(status_code=401, detail="Authentication required")
    decoded_name = urllib.parse.unquote(project_name).strip()
    new_name = req.new_name.strip()
    if not new_name:
        raise HTTPException(status_code=400, detail="Project name cannot be empty")

    stmt = select(Plan).where((Plan.project_name == decoded_name) & (Plan.user_id == uid))
    plans = session.exec(stmt).all()
    if not plans:
        raise HTTPException(status_code=404, detail="Project not found or contains no plans")

    for p in plans:
        p.project_name = new_name
        p.updated_at = datetime.now(timezone.utc)
        session.add(p)
    session.commit()
    return {"renamed": True, "old_name": decoded_name, "new_name": new_name, "count": len(plans)}


@router.delete("/projects/{project_name}")
def delete_project(
    project_name: str,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    uid = _resolve_uid(user_id)
    if not uid:
        raise HTTPException(status_code=401, detail="Authentication required")
    decoded_name = urllib.parse.unquote(project_name).strip()

    stmt = select(Plan).where((Plan.project_name == decoded_name) & (Plan.user_id == uid))
    plans = session.exec(stmt).all()
    if not plans:
        raise HTTPException(status_code=404, detail="Project not found or contains no plans")

    count = len(plans)
    for plan in plans:
        for key in (
            plan.dwg_key,
            plan.cleaned_dxf_key,
            plan.full_parsed_json_key,
            plan.parsed_json_key,
            plan.pdf_key,
        ):
            delete_object(key)
        session.delete(plan)

    session.commit()
    return {"deleted": True, "project_name": decoded_name, "count": count}


@router.post("/plans/ai-clean-sheets")
def api_ai_clean_sheets(
    req: AiCleanSheetsRequest,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_optional_user_id),
):
    return ai_refine_detected_sheets(
        session=session,
        sheets=req.sheets,
        filename=req.filename,
        user_id=user_id,
        plan_id=req.plan_id,
    )


@router.post("/plans/{plan_id}/structural-ai/analyze-sheets")
def api_analyze_sheets_and_specs(
    plan_id: int,
    req: AnalyzeSheetsSpecsRequest,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    _get_owned_plan(session, plan_id, user_id)
    return analyze_sheets_and_specs(session, req.sheets, req.general_notes_texts)


@router.post("/plans/{plan_id}/structural-ai/normalize-tables")
def api_normalize_schedule_tables(
    plan_id: int,
    req: NormalizeTablesRequest,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    _get_owned_plan(session, plan_id, user_id)
    return normalize_schedule_tables(session, req.tables, req.known_layout_marks)


@router.post("/plans/{plan_id}/structural-ai/match-and-audit")
def api_match_sections_and_audit(
    plan_id: int,
    req: MatchSectionsAuditRequest,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    _get_owned_plan(session, plan_id, user_id)
    sec_res = associate_sections_and_callouts(
        session,
        req.members,
        req.section_clusters,
        req.parameters.get("allowedDiameters"),
    )
    audit_res = audit_bbs_is456(session, req.members, req.parameters)
    return {
        "matches": sec_res.get("matches", []),
        "audit": audit_res,
    }


@router.post("/plans/{plan_id}/structural-ai/infer-longitudinal-section")
def api_infer_longitudinal_section(
    plan_id: int,
    req: InferLongitudinalSectionRequest,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    _get_owned_plan(session, plan_id, user_id)
    return infer_longitudinal_section_ai(
        session=session,
        window_texts=req.window_texts,
        candidate_beams=req.candidate_beams,
        scale_to_m=req.scale_to_m,
        spatial_tokens=req.spatial_tokens,
        measured_spans=req.measured_spans,
    )


def _safe_export_filename(plan_name: str, discipline: str, ext: str) -> str:
    raw = f"{plan_name}_{discipline}_takeoff".strip()
    clean = re.sub(r"[^A-Za-z0-9._-]+", "_", raw).strip("_") or "takeoff_report"
    return f"{clean[:80]}.{ext}"


@router.post("/reports/export-xlsx")
def api_export_boq_xlsx(
    payload: ReportExportPayload,
    user_id: Optional[str] = Depends(get_current_user_id),
):
    if not _resolve_uid(user_id):
        raise HTTPException(status_code=401, detail="Authentication required")
    xlsx_bytes = build_boq_xlsx(payload)
    fname = _safe_export_filename(payload.plan_name, payload.discipline, "xlsx")
    return Response(
        content=xlsx_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


@router.post("/reports/export-pdf")
def api_export_takeoff_pdf(
    payload: ReportExportPayload,
    user_id: Optional[str] = Depends(get_current_user_id),
):
    if not _resolve_uid(user_id):
        raise HTTPException(status_code=401, detail="Authentication required")
    try:
        pdf_bytes = build_takeoff_pdf(payload)
    except PayloadTooLargeError as exc:
        raise HTTPException(status_code=413, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    fname = _safe_export_filename(payload.plan_name, payload.discipline, "pdf")
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


def _safe_float(val: Any, default: float = 0.0) -> float:
    try:
        return float(val)
    except (TypeError, ValueError):
        return default


def _extract_plan_master_boq_rows(plan: Plan) -> List[Dict[str, Any]]:
    """Extracts lightweight per-discipline BOQ summary rows from Plan.structural_estimate_json."""
    try:
        est_blob = json.loads(getattr(plan, "structural_estimate_json", "{}") or "{}")
    except Exception:
        est_blob = {}
    if not isinstance(est_blob, dict):
        est_blob = {}

    disciplines_map = est_blob.get("_disciplines", {})
    if not isinstance(disciplines_map, dict):
        disciplines_map = {}

    rows: List[Dict[str, Any]] = []
    plan_updated = plan.updated_at.isoformat() if plan.updated_at else ""

    for disc, key in (
        ("architectural", "architectural_estimate"),
        ("electrical", "electrical_estimate"),
        ("plumbing", "plumbing_estimate"),
        ("fire", "fire_estimate"),
    ):
        disc_blob = disciplines_map.get(key)
        if not isinstance(disc_blob, dict) or not disc_blob:
            continue

        by_sheet = disc_blob.get("by_sheet")
        sheet_breakdown: List[Dict[str, Any]] = []
        total_cost = 0.0

        if isinstance(by_sheet, dict) and by_sheet:
            for sid, rec in by_sheet.items():
                if not isinstance(rec, dict):
                    continue
                summary = rec.get("summary")
                cost = _safe_float(summary.get("totalCost")) if isinstance(summary, dict) else 0.0
                total_cost += cost
                sheet_breakdown.append(
                    {
                        "sheet_id": str(sid),
                        "sheet_name": str(rec.get("sheetName") or sid),
                        "total_cost": round(cost, 2),
                        "updated_at": rec.get("updatedAt"),
                    }
                )
        elif isinstance(disc_blob.get("summary"), dict) and "totalCost" in disc_blob["summary"]:
            cost = _safe_float(disc_blob["summary"].get("totalCost"))
            total_cost = cost
            sheet_breakdown.append(
                {
                    "sheet_id": str(disc_blob.get("active_sheet_id") or "default"),
                    "sheet_name": str(disc_blob.get("sheetName") or plan.active_sheet_name or "Sheet 1"),
                    "total_cost": round(cost, 2),
                    "updated_at": disc_blob.get("updatedAt"),
                }
            )

        if not sheet_breakdown:
            continue

        params = disc_blob.get("parameters")
        currency = (params.get("currency") if isinstance(params, dict) else None) or "₹"
        updated_at = disc_blob.get("updatedAt") or plan_updated
        rows.append(
            {
                "row_id": f"{plan.id}:{disc}",
                "plan_id": plan.id,
                "plan_name": plan.name,
                "discipline": disc,
                "is_estimated": True,
                "total_cost": round(total_cost, 2),
                "currency": str(currency),
                "sheet_count": len(sheet_breakdown),
                "sheet_breakdown": sheet_breakdown,
                "updated_at": str(updated_at),
            }
        )

    # Structural estimate lives at the top level of est_blob (excluding _disciplines)
    has_structural = bool(
        est_blob.get("definedMembers") or est_blob.get("members") or est_blob.get("versions")
    )
    if has_structural:
        versions = est_blob.get("versions") if isinstance(est_blob.get("versions"), list) else []
        latest_ver = versions[-1] if versions and isinstance(versions[-1], dict) else {}
        summary = est_blob.get("summary")
        if isinstance(summary, dict) and "totalCost" in summary:
            total_cost = _safe_float(summary.get("totalCost"))
        else:
            total_cost = _safe_float(latest_ver.get("totalCost"))
        params = est_blob.get("parameters")
        currency = (params.get("currency") if isinstance(params, dict) else None) or "₹"
        updated_at = latest_ver.get("createdAt") or plan_updated
        sheet_name = (
            est_blob.get("sheetName")
            or latest_ver.get("sheetName")
            or plan.active_sheet_name
            or "Structural BBS"
        )
        rows.append(
            {
                "row_id": f"{plan.id}:structural",
                "plan_id": plan.id,
                "plan_name": plan.name,
                "discipline": "structural",
                "is_estimated": True,
                "total_cost": round(total_cost, 2),
                "currency": str(currency),
                "sheet_count": 1,
                "sheet_breakdown": [
                    {
                        "sheet_id": str(est_blob.get("layoutSheetId") or "all"),
                        "sheet_name": str(sheet_name),
                        "total_cost": round(total_cost, 2),
                        "updated_at": str(updated_at),
                    }
                ],
                "updated_at": str(updated_at),
            }
        )

    if not rows:
        primary_disc = (plan.discipline or "architectural").strip().lower() or "architectural"
        rows.append(
            {
                "row_id": f"{plan.id}:{primary_disc}",
                "plan_id": plan.id,
                "plan_name": plan.name,
                "discipline": primary_disc,
                "is_estimated": False,
                "total_cost": 0.0,
                "currency": None,
                "sheet_count": 0,
                "sheet_breakdown": [],
                "updated_at": plan_updated,
            }
        )

    return rows


@router.get("/projects/{project_name}/master-boq")
def get_project_master_boq(
    project_name: str,
    session: Session = Depends(get_session),
    user_id: Optional[str] = Depends(get_current_user_id),
):
    uid = _resolve_uid(user_id)
    if not uid:
        raise HTTPException(status_code=401, detail="Authentication required")

    stmt = select(Plan).where(Plan.user_id == uid).order_by(Plan.updated_at.desc())
    user_plans = session.exec(stmt).all()
    matching_plans = [
        p for p in user_plans if (p.project_name or "Default Project") == project_name
    ]

    rows: List[Dict[str, Any]] = []
    estimated_plan_ids = set()
    for plan in matching_plans:
        plan_rows = _extract_plan_master_boq_rows(plan)
        rows.extend(plan_rows)
        if any(r["is_estimated"] for r in plan_rows):
            estimated_plan_ids.add(plan.id)

    return {
        "project_name": project_name,
        "total_plans": len(matching_plans),
        "estimated_plans": len(estimated_plan_ids),
        "rows": rows,
    }





