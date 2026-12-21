// 期貨報價的共用邏輯（純函式，前端與排程快照共用）
//
// 為什麼需要這一份：期交所即時行情的資料結構有幾個容易踩的坑，
// 前端與排程各寫一次幾乎一定會有一邊寫錯：
//
//   1. 日盤與夜盤是兩次不同的查詢：MarketType=0 是「一般交易時段」（SymbolID 以 -F 結尾），
//      MarketType=1 是「盤後交易時段」（-M 結尾）。只查其中一個，另一個時段就整段抓不到。
//   2. 清單第一筆不一定是近月。小台的清單開頭是週契約（例：MX5G6-F 小臺指期W5076），
//      直接取 [0] 會抓到週契約的價格。
//   3. 個股期貨與指數期貨的 KindID 不同（4 / 1），CID 也未必等於程式內部用的代號。

/** 程式內部代號 → 期交所商品參數 */
export const TAIFEX_PRODUCTS = {
    TX:  { cid: 'TXF', kind: '1', name: '臺股期貨（大台）' },
    MTX: { cid: 'MXF', kind: '1', name: '小型臺指期貨（小台）' },
    TMF: { cid: 'TMF', kind: '1', name: '微型臺指期貨（微台）' },
    CDF: { cid: 'CDF', kind: '4', name: '台積電期貨' },
    QFF: { cid: 'QFF', kind: '4', name: '小型台積電期貨' }
};

/**
 * 期交所保證金（新臺幣／每口）。
 *
 * 來源：期交所「結算保證金、維持保證金及原始保證金一覽表」，2026-08-06 由使用者提供的公告擷取。
 * 期交所會依指數波動不定期調整，**看到公告請回來改這裡**，這是唯一的來源。
 *
 * 為什麼要記在程式裡：新增部位時「佔用保證金」會自動帶入 initial 值，而
 * 首頁的維持率（風控指標）＝ 期貨權益 ÷ 佔用保證金。這個數字寫錯，風控就整個失真 ——
 * v5.24.0 以前寫死的是舊制（大台 179,000、小台 45,000、微台 11,100），
 * 比實際少了 3~4 倍，維持率會顯示成實際的 3~4 倍，等於把風險看反了。
 *
 * maintenance / initial ≈ 76.7%，與介面上「77% 為維持保證金」的分級一致；
 * 調整保證金時這個比例大致不變，但仍應一併核對。
 *
 * 個股期貨（CDF／QFF）不在這張表裡 —— 它的保證金是契約價值的一定比例（隨股價浮動），
 * 沒有固定金額，因此只能是估計值，開倉後請依券商實際佔用金額修正。
 */
export const TAIFEX_MARGINS = {
    asOf: '2026-08-06',
    source: '期交所保證金一覽表',
    products: {
        TX:  { clearing: 519000, maintenance: 538000, initial: 701000, name: '臺股期貨（大台）' },
        MTX: { clearing: 129750, maintenance: 134500, initial: 175250, name: '小型臺指期貨（小台）' },
        TMF: { clearing:  25950, maintenance:  26900, initial:  35050, name: '微型臺指期貨（微台）' },
        // 以下為個股期貨，非表列固定值，僅為概估
        CDF: { initial: 300000, estimated: true, name: '台積電期貨（2000 股）' },
        QFF: { initial:  15000, estimated: true, name: '小型台積電期貨（100 股）' }
    }
};

/** 契約乘數（點數 → 新臺幣） */
export const CONTRACT_MULTIPLIERS = { TX: 200, MTX: 50, TMF: 10, CDF: 2000, QFF: 100 };

/**
 * 支援設定預設手續費的商品清單與法定期貨交易稅率。
 *
 * 個人議價手續費不寫在公開程式碼裡，改由網頁「手續費設定」存入個人 Firestore
 * (`users/{uid}/settings/config.futuresFees`) 跨裝置同步；留空即忽略手續費，
 * 但法定期貨交易稅（《期貨交易稅條例》：股價類期貨契約金額十萬分之 2，
 * 臺指選擇權權利金千分之 1）不同券商皆相同，無論是否設定手續費都會自動計算。
 */
export const FUTURES_FEE_PRODUCTS = [
    { code: 'TX',  name: '大台指 (TX)',         taxRate: 0.00002, multiplier: 200 },
    { code: 'MTX', name: '小台指 (MTX)',        taxRate: 0.00002, multiplier: 50 },
    { code: 'TMF', name: '微台指 (TMF)',        taxRate: 0.00002, multiplier: 10 },
    { code: 'CDF', name: '台積電期貨 (CDF)',    taxRate: 0.00002, multiplier: 2000 },
    { code: 'QFF', name: '小型台積電期貨 (QFF)', taxRate: 0.00002, multiplier: 100 },
    { code: 'TXO', name: '選擇權 (TXO)',        taxRate: 0.001,   multiplier: 50, note: '備用（尚無選擇權建倉）' }
];

export const TAIFEX_TAX_RATES = Object.fromEntries(
    FUTURES_FEE_PRODUCTS.map(p => [p.code, p.taxRate])
);

const FEE_SYMBOL_ALIASES = { TXF: 'TX', MXF: 'MTX' };

const normalizeFeeSymbol = (symbol) => {
    const raw = String(symbol || '').trim().toUpperCase();
    return FEE_SYMBOL_ALIASES[raw] || raw;
};

/**
 * 清洗個人手續費設定表（來自 Firestore 或表單）。
 *
 * 只保留 FUTURES_FEE_PRODUCTS 支援且值為有限非負數字的項目；
 * 空白字串、null、undefined、NaN、負數一律略過（視為未設定、忽略手續費）。
 */
export const normalizeFuturesFeeMap = (raw) => {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    const allowed = new Set(FUTURES_FEE_PRODUCTS.map(p => p.code));
    for (const [k, v] of Object.entries(raw)) {
        const code = normalizeFeeSymbol(k);
        if (!allowed.has(code)) continue;
        if (v === '' || v === null || v === undefined) continue;
        const n = Number(v);
        if (!isFinite(n) || n < 0) continue;
        out[code] = n;
    }
    return out;
};

/** 查商品對應的法定期交稅率與使用者手續費；兩者皆無回傳 null */
export const futuresFeeRateOf = (symbol, feeMap = null) => {
    const rawUpper = String(symbol || '').trim().toUpperCase();
    const key = FEE_SYMBOL_ALIASES[rawUpper] || rawUpper;
    const taxRate = TAIFEX_TAX_RATES[key] ?? null;

    let commission = null;
    if (feeMap && typeof feeMap === 'object') {
        const candidate = Object.prototype.hasOwnProperty.call(feeMap, key)
            ? feeMap[key]
            : Object.prototype.hasOwnProperty.call(feeMap, rawUpper)
                ? feeMap[rawUpper]
                : undefined;
        if (candidate !== '' && candidate !== null && candidate !== undefined) {
            const n = Number(candidate);
            if (isFinite(n) && n >= 0) commission = n;
        }
    }

    if (taxRate === null && commission === null) return null;
    return { code: key, commission, taxRate };
};

/**
 * 計算期貨「單邊」（建倉或平倉 1 腿）手續費與法定期交稅。
 *
 * 契約價值＝成交價 × 合約乘數 × 口數，期交稅四捨五入至整數元（與券商對帳單口徑一致）。
 * - 使用者有填手續費：併計手續費 + 期交稅（價格未填時先回純手續費並標記 hasTax=false）
 * - 使用者未填手續費：忽略手續費，但只要有價格仍會自動計算期交稅
 * - 兩者皆算不出來（沒設手續費且沒填價格）或口數不合法時回傳 null，避免自動填入無意義的 0
 */
export const calcFuturesLegCost = ({ symbol, price, lots, multiplier, feeMap } = {}) => {
    const n = Number(lots);
    if (!(n > 0)) return null;
    const rate = futuresFeeRateOf(symbol, feeMap);
    if (!rate) return null;

    const hasCommission = rate.commission !== null;
    const commission = hasCommission ? Math.round(rate.commission * n) : 0;
    const mult = Number(multiplier) || CONTRACT_MULTIPLIERS[rate.code] || 0;
    const p = Number(price);
    const hasTax = isFinite(p) && p > 0 && mult > 0 && rate.taxRate > 0;
    const tax = hasTax ? Math.round(p * mult * n * rate.taxRate) : 0;

    if (!hasCommission && !hasTax) return null;

    return {
        commission,
        tax,
        total: commission + tax,
        perLotCommission: rate.commission,
        lots: n,
        hasCommission,
        hasTax
    };
};

/**
 * 計算展期「兩腿合計」（近月平倉 + 遠月建倉）手續費與法定期交稅。
 *
 * 兩腿分開呼叫 calcFuturesLegCost 各自四捨五入後再加總，與券商對帳單逐筆計稅一致。
 */
export const calcFuturesRolloverCost = ({ symbol, closePrice, openPrice, lots, multiplier, feeMap } = {}) => {
    const near = calcFuturesLegCost({ symbol, price: closePrice, lots, multiplier, feeMap });
    const far = calcFuturesLegCost({ symbol, price: openPrice, lots, multiplier, feeMap });
    if (!near && !far) return null;

    const zeroLeg = {
        commission: 0,
        tax: 0,
        total: 0,
        perLotCommission: null,
        lots: Number(lots),
        hasCommission: false,
        hasTax: false
    };
    const nearLeg = near || zeroLeg;
    const farLeg = far || zeroLeg;

    return {
        commission: nearLeg.commission + farLeg.commission,
        tax: nearLeg.tax + farLeg.tax,
        total: nearLeg.total + farLeg.total,
        near: nearLeg,
        far: farLeg,
        lots: nearLeg.lots,
        perLotCommission: nearLeg.perLotCommission ?? farLeg.perLotCommission ?? null,
        hasCommission: nearLeg.hasCommission || farLeg.hasCommission,
        bothPricesReady: nearLeg.hasTax && farLeg.hasTax
    };
};

/**
 * 計算單筆展期紀錄的轉倉價差成本與摩擦費用（原幣別）。
 *
 * 符號慣例與既有 Firestore 的 `rollSpread` 一致：
 *   正值 = 成本（做多正價差墊高遠月成本，或做空逆價差壓低空單成本）
 *   負值 = 紅利（做多逆價差壓低遠月成本，例如除息季貼水）
 *
 * 注意：轉倉價差不是額外扣的現金，它已反映在遠月建倉價；
 * 只有 `fee`（手續費 + 交易稅）會實際從保證金扣除。兩者獨立整理，
 * 不可重複計入已實現損益。
 */
export const rolloverCostOf = (tx) => {
    if (!tx || typeof tx !== 'object') return null;
    const isShort = tx.direction === 'short';
    const closePrice = Number(tx.closePrice) || 0;
    const openPrice = Number(tx.openPrice) || 0;
    const contracts = Number(tx.contracts) || 0;
    const multiplier = Number(tx.multiplier) || CONTRACT_MULTIPLIERS[normalizeFeeSymbol(tx.symbol)] || 0;

    const spreadPoints = closePrice > 0 && openPrice > 0
        ? Number((isShort ? closePrice - openPrice : openPrice - closePrice).toFixed(4))
        : null;

    const hasStoredSpread = tx.rollSpread !== undefined && tx.rollSpread !== null && isFinite(Number(tx.rollSpread));
    const spreadCost = hasStoredSpread
        ? Number(tx.rollSpread)
        : (spreadPoints !== null && contracts > 0 && multiplier > 0 ? spreadPoints * contracts * multiplier : 0);

    const fee = Math.max(0, Number(tx.fee) || 0);
    const totalCost = spreadCost + fee;
    const refPrice = closePrice > 0 ? closePrice : openPrice;
    const notional = refPrice > 0 && contracts > 0 && multiplier > 0 ? refPrice * contracts * multiplier : 0;

    let spanMonths = 1;
    const mFrom = String(tx.fromExpiry || '').match(/^(\d{4})-(\d{2})/);
    const mTo = String(tx.toExpiry || '').match(/^(\d{4})-(\d{2})/);
    if (mFrom && mTo) {
        const diff = (+mTo[1] - +mFrom[1]) * 12 + (+mTo[2] - +mFrom[2]);
        if (diff >= 1 && diff <= 12) spanMonths = diff;
    }

    const costPct = notional > 0 ? (totalCost / notional) * 100 : null;
    return { spreadPoints, spreadCost, fee, totalCost, notional, spanMonths, costPct };
};

/**
 * 彙總期間內多筆展期紀錄的轉倉成本（換算為台幣），並估算等效年化轉倉率。
 *
 * 年化率採名目曝險 × 跨月數加權：`sum(cost) / sum(notional * spanMonths) * 12 * 100`，
 * 因此與口數大小、部分拆單無關，跨季展期（如 12 月 → 3 月）亦能正確分攤月數。
 */
export const summarizeRolloverCosts = (records = [], exchangeRate = 32.5) => {
    const fx = Number(exchangeRate) > 0 ? Number(exchangeRate) : 32.5;
    let count = 0;
    let totalLots = 0;
    let spreadCost = 0;
    let fee = 0;
    let totalNotionalMonths = 0;
    let hasUsd = false;

    if (Array.isArray(records)) {
        for (const tx of records) {
            if (!tx || tx.type !== 'rollover') continue;
            const info = rolloverCostOf(tx);
            if (!info) continue;
            const rate = tx.currency === 'USD' ? fx : 1;
            if (tx.currency === 'USD') hasUsd = true;
            count++;
            totalLots += Number(tx.contracts) || 0;
            spreadCost += info.spreadCost * rate;
            fee += info.fee * rate;
            totalNotionalMonths += info.notional * rate * info.spanMonths;
        }
    }

    const totalCost = spreadCost + fee;
    const annualizedPct = totalNotionalMonths > 0 ? (totalCost / totalNotionalMonths) * 12 * 100 : null;
    const annualizedFeePct = totalNotionalMonths > 0 ? (fee / totalNotionalMonths) * 12 * 100 : null;
    const annualizedSpreadPct = totalNotionalMonths > 0 ? (spreadCost / totalNotionalMonths) * 12 * 100 : null;

    return {
        count,
        totalLots,
        spreadCost,
        fee,
        totalCost,
        totalNotionalMonths,
        annualizedPct,
        annualizedFeePct,
        annualizedSpreadPct,
        hasUsd
    };
};

/** 新增部位時要帶入的預設值；查無代號回傳 null */
export const futuresDefaultsFor = (symbol) => {
    const m = TAIFEX_MARGINS.products[symbol];
    const mult = CONTRACT_MULTIPLIERS[symbol];
    if (!m || !mult) return null;
    return {
        multiplier: mult,
        marginUsed: m.initial,
        maintenance: m.maintenance || null,
        estimated: !!m.estimated,
        name: m.name
    };
};

export const TAIFEX_MIS_URL = 'https://mis.taifex.com.tw/futures/api/getQuoteList';

/** 組出期交所即時行情的查詢條件；marketType: '0'=日盤 '1'=夜盤 */
export const taifexRequestBody = (product, marketType) => ({
    MarketType: marketType,
    SymbolType: 'F',
    KindID: product.kind,
    CID: product.cid,
    ExpireMonth: '',
    RowSize: '全部',
    PageNo: '',
    SortColumn: '',
    AscDesc: 'A'
});

/** 由部位的結算日推出契約月份 YYYYMM；沒填就回傳 null（改取近月） */
export const contractMonthOf = (expiry) => {
    const m = String(expiry || '').match(/^(\d{4})-(\d{2})/);
    return m ? m[1] + m[2] : null;
};

/**
 * 解析 SymbolID，例如 CDFH6-F。
 * 第 1~3 碼商品、第 4 碼月份（A=1…L=12，非標準期貨月碼）、第 5 碼年份末碼、
 * 尾碼 F=日盤 / M=夜盤。
 *
 * 格式不符者回傳 null —— 這正好排除了週契約（MX5G6-F，第 3 碼是數字）
 * 與現貨（CDF-S / CDF-P），它們都不該被當成月契約報價。
 */
export const parseSymbolId = (symbolId) => {
    const m = String(symbolId || '').match(/^([A-Z]{3})([A-L])(\d)-([FM])$/);
    if (!m) return null;
    const month = m[2].charCodeAt(0) - 64;
    const base = Math.floor(new Date().getFullYear() / 10) * 10;
    let year = base + Number(m[3]);
    // 年份只有末碼，落在過去太遠就進位到下個十年
    if (year < new Date().getFullYear() - 1) year += 10;
    return {
        product: m[1],
        contractMonth: `${year}${String(month).padStart(2, '0')}`,
        session: m[4] === 'M' ? 'night' : 'day'
    };
};

/**
 * 「今天」的台北日期，回傳 UTC epoch（毫秒）以便做整日數相減。
 *
 * 為什麼不能直接用本機日期：這份檔案前端與排程共用，排程跑在 UTC 的 runner 上。
 * UTC 16:00 之後台北已經是隔天，用本機日期算會整天差一天 ——
 * 曾經因此讓 test-futures 在台灣傍晚之後必定失敗，連帶擋掉兩個交易日的快照。
 */
const taipeiTodayUTC = (now = new Date()) => {
    const tp = new Date(now.getTime() + (8 * 60 + now.getTimezoneOffset()) * 60000);
    return Date.UTC(tp.getFullYear(), tp.getMonth(), tp.getDate());
};

/** 判斷 YYYYMMDD 是否在今天往前 days 天之內（用台北時間比較） */
export const isWithinDays = (yyyymmdd, days, now = new Date()) => {
    if (!/^\d{8}$/.test(String(yyyymmdd || ''))) return false;
    const today = taipeiTodayUTC(now);
    const d = String(yyyymmdd);
    const that = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8));
    const diff = (today - that) / 86400000;
    return diff >= 0 && diff <= days;
};

// ---------------------------------------------------------------------------
// 結算日（契約行事曆）
//
// 臺指期與個股期貨的最後交易日都是「交割月份第三個星期三」，隔日為最後結算日。
// 使用者實際上只交易流動性最好的月契約，所以結算日永遠落在這一天 ——
// 以前是一個空白的 date 欄位要自己翻日曆填，這是最容易填錯也最煩的一步。
//
// 注意：期交所遇國定假日會提前最後交易日（例如第三個星期三恰為假日），
// 本專案不內建假日表，因此這裡算出來的是「預設值」而非保證值，欄位仍可改。
// ---------------------------------------------------------------------------

/**
 * 把一個部位拆成「這次要動的口數」與「留下來的口數」，並按比例分攤保證金。
 *
 * 為什麼要有部分出場：平倉與轉倉原本都是整筆結算（直接吃 pos.contracts），
 * 所以想分批出場只能在建倉時就拆成好幾筆部位 —— 那又讓每月轉倉要重複操作好幾次。
 *
 * 保證金刻意先算「釋放」再用相減得到「剩餘」，不是兩邊各乘比例：
 * 3 口拆 1 口時 100 ÷ 3 除不盡，各自四捨五入會變成 33 + 33 = 66，
 * 憑空少掉 1 元，而維持率＝期貨權益 ÷ 佔用保證金，分母會一直慢慢飄掉。
 *
 * 回傳 null 代表口數不合法（非整數、小於 1、或超過持有口數）。
 */
export const splitPosition = (totalContracts, lots, marginUsed = 0) => {
    const total = Number(totalContracts);
    const n = Number(lots);
    if (!Number.isInteger(total) || total < 1) return null;
    if (!Number.isInteger(n) || n < 1 || n > total) return null;
    const margin = Number(marginUsed) || 0;
    const released = n === total ? margin : Math.round(margin * n / total);
    return {
        lots: n,
        remaining: total - n,
        releasedMargin: released,
        remainingMargin: margin - released,
        isPartial: n < total
    };
};

/**
 * 把新建的口數併入既有部位，算出合併後的口數、加權平均建倉價與佔用保證金。
 *
 * 為什麼要併：期貨同一個契約在券商那邊本來就是一筆淨部位、一個均價。
 * 分批進場若在這裡留成好幾列，每個月轉倉就要對同一個契約重複操作好幾次。
 *
 * 為什麼可以併：券商之所以能合併又不必問你平的是哪一口，是因為期貨每日結算 ——
 * 所有未平倉口數的帳面成本每天都被重設成同一個結算價，先買後買根本沒有差別。
 * 本專案不做每日結算（一路用建倉價扛到出場），所以這裡改用加權平均；
 * 它與 FIFO 的「累計損益」完全相同，差別只在損益落在哪一期。
 *
 * 建倉明細不會因此消失 —— 每次建倉都另外寫了一筆 type:'open' 交易紀錄。
 *
 * 回傳 null 代表參數不合法（口數非正數）。
 */
export const mergePositions = (existing, added) => {
    const c1 = Number(existing && existing.contracts), c2 = Number(added && added.contracts);
    if (!(c1 > 0) || !(c2 > 0)) return null;
    const p1 = Number(existing.entryPrice) || 0, p2 = Number(added.entryPrice) || 0;
    const total = c1 + c2;
    return {
        contracts: total,
        // 四捨五入到小數第 4 位：期貨報價最細到小數點後 2 位，留兩位緩衝即可，
        // 不留的話連續加碼會累積浮點誤差。
        entryPrice: Number(((p1 * c1 + p2 * c2) / total).toFixed(4)),
        marginUsed: (Number(existing.marginUsed) || 0) + (Number(added.marginUsed) || 0)
    };
};

/**
 * 把同一個契約的多筆既有部位合成一筆。
 *
 * 用途是整理 v5.32.0 以前留下來的重複部位 —— 自動併入只在「新增」時生效，
 * 之前分批進場留下的多筆不會自己合併，而且轉倉時每一筆各自產生一筆遠月部位，
 * 重複會一路延續下去。
 *
 * 刻意一次算完而不是兩兩相加：mergePositions 每併一次就四捨五入一次，
 * 三筆以上連續折疊會把誤差疊起來。這裡直接用總和去除，只四捨五入一次。
 *
 * 回傳 null 代表不足兩筆或有口數不合法的項目。
 */
export const mergeAllPositions = (list = []) => {
    if (!Array.isArray(list) || list.length < 2) return null;
    let lots = 0, notional = 0, margin = 0;
    for (const p of list) {
        const c = Number(p && p.contracts);
        if (!(c > 0)) return null;
        lots += c;
        notional += (Number(p.entryPrice) || 0) * c;
        margin += Number(p.marginUsed) || 0;
    }
    return {
        contracts: lots,
        entryPrice: Number((notional / lots).toFixed(4)),
        marginUsed: margin
    };
};

/**
 * 刪除一筆「建倉」交易紀錄時，該怎麼處理它指向的部位。
 *
 * 為什麼需要這個判斷：建倉紀錄原本的復原方式是把整個部位刪掉，這在「一筆建倉對一個部位」
 * 的年代是對的。但 v5.32.0 的自動併入與 v5.33.0 的整理重複部位都會讓**一個部位裡含有
 * 多次建倉的口數**，這時整包刪掉會把別次建的口數一起帶走。
 *
 * v5.32.0 的做法是在加碼那筆 tx 上寫 mergedIntoExisting + previousState，由 tx 自己
 * 宣告「我是併進去的」。問題是這要求每一個會產生合併部位的地方都記得加註記：
 *   - 被併入的那個「既有部位」，它自己原本的建倉 tx 沒有註記；
 *   - 「整理重複部位」保留下來的那一筆，它的建倉 tx 也沒有註記。
 * 兩者刪掉時都會走到「整包刪除」，把合併後的全部口數清掉。漏一個就破功。
 *
 * 所以改成在真正會造成損失的這一步做檢查，而不是依賴上游的記性：
 * 部位現在的口數若多於這筆紀錄的量，就不刪，只扣掉這筆的份。
 * 任何日後新增的合併功能都自動受這道防線保護。
 *
 * 刻意不動 entryPrice：少掉一次建倉，正確的均價是其餘各筆的加權平均，而這裡拿不到
 * 其餘各筆。寧可留著舊均價並明確告知使用者，也不要寫進一個算錯的值。
 *
 * @returns {{action: 'delete'|'subtract'|'missing', lots: number}}
 *   delete   — 這個部位就是這筆建倉的，整筆刪除（與舊版行為相同）
 *   subtract — 部位還含有別次建倉的口數，只扣掉這筆的 lots
 *   missing  — 部位已不存在（Firestore 對不存在的文件 delete 是 no-op，但要講出來）
 */
export const undoOpenPlan = ({ exists = true, currentContracts = 0, txContracts = 0 } = {}) => {
    if (!exists) return { action: 'missing', lots: 0 };
    const cur = Number(currentContracts) || 0;
    const mine = Number(txContracts) || 0;
    // mine <= 0 代表舊資料沒記口數，無從比較，維持舊版行為整筆刪除。
    // cur < mine 代表建倉後已部分平倉過 —— 這也是舊版行為，不在這道防線的守備範圍。
    if (mine > 0 && cur > mine) return { action: 'subtract', lots: mine };
    return { action: 'delete', lots: cur };
};

/** 某年某月（month 為 1~12）的第三個星期三，回傳 'YYYY-MM-DD' */
export const thirdWednesday = (year, month) => {
    const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay(); // 0=日
    const firstWed = 1 + ((3 - firstDow) + 7) % 7;
    return `${year}-${String(month).padStart(2, '0')}-${String(firstWed + 14).padStart(2, '0')}`;
};

/**
 * 下一個還沒過的結算日（含今天）。
 * 本月的第三個星期三若已過，就跳到下個月。
 */
export const nextSettlementDate = (now = new Date()) => {
    const today = taipeiTodayUTC(now);
    const y = new Date(today).getUTCFullYear();
    const m = new Date(today).getUTCMonth() + 1;
    const thisMonth = thirdWednesday(y, m);
    if (Date.parse(thisMonth + 'T00:00:00Z') >= today) return thisMonth;
    return m === 12 ? thirdWednesday(y + 1, 1) : thirdWednesday(y, m + 1);
};

/**
 * 某個結算日的「下一個月契約」結算日，給轉倉用。
 * expiry 格式不符時退回 nextSettlementDate()，不會回傳空字串卡住表單。
 */
export const settlementAfter = (expiry, now = new Date()) => {
    const m = String(expiry || '').match(/^(\d{4})-(\d{2})/);
    if (!m) return nextSettlementDate(now);
    const y = +m[1], mo = +m[2];
    return mo === 12 ? thirdWednesday(y + 1, 1) : thirdWednesday(y, mo + 1);
};

/** 距結算日還有幾天（台北時間，今天=0，已過為負）；格式不符回傳 null */
export const daysUntilSettlement = (expiry, now = new Date()) => {
    const m = String(expiry || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    return (Date.UTC(+m[1], +m[2] - 1, +m[3]) - taipeiTodayUTC(now)) / 86400000;
};

/**
 * 部位的轉倉狀態，給介面直接用。
 *
 * 解決的問題：每月轉倉時要一筆一筆核對「這口轉過了沒」。
 * 轉過的部位結算日會跳到下個月，剩餘天數自然拉開（通常 >21 天），
 * 所以只要把天數算出來標上顏色，轉完與沒轉完一眼就分得出來，不必記。
 *
 * level: none（沒填結算日）/ ok / soon（7 天內）/ urgent（2 天內）/ expired（已過）
 */
export const settlementStatusOf = (expiry, now = new Date()) => {
    const days = daysUntilSettlement(expiry, now);
    if (days === null) return { days: null, level: 'none', label: '未設結算日', needsRoll: false };
    if (days < 0) return { days, level: 'expired', label: `已過期 ${-days} 天`, needsRoll: true };
    if (days === 0) return { days, level: 'urgent', label: '今日結算', needsRoll: true };
    if (days <= 2) return { days, level: 'urgent', label: `剩 ${days} 天`, needsRoll: true };
    if (days <= 7) return { days, level: 'soon', label: `剩 ${days} 天`, needsRoll: true };
    return { days, level: 'ok', label: `剩 ${days} 天`, needsRoll: false };
};

const toNumber = v => {
    const n = parseFloat(String(v ?? '').replace(/,/g, ''));
    return isFinite(n) ? n : null;
};

/**
 * 併出可比較的時間戳，用來判斷日盤與夜盤誰比較新。
 *
 * 陷阱：期交所把夜盤標記為「開始日期」。週五 15:00 開始的夜盤收在週六清晨 05:00，
 * 回傳的卻是 CDate=週五、CTime=045959。直接把兩者串起來比字串，會得到
 * 「日盤 13:44 > 夜盤 04:59」的錯誤結論，實際上夜盤晚了將近 16 小時。
 * 因此夜盤收在清晨（<06:00）時，日期要進一天才是真正的結束時刻。
 */
export const effectiveStamp = (row, session) => {
    const date = String(row.CDate || '');
    const time = String(row.CTime || '').padStart(6, '0');
    if (session !== 'night' || time >= '060000' || !/^\d{8}$/.test(date)) return date + time;
    const d = new Date(Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8)));
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10).replace(/-/g, '') + time;
};

/**
 * 從一次查詢的結果挑出目標契約。
 * 指定 contractMonth 就對該月份；沒指定則取月份最小者（近月），週契約一律不列入。
 */
export const pickContract = (quoteList = [], contractMonth = null) => {
    const rows = [];
    for (const row of quoteList) {
        const info = parseSymbolId(row.SymbolID);
        if (!info) continue;
        const price = toNumber(row.CLastPrice);
        if (!(price > 0)) continue;
        rows.push({
            symbolId: row.SymbolID,
            contractMonth: info.contractMonth,
            session: info.session,
            price,
            prevClose: toNumber(row.CRefPrice) || price,
            stamp: effectiveStamp(row, info.session)
        });
    }
    if (!rows.length) return null;
    if (contractMonth) {
        return rows.find(r => r.contractMonth === contractMonth) || null;
    }
    rows.sort((a, b) => a.contractMonth.localeCompare(b.contractMonth));
    return rows[0];
};

/** 日盤與夜盤的結果中，取時間戳較新的那筆 */
export const pickFreshest = (candidates = []) => {
    const valid = candidates.filter(Boolean);
    if (!valid.length) return null;
    return valid.reduce((best, cur) => (cur.stamp > best.stamp ? cur : best));
};

/**
 * 優先採用日盤（一般交易時段）的那筆，沒有才退回夜盤。
 *
 * 用於每日快照：GitHub 的排程實測會延遲 1～2.5 小時，而期貨夜盤 15:00 就開始，
 * 若一律取「最新時段」，就會變成有些天記日盤收盤、有些天記夜盤盤中，
 * 使走勢圖與每月獲利統計混入不固定的夜盤波動。固定取日盤收盤，
 * 快照結果便與執行時間無關。
 *
 * 前端的「更新期貨價格」不適用這個規則 —— 那裡本來就該顯示當下最新的價格。
 */
export const pickDaySessionFirst = (candidates = []) => {
    const valid = candidates.filter(Boolean);
    if (!valid.length) return null;
    const day = valid.filter(c => c.session === 'day');
    return day.length ? day.reduce((b, c) => (c.stamp > b.stamp ? c : b)) : pickFreshest(valid);
};

/**
 * 期交所每日行情（開放資料）的挑選邏輯 —— 即時行情失敗時的退路。
 * 這份資料用 TradingSession 欄位區分「一般」與「盤後」。preferSession 預設 'night'
 * （盤後發生在後面，較新）；每日快照傳 'day' 以固定取日盤收盤，與即時行情的原則一致。
 * 注意這裡的契約代碼與即時行情不同：大台是 TX、小台 MTX、微台 TMF。
 */
/**
 * 鉅亨「近全」報價 —— 期交所即時行情不可用時的即時來源。
 *
 * 背景：期交所 mis.taifex.com.tw 會封鎖 Cloudflare Worker 的 IP（實測穩定 520，
 * 但同樣的 header 從家用網路直連為 200），導致前端只能退回每日行情，
 * 而那份資料落後一到兩個交易日。鉅亨可經由 Worker 存取且涵蓋日夜盤。
 *
 * 限制：只有指數期貨，且是「近全」（近月連續），不分契約月份；
 * 微台與個股期貨（CDF/QFF）皆無資料。因此僅作為期交所失敗時的備援。
 */
// 微台沒有自己的鉅亨報價，但它與小台追蹤同一個指數、同一契約月份。
// 實測同一時間戳的價差極小：日盤 7 點、夜盤 1 點（微台乘數 10 → 一口差 10～70 元）。
// 相較於「完全不更新而沿用舊價」動輒數千點的誤差，這個近似值明顯划算，
// 但仍標記 approx 讓介面標示出來，不假裝它是微台自己的成交價。
export const CNYES_SYMBOL = {
    TX:  { sym: 'TWF:TXF:FUTURES', approx: false },
    MTX: { sym: 'TWF:MXF:FUTURES', approx: false },
    TMF: { sym: 'TWF:MXF:FUTURES', approx: true }
};
export const cnyesEntry = (code) => CNYES_SYMBOL[String(code || '').toUpperCase()] || null;
export const cnyesUrl = (code) => {
    const e = cnyesEntry(code);
    return e ? `https://ws.api.cnyes.com/ws/api/v1/quote/quotes/${e.sym}` : null;
};
export const parseCnyesQuote = (json, approx = false) => {
    const q = (json && json.data && json.data[0]) || null;
    const price = q ? toNumber(q['6']) : null;
    if (!(price > 0)) return null;
    const change = toNumber(q['11']);
    return {
        price,
        prevClose: change === null ? price : price - change,
        session: 'unknown',
        nearContinuous: true,  // 近全報價，非特定契約月份
        approx                 // true 代表這是以相近商品替代的近似值
    };
};

export const OPEN_DATA_CONTRACT = { TX: 'TX', MTX: 'MTX', TMF: 'TMF', CDF: 'CDF', QFF: 'QFF' };

export const pickFromOpenData = (rows = [], contract, contractMonth = null, preferSession = 'night', maxAgeDays = 1) => {
    const mine = rows.filter(r => (r.Contract || '').trim() === contract);
    if (!mine.length) return null;
    const latest = mine.reduce((a, r) => (r.Date > a ? r.Date : a), '');
    // 這份是每日收盤資料，實測可能落後一到兩個交易日。太舊就回傳 null 讓呼叫端放棄。
    // 窗口刻意收得很緊（預設只接受今天或昨天）：曾發生 7/30 取到 7/28 的盤後價，
    // 與真實價差 2,780 點（大台一口 55 萬）。
    // 兩害相權：「沒更新」使用者看得到，「用舊價當現價」則會安靜地算錯損益。
    // 代價是週一開盤前這條退路會失效 —— 但那時本來就沒有新價格可用。
    if (!isWithinDays(latest, maxAgeDays)) return null;
    let sameDay = mine.filter(r => r.Date === latest);
    if (contractMonth) {
        const byMonth = sameDay.filter(r => r['ContractMonth(Week)'] === contractMonth);
        if (byMonth.length) sameDay = byMonth;
    } else {
        // 沒指定月份時排除週契約（月份欄位形如 202607W5）
        const monthly = sameDay.filter(r => !/W\d/.test(r['ContractMonth(Week)'] || ''));
        if (monthly.length) sameDay = monthly;
    }
    const valid = sameDay.filter(r => toNumber(r.Last) > 0);
    if (!valid.length) return null;
    // preferSession='day' 供每日快照使用，讓退路的取價原則與即時行情一致
    const wanted = preferSession === 'day' ? '一般' : '盤後';
    const pick = valid.find(r => r.TradingSession === wanted) || valid[0];
    const last = toNumber(pick.Last);
    const change = toNumber(pick.Change);
    return {
        price: last,
        prevClose: change === null ? last : last - change,
        session: pick.TradingSession === '盤後' ? 'night' : 'day',
        contractMonth: pick['ContractMonth(Week)'],
        sourceDate: latest,
        stale: true            // 這是每日收盤資料，不是即時報價
    };
};

/**
 * 一筆部位的均價，由它底下所有「建倉」交易紀錄的加權平均算出。
 *
 * 這是部位均價的定義式：部分平倉不改變剩餘口數的平均成本（本專案不做每日結算，
 * 一路用建倉價扛到出場），所以只要建倉紀錄齊全，均價就能精確重算 —— 與順序無關、
 * 與中間平掉幾口無關。這比「記下併入前的樣子」(previousState) 可靠，因為後者在
 * 第二次撤銷時就失準了。
 *
 * 回傳 null 的情況（呼叫端必須改為不動均價並告知使用者）：
 *   - 沒有任何建倉紀錄：轉倉產生的部位只寫 type:'rollover'，沒有 open 紀錄
 *   - 任一筆沒有有效價格或口數：舊資料可能缺欄位
 * 寧可不動均價，也不要寫進一個算錯的值。
 */
export const vwapOfOpens = (opens = []) => {
    if (!Array.isArray(opens) || !opens.length) return null;
    let lots = 0, notional = 0;
    for (const o of opens) {
        const c = Number(o && o.contracts);
        const p = Number(o && (o.price !== undefined ? o.price : o.entryPrice));
        if (!(c > 0) || !(p > 0)) return null;
        lots += c;
        notional += p * c;
    }
    return { contracts: lots, entryPrice: Number((notional / lots).toFixed(4)) };
};

/**
 * 刪除一筆「建倉」紀錄時，對它指向的部位要做什麼。undoOpenPlan 的完整版：
 * 除了決定「刪除還是只扣掉這筆」，還負責在能精確重算時把均價一起修正。
 *
 * survivingOpens 是**扣掉這一筆之後**，同一個部位底下剩餘的建倉紀錄。
 * 只有在「剩餘建倉紀錄的口數總和，恰好等於部位扣除後的口數」時才重算均價 ——
 * 不相等代表這個部位還有來源不明的口數（轉倉來的、或舊資料缺紀錄），
 * 此時重算會算出一個漂亮但錯誤的均價，比留著舊均價加警告更糟。
 * 這個檢查同時也正確涵蓋了「部分平倉過」的情形。
 *
 * @returns {{action:'delete'|'subtract'|'missing', lots:number,
 *            marginDelta:number, entryPrice:number|null, note:string|null}}
 */
export const undoOpenEffect = ({ position, tx, survivingOpens = [] } = {}) => {
    const exists = !!position;
    const base = undoOpenPlan({
        exists,
        currentContracts: exists ? position.contracts : 0,
        txContracts: tx && tx.contracts
    });
    if (base.action !== 'subtract') {
        return { ...base, marginDelta: 0, entryPrice: null, note: null };
    }
    const marginDelta = -(Number(tx.marginUsed) || 0);
    const remaining = (Number(position.contracts) || 0) - base.lots;
    const vwap = vwapOfOpens(survivingOpens);
    if (vwap && vwap.contracts === remaining) {
        return {
            ...base, marginDelta, entryPrice: vwap.entryPrice,
            note: `已扣掉這筆的 ${base.lots} 口與保證金，並由其餘建倉紀錄重算均價`
        };
    }
    return {
        ...base, marginDelta, entryPrice: null,
        note: `已扣掉這筆的 ${base.lots} 口與保證金。` +
              '但這個部位的口數無法完全由建倉紀錄還原（可能有轉倉來的口數），' +
              '均價維持原值，請自行核對'
    };
};

/**
 * 合併部位時，要把哪些交易紀錄的「部位指標」改指向保留下來的那一筆。
 *
 * 期貨交易紀錄有三個欄位存著部位 id：
 *   positionId     建倉（open）指向它建出來的部位
 *   oldPositionId  平倉／轉倉指向被動到的原部位
 *   newPositionId  轉倉指向它產生的遠月部位
 * 合併會刪掉其中幾個部位文件，這些欄位若不跟著改，撤銷時會指向不存在的文件 ——
 * 而各個撤銷分支對「文件不存在」的反應不一樣，最糟的是平倉撤銷會**重建**一筆部位，
 * 於是同一批口數同時存在合併後的部位和重建出來的部位裡（重複計算）。
 *
 * 只處理「被合併掉的部位」。被平倉平掉而消失的部位不在 fromIds 裡（它早就不在
 * 部位列表上了），所以不會把已結束的部位誤接到別人身上。
 *
 * @returns {Object|null} 要寫進這筆 tx 的欄位；null 表示這筆不用動
 */
export const repointTx = (tx, fromIds, toId) => {
    if (!tx || !toId) return null;
    const from = fromIds instanceof Set ? fromIds : new Set(fromIds || []);
    const patch = {};
    for (const f of ['positionId', 'oldPositionId', 'newPositionId']) {
        if (tx[f] && from.has(tx[f]) && tx[f] !== toId) patch[f] = toId;
    }
    return Object.keys(patch).length ? patch : null;
};
