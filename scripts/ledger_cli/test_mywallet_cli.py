#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Offline unit tests for scripts/ledger_cli/mywallet_cli.py."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import mywallet_cli as cli  # noqa: E402

PROJECT = "test-proj"
OWNER = "owner-uid-123"


def _make_seq_id(prefix: str = "id"):
    counter = {"n": 0}

    def _gen():
        counter["n"] += 1
        return f"{prefix}{counter['n']:04d}"

    return _gen


def _field_val(write: dict, key: str):
    return cli.from_fs(write["update"]["fields"][key])


class TestPlanning(unittest.TestCase):
    def test_stock_buy_existing_updates_avg_and_cash(self):
        stocks = [{
            "_id": "stk1",
            "symbol": "TEST1",
            "name": "測試股",
            "currency": "TWD",
            "shares": 100,
            "avgCost": 10.0,
            "currentPrice": 12.0,
        }]
        cash = {"twd": 5000, "usd": 100}
        plan = cli.plan_stock_buy(
            PROJECT, OWNER, stocks, cash,
            symbol="test1", shares=100, total_amount=1400, currency="TWD",
            date_str="2026-12-22", memo="加碼", sync_cash=True, id_gen=_make_seq_id("tx"),
        )
        self.assertEqual(len(plan["writes"]), 3)
        stk_w, tx_w, cash_w = plan["writes"]
        self.assertEqual(stk_w["updateMask"]["fieldPaths"], ["shares", "avgCost", "hiddenFromList"])
        self.assertEqual(_field_val(stk_w, "shares"), 200.0)
        self.assertAlmostEqual(_field_val(stk_w, "avgCost"), 12.0)
        self.assertEqual(_field_val(tx_w, "type"), "buy")
        self.assertEqual(_field_val(tx_w, "sharesBefore"), 100.0)
        self.assertEqual(_field_val(tx_w, "avgCostBefore"), 10.0)
        self.assertEqual(_field_val(tx_w, "stockDocId"), "stk1")
        self.assertEqual(_field_val(tx_w, "createdStock"), False)
        self.assertEqual(_field_val(tx_w, "cashSynced"), True)
        self.assertEqual(_field_val(tx_w, "loanId"), None)
        self.assertEqual(cash_w["updateMask"]["fieldPaths"], ["twd"])
        self.assertEqual(_field_val(cash_w, "twd"), 3600.0)

    def test_stock_buy_new_without_cash_sync(self):
        plan = cli.plan_stock_buy(
            PROJECT, OWNER, [], None,
            symbol="USX", shares=2, total_amount=200, currency="USD",
            date_str="2026-12-22", name="Example US", sync_cash=False, id_gen=_make_seq_id("new"),
        )
        self.assertEqual(len(plan["writes"]), 2)
        stk_w, tx_w = plan["writes"]
        self.assertEqual(stk_w["currentDocument"]["exists"], False)
        self.assertEqual(_field_val(stk_w, "marketType"), "us")
        self.assertEqual(_field_val(tx_w, "createdStock"), True)
        self.assertEqual(_field_val(tx_w, "cashSynced"), False)

    def test_stock_sell_partial_and_insufficient_guard(self):
        stocks = [{
            "_id": "stk1", "symbol": "AAA", "name": "AAA", "currency": "TWD",
            "shares": 100, "avgCost": 10.0,
        }]
        cash = {"twd": 500, "usd": 0}
        plan = cli.plan_stock_sell(
            PROJECT, OWNER, stocks, cash,
            symbol="AAA", shares=40, total_amount=600,
            date_str="2026-12-22", sync_cash=True, id_gen=_make_seq_id("s"),
        )
        self.assertEqual(len(plan["writes"]), 4)
        stk_w, real_w, tx_w, cash_w = plan["writes"]
        self.assertEqual(_field_val(stk_w, "shares"), 60.0)
        self.assertEqual(_field_val(real_w, "type"), "sell")
        self.assertAlmostEqual(_field_val(real_w, "pnl"), 200.0)
        self.assertEqual(_field_val(tx_w, "realizedGainsId"), real_w["update"]["name"].rsplit("/", 1)[-1])
        self.assertEqual(_field_val(cash_w, "twd"), 1100.0)

        with self.assertRaises(ValueError):
            cli.plan_stock_sell(PROJECT, OWNER, stocks, cash, symbol="AAA", shares=101, total_amount=1000)

    def test_stock_sell_hide_zero(self):
        stocks = [{"_id": "stk1", "symbol": "BBB", "name": "BBB", "currency": "TWD", "shares": 10, "avgCost": 5.0}]
        plan = cli.plan_stock_sell(
            PROJECT, OWNER, stocks, {"twd": 0, "usd": 0},
            symbol="BBB", shares=10, total_amount=50, date_str="2026-12-22",
            hide_zero=True, id_gen=_make_seq_id("z"),
        )
        self.assertEqual(_field_val(plan["writes"][0], "hiddenFromList"), True)

    def test_dividend_links_id_and_updates_stock(self):
        stocks = [{"_id": "stk1", "symbol": "CCC", "name": "CCC", "currency": "TWD", "dividends": 50}]
        plan = cli.plan_dividend(
            PROJECT, OWNER, stocks, {"twd": 100, "usd": 0},
            symbol="CCC", amount=25, date_str="2026-12-22", id_gen=_make_seq_id("d"),
        )
        self.assertEqual(len(plan["writes"]), 4)
        div_w, tx_w, stk_w, cash_w = plan["writes"]
        div_id = div_w["update"]["name"].rsplit("/", 1)[-1]
        self.assertEqual(_field_val(div_w, "amount"), 25.0)
        self.assertEqual(_field_val(tx_w, "dividendId"), div_id)
        self.assertEqual(stk_w["updateMask"]["fieldPaths"], ["dividends"])
        self.assertEqual(_field_val(stk_w, "dividends"), 75.0)
        self.assertEqual(_field_val(cash_w, "twd"), 125.0)

    def test_fund_dca_auto_units_and_ambiguity_guard(self):
        funds = [
            {"_id": "f1", "name": "測試台股基金", "cnyesId": "A001", "currency": "TWD",
             "units": 10.0, "nav": 20.0, "costBasis": 180.0, "currentValue": 200.0},
            {"_id": "f2", "name": "測試美股基金", "cnyesId": "B002", "currency": "USD",
             "units": 5.0, "nav": 10.0, "costBasis": 40.0, "currentValue": 50.0},
        ]
        # Auto units from cost / nav + default cash sync
        plan = cli.plan_fund_dca(
            PROJECT, OWNER, funds, {"twd": 1000, "usd": 0},
            fund_query="A001", added_cost=100, nav=25, date_str="2026-12-22",
            sync_cash=True, id_gen=_make_seq_id("f"),
        )
        self.assertEqual(len(plan["writes"]), 3)
        fund_w, tx_w, cash_w = plan["writes"]
        self.assertEqual(fund_w["updateMask"]["fieldPaths"], ["costBasis", "units", "currentValue", "purchaseDate", "nav"])
        self.assertEqual(_field_val(fund_w, "units"), 14.0)
        self.assertEqual(_field_val(fund_w, "costBasis"), 280.0)
        self.assertEqual(_field_val(fund_w, "currentValue"), 350.0)
        self.assertEqual(_field_val(tx_w, "type"), "fund_buy")
        self.assertEqual(_field_val(tx_w, "fundDocId"), "f1")
        self.assertEqual(_field_val(tx_w, "cashSynced"), True)
        self.assertEqual(_field_val(cash_w, "twd"), 900.0)

        # External account (no cash sync) & USD rounding
        plan_us = cli.plan_fund_dca(
            PROJECT, OWNER, funds, {"twd": 0, "usd": 50},
            fund_query="B002", added_cost=15.0, added_units=1.2345, nav=12.15,
            date_str="2026-12-22", sync_cash=False, id_gen=_make_seq_id("u"),
        )
        self.assertEqual(len(plan_us["writes"]), 2)
        self.assertEqual(_field_val(plan_us["writes"][0], "currentValue"), round(6.2345 * 12.15, 2))
        self.assertEqual(_field_val(plan_us["writes"][1], "cashSynced"), False)

        # Ambiguous substring raises ValueError
        with self.assertRaises(ValueError):
            cli.plan_fund_dca(PROJECT, OWNER, funds, None, fund_query="測試", added_cost=100)

    def test_cash_flow_deposit_and_withdraw(self):
        plan_dep = cli.plan_cash_flow(
            PROJECT, OWNER, {"twd": 100, "usd": 0},
            flow_type="deposit", amount=50, currency="TWD", date_str="2026-12-22",
            id_gen=_make_seq_id("c"),
        )
        self.assertEqual(_field_val(plan_dep["writes"][0], "twd"), 150.0)
        self.assertEqual(_field_val(plan_dep["writes"][1], "symbol"), "CASH")
        self.assertEqual(_field_val(plan_dep["writes"][1], "type"), "deposit")

        plan_wd = cli.plan_cash_flow(
            PROJECT, OWNER, None,
            flow_type="withdraw", amount=25, currency="USD", date_str="2026-12-22",
            id_gen=_make_seq_id("w"),
        )
        self.assertEqual(plan_wd["writes"][0]["currentDocument"]["exists"], False)
        self.assertEqual(_field_val(plan_wd["writes"][0], "usd"), -25.0)
        self.assertEqual(_field_val(plan_wd["writes"][0], "twd"), 0)


class TestProposalSafety(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.pdir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def _sample_plan(self):
        return cli.plan_cash_flow(
            PROJECT, OWNER, {"twd": 100, "usd": 0},
            flow_type="deposit", amount=20, currency="TWD", date_str="2026-12-22",
            id_gen=_make_seq_id("p"),
        )

    def test_proposal_lifecycle_and_tamper_detection(self):
        rec = cli.save_proposal(self._sample_plan(), proposals_dir=self.pdir, ttl_sec=60)
        pid = rec["proposal_id"]
        self.assertEqual(len(cli.list_pending_proposals(self.pdir, unprompted_only=True)), 1)
        self.assertTrue(cli.mark_proposal_prompted(pid, self.pdir))
        self.assertEqual(len(cli.list_pending_proposals(self.pdir, unprompted_only=True)), 0)

        # Tamper payload -> verify_and_lock must fail and remove file
        p = self.pdir / f"{pid}.json"
        data = json.loads(p.read_text(encoding="utf-8"))
        data["writes"][0]["update"]["fields"]["twd"] = {"doubleValue": 999999.0}
        p.write_text(json.dumps(data), encoding="utf-8")
        with self.assertRaises(ValueError):
            cli.verify_and_lock_proposal(pid, self.pdir)
        self.assertFalse(p.exists())
        self.assertFalse((self.pdir / f"{pid}.committing").exists())

    def test_proposal_expired_rejected(self):
        rec = cli.save_proposal(self._sample_plan(), proposals_dir=self.pdir, ttl_sec=-1)
        with self.assertRaises(TimeoutError):
            cli.verify_and_lock_proposal(rec["proposal_id"], self.pdir)

    def test_commit_requires_auth_env_and_executes_rest_commit(self):
        rec = cli.save_proposal(self._sample_plan(), proposals_dir=self.pdir, ttl_sec=60)
        pid = rec["proposal_id"]

        # Without env MYWALLET_COMMIT_AUTHORIZED=1 -> exit 2
        with mock.patch.object(cli, "PROPOSALS_DIR", self.pdir), \
             mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("MYWALLET_COMMIT_AUTHORIZED", None)
            rc = cli.main(["commit", "--proposal", pid])
            self.assertEqual(rc, 2)
            # Proposal must still exist untouched
            self.assertTrue((self.pdir / f"{pid}.json").exists())

        # With env + mocked client -> commits once, deletes file (anti-replay)
        fake_client = mock.Mock()
        with mock.patch.object(cli, "PROPOSALS_DIR", self.pdir), \
             mock.patch.object(cli, "_make_client", return_value=({"project_id": PROJECT}, fake_client)), \
             mock.patch.dict(os.environ, {"MYWALLET_COMMIT_AUTHORIZED": "1"}, clear=False):
            rc = cli.main(["commit", "--proposal", pid])
            self.assertEqual(rc, 0)
            fake_client.commit_writes.assert_called_once_with(rec["writes"])
            self.assertFalse((self.pdir / f"{pid}.json").exists())
            self.assertFalse((self.pdir / f"{pid}.committing").exists())

            # Second commit attempt must fail (replay blocked)
            rc2 = cli.main(["commit", "--proposal", pid])
            self.assertEqual(rc2, 1)


if __name__ == "__main__":
    unittest.main()
