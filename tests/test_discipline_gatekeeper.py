from __future__ import annotations

import json
import unittest
from datetime import date, timedelta

import discipline_gatekeeper as gatekeeper
import watchlist_financials as wf

API_KEY = "sk-secret-xyz"
BASE_URL = "https://api.openai.com/v1"
MODEL = "gpt-4o-mini"

GATEKEEPER_SECTIONS = {
    "disciplineAndFlaws": ["建倉時機符合計畫", "停損設定明確", "加碼節奏穩健"],
    "financialsVsThesisGap": ["基本面支持原 thesis", "估值未見明顯異常"],
}


class FakeGatekeeperLLM:
    def __init__(self, sections=None, fenced=False, error=None):
        self.calls = 0
        self.captured = []
        self.sections = sections if sections is not None else dict(GATEKEEPER_SECTIONS)
        self.fenced = fenced
        self.error = error

    def __call__(self, base_url, api_key, model, messages, timeout=None, max_tokens=None):
        self.calls += 1
        self.captured.append({
            "base_url": base_url,
            "model": model,
            "messages": messages,
            "timeout": timeout,
            "max_tokens": max_tokens,
        })
        if self.error is not None:
            raise self.error
        body = json.dumps(self.sections, ensure_ascii=False)
        if self.fenced:
            body = f"```json\n{body}\n```"
        return {"content": body, "model": model, "statusCode": 200}


class CountingPort:
    def __init__(self, result=None, error=None):
        self.calls = 0
        self.args = []
        self.result = result
        self.error = error

    def __call__(self, *args, **kwargs):
        self.calls += 1
        self.args.append((args, kwargs))
        if self.error is not None:
            raise self.error
        return self.result


def make_bars(count=260, end=None):
    end_date = end or date(2026, 12, 12)
    bars = []
    price = 900.0
    for i in range(count):
        day = end_date - timedelta(days=(count - 1 - i))
        close = price + i * 0.5
        bars.append({
            "date": day.isoformat(),
            "open": close - 2,
            "high": close + 5,
            "low": close - 5,
            "close": close,
            "volume": 1000,
        })
    return bars


def make_tx(tx_id="tx_20261212T010101Z_abcdef", **over):
    row = {
        "id": tx_id,
        "date": "2026-12-12",
        "market": "TW",
        "symbol": "2330",
        "name": "台積電",
        "side": "buy",
        "quantity": 500,
        "price": 960,
        "amount": 480000,
        "currency": "TWD",
        "realizedPl": None,
        "realizedPlTwd": None,
        "reasonCat": "add_position",
        "note": "計畫加碼",
        "reversalOf": None,
        "createdAt": "2026-12-12T01:01:01Z",
    }
    row.update(over)
    return row


def make_holding(**over):
    row = {
        "market": "TW",
        "symbol": "2330",
        "name": "台積電",
        "averageCost": 900,
        "quantity": 1000,
        "targetWeightPct": 40,
        "longTermTargetPrice": 1250,
        "thesis": "AI 需求延續",
        "invalidationCondition": "毛利率跌破五十%",
        "thesisUpdatedAt": "2026-12-12T01:00:00Z",
    }
    row.update(over)
    return row


def make_ledger(holdings=None, transactions=None, goal=None):
    return {
        "ok": True,
        "portfolio": {
            "holdings": holdings if holdings is not None else [make_holding()],
            "cash": {"TWD": 2000000, "USD": 1000, "JPY": 1000000},
            "targetCashWeightPct": 0,
            "investmentGoal": goal if goal is not None else {
                "strategy": "核心權值成長",
                "allocationPrinciples": "單一市場不超過五成",
                "updatedAt": "2026-12-12T00:00:00Z",
            },
        },
        "transactions": transactions if transactions is not None else [make_tx()],
        "history": [],
    }


def make_fundamentals(period="2026Q3"):
    return {
        "fiscalPeriod": period,
        "marketCap": 50_000_000_000.0,
        "freeCashflow": 1_500_000_000.0,
        "beta": 1.1,
        "totalRevenue": 10_000_000_000.0,
        "currentPrice": 1000,
        "trailingPE": 18.5,
    }


class DisciplineGatekeeperTests(unittest.TestCase):
    def setUp(self):
        gatekeeper.clear_gatekeeper_cache()
        wf.clear_financials_caches()

    def _run(self, ledger=None, llm=None, **over):
        kwargs = {
            "focus_tx_id": None,
            "lang": "zh-Hant",
            "force_refresh": False,
            "base_url": BASE_URL,
            "model": MODEL,
            "api_key": API_KEY,
            "chart_fetcher": CountingPort({"bars": make_bars()}),
            "fib_fetcher": CountingPort({"recommended_entry_price": 1100, "status": "ok"}),
            "macro_fetcher": CountingPort({
                "fearGreed": {"value": 62, "rating": "Greed", "updatedAtIso": "2026-12-12T00:00:00Z", "series": [1, 2, 3]},
                "fetchedAt": "2026-12-12T00:00:00Z",
            }),
            "fundamentals_fetcher": CountingPort(make_fundamentals()),
            "margin_fetcher": CountingPort({
                "available": True,
                "kind": "tw_stock",
                "label": "融資餘額",
                "unit": "張",
                "series": [{"date": "2026-12-11", "value": 123}],
            }),
            "qg_health_prober": CountingPort({"online": False}),
            "qg_forecast_fetcher": CountingPort(None),
            "financials_cache_getter": CountingPort(None),
            "filing_fetcher": CountingPort(({"text": "filing body", "fiscalPeriod": "2026Q3", "source": "MOPS", "form": "monthly"}, None)),
            "llm_caller": llm or FakeGatekeeperLLM(),
        }
        kwargs.update(over)
        return gatekeeper.run_discipline_gatekeeper(
            "TW", "2330", ledger or make_ledger(), **kwargs
        ), kwargs

    def test_align_transactions_to_bars_exact_and_weekend_fallback(self):
        # 2026-12-12 is Saturday; bars end Friday 2026-12-11.
        bars = make_bars(count=260, end=date(2026, 12, 11))
        exact_tx = make_tx(date="2026-12-11", price=bars[-1]["close"])
        weekend_tx = make_tx(tx_id="tx_20261212T010102Z_bcdefg", date="2026-12-12", price=bars[-1]["close"] * 1.1)
        rows, total = gatekeeper.align_transactions_to_bars([weekend_tx, exact_tx], bars)
        self.assertEqual(total, 2)
        self.assertEqual([r["id"] for r in rows], [exact_tx["id"], weekend_tx["id"]])
        self.assertTrue(rows[0]["barAligned"])
        self.assertEqual(rows[0]["barDate"], "2026-12-11")
        self.assertEqual(rows[0]["execVsClosePct"], 0.0)
        self.assertIsNotNone(rows[0]["ma20DeviationPct"])
        self.assertIsNotNone(rows[0]["range252dPositionPct"])
        self.assertTrue(rows[1]["barAligned"])
        self.assertEqual(rows[1]["barDate"], "2026-12-11")
        self.assertAlmostEqual(rows[1]["execVsClosePct"], 10.0, places=4)
        # Originals untouched.
        self.assertNotIn("barAligned", exact_tx)

    def test_align_transactions_caps_at_30_and_preserves_focus_tx(self):
        bars = make_bars()
        txs = []
        for i in range(1, 41):
            txs.append(make_tx(
                tx_id=f"tx_2026{i:02d}01T000000Z_{i:06x}",
                date=f"2026-01-{str(i % 28 + 1).zfill(2)}" if i <= 28 else f"2026-02-{str(i - 28).zfill(2)}",
                createdAt=f"2026-01-01T00:00:{i:02d}Z",
            ))
        focus_id = txs[0]["id"]
        rows, total = gatekeeper.align_transactions_to_bars(txs, bars, focus_tx_id=focus_id)
        self.assertEqual(total, 40)
        self.assertEqual(len(rows), gatekeeper.MAX_TRANSACTIONS_IN_PROMPT)
        self.assertIn(focus_id, [r["id"] for r in rows])
        dates = [r["date"] for r in rows]
        self.assertEqual(dates, sorted(dates))

    def test_missing_thesis_flags_detected_without_blocking_review(self):
        ledger = make_ledger(
            goal={"strategy": "", "allocationPrinciples": "", "updatedAt": None},
            holdings=[make_holding(thesis="", invalidationCondition="", thesisUpdatedAt=None)],
            transactions=[make_tx(reasonCat="", note="")],
        )
        result, _kwargs = self._run(ledger=ledger)
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["missingThesisFlags"]["hasAnyMissing"])
        self.assertTrue(result["missingThesisFlags"]["missingPortfolioGoal"])
        self.assertFalse(result["missingThesisFlags"]["missingTradeReasons"])
        self.assertFalse(result["missingThesisFlags"]["missingHoldingThesis"])
        self.assertTrue(result["disciplineAndFlaws"])
        self.assertTrue(result["financialsVsThesisGap"])

    def test_closed_position_review_supported(self):
        ledger = make_ledger(
            holdings=[make_holding(quantity=0)],
            transactions=[make_tx(side="sell", quantity=1000, price=1000, amount=1000000)],
        )
        result, _kwargs = self._run(ledger=ledger)
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["isClosedPosition"])
        self.assertEqual(result["txTotalCount"], 1)

    def test_phase7_cache_reused_before_live_fetch(self):
        hit = {
            "fiscalPeriod": "2026Q3",
            "reverseDcf": {"available": True, "impliedGrowth10y": 0.12},
            "marketExpectation": {"tier": "moderate", "takeaway": "穩健"},
            "moatAndCapital": ["護城河穩固"],
            "qualityAndRisks": ["供應鏈風險"],
            "nextQuarterKpis": ["毛利率"],
            "summary": {"marketExpectation": {"tier": "moderate", "takeaway": "穩健"}},
        }
        fundamentals = CountingPort(make_fundamentals())
        filing = CountingPort(({"text": "x"}, None))
        result, _kwargs = self._run(
            financials_cache_getter=CountingPort(hit),
            fundamentals_fetcher=fundamentals,
            filing_fetcher=filing,
        )
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["financialsSource"], "phase7_cache")
        self.assertEqual(fundamentals.calls, 0)
        self.assertEqual(filing.calls, 0)

    def test_phase7_cache_miss_auto_fetches_fundamentals_and_filing(self):
        result, _kwargs = self._run()
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["financialsSource"], "live_full_text")
        self.assertEqual(result["fiscalPeriod"], "2026Q3")

        gatekeeper.clear_gatekeeper_cache()
        wf.clear_financials_caches()
        result2, _kwargs2 = self._run(filing_fetcher=CountingPort((None, "timeout")))
        self.assertTrue(result2["ok"], result2)
        self.assertEqual(result2["financialsSource"], "live_numbers_only")
        self.assertIn("filing_unavailable", result2["missingDataNotes"])

    def test_quantglass_offline_skips_ai_forecast_no_gbm(self):
        forecast = CountingPort({"models": {}})
        llm = FakeGatekeeperLLM()
        result, kwargs = self._run(llm=llm, qg_forecast_fetcher=forecast)
        self.assertTrue(result["ok"], result)
        self.assertFalse(result["quantglassUsed"])
        self.assertIn("quantglass_offline_skipped", result["missingDataNotes"])
        self.assertEqual(forecast.calls, 0)
        prompt = "\n".join(m["content"] for m in llm.captured[0]["messages"])
        self.assertNotIn("gbm", prompt.lower())
        self.assertEqual(llm.captured[0]["timeout"], gatekeeper.GATEKEEPER_LLM_TIMEOUT_SEC)

    def test_quantglass_online_includes_forecast(self):
        llm = FakeGatekeeperLLM()
        payload = {
            "symbol": "2330.TW",
            "horizon": 30,
            "models": {"kronos-small": {"p10": 100, "p50": 120, "p90": 140, "steps": 30}},
            "entrySignal": {"action": "hold"},
        }
        result, _kwargs = self._run(
            llm=llm,
            qg_health_prober=CountingPort({"online": True}),
            qg_forecast_fetcher=CountingPort(payload),
        )
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["quantglassUsed"])
        prompt = "\n".join(m["content"] for m in llm.captured[0]["messages"])
        self.assertIn("QuantGlass AI forecast", prompt)
        self.assertIn("kronos-small", prompt)

    def test_parse_strict_two_section_and_verdict_aliases(self):
        raw = json.dumps({
            "verdict": "符合紀律",
            "verdictSummary": "符合計畫",
            "disciplineAndFlaws": ["a", "b", "c"],
            "financialsVsThesisGap": ["d", "e", "f"],
            "thirdSection": ["must be dropped"],
        }, ensure_ascii=False)
        parsed = gatekeeper.parse_gatekeeper_response(raw, "zh-Hant")
        self.assertEqual(parsed["verdict"], "")
        self.assertEqual(parsed["verdictSummary"], "")
        self.assertEqual(set(parsed.keys()), {"verdict", "verdictSummary", "disciplineAndFlaws", "financialsVsThesisGap"})
        self.assertEqual(parsed["disciplineAndFlaws"], ["a", "b", "c"])
        self.assertEqual(parsed["financialsVsThesisGap"], ["d", "e", "f"])

        fenced = f"```json\n{json.dumps({'disciplineAndFlaws': ['x'], 'financialsVsThesisGap': ['y']}, ensure_ascii=False)}\n```"
        parsed_fenced = gatekeeper.parse_gatekeeper_response(fenced, "zh-Hant")
        self.assertEqual(parsed_fenced["verdict"], "")
        self.assertEqual(parsed_fenced["disciplineAndFlaws"], ["x"])

        with self.assertRaises(ValueError):
            gatekeeper.parse_gatekeeper_response("not json at all", "zh-Hant")
        with self.assertRaises(ValueError):
            gatekeeper.parse_gatekeeper_response(json.dumps({"verdict": "aligned", "verdictSummary": "only verdict"}), "zh-Hant")

    def test_memory_cache_hit_invalidation_and_force_refresh(self):
        llm = FakeGatekeeperLLM()
        chart = CountingPort({"bars": make_bars()})
        fib = CountingPort({"recommended_entry_price": 1100})
        macro = CountingPort({"fearGreed": {"value": 62, "rating": "Greed", "updatedAtIso": "2026-12-12T00:00:00Z"}})
        margin = CountingPort({"available": True, "kind": "tw_stock", "label": "x", "unit": "張", "series": []})
        health = CountingPort({"online": False})
        forecast = CountingPort(None)
        fundamentals = CountingPort(make_fundamentals())
        filing = CountingPort(({"text": "body", "fiscalPeriod": "2026Q3"}, None))

        def run(ledger=None, **over):
            kwargs = {
                "llm_caller": llm,
                "chart_fetcher": chart,
                "fib_fetcher": fib,
                "macro_fetcher": macro,
                "margin_fetcher": margin,
                "fundamentals_fetcher": fundamentals,
                "filing_fetcher": filing,
                "qg_health_prober": health,
                "qg_forecast_fetcher": forecast,
                "financials_cache_getter": wf.get_cached_financials_summary,
            }
            kwargs.update(over)
            return gatekeeper.run_discipline_gatekeeper(
                "TW", "2330", ledger or make_ledger(),
                base_url=BASE_URL, model=MODEL, api_key=API_KEY, **kwargs,
            )

        first = run()
        self.assertTrue(first["ok"], first)
        self.assertFalse(first["cached"])
        self.assertEqual(llm.calls, 1)
        # Gatekeeper must never pollute Phase 7 financials cache with fake summaries.
        self.assertIsNone(wf.get_cached_financials_summary("2330.TW", "zh-Hant"))

        # Identical second run must hit under lookup_key with 0 port calls.
        for port in (chart, fib, macro, margin, health, forecast, fundamentals, filing):
            port.calls = 0
        second = run()
        self.assertTrue(second["ok"], second)
        self.assertTrue(second["cached"])
        self.assertEqual(llm.calls, 1)
        for name, port in (
            ("chart", chart), ("fib", fib), ("macro", macro), ("margin", margin),
            ("health", health), ("forecast", forecast),
            ("fundamentals", fundamentals), ("filing", filing),
        ):
            self.assertEqual(port.calls, 0, name)

        # thesisUpdatedAt change invalidates.
        changed = make_ledger(holdings=[make_holding(thesisUpdatedAt="2026-12-13T01:00:00Z")])
        third = run(ledger=changed)
        self.assertFalse(third["cached"])
        self.assertEqual(llm.calls, 2)

        # focusTxId change invalidates.
        fourth = run(ledger=changed, focus_tx_id=make_tx()["id"])
        self.assertFalse(fourth["cached"])
        self.assertEqual(llm.calls, 3)

        # forceRefresh bypasses.
        fifth = run(ledger=changed, focus_tx_id=make_tx()["id"], force_refresh=True)
        self.assertFalse(fifth["cached"])
        self.assertEqual(llm.calls, 4)

    def test_api_key_scrubbed_on_llm_error_and_never_in_cache_key(self):
        llm = FakeGatekeeperLLM(error=wf.LLMUpstreamError(f"bad key {API_KEY}", status_code=401))
        result, _kwargs = self._run(llm=llm)
        self.assertFalse(result["ok"])
        self.assertEqual(result["statusCode"], 401)
        self.assertIn("[redacted]", result["error"])
        self.assertNotIn(API_KEY, json.dumps(result, ensure_ascii=False))
        cache_keys = list(gatekeeper._gatekeeper_cache.keys())
        self.assertNotIn(API_KEY, json.dumps(cache_keys, ensure_ascii=False, default=str))
        self.assertTrue(result["missingThesisFlags"])

    def test_get_cached_financials_summary_roundtrip(self):
        llm = wf.__dict__.get("FakeLLM")
        # Build via production helper with a local fake mirroring financials tests.
        class FakeLLM:
            def __call__(self, base_url, api_key, model, messages, timeout=None, max_tokens=None):
                body = json.dumps({
                    "marketExpectation": {"tier": "moderate", "takeaway": "Steady"},
                    "moatAndCapital": ["Moat"],
                    "qualityAndRisks": ["Risk"],
                    "nextQuarterKpis": ["KPI"],
                })
                return {"content": body, "model": model, "statusCode": 200}

        entry = wf.build_watchlist_financials_summary(
            "2330.TW",
            make_fundamentals(),
            lang="zh-Hant",
            base_url=BASE_URL,
            model=MODEL,
            api_key=API_KEY,
            filing_fetcher=lambda symbol, market, timeout=None: ({"text": "filing", "fiscalPeriod": "2026Q3"}, None),
            llm_caller=FakeLLM(),
        )
        self.assertTrue(entry["ok"], entry)
        hit = wf.get_cached_financials_summary("2330.TW", "zh-Hant")
        self.assertIsNotNone(hit)
        self.assertEqual(hit["fiscalPeriod"], entry["fiscalPeriod"])
        hit["fiscalPeriod"] = "mutated"
        again = wf.get_cached_financials_summary("2330.TW", "zh-Hant")
        self.assertEqual(again["fiscalPeriod"], entry["fiscalPeriod"])

    def test_prompt_packet_layout_and_no_disclaimer(self):
        packet = {
            "symbol": "2330",
            "market": "TW",
            "yahooSymbol": "2330.TW",
            "focusTxId": None,
            "isClosedPosition": False,
            "investmentGoal": {"strategy": "s", "allocationPrinciples": "a", "updatedAt": None},
            "portfolioHeadroom": {"valuationComplete": True, "cashNative": {"TWD": 1000}},
            "holdingThesis": {"thesis": "t"},
            "missingThesisFlags": {"hasAnyMissing": False},
            "alignedTransactions": [],
            "technicalSnapshot": {},
            "fibEntry": {"recommended_entry_price": 1100},
            "macroSnapshot": {"fearGreed": {"value": 62}},
            "marginBalance": {"available": True},
            "quantglassForecast": None,
            "latestFinancials": {"fiscalPeriod": "2026Q3"},
        }
        messages = gatekeeper.build_gatekeeper_prompt(packet, "zh-Hant")
        self.assertEqual([m["role"] for m in messages], ["system", "user"])
        user = messages[1]["content"]
        labels = [
            "Symbol/Market/Focus transaction",
            "Portfolio investment goal (JSON)",
            "Portfolio chips & headroom snapshot (JSON)",
            "Holding thesis & quantitative anchors (JSON)",
            "Missing-thesis flags (JSON)",
            "Aligned transactions (JSON)",
            "Latest technical snapshot (JSON)",
            "Fib entry (JSON)",
            "Macro snapshot (JSON)",
            "Margin balance (JSON)",
            "Latest financials (JSON)",
        ]
        positions = [user.index(label) for label in labels]
        self.assertEqual(positions, sorted(positions))
        self.assertNotIn("QuantGlass AI forecast", user)
        sys_prompt = messages[0]["content"]
        self.assertIn("goalAndHeadroomPriorities", sys_prompt)
        self.assertIn("fundamentalsAndThesisCheck", sys_prompt)
        self.assertIn("NEVER scold, lecture, interrogate, grade", sys_prompt)
        self.assertIn("NEVER mention missing transaction notes/reasons", sys_prompt)
        self.assertIn("Do NOT issue any pass/fail verdict", sys_prompt)
        self.assertNotIn("auditing", sys_prompt)
        self.assertNotIn('"disciplineAndFlaws"', sys_prompt)
        self.assertTrue(sys_prompt.endswith(
            "Do NOT include any investment disclaimer or boilerplate warning text. Output JSON only, with no markdown fences and no extra prose."
        ))
        self.assertNotIn("gbm", (sys_prompt + user).lower())

    def _run_all(self, ledger=None, llm=None, **over):
        kwargs = {
            "lang": "zh-Hant",
            "force_refresh": False,
            "base_url": BASE_URL,
            "model": MODEL,
            "api_key": API_KEY,
            "chart_fetcher": CountingPort({"bars": make_bars()}),
            "fib_fetcher": CountingPort({"recommended_entry_price": 1100, "status": "ok"}),
            "macro_fetcher": CountingPort({"fearGreed": {"value": 62, "rating": "Greed", "updatedAtIso": "2026-12-12T00:00:00Z"}}),
            "fundamentals_fetcher": CountingPort(make_fundamentals()),
            "qg_health_prober": CountingPort({"online": False}),
            "qg_forecast_fetcher": CountingPort(None),
            "financials_cache_getter": CountingPort(None),
            "llm_caller": llm or FakeGatekeeperLLM(),
        }
        kwargs.update(over)
        return gatekeeper.run_discipline_gatekeeper_all(ledger or make_ledger(), **kwargs), kwargs

    def test_all_scope_single_call_packs_all_instruments(self):
        holdings = [
            make_holding(),
            make_holding(symbol="NVDA", market="US", name="NVIDIA", thesis="", thesisUpdatedAt=None),
        ]
        txs = [
            make_tx(reasonCat="", note=""),
            make_tx(tx_id="tx_20261212T020101Z_123abc", market="US", symbol="NVDA", currency="USD", reasonCat="", note=""),
        ]
        ledger = make_ledger(holdings=holdings, transactions=txs)
        llm = FakeGatekeeperLLM()
        macro = CountingPort({"fearGreed": {"value": 62, "rating": "Greed", "updatedAtIso": "2026-12-12T00:00:00Z"}})
        chart = CountingPort({"bars": make_bars()})
        result, _kw = self._run_all(ledger=ledger, llm=llm, macro_fetcher=macro, chart_fetcher=chart)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["scope"], "all")
        self.assertEqual(result["symbol"], "ALL")
        self.assertEqual(result["instrumentCount"], 2)
        self.assertEqual(result["instruments"], ["TW:2330", "US:NVDA"])
        self.assertEqual(result["txTotalCount"], 2)
        self.assertFalse(result["missingThesisFlags"]["missingTradeReasons"])
        self.assertFalse(result["missingThesisFlags"]["hasAnyMissing"])
        self.assertFalse(result["missingThesisFlags"]["missingHoldingThesis"])
        self.assertEqual(llm.calls, 1)
        self.assertEqual(macro.calls, 1)
        self.assertEqual(chart.calls, 2)
        prompt = "\n".join(m["content"] for m in llm.captured[0]["messages"])
        self.assertIn("Portfolio chips & headroom snapshot (JSON)", prompt)
        self.assertIn("All instruments detail", prompt)
        self.assertIn("NVDA", prompt)
        self.assertIn("2330", prompt)
        self.assertNotIn("Fib entry unavailable", prompt)
        self.assertNotIn("Aligned transactions (JSON):\n[]", prompt)
        self.assertNotIn("Latest technical snapshot (JSON):\n{}", prompt)

    def test_all_scope_quantglass_offline_no_gbm(self):
        forecast = CountingPort({"models": {}})
        llm = FakeGatekeeperLLM()
        result, _kw = self._run_all(llm=llm, qg_forecast_fetcher=forecast)
        self.assertTrue(result["ok"], result)
        self.assertFalse(result["quantglassUsed"])
        self.assertIn("quantglass_offline_skipped", result["missingDataNotes"])
        self.assertEqual(forecast.calls, 0)
        prompt = "\n".join(m["content"] for m in llm.captured[0]["messages"])
        self.assertNotIn("gbm", prompt.lower())
        self.assertNotIn("QuantGlass AI forecast", prompt)

    def test_all_scope_memory_cache_hit(self):
        llm = FakeGatekeeperLLM()
        chart = CountingPort({"bars": make_bars()})
        macro = CountingPort({"fearGreed": {"value": 62, "rating": "Greed"}})
        first, _kw1 = self._run_all(llm=llm, chart_fetcher=chart, macro_fetcher=macro)
        self.assertTrue(first["ok"], first)
        self.assertFalse(first["cached"])
        self.assertEqual(llm.calls, 1)
        chart.calls = 0
        macro.calls = 0
        second, _kw2 = self._run_all(llm=llm, chart_fetcher=chart, macro_fetcher=macro)
        self.assertTrue(second["ok"], second)
        self.assertTrue(second["cached"])
        self.assertEqual(llm.calls, 1)
        self.assertEqual(chart.calls, 0)
        self.assertEqual(macro.calls, 0)

    def test_reversal_tx_flagged_and_none_close_does_not_pad_zero_in_ma(self):
        bars = make_bars(count=40)
        bars[-5]["close"] = None
        rev_tx = make_tx(
            tx_id="tx_20261212T020202Z_rev001",
            date=bars[-1]["date"],
            side="sell",
            price=bars[-1]["close"],
            reversalOf="tx_1",
        )
        rows, total = gatekeeper.align_transactions_to_bars([rev_tx], bars)
        self.assertEqual(total, 1)
        self.assertTrue(rows[0]["isReversal"])
        self.assertIsNone(rows[0]["ma20"])
        self.assertIsNone(rows[0]["ma20DeviationPct"])

        llm = FakeGatekeeperLLM()
        ledger = make_ledger(transactions=[rev_tx])
        result, _kw = self._run(ledger=ledger, llm=llm, chart_fetcher=CountingPort({"bars": bars}))
        self.assertTrue(result["ok"], result)
        system_msg = llm.captured[0]["messages"][0]["content"]
        self.assertIn("isReversal=true", system_msg)
        self.assertIn("NEVER criticize them as discipline flaws", system_msg)

    def test_unavailable_fundamentals_payload_not_treated_as_live(self):
        unavail_fundamentals = {
            "ok": True,
            "available": False,
            "source": "none",
            "trailingPE": None,
            "forwardPE": None,
            "freeCashflow": None,
        }
        result, _kw = self._run(
            fundamentals_fetcher=CountingPort(unavail_fundamentals),
            filing_fetcher=CountingPort(None),
        )
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["financialsSource"], "unavailable")
        self.assertIn("fundamentals_unavailable", result["missingDataNotes"])
        self.assertNotIn("Live Fundamentals", result["dataSources"])

    def test_inplace_tx_edit_invalidates_gatekeeper_cache(self):
        llm = FakeGatekeeperLLM()
        tx1 = make_tx(note="initial note")
        ledger = make_ledger(transactions=[tx1])
        first, _kw1 = self._run(ledger=ledger, llm=llm)
        self.assertFalse(first["cached"])
        self.assertEqual(llm.calls, 1)

        edited_tx = dict(tx1, note="edited note", updatedAt="2026-12-12T05:00:00Z")
        edited_ledger = make_ledger(transactions=[edited_tx])
        second, _kw2 = self._run(ledger=edited_ledger, llm=llm)
        self.assertFalse(second["cached"])
        self.assertEqual(llm.calls, 2)

    def test_parse_gatekeeper_response_rejects_empty_json_object(self):
        with self.assertRaises(ValueError):
            gatekeeper.parse_gatekeeper_response("{}", "zh-Hant")

    def test_on_progress_emits_ordered_stages_and_never_leaks_api_key(self):
        events = []
        result, _kw = self._run(on_progress=events.append)
        self.assertTrue(result["ok"], result)
        stages = [ev.get("stage") for ev in events]
        for expected in ("init", "chart", "fib", "macro", "margin", "quantglass", "financials", "llm", "parsing"):
            self.assertIn(expected, stages, stages)
        self.assertEqual(stages[0], "init")
        self.assertEqual(stages[-1], "parsing")
        serialized = json.dumps(events, ensure_ascii=False)
        self.assertNotIn(API_KEY, serialized)

    def test_all_scope_on_progress_emits_instrument_counts_and_tolerates_callback_error(self):
        holdings = [
            make_holding(),
            make_holding(symbol="NVDA", market="US", name="NVIDIA"),
        ]
        txs = [
            make_tx(),
            make_tx(tx_id="tx_20261212T020101Z_123abc", market="US", symbol="NVDA", currency="USD"),
        ]
        ledger = make_ledger(holdings=holdings, transactions=txs)
        events = []
        result, _kw = self._run_all(ledger=ledger, on_progress=events.append)
        self.assertTrue(result["ok"], result)
        inst_events = [ev for ev in events if ev.get("stage") == "instruments"]
        self.assertTrue(any(ev.get("current") == 2 and ev.get("total") == 2 for ev in inst_events), inst_events)
        stages = [ev.get("stage") for ev in events]
        self.assertIn("llm", stages)
        self.assertIn("parsing", stages)

        gatekeeper.clear_gatekeeper_cache()

        def broken_callback(_ev):
            raise RuntimeError("ui gone")

        res2, _kw2 = self._run(on_progress=broken_callback)
        self.assertTrue(res2["ok"], res2)

    def test_parse_watchlist_symbol(self):
        self.assertEqual(gatekeeper._parse_watchlist_symbol("2330.TW"), ("TW", "2330"))
        self.assertEqual(gatekeeper._parse_watchlist_symbol(" 6488.two "), ("TWO", "6488"))
        self.assertEqual(gatekeeper._parse_watchlist_symbol("７２０３．ｔ"), ("JP", "7203"))
        self.assertEqual(gatekeeper._parse_watchlist_symbol("AAPL"), ("US", "AAPL"))
        self.assertEqual(gatekeeper._parse_watchlist_symbol("BRK.B"), ("US", "BRK.B"))
        self.assertEqual(gatekeeper._parse_watchlist_symbol("BRK-B"), ("US", "BRK-B"))
        for bad in ("", "   ", "USD/TWD", "^GSPC", "^TWII", "ES=F", ".TW", "AAPL.", "TOOLONGTICKER123"):
            self.assertIsNone(gatekeeper._parse_watchlist_symbol(bad), f"Expected None for {bad!r}")

    def test_all_scope_excludes_closed_holdings_and_tx_only_symbols(self):
        holdings = [
            make_holding(market="TW", symbol="2330", name="台積電", quantity=1000),
            make_holding(market="TW", symbol="2317", name="鴻海", quantity=0),
            make_holding(market="US", symbol="NVDA", name="NVIDIA", quantity=-5),
        ]
        txs = [
            make_tx(tx_id="tx-1", market="TW", symbol="2330", side="buy", quantity=1000, price=600, date="2026-12-10"),
            make_tx(tx_id="tx-2", market="US", symbol="TSLA", side="buy", quantity=10, price=200, date="2026-12-10"),
            make_tx(tx_id="tx-3", market="US", symbol="TSLA", side="sell", quantity=10, price=250, date="2026-12-11"),
        ]
        ledger = make_ledger(holdings=holdings, transactions=txs)
        llm = FakeGatekeeperLLM()
        result, _kw = self._run_all(ledger=ledger, llm=llm, watchlist=[])
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["instruments"], ["TW:2330"])
        self.assertEqual(result["instrumentCount"], 1)
        prompt = "\n".join(m["content"] for m in llm.captured[0]["messages"])
        self.assertIn('"yahooSymbol": "2330.TW"', prompt)
        self.assertNotIn('"2317"', prompt)
        self.assertNotIn('"NVDA"', prompt)
        self.assertNotIn('"TSLA"', prompt)

    def test_all_scope_includes_deduplicated_watchlist_and_skips_non_equity(self):
        ledger = make_ledger(holdings=[make_holding(market="TW", symbol="2330", name="台積電", quantity=1000)], transactions=[])
        watchlist = [
            {"symbol": "2330.TW", "name": "台積電(追蹤)"},
            {"symbol": "6488.TWO", "name": "環球晶"},
            {"symbol": "7203.T", "name": "Toyota"},
            {"symbol": "MSFT", "name": "Microsoft"},
            {"symbol": "MSFT", "name": "Microsoft Dup"},
            {"symbol": "USD/TWD", "name": "美元台幣"},
            {"symbol": "^GSPC", "name": "S&P 500"},
        ]
        llm = FakeGatekeeperLLM()
        result, _kw = self._run_all(ledger=ledger, llm=llm, watchlist=watchlist)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["instruments"], ["TW:2330", "TWO:6488", "JP:7203", "US:MSFT"])
        prompt = "\n".join(m["content"] for m in llm.captured[0]["messages"])
        for expected in ('"2330.TW"', '"6488.TWO"', '"7203.T"', '"MSFT"', "環球晶", "Toyota", "Microsoft"):
            self.assertIn(expected, prompt)
        self.assertNotIn("USD/TWD", prompt)
        self.assertNotIn("^GSPC", prompt)
        self.assertIn('"isWatchlist": true', prompt)
        self.assertNotIn('"isClosedPosition": true', prompt)

    def test_all_scope_watchlist_changes_invalidate_cache(self):
        ledger = make_ledger(holdings=[make_holding(market="TW", symbol="2330", name="台積電", quantity=1000)], transactions=[])
        llm = FakeGatekeeperLLM()
        wl_v1 = [{"symbol": "MSFT", "name": "Microsoft"}]
        wl_v2 = [{"symbol": "MSFT", "name": "Microsoft"}, {"symbol": "7203.T", "name": "Toyota"}]

        r1, _ = self._run_all(ledger=ledger, llm=llm, watchlist=wl_v1, force_refresh=False)
        r2, _ = self._run_all(ledger=ledger, llm=llm, watchlist=wl_v1, force_refresh=False)
        self.assertFalse(r1["cached"])
        self.assertTrue(r2["cached"])
        self.assertEqual(llm.calls, 1)

        r3, _ = self._run_all(ledger=ledger, llm=llm, watchlist=wl_v2, force_refresh=False)
        self.assertFalse(r3["cached"])
        self.assertEqual(llm.calls, 2)

        r4, _ = self._run_all(ledger=ledger, llm=llm, watchlist=[], force_refresh=False)
        self.assertFalse(r4["cached"])
        self.assertEqual(llm.calls, 3)

    def test_compute_portfolio_headroom_weights_cash_and_lots(self):
        ledger = {
            "portfolio": {
                "holdings": [
                    {
                        "market": "TW", "symbol": "2330", "name": "台積電",
                        "quantity": 1000, "averageCost": 500, "targetWeightPct": 25,
                        "longTermTargetPrice": 1200,
                    },
                    {
                        "market": "JP", "symbol": "7203", "name": "Toyota",
                        "quantity": 500, "averageCost": 2000, "targetWeightPct": 40,
                        "longTermTargetPrice": 3500,
                    },
                    {
                        "market": "US", "symbol": "NVDA", "name": "NVIDIA",
                        "quantity": 0, "averageCost": 100, "targetWeightPct": 10,
                    },
                ],
                "cash": {"TWD": 500000, "USD": 10000, "JPY": 1000000},
                "targetCashWeightPct": 15,
            },
            "quoteCache": {
                "quotes": [
                    {"market": "JP", "symbol": "7203", "price": 2500},
                ],
                "fx": {"rates": {"USD": 30.0, "JPY": 0.2}},
                "fetchedAt": "2026-12-12T00:00:00Z",
            },
            "settings": {
                "gapThresholdPct": 5,
                "marketMinimumShares": {"TW": 1, "TWO": 1, "US": 1, "JP": 100},
            },
        }
        # Live chart close supplies TW:2330 price (1000 TWD) missing from quoteCache.
        # Stock TW:2330 = 1,000,000 TWD (unrealized +100%); JP:7203 = 500 * 2500 * 0.2 = 250,000 TWD (unrealized +25%)
        # Cash = 500,000 + 300,000 + 200,000 = 1,000,000 TWD; Total = 2,250,000 TWD.
        headroom = gatekeeper.compute_portfolio_headroom(ledger, live_prices={("TW", "2330"): 1000.0})
        self.assertTrue(headroom["valuationComplete"])
        self.assertEqual(headroom["totalStockTwd"], 1250000.0)
        self.assertEqual(headroom["totalCashTwd"], 1000000.0)
        self.assertEqual(headroom["totalAssetsTwd"], 2250000.0)
        self.assertEqual(headroom["unallocatedTargetWeightPct"], 10.0)
        self.assertAlmostEqual(headroom["actualCashWeightPct"], 44.44, places=2)
        self.assertAlmostEqual(headroom["cashDriftPct"], 29.44, places=2)
        self.assertEqual(headroom["overweightTrimChips"][0]["instrument"], "TW:2330")
        self.assertEqual(headroom["overweightTrimChips"][0]["unrealizedPlPct"], 100.0)
        self.assertEqual(headroom["overweightTrimChips"][0]["trimmableWholeShares"], 437)
        self.assertEqual(headroom["underweightAddRoom"][0]["instrument"], "JP:7203")
        # Target 40% of 2,250,000 = 900,000 TWD; current 250,000 -> diff -650,000 TWD -> -3,250,000 JPY / 2500 = 1300 shares (lot 100)
        self.assertEqual(headroom["underweightAddRoom"][0]["addableWholeShares"], 1300)

        # Missing FX degrades gracefully without crashing.
        no_fx_ledger = json.loads(json.dumps(ledger))
        no_fx_ledger["quoteCache"]["fx"] = None
        degraded = gatekeeper.compute_portfolio_headroom(no_fx_ledger, live_prices={("TW", "2330"): 1000.0})
        self.assertFalse(degraded["valuationComplete"])
        self.assertIn("fx:USD", degraded["missingValuation"])
        self.assertIn("fx:JPY", degraded["missingValuation"])
        self.assertIsNone(degraded["totalAssetsTwd"])
        self.assertEqual(degraded["holdingsHeadroom"][0]["unrealizedPlPct"], 100.0)

    def test_parse_gatekeeper_response_supports_new_and_legacy_keys(self):
        new_payload = json.dumps({
            "goalAndHeadroomPriorities": ["現金水位充裕，可優先留意低配部位", "TW:2330 權重超配且獲利墊厚"],
            "fundamentalsAndThesisCheck": ["毛利率維持預期區間"],
        }, ensure_ascii=False)
        parsed = gatekeeper.parse_gatekeeper_response(new_payload, "zh-Hant")
        self.assertEqual(parsed["verdict"], "")
        self.assertEqual(parsed["disciplineAndFlaws"], ["現金水位充裕，可優先留意低配部位", "TW:2330 權重超配且獲利墊厚"])
        self.assertEqual(parsed["financialsVsThesisGap"], ["毛利率維持預期區間"])

    def test_compact_tx_omits_empty_note_and_other_reason(self):
        bars = make_bars(count=40)
        tx_blank = make_tx(tx_id="tx_blank", date=bars[-1]["date"], reasonCat="other", note="   ")
        tx_noted = make_tx(tx_id="tx_noted", date=bars[-1]["date"], reasonCat="add_position", note="逢回加碼")
        aligned, _ = gatekeeper.align_transactions_to_bars([tx_blank, tx_noted], bars)
        c_blank = gatekeeper._compact_tx_for_prompt(aligned[0])
        c_noted = gatekeeper._compact_tx_for_prompt(aligned[1])
        self.assertNotIn("note", c_blank)
        self.assertNotIn("reasonCat", c_blank)
        self.assertEqual(c_noted["note"], "逢回加碼")
        self.assertEqual(c_noted["reasonCat"], "add_position")

    def test_cash_or_target_weight_change_invalidates_cache(self):
        llm = FakeGatekeeperLLM()
        ledger1 = make_ledger()
        r1, _ = self._run(ledger=ledger1, llm=llm)
        self.assertFalse(r1["cached"])
        self.assertEqual(llm.calls, 1)

        r2, _ = self._run(ledger=ledger1, llm=llm)
        self.assertTrue(r2["cached"])
        self.assertEqual(llm.calls, 1)

        ledger_more_cash = make_ledger()
        ledger_more_cash["portfolio"]["cash"]["TWD"] = 9999999
        r3, _ = self._run(ledger=ledger_more_cash, llm=llm)
        self.assertFalse(r3["cached"])
        self.assertEqual(llm.calls, 2)

        ledger_cash_target = make_ledger()
        ledger_cash_target["portfolio"]["cash"]["TWD"] = 9999999
        ledger_cash_target["portfolio"]["targetCashWeightPct"] = 20
        r4, _ = self._run(ledger=ledger_cash_target, llm=llm)
        self.assertFalse(r4["cached"])
        self.assertEqual(llm.calls, 3)


if __name__ == "__main__":
    unittest.main()
