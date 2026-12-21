// js/utils/backup.js
// 備份／還原／Excel 匯出共用純函式（零瀏覽器與 Firebase 全域依賴，Node 可直接測試）

export const BACKUP_SCHEMA_VERSION = 2;
export const BACKUP_FILENAME_PREFIX = 'portfolio_BACKUP';

// 單一來源：本機備份、Google Drive 備份、還原與清除資料一律共用這份清單，
// 避免未來新增集合時又漏掉其中一處（過去曾因此漏備份期貨與基金）。
export const BACKUP_COLLECTIONS = [
    { key: 'stocks', collection: 'stocks', idField: 'id', label: '庫存' },
    { key: 'transactions', collection: 'transactions', idField: 'id', label: '交易' },
    { key: 'realized', collection: 'realized_gains', idField: 'id', label: '已實現' },
    { key: 'dividends', collection: 'dividends', idField: 'id', label: '股息' },
    { key: 'history', collection: 'history', idField: 'date', orderBy: 'date', label: '歷史淨值' },
    { key: 'notes', collection: 'notes', idField: 'id', label: '筆記' },
    { key: 'loans', collection: 'loans', idField: 'id', label: '借款' },
    { key: 'real_estate', collection: 'real_estate', idField: 'id', label: '不動產' },
    { key: 'futures_positions', collection: 'futures_positions', idField: 'id', label: '期貨部位' },
    { key: 'futures_transactions', collection: 'futures_transactions', idField: 'id', label: '期貨紀錄' },
    { key: 'funds', collection: 'funds', idField: 'id', label: '基金' }
];

const SINGLETON_KEYS = ['cash', 'futures_margin', 'futures_fees'];

const isPlainObject = (val) => {
    if (typeof val !== 'object' || val === null || Array.isArray(val)) return false;
    const proto = Object.getPrototypeOf(val);
    return proto === Object.prototype || proto === null;
};

/**
 * 判斷物件是否為 JSON 序列化後的 Firestore Timestamp。
 * 僅接受純物件且鍵集合恰為 {seconds, nanoseconds} 或 {_seconds, _nanoseconds}，
 * 兩者皆為整數且 0 <= nanoseconds < 1e9。
 */
export const isSerializedTimestamp = (obj) => {
    if (!isPlainObject(obj)) return false;
    const keys = Object.keys(obj);
    if (keys.length !== 2) return false;
    let s, ns;
    if (Object.prototype.hasOwnProperty.call(obj, 'seconds') && Object.prototype.hasOwnProperty.call(obj, 'nanoseconds')) {
        s = obj.seconds;
        ns = obj.nanoseconds;
    } else if (Object.prototype.hasOwnProperty.call(obj, '_seconds') && Object.prototype.hasOwnProperty.call(obj, '_nanoseconds')) {
        s = obj._seconds;
        ns = obj._nanoseconds;
    } else {
        return false;
    }
    return Number.isInteger(s) && Number.isInteger(ns) && ns >= 0 && ns < 1e9;
};

/**
 * 遞迴將 JSON 序列化後的 Firestore Timestamp 還原為真正的 Timestamp 實例。
 * 不會 mutate 原始輸入；若未提供 makeTimestamp 函式，則原樣回傳。
 */
export const reviveFirestoreTimestamps = (value, makeTimestamp) => {
    if (typeof makeTimestamp !== 'function') return value;
    if (Array.isArray(value)) {
        return value.map((item) => reviveFirestoreTimestamps(item, makeTimestamp));
    }
    if (!isPlainObject(value)) return value;
    if (isSerializedTimestamp(value)) {
        const s = Object.prototype.hasOwnProperty.call(value, 'seconds') ? value.seconds : value._seconds;
        const ns = Object.prototype.hasOwnProperty.call(value, 'nanoseconds') ? value.nanoseconds : value._nanoseconds;
        return makeTimestamp(s, ns);
    }
    const out = {};
    for (const key of Object.keys(value)) {
        out[key] = reviveFirestoreTimestamps(value[key], makeTimestamp);
    }
    return out;
};

/**
 * 驗證並統計備份 JSON 的內容摘要。
 */
export const summarizeBackupPayload = (json) => {
    const empty = {
        valid: false,
        exportedAt: null,
        appVersion: null,
        schemaVersion: null,
        counts: {},
        totalDocs: 0,
        hasCash: false,
        hasFuturesMargin: false,
        hasFuturesFees: false
    };
    if (!isPlainObject(json)) return empty;

    const recognizedKeys = [...BACKUP_COLLECTIONS.map((c) => c.key), ...SINGLETON_KEYS];
    const hasRecognized = recognizedKeys.some((k) => Object.prototype.hasOwnProperty.call(json, k));
    if (!hasRecognized) return empty;

    const counts = {};
    let totalDocs = 0;
    for (const col of BACKUP_COLLECTIONS) {
        const arr = Array.isArray(json[col.key]) ? json[col.key] : [];
        counts[col.key] = arr.length;
        totalDocs += arr.length;
    }

    const meta = isPlainObject(json._meta) ? json._meta : null;
    return {
        valid: true,
        exportedAt: meta && typeof meta.exportedAt === 'string' ? meta.exportedAt : null,
        appVersion: meta && typeof meta.appVersion === 'string' ? meta.appVersion : null,
        schemaVersion: meta && typeof meta.schemaVersion === 'number' ? meta.schemaVersion : null,
        counts,
        totalDocs,
        hasCash: isPlainObject(json.cash),
        hasFuturesMargin: isPlainObject(json.futures_margin),
        hasFuturesFees: isPlainObject(json.futures_fees)
    };
};

/**
 * 產生還原前的確認對話框文字（含版本、時間與各類筆數預覽）。
 */
export const formatBackupConfirmMessage = (json) => {
    const info = summarizeBackupPayload(json);
    const lines = [
        '警告：這將使用備份檔案中的資料更新您的資產紀錄。',
        '若 ID 相同將覆蓋舊資料，ID 不同則新增。',
        ''
    ];

    if (info.exportedAt || info.appVersion || info.schemaVersion) {
        const verPart = info.appVersion ? `${info.appVersion}` : '未知版本';
        const schemaPart = info.schemaVersion ? `schema v${info.schemaVersion}` : '';
        const metaVer = [verPart, schemaPart].filter(Boolean).join(' / ');
        const timeText = info.exportedAt ? info.exportedAt.replace('T', ' ').slice(0, 19) : '未知時間';
        lines.push(`備份時間：${timeText}（${metaVer}）`);
    } else {
        lines.push('備份格式：舊版備份（無 _meta 資訊）');
    }

    const nonEmptyParts = BACKUP_COLLECTIONS
        .filter((col) => (info.counts[col.key] || 0) > 0)
        .map((col) => `${col.label} ${info.counts[col.key]} 筆`);
    lines.push(nonEmptyParts.length > 0
        ? `資料筆數（共 ${info.totalDocs} 筆）：${nonEmptyParts.join('、')}`
        : '資料筆數：0 筆');

    const extraFlags = [];
    if (info.hasCash) extraFlags.push('活存');
    if (info.hasFuturesMargin) extraFlags.push('期貨保證金');
    if (info.hasFuturesFees) extraFlags.push('期貨手續費設定');
    if (extraFlags.length > 0) {
        lines.push(`包含設定：${extraFlags.join('、')}`);
    }

    lines.push('');
    lines.push('確定要執行還原嗎？');
    return lines.join('\n');
};

const FUTURES_TX_TYPE_LABEL = {
    open: '建倉',
    close: '平倉',
    rollover: '展期',
    deposit: '保證金入金',
    withdraw: '保證金出金'
};

/**
 * 組成 Excel 完整備份的 12 張工作表資料結構（純函式，不依賴 XLSX）。
 */
export const buildExcelSheetsData = ({
    summary = {},
    stocks = [],
    transactions = [],
    history = [],
    realized = [],
    dividends = [],
    loans = [],
    notes = [],
    realEstate = [],
    futuresPositions = [],
    futuresTransactions = [],
    funds = [],
    getTypeName = (t) => t,
    getFuturesDisplayName = (s) => s,
    rolloverCostOf = () => null
} = {}) => {
    const rate = Number(summary.exchangeRate) > 0 ? Number(summary.exchangeRate) : 1;
    const n = (v) => Number(v) || 0;

    const grandTotalValue = n(summary.grandTotalValue);
    const grandTotalAssets = n(summary.grandTotalAssets);
    const twValue = n(summary.twValue);
    const usValue = n(summary.usValue);
    const futuresEquity = n(summary.futuresEquity);
    const fundsValue = n(summary.fundsValue);
    const realEstateValue = n(summary.realEstateValue);
    const twCash = n(summary.twCash);
    const usCash = n(summary.usCash);
    const totalLoan = n(summary.totalLoan);
    const grandTotalPnL = n(summary.grandTotalPnL);

    const summaryData = [
        ['項目', '金額 (TWD)', '金額 (USD)'],
        ['總淨資產 (Net Worth)', grandTotalValue, grandTotalValue / rate],
        ['總資產 (Total Assets)', grandTotalAssets, grandTotalAssets / rate],
        ['台股部位', twValue, twValue / rate],
        ['美股部位', usValue * rate, usValue],
        ['期貨權益', futuresEquity, futuresEquity / rate],
        ['共同基金', fundsValue, fundsValue / rate],
        ['房地產市值', realEstateValue, realEstateValue / rate],
        ['台幣現金', twCash, twCash / rate],
        ['美金現金', usCash * rate, usCash],
        ['總負債 (Loans)', totalLoan, totalLoan / rate],
        ['未實現損益', grandTotalPnL, grandTotalPnL / rate],
        ['匯率 (USD/TWD)', rate, '']
    ];

    const stockRows = stocks.map((s) => ({
        代號: s.symbol,
        名稱: s.name,
        幣別: s.currency,
        股數: s.shares,
        平均成本: s.avgCost,
        現價: s.currentPrice,
        市值: n(s.shares) * n(s.currentPrice),
        損益: (n(s.currentPrice) - n(s.avgCost)) * n(s.shares)
    }));

    const txRows = transactions.map((t) => ({
        日期: t.date,
        類別: getTypeName(t.type),
        代號: t.symbol,
        名稱: t.name,
        '股數/單位': t.shares,
        單價: t.price ?? '',
        總金額: t.totalAmount,
        幣別: t.currency,
        備註: t.memo || ''
    }));

    const historyRows = history.map((h) => ({
        日期: h.date,
        淨資產: h.totalVal,
        總資產: n(h.totalVal) + n(h.loan),
        負債: n(h.loan),
        台股: n(h.twVal),
        美股USD: n(h.usVal),
        期貨權益: n(h.futures),
        共同基金: n(h.funds),
        房地產: n(h.realestate ?? h.realEstateVal),
        台幣現金: n(h.twCash),
        美金現金: n(h.usCash)
    }));

    const futuresPosRows = futuresPositions.map((p) => ({
        代號: p.symbol,
        名稱: getFuturesDisplayName(p.symbol) || p.name || p.symbol,
        方向: (p.direction || p.side) === 'short' ? '空' : '多',
        口數: p.contracts,
        均價: p.entryPrice ?? '',
        現價: p.currentPrice ?? '',
        每點價值: p.multiplier ?? '',
        結算日: p.expiry || p.settlementDate || '',
        幣別: p.currency,
        備註: p.note || ''
    }));

    const futuresTxRows = futuresTransactions.map((t) => {
        const realizedPnl = t.type === 'close'
            ? (t.pnl ?? '')
            : (t.type === 'rollover' ? (t.nearMonthPnL ?? '') : '');
        const spreadCost = t.type === 'rollover'
            ? (rolloverCostOf(t)?.spreadCost ?? '')
            : '';
        return {
            日期: t.date,
            類別: FUTURES_TX_TYPE_LABEL[t.type] || t.type,
            代號: t.symbol || '',
            口數: t.contracts ?? '',
            價格: t.price ?? t.closePrice ?? t.openPrice ?? t.amount ?? '',
            手續費: t.fee ?? '',
            已實現損益: realizedPnl,
            轉倉價差: spreadCost,
            幣別: t.currency || '',
            備註: t.note || ''
        };
    });

    const fundRows = funds.map((f) => ({
        名稱: f.name || '',
        代碼: f.cnyesId || '',
        幣別: f.currency || 'TWD',
        持有單位數: f.units ?? '',
        最新淨值: f.nav ?? '',
        淨值日期: f.navDate || '',
        投入成本: n(f.costBasis),
        目前市值: n(f.currentValue),
        未實現損益: n(f.currentValue) - n(f.costBasis),
        備註: f.note || ''
    }));

    return [
        { name: '總覽 Summary', kind: 'aoa', data: summaryData },
        { name: '庫存 Stocks', kind: 'json', data: stockRows },
        { name: '交易紀錄 Transactions', kind: 'json', data: txRows },
        { name: '歷史淨值 History', kind: 'json', data: historyRows },
        { name: '期貨部位 Futures', kind: 'json', data: futuresPosRows },
        { name: '期貨紀錄 FuturesTx', kind: 'json', data: futuresTxRows },
        { name: '共同基金 Funds', kind: 'json', data: fundRows },
        { name: '已實現損益 Realized', kind: 'json', data: realized },
        { name: '股息 Dividends', kind: 'json', data: dividends },
        { name: '借款 Loans', kind: 'json', data: loans },
        { name: '筆記 Notes', kind: 'json', data: notes },
        { name: '不動產 RealEstate', kind: 'json', data: realEstate }
    ];
};
