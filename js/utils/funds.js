// 共同基金淨值查詢與計算的共用邏輯（純函式，前端與 scripts/snapshot.mjs 共用）
//
// 資料來源：鉅亨網基金 API（fund.api.cnyes.com），收錄台灣境內與境外基金，免金鑰。
// 實測陷阱：
//   1. 搜尋端點的關鍵字參數是 `fundName`，不是 `keyword` / `q` / `query`（後三者會被靜默忽略、回傳預設清單）。
//   2. 搜尋結果的 `displayNameLocal` 會夾帶 `<mark>...</mark>` 高亮標籤，寫入名稱前必須剝除。
//   3. 境外基金 `cnyesId` 可能含逗號（例：`B20,060`），組 URL 時要 encodeURIComponent；
//      且單檔 `/funds/{id}` 回應的 `items` 不一定帶 `cnyesId` 欄位，需保留呼叫端傳入的 fallbackId。
//   4. `priceDate` 是 Unix 秒數（UTC 16:00 對應台北隔日 00:00），轉日期一律加 +8 時區，避免跨日少一天。

export const CNYES_FUND_API_BASE = 'https://fund.api.cnyes.com/fund/api/v1';

const CURRENCY_LOCAL_MAP = {
    '新台幣': 'TWD',
    '臺幣': 'TWD',
    '美元': 'USD',
    '美金': 'USD',
    '歐元': 'EUR',
    '日圓': 'JPY',
    '英鎊': 'GBP',
    '澳幣': 'AUD',
    '南非幣': 'ZAR',
    '人民幣': 'CNY',
    '港幣': 'HKD'
};

const toNum = (v) => {
    const n = Number(v);
    return isFinite(n) ? n : null;
};

/** 剝除 HTML 標籤（鉅亨搜尋結果會夾 `<mark>` 高亮） */
export const stripHtmlTags = (str) =>
    String(str ?? '').replace(/<[^>]*>/g, '').trim();

/** 將 Unix 秒數轉為台北日期 'YYYY-MM-DD'；非法值回傳 '' */
export const unixSecToTaipeiDate = (sec) => {
    const s = toNum(sec);
    if (s === null || s <= 0) return '';
    const d = new Date(s * 1000 + 8 * 3600000);
    return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
};

const resolveCurrency = (code, localName) => {
    const c = String(code || '').trim().toUpperCase();
    if (/^[A-Z]{3}$/.test(c)) return c;
    const local = String(localName || '').trim();
    return CURRENCY_LOCAL_MAP[local] || '';
};

/** 鉅亨基金搜尋網址（必須使用 `fundName` 參數才會真正過濾關鍵字） */
export const cnyesFundSearchUrl = (keyword) => {
    const kw = String(keyword || '').trim();
    if (!kw) return null;
    const fields = 'cnyesId,displayNameLocal,nav,change,prevPrice,priceDate,classCurrency,classCurrencyLocal';
    return `${CNYES_FUND_API_BASE}/search/fund?fundName=${encodeURIComponent(kw)}&fields=${fields}`;
};

/** 鉅亨單檔基金淨值網址（編碼相容境外基金含逗號的代碼如 B20,060） */
export const cnyesFundDetailUrl = (cnyesId) => {
    const id = String(cnyesId || '').trim();
    if (!id) return null;
    return `${CNYES_FUND_API_BASE}/funds/${encodeURIComponent(id)}`;
};

/** 解析鉅亨基金搜尋回應，回傳正規化後的清單 */
export const parseCnyesFundSearch = (json) => {
    const rows = json && json.items && Array.isArray(json.items.data) ? json.items.data : [];
    const out = [];
    for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const cnyesId = String(row.cnyesId || '').trim();
        const name = stripHtmlTags(row.displayNameLocal || row.displayName || '');
        if (!cnyesId || !name) continue;
        const nav = toNum(row.nav);
        const change = toNum(row.change) ?? 0;
        const prevRaw = toNum(row.prevPrice);
        const prevNav = prevRaw !== null && prevRaw > 0
            ? prevRaw
            : (nav !== null && nav > 0 ? Number((nav - change).toFixed(6)) : null);
        out.push({
            cnyesId,
            name,
            nav: nav !== null && nav > 0 ? nav : null,
            prevNav,
            change,
            navDate: unixSecToTaipeiDate(row.priceDate),
            currency: resolveCurrency(row.classCurrency, row.classCurrencyLocal),
            currencyLocal: String(row.classCurrencyLocal || '').trim()
        });
    }
    return out;
};

/** 解析鉅亨單檔基金淨值回應；nav 無效時回傳 null */
export const parseCnyesFundQuote = (json, fallbackId = '') => {
    const it = json && json.items && !Array.isArray(json.items) ? json.items : null;
    if (!it) return null;
    const nav = toNum(it.nav);
    if (nav === null || !(nav > 0)) return null;
    const change = toNum(it.change) ?? 0;
    const prevNav = Number((nav - change).toFixed(6));
    const changePercent = toNum(it.changePercent);
    const cnyesId = String(it.cnyesId || fallbackId || '').trim();
    return {
        cnyesId,
        name: stripHtmlTags(it.displayNameLocal || it.displayName || ''),
        nav,
        prevNav: prevNav > 0 ? prevNav : nav,
        change,
        changePercent: changePercent !== null
            ? changePercent
            : (prevNav > 0 ? Number(((change / prevNav) * 100).toFixed(2)) : 0),
        navDate: unixSecToTaipeiDate(it.priceDate),
        currency: resolveCurrency(it.classCurrency, it.classCurrencyName)
    };
};

/** 由持有單位數 × 最新淨值計算基金市值（台幣取整數，其餘幣別取小數 2 位） */
export const calcFundMarketValue = (units, nav, currency = 'TWD') => {
    const u = toNum(units);
    const n = toNum(nav);
    if (u === null || n === null || !(u > 0) || !(n > 0)) return null;
    const raw = u * n;
    return String(currency || 'TWD').toUpperCase() === 'TWD'
        ? Math.round(raw)
        : Number(raw.toFixed(2));
};

/** 判斷基金是否具備自動追蹤淨值條件（已綁定 cnyesId 且 units > 0） */
export const isAutoTrackedFund = (fund) =>
    !!(fund && String(fund.cnyesId || '').trim() && Number(fund.units) > 0);

/**
 * 計算定期定額／單筆加碼後的基金成本、單位數與市值。
 *
 * - 若直接提供 `addedUnits > 0`：照實累加（最精準，對齊銀行扣款明細）。
 * - 若未填 `addedUnits` 但提供 `addedCost > 0` 與有效 `nav > 0`：自動依 `addedCost / nav` 推算單位數（4 位小數）。
 * - 參數不合法時回傳 null。
 */
export const applyFundDcaAddition = (fund, { addedCost, addedUnits, nav } = {}) => {
    if (!fund || typeof fund !== 'object') return null;
    const costAdd = toNum(addedCost);
    if (costAdd === null || costAdd < 0) return null;

    const effectiveNav = (toNum(nav) > 0 ? toNum(nav) : toNum(fund.nav)) || 0;
    const rawUnitsAdd = toNum(addedUnits);
    let unitsDelta = 0;

    if (rawUnitsAdd !== null && rawUnitsAdd > 0) {
        unitsDelta = Number(rawUnitsAdd.toFixed(4));
    } else if (costAdd > 0 && effectiveNav > 0) {
        unitsDelta = Number((costAdd / effectiveNav).toFixed(4));
    } else {
        return null;
    }

    const baseCost = toNum(fund.costBasis) ?? 0;
    const baseUnits = toNum(fund.units) ?? 0;
    const costBasis = Number((baseCost + costAdd).toFixed(2));
    const units = Number((baseUnits + unitsDelta).toFixed(4));

    const computedVal = effectiveNav > 0
        ? calcFundMarketValue(units, effectiveNav, fund.currency || 'TWD')
        : null;
    const currentValue = computedVal !== null
        ? computedVal
        : Number(((toNum(fund.currentValue) ?? 0) + costAdd).toFixed(2));

    return {
        costBasis,
        units,
        currentValue,
        addedCost: costAdd,
        addedUnits: unitsDelta
    };
};
