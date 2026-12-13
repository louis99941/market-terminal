#!/usr/bin/env python3
"""
Zero-dependency offline unittest suite for watchlist_financials.py.

Covers D-02 base_url security / key hygiene, D-07/D-08 four-market
numbers-only fallback, D-06/D-09/D-10/D-12/D-15 prompt + structured
parsing, D-13/D-17 period-bound cache, D-18 stale degradation and
D-04 connection-test diagnostics.  All network paths are faked.
"""

import io
import json
import re
import unittest
import urllib.error
from unittest.mock import patch

import watchlist_financials as wf

SENTINEL = "sk-secret-test-key-9999"
LONG_TEXT = (
    "Revenue grew strongly quarter over quarter on resilient demand. "
    "Management cited supply normalization, pricing discipline and a "
    "segment-one-off-item that keyword filters would wrongly discard. "
    "TAIL_SENTINEL_END_OF_FILING with the final risk disclosure paragraph."
)
SECTIONS = {
    "marketExpectation": {"tier": "neutral", "takeaway": "Steady growth with improving margins."},
    "moatAndCapital": ["Revenue grew strongly", "Margins expanded"],
    "qualityAndRisks": ["Supply constraints remain"],
    "nextQuarterKpis": ["Next earnings date"],
}
LEGACY_SECTIONS = ("conclusion", "bullPoints", "bearRisks", "recentChanges", "watchItems")
BASE_URL = "https://api.openai.com/v1"
MODEL = "gpt-4o-mini"


def make_fundamentals(period="FY2026 Q2"):
    return {
        "trailingPE": 18.5,
        "forwardPE": 16.2,
        "trailingEps": 5.4,
        "priceToBook": 2.1,
        "bookValue": 850.0,
        "fiscalPeriod": period,
        "source": "yahoo_crumb",
        # Valid Reverse DCF inputs so integration paths see available=True
        # and the FakeLLM moderate tier is preserved (coercion is covered
        # explicitly by parser/integration tests with unavailable inputs).
        "marketCap": 50_000_000_000.0,
        "freeCashflow": 1_500_000_000.0,
        "beta": 1.1,
        "totalRevenue": 10_000_000_000.0,
    }


def numbers_only_fetcher(symbol, market, timeout=None):
    return None, f"{market} timeout"


def make_ok_filing(**overrides):
    filing = {
        "source": "SEC EDGAR",
        "form": "10-Q",
        "filingDate": "2026-08-01",
        "fiscalPeriod": "10-Q 2026-08-01",
        "url": "https://www.sec.gov/example/doc.htm",
        "text": LONG_TEXT,
    }
    filing.update(overrides)
    return filing


class FakeLLM:
    """Counting llm_caller fake returning the canonical Schema v2 4-section JSON."""

    def __init__(self, sections=None, fenced=False):
        self.calls = 0
        self.captured = []
        self.sections = sections if sections is not None else SECTIONS
        self.fenced = fenced

    def __call__(self, base_url, api_key, model, messages, timeout=None, max_tokens=None):
        self.calls += 1
        self.captured.append({
            "base_url": base_url, "model": model, "messages": messages,
            "timeout": timeout, "max_tokens": max_tokens,
        })
        body = json.dumps(self.sections, ensure_ascii=False)
        if self.fenced:
            body = f"```json\n{body}\n```"
        return {"content": body, "model": model, "statusCode": 200}


class WatchlistFinancialsTests(unittest.TestCase):

    def setUp(self):
        wf.clear_financials_caches()

    # ── D-02 base_url security ────────────────────────────────────────────
    def test_base_url_accepts_https_and_localhost(self):
        cases = {
            "https://api.openai.com/v1": "https://api.openai.com/v1",
            "https://openrouter.ai/api/v1/": "https://openrouter.ai/api/v1",
            "http://localhost:11434/v1": "http://localhost:11434/v1",
            "http://127.0.0.1:8080/v1": "http://127.0.0.1:8080/v1",
            "http://[::1]:8080/v1/": "http://[::1]:8080/v1",
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(wf.validate_llm_base_url(raw), expected)

    def test_base_url_rejects_cleartext_remote_and_bad_schemes(self):
        for bad in (
            "http://evil.example.com/v1",
            "file:///etc/passwd",
            "ftp://example.com",
            "javascript:alert(1)",
            "gopher://example.com",
            "",
            "api.openai.com/v1",
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    wf.validate_llm_base_url(bad)

    def test_base_url_rejects_embedded_credentials(self):
        with self.assertRaises(ValueError):
            wf.validate_llm_base_url("https://user:pass@api.openai.com/v1")
        with self.assertRaises(ValueError):
            wf.validate_llm_base_url("https://user@api.openai.com/v1")

    # ── D-08 symbol normalisation ─────────────────────────────────────────
    def test_normalize_financials_symbol_markets(self):
        self.assertEqual(wf.normalize_financials_symbol("2330.TW"), ("2330.TW", "TW"))
        self.assertEqual(wf.normalize_financials_symbol("6488.TWO"), ("6488.TWO", "TWO"))
        self.assertEqual(wf.normalize_financials_symbol("NVDA"), ("NVDA", "US"))
        self.assertEqual(wf.normalize_financials_symbol("7203.T"), ("7203.T", "JP"))
        self.assertEqual(wf.normalize_financials_symbol("2330.tw"), ("2330.TW", "TW"))
        self.assertEqual(wf.normalize_financials_symbol("  nvda "), ("NVDA", "US"))

    # ── HTML stripping ────────────────────────────────────────────────────
    def test_strip_html_to_plain_text(self):
        raw = (
            "<html><head><style>.x{color:red}</style>"
            "<script>evil_track()</script></head><body>"
            "<p>Revenue &amp; growth</p><p>Second&nbsp;paragraph</p>"
            "</body></html>"
        )
        text = wf.strip_html_to_plain_text(raw)
        self.assertIn("Revenue & growth", text)
        self.assertIn("Second paragraph", text)
        self.assertNotIn("evil_track", text)
        self.assertNotIn("color:red", text)
        self.assertIn("\n", text)

    # ── Fiscal period derivation ──────────────────────────────────────────
    def test_derive_fiscal_period_preference(self):
        self.assertEqual(
            wf.derive_fiscal_period({"fiscalPeriod": "OLD"}, {"fiscalPeriod": "FY2026 Q2"}),
            "FY2026 Q2",
        )
        self.assertEqual(
            wf.derive_fiscal_period(None, {"form": "10-Q", "filingDate": "2026-08-01"}),
            "10-Q 2026-08-01",
        )
        self.assertEqual(
            wf.derive_fiscal_period({"fiscalPeriod": "2026Q2"}, None), "2026Q2"
        )
        fallback = wf.derive_fiscal_period({}, None)
        self.assertRegex(fallback, r"^TTM \(\d{4}-\d{2}\)$")

    # ── D-06/D-09/D-10/D-12/D-15 prompt ───────────────────────────────────
    def test_prompt_contains_full_filing_locale_and_rules(self):
        messages = wf.build_financials_prompt(
            "NVDA", "US", "en", make_fundamentals(), make_ok_filing(), "10-Q 2026-08-01"
        )
        self.assertEqual([m["role"] for m in messages], ["system", "user"])
        system, user = messages[0]["content"], messages[1]["content"]
        # Full text fed intact (no keyword truncation), tail sentinel present.
        self.assertIn(LONG_TEXT, user)
        self.assertIn("TAIL_SENTINEL_END_OF_FILING", user)
        # Numeric fundamentals present.
        self.assertIn("18.5", user)
        self.assertIn("10-Q 2026-08-01", user)
        # Locale instruction.
        self.assertIn("locale: en", system)
        # Exact structured keys (Schema v3, assertion-free).
        self.assertEqual(wf.SUMMARY_SCHEMA_VERSION, "v3")
        self.assertEqual(wf.EXPECTATION_TIERS, ("neutral", "unavailable"))
        self.assertEqual(
            wf.REQUIRED_SECTIONS,
            ("marketExpectation", "moatAndCapital", "qualityAndRisks", "nextQuarterKpis"),
        )
        for key in wf.REQUIRED_SECTIONS:
            self.assertIn(key, system)
        for tier in wf.EXPECTATION_TIERS:
            self.assertIn(tier, system)
        self.assertIn("tier", system)
        self.assertIn("takeaway", system)
        # Assertion-free Expectations Investing framing.
        self.assertIn("NEVER make subjective valuation assertions", system)
        self.assertIn("Expectations Investing", system)
        self.assertIn("expectationModel", system)
        self.assertIn("yearsPricedIn", system)
        self.assertIn("capexDivergence", system)
        # No-fabrication and zero-disclaimer rules.
        self.assertIn("do not fabricate", system)
        self.assertIn("NOT include any investment disclaimer", system)
        # Fundamentals focus: short-term noise explicitly excluded.
        self.assertIn("fundamentals and medium-to-long-term", system)
        self.assertIn("Do NOT mention short-term", system)
        # Density: 2-4 bullets of 1-2 sentences in full-filing mode.
        self.assertIn("2-4", system)
        self.assertIn("1-2 sentences", system)
        self.assertIn("prior-period", system)
        self.assertNotIn('"recentChanges"', system)
        # Deterministic 5Y Expectation Model + Reverse DCF payloads in user prompt.
        self.assertIn("Reverse DCF", system)
        self.assertIn("5Y Expectation Model (deterministic; do not recompute, JSON):", user)
        self.assertIn("Reverse DCF (market-implied expectations, JSON):", user)

    def test_prompt_numbers_only_note_and_locales(self):
        for lang in ("zh-Hant", "ja", "zh-Hans"):
            with self.subTest(lang=lang):
                messages = wf.build_financials_prompt(
                    "2330.TW", "TW", lang, make_fundamentals(), None, "FY2026 Q2"
                )
                self.assertIn(f"locale: {lang}", messages[0]["content"])
                self.assertIn("1-2 ultra-concise factual bullets", messages[0]["content"])
                self.assertIn("numbers-only", messages[1]["content"])
                self.assertIn("unavailable", messages[1]["content"])
                # Numbers-only degradation grounds all four sections in numeric data.
                self.assertIn("Ground all four sections strictly", messages[1]["content"])
                self.assertIn("5Y Expectation Model", messages[1]["content"])
                self.assertIn("Reverse DCF JSON", messages[1]["content"])

    # ── Structured parsing (D-10) ─────────────────────────────────────────
    def test_parse_structured_summary_raw_and_fenced(self):
        raw = json.dumps(SECTIONS)
        self.assertEqual(wf.parse_llm_structured_summary(raw, "en"), SECTIONS)
        fenced = f"```json\n{raw}\n```"
        self.assertEqual(wf.parse_llm_structured_summary(fenced, "en"), SECTIONS)

    def test_parse_structured_summary_fills_missing_with_no_data(self):
        partial = {
            "marketExpectation": {"tier": "moderate", "takeaway": "Only a takeaway."},
            "moatAndCapital": "single point",
        }
        parsed = wf.parse_llm_structured_summary(json.dumps(partial), "zh-Hant")
        self.assertEqual(parsed["marketExpectation"], {"tier": "neutral", "takeaway": "Only a takeaway."})
        self.assertEqual(parsed["moatAndCapital"], ["single point"])
        self.assertEqual(parsed["qualityAndRisks"], ["無資料"])
        self.assertEqual(parsed["nextQuarterKpis"], ["無資料"])
        for key in LEGACY_SECTIONS:
            self.assertNotIn(key, parsed)

        parsed_en = wf.parse_llm_structured_summary(json.dumps({"qualityAndRisks": []}), "en")
        self.assertEqual(parsed_en["marketExpectation"], {"tier": "unavailable", "takeaway": "No data"})
        self.assertEqual(parsed_en["qualityAndRisks"], ["No data"])

    def test_parse_structured_summary_zh_hans_no_data_alignment(self):
        # 07-REVIEWS R1(a): backend zh-Hans fill matches locale noData.
        parsed = wf.parse_llm_structured_summary(json.dumps({"moatAndCapital": []}), "zh-Hans")
        self.assertEqual(parsed["marketExpectation"]["takeaway"], "无数据")
        self.assertEqual(parsed["moatAndCapital"], ["无数据"])
        self.assertEqual(parsed["qualityAndRisks"], ["无数据"])
        self.assertEqual(parsed["nextQuarterKpis"], ["无数据"])

    def test_parse_tier_alias_normalization(self):
        cases = [
            ("optimistic", "neutral"),
            ("偏保守", "neutral"),
            ("neutral", "neutral"),
            ("HIGH", "neutral"),
            ("高預期", "neutral"),
            ("偏樂觀", "neutral"),
            ("低門檻", "neutral"),
            ("中性預期", "neutral"),
            ("unavailable", "unavailable"),
            ("不可用", "unavailable"),
        ]
        for raw_tier, expected in cases:
            with self.subTest(raw_tier=raw_tier):
                payload = {
                    "marketExpectation": {"tier": raw_tier, "takeaway": "A takeaway."},
                    "moatAndCapital": ["m"],
                    "qualityAndRisks": ["q"],
                    "nextQuarterKpis": ["k"],
                }
                parsed = wf.parse_llm_structured_summary(json.dumps(payload), "en")
                self.assertEqual(parsed["marketExpectation"]["tier"], expected)
                self.assertEqual(parsed["marketExpectation"]["takeaway"], "A takeaway.")

    def test_parse_tier_unknown_with_takeaway_falls_back_neutral(self):
        payload = {"marketExpectation": {"tier": "mystery-tier", "takeaway": "Balanced view."}}
        parsed = wf.parse_llm_structured_summary(json.dumps(payload), "en")
        self.assertEqual(parsed["marketExpectation"], {"tier": "neutral", "takeaway": "Balanced view."})

    def test_parse_tier_missing_takeaway_forces_unavailable(self):
        # 07-REVIEWS LOW: no-data takeaway must not pair with a neutral badge.
        for payload in (
            {"marketExpectation": {"tier": "mystery-tier"}},
            {"marketExpectation": {"tier": "high", "takeaway": ""}},
            {"marketExpectation": {}},
            {},
        ):
            with self.subTest(payload=payload):
                parsed = wf.parse_llm_structured_summary(json.dumps(payload), "en")
                self.assertEqual(parsed["marketExpectation"]["tier"], "unavailable")
                self.assertEqual(parsed["marketExpectation"]["takeaway"], "No data")

    def test_parse_tier_deterministic_coercion_when_reverse_dcf_unavailable(self):
        payload = {
            "marketExpectation": {"tier": "high", "takeaway": "High bar."},
            "moatAndCapital": ["Strong ROIC."],
            "qualityAndRisks": ["Capex rising."],
            "nextQuarterKpis": ["Gross margin > 55%."],
        }
        parsed = wf.parse_llm_structured_summary(
            json.dumps(payload), "en",
            reverse_dcf={"available": False, "reason": "non_positive_fcf"},
        )
        self.assertEqual(parsed["marketExpectation"]["tier"], "unavailable")
        self.assertEqual(parsed["marketExpectation"]["takeaway"], "High bar.")
        # Sections 2-4 stay plain string arrays (D-06).
        for section in ("moatAndCapital", "qualityAndRisks", "nextQuarterKpis"):
            self.assertIsInstance(parsed[section], list)
            self.assertTrue(all(isinstance(item, str) for item in parsed[section]))

    def test_parse_bare_string_market_expectation_wraps(self):
        available = wf.parse_llm_structured_summary(
            json.dumps({"marketExpectation": "Bare takeaway with evidence."}), "en",
            reverse_dcf={"available": True},
        )
        self.assertEqual(
            available["marketExpectation"],
            {"tier": "neutral", "takeaway": "Bare takeaway with evidence."},
        )
        unavailable = wf.parse_llm_structured_summary(
            json.dumps({"marketExpectation": "Bare takeaway with evidence."}), "en",
            reverse_dcf={"available": False, "reason": "missing_inputs"},
        )
        self.assertEqual(unavailable["marketExpectation"]["tier"], "unavailable")
        self.assertEqual(unavailable["marketExpectation"]["takeaway"], "Bare takeaway with evidence.")

    def test_parse_market_expectation_summary_text_fallback_keys(self):
        for key in ("summary", "text"):
            with self.subTest(key=key):
                payload = {"marketExpectation": {"tier": "low", key: "Fallback takeaway."}}
                parsed = wf.parse_llm_structured_summary(json.dumps(payload), "en")
                self.assertEqual(
                    parsed["marketExpectation"],
                    {"tier": "neutral", "takeaway": "Fallback takeaway."},
                )

    def test_parse_structured_summary_unparseable_raises(self):
        for bad in ("", "not json at all", "[1,2,3]"):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    wf.parse_llm_structured_summary(bad, "en")

    # ── D-07 numbers-only fallback ────────────────────────────────────────
    def test_numbers_only_fallback_when_filing_missing(self):
        fake = FakeLLM()
        result = wf.build_watchlist_financials_summary(
            "2330.TW", make_fundamentals(),
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=lambda s, m, timeout=None: (None, "MOPS timeout"),
            llm_caller=fake,
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["filingMode"], "numbers_only")
        self.assertTrue(result["filingDegraded"])
        self.assertEqual(result["filingFallbackReason"], "MOPS timeout")
        self.assertIn("Yahoo quoteSummary", result["dataSources"])
        self.assertEqual(result["fiscalPeriod"], "FY2026 Q2")
        self.assertTrue(result["updatedAt"])
        self.assertEqual(result["schemaVersion"], "v3")
        self.assertEqual(result["schemaVersion"], wf.SUMMARY_SCHEMA_VERSION)
        self.assertEqual(result["marketExpectation"], SECTIONS["marketExpectation"])
        self.assertEqual(result["summary"]["marketExpectation"], SECTIONS["marketExpectation"])
        self.assertEqual(result["summary"]["moatAndCapital"], SECTIONS["moatAndCapital"])
        self.assertEqual(result["moatAndCapital"], SECTIONS["moatAndCapital"])
        for key in wf.REQUIRED_SECTIONS:
            self.assertIn(key, result)
            self.assertIn(key, result["summary"])
        for key in LEGACY_SECTIONS:
            self.assertNotIn(key, result)
            self.assertNotIn(key, result["summary"])

    def test_numbers_only_fallback_when_fetcher_raises(self):
        def boom(symbol, market, timeout=None):
            raise RuntimeError("boom")

        result = wf.build_watchlist_financials_summary(
            "6488.TWO", make_fundamentals(),
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=boom, llm_caller=FakeLLM(),
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["filingMode"], "numbers_only")
        self.assertTrue(result["filingDegraded"])
        self.assertIn("RuntimeError", result["filingFallbackReason"])

    def test_full_text_mode_and_data_sources(self):
        fake = FakeLLM()
        result = wf.build_watchlist_financials_summary(
            "NVDA", make_fundamentals(),
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=lambda s, m, timeout=None: (make_ok_filing(), None),
            llm_caller=fake,
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["filingMode"], "full_text")
        self.assertFalse(result["filingDegraded"])
        self.assertIsNone(result["filingFallbackReason"])
        self.assertEqual(result["dataSources"], ["Yahoo quoteSummary", "SEC EDGAR 10-Q"])
        self.assertEqual(result["fiscalPeriod"], "10-Q 2026-08-01")
        self.assertEqual(result["filing"]["url"], "https://www.sec.gov/example/doc.htm")
        self.assertIn(LONG_TEXT, fake.captured[0]["messages"][1]["content"])

    # ── D-13/D-17 period-bound cache ──────────────────────────────────────
    def test_cache_hit_avoids_second_llm_call(self):
        fake = FakeLLM()
        kwargs = dict(
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=numbers_only_fetcher, llm_caller=fake,
        )
        first = wf.build_watchlist_financials_summary("NVDA", make_fundamentals(), **kwargs)
        second = wf.build_watchlist_financials_summary("NVDA", make_fundamentals(), **kwargs)
        self.assertEqual(fake.calls, 1)
        self.assertFalse(first["cached"])
        self.assertTrue(second["cached"])
        self.assertEqual(second["marketExpectation"], first["marketExpectation"])
        self.assertEqual(second["schemaVersion"], "v3")

    def test_cache_invalidates_on_period_change(self):
        fake = FakeLLM()
        kwargs = dict(
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=numbers_only_fetcher, llm_caller=fake,
        )
        wf.build_watchlist_financials_summary("NVDA", make_fundamentals("FY2026 Q2"), **kwargs)
        changed = wf.build_watchlist_financials_summary(
            "NVDA", make_fundamentals("FY2026 Q3"), **kwargs
        )
        self.assertEqual(fake.calls, 2)
        self.assertEqual(changed["fiscalPeriod"], "FY2026 Q3")
        self.assertFalse(changed["cached"])

    def test_force_refresh_bypasses_cache(self):
        fake = FakeLLM()
        kwargs = dict(
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=numbers_only_fetcher, llm_caller=fake,
        )
        wf.build_watchlist_financials_summary("NVDA", make_fundamentals(), **kwargs)
        refreshed = wf.build_watchlist_financials_summary(
            "NVDA", make_fundamentals(), force_refresh=True, **kwargs
        )
        self.assertEqual(fake.calls, 2)
        self.assertFalse(refreshed["cached"])

    # ── D-18 stale degradation ────────────────────────────────────────────
    def test_stale_degradation_with_prior_cache(self):
        state = {"fail": False, "calls": 0}

        def flaky(base_url, api_key, model, messages, timeout=None, max_tokens=None):
            state["calls"] += 1
            if state["fail"]:
                raise wf.LLMUpstreamError("rate limited", status_code=429)
            return {"content": json.dumps(SECTIONS)}

        kwargs = dict(
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=numbers_only_fetcher, llm_caller=flaky,
        )
        first = wf.build_watchlist_financials_summary("NVDA", make_fundamentals(), **kwargs)
        self.assertTrue(first["ok"])

        state["fail"] = True
        stale = wf.build_watchlist_financials_summary(
            "NVDA", make_fundamentals(), force_refresh=True, **kwargs
        )
        self.assertEqual(state["calls"], 2)
        self.assertTrue(stale["ok"])
        self.assertTrue(stale["stale"])
        self.assertTrue(stale["degraded"])
        self.assertTrue(stale["degradedReason"])
        self.assertEqual(stale["marketExpectation"], SECTIONS["marketExpectation"])
        self.assertEqual(stale["schemaVersion"], "v3")
        for key in LEGACY_SECTIONS:
            self.assertNotIn(key, stale)

    def test_no_cache_llm_failure_returns_error_dict(self):
        def unauthorized(*args, **kwargs):
            raise wf.LLMUpstreamError("bad credentials", status_code=401)

        result = wf.build_watchlist_financials_summary(
            "NVDA", make_fundamentals(),
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=numbers_only_fetcher, llm_caller=unauthorized,
        )
        self.assertFalse(result["ok"])
        self.assertFalse(result["stale"])
        self.assertTrue(result["degraded"])
        self.assertEqual(result["statusCode"], 401)
        self.assertTrue(result["error"])
        self.assertEqual(result["fiscalPeriod"], "FY2026 Q2")
        self.assertIn("Yahoo quoteSummary", result["dataSources"])
        self.assertTrue(result["updatedAt"])

    # ── D-04 test-connection ──────────────────────────────────────────────
    def test_test_llm_connection_success(self):
        captured = {}

        def probe(base_url, api_key, model, messages, timeout=None, max_tokens=None):
            captured.update({"timeout": timeout, "max_tokens": max_tokens, "model": model})
            return {"content": "pong"}

        result = wf.test_llm_connection(BASE_URL, MODEL, SENTINEL, llm_caller=probe)
        self.assertTrue(result["ok"])
        self.assertEqual(result["statusCode"], 200)
        self.assertEqual(result["model"], MODEL)
        self.assertIsInstance(result["latencyMs"], int)
        self.assertGreaterEqual(result["latencyMs"], 0)
        self.assertIsNone(captured["max_tokens"])
        self.assertEqual(captured["timeout"], wf.LLM_TEST_TIMEOUT_SEC)

    def test_test_llm_connection_failure_diagnostics(self):
        cases = [
            (401, "authentication_failed"),
            (404, "model_or_endpoint_not_found"),
            (429, "rate_limited"),
        ]
        for status, error_type in cases:
            with self.subTest(status=status):
                def failing(*args, _status=status, **kwargs):
                    raise wf.LLMUpstreamError(f"provider said {status}", status_code=_status)

                result = wf.test_llm_connection(BASE_URL, MODEL, SENTINEL, llm_caller=failing)
                self.assertFalse(result["ok"])
                self.assertEqual(result["statusCode"], status)
                self.assertEqual(result["errorType"], error_type)
                self.assertIn(str(status), result["error"])

    def test_test_llm_connection_invalid_inputs(self):
        calls = {"n": 0}

        def probe(*args, **kwargs):
            calls["n"] += 1
            return {"content": "pong"}

        for base_url, model, key in (
            ("http://evil.example.com/v1", MODEL, SENTINEL),
            (BASE_URL, "", SENTINEL),
            (BASE_URL, MODEL, ""),
            ("", MODEL, SENTINEL),
        ):
            with self.subTest(base_url=base_url, model=model):
                result = wf.test_llm_connection(base_url, model, key, llm_caller=probe)
                self.assertFalse(result["ok"])
                self.assertEqual(result["statusCode"], 400)
        self.assertEqual(calls["n"], 0)

    # ── D-02 zero key leakage ─────────────────────────────────────────────
    def test_api_key_never_leaks_in_summary_or_errors(self):
        fake = FakeLLM()
        ok_result = wf.build_watchlist_financials_summary(
            "NVDA", make_fundamentals(),
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=numbers_only_fetcher, llm_caller=fake,
        )
        self.assertNotIn(SENTINEL, json.dumps(ok_result, ensure_ascii=False))
        self.assertNotIn(SENTINEL, json.dumps(fake.captured[0]["messages"], ensure_ascii=False))

        wf.clear_financials_caches()

        def leaky(*args, **kwargs):
            raise wf.LLMUpstreamError(f"rejected key {SENTINEL} !!", status_code=401)

        err_result = wf.build_watchlist_financials_summary(
            "NVDA", make_fundamentals(),
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=numbers_only_fetcher, llm_caller=leaky,
        )
        self.assertNotIn(SENTINEL, json.dumps(err_result, ensure_ascii=False))
        self.assertIn("[redacted]", err_result["error"])

        conn = wf.test_llm_connection(BASE_URL, MODEL, SENTINEL, llm_caller=leaky)
        self.assertNotIn(SENTINEL, json.dumps(conn, ensure_ascii=False))

    # ── OpenAI-compatible urllib client ───────────────────────────────────
    def test_call_openai_posts_and_extracts_content(self):
        captured = {}

        class FakeResp:
            status = 200

            def read(self):
                return json.dumps({
                    "model": MODEL,
                    "choices": [{"message": {"content": "hello-content"}}],
                }).encode("utf-8")

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        def fake_urlopen(req, timeout=None):
            captured["url"] = req.full_url
            captured["auth"] = req.get_header("Authorization")
            captured["payload"] = json.loads(req.data.decode("utf-8"))
            captured["timeout"] = timeout
            return FakeResp()

        messages = [{"role": "user", "content": "ping"}]
        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            result = wf.call_openai_compatible_chat(
                BASE_URL + "/", SENTINEL, MODEL, messages, timeout=12.0, max_tokens=8
            )
        self.assertEqual(result["content"], "hello-content")
        self.assertEqual(result["statusCode"], 200)
        self.assertEqual(captured["url"], "https://api.openai.com/v1/chat/completions")
        self.assertEqual(captured["auth"], f"Bearer {SENTINEL}")
        self.assertEqual(captured["payload"]["model"], MODEL)
        self.assertEqual(captured["payload"]["max_tokens"], 8)
        self.assertNotIn("chat_template_kwargs", captured["payload"])
        self.assertNotIn(SENTINEL, json.dumps(result))

    def test_call_openai_nemotron_flag_and_reasoning_fallback(self):
        captured = {}

        class FakeResp:
            status = 200

            def read(self):
                return json.dumps({
                    "choices": [{"message": {"content": "", "reasoning_content": "reasoned-pong"}}],
                }).encode("utf-8")

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        def fake_urlopen(req, timeout=None):
            captured["payload"] = json.loads(req.data.decode("utf-8"))
            return FakeResp()

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            with self.assertRaises(wf.LLMUpstreamError) as ctx:
                wf.call_openai_compatible_chat(
                    BASE_URL, SENTINEL, "nvidia/nemotron-nano",
                    [{"role": "user", "content": "ping"}],
                )
        self.assertEqual(ctx.exception.error_type, "empty_response")
        self.assertNotIn("chat_template_kwargs", captured["payload"])

    def test_call_openai_rejects_insecure_base_url_without_network(self):
        with patch("urllib.request.urlopen") as mock_open:
            with self.assertRaises(ValueError):
                wf.call_openai_compatible_chat(
                    "http://evil.example.com/v1", SENTINEL, MODEL,
                    [{"role": "user", "content": "ping"}],
                )
        mock_open.assert_not_called()

    def test_call_openai_http_error_classification_and_scrub(self):
        body = io.BytesIO(f"denied for {SENTINEL}".encode("utf-8"))
        err = urllib.error.HTTPError(
            "https://api.openai.com/v1/chat/completions", 429, "Too Many Requests", None, body
        )
        with patch("urllib.request.urlopen", side_effect=err):
            with self.assertRaises(wf.LLMUpstreamError) as ctx:
                wf.call_openai_compatible_chat(
                    BASE_URL, SENTINEL, MODEL, [{"role": "user", "content": "ping"}]
                )
        self.assertEqual(ctx.exception.status_code, 429)
        self.assertEqual(ctx.exception.error_type, "rate_limited")
        self.assertNotIn(SENTINEL, str(ctx.exception))

    # ── Model list parsing ────────────────────────────────────────────────
    def test_parse_llm_model_list_success(self):
        payload = {
            "data": [
                {"id": " b "},
                {"id": "a"},
                {"id": "b"},
                {"id": "  "},
                {"id": 42},
                {},
                " c ",
                {"id": "c"},
                None,
                7,
            ]
        }
        self.assertEqual(wf.parse_llm_model_list(payload), ["b", "a", "c"])
        self.assertEqual(wf.parse_llm_model_list(["x", " x ", "y"]), ["x", "y"])
        self.assertEqual(wf.parse_llm_model_list({"models": ["x", "x"]}), ["x"])
        self.assertEqual(
            wf.parse_llm_model_list({"models": [{"id": "m1"}, {"id": "m2"}]}),
            ["m1", "m2"],
        )

    def test_parse_llm_model_list_empty_handling(self):
        for bad in (None, {}, {"data": []}, {"data": "x"}, "nope", 42):
            with self.subTest(bad=bad):
                self.assertEqual(wf.parse_llm_model_list(bad), [])

    # ── list_llm_models use case ──────────────────────────────────────────
    def test_list_llm_models_success(self):
        captured = {}

        def fake_caller(base_url, api_key, timeout=None):
            captured.update({"base_url": base_url, "timeout": timeout})
            return {"data": [{"id": " gpt-4o "}, {"id": "gpt-4o-mini"}, {"id": "gpt-4o"}]}

        result = wf.list_llm_models(BASE_URL, SENTINEL, models_caller=fake_caller)
        self.assertTrue(result["ok"])
        self.assertEqual(result["statusCode"], 200)
        self.assertEqual(result["models"], ["gpt-4o", "gpt-4o-mini"])
        self.assertIsInstance(result["latencyMs"], int)
        self.assertEqual(captured["base_url"], BASE_URL)
        self.assertEqual(captured["timeout"], wf.LLM_MODELS_TIMEOUT_SEC)

    def test_list_llm_models_failure_classification(self):
        cases = [
            (401, "authentication_failed"),
            (404, "model_or_endpoint_not_found"),
            (504, "timeout"),
        ]
        for status, error_type in cases:
            with self.subTest(status=status):
                def failing(*args, _status=status, **kwargs):
                    raise wf.LLMUpstreamError(f"provider said {_status}", status_code=_status)

                result = wf.list_llm_models(BASE_URL, SENTINEL, models_caller=failing)
                self.assertFalse(result["ok"])
                self.assertEqual(result["statusCode"], status)
                self.assertEqual(result["errorType"], error_type)
                self.assertEqual(result["models"], [])

    def test_list_llm_models_invalid_inputs_no_caller_invocation(self):
        calls = {"n": 0}

        def probe(*args, **kwargs):
            calls["n"] += 1
            return []

        for base_url, key, error_type in (
            ("http://evil.example.com/v1", SENTINEL, "invalid_base_url"),
            (BASE_URL, "", "invalid_request"),
            (BASE_URL, "   ", "invalid_request"),
            ("", SENTINEL, "invalid_base_url"),
        ):
            with self.subTest(base_url=base_url, key=key):
                result = wf.list_llm_models(base_url, key, models_caller=probe)
                self.assertFalse(result["ok"])
                self.assertEqual(result["statusCode"], 400)
                self.assertEqual(result["errorType"], error_type)
                self.assertEqual(result["models"], [])
        self.assertEqual(calls["n"], 0)

    def test_list_llm_models_key_never_leaks(self):
        def leaky(*args, **kwargs):
            raise wf.LLMUpstreamError(f"rejected key {SENTINEL} !!", status_code=401)

        result = wf.list_llm_models(BASE_URL, SENTINEL, models_caller=leaky)
        self.assertFalse(result["ok"])
        self.assertNotIn(SENTINEL, json.dumps(result, ensure_ascii=False))
        self.assertIn("[redacted]", result["error"])

    # ── call_openai_compatible_list_models adapter ────────────────────────
    def test_call_list_models_get_parses_and_authenticates(self):
        captured = {}

        class FakeResp:
            status = 200

            def read(self):
                return json.dumps({
                    "data": [{"id": "gpt-4o"}, {"id": "gpt-4o-mini"}],
                }).encode("utf-8")

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        def fake_urlopen(req, timeout=None):
            captured["url"] = req.full_url
            captured["auth"] = req.get_header("Authorization")
            captured["data"] = req.data
            captured["method"] = req.get_method()
            captured["timeout"] = timeout
            return FakeResp()

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            result = wf.call_openai_compatible_list_models(BASE_URL + "/", SENTINEL)
        self.assertEqual(result, ["gpt-4o", "gpt-4o-mini"])
        self.assertEqual(captured["url"], "https://api.openai.com/v1/models")
        self.assertEqual(captured["auth"], f"Bearer {SENTINEL}")
        self.assertFalse(captured["data"])
        self.assertEqual(captured["method"], "GET")
        self.assertEqual(captured["timeout"], wf.LLM_MODELS_TIMEOUT_SEC)

    def test_call_list_models_http_error_classification_and_scrub(self):
        body = io.BytesIO(f"denied for {SENTINEL}".encode("utf-8"))
        err = urllib.error.HTTPError(
            "https://api.openai.com/v1/models", 401, "Unauthorized", None, body
        )
        with patch("urllib.request.urlopen", side_effect=err):
            with self.assertRaises(wf.LLMUpstreamError) as ctx:
                wf.call_openai_compatible_list_models(BASE_URL, SENTINEL)
        self.assertEqual(ctx.exception.status_code, 401)
        self.assertEqual(ctx.exception.error_type, "authentication_failed")
        self.assertNotIn(SENTINEL, str(ctx.exception))

    # ── Filing adapter dispatch (D-07/D-08) ───────────────────────────────
    def test_fetch_market_filing_dispatch_and_fallback(self):
        filing = make_ok_filing()
        with patch.object(wf, "fetch_sec_edgar_filing", return_value=filing):
            got, reason = wf.fetch_market_filing("NVDA", "US")
        self.assertEqual(got, filing)
        self.assertIsNone(reason)

        with patch.object(wf, "fetch_mops_tw_filing", return_value=None):
            got, reason = wf.fetch_market_filing("2330.TW", "TW")
        self.assertIsNone(got)
        self.assertTrue(reason)

        with patch.object(wf, "fetch_tdnet_jp_filing", side_effect=RuntimeError("down")):
            got, reason = wf.fetch_market_filing("7203.T", "JP")
        self.assertIsNone(got)
        self.assertIn("JP", reason)

    # ── Reverse DCF engine & summary integration ──────────────────────────
    def test_compute_reverse_dcf_round_trip_and_fallbacks(self):
        # Exact round-trip: generate marketCap from a known 12% 10Y CAGR at r=10.2% (beta=1.2)
        fcf = 100.0
        beta = 1.2
        r = 0.042 + beta * 0.05  # 0.102
        g_true = 0.12
        pv = wf._pv_fcfe_10y_gordon(fcf, g_true, r, wf.REVERSE_DCF_TERMINAL_GROWTH)

        rdcf = wf.compute_reverse_dcf({
            "marketCap": pv,
            "freeCashflow": fcf,
            "beta": beta,
            "totalRevenue": 500.0,
            "currency": "USD",
        })
        self.assertTrue(rdcf["available"])
        self.assertIsNone(rdcf["reason"])
        self.assertEqual(rdcf["discountRateSource"], "capm_beta")
        self.assertAlmostEqual(rdcf["discountRate"], round(r, 4), places=4)
        self.assertAlmostEqual(rdcf["impliedGrowth10y"], g_true, places=3)
        self.assertAlmostEqual(rdcf["fcfMargin"], 0.2, places=4)
        self.assertAlmostEqual(rdcf["fcfYield"], round(fcf / pv, 4), places=4)
        self.assertEqual(rdcf["currency"], "USD")

        # Fallback to currentPrice * sharesOutstanding & default discount rate without beta
        rdcf_fallback = wf.compute_reverse_dcf({
            "currentPrice": pv / 10.0,
            "sharesOutstanding": 10.0,
            "freeCashflow": fcf,
        })
        self.assertTrue(rdcf_fallback["available"])
        self.assertEqual(rdcf_fallback["discountRateSource"], "default")
        self.assertEqual(rdcf_fallback["discountRate"], wf.REVERSE_DCF_DEFAULT_DISCOUNT_RATE)

    def test_compute_reverse_dcf_degrades_on_non_positive_or_missing(self):
        neg = wf.compute_reverse_dcf({"marketCap": 1000.0, "freeCashflow": -25.0})
        self.assertFalse(neg["available"])
        self.assertEqual(neg["reason"], "non_positive_fcf")
        self.assertIsNone(neg["impliedGrowth10y"])

        zero = wf.compute_reverse_dcf({"marketCap": 1000.0, "freeCashflow": 0.0})
        self.assertFalse(zero["available"])
        self.assertEqual(zero["reason"], "non_positive_fcf")

        missing = wf.compute_reverse_dcf({"trailingPE": 20.0})
        self.assertFalse(missing["available"])
        self.assertEqual(missing["reason"], "missing_inputs")
        self.assertIsNone(missing["impliedGrowth10y"])

    def test_summary_attaches_reverse_dcf_payload(self):
        fundamentals = {
            **make_fundamentals(),
            "marketCap": 50_000_000_000.0,
            "freeCashflow": 1_500_000_000.0,
            "beta": 1.1,
            "totalRevenue": 10_000_000_000.0,
        }
        result = wf.build_watchlist_financials_summary(
            "NVDA", fundamentals,
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=lambda s, m, timeout=None: (make_ok_filing(), None),
            llm_caller=FakeLLM(),
        )
        self.assertTrue(result["ok"])
        self.assertIn("reverseDcf", result)
        self.assertTrue(result["reverseDcf"]["available"])
        self.assertIsNotNone(result["reverseDcf"]["impliedGrowth10y"])
        self.assertEqual(result["schemaVersion"], "v3")
        self.assertEqual(result["marketExpectation"], SECTIONS["marketExpectation"])
        self.assertEqual(result["moatAndCapital"], SECTIONS["moatAndCapital"])
        for key in LEGACY_SECTIONS:
            self.assertNotIn(key, result)
            self.assertNotIn(key, result["summary"])

    def test_cache_keys_include_schema_version(self):
        fake = FakeLLM()
        kwargs = dict(
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=numbers_only_fetcher, llm_caller=fake,
        )
        first = wf.build_watchlist_financials_summary("NVDA", make_fundamentals(), **kwargs)
        self.assertEqual(first["schemaVersion"], "v3")
        self.assertTrue(wf._summary_cache)
        for key in wf._summary_cache:
            self.assertEqual(len(key), 5)
            self.assertIn(wf.SUMMARY_SCHEMA_VERSION, key)
            self.assertEqual(key[4], "v3")
        self.assertTrue(wf._latest_by_symbol)
        for key in wf._latest_by_symbol:
            self.assertEqual(len(key), 3)
            self.assertIn(wf.SUMMARY_SCHEMA_VERSION, key)
            self.assertEqual(key[2], "v3")

        # Seeded legacy (pre-v2) tuple entries must never be served.
        legacy_entry = {"ok": True, "legacySeed": True, "schemaVersion": "legacy"}
        wf._summary_cache[("NVDA", "FY2026 Q2", "zh-Hant", MODEL)] = dict(legacy_entry)
        wf._latest_by_symbol[("NVDA", "zh-Hant")] = dict(legacy_entry)

        second = wf.build_watchlist_financials_summary("NVDA", make_fundamentals(), **kwargs)
        self.assertEqual(fake.calls, 1)
        self.assertTrue(second["cached"])
        self.assertNotIn("legacySeed", second)
        self.assertEqual(second["schemaVersion"], "v3")

        def failing(*args, **kw):
            raise wf.LLMUpstreamError("rate limited", status_code=429)

        stale = wf.build_watchlist_financials_summary(
            "NVDA", make_fundamentals(), force_refresh=True,
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=numbers_only_fetcher, llm_caller=failing,
        )
        self.assertTrue(stale["stale"])
        self.assertNotIn("legacySeed", stale)
        self.assertEqual(stale["schemaVersion"], "v3")

    def test_integration_tier_coerced_unavailable_when_both_models_unavailable(self):
        high_sections = {
            "marketExpectation": {"tier": "high", "takeaway": "High bar."},
            "moatAndCapital": ["Strong ROIC."],
            "qualityAndRisks": ["Capex rising."],
            "nextQuarterKpis": ["Gross margin > 55%."],
        }
        # Neither Reverse DCF nor 5Y Expectation Model available -> tier coerced to unavailable.
        result = wf.build_watchlist_financials_summary(
            "NVDA", {"fiscalPeriod": "FY2026 Q2"},
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=numbers_only_fetcher,
            llm_caller=FakeLLM(sections=high_sections),
        )
        self.assertTrue(result["ok"])
        self.assertFalse(result["reverseDcf"]["available"])
        self.assertFalse(result["expectationModel"]["available"])
        self.assertEqual(result["schemaVersion"], "v3")
        self.assertEqual(result["marketExpectation"]["tier"], "unavailable")
        self.assertEqual(result["marketExpectation"]["takeaway"], "High bar.")
        self.assertEqual(result["summary"]["marketExpectation"]["tier"], "unavailable")
        for key in LEGACY_SECTIONS:
            self.assertNotIn(key, result)

        # When trailingPE is present, 5Y Expectation Model is available -> tier is neutral.
        wf.clear_financials_caches()
        with_pe = wf.build_watchlist_financials_summary(
            "NVDA", {"trailingPE": 20.0, "fiscalPeriod": "FY2026 Q2"},
            base_url=BASE_URL, model=MODEL, api_key=SENTINEL,
            filing_fetcher=numbers_only_fetcher,
            llm_caller=FakeLLM(sections=high_sections),
        )
        self.assertTrue(with_pe["ok"])
        self.assertFalse(with_pe["reverseDcf"]["available"])
        self.assertTrue(with_pe["expectationModel"]["available"])
        self.assertEqual(with_pe["marketExpectation"]["tier"], "neutral")

    def test_compute_expectation_model_auto_scenarios_and_capex_divergence(self):
        # TSMC-like profile: low Forward PE (13.4) vs high Reverse DCF implied growth (~21%).
        tsmc = {
            "currentPrice": 2010.0,
            "trailingPE": 20.62,
            "forwardPE": 13.40,
            "trailingEps": 97.47,
            "forwardEps": 149.95,
            "revenueGrowth": 0.509,
            "earningsGrowth": 0.687,
            "profitMargins": 0.42,
            "marketCap": 52_000_000_000_000.0,
            "freeCashflow": 1_040_000_000_000.0,
            "totalRevenue": 4_920_000_000_000.0,
            "beta": 1.24,
        }
        rdcf = wf.compute_reverse_dcf(tsmc)
        model = wf.compute_expectation_model(tsmc, reverse_dcf=rdcf)
        self.assertTrue(model["available"])
        self.assertEqual(model["horizonYears"], 5)
        self.assertTrue(model["capexDivergence"])
        self.assertIsNotNone(model["yearsPricedIn"])
        self.assertGreaterEqual(model["yearsPricedIn"], 0.0)
        for key in ("bear", "base", "bull"):
            self.assertIn(key, model["scenarios"])
            self.assertIsNotNone(model["scenarios"][key]["impliedIrr5y"])
        self.assertLess(
            model["scenarios"]["bear"]["impliedIrr5y"],
            model["scenarios"]["base"]["impliedIrr5y"],
        )
        self.assertLess(
            model["scenarios"]["base"]["impliedIrr5y"],
            model["scenarios"]["bull"]["impliedIrr5y"],
        )

        # Missing earnings multiples degrades cleanly.
        missing = wf.compute_expectation_model({"priceToBook": 2.0})
        self.assertFalse(missing["available"])
        self.assertEqual(missing["reason"], "missing_earnings_multiple")
        self.assertIsNone(missing["scenarios"])

    def test_reverse_dcf_rejects_mismatched_quote_and_financial_currency(self):
        dcf = wf.compute_reverse_dcf({
            "marketCap": 1_000_000_000_000,
            "freeCashflow": 900_000_000_000,
            "quoteCurrency": "USD",
            "financialCurrency": "TWD",
            "currency": "TWD",
        })
        self.assertFalse(dcf["available"])
        self.assertEqual(dcf["reason"], "missing_inputs")
        self.assertIsNone(dcf["fcfYield"])
        self.assertIsNone(dcf["impliedGrowth10y"])

    def test_expectation_model_strict_monotonicity_and_zero_cliff(self):
        # Sweeping earningsGrowth1y, forwardEps/trailingEps, and revenueGrowth from -30% to +150%
        # must produce monotonically non-decreasing autoBaseGrowth with no 15%->16% cliff.
        for field in ("earningsGrowth1y", "revenueGrowth", "fwdEps"):
            prev_g = None
            for pct in range(-30, 151):
                g_val = pct / 100.0
                f = {
                    "trailingPE": 20.0,
                    "trailingEps": 10.0,
                    "sector": "Technology",
                    "returnOnEquity": 0.25,
                    "payoutRatio": 0.20,
                    "beta": 1.1,
                }
                if field == "fwdEps":
                    f["forwardEps"] = 10.0 * (1.0 + g_val)
                else:
                    f[field] = g_val
                model = wf.compute_expectation_model(f)
                cur_g = model["autoBaseGrowth"]
                if prev_g is not None:
                    self.assertGreaterEqual(
                        cur_g, prev_g,
                        f"Non-monotonic jump on {field} at {pct}%: {prev_g} -> {cur_g}",
                    )
                    self.assertLess(
                        cur_g - prev_g, 0.006,
                        f"Cliff detected on {field} at {pct}%: {prev_g} -> {cur_g}",
                    )
                prev_g = cur_g

    def test_expectation_model_zero_pe_anchoring_cliff(self):
        # Sweeping trailingPE & forwardPE from 10x to 100x (including 44.9 -> 45.1)
        # must NOT alter fairExitPE, while autoExitPE never underwrites multiple expansion.
        fair_exit_pes = set()
        for pe in (10.0, 18.0, 30.0, 44.9, 45.1, 70.0, 100.0):
            model = wf.compute_expectation_model({
                "trailingPE": pe,
                "forwardPE": pe,
                "trailingEps": 5.0,
                "forwardEps": 5.6,
                "revenueGrowth": 0.12,
                "earningsGrowth1y": 0.12,
                "returnOnEquity": 0.35,
                "payoutRatio": 0.30,
                "beta": 0.85,
                "sector": "Consumer Defensive",
            })
            fair_exit_pes.add(model["fairExitPE"])
            self.assertLessEqual(model["autoExitPE"], pe)
            self.assertLessEqual(model["multipleContribution"], 0.0)
        self.assertEqual(len(fair_exit_pes), 1)

    def test_expectation_model_no_blanket_non_us_discount(self):
        base = {
            "trailingPE": 20.0,
            "forwardPE": 14.0,
            "trailingEps": 100.0,
            "forwardEps": 140.0,
            "revenueGrowth": 0.40,
            "earningsGrowth1y": 0.35,
            "returnOnEquity": 0.40,
            "payoutRatio": 0.25,
            "grossMargins": 0.57,
            "profitMargins": 0.45,
            "sector": "Technology",
            "industry": "Semiconductors",
        }
        adr = wf.compute_expectation_model({**base, "symbol": "TSM", "quoteCurrency": "USD", "financialCurrency": "TWD"})
        tw = wf.compute_expectation_model({**base, "symbol": "2330.TW", "quoteCurrency": "TWD", "financialCurrency": "TWD"})
        self.assertFalse(adr["nonUsDiscount"])
        self.assertFalse(tw["nonUsDiscount"])
        self.assertEqual(adr["autoBaseGrowth"], tw["autoBaseGrowth"])
        self.assertEqual(adr["fairExitPE"], tw["fairExitPE"])

    def test_expectation_model_four_regimes_and_archetype_sanity(self):
        archetypes = [
            # (name, fundamentals, expected_regime, g_bounds, fair_pe_bounds)
            ("NVDA", {
                "symbol": "NVDA", "quoteCurrency": "USD", "sector": "Technology", "industry": "Semiconductors",
                "trailingPE": 13.7, "forwardPE": 7.7, "trailingEps": 9.31, "forwardEps": 16.65,
                "revenueGrowth": 1.03, "earningsGrowth0y": 1.02, "earningsGrowth1y": 0.72,
                "returnOnEquity": 1.17, "payoutRatio": 0.056, "grossMargins": 0.749, "profitMargins": 0.625,
                "dividendYield": 0.0078, "totalDebt": 1e10, "totalCash": 4e10, "marketCap": 3e12,
            }, "compounder", (0.28, 0.35), (21.0, 27.0)),
            ("ORCL", {
                "symbol": "ORCL", "quoteCurrency": "USD", "sector": "Technology", "industry": "Software - Infrastructure",
                "trailingPE": 15.2, "forwardPE": 8.8, "trailingEps": 6.38, "forwardEps": 11.04,
                "revenueGrowth": 0.296, "earningsGrowth0y": 0.068, "earningsGrowth1y": 0.354,
                "returnOnEquity": 0.412, "payoutRatio": 0.314, "grossMargins": 0.64, "profitMargins": 0.264,
                "dividendYield": 0.0206, "totalDebt": 169.1e9, "totalCash": 37.1e9, "marketCap": 303.0e9,
                "freeCashflow": -28.7e9, "totalRevenue": 65.0e9,
            }, "compounder", (0.22, 0.32), (14.0, 20.0)),
            ("PLTR", {
                "symbol": "PLTR", "quoteCurrency": "USD", "sector": "Technology", "industry": "Software - Infrastructure",
                "trailingPE": 124.0, "forwardPE": 70.1, "trailingEps": 1.45, "forwardEps": 2.57,
                "revenueGrowth": 0.959, "earningsGrowth0y": 1.28, "earningsGrowth1y": 0.504,
                "returnOnEquity": 0.409, "payoutRatio": 0.0, "grossMargins": 0.847, "profitMargins": 0.503,
                "totalDebt": 2.25e8, "totalCash": 1.06e10, "marketCap": 4.33e11,
            }, "compounder", (0.28, 0.35), (23.0, 28.0)),
            ("2412.TW", {
                "symbol": "2412.TW", "quoteCurrency": "TWD", "sector": "Communication Services", "industry": "Telecom Services",
                "trailingPE": 31.0, "forwardPE": 30.5, "trailingEps": 5.44, "forwardEps": 5.52,
                "revenueGrowth": 0.167, "earningsGrowth0y": 0.076, "earningsGrowth1y": 0.030,
                "returnOnEquity": 0.114, "payoutRatio": 0.956, "profitMargins": 0.166,
            }, "compounder", (0.03, 0.07), (12.0, 17.5)),
            ("JPM", {
                "symbol": "JPM", "quoteCurrency": "USD", "sector": "Financial Services", "industry": "Banks - Diversified",
                "trailingPE": 12.7, "forwardPE": 11.8, "trailingEps": 23.84, "forwardEps": 25.67,
                "revenueGrowth": 0.102, "earningsGrowth0y": 0.211, "earningsGrowth1y": 0.075,
                "returnOnEquity": 0.180, "payoutRatio": 0.258, "profitMargins": 0.346,
            }, "financial", (0.06, 0.12), (12.0, 15.5)),
            ("8306.T", {
                "symbol": "8306.T", "quoteCurrency": "JPY", "sector": "Financial Services", "industry": "Banks - Diversified",
                "trailingPE": 12.5, "forwardPE": 11.8, "trailingEps": 243.96, "forwardEps": 250.0,
                "revenueGrowth": 0.12, "earningsGrowth1y": 0.08, "returnOnEquity": 0.113, "payoutRatio": 0.408,
                "dividendYield": 0.0327, "profitMargins": 0.268,
            }, "financial", (0.04, 0.09), (12.0, 15.5)),
            ("XOM", {
                "symbol": "XOM", "quoteCurrency": "USD", "sector": "Energy", "industry": "Oil & Gas Integrated",
                "trailingPE": 15.7, "forwardPE": 12.4, "trailingEps": 9.72, "forwardEps": 12.30,
                "revenueGrowth": 0.326, "earningsGrowth0y": 0.953, "earningsGrowth1y": -0.099,
                "returnOnEquity": 0.155, "payoutRatio": 0.424, "profitMargins": 0.105,
            }, "cyclical", (0.04, 0.10), (10.0, 14.0)),
            ("MU", {
                "symbol": "MU", "quoteCurrency": "USD", "sector": "Technology", "industry": "Semiconductors",
                "trailingPE": 10.2, "forwardPE": 4.3, "trailingEps": 74.33, "forwardEps": 176.0,
                "revenueGrowth": 2.56, "earningsGrowth0y": 1.32, "earningsGrowth1y": 0.16,
                "returnOnEquity": 0.88, "payoutRatio": 0.007, "grossMargins": 0.86, "profitMargins": 0.638,
                "totalDebt": 5.2e9, "totalCash": 43.4e9, "marketCap": 760.0e9,
            }, "cyclical", (0.01, 0.05), (10.0, 15.0)),
            ("INTC", {
                "symbol": "INTC", "quoteCurrency": "USD", "sector": "Technology", "industry": "Semiconductors",
                "trailingPE": None, "forwardPE": 30.5, "forwardEps": 1.79,
                "revenueGrowth": 0.209, "earningsGrowth0y": 2.54, "earningsGrowth1y": 0.206,
                "returnOnEquity": -0.096, "payoutRatio": 0.0, "grossMargins": 0.38, "operatingMargins": 0.153,
                "profitMargins": -0.201, "totalDebt": 50.1e9, "totalCash": 54.0e9, "marketCap": 290.5e9,
                "freeCashflow": -2.0e9, "totalRevenue": 55.0e9,
            }, "turnaround", (0.08, 0.16), (14.5, 20.0)),
        ]
        for name, fund, exp_reg, g_rng, pe_rng in archetypes:
            m = wf.compute_expectation_model(fund)
            self.assertTrue(m["available"], name)
            self.assertEqual(m["regime"], exp_reg, name)
            self.assertFalse(m["nonUsDiscount"], name)
            self.assertTrue(g_rng[0] <= m["autoBaseGrowth"] <= g_rng[1], f"{name}: g={m['autoBaseGrowth']}")
            self.assertTrue(pe_rng[0] <= m["fairExitPE"] <= pe_rng[1], f"{name}: fair_pe={m['fairExitPE']}")
            self.assertLessEqual(m["multipleContribution"], 0.0, f"{name}: r_m={m['multipleContribution']}")

    def test_expectation_model_v2_economic_invariants(self):
        # 1. Zero multiple expansion underwriting even with fractional PE (no rounding leak), including dividend yield.
        low_pe = wf.compute_expectation_model({
            "symbol": "2603.TW", "quoteCurrency": "TWD", "trailingPE": 6.86,
            "revenueGrowth": -0.05, "returnOnEquity": 0.18, "payoutRatio": 0.5, "dividendYield": 0.05,
        })
        self.assertLessEqual(low_pe["multipleContribution"], 0.0)
        self.assertEqual(low_pe["multipleContribution"], 0.0)
        base_sc = low_pe["scenarios"]["base"]
        self.assertAlmostEqual(
            (1.0 + base_sc["growthContribution"]) * (1.0 + base_sc["multipleContribution"]) - 1.0 + base_sc["dividendContribution"],
            base_sc["impliedIrr5y"],
            delta=1e-3,
        )

        # 2. High-growth differentiation above 25% (no hard 25% clip collision).
        g_vals = []
        for g_in in (0.35, 0.50, 0.75):
            m = wf.compute_expectation_model({
                "trailingPE": 30.0, "revenueGrowth": g_in, "earningsGrowth1y": g_in,
                "returnOnEquity": 0.50, "payoutRatio": 0.0,
            })
            g_vals.append(m["autoBaseGrowth"])
        self.assertGreater(g_vals[0], 0.23)
        self.assertLess(g_vals[0], g_vals[1])
        self.assertLess(g_vals[1], g_vals[2])

        # 3. Peak-cycle semiconductor (MU) caps growth at <=5% and reflects decay when trend_1y < 0.
        mu_peak = wf.compute_expectation_model({
            "symbol": "MU", "sector": "Technology", "industry": "Semiconductors",
            "trailingPE": 10.2, "forwardPE": 3.7, "earningsGrowth0y": 1.32, "earningsGrowth1y": 0.163,
            "revenueGrowth": 3.79, "returnOnEquity": 0.88, "profitMargins": 0.638, "grossMargins": 0.86,
        })
        self.assertTrue(mu_peak["isPeakCycle"])
        self.assertEqual(mu_peak["regime"], "cyclical")
        self.assertLessEqual(mu_peak["autoBaseGrowth"], 0.05)
        self.assertLessEqual(mu_peak["multipleContribution"], 0.0)
        self.assertIn("peak_cycle", mu_peak["warningFlags"])
        mu_decay = wf.compute_expectation_model({
            "symbol": "MU", "sector": "Technology", "industry": "Semiconductors",
            "trailingPE": 10.2, "forwardPE": 5.0, "earningsGrowth0y": 1.20, "earningsGrowth1y": -0.10,
        })
        self.assertEqual(mu_decay["baseGrowthSource"], "peak_cycle_decay")
        self.assertEqual(mu_decay["autoBaseGrowth"], -0.10)

        # 4. Thin-margin high-PE Auto (TSLA) auto-routes to EV/Sales, stays applicable, and flags thin_margin.
        tsla = wf.compute_expectation_model({
            "symbol": "TSLA", "sector": "Consumer Cyclical", "industry": "Auto Manufacturers",
            "trailingPE": 383.7, "forwardPE": 164.2, "revenueGrowth": 0.15, "earningsGrowth1y": 0.25,
            "grossMargins": 0.182, "operatingMargins": 0.055, "profitMargins": 0.0347,
            "marketCap": 1300e9, "totalRevenue": 97.7e9, "totalDebt": 12e9, "totalCash": 45.4e9,
        })
        self.assertEqual(tsla["regime"], "ps")
        self.assertEqual(tsla["valuationBasis"], "ps")
        self.assertEqual(tsla["modelStatus"], "applicable")
        self.assertIn("thin_margin", tsla["warningFlags"])
        self.assertIsNotNone(tsla["requiredGrowth10pct"])
        self.assertGreater(tsla["requiredGrowth10pct"], 0.45)

    def test_expectation_model_sparse_degradation(self):
        m = wf.compute_expectation_model({"trailingPE": 18.0})
        self.assertTrue(m["available"])
        self.assertEqual(m["regime"], "compounder")
        self.assertFalse(m["nonUsDiscount"])
        self.assertEqual(m["baseGrowthSource"], "default")
        self.assertEqual(m["autoBaseGrowth"], 0.075)
        self.assertGreaterEqual(m["autoExitPE"], 10.0)
        self.assertLessEqual(m["autoExitPE"], 28.0)

    def test_expectation_model_ps_fallback_for_loss_making_and_manual_momentum(self):
        loss_maker = {
            "symbol": "LOSS",
            "quoteCurrency": "USD",
            "currentPrice": 50.0,
            "trailingPE": None,
            "forwardPE": None,
            "marketCap": 20_000_000_000.0,
            "totalRevenue": 2_000_000_000.0,
            "revenueGrowth": 0.35,
            "grossMargins": 0.72,
            "totalDebt": 500_000_000.0,
            "totalCash": 3_000_000_000.0,
        }
        ps_auto = wf.compute_expectation_model(loss_maker)
        self.assertTrue(ps_auto["available"])
        self.assertEqual(ps_auto["valuationBasis"], "ps")
        self.assertEqual(ps_auto["peBasis"], "ps")
        self.assertEqual(ps_auto["autoRegime"], "ps")
        self.assertEqual(ps_auto["regime"], "ps")
        # EV/Sales accounts for 2.5B net cash -> (20 - 2.5) / 2 = 8.75x.
        self.assertAlmostEqual(ps_auto["currentPE"], 8.75, places=2)
        self.assertEqual(ps_auto["baseGrowthSource"], "revenue_ps")
        self.assertIsNone(ps_auto["baseEps"])
        self.assertGreater(ps_auto["autoExitPE"], 1.0)
        self.assertLess(ps_auto["autoExitPE"], 12.0)

        pltr = {
            "symbol": "PLTR",
            "quoteCurrency": "USD",
            "sector": "Technology",
            "industry": "Software - Infrastructure",
            "currentPrice": 180.0,
            "trailingPE": 124.0,
            "forwardPE": 70.1,
            "trailingEps": 1.45,
            "forwardEps": 2.57,
            "revenueGrowth": 0.959,
            "earningsGrowth0y": 1.28,
            "earningsGrowth1y": 0.504,
            "returnOnEquity": 0.409,
            "payoutRatio": 0.0,
            "profitMargins": 0.503,
            "grossMargins": 0.847,
            "totalDebt": 2.25e8,
            "totalCash": 1.06e10,
            "marketCap": 4.33e11,
            "totalRevenue": 7.28e9,
        }
        pltr_ps = wf.compute_expectation_model(pltr, overrides={"regime": "ps"})
        self.assertTrue(pltr_ps["available"])
        self.assertEqual(pltr_ps["valuationBasis"], "ps")
        self.assertEqual(pltr_ps["autoRegime"], "compounder")
        self.assertEqual(pltr_ps["regime"], "ps")
        self.assertEqual(pltr_ps["sliderBounds"]["exitPeMin"], 0.3)
        self.assertEqual(pltr_ps["sliderBounds"]["exitPeMax"], 25.0)
        self.assertEqual(pltr_ps["sliderBounds"]["exitPeStep"], 0.1)

    def test_expectation_model_12_stock_review_regression(self):
        # Tier 1: direction reversals (MU, RIVN, 8306.T)
        mu = wf.compute_expectation_model({
            "symbol": "MU", "sector": "Technology", "industry": "Semiconductors",
            "trailingPE": 10.2, "forwardPE": 4.3, "trailingEps": 74.33, "forwardEps": 176.0,
            "revenueGrowth": 2.56, "earningsGrowth0y": 1.32, "earningsGrowth1y": 0.16,
            "grossMargins": 0.86, "profitMargins": 0.638, "returnOnEquity": 0.88,
            "marketCap": 760e9, "totalRevenue": 133.2e9, "totalDebt": 5.2e9, "totalCash": 43.4e9,
        })
        self.assertIn("peak_cycle", mu["warningFlags"])
        self.assertGreater(mu["peakNormalizedPE"], 20.0)
        mu_ps = wf.compute_expectation_model({
            "symbol": "MU", "sector": "Technology", "industry": "Semiconductors",
            "trailingPE": 10.2, "forwardPE": 4.3, "trailingEps": 74.33, "forwardEps": 176.0,
            "revenueGrowth": 2.56, "earningsGrowth0y": 1.32, "earningsGrowth1y": 0.16,
            "grossMargins": 0.86, "profitMargins": 0.638, "returnOnEquity": 0.88,
            "marketCap": 760e9, "totalRevenue": 133.2e9, "totalDebt": 5.2e9, "totalCash": 43.4e9,
        }, overrides={"regime": "ps"})
        self.assertLess(mu_ps["scenarios"]["base"]["impliedIrr5y"], 0.0)

        rivn_f = {
            "symbol": "RIVN", "sector": "Consumer Cyclical", "industry": "Auto Manufacturers",
            "trailingPE": None, "forwardPE": None, "revenueGrowth": 0.27,
            "grossMargins": 0.0917, "operatingMargins": -0.42, "profitMargins": -0.458,
            "marketCap": 17.5e9, "totalRevenue": 6.48e9, "totalDebt": 5.0e9, "totalCash": 5.2e9, "freeCashflow": -4.19e9,
        }
        rivn = wf.compute_expectation_model(rivn_f)
        self.assertEqual(rivn["valuationBasis"], "ps")
        self.assertLess(rivn["autoExitPE"], 1.0)
        self.assertLess(rivn["scenarios"]["base"]["impliedIrr5y"], 0.0)
        self.assertIn("negative_fcf_burn", rivn["warningFlags"])
        rivn_dil = wf.compute_expectation_model(rivn_f, overrides={"dilution": 0.09})
        self.assertLess(rivn_dil["scenarios"]["base"]["impliedIrr5y"], -0.10)

        mufg = wf.compute_expectation_model({
            "symbol": "8306.T", "quoteCurrency": "JPY", "sector": "Financial Services", "industry": "Banks",
            "trailingPE": 12.5, "forwardPE": 11.8, "revenueGrowth": 0.12, "earningsGrowth1y": 0.08,
            "returnOnEquity": 0.113, "payoutRatio": 0.408, "dividendYield": 0.0327, "marketCap": 22e12,
        })
        self.assertEqual(mufg["regime"], "financial")
        self.assertGreaterEqual(mufg["fairExitPE"], 12.0)
        self.assertGreaterEqual(mufg["scenarios"]["base"]["impliedIrr5y"], 0.09)

        # Tier 2: Non-GAAP traps, leverage, thin margins (SNAP, ORCL, RKLB, SNOW, TSLA)
        snap = wf.compute_expectation_model({
            "symbol": "SNAP", "sector": "Communication Services", "industry": "Internet Content",
            "trailingPE": None, "forwardPE": 6.9, "revenueGrowth": 0.11,
            "grossMargins": 0.53, "operatingMargins": 0.0015, "profitMargins": -0.023,
            "marketCap": 9.2e9, "totalRevenue": 6.57e9, "totalDebt": 3.6e9, "totalCash": 2.1e9, "freeCashflow": 0.2e9,
        })
        self.assertEqual(snap["valuationBasis"], "ps")
        self.assertIn("non_gaap_trap", snap["warningFlags"])
        self.assertLess(snap["scenarios"]["base"]["impliedIrr5y"], 0.13)

        orcl = wf.compute_expectation_model({
            "symbol": "ORCL", "sector": "Technology", "industry": "Software",
            "trailingPE": 15.2, "forwardPE": 12.5, "trailingEps": 6.38, "forwardEps": 7.8,
            "revenueGrowth": 0.16, "earningsGrowth1y": 0.18, "grossMargins": 0.64, "profitMargins": 0.24,
            "returnOnEquity": 0.41, "dividendYield": 0.0206, "marketCap": 303e9, "totalRevenue": 65e9,
            "totalDebt": 169.1e9, "totalCash": 37.1e9, "freeCashflow": -28.7e9,
        })
        self.assertGreater(orcl["evRatio"], 1.35)
        self.assertGreater(orcl["currentPE"], 20.0)
        self.assertIn("high_leverage", orcl["warningFlags"])
        self.assertIn("negative_fcf_burn", orcl["warningFlags"])
        self.assertGreater(orcl["yearsPricedIn"], 1.5)
        self.assertLess(orcl["scenarios"]["base"]["impliedIrr5y"], 0.12)

        rklb = wf.compute_expectation_model({
            "symbol": "RKLB", "sector": "Industrials", "industry": "Aerospace",
            "trailingPE": None, "forwardPE": 780.1, "revenueGrowth": 0.73,
            "grossMargins": 0.31, "operatingMargins": -0.25, "profitMargins": -0.28,
            "marketCap": 38.5e9, "totalRevenue": 0.97e9, "totalDebt": 0.4e9, "totalCash": 4.85e9, "freeCashflow": -0.15e9,
        })
        self.assertEqual(rklb["valuationBasis"], "ps")
        self.assertLess(rklb["evRatio"], 0.92)
        self.assertGreater(rklb["scenarios"]["base"]["impliedIrr5y"], -0.25)

        snow_f = {
            "symbol": "SNOW", "sector": "Technology", "industry": "Software",
            "trailingPE": None, "forwardPE": 84.1, "revenueGrowth": 0.36,
            "grossMargins": 0.68, "operatingMargins": -0.18, "profitMargins": -0.172,
            "marketCap": 98e9, "totalRevenue": 6.0e9, "totalDebt": 2.3e9, "totalCash": 4.6e9, "freeCashflow": 1.38e9,
        }
        snow = wf.compute_expectation_model(snow_f)
        self.assertEqual(snow["valuationBasis"], "ps")
        self.assertTrue(3.0 <= snow["yearsPricedIn"] <= 6.0)
        snow_dil = wf.compute_expectation_model(snow_f, overrides={"dilution": 0.0385})
        self.assertTrue(-0.08 <= snow_dil["scenarios"]["base"]["impliedIrr5y"] <= 0.05)

        # Tier 3: CapEx ordering (2330.TW < NVDA < PLTR)
        nvda = wf.compute_expectation_model({
            "symbol": "NVDA", "sector": "Technology", "industry": "Semiconductors",
            "trailingPE": 13.7, "forwardPE": 9.5, "trailingEps": 9.31, "forwardEps": 13.4,
            "revenueGrowth": 1.03, "earningsGrowth0y": 1.02, "earningsGrowth1y": 0.45,
            "grossMargins": 0.749, "profitMargins": 0.55, "returnOnEquity": 1.17, "dividendYield": 0.0078,
            "marketCap": 3070e9, "totalRevenue": 200e9, "totalDebt": 10e9, "totalCash": 45e9, "freeCashflow": 100e9,
        })
        tsmc = wf.compute_expectation_model({
            "symbol": "2330.TW", "quoteCurrency": "TWD", "sector": "Technology", "industry": "Semiconductors",
            "trailingPE": 20.6, "forwardPE": 15.5, "trailingEps": 97.5, "forwardEps": 130.0,
            "revenueGrowth": 0.509, "earningsGrowth1y": 0.28, "grossMargins": 0.57, "profitMargins": 0.45,
            "returnOnEquity": 0.35, "dividendYield": 0.0132,
            "marketCap": 52e12, "totalRevenue": 4.92e12, "totalDebt": 1.0e12, "totalCash": 2.1e12, "freeCashflow": 1.04e12,
        })
        pltr_f = {
            "symbol": "PLTR", "sector": "Technology", "industry": "Software",
            "trailingPE": 124.0, "forwardPE": 70.1, "trailingEps": 1.45, "forwardEps": 2.57,
            "revenueGrowth": 0.96, "earningsGrowth0y": 1.28, "earningsGrowth1y": 0.50,
            "grossMargins": 0.847, "profitMargins": 0.503, "returnOnEquity": 0.409,
            "marketCap": 433e9, "totalRevenue": 7.28e9, "totalDebt": 0.22e9, "totalCash": 10.6e9, "freeCashflow": 3.2e9,
        }
        pltr_pe = wf.compute_expectation_model(pltr_f)
        pltr_ps = wf.compute_expectation_model(pltr_f, overrides={"regime": "ps"})
        self.assertLess(tsmc["fairExitPE"], nvda["fairExitPE"])
        self.assertLessEqual(nvda["fairExitPE"], pltr_pe["fairExitPE"])

        # Tier 4: Dual-basis coupling on PLTR
        self.assertEqual(pltr_pe["steadyNetMargin"], pltr_ps["steadyNetMargin"])
        self.assertEqual(pltr_ps["coupledExitEVS"], round(pltr_ps["coupledExitPE"] * pltr_ps["steadyNetMargin"], 1))
        self.assertLessEqual(abs(pltr_pe["yearsPricedIn"] - pltr_ps["yearsPricedIn"]), 0.5)
        self.assertLessEqual(abs(pltr_pe["scenarios"]["base"]["impliedIrr5y"] - pltr_ps["scenarios"]["base"]["impliedIrr5y"]), 0.04)

    def test_server_normalize_dividend_yield_guards_yfinance_percentage_bug(self):
        import server
        self.assertEqual(server._normalize_dividend_yield(0.0327), 0.0327)
        self.assertEqual(server._normalize_dividend_yield(3.27, trailing_dy=0.0325), 0.0325)
        self.assertEqual(server._normalize_dividend_yield(3.27), 0.0327)
        self.assertEqual(server._normalize_dividend_yield(None, div_rate=100.0, price=3058.0), 0.0327)
        self.assertIsNone(server._normalize_dividend_yield(-0.02))


if __name__ == "__main__":
    unittest.main(verbosity=2)
