#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""永豐 Shioaji 模擬環境驗證 + 正式環境行情連線測試工具。

新申請的永豐 API Key 往往需先在 simulation=True 完成一次模擬登入與合約/下單測試，
才能開通正式環境權限。這支腳本不印出任何金鑰，依序驗證模擬環境與正式唯讀行情。
"""

import json
import sys
from pathlib import Path

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, 'reconfigure'):
        try:
            _stream.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass

SECRETS_PATH = Path.home() / '.config' / 'mywallet' / 'quote_secrets.json'


def main():
    if not SECRETS_PATH.exists():
        print(f"❌ 找不到 {SECRETS_PATH}")
        sys.exit(1)
    cfg = json.loads(SECRETS_PATH.read_text(encoding='utf-8'))
    api_key = cfg.get('shioaji_api_key', '').strip()
    secret_key = cfg.get('shioaji_secret_key', '').strip()
    if not api_key or not secret_key:
        print('❌ quote_secrets.json 尚未設定 shioaji_api_key / shioaji_secret_key')
        sys.exit(1)

    import shioaji as sj

    print('1) 測試模擬環境 (simulation=True)...')
    sim = sj.Shioaji(simulation=True)
    accounts = sim.login(api_key=api_key, secret_key=secret_key)
    print(f"   模擬登入成功，回傳帳戶數：{len(accounts)}")
    c2330 = sim.contracts.get('2330', region='TW')
    if c2330:
        snaps = sim.snapshots([c2330])
        print(f"   模擬台股快照成功（回傳 {len(snaps)} 筆）")
    sim.logout()

    print('2) 測試正式環境唯讀行情 (simulation=False)...')
    prod = sj.Shioaji(simulation=False)
    try:
        prod_accounts = prod.login(api_key=api_key, secret_key=secret_key)
        print(f"   ✅ 正式環境登入成功！帳戶數：{len(prod_accounts)}")
        checks = []
        c_tw = prod.contracts.get('2330', region='TW')
        c_us = prod.contracts.get('AAPL', region='US')
        f_tx = [c for c in (prod.contracts.futures('TXF') or []) if len(c.code) == 5][:1]
        for label, c in (('台股', c_tw), ('美股', c_us), ('期貨', f_tx[0] if f_tx else None)):
            if c:
                snaps = prod.snapshots([c])
                checks.append(f"{label}({len(snaps)})")
        print(f"   ✅ 正式環境三市場快照成功：{', '.join(checks)}")
    except Exception as e:
        print(f"   ⚠️ 正式環境尚無法登入或取價：{e}")
        print('   （若永豐後台規定需先完成一筆模擬下單測試才解鎖正式權限，請到永豐 API 管理頁面確認或暫時勾選交易權限跑一次模擬單。）')
        sys.exit(2)
    finally:
        try:
            prod.logout()
        except Exception:
            pass


if __name__ == '__main__':
    main()
