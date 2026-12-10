"""Read models and explicit email opt-outs for the CRM workspace."""
import re
from datetime import date, datetime
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query
from pydantic import AwareDatetime, BaseModel, Field

from app.mailings.investor_mailings import get_conn

router = APIRouter(prefix="/workspace", tags=["CRM workspace"])
EMAIL = re.compile(r"[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+")


@router.get("/companies")
def search_companies(q: str = Query("", max_length=200)):
    with get_conn() as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        rows = conn.execute("""
            SELECT id,company_name,inn,city FROM gab_crm_companies
            WHERE company_name ILIKE %s OR inn ILIKE %s
            ORDER BY company_name,id LIMIT 50
        """, [f"%{q.strip()}%"] * 2).fetchall()
    return {"items": rows}


@router.get("/companies/{company_id}")
def company_card(company_id: int):
    with get_conn() as conn:
        conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        company = conn.execute("""
            SELECT id,company_name,inn,city,website,general_email,general_phone,emails,phones,notes
            FROM gab_crm_companies WHERE id=%s
        """, [company_id]).fetchone()
        if not company:
            raise HTTPException(404, "Компания не найдена")
        contacts = conn.execute("""
            SELECT id,full_name,position,email,phone,emails,phones
            FROM gab_crm_contacts WHERE company_id=%s ORDER BY full_name,id LIMIT 100
        """, [company_id]).fetchall()
        investors = conn.execute("""
            SELECT i.id,i.name,i.temperature,i.pipeline_stage,i.next_step,i.next_step_at,
                   a.title AS asset
            FROM gab_crm_investors i LEFT JOIN gab_crm_assets a ON a.id=i.interested_asset_id
            WHERE i.company_id=%s ORDER BY i.id DESC LIMIT 100
        """, [company_id]).fetchall()
        interactions = conn.execute("""
            SELECT x.subject,x.interaction_type,x.direction,x.happened_at
            FROM gab_crm_interactions x LEFT JOIN gab_crm_investors i ON i.id=x.investor_id
            LEFT JOIN gab_crm_contacts c ON c.id=x.contact_id
            WHERE x.company_id=%s OR i.company_id=%s OR c.company_id=%s
            ORDER BY x.happened_at DESC,x.id DESC LIMIT 50
        """, [company_id] * 3).fetchall()
        messages = conn.execute("""
            SELECT x.subject,x.direction,x.received_at,x.ai_suggested_temperature
            FROM gab_crm_investor_mail x
            JOIN gab_crm_mailing_recipients r ON r.id=x.recipient_id
            LEFT JOIN gab_crm_investors i ON i.id=r.investor_id
            LEFT JOIN gab_crm_contacts c ON c.id=r.contact_id
            WHERE r.company_id=%s OR i.company_id=%s OR c.company_id=%s
            ORDER BY x.received_at DESC,x.id DESC LIMIT 50
        """, [company_id] * 3).fetchall()
    return dict(company=company, contacts=contacts, investors=investors,
                interactions=interactions, messages=messages)


@router.get("/today")
def due_work(day: date, before: AwareDatetime):
    with get_conn() as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        tasks = conn.execute("""
            SELECT id,title,due_at,priority FROM gab_crm_tasks
            WHERE status IN ('open','in_progress') AND due_at < %s
            ORDER BY due_at,id LIMIT 100
        """, [before]).fetchall()
        investors = conn.execute("""
            SELECT id,name,next_step,next_step_at FROM gab_crm_investors
            WHERE pipeline_stage NOT IN ('deal','refusal') AND next_step_at < %s
            ORDER BY next_step_at,id LIMIT 100
        """, [before]).fetchall()
        calls = conn.execute("""
            WITH latest AS (
                SELECT DISTINCT ON(record_id) record_id,status,next_contact
                FROM gab_registry_call_events ORDER BY record_id,id DESC
            )
            SELECT count(*) AS due FROM latest WHERE next_contact<=%s
                AND status NOT IN ('invalid','do_not_call')
        """, [day]).fetchone()
        review = conn.execute("""
            SELECT count(*) AS due FROM gab_crm_investor_mail
            WHERE match_method='ambiguous' OR (
                direction='inbox' AND ai_response_status='awaiting_review'
                AND NOT EXISTS (
                    SELECT 1 FROM gab_crm_mailing_events e
                    WHERE e.event_type='investor_ai_decision'
                    AND e.detail_json->>'message_id'=gab_crm_investor_mail.id::text
                )
            )
        """).fetchone()
    return dict(tasks=tasks,investors=investors,scheduled_calls=calls["due"],mail_review=review["due"])


@router.get("/duplicates")
def find_duplicates():
    with get_conn() as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        rows = conn.execute("""
            WITH records AS (
              SELECT 'Компания' AS kind,id,company_name AS name,inn,
                     general_email AS email,general_phone AS phone,emails,phones
              FROM gab_crm_companies
              UNION ALL
              SELECT 'Контакт',id,full_name,NULL,email,phone,emails,phones FROM gab_crm_contacts
            ), values_by_record AS (
              SELECT DISTINCT kind,id,name,v.field,v.value
              FROM records CROSS JOIN LATERAL (
                SELECT 'ИНН' AS field,btrim(inn) AS value
                UNION ALL SELECT 'Email',lower(btrim(email))
                UNION ALL SELECT 'Телефон',regexp_replace(phone,'[^0-9]','','g')
                UNION ALL SELECT 'Email',lower(btrim(e))
                  FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(emails)='array' THEN emails ELSE '[]'::jsonb END) e
                UNION ALL SELECT 'Телефон',regexp_replace(p,'[^0-9]','','g')
                  FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(phones)='array' THEN phones ELSE '[]'::jsonb END) p
              ) v
            ), normalized AS (
              SELECT DISTINCT kind,id,name,field,
                     CASE WHEN field='Телефон' AND value ~ '^[78][0-9]{10}$'
                          THEN '7'||right(value,10)
                          WHEN field='Телефон' AND value ~ '^[0-9]{10}$'
                          THEN '7'||value ELSE value END AS value
              FROM values_by_record
              WHERE NULLIF(value,'') IS NOT NULL
                AND (field<>'Телефон' OR length(value) BETWEEN 10 AND 15)
            )
            SELECT field,value,jsonb_agg(jsonb_build_object('kind',kind,'id',id,'name',name)
                ORDER BY kind,id) AS records
            FROM normalized GROUP BY field,value HAVING count(*)>1
            ORDER BY field,value LIMIT 100
        """).fetchall()
    return {"items":rows}


@router.get("/reports")
def campaign_reports():
    with get_conn() as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        rows = conn.execute("""
            SELECT m.id,m.name,m.status,counts.recipients,counts.smtp,counts.unknown,
                   counts.excluded,counts.sent_copy,counts.replies
            FROM gab_crm_mailings m CROSS JOIN LATERAL (
              SELECT count(*) AS recipients,
                count(*) FILTER (WHERE r.delivery_state='sent') AS smtp,
                count(*) FILTER (WHERE r.delivery_state='unknown') AS unknown,
                count(*) FILTER (WHERE r.delivery_state='excluded') AS excluded,
                count(*) FILTER (WHERE EXISTS (SELECT 1 FROM gab_crm_investor_mail i
                    WHERE i.recipient_id=r.id AND i.direction='sent')) AS sent_copy,
                count(*) FILTER (WHERE EXISTS (SELECT 1 FROM gab_crm_investor_mail i
                    WHERE i.recipient_id=r.id AND i.direction='inbox')) AS replies
              FROM gab_crm_mailing_recipients r WHERE r.mailing_id=m.id
            ) counts ORDER BY m.created_at DESC,m.id DESC LIMIT 100
        """).fetchall()
        sync = conn.execute("""
            SELECT (SELECT max(ends_at) FROM gab_crm_investor_mail_coverage) AS coverage_until,
                   max(ai_classified_at) AS classified_at,
                   count(*) FILTER (WHERE direction='inbox' AND recipient_id IS NOT NULL
                      AND ai_classified_at IS NULL) AS pending,
                   count(*) FILTER (WHERE ai_classified_at IS NULL AND ai_attempts > 0) AS retries
            FROM gab_crm_investor_mail
        """).fetchone()
        objects = conn.execute("""
            SELECT a.id,a.title,count(*) AS investors,
                count(*) FILTER (WHERE i.pipeline_stage='negotiation') AS negotiations,
                count(*) FILTER (WHERE i.pipeline_stage='deal') AS deals
            FROM gab_crm_assets a JOIN gab_crm_investors i ON i.interested_asset_id=a.id
            GROUP BY a.id,a.title ORDER BY investors DESC,a.id LIMIT 100
        """).fetchall()
    return dict(items=rows,sync=sync,objects=objects)


@router.get("/reports/{mailing_id}")
def campaign_recipients(mailing_id: int, after: int = Query(0, ge=0)):
    with get_conn() as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        rows = conn.execute("""
            SELECT r.id,r.recipient_name,r.email,r.delivery_state,r.sent_at,r.error_message,
                EXISTS (SELECT FROM gab_crm_investor_mail i
                    WHERE i.recipient_id=r.id AND i.direction='sent') AS sent_copy,
                (SELECT count(*) FROM gab_crm_investor_mail i
                    WHERE i.recipient_id=r.id AND i.direction='inbox') AS replies
            FROM gab_crm_mailing_recipients r
            WHERE r.mailing_id=%s AND r.id>%s ORDER BY r.id LIMIT 201
        """, [mailing_id, after]).fetchall()
    return {"items":rows[:200], "next_after":rows[199]["id"] if len(rows)>200 else None}


@router.get("/activity")
def activity():
    with get_conn() as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        rows = conn.execute("""
            SELECT kind,label,created_at FROM (
                SELECT 'Звонок: '||status AS kind,record_id AS label,created_at
                FROM gab_registry_call_events
                UNION ALL
                SELECT e.event_type,m.name,e.created_at
                FROM gab_crm_mailing_events e JOIN gab_crm_mailings m ON m.id=e.mailing_id
                UNION ALL
                SELECT 'Не писать',email,created_at FROM gab_crm_email_preferences
            ) events ORDER BY created_at DESC LIMIT 100
        """).fetchall()
    return {"items":rows}


class EmailPreference(BaseModel):
    email: str = Field(max_length=320)
    reason: str = Field(default="", max_length=1000)


@router.get("/email-preferences")
def email_preferences(q: Annotated[str, Query(max_length=320)] = ""):
    with get_conn() as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        rows = conn.execute("""
            SELECT s.email,p.reason,p.created_at
            FROM gab_crm_suppressed_emails s LEFT JOIN gab_crm_email_preferences p USING(email)
            WHERE s.email ILIKE %s ORDER BY s.email LIMIT 100
        """, [f"%{q.strip()}%"]).fetchall()
    return {"items": rows}


@router.post("/email-preferences", status_code=201)
def add_email_preference(body: EmailPreference):
    email = body.email.strip().lower()
    if not EMAIL.fullmatch(email):
        raise HTTPException(422,"Некорректный email")
    with get_conn() as conn:
        conn.execute("""
            INSERT INTO gab_crm_email_preferences(email,reason) VALUES (%s,%s)
            ON CONFLICT (email) DO NOTHING
        """, [email,body.reason.strip()])
    return {"email":email}
