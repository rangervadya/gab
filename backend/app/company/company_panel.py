import base64
import binascii
import re
import secrets
from datetime import date
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, Response
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field, SecretStr, model_validator

from app.mailings.investor_mailings import get_conn
from app.company_accounts import account, owner_key, password_digest, router as accounts_router, username_key

from app.web_assets import FRONTEND

router = APIRouter()
router.include_router(accounts_router)
Category = Literal["tasks", "plans", "team", "finance"]
STATUSES = {
    "tasks": {"todo", "doing", "done"},
    "plans": {"planned", "active", "done"},
    "team": {"active", "away", "inactive"},
    "finance": {"income", "expense", "budget"},
}


class Record(BaseModel):
    title: str = Field(min_length=1, max_length=180)
    status: str
    description: str = Field(default="", max_length=3000)
    owner: str = Field(default="", max_length=180)
    due: date | None = None
    amount: int | None = Field(default=None, gt=0, le=100_000_000_000)
    version: int | None = Field(default=None, ge=1)
    assignee: str | None = Field(default=None, max_length=32)
    photos: list[str] = Field(default_factory=list, max_length=3)

    employee_login: str = ""
    employee_password: SecretStr = SecretStr("")

    @model_validator(mode="after")
    def clean_title(self):
        self.title = self.title.strip()
        if not self.title:
            raise ValueError("Укажите название.")
        return self


def payload(category, body):
    if body.status not in STATUSES[category]:
        raise HTTPException(422, "Выберите статус из списка.")
    if category == "finance" and (body.amount is None or body.due is None):
        raise HTTPException(422, "Укажите сумму и дату операции.")
    data = body.model_dump(mode="json", exclude={"version", "assignee", "photos", "employee_login", "employee_password"})
    if category != "finance":
        data["amount"] = None
    return Jsonb(data)


def permissions(request, category, operation):
    user = account(request)
    if user["role"] == "director":
        return user
    if category == "tasks" or (category == "plans" and operation == "update"):
        return user
    raise HTTPException(403, "Этот раздел или действие доступно директору.")


def edit_record(conn, category, identifier, version, user):
    row = conn.execute("""
        SELECT data FROM gab_review_company_records
        WHERE id=%s AND category=%s AND version=%s AND archived_at IS NULL
        FOR UPDATE
    """, [identifier, category, version]).fetchone()
    if row is None:
        raise HTTPException(409, "Запись изменилась. Обновите страницу.")
    if user["role"] != "director" and owner_key(row["data"].get("owner")) != user["owner_key"]:
        raise HTTPException(403, "Это запись другого ответственного.")
    return row["data"]


def image_data(encoded):
    if len(encoded) > 2_666_668:
        raise HTTPException(422, "Фото должно весить не больше 2 МБ.")
    try:
        data = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        raise HTTPException(422, "Не удалось прочитать фото.") from None
    if len(data) > 2_000_000:
        raise HTTPException(422, "Фото должно весить не больше 2 МБ.")
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", data
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png", data
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp", data
    raise HTTPException(422, "Поддерживаются JPEG, PNG и WebP.")


def task_owner(conn, body, default):
    if not body.assignee:
        return default
    row = conn.execute("SELECT display_name FROM gab_company_accounts WHERE username=%s",
                       [body.assignee]).fetchone()
    if row is None:
        raise HTTPException(422, "Выберите сотрудника из списка.")
    return row["display_name"]


@router.get("/api/company-panel/assignees")
def assignees(request: Request):
    account(request)
    with get_conn() as conn:
        return conn.execute("""
            SELECT username,display_name FROM gab_company_accounts
            ORDER BY display_name, username
        """).fetchall()


@router.get("/api/company-panel/tasks/{record_id}/photos/{photo_id}")
def download_photo(record_id: UUID, photo_id: UUID, request: Request):
    user = account(request)
    with get_conn() as conn:
        row = conn.execute("""
            SELECT p.content, p.content_type FROM gab_company_task_photos p
            JOIN gab_review_company_records t ON t.id=p.task_id
            WHERE t.id=%s AND p.id=%s AND t.archived_at IS NULL AND t.category='tasks'
              AND (%s='director' OR gab_company_owner_key(t.data->>'owner')=%s)
        """, [record_id, photo_id, user["role"], user["owner_key"]]).fetchone()
    if row is None:
        raise HTTPException(404, "Фото не найдено.")
    return Response(bytes(row["content"]), media_type=row["content_type"], headers={
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    })


@router.get("/workspace", include_in_schema=False)
def panel(request: Request):
    account(request)
    return FileResponse(FRONTEND / "workspace" / "company-panel.html",
                        headers={"Cache-Control": "no-store"})


@router.get("/api/company-panel")
def records(request: Request):
    user = account(request)
    with get_conn() as conn:
        return conn.execute("""
            SELECT id, category, data, version FROM gab_review_company_records
            WHERE archived_at IS NULL
              AND (%s = 'director' OR (category IN ('tasks','plans') AND gab_company_owner_key(data->>'owner') = %s))
            ORDER BY created_at DESC, id
        """, [user["role"], user["owner_key"]]).fetchall()


@router.get("/api/company-panel/today")
def today_report(request: Request):
    user = account(request)
    with get_conn() as conn:
        return conn.execute("""
            WITH bounds AS (
                SELECT date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') AS local_day
            )
            SELECT completed_by AS owner, count(*)::integer AS total
            FROM gab_review_company_records, bounds
            WHERE category = 'tasks' AND data->>'status' = 'done'
              AND completed_at >= (local_day AT TIME ZONE 'Europe/Moscow')
              AND completed_at < ((local_day + interval '1 day') AT TIME ZONE 'Europe/Moscow')
              AND (%s = 'director' OR gab_company_owner_key(completed_by) = %s)
            GROUP BY completed_by ORDER BY total DESC, completed_by NULLS LAST
        """, [user["role"], user["owner_key"]]).fetchall()


@router.post("/api/company-panel/{category}", status_code=201)
def create(category: Category, body: Record, request: Request, response: Response):
    user = permissions(request, category, "create")
    if body.photos and category != "tasks":
        raise HTTPException(422, "Фото можно прикрепить только к задаче.")
    pictures = [(str(uuid4()), *image_data(item)) for item in body.photos]
    identifier = uuid4()
    credentials = None
    with get_conn() as conn:
        if category == "tasks":
            default = body.owner if user["role"] == "director" else user["display_name"]
            body = body.model_copy(update={"owner": task_owner(conn, body, default)})
        if category == "team":
            response.headers["Cache-Control"] = "no-store"
            login = username_key(body.employee_login)
            chosen_password = body.employee_password.get_secret_value()
            if login and not re.fullmatch(r"[a-z0-9][a-z0-9_.-]{2,31}", login):
                raise HTTPException(422, "Логин должен содержать 3–32 символа: латинские буквы, цифры, точка, дефис или подчёркивание. Начните с буквы или цифры.")
            if chosen_password and not 12 <= len(chosen_password) <= 128:
                raise HTTPException(422, "Пароль должен содержать от 12 до 128 символов.")
            existing = conn.execute("SELECT username FROM gab_company_accounts WHERE owner_key=%s",
                                    [owner_key(body.title)]).fetchone()
            if existing is not None and (login or chosen_password):
                raise HTTPException(409, "У сотрудника с этим именем уже есть аккаунт. Укажите другое имя или оставьте поля доступа пустыми, чтобы использовать существующий аккаунт.")
            if existing is None:
                username = login or "staff-" + secrets.token_hex(4)
                password = chosen_password or secrets.token_urlsafe(15)
                salt = secrets.token_bytes(16)
                account_row = conn.execute("""
                    INSERT INTO gab_company_accounts(username,display_name,owner_key,role,password_hash)
                    VALUES (%s,%s,%s,'developer',%s) ON CONFLICT DO NOTHING RETURNING username
                """, [username, body.title, owner_key(body.title), salt.hex() + ":" + password_digest(password, salt)]).fetchone()
                if account_row is None:
                    raise HTTPException(409, "Логин или имя уже заняты. Проверьте данные и повторите.")
                credentials = {"username": username, "password": password}
        contents = dict(payload(category, body).obj)
        if pictures:
            contents["photo_ids"] = [photo_id for photo_id, _, _ in pictures]
        row = conn.execute("""
            INSERT INTO gab_review_company_records (id, category, data)
            VALUES (%s, %s, %s) RETURNING id, category, data, version
        """, [identifier, category, Jsonb(contents)]).fetchone()
        for photo_id, content_type, image in pictures:
            conn.execute("""
                INSERT INTO gab_company_task_photos (id,task_id,content_type,content)
                VALUES (%s,%s,%s,%s)
            """, [photo_id, identifier, content_type, image])
        conn.commit()
        return {**row, "credentials": credentials}


@router.put("/api/company-panel/{category}/{record_id}")
def update(category: Category, record_id: UUID, body: Record, request: Request):
    user = permissions(request, category, "update")
    with get_conn() as conn:
        old = edit_record(conn, category, record_id, body.version, user)
        if user["role"] != "director":
            if category == "plans":
                body = Record.model_validate({**old, "status": body.status, "version": body.version})
        if category == "tasks":
            default = body.owner if user["role"] == "director" else old.get("owner", user["display_name"])
            body = body.model_copy(update={"owner": task_owner(conn, body, default)})
        data = dict(payload(category, body).obj)
        if category == "tasks" and "photo_ids" in old:
            data["photo_ids"] = old["photo_ids"]
        row = conn.execute("""
            UPDATE gab_review_company_records SET data=%s, version=version+1
            WHERE id=%s AND category=%s AND version=%s AND archived_at IS NULL
            RETURNING id, category, data, version
        """, [Jsonb(data), record_id, category, body.version]).fetchone()
        if row is None:
            raise HTTPException(409, "Запись изменилась. Обновите страницу.")
        conn.commit()
        return row


@router.delete("/api/company-panel/{category}/{record_id}/{version}", status_code=204)
def archive(category: Category, record_id: UUID, version: int, request: Request):
    user = permissions(request, category, "archive")
    with get_conn() as conn:
        edit_record(conn, category, record_id, version, user)
        row = conn.execute("""
            UPDATE gab_review_company_records SET archived_at=now(), version=version+1
            WHERE id=%s AND category=%s AND version=%s AND archived_at IS NULL
            RETURNING id
        """, [record_id, category, version]).fetchone()
        if row is None:
            raise HTTPException(409, "Запись изменилась. Обновите страницу.")
        conn.commit()
