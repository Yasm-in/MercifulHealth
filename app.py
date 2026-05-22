"""
Merciful Health CRM  ·  v3.0
════════════════════════════════════════════════════════════════
A production-grade patient lifecycle management system built
for small-to-medium healthcare clinics.

Architecture decisions
──────────────────────
• Application-factory pattern  (create_app) — fully testable, 12-factor compliant
• Blueprint registration        — clean separation of concerns
• Per-request SQLite connection via Flask g — no global state
• WAL journal mode + FK enforcement + 5 targeted indexes
• Schema versioning via user_version PRAGMA  — safe zero-downtime migrations
• Structured JSON logging via Python logging  — grep-friendly in production
• Security headers on every response
• Input validation layer shared by create + update routes
• Consistent {"data"|"error", "meta"} JSON envelope on every endpoint
• /api/health liveness probe (Docker / k8s ready)
• /api/metrics summary for monitoring dashboards
"""

import csv
import json
import logging
import re
import sqlite3
import sys
from datetime import datetime, timezone
from io import StringIO
from pathlib import Path
from typing import Any

from flask import (
    Blueprint, Flask, Response, g,
    jsonify, render_template, request,
)

# ─────────────────────────────────────────────
# Constants
# ─────────────────────────────────────────────
BASE_DIR        = Path(__file__).parent
DB_PATH         = BASE_DIR / "crm.db"
SCHEMA_VERSION  = 3        # bump when DDL changes
PAGE_SIZE       = 20
MAX_SEARCH_LEN  = 100

VALID_STATUSES  = ("New", "In Treatment", "Follow-up Needed", "Closed")
STATUS_SET      = set(VALID_STATUSES)
DATE_RE         = re.compile(r"^\d{4}-\d{2}-\d{2}$")

PRIORITY_LEVELS = ("Low", "Medium", "High", "Urgent")
PRIORITY_SET    = set(PRIORITY_LEVELS)

# ─────────────────────────────────────────────
# Structured logger
# ─────────────────────────────────────────────
class _JSONFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "ts":      datetime.now(timezone.utc).isoformat(),
            "level":   record.levelname,
            "msg":     record.getMessage(),
            "logger":  record.name,
        }
        if record.exc_info:
            payload["exc"] = self.formatException(record.exc_info)
        return json.dumps(payload)


def _configure_logging(debug: bool = False) -> None:
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(_JSONFormatter())
    root = logging.getLogger()
    root.handlers = [handler]
    root.setLevel(logging.DEBUG if debug else logging.INFO)


logger = logging.getLogger("crm")


# ─────────────────────────────────────────────
# Database helpers
# ─────────────────────────────────────────────
def _open_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=5000")   # wait up to 5 s on lock
    return conn


def get_db() -> sqlite3.Connection:
    """Return the per-request connection, creating it on first access."""
    if "db" not in g:
        g.db = _open_connection()
    return g.db


def _migrate(conn: sqlite3.Connection) -> None:
    """
    Idempotent schema migrations keyed on PRAGMA user_version.
    Each block is only executed once.
    """
    version = conn.execute("PRAGMA user_version").fetchone()[0]

    if version < 1:
        logger.info("Applying schema migration v1")
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS patients (
                id              INTEGER PRIMARY KEY AUTOINCREMENT,
                full_name       TEXT    NOT NULL CHECK(length(full_name)  BETWEEN 1 AND 120),
                phone           TEXT    NOT NULL CHECK(length(phone)      BETWEEN 5 AND 30),
                status          TEXT    NOT NULL
                                        CHECK(status IN ('New','In Treatment','Follow-up Needed','Closed')),
                notes           TEXT    DEFAULT '',
                next_follow_up  TEXT    DEFAULT '',
                created_at      TEXT    NOT NULL,
                updated_at      TEXT    NOT NULL
            );
            CREATE TABLE IF NOT EXISTS activity_logs (
                id          INTEGER PRIMARY KEY AUTOINCREMENT,
                patient_id  INTEGER REFERENCES patients(id) ON DELETE SET NULL,
                action      TEXT NOT NULL,
                description TEXT NOT NULL,
                meta        TEXT DEFAULT '{}',
                created_at  TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_patients_status   ON patients(status);
            CREATE INDEX IF NOT EXISTS idx_patients_followup ON patients(next_follow_up);
            CREATE INDEX IF NOT EXISTS idx_patients_search   ON patients(full_name, phone);
            CREATE INDEX IF NOT EXISTS idx_logs_patient      ON activity_logs(patient_id);
            CREATE INDEX IF NOT EXISTS idx_logs_created      ON activity_logs(created_at DESC);
            PRAGMA user_version = 1;
        """)

    if version < 2:
        logger.info("Applying schema migration v2")
        conn.executescript("""
            ALTER TABLE patients ADD COLUMN priority TEXT DEFAULT 'Medium';
            ALTER TABLE patients ADD COLUMN date_of_birth TEXT DEFAULT '';
            ALTER TABLE patients ADD COLUMN email TEXT DEFAULT '';
            PRAGMA user_version = 2;
        """)

    if version < 3:
        logger.info("Applying schema migration v3")
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS patient_tags (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
                tag        TEXT    NOT NULL,
                UNIQUE(patient_id, tag)
            );
            CREATE INDEX IF NOT EXISTS idx_tags_patient ON patient_tags(patient_id);
            CREATE INDEX IF NOT EXISTS idx_tags_tag     ON patient_tags(tag);
            PRAGMA user_version = 3;
        """)

    conn.commit()


def init_db() -> None:
    conn = _open_connection()
    _migrate(conn)
    conn.close()
    logger.info("Database initialised at %s (schema v%d)", DB_PATH, SCHEMA_VERSION)


# ─────────────────────────────────────────────
# Shared utilities
# ─────────────────────────────────────────────
def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat()


def ok(data: Any, code: int = 200, meta: dict | None = None) -> tuple:
    body: dict[str, Any] = {"data": data}
    if meta:
        body["meta"] = meta
    return jsonify(body), code


def err(message: str, code: int = 400, details: Any = None) -> tuple:
    body: dict[str, Any] = {"error": message}
    if details is not None:
        body["details"] = details
    return jsonify(body), code


def log_action(conn: sqlite3.Connection, patient_id: int,
               action: str, description: str, meta: dict | None = None) -> None:
    conn.execute(
        "INSERT INTO activity_logs (patient_id, action, description, meta, created_at) VALUES (?,?,?,?,?)",
        (patient_id, action, description, json.dumps(meta or {}), utcnow()),
    )


# ─────────────────────────────────────────────
# Validation
# ─────────────────────────────────────────────
def validate_patient_payload(payload: dict, require_all: bool = True) -> tuple[dict, list[str]]:
    """
    Validate and sanitise patient fields.
    Returns (clean_data, errors_list).
    When require_all=False (PATCH), missing fields are skipped.
    """
    clean   : dict[str, Any] = {}
    errors  : list[str]       = []

    full_name = (payload.get("full_name") or "").strip()[:120]
    phone     = (payload.get("phone")     or "").strip()[:30]
    status    = (payload.get("status")    or "").strip()
    notes     = (payload.get("notes")     or "").strip()[:4000]
    follow_up = (payload.get("next_follow_up") or "").strip()
    priority  = (payload.get("priority")  or "").strip()
    dob       = (payload.get("date_of_birth") or "").strip()
    email     = (payload.get("email")     or "").strip()[:120]

    if require_all or payload.get("full_name") is not None:
        if not full_name:
            errors.append("full_name is required")
        else:
            clean["full_name"] = full_name

    if require_all or payload.get("phone") is not None:
        if not phone:
            errors.append("phone is required")
        else:
            clean["phone"] = phone

    if require_all or payload.get("status") is not None:
        if not status:
            errors.append("status is required")
        elif status not in STATUS_SET:
            errors.append(f"status must be one of: {', '.join(VALID_STATUSES)}")
        else:
            clean["status"] = status

    if follow_up:
        if not DATE_RE.match(follow_up):
            errors.append("next_follow_up must be YYYY-MM-DD")
        else:
            clean["next_follow_up"] = follow_up
    elif not require_all and "next_follow_up" in payload:
        clean["next_follow_up"] = ""   # explicit clear

    if priority:
        if priority not in PRIORITY_SET:
            errors.append(f"priority must be one of: {', '.join(PRIORITY_LEVELS)}")
        else:
            clean["priority"] = priority

    if dob:
        if not DATE_RE.match(dob):
            errors.append("date_of_birth must be YYYY-MM-DD")
        else:
            clean["date_of_birth"] = dob

    if notes or not require_all:
        clean["notes"] = notes

    if email:
        # Very light email check — server is not the final authority
        if "@" not in email:
            errors.append("email appears invalid")
        else:
            clean["email"] = email

    return clean, errors


# ─────────────────────────────────────────────
# Blueprints
# ─────────────────────────────────────────────
pages_bp    = Blueprint("pages",    __name__)
patients_bp = Blueprint("patients", __name__, url_prefix="/api/patients")
stats_bp    = Blueprint("stats",    __name__, url_prefix="/api")


# ── Pages ────────────────────────────────────
@pages_bp.get("/")
def home():
    return render_template("index.html")


# ── Health / metrics ─────────────────────────
@stats_bp.get("/health")
def health():
    """Liveness probe. Returns 200 as long as DB is reachable."""
    try:
        get_db().execute("SELECT 1").fetchone()
        return ok({"status": "ok", "ts": utcnow()})
    except Exception as exc:  # noqa: BLE001
        logger.error("Health check failed: %s", exc)
        return err("database unreachable", 503)


@stats_bp.get("/dashboard")
def dashboard():
    db = get_db()
    summary = db.execute("""
        SELECT
            COUNT(*)                                                        AS total_patients,
            SUM(CASE WHEN status = 'New'              THEN 1 ELSE 0 END)   AS new_patients,
            SUM(CASE WHEN status = 'In Treatment'     THEN 1 ELSE 0 END)   AS in_treatment,
            SUM(CASE WHEN status = 'Follow-up Needed' THEN 1 ELSE 0 END)   AS follow_up_needed,
            SUM(CASE WHEN status = 'Closed'           THEN 1 ELSE 0 END)   AS closed_cases,
            SUM(CASE WHEN priority = 'Urgent'         THEN 1 ELSE 0 END)   AS urgent_cases
        FROM patients
    """).fetchone()

    overdue = db.execute(
        "SELECT COUNT(*) FROM patients "
        "WHERE next_follow_up != '' AND next_follow_up < date('now') AND status != 'Closed'"
    ).fetchone()[0]

    due_today = db.execute(
        "SELECT COUNT(*) FROM patients "
        "WHERE next_follow_up = date('now') AND status != 'Closed'"
    ).fetchone()[0]

    recent = db.execute("""
        SELECT al.action, al.description, al.created_at, al.meta,
               p.full_name, p.id AS patient_id
        FROM   activity_logs al
        LEFT JOIN patients p ON p.id = al.patient_id
        ORDER BY al.created_at DESC
        LIMIT  12
    """).fetchall()

    # 30-day trend
    trend = db.execute("""
        SELECT substr(created_at,1,10) AS day, COUNT(*) AS count
        FROM   patients
        WHERE  created_at >= date('now','-29 days')
        GROUP  BY day
        ORDER  BY day
    """).fetchall()

    return ok({
        "summary": {
            **dict(summary),
            "overdue_followups": overdue,
            "due_today":         due_today,
        },
        "recent_activity": [dict(r) for r in recent],
        "trend":           [dict(r) for r in trend],
    })


@stats_bp.get("/metrics")
def metrics():
    """Aggregate stats for monitoring / portfolio showcase."""
    db = get_db()
    by_status = db.execute("""
        SELECT status, COUNT(*) AS count FROM patients GROUP BY status
    """).fetchall()
    by_priority = db.execute("""
        SELECT priority, COUNT(*) AS count FROM patients GROUP BY priority
    """).fetchall()
    top_tags = db.execute("""
        SELECT tag, COUNT(*) AS count FROM patient_tags GROUP BY tag ORDER BY count DESC LIMIT 10
    """).fetchall()
    return ok({
        "by_status":   [dict(r) for r in by_status],
        "by_priority": [dict(r) for r in by_priority],
        "top_tags":    [dict(r) for r in top_tags],
    })


# ── Patients CRUD ─────────────────────────────
@patients_bp.get("")
def list_patients():
    raw_page   = request.args.get("page", "1")
    status_f   = request.args.get("status", "").strip()
    priority_f = request.args.get("priority", "").strip()
    search     = request.args.get("search", "").strip()[:MAX_SEARCH_LEN]
    sort_by    = request.args.get("sort", "created_at")
    sort_dir   = request.args.get("dir", "desc").lower()
    tag_f      = request.args.get("tag", "").strip()

    try:
        page = max(1, int(raw_page))
    except ValueError:
        page = 1

    if sort_by not in {"created_at", "full_name", "next_follow_up", "status", "priority"}:
        sort_by = "created_at"
    if sort_dir not in {"asc", "desc"}:
        sort_dir = "desc"

    conds, params = [], []

    if status_f:
        if status_f not in STATUS_SET:
            return err("Invalid status filter")
        conds.append("p.status = ?")
        params.append(status_f)

    if priority_f:
        if priority_f not in PRIORITY_SET:
            return err("Invalid priority filter")
        conds.append("p.priority = ?")
        params.append(priority_f)

    if search:
        conds.append("(p.full_name LIKE ? OR p.phone LIKE ? OR p.notes LIKE ? OR p.email LIKE ?)")
        like = f"%{search}%"
        params.extend([like, like, like, like])

    if tag_f:
        conds.append("EXISTS(SELECT 1 FROM patient_tags pt WHERE pt.patient_id=p.id AND pt.tag=?)")
        params.append(tag_f)

    where = f"WHERE {' AND '.join(conds)}" if conds else ""

    db    = get_db()
    total = db.execute(f"SELECT COUNT(*) FROM patients p {where}", params).fetchone()[0]
    pages = max(1, -(-total // PAGE_SIZE))

    rows  = db.execute(
        f"SELECT p.* FROM patients p {where} "
        f"ORDER BY p.{sort_by} {sort_dir} "
        f"LIMIT ? OFFSET ?",
        params + [PAGE_SIZE, (page - 1) * PAGE_SIZE],
    ).fetchall()

    # Attach tags for each patient in this page
    patient_list = [dict(r) for r in rows]
    if patient_list:
        ids        = [p["id"] for p in patient_list]
        tag_rows   = db.execute(
            f"SELECT patient_id, tag FROM patient_tags WHERE patient_id IN ({','.join('?'*len(ids))})",
            ids,
        ).fetchall()
        tags_map: dict[int, list] = {}
        for tr in tag_rows:
            tags_map.setdefault(tr["patient_id"], []).append(tr["tag"])
        for p in patient_list:
            p["tags"] = tags_map.get(p["id"], [])

    return ok(patient_list, meta={"total": total, "page": page, "pages": pages})


@patients_bp.get("/<int:pid>")
def get_patient(pid: int):
    db  = get_db()
    row = db.execute("SELECT * FROM patients WHERE id = ?", (pid,)).fetchone()
    if not row:
        return err("Patient not found", 404)
    patient       = dict(row)
    patient["tags"] = [
        r["tag"] for r in
        db.execute("SELECT tag FROM patient_tags WHERE patient_id=?", (pid,)).fetchall()
    ]
    return ok(patient)


@patients_bp.post("")
def create_patient():
    payload         = request.get_json(force=True, silent=True) or {}
    clean, errors   = validate_patient_payload(payload, require_all=True)
    if errors:
        return err("Validation failed", 400, errors)

    tags = [t.strip()[:40] for t in (payload.get("tags") or []) if t.strip()]

    now = utcnow()
    db  = get_db()
    cur = db.execute(
        """INSERT INTO patients
           (full_name, phone, status, notes, next_follow_up, priority,
            date_of_birth, email, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)""",
        (
            clean["full_name"], clean["phone"],
            clean.get("status", "New"),
            clean.get("notes", ""),
            clean.get("next_follow_up", ""),
            clean.get("priority", "Medium"),
            clean.get("date_of_birth", ""),
            clean.get("email", ""),
            now, now,
        ),
    )
    pid = cur.lastrowid

    if tags:
        db.executemany(
            "INSERT OR IGNORE INTO patient_tags (patient_id, tag) VALUES (?,?)",
            [(pid, t) for t in tags],
        )

    log_action(db, pid, "CREATE",
               f"Patient '{clean['full_name']}' registered with status '{clean.get('status','New')}'",
               {"status": clean.get("status"), "priority": clean.get("priority", "Medium")})
    db.commit()
    logger.info("Patient created id=%d name=%s", pid, clean["full_name"])
    return ok({"id": pid, "message": "Patient registered"}, 201)


@patients_bp.patch("/<int:pid>")
def update_patient(pid: int):
    payload = request.get_json(force=True, silent=True) or {}
    allowed = {"status", "notes", "next_follow_up", "phone", "priority", "date_of_birth", "email"}
    subset  = {k: v for k, v in payload.items() if k in allowed}

    if not subset and "tags" not in payload:
        return err("No updatable fields provided")

    clean, errors = validate_patient_payload(subset, require_all=False)
    if errors:
        return err("Validation failed", 400, errors)

    db       = get_db()
    existing = db.execute("SELECT id, full_name, status FROM patients WHERE id=?", (pid,)).fetchone()
    if not existing:
        return err("Patient not found", 404)

    if clean:
        clean["updated_at"] = utcnow()
        set_clause = ", ".join(f"{k} = ?" for k in clean)
        db.execute(f"UPDATE patients SET {set_clause} WHERE id=?", [*clean.values(), pid])

    # Tag reconciliation
    if "tags" in payload:
        new_tags = {t.strip()[:40] for t in (payload["tags"] or []) if t.strip()}
        db.execute("DELETE FROM patient_tags WHERE patient_id=?", (pid,))
        if new_tags:
            db.executemany(
                "INSERT OR IGNORE INTO patient_tags (patient_id, tag) VALUES (?,?)",
                [(pid, t) for t in new_tags],
            )

    changed_keys = list(clean.keys()) + (["tags"] if "tags" in payload else [])
    log_action(db, pid, "UPDATE",
               f"Patient '{existing['full_name']}' updated: {', '.join(changed_keys)}",
               {"changed": changed_keys})
    db.commit()
    return ok({"message": "Patient updated"})


@patients_bp.delete("/<int:pid>")
def delete_patient(pid: int):
    db       = get_db()
    existing = db.execute("SELECT id, full_name FROM patients WHERE id=?", (pid,)).fetchone()
    if not existing:
        return err("Patient not found", 404)
    db.execute("DELETE FROM patients WHERE id=?", (pid,))
    log_action(db, pid, "DELETE", f"Patient '{existing['full_name']}' removed", {})
    db.commit()
    logger.info("Patient deleted id=%d", pid)
    return ok({"message": "Patient deleted"})


@patients_bp.get("/<int:pid>/history")
def patient_history(pid: int):
    db  = get_db()
    row = db.execute("SELECT id FROM patients WHERE id=?", (pid,)).fetchone()
    if not row:
        return err("Patient not found", 404)
    logs = db.execute(
        "SELECT action, description, meta, created_at FROM activity_logs "
        "WHERE patient_id=? ORDER BY created_at DESC LIMIT 50",
        (pid,),
    ).fetchall()
    return ok([dict(r) for r in logs])


# ── Export ───────────────────────────────────
@stats_bp.get("/export/patients.csv")
def export_csv():
    db   = get_db()
    rows = db.execute(
        "SELECT id, full_name, phone, email, status, priority, notes, "
        "next_follow_up, date_of_birth, created_at, updated_at "
        "FROM patients ORDER BY created_at DESC"
    ).fetchall()

    buf = StringIO()
    w   = csv.writer(buf)
    w.writerow(["id","full_name","phone","email","status","priority",
                "notes","next_follow_up","date_of_birth","created_at","updated_at"])
    w.writerows(rows)

    return Response(
        buf.getvalue(), mimetype="text/csv",
        headers={"Content-Disposition": "attachment; filename=merciful_health_patients.csv"},
    )


# ─────────────────────────────────────────────
# Application factory
# ─────────────────────────────────────────────
def create_app(debug: bool = False) -> Flask:
    _configure_logging(debug)

    application = Flask(__name__)
    application.config["DEBUG"] = debug

    # ── Teardown ──────────────────────────────
    @application.teardown_appcontext
    def close_db(exc=None):
        db = g.pop("db", None)
        if db:
            db.close()

    # ── Security headers ──────────────────────
    @application.after_request
    def security_headers(resp: Response) -> Response:
        resp.headers["X-Content-Type-Options"] = "nosniff"
        resp.headers["X-Frame-Options"]        = "DENY"
        resp.headers["Referrer-Policy"]        = "strict-origin-when-cross-origin"
        resp.headers["Permissions-Policy"]     = "camera=(), microphone=(), geolocation=()"
        resp.headers["Content-Security-Policy"] = (
            "default-src 'self'; "
            "script-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'; "
            "style-src 'self' https://fonts.googleapis.com 'unsafe-inline'; "
            "font-src 'self' https://fonts.gstatic.com; "
            "img-src 'self' data:; "
            "connect-src 'self'"
        )
        return resp

    # ── Request logging ───────────────────────
    @application.after_request
    def log_request(resp: Response) -> Response:
        logger.info(
            "%s %s %d",
            request.method, request.path, resp.status_code,
        )
        return resp

    # ── Blueprints ────────────────────────────
    application.register_blueprint(pages_bp)
    application.register_blueprint(patients_bp)
    application.register_blueprint(stats_bp)

    # ── Error handlers ────────────────────────
    @application.errorhandler(404)
    def not_found(e):
        if request.path.startswith("/api/"):
            return err("Endpoint not found", 404)
        return render_template("index.html"), 404

    @application.errorhandler(405)
    def method_not_allowed(e):
        return err("Method not allowed", 405)

    @application.errorhandler(500)
    def server_error(e):
        logger.error("Unhandled exception: %s", e)
        return err("Internal server error", 500)

    init_db()
    return application


app = create_app(debug=False)

if __name__ == "__main__":
    app = create_app(debug=True)
    app.run(host="127.0.0.1", port=5000, debug=True)
