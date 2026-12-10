"""Manual response qualification for mailing recipients, without creating CRM cards."""
from datetime import datetime
from typing import Literal
import os

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from app.mailings.investor_mail_confirmation import CONFIRMED_AT

router = APIRouter(prefix='/investor-mailings', tags=['CRM'])


def get_conn():
    return psycopg.connect(os.environ['DATABASE_URL'], row_factory=dict_row)


class Feedback(BaseModel):
    temperature: Literal['unrated', 'cold', 'warm', 'hot'] = 'unrated'
    response_status: Literal['awaiting_reply', 'replied', 'no_response', 'refusal'] = 'awaiting_reply'
    notes: str = Field(default='', max_length=5000)
    next_step_at: datetime | None = None


def group_recipients(rows):
    groups = {}
    for row in rows:
        email = row['email'].strip().lower()
        if email not in groups:
            feedback = row.get('feedback') or {}
            groups[email] = dict(email=email, recipient_id=row['id'],
                name=row['recipient_name'].split(' | Объекты')[0],
                temperature=feedback.get('temperature', 'unrated'),
                response_status=feedback.get('response_status', 'awaiting_reply'),
                notes=feedback.get('notes', ''), next_step_at=feedback.get('next_step_at'),
                assessed_at=row.get('assessed_at'), history=[])
            groups[email].update(assessment(feedback, row))
        groups[email]['history'].append({k:row.get(k) for k in (
            'id', 'mailing_id', 'mailing_name', 'subject', 'delivery_state',
            'sent_at', 'confirmed_at', 'message_id', 'error_message')})
    return list(groups.values())


def assessment(feedback, row):
    last_reply = row.get('reply') or {}
    recent_reply = last_reply and (
        not row.get('confirmed_at') or not row.get('reply_time')
        or row['reply_time'] >= row['confirmed_at']
    )
    no_response = row.get('no_response') and not row.get('ambiguous') and not recent_reply
    reply = {} if no_response else last_reply
    suggested = reply.get('ai_suggested_temperature')
    rejected = row.get('ai_decision') == 'reject'
    accepted = row.get('ai_decision') == 'accept'
    actionable = suggested in ('hot', 'warm', 'cold') and (
        accepted or (not rejected and (reply.get('ai_confidence') or 0) >= 0.8
                     and reply.get('ai_response_status') != 'awaiting_review')
    )
    temperature = feedback.get('temperature') or (
        suggested if actionable else 'cold' if no_response else 'unrated'
    )
    response = feedback.get('response_status') or (
        ('refusal' if not rejected and reply.get('ai_response_status') == 'refusal'
         and (accepted or actionable) else 'replied') if reply
        else 'no_response' if no_response else 'awaiting_reply'
    )
    source = ('manual' if feedback else 'ai_accepted' if actionable and accepted
              else 'ai' if actionable else 'no_response' if no_response else None)
    return dict(temperature=temperature, response_status=response, assessment_source=source,
                manual_temperature=feedback.get('temperature'), last_reply_at=last_reply.get('received_at'),
                last_reply_subject=last_reply.get('subject'), reply_count=row.get('reply_count') or 0,
                ai_message_id=reply.get('id'), ai_decision=row.get('ai_decision') if reply else None,
                ai_suggested_temperature=suggested or ('cold' if no_response else None),
                ai_confidence=reply.get('ai_confidence'), ai_next_action=reply.get('ai_next_action'),
                ai_reason=reply.get('ai_reason') or ('Семь дней без ответа после подтверждённой отправки.'
                                                    if no_response else None),
                ai_classified_at=reply.get('ai_classified_at'),
                needs_review=bool(row.get('ambiguous') or (
                    reply and not (accepted or rejected) and
                    (not suggested or suggested == 'unknown' or reply.get('ai_response_status') == 'awaiting_review'
                     or (reply.get('ai_confidence') or 0) < 0.8))))


@router.get('')
def list_mailing_investors(scope: Literal['sent', 'all'] = 'sent',
                          q: str = Query(default='', max_length=200),
                          temperature: Literal['all', 'unrated', 'cold', 'warm', 'hot'] = 'all',
                          response: Literal['all', 'replied', 'no_response', 'review'] = 'all'):
    with get_conn() as conn:
        conn.execute('SET TRANSACTION READ ONLY')
        rows = conn.execute(f"""
            SELECT r.id,r.email,r.recipient_name,r.mailing_id,r.delivery_state,
                   r.sent_at,r.message_id,r.error_message,m.name AS mailing_name,m.subject,
                   f.detail_json AS feedback,f.created_at AS assessed_at,
                   {CONFIRMED_AT} AS confirmed_at,
                   to_jsonb(reply) - 'reply_count' AS reply, reply.reply_count, reply.received_at AS reply_time,
                   d.decision AS ai_decision, review.needed AS ambiguous,
                   EXISTS (SELECT 1 FROM gab_crm_mailing_events e
                           WHERE e.recipient_id=r.id AND e.event_type='investor_no_response') AS no_response
            FROM gab_crm_mailing_recipients r
            JOIN gab_crm_mailings m ON m.id=r.mailing_id
            LEFT JOIN LATERAL (
                SELECT e.detail_json,e.created_at
                FROM gab_crm_mailing_events e
                JOIN gab_crm_mailing_recipients owner ON owner.id=e.recipient_id
                WHERE e.event_type='investor_reply_feedback'
                  AND lower(btrim(owner.email))=lower(btrim(r.email))
                ORDER BY e.created_at DESC,e.id DESC LIMIT 1
            ) f ON true
            LEFT JOIN LATERAL (
                SELECT i.id,i.subject,i.received_at,i.ai_suggested_temperature,i.ai_response_status,
                       i.ai_confidence,i.ai_reason,i.ai_next_action,i.ai_classified_at,
                       count(*) OVER () AS reply_count
                FROM gab_crm_investor_mail i
                JOIN gab_crm_mailing_recipients owner ON owner.id=i.recipient_id
                WHERE i.direction='inbox' AND lower(btrim(owner.email))=lower(btrim(r.email))
                ORDER BY i.received_at DESC,i.id DESC LIMIT 1
            ) reply ON true
            LEFT JOIN LATERAL (
                SELECT e.detail_json->>'decision' AS decision
                FROM gab_crm_mailing_events e
                JOIN gab_crm_mailing_recipients owner ON owner.id=e.recipient_id
                WHERE e.event_type='investor_ai_decision'
                  AND lower(btrim(owner.email))=lower(btrim(r.email))
                  AND e.detail_json->>'message_id'=reply.id::text
                ORDER BY e.created_at DESC,e.id DESC LIMIT 1
            ) d ON true
            LEFT JOIN LATERAL (
                SELECT EXISTS (
                    SELECT 1 FROM gab_crm_mailing_recipients candidate
                    JOIN gab_crm_investor_mail i ON i.candidates @> ARRAY[candidate.id]
                    WHERE lower(btrim(candidate.email))=lower(btrim(r.email))
                      AND i.match_method='ambiguous'
                ) AS needed
            ) review ON true
            WHERE NULLIF(btrim(r.email),'') IS NOT NULL
              AND (%s='all' OR reply.id IS NOT NULL OR review.needed OR EXISTS (
                  SELECT 1 FROM gab_crm_mailing_recipients sent
                  WHERE lower(btrim(sent.email))=lower(btrim(r.email))
                    AND (sent.sent_at IS NOT NULL OR sent.delivery_state IN ('sent','unknown')
                         OR EXISTS (SELECT 1 FROM gab_crm_investor_mail i
                                    WHERE i.recipient_id=sent.id AND i.direction='sent'))))
              AND (%s='' OR r.email ILIKE %s OR r.recipient_name ILIKE %s)
            ORDER BY confirmed_at DESC NULLS LAST,r.sent_at DESC NULLS LAST,r.id DESC LIMIT 5001
        """, [scope,q,'%'+q+'%','%'+q+'%']).fetchall()
    if len(rows)>5000:
        raise HTTPException(status_code=422, detail='Слишком много писем: уточните поиск')
    items=group_recipients(rows)
    if temperature!='all':items=[r for r in items if r['temperature']==temperature]
    if response == 'replied':
        items = [item for item in items if item['reply_count'] or item['response_status'] in ('replied', 'refusal')]
    elif response == 'review':
        items = [item for item in items if item['needs_review']]
    elif response == 'no_response':
        items = [item for item in items if item['response_status'] == 'no_response']
    return {'items':items,'total':len(items),'scope':scope,'manual_assessment':True}


@router.post('/{recipient_id}/feedback')
def save_feedback(recipient_id: int, body: Feedback):
    with get_conn() as conn:
        recipient=conn.execute('SELECT id,mailing_id,email FROM gab_crm_mailing_recipients WHERE id=%s FOR UPDATE',
                               [recipient_id]).fetchone()
        if not recipient or not (recipient.get('email') or '').strip():
            raise HTTPException(status_code=404,detail='Получатель не найден')
        detail=body.model_dump(mode='json')
        detail['assessment_source']='manual'
        event=conn.execute("""INSERT INTO gab_crm_mailing_events
            (mailing_id,recipient_id,event_type,detail_json)
            VALUES(%s,%s,'investor_reply_feedback',%s) RETURNING id,created_at""",
            [recipient['mailing_id'],recipient_id,Jsonb(detail)]).fetchone()
    return {'saved':True,'event':event,'feedback':detail}


@router.get('/{recipient_id}/mail')
def list_mail(recipient_id: int, before_id: int | None = Query(default=None, ge=1)):
    with get_conn() as conn:
        conn.execute('SET TRANSACTION READ ONLY')
        rows = conn.execute("""
            SELECT i.id,i.direction,i.subject,i.received_at,i.sender,i.recipients,
                   i.body_text,i.match_method,i.folder,
                   CASE WHEN i.match_method='ambiguous' THEN (
                       SELECT jsonb_agg(jsonb_build_object('id',r.id,'email',r.email,'name',m.name)
                                        ORDER BY r.id)
                       FROM gab_crm_mailing_recipients r
                       JOIN gab_crm_mailings m ON m.id=r.mailing_id WHERE r.id=ANY(i.candidates)
                   ) END AS candidates
            FROM gab_crm_investor_mail i
            WHERE i.id < COALESCE(%s, 9223372036854775807) AND EXISTS (
                SELECT 1 FROM gab_crm_mailing_recipients selected
                JOIN gab_crm_mailing_recipients owner
                  ON lower(btrim(owner.email))=lower(btrim(selected.email))
                WHERE selected.id=%s AND (i.recipient_id=owner.id OR
                    (i.match_method='ambiguous' AND i.candidates @> ARRAY[owner.id]))
            )
            ORDER BY i.id DESC LIMIT 21
        """, [before_id, recipient_id]).fetchall()
    return {'items': rows[:20], 'next_before_id': rows[19]['id'] if len(rows) > 20 else None}


class Decision(BaseModel):
    message_id: int = Field(ge=1)
    decision: Literal['accept', 'reject']


@router.post('/{recipient_id}/ai-decision')
def save_ai_decision(recipient_id: int, body: Decision):
    with get_conn() as conn:
        recipient = conn.execute("""
            SELECT selected.mailing_id FROM gab_crm_mailing_recipients selected
            JOIN gab_crm_mailing_recipients owner
              ON lower(btrim(owner.email))=lower(btrim(selected.email))
            JOIN gab_crm_investor_mail i ON i.recipient_id=owner.id
            WHERE selected.id=%s AND i.id=%s
              AND i.direction='inbox' AND i.ai_classified_at IS NOT NULL
        """, [recipient_id, body.message_id]).fetchone()
        if not recipient:
            raise HTTPException(404, 'Рекомендация не найдена')
        conn.execute("""
            INSERT INTO gab_crm_mailing_events (mailing_id,recipient_id,event_type,detail_json)
            VALUES (%s,%s,'investor_ai_decision',%s)
        """, [recipient['mailing_id'], recipient_id, Jsonb(body.model_dump())])
    return {'saved': True}


class ResolveMail(BaseModel):
    message_id: int = Field(ge=1)


@router.post('/{recipient_id}/resolve-mail')
def resolve_mail(recipient_id: int, body: ResolveMail):
    with get_conn() as conn:
        conn.execute('SELECT pg_advisory_xact_lock(%s)', [241961083])
        result = conn.execute("""
            UPDATE gab_crm_investor_mail i
            SET recipient_id=r.id,match_method='manual'
            FROM gab_crm_mailing_recipients r
            WHERE i.id=%s AND r.id=%s AND i.match_method='ambiguous'
              AND i.candidates @> ARRAY[r.id]
            RETURNING r.mailing_id
        """, [body.message_id, recipient_id]).fetchone()
        if not result:
            raise HTTPException(409, 'Письмо уже обработано или адресат отсутствует среди кандидатов')
        conn.execute("""
            INSERT INTO gab_crm_mailing_events (mailing_id,recipient_id,event_type,detail_json)
            VALUES (%s,%s,'investor_mail_matched_manually',%s)
        """, [result['mailing_id'], recipient_id, Jsonb(body.model_dump())])
    return {'saved': True}
