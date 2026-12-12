#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""安全寫入 quote_secrets.json（使用 getpass 遮罩輸入，不進 shell history 與對話紀錄）。

用法：
  # 在 Mac 終端機執行，透過 ssh pc stdin 直接寫入 Windows PC：
  python3 scripts/quotebridge/setup_secrets.py --remote pc

  # 或直接在 Windows PC 本機執行：
  python scripts/quotebridge/setup_secrets.py
"""

import argparse
import getpass
import json
import subprocess
import sys
from pathlib import Path

DEFAULT_DB_URL = 'https://stock-portfolio-df6dd-default-rtdb.asia-southeast1.firebasedatabase.app'
LOCAL_SECRETS_PATH = Path.home() / '.config' / 'mywallet' / 'quote_secrets.json'


def prompt_secrets():
    print('=== 安全設定 Mywallet 即時報價金鑰 ===')
    print('（輸入過程已遮罩不會顯示，直接按 Enter 可保留既有值或略過選填欄位）\n')

    db_url = input(f'Firebase databaseURL [{DEFAULT_DB_URL}]: ').strip() or DEFAULT_DB_URL
    sj_key = getpass.getpass('永豐 Shioaji API Key    : ').strip()
    sj_sec = getpass.getpass('永豐 Shioaji Secret Key : ').strip()
    fh_key = getpass.getpass('Finnhub API Key         : ').strip()
    bot_pw = getpass.getpass('機器人帳號密碼（選填，僅 SSH 測試用；排程可免填按 Enter 略過）: ').strip()

    payload = {'database_url': db_url.rstrip('/')}
    if sj_key:
        payload['shioaji_api_key'] = sj_key
    if sj_sec:
        payload['shioaji_secret_key'] = sj_sec
    if fh_key:
        payload['finnhub_api_key'] = fh_key
    if bot_pw:
        payload['bot_password'] = bot_pw
    return payload


def merge_and_write_local(payload, path=LOCAL_SECRETS_PATH):
    path.parent.mkdir(parents=True, exist_ok=True)
    existing = {}
    if path.exists():
        try:
            existing = json.loads(path.read_text(encoding='utf-8'))
        except ValueError:
            existing = {}
    existing.setdefault('shioaji_futures', False)
    existing.update(payload)
    path.write_text(json.dumps(existing, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    try:
        path.chmod(0o600)
    except OSError:
        pass
    return path


def push_remote(host, payload):
    win_py = r'C:\Users\chicken\AppData\Local\Programs\Python\Python313\python.exe'
    remote_code = (
        "import json, os, subprocess, sys; from pathlib import Path; "
        "p = Path.home() / '.config' / 'mywallet' / 'quote_secrets.json'; "
        "p.parent.mkdir(parents=True, exist_ok=True); "
        "cur = json.loads(p.read_text(encoding='utf-8')) if p.exists() else {}; "
        "cur.setdefault('shioaji_futures', False); "
        "cur.update(json.loads(sys.stdin.read())); "
        "p.write_text(json.dumps(cur, ensure_ascii=False, indent=2) + '\\n', encoding='utf-8'); "
        "u = os.environ.get('USERNAME', 'chicken'); "
        "subprocess.run(['icacls', str(p), '/inheritance:r', '/grant:r', f'{u}:(F)'], check=False, capture_output=True); "
        "print('REMOTE_OK:' + str(p))"
    )
    raw = json.dumps(payload, ensure_ascii=False)
    res = subprocess.run(
        ['ssh', host, f'"{win_py}" -c "{remote_code}"'],
        input=raw,
        text=True,
        capture_output=True,
    )
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip() or res.stdout.strip())
    print(res.stdout.strip())


def main():
    parser = argparse.ArgumentParser(description='安全寫入 quote_secrets.json')
    parser.add_argument('--remote', help='SSH 主機別名（例如 pc），透過 stdin 寫入遠端 Windows')
    args = parser.parse_args()

    payload = prompt_secrets()
    if args.remote:
        push_remote(args.remote, payload)
        print('✅ 已安全寫入遠端 Windows 設定檔（僅目前使用者可讀取）。')
    else:
        out = merge_and_write_local(payload)
        print(f'✅ 已安全寫入本機設定檔：{out}')


if __name__ == '__main__':
    main()
