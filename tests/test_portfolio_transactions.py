from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

import server


def _tx(tx_id="tx_20261211T024121Z_9f3ka2", **over):
    row = {
        "id": tx_id,
        "date": "2026-12-11",
        "market": "TW",
        "symbol": "2330",
        "name": "台積電",
        "side": "buy",
        "quantity": 1000,
        "price": 950,
        "amount": 950000,
        "currency": "TWD",
        "realizedPl": None,
        "realizedPlTwd": None,
        "reasonCat": "open_position",
        "note": "建倉",
        "reversalOf": None,
        "createdAt": "2026-12-11T02:41:21Z",
    }
    row.update(over)
    return row


def _sell(tx_id="tx_20261211T030000Z_abcdef", **over):
    row = _tx(tx_id, date="2026-12-11", side="sell", quantity=200, price=1000, amount=200000,
               realizedPl=10000, realizedPlTwd=10000, reasonCat="take_profit")
    row.update(over)
    return row


def _portfolio():
    return {"holdings": [], "cash": {"TWD": 2000000, "USD": 1000, "JPY": 1000000}, "targetCashWeightPct": 0}


class PortfolioTransactionsTests(unittest.TestCase):
    def setUp(self) -> None:
        self._saved = server.PORTFOLIO_FILE
        self._tmp = tempfile.TemporaryDirectory()
        server.PORTFOLIO_FILE = Path(self._tmp.name) / "portfolio_ledger.json"

    def tearDown(self) -> None:
        server.PORTFOLIO_FILE = self._saved
        self._tmp.cleanup()

    def _save(self, payload):
        return server.save_portfolio_ledger(json.dumps(payload).encode("utf-8"))

    def _payload(self, txs=None, **extra):
        p = {"portfolio": _portfolio(), "history": [], "quoteCache": {"quotes": [], "fx": None, "fetchedAt": None},
             "settings": {"gapThresholdPct": 5, "marketMinimumShares": {"TW": 1, "TWO": 1, "US": 1, "JP": 100}}}
        if txs is not None:
            p["transactions"] = txs
        p.update(extra)
        return p

    def test_default_ledger_has_transactions(self):
        self.assertEqual(server._default_portfolio_ledger()["transactions"], [])
        loaded = server.load_portfolio_ledger()
        self.assertEqual(loaded["transactions"], [])

    def test_reason_cats_exactly_seven(self):
        self.assertEqual(server.VALID_PORTFOLIO_TX_REASON_CATS,
                         ("open_position", "add_position", "reduce_position", "take_profit", "stop_loss", "recurring_buy", "other"))

    def test_round_trip(self):
        txs = [_tx(), _sell()]
        self._save(self._payload(txs))
        loaded = server.load_portfolio_ledger()
        self.assertEqual([t["id"] for t in loaded["transactions"]], [t["id"] for t in txs])
        self.assertEqual(loaded["transactions"][0]["amount"], 950000.0)
        self.assertEqual(loaded["transactions"][1]["realizedPl"], 10000.0)

    def test_omitted_field_preserves_existing(self):
        self._save(self._payload([_tx()]))
        # payload without transactions key
        self._save(self._payload())
        loaded = server.load_portfolio_ledger()
        self.assertEqual(len(loaded["transactions"]), 1)
        self.assertEqual(loaded["transactions"][0]["id"], "tx_20261211T024121Z_9f3ka2")

    def test_quote_refresh_cycle_preserves(self):
        self._save(self._payload([_tx()]))
        with server._portfolio_lock:
            existing = server._read_portfolio_locked()
            existing["quoteCache"] = {"quotes": [{"market": "TW", "symbol": "2330", "price": 1000}], "fx": None, "fetchedAt": "2026-12-11T00:00:00Z"}
            server._write_portfolio_locked(existing)
        loaded = server.load_portfolio_ledger()
        self.assertEqual(len(loaded["transactions"]), 1)

    def test_invalid_rows_reject_whole_save_file_unchanged(self):
        self._save(self._payload([_tx()]))
        before = server.PORTFOLIO_FILE.read_bytes()
        cases = [
            [_tx("tx_20261211T024122Z_aaaaaa", reasonCat="bogus")],
            [_tx("tx_20261211T024122Z_aaaaaa", currency="USD")],
            [_tx("tx_20261211T024122Z_aaaaaa", amount=1)],
            [_tx(), _tx()],  # duplicate id (two rows same id)
            [_tx("tx_20261211T024122Z_aaaaaa", reversalOf="tx_99999999T000000Z_zzzzzz")],
            # reversal of reversal
            [_tx(), _tx("tx_20261211T024123Z_bbbbbb", side="sell", quantity=100, price=950, amount=95000,
                         realizedPl=0, realizedPlTwd=0, reversalOf="tx_20261211T024121Z_9f3ka2"),
             _tx("tx_20261211T024124Z_cccccc", side="buy", reversalOf="tx_20261211T024123Z_bbbbbb")],
            # duplicate reversalOf
            [_tx(), _tx("tx_20261211T024123Z_bbbbbb", side="sell", quantity=100, price=950, amount=95000,
                         realizedPl=0, realizedPlTwd=0, reversalOf="tx_20261211T024121Z_9f3ka2"),
             _tx("tx_20261211T024124Z_cccccc", side="sell", quantity=100, price=950, amount=95000,
                         realizedPl=0, realizedPlTwd=0, reversalOf="tx_20261211T024121Z_9f3ka2")],
            # bad id format
            [_tx("not-an-id")],
            # sell without realized
            [_sell(realizedPl=None, realizedPlTwd=None)],
            # buy with realized
            [_tx(realizedPl=5, realizedPlTwd=5)],
        ]
        for i, txs in enumerate(cases):
            with self.subTest(case=i):
                with self.assertRaises(server.UpstreamError) as ctx:
                    self._save(self._payload(txs))
                self.assertEqual(ctx.exception.status, 400)
                self.assertEqual(server.PORTFOLIO_FILE.read_bytes(), before)

    def test_oversize_rejected(self):
        body = b"x" * (4 * 1024 * 1024 + 1)
        with self.assertRaises(server.UpstreamError) as ctx:
            server.save_portfolio_ledger(body)
        self.assertEqual(ctx.exception.status, 400)
        self.assertIn("too large", str(ctx.exception))

    def test_state_cap_unchanged(self):
        src = Path(server.__file__).read_text(encoding="utf-8")
        self.assertIn("512 * 1024", src)
        # exactly one 512*1024 guard remains (workspace state)
        self.assertEqual(src.count("len(raw_body) > 512 * 1024"), 1)
        self.assertEqual(src.count("len(raw_body) > 4 * 1024 * 1024"), 1)
        self.assertIn("min(8 * 1024 * 1024", src)

    def test_compact_write_no_indent(self):
        self._save(self._payload([_tx()]))
        raw = server.PORTFOLIO_FILE.read_text(encoding="utf-8")
        self.assertNotIn('": ', raw)
        self.assertNotIn("\n", raw.strip())
        parsed = json.loads(raw)
        self.assertEqual(parsed["transactions"][0]["id"], "tx_20261211T024121Z_9f3ka2")

    def test_legacy_file_without_transactions(self):
        legacy = {
            "version": 3, "updatedAt": None,
            "portfolio": _portfolio(),
            "history": [{"date": "2026-12-10", "totalAssetsTwd": 100, "allocations": []}],
            "quoteCache": {"quotes": [], "fx": None, "fetchedAt": None},
            "settings": {"gapThresholdPct": 5, "marketMinimumShares": {"TW": 1, "TWO": 1, "US": 1, "JP": 100}},
        }
        server.PORTFOLIO_FILE.write_text(json.dumps(legacy), encoding="utf-8")
        loaded = server.load_portfolio_ledger()
        self.assertEqual(loaded["transactions"], [])
        self.assertEqual(len(loaded["history"]), 1)
        self.assertEqual(loaded["version"], 3)

    def test_read_path_tolerant_drop(self):
        # file with one good, one bad row -> bad dropped on read, no raise
        data = self._payload([_tx(), _tx("bad-id")])
        # write directly bypassing strict save
        with server._portfolio_lock:
            server._write_portfolio_locked({
                "version": 1, "updatedAt": None, "portfolio": _portfolio(), "history": [],
                "transactions": data["transactions"],
                "quoteCache": {"quotes": [], "fx": None, "fetchedAt": None},
                "settings": {"gapThresholdPct": 5, "marketMinimumShares": {"TW": 1, "TWO": 1, "US": 1, "JP": 100}},
            })
        loaded = server.load_portfolio_ledger()
        self.assertEqual(len(loaded["transactions"]), 1)

    def test_note_truncated_to_240(self):
        out = server._sanitize_portfolio_transactions([_tx(note="x" * 300)], strict=True)
        self.assertEqual(len(out[0]["note"]), 240)

    def test_nonlist_strict_rejects_tolerant_empty(self):
        with self.assertRaises(server.UpstreamError):
            server._sanitize_portfolio_transactions("nope", strict=True)
        self.assertEqual(server._sanitize_portfolio_transactions("nope"), [])
        self.assertEqual(server._sanitize_portfolio_transactions(None), [])


if __name__ == "__main__":
    unittest.main()
