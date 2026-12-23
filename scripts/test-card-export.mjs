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
    buildCreditCardMarkdown,
    buildCreditCardWorkbookData,
    buildXlsxBytes,
    buildCreditCardXlsx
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

// 6. Excel 工作表資料結構驗證（buildCreditCardWorkbookData）
const excelCards = [
    {
        id: 'e1',
        name: '範例銀行 主卡',
        nickname: '日常',
        org: 'VISA',
        last4: '0123',
        expiry: '08/30',
        day: 5,
        dueDay: 20,
        autopayFrom: '00001',
        limit: 120000,
        ticket: '愛金卡',
        notes: '特殊字元 <>&"\'\x00\x0B 測試',
        enc_address: 'U2FsdGVkX1_EXCEL_FAKE_CIPHER'
    },
    {
        id: 'e2',
        name: '範例銀行 副卡',
        nickname: '',
        org: 'Mastercard',
        last4: '0099',
        expiry: '',
        day: '',
        dueDay: '',
        autopayFrom: '',
        limit: '',
        ticket: '',
        notes: '',
        enc_address: 'U2FsdGVkX1_EXCEL_FAKE_CIPHER_2'
    }
];
const excelGrouped = [
    {
        bank: '範例銀行',
        cards: [
            { displayName: '主卡', ...excelCards[0] },
            { displayName: '副卡', ...excelCards[1] }
        ]
    }
];

let excelAddrCalls = 0;
const fakeExcelGetAddress = (card) => {
    excelAddrCalls++;
    return card.id === 'e1' ? '台北市加密測試路9號' : '解密失敗';
};

const wbHidden = buildCreditCardWorkbookData({
    cards: excelCards,
    bills: fakeBills,
    groupedCards: excelGrouped,
    totalCardsLimit: 120000,
    exportedAt: fixedDate,
    includeAddress: false,
    getCardAddress: fakeExcelGetAddress,
    getCardExpiry: fakeGetExpiry,
    getOfficialBankName: fakeOfficialBank
});

expect('Excel 工作表名稱清單', wbHidden.map((s) => s.name), ['總覽', '卡片清單', '帳單明細', '消費統計']);
expect('Excel includeAddress=false 不呼叫 getCardAddress', excelAddrCalls, 0);

const cardSheetHidden = wbHidden[1].rows;
expectTrue('Excel 隱藏模式卡片清單不含通訊地址欄', !cardSheetHidden[0].some((c) => c.v === '通訊地址'));
expect('Excel 末四碼維持字串保留前導零', cardSheetHidden[1][4], '0123');
expect('Excel 自動扣款帳戶維持字串保留前導零', cardSheetHidden[1][9], '00001');
expect('Excel 信用額度為數值物件 s=2', cardSheetHidden[1][6], { v: 120000, s: 2 });
expect('Excel 結帳日為數值', cardSheetHidden[1][7], 5);
expect('Excel 繳款日為數值', cardSheetHidden[1][8], 20);
expect('Excel 愛金卡補註 icash', cardSheetHidden[1][10], '愛金卡 (icash)');
expect('Excel 空額度為空字串', cardSheetHidden[2][6], '');

const billSheet = wbHidden[2].rows;
expect('Excel 帳單明細表頭', billSheet[0].map((c) => c.v), ['狀態', '繳款截止日', '銀行／卡片', '正規化銀行', '金額 (NT$)', '來源']);
expectTrue('Excel 帳單明細待繳升冪在前', billSheet[1][0] === '待繳' && billSheet[1][1] === '2026-12-15' && billSheet[2][1] === '2026-12-28' && billSheet[3][1] === '未知日期');
expectTrue('Excel 帳單明細自動匯入標記', billSheet[2][5] === '自動匯入' && billSheet[1][5] === '手動');
expectTrue('Excel 帳單明細歷史降冪在後', billSheet[4][0] === '已繳' && billSheet[4][1] === '2026-11-20' && billSheet[5][1] === '2026-10-05' && billSheet[6][1] === '2025-11-10');
expect('Excel 帳單金額為數值物件 s=2', billSheet[1][4], { v: 1000, s: 2 });

const statsSheet = wbHidden[3].rows;
expect('Excel 消費統計年度合計筆數與總額', statsSheet[4], [{ v: '合計', s: 1 }, { v: 6, s: 4 }, { v: 10000, s: 4 }]);
expect('Excel 消費統計銀行佔比為小數', statsSheet[7][3], { v: 0.65, s: 3 });

const wbZero = buildCreditCardWorkbookData({
    cards: [],
    bills: [{ id: 'z1', name: '範例銀行', amount: 0, date: '2026-01-01', status: 'paid' }],
    exportedAt: fixedDate
});
expect('Excel 總額為 0 時佔比為 0 不出現 NaN', wbZero[3].rows[5][3], { v: 0, s: 3 });

const wbShown = buildCreditCardWorkbookData({
    cards: excelCards,
    bills: fakeBills,
    groupedCards: excelGrouped,
    totalCardsLimit: 120000,
    exportedAt: fixedDate,
    includeAddress: true,
    getCardAddress: fakeExcelGetAddress,
    getCardExpiry: fakeGetExpiry,
    getOfficialBankName: fakeOfficialBank
});
expect('Excel includeAddress=true 會呼叫 getCardAddress', excelAddrCalls, 2);
expect('Excel 顯示模式通訊地址欄存在', wbShown[1].rows[0][12], { v: '通訊地址', s: 1 });
expect('Excel 顯示模式呈現解密後地址', wbShown[1].rows[1][12], '台北市加密測試路9號');
expect('Excel 解密失敗轉為（未解鎖）', wbShown[1].rows[2][12], '（未解鎖）');

// 7. XLSX 二進位 ZIP 結構、CRC-32 與 XML 跳脫驗證
const crc32Check = (bytes) => {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
        c ^= bytes[i];
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
};

const parseZipEntries = (bytes) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const dec = new TextDecoder('utf-8');
    let eocdOffset = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
        if (view.getUint32(i, true) === 0x06054B50) {
            eocdOffset = i;
            break;
        }
    }
    if (eocdOffset === -1) throw new Error('找不到 ZIP EOCD');
    const totalEntries = view.getUint16(eocdOffset + 10, true);
    let cdPos = view.getUint32(eocdOffset + 16, true);
    const entries = {};
    for (let i = 0; i < totalEntries; i++) {
        if (view.getUint32(cdPos, true) !== 0x02014B50) throw new Error('Central Directory signature 錯誤');
        const expectedCrc = view.getUint32(cdPos + 16, true);
        const compSize = view.getUint32(cdPos + 20, true);
        const nameLen = view.getUint16(cdPos + 28, true);
        const extraLen = view.getUint16(cdPos + 30, true);
        const commentLen = view.getUint16(cdPos + 32, true);
        const localOffset = view.getUint32(cdPos + 42, true);
        const name = dec.decode(bytes.subarray(cdPos + 46, cdPos + 46 + nameLen));
        cdPos += 46 + nameLen + extraLen + commentLen;

        if (view.getUint32(localOffset, true) !== 0x04034B50) throw new Error('Local Header signature 錯誤');
        const lNameLen = view.getUint16(localOffset + 26, true);
        const lExtraLen = view.getUint16(localOffset + 28, true);
        const dataStart = localOffset + 30 + lNameLen + lExtraLen;
        const data = bytes.subarray(dataStart, dataStart + compSize);
        entries[name] = { data, expectedCrc, actualCrc: crc32Check(data), text: dec.decode(data) };
    }
    return entries;
};

const xlsxHidden = buildCreditCardXlsx({
    cards: excelCards,
    bills: fakeBills,
    groupedCards: excelGrouped,
    totalCardsLimit: 120000,
    exportedAt: fixedDate,
    includeAddress: false,
    getCardAddress: fakeExcelGetAddress,
    getCardExpiry: fakeGetExpiry,
    getOfficialBankName: fakeOfficialBank
});

expectTrue('XLSX 輸出為 Uint8Array 且含 PK\\x03\\x04 檔頭', xlsxHidden instanceof Uint8Array && xlsxHidden[0] === 0x50 && xlsxHidden[1] === 0x4B && xlsxHidden[2] === 0x03 && xlsxHidden[3] === 0x04);

const zipEntries = parseZipEntries(xlsxHidden);
const expectedFiles = [
    '[Content_Types].xml',
    '_rels/.rels',
    'xl/workbook.xml',
    'xl/_rels/workbook.xml.rels',
    'xl/styles.xml',
    'xl/worksheets/sheet1.xml',
    'xl/worksheets/sheet2.xml',
    'xl/worksheets/sheet3.xml',
    'xl/worksheets/sheet4.xml'
];
expect('XLSX 內含完整 9 個 OOXML 檔案', Object.keys(zipEntries).sort(), expectedFiles.slice().sort());
expectTrue('XLSX 所有檔案 CRC-32 完全吻合', expectedFiles.every((f) => zipEntries[f].actualCrc === zipEntries[f].expectedCrc));

const sheet2Xml = zipEntries['xl/worksheets/sheet2.xml'].text;
expectTrue('XML 跳脫 <>&"\' 正確', sheet2Xml.includes('特殊字元 &lt;&gt;&amp;&quot;&apos; 測試'));
expectTrue('XML 過濾非法控制字元 \\x00 與 \\x0B', !/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(sheet2Xml));
expectTrue('XLSX 隱藏模式絕不洩漏 enc_address 密文', expectedFiles.every((f) => !zipEntries[f].text.includes('U2FsdGVkX1_')));
expectTrue('styles.xml 保留 fillId 0=none, 1=gray125, 2=solid', zipEntries['xl/styles.xml'].text.includes('<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'));

// 8. 工作表名稱清洗與重複防呆
const customBytes = buildXlsxBytes([
    { name: '非法:字元/名稱?*[]超過三十一字元ABCDEFGHIJKLMNOPQRSTUVWXYZ', rows: [['OK']] },
    { name: '非法:字元/名稱?*[]超過三十一字元ABCDEFGHIJKLMNOPQRSTUVWXYZ', rows: [['DUP']] }
], fixedDate);
const customEntries = parseZipEntries(customBytes);
expectTrue('工作表名稱自動清洗、截斷至 31 字元並去重', customEntries['xl/workbook.xml'].text.includes('name="非法字元名稱超過三十一字元ABCDEFGHIJKLMNOPQR"') && customEntries['xl/workbook.xml'].text.includes('name="非法字元名稱超過三十一字元ABCDEFGHIJKLMNOP_2"'));

// 9. skipped（「此期無帳單」）不計入已繳筆數與消費統計，狀態顯示「略過」
const billsWithSkipped = [
    ...fakeBills,
    { id: 's1', name: '範例銀行 - 無帳單', amount: 0, date: '2026-12-01', status: 'skipped' }
];
const mdWithSkipped = buildCreditCardMarkdown({
    cards: fakeCards,
    bills: billsWithSkipped,
    groupedCards: fakeGrouped,
    totalCardsLimit: 100000,
    exportedAt: fixedDate,
    getOfficialBankName: fakeOfficialBank
});
expectTrue('MD skipped 顯示為略過而非英文', mdWithSkipped.includes('| 範例銀行 - 無帳單 | 0 | 2026-12-01 | 略過 |') && !mdWithSkipped.includes('| skipped |'));
expectTrue('MD 歷史已繳筆數排除 skipped', mdWithSkipped.includes('- 歷史已繳帳單：3 筆，合計 NT$ 7,000'));
expectTrue('MD 消費統計 2026 筆數排除 skipped', mdWithSkipped.includes('| 2026 年 | 4 | 7,500 |'));
expectTrue('MD 依銀行彙總筆數排除 skipped', mdWithSkipped.includes('| 範例銀行 | 3 | 6,500 | 65.0% |'));

const wbWithSkipped = buildCreditCardWorkbookData({
    cards: excelCards,
    bills: billsWithSkipped,
    groupedCards: excelGrouped,
    totalCardsLimit: 120000,
    exportedAt: fixedDate,
    getOfficialBankName: fakeOfficialBank
});
expect('Excel 總覽歷史已繳筆數排除 skipped', wbWithSkipped[0].rows[7][1], { v: 3, s: 2 });
expectTrue('Excel 帳單明細 skipped 狀態顯示略過', wbWithSkipped[2].rows.some((r) => r[0] === '略過' && r[2] === '範例銀行 - 無帳單'));
expect('Excel 消費統計年度合計排除 skipped', wbWithSkipped[3].rows[4], [{ v: '合計', s: 1 }, { v: 6, s: 4 }, { v: 10000, s: 4 }]);

const wbOnlySkipped = buildCreditCardWorkbookData({
    cards: [],
    bills: [{ id: 's2', name: '範例銀行', amount: 0, date: '2026-12-01', status: 'skipped' }],
    exportedAt: fixedDate
});
expectTrue('Excel 僅有 skipped 時顯示尚無帳單資料', wbOnlySkipped[3].rows.some((r) => r[0] === '（尚無帳單資料）'));

if (failures > 0) {
    console.log(`\n共 ${failures} 項失敗`);
    if (typeof process !== 'undefined' && process.exit) process.exit(1);
} else {
    console.log('\n全部通過');
}
