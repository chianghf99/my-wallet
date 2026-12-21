// js/utils/backup.js 的回歸測試
//
// 守的是：
//   1. BACKUP_COLLECTIONS 單一來源完整性（11 個集合、無重複、history 以 date 為鍵）。
//   2. reviveFirestoreTimestamps 精準還原 { seconds, nanoseconds } / { _seconds, _nanoseconds }，
//      不 mutate 原物件、不誤轉非 Timestamp 物件。
//   3. summarizeBackupPayload / formatBackupConfirmMessage 支援 v2 _meta 與舊版格式，擋下無效 JSON。
//   4. buildExcelSheetsData 補齊期貨部位、期貨紀錄（含轉倉價差）、共同基金、房地產與單價欄位。
//
// 執行：node scripts/test-backup.mjs

import {
    BACKUP_SCHEMA_VERSION,
    BACKUP_COLLECTIONS,
    isSerializedTimestamp,
    reviveFirestoreTimestamps,
    summarizeBackupPayload,
    formatBackupConfirmMessage,
    buildExcelSheetsData
} from '../js/utils/backup.js';
import { getTypeName, getFuturesDisplayName } from '../js/utils/format.js';
import { rolloverCostOf } from '../js/utils/futures.js';

let failures = 0;
const expect = (name, got, want) => {
    const g = JSON.stringify(got), w = JSON.stringify(want);
    if (g !== w) {
        failures++;
        console.log(`❌ ${name}\n   得到 ${g}\n   期望 ${w}`);
    } else {
        console.log(`✅ ${name}`);
    }
};

// --- 1. BACKUP_COLLECTIONS ---
expect('BACKUP_COLLECTIONS 共 11 個集合', BACKUP_COLLECTIONS.length, 11);
expect('BACKUP_COLLECTIONS key 無重複',
    new Set(BACKUP_COLLECTIONS.map((c) => c.key)).size, BACKUP_COLLECTIONS.length);
expect('BACKUP_COLLECTIONS collection 名稱無重複',
    new Set(BACKUP_COLLECTIONS.map((c) => c.collection)).size, BACKUP_COLLECTIONS.length);
expect('history idField 為 date',
    BACKUP_COLLECTIONS.find((c) => c.key === 'history')?.idField, 'date');

// --- 2. reviveFirestoreTimestamps ---
const makeTs = (s, ns) => ({ __ts: true, s, ns });

expect('辨識標準 {seconds, nanoseconds}',
    isSerializedTimestamp({ seconds: 1700000000, nanoseconds: 123 }), true);
expect('辨識底線版 {_seconds, _nanoseconds}',
    isSerializedTimestamp({ _seconds: 1700000000, _nanoseconds: 0 }), true);
expect('接受負 seconds（1970 之前）',
    isSerializedTimestamp({ seconds: -100, nanoseconds: 0 }), true);
expect('拒絕多餘欄位',
    isSerializedTimestamp({ seconds: 1, nanoseconds: 0, extra: 1 }), false);
expect('拒絕非整數',
    isSerializedTimestamp({ seconds: 1.5, nanoseconds: 0 }), false);
expect('拒絕負 nanoseconds',
    isSerializedTimestamp({ seconds: 1, nanoseconds: -1 }), false);
expect('拒絕超界 nanoseconds (>= 1e9)',
    isSerializedTimestamp({ seconds: 1, nanoseconds: 1000000000 }), false);
expect('拒絕 null 與純量與陣列',
    [isSerializedTimestamp(null), isSerializedTimestamp('str'), isSerializedTimestamp(123), isSerializedTimestamp([])],
    [false, false, false, false]);

const rawNested = {
    name: 'test',
    ts1: { seconds: 100, nanoseconds: 20 },
    ts2: { _seconds: 200, _nanoseconds: 30 },
    arr: [{ created: { seconds: 300, nanoseconds: 0 } }, 'keep', null],
    notTs: { seconds: 1, nanoseconds: 0, note: 'keep' }
};
const revived = reviveFirestoreTimestamps(rawNested, makeTs);
expect('巢狀物件與陣列 Timestamp 正確還原', revived, {
    name: 'test',
    ts1: { __ts: true, s: 100, ns: 20 },
    ts2: { __ts: true, s: 200, ns: 30 },
    arr: [{ created: { __ts: true, s: 300, ns: 0 } }, 'keep', null],
    notTs: { seconds: 1, nanoseconds: 0, note: 'keep' }
});
expect('不 mutate 原始物件', rawNested.ts1.__ts, undefined);
expect('未提供 makeTimestamp 時原樣回傳',
    reviveFirestoreTimestamps(rawNested.ts1, null), rawNested.ts1);

// --- 3. summarizeBackupPayload & formatBackupConfirmMessage ---
const v2Payload = {
    _meta: { schemaVersion: BACKUP_SCHEMA_VERSION, exportedAt: '2026-12-22T01:02:03.000Z', appVersion: 'v6.7.0' },
    stocks: [{ id: 's1' }, { id: 's2' }],
    funds: [{ id: 'f1' }],
    cash: { twd: 100, usd: 10 },
    futures_margin: { twd: 50, usd: 0 },
    futures_fees: { TX: 1 }
};
const s2 = summarizeBackupPayload(v2Payload);
expect('v2 payload valid 與筆數正確',
    { valid: s2.valid, totalDocs: s2.totalDocs, stocks: s2.counts.stocks, funds: s2.counts.funds, hasCash: s2.hasCash, hasFuturesMargin: s2.hasFuturesMargin, hasFuturesFees: s2.hasFuturesFees },
    { valid: true, totalDocs: 3, stocks: 2, funds: 1, hasCash: true, hasFuturesMargin: true, hasFuturesFees: true });

const msgV2 = formatBackupConfirmMessage(v2Payload);
expect('v2 確認訊息包含時間、版本與集合摘要',
    msgV2.includes('2026-12-22 01:02:03') && msgV2.includes('v6.7.0') && msgV2.includes('schema v2') && msgV2.includes('庫存 2 筆') && msgV2.includes('基金 1 筆') && msgV2.includes('期貨手續費設定'),
    true);

const legacyPayload = { stocks: [{ id: 's1' }] };
const msgLegacy = formatBackupConfirmMessage(legacyPayload);
expect('舊版備份仍為 valid 並提示舊版格式',
    summarizeBackupPayload(legacyPayload).valid && msgLegacy.includes('舊版備份'),
    true);

expect('無效 JSON 物件回傳 valid: false',
    [summarizeBackupPayload(null).valid, summarizeBackupPayload([]).valid, summarizeBackupPayload({ foo: 1 }).valid],
    [false, false, false]);

// --- 4. buildExcelSheetsData ---
const sheets = buildExcelSheetsData({
    summary: {
        exchangeRate: 30,
        grandTotalValue: 1000,
        grandTotalAssets: 1200,
        twValue: 300,
        usValue: 10,
        futuresEquity: 150,
        fundsValue: 200,
        realEstateValue: 250,
        twCash: 50,
        usCash: 2,
        totalLoan: 200,
        grandTotalPnL: 80
    },
    stocks: [{ symbol: '2330', name: '台積電', currency: 'TWD', shares: 10, avgCost: 100, currentPrice: 120 }],
    transactions: [{ date: '2026-12-22', type: 'fund_buy', symbol: 'A05199', name: '測試基金', shares: 2, price: 50, totalAmount: 100, currency: 'TWD', memo: '' }],
    history: [{ date: '2026-12-22', totalVal: 1000, loan: 200, twVal: 300, usVal: 10, futures: 150, funds: 200, realEstateVal: 250, twCash: 50, usCash: 2 }],
    futuresPositions: [{ symbol: 'MTX', direction: 'short', contracts: 2, entryPrice: 20000, currentPrice: 19900, multiplier: 50, expiry: '2027-01', currency: 'TWD', note: 'hedge' }],
    futuresTransactions: [
        { date: '2026-12-20', type: 'rollover', symbol: 'MTX', direction: 'long', contracts: 1, closePrice: 20000, openPrice: 20010, multiplier: 50, fee: 10, nearMonthPnL: 300, rollSpread: 500, currency: 'TWD', note: '' }
    ],
    funds: [{ name: '測試基金', cnyesId: 'A05199', currency: 'TWD', units: 2, nav: 55, navDate: '2026-12-21', costBasis: 100, currentValue: 110, note: '' }],
    getTypeName,
    getFuturesDisplayName,
    rolloverCostOf
});

expect('Excel 共產生 12 張工作表', sheets.length, 12);

const summarySheet = sheets.find((s) => s.name === '總覽 Summary').data;
expect('總覽 Summary 含期貨權益、共同基金、房地產市值',
    ['期貨權益', '共同基金', '房地產市值'].every((label) => summarySheet.some((row) => row[0] === label)),
    true);

const txSheet = sheets.find((s) => s.name === '交易紀錄 Transactions').data;
expect('交易紀錄包含 fund_buy 類別與單價欄',
    { type: txSheet[0].類別, price: txSheet[0].單價, units: txSheet[0]['股數/單位'] },
    { type: '基金申購', price: 50, units: 2 });

const histSheet = sheets.find((s) => s.name === '歷史淨值 History').data;
expect('歷史淨值含期貨權益、共同基金、房地產（相容 realEstateVal）',
    { futures: histSheet[0].期貨權益, funds: histSheet[0].共同基金, re: histSheet[0].房地產 },
    { futures: 150, funds: 200, re: 250 });

const futPosSheet = sheets.find((s) => s.name === '期貨部位 Futures').data;
expect('期貨部位欄位與方向轉換正確',
    { name: futPosSheet[0].名稱, dir: futPosSheet[0].方向, expiry: futPosSheet[0].結算日 },
    { name: '小台指', dir: '空', expiry: '2027-01' });

const futTxSheet = sheets.find((s) => s.name === '期貨紀錄 FuturesTx').data;
expect('期貨紀錄展期損益與轉倉價差正確',
    { type: futTxSheet[0].類別, pnl: futTxSheet[0].已實現損益, spread: futTxSheet[0].轉倉價差 },
    { type: '展期', pnl: 300, spread: 500 });

const fundSheet = sheets.find((s) => s.name === '共同基金 Funds').data;
expect('共同基金未實現損益計算正確',
    { code: fundSheet[0].代碼, pnl: fundSheet[0].未實現損益 },
    { code: 'A05199', pnl: 10 });

console.log(failures === 0 ? '\n✅ 全部通過' : `\n❌ 有 ${failures} 項失敗`);
if (failures > 0 && typeof process !== 'undefined' && process.exit) process.exit(1);
