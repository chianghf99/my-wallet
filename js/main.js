import { db, auth, rtdb } from './firebase-config.js';
import { getLocalDate, getMonthEndDates, isFlowAfterStartSnapshot, formatNumber, formatCurrency, getPnlClass, getRoi, formatChange, getTypeName, getAmountSign, getFuturesDisplayName } from './utils/format.js';
import { TAIFEX_PRODUCTS, TAIFEX_MIS_URL, taifexRequestBody, contractMonthOf, pickContract, pickFreshest, pickFromOpenData, OPEN_DATA_CONTRACT, cnyesUrl, cnyesEntry, parseCnyesQuote, TAIFEX_MARGINS, FUTURES_FEE_PRODUCTS, normalizeFuturesFeeMap, calcFuturesLegCost, calcFuturesRolloverCost, rolloverCostOf, summarizeRolloverCosts, futuresDefaultsFor, nextSettlementDate, settlementAfter, settlementStatusOf, splitPosition, mergePositions, mergeAllPositions, undoOpenPlan, undoOpenEffect, vwapOfOpens, repointTx } from './utils/futures.js';
import { computePortfolio, calcStats, calcStockExposure, calcDailyChange, getUsMarketSession, hasValidExtendedPrice, calcExtendedChange, parseYahooChartMeta, calcFuturesRiskMetrics, calcTwr, parseYahooHistory, calcBenchmarkSimulation, calcFundsValueTwd, calcFundsCostTwd, calcFuturesMarginCash, calcFuturesMarginUsed, calcFuturesExposure, buildExposureTrend } from './utils/valuation.js';
import { cnyesFundSearchUrl, cnyesFundDetailUrl, parseCnyesFundSearch, parseCnyesFundQuote, calcFundMarketValue, isAutoTrackedFund, applyFundDcaAddition } from './utils/funds.js';
import { buildSubscriptionPayload, resolveLiveStockUpdate, resolveLiveFuturesUpdate, classifyBridgeHealth } from './utils/live-quotes.js';
import { stockChangelog } from './changelog.js';

import { 
    user, stocks, exchangeRate, exchangeRateConfirmed, lastUpdated, loadingTarget, isLoading, viewMode, isMobile, showPrivacy, defaultPrivacyHidden, hideZeroShares, showSettingsModal, isDarkMode, activeSection, showChangelog, toasts, formErrors, showLeverageNotes, autoBackupEnabled, autoBackupIntervalDays, lastBackupAt, showBackupReminder, stockStates, sectionLoading, showStockNoteModal, stockNoteForm, showHistoryModal, historyRecords, historyFilterYear, availableYears, historyFilterMonth, historyOnlyEdited, showDeleteModal, pendingDeleteTx, showEditTxModal, editTxForm, showHistoryEditModalVisible, historyEditForm, showBulkHistoryModal, bulkHistoryForm, bulkHistoryBusy, notes, showNoteModalVisible, noteForm, loanList, showLoanMgrModal, inlineNewLoan, inlineLoanName, loanForm, cashData, prevDayData, realEstateList, showRealEstateModal, realEstateForm, chartStartDate, chartEndDate, chartPnl, currentRange, divRange, divSearchQuery, divStartDate, divEndDate, realizedStartDate, realizedEndDate, transStartDate, transEndDate, transFilterType, transSearchQuery, sortKeyTrans, sortOrderTrans, sortKeyDiv, sortOrderDiv, realizedGains, realizedSearchQuery, sortKeyRealized, sortOrderRealized, realizedRange, dividendRecords, transactionHistory, showModal, isEditing, form, showTransModal, isFundMode, isLoanMode, loanCashMode, transForm,
    monthlyProfitData, monthlyProfitRange,
    futuresMargin, futuresPositions, showFuturesModal, futuresForm, showFuturesMarginModal, futuresMarginForm, futuresLoading, futuresTransactions, showFuturesActionModal, futuresActionForm,
    futuresHistoryRange, futuresHistoryStart, futuresHistoryEnd, editingFuturesFeeId, editingFuturesFeeValue,
    futuresFeeRates, showFuturesFeeModal, futuresFeeForm,
    latestSnapshotDate,
    exposureTrendRange, exposureTrendStats, exposureTrendLoading,
    showFuturesTxEditModal, futuresTxEditForm,
    investmentsTab, performanceTab, overviewTab, futuresViewTab, showRefreshMenu, showQuickAddMenu, showAssetCardDetails,
    mutualFundList, showMutualFundModal, mutualFundForm,
    fundsLoading, fundSearchQuery, fundSearchResults, fundSearching, fundSearchError,
    showFundDcaModal, fundDcaForm
} from './store/index.js';
const { createApp, ref, computed, onMounted, watch } = Vue;

// =============================================================================
// 資產紀錄帳本的主程式。mystock.html 只有模板（5000 多行全是 markup、零邏輯），
// 畫面行為與資料存取都在這個檔案。
//
// 檔案很長，但結構固定是三層：
//   1) 最上面的 import —— 共用邏輯一律放在外面。utils/valuation.js（估值）與
//      utils/futures.js（期貨取價）由前端與 scripts/snapshot.mjs 共用同一份，
//      改公式只改那裡；store/index.js 收全部的響應式狀態。
//      所以這個檔案裡不該再出現估值公式或狀態宣告。
//   2) createApp().setup() —— 以下所有程式碼，依編號分成 15 個區塊。
//   3) 最後的 return {} —— 列出要給模板用的東西。
//
// 找路：grep '// ---' 會印出全部區塊標題。順序是
//   1 變數定義 → 2 初始化與監聽 → 3 計算屬性 → 4 輔助函數 → 5 匯出/匯入/清除
//   → 6 歷史紀錄 → 7 貸款與備註 → 8 交易修改與刪除 → 9 每日快照與現金
//   → 10 圖表 → 11 股票買賣與記帳 → 12 股票主檔 CRUD → 13 報價來源
//   → 14 批次取價與匯率 → 15 回傳給模板
//
// 編號只為了導覽，沒有程式意義。新增功能請併進語意最接近的區塊，不要往檔尾堆。
// =============================================================================

        createApp({
            setup() {
                // --- 1. 變數定義區 ---
                const futuresHistoryTab = ref('pnl');
                const usMarketSession = ref(getUsMarketSession());

                // --- v5.15.0: 非阻斷式提示 (toast) ---
                // 只取代「通知類」的 alert；刪除資料前的 confirm() 一律保留，
                // 那種阻斷式確認是刻意要擋住使用者的。
                let _toastSeq = 0;
                const showToast = (message, type = 'info', duration = 3600) => {
                    const id = ++_toastSeq;
                    toasts.value.push({ id, message, type });
                    setTimeout(() => { toasts.value = toasts.value.filter(t => t.id !== id); }, duration);
                };
                const dismissToast = (id) => { toasts.value = toasts.value.filter(t => t.id !== id); };
                const toastOk = (m) => showToast(m, 'success');
                const toastErr = (m) => showToast(m, 'error', 5000);

                // --- v5.15.0: 表單行內驗證 ---
                // 取代「請輸入金額」這類 alert：訊息直接顯示在出問題的欄位下方，
                // 使用者不必自己猜是哪一格。
                const clearFormErrors = () => { formErrors.value = {}; };
                const setFormError = (field, message) => {
                    formErrors.value = { ...formErrors.value, [field]: message };
                    return false;
                };
                /** 逐條檢查，回傳是否全部通過；錯誤會累積顯示，不會只跳第一個 */
                const validateForm = (rules) => {
                    clearFormErrors();
                    let ok = true;
                    for (const [field, valid, message] of rules) {
                        if (!valid) { setFormError(field, message); ok = false; }
                    }
                    return ok;
                };
                let unsubscribeRealEstate = null, unsubscribeFuturesPositions = null, unsubscribeFuturesMargin = null, unsubscribeFuturesTransactions = null, unsubscribeFuturesFees = null;
                // --- v6.2.0: 即時報價 (Firebase RTDB 串流) ---
                // 只更新 Vue 記憶體與顯示閃爍，絕不觸發 Firestore 寫入或 saveDailySnapshot。
                const LIVE_QUOTES_STORAGE_KEY = 'mywallet_live_quotes';
                let _savedLivePref = false;
                try { _savedLivePref = localStorage.getItem(LIVE_QUOTES_STORAGE_KEY) === '1'; } catch (e) {}
                const liveQuotesEnabled = ref(_savedLivePref);
                const liveQuotesData = ref(null);
                const liveQuotesError = ref(null);
                const rtdbConnected = ref(false);
                const liveEmptySnapshot = ref(false);
                const liveQuoteFlash = ref({});
                const liveNowTick = ref(Date.now());
                let _liveQuotesRef = null;
                let _liveQuotesHandler = null;
                let _rtdbConnRef = null;
                let _rtdbConnHandler = null;
                let _liveSubTimer = null;
                let _lastSubSignature = '';
                const _stockBasePrices = new Map();
                const _futuresBasePrices = new Map();
                const _flashTimers = new Map();

                const triggerQuoteFlash = (flashKey, prevPrice, nextPrice) => {
                    if (!(prevPrice > 0) || !(nextPrice > 0) || prevPrice === nextPrice) return;
                    const cls = nextPrice > prevPrice ? 'quote-flash-up' : 'quote-flash-down';
                    clearTimeout(_flashTimers.get(flashKey));
                    if (liveQuoteFlash.value[flashKey]) {
                        const cleared = { ...liveQuoteFlash.value };
                        delete cleared[flashKey];
                        liveQuoteFlash.value = cleared;
                        requestAnimationFrame(() => {
                            liveQuoteFlash.value = { ...liveQuoteFlash.value, [flashKey]: cls };
                        });
                    } else {
                        liveQuoteFlash.value = { ...liveQuoteFlash.value, [flashKey]: cls };
                    }
                    _flashTimers.set(flashKey, setTimeout(() => {
                        const next = { ...liveQuoteFlash.value };
                        delete next[flashKey];
                        liveQuoteFlash.value = next;
                    }, 750));
                };

                const snapshotStockBase = (list) => {
                    const keep = new Set();
                    for (const s of list) {
                        keep.add(s.id);
                        _stockBasePrices.set(s.id, {
                            currentPrice: s.currentPrice,
                            previousClose: s.previousClose,
                            extendedPrice: s.extendedPrice ?? null,
                            extendedBasePrice: s.extendedBasePrice ?? null,
                            extendedUpdatedAt: s.extendedUpdatedAt ?? null,
                            priceUpdatedAt: s.priceUpdatedAt ?? null
                        });
                    }
                    for (const k of _stockBasePrices.keys()) {
                        if (!keep.has(k)) _stockBasePrices.delete(k);
                    }
                };

                const snapshotFuturesBase = (list) => {
                    const keep = new Set();
                    for (const p of list) {
                        keep.add(p.id);
                        _futuresBasePrices.set(p.id, {
                            currentPrice: p.currentPrice,
                            previousClose: p.previousClose ?? null,
                            priceUpdatedAt: p.priceUpdatedAt ?? null
                        });
                    }
                    for (const k of _futuresBasePrices.keys()) {
                        if (!keep.has(k)) _futuresBasePrices.delete(k);
                    }
                };

                const applyLiveQuotes = ({ flash = true } = {}) => {
                    if (!liveQuotesEnabled.value || !liveQuotesData.value) return;
                    const data = liveQuotesData.value;
                    const session = usMarketSession.value;

                    for (const stock of stocks.value) {
                        const upd = resolveLiveStockUpdate(stock, data, session);
                        if (!upd) continue;
                        if (upd.currentPrice !== undefined && upd.currentPrice !== stock.currentPrice) {
                            const prev = stock.currentPrice;
                            stock.currentPrice = upd.currentPrice;
                            if (flash) triggerQuoteFlash(stock.id, prev, upd.currentPrice);
                        }
                        if (upd.previousClose !== undefined) {
                            stock.previousClose = upd.previousClose;
                        }
                        if (upd.extendedPrice !== undefined) {
                            const prevExt = stock.extendedPrice;
                            if (upd.extendedPrice !== stock.extendedPrice || upd.extendedBasePrice !== stock.extendedBasePrice) {
                                stock.extendedPrice = upd.extendedPrice;
                                stock.extendedBasePrice = upd.extendedBasePrice;
                                stock.extendedUpdatedAt = upd.extendedUpdatedAt;
                                if (flash && prevExt > 0 && prevExt !== upd.extendedPrice) {
                                    triggerQuoteFlash(stock.id, prevExt, upd.extendedPrice);
                                }
                            }
                        }
                    }

                    for (const pos of futuresPositions.value) {
                        const upd = resolveLiveFuturesUpdate(pos, data);
                        if (!upd) continue;
                        if (upd.currentPrice !== pos.currentPrice) {
                            const prev = pos.currentPrice;
                            pos.currentPrice = upd.currentPrice;
                            if (flash) triggerQuoteFlash('fut_' + pos.id, prev, upd.currentPrice);
                        }
                        if (upd.previousClose !== undefined) {
                            pos.previousClose = upd.previousClose;
                        }
                    }
                };

                const restoreBasePrices = () => {
                    for (const stock of stocks.value) {
                        const base = _stockBasePrices.get(stock.id);
                        if (!base) continue;
                        stock.currentPrice = base.currentPrice;
                        stock.previousClose = base.previousClose;
                        stock.extendedPrice = base.extendedPrice;
                        stock.extendedBasePrice = base.extendedBasePrice;
                        stock.extendedUpdatedAt = base.extendedUpdatedAt;
                        stock.priceUpdatedAt = base.priceUpdatedAt;
                    }
                    for (const pos of futuresPositions.value) {
                        const base = _futuresBasePrices.get(pos.id);
                        if (!base) continue;
                        pos.currentPrice = base.currentPrice;
                        pos.previousClose = base.previousClose;
                        pos.priceUpdatedAt = base.priceUpdatedAt;
                    }
                    liveQuoteFlash.value = {};
                };

                const syncLiveSubscriptions = async (uid) => {
                    if (!rtdb || !uid || !liveQuotesEnabled.value) return;
                    const payload = buildSubscriptionPayload(stocks.value, futuresPositions.value);
                    const sig = JSON.stringify(payload);
                    if (sig === _lastSubSignature) return;
                    try {
                        await rtdb.ref(`liveSubscriptions/${uid}`).set({
                            ...payload,
                            updatedAt: Date.now()
                        });
                        _lastSubSignature = sig;
                    } catch (e) {
                        console.warn('[RTDB] 同步訂閱清單失敗', e);
                    }
                };

                const scheduleLiveSubscriptionSync = () => {
                    if (!user.value || !liveQuotesEnabled.value) return;
                    clearTimeout(_liveSubTimer);
                    _liveSubTimer = setTimeout(() => {
                        if (user.value && liveQuotesEnabled.value) {
                            syncLiveSubscriptions(user.value.uid);
                        }
                    }, 1500);
                };

                const stopLiveQuotes = () => {
                    clearTimeout(_liveSubTimer);
                    if (_liveQuotesRef && _liveQuotesHandler) {
                        _liveQuotesRef.off('value', _liveQuotesHandler);
                    }
                    if (_rtdbConnRef && _rtdbConnHandler) {
                        _rtdbConnRef.off('value', _rtdbConnHandler);
                    }
                    _liveQuotesRef = null;
                    _liveQuotesHandler = null;
                    _rtdbConnRef = null;
                    _rtdbConnHandler = null;
                    _lastSubSignature = '';
                    liveQuotesData.value = null;
                    liveQuotesError.value = null;
                    rtdbConnected.value = false;
                    liveEmptySnapshot.value = false;
                    restoreBasePrices();
                };

                const startLiveQuotes = (uid) => {
                    if (!rtdb || !uid) return;
                    stopLiveQuotes();
                    _rtdbConnRef = rtdb.ref('.info/connected');
                    _rtdbConnHandler = (snap) => {
                        rtdbConnected.value = !!snap.val();
                    };
                    _rtdbConnRef.on('value', _rtdbConnHandler);

                    _liveQuotesRef = rtdb.ref(`liveQuotes/${uid}`);
                    let isFirstSnap = true;
                    _liveQuotesHandler = (snap) => {
                        const val = snap.val();
                        liveQuotesError.value = null;
                        liveEmptySnapshot.value = !val;
                        liveQuotesData.value = val;
                        liveNowTick.value = Date.now();
                        applyLiveQuotes({ flash: !isFirstSnap });
                        isFirstSnap = false;
                    };
                    _liveQuotesRef.on('value', _liveQuotesHandler, (err) => {
                        console.warn('[RTDB] 即時報價監聽失敗', err);
                        const code = (err && (err.code || err.message)) || '未知錯誤';
                        liveQuotesError.value = code;
                        toastErr(`即時報價讀取失敗（${code}），請檢查 RTDB Rules`);
                    });
                    syncLiveSubscriptions(uid);
                };

                const toggleLiveQuotes = () => {
                    if (!rtdb) {
                        toastErr('Firebase Realtime Database 未載入，請重新整理頁面');
                        return;
                    }
                    const next = !liveQuotesEnabled.value;
                    liveQuotesEnabled.value = next;
                    try { localStorage.setItem(LIVE_QUOTES_STORAGE_KEY, next ? '1' : '0'); } catch (e) {}
                    if (next) {
                        if (user.value) startLiveQuotes(user.value.uid);
                        showToast('已開啟即時報價串流（僅即時顯示，不自動寫入歷史帳本）', 'info', 2800);
                    } else {
                        stopLiveQuotes();
                        showToast('已關閉即時報價，恢復帳本基底價格', 'info', 2400);
                    }
                };

                const liveBridgeStatus = computed(() => {
                    if (!liveQuotesEnabled.value) return 'off';
                    if (liveQuotesError.value) return 'error';
                    if (!liveQuotesData.value) return 'connecting';
                    return classifyBridgeHealth(liveQuotesData.value, liveNowTick.value);
                });

                const liveStatusTooltip = computed(() => {
                    if (!liveQuotesEnabled.value) return '點擊開啟即時報價串流（永豐 Shioaji 台股／美股複委託／期貨）';
                    if (liveQuotesError.value) return `即時報價讀取錯誤：${liveQuotesError.value}（請檢查 Firebase RTDB Rules 是否已 Publish）｜點擊關閉`;
                    const d = liveQuotesData.value;
                    if (!d) {
                        if (liveEmptySnapshot.value) return '已連上 Firebase RTDB，但 /liveQuotes 尚無資料（請等待 Windows 橋接器推送心跳）｜點擊關閉';
                        if (rtdbConnected.value) return '已連上 Firebase RTDB，等待讀取即時報價資料…｜點擊關閉';
                        return '正在連線 Firebase RTDB…（若持續為藍燈，請開啟 F12 Console 查看錯誤或確認目前網路是否阻擋）｜點擊關閉';
                    }
                    const status = liveBridgeStatus.value;
                    const labelMap = {
                        live: '即時串流中',
                        degraded: '降級備援中（永豐 Shioaji 異常）',
                        error: '即時報價來源異常',
                        idle: '在線待命（目前休市）',
                        offline: '橋接器離線（心跳逾時）'
                    };
                    const sources = d.sources || {};
                    const srcText = `台股:${sources.tw || 'off'} / 美股:${sources.us || 'off'} / 期貨:${sources.futures || 'off'}`;
                    const sj = d.shioaji || {};
                    const sjText = (sj.status && !['ok', 'idle'].includes(sj.status))
                        ? `｜永豐:${sj.status}${sj.error ? `(${sj.error})` : ''}`
                        : '';
                    const hbTime = d.heartbeatAt ? new Date(d.heartbeatAt).toLocaleTimeString('zh-TW', { hour12: false }) : '--';
                    return `${labelMap[status] || status}（${srcText}${sjText}，心跳 ${hbTime}）｜點擊關閉`;
                });
                let _initialChartTimer = null;
                let _initialStocksReady = false, _initialCashReady = false;
                const _scheduleInitialChart = () => {
                    if (!_initialStocksReady || !_initialCashReady) return;
                    clearTimeout(_initialChartTimer);
                    _initialChartTimer = setTimeout(() => {
                        saveDailySnapshot().then(() => {
                            if (activeSection.value === 'overview') {
                                if (overviewTab.value === 'trend') drawChart();
                                else if (overviewTab.value === 'pie') drawPieCharts();
                                else if (overviewTab.value === 'risk') drawExposureTrend();
                            }
                        });
                        _initialStocksReady = false; _initialCashReady = false;
                    }, 600);
                };
                const fileInput = ref(null);
                let chartInstance = null, pieTwInstance = null, pieUsInstance = null, monthlyProfitChartInstance = null;
                let unsubscribe = null, unsubscribeTrans = null, unsubscribeCash = null, unsubscribeNotes = null, unsubscribeLoans = null;
                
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
                
                if (isDarkMode.value) document.documentElement.classList.add('dark');
                window.addEventListener('resize', () => isMobile.value = window.innerWidth < 768);

                                // --- 2. 初始化與監聽 ---
                onMounted(() => {
                    if (stockChangelog[0]?.version) {
                        document.title = `我的投資組合 | Portfolio ${stockChangelog[0].version}`;
                    }
                    const savedPrivacySetting = localStorage.getItem('app_default_privacy_hidden');
                    if (savedPrivacySetting === 'true') { defaultPrivacyHidden.value = true; showPrivacy.value = false; }
                    else { defaultPrivacyHidden.value = false; showPrivacy.value = true; }

                    const currentY = new Date().getFullYear();
                    const years = [];
                    for (let y = 2024; y <= currentY + 1; y++) {
                        years.push(y);
                    }
                    availableYears.value = years.sort((a, b) => b - a);
                    historyFilterYear.value = currentY;

                    const today = getLocalDate();
                    const d = new Date(); d.setDate(d.getDate() - 30);
                    const past = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().split('T')[0];
                    const d90 = new Date(); d90.setDate(d90.getDate() - 90);
                    const past90 = new Date(d90.getTime() - d90.getTimezoneOffset() * 60000).toISOString().split('T')[0];
                    const yearStart = new Date(new Date().getFullYear(), 0, 1);
                    const localYearStart = new Date(yearStart.getTime() - yearStart.getTimezoneOffset() * 60000).toISOString().split('T')[0];

                    chartEndDate.value = today; chartStartDate.value = past;
                    divEndDate.value = today; divStartDate.value = localYearStart;
                    realizedEndDate.value = today; realizedStartDate.value = localYearStart;
                    transEndDate.value = today; transStartDate.value = past90;

                    auth.onAuthStateChanged((u) => {
                        user.value = u;
                        if (u) {
                            _initialStocksReady = false; _initialCashReady = false;
                            loadSavedExchangeRate(u.uid);
                            loadBackupState(u.uid);
                            loadUserData(u.uid);
                            fetchPreviousDayData(u.uid); 
                            fetchCash(u.uid); 
                            fetchNotes(u.uid); 
                            fetchLoans(u.uid); 
                            fetchRealEstate(u.uid); 
                            fetchFuturesData(u.uid);
                            fetchMutualFunds(u.uid); 
                            if (liveQuotesEnabled.value) startLiveQuotes(u.uid);
                        } else { 
                            stopLiveQuotes();
                            stocks.value = []; 
                            realizedGains.value = []; 
                            dividendRecords.value = []; 
                            transactionHistory.value = []; 
                            cashData.value = { twd: 0, usd: 0, loan: 0 }; 
                            notes.value = []; 
                            loanList.value = []; 
                            realEstateList.value = []; 
                            futuresMargin.value = { twd: 0, usd: 0 }; 
                            futuresPositions.value = []; 
                            futuresTransactions.value = [];
                            futuresFeeRates.value = {};
                            if (unsubscribeFuturesPositions) unsubscribeFuturesPositions(); 
                            if (unsubscribeFuturesMargin) unsubscribeFuturesMargin(); 
                            if (unsubscribeFuturesTransactions) unsubscribeFuturesTransactions();
                            if (unsubscribeFuturesFees) unsubscribeFuturesFees();
                        }
                    });
                    fetchExchangeRate();
                    setInterval(() => {
                        usMarketSession.value = getUsMarketSession();
                        if (liveQuotesEnabled.value) applyLiveQuotes({ flash: false });
                    }, 60000);
                    setInterval(() => {
                        if (liveQuotesEnabled.value) liveNowTick.value = Date.now();
                    }, 15000);

                });

                // --- 3. 計算屬性 ---
                // v5.22.0: 歷史紀錄的顯示用清單。一年約 250 筆，全部攤開很難找到要修的那天。
                // 「手動校正過」的判定：排程與前端寫入時都會帶 source 或 savedHour，
                // 手動編輯則只更新欄位、不會補這兩個，因此缺少 savedHour 者視為人工改過。
                const visibleHistoryRecords = computed(() => {
                    let list = historyRecords.value;
                    if (historyFilterMonth.value > 0) {
                        const mm = String(historyFilterMonth.value).padStart(2, '0');
                        list = list.filter(r => (r.date || '').slice(5, 7) === mm);
                    }
                    if (historyOnlyEdited.value) {
                        list = list.filter(r => r.savedHour === undefined && r.source === undefined);
                    }
                    return list;
                });

                const sortedRealizedGains = computed(() => {
                    let data = realizedGains.value.slice();
                    if (realizedSearchQuery.value) {
                        const q = realizedSearchQuery.value.toUpperCase();
                        data = data.filter(r => (r.symbol && r.symbol.toUpperCase().includes(q)) || (r.name && r.name.toUpperCase().includes(q)));
                    }
                    data.sort((a, b) => {
                        let modifier = sortOrderRealized.value === 'desc' ? -1 : 1;
                        if (sortKeyRealized.value === 'date') return (new Date(a.date) - new Date(b.date)) * modifier;
                        if (sortKeyRealized.value === 'symbol') return (a.name || a.symbol).localeCompare(b.name || b.symbol) * modifier;
                        if (sortKeyRealized.value === 'pnl') return (a.pnl - b.pnl) * modifier;
                        return 0;
                    });
                    return data;
                });

                const sortedStocks = computed(() => {
                    let list = stocks.value.filter(s => !s.hiddenFromList);
                    if (hideZeroShares.value) {
                        list = list.filter(s => s.shares > 0);
                    }
                    return list.sort((a, b) => (b.currentPrice * b.shares * (b.currency === 'USD' ? exchangeRate.value : 1)) - (a.currentPrice * a.shares * (a.currency === 'USD' ? exchangeRate.value : 1)));
                });
                const twStockList = computed(() => sortedStocks.value.filter(s => s.currency === 'TWD'));
                const usStockList = computed(() => sortedStocks.value.filter(s => s.currency === 'USD'));
                // v5.36.0: 台股與美股單日漲跌皆改依各檔自己的 previousClose（前收）計算，
                // 不再拿台北日期的 history 快照相減，避免時差、週末排程或前日賣股造成失真。
                const twDailyChange = computed(() => calcDailyChange(twStockList.value));
                const usDailyChange = computed(() => calcDailyChange(usStockList.value));
                // v6.1.0: 美股 23/5 交易盤外（夜盤／盤前／盤後）浮動參考，不影響正規收盤計價與快照
                const usExtendedChange = computed(() => calcExtendedChange(usStockList.value));
                const showUsExtended = (stock) => usMarketSession.value.isExtended && hasValidExtendedPrice(stock);
                const usSessionBadgeClass = computed(() => {
                    const code = usMarketSession.value.code;
                    if (code === 'regular') return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300';
                    if (code === 'overnight') return 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300';
                    if (code === 'pre' || code === 'post') return 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300';
                    return 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-300';
                });
                // v5.35.0: 台股與美股共用同一份清單與卡片模板（見 mystock.html），避免改一處漏一處。
                const stockMarkets = computed(() => [
                    { key: 'TW', title: '台股庫存', flag: 'https://flagcdn.com/w40/tw.png', currency: 'TWD', list: twStockList.value, totalValue: twStats.value.value },
                    { key: 'US', title: '美股庫存', flag: 'https://flagcdn.com/w40/us.png', currency: 'USD', list: usStockList.value, totalValue: usStats.value.value },
                ].filter(m => m.list.length > 0));
                // v5.14.0: 估值邏輯集中在 js/utils/valuation.js，前端與排程快照共用同一份，
                // 避免只改一邊導致排程寫入用舊公式算出的歷史紀錄。
                const portfolio = computed(() => computePortfolio({
                    twStocks: twStockList.value,
                    usStocks: usStockList.value,
                    cash: cashData.value,
                    loans: loanList.value,
                    realEstate: realEstateList.value,
                    funds: mutualFundList.value,
                    futuresPositions: futuresPositions.value,
                    futuresMargin: futuresMargin.value,
                    rate: exchangeRate.value
                }));
                const twStats = computed(() => portfolio.value.twStats);
                const usStats = computed(() => portfolio.value.usStats);
                const totalLoanBalance = computed(() => portfolio.value.totalLoan);
                const totalMonthlyPayment = computed(() => loanList.value.filter(l => l.status !== 'archived').reduce((acc, cur) => acc + (cur.monthlyPayment || 0), 0));
                // v4.0.0: 房地產 computed
                const realEstateTotalMarket = computed(() => portfolio.value.realEstateValue);
                const realEstateTotalMortgage = computed(() => {
                    const loanMap = {};
                    loanList.value.forEach(l => { loanMap[l.id] = l.balance || 0; });
                    return realEstateList.value.reduce((acc, re) => {
                        const ids = re.mortgageLoanIds || (re.mortgageLoanId ? [re.mortgageLoanId] : []);
                        const sum = ids.reduce((s, id) => s + (loanMap[id] || 0), 0);
                        return acc + sum;
                    }, 0);
                });
                const realEstateNetValue = computed(() => realEstateTotalMarket.value - realEstateTotalMortgage.value);
                const realEstateBookPnL = computed(() => realEstateList.value.reduce((acc, re) => acc + ((re.marketValue || 0) - (re.purchaseCost || 0)), 0));
                // --- 基金計算屬性 ---
                const mutualFundTotalCost = computed(() => calcFundsCostTwd(mutualFundList.value, exchangeRate.value));
                const mutualFundTotalValue = computed(() => portfolio.value.fundsValue);
                const mutualFundTotalPnL = computed(() => mutualFundTotalValue.value - mutualFundTotalCost.value);
                // --- 期貨相關計算屬性 ---
                const futuresTotalUnrealizedPnL = computed(() => portfolio.value.futuresUnrealizedPnl);
                const futuresDailyChange = computed(() => {
                    let diff = 0;
                    let hasData = false;
                    for (const pos of futuresPositions.value) {
                        const cur = Number(pos.currentPrice);
                        const prev = Number(pos.previousClose);
                        const lots = Number(pos.contracts);
                        const mult = Number(pos.multiplier);
                        if (!(cur > 0) || !(prev > 0) || !(lots > 0) || !(mult > 0)) continue;
                        const sign = pos.direction === 'short' ? -1 : 1;
                        const rate = pos.currency === 'USD' ? exchangeRate.value : 1;
                        diff += (cur - prev) * sign * lots * mult * rate;
                        hasData = true;
                    }
                    return { diff, hasData };
                });
                const futuresTotalMarginCashTwd = computed(() => calcFuturesMarginCash(futuresMargin.value, exchangeRate.value));
                const futuresEquity = computed(() => portfolio.value.futuresEquity);
                const futuresTotalMarginUsed = computed(() => calcFuturesMarginUsed(futuresPositions.value, exchangeRate.value));
                const futuresTotalExposure = computed(() => calcFuturesExposure(futuresPositions.value, exchangeRate.value));

                // v5.37.0: 統一期貨頁與資金管理頁共用的風控指標、可動用保證金、追繳緩衝與台指每點價值
                const futuresRiskMetrics = computed(() =>
                    calcFuturesRiskMetrics(futuresMargin.value, futuresPositions.value, exchangeRate.value)
                );

                const futuresRiskRatio = computed(() => futuresRiskMetrics.value.riskRatio);

                const futuresLeverageRatio = computed(() => {
                    const eq = futuresEquity.value;
                    if (eq <= 0) return 0;
                    return futuresTotalExposure.value / eq;
                });

                // --- v5.23.0: 期貨歷史明細的時間篩選與期間統計 ---
                // 紀錄累積一兩年後一次列出全部會有上百筆，實務上大多只在意最近的幾筆，
                // 所以預設近一個月；另外提供「今年」讓年度已實現一眼看得到。
                const futuresHistoryBounds = computed(() => {
                    const today = getLocalDate();
                    // 用本地時間欄位組回字串，不能走 toISOString() —— 那會先轉成 UTC，
                    // 台北 +8 會讓日期整個退一天（實測 8/6 往前一個月得到 7/5 而不是 7/6）。
                    const shift = (months) => {
                        const d = new Date(today + 'T00:00:00');
                        d.setMonth(d.getMonth() - months);
                        const p = n => String(n).padStart(2, '0');
                        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
                    };
                    switch (futuresHistoryRange.value) {
                        case '1M': return { start: shift(1), end: today };
                        case '3M': return { start: shift(3), end: today };
                        case 'YTD': return { start: today.slice(0, 4) + '-01-01', end: today };
                        case 'ALL': return { start: '', end: '' };
                        default: return { start: futuresHistoryStart.value, end: futuresHistoryEnd.value };
                    }
                });

                const inFuturesHistoryRange = (tx) => {
                    const { start, end } = futuresHistoryBounds.value;
                    const d = tx.date || '';
                    if (start && d < start) return false;
                    if (end && d > end) return false;
                    return true;
                };

                const futuresHistoryFiltered = computed(() => futuresTransactions.value.filter(inFuturesHistoryRange));
                const futuresCloseRecords = computed(() => futuresHistoryFiltered.value.filter(t => t.type === 'close'));
                const futuresRolloverRecords = computed(() => futuresHistoryFiltered.value.filter(t => t.type === 'rollover'));

                /**
                 * 期間已實現彙總。平倉與展期都會結算近月損益，兩者都要算進來。
                 * 美元部位以目前匯率換算成台幣後合計 —— 這是「大概多少」的參考值，
                 * 不是當時成交匯率，所以介面上要標示清楚。
                 */
                const futuresRealizedSummary = computed(() => {
                    let gross = 0, fee = 0, count = 0, hasUsd = false;
                    for (const tx of futuresHistoryFiltered.value) {
                        if (tx.type === 'open') {
                            const openFee = Number(tx.fee) || 0;
                            if (openFee > 0) {
                                const rate = tx.currency === 'USD' ? exchangeRate.value : 1;
                                if (tx.currency === 'USD') hasUsd = true;
                                fee += openFee * rate;
                            }
                            continue;
                        }
                        if (tx.type !== 'close' && tx.type !== 'rollover') continue;
                        const rate = tx.currency === 'USD' ? exchangeRate.value : 1;
                        if (tx.currency === 'USD') hasUsd = true;
                        // 平倉的毛損益存在 pnl；展期存在 nearMonthPnL
                        gross += (tx.type === 'close' ? (tx.pnl || 0) : (tx.nearMonthPnL || 0)) * rate;
                        fee += (tx.fee || 0) * rate;
                        count++;
                    }
                    return { gross, fee, net: gross - fee, count, hasUsd };
                });

                // v6.4.0: 獨立的期間轉倉成本統計（摩擦費用 + 價差成本／紅利 + 等效年化轉倉率），不與已實現損益重複計算
                const futuresRolloverSummary = computed(() => summarizeRolloverCosts(futuresRolloverRecords.value, exchangeRate.value));
                const rolloverInfoOf = (tx) => rolloverCostOf(tx);

                const grandTotalAssets = computed(() => portfolio.value.grandTotalAssets);
                // 曝險總額：正2 等槓桿 ETF 以 multiplier 放大
                const grandTotalExposure = computed(() => portfolio.value.grandTotalExposure);
                // 淨資產 = 總資產 - 所有負債(貸款)
                const grandTotalValue = computed(() => portfolio.value.grandTotalValue);
                const grandTotalPnL = computed(() => portfolio.value.grandTotalPnL);
                // 金融資產（不含房地產）
                const financialAssets = computed(() => portfolio.value.financialAssets);
                // 金融負債（排除非投資用途的房貸與已封存帳戶）
                const financialLoans = computed(() => portfolio.value.financialLoans);
                // 金融淨資產
                const financialNetWorth = computed(() => portfolio.value.financialNetWorth);

                // --- v5.18.0: 資金管理區用的衍生數值 ---

                // 期貨風險指標 = 權益數 / 原始保證金。v5.37.0 起與期貨頁統一使用 futuresRiskMetrics.riskLevel。
                const futuresRiskLabel = computed(() => futuresRiskMetrics.value.riskLevel.label);
                const futuresRiskClass = computed(() => futuresRiskMetrics.value.riskLevel.textClass);

                // 借款年化利息成本（利率為選填，沒填就不計入）
                const totalAnnualInterest = computed(() => loanList.value.filter(l => l.status !== 'archived').reduce(
                    (acc, l) => acc + (l.balance || 0) * ((l.interestRate || 0) / 100), 0));
                const weightedInterestRate = computed(() => {
                    const withRate = loanList.value.filter(l => l.status !== 'archived' && l.interestRate > 0);
                    const base = withRate.reduce((a, l) => a + (l.balance || 0), 0);
                    if (base <= 0) return null;
                    return withRate.reduce((a, l) => a + (l.balance || 0) * l.interestRate, 0) / base;
                });

                const activeLoans = computed(() => loanList.value.filter(l => l.status !== 'archived'));
                const archivedLoans = computed(() => loanList.value.filter(l => l.status === 'archived'));
                const showArchivedLoansList = ref(false);
                const toggleArchiveLoan = async (l) => {
                    const isArchiving = l.status !== 'archived';
                    if (isArchiving) {
                        if (l.balance > 0 && !confirm(`此帳戶尚有餘額 ${formatNumber(l.balance)}，結清會將餘額設為 0，確定結清並封存嗎？`)) {
                            return;
                        }
                        await db.collection('users').doc(user.value.uid).collection('loans').doc(l.id).update({ 
                            status: 'archived',
                            balance: 0
                        });
                    } else {
                        await db.collection('users').doc(user.value.uid).collection('loans').doc(l.id).update({ 
                            status: 'active'
                        });
                    }
                };

                // 帳戶槓桿 = 金融資產 / 金融淨資產
                const leverageRatio = computed(() => portfolio.value.leverageRatio);
                // 金融總曝險
                const financialExposure = computed(() => portfolio.value.financialExposure);
                // 持倉曝險倍率 = 金融總曝險 / 金融資產
                const positionExposureMultiplier = computed(() => portfolio.value.positionExposureMultiplier);

                const twPositionExposureMultiplier = computed(() => {
                    const val = twStats.value.value;
                    if (val <= 0) return 1;
                    return calcStockExposure(twStockList.value) / val;
                });

                const usPositionExposureMultiplier = computed(() => {
                    const val = usStats.value.value;
                    if (val <= 0) return 1;
                    return calcStockExposure(usStockList.value) / val;
                });

                // 曝險比例 = 金融總曝險 / 金融淨資產
                const exposureRatio = computed(() => portfolio.value.exposureRatio);

                // --- v5.26.0: 把「配置」與「風險」拆成兩件事 ---
                //
                // 這三個數字原本擠在同一個儀表板裡，看起來像三個並列的指標，其實是乘法關係：
                //
                //     持倉曝險倍率 (E/A) × 槓桿比 (A/N) = 曝險比 (E/N)
                //
                //   E = 金融總曝險  A = 金融資產  N = 金融淨資產
                //
                // 前者是「我把手上的錢配置成多少市場部位」（槓桿 ETF、期貨造成的放大）——
                // 那是主動選擇的配置目標，跟有沒有借錢無關。
                // 後者是「我借了多少錢來撐這些資產」—— 那是風險承受度的問題。
                // 兩件事的決策邏輯完全不同，混在一起看只會互相干擾。
                const exposureBreakdown = computed(() => {
                    const rate = exchangeRate.value;
                    const tw = calcStockExposure(twStockList.value);
                    const us = calcStockExposure(usStockList.value) * rate;
                    const fut = calcFuturesExposure(futuresPositions.value, rate)
                        + Math.max(0, futuresEquity.value - futuresTotalMarginUsed.value);
                    const cash = (cashData.value.twd || 0) + (cashData.value.usd || 0) * rate;
                    const funds = portfolio.value.fundsValue;
                    const total = financialExposure.value;
                    const pct = v => (total > 0 ? (v / total * 100) : 0);
                    return {
                        total,
                        items: [
                            { key: 'tw',    label: '台股',   value: tw,    pct: pct(tw),    color: 'bg-blue-500' },
                            { key: 'us',    label: '美股',   value: us,    pct: pct(us),    color: 'bg-emerald-500' },
                            { key: 'fut',   label: '期貨',   value: fut,   pct: pct(fut),   color: 'bg-orange-500' },
                            { key: 'funds', label: '基金',   value: funds, pct: pct(funds), color: 'bg-indigo-400' },
                            { key: 'cash',  label: '現金',   value: cash,  pct: pct(cash),  color: 'bg-gray-300 dark:bg-gray-500' }
                        ].filter(i => i.value > 0)
                    };
                });

                /** 配置面的分級：純現貨 = 1x，超過 1.5x 代表持倉本身已有明顯放大 */
                const positionExposureLevel = computed(() => {
                    const m = positionExposureMultiplier.value;
                    if (m >= 2) return { text: '高度放大', cls: 'text-red-500 dark:text-red-400', bar: 'bg-red-500' };
                    if (m >= 1.5) return { text: '中度放大', cls: 'text-orange-500 dark:text-orange-400', bar: 'bg-orange-400' };
                    if (m > 1.01) return { text: '輕度放大', cls: 'text-amber-600 dark:text-amber-400', bar: 'bg-amber-400' };
                    return { text: '純現貨', cls: 'text-emerald-600 dark:text-emerald-400', bar: 'bg-emerald-500' };
                });

                /** 風險面的分級：只看借款造成的財務槓桿 */
                /**
                 * 金融淨資產 <= 0（資不抵債）。
                 *
                 * 這種狀態下「資產 ÷ 淨資產」沒有意義，computePortfolio 會回傳中性值 1 當保護。
                 * 問題是介面會把那個佔位值當成真實讀數畫出來 —— 實測負債 500 萬、資產 10 萬時
                 * 顯示「1.00x 無借款槓桿」而且是綠色，等於在資不抵債時告訴使用者一切安全。
                 * 所以要能分辨「真的沒有槓桿」與「算不出來」。
                 */
                const financialInsolvent = computed(() => financialNetWorth.value <= 0);

                const leverageLevel = computed(() => {
                    if (financialInsolvent.value) {
                        return { text: '資不抵債', cls: 'text-red-600 dark:text-red-400', bar: 'bg-red-600' };
                    }
                    const m = leverageRatio.value;
                    if (m >= 2.5) return { text: '偏高', cls: 'text-red-500 dark:text-red-400', bar: 'bg-red-500' };
                    if (m >= 1.5) return { text: '中等', cls: 'text-orange-500 dark:text-orange-400', bar: 'bg-orange-400' };
                    if (m > 1.01) return { text: '輕度', cls: 'text-amber-600 dark:text-amber-400', bar: 'bg-amber-400' };
                    return { text: '無借款槓桿', cls: 'text-emerald-600 dark:text-emerald-400', bar: 'bg-emerald-500' };
                });
                const realizedTotalTw = computed(() => sortedRealizedGains.value.filter(r => r.currency === 'TWD').reduce((acc, cur) => acc + cur.pnl, 0));
                const realizedTotalUs = computed(() => sortedRealizedGains.value.filter(r => r.currency === 'USD').reduce((acc, cur) => acc + cur.pnl, 0));

                // v4.9.0: 計算台股與美股各自的 ETF、個股和現金的比例 (用於圖例百分比顯示)
                const twPieRatios = computed(() => {
                    const etf = twStockList.value.filter(s => s.isETF).reduce((a, s) => a + s.currentPrice * s.shares, 0);
                    const ind = twStockList.value.filter(s => !s.isETF).reduce((a, s) => a + s.currentPrice * s.shares, 0);
                    const cash = cashData.value.twd || 0;
                    const total = etf + ind + cash;
                    if (total === 0) return { etf: 0, ind: 0, cash: 0 };
                    return {
                        etf: ((etf / total) * 100).toFixed(1),
                        ind: ((ind / total) * 100).toFixed(1),
                        cash: ((cash / total) * 100).toFixed(1)
                    };
                });

                const usPieRatios = computed(() => {
                    const etf = usStockList.value.filter(s => s.isETF).reduce((a, s) => a + s.currentPrice * s.shares, 0);
                    const ind = usStockList.value.filter(s => !s.isETF).reduce((a, s) => a + s.currentPrice * s.shares, 0);
                    const cash = cashData.value.usd || 0;
                    const total = etf + ind + cash;
                    if (total === 0) return { etf: 0, ind: 0, cash: 0 };
                    return {
                        etf: ((etf / total) * 100).toFixed(1),
                        ind: ((ind / total) * 100).toFixed(1),
                        cash: ((cash / total) * 100).toFixed(1)
                    };
                });

                // Bug fix: 套用日期篩選，讓加總與下方列表一致
                const dividendRangeTw = computed(() => dividendRecords.value.filter(r => r.currency === 'TWD' && (!divStartDate.value || r.date >= divStartDate.value) && (!divEndDate.value || r.date <= divEndDate.value)).reduce((acc, cur) => acc + cur.amount, 0));
                const dividendRangeUs = computed(() => dividendRecords.value.filter(r => r.currency === 'USD' && (!divStartDate.value || r.date >= divStartDate.value) && (!divEndDate.value || r.date <= divEndDate.value)).reduce((acc, cur) => acc + cur.amount, 0));

                const sortedTransactions = computed(() => {
                    let data = transactionHistory.value;
                    if (transFilterType.value !== 'all') {
                        data = data.filter(tx => {
                            if (transFilterType.value === 'trade') return tx.type === 'buy' || tx.type === 'sell' || tx.type === 'fund_buy';
                            if (transFilterType.value === 'dividend') return tx.type === 'dividend';
                            if (transFilterType.value === 'fund') return tx.type === 'deposit' || tx.type === 'withdraw';
                            if (transFilterType.value === 'loan') return tx.type === 'borrow' || tx.type === 'repay';
                            return true;
                        });
                    }
                    if (transSearchQuery.value) {
                        const q = transSearchQuery.value.toUpperCase();
                        data = data.filter(tx => (tx.symbol && tx.symbol.toUpperCase().includes(q)) || (tx.name && tx.name.toUpperCase().includes(q)));
                    }
                    if (transStartDate.value) data = data.filter(tx => tx.date >= transStartDate.value);
                    if (transEndDate.value) data = data.filter(tx => tx.date <= transEndDate.value);
                    return data.slice().sort((a, b) => { let modifier = sortOrderTrans.value === 'desc' ? -1 : 1; if (sortKeyTrans.value === 'date') return (new Date(a.date) - new Date(b.date)) * modifier; if (sortKeyTrans.value === 'type') return a.type.localeCompare(b.type) * modifier; if (sortKeyTrans.value === 'symbol') return (a.name || a.symbol).localeCompare(b.name || b.symbol) * modifier; return 0; });
                });

                const sortedDividends = computed(() => {
                    let data = dividendRecords.value.slice();
                    if (divSearchQuery.value) {
                        const q = divSearchQuery.value.toUpperCase();
                        data = data.filter(d => (d.symbol && d.symbol.toUpperCase().includes(q)) || (d.name && d.name.toUpperCase().includes(q)));
                    }
                    return data.sort((a, b) => {
                        let modifier = sortOrderDiv.value === 'desc' ? -1 : 1;
                        if (sortKeyDiv.value === 'date') return (new Date(a.date) - new Date(b.date)) * modifier;
                        if (sortKeyDiv.value === 'symbol') return (a.name || a.symbol).localeCompare(b.name || b.symbol) * modifier;
                        if (sortKeyDiv.value === 'amount') return (a.amount - b.amount) * modifier;
                        return 0;
                    });
                });



                // --- 4. 輔助函數 ---
                const sortRealized = (key) => { if (sortKeyRealized.value === key) sortOrderRealized.value = sortOrderRealized.value === 'asc' ? 'desc' : 'asc'; else { sortKeyRealized.value = key; sortOrderRealized.value = 'desc'; } };
                const setDivRange = (range) => {
                    divRange.value = range;
                    const today = getLocalDate();
                    const y = new Date().getFullYear();
                    if (range === 'YTD') { divStartDate.value = `${y}-01-01`; divEndDate.value = today; }
                    else if (range === 'LAST_YEAR') { divStartDate.value = `${y - 1}-01-01`; divEndDate.value = `${y - 1}-12-31`; }
                    else if (range === '3M') { const d = new Date(); d.setMonth(d.getMonth() - 3); divStartDate.value = getLocalDate(d); divEndDate.value = today; }
                    else if (range === 'ALL') { divStartDate.value = '2020-01-01'; divEndDate.value = today; }
                    fetchDividends();
                };
                const setRealizedRange = (range) => {
                    realizedRange.value = range;
                    const today = getLocalDate();
                    const d = new Date();
                    const y = d.getFullYear();
                    const m = (d.getMonth() + 1).toString().padStart(2, '0');
                    if (range === 'TODAY') { realizedStartDate.value = today; realizedEndDate.value = today; }
                    else if (range === 'THIS_MONTH') { realizedStartDate.value = `${y}-${m}-01`; realizedEndDate.value = today; }
                    else if (range === 'YTD') { realizedStartDate.value = `${y}-01-01`; realizedEndDate.value = today; }
                    else if (range === 'LAST_YEAR') { realizedStartDate.value = `${y - 1}-01-01`; realizedEndDate.value = `${y - 1}-12-31`; }
                    else if (range === '3M') { const d2 = new Date(); d2.setMonth(d2.getMonth() - 3); realizedStartDate.value = getLocalDate(d2); realizedEndDate.value = today; }
                    else if (range === 'ALL') { realizedStartDate.value = '2020-01-01'; realizedEndDate.value = today; }
                    fetchRealizedGains();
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

                const toggleDarkMode = () => { isDarkMode.value = !isDarkMode.value; localStorage.setItem('darkMode', isDarkMode.value); document.documentElement.classList.toggle('dark'); };
                const saveSettings = () => {
                    localStorage.setItem('app_default_privacy_hidden', defaultPrivacyHidden.value);
                    localStorage.setItem('hideZeroShares', hideZeroShares.value);
                    localStorage.setItem('autoBackupEnabled', autoBackupEnabled.value);
                    localStorage.setItem('autoBackupIntervalDays', autoBackupIntervalDays.value);
                    checkBackupReminder();
                };

                // --- v5.10.0: 自動備份提醒 ---
                // 註：Google Drive 備份要走 OAuth 彈窗，瀏覽器規定必須由使用者手勢觸發，
                // 靜態網頁沒辦法在背景靜默備份，所以這裡做的是「到期跳提醒、一鍵完成」。
                const daysSinceBackup = computed(() => {
                    if (!lastBackupAt.value) return null;
                    const diff = Date.now() - new Date(lastBackupAt.value).getTime();
                    return Math.floor(diff / 86400000);
                });

                const checkBackupReminder = () => {
                    if (!autoBackupEnabled.value || !user.value) { showBackupReminder.value = false; return; }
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
                            .catch(e => console.warn('[備份] 寫入備份時間失敗', e));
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

                watch(isDarkMode, () => {
                    if (activeSection.value === 'overview') {
                        setTimeout(() => {
                            if (overviewTab.value === 'trend') drawChart();
                            else if (overviewTab.value === 'pie') drawPieCharts();
                            else if (overviewTab.value === 'risk') drawExposureTrend();
                        }, 100);
                    }
                    if (activeSection.value === 'performance' && performanceTab.value === 'monthly') {
                        setTimeout(drawMonthlyChart, 100);
                    }
                });

                watch(showPrivacy, (visible) => {
                    if (visible && activeSection.value === 'overview' && overviewTab.value === 'risk') {
                        setTimeout(drawExposureTrend, 100);
                    }
                });

                watch(performanceTab, (newTab) => {
                    if (newTab === 'monthly') {
                        setTimeout(drawMonthlyChart, 100);
                    } else if (newTab === 'transactions') {
                        fetchTransactions();
                    }
                });

                watch(overviewTab, (newTab) => {
                    if (activeSection.value === 'overview') {
                        setTimeout(() => {
                            if (newTab === 'trend') drawChart();
                            else if (newTab === 'pie') drawPieCharts();
                            else if (newTab === 'risk') drawExposureTrend();
                        }, 100);
                    }
                });

                watch(activeSection, (newSection) => {
                    if (newSection === 'overview') {
                        setTimeout(() => {
                            if (overviewTab.value === 'trend') drawChart();
                            else if (overviewTab.value === 'pie') drawPieCharts();
                            else if (overviewTab.value === 'risk') drawExposureTrend();
                        }, 100);
                    }
                    if (newSection === 'performance') {
                        fetchRealizedGains();
                        fetchDividends();
                        if (performanceTab.value === 'monthly') {
                            setTimeout(drawMonthlyChart, 100);
                        } else if (performanceTab.value === 'transactions') {
                            fetchTransactions();
                        }
                    }
                });

                const closeToolbarMenus = () => {
                    showRefreshMenu.value = false;
                    showQuickAddMenu.value = false;
                };

                const toggleSection = (s) => {
                    activeSection.value = s;
                };

                // v5.28.0: 三顆更新按鈕互斥。台股／美股本來就用 loadingTarget 互鎖，
                // 但期貨走的是另一個 futuresLoading 旗標，兩邊互不知道 —— 期貨移到頂端
                // 與它們並排後，看起來是同一組按鈕卻只有兩顆會一起變灰，而且可以同時觸發。
                // v5.38.0: 加上 allPricesUpdating 供「全部更新」鎖定。
                const allPricesUpdating = ref(false);
                const anyPriceUpdating = computed(() => loadingTarget.value !== null || futuresLoading.value || fundsLoading.value || allPricesUpdating.value);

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
                const jumpToFundHistory = () => { setTimeout(() => { const el = document.querySelector('[data-section="fund-history"]'); if (el) el.scrollIntoView({ behavior: 'smooth' }); }, 100); };
                // --- 各區塊資料載入（現金、貸款、備註、房地產、基金）---
                const loadUserData = (uid) => {
                    if (unsubscribe) unsubscribe(); unsubscribe = db.collection('users').doc(uid).collection('stocks').onSnapshot(snap => {
                        stocks.value = snap.docs.map(d => ({ id: d.id, ...d.data() }));
                        snapshotStockBase(stocks.value);
                        if (liveQuotesEnabled.value) {
                            applyLiveQuotes({ flash: false });
                            scheduleLiveSubscriptionSync();
                        }
                        // 只有在現金已載入後才儲存快照，避免寫入現金=0的錯誤數字
                        if (stocks.value.length > 0 && _initialCashReady) saveDailySnapshot();
                        if (!_initialStocksReady) { _initialStocksReady = true; _scheduleInitialChart(); }
                        // v3.6.0: 自動偵測未分類股票的市場類型（背景執行，不阻塞 UI）
                        const unclassified = stocks.value.filter(s => !s.marketType && s.currency !== 'USD');
                        // v4.8.0: 同時偵測已分類但市場可能有變動的股票（如興櫃轉上市）
                        const misclassified = stocks.value.filter(s => (s.marketType === 'tse' || s.marketType === 'otc' || s.marketType === 'esb') && s.currency !== 'USD');
                        if (unclassified.length > 0) setTimeout(() => autoDetectMarketTypes(unclassified), 5000);
                        if (misclassified.length > 0) setTimeout(() => autoCorrectMarketTypes(misclassified), 12000);
                    });
                };
                const fetchCash = (uid) => { if (unsubscribeCash) unsubscribeCash(); unsubscribeCash = db.collection('users').doc(uid).collection('portfolio').doc('cash').onSnapshot(doc => { if (doc.exists) cashData.value = doc.data(); else cashData.value = { twd: 0, usd: 0, loan: 0 }; if (cashData.value.loan > 0 && loanList.value.length === 0) { setTimeout(() => migrateLegacyLoan(uid, cashData.value.loan), 1000); } if (!_initialCashReady) { _initialCashReady = true; _scheduleInitialChart(); } else { setTimeout(saveDailySnapshot, 500); } }); };
                const fetchLoans = (uid) => { if (unsubscribeLoans) unsubscribeLoans(); unsubscribeLoans = db.collection('users').doc(uid).collection('loans').onSnapshot(snap => { loanList.value = snap.docs.map(d => ({ id: d.id, ...d.data() })); }); };
                const migrateLegacyLoan = async (uid, amount) => { if (loanList.value.length > 0) return; await db.collection('users').doc(uid).collection('loans').add({ name: '原有借款', balance: amount, currency: 'TWD' }); await db.collection('users').doc(uid).collection('portfolio').doc('cash').update({ loan: 0 }); };
                const fetchNotes = (uid) => { if (unsubscribeNotes) unsubscribeNotes(); unsubscribeNotes = db.collection('users').doc(uid).collection('notes').orderBy('date', 'desc').onSnapshot(snap => { notes.value = snap.docs.map(d => ({ id: d.id, ...d.data() })); }); };
                // v4.0.0: 房地產 CRUD
                const fetchRealEstate = (uid) => { if (unsubscribeRealEstate) unsubscribeRealEstate(); unsubscribeRealEstate = db.collection('users').doc(uid).collection('real_estate').onSnapshot(snap => { realEstateList.value = snap.docs.map(d => ({ id: d.id, ...d.data() })); }); };
                let unsubscribeMutualFunds = null;
                const fetchMutualFunds = (uid) => { if (unsubscribeMutualFunds) unsubscribeMutualFunds(); unsubscribeMutualFunds = db.collection('users').doc(uid).collection('funds').onSnapshot(snap => { mutualFundList.value = snap.docs.map(d => ({ id: d.id, ...d.data() })); }); };
                // --- 共同基金 CRUD（v6.6.0 支援鉅亨網搜尋綁定、自動抓淨值與定期定額加碼）---
                const openMutualFundModal = (fund) => {
                    fundSearchQuery.value = '';
                    fundSearchResults.value = [];
                    fundSearchError.value = '';
                    if (fund) {
                        mutualFundForm.value = {
                            cnyesId: '', units: '', nav: '', prevNav: '', navDate: '',
                            ...fund
                        };
                    } else {
                        mutualFundForm.value = {
                            id: null, name: '', currency: 'TWD', costBasis: '', currentValue: '',
                            purchaseDate: '', note: '', cnyesId: '', units: '', nav: '', prevNav: '', navDate: ''
                        };
                    }
                    clearFormErrors(); showMutualFundModal.value = true;
                };

                const searchCnyesFunds = async () => {
                    const kw = (fundSearchQuery.value || '').trim();
                    if (!kw) { fundSearchError.value = '請輸入基金關鍵字'; return; }
                    const target = cnyesFundSearchUrl(kw);
                    if (!target) return;
                    fundSearching.value = true;
                    fundSearchError.value = '';
                    fundSearchResults.value = [];
                    try {
                        const res = await fetch(CF_PROXY + encodeURIComponent(target));
                        if (res.status === 403) {
                            fundSearchError.value = '代理尚未放行 fund.api.cnyes.com，請先部署最新 cloudflare-worker/stock-proxy.js';
                            return;
                        }
                        if (!res.ok) throw new Error(`HTTP ${res.status}`);
                        const json = await res.json();
                        const list = parseCnyesFundSearch(json);
                        fundSearchResults.value = list;
                        if (!list.length) fundSearchError.value = '找不到符合的基金，可試試更短的關鍵字';
                    } catch (e) {
                        fundSearchError.value = '搜尋失敗：' + e.message;
                    } finally {
                        fundSearching.value = false;
                    }
                };

                const selectSearchedFund = (item) => {
                    if (!item) return;
                    mutualFundForm.value.cnyesId = item.cnyesId;
                    mutualFundForm.value.name = item.name;
                    mutualFundForm.value.nav = item.nav ?? '';
                    mutualFundForm.value.prevNav = item.prevNav ?? '';
                    mutualFundForm.value.navDate = item.navDate || '';
                    if (item.currency === 'TWD' || item.currency === 'USD') {
                        mutualFundForm.value.currency = item.currency;
                    } else if (item.currency) {
                        showToast(`此基金為 ${item.currency} 計價，目前內建僅支援 TWD/USD 匯率換算，請手動核對幣別`, 'info');
                    }
                    fundSearchResults.value = [];
                    fundSearchError.value = '';
                    onMutualFundUnitsChange();
                };

                const clearFundBinding = () => {
                    mutualFundForm.value.cnyesId = '';
                    mutualFundForm.value.nav = '';
                    mutualFundForm.value.prevNav = '';
                    mutualFundForm.value.navDate = '';
                };

                const onMutualFundUnitsChange = () => {
                    const f = mutualFundForm.value;
                    const calc = calcFundMarketValue(f.units, f.nav, f.currency);
                    if (calc !== null) f.currentValue = calc;
                };

                const saveMutualFund = async () => {
                    if (!user.value) return;
                    if (!validateForm([['name', !!mutualFundForm.value.name, '請輸入基金名稱']])) return;
                    const f = mutualFundForm.value;
                    const unitsNum = f.units === '' || f.units === null || f.units === undefined ? null : Number(f.units);
                    const navNum = f.nav === '' || f.nav === null || f.nav === undefined ? null : Number(f.nav);
                    const prevNavNum = f.prevNav === '' || f.prevNav === null || f.prevNav === undefined ? null : Number(f.prevNav);
                    const cnyesId = String(f.cnyesId || '').trim();
                    const currency = f.currency || 'TWD';
                    const autoVal = cnyesId && unitsNum > 0 && navNum > 0
                        ? calcFundMarketValue(unitsNum, navNum, currency)
                        : null;
                    const data = {
                        name: f.name.trim(),
                        currency,
                        costBasis: parseFloat(f.costBasis) || 0,
                        currentValue: autoVal !== null ? autoVal : (parseFloat(f.currentValue) || 0),
                        purchaseDate: f.purchaseDate || '',
                        note: f.note || '',
                        cnyesId,
                        units: unitsNum !== null && isFinite(unitsNum) && unitsNum >= 0 ? unitsNum : null,
                        nav: navNum !== null && isFinite(navNum) && navNum > 0 ? navNum : null,
                        prevNav: prevNavNum !== null && isFinite(prevNavNum) && prevNavNum > 0 ? prevNavNum : null,
                        navDate: f.navDate || ''
                    };
                    const col = db.collection('users').doc(user.value.uid).collection('funds');
                    if (f.id) {
                        await col.doc(f.id).update(data);
                    } else {
                        await col.add(data);
                    }
                    showMutualFundModal.value = false;
                    setTimeout(saveDailySnapshot, 500);
                };

                const fetchFundPrices = async () => {
                    if (!user.value || fundsLoading.value) return;
                    const tracked = mutualFundList.value.filter(isAutoTrackedFund);
                    if (!tracked.length) {
                        showToast('目前沒有綁定代碼與單位數的基金（編輯基金搜尋綁定後即可自動更新）', 'info');
                        return;
                    }
                    fundsLoading.value = true;
                    try {
                        if (tracked.some(f => f.currency === 'USD')) {
                            try { await fetchExchangeRate(); } catch (e) { /* 沿用既有匯率 */ }
                        }
                        const cache = new Map();
                        let blocked403 = false;
                        for (const fund of tracked) {
                            const fid = String(fund.cnyesId).trim();
                            if (cache.has(fid)) continue;
                            const target = cnyesFundDetailUrl(fid);
                            if (!target) { cache.set(fid, null); continue; }
                            try {
                                const res = await fetch(CF_PROXY + encodeURIComponent(target));
                                if (res.status === 403) {
                                    blocked403 = true;
                                    cache.set(fid, null);
                                    break;
                                }
                                if (!res.ok) { cache.set(fid, null); continue; }
                                cache.set(fid, parseCnyesFundQuote(await res.json(), fid));
                            } catch (e) {
                                cache.set(fid, null);
                            }
                        }
                        if (blocked403) {
                            toastErr('Cloudflare Worker 尚未放行 fund.api.cnyes.com，請先部署最新 cloudflare-worker/stock-proxy.js');
                            return;
                        }
                        const batch = db.batch();
                        let ok = 0, fail = 0;
                        const nowMs = Date.now();
                        for (const fund of tracked) {
                            const q = cache.get(String(fund.cnyesId).trim());
                            const newVal = q ? calcFundMarketValue(fund.units, q.nav, fund.currency) : null;
                            if (q && newVal !== null) {
                                batch.update(db.collection('users').doc(user.value.uid).collection('funds').doc(fund.id), {
                                    currentValue: newVal,
                                    nav: q.nav,
                                    prevNav: q.prevNav,
                                    navChange: q.change,
                                    navDate: q.navDate,
                                    priceUpdatedAt: nowMs
                                });
                                ok++;
                            } else {
                                fail++;
                            }
                        }
                        if (ok > 0) {
                            await batch.commit();
                            lastUpdated.value = new Date().toLocaleTimeString('zh-TW', { hour12: false });
                            setTimeout(saveDailySnapshot, 500);
                            toastOk(`基金淨值已更新：成功 ${ok} 筆` + (fail > 0 ? `，失敗 ${fail} 筆` : ''));
                        } else {
                            toastErr('基金淨值更新失敗，請稍後再試');
                        }
                    } catch (e) {
                        toastErr('更新基金淨值失敗：' + e.message);
                    } finally {
                        fundsLoading.value = false;
                    }
                };

                const openFundDcaModal = (fund) => {
                    if (!fund) return;
                    fundDcaForm.value = {
                        id: fund.id,
                        cnyesId: fund.cnyesId || '',
                        name: fund.name || '',
                        currency: fund.currency || 'TWD',
                        currentCost: Number(fund.costBasis) || 0,
                        currentUnits: Number(fund.units) || 0,
                        nav: fund.nav || '',
                        addedCost: '',
                        addedUnits: '',
                        date: getLocalDate(),
                        syncCash: true
                    };
                    clearFormErrors();
                    showFundDcaModal.value = true;
                };

                const estimateFundDcaUnits = () => {
                    const f = fundDcaForm.value;
                    const cost = Number(f.addedCost), nav = Number(f.nav);
                    if (!(cost > 0) || !(nav > 0)) { toastErr('請先輸入大於 0 的投入金額與成交淨值'); return; }
                    f.addedUnits = Number((cost / nav).toFixed(4));
                };

                const fundDcaPreview = computed(() => {
                    const f = fundDcaForm.value;
                    if (!f || !f.id) return null;
                    return applyFundDcaAddition(
                        { costBasis: f.currentCost, units: f.currentUnits, nav: f.nav, currency: f.currency },
                        { addedCost: f.addedCost, addedUnits: f.addedUnits, nav: f.nav }
                    );
                });

                const saveFundDca = async () => {
                    if (!user.value) return;
                    const f = fundDcaForm.value;
                    const res = fundDcaPreview.value;
                    if (!res) {
                        toastErr('請填入本次投入金額，並填寫新增單位數（或提供淨值供自動推算）');
                        return;
                    }
                    const uid = user.value.uid;
                    const userRef = db.collection('users').doc(uid);
                    const patch = {
                        costBasis: res.costBasis,
                        units: res.units,
                        currentValue: res.currentValue,
                        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                    };
                    if (Number(f.nav) > 0) patch.nav = Number(f.nav);
                    if (f.date) patch.purchaseDate = f.date;

                    const batch = db.batch();
                    batch.update(userRef.collection('funds').doc(f.id), patch);
                    if (f.syncCash && res.addedCost > 0) {
                        const cashKey = f.currency === 'USD' ? 'usd' : 'twd';
                        batch.set(
                            userRef.collection('portfolio').doc('cash'),
                            { [cashKey]: firebase.firestore.FieldValue.increment(-res.addedCost) },
                            { merge: true }
                        );
                    }
                    const unitPrice = Number(f.nav) > 0
                        ? Number(f.nav)
                        : (res.addedUnits > 0 ? Number((res.addedCost / res.addedUnits).toFixed(4)) : 0);
                    batch.set(userRef.collection('transactions').doc(), {
                        type: 'fund_buy',
                        symbol: f.cnyesId || 'FUND',
                        name: f.name,
                        shares: res.addedUnits,
                        price: unitPrice,
                        totalAmount: res.addedCost,
                        currency: f.currency || 'TWD',
                        date: f.date || getLocalDate(),
                        memo: f.syncCash ? '基金定期定額／加碼（扣活存）' : '基金定期定額／加碼（外部帳戶）',
                        fundDocId: f.id,
                        cashSynced: !!f.syncCash,
                        timestamp: firebase.firestore.FieldValue.serverTimestamp()
                    });

                    await batch.commit();
                    showFundDcaModal.value = false;
                    setTimeout(saveDailySnapshot, 500);
                    toastOk(`已加碼 +${res.addedUnits} 單位，累計 ${res.units} 單位${f.syncCash ? '（已同步扣活存並寫入交易紀錄）' : '（外部帳戶，已寫入交易紀錄）'}`);
                };
                const deleteMutualFund = async (id) => {
                    if (!confirm('確定刪除此基金？')) return;
                    await db.collection('users').doc(user.value.uid).collection('funds').doc(id).delete();
                    setTimeout(saveDailySnapshot, 500);
                };
                  const autoFetchTaiexIndexPrice = async () => {
                      futuresForm.value.currentPrice = '查詢中...';
                      try {
                          const sym = (futuresForm.value.symbol || '').toUpperCase();
                          let price = null;
                          // v5.17.0: 一律抓真正的期貨報價（含夜盤），不再用現貨或近全代替
                          const q = await fetchFuturesQuote(sym, futuresForm.value.expiry);
                          price = q?.price;
                          if (price) {
                              futuresForm.value.currentPrice = Number(price);
                          } else {
                              // v5.19.0: 移除「抓不到就用加權指數現貨代替」的舊備援。
                              // 那是這個函式還只服務台指期時留下的，個股期貨套用會離譜到不能再離譜：
                              // 實測台積電期貨應為 2,320，卻被填成加權指數的 40,039（差 17 倍）。
                              // 指數期貨也不該用現貨代替 —— 期現價差本來就存在。
                              // 取不到就明確告知並保持空白，讓使用者自己輸入，不要猜。
                              futuresForm.value.currentPrice = '';
                              toastErr(`無法取得 ${sym} 的期貨報價，請稍後再試或手動輸入`);
                          }
                      } catch (e) {
                          futuresForm.value.currentPrice = '';
                          console.error(e);
                          toastErr('取得報價失敗：' + e.message);
                      }
                  };
                  const fetchFuturesPricesDirect = async () => {
                      if (!user.value) return;
                      const targetPositions = futuresPositions.value.filter(pos => {
                          const sym = pos.symbol.toUpperCase();
                          return !!TAIFEX_PRODUCTS[sym];
                      });
                      if (targetPositions.length === 0) {
                          showToast('目前沒有需要更新價格的台股期貨部位', 'info');
                          return;
                      }
                      futuresLoading.value = true;
                      try {
                          // v5.17.0: 大台/小台/微台/台積電期貨全部走期交所，
                          // 依「商品代號 + 結算日」逐一取價 —— 不同契約月份價格不同，不能共用；
                          // 微台先前套用小台價格，實測夜盤差 146 點。
                          const quotes = new Map();
                          for (const pos of targetPositions) {
                              const sym = (pos.symbol || '').toUpperCase();
                              const key = `${sym}|${pos.expiry || ''}`;
                              if (quotes.has(key)) continue;
                              quotes.set(key, await fetchFuturesQuote(sym, pos.expiry));
                          }
                          if (![...quotes.values()].some(Boolean)) {
                              toastErr('無法取得期貨即時報價，請稍後再試');
                              return;
                          }

                          const batch = db.batch();
                          let updatedCount = 0;
                          const shown = [];
                          targetPositions.forEach(pos => {
                              const sym = (pos.symbol || '').toUpperCase();
                              const q = quotes.get(`${sym}|${pos.expiry || ''}`);
                              if (!q || !(q.price > 0)) return;
                              pos.currentPrice = Number(q.price);
                              const futUpdatedAtMs = Date.now();
                              pos.priceUpdatedAt = futUpdatedAtMs;
                              const payload = { currentPrice: Number(q.price), priceUpdatedAt: futUpdatedAtMs, updatedAt: firebase.firestore.FieldValue.serverTimestamp() };
                              if (Number(q.prevClose) > 0) {
                                  pos.previousClose = Number(q.prevClose);
                                  payload.previousClose = Number(q.prevClose);
                              }
                              _futuresBasePrices.set(pos.id, {
                                  currentPrice: pos.currentPrice,
                                  previousClose: pos.previousClose ?? null,
                                  priceUpdatedAt: pos.priceUpdatedAt
                              });
                              const ref = db.collection('users').doc(user.value.uid).collection('futures_positions').doc(pos.id);
                              batch.update(ref, payload);
                              updatedCount++;
                              const tag = `${sym} ${q.price}${q.stale ? '(收盤價)' : q.approx ? '(近似)' : ''}`;
                              if (!shown.includes(tag)) shown.push(tag);
                          });
                          if (updatedCount > 0) {
                              await batch.commit();
                              setTimeout(saveDailySnapshot, 500);
                              toastOk(`已更新 ${updatedCount} 筆期貨部位　${shown.join('　')}`);
                          } else {
                              showToast('沒有符合更新條件的期貨部位', 'info');
                          }
                      } catch (e) {
                          console.error(e);
                          toastErr('更新期貨價格失敗：' + e.message);
                      } finally {
                          futuresLoading.value = false;
                      }
                  };
                 const fetchFuturesTransactions = (uid) => {
                     if (unsubscribeFuturesTransactions) unsubscribeFuturesTransactions();
                     unsubscribeFuturesTransactions = db.collection('users').doc(uid)
                         .collection('futures_transactions')
                         .orderBy('date', 'desc')
                         .onSnapshot(snap => {
                             futuresTransactions.value = snap.docs.map(d => ({ id: d.id, ...d.data() }));
                         }, err => {
                             console.error('Error fetching futures transactions:', err);
                         });
                 };

                 const fetchFuturesData = (uid) => {
                     if (unsubscribeFuturesMargin) unsubscribeFuturesMargin();
                     unsubscribeFuturesMargin = db.collection('users').doc(uid).collection('portfolio').doc('futures_margin').onSnapshot(doc => {
                         if (doc.exists) futuresMargin.value = doc.data();
                         else futuresMargin.value = { twd: 0, usd: 0 };
                     });
                     if (unsubscribeFuturesFees) unsubscribeFuturesFees();
                     unsubscribeFuturesFees = db.collection('users').doc(uid).collection('settings').doc('config').onSnapshot(doc => {
                         futuresFeeRates.value = doc.exists ? normalizeFuturesFeeMap(doc.data().futuresFees) : {};
                     }, err => {
                         console.warn('Error fetching futures fee settings:', err);
                     });
                     if (unsubscribeFuturesPositions) unsubscribeFuturesPositions();
                     unsubscribeFuturesPositions = db.collection('users').doc(uid).collection('futures_positions').onSnapshot(snap => {
                         futuresPositions.value = snap.docs.map(d => ({ id: d.id, ...d.data() }));
                         snapshotFuturesBase(futuresPositions.value);
                         if (liveQuotesEnabled.value) {
                             applyLiveQuotes({ flash: false });
                             scheduleLiveSubscriptionSync();
                         }
                     });
                     fetchFuturesTransactions(uid);
                 };
                // --- 房地產 CRUD ---
                const openRealEstateModal = (re) => {
                    if (re) {
                        // 相容舊資料（mortgageLoanId 單一 string）
                        const ids = re.mortgageLoanIds || (re.mortgageLoanId ? [re.mortgageLoanId] : []);
                        realEstateForm.value = { ...re, mortgageLoanIds: ids };
                    } else {
                        realEstateForm.value = { id: null, name: '', address: '', purchaseDate: getLocalDate(), purchaseCost: 0, marketValue: 0, mortgageLoanIds: [], note: '' };
                    }
                    clearFormErrors(); showRealEstateModal.value = true;
                };
                const saveRealEstate = async () => {
                    if (!user.value) return;
                    if (!validateForm([
                        ['name', !!realEstateForm.value.name, '請輸入房產名稱'],
                        ['marketValue', !!realEstateForm.value.marketValue, '請輸入估計市值']
                    ])) return;
                    const data = {
                        name: realEstateForm.value.name,
                        address: realEstateForm.value.address || '',
                        purchaseDate: realEstateForm.value.purchaseDate || '',
                        purchaseCost: realEstateForm.value.purchaseCost || 0,
                        marketValue: realEstateForm.value.marketValue || 0,
                        mortgageLoanIds: realEstateForm.value.mortgageLoanIds || [],
                        note: realEstateForm.value.note || '',
                        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                    };
                    const col = db.collection('users').doc(user.value.uid).collection('real_estate');
                    if (realEstateForm.value.id) await col.doc(realEstateForm.value.id).update(data);
                    else await col.add(data);
                    showRealEstateModal.value = false;
                    setTimeout(saveDailySnapshot, 500);
                };
                const deleteRealEstate = async (re) => {
                    if (!confirm(`確定刪除「${re.name}」？`)) return;
                    await db.collection('users').doc(user.value.uid).collection('real_estate').doc(re.id).delete();
                    setTimeout(saveDailySnapshot, 500);
                };

                // --- 期貨相關 CRUD 與記帳邏輯 ---
                const openFuturesModal = (pos) => {
                    if (pos) {
                        futuresForm.value = { ...pos };
                    } else {
                        futuresForm.value = {
                            id: null,
                            symbol: '',
                            // 結算日預設帶入下一個「第三個星期三」。
                            // 臺指期與個股期貨的最後交易日都是交割月份的第三個星期三，
                            // 而本人只交易流動性最好的月契約，所以這個預設值幾乎永遠是對的；
                            // 以前是空欄位要自己翻日曆，是新增部位最煩也最容易填錯的一步。
                            // 遇國定假日期交所會提前，欄位仍可改。
                            expiry: nextSettlementDate(),
                            direction: 'long',
                            contracts: '',
                            entryPrice: '',
                            currentPrice: '',
                            multiplier: '',
                            marginUsed: '',
                            currency: 'TWD',
                            note: '',
                            fee: '',
                            feeTouched: false
                        };
                    }
                    clearFormErrors(); showFuturesModal.value = true;
                };

                // v5.25.0: 乘數與保證金改由 js/utils/futures.js 的 TAIFEX_MARGINS 提供。
                // 原本是寫死在這裡的 if/else，數字停在舊制（大台 179,000／小台 45,000／微台 11,100），
                // 比期交所現行的少了 3~4 倍 —— 而維持率＝期貨權益÷佔用保證金，
                // 分母少算就等於把風險看得比實際安全 3~4 倍。集中管理後，期交所調整時只要改一處。
                // v5.27.1: 保證金要乘上口數。
                // calcFuturesMarginUsed 是直接加總 p.marginUsed，所以這個欄位的語意是「總額」，
                // 但舊版自動帶入的是「單口」金額 —— 持 2 口就少算一半，維持率顯示成實際的兩倍
                // （實測 228% vs 實際 114%）。這會抵銷掉 v5.25.0 更新保證金數字的意義。
                const applyFuturesDefaults = () => {
                    const d = futuresDefaultsFor(futuresForm.value.symbol);
                    if (!d) return;
                    futuresForm.value.multiplier = d.multiplier;
                    const lots = Number(futuresForm.value.contracts);
                    futuresForm.value.marginUsed = d.marginUsed * (lots > 0 ? lots : 1);
                };
                const onFuturesSymbolChange = applyFuturesDefaults;

                /** 改口數時同步重算保證金；使用者若已手動改過金額就不覆蓋 */
                const onFuturesContractsChange = () => {
                    const d = futuresDefaultsFor(futuresForm.value.symbol);
                    if (!d) return;
                    const lots = Number(futuresForm.value.contracts);
                    const cur = Number(futuresForm.value.marginUsed);
                    // 只有目前金額仍是「某個口數 × 標準保證金」時才自動跟著調整
                    const isUntouched = !(cur > 0) || Math.abs(cur % d.marginUsed) < 0.01;
                    if (lots > 0 && isUntouched) futuresForm.value.marginUsed = d.marginUsed * lots;
                };

                /** 表單目前選到的商品的保證金資訊（供介面顯示來源與日期） */
                const futuresMarginInfo = computed(() => futuresDefaultsFor(futuresForm.value.symbol));
                const futuresMarginAsOf = TAIFEX_MARGINS.asOf;

                // v6.3.1: 個人預設手續費設定（存雲端，公開程式碼不寫死個人費率）
                const futuresFeeProducts = FUTURES_FEE_PRODUCTS;
                const futuresFeeConfiguredCount = computed(() => Object.keys(futuresFeeRates.value || {}).length);
                const openFuturesFeeModal = () => {
                    const next = {};
                    for (const p of FUTURES_FEE_PRODUCTS) {
                        const val = futuresFeeRates.value[p.code];
                        next[p.code] = val !== undefined && val !== null ? val : '';
                    }
                    futuresFeeForm.value = next;
                    showFuturesFeeModal.value = true;
                };
                const clearFuturesFeeForm = () => {
                    const next = {};
                    for (const p of FUTURES_FEE_PRODUCTS) next[p.code] = '';
                    futuresFeeForm.value = next;
                };
                const saveFuturesFeeSettings = async () => {
                    if (!user.value) return;
                    for (const p of FUTURES_FEE_PRODUCTS) {
                        const raw = futuresFeeForm.value[p.code];
                        if (raw === '' || raw === null || raw === undefined) continue;
                        const n = Number(raw);
                        if (!isFinite(n) || n < 0) {
                            toastErr(`${p.name} 手續費必須是 0 或正數`);
                            return;
                        }
                    }
                    const cleaned = normalizeFuturesFeeMap(futuresFeeForm.value);
                    try {
                        await db.collection('users').doc(user.value.uid).collection('settings').doc('config')
                            .set({ futuresFees: cleaned }, { merge: true });
                        futuresFeeRates.value = cleaned;
                        showFuturesFeeModal.value = false;
                        const cnt = Object.keys(cleaned).length;
                        toastOk(cnt > 0
                            ? `已儲存 ${cnt} 項期貨預設手續費（留空項目忽略，期交稅仍自動計算）`
                            : '已清空所有預設手續費（下單時僅自動計算期交稅）');
                    } catch (e) {
                        toastErr('儲存手續費設定失敗：' + e.message);
                    }
                };

                /** 新增部位（建倉單邊）的手續費與期交稅試算；編輯既有部位或美元商品回傳 null */
                const futuresOpenFeeEstimate = computed(() => {
                    const f = futuresForm.value;
                    if (!f || f.id) return null;
                    if (f.currency && f.currency !== 'TWD') return null;
                    return calcFuturesLegCost({
                        symbol: f.symbol,
                        price: f.entryPrice,
                        lots: f.contracts,
                        multiplier: f.multiplier,
                        feeMap: futuresFeeRates.value
                    });
                });
                const syncFuturesOpenFee = () => {
                    const f = futuresForm.value;
                    if (!f || f.id || f.feeTouched) return;
                    const est = futuresOpenFeeEstimate.value;
                    f.fee = est ? est.total : '';
                };
                const resetFuturesOpenFee = () => {
                    const f = futuresForm.value;
                    if (!f || f.id) return;
                    f.feeTouched = false;
                    syncFuturesOpenFee();
                };
                const clearFuturesOpenFee = () => {
                    const f = futuresForm.value;
                    if (!f || f.id) return;
                    f.fee = 0;
                    f.feeTouched = true;
                };
                watch(futuresOpenFeeEstimate, () => syncFuturesOpenFee());

                /**
                 * 既有部位裡，佔用保證金明顯低於現行原始保證金的那些。
                 * 保證金是開倉當下記下來的，期交所調高之後舊部位不會自動跟著變，
                 * 維持率會沿用舊分母而偏樂觀。差 5% 以上就提示，避免小數點誤差也在叫。
                 */
                const futuresStaleMarginPositions = computed(() =>
                    futuresPositions.value.filter(p => {
                        const d = futuresDefaultsFor(p.symbol);
                        if (!d || d.estimated) return false;
                        const expected = d.marginUsed * (Number(p.contracts) || 0);
                        const actual = Number(p.marginUsed) || 0;
                        return expected > 0 && actual < expected * 0.95;
                    }).map(p => {
                        const d = futuresDefaultsFor(p.symbol);
                        return {
                            id: p.id, symbol: p.symbol, contracts: p.contracts,
                            current: Number(p.marginUsed) || 0,
                            expected: d.marginUsed * (Number(p.contracts) || 0)
                        };
                    })
                );

                // --- 期貨：轉倉進度 ---
                //
                // 使用者回報的痛點：「每個月轉倉的時候還要注意哪一筆轉完」。
                // 根本原因是列表上只印結算日的純文字（2026-11-18），要自己換算剩幾天、
                // 自己比對哪幾口還停在近月。轉倉本身是逐筆操作，中途被打斷就會漏。
                //
                // 做法：把「距結算日剩幾天」算出來當成狀態。轉過的部位結算日會跳到下個月，
                // 倒數自然拉開到 21 天以上，和還沒轉的（7 天內）在視覺上分得很開，
                // 不需要額外記一個「已轉倉」旗標去跟實際資料不同步。

                /** 頁面隔夜沒關時，日期不會自己變、倒數會停在昨天。每 10 分鐘對一次，變了才重算。 */
                const todayKey = ref(getLocalDate());
                setInterval(() => {
                    const k = getLocalDate();
                    if (k !== todayKey.value) todayKey.value = k;
                }, 600000);

                /**
                 * 單一部位的結算倒數，供列表內的徽章直接呼叫。
                 *
                 * 刻意做成函式而不是把狀態併進部位物件：部位物件會被 openFuturesModal
                 * 原樣展開進表單（`{ ...pos }`）、也會被平倉／轉倉流程拿去寫 Firestore，
                 * 多掛一個衍生欄位遲早會跟著寫進資料庫。
                 */
                const settlementOf = (pos) => {
                    void todayKey.value;   // 跨日時要重算
                    return settlementStatusOf(pos && pos.expiry);
                };

                /** 還沒轉倉的部位（越快結算的排越前面），每筆保留原物件供按鈕使用 */
                const futuresRollPending = computed(() => {
                    void todayKey.value;
                    return futuresPositions.value
                        .map(pos => ({ pos, settlement: settlementStatusOf(pos.expiry) }))
                        .filter(x => x.settlement.needsRoll)
                        .sort((a, b) => a.settlement.days - b.settlement.days);
                });

                /**
                 * 轉倉提示列的資料。只在真的有部位快結算時才顯示，
                 * 平常（都在 7 天以上）整條提示不出現，避免變成每天都在叫的雜訊。
                 */
                const futuresRollSummary = computed(() => {
                    const pending = futuresRollPending.value;
                    if (!pending.length) return null;
                    return {
                        count: pending.length,
                        lots: pending.reduce((s, x) => s + (Number(x.pos.contracts) || 0), 0),
                        level: pending.some(x => x.settlement.level === 'expired') ? 'expired'
                             : pending.some(x => x.settlement.level === 'urgent') ? 'urgent' : 'soon',
                        soonestDate: pending[0].pos.expiry,
                        soonestLabel: pending[0].settlement.label,
                        // 已經轉到下個月的（倒數還很長）也報一下，讓「轉了幾筆／還剩幾筆」一次看完。
                        // 只算 level === 'ok'：沒填結算日的部位（'none'）不在轉倉流程裡，
                        // 用「總數 − 待轉」會把它們誤報成「已轉」。
                        done: futuresPositions.value
                            .filter(p => settlementStatusOf(p.expiry).level === 'ok').length
                    };
                });

                /** 新增部位時顯示在結算日欄位旁的說明 */
                const nextSettlementHint = computed(() => {
                    void todayKey.value;
                    return nextSettlementDate();
                });
                /**
                 * 找出可以併入的既有部位：同商品、同結算日、同方向、同幣別、同乘數。
                 *
                 * 反方向刻意不併 —— 同一個契約一多一空在券商早就互相軋掉了，
                 * 會同時出現在這裡幾乎確定是記錯。併成淨額等於把錯誤藏起來，
                 * 不如讓它留著被看見。
                 *
                 * 用本地清單比對是安全的：futures_positions 是 onSnapshot 即時同步的。
                 */
                const findMergeTarget = (data) => futuresPositions.value.find(p =>
                    p.symbol === data.symbol &&
                    (p.expiry || '') === (data.expiry || '') &&
                    p.direction === data.direction &&
                    (p.currency || 'TWD') === (data.currency || 'TWD') &&
                    Number(p.multiplier) === Number(data.multiplier)
                ) || null;

                /**
                 * 新增部位表單若會併入既有部位，先把結果算出來顯示。
                 * 合併會改掉既有部位的均價，不能等按下去才讓人發現。
                 */
                const futuresMergePreview = computed(() => {
                    const f = futuresForm.value;
                    if (!f || f.id) return null;            // 編輯既有部位時不適用
                    const contracts = Number(f.contracts), entryPrice = Number(f.entryPrice);
                    if (!(contracts > 0) || !(entryPrice > 0)) return null;
                    const data = {
                        symbol: String(f.symbol || '').toUpperCase(),
                        expiry: f.expiry || '',
                        direction: f.direction,
                        currency: f.currency || 'TWD',
                        multiplier: Number(f.multiplier),
                        contracts, entryPrice,
                        marginUsed: Number(f.marginUsed) || 0
                    };
                    const target = findMergeTarget(data);
                    if (!target) return null;
                    const merged = mergePositions(target, data);
                    return merged ? { target, merged } : null;
                });

                /** 合併判定用的分組鍵：同商品、同結算日、同方向、同幣別、同乘數才算同一個契約 */
                const futuresGroupKey = (p) => [
                    p.symbol, p.expiry || '', p.direction, p.currency || 'TWD', Number(p.multiplier)
                ].join('|');

                /**
                 * 還沒合併的重複部位。
                 *
                 * v5.32.0 的自動併入只在「新增部位」時生效，之前分批進場留下來的多筆
                 * 不會自己合併；而轉倉是每一筆各自產生一筆遠月部位，所以重複會一路延續下去。
                 * 另外部分轉倉若分兩次轉到同一個月份，也會再長出第二筆。
                 * 這裡把它們找出來，讓使用者一鍵整理掉。
                 */
                const futuresDuplicateGroups = computed(() => {
                    const groups = new Map();
                    for (const p of futuresPositions.value) {
                        const k = futuresGroupKey(p);
                        if (!groups.has(k)) groups.set(k, []);
                        groups.get(k).push(p);
                    }
                    const out = [];
                    for (const [key, list] of groups) {
                        if (list.length < 2) continue;
                        const merged = mergeAllPositions(list);
                        if (merged) out.push({ key, list, merged });
                    }
                    return out;
                });

                /**
                 * 把一組同契約的部位合成一筆。
                 *
                 * 保留第一筆的 doc（連帶保留它的 id，轉倉紀錄若指向它才不會斷），其餘刪除。
                 * 不寫交易紀錄 —— 合併沒有任何資金進出，只是把同一個契約的帳面整理成
                 * 券商本來就在顯示的樣子；每一次建倉的明細仍完整留在交易紀錄裡。
                 */
                const mergeFuturesGroup = async (group) => {
                    if (!user.value || !group || group.list.length < 2) return;
                    const { list, merged } = group;
                    const head = list[0];
                    const detail = list.map(p => `  ${p.contracts} 口 @${formatNumber(p.entryPrice)}`).join('\n');
                    if (!confirm(
                        `將這 ${list.length} 筆合併成一筆：\n${detail}\n\n` +
                        `合併後：${merged.contracts} 口 @${formatNumber(merged.entryPrice)}（加權平均）\n` +
                        `佔用保證金：${formatNumber(merged.marginUsed)}\n\n` +
                        `未實現損益總額不變，建倉明細仍保留在交易紀錄裡。\n` +
                        `此動作無法從畫面上復原。`
                    )) return;

                    const col = db.collection('users').doc(user.value.uid).collection('futures_positions');
                    const batch = db.batch();
                    batch.set(col.doc(head.id), {
                        contracts: merged.contracts,
                        entryPrice: merged.entryPrice,
                        marginUsed: merged.marginUsed,
                        // 同一個契約報價相同，取第一個有值的
                        currentPrice: list.map(p => p.currentPrice).find(v => Number(v) > 0) || head.currentPrice || '',
                        note: [...new Set(list.map(p => (p.note || '').trim()).filter(Boolean))].join('、'),
                        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });
                    // v5.34.0: 被刪掉的部位 id 還留在交易紀錄的 positionId / oldPositionId /
                    // newPositionId 上。不跟著改，撤銷時就會指向不存在的文件 —— 其中最糟的是
                    // 平倉撤銷會「重建」一筆部位，使同一批口數同時存在合併後的部位與重建出來
                    // 的部位裡（重複計算）。所以在同一個 batch 裡一起改指向保留下來的那一筆。
                    const goneIds = new Set(list.slice(1).map(p => p.id));
                    const txCol2 = db.collection('users').doc(user.value.uid).collection('futures_transactions');
                    const patches = [];
                    for (const t of futuresTransactions.value) {
                        const patch = repointTx(t, goneIds, head.id);
                        if (patch) patches.push([t.id, patch]);
                    }
                    // Firestore 單一 batch 上限 500 筆寫入；留餘裕給部位本身的寫入。
                    if (patches.length > 450) {
                        alert(`這組要改指向的交易紀錄有 ${patches.length} 筆，超過單次可安全寫入的量。\n請先縮小範圍（分批合併），以免寫到一半中斷。`);
                        return;
                    }
                    for (const [id, patch] of patches) batch.update(txCol2.doc(id), patch);
                    for (const p of list.slice(1)) batch.delete(col.doc(p.id));
                    await batch.commit();
                    setTimeout(saveDailySnapshot, 500);
                    toastOk(
                        `已合併 ${list.length} 筆為 ${merged.contracts} 口，均價 ${formatNumber(merged.entryPrice)}` +
                        (patches.length ? `，並把 ${patches.length} 筆交易紀錄改指向這筆` : '')
                    );
                };

                // --- 期貨：建倉、平倉與轉倉 ---
                const saveFuturesPosition = async () => {
                    if (!user.value) return;
                    const f = futuresForm.value;
                    // v5.15.0: 改為行內驗證，錯誤直接標在對應欄位下方且一次列出全部，
                    // 不再逐條跳 alert 讓使用者一次改一個。
                    if (!validateForm([
                        ['symbol', !!f.symbol, '請輸入商品代號'],
                        ['contracts', f.contracts > 0, '請輸入大於 0 的口數'],
                        ['entryPrice', f.entryPrice > 0, '請輸入大於 0 的建倉價格'],
                        ['currentPrice', f.currentPrice > 0, '請輸入大於 0 的目前價格'],
                        ['multiplier', f.multiplier > 0, '請輸入大於 0 的合約乘數'],
                        ['marginUsed', f.marginUsed >= 0 && f.marginUsed !== '' && f.marginUsed !== null, '請輸入正確的佔用保證金'],
                        ['fee', !!f.id || f.fee === '' || f.fee === null || (Number(f.fee) >= 0 && !isNaN(Number(f.fee))), '手續費必須是 0 或正數']
                    ])) return;

                    const openFee = f.id ? 0 : Math.max(0, Number(f.fee) || 0);
                    const marginKey = f.currency === 'USD' ? 'usd' : 'twd';
                    const inc = firebase.firestore.FieldValue.increment;

                    const data = {
                        symbol: f.symbol.toUpperCase(),
                        expiry: f.expiry || '',
                        direction: f.direction,
                        contracts: Number(f.contracts),
                        entryPrice: Number(f.entryPrice),
                        currentPrice: Number(f.currentPrice),
                        multiplier: Number(f.multiplier),
                        marginUsed: Number(f.marginUsed),
                        currency: f.currency,
                        note: f.note || '',
                        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                    };

                    const col = db.collection('users').doc(user.value.uid).collection('futures_positions');
                    const txCol = db.collection('users').doc(user.value.uid).collection('futures_transactions');
                    const marginRef = db.collection('users').doc(user.value.uid).collection('portfolio').doc('futures_margin');
                    if (f.id) {
                        await col.doc(f.id).update(data);
                    } else {
                        // v5.32.0: 加碼時併入既有部位。
                        // 同一個契約在券商那邊本來就是一筆淨部位、一個均價；分批進場若在這裡
                        // 留成好幾列，每個月轉倉就要對同一個契約重複操作好幾次。
                        const target = findMergeTarget(data);
                        const merged = target ? mergePositions(target, data) : null;
                        if (merged) {
                            const batch = db.batch();
                            const txRef = txCol.doc();
                            batch.set(txRef, {
                                type: 'open',
                                symbol: data.symbol,
                                expiry: data.expiry,
                                direction: data.direction,
                                contracts: data.contracts,
                                price: data.entryPrice,
                                multiplier: data.multiplier,
                                marginUsed: data.marginUsed,
                                fee: openFee,
                                currency: data.currency,
                                date: getLocalDate(),
                                note: data.note || '期貨加碼',
                                positionId: target.id,
                                // 併入既有部位時，刪除這筆紀錄不能把整個部位刪掉（裡面還有別次建的口數）。
                                // 記下併入前的樣子，復原時才回得去。
                                mergedIntoExisting: true,
                                previousState: {
                                    contracts: Number(target.contracts) || 0,
                                    entryPrice: Number(target.entryPrice) || 0,
                                    marginUsed: Number(target.marginUsed) || 0
                                },
                                timestamp: firebase.firestore.FieldValue.serverTimestamp()
                            });
                            batch.set(col.doc(target.id), {
                                contracts: merged.contracts,
                                entryPrice: merged.entryPrice,
                                marginUsed: merged.marginUsed,
                                // 同一個契約的報價一樣，取比較新的那個
                                currentPrice: data.currentPrice || target.currentPrice,
                                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                            }, { merge: true });
                            if (openFee > 0) {
                                batch.set(marginRef, { [marginKey]: inc(-openFee) }, { merge: true });
                            }
                            await batch.commit();
                            showFuturesModal.value = false;
                            clearFormErrors();
                            setTimeout(saveDailySnapshot, 500);
                            toastOk(
                                `已併入現有部位：${target.contracts} + ${data.contracts} = ${merged.contracts} 口，均價 ${formatNumber(merged.entryPrice)}` +
                                (openFee > 0 ? `；已扣建倉費用 ${formatCurrency(openFee, data.currency)}` : '')
                            );
                            return;
                        }
                        const batch = db.batch();
                        const newPosRef = col.doc();
                        const txRef = txCol.doc();
                        batch.set(txRef, {
                            type: 'open',
                            symbol: data.symbol,
                            expiry: data.expiry,
                            direction: data.direction,
                            contracts: data.contracts,
                            price: data.entryPrice,
                            multiplier: data.multiplier,
                            marginUsed: data.marginUsed,
                            fee: openFee,
                            currency: data.currency,
                            date: getLocalDate(),
                            note: data.note || '期貨建倉',
                            positionId: newPosRef.id,
                            timestamp: firebase.firestore.FieldValue.serverTimestamp()
                        });
                        batch.set(newPosRef, data);
                        if (openFee > 0) {
                            batch.set(marginRef, { [marginKey]: inc(-openFee) }, { merge: true });
                        }
                        await batch.commit();
                        if (openFee > 0) {
                            toastOk(`建倉成功，已自保證金扣除費用 ${formatCurrency(openFee, data.currency)}`);
                        }
                    }
                    showFuturesModal.value = false;
                    setTimeout(saveDailySnapshot, 500);
                };

                const deleteFuturesPosition = async (pos) => {
                    if (!confirm(`確定要刪除該筆期貨部位「${pos.symbol}」？(此操作僅刪除紀錄，不計算平倉盈虧)`)) return;
                    await db.collection('users').doc(user.value.uid).collection('futures_positions').doc(pos.id).delete();
                    setTimeout(saveDailySnapshot, 500);
                };

                /** 平倉（單邊）／展期（兩腿）預設手續費與期交稅試算；美元商品回傳 null */
                const futuresActionFeeEstimate = computed(() => {
                    const f = futuresActionForm.value;
                    const pos = f && f.pos;
                    if (!pos) return null;
                    if (pos.currency && pos.currency !== 'TWD') return null;
                    const lots = Number(f.lots);
                    if (!(lots > 0)) return null;
                    if (f.mode === 'rollover') {
                        return calcFuturesRolloverCost({
                            symbol: pos.symbol,
                            closePrice: f.closePrice,
                            openPrice: f.newOpenPrice,
                            lots,
                            multiplier: pos.multiplier,
                            feeMap: futuresFeeRates.value
                        });
                    }
                    return calcFuturesLegCost({
                        symbol: pos.symbol,
                        price: f.closePrice,
                        lots,
                        multiplier: pos.multiplier,
                        feeMap: futuresFeeRates.value
                    });
                });
                const syncFuturesActionFee = () => {
                    const f = futuresActionForm.value;
                    if (!f || !f.pos || f.feeTouched) return;
                    const est = futuresActionFeeEstimate.value;
                    f.fee = est ? est.total : '';
                };
                const resetFuturesActionFee = () => {
                    const f = futuresActionForm.value;
                    if (!f || !f.pos) return;
                    f.feeTouched = false;
                    syncFuturesActionFee();
                };
                watch(futuresActionFeeEstimate, () => syncFuturesActionFee());

                const closeFuturesPosition = (pos) => {
                    // lots 預設為全部口數 —— 不填就是整筆平倉，與 v5.30.0 以前的行為一致
                    futuresActionForm.value = { mode: 'close', pos, lots: pos.contracts, closePrice: pos.currentPrice || '', fee: '', feeTouched: false, newExpiry: '', newOpenPrice: '' };
                    syncFuturesActionFee();
                    clearFormErrors(); showFuturesActionModal.value = true;
                };

                // split 由 splitPosition() 產生，帶著這次要平的口數與按比例分攤的保證金。
                // v5.31.0 以前是整筆平倉（直接吃 pos.contracts）；現在未填口數時 split.lots
                // 仍等於全部口數，行為完全相同。
                const _executeClose = async (pos, closePrice, fee, split) => {
                    // 修正：原本只算了 netPnl，但下面 futures_transactions 紀錄還需要沒扣手續費的毛損益 pnl，
                    // 少了這行會在按下「確認平倉」時直接噴 ReferenceError，平倉功能完全用不了。
                    const pnl = (pos.direction === 'long' ? (closePrice - pos.entryPrice) : (pos.entryPrice - closePrice)) * split.lots * pos.multiplier;
                    const netPnl = pnl - fee;
                    const lotsLabel = split.isPartial ? `${split.lots}/${pos.contracts} 口` : `${split.lots} 口`;

                    // 1. 寫入已實現損益 (產生 doc ID 並設定)
                    const realizedRef = db.collection('users').doc(user.value.uid).collection('realized_gains').doc();
                    await realizedRef.set({
                        symbol: pos.symbol,
                        name: `${pos.symbol}${pos.expiry ? ' ' + pos.expiry : ''} (${pos.direction === 'long' ? '多' : '空'}平${split.isPartial ? ' 部分' : ''} ${lotsLabel})`,
                        pnl: netPnl,
                        date: getLocalDate(),
                        currency: pos.currency || 'TWD',
                        shares: split.lots,
                        buyPrice: pos.entryPrice,
                        sellPrice: closePrice,
                        memo: pos.note || '期貨平倉'
                    });

                    // 1b. 寫入期貨交易歷史紀錄
                    await db.collection('users').doc(user.value.uid).collection('futures_transactions').add({
                        type: 'close',
                        symbol: pos.symbol,
                        expiry: pos.expiry || '',
                        direction: pos.direction,
                        contracts: split.lots,
                        entryPrice: pos.entryPrice,
                        closePrice: closePrice,
                        multiplier: pos.multiplier,
                        // 這筆交易釋放掉的保證金（部分平倉時只佔原部位的一部分）。
                        // 刪除這筆紀錄要靠它把保證金加回去，所以存的是「這次動掉的」而非部位總額。
                        marginUsed: split.releasedMargin,
                        partial: split.isPartial,
                        remainingContracts: split.remaining,
                        oldPositionId: pos.id,
                        pnl: pnl,
                        fee: fee,
                        netPnl: netPnl,
                        currency: pos.currency,
                        date: getLocalDate(),
                        note: pos.note || '期貨平倉',
                        realizedGainsId: realizedRef.id,
                        timestamp: firebase.firestore.FieldValue.serverTimestamp()
                    });

                    // 2. 將淨損益灌回期貨保證金帳戶
                    // v5.9.0: 改用原子加減，不再以本地快照整包覆寫（多裝置同時操作會蓋掉對方的餘額）。
                    await db.collection('users').doc(user.value.uid).collection('portfolio').doc('futures_margin')
                        .set({ [pos.currency === 'USD' ? 'usd' : 'twd']: firebase.firestore.FieldValue.increment(netPnl) }, { merge: true });

                    // 3. 部位：全平就刪掉，部分平倉則扣掉已平的口數與對應保證金
                    const posRef = db.collection('users').doc(user.value.uid).collection('futures_positions').doc(pos.id);
                    if (split.isPartial) {
                        await posRef.set({
                            contracts: split.remaining,
                            marginUsed: split.remainingMargin,
                            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                        }, { merge: true });
                    } else {
                        await posRef.delete();
                    }

                    setTimeout(saveDailySnapshot, 500);
                    toastOk(split.isPartial
                        ? `已平倉 ${lotsLabel}，剩餘 ${split.remaining} 口；損益已歸檔並調整保證金餘額`
                        : '平倉成功，損益已歸檔並調整保證金餘額');
                };

                // 展期的輸入設計（v5.23.1 修正 v5.23.0 的方向）
                //
                // 已實現損益只取決於「近月平倉價」：(近月平倉價 − 原建倉價) × 口數 × 乘數。
                // 遠月建倉價不在這條公式裡，它只是新部位的成本。
                //
                // 但實務上手邊有的資訊剛好相反：遠月價看得到（那是新部位的成本），
                // 近月價才是不確定的那個 —— 自動帶入的報價是「最後成交價」而非自己的成交價，
                // 微台在期交所擋掉時甚至是拿小台近似的（實測差 1~7 點），不能當結算依據。
                // 所以提供價差反推：近月平倉價 = 遠月建倉價 − 價差。
                //
                // 正負號一律用市場報價慣例「價差 = 遠月 − 近月」，**與做多做空無關**。
                // v5.23.0 之前的版本讓正負號跟著多空翻（long 加、short 減），做空時要自己
                // 把符號反過來填，這是使用者回報「容易出錯」的真正原因。
                const rollFuturesPosition = (pos) => {
                    futuresActionForm.value = {
                        mode: 'rollover', pos,
                        lots: pos.contracts,            // 預設整筆轉倉
                        closePrice: pos.currentPrice || '', fee: '', feeTouched: false,
                        // 轉倉幾乎都是轉到「下一個月契約」，所以直接帶入該月的第三個星期三。
                        // 這同時讓轉完的部位倒數天數立刻拉開（21 天以上），
                        // 列表上就能一眼分辨哪幾口已經轉過，不必自己記。
                        newExpiry: settlementAfter(pos.expiry),
                        newOpenPrice: '', spreadInput: '',
                        closePriceFromQuote: !!pos.currentPrice   // 還沒被人改過 → 提醒使用者確認
                    };
                    syncFuturesActionFee();
                    clearFormErrors(); showFuturesActionModal.value = true;
                };

                /**
                 * 平倉／轉倉視窗的損益預覽。
                 *
                 * 抽成 computed 的原因：原本這段算式在樣板裡重複了四次（毛損益的值、毛損益的顏色、
                 * 淨損益的值、淨損益的顏色），而且寫死 pos.contracts。加入部分出場之後，
                 * 只要有一處沒跟著改成實際口數，預覽就會與真正入帳的金額不一致。
                 */
                const futuresActionPreview = computed(() => {
                    const f = futuresActionForm.value;
                    const pos = f && f.pos;
                    if (!pos) return null;
                    const close = Number(f.closePrice);
                    if (!(close > 0)) return null;
                    const split = splitPosition(pos.contracts, f.lots, pos.marginUsed);
                    if (!split) return null;
                    const gross = (pos.direction === 'long' ? close - pos.entryPrice : pos.entryPrice - close)
                        * split.lots * pos.multiplier;
                    const fee = Math.max(0, Number(f.fee) || 0);
                    return {
                        ...split,
                        gross, fee, net: gross - fee,
                        symbol: pos.currency === 'USD' ? '$' : 'NT$'
                    };
                });

                /** 價差或遠月價變動時，反推近月平倉價（兩者都要有值才算） */
                const applyRollSpread = () => {
                    const f = futuresActionForm.value;
                    const spread = Number(f.spreadInput);
                    const far = Number(f.newOpenPrice);
                    if (f.spreadInput === '' || f.spreadInput === null || isNaN(spread) || !(far > 0)) return;
                    f.closePrice = Number((far - spread).toFixed(4));
                    f.closePriceFromQuote = false;
                };

                /** 手動改近月平倉價 → 不再視為「報價自動帶入」，並反算價差供核對 */
                const onRollClosePriceInput = () => {
                    const f = futuresActionForm.value;
                    f.closePriceFromQuote = false;
                    const near = Number(f.closePrice), far = Number(f.newOpenPrice);
                    if (near > 0 && far > 0) f.spreadInput = Number((far - near).toFixed(4));
                };

                const _executeRollover = async (pos, closePrice, newExpiry, newOpenPrice, fee, split) => {
                    const nearPnL = (pos.direction === 'long' ? (closePrice - pos.entryPrice) : (pos.entryPrice - closePrice)) * split.lots * pos.multiplier;
                    const rollSpread = (pos.direction === 'long' ? (newOpenPrice - closePrice) : (closePrice - newOpenPrice)) * split.lots * pos.multiplier;
                    const lotsLabel = split.isPartial ? `${split.lots}/${pos.contracts} 口` : `${split.lots} 口`;
                    const netPnl = nearPnL - fee;
                    const marginAdjustment = netPnl;
                    const currency = pos.currency || 'TWD';

                    const uid = user.value.uid;
                    const newPosRef = db.collection('users').doc(uid).collection('futures_positions').doc();

                    // 1. 寫入已實現損益（展期＝近月真正平倉，損益即時認列）
                    const realizedRef = db.collection('users').doc(uid).collection('realized_gains').doc();
                    await realizedRef.set({
                        symbol: pos.symbol,
                        name: `${pos.symbol}${pos.expiry ? ' ' + pos.expiry : ''} (${pos.direction === 'long' ? '多' : '空'}展期${split.isPartial ? ' 部分' : ''} ${lotsLabel})`,
                        pnl: netPnl,
                        date: getLocalDate(),
                        currency: currency,
                        shares: split.lots,
                        buyPrice: pos.entryPrice,
                        sellPrice: closePrice,
                        memo: pos.note || `展期 ${pos.expiry || ''}→${newExpiry.trim()}`
                    });

                    // 2. 寫入展期交易紀錄
                    await db.collection('users').doc(uid).collection('futures_transactions').add({
                        type: 'rollover',
                        symbol: pos.symbol,
                        fromExpiry: pos.expiry || '',
                        toExpiry: newExpiry.trim(),
                        direction: pos.direction,
                        contracts: split.lots,
                        partial: split.isPartial,
                        remainingContracts: split.remaining,
                        // 這次轉走的保證金。刪除這筆紀錄時要靠它把近月部位的保證金加回去，
                        // oldPositionSnapshot.marginUsed 記的是轉倉前的總額，不能拿來做加法。
                        marginUsed: split.releasedMargin,
                        multiplier: pos.multiplier,
                        entryPrice: pos.entryPrice,
                        closePrice: closePrice,
                        openPrice: newOpenPrice,
                        rollSpread: rollSpread,
                        nearMonthPnL: nearPnL,
                        fee: fee,
                        marginAdjustment: marginAdjustment,
                        realizedGainsId: realizedRef.id,
                        currency: currency,
                        date: getLocalDate(),
                        note: `展期 ${pos.expiry || ''}→${newExpiry.trim()}`,
                        oldPositionId: pos.id,
                        newPositionId: newPosRef.id,
                        oldPositionSnapshot: {
                            symbol: pos.symbol,
                            expiry: pos.expiry || '',
                            direction: pos.direction,
                            contracts: pos.contracts,
                            entryPrice: pos.entryPrice,
                            currentPrice: pos.currentPrice,
                            multiplier: pos.multiplier,
                            marginUsed: pos.marginUsed || 0,
                            currency: pos.currency,
                            note: pos.note || ''
                        },
                        timestamp: firebase.firestore.FieldValue.serverTimestamp()
                    });

                    // 3. 建立遠月部位（只帶走這次轉掉的口數與對應保證金）
                    await newPosRef.set({
                        symbol: pos.symbol,
                        expiry: newExpiry.trim(),
                        direction: pos.direction,
                        contracts: split.lots,
                        entryPrice: newOpenPrice,
                        currentPrice: newOpenPrice,
                        multiplier: pos.multiplier,
                        marginUsed: split.releasedMargin,
                        currency: pos.currency,
                        note: pos.note || '',
                        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                    });

                    // 4. 保證金調整（近月損益 - 費用 流入保證金）
                    await db.collection('users').doc(uid).collection('portfolio').doc('futures_margin')
                        .set({ [currency === 'USD' ? 'usd' : 'twd']: firebase.firestore.FieldValue.increment(marginAdjustment) }, { merge: true });

                    // 5. 近月部位：全轉就刪掉，部分轉倉則扣掉已轉的口數與對應保證金
                    const oldRef = db.collection('users').doc(uid).collection('futures_positions').doc(pos.id);
                    if (split.isPartial) {
                        await oldRef.set({
                            contracts: split.remaining,
                            marginUsed: split.remainingMargin,
                            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                        }, { merge: true });
                    } else {
                        await oldRef.delete();
                    }

                    setTimeout(saveDailySnapshot, 500);
                    toastOk(split.isPartial
                        ? `已轉倉 ${lotsLabel}，近月尚餘 ${split.remaining} 口；損益已計入已實現、遠月部位已建立`
                        : '展期成功，近月損益已計入已實現、遠月部位已建立');
                };

                // --- v5.23.0: 手續費事後補填 ---
                // 下單當下看不到手續費，要等券商對帳單才知道實際金額，所以做成表格內直接改。
                // 改一筆費用要連動三個地方：交易紀錄本身、對應的已實現損益、以及保證金餘額，
                // 少改任何一個帳就會對不起來。
                const startEditFuturesFee = (tx) => {
                    editingFuturesFeeId.value = tx.id;
                    editingFuturesFeeValue.value = tx.fee || 0;
                };
                const cancelEditFuturesFee = () => {
                    editingFuturesFeeId.value = null;
                    editingFuturesFeeValue.value = '';
                };

                const saveFuturesFee = async (tx) => {
                    if (!user.value) return;
                    const newFee = Number(editingFuturesFeeValue.value);
                    if (isNaN(newFee) || newFee < 0) { toastErr('手續費必須是 0 或正數'); return; }
                    const oldFee = Number(tx.fee) || 0;
                    const delta = newFee - oldFee;
                    if (delta === 0) { cancelEditFuturesFee(); return; }

                    const uid = user.value.uid;
                    const key = tx.currency === 'USD' ? 'usd' : 'twd';
                    const inc = firebase.firestore.FieldValue.increment;
                    // 平倉的毛損益在 pnl，展期在 nearMonthPnL
                    const gross = tx.type === 'close' ? (tx.pnl || 0) : (tx.nearMonthPnL || 0);
                    const newNet = gross - newFee;

                    try {
                        const batch = db.batch();
                        const txRef = db.collection('users').doc(uid).collection('futures_transactions').doc(tx.id);
                        if (tx.type === 'open') {
                            batch.update(txRef, { fee: newFee });
                            batch.set(
                                db.collection('users').doc(uid).collection('portfolio').doc('futures_margin'),
                                { [key]: inc(-delta) }, { merge: true }
                            );
                            await batch.commit();
                            cancelEditFuturesFee();
                            setTimeout(saveDailySnapshot, 500);
                            toastOk('建倉費用已更新，保證金餘額已同步調整');
                            return;
                        }
                        // close 用 netPnl 欄位、rollover 用 marginAdjustment，兩者都是「扣掉費用後」的數字
                        batch.update(txRef, tx.type === 'close'
                            ? { fee: newFee, netPnl: newNet }
                            : { fee: newFee, marginAdjustment: newNet });

                        // 已實現損益跟著改（沒有 realizedGainsId 的是很舊的資料，跳過但仍更新其他兩處）
                        if (tx.realizedGainsId) {
                            batch.update(
                                db.collection('users').doc(uid).collection('realized_gains').doc(tx.realizedGainsId),
                                { pnl: newNet }
                            );
                        }

                        // 費用變多 → 保證金要再扣掉差額
                        batch.set(
                            db.collection('users').doc(uid).collection('portfolio').doc('futures_margin'),
                            { [key]: inc(-delta) }, { merge: true }
                        );

                        await batch.commit();
                        cancelEditFuturesFee();
                        setTimeout(saveDailySnapshot, 500);
                        toastOk(`手續費已更新，淨損益與保證金餘額同步調整${tx.realizedGainsId ? '' : '（此筆為舊資料，已實現紀錄需自行核對）'}`);
                    } catch (e) {
                        toastErr('更新手續費失敗：' + e.message);
                    }
                };

                // --- v5.24.0: 事後修正成交價 ---
                // 平倉／展期當下自動帶入的是期交所的「最後成交價」，不是本人的成交價，
                // 對完券商帳單才發現填錯是常態。改價要連動：
                //   毛損益 → 淨損益 → 已實現損益紀錄 → 保證金餘額
                // 展期還多一項：它建立的遠月部位，建倉價就是這裡的「遠月建倉價」，
                // 若那個部位還在就要一起改，否則未實現損益會用錯的成本算。
                const openFuturesTxEdit = async (tx) => {
                    if (tx.type !== 'close' && tx.type !== 'rollover') return;
                    const isRoll = tx.type === 'rollover';
                    const fee = Number(tx.fee) || 0;
                    // 舊資料可能沒有 netPnl / marginAdjustment，用毛損益減費用補回來
                    const gross = isRoll ? (tx.nearMonthPnL || 0) : (tx.pnl || 0);
                    const origNet = isRoll
                        ? (tx.marginAdjustment !== undefined ? tx.marginAdjustment : gross - fee)
                        : (tx.netPnl !== undefined ? tx.netPnl : gross - fee);

                    // 展期建立的遠月部位還在不在？不在就不能連動改建倉價（可能已再展期或平掉）
                    let farOpen = false;
                    if (isRoll && tx.newPositionId && user.value) {
                        try {
                            const snap = await db.collection('users').doc(user.value.uid)
                                .collection('futures_positions').doc(tx.newPositionId).get();
                            farOpen = snap.exists;
                        } catch (e) { farOpen = false; }
                    }

                    futuresTxEditForm.value = {
                        id: tx.id, type: tx.type, symbol: tx.symbol,
                        direction: tx.direction, contracts: tx.contracts, multiplier: tx.multiplier,
                        entryPrice: tx.entryPrice, currency: tx.currency || 'TWD', date: tx.date,
                        closePrice: tx.closePrice, openPrice: isRoll ? tx.openPrice : '', fee,
                        spreadInput: isRoll && tx.openPrice && tx.closePrice
                            ? Number((Number(tx.openPrice) - Number(tx.closePrice)).toFixed(4)) : '',
                        realizedGainsId: tx.realizedGainsId || null,
                        newPositionId: tx.newPositionId || null,
                        origNet, farPositionOpen: farOpen
                    };
                    clearFormErrors();
                    showFuturesTxEditModal.value = true;
                };

                /** 編輯視窗裡同樣用「遠月 − 近月」反推近月平倉價 */
                const applyTxEditSpread = () => {
                    const f = futuresTxEditForm.value;
                    const spread = Number(f.spreadInput), far = Number(f.openPrice);
                    if (f.spreadInput === '' || f.spreadInput === null || isNaN(spread) || !(far > 0)) return;
                    f.closePrice = Number((far - spread).toFixed(4));
                };
                const onTxEditClosePriceInput = () => {
                    const f = futuresTxEditForm.value;
                    const near = Number(f.closePrice), far = Number(f.openPrice);
                    if (near > 0 && far > 0) f.spreadInput = Number((far - near).toFixed(4));
                };

                /** 修正視窗的預設手續費 + 稅試算（僅提供一鍵套用，不自動覆寫歷史已存費用） */
                const futuresTxEditFeeEstimate = computed(() => {
                    const f = futuresTxEditForm.value;
                    if (!f || !f.symbol) return null;
                    if (f.currency && f.currency !== 'TWD') return null;
                    if (f.type === 'rollover') {
                        return calcFuturesRolloverCost({
                            symbol: f.symbol,
                            closePrice: f.closePrice,
                            openPrice: f.openPrice,
                            lots: f.contracts,
                            multiplier: f.multiplier,
                            feeMap: futuresFeeRates.value
                        });
                    }
                    if (f.type === 'close') {
                        return calcFuturesLegCost({
                            symbol: f.symbol,
                            price: f.closePrice,
                            lots: f.contracts,
                            multiplier: f.multiplier,
                            feeMap: futuresFeeRates.value
                        });
                    }
                    return null;
                });
                const applyTxEditDefaultFee = () => {
                    const est = futuresTxEditFeeEstimate.value;
                    if (!est) return;
                    futuresTxEditForm.value.fee = est.total;
                };

                /** 依目前輸入算出的新淨損益（畫面即時預覽用） */
                const futuresTxEditPreview = computed(() => {
                    const f = futuresTxEditForm.value;
                    const close = Number(f.closePrice);
                    if (!(close > 0)) return null;
                    const fee = Math.max(0, Number(f.fee) || 0);
                    const gross = (f.direction === 'long' ? close - f.entryPrice : f.entryPrice - close)
                        * f.contracts * f.multiplier;
                    const net = gross - fee;
                    return { gross, fee, net, delta: net - f.origNet };
                });

                const saveFuturesTxEdit = async () => {
                    if (!user.value) return;
                    const f = futuresTxEditForm.value;
                    const isRoll = f.type === 'rollover';
                    const closePrice = Number(f.closePrice);
                    const openPrice = Number(f.openPrice);
                    const fee = Math.max(0, Number(f.fee) || 0);
                    if (!validateForm([
                        ['closePrice', closePrice > 0, isRoll ? '請輸入有效的近月平倉價' : '請輸入有效的平倉價'],
                        ['openPrice', !isRoll || openPrice > 0, '請輸入有效的遠月建倉價']
                    ])) return;

                    const gross = (f.direction === 'long' ? closePrice - f.entryPrice : f.entryPrice - closePrice)
                        * f.contracts * f.multiplier;
                    const net = gross - fee;
                    const delta = net - f.origNet;
                    const uid = user.value.uid;
                    const key = f.currency === 'USD' ? 'usd' : 'twd';
                    const inc = firebase.firestore.FieldValue.increment;

                    try {
                        const batch = db.batch();
                        const txRef = db.collection('users').doc(uid).collection('futures_transactions').doc(f.id);
                        if (isRoll) {
                            // rollSpread 沿用建立時的算法（含方向），保持既有資料格式一致
                            const rollSpread = (f.direction === 'long' ? (openPrice - closePrice) : (closePrice - openPrice))
                                * f.contracts * f.multiplier;
                            batch.update(txRef, {
                                closePrice, openPrice, fee,
                                nearMonthPnL: gross, marginAdjustment: net, rollSpread
                            });
                        } else {
                            batch.update(txRef, { closePrice, fee, pnl: gross, netPnl: net });
                        }

                        if (f.realizedGainsId) {
                            batch.update(
                                db.collection('users').doc(uid).collection('realized_gains').doc(f.realizedGainsId),
                                { pnl: net, sellPrice: closePrice }
                            );
                        }

                        if (delta !== 0) {
                            batch.set(
                                db.collection('users').doc(uid).collection('portfolio').doc('futures_margin'),
                                { [key]: inc(delta) }, { merge: true }
                            );
                        }

                        // 展期建立的遠月部位若還開著，建倉價要一起改，否則未實現損益會用錯成本
                        if (isRoll && f.farPositionOpen && f.newPositionId) {
                            batch.update(
                                db.collection('users').doc(uid).collection('futures_positions').doc(f.newPositionId),
                                { entryPrice: openPrice }
                            );
                        }

                        await batch.commit();
                        showFuturesTxEditModal.value = false;
                        setTimeout(saveDailySnapshot, 500);

                        const notes = [];
                        if (delta !== 0) notes.push(`保證金${delta > 0 ? '增加' : '減少'} ${formatCurrency(Math.abs(delta), f.currency)}`);
                        if (isRoll && f.farPositionOpen) notes.push('遠月部位建倉價已同步');
                        if (isRoll && !f.farPositionOpen && f.newPositionId) notes.push('該遠月部位已不存在，未連動');
                        if (!f.realizedGainsId) notes.push('此筆為舊資料、無已實現連結，請自行核對');
                        toastOk('已更新' + (notes.length ? '：' + notes.join('；') : ''));
                    } catch (e) {
                        toastErr('更新失敗：' + e.message);
                    }
                };

                // v5.x bug fix: 找出跟某筆期貨保證金劃轉紀錄配對的銀行現金紀錄。
                // 優先用 linkedFuturesTxId（新資料才有）精準比對；找不到就退回用金額/幣別/日期/類型猜，
                // 只是舊機制在同一天有兩筆金額相同紀錄時可能猜錯，所以只當作 fallback。
                // --- 期貨交易刪除與連動的現金沖回 ---
                const findLinkedCashTx = async (uid, tx, legacyType) => {
                    const txCol = db.collection('users').doc(uid).collection('transactions');
                    if (tx.id) {
                        const byLink = await txCol.where('linkedFuturesTxId', '==', tx.id).limit(1).get();
                        if (!byLink.empty) return byLink;
                    }
                    return txCol
                        .where('symbol', '==', 'CASH')
                        .where('totalAmount', '==', tx.amount)
                        .where('currency', '==', tx.currency)
                        .where('date', '==', tx.date)
                        .where('type', '==', legacyType)
                        .limit(1)
                        .get();
                };

                const deleteFuturesTransaction = async (tx) => {

                    if (!confirm(`確定要刪除此筆交易紀錄？\n(這將撤銷此動作對應的資金或部位狀態！)`)) return;

                    // 無法完整復原時要講清楚哪裡沒還原，不能默默吞掉
                    const restoreNotes = [];
                    const uid = user.value.uid;
                    const batch = db.batch();
                    const txRef = db.collection('users').doc(uid).collection('futures_transactions').doc(tx.id);
                    batch.delete(txRef);
                    
                    try {
                        // v5.9.0: 全部改用 FieldValue.increment 做原子加減，不再拿本地快照整包覆寫餘額。
                        // 附帶影響：舊版對保證金/現金有 Math.max(..., 0) 夾住不讓變負數，原子加減無法保留這個夾擠，
                        // 但真的算成負數時代表帳本本來就對不起來，讓它顯示出來比默默歸零更好查。
                        const inc = firebase.firestore.FieldValue.increment;
                        const key = tx.currency === 'USD' ? 'usd' : 'twd';

                        if (tx.type === 'deposit') {
                            const marginRef = db.collection('users').doc(uid).collection('portfolio').doc('futures_margin');
                            batch.set(marginRef, { [key]: inc(-tx.amount) }, { merge: true });

                            // v5.x bug fix: 優先用 linkedFuturesTxId 精準對到這筆交易產生的現金紀錄，
                            // 找不到（例如升級前的舊資料）才退回用金額/幣別/日期/類型去猜，避免同一天有兩筆金額相同的紀錄時刪錯。
                            const cashSnap = await findLinkedCashTx(uid, tx, 'withdraw');

                            if (!cashSnap.empty) {
                                batch.delete(cashSnap.docs[0].ref);
                                const cashRef = db.collection('users').doc(uid).collection('portfolio').doc('cash');
                                batch.set(cashRef, { [key]: inc(tx.amount) }, { merge: true });
                            }
                        }
                        else if (tx.type === 'withdraw') {
                            const marginRef = db.collection('users').doc(uid).collection('portfolio').doc('futures_margin');
                            batch.set(marginRef, { [key]: inc(tx.amount) }, { merge: true });

                            const cashSnap = await findLinkedCashTx(uid, tx, 'deposit');

                            if (!cashSnap.empty) {
                                batch.delete(cashSnap.docs[0].ref);
                                const cashRef = db.collection('users').doc(uid).collection('portfolio').doc('cash');
                                batch.set(cashRef, { [key]: inc(-tx.amount) }, { merge: true });
                            }
                        }
                        else if (tx.type === 'open') {
                            const openFee = Number(tx.fee) || 0;
                            if (openFee > 0) {
                                const marginRefOpen = db.collection('users').doc(uid).collection('portfolio').doc('futures_margin');
                                batch.set(marginRefOpen, { [key]: inc(openFee) }, { merge: true });
                                restoreNotes.push(`已沖回建倉費用 ${formatCurrency(openFee, tx.currency)}`);
                            }
                            if (tx.positionId) {
                                const posRef = db.collection('users').doc(uid).collection('futures_positions').doc(tx.positionId);
                                // v5.32.0: 這筆建倉若是併入既有部位的加碼，整個刪掉會連同
                                // 其他次建的口數一起消失。改為還原成併入前的樣子。
                                if (tx.mergedIntoExisting && tx.previousState) {
                                    const cur = await posRef.get();
                                    if (!cur.exists) {
                                        restoreNotes.push('該部位已不存在，未還原加碼');
                                    } else {
                                        const d = cur.data() || {};
                                        const untouched = (Number(d.contracts) || 0) ===
                                            (Number(tx.previousState.contracts) || 0) + (Number(tx.contracts) || 0);
                                        if (untouched) {
                                            batch.set(posRef, {
                                                ...tx.previousState,
                                                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                                            }, { merge: true });
                                        } else if (undoOpenPlan({
                                            currentContracts: d.contracts, txContracts: tx.contracts
                                        }).action === 'delete') {
                                            // v5.33.1: 扣完會變成 0 口（或更少），就把部位刪掉。
                                            // 會走到這裡的是「先刪既有部位的建倉紀錄、再刪加碼那筆」這個順序：
                                            // 第一步已經把既有的口數扣掉，剩下的正好全是這筆加碼的量。
                                            // 若照舊只做 inc 相減，會留下一筆 0 口的幽靈部位。
                                            batch.delete(posRef);
                                        } else {
                                            // 併入之後又平倉或再加碼過，回不到當時的狀態。
                                            // 至少把這次加的口數與保證金扣掉、均價還原，並告知使用者。
                                            batch.set(posRef, {
                                                contracts: inc(-(Number(tx.contracts) || 0)),
                                                marginUsed: inc(-(Number(tx.marginUsed) || 0)),
                                                entryPrice: Number(tx.previousState.entryPrice) || 0,
                                                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                                            }, { merge: true });
                                            restoreNotes.push('該部位在加碼後已變動過，已盡可能還原，請確認口數與均價');
                                        }
                                    }
                                } else {
                                    // v5.33.1: 不能無條件整筆刪除。沒有 mergedIntoExisting 註記
                                    // 並不代表這個部位只含這一筆建倉的口數 ——「整理重複部位」
                                    // 保留下來的那一筆、以及被加碼併入的那個既有部位，它們自己的
                                    // 建倉 tx 都沒有註記，整包刪掉會把別次建的口數一起清掉。
                                    // 判斷邏輯抽成 undoOpenPlan（可單獨測試），理由寫在那裡。
                                    let cur = await posRef.get();
                                    let target = posRef;
                                    // v5.34.0: 舊資料修補。v5.34.0 之前合併過的部位沒有改指向，
                                    // 這些紀錄指著已被刪掉的文件。此時找「同商品／同結算日／同方向」
                                    // 且目前還活著的部位 —— 只有恰好一筆才接手（兩筆以上無法判斷
                                    // 該接哪一筆），並且一定先問使用者。
                                    if (!cur.exists) {
                                        const cands = futuresPositions.value.filter(
                                            p => futuresGroupKey(p) === futuresGroupKey(tx)
                                        );
                                        if (cands.length === 1 && confirm(
                                            `這筆建倉原本的部位已不在列表上，可能是舊版合併時被併進了：\n\n` +
                                            `${getFuturesDisplayName(cands[0])}　${cands[0].contracts} 口` +
                                            `　均價 ${formatNumber(cands[0].entryPrice)}\n\n` +
                                            `要從這筆扣掉本次的 ${Number(tx.contracts) || 0} 口與保證金嗎？\n` +
                                            `（選「取消」則只刪除紀錄，不動任何部位）`
                                        )) {
                                            target = db.collection('users').doc(uid)
                                                .collection('futures_positions').doc(cands[0].id);
                                            cur = await target.get();
                                        }
                                    }
                                    // 扣掉這一筆之後，同一個部位底下還剩的建倉紀錄 —— 用來重算均價
                                    const survivingOpens = cur.exists ? futuresTransactions.value.filter(
                                        t => t.id !== tx.id && t.type === 'open' && t.positionId === target.id
                                    ) : [];
                                    const eff = undoOpenEffect({
                                        position: cur.exists ? (cur.data() || {}) : null,
                                        tx, survivingOpens
                                    });
                                    if (eff.action === 'missing') {
                                        restoreNotes.push(
                                            '這筆建倉原本的部位已不在列表上，只刪除了紀錄、' +
                                            '沒有調整任何部位的口數，請自行核對'
                                        );
                                    } else if (eff.action === 'subtract') {
                                        const patch = {
                                            contracts: inc(-eff.lots),
                                            marginUsed: inc(eff.marginDelta),
                                            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                                        };
                                        // 只有能精確重算時才寫均價；算不出來就不動它（理由見 undoOpenEffect）
                                        if (eff.entryPrice !== null) patch.entryPrice = eff.entryPrice;
                                        batch.set(target, patch, { merge: true });
                                        restoreNotes.push(eff.note);
                                    } else {
                                        batch.delete(target);
                                    }
                                }
                            }
                        }
                        else if (tx.type === 'close') {
                            const reversalAmount = tx.netPnl !== undefined ? tx.netPnl : (tx.pnl || 0);
                            const marginRef = db.collection('users').doc(uid).collection('portfolio').doc('futures_margin');
                            batch.set(marginRef, { [key]: inc(-reversalAmount) }, { merge: true });
                            
                            if (tx.realizedGainsId) {
                                const rgRef = db.collection('users').doc(uid).collection('realized_gains').doc(tx.realizedGainsId);
                                batch.delete(rgRef);
                            }
                            
                            const posRefToRestore = tx.oldPositionId
                                ? db.collection('users').doc(uid).collection('futures_positions').doc(tx.oldPositionId)
                                : db.collection('users').doc(uid).collection('futures_positions').doc();

                            // v5.31.0: 部分平倉的原部位通常還在（只少了幾口）。
                            // 這時若照舊整包 set，會把它覆寫成平倉當下的樣子 ——
                            // 之後對同一個部位做的加碼、再平倉、轉倉全部被蓋掉。
                            // 所以部位還在就用加法把口數與保證金加回去，不在才重建。
                            const closeSurvivor = tx.partial ? await posRefToRestore.get() : null;
                            if (closeSurvivor && closeSurvivor.exists) {
                                batch.set(posRefToRestore, {
                                    contracts: inc(tx.contracts),
                                    marginUsed: inc(tx.marginUsed || 0),
                                    updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                                }, { merge: true });
                            } else {
                                batch.set(posRefToRestore, {
                                    symbol: tx.symbol,
                                    expiry: tx.expiry || '',
                                    direction: tx.direction,
                                    contracts: tx.contracts,
                                    entryPrice: tx.entryPrice,
                                    currentPrice: tx.entryPrice,
                                    multiplier: tx.multiplier,
                                    marginUsed: tx.marginUsed || 0,
                                    currency: tx.currency,
                                    note: tx.note || '',
                                    updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                                });
                            }
                         }
                         else if (tx.type === 'rollover') {
                            // 反轉保證金調整
                            const reversal = tx.marginAdjustment || 0;
                            const marginRefRoll = db.collection('users').doc(uid).collection('portfolio').doc('futures_margin');
                            batch.set(marginRefRoll, { [key]: inc(-reversal) }, { merge: true });
                            // 刪除連動的已實現損益紀錄
                            if (tx.realizedGainsId) {
                                const rgRefRoll = db.collection('users').doc(uid).collection('realized_gains').doc(tx.realizedGainsId);
                                batch.delete(rgRefRoll);
                            }
                            // 刪除遠月部位 —— 但它可能已經被合併，裡面含有別筆的口數。
                            // v5.34.0: 改指向之後 newPositionId 會指到合併後的那一筆，
                            // 無條件刪除就會把別筆的口數一起清掉（與建倉撤銷同一類問題）。
                            if (tx.newPositionId) {
                                const farRef = db.collection('users').doc(uid).collection('futures_positions').doc(tx.newPositionId);
                                const farSnap = await farRef.get();
                                const farPlan = undoOpenPlan({
                                    exists: farSnap.exists,
                                    currentContracts: farSnap.exists ? (farSnap.data() || {}).contracts : 0,
                                    txContracts: tx.contracts
                                });
                                if (farPlan.action === 'subtract') {
                                    batch.set(farRef, {
                                        contracts: inc(-farPlan.lots),
                                        // 轉倉紀錄的 marginUsed 存的正是「轉進遠月的那份」
                                        // （split.releasedMargin），不是部位總額，所以可以直接相減。
                                        marginUsed: inc(-(Number(tx.marginUsed) || 0)),
                                        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                                    }, { merge: true });
                                    restoreNotes.push(
                                        `遠月部位含有多次建倉的口數，只扣掉這次轉進的 ${farPlan.lots} 口；` +
                                        '均價維持原值，請自行核對'
                                    );
                                } else if (farPlan.action === 'delete') {
                                    batch.delete(farRef);
                                }
                            }
                            // 還原近月部位
                            const snap = tx.oldPositionSnapshot;
                            if (snap) {
                                const restoreRef = tx.oldPositionId
                                    ? db.collection('users').doc(uid).collection('futures_positions').doc(tx.oldPositionId)
                                    : db.collection('users').doc(uid).collection('futures_positions').doc();
                                // 與部分平倉同理：部分轉倉的近月部位還在，只能把轉走的口數加回去。
                                // 舊資料沒有 partial 欄位，必定是整筆轉倉，走原本的整包還原。
                                const rollSurvivor = tx.partial ? await restoreRef.get() : null;
                                if (rollSurvivor && rollSurvivor.exists) {
                                    batch.set(restoreRef, {
                                        contracts: inc(tx.contracts),
                                        marginUsed: inc(tx.marginUsed || 0),
                                        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                                    }, { merge: true });
                                } else {
                                    batch.set(restoreRef, {
                                        ...snap,
                                        // 部分轉倉時 snapshot 記的是轉倉前的「全部」口數，
                                        // 但這筆紀錄只動了其中幾口，重建時只能還原這幾口。
                                        ...(tx.partial ? { contracts: tx.contracts, marginUsed: tx.marginUsed || 0 } : {}),
                                        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                                    });
                                }
                            }
                         }
                         
                         await batch.commit();
                         setTimeout(saveDailySnapshot, 500);
                         toastOk('已刪除交易紀錄，相關狀態同步復原' + (restoreNotes.length ? '：' + restoreNotes.join('；') : ''));
                     } catch (err) {
                         console.error('Error deleting transaction:', err);
                         toastErr('刪除失敗：' + err.message);
                     }
                 };

                // --- 期貨保證金調整 ---
                const openFuturesMarginModal = () => {
                    futuresMarginForm.value = {
                        amount: '',
                        currency: 'TWD',
                        type: 'deposit',
                        syncCash: true,
                        note: ''
                    };
                    clearFormErrors(); showFuturesMarginModal.value = true;
                };

                const submitFuturesAction = async () => {
                    const f = futuresActionForm.value;
                    const pos = f.pos;
                    if (!pos) return;
                    const closePrice = Number(f.closePrice);
                    // 口數先驗證：splitPosition 會擋掉非整數、0、負數與超過持有口數
                    const split = splitPosition(pos.contracts, f.lots, pos.marginUsed);
                    if (!validateForm([
                        ['lots', !!split, `請輸入 1 ~ ${pos.contracts} 之間的整數口數`],
                        ['closePrice', closePrice > 0,
                            f.mode === 'close' ? '請輸入有效平倉價格' : '近月平倉價無效，請確認已更新期貨報價或手動填入']
                    ])) return;
                    const fee = Math.max(0, Number(f.fee) || 0);
                    if (f.mode === 'close') {
                        showFuturesActionModal.value = false;
                        await _executeClose(pos, closePrice, fee, split);
                    } else {
                        const newExpiry = (f.newExpiry || '').trim();
                        const newOpenPrice = Number(f.newOpenPrice);
                        if (!validateForm([
                            ['newExpiry', !!newExpiry, '請選擇遠月結算日'],
                            ['newOpenPrice', newOpenPrice > 0, '請輸入有效遠月建倉價格']
                        ])) return;
                        showFuturesActionModal.value = false;
                        await _executeRollover(pos, closePrice, newExpiry, newOpenPrice, fee, split);
                    }
                };

                const adjustFuturesMargin = async () => {
                    const formVal = futuresMarginForm.value;
                    const amt = Number(formVal.amount);
                    if (!validateForm([['marginAmount', amt > 0, '請輸入有效金額']])) return;

                    // v5.9.0: 整段改成一個 Firestore transaction。舊版是「用畫面上的餘額檢查 → 算好新餘額 → 整包覆寫」，
                    // 檢查跟寫入之間隔了好幾個 await，而且覆寫用的是本地快照，兩個裝置同時劃轉會蓋掉對方；
                    // 現在餘額檢查與加減在同一筆交易內完成，並且用 increment 而非覆寫。
                    const uid = user.value.uid;
                    const key = formVal.currency === 'USD' ? 'usd' : 'twd';
                    const isDeposit = formVal.type === 'deposit';
                    const syncCash = !!formVal.syncCash;
                    const inc = firebase.firestore.FieldValue.increment;

                    const marginRef = db.collection('users').doc(uid).collection('portfolio').doc('futures_margin');
                    const cashRef = db.collection('users').doc(uid).collection('portfolio').doc('cash');
                    // 先取 doc ref 再寫入，才能把 id 記在對應的銀行現金紀錄裡（linkedFuturesTxId），
                    // 之後刪除時可以精準對到這一筆，不用再靠「金額+幣別+日期+類型」去猜。
                    const marginTxRef = db.collection('users').doc(uid).collection('futures_transactions').doc();
                    const cashTxRef = db.collection('users').doc(uid).collection('transactions').doc();
                    const today = getLocalDate();

                    try {
                        await db.runTransaction(async (t) => {
                            const marginDoc = await t.get(marginRef);
                            const cashDoc = syncCash ? await t.get(cashRef) : null;
                            const margin = marginDoc.exists ? marginDoc.data() : {};
                            const cash = cashDoc && cashDoc.exists ? cashDoc.data() : {};

                            if (isDeposit) {
                                if (syncCash && (cash[key] || 0) < amt) {
                                    throw new Error(formVal.currency === 'USD' ? '銀行美金活存餘額不足！' : '銀行台幣活存餘額不足！');
                                }
                            } else if ((margin[key] || 0) < amt) {
                                throw new Error(formVal.currency === 'USD' ? '期貨美金保證金餘額不足！' : '期貨台幣保證金餘額不足！');
                            }

                            t.set(marginRef, { [key]: inc(isDeposit ? amt : -amt) }, { merge: true });
                            t.set(marginTxRef, {
                                type: formVal.type,
                                symbol: 'MARGIN',
                                amount: amt,
                                currency: formVal.currency,
                                date: today,
                                note: formVal.note || (isDeposit ? '保證金存入' : '保證金提出'),
                                timestamp: firebase.firestore.FieldValue.serverTimestamp()
                            });

                            if (syncCash) {
                                t.set(cashRef, { [key]: inc(isDeposit ? -amt : amt) }, { merge: true });
                                t.set(cashTxRef, {
                                    type: isDeposit ? 'withdraw' : 'deposit',
                                    symbol: 'CASH',
                                    name: isDeposit ? '轉出至期貨保證金' : '期貨保證金轉回',
                                    shares: 0,
                                    totalAmount: amt,
                                    currency: formVal.currency,
                                    date: today,
                                    linkedFuturesTxId: marginTxRef.id,
                                    memo: formVal.note || '期貨保證金劃轉'
                                });
                            }
                        });
                    } catch (e) {
                        return toastErr(e.message || '保證金調整失敗，請稍後再試');
                    }

                    showFuturesMarginModal.value = false;
                    toastOk('保證金調整成功');
                    setTimeout(saveDailySnapshot, 500);
                };
                // --- 房貸／增貸輔助 ---
                const getLoanName = (loanId) => { const l = loanList.value.find(x => x.id === loanId); return l ? l.name : '未知帳戶'; };
                const getReMortgageTotal = (re) => {
                    const ids = re.mortgageLoanIds || (re.mortgageLoanId ? [re.mortgageLoanId] : []);
                    return ids.reduce((s, id) => {
                        const l = loanList.value.find(x => x.id === id);
                        return s + (l ? (l.balance || 0) : 0);
                    }, 0);
                };
                const getReMortgageLoans = (re) => {
                    const ids = re.mortgageLoanIds || (re.mortgageLoanId ? [re.mortgageLoanId] : []);
                    return ids.map(id => loanList.value.find(x => x.id === id)).filter(Boolean);
                };
                const toggleReMortgageLoan = (loanId) => {
                    const ids = realEstateForm.value.mortgageLoanIds || [];
                    const idx = ids.indexOf(loanId);
                    if (idx === -1) realEstateForm.value.mortgageLoanIds = [...ids, loanId];
                    else realEstateForm.value.mortgageLoanIds = ids.filter(id => id !== loanId);
                };
                // --- 登入與登出 ---
                const login = () => auth.signInWithPopup(new firebase.auth.GoogleAuthProvider()).catch(alert);
                const logout = () => auth.signOut();

                // --- 5. 匯出/匯入/清除 ---

                // v3.9.0: Google Drive 相關
                const driveLoading = ref(false);
                const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
                const PICKER_API_KEY = 'AIzaSyAh94_Z-wA_riNIXmn_btCXbTtaZny1CQg'; // 同 Firebase API Key

                // 取得含 Drive scope 的 Google access token
                const getDriveAccessToken = async () => {
                    const provider = new firebase.auth.GoogleAuthProvider();
                    provider.addScope(DRIVE_SCOPE);
                    const result = await auth.signInWithPopup(provider);
                    return result.credential.accessToken;
                };

                // 載入 gapi (picker)
                const loadGapi = () => new Promise((resolve, reject) => {
                    if (typeof gapi === 'undefined') return reject(new Error('Google API 未載入'));
                    gapi.load('picker', { callback: resolve, onerror: reject });
                });

                // v3.9.0: 備份到 Google Drive
                const exportDataToDrive = async () => {
                    if (!user.value || driveLoading.value) return;
                    driveLoading.value = true;
                    try {
                        const accessToken = await getDriveAccessToken();
                        const uid = user.value.uid;
                        const allStocks = await db.collection('users').doc(uid).collection('stocks').get();
                        const allTrans = await db.collection('users').doc(uid).collection('transactions').get();
                        const allRealized = await db.collection('users').doc(uid).collection('realized_gains').get();
                        const allDividends = await db.collection('users').doc(uid).collection('dividends').get();
                        const allHistory = await db.collection('users').doc(uid).collection('history').orderBy('date').get();
                        const allNotes = await db.collection('users').doc(uid).collection('notes').get();
                        const allLoans = await db.collection('users').doc(uid).collection('loans').get();
                        const allRealEstate = await db.collection('users').doc(uid).collection('real_estate').get();
                        const cashDoc = await db.collection('users').doc(uid).collection('portfolio').doc('cash').get();
                        // v5.x bug fix: 備份原本漏掉期貨與基金，還原時會少這兩塊資料
                        const allFuturesPositions = await db.collection('users').doc(uid).collection('futures_positions').get();
                        const allFuturesTransactions = await db.collection('users').doc(uid).collection('futures_transactions').get();
                        const allFunds = await db.collection('users').doc(uid).collection('funds').get();
                        const futuresMarginDoc = await db.collection('users').doc(uid).collection('portfolio').doc('futures_margin').get();
                        const settingsConfigDoc = await db.collection('users').doc(uid).collection('settings').doc('config').get();
                        const obj = {
                            stocks: allStocks.docs.map(d => ({ id: d.id, ...d.data() })),
                            transactions: allTrans.docs.map(d => ({ id: d.id, ...d.data() })),
                            realized: allRealized.docs.map(d => ({ id: d.id, ...d.data() })),
                            dividends: allDividends.docs.map(d => ({ id: d.id, ...d.data() })),
                            history: allHistory.docs.map(d => d.data()),
                            cash: cashDoc.exists ? cashDoc.data() : { twd: 0, usd: 0, loan: 0 },
                            notes: allNotes.docs.map(d => ({ id: d.id, ...d.data() })),
                            loans: allLoans.docs.map(d => ({ id: d.id, ...d.data() })),
                            real_estate: allRealEstate.docs.map(d => ({ id: d.id, ...d.data() })),
                            futures_positions: allFuturesPositions.docs.map(d => ({ id: d.id, ...d.data() })),
                            futures_transactions: allFuturesTransactions.docs.map(d => ({ id: d.id, ...d.data() })),
                            funds: allFunds.docs.map(d => ({ id: d.id, ...d.data() })),
                            futures_margin: futuresMarginDoc.exists ? futuresMarginDoc.data() : { twd: 0, usd: 0 },
                            futures_fees: normalizeFuturesFeeMap(settingsConfigDoc.exists ? settingsConfigDoc.data().futuresFees : null)
                        };
                        const fileName = `portfolio_BACKUP_${getLocalDate()}.json`;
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

                // v3.9.0: 從 Google Drive 匯入（用 Picker 選檔）
                const importFromDrive = async () => {
                    if (!user.value || driveLoading.value) return;
                    driveLoading.value = true;
                    try {
                        const accessToken = await getDriveAccessToken();
                        await loadGapi();
                        await new Promise((resolve, reject) => {
                            const picker = new google.picker.PickerBuilder()
                                .setOAuthToken(accessToken)
                                .setDeveloperKey(PICKER_API_KEY)
                                .addView(
                                    new google.picker.DocsView()
                                        .setMimeTypes('application/json')
                                        .setQuery('portfolio_BACKUP')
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
                                        if (!confirm(`警告：這將使用備份檔案中的資料更新您的資產紀錄。\n\n若 ID 相同將覆蓋舊資料，ID 不同則新增。\n\n確定要執行還原嗎？`)) {
                                            driveLoading.value = false;
                                            return resolve();
                                        }
                                        loadingTarget.value = 'import';
                                        const uid = user.value.uid;
                                        const batchLimit = 400;
                                        const restoreCol = async (colName, dataArr) => {
                                            if (!dataArr || !Array.isArray(dataArr)) return;
                                            const chunks = [];
                                            for (let i = 0; i < dataArr.length; i += batchLimit) chunks.push(dataArr.slice(i, i + batchLimit));
                                            for (const chunk of chunks) {
                                                const batch = db.batch();
                                                chunk.forEach(item => {
                                                    if (item.id) {
                                                        const { id, ...data } = item;
                                                        batch.set(db.collection('users').doc(uid).collection(colName).doc(id), data, { merge: true });
                                                    }
                                                });
                                                await batch.commit();
                                            }
                                        };
                                        await restoreCol('stocks', json.stocks);
                                        await restoreCol('transactions', json.transactions);
                                        await restoreCol('realized_gains', json.realized);
                                        await restoreCol('dividends', json.dividends);
                                        await restoreCol('notes', json.notes);
                                        await restoreCol('loans', json.loans);
                                        await restoreCol('real_estate', json.real_estate);
                                        await restoreCol('futures_positions', json.futures_positions);
                                        await restoreCol('futures_transactions', json.futures_transactions);
                                        await restoreCol('funds', json.funds);
                                        if (json.history && Array.isArray(json.history)) {
                                            const chunks = [];
                                            for (let i = 0; i < json.history.length; i += batchLimit) chunks.push(json.history.slice(i, i + batchLimit));
                                            for (const chunk of chunks) {
                                                const batch = db.batch();
                                                chunk.forEach(h => { if (h.date) batch.set(db.collection('users').doc(uid).collection('history').doc(h.date), h, { merge: true }); });
                                                await batch.commit();
                                            }
                                        }
                                        if (json.cash) await db.collection('users').doc(uid).collection('portfolio').doc('cash').set(json.cash, { merge: true });
                                        if (json.futures_margin) await db.collection('users').doc(uid).collection('portfolio').doc('futures_margin').set(json.futures_margin, { merge: true });
                                        if (json.futures_fees && typeof json.futures_fees === 'object') await db.collection('users').doc(uid).collection('settings').doc('config').set({ futuresFees: normalizeFuturesFeeMap(json.futures_fees) }, { merge: true });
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

                // --- 本機檔案匯出／匯入與資料清除 ---
                const exportData = async () => { if (!user.value) return; const uid = user.value.uid; const allStocks = await db.collection('users').doc(uid).collection('stocks').get(); const allTrans = await db.collection('users').doc(uid).collection('transactions').get(); const allRealized = await db.collection('users').doc(uid).collection('realized_gains').get(); const allDividends = await db.collection('users').doc(uid).collection('dividends').get(); const allHistory = await db.collection('users').doc(uid).collection('history').orderBy('date').get(); const allNotes = await db.collection('users').doc(uid).collection('notes').get(); const allLoans = await db.collection('users').doc(uid).collection('loans').get(); const allRealEstate = await db.collection('users').doc(uid).collection('real_estate').get(); const cashDoc = await db.collection('users').doc(uid).collection('portfolio').doc('cash').get(); const allFuturesPositions = await db.collection('users').doc(uid).collection('futures_positions').get(); const allFuturesTransactions = await db.collection('users').doc(uid).collection('futures_transactions').get(); const allFunds = await db.collection('users').doc(uid).collection('funds').get(); const futuresMarginDoc = await db.collection('users').doc(uid).collection('portfolio').doc('futures_margin').get(); const settingsConfigDoc = await db.collection('users').doc(uid).collection('settings').doc('config').get(); const obj = { stocks: allStocks.docs.map(d => ({ id: d.id, ...d.data() })), transactions: allTrans.docs.map(d => ({ id: d.id, ...d.data() })), realized: allRealized.docs.map(d => ({ id: d.id, ...d.data() })), dividends: allDividends.docs.map(d => ({ id: d.id, ...d.data() })), history: allHistory.docs.map(d => d.data()), cash: cashDoc.exists ? cashDoc.data() : { twd: 0, usd: 0, loan: 0 }, notes: allNotes.docs.map(d => ({ id: d.id, ...d.data() })), loans: allLoans.docs.map(d => ({ id: d.id, ...d.data() })), real_estate: allRealEstate.docs.map(d => ({ id: d.id, ...d.data() })), futures_positions: allFuturesPositions.docs.map(d => ({ id: d.id, ...d.data() })), futures_transactions: allFuturesTransactions.docs.map(d => ({ id: d.id, ...d.data() })), funds: allFunds.docs.map(d => ({ id: d.id, ...d.data() })), futures_margin: futuresMarginDoc.exists ? futuresMarginDoc.data() : { twd: 0, usd: 0 }, futures_fees: normalizeFuturesFeeMap(settingsConfigDoc.exists ? settingsConfigDoc.data().futuresFees : null) }; const a = document.createElement('a'); a.href = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(obj, null, 2)); a.download = `portfolio_FULL_BACKUP_${getLocalDate()}.json`; document.body.appendChild(a); a.click(); a.remove(); await markBackupDone(); };

                const exportSimplifiedPortfolio = () => {
                    if (!user.value) return;
                    if (typeof XLSX === 'undefined') {
                        toastErr('Excel 元件載入失敗，請檢查網路連線');
                        return;
                    }
                    const twHoldings = twStockList.value.filter(s => s.shares > 0);
                    const usHoldings = usStockList.value.filter(s => s.shares > 0);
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
                    XLSX.utils.book_append_sheet(wb, ws, "持股清單 Portfolio");
                    XLSX.writeFile(wb, `Portfolio_Simplified_${getLocalDate()}.xlsx`);
                };

                const exportToExcel = async () => { if (!user.value) return; if (typeof XLSX === 'undefined') { toastErr('Excel 元件載入失敗，請檢查網路連線'); return; } const uid = user.value.uid; const wb = XLSX.utils.book_new(); const summaryData = [['項目', '金額 (TWD)', '金額 (USD)'], ['總淨資產 (Net Worth)', grandTotalValue.value, grandTotalValue.value / exchangeRate.value], ['台股部位', twStats.value.value, twStats.value.value / exchangeRate.value], ['美股部位', usStats.value.value * exchangeRate.value, usStats.value.value], ['台幣現金', cashData.value.twd, cashData.value.twd / exchangeRate.value], ['美金現金', cashData.value.usd * exchangeRate.value, cashData.value.usd], ['總負債 (Loans)', totalLoanBalance.value, totalLoanBalance.value / exchangeRate.value], ['未實現損益', grandTotalPnL.value, grandTotalPnL.value / exchangeRate.value], ['匯率 (USD/TWD)', exchangeRate.value, '']]; XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summaryData), "總覽 Summary"); const sSnap = await db.collection('users').doc(uid).collection('stocks').get(); const stockData = sSnap.docs.map(d => d.data()).map(s => ({ 代號: s.symbol, 名稱: s.name, 幣別: s.currency, 股數: s.shares, 平均成本: s.avgCost, 現價: s.currentPrice, 市值: s.shares * s.currentPrice, 損益: (s.currentPrice - s.avgCost) * s.shares })); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(stockData), "庫存 Stocks"); const tSnap = await db.collection('users').doc(uid).collection('transactions').orderBy('date', 'desc').get(); const txData = tSnap.docs.map(d => d.data()); const wsTrans = XLSX.utils.json_to_sheet(txData.map(t => ({ 日期: t.date, 類別: getTypeName(t.type), 代號: t.symbol, 名稱: t.name, 股數: t.shares, 總金額: t.totalAmount, 幣別: t.currency, 備註: t.memo || '' }))); XLSX.utils.book_append_sheet(wb, wsTrans, "交易紀錄 Transactions"); const hSnap = await db.collection('users').doc(uid).collection('history').orderBy('date', 'desc').get(); const histData = hSnap.docs.map(d => d.data()); const wsHist = XLSX.utils.json_to_sheet(histData.map(h => ({ 日期: h.date, 淨資產: h.totalVal, 總資產: (h.totalVal || 0) + (h.loan || 0), 負債: h.loan, 台股: h.twVal, 美股USD: h.usVal, 台幣現金: h.twCash || 0, 美金現金: h.usCash || 0 }))); XLSX.utils.book_append_sheet(wb, wsHist, "歷史淨值 History"); const rSnap = await db.collection('users').doc(uid).collection('realized_gains').orderBy('date', 'desc').get(); const realData = rSnap.docs.map(d => d.data()); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(realData), "已實現損益 Realized"); const dSnap = await db.collection('users').doc(uid).collection('dividends').orderBy('date', 'desc').get(); const divData = dSnap.docs.map(d => d.data()); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(divData), "股息 Dividends"); const lSnap = await db.collection('users').doc(uid).collection('loans').get(); const loanData = lSnap.docs.map(d => d.data()); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(loanData), "借款 Loans"); const nSnap = await db.collection('users').doc(uid).collection('notes').get(); const noteData = nSnap.docs.map(d => d.data()); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(noteData), "筆記 Notes"); const reSnap = await db.collection('users').doc(uid).collection('real_estate').get(); const reData = reSnap.docs.map(d => d.data()); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(reData), "不動產 RealEstate"); XLSX.writeFile(wb, `Portfolio_FULL_Export_${getLocalDate()}.xlsx`); };

                const triggerImport = () => { fileInput.value.click(); };

                const handleImport = async (event) => { const file = event.target.files[0]; if (!file) return; const reader = new FileReader(); reader.onload = async (e) => { try { const json = JSON.parse(e.target.result); if (!confirm(`警告：這將使用備份檔案中的資料更新您的資產紀錄。\n\n若 ID 相同將覆蓋舊資料，ID 不同則新增。\n\n確定要執行還原嗎？`)) { event.target.value = ''; return; } loadingTarget.value = 'import'; const uid = user.value.uid; const batchLimit = 400; const restoreCollection = async (colName, dataArr) => { if (!dataArr || !Array.isArray(dataArr)) return; const chunks = []; for (let i = 0; i < dataArr.length; i += batchLimit) { chunks.push(dataArr.slice(i, i + batchLimit)); } for (const chunk of chunks) { const batch = db.batch(); chunk.forEach(item => { if (item.id) { const docRef = db.collection('users').doc(uid).collection(colName).doc(item.id); const { id, ...data } = item; batch.set(docRef, data, { merge: true }); } }); await batch.commit(); } }; await restoreCollection('stocks', json.stocks); await restoreCollection('transactions', json.transactions); await restoreCollection('realized_gains', json.realized); await restoreCollection('dividends', json.dividends); await restoreCollection('notes', json.notes); await restoreCollection('loans', json.loans); await restoreCollection('real_estate', json.real_estate); await restoreCollection('futures_positions', json.futures_positions); await restoreCollection('futures_transactions', json.futures_transactions); await restoreCollection('funds', json.funds); if (json.history && Array.isArray(json.history)) { const chunks = []; for (let i = 0; i < json.history.length; i += batchLimit) { chunks.push(json.history.slice(i, i + batchLimit)); } for (const chunk of chunks) { const batch = db.batch(); chunk.forEach(h => { if (h.date) { const docRef = db.collection('users').doc(uid).collection('history').doc(h.date); batch.set(docRef, h, { merge: true }); } }); await batch.commit(); } } if (json.cash) { await db.collection('users').doc(uid).collection('portfolio').doc('cash').set(json.cash, { merge: true }); } if (json.futures_margin) { await db.collection('users').doc(uid).collection('portfolio').doc('futures_margin').set(json.futures_margin, { merge: true }); } if (json.futures_fees && typeof json.futures_fees === 'object') { await db.collection('users').doc(uid).collection('settings').doc('config').set({ futuresFees: normalizeFuturesFeeMap(json.futures_fees) }, { merge: true }); } alert('還原成功！頁面將重新整理。'); location.reload(); } catch (err) { console.error(err); toastErr('還原失敗：檔案格式錯誤或網路問題'); loadingTarget.value = null; } }; reader.readAsText(file); };

                const clearAllUserData = async () => {
                    if (!user.value) return;
                    if (!confirm('⚠️ 嚴重警告\n\n您確定要「永久刪除」此帳號下的所有資產資料嗎？\n\n此操作將清空：\n- 所有庫存與交易紀錄\n- 歷史淨值與股息\n- 筆記與借款設定\n\n資料一旦刪除將「無法復原」！')) return;
                    const input = prompt('請輸入 "DELETE" (全大寫) 以確認刪除操作：');
                    if (input !== 'DELETE') return alert('驗證碼錯誤，已取消刪除。');
                    isLoading.value = true;
                    const uid = user.value.uid;
                    // v5.x bug fix: 原本漏了 real_estate/futures_positions/futures_transactions/funds，
                    // 導致「清除所有資料」跳出成功訊息後，房地產、期貨、基金其實還留著
                    const collections = ['stocks', 'transactions', 'realized_gains', 'dividends', 'history', 'notes', 'loans', 'real_estate', 'futures_positions', 'futures_transactions', 'funds'];
                    try {
                        for (const colName of collections) {
                            const snapshot = await db.collection('users').doc(uid).collection(colName).get();
                            if (snapshot.empty) continue;
                            const batchLimit = 400;
                            const chunks = [];
                            const docs = snapshot.docs;
                            for (let i = 0; i < docs.length; i += batchLimit) { chunks.push(docs.slice(i, i + batchLimit)); }
                            for (const chunk of chunks) { const batch = db.batch(); chunk.forEach(doc => batch.delete(doc.ref)); await batch.commit(); }
                        }
                        await db.collection('users').doc(uid).collection('portfolio').doc('cash').delete();
                        await db.collection('users').doc(uid).collection('portfolio').doc('futures_margin').delete();
                        await db.collection('users').doc(uid).collection('settings').doc('config').set({ futuresFees: firebase.firestore.FieldValue.delete() }, { merge: true });
                        alert('所有資料已成功清除，系統將自動登出。');
                        logout();
                    } catch (err) { console.error(err); toastErr('刪除失敗，請稍後再試：' + err.message); } finally { isLoading.value = false; }
                };

                // --- 6. 歷史紀錄：查詢、編輯與批次補登 ---
                const fetchRealizedGains = async () => { if (!user.value) return; sectionLoading.value = true; try { const snap = await db.collection('users').doc(user.value.uid).collection('realized_gains').where('date', '>=', realizedStartDate.value).where('date', '<=', realizedEndDate.value).orderBy('date', 'desc').get(); realizedGains.value = snap.docs.map(d => ({ id: d.id, ...d.data() })); } finally { sectionLoading.value = false; } };
                const fetchDividends = async () => { if (!user.value) return; sectionLoading.value = true; try { const snap = await db.collection('users').doc(user.value.uid).collection('dividends').where('date', '>=', divStartDate.value).where('date', '<=', divEndDate.value).orderBy('date', 'desc').get(); dividendRecords.value = snap.docs.map(d => ({ id: d.id, ...d.data() })); } finally { sectionLoading.value = false; } };
                const fetchTransactions = async () => {
                    if (!user.value) return;
                    sectionLoading.value = true;
                    try {
                        const snap = await db.collection('users').doc(user.value.uid).collection('transactions').where('date', '>=', transStartDate.value).where('date', '<=', transEndDate.value).orderBy('date', 'desc').get();
                        transactionHistory.value = snap.docs.map(d => ({ id: d.id, ...d.data() }));
                    } finally {
                        sectionLoading.value = false;
                    }

                };

                const openHistoryModal = async () => { 
                    if (!user.value) return; 
                    showHistoryModal.value = true;
                    try {
                        const start = `${historyFilterYear.value}-01-01`; 
                        const end = `${historyFilterYear.value}-12-31`; 
                        const snap = await db.collection('users').doc(user.value.uid).collection('history').where('date', '>=', start).where('date', '<=', end).orderBy('date', 'desc').get(); 
                        historyRecords.value = snap.docs.map(d => ({ id: d.id, ...d.data() })); 
                    } catch(err) {
                        console.error('History fetch error:', err);
                        toastErr('載入歷史資料失敗：' + err.message);
                    }
                };
                const deleteHistoryRecord = async (date) => { if (!confirm(`確定要刪除 ${date} 的歷史紀錄嗎？`)) return; await db.collection('users').doc(user.value.uid).collection('history').doc(date).delete(); await openHistoryModal(); drawChart(); };
                const openHistoryEditModal = (rec) => { historyEditForm.value = { date: rec.date, twVal: rec.twVal || 0, usVal: rec.usVal || 0, twCash: rec.twCash || 0, usCash: rec.usCash || 0, loan: rec.loan || 0, realestate: rec.realestate || rec.realEstateVal || 0, futures: rec.futures || 0, funds: rec.funds || 0 }; showHistoryEditModalVisible.value = true; };
                // v5.20.0: 補上 futures 與 funds。舊版漏掉這兩項，只要編輯任何一天的歷史紀錄，
                // 當天的期貨權益與基金現值就會從淨資產裡消失，起始點被低估、後續績效被高估。
                const calculateHistoryNetWorth = () => {
                    const f = historyEditForm.value;
                    const asset = (f.twVal || 0) + (f.twCash || 0)
                        + ((f.usVal || 0) + (f.usCash || 0)) * exchangeRate.value
                        + (f.realestate || 0) + (f.futures || 0) + (f.funds || 0);
                    return asset - (f.loan || 0);
                };
                const saveHistoryRecord = async () => {
                    if (!user.value) return;
                    const f = historyEditForm.value;
                    await db.collection('users').doc(user.value.uid).collection('history').doc(f.date).update({
                        twVal: f.twVal, usVal: f.usVal, twCash: f.twCash, usCash: f.usCash,
                        loan: f.loan, realestate: f.realestate, futures: f.futures, funds: f.funds,
                        totalVal: calculateHistoryNetWorth()
                    });
                    showHistoryEditModalVisible.value = false;
                    await openHistoryModal();
                    drawChart();
                };

                // v5.20.0: 批次修正一段期間的歷史紀錄。
                // 早期房地產與房貸的處理方式與現在不同，逐日手改不切實際；
                // 這裡只套用「使用者自己指定的值」，不做任何推算，並同步重算該日 totalVal。
                const openBulkHistoryModal = () => {
                    const y = new Date().getFullYear();
                    bulkHistoryForm.value = {
                        start: `${y}-01-01`, end: getLocalDate(),
                        fields: { realestate: false, loan: false, futures: false, funds: false },
                        values: { realestate: 0, loan: 0, futures: 0, funds: 0 }
                    };
                    showBulkHistoryModal.value = true;
                };

                const applyBulkHistory = async () => {
                    if (!user.value) return;
                    const b = bulkHistoryForm.value;
                    const chosen = Object.keys(b.fields).filter(k => b.fields[k]);
                    if (!validateForm([
                        ['bulkStart', !!b.start, '請選擇開始日期'],
                        ['bulkEnd', !!b.end && b.end >= b.start, '結束日期需晚於開始日期'],
                        ['bulkFields', chosen.length > 0, '請至少勾選一個要修正的欄位']
                    ])) return;

                    bulkHistoryBusy.value = true;
                    try {
                        const col = db.collection('users').doc(user.value.uid).collection('history');
                        const snap = await col.where('date', '>=', b.start).where('date', '<=', b.end).get();
                        if (snap.empty) { showToast('這段期間沒有歷史紀錄', 'info'); return; }
                        if (!confirm(`即將修改 ${snap.size} 天的紀錄，套用欄位：${chosen.join('、')}。\n\n每天的淨資產會依新數值重算。此操作無法復原，確定嗎？`)) return;

                        let done = 0;
                        const docs = snap.docs;
                        for (let i = 0; i < docs.length; i += 400) {
                            const batch = db.batch();
                            for (const doc of docs.slice(i, i + 400)) {
                                const d = doc.data();
                                const merged = { ...d };
                                for (const k of chosen) merged[k] = Number(b.values[k]) || 0;
                                // 用該日自己的匯率重算，沒有就退回目前匯率
                                const r = merged.rate > 0 ? merged.rate : exchangeRate.value;
                                const asset = (merged.twVal || 0) + (merged.twCash || 0)
                                    + ((merged.usVal || 0) + (merged.usCash || 0)) * r
                                    + (merged.realestate || 0) + (merged.futures || 0) + (merged.funds || 0);
                                const payload = { totalVal: asset - (merged.loan || 0) };
                                for (const k of chosen) payload[k] = merged[k];
                                batch.update(doc.ref, payload);
                                done++;
                            }
                            await batch.commit();
                        }
                        showBulkHistoryModal.value = false;
                        toastOk(`已修正 ${done} 天的歷史紀錄`);
                        await openHistoryModal();
                        drawChart();
                    } catch (e) {
                        toastErr('批次修正失敗：' + e.message);
                    } finally {
                        bulkHistoryBusy.value = false;
                    }
                };
                // --- 7. 貸款帳戶與備註 CRUD ---
                const openLoanMgrModal = () => { clearFormErrors(); showLoanMgrModal.value = true; loanForm.value = { id: null, name: '', balance: 0, type: 'other', isInvestmentUse: false, monthlyPayment: 0, interestRate: 0, note: '' }; };
                const editLoanAccount = (l) => { clearFormErrors(); loanForm.value = { type: 'other', isInvestmentUse: false, monthlyPayment: 0, interestRate: 0, note: '', ...l }; };
                const saveLoanAccount = async () => { if (!user.value) return; if (!validateForm([['loanName', !!loanForm.value.name, '請輸入名稱']])) return; const data = { name: loanForm.value.name, balance: loanForm.value.balance || 0, currency: 'TWD', type: loanForm.value.type || 'other', isInvestmentUse: !!loanForm.value.isInvestmentUse, monthlyPayment: loanForm.value.monthlyPayment || 0, interestRate: Number(loanForm.value.interestRate) || 0, note: loanForm.value.note || '' }; if (loanForm.value.id) await db.collection('users').doc(user.value.uid).collection('loans').doc(loanForm.value.id).update(data); else await db.collection('users').doc(user.value.uid).collection('loans').add(data); loanForm.value = { id: null, name: '', balance: 0, type: 'other', isInvestmentUse: false, monthlyPayment: 0, interestRate: 0, note: '' }; };
                const deleteLoanAccount = async (l) => { if (!confirm(`確定刪除 ${l.name}？(這不會影響已發生的交易紀錄)`)) return; await db.collection('users').doc(user.value.uid).collection('loans').doc(l.id).delete(); };
                // Inline 新增帳戶（從到 Modal 內創建，建完自動選中）
                const saveInlineLoanAccount = async () => {
                    if (!user.value || !inlineLoanName.value) return;
                    const data = { name: inlineLoanName.value.trim(), balance: 0, currency: 'TWD', type: 'other', isInvestmentUse: false };
                    const docRef = await db.collection('users').doc(user.value.uid).collection('loans').add(data);
                    // 建完自動選中此帳戶
                    transForm.value.loanId = docRef.id;
                    inlineLoanName.value = '';
                    inlineNewLoan.value = false;
                };
                const openNoteModal = (note) => { if (note) { noteForm.value = { ...note }; } else { noteForm.value = { id: null, title: '', date: getLocalDate(), content: '' }; } clearFormErrors(); showNoteModalVisible.value = true; };
                const closeNoteModal = () => showNoteModalVisible.value = false;
                const saveNote = async () => { if (!user.value) return; if (!validateForm([['noteTitle', !!noteForm.value.title, '請輸入標題']])) return; const data = { title: noteForm.value.title, date: noteForm.value.date || getLocalDate(), content: noteForm.value.content || '', timestamp: firebase.firestore.FieldValue.serverTimestamp() }; if (noteForm.value.id) { await db.collection('users').doc(user.value.uid).collection('notes').doc(noteForm.value.id).update(data); } else { await db.collection('users').doc(user.value.uid).collection('notes').add(data); } closeNoteModal(); };
                const deleteNote = async (id) => { if (!confirm('確定刪除此筆記？')) return; await db.collection('users').doc(user.value.uid).collection('notes').doc(id).delete(); };
                // --- 8. 交易修改與刪除（含刪除後的持股還原）---
                // v3.6.0: 交易編輯（僅允許修改日期、備註等非金融欄位）
                const openEditTxModal = (tx) => {
                    editTxForm.value = { id: tx.id, date: tx.date, name: tx.name || '', memo: tx.memo || '' };
                    showEditTxModal.value = true;
                };
                const saveEditTx = async () => {
                    if (!user.value || !editTxForm.value.id) return;
                    await db.collection('users').doc(user.value.uid).collection('transactions').doc(editTxForm.value.id).update({
                        date: editTxForm.value.date,
                        name: editTxForm.value.name,
                        memo: editTxForm.value.memo,
                    });
                    showEditTxModal.value = false;
                    if (activeSection.value === 'transactions') fetchTransactions();
                };
                const deleteTransaction = (tx) => { pendingDeleteTx.value = tx; showDeleteModal.value = true; };

                // v5.9.0: 用交易當下記錄的 sharesBefore / avgCostBefore 精準還原庫存。
                // 舊版買入是拿現有庫存反推平均成本，賣出則根本還原不了（只能跳訊息請使用者自己改）；
                // 期貨那邊早就有 oldPositionSnapshot 這套做法，股票這邊比照辦理。
                const restoreStockState = async (tx) => {
                    const col = db.collection('users').doc(user.value.uid).collection('stocks');
                    let docId = tx.stockDocId || null;
                    if (docId) {
                        const snap = await col.doc(docId).get();
                        if (!snap.exists) docId = null;
                    }
                    if (!docId) {
                        const local = stocks.value.find(s => s.symbol === tx.symbol);
                        docId = local ? local.id : null;
                    }
                    // 這檔庫存本來就是這筆買進才建立的，還原等於整筆撤銷，直接刪掉
                    if (tx.createdStock && !(tx.sharesBefore > 0)) {
                        if (docId) await col.doc(docId).delete();
                        return;
                    }
                    const payload = { shares: tx.sharesBefore || 0, avgCost: tx.avgCostBefore || 0 };
                    if (docId) await col.doc(docId).update(payload);
                    else await col.add({ symbol: tx.symbol, name: tx.name || tx.symbol, currency: tx.currency || 'TWD', marketType: tx.currency === 'USD' ? 'us' : '', currentPrice: 0, previousClose: 0, dividends: 0, ...payload });
                };

                const executeDelete = async (revertCash) => {
                    showDeleteModal.value = false;
                    const tx = pendingDeleteTx.value;
                    if (!tx) return;
                    const uid = user.value.uid;
                    const inc = firebase.firestore.FieldValue.increment;
                    const marginRef = db.collection('users').doc(uid).collection('portfolio').doc('futures_margin');
                    const isFuturesTransfer = tx.symbol === 'CASH' && `${tx.name || ''}${tx.memo || ''}`.includes('期貨保證金');
                    const key = tx.currency === 'USD' ? 'usd' : 'twd';
                    const amount = Math.abs(tx.totalAmount || 0);
                    // 有 sharesBefore 才是 v5.9.0 之後寫入的交易，舊資料只能走原本的推算邏輯
                    const hasSnapshot = tx.sharesBefore !== undefined && tx.sharesBefore !== null;

                    // v5.9.0: 「寫回交易前狀態」只有在這筆是該檔最後一次異動時才正確。
                    // 若之後還有買賣，直接還原會把後面那些交易的效果一起抹掉，先問過使用者。
                    if (revertCash && hasSnapshot && (tx.type === 'buy' || tx.type === 'sell')) {
                        const live = stocks.value.find(s => s.id === tx.stockDocId) || stocks.value.find(s => s.symbol === tx.symbol);
                        const expectedAfter = tx.type === 'buy' ? (tx.sharesBefore + (tx.shares || 0)) : (tx.sharesBefore - (tx.shares || 0));
                        if (Math.abs((live ? (live.shares || 0) : 0) - expectedAfter) > 1e-6) {
                            const ok = confirm(`「${tx.symbol}」在這筆交易之後還有其他買賣紀錄。\n\n還原會把庫存直接寫回這筆交易前的狀態（${tx.sharesBefore} 股），之後那些交易的效果會被一起抹掉。\n\n建議先從最新的紀錄開始刪除。確定仍要繼續嗎？`);
                            if (!ok) { pendingDeleteTx.value = null; return; }
                        }
                    }

                    if (revertCash) {
                        if (tx.type === 'deposit') {
                            await updateCash(tx.currency, -amount, 0);
                            if (isFuturesTransfer) await marginRef.set({ [key]: inc(amount) }, { merge: true });
                        } else if (tx.type === 'withdraw') {
                            await updateCash(tx.currency, amount, 0);
                            if (isFuturesTransfer) await marginRef.set({ [key]: inc(-amount) }, { merge: true });
                        } else if (tx.type === 'borrow') {
                            if (tx.loanId) await updateLoanBalance(tx.loanId, -amount);
                            else alert('此為舊版借款紀錄，請手動調整對應帳戶餘額。');
                            if (tx.cashSynced === true) await updateCash(tx.currency || 'TWD', -amount, 0);
                        } else if (tx.type === 'repay') {
                            if (tx.loanId) await updateLoanBalance(tx.loanId, amount);
                            if (tx.cashSynced === true) await updateCash(tx.currency || 'TWD', amount, 0);
                        } else if (tx.type === 'dividend') {
                            await updateCash(tx.currency, -amount, 0);
                            const stock = stocks.value.find(s => s.symbol === tx.symbol);
                            if (stock) await db.collection('users').doc(uid).collection('stocks').doc(stock.id).update({ dividends: Math.max(0, (stock.dividends || 0) - amount) });
                            // v5.9.0: 新資料直接用 dividendId 對應；舊資料才退回用「代號+日期+金額」去猜（同天同金額會刪錯）
                            const divCol = db.collection('users').doc(uid).collection('dividends');
                            if (tx.dividendId) {
                                await divCol.doc(tx.dividendId).delete();
                            } else {
                                const divQuery = await divCol.where('symbol', '==', tx.symbol).where('date', '==', tx.date).where('amount', '==', tx.totalAmount).get();
                                if (!divQuery.empty) await divCol.doc(divQuery.docs[0].id).delete();
                            }
                        } else if (tx.type === 'buy') {
                            await updateCash(tx.currency, amount, 0);
                            if (hasSnapshot) {
                                await restoreStockState(tx);
                            } else {
                                // 舊資料：沒有交易前快照，只能從現有庫存反推
                                const stock = stocks.value.find(s => s.symbol === tx.symbol);
                                if (stock) {
                                    const ns = stock.shares - tx.shares;
                                    if (ns <= 0) {
                                        await db.collection('users').doc(uid).collection('stocks').doc(stock.id).delete();
                                    } else {
                                        const remainingValue = (stock.shares * stock.avgCost) - tx.totalAmount;
                                        const na = remainingValue > 0 ? remainingValue / ns : 0;
                                        await db.collection('users').doc(uid).collection('stocks').doc(stock.id).update({ shares: ns, avgCost: na });
                                    }
                                }
                            }
                        } else if (tx.type === 'sell') {
                            await updateCash(tx.currency, -amount, 0);
                            if (tx.realizedGainsId) {
                                await db.collection('users').doc(uid).collection('realized_gains').doc(tx.realizedGainsId).delete()
                                    .catch(e => console.warn('[刪除賣出] 對應的已實現損益紀錄可能已被刪除', e));
                            }
                            if (hasSnapshot) await restoreStockState(tx);
                            else alert('系統提示：已將您的賣出金額從現金中扣除。但這是舊版紀錄，系統無法追蹤原本的股數與成本，請手動至「已實現損益」與「庫存」調整對應數字，以確保資料正確。');
                        } else if (tx.type === 'fund_buy') {
                            if (tx.cashSynced === true && amount > 0) {
                                await updateCash(tx.currency || 'TWD', amount, 0);
                            }
                            if (tx.fundDocId) {
                                const fundRef = db.collection('users').doc(uid).collection('funds').doc(tx.fundDocId);
                                const fundSnap = await fundRef.get();
                                if (fundSnap.exists) {
                                    const fd = fundSnap.data() || {};
                                    const newCost = Math.max(0, Number(((Number(fd.costBasis) || 0) - amount).toFixed(2)));
                                    const newUnits = Math.max(0, Number(((Number(fd.units) || 0) - (Number(tx.shares) || 0)).toFixed(4)));
                                    const fundNav = Number(fd.nav) || 0;
                                    const newVal = (fundNav > 0 && newUnits > 0)
                                        ? calcFundMarketValue(newUnits, fundNav, fd.currency || tx.currency || 'TWD')
                                        : Math.max(0, Number(((Number(fd.currentValue) || 0) - amount).toFixed(2)));
                                    await fundRef.update({
                                        costBasis: newCost,
                                        units: newUnits,
                                        currentValue: newVal,
                                        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                                    });
                                }
                            }
                        }
                    }

                    await db.collection('users').doc(uid).collection('transactions').doc(tx.id).delete();
                    fetchTransactions();
                    setTimeout(async () => {
                        await saveDailySnapshot();
                        if (activeSection.value === 'transactions') fetchTransactions();
                        if (activeSection.value === 'realized') fetchRealizedGains();
                        if (activeSection.value === 'overview' || activeSection.value === '') drawChart();
                    }, 500);
                    pendingDeleteTx.value = null;
                };

                const deleteDividend = async (rec) => { if (!confirm('刪除股息？(現金將自動扣回)')) return; const stock = stocks.value.find(s => s.symbol === rec.symbol); if (stock) { await db.collection('users').doc(user.value.uid).collection('stocks').doc(stock.id).update({ dividends: Math.max(0, (stock.dividends || 0) - rec.amount) }); } await updateCash(rec.currency, -rec.amount, 0); await db.collection('users').doc(user.value.uid).collection('dividends').doc(rec.id).delete(); fetchDividends(); setTimeout(async () => { await saveDailySnapshot(); if (activeSection.value === 'overview' || activeSection.value === '') drawChart(); }, 500); };
                const deleteRealized = async (id) => { if (!confirm('刪除？')) return; await db.collection('users').doc(user.value.uid).collection('realized_gains').doc(id).delete(); fetchRealizedGains(); };
                // --- 9. 每日快照、現金與貸款餘額 ---
                const saveDailySnapshot = async () => { if (!user.value) return;
                    // v5.9.0: 匯率還沒確認過（線上 API 失敗，本機與雲端也都沒有上次的值）時，美股與美金會用寫死的
                    // 保底匯率計價。這種數字一旦寫進 history 就會永久留在走勢圖上，寧可這天不記錄。
                    if (!exchangeRateConfirmed.value) { console.warn('[快照] 匯率尚未確認，略過今日快照以免污染歷史資料'); return; }
                    // v6.2.2: 啟用即時報價時以 Firestore 乾淨基底價計算快照，絕不寫入 RTDB 即時或過期價。
                    const snapPortfolio = (liveQuotesEnabled.value && _stockBasePrices.size > 0)
                        ? computePortfolio({
                            twStocks: twStockList.value.map(s => { const b = _stockBasePrices.get(s.id); return b ? { ...s, currentPrice: b.currentPrice, previousClose: b.previousClose } : s; }),
                            usStocks: usStockList.value.map(s => { const b = _stockBasePrices.get(s.id); return b ? { ...s, currentPrice: b.currentPrice, previousClose: b.previousClose } : s; }),
                            cash: cashData.value,
                            loans: loanList.value,
                            realEstate: realEstateList.value,
                            funds: mutualFundList.value,
                            futuresPositions: futuresPositions.value.map(p => { const b = _futuresBasePrices.get(p.id); return b ? { ...p, currentPrice: b.currentPrice, previousClose: b.previousClose } : p; }),
                            futuresMargin: futuresMargin.value,
                            rate: exchangeRate.value
                        })
                        : portfolio.value;
                    const todayStr = getLocalDate(); const historyRef = db.collection('users').doc(user.value.uid).collection('history').doc(todayStr); const currentHour = new Date().getHours(); const snapshot = { date: todayStr, timestamp: firebase.firestore.FieldValue.serverTimestamp(), savedHour: currentHour, totalVal: snapPortfolio.grandTotalValue, twVal: snapPortfolio.twStats.value, usVal: snapPortfolio.usStats.value, twCash: cashData.value.twd || 0, usCash: cashData.value.usd || 0, loan: snapPortfolio.totalLoan, totalPnL: snapPortfolio.grandTotalPnL, twPnL: snapPortfolio.twStats.pnl, usPnL: snapPortfolio.usStats.pnl, realestate: snapPortfolio.realEstateValue, leverage: snapPortfolio.leverageRatio, exposure: snapPortfolio.exposureRatio, funds: snapPortfolio.fundsValue, futures: snapPortfolio.futuresEquity,
                        // v5.9.0: 存下當日匯率，歷史圖表才能用「當時的匯率」換算美股，而不是拿今天的匯率去改寫過去。
                        rate: exchangeRate.value }; if (currentHour >= 21) { const doc = await historyRef.get(); if (doc.exists) { const existingSavedHour = doc.data().savedHour; if (existingSavedHour !== undefined && existingSavedHour < 21 && doc.data().totalVal > 0) { return; } } } await historyRef.set(snapshot, { merge: true }); };

                const updateCash = async (currency, amount, loanAmount = 0) => {
                    if (!user.value) return;
                    const ref = db.collection('users').doc(user.value.uid).collection('portfolio').doc('cash');
                    await db.runTransaction(async (transaction) => {
                        const doc = await transaction.get(ref);
                        let current = doc.exists ? doc.data() : { twd: 0, usd: 0, loan: 0 };
                        let newTwd = current.twd || 0;
                        let newUsd = current.usd || 0;
                        if (currency === 'TWD') newTwd += amount;
                        else newUsd += amount;
                        if (!doc.exists) {
                            transaction.set(ref, { twd: newTwd, usd: newUsd, loan: 0 });
                        } else {
                            transaction.update(ref, { twd: newTwd, usd: newUsd });
                        }
                        // 樂觀更新本地狀態
                        cashData.value.twd = newTwd;
                        cashData.value.usd = newUsd;
                    });
                };
                // v5.9.0: 原本是 get 完再 update，兩個裝置（或兩個分頁）同時操作會蓋掉彼此的結果，改用原子加減。
                const updateLoanBalance = async (loanId, amount) => {
                    if (!user.value || !loanId) return;
                    await db.collection('users').doc(user.value.uid).collection('loans').doc(loanId)
                        .update({ balance: firebase.firestore.FieldValue.increment(amount) });
                };
                const fetchPreviousDayData = async (uid) => { const todayStr = getLocalDate(); const snap = await db.collection('users').doc(uid).collection('history').orderBy('date', 'desc').limit(2).get(); if (snap.empty) return; const docs = snap.docs.map(d => d.data()); latestSnapshotDate.value = docs[0].date || ''; if (docs[0].date !== todayStr) prevDayData.value = docs[0]; else if (docs.length > 1) prevDayData.value = docs[1]; };

                // v5.28.0: 每日快照是 GitHub Actions 在背景跑的，壞掉時使用者不會知道 ——
                // 實測曾因為測試關卡的時區 bug 連續兩個交易日沒有寫入，走勢圖只是少了兩個點，
                // 完全看不出來。這裡直接把「最後一次快照距今幾個交易日」算出來，超過就提示。
                // v5.29.4: 排程改為每天都跑之後，改數日曆天。
                // 先前數「交易日」是為了避免週末誤報，但那也代表週末兩天都漏跑時
                // 會被算成 0 天而完全不提醒 —— 現在週末本來就該有快照，不能再忽略。
                // 門檻放到 3 天：GitHub 排程本身就不準（實測曾延遲數小時到隔天），
                // 偶爾漏跑一次不該跳警告，連續兩天以上沒寫入才是真的有問題。
                const daysSinceSnapshot = (yyyymmdd) => {
                    if (!/^\d{4}-\d{2}-\d{2}$/.test(yyyymmdd || '')) return null;
                    const from = new Date(yyyymmdd + 'T00:00:00');
                    const today = new Date(getLocalDate() + 'T00:00:00');
                    return Math.max(0, Math.round((today - from) / 86400000));
                };
                const snapshotStaleDays = computed(() => daysSinceSnapshot(latestSnapshotDate.value));
                const snapshotIsStale = computed(() => (snapshotStaleDays.value || 0) >= 3);

                // v5.9.0: 期間損益要扣掉本金進出，否則「這個月匯 50 萬進來」會被算成賺了 50 萬。
                // 只認銀行活存的存入/提出；期貨保證金劃轉是內部搬錢（現金↔保證金），淨資產沒變不能算。
                // 借款/還款若有連動現金則資產與負債同增同減，淨資產不變，本來就不必調整。
                // v5.39.0: 一次撈出區間內所有 CASH 存提紀錄，同時供給總淨資產與三個分市場（台幣投資池 / 純台股 / 美股原幣）的 TWR 計算。
                // 注意：期貨保證金互轉對「台幣投資池（台股+期貨）」與「總淨資產」是內部搬錢（不列入 CF），
                // 但對「純台股帳戶（不含期貨）」則是實際的資金流出／流入（必須列入 CF）。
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

                // --- 11. 股票買賣、基金與貸款記帳 ---
                const calculateNewAvg = () => { if (transForm.value.type !== 'buy' || !transForm.value.shares || !transForm.value.totalAmount) return transForm.value.currentAvg; const old = transForm.value.currentShares * transForm.value.currentAvg; return (old + transForm.value.totalAmount) / (transForm.value.currentShares + transForm.value.shares); };
                const openTransModal = (s, type = 'buy') => { if (s) { transForm.value = { id: s.id, type: 'buy', symbol: s.symbol, name: s.name, shares: '', totalAmount: '', currentShares: s.shares, currentAvg: s.avgCost, date: getLocalDate(), memo: '' }; form.value.currency = s.currency; } else { transForm.value = { id: null, type: type, symbol: '', name: '', shares: '', totalAmount: '', currentShares: 0, currentAvg: 0, date: getLocalDate(), memo: '' }; form.value.currency = 'TWD'; } isFundMode.value = false; isLoanMode.value = false; clearFormErrors(); showTransModal.value = true; };
                const openFundModal = () => { isFundMode.value = true; isLoanMode.value = false; transForm.value = { id: null, type: 'deposit', symbol: 'CASH', name: '', shares: 0, totalAmount: '', date: getLocalDate(), memo: '' }; form.value.currency = 'TWD'; clearFormErrors(); showTransModal.value = true; };
                const openLoanModal = () => { isLoanMode.value = true; isFundMode.value = false; loanCashMode.value = 'sync'; inlineNewLoan.value = false; inlineLoanName.value = ''; transForm.value = { id: null, type: 'borrow', symbol: 'LOAN', name: '', shares: 0, totalAmount: '', date: getLocalDate(), loanId: '', memo: '' }; form.value.currency = 'TWD'; clearFormErrors(); showTransModal.value = true; };
                const closeTransModal = () => showTransModal.value = false;

                const submitTransaction = async () => {
                    const selectedLoan = isLoanMode.value ? loanList.value.find(l => l.id === transForm.value.loanId) : null;
                    const loanName = selectedLoan ? selectedLoan.name : '';
                    // v3.0.0 Update: Append memo to loan name if present
                    const nameStr = isLoanMode.value
                        ? `${getTypeName(transForm.value.type)} (${loanName})${transForm.value.name ? ' - ' + transForm.value.name : ''}`
                        : (isFundMode.value ? (transForm.value.name || getTypeName(transForm.value.type)) : transForm.value.name);

                    const logData = {
                        date: transForm.value.date || getLocalDate(),
                        type: transForm.value.type,
                        symbol: (isFundMode.value) ? 'CASH' : (isLoanMode.value ? 'LOAN' : transForm.value.symbol.toUpperCase()),
                        name: nameStr,
                        shares: (isFundMode.value || isLoanMode.value || transForm.value.type === 'dividend') ? 0 : transForm.value.shares,
                        price: 0,
                        totalAmount: transForm.value.totalAmount,
                        currency: form.value.currency,
                        loanId: isLoanMode.value ? transForm.value.loanId : null,
                        cashSynced: isLoanMode.value ? (loanCashMode.value === 'sync') : null, // v3.7.4: 記錄是否有同步現金
                        memo: transForm.value.memo || '', // v4.0.5 Fix: Prevent overwriting with stock name
                        timestamp: firebase.firestore.FieldValue.serverTimestamp()
                    };

                    if (isLoanMode.value) {
                        if (!validateForm([
                            ['totalAmount', !!transForm.value.totalAmount, '請輸入金額'],
                            ['loanId', !!transForm.value.loanId, '請選擇借款帳戶']
                        ])) return;

                        // v3.7.3: 簡化邏輯，直接依 loanCashMode 決定是否動現金
                        const shouldSyncCash = loanCashMode.value === 'sync';
                        let cashDelta = 0;
                        let loanDelta = 0;

                        if (transForm.value.type === 'borrow') {
                            loanDelta = transForm.value.totalAmount;
                            if (shouldSyncCash) cashDelta = transForm.value.totalAmount;
                        } else {
                            // 還款 (Repay)
                            loanDelta = -transForm.value.totalAmount;
                            if (shouldSyncCash) cashDelta = -transForm.value.totalAmount;
                        }

                        await updateLoanBalance(transForm.value.loanId, loanDelta);
                        if (cashDelta !== 0) await updateCash(form.value.currency, cashDelta, 0);

                        await db.collection('users').doc(user.value.uid).collection('transactions').add(logData);
                        closeTransModal();
                        setTimeout(async () => { await saveDailySnapshot(); if (activeSection.value === 'overview' || activeSection.value === '') drawChart(); }, 500);
                        return;
                    }
                    if (isFundMode.value) {
                        if (!validateForm([['totalAmount', !!transForm.value.totalAmount, '請輸入金額']])) return;
                        const amount = transForm.value.type === 'deposit' ? transForm.value.totalAmount : -transForm.value.totalAmount;
                        await updateCash(form.value.currency, amount, 0);
                        await db.collection('users').doc(user.value.uid).collection('transactions').add(logData);
                        closeTransModal();
                        setTimeout(async () => { await saveDailySnapshot(); if (activeSection.value === 'overview' || activeSection.value === '') drawChart(); }, 500);
                        return;
                    }

                    if (transForm.value.type === 'dividend') {
                        if (!validateForm([['totalAmount', !!transForm.value.totalAmount, '請輸入金額']])) return;
                        // v5.9.0: 先取 doc ref 再寫入，把 id 記在交易紀錄上（dividendId），
                        // 之後刪除這筆交易時可以精準對到股息紀錄，不用再靠「代號+日期+金額」去猜。
                        const divRef = db.collection('users').doc(user.value.uid).collection('dividends').doc();
                        logData.dividendId = divRef.id;
                        await divRef.set({ ...logData, amount: transForm.value.totalAmount });
                        await db.collection('users').doc(user.value.uid).collection('transactions').add(logData);
                        await updateCash(form.value.currency, transForm.value.totalAmount, 0);
                        const existingStock = stocks.value.find(s => s.symbol === transForm.value.symbol);
                        if (existingStock) {
                            await db.collection('users').doc(user.value.uid).collection('stocks').doc(existingStock.id)
                                .update({ dividends: (existingStock.dividends || 0) + transForm.value.totalAmount });
                        }
                        closeTransModal();
                        setTimeout(async () => { await saveDailySnapshot(); if (activeSection.value === 'overview' || activeSection.value === '') drawChart(); }, 500);
                        return;
                    }

                    // --- 以下為股票買進/賣出 ---
                    if (!validateForm([
                        ['shares', !!transForm.value.shares, '請輸入股數'],
                        ['totalAmount', !!transForm.value.totalAmount, '請輸入總金額']
                    ])) return;
                    logData.price = transForm.value.totalAmount / transForm.value.shares;

                    const stockCol = db.collection('users').doc(user.value.uid).collection('stocks');
                    const realizedCol = db.collection('users').doc(user.value.uid).collection('realized_gains');
                    const transCol = db.collection('users').doc(user.value.uid).collection('transactions');

                    let stockId = transForm.value.id;
                    let currentShares = transForm.value.currentShares;
                    let currentAvg = transForm.value.currentAvg;
                    let createdStock = false;

                    if (!stockId) {
                        const existing = stocks.value.find(s => s.symbol === transForm.value.symbol);
                        if (existing) {
                            stockId = existing.id;
                            currentShares = existing.shares;
                            currentAvg = existing.avgCost;
                        } else if (transForm.value.type === 'buy') {
                            // v5.35.0: 先預取 doc ref，跟交易紀錄一起放進同一個 batch 提交，
                            // 不提前寫入 shares: 0 的幽靈股票，避免中途失敗留下孤兒文件。
                            stockId = stockCol.doc().id;
                            currentShares = 0;
                            currentAvg = 0;
                            createdStock = true;
                        } else {
                            // 賣出但庫存查無此檔：整筆當已實現損益處理（同樣用 batch 一次寫完）
                            const pnl = transForm.value.totalAmount - 0;
                            const realizedRef = realizedCol.doc();
                            const transRef = transCol.doc();
                            logData.sharesBefore = 0;
                            logData.avgCostBefore = 0;
                            logData.stockDocId = null;
                            logData.realizedGainsId = realizedRef.id;

                            await updateCash(form.value.currency, transForm.value.totalAmount, 0);
                            const batch = db.batch();
                            batch.set(realizedRef, { ...logData, pnl: pnl, price: logData.price });
                            batch.set(transRef, logData);
                            await batch.commit();
                            closeTransModal();
                            return;
                        }
                    }

                    // v5.9.0: 把「交易前的股數與平均成本」記進交易紀錄，日後刪除這筆交易才能精準還原庫存。
                    logData.sharesBefore = currentShares || 0;
                    logData.avgCostBefore = currentAvg || 0;
                    logData.stockDocId = stockId || null;
                    logData.createdStock = createdStock;

                    // 先驗證（例如賣出股數不足）再動任何雲端資料
                    let ns = 0, na = 0;
                    let cashDelta = 0;
                    let realizedPayload = null;
                    let realizedRef = null;
                    if (transForm.value.type === 'buy') {
                        ns = currentShares + transForm.value.shares;
                        const oldTotal = currentShares * currentAvg;
                        na = (oldTotal + transForm.value.totalAmount) / ns;
                        cashDelta = -transForm.value.totalAmount;
                    } else {
                        if (!validateForm([['shares', transForm.value.shares <= currentShares, `庫存僅有 ${currentShares} 股，不足以賣出`]])) return;
                        ns = currentShares - transForm.value.shares;
                        na = currentAvg;
                        const pnl = transForm.value.totalAmount - (transForm.value.shares * currentAvg);
                        realizedRef = realizedCol.doc();
                        logData.realizedGainsId = realizedRef.id;
                        realizedPayload = { ...logData, pnl: pnl, price: logData.price };
                        cashDelta = transForm.value.totalAmount;
                    }

                    let shouldHideZero = false;
                    if (stockId && ns === 0) {
                        shouldHideZero = confirm('股數歸零，是否從清單隱藏此庫存項目？\n（之後重新買入仍會延續此紀錄）');
                    }

                    await updateCash(form.value.currency, cashDelta, 0);
                    const batch = db.batch();
                    if (realizedRef && realizedPayload) batch.set(realizedRef, realizedPayload);
                    batch.set(transCol.doc(), logData);
                    if (stockId) {
                        const stockRef = stockCol.doc(stockId);
                        if (createdStock) {
                            batch.set(stockRef, {
                                symbol: transForm.value.symbol,
                                name: transForm.value.name,
                                currency: form.value.currency,
                                marketType: form.value.currency === 'USD' ? 'us' : '',
                                shares: ns,
                                avgCost: na,
                                currentPrice: 0,
                                dividends: 0,
                                hiddenFromList: shouldHideZero
                            });
                        } else {
                            batch.update(stockRef, { shares: ns, avgCost: na, hiddenFromList: shouldHideZero });
                        }
                    }
                    await batch.commit();

                    setTimeout(async () => { await saveDailySnapshot(); if (activeSection.value === 'transactions') fetchTransactions(); if (activeSection.value === 'overview' || activeSection.value === '') drawChart(); }, 500);
                    closeTransModal();
                };

                // --- 12. 股票主檔 CRUD 與個股備註 ---
                const openModal = () => { isEditing.value = false; form.value = { id: Date.now().toString(), symbol: '', name: '', currency: 'TWD', marketType: '', shares: 0, avgCost: 0, totalCostInput: 0, currentPrice: 0, dividends: 0, previousClose: 0, multiplier: 1, isETF: false }; clearFormErrors(); showModal.value = true; };
                const editStock = (s) => { isEditing.value = true; form.value = { ...s, totalCostInput: parseFloat((s.shares * s.avgCost).toFixed(2)), multiplier: s.multiplier || 1, isETF: s.isETF || false }; clearFormErrors(); showModal.value = true; };
                const closeModal = () => showModal.value = false;
                const saveStock = async () => { if (!user.value || !form.value.symbol) return; const d = { ...form.value }; if (form.value.shares > 0 && form.value.totalCostInput > 0) { d.avgCost = form.value.totalCostInput / form.value.shares; } delete d.totalCostInput; const r = db.collection('users').doc(user.value.uid).collection('stocks'); if (isEditing.value) await r.doc(d.id).update(d); else await r.doc(d.id).set(d); closeModal(); };

                // v4.5.0: 自動偵測槓桿倍數
                const autoDetectMultiplier = (name, symbol) => {
                    const n = (name || '').toUpperCase();
                    const s = (symbol || '').toUpperCase();
                    if (n.includes('正2') || n.includes('2X') || s.endsWith('L')) return 2;
                    if (n.includes('反1') || n.includes('INVERSE') || s.endsWith('R')) return -1; // 反向也可以考慮，但通常曝險算絕對值或負向
                    return 1;
                };

                watch(() => form.value.name, (newVal) => {
                    if (!isEditing.value && newVal) {
                        form.value.multiplier = autoDetectMultiplier(newVal, form.value.symbol);
                    }
                });

                const deleteStock = async (stock) => {
                    if (!user.value) return;
                    if (!confirm(`⚠️ 刪除警告\n\n您確定要刪除「${stock.name} (${stock.symbol})」的庫存資料嗎？\n\n請注意：\n1. 這只是「刪除資料」，並非賣出股票。\n2. 此操作不會產生交易紀錄，也不會變動現金餘額。\n3. 若您實際上已賣出，請按「取消」，並使用「補登 > 賣出」功能。`)) return;
                    await db.collection('users').doc(user.value.uid).collection('stocks').doc(stock.id).delete();
                };

                const openStockNoteModal = (stock) => {
                    stockNoteForm.value = {
                        id: stock.id,
                        symbol: stock.symbol,
                        name: stock.name,
                        content: stock.note || ''
                    };
                    showStockNoteModal.value = true;
                };

                const saveStockNote = async () => {
                    if (!user.value || !stockNoteForm.value.id) return;
                    await db.collection('users').doc(user.value.uid).collection('stocks').doc(stockNoteForm.value.id).update({
                        note: stockNoteForm.value.content
                    });
                    toastOk('筆記已儲存');
                    showStockNoteModal.value = false;
                };

                // --- 13. 報價來源：期交所、台股、美股（含重試與來源切換）---
                // v3.3.3: 日期解析輔助
                const parseDate = (str) => {
                    if (!str) return new Date();
                    return new Date(str.replace(/-/g, '/'));
                };



                // ★★★ 報價來源（v5.13.0 起全部經由 Cloudflare Worker 代理，不再需要任何 API 金鑰）★★★
                // 台股（盤中）：MIS TWSE 批次即時報價
                // 台股（盤後）：TWSE Open API + TPEx Open API
                // 台股／美股主要來源：Yahoo Finance v8 chart
                const CF_PROXY = 'https://stock-proxy.chicken7999.workers.dev/?url=';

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

                // 通用的 retry + timeout 包装函式 (retry=重試次數, timeoutMs=超時限制)
                const fetchWithRetry = async (url, retry = 1, timeoutMs = 8000) => {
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
                        if (futuresPositions.value.length > 0) { await fetchFuturesPricesDirect(); ran = true; }
                        if (mutualFundList.value.some(isAutoTrackedFund)) { await fetchFundPrices(); ran = true; }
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
                                    _stockBasePrices.set(stock.id, {
                                        currentPrice: stock.currentPrice,
                                        previousClose: stock.previousClose,
                                        extendedPrice: stock.extendedPrice ?? null,
                                        extendedBasePrice: stock.extendedBasePrice ?? null,
                                        extendedUpdatedAt: stock.extendedUpdatedAt ?? null,
                                        priceUpdatedAt: stock.priceUpdatedAt
                                    });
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
                            _stockBasePrices.set(stock.id, {
                                currentPrice: stock.currentPrice,
                                previousClose: stock.previousClose,
                                extendedPrice: stock.extendedPrice ?? null,
                                extendedBasePrice: stock.extendedBasePrice ?? null,
                                extendedUpdatedAt: stock.extendedUpdatedAt ?? null,
                                priceUpdatedAt: stock.priceUpdatedAt
                            });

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

                const sortTransaction = (key) => { if (sortKeyTrans.value === key) sortOrderTrans.value = sortOrderTrans.value === 'asc' ? 'desc' : 'asc'; else { sortKeyTrans.value = key; sortOrderTrans.value = 'desc'; } };
                const sortDividend = (key) => { if (sortKeyDiv.value === key) sortOrderDiv.value = sortOrderDiv.value === 'asc' ? 'desc' : 'asc'; else { sortKeyDiv.value = key; sortOrderDiv.value = 'desc'; } };

                // calculateStats 已移至 js/utils/valuation.js 的 calcStats（與排程快照共用）
                // Formatting functions imported from utils
                const getAmountClass = (tx) => { if (tx.type === 'buy' || tx.type === 'fund_buy' || tx.type === 'withdraw' || tx.type === 'repay' || tx.type === 'borrow') return ''; if (tx.type === 'sell' || tx.type === 'dividend' || tx.type === 'deposit') return isDarkMode.value ? 'text-yellow-400' : 'text-yellow-600'; return ''; };
                // getAmountSign imported from utils


                // --- 15. 回傳給模板 ---
                return {
                    stockChangelog,
                    clearAllUserData, 
                    user, login, logout, stocks, exchangeRate, exchangeRateConfirmed, lastUpdated, isLoading, viewMode, isMobile, showPrivacy, isDarkMode, toggleDarkMode, activeSection, toggleSection, showChangelog, hideZeroShares, defaultPrivacyHidden,
                    twStats, usStats, twDailyChange, usDailyChange, usMarketSession, usExtendedChange, showUsExtended, usSessionBadgeClass, grandTotalValue, grandTotalAssets, grandTotalExposure, grandTotalPnL, twPieRatios, usPieRatios, twStockList, usStockList, stockMarkets, leverageRatio, exposureRatio,
                    financialAssets, financialLoans, financialNetWorth, financialExposure, positionExposureMultiplier, twPositionExposureMultiplier, usPositionExposureMultiplier,
                    showModal, isEditing, form, openModal, editStock, closeModal, saveStock, deleteStock,
                    showTransModal, transForm, openTransModal, closeTransModal, submitTransaction, calculateNewAvg, isFundMode, openFundModal,
                    autoFetchName, autoFetchTransName, fetchPrices, fetchAllPrices, allPricesUpdating, formatNumber, formatCurrency, getPnlClass, getRoi, formatChange, getTypeName, getAmountClass, getAmountSign,
                    chartStartDate, chartEndDate, drawChart, chartPnl, chartViewMode, setChartViewMode, benchmarkLoading, benchmarkError, prevDayData, exportData, realizedGains, realizedTotalTw, realizedTotalUs,
                    divRange, divSearchQuery, setDivRange, divStartDate, divEndDate, fetchDividends, dividendRecords, dividendRangeTw, dividendRangeUs,
                    transactionHistory, fetchTransactions, deleteTransaction, deleteDividend, deleteRealized,
                    transStartDate, transEndDate, sortTransaction, sortDividend, sortedTransactions, sortedDividends,
                    realizedStartDate, realizedEndDate, fetchRealizedGains, cashData,
                    transFilterType, transSearchQuery, jumpToFundHistory,
                    showHistoryModal, historyRecords, openHistoryModal, deleteHistoryRecord,
                    historyFilterMonth, historyOnlyEdited, visibleHistoryRecords,
                    notes, openNoteModal, closeNoteModal, saveNote, deleteNote, showNoteModalVisible, noteForm,
                    realizedSearchQuery, sortRealized, sortedRealizedGains, 
                    realizedRange, setRealizedRange,
                    showDeleteModal, pendingDeleteTx, executeDelete,
                    showHistoryEditModalVisible, openHistoryEditModal, saveHistoryRecord, historyEditForm, calculateHistoryNetWorth,
                    showBulkHistoryModal, bulkHistoryForm, bulkHistoryBusy, openBulkHistoryModal, applyBulkHistory,
                    loanList, totalLoanBalance, totalMonthlyPayment, activeLoans, archivedLoans, showArchivedLoansList, toggleArchiveLoan, showLoanMgrModal, loanForm, openLoanMgrModal, editLoanAccount, saveLoanAccount, deleteLoanAccount, openLoanModal, isLoanMode, loanCashMode,
                    inlineNewLoan, inlineLoanName, saveInlineLoanAccount,
                    exportToExcel, exportSimplifiedPortfolio,
                    showSettingsModal, saveSettings,
                    futuresRiskLabel, futuresRiskClass,
                    totalAnnualInterest, weightedInterestRate, showLeverageNotes,
                    exposureBreakdown, positionExposureLevel, leverageLevel,
                    anyPriceUpdating, latestSnapshotDate, snapshotStaleDays, snapshotIsStale, financialInsolvent,
                    exposureTrendRange, exposureTrendStats, exposureTrendLoading, setExposureTrendRange, drawExposureTrend,
                    toasts, showToast, dismissToast, formErrors, clearFormErrors,
                    autoBackupEnabled, autoBackupIntervalDays, lastBackupAt, showBackupReminder, daysSinceBackup, dismissBackupReminder,
                    triggerImport, fileInput, handleImport,
                    driveLoading, exportDataToDrive, importFromDrive,
                    setChartRange, currentRange, historyFilterYear, availableYears,
                    openStockNoteModal, showStockNoteModal, stockNoteForm, saveStockNote,

                    updateSingleStock, stockStates, loadingTarget,
                    fetchStockData, detectMarketType, autoDetectMarketTypes,
                    sectionLoading,
                    showEditTxModal, editTxForm, openEditTxModal, saveEditTx,
                    realEstateList, realEstateTotalMarket, realEstateTotalMortgage, realEstateNetValue, realEstateBookPnL,
                    showRealEstateModal, realEstateForm, openRealEstateModal, saveRealEstate, deleteRealEstate,
                    getLoanName, getReMortgageTotal, getReMortgageLoans, toggleReMortgageLoan,

                    monthlyProfitData, monthlyProfitRange, drawMonthlyChart,

                    futuresMargin, futuresPositions, showFuturesModal, futuresForm, showFuturesMarginModal, futuresMarginForm, futuresLoading, futuresTransactions,
                    futuresTotalUnrealizedPnL, futuresDailyChange, futuresEquity, futuresTotalMarginUsed, futuresTotalExposure, futuresRiskRatio, futuresRiskMetrics, futuresLeverageRatio,
                    openFuturesModal, saveFuturesPosition, deleteFuturesPosition, closeFuturesPosition, rollFuturesPosition, applyRollSpread, onRollClosePriceInput, showFuturesActionModal, futuresActionForm, submitFuturesAction, openFuturesMarginModal, adjustFuturesMargin, autoFetchTaiexIndexPrice, fetchFuturesPricesDirect, onFuturesSymbolChange, onFuturesContractsChange, deleteFuturesTransaction, futuresHistoryTab, getFuturesDisplayName, futuresTotalMarginCashTwd,
                    futuresHistoryRange, futuresHistoryStart, futuresHistoryEnd, futuresHistoryBounds, futuresHistoryFiltered, futuresCloseRecords, futuresRolloverRecords, futuresRealizedSummary, futuresRolloverSummary, rolloverInfoOf,
                    editingFuturesFeeId, editingFuturesFeeValue, startEditFuturesFee, cancelEditFuturesFee, saveFuturesFee,
                    futuresMarginInfo, futuresMarginAsOf, futuresStaleMarginPositions,
                    futuresFeeRates, showFuturesFeeModal, futuresFeeForm, futuresFeeProducts, futuresFeeConfiguredCount,
                    openFuturesFeeModal, clearFuturesFeeForm, saveFuturesFeeSettings,
                    futuresOpenFeeEstimate, resetFuturesOpenFee, clearFuturesOpenFee,
                    futuresActionFeeEstimate, resetFuturesActionFee,
                    futuresTxEditFeeEstimate, applyTxEditDefaultFee,
                    settlementOf, futuresRollPending, futuresRollSummary, nextSettlementHint,
                    futuresActionPreview, futuresMergePreview,
                    futuresDuplicateGroups, mergeFuturesGroup, futuresGroupKey,
                    showFuturesTxEditModal, futuresTxEditForm, openFuturesTxEdit, applyTxEditSpread, onTxEditClosePriceInput, futuresTxEditPreview, saveFuturesTxEdit,
                    investmentsTab, performanceTab, overviewTab, futuresViewTab,
                    showRefreshMenu, showQuickAddMenu, showAssetCardDetails, closeToolbarMenus,
                    mutualFundList, showMutualFundModal, mutualFundForm, mutualFundTotalCost, mutualFundTotalValue, mutualFundTotalPnL, openMutualFundModal, saveMutualFund, deleteMutualFund,
                    fundsLoading, fundSearchQuery, fundSearchResults, fundSearching, fundSearchError, searchCnyesFunds, selectSearchedFund, clearFundBinding, onMutualFundUnitsChange, fetchFundPrices, isAutoTrackedFund,
                    showFundDcaModal, fundDcaForm, openFundDcaModal, estimateFundDcaUnits, fundDcaPreview, saveFundDca,
                    liveQuotesEnabled, liveBridgeStatus, liveStatusTooltip, liveQuoteFlash, toggleLiveQuotes
                };
            }
        }).mount('#app');
    
