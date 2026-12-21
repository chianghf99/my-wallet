// js/utils/funds.js 的測試
//
// 測資直接取自鉅亨網基金 API（fund.api.cnyes.com）於 2026-12-22 實測回傳：
// 涵蓋 `fundName` 搜尋參數、`<mark>` 標籤剝離、境外基金含逗號代碼編碼、
// 以及 Unix 秒數轉台北日期跨日邊界。
//
// 執行：node scripts/test-funds.mjs

import {
    stripHtmlTags,
    unixSecToTaipeiDate,
    cnyesFundSearchUrl,
    cnyesFundDetailUrl,
    parseCnyesFundSearch,
    parseCnyesFundQuote,
    calcFundMarketValue,
    isAutoTrackedFund,
    applyFundDcaAddition
} from '../js/utils/funds.js';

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

// --- URL 組裝 ---
check('搜尋網址必須使用 fundName 參數',
    cnyesFundSearchUrl('安聯台灣科技').includes('search/fund?fundName=%E5%AE%89%E8%81%AF%E5%8F%B0%E7%81%A3%E7%A7%91%E6%8A%80'),
    true);
check('空白搜尋關鍵字回 null', cnyesFundSearchUrl('   '), null);
check('境內單檔網址',
    cnyesFundDetailUrl('A36004'),
    'https://fund.api.cnyes.com/fund/api/v1/funds/A36004');
check('境外含逗號代碼需 URL 編碼',
    cnyesFundDetailUrl('B20,060'),
    'https://fund.api.cnyes.com/fund/api/v1/funds/B20%2C060');
check('空白代碼回 null', cnyesFundDetailUrl(''), null);

// --- 標籤剝離與日期轉換 ---
check('剝除搜尋結果的 <mark> 標籤',
    stripHtmlTags('<mark>安聯台灣科技</mark>基金'),
    '安聯台灣科技基金');
check('Unix 秒數轉台北日期（UTC 2026-12-20T16:00Z → 台北 2026-12-21）',
    unixSecToTaipeiDate(1797782400),
    '2026-12-21');
check('非法時間戳回空字串',
    [unixSecToTaipeiDate(0), unixSecToTaipeiDate(null), unixSecToTaipeiDate('abc')],
    ['', '', '']);

// --- 搜尋解析 ---
const searchSample = {
    items: {
        data: [
            {
                cnyesId: 'A36004',
                nav: 534.61,
                prevPrice: 531.98,
                change: 2.63,
                displayNameLocal: '<mark>安聯台灣科技</mark>基金',
                priceDate: 1797782400,
                classCurrency: 'TWD',
                classCurrencyLocal: '新台幣'
            },
            {
                cnyesId: '',
                displayNameLocal: '無代碼項目'
            }
        ]
    }
};
check('搜尋解析：剝除 <mark> 並過濾無代碼列',
    parseCnyesFundSearch(searchSample),
    [{
        cnyesId: 'A36004',
        name: '安聯台灣科技基金',
        nav: 534.61,
        prevNav: 531.98,
        change: 2.63,
        navDate: '2026-12-21',
        currency: 'TWD',
        currencyLocal: '新台幣'
    }]);

// --- 單檔淨值解析（境內 + 境外缺 cnyesId）---
const offshoreSample = {
    items: {
        displayNameLocal: '安聯全球永續發展基金-A配息類股(美元)',
        nav: 51.1163,
        change: 0.7067,
        changePercent: 1.4,
        priceDate: 1797523200,
        classCurrency: 'USD',
        classCurrencyName: '美元'
    }
};
check('境外單檔解析：補上 fallbackId 並正確轉幣別與日期',
    parseCnyesFundQuote(offshoreSample, 'B20,060'),
    {
        cnyesId: 'B20,060',
        name: '安聯全球永續發展基金-A配息類股(美元)',
        nav: 51.1163,
        prevNav: 50.4096,
        change: 0.7067,
        changePercent: 1.4,
        navDate: '2026-12-18',
        currency: 'USD'
    });
check('單檔解析：nav 無效回 null',
    parseCnyesFundQuote({ items: { nav: 0 } }, 'A1'),
    null);

// --- 市值換算 ---
check('台幣基金市值四捨五入到整數', calcFundMarketValue(10.5, 534.61, 'TWD'), 5613);
check('美元基金市值保留 2 位小數', calcFundMarketValue(100, 51.1163, 'USD'), 5111.63);
check('單位數或淨值無效回 null',
    [calcFundMarketValue(0, 50, 'TWD'), calcFundMarketValue(10, '', 'TWD')],
    [null, null]);

// --- 自動追蹤判定 ---
check('自動追蹤判定：有代碼且 units > 0 才為 true',
    [
        isAutoTrackedFund({ cnyesId: 'A36004', units: 10 }),
        isAutoTrackedFund({ cnyesId: 'A36004', units: 0 }),
        isAutoTrackedFund({ cnyesId: '', units: 10 }),
        isAutoTrackedFund(null)
    ],
    [true, false, false, false]);

// --- 定期定額／加碼計算 ---
check('加碼：直接填新增單位數',
    applyFundDcaAddition(
        { costBasis: 30000, units: 60, nav: 500, currency: 'TWD' },
        { addedCost: 3000, addedUnits: 5.5, nav: 540 }
    ),
    { costBasis: 33000, units: 65.5, currentValue: 35370, addedCost: 3000, addedUnits: 5.5 });
check('加碼：留空單位數時依金額÷淨值推算 4 位小數',
    applyFundDcaAddition(
        { costBasis: 1000, units: 20, nav: 50, currency: 'USD' },
        { addedCost: 100, addedUnits: '', nav: 51.1163 }
    ),
    { costBasis: 1100, units: 21.9563, currentValue: 1122.32, addedCost: 100, addedUnits: 1.9563 });
check('加碼：缺單位數且無淨值回 null',
    applyFundDcaAddition(
        { costBasis: 1000, units: 0, nav: 0, currency: 'TWD' },
        { addedCost: 3000, addedUnits: '', nav: '' }
    ),
    null);

console.log(fail ? `\n❌ ${fail} 項失敗` : '\n全部通過');
if (typeof process !== 'undefined' && process.exit) process.exit(fail ? 1 : 0);
