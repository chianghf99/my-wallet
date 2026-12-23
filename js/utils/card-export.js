// 卡片管家 Markdown 匯出共用純函式（零瀏覽器與 Firebase 全域依賴）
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

    const formatTicket = (ticket) => {
        if (!ticket) return '-';
        const str = String(ticket).trim();
        if (!str) return '-';
        if (str === '愛金卡') return '愛金卡 (icash)';
        return escapeMdCell(str);
    };

    const formatLast4 = (last4) => {
        if (last4 === null || last4 === undefined) return '-';
        const clean = String(last4).trim();
        if (!clean) return '-';
        return `\`${clean.replace(/`/g, '')}\``;
    };

    const resolveCardAddress = (card, includeAddress, getCardAddress) => {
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
        return escapeMdCell(raw);
    };

    const resolveCardExpiry = (card, getCardExpiry) => {
        const raw = typeof getCardExpiry === 'function'
            ? getCardExpiry(card)
            : (card && card.expiry ? card.expiry : '');
        return escapeMdCell(raw);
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
     * 產生卡片管家完整 Markdown 備份文字（UTF-8，末尾單一換行）。
     */
    const buildCreditCardMarkdown = (options = {}) => {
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
        const historyTotal = historyBills.reduce((sum, b) => sum + (Number(b.amount) || 0), 0);

        const lines = [];
        lines.push('# 卡片管家資料備份');
        lines.push('');
        lines.push(`- 匯出時間：${formatLocalDateTime(exportedAt)}`);
        lines.push(`- 總卡片數：${cards.length} 張（跨 ${groups.length} 家銀行）`);
        lines.push(`- 總信用額度：${totalLimit > 0 ? `NT$ ${formatAmount(totalLimit)}` : '未設定'}`);
        lines.push(`- 待繳帳單：${unpaidBills.length} 筆，合計 NT$ ${formatAmount(unpaidTotal)}`);
        lines.push(`- 歷史已繳帳單：${historyBills.length} 筆，合計 NT$ ${formatAmount(historyTotal)}`);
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
                        formatLast4(card.last4),
                        resolveCardExpiry(card, getCardExpiry),
                        formatDayOfMonth(card.day),
                        formatDayOfMonth(card.dueDay),
                        escapeMdCell(card.autopayFrom),
                        formatTicket(card.ticket),
                        escapeMdCell(card.notes)
                    ];
                    if (includeAddress) {
                        row.push(resolveCardAddress(card, true, getCardAddress));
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
                    const statusLabel = bill.status === 'paid' ? '已繳' : escapeMdCell(bill.status);
                    lines.push(`| ${escapeMdCell(bill.name)} | ${formatAmount(bill.amount)} | ${escapeMdCell(bill.date)} | ${statusLabel} |`);
                });
                lines.push('');
            });
        }

        // 消費統計
        lines.push('## 消費統計');
        lines.push('');
        if (bills.length === 0) {
            lines.push('（尚無帳單資料）');
            lines.push('');
        } else {
            const yearStats = {};
            const bankStats = {};
            let grandTotal = 0;

            bills.forEach((bill) => {
                if (!bill) return;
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

            lines.push('### 依年度彙總');
            lines.push('');
            lines.push('| 年度 | 筆數 | 總金額 (NT$) |');
            lines.push('| --- | ---: | ---: |');
            Object.keys(yearStats).sort(compareYearDesc).forEach((year) => {
                const stat = yearStats[year];
                const label = year === '未知年份' ? '未知年份' : `${year} 年`;
                lines.push(`| ${label} | ${stat.count} | ${formatAmount(stat.total)} |`);
            });
            lines.push('');

            lines.push('### 依銀行彙總');
            lines.push('');
            lines.push('| 銀行 | 筆數 | 總金額 (NT$) | 佔比 |');
            lines.push('| --- | ---: | ---: | ---: |');
            Object.keys(bankStats)
                .sort((a, b) => bankStats[b].total - bankStats[a].total || a.localeCompare(b))
                .forEach((bank) => {
                    const stat = bankStats[bank];
                    const pct = grandTotal > 0 ? ((stat.total / grandTotal) * 100).toFixed(1) : '0.0';
                    lines.push(`| ${escapeMdCell(bank)} | ${stat.count} | ${formatAmount(stat.total)} | ${pct}% |`);
                });
            lines.push('');
        }

        // 末尾保留單一換行
        return lines.join('\n').replace(/\n+$/, '') + '\n';
    };

    root.CardExport = {
        escapeMdCell,
        formatLocalDate,
        formatLocalDateTime,
        buildCreditCardMarkdown
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
