#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Mywallet 即時報價橋接器（Windows 24H 常駐執行）。

從 Windows PC 連接正規報價串流並節流推送至 Firebase Realtime Database：
  - 台股：永豐 Shioaji WebSocket（api.subscribe 逐筆串流，嚴禁盤中輪詢）
  - 美股正盤：Finnhub WebSocket（免費方案最多 50 檔即時逐筆）
  - 美股盤前／盤後／夜盤：Yahoo v8 fulldayPrice（每 20 秒補齊盤外參考價）
  - 期貨日夜盤：住宅 IP 直連期交所 MIS（之後開永豐期貨可改 shioaji_futures=true 切換）

安全設計：
  - 複用 billbot.json 的機器人帳號 + Windows 認證管理員（mywallet-billbot-firebase），
    不需要最高權限 Firebase Service Account。
  - 只讀 RTDB /liveSubscriptions/{owner_uid} 的純代號清單，只寫 /liveQuotes/{owner_uid}。
  - 僅使用 Shioaji API_KEY + SECRET_KEY 讀報價，不載入交易 CA 憑證（.pfx）。

用法：
  python quote_bridge.py                # 正常常駐執行
  python quote_bridge.py --check        # 檢查設定、認證與套件是否就緒（不印機密）
  python quote_bridge.py --force-live   # 忽略休市時段限制，強制測試連線與寫入
  python quote_bridge.py --install-task # 在 Windows 工作排程器建立開機常駐任務
"""

import argparse
import html
import json
import math
import os
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, 'reconfigure'):
        try:
            _stream.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass

CONFIG_DIR = Path.home() / '.config' / 'mywallet'
BILLBOT_CONFIG_PATH = CONFIG_DIR / 'billbot.json'
SECRETS_PATH = CONFIG_DIR / 'quote_secrets.json'

if sys.platform == 'win32':
    LOG_PATH = Path(os.environ.get('LOCALAPPDATA') or (Path.home() / 'AppData' / 'Local')) \
        / 'mywallet' / 'mywallet-quote-bridge.log'
else:
    LOG_PATH = Path.home() / 'Library' / 'Logs' / 'mywallet-quote-bridge.log'

KEYRING_BOT_SERVICE = 'mywallet-billbot-firebase'
KEYRING_TG_SERVICE = 'mywallet-telegram'
KEYRING_TG_TOKEN_ACCOUNT = 'iris_bot_token'
TASK_NAME = 'MyWallet-QuoteBridge'
PYTHON_WIN_PATH = r'C:\Users\chicken\AppData\Local\Programs\Python\Python313\python.exe'
PYTHONW_WIN_PATH = r'C:\Users\chicken\AppData\Local\Programs\Python\Python313\pythonw.exe'

TZ_TAIPEI = ZoneInfo('Asia/Taipei')
TZ_ET = ZoneInfo('America/New_York')

TAIFEX_MIS_URL = 'https://mis.taifex.com.tw/futures/api/getQuoteList'
TAIFEX_PRODUCTS = {
    'TX':  {'cid': 'TXF', 'kind': '1'},
    'MTX': {'cid': 'MXF', 'kind': '1'},
    'TMF': {'cid': 'TMF', 'kind': '1'},
    'CDF': {'cid': 'CDF', 'kind': '4'},
    'QFF': {'cid': 'QFF', 'kind': '4'},
}
PINNED_FUTURES_SYMBOLS = ('MTX', 'TMF')
SPREAD_CIDS = ('MXF', 'TMF')
CID_TO_LABEL = {'MXF': '小臺', 'TMF': '微臺'}
LOCAL_SPREAD_PATH = LOG_PATH.parent / 'live_futures_spread.json'

_SYMBOL_RE = re.compile(r'^([A-Z]{3})([A-L])(\d)-([FM])$')
_FUT_CONTRACT_RE = re.compile(r'^[A-Z]{3}[A-L]\d$')
SHIOAJI_MAX_SESSION_SEC = 12 * 3600
SHIOAJI_ALERT_CONSECUTIVE_FAILS = 3
SHIOAJI_ALERT_STALE_SEC = 180.0
SHIOAJI_ALERT_COOLDOWN_SEC = 3600.0


def log(msg, level='INFO'):
    line = f"{datetime.now():%Y-%m-%d %H:%M:%S} [{level}] {msg}"
    print(line, flush=True)
    try:
        LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        with LOG_PATH.open('a', encoding='utf-8') as f:
            f.write(line + '\n')
    except OSError:
        pass


# --- 純函式（可獨立單元測試） ---------------------------------------------

def encode_rtdb_key(symbol):
    return str(symbol or '').strip().upper().replace('.', '_DOT_')


def decode_rtdb_key(key):
    return str(key or '').replace('_DOT_', '.')


def normalize_tw_symbol(symbol):
    return re.sub(r'\.(TW|TWO)$', '', str(symbol or '').strip().upper())


def is_tw_stock_hours(now_tp=None):
    """台北時間週一～週五 08:50～13:35（含試撮與收盤結算緩衝，供訂閱與快照切換）。"""
    dt = now_tp or datetime.now(TZ_TAIPEI)
    if dt.weekday() >= 5:
        return False
    hhmm = dt.hour * 100 + dt.minute
    return 850 <= hhmm <= 1335


def is_tw_stock_strict_hours(now_tp=None):
    """台股連續撮合監控時段（09:02～13:24，避開試撮與尾盤 5 分鐘集合競價）。"""
    dt = now_tp or datetime.now(TZ_TAIPEI)
    if dt.weekday() >= 5:
        return False
    hhmm = dt.hour * 100 + dt.minute
    return 902 <= hhmm <= 1324


def get_futures_session_mode(now_tp=None):
    """回傳期貨時段：'day'（日盤 08:40~13:50）、'night'（夜盤 14:55~次日05:05）或 None。"""
    dt = now_tp or datetime.now(TZ_TAIPEI)
    wd = dt.weekday()  # 0=Mon ... 5=Sat, 6=Sun
    hhmm = dt.hour * 100 + dt.minute

    if wd < 5 and 840 <= hhmm <= 1350:
        return 'day'
    if wd < 5 and hhmm >= 1455:
        return 'night'
    # 週二～週六清晨 00:00~05:05 為前一日夜盤延續（週六清晨是週五夜盤）
    if 1 <= wd <= 5 and hhmm <= 505:
        return 'night'
    return None


def is_futures_strict_hours(now_tp=None):
    """期貨連續撮合監控時段（日盤 08:47～13:43、夜盤 15:02～次日04:58）。"""
    dt = now_tp or datetime.now(TZ_TAIPEI)
    wd = dt.weekday()
    hhmm = dt.hour * 100 + dt.minute

    if wd < 5 and 847 <= hhmm <= 1343:
        return True
    if wd < 5 and hhmm >= 1502:
        return True
    if 1 <= wd <= 5 and hhmm <= 458:
        return True
    return False


def get_us_session_mode(now_et=None):
    """回傳美股時段：'regular' | 'extended' | 'closed'。"""
    dt = now_et or datetime.now(TZ_ET)
    wd = dt.weekday()  # 0=Mon ... 4=Fri, 5=Sat, 6=Sun
    hhmm = dt.hour * 100 + dt.minute

    if wd == 5:
        return 'closed'
    if wd == 6:
        return 'extended' if hhmm >= 2055 else 'closed'

    # Mon-Fri
    if 920 <= hhmm <= 1610:
        return 'regular'
    if wd == 4 and hhmm >= 2005:
        return 'closed'
    if wd < 4 and 2000 < hhmm < 2055:
        return 'closed'
    return 'extended'


def is_us_regular_strict_hours(now_et=None):
    """美股正規盤連續撮合監控時段（美東週一～週五 09:32～15:58，排除開收盤前後緩衝）。"""
    dt = now_et or datetime.now(TZ_ET)
    if dt.weekday() >= 5:
        return False
    hhmm = dt.hour * 100 + dt.minute
    return 932 <= hhmm <= 1558


def parse_yahoo_chart_payload(payload):
    """從 Yahoo v8 /chart 回應擷取正規盤現價、前收與盤外價，對齊 valuation.js。"""
    result = ((payload or {}).get('chart') or {}).get('result') or []
    if not result:
        return None
    meta = result[0].get('meta') or {}
    reg = meta.get('regularMarketPrice')
    if not isinstance(reg, (int, float)) or reg <= 0:
        return None
    prev = meta.get('previousClose') or meta.get('chartPreviousClose') or reg
    ext = None
    for k in ('fulldayPrice', 'postMarketPrice', 'preMarketPrice'):
        v = meta.get(k)
        if isinstance(v, (int, float)) and v > 0:
            ext = float(v)
            break
    out = {'p': float(reg), 'pc': float(prev)}
    if ext is not None:
        out['ext'] = ext
    return out


def _parse_taifex_symbol_id(symbol_id, ref_year=None):
    m = _SYMBOL_RE.match(str(symbol_id or '').strip())
    if not m:
        return None
    month = ord(m.group(2)) - 64
    cur_year = ref_year or datetime.now(TZ_TAIPEI).year
    base = (cur_year // 10) * 10
    year = base + int(m.group(3))
    if year < cur_year - 1:
        year += 10
    return {
        'product': m.group(1),
        'contract_month': f"{year}{month:02d}",
        'session': 'night' if m.group(4) == 'M' else 'day',
    }


def _taifex_effective_stamp(item, session):
    cdate = str(item.get('CDate') or '')
    ctime = str(item.get('CTime') or '').zfill(6)
    if len(cdate) != 8 or len(ctime) != 6:
        return ''
    if session == 'night' and ctime < '060000':
        try:
            d = datetime.strptime(cdate, '%Y%m%d')
            from datetime import timedelta
            cdate = (d + timedelta(days=1)).strftime('%Y%m%d')
        except ValueError:
            pass
    return cdate + ctime


def parse_taifex_mis_list(items, ref_year=None):
    """解析期交所 MIS QuoteList，回傳 (近月報價, {契約月份: 報價})。"""
    by_month = {}
    for item in items or []:
        parsed = _parse_taifex_symbol_id(item.get('SymbolID'), ref_year=ref_year)
        if not parsed:
            continue
        raw_p = item.get('CLastPrice')
        try:
            price = float(raw_p) if raw_p not in (None, '', '-') else 0.0
        except (TypeError, ValueError):
            price = 0.0
        if price <= 0:
            continue
        cm = parsed['contract_month']
        stamp = _taifex_effective_stamp(item, parsed['session'])
        raw_ref = item.get('CRefPrice')
        try:
            ref_p = float(raw_ref) if raw_ref not in (None, '', '-') else 0.0
        except (TypeError, ValueError):
            ref_p = 0.0
        prev = by_month.get(cm)
        if not prev or stamp >= prev['stamp']:
            row = {
                'p': price,
                'contractMonth': cm,
                'session': parsed['session'],
                'stamp': stamp,
            }
            if ref_p > 0:
                row['pc'] = ref_p
            by_month[cm] = row
    if not by_month:
        return None, {}
    near_cm = sorted(by_month.keys())[0]
    return by_month[near_cm], by_month


# --- Shioaji 1.8.1 相容輔助純函式 -----------------------------------------

def extract_tick_arg(*args):
    """相容 Shioaji 1.8.1 單參數 (tick,) 與舊版 (exchange, tick) callback。"""
    return args[-1] if args else None


def _parse_delivery_date(raw):
    """解析 Shioaji 合約 delivery_date 為 datetime.date，無法解析回傳 None。"""
    if raw is None:
        return None
    if isinstance(raw, datetime):
        return raw.date()
    if isinstance(raw, date):
        return raw
    s = str(raw).strip()
    if not s:
        return None
    for fmt in ('%Y-%m-%d', '%Y/%m/%d'):
        try:
            return datetime.strptime(s[:10], fmt).date()
        except ValueError:
            continue
    return None


def select_shioaji_futures_contracts(contracts, limit=2, now_tp=None):
    """過濾出有效且未結算的具體月份期貨契約（排除 MXFR1/MXFR2、週契約及結算日 13:30 後過期契約），依交割月排序。"""
    dt = now_tp or datetime.now(TZ_TAIPEI)
    today = dt.date()
    hhmm = dt.hour * 100 + dt.minute
    by_month = {}
    for c in contracts or []:
        code = str(getattr(c, 'code', '') or '').strip().upper()
        dm = str(getattr(c, 'delivery_month', '') or '').strip()
        if not _FUT_CONTRACT_RE.match(code) or not dm:
            continue
        dd = _parse_delivery_date(getattr(c, 'delivery_date', None))
        if dd is not None and (dd < today or (dd == today and hhmm >= 1330)):
            continue
        if dm not in by_month:
            by_month[dm] = c
    return [by_month[dm] for dm in sorted(by_month.keys())[:limit]]


def _is_us_extended_session(session):
    if session is None:
        return False
    is_ext = getattr(session, 'is_extended_hours', None)
    if isinstance(is_ext, bool):
        return is_ext
    name = str(getattr(session, 'name', '') or session)
    return any(tag in name for tag in ('PreMarket', 'AfterHours', 'Overnight'))


def _to_float(val):
    """安全轉換 int / float / Decimal / 數字字串為 float，無效值回傳 None。"""
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, str):
        val = val.strip()
        if not val:
            return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def is_shioaji_fatal_session_error(exc):
    """判斷 Shioaji 例外是否代表 Token 過期或 Solace Session 已斷線，須立即登出重連。"""
    if exc is None:
        return False
    cls_name = type(exc).__name__
    if cls_name in ('TokenError', 'AuthError', 'SubscribeError', 'UnsubscribeError', 'ShioajiConnectionError'):
        return True
    msg = str(exc).lower()
    keywords = (
        '401',
        'token is expired',
        'not authenticated',
        'sessionnotestablished',
        'notready',
        'unable to wait for session',
        'session error',
        'transient transport failure',
    )
    return any(k in msg for k in keywords)


def compute_shioaji_session_epoch(now_tp=None):
    """依台北時間切出每日換盤週期，觸發定期重登以刷新合約（結算換月）與官方參考價。"""
    dt = now_tp or datetime.now(TZ_TAIPEI)
    hhmm = dt.hour * 100 + dt.minute
    day_str = dt.strftime('%Y-%m-%d')
    if hhmm < 835:
        return f"{day_str}_early"
    if hhmm < 1450:
        return f"{day_str}_day"
    return f"{day_str}_night"


def is_shioaji_stream_healthy(subscribed, sub_at, last_tick_at, now, grace_sec=90.0, stale_sec=120.0):
    """檢查 Shioaji 訂閱串流是否仍在健康跳動；超時無 tick 則交由備援接手。"""
    if not subscribed:
        return False
    if last_tick_at and last_tick_at > 0:
        return (now - last_tick_at) <= stale_sec
    if sub_at and sub_at > 0:
        return (now - sub_at) <= grace_sec
    return False


def apply_shioaji_tw_tick(buf, tick, prev_close_map):
    if tick is None or getattr(tick, 'simtrade', 0):
        return
    code = getattr(tick, 'code', None)
    close = _to_float(getattr(tick, 'close', None)) or 0.0
    if not code or close <= 0:
        return
    pc = (prev_close_map or {}).get(code)
    if not (pc and pc > 0):
        chg = _to_float(getattr(tick, 'price_chg', None))
        if chg is not None:
            derived = round(close - chg, 4)
            if derived > 0:
                pc = derived
                if prev_close_map is not None:
                    prev_close_map[code] = pc
    buf.update_tw(code, close, pc=pc)


def apply_shioaji_us_tick(buf, tick, prev_close_map):
    if tick is None:
        return
    code = getattr(tick, 'code', None)
    if not code:
        return
    session = getattr(tick, 'session', None)
    if _is_us_extended_session(session):
        ext_p = (
            _to_float(getattr(tick, 'ext_close', None))
            or _to_float(getattr(tick, 'price', None))
            or _to_float(getattr(tick, 'close', None))
            or 0.0
        )
        if ext_p > 0:
            buf.update_us(code, ext=ext_p)
        return

    if getattr(tick, 'updates_last', True) is False:
        return

    reg_p = _to_float(getattr(tick, 'close', None)) or _to_float(getattr(tick, 'price', None)) or 0.0
    if reg_p > 0:
        pc = (prev_close_map or {}).get(code)
        if not (pc and pc > 0):
            chg = _to_float(getattr(tick, 'price_chg', None))
            if chg is not None:
                derived = round(reg_p - chg, 4)
                if derived > 0:
                    pc = derived
                    if prev_close_map is not None:
                        prev_close_map[code] = pc
        buf.update_us(code, p=reg_p, pc=pc)


def format_spread_code(cid, near_code, far_code):
    prefix = str(cid or '').upper()
    far_s = str(far_code or '').upper()
    suffix = far_s[len(prefix):] if prefix and far_s.startswith(prefix) else far_s
    return f"{str(near_code or '').upper()}/{suffix}"


def select_shioaji_futures_spread(combos, near_code, far_code):
    """從 api.contracts.combo_futures(cid) 選出指定近/次月的 TimeSpread 組合契約（排除週期貨）。"""
    near_u = str(near_code or '').strip().upper()
    far_u = str(far_code or '').strip().upper()
    for cb in combos or []:
        ct = getattr(cb, 'combo_type', None)
        ct_name = getattr(ct, 'name', None) or str(ct or '').split('.')[-1]
        if ct_name != 'TimeSpread':
            continue
        legs = getattr(cb, 'legs', None) or []
        if len(legs) != 2:
            continue
        l0 = str(getattr(legs[0], 'code', '') or '').strip().upper()
        l1 = str(getattr(legs[1], 'code', '') or '').strip().upper()
        if l0 == near_u and l1 == far_u:
            return cb
    return None


def _extract_first_level(prices, vols):
    """擷取五檔第一檔 (price, vol)；價差可為 0 或負數，僅量 <= 0 視為無報價。"""
    p0 = prices[0] if isinstance(prices, (list, tuple)) and prices else (
        None if isinstance(prices, (list, tuple)) else prices
    )
    v0 = vols[0] if isinstance(vols, (list, tuple)) and vols else (
        0 if isinstance(vols, (list, tuple)) else vols
    )
    try:
        vol_i = int(float(v0)) if v0 not in (None, '') else 0
    except (TypeError, ValueError):
        vol_i = 0
    if vol_i <= 0 or p0 is None:
        return None, 0
    try:
        return round(float(p0), 2), vol_i
    except (TypeError, ValueError):
        return None, 0


class LocalSpreadStore:
    """執行緒安全的本機期貨跨月價差狀態池，供下游轉倉監控毫秒級讀取。"""

    def __init__(self):
        self._lock = threading.Lock()
        self._products = {}
        self._session = None
        self._source = 'shioaji'
        self._dirty = False

    def configure_product(self, cid, near_code, next_code, near_month, next_month, spread_code):
        with self._lock:
            cur = self._products.get(cid)
            label = CID_TO_LABEL.get(cid, cid)
            pair = f"{label}{near_month} -> {label}{next_month}"
            if cur and cur.get('near_code') == near_code and cur.get('next_code') == next_code and cur.get('spread_code') == spread_code:
                return
            keep_near = cur.get('near_last') if (cur and cur.get('near_code') in (None, near_code)) else None
            keep_next = cur.get('next_last') if (cur and cur.get('next_code') in (None, next_code)) else None
            self._products[cid] = {
                'cid': cid,
                'near_code': near_code,
                'next_code': next_code,
                'near_month': near_month,
                'next_month': next_month,
                'spread_code': spread_code,
                'pair': pair,
                'near_last': keep_near,
                'next_last': keep_next,
                'last_diff': round(keep_next - keep_near, 2) if (keep_near is not None and keep_next is not None) else None,
                'spread_last': None,
                'spread_vol': 0,
                'spread_bid1': None,
                'spread_bid1_vol': 0,
                'spread_ask1': None,
                'spread_ask1_vol': 0,
                'spread_ts': None,
            }
            self._dirty = True

    def set_session(self, session, source=None):
        with self._lock:
            if session != self._session or (source and source != self._source):
                self._session = session
                if source:
                    self._source = source
                self._dirty = True

    def update_leg(self, cid, is_near, price, session, source='shioaji', ts=None):
        if cid not in SPREAD_CIDS or price is None or price <= 0:
            return
        with self._lock:
            rec = self._products.setdefault(cid, {'cid': cid})
            field = 'near_last' if is_near else 'next_last'
            val = round(float(price), 2)
            changed = rec.get(field) != val or self._session != session or self._source != source
            rec[field] = val
            if rec.get('near_last') is not None and rec.get('next_last') is not None:
                rec['last_diff'] = round(rec['next_last'] - rec['near_last'], 2)
            if session:
                self._session = session
            if source:
                self._source = source
            if changed:
                rec['spread_ts'] = int(ts or time.time() * 1000)
                self._dirty = True

    def update_spread_tick(self, cid, close, total_volume, volume, session, source='shioaji', ts=None):
        if cid not in SPREAD_CIDS or close is None:
            return
        try:
            tot_v = int(float(total_volume or 0))
        except (TypeError, ValueError):
            tot_v = 0
        try:
            tick_v = int(float(volume or 0))
        except (TypeError, ValueError):
            tick_v = 0
        if tot_v <= 0 and tick_v <= 0:
            return
        val = round(float(close), 2)
        eff_vol = tot_v if tot_v > 0 else tick_v
        with self._lock:
            rec = self._products.setdefault(cid, {'cid': cid})
            changed = (
                rec.get('spread_last') != val
                or rec.get('spread_vol') != eff_vol
                or self._session != session
            )
            rec['spread_last'] = val
            rec['spread_vol'] = eff_vol
            if session:
                self._session = session
            if source:
                self._source = source
            if changed:
                rec['spread_ts'] = int(ts or time.time() * 1000)
                self._dirty = True

    def update_spread_bidask(self, cid, bid1, bid1_vol, ask1, ask1_vol, session, source='shioaji', ts=None):
        if cid not in SPREAD_CIDS:
            return
        with self._lock:
            rec = self._products.setdefault(cid, {'cid': cid})
            changed = (
                rec.get('spread_bid1') != bid1
                or rec.get('spread_bid1_vol') != bid1_vol
                or rec.get('spread_ask1') != ask1
                or rec.get('spread_ask1_vol') != ask1_vol
                or self._session != session
            )
            rec['spread_bid1'] = bid1
            rec['spread_bid1_vol'] = bid1_vol
            rec['spread_ask1'] = ask1
            rec['spread_ask1_vol'] = ask1_vol
            if session:
                self._session = session
            if source:
                self._source = source
            if changed:
                rec['spread_ts'] = int(ts or time.time() * 1000)
                self._dirty = True

    def update_spread_snapshot(self, cid, snap, session, source='shioaji', ts=None):
        if snap is None or cid not in SPREAD_CIDS:
            return
        tot_v = int(float(getattr(snap, 'total_volume', 0) or 0))
        close = getattr(snap, 'close', None)
        if tot_v > 0 and close is not None:
            self.update_spread_tick(cid, float(close), tot_v, getattr(snap, 'volume', 0), session, source=source, ts=ts)
        bid1, bid1_vol = _extract_first_level(getattr(snap, 'buy_price', None), getattr(snap, 'buy_volume', None))
        ask1, ask1_vol = _extract_first_level(getattr(snap, 'sell_price', None), getattr(snap, 'sell_volume', None))
        self.update_spread_bidask(cid, bid1, bid1_vol, ask1, ask1_vol, session, source=source, ts=ts)

    def pop_payload(self, force=False, now=None):
        with self._lock:
            if not self._dirty and not force:
                return None
            self._dirty = False
            ts_now = float(now if now is not None else time.time())
            return {
                'updated_at': round(ts_now, 3),
                'updated_iso': datetime.fromtimestamp(ts_now, TZ_TAIPEI).strftime('%Y-%m-%d %H:%M:%S'),
                'source': self._source,
                'session': self._session,
                'products': {k: dict(v) for k, v in self._products.items()},
            }


def apply_shioaji_spread_tick(store, tick, spread_code_map, session_name=None):
    if store is None or tick is None or getattr(tick, 'simtrade', 0):
        return False
    code = str(getattr(tick, 'code', '') or '').strip().upper()
    cid = (spread_code_map or {}).get(code)
    if not cid:
        return False
    close = getattr(tick, 'close', None)
    tot_v = getattr(tick, 'total_volume', None)
    if tot_v is None:
        tot_v = getattr(tick, 'vol_sum', 0)
    vol = getattr(tick, 'volume', 0)
    store.update_spread_tick(cid, close, tot_v, vol, session_name, source='shioaji')
    return True


def apply_shioaji_spread_bidask(store, bidask, spread_code_map, session_name=None):
    if store is None or bidask is None or getattr(bidask, 'simtrade', 0):
        return False
    code = str(getattr(bidask, 'code', '') or '').strip().upper()
    cid = (spread_code_map or {}).get(code)
    if not cid:
        return False
    bid1, bid1_vol = _extract_first_level(getattr(bidask, 'bid_price', None), getattr(bidask, 'bid_volume', None))
    ask1, ask1_vol = _extract_first_level(getattr(bidask, 'ask_price', None), getattr(bidask, 'ask_volume', None))
    store.update_spread_bidask(cid, bid1, bid1_vol, ask1, ask1_vol, session_name, source='shioaji')
    return True


def apply_shioaji_fop_tick(buf, tick, fut_code_map, session_name=None, spread_store=None, prev_close_map=None):
    if tick is None or getattr(tick, 'simtrade', 0):
        return
    code = getattr(tick, 'code', None)
    meta = (fut_code_map or {}).get(code)
    close = _to_float(getattr(tick, 'close', None)) or 0.0
    if not meta or close <= 0:
        return
    pc = (prev_close_map or {}).get(code)
    if not (pc and pc > 0):
        chg = _to_float(getattr(tick, 'price_chg', None))
        if chg is not None:
            derived = round(close - chg, 4)
            if derived > 0:
                pc = derived
                if prev_close_map is not None:
                    prev_close_map[code] = pc
    if meta.get('to_rtdb', True):
        sym = meta['symbol']
        cm = meta['contract_month']
        buf.update_futures(f"{sym}_{cm}", close, cm, session_name, pc=pc)
        if meta.get('is_near'):
            buf.update_futures(sym, close, cm, session_name, pc=pc)
    if spread_store is not None and meta.get('cid') in SPREAD_CIDS:
        spread_store.update_leg(meta['cid'], bool(meta.get('is_near')), close, session_name, source='shioaji')


def apply_shioaji_snapshot(buf, snap, kind, prev_close_map, fut_code_map=None, session_name=None):
    if snap is None:
        return
    code = getattr(snap, 'code', None)
    if not code:
        return
    ref_p = (
        _to_float(getattr(snap, 'reference', None))
        or _to_float(getattr(snap, 'reference_price', None))
        or 0.0
    )
    if ref_p <= 0 and prev_close_map is not None:
        cached_ref = _to_float(prev_close_map.get(code))
        if cached_ref and cached_ref > 0:
            ref_p = cached_ref
    last_p = _to_float(getattr(snap, 'close', None)) or 0.0
    if ref_p <= 0 and last_p > 0:
        chg = _to_float(getattr(snap, 'change_price', None))
        if chg is not None:
            derived = round(last_p - chg, 4)
            if derived > 0:
                ref_p = derived

    if kind == 'tw':
        if ref_p > 0 and prev_close_map is not None:
            prev_close_map[code] = ref_p
        if last_p > 0:
            buf.update_tw(code, last_p, pc=ref_p or None)
    elif kind == 'us':
        if ref_p > 0 and prev_close_map is not None:
            prev_close_map[code] = ref_p
        reg_p = last_p
        ext_p = _to_float(getattr(snap, 'ext_close', None)) or 0.0
        if ext_p <= 0 and _is_us_extended_session(getattr(snap, 'session', None)):
            lp = _to_float(getattr(snap, 'last_price', None)) or 0.0
            if lp > 0:
                ext_p = lp
        # 美東 20:00 換日後、正規盤開盤前 UsSnapshot 的 open=0 且 close==reference（兩者同為前收），
        # 不寫入 pc=ref_p，以免白天至 22:30 期間將美股當日漲跌洗成 0.00%。
        open_p = _to_float(getattr(snap, 'open', None)) or 0.0
        pre_regular_reset = (open_p <= 0 and reg_p > 0 and ref_p > 0 and abs(reg_p - ref_p) < 1e-6)
        pc_out = None if pre_regular_reset else (ref_p if ref_p > 0 else None)
        if reg_p > 0 or ext_p > 0:
            buf.update_us(
                code,
                p=reg_p if reg_p > 0 else None,
                pc=pc_out,
                ext=ext_p if ext_p > 0 else None,
            )
    elif kind == 'fut':
        meta = (fut_code_map or {}).get(code)
        if meta and last_p > 0:
            if ref_p > 0 and prev_close_map is not None:
                prev_close_map[code] = ref_p
            if meta.get('to_rtdb', True):
                sym = meta['symbol']
                cm = meta['contract_month']
                buf.update_futures(f"{sym}_{cm}", last_p, cm, session_name, pc=ref_p or None)
                if meta.get('is_near'):
                    buf.update_futures(sym, last_p, cm, session_name, pc=ref_p or None)
            return meta
    return None


def sync_tw_offhours_snapshot(api, buf, prev_close_map, symbols):
    """台股盤外對齊用：單次查詢官方參考價與收盤快照寫入緩衝區，不訂閱串流。"""
    contracts = []
    for sym in sorted({str(s).strip() for s in (symbols or []) if s}):
        c = api.contracts.get(sym, region='TW')
        if c is not None:
            contracts.append(c)
    if not contracts:
        return 0

    for c in contracts:
        try:
            info = api.contracts.info(c)
            ref_val = _to_float(getattr(info, 'reference', None)) or 0.0
            c_code = getattr(c, 'code', None)
            if c_code and ref_val > 0 and prev_close_map is not None:
                prev_close_map[c_code] = ref_val
        except Exception as e:
            if is_shioaji_fatal_session_error(e):
                raise

    try:
        snaps = api.snapshots(contracts)
    except Exception as e:
        if is_shioaji_fatal_session_error(e):
            raise
        log(f"台股盤外收盤快照略過：{e}", 'WARN')
        return 0

    synced = 0
    for s in snaps or []:
        apply_shioaji_snapshot(buf, s, 'tw', prev_close_map)
        if (_to_float(getattr(s, 'close', None)) or 0.0) > 0:
            synced += 1
    return synced


class QuoteBuffer:
    """執行緒安全的報價節流緩衝區，產生 Firebase RTDB 多路徑 PATCH dict。"""

    def __init__(self):
        self._lock = threading.Lock()
        self._dirty = {}
        self._last_values = {}
        self._sources = {'tw': 'idle', 'us': 'idle', 'futures': 'idle'}
        self._sources_dirty = True
        self._shioaji_status = {'status': 'idle', 'updatedAt': 0}
        self._shioaji_status_dirty = False

    def set_source_status(self, market, status):
        with self._lock:
            if self._sources.get(market) != status:
                self._sources[market] = status
                self._sources_dirty = True

    def set_shioaji_status(self, status_dict):
        if not isinstance(status_dict, dict):
            return
        next_s = {
            'status': str(status_dict.get('status') or 'idle'),
            'updatedAt': int(status_dict.get('updatedAt') or time.time() * 1000),
        }
        if status_dict.get('error'):
            next_s['error'] = str(status_dict['error'])[:160]
        with self._lock:
            prev = self._shioaji_status
            if prev.get('status') == next_s['status'] and prev.get('error') == next_s.get('error'):
                return
            self._shioaji_status = next_s
            self._shioaji_status_dirty = True

    def update_tw(self, symbol, p, pc=None, ts=None):
        clean = normalize_tw_symbol(symbol)
        if not clean or not (p > 0):
            return
        with self._lock:
            prev = dict(self._last_values.get(f"tw/{clean}") or {})
            entry = dict(prev)
            entry['p'] = round(float(p), 4)
            if pc and pc > 0:
                entry['pc'] = round(float(pc), 4)
            if prev and all(prev.get(k) == entry.get(k) for k in ('p', 'pc')):
                return
            entry['ts'] = int(ts or time.time() * 1000)
            self._last_values[f"tw/{clean}"] = entry
            self._dirty[f"tw/{clean}"] = entry

    def update_us(self, symbol, p=None, pc=None, ext=None, ts=None):
        key = encode_rtdb_key(symbol)
        if not key:
            return
        with self._lock:
            prev = dict(self._last_values.get(f"us/{key}") or {})
            entry = dict(prev)
            if p and p > 0:
                entry['p'] = round(float(p), 4)
            if pc and pc > 0:
                entry['pc'] = round(float(pc), 4)
            if ext and ext > 0:
                entry['ext'] = round(float(ext), 4)
            if not entry:
                return
            changed = any(entry.get(k) != prev.get(k) for k in ('p', 'pc', 'ext'))
            if not changed:
                return
            entry['ts'] = int(ts or time.time() * 1000)
            self._last_values[f"us/{key}"] = entry
            self._dirty[f"us/{key}"] = entry

    def update_futures(self, key, p, contract_month=None, session=None, ts=None, pc=None):
        if not key or not (p > 0):
            return
        with self._lock:
            prev = dict(self._last_values.get(f"futures/{key}") or {})
            entry = dict(prev)
            entry['p'] = round(float(p), 4)
            if pc and pc > 0:
                entry['pc'] = round(float(pc), 4)
            if contract_month:
                entry['contractMonth'] = contract_month
            if session:
                entry['session'] = session
            if prev and all(prev.get(k) == entry.get(k) for k in ('p', 'pc', 'contractMonth', 'session')):
                return
            entry['ts'] = int(ts or time.time() * 1000)
            self._last_values[f"futures/{key}"] = entry
            self._dirty[f"futures/{key}"] = entry

    def _stage(self, path, entry, cmp_keys):
        with self._lock:
            prev = self._last_values.get(path)
            if prev and all(prev.get(k) == entry.get(k) for k in cmp_keys):
                return
            self._last_values[path] = entry
            self._dirty[path] = entry

    def pop_patch(self, force_heartbeat=False, now_ms=None):
        with self._lock:
            if not self._dirty and not self._sources_dirty and not self._shioaji_status_dirty and not force_heartbeat:
                return None
            patch = dict(self._dirty)
            self._dirty.clear()
            if self._sources_dirty:
                patch['sources'] = dict(self._sources)
                self._sources_dirty = False
            if self._shioaji_status_dirty:
                patch['shioaji'] = dict(self._shioaji_status)
                self._shioaji_status_dirty = False
            patch['heartbeatAt'] = int(now_ms or time.time() * 1000)
            return patch


class ShioajiHealthTracker:
    """追蹤 Shioaji 連線與盤中跳動健康度，管理告警防抖與恢復通知。"""

    def __init__(
        self,
        fail_threshold=SHIOAJI_ALERT_CONSECUTIVE_FAILS,
        stale_alert_sec=SHIOAJI_ALERT_STALE_SEC,
        cooldown_sec=SHIOAJI_ALERT_COOLDOWN_SEC,
    ):
        self.fail_threshold = fail_threshold
        self.stale_alert_sec = stale_alert_sec
        self.cooldown_sec = cooldown_sec
        self.state = 'idle'
        self.consecutive_errors = 0
        self.degraded_since = None
        self.last_error = ''
        self.alert_active = False
        self.last_alert_at = 0.0

    def record_error(self, err_msg, now):
        self.consecutive_errors += 1
        self.last_error = str(err_msg or '').strip()[:160]
        self.state = 'error' if self.consecutive_errors >= self.fail_threshold else 'reconnecting'
        if self.consecutive_errors >= self.fail_threshold and (
            not self.alert_active or (now - self.last_alert_at) >= self.cooldown_sec
        ):
            self.alert_active = True
            self.last_alert_at = now
            return ('alert', f"Shioaji 連續連線／串流失敗 {self.consecutive_errors} 次：{self.last_error}")
        return None

    def record_active_stale(self, markets_desc, now):
        if self.degraded_since is None:
            self.degraded_since = now
        elapsed = now - self.degraded_since
        if elapsed < self.stale_alert_sec:
            return None
        self.state = 'degraded'
        self.last_error = f"{markets_desc} 超過 {int(elapsed)} 秒無即時跳動"
        if not self.alert_active or (now - self.last_alert_at) >= self.cooldown_sec:
            self.alert_active = True
            self.last_alert_at = now
            return ('alert', self.last_error)
        return None

    def record_healthy(self, now):
        was_alert = self.alert_active
        self.consecutive_errors = 0
        self.degraded_since = None
        self.last_error = ''
        self.state = 'ok'
        if was_alert:
            self.alert_active = False
            return ('recovered', '永豐 Shioaji 行情連線已恢復正常')
        return None

    def record_idle(self):
        self.consecutive_errors = 0
        self.degraded_since = None
        self.last_error = ''
        self.state = 'idle'

    def snapshot_dict(self, now_ms=None):
        out = {
            'status': self.state,
            'updatedAt': int(now_ms if now_ms is not None else time.time() * 1000),
        }
        if self.last_error and self.state in ('reconnecting', 'degraded', 'error'):
            out['error'] = self.last_error
        return out


# --- 設定、認證與 HTTP 工具 -----------------------------------------------

def load_settings():
    if not BILLBOT_CONFIG_PATH.exists():
        raise RuntimeError(f"找不到 {BILLBOT_CONFIG_PATH}（需沿用 billbot 的 owner_uid / bot_email / api_key）")
    if not SECRETS_PATH.exists():
        raise RuntimeError(f"找不到 {SECRETS_PATH}，請先執行 setup_secrets.py 建立金鑰設定")

    bill_cfg = json.loads(BILLBOT_CONFIG_PATH.read_text(encoding='utf-8'))
    sec_cfg = json.loads(SECRETS_PATH.read_text(encoding='utf-8'))

    cfg = {
        'owner_uid': bill_cfg.get('owner_uid', '').strip(),
        'bot_email': bill_cfg.get('bot_email', '').strip(),
        'firebase_api_key': bill_cfg.get('api_key', '').strip(),
        'database_url': sec_cfg.get('database_url', '').strip().rstrip('/'),
        'shioaji_api_key': sec_cfg.get('shioaji_api_key', '').strip(),
        'shioaji_secret_key': sec_cfg.get('shioaji_secret_key', '').strip(),
        'finnhub_api_key': sec_cfg.get('finnhub_api_key', '').strip(),
        'shioaji_futures': bool(sec_cfg.get('shioaji_futures', False)),
        'bot_password': sec_cfg.get('bot_password', '').strip(),
        'telegram_bot_token': sec_cfg.get('telegram_bot_token', '').strip(),
        'telegram_chat_id': sec_cfg.get('telegram_chat_id', '').strip(),
    }
    for k in ('owner_uid', 'bot_email', 'firebase_api_key', 'database_url'):
        if not cfg[k]:
            raise RuntimeError(f"設定缺少必要欄位：{k}")
    return cfg


def get_bot_password(cfg):
    try:
        import keyring
        pw = keyring.get_password(KEYRING_BOT_SERVICE, cfg['bot_email'])
        if pw:
            return pw
    except Exception as e:
        log(f"讀取系統密碼庫失敗（若透過 SSH 屬正常現象）：{e}", 'WARN')
    if cfg.get('bot_password'):
        return cfg['bot_password']
    raise RuntimeError(
        f"無法取得 {cfg['bot_email']} 密碼（Windows 認證管理員未回傳且 quote_secrets.json 未設 bot_password）"
    )


def _resolve_telegram_creds(cfg):
    cfg_tok = (cfg or {}).get('telegram_bot_token') or ''
    cfg_cid = (cfg or {}).get('telegram_chat_id') or ''
    if cfg_tok and cfg_cid:
        return cfg_tok, cfg_cid, '自訂設定'
    try:
        import keyring
        token = cfg_tok or (keyring.get_password(KEYRING_TG_SERVICE, KEYRING_TG_TOKEN_ACCOUNT) or '')
        if not token:
            return None, None, '未設定'
        if cfg_cid:
            return token, cfg_cid, '自訂設定'
        iris_cid = keyring.get_password(KEYRING_TG_SERVICE, 'iris_chat_id') or ''
        if iris_cid:
            return token, iris_cid, f'{KEYRING_TG_TOKEN_ACCOUNT} → 系統通知頻道'
        personal_cid = keyring.get_password(KEYRING_TG_SERVICE, 'chat_id') or ''
        if personal_cid:
            return token, personal_cid, f'{KEYRING_TG_TOKEN_ACCOUNT} → 個人聊天室'
    except Exception:
        pass
    return None, None, '未設定'


def get_telegram_creds(cfg):
    """僅讀取小艾（iris_bot_token），優先使用系統通知專屬頻道（iris_chat_id）。"""
    token, chat_id, _ = _resolve_telegram_creds(cfg)
    return token, chat_id


def get_telegram_target_label(cfg):
    """回傳不含機密的 Telegram 推播目標說明。"""
    _, _, label = _resolve_telegram_creds(cfg)
    return label


def send_telegram_alert(cfg, text):
    token, chat_id = get_telegram_creds(cfg)
    if not token or not chat_id:
        return False
    try:
        _http_json(
            f"https://api.telegram.org/bot{token}/sendMessage",
            method='POST',
            body={
                'chat_id': chat_id,
                'text': text,
                'parse_mode': 'HTML',
                'disable_web_page_preview': True,
            },
            timeout=10,
        )
        return True
    except Exception as e:
        log(f"Telegram 告警推播失敗：{e}", 'WARN')
        return False


def _http_json(url, method='GET', body=None, headers=None, timeout=15):
    data = json.dumps(body).encode('utf-8') if body is not None else None
    hdrs = {'Content-Type': 'application/json', 'User-Agent': 'MywalletQuoteBridge/1.0'}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode('utf-8')
        return json.loads(raw) if raw else None


class FirebaseRtdbClient:
    """使用機器人帳號簽發與自動續約 Firebase ID Token，存取 RTDB REST API。"""

    def __init__(self, cfg):
        self.cfg = cfg
        self._id_token = None
        self._refresh_token = None
        self._expires_at = 0.0
        self._lock = threading.Lock()

    def ensure_token(self):
        with self._lock:
            now = time.time()
            if self._id_token and now < self._expires_at - 300:
                return self._id_token
            if self._refresh_token:
                try:
                    res = _http_json(
                        f"https://securetoken.googleapis.com/v1/token?key={self.cfg['firebase_api_key']}",
                        method='POST',
                        body={'grant_type': 'refresh_token', 'refresh_token': self._refresh_token},
                    )
                    self._id_token = res['id_token']
                    self._refresh_token = res['refresh_token']
                    self._expires_at = now + int(res.get('expires_in', 3600))
                    return self._id_token
                except Exception as e:
                    log(f"Firebase token refresh 失敗，改重登：{e}", 'WARN')

            pw = get_bot_password(self.cfg)
            res = _http_json(
                f"https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key={self.cfg['firebase_api_key']}",
                method='POST',
                body={'email': self.cfg['bot_email'], 'password': pw, 'returnSecureToken': True},
            )
            self._id_token = res['idToken']
            self._refresh_token = res['refreshToken']
            self._expires_at = now + int(res.get('expiresIn', 3600))
            return self._id_token

    def get_subscriptions(self):
        token = self.ensure_token()
        url = f"{self.cfg['database_url']}/liveSubscriptions/{self.cfg['owner_uid']}.json?auth={urllib.parse.quote(token)}"
        data = _http_json(url, method='GET', timeout=10)
        if not isinstance(data, dict):
            return {'tw': [], 'us': [], 'futures': []}
        return {
            'tw': [normalize_tw_symbol(s) for s in (data.get('tw') or []) if s],
            'us': [str(s).strip().upper() for s in (data.get('us') or []) if s],
            'futures': [str(s).strip().upper() for s in (data.get('futures') or []) if s],
        }

    def patch_live_quotes(self, patch):
        if not patch:
            return
        for attempt in range(2):
            try:
                token = self.ensure_token()
                url = f"{self.cfg['database_url']}/liveQuotes/{self.cfg['owner_uid']}.json?auth={urllib.parse.quote(token)}"
                _http_json(url, method='PATCH', body=patch, timeout=10)
                return
            except (urllib.error.URLError, OSError):
                if attempt >= 1:
                    raise
                time.sleep(0.5)


# --- 各市場獨立引擎 -------------------------------------------------------

class QuoteBridge:
    def __init__(self, cfg, force_live=False):
        self.cfg = cfg
        self.force_live = force_live
        self.rtdb = FirebaseRtdbClient(cfg)
        self.buf = QuoteBuffer()
        self.spread_store = LocalSpreadStore()
        self.shioaji_health = ShioajiHealthTracker()
        self.stop_event = threading.Event()
        self._subs_lock = threading.Lock()
        self._subs = {'tw': [], 'us': [], 'futures': []}
        self._tw_prev_close = {}
        self._us_prev_close = {}
        self._fut_prev_close = {}
        self._shioaji_us_live = False
        self._shioaji_fut_live = False
        self._last_shioaji_tw_tick_at = 0.0
        self._last_shioaji_us_tick_at = 0.0
        self._last_shioaji_fut_tick_at = 0.0
        self._shioaji_tw_sub_at = 0.0
        self._shioaji_us_sub_at = 0.0
        self._shioaji_fut_sub_at = 0.0
        self._saw_shioaji_tw_live_tick = False
        self._saw_shioaji_us_live_tick = False
        self._saw_shioaji_fut_live_tick = False
        self._last_finnhub_us_tick_at = 0.0

    def get_subs(self):
        with self._subs_lock:
            return {k: list(v) for k, v in self._subs.items()}

    def _subscription_loop(self):
        while not self.stop_event.is_set():
            try:
                new_subs = self.rtdb.get_subscriptions()
                with self._subs_lock:
                    if new_subs != self._subs:
                        self._subs = new_subs
                        log(
                            f"更新訂閱清單：台股 {len(new_subs['tw'])} 檔、"
                            f"美股 {len(new_subs['us'])} 檔、期貨 {len(new_subs['futures'])} 檔"
                        )
            except Exception as e:
                log(f"讀取 RTDB 訂閱清單失敗：{e}", 'WARN')
            self.stop_event.wait(30)

    def _write_local_spread(self, payload):
        if not payload or not payload.get('products'):
            return
        try:
            LOCAL_SPREAD_PATH.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = LOCAL_SPREAD_PATH.with_suffix('.json.tmp')
            tmp_path.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
            for attempt in range(3):
                try:
                    os.replace(tmp_path, LOCAL_SPREAD_PATH)
                    return
                except PermissionError:
                    if attempt >= 2:
                        raise
                    time.sleep(0.05)
        except Exception as e:
            log(f"寫入本機期貨價差快照失敗：{e}", 'WARN')

    def _flush_loop(self):
        last_hb = 0.0
        last_spread_hb = 0.0
        while not self.stop_event.is_set():
            now = time.time()
            force_hb = (now - last_hb) >= 30.0
            patch = self.buf.pop_patch(force_heartbeat=force_hb)
            if patch:
                try:
                    self.rtdb.patch_live_quotes(patch)
                    last_hb = now
                except Exception as e:
                    log(f"寫入 RTDB liveQuotes 失敗：{e}", 'WARN')
            force_sp_hb = (now - last_spread_hb) >= 15.0
            sp_payload = self.spread_store.pop_payload(force=force_sp_hb, now=now)
            if sp_payload and sp_payload.get('products'):
                self._write_local_spread(sp_payload)
                last_spread_hb = now
            self.stop_event.wait(1.0)

    def _shioaji_unified_loop(self):
        if not self.cfg['shioaji_api_key'] or not self.cfg['shioaji_secret_key']:
            self.buf.set_source_status('tw', 'off')
            return

        import shioaji as sj
        api = None
        sub_tw = {}
        sub_us = {}
        sub_fut = {}
        sub_spread = {}
        fut_code_map = {}
        spread_code_map = {}
        cur_fut_session = [None]
        login_at = 0.0
        login_epoch = None
        tw_offhours_synced_sig = None

        def _reset_market_tracking(kind):
            if kind == 'tw':
                self._tw_prev_close.clear()
                self._shioaji_tw_sub_at = 0.0
                self._last_shioaji_tw_tick_at = 0.0
                self._saw_shioaji_tw_live_tick = False
            elif kind == 'us':
                self._us_prev_close.clear()
                self._shioaji_us_sub_at = 0.0
                self._last_shioaji_us_tick_at = 0.0
                self._saw_shioaji_us_live_tick = False
            elif kind == 'fut':
                self._fut_prev_close.clear()
                self._shioaji_fut_sub_at = 0.0
                self._last_shioaji_fut_tick_at = 0.0
                self._saw_shioaji_fut_live_tick = False

        def _mark_sub_started(kind):
            now_t = time.time()
            if kind == 'tw' and self._shioaji_tw_sub_at <= 0:
                self._shioaji_tw_sub_at = now_t
            elif kind == 'us' and self._shioaji_us_sub_at <= 0:
                self._shioaji_us_sub_at = now_t
            elif kind == 'fut' and self._shioaji_fut_sub_at <= 0:
                self._shioaji_fut_sub_at = now_t

        def _mark_tick_received(kind):
            now_t = time.time()
            if kind == 'tw':
                self._last_shioaji_tw_tick_at = now_t
            elif kind == 'us':
                self._last_shioaji_us_tick_at = now_t
            elif kind == 'fut':
                self._last_shioaji_fut_tick_at = now_t

        def safe_logout():
            nonlocal api, login_at, login_epoch
            sub_tw.clear()
            sub_us.clear()
            sub_fut.clear()
            sub_spread.clear()
            fut_code_map.clear()
            spread_code_map.clear()
            self._shioaji_us_live = False
            self._shioaji_fut_live = False
            _reset_market_tracking('tw')
            _reset_market_tracking('us')
            _reset_market_tracking('fut')
            login_at = 0.0
            login_epoch = None
            tw_offhours_synced_sig = None
            self.spread_store.set_session(None, 'shioaji')
            sp_off = self.spread_store.pop_payload(force=False)
            if sp_off and sp_off.get('products'):
                self._write_local_spread(sp_off)
            if api is not None:
                try:
                    api.logout()
                except Exception:
                    pass
                api = None

        def sync_group(wanted_map, sub_map, kind, session_name=None):
            for key in list(sub_map.keys()):
                if key not in wanted_map:
                    c = sub_map.pop(key)
                    try:
                        api.unsubscribe(c, quote_type=sj.QuoteType.Tick, version=sj.QuoteVersion.v1)
                    except Exception:
                        pass

            if not wanted_map:
                _reset_market_tracking(kind)
                return

            new_contracts = []
            for key, contract in wanted_map.items():
                if key not in sub_map and contract is not None:
                    sub_map[key] = contract
                    new_contracts.append(contract)

            if new_contracts:
                _mark_sub_started(kind)
                prev_map = self._us_prev_close if kind == 'us' else (
                    self._fut_prev_close if kind == 'fut' else self._tw_prev_close
                )
                if kind == 'tw':
                    for c in new_contracts:
                        try:
                            info = api.contracts.info(c)
                            ref_val = _to_float(getattr(info, 'reference', None)) or 0.0
                            c_code = getattr(c, 'code', None)
                            if c_code and ref_val > 0:
                                prev_map[c_code] = ref_val
                        except Exception as e:
                            if is_shioaji_fatal_session_error(e):
                                raise
                try:
                    snaps = api.snapshots(new_contracts)
                    for s in snaps:
                        meta = apply_shioaji_snapshot(
                            self.buf, s, kind, prev_map,
                            fut_code_map=fut_code_map, session_name=session_name,
                        )
                        if (_to_float(getattr(s, 'close', None)) or 0.0) > 0:
                            _mark_tick_received(kind)
                        if kind == 'fut' and meta and meta.get('cid') in SPREAD_CIDS:
                            last_p = _to_float(getattr(s, 'close', None)) or 0.0
                            if last_p > 0:
                                self.spread_store.update_leg(meta['cid'], bool(meta.get('is_near')), last_p, session_name, source='shioaji')
                except Exception as e:
                    if is_shioaji_fatal_session_error(e):
                        raise
                    log(f"Shioaji {kind} 初始快照略過：{e}", 'WARN')

                for c in new_contracts:
                    try:
                        api.subscribe(c, quote_type=sj.QuoteType.Tick, version=sj.QuoteVersion.v1)
                    except Exception as e:
                        if is_shioaji_fatal_session_error(e):
                            raise
                        log(f"Shioaji {kind} 訂閱 {getattr(c, 'code', '')} 略過：{e}", 'WARN')

        def sync_spreads(wanted_spreads, session_name):
            for key in list(sub_spread.keys()):
                if key not in wanted_spreads:
                    c_old = sub_spread.pop(key)
                    for qt in (sj.QuoteType.Tick, sj.QuoteType.BidAsk):
                        try:
                            api.unsubscribe(c_old, quote_type=qt, version=sj.QuoteVersion.v1)
                        except Exception:
                            pass

            for key, info in wanted_spreads.items():
                if key in sub_spread:
                    continue
                combo_c = info['combo']
                cid = info['cid']
                sub_spread[key] = combo_c
                try:
                    snaps = api.snapshots([combo_c])
                    for s in snaps:
                        scode = str(getattr(s, 'code', '') or '').strip().upper()
                        if scode:
                            spread_code_map[scode] = cid
                        self.spread_store.update_spread_snapshot(cid, s, session_name, source='shioaji')
                except Exception as e:
                    if is_shioaji_fatal_session_error(e):
                        raise
                    log(f"Shioaji 價差 {key} 初始快照略過：{e}", 'WARN')
                for qt in (sj.QuoteType.Tick, sj.QuoteType.BidAsk):
                    try:
                        api.subscribe(combo_c, quote_type=qt, version=sj.QuoteVersion.v1)
                    except Exception as e:
                        if is_shioaji_fatal_session_error(e):
                            raise
                        log(f"Shioaji 價差 {key} 訂閱 {qt} 略過：{e}", 'WARN')
                log(f"已訂閱期貨跨月價差即時行情：{key} (Tick + BidAsk)")

        while not self.stop_event.is_set():
            subs = self.get_subs()
            tw_active = (self.force_live or is_tw_stock_hours()) and bool(subs['tw'])
            us_mode = 'regular' if self.force_live else get_us_session_mode()
            us_active = (us_mode != 'closed') and bool(subs['us'])
            fut_session = 'day' if self.force_live else get_futures_session_mode()
            fut_subs_rtdb = set(subs['futures'])
            fut_syms_all = sorted(fut_subs_rtdb | set(PINNED_FUTURES_SYMBOLS))
            fut_active = bool(fut_session) and bool(fut_syms_all)
            cur_fut_session[0] = fut_session

            if not (tw_active or us_active or fut_active):
                safe_logout()
                self.buf.set_source_status('tw', 'idle')
                if not self.cfg['finnhub_api_key']:
                    self.buf.set_source_status('us', 'idle')
                self.shioaji_health.record_idle()
                self.buf.set_shioaji_status(self.shioaji_health.snapshot_dict(time.time() * 1000))
                self.stop_event.wait(15)
                continue

            cur_epoch = compute_shioaji_session_epoch()
            if api is not None and (
                (time.time() - login_at) >= SHIOAJI_MAX_SESSION_SEC
                or (login_epoch is not None and cur_epoch != login_epoch)
            ):
                log('Shioaji 換盤／例行換證重登（刷新合約與官方參考價）')
                safe_logout()

            try:
                if api is None:
                    api = sj.Shioaji(simulation=False)
                    api.login(
                        api_key=self.cfg['shioaji_api_key'],
                        secret_key=self.cfg['shioaji_secret_key'],
                    )
                    login_at = time.time()
                    login_epoch = cur_epoch
                    log('Shioaji 1.8 正式環境行情登入成功（台股＋美股複委託＋期貨／價差統一連線）')

                    @api.on_tick_stk_v1()
                    def on_tw_tick(*args):
                        try:
                            tick = extract_tick_arg(*args)
                            apply_shioaji_tw_tick(self.buf, tick, self._tw_prev_close)
                            if tick is not None and not getattr(tick, 'simtrade', 0):
                                self._last_shioaji_tw_tick_at = time.time()
                                self._saw_shioaji_tw_live_tick = True
                        except Exception as e:
                            log(f"on_tw_tick 處理異常：{e}", 'WARN')

                    @api.on_tick_stk_us_v1()
                    def on_us_tick(*args):
                        try:
                            tick = extract_tick_arg(*args)
                            apply_shioaji_us_tick(self.buf, tick, self._us_prev_close)
                            if tick is not None:
                                self._last_shioaji_us_tick_at = time.time()
                                if not _is_us_extended_session(getattr(tick, 'session', None)):
                                    self._saw_shioaji_us_live_tick = True
                        except Exception as e:
                            log(f"on_us_tick 處理異常：{e}", 'WARN')

                    @api.on_tick_fop_v1()
                    def on_fop_tick(*args):
                        try:
                            tick = extract_tick_arg(*args)
                            if not apply_shioaji_spread_tick(self.spread_store, tick, spread_code_map, cur_fut_session[0]):
                                apply_shioaji_fop_tick(
                                    self.buf, tick, fut_code_map, cur_fut_session[0],
                                    spread_store=self.spread_store,
                                    prev_close_map=self._fut_prev_close,
                                )
                            if tick is not None and not getattr(tick, 'simtrade', 0):
                                self._last_shioaji_fut_tick_at = time.time()
                                self._saw_shioaji_fut_live_tick = True
                        except Exception as e:
                            log(f"on_fop_tick 處理異常：{e}", 'WARN')

                    @api.on_bidask_fop_v1()
                    def on_fop_bidask(*args):
                        apply_shioaji_spread_bidask(
                            self.spread_store, extract_tick_arg(*args), spread_code_map, cur_fut_session[0],
                        )

                # 1. 台股
                wanted_tw = {}
                if tw_active:
                    for sym in sorted(set(subs['tw'])):
                        c = api.contracts.get(sym, region='TW')
                        if c:
                            wanted_tw[sym] = c
                sync_group(wanted_tw, sub_tw, 'tw')
                if tw_active:
                    tw_offhours_synced_sig = None
                elif subs['tw']:
                    tw_sig = (cur_epoch, tuple(sorted(set(subs['tw']))))
                    if tw_offhours_synced_sig != tw_sig:
                        self._tw_prev_close.clear()
                        synced_tw = sync_tw_offhours_snapshot(api, self.buf, self._tw_prev_close, subs['tw'])
                        if synced_tw > 0:
                            tw_offhours_synced_sig = tw_sig
                            log(f"台股盤外單次收盤快照同步完成：{synced_tw} 檔")
                now_ts = time.time()
                tw_healthy = is_shioaji_stream_healthy(bool(sub_tw), self._shioaji_tw_sub_at, self._last_shioaji_tw_tick_at, now_ts)
                tw_strict = (not self.force_live) and is_tw_stock_strict_hours()
                if tw_active and sub_tw:
                    tw_stale_bad = tw_strict and self._saw_shioaji_tw_live_tick and not tw_healthy
                    self.buf.set_source_status('tw', 'error' if tw_stale_bad else 'live')
                else:
                    self.buf.set_source_status('tw', 'idle')

                # 2. 美股複委託
                wanted_us = {}
                if us_active:
                    for sym in sorted(set(subs['us'])):
                        c = api.contracts.get(sym, region='US')
                        if c:
                            wanted_us[sym] = c
                sync_group(wanted_us, sub_us, 'us')
                self._shioaji_us_live = bool(sub_us)
                now_ts = time.time()
                us_healthy = is_shioaji_stream_healthy(self._shioaji_us_live, self._shioaji_us_sub_at, self._last_shioaji_us_tick_at, now_ts)
                if us_healthy:
                    self.buf.set_source_status('us', 'live')
                elif not us_active:
                    self.buf.set_source_status('us', 'idle')

                # 3. 台灣期貨（日夜盤單式＋固定訂閱小台/微台跨月價差 TimeSpread）
                wanted_fut = {}
                new_fut_meta = {}
                picked_by_cid = {}
                if fut_active:
                    self.spread_store.set_session(fut_session, 'shioaji')
                    for sym in fut_syms_all:
                        prod = TAIFEX_PRODUCTS.get(sym)
                        if not prod:
                            continue
                        cid = prod['cid']
                        picked = select_shioaji_futures_contracts(api.contracts.futures(cid), limit=2)
                        if cid in SPREAD_CIDS and len(picked) >= 2:
                            picked_by_cid[cid] = picked[:2]
                            near_c, far_c = picked[0], picked[1]
                            sp_code = format_spread_code(cid, near_c.code, far_c.code)
                            self.spread_store.configure_product(
                                cid, near_c.code, far_c.code, near_c.delivery_month, far_c.delivery_month, sp_code
                            )
                        to_rtdb = sym in fut_subs_rtdb
                        for idx, c in enumerate(picked):
                            ref_val = _to_float(getattr(c, 'reference', None)) or 0.0
                            if ref_val > 0:
                                self._fut_prev_close[c.code] = ref_val
                            wanted_fut[c.code] = c
                            new_fut_meta[c.code] = {
                                'symbol': sym,
                                'cid': cid,
                                'contract_month': c.delivery_month,
                                'is_near': idx == 0,
                                'to_rtdb': to_rtdb,
                            }
                else:
                    self.spread_store.set_session(None, 'shioaji')
                fut_code_map.clear()
                fut_code_map.update(new_fut_meta)
                sync_group(wanted_fut, sub_fut, 'fut', session_name=fut_session)

                wanted_spreads = {}
                new_spread_codes = {}
                if fut_active:
                    for cid in SPREAD_CIDS:
                        pair = picked_by_cid.get(cid)
                        if not pair or len(pair) < 2:
                            continue
                        near_c, far_c = pair[0], pair[1]
                        sp_code = format_spread_code(cid, near_c.code, far_c.code)
                        self.spread_store.configure_product(
                            cid, near_c.code, far_c.code, near_c.delivery_month, far_c.delivery_month, sp_code
                        )
                        combo_c = select_shioaji_futures_spread(api.contracts.combo_futures(cid), near_c.code, far_c.code)
                        if combo_c is not None:
                            wanted_spreads[sp_code] = {'cid': cid, 'combo': combo_c}
                            new_spread_codes[sp_code] = cid
                            new_spread_codes[f"{near_c.code}/{far_c.code}".upper()] = cid
                spread_code_map.clear()
                spread_code_map.update(new_spread_codes)
                sync_spreads(wanted_spreads, fut_session)

                self._shioaji_fut_live = bool(sub_fut)
                now_ts = time.time()
                fut_healthy = is_shioaji_stream_healthy(self._shioaji_fut_live, self._shioaji_fut_sub_at, self._last_shioaji_fut_tick_at, now_ts)
                if fut_healthy and fut_subs_rtdb:
                    self.buf.set_source_status('futures', 'live')
                elif not fut_subs_rtdb:
                    self.buf.set_source_status('futures', 'idle')

                # 僅在真實連續撮合時段且本盤段曾見過真實成交 tick 時，才監控靜默異常（排除試撮、尾盤集合競價、收盤緩衝與休市假日）
                tw_strict = (not self.force_live) and is_tw_stock_strict_hours()
                us_reg_strict = (not self.force_live) and is_us_regular_strict_hours()
                fut_strict = (not self.force_live) and is_futures_strict_hours()

                stale_markets = []
                if tw_active and sub_tw and tw_strict and self._saw_shioaji_tw_live_tick and not tw_healthy:
                    stale_markets.append('台股')
                if us_active and us_mode == 'regular' and us_reg_strict and sub_us and self._saw_shioaji_us_live_tick and not us_healthy:
                    stale_markets.append('美股正規盤')
                if fut_active and fut_strict and sub_fut and self._saw_shioaji_fut_live_tick and not fut_healthy:
                    stale_markets.append('期貨')

                if stale_markets:
                    evt = self.shioaji_health.record_active_stale('、'.join(stale_markets), now_ts)
                    if evt and evt[0] == 'alert':
                        msg = (
                            f"⚠️ <b>Mywallet 永豐 Shioaji 行情異常</b>\n"
                            f"{html.escape(evt[1])}\n"
                            f"美股／期貨已自動降級備援，請檢查 Windows PC 或永豐 API 狀態。"
                        )
                        send_telegram_alert(self.cfg, msg)
                else:
                    evt = self.shioaji_health.record_healthy(now_ts)
                    if evt and evt[0] == 'recovered':
                        send_telegram_alert(self.cfg, f"✅ <b>Mywallet</b>：{html.escape(evt[1])}")

                self.buf.set_shioaji_status(self.shioaji_health.snapshot_dict(now_ts * 1000))
                self.stop_event.wait(10)
            except Exception as e:
                log(f"Shioaji 統一串流異常，15 秒後重連：{e}", 'WARN')
                self.buf.set_source_status('tw', 'error')
                now_err = time.time()
                evt = self.shioaji_health.record_error(str(e), now_err)
                self.buf.set_shioaji_status(self.shioaji_health.snapshot_dict(now_err * 1000))
                if evt and evt[0] == 'alert':
                    msg = (
                        f"⚠️ <b>Mywallet 永豐 Shioaji 斷線告警</b>\n"
                        f"{html.escape(evt[1])}\n"
                        f"美股／期貨已自動切換備援，台股將待恢復連線後補齊。"
                    )
                    send_telegram_alert(self.cfg, msg)
                safe_logout()
                self.stop_event.wait(15)

        safe_logout()

    def _is_us_shioaji_standing(self, now_ts):
        us_strict = self.force_live or is_us_regular_strict_hours()
        shioaji_ok = is_shioaji_stream_healthy(
            self._shioaji_us_live, self._shioaji_us_sub_at, self._last_shioaji_us_tick_at, now_ts
        )
        return self._shioaji_us_live and (not us_strict or shioaji_ok)

    def _is_futures_shioaji_standing(self, now_ts):
        fut_strict = self.force_live or is_futures_strict_hours()
        fut_ok = is_shioaji_stream_healthy(
            self._shioaji_fut_live, self._shioaji_fut_sub_at, self._last_shioaji_fut_tick_at, now_ts
        )
        return self._shioaji_fut_live and (not fut_strict or fut_ok)

    def _us_finnhub_loop(self):
        if not self.cfg['finnhub_api_key']:
            return

        import websocket
        while not self.stop_event.is_set():
            if self._is_us_shioaji_standing(time.time()):
                self.stop_event.wait(15)
                continue
            mode = 'regular' if self.force_live else get_us_session_mode()
            us_syms = self.get_subs()['us'][:50]
            if mode != 'regular' or not us_syms:
                self.stop_event.wait(15)
                continue

            ws_url = f"wss://ws.finnhub.io?token={self.cfg['finnhub_api_key']}"
            current_syms = set(us_syms)

            def on_open(ws):
                log(f"Finnhub 備援 WebSocket 已連線，訂閱 {len(current_syms)} 檔美股")
                self.buf.set_source_status('us', 'live')
                for s in sorted(current_syms):
                    ws.send(json.dumps({'type': 'subscribe', 'symbol': s}))

            def on_message(ws, message):
                try:
                    msg = json.loads(message)
                except ValueError:
                    return
                if msg.get('type') != 'trade':
                    return
                now_t = time.time()
                for t in msg.get('data') or []:
                    sym = t.get('s')
                    price = t.get('p')
                    if sym and isinstance(price, (int, float)) and price > 0:
                        self.buf.update_us(sym, p=price, ts=t.get('t'))
                        self._last_finnhub_us_tick_at = now_t

            def on_error(ws, err):
                log(f"Finnhub WS 錯誤：{err}", 'WARN')

            def on_close(ws, code, msg):
                log(f"Finnhub WS 關閉 ({code})", 'INFO')

            ws = websocket.WebSocketApp(ws_url, on_open=on_open, on_message=on_message, on_error=on_error, on_close=on_close)
            wst = threading.Thread(target=ws.run_forever, kwargs={'ping_interval': 30, 'ping_timeout': 10}, daemon=True)
            wst.start()

            while wst.is_alive() and not self.stop_event.is_set():
                shioaji_ok = self._is_us_shioaji_standing(time.time())
                if shioaji_ok or (not self.force_live and get_us_session_mode() != 'regular'):
                    ws.close()
                    break
                latest_syms = set(self.get_subs()['us'][:50])
                if latest_syms != current_syms:
                    for s in latest_syms - current_syms:
                        try:
                            ws.send(json.dumps({'type': 'subscribe', 'symbol': s}))
                        except Exception:
                            pass
                    for s in current_syms - latest_syms:
                        try:
                            ws.send(json.dumps({'type': 'unsubscribe', 'symbol': s}))
                        except Exception:
                            pass
                    current_syms = latest_syms
                self.stop_event.wait(5)

            ws.close()
            if not self.stop_event.is_set():
                self.stop_event.wait(5)

    def _is_us_primary_fresh(self, mode, now_ts):
        if mode == 'regular':
            finnhub_healthy = (now_ts - self._last_finnhub_us_tick_at) <= 90
            return self._is_us_shioaji_standing(now_ts) or finnhub_healthy
        if mode == 'extended':
            return self._shioaji_us_live and (now_ts - self._last_shioaji_us_tick_at) <= 60
        return False

    def _us_extended_yahoo_loop(self):
        while not self.stop_event.is_set():
            mode = get_us_session_mode()
            now_ts = time.time()
            # 盤外（60 秒）或正規盤（Shioaji 與 Finnhub 皆靜默）時，自動啟用 Yahoo v8 補位
            if not self.force_live and mode != 'closed' and self._is_us_primary_fresh(mode, now_ts):
                self.stop_event.wait(15)
                continue
            us_syms = self.get_subs()['us']
            if not us_syms or (not self.force_live and mode == 'closed'):
                if mode == 'closed' and not self.force_live and not self._shioaji_us_live:
                    self.buf.set_source_status('us', 'idle')
                self.stop_event.wait(20)
                continue

            any_ok = False
            for sym in us_syms:
                if self.stop_event.is_set() or (not self.force_live and self._is_us_primary_fresh(mode, time.time())):
                    break
                try:
                    url = f"https://query2.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(sym)}?interval=1d&range=1d"
                    data = _http_json(url, timeout=8)
                    parsed = parse_yahoo_chart_payload(data)
                    if parsed:
                        any_ok = True
                        self.buf.update_us(
                            sym,
                            p=parsed['p'],
                            pc=parsed['pc'],
                            ext=parsed.get('ext'),
                        )
                except Exception as e:
                    log(f"Yahoo 美股備援 {sym} 失敗：{e}", 'WARN')
                self.stop_event.wait(0.3)

            if any_ok and (mode in ('regular', 'extended') or self.force_live):
                self.buf.set_source_status('us', 'live')
            elif not self._is_us_primary_fresh(mode, time.time()):
                self.buf.set_source_status('us', 'error')

            self.stop_event.wait(20)

    def _futures_loop(self):
        while not self.stop_event.is_set():
            if self._is_futures_shioaji_standing(time.time()):
                self.stop_event.wait(10)
                continue
            session = 'day' if self.force_live else get_futures_session_mode()
            rtdb_fut_syms = set(self.get_subs()['futures'])
            fut_syms = sorted(rtdb_fut_syms | set(PINNED_FUTURES_SYMBOLS))
            if not session or not fut_syms:
                self.buf.set_source_status('futures', 'idle')
                self.stop_event.wait(15)
                continue

            market_type = '1' if session == 'night' else '0'
            any_ok = False
            for sym in fut_syms:
                if self.stop_event.is_set() or self._is_futures_shioaji_standing(time.time()):
                    break
                prod = TAIFEX_PRODUCTS.get(sym)
                if not prod:
                    continue
                cid = prod['cid']
                try:
                    body = {
                        'MarketType': market_type,
                        'SymbolType': 'F',
                        'KindID': prod['kind'],
                        'CID': cid,
                        'ExpireMonth': '',
                        'RowSize': '全部',
                        'PageNo': '',
                        'SortColumn': '',
                        'AscDesc': 'A',
                    }
                    res = _http_json(
                        TAIFEX_MIS_URL,
                        method='POST',
                        body=body,
                        headers={
                            'Referer': 'https://mis.taifex.com.tw/futures/',
                            'Origin': 'https://mis.taifex.com.tw',
                        },
                        timeout=8,
                    )
                    items = ((res or {}).get('RtData') or {}).get('QuoteList') or []
                    near, by_month = parse_taifex_mis_list(items)
                    if near:
                        if sym in rtdb_fut_syms:
                            any_ok = True
                            self.buf.update_futures(sym, near['p'], near['contractMonth'], near['session'], pc=near.get('pc'))
                            for cm, entry in by_month.items():
                                self.buf.update_futures(f"{sym}_{cm}", entry['p'], cm, entry['session'], pc=entry.get('pc'))
                        if cid in SPREAD_CIDS:
                            months = sorted(by_month.keys())
                            if months:
                                self.spread_store.update_leg(cid, True, by_month[months[0]]['p'], session, source='mis')
                            if len(months) >= 2:
                                self.spread_store.update_leg(cid, False, by_month[months[1]]['p'], session, source='mis')
                except Exception as e:
                    log(f"期交所 MIS 備援 {sym} 失敗：{e}", 'WARN')
                self.stop_event.wait(0.3)

            if not self._is_futures_shioaji_standing(time.time()):
                self.buf.set_source_status('futures', 'live' if any_ok else 'idle')
            self.stop_event.wait(5)

    def run(self):
        threads = [
            threading.Thread(target=self._subscription_loop, name='rtdb-subs', daemon=True),
            threading.Thread(target=self._flush_loop, name='rtdb-flush', daemon=True),
            threading.Thread(target=self._shioaji_unified_loop, name='shioaji-all', daemon=True),
            threading.Thread(target=self._us_finnhub_loop, name='us-finnhub-backup', daemon=True),
            threading.Thread(target=self._us_extended_yahoo_loop, name='us-yahoo-backup', daemon=True),
            threading.Thread(target=self._futures_loop, name='tw-futures-backup', daemon=True),
        ]
        for t in threads:
            t.start()
        tg_tok, tg_cid, tg_label = _resolve_telegram_creds(self.cfg)
        log(f"Telegram 故障告警：{'已就緒（' + tg_label + '）' if (tg_tok and tg_cid) else '未設定'}")
        log('報價橋接器啟動完成' + ('（--force-live 測試模式）' if self.force_live else ''))
        try:
            while not self.stop_event.is_set():
                self.stop_event.wait(1)
        except KeyboardInterrupt:
            pass
        finally:
            self.stop_event.set()
            for t in threads:
                t.join(timeout=3)
            log('報價橋接器已停止')


def run_check():
    print('=== Mywallet Quote Bridge 環境檢查 ===')
    cfg = load_settings()
    print(f"database_url      : {cfg['database_url']}")
    print(f"shioaji_api_key   : {'已設定' if cfg['shioaji_api_key'] else '未設定'}")
    print(f"shioaji_secret_key: {'已設定' if cfg['shioaji_secret_key'] else '未設定'}")
    print(f"finnhub_api_key   : {'已設定' if cfg['finnhub_api_key'] else '未設定'}")

    for mod in ('shioaji', 'websocket', 'keyring'):
        try:
            __import__(mod)
            print(f"python 套件 {mod:<9}: OK")
        except ImportError as e:
            print(f"python 套件 {mod:<9}: 缺少 ({e})")

    client = FirebaseRtdbClient(cfg)
    try:
        subs = client.get_subscriptions()
        print(f"Firebase Auth/RTDB: OK（台股 {len(subs['tw'])} / 美股 {len(subs['us'])} / 期貨 {len(subs['futures'])}）")
    except Exception as e:
        print(f"Firebase Auth/RTDB: 失敗 ({e})")


def install_windows_task():
    if sys.platform != 'win32':
        raise RuntimeError('--install-task 僅限於 Windows 執行')
    script_path = str(Path(__file__).resolve())
    ps = f"""
$action = New-ScheduledTaskAction -Execute '{PYTHONW_WIN_PATH}' -Argument '"{script_path}"'
$triggerBoot = New-ScheduledTaskTrigger -AtLogOn -User 'chicken'
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId 'chicken' -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName '{TASK_NAME}' -Action $action -Trigger $triggerBoot -Settings $settings -Principal $principal -Force | Out-Null
Write-Output 'TASK_REGISTERED'
"""
    r = subprocess.run(['powershell', '-NoProfile', '-Command', ps], capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip() or r.stdout.strip())
    log(f"已註冊 Windows 常駐任務 {TASK_NAME}（Interactive + 開機自動啟動 + 崩潰自動重啟）")


def main():
    parser = argparse.ArgumentParser(description='Mywallet 即時報價橋接器')
    parser.add_argument('--check', action='store_true', help='檢查設定與連線就緒狀態')
    parser.add_argument('--force-live', action='store_true', help='忽略交易時段限制強制執行')
    parser.add_argument('--install-task', action='store_true', help='註冊 Windows 常駐工作排程器')
    args = parser.parse_args()

    if args.check:
        run_check()
        return
    if args.install_task:
        install_windows_task()
        return

    cfg = load_settings()
    bridge = QuoteBridge(cfg, force_live=args.force_live)

    def _sig_handler(signum, frame):
        bridge.stop_event.set()

    signal.signal(signal.SIGINT, _sig_handler)
    signal.signal(signal.SIGTERM, _sig_handler)
    bridge.run()


if __name__ == '__main__':
    main()
