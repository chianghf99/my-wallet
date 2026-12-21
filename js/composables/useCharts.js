// js/composables/useCharts.js
// Chart.js 5 種圖表繪製（資產走勢＋大盤影子模擬、配置圓餅、每月獲利、持倉曝險趨勢）與現金流查詢

import { db } from '../firebase-config.js';
import {
    getLocalDate,
    getMonthEndDates,
    isFlowAfterStartSnapshot,
    formatNumber,
    formatCurrency
} from '../utils/format.js';
import {
    calcTwr,
    parseYahooHistory,
    calcBenchmarkSimulation,
    buildExposureTrend
} from '../utils/valuation.js';
import { CF_PROXY, fetchWithRetry } from './usePriceFetcher.js';
import {
    user,
    exchangeRate,
    cashData,
    isDarkMode,
    showPrivacy,
    sectionLoading,
    chartStartDate,
    chartEndDate,
    chartPnl,
    currentRange,
    monthlyProfitData,
    monthlyProfitRange,
    exposureTrendRange,
    exposureTrendStats,
    exposureTrendLoading
} from '../store/index.js';

const { ref } = Vue;

export function useCharts({ twStockList, usStockList, toastErr }) {
    let chartInstance = null, pieTwInstance = null, pieUsInstance = null, monthlyProfitChartInstance = null;

    const drawMonthlyChart = async () => {
        if (!user.value || !document.getElementById('monthlyProfitChart')) return;
        sectionLoading.value = true;
        try {
            const monthsToFetch = monthlyProfitRange.value;
            const today = new Date();
            const labels = [];
            const dataRealized = [];
            const dataDividend = [];
            const dataUnrealized = [];
            const tableData = [];

            // v5.35.0: 用本地欄位組月底邊界，避免 .toISOString() 轉成 UTC 導致月底全部少一天（如 11/30 變 11/29）。
            const monthBoundaries = getMonthEndDates(monthsToFetch, today);
            const earliestDate = monthBoundaries[monthBoundaries.length - 1];

            const historySnap = await db.collection('users').doc(user.value.uid).collection('history')
                .where('date', '>=', earliestDate)
                .orderBy('date', 'asc').get();
            const historyMap = {};
            historySnap.docs.forEach(doc => { historyMap[doc.id] = doc.data(); });

            const realizedSnap = await db.collection('users').doc(user.value.uid).collection('realized_gains')
                .where('date', '>=', earliestDate).get();
            const dividendSnap = await db.collection('users').doc(user.value.uid).collection('dividends')
                .where('date', '>=', earliestDate).get();

            const realizedList = realizedSnap.docs.map(d => d.data());
            const dividendList = dividendSnap.docs.map(d => d.data());

            for (let i = 0; i < monthsToFetch; i++) {
                const endOfMonth = monthBoundaries[i];
                const startOfMonth = monthBoundaries[i+1];
                const monthLabel = endOfMonth.substring(0, 7);

                const getHistoryForDate = (date) => {
                    if (historyMap[date]) return historyMap[date];
                    const dates = Object.keys(historyMap).filter(d => d <= date).sort();
                    return dates.length ? historyMap[dates[dates.length-1]] : null;
                };

                const endHist = getHistoryForDate(endOfMonth);
                const startHist = getHistoryForDate(startOfMonth);

                const realized = realizedList.filter(r => r.date > startOfMonth && r.date <= endOfMonth)
                    .reduce((acc, r) => acc + (r.currency === 'USD' ? r.pnl * exchangeRate.value : r.pnl), 0);
                
                const dividend = dividendList.filter(d => d.date > startOfMonth && d.date <= endOfMonth)
                    .reduce((acc, d) => acc + (d.currency === 'USD' ? d.amount * exchangeRate.value : d.amount), 0);

                // v5.9.0 bug fix: 原本是 (月底未實現 - 月初未實現) + 本月已實現，
                // 但「賣出時未實現損益本來就會等額下降」，加回 realized 之後這個欄位已經
                // 代表整個月的市值變動（含當月賣掉的部位），總計再加一次 realized 就重複計算。
                // 例：月初成本 100 現價 100，月中 120 賣出 → 舊版顯示已實現 20 + 未實現變動 20 = 40，實際只賺 20。
                // 正確拆法：未實現變動就是純粹的 ΔtotalPnL，總計 = 股息 + 已實現 + ΔtotalPnL。
                let unrealized = 0;
                if (endHist && startHist) {
                    unrealized = (endHist.totalPnL || 0) - (startHist.totalPnL || 0);
                }

                labels.unshift(monthLabel);
                dataRealized.unshift(realized);
                dataDividend.unshift(dividend);
                dataUnrealized.unshift(unrealized);
                tableData.push({
                    month: monthLabel,
                    dividend,
                    realized,
                    unrealized,
                    total: dividend + realized + unrealized
                });
            }

            monthlyProfitData.value = tableData;

            if (monthlyProfitChartInstance) monthlyProfitChartInstance.destroy();
            const isDark = document.documentElement.classList.contains('dark');
            const gridColor = isDark ? '#374151' : '#e5e7eb';
            
            monthlyProfitChartInstance = new Chart(document.getElementById('monthlyProfitChart').getContext('2d'), {
                type: 'bar',
                data: {
                    labels: labels,
                    datasets: [
                        { label: '股息', data: dataDividend, backgroundColor: '#f97316', stack: 'Stack 0' },
                        { label: '已實現', data: dataRealized, backgroundColor: '#3b82f6', stack: 'Stack 0' },
                        { label: '未實現變動', data: dataUnrealized, backgroundColor: '#a78bfa', stack: 'Stack 0' }
                    ]
                },
                options: {
                    responsive: true, maintainAspectRatio: false,
                    scales: {
                        x: { stacked: true, grid: { display: false }, ticks: { color: isDark ? '#9ca3af' : '#666' } },
                        y: { stacked: true, grid: { color: gridColor }, ticks: { color: isDark ? '#9ca3af' : '#666', callback: v => formatNumber(v) } }
                    },
                    plugins: {
                        legend: { labels: { color: isDark ? '#e5e7eb' : '#666' } },
                        tooltip: {
                            callbacks: {
                                label: function(c) {
                                    return c.dataset.label + ': ' + formatCurrency(c.raw, 'TWD');
                                }
                            }
                        }
                    }
                }
            });
        } catch (e) {
            console.error('Monthly Chart Error', e);
        } finally {
            sectionLoading.value = false;
        }
    };

    const setChartRange = (range) => {
        currentRange.value = range;
        const end = new Date();
        let start = new Date();
        if (range === '1M') start.setMonth(start.getMonth() - 1);
        else if (range === '3M') start.setMonth(start.getMonth() - 3);
        else if (range === '6M') start.setMonth(start.getMonth() - 6);
        else if (range === 'YTD') start = new Date(new Date().getFullYear(), 0, 1);
        else if (range === 'ALL') start = new Date(2020, 0, 1);
        const offset = start.getTimezoneOffset() * 60000;
        const endOffset = end.getTimezoneOffset() * 60000;
        chartStartDate.value = new Date(start.getTime() - offset).toISOString().split('T')[0];
        chartEndDate.value = new Date(end.getTime() - endOffset).toISOString().split('T')[0];
        drawChart();
    };

    // --- v5.27.0: 持倉曝險趨勢 ---
    //
    // 不需要補任何歷史資料。每日快照存的是 leverage (=A/N) 與 exposure (=E/N)，
    // 而持倉曝險 = E/A = exposure ÷ leverage —— 兩者相除 N 就約掉了。
    // 所以既有的每一筆快照都能直接還原出當天的持倉曝險。
    //
    // 為什麼另開一張圖而不是加到資產走勢：單位是倍數不是金額，
    // 同圖要用副 Y 軸，v5.21.0 正是因為那樣難以判讀才把槓桿比曲線移除的。
    let exposureChartInstance = null;

    const exposureTrendBounds = () => {
        const today = getLocalDate();
        const back = (months) => {
            const d = new Date(today + 'T00:00:00');
            d.setMonth(d.getMonth() - months);
            const p = n => String(n).padStart(2, '0');
            return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
        };
        switch (exposureTrendRange.value) {
            case '1M': return { start: back(1), end: today };
            case '6M': return { start: back(6), end: today };
            case '1Y': return { start: back(12), end: today };
            case 'ALL': return { start: '1970-01-01', end: today };
            default: return { start: back(3), end: today };
        }
    };

    const drawExposureTrend = async () => {
        const canvas = document.getElementById('exposureTrendChart');
        if (!user.value || !canvas) return;
        exposureTrendLoading.value = true;
        try {
            const { start, end } = exposureTrendBounds();
            const snap = await db.collection('users').doc(user.value.uid).collection('history')
                .where('date', '>=', start).where('date', '<=', end)
                .orderBy('date', 'asc').get();

            // 推導與統計是純函式（js/utils/valuation.js），可離線測試
            const { points, stats } = buildExposureTrend(snap.docs.map(d => d.data()));
            const vals = points.map(p => p.pos);
            exposureTrendStats.value = stats;

            if (exposureChartInstance) exposureChartInstance.destroy();
            if (!points.length) return;

            const isDark = document.documentElement.classList.contains('dark');
            const gridColor = isDark ? '#374151' : '#e5e7eb';
            const line = '#a855f7';
            exposureChartInstance = new Chart(canvas.getContext('2d'), {
                type: 'line',
                data: {
                    labels: points.map(p => p.date),
                    datasets: [
                        {
                            label: '持倉曝險倍率',
                            data: vals,
                            borderColor: line,
                            backgroundColor: isDark ? 'rgba(168,85,247,0.15)' : 'rgba(168,85,247,0.10)',
                            fill: true, tension: 0.3, pointRadius: 0, pointHitRadius: 12, borderWidth: 2
                        },
                        {
                            // 1x = 純現貨，作為判讀基準線
                            label: '1x（純現貨）',
                            data: vals.map(() => 1),
                            borderColor: isDark ? '#4b5563' : '#d1d5db',
                            borderDash: [4, 4], borderWidth: 1, pointRadius: 0, fill: false
                        }
                    ]
                },
                options: {
                    responsive: true, maintainAspectRatio: false,
                    interaction: { mode: 'index', intersect: false },
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            callbacks: {
                                label: c => `${c.dataset.label}: ${Number(c.parsed.y).toFixed(2)}x`
                            }
                        }
                    },
                    scales: {
                        x: { grid: { display: false }, ticks: { maxTicksLimit: 6, font: { size: 9 }, color: '#9ca3af' } },
                        y: {
                            grid: { color: gridColor },
                            ticks: { font: { size: 9 }, color: '#9ca3af', callback: v => Number(v).toFixed(1) + 'x' },
                            // 貼著資料範圍縮放，不硬把 1x 塞進視野 —— 這張圖要看的是
                            // 「配置有沒有偏離自己的目標」，長期都在 2x 以上時強留 1x
                            // 會讓超過三成的高度空著、把實際變化壓平。
                            // 1x 基準線仍然畫著，落在範圍內時自然看得到。
                            suggestedMin: Math.min(...vals) - 0.1,
                            suggestedMax: Math.max(...vals) + 0.1
                        }
                    }
                }
            });
        } catch (e) {
            toastErr('載入持倉曝險趨勢失敗：' + e.message);
        } finally {
            exposureTrendLoading.value = false;
        }
    };

    const setExposureTrendRange = (r) => {
        exposureTrendRange.value = r;
        setTimeout(drawExposureTrend, 50);
    };

    const fetchCashFlowsInRange = async (fromDate, toDate, startSnapshotTs = null) => {
        if (!user.value) return [];
        const startSnapTsMs = startSnapshotTs && typeof startSnapshotTs.toMillis === 'function' ? startSnapshotTs.toMillis() : null;
        try {
            const snap = await db.collection('users').doc(user.value.uid).collection('transactions')
                .where('date', '>=', fromDate)
                .where('date', '<=', toDate).get();
            const list = [];
            for (const doc of snap.docs) {
                const t = doc.data();
                const txTsMs = t.timestamp && typeof t.timestamp.toMillis === 'function' ? t.timestamp.toMillis() : null;
                if (t.type === 'fund_buy') {
                    if (!isFlowAfterStartSnapshot(t.date, fromDate, txTsMs, startSnapTsMs)) continue;
                    const amt = Math.abs(t.totalAmount || 0);
                    const currency = t.currency === 'USD' ? 'USD' : 'TWD';
                    if (t.cashSynced === true) {
                        // 扣帳本活存買基金：對總淨資產是內部搬錢；對不含基金的台/美股視角則是現金流出
                        list.push({
                            date: t.date,
                            currency,
                            amount: -amt,
                            isFuturesTransfer: false,
                            isFundTransfer: true,
                            isExternalFundInflow: false
                        });
                    } else {
                        // 外部帳戶買基金：對總淨資產是外部資金流入；對不含基金的視角則忽略
                        list.push({
                            date: t.date,
                            currency,
                            amount: amt,
                            isFuturesTransfer: false,
                            isFundTransfer: false,
                            isExternalFundInflow: true
                        });
                    }
                    continue;
                }
                if (t.symbol !== 'CASH') continue;
                if (t.type !== 'deposit' && t.type !== 'withdraw') continue;
                if (!isFlowAfterStartSnapshot(t.date, fromDate, txTsMs, startSnapTsMs)) continue;
                const isFuturesTransfer = Boolean(t.linkedFuturesTxId) || `${t.name || ''}${t.memo || ''}`.includes('期貨保證金');
                const amt = Math.abs(t.totalAmount || 0);
                const signed = t.type === 'deposit' ? amt : -amt;
                list.push({
                    date: t.date,
                    currency: t.currency === 'USD' ? 'USD' : 'TWD',
                    amount: signed,
                    isFuturesTransfer,
                    isFundTransfer: false,
                    isExternalFundInflow: false
                });
            }
            return list;
        } catch (e) {
            console.warn('[期間損益] 取得資金進出失敗，本次不扣除本金', e);
            return [];
        }
    };

    // --- 10. 圖表繪製（資產走勢、大盤影子模擬與配置圓餅）---
    const chartViewMode = ref('networth'); // 'networth' | 'twWithFutures' | 'twOnly' | 'usOnly'
    const benchmarkLoading = ref(false);
    const benchmarkError = ref('');
    const benchmarkMemCache = new Map();
    const benchmarkInFlight = new Map();
    let lastChartCtx = null;

    // v6.0.2: 取得基準標的（0050.TW / VOO）的每日還原收盤價（含配息再投入與拆股還原）
    // 修正 v6.0.0 快取僅比對 fetchedDate === today 的問題：若凌晨開盤前抓過一次，
    // 當天收盤後仍會命中舊快取而缺少今日收盤價（導致今日與昨日模擬淨值相同）。
    // 改用 fetchedAt + 報價最新日期判斷：
    //   - 純過去區間（toDate < today 且已涵蓋）：快取 12 小時
    //   - 台股已涵蓋今日且抓於台北 14:00 之後（已收盤定案）：快取 6 小時
    //   - 其餘（開盤前、盤中、或尚未涵蓋今日）：快取 5 分鐘，確保收盤後自動更新
    const fetchBenchmarkHistory = async (symbol, fromDate, toDate) => {
        const today = getLocalDate();
        const cacheKey = `mywallet_bench_${symbol}_v2`;
        const isTwSymbol = symbol.endsWith('.TW') || symbol.endsWith('.TWO');
        const isAfterTwClose = (tsMs) => {
            const parts = new Intl.DateTimeFormat('en-GB', {
                timeZone: 'Asia/Taipei', hour: '2-digit', hour12: false
            }).formatToParts(new Date(tsMs));
            const h = Number((parts.find(p => p.type === 'hour') || {}).value);
            return isFinite(h) && h >= 14 && h < 24;
        };
        const checkHit = (entry) => {
            if (!entry || !Array.isArray(entry.series) || entry.series.length < 2) return false;
            if (!isFinite(entry.fetchedAt) || entry.coveredFrom > fromDate) return false;
            const ageMs = Date.now() - entry.fetchedAt;
            if (ageMs < 0) return false;
            const lastDate = entry.series[entry.series.length - 1].date;
            if (toDate < today && lastDate >= toDate) return ageMs < 12 * 3600 * 1000;
            if (isTwSymbol && lastDate >= today && entry.fetchedDate === today && isAfterTwClose(entry.fetchedAt)) {
                return ageMs < 6 * 3600 * 1000;
            }
            return ageMs < 5 * 60 * 1000;
        };

        const mem = benchmarkMemCache.get(symbol);
        if (checkHit(mem)) return mem.series;

        try {
            const raw = localStorage.getItem(cacheKey);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (checkHit(parsed)) {
                    benchmarkMemCache.set(symbol, parsed);
                    return parsed.series;
                }
            }
        } catch (_) { /* 略過無效快取 */ }

        const inflightKey = `${symbol}:${fromDate}`;
        if (benchmarkInFlight.has(inflightKey)) return benchmarkInFlight.get(inflightKey);

        const task = (async () => {
            const fromMs = Date.parse(`${fromDate}T00:00:00Z`);
            const fiveYearsAgoMs = Date.now() - 5 * 366 * 86400000;
            const p1Ms = Math.min(isFinite(fromMs) ? fromMs - 14 * 86400000 : fiveYearsAgoMs, fiveYearsAgoMs);
            const p1 = Math.max(0, Math.floor(p1Ms / 1000));
            const p2 = Math.floor((Date.now() + 2 * 86400000) / 1000);
            const fallbackTz = isTwSymbol ? 'Asia/Taipei' : 'America/New_York';
            const hosts = ['query2.finance.yahoo.com', 'query1.finance.yahoo.com'];

            for (const host of hosts) {
                try {
                    const url = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&period1=${p1}&period2=${p2}&events=div%2Csplits`;
                    const resp = await fetchWithRetry(CF_PROXY + encodeURIComponent(url), 1, 9000);
                    if (resp.status === 429 || !resp.ok) continue;
                    const json = JSON.parse(await resp.text());
                    if (json && json.chart && json.chart.error) return null;
                    const series = parseYahooHistory(json, fallbackTz, isTwSymbol ? 0 : 1);
                    if (series.length >= 2) {
                        const coveredFrom = fromDate < series[0].date ? fromDate : series[0].date;
                        const entry = { fetchedDate: today, fetchedAt: Date.now(), coveredFrom, series };
                        benchmarkMemCache.set(symbol, entry);
                        try { localStorage.setItem(cacheKey, JSON.stringify(entry)); } catch (_) { /* quota 滿則只用記憶體 */ }
                        return series;
                    }
                } catch (e) {
                    console.warn(`[Benchmark] ${symbol} (${host}) 取得失敗`, e);
                }
            }
            return null;
        })();

        benchmarkInFlight.set(inflightKey, task);
        try { return await task; } finally { benchmarkInFlight.delete(inflightKey); }
    };

    const renderAssetChart = () => {
        if (!lastChartCtx || !document.getElementById('assetChart')) return;
        const { d, rateOf, calcNetWorth, twWithFuturesSeries, twOnlySeries, usOnlySeries, benchmarks } = lastChartCtx;

        if (chartInstance) chartInstance.destroy();
        const isDark = document.documentElement.classList.contains('dark');
        const totalColor = isDark ? '#a78bfa' : '#1f2937';
        const gridColor = isDark ? '#374151' : '#e5e7eb';
        const labels = d.map(x => x.date);
        const mode = chartViewMode.value;

        let datasets = [];
        let yTickFmt = v => 'NT$' + (v / 10000).toFixed(0) + '萬';
        let tooltipCurrency = 'TWD';

        if (mode === 'twWithFutures' || mode === 'twOnly' || mode === 'usOnly') {
            const cfgMap = {
                twWithFutures: {
                    label: '台幣投資（台股＋期貨）',
                    benchLabel: '模擬 0050（同現金流含息）',
                    color: '#f59e0b',
                    fill: 'rgba(245, 158, 11, 0.10)',
                    actual: twWithFuturesSeries.map(p => p.value),
                    sim: benchmarks && benchmarks.twWithFutures && benchmarks.twWithFutures.valid
                        ? benchmarks.twWithFutures.simSeries.map(p => p.value) : null,
                    currency: 'TWD'
                },
                twOnly: {
                    label: '純台股帳戶（不含期貨）',
                    benchLabel: '模擬 0050（同現金流含息）',
                    color: '#3b82f6',
                    fill: 'rgba(59, 130, 246, 0.10)',
                    actual: twOnlySeries.map(p => p.value),
                    sim: benchmarks && benchmarks.twOnly && benchmarks.twOnly.valid
                        ? benchmarks.twOnly.simSeries.map(p => p.value) : null,
                    currency: 'TWD'
                },
                usOnly: {
                    label: '美股帳戶（USD 原幣）',
                    benchLabel: '模擬 VOO（同現金流含息）',
                    color: '#f43f5e',
                    fill: 'rgba(244, 63, 94, 0.10)',
                    actual: usOnlySeries.map(p => p.value),
                    sim: benchmarks && benchmarks.usOnly && benchmarks.usOnly.valid
                        ? benchmarks.usOnly.simSeries.map(p => p.value) : null,
                    currency: 'USD'
                }
            };
            const cfg = cfgMap[mode];
            tooltipCurrency = cfg.currency;
            if (cfg.currency === 'USD') {
                yTickFmt = v => Math.abs(v) >= 1000 ? 'US$' + (v / 1000).toFixed(0) + 'k' : 'US$' + Math.round(v);
            }
            datasets = [
                { label: cfg.label, data: cfg.actual, borderColor: cfg.color, fill: true, backgroundColor: cfg.fill, borderWidth: 2.5, tension: 0.25, yAxisID: 'y' }
            ];
            if (cfg.sim) {
                datasets.push({
                    label: cfg.benchLabel,
                    data: cfg.sim,
                    borderColor: '#10b981',
                    borderDash: [6, 4],
                    borderWidth: 2,
                    fill: false,
                    tension: 0.25,
                    yAxisID: 'y'
                });
            }
        } else {
            // 預設總資產走勢模式：維持原本淨資產與各帳戶，額外提供可點擊圖例展開的「台幣投資」與「模擬 0050」
            datasets = [
                { label: '淨資產 (Net Worth)', data: d.map(calcNetWorth), borderColor: totalColor, fill: true, backgroundColor: isDark ? 'rgba(167, 139, 250, 0.1)' : 'rgba(31,41,55,0.1)', tension: 0.3, yAxisID: 'y' },
                { label: '台幣投資 (台股+期貨)', data: twWithFuturesSeries.map(p => p.value), borderColor: '#f59e0b', hidden: true, tension: 0.3, yAxisID: 'y' },
                { label: '台股 (Stock)', data: d.map(x => x.twVal), borderColor: '#3b82f6', hidden: true, tension: 0.3, yAxisID: 'y' },
                { label: '美股 (Stock TWD)', data: d.map(x => (x.usVal || 0) * rateOf(x)), borderColor: '#ef4444', hidden: true, tension: 0.3, yAxisID: 'y' },
                { label: '台股帳戶 (Stock+Cash)', data: d.map(x => (x.twVal || 0) + (x.twCash || 0)), borderColor: '#93c5fd', borderDash: [5, 5], hidden: true, tension: 0.3, yAxisID: 'y' },
                { label: '美股帳戶 (Stock+Cash)', data: d.map(x => ((x.usVal || 0) + (x.usCash || 0)) * rateOf(x)), borderColor: '#fca5a5', borderDash: [5, 5], hidden: true, tension: 0.3, yAxisID: 'y' },
            ];
            if (benchmarks && benchmarks.twWithFutures && benchmarks.twWithFutures.valid) {
                datasets.push({
                    label: '模擬 0050 (同台幣現金流)',
                    data: benchmarks.twWithFutures.simSeries.map(p => p.value),
                    borderColor: '#10b981',
                    borderDash: [6, 4],
                    hidden: true,
                    tension: 0.3,
                    yAxisID: 'y'
                });
            }
        }

        chartInstance = new Chart(document.getElementById('assetChart').getContext('2d'), {
            type: 'line',
            data: { labels, datasets },
            options: {
                responsive: true, maintainAspectRatio: false,
                interaction: { mode: 'index', intersect: false },
                elements: {
                    point: {
                        radius: labels.length > 45 ? 0 : 2.5,
                        hoverRadius: 5,
                        hitRadius: 10
                    }
                },
                scales: {
                    y: { ticks: { callback: yTickFmt, color: isDark ? '#9ca3af' : '#666' }, grid: { color: gridColor } },
                    x: { ticks: { color: isDark ? '#9ca3af' : '#666' }, grid: { color: gridColor } }
                },
                plugins: {
                    legend: { labels: { color: isDark ? '#e5e7eb' : '#666' } },
                    tooltip: {
                        callbacks: {
                            label: (ctx) => {
                                const v = ctx.parsed.y;
                                if (!showPrivacy.value) return `${ctx.dataset.label}: ****`;
                                return `${ctx.dataset.label}: ${formatCurrency(v, tooltipCurrency)}`;
                            }
                        }
                    }
                }
            }
        });
    };

    const setChartViewMode = (mode) => {
        chartViewMode.value = mode;
        renderAssetChart();
    };

    const drawChart = async () => {
        if (!user.value || !document.getElementById('assetChart')) return;
        const snap = await db.collection('users').doc(user.value.uid).collection('history')
            .where('date', '>=', chartStartDate.value)
            .where('date', '<=', chartEndDate.value)
            .orderBy('date', 'asc').get();
        const d = snap.docs.map(x => x.data());

        // v5.9.0: 快照有存當日匯率就用當日的；舊資料沒有才退回今天的匯率。
        const rateOf = x => (x.rate > 0 ? x.rate : exchangeRate.value);

        // 計算期間損益、分市場時間加權報酬率 (TWR) 與大盤影子模擬 (PME)
        const calcNetWorth = x => {
            if (x.totalVal !== undefined && x.totalVal > 0) return x.totalVal;
            const r = rateOf(x);
            const asset = (x.twVal || 0) + (x.twCash || 0) + ((x.usVal || 0) + (x.usCash || 0)) * r + (x.realestate || 0) + (x.futures || 0) + (x.funds || 0);
            return asset - (x.loan || 0);
        };

        const twWithFuturesSeries = d.map(x => ({ date: x.date, value: (x.twVal || 0) + (x.twCash || 0) + (x.futures || 0) }));
        const twOnlySeries = d.map(x => ({ date: x.date, value: (x.twVal || 0) + (x.twCash || 0) }));
        const usOnlySeries = d.map(x => ({ date: x.date, value: (x.usVal || 0) + (x.usCash || 0) }));

        let benchmarks = null;
        if (d.length >= 2) {
            const startVal = calcNetWorth(d[0]);
            const endVal = calcNetWorth(d[d.length - 1]);
            const fromDate = d[0].date;
            const toDate = d[d.length - 1].date;

            benchmarkLoading.value = true;
            benchmarkError.value = '';
            const [flows, hist0050, histVoo] = await Promise.all([
                fetchCashFlowsInRange(fromDate, toDate, d[0].timestamp || null),
                fetchBenchmarkHistory('0050.TW', fromDate, toDate),
                fetchBenchmarkHistory('VOO', fromDate, toDate)
            ]);
            benchmarkLoading.value = false;
            if (!hist0050 && !histVoo) benchmarkError.value = '暫時無法取得 0050 / VOO 歷史報價';

            // 總淨資產的外部淨流入（排除期貨保證金與扣活存買基金等內部搬錢）
            const netFlow = flows
                .filter(f => !f.isFuturesTransfer && !f.isFundTransfer)
                .reduce((acc, f) => acc + f.amount * (f.currency === 'USD' ? exchangeRate.value : 1), 0);
            const amount = endVal - startVal - netFlow;
            const base = Math.abs(startVal) + Math.max(0, netFlow);
            const pct = base !== 0 ? (amount / base) * 100 : 0;

            const twWithFuturesFlows = flows.filter(f => f.currency === 'TWD' && !f.isFuturesTransfer && !f.isExternalFundInflow);
            const twOnlyFlows = flows.filter(f => f.currency === 'TWD' && !f.isExternalFundInflow);
            const usOnlyFlows = flows.filter(f => f.currency === 'USD' && !f.isExternalFundInflow);

            // v5.39.0: 排除房地產，分三個投資帳戶計算 TWR 時間加權報酬率
            const twWithFutures = calcTwr(twWithFuturesSeries, twWithFuturesFlows);
            const twOnly = calcTwr(twOnlySeries, twOnlyFlows);
            const usOnly = calcTwr(usOnlySeries, usOnlyFlows);

            // v6.0.0: 同現金流影子大盤模擬（0050.TW / VOO 含息還原價）
            benchmarks = {
                twWithFutures: hist0050 ? calcBenchmarkSimulation(twWithFuturesSeries, twWithFuturesFlows, hist0050) : null,
                twOnly: hist0050 ? calcBenchmarkSimulation(twOnlySeries, twOnlyFlows, hist0050) : null,
                usOnly: histVoo ? calcBenchmarkSimulation(usOnlySeries, usOnlyFlows, histVoo) : null,
            };

            chartPnl.value = { amount, pct, startVal, endVal, netFlow, twr: { twWithFutures, twOnly, usOnly }, benchmarks };
        } else if (d.length === 1) {
            chartPnl.value = { amount: 0, pct: 0, startVal: calcNetWorth(d[0]), endVal: calcNetWorth(d[0]), netFlow: 0, twr: null, benchmarks: null };
        } else {
            chartPnl.value = { amount: null, pct: null, startVal: null, endVal: null, netFlow: 0, twr: null, benchmarks: null };
        }

        lastChartCtx = { d, rateOf, calcNetWorth, twWithFuturesSeries, twOnlySeries, usOnlySeries, benchmarks };
        renderAssetChart();
    };
    // v4.9.0: 單環圓餅，各持股 + 現金各一片，分母 = 股票現值 + 同幣別現金
    const drawPieCharts = () => {
        if (pieTwInstance) pieTwInstance.destroy();
        if (pieUsInstance) pieUsInstance.destroy();

        const isDark = isDarkMode.value;
        const cashTwd = cashData.value.twd || 0;
        const cashUsd = cashData.value.usd || 0;

        const twColors = ['#3b82f6','#2563eb','#1d4ed8','#60a5fa','#93c5fd','#1e40af','#0ea5e9','#0284c7','#0369a1','#bfdbfe'];
        const usColors = ['#ef4444','#dc2626','#b91c1c','#f87171','#fca5a5','#991b1b','#f97316','#ea580c','#c2410c','#fee2e2'];
        const cashColor = '#9ca3af';

        const makeTooltip = (currency) => ({
            callbacks: {
                label: function(c) {
                    const l = c.label || '';
                    const v = c.raw;
                    const total = c.chart._metasets[c.datasetIndex].total;
                    const p = total > 0 ? ((v / total) * 100).toFixed(1) + '%' : '0%';
                    return `${l}: ${formatCurrency(v, currency)} (${p})`;
                }
            }
        });

        if (document.getElementById('pieTw') && (twStockList.value.length || cashTwd > 0)) {
            const labels = [...twStockList.value.map(s => s.name || s.symbol)];
            const data   = [...twStockList.value.map(s => s.currentPrice * s.shares)];
            const colors = [...twStockList.value.map((_, i) => twColors[i % twColors.length])];
            if (cashTwd > 0) { labels.push('現金 (TWD)'); data.push(cashTwd); colors.push(cashColor); }
            pieTwInstance = new Chart(document.getElementById('pieTw'), {
                type: 'doughnut',
                data: { labels, datasets: [{ data, backgroundColor: colors, borderWidth: 2, hoverOffset: 8 }] },
                options: {
                    responsive: true, maintainAspectRatio: false,
                    plugins: { tooltip: makeTooltip('TWD'), legend: { display: false } }
                }
            });
        }

        if (document.getElementById('pieUs') && (usStockList.value.length || cashUsd > 0)) {
            const labels = [...usStockList.value.map(s => s.name || s.symbol)];
            const data   = [...usStockList.value.map(s => s.currentPrice * s.shares)];
            const colors = [...usStockList.value.map((_, i) => usColors[i % usColors.length])];
            if (cashUsd > 0) { labels.push('現金 (USD)'); data.push(cashUsd); colors.push(cashColor); }
            pieUsInstance = new Chart(document.getElementById('pieUs'), {
                type: 'doughnut',
                data: { labels, datasets: [{ data, backgroundColor: colors, borderWidth: 2, hoverOffset: 8 }] },
                options: {
                    responsive: true, maintainAspectRatio: false,
                    plugins: { tooltip: makeTooltip('USD'), legend: { display: false } }
                }
            });
        }
    };

    return {
        chartViewMode,
        benchmarkLoading,
        benchmarkError,
        drawChart,
        drawPieCharts,
        drawMonthlyChart,
        drawExposureTrend,
        setExposureTrendRange,
        setChartRange,
        setChartViewMode
    };
}
