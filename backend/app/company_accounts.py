from functools import lru_cache
import getpass
import hashlib
import hmac
import re
import secrets
import sys
import unicodedata

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from app.mailings.investor_mailings import get_conn

from app.company.company_push_routes import router as push_router

from app.web_assets import FRONTEND

router = APIRouter()
router.include_router(push_router)
DOMAIN = "seo.techsmysl.cloud-ip.cc"
ORIGIN = "https://" + DOMAIN
COOKIE = "__Host-gab-panel"
LOGIN = "/workspace/login"
WORKSPACE_ASSETS = FRONTEND / "workspace"
ASSETS = {"company-panel.js", "company-panel.css", "company-signin.js", "chart.umd.min.js", "company-finance.js", "company-push.js", "company-worker.js", "company.webmanifest", "company-icon-192.png", "company-icon-512.png"}
PANEL_API = re.compile(r"/api/company-panel(?:/(?:today|me|login|logout|assignees|tasks/[0-9a-f-]{36}/photos/[0-9a-f-]{36}|notifications(?:/read)?|push/(?:key|subscription|test)|(?:tasks|plans|team|finance)(?:/[0-9a-f-]{36}(?:/[0-9]+)?)?))?")


TEAM_PAGES = {
    "/techsense": FRONTEND / "techsense" / "techsense.html",
    "/techsense/tenders": FRONTEND / "techsense" / "techsense-tenders.html",
    "/mailings": FRONTEND / "mailings" / "mailings.html",
}
STATIC_REFERENCE = re.compile(r"/static/[A-Za-z0-9._/-]+\.(?:js|css|woff2?|svg|png|ico)(?![A-Za-z0-9.])")
TEAM_TECHSENSE_POST = re.compile(
    r"/api/techsense/(?:search|companies/[0-9]+/(?:enrich|analyze)|export/[a-z0-9]+)"
)


@lru_cache(maxsize=1)
def team_static_assets():
    allowed = {"/static/crm.css", "/static/techsense.css", "/static/techsense.js", "/static/techsense-tenders.js"}
    for filename in TEAM_PAGES.values():
        try:
            html = filename.read_text(encoding="utf-8")
        except OSError:
            continue
        allowed.update(STATIC_REFERENCE.findall(html))
    return frozenset(allowed)


def team_access(path, method):
    path = path.rstrip("/")
    if method in {"GET", "HEAD"}:
        if path in TEAM_PAGES or path in team_static_assets():
            return True
        if path == "/api/mailings" or path.startswith("/api/mailings/"):
            return True
        if path in {"/api/techsense/settings", "/api/techsense/companies", "/api/techsense/industries",
                    "/api/techsense/history"}:
            return True
    if path == "/api/techsense/tenders" or path.startswith("/api/techsense/tenders/"):
        return method in {"GET", "HEAD", "POST", "PUT", "DELETE"}
    if path == "/api/techsense/companies" and method == "PATCH":
        return True
    return method == "POST" and bool(TEAM_TECHSENSE_POST.fullmatch(path))


def username_key(value):
    return value.strip().lower()


def owner_key(value):
    return " ".join(unicodedata.normalize("NFC", value or "").lower().split())


def password_digest(password, salt):
    return hashlib.scrypt(password.encode(), salt=salt, n=32768, r=8, p=3, maxmem=64 * 1024**2, dklen=32).hex()


def token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def read_account(token):
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", token or ""):
        return None
    with get_conn() as conn:
        return conn.execute("""
            SELECT a.username, a.display_name, a.owner_key, a.role, a.last_seen
            FROM gab_company_sessions s JOIN gab_company_accounts a USING(username)
            WHERE s.token_hash=%s AND s.expires_at > now()
        """, [token_hash(token)]).fetchone()


def account(request):
    value = getattr(request.state, "company_account", None)
    if value is None:
        value = read_account(request.cookies.get(COOKIE))
    if value is None:
        raise HTTPException(401, "Войдите в рабочую панель.")
    return value


async def company_access(request, call_next):
    path = request.url.path
    assets = path.removeprefix("/workspace-assets/") in ASSETS and path.startswith("/workspace-assets/")
    if assets and request.method in {"GET", "HEAD"}:
        return await call_next(request)
    public = request.method == "GET" and path == LOGIN or request.method == "POST" and path == "/api/company-panel/login"
    panel = path == "/workspace" or bool(PANEL_API.fullmatch(path))
    token = request.cookies.get(COOKIE)
    # This layer handles only the HTTPS proxy hostname. The private legacy routes retain their existing auth.
    if public or panel or token:
        if request.headers.get("host", "").lower() != DOMAIN:
            if public or panel:
                return JSONResponse({"detail": "Откройте " + ORIGIN + " для входа."}, status_code=403)
            return None
        if request.method not in {"GET", "HEAD", "OPTIONS"} and request.headers.get("origin") != ORIGIN:
            return JSONResponse({"detail": "Запрос должен идти со страницы панели."}, status_code=403)
        if public:
            return await call_next(request)
        user = await run_in_threadpool(read_account, token)
        if user:
            request.state.company_account = user
            if panel or user["role"] == "director" or team_access(path, request.method):
                response = await call_next(request)
                if panel:
                    response.headers["Cache-Control"] = "no-store"
                return response
            detail = ("Разработчикам доступен просмотр рассылок. Изменение и отправка доступны директору."
                      if path == "/api/mailings" or path.startswith("/api/mailings/") else
                      "Раздел или действие доступно директору.")
            return JSONResponse({"detail": detail}, status_code=403)
        if panel:
            if path == "/workspace" and request.method == "GET":
                return RedirectResponse(LOGIN, status_code=303, headers={"Cache-Control": "no-store"})
            return JSONResponse({"detail": "Войдите в рабочую панель."}, status_code=401)
    return None


class Credentials(BaseModel):
    username: str = Field(max_length=32)
    password: str = Field(max_length=128)


class Seen(BaseModel):
    through: int = Field(ge=0)


@router.get(LOGIN, include_in_schema=False)
def login_page():
    return FileResponse(WORKSPACE_ASSETS / "company-signin.html", headers={"Cache-Control": "no-store"})


@router.get("/workspace-assets/{filename}", include_in_schema=False)
def assets(filename: str):
    if filename not in ASSETS:
        raise HTTPException(404)
    headers = {"Service-Worker-Allowed": "/", "Cache-Control": "no-cache"} if filename == "company-worker.js" else None
    content_type = "application/manifest+json" if filename == "company.webmanifest" else None
    return FileResponse(WORKSPACE_ASSETS / filename, headers=headers, media_type=content_type)


@router.post("/api/company-panel/login")
def login(body: Credentials):
    name = username_key(body.username)
    denied = JSONResponse({"detail": "Неверный логин или пароль. При частых попытках подождите 10 минут."},
                          status_code=401, headers={"Cache-Control": "no-store"})
    with get_conn() as conn:
        user = conn.execute("""
            SELECT username,password_hash,attempts,locked_until > now() AS locked,
                   locked_until IS NOT NULL AND locked_until <= now() AS expired
            FROM gab_company_accounts WHERE username=%s FOR UPDATE
        """, [name]).fetchone()
        if user is None or user["locked"]:
            return denied
        salt, expected = user["password_hash"].split(":")
        if not hmac.compare_digest(password_digest(body.password, bytes.fromhex(salt)), expected):
            attempts = (0 if user["expired"] else user["attempts"]) + 1
            conn.execute("""
                UPDATE gab_company_accounts SET attempts=%s,
                    locked_until=CASE WHEN %s >= 8 THEN now()+interval '10 minutes' ELSE NULL END
                WHERE username=%s
            """, [attempts, attempts, name])
            conn.commit()
            return denied
        token = secrets.token_urlsafe(32)
        conn.execute("DELETE FROM gab_company_sessions WHERE expires_at <= now()")
        conn.execute("UPDATE gab_company_accounts SET attempts=0,locked_until=NULL WHERE username=%s", [name])
        conn.execute("""
            INSERT INTO gab_company_sessions(token_hash,username,expires_at)
            VALUES (%s,%s,now()+interval '7 days')
        """, [token_hash(token), name])
        conn.commit()
    response = JSONResponse({"ok": True}, headers={"Cache-Control": "no-store"})
    response.set_cookie(COOKIE, token, max_age=604800, path="/", secure=True, httponly=True, samesite="lax")
    return response


@router.post("/api/company-panel/logout", status_code=204)
def logout(request: Request):
    with get_conn() as conn:
        token = request.cookies.get(COOKIE, "")
        conn.execute("DELETE FROM gab_company_sessions WHERE token_hash=%s", [token_hash(token)])
        conn.commit()
    response = Response(status_code=204)
    response.delete_cookie(COOKIE, path="/", secure=True, httponly=True, samesite="lax")
    return response


@router.get("/api/company-panel/me")
def me(request: Request):
    user = account(request)
    return {key: user[key] for key in ("username", "display_name", "role")}


@router.get("/api/company-panel/notifications")
def notifications(request: Request):
    user = account(request)
    with get_conn() as conn:
        return conn.execute("""
            SELECT id,category,title,owner,status,task_assigned,created_at,id > %s AS unread
            FROM gab_company_events WHERE (%s = 'director' OR (owner_key = %s AND (category <> 'tasks' OR status = 'doing' OR task_assigned)))
            ORDER BY id DESC LIMIT 50
        """, [user["last_seen"], user["role"], user["owner_key"]]).fetchall()


@router.post("/api/company-panel/notifications/read", status_code=204)
def mark_read(request: Request, body: Seen):
    user = account(request)
    with get_conn() as conn:
        conn.execute("""
            UPDATE gab_company_accounts SET last_seen=greatest(last_seen, least(%s,
                coalesce((SELECT max(id) FROM gab_company_events), 0)))
            WHERE username=%s
        """, [body.through, user["username"]])
        conn.commit()


def set_password():
    if len(sys.argv) != 4:
        sys.exit('Использование: python -m app.company_accounts ЛОГИН director|developer "Имя"')
    name, role, display = username_key(sys.argv[1]), sys.argv[2], sys.argv[3].strip()
    if not re.fullmatch(r"[a-z0-9][a-z0-9_.-]{2,31}", name) or role not in {"director", "developer"} or not 1 <= len(display) <= 180:
        sys.exit("Проверьте логин, роль и отображаемое имя.")
    password = getpass.getpass("Пароль (12–128 знаков): ")
    if not 12 <= len(password) <= 128 or password != getpass.getpass("Повторите пароль: "):
        sys.exit("Пароли не совпали или длина не подходит.")
    salt = secrets.token_bytes(16)
    hashed = salt.hex() + ":" + password_digest(password, salt)
    with get_conn() as conn:
        conn.execute("""
            INSERT INTO gab_company_accounts(username,display_name,owner_key,role,password_hash)
            VALUES (%s,%s,%s,%s,%s)
            ON CONFLICT(username) DO UPDATE SET display_name=excluded.display_name,
                owner_key=excluded.owner_key,role=excluded.role,password_hash=excluded.password_hash,
                attempts=0,locked_until=NULL
        """, [name, display, owner_key(display), role, hashed])
        conn.execute("DELETE FROM gab_company_sessions WHERE username=%s", [name])
        conn.commit()
    print("Учётная запись сохранена:", name)


if __name__ == "__main__":
    set_password()
