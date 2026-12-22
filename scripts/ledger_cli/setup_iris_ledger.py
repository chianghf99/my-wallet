#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
One-time interactive setup for `mywallet_cli.py` on Windows PC (or macOS).

Run this in an INTERACTIVE desktop terminal (NOT over SSH, because Windows SSH
Network Logon cannot access DPAPI Credential Manager / `keyring`).
"""

from __future__ import annotations

import getpass
import json
import os
import subprocess
import sys
from pathlib import Path

import keyring

KEYRING_SERVICE = "mywallet-iris-ledger"
CONFIG_DIR = Path.home() / ".config" / "mywallet"
CONFIG_PATH = CONFIG_DIR / "iris_ledger.json"
BILLBOT_PATH = CONFIG_DIR / "billbot.json"
DEFAULT_BOT_EMAIL = "iris-ledger@mywallet.local"
DEFAULT_PROJECT_ID = "stock-portfolio-df6dd"


def _restrict_acl(path: Path) -> None:
    if sys.platform == "win32":
        username = os.environ.get("USERNAME", "chicken")
        subprocess.run(
            [
                "icacls",
                str(path),
                "/inheritance:r",
                "/grant:r",
                f"{username}:F",
                "SYSTEM:F",
                "Administrators:F",
            ],
            check=False,
        )
    else:
        os.chmod(path, 0o600)


def main() -> int:
    print("=== MyWallet Iris Ledger CLI 一次性設定 ===")

    defaults: dict[str, str] = {}
    if BILLBOT_PATH.exists():
        try:
            defaults = json.loads(BILLBOT_PATH.read_text(encoding="utf-8"))
            print(f"已從 {BILLBOT_PATH} 讀取預設專案資訊。")
        except Exception:
            pass

    owner_uid = defaults.get("owner_uid", "").strip()
    if not owner_uid:
        owner_uid = input("請輸入你的 Firebase Auth Owner UID：").strip()
    project_id = defaults.get("project_id", DEFAULT_PROJECT_ID).strip()
    api_key = defaults.get("api_key", "").strip()
    if not api_key:
        api_key = input("請輸入 Firebase Web API Key：").strip()

    bot_email = input(f"機器人 Email [{DEFAULT_BOT_EMAIL}]：").strip() or DEFAULT_BOT_EMAIL
    password = getpass.getpass(f"請輸入 {bot_email} 的密碼（不回顯）：")
    if not password:
        print("密碼不可為空，已取消。")
        return 1

    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    cfg = {
        "owner_uid": owner_uid,
        "bot_email": bot_email,
        "project_id": project_id,
        "api_key": api_key,
    }
    CONFIG_PATH.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    _restrict_acl(CONFIG_PATH)

    keyring.set_password(KEYRING_SERVICE, bot_email, password)
    print(f"\n已寫入設定檔：{CONFIG_PATH}（已收斂權限）")
    print(f"已寫入系統認證管理員：service={KEYRING_SERVICE}, account={bot_email}")

    print("\n開始執行唯讀連線煙霧測試（mywallet_cli.py summary）...")
    cli_path = Path(__file__).with_name("mywallet_cli.py")
    res = subprocess.run([sys.executable, str(cli_path), "summary"], check=False)
    if res.returncode == 0:
        print("\n✅ 設定與連線驗證成功！建議接著跑一次 KeyringAutoBackup 備份新憑證。")
    else:
        print("\n⚠️ 連線測試未通過，請確認 Firebase Auth 帳號已建立且 Firestore Rules 已發布。")
    return res.returncode


if __name__ == "__main__":
    raise SystemExit(main())
