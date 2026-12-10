from datetime import datetime
from decimal import Decimal
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import sys
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from psycopg.types.json import Jsonb
from app.company.company_panel import Record, payload
from app.mailings.investor_mailings import get_conn

HELP = """Напишите, например:
У нас сейчас бюджет 200 тысяч
Расход 15 500 — сервер
Приход 80 000 — оплата проекта
Задача: отправить договор; ответственный: Вадим; срок: 2026-12-10
План: запустить новый сайт; срок: 2026-12-20
Команда: Анна; должность: дизайнер
Перед записью бот покажет черновик."""
LABELS = {
    "budget": "Бюджет", "income": "Приход", "expense": "Расход",
    "todo": "Задача", "planned": "План", "active": "Сотрудник",
}
MONEY = re.compile(
    r"(?P<amount>(?:[0-9]{1,3}(?:[ \u00a0\u202f][0-9]{3})+|[0-9]+)(?:[,.][0-9]{1,2})?)"
    r"\s*(?P<unit>тысяч(?:а|и)?|тыс\.?|миллион(?:а|ов)?|млн\.?)?"
    r"(?:\s*(?:₽|руб(?:\.|лей|ля)?))?(?=$|\s|[:;,.—–-])", re.I,
)


def parse(text, today):
    clean = text.strip()
    finance = re.match(r"^(?:(?:у нас сейчас|у нас|сейчас)\s+)?(бюджет|приход|расход)\b\s*[:=—-]?\s*(.*)$", clean, re.I | re.S)
    if finance:
        kind, details = finance.groups()
        amount = MONEY.match(details)
        if not amount:
            raise ValueError("Укажите сумму цифрами, например «Бюджет 200 тысяч».")
        number = re.sub(r"\s", "", amount["amount"]).replace(",", ".")
        unit = (amount["unit"] or "").lower()
        multiplier = 1000 if unit.startswith("тыс") else 1_000_000 if unit else 1
        kopecks = Decimal(number) * multiplier * 100
        if not 0 < kopecks <= 100_000_000_000:
            raise ValueError("Укажите сумму от одной копейки до миллиарда рублей.")
        statuses = {"бюджет": "budget", "приход": "income", "расход": "expense"}
        status = statuses[kind.lower()]
        title = details[amount.end():].strip(" :;.,—–-") or ("Бюджет месяца" if status == "budget" else LABELS[status])
        return "finance", Record(title=title, status=status, amount=int(kopecks), due=today)
    header = re.match(r"^(задача|план|команда|сотрудник)\s*:\s*(.+)$", clean, re.I | re.S)
    if not header:
        raise ValueError("Не понял, в какой раздел записать сообщение.")
    kind, rest = header.groups()
    category, status = {
        "задача": ("tasks", "todo"), "план": ("plans", "planned"),
        "команда": ("team", "active"), "сотрудник": ("team", "active"),
    }[kind.lower()]
    title, *parts = rest.split(";")
    fields = {}
    allowed = {"ответственный": "owner", "должность": "owner", "срок": "due", "описание": "description"}
    for part in parts:
        name, sep, value = part.strip().partition(":")
        if not sep or name.lower() not in allowed:
            raise ValueError("После точки с запятой укажите поле: ответственный, должность, срок или описание.")
        fields[allowed[name.lower()]] = value.strip()
    try:
        return category, Record(title=title.strip(), status=status, **fields)
    except ValueError as error:
        raise ValueError("Проверьте название и срок. Дату укажите как ГГГГ-ММ-ДД.") from error


def telegram(token, method, **arguments):
    request = Request(f"https://api.telegram.org/bot{token}/{method}",
                      data=json.dumps(arguments).encode(), headers={"Content-Type": "application/json"})
    with urlopen(request, timeout=40) as response:
        result = json.load(response)
    if not result.get("ok"):
        raise RuntimeError("Telegram API rejected " + method)
    return result["result"]


def draft(chat_id, update_id, category, record):
    with get_conn() as conn:
        row = conn.execute("""
            INSERT INTO gab_review_telegram_drafts (id,chat_id,update_id,category,data)
            VALUES (%s,%s,%s,%s,%s)
            ON CONFLICT (chat_id,update_id) DO NOTHING RETURNING id
        """, [uuid4(), chat_id, update_id, category, payload(category, record)]).fetchone()
        if row is None:
            row = conn.execute("""
                SELECT id FROM gab_review_telegram_drafts
                WHERE chat_id=%s AND update_id=%s AND state='pending'
            """, [chat_id, update_id]).fetchone()
        conn.commit()
        return row["id"] if row else None


def resolve(chat_id, identifier, action):
    with get_conn() as conn:
        row = conn.execute("""
            SELECT id,category,data,state FROM gab_review_telegram_drafts
            WHERE id=%s AND chat_id=%s FOR UPDATE
        """, [identifier, chat_id]).fetchone()
        if row is None:
            return "Черновик не найден."
        if row["state"] != "pending":
            return "Запись уже сохранена." if row["state"] == "saved" else "Черновик отменён."
        state = "saved" if action == "save" else "cancelled"
        if state == "saved":
            conn.execute("""
                INSERT INTO gab_review_company_records (id,category,data)
                VALUES (%s,%s,%s) ON CONFLICT (id) DO NOTHING
            """, [row["id"], row["category"], Jsonb(row["data"])])
        conn.execute("UPDATE gab_review_telegram_drafts SET state=%s WHERE id=%s", [state, identifier])
        conn.commit()
    return "Сохранено в панели." if state == "saved" else "Черновик отменён."


def handle(token, allowed, update, today):
    callback = update.get("callback_query")
    event = callback or update.get("message", {})
    message = event.get("message", {}) if callback else event
    sender = event.get("from", {}).get("id")
    chat = message.get("chat", {})
    if chat.get("type") != "private" or chat.get("id") != sender:
        return
    if not callback and message.get("text") == "/id":
        telegram(token, "sendMessage", chat_id=sender, text=f"Ваш Telegram ID: {sender}")
        return
    if sender not in allowed:
        return
    if callback:
        action, _, identifier = event.get("data", "").partition(":")
        if action not in {"save", "cancel"}:
            return
        try:
            identifier = UUID(identifier)
        except ValueError:
            return
        response = resolve(sender, identifier, action)
        telegram(token, "answerCallbackQuery", callback_query_id=event["id"], text=response)
        return
    text = message.get("text", "")
    if text in {"/start", "/help"}:
        telegram(token, "sendMessage", chat_id=sender, text=HELP)
        return
    try:
        category, record = parse(text, today)
    except ValueError as error:
        telegram(token, "sendMessage", chat_id=sender, text=str(error) + "\n\n" + HELP)
        return
    identifier = draft(sender, update["update_id"], category, record)
    if identifier is None:
        return
    lines = [LABELS[record.status] + " · " + record.title]
    if record.amount:
        formatted = f"{Decimal(record.amount) / 100:,.2f}".replace(",", " ").replace(".", ",")
        lines.append(formatted + " ₽")
    if record.owner:
        lines.append(record.owner)
    if record.due:
        lines.append(record.due.strftime("%d.%m.%Y"))
    if record.description:
        lines.append(record.description)
    telegram(token, "sendMessage", chat_id=sender, text="Проверьте запись:\n" + "\n".join(lines),
             reply_markup={"inline_keyboard": [[
                 {"text": "Сохранить", "callback_data": f"save:{identifier}"},
                 {"text": "Отмена", "callback_data": f"cancel:{identifier}"},
             ]]})


def run():
    token = os.environ["GAB_TELEGRAM_BOT_TOKEN"]
    allowed = {int(value) for value in os.getenv("GAB_TELEGRAM_ALLOWED_IDS", "").split(",") if value.strip()}
    local_zone = ZoneInfo("Europe/Moscow")
    offset = None
    while True:
        try:
            args = {"timeout": 25, "allowed_updates": ["message", "callback_query"]}
            if offset is not None:
                args["offset"] = offset
            for update in telegram(token, "getUpdates", **args):
                try:
                    handle(token, allowed, update, datetime.now(local_zone).date())
                except HTTPError as error:
                    if error.code not in {400, 403}:
                        raise
                    print(f"Telegram отклонил ответ: HTTP {error.code}", file=sys.stderr, flush=True)
                offset = update["update_id"] + 1
        except Exception as error:
            print(f"Ошибка Telegram-бота: {type(error).__name__}", file=sys.stderr, flush=True)
            time.sleep(8)


if __name__ == "__main__":
    lock_path = Path("/tmp/gab-review-company-telegram.lock")
    with lock_path.open("a+") as lock:
        if sys.argv[1:] == ["--stop"]:
            lock.seek(0)
            pid = lock.read().strip()
            if pid.isdigit():
                try:
                    argv = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
                    if argv[1:3] == [b"-m", b"app.company_telegram"] and b"--stop" not in argv:
                        os.kill(int(pid), signal.SIGTERM)
                except (FileNotFoundError, ProcessLookupError):
                    pass
        else:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            lock.seek(0)
            lock.truncate()
            lock.write(str(os.getpid()))
            lock.flush()
            run()
