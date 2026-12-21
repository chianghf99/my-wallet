// js/utils/futures.js 的測試
//
// 測資直接取自期交所即時行情與開放資料的實際回應（2026-07-24 收盤後、07-27 凌晨查詢），
// 涵蓋幾個容易寫錯的地方：日盤／夜盤雙查詢、週契約不可誤認為近月、現貨列不可誤採。
//
// 執行：node scripts/test-futures.mjs

import {
    parseSymbolId, pickContract, pickFreshest, contractMonthOf,
    pickFromOpenData, TAIFEX_PRODUCTS, effectiveStamp, pickDaySessionFirst, isWithinDays, cnyesEntry, cnyesUrl, parseCnyesQuote,
    thirdWednesday, nextSettlementDate, settlementAfter, daysUntilSettlement, settlementStatusOf,
    splitPosition, mergePositions, mergeAllPositions, undoOpenPlan,
    undoOpenEffect, vwapOfOpens, repointTx,
    FUTURES_FEE_PRODUCTS, TAIFEX_TAX_RATES, normalizeFuturesFeeMap, futuresFeeRateOf, calcFuturesLegCost, calcFuturesRolloverCost,
    rolloverCostOf, summarizeRolloverCosts
} from '../js/utils/futures.js';

let fail = 0;
const check = (name, actual, expected) => {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (!ok) { fail++; console.log(`❌ ${name}\n     實得 ${JSON.stringify(actual)}\n     期望 ${JSON.stringify(expected)}`); }
    else console.log(`✅ ${name}`);
};

// --- SymbolID 解析 ---
check('CDFH6-F → 202608 日盤', parseSymbolId('CDFH6-F'), { product: 'CDF', contractMonth: '202608', session: 'day' });
check('CDFH6-M → 202608 夜盤', parseSymbolId('CDFH6-M'), { product: 'CDF', contractMonth: '202608', session: 'night' });
check('CDFC7-F → 202703', parseSymbolId('CDFC7-F'), { product: 'CDF', contractMonth: '202703', session: 'day' });
check('週契約 MX5G6-F 不解析', parseSymbolId('MX5G6-F'), null);
check('現貨 CDF-S 不解析', parseSymbolId('CDF-S'), null);
check('夜盤現貨 CDF-P 不解析', parseSymbolId('CDF-P'), null);

// --- 結算日 → 契約月份 ---
check('結算日 2026-08-19', contractMonthOf('2026-08-19'), '202608');
check('結算日空白', contractMonthOf(''), null);

// --- 小台清單：第一筆是週契約，近月不可挑到它 ---
const mxfDay = [
    { SymbolID: 'MXF-S',   DispCName: '小臺指現貨',      CLastPrice: '43654.84', CRefPrice: '44850.81', CDate: '20260724', CTime: '133315' },
    { SymbolID: 'MX5G6-F', DispCName: '小臺指期W5076',   CLastPrice: '43895.00', CRefPrice: '44803.00', CDate: '20260724', CTime: '134455' },
    { SymbolID: 'MX1H6-F', DispCName: '小臺指期W1086',   CLastPrice: '43655.00', CRefPrice: '44718.00', CDate: '20260724', CTime: '121628' },
    { SymbolID: 'MXFH6-F', DispCName: '小臺指期086',     CLastPrice: '43894.00', CRefPrice: '44912.00', CDate: '20260724', CTime: '134500' },
    { SymbolID: 'MXFI6-F', DispCName: '小臺指期096',     CLastPrice: '44075.00', CRefPrice: '45099.00', CDate: '20260724', CTime: '134457' }
];
const mxfNear = pickContract(mxfDay);
check('小台近月挑到 MXFH6-F 而非週契約', mxfNear && mxfNear.symbolId, 'MXFH6-F');
check('小台近月價格', mxfNear && mxfNear.price, 43894);
const mxfSep = pickContract(mxfDay, '202609');
check('指定 202609 挑到 MXFI6-F', mxfSep && mxfSep.symbolId, 'MXFI6-F');
check('查無該月份回傳 null', pickContract(mxfDay, '209912'), null);

// --- 時間戳校正：夜盤標記的是「開始日期」 ---
// 週五 15:00 開始的夜盤收在週六清晨 05:00，期交所回傳 CDate=週五、CTime=045959。
check('夜盤清晨收盤 → 日期進一天',
    effectiveStamp({ CDate: '20260724', CTime: '045959' }, 'night'), '20260725045959');
check('夜盤傍晚時段 → 不進位',
    effectiveStamp({ CDate: '20260727', CTime: '203015' }, 'night'), '20260727203015');
check('日盤不受影響',
    effectiveStamp({ CDate: '20260724', CTime: '134459' }, 'day'), '20260724134459');
check('月底跨月進位',
    effectiveStamp({ CDate: '20260731', CTime: '050000' }, 'night'), '20260801050000');

// --- 日盤 vs 夜盤取較新者（用 TMF 20260724 的實際回應）---
// 實際時序：週五日盤 13:44 收 43891 → 週五夜盤（週六 05:00 收）43378，夜盤才是最新。
const tmfDay = [{ SymbolID: 'TMFH6-F', CLastPrice: '43891.00', CRefPrice: '44912.00', CDate: '20260724', CTime: '134459' }];
const tmfNight = [{ SymbolID: 'TMFH6-M', CLastPrice: '43378.00', CRefPrice: '43891.00', CDate: '20260724', CTime: '045959' }];
const freshest = pickFreshest([pickContract(tmfDay, '202608'), pickContract(tmfNight, '202608')]);
check('收盤後：夜盤（週六05:00）勝過日盤（週五13:44）', freshest && freshest.session, 'night');
check('取到夜盤價格 43378', freshest && freshest.price, 43378);

// 盤中情境：週一日盤進行中，應勝過上週五的夜盤
const monDay = [{ SymbolID: 'TMFH6-F', CLastPrice: '44000.00', CRefPrice: '43378.00', CDate: '20260727', CTime: '103000' }];
const friNight = [{ SymbolID: 'TMFH6-M', CLastPrice: '43378.00', CRefPrice: '43891.00', CDate: '20260724', CTime: '045959' }];
const freshest2 = pickFreshest([pickContract(monDay, '202608'), pickContract(friNight, '202608')]);
check('盤中：當日日盤勝過上一個夜盤', freshest2 && freshest2.session, 'day');
check('取到盤中價格 44000', freshest2 && freshest2.price, 44000);

// 夜盤進行中：當晚 20:30 的夜盤應勝過當日日盤
const sameDayNight = [{ SymbolID: 'TMFH6-M', CLastPrice: '44200.00', CRefPrice: '44000.00', CDate: '20260727', CTime: '203015' }];
const freshest3 = pickFreshest([pickContract(monDay, '202608'), pickContract(sameDayNight, '202608')]);
check('夜盤進行中：夜盤勝出', freshest3 && freshest3.session, 'night');
check('取到夜盤價格 44200', freshest3 && freshest3.price, 44200);

// --- 開放資料退路 ---
// 日期改用相對於今天，否則測資一過期就會被時效檢查擋掉、測試隨時間失效
// 必須用「台北日期」產生測資，不能用執行機器的本地日期。
// isWithinDays 內部刻意換算成台北時間（期交所開放資料是以台北日期標記的），
// 測試若用本地日期，在 UTC 16:00 之後（台北已跨到隔天）兩邊就差一天，
// 「昨天在 1 天內」會變成 false。
//
// 實際踩過：CI 跑在 UTC，排定 06:37 的快照被 GitHub 延後到 17:52 才觸發，
// 測試關卡因此失敗、快照連續兩天沒有寫入。同一份程式在早上跑就正常，
// 所以看起來像「有時候會壞」。
const ymd = (offsetDays) => {
    const d = new Date(Date.now() + offsetDays * 86400000);
    const tp = new Date(d.getTime() + (8 * 60 + d.getTimezoneOffset()) * 60000);
    return `${tp.getFullYear()}${String(tp.getMonth() + 1).padStart(2, '0')}${String(tp.getDate()).padStart(2, '0')}`;
};
const D0 = ymd(0), D1 = ymd(-1), D9 = ymd(-9);
const openRows = [
    { Date: D0, Contract: 'CDF', 'ContractMonth(Week)': '202608', Last: '2362', Change: '-51', TradingSession: '一般' },
    { Date: D0, Contract: 'CDF', 'ContractMonth(Week)': '202608', Last: '2390', Change: '-23', TradingSession: '盤後' },
    { Date: D0, Contract: 'CDF', 'ContractMonth(Week)': '202609', Last: '2376', Change: '-54', TradingSession: '一般' },
    { Date: D1, Contract: 'CDF', 'ContractMonth(Week)': '202608', Last: '2413', Change: '10',  TradingSession: '一般' }
];
const od = pickFromOpenData(openRows, 'CDF', '202608');
check('開放資料：優先採用盤後', od && od.price, 2390);
check('開放資料：昨收 = 收盤 - 漲跌', od && od.prevClose, 2413);
const odSep = pickFromOpenData(openRows, 'CDF', '202609');
check('開放資料：指定 202609', odSep && odSep.price, 2376);

// 週契約在未指定月份時要被排除
const openWeekly = [
    { Date: D0, Contract: 'MTX', 'ContractMonth(Week)': '202607W5', Last: '43895', Change: '-908', TradingSession: '一般' },
    { Date: D0, Contract: 'MTX', 'ContractMonth(Week)': '202608',   Last: '43894', Change: '-1018', TradingSession: '一般' }
];
const odMtx = pickFromOpenData(openWeekly, 'MTX');
check('開放資料：近月排除週契約', odMtx && odMtx.contractMonth, '202608');

// --- 每日快照：固定取日盤，不受排程延遲影響 ---
// GitHub 排程實測延遲 1~2.5 小時，落在夜盤時段（15:00 起）時若取「最新」會記到盤中價。
const dayQ = pickContract(tmfDay, '202608');
const nightQ = pickContract(tmfNight, '202608');
const daily = pickDaySessionFirst([dayQ, nightQ]);
check('快照：夜盤較新時仍取日盤', daily && daily.session, 'day');
check('快照：取到日盤收盤 43891', daily && daily.price, 43891);
check('快照：只有夜盤時退回夜盤', pickDaySessionFirst([null, nightQ]).session, 'night');
check('快照：兩者皆無回傳 null', pickDaySessionFirst([null, null]), null);
const odDay = pickFromOpenData(openRows, 'CDF', '202608', 'day');
check('開放資料：指定 day 取一般時段 2362', odDay && odDay.price, 2362);

// --- 時效檢查：過期的每日行情不可當現價使用 ---
// 實測 7/30 曾取到 7/28 的盤後價，與真實價差 2,780 點（大台一口 55 萬）。
const staleRows = [{ Date: D9, Contract: 'CDF', 'ContractMonth(Week)': '202608', Last: '2390', Change: '-23', TradingSession: '盤後' }];
check('開放資料：9 天前的資料回傳 null', pickFromOpenData(staleRows, 'CDF', '202608'), null);
const twoDayRows = [{ Date: ymd(-2), Contract: 'CDF', 'ContractMonth(Week)': '202608', Last: '2390', Change: '-23', TradingSession: '盤後' }];
check('開放資料：2 天前也擋掉（預設只收今天與昨天）', pickFromOpenData(twoDayRows, 'CDF', '202608'), null);
check('開放資料：放寬到 3 天則可用', !!pickFromOpenData(twoDayRows, 'CDF', '202608', 'night', 3), true);
check('開放資料：今日資料可用', !!pickFromOpenData(openRows, 'CDF', '202608'), true);
check('開放資料：回傳值標記為 stale', pickFromOpenData(openRows, 'CDF', '202608').stale, true);
check('開放資料：附帶來源日期', pickFromOpenData(openRows, 'CDF', '202608').sourceDate, D0);
check('isWithinDays：今天在 3 天內', isWithinDays(D0, 3), true);
check('isWithinDays：9 天前不在 3 天內', isWithinDays(D9, 3), false);
check('isWithinDays：昨天在 1 天內', isWithinDays(ymd(-1), 1), true);
check('isWithinDays：2 天前不在 1 天內', isWithinDays(ymd(-2), 1), false);
check('isWithinDays：格式錯誤回傳 false', isWithinDays('abc', 3), false);

// --- 鉅亨備援（期交所擋 Cloudflare 時的即時來源）---
check('大台有鉅亨對應', cnyesEntry('TX').sym, 'TWF:TXF:FUTURES');
check('小台有鉅亨對應', cnyesEntry('MTX').sym, 'TWF:MXF:FUTURES');
check('微台借用小台報價', cnyesEntry('TMF').sym, 'TWF:MXF:FUTURES');
check('微台標記為近似值', cnyesEntry('TMF').approx, true);
check('小台不是近似值', cnyesEntry('MTX').approx, false);
check('個股期貨無鉅亨來源', cnyesEntry('CDF'), null);
check('無來源時不產生網址', cnyesUrl('CDF'), null);
const cn = parseCnyesQuote({ data: [{ '6': 40203, '11': -163 }] }, true);
check('鉅亨解析：成交價', cn.price, 40203);
check('鉅亨解析：昨收 = 成交 - 漲跌', cn.prevClose, 40366);
check('鉅亨解析：帶回 approx 標記', cn.approx, true);
check('鉅亨解析：無成交價回傳 null', parseCnyesQuote({ data: [{}] }), null);

// --- 結算日（交割月份第三個星期三）---
// 期望值以萬年曆逐月核對過，涵蓋 1 號就是星期三、1 號是星期四（第一個星期三落在 7 號）
// 這兩種邊界，以及跨年。
check('2026-11 第三個星期三', thirdWednesday(2026, 11), '2026-11-18');
check('2026-12 第三個星期三', thirdWednesday(2026, 12), '2026-12-16');
check('2027-01 第三個星期三', thirdWednesday(2027, 1), '2027-01-20');
check('2026-04 第三個星期三', thirdWednesday(2026, 4), '2026-04-15');
check('2026-07 第三個星期三（1 號為三）', thirdWednesday(2026, 7), '2026-07-15');
check('2026-10 第三個星期三（1 號為四）', thirdWednesday(2026, 10), '2026-10-21');
// 算出來的日期一定是星期三
for (let m = 1; m <= 12; m++) {
    const d = thirdWednesday(2027, m);
    const dow = new Date(d + 'T00:00:00Z').getUTCDay();
    check(`2027-${String(m).padStart(2, '0')} 落在星期三且為第 3 個`, [dow, Math.floor((+d.slice(8) - 1) / 7) + 1], [3, 3]);
}

// --- 下一個結算日：本月已過就跳下個月 ---
const at = s => new Date(s);   // 以 UTC 指定時刻，再由函式換算台北日期
check('結算日前一天 → 仍是本月', nextSettlementDate(at('2026-11-17T01:00:00Z')), '2026-11-18');
check('結算日當天 → 仍是本月（當天還能交易）', nextSettlementDate(at('2026-11-18T01:00:00Z')), '2026-11-18');
check('結算日隔天 → 跳下個月', nextSettlementDate(at('2026-11-19T01:00:00Z')), '2026-12-16');
check('12 月已過 → 跨年到隔年 1 月', nextSettlementDate(at('2026-12-20T01:00:00Z')), '2027-01-20');
// UTC 16:00 後台北已是隔天：這一刻台北是 11-19，不該還回 11-18
check('UTC 傍晚仍用台北日期判斷', nextSettlementDate(at('2026-11-18T17:00:00Z')), '2026-12-16');

// --- 轉倉：下一個月契約 ---
check('11 月轉倉 → 12 月結算日', settlementAfter('2026-11-18'), '2026-12-16');
check('12 月轉倉 → 跨年', settlementAfter('2026-12-16'), '2027-01-20');
check('結算日空白 → 退回下一個結算日', settlementAfter('', at('2026-11-17T01:00:00Z')), '2026-11-18');

// --- 倒數與轉倉狀態 ---
check('倒數：隔天為 1', daysUntilSettlement('2026-11-18', at('2026-11-17T01:00:00Z')), 1);
check('倒數：當天為 0', daysUntilSettlement('2026-11-18', at('2026-11-18T01:00:00Z')), 0);
check('倒數：已過為負', daysUntilSettlement('2026-11-18', at('2026-11-20T01:00:00Z')), -2);
check('倒數：格式錯誤回傳 null', daysUntilSettlement('2026-11'), null);
const st = (e, n) => { const s = settlementStatusOf(e, at(n)); return [s.level, s.needsRoll]; };
check('狀態：剩 1 天 → urgent 且需轉倉', st('2026-11-18', '2026-11-17T01:00:00Z'), ['urgent', true]);
check('狀態：當天 → urgent', st('2026-11-18', '2026-11-18T01:00:00Z'), ['urgent', true]);
check('狀態：剩 5 天 → soon 且需轉倉', st('2026-11-18', '2026-11-13T01:00:00Z'), ['soon', true]);
check('狀態：剩 8 天 → ok', st('2026-11-18', '2026-11-10T01:00:00Z'), ['ok', false]);
check('狀態：轉倉後剩 33 天 → ok', st('2026-12-16', '2026-11-13T01:00:00Z'), ['ok', false]);
check('狀態：已過期 → 需轉倉', st('2026-11-18', '2026-11-20T01:00:00Z'), ['expired', true]);
check('狀態：未填結算日 → none 不催', st('', '2026-11-13T01:00:00Z'), ['none', false]);
check('狀態：今日結算的文字', settlementStatusOf('2026-11-18', at('2026-11-18T01:00:00Z')).label, '今日結算');

// --- 部分出場：口數與保證金拆分 ---
check('3 口平 1 口', splitPosition(3, 1, 525750),
    { lots: 1, remaining: 2, releasedMargin: 175250, remainingMargin: 350500, isPartial: true });
check('3 口全平', splitPosition(3, 3, 525750),
    { lots: 3, remaining: 0, releasedMargin: 525750, remainingMargin: 0, isPartial: false });
check('1 口全平', splitPosition(1, 1, 175250).isPartial, false);
// 除不盡時：釋放與剩餘相加必須等於原值，不能各自四捨五入而憑空蒸發
const s1 = splitPosition(3, 1, 100), s2 = splitPosition(3, 2, 100);
check('除不盡：1/3 釋放 33', [s1.releasedMargin, s1.remainingMargin], [33, 67]);
check('除不盡：2/3 釋放 67', [s2.releasedMargin, s2.remainingMargin], [67, 33]);
check('除不盡：兩段相加仍為原值', [s1.releasedMargin + s1.remainingMargin, s2.releasedMargin + s2.remainingMargin], [100, 100]);
// 任何拆法都不該讓保證金總額改變
let drift = 0;
for (let total = 1; total <= 12; total++)
    for (let n = 1; n <= total; n++) {
        const s = splitPosition(total, n, 525750);
        if (s.releasedMargin + s.remainingMargin !== 525750) drift++;
        if (s.lots + s.remaining !== total) drift++;
    }
check('所有拆法：口數與保證金皆不漏不溢', drift, 0);
// 不合法的口數
check('口數 0 不合法', splitPosition(3, 0, 100), null);
check('口數超過持有不合法', splitPosition(3, 4, 100), null);
check('口數為負不合法', splitPosition(3, -1, 100), null);
check('口數非整數不合法', splitPosition(3, 1.5, 100), null);
check('口數空白不合法', splitPosition(3, '', 100), null);
check('持有口數為 0 不合法', splitPosition(0, 1, 100), null);
check('口數為數字字串仍可用', splitPosition(3, '2', 300).lots, 2);
check('未填保證金視為 0', splitPosition(3, 1).releasedMargin, 0);

// --- 加碼併入既有部位（加權平均）---
check('1 口 23000 併入 2 口 23300 → 3 口 23200',
    mergePositions({ contracts: 2, entryPrice: 23300, marginUsed: 350500 },
                   { contracts: 1, entryPrice: 23000, marginUsed: 175250 }),
    { contracts: 3, entryPrice: 23200, marginUsed: 525750 });
check('均價落在兩個價格之間', (() => {
    const m = mergePositions({ contracts: 1, entryPrice: 23000 }, { contracts: 3, entryPrice: 24000 });
    return m.entryPrice > 23000 && m.entryPrice < 24000;
})(), true);
check('口數多的那邊把均價拉得比較近', mergePositions({ contracts: 1, entryPrice: 23000 }, { contracts: 3, entryPrice: 24000 }).entryPrice, 23750);
check('保證金相加', mergePositions({ contracts: 1, entryPrice: 1, marginUsed: 35050 }, { contracts: 1, entryPrice: 1, marginUsed: 35050 }).marginUsed, 70100);
check('同價加碼不改變均價', mergePositions({ contracts: 2, entryPrice: 23150 }, { contracts: 3, entryPrice: 23150 }).entryPrice, 23150);
// 關鍵性質：合併後整筆平倉的損益，必須等於分別持有時各自平倉的損益總和
const merged = mergePositions({ contracts: 2, entryPrice: 23300 }, { contracts: 1, entryPrice: 23000 });
const closeAt = 23500, mult = 50;
check('合併後平倉損益 = 分開平倉損益總和',
    (closeAt - merged.entryPrice) * merged.contracts * mult,
    (closeAt - 23300) * 2 * mult + (closeAt - 23000) * 1 * mult);
// 連續加碼不該累積浮點誤差
let acc = { contracts: 1, entryPrice: 23000, marginUsed: 0 };
for (let i = 0; i < 20; i++) acc = mergePositions(acc, { contracts: 1, entryPrice: 23000, marginUsed: 0 });
check('連續加碼 20 次，均價仍精確', [acc.contracts, acc.entryPrice], [21, 23000]);
check('口數為 0 不合法', mergePositions({ contracts: 0, entryPrice: 1 }, { contracts: 1, entryPrice: 1 }), null);
check('缺少參數不合法', mergePositions(null, { contracts: 1, entryPrice: 1 }), null);

// --- 整理既有的重複部位（一次合併多筆）---
check('兩筆合併結果與 mergePositions 相同',
    mergeAllPositions([{ contracts: 2, entryPrice: 23300, marginUsed: 350500 },
                       { contracts: 1, entryPrice: 23000, marginUsed: 175250 }]),
    { contracts: 3, entryPrice: 23200, marginUsed: 525750 });
check('三筆一次合併',
    mergeAllPositions([{ contracts: 1, entryPrice: 23000, marginUsed: 175250 },
                       { contracts: 1, entryPrice: 23200, marginUsed: 175250 },
                       { contracts: 2, entryPrice: 23400, marginUsed: 350500 }]),
    { contracts: 4, entryPrice: 23250, marginUsed: 701000 });
check('不足兩筆回傳 null', mergeAllPositions([{ contracts: 1, entryPrice: 1 }]), null);
check('空陣列回傳 null', mergeAllPositions([]), null);
check('含不合法口數回傳 null',
    mergeAllPositions([{ contracts: 1, entryPrice: 1 }, { contracts: 0, entryPrice: 1 }]), null);
// 合併後整筆平倉的損益，必須等於各筆分別平倉的總和
const grp = [{ contracts: 1, entryPrice: 23000 }, { contracts: 1, entryPrice: 23200 }, { contracts: 2, entryPrice: 23400 }];
const all = mergeAllPositions(grp);
const CL = 23500, MU = 50;
check('三筆合併後平倉損益 = 分別平倉總和',
    (CL - all.entryPrice) * all.contracts * MU,
    grp.reduce((sum, p) => sum + (CL - p.entryPrice) * p.contracts * MU, 0));
// 一次算完不可以比兩兩折疊差（除不盡時折疊會疊加四捨五入誤差）
const odd = [{ contracts: 1, entryPrice: 23000.01 }, { contracts: 1, entryPrice: 23000.02 }, { contracts: 1, entryPrice: 23000.03 }];
check('除不盡時：一次算完等於真正的加權平均',
    mergeAllPositions(odd).entryPrice, 23000.02);

// --- 刪除建倉紀錄時的部位處理（v5.33.1 的防線）---
// 這道防線存在的理由：合併過的部位裡含有多次建倉的口數，而那些建倉 tx 不一定帶著
// mergedIntoExisting 註記（「整理重複部位」保留的那筆、被加碼併入的既有部位都沒有）。
// 整筆刪除會把別次建的口數一起清掉，是真的會弄丟資料的路徑。
check('一筆建倉對一個部位 → 整筆刪除',
    undoOpenPlan({ exists: true, currentContracts: 2, txContracts: 2 }), { action: 'delete', lots: 2 });
check('部位含多次建倉的口數 → 只扣這筆的份，不刪',
    undoOpenPlan({ exists: true, currentContracts: 5, txContracts: 2 }), { action: 'subtract', lots: 2 });
check('部位已不存在 → 回報而不是默默略過',
    undoOpenPlan({ exists: false, currentContracts: 0, txContracts: 2 }), { action: 'missing', lots: 0 });
check('建倉後已部分平倉（現有少於這筆）→ 維持舊版的整筆刪除',
    undoOpenPlan({ exists: true, currentContracts: 1, txContracts: 3 }), { action: 'delete', lots: 1 });
check('舊資料沒記口數 → 無從比較，維持舊版行為',
    undoOpenPlan({ exists: true, currentContracts: 4, txContracts: 0 }), { action: 'delete', lots: 4 });
check('口數是字串也要能比（Firestore 可能存成字串）',
    undoOpenPlan({ exists: true, currentContracts: '5', txContracts: '2' }), { action: 'subtract', lots: 2 });
check('沒有任何參數時不當掉，也不選擇刪除以外的動作',
    undoOpenPlan(), { action: 'delete', lots: 0 });

// 回歸測試 1：「整理重複部位」把三筆合成一筆之後，逐一刪除三筆建倉紀錄。
// 真實情況是只有保留下來那一筆（head）的 tx 指向倖存的部位，另外兩筆指向已被刪掉的文件
// —— 因為 mergeFuturesGroup 還沒有把它們改指向 head（尚未實作）。
// 舊版的問題：刪 head 的 tx 會走「整包刪除」，把合併後的 4 口全部清掉。
{
    let remaining = 4;              // 1 + 1 + 2 合併後的部位
    const steps = [];
    // head 的 tx：指向倖存的部位，帶 1 口
    let plan = undoOpenPlan({ exists: true, currentContracts: remaining, txContracts: 1 });
    if (plan.action === 'subtract') remaining -= plan.lots;
    else if (plan.action === 'delete') remaining = 0;
    steps.push(`${plan.action}:${remaining}`);
    // 另外兩筆：指向已被 batch.delete 的文件
    for (const mine of [1, 2]) {
        plan = undoOpenPlan({ exists: false, currentContracts: 0, txContracts: mine });
        steps.push(`${plan.action}:${remaining}`);
    }
    check('整理重複後刪 head 的建倉紀錄：只少掉它自己的量，其餘口數保住',
        steps, ['subtract:3', 'missing:3', 'missing:3']);
}

// 回歸測試 2：自動併入後「反序」刪除 —— 先刪既有部位的建倉紀錄，再刪加碼那筆。
// 這個順序在加上防線之後才走得到，必須不留下 0 口的幽靈部位。
{
    let contracts = 3;              // 既有 1 口 + 加碼 2 口
    const steps = [];
    // 第一步：既有部位自己的建倉 tx（純建倉，沒有併入註記）
    const first = undoOpenPlan({ exists: true, currentContracts: contracts, txContracts: 1 });
    contracts = first.action === 'subtract' ? contracts - first.lots : 0;
    steps.push(`${first.action}:${contracts}`);
    // 第二步：加碼那筆（帶 previousState.contracts = 1）。untouched 檢查會失敗，
    // 落到 fallback；此時要由 undoOpenPlan 判斷「扣完是 0 口」而改成刪除文件。
    const untouched = contracts === 1 + 2;
    const second = undoOpenPlan({ currentContracts: contracts, txContracts: 2 });
    steps.push(`untouched:${untouched}`, `${second.action}`);
    check('自動併入後反序撤銷：不留下 0 口的幽靈部位',
        steps, ['subtract:2', 'untouched:false', 'delete']);
}

// --- v5.34.0: 均價重算與改指向 ---

check('建倉紀錄的加權平均（price 欄位）',
    vwapOfOpens([{ contracts: 1, price: 23000 }, { contracts: 3, price: 23400 }]),
    { contracts: 4, entryPrice: 23300 });
check('沒有建倉紀錄 → null（轉倉產生的部位就是這種）', vwapOfOpens([]), null);
check('有一筆缺價格 → null，不可硬算',
    vwapOfOpens([{ contracts: 1, price: 23000 }, { contracts: 1 }]), null);
check('單獨一筆也要能算（mergeAllPositions 會回 null，不能拿來用）',
    vwapOfOpens([{ contracts: 2, price: 23100 }]), { contracts: 2, entryPrice: 23100 });

// 三筆合併成 4 口，刪掉其中 1 口那筆 → 均價必須重算成其餘兩筆的加權平均
{
    const opens = [
        { id: 'a', type: 'open', contracts: 1, price: 23000 },
        { id: 'b', type: 'open', contracts: 1, price: 23200 },
        { id: 'c', type: 'open', contracts: 2, price: 23400 }
    ];
    const merged = mergeAllPositions(opens.map(o => ({ contracts: o.contracts, entryPrice: o.price, marginUsed: 0 })));
    const eff = undoOpenEffect({
        position: { contracts: merged.contracts, entryPrice: merged.entryPrice, marginUsed: 300 },
        tx: opens[0], survivingOpens: opens.slice(1)
    });
    check('刪一筆後精確重算均價 = 其餘兩筆的加權平均',
        { action: eff.action, lots: eff.lots, entryPrice: eff.entryPrice },
        { action: 'subtract', lots: 1, entryPrice: vwapOfOpens(opens.slice(1)).entryPrice });
    // 再刪一筆：與順序無關，仍然精確
    const eff2 = undoOpenEffect({
        position: { contracts: 3, entryPrice: eff.entryPrice, marginUsed: 200 },
        tx: opens[1], survivingOpens: [opens[2]]
    });
    check('連續刪第二筆仍精確（不像 previousState 會失準）',
        { lots: eff2.lots, entryPrice: eff2.entryPrice }, { lots: 1, entryPrice: 23400 });
}

// 部位含有轉倉來的口數 → 建倉紀錄湊不齊，必須放棄重算而不是算出漂亮的錯值
check('口數無法完全由建倉紀錄還原 → 不動均價',
    undoOpenEffect({
        position: { contracts: 5, entryPrice: 23300, marginUsed: 500 },
        tx: { contracts: 2, marginUsed: 200 },
        survivingOpens: [{ contracts: 1, price: 23000 }]   // 只剩 1 口，但部位會剩 3 口
    }).entryPrice, null);

check('部分平倉過的部位同樣不硬算均價',
    undoOpenEffect({
        position: { contracts: 3, entryPrice: 23300, marginUsed: 300 },
        tx: { contracts: 1, marginUsed: 100 },
        survivingOpens: [{ contracts: 1, price: 23000 }, { contracts: 2, price: 23400 }]  // 共 3 口 ≠ 剩 2 口
    }).entryPrice, null);

check('保證金一律按這筆紀錄的量相減',
    undoOpenEffect({
        position: { contracts: 4, entryPrice: 23300, marginUsed: 700 },
        tx: { contracts: 1, marginUsed: 175 }, survivingOpens: []
    }).marginDelta, -175);

check('部位已不存在 → missing，不碰均價也不碰保證金',
    undoOpenEffect({ position: null, tx: { contracts: 1, marginUsed: 100 } }),
    { action: 'missing', lots: 0, marginDelta: 0, entryPrice: null, note: null });

// --- 改指向：三個欄位都要處理 ---
check('建倉的 positionId 改指向保留下來的那筆',
    repointTx({ type: 'open', positionId: 'gone1' }, ['gone1', 'gone2'], 'head'), { positionId: 'head' });
check('平倉的 oldPositionId 也要改 —— 不改會讓撤銷平倉「重建」一筆部位而重複計算',
    repointTx({ type: 'close', oldPositionId: 'gone2' }, ['gone1', 'gone2'], 'head'), { oldPositionId: 'head' });
check('轉倉的兩個欄位同時中就同時改',
    repointTx({ type: 'rollover', oldPositionId: 'gone1', newPositionId: 'gone2' }, ['gone1', 'gone2'], 'head'),
    { oldPositionId: 'head', newPositionId: 'head' });
check('指向保留下來那筆的紀錄不用動', repointTx({ positionId: 'head' }, ['gone1'], 'head'), null);
check('指向其他部位的紀錄不可誤改', repointTx({ positionId: 'other' }, ['gone1'], 'head'), null);
check('已結束（被平倉刪掉）的部位不在 fromIds 裡，所以不會被誤接',
    repointTx({ oldPositionId: 'closed-long-ago' }, ['gone1', 'gone2'], 'head'), null);

// 回歸測試 3（v5.34.0）：整理重複後，逐筆撤銷必須能完整回復。
// 這是 v5.33.1 當時列為「已知限制」的那件事。
{
    const head = 'H';
    let opens = [
        { id: 'a', type: 'open', contracts: 1, price: 23000, marginUsed: 175, positionId: 'P1' },
        { id: 'b', type: 'open', contracts: 1, price: 23200, marginUsed: 175, positionId: 'P2' },
        { id: 'c', type: 'open', contracts: 2, price: 23400, marginUsed: 350, positionId: 'P3' }
    ];
    // 合併：P1 當 head，P2/P3 被刪 → 它們的紀錄改指向 head
    opens = opens.map(o => ({ ...o, ...(repointTx(o, ['P2', 'P3'], head) || {}) }));
    opens[0].positionId = head;   // head 自己那筆本來就指向 head
    check('合併後三筆建倉紀錄都指向保留下來的那一筆',
        opens.map(o => o.positionId), [head, head, head]);

    let pos = { contracts: 4, entryPrice: 23300, marginUsed: 700 };
    const trace = [];
    for (const tx of [...opens]) {
        const surviving = opens.filter(o => o.id !== tx.id && o.positionId === head);
        const eff = undoOpenEffect({ position: pos, tx, survivingOpens: surviving });
        if (eff.action === 'subtract') {
            pos = {
                contracts: pos.contracts - eff.lots,
                marginUsed: pos.marginUsed + eff.marginDelta,
                entryPrice: eff.entryPrice !== null ? eff.entryPrice : pos.entryPrice
            };
        } else if (eff.action === 'delete') { pos = null; }
        opens = opens.filter(o => o.id !== tx.id);
        trace.push(eff.action);
    }
    check('整理重複後逐筆撤銷：每步都精確，最後一筆才刪除部位',
        trace, ['subtract', 'subtract', 'delete']);
    check('全部撤銷完畢，部位不留殘骸', pos, null);
}

// 回歸測試 4：撤銷到剩一筆時，均價必須等於那一筆自己的價格
{
    const opens = [
        { id: 'a', type: 'open', contracts: 1, price: 23000, positionId: 'H' },
        { id: 'b', type: 'open', contracts: 3, price: 23400, positionId: 'H' }
    ];
    const eff = undoOpenEffect({
        position: { contracts: 4, entryPrice: 23300, marginUsed: 700 },
        tx: opens[0], survivingOpens: [opens[1]]
    });
    check('撤銷到剩一筆：均價等於那一筆的價格，不是舊的合併均價',
        eff.entryPrice, 23400);
}

// --- 商品對應 ---
check('微台有獨立契約', TAIFEX_PRODUCTS.TMF.cid, 'TMF');
check('小型台積電是 QFF', TAIFEX_PRODUCTS.QFF.cid, 'QFF');
check('個股期貨 KindID=4', TAIFEX_PRODUCTS.CDF.kind, '4');
check('指數期貨 KindID=1', TAIFEX_PRODUCTS.TX.kind, '1');

// --- 預設手續費設定清洗與法定稅率／動態 feeMap 試算 ---
check('法定稅率表包含 6 項商品且股期／指數皆為 0.00002',
    [
        FUTURES_FEE_PRODUCTS.length,
        TAIFEX_TAX_RATES.TX, TAIFEX_TAX_RATES.MTX, TAIFEX_TAX_RATES.TMF,
        TAIFEX_TAX_RATES.CDF, TAIFEX_TAX_RATES.QFF, TAIFEX_TAX_RATES.TXO
    ],
    [6, 0.00002, 0.00002, 0.00002, 0.00002, 0.00002, 0.001]);

check('normalizeFuturesFeeMap：清洗空白／null／負數／NaN／未知鍵，保留 0 與正數，支援別名與小寫',
    normalizeFuturesFeeMap({
        TX: '70', mxf: 25, TMF: 0, CDF: '', QFF: null, TXO: undefined,
        BAD: 99, NEG: -5, NaNKey: 'abc', TXF_NOPE: 10
    }),
    { TX: 70, MTX: 25, TMF: 0 });
check('normalizeFuturesFeeMap：非物件回空物件', normalizeFuturesFeeMap(null), {});

check('futuresFeeRateOf：未設 feeMap 時仍回法定稅率且 commission=null',
    futuresFeeRateOf('TX', {}), { code: 'TX', commission: null, taxRate: 0.00002 });
check('futuresFeeRateOf：支援 TXF 別名與空白小寫',
    futuresFeeRateOf(' txf ', { TX: 55 }), { code: 'TX', commission: 55, taxRate: 0.00002 });
check('futuresFeeRateOf：未知商品且無設定回 null',
    futuresFeeRateOf('NOPE', {}), null);

// 未設定手續費：有價格仍自動算期交稅，沒價格回 null
check('單邊費用（未設手續費）：TX 有價格仍自動算期交稅',
    calcFuturesLegCost({ symbol: 'TX', price: 23400, lots: 1, feeMap: {} }),
    { commission: 0, tax: 94, total: 94, perLotCommission: null, lots: 1, hasCommission: false, hasTax: true });
check('單邊費用（未設手續費）：CDF 有價格仍自動算期交稅',
    calcFuturesLegCost({ symbol: 'CDF', price: 1000, lots: 1, feeMap: {} }),
    { commission: 0, tax: 40, total: 40, perLotCommission: null, lots: 1, hasCommission: false, hasTax: true });
check('單邊費用（未設手續費）：QFF 有價格仍自動算期交稅',
    calcFuturesLegCost({ symbol: 'QFF', price: 1000, lots: 2, feeMap: {} }),
    { commission: 0, tax: 4, total: 4, perLotCommission: null, lots: 2, hasCommission: false, hasTax: true });
check('單邊費用（未設手續費）：未填價格回 null',
    calcFuturesLegCost({ symbol: 'TX', price: '', lots: 1, feeMap: {} }), null);

// 非法口數或未知商品
check('單邊費用：未知代號回 null', calcFuturesLegCost({ symbol: 'XYZ', price: 20000, lots: 1, feeMap: {} }), null);
check('單邊費用：口數 0 回 null', calcFuturesLegCost({ symbol: 'TX', price: 20000, lots: 0, feeMap: { TX: 50 } }), null);
check('單邊費用：口數負數回 null', calcFuturesLegCost({ symbol: 'MTX', price: 20000, lots: -2, feeMap: { MTX: 20 } }), null);

// 有設定手續費（含 0 元）與期交稅四捨五入邊界
const sampleFees = { TX: 70, MTX: 25, TMF: 20, CDF: 30, QFF: 0 };
check('單邊費用（有設）：大台 1 口稅 .6 進位',
    calcFuturesLegCost({ symbol: 'TX', price: 23400, lots: 1, feeMap: sampleFees }),
    { commission: 70, tax: 94, total: 164, perLotCommission: 70, lots: 1, hasCommission: true, hasTax: true });
check('單邊費用（有設）：小台 2 口稅 .8 進位',
    calcFuturesLegCost({ symbol: 'MTX', price: 23400, lots: 2, feeMap: sampleFees }),
    { commission: 50, tax: 47, total: 97, perLotCommission: 25, lots: 2, hasCommission: true, hasTax: true });
check('單邊費用（有設）：微台 1 口稅 .44 捨去',
    calcFuturesLegCost({ symbol: 'TMF', price: 22200, lots: 1, feeMap: sampleFees }),
    { commission: 20, tax: 4, total: 24, perLotCommission: 20, lots: 1, hasCommission: true, hasTax: true });
check('單邊費用（有設）：CDF 支援使用者自訂手續費',
    calcFuturesLegCost({ symbol: 'CDF', price: 1000, lots: 1, feeMap: sampleFees }),
    { commission: 30, tax: 40, total: 70, perLotCommission: 30, lots: 1, hasCommission: true, hasTax: true });
check('單邊費用（設為 0）：保留 hasCommission=true 且仍算期交稅',
    calcFuturesLegCost({ symbol: 'QFF', price: 1000, lots: 1, feeMap: sampleFees }),
    { commission: 0, tax: 2, total: 2, perLotCommission: 0, lots: 1, hasCommission: true, hasTax: true });
check('單邊費用（有設）：未填價格僅計手續費',
    calcFuturesLegCost({ symbol: 'MTX', price: '', lots: 3, feeMap: sampleFees }),
    { commission: 75, tax: 0, total: 75, perLotCommission: 25, lots: 3, hasCommission: true, hasTax: false });
check('單邊費用（有設）：別名 TXF + 自訂乘數',
    calcFuturesLegCost({ symbol: 'TXF', price: 20000, lots: 1, multiplier: 200, feeMap: sampleFees }),
    { commission: 70, tax: 80, total: 150, perLotCommission: 70, lots: 1, hasCommission: true, hasTax: true });

// 展期兩腿合計：各腿獨立四捨五入後再相加
{
    const roll = calcFuturesRolloverCost({ symbol: 'TMF', closePrice: 22600, openPrice: 22600, lots: 1, feeMap: sampleFees });
    check('展期兩腿（有設）：各腿 .52 獨立進位後相加（5+5=10，非 9）',
        [roll.commission, roll.tax, roll.total, roll.hasCommission, roll.bothPricesReady],
        [40, 10, 50, true, true]);
}
{
    const roll = calcFuturesRolloverCost({ symbol: 'TMF', closePrice: 22600, openPrice: 22600, lots: 1, feeMap: {} });
    check('展期兩腿（未設手續費）：仍算兩腿期交稅（5+5=10）',
        [roll.commission, roll.tax, roll.total, roll.hasCommission, roll.bothPricesReady],
        [0, 10, 10, false, true]);
}
{
    const roll = calcFuturesRolloverCost({ symbol: 'TX', closePrice: 23400, openPrice: '', lots: 1, feeMap: {} });
    check('展期兩腿（未設手續費、缺遠月價）：仍算近月稅且不爆炸',
        [roll.commission, roll.tax, roll.total, roll.hasCommission, roll.bothPricesReady],
        [0, 94, 94, false, false]);
}
{
    const roll = calcFuturesRolloverCost({ symbol: 'TX', closePrice: 23400, openPrice: '', lots: 1, feeMap: sampleFees });
    check('展期兩腿（有設、缺遠月價）：標記 bothPricesReady=false',
        [roll.commission, roll.tax, roll.total, roll.hasCommission, roll.bothPricesReady],
        [140, 94, 234, true, false]);
}
check('展期兩腿（未設手續費且兩價皆空）：回 null',
    calcFuturesRolloverCost({ symbol: 'TX', closePrice: '', openPrice: '', lots: 1, feeMap: {} }), null);

// --- 轉倉成本整理與等效年化轉倉率 ---
check('轉倉成本：做多正價差 → 成本為正',
    rolloverCostOf({ type: 'rollover', symbol: 'MTX', direction: 'long', contracts: 1, multiplier: 50, closePrice: 23000, openPrice: 23020, rollSpread: 1000, fee: 96, fromExpiry: '2026-11-18', toExpiry: '2026-12-16' }),
    { spreadPoints: 20, spreadCost: 1000, fee: 96, totalCost: 1096, notional: 1150000, spanMonths: 1, costPct: (1096 / 1150000) * 100 });
check('轉倉成本：做多逆價差（除息季貼水）→ 紅利為負',
    rolloverCostOf({ type: 'rollover', symbol: 'MTX', direction: 'long', contracts: 2, multiplier: 50, closePrice: 23000, openPrice: 22850, rollSpread: -15000, fee: 192, fromExpiry: '2026-06-17', toExpiry: '2026-07-15' }).totalCost,
    -14808);
check('轉倉成本：做空正價差 → 紅利為負',
    (() => {
        const r = rolloverCostOf({ type: 'rollover', symbol: 'TMF', direction: 'short', contracts: 1, multiplier: 10, closePrice: 23000, openPrice: 23030, fee: 50 });
        return [r.spreadPoints, r.spreadCost, r.totalCost];
    })(),
    [-30, -300, -250]);
check('轉倉成本：做空逆價差 → 成本為正',
    (() => {
        const r = rolloverCostOf({ type: 'rollover', symbol: 'TMF', direction: 'short', contracts: 1, multiplier: 10, closePrice: 23000, openPrice: 22960, fee: 50 });
        return [r.spreadPoints, r.spreadCost, r.totalCost];
    })(),
    [40, 400, 450]);
check('轉倉成本：舊資料缺 rollSpread 時自動反推',
    rolloverCostOf({ type: 'rollover', symbol: 'TX', direction: 'long', contracts: 1, closePrice: 20000, openPrice: 20010, fee: 300 }).spreadCost,
    2000);
check('轉倉成本：跨季展期 spanMonths = 3',
    rolloverCostOf({ type: 'rollover', symbol: 'MTX', direction: 'long', contracts: 1, multiplier: 50, closePrice: 20000, openPrice: 20050, fee: 100, fromExpiry: '2026-12-16', toExpiry: '2027-03-17' }).spanMonths,
    3);
check('轉倉成本：跨季年化率正確分攤 3 個月',
    (() => {
        // 名目 1,000,000，3 個月總成本 2,600 → 等效年化 = 2,600 / 3,000,000 * 12 * 100 = 1.04%
        const s = summarizeRolloverCosts([
            { type: 'rollover', symbol: 'MTX', direction: 'long', contracts: 1, multiplier: 50, closePrice: 20000, openPrice: 20050, rollSpread: 2500, fee: 100, fromExpiry: '2026-12-16', toExpiry: '2027-03-17', currency: 'TWD' }
        ]);
        return Number(s.annualizedPct.toFixed(2));
    })(),
    1.04);
check('轉倉成本：部分拆單與整筆轉倉等效年化率完全一致',
    (() => {
        const whole = summarizeRolloverCosts([
            { type: 'rollover', symbol: 'MTX', direction: 'long', contracts: 4, multiplier: 50, closePrice: 20000, openPrice: 20020, rollSpread: 4000, fee: 400, fromExpiry: '2026-11-18', toExpiry: '2026-12-16' }
        ]);
        const split = summarizeRolloverCosts([
            { type: 'rollover', symbol: 'MTX', direction: 'long', contracts: 1, multiplier: 50, closePrice: 20000, openPrice: 20020, rollSpread: 1000, fee: 100, fromExpiry: '2026-11-18', toExpiry: '2026-12-16' },
            { type: 'rollover', symbol: 'MTX', direction: 'long', contracts: 3, multiplier: 50, closePrice: 20000, openPrice: 20020, rollSpread: 3000, fee: 300, fromExpiry: '2026-11-18', toExpiry: '2026-12-16' }
        ]);
        return [whole.totalCost === split.totalCost, whole.totalLots === split.totalLots, Math.abs(whole.annualizedPct - split.annualizedPct) < 1e-9];
    })(),
    [true, true, true]);
check('轉倉成本彙總：忽略非 rollover，正確換算 USD',
    (() => {
        const s = summarizeRolloverCosts([
            { type: 'close', symbol: 'MTX', contracts: 5, rollSpread: 9999, fee: 999 },
            { type: 'rollover', symbol: 'MTX', direction: 'long', contracts: 1, multiplier: 50, closePrice: 20000, openPrice: 20010, rollSpread: 500, fee: 100, currency: 'TWD' },
            { type: 'rollover', symbol: 'MES', direction: 'long', contracts: 1, multiplier: 5, closePrice: 5000, openPrice: 4990, rollSpread: -50, fee: 2, currency: 'USD' }
        ], 30);
        return [s.count, s.totalLots, s.spreadCost, s.fee, s.totalCost, s.hasUsd];
    })(),
    [2, 2, -1000, 160, -840, true]);
check('轉倉成本彙總：空清單安全回零與 null 年化率',
    (() => {
        const s = summarizeRolloverCosts([]);
        return [s.count, s.totalLots, s.spreadCost, s.fee, s.totalCost, s.annualizedPct, s.hasUsd];
    })(),
    [0, 0, 0, 0, 0, null, false]);

console.log(fail ? `\n❌ ${fail} 項失敗` : '\n全部通過');
if (typeof process !== 'undefined' && process.exit) process.exit(fail ? 1 : 0);
