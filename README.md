# Merciful Health CRM

> A production-ready patient lifecycle management system for small healthcare clinics.
> Built with Flask, SQLite, and vanilla JavaScript — no framework required.

---

## Overview

Merciful Health CRM helps clinic staff track patients from initial intake through treatment
and follow-up, with a dashboard that surfaces the most urgent work at a glance.

**Live demo:** _(deploy to Render / Railway / Fly.io in one command — see Deployment below)_

---

## Feature Highlights

| Feature | Detail |
|---|---|
| **Patient Registry** | Full CRUD with search, multi-column sort, status + priority filters |
| **Tagging System** | Attach clinical tags (e.g. `diabetes`, `referred`) — filter by tag |
| **Patient Detail Panel** | Rich view with full history, notes, demographics, and tags |
| **Status Workflow** | New → In Treatment → Follow-up Needed → Closed |
| **Priority Levels** | Low / Medium / High / Urgent with visual indicators |
| **Overdue Alerts** | Dashboard banner + sidebar badge for missed follow-ups |
| **30-Day Trend Chart** | Bar chart of daily new registrations |
| **Status Distribution** | Animated doughnut chart |
| **Activity Feed** | Real-time log of every create / update / delete action |
| **Per-patient History** | Full audit trail per patient (up to 50 entries) |
| **CSV Export** | One-click export of the full registry |
| **Responsive Design** | Sidebar layout on desktop, slide-out drawer on mobile |
| **Accessibility** | ARIA roles, live regions, focus trapping, keyboard navigation |
| **Docker-ready** | Multi-stage build, non-root user, health check endpoint |

---

## Tech Stack

| Layer | Technology | Why |
|---|---|---|
| Backend | Python 3.12, Flask 3.x | Lightweight, idiomatic Python web framework |
| Database | SQLite (WAL mode, 5 indexes) | Zero-config, sufficient for clinic scale |
| Frontend | Vanilla ES2022, Chart.js 4 | No build step, fast, fully inspectable |
| Fonts | Syne + Lora (Google Fonts) | Distinctive; geometric precision + editorial warmth |
| Deployment | Gunicorn, Docker | Production-grade WSGI; portable across any host |

---

## Architecture

```
merciful-health/
├── app.py                  # Application factory, blueprints, migrations, routes
├── templates/
│   └── index.html          # Single-page shell with 3 views + 3 modals
├── static/
│   ├── css/main.css        # Design system — tokens, components, responsive
│   └── js/app.js           # State machine, API layer, router, all UI logic
├── test_api.py             # 40+ test cases (pytest + standalone runner)
├── Dockerfile              # Multi-stage production image
├── docker-compose.yml      # Dev + prod profiles
└── requirements.txt
```

### Backend patterns

- **Application factory** (`create_app()`) — Flask best practice; fully testable
- **Blueprint registration** — `pages_bp`, `patients_bp`, `stats_bp` — separation of concerns
- **Schema migrations** — keyed on SQLite `PRAGMA user_version`; idempotent, zero-downtime
- **Structured JSON logging** — every log line is valid JSON for grep / log aggregators
- **Consistent API envelope** — every endpoint returns `{"data": …}` or `{"error": …, "details": …}`
- **Input validation layer** — shared `validate_patient_payload()` used by both POST and PATCH
- **Security headers** — CSP, X-Frame-Options, Referrer-Policy, Permissions-Policy on every response

### Frontend patterns

- **Single source of truth** — all UI state in one `state` object
- **API module** — consistent `fetch` wrapper with envelope parsing and toast-on-error
- **DOM-only rendering** — `createElement` / `textContent` throughout; never `innerHTML` with user data
- **Focus trapping** — modals trap keyboard focus per WCAG 2.1 SC 2.1.2
- **Debounced search** — 280ms debounce prevents request-per-keystroke

---

## API Reference

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/health` | Liveness probe (DB reachability) |
| `GET` | `/api/dashboard` | KPIs, activity feed, 30-day trend |
| `GET` | `/api/metrics` | Aggregates by status, priority, top tags |
| `GET` | `/api/patients` | Paginated list (search, filter, sort, tag) |
| `POST` | `/api/patients` | Create patient |
| `GET` | `/api/patients/<id>` | Get single patient with tags |
| `PATCH` | `/api/patients/<id>` | Update patient fields + tag reconciliation |
| `DELETE` | `/api/patients/<id>` | Delete patient |
| `GET` | `/api/patients/<id>/history` | Per-patient audit log (50 entries) |
| `GET` | `/api/export/patients.csv` | Full registry as CSV |

Query parameters for `GET /api/patients`:

| Param | Type | Example |
|---|---|---|
| `search` | string | `?search=amina` |
| `status` | enum | `?status=New` |
| `priority` | enum | `?priority=Urgent` |
| `tag` | string | `?tag=diabetes` |
| `sort` | field name | `?sort=full_name` |
| `dir` | `asc`/`desc` | `?dir=asc` |
| `page` | integer | `?page=2` |

---

## Getting Started

### Option A — Local Python

```bash
git clone https://github.com/yourname/merciful-health-crm.git
cd merciful-health-crm

python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate

pip install -r requirements.txt
python app.py
```

Open `http://127.0.0.1:5000`

### Option B — Docker (recommended)

```bash
# Development (hot reload)
docker compose --profile dev up --build

# Production (Gunicorn, port 8000)
docker compose --profile prod up --build -d
```

### Run Tests

```bash
# Standalone (no pytest needed)
python test_api.py

# With pytest and coverage
pip install -r requirements-dev.txt
pytest test_api.py -v --tb=short
pytest test_api.py --cov=app --cov-report=term-missing
```

---

## Deployment

### Render (free tier)

1. Push to GitHub
2. New Web Service → connect repo
3. Build command: `pip install -r requirements.txt`
4. Start command: `gunicorn app:app`
5. Add env var: `DB_PATH=/opt/render/project/data/crm.db`

### Railway

```bash
railway init
railway up
```

### Fly.io

```bash
fly launch
fly deploy
```

---

## Design Decisions

**Why SQLite instead of PostgreSQL?**
A single-clinic deployment handles hundreds, not millions, of records. SQLite in WAL mode supports multiple concurrent readers and a single writer — sufficient for this use case, with zero operational overhead. The schema migration system makes upgrading to PostgreSQL via SQLAlchemy a drop-in change.

**Why no JavaScript framework?**
The app has three views and eight components. A React/Vue setup would add a build pipeline, ~100KB of framework JS, and significant complexity for no user-facing benefit. Vanilla JS with `createElement` keeps the codebase fully inspectable, loads instantly, and demonstrates that good architecture doesn't require a framework.

**Why Syne + Lora?**
Healthcare software defaults to Inter or system-ui — visually forgettable. Syne's geometric precision reads as modern and technical; Lora's warmth humanises clinical notes and body copy. The pairing is distinctive and appropriate to the domain.

---

## Security Checklist

- [x] Parameterised SQL queries throughout — no f-string injection risk
- [x] Input length caps at application and database level (CHECK constraints)
- [x] Status and priority validated against allow-lists
- [x] Date fields validated with regex before hitting the DB
- [x] XSS: all user data rendered via `textContent` / `createTextNode` — never `innerHTML`
- [x] Security headers: CSP, X-Frame-Options, Referrer-Policy, Permissions-Policy, X-Content-Type-Options
- [x] Docker image runs as non-root user
- [x] No secrets in source code; `DB_PATH` via environment variable

---

## Roadmap

- [ ] Authentication (Flask-Login + bcrypt) with receptionist / nurse / admin roles
- [ ] SMS follow-up reminders via Africa's Talking API
- [ ] Appointment calendar with conflict detection
- [ ] File attachments (lab results, referral letters) via S3-compatible storage
- [ ] Multi-clinic tenancy with `clinic_id` row-level isolation
- [ ] PostgreSQL backend via SQLAlchemy (swap `get_db()` only)
- [ ] CI/CD pipeline with GitHub Actions (lint + test + build + deploy)

---

## Contributing

Pull requests welcome. Please run `pytest test_api.py -v` before submitting.

---

## Licence

MIT — see `LICENSE` for details.
