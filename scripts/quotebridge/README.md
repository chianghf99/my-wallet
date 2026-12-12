# Mywallet 即時報價橋接器 (`scripts/quotebridge`)

在 24 小時開機的 Windows PC 執行，透過 **永豐 Shioaji 1.8 單一連線全包（台股逐筆 + 美股複委託含盤外 + 台灣期貨日夜盤）**，並保留 **Finnhub WS / Yahoo v8 / 期交所 MIS** 作為自動備援，以 1 秒節流推送到 Firebase Realtime Database，供 `mystock.html` 即時跳動顯示。

## 1. Firebase Realtime Database 安全規則

在 Firebase Console → **Realtime Database → Rules** 貼上以下規則並 Publish（將 `<OWNER_UID>` 與 `<BOT_UID>` 換成 `billbot.json` 裡的對應值）：

```json
{
  "rules": {
    "liveQuotes": {
      "$uid": {
        ".read": "auth != null && auth.uid == $uid",
        ".write": "auth != null && ($uid == '<OWNER_UID>' && auth.uid == '<BOT_UID>')"
      }
    },
    "liveSubscriptions": {
      "$uid": {
        ".read": "auth != null && ($uid == auth.uid || ($uid == '<OWNER_UID>' && auth.uid == '<BOT_UID>'))",
        ".write": "auth != null && auth.uid == $uid"
      }
    }
  }
}
```

## 2. 安全寫入三組 API Key（不經 shell history）

在 Mac 終端機執行：

```bash
python3 scripts/quotebridge/setup_secrets.py --remote pc
```

依序輸入（畫面已遮罩）：
1. 永豐 Shioaji API Key
2. 永豐 Shioaji Secret Key
3. Finnhub API Key

## 3. 驗證與常駐啟動（Windows PC）

```powershell
# 驗證設定與 Firebase RTDB 連線
python scripts\quotebridge\quote_bridge.py --check

# 測試 Shioaji 模擬／正式環境連線
python scripts\quotebridge\shioaji_activate.py

# 註冊 Windows 開機常駐任務（Interactive 模式，可直讀 Windows 認證管理員）
python scripts\quotebridge\quote_bridge.py --install-task
```
