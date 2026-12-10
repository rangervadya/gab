"""Reusable address snapshots and text templates. Applying them creates a new draft."""
from fastapi import APIRouter, HTTPException
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field, field_validator

from app.mailings.investor_mailings import get_conn

router = APIRouter(prefix="/library", tags=["mailing library"])


class Named(BaseModel):
    name: str = Field(min_length=1, max_length=200)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value):
        value = value.strip()
        if not value:
            raise ValueError("Укажите название")
        return value


class SavedSource(Named):
    mailing_id: int = Field(gt=0)


class NewDraft(Named):
    list_id: int | None = Field(default=None, gt=0)
    template_id: int | None = Field(default=None, gt=0)


@router.get("")
def list_library():
    with get_conn() as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        lists = conn.execute("""
            SELECT id,name,jsonb_array_length(recipients) AS count
            FROM gab_mailing_saved_lists ORDER BY id DESC LIMIT 200
        """).fetchall()
        templates = conn.execute("""
            SELECT id,name,subject FROM gab_mailing_templates ORDER BY id DESC LIMIT 200
        """).fetchall()
    return {"lists": lists, "templates": templates}


@router.get("/lists/{list_id}")
def get_saved_list(list_id: int):
    with get_conn() as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        row = conn.execute(
            "SELECT id,name,recipients FROM gab_mailing_saved_lists WHERE id=%s", [list_id]
        ).fetchone()
        if not row:
            raise HTTPException(404, "Список не найден")
    return row


@router.post("/lists", status_code=201)
def save_list(body: SavedSource):
    with get_conn() as conn:
        mailing = conn.execute("SELECT id FROM gab_crm_mailings WHERE id=%s", [body.mailing_id]).fetchone()
        if not mailing:
            raise HTTPException(404, "Рассылка не найдена")
        rows = conn.execute("""
            SELECT DISTINCT ON (lower(btrim(email))) recipient_name,btrim(email) AS email
            FROM gab_crm_mailing_recipients
            WHERE mailing_id=%s AND NULLIF(btrim(email),'') IS NOT NULL AND status<>'opted_out'
            ORDER BY lower(btrim(email)),id
            LIMIT 5001
        """, [body.mailing_id]).fetchall()
        if not rows or len(rows) > 5000:
            raise HTTPException(422, "Для списка нужно от 1 до 5000 адресов")
        return conn.execute("""
            INSERT INTO gab_mailing_saved_lists(name,source_mailing_id,recipients)
            VALUES (%s,%s,%s) RETURNING id,name,jsonb_array_length(recipients) AS count
        """, [body.name, body.mailing_id, Jsonb(rows)]).fetchone()


@router.post("/templates", status_code=201)
def save_template(body: SavedSource):
    with get_conn() as conn:
        row = conn.execute("""
            INSERT INTO gab_mailing_templates(name,subject,body_html,body_text)
            SELECT %s,subject,body_html,body_text FROM gab_crm_mailings
            WHERE id=%s AND btrim(subject)<>'' AND (btrim(body_html)<>'' OR btrim(body_text)<>'')
            RETURNING id,name,subject
        """, [body.name, body.mailing_id]).fetchone()
        if not row:
            raise HTTPException(422, "Сначала сохраните тему и текст письма")
    return row


@router.post("/drafts", status_code=201)
def create_draft(body: NewDraft):
    if not body.list_id and not body.template_id:
        raise HTTPException(422, "Выберите список или шаблон")
    with get_conn() as conn:
        template = {"subject": "", "body_html": "", "body_text": ""}
        if body.template_id:
            template = conn.execute("""
                SELECT subject,body_html,body_text FROM gab_mailing_templates WHERE id=%s
            """, [body.template_id]).fetchone()
            if not template:
                raise HTTPException(404, "Шаблон не найден")
        saved = None
        if body.list_id:
            saved = conn.execute("""
                SELECT recipients FROM gab_mailing_saved_lists WHERE id=%s
            """, [body.list_id]).fetchone()
            if not saved:
                raise HTTPException(404, "Список не найден")
        draft = conn.execute("""
            INSERT INTO gab_crm_mailings(name,subject,body_html,body_text)
            VALUES (%s,%s,%s,%s) RETURNING id
        """, [body.name, template["subject"], template["body_html"], template["body_text"]]).fetchone()
        if saved:
            conn.execute("""
                INSERT INTO gab_crm_mailing_recipients
                    (mailing_id,recipient_name,email,status,delivery_state)
                SELECT %s,line.recipient_name,line.email,'pending','pending'
                FROM jsonb_to_recordset(%s) AS line(recipient_name text,email text)
                WHERE NOT EXISTS (
                    SELECT 1 FROM gab_crm_suppressed_emails blocked
                    WHERE blocked.email=lower(btrim(line.email))
                )
            """, [draft["id"], Jsonb(saved["recipients"])])
    return draft
