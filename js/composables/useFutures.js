// js/composables/useFutures.js
// 期貨部位與保證金監聽、計算屬性、轉倉進度、重複部位合併、建倉／平倉／展期、手續費設定、成交價修正與刪除沖回

import { db } from '../firebase-config.js';
import { getLocalDate, formatNumber, formatCurrency, getFuturesDisplayName } from '../utils/format.js';
import {
    TAIFEX_PRODUCTS,
    TAIFEX_MARGINS,
    FUTURES_FEE_PRODUCTS,
    normalizeFuturesFeeMap,
    calcFuturesLegCost,
    calcFuturesRolloverCost,
    rolloverCostOf,
    summarizeRolloverCosts,
    futuresDefaultsFor,
    nextSettlementDate,
    settlementAfter,
    settlementStatusOf,
    splitPosition,
    mergePositions,
    mergeAllPositions,
    undoOpenPlan,
    undoOpenEffect,
    vwapOfOpens,
    repointTx
} from '../utils/futures.js';
import {
    calcFuturesRiskMetrics,
    calcFuturesMarginCash,
    calcFuturesMarginUsed,
    calcFuturesExposure
} from '../utils/valuation.js';
import {
    user,
    exchangeRate,
    futuresMargin,
    futuresPositions,
    showFuturesModal,
    futuresForm,
    showFuturesMarginModal,
    futuresMarginForm,
    futuresLoading,
    futuresTransactions,
    showFuturesActionModal,
    futuresActionForm,
    futuresHistoryRange,
    futuresHistoryStart,
    futuresHistoryEnd,
    editingFuturesFeeId,
    editingFuturesFeeValue,
    futuresFeeRates,
    showFuturesFeeModal,
    futuresFeeForm,
    showFuturesTxEditModal,
    futuresTxEditForm
} from '../store/index.js';

const { ref, computed, watch } = Vue;

export function useFutures({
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
}) {
    const futuresHistoryTab = ref('pnl');
    let unsubscribeFuturesPositions = null;
    let unsubscribeFuturesMargin = null;
    let unsubscribeFuturesTransactions = null;
    let unsubscribeFuturesFees = null;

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

    // 期貨風險指標 = 權益數 / 原始保證金。v5.37.0 起與期貨頁統一使用 futuresRiskMetrics.riskLevel。
    const futuresRiskLabel = computed(() => futuresRiskMetrics.value.riskLevel.label);
    const futuresRiskClass = computed(() => futuresRiskMetrics.value.riskLevel.textClass);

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
                 if (updateFuturesBasePrice) updateFuturesBasePrice(pos);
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

    const stopFuturesListeners = () => {
        if (unsubscribeFuturesPositions) { unsubscribeFuturesPositions(); unsubscribeFuturesPositions = null; }
        if (unsubscribeFuturesMargin) { unsubscribeFuturesMargin(); unsubscribeFuturesMargin = null; }
        if (unsubscribeFuturesTransactions) { unsubscribeFuturesTransactions(); unsubscribeFuturesTransactions = null; }
        if (unsubscribeFuturesFees) { unsubscribeFuturesFees(); unsubscribeFuturesFees = null; }
    };

    return {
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
    };
}
