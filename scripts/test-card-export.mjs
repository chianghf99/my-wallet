// 卡片管家 Markdown 匯出純函式的回歸測試（js/utils/card-export.js）
//
// 所有測試資料皆為虛構假資料 —— my-wallet 是 public repo，嚴禁寫入真實卡號、金額或個資。
//
// 執行：
//   node scripts/test-card-export.mjs

const SOURCE = 'js/utils/card-export.js';

const readSource = async (relPath) => {
    if (typeof globalThis.readFile === 'function') return globalThis.readFile(relPath);
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
    return readFileSync(join(repo, relPath), 'utf8');
};

const src = await readSource(SOURCE);
const sandbox = {};
new Function('globalThis', src)(sandbox);
const {
    escapeMdCell,
    formatLocalDate,
    formatLocalDateTime,
    buildCreditCardMarkdown
} = sandbox.CardExport || {};

let failures = 0;
const expect = (name, actual, want) => {
    if (JSON.stringify(actual) !== JSON.stringify(want)) {
        failures++;
        console.log(`❌ ${name}\n     實得 ${JSON.stringify(actual)}\n     期望 ${JSON.stringify(want)}`);
    } else {
        console.log(`✅ ${name}`);
    }
};

const expectTrue = (name, cond, detail = '') => {
    if (!cond) {
        failures++;
        console.log(`❌ ${name}${detail ? `\n     ${detail}` : ''}`);
    } else {
        console.log(`✅ ${name}`);
    }
};

if (typeof buildCreditCardMarkdown !== 'function') {
    console.log('❌ 載不到 buildCreditCardMarkdown');
    if (typeof process !== 'undefined' && process.exit) process.exit(1);
}

// 1. 日期格式化（本地時間，含零補齊）
const fixedDate = new Date(2026, 0, 5, 3, 7, 0); // 2026-01-05 03:07 本地時間
expect('formatLocalDate 零補齊', formatLocalDate(fixedDate), '2026-01-05');
expect('formatLocalDateTime 零補齊', formatLocalDateTime(fixedDate), '2026-01-05 03:07');

// 2. escapeMdCell
expect('escapeMdCell null → -', escapeMdCell(null), '-');
expect('escapeMdCell 空白 → -', escapeMdCell('   '), '-');
expect('escapeMdCell 跳脫豎線與換行', escapeMdCell('第一行|A\r\n第二行\n第三行'), '第一行\\|A<br>第二行<br>第三行');

// 3. 空資料輸出
const emptyMd = buildCreditCardMarkdown({ cards: [], bills: [], exportedAt: fixedDate });
expectTrue('空資料包含標題', emptyMd.startsWith('# 卡片管家資料備份\n'));
expectTrue('空資料包含匯出時間', emptyMd.includes('- 匯出時間：2026-01-05 03:07'));
expectTrue('空資料總卡片數 0', emptyMd.includes('- 總卡片數：0 張（跨 0 家銀行）'));
expectTrue('空資料總信用額度未設定', emptyMd.includes('- 總信用額度：未設定'));
expectTrue('空資料卡片提示', emptyMd.includes('（尚無卡片資料）'));
expectTrue('空資料待繳提示', emptyMd.includes('（目前無待繳帳單）'));
expectTrue('空資料歷史提示', emptyMd.includes('（尚無歷史帳單）'));
expectTrue('空資料統計提示', emptyMd.includes('（尚無帳單資料）'));
expectTrue('空資料末尾單一換行', emptyMd.endsWith('\n') && !emptyMd.endsWith('\n\n'));

// 4. 完整假資料（含分組、跳脫、隱私、排序、統計）
const fakeCards = [
    {
        id: 'c1',
        name: '範例銀行 回饋卡',
        nickname: '日常卡|備用',
        org: 'VISA',
        last4: '1234',
        expiry: '12/30',
        day: 5,
        dueDay: 20,
        autopayFrom: '00001',
        limit: 100000,
        ticket: '愛金卡',
        notes: '第一行\n第二行 | 說明',
        enc_address: 'U2FsdGVkX1_FAKE_CIPHERTEXT'
    },
    {
        id: 'c2',
        name: '範例銀行 旅遊卡',
        nickname: '',
        org: '',
        last4: '',
        expiry: '',
        day: '',
        dueDay: '',
        autopayFrom: '',
        limit: 100000,
        ticket: '',
        notes: '',
        enc_address: 'U2FsdGVkX1_SECOND_CIPHERTEXT'
    }
];

const fakeGrouped = [
    {
        bank: '範例銀行',
        cards: [
            { displayName: '回饋卡', ...fakeCards[0] },
            { displayName: '旅遊卡', ...fakeCards[1] }
        ]
    }
];

const fakeBills = [
    { id: 'b1', name: '範例銀行', amount: 1500, date: '2026-12-28', status: 'unpaid', source: 'billbot' },
    { id: 'b2', name: '測試銀行', amount: 500, date: '未知日期', status: 'unpaid' },
    { id: 'b3', name: '測試銀行', amount: 1000, date: '2026-12-15', status: 'unpaid' },
    { id: 'b4', name: '範例銀行', amount: 2000, date: '2025-11-10', status: 'paid' },
    { id: 'b5', name: '範例銀行', amount: 3000, date: '2026-10-05', status: 'paid' },
    { id: 'b6', name: '測試銀行', amount: 2000, date: '2026-11-20', status: 'paid' }
];

let addressCalls = 0;
const fakeGetAddress = (card) => {
    addressCalls++;
    return card.id === 'c1' ? '台北市測試路1號' : '解密失敗';
};
const fakeGetExpiry = (card) => card.expiry || '';
const fakeOfficialBank = (name) => name === '測試銀行' ? '測試商業銀行' : name;

// 4a. 預設隱藏通訊地址
const hiddenMd = buildCreditCardMarkdown({
    cards: fakeCards,
    bills: fakeBills,
    groupedCards: fakeGrouped,
    totalCardsLimit: 100000,
    exportedAt: fixedDate,
    includeAddress: false,
    getCardAddress: fakeGetAddress,
    getCardExpiry: fakeGetExpiry,
    getOfficialBankName: fakeOfficialBank
});

expect('includeAddress=false 不呼叫 getCardAddress', addressCalls, 0);
expectTrue('隱藏模式不包含通訊地址欄', !hiddenMd.includes('| 通訊地址 |'));
expectTrue('隱藏模式標註已隱藏', hiddenMd.includes('- 通訊地址：已隱藏（保護隱私）'));
expectTrue('絕不洩漏 enc_address 密文', !hiddenMd.includes('U2FsdGVkX1_'));
expectTrue('採用傳入的去重總額度', hiddenMd.includes('- 總信用額度：NT$ 100,000'));
expectTrue('銀行群組標題含額度', hiddenMd.includes('### 範例銀行（額度 NT$ 100,000）'));
expectTrue('末四碼用反引號包裹', hiddenMd.includes('| `1234` |'));
expectTrue('結帳／繳款日格式', hiddenMd.includes('| 每月 5 日 | 每月 20 日 |'));
expectTrue('愛金卡補註 icash', hiddenMd.includes('| 愛金卡 (icash) |'));
expectTrue('跳脫暱稱豎線', hiddenMd.includes('| 日常卡\\|備用 |'));
expectTrue('跳脫備註換行與豎線', hiddenMd.includes('| 第一行<br>第二行 \\| 說明 |'));
expectTrue('空欄位顯示 -', hiddenMd.includes('| 旅遊卡 | - | - | - | - | - | - | - | - | - |'));

// 檢查待繳排序：2026-12-15 -> 2026-12-28 -> 未知日期
const idxB3 = hiddenMd.indexOf('| 測試銀行 | 1,000 | 2026-12-15 | 手動 |');
const idxB1 = hiddenMd.indexOf('| 範例銀行 | 1,500 | 2026-12-28 | 自動匯入 |');
const idxB2 = hiddenMd.indexOf('| 測試銀行 | 500 | 未知日期 | 手動 |');
expectTrue('待繳帳單依日期升冪且未知日期排最後', idxB3 !== -1 && idxB1 !== -1 && idxB2 !== -1 && idxB3 < idxB1 && idxB1 < idxB2);
expectTrue('待繳總計正確', hiddenMd.includes('**待繳總計：NT$ 3,000（共 3 筆）**'));

// 檢查歷史年度分組降冪與同年度降冪
const idx2026 = hiddenMd.indexOf('### 2026 年（共 2 筆，合計 NT$ 5,000）');
const idx2025 = hiddenMd.indexOf('### 2025 年（共 1 筆，合計 NT$ 2,000）');
const idxB6 = hiddenMd.indexOf('| 測試銀行 | 2,000 | 2026-11-20 | 已繳 |');
const idxB5 = hiddenMd.indexOf('| 範例銀行 | 3,000 | 2026-10-05 | 已繳 |');
expectTrue('歷史帳單年份降冪', idx2026 !== -1 && idx2025 !== -1 && idx2026 < idx2025);
expectTrue('同年度歷史帳單日期降冪', idxB6 !== -1 && idxB5 !== -1 && idxB6 < idxB5);

// 檢查消費統計：總額 10,000（範例銀行 6,500 = 65.0%、測試商業銀行 3,500 = 35.0%）
const idxStatBank1 = hiddenMd.indexOf('| 範例銀行 | 3 | 6,500 | 65.0% |');
const idxStatBank2 = hiddenMd.indexOf('| 測試商業銀行 | 3 | 3,500 | 35.0% |');
expectTrue('依銀行彙總加總、正規化與佔比降冪正確', idxStatBank1 !== -1 && idxStatBank2 !== -1 && idxStatBank1 < idxStatBank2);
expectTrue('依年度彙總 2026 正確', hiddenMd.includes('| 2026 年 | 4 | 7,500 |'));
expectTrue('依年度彙總 2025 正確', hiddenMd.includes('| 2025 年 | 1 | 2,000 |'));
expectTrue('依年度彙總未知年份正確', hiddenMd.includes('| 未知年份 | 1 | 500 |'));

// 檢查每行卡片表格欄位數未被豎線破壞（扣除跳脫的 \|）
const cardSection = hiddenMd.split('## 待繳帳單')[0];
const tableLines = cardSection.split('\n').filter((line) => line.startsWith('|'));
const colCounts = tableLines.map((line) => line.replace(/\\\|/g, '').split('|').length - 2);
expectTrue('隱藏模式卡片表格每列固定 10 欄', colCounts.length === 4 && colCounts.every((c) => c === 10), `實得欄數: ${JSON.stringify(colCounts)}`);

// 4b. 開啟包含通訊地址
const shownMd = buildCreditCardMarkdown({
    cards: fakeCards,
    bills: fakeBills,
    groupedCards: fakeGrouped,
    totalCardsLimit: 100000,
    exportedAt: fixedDate,
    includeAddress: true,
    getCardAddress: fakeGetAddress,
    getCardExpiry: fakeGetExpiry,
    getOfficialBankName: fakeOfficialBank
});

expect('includeAddress=true 會呼叫 getCardAddress', addressCalls, 2);
expectTrue('顯示模式標註已包含', shownMd.includes('- 通訊地址：已包含（明文）'));
expectTrue('顯示模式含通訊地址欄', shownMd.includes('| 通訊地址 |'));
expectTrue('顯示模式呈現解密後地址', shownMd.includes('| 台北市測試路1號 |'));
expectTrue('解密失敗轉為（未解鎖）', shownMd.includes('| （未解鎖） |'));

// 5. 全部金額為 0 時佔比顯示 0.0%
const zeroMd = buildCreditCardMarkdown({
    cards: [],
    bills: [{ id: 'z1', name: '範例銀行', amount: 0, date: '2026-01-01', status: 'paid' }],
    exportedAt: fixedDate
});
expectTrue('總額為 0 時佔比顯示 0.0%', zeroMd.includes('| 範例銀行 | 1 | 0 | 0.0% |'));

if (failures > 0) {
    console.log(`\n共 ${failures} 項失敗`);
    if (typeof process !== 'undefined' && process.exit) process.exit(1);
} else {
    console.log('\n全部通過');
}
