"""
Merciful Health CRM — Test Suite  v3
══════════════════════════════════════════
Coverage targets:
  • All CRUD endpoints (happy path + error cases)
  • Validation layer (missing fields, bad formats, out-of-range values)
  • Pagination + sorting + filtering
  • Tags CRUD
  • Patient history endpoint
  • Dashboard + metrics endpoints
  • CSV export
  • Security headers on every response
  • Health probe
  • Schema migration idempotence

Run with:
    python -m pytest tests/ -v
or just:
    python test_api.py
"""

import json
import sys

# pytest is optional — the file is also runnable standalone
try:
    import pytest
    _HAVE_PYTEST = True
except ModuleNotFoundError:
    _HAVE_PYTEST = False
    # Provide a no-op fixture decorator so class bodies parse fine
    class _FakePytest:
        @staticmethod
        def fixture(*a, **kw):
            def dec(fn): return fn
            return dec
        class mark:
            @staticmethod
            def parametrize(*a, **kw):
                def dec(fn): return fn
                return dec
    pytest = _FakePytest()

try:
    from app import create_app
except ImportError:
    sys.path.insert(0, ".")
    from app import create_app


# ─────────────────────────────────────────────
# Fixtures
# ─────────────────────────────────────────────
@pytest.fixture(scope="session")
def app():
    """Create a test app backed by an in-memory SQLite DB."""
    import sqlite3
    from unittest.mock import patch

    application = create_app(debug=True)
    application.config["TESTING"] = True

    # Redirect DB to a temp file so tests are isolated
    import tempfile, os
    fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(fd)

    with patch("app.DB_PATH", db_path):
        from app import init_db
        init_db()
        yield application

    os.unlink(db_path)


@pytest.fixture
def client(app):
    return app.test_client()


@pytest.fixture
def sample_patient(client):
    """Create a patient and return its id."""
    r = client.post("/api/patients", json={
        "full_name": "Wanjiru Kamau",
        "phone":     "+254712345678",
        "status":    "New",
        "priority":  "Medium",
        "notes":     "Initial consultation",
        "tags":      ["diabetes", "hypertension"],
    })
    assert r.status_code == 201
    return r.get_json()["data"]["id"]


# ─────────────────────────────────────────────
# Health
# ─────────────────────────────────────────────
class TestHealth:
    def test_liveness(self, client):
        r = client.get("/api/health")
        assert r.status_code == 200
        assert r.get_json()["data"]["status"] == "ok"


# ─────────────────────────────────────────────
# Security headers
# ─────────────────────────────────────────────
class TestSecurityHeaders:
    REQUIRED = [
        "X-Content-Type-Options",
        "X-Frame-Options",
        "Content-Security-Policy",
        "Referrer-Policy",
        "Permissions-Policy",
    ]

    def test_headers_on_html(self, client):
        r = client.get("/")
        for h in self.REQUIRED:
            assert h in r.headers, f"Missing header: {h}"

    def test_headers_on_api(self, client):
        r = client.get("/api/patients")
        for h in self.REQUIRED:
            assert h in r.headers, f"Missing header: {h}"

    def test_x_frame_deny(self, client):
        r = client.get("/")
        assert r.headers["X-Frame-Options"] == "DENY"


# ─────────────────────────────────────────────
# Patients — list
# ─────────────────────────────────────────────
class TestListPatients:
    def test_returns_envelope(self, client):
        r = client.get("/api/patients")
        assert r.status_code == 200
        body = r.get_json()
        assert "data" in body
        assert "meta" in body
        assert "total" in body["meta"]
        assert "pages" in body["meta"]

    def test_pagination_params(self, client):
        r = client.get("/api/patients?page=1")
        assert r.status_code == 200

    def test_invalid_status_filter(self, client):
        r = client.get("/api/patients?status=Invented")
        assert r.status_code == 400

    def test_invalid_priority_filter(self, client):
        r = client.get("/api/patients?priority=VeryHigh")
        assert r.status_code == 400

    def test_search_by_name(self, client, sample_patient):
        r = client.get("/api/patients?search=Wanjiru")
        assert r.status_code == 200
        names = [p["full_name"] for p in r.get_json()["data"]]
        assert "Wanjiru Kamau" in names

    def test_filter_by_status(self, client, sample_patient):
        r = client.get("/api/patients?status=New")
        assert r.status_code == 200
        for p in r.get_json()["data"]:
            assert p["status"] == "New"

    def test_sort_by_full_name(self, client):
        r = client.get("/api/patients?sort=full_name&dir=asc")
        assert r.status_code == 200

    def test_invalid_sort_field_defaults_gracefully(self, client):
        r = client.get("/api/patients?sort=injected_col")
        assert r.status_code == 200   # defaults to created_at


# ─────────────────────────────────────────────
# Patients — get single
# ─────────────────────────────────────────────
class TestGetPatient:
    def test_get_existing(self, client, sample_patient):
        r = client.get(f"/api/patients/{sample_patient}")
        assert r.status_code == 200
        p = r.get_json()["data"]
        assert p["full_name"] == "Wanjiru Kamau"
        assert isinstance(p["tags"], list)

    def test_get_nonexistent(self, client):
        r = client.get("/api/patients/9999999")
        assert r.status_code == 404
        assert "error" in r.get_json()


# ─────────────────────────────────────────────
# Patients — create
# ─────────────────────────────────────────────
class TestCreatePatient:
    def test_valid_minimal(self, client):
        r = client.post("/api/patients", json={
            "full_name": "Ali Hassan",
            "phone":     "+254700111222",
            "status":    "New",
        })
        assert r.status_code == 201
        assert "id" in r.get_json()["data"]

    def test_valid_full(self, client):
        r = client.post("/api/patients", json={
            "full_name":     "Fatuma Odhiambo",
            "phone":         "+254733445566",
            "status":        "In Treatment",
            "priority":      "High",
            "notes":         "Referred by Dr. Mwangi",
            "next_follow_up":"2027-01-15",
            "date_of_birth": "1985-03-22",
            "email":         "fatuma@example.com",
            "tags":          ["referred", "oncology"],
        })
        assert r.status_code == 201

    def test_missing_required_fields(self, client):
        r = client.post("/api/patients", json={"full_name": "Only Name"})
        assert r.status_code == 400
        body = r.get_json()
        assert "details" in body
        assert any("phone" in d for d in body["details"])

    def test_invalid_status(self, client):
        r = client.post("/api/patients", json={
            "full_name": "X", "phone": "12345", "status": "Wizard",
        })
        assert r.status_code == 400

    def test_invalid_date_format(self, client):
        r = client.post("/api/patients", json={
            "full_name": "X", "phone": "12345", "status": "New",
            "next_follow_up": "15/01/2027",
        })
        assert r.status_code == 400

    def test_invalid_priority(self, client):
        r = client.post("/api/patients", json={
            "full_name": "X", "phone": "12345", "status": "New", "priority": "Extreme",
        })
        assert r.status_code == 400

    def test_empty_body(self, client):
        r = client.post("/api/patients", data="not-json",
                        content_type="application/json")
        assert r.status_code == 400

    def test_xss_name_stored_safely(self, client):
        r = client.post("/api/patients", json={
            "full_name": "<script>alert(1)</script>",
            "phone":     "12345", "status": "New",
        })
        assert r.status_code == 201
        pid = r.get_json()["data"]["id"]
        r2  = client.get(f"/api/patients/{pid}")
        # The raw value is stored (escaping is the frontend's job)
        assert r2.get_json()["data"]["full_name"] == "<script>alert(1)</script>"


# ─────────────────────────────────────────────
# Patients — update
# ─────────────────────────────────────────────
class TestUpdatePatient:
    def test_patch_status(self, client, sample_patient):
        r = client.patch(f"/api/patients/{sample_patient}",
                         json={"status": "In Treatment"})
        assert r.status_code == 200
        # Verify persisted
        p = client.get(f"/api/patients/{sample_patient}").get_json()["data"]
        assert p["status"] == "In Treatment"

    def test_patch_priority(self, client, sample_patient):
        r = client.patch(f"/api/patients/{sample_patient}",
                         json={"priority": "Urgent"})
        assert r.status_code == 200

    def test_patch_tags(self, client, sample_patient):
        r = client.patch(f"/api/patients/{sample_patient}",
                         json={"tags": ["cardiology"]})
        assert r.status_code == 200
        tags = client.get(f"/api/patients/{sample_patient}").get_json()["data"]["tags"]
        assert "cardiology" in tags

    def test_patch_invalid_status(self, client, sample_patient):
        r = client.patch(f"/api/patients/{sample_patient}",
                         json={"status": "Discharged"})
        assert r.status_code == 400

    def test_patch_empty_body(self, client, sample_patient):
        r = client.patch(f"/api/patients/{sample_patient}", json={})
        assert r.status_code == 400

    def test_patch_nonexistent(self, client):
        r = client.patch("/api/patients/9999999", json={"status": "New"})
        assert r.status_code == 404

    def test_patch_clear_follow_up(self, client, sample_patient):
        # Set then clear
        client.patch(f"/api/patients/{sample_patient}",
                     json={"next_follow_up": "2027-06-01"})
        r = client.patch(f"/api/patients/{sample_patient}",
                         json={"next_follow_up": ""})
        assert r.status_code == 200


# ─────────────────────────────────────────────
# Patients — delete
# ─────────────────────────────────────────────
class TestDeletePatient:
    def test_delete_existing(self, client):
        pid = client.post("/api/patients", json={
            "full_name": "ToDelete", "phone": "99999", "status": "Closed",
        }).get_json()["data"]["id"]

        r = client.delete(f"/api/patients/{pid}")
        assert r.status_code == 200
        # Confirm gone
        assert client.get(f"/api/patients/{pid}").status_code == 404

    def test_delete_nonexistent(self, client):
        assert client.delete("/api/patients/9999999").status_code == 404


# ─────────────────────────────────────────────
# Patient history
# ─────────────────────────────────────────────
class TestPatientHistory:
    def test_returns_list(self, client, sample_patient):
        r = client.get(f"/api/patients/{sample_patient}/history")
        assert r.status_code == 200
        assert isinstance(r.get_json()["data"], list)

    def test_history_grows_on_update(self, client, sample_patient):
        before = len(client.get(f"/api/patients/{sample_patient}/history").get_json()["data"])
        client.patch(f"/api/patients/{sample_patient}", json={"status": "Closed"})
        after  = len(client.get(f"/api/patients/{sample_patient}/history").get_json()["data"])
        assert after > before

    def test_history_nonexistent_patient(self, client):
        assert client.get("/api/patients/9999999/history").status_code == 404


# ─────────────────────────────────────────────
# Dashboard + metrics
# ─────────────────────────────────────────────
class TestDashboard:
    def test_structure(self, client):
        r = client.get("/api/dashboard")
        assert r.status_code == 200
        d = r.get_json()["data"]
        assert "summary" in d
        assert "recent_activity" in d
        assert "trend" in d

    def test_summary_fields(self, client):
        s = client.get("/api/dashboard").get_json()["data"]["summary"]
        for field in ("total_patients","new_patients","in_treatment",
                      "follow_up_needed","closed_cases","overdue_followups","due_today"):
            assert field in s, f"Missing: {field}"

    def test_metrics(self, client):
        r = client.get("/api/metrics")
        assert r.status_code == 200
        d = r.get_json()["data"]
        assert "by_status" in d
        assert "by_priority" in d
        assert "top_tags" in d


# ─────────────────────────────────────────────
# CSV export
# ─────────────────────────────────────────────
class TestCSVExport:
    def test_returns_csv(self, client):
        r = client.get("/api/export/patients.csv")
        assert r.status_code == 200
        assert "text/csv" in r.content_type

    def test_csv_has_header(self, client):
        r    = client.get("/api/export/patients.csv")
        line = r.data.decode().splitlines()[0]
        assert "full_name" in line
        assert "status"    in line
        assert "priority"  in line


# ─────────────────────────────────────────────
# 404 / method-not-allowed
# ─────────────────────────────────────────────
class TestErrorHandlers:
    def test_api_404(self, client):
        r = client.get("/api/nonexistent")
        assert r.status_code == 404
        assert "error" in r.get_json()

    def test_method_not_allowed(self, client):
        r = client.put("/api/patients")   # PUT not registered
        assert r.status_code == 405


# ─────────────────────────────────────────────
# Stand-alone runner (no pytest)
# ─────────────────────────────────────────────
def _run_standalone():
    """Basic smoke test when run as `python test_api.py`."""
    import tempfile, os
    from unittest.mock import patch

    fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(fd)

    try:
        with patch("app.DB_PATH", db_path):
            from app import init_db
            application = create_app(debug=True)
            init_db()
            client = application.test_client()

            checks = [
                ("GET  /api/health",    lambda: client.get("/api/health"),    200),
                ("GET  /api/patients",  lambda: client.get("/api/patients"),  200),
                ("GET  /api/dashboard", lambda: client.get("/api/dashboard"), 200),
                ("GET  /api/metrics",   lambda: client.get("/api/metrics"),   200),
                ("POST bad payload",
                 lambda: client.post("/api/patients", json={"x": 1}),         400),
                ("POST valid patient",
                 lambda: client.post("/api/patients", json={
                     "full_name":"Amina Yusuf","phone":"+254700000000","status":"New"}), 201),
                ("GET  /api/export/patients.csv",
                 lambda: client.get("/api/export/patients.csv"),              200),
            ]

            passed = failed = 0
            for label, fn, expected in checks:
                r = fn()
                if r.status_code == expected:
                    print(f"  ✓  {label}")
                    passed += 1
                else:
                    print(f"  ✗  {label}  (expected {expected}, got {r.status_code})")
                    failed += 1

            print(f"\n{passed}/{passed+failed} checks passed", end="")
            if failed:
                print(f"  — {failed} FAILED")
                raise SystemExit(1)
            else:
                print("  ✓")
    finally:
        os.unlink(db_path)


if __name__ == "__main__":
    _run_standalone()
