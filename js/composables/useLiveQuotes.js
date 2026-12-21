// js/composables/useLiveQuotes.js
// 即時報價串流（Firebase RTDB）：僅更新 Vue 記憶體與閃爍動畫，絕不寫入 Firestore 或快照。

import { rtdb } from '../firebase-config.js';
import {
    buildSubscriptionPayload,
    resolveLiveStockUpdate,
    resolveLiveFuturesUpdate,
    classifyBridgeHealth
} from '../utils/live-quotes.js';
import { user, stocks, futuresPositions } from '../store/index.js';

const { ref, computed } = Vue;

export function useLiveQuotes({ usMarketSession, showToast, toastErr }) {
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

    // 封裝私有基底價 Map，讓外部（saveDailySnapshot / usePriceFetcher / useFutures）透過方法存取
    const updateStockBasePrice = (stock) => {
        if (!stock || !stock.id) return;
        _stockBasePrices.set(stock.id, {
            currentPrice: stock.currentPrice,
            previousClose: stock.previousClose,
            extendedPrice: stock.extendedPrice ?? null,
            extendedBasePrice: stock.extendedBasePrice ?? null,
            extendedUpdatedAt: stock.extendedUpdatedAt ?? null,
            priceUpdatedAt: stock.priceUpdatedAt ?? null
        });
    };

    const updateFuturesBasePrice = (pos) => {
        if (!pos || !pos.id) return;
        _futuresBasePrices.set(pos.id, {
            currentPrice: pos.currentPrice,
            previousClose: pos.previousClose ?? null,
            priceUpdatedAt: pos.priceUpdatedAt ?? null
        });
    };

    const hasStockBasePrices = () => _stockBasePrices.size > 0;
    const getBaseStockPrice = (id) => _stockBasePrices.get(id);
    const getBaseFuturesPrice = (id) => _futuresBasePrices.get(id);

    return {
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
    };
}
