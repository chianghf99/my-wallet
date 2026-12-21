// js/composables/useFunds.js
// 共同基金監聽、CRUD、鉅亨網搜尋綁定、淨值更新與定期定額加碼（含活存連動與 fund_buy 紀錄）

import { db } from '../firebase-config.js';
import { getLocalDate } from '../utils/format.js';
import { calcFundsCostTwd } from '../utils/valuation.js';
import {
    cnyesFundSearchUrl,
    cnyesFundDetailUrl,
    parseCnyesFundSearch,
    parseCnyesFundQuote,
    calcFundMarketValue,
    isAutoTrackedFund,
    applyFundDcaAddition
} from '../utils/funds.js';
import { CF_PROXY } from './usePriceFetcher.js';
import {
    user,
    exchangeRate,
    lastUpdated,
    mutualFundList,
    showMutualFundModal,
    mutualFundForm,
    fundsLoading,
    fundSearchQuery,
    fundSearchResults,
    fundSearching,
    fundSearchError,
    showFundDcaModal,
    fundDcaForm
} from '../store/index.js';

const { computed } = Vue;

export function useFunds({
    portfolio,
    clearFormErrors,
    validateForm,
    showToast,
    toastOk,
    toastErr,
    saveDailySnapshot,
    fetchExchangeRate
}) {
    // --- 基金計算屬性 ---
    const mutualFundTotalCost = computed(() => calcFundsCostTwd(mutualFundList.value, exchangeRate.value));
    const mutualFundTotalValue = computed(() => portfolio.value.fundsValue);
    const mutualFundTotalPnL = computed(() => mutualFundTotalValue.value - mutualFundTotalCost.value);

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

    const stopMutualFundsListener = () => {
        if (unsubscribeMutualFunds) {
            unsubscribeMutualFunds();
            unsubscribeMutualFunds = null;
        }
    };

    return {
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
    };
}
