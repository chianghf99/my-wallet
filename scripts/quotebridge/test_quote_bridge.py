#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""quote_bridge.py 的純函式單元測試（不連網、不載入 shioaji）。

執行：python3 -m unittest scripts/quotebridge/test_quote_bridge.py -v
"""

import sys
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
import quote_bridge as qb  # noqa: E402

TZ_TP = ZoneInfo('Asia/Taipei')
TZ_ET = ZoneInfo('America/New_York')


class QuoteBridgePureTests(unittest.TestCase):
    def test_rtdb_key_encoding(self):
        self.assertEqual(qb.encode_rtdb_key('brk.b'), 'BRK_DOT_B')
        self.assertEqual(qb.decode_rtdb_key('BRK_DOT_B'), 'BRK.B')
        self.assertEqual(qb.normalize_tw_symbol('2330.TW'), '2330')
        self.assertEqual(qb.normalize_tw_symbol('6488.two'), '6488')

    def test_tw_stock_hours(self):
        # 週一 09:05 → 開盤
        self.assertTrue(qb.is_tw_stock_hours(datetime(2026, 12, 14, 9, 5, tzinfo=TZ_TP)))
        # 週一 13:40 → 收盤後
        self.assertFalse(qb.is_tw_stock_hours(datetime(2026, 12, 14, 13, 40, tzinfo=TZ_TP)))
        # 週六 10:00 → 休市
        self.assertFalse(qb.is_tw_stock_hours(datetime(2026, 12, 12, 10, 0, tzinfo=TZ_TP)))

    def test_futures_sessions_including_saturday_dawn(self):
        self.assertEqual(qb.get_futures_session_mode(datetime(2026, 12, 14, 9, 0, tzinfo=TZ_TP)), 'day')
        self.assertEqual(qb.get_futures_session_mode(datetime(2026, 12, 14, 14, 30, tzinfo=TZ_TP)), None)
        self.assertEqual(qb.get_futures_session_mode(datetime(2026, 12, 14, 21, 0, tzinfo=TZ_TP)), 'night')
        # 週六凌晨 04:30 仍屬於週五夜盤
        self.assertEqual(qb.get_futures_session_mode(datetime(2026, 12, 12, 4, 30, tzinfo=TZ_TP)), 'night')
        # 週六 05:15 已收盤
        self.assertEqual(qb.get_futures_session_mode(datetime(2026, 12, 12, 5, 15, tzinfo=TZ_TP)), None)
        # 週一凌晨 03:00 沒有週日夜盤
        self.assertEqual(qb.get_futures_session_mode(datetime(2026, 12, 14, 3, 0, tzinfo=TZ_TP)), None)

    def test_us_sessions_dst_and_maintenance(self):
        # 週一美東 10:00 EST → regular
        self.assertEqual(qb.get_us_session_mode(datetime(2026, 12, 14, 10, 0, tzinfo=TZ_ET)), 'regular')
        # 週一美東 17:30 EST → extended
        self.assertEqual(qb.get_us_session_mode(datetime(2026, 12, 14, 17, 30, tzinfo=TZ_ET)), 'extended')
        # 週一美東 20:30 EST → 維護休市 closed
        self.assertEqual(qb.get_us_session_mode(datetime(2026, 12, 14, 20, 30, tzinfo=TZ_ET)), 'closed')
        # 週日美東 21:00 EST → 夜盤 extended
        self.assertEqual(qb.get_us_session_mode(datetime(2026, 12, 13, 21, 0, tzinfo=TZ_ET)), 'extended')
        # 週六中午 → closed
        self.assertEqual(qb.get_us_session_mode(datetime(2026, 12, 12, 12, 0, tzinfo=TZ_ET)), 'closed')

    def test_yahoo_chart_payload_parsing(self):
        payload = {
            'chart': {
                'result': [{
                    'meta': {
                        'regularMarketPrice': 138.81,
                        'previousClose': 150.57,
                        'fulldayPrice': 137.71,
                    }
                }]
            }
        }
        self.assertEqual(
            qb.parse_yahoo_chart_payload(payload),
            {'p': 138.81, 'pc': 150.57, 'ext': 137.71},
        )

    def test_taifex_mis_parsing_skips_weekly_and_spot(self):
        items = [
            {'SymbolID': 'MXF-S', 'CLastPrice': '23000.0', 'CDate': '20261211', 'CTime': '133315'},
            {'SymbolID': 'MX2L6-F', 'CLastPrice': '23999.0', 'CDate': '20261211', 'CTime': '134455'},
            {'SymbolID': 'MXFL6-F', 'CLastPrice': '23150.0', 'CDate': '20261211', 'CTime': '134500'},
            {'SymbolID': 'MXFA7-F', 'CLastPrice': '23220.0', 'CDate': '20261211', 'CTime': '134450'},
        ]
        near, by_month = qb.parse_taifex_mis_list(items, ref_year=2026)
        self.assertEqual(near['contractMonth'], '202612')
        self.assertEqual(near['p'], 23150.0)
        self.assertIn('202701', by_month)
        self.assertEqual(by_month['202701']['p'], 23220.0)

    def test_quote_buffer_multipath_patch_and_dedup(self):
        buf = qb.QuoteBuffer()
        buf.update_tw('2330.TW', 1085, pc=1070, ts=1000)
        buf.update_us('BRK.B', p=465.2, pc=463.0, ts=2000)
        buf.update_us('BRK.B', ext=466.0, ts=3000)
        patch1 = buf.pop_patch(now_ms=5000)
        self.assertEqual(patch1['tw/2330'], {'p': 1085.0, 'pc': 1070.0, 'ts': 1000})
        self.assertEqual(patch1['us/BRK_DOT_B'], {'p': 465.2, 'pc': 463.0, 'ext': 466.0, 'ts': 3000})
        self.assertEqual(patch1['heartbeatAt'], 5000)

        # 重複相同價格不產生 patch；強制心跳才產生只含 heartbeatAt 的 patch
        buf.update_tw('2330', 1085, pc=1070, ts=6000)
        self.assertIsNone(buf.pop_patch(force_heartbeat=False, now_ms=6000))
        hb = buf.pop_patch(force_heartbeat=True, now_ms=7000)
        self.assertEqual(hb, {'heartbeatAt': 7000})

    def test_extract_tick_arg_compat(self):
        self.assertEqual(qb.extract_tick_arg('T1'), 'T1')
        self.assertEqual(qb.extract_tick_arg('TSE', 'T2'), 'T2')
        self.assertIsNone(qb.extract_tick_arg())

    def test_select_shioaji_futures_contracts_filters_aliases(self):
        class FakeContract:
            def __init__(self, code, dm):
                self.code = code
                self.delivery_month = dm

        raw = [
            FakeContract('MXFR1', '202612'),
            FakeContract('MXFR2', '202701'),
            FakeContract('MX1L6', '202612'),
            FakeContract('MXFA7', '202701'),
            FakeContract('MXFL6', '202612'),
            FakeContract('MXFB7', '202702'),
        ]
        picked = qb.select_shioaji_futures_contracts(raw, limit=2)
        self.assertEqual([c.code for c in picked], ['MXFL6', 'MXFA7'])

    def test_apply_shioaji_us_tick_dual_track(self):
        class FakeSession:
            def __init__(self, name, is_ext):
                self.name = name
                self.is_extended_hours = is_ext

        class FakeUsTick:
            def __init__(self, code, close=0, ext_close=0, session=None):
                self.code = code
                self.close = close
                self.price = close
                self.ext_close = ext_close
                self.session = session

        buf = qb.QuoteBuffer()
        prev_map = {'BRK.B': 460.0}
        # 正規盤更新 p 與 pc
        qb.apply_shioaji_us_tick(buf, FakeUsTick('BRK.B', close=465.2, session=FakeSession('Regular', False)), prev_map)
        p1 = buf.pop_patch(now_ms=1000)
        self.assertEqual(p1['us/BRK_DOT_B']['p'], 465.2)
        self.assertEqual(p1['us/BRK_DOT_B']['pc'], 460.0)
        self.assertNotIn('ext', p1['us/BRK_DOT_B'])

        # 盤外時段只更新 ext，絕不動 p
        qb.apply_shioaji_us_tick(buf, FakeUsTick('BRK.B', close=465.2, ext_close=466.5, session=FakeSession('AfterHours', True)), prev_map)
        p2 = buf.pop_patch(now_ms=2000)
        self.assertEqual(p2['us/BRK_DOT_B']['p'], 465.2)
        self.assertEqual(p2['us/BRK_DOT_B']['ext'], 466.5)

    def test_apply_shioaji_fop_tick_skips_simtrade(self):
        class FakeFopTick:
            def __init__(self, code, close, simtrade=0):
                self.code = code
                self.close = close
                self.simtrade = simtrade

        buf = qb.QuoteBuffer()
        buf.pop_patch(now_ms=500)  # 清除初始 sources 標記
        fmap = {'TXFL6': {'symbol': 'TX', 'contract_month': '202612', 'is_near': True}}
        qb.apply_shioaji_fop_tick(buf, FakeFopTick('TXFL6', 99999, simtrade=1), fmap, 'day')
        self.assertIsNone(buf.pop_patch(force_heartbeat=False, now_ms=1000))

        qb.apply_shioaji_fop_tick(buf, FakeFopTick('TXFL6', 23500, simtrade=0), fmap, 'night')
        patch = buf.pop_patch(now_ms=2000)
        self.assertEqual(patch['futures/TX']['p'], 23500.0)
        self.assertEqual(patch['futures/TX']['session'], 'night')
        self.assertEqual(patch['futures/TX_202612']['p'], 23500.0)

    def test_apply_shioaji_snapshot_supports_v2_reference(self):
        class FakeSnap:
            def __init__(self, code, close, reference, ext_close=0):
                self.code = code
                self.close = close
                self.reference = reference
                self.ext_close = ext_close
                self.session = None

        buf = qb.QuoteBuffer()
        tw_prev, us_prev = {}, {}
        qb.apply_shioaji_snapshot(buf, FakeSnap('2330', 1085, 1070), 'tw', tw_prev)
        qb.apply_shioaji_snapshot(buf, FakeSnap('AAPL', 338.65, 341.43, ext_close=339.46), 'us', us_prev)
        patch = buf.pop_patch(now_ms=3000)
        self.assertEqual(tw_prev['2330'], 1070.0)
        self.assertEqual(patch['tw/2330']['p'], 1085.0)
        self.assertEqual(patch['tw/2330']['pc'], 1070.0)
        self.assertEqual(patch['us/AAPL']['p'], 338.65)
        self.assertEqual(patch['us/AAPL']['ext'], 339.46)


if __name__ == '__main__':
    unittest.main()
