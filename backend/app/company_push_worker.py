import base64
import json
import os
import sys
import tempfile

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
import requests
from pywebpush import WebPushException, webpush

from app.company.company_push_routes import DATA, validate_endpoint
from app.mailings.investor_mailings import get_conn

PRIVATE = DATA / "vapid-private.pem"
PUBLIC = DATA / "vapid-public"
SUBJECT = "https://seo.techsmysl.cloud-ip.cc"


class PushSession(requests.Session):
    def request(self, method, url, **kwargs):
        validate_endpoint(url)
        kwargs["allow_redirects"] = False
        return super().request(method, url, **kwargs)


def write_file(path, content):
    with tempfile.NamedTemporaryFile(dir=DATA, delete=False) as file:
        file.write(content)
        temp = file.name
    os.replace(temp, path)


def initialize():
    if PRIVATE.exists():
        key = serialization.load_pem_private_key(PRIVATE.read_bytes(), password=None)
    else:
        key = ec.generate_private_key(ec.SECP256R1())
        write_file(PRIVATE, key.private_bytes(serialization.Encoding.PEM,
                   serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    point = key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    write_file(PUBLIC, base64.urlsafe_b64encode(point).rstrip(b"=") + b"\n")


def deliver(session, row):
    task_messages = {"todo": "Задача к выполнению.", "doing": "Задача в работе.", "done": "Задача готова."}
    message = task_messages.get(row.get("status")) if row.get("category") == "tasks" else None
    if row.get("task_assigned"):
        message = "Назначена задача."
    body = {"title": "Техсмысл", "body": message or "В рабочей панели есть новое уведомление.",
            "tag": "techsmysl-event-" + str(row["event_id"])}
    if row["event_id"] == -1:
        body.update(body="Проверка уведомлений прошла.", tag="techsmysl-test")
    try:
        result = webpush(
            subscription_info={"endpoint": row["endpoint"], "keys": {"p256dh": row["p256dh"], "auth": row["auth"]}},
            data=json.dumps(body, ensure_ascii=False),
            vapid_private_key=str(PRIVATE), vapid_claims={"sub": SUBJECT},
            ttl=3600, timeout=(3, 5), requests_session=session,
        )
        return result.status_code
    except WebPushException as error:
        return error.response.status_code if error.response is not None else 0
    except requests.RequestException:
        return 0


def run():
    with get_conn() as conn:
        conn.execute("DELETE FROM gab_company_sessions WHERE expires_at <= now()")
        conn.execute("DELETE FROM gab_company_push_delivery WHERE created_at < now() - interval '1 day'")
        conn.commit()
    with PushSession() as session:
        for _ in range(10):
            with get_conn() as conn:
                row = conn.execute("""
                    SELECT d.endpoint,d.event_id,d.attempts,p.p256dh,p.auth,e.category,e.status,e.task_assigned
                    FROM gab_company_push_delivery d JOIN gab_company_push_subscriptions p USING(endpoint)
                    JOIN gab_company_sessions s ON s.token_hash=p.session_hash
                    LEFT JOIN gab_company_events e ON e.id=d.event_id
                    WHERE d.next_attempt <= now() AND s.expires_at > now()
                    ORDER BY d.next_attempt, d.event_id
                    LIMIT 1 FOR UPDATE OF d SKIP LOCKED
                """).fetchone()
                if not row:
                    break
                keys = [row["endpoint"], row["event_id"]]
                status = deliver(session, row)
                if status in {404, 410}:
                    conn.execute("DELETE FROM gab_company_push_subscriptions WHERE endpoint=%s", keys[:1])
                elif 200 <= status < 300 or status in {400, 413} or row["attempts"] >= 6:
                    conn.execute("DELETE FROM gab_company_push_delivery WHERE endpoint=%s AND event_id=%s", keys)
                else:
                    conn.execute("""
                        UPDATE gab_company_push_delivery
                        SET attempts=attempts+1,next_attempt=now()+(%s * interval '1 second')
                        WHERE endpoint=%s AND event_id=%s
                    """, [min(3600, 30 * 2 ** row["attempts"]), *keys])
                if not 200 <= status < 300:
                    print("Web Push: provider status", status, flush=True)
                conn.commit()


if __name__ == "__main__":
    if sys.argv[1:] == ["--init"]:
        initialize()
    else:
        run()
