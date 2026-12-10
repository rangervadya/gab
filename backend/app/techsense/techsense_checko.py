"""Checko transport and normalization for the Techsense workspace."""
import json
import re
from decimal import Decimal, InvalidOperation
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from fastapi import HTTPException
from psycopg.types.json import Jsonb

from app.integration_config import api_key
from app.mailings.investor_mailings import get_conn

TODAY = "created_at >= date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow'"


def quota(conn):
    count = conn.execute(
        f"SELECT count(*) AS count FROM gab_techsense_history WHERE kind='checko' AND {TODAY}"
    ).fetchone()["count"]
    limit = conn.execute("SELECT daily_limit FROM gab_techsense_settings").fetchone()["daily_limit"]
    return {"used": count, "limit": limit}


def checko(method, params):
    key = {"method": method, **params}
    with get_conn() as conn:
        conn.execute("SELECT pg_advisory_xact_lock(218446, 1)")
        hit = conn.execute(
            "SELECT response FROM gab_techsense_cache WHERE request=%s AND expires_at>now()",
            [Jsonb(key)],
        ).fetchone()
        if hit:
            return hit["response"], True
        token = api_key("CHECKO_API_KEY")
        if not token:
            raise HTTPException(503, "Ключ Checko не подключён")
        budget = quota(conn)
        if budget["used"] >= budget["limit"]:
            raise HTTPException(429, "Достигнут дневной лимит раздела «Техсмысл»")
        conn.execute(
            "INSERT INTO gab_techsense_history(kind,detail) VALUES ('checko',%s)", [Jsonb(key)]
        )
    request = Request(
        f"https://api.checko.ru/v2/{method}",
        data=json.dumps({"key": token, **params}).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urlopen(request, timeout=20) as response:
            payload = json.load(response)
    except HTTPError as error:
        if error.code in (402, 429):
            raise HTTPException(429, "Checko ограничил запросы. Проверьте тариф или остаток квоты.") from None
        raise HTTPException(502, f"Checko вернул HTTP {error.code}") from None
    except (OSError, ValueError):
        raise HTTPException(502, "Не удалось получить ответ Checko") from None
    if not isinstance(payload, dict) or (payload.get("meta") or {}).get("status") != "ok":
        raise HTTPException(502, "Checko не подтвердил запрос. Проверьте ключ и квоту.")
    data = payload.get("data")
    if not isinstance(data, dict):
        raise HTTPException(502, "Неожиданный формат данных Checko")
    with get_conn() as conn:
        conn.execute("""
            INSERT INTO gab_techsense_cache VALUES (%s,%s,now()+interval '24 hours')
            ON CONFLICT (request) DO UPDATE SET response=excluded.response, expires_at=excluded.expires_at
        """, [Jsonb(key), Jsonb(data)])
    return data, False


def profile(data):
    address = data.get("ЮрАдрес")
    status = data.get("Статус")
    okved = data.get("ОКВЭД")
    opf = data.get("ОКОПФ")
    contacts = data.get("Контакты")
    if not isinstance(contacts, dict):
        contacts = {}
    ogrn = str(data.get("ОГРН") or "")
    site = contacts.get("ВебСайт") or contacts.get("Сайт")
    region = data.get("РегионКод")
    if isinstance(address, dict):
        region = region or address.get("КодРегион")
    return {key: value for key, value in {
        "inn": str(data.get("ИНН") or ""), "ogrn": ogrn,
        "name": data.get("НаимСокр") or data.get("НаимПолн"), "full_name": data.get("НаимПолн"),
        "region": str(region).zfill(2) if region else None,
        "address": address.get("АдресРФ") if isinstance(address, dict) else address,
        "status": status.get("Наим") if isinstance(status, dict) else status,
        "okved": okved.get("Код") if isinstance(okved, dict) else okved,
        "industry": okved.get("Наим") if isinstance(okved, dict) else None,
        "extra_okved": data.get("ОКВЭДДоп"),
        "registered": data.get("ДатаРег"),
        "opf": opf.get("Код") if isinstance(opf, dict) else opf,
        "employees": data.get("КолРаб") or data.get("СЧР"),
        "website": site,
        "emails": contacts.get("Емэйл"),
        "phones": contacts.get("Тел"),
        "source": f"https://checko.ru/company/{ogrn}" if re.fullmatch(r"[0-9]{13}", ogrn) else None,
    }.items() if value is not None}


def financials(data):
    values = {}
    for year, record in data.items():
        if not re.fullmatch(r"[0-9]{4}", year) or not isinstance(record, dict):
            continue
        metrics = {}
        for code, field in (("2110", "revenue"), ("2400", "profit")):
            amount = record.get(code)
            if isinstance(amount, dict):
                amount = amount.get("СумОтч")
            try:
                metrics[field] = int(Decimal(str(amount).replace(",", ".")))
            except (InvalidOperation, ValueError, OverflowError):
                continue
        if metrics:
            values[year] = metrics
    return values
