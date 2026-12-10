import hmac
import re
import json
import os
from pathlib import Path
from typing import Literal

import psycopg
from psycopg.rows import dict_row
from fastapi import FastAPI, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from app.crm_api import router as crm_router
from app.investor_mail_sync import INTERNAL_PATH
from app.lead_intake import router as lead_intake_router
from app.notifications_api import router as notifications_router
from app.mailings_api import router as mailings_router
from app.mailing_bulk import router as bulk_mailings_router
from app.import_progress import router as import_progress_router
from app.techsense_api import router as techsense_router
from pydantic import BaseModel, Field
from starlette.middleware.base import BaseHTTPMiddleware

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DATABASE_URL = os.environ.get("DATABASE_URL", "")
APP_USER = os.environ.get("GAB_APP_USER", "")
APP_PASSWORD = os.environ.get("GAB_APP_PASSWORD", "")

app = FastAPI(title="GAB Review Center", docs_url=None, redoc_url=None)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

class BasicAuthMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        if request.method == "POST" and request.url.path in {
            f"{INTERNAL_PATH}/import", f"{INTERNAL_PATH}/classify",
        }:
            expected = os.environ.get("GAB_INVESTOR_MAIL_SYNC_TOKEN", "").encode()
            supplied = request.headers.get("X-GAB-Investor-Mail-Token", "").encode()
            if not expected or not hmac.compare_digest(supplied, expected):
                return JSONResponse({"detail": "Authentication required"}, status_code=401)
            return await call_next(request)

        from app.company_accounts import company_access as _gab_company_access
        company_response = await _gab_company_access(request, call_next)
        if company_response is not None:
            return company_response
        # gab-review direct Mac access
        if (
            request.client and request.client.host == "192.168.1.30"
            and request.headers.get("host", "").lower() == "192.168.1.99:8091"
            and not any(header in request.headers for header in (
                "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip",
            ))
            and request.headers.get("sec-fetch-site") != "cross-site"
        ):
            if request.method not in {"GET", "HEAD", "OPTIONS"} and (
                request.headers.get("origin") != "http://192.168.1.99:8091"
            ):
                return JSONResponse({"detail": "Откройте CRM по локальному адресу."}, status_code=403)
            return await call_next(request)
        if not APP_USER or not APP_PASSWORD:
            return JSONResponse({"detail": "GAB_APP_USER and GAB_APP_PASSWORD must be configured"}, status_code=503)
        # Only these narrowly scoped callbacks accept a batch capability token.
        # The endpoint validates it against that processing batch in PostgreSQL.
        if request.method == "POST" and re.fullmatch(r"/api/mailings/imports/[0-9]+/(?:progress|page-result)",request.url.path) and request.headers.get("x-gab-worker-token"):
            return await call_next(request)
        auth = request.headers.get("authorization", "")
        try:
            scheme, encoded = auth.split(" ", 1)
            import base64
            username, password = base64.b64decode(encoded).decode("utf-8").split(":", 1)
        except Exception:
            username = password = ""
            scheme = ""
        valid = (
            scheme.lower() == "basic"
            and hmac.compare_digest(username, APP_USER)
            and hmac.compare_digest(password, APP_PASSWORD)
        )
        if not valid:
            return JSONResponse(
                {"detail": "Authentication required"},
                status_code=401,
                headers={"WWW-Authenticate": 'Basic realm="GAB Review Center"'},
            )
        return await call_next(request)

app.add_middleware(BasicAuthMiddleware)

def get_conn():
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL is not configured")
    try:
        return psycopg.connect(DATABASE_URL, row_factory=dict_row)
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Database connection failed: {exc.__class__.__name__}")

class ReviewUpdate(BaseModel):
    review_state: Literal["pending", "approved", "corrected", "needs_source_check", "not_required"]
    reviewer_decision: str = ""
    reviewer_notes: str = ""
    corrected_fields: dict = Field(default_factory=dict)

@app.get("/")
def index():
    return FileResponse(STATIC_DIR / "index.html")

@app.get("/registry")
def registry():
    return FileResponse(STATIC_DIR / "registry.html")


@app.get("/mailings")
def mailings_page():
    return FileResponse(STATIC_DIR / "mailings.html")


@app.get("/api/health")
def health():
    with get_conn() as conn:
        conn.execute("SELECT 1")
    return {"status": "ok", "service": "GAB Review Center"}

@app.get("/api/summary")
def summary():
    with get_conn() as conn:
        row = conn.execute("""
            SELECT
                COUNT(*)::int AS total_records,
                COUNT(*) FILTER (WHERE review_required)::int AS review_required,
                COUNT(*) FILTER (WHERE review_required AND review_state='pending')::int AS pending,
                COUNT(*) FILTER (WHERE review_state IN ('approved','corrected','needs_source_check'))::int AS reviewed,
                COUNT(DISTINCT NULLIF(BTRIM(counterparty_contacts), ''))::int AS distinct_contact_strings
            FROM gab_review_records
        """).fetchone()
    return row

@app.get("/api/records")
def list_records(
    scope: Literal["pending", "all", "reviewed", "not_required"] = "pending",
    q: str = Query(default="", max_length=200),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=30, ge=1, le=100),
):
    where = []
    params = []
    if scope == "pending":
        where.append("review_required = TRUE AND review_state = 'pending'")
    elif scope == "reviewed":
        where.append("review_state IN ('approved','corrected','needs_source_check')")
    elif scope == "not_required":
        where.append("review_required = FALSE")
    if q.strip():
        where.append("""(
            record_id ILIKE %s OR COALESCE(internal_name,'') ILIKE %s
            OR COALESCE(counterparty_contacts,'') ILIKE %s
            OR COALESCE(address,'') ILIKE %s
            OR COALESCE(review_reasons,'') ILIKE %s
            OR COALESCE(additional_review_note,'') ILIKE %s
        )""")
        pattern = f"%{q.strip()}%"
        params.extend([pattern] * 6)
    clause = ("WHERE " + " AND ".join(where)) if where else ""
    offset = (page - 1) * page_size
    with get_conn() as conn:
        total = conn.execute(
            f"SELECT COUNT(*)::int AS n FROM gab_review_records {clause}", params
        ).fetchone()["n"]
        rows = conn.execute(
            f"""SELECT record_id, source_page, source_row, internal_name,
                       counterparty_contacts, address, review_required,
                       review_status, review_reasons, additional_review_note,
                       review_state, reviewer_decision
                FROM gab_review_records {clause}
                ORDER BY review_required DESC, source_page, source_row
                LIMIT %s OFFSET %s""",
            params + [page_size, offset],
        ).fetchall()
    return {"total": total, "page": page, "page_size": page_size, "items": rows}

@app.get("/api/records/{record_id}")
def get_record(record_id: str):
    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM gab_review_records WHERE record_id = %s",
            [record_id],
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Record not found")
    return row

@app.patch("/api/records/{record_id}")
def update_record(record_id: str, body: ReviewUpdate):
    with get_conn() as conn:
        row = conn.execute(
            """UPDATE gab_review_records
               SET review_state = %s,
                   reviewer_decision = %s,
                   reviewer_notes = %s,
                   corrected_fields = %s::jsonb,
                   updated_at = now()
               WHERE record_id = %s
               RETURNING record_id""",
            [
                body.review_state,
                body.reviewer_decision,
                body.reviewer_notes,
                json.dumps(body.corrected_fields, ensure_ascii=False),
                record_id,
            ],
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Record not found")
    return {"saved": True, "record_id": record_id}

app.include_router(notifications_router)
app.include_router(mailings_router)
app.include_router(bulk_mailings_router)
app.include_router(import_progress_router)
app.include_router(crm_router)
app.include_router(lead_intake_router)
app.include_router(techsense_router)


from app.company_panel import router as company_panel_router
app.include_router(company_panel_router)
