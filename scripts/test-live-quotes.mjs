// js/utils/live-quotes.js 的測試
//
// 執行：node scripts/test-live-quotes.mjs

import {
    encodeRtdbKey,
    decodeRtdbKey,
    normalizeTwSymbol,
    buildSubscriptionPayload,
    resolveLiveStockUpdate,
    resolveLiveFuturesUpdate,
    classifyBridgeHealth
} from '../js/utils/live-quotes.js';

let fail = 0;
const check = (name, actual, expected) => {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (!ok) {
        fail++;
        console.log(`❌ ${name}\n     實得 ${JSON.stringify(actual)}\n     期望 ${JSON.stringify(expected)}`);
    } else {
        console.log(`✅ ${name}`);
    }
};

// --- RTDB Key 編解碼（處理 BRK.B 等含點號代號） ---
check('encodeRtdbKey: BRK.B → BRK_DOT_B', encodeRtdbKey('brk.b'), 'BRK_DOT_B');
check('decodeRtdbKey: BRK_DOT_B → BRK.B', decodeRtdbKey('BRK_DOT_B'), 'BRK.B');
check('encodeRtdbKey: NVDA 不變', encodeRtdbKey('NVDA'), 'NVDA');

// --- 台股代號正規化 ---
check('normalizeTwSymbol: 2330.TW → 2330', normalizeTwSymbol('2330.TW'), '2330');
check('normalizeTwSymbol: 6488.two → 6488', normalizeTwSymbol('6488.two'), '6488');

// --- 訂閱清單建構：只含代號、過濾零股、去重並排序 ---
const subPayload = buildSubscriptionPayload(
    [
        { symbol: '2330.TW', currency: 'TWD', marketType: 'tse', shares: 1000, avgCost: 900 },
        { symbol: '2330', currency: 'TWD', marketType: 'tse', shares: 500 },
        { symbol: '0050', currency: 'TWD', marketType: 'tse', shares: 0 }, // 已清倉不訂
        { symbol: 'NVDA', currency: 'USD', marketType: 'us', shares: 10 },
        { symbol: 'BRK.B', currency: 'USD', shares: 2 },
        { symbol: 'AAPL', currency: 'USD', marketType: 'us', shares: 0 }
    ],
    [
        { symbol: 'TX', contracts: 1, expiry: '2026-12-16' },
        { symbol: 'TX', contracts: 2, expiry: '2027-01-20' },
        { symbol: 'MTX', contracts: 0, expiry: '2026-12-16' }
    ]
);
check('訂閱清單：只含有效持股與期貨代號，無金額/股數', subPayload, {
    tw: ['2330'],
    us: ['BRK.B', 'NVDA'],
    futures: ['TX']
});

// --- 台股即時價解析 ---
const liveData = {
    heartbeatAt: 1700000000000,
    sources: { tw: 'live', us: 'idle', futures: 'live' },
    tw: {
        '2330': { p: 1085, pc: 1070, ts: 1700000000100 }
    },
    us: {
        NVDA: { p: 142.5, pc: 140.0, ext: 143.8, ts: 1700000000200 },
        BRK_DOT_B: { p: 465.2, pc: 463.0, ts: 1700000000300 }
    },
    futures: {
        TX: { p: 23150, pc: 23000, contractMonth: '202612', session: 'day', ts: 1700000000400 },
        TX_202701: { p: 23220, contractMonth: '202701', session: 'day', ts: 1700000000450 }
    }
};

check('台股即時價解析',
    resolveLiveStockUpdate({ symbol: '2330.TW', currency: 'TWD', marketType: 'tse', currentPrice: 1070 }, liveData, null),
    { currentPrice: 1085, previousClose: 1070, ts: 1700000000100 }
);

// --- 美股正規盤 vs 盤外雙軌分離 ---
check('美股正規盤：更新 currentPrice 與 previousClose',
    resolveLiveStockUpdate(
        { symbol: 'NVDA', currency: 'USD', marketType: 'us', currentPrice: 140.0 },
        liveData,
        { code: 'regular', isExtended: false, isTrading: true }
    ),
    { currentPrice: 142.5, previousClose: 140.0, ts: 1700000000200 }
);

check('美股點號代號（BRK.B）正規盤讀取',
    resolveLiveStockUpdate(
        { symbol: 'BRK.B', currency: 'USD', marketType: 'us', currentPrice: 463.0 },
        liveData,
        { code: 'regular', isExtended: false, isTrading: true }
    ),
    { currentPrice: 465.2, previousClose: 463.0, ts: 1700000000300 }
);

check('美股盤後/盤前/夜盤：雙軌同時對齊正規盤收盤與盤外價',
    resolveLiveStockUpdate(
        { symbol: 'NVDA', currency: 'USD', marketType: 'us', currentPrice: 140.0 },
        liveData,
        { code: 'after', isExtended: true, isTrading: true }
    ),
    {
        currentPrice: 142.5,
        previousClose: 140.0,
        extendedPrice: 143.8,
        extendedBasePrice: 142.5,
        extendedUpdatedAt: 1700000000200,
        ts: 1700000000200
    }
);

check('美股休市時段：對齊正規盤最新官方收盤，但不帶入盤外價',
    resolveLiveStockUpdate(
        { symbol: 'NVDA', currency: 'USD', marketType: 'us', currentPrice: 140.0 },
        liveData,
        { code: 'weekend', isExtended: false, isTrading: false }
    ),
    { currentPrice: 142.5, previousClose: 140.0, ts: 1700000000200 }
);

// --- 期貨近月與特定月份解析 ---
check('期貨近月契約更新（含 previousClose）',
    resolveLiveFuturesUpdate({ symbol: 'TX', expiry: '2026-12-16' }, liveData),
    { currentPrice: 23150, session: 'day', ts: 1700000000400, previousClose: 23000 }
);
check('期貨指定遠月契約（2027-01）優先取對應月份',
    resolveLiveFuturesUpdate({ symbol: 'TX', expiry: '2027-01-20' }, liveData),
    { currentPrice: 23220, session: 'day', ts: 1700000000450 }
);
check('期貨遠月找不到對應月份且近月月份不符時不亂套',
    resolveLiveFuturesUpdate({ symbol: 'TX', expiry: '2027-03-17' }, liveData),
    null
);

// --- 橋接器健康狀態 ---
check('橋接器健康：有任一 source 為 live 且心跳在 90s 內 → live',
    classifyBridgeHealth(liveData, 1700000045000),
    'live'
);
check('橋接器健康：心跳在 90s 內但全部 source 為 idle → idle',
    classifyBridgeHealth({ heartbeatAt: 1700000000000, sources: { tw: 'idle', us: 'idle', futures: 'idle' } }, 1700000045000),
    'idle'
);
check('橋接器健康：心跳超過 90s → offline',
    classifyBridgeHealth(liveData, 1700000095000),
    'offline'
);
check('橋接器健康：無資料 → offline',
    classifyBridgeHealth(null, 1700000000000),
    'offline'
);
check('橋接器健康：有備援 live 但來源有 error → degraded',
    classifyBridgeHealth({
        heartbeatAt: 1700000000000,
        sources: { tw: 'error', us: 'live', futures: 'live' },
        shioaji: { status: 'error', error: '401 expired' }
    }, 1700000030000),
    'degraded'
);
check('橋接器健康：全部 live 但 shioaji 處於 degraded → degraded',
    classifyBridgeHealth({
        heartbeatAt: 1700000000000,
        sources: { tw: 'idle', us: 'live', futures: 'live' },
        shioaji: { status: 'degraded', error: '無即時跳動' }
    }, 1700000030000),
    'degraded'
);
check('橋接器健康：無 live 且有 error 或 shioaji error → error',
    classifyBridgeHealth({
        heartbeatAt: 1700000000000,
        sources: { tw: 'error', us: 'idle', futures: 'idle' },
        shioaji: { status: 'error', error: '401 expired' }
    }, 1700000030000),
    'error'
);

// --- priceUpdatedAt 防倒蓋：RTDB 過期報價不得覆蓋較新的 Firestore 手動更新 ---
check('台股：RTDB ts 早於 priceUpdatedAt 時忽略（回傳 null）',
    resolveLiveStockUpdate(
        { symbol: '2330.TW', currency: 'TWD', marketType: 'tse', currentPrice: 1090, priceUpdatedAt: 1700000000500 },
        liveData,
        null
    ),
    null
);
check('美股：RTDB ts 早於 priceUpdatedAt 時忽略（回傳 null）',
    resolveLiveStockUpdate(
        { symbol: 'NVDA', currency: 'USD', marketType: 'us', currentPrice: 145.0, priceUpdatedAt: 1700000000500 },
        liveData,
        { code: 'regular', isExtended: false, isTrading: true }
    ),
    null
);
check('美股：RTDB ts 晚於或等於 priceUpdatedAt 時正常套用',
    resolveLiveStockUpdate(
        { symbol: 'NVDA', currency: 'USD', marketType: 'us', currentPrice: 141.0, priceUpdatedAt: 1700000000200 },
        liveData,
        { code: 'regular', isExtended: false, isTrading: true }
    ),
    { currentPrice: 142.5, previousClose: 140.0, ts: 1700000000200 }
);
check('期貨：RTDB ts 早於 priceUpdatedAt 時忽略（回傳 null）',
    resolveLiveFuturesUpdate(
        { symbol: 'TX', expiry: '2026-12-16', currentPrice: 23200, priceUpdatedAt: 1700000000500 },
        liveData
    ),
    null
);

if (fail > 0) {
    console.log(`\n❌ 共 ${fail} 項失敗`);
    process.exit(1);
}
console.log('\n✅ 即時報價共用邏輯測試全部通過');
