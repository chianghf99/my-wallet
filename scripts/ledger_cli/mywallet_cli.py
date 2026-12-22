#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
MyWallet Ledger CLI for 小艾 Iris (LAPTOP-IJ7URGMN / macOS).

Uses a dedicated least-privilege Firebase Auth account (`iris-ledger@mywallet.local`)
via Firestore REST API v1. Passwords live in the OS credential store (`keyring`) under
service `mywallet-iris-ledger`.

Write safety (2-phase commit):
  1. `propose <action> ...` validates inputs against current Firestore state, calculates
     exact before -> after diffs matching the web app formulas (`js/main.js`, `js/utils/funds.js`),
     and writes a short-lived (5 min) proposal JSON with SHA-256 integrity hash.
  2. `commit --proposal <id>` requires env `MYWALLET_COMMIT_AUTHORIZED=1` (set ONLY by
     homedrive_bot.py after the user taps the Telegram confirmation button), verifies TTL
     and SHA-256, locks atomically, and executes a single Firestore `documents:commit`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import string
import sys
import time
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

try:
    import keyring  # type: ignore
except ImportError:
    keyring = None

try:
    import requests  # type: ignore
except ImportError:
    requests = None

KEYRING_SERVICE = "mywallet-iris-ledger"
DEFAULT_CONFIG_PATH = Path.home() / ".config" / "mywallet" / "iris_ledger.json"
DEFAULT_PROPOSAL_TTL_SEC = 300
SOURCE_TAG = "iris-ledger"
DATE_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$")
PROPOSAL_ID_RE = re.compile(r"^[0-9a-f]{12}$")
DOC_ID_ALPHABET = string.ascii_letters + string.digits
TAIPEI_TZ = ZoneInfo("Asia/Taipei")

if sys.platform == "win32":
    STATE_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local"))) / "mywallet"
else:
    STATE_DIR = Path.home() / ".local" / "state" / "mywallet"

PROPOSALS_DIR = STATE_DIR / "pending_proposals"
AUDIT_LOG_PATH = STATE_DIR / "iris_ledger.log"


# ---------------------------------------------------------------------------
# Helpers & Firestore REST encoding
# ---------------------------------------------------------------------------

def gen_doc_id(length: int = 20) -> str:
    return "".join(random.choice(DOC_ID_ALPHABET) for _ in range(length))


def today_taipei() -> str:
    return datetime.now(TAIPEI_TZ).strftime("%Y-%m-%d")


def validate_ymd(date_str: str) -> str:
    s = (date_str or "").strip()
    if not DATE_RE.match(s):
        raise ValueError(f"日期格式必須為 YYYY-MM-DD，收到：{date_str!r}")
    return s


def validate_currency(cur: str) -> str:
    c = (cur or "").strip().upper()
    if c not in ("TWD", "USD"):
        raise ValueError(f"幣別必須為 TWD 或 USD，收到：{cur!r}")
    return c


def to_fs(v: Any) -> dict[str, Any]:
    if v is None:
        return {"nullValue": None}
    if isinstance(v, bool):
        return {"booleanValue": v}
    if isinstance(v, int):
        return {"integerValue": str(v)}
    if isinstance(v, float):
        if v != v or v in (float("inf"), float("-inf")):
            raise ValueError(f"不可寫入非有限數值：{v}")
        return {"doubleValue": v}
    if isinstance(v, str):
        return {"stringValue": v}
    if isinstance(v, list):
        return {"arrayValue": {"values": [to_fs(x) for x in v]}}
    if isinstance(v, dict):
        return {"mapValue": {"fields": {k: to_fs(x) for k, x in v.items()}}}
    raise TypeError(f"無法轉成 Firestore 值：{type(v).__name__}")


def from_fs(v: dict[str, Any]) -> Any:
    if not v:
        return None
    kind, val = next(iter(v.items()))
    if kind == "nullValue":
        return None
    if kind == "booleanValue":
        return bool(val)
    if kind == "integerValue":
        return int(val)
    if kind == "doubleValue":
        return float(val)
    if kind == "stringValue":
        return str(val)
    if kind == "timestampValue":
        return val
    if kind == "arrayValue":
        return [from_fs(x) for x in val.get("values", [])]
    if kind == "mapValue":
        return {k: from_fs(x) for k, x in val.get("fields", {}).items()}
    return val


def decode_doc(doc: dict[str, Any]) -> dict[str, Any]:
    name = doc.get("name", "")
    doc_id = name.rsplit("/", 1)[-1] if "/" in name else name
    fields = doc.get("fields") or {}
    out = {k: from_fs(v) for k, v in fields.items()}
    out["_id"] = doc_id
    return out


def doc_path(project_id: str, owner_uid: str, rel_path: str) -> str:
    return f"projects/{project_id}/databases/(default)/documents/users/{owner_uid}/{rel_path.lstrip('/')}"


def fs_create_write(
    project_id: str,
    owner_uid: str,
    rel_path: str,
    fields: dict[str, Any],
    server_ts_fields: list[str] | None = None,
) -> dict[str, Any]:
    w: dict[str, Any] = {
        "update": {
            "name": doc_path(project_id, owner_uid, rel_path),
            "fields": {k: to_fs(v) for k, v in fields.items()},
        },
        "currentDocument": {"exists": False},
    }
    if server_ts_fields:
        w["updateTransforms"] = [
            {"fieldPath": fp, "setToServerValue": "REQUEST_TIME"} for fp in server_ts_fields
        ]
    return w


def fs_update_write(
    project_id: str,
    owner_uid: str,
    rel_path: str,
    fields: dict[str, Any],
    server_ts_fields: list[str] | None = None,
) -> dict[str, Any]:
    mask_paths = list(fields.keys())
    w: dict[str, Any] = {
        "update": {
            "name": doc_path(project_id, owner_uid, rel_path),
            "fields": {k: to_fs(v) for k, v in fields.items()},
        },
        "updateMask": {"fieldPaths": mask_paths},
        "currentDocument": {"exists": True},
    }
    if server_ts_fields:
        w["updateTransforms"] = [
            {"fieldPath": fp, "setToServerValue": "REQUEST_TIME"} for fp in server_ts_fields
        ]
    return w


def compute_payload_sha256(writes: list[dict[str, Any]]) -> str:
    canonical = json.dumps(writes, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def fmt_amt(amount: float, currency: str) -> str:
    if currency == "USD":
        return f"US$ {amount:,.2f}"
    return f"NT$ {amount:,.0f}" if float(amount).is_integer() else f"NT$ {amount:,.2f}"


def fmt_num(n: float) -> str:
    return f"{n:,.4f}".rstrip("0").rstrip(".") or "0"


def _clean_str(val: str | None, max_len: int) -> str:
    s = (val or "").strip()
    return s[:max_len]


def _append_audit_log(action: str, proposal_id: str, status: str, detail: str = "") -> None:
    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        ts = datetime.now(TAIPEI_TZ).strftime("%Y-%m-%d %H:%M:%S")
        line = f"[{ts}] {action} id={proposal_id} status={status}"
        if detail:
            line += f" {detail}"
        with AUDIT_LOG_PATH.open("a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


# ---------------------------------------------------------------------------
# Pure planning functions (100% offline testable, match js/main.js & rules)
# ---------------------------------------------------------------------------

def _plan_cash_write(
    project_id: str,
    owner_uid: str,
    cash_doc: dict[str, Any] | None,
    currency: str,
    delta: float,
) -> tuple[dict[str, Any], float, float]:
    key = "usd" if currency == "USD" else "twd"
    exists = cash_doc is not None
    old_twd = float((cash_doc or {}).get("twd") or 0)
    old_usd = float((cash_doc or {}).get("usd") or 0)
    old_val = old_usd if key == "usd" else old_twd
    new_val = round(old_val + delta, 2)
    if exists:
        w = fs_update_write(
            project_id,
            owner_uid,
            "portfolio/cash",
            {key: new_val},
            server_ts_fields=["updatedAt"],
        )
    else:
        fields = {
            "twd": new_val if key == "twd" else 0,
            "usd": new_val if key == "usd" else 0,
            "loan": 0,
        }
        w = fs_create_write(
            project_id,
            owner_uid,
            "portfolio/cash",
            fields,
            server_ts_fields=["updatedAt"],
        )
    return w, old_val, new_val


def _infer_market_type(symbol: str, currency: str) -> str:
    if currency == "USD":
        return "us"
    if symbol.upper().endswith(".TWO"):
        return "otc"
    if symbol.upper().endswith(".TW"):
        return "tse"
    return ""


def _calc_fund_market_value(units: float, nav: float, currency: str) -> float:
    raw = units * nav
    return round(raw, 2) if currency == "USD" else float(round(raw))


def plan_stock_buy(
    project_id: str,
    owner_uid: str,
    stocks: list[dict[str, Any]],
    cash_doc: dict[str, Any] | None,
    *,
    symbol: str,
    shares: float,
    total_amount: float,
    currency: str,
    date_str: str | None = None,
    name: str | None = None,
    memo: str = "",
    sync_cash: bool = True,
    id_gen=gen_doc_id,
) -> dict[str, Any]:
    sym = _clean_str(symbol, 30).upper()
    if not sym:
        raise ValueError("股票代號不可為空")
    cur = validate_currency(currency)
    dt = validate_ymd(date_str or today_taipei())
    sh = float(shares)
    amt = float(total_amount)
    if sh <= 0:
        raise ValueError("買入股數必須大於 0")
    if amt <= 0:
        raise ValueError("買入總金額必須大於 0")

    existing = next((s for s in stocks if str(s.get("symbol") or "").upper() == sym), None)
    if existing and str(existing.get("currency") or "").upper() != cur:
        raise ValueError(
            f"「{sym}」既有幣別為 {existing.get('currency')}，與輸入幣別 {cur} 不一致"
        )

    created_stock = existing is None
    stock_id = existing["_id"] if existing else id_gen()
    cur_shares = float((existing or {}).get("shares") or 0)
    cur_avg = float((existing or {}).get("avgCost") or 0)
    display_name = _clean_str(name or (existing or {}).get("name") or sym, 120)
    clean_memo = _clean_str(memo, 500)

    new_shares = round(cur_shares + sh, 6)
    new_avg = round((cur_shares * cur_avg + amt) / new_shares, 6)
    unit_price = round(amt / sh, 6)

    tx_id = id_gen()
    writes: list[dict[str, Any]] = []

    if created_stock:
        writes.append(fs_create_write(
            project_id,
            owner_uid,
            f"stocks/{stock_id}",
            {
                "symbol": sym,
                "name": display_name,
                "currency": cur,
                "marketType": _infer_market_type(sym, cur),
                "shares": new_shares,
                "avgCost": new_avg,
                "currentPrice": 0,
                "dividends": 0,
                "hiddenFromList": False,
                "source": SOURCE_TAG,
            },
            server_ts_fields=["updatedAt"],
        ))
    else:
        writes.append(fs_update_write(
            project_id,
            owner_uid,
            f"stocks/{stock_id}",
            {
                "shares": new_shares,
                "avgCost": new_avg,
                "hiddenFromList": False,
            },
            server_ts_fields=["updatedAt"],
        ))

    tx_fields: dict[str, Any] = {
        "type": "buy",
        "symbol": sym,
        "name": display_name,
        "shares": sh,
        "price": unit_price,
        "totalAmount": amt,
        "currency": cur,
        "date": dt,
        "memo": clean_memo,
        "loanId": None,
        "cashSynced": bool(sync_cash),
        "sharesBefore": cur_shares,
        "avgCostBefore": cur_avg,
        "stockDocId": stock_id,
        "createdStock": created_stock,
        "source": SOURCE_TAG,
    }
    writes.append(fs_create_write(
        project_id, owner_uid, f"transactions/{tx_id}", tx_fields, server_ts_fields=["timestamp"]
    ))

    preview_lines = [
        f"• 動作：買入 {sym}（{display_name}）{'〔新增庫存〕' if created_stock else ''}",
        f"• 日期：{dt}",
        f"• 股數：{fmt_num(cur_shares)} → {fmt_num(new_shares)}（+{fmt_num(sh)} 股，均價 {fmt_num(unit_price)}）",
        f"• 成本均價：{fmt_num(cur_avg)} → {fmt_num(new_avg)} {cur}",
        f"• 總金額：{fmt_amt(amt, cur)}",
    ]

    if sync_cash:
        cw, old_cash, new_cash = _plan_cash_write(project_id, owner_uid, cash_doc, cur, -amt)
        writes.append(cw)
        preview_lines.append(f"• {cur} 活存：{fmt_amt(old_cash, cur)} → {fmt_amt(new_cash, cur)}")
    else:
        preview_lines.append("• 活存：不同步扣款")

    if clean_memo:
        preview_lines.append(f"• 備註：{clean_memo}")

    return {
        "action": "stock-buy",
        "summary_title": f"買入 {sym} {fmt_num(sh)} 股（{fmt_amt(amt, cur)}）",
        "preview_text": "\n".join(preview_lines),
        "writes": writes,
    }


def plan_stock_sell(
    project_id: str,
    owner_uid: str,
    stocks: list[dict[str, Any]],
    cash_doc: dict[str, Any] | None,
    *,
    symbol: str,
    shares: float,
    total_amount: float,
    currency: str | None = None,
    date_str: str | None = None,
    memo: str = "",
    sync_cash: bool = True,
    hide_zero: bool = False,
    id_gen=gen_doc_id,
) -> dict[str, Any]:
    sym = _clean_str(symbol, 30).upper()
    if not sym:
        raise ValueError("股票代號不可為空")
    dt = validate_ymd(date_str or today_taipei())
    sh = float(shares)
    amt = float(total_amount)
    if sh <= 0:
        raise ValueError("賣出股數必須大於 0")
    if amt < 0:
        raise ValueError("賣出總金額不可為負")

    existing = next((s for s in stocks if str(s.get("symbol") or "").upper() == sym), None)
    if existing is None:
        raise ValueError(f"找不到「{sym}」的既有庫存，為避免誤記請先確認代號或在網頁端處理")

    cur = validate_currency(currency or str(existing.get("currency") or "TWD"))
    if str(existing.get("currency") or "").upper() != cur:
        raise ValueError(
            f"「{sym}」既有幣別為 {existing.get('currency')}，與輸入幣別 {cur} 不一致"
        )

    cur_shares = float(existing.get("shares") or 0)
    cur_avg = float(existing.get("avgCost") or 0)
    if sh > cur_shares + 1e-9:
        raise ValueError(f"庫存「{sym}」僅有 {fmt_num(cur_shares)} 股，不足以賣出 {fmt_num(sh)} 股")

    new_shares = max(0.0, round(cur_shares - sh, 6))
    pnl = round(amt - sh * cur_avg, 2)
    unit_price = round(amt / sh, 6)
    display_name = _clean_str(existing.get("name") or sym, 120)
    clean_memo = _clean_str(memo, 500)
    hidden = bool(hide_zero and new_shares == 0)

    stock_id = existing["_id"]
    realized_id = id_gen()
    tx_id = id_gen()

    writes: list[dict[str, Any]] = [
        fs_update_write(
            project_id,
            owner_uid,
            f"stocks/{stock_id}",
            {
                "shares": new_shares,
                "avgCost": cur_avg,
                "hiddenFromList": hidden,
            },
            server_ts_fields=["updatedAt"],
        )
    ]

    common_log: dict[str, Any] = {
        "type": "sell",
        "symbol": sym,
        "name": display_name,
        "shares": sh,
        "price": unit_price,
        "totalAmount": amt,
        "currency": cur,
        "date": dt,
        "memo": clean_memo,
        "loanId": None,
        "cashSynced": bool(sync_cash),
        "sharesBefore": cur_shares,
        "avgCostBefore": cur_avg,
        "stockDocId": stock_id,
        "createdStock": False,
        "realizedGainsId": realized_id,
        "source": SOURCE_TAG,
    }

    realized_fields = {**common_log, "pnl": pnl}
    writes.append(fs_create_write(
        project_id, owner_uid, f"realized_gains/{realized_id}", realized_fields, server_ts_fields=["timestamp"]
    ))
    writes.append(fs_create_write(
        project_id, owner_uid, f"transactions/{tx_id}", common_log, server_ts_fields=["timestamp"]
    ))

    pnl_sign = "+" if pnl >= 0 else ""
    preview_lines = [
        f"• 動作：賣出 {sym}（{display_name}）",
        f"• 日期：{dt}",
        f"• 股數：{fmt_num(cur_shares)} → {fmt_num(new_shares)}（-{fmt_num(sh)} 股，單價 {fmt_num(unit_price)}）",
        f"• 總金額：{fmt_amt(amt, cur)}",
        f"• 預估已實現損益：{pnl_sign}{fmt_amt(pnl, cur)}（原均價 {fmt_num(cur_avg)}）",
    ]
    if hidden:
        preview_lines.append("• 歸零處理：將從清單隱藏")

    if sync_cash:
        cw, old_cash, new_cash = _plan_cash_write(project_id, owner_uid, cash_doc, cur, amt)
        writes.append(cw)
        preview_lines.append(f"• {cur} 活存：{fmt_amt(old_cash, cur)} → {fmt_amt(new_cash, cur)}")
    else:
        preview_lines.append("• 活存：不同步入帳")

    if clean_memo:
        preview_lines.append(f"• 備註：{clean_memo}")

    return {
        "action": "stock-sell",
        "summary_title": f"賣出 {sym} {fmt_num(sh)} 股（損益 {pnl_sign}{fmt_amt(pnl, cur)}）",
        "preview_text": "\n".join(preview_lines),
        "writes": writes,
    }


def plan_dividend(
    project_id: str,
    owner_uid: str,
    stocks: list[dict[str, Any]],
    cash_doc: dict[str, Any] | None,
    *,
    symbol: str,
    amount: float,
    currency: str | None = None,
    date_str: str | None = None,
    name: str | None = None,
    memo: str = "",
    sync_cash: bool = True,
    id_gen=gen_doc_id,
) -> dict[str, Any]:
    sym = _clean_str(symbol, 30).upper()
    if not sym:
        raise ValueError("股票代號不可為空")
    dt = validate_ymd(date_str or today_taipei())
    amt = float(amount)
    if amt <= 0:
        raise ValueError("股息金額必須大於 0")

    existing = next((s for s in stocks if str(s.get("symbol") or "").upper() == sym), None)
    cur = validate_currency(currency or str((existing or {}).get("currency") or "TWD"))
    display_name = _clean_str(name or (existing or {}).get("name") or sym, 120)
    clean_memo = _clean_str(memo, 500)

    div_id = id_gen()
    tx_id = id_gen()

    common_log: dict[str, Any] = {
        "type": "dividend",
        "symbol": sym,
        "name": display_name,
        "shares": 0,
        "price": 0,
        "totalAmount": amt,
        "currency": cur,
        "date": dt,
        "memo": clean_memo,
        "loanId": None,
        "cashSynced": bool(sync_cash),
        "dividendId": div_id,
        "source": SOURCE_TAG,
    }

    writes: list[dict[str, Any]] = [
        fs_create_write(
            project_id,
            owner_uid,
            f"dividends/{div_id}",
            {**common_log, "amount": amt},
            server_ts_fields=["timestamp"],
        ),
        fs_create_write(
            project_id,
            owner_uid,
            f"transactions/{tx_id}",
            common_log,
            server_ts_fields=["timestamp"],
        ),
    ]

    preview_lines = [
        f"• 動作：領息 {sym}（{display_name}）",
        f"• 日期：{dt}",
        f"• 股息金額：{fmt_amt(amt, cur)}",
    ]

    if existing:
        old_div = float(existing.get("dividends") or 0)
        new_div = round(old_div + amt, 2)
        writes.append(fs_update_write(
            project_id,
            owner_uid,
            f"stocks/{existing['_id']}",
            {"dividends": new_div},
            server_ts_fields=["updatedAt"],
        ))
        preview_lines.append(f"• 累計股息：{fmt_amt(old_div, cur)} → {fmt_amt(new_div, cur)}")

    if sync_cash:
        cw, old_cash, new_cash = _plan_cash_write(project_id, owner_uid, cash_doc, cur, amt)
        writes.append(cw)
        preview_lines.append(f"• {cur} 活存：{fmt_amt(old_cash, cur)} → {fmt_amt(new_cash, cur)}")
    else:
        preview_lines.append("• 活存：不同步入帳")

    if clean_memo:
        preview_lines.append(f"• 備註：{clean_memo}")

    return {
        "action": "dividend",
        "summary_title": f"領息 {sym} {fmt_amt(amt, cur)}",
        "preview_text": "\n".join(preview_lines),
        "writes": writes,
    }


def _match_fund(funds: list[dict[str, Any]], query: str) -> dict[str, Any]:
    q = (query or "").strip()
    if not q:
        raise ValueError("請指定基金 ID、鉅亨代碼或名稱關鍵字")

    # 1. Exact docId or exact cnyesId
    exact = [
        f for f in funds
        if f.get("_id") == q or str(f.get("cnyesId") or "").upper() == q.upper()
    ]
    if len(exact) == 1:
        return exact[0]

    # 2. Case-insensitive substring match on name / cnyesId
    ql = q.lower()
    hits = [
        f for f in funds
        if ql in str(f.get("name") or "").lower() or ql in str(f.get("cnyesId") or "").lower()
    ]
    if len(hits) == 1:
        return hits[0]
    if len(hits) > 1:
        cands = "、".join(
            f"{f.get('name')} ({f.get('cnyesId') or f.get('_id')})" for f in hits[:5]
        )
        raise ValueError(f"命中多檔基金，請指定更精確的名稱或代碼：{cands}")
    raise ValueError(f"找不到符合「{q}」的基金")


def plan_fund_dca(
    project_id: str,
    owner_uid: str,
    funds: list[dict[str, Any]],
    cash_doc: dict[str, Any] | None,
    *,
    fund_query: str,
    added_cost: float,
    added_units: float | None = None,
    nav: float | None = None,
    date_str: str | None = None,
    memo: str = "",
    sync_cash: bool = True,
    id_gen=gen_doc_id,
) -> dict[str, Any]:
    cost = float(added_cost)
    if cost <= 0:
        raise ValueError("本次投入金額必須大於 0")
    dt = validate_ymd(date_str or today_taipei())

    fund = _match_fund(funds, fund_query)
    fund_id = fund["_id"]
    cur = validate_currency(str(fund.get("currency") or "TWD"))
    fund_name = _clean_str(str(fund.get("name") or "共同基金"), 120)
    cnyes_id = _clean_str(str(fund.get("cnyesId") or ""), 30)

    old_cost = float(fund.get("costBasis") or 0)
    old_units = float(fund.get("units") or 0)
    old_val = float(fund.get("currentValue") or 0)
    stored_nav = float(fund.get("nav") or 0)

    input_nav = float(nav) if (nav is not None and float(nav) > 0) else 0.0
    effective_nav = input_nav if input_nav > 0 else stored_nav

    if added_units is not None and float(added_units) > 0:
        add_u = round(float(added_units), 4)
    elif effective_nav > 0:
        add_u = round(cost / effective_nav, 4)
    else:
        raise ValueError("未提供新增單位數，且此基金沒有淨值可供自動推算，請補上 --units 或 --nav")

    if add_u <= 0:
        raise ValueError("新增單位數必須大於 0")

    new_cost = round(old_cost + cost, 2)
    new_units = round(old_units + add_u, 4)
    new_val = (
        _calc_fund_market_value(new_units, effective_nav, cur)
        if effective_nav > 0
        else round(old_val + cost, 2)
    )
    unit_price = round(input_nav, 4) if input_nav > 0 else round(cost / add_u, 4)

    fund_fields: dict[str, Any] = {
        "costBasis": new_cost,
        "units": new_units,
        "currentValue": new_val,
        "purchaseDate": dt,
    }
    if input_nav > 0:
        fund_fields["nav"] = input_nav

    default_memo = "基金定期定額／加碼（扣活存）" if sync_cash else "基金定期定額／加碼（外部帳戶）"
    clean_memo = _clean_str(memo or default_memo, 500)

    tx_id = id_gen()
    writes: list[dict[str, Any]] = [
        fs_update_write(
            project_id,
            owner_uid,
            f"funds/{fund_id}",
            fund_fields,
            server_ts_fields=["updatedAt"],
        ),
        fs_create_write(
            project_id,
            owner_uid,
            f"transactions/{tx_id}",
            {
                "type": "fund_buy",
                "symbol": cnyes_id or "FUND",
                "name": fund_name,
                "shares": add_u,
                "price": unit_price,
                "totalAmount": cost,
                "currency": cur,
                "date": dt,
                "memo": clean_memo,
                "fundDocId": fund_id,
                "cashSynced": bool(sync_cash),
                "source": SOURCE_TAG,
            },
            server_ts_fields=["timestamp"],
        ),
    ]

    preview_lines = [
        f"• 動作：基金加碼 — {fund_name}" + (f" ({cnyes_id})" if cnyes_id else ""),
        f"• 日期：{dt}",
        f"• 本次投入：{fmt_amt(cost, cur)}（淨值/均價 {fmt_num(unit_price)}）",
        f"• 單位數：{fmt_num(old_units)} → {fmt_num(new_units)}（+{fmt_num(add_u)}）",
        f"• 累計成本：{fmt_amt(old_cost, cur)} → {fmt_amt(new_cost, cur)}",
        f"• 更新後市值：{fmt_amt(old_val, cur)} → {fmt_amt(new_val, cur)}",
    ]

    if sync_cash:
        cw, old_cash, new_cash = _plan_cash_write(project_id, owner_uid, cash_doc, cur, -cost)
        writes.append(cw)
        preview_lines.append(f"• {cur} 活存：{fmt_amt(old_cash, cur)} → {fmt_amt(new_cash, cur)}")
    else:
        preview_lines.append("• 活存：外部帳戶扣款（不動帳本活存）")

    return {
        "action": "fund-dca",
        "summary_title": f"基金加碼 {fund_name} {fmt_amt(cost, cur)}",
        "preview_text": "\n".join(preview_lines),
        "writes": writes,
    }


def plan_cash_flow(
    project_id: str,
    owner_uid: str,
    cash_doc: dict[str, Any] | None,
    *,
    flow_type: str,
    amount: float,
    currency: str,
    date_str: str | None = None,
    name: str = "",
    memo: str = "",
    id_gen=gen_doc_id,
) -> dict[str, Any]:
    ft = (flow_type or "").strip().lower()
    if ft not in ("deposit", "withdraw"):
        raise ValueError(f"資金類別必須為 deposit 或 withdraw，收到：{flow_type!r}")
    cur = validate_currency(currency)
    dt = validate_ymd(date_str or today_taipei())
    amt = float(amount)
    if amt <= 0:
        raise ValueError("金額必須大於 0")

    label = "入金" if ft == "deposit" else "出金"
    display_name = _clean_str(name or label, 120)
    clean_memo = _clean_str(memo, 500)
    delta = amt if ft == "deposit" else -amt

    cw, old_cash, new_cash = _plan_cash_write(project_id, owner_uid, cash_doc, cur, delta)
    tx_id = id_gen()
    writes = [
        cw,
        fs_create_write(
            project_id,
            owner_uid,
            f"transactions/{tx_id}",
            {
                "type": ft,
                "symbol": "CASH",
                "name": display_name,
                "shares": 0,
                "price": 0,
                "totalAmount": amt,
                "currency": cur,
                "date": dt,
                "memo": clean_memo,
                "loanId": None,
                "cashSynced": True,
                "source": SOURCE_TAG,
            },
            server_ts_fields=["timestamp"],
        ),
    ]

    preview_lines = [
        f"• 動作：活存{label}（{display_name}）",
        f"• 日期：{dt}",
        f"• 金額：{'+' if ft == 'deposit' else '-'}{fmt_amt(amt, cur)}",
        f"• {cur} 活存：{fmt_amt(old_cash, cur)} → {fmt_amt(new_cash, cur)}",
    ]
    if clean_memo:
        preview_lines.append(f"• 備註：{clean_memo}")

    return {
        "action": "cash",
        "summary_title": f"活存{label} {fmt_amt(amt, cur)}",
        "preview_text": "\n".join(preview_lines),
        "writes": writes,
    }


# ---------------------------------------------------------------------------
# Proposal store (2-phase confirmation with TTL + SHA-256 + atomic lock)
# ---------------------------------------------------------------------------

def save_proposal(plan: dict[str, Any], proposals_dir: Path | None = None, ttl_sec: int = DEFAULT_PROPOSAL_TTL_SEC) -> dict[str, Any]:
    target_dir = proposals_dir if proposals_dir is not None else PROPOSALS_DIR
    target_dir.mkdir(parents=True, exist_ok=True)
    now = time.time()
    pid = os.urandom(6).hex()
    sha = compute_payload_sha256(plan["writes"])
    record = {
        "proposal_id": pid,
        "created_at": now,
        "expires_at": now + ttl_sec,
        "prompted": False,
        "action": plan["action"],
        "summary_title": plan["summary_title"],
        "preview_text": plan["preview_text"],
        "payload_sha256": sha,
        "writes": plan["writes"],
    }
    p = target_dir / f"{pid}.json"
    p.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
    return record


def _validate_proposal_id(pid: str) -> str:
    s = (pid or "").strip().lower()
    if not PROPOSAL_ID_RE.match(s):
        raise ValueError(f"無效的 proposal_id：{pid!r}")
    return s


def list_pending_proposals(proposals_dir: Path | None = None, unprompted_only: bool = False) -> list[dict[str, Any]]:
    target_dir = proposals_dir if proposals_dir is not None else PROPOSALS_DIR
    if not target_dir.exists():
        return []
    now = time.time()
    out: list[dict[str, Any]] = []
    for p in sorted(target_dir.glob("*.json")):
        try:
            rec = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if float(rec.get("expires_at") or 0) <= now:
            try:
                p.unlink()
            except OSError:
                pass
            continue
        if unprompted_only and rec.get("prompted"):
            continue
        out.append({
            "proposal_id": rec.get("proposal_id"),
            "action": rec.get("action"),
            "summary_title": rec.get("summary_title"),
            "preview_text": rec.get("preview_text"),
            "created_at": rec.get("created_at"),
            "expires_at": rec.get("expires_at"),
            "prompted": bool(rec.get("prompted")),
        })
    return out


def mark_proposal_prompted(pid: str, proposals_dir: Path | None = None) -> bool:
    target_dir = proposals_dir if proposals_dir is not None else PROPOSALS_DIR
    safe_id = _validate_proposal_id(pid)
    p = target_dir / f"{safe_id}.json"
    if not p.exists():
        return False
    rec = json.loads(p.read_text(encoding="utf-8"))
    rec["prompted"] = True
    p.write_text(json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8")
    return True


def cancel_proposal(pid: str, proposals_dir: Path | None = None) -> bool:
    target_dir = proposals_dir if proposals_dir is not None else PROPOSALS_DIR
    safe_id = _validate_proposal_id(pid)
    p = target_dir / f"{safe_id}.json"
    if p.exists():
        p.unlink()
        _append_audit_log("cancel", safe_id, "OK")
        return True
    return False


def verify_and_lock_proposal(pid: str, proposals_dir: Path | None = None) -> tuple[dict[str, Any], Path]:
    target_dir = proposals_dir if proposals_dir is not None else PROPOSALS_DIR
    safe_id = _validate_proposal_id(pid)
    src = target_dir / f"{safe_id}.json"
    lock = target_dir / f"{safe_id}.committing"
    if not src.exists():
        raise FileNotFoundError(f"找不到待確認提案 {safe_id}（可能已過期或已處理）")
    try:
        src.rename(lock)
    except OSError as exc:
        raise RuntimeError(f"提案 {safe_id} 正在處理中或已失效：{exc}") from exc

    try:
        rec = json.loads(lock.read_text(encoding="utf-8"))
    except Exception:
        lock.unlink(missing_ok=True)
        raise

    if float(rec.get("expires_at") or 0) <= time.time():
        lock.unlink(missing_ok=True)
        raise TimeoutError(f"提案 {safe_id} 已逾時過期（超過 5 分鐘），請重新產生")

    writes = rec.get("writes")
    if not isinstance(writes, list) or not writes:
        lock.unlink(missing_ok=True)
        raise ValueError(f"提案 {safe_id} 寫入內容異常")

    expected_sha = rec.get("payload_sha256")
    actual_sha = compute_payload_sha256(writes)
    if expected_sha != actual_sha:
        lock.unlink(missing_ok=True)
        raise ValueError(f"提案 {safe_id} SHA-256 驗證失敗（內容疑似被竄改）")

    return rec, lock


# ---------------------------------------------------------------------------
# Firebase Auth + Firestore REST client
# ---------------------------------------------------------------------------

def load_config(config_path: Path = DEFAULT_CONFIG_PATH) -> dict[str, Any]:
    if not config_path.exists():
        raise FileNotFoundError(
            f"找不到設定檔：{config_path}\n"
            f"請先執行 scripts/ledger_cli/setup_iris_ledger.py 完成一次性設定。"
        )
    cfg = json.loads(config_path.read_text(encoding="utf-8"))
    for k in ("owner_uid", "bot_email", "project_id", "api_key"):
        if not cfg.get(k):
            raise ValueError(f"設定檔缺少必要欄位：{k}")
    return cfg


def sign_in_firebase(cfg: dict[str, Any]) -> str:
    if keyring is None or requests is None:
        raise RuntimeError("缺少必要套件，請安裝 requests 與 keyring")
    password = keyring.get_password(KEYRING_SERVICE, cfg["bot_email"])
    if not password:
        raise RuntimeError(
            f"認證管理員找不到密碼（service={KEYRING_SERVICE}, account={cfg['bot_email']}）。\n"
            f"注意：Windows SSH 為 Network Logon 無法讀取 DPAPI keyring，請由 Interactive 環境或桌面終端機執行。"
        )
    url = (
        "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key="
        + urllib.parse.quote(cfg["api_key"])
    )
    resp = requests.post(
        url,
        json={"email": cfg["bot_email"], "password": password, "returnSecureToken": True},
        timeout=20,
    )
    if resp.status_code != 200:
        raise RuntimeError(f"Firebase 登入失敗（HTTP {resp.status_code}）：{resp.text[:300]}")
    token = resp.json().get("idToken")
    if not token:
        raise RuntimeError("Firebase 回應缺少 idToken")
    return token


class FirestoreRestClient:
    def __init__(self, cfg: dict[str, Any], id_token: str):
        self.project_id = cfg["project_id"]
        self.owner_uid = cfg["owner_uid"]
        self.base_url = (
            f"https://firestore.googleapis.com/v1/projects/{self.project_id}"
            f"/databases/(default)/documents/users/{self.owner_uid}"
        )
        self.commit_url = (
            f"https://firestore.googleapis.com/v1/projects/{self.project_id}"
            f"/databases/(default)/documents:commit"
        )
        self.headers = {"Authorization": f"Bearer {id_token}"}

    def get_doc(self, rel_path: str) -> dict[str, Any] | None:
        url = f"{self.base_url}/{rel_path.lstrip('/')}"
        resp = requests.get(url, headers=self.headers, timeout=20)
        if resp.status_code == 404:
            return None
        if resp.status_code != 200:
            raise RuntimeError(f"讀取 {rel_path} 失敗（HTTP {resp.status_code}）：{resp.text[:300]}")
        return decode_doc(resp.json())

    def list_collection(self, col_name: str, page_size: int = 300) -> list[dict[str, Any]]:
        docs: list[dict[str, Any]] = []
        page_token: str | None = None
        while True:
            params: dict[str, Any] = {"pageSize": page_size}
            if page_token:
                params["pageToken"] = page_token
            url = f"{self.base_url}/{col_name}"
            resp = requests.get(url, headers=self.headers, params=params, timeout=20)
            if resp.status_code == 404:
                break
            if resp.status_code != 200:
                raise RuntimeError(f"列舉 {col_name} 失敗（HTTP {resp.status_code}）：{resp.text[:300]}")
            data = resp.json()
            for d in data.get("documents") or []:
                docs.append(decode_doc(d))
            page_token = data.get("nextPageToken")
            if not page_token:
                break
        return docs

    def commit_writes(self, writes: list[dict[str, Any]]) -> dict[str, Any]:
        resp = requests.post(
            self.commit_url,
            headers={**self.headers, "Content-Type": "application/json"},
            json={"writes": writes},
            timeout=25,
        )
        if resp.status_code != 200:
            raise RuntimeError(f"Firestore commit 失敗（HTTP {resp.status_code}）：{resp.text[:400]}")
        return resp.json()


# ---------------------------------------------------------------------------
# Read-only formatting commands
# ---------------------------------------------------------------------------

def cmd_summary(client: FirestoreRestClient) -> str:
    cash = client.get_doc("portfolio/cash") or {}
    cfg = client.get_doc("settings/config") or {}
    stocks = [s for s in client.list_collection("stocks") if float(s.get("shares") or 0) > 0]
    funds = client.list_collection("funds")
    fut_pos = client.list_collection("futures_positions")
    fut_margin = client.get_doc("portfolio/futures_margin") or {}

    tw_cnt = sum(1 for s in stocks if s.get("currency") != "USD")
    us_cnt = sum(1 for s in stocks if s.get("currency") == "USD")
    fut_lots = sum(int(p.get("contracts") or 0) for p in fut_pos)
    rate = cfg.get("exchangeRate")

    lines = [
        "📊 資產帳本摘要",
        f"• 台幣活存：{fmt_amt(float(cash.get('twd') or 0), 'TWD')}",
        f"• 美金活存：{fmt_amt(float(cash.get('usd') or 0), 'USD')}",
    ]
    if rate:
        lines.append(f"• 參考匯率：{float(rate):.3f}")
    lines.extend([
        f"• 持股檔數：台股 {tw_cnt} 檔／美股 {us_cnt} 檔",
        f"• 共同基金：{len(funds)} 檔",
        f"• 期貨未平倉：{len(fut_pos)} 筆（共 {fut_lots} 口）",
        f"• 期貨保證金：{fmt_amt(float(fut_margin.get('twd') or 0), 'TWD')} / {fmt_amt(float(fut_margin.get('usd') or 0), 'USD')}",
    ])
    return "\n".join(lines)


def cmd_stocks(client: FirestoreRestClient, symbol_filter: str | None, show_all: bool) -> str:
    rows = client.list_collection("stocks")
    if symbol_filter:
        sf = symbol_filter.strip().upper()
        rows = [s for s in rows if sf in str(s.get("symbol") or "").upper() or sf in str(s.get("name") or "").upper()]
    if not show_all:
        rows = [s for s in rows if float(s.get("shares") or 0) > 0]
    rows.sort(key=lambda s: (s.get("currency") == "USD", str(s.get("symbol") or "")))
    if not rows:
        return "目前沒有符合條件的持股紀錄。"
    lines = [f"📈 持股清單（共 {len(rows)} 檔）"]
    for s in rows:
        cur = str(s.get("currency") or "TWD")
        sh = float(s.get("shares") or 0)
        avg = float(s.get("avgCost") or 0)
        px = float(s.get("currentPrice") or 0)
        lines.append(
            f"• {s.get('symbol')} {s.get('name') or ''}｜{fmt_num(sh)} 股｜均價 {fmt_num(avg)}｜現價 {fmt_num(px)} {cur}"
        )
    return "\n".join(lines)


def cmd_funds(client: FirestoreRestClient, query: str | None) -> str:
    rows = client.list_collection("funds")
    if query:
        ql = query.strip().lower()
        rows = [f for f in rows if ql in str(f.get("name") or "").lower() or ql in str(f.get("cnyesId") or "").lower()]
    if not rows:
        return "目前沒有符合條件的基金紀錄。"
    lines = [f"🏦 共同基金（共 {len(rows)} 檔）"]
    for f in rows:
        cur = str(f.get("currency") or "TWD")
        code = f.get("cnyesId") or "手動"
        units = float(f.get("units") or 0)
        nav = float(f.get("nav") or 0)
        cost = float(f.get("costBasis") or 0)
        val = float(f.get("currentValue") or 0)
        lines.append(
            f"• {f.get('name')} ({code})｜{fmt_num(units)} 單位 @ {fmt_num(nav)}｜成本 {fmt_amt(cost, cur)}｜市值 {fmt_amt(val, cur)}"
        )
    return "\n".join(lines)


def cmd_futures(client: FirestoreRestClient) -> str:
    pos = client.list_collection("futures_positions")
    margin = client.get_doc("portfolio/futures_margin") or {}
    lines = [
        "⚡ 期貨概況（唯讀）",
        f"• 保證金現金：{fmt_amt(float(margin.get('twd') or 0), 'TWD')} / {fmt_amt(float(margin.get('usd') or 0), 'USD')}",
    ]
    if not pos:
        lines.append("• 目前無未平倉部位")
        return "\n".join(lines)
    for p in pos:
        side = "空" if p.get("direction") == "short" else "多"
        lines.append(
            f"• {p.get('symbol')} {p.get('expiry') or ''}｜{side} {p.get('contracts')} 口｜"
            f"均價 {fmt_num(float(p.get('entryPrice') or 0))}｜現價 {fmt_num(float(p.get('currentPrice') or 0))}"
        )
    return "\n".join(lines)


def cmd_tx(client: FirestoreRestClient, limit: int, tx_type: str | None) -> str:
    rows = client.list_collection("transactions")
    if tx_type:
        rows = [t for t in rows if t.get("type") == tx_type]
    rows.sort(key=lambda t: (str(t.get("date") or ""), str(t.get("timestamp") or "")), reverse=True)
    rows = rows[:max(1, limit)]
    if not rows:
        return "目前沒有符合條件的交易紀錄。"
    type_map = {
        "buy": "買入", "sell": "賣出", "dividend": "領息",
        "deposit": "入金", "withdraw": "出金", "fund_buy": "基金申購",
        "borrow": "借款", "repay": "還款",
    }
    lines = [f"🧾 最近交易紀錄（{len(rows)} 筆）"]
    for t in rows:
        cur = str(t.get("currency") or "TWD")
        tlabel = type_map.get(str(t.get("type") or ""), str(t.get("type") or ""))
        amt = float(t.get("totalAmount") or 0)
        lines.append(f"• {t.get('date')} [{tlabel}] {t.get('name') or t.get('symbol')}｜{fmt_amt(amt, cur)}")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# CLI argument parser
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="MyWallet Ledger CLI for Iris")
    p.add_argument("--config", type=Path, default=DEFAULT_CONFIG_PATH, help="設定檔路徑")
    sub = p.add_subparsers(dest="cmd", required=True)

    # Read-only commands
    sub.add_parser("summary", help="資產帳本摘要")
    p_st = sub.add_parser("stocks", help="列出持股")
    p_st.add_argument("--symbol", help="關鍵字篩選")
    p_st.add_argument("--all", action="store_true", help="包含股數為 0 的項目")

    p_fd = sub.add_parser("funds", help="列出共同基金")
    p_fd.add_argument("--query", help="名稱或代碼篩選")

    sub.add_parser("futures", help="列出期貨未平倉與保證金（唯讀）")

    p_tx = sub.add_parser("tx", help="列出最近交易紀錄")
    p_tx.add_argument("--limit", type=int, default=15)
    p_tx.add_argument("--type", dest="tx_type", help="類型篩選（buy/sell/dividend/fund_buy/deposit/withdraw）")

    # Propose subcommands
    p_prop = sub.add_parser("propose", help="建立待確認的記帳提案（不直接寫入 Firestore）")
    psub = p_prop.add_subparsers(dest="action", required=True)

    pb = psub.add_parser("stock-buy", help="買入股票")
    pb.add_argument("--symbol", required=True)
    pb.add_argument("--shares", type=float, required=True)
    pb.add_argument("--amount", type=float, required=True, help="成交總金額（含手續費）")
    pb.add_argument("--currency", required=True, choices=["TWD", "USD", "twd", "usd"])
    pb.add_argument("--date", default=None)
    pb.add_argument("--name", default=None)
    pb.add_argument("--memo", default="")
    pb.add_argument("--no-sync-cash", action="store_true")

    ps = psub.add_parser("stock-sell", help="賣出股票")
    ps.add_argument("--symbol", required=True)
    ps.add_argument("--shares", type=float, required=True)
    ps.add_argument("--amount", type=float, required=True, help="實收總金額（扣手續費與稅）")
    ps.add_argument("--currency", default=None)
    ps.add_argument("--date", default=None)
    ps.add_argument("--memo", default="")
    ps.add_argument("--no-sync-cash", action="store_true")
    ps.add_argument("--hide-zero", action="store_true")

    pd = psub.add_parser("dividend", help="領取股息")
    pd.add_argument("--symbol", required=True)
    pd.add_argument("--amount", type=float, required=True)
    pd.add_argument("--currency", default=None)
    pd.add_argument("--date", default=None)
    pd.add_argument("--name", default=None)
    pd.add_argument("--memo", default="")
    pd.add_argument("--no-sync-cash", action="store_true")

    pf = psub.add_parser("fund-dca", help="共同基金定期定額／加碼")
    pf.add_argument("--fund", required=True, help="基金名稱關鍵字、鉅亨代碼或文件 ID")
    pf.add_argument("--amount", type=float, required=True, help="本次投入金額")
    pf.add_argument("--units", type=float, default=None, help="本次新增單位數（留空則用淨值試算）")
    pf.add_argument("--nav", type=float, default=None, help="本次成交淨值")
    pf.add_argument("--date", default=None)
    pf.add_argument("--memo", default="")
    pf.add_argument("--no-sync-cash", action="store_true", help="外部帳戶扣款（不動帳本活存）")

    pc = psub.add_parser("cash", help="活存入金／出金")
    pc.add_argument("--type", dest="flow_type", required=True, choices=["deposit", "withdraw"])
    pc.add_argument("--amount", type=float, required=True)
    pc.add_argument("--currency", required=True, choices=["TWD", "USD", "twd", "usd"])
    pc.add_argument("--date", default=None)
    pc.add_argument("--name", default="")
    pc.add_argument("--memo", default="")

    # Proposal lifecycle commands (used by homedrive_bot.py)
    p_lp = sub.add_parser("list-pending", help="列出尚未過期的待確認提案（JSON）")
    p_lp.add_argument("--unprompted", action="store_true")

    p_mp = sub.add_parser("mark-prompted", help="標記提案已推送至 Telegram")
    p_mp.add_argument("--proposal", required=True)

    p_cm = sub.add_parser("commit", help="提交已確認提案（需 MYWALLET_COMMIT_AUTHORIZED=1）")
    p_cm.add_argument("--proposal", required=True)

    p_cn = sub.add_parser("cancel", help="取消並刪除待確認提案")
    p_cn.add_argument("--proposal", required=True)

    return p


def _make_client(config_path: Path) -> tuple[dict[str, Any], FirestoreRestClient]:
    cfg = load_config(config_path)
    token = sign_in_firebase(cfg)
    return cfg, FirestoreRestClient(cfg, token)


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        if args.cmd == "list-pending":
            print(json.dumps(list_pending_proposals(unprompted_only=args.unprompted), ensure_ascii=False))
            return 0

        if args.cmd == "mark-prompted":
            ok = mark_proposal_prompted(args.proposal)
            print(json.dumps({"ok": ok}, ensure_ascii=False))
            return 0 if ok else 1

        if args.cmd == "cancel":
            ok = cancel_proposal(args.proposal)
            print(json.dumps({"ok": ok}, ensure_ascii=False))
            return 0

        if args.cmd == "commit":
            if os.environ.get("MYWALLET_COMMIT_AUTHORIZED") != "1":
                print(
                    json.dumps(
                        {
                            "ok": False,
                            "error": "拒絕直接執行 commit：請由使用者點擊 Telegram 確認按鈕核准入帳。",
                        },
                        ensure_ascii=False,
                    ),
                    file=sys.stderr,
                )
                return 2

            rec, lock_path = verify_and_lock_proposal(args.proposal)
            try:
                _, client = _make_client(args.config)
                client.commit_writes(rec["writes"])
            except Exception as exc:
                _append_audit_log("commit", rec["proposal_id"], "ERROR", str(exc)[:200])
                print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
                return 1
            finally:
                lock_path.unlink(missing_ok=True)

            _append_audit_log("commit", rec["proposal_id"], "OK", f"action={rec.get('action')}")
            print(json.dumps({
                "ok": True,
                "proposal_id": rec["proposal_id"],
                "summary_title": rec.get("summary_title", ""),
            }, ensure_ascii=False))
            return 0

        # Commands requiring Firebase read access
        cfg, client = _make_client(args.config)

        if args.cmd == "summary":
            print(cmd_summary(client))
            return 0
        if args.cmd == "stocks":
            print(cmd_stocks(client, args.symbol, args.all))
            return 0
        if args.cmd == "funds":
            print(cmd_funds(client, args.query))
            return 0
        if args.cmd == "futures":
            print(cmd_futures(client))
            return 0
        if args.cmd == "tx":
            print(cmd_tx(client, args.limit, args.tx_type))
            return 0

        if args.cmd == "propose":
            if args.action == "stock-buy":
                stocks = client.list_collection("stocks")
                cash = client.get_doc("portfolio/cash")
                plan = plan_stock_buy(
                    cfg["project_id"], cfg["owner_uid"], stocks, cash,
                    symbol=args.symbol, shares=args.shares, total_amount=args.amount,
                    currency=args.currency, date_str=args.date, name=args.name,
                    memo=args.memo, sync_cash=not args.no_sync_cash,
                )
            elif args.action == "stock-sell":
                stocks = client.list_collection("stocks")
                cash = client.get_doc("portfolio/cash")
                plan = plan_stock_sell(
                    cfg["project_id"], cfg["owner_uid"], stocks, cash,
                    symbol=args.symbol, shares=args.shares, total_amount=args.amount,
                    currency=args.currency, date_str=args.date, memo=args.memo,
                    sync_cash=not args.no_sync_cash, hide_zero=args.hide_zero,
                )
            elif args.action == "dividend":
                stocks = client.list_collection("stocks")
                cash = client.get_doc("portfolio/cash")
                plan = plan_dividend(
                    cfg["project_id"], cfg["owner_uid"], stocks, cash,
                    symbol=args.symbol, amount=args.amount, currency=args.currency,
                    date_str=args.date, name=args.name, memo=args.memo,
                    sync_cash=not args.no_sync_cash,
                )
            elif args.action == "fund-dca":
                funds = client.list_collection("funds")
                cash = client.get_doc("portfolio/cash")
                plan = plan_fund_dca(
                    cfg["project_id"], cfg["owner_uid"], funds, cash,
                    fund_query=args.fund, added_cost=args.amount,
                    added_units=args.units, nav=args.nav, date_str=args.date,
                    memo=args.memo, sync_cash=not args.no_sync_cash,
                )
            elif args.action == "cash":
                cash = client.get_doc("portfolio/cash")
                plan = plan_cash_flow(
                    cfg["project_id"], cfg["owner_uid"], cash,
                    flow_type=args.flow_type, amount=args.amount,
                    currency=args.currency, date_str=args.date,
                    name=args.name, memo=args.memo,
                )
            else:
                raise ValueError(f"不支援的 action：{args.action}")

            rec = save_proposal(plan)
            _append_audit_log("propose", rec["proposal_id"], "OK", f"action={rec['action']}")
            print(
                f"已建立待確認提案（proposal_id={rec['proposal_id']}，5 分鐘內有效）：\n"
                f"{rec['preview_text']}\n\n"
                "請提醒使用者點擊 Telegram 訊息下方的「✅ 確認入帳」按鈕完成寫入（勿自行呼叫 commit）。"
            )
            return 0

        raise ValueError(f"未知指令：{args.cmd}")

    except Exception as exc:
        print(f"錯誤：{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
