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
import json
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
from datetime import datetime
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

_SYMBOL_RE = re.compile(r'^([A-Z]{3})([A-L])(\d)-([FM])$')
_FUT_CONTRACT_RE = re.compile(r'^[A-Z]{3}[A-L]\d$')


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
    """台北時間週一～週五 08:50～13:35（含試撮與收盤結算緩衝）。"""
    dt = now_tp or datetime.now(TZ_TAIPEI)
    if dt.weekday() >= 5:
        return False
    hhmm = dt.hour * 100 + dt.minute
    return 850 <= hhmm <= 1335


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
        prev = by_month.get(cm)
        if not prev or stamp >= prev['stamp']:
            by_month[cm] = {
                'p': price,
                'contractMonth': cm,
                'session': parsed['session'],
                'stamp': stamp,
            }
    if not by_month:
        return None, {}
    near_cm = sorted(by_month.keys())[0]
    return by_month[near_cm], by_month


# --- Shioaji 1.8.1 相容輔助純函式 -----------------------------------------

def extract_tick_arg(*args):
    """相容 Shioaji 1.8.1 單參數 (tick,) 與舊版 (exchange, tick) callback。"""
    return args[-1] if args else None


def select_shioaji_futures_contracts(contracts, limit=2):
    """過濾出具體月份期貨契約（排除 MXFR1/MXFR2 連續別名與週契約），依交割月排序。"""
    by_month = {}
    for c in contracts or []:
        code = str(getattr(c, 'code', '') or '').strip().upper()
        dm = str(getattr(c, 'delivery_month', '') or '').strip()
        if not _FUT_CONTRACT_RE.match(code) or not dm:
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


def apply_shioaji_tw_tick(buf, tick, prev_close_map):
    if tick is None or getattr(tick, 'simtrade', 0):
        return
    code = getattr(tick, 'code', None)
    close = float(getattr(tick, 'close', 0) or 0)
    if code and close > 0:
        buf.update_tw(code, close, pc=(prev_close_map or {}).get(code))


def apply_shioaji_us_tick(buf, tick, prev_close_map):
    if tick is None:
        return
    code = getattr(tick, 'code', None)
    if not code:
        return
    session = getattr(tick, 'session', None)
    if _is_us_extended_session(session):
        ext_p = float(getattr(tick, 'ext_close', 0) or getattr(tick, 'price', 0) or getattr(tick, 'close', 0) or 0)
        if ext_p > 0:
            buf.update_us(code, ext=ext_p)
        return

    reg_p = float(getattr(tick, 'close', 0) or getattr(tick, 'price', 0) or 0)
    if reg_p > 0:
        buf.update_us(code, p=reg_p, pc=(prev_close_map or {}).get(code))


def apply_shioaji_fop_tick(buf, tick, fut_code_map, session_name=None):
    if tick is None or getattr(tick, 'simtrade', 0):
        return
    code = getattr(tick, 'code', None)
    meta = (fut_code_map or {}).get(code)
    close = float(getattr(tick, 'close', 0) or 0)
    if not meta or close <= 0:
        return
    sym = meta['symbol']
    cm = meta['contract_month']
    buf.update_futures(f"{sym}_{cm}", close, cm, session_name)
    if meta.get('is_near'):
        buf.update_futures(sym, close, cm, session_name)


def apply_shioaji_snapshot(buf, snap, kind, prev_close_map, fut_code_map=None, session_name=None):
    if snap is None:
        return
    code = getattr(snap, 'code', None)
    if not code:
        return
    ref_p = float(getattr(snap, 'reference', 0) or getattr(snap, 'reference_price', 0) or 0)

    if kind == 'tw':
        if ref_p > 0 and prev_close_map is not None:
            prev_close_map[code] = ref_p
        last_p = float(getattr(snap, 'close', 0) or 0)
        if last_p > 0:
            buf.update_tw(code, last_p, pc=ref_p or None)
    elif kind == 'us':
        if ref_p > 0 and prev_close_map is not None:
            prev_close_map[code] = ref_p
        reg_p = float(getattr(snap, 'close', 0) or 0)
        ext_p = float(getattr(snap, 'ext_close', 0) or 0)
        if ext_p <= 0 and _is_us_extended_session(getattr(snap, 'session', None)):
            last_p = float(getattr(snap, 'last_price', 0) or 0)
            if last_p > 0:
                ext_p = last_p
        if reg_p > 0 or ext_p > 0:
            buf.update_us(
                code,
                p=reg_p if reg_p > 0 else None,
                pc=ref_p if ref_p > 0 else None,
                ext=ext_p if ext_p > 0 else None,
            )
    elif kind == 'fut':
        meta = (fut_code_map or {}).get(code)
        last_p = float(getattr(snap, 'close', 0) or 0)
        if meta and last_p > 0:
            sym = meta['symbol']
            cm = meta['contract_month']
            buf.update_futures(f"{sym}_{cm}", last_p, cm, session_name)
            if meta.get('is_near'):
                buf.update_futures(sym, last_p, cm, session_name)


class QuoteBuffer:
    """執行緒安全的報價節流緩衝區，產生 Firebase RTDB 多路徑 PATCH dict。"""

    def __init__(self):
        self._lock = threading.Lock()
        self._dirty = {}
        self._last_values = {}
        self._sources = {'tw': 'idle', 'us': 'idle', 'futures': 'idle'}
        self._sources_dirty = True

    def set_source_status(self, market, status):
        with self._lock:
            if self._sources.get(market) != status:
                self._sources[market] = status
                self._sources_dirty = True

    def update_tw(self, symbol, p, pc=None, ts=None):
        clean = normalize_tw_symbol(symbol)
        if not clean or not (p > 0):
            return
        entry = {'p': round(float(p), 4), 'ts': int(ts or time.time() * 1000)}
        if pc and pc > 0:
            entry['pc'] = round(float(pc), 4)
        self._stage(f"tw/{clean}", entry, cmp_keys=('p', 'pc'))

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

    def update_futures(self, key, p, contract_month=None, session=None, ts=None):
        if not key or not (p > 0):
            return
        entry = {'p': round(float(p), 4), 'ts': int(ts or time.time() * 1000)}
        if contract_month:
            entry['contractMonth'] = contract_month
        if session:
            entry['session'] = session
        self._stage(f"futures/{key}", entry, cmp_keys=('p', 'contractMonth', 'session'))

    def _stage(self, path, entry, cmp_keys):
        with self._lock:
            prev = self._last_values.get(path)
            if prev and all(prev.get(k) == entry.get(k) for k in cmp_keys):
                return
            self._last_values[path] = entry
            self._dirty[path] = entry

    def pop_patch(self, force_heartbeat=False, now_ms=None):
        with self._lock:
            if not self._dirty and not self._sources_dirty and not force_heartbeat:
                return None
            patch = dict(self._dirty)
            self._dirty.clear()
            if self._sources_dirty:
                patch['sources'] = dict(self._sources)
                self._sources_dirty = False
            patch['heartbeatAt'] = int(now_ms or time.time() * 1000)
            return patch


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
        token = self.ensure_token()
        url = f"{self.cfg['database_url']}/liveQuotes/{self.cfg['owner_uid']}.json?auth={urllib.parse.quote(token)}"
        _http_json(url, method='PATCH', body=patch, timeout=10)


# --- 各市場獨立引擎 -------------------------------------------------------

class QuoteBridge:
    def __init__(self, cfg, force_live=False):
        self.cfg = cfg
        self.force_live = force_live
        self.rtdb = FirebaseRtdbClient(cfg)
        self.buf = QuoteBuffer()
        self.stop_event = threading.Event()
        self._subs_lock = threading.Lock()
        self._subs = {'tw': [], 'us': [], 'futures': []}
        self._tw_prev_close = {}
        self._us_prev_close = {}
        self._shioaji_us_live = False
        self._shioaji_fut_live = False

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

    def _flush_loop(self):
        last_hb = 0.0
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
        fut_code_map = {}
        cur_fut_session = [None]

        def safe_logout():
            nonlocal api
            sub_tw.clear()
            sub_us.clear()
            sub_fut.clear()
            fut_code_map.clear()
            self._shioaji_us_live = False
            self._shioaji_fut_live = False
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

            new_contracts = []
            for key, contract in wanted_map.items():
                if key not in sub_map and contract is not None:
                    sub_map[key] = contract
                    new_contracts.append(contract)

            if new_contracts:
                prev_map = self._us_prev_close if kind == 'us' else self._tw_prev_close
                try:
                    snaps = api.snapshots(new_contracts)
                    for s in snaps:
                        apply_shioaji_snapshot(
                            self.buf, s, kind, prev_map,
                            fut_code_map=fut_code_map, session_name=session_name,
                        )
                except Exception as e:
                    log(f"Shioaji {kind} 初始快照略過：{e}", 'WARN')

                for c in new_contracts:
                    api.subscribe(c, quote_type=sj.QuoteType.Tick, version=sj.QuoteVersion.v1)

        while not self.stop_event.is_set():
            subs = self.get_subs()
            tw_active = (self.force_live or is_tw_stock_hours()) and bool(subs['tw'])
            us_mode = 'regular' if self.force_live else get_us_session_mode()
            us_active = (us_mode != 'closed') and bool(subs['us'])
            fut_session = 'day' if self.force_live else get_futures_session_mode()
            fut_active = bool(fut_session) and bool(subs['futures'])
            cur_fut_session[0] = fut_session

            if not (tw_active or us_active or fut_active):
                safe_logout()
                self.buf.set_source_status('tw', 'idle')
                if not self.cfg['finnhub_api_key']:
                    self.buf.set_source_status('us', 'idle')
                self.stop_event.wait(15)
                continue

            try:
                if api is None:
                    api = sj.Shioaji(simulation=False)
                    api.login(
                        api_key=self.cfg['shioaji_api_key'],
                        secret_key=self.cfg['shioaji_secret_key'],
                    )
                    log('Shioaji 1.8 正式環境行情登入成功（台股＋美股複委託＋期貨統一連線）')

                    @api.on_tick_stk_v1()
                    def on_tw_tick(*args):
                        apply_shioaji_tw_tick(self.buf, extract_tick_arg(*args), self._tw_prev_close)

                    @api.on_tick_stk_us_v1()
                    def on_us_tick(*args):
                        apply_shioaji_us_tick(self.buf, extract_tick_arg(*args), self._us_prev_close)

                    @api.on_tick_fop_v1()
                    def on_fop_tick(*args):
                        apply_shioaji_fop_tick(self.buf, extract_tick_arg(*args), fut_code_map, cur_fut_session[0])

                # 1. 台股
                wanted_tw = {}
                if tw_active:
                    for sym in sorted(set(subs['tw'])):
                        c = api.contracts.get(sym, region='TW')
                        if c:
                            wanted_tw[sym] = c
                sync_group(wanted_tw, sub_tw, 'tw')
                self.buf.set_source_status('tw', 'live' if sub_tw else 'idle')

                # 2. 美股複委託
                wanted_us = {}
                if us_active:
                    for sym in sorted(set(subs['us'])):
                        c = api.contracts.get(sym, region='US')
                        if c:
                            wanted_us[sym] = c
                sync_group(wanted_us, sub_us, 'us')
                self._shioaji_us_live = bool(sub_us)
                if self._shioaji_us_live:
                    self.buf.set_source_status('us', 'live')
                elif not us_active:
                    self.buf.set_source_status('us', 'idle')

                # 3. 台灣期貨（日夜盤）
                wanted_fut = {}
                new_fut_meta = {}
                if fut_active:
                    for sym in sorted(set(subs['futures'])):
                        prod = TAIFEX_PRODUCTS.get(sym)
                        if not prod:
                            continue
                        picked = select_shioaji_futures_contracts(api.contracts.futures(prod['cid']), limit=2)
                        for idx, c in enumerate(picked):
                            wanted_fut[c.code] = c
                            new_fut_meta[c.code] = {
                                'symbol': sym,
                                'contract_month': c.delivery_month,
                                'is_near': idx == 0,
                            }
                fut_code_map.clear()
                fut_code_map.update(new_fut_meta)
                sync_group(wanted_fut, sub_fut, 'fut', session_name=fut_session)
                self._shioaji_fut_live = bool(sub_fut)
                if self._shioaji_fut_live:
                    self.buf.set_source_status('futures', 'live')

                self.stop_event.wait(10)
            except Exception as e:
                log(f"Shioaji 統一串流異常，15 秒後重連：{e}", 'WARN')
                self.buf.set_source_status('tw', 'error')
                safe_logout()
                self.stop_event.wait(15)

        safe_logout()

    def _us_finnhub_loop(self):
        if not self.cfg['finnhub_api_key']:
            return

        import websocket
        while not self.stop_event.is_set():
            if self._shioaji_us_live:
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
                for t in msg.get('data') or []:
                    sym = t.get('s')
                    price = t.get('p')
                    if sym and isinstance(price, (int, float)) and price > 0:
                        self.buf.update_us(sym, p=price, ts=t.get('t'))

            def on_error(ws, err):
                log(f"Finnhub WS 錯誤：{err}", 'WARN')

            def on_close(ws, code, msg):
                log(f"Finnhub WS 關閉 ({code})", 'INFO')

            ws = websocket.WebSocketApp(ws_url, on_open=on_open, on_message=on_message, on_error=on_error, on_close=on_close)
            wst = threading.Thread(target=ws.run_forever, kwargs={'ping_interval': 30, 'ping_timeout': 10}, daemon=True)
            wst.start()

            while wst.is_alive() and not self.stop_event.is_set():
                if self._shioaji_us_live or (not self.force_live and get_us_session_mode() != 'regular'):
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

    def _us_extended_yahoo_loop(self):
        while not self.stop_event.is_set():
            if self._shioaji_us_live:
                self.stop_event.wait(15)
                continue
            mode = get_us_session_mode()
            us_syms = self.get_subs()['us']
            if not us_syms or (not self.force_live and mode == 'closed'):
                if mode == 'closed' and not self.force_live:
                    self.buf.set_source_status('us', 'idle')
                self.stop_event.wait(20)
                continue

            if mode == 'extended' or self.force_live:
                self.buf.set_source_status('us', 'live')

            for sym in us_syms:
                if self.stop_event.is_set() or self._shioaji_us_live:
                    break
                try:
                    url = f"https://query2.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(sym)}?interval=1d&range=1d"
                    data = _http_json(url, timeout=8)
                    parsed = parse_yahoo_chart_payload(data)
                    if parsed:
                        self.buf.update_us(
                            sym,
                            p=parsed['p'],
                            pc=parsed['pc'],
                            ext=parsed.get('ext'),
                        )
                except Exception as e:
                    log(f"Yahoo 美股備援 {sym} 失敗：{e}", 'WARN')
                self.stop_event.wait(0.3)

            interval = 60 if (mode == 'regular' and not self.force_live) else 20
            self.stop_event.wait(interval)

    def _futures_loop(self):
        while not self.stop_event.is_set():
            if self._shioaji_fut_live:
                self.stop_event.wait(10)
                continue
            session = 'day' if self.force_live else get_futures_session_mode()
            fut_syms = self.get_subs()['futures']
            if not session or not fut_syms:
                self.buf.set_source_status('futures', 'idle')
                self.stop_event.wait(15)
                continue

            market_type = '1' if session == 'night' else '0'
            any_ok = False
            for sym in fut_syms:
                if self.stop_event.is_set() or self._shioaji_fut_live:
                    break
                prod = TAIFEX_PRODUCTS.get(sym)
                if not prod:
                    continue
                try:
                    body = {
                        'MarketType': market_type,
                        'SymbolType': 'F',
                        'KindID': prod['kind'],
                        'CID': prod['cid'],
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
                        any_ok = True
                        self.buf.update_futures(sym, near['p'], near['contractMonth'], near['session'])
                        for cm, entry in by_month.items():
                            self.buf.update_futures(f"{sym}_{cm}", entry['p'], cm, entry['session'])
                except Exception as e:
                    log(f"期交所 MIS 備援 {sym} 失敗：{e}", 'WARN')
                self.stop_event.wait(0.3)

            if not self._shioaji_fut_live:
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
