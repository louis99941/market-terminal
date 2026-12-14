from __future__ import annotations

import copy
import json
import tempfile
import unittest
from pathlib import Path

import server


def _holding(**over):
    row = {
        "market": "TW",
        "symbol": "2330",
        "name": "台積電",
        "averageCost": 900,
        "quantity": 1000,
        "targetWeightPct": 40,
        "longTermTargetPrice": 1250,
    }
    row.update(over)
    return row


def _portfolio(holdings=None, **over):
    row = {
        "holdings": holdings if holdings is not None else [_holding()],
        "cash": {"TWD": 2000000, "USD": 1000, "JPY": 1000000},
        "targetCashWeightPct": 0,
    }
    row.update(over)
    return row


def _goal(**over):
    row = {
        "strategy": "  核心權值成長  ",
        "allocationPrinciples": "  單一市場不超過五成  ",
        "updatedAt": "2026-12-12T00:00:00Z",
    }
    row.update(over)
    return row


class PortfolioGoalsThesisTests(unittest.TestCase):
    def setUp(self) -> None:
        self._saved = server.PORTFOLIO_FILE
        self._tmp = tempfile.TemporaryDirectory()
        server.PORTFOLIO_FILE = Path(self._tmp.name) / "portfolio_ledger.json"

    def tearDown(self) -> None:
        server.PORTFOLIO_FILE = self._saved
        self._tmp.cleanup()

    def _save(self, portfolio):
        payload = {
            "portfolio": portfolio,
            "history": [],
            "transactions": [],
            "quoteCache": {"quotes": [], "fx": None, "fetchedAt": None},
            "settings": {"gapThresholdPct": 5, "marketMinimumShares": {"TW": 1, "TWO": 1, "US": 1, "JP": 100}},
        }
        return server.save_portfolio_ledger(json.dumps(payload).encode("utf-8"))

    def _assert_rejected_unchanged(self, portfolio):
        self._save(_portfolio())
        before = server.PORTFOLIO_FILE.read_bytes()
        with self.assertRaises(server.UpstreamError) as ctx:
            self._save(portfolio)
        self.assertEqual(ctx.exception.status, 400)
        self.assertEqual(server.PORTFOLIO_FILE.read_bytes(), before)

    def test_default_ledger_includes_empty_investment_goal(self):
        self.assertEqual(
            server._default_portfolio_ledger()["portfolio"]["investmentGoal"],
            {"strategy": "", "allocationPrinciples": "", "updatedAt": None},
        )

    def test_legacy_ledger_without_goal_or_thesis_loads_cleanly(self):
        legacy = {
            "version": 1,
            "updatedAt": None,
            "portfolio": _portfolio(),
            "history": [],
            "transactions": [],
            "quoteCache": {"quotes": [], "fx": None, "fetchedAt": None},
            "settings": {"gapThresholdPct": 5, "marketMinimumShares": {"TW": 1, "TWO": 1, "US": 1, "JP": 100}},
        }
        server.PORTFOLIO_FILE.write_text(json.dumps(legacy), encoding="utf-8")
        loaded = server.load_portfolio_ledger()
        self.assertTrue(loaded["ok"])
        self.assertEqual(
            loaded["portfolio"]["investmentGoal"],
            {"strategy": "", "allocationPrinciples": "", "updatedAt": None},
        )
        self.assertNotIn("thesis", loaded["portfolio"]["holdings"][0])

    def test_round_trip_goal_and_holding_thesis(self):
        holding = _holding(
            thesis="  AI 需求延續  ",
            invalidationCondition="  毛利率跌破五十percent  ".replace("percent", "%"),
            thesisUpdatedAt="2026-12-12T01:02:03Z",
        )
        portfolio = _portfolio([holding], investmentGoal=_goal())
        self._save(portfolio)
        loaded = server.load_portfolio_ledger()
        self.assertEqual(loaded["portfolio"]["investmentGoal"]["strategy"], "核心權值成長")
        self.assertEqual(loaded["portfolio"]["investmentGoal"]["allocationPrinciples"], "單一市場不超過五成")
        self.assertEqual(loaded["portfolio"]["investmentGoal"]["updatedAt"], "2026-12-12T00:00:00Z")
        saved = loaded["portfolio"]["holdings"][0]
        self.assertEqual(saved["thesis"], "AI 需求延續")
        self.assertEqual(saved["invalidationCondition"], "毛利率跌破五十%")
        self.assertEqual(saved["thesisUpdatedAt"], "2026-12-12T01:02:03Z")

    def test_rejects_overlong_goal_and_thesis(self):
        overlong_goal = "x" * 4001
        overlong_thesis = "x" * 1001
        cases = [
            _portfolio(investmentGoal=_goal(strategy=overlong_goal)),
            _portfolio(investmentGoal=_goal(allocationPrinciples=overlong_goal)),
            _portfolio([_holding(thesis=overlong_thesis)]),
            _portfolio([_holding(invalidationCondition=overlong_thesis)]),
        ]
        for i, portfolio in enumerate(cases):
            with self.subTest(case=i):
                self._assert_rejected_unchanged(portfolio)

    def test_rejects_invalid_types_and_bad_timestamps(self):
        cases = [
            _portfolio(investmentGoal="not-a-dict"),
            _portfolio(investmentGoal=_goal(strategy=123)),
            _portfolio(investmentGoal=_goal(updatedAt="not-a-date")),
            _portfolio(investmentGoal=_goal(updatedAt="2026-12-12")),
            _portfolio([_holding(thesis=123)]),
            _portfolio([_holding(thesisUpdatedAt="not-a-date")]),
            _portfolio([_holding(thesisUpdatedAt="2026-12-12")]),
        ]
        for i, portfolio in enumerate(cases):
            with self.subTest(case=i):
                self._assert_rejected_unchanged(portfolio)

    def test_overwrite_updates_in_place_no_history_array(self):
        first = _portfolio(
            [_holding(thesis="舊理由", invalidationCondition="舊失效條件", thesisUpdatedAt="2026-12-12T00:00:00Z")],
            investmentGoal=_goal(),
        )
        self._save(first)
        second = copy.deepcopy(first)
        second["investmentGoal"] = _goal(strategy="新策略", updatedAt="2026-12-13T00:00:00Z")
        second["holdings"][0]["thesis"] = "新理由"
        second["holdings"][0]["thesisUpdatedAt"] = "2026-12-13T01:00:00Z"
        self._save(second)
        loaded = server.load_portfolio_ledger()
        self.assertEqual(loaded["portfolio"]["investmentGoal"]["strategy"], "新策略")
        self.assertEqual(loaded["portfolio"]["investmentGoal"]["updatedAt"], "2026-12-13T00:00:00Z")
        self.assertEqual(loaded["portfolio"]["holdings"][0]["thesis"], "新理由")
        self.assertEqual(loaded["portfolio"]["holdings"][0]["thesisUpdatedAt"], "2026-12-13T01:00:00Z")
        self.assertNotIn("thesisHistory", loaded["portfolio"]["holdings"][0])
        self.assertNotIn("goalHistory", loaded["portfolio"])
        raw = json.loads(server.PORTFOLIO_FILE.read_text(encoding="utf-8"))
        self.assertNotIn("thesisHistory", json.dumps(raw))
        self.assertNotIn("goalHistory", json.dumps(raw))

    def test_thesis_keys_omitted_when_absent_and_empty_on_explicit_clear(self):
        self._save(_portfolio([_holding()]))
        loaded = server.load_portfolio_ledger()
        holding = loaded["portfolio"]["holdings"][0]
        self.assertNotIn("thesis", holding)
        self.assertNotIn("invalidationCondition", holding)
        self.assertNotIn("thesisUpdatedAt", holding)

        cleared = _holding(thesis="", invalidationCondition="", thesisUpdatedAt=None)
        self._save(_portfolio([cleared]))
        loaded2 = server.load_portfolio_ledger()
        holding2 = loaded2["portfolio"]["holdings"][0]
        self.assertEqual(holding2["thesis"], "")
        self.assertEqual(holding2["invalidationCondition"], "")
        self.assertIsNone(holding2["thesisUpdatedAt"])


if __name__ == "__main__":
    unittest.main()
