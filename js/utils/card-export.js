// 卡片管家匯出共用純函式：Markdown (.md) 與零相依多工作表 Excel (.xlsx)
// （零瀏覽器與 Firebase 全域依賴）
//
// 為什麼做成古典 script 而不是 ES module：
// mycreditcard.html 目前不是 type="module"，採與 js/utils/bill-parse.js 一致的 IIFE
// 模式，瀏覽器直接以 <script src="js/utils/card-export.js"></script> 載入，Node 測試
// 則以 new Function('globalThis', src)(sandbox) 載入即可。

(function (root) {
    'use strict';

    const pad2 = (n) => String(n).padStart(2, '0');

    const formatAmount = (value) => {
        const n = Number(value);
        if (!Number.isFinite(n)) return '0';
        return n.toLocaleString('en-US');
    };

    /**
     * 跳脫 Markdown 表格儲存格：
     * - null / undefined / 空白字串 → '-'
     * - '|' → '\|'
     * - 換行 (\r\n / \r / \n) → '<br>'
     */
    const escapeMdCell = (value) => {
        if (value === null || value === undefined) return '-';
        const str = String(value).trim();
        if (!str) return '-';
        return str
            .replace(/\r\n|\r|\n/g, '<br>')
            .replace(/\|/g, '\\|');
    };

    /**
     * 以本地時區格式化日期 YYYY-MM-DD（避免 UTC 偏移在凌晨 00:00–07:59 差一天）。
     */
    const formatLocalDate = (date) => {
        const d = date instanceof Date ? date : new Date(date);
        if (Number.isNaN(d.getTime())) return '';
        return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    };

    /**
     * 以本地時區格式化日期時間 YYYY-MM-DD HH:mm。
     */
    const formatLocalDateTime = (date) => {
        const d = date instanceof Date ? date : new Date(date);
        if (Number.isNaN(d.getTime())) return '';
        return `${formatLocalDate(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    };

    const parseBillTimestamp = (dateStr) => {
        if (!dateStr || dateStr === '未知日期') return null;
        const m = String(dateStr).trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
        if (m) {
            const year = Number(m[1]);
            const month = Number(m[2]) - 1;
            const day = Number(m[3]);
            const dt = new Date(year, month, day);
            if (!Number.isNaN(dt.getTime()) && dt.getFullYear() === year && dt.getMonth() === month && dt.getDate() === day) {
                return dt.getTime();
            }
            return null;
        }
        const parsed = Date.parse(String(dateStr));
        return Number.isNaN(parsed) ? null : parsed;
    };

    const extractBillYear = (dateStr) => {
        if (!dateStr || dateStr === '未知日期') return '未知年份';
        const m = String(dateStr).trim().match(/^(\d{4})(?:[-/]|$)/);
        return m ? m[1] : '未知年份';
    };

    const compareYearDesc = (a, b) => {
        if (a === b) return 0;
        if (a === '未知年份') return 1;
        if (b === '未知年份') return -1;
        return Number(b) - Number(a);
    };

    const formatDayOfMonth = (day) => {
        const n = Number(day);
        if (!day || !Number.isFinite(n) || n <= 0) return '-';
        return `每月 ${n} 日`;
    };

    const formatTicketPlain = (ticket) => {
        if (!ticket) return '';
        const str = String(ticket).trim();
        if (!str) return '';
        if (str === '愛金卡') return '愛金卡 (icash)';
        return str;
    };

    const formatTicketMd = (ticket) => {
        const str = formatTicketPlain(ticket);
        return str ? escapeMdCell(str) : '-';
    };

    const formatLast4Md = (last4) => {
        if (last4 === null || last4 === undefined) return '-';
        const clean = String(last4).trim();
        if (!clean) return '-';
        return `\`${clean.replace(/`/g, '')}\``;
    };

    const resolveCardAddressRaw = (card, includeAddress, getCardAddress) => {
        if (!includeAddress) return null;
        let raw = '';
        if (typeof getCardAddress === 'function') {
            raw = getCardAddress(card);
        } else if (card && card.address) {
            raw = card.address;
        } else if (card && card._tmp_address) {
            raw = card._tmp_address;
        }
        if (raw === '解密失敗') return '（未解鎖）';
        return raw === null || raw === undefined ? '' : String(raw).trim();
    };

    const resolveCardExpiryRaw = (card, getCardExpiry) => {
        const raw = typeof getCardExpiry === 'function'
            ? getCardExpiry(card)
            : (card && card.expiry ? card.expiry : '');
        return raw === null || raw === undefined ? '' : String(raw).trim();
    };

    const normalizeCardGroups = (cards, groupedCards) => {
        if (Array.isArray(groupedCards) && groupedCards.length > 0) {
            return groupedCards;
        }
        if (!Array.isArray(cards) || cards.length === 0) {
            return [];
        }
        const groups = {};
        cards.forEach((card) => {
            const rawName = (card && card.name) ? String(card.name).trim() : '未命名卡片';
            let bank = '其他銀行';
            if (rawName.includes('-')) {
                bank = rawName.split('-')[0].trim() || '其他銀行';
            } else if (rawName.includes(' ')) {
                bank = rawName.split(' ')[0].trim() || '其他銀行';
            }
            if (!groups[bank]) {
                groups[bank] = { bank, cards: [] };
            }
            groups[bank].cards.push({ displayName: rawName, ...card });
        });
        return Object.values(groups);
    };

    /**
     * 共用前置整理：分組、排序、統計一次算好，避免 Markdown 與 Excel 邏輯分岔。
     */
    const prepareExportData = (options = {}) => {
        const cards = Array.isArray(options.cards) ? options.cards : [];
        const bills = Array.isArray(options.bills) ? options.bills : [];
        const exportedAt = options.exportedAt !== undefined ? options.exportedAt : new Date();
        const includeAddress = Boolean(options.includeAddress);
        const getCardAddress = options.getCardAddress;
        const getCardExpiry = options.getCardExpiry;
        const getOfficialBankName = options.getOfficialBankName;

        const groups = normalizeCardGroups(cards, options.groupedCards);
        const totalLimit = (typeof options.totalCardsLimit === 'number' && Number.isFinite(options.totalCardsLimit))
            ? options.totalCardsLimit
            : cards.reduce((sum, c) => sum + (Number(c && c.limit) || 0), 0);

        const unpaidBills = bills
            .filter((b) => b && b.status === 'unpaid')
            .slice()
            .sort((a, b) => {
                const ta = parseBillTimestamp(a.date);
                const tb = parseBillTimestamp(b.date);
                if (ta === null && tb === null) return 0;
                if (ta === null) return 1;
                if (tb === null) return -1;
                return ta - tb;
            });

        const historyBills = bills
            .filter((b) => b && b.status !== 'unpaid')
            .slice()
            .sort((a, b) => {
                const ta = parseBillTimestamp(a.date);
                const tb = parseBillTimestamp(b.date);
                if (ta === null && tb === null) return 0;
                if (ta === null) return 1;
                if (tb === null) return -1;
                return tb - ta;
            });

        const unpaidTotal = unpaidBills.reduce((sum, b) => sum + (Number(b.amount) || 0), 0);
        const paidBills = historyBills.filter((b) => b.status !== 'skipped');
        const paidTotal = paidBills.reduce((sum, b) => sum + (Number(b.amount) || 0), 0);
        const statBills = bills.filter((b) => b && b.status !== 'skipped');

        const yearStats = {};
        const bankStats = {};
        let grandTotal = 0;

        statBills.forEach((bill) => {
            const amount = Number(bill.amount) || 0;
            grandTotal += amount;

            const year = extractBillYear(bill.date);
            if (!yearStats[year]) yearStats[year] = { count: 0, total: 0 };
            yearStats[year].count += 1;
            yearStats[year].total += amount;

            const rawBank = bill.name || '未分類';
            const bank = (typeof getOfficialBankName === 'function' ? getOfficialBankName(rawBank) : rawBank) || '未分類';
            if (!bankStats[bank]) bankStats[bank] = { count: 0, total: 0 };
            bankStats[bank].count += 1;
            bankStats[bank].total += amount;
        });

        const sortedYears = Object.keys(yearStats).sort(compareYearDesc);
        const sortedBanks = Object.keys(bankStats)
            .sort((a, b) => bankStats[b].total - bankStats[a].total || a.localeCompare(b));

        return {
            cards,
            bills,
            exportedAt,
            includeAddress,
            getCardAddress,
            getCardExpiry,
            getOfficialBankName,
            groups,
            totalLimit,
            unpaidBills,
            historyBills,
            paidBills,
            statBills,
            unpaidTotal,
            paidTotal,
            yearStats,
            bankStats,
            grandTotal,
            sortedYears,
            sortedBanks
        };
    };

    const formatBillStatusLabel = (status) => {
        if (status === 'unpaid') return '待繳';
        if (status === 'paid') return '已繳';
        if (status === 'skipped') return '略過';
        return String(status || '');
    };

    /**
     * 產生卡片管家完整 Markdown 備份文字（UTF-8，末尾單一換行）。
     */
    const buildCreditCardMarkdown = (options = {}) => {
        const data = prepareExportData(options);
        const {
            cards,
            exportedAt,
            includeAddress,
            getCardAddress,
            getCardExpiry,
            groups,
            totalLimit,
            unpaidBills,
            historyBills,
            paidBills,
            statBills,
            unpaidTotal,
            paidTotal,
            yearStats,
            bankStats,
            grandTotal,
            sortedYears,
            sortedBanks
        } = data;

        const lines = [];
        lines.push('# 卡片管家資料備份');
        lines.push('');
        lines.push(`- 匯出時間：${formatLocalDateTime(exportedAt)}`);
        lines.push(`- 總卡片數：${cards.length} 張（跨 ${groups.length} 家銀行）`);
        lines.push(`- 總信用額度：${totalLimit > 0 ? `NT$ ${formatAmount(totalLimit)}` : '未設定'}`);
        lines.push(`- 待繳帳單：${unpaidBills.length} 筆，合計 NT$ ${formatAmount(unpaidTotal)}`);
        lines.push(`- 歷史已繳帳單：${paidBills.length} 筆，合計 NT$ ${formatAmount(paidTotal)}`);
        lines.push(`- 通訊地址：${includeAddress ? '已包含（明文）' : '已隱藏（保護隱私）'}`);
        lines.push('');

        // 卡片清單
        lines.push('## 卡片清單');
        lines.push('');
        if (groups.length === 0) {
            lines.push('（尚無卡片資料）');
            lines.push('');
        } else {
            groups.forEach((group) => {
                const bankName = group.bank || '其他銀行';
                const groupCards = Array.isArray(group.cards) ? group.cards : [];
                const maxLimit = groupCards.reduce((max, c) => Math.max(max, Number(c && c.limit) || 0), 0);
                const limitLabel = maxLimit > 0 ? `（額度 NT$ ${formatAmount(maxLimit)}）` : '';
                lines.push(`### ${bankName}${limitLabel}`);
                lines.push('');

                const headers = ['卡名', '暱稱', '發卡組織', '末四碼', '到期日', '結帳日', '繳款日', '自動扣款帳戶', '電子票證', '備註'];
                if (includeAddress) headers.push('通訊地址');
                lines.push(`| ${headers.join(' | ')} |`);
                lines.push(`| ${headers.map(() => '---').join(' | ')} |`);

                groupCards.forEach((card) => {
                    const row = [
                        escapeMdCell(card.displayName || card.name),
                        escapeMdCell(card.nickname),
                        escapeMdCell(card.org),
                        formatLast4Md(card.last4),
                        escapeMdCell(resolveCardExpiryRaw(card, getCardExpiry)),
                        formatDayOfMonth(card.day),
                        formatDayOfMonth(card.dueDay),
                        escapeMdCell(card.autopayFrom),
                        formatTicketMd(card.ticket),
                        escapeMdCell(card.notes)
                    ];
                    if (includeAddress) {
                        row.push(escapeMdCell(resolveCardAddressRaw(card, true, getCardAddress)));
                    }
                    lines.push(`| ${row.join(' | ')} |`);
                });
                lines.push('');
            });
        }

        // 待繳帳單
        lines.push('## 待繳帳單');
        lines.push('');
        if (unpaidBills.length === 0) {
            lines.push('（目前無待繳帳單）');
            lines.push('');
        } else {
            lines.push('| 銀行／卡片 | 金額 (NT$) | 繳款截止日 | 來源 |');
            lines.push('| --- | ---: | --- | --- |');
            unpaidBills.forEach((bill) => {
                const sourceLabel = bill.source === 'billbot' ? '自動匯入' : '手動';
                lines.push(`| ${escapeMdCell(bill.name)} | ${formatAmount(bill.amount)} | ${escapeMdCell(bill.date)} | ${sourceLabel} |`);
            });
            lines.push('');
            lines.push(`**待繳總計：NT$ ${formatAmount(unpaidTotal)}（共 ${unpaidBills.length} 筆）**`);
            lines.push('');
        }

        // 歷史帳單紀錄
        lines.push('## 歷史帳單紀錄');
        lines.push('');
        if (historyBills.length === 0) {
            lines.push('（尚無歷史帳單）');
            lines.push('');
        } else {
            const byYear = {};
            historyBills.forEach((bill) => {
                const year = extractBillYear(bill.date);
                if (!byYear[year]) byYear[year] = [];
                byYear[year].push(bill);
            });
            Object.keys(byYear).sort(compareYearDesc).forEach((year) => {
                const yearBills = byYear[year];
                const yearTotal = yearBills.reduce((sum, b) => sum + (Number(b.amount) || 0), 0);
                const heading = year === '未知年份'
                    ? `### 未知年份（共 ${yearBills.length} 筆，合計 NT$ ${formatAmount(yearTotal)}）`
                    : `### ${year} 年（共 ${yearBills.length} 筆，合計 NT$ ${formatAmount(yearTotal)}）`;
                lines.push(heading);
                lines.push('');
                lines.push('| 銀行／卡片 | 金額 (NT$) | 繳款截止日 | 狀態 |');
                lines.push('| --- | ---: | --- | --- |');
                yearBills.forEach((bill) => {
                    const statusLabel = escapeMdCell(formatBillStatusLabel(bill.status));
                    lines.push(`| ${escapeMdCell(bill.name)} | ${formatAmount(bill.amount)} | ${escapeMdCell(bill.date)} | ${statusLabel} |`);
                });
                lines.push('');
            });
        }

        // 消費統計
        lines.push('## 消費統計');
        lines.push('');
        if (statBills.length === 0) {
            lines.push('（尚無帳單資料）');
            lines.push('');
        } else {
            lines.push('### 依年度彙總');
            lines.push('');
            lines.push('| 年度 | 筆數 | 總金額 (NT$) |');
            lines.push('| --- | ---: | ---: |');
            sortedYears.forEach((year) => {
                const stat = yearStats[year];
                const label = year === '未知年份' ? '未知年份' : `${year} 年`;
                lines.push(`| ${label} | ${stat.count} | ${formatAmount(stat.total)} |`);
            });
            lines.push('');

            lines.push('### 依銀行彙總');
            lines.push('');
            lines.push('| 銀行 | 筆數 | 總金額 (NT$) | 佔比 |');
            lines.push('| --- | ---: | ---: | ---: |');
            sortedBanks.forEach((bank) => {
                const stat = bankStats[bank];
                const pct = grandTotal > 0 ? ((stat.total / grandTotal) * 100).toFixed(1) : '0.0';
                lines.push(`| ${escapeMdCell(bank)} | ${stat.count} | ${formatAmount(stat.total)} | ${pct}% |`);
            });
            lines.push('');
        }

        return lines.join('\n').replace(/\n+$/, '') + '\n';
    };

    // =========================================================================
    // 零外部相依多工作表 Excel (.xlsx) 產生器（OOXML + Store-only ZIP）
    // 樣式索引（對應下方 xl/styles.xml 的 <cellXfs>）：
    //   0: 預設文字
    //   1: 表頭（粗體 + 淺藍底）
    //   2: 千分位整數 (#,##0)
    //   3: 百分比 (0.0%)
    //   4: 粗體千分位整數
    // =========================================================================

    const styleHeader = (row) => row.map((v) => ({ v, s: 1 }));

    /**
     * 組成 4 張工作表的資料結構（純函式，方便單元測試驗證內容與型別）。
     */
    const buildCreditCardWorkbookData = (options = {}) => {
        const data = prepareExportData(options);
        const {
            cards,
            exportedAt,
            includeAddress,
            getCardAddress,
            getCardExpiry,
            getOfficialBankName,
            groups,
            totalLimit,
            unpaidBills,
            historyBills,
            paidBills,
            statBills,
            unpaidTotal,
            paidTotal,
            yearStats,
            bankStats,
            grandTotal,
            sortedYears,
            sortedBanks
        } = data;

        // 1. 總覽
        const overviewRows = [
            styleHeader(['項目', '內容']),
            ['匯出時間', formatLocalDateTime(exportedAt)],
            ['總卡片數', { v: cards.length, s: 2 }],
            ['涵蓋銀行數', { v: groups.length, s: 2 }],
            ['總信用額度 (NT$)', { v: totalLimit, s: 2 }],
            ['待繳帳單筆數', { v: unpaidBills.length, s: 2 }],
            ['待繳帳單合計 (NT$)', { v: unpaidTotal, s: 2 }],
            ['歷史已繳筆數', { v: paidBills.length, s: 2 }],
            ['歷史已繳合計 (NT$)', { v: paidTotal, s: 2 }],
            ['通訊地址狀態', includeAddress ? '已包含（明文）' : '已隱藏（保護隱私）']
        ];

        // 2. 卡片清單
        const cardHeaders = ['銀行', '卡名', '暱稱', '發卡組織', '末四碼', '到期日', '信用額度 (NT$)', '結帳日', '繳款日', '自動扣款帳戶', '電子票證', '備註'];
        if (includeAddress) cardHeaders.push('通訊地址');
        const cardRows = [styleHeader(cardHeaders)];
        groups.forEach((group) => {
            const bankName = group.bank || '其他銀行';
            const groupCards = Array.isArray(group.cards) ? group.cards : [];
            groupCards.forEach((card) => {
                const limitNum = Number(card && card.limit);
                const dayNum = Number(card && card.day);
                const dueDayNum = Number(card && card.dueDay);
                const row = [
                    bankName,
                    String(card.displayName || card.name || ''),
                    card.nickname ? String(card.nickname) : '',
                    card.org ? String(card.org) : '',
                    // 末四碼、到期日與自動扣款帳戶一律維持字串，避免前導零被 Excel 吃掉
                    card.last4 !== null && card.last4 !== undefined ? String(card.last4).trim() : '',
                    resolveCardExpiryRaw(card, getCardExpiry),
                    card.limit && Number.isFinite(limitNum) && limitNum > 0 ? { v: limitNum, s: 2 } : '',
                    card.day && Number.isFinite(dayNum) && dayNum > 0 ? dayNum : '',
                    card.dueDay && Number.isFinite(dueDayNum) && dueDayNum > 0 ? dueDayNum : '',
                    card.autopayFrom !== null && card.autopayFrom !== undefined ? String(card.autopayFrom).trim() : '',
                    formatTicketPlain(card.ticket),
                    card.notes ? String(card.notes) : ''
                ];
                if (includeAddress) {
                    row.push(resolveCardAddressRaw(card, true, getCardAddress));
                }
                cardRows.push(row);
            });
        });

        // 3. 帳單明細（待繳升冪在前、歷史降冪在後）
        const billRows = [styleHeader(['狀態', '繳款截止日', '銀行／卡片', '正規化銀行', '金額 (NT$)', '來源'])];
        const appendBillRow = (bill) => {
            const rawName = bill.name ? String(bill.name) : '';
            const officialBank = (typeof getOfficialBankName === 'function' ? getOfficialBankName(rawName) : rawName) || '';
            const statusLabel = formatBillStatusLabel(bill.status);
            const sourceLabel = bill.source === 'billbot' ? '自動匯入' : '手動';
            billRows.push([
                statusLabel,
                bill.date ? String(bill.date) : '',
                rawName,
                String(officialBank),
                { v: Number(bill.amount) || 0, s: 2 },
                sourceLabel
            ]);
        };
        unpaidBills.forEach(appendBillRow);
        historyBills.forEach(appendBillRow);

        // 4. 消費統計
        const statsRows = [];
        statsRows.push(styleHeader(['依年度彙總', '筆數', '總金額 (NT$)']));
        let totalBillCount = 0;
        sortedYears.forEach((year) => {
            const stat = yearStats[year];
            totalBillCount += stat.count;
            const label = year === '未知年份' ? '未知年份' : `${year} 年`;
            statsRows.push([label, { v: stat.count, s: 2 }, { v: stat.total, s: 2 }]);
        });
        statsRows.push([
            { v: '合計', s: 1 },
            { v: totalBillCount, s: 4 },
            { v: grandTotal, s: 4 }
        ]);
        statsRows.push([]);
        statsRows.push(styleHeader(['依銀行彙總', '筆數', '總金額 (NT$)', '佔比']));
        sortedBanks.forEach((bank) => {
            const stat = bankStats[bank];
            const ratio = grandTotal > 0 ? stat.total / grandTotal : 0;
            statsRows.push([
                bank,
                { v: stat.count, s: 2 },
                { v: stat.total, s: 2 },
                { v: ratio, s: 3 }
            ]);
        });
        // 避免有效帳單為空時出現無意義空白
        if (statBills.length === 0) {
            statsRows.push(['（尚無帳單資料）', { v: 0, s: 2 }, { v: 0, s: 2 }, { v: 0, s: 3 }]);
        }

        return [
            { name: '總覽', rows: overviewRows },
            { name: '卡片清單', rows: cardRows },
            { name: '帳單明細', rows: billRows },
            { name: '消費統計', rows: statsRows }
        ];
    };

    // 過濾 XML 1.0 非法控制字元（保留 \t \n \r），並跳脫保留字元
    const escapeXml = (str) => String(str)
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');

    const sanitizeSheetName = (name, fallbackIndex) => {
        const cleaned = String(name === null || name === undefined ? '' : name)
            .replace(/[:\\/?*\[\]]/g, '')
            .trim()
            .slice(0, 31);
        return cleaned || `Sheet${fallbackIndex}`;
    };

    const colIndexToLetter = (idx) => {
        let n = idx;
        let out = '';
        while (n >= 0) {
            out = String.fromCharCode((n % 26) + 65) + out;
            n = Math.floor(n / 26) - 1;
        }
        return out;
    };

    const estimateDisplayWidth = (value) => {
        if (value === null || value === undefined || value === '') return 0;
        const text = String(value);
        let maxW = 0;
        text.split(/\r\n|\r|\n/).forEach((line) => {
            let w = 0;
            for (let i = 0; i < line.length; i++) {
                w += line.charCodeAt(i) > 0x7F ? 2 : 1;
            }
            if (w > maxW) maxW = w;
        });
        return maxW;
    };

    const unwrapCell = (cell) => {
        if (cell !== null && typeof cell === 'object' && !Array.isArray(cell)) {
            return { v: cell.v, s: Number.isInteger(cell.s) ? cell.s : 0 };
        }
        return { v: cell, s: 0 };
    };

    const buildWorksheetXml = (rows) => {
        const list = Array.isArray(rows) ? rows : [];
        let maxCols = 0;
        const colWidths = [];

        list.forEach((row) => {
            if (!Array.isArray(row)) return;
            if (row.length > maxCols) maxCols = row.length;
            row.forEach((cell, cIdx) => {
                const { v } = unwrapCell(cell);
                const w = estimateDisplayWidth(v);
                if (!colWidths[cIdx] || w > colWidths[cIdx]) colWidths[cIdx] = w;
            });
        });

        let colsXml = '';
        if (maxCols > 0) {
            colsXml = '<cols>';
            for (let c = 0; c < maxCols; c++) {
                const rawW = (colWidths[c] || 8) + 3;
                const clamped = Math.max(10, Math.min(42, rawW));
                colsXml += `<col min="${c + 1}" max="${c + 1}" width="${clamped}" customWidth="1"/>`;
            }
            colsXml += '</cols>';
        }

        let sheetDataXml = '<sheetData>';
        list.forEach((row, rIdx) => {
            if (!Array.isArray(row) || row.length === 0) return;
            const excelRow = rIdx + 1;
            let cellsXml = '';
            row.forEach((cell, cIdx) => {
                const { v, s } = unwrapCell(cell);
                if (v === null || v === undefined || v === '') return;
                const ref = `${colIndexToLetter(cIdx)}${excelRow}`;
                const sAttr = s > 0 ? ` s="${s}"` : '';
                if (typeof v === 'number' && Number.isFinite(v)) {
                    cellsXml += `<c r="${ref}"${sAttr}><v>${v}</v></c>`;
                } else {
                    cellsXml += `<c r="${ref}" t="inlineStr"${sAttr}><is><t xml:space="preserve">${escapeXml(v)}</t></is></c>`;
                }
            });
            if (cellsXml) {
                sheetDataXml += `<row r="${excelRow}">${cellsXml}</row>`;
            }
        });
        sheetDataXml += '</sheetData>';

        const dimRef = list.length > 0 && maxCols > 0
            ? `A1:${colIndexToLetter(maxCols - 1)}${list.length}`
            : 'A1';

        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            + `<dimension ref="${dimRef}"/>`
            + colsXml
            + sheetDataXml
            + '</worksheet>';
    };

    // Excel 規格硬規定：<fills> 的 index 0 必為 none、index 1 必為 gray125，
    // 自訂表頭填滿色必須放在 index 2 開始，否則會被覆蓋成灰網點。
    const STYLES_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        + '<numFmts count="2">'
        + '<numFmt numFmtId="164" formatCode="#,##0"/>'
        + '<numFmt numFmtId="165" formatCode="0.0%"/>'
        + '</numFmts>'
        + '<fonts count="2">'
        + '<font><sz val="11"/><name val="Calibri"/></font>'
        + '<font><b/><sz val="11"/><name val="Calibri"/></font>'
        + '</fonts>'
        + '<fills count="3">'
        + '<fill><patternFill patternType="none"/></fill>'
        + '<fill><patternFill patternType="gray125"/></fill>'
        + '<fill><patternFill patternType="solid"><fgColor rgb="FFEEF2FF"/><bgColor indexed="64"/></patternFill></fill>'
        + '</fills>'
        + '<borders count="1">'
        + '<border><left/><right/><top/><bottom/><diagonal/></border>'
        + '</borders>'
        + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        + '<cellXfs count="5">'
        + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
        + '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>'
        + '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
        + '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
        + '<xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>'
        + '</cellXfs>'
        + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
        + '</styleSheet>';

    const ROOT_RELS_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
        + '</Relationships>';

    // IEEE 802.3 CRC-32 查表
    const CRC32_TABLE = (() => {
        const table = new Uint32Array(256);
        for (let i = 0; i < 256; i++) {
            let c = i;
            for (let k = 0; k < 8; k++) {
                c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            }
            table[i] = c >>> 0;
        }
        return table;
    })();

    const crc32 = (bytes) => {
        let c = 0xFFFFFFFF;
        for (let i = 0; i < bytes.length; i++) {
            c = CRC32_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
        }
        return (c ^ 0xFFFFFFFF) >>> 0;
    };

    const toDosDateTime = (date) => {
        const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
        const year = Math.max(0, d.getFullYear() - 1980);
        const month = d.getMonth() + 1;
        const day = d.getDate();
        const hours = d.getHours();
        const minutes = d.getMinutes();
        const seconds = Math.floor(d.getSeconds() / 2);
        return {
            dosTime: (hours << 11) | (minutes << 5) | seconds,
            dosDate: (year << 9) | (month << 5) | day
        };
    };

    const buildZipBytes = (entries, exportedAt) => {
        const encoder = new TextEncoder();
        const { dosTime, dosDate } = toDosDateTime(exportedAt);
        const localChunks = [];
        const centralChunks = [];
        let offset = 0;

        entries.forEach((entry) => {
            const nameBytes = encoder.encode(entry.name);
            const dataBytes = entry.data instanceof Uint8Array ? entry.data : encoder.encode(String(entry.data));
            const crc = crc32(dataBytes);

            // Local File Header (30 bytes + filename)
            const localHeader = new Uint8Array(30 + nameBytes.length);
            const lv = new DataView(localHeader.buffer);
            lv.setUint32(0, 0x04034B50, true);
            lv.setUint16(4, 20, true);        // version needed to extract
            lv.setUint16(6, 0x0800, true);    // UTF-8 filename flag
            lv.setUint16(8, 0, true);         // compression method: store (0)
            lv.setUint16(10, dosTime, true);
            lv.setUint16(12, dosDate, true);
            lv.setUint32(14, crc, true);
            lv.setUint32(18, dataBytes.length, true);
            lv.setUint32(22, dataBytes.length, true);
            lv.setUint16(26, nameBytes.length, true);
            lv.setUint16(28, 0, true);        // extra field length
            localHeader.set(nameBytes, 30);

            localChunks.push(localHeader, dataBytes);

            // Central Directory Header (46 bytes + filename)
            const centralHeader = new Uint8Array(46 + nameBytes.length);
            const cv = new DataView(centralHeader.buffer);
            cv.setUint32(0, 0x02014B50, true);
            cv.setUint16(4, 20, true);        // version made by
            cv.setUint16(6, 20, true);        // version needed to extract
            cv.setUint16(8, 0x0800, true);    // UTF-8 filename flag
            cv.setUint16(10, 0, true);        // compression method: store (0)
            cv.setUint16(12, dosTime, true);
            cv.setUint16(14, dosDate, true);
            cv.setUint32(16, crc, true);
            cv.setUint32(20, dataBytes.length, true);
            cv.setUint32(24, dataBytes.length, true);
            cv.setUint16(28, nameBytes.length, true);
            cv.setUint16(30, 0, true);        // extra field length
            cv.setUint16(32, 0, true);        // comment length
            cv.setUint16(34, 0, true);        // disk number start
            cv.setUint16(36, 0, true);        // internal file attributes
            cv.setUint32(38, 0, true);        // external file attributes
            cv.setUint32(42, offset, true);   // relative offset of local header
            centralHeader.set(nameBytes, 46);

            centralChunks.push(centralHeader);
            offset += localHeader.length + dataBytes.length;
        });

        const centralOffset = offset;
        const centralSize = centralChunks.reduce((sum, c) => sum + c.length, 0);

        // End of Central Directory Record (22 bytes)
        const eocd = new Uint8Array(22);
        const ev = new DataView(eocd.buffer);
        ev.setUint32(0, 0x06054B50, true);
        ev.setUint16(4, 0, true);
        ev.setUint16(6, 0, true);
        ev.setUint16(8, entries.length, true);
        ev.setUint16(10, entries.length, true);
        ev.setUint32(12, centralSize, true);
        ev.setUint32(16, centralOffset, true);
        ev.setUint16(20, 0, true);

        const totalSize = centralOffset + centralSize + eocd.length;
        const output = new Uint8Array(totalSize);
        let pos = 0;
        localChunks.forEach((chunk) => { output.set(chunk, pos); pos += chunk.length; });
        centralChunks.forEach((chunk) => { output.set(chunk, pos); pos += chunk.length; });
        output.set(eocd, pos);
        return output;
    };

    /**
     * 將多張工作表打包為標準 .xlsx (Uint8Array)，零外部相依。
     */
    const buildXlsxBytes = (sheets, exportedAt = new Date()) => {
        const list = Array.isArray(sheets) && sheets.length > 0
            ? sheets
            : [{ name: 'Sheet1', rows: [] }];

        const usedNames = new Set();
        const normalized = list.map((sheet, idx) => {
            const base = sanitizeSheetName(sheet && sheet.name, idx + 1);
            let finalName = base;
            let suffix = 2;
            while (usedNames.has(finalName)) {
                const tag = `_${suffix++}`;
                finalName = base.slice(0, 31 - tag.length) + tag;
            }
            usedNames.add(finalName);
            return {
                name: finalName,
                index: idx + 1,
                rows: sheet && Array.isArray(sheet.rows) ? sheet.rows : []
            };
        });

        let contentTypesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            + '<Default Extension="xml" ContentType="application/xml"/>'
            + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>';
        normalized.forEach((s) => {
            contentTypesXml += `<Override PartName="/xl/worksheets/sheet${s.index}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
        });
        contentTypesXml += '</Types>';

        let workbookXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            + '<sheets>';
        normalized.forEach((s) => {
            workbookXml += `<sheet name="${escapeXml(s.name)}" sheetId="${s.index}" r:id="rId${s.index}"/>`;
        });
        workbookXml += '</sheets></workbook>';

        let workbookRelsXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
        normalized.forEach((s) => {
            workbookRelsXml += `<Relationship Id="rId${s.index}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${s.index}.xml"/>`;
        });
        workbookRelsXml += `<Relationship Id="rId${normalized.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`;
        workbookRelsXml += '</Relationships>';

        const entries = [
            { name: '[Content_Types].xml', data: contentTypesXml },
            { name: '_rels/.rels', data: ROOT_RELS_XML },
            { name: 'xl/workbook.xml', data: workbookXml },
            { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
            { name: 'xl/styles.xml', data: STYLES_XML }
        ];
        normalized.forEach((s) => {
            entries.push({
                name: `xl/worksheets/sheet${s.index}.xml`,
                data: buildWorksheetXml(s.rows)
            });
        });

        return buildZipBytes(entries, exportedAt);
    };

    /**
     * 產生卡片管家完整多工作表 Excel (.xlsx) 二進位位元組。
     */
    const buildCreditCardXlsx = (options = {}) => {
        const sheets = buildCreditCardWorkbookData(options);
        const exportedAt = options.exportedAt !== undefined ? options.exportedAt : new Date();
        return buildXlsxBytes(sheets, exportedAt);
    };

    root.CardExport = {
        escapeMdCell,
        formatLocalDate,
        formatLocalDateTime,
        buildCreditCardMarkdown,
        buildCreditCardWorkbookData,
        buildXlsxBytes,
        buildCreditCardXlsx
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
