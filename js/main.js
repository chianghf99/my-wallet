import { db, auth } from './firebase-config.js';
import { getLocalDate, formatNumber, formatCurrency, getPnlClass, getRoi, formatChange, getTypeName, getAmountSign, getFuturesDisplayName } from './utils/format.js';
import { computePortfolio, calcStats, calcStockExposure, calcDailyChange, getUsMarketSession, hasValidExtendedPrice, calcExtendedChange, calcFuturesExposure } from './utils/valuation.js';
import { calcFundMarketValue, isAutoTrackedFund } from './utils/funds.js';
import { stockChangelog } from './changelog.js';
import { useBackup } from './composables/useBackup.js';
import { useLiveQuotes } from './composables/useLiveQuotes.js';
import { usePriceFetcher } from './composables/usePriceFetcher.js';
import { useFunds } from './composables/useFunds.js';
import { useFutures } from './composables/useFutures.js';
import { useCharts } from './composables/useCharts.js';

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
// 資產紀錄帳本的主程式。mystock.html 只有模板（零邏輯），
// 領域邏輯已於 Phase 2（v6.7.0–v6.8.0）拆至 js/composables/：
//   - useLiveQuotes.js   : Firebase RTDB 即時報價串流與基底價快取
//   - usePriceFetcher.js : 期交所／台美股報價抓取、批次更新與匯率管理
//   - useFunds.js        : 共同基金 CRUD、鉅亨網搜尋綁定、淨值更新與加碼
//   - useFutures.js      : 期貨部位、保證金、轉倉成本、手續費與刪除沖回
//   - useCharts.js       : Chart.js 5 種圖表、TWR 現金流與大盤影子模擬
//   - useBackup.js       : JSON / Google Drive / Excel 備份還原與資料清除
//
// 共用純函式在 js/utils/，響應式狀態集中在 js/store/index.js。
// =============================================================================

        createApp({
            setup() {
                // --- 1. 變數定義區 ---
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
                let unsubscribeRealEstate = null, unsubscribe = null, unsubscribeTrans = null, unsubscribeCash = null, unsubscribeNotes = null, unsubscribeLoans = null;
                // --- 模組化 Composables 初始化（依依賴順序，零循環、零 TDZ）---
                const allPricesUpdating = ref(false);
                const anyPriceUpdating = computed(() => loadingTarget.value !== null || futuresLoading.value || fundsLoading.value || allPricesUpdating.value);

                const {
                    liveQuotesEnabled,
                    liveQuoteFlash,
                    liveNowTick,
                    liveBridgeStatus,
                    liveStatusTooltip,
                    snapshotStockBase,
                    snapshotFuturesBase,
                    updateStockBasePrice,
                    updateFuturesBasePrice,
                    hasStockBasePrices,
                    getBaseStockPrice,
                    getBaseFuturesPrice,
                    applyLiveQuotes,
                    restoreBasePrices,
                    syncLiveSubscriptions,
                    scheduleLiveSubscriptionSync,
                    startLiveQuotes,
                    stopLiveQuotes,
                    toggleLiveQuotes
                } = useLiveQuotes({ usMarketSession, showToast, toastErr });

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
                if (isDarkMode.value) document.documentElement.classList.add('dark');
                window.addEventListener('resize', () => isMobile.value = window.innerWidth < 768);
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

                // --- 9. 每日快照、現金與貸款餘額 ---
                const saveDailySnapshot = async () => { if (!user.value) return;
                    // v5.9.0: 匯率還沒確認過（線上 API 失敗，本機與雲端也都沒有上次的值）時，美股與美金會用寫死的
                    // 保底匯率計價。這種數字一旦寫進 history 就會永久留在走勢圖上，寧可這天不記錄。
                    if (!exchangeRateConfirmed.value) { console.warn('[快照] 匯率尚未確認，略過今日快照以免污染歷史資料'); return; }
                    // v6.2.2: 啟用即時報價時以 Firestore 乾淨基底價計算快照，絕不寫入 RTDB 即時或過期價。
                    const snapPortfolio = (liveQuotesEnabled.value && hasStockBasePrices())
                        ? computePortfolio({
                            twStocks: twStockList.value.map(s => { const b = getBaseStockPrice(s.id); return b ? { ...s, currentPrice: b.currentPrice, previousClose: b.previousClose } : s; }),
                            usStocks: usStockList.value.map(s => { const b = getBaseStockPrice(s.id); return b ? { ...s, currentPrice: b.currentPrice, previousClose: b.previousClose } : s; }),
                            cash: cashData.value,
                            loans: loanList.value,
                            realEstate: realEstateList.value,
                            funds: mutualFundList.value,
                            futuresPositions: futuresPositions.value.map(p => { const b = getBaseFuturesPrice(p.id); return b ? { ...p, currentPrice: b.currentPrice, previousClose: b.previousClose } : p; }),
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

                const {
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
                } = usePriceFetcher({
                    twStockList,
                    usStockList,
                    allPricesUpdating,
                    anyPriceUpdating,
                    showToast,
                    toastOk,
                    toastErr,
                    saveDailySnapshot,
                    updateStockBasePrice,
                    onFetchFutures: () => fetchFuturesPricesDirect(),
                    onFetchFunds: () => fetchFundPrices()
                });

                const {
                    mutualFundTotalCost,
                    mutualFundTotalValue,
                    mutualFundTotalPnL,
                    fetchMutualFunds,
                    stopMutualFundsListener,
                    openMutualFundModal,
                    searchCnyesFunds,
                    selectSearchedFund,
                    clearFundBinding,
                    onMutualFundUnitsChange,
                    saveMutualFund,
                    fetchFundPrices,
                    openFundDcaModal,
                    estimateFundDcaUnits,
                    fundDcaPreview,
                    saveFundDca,
                    deleteMutualFund
                } = useFunds({
                    portfolio,
                    clearFormErrors,
                    validateForm,
                    showToast,
                    toastOk,
                    toastErr,
                    saveDailySnapshot,
                    fetchExchangeRate
                });

                const {
                    futuresHistoryTab,
                    futuresTotalUnrealizedPnL,
                    futuresDailyChange,
                    futuresTotalMarginCashTwd,
                    futuresEquity,
                    futuresTotalMarginUsed,
                    futuresTotalExposure,
                    futuresRiskMetrics,
                    futuresRiskRatio,
                    futuresLeverageRatio,
                    futuresRiskLabel,
                    futuresRiskClass,
                    futuresHistoryBounds,
                    futuresHistoryFiltered,
                    futuresCloseRecords,
                    futuresRolloverRecords,
                    futuresRealizedSummary,
                    futuresRolloverSummary,
                    rolloverInfoOf,
                    futuresMarginInfo,
                    futuresMarginAsOf,
                    futuresStaleMarginPositions,
                    futuresFeeProducts,
                    futuresFeeConfiguredCount,
                    futuresOpenFeeEstimate,
                    futuresActionFeeEstimate,
                    futuresTxEditFeeEstimate,
                    settlementOf,
                    futuresRollPending,
                    futuresRollSummary,
                    nextSettlementHint,
                    futuresActionPreview,
                    futuresMergePreview,
                    futuresDuplicateGroups,
                    futuresGroupKey,
                    autoFetchTaiexIndexPrice,
                    fetchFuturesPricesDirect,
                    fetchFuturesData,
                    stopFuturesListeners,
                    openFuturesModal,
                    onFuturesSymbolChange,
                    onFuturesContractsChange,
                    openFuturesFeeModal,
                    clearFuturesFeeForm,
                    saveFuturesFeeSettings,
                    resetFuturesOpenFee,
                    clearFuturesOpenFee,
                    resetFuturesActionFee,
                    applyTxEditDefaultFee,
                    saveFuturesPosition,
                    deleteFuturesPosition,
                    closeFuturesPosition,
                    rollFuturesPosition,
                    applyRollSpread,
                    onRollClosePriceInput,
                    submitFuturesAction,
                    mergeFuturesGroup,
                    startEditFuturesFee,
                    cancelEditFuturesFee,
                    saveFuturesFee,
                    openFuturesTxEdit,
                    applyTxEditSpread,
                    onTxEditClosePriceInput,
                    futuresTxEditPreview,
                    saveFuturesTxEdit,
                    deleteFuturesTransaction,
                    openFuturesMarginModal,
                    adjustFuturesMargin
                } = useFutures({
                    portfolio,
                    clearFormErrors,
                    validateForm,
                    showToast,
                    toastOk,
                    toastErr,
                    saveDailySnapshot,
                    fetchFuturesQuote,
                    snapshotFuturesBase,
                    updateFuturesBasePrice,
                    liveQuotesEnabled,
                    applyLiveQuotes,
                    scheduleLiveSubscriptionSync
                });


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



                const {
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
                } = useCharts({ twStockList, usStockList, toastErr });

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


                const toggleDarkMode = () => { isDarkMode.value = !isDarkMode.value; localStorage.setItem('darkMode', isDarkMode.value); document.documentElement.classList.toggle('dark'); };
                const saveSettings = () => {
                    localStorage.setItem('app_default_privacy_hidden', defaultPrivacyHidden.value);
                    localStorage.setItem('hideZeroShares', hideZeroShares.value);
                    localStorage.setItem('autoBackupEnabled', autoBackupEnabled.value);
                    localStorage.setItem('autoBackupIntervalDays', autoBackupIntervalDays.value);
                    checkBackupReminder();
                };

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

                // --- 5. 匯出/匯入/清除（Phase 2: 抽至 js/composables/useBackup.js）---
                const {
                    driveLoading,
                    fileInput,
                    daysSinceBackup,
                    checkBackupReminder,
                    markBackupDone,
                    loadBackupState,
                    dismissBackupReminder,
                    exportData,
                    exportDataToDrive,
                    importFromDrive,
                    exportSimplifiedPortfolio,
                    exportToExcel,
                    triggerImport,
                    handleImport,
                    clearAllUserData
                } = useBackup({
                    twStats,
                    usStats,
                    twStockList,
                    usStockList,
                    grandTotalValue,
                    grandTotalAssets,
                    grandTotalPnL,
                    totalLoanBalance,
                    futuresEquity,
                    mutualFundTotalValue,
                    realEstateTotalMarket,
                    toastOk,
                    toastErr,
                    logout
                });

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

                const sortTransaction = (key) => { if (sortKeyTrans.value === key) sortOrderTrans.value = sortOrderTrans.value === 'asc' ? 'desc' : 'asc'; else { sortKeyTrans.value = key; sortOrderTrans.value = 'desc'; } };
                const sortDividend = (key) => { if (sortKeyDiv.value === key) sortOrderDiv.value = sortOrderDiv.value === 'asc' ? 'desc' : 'asc'; else { sortKeyDiv.value = key; sortOrderDiv.value = 'desc'; } };

                // calculateStats 已移至 js/utils/valuation.js 的 calcStats（與排程快照共用）
                // Formatting functions imported from utils
                const getAmountClass = (tx) => { if (tx.type === 'buy' || tx.type === 'fund_buy' || tx.type === 'withdraw' || tx.type === 'repay' || tx.type === 'borrow') return ''; if (tx.type === 'sell' || tx.type === 'dividend' || tx.type === 'deposit') return isDarkMode.value ? 'text-yellow-400' : 'text-yellow-600'; return ''; };
                // getAmountSign imported from utils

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
                            mutualFundList.value = [];
                            stopFuturesListeners();
                            stopMutualFundsListener();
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
    
