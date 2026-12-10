"""Call outcomes for the rental registry. Each save preserves the previous outcome."""
from datetime import date
from typing import Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from app.mailings.investor_mailings import get_conn

router = APIRouter(prefix="/registry-calls", tags=["registry calls"])


class CallOutcome(BaseModel):
    status: Literal["pending", "reached", "no_answer", "invalid", "do_not_call"]
    result: str = Field(default="", max_length=2000)
    next_contact: date | None = None


@router.get("")
def list_latest_calls():
    with get_conn() as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        rows = conn.execute("""
            SELECT DISTINCT ON (record_id) record_id,status,result,next_contact,created_at
            FROM gab_registry_call_events ORDER BY record_id,id DESC
        """).fetchall()
    return {"items": rows}


@router.get("/{record_id}")
def list_call_history(record_id: str, before: int | None = Query(default=None, ge=1)):
    with get_conn() as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        rows = conn.execute("""
            SELECT id,status,result,next_contact,created_at
            FROM gab_registry_call_events
            WHERE record_id=%s AND id < COALESCE(%s,9223372036854775807)
            ORDER BY id DESC LIMIT 51
        """, [record_id, before]).fetchall()
    return {"items": rows[:50], "next_before": rows[49]["id"] if len(rows) > 50 else None}


@router.post("/{record_id}", status_code=201)
def add_call_outcome(record_id: str, body: CallOutcome):
    with get_conn() as conn:
        row = conn.execute("""
            INSERT INTO gab_registry_call_events (record_id,status,result,next_contact)
            SELECT record_id,%s,%s,%s FROM gab_review_records
            WHERE record_id=%s AND review_state IN ('corrected','not_required')
            RETURNING id,record_id,status,result,next_contact,created_at
        """, [
            body.status, body.result.strip(),
            None if body.status in ("invalid", "do_not_call") else body.next_contact,
            record_id,
        ]).fetchone()
        if not row:
            raise HTTPException(404, "Контакт не найден в проверенном реестре")
    return row
