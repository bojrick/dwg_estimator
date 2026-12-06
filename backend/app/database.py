import os
from pathlib import Path
from dotenv import load_dotenv
from sqlalchemy import event, inspect, text
from sqlalchemy.orm import defer
from sqlmodel import SQLModel, Session, create_engine, select

BASE_DIR = Path(__file__).resolve().parent.parent.parent
load_dotenv(BASE_DIR / "backend" / ".env")
load_dotenv(BASE_DIR / "backend" / ".env.production")
load_dotenv(BASE_DIR / ".env")

STORAGE_DIR = Path(os.getenv("STORAGE_DIR", str(BASE_DIR / "storage")))
CLOUD_FALLBACK_DIR = STORAGE_DIR / "cloud"
TMP_WORK_DIR = STORAGE_DIR / "tmp"

STORAGE_DIR.mkdir(parents=True, exist_ok=True)
CLOUD_FALLBACK_DIR.mkdir(parents=True, exist_ok=True)
TMP_WORK_DIR.mkdir(parents=True, exist_ok=True)

DB_PATH = STORAGE_DIR / "plan_vault.db"
_raw_db_url = (os.getenv("DATABASE_URL") or "").strip()
if _raw_db_url.startswith("postgres://"):
    _raw_db_url = "postgresql://" + _raw_db_url[len("postgres://") :]
DATABASE_URL = _raw_db_url or f"sqlite:///{DB_PATH}"

engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False, "timeout": 30} if DATABASE_URL.startswith("sqlite") else {},
    pool_pre_ping=not DATABASE_URL.startswith("sqlite"),
    echo=False,
)

if DATABASE_URL.startswith("sqlite"):
    @event.listens_for(engine, "connect")
    def _set_sqlite_pragmas(dbapi_connection, _connection_record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA synchronous=NORMAL")
        cursor.execute("PRAGMA busy_timeout=30000")
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()


def _add_column_if_missing(conn, cols: set, col_name: str, ddl: str) -> None:
    if col_name not in cols:
        try:
            conn.execute(text(ddl))
        except Exception:
            # Guard against concurrent worker startup race adding the same column
            pass


def init_db() -> None:
    SQLModel.metadata.create_all(engine)
    with engine.begin() as conn:
        cols = {c["name"] for c in inspect(conn).get_columns("plan")}
        _add_column_if_missing(conn, cols, "project_name", "ALTER TABLE plan ADD COLUMN project_name VARCHAR NOT NULL DEFAULT 'Default Project'")
        _add_column_if_missing(conn, cols, "discipline", "ALTER TABLE plan ADD COLUMN discipline VARCHAR NOT NULL DEFAULT 'architectural'")
        _add_column_if_missing(conn, cols, "user_id", "ALTER TABLE plan ADD COLUMN user_id VARCHAR")
        _add_column_if_missing(conn, cols, "structural_estimate_json", "ALTER TABLE plan ADD COLUMN structural_estimate_json TEXT NOT NULL DEFAULT '{}'")
        _add_column_if_missing(conn, cols, "measurements_json", "ALTER TABLE plan ADD COLUMN measurements_json TEXT NOT NULL DEFAULT '[]'")
        try:
            conn.execute(text("CREATE INDEX IF NOT EXISTS ix_plan_user_updated ON plan (user_id, updated_at DESC)"))
        except Exception:
            pass

    from app.models.schema import Plan, User
    from app.services.auth import is_supabase_enabled
    from app.services.dxf_parser import infer_discipline, infer_project_name

    with Session(engine) as session:
        users = session.exec(select(User)).all()
        valid_uids = {u.id for u in users}
        supabase_enabled = is_supabase_enabled()
        plans = session.exec(
            select(Plan)
            .options(
                defer(Plan.structural_estimate_json),
                defer(Plan.measurements_json),
                defer(Plan.sheets_json),
            )
            .order_by(Plan.id)
        ).all()
        known_projects = [p.project_name for p in plans if p.project_name and p.project_name != "Default Project"]
        dirty = False
        for p in plans:
            if len(users) == 1 and (not p.user_id or (not supabase_enabled and p.user_id not in valid_uids)):
                p.user_id = users[0].id
                dirty = True
            src_name = p.dwg_filename or p.pdf_filename or p.name
            if not p.project_name or p.project_name == "Default Project":
                inferred_proj = infer_project_name(src_name, known_projects)
                if inferred_proj != p.project_name:
                    p.project_name = inferred_proj
                    if inferred_proj not in known_projects and inferred_proj != "Default Project":
                        known_projects.append(inferred_proj)
                    dirty = True
            inferred_disc = infer_discipline(p.dwg_filename, p.pdf_filename, p.name)
            if p.discipline == "architectural" and inferred_disc != "architectural":
                p.discipline = inferred_disc
                dirty = True
        if dirty:
            session.commit()


def get_session():
    with Session(engine) as session:
        yield session
