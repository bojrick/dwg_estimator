from sqlalchemy import create_engine, event, text

from app.database import DATABASE_URL, _set_sqlite_pragmas, engine


def _read_pragmas(db_engine):
    with db_engine.connect() as conn:
        journal_mode = conn.execute(text("PRAGMA journal_mode")).scalar_one()
        synchronous = conn.execute(text("PRAGMA synchronous")).scalar_one()
        busy_timeout = conn.execute(text("PRAGMA busy_timeout")).scalar_one()
        foreign_keys = conn.execute(text("PRAGMA foreign_keys")).scalar_one()
    return {
        "journal_mode": str(journal_mode).lower(),
        "synchronous": int(synchronous),
        "busy_timeout": int(busy_timeout),
        "foreign_keys": int(foreign_keys),
    }


def test_sqlite_wal_pragmas_on_temp_db(tmp_path):
    db_file = tmp_path / "wal_check.db"
    test_engine = create_engine(f"sqlite:///{db_file}", connect_args={"check_same_thread": False})
    event.listen(test_engine, "connect", _set_sqlite_pragmas)
    try:
        pragmas = _read_pragmas(test_engine)
        assert pragmas["journal_mode"] == "wal"
        assert pragmas["synchronous"] == 1  # NORMAL
        assert pragmas["busy_timeout"] == 30000
        assert pragmas["foreign_keys"] == 1
    finally:
        test_engine.dispose()


def test_app_engine_sqlite_wal_enabled():
    if not DATABASE_URL.startswith("sqlite"):
        return
    pragmas = _read_pragmas(engine)
    assert pragmas["journal_mode"] == "wal"
    assert pragmas["synchronous"] == 1
    assert pragmas["busy_timeout"] == 30000
    assert pragmas["foreign_keys"] == 1
