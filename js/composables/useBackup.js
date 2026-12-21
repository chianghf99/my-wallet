// js/composables/useBackup.js
// 備份、還原、Google Drive 同步、Excel 匯出與帳號資料清除

import { db, auth, firebaseConfig } from '../firebase-config.js';
import { getLocalDate, getTypeName, getFuturesDisplayName } from '../utils/format.js';
import { normalizeFuturesFeeMap, rolloverCostOf } from '../utils/futures.js';
import { stockChangelog } from '../changelog.js';
import {
    BACKUP_SCHEMA_VERSION,
    BACKUP_FILENAME_PREFIX,
    BACKUP_COLLECTIONS,
    reviveFirestoreTimestamps,
    summarizeBackupPayload,
    formatBackupConfirmMessage,
    buildExcelSheetsData
} from '../utils/backup.js';
import {
    user,
    exchangeRate,
    cashData,
    loadingTarget,
    isLoading,
    autoBackupEnabled,
    autoBackupIntervalDays,
    lastBackupAt,
    showBackupReminder
} from '../store/index.js';

const { ref, computed } = Vue;

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const BATCH_LIMIT = 400;

export function useBackup({
    twStats,
    usStats,
    twStockList,
    usStockList,
    grandTotalValue,
    grandTotalAssets,
    grandTotalPnL,
    totalLoanBalance,
    futuresEquity,
    mutualFundTotalValue,
    realEstateTotalMarket,
    toastOk,
    toastErr,
    logout
}) {
    const driveLoading = ref(false);
    const fileInput = ref(null);

    // --- 自動備份提醒 ---
    // 註：Google Drive 備份要走 OAuth 彈窗，瀏覽器規定必須由使用者手勢觸發，
    // 靜態網頁沒辦法在背景靜默備份，所以這裡做的是「到期跳提醒、一鍵完成」。
    const daysSinceBackup = computed(() => {
        if (!lastBackupAt.value) return null;
        const diff = Date.now() - new Date(lastBackupAt.value).getTime();
        return Math.floor(diff / 86400000);
    });

    const checkBackupReminder = () => {
        if (!autoBackupEnabled.value || !user.value) {
            showBackupReminder.value = false;
            return;
        }
        const days = daysSinceBackup.value;
        showBackupReminder.value = (days === null) || (days >= autoBackupIntervalDays.value);
    };

    const markBackupDone = async () => {
        const now = new Date().toISOString();
        lastBackupAt.value = now;
        try { localStorage.setItem('lastBackupAt', now); } catch (e) { /* 忽略 */ }
        showBackupReminder.value = false;
        if (user.value) {
            // 存雲端，換裝置時才知道上次備份是什麼時候
            db.collection('users').doc(user.value.uid).collection('settings').doc('config')
                .set({ lastBackupAt: now }, { merge: true })
                .catch((e) => console.warn('[備份] 寫入備份時間失敗', e));
        }
    };

    const loadBackupState = async (uid) => {
        try {
            const doc = await db.collection('users').doc(uid).collection('settings').doc('config').get();
            const remote = doc.exists ? doc.data().lastBackupAt : null;
            // 本機與雲端取比較新的那個（可能在別台電腦備份過）
            if (remote && (!lastBackupAt.value || new Date(remote) > new Date(lastBackupAt.value))) {
                lastBackupAt.value = remote;
                try { localStorage.setItem('lastBackupAt', remote); } catch (e) { /* 忽略 */ }
            }
        } catch (e) {
            console.warn('[備份] 讀取上次備份時間失敗', e);
        }
        checkBackupReminder();
    };

    const dismissBackupReminder = () => { showBackupReminder.value = false; };

    // --- Google Drive 輔助 ---
    const getDriveAccessToken = async () => {
        const provider = new firebase.auth.GoogleAuthProvider();
        provider.addScope(DRIVE_SCOPE);
        const result = await auth.signInWithPopup(provider);
        return result.credential.accessToken;
    };

    const loadGapi = () => new Promise((resolve, reject) => {
        if (typeof gapi === 'undefined') return reject(new Error('Google API 未載入'));
        gapi.load('picker', { callback: resolve, onerror: reject });
    });

    // --- 單一來源：建立與還原 JSON 備份 ---
    const buildBackupPayload = async (uid) => {
        const userRef = db.collection('users').doc(uid);
        const colPromises = BACKUP_COLLECTIONS.map((col) => {
            const q = col.orderBy ? userRef.collection(col.collection).orderBy(col.orderBy) : userRef.collection(col.collection);
            return q.get();
        });
        const [colSnaps, cashDoc, futuresMarginDoc, settingsConfigDoc] = await Promise.all([
            Promise.all(colPromises),
            userRef.collection('portfolio').doc('cash').get(),
            userRef.collection('portfolio').doc('futures_margin').get(),
            userRef.collection('settings').doc('config').get()
        ]);

        const payload = {
            _meta: {
                schemaVersion: BACKUP_SCHEMA_VERSION,
                exportedAt: new Date().toISOString(),
                appVersion: stockChangelog[0]?.version || ''
            }
        };

        BACKUP_COLLECTIONS.forEach((col, idx) => {
            const snap = colSnaps[idx];
            payload[col.key] = col.idField === 'id'
                ? snap.docs.map((d) => ({ id: d.id, ...d.data() }))
                : snap.docs.map((d) => d.data());
        });

        payload.cash = cashDoc.exists ? cashDoc.data() : { twd: 0, usd: 0, loan: 0 };
        payload.futures_margin = futuresMarginDoc.exists ? futuresMarginDoc.data() : { twd: 0, usd: 0 };
        payload.futures_fees = normalizeFuturesFeeMap(settingsConfigDoc.exists ? settingsConfigDoc.data().futuresFees : null);
        return payload;
    };

    const restoreBackupPayload = async (uid, json) => {
        const userRef = db.collection('users').doc(uid);
        const makeTimestamp = (s, ns) => new firebase.firestore.Timestamp(s, ns);

        for (const col of BACKUP_COLLECTIONS) {
            const dataArr = json[col.key];
            if (!Array.isArray(dataArr) || dataArr.length === 0) continue;
            const colRef = userRef.collection(col.collection);
            for (let i = 0; i < dataArr.length; i += BATCH_LIMIT) {
                const chunk = dataArr.slice(i, i + BATCH_LIMIT);
                const batch = db.batch();
                chunk.forEach((item) => {
                    if (!item || typeof item !== 'object') return;
                    const docId = item[col.idField];
                    if (!docId) return;
                    const rawData = col.idField === 'id'
                        ? (() => { const { id, ...rest } = item; return rest; })()
                        : item;
                    const revived = reviveFirestoreTimestamps(rawData, makeTimestamp);
                    batch.set(colRef.doc(String(docId)), revived, { merge: true });
                });
                await batch.commit();
            }
        }

        if (json.cash && typeof json.cash === 'object') {
            await userRef.collection('portfolio').doc('cash')
                .set(reviveFirestoreTimestamps(json.cash, makeTimestamp), { merge: true });
        }
        if (json.futures_margin && typeof json.futures_margin === 'object') {
            await userRef.collection('portfolio').doc('futures_margin')
                .set(reviveFirestoreTimestamps(json.futures_margin, makeTimestamp), { merge: true });
        }
        if (json.futures_fees && typeof json.futures_fees === 'object') {
            await userRef.collection('settings').doc('config')
                .set({ futuresFees: normalizeFuturesFeeMap(json.futures_fees) }, { merge: true });
        }
    };

    // --- Google Drive 備份與還原 ---
    const exportDataToDrive = async () => {
        if (!user.value || driveLoading.value) return;
        driveLoading.value = true;
        try {
            const accessToken = await getDriveAccessToken();
            const obj = await buildBackupPayload(user.value.uid);
            const fileName = `${BACKUP_FILENAME_PREFIX}_${getLocalDate()}.json`;
            const jsonStr = JSON.stringify(obj, null, 2);
            const metadata = { name: fileName, mimeType: 'application/json' };
            const form = new FormData();
            form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
            form.append('file', new Blob([jsonStr], { type: 'application/json' }));
            const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
                method: 'POST',
                headers: { Authorization: `Bearer ${accessToken}` },
                body: form
            });
            if (!res.ok) throw new Error(`Drive 上傳失敗：${res.status}`);
            await markBackupDone();
            toastOk(`備份成功，已存至 Google 雲端硬碟：${fileName}`);
        } catch (err) {
            console.error('[Drive Backup]', err);
            toastErr('備份失敗：' + err.message);
        } finally {
            driveLoading.value = false;
        }
    };

    const importFromDrive = async () => {
        if (!user.value || driveLoading.value) return;
        driveLoading.value = true;
        try {
            const accessToken = await getDriveAccessToken();
            await loadGapi();
            await new Promise((resolve) => {
                const picker = new google.picker.PickerBuilder()
                    .setOAuthToken(accessToken)
                    .setDeveloperKey(firebaseConfig.apiKey)
                    .addView(
                        new google.picker.DocsView()
                            .setMimeTypes('application/json')
                            // 同時搜到新版 portfolio_BACKUP_* 與舊版手動上傳的 portfolio_FULL_BACKUP_*
                            .setQuery('portfolio_')
                    )
                    .setTitle('選取備份檔案')
                    .setCallback(async (data) => {
                        if (data.action === google.picker.Action.CANCEL) {
                            driveLoading.value = false;
                            return resolve();
                        }
                        if (data.action !== google.picker.Action.PICKED) return;
                        try {
                            const fileId = data.docs[0].id;
                            const res = await fetch(
                                `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
                                { headers: { Authorization: `Bearer ${accessToken}` } }
                            );
                            if (!res.ok) throw new Error(`下載失敗：${res.status}`);
                            const json = await res.json();
                            const summary = summarizeBackupPayload(json);
                            if (!summary.valid) {
                                toastErr('備份檔案格式無效：找不到可識別的資料欄位');
                                driveLoading.value = false;
                                return resolve();
                            }
                            if (!confirm(formatBackupConfirmMessage(json))) {
                                driveLoading.value = false;
                                return resolve();
                            }
                            loadingTarget.value = 'import';
                            await restoreBackupPayload(user.value.uid, json);
                            alert('還原成功！頁面將重新整理。');
                            location.reload();
                        } catch (e) {
                            console.error('[Drive Import]', e);
                            toastErr('還原失敗：' + e.message);
                            loadingTarget.value = null;
                            driveLoading.value = false;
                        }
                        resolve();
                    })
                    .build();
                picker.setVisible(true);
            });
        } catch (err) {
            console.error('[Drive Import]', err);
            toastErr('Drive 匯入失敗：' + err.message);
            driveLoading.value = false;
        }
    };

    // --- 本機 JSON 匯出／匯入 ---
    const exportData = async () => {
        if (!user.value) return;
        try {
            const obj = await buildBackupPayload(user.value.uid);
            const jsonStr = JSON.stringify(obj, null, 2);
            // 改用 Blob + ObjectURL，避免歷史紀錄變大後超過 data: URI 長度上限
            const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `${BACKUP_FILENAME_PREFIX}_${getLocalDate()}.json`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            await markBackupDone();
        } catch (err) {
            console.error('[Export JSON]', err);
            toastErr('備份匯出失敗：' + err.message);
        }
    };

    const triggerImport = () => {
        if (fileInput.value) fileInput.value.click();
    };

    const handleImport = async (event) => {
        const file = event.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = async (e) => {
            try {
                const json = JSON.parse(e.target.result);
                const summary = summarizeBackupPayload(json);
                if (!summary.valid) {
                    toastErr('備份檔案格式無效：找不到可識別的資料欄位');
                    event.target.value = '';
                    return;
                }
                if (!confirm(formatBackupConfirmMessage(json))) {
                    event.target.value = '';
                    return;
                }
                loadingTarget.value = 'import';
                await restoreBackupPayload(user.value.uid, json);
                alert('還原成功！頁面將重新整理。');
                location.reload();
            } catch (err) {
                console.error(err);
                toastErr('還原失敗：檔案格式錯誤或網路問題');
                loadingTarget.value = null;
                event.target.value = '';
            }
        };
        reader.readAsText(file);
    };

    // --- Excel 匯出 ---
    const exportSimplifiedPortfolio = () => {
        if (!user.value) return;
        if (typeof XLSX === 'undefined') {
            toastErr('Excel 元件載入失敗，請檢查網路連線');
            return;
        }
        const twHoldings = twStockList.value.filter((s) => s.shares > 0);
        const usHoldings = usStockList.value.filter((s) => s.shares > 0);
        const maxLen = Math.max(twHoldings.length, usHoldings.length);
        const data = [['台股代號', '股數', '美股代號', '股數']];
        for (let i = 0; i < maxLen; i++) {
            const tw = twHoldings[i] || {};
            const us = usHoldings[i] || {};
            data.push([
                tw.symbol || '',
                tw.shares !== undefined && tw.shares !== null ? tw.shares : '',
                us.symbol || '',
                us.shares !== undefined && us.shares !== null ? us.shares : ''
            ]);
        }
        const wb = XLSX.utils.book_new();
        const ws = XLSX.utils.aoa_to_sheet(data);
        XLSX.utils.book_append_sheet(wb, ws, '持股清單 Portfolio');
        XLSX.writeFile(wb, `Portfolio_Simplified_${getLocalDate()}.xlsx`);
    };

    const exportToExcel = async () => {
        if (!user.value) return;
        if (typeof XLSX === 'undefined') {
            toastErr('Excel 元件載入失敗，請檢查網路連線');
            return;
        }
        try {
            const userRef = db.collection('users').doc(user.value.uid);
            const [
                sSnap, tSnap, hSnap, rSnap, dSnap, lSnap, nSnap, reSnap, fpSnap, ftSnap, fSnap
            ] = await Promise.all([
                userRef.collection('stocks').get(),
                userRef.collection('transactions').orderBy('date', 'desc').get(),
                userRef.collection('history').orderBy('date', 'desc').get(),
                userRef.collection('realized_gains').orderBy('date', 'desc').get(),
                userRef.collection('dividends').orderBy('date', 'desc').get(),
                userRef.collection('loans').get(),
                userRef.collection('notes').get(),
                userRef.collection('real_estate').get(),
                userRef.collection('futures_positions').get(),
                userRef.collection('futures_transactions').orderBy('date', 'desc').get(),
                userRef.collection('funds').get()
            ]);

            const sheets = buildExcelSheetsData({
                summary: {
                    exchangeRate: exchangeRate.value,
                    grandTotalValue: grandTotalValue.value,
                    grandTotalAssets: grandTotalAssets.value,
                    twValue: twStats.value.value,
                    usValue: usStats.value.value,
                    futuresEquity: futuresEquity.value,
                    fundsValue: mutualFundTotalValue.value,
                    realEstateValue: realEstateTotalMarket.value,
                    twCash: cashData.value.twd,
                    usCash: cashData.value.usd,
                    totalLoan: totalLoanBalance.value,
                    grandTotalPnL: grandTotalPnL.value
                },
                stocks: sSnap.docs.map((d) => d.data()),
                transactions: tSnap.docs.map((d) => d.data()),
                history: hSnap.docs.map((d) => d.data()),
                realized: rSnap.docs.map((d) => d.data()),
                dividends: dSnap.docs.map((d) => d.data()),
                loans: lSnap.docs.map((d) => d.data()),
                notes: nSnap.docs.map((d) => d.data()),
                realEstate: reSnap.docs.map((d) => d.data()),
                futuresPositions: fpSnap.docs.map((d) => d.data()),
                futuresTransactions: ftSnap.docs.map((d) => d.data()),
                funds: fSnap.docs.map((d) => d.data()),
                getTypeName,
                getFuturesDisplayName,
                rolloverCostOf
            });

            const wb = XLSX.utils.book_new();
            sheets.forEach((sheet) => {
                const ws = sheet.kind === 'aoa'
                    ? XLSX.utils.aoa_to_sheet(sheet.data)
                    : XLSX.utils.json_to_sheet(sheet.data);
                XLSX.utils.book_append_sheet(wb, ws, sheet.name);
            });
            XLSX.writeFile(wb, `Portfolio_FULL_Export_${getLocalDate()}.xlsx`);
        } catch (err) {
            console.error('[Export Excel]', err);
            toastErr('Excel 匯出失敗：' + err.message);
        }
    };

    // --- 清除所有資料 ---
    const clearAllUserData = async () => {
        if (!user.value) return;
        if (!confirm('⚠️ 嚴重警告\n\n您確定要「永久刪除」此帳號下的所有資產資料嗎？\n\n此操作將清空：\n- 所有庫存、交易、期貨、基金與不動產紀錄\n- 歷史淨值與股息\n- 筆記與借款設定\n\n資料一旦刪除將「無法復原」！')) return;
        const input = prompt('請輸入 "DELETE" (全大寫) 以確認刪除操作：');
        if (input !== 'DELETE') return alert('驗證碼錯誤，已取消刪除。');
        isLoading.value = true;
        const userRef = db.collection('users').doc(user.value.uid);
        try {
            for (const col of BACKUP_COLLECTIONS) {
                const snapshot = await userRef.collection(col.collection).get();
                if (snapshot.empty) continue;
                const docs = snapshot.docs;
                for (let i = 0; i < docs.length; i += BATCH_LIMIT) {
                    const batch = db.batch();
                    docs.slice(i, i + BATCH_LIMIT).forEach((doc) => batch.delete(doc.ref));
                    await batch.commit();
                }
            }
            await userRef.collection('portfolio').doc('cash').delete();
            await userRef.collection('portfolio').doc('futures_margin').delete();
            await userRef.collection('settings').doc('config').set(
                { futuresFees: firebase.firestore.FieldValue.delete() },
                { merge: true }
            );
            alert('所有資料已成功清除，系統將自動登出。');
            logout();
        } catch (err) {
            console.error(err);
            toastErr('刪除失敗，請稍後再試：' + err.message);
        } finally {
            isLoading.value = false;
        }
    };

    return {
        driveLoading,
        fileInput,
        daysSinceBackup,
        checkBackupReminder,
        markBackupDone,
        loadBackupState,
        dismissBackupReminder,
        exportData,
        exportDataToDrive,
        importFromDrive,
        exportSimplifiedPortfolio,
        exportToExcel,
        triggerImport,
        handleImport,
        clearAllUserData
    };
}
