#!/usr/bin/env python3
"""
Watchlist Financials LLM Backend Module — pure domain logic, 4-market
full-text filing adapters, OpenAI-compatible ``urllib`` client, and a
period-bound thread-safe in-memory cache.

Zero external Python dependencies (stdlib only).  Clean-architecture layout:

* Pure domain functions (no network, no I/O): symbol/market normalisation,
  ``base_url`` SSRF/scheme validation, HTML-to-plain-text extraction,
  fiscal-period derivation, prompt assembly, structured-output parsing.
* Outer-layer adapters (injectable for tests): SEC EDGAR (US), MOPS
  (TW/TWO) and TDnet (JP) filing fetchers, plus the OpenAI-compatible
  chat-completions client.
* Use-case entrypoints: :func:`test_llm_connection`, :func:`list_llm_models`
  and :func:`build_watchlist_financials_summary`, which compose the adapters
  with the period-bound in-memory cache and numbers-only/stale degradation.

Security invariants (D-02): the API key is held only in memory for the
duration of a single request, forwarded only in the outbound
``Authorization: Bearer`` header, never logged, never written to disk,
never used as a cache key, and scrubbed from every error string.
"""

from __future__ import annotations

import copy
import html
import json
import math
import re
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from html.parser import HTMLParser
from typing import Any, Callable

# ──────────────────────────────────────────────────────────────────────────────
# Constants & budgets (D-01, D-03, D-06, D-17, D-19)
# ──────────────────────────────────────────────────────────────────────────────

DEFAULT_LLM_BASE_URL = "https://api.openai.com/v1"
DEFAULT_LLM_MODEL = "gpt-4o-mini"
FILING_FETCH_TIMEOUT_SEC = 10.0
LLM_SUMMARY_TIMEOUT_SEC = 90.0
LLM_TEST_TIMEOUT_SEC = 12.0
LLM_MODELS_TIMEOUT_SEC = 12.0
MAX_SUMMARY_CACHE_ENTRIES = 256
ALLOWED_LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
SUPPORTED_SUMMARY_LANGS = {"zh-Hant", "en", "ja", "zh-Hans"}
SUMMARY_SCHEMA_VERSION = "v3"
EXPECTATION_TIERS = ("neutral", "unavailable")
REQUIRED_SECTIONS = ("marketExpectation", "moatAndCapital", "qualityAndRisks", "nextQuarterKpis")

REVERSE_DCF_HORIZON_YEARS = 10
REVERSE_DCF_RISK_FREE_RATE = 0.042
REVERSE_DCF_EQUITY_RISK_PREMIUM = 0.05
REVERSE_DCF_DEFAULT_DISCOUNT_RATE = 0.095
REVERSE_DCF_MIN_DISCOUNT_RATE = 0.075
REVERSE_DCF_MAX_DISCOUNT_RATE = 0.14
REVERSE_DCF_TERMINAL_GROWTH = 0.025

EXPECTATION_MODEL_HORIZON_YEARS = 5
EXPECTATION_MODEL_DEFAULT_GROWTH = 0.075
EXPECTATION_MODEL_MIN_GROWTH = 0.01
EXPECTATION_MODEL_MAX_GROWTH = 0.35
EXPECTATION_MODEL_MAX_PS_GROWTH = 0.36
EXPECTATION_MODEL_EXIT_PE_GROWTH_CAP = 0.26
EXPECTATION_MODEL_MIN_EXIT_PE = 8.0
EXPECTATION_MODEL_MAX_EXIT_PE = 28.0
EXPECTATION_MODEL_NON_US_PE_MULTIPLIER = 1.0
EXPECTATION_MODEL_TARGET_IRR = 0.10
EXPECTATION_MODEL_NA_MULTIPLE_RATIO = 4.0
EXPECTATION_MODEL_NA_MIN_IRR = -0.25

# 4-regime parameter table: (w_near, g0)
EXPECTATION_REGIME_WEIGHTS: dict[str, tuple[float, float]] = {
    "compounder": (0.50, 0.075),
    "turnaround": (0.45, 0.065),
    "financial":  (0.35, 0.055),
    "cyclical":   (0.25, 0.050),
}

EXPECTATION_SLIDER_BOUNDS_PE: dict[str, float] = {
    "growthMin": 0.0,
    "growthMax": 0.55,
    "growthStep": 0.01,
    "exitPeMin": 6.0,
    "exitPeMax": 40.0,
    "exitPeStep": 0.1,
    "dilutionMin": -0.05,
    "dilutionMax": 0.15,
    "dilutionStep": 0.005,
}
EXPECTATION_SLIDER_BOUNDS_PS: dict[str, float] = {
    "growthMin": 0.0,
    "growthMax": 0.55,
    "growthStep": 0.01,
    "exitPeMin": 0.3,
    "exitPeMax": 25.0,
    "exitPeStep": 0.1,
    "dilutionMin": -0.05,
    "dilutionMax": 0.15,
    "dilutionStep": 0.005,
}

_NON_US_SYMBOL_SUFFIXES: tuple[str, ...] = (
    ".TW", ".TWO", ".T", ".HK", ".SS", ".SZ",
    ".KS", ".KQ", ".L", ".DE", ".PA", ".TO", ".AX", ".SI",
)

_LIST_SECTIONS = REQUIRED_SECTIONS[1:]

# Multilingual aliases accepted for marketExpectation.tier (D-03). Keys are
# normalised with strip().lower() before lookup; canonical tier names map to
# themselves.
_EXPECTATION_TIER_ALIASES: dict[str, str] = {
    "high": "high",
    "elevated": "high",
    "optimistic": "high",
    "demanding": "high",
    "高": "high",
    "高門檻": "high",
    "高預期": "high",
    "高预期": "high",
    "偏樂觀": "high",
    "偏乐观": "high",
    "高い": "high",
    "moderate": "moderate",
    "neutral": "moderate",
    "balanced": "moderate",
    "fair": "moderate",
    "mid": "moderate",
    "medium": "moderate",
    "中": "moderate",
    "中門檻": "moderate",
    "中性": "moderate",
    "中性預期": "moderate",
    "中性预期": "moderate",
    "中立": "moderate",
    "low": "low",
    "conservative": "low",
    "depressed": "low",
    "modest": "low",
    "低": "low",
    "低門檻": "low",
    "低預期": "low",
    "低预期": "low",
    "偏保守": "low",
    "低い": "low",
    "unavailable": "unavailable",
    "n/a": "unavailable",
    "na": "unavailable",
    "none": "unavailable",
    "unknown": "unavailable",
    "multiples": "unavailable",
    "不可用": "unavailable",
    "無資料": "unavailable",
    "无资料": "unavailable",
    "无数据": "unavailable",
    "改以倍數解讀": "unavailable",
    "改以倍数解读": "unavailable",
}

_NO_DATA_TEXT: dict[str, str] = {
    "zh-Hant": "無資料",
    # Aligned with site/public/locales/zh-Hans.json watchlistFinancials.noData (07-REVIEWS R1(a)).
    "zh-Hans": "无数据",
    "en": "No data",
    "ja": "データなし",
}

_LANG_ALIASES: dict[str, str] = {
    "zh-hant": "zh-Hant",
    "zh-tw": "zh-Hant",
    "zh_hant": "zh-Hant",
    "zh-hant-tw": "zh-Hant",
    "zh-hans": "zh-Hans",
    "zh-cn": "zh-Hans",
    "zh_hans": "zh-Hans",
    "en": "en",
    "en-us": "en",
    "en-gb": "en",
    "ja": "ja",
    "ja-jp": "ja",
}

_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
# SEC EDGAR requires a declared User-Agent identifying the client.
_SEC_USER_AGENT = "InvestmentDecisionPlatform/1.0 (personal local use; contact: local@localhost)"


def _normalize_lang(lang: str | None) -> str:
    """Canonicalise a UI locale; unknown/empty values fall back to zh-Hant (D-12)."""
    raw = (lang or "").strip()
    if raw in SUPPORTED_SUMMARY_LANGS:
        return raw
    return _LANG_ALIASES.get(raw.lower(), "zh-Hant")


def _scrub_secret(text: str, api_key: str) -> str:
    """Remove every occurrence of ``api_key`` from an error/message string (D-02)."""
    if api_key and text:
        return text.replace(api_key, "[redacted]")
    return text


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


# ──────────────────────────────────────────────────────────────────────────────
# Exceptions
# ──────────────────────────────────────────────────────────────────────────────


def _classify_status(status_code: int | None) -> str:
    if status_code in (401, 403):
        return "authentication_failed"
    if status_code == 404:
        return "model_or_endpoint_not_found"
    if status_code == 429:
        return "rate_limited"
    if status_code == 400:
        return "invalid_request"
    if status_code == 504:
        return "timeout"
    if status_code is not None and status_code >= 500:
        return "upstream_server_error"
    if status_code is not None and status_code >= 400:
        return "upstream_http_error"
    return "upstream_error"


class LLMUpstreamError(Exception):
    """An OpenAI-compatible upstream call failed.

    ``status_code`` is the HTTP status when the provider answered (or a
    synthetic 502/504 for network/timeout failures); ``error_type`` is a
    stable machine-readable classification for the frontend.
    """

    def __init__(
        self,
        message: str = "",
        status_code: int | None = None,
        error_type: str | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.error_type = error_type or _classify_status(status_code)


# ──────────────────────────────────────────────────────────────────────────────
# Pure domain functions (zero network calls, zero I/O)
# ──────────────────────────────────────────────────────────────────────────────


def infer_financials_market(symbol_norm: str) -> str:
    """Infer market from a normalised symbol: .TWO→TWO, .TW→TW, .T→JP, else US."""
    if symbol_norm.endswith(".TWO"):
        return "TWO"
    if symbol_norm.endswith(".TW"):
        return "TW"
    if symbol_norm.endswith(".T"):
        return "JP"
    return "US"


def normalize_financials_symbol(symbol: str) -> tuple[str, str]:
    """NFKC-normalise + uppercase ``symbol`` and infer its market (D-08)."""
    norm = unicodedata.normalize("NFKC", symbol or "").strip().upper()
    norm = re.sub(r"\s+", "", norm)
    return norm, infer_financials_market(norm)


def validate_llm_base_url(base_url: str) -> str:
    """Validate an LLM ``base_url`` and return it without a trailing slash (D-02).

    Allows ``https://`` for any host, or ``http://`` only for
    localhost / 127.0.0.1 / [::1].  Rejects empty values, embedded
    credentials, non-HTTP(S) schemes (``file://``, ``ftp://``,
    ``javascript:``, …) and host-less URLs with a clear ``ValueError``.
    """
    raw = (base_url or "").strip()
    if not raw:
        raise ValueError("base_url is required")
    try:
        parsed = urllib.parse.urlparse(raw)
    except Exception as exc:  # pragma: no cover - urlparse is very forgiving
        raise ValueError(f"base_url is not a valid URL: {raw!r}") from exc

    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise ValueError(
            f"base_url scheme must be https (or http for localhost), got: {scheme or 'missing'}"
        )
    if parsed.username or parsed.password:
        raise ValueError("base_url must not contain embedded credentials")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise ValueError("base_url must include a host")
    if scheme == "http" and host not in ALLOWED_LOCAL_HOSTS:
        raise ValueError("base_url must use https:// except for localhost endpoints")
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError(f"base_url has an invalid port: {raw!r}") from exc

    netloc_host = f"[{host}]" if ":" in host else host
    netloc = f"{netloc_host}:{port}" if port else netloc_host
    path = parsed.path.rstrip("/")
    return f"{scheme}://{netloc}{path}"


_BLOCK_TAGS = frozenset({
    "p", "div", "section", "article", "header", "footer", "main", "li", "ul",
    "ol", "tr", "table", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote",
    "pre", "figure", "figcaption", "br", "hr",
})
_SKIP_TAGS = frozenset({"script", "style", "noscript"})


class _PlainTextHTMLParser(HTMLParser):
    """Collect visible text, dropping script/style blocks, keeping paragraph breaks."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self._skip_depth = 0

    def handle_starttag(self, tag: str, attrs: list) -> None:
        tag = tag.lower()
        if tag in _SKIP_TAGS:
            self._skip_depth += 1
            return
        if self._skip_depth == 0 and tag in _BLOCK_TAGS:
            self.parts.append("\n\n" if tag == "br" else "\n")

    def handle_startendtag(self, tag: str, attrs: list) -> None:
        if self._skip_depth == 0 and tag.lower() in _BLOCK_TAGS:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag in _SKIP_TAGS:
            if self._skip_depth > 0:
                self._skip_depth -= 1
            return
        if self._skip_depth == 0 and tag in _BLOCK_TAGS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if self._skip_depth == 0:
            self.parts.append(data)


def strip_html_to_plain_text(raw_html: str) -> str:
    """Strip HTML to plain text: drop script/style, unescape entities,
    collapse excess whitespace while preserving paragraph breaks.

    No keyword filtering or section truncation is applied (D-06: the full
    filing text is fed to the LLM).
    """
    if not raw_html:
        return ""
    parser = _PlainTextHTMLParser()
    try:
        parser.feed(raw_html)
        parser.close()
    except Exception:
        # HTMLParser is forgiving; fall back to a regex strip if it ever fails.
        text = re.sub(r"<[^>]+>", " ", raw_html)
        return re.sub(r"\s+", " ", html.unescape(text)).strip()
    text = html.unescape("".join(parser.parts))
    text = re.sub(r"[ \t\f\v\u00a0]+", " ", text)
    lines = [re.sub(r"\s+", " ", line).strip() for line in text.splitlines()]
    paragraphs = [line for line in lines if line]
    return "\n".join(paragraphs)


def derive_fiscal_period(fundamentals: dict | None, filing: dict | None) -> str:
    """Derive the canonical fiscal-period string used as the cache key (D-09, D-17).

    Preference order: the filing's reported ``fiscalPeriod`` (or a
    ``form filingDate`` pair), then fundamentals ``fiscalPeriod``, then a
    deterministic ``TTM (YYYY-MM)`` fallback so the key is always stable.
    """
    if isinstance(filing, dict):
        fp = str(filing.get("fiscalPeriod") or "").strip()
        if fp:
            return fp
        form = str(filing.get("form") or "").strip()
        fdate = str(filing.get("filingDate") or "").strip()
        if form and fdate:
            return f"{form} {fdate}"
    if isinstance(fundamentals, dict):
        for key in ("fiscalPeriod", "fiscal_period", "period"):
            value = str(fundamentals.get(key) or "").strip()
            if value:
                return value
    now = datetime.now(timezone.utc)
    return f"TTM ({now.strftime('%Y-%m')})"


def _format_fundamentals(fundamentals: dict) -> str:
    try:
        return json.dumps(fundamentals or {}, ensure_ascii=False, sort_keys=True, default=str)
    except (TypeError, ValueError):
        return str(fundamentals or {})


def _finite_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        fv = float(value)
    except (TypeError, ValueError):
        return None
    return fv if math.isfinite(fv) else None


def _positive_float(value: Any) -> float | None:
    fv = _finite_float(value)
    return fv if fv is not None and fv > 0.0 else None


def _discount_rate_from_beta(beta: float | None) -> tuple[float, str]:
    if beta is not None:
        raw_ke = REVERSE_DCF_RISK_FREE_RATE + beta * REVERSE_DCF_EQUITY_RISK_PREMIUM
        clamped = max(REVERSE_DCF_MIN_DISCOUNT_RATE, min(REVERSE_DCF_MAX_DISCOUNT_RATE, raw_ke))
        return clamped, "capm_beta"
    return REVERSE_DCF_DEFAULT_DISCOUNT_RATE, "default"


def _pv_fcfe_10y_gordon(fcf: float, growth: float, discount_rate: float, terminal_growth: float) -> float:
    pv = 0.0
    for year in range(1, REVERSE_DCF_HORIZON_YEARS + 1):
        pv += fcf * ((1.0 + growth) ** year) / ((1.0 + discount_rate) ** year)
    fcf_10 = fcf * ((1.0 + growth) ** REVERSE_DCF_HORIZON_YEARS)
    terminal_value = fcf_10 * (1.0 + terminal_growth) / (discount_rate - terminal_growth)
    return pv + terminal_value / ((1.0 + discount_rate) ** REVERSE_DCF_HORIZON_YEARS)


def compute_reverse_dcf(fundamentals: dict | None) -> dict[str, Any]:
    """Solve market-implied 10-year Levered FCF CAGR via a 2-stage Gordon Growth FCFE DCF.

    Pure stdlib function (zero network/IO). Equates the 10-year discounted
    FCFE stream + terminal value (g_inf = 2.5%) to Market Cap using 60-step
    bisection on [-0.30, +1.00]. Never fabricates values when inputs are
    missing or FCF is non-positive.
    """
    f = fundamentals if isinstance(fundamentals, dict) else {}
    market_cap = _positive_float(f.get("marketCap"))
    if market_cap is None:
        price = _positive_float(f.get("currentPrice"))
        shares = _positive_float(f.get("sharesOutstanding"))
        if price is not None and shares is not None:
            market_cap = price * shares

    fcf = _finite_float(f.get("freeCashflow"))
    beta = _positive_float(f.get("beta"))
    total_revenue = _positive_float(f.get("totalRevenue"))
    currency_raw = f.get("currency")
    currency = str(currency_raw).strip() if isinstance(currency_raw, str) and currency_raw.strip() else None
    quote_ccy_raw = f.get("quoteCurrency")
    fin_ccy_raw = f.get("financialCurrency")
    quote_ccy = str(quote_ccy_raw).strip() if isinstance(quote_ccy_raw, str) and quote_ccy_raw.strip() else None
    fin_ccy = str(fin_ccy_raw).strip() if isinstance(fin_ccy_raw, str) and fin_ccy_raw.strip() else None
    currency_mismatch = bool(quote_ccy and fin_ccy and quote_ccy.upper() != fin_ccy.upper())

    r, r_source = _discount_rate_from_beta(beta)
    g_term = REVERSE_DCF_TERMINAL_GROWTH

    fcf_yield = None if currency_mismatch else (round(fcf / market_cap, 4) if (fcf is not None and market_cap is not None) else None)
    fcf_margin = round(fcf / total_revenue, 4) if (fcf is not None and total_revenue is not None) else None

    base: dict[str, Any] = {
        "available": False,
        "reason": None,
        "method": "fcfe_10y_gordon",
        "horizonYears": REVERSE_DCF_HORIZON_YEARS,
        "discountRate": round(r, 4),
        "discountRateSource": r_source,
        "terminalGrowth": g_term,
        "marketCap": round(market_cap, 2) if market_cap is not None else None,
        "freeCashflow": round(fcf, 2) if fcf is not None else None,
        "fcfYield": fcf_yield,
        "fcfMargin": fcf_margin,
        "impliedGrowth10y": None,
        "currency": currency,
    }

    if currency_mismatch or market_cap is None or fcf is None:
        base["reason"] = "missing_inputs"
        return base
    if fcf <= 0.0:
        base["reason"] = "non_positive_fcf"
        return base

    lo, hi = -0.30, 1.00
    pv_lo = _pv_fcfe_10y_gordon(fcf, lo, r, g_term)
    pv_hi = _pv_fcfe_10y_gordon(fcf, hi, r, g_term)
    if market_cap < pv_lo or market_cap > pv_hi:
        base["reason"] = "out_of_range"
        return base

    for _ in range(60):
        mid = 0.5 * (lo + hi)
        if _pv_fcfe_10y_gordon(fcf, mid, r, g_term) < market_cap:
            lo = mid
        else:
            hi = mid

    g_star = 0.5 * (lo + hi)
    base["available"] = True
    base["impliedGrowth10y"] = round(g_star, 4)
    return base


def _clamp(value: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, value))


def _soft_cap(x: float, lo: float = -0.15, hi: float = 0.45, scale: float = 0.15) -> float:
    """Smoothly saturate values outside [lo, hi] while staying strictly monotonic."""
    if x > hi:
        return hi + scale * math.tanh((x - hi) / scale)
    if x < lo:
        return lo + scale * math.tanh((x - lo) / scale)
    return x


def _is_non_us_listed(fundamentals: dict[str, Any]) -> bool:
    """Return True for non-US exchange listings; US-listed ADRs remain False."""
    sym = str(fundamentals.get("yahooSymbol") or fundamentals.get("symbol") or "").strip().upper()
    if sym.endswith(_NON_US_SYMBOL_SUFFIXES):
        return True
    quote_ccy = str(fundamentals.get("quoteCurrency") or "").strip().upper()
    if quote_ccy and quote_ccy != "USD":
        return True
    return False


def _is_peak_cycle(
    forward_pe: float | None,
    trend_0y: float | None,
    trend_1y: float | None,
    sector: str = "",
    profit_margins: float | None = None,
    rev_growth: float | None = None,
) -> bool:
    """Detect cyclical peak earnings (compressed forward P/E after sharp earnings surge)."""
    if (
        forward_pe is not None
        and forward_pe < 8.0
        and trend_0y is not None
        and trend_1y is not None
        and trend_0y > 0.80
        and trend_1y < 0.35 * trend_0y
    ):
        return True
    return bool(
        sector != "Financial Services"
        and forward_pe is not None
        and forward_pe < 6.0
        and profit_margins is not None
        and profit_margins > 0.45
        and rev_growth is not None
        and rev_growth > 1.0
    )


def _classify_expectation_regime(
    fundamentals: dict[str, Any],
    trailing_pe: float | None,
    forward_pe: float | None,
    rev_growth: float | None,
    roe: float | None,
    profit_margins: float | None,
    trend_0y: float | None,
    trend_1y: float | None,
    effective_pe: float | None = None,
) -> str:
    """Classify ticker into one of 4 valuation regimes: financial, cyclical, turnaround, compounder."""
    sector = str(fundamentals.get("sector") or "").strip()
    industry = str(fundamentals.get("industry") or "").strip()
    if sector == "Financial Services":
        return "financial"
    pe_ref = effective_pe if effective_pe is not None else (trailing_pe if trailing_pe is not None else forward_pe)
    is_peak_cycle = _is_peak_cycle(forward_pe, trend_0y, trend_1y, sector, profit_margins, rev_growth)
    is_trad_auto = ("Auto" in industry) and (pe_ref is None or pe_ref < 25.0)
    if sector in ("Energy", "Basic Materials") or is_trad_auto or is_peak_cycle:
        return "cyclical"
    if (
        trailing_pe is None
        or (roe is not None and roe <= 0.0)
        or (profit_margins is not None and profit_margins <= 0.0)
    ):
        return "turnaround"
    return "compounder"


def _scenario_metrics(
    current_multiple: float,
    base_eps: float | None,
    current_price: float | None,
    growth: float,
    exit_multiple: float,
    horizon: int,
    *,
    dilution: float = 0.0,
    dividend_yield: float = 0.0,
) -> dict[str, Any]:
    g_eff = (1.0 + growth) * (1.0 - dilution) - 1.0
    growth_factor = (1.0 + g_eff) ** horizon
    multiple_ratio = exit_multiple / current_multiple
    price_ratio = multiple_ratio * growth_factor
    multiple_contrib = (multiple_ratio ** (1.0 / horizon)) - 1.0 if multiple_ratio > 0.0 else None
    price_irr = (price_ratio ** (1.0 / horizon)) - 1.0 if price_ratio > 0.0 else None
    total_irr = (price_irr + dividend_yield) if price_irr is not None else None
    eps_horizon = round(base_eps * growth_factor, 2) if base_eps is not None else None
    target_price = round(current_price * price_ratio, 2) if current_price is not None else None
    r_g = round(g_eff, 4) + 0.0
    r_m = (round(multiple_contrib, 4) + 0.0) if multiple_contrib is not None and math.isfinite(multiple_contrib) else None
    r_d = round(dividend_yield, 4) + 0.0
    irr_val = (round(total_irr, 4) + 0.0) if total_irr is not None and math.isfinite(total_irr) else None
    return {
        "growth": round(growth, 4) + 0.0,
        "effectiveGrowth": r_g,
        "exitPE": round(exit_multiple, 2),
        "eps5y": eps_horizon,
        "targetPrice": target_price,
        "growthContribution": r_g,
        "multipleContribution": r_m,
        "dividendContribution": r_d,
        "impliedIrr5y": irr_val,
    }


def _compute_steady_net_margin(
    *,
    eff_op_regime: str,
    gross_m: float | None,
    op_m: float | None,
    profit_margins: float | None,
    fcf_margin: float | None,
    rev_growth: float | None,
    trailing_pe: float | None,
) -> float:
    """Derive a coupled steady-state net margin from gross/operating/FCF evidence."""
    if gross_m is not None:
        gm_pot = _clamp(0.025 + 0.42 * (gross_m ** 1.12), 0.035, 0.365)
    elif op_m is not None and op_m > 0.0:
        gm_pot = _clamp(op_m * 0.78, 0.04, 0.32)
    else:
        gm_pot = 0.12

    cands: list[float] = []
    if profit_margins is not None:
        cands.append(min(profit_margins, 0.38))
    if op_m is not None:
        cands.append(op_m * 0.78)
    if fcf_margin is not None:
        cands.append(fcf_margin * 0.85)
    proven_m = max(cands) if cands else None

    if eff_op_regime == "cyclical":
        return _clamp(0.70 * gm_pot + 0.30 * 0.10, 0.04, 0.25)
    if proven_m is not None and proven_m >= 0.06:
        return _clamp(0.55 * gm_pot + 0.45 * _clamp(proven_m, 0.04, 0.38), 0.035, 0.375)
    if trailing_pe is not None and trailing_pe > 0.0 and (fcf_margin is None or fcf_margin > 0.0):
        return _clamp(gm_pot, 0.04, 0.30)
    r40 = (rev_growth if rev_growth is not None else 0.10) + (
        fcf_margin if fcf_margin is not None else (op_m if op_m is not None else -0.05)
    )
    realization = _clamp(0.55 + 0.75 * r40, 0.42, 1.05)
    return _clamp(gm_pot * realization, 0.035, 0.32)


def compute_expectation_model(
    fundamentals: dict | None,
    reverse_dcf: dict | None = None,
    overrides: dict | None = None,
) -> dict[str, Any]:
    """Compute a deterministic 5-year What's-Priced-In expectation model.

    Pure stdlib function (zero network/IO, zero subjective assertions).
    - Non-financials scale equity multiples by EV/MarketCap to account for net
      debt and net cash, and include dividendYield in total annualized return.
    - Non-GAAP forwardPE distortions and thin-margin P/E explosions auto-route
      to EV/Sales while staying coupled to steady-state P/E via steadyNetMargin.
    - Financials use a dedicated Gordon P/B-ROE anchor without blanket non-US
      haircuts or EV scaling.
    - Exposes transparent warningFlags and an interactive net dilution/buyback
      rate override (default 0%).
    """
    f = fundamentals if isinstance(fundamentals, dict) else {}
    rdcf = reverse_dcf if isinstance(reverse_dcf, dict) else compute_reverse_dcf(f)
    horizon = EXPECTATION_MODEL_HORIZON_YEARS

    current_price = _positive_float(f.get("currentPrice"))
    trailing_pe = _positive_float(f.get("trailingPE"))
    forward_pe = _positive_float(f.get("forwardPE"))
    trailing_eps = _positive_float(f.get("trailingEps"))
    forward_eps = _positive_float(f.get("forwardEps"))
    rev_growth = _finite_float(f.get("revenueGrowth"))
    earn_growth = _finite_float(f.get("earningsGrowth"))
    gross_m = _positive_float(f.get("grossMargins"))
    op_m = _finite_float(f.get("operatingMargins"))
    profit_margins = _finite_float(f.get("profitMargins"))
    roe = _finite_float(f.get("returnOnEquity"))
    payout = _finite_float(f.get("payoutRatio"))
    trend_0y = _finite_float(f.get("earningsGrowth0y"))
    trend_1y = _finite_float(f.get("earningsGrowth1y"))
    sector = str(f.get("sector") or "").strip()

    quote_ccy = str(f.get("quoteCurrency") or "").strip().upper()
    fin_ccy = str(f.get("financialCurrency") or "").strip().upper()
    currency_mismatch = bool(quote_ccy and fin_ccy and quote_ccy != fin_ccy)

    shares = _positive_float(f.get("sharesOutstanding"))
    market_cap = _positive_float(f.get("marketCap"))
    if market_cap is None and not currency_mismatch and current_price is not None and shares is not None:
        market_cap = current_price * shares
    total_revenue = _positive_float(f.get("totalRevenue"))
    fcf = _finite_float(f.get("freeCashflow"))
    fcf_margin = _finite_float(rdcf.get("fcfMargin")) if isinstance(rdcf, dict) else None
    if fcf_margin is None and fcf is not None and total_revenue is not None:
        fcf_margin = fcf / total_revenue

    # Dividend yield: normalise Yahoo ratio (or percentage-points quirk > 0.25) with payout fallback.
    raw_div = _finite_float(f.get("dividendYield"))
    if raw_div is not None and raw_div >= 0.0:
        norm_div = (raw_div / 100.0) if raw_div > 0.25 else raw_div
        y_div = _clamp(norm_div, 0.0, 0.15)
        div_source = "reported" if y_div > 0.0 else "none"
    elif payout is not None and 0.0 < payout <= 1.2 and trailing_pe is not None and trailing_pe > 0.0:
        y_div = _clamp(payout / trailing_pe, 0.0, 0.12)
        div_source = "payout_implied"
    else:
        y_div = 0.0
        div_source = "none"

    # Determine current P/E and base EPS anchor.
    effective_pe = trailing_pe
    base_eps = trailing_eps
    pe_basis = "trailing"
    if effective_pe is None and current_price is not None and trailing_eps is not None:
        effective_pe = current_price / trailing_eps
    if effective_pe is None and forward_pe is not None:
        effective_pe = forward_pe
        base_eps = forward_eps
        pe_basis = "forward"
    elif base_eps is None and current_price is not None and effective_pe is not None:
        base_eps = current_price / effective_pe

    is_peak_cycle = _is_peak_cycle(forward_pe, trend_0y, trend_1y, sector, profit_margins, rev_growth)
    normal_regime = _classify_expectation_regime(
        f, trailing_pe, forward_pe, rev_growth, roe, profit_margins, trend_0y, trend_1y, effective_pe
    )

    # Enterprise Value / Market Cap scaling for non-financials.
    ev_ratio = 1.0
    if normal_regime != "financial" and not currency_mismatch and market_cap is not None and market_cap > 0.0:
        raw_debt = _positive_float(f.get("totalDebt"))
        raw_cash = _positive_float(f.get("totalCash"))
        raw_ev = _positive_float(f.get("enterpriseValue"))
        if raw_debt is not None or raw_cash is not None:
            ev = market_cap + (raw_debt or 0.0) - (raw_cash or 0.0)
        elif raw_ev is not None:
            ev = raw_ev
        else:
            ev = market_cap
        ev_ratio = _clamp(ev / market_cap, 0.25, 3.50)

    # Auto EV/Sales routing when earnings multiples are missing or GAAP-distorted.
    sales_possible = (
        (not currency_mismatch)
        and (normal_regime != "financial")
        and (market_cap is not None)
        and (total_revenue is not None)
    )
    gaap_unprofitable = trailing_pe is None or trailing_pe <= 0.0
    fpe_distortion = gaap_unprofitable and (
        forward_pe is None
        or forward_pe > 45.0
        or forward_pe < 12.0
        or (op_m is not None and op_m < 0.05)
    )
    thin_margin_explosion = bool(
        trailing_pe is not None
        and trailing_pe > 80.0
        and profit_margins is not None
        and profit_margins < 0.05
    )
    auto_ps = sales_possible and (
        effective_pe is None
        or effective_pe <= 0.0
        or fpe_distortion
        or thin_margin_explosion
    )
    auto_regime = "ps" if auto_ps else normal_regime

    ov = overrides if isinstance(overrides, dict) else {}
    ov_regime = ov.get("regime")
    if ov_regime == "ps":
        regime = "ps" if sales_possible else auto_regime
    elif isinstance(ov_regime, str) and ov_regime in EXPECTATION_REGIME_WEIGHTS:
        regime = ov_regime
    else:
        regime = auto_regime

    use_ps = (regime == "ps") and sales_possible
    eff_op_regime = normal_regime if use_ps else regime
    ev_ratio_active = 1.0 if eff_op_regime == "financial" else ev_ratio

    steady_nm = _compute_steady_net_margin(
        eff_op_regime=eff_op_regime,
        gross_m=gross_m,
        op_m=op_m,
        profit_margins=profit_margins,
        fcf_margin=fcf_margin,
        rev_growth=rev_growth,
        trailing_pe=trailing_pe,
    )
    steady_nm_out = round(steady_nm, 4) + 0.0

    # Reference 5Y growth yardstick (strictly monotonic, smooth soft-cap).
    w_near, g0 = EXPECTATION_REGIME_WEIGHTS[eff_op_regime]
    sigs: list[tuple[float, float]] = []
    pe_growth_source = "default"
    if trend_1y is not None:
        sigs.append((0.50, _soft_cap(trend_1y)))
        pe_growth_source = "analyst_1y"
    if trailing_eps is not None and forward_eps is not None and trailing_eps > 0.0:
        fg = (forward_eps / trailing_eps) - 1.0
        w_fg = (
            0.15
            if (rev_growth is not None and abs(fg - rev_growth) > 0.30 and (rev_growth < 0.02 or fg < -0.20))
            else 0.30
        )
        sigs.append((w_fg, _soft_cap(fg)))
        if pe_growth_source == "default":
            pe_growth_source = "forward_eps"
    if rev_growth is not None:
        sigs.append((0.20, _soft_cap(rev_growth)))
        if pe_growth_source == "default":
            pe_growth_source = "fundamentals"
    if not sigs and earn_growth is not None:
        sigs.append((0.20, _soft_cap(earn_growth)))
        pe_growth_source = "fundamentals"

    if roe is not None and roe > 0.0:
        retention = _clamp(1.0 - payout, 0.05, 0.90) if (payout is not None and 0.0 <= payout <= 1.2) else 0.65
        sgr = _clamp(roe * retention, 0.01, 0.16)
        g_anchor = 0.50 * sgr + 0.50 * g0
    else:
        g_anchor = g0

    g_near = (sum(w * v for w, v in sigs) / sum(w for w, _ in sigs)) if sigs else g_anchor

    if is_peak_cycle and eff_op_regime == "cyclical":
        if trend_1y is not None and trend_1y < 0.0:
            pe_ref_growth = max(-0.15, trend_1y)
            pe_growth_source = "peak_cycle_decay"
        else:
            pe_ref_growth = min(g_anchor, 0.05)
            pe_growth_source = "peak_cycle_anchor"
    else:
        pe_ref_growth = _clamp(w_near * g_near + (1.0 - w_near) * g_anchor, EXPECTATION_MODEL_MIN_GROWTH, EXPECTATION_MODEL_MAX_GROWTH)

    if use_ps:
        if is_peak_cycle and normal_regime == "cyclical":
            auto_base_growth = round(pe_ref_growth, 4) + 0.0
            growth_source = pe_growth_source
        else:
            g_rev_near = _soft_cap(rev_growth, -0.15, 0.45, 0.15) if rev_growth is not None else 0.12
            auto_base_growth = round(_clamp(0.55 * g_rev_near + 0.45 * 0.10, EXPECTATION_MODEL_MIN_GROWTH, EXPECTATION_MODEL_MAX_PS_GROWTH), 4) + 0.0
            growth_source = "revenue_ps" if rev_growth is not None else "default"
    else:
        auto_base_growth = round(pe_ref_growth, 4) + 0.0
        growth_source = pe_growth_source

    # Coupled steady-state exit multiple (abolish CAPM Beta H-Model & blanket non-US 0.9x).
    if eff_op_regime == "financial":
        pb = _positive_float(f.get("priceToBook"))
        if roe is not None and roe > 0.0:
            eff_roe = _clamp(roe, 0.05, 0.22)
        elif pb is not None and trailing_pe is not None and trailing_pe > 0.0:
            eff_roe = _clamp(pb / trailing_pe, 0.05, 0.22)
        else:
            eff_roe = 0.10
        fair_pb = (eff_roe - 0.025) / (0.085 - 0.025)
        fair_pe_num = round(_clamp(fair_pb / eff_roe, 8.0, 15.5), 1)
    elif eff_op_regime == "cyclical":
        fair_pe_num = round(_clamp(10.5 + 8.0 * steady_nm + 15.0 * _clamp(pe_ref_growth - 0.04, -0.04, 0.08), 8.0, 15.0), 1)
    else:
        gm_eff = gross_m if gross_m is not None else _clamp(steady_nm / 0.35, 0.15, 0.75)
        quality_pe = 12.5 + 9.5 * _clamp(gm_eff, 0.08, 0.88)
        growth_pe = 28.0 * (min(pe_ref_growth, EXPECTATION_MODEL_EXIT_PE_GROWTH_CAP) - 0.07)
        capex_pen = 0.0
        if profit_margins is not None and profit_margins > 0.08 and fcf_margin is not None:
            conv = fcf_margin / profit_margins
            if conv < 0.80:
                capex_pen = _clamp((0.80 - conv) * 4.5, 0.0, 3.8)
        pe_raw = quality_pe + growth_pe - capex_pen
        if ev_ratio_active > 1.20 and fcf is not None and fcf < 0.0:
            pe_raw *= 0.88
        pe_lo, pe_hi = (8.0, 20.0) if eff_op_regime == "turnaround" else (10.0, 28.0)
        fair_pe_num = round(_clamp(pe_raw, pe_lo, pe_hi), 1)

    fair_evs_num = round(_clamp(fair_pe_num * steady_nm, 0.3, 25.0), 1)

    # CapEx / FCF divergence & honest structural warning flags.
    capex_divergence = False
    if profit_margins is not None and profit_margins > 0.05 and fcf_margin is not None:
        if fcf_margin < profit_margins * 0.6:
            capex_divergence = True
    if (
        isinstance(rdcf, dict)
        and rdcf.get("available") is True
        and _finite_float(rdcf.get("impliedGrowth10y")) is not None
        and float(rdcf["impliedGrowth10y"]) >= 0.18
        and forward_pe is not None
        and forward_pe <= 18.0
    ):
        capex_divergence = True

    warning_flags: list[str] = []
    if is_peak_cycle:
        warning_flags.append("peak_cycle")
    if gaap_unprofitable and forward_pe is not None and forward_pe < 15.0:
        warning_flags.append("non_gaap_trap")
    if thin_margin_explosion:
        warning_flags.append("thin_margin")
    if normal_regime != "financial" and ev_ratio >= 1.20:
        warning_flags.append("high_leverage")
    if normal_regime != "financial" and fcf is not None and fcf < 0.0:
        warning_flags.append("negative_fcf_burn")

    peak_normalized_pe: float | None = None
    if is_peak_cycle and effective_pe is not None and profit_margins is not None and profit_margins > steady_nm * 1.3:
        peak_normalized_pe = round(effective_pe * ev_ratio_active * (profit_margins / steady_nm), 1)

    slider_bounds = dict(EXPECTATION_SLIDER_BOUNDS_PS if use_ps else EXPECTATION_SLIDER_BOUNDS_PE)
    fair_exit_multiple = fair_evs_num if use_ps else fair_pe_num

    if not use_ps and (effective_pe is None or effective_pe <= 0.0):
        return {
            "available": False,
            "reason": "missing_earnings_multiple",
            "modelStatus": "unavailable",
            "valuationBasis": "pe",
            "horizonYears": horizon,
            "peBasis": pe_basis,
            "currentPE": None,
            "rawCurrentPE": None,
            "forwardPE": round(forward_pe, 2) if forward_pe is not None else None,
            "currentPrice": round(current_price, 2) if current_price is not None else None,
            "baseEps": round(base_eps, 2) if base_eps is not None else None,
            "autoBaseGrowth": auto_base_growth,
            "baseGrowthSource": growth_source,
            "fairExitPE": fair_exit_multiple,
            "autoExitPE": fair_exit_multiple,
            "autoRegime": auto_regime,
            "regime": regime,
            "isPeakCycle": is_peak_cycle,
            "nonUsDiscount": False,
            "evRatio": round(ev_ratio_active, 2),
            "isEvAdjusted": False,
            "dividendYield": round(y_div, 4) + 0.0,
            "dividendYieldSource": div_source,
            "steadyNetMargin": steady_nm_out,
            "coupledExitPE": fair_pe_num,
            "coupledExitEVS": fair_evs_num,
            "autoDilution": 0.0,
            "activeDilution": 0.0,
            "yearsPricedIn": None,
            "unrecoverableMultiple": False,
            "growthContribution": None,
            "multipleContribution": None,
            "requiredGrowth10pct": None,
            "requiredScale5y": None,
            "impliedMarketCap5y": None,
            "scenarios": None,
            "capexDivergence": capex_divergence,
            "warningFlags": warning_flags,
            "peakNormalizedPE": peak_normalized_pe,
            "sliderBounds": slider_bounds,
        }

    current_multiple = (
        ((market_cap * ev_ratio_active) / total_revenue)  # type: ignore[operator]
        if use_ps
        else (effective_pe * ev_ratio_active)  # type: ignore[operator]
    )
    # Zero multiple expansion underwriting in Base case (unrounded min avoids rounding leak).
    base_exit_exact = min(fair_exit_multiple, current_multiple)
    auto_exit_multiple = round(base_exit_exact, 1)

    ov_g = _finite_float(ov.get("baseGrowth"))
    ov_exit = _finite_float(ov.get("exitPE"))
    ov_dil = _finite_float(ov.get("dilution"))

    active_growth = round(_clamp(ov_g, slider_bounds["growthMin"], slider_bounds["growthMax"]), 4) + 0.0 if ov_g is not None else auto_base_growth
    has_exit_ov = ov_exit is not None
    active_exit = round(_clamp(ov_exit, slider_bounds["exitPeMin"], slider_bounds["exitPeMax"]), 1) if has_exit_ov else auto_exit_multiple
    active_exit_exact = active_exit if has_exit_ov else base_exit_exact
    active_dilution = round(_clamp(ov_dil, slider_bounds["dilutionMin"], slider_bounds["dilutionMax"]), 4) + 0.0 if ov_dil is not None else 0.0

    g_eff = (1.0 + active_growth) * (1.0 - active_dilution) - 1.0
    if current_multiple <= active_exit_exact:
        years_priced_in: float | None = 0.0
        unrecoverable_multiple = False
    elif g_eff > 1e-4:
        years_priced_in = round(math.log(current_multiple / active_exit_exact) / math.log(1.0 + g_eff), 2)
        unrecoverable_multiple = False
    else:
        years_priced_in = None
        unrecoverable_multiple = True

    req_g_raw = (
        max(0.01, 1.0 + EXPECTATION_MODEL_TARGET_IRR - y_div)
        * ((current_multiple / active_exit_exact) ** (1.0 / horizon))
    ) / (1.0 - active_dilution) - 1.0
    req_growth_10 = (round(req_g_raw, 4) + 0.0) if math.isfinite(req_g_raw) else None
    required_scale_5y = (
        round((1.0 + req_growth_10) ** horizon, 2)
        if (req_growth_10 is not None and req_growth_10 > -0.95)
        else None
    )
    implied_mcap_5y = (
        round(market_cap * ((1.0 + active_growth) ** horizon) * (active_exit_exact / current_multiple), 2)
        if (not currency_mismatch and market_cap is not None and current_multiple > 0.0)
        else None
    )

    if current_multiple / active_exit_exact > 10.0:
        warning_flags.append("extreme_multiple")

    bear_g = _clamp(active_growth - 0.05, slider_bounds["growthMin"], slider_bounds["growthMax"])
    bull_g = _clamp(active_growth + 0.05, slider_bounds["growthMin"], slider_bounds["growthMax"])
    step_m = max(0.3, round(active_exit * 0.2, 1)) if use_ps else 3.0
    bear_m = _clamp(active_exit - step_m, slider_bounds["exitPeMin"], slider_bounds["exitPeMax"])
    bull_m = _clamp(active_exit + step_m, slider_bounds["exitPeMin"], slider_bounds["exitPeMax"])

    base_eps_active = None if use_ps else base_eps
    base_scenario = _scenario_metrics(
        current_multiple, base_eps_active, current_price, active_growth, active_exit_exact, horizon,
        dilution=active_dilution, dividend_yield=y_div,
    )
    scenarios = {
        "bear": _scenario_metrics(
            current_multiple, base_eps_active, current_price, bear_g, bear_m, horizon,
            dilution=active_dilution, dividend_yield=y_div,
        ),
        "base": base_scenario,
        "bull": _scenario_metrics(
            current_multiple, base_eps_active, current_price, bull_g, bull_m, horizon,
            dilution=active_dilution, dividend_yield=y_div,
        ),
    }

    return {
        "available": True,
        "reason": None,
        "modelStatus": "applicable",
        "valuationBasis": "ps" if use_ps else "pe",
        "horizonYears": horizon,
        "peBasis": "ps" if use_ps else pe_basis,
        "currentPE": round(current_multiple, 2),
        "rawCurrentPE": round(effective_pe, 2) if effective_pe is not None else None,
        "forwardPE": round(forward_pe, 2) if forward_pe is not None else None,
        "currentPrice": round(current_price, 2) if current_price is not None else None,
        "baseEps": round(base_eps_active, 2) if base_eps_active is not None else None,
        "autoBaseGrowth": auto_base_growth,
        "baseGrowthSource": growth_source,
        "fairExitPE": fair_exit_multiple,
        "autoExitPE": auto_exit_multiple,
        "autoRegime": auto_regime,
        "regime": regime,
        "isPeakCycle": is_peak_cycle,
        "nonUsDiscount": False,
        "evRatio": round(ev_ratio_active, 2),
        "isEvAdjusted": bool(abs(ev_ratio_active - 1.0) >= 0.05 and eff_op_regime != "financial"),
        "dividendYield": round(y_div, 4) + 0.0,
        "dividendYieldSource": div_source,
        "steadyNetMargin": steady_nm_out,
        "coupledExitPE": fair_pe_num,
        "coupledExitEVS": fair_evs_num,
        "autoDilution": 0.0,
        "activeDilution": active_dilution,
        "yearsPricedIn": years_priced_in,
        "unrecoverableMultiple": unrecoverable_multiple,
        "growthContribution": base_scenario["growthContribution"],
        "multipleContribution": base_scenario["multipleContribution"],
        "requiredGrowth10pct": req_growth_10,
        "requiredScale5y": required_scale_5y,
        "impliedMarketCap5y": implied_mcap_5y,
        "scenarios": scenarios,
        "capexDivergence": capex_divergence,
        "warningFlags": warning_flags,
        "peakNormalizedPE": peak_normalized_pe,
        "sliderBounds": slider_bounds,
    }


def build_financials_prompt(
    symbol: str,
    market: str,
    lang: str,
    fundamentals: dict,
    filing: dict | None,
    fiscal_period: str,
    reverse_dcf: dict | None = None,
    expectation_model: dict | None = None,
) -> list[dict]:
    """Assemble OpenAI chat-completions ``messages`` for the Schema v3 assertion-free summary.

    Translates deterministic valuation expectations (5Y Expectation Model +
    Reverse DCF) into neutral operational conditions (What Must Be True)
    without subjective cheap/expensive or high/low-bar assertions, while
    adapting bullet density cleanly when full filing text is unavailable.
    """
    locale = _normalize_lang(lang)
    rdcf = reverse_dcf if isinstance(reverse_dcf, dict) else compute_reverse_dcf(fundamentals)
    exp_model = (
        expectation_model
        if isinstance(expectation_model, dict)
        else compute_expectation_model(fundamentals, reverse_dcf=rdcf)
    )
    filing_text = ""
    if isinstance(filing, dict):
        filing_text = str(filing.get("text") or "").strip()
    has_filing = bool(filing_text)

    density_rule = (
        "Each of moatAndCapital, qualityAndRisks, and nextQuarterKpis must contain 2-4 concise, evidence-backed bullets of 1-2 sentences each "
        "(fact + key figure + implication for the implied growth path); state no data rather than fabricating when evidence is absent. "
        if has_filing
        else "Because full-text filing is unavailable (numbers-only mode), keep each of moatAndCapital, qualityAndRisks, and nextQuarterKpis strictly to 1-2 ultra-concise factual bullets grounded ONLY in the numeric fundamentals, or output the localized no-data string when a section has no numeric evidence. Do NOT pad or repeat the same ratio across bullets. "
    )

    system = (
        f"You are a neutral institutional equity research assistant following Michael Mauboussin's Expectations Investing discipline. Respond ONLY in the requested UI locale: {locale}. "
        "Return a strict JSON object with exactly these keys: "
        '"marketExpectation" (object with "tier" and "takeaway"), '
        '"moatAndCapital" (list of strings), '
        '"qualityAndRisks" (list of strings), '
        '"nextQuarterKpis" (list of strings). '
        "NEVER make subjective valuation assertions or label a stock as expensive, cheap, overvalued, undervalued, high-bar, or low-bar. "
        "Always set marketExpectation.tier to 'neutral' when either expectationModel.available or reverseDcf.available is true, or 'unavailable' when both are false. "
        "In marketExpectation.takeaway, write 1-2 neutral sentences translating the deterministic expectationModel (requiredGrowth10pct, requiredScale5y, valuationBasis EV/E or EV/Sales or P/E, steadyNetMargin, dividendYield, yearsPricedIn, and any warningFlags) and reverseDcf into 'what operational conditions must be true' to deliver a 10% annualized total return at current price. "
        "If expectationModel.capexDivergence is true, explicitly note the divergence between Forward PE and single-period FCF yield/Reverse DCF without judging valuation. "
        "Cite ONLY the provided financial numbers, expectationModel, Reverse DCF payload, and full filing text. "
        "If a section has no evidence in the provided material, explicitly state "
        "no data for that section rather than fabricating values; do not fabricate, "
        "do not invent numbers, dates, or events that are not present in the input. "
        "Focus ONLY on fundamentals and medium-to-long-term factors: profitability, "
        "revenue and earnings growth, margins, cash flow, balance-sheet strength and "
        "leverage, and operational drivers behind the implied expectations. "
        "Do NOT mention short-term items: no recent news, market hype or themes, "
        "share-price moves, short-term analyst ratings or price targets, or "
        "daily/weekly fluctuations. "
        + density_rule
        + "moatAndCapital lists verifiable structural strengths, ROIC/ROE, margin structure, capital allocation, and positive prior-period shifts that support the implied trajectory. "
        "qualityAndRisks lists verifiable accounting/cash-flow quality checks, CapEx intensity, leverage, FCF conversion gaps, and negative prior-period shifts that could break the implied trajectory. "
        "nextQuarterKpis lists concrete fundamental KPIs and thresholds to monitor in the next filing "
        "(revenue growth, gross margin, FCF conversion, EPS, CapEx/leverage) to falsify or confirm the base-case expectation path. "
        "Do NOT include any investment disclaimer or boilerplate warning text. "
        "Output JSON only, with no markdown fences and no extra prose."
    )
    data_sources = ["Yahoo quoteSummary"]
    if isinstance(filing, dict) and filing:
        source = str(filing.get("source") or "").strip()
        form = str(filing.get("form") or "").strip()
        label = f"{source} {form}".strip()
        if label:
            data_sources.append(label)

    fundamentals_text = _format_fundamentals(fundamentals or {})
    rdcf_text = _format_fundamentals(rdcf)
    exp_text = _format_fundamentals(exp_model)
    lines = [
        f"Symbol: {symbol}",
        f"Market: {market}",
        f"Fiscal period: {fiscal_period}",
        f"Data sources: {', '.join(data_sources)}",
        "",
        "Numeric fundamentals (JSON):",
        fundamentals_text,
        "",
        "5Y Expectation Model (deterministic; do not recompute, JSON):",
        exp_text,
        "",
        "Reverse DCF (market-implied expectations, JSON):",
        rdcf_text,
        "",
    ]
    if filing_text:
        lines.append("Full filing text:")
        lines.append(filing_text)
    else:
        lines.append(
            "Full-text filing was unavailable; analysis is numbers-only. "
            "Ground all four sections strictly in the provided numeric fundamentals, 5Y Expectation Model, and Reverse DCF JSON "
            "(citing exact multiples, margins, EPS, ROE, cash flow, or leverage figures where present). "
            "Keep each list section to 1-2 factual bullets (or localized no-data when unsupported); do not pad or fabricate."
        )
    user = "\n".join(lines)
    return [
        {"role": "system", "content": system},
        {"role": "user", "content": user},
    ]


def _as_str_list(value: Any, no_data: str) -> list[str]:
    items: list[str] = []
    if isinstance(value, str):
        candidates = [value]
    elif isinstance(value, (list, tuple)):
        candidates = list(value)
    else:
        candidates = []
    for item in candidates:
        if item is None:
            continue
        text = str(item).strip()
        if text:
            items.append(text)
    return items or [no_data]


def _normalize_expectation_tier(
    raw_tier: Any,
    reverse_dcf: dict | None,
    expectation_model: dict | None = None,
) -> str:
    """Normalise ``marketExpectation.tier`` to an ``EXPECTATION_TIERS`` value.

    Schema v3 removes subjective high/moderate/low valuation assertions:
    whenever either the 5Y expectation model or Reverse DCF is available,
    the tier is ``"neutral"``; when valuation models are explicitly
    unavailable, it is coerced to ``"unavailable"``.
    """
    exp_avail = expectation_model.get("available") if isinstance(expectation_model, dict) else None
    rdcf_avail = reverse_dcf.get("available") if isinstance(reverse_dcf, dict) else None
    if exp_avail is True or rdcf_avail is True:
        return "neutral"
    if exp_avail is False and (rdcf_avail is False or rdcf_avail is None):
        return "unavailable"
    if rdcf_avail is False and exp_avail is None:
        return "unavailable"
    key = str(raw_tier or "").strip().lower()
    tier = _EXPECTATION_TIER_ALIASES.get(key)
    if tier == "unavailable":
        return "unavailable"
    return "neutral"


def parse_llm_structured_summary(
    raw_content: str | dict,
    lang: str,
    *,
    reverse_dcf: dict | None = None,
    expectation_model: dict | None = None,
) -> dict:
    """Parse the LLM reply into the canonical Schema v3 4-section dict.

    Handles optional markdown code fences and surrounding prose.  Missing
    or empty sections are filled with a localised explicit "no data"
    indicator instead of fabricated/guessed content.  Raises ``ValueError``
    when the payload is completely unparseable.
    """
    locale = _normalize_lang(lang)
    no_data = _NO_DATA_TEXT[locale]

    if isinstance(raw_content, dict):
        payload: Any = raw_content
    else:
        raw = str(raw_content or "").strip()
        if not raw:
            raise ValueError("LLM response is empty")
        fenced = re.search(r"```(?:json)?\s*(.*?)```", raw, flags=re.IGNORECASE | re.DOTALL)
        candidate = fenced.group(1).strip() if fenced else raw
        if not candidate.startswith("{"):
            start, end = candidate.find("{"), candidate.rfind("}")
            if start != -1 and end > start:
                candidate = candidate[start:end + 1]
        try:
            payload = json.loads(candidate)
        except (ValueError, TypeError) as exc:
            raise ValueError("LLM response is not valid JSON") from exc

    if not isinstance(payload, dict):
        raise ValueError("LLM response JSON is not an object")

    raw_me = payload.get("marketExpectation")
    takeaway = ""
    tier = "unavailable"
    if isinstance(raw_me, dict):
        for key in ("takeaway", "summary", "text"):
            candidate = raw_me.get(key)
            if candidate is not None and str(candidate).strip():
                takeaway = str(candidate).strip()
                break
        tier = _normalize_expectation_tier(raw_me.get("tier"), reverse_dcf, expectation_model)
    elif isinstance(raw_me, str) and raw_me.strip():
        takeaway = raw_me.strip()
        tier = _normalize_expectation_tier(None, reverse_dcf, expectation_model)
    if not takeaway:
        takeaway = no_data
        tier = "unavailable"
    result: dict[str, Any] = {"marketExpectation": {"tier": tier, "takeaway": takeaway}}
    for section in _LIST_SECTIONS:
        result[section] = _as_str_list(payload.get(section), no_data)
    return result


def parse_llm_model_list(payload: Any) -> list[str]:
    """Parse a provider model-list payload into a deduped id list (pure, no I/O).

    Accepts a bare list, a dict with a ``data`` list (provider shape
    ``{"data": [{"id": ...}]}``), or a dict with a ``models`` list.  Only
    string ids are kept (dict entries contribute their ``id`` field), values
    are trimmed, blanks/non-strings dropped, and duplicates removed while
    preserving first-occurrence provider order (never sorted).  Returns
    ``[]`` for ``None``/malformed input without raising.
    """
    entries: Any = None
    if isinstance(payload, list):
        entries = payload
    elif isinstance(payload, dict):
        if isinstance(payload.get("data"), list):
            entries = payload["data"]
        elif isinstance(payload.get("models"), list):
            entries = payload["models"]
        else:
            return []
    else:
        return []
    models: list[str] = []
    seen: set[str] = set()
    for entry in entries:
        candidate: Any = entry
        if isinstance(entry, dict):
            candidate = entry.get("id")
        if not isinstance(candidate, str):
            continue
        text = candidate.strip()
        if not text or text in seen:
            continue
        seen.add(text)
        models.append(text)
    return models


# ──────────────────────────────────────────────────────────────────────────────
# Period-bound in-memory cache (no disk persistence, D-17/D-18)
# ──────────────────────────────────────────────────────────────────────────────

_summary_cache: dict[tuple[str, str, str, str, str], dict] = {}
_latest_by_symbol: dict[tuple[str, str, str], dict] = {}
_summary_cache_lock = threading.Lock()


def clear_financials_caches() -> None:
    """Clear all in-memory caches (deterministic unit testing)."""
    with _summary_cache_lock:
        _summary_cache.clear()
        _latest_by_symbol.clear()
    with _sec_ticker_lock:
        _sec_ticker_map.clear()


def _cache_store(key: tuple[str, str, str, str, str], entry: dict) -> None:
    with _summary_cache_lock:
        while len(_summary_cache) >= MAX_SUMMARY_CACHE_ENTRIES and key not in _summary_cache:
            oldest = next(iter(_summary_cache), None)
            if oldest is None:
                break
            _summary_cache.pop(oldest, None)
        _summary_cache[key] = entry
        _latest_by_symbol[(key[0], key[2], key[4])] = entry


def get_cached_financials_summary(symbol: str, lang: str = "zh-Hant") -> dict | None:
    """Return a deep copy of the latest Phase 7 summary for ``symbol``, if any.

    Normalises the symbol and locale, then looks up the period-bound
    in-memory cache.  When the requested locale has no entry, falls back
    to any locale for the same symbol so another UI language's summary
    can still serve as upstream context (D-10).  Returns ``None`` on miss.
    Read-only: never triggers a fetch and never mutates the cache.
    """
    symbol_norm, _market = normalize_financials_symbol(symbol)
    locale = _normalize_lang(lang)
    with _summary_cache_lock:
        hit = _latest_by_symbol.get((symbol_norm, locale, SUMMARY_SCHEMA_VERSION))
        if hit is None:
            for (cached_symbol, _cached_locale, cached_version), entry in _latest_by_symbol.items():
                if cached_symbol == symbol_norm and cached_version == SUMMARY_SCHEMA_VERSION:
                    hit = entry
                    break
        return copy.deepcopy(hit) if hit is not None else None


# ──────────────────────────────────────────────────────────────────────────────
# Outer-layer filing adapters (D-07, D-08)
# ──────────────────────────────────────────────────────────────────────────────


def _http_get_text(url: str, timeout: float, headers: dict[str, str] | None = None) -> str:
    hdrs = {"User-Agent": _USER_AGENT, "Accept": "*/*"}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def _http_get_json(url: str, timeout: float, headers: dict[str, str] | None = None) -> Any:
    hdrs = {"User-Agent": _USER_AGENT, "Accept": "application/json"}
    if headers:
        hdrs.update(headers)
    return json.loads(_http_get_text(url, timeout=timeout, headers=hdrs))


_sec_ticker_map: dict[str, int] = {}
_sec_ticker_lock = threading.Lock()

_SEC_TICKERS_URL = "https://www.sec.gov/files/company_tickers.json"
_SEC_SUBMISSIONS_TEMPLATE = "https://data.sec.gov/submissions/CIK{:010d}.json"
_SEC_ARCHIVES_TEMPLATE = "https://www.sec.gov/Archives/edgar/data/{cik}/{accession}/{document}"


def _sec_cik_for_ticker(ticker: str, timeout: float) -> int | None:
    with _sec_ticker_lock:
        cached = _sec_ticker_map.get(ticker)
    if cached is not None:
        return cached
    data = _http_get_json(
        _SEC_TICKERS_URL, timeout=timeout, headers={"User-Agent": _SEC_USER_AGENT}
    )
    if not isinstance(data, dict):
        return None
    mapping: dict[str, int] = {}
    for entry in data.values():
        if not isinstance(entry, dict):
            continue
        sym = str(entry.get("ticker") or "").strip().upper()
        try:
            cik = int(entry.get("cik_str"))
        except (TypeError, ValueError):
            continue
        if sym:
            mapping[sym] = cik
    with _sec_ticker_lock:
        _sec_ticker_map.update(mapping)
        return _sec_ticker_map.get(ticker)


def fetch_sec_edgar_filing(
    symbol: str, timeout: float = FILING_FETCH_TIMEOUT_SEC
) -> dict | None:
    """Fetch the latest 10-Q/10-K primary document from SEC EDGAR (US).

    Returns ``None`` on any error so callers degrade to numbers-only (D-07).
    """
    try:
        ticker = re.sub(r"\.[A-Z]+$", "", unicodedata.normalize("NFKC", symbol or "").strip().upper())
        cik = _sec_cik_for_ticker(ticker, timeout=timeout)
        if cik is None:
            return None
        submissions = _http_get_json(
            _SEC_SUBMISSIONS_TEMPLATE.format(cik),
            timeout=timeout,
            headers={"User-Agent": _SEC_USER_AGENT},
        )
        recent = ((submissions.get("filings") or {}).get("recent") or {}) if isinstance(submissions, dict) else {}
        forms = recent.get("form") or []
        filing_dates = recent.get("filingDate") or []
        documents = recent.get("primaryDocument") or []
        accessions = recent.get("accessionNumber") or []
        report_dates = recent.get("reportDate") or []
        chosen: dict[str, str] | None = None
        for idx, form in enumerate(forms):
            if str(form).strip().upper() not in ("10-Q", "10-K"):
                continue
            document = str(documents[idx]).strip() if idx < len(documents) else ""
            if not document:
                continue
            chosen = {
                "form": str(form).strip(),
                "filingDate": str(filing_dates[idx]).strip() if idx < len(filing_dates) else "",
                "url": _SEC_ARCHIVES_TEMPLATE.format(
                    cik=cik,
                    accession=str(accessions[idx]).replace("-", "") if idx < len(accessions) else "",
                    document=document,
                ),
                "reportDate": str(report_dates[idx]).strip() if idx < len(report_dates) else "",
            }
            break
        if chosen is None:
            return None
        raw_html = _http_get_text(
            chosen["url"], timeout=timeout, headers={"User-Agent": _SEC_USER_AGENT}
        )
        text = strip_html_to_plain_text(raw_html)
        if not text:
            return None
        period_ref = chosen["reportDate"] or chosen["filingDate"]
        return {
            "source": "SEC EDGAR",
            "form": chosen["form"],
            "filingDate": chosen["filingDate"],
            "fiscalPeriod": f"{chosen['form']} {period_ref}".strip(),
            "url": chosen["url"],
            "text": text,
        }
    except Exception:
        return None


_MOPS_AJAX_URL = "https://mops.twse.com.tw/mops/web/ajax_t164sb03"


def fetch_mops_tw_filing(
    symbol: str, market: str, timeout: float = FILING_FETCH_TIMEOUT_SEC
) -> dict | None:
    """Fetch the latest quarterly financial-report text from MOPS (TW/TWO).

    Best-effort adapter: returns ``None`` cleanly on timeout/unavailable/
    parse failure so the numbers-only fallback activates (D-07).
    """
    try:
        code_match = re.search(r"(\d{4,6}[A-Z]?)", unicodedata.normalize("NFKC", symbol or "").upper())
        if not code_match:
            return None
        code = code_match.group(1)
        form_data = urllib.parse.urlencode({
            "encodeURIComponent": "1",
            "step": "1",
            "firstin": "1",
            "off": "1",
            "TYPEK": "otc" if market == "TWO" else "all",
            "code": code,
        }).encode("utf-8")
        req = urllib.request.Request(
            _MOPS_AJAX_URL,
            data=form_data,
            headers={"User-Agent": _USER_AGENT, "Content-Type": "application/x-www-form-urlencoded"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw_html = resp.read().decode("utf-8", errors="replace")
        text = strip_html_to_plain_text(raw_html)
        if not text or code not in text:
            return None
        fiscal_period = ""
        pm = re.search(r"(\d{4})\s*年\s*第\s*([1-4])\s*季", text) or re.search(r"(\d{4})Q([1-4])", text)
        if pm:
            fiscal_period = f"{pm.group(1)}Q{pm.group(2)}"
        return {
            "source": "公開資訊觀測站 (MOPS)",
            "form": "財務報告",
            "filingDate": "",
            "fiscalPeriod": fiscal_period,
            "url": _MOPS_AJAX_URL,
            "text": text,
        }
    except Exception:
        return None


_TDNET_MAIN_URL = "https://www.release.tdnet.info/inbs/I_main_00.html"


def fetch_tdnet_jp_filing(
    symbol: str, timeout: float = FILING_FETCH_TIMEOUT_SEC
) -> dict | None:
    """Fetch a TDnet 決算短信 disclosure for a JP ticker, best effort.

    The TDnet list page has no stable per-ticker HTML document, so this
    adapter follows a per-code link when one is present and otherwise
    returns ``None`` so the numbers-only fallback activates (D-07).
    """
    try:
        code_match = re.search(r"(\d{3}[0-9A-Za-z])", unicodedata.normalize("NFKC", symbol or "").upper())
        if not code_match:
            return None
        code = code_match.group(1)
        raw_html = _http_get_text(_TDNET_MAIN_URL, timeout=timeout)
        link_match = re.search(
            r'href\s*=\s*"([^"]+)"[^>]*>(?:(?!</a>).)*?' + re.escape(code),
            raw_html,
            flags=re.IGNORECASE | re.DOTALL,
        )
        if not link_match:
            return None
        url = urllib.parse.urljoin(_TDNET_MAIN_URL, link_match.group(1))
        doc_html = _http_get_text(url, timeout=timeout)
        text = strip_html_to_plain_text(doc_html)
        if not text:
            return None
        return {
            "source": "TDnet 決算短信",
            "form": "決算短信",
            "filingDate": "",
            "fiscalPeriod": "",
            "url": url,
            "text": text,
        }
    except Exception:
        return None


def fetch_market_filing(
    symbol: str, market: str, timeout: float = FILING_FETCH_TIMEOUT_SEC
) -> tuple[dict | None, str | None]:
    """Dispatch to the market filing adapter; never raises (D-07).

    Returns ``(filing, None)`` on success or ``(None, reason)`` when the
    caller must degrade to numbers-only.
    """
    try:
        if market == "US":
            filing = fetch_sec_edgar_filing(symbol, timeout=timeout)
        elif market in ("TW", "TWO"):
            filing = fetch_mops_tw_filing(symbol, market, timeout=timeout)
        elif market == "JP":
            filing = fetch_tdnet_jp_filing(symbol, timeout=timeout)
        else:
            return None, f"unsupported market: {market}"
    except Exception as exc:
        return None, f"{market} filing fetch failed: {type(exc).__name__}"
    if not filing:
        return None, f"{market} filing unavailable"
    if not str(filing.get("text") or "").strip():
        return None, f"{market} filing text empty"
    return filing, None


# ──────────────────────────────────────────────────────────────────────────────
# Outer-layer OpenAI-compatible urllib client (D-01, D-02, D-04)
# ──────────────────────────────────────────────────────────────────────────────


def _extract_llm_content(result: Any) -> Any:
    """Normalise an LLM caller result to raw content (str or structured dict).

    Accepts the provider ``chat/completions`` shape, this module's own
    ``{"content": ...}`` shape, a bare string, or an already-structured
    sections dict — so injected test callers stay flexible.
    """
    if isinstance(result, str):
        return result
    if isinstance(result, dict):
        choices = result.get("choices")
        if isinstance(choices, list) and choices and isinstance(choices[0], dict):
            message = choices[0].get("message") or {}
            if isinstance(message, dict):
                content = message.get("content")
                if isinstance(content, str) and content.strip():
                    return content
                if content is not None:
                    return content
            text = choices[0].get("text")
            if text is not None:
                return text
        for key in ("content", "text"):
            if result.get(key) is not None:
                return result[key]
        # Already-structured sections dict.
        if any(section in result for section in REQUIRED_SECTIONS):
            return result
    return result


def call_openai_compatible_chat(
    base_url: str,
    api_key: str,
    model: str,
    messages: list[dict],
    *,
    timeout: float = LLM_SUMMARY_TIMEOUT_SEC,
    max_tokens: int | None = None,
) -> dict:
    """POST ``{base_url}/chat/completions`` via stdlib urllib (D-01).

    Returns ``{"content": ..., "model": ..., "statusCode": 200}`` where
    ``content`` is ``choices[0].message.content``.  Raises
    :class:`LLMUpstreamError` for HTTP/timeout/network failures and
    ``ValueError`` for an invalid ``base_url``.  The API key is never
    logged and is scrubbed from every error message (D-02).
    """
    validated = validate_llm_base_url(base_url)
    payload: dict[str, Any] = {"model": model, "messages": messages}
    if max_tokens is not None:
        payload["max_tokens"] = max_tokens
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"{validated}/chat/completions",
        data=body,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw_body = resp.read().decode("utf-8", errors="replace")
            status = int(getattr(resp, "status", 200) or 200)
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = exc.read().decode("utf-8", errors="replace")[:200].strip()
        except Exception:
            detail = ""
        message = f"LLM upstream HTTP {exc.code}"
        if detail:
            message = f"{message}: {_scrub_secret(detail, api_key)}"
        raise LLMUpstreamError(
            _scrub_secret(message, api_key),
            status_code=int(exc.code),
            error_type=_classify_status(int(exc.code)),
        ) from exc
    except (TimeoutError, ) as exc:
        raise LLMUpstreamError(
            "LLM request timed out", status_code=504, error_type="timeout"
        ) from exc
    except urllib.error.URLError as exc:
        reason = getattr(exc, "reason", exc)
        if isinstance(reason, (TimeoutError,)) or "timed out" in str(reason).lower():
            raise LLMUpstreamError(
                "LLM request timed out", status_code=504, error_type="timeout"
            ) from exc
        raise LLMUpstreamError(
            _scrub_secret(f"LLM network error: {type(reason).__name__}", api_key),
            status_code=502,
            error_type="network_error",
        ) from exc
    except OSError as exc:
        raise LLMUpstreamError(
            _scrub_secret(f"LLM network error: {type(exc).__name__}", api_key),
            status_code=502,
            error_type="network_error",
        ) from exc

    try:
        data = json.loads(raw_body)
    except (ValueError, TypeError) as exc:
        raise LLMUpstreamError(
            "LLM provider returned invalid JSON", status_code=502, error_type="invalid_response"
        ) from exc
    content = _extract_llm_content(data)
    if not isinstance(content, str) or not content.strip():
        raise LLMUpstreamError(
            "LLM provider returned empty content", status_code=502, error_type="empty_response"
        )
    response_model = str(data.get("model") or model) if isinstance(data, dict) else model
    return {"content": content, "model": response_model, "statusCode": status or 200}


def call_openai_compatible_list_models(
    base_url: str,
    api_key: str,
    *,
    timeout: float = LLM_MODELS_TIMEOUT_SEC,
) -> list[str]:
    """GET ``{base_url}/models`` via stdlib urllib (D-01, D-02).

    Returns the parsed model id list via :func:`parse_llm_model_list`.
    Raises :class:`LLMUpstreamError` for HTTP/timeout/network/invalid-JSON
    failures and ``ValueError`` for an invalid ``base_url``.  The API key is
    never logged and is scrubbed from every error message (D-02).
    """
    validated = validate_llm_base_url(base_url)
    req = urllib.request.Request(
        f"{validated}/models",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Accept": "application/json",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw_body = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = exc.read().decode("utf-8", errors="replace")[:200].strip()
        except Exception:
            detail = ""
        message = f"LLM upstream HTTP {exc.code}"
        if detail:
            message = f"{message}: {_scrub_secret(detail, api_key)}"
        raise LLMUpstreamError(
            _scrub_secret(message, api_key),
            status_code=int(exc.code),
            error_type=_classify_status(int(exc.code)),
        ) from exc
    except TimeoutError as exc:
        raise LLMUpstreamError(
            "LLM request timed out", status_code=504, error_type="timeout"
        ) from exc
    except urllib.error.URLError as exc:
        reason = getattr(exc, "reason", exc)
        if isinstance(reason, TimeoutError) or "timed out" in str(reason).lower():
            raise LLMUpstreamError(
                "LLM request timed out", status_code=504, error_type="timeout"
            ) from exc
        raise LLMUpstreamError(
            _scrub_secret(f"LLM network error: {type(reason).__name__}", api_key),
            status_code=502,
            error_type="network_error",
        ) from exc
    except OSError as exc:
        raise LLMUpstreamError(
            _scrub_secret(f"LLM network error: {type(exc).__name__}", api_key),
            status_code=502,
            error_type="network_error",
        ) from exc

    try:
        data = json.loads(raw_body)
    except (ValueError, TypeError) as exc:
        raise LLMUpstreamError(
            "LLM provider returned invalid JSON", status_code=502, error_type="invalid_response"
        ) from exc
    return parse_llm_model_list(data)


def _call_llm_caller(
    caller: Callable,
    base_url: str,
    api_key: str,
    model: str,
    messages: list[dict],
    *,
    timeout: float,
    max_tokens: int | None,
) -> Any:
    """Invoke an injected LLM caller, tolerating narrower test signatures."""
    try:
        return caller(base_url, api_key, model, messages, timeout=timeout, max_tokens=max_tokens)
    except TypeError:
        return caller(base_url, api_key, model, messages)


def _resolve_filing(
    filing_fetcher: Callable | None, symbol_norm: str, market: str
) -> tuple[dict | None, str | None]:
    """Call the injected fetcher (or the default dispatcher); never raises."""
    if filing_fetcher is None:
        return fetch_market_filing(symbol_norm, market)
    try:
        try:
            result = filing_fetcher(symbol_norm, market, timeout=FILING_FETCH_TIMEOUT_SEC)
        except TypeError:
            result = filing_fetcher(symbol_norm, market)
    except Exception as exc:
        return None, f"{market} filing fetch failed: {type(exc).__name__}"
    if isinstance(result, tuple):
        filing = result[0] if len(result) > 0 else None
        reason = result[1] if len(result) > 1 else None
        return (filing if isinstance(filing, dict) else None), (str(reason) if reason else None)
    if isinstance(result, dict):
        return result, None
    return None, f"{market} filing unavailable"


# ──────────────────────────────────────────────────────────────────────────────
# Use-case entrypoints
# ──────────────────────────────────────────────────────────────────────────────


def test_llm_connection(
    base_url: str,
    model: str,
    api_key: str,
    *,
    llm_caller: Callable | None = None,
) -> dict:
    """Probe an OpenAI-compatible endpoint with a minimal request (D-04).

    Returns ``{ok, statusCode, model, latencyMs}`` on success or
    ``{ok: False, statusCode, error, errorType}`` on failure.  The API key
    never appears in the result or in any error string (D-02).
    """
    base_url = (base_url or "").strip()
    model = (model or "").strip()
    api_key = (api_key or "")
    started = time.monotonic()

    def _fail(status_code: int, error: str, error_type: str) -> dict:
        return {
            "ok": False,
            "statusCode": status_code,
            "model": model,
            "latencyMs": int(round((time.monotonic() - started) * 1000)),
            "error": _scrub_secret(error, api_key),
            "errorType": error_type,
        }

    if not base_url:
        return _fail(400, "base_url is required", "invalid_base_url")
    try:
        validated = validate_llm_base_url(base_url)
    except ValueError as exc:
        return _fail(400, str(exc), "invalid_base_url")
    if not model:
        return _fail(400, "model is required", "invalid_request")
    if not api_key.strip():
        return _fail(400, "api_key is required", "invalid_request")

    caller = llm_caller or call_openai_compatible_chat
    probe_messages = [{"role": "user", "content": "ping"}]
    try:
        _call_llm_caller(
            caller, validated, api_key, model, probe_messages,
            timeout=LLM_TEST_TIMEOUT_SEC, max_tokens=None,
        )
    except LLMUpstreamError as exc:
        status = int(exc.status_code or 502)
        message = str(exc.message or exc) or "LLM upstream error"
        return _fail(status, message, exc.error_type or _classify_status(status))
    except ValueError as exc:
        return _fail(400, str(exc), "invalid_base_url")
    except (TimeoutError, OSError) as exc:
        if isinstance(exc, TimeoutError) or "timed out" in str(exc).lower():
            return _fail(504, "LLM request timed out", "timeout")
        return _fail(502, f"LLM network error: {type(exc).__name__}", "network_error")
    except Exception as exc:
        return _fail(502, f"LLM connection failed: {type(exc).__name__}", "network_error")

    return {
        "ok": True,
        "statusCode": 200,
        "model": model,
        "latencyMs": int(round((time.monotonic() - started) * 1000)),
    }


def list_llm_models(
    base_url: str,
    api_key: str,
    *,
    models_caller: Callable | None = None,
) -> dict:
    """List models from an OpenAI-compatible ``/models`` endpoint.

    Returns ``{ok: True, statusCode: 200, models: [...], latencyMs}`` on
    success or ``{ok: False, statusCode, models: [], latencyMs, error,
    errorType}`` on failure so the frontend can classify the error.  A
    provider 404 (no ``/models`` endpoint) surfaces as ``errorType``
    ``model_or_endpoint_not_found`` via :func:`_classify_status`.  The API
    key never appears in the result or in any error string (D-02).
    """
    base_url = (base_url or "").strip()
    api_key = api_key or ""
    started = time.monotonic()

    def _fail(status_code: int, error: str, error_type: str) -> dict:
        return {
            "ok": False,
            "statusCode": status_code,
            "models": [],
            "latencyMs": int(round((time.monotonic() - started) * 1000)),
            "error": _scrub_secret(error, api_key),
            "errorType": error_type,
        }

    if not base_url:
        return _fail(400, "base_url is required", "invalid_base_url")
    try:
        validated = validate_llm_base_url(base_url)
    except ValueError as exc:
        return _fail(400, str(exc), "invalid_base_url")
    if not api_key.strip():
        return _fail(400, "api_key is required", "invalid_request")

    caller = models_caller or call_openai_compatible_list_models
    try:
        try:
            raw_result = caller(validated, api_key, timeout=LLM_MODELS_TIMEOUT_SEC)
        except TypeError:
            raw_result = caller(validated, api_key)
    except LLMUpstreamError as exc:
        status = int(exc.status_code or 502)
        message = str(exc.message or exc) or "LLM upstream error"
        return _fail(status, message, exc.error_type or _classify_status(status))
    except ValueError as exc:
        return _fail(400, str(exc), "invalid_base_url")
    except (TimeoutError, OSError) as exc:
        if isinstance(exc, TimeoutError) or "timed out" in str(exc).lower():
            return _fail(504, "LLM request timed out", "timeout")
        return _fail(502, f"LLM network error: {type(exc).__name__}", "network_error")
    except Exception as exc:
        return _fail(502, f"LLM connection failed: {type(exc).__name__}", "network_error")

    return {
        "ok": True,
        "statusCode": 200,
        "models": parse_llm_model_list(raw_result),
        "latencyMs": int(round((time.monotonic() - started) * 1000)),
    }


def build_watchlist_financials_summary(
    symbol: str,
    fundamentals: dict,
    *,
    lang: str = "zh-Hant",
    force_refresh: bool = False,
    base_url: str = "",
    model: str = "",
    api_key: str = "",
    filing_fetcher: Callable | None = None,
    llm_caller: Callable | None = None,
) -> dict:
    """Build (or fetch from the period-bound cache) a Schema v2 4-section summary.

    Full-text filing retrieval degrades automatically to numbers-only
    when unavailable (D-07).  On LLM failure, a previously cached summary
    for the same symbol+lang is returned with stale/degraded metadata;
    with no prior cache an ``ok: False`` error dict carrying the mandatory
    ``dataSources``/``fiscalPeriod``/``updatedAt`` metadata is returned
    (D-09, D-18).  The API key is never cached, logged, or echoed (D-02).
    """
    fundamentals = fundamentals if isinstance(fundamentals, dict) else {}
    symbol_norm, market = normalize_financials_symbol(symbol)
    locale = _normalize_lang(lang)
    effective_base = (base_url or "").strip() or DEFAULT_LLM_BASE_URL
    effective_model = (model or "").strip() or DEFAULT_LLM_MODEL

    filing, filing_reason = _resolve_filing(filing_fetcher, symbol_norm, market)
    if filing is not None and not str(filing.get("text") or "").strip():
        filing, filing_reason = None, filing_reason or f"{market} filing text empty"

    fiscal_period = derive_fiscal_period(fundamentals, filing)
    filing_mode = "full_text" if filing else "numbers_only"
    filing_degraded = filing is None

    data_sources = ["Yahoo quoteSummary"]
    filing_meta: dict[str, Any] | None = None
    if filing:
        source = str(filing.get("source") or "").strip()
        form = str(filing.get("form") or "").strip()
        label = f"{source} {form}".strip()
        if label:
            data_sources.append(label)
        filing_meta = {
            "source": filing.get("source"),
            "form": filing.get("form"),
            "filingDate": filing.get("filingDate"),
            "fiscalPeriod": filing.get("fiscalPeriod"),
            "url": filing.get("url"),
        }

    reverse_dcf = compute_reverse_dcf(fundamentals)
    expectation_model = compute_expectation_model(fundamentals, reverse_dcf=reverse_dcf)

    cache_key = (symbol_norm, fiscal_period, locale, effective_model, SUMMARY_SCHEMA_VERSION)
    if not force_refresh:
        with _summary_cache_lock:
            hit = _summary_cache.get(cache_key)
        if hit is not None:
            cached_entry = copy.deepcopy(hit)
            cached_entry["cached"] = True
            return cached_entry

    messages = build_financials_prompt(
        symbol_norm, market, locale, fundamentals, filing, fiscal_period,
        reverse_dcf=reverse_dcf,
        expectation_model=expectation_model,
    )
    caller = llm_caller or call_openai_compatible_chat
    try:
        raw_result = _call_llm_caller(
            caller, effective_base, api_key, effective_model, messages,
            timeout=LLM_SUMMARY_TIMEOUT_SEC, max_tokens=None,
        )
        content = _extract_llm_content(raw_result)
        if isinstance(content, dict):
            parsed = parse_llm_structured_summary(
                content, locale, reverse_dcf=reverse_dcf, expectation_model=expectation_model
            )
        else:
            parsed = parse_llm_structured_summary(
                str(content or ""), locale, reverse_dcf=reverse_dcf, expectation_model=expectation_model
            )
    except LLMUpstreamError as exc:
        return _degraded_or_error(
            symbol_norm=symbol_norm, market=market, locale=locale,
            fiscal_period=fiscal_period, data_sources=data_sources,
            filing_mode=filing_mode, filing_degraded=filing_degraded,
            filing_reason=filing_reason, filing_meta=filing_meta,
            effective_model=effective_model,
            error=_scrub_secret(str(exc.message or exc), api_key),
            status_code=int(exc.status_code or 502),
            api_key=api_key,
            reverse_dcf=reverse_dcf,
            expectation_model=expectation_model,
        )
    except ValueError as exc:
        message = _scrub_secret(str(exc), api_key)
        status = 400 if "base_url" in message else 502
        return _degraded_or_error(
            symbol_norm=symbol_norm, market=market, locale=locale,
            fiscal_period=fiscal_period, data_sources=data_sources,
            filing_mode=filing_mode, filing_degraded=filing_degraded,
            filing_reason=filing_reason, filing_meta=filing_meta,
            effective_model=effective_model,
            error=message, status_code=status, api_key=api_key,
            reverse_dcf=reverse_dcf,
            expectation_model=expectation_model,
        )
    except (TimeoutError, OSError) as exc:
        if isinstance(exc, TimeoutError) or "timed out" in str(exc).lower():
            error, status = "LLM request timed out", 504
        else:
            error, status = f"LLM network error: {type(exc).__name__}", 502
        return _degraded_or_error(
            symbol_norm=symbol_norm, market=market, locale=locale,
            fiscal_period=fiscal_period, data_sources=data_sources,
            filing_mode=filing_mode, filing_degraded=filing_degraded,
            filing_reason=filing_reason, filing_meta=filing_meta,
            effective_model=effective_model,
            error=_scrub_secret(error, api_key), status_code=status, api_key=api_key,
            reverse_dcf=reverse_dcf,
            expectation_model=expectation_model,
        )
    except Exception as exc:  # pragma: no cover - defensive degradation
        return _degraded_or_error(
            symbol_norm=symbol_norm, market=market, locale=locale,
            fiscal_period=fiscal_period, data_sources=data_sources,
            filing_mode=filing_mode, filing_degraded=filing_degraded,
            filing_reason=filing_reason, filing_meta=filing_meta,
            effective_model=effective_model,
            error=_scrub_secret(f"LLM call failed: {type(exc).__name__}", api_key),
            status_code=502, api_key=api_key,
            reverse_dcf=reverse_dcf,
            expectation_model=expectation_model,
        )

    entry: dict[str, Any] = {
        "ok": True,
        "symbol": symbol_norm,
        "market": market,
        "lang": locale,
        "model": effective_model,
        "fiscalPeriod": fiscal_period,
        "dataSources": list(data_sources),
        "updatedAt": _now_iso(),
        "filingMode": filing_mode,
        "filingDegraded": filing_degraded,
        "filingFallbackReason": filing_reason if filing_degraded else None,
        "filing": filing_meta,
        "reverseDcf": reverse_dcf,
        "expectationModel": expectation_model,
        "schemaVersion": SUMMARY_SCHEMA_VERSION,
        "summary": parsed,
        "marketExpectation": parsed["marketExpectation"],
        "moatAndCapital": parsed["moatAndCapital"],
        "qualityAndRisks": parsed["qualityAndRisks"],
        "nextQuarterKpis": parsed["nextQuarterKpis"],
        "cached": False,
        "stale": False,
        "degraded": False,
    }
    _cache_store(cache_key, copy.deepcopy(entry))
    return entry


def _degraded_or_error(
    *,
    symbol_norm: str,
    market: str,
    locale: str,
    fiscal_period: str,
    data_sources: list[str],
    filing_mode: str,
    filing_degraded: bool,
    filing_reason: str | None,
    filing_meta: dict[str, Any] | None,
    effective_model: str,
    error: str,
    status_code: int,
    api_key: str,
    reverse_dcf: dict[str, Any] | None = None,
    expectation_model: dict[str, Any] | None = None,
) -> dict:
    """Stale-cache degradation (D-18) or a structured error dict."""
    with _summary_cache_lock:
        latest = _latest_by_symbol.get((symbol_norm, locale, SUMMARY_SCHEMA_VERSION))
    if latest is not None:
        stale_entry = copy.deepcopy(latest)
        stale_entry.update({
            "ok": True,
            "stale": True,
            "degraded": True,
            "degradedReason": _scrub_secret(error, api_key),
            "cached": False,
        })
        return stale_entry
    return {
        "ok": False,
        "symbol": symbol_norm,
        "market": market,
        "lang": locale,
        "model": effective_model,
        "fiscalPeriod": fiscal_period,
        "dataSources": list(data_sources),
        "updatedAt": _now_iso(),
        "filingMode": filing_mode,
        "filingDegraded": filing_degraded,
        "filingFallbackReason": filing_reason if filing_degraded else None,
        "filing": filing_meta,
        "reverseDcf": reverse_dcf,
        "expectationModel": expectation_model,
        "stale": False,
        "degraded": True,
        "cached": False,
        "error": _scrub_secret(error, api_key),
        "statusCode": status_code,
    }
