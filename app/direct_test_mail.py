"""Yandex SMTP for confirmed runs and the separately restricted test action."""
import base64
import json
import re
import smtplib
import ssl
from dataclasses import dataclass
from email import policy
from email.message import EmailMessage
from email.utils import formatdate, make_msgid
from pathlib import Path

from fastapi import HTTPException

SETTINGS = Path("/srv/gab-review-data/smtp-test.json")
ADDRESS = re.compile(r"[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+")


@dataclass(frozen=True, repr=False)
class TestSMTP:
    user: str
    recipient: str
    password: str


def load_test_smtp(recipient=None):
    try:
        values = json.loads(SETTINGS.read_text())
        config = TestSMTP(values["user"], values["recipient"], values["password"])
        if (not all(isinstance(value, str) for value in vars(config).values())
                or not config.password or not ADDRESS.fullmatch(config.recipient)
                or not ADDRESS.fullmatch(config.user)
                or config.user.rsplit("@", 1)[1].lower() != "yandex.ru"):
            raise ValueError
    except (OSError, ValueError, TypeError, KeyError):
        raise HTTPException(503, "Прямой SMTP для теста не настроен") from None
    if recipient is not None and recipient.casefold() != config.recipient.casefold():
        raise HTTPException(403, "Для прямого теста разрешён только настроенный тестовый адрес")
    return config


def send_direct_test(config, payload):
    return send_direct_mail(config, config.recipient, payload)


def send_direct_mail(config, recipient, payload):
    message = EmailMessage(policy=policy.SMTP)
    message["From"] = config.user
    message["To"] = recipient
    message["Subject"] = payload["subject"]
    message["Date"] = formatdate(usegmt=True)
    message["Message-ID"] = make_msgid(domain=config.user.rsplit("@", 1)[1])
    if payload["body_text"].strip():
        message.set_content(payload["body_text"], charset="utf-8")
    else:
        message.set_content(payload["body_html"], subtype="html", charset="utf-8")

    for attachment in payload["attachments"]:
        mime = attachment["mime_type"].partition(";")[0].strip()
        maintype, separator, subtype = mime.partition("/")
        if not separator or not maintype or not subtype:
            maintype, subtype = "application", "octet-stream"
        message.add_attachment(base64.b64decode(attachment["data_base64"]),
                               maintype=maintype, subtype=subtype, filename=attachment["filename"])

    smtp = None
    try:
        smtp = smtplib.SMTP_SSL("smtp.yandex.ru", 465, timeout=30,
                               context=ssl.create_default_context())
        smtp.login(config.user, config.password)
        refused = smtp.send_message(message, from_addr=config.user, to_addrs=[recipient])
        if refused:
            raise smtplib.SMTPRecipientsRefused(refused)
    except smtplib.SMTPAuthenticationError:
        raise HTTPException(502, "Яндекс отклонил авторизацию SMTP. Проверьте пароль приложения.") from None
    except smtplib.SMTPRecipientsRefused:
        raise HTTPException(502, "SMTP Яндекса отклонил адрес получателя.") from None
    except (OSError, smtplib.SMTPException):
        raise HTTPException(502, "SMTP не подтвердил отправку. Проверьте ящик перед повтором.") from None
    finally:
        if smtp is not None:
            try:
                smtp.close()
            except OSError:
                pass
    return str(message["Message-ID"])
