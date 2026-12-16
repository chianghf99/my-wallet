// 即時報價（Firebase Realtime Database）共用純函式。
//
// 由前端 js/main.js 與單元測試 scripts/test-live-quotes.mjs 共用。
// 設計原則：
//   1. RTDB 只存放即時價格與純代號訂閱清單，絕不放股數、成本、金額或個資。
//   2. 嚴守 v6.1.0 雙軌分離：美股盤前／盤後／夜盤只更新 extendedPrice，
//      絕不污染正規盤主價 currentPrice（保護每日快照與 TWR / PME 基準模擬）。

import { contractMonthOf } from './futures.js';

/** Firebase RTDB 節點鍵名禁止 "."、"$"、"#"、"["、"]"、"/"，將 "." 轉為 "_DOT_" */
export const encodeRtdbKey = (symbol) =>
    String(symbol || '').trim().toUpperCase().replace(/\./g, '_DOT_');

export const decodeRtdbKey = (key) =>
    String(key || '').replace(/_DOT_/g, '.');

/** 去除台股 .TW / .TWO 後綴並轉大寫 */
export const normalizeTwSymbol = (symbol) =>
    String(symbol || '').trim().toUpperCase().replace(/\.(TW|TWO)$/i, '');

/** 判斷單筆 stock 物件是否為美股（與 main.js fetchStockData 判定對齊） */
export const isUsStockItem = (stock) => {
    if (!stock) return false;
    if (stock.marketType === 'us') return true;
    if (!stock.marketType && stock.currency === 'USD') return true;
    return false;
};

/**
 * 從持股與未平倉期貨抽出純代號清單，供 Windows 橋接器動態訂閱。
 * 只傳代號，絕不含股數、成本或任何金額。
 */
export const buildSubscriptionPayload = (stocks = [], futuresPositions = []) => {
    const twSet = new Set();
    const usSet = new Set();
    const futSet = new Set();

    for (const s of stocks || []) {
        if (!s || !s.symbol) continue;
        if ((Number(s.shares) || 0) <= 0) continue;
        if (isUsStockItem(s)) {
            usSet.add(String(s.symbol).trim().toUpperCase());
        } else {
            const clean = normalizeTwSymbol(s.symbol);
            if (clean) twSet.add(clean);
        }
    }

    for (const pos of futuresPositions || []) {
        if (!pos || !pos.symbol) continue;
        if ((Number(pos.contracts) || 0) <= 0) continue;
        futSet.add(String(pos.symbol).trim().toUpperCase());
    }

    return {
        tw: [...twSet].sort(),
        us: [...usSet].sort(),
        futures: [...futSet].sort()
    };
};

/**
 * 依最新 RTDB 快照與目前市場時段，計算單一持股應套用的畫面欄位更新。
 * 沒有可用更新（或當下時段不該動該欄位）時回傳 null。
 */
export const resolveLiveStockUpdate = (stock, liveData, usSession) => {
    if (!stock || !stock.symbol || !liveData) return null;
    const baseUpdatedAt = Number(stock.priceUpdatedAt) || 0;

    if (!isUsStockItem(stock)) {
        const clean = normalizeTwSymbol(stock.symbol);
        const entry = liveData.tw && liveData.tw[clean];
        if (!entry) return null;
        const p = Number(entry.p);
        if (!Number.isFinite(p) || p <= 0) return null;
        const ts = Number(entry.ts) || 0;
        if (baseUpdatedAt > 0 && ts > 0 && ts < baseUpdatedAt) return null;
        const pc = Number(entry.pc);
        const out = { currentPrice: p };
        if (Number.isFinite(pc) && pc > 0) out.previousClose = pc;
        out.ts = ts;
        return out;
    }

    const key = encodeRtdbKey(stock.symbol);
    const entry = liveData.us && liveData.us[key];
    if (!entry) return null;

    const p = Number(entry.p);
    const pc = Number(entry.pc);
    const ext = Number(entry.ext);
    const ts = Number(entry.ts) || 0;
    if (baseUpdatedAt > 0 && ts > 0 && ts < baseUpdatedAt) return null;

    if (usSession && usSession.code === 'regular') {
        if (!Number.isFinite(p) || p <= 0) return null;
        const out = { currentPrice: p };
        if (Number.isFinite(pc) && pc > 0) out.previousClose = pc;
        out.ts = ts;
        return out;
    }

    if (usSession && usSession.isExtended) {
        const hasP = Number.isFinite(p) && p > 0;
        const hasExt = Number.isFinite(ext) && ext > 0;
        if (!hasP && !hasExt) return null;
        const out = {};
        if (hasP) {
            out.currentPrice = p;
            if (Number.isFinite(pc) && pc > 0) out.previousClose = pc;
        }
        if (hasExt) {
            const basePrice = hasP ? p : Number(stock.currentPrice);
            out.extendedPrice = ext;
            out.extendedBasePrice = Number.isFinite(basePrice) && basePrice > 0 ? basePrice : null;
            out.extendedUpdatedAt = ts || Date.now();
        }
        out.ts = ts;
        return out;
    }

    // 休市時段：若 RTDB 有正規盤收盤價 p，更新主價與昨收對齊最新收盤，但不寫入盤外價
    if (!Number.isFinite(p) || p <= 0) return null;
    const out = { currentPrice: p };
    if (Number.isFinite(pc) && pc > 0) out.previousClose = pc;
    out.ts = ts;
    return out;
};

/**
 * 依最新 RTDB 快照計算單一期貨部位應套用的現價。
 * 優先比對特定契約月份 `${symbol}_${YYYYMM}`，找不到且未指定或同月份時才用近月 `${symbol}`。
 */
export const resolveLiveFuturesUpdate = (pos, liveData) => {
    if (!pos || !pos.symbol || !liveData || !liveData.futures) return null;
    const sym = String(pos.symbol).trim().toUpperCase();
    const cm = contractMonthOf(pos.expiry);

    let entry = cm ? liveData.futures[`${sym}_${cm}`] : null;
    if (!entry) {
        const fallback = liveData.futures[sym];
        if (!fallback) return null;
        if (cm && fallback.contractMonth && fallback.contractMonth !== cm) return null;
        entry = fallback;
    }

    const p = Number(entry.p);
    if (!Number.isFinite(p) || p <= 0) return null;
    const ts = Number(entry.ts) || 0;
    const baseUpdatedAt = Number(pos.priceUpdatedAt) || 0;
    if (baseUpdatedAt > 0 && ts > 0 && ts < baseUpdatedAt) return null;
    const pc = Number(entry.pc);
    const out = {
        currentPrice: p,
        session: entry.session || null,
        ts
    };
    if (Number.isFinite(pc) && pc > 0) out.previousClose = pc;
    return out;
};

/**
 * 判斷 Windows 報價橋接器的在線健康狀態。
 * 回傳：
 *   - 'live'：正常串流中
 *   - 'degraded'：有備援在串流，但 Shioaji 或部分來源異常
 *   - 'error'：來源異常（無其他 live 備援）
 *   - 'idle'：在線、目前全部休市待命
 *   - 'offline'：心跳逾時或無資料
 */
export const classifyBridgeHealth = (liveData, nowMs = Date.now(), maxStaleMs = 90000) => {
    if (!liveData || !liveData.heartbeatAt) return 'offline';
    const hb = Number(liveData.heartbeatAt);
    if (!Number.isFinite(hb) || nowMs - hb > maxStaleMs) return 'offline';

    const sources = liveData.sources || {};
    const statuses = Object.values(sources);
    const hasLiveSource = statuses.some((status) => status === 'live');
    const hasErrorSource = statuses.some((status) => status === 'error');
    const sjStatus = liveData.shioaji && liveData.shioaji.status;
    const sjBad = sjStatus === 'error' || sjStatus === 'degraded';

    if ((hasErrorSource || sjBad) && hasLiveSource) return 'degraded';
    if (hasErrorSource || sjStatus === 'error') return 'error';
    return hasLiveSource ? 'live' : 'idle';
};
