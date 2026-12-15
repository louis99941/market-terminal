"""Regression tests for ETF fundamentals handling in the standalone web API."""

import unittest
from unittest import mock

import server


class TestYahooFundamentalsAssetTypes(unittest.TestCase):
    def setUp(self) -> None:
        with server._fundamentals_lock:
            self._saved_cache = dict(server._fundamentals_cache)
            server._fundamentals_cache.clear()

    def tearDown(self) -> None:
        with server._fundamentals_lock:
            server._fundamentals_cache.clear()
            server._fundamentals_cache.update(self._saved_cache)

    @mock.patch.object(server, "resolve_yahoo", return_value="0050.TW")
    @mock.patch.object(server, "fetch_yahoo_chart", return_value={"meta": {"instrumentType": "ETF"}})
    @mock.patch.object(server, "_fetch_yahoo_fundamentals_via_crumb")
    @mock.patch.object(server, "_fetch_yahoo_fundamentals_via_venv_yfinance")
    def test_etf_returns_unavailable_without_calling_quote_summary(
        self, yfinance_fallback, crumb_fetch, _chart, _resolve
    ) -> None:
        result = server.fetch_fundamentals("0050.TW")
        self.assertTrue(result["ok"])
        self.assertFalse(result["available"])
        self.assertEqual(result["source"], "none")
        crumb_fetch.assert_not_called()
        yfinance_fallback.assert_not_called()

    @mock.patch.object(server, "resolve_yahoo", return_value="2330.TW")
    @mock.patch.object(server, "fetch_yahoo_chart", return_value={"meta": {"instrumentType": "EQUITY"}})
    @mock.patch.object(
        server,
        "_fetch_yahoo_fundamentals_via_crumb",
        return_value={"trailingPE": 20.0},
    )
    def test_equity_still_uses_yahoo_fundamentals(self, crumb_fetch, _chart, _resolve) -> None:
        result = server.fetch_fundamentals("2330.TW")
        self.assertTrue(result["available"])
        self.assertEqual(result["source"], "yahoo_crumb")
        crumb_fetch.assert_called_once_with("2330.TW")


if __name__ == "__main__":
    unittest.main()
