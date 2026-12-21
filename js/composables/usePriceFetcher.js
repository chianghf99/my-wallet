// js/composables/usePriceFetcher.js
// 報價來源（期交所／台股 OpenAPI+MIS+Yahoo／美股 Yahoo v8）、市場別判定、批次／單股更新與匯率管理

import { db } from '../firebase-config.js';
import {
    TAIFEX_PRODUCTS,
    TAIFEX_MIS_URL,
    taifexRequestBody,
    contractMonthOf,
    pickContract,
    pickFreshest,
    pickFromOpenData,
    OPEN_DATA_CONTRACT,
    cnyesUrl,
    cnyesEntry,
    parseCnyesQuote
} from '../utils/futures.js';
import { parseYahooChartMeta } from '../utils/valuation.js';
import { isAutoTrackedFund } from '../utils/funds.js';
import {
    user,
    stocks,
    exchangeRate,
    exchangeRateConfirmed,
    lastUpdated,
    loadingTarget,
    stockStates,
    form,
    transForm,
    futuresPositions,
    mutualFundList
} from '../store/index.js';

export const CF_PROXY = 'https://stock-proxy.chicken7999.workers.dev/?url=';

// 通用的 retry + timeout 包装函式 (retry=重試次數, timeoutMs=超時限制)
export const fetchWithRetry = async (url, retry = 1, timeoutMs = 8000) => {
    for (let i = 0; i <= retry; i++) {
        try {
            const controller = new AbortController();
            const tid = setTimeout(() => controller.abort(), timeoutMs);
            const resp = await fetch(url, { signal: controller.signal });
            clearTimeout(tid);
            return resp;
        } catch (e) {
            if (i < retry) {
                console.warn(`[Fetch] 失敗，${i + 1} 秒後重試...`, url);
                await new Promise(r => setTimeout(r, (i + 1) * 600));
            } else {
                throw e;
            }
        }
    }
};

export function usePriceFetcher({
    twStockList,
    usStockList,
    allPricesUpdating,
    anyPriceUpdating,
    showToast,
    toastOk,
    toastErr,
    saveDailySnapshot,
    updateStockBasePrice,
    onFetchFutures,
    onFetchFunds
}) {
    // ★★★ 報價來源（v5.13.0 起全部經由 Cloudflare Worker 代理，不再需要任何 API 金鑰）★★★
    // 台股（盤中）：MIS TWSE 批次即時報價
    // 台股（盤後）：TWSE Open API + TPEx Open API
    // 台股／美股主要來源：Yahoo Finance v8 chart
    // CF_PROXY 已提升為模組級具名匯出（供 useFunds / useCharts 共用）

    // ★★★ v5.17.0: 期貨報價統一走期交所 ★★★
    // 日盤(MarketType=0)與夜盤(MarketType=1)分別查詢後取時間戳較新者；
    // 挑選契約的細節（週契約排除、現貨排除、月份對應）集中在 utils/futures.js。
    const fetchTaifexSession = async (product, marketType) => {
        try {
            const resp = await fetch(CF_PROXY + encodeURIComponent(TAIFEX_MIS_URL), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(taifexRequestBody(product, marketType))
            });
            const json = await resp.json();
            return json?.RtData?.QuoteList || null;
        } catch (e) {
            console.warn('[期交所] 取價失敗', product.cid, marketType, e);
            return null;
        }
    };

    let _taifexDailyCache = null;
    const fetchTaifexOpenData = async () => {
        if (_taifexDailyCache) return _taifexDailyCache;
        try {
            const resp = await fetchWithRetry(
                CF_PROXY + encodeURIComponent('https://openapi.taifex.com.tw/v1/DailyMarketReportFut'), 1, 20000);
            _taifexDailyCache = await resp.json();
        } catch (e) {
            console.warn('[期交所開放資料] 取得失敗', e);
            _taifexDailyCache = null;
        }
        return _taifexDailyCache;
    };

    /** 依商品代號與部位結算日取得期貨報價（即時優先，失敗退回每日行情） */
    const fetchFuturesQuote = async (code, expiry) => {
        const product = TAIFEX_PRODUCTS[String(code || '').toUpperCase()];
        if (!product) return null;
        const month = contractMonthOf(expiry);

        const [day, night] = await Promise.all([
            fetchTaifexSession(product, '0'),
            fetchTaifexSession(product, '1')
        ]);
        const hit = pickFreshest([
            day ? pickContract(day, month) : null,
            night ? pickContract(night, month) : null
        ]);
        if (hit) return hit;

        // 期交所即時行情會擋 Cloudflare Worker 的 IP，這時指數期貨改走鉅亨（仍是即時的）
        const cn = cnyesUrl(code);
        if (cn) {
            try {
                const resp = await fetchWithRetry(CF_PROXY + encodeURIComponent(cn), 1, 8000);
                const q = parseCnyesQuote(await resp.json(), !!cnyesEntry(code)?.approx);
                if (q) return q;
            } catch (e) { console.warn('[鉅亨] 取價失敗', e); }
        }

        // 最後才用每日行情，且過期就不用（寧可不更新，也不要拿舊價當現價）
        const rows = await fetchTaifexOpenData();
        if (!rows) return null;
        return pickFromOpenData(rows, OPEN_DATA_CONTRACT[String(code).toUpperCase()], month);
    };

    // 台股快照 cache (Open API, 5分鐘更新一次)
    let _twMarketCache = null;
    let _twMarketCacheTs = 0;

    // 台股盤中快照 cache (MIS, 支援 40 筆分塊, 即時更新)
    let _twMisCache = new Map();
    let _twMisCacheTs = 0;

    // 從 TWSE/TPEx Open API 抓當日收盤（盤後用），透過 CF Proxy 避免 CORS
    // --- 台股報價（OpenAPI → MIS → Yahoo 依序退回）---
    const fetchTwSnapshotFromOpenApi = async () => {
        const map = new Map();
        try {
            const j = await (await fetch(CF_PROXY + encodeURIComponent('https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL'))).json();
            j.forEach(s => {
                const price = parseFloat(s.ClosingPrice?.replace(/,/g, '') || '');
                const change = parseFloat(s.Change?.replace(/[^-\d.]/g, '') || '0');
                if (!isNaN(price) && price > 0)
                    map.set(s.Code, { price, prevClose: price - change, market: 'tse', name: s.Name });
            });
        } catch (e) { console.warn('[TWSE OpenAPI] 上市失敗', e); }
        try {
            const j = await (await fetch(CF_PROXY + encodeURIComponent('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes'))).json();
            j.forEach(s => {
                const price = parseFloat(s.Close?.replace(/,/g, '') || '');
                const change = parseFloat(s.Change?.replace(/[^-\d.]/g, '') || '0');
                if (!isNaN(price) && price > 0)
                    map.set(s.SecuritiesCompanyCode, { price, prevClose: price - change, market: 'otc', name: s.CompanyName });
            });
        } catch (e) { console.warn('[TPEx OpenAPI] 上櫃失敗', e); }
        return map;
    };


    // 主快照函式 (僅走 Open API 兜底)
    const fetchTwMarketSnapshot = async () => {
        const cacheTtl = 5 * 60 * 1000;
        if (_twMarketCache && Date.now() - _twMarketCacheTs < cacheTtl) return _twMarketCache;

        const map = await fetchTwSnapshotFromOpenApi();
        _twMarketCache = map;
        _twMarketCacheTs = Date.now();
        return map;
    };

    // MIS 抓取函式 (支援分塊以避開 URL 長度限制)
    const fetchMisTwse = async (exChList) => {
        const map = new Map();
        if (!exChList || exChList.length === 0) return map;

        const chunkSize = 40;
        const chunks = [];
        for (let i = 0; i < exChList.length; i += chunkSize) {
            chunks.push(exChList.slice(i, i + chunkSize));
        }

        // 改成依序抓取，避免同時發滿 6+ 個請求導致 Cloudflare 或證交所阻擋 (429 Too Many Requests)
        for (const chunk of chunks) {
            try {
                const exCh = chunk.join('|');
                const misUrl = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${exCh}&json=1&delay=0&t=${Date.now()}`;
                const j = await (await fetchWithRetry(CF_PROXY + encodeURIComponent(misUrl), 1, 8000)).json();
                if (j.msgArray?.length > 0) {
                    j.msgArray.forEach(s => {
                        let price = s.z;
                        // z=盤中即時成交價；盤後可能為'-'
                        // oz=今日收盤確定值（盤後優先）；pz=前一筆；y=昨收（最後手段）
                        if (price === '-' || price === '') price = (s.oz && s.oz !== '-' && s.oz !== '') ? s.oz : (s.pz !== '-' && s.pz !== '') ? s.pz : s.y;
                        const finalPrice = parseFloat(price);
                        const prevClose = parseFloat(s.y);
                        const market = s.ex === 'otc' ? 'otc' : 'tse';
                        if (!isNaN(finalPrice) && finalPrice > 0)
                            map.set(s.c, { price: finalPrice, prevClose: isNaN(prevClose) ? finalPrice : prevClose, market, name: s.n || s.nf || "" });
                    });
                }
            } catch (e) {
                console.warn('[MIS] 批次抓取失敗 (已重試)', e);
            }
            // 稍微等待，避免瞬間請求過多
            await new Promise(r => setTimeout(r, 300));
        }
        return map;
    };

    // ★★★ v4.5.0: Yahoo Finance v7 已失效(Unauthorized)，改用 v8 chart API ★★★
    // v8 endpoint: /v8/finance/chart/{symbol}?interval=1d&range=1d
    // 回傳 chart.result[0].meta.regularMarketPrice
    const fetchTwStockPriceYahoo = async (stock) => {
        const cleanSym = stock.symbol.replace(/\.(TW|TWO)$/i, '');

        // esb/otc → 先試 .TWO；tse/未知 → 先試 .TW
        const firstSuffix = (stock.marketType === 'otc' || stock.marketType === 'esb') ? '.TWO' : '.TW';
        const fallbackSuffix = firstSuffix === '.TWO' ? '.TW' : '.TWO';

        const tryYahooV8 = async (suffix) => {
            const yahooSym = `${cleanSym}${suffix}`;
            try {
                const url = `https://query2.finance.yahoo.com/v8/finance/chart/${yahooSym}?interval=1d&range=1d`;
                const resp = await fetchWithRetry(CF_PROXY + encodeURIComponent(url), 1, 8000);
                const json = await resp.json();
                const meta = json?.chart?.result?.[0]?.meta;
                if (meta && meta.regularMarketPrice > 0) {
                    return {
                        regularMarketPrice: meta.regularMarketPrice,
                        previousClose: meta.previousClose || meta.chartPreviousClose || meta.regularMarketPrice,
                        detectedSuffix: suffix
                    };
                }
            } catch (e) {
                console.warn(`[Yahoo v8] ${cleanSym}${suffix} 失敗`, e);
            }
            return null;
        };

        let data = await tryYahooV8(firstSuffix);
        if (!data) {
            console.log(`[Yahoo v8] ${cleanSym}${firstSuffix} 無資料，自動嘗試 ${fallbackSuffix}`);
            data = await tryYahooV8(fallbackSuffix);
            if (data && user.value && stock.id) {
                const correctedMarket = fallbackSuffix === '.TW' ? 'tse' : 'otc';
                if (stock.marketType !== correctedMarket) {
                    console.log(`[Yahoo v8] 自動修正 ${cleanSym} marketType: ${stock.marketType} → ${correctedMarket}`);
                    stock.marketType = correctedMarket;
                    try {
                        await db.collection('users').doc(user.value.uid).collection('stocks').doc(stock.id).update({ marketType: correctedMarket });
                    } catch (e) { console.warn('[Yahoo v8] marketType 修正寫入失敗', e); }
                }
            }
        }

        if (!data) return null;
        return {
            regularMarketPrice: data.regularMarketPrice,
            previousClose: data.previousClose
        };
    };

    // v4.8.2: 統一的台股個股取價入口 (Yahoo -> MIS -> Open API)
    const fetchTwStockPriceUnified = async (stock) => {
        // 1. 第一優先：Yahoo Finance v8 (實時且最穩定)
        let data = await fetchTwStockPriceYahoo(stock);
        if (data) return data;

        console.log(`[Unified Fetch] ${stock.symbol} Yahoo 無資料，降級至 MIS`);

        // 2. 第二優先：TWSE MIS 單股即時查詢 (只查詢特定市場，不打包雙前綴)
        let mt = stock.marketType;
        if (!mt) {
            mt = await detectMarketType(stock) || 'tse';
        }
        const cleanSym = stock.symbol.replace(/\.(TW|TWO)$/i, '');
        if (mt !== 'esb') { // 興櫃不在 MIS
            try {
                const misMap = await fetchMisTwse([`${mt}_${cleanSym}.tw`]);
                const misData = misMap.get(cleanSym);
                if (misData) {
                    return {
                        regularMarketPrice: misData.price,
                        previousClose: misData.prevClose
                    };
                }
            } catch (e) {
                console.warn(`[Unified Fetch] MIS 查詢失敗: ${stock.symbol}`, e);
            }
        }

        // 3. 第三優先：Open API 快照保底 (昨收價)
        const openApiMap = await fetchTwMarketSnapshot();
        const openApiData = openApiMap.get(cleanSym);
        if (openApiData) {
            return {
                regularMarketPrice: openApiData.price,
                previousClose: openApiData.prevClose
            };
        }

        return null;
    };

    // --- 美股報價（Yahoo chart，v6.1.0 解析純函式統一抽至 valuation.js 的 parseYahooChartMeta）---
    // v5.13.0: 美股改用 Yahoo v8，與台股同一條路徑。
    // 原本走 Finnhub，有三個問題：金鑰得寫在前端（這個 repo 是公開的）、
    // 免費版限每分鐘 60 次（所以更新美股要每檔等 3 秒）、而且會封鎖資料中心 IP。
    // Yahoo 不需金鑰、無次數限制，實測報價與 Finnhub 完全一致。

    /**
     * 抓單一代號的即時報價。
     *
     * 為什麼要有備援 range：Yahoo 會對「特定代號 ＋ 特定查詢參數」的組合回 429，
     * 而且是穩定重現的 —— 實測 SSO／QLD 的 `range=1d` 連續四輪全部 429，
     * 同一秒改成 `range=5d` 卻每次都成功，SPY 用 1d 也一直正常。
     * 所以這不是流量太大，換個 range 就能繞過。
     *
     * 1d 仍然排第一，因為它的 chartPreviousClose 就是昨收、最準；
     * 失敗才退到 5d 並自行推算昨收。
     */
    const YAHOO_RANGES = [
        { range: '1d', derivePrev: false },
        { range: '5d', derivePrev: true }
    ];

    const fetchYahooQuote = async (yahooSymbol) => {
        let lastReason = '';
        for (const { range, derivePrev } of YAHOO_RANGES) {
            try {
                const url = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=1d&range=${range}`;
                const resp = await fetchWithRetry(CF_PROXY + encodeURIComponent(url), 1, 8000);
                // 429 是一個「正常回應」，不會讓 fetch 拋錯，所以 fetchWithRetry 不會重試；
                // 而且內容是純文字 "Edge: Too Many Requests"，直接 .json() 會拋在這裡。
                // 必須自己判斷狀態碼，否則被限流與查無代號在畫面上長得一模一樣。
                if (resp.status === 429) { lastReason = 'throttled'; continue; }
                if (!resp.ok) { lastReason = 'http-' + resp.status; continue; }
                const text = await resp.text();
                let json;
                try { json = JSON.parse(text); }
                catch (_) { lastReason = 'non-json'; continue; }
                if (json && json.chart && json.chart.error) {
                    // 代號本身查不到，換 range 也沒用，直接放棄
                    console.warn(`[Yahoo v8] ${yahooSymbol} 查無資料`, json.chart.error);
                    return { error: 'not-found' };
                }
                const parsed = parseYahooChartMeta(json, derivePrev);
                if (parsed) {
                    if (range !== '1d') console.info(`[Yahoo v8] ${yahooSymbol} 以 range=${range} 取得（1d 被限流）`);
                    return parsed;
                }
                lastReason = 'no-price';
            } catch (e) {
                lastReason = 'network';
                console.warn(`[Yahoo v8] ${yahooSymbol} range=${range} 失敗`, e);
            }
        }
        console.warn(`[Yahoo v8] ${yahooSymbol} 全部 range 皆失敗（${lastReason}）`);
        return { error: lastReason || 'failed' };
    };

    // fetchYahooQuote 失敗時回 { error: 原因 }；上層一律以 null 代表失敗，
    // 原因另外回報，讓「被限流」與「查無代號」不再顯示成同一句話。
    const lastQuoteErrors = new Map();
    const fetchUsStockPrice = async (symbol) => {
        const q = await fetchYahooQuote(symbol);
        if (q && q.error) { lastQuoteErrors.set(symbol, q.error); return null; }
        lastQuoteErrors.delete(symbol);
        return q;
    };

    // 一次性偵測上市/上櫃/興櫃 (v4.4.0: 加入 esb 支援；找不到回傳 null 而非預設 tse)
    // --- 市場別判定與取價統一入口 ---
    const detectMarketType = async (stock) => {
        if (stock.currency === 'USD') return 'us';
        const cleanSym = stock.symbol.replace(/\.(TW|TWO)$/i, '');
        const map = await fetchTwMarketSnapshot();
        const d = map.get(cleanSym);
        if (d) return d.market; // 'tse', 'otc', or 'esb'
        return null; // 找不到，讓呼叫端決定 fallback（避免把興櫃誤記成 tse）
    };


    // 啟動時為未分類股票批次自動偵測（背景執行，不阻塞 UI）
    const autoDetectMarketTypes = async (unclassified) => {
        if (!user.value || unclassified.length === 0) return;
        console.log(`[v4.4.0] 自動偵測 ${unclassified.length} 支股票的上市/上櫃/興櫃屬性...`);
        for (const stock of unclassified) {
            try {
                const marketType = await detectMarketType(stock);
                if (marketType !== null) {
                    await db.collection('users').doc(user.value.uid).collection('stocks').doc(stock.id).update({ marketType });
                    console.log(`[偵測] ${stock.symbol} → ${marketType}`);
                } else {
                    console.warn(`[偵測] ${stock.symbol} 無法判斷市場類型，保留原值`);
                }
            } catch (e) { console.warn(`[偵測失敗] ${stock.symbol}`, e); }
            await new Promise(r => setTimeout(r, 600));
        }
        console.log('[v4.4.0] 偵測完成！');
    };

    // v4.8.0: 檢查已分類但可能已轉市場的股票（如興櫃轉上市）並自動修正
    const autoCorrectMarketTypes = async (classified) => {
        if (!user.value || classified.length === 0) return;
        const map = await fetchTwMarketSnapshot();
        let correctedCount = 0;
        for (const stock of classified) {
            try {
                const clean = stock.symbol.replace(/\.(TW|TWO)$/i, '');
                const d = map.get(clean);
                if (d && d.market !== stock.marketType) {
                    console.log(`[v4.8.0] 修正 ${stock.symbol}: ${stock.marketType} → ${d.market}`);
                    await db.collection('users').doc(user.value.uid).collection('stocks').doc(stock.id).update({ marketType: d.market });
                    correctedCount++;
                }
            } catch (e) { console.warn(`[v4.8.0] 修正失敗 ${stock.symbol}`, e); }
            await new Promise(r => setTimeout(r, 300));
        }
        if (correctedCount > 0) console.log(`[v4.8.0] 共修正 ${correctedCount} 支股票的 marketType`);
    };

    // v3.8.0: 統一的股價抓取入口
    const fetchStockData = async (stock) => {
        let mt = stock.marketType;
        // marketType 缺失時，fallback 用 currency 判斷（新增股票可能沒有 marketType）
        const isUs = mt === 'us' || (!mt && stock.currency === 'USD');
        if (isUs) {
            return await fetchUsStockPrice(stock.symbol);
        } else {
            // 台股：統一取價路徑 (Yahoo -> MIS -> Open API)
            return await fetchTwStockPriceUnified(stock);
        }
    };

    // ★★★ v3.8.0: getYahooData 改為直連版 (台股→MIS，美股→Finnhub) ★★★
    const getYahooData = async (symbol) => {
        let s = symbol.toUpperCase();
        const isTwStock = /^\d{4,6}[A-Z]?$/.test(s) || s.endsWith('.TW') || s.endsWith('.TWO');

        // 台股：用 Open API 快照 lookup + 即時 MIS
        if (isTwStock) {
            const cleanSym = s.replace(/\.(TW|TWO)$/i, '');
            const map = await fetchTwMarketSnapshot();
            const d = map.get(cleanSym);
            if (d) {
                // 嘗試透過 MIS 抓取即時報價
                const misMap = await fetchMisTwse([`${d.market}_${cleanSym}.tw`]);
                const misData = misMap.get(cleanSym);
                if (misData) {
                    return {
                        symbol: `${cleanSym}.${d.market === 'otc' ? 'TWO' : 'TW'}`,
                        name: d.name,
                        regularMarketPrice: misData.price,
                        previousClose: misData.prevClose
                    };
                }
                // 退回到 Open API
                return {
                    symbol: `${cleanSym}.${d.market === 'otc' ? 'TWO' : 'TW'}`,
                    name: d.name,
                    regularMarketPrice: d.price,
                    previousClose: d.prevClose
                };
            }
            // 備援方案：若 Open API 查無此代號（可能 TPEx API 遭阻擋或新股上市），直接向 MIS 查詢雙通道
            try {
                const misMap = await fetchMisTwse([`tse_${cleanSym}.tw`, `otc_${cleanSym}.tw`]);
                const misData = misMap.get(cleanSym);
                if (misData) {
                    return {
                        symbol: `${cleanSym}.${misData.market === 'otc' ? 'TWO' : 'TW'}`,
                        name: misData.name || cleanSym,
                        regularMarketPrice: misData.price,
                        previousClose: misData.prevClose
                    };
                }
            } catch (e) {
                console.warn('[getYahooData] MIS 直連查詢失敗', e);
            }
            return null;
        }

        // 美股：Yahoo v8。公司名稱直接取自同一份回應的 shortName／longName，
        // 不必再像 Finnhub 那樣為了名稱多打一次 profile2。
        const q = await fetchYahooQuote(s);
        if (q && !q.error) {
            return {
                symbol: s,
                name: q.name || undefined,
                regularMarketPrice: q.regularMarketPrice,
                previousClose: q.previousClose
            };
        }
        return null;
    };
    const autoFetchName = async () => { const s = form.value.symbol; if (!s) return; if (/^\d/.test(s)) { form.value.currency = 'TWD'; } else if (/^[A-Za-z\.-]+$/.test(s)) { form.value.currency = 'USD'; form.value.marketType = 'us'; } if (!form.value.name) form.value.name = '查詢中...'; const d = await getYahooData(s); if (d) { if (form.value.name === '查詢中...') form.value.name = d.name || d.symbol; form.value.currentPrice = d.regularMarketPrice; form.value.previousClose = d.previousClose; } else { if (form.value.name === '查詢中...') form.value.name = ''; toastErr('查無此代號'); } };
    const autoFetchTransName = async () => { const s = transForm.value.symbol; if (!s) return; const localStock = stocks.value.find(st => st.symbol && st.symbol.toUpperCase() === s.toUpperCase()); if (localStock) { transForm.value.name = localStock.name; transForm.value.currentShares = localStock.shares || 0; transForm.value.currentAvg = localStock.avgCost || 0; form.value.currency = localStock.currency; return; } if (/^\d/.test(s)) form.value.currency = 'TWD'; else if (/^[A-Za-z\.-]+$/.test(s)) form.value.currency = 'USD'; if (!transForm.value.name) transForm.value.name = '查詢中...'; const d = await getYahooData(s); if (d) { if (transForm.value.name === '查詢中...') transForm.value.name = d.name || d.symbol; } else { if (transForm.value.name === '查詢中...') transForm.value.name = ''; } };
    // v5.38.0: 一鍵依序更新台股、美股與期貨（各函式內部各自處理匯率與批次寫入）
    const fetchAllPrices = async () => {
        if (!user.value || anyPriceUpdating.value) return;
        allPricesUpdating.value = true;
        try {
            let ran = false;
            if (twStockList.value.length > 0) { await fetchPrices('TW'); ran = true; }
            if (usStockList.value.length > 0) { await fetchPrices('US'); ran = true; }
            if (futuresPositions.value.length > 0 && onFetchFutures) { await onFetchFutures(); ran = true; }
            if (mutualFundList.value.some(isAutoTrackedFund) && onFetchFunds) { await onFetchFunds(); ran = true; }
            if (!ran) {
                await fetchExchangeRate();
                showToast('目前無股票或期貨部位，已更新匯率', 'info');
            }
        } finally {
            allPricesUpdating.value = false;
        }
    };
    // --- 14. 批次取價、匯率套用與表格排序 ---
    // [主程式] 批次更新股價 (支援分流 + 必定更新匯率)
    const fetchPrices = async (marketType) => {
        // 基本檢查
        if (!user.value || stocks.value.length === 0) return;

        // 1. 根據按鈕類型篩選股票
        const targetStocks = stocks.value.filter(stock => {
            const s = stock.symbol.toUpperCase();
            // 判斷是否為台股格式 (4-6位數字，或是結尾有 .TW/.TWO)
            const isTwStock = /^\d{4,6}[A-Z]?$/.test(s) || s.endsWith('.TW') || s.endsWith('.TWO');

            if (marketType === 'TW') return isTwStock;   // 按「台股」：只回傳台股
            if (marketType === 'US') return !isTwStock;  // 按「美股」：只回傳非台股
            return true; // 防呆
        });

        // 如果該分類沒有股票，跳出提示並結束
        if (targetStocks.length === 0) {
            showToast(marketType === 'TW' ? '您的清單中沒有台股' : '您的清單中沒有美股', 'info');
            return;
        }

        // 設定現在正在忙碌的對象 (讓按鈕開始轉圈圈)
        loadingTarget.value = marketType;

        // =========================================================
        // ★★★ 第一步：更新匯率 (直連 exchangerate-api.com) ★★★
        // =========================================================
        try {
            const rateResp = await fetch('https://api.exchangerate-api.com/v4/latest/USD');
            const rateJson = await rateResp.json();
            const newRate = rateJson?.rates?.TWD;
            if (newRate > 0) {
                applyExchangeRate(newRate);
                console.log(`匯率已更新: ${newRate}`);
            }
        } catch (e) {
            console.warn('匯率更新失敗，將使用舊匯率', e);
        }

        // =========================================================
        // 第二步：開始更新股票迴圈 (統一調用 fetchStockData)
        // =========================================================
        const batch = db.batch();
        let hasUpdates = false;
        let successCount = 0;
        let failCount = 0;

        // v5.13.0: 台美股都走 Yahoo，沒有每分鐘次數限制，改用同一組節流參數。
        // 舊版美股每批要等 3050ms 是為了遷就 Finnhub 免費版的 60 次/分鐘，
        // 30 檔美股得等將近 30 秒；現在同樣 30 檔約 4 秒。
        const CONCURRENT_LIMIT = 4;
        const BATCH_DELAY = 400;

        for (let i = 0; i < targetStocks.length; i += CONCURRENT_LIMIT) {
            const batchStocks = targetStocks.slice(i, i + CONCURRENT_LIMIT);
            batchStocks.forEach(stock => { stockStates.value[stock.id] = 'loading'; });

            await Promise.all(batchStocks.map(async (stock) => {
                try {
                    const data = await fetchStockData(stock);
                    if (data) {
                        const priceUpdatedAtMs = Date.now();
                        stock.currentPrice = data.regularMarketPrice;
                        stock.previousClose = data.previousClose;
                        stock.priceUpdatedAt = priceUpdatedAtMs;
                        const updatePayload = {
                            currentPrice: data.regularMarketPrice,
                            previousClose: data.previousClose,
                            priceUpdatedAt: priceUpdatedAtMs
                        };
                        if (marketType === 'US' || stock.currency === 'USD') {
                            if (data.extendedPrice > 0) {
                                stock.extendedPrice = data.extendedPrice;
                                stock.extendedBasePrice = data.regularMarketPrice;
                                stock.extendedUpdatedAt = Date.now();
                                updatePayload.extendedPrice = data.extendedPrice;
                                updatePayload.extendedBasePrice = data.regularMarketPrice;
                                updatePayload.extendedUpdatedAt = stock.extendedUpdatedAt;
                            } else {
                                stock.extendedPrice = null;
                                stock.extendedBasePrice = null;
                                updatePayload.extendedPrice = null;
                                updatePayload.extendedBasePrice = null;
                            }
                        }
                        if (updateStockBasePrice) updateStockBasePrice(stock);
                        const ref = db.collection('users').doc(user.value.uid).collection('stocks').doc(stock.id);
                        batch.update(ref, updatePayload);
                        hasUpdates = true;
                        successCount++;
                        stockStates.value[stock.id] = 'success';
                    } else {
                        failCount++;
                        stockStates.value[stock.id] = 'error';
                    }
                } catch (err) {
                    console.error(`Update failed for ${stock.symbol}`, err);
                    failCount++;
                    stockStates.value[stock.id] = 'error';
                }
                setTimeout(() => {
                    if (stockStates.value[stock.id] === 'success') stockStates.value[stock.id] = null;
                }, 300000);
            }));

            if (i + CONCURRENT_LIMIT < targetStocks.length) {
                await new Promise(r => setTimeout(r, BATCH_DELAY));
            }
        }

        // 如果有資料更新，寫入資料庫並儲存快照
        if (hasUpdates) {
            await batch.commit();
            setTimeout(saveDailySnapshot, 500);
        }

        const now = new Date();
        lastUpdated.value = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

        // 更新結束，重置按鈕狀態
        loadingTarget.value = null;


        const typeName = marketType === 'TW' ? '台股' : (marketType === 'US' ? '美股' : '全部');
        // 有失敗才用警示色，全部成功就低調帶過
        if (failCount > 0) {
            // 把失敗的代號與原因講出來。原本只說「失敗 N 筆」，使用者無從判斷
            // 該去改代號、還是過幾分鐘再試。
            const failed = targetStocks
                .filter(st => stockStates.value[st.id] === 'error')
                .map(st => ({ sym: st.symbol, why: lastQuoteErrors.get(st.symbol) }));
            const reasonText = (w) => w === 'not-found' ? '查無此代號'
                : w === 'throttled' || w === 'non-json' ? '來源限流'
                : w === 'network' ? '連線失敗' : '取價失敗';
            const detail = failed.slice(0, 4)
                .map(f => `${f.sym}（${reasonText(f.why)}）`).join('、')
                + (failed.length > 4 ? ` 等 ${failed.length} 筆` : '');
            showToast(`${typeName}更新完成：成功 ${successCount} 筆、失敗 ${failCount} 筆 —— ${detail}`, 'warning', 8000);
        }
        else toastOk(`${typeName}更新完成，共 ${successCount} 筆`);
    };

    // [v4.8.2] 單一股票更新：統一走 fetchStockData (Yahoo -> MIS -> OpenAPI)
    const updateSingleStock = async (stock) => {
        if (!user.value) return;

        stockStates.value[stock.id] = 'loading';

        try {
            const data = await fetchStockData(stock);

            if (data) {
                const priceUpdatedAtMs = Date.now();
                stock.currentPrice = data.regularMarketPrice;
                stock.previousClose = data.previousClose;
                stock.priceUpdatedAt = priceUpdatedAtMs;
                const updatePayload = {
                    currentPrice: data.regularMarketPrice,
                    previousClose: data.previousClose,
                    priceUpdatedAt: priceUpdatedAtMs
                };
                if (stock.marketType === 'us' || (!stock.marketType && stock.currency === 'USD')) {
                    if (data.extendedPrice > 0) {
                        stock.extendedPrice = data.extendedPrice;
                        stock.extendedBasePrice = data.regularMarketPrice;
                        stock.extendedUpdatedAt = Date.now();
                        updatePayload.extendedPrice = data.extendedPrice;
                        updatePayload.extendedBasePrice = data.regularMarketPrice;
                        updatePayload.extendedUpdatedAt = stock.extendedUpdatedAt;
                    } else {
                        stock.extendedPrice = null;
                        stock.extendedBasePrice = null;
                        updatePayload.extendedPrice = null;
                        updatePayload.extendedBasePrice = null;
                    }
                }
                if (updateStockBasePrice) updateStockBasePrice(stock);

                await db.collection('users').doc(user.value.uid).collection('stocks').doc(stock.id).update(updatePayload);

                stockStates.value[stock.id] = 'success';
                saveDailySnapshot();
            } else {
                stockStates.value[stock.id] = 'error';
            }
        } catch (e) {
            console.error(`Single update failed for ${stock.symbol}`, e);
            stockStates.value[stock.id] = 'error';
        }

        setTimeout(() => {
            if (stockStates.value[stock.id] === 'success') {
                stockStates.value[stock.id] = null;
            }
        }, 300000);
    };


    // v5.9.0: 匯率取得成功時，同時存本機與雲端，讓下次 API 掛掉時有東西可用。
    const applyExchangeRate = (rate, persistRemote = true) => {
        if (!(rate > 0)) return;
        exchangeRate.value = rate;
        exchangeRateConfirmed.value = true;
        try { localStorage.setItem('lastExchangeRate', String(rate)); } catch (e) { /* 私密瀏覽等情境可能寫不進去 */ }
        if (persistRemote && user.value) {
            db.collection('users').doc(user.value.uid).collection('settings').doc('config')
                .set({ exchangeRate: rate, exchangeRateUpdatedAt: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true })
                .catch(e => console.warn('[匯率] 寫入 settings 失敗', e));
        }
    };

    // v5.9.0: 換裝置時本機沒有紀錄，改從雲端 settings/config 撈上次成功的匯率當保底。
    // （這份資料以前只寫不讀，等於白存。）
    const loadSavedExchangeRate = async (uid) => {
        if (exchangeRateConfirmed.value) return;
        try {
            const doc = await db.collection('users').doc(uid).collection('settings').doc('config').get();
            const saved = doc.exists ? doc.data().exchangeRate : null;
            if (saved > 0) applyExchangeRate(saved, false);
        } catch (e) {
            console.warn('[匯率] 讀取雲端備援匯率失敗', e);
        }
    };

    const fetchExchangeRate = async () => {
        try {
            const r = await fetch('https://api.exchangerate-api.com/v4/latest/USD');
            const d = await r.json();
            applyExchangeRate(d?.rates?.TWD);
        } catch (e) {
            console.warn('[匯率] 線上更新失敗，沿用上次成功的匯率', e);
        }
    };

    return {
        fetchFuturesQuote,
        detectMarketType,
        autoDetectMarketTypes,
        autoCorrectMarketTypes,
        fetchStockData,
        autoFetchName,
        autoFetchTransName,
        fetchAllPrices,
        fetchPrices,
        updateSingleStock,
        applyExchangeRate,
        loadSavedExchangeRate,
        fetchExchangeRate
    };
}
