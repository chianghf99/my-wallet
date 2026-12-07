// 資產估值的共用計算邏輯
//
// 為什麼要有這個檔案：估值公式原本同時存在於兩個地方 —— 前端的 computed（js/main.js）
// 與排程快照（scripts/snapshot.mjs）。只改其中一邊，排程就會默默寫入用舊公式算出來的
// 歷史紀錄，走勢圖上出現對不起來的數字，而且不會有任何錯誤訊息。
// 這裡集中管理，兩邊都 import 同一份。
//
// 全部都是純函式：輸入純資料、輸出數字，不依賴 Vue、不依賴 Firebase，
// 因此可以直接寫測試驗證（見 scripts/test-valuation.mjs）。
//
// 慣例：所有 rate 參數皆為 USD → TWD 匯率；回傳值除另有註明外一律為台幣。

const num = v => (typeof v === 'number' && isFinite(v) ? v : 0);

/** 幣別換算係數：美元部位要乘上匯率，台幣部位為 1 */
const rateFor = (item, rate) => (item && item.currency === 'USD' ? rate : 1);

// --- 股票 ---

/** 單一市場的市值、成本、股息與未實現損益（原幣別，不做匯率換算） */
export const calcStats = (list = []) => {
    let value = 0, cost = 0, dividend = 0;
    for (const s of list) {
        value += num(s.currentPrice) * num(s.shares);
        cost += num(s.avgCost) * num(s.shares);
        dividend += num(s.dividends);
    }
    return { value, cost, dividend, pnl: value - cost };
};

/** 曝險市值：槓桿 ETF（正2 等）以 multiplier 放大，反映真實市場曝險（原幣別） */
export const calcStockExposure = (list = []) =>
    list.reduce((acc, s) => acc + num(s.currentPrice) * num(s.shares) * (num(s.multiplier) || 1), 0);

/**
 * 依個股的 currentPrice 與 official previousClose 計算單日漲跌（原幣別）。
 *
 * 為什麼不用 history 的 prevDayData.usPnL 相減：
 * 1) 美股收盤在台北凌晨 04:00~05:00，history 依台北日曆日切分，在跨午夜、週末、
 *    或盤中看過網頁時會對到錯的交易日甚至變成 0。
 * 2) 只要前一天有買賣股票（未實現損益轉成已實現），前後兩天相減會把賣出誤算成當日虧損。
 * 用各檔股票自帶的 previousClose（由 Yahoo / 證交所回傳的前一交易日收盤價）才能
 * 精確對齊各市場自己的交易日。
 *
 * 缺 previousClose 或 currentPrice 的個股會被跳過（不納入分子與分母），
 * 避免手動建檔尚未抓報價時被算成 +100% 漲幅。
 */
export const calcDailyChange = (list = []) => {
    let diff = 0, prevValue = 0, counted = 0;
    for (const s of list) {
        const cur = num(s && s.currentPrice);
        const prev = num(s && s.previousClose);
        const shares = num(s && s.shares);
        if (cur > 0 && prev > 0 && shares > 0) {
            diff += (cur - prev) * shares;
            prevValue += prev * shares;
            counted++;
        }
    }
    return {
        diff,
        prevValue,
        pct: prevValue > 0 ? (diff / prevValue) * 100 : 0,
        hasData: counted > 0
    };
};

// --- 美股 23 小時交易（23/5）時段與盤外參考報價 ---

/**
 * 判斷美股目前所處的 23/5 交易時段（依美東時間 America/New_York，自動處理夏／冬令）。
 *
 * 23/5 週期（美東時間 ET）：
 *   - 週日 21:00 ～ 週五 20:00 連續交易，僅週一～週四 20:00–21:00 維護休市 1 小時
 *   - 夜盤 23H：21:00–04:00（週日～週四夜起）
 *   - 盤前（Pre）：04:00–09:30（週一～週五）
 *   - 正規盤（Regular）：09:30–16:00（週一～週五）
 *   - 盤後（Post）：16:00–20:00（週一～週五）
 *   - 週末休市：週五 20:00 ～ 週日 21:00
 *
 * 週末或維護休市時 quoteLabel 回傳「盤後」，避免休市期間對著最後盤外價標示「夜盤」造成仍在撮合的錯覺。
 *
 * @param {Date|number} [now=new Date()]
 * @returns {{ code: string, label: string, quoteLabel: string, isExtended: boolean, isTrading: boolean }}
 */
export const getUsMarketSession = (now = new Date()) => {
    const d = now instanceof Date ? now : new Date(now);
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).formatToParts(d);
    const get = (type) => (parts.find(p => p.type === type) || {}).value;
    const weekday = get('weekday');
    const hour = Number(get('hour')) % 24;
    const minute = Number(get('minute'));
    const totalMin = hour * 60 + minute;

    const OVERNIGHT = { code: 'overnight', label: '夜盤 23H', quoteLabel: '夜盤', isExtended: true, isTrading: true };
    const PRE = { code: 'pre', label: '盤前', quoteLabel: '盤前', isExtended: true, isTrading: true };
    const REGULAR = { code: 'regular', label: '正規盤', quoteLabel: '正規盤', isExtended: false, isTrading: true };
    const POST = { code: 'post', label: '盤後', quoteLabel: '盤後', isExtended: true, isTrading: true };
    const MAINT = { code: 'maintenance', label: '維護休市', quoteLabel: '盤後', isExtended: true, isTrading: false };
    const CLOSED = { code: 'closed', label: '週末休市', quoteLabel: '盤後', isExtended: true, isTrading: false };

    if (weekday === 'Sat') return CLOSED;
    if (weekday === 'Sun') return totalMin >= 21 * 60 ? OVERNIGHT : CLOSED;

    if (totalMin < 4 * 60) return OVERNIGHT;
    if (totalMin < 9 * 60 + 30) return PRE;
    if (totalMin < 16 * 60) return REGULAR;
    if (totalMin < 20 * 60) return POST;

    if (weekday === 'Fri') return CLOSED;
    return totalMin < 21 * 60 ? MAINT : OVERNIGHT;
};

/**
 * 檢查個股是否具備有效且未過期的盤外（夜盤／盤前／盤後）參考價。
 * 強制比對 extendedBasePrice === currentPrice，防止隔日排程寫入新正規收盤價後殘留舊夜盤價。
 */
export const hasValidExtendedPrice = (stock) => {
    const cur = num(stock && stock.currentPrice);
    const ext = num(stock && stock.extendedPrice);
    const base = num(stock && stock.extendedBasePrice);
    return cur > 0 && ext > 0 && base > 0
        && Math.abs(base - cur) < 1e-6
        && Math.abs(ext - cur) >= 0.005;
};

/**
 * 計算美股投資組合在盤外時段相對正規收盤價（currentPrice）的浮動損益。
 *
 * 僅統計「extendedBasePrice === currentPrice」的未過期資料；
 * 無盤外價差（例如冷門 ETF）但同基準的標的仍計入分母 baseValue，避免百分比虛高，
 * 而 hasData 僅在至少有一檔出現 >= 0.005 價差時為 true。
 */
export const calcExtendedChange = (list = []) => {
    let diff = 0, baseValue = 0, counted = 0, movedCount = 0;
    for (const s of list) {
        const cur = num(s && s.currentPrice);
        const ext = num(s && s.extendedPrice);
        const base = num(s && s.extendedBasePrice);
        const shares = num(s && s.shares);
        if (cur > 0 && shares > 0 && ext > 0 && base > 0 && Math.abs(base - cur) < 1e-6) {
            baseValue += cur * shares;
            const delta = Math.abs(ext - cur) >= 0.005 ? (ext - cur) : 0;
            diff += delta * shares;
            if (delta !== 0) movedCount++;
            counted++;
        }
    }
    return {
        diff,
        baseValue,
        pct: baseValue > 0 ? (diff / baseValue) * 100 : 0,
        hasData: movedCount > 0,
        counted,
        movedCount
    };
};

/**
 * 解析 Yahoo v8 chart 回應為標準報價結構。
 *
 * derivePrevFromSeries：range 不是 1d 時，meta.chartPreviousClose 指的是
 * 「整段區間起點之前」的收盤，不是昨收（實測 SSO 5d 給 72.2，昨收其實是 69.61，
 * 直接拿來算漲跌幅會差到 -3% 對 +0.56%）。這種情況要自己從收盤序列取倒數第二筆。
 *
 * 為什麼不讀 meta.fulldayChange / fulldayChangePercent：
 * 2026-12-07 週日 23H 夜盤實測 NVDA 的 meta.fulldayPrice 會即時跳動，
 * 但 fulldayChange 仍卡在週五盤後差值，因此只取 fulldayPrice 當 extendedPrice，
 * 漲跌一律自行以 extendedPrice - regularMarketPrice 計算。
 */
export const parseYahooChartMeta = (json, derivePrevFromSeries = false) => {
    const r = json && json.chart && json.chart.result && json.chart.result[0];
    const meta = r && r.meta;
    if (!meta || !(meta.regularMarketPrice > 0)) return null;
    // previousClose 實測可能是 null，少了 chartPreviousClose 退路
    // 昨收會等於現價，整排漲跌幅都變成 0%
    let prev = meta.previousClose || meta.chartPreviousClose;
    if (derivePrevFromSeries) {
        const q = r.indicators && r.indicators.quote && r.indicators.quote[0];
        const closes = ((q && q.close) || []).filter(c => c !== null && c !== undefined);
        if (closes.length >= 2) prev = closes[closes.length - 2];
    }
    const extendedPrice = (typeof meta.fulldayPrice === 'number' && isFinite(meta.fulldayPrice) && meta.fulldayPrice > 0)
        ? meta.fulldayPrice
        : null;
    return {
        regularMarketPrice: meta.regularMarketPrice,
        previousClose: prev || meta.regularMarketPrice,
        extendedPrice,
        name: meta.shortName || meta.longName || ''
    };
};

// --- 現金 / 房地產 / 基金 ---

export const calcCashValue = (cash = {}, rate) => num(cash.twd) + num(cash.usd) * rate;

export const calcRealEstateMarket = (list = []) =>
    list.reduce((acc, re) => acc + num(re.marketValue), 0);

export const calcFundsValue = (list = []) =>
    list.reduce((acc, f) => acc + num(f.currentValue) * 1, 0);

/** 基金市值（含匯率換算） */
export const calcFundsValueTwd = (list = [], rate) =>
    list.reduce((acc, f) => acc + num(f.currentValue) * rateFor(f, rate), 0);

export const calcFundsCostTwd = (list = [], rate) =>
    list.reduce((acc, f) => acc + num(f.costBasis) * rateFor(f, rate), 0);

// --- 借款 ---

export const activeLoans = (loans = []) => loans.filter(l => l.status !== 'archived');

/** 總負債：所有未封存帳戶 */
export const calcTotalLoan = (loans = []) =>
    activeLoans(loans).reduce((acc, l) => acc + num(l.balance), 0);

/** 金融負債：排除非投資用途的房貸（自住房貸不算在槓桿裡） */
export const calcFinancialLoans = (loans = []) =>
    activeLoans(loans)
        .filter(l => l.isInvestmentUse === true || l.type !== 'realestate')
        .reduce((acc, l) => acc + num(l.balance), 0);

// --- 期貨 ---

export const calcFuturesUnrealizedPnl = (positions = [], rate) =>
    positions.reduce((acc, p) => {
        const diff = p.direction === 'long'
            ? num(p.currentPrice) - num(p.entryPrice)
            : num(p.entryPrice) - num(p.currentPrice);
        return acc + diff * num(p.contracts) * num(p.multiplier) * rateFor(p, rate);
    }, 0);

/** 保證金帳戶現金（不含未實現損益） */
export const calcFuturesMarginCash = (margin = {}, rate) => num(margin.twd) + num(margin.usd) * rate;

/** 期貨權益 = 保證金現金 + 未實現損益 */
export const calcFuturesEquity = (margin, positions, rate) =>
    calcFuturesMarginCash(margin, rate) + calcFuturesUnrealizedPnl(positions, rate);

export const calcFuturesMarginUsed = (positions = [], rate) =>
    positions.reduce((acc, p) => acc + num(p.marginUsed) * rateFor(p, rate), 0);

/** 合約總值（名目曝險） */
export const calcFuturesExposure = (positions = [], rate) =>
    positions.reduce((acc, p) =>
        acc + num(p.currentPrice) * num(p.contracts) * num(p.multiplier) * rateFor(p, rate), 0);

/**
 * 期貨部位對整體曝險的貢獻。
 * 合約總值之外，還要加上保證金帳戶裡尚未動用的閒置資金 —— 那筆錢屬於金融資產，
 * 不計入的話曝險比會被低估。
 */
export const calcFuturesExposureContribution = (margin, positions, rate) => {
    const equity = calcFuturesEquity(margin, positions, rate);
    const used = calcFuturesMarginUsed(positions, rate);
    return calcFuturesExposure(positions, rate) + Math.max(0, equity - used);
};

// 台指期系列代號（TX 大台、MTX/MXF 小台、TMF 微台），用來估算台指每點價值與可扛點數
const isTaiexFutures = (sym) => {
    const s = String(sym || '').toUpperCase();
    return s.startsWith('TX') || s.startsWith('MTX') || s.startsWith('MXF') || s.startsWith('TMF');
};

/**
 * 統一計算期貨頁與資金管理頁共用的風控與曝險指標（全部換算為台幣）。
 *
 * 為什麼集中算：
 * 原本期貨頁（>=150% 安全 / 120% 危險）與資金管理頁（>=100% 充足 / 77% 維持 / 25% 強平）
 * 分級標準打架，同一個風險指標切分頁會看到互相矛盾的標籤；且可動用保證金、追繳／強平緩衝、
 * 多空淨曝險與台指每點價值都需要一致的計算邏輯。
 */
export const calcFuturesRiskMetrics = (margin = {}, positions = [], rate = 1) => {
    const equity = calcFuturesEquity(margin, positions, rate);
    const initialMargin = calcFuturesMarginUsed(positions, rate);
    const maintenanceMargin = initialMargin * 0.77;
    const forceCloseMargin = initialMargin * 0.25;
    const excessMargin = equity - initialMargin;
    const riskRatio = initialMargin > 0 ? (equity / initialMargin) * 100 : 0;

    let riskLevel = {
        key: 'none',
        label: '',
        textClass: 'text-gray-400',
        badgeClass: 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-400',
        barClass: 'bg-gray-400',
    };
    if (initialMargin > 0) {
        if (riskRatio < 25) {
            riskLevel = {
                key: 'force-close',
                label: '強制平倉',
                textClass: 'text-red-600 dark:text-red-400',
                badgeClass: 'bg-red-100 text-red-800 dark:bg-red-950/40 dark:text-red-400',
                barClass: 'bg-red-600',
            };
        } else if (riskRatio < 77) {
            riskLevel = {
                key: 'margin-call',
                label: '低於維持',
                textClass: 'text-red-600 dark:text-red-400',
                badgeClass: 'bg-red-100 text-red-800 dark:bg-red-950/40 dark:text-red-400',
                barClass: 'bg-red-500',
            };
        } else if (riskRatio < 120) {
            riskLevel = {
                key: 'danger',
                label: '危險',
                textClass: 'text-red-500 dark:text-red-400',
                badgeClass: 'bg-red-100 text-red-800 dark:bg-red-950/30 dark:text-red-400',
                barClass: 'bg-red-500',
            };
        } else if (riskRatio < 150) {
            riskLevel = {
                key: 'warn',
                label: '警戒',
                textClass: 'text-orange-500 dark:text-orange-400',
                badgeClass: 'bg-orange-100 text-orange-800 dark:bg-orange-950/30 dark:text-orange-400',
                barClass: 'bg-orange-400',
            };
        } else {
            riskLevel = {
                key: 'safe',
                label: '安全',
                textClass: 'text-emerald-600 dark:text-emerald-400',
                badgeClass: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-400',
                barClass: 'bg-emerald-500',
            };
        }
    }

    let longExposure = 0;
    let shortExposure = 0;
    let taiexPointValue = 0;
    for (const p of positions) {
        const val = num(p && p.currentPrice) * num(p && p.contracts) * num(p && p.multiplier) * rateFor(p, rate);
        const isLong = p && p.direction === 'long';
        if (isLong) longExposure += val;
        else shortExposure += val;

        if (p && isTaiexFutures(p.symbol)) {
            const pv = num(p.contracts) * num(p.multiplier);
            taiexPointValue += isLong ? pv : -pv;
        }
    }

    const grossExposure = longExposure + shortExposure;
    const netExposure = longExposure - shortExposure;
    const bufferToCall = initialMargin > 0 ? equity - maintenanceMargin : 0;
    const bufferToForceClose = initialMargin > 0 ? equity - forceCloseMargin : 0;
    const absTaiexPv = Math.abs(taiexPointValue);

    return {
        equity,
        initialMargin,
        maintenanceMargin,
        excessMargin,
        riskRatio,
        riskLevel,
        bufferToCall,
        bufferToForceClose,
        grossExposure,
        longExposure,
        shortExposure,
        netExposure,
        taiexPointValue,
        taiexNetSmallLots: taiexPointValue / 50,
        taiexBufferPointsCall: (initialMargin > 0 && absTaiexPv > 0) ? Math.floor(bufferToCall / absTaiexPv) : null,
        taiexBufferPointsForce: (initialMargin > 0 && absTaiexPv > 0) ? Math.floor(bufferToForceClose / absTaiexPv) : null,
    };
};

// --- 彙總 ---

/**
 * 一次算出所有衍生指標。
 *
 * @param {object} p
 * @param {Array}  p.twStocks   台股持倉
 * @param {Array}  p.usStocks   美股持倉
 * @param {object} p.cash       { twd, usd }
 * @param {Array}  p.loans      借款帳戶
 * @param {Array}  p.realEstate 房地產
 * @param {Array}  p.funds      基金
 * @param {Array}  p.futuresPositions
 * @param {object} p.futuresMargin  { twd, usd }
 * @param {number} p.rate       USD → TWD
 */
export const computePortfolio = ({
    twStocks = [], usStocks = [], cash = {}, loans = [], realEstate = [],
    funds = [], futuresPositions = [], futuresMargin = {}, rate = 1
} = {}) => {
    const twStats = calcStats(twStocks);
    const usStats = calcStats(usStocks);

    const stockValue = twStats.value + usStats.value * rate;
    const cashValue = calcCashValue(cash, rate);
    const realEstateValue = calcRealEstateMarket(realEstate);
    const fundsValue = calcFundsValueTwd(funds, rate);
    const fundsCost = calcFundsCostTwd(funds, rate);
    const fundsPnl = fundsValue - fundsCost;

    const futuresUnrealizedPnl = calcFuturesUnrealizedPnl(futuresPositions, rate);
    const futuresEquity = calcFuturesMarginCash(futuresMargin, rate) + futuresUnrealizedPnl;
    const futuresExposureContribution = calcFuturesExposureContribution(futuresMargin, futuresPositions, rate);

    const totalLoan = calcTotalLoan(loans);
    const financialLoans = calcFinancialLoans(loans);

    const stockExposure = calcStockExposure(twStocks) + calcStockExposure(usStocks) * rate;

    const grandTotalAssets = stockValue + cashValue + realEstateValue + futuresEquity + fundsValue;
    const grandTotalValue = grandTotalAssets - totalLoan;
    const grandTotalExposure = stockExposure + cashValue + realEstateValue + futuresExposureContribution + fundsValue;
    // v5.19.0: 基金損益納入總未實現損益。基金有成本與現值，損益算得出來，
    // 先前遺漏會讓「總未實現損益」與「每月獲利總結」看不到基金的漲跌。
    const grandTotalPnL = twStats.pnl + usStats.pnl * rate + futuresUnrealizedPnl + fundsPnl;

    // 金融資產／負債刻意排除房地產與自住房貸，避免房產市值稀釋掉真實的投資槓桿。
    // v5.19.0: 基金改為納入 —— 它是流動的金融資產，排除它會讓分母偏小、槓桿比看起來比實際高。
    const financialAssets = stockValue + cashValue + futuresEquity + fundsValue;
    const financialNetWorth = financialAssets - financialLoans;
    // 基金以 1 倍計入曝險（與現金相同，無槓桿放大）
    const financialExposure = stockExposure + cashValue + futuresExposureContribution + fundsValue;

    return {
        twStats, usStats,
        stockValue, cashValue, realEstateValue, fundsValue, fundsCost, fundsPnl,
        futuresUnrealizedPnl, futuresEquity, futuresExposureContribution,
        totalLoan, financialLoans,
        grandTotalAssets, grandTotalValue, grandTotalExposure, grandTotalPnL,
        financialAssets, financialNetWorth, financialExposure,
        // 淨資產為零或負數時沒有有意義的倍率，回傳 1 當中性值
        leverageRatio: financialNetWorth > 0 ? financialAssets / financialNetWorth : 1,
        exposureRatio: financialNetWorth > 0 ? financialExposure / financialNetWorth : 1,
        positionExposureMultiplier: financialAssets > 0 ? financialExposure / financialAssets : 1
    };
};

/**
 * 從歷史快照還原「持倉曝險倍率」的時間序列。
 *
 * 快照存的是 leverage = 金融資產/金融淨資產 (A/N) 與 exposure = 金融總曝險/金融淨資產 (E/N)。
 * 兩者相除 N 就約掉：exposure / leverage = E/A = 持倉曝險倍率。
 * 所以不需要為了畫趨勢圖補寫任何新欄位，既有的每一筆快照都還原得出來。
 *
 * 缺 leverage/exposure 的早期快照（或 leverage <= 0 的異常值）一律略過並計數，
 * 寧可線短一點，也不要用猜的值把圖補滿。
 *
 * @param {Array} rows 依日期排序的快照
 * @returns {{points: Array<{date: string, pos: number}>, stats: object}}
 */
export const buildExposureTrend = (rows = []) => {
    const points = [];
    let skipped = 0;
    for (const x of rows) {
        const lev = Number(x && x.leverage);
        const exp = Number(x && x.exposure);
        if (!isFinite(lev) || !isFinite(exp) || lev <= 0) { skipped++; continue; }
        points.push({ date: x.date, pos: exp / lev });
    }
    const vals = points.map(p => p.pos);
    return {
        points,
        stats: {
            count: points.length,
            partial: skipped,
            first: vals.length ? vals[0] : null,
            last: vals.length ? vals[vals.length - 1] : null,
            min: vals.length ? Math.min(...vals) : null,
            max: vals.length ? Math.max(...vals) : null,
            avg: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null
        }
    };
};

// 解析 'YYYY-MM-DD' 為 UTC 午夜毫秒，供計算 TWR 區間天數與年化用
const parseDateUtcMs = (ymd) => {
    if (typeof ymd !== 'string') return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
    if (!m) return null;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
};

/**
 * 計算區間的時間加權報酬率（TWR, Time-Weighted Return）與純投資損益。
 *
 * 為什麼改用 TWR：
 * 1) 總淨資產含房地產會嚴重稀釋投資報酬率，因此應分市場（台幣投資池、純台股、美股原幣）
 *    排除房地產單獨計算。
 * 2) 簡易分母 `|startVal| + max(0, netFlow)` 會在年底大額入金或期中大額出金時失真；
 *    TWR 將每日子期報酬串乘，完全排除出入金時間點的扭曲，可直接與 0050 / SPY 對照。
 *
 * 日內資金流近似：
 * 無出入金的日子（cf === 0）分母即為 prevVal（標準 TWR）；
 * 有出入金的日子採用日內中點 `prevVal + 0.5 * cf`（Modified Dietz），避免盤前大額入金
 * 當天漲跌 1% 卻除以極小的昨日餘額而爆出離群值。
 *
 * @param {Array<{date: string, value: number}>} series 依日期升冪排列的每日資產數值
 * @param {Array<{date: string, amount: number}>} flows 外部資金流（正=入金、負=出金）
 */
export const calcTwr = (series = [], flows = []) => {
    const clean = (series || [])
        .filter(x => x && typeof x.date === 'string' && isFinite(Number(x.value)))
        .map(x => ({ date: x.date, value: Number(x.value) }));

    if (clean.length < 2) {
        const only = clean.length === 1 ? clean[0].value : null;
        return {
            valid: false,
            twrPct: null,
            annualizedPct: null,
            pnlAmount: only !== null ? 0 : null,
            netFlow: 0,
            startVal: only,
            endVal: only,
            days: 0
        };
    }

    const startDate = clean[0].date;
    const endDate = clean[clean.length - 1].date;
    const sortedFlows = (flows || [])
        .filter(f => f && typeof f.date === 'string' && isFinite(Number(f.amount)) && f.date >= startDate && f.date <= endDate)
        .map(f => ({ date: f.date, amount: Number(f.amount) }));

    let factor = 1;
    let totalNetFlow = 0;
    let countedSteps = 0;

    for (let i = 1; i < clean.length; i++) {
        const prev = clean[i - 1];
        const curr = clean[i];
        // 將 (prev.date, curr.date] 之間的所有資金進出歸入這個子期（中間漏拍快照也能精準涵蓋）
        // 第一步另外包含起始日當天（在起始快照之後才發生的）資金流，由呼叫端預先過濾好才傳入 flows
        let cf = 0;
        for (const f of sortedFlows) {
            if (i === 1 ? (f.date >= prev.date && f.date <= curr.date) : (f.date > prev.date && f.date <= curr.date)) {
                cf += f.amount;
            }
        }
        totalNetFlow += cf;

        const denom = prev.value + 0.5 * cf;
        if (prev.value > 0 && denom > 0) {
            const sub = (curr.value - prev.value - cf) / denom;
            if (1 + sub > 0) {
                factor *= (1 + sub);
                countedSteps++;
            }
        }
    }

    const startVal = clean[0].value;
    const endVal = clean[clean.length - 1].value;
    const pnlAmount = endVal - startVal - totalNetFlow;
    const twr = factor - 1;
    const startMs = parseDateUtcMs(startDate);
    const endMs = parseDateUtcMs(endDate);
    const days = (startMs !== null && endMs !== null) ? Math.max(0, Math.round((endMs - startMs) / 86400000)) : 0;
    const annualizedPct = (countedSteps > 0 && days >= 365 && factor > 0)
        ? (Math.pow(factor, 365 / days) - 1) * 100
        : null;

    return {
        valid: countedSteps > 0,
        twrPct: countedSteps > 0 ? twr * 100 : null,
        annualizedPct,
        pnlAmount,
        netFlow: totalNetFlow,
        startVal,
        endVal,
        days
    };
};

/**
 * 將 Yahoo Finance v8 chart API 的回傳解析為依日期升冪排列的每日還原收盤價序列。
 * 優先取 `indicators.adjclose[0].adjclose`（自動還原配息再投入與拆股，對 0050 / VOO 至關重要），
 * 單日缺值時退回 `indicators.quote[0].close`。
 *
 * @param {object} json Yahoo v8 chart JSON
 * @param {string} [fallbackTz='Asia/Taipei'] 無法取得交易所時區時的預設時區
 * @param {number} [shiftDays=0] 日期平移天數（美股收盤為台北次日清晨 04:00–05:00，傳 1 可對齊台北 14:30 每日快照）
 * @returns {Array<{date: string, price: number}>}
 */
export const parseYahooHistory = (json, fallbackTz = 'Asia/Taipei', shiftDays = 0) => {
    const result = json && json.chart && Array.isArray(json.chart.result) ? json.chart.result[0] : null;
    if (!result || !Array.isArray(result.timestamp)) return [];
    const tz = (result.meta && result.meta.exchangeTimezoneName) || fallbackTz;
    const adj = result.indicators && result.indicators.adjclose && result.indicators.adjclose[0] && result.indicators.adjclose[0].adjclose;
    const close = result.indicators && result.indicators.quote && result.indicators.quote[0] && result.indicators.quote[0].close;

    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    const shiftYmd = (ymd) => {
        if (!shiftDays) return ymd;
        const ms = parseDateUtcMs(ymd);
        if (ms === null) return ymd;
        const d = new Date(ms + shiftDays * 86400000);
        const y = d.getUTCFullYear();
        const m = String(d.getUTCMonth() + 1).padStart(2, '0');
        const day = String(d.getUTCDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    };
    const byDate = new Map();
    for (let i = 0; i < result.timestamp.length; i++) {
        const ts = result.timestamp[i];
        if (!isFinite(ts)) continue;
        const rawAdj = Array.isArray(adj) ? adj[i] : null;
        const rawClose = Array.isArray(close) ? close[i] : null;
        const price = (rawAdj !== null && rawAdj !== undefined && isFinite(Number(rawAdj)) && Number(rawAdj) > 0)
            ? Number(rawAdj)
            : ((rawClose !== null && rawClose !== undefined && isFinite(Number(rawClose)) && Number(rawClose) > 0) ? Number(rawClose) : null);
        if (price === null) continue;
        const ymd = shiftYmd(fmt.format(new Date(ts * 1000)));
        byDate.set(ymd, price);
    }
    return Array.from(byDate.entries())
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([date, price]) => ({ date, price }));
};

const findPriceOnOrBefore = (prices, targetDate, maxForwardFallbackDays = 10) => {
    if (!prices.length) return null;
    let lo = 0, hi = prices.length - 1, ans = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (prices[mid].date <= targetDate) { ans = mid; lo = mid + 1; }
        else hi = mid - 1;
    }
    if (ans !== -1) return prices[ans].price;
    // 若快照起點剛好早於第一筆交易日數天（例如連假起算），允許短距離向後對齊第一筆報價
    const tMs = parseDateUtcMs(targetDate);
    const fMs = parseDateUtcMs(prices[0].date);
    if (tMs !== null && fMs !== null && (fMs - tMs) <= maxForwardFallbackDays * 86400000) {
        return prices[0].price;
    }
    return null;
};

const findPriceOnOrAfter = (prices, targetDate) => {
    if (!prices.length) return null;
    let lo = 0, hi = prices.length - 1, ans = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (prices[mid].date >= targetDate) { ans = mid; hi = mid - 1; }
        else lo = mid + 1;
    }
    if (ans !== -1) return prices[ans].price;
    return findPriceOnOrBefore(prices, targetDate);
};

/**
 * 影子大盤模擬（Public Market Equivalent, PME）：
 * 假設在期初把相同金額全數買入基準標的（如 0050.TW 或 VOO），且每次外部出入金都於
 * 同日（遇假日順延至次一交易日）按還原收盤價買入／賣出基準標的，計算期末價值與損益差。
 *
 * 若使用者大幅跑贏大盤且大額提領，導致模擬部位賣完仍有剩餘提領需求，
 * 多出的提領額記為 cashShortfall（不計大盤漲跌）並標記 depleted=true，
 * 確保 `simPnl = simEndVal - startVal - netFlow` 與 `excessPnl = actualPnl - simPnl` 恆等。
 *
 * @param {Array<{date: string, value: number}>} series 依日期升冪排列的每日帳戶快照
 * @param {Array<{date: string, amount: number}>} flows 外部出入金（正=入金、負=出金）
 * @param {Array<{date: string, price: number}>} priceHistory 依日期升冪排列的基準每日還原價
 */
export const calcBenchmarkSimulation = (series = [], flows = [], priceHistory = []) => {
    const clean = (series || [])
        .filter(x => x && typeof x.date === 'string' && isFinite(Number(x.value)))
        .map(x => ({ date: x.date, value: Number(x.value) }));
    const prices = (priceHistory || [])
        .filter(x => x && typeof x.date === 'string' && isFinite(Number(x.price)) && Number(x.price) > 0)
        .map(x => ({ date: x.date, price: Number(x.price) }))
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

    if (clean.length < 2 || prices.length < 2) {
        return {
            valid: false,
            benchmarkReturnPct: null,
            annualizedPct: null,
            simEndVal: null,
            simPnl: null,
            actualEndVal: clean.length ? clean[clean.length - 1].value : null,
            actualPnl: null,
            excessPnl: null,
            simSeries: [],
            netFlow: 0,
            startPrice: null,
            endPrice: null,
            depleted: false,
            days: 0
        };
    }

    const startDate = clean[0].date;
    const endDate = clean[clean.length - 1].date;
    const pStart = findPriceOnOrBefore(prices, startDate);
    const pEnd = findPriceOnOrBefore(prices, endDate);
    if (!(pStart > 0) || !(pEnd > 0)) {
        return {
            valid: false,
            benchmarkReturnPct: null,
            annualizedPct: null,
            simEndVal: null,
            simPnl: null,
            actualEndVal: clean[clean.length - 1].value,
            actualPnl: null,
            excessPnl: null,
            simSeries: [],
            netFlow: 0,
            startPrice: pStart,
            endPrice: pEnd,
            depleted: false,
            days: 0
        };
    }

    const sortedFlows = (flows || [])
        .filter(f => f && typeof f.date === 'string' && isFinite(Number(f.amount)) && f.date >= startDate && f.date <= endDate)
        .map(f => ({ date: f.date, amount: Number(f.amount) }))
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

    const startVal = clean[0].value;
    let shares = startVal > 0 ? startVal / pStart : 0;
    let cashShortfall = startVal < 0 ? -startVal : 0;
    let depleted = false;
    let totalNetFlow = 0;

    const simSeries = [{ date: startDate, value: startVal }];

    for (let i = 1; i < clean.length; i++) {
        const prev = clean[i - 1];
        const curr = clean[i];
        for (const f of sortedFlows) {
            const inStep = i === 1
                ? (f.date >= prev.date && f.date <= curr.date)
                : (f.date > prev.date && f.date <= curr.date);
            if (!inStep) continue;
            totalNetFlow += f.amount;
            const pFlow = findPriceOnOrAfter(prices, f.date) || findPriceOnOrBefore(prices, f.date);
            if (!(pFlow > 0)) continue;

            if (f.amount > 0) {
                let rem = f.amount;
                if (cashShortfall > 0) {
                    const pay = Math.min(cashShortfall, rem);
                    cashShortfall -= pay;
                    rem -= pay;
                }
                if (rem > 0) shares += rem / pFlow;
            } else if (f.amount < 0) {
                const need = -f.amount;
                const avail = shares * pFlow;
                if (need <= avail) {
                    shares -= need / pFlow;
                } else {
                    shares = 0;
                    cashShortfall += (need - avail);
                    depleted = true;
                }
            }
        }
        const pCurr = findPriceOnOrBefore(prices, curr.date) || pEnd;
        simSeries.push({ date: curr.date, value: shares * pCurr - cashShortfall });
    }

    const simEndVal = simSeries[simSeries.length - 1].value;
    const actualEndVal = clean[clean.length - 1].value;
    const simPnl = simEndVal - startVal - totalNetFlow;
    const actualPnl = actualEndVal - startVal - totalNetFlow;
    const excessPnl = actualPnl - simPnl;
    const benchmarkReturnPct = (pEnd / pStart - 1) * 100;

    const startMs = parseDateUtcMs(startDate);
    const endMs = parseDateUtcMs(endDate);
    const days = (startMs !== null && endMs !== null) ? Math.max(0, Math.round((endMs - startMs) / 86400000)) : 0;
    const annualizedPct = (days >= 365 && pEnd > 0 && pStart > 0)
        ? (Math.pow(pEnd / pStart, 365 / days) - 1) * 100
        : null;

    return {
        valid: true,
        benchmarkReturnPct,
        annualizedPct,
        simEndVal,
        simPnl,
        actualEndVal,
        actualPnl,
        excessPnl,
        simSeries,
        netFlow: totalNetFlow,
        startPrice: pStart,
        endPrice: pEnd,
        depleted,
        days
    };
};

/** 每日快照要寫進 Firestore 的欄位，由 computePortfolio 的結果整理而成 */
export const buildSnapshotFields = (input) => {
    const p = computePortfolio(input);
    return {
        totalVal: p.grandTotalValue,
        twVal: p.twStats.value,
        usVal: p.usStats.value,
        twCash: (input.cash && input.cash.twd) || 0,
        usCash: (input.cash && input.cash.usd) || 0,
        loan: p.totalLoan,
        totalPnL: p.grandTotalPnL,
        twPnL: p.twStats.pnl,
        usPnL: p.usStats.pnl,
        realestate: p.realEstateValue,
        funds: p.fundsValue,
        futures: p.futuresEquity,
        leverage: p.leverageRatio,
        exposure: p.exposureRatio,
        rate: input.rate
    };
};
