#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""quote_bridge.py 的純函式單元測試（不連網、不載入 shioaji）。

執行：python3 -m unittest scripts/quotebridge/test_quote_bridge.py -v
"""

import sys
import unittest
from datetime import date, datetime
from decimal import Decimal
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

    def test_select_shioaji_futures_contracts_skips_settled_on_delivery_day(self):
        class FakeContract:
            def __init__(self, code, dm, dd=None):
                self.code = code
                self.delivery_month = dm
                self.delivery_date = dd

        contracts = [
            FakeContract('MXFL6', '202612', date(2026, 12, 16)),
            FakeContract('MXFA7', '202701', date(2027, 1, 20)),
            FakeContract('MXFB7', '202702', '2027/02/17'),
        ]
        # 結算日 13:25 仍保留 202612 為近月
        before_settle = qb.select_shioaji_futures_contracts(
            contracts, limit=2, now_tp=datetime(2026, 12, 16, 13, 25, tzinfo=TZ_TP)
        )
        self.assertEqual([c.code for c in before_settle], ['MXFL6', 'MXFA7'])

        # 結算日 13:30 起排除已結算的 MXFL6（含字串日期格式相容）
        contracts_str = [
            FakeContract('MXFL6', '202612', '2026/12/16'),
            FakeContract('MXFA7', '202701', date(2027, 1, 20)),
            FakeContract('MXFB7', '202702', date(2027, 2, 17)),
        ]
        at_settle = qb.select_shioaji_futures_contracts(
            contracts_str, limit=2, now_tp=datetime(2026, 12, 16, 13, 30, tzinfo=TZ_TP)
        )
        self.assertEqual([c.code for c in at_settle], ['MXFA7', 'MXFB7'])

        # 結算日夜盤 15:00 亦排除 202612
        night_settle = qb.select_shioaji_futures_contracts(
            contracts, limit=2, now_tp=datetime(2026, 12, 16, 15, 0, tzinfo=TZ_TP)
        )
        self.assertEqual([c.code for c in night_settle], ['MXFA7', 'MXFB7'])

    def test_sync_tw_offhours_snapshot_updates_close_and_raises_on_401(self):
        class FakeContract:
            def __init__(self, code):
                self.code = code

        class FakeInfo:
            def __init__(self, reference):
                self.reference = reference

        class FakeSnap:
            def __init__(self, code, close, change_price):
                self.code = code
                self.close = close
                self.change_price = change_price

        class FakeContractsApi:
            def __init__(self, mapping, refs):
                self.mapping = mapping
                self.refs = refs

            def get(self, sym, region=None):
                return self.mapping.get(sym) if region == 'TW' else None

            def info(self, contract):
                return FakeInfo(self.refs[contract.code])

        class FakeApi:
            def __init__(self, raise_401=False):
                self.contracts = FakeContractsApi({'2330': FakeContract('2330')}, {'2330': 2000.0})
                self.raise_401 = raise_401
                self.subscribe_called = False

            def snapshots(self, contracts):
                if self.raise_401:
                    raise RuntimeError('StatusCode: 401, Detail: Token is expired')
                return [FakeSnap('2330', 2020.0, 20.0)]

            def subscribe(self, *args, **kwargs):
                self.subscribe_called = True

        buf = qb.QuoteBuffer()
        buf.pop_patch(now_ms=10)
        prev_map = {}
        api_ok = FakeApi(raise_401=False)
        synced = qb.sync_tw_offhours_snapshot(api_ok, buf, prev_map, ['2330'])
        self.assertEqual(synced, 1)
        self.assertFalse(api_ok.subscribe_called)
        patch = buf.pop_patch(now_ms=100)
        self.assertEqual(patch['tw/2330']['p'], 2020.0)
        self.assertEqual(patch['tw/2330']['pc'], 2000.0)

        api_err = FakeApi(raise_401=True)
        with self.assertRaises(RuntimeError):
            qb.sync_tw_offhours_snapshot(api_err, buf, {}, ['2330'])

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

    def test_select_shioaji_futures_spread_filters_weekly(self):
        class FakeLeg:
            def __init__(self, code):
                self.code = code

        class FakeCombo:
            def __init__(self, combo_type, legs):
                self.combo_type = combo_type
                self.legs = [FakeLeg(c) for c in legs]

        combos = [
            FakeCombo('ComboType.WeeklyTimeSpread', ['MXFL6', 'MX4L6']),
            FakeCombo('ComboType.TimeSpread', ['MXFL6', 'MXFB7']),
            FakeCombo('ComboType.TimeSpread', ['MXFL6', 'MXFA7']),
        ]
        picked = qb.select_shioaji_futures_spread(combos, 'MXFL6', 'MXFA7')
        self.assertIsNotNone(picked)
        self.assertEqual([l.code for l in picked.legs], ['MXFL6', 'MXFA7'])
        self.assertIsNone(qb.select_shioaji_futures_spread(combos, 'MXFL6', 'MX4L6'))
        self.assertEqual(qb.format_spread_code('MXF', 'MXFL6', 'MXFA7'), 'MXFL6/A7')
        self.assertEqual(qb.format_spread_code('TMF', 'TMFL6', 'TMFA7'), 'TMFL6/A7')

    def test_local_spread_store_zero_negative_and_snapshot(self):
        class FakeSnap:
            def __init__(self, code, close, total_volume, buy_price, buy_volume, sell_price, sell_volume):
                self.code = code
                self.close = close
                self.total_volume = total_volume
                self.volume = 1
                self.buy_price = buy_price
                self.buy_volume = buy_volume
                self.sell_price = sell_price
                self.sell_volume = sell_volume

        store = qb.LocalSpreadStore()
        store.configure_product('TMF', 'TMFL6', 'TMFA7', '202612', '202701', 'TMFL6/A7')
        # 允許 0.0（平價差）與負數（逆價差）
        snap_zero = FakeSnap('TMFL6/A7', close=0.0, total_volume=5, buy_price=-2.0, buy_volume=3, sell_price=0.0, sell_volume=4)
        store.update_spread_snapshot('TMF', snap_zero, 'day', ts=1000)
        payload = store.pop_payload(now=2000)
        prod = payload['products']['TMF']
        self.assertEqual(prod['spread_last'], 0.0)
        self.assertEqual(prod['spread_vol'], 5)
        self.assertEqual(prod['spread_bid1'], -2.0)
        self.assertEqual(prod['spread_bid1_vol'], 3)
        self.assertEqual(prod['spread_ask1'], 0.0)
        self.assertEqual(prod['spread_ask1_vol'], 4)

        # 量為 0 時視為無委託/無成交
        snap_empty = FakeSnap('TMFL6/A7', close=0.0, total_volume=0, buy_price=0.0, buy_volume=0, sell_price=0.0, sell_volume=0)
        store2 = qb.LocalSpreadStore()
        store2.configure_product('TMF', 'TMFL6', 'TMFA7', '202612', '202701', 'TMFL6/A7')
        store2.update_spread_snapshot('TMF', snap_empty, 'night', ts=1000)
        p2 = store2.pop_payload(now=2000)['products']['TMF']
        self.assertIsNone(p2['spread_last'])
        self.assertIsNone(p2['spread_bid1'])
        self.assertIsNone(p2['spread_ask1'])

    def test_apply_shioaji_spread_tick_and_bidask(self):
        class FakeSpreadTick:
            def __init__(self, code, close, total_volume, volume=1, simtrade=0):
                self.code = code
                self.close = close
                self.total_volume = total_volume
                self.volume = volume
                self.simtrade = simtrade

        class FakeSpreadBidAsk:
            def __init__(self, code, bid_p, bid_v, ask_p, ask_v, simtrade=0):
                self.code = code
                self.bid_price = bid_p
                self.bid_volume = bid_v
                self.ask_price = ask_p
                self.ask_volume = ask_v
                self.simtrade = simtrade

        store = qb.LocalSpreadStore()
        store.configure_product('MXF', 'MXFL6', 'MXFA7', '202612', '202701', 'MXFL6/A7')
        smap = {'MXFL6/A7': 'MXF'}

        # simtrade=1 應略過
        self.assertFalse(qb.apply_shioaji_spread_tick(store, FakeSpreadTick('MXFL6/A7', -99, 10, simtrade=1), smap, 'day'))
        self.assertFalse(qb.apply_shioaji_spread_bidask(store, FakeSpreadBidAsk('MXFL6/A7', [-50], [1], [-40], [1], simtrade=1), smap, 'day'))

        # 正常負價差 tick 與 bidask
        self.assertTrue(qb.apply_shioaji_spread_tick(store, FakeSpreadTick('MXFL6/A7', -5.0, 20, 2, simtrade=0), smap, 'night'))
        self.assertTrue(qb.apply_shioaji_spread_bidask(store, FakeSpreadBidAsk('MXFL6/A7', [-8.0, -9.0], [2, 5], [-4.0, -3.0], [7, 10], simtrade=0), smap, 'night'))
        p = store.pop_payload(now=3000)['products']['MXF']
        self.assertEqual(p['spread_last'], -5.0)
        self.assertEqual(p['spread_bid1'], -8.0)
        self.assertEqual(p['spread_ask1'], -4.0)
        self.assertEqual(p['spread_ask1_vol'], 7)

    def test_pinned_futures_do_not_pollute_rtdb(self):
        class FakeFopTick:
            def __init__(self, code, close, simtrade=0):
                self.code = code
                self.close = close
                self.simtrade = simtrade

        buf = qb.QuoteBuffer()
        buf.pop_patch(now_ms=100)
        store = qb.LocalSpreadStore()
        store.configure_product('TMF', 'TMFL6', 'TMFA7', '202612', '202701', 'TMFL6/A7')
        fmap = {'TMFL6': {'symbol': 'TMF', 'cid': 'TMF', 'contract_month': '202612', 'is_near': True, 'to_rtdb': False}}
        qb.apply_shioaji_fop_tick(buf, FakeFopTick('TMFL6', 37320), fmap, 'day', spread_store=store)
        self.assertIsNone(buf.pop_patch(force_heartbeat=False, now_ms=200))
        sp = store.pop_payload(now=200)['products']['TMF']
        self.assertEqual(sp['near_last'], 37320.0)

    def test_tw_snapshot_and_tick_reference_close_fallbacks(self):
        class FakeTwSnap:
            def __init__(self, code, close, change_price):
                self.code = code
                self.close = close
                self.change_price = change_price

        class FakeTwTick:
            def __init__(self, code, close, price_chg, simtrade=0):
                self.code = code
                self.close = close
                self.price_chg = price_chg
                self.simtrade = simtrade

        buf = qb.QuoteBuffer()
        buf.pop_patch(now_ms=10)
        tw_prev = {}

        # 1) Snapshot 沒有 reference 欄位時，用 close - change_price（含正、負、平盤 0）推算 pc
        qb.apply_shioaji_snapshot(buf, FakeTwSnap('2330', 2070, 60), 'tw', tw_prev)
        qb.apply_shioaji_snapshot(buf, FakeTwSnap('0050', 88.35, 2.2), 'tw', tw_prev)
        qb.apply_shioaji_snapshot(buf, FakeTwSnap('2454', 1400, 0), 'tw', tw_prev)
        patch = buf.pop_patch(now_ms=100)
        self.assertEqual(patch['tw/2330']['pc'], 2010.0)
        self.assertEqual(patch['tw/0050']['pc'], 86.15)
        self.assertEqual(patch['tw/2454']['pc'], 1400.0)

        # 2) 已預填官方 reference（來自 api.contracts.info）時優先保留，不被 change_price 蓋掉
        tw_prev2 = {'2330': 2005.0}
        qb.apply_shioaji_snapshot(buf, FakeTwSnap('2330', 2070, 60), 'tw', tw_prev2)
        p2 = buf.pop_patch(now_ms=200)
        self.assertEqual(p2['tw/2330']['pc'], 2005.0)

        # 3) TickSTKv1 在 prev_close_map 為空時以 close - price_chg 補算 pc，且後續無 pc 更新不洗掉既有 pc
        tw_prev3 = {}
        qb.apply_shioaji_tw_tick(buf, FakeTwTick('2317', 255.0, -5.0), tw_prev3)
        p3 = buf.pop_patch(now_ms=300)
        self.assertEqual(p3['tw/2317']['pc'], 260.0)
        buf.update_tw('2317', 256.0, pc=None, ts=400)
        p4 = buf.pop_patch(now_ms=400)
        self.assertEqual(p4['tw/2317']['pc'], 260.0)

    def test_futures_previous_close_from_mis_shioaji_and_buffer_preserve(self):
        class FakeFopSnap:
            def __init__(self, code, close, change_price):
                self.code = code
                self.close = close
                self.change_price = change_price

        class FakeFopTick:
            def __init__(self, code, close, price_chg=None, simtrade=0):
                self.code = code
                self.close = close
                self.price_chg = price_chg
                self.simtrade = simtrade

        # 1) MIS CRefPrice
        items = [
            {'SymbolID': 'MXFL6-F', 'CLastPrice': '37300.0', 'CRefPrice': '36520.0', 'CDate': '20261214', 'CTime': '091500'},
        ]
        near, by_month = qb.parse_taifex_mis_list(items, ref_year=2026)
        self.assertEqual(near['pc'], 36520.0)
        self.assertEqual(by_month['202612']['pc'], 36520.0)

        # 2) Shioaji Snapshot & TickFOPv1 change_price/price_chg 推算並保留既有 pc
        buf = qb.QuoteBuffer()
        buf.pop_patch(now_ms=10)
        fmap = {'MXFL6': {'symbol': 'MTX', 'cid': 'MXF', 'contract_month': '202612', 'is_near': True, 'to_rtdb': True}}
        fut_prev = {}
        qb.apply_shioaji_snapshot(buf, FakeFopSnap('MXFL6', 37300, 780), 'fut', fut_prev, fut_code_map=fmap, session_name='day')
        p1 = buf.pop_patch(now_ms=100)
        self.assertEqual(fut_prev['MXFL6'], 36520.0)
        self.assertEqual(p1['futures/MTX']['pc'], 36520.0)
        self.assertEqual(p1['futures/MTX_202612']['pc'], 36520.0)

        # 後續 Tick 沒帶 price_chg 時仍保留既有 pc
        qb.apply_shioaji_fop_tick(buf, FakeFopTick('MXFL6', 37325, price_chg=None), fmap, 'day', prev_close_map=fut_prev)
        p2 = buf.pop_patch(now_ms=200)
        self.assertEqual(p2['futures/MTX']['p'], 37325.0)
        self.assertEqual(p2['futures/MTX']['pc'], 36520.0)

        # 若從未有快照，TickFOPv1 可直接從 price_chg 補算 pc
        fut_prev2 = {}
        qb.apply_shioaji_fop_tick(buf, FakeFopTick('MXFL6', 37280, price_chg=-40), fmap, 'night', prev_close_map=fut_prev2)
        p3 = buf.pop_patch(now_ms=300)
        self.assertEqual(p3['futures/MTX']['pc'], 37320.0)

    def test_shioaji_v18_str_decimal_fields_and_us_preopen_guard(self):
        class FakeStrTwTick:
            def __init__(self, code, close, price_chg):
                self.code = code
                self.close = close
                self.price_chg = price_chg
                self.simtrade = False

        class FakeStrFopTick:
            def __init__(self, code, close, price_chg):
                self.code = code
                self.close = close
                self.price_chg = price_chg
                self.simtrade = False

        class FakeDecimalUsTick:
            def __init__(self, code, close, price_chg, updates_last=True):
                self.code = code
                self.close = close
                self.price = close
                self.price_chg = price_chg
                self.updates_last = updates_last
                self.session = None

        class FakeUsPreopenSnap:
            def __init__(self, code, open_p, close_p, ref_p):
                self.code = code
                self.open = open_p
                self.close = close_p
                self.reference = ref_p
                self.ext_close = None
                self.session = None

        buf = qb.QuoteBuffer()
        buf.pop_patch(now_ms=10)

        # 1) Shioaji 1.8.1 TickSTKv1.close / price_chg 為 str 時仍能正確解析並推算 pc
        tw_prev = {}
        qb.apply_shioaji_tw_tick(buf, FakeStrTwTick('2330', '1085.0', '15.0'), tw_prev)
        p_tw = buf.pop_patch(now_ms=100)
        self.assertEqual(p_tw['tw/2330']['p'], 1085.0)
        self.assertEqual(p_tw['tw/2330']['pc'], 1070.0)

        # 2) TickFOPv1.price_chg 為負字串時正確推算 pc
        fut_prev = {}
        fmap = {'MXFA7': {'symbol': 'MTX', 'cid': 'MXF', 'contract_month': '202701', 'is_near': True, 'to_rtdb': True}}
        qb.apply_shioaji_fop_tick(buf, FakeStrFopTick('MXFA7', '35100', '-80'), fmap, 'night', prev_close_map=fut_prev)
        p_fut = buf.pop_patch(now_ms=200)
        self.assertEqual(p_fut['futures/MTX']['p'], 35100.0)
        self.assertEqual(p_fut['futures/MTX']['pc'], 35180.0)

        # 3) 美股盤前 UsSnapshot(open=0, close==reference) 不得寫入 pc=close 把漲跌洗成 0%
        us_prev = {}
        qb.apply_shioaji_snapshot(buf, FakeUsPreopenSnap('AAPL', 0.0, 250.0, 250.0), 'us', us_prev)
        p_us_snap = buf.pop_patch(now_ms=300)
        self.assertEqual(us_prev['AAPL'], 250.0)
        self.assertEqual(p_us_snap['us/AAPL']['p'], 250.0)
        self.assertNotIn('pc', p_us_snap['us/AAPL'])

        # 4) UsTick updates_last=False 略過；updates_last=True + Decimal price_chg 正常更新
        us_prev2 = {}
        qb.apply_shioaji_us_tick(buf, FakeDecimalUsTick('MSFT', Decimal('410.0'), Decimal('5.0'), updates_last=False), us_prev2)
        self.assertIsNone(buf.pop_patch(force_heartbeat=False, now_ms=400))
        qb.apply_shioaji_us_tick(buf, FakeDecimalUsTick('MSFT', Decimal('415.0'), Decimal('5.0'), updates_last=True), us_prev2)
        p_us_tick = buf.pop_patch(now_ms=500)
        self.assertEqual(p_us_tick['us/MSFT']['p'], 415.0)
        self.assertEqual(p_us_tick['us/MSFT']['pc'], 410.0)

    def test_session_epoch_fatal_error_and_stream_health(self):
        class TokenError(Exception):
            pass

        self.assertTrue(qb.is_shioaji_fatal_session_error(TokenError('expired')))
        self.assertTrue(qb.is_shioaji_fatal_session_error(RuntimeError('StatusCode: 401, Detail: Token is expired')))
        self.assertTrue(qb.is_shioaji_fatal_session_error(RuntimeError('SubCode(SessionNotEstablished)')))
        self.assertFalse(qb.is_shioaji_fatal_session_error(RuntimeError('temporary read timeout')))

        self.assertEqual(qb.compute_shioaji_session_epoch(datetime(2026, 12, 16, 8, 30, tzinfo=TZ_TP)), '2026-12-16_early')
        self.assertEqual(qb.compute_shioaji_session_epoch(datetime(2026, 12, 16, 9, 0, tzinfo=TZ_TP)), '2026-12-16_day')
        self.assertEqual(qb.compute_shioaji_session_epoch(datetime(2026, 12, 16, 14, 55, tzinfo=TZ_TP)), '2026-12-16_night')

        # 訂閱初期尚在寬限期內視為健康，逾寬限期仍無 tick 則降級；有 tick 但超過 120s 無更新亦降級
        self.assertFalse(qb.is_shioaji_stream_healthy(False, 100.0, 100.0, 110.0))
        self.assertTrue(qb.is_shioaji_stream_healthy(True, 100.0, 0.0, 150.0, grace_sec=90.0))
        self.assertFalse(qb.is_shioaji_stream_healthy(True, 100.0, 0.0, 200.0, grace_sec=90.0))
        self.assertTrue(qb.is_shioaji_stream_healthy(True, 100.0, 200.0, 300.0, stale_sec=120.0))
        self.assertFalse(qb.is_shioaji_stream_healthy(True, 100.0, 200.0, 330.0, stale_sec=120.0))

    def test_shioaji_health_tracker_alerts_cooldown_and_recovery(self):
        tracker = qb.ShioajiHealthTracker(fail_threshold=3, stale_alert_sec=180.0, cooldown_sec=3600.0)
        self.assertEqual(tracker.snapshot_dict(1000)['status'], 'idle')

        # 前兩次錯誤僅標記 reconnecting，不觸發告警
        self.assertIsNone(tracker.record_error('timeout 1', 10.0))
        self.assertEqual(tracker.snapshot_dict(10000)['status'], 'reconnecting')
        self.assertIsNone(tracker.record_error('timeout 2', 20.0))

        # 連續第 3 次錯誤觸發告警，冷卻期內第 4 次不洗版
        evt3 = tracker.record_error('401 expired', 30.0)
        self.assertEqual(evt3[0], 'alert')
        self.assertIn('401 expired', evt3[1])
        self.assertEqual(tracker.snapshot_dict(30000)['status'], 'error')
        self.assertIsNone(tracker.record_error('401 expired', 120.0))

        # 超過冷卻期（3600s）才再次提醒
        evt_cd = tracker.record_error('still failing', 3640.0)
        self.assertEqual(evt_cd[0], 'alert')

        # 恢復健康時發送 recovered 並清除 error
        rec = tracker.record_healthy(3700.0)
        self.assertEqual(rec[0], 'recovered')
        self.assertEqual(tracker.snapshot_dict(3700000), {'status': 'ok', 'updatedAt': 3700000})
        self.assertIsNone(tracker.record_healthy(3710.0))

        # 盤中靜默滿 180 秒觸發 degraded 告警，休市 record_idle() 清除計時
        self.assertIsNone(tracker.record_active_stale('台股', 5000.0))
        self.assertIsNone(tracker.record_active_stale('台股', 5150.0))
        evt_stale = tracker.record_active_stale('台股', 5185.0)
        self.assertEqual(evt_stale[0], 'alert')
        self.assertEqual(tracker.snapshot_dict(5185000)['status'], 'degraded')

        tracker.record_idle()
        self.assertEqual(tracker.snapshot_dict(5200000)['status'], 'idle')

        # QuoteBuffer 亦應正確夾帶並去重 shioaji 狀態
        buf = qb.QuoteBuffer()
        buf.pop_patch(now_ms=100)
        buf.set_shioaji_status({'status': 'error', 'error': '401', 'updatedAt': 200})
        p = buf.pop_patch(force_heartbeat=False, now_ms=300)
        self.assertEqual(p['shioaji'], {'status': 'error', 'error': '401', 'updatedAt': 200})
        buf.set_shioaji_status({'status': 'error', 'error': '401', 'updatedAt': 400})
        self.assertIsNone(buf.pop_patch(force_heartbeat=False, now_ms=500))

    def test_get_telegram_creds_uses_iris_system_channel(self):
        import types
        from unittest import mock

        store = {
            ('mywallet-telegram', 'bot_token'): 'BILL_TOK',
            ('mywallet-telegram', 'bill_chat_id'): '-100bill',
        }
        fake_keyring = types.SimpleNamespace(
            get_password=lambda svc, acc: store.get((svc, acc))
        )
        with mock.patch.dict(sys.modules, {'keyring': fake_keyring}):
            # 只有帳單機器人憑證時回 (None, None)，絕不混用帳單頻道
            self.assertEqual(qb.get_telegram_creds({}), (None, None))
            self.assertEqual(qb.get_telegram_target_label({}), '未設定')

            # 只有 iris_bot_token + chat_id 時退回個人聊天室
            store[('mywallet-telegram', 'iris_bot_token')] = 'IRIS_TOK'
            store[('mywallet-telegram', 'chat_id')] = '999'
            self.assertEqual(qb.get_telegram_creds({}), ('IRIS_TOK', '999'))
            self.assertEqual(qb.get_telegram_target_label({}), 'iris_bot_token → 個人聊天室')

            # 同時設有 iris_chat_id 時優先送到系統通知頻道
            store[('mywallet-telegram', 'iris_chat_id')] = '-100sys'
            self.assertEqual(qb.get_telegram_creds({}), ('IRIS_TOK', '-100sys'))
            self.assertEqual(qb.get_telegram_target_label({}), 'iris_bot_token → 系統通知頻道')

    def test_strict_trading_hours_exclude_preopen_closing_auction_and_buffers(self):
        # 台股：試撮 08:55/09:00 與尾盤集合競價/收盤緩衝 13:25/13:34 皆不告警；09:02~13:24 才告警
        for hh, mm in ((8, 55), (9, 0), (13, 25), (13, 34)):
            self.assertFalse(qb.is_tw_stock_strict_hours(datetime(2026, 12, 17, hh, mm, tzinfo=TZ_TP)))
        for hh, mm in ((9, 2), (10, 30), (13, 24)):
            self.assertTrue(qb.is_tw_stock_strict_hours(datetime(2026, 12, 17, hh, mm, tzinfo=TZ_TP)))

        # 期貨：前後緩衝 08:44、13:45、13:50、14:58、05:02 為 False；連續撮合為 True（含週六清晨 04:58）
        for hh, mm in ((8, 44), (13, 45), (13, 50), (14, 58), (5, 2)):
            self.assertFalse(qb.is_futures_strict_hours(datetime(2026, 12, 17, hh, mm, tzinfo=TZ_TP)))
        for hh, mm in ((8, 47), (13, 43), (15, 2)):
            self.assertTrue(qb.is_futures_strict_hours(datetime(2026, 12, 17, hh, mm, tzinfo=TZ_TP)))
        self.assertTrue(qb.is_futures_strict_hours(datetime(2026, 12, 19, 4, 58, tzinfo=TZ_TP)))
        self.assertFalse(qb.is_futures_strict_hours(datetime(2026, 12, 19, 5, 2, tzinfo=TZ_TP)))

        # 美股正規盤（ET）：開收盤緩衝 09:25/09:30/16:00/16:05 為 False；09:32~15:58 為 True
        for hh, mm in ((9, 25), (9, 30), (16, 0), (16, 5)):
            self.assertFalse(qb.is_us_regular_strict_hours(datetime(2026, 12, 17, hh, mm, tzinfo=TZ_ET)))
        for hh, mm in ((9, 32), (12, 0), (15, 58)):
            self.assertTrue(qb.is_us_regular_strict_hours(datetime(2026, 12, 17, hh, mm, tzinfo=TZ_ET)))


if __name__ == '__main__':
    unittest.main()
