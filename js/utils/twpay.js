// js/utils/twpay.js
// 台灣Pay 共通性 QR Code (TWQRP://) 與超商三段式條碼純函式引擎
// 零 DOM 依賴，同時供瀏覽器（mytwpay.html）與 Node 單元測試共用。
//
// 與 i-tw.org/twpay 原站的主要差異：
//   1. 修正繳費模式 Regular 分支誤對整串 TWQRP:// 做 encodeURIComponent 的殘留 Bug。
//   2. 備註欄位過濾 query 保留字元（& = ? #），避免破壞 TWQR 參數邊界。
//   3. 支援反解任何 TWQRP://（含外層 HTTP Wrapper 與舊版 percent-encoded 格式），
//      讓使用者掃碼/上傳帳單即可擴充自訂繳費模板。

export const TAIWAN_BANKS = [
    // 本國銀行與郵政
    { code: '004', name: '臺灣銀行' },
    { code: '005', name: '台灣土地銀行' },
    { code: '006', name: '合作金庫商業銀行' },
    { code: '007', name: '第一商業銀行' },
    { code: '008', name: '華南商業銀行' },
    { code: '009', name: '彰化商業銀行' },
    { code: '011', name: '上海商業儲蓄銀行' },
    { code: '012', name: '台北富邦商業銀行' },
    { code: '013', name: '國泰世華商業銀行' },
    { code: '016', name: '高雄銀行' },
    { code: '017', name: '兆豐國際商業銀行' },
    { code: '018', name: '全國農業金庫' },
    { code: '021', name: '花旗（台灣）銀行' },
    { code: '048', name: '王道商業銀行' },
    { code: '050', name: '台灣中小企業銀行' },
    { code: '052', name: '渣打國際商業銀行' },
    { code: '053', name: '台中商業銀行' },
    { code: '054', name: '京城商業銀行' },
    { code: '081', name: '滙豐（台灣）商業銀行' },
    { code: '101', name: '瑞興商業銀行' },
    { code: '102', name: '華泰商業銀行' },
    { code: '103', name: '台灣新光商業銀行' },
    { code: '108', name: '陽信商業銀行' },
    { code: '118', name: '板信商業銀行' },
    { code: '147', name: '三信商業銀行' },
    { code: '700', name: '中華郵政' },
    { code: '803', name: '聯邦商業銀行' },
    { code: '805', name: '遠東國際商業銀行' },
    { code: '806', name: '元大商業銀行' },
    { code: '807', name: '永豐商業銀行' },
    { code: '808', name: '玉山商業銀行' },
    { code: '809', name: '凱基商業銀行' },
    { code: '810', name: '星展（台灣）商業銀行' },
    { code: '812', name: '台新國際商業銀行' },
    { code: '815', name: '日盛國際商業銀行' },
    { code: '816', name: '安泰商業銀行' },
    { code: '822', name: '中國信託商業銀行' },
    { code: '823', name: '將來銀行 (NEXT Bank)' },
    { code: '824', name: '連線商業銀行 (LINE Bank)' },
    { code: '826', name: '樂天國際商業銀行' },
    // 信用合作社
    { code: '104', name: '台北市第五信用合作社' },
    { code: '114', name: '基隆市第一信用合作社' },
    { code: '115', name: '基隆市第二信用合作社' },
    { code: '119', name: '淡水第一信用合作社' },
    { code: '120', name: '新北市淡水信用合作社' },
    { code: '124', name: '宜蘭信用合作社' },
    { code: '127', name: '桃園信用合作社' },
    { code: '130', name: '新竹第一信用合作社' },
    { code: '132', name: '新竹第三信用合作社' },
    { code: '146', name: '台中市第二信用合作社' },
    { code: '158', name: '彰化第一信用合作社' },
    { code: '161', name: '彰化第五信用合作社' },
    { code: '162', name: '彰化第六信用合作社' },
    { code: '163', name: '彰化第十信用合作社' },
    { code: '165', name: '彰化縣鹿港信用合作社' },
    { code: '178', name: '嘉義市第三信用合作社' },
    { code: '188', name: '台南第三信用合作社' },
    { code: '204', name: '高雄市第三信用合作社' },
    { code: '215', name: '花蓮第一信用合作社' },
    { code: '216', name: '花蓮第二信用合作社' },
    { code: '222', name: '澎湖縣第一信用合作社' },
    { code: '223', name: '澎湖縣第二信用合作社' },
    { code: '224', name: '金門縣信用合作社' },
    // 電子支付
    { code: '388', name: '全盈支付' },
    { code: '389', name: '全支付' },
    { code: '390', name: '悠遊付' },
    { code: '391', name: '一卡通 (iPASS MONEY)' },
    { code: '392', name: '愛金卡 (icash Pay)' },
    { code: '395', name: '橘子支' },
    { code: '396', name: '街口支付' },
    { code: '397', name: '歐付寶' },
    { code: '398', name: '簡單付 (ezPay)' },
    // 農漁會共用與主要農會
    { code: '512', name: '南農中心（雲林區漁會）' },
    { code: '515', name: '南農中心（嘉義區漁會）' },
    { code: '517', name: '南農中心（南市區漁會）' },
    { code: '518', name: '南農中心（南縣區漁會）' },
    { code: '520', name: '南農中心（高雄／小港區漁會）' },
    { code: '521', name: '南農中心（彌陀／永安／興達港區漁會）' },
    { code: '523', name: '南農中心（東港／枋寮／林邊區漁會）' },
    { code: '524', name: '南農中心（新港區漁會）' },
    { code: '525', name: '南農中心（澎湖區漁會）' },
    { code: '526', name: '金門區漁會' },
    { code: '600', name: '農金資訊' },
    { code: '602', name: '中華民國農會中壢信用部' },
    { code: '605', name: '高雄地區農會' },
    { code: '607', name: '北部地區農漁會' },
    { code: '608', name: '桃園市農會聯資中心' },
    { code: '610', name: '新竹地區農會' },
    { code: '612', name: '台中市大雅區農會' },
    { code: '613', name: '南投地區農會（名間本會）' },
    { code: '614', name: '彰化地區農會' },
    { code: '615', name: '基隆市農會' },
    { code: '616', name: '雲林地區農會' },
    { code: '617', name: '嘉義地區農會' },
    { code: '618', name: '台南地區農會' },
    { code: '619', name: '高雄地區農會（南農中心）' },
    { code: '620', name: '屏東地區農會' },
    { code: '621', name: '花蓮地區農會' },
    { code: '622', name: '台東地區農會' },
    { code: '623', name: '北部地區農漁會' },
    { code: '624', name: '澎湖縣農會' },
    { code: '625', name: '台中地區農會' },
    { code: '627', name: '連江縣農會' },
    { code: '775', name: '土城區農會' },
    { code: '776', name: '三重區農會' },
    { code: '777', name: '中和地區農會' },
    { code: '778', name: '淡水區農會' },
    { code: '779', name: '樹林區農會' },
    { code: '780', name: '鶯歌區農會' },
    { code: '781', name: '三峽區農會' },
    { code: '785', name: '蘆洲區農會' },
    { code: '786', name: '五股區農會' },
    { code: '787', name: '林口區農會' },
    { code: '788', name: '泰山區農會' },
    { code: '793', name: '新店地區農會' },
    { code: '903', name: '汐止區農會' },
    { code: '904', name: '新北市新莊區農會' },
    { code: '906', name: '頭份市農會' },
    { code: '907', name: '竹南鎮農會' },
    { code: '916', name: '草屯鎮農會' },
    { code: '928', name: '板農中心（板橋區農會）' },
    { code: '931', name: '竹北市農會' },
    { code: '932', name: '湖口鄉農會' },
    { code: '937', name: '竹東地區農會' },
    { code: '940', name: '新竹市農會' },
    { code: '951', name: '北農中心' },
    { code: '952', name: '南農中心' },
    { code: '954', name: '中農中心' },
    { code: '984', name: '北投區農會' },
    { code: '985', name: '士林區農會' },
    { code: '986', name: '內湖區農會' },
    { code: '987', name: '南港區農會' },
    { code: '988', name: '木柵區農會' },
    { code: '989', name: '景美區農會' },
];

const BANK_MAP = new Map(TAIWAN_BANKS.map((b) => [b.code, b.name]));

export function findBankName(code) {
    const clean = String(code || '').trim().slice(0, 3);
    return BANK_MAP.get(clean) || '';
}

export function extractBankCode(input) {
    const m = String(input || '').trim().match(/^(\d{3})/);
    return m ? m[1] : '';
}

export const BUILTIN_FEE_TEMPLATES = [
    {
        id: 'builtin-006A',
        bankCode: '006',
        feeCode: '006A',
        name: '合庫信用卡',
        label: '006 合作金庫信用卡',
        category: '信用卡帳單',
        feeNote: '免手續費',
        hint: '請輸入信用卡號或銷帳編號',
        params: {
            D3: 'ARCD0UqJMB6l',
            D11: '00,0060067079912831443144000100170003',
            D15: '000',
        },
        wrapperType: 'none',
        wrapperPrefix: '',
        isBuiltin: true,
    },
    {
        id: 'builtin-007A',
        bankCode: '007',
        feeCode: '007A',
        name: '信用卡費',
        label: '007 第一銀行信用卡',
        category: '信用卡帳單',
        feeNote: '免手續費',
        hint: '可輸入卡號或存戶編號共 16 位',
        params: {
            D3: 'Ae/pdiFSI3Ke',
            D11: '00,0070071000081770110685007600817003',
            D15: '000',
        },
        wrapperType: 'none',
        wrapperPrefix: '',
        isBuiltin: true,
    },
    {
        id: 'builtin-008A',
        bankCode: '008',
        feeCode: '008A',
        name: '華南銀行信用卡費',
        label: '008 華南銀行信用卡',
        category: '信用卡帳單',
        feeNote: '免手續費',
        hint: '可輸入卡號或繳款編號共 16 位',
        params: {
            D3: 'Ac98MPe0FDlt',
            D11: '00,0080081000005803000100012800058003',
            D15: '000',
        },
        wrapperType: 'none',
        wrapperPrefix: '',
        isBuiltin: true,
    },
    {
        id: 'builtin-008B',
        bankCode: '008',
        feeCode: '008B',
        name: '華南銀行信用卡費',
        label: '008 樂天信用卡（華南通路）',
        category: '信用卡帳單',
        feeNote: '依各銀行公告',
        hint: '請輸入帳單 9519 開頭之 16 碼銷帳編號（代理行會顯示華南銀行）',
        params: {
            D3: 'Ac98MPe0FDlt',
            D11: '00,0080081000005803000100012800058003',
            D15: '000',
        },
        wrapperType: 'none',
        wrapperPrefix: '',
        isBuiltin: true,
    },
    {
        id: 'builtin-009A',
        bankCode: '009',
        feeCode: '009A',
        name: '彰化銀行信用卡費',
        label: '009 彰化銀行信用卡',
        category: '信用卡帳單',
        feeNote: '免手續費',
        hint: '請輸入帳單上的 14 位數 ATM 轉帳號碼（非第二段繳款條碼）',
        params: {
            D3: 'Af70SVlXU70v',
            D11: '00,0099910000204040019001999900204003',
            D15: '000',
        },
        wrapperType: 'none',
        wrapperPrefix: '',
        isBuiltin: true,
    },
    {
        id: 'builtin-017A',
        bankCode: '017',
        feeCode: '017A',
        name: '兆豐商銀信用卡費',
        label: '017 兆豐商銀信用卡',
        category: '信用卡帳單',
        feeNote: '手續費 10 元（依銀行公告）',
        hint: '請輸入信用卡卡號或銷帳編號',
        params: {
            D3: 'AQefGD3amu6l',
            D11: '00,0170171126683296001000000100112003',
            D15: '000',
        },
        wrapperType: 'none',
        wrapperPrefix: '',
        isBuiltin: true,
    },
    {
        id: 'builtin-103A',
        bankCode: '103',
        feeCode: '103A',
        name: '新光銀行信用卡繳款－ＶＩＳＡ　ＱＲ',
        label: '103 新光銀行信用卡',
        category: '信用卡帳單',
        feeNote: '免手續費',
        hint: '一般卡：316 + 身分證英轉數 11 碼；商務卡：316000 + 統編 8 碼',
        params: {
            D3: 'Ac5FpKui64Zz',
            D11: '00,1039910000104040011030999900104003',
        },
        wrapperType: 'none',
        wrapperPrefix: '',
        isBuiltin: true,
    },
    {
        id: 'builtin-805A',
        bankCode: '805',
        feeCode: '805A',
        name: '遠東商銀信用卡繳款-VisaQRCode',
        label: '805 遠東商銀信用卡',
        category: '信用卡帳單',
        feeNote: '免手續費',
        hint: '請輸入 529 + 正卡持卡人身分證英轉數 11 碼',
        params: {
            D3: 'AfAEmVIr4NSI',
            D11: '00,8059910000069090010001999900069003',
            D15: '000',
        },
        wrapperType: 'none',
        wrapperPrefix: '',
        isBuiltin: true,
    },
    {
        id: 'builtin-807B',
        bankCode: '807',
        feeCode: '807B',
        name: '永豐信用卡帳單繳費',
        label: '807 永豐銀行信用卡',
        category: '信用卡帳單',
        feeNote: '手續費 10 元（部分銀行 App 適用）',
        hint: '請輸入卡號或 00598 + 身分證英轉數 11 碼（美國運通卡不可用）',
        params: {
            D3: 'ARoA3fZ0L+Gs',
            D11: '00,8078072559276081058105000103400003',
            D15: '000',
        },
        wrapperType: 'sinopac',
        wrapperPrefix: '',
        isBuiltin: true,
    },
    {
        id: 'builtin-0061',
        bankCode: '006',
        feeCode: '0061',
        name: '台灣自來水',
        label: '006 台灣自來水（台水）',
        category: '公用事業',
        feeNote: '免手續費',
        hint: '請輸入水號英數字共 11 碼（勿輸入北水帳單）',
        params: {
            D3: 'ASap8GBcaZae',
            D4: '99991231',
            D8: '水費帳單',
            D10: '901',
            D11: '00,0060065224244455005500000100161803',
            D14: '2,FN046286,201903',
        },
        wrapperType: 'water',
        wrapperPrefix: '',
        isBuiltin: true,
    },
    {
        id: 'builtin-0041',
        bankCode: '004',
        feeCode: '0041',
        name: '衛生福利部中央健康保險署',
        label: '004 健保費',
        category: '政府保險',
        feeNote: '手續費 3 元（依銀行公告）',
        hint: '請輸入「銷帳編號」（非繳款單編號）',
        params: {
            D3: 'AWV3cihi1B9q',
            D10: '901',
            D11: '00,0040040862840750238157236400155808',
            D15: '000',
            D8: '個人繳款單',
        },
        wrapperType: 'nhi',
        wrapperPrefix: '',
        isBuiltin: true,
    },
    {
        id: 'builtin-0040',
        bankCode: '004',
        feeCode: '0040',
        name: '國保',
        label: '004 國民年金保險費',
        category: '政府保險',
        feeNote: '手續費 3 元（依銀行公告）',
        hint: '請輸入繳款單上的銷帳編號',
        params: {
            D3: 'AT65E2NDwehQ',
            D10: '901',
            D11: '00,0040040376980850178184719006041813',
            D15: '000',
            D16: '國民年金保險費',
            D12: '99991231235959',
        },
        wrapperType: 'none',
        wrapperPrefix: '',
        isBuiltin: true,
    },
];

const WATER_PREFIX = 'https://www.water.gov.tw/member_mobilesearch_act.aspx?';
const SINOPAC_BASE = 'https://paybill.sinopac.com/CreditCard/BarcodeQueryBill/';
const NHI_BASE = 'https://cloudicweb.nhi.gov.tw/nhiapp/PayBill/pay.aspx';

/**
 * 移除帳號中的空白與連字號，只留數字。
 */
export function normalizeAccountDigits(acc) {
    return String(acc || '').replace(/[\s\-_]/g, '');
}

/**
 * 驗證並將銀行帳號左補 0 至 TWQR 規定的 16 碼。
 */
export function padAccount16(acc) {
    const clean = normalizeAccountDigits(acc);
    if (!clean) throw new Error('請輸入收款帳號');
    if (!/^\d+$/.test(clean)) throw new Error('收款帳號僅能包含數字');
    if (clean.length > 16) throw new Error('收款帳號最多 16 碼');
    return clean.padStart(16, '0');
}

/**
 * 格式化帳號供收款資訊卡顯示。
 * mode = 'full'  -> 每 4 碼空白分隔
 * mode = 'last5' -> 僅顯示末 5 碼，其餘遮罩
 */
export function formatAccountDisplay(acc, mode = 'full') {
    const digits = normalizeAccountDigits(acc);
    if (!digits) return '';
    if (mode === 'last5') {
        if (digits.length <= 5) return digits;
        const padded = digits.length >= 16 ? digits : digits.padStart(16, '0');
        const last5 = padded.slice(-5);
        return `•••• •••• ••• ${last5}`;
    }
    const target = digits.length <= 16 ? digits.padStart(16, '0') : digits;
    return target.replace(/(.{4})/g, '$1 ').trim();
}

/**
 * 台灣身分證字號英文字母轉 2 碼數字（A=01 ~ Z=26），回傳 11 碼字串。
 */
export function convertRocIdToDigits(idStr) {
    const clean = String(idStr || '').trim().toUpperCase();
    const m = clean.match(/^([A-Z])(\d{9})$/);
    if (!m) throw new Error('請輸入正確的身分證字號格式（1 碼英文字母 + 9 碼數字）');
    const alphaNum = String(m[1].charCodeAt(0) - 64).padStart(2, '0');
    return alphaNum + m[2];
}

/**
 * 裁切備註至 19 字元並避免 query 保留字元破壞 TWQR 參數結構。
 */
export function sanitizeMemo(memo) {
    return String(memo || '')
        .trim()
        .replace(/&/g, '＆')
        .replace(/=/g, '＝')
        .replace(/\?/g, '？')
        .replace(/#/g, '＃')
        .slice(0, 19);
}

/**
 * 建立一般轉帳 TWQRP:// 字串（交易類型 02）。
 */
export function buildTransferPayload({ bankCode, account, amount = '', memo = '' }) {
    const code = extractBankCode(bankCode);
    if (!/^\d{3}$/.test(code)) {
        throw new Error('銀行代碼請輸入 3 位數字');
    }
    const account16 = padAccount16(account);

    let amountNum = null;
    let amountPart = '';
    const rawAmount = amount === null || amount === undefined ? '' : String(amount).trim();
    if (rawAmount !== '') {
        if (!/^\d+$/.test(rawAmount)) {
            throw new Error('轉帳金額必須為正整數');
        }
        amountNum = parseInt(rawAmount, 10);
        if (amountNum < 1 || amountNum > 2000000) {
            throw new Error('轉帳金額必須介於 1 ～ 2,000,000 元');
        }
        amountPart = `&D1=${amountNum}00`;
    }

    const safeMemo = sanitizeMemo(memo);
    const memoPart = safeMemo ? `&D9=${safeMemo}` : '';

    // 參數順序比照台灣Pay 共通 QR 規範：D6 -> D5 -> [D1] -> [D9] -> D10
    const payload = `TWQRP://${code}NTTransfer/158/02/V1?D6=${account16}&D5=${code}${amountPart}${memoPart}&D10=901`;

    return {
        payload,
        bankCode: code,
        bankName: findBankName(code),
        account16,
        amount: amountNum,
        memo: safeMemo,
    };
}

/**
 * 建立繳費 TWQRP:// 字串（交易類型 03）。
 * 預設保留原始 TWQRP://，不再像原站誤對整串做 encodeURIComponent。
 */
export function buildFeePayload({ template, accountNo, amount, memo = '' }) {
    if (!template || !template.name || !template.params) {
        throw new Error('請選擇有效的繳費項目');
    }
    const cleanAcc = String(accountNo || '').replace(/\s+/g, '').toUpperCase();
    if (!cleanAcc) throw new Error('請輸入銷帳編號');
    if (!/^[A-Z0-9\-]+$/.test(cleanAcc)) {
        throw new Error('銷帳編號僅能包含英數字或連字號');
    }

    const rawAmount = amount === null || amount === undefined ? '' : String(amount).trim();
    if (!/^\d+$/.test(rawAmount)) {
        throw new Error('請輸入有效的繳費金額（正整數）');
    }
    const amountNum = parseInt(rawAmount, 10);
    if (amountNum < 1 || amountNum > 9999999) {
        throw new Error('繳費金額必須介於 1 ～ 9,999,999 元');
    }

    const safeMemo = sanitizeMemo(memo);
    const dynamicKeys = new Set(['D1', 'D7', 'D9']);
    const queryParts = [];
    for (const [k, v] of Object.entries(template.params)) {
        if (dynamicKeys.has(k)) continue;
        if (v === undefined || v === null || v === '') continue;
        queryParts.push(`${k}=${v}`);
    }
    queryParts.push(`D1=${amountNum}00`);
    queryParts.push(`D7=${cleanAcc}`);
    if (safeMemo) {
        queryParts.push(`D9=${safeMemo}`);
    }

    const uri = `TWQRP://${template.name}/158/03/V1?${queryParts.join('&')}`;
    const wrapperType = template.wrapperType || 'none';
    let payload = uri;

    if (wrapperType === 'water') {
        payload = WATER_PREFIX + encodeURIComponent(uri);
    } else if (wrapperType === 'sinopac') {
        payload = `${SINOPAC_BASE}${encodeURIComponent(cleanAcc)}?${encodeURIComponent(uri)}`;
    } else if (wrapperType === 'nhi') {
        payload = `${NHI_BASE}?billtype=02&billno=${encodeURIComponent(cleanAcc)}&billamt=${amountNum}?${encodeURIComponent(uri)}`;
    } else if (wrapperType === 'custom' && template.wrapperPrefix) {
        const prefix = String(template.wrapperPrefix)
            .replace(/\{accNo\}/g, encodeURIComponent(cleanAcc))
            .replace(/\{amount\}/g, String(amountNum));
        payload = prefix + encodeURIComponent(uri);
    }

    return {
        payload,
        uri,
        bankCode: template.bankCode || '',
        bankName: findBankName(template.bankCode || ''),
        accountNo: cleanAcc,
        amount: amountNum,
        memo: safeMemo,
        wrapperType,
    };
}

/**
 * 解析 TWQRP:// 參數查詢字串（刻意不自動把 '+' 換成空白，因為 D3 內可能含 '+' base64 字元）。
 */
function parseRawQuery(queryStr) {
    const params = {};
    if (!queryStr) return params;
    for (const pair of queryStr.split('&')) {
        if (!pair) continue;
        const eqIdx = pair.indexOf('=');
        if (eqIdx === -1) {
            params[pair] = '';
            continue;
        }
        const k = pair.slice(0, eqIdx).trim();
        const rawVal = pair.slice(eqIdx + 1);
        let val = rawVal;
        if (/%[0-9A-Fa-f]{2}/.test(rawVal)) {
            try {
                val = decodeURIComponent(rawVal);
            } catch {
                val = rawVal;
            }
        }
        params[k] = val;
    }
    return params;
}

const TXN_TYPE_LABELS = {
    '01': '購物消費',
    '02': '一般轉帳',
    '03': '帳單繳費',
};

/**
 * 反解 TWQRP:// 字串，支援：
 *   - 原始 TWQRP://...
 *   - 舊版整串 percent-encoded 的 TWQRP%3A%2F%2F...
 *   - 外層包了 HTTP(S) URL 的複合格式（台水 / 永豐 / 健保 / 其他銀行）
 */
export function parseTwqrPayload(rawText) {
    const input = String(rawText || '').trim();
    if (!input) throw new Error('內容為空，無法解析');

    let uri = '';
    let wrapperPrefix = '';
    let outerQueryMemo = '';

    // 1. 直接以 TWQRP:// 開頭
    if (/^TWQRP:\/\//i.test(input)) {
        uri = input;
    }
    // 2. 整串被 encodeURIComponent（原站 Regular 繳費分支的殘留格式，末尾可能接 &D9=...）
    else if (/^TWQRP%3A%2F%2F/i.test(input)) {
        const ampIdx = input.indexOf('&');
        const encodedPart = ampIdx === -1 ? input : input.slice(0, ampIdx);
        const tail = ampIdx === -1 ? '' : input.slice(ampIdx + 1);
        try {
            uri = decodeURIComponent(encodedPart);
        } catch {
            throw new Error('TWQRP 編碼損毀，無法解碼');
        }
        if (tail) {
            const tailParams = parseRawQuery(tail);
            if (tailParams.D9) outerQueryMemo = tailParams.D9;
        }
    }
    // 3. 外層包了 HTTP(S) URL
    else {
        const encodedMatch = input.match(/TWQRP%3A%2F%2F[^#]*/i);
        const rawMatch = input.match(/TWQRP:\/\/[^#]*/i);
        if (encodedMatch) {
            const idx = input.indexOf(encodedMatch[0]);
            wrapperPrefix = input.slice(0, idx);
            try {
                uri = decodeURIComponent(encodedMatch[0]);
            } catch {
                throw new Error('內嵌 TWQRP 編碼損毀，無法解碼');
            }
        } else if (rawMatch) {
            const idx = input.indexOf(rawMatch[0]);
            wrapperPrefix = input.slice(0, idx);
            uri = rawMatch[0];
        } else {
            throw new Error('找不到 TWQRP:// 協定內容，這可能不是台灣Pay QR Code');
        }
    }

    const headMatch = uri.match(/^TWQRP:\/\/([^/]+)\/(\d{3})\/(\d{2})\/([^?]+)(?:\?(.*))?$/i);
    if (!headMatch) {
        throw new Error('TWQRP 格式不符合規範（應為 TWQRP://名稱/國碼/類型/版本?參數）');
    }

    const [, title, countryCode, txnType, version, queryStr = ''] = headMatch;
    const params = parseRawQuery(queryStr);
    if (outerQueryMemo && !params.D9) {
        params.D9 = outerQueryMemo;
    }

    // 推導銀行代碼：D5 -> D11 前段 "00,<3碼>" -> title 開頭 3 碼
    let bankCode = '';
    if (params.D5 && /^\d{3}$/.test(params.D5)) {
        bankCode = params.D5;
    } else if (params.D11) {
        const d11Match = params.D11.match(/^\d{2},(\d{3})/);
        if (d11Match) bankCode = d11Match[1];
    }
    if (!bankCode) {
        bankCode = extractBankCode(title);
    }

    const accountNo = params.D6 || params.D7 || '';
    let amount = null;
    if (params.D1 && /^\d+$/.test(params.D1)) {
        const cents = parseInt(params.D1, 10);
        amount = cents % 100 === 0 ? cents / 100 : cents / 100;
    }
    const memo = params.D9 || '';

    // 偵測 wrapperType
    let wrapperType = 'none';
    let normalizedWrapperPrefix = wrapperPrefix;
    if (wrapperPrefix) {
        if (wrapperPrefix === WATER_PREFIX) {
            wrapperType = 'water';
            normalizedWrapperPrefix = '';
        } else if (wrapperPrefix.startsWith(SINOPAC_BASE)) {
            wrapperType = 'sinopac';
            normalizedWrapperPrefix = '';
        } else if (wrapperPrefix.startsWith(NHI_BASE)) {
            wrapperType = 'nhi';
            normalizedWrapperPrefix = '';
        } else {
            wrapperType = 'custom';
            if (accountNo) {
                normalizedWrapperPrefix = normalizedWrapperPrefix
                    .replace(encodeURIComponent(accountNo), '{accNo}')
                    .replace(accountNo, '{accNo}');
            }
            if (amount !== null) {
                normalizedWrapperPrefix = normalizedWrapperPrefix.replace(
                    `billamt=${amount}`,
                    'billamt={amount}'
                );
            }
        }
    }

    const result = {
        uri,
        wrapperPrefix,
        wrapperType,
        title,
        countryCode,
        txnType,
        txnTypeLabel: TXN_TYPE_LABELS[txnType] || `未知類型 (${txnType})`,
        version,
        params,
        bankCode,
        bankName: findBankName(bankCode),
        accountNo,
        amount,
        memo,
        templateDraft: null,
        accountDraft: null,
    };

    if (txnType === '03') {
        const staticParams = {};
        for (const [k, v] of Object.entries(params)) {
            if (k === 'D1' || k === 'D7' || k === 'D9') continue;
            staticParams[k] = v;
        }
        result.templateDraft = {
            bankCode,
            feeCode: params.D3 ? params.D3.slice(0, 6) : '',
            name: title,
            label: bankCode ? `${bankCode} ${title}` : title,
            category: '自訂模板',
            feeNote: '由 QR 反解建立',
            hint: '請輸入此帳單的銷帳編號',
            params: staticParams,
            wrapperType,
            wrapperPrefix: wrapperType === 'custom' ? normalizedWrapperPrefix : '',
            isBuiltin: false,
        };
    } else if (txnType === '02') {
        result.accountDraft = {
            type: 'transfer',
            bankCode,
            account: accountNo,
            amount: amount !== null ? String(amount) : '',
            memo,
            label: memo || findBankName(bankCode) || `${bankCode} 帳號`,
        };
    }

    return result;
}

/**
 * 超商三段式條碼：英數轉數值（0-9 原值，A-I => 1-9, J-R => 1-9, S-Z => 1-8）。
 */
export function cvsLetterToNum(c) {
    if (/[0-9]/.test(c)) return parseInt(c, 10);
    const code = c.toUpperCase().charCodeAt(0) - 65; // A=0
    return (code % 9) + 1;
}

function sumCvsPositions(str, isOdd, excludeIndex = -1) {
    let sum = 0;
    for (let i = 0; i < str.length; i++) {
        const pos = i + 1; // 1-based
        if (pos === excludeIndex) continue;
        if ((pos % 2 === 1) === isOdd) {
            sum += cvsLetterToNum(str[i]);
        }
    }
    return sum;
}

function cvsRemainderToChar(rem, isOdd) {
    if (rem === 0) return isOdd ? 'A' : 'X';
    if (rem === 10) return isOdd ? 'B' : 'Y';
    return String(rem);
}

/**
 * 計算台灣超商三段式 Code 39 條碼與 Mod 11 雙檢核碼。
 */
export function buildCvsBarcodes({ dueDate = '991231', feeCode, accNo, period, amount }) {
    const cleanDue = String(dueDate || '').trim();
    const cleanFee = String(feeCode || '').trim().toUpperCase();
    const cleanAcc = String(accNo || '').trim().toUpperCase();
    const cleanPeriod = String(period || '').trim().toUpperCase();
    const rawAmount = amount === null || amount === undefined ? '' : String(amount).trim();

    if (!/^\d{6}$/.test(cleanDue)) throw new Error('代收期限請輸入 6 位數字（例：991231）');
    if (!/^[A-Z0-9]{3}$/.test(cleanFee)) throw new Error('繳費代碼請輸入 3 位英數字');
    if (!/^[A-Z0-9]{16}$/.test(cleanAcc)) throw new Error('銷帳編號請輸入 16 位英數字');
    if (!/^[A-Z0-9]{4}$/.test(cleanPeriod)) throw new Error('帳單年期別請輸入 4 位英數字');
    if (!/^\d+$/.test(rawAmount)) throw new Error('繳款金額必須為整數');
    const amountNum = parseInt(rawAmount, 10);
    if (amountNum < 1 || amountNum > 30000) {
        throw new Error('超商繳款金額必須介於 1 ～ 30,000 元');
    }

    const seg1 = cleanDue + cleanFee; // 9 碼
    const seg2 = cleanAcc; // 16 碼
    const amountStr = String(amountNum).padStart(9, '0'); // 9 碼
    const seg3Tmp = `${cleanPeriod}XX${amountStr}`; // 暫用 XX 佔位，總長 15 碼

    const oddSum =
        sumCvsPositions(seg1, true) +
        sumCvsPositions(seg2, true) +
        sumCvsPositions(seg3Tmp, true, 5);
    const checkOdd = cvsRemainderToChar(oddSum % 11, true);

    const evenSum =
        sumCvsPositions(seg1, false) +
        sumCvsPositions(seg2, false) +
        sumCvsPositions(seg3Tmp, false, 6);
    const checkEven = cvsRemainderToChar(evenSum % 11, false);

    const seg3 = `${cleanPeriod}${checkOdd}${checkEven}${amountStr}`;

    return {
        seg1,
        seg2,
        seg3,
        display1: `*${seg1}*`,
        display2: `*${seg2}*`,
        display3: `*${seg3}*`,
        checkOdd,
        checkEven,
        oddSum,
        evenSum,
        amount: amountNum,
    };
}

/**
 * 解析 i-tw.org/twpay 原站匯出的 TXT 格式（欄位以 _*_ 分隔）。
 * 純資料解析，不含任何 HTML，避免 XSS。
 */
export function parseLegacyAccountsTxt(txt) {
    const lines = String(txt || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    const result = [];
    const now = Date.now();
    lines.forEach((line, idx) => {
        const parts = line.split('_*_');
        if (parts.length < 6) return;
        const rawBank = (parts[1] || '').trim();
        const accNo = (parts[2] || '').trim();
        const amount = (parts[3] || '').trim();
        const memo = (parts[4] || '').trim();
        const legacyType = (parts[5] || '1').trim();
        if (!accNo) return;

        if (legacyType === '2') {
            // 舊版格式："006,006A,合庫信用卡"
            const feeParts = rawBank.split(',');
            const feeCode = (feeParts[1] || '').trim();
            const tpl = BUILTIN_FEE_TEMPLATES.find((t) => t.feeCode === feeCode);
            result.push({
                id: `legacy-${now}-${idx}`,
                type: 'fee',
                templateId: tpl ? tpl.id : '',
                bankCode: (feeParts[0] || '').trim(),
                feeCode,
                account: accNo,
                amount,
                memo,
                label: memo || (tpl ? tpl.label : rawBank),
                tag: '繳費管理費',
                updatedAt: now + idx,
            });
        } else {
            const bankCode = extractBankCode(rawBank);
            result.push({
                id: `legacy-${now}-${idx}`,
                type: 'transfer',
                bankCode,
                account: normalizeAccountDigits(accNo),
                amount,
                memo,
                label: memo || findBankName(bankCode) || rawBank,
                tag: '個人收款',
                updatedAt: now + idx,
            });
        }
    });
    return result;
}

// --- 信用卡帳單 ↔ 台灣Pay 雙向打通用純函式 ---

export const CREDIT_CARD_BANK_OPTIONS = [
    { code: '012', name: '台北富邦' },
    { code: '808', name: '玉山銀行' },
    { code: '822', name: '中國信託' },
    { code: '812', name: '台新銀行' },
    { code: '810', name: '星展銀行' },
    { code: '013', name: '國泰世華' },
    { code: '009', name: '彰化銀行' },
    { code: '807', name: '永豐銀行' },
    { code: '803', name: '聯邦銀行' },
    { code: '008', name: '華南銀行' },
    { code: '007', name: '第一銀行' },
    { code: '006', name: '合作金庫' },
    { code: '017', name: '兆豐銀行' },
    { code: '103', name: '新光銀行' },
    { code: '805', name: '遠東商銀' },
    { code: '806', name: '元大銀行' },
    { code: '809', name: '凱基銀行' },
    { code: '011', name: '上海商銀' },
    { code: '052', name: '渣打銀行' },
    { code: '081', name: '滙豐銀行' },
    { code: '826', name: '樂天銀行' },
    { code: '823', name: '將來銀行' },
    { code: '824', name: '連線銀行 (LINE Bank)' },
    { code: '700', name: '中華郵政' },
    { code: '005', name: '土地銀行' },
    { code: '050', name: '台灣企銀' },
    { code: '048', name: '王道銀行' },
    { code: '108', name: '陽信銀行' },
    { code: '016', name: '高雄銀行' },
    { code: '053', name: '台中銀行' },
    { code: '021', name: '花旗銀行' },
    { code: '004', name: '臺灣銀行' },
];

// 注意順序：含「台灣／臺灣」前綴的特定銀行必須排在通用「台灣／台銀」(004) 之前，
// 避免「臺灣新光商業銀行」「台灣土地銀行」「台灣中小企業銀行」等被誤判成 004。
const BANK_NAME_KEYWORD_RULES = [
    { code: '012', keywords: ['台北富邦', '富邦', 'fubon'] },
    { code: '808', keywords: ['玉山', 'esun'] },
    { code: '822', keywords: ['中國信託', '中信', 'ctbc'] },
    { code: '812', keywords: ['台新', 'tsb', 'taishin'] },
    { code: '810', keywords: ['星展', 'dbs', 'cbgcc'] },
    { code: '013', keywords: ['國泰世華', '國泰', 'cathay'] },
    { code: '009', keywords: ['彰化', '彰銀', 'chb'] },
    { code: '807', keywords: ['永豐', 'sinopac'] },
    { code: '803', keywords: ['聯邦', 'ubot'] },
    { code: '008', keywords: ['華南', 'hncb'] },
    { code: '007', keywords: ['第一銀行', '第一', '一銀'] },
    { code: '006', keywords: ['合作金庫', '合庫'] },
    { code: '017', keywords: ['兆豐', 'mega'] },
    { code: '103', keywords: ['新光', 'skbank'] },
    { code: '805', keywords: ['遠東', 'feib'] },
    { code: '806', keywords: ['元大', 'yuanta'] },
    { code: '809', keywords: ['凱基', 'kgi'] },
    { code: '011', keywords: ['上海', 'scsb'] },
    { code: '052', keywords: ['渣打', 'scb'] },
    { code: '081', keywords: ['滙豐', '匯豐', 'hsbc'] },
    { code: '021', keywords: ['花旗', 'citi'] },
    { code: '826', keywords: ['樂天', 'rakuten'] },
    { code: '823', keywords: ['將來', 'next'] },
    { code: '824', keywords: ['連線', 'line'] },
    { code: '700', keywords: ['中華郵政', '郵政', '郵局'] },
    { code: '005', keywords: ['土地銀行', '土地', '土銀'] },
    { code: '050', keywords: ['台灣中小企業', '台灣企銀', '台企銀', '中小企銀'] },
    { code: '048', keywords: ['王道', 'o-bank'] },
    { code: '108', keywords: ['陽信'] },
    { code: '016', keywords: ['高雄銀行', '高雄'] },
    { code: '053', keywords: ['台中銀行', '台中'] },
    { code: '004', keywords: ['台灣銀行', '台銀'] },
];

/**
 * 將銀行名稱或簡稱對應為 3 碼銀行代碼；若輸入已以 3 碼數字開頭則直接回傳該代碼。
 */
export function findBankCodeByName(name) {
    const raw = String(name || '').trim();
    if (!raw) return '';
    const leading = raw.match(/^(\d{3})(?!\d)/);
    if (leading) return leading[1];
    const normalized = raw.replace(/臺/g, '台').toLowerCase();
    for (const rule of BANK_NAME_KEYWORD_RULES) {
        for (const kw of rule.keywords) {
            const normKw = kw.replace(/臺/g, '台').toLowerCase();
            if (normalized.includes(normKw)) return rule.code;
        }
    }
    return '';
}

/**
 * 僅保留數字並回傳末 5 碼；不足 5 碼回傳空字串。
 */
export function normalizeLast5(acc) {
    const digits = String(acc || '').replace(/\D+/g, '');
    if (digits.length < 5) return '';
    return digits.slice(-5);
}

/**
 * 產生精簡的信用卡繳費／補款轉帳備註（<= 19 字元且過濾保留字元）。
 */
export function buildBillPayMemo(billName, dateStr = '', count = 1) {
    let monthPrefix = '';
    const dm = String(dateStr || '').trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    if (dm) {
        const y = Number(dm[1]);
        const mo = Number(dm[2]);
        const d = Number(dm[3]);
        const dt = new Date(y, mo - 1, d);
        if (dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d) {
            monthPrefix = `${mo}月`;
        }
    }

    let shortName = String(billName || '').trim();
    shortName = shortName
        .replace(/台北富邦/g, '富邦')
        .replace(/中國信託/g, '中信')
        .replace(/國泰世華/g, '國泰')
        .replace(/臺灣新光|台灣新光/g, '新光')
        .replace(/國際商業銀行|商業銀行|商銀|銀行|信用卡|帳單/g, '')
        .replace(/\s+/g, '')
        .trim();

    const n = Number(count) || 1;
    const rawMemo = n > 1
        ? `${monthPrefix}${shortName ? `${shortName}等` : ''}卡費${n}筆`
        : `${monthPrefix}${shortName}卡費`;
    return sanitizeMemo(rawMemo);
}

function getAccountLinkedBankCodes(acc) {
    const list = [];
    if (Array.isArray(acc?.linkedBanks)) {
        for (const b of acc.linkedBanks) {
            const code = findBankCodeByName(b);
            if (code) list.push(code);
        }
    }
    if (acc?.linkedBank) {
        const code = findBankCodeByName(acc.linkedBank);
        if (code) list.push(code);
    }
    return list;
}

/**
 * 依優先順序替單筆信用卡帳單配對最合適的常用台灣Pay帳號。
 *   priority 1：明確綁定此銀行（linkedBanks / linkedBank）
 *   priority 2：轉帳帳號末五碼與卡片 autopayFrom 相符
 *   priority 3：同銀行轉帳帳號
 *   priority 4：同銀行繳費帳號
 */
export function matchAccountsForBill({ bill, cards = [], savedAccounts = [] } = {}) {
    const billBankCode = findBankCodeByName(bill?.name || '');

    // 收集關聯卡片的扣款戶末五碼（指定 cardId + 同銀行卡片）
    const autopaySet = new Set();
    const allCards = Array.isArray(cards) ? cards : [];
    const matchedCards = allCards.filter((c) => {
        if (!c) return false;
        if (bill?.cardId && c.id === bill.cardId) return true;
        if (billBankCode && findBankCodeByName(c.name) === billBankCode) return true;
        return false;
    });
    for (const c of matchedCards) {
        const l5 = normalizeLast5(c.autopayFrom);
        if (l5) autopaySet.add(l5);
    }
    const autopayLast5List = Array.from(autopaySet);

    const accounts = Array.isArray(savedAccounts) ? savedAccounts : [];
    const matchedByIdx = new Map();
    const recordMatch = (idx, account, priority, matchReason) => {
        if (matchedByIdx.has(idx)) return;
        matchedByIdx.set(idx, { idx, account, priority, matchReason });
    };

    if (billBankCode) {
        accounts.forEach((acc, idx) => {
            if (!acc) return;
            const linkedCodes = getAccountLinkedBankCodes(acc);
            if (linkedCodes.includes(billBankCode)) {
                recordMatch(idx, acc, 1, '已綁定此銀行');
            }
        });
    }

    if (autopayLast5List.length > 0) {
        accounts.forEach((acc, idx) => {
            if (!acc || acc.type !== 'transfer') return;
            const accLast5 = normalizeLast5(acc.account);
            if (accLast5 && autopaySet.has(accLast5)) {
                recordMatch(idx, acc, 2, '扣款戶末五碼相符');
            }
        });
    }

    if (billBankCode) {
        accounts.forEach((acc, idx) => {
            if (!acc || acc.type !== 'transfer') return;
            if (String(acc.bankCode || '').trim() === billBankCode) {
                recordMatch(idx, acc, 3, '同銀行轉帳帳戶');
            }
        });
        accounts.forEach((acc, idx) => {
            if (!acc || acc.type !== 'fee') return;
            if (String(acc.bankCode || '').trim() === billBankCode) {
                recordMatch(idx, acc, 4, '同銀行繳費帳號');
            }
        });
    }

    const matches = Array.from(matchedByIdx.values())
        .sort((a, b) => (a.priority - b.priority) || (a.idx - b.idx))
        .map(({ account, priority, matchReason }) => ({ account, priority, matchReason }));

    return { billBankCode, autopayLast5List, matches };
}

function isValidIsoDate(dateStr) {
    const m = String(dateStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return false;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const dt = new Date(y, mo - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
}

/**
 * 將待繳信用卡帳單依自動扣款轉帳帳戶分組加總。
 * 僅納入 status === 'unpaid' 且四捨五入金額 > 0 的帳單。
 */
export function groupUnpaidBillsByAutopay({ unpaidBills = [], cards = [], savedAccounts = [] } = {}) {
    const groupsMap = new Map();
    const bills = Array.isArray(unpaidBills) ? unpaidBills : [];

    for (const bill of bills) {
        if (!bill || bill.status !== 'unpaid') continue;
        const amt = Math.round(Number(bill.amount));
        if (!Number.isFinite(amt) || amt <= 0) continue;

        const { billBankCode, autopayLast5List, matches } = matchAccountsForBill({
            bill,
            cards,
            savedAccounts,
        });
        const transferMatch = matches.find((m) => m.account && m.account.type === 'transfer' && m.priority <= 3);

        let groupKey = '';
        let account = null;
        let autopayLast5 = autopayLast5List[0] || '';
        let bankCode = billBankCode;
        let label = '';

        if (transferMatch) {
            account = transferMatch.account;
            groupKey = `acc:${account.id}`;
            bankCode = String(account.bankCode || billBankCode || '').trim();
            autopayLast5 = autopayLast5 || normalizeLast5(account.account);
            label = account.label || findBankName(bankCode) || bill.name || bankCode;
        } else if (autopayLast5List.length > 0) {
            autopayLast5 = autopayLast5List[0];
            groupKey = `autopay:${autopayLast5}`;
            label = billBankCode ? `${findBankName(billBankCode) || bill.name} 扣款戶` : `扣款戶 (${autopayLast5})`;
        } else {
            continue;
        }

        if (!groupsMap.has(groupKey)) {
            groupsMap.set(groupKey, {
                groupKey,
                account,
                autopayLast5,
                bankCode,
                bankName: findBankName(bankCode),
                label,
                bills: [],
                totalAmount: 0,
                earliestDueDate: '',
            });
        }

        const g = groupsMap.get(groupKey);
        g.bills.push(bill);
        g.totalAmount += amt;
        if (isValidIsoDate(bill.date)) {
            if (!g.earliestDueDate || bill.date < g.earliestDueDate) {
                g.earliestDueDate = bill.date;
            }
        }
    }

    const result = Array.from(groupsMap.values()).map((g) => ({
        ...g,
        defaultMemo: buildBillPayMemo(g.bills[0]?.name || g.label, g.earliestDueDate, g.bills.length),
    }));

    result.sort((a, b) => {
        if (!a.earliestDueDate && !b.earliestDueDate) return 0;
        if (!a.earliestDueDate) return 1;
        if (!b.earliestDueDate) return -1;
        return a.earliestDueDate.localeCompare(b.earliestDueDate);
    });

    return result;
}

const HASH_PAY_ALLOWED_KEYS = ['mode', 'bankCode', 'bankName', 'amount', 'memo', 'autopayLast5', 'label'];

/**
 * 建立 #pay=... 深度連結 hash（白名單過濾，絕不包含帳號、銷帳編號或卡號）。
 */
export function buildHashPayParams(params = {}) {
    const sp = new URLSearchParams();
    for (const key of HASH_PAY_ALLOWED_KEYS) {
        let val = params?.[key];
        if (val === undefined || val === null) continue;
        val = String(val).trim();
        if (!val) continue;
        if (key === 'mode' && val !== 'transfer' && val !== 'fee') continue;
        if (key === 'memo') val = sanitizeMemo(val);
        sp.set(key, val);
    }
    const qs = sp.toString();
    return qs ? `#pay=${qs}` : '';
}

/**
 * 解析 #pay=... 深度連結 hash；若非 #pay= 開頭回傳 null。
 */
export function parseHashPayParams(hashStr) {
    const raw = String(hashStr || '');
    if (!raw.startsWith('#pay=')) return null;
    const qs = raw.slice('#pay='.length);
    const sp = new URLSearchParams(qs);
    const out = {};
    for (const key of HASH_PAY_ALLOWED_KEYS) {
        const val = sp.get(key);
        if (val !== null && val !== '') {
            out[key] = val;
        }
    }
    if (out.mode && out.mode !== 'transfer' && out.mode !== 'fee') {
        delete out.mode;
    }
    return Object.keys(out).length > 0 ? out : null;
}

/**
 * 以 id 合併本機與雲端清單，保留 updatedAt 較新者。
 */
export function mergeTwpayItemsById(localList, cloudList) {
    const map = new Map();
    for (const item of [...(cloudList || []), ...(localList || [])]) {
        if (!item || !item.id) continue;
        const prev = map.get(item.id);
        if (!prev || (item.updatedAt || 0) >= (prev.updatedAt || 0)) {
            map.set(item.id, item);
        }
    }
    return Array.from(map.values());
}

export const TWPAY_TOMBSTONE_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

/**
 * 合併本機與雲端的刪除墓碑（{ [id]: deletedAtMs }），同 id 取較大時間戳，並自動清理過期／超量項目。
 */
export function mergeDeletedTombstones(
    localDeleted = {},
    cloudDeleted = {},
    { now = Date.now(), maxAgeMs = TWPAY_TOMBSTONE_MAX_AGE_MS, maxEntries = 500 } = {}
) {
    const merged = new Map();
    for (const src of [cloudDeleted, localDeleted]) {
        if (!src || typeof src !== 'object') continue;
        for (const [id, rawTs] of Object.entries(src)) {
            if (!id) continue;
            const ts = Number(rawTs);
            if (!Number.isFinite(ts) || ts <= 0) continue;
            if (maxAgeMs > 0 && now - ts > maxAgeMs) continue;
            const prev = merged.get(id) || 0;
            if (ts > prev) merged.set(id, ts);
        }
    }

    let entries = Array.from(merged.entries());
    if (Number.isFinite(maxEntries) && maxEntries > 0 && entries.length > maxEntries) {
        entries.sort((a, b) => b[1] - a[1]);
        entries = entries.slice(0, maxEntries);
    }

    const out = {};
    for (const [id, ts] of entries) {
        out[id] = ts;
    }
    return out;
}

/**
 * 結合刪除墓碑（tombstone）合併本機與雲端清單，防止跨裝置刪除後復活。
 * 若項目 updatedAt 嚴格晚於 deletedAt，視為重新建立／明確匯入，保留該項目並清除舊墓碑。
 */
export function mergeTwpayWithTombstones({
    localItems = [],
    cloudItems = [],
    localDeleted = {},
    cloudDeleted = {},
    now = Date.now(),
    maxAgeMs = TWPAY_TOMBSTONE_MAX_AGE_MS,
} = {}) {
    const deletedIds = mergeDeletedTombstones(localDeleted, cloudDeleted, { now, maxAgeMs });
    const mergedItems = mergeTwpayItemsById(localItems, cloudItems);
    const items = [];

    for (const item of mergedItems) {
        const delTs = deletedIds[item.id];
        const updatedAt = Number(item.updatedAt) || 0;
        if (delTs !== undefined) {
            if (delTs >= updatedAt) {
                continue;
            }
            delete deletedIds[item.id];
        }
        items.push(item);
    }

    return { items, deletedIds };
}
