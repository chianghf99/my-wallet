# MyWallet Ledger CLI（小艾 Iris 記帳橋接）

透過獨立的最小權限帳號 `iris-ledger@mywallet.local` 與二段式確認（`propose` → Telegram 按鈕 → `commit`），讓小艾安全查詢與記錄資產帳本（MVP：唯讀查詢、股票買賣、領息、基金定期定額／加碼、活存進出）。

## 安全設計
- **帳號隔離**：獨立 Firebase Auth 帳號，不與 `billbot`（信用卡）共用；Firestore Rules 禁止存取 `creditcard`、`history`、`notes`、`twpay`，且全域禁止 `delete`。
- **防誤寫**：AI 代理僅允許呼叫唯讀查詢與 `propose`（`iris_policy_guard.py` 與 `mywallet_cli.py` 雙層硬封鎖 `commit`）；唯有使用者在 Telegram 點擊「✅ 確認入帳」按鈕，Bot 才會注入 `MYWALLET_COMMIT_AUTHORIZED=1` 並以單一 `documents:commit` 原子批次寫入。
- **防重放與防篡改**：每筆提案含 5 分鐘 TTL、`payload_sha256` 雜湊驗證，提交時先原子 rename 為 `.committing`，完成即刪除。
- **欄位與網頁 100% 對齊**：買賣保留 `sharesBefore`/`avgCostBefore`/`stockDocId`/`createdStock`，領息綁 `dividendId`，賣出綁 `realizedGainsId`，基金加碼寫入 `fund_buy` 與 `fundDocId`/`cashSynced`——在網頁端點刪除依然可完整還原。

## 一次性啟用步驟（約 2 分鐘）
1. **Firebase Console → Authentication → Users → Add user**
   - Email：`iris-ledger@mywallet.local`
   - Password：設定一組隨機長密碼，記下新建的 **User UID**。
2. **Firebase Console → Firestore Database → Rules**
   - 複製 `firestore.rules.example` 內容，將 `<OWNER_UID>`、`<BILLBOT_UID>`、`<IRIS_LEDGER_UID>` 替換為三個實際 UID 後 **Publish**。
   - 切勿將真實 UID commit 進公開 repo。
3. **Windows 桌面終端機（Interactive 模式，非 SSH）**執行：
   ```powershell
   C:\Users\chicken\AppData\Local\Programs\Python\Python313\python.exe C:\dev\my-wallet\scripts\ledger_cli\setup_iris_ledger.py
   ```
   輸入密碼後會自動寫入 `C:\Users\chicken\.config\mywallet\iris_ledger.json`（收斂 ACL）、存入 Windows 認證管理員 `mywallet-iris-ledger`，並跑一次 `summary` 驗證連線。
4. 建議順手跑一次 `KeyringAutoBackup` 排程，讓新憑證納入每週加密備份。

## 離線測試
```bash
python3 -m unittest scripts/ledger_cli/test_mywallet_cli.py -v
```
