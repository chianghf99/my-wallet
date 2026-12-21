// 台灣Pay 核心引擎單元測試（js/utils/twpay.js）
// 全部使用假帳號與假金額 —— my-wallet 是 public repo，不得放任何真實個資。
//
// 執行：
//   node scripts/test-twpay.mjs

import assert from 'node:assert/strict';
import {
    TAIWAN_BANKS,
    BUILTIN_FEE_TEMPLATES,
    findBankName,
    padAccount16,
    formatAccountDisplay,
    convertRocIdToDigits,
    sanitizeMemo,
    buildTransferPayload,
    buildFeePayload,
    parseTwqrPayload,
    buildCvsBarcodes,
    parseLegacyAccountsTxt,
} from '../js/utils/twpay.js';

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    console.log(`✅ ${name}`);
}

// --- 銀行代碼與帳號格式化 ---
test('銀行代碼清單涵蓋主要銀行與純網銀', () => {
    assert.ok(TAIWAN_BANKS.length >= 60);
    assert.equal(findBankName('004'), '臺灣銀行');
    assert.equal(findBankName('700'), '中華郵政');
    assert.equal(findBankName('822'), '中國信託商業銀行');
    assert.equal(findBankName('824'), '連線商業銀行 (LINE Bank)');
    assert.equal(findBankName('999'), '');
});

test('padAccount16 移除空白與連字號並左補 0 至 16 碼', () => {
    assert.equal(padAccount16('1234-5678 9012'), '0000123456789012');
    assert.equal(padAccount16('0000123456789012'), '0000123456789012');
    assert.throws(() => padAccount16(''));
    assert.throws(() => padAccount16('12345ABC'));
    assert.throws(() => padAccount16('12345678901234567'));
});

test('formatAccountDisplay 支援 full 與 last5 遮罩', () => {
    assert.equal(formatAccountDisplay('123456789012', 'full'), '0000 1234 5678 9012');
    assert.equal(formatAccountDisplay('123456789012', 'last5'), '•••• •••• ••• 89012');
    assert.equal(formatAccountDisplay('12345', 'last5'), '12345');
});

test('convertRocIdToDigits 身分證英轉數', () => {
    assert.equal(convertRocIdToDigits('A123456789'), '01123456789');
    assert.equal(convertRocIdToDigits('z200000001'), '26200000001');
    assert.throws(() => convertRocIdToDigits('1234567890'));
    assert.throws(() => convertRocIdToDigits('AA12345678'));
});

test('sanitizeMemo 過濾 query 保留字元並限制 19 字元', () => {
    assert.equal(sanitizeMemo('管理費&1月=繳清?test#1'), '管理費＆1月＝繳清？test＃1');
    assert.equal(sanitizeMemo('一二三四五六七八九十一二三四五六七八九十').length, 19);
});

// --- 一般轉帳 TWQR ---
test('buildTransferPayload 含金額與中文備註', () => {
    const res = buildTransferPayload({
        bankCode: '822中國信託商業銀行',
        account: '1234-5678-9012',
        amount: 1500,
        memo: '管理費&測試',
    });
    assert.equal(
        res.payload,
        'TWQRP://822NTTransfer/158/02/V1?D6=0000123456789012&D5=822&D1=150000&D9=管理費＆測試&D10=901'
    );
    assert.equal(res.bankCode, '822');
    assert.equal(res.account16, '0000123456789012');
    assert.equal(res.amount, 1500);
});

test('buildTransferPayload 留空金額不含 D1', () => {
    const res = buildTransferPayload({ bankCode: '004', account: '1234567890' });
    assert.equal(
        res.payload,
        'TWQRP://004NTTransfer/158/02/V1?D6=0000001234567890&D5=004&D10=901'
    );
    assert.equal(res.amount, null);
});

test('buildTransferPayload 金額與銀行代碼邊界驗證', () => {
    assert.throws(() => buildTransferPayload({ bankCode: '12', account: '1234' }));
    assert.throws(() => buildTransferPayload({ bankCode: '004', account: '1234', amount: 0 }));
    assert.throws(() => buildTransferPayload({ bankCode: '004', account: '1234', amount: 2000001 }));
    assert.throws(() => buildTransferPayload({ bankCode: '004', account: '1234', amount: '12.5' }));
});

// --- 繳費 TWQR（修正原站 encodeURIComponent Bug） ---
test('buildFeePayload 一般繳費維持原始 TWQRP:// 未被整串 encode', () => {
    const tpl = BUILTIN_FEE_TEMPLATES.find((t) => t.feeCode === '006A');
    const res = buildFeePayload({ template: tpl, accountNo: '0000111122223333', amount: 2500, memo: '測試' });
    assert.ok(res.payload.startsWith('TWQRP://合庫信用卡/158/03/V1?'));
    assert.ok(!res.payload.startsWith('TWQRP%3A'));
    assert.ok(res.payload.includes('D3=ARCD0UqJMB6l'));
    assert.ok(res.payload.includes('&D1=250000&D7=0000111122223333&D9=測試'));
});

test('buildFeePayload 保留 D3 中的 + 與 / 字元不被破壞', () => {
    const tpl007 = BUILTIN_FEE_TEMPLATES.find((t) => t.feeCode === '007A');
    const res007 = buildFeePayload({ template: tpl007, accountNo: '1234567890123456', amount: 100 });
    assert.ok(res007.payload.includes('D3=Ae/pdiFSI3Ke'));

    const tpl807 = BUILTIN_FEE_TEMPLATES.find((t) => t.feeCode === '807B');
    const res807 = buildFeePayload({ template: tpl807, accountNo: '0059801123456789', amount: 100 });
    assert.ok(res807.uri.includes('D3=ARoA3fZ0L+Gs'));
    assert.ok(res807.payload.startsWith('https://paybill.sinopac.com/CreditCard/BarcodeQueryBill/0059801123456789?TWQRP%3A%2F%2F'));
});

test('buildFeePayload 台水與健保 wrapper 格式正確且含 D9', () => {
    const water = BUILTIN_FEE_TEMPLATES.find((t) => t.feeCode === '0061');
    const wr = buildFeePayload({ template: water, accountNo: 'A1234567890', amount: 320, memo: '家用水費' });
    assert.ok(wr.payload.startsWith('https://www.water.gov.tw/member_mobilesearch_act.aspx?TWQRP%3A%2F%2F'));
    assert.ok(decodeURIComponent(wr.payload.split('?')[1]).includes('&D9=家用水費'));

    const nhi = BUILTIN_FEE_TEMPLATES.find((t) => t.feeCode === '0041');
    const nr = buildFeePayload({ template: nhi, accountNo: '999900001111', amount: 826 });
    assert.ok(nr.payload.startsWith('https://cloudicweb.nhi.gov.tw/nhiapp/PayBill/pay.aspx?billtype=02&billno=999900001111&billamt=826?TWQRP%3A%2F%2F'));
});

// --- 反解 TWQRP:// ---
test('parseTwqrPayload 反解一般轉帳並產出 accountDraft', () => {
    const orig = buildTransferPayload({ bankCode: '013', account: '0000999988887777', amount: 500, memo: '午餐分帳' });
    const parsed = parseTwqrPayload(orig.payload);
    assert.equal(parsed.txnType, '02');
    assert.equal(parsed.bankCode, '013');
    assert.equal(parsed.accountNo, '0000999988887777');
    assert.equal(parsed.amount, 500);
    assert.equal(parsed.memo, '午餐分帳');
    assert.deepEqual(parsed.accountDraft, {
        type: 'transfer',
        bankCode: '013',
        account: '0000999988887777',
        amount: '500',
        memo: '午餐分帳',
        label: '午餐分帳',
    });
});

test('parseTwqrPayload 反解一般繳費並可 round-trip 重建', () => {
    const tpl = BUILTIN_FEE_TEMPLATES.find((t) => t.feeCode === '007A');
    const orig = buildFeePayload({ template: tpl, accountNo: '4000111122223333', amount: 1234, memo: '十月卡費' });
    const parsed = parseTwqrPayload(orig.payload);
    assert.equal(parsed.txnType, '03');
    assert.equal(parsed.bankCode, '007');
    assert.equal(parsed.params.D3, 'Ae/pdiFSI3Ke');
    assert.equal(parsed.amount, 1234);
    assert.equal(parsed.memo, '十月卡費');
    assert.ok(parsed.templateDraft);
    assert.equal(parsed.templateDraft.params.D1, undefined);
    assert.equal(parsed.templateDraft.params.D7, undefined);
    assert.equal(parsed.templateDraft.params.D9, undefined);

    const rebuilt = buildFeePayload({
        template: parsed.templateDraft,
        accountNo: '4000111122223333',
        amount: 999,
    });
    assert.ok(rebuilt.payload.includes('D3=Ae/pdiFSI3Ke'));
    assert.ok(rebuilt.payload.includes('D1=99900'));
});

test('parseTwqrPayload 反解帶 wrapper 的永豐/台水/健保 QR（保留 +）', () => {
    for (const feeCode of ['807B', '0061', '0041']) {
        const tpl = BUILTIN_FEE_TEMPLATES.find((t) => t.feeCode === feeCode);
        const orig = buildFeePayload({ template: tpl, accountNo: '123456789012', amount: 650 });
        const parsed = parseTwqrPayload(orig.payload);
        assert.equal(parsed.txnType, '03');
        assert.equal(parsed.wrapperType, tpl.wrapperType);
        assert.equal(parsed.params.D3, tpl.params.D3);
        assert.equal(parsed.accountNo, '123456789012');
        assert.equal(parsed.amount, 650);
    }
});

test('parseTwqrPayload 相容舊版整串 percent-encoded + &D9=', () => {
    const rawUri = 'TWQRP://測試帳單/158/03/V1?D3=Ab+Cd/Ef&D11=00,8128120000000000000000000000000000&D1=50000&D7=000111222333';
    const legacy = encodeURIComponent(rawUri) + '&D9=' + encodeURIComponent('舊版備註');
    const parsed = parseTwqrPayload(legacy);
    assert.equal(parsed.bankCode, '812');
    assert.equal(parsed.params.D3, 'Ab+Cd/Ef');
    assert.equal(parsed.memo, '舊版備註');
    assert.equal(parsed.amount, 500);
});

test('parseTwqrPayload 非 TWQR 字串應拋錯', () => {
    assert.throws(() => parseTwqrPayload('https://example.com/hello'));
    assert.throws(() => parseTwqrPayload(''));
});

// --- 超商三段式條碼 ---
test('buildCvsBarcodes 長度、格式與金額邊界', () => {
    const res = buildCvsBarcodes({
        dueDate: '991231',
        feeCode: 'c72',
        accNo: '1234567890abcdef',
        period: '0808',
        amount: 1000,
    });
    assert.equal(res.seg1, '991231C72');
    assert.equal(res.seg1.length, 9);
    assert.equal(res.seg2, '1234567890ABCDEF');
    assert.equal(res.seg2.length, 16);
    assert.equal(res.seg3.length, 15);
    assert.equal(res.display1, `*${res.seg1}*`);
    assert.equal(res.display3, `*${res.seg3}*`);

    // 金額邊界
    assert.equal(buildCvsBarcodes({ feeCode: 'AAA', accNo: '0'.repeat(16), period: '0101', amount: 1 }).seg3.slice(-9), '000000001');
    assert.equal(buildCvsBarcodes({ feeCode: 'AAA', accNo: '0'.repeat(16), period: '0101', amount: 30000 }).seg3.slice(-9), '000030000');
    assert.throws(() => buildCvsBarcodes({ feeCode: 'AAA', accNo: '0'.repeat(16), period: '0101', amount: 0 }));
    assert.throws(() => buildCvsBarcodes({ feeCode: 'AAA', accNo: '0'.repeat(16), period: '0101', amount: 30001 }));
});

test('buildCvsBarcodes Mod 11 檢核碼覆蓋 0(A/X)、10(B/Y) 與一般數字', () => {
    // 使用全 0 基底精確控制 oddSum 與 evenSum：
    // seg1 = 000000000, seg2 = 0000000000000000, seg3 = 0000 + ?? + 00000000<n>
    // oddSum = 0 + n (當 n 在 seg3 第 15 位，為奇數位!)
    // seg3 前 4 碼：pos1(奇), pos2(偶), pos3(奇), pos4(偶)
    // 藉由調整 seg1 pos1/pos2 與 period 湊出 exact 餘數 0, 10, 5
    const hitOdd = new Set();
    const hitEven = new Set();
    for (let o = 0; o <= 10; o++) {
        for (let e = 0; e <= 10; e++) {
            const p1 = o <= 9 ? String(o) : '9';
            const p3 = o <= 9 ? '0' : '1';
            const p2 = e <= 9 ? String(e) : '9';
            const p4 = e <= 9 ? '0' : '1';
            const r = buildCvsBarcodes({
                dueDate: '000000',
                feeCode: '000',
                accNo: '0'.repeat(16),
                period: `${p1}${p2}${p3}${p4}`,
                amount: 10000, // seg3 amountStr = '000010000' -> '1' 在 pos 11 (奇)
            });
            // oddSum = o + 1, evenSum = e
            const expectOdd = ((o + 1) % 11 === 0) ? 'A' : ((o + 1) % 11 === 10) ? 'B' : String((o + 1) % 11);
            const expectEven = (e % 11 === 0) ? 'X' : (e % 11 === 10) ? 'Y' : String(e % 11);
            assert.equal(r.checkOdd, expectOdd);
            assert.equal(r.checkEven, expectEven);
            hitOdd.add(r.checkOdd);
            hitEven.add(r.checkEven);
        }
    }
    assert.ok(hitOdd.has('A') && hitOdd.has('B') && hitOdd.has('5'));
    assert.ok(hitEven.has('X') && hitEven.has('Y') && hitEven.has('5'));
});

// --- 舊版匯出 TXT 解析 ---
test('parseLegacyAccountsTxt 解析 _*_ 多行並區分轉帳與繳費', () => {
    const txt = [
        '1_*_004臺灣銀行_*_123456789012_*_1000_*_社區管理費_*_1',
        '2_*_006,006A,合庫信用卡_*_4000111122223333_*__*_卡費_*_2',
        '壞掉的行',
    ].join('\n');
    const items = parseLegacyAccountsTxt(txt);
    assert.equal(items.length, 2);
    assert.equal(items[0].type, 'transfer');
    assert.equal(items[0].bankCode, '004');
    assert.equal(items[0].memo, '社區管理費');
    assert.equal(items[1].type, 'fee');
    assert.equal(items[1].templateId, 'builtin-006A');
    assert.equal(items[1].feeCode, '006A');
});

console.log(`\n🎉 twpay 測試全數通過（${passed} 項）`);
