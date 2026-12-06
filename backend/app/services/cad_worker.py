"""Isolated subprocess worker for heavy DWG/DXF parsing.

Runs with lowered CPU priority (nice +10), cross-worker flock serialization,
and exits immediately after writing gzipped JSON so 100% of ezdxf heap memory
is returned to the OS instead of bloating Gunicorn workers.
"""

import contextlib
import gc
import gzip
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time
from typing import Any, Dict, List, Optional, Tuple

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    fcntl = None  # type: ignore

from app.database import STORAGE_DIR
from app.services.dwg_converter import ensure_dxf, load_ezdxf_doc
from app.services.dxf_parser import (
    build_preview_lod_raw,
    clean_raw_data_to_sheet,
    extract_dxf_raw_entities,
    merge_dwg_views_to_single_plan,
)
from app.services.fast_json import dumps_bytes, loads_bytes
from app.services.logger import app_logger


def write_job_status(
    job_dir: Path,
    *,
    status: str,
    pct: int,
    stage: str,
    detail: Optional[str] = None,
    pid: Optional[int] = None,
) -> None:
    payload: Dict[str, Any] = {
        "status": status,
        "pct": max(0, min(100, int(pct))),
        "stage": stage,
        "updated_at": time.time(),
    }
    if detail:
        payload["detail"] = detail
    if pid is not None:
        payload["pid"] = pid
    tmp = job_dir / "status.json.tmp"
    tmp.write_bytes(dumps_bytes(payload))
    os.replace(tmp, job_dir / "status.json")


def _write_gz_result(job_dir: Path, payload: Any) -> None:
    gz_bytes = gzip.compress(dumps_bytes(payload), compresslevel=5)
    tmp = job_dir / "result.json.gz.tmp"
    tmp.write_bytes(gz_bytes)
    os.replace(tmp, job_dir / "result.json.gz")


@contextlib.contextmanager
def _cad_worker_lock():
    if fcntl is None:
        yield
        return
    lock_path = STORAGE_DIR / ".cad_worker.lock"
    try:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        fh = lock_path.open("a+")
    except OSError:
        fh = (Path(tempfile.gettempdir()) / "planvault_cad_worker.lock").open("a+")
    try:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        yield
    finally:
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        fh.close()


def _parse_with_progress(
    in_path: Path,
    work_dir: Path,
    job_dir: Path,
    pid: int,
    pct_base: int = 28,
    pct_span: int = 58,
    label_prefix: str = "",
) -> Dict[str, Any]:
    work_dir.mkdir(parents=True, exist_ok=True)
    is_dwg = in_path.suffix.lower() == ".dwg"
    write_job_status(
        job_dir,
        status="running",
        pct=pct_base,
        stage=f"{label_prefix}{'Converting DWG binary to DXF...' if is_dwg else 'Loading DXF file...'}",
        pid=pid,
    )
    dxf_path, _ = ensure_dxf(in_path, work_dir)

    write_job_status(
        job_dir,
        status="running",
        pct=pct_base + int(pct_span * 0.25),
        stage=f"{label_prefix}Reading CAD document structure...",
        pid=pid,
    )
    doc = load_ezdxf_doc(dxf_path, source_dwg=in_path)

    write_job_status(
        job_dir,
        status="running",
        pct=pct_base + int(pct_span * 0.55),
        stage=f"{label_prefix}Extracting layers, blocks & sheet frames...",
        pid=pid,
    )
    raw_data = extract_dxf_raw_entities(dxf_path, doc=doc)
    del doc
    gc.collect()
    cleaned_raw = clean_raw_data_to_sheet(raw_data, None)
    if cleaned_raw is not raw_data:
        del raw_data
        gc.collect()
    return cleaned_raw


def run_job(job_dir: Path) -> int:
    try:
        os.nice(10)
    except Exception:
        pass

    pid = os.getpid()
    spec = loads_bytes((job_dir / "job_spec.json").read_bytes())
    mode = spec["mode"]

    from app.routers import plans as plans_router_mod
    from app.routers.plans import (
        _build_summary,
        _load_preview_cache,
        _read_gz_json,
        _save_preview_cache,
    )

    override_tmp = os.getenv("PLANVAULT_TMP_WORK_DIR")
    if override_tmp:
        plans_router_mod.TMP_WORK_DIR = Path(override_tmp)

    write_job_status(job_dir, status="running", pct=24, stage="Waiting for CAD parser slot...", pid=pid)
    work_dir = job_dir / "work"
    work_dir.mkdir(parents=True, exist_ok=True)

    try:
        with _cad_worker_lock():
            if mode == "preview_single":
                in_path = Path(spec["input_path"])
                safe_name = spec["filename"]
                cleaned_raw = _parse_with_progress(in_path, work_dir, job_dir, pid)
                write_job_status(job_dir, status="running", pct=88, stage="Caching lossless drawing & building preview...", pid=pid)
                try:
                    preview_token: Optional[str] = _save_preview_cache([(in_path, safe_name, cleaned_raw)])
                except Exception:
                    preview_token = None
                summary = _build_summary(cleaned_raw)
                lod_raw = build_preview_lod_raw(cleaned_raw)
                sheets = cleaned_raw.get("sheets", [])
                unit_name = cleaned_raw.get("unit_name", "m")
                scale_to_m = cleaned_raw.get("scale_to_m", 1.0)
                del cleaned_raw
                gc.collect()
                _write_gz_result(job_dir, {
                    "name": Path(safe_name).stem.replace("_", " ").strip(),
                    "dwg_filename": safe_name,
                    "preview_token": preview_token,
                    "raw_data": lod_raw,
                    "summary": summary,
                    "sheets": sheets,
                    "unit_name": unit_name,
                    "scale_to_m": scale_to_m,
                })
                write_job_status(job_dir, status="done", pct=100, stage="Preview ready", pid=pid)
                return 0

            if mode == "preview_multi":
                items = spec["files"]
                total = max(1, len(items))
                out_files: List[Dict[str, Any]] = []
                cache_items: List[Tuple[Path, str, Dict[str, Any]]] = []
                for idx, item in enumerate(items):
                    in_path = Path(item["input_path"])
                    f_name = item["filename"]
                    sub_work = work_dir / f"file_{idx}"
                    base = 25 + int((idx / total) * 60)
                    span = max(10, int(60 / total))
                    cleaned_raw = _parse_with_progress(
                        in_path,
                        sub_work,
                        job_dir,
                        pid,
                        pct_base=base,
                        pct_span=span,
                        label_prefix=f"[{idx + 1}/{total}] ",
                    )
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
                write_job_status(job_dir, status="running", pct=88, stage="Caching lossless drawings...", pid=pid)
                try:
                    preview_token = _save_preview_cache(cache_items)
                except Exception:
                    preview_token = None
                del cache_items
                gc.collect()
                _write_gz_result(job_dir, {"files": out_files, "preview_token": preview_token})
                write_job_status(job_dir, status="done", pct=100, stage="Preview ready", pid=pid)
                return 0

            if mode == "merge_preview":
                selected_sheets = spec["selected_sheets"]
                preview_token = spec.get("preview_token")
                cached_items = _load_preview_cache(preview_token) if preview_token else None
                files_data: Dict[str, Dict[str, Any]] = {}
                if cached_items is not None:
                    write_job_status(job_dir, status="running", pct=45, stage="Merging selected sheet views...", pid=pid)
                    for item in cached_items:
                        cleaned_raw = _read_gz_json(item["parsed_path"])
                        fid = item["file_id"]
                        fname = item["filename"]
                        files_data[fid] = {"file_id": fid, "filename": fname, "raw_data": cleaned_raw}
                        files_data[fname] = files_data[fid]
                else:
                    for idx, item in enumerate(spec.get("files") or []):
                        in_path = Path(item["input_path"])
                        fname = item["filename"]
                        cleaned_raw = _parse_with_progress(
                            in_path,
                            work_dir / f"file_{idx}",
                            job_dir,
                            pid,
                            pct_base=28,
                            pct_span=45,
                            label_prefix=f"[{idx + 1}] ",
                        )
                        fid = f"file_{idx}"
                        files_data[fid] = {"file_id": fid, "filename": fname, "raw_data": cleaned_raw}
                        files_data[fname] = files_data[fid]

                write_job_status(job_dir, status="running", pct=82, stage="Aligning & normalizing merged views...", pid=pid)
                merged_full = merge_dwg_views_to_single_plan(selected_sheets, files_data)
                merged_sheets = merged_full.get("sheets", [])
                target_sheet_id = merged_sheets[0]["id"] if len(merged_sheets) == 1 else "all"
                cleaned_raw = clean_raw_data_to_sheet(merged_full, target_sheet_id)
                summary = _build_summary(cleaned_raw)
                _write_gz_result(job_dir, {
                    "name": "Merged CAD Plan",
                    "raw_data": cleaned_raw,
                    "full_raw_data": merged_full,
                    "summary": summary,
                    "sheets": merged_sheets,
                    "active_sheet_id": target_sheet_id,
                    "unit_name": "m",
                    "scale_to_m": 1.0,
                })
                write_job_status(job_dir, status="done", pct=100, stage="Merge ready", pid=pid)
                return 0

            raise ValueError(f"Unknown CAD worker mode: {mode}")
    except Exception as exc:
        app_logger.exception("CAD worker job failed (%s)", mode, extra={"category": "cad_pipeline"})
        write_job_status(job_dir, status="error", pct=100, stage="Failed", detail=str(exc), pid=pid)
        return 1
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit("Usage: python -m app.services.cad_worker <job_dir>")
    raise SystemExit(run_job(Path(sys.argv[1])))
