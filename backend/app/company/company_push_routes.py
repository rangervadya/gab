import base64
from pathlib import Path
import re
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from app.mailings.investor_mailings import get_conn

router = APIRouter()
DATA = Path("/srv/gab-review-data/company-web-push")
HOSTS = {"fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"}
SUFFIXES = (".push.apple.com", ".notify.windows.com", ".push.services.mozilla.com")


def validate_endpoint(endpoint):
    try:
        parts = urlsplit(endpoint)
        host = parts.hostname or ""
        safe = (
            parts.scheme == "https" and parts.netloc == host and not parts.fragment and parts.path != ""
            and (host in HOSTS or host.endswith(SUFFIXES))
            and not any(ord(ch) < 33 or ord(ch) > 126 or ch == "\\" for ch in endpoint)
        )
    except ValueError:
        safe = False
    if not safe:
        raise HTTPException(422, "Этот сервис доставки уведомлений не поддерживается.")
    return endpoint


def validate_key(key, size):
    if not re.fullmatch(r"[A-Za-z0-9_-]+", key):
        raise HTTPException(422, "Ключ подписки некорректен.")
    decoded = base64.urlsafe_b64decode(key + "=" * (-len(key) % 4)) if len(key) % 4 != 1 else b""
    if len(decoded) != size or (size == 65 and decoded[0] != 4):
        raise HTTPException(422, "Ключ подписки некорректен.")


class Device(BaseModel):
    endpoint: str = Field(max_length=1800)


class DeviceKeys(BaseModel):
    p256dh: str = Field(max_length=100)
    auth: str = Field(max_length=30)


class DeviceSubscription(Device):
    keys: DeviceKeys


@router.get("/api/company-panel/push/key")
def push_key(request: Request):
    from app.company_accounts import account
    account(request)
    try:
        return {"key": (DATA / "vapid-public").read_text().strip()}
    except OSError:
        raise HTTPException(503, "Доставка push ещё не настроена.") from None


@router.post("/api/company-panel/push/subscription", status_code=204)
def subscribe(request: Request, body: DeviceSubscription):
    from app.company_accounts import COOKIE, account, token_hash
    user = account(request)
    endpoint = validate_endpoint(body.endpoint)
    validate_key(body.keys.p256dh, 65)
    validate_key(body.keys.auth, 16)
    session = token_hash(request.cookies[COOKIE])
    with get_conn() as conn:
        conn.execute("SELECT username FROM gab_company_accounts WHERE username=%s FOR UPDATE", [user["username"]])
        conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", [endpoint])
        previous = conn.execute("""
            SELECT username FROM gab_company_push_subscriptions WHERE endpoint=%s FOR UPDATE
        """, [endpoint]).fetchone()
        if previous is None or previous["username"] != user["username"]:
            count = conn.execute("""
                SELECT count(*) AS total FROM gab_company_push_subscriptions WHERE username=%s
            """, [user["username"]]).fetchone()["total"]
            if count >= 12:
                raise HTTPException(409, "Достигнут лимит устройств для этого аккаунта.")
            conn.execute("DELETE FROM gab_company_push_subscriptions WHERE endpoint=%s AND username<>%s",
                         [endpoint, user["username"]])
        conn.execute("""
            INSERT INTO gab_company_push_subscriptions(endpoint,session_hash,username,p256dh,auth)
            VALUES (%s,%s,%s,%s,%s)
            ON CONFLICT(endpoint) DO UPDATE SET session_hash=excluded.session_hash, username=excluded.username,
                p256dh=excluded.p256dh,auth=excluded.auth,updated_at=now()
        """, [endpoint, session, user["username"], body.keys.p256dh, body.keys.auth])
        conn.commit()


@router.delete("/api/company-panel/push/subscription", status_code=204)
def unsubscribe(request: Request, body: Device):
    from app.company_accounts import account
    user = account(request)
    with get_conn() as conn:
        conn.execute("DELETE FROM gab_company_push_subscriptions WHERE endpoint=%s AND username=%s",
                     [body.endpoint, user["username"]])
        conn.commit()


@router.post("/api/company-panel/push/test", status_code=204)
def test_push(request: Request, body: Device):
    from app.company_accounts import account
    user = account(request)
    with get_conn() as conn:
        row = conn.execute("""
            INSERT INTO gab_company_push_delivery(endpoint,event_id)
            SELECT endpoint, -1 FROM gab_company_push_subscriptions
            WHERE endpoint=%s AND username=%s
            ON CONFLICT DO NOTHING RETURNING endpoint
        """, [body.endpoint, user["username"]]).fetchone()
        if not row and not conn.execute("""
            SELECT 1 FROM gab_company_push_subscriptions WHERE endpoint=%s AND username=%s
        """, [body.endpoint, user["username"]]).fetchone():
            raise HTTPException(404, "Сначала включите уведомления на этом телефоне.")
        conn.commit()
