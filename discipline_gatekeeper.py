#!/usr/bin/env python3
"""
Discipline Gatekeeper Backend Module — pure domain logic, trade-date K-bar
alignment, prompt assembly, strict 2-section LLM parsing, and an in-memory
review cache.  All network/data access enters through injectable ports so
the module never imports ``server`` (clean-architecture inward dependency).

Zero external Python dependencies (stdlib only).

Security invariants (D-15): the BYOK API key is held only in request
memory, forwarded only to the injected LLM caller, never logged, never
used as a cache key, and scrubbed from every error string.  Reports live
only in process memory and are never written to disk.
"""

from __future__ import annotations

import copy
import hashlib
import json
import math
import re
import threading
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from typing import Any, Callable

from watchlist_financials import (
    DEFAULT_LLM_BASE_URL,
    DEFAULT_LLM_MODEL,
    LLMUpstreamError,
    _as_str_list,
    _call_llm_caller,
    _classify_status,
    _extract_llm_content,
    _normalize_lang,
    _now_iso,
    _scrub_secret,
    call_openai_compatible_chat,
    compute_reverse_dcf,
    derive_fiscal_period,
    fetch_market_filing,
    get_cached_financials_summary,
    validate_llm_base_url,
)

# ──────────────────────────────────────────────────────────────────────────────
# Constants & budgets (D-03, D-06, D-10, D-11, D-14, D-15)
# ──────────────────────────────────────────────────────────────────────────────

GATEKEEPER_SCHEMA_VERSION = "v3"
VALID_VERDICTS = ("aligned", "minor_deviation", "severe_flaw")
MAX_TRANSACTIONS_IN_PROMPT = 30
GATEKEEPER_LLM_TIMEOUT_SEC = 90.0
MAX_GATEKEEPER_CACHE_ENTRIES = 128
MAX_ALL_INSTRUMENTS_IN_PROMPT = 25
MAX_ALL_TXS_PER_INSTRUMENT = 10
_MARKET_CURRENCY: dict[str, str] = {"TW": "TWD", "TWO": "TWD", "US": "USD", "JP": "JPY"}
_DEFAULT_MIN_SHARES: dict[str, int] = {"TW": 1, "TWO": 1, "US": 1, "JP": 100}

_VERDICT_ALIASES: dict[str, str] = {
    "aligned": "aligned",
    "ok": "aligned",
    "pass": "aligned",
    "符合紀律": "aligned",
    "符合纪律": "aligned",
    "規律通り": "aligned",
    "minor_deviation": "minor_deviation",
    "caution": "minor_deviation",
    "warning": "minor_deviation",
    "輕微偏離": "minor_deviation",
    "轻微偏离": "minor_deviation",
    "軽微な逸脱": "minor_deviation",
    "severe_flaw": "severe_flaw",
    "violation": "severe_flaw",
    "fail": "severe_flaw",
    "嚴重瑕疵": "severe_flaw",
    "严重瑕疵": "severe_flaw",
    "重大な欠陥": "severe_flaw",
}

_NO_DATA_TEXT: dict[str, str] = {
    "zh-Hant": "無資料",
    "zh-Hans": "无数据",
    "en": "No data",
    "ja": "データなし",
}

_VALID_MARKETS = ("TW", "TWO", "US", "JP")
_MACRO_SERIES_KEYS = ("fearGreed", "hawkDove", "spread10y2y", "usdtwd", "openrouterTokens")
_WATCHLIST_RAW_RE = re.compile(r"^[A-Z0-9][A-Z0-9.-]{0,15}$")
_WATCHLIST_US_RE = re.compile(r"^[A-Z0-9][A-Z0-9.-]{0,11}$")


def _parse_watchlist_symbol(symbol: Any) -> tuple[str, str] | None:
    """Parse a watchlist ticker (e.g. 2330.TW, 6488.TWO, 7203.T, AAPL) into (market, base)."""
    raw = unicodedata.normalize("NFKC", str(symbol or "")).strip().upper()
    if not raw or "/" in raw or raw.startswith("^") or not _WATCHLIST_RAW_RE.fullmatch(raw):
        return None
    if raw.endswith((".", "-")):
        return None
    if raw.endswith(".TWO"):
        mkt, base_raw = "TWO", raw[:-4]
    elif raw.endswith(".TW"):
        mkt, base_raw = "TW", raw[:-3]
    elif raw.endswith(".T"):
        mkt, base_raw = "JP", raw[:-2]
    else:
        if not _WATCHLIST_US_RE.fullmatch(raw):
            return None
        mkt, base_raw = "US", raw
    if not base_raw or base_raw.endswith((".", "-")):
        return None
    base = _base_symbol(base_raw)
    if mkt not in _VALID_MARKETS or not base:
        return None
    return (mkt, base)


# ──────────────────────────────────────────────────────────────────────────────
# Pure domain helpers (zero I/O)
# ──────────────────────────────────────────────────────────────────────────────

def to_portfolio_yahoo_symbol(market: str, symbol: str) -> str:
    """Map a portfolio (market, base symbol) pair to its Yahoo symbol."""
    base = unicodedata.normalize("NFKC", symbol or "").strip().upper()
    base = re.sub(r"\.(TW|TWO|T)$", "", base)
    if market == "TW":
        return f"{base}.TW"
    if market == "TWO":
        return f"{base}.TWO"
    if market == "JP":
        return f"{base}.T"
    return base


def _base_symbol(symbol: Any) -> str:
    base = unicodedata.normalize("NFKC", str(symbol or "")).strip().upper()
    return re.sub(r"\.(TW|TWO|T)$", "", base)


def _finite_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        fv = float(value)
    except (TypeError, ValueError):
        return None
    return fv if math.isfinite(fv) else None


def _parse_bar_date(value: Any):
    text = str((value or {}).get("date") if isinstance(value, dict) else (value or "")).strip()
    try:
        return datetime.strptime(text[:10], "%Y-%m-%d").date()
    except (ValueError, TypeError):
        return None


def _ma_at(closes: list[float], index: int, window: int) -> float | None:
    if index + 1 < window:
        return None
    segment = closes[index - window + 1:index + 1]
    return round(sum(segment) / len(segment), 4)


def _ma_at_opt(closes: list[float | None], index: int, window: int) -> float | None:
    if index + 1 < window:
        return None
    segment = closes[index - window + 1:index + 1]
    if any(c is None for c in segment):
        return None
    return round(sum(c for c in segment if c is not None) / len(segment), 4)


def _deviation_pct(close: float | None, ma: float | None) -> float | None:
    if close is None or ma is None or ma <= 0:
        return None
    return round((close - ma) / ma * 100, 4)


def compute_technical_snapshot(bars: list[dict]) -> dict:
    """Compute trailing technical indicators from chronological daily bars.

    Returns ``{}`` for empty input; missing values are ``None``, never raise.
    """
    if not isinstance(bars, list) or not bars:
        return {}
    closes: list[float] = []
    highs: list[float] = []
    lows: list[float] = []
    for bar in bars:
        if not isinstance(bar, dict):
            continue
        close = _finite_float(bar.get("close"))
        high = _finite_float(bar.get("high"))
        low = _finite_float(bar.get("low"))
        if close is None:
            continue
        closes.append(close)
        highs.append(high if high is not None else close)
        lows.append(low if low is not None else close)
    if not closes:
        return {}

    last = bars[-1] if isinstance(bars[-1], dict) else {}
    close = closes[-1]
    ma20 = _ma_at(closes, len(closes) - 1, 20)
    ma60 = _ma_at(closes, len(closes) - 1, 60)
    ma200 = _ma_at(closes, len(closes) - 1, 200)

    window_highs = highs[-252:]
    window_lows = lows[-252:]
    high52w = max(window_highs) if window_highs else None
    low52w = min(window_lows) if window_lows else None
    if high52w is not None and low52w is not None and high52w > low52w:
        range_position = round((close - low52w) / (high52w - low52w) * 100, 2)
    else:
        range_position = None

    rsi14: float | None = None
    if len(closes) >= 15:
        changes = [closes[i] - closes[i - 1] for i in range(len(closes) - 14, len(closes))]
        gains = [c for c in changes if c > 0]
        losses = [abs(c) for c in changes if c < 0]
        avg_gain = sum(gains) / 14 if gains else 0.0
        avg_loss = sum(losses) / 14 if losses else 0.0
        if avg_loss == 0 and avg_gain > 0:
            rsi14 = 100.0
        elif avg_loss == 0 and avg_gain == 0:
            rsi14 = 50.0
        else:
            rs = avg_gain / avg_loss
            rsi14 = round(100 - 100 / (1 + rs), 2)

    return {
        "asOfDate": str(last.get("date") or ""),
        "close": round(close, 4),
        "ma20": ma20,
        "ma60": ma60,
        "ma200": ma200,
        "ma20DeviationPct": _deviation_pct(close, ma20),
        "ma60DeviationPct": _deviation_pct(close, ma60),
        "high52w": round(high52w, 4) if high52w is not None else None,
        "low52w": round(low52w, 4) if low52w is not None else None,
        "range52wPositionPct": range_position,
        "rsi14": rsi14,
    }


def _tx_sort_key(tx: dict) -> tuple[str, str, str]:
    return (
        str(tx.get("date") or ""),
        str(tx.get("createdAt") or ""),
        str(tx.get("id") or ""),
    )


def align_transactions_to_bars(
    transactions: list[dict],
    bars: list[dict],
    *,
    focus_tx_id: str | None = None,
    max_items: int = MAX_TRANSACTIONS_IN_PROMPT,
) -> tuple[list[dict], int]:
    """Align symbol transactions to trade-date (or closest-prior) K-bars.

    Zero look-ahead: each row only sees bars up to and including its matched
    bar.  Returns ``(rows, total_count)`` where ``total_count`` is the
    pre-truncation symbol transaction count.  Caller dicts are never mutated.
    """
    txs = sorted(
        [dict(tx) for tx in (transactions or []) if isinstance(tx, dict)],
        key=_tx_sort_key,
    )
    total_count = len(txs)
    if total_count > max_items:
        included = txs[-max_items:]
        if focus_tx_id and not any(str(tx.get("id") or "") == focus_tx_id for tx in included):
            focused = next((tx for tx in txs if str(tx.get("id") or "") == focus_tx_id), None)
            if focused is not None:
                included = sorted(included[1:] + [focused], key=_tx_sort_key)
    else:
        included = txs

    sorted_bars = sorted(
        [bar for bar in (bars or []) if isinstance(bar, dict) and _parse_bar_date(bar) is not None],
        key=lambda bar: str(bar.get("date") or "")[:10],
    )
    bar_dates = [_parse_bar_date(bar) for bar in sorted_bars]
    closes = [_finite_float(bar.get("close")) for bar in sorted_bars]
    highs = [_finite_float(bar.get("high")) for bar in sorted_bars]
    lows = [_finite_float(bar.get("low")) for bar in sorted_bars]

    rows: list[dict] = []
    for tx in included:
        row = dict(tx)
        matched_index: int | None = None
        tx_date = None
        try:
            tx_date = datetime.strptime(str(tx.get("date") or "")[:10], "%Y-%m-%d").date()
        except (ValueError, TypeError):
            tx_date = None
        if tx_date is not None:
            for j in range(len(sorted_bars) - 1, -1, -1):
                bar_date = bar_dates[j]
                if bar_date is not None and bar_date <= tx_date and (tx_date - bar_date).days <= 7:
                    matched_index = j
                    break

        is_reversal = bool(tx.get("reversalOf"))
        if matched_index is None:
            row.update({
                "isReversal": is_reversal,
                "barAligned": False,
                "barDate": None,
                "barClose": None,
                "execVsClosePct": None,
                "ma20": None,
                "ma20DeviationPct": None,
                "ma60": None,
                "ma60DeviationPct": None,
                "range252dPositionPct": None,
            })
        else:
            j = matched_index
            bar_close = closes[j]
            ma20 = _ma_at_opt(closes, j, 20) if bar_close is not None else None
            ma60 = _ma_at_opt(closes, j, 60) if bar_close is not None else None
            tx_price = _finite_float(tx.get("price"))
            exec_pct = None
            if tx_price is not None and bar_close is not None and bar_close > 0:
                exec_pct = round((tx_price - bar_close) / bar_close * 100, 4)
            window_start = max(0, j - 251)
            window_highs = [h for h in highs[window_start:j + 1] if h is not None]
            window_lows = [l for l in lows[window_start:j + 1] if l is not None]
            range_pct = None
            if bar_close is not None and window_highs and window_lows:
                w_high = max(window_highs)
                w_low = min(window_lows)
                if w_high > w_low:
                    range_pct = round((bar_close - w_low) / (w_high - w_low) * 100, 2)
            row.update({
                "isReversal": is_reversal,
                "barAligned": True,
                "barDate": str(sorted_bars[j].get("date") or "")[:10],
                "barClose": round(bar_close, 4) if bar_close is not None else None,
                "execVsClosePct": exec_pct,
                "ma20": ma20,
                "ma20DeviationPct": _deviation_pct(bar_close, ma20),
                "ma60": ma60,
                "ma60DeviationPct": _deviation_pct(bar_close, ma60),
                "range252dPositionPct": range_pct,
            })
        rows.append(row)
    return rows, total_count


def _compact_tx_for_prompt(row: dict) -> dict:
    """Project an aligned transaction row down to prompt-relevant fields."""
    compact: dict[str, Any] = {
        "id": row.get("id"),
        "date": row.get("date"),
        "side": row.get("side"),
        "quantity": row.get("quantity"),
        "price": row.get("price"),
        "currency": row.get("currency"),
        "isReversal": bool(row.get("isReversal") or row.get("reversalOf")),
        "barAligned": row.get("barAligned"),
        "barDate": row.get("barDate"),
        "barClose": row.get("barClose"),
        "execVsClosePct": row.get("execVsClosePct"),
        "ma20": row.get("ma20"),
        "ma20DeviationPct": row.get("ma20DeviationPct"),
        "ma60": row.get("ma60"),
        "ma60DeviationPct": row.get("ma60DeviationPct"),
        "range252dPositionPct": row.get("range252dPositionPct"),
    }
    reason_cat = str(row.get("reasonCat") or "").strip()
    if reason_cat and reason_cat != "other":
        compact["reasonCat"] = reason_cat
    note = str(row.get("note") or "").strip()
    if note:
        compact["note"] = note
    if row.get("reversalOf"):
        compact["reversalOf"] = row.get("reversalOf")
    return compact


def _has_valid_fundamentals(fundamentals: Any) -> bool:
    if not isinstance(fundamentals, dict) or not fundamentals:
        return False
    if fundamentals.get("available") is False:
        return False
    if str(fundamentals.get("source") or "").strip().lower() == "none":
        return False
    return True


def _tx_cache_digest(txs: list[dict]) -> str:
    rows = []
    for tx in txs:
        if not isinstance(tx, dict):
            continue
        rows.append("|".join([
            str(tx.get("id") or ""),
            str(tx.get("updatedAt") or ""),
            str(tx.get("date") or ""),
            str(tx.get("side") or ""),
            str(tx.get("quantity") or ""),
            str(tx.get("price") or ""),
            str(tx.get("reasonCat") or ""),
            str(tx.get("note") or ""),
        ]))
    rows.sort()
    return hashlib.sha256("\n".join(rows).encode("utf-8")).hexdigest()


def _holding_cache_digest(holding: dict | None) -> str:
    if not isinstance(holding, dict):
        return ""
    raw = "|".join([
        str(holding.get("quantity") or ""),
        str(holding.get("averageCost") or ""),
        str(holding.get("targetWeightPct") or ""),
        str(holding.get("longTermTargetPrice") or ""),
        str(holding.get("thesisUpdatedAt") or ""),
    ])
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _portfolio_headroom_digest(ledger: dict | None) -> str:
    """Build a deterministic digest of cash, target weights, settings, quotes, and FX."""
    doc = ledger if isinstance(ledger, dict) else {}
    portfolio = doc.get("portfolio") if isinstance(doc.get("portfolio"), dict) else {}
    cash = portfolio.get("cash") if isinstance(portfolio.get("cash"), dict) else {}
    holdings = portfolio.get("holdings") if isinstance(portfolio.get("holdings"), list) else []
    quote_cache = doc.get("quoteCache") if isinstance(doc.get("quoteCache"), dict) else {}
    settings = doc.get("settings") if isinstance(doc.get("settings"), dict) else {}
    fx = quote_cache.get("fx") if isinstance(quote_cache.get("fx"), dict) else {}
    fx_rates = fx.get("rates") if isinstance(fx.get("rates"), dict) else {}
    min_shares = settings.get("marketMinimumShares") if isinstance(settings.get("marketMinimumShares"), dict) else {}

    holding_rows = sorted(
        "|".join([
            str((h or {}).get("market") or "").strip().upper(),
            _base_symbol((h or {}).get("symbol")),
            str((h or {}).get("quantity") or ""),
            str((h or {}).get("averageCost") or ""),
            str((h or {}).get("targetWeightPct") or ""),
            str((h or {}).get("longTermTargetPrice") or ""),
            _dump_json((h or {}).get("manualPriceOverride")),
        ])
        for h in holdings
        if isinstance(h, dict)
    )
    quote_rows = sorted(
        "|".join([
            str((q or {}).get("market") or "").strip().upper(),
            _base_symbol((q or {}).get("symbol")),
            str((q or {}).get("price") or ""),
        ])
        for q in (quote_cache.get("quotes") if isinstance(quote_cache.get("quotes"), list) else [])
        if isinstance(q, dict)
    )
    payload = {
        "cash": {cur: cash.get(cur) for cur in ("TWD", "USD", "JPY")},
        "targetCashWeightPct": portfolio.get("targetCashWeightPct"),
        "gapThresholdPct": settings.get("gapThresholdPct"),
        "marketMinimumShares": {mkt: min_shares.get(mkt) for mkt in _VALID_MARKETS},
        "fxRates": {cur: fx_rates.get(cur) for cur in ("USD", "JPY")},
        "quotesFetchedAt": quote_cache.get("fetchedAt"),
        "quotes": quote_rows,
        "holdings": holding_rows,
    }
    return hashlib.sha256(_dump_json(payload).encode("utf-8")).hexdigest()


def compute_portfolio_headroom(
    ledger: dict | None,
    live_prices: dict[tuple[str, str], float] | None = None,
) -> dict[str, Any]:
    """Compute portfolio cash buffer, weight drift, profit cushions, and whole-share adjustment room.

    Pure stdlib computation mirroring PortfolioEngine math (never mutates ``ledger``).
    """
    doc = ledger if isinstance(ledger, dict) else {}
    portfolio = doc.get("portfolio") if isinstance(doc.get("portfolio"), dict) else {}
    holdings = portfolio.get("holdings") if isinstance(portfolio.get("holdings"), list) else []
    cash_raw = portfolio.get("cash") if isinstance(portfolio.get("cash"), dict) else {}
    target_cash_pct = max(0.0, _finite_float(portfolio.get("targetCashWeightPct")) or 0.0)
    quote_cache = doc.get("quoteCache") if isinstance(doc.get("quoteCache"), dict) else {}
    settings = doc.get("settings") if isinstance(doc.get("settings"), dict) else {}

    raw_gap = _finite_float(settings.get("gapThresholdPct"))
    gap_threshold_pct = raw_gap if (raw_gap is not None and raw_gap > 0) else 5.0

    min_shares_map = dict(_DEFAULT_MIN_SHARES)
    raw_min_shares = settings.get("marketMinimumShares")
    if isinstance(raw_min_shares, dict):
        for mkt in _VALID_MARKETS:
            val = raw_min_shares.get(mkt)
            if isinstance(val, int) and not isinstance(val, bool) and val > 0:
                min_shares_map[mkt] = val
            else:
                fval = _finite_float(val)
                if fval is not None and fval >= 1 and fval.is_integer():
                    min_shares_map[mkt] = int(fval)

    cash_native = {
        cur: round(max(0.0, _finite_float(cash_raw.get(cur)) or 0.0), 2)
        for cur in ("TWD", "USD", "JPY")
    }

    fx_rates: dict[str, float] = {"TWD": 1.0}
    raw_fx = quote_cache.get("fx") if isinstance(quote_cache.get("fx"), dict) else {}
    raw_rates = raw_fx.get("rates") if isinstance(raw_fx.get("rates"), dict) else {}
    for cur in ("USD", "JPY"):
        rate = _finite_float(raw_rates.get(cur))
        if rate is not None and rate > 0:
            fx_rates[cur] = rate

    quote_map: dict[tuple[str, str], float] = {}
    raw_quotes = quote_cache.get("quotes") if isinstance(quote_cache.get("quotes"), list) else []
    for q in raw_quotes:
        if not isinstance(q, dict):
            continue
        qmkt = str(q.get("market") or "").strip().upper()
        qsym = _base_symbol(q.get("symbol"))
        qprice = _finite_float(q.get("price"))
        if qmkt in _VALID_MARKETS and qsym and qprice is not None and qprice > 0:
            quote_map[(qmkt, qsym)] = qprice

    total_stock_target_pct = round(
        sum(max(0.0, _finite_float(h.get("targetWeightPct")) or 0.0) for h in holdings if isinstance(h, dict)),
        2,
    )
    unallocated_target_pct = round(max(0.0, 100.0 - total_stock_target_pct - target_cash_pct), 2)

    missing_valuation: list[str] = []
    for cur in ("USD", "JPY"):
        if cash_native[cur] > 0 and cur not in fx_rates:
            missing_valuation.append(f"fx:{cur}")

    resolved_holdings: list[dict[str, Any]] = []
    for h in holdings:
        if not isinstance(h, dict):
            continue
        qty = _finite_float(h.get("quantity")) or 0.0
        if qty <= 0:
            continue
        mkt = str(h.get("market") or "").strip().upper()
        base = _base_symbol(h.get("symbol"))
        if mkt not in _VALID_MARKETS or not base:
            continue

        cur = _MARKET_CURRENCY[mkt]
        if cur != "TWD" and cur not in fx_rates and f"fx:{cur}" not in missing_valuation:
            missing_valuation.append(f"fx:{cur}")

        live_p = _finite_float((live_prices or {}).get((mkt, base)))
        manual_obj = h.get("manualPriceOverride") if isinstance(h.get("manualPriceOverride"), dict) else {}
        manual_p = _finite_float(manual_obj.get("price"))
        cache_p = _finite_float(quote_map.get((mkt, base)))
        current_price: float | None = None
        for cand in (live_p, manual_p, cache_p):
            if cand is not None and cand > 0:
                current_price = cand
                break
        if current_price is None:
            missing_key = f"quote:{mkt}:{base}"
            if missing_key not in missing_valuation:
                missing_valuation.append(missing_key)

        avg_cost = _finite_float(h.get("averageCost"))
        target_weight_pct = max(0.0, _finite_float(h.get("targetWeightPct")) or 0.0)
        long_term_target = _finite_float(h.get("longTermTargetPrice"))
        if long_term_target is not None and long_term_target <= 0:
            long_term_target = None

        unrealized_pl_native: float | None = None
        unrealized_pl_pct: float | None = None
        if current_price is not None and avg_cost is not None and avg_cost >= 0:
            unrealized_pl_native = round((current_price - avg_cost) * qty, 2)
            if avg_cost > 0:
                unrealized_pl_pct = round((current_price - avg_cost) / avg_cost * 100.0, 2)

        upside_to_target_pct: float | None = None
        if current_price is not None and current_price > 0 and long_term_target is not None:
            upside_to_target_pct = round((long_term_target - current_price) / current_price * 100.0, 2)

        resolved_holdings.append({
            "instrument": f"{mkt}:{base}",
            "market": mkt,
            "symbol": base,
            "name": h.get("name"),
            "currency": cur,
            "quantity": qty,
            "averageCost": round(avg_cost, 4) if avg_cost is not None else None,
            "currentPrice": round(current_price, 4) if current_price is not None else None,
            "unrealizedPlNative": unrealized_pl_native,
            "unrealizedPlPct": unrealized_pl_pct,
            "targetWeightPct": round(target_weight_pct, 2),
            "longTermTargetPrice": round(long_term_target, 4) if long_term_target is not None else None,
            "upsideToTargetPct": upside_to_target_pct,
            "lotSize": min_shares_map.get(mkt, 1),
            "_rawPrice": current_price,
            "_rate": fx_rates.get(cur),
        })

    valuation_complete = len(missing_valuation) == 0
    total_stock_twd: float | None = None
    total_cash_twd: float | None = None
    total_assets_twd: float | None = None
    actual_cash_pct: float | None = None
    cash_drift_pct: float | None = None
    deployable_excess_cash_twd: float | None = None
    overweight_chips: list[dict[str, Any]] = []
    underweight_room: list[dict[str, Any]] = []
    within_tolerance_count = 0

    if valuation_complete:
        stock_twd_raw = sum(
            item["quantity"] * float(item["_rawPrice"]) * float(item["_rate"])
            for item in resolved_holdings
        )
        cash_twd_raw = sum(
            cash_native[cur] * fx_rates[cur]
            for cur in ("TWD", "USD", "JPY")
            if cur in fx_rates
        )
        assets_twd_raw = stock_twd_raw + cash_twd_raw
        total_stock_twd = round(stock_twd_raw, 2)
        total_cash_twd = round(cash_twd_raw, 2)
        total_assets_twd = round(assets_twd_raw, 2)

        if assets_twd_raw > 0:
            actual_cash_pct = round(cash_twd_raw / assets_twd_raw * 100.0, 2)
            cash_drift_pct = round(actual_cash_pct - target_cash_pct, 2)
            deployable_excess_cash_twd = round(
                cash_twd_raw - (assets_twd_raw * target_cash_pct / 100.0),
                2,
            )

            for item in resolved_holdings:
                price = float(item["_rawPrice"])
                rate = float(item["_rate"])
                lot_size = int(item["lotSize"])
                target_pct = float(item["targetWeightPct"])

                val_twd_raw = item["quantity"] * price * rate
                current_weight_pct = round(val_twd_raw / assets_twd_raw * 100.0, 2)
                weight_drift_pct = round(current_weight_pct - target_pct, 2)
                if target_pct == 0:
                    relative_drift_pct = 0.0 if current_weight_pct == 0 else None
                else:
                    relative_drift_pct = round((current_weight_pct - target_pct) / target_pct * 100.0, 2)

                diff_twd = val_twd_raw - (assets_twd_raw * target_pct / 100.0)
                diff_native = diff_twd / rate
                if abs(diff_native) < 1e-9:
                    side = "none"
                    whole_shares = 0
                else:
                    side = "sell" if diff_native > 0 else "buy"
                    raw_shares = math.floor(abs(diff_native) / price)
                    whole_shares = (raw_shares // lot_size) * lot_size

                actionable_drift = bool(
                    whole_shares >= lot_size
                    and (
                        (target_pct == 0 and current_weight_pct > 0)
                        or (relative_drift_pct is not None and abs(relative_drift_pct) >= gap_threshold_pct)
                    )
                )
                if not actionable_drift:
                    within_tolerance_count += 1

                item["currentValueTwd"] = round(val_twd_raw, 2)
                item["currentWeightPct"] = current_weight_pct
                item["weightDriftPct"] = weight_drift_pct
                item["relativeDriftPct"] = relative_drift_pct
                item["rebalanceHeadroom"] = {
                    "side": side if whole_shares > 0 else "none",
                    "wholeShares": whole_shares,
                    "lotSize": lot_size,
                    "actionableDrift": actionable_drift,
                }

                if weight_drift_pct > 0.05:
                    overweight_chips.append({
                        "instrument": item["instrument"],
                        "currentWeightPct": current_weight_pct,
                        "targetWeightPct": item["targetWeightPct"],
                        "weightDriftPct": weight_drift_pct,
                        "unrealizedPlPct": item["unrealizedPlPct"],
                        "trimmableWholeShares": whole_shares if side == "sell" else 0,
                        "actionableDrift": actionable_drift,
                    })
                elif weight_drift_pct < -0.05:
                    underweight_room.append({
                        "instrument": item["instrument"],
                        "currentWeightPct": current_weight_pct,
                        "targetWeightPct": item["targetWeightPct"],
                        "weightDriftPct": weight_drift_pct,
                        "unrealizedPlPct": item["unrealizedPlPct"],
                        "addableWholeShares": whole_shares if side == "buy" else 0,
                        "actionableDrift": actionable_drift,
                    })

            overweight_chips.sort(key=lambda r: r["weightDriftPct"], reverse=True)
            underweight_room.sort(key=lambda r: r["weightDriftPct"])
        else:
            deployable_excess_cash_twd = 0.0

    holdings_headroom = [
        {k: v for k, v in item.items() if not k.startswith("_")}
        for item in resolved_holdings
    ]

    return {
        "valuationComplete": valuation_complete,
        "missingValuation": missing_valuation,
        "gapThresholdPct": gap_threshold_pct,
        "cashNative": cash_native,
        "targetCashWeightPct": round(target_cash_pct, 2),
        "unallocatedTargetWeightPct": unallocated_target_pct,
        "totalAssetsTwd": total_assets_twd,
        "totalStockTwd": total_stock_twd,
        "totalCashTwd": total_cash_twd,
        "actualCashWeightPct": actual_cash_pct,
        "cashDriftPct": cash_drift_pct,
        "deployableExcessCashTwd": deployable_excess_cash_twd,
        "activeHoldingCount": len(holdings_headroom),
        "withinToleranceCount": within_tolerance_count,
        "overweightTrimChips": overweight_chips,
        "underweightAddRoom": underweight_room,
        "holdingsHeadroom": holdings_headroom,
    }


def extract_missing_thesis_flags(
    investment_goal: dict | None,
    holding: dict | None = None,
    transactions: list[dict] | None = None,
) -> dict:
    """Detect missing optional portfolio-goal baseline without penalizing omitted trade notes."""
    goal = investment_goal if isinstance(investment_goal, dict) else {}
    strategy = str(goal.get("strategy") or "").strip()
    principles = str(goal.get("allocationPrinciples") or "").strip()
    missing_goal = not strategy and not principles
    return {
        "missingPortfolioGoal": missing_goal,
        "missingTradeReasons": False,
        "missingHoldingThesis": False,
        "missingInvalidationCondition": False,
        "hasAnyMissing": bool(missing_goal),
    }


def build_gatekeeper_cache_key(
    *,
    market: str,
    symbol: str,
    focus_tx_id: str | None,
    goal_updated_at: str | None,
    thesis_updated_at: str | None,
    latest_tx_id: str | None,
    tx_count: int,
    fiscal_period: str,
    lang: str,
    model: str,
    tx_digest: str = "",
    holding_digest: str = "",
    base_url: str = "",
    is_demo: bool = False,
) -> tuple:
    """Build the deterministic in-memory cache key (never includes apiKey, D-15)."""
    return (
        market,
        symbol,
        focus_tx_id,
        goal_updated_at,
        thesis_updated_at,
        latest_tx_id,
        tx_count,
        fiscal_period,
        lang,
        model,
        GATEKEEPER_SCHEMA_VERSION,
        tx_digest,
        holding_digest,
        base_url,
        bool(is_demo),
    )


def _dump_json(value: Any) -> str:
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)
    except (TypeError, ValueError):
        return str(value)


def build_gatekeeper_prompt(packet: dict, lang: str) -> list[dict]:
    """Assemble the 2-message supportive goal & headroom co-pilot prompt.

    The QuantGlass block is entirely absent when ``quantglassForecast`` is
    ``None`` (offline) — no substitute simulation is ever mentioned (D-11).
    """
    locale = _normalize_lang(lang)
    packet = packet if isinstance(packet, dict) else {}
    scope = str(packet.get("scope") or "instrument")
    system = (
        "You are a calm, supportive investment goal & portfolio headroom co-pilot helping the investor stay aligned with their stated investment goal, "
        "see what chips and adjustment headroom they currently have on hand, and decide what (if anything) deserves priority attention. "
        f"Respond ONLY in the requested UI locale: {locale}. "
        "NEVER expose raw internal field names (such as ma20DeviationPct, range252dPositionPct, reasonCat, execVsClosePct, reversalOf, weightDriftPct, unrealizedPlPct, portfolioHeadroom, goalAndHeadroomPriorities, or fundamentalsAndThesisCheck) in output prose; translate them into natural investment terms. "
        "Write each bullet directly as a natural, concise statement — do NOT add slogan-like prefixes or meta-labels (such as '降低精神占用的優先順序：', '降低追蹤負擔：', or '目標與配置對齊：'), and do NOT echo prompt instructions back to the user. "
        "Return a strict JSON object with ONLY these 2 keys: "
        '"goalAndHeadroomPriorities" (list of 1-4 concise, practical bullets covering: (a) alignment with the portfolio investment goal and target allocation, (b) available chips and adjustment headroom such as cash buffer vs target cash, unallocated weight room, overweight positions with profit cushions vs underweight room, and current price vs Fib entry / moving averages / 52-week range with neutral trade cost/pacing context, and (c) 1-2 calm priority actions — or explicitly stating that positions are within tolerance and no immediate action is needed), '
        '"fundamentalsAndThesisCheck" (list of 1-4 concise, factual bullets comparing latest financials, Reverse DCF expectations, valuation, and QuantGlass forecast when present against the holding thesis, invalidation conditions, or entry readiness, plus 1-2 concrete metrics worth watching next quarter). '
        "There is NO verdict, NO summary judgment, and NO third section. Do NOT pad bullets when data is sparse; write 1-2 pointed bullets if evidence is limited. "
        "NEVER scold, lecture, interrogate, grade, or treat the investor like a subordinate or subagent. "
        "Omitted or blank transaction notes, omitted trade reasons, and blank holding thesis fields are normal low-friction bookkeeping — NEVER mention missing transaction notes/reasons, NEVER tell the investor to fill in trade notes, and NEVER infer or assert that trades without notes were blind, impulsive, emotional, or undisciplined. "
        "Do NOT issue any pass/fail verdict, severity label, or dogmatic assertion (such as '嚴重瑕疵', '符合紀律', '輕微偏離', '判定嚴重偏離', 'severe flaw', 'minor deviation', 'aligned', '盲目追高', '缺乏紀律'). Present objective facts, chip headroom, and calm priority options only, leaving decisions to the investor. "
        "Cite only exact trade dates, prices, weights, cash balances, MA20/MA60 deviations, 52-week range position, Fib entry, macro values, "
        "QuantGlass forecast (only when present in the input), and financials/Reverse DCF numbers provided in the input; "
        "NEVER fabricate missing numbers. "
        "Transactions with isReversal=true or non-empty reversalOf are accounting adjustments to correct bookkeeping, NOT real market trades — NEVER criticize them as discipline flaws. "
        "When a focus transaction (focusTxId) is set, center the transaction context in goalAndHeadroomPriorities on that record while still keeping the full symbol and portfolio headroom picture. "
        f"{'This is a WHOLE-PORTFOLIO all-instruments summary: synthesize goal alignment, portfolio-wide cash and weight headroom, and top 1-3 priorities across ALL listed instruments together; each bullet must cite market:symbol and focus on the most actionable chip shifts or valuation gaps. Instruments with isWatchlist=true and quantity=null (zero transactions) are watchlist candidates tracked for potential entry — evaluate entry readiness, Fib/valuation buffer, and risk triggers rather than treating them as closed positions; closed positions are excluded from this summary. ' if scope == 'all' else ''}"
        "When missingThesisFlags.missingPortfolioGoal is true, gently note once that the portfolio investment goal is not set yet without lecturing, and base priorities on target weights, cash buffer, price levels, and financials. "
        "Do NOT include any investment disclaimer or boilerplate warning text. Output JSON only, with no markdown fences and no extra prose."
    )

    blocks: list[str] = []
    if scope == "all":
        instruments_detail = packet.get("instruments") or []
        blocks.append(
            "Scope (JSON):\n" + _dump_json({
                "scope": "all",
                "instrumentCount": len(instruments_detail),
            })
        )
        blocks.append("Portfolio investment goal (JSON):\n" + _dump_json(packet.get("investmentGoal") or {}))
        blocks.append("Portfolio chips & headroom snapshot (JSON):\n" + _dump_json(packet.get("portfolioHeadroom") or {}))
        blocks.append("Missing-baseline flags (JSON):\n" + _dump_json(packet.get("missingThesisFlags") or {}))
        macro = packet.get("macroSnapshot")
        if macro:
            blocks.append("Macro snapshot (JSON):\n" + _dump_json(macro))
        else:
            blocks.append("Macro unavailable")
        quantglass = packet.get("quantglassForecast")
        if quantglass is not None:
            blocks.append("QuantGlass AI forecast (JSON):\n" + _dump_json(quantglass))
        blocks.append("All instruments detail (JSON):\n" + _dump_json(instruments_detail))
    else:
        blocks.append(
            "Symbol/Market/Focus transaction:\n" + _dump_json({
                "symbol": packet.get("symbol"),
                "market": packet.get("market"),
                "yahooSymbol": packet.get("yahooSymbol"),
                "focusTxId": packet.get("focusTxId"),
                "isClosedPosition": packet.get("isClosedPosition"),
            })
        )
        blocks.append("Portfolio investment goal (JSON):\n" + _dump_json(packet.get("investmentGoal") or {}))
        blocks.append("Portfolio chips & headroom snapshot (JSON):\n" + _dump_json(packet.get("portfolioHeadroom") or {}))
        blocks.append(
            "Holding thesis & quantitative anchors (JSON):\n" + _dump_json(packet.get("holdingThesis") or {})
        )
        blocks.append("Missing-thesis flags (JSON):\n" + _dump_json(packet.get("missingThesisFlags") or {}))
        blocks.append(
            "Aligned transactions (JSON):\n" + _dump_json(packet.get("alignedTransactions") or [])
        )
        blocks.append("Latest technical snapshot (JSON):\n" + _dump_json(packet.get("technicalSnapshot") or {}))

        fib_entry = packet.get("fibEntry")
        if fib_entry:
            blocks.append("Fib entry (JSON):\n" + _dump_json(fib_entry))
        else:
            blocks.append("Fib entry unavailable")

        macro = packet.get("macroSnapshot")
        if macro:
            blocks.append("Macro snapshot (JSON):\n" + _dump_json(macro))
        else:
            blocks.append("Macro unavailable")

        margin = packet.get("marginBalance")
        if margin:
            blocks.append("Margin balance (JSON):\n" + _dump_json(margin))

        quantglass = packet.get("quantglassForecast")
        if quantglass is not None:
            blocks.append("QuantGlass AI forecast (JSON):\n" + _dump_json(quantglass))

        blocks.append("Latest financials (JSON):\n" + _dump_json(packet.get("latestFinancials") or {}))

    return [
        {"role": "system", "content": system},
        {"role": "user", "content": "\n\n".join(blocks)},
    ]


def parse_gatekeeper_response(raw_content: str | dict, lang: str) -> dict:
    """Parse the LLM reply into the strict 2-section gatekeeper contract (D-14).

    Accepts ``goalAndHeadroomPriorities`` / ``fundamentalsAndThesisCheck`` and
    legacy ``disciplineAndFlaws`` / ``financialsVsThesisGap``, returning ONLY
    ``{verdict, verdictSummary, disciplineAndFlaws, financialsVsThesisGap}``.
    Extra keys (including any hallucinated third section) are silently dropped.
    Raises ``ValueError`` on non-JSON / non-object payloads.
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

    accepted_keys = (
        "goalAndHeadroomPriorities",
        "fundamentalsAndThesisCheck",
        "disciplineAndFlaws",
        "financialsVsThesisGap",
    )
    if not any(k in payload for k in accepted_keys):
        raise ValueError("LLM response missing required gatekeeper fields")

    first_raw = (
        payload.get("goalAndHeadroomPriorities")
        if "goalAndHeadroomPriorities" in payload
        else payload.get("disciplineAndFlaws")
    )
    second_raw = (
        payload.get("fundamentalsAndThesisCheck")
        if "fundamentalsAndThesisCheck" in payload
        else payload.get("financialsVsThesisGap")
    )

    return {
        "verdict": "",
        "verdictSummary": "",
        "disciplineAndFlaws": _as_str_list(first_raw, no_data),
        "financialsVsThesisGap": _as_str_list(second_raw, no_data),
    }


# ──────────────────────────────────────────────────────────────────────────────
# In-memory report cache (process memory only, D-15)
# ──────────────────────────────────────────────────────────────────────────────

_gatekeeper_cache: dict[tuple, dict] = {}
_gatekeeper_cache_lock = threading.Lock()


def clear_gatekeeper_cache() -> None:
    """Clear all in-memory gatekeeper reports (deterministic unit testing)."""
    with _gatekeeper_cache_lock:
        _gatekeeper_cache.clear()


def _store_gatekeeper_cache(key: tuple, entry: dict) -> None:
    stored = copy.deepcopy(entry)
    with _gatekeeper_cache_lock:
        while len(_gatekeeper_cache) >= MAX_GATEKEEPER_CACHE_ENTRIES and key not in _gatekeeper_cache:
            oldest = next(iter(_gatekeeper_cache), None)
            if oldest is None:
                break
            _gatekeeper_cache.pop(oldest, None)
        _gatekeeper_cache[key] = stored


def _lookup_gatekeeper_cache(key: tuple) -> dict | None:
    with _gatekeeper_cache_lock:
        hit = _gatekeeper_cache.get(key)
        return copy.deepcopy(hit) if hit is not None else None


# ──────────────────────────────────────────────────────────────────────────────
# Condense helpers (prompt-size guards)
# ──────────────────────────────────────────────────────────────────────────────

def _condense_macro_snapshot(macro: Any) -> dict:
    if not isinstance(macro, dict):
        return {}
    condensed: dict[str, Any] = {}
    for name in _MACRO_SERIES_KEYS:
        series = macro.get(name)
        if not isinstance(series, dict):
            continue
        entry: dict[str, Any] = {}
        for key in ("value", "valueBps", "spot", "totalTrillions"):
            if series.get(key) is not None:
                entry["value"] = series.get(key)
                break
        for key in ("rating", "stance"):
            if series.get(key) is not None:
                entry["label"] = series.get(key)
                break
        if series.get("updatedAtIso") is not None:
            entry["updatedAtIso"] = series.get("updatedAtIso")
        if entry:
            condensed[name] = entry
    return condensed


def _condense_margin_balance(margin: Any) -> dict | None:
    if not isinstance(margin, dict):
        return None
    series = margin.get("series") if isinstance(margin.get("series"), list) else []
    points = [point for point in series if isinstance(point, dict)]
    return {
        "available": bool(margin.get("available")),
        "kind": margin.get("kind"),
        "label": margin.get("label"),
        "unit": margin.get("unit"),
        "latest": points[-1] if points else None,
        "seriesTail": points[-12:],
    }


def _default_financials_cache_getter(symbol: str, lang: str) -> dict | None:
    return get_cached_financials_summary(symbol, lang)


_PROGRESS_MESSAGES: dict[str, dict[str, str]] = {
    "zh-Hant": {
        "init_single": "檢查快取與帳本籌碼 ({target})…",
        "init_all": "準備全標的籌碼與目標盤點（共 {count} 檔標的，{tx_count} 筆紀錄）…",
        "cache_hit": "命中快取，直接載入盤點結果",
        "chart": "抓取 5 年日 K 線與對齊紀錄 ({yahoo})…",
        "fib": "計算費波那契進場參考價…",
        "macro": "抓取總經 5 指標快照…",
        "margin": "抓取融資融券餘額…",
        "qg_probe": "探測 QuantGlass AI 預測服務…",
        "qg_fetch": "QuantGlass 在線，抓取 AI 走勢預測…",
        "qg_offline": "QuantGlass 離線，略過 AI 預測",
        "fin_phase7": "整理最新財報與估值（沿用 Phase 7 財報快取）…",
        "fin_live": "整理最新財報與估值（抓取即時基本面與財報）…",
        "llm_single": "呼叫 LLM ({model}) 盤點籌碼餘裕與優先事項（{tx_count} 筆紀錄），等待模型回應…",
        "parsing": "收到模型回應，整理盤點建議…",
        "all_instruments_start": "平行抓取 {total} 檔標的 K 線、費波那契與基本面…",
        "all_instrument_done": "已打包標的 ({current}/{total})：{target}",
        "all_macro": "抓取總經 5 指標快照…",
        "all_qg_probe": "探測 QuantGlass AI 預測服務…",
        "all_qg_start": "QuantGlass 在線，平行抓取 {total} 檔標的 AI 預測…",
        "all_qg_done": "QuantGlass 預測 ({current}/{total})：{yahoo}",
        "all_qg_offline": "QuantGlass 離線，略過 AI 預測",
        "llm_all": "打包完成，呼叫 LLM ({model}) 盤點 {count} 檔標的籌碼餘裕與優先事項，等待模型回應…",
    },
    "zh-Hans": {
        "init_single": "检查缓存与账本筹码 ({target})…",
        "init_all": "准备全标的筹码与目标盘点（共 {count} 档标的，{tx_count} 笔记录）…",
        "cache_hit": "命中缓存，直接载入盘点结果",
        "chart": "抓取 5 年日 K 线与对齐记录 ({yahoo})…",
        "fib": "计算斐波那契进场参考价…",
        "macro": "抓取宏观 5 指标快照…",
        "margin": "抓取融资融券余额…",
        "qg_probe": "探测 QuantGlass AI 预测服务…",
        "qg_fetch": "QuantGlass 在线，抓取 AI 走势预测…",
        "qg_offline": "QuantGlass 离线，略过 AI 预测",
        "fin_phase7": "整理最新财报与估值（沿用 Phase 7 财报缓存）…",
        "fin_live": "整理最新财报与估值（抓取实时基本面与财报）…",
        "llm_single": "调用 LLM ({model}) 盘点筹码余裕与优先事项（{tx_count} 笔记录），等待模型响应…",
        "parsing": "收到模型响应，整理盘点建议…",
        "all_instruments_start": "并行抓取 {total} 档标的 K 线、斐波那契与基本面…",
        "all_instrument_done": "已打包标的 ({current}/{total})：{target}",
        "all_macro": "抓取宏观 5 指标快照…",
        "all_qg_probe": "探测 QuantGlass AI 预测服务…",
        "all_qg_start": "QuantGlass 在线，并行抓取 {total} 档标的 AI 预测…",
        "all_qg_done": "QuantGlass 预测 ({current}/{total})：{yahoo}",
        "all_qg_offline": "QuantGlass 离线，略过 AI 预测",
        "llm_all": "打包完成，调用 LLM ({model}) 盘点 {count} 档标的筹码余裕与优先事项，等待模型响应…",
    },
    "en": {
        "init_single": "Checking cache and portfolio headroom ({target})…",
        "init_all": "Preparing all-instruments headroom & goal check ({count} instruments, {tx_count} records)…",
        "cache_hit": "Cache hit — loading saved guidance",
        "chart": "Fetching 5y daily OHLCV & aligning records ({yahoo})…",
        "fib": "Computing Fibonacci entry price…",
        "macro": "Fetching 5-series macro snapshot…",
        "margin": "Fetching margin balance…",
        "qg_probe": "Probing QuantGlass AI forecast service…",
        "qg_fetch": "QuantGlass online — fetching AI forecast…",
        "qg_offline": "QuantGlass offline — skipping AI forecast",
        "fin_phase7": "Assembling financials (reusing Phase 7 cache)…",
        "fin_live": "Assembling financials (fetching live fundamentals & filing)…",
        "llm_single": "Calling LLM ({model}) to check headroom & priorities ({tx_count} records); waiting for response…",
        "parsing": "Response received; organizing priority guidance…",
        "all_instruments_start": "Fetching candles, Fibonacci & fundamentals for {total} instruments…",
        "all_instrument_done": "Bundled ({current}/{total}): {target}",
        "all_macro": "Fetching 5-series macro snapshot…",
        "all_qg_probe": "Probing QuantGlass AI forecast service…",
        "all_qg_start": "QuantGlass online — fetching AI forecasts ({total} instruments)…",
        "all_qg_done": "QuantGlass forecast ({current}/{total}): {yahoo}",
        "all_qg_offline": "QuantGlass offline — skipping AI forecast",
        "llm_all": "Bundle ready; calling LLM ({model}) for headroom & priorities across {count} instruments; waiting for response…",
    },
    "ja": {
        "init_single": "キャッシュと手元余力を確認中 ({target})…",
        "init_all": "全銘柄の目標整合・手元余力チェックを準備中（{count} 銘柄・{tx_count} 件）…",
        "cache_hit": "キャッシュヒット — 整理済みの提案を読込中",
        "chart": "5年日足データ取得と履歴照合 ({yahoo})…",
        "fib": "フィボナッチ参入価格を算出中…",
        "macro": "マクロ5指標スナップショット取得中…",
        "margin": "信用残高を取得中…",
        "qg_probe": "QuantGlass AI 予測サービスを確認中…",
        "qg_fetch": "QuantGlass オンライン — AI 予測を取得中…",
        "qg_offline": "QuantGlass オフライン — AI 予測を省略",
        "fin_phase7": "最新決算・バリュエーション整理（Phase 7 キャッシュ利用）…",
        "fin_live": "最新決算・バリュエーション整理（ライブ財務・開示取得）…",
        "llm_single": "LLM ({model}) で余力と優先事項を整理中（{tx_count} 件）、応答待ち…",
        "parsing": "モデル応答を受信、優先提案を整理中…",
        "all_instruments_start": "{total} 銘柄の日足・フィボナッチ・財務を並列取得中…",
        "all_instrument_done": "集約完了 ({current}/{total})：{target}",
        "all_macro": "マクロ5指標スナップショット取得中…",
        "all_qg_probe": "QuantGlass AI 予測サービスを確認中…",
        "all_qg_start": "QuantGlass オンライン — {total} 銘柄の AI 予測を並列取得中…",
        "all_qg_done": "QuantGlass 予測 ({current}/{total})：{yahoo}",
        "all_qg_offline": "QuantGlass オフライン — AI 予測を省略",
        "llm_all": "集約完了、LLM ({model}) で {count} 銘柄の余力と優先事項を整理中、応答待ち…",
    },
}


def _progress_text(locale: str, key: str, **fmt: Any) -> str:
    table = _PROGRESS_MESSAGES.get(locale) or _PROGRESS_MESSAGES["zh-Hant"]
    template = table.get(key) or _PROGRESS_MESSAGES["zh-Hant"].get(key, key)
    try:
        return template.format(**fmt)
    except Exception:
        return template


def _emit_progress(
    on_progress: Callable[[dict[str, Any]], None] | None,
    stage: str,
    message: str,
    **extra: Any,
) -> None:
    if not callable(on_progress):
        return
    payload: dict[str, Any] = {"stage": stage, "message": message}
    for k, v in extra.items():
        if v is not None:
            payload[k] = v
    try:
        on_progress(payload)
    except Exception:
        pass


# ──────────────────────────────────────────────────────────────────────────────
# Use-case entrypoint
# ──────────────────────────────────────────────────────────────────────────────

def run_discipline_gatekeeper(
    market: str,
    symbol: str,
    ledger: dict,
    *,
    focus_tx_id: str | None = None,
    lang: str = "zh-Hant",
    force_refresh: bool = False,
    base_url: str = "",
    model: str = "",
    api_key: str = "",
    chart_fetcher: Callable | None = None,
    fib_fetcher: Callable | None = None,
    macro_fetcher: Callable | None = None,
    fundamentals_fetcher: Callable | None = None,
    margin_fetcher: Callable | None = None,
    qg_health_prober: Callable | None = None,
    qg_forecast_fetcher: Callable | None = None,
    financials_cache_getter: Callable | None = None,
    filing_fetcher: Callable | None = None,
    llm_caller: Callable | None = None,
    is_demo: bool = False,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
) -> dict:
    """Run the full discipline-gatekeeper review and return the v1 contract.

    Cache-first ordering: the cache key is computed from ledger metadata
    plus the Phase 7 ``fiscalPeriod`` lookup only.  Market/QuantGlass ports
    run exclusively on a cache miss.  Never raises for single-source
    failures and never persists anything to disk.
    """
    api_key = api_key or ""
    ledger = ledger if isinstance(ledger, dict) else {}
    portfolio = ledger.get("portfolio") if isinstance(ledger.get("portfolio"), dict) else {}
    investment_goal_raw = portfolio.get("investmentGoal")
    investment_goal = investment_goal_raw if isinstance(investment_goal_raw, dict) else {
        "strategy": "",
        "allocationPrinciples": "",
        "updatedAt": None,
    }
    holdings = portfolio.get("holdings") if isinstance(portfolio.get("holdings"), list) else []
    all_transactions = ledger.get("transactions") if isinstance(ledger.get("transactions"), list) else []

    market_norm = str(market or "").strip().upper()
    base = _base_symbol(symbol)
    yahoo_symbol = to_portfolio_yahoo_symbol(market_norm, base)
    locale = _normalize_lang(lang)
    effective_base = (base_url or "").strip() or DEFAULT_LLM_BASE_URL
    effective_model = (model or "").strip() or DEFAULT_LLM_MODEL

    holding = next(
        (
            h for h in holdings
            if isinstance(h, dict)
            and str(h.get("market") or "").strip().upper() == market_norm
            and _base_symbol(h.get("symbol")) == base
        ),
        None,
    )
    is_closed_position = holding is None or (_finite_float(holding.get("quantity")) or 0.0) <= 0

    symbol_transactions = [
        tx for tx in all_transactions
        if isinstance(tx, dict)
        and str(tx.get("market") or "").strip().upper() == market_norm
        and _base_symbol(tx.get("symbol")) == base
    ]
    sorted_txs = sorted(symbol_transactions, key=_tx_sort_key)
    tx_total_count = len(sorted_txs)
    latest_tx_id = str(sorted_txs[-1].get("id") or "") or None if sorted_txs else None

    missing_flags = extract_missing_thesis_flags(investment_goal, holding, symbol_transactions)
    missing_data_notes: list[str] = []
    if tx_total_count == 0:
        missing_data_notes.append("no_transactions")

    goal_updated_at = investment_goal.get("updatedAt") if isinstance(investment_goal, dict) else None
    thesis_updated_at = holding.get("thesisUpdatedAt") if isinstance(holding, dict) else None

    # ── Step (0): Phase 7 fiscal-period lookup ONLY (no other port yet). ──
    _emit_progress(
        on_progress,
        "init",
        _progress_text(locale, "init_single", target=f"{market_norm}:{base}"),
        symbol=f"{market_norm}:{base}",
    )
    cache_getter = financials_cache_getter or _default_financials_cache_getter
    phase7_hit: dict | None = None
    try:
        hit = cache_getter(yahoo_symbol, locale)
        if isinstance(hit, dict):
            phase7_hit = hit
    except Exception:
        phase7_hit = None
    fiscal_period = str((phase7_hit or {}).get("fiscalPeriod") or "") if phase7_hit else ""

    # ── Step (0b): cache lookup keyed without any market/QuantGlass port. ──
    headroom_digest = _portfolio_headroom_digest(ledger)
    lookup_key = build_gatekeeper_cache_key(
        market=market_norm,
        symbol=base,
        focus_tx_id=focus_tx_id,
        goal_updated_at=goal_updated_at,
        thesis_updated_at=thesis_updated_at,
        latest_tx_id=latest_tx_id,
        tx_count=tx_total_count,
        fiscal_period=fiscal_period,
        lang=locale,
        model=effective_model,
        tx_digest=_tx_cache_digest(sorted_txs),
        holding_digest=f"{_holding_cache_digest(holding)}|{headroom_digest}",
        base_url=effective_base,
        is_demo=is_demo,
    )
    if not force_refresh:
        cached = _lookup_gatekeeper_cache(lookup_key)
        if cached is not None:
            cached["cached"] = True
            _emit_progress(on_progress, "cache_hit", _progress_text(locale, "cache_hit"))
            return cached

    # ── Shared error-shape builder (never echoes apiKey, D-03/D-15). ──
    def error_result(
        *,
        status_code: int,
        message: str,
        error_type: str,
        fiscal_period_value: str,
        financials_source: str,
        quantglass_used: bool,
        tx_included_count: int,
    ) -> dict:
        return {
            "ok": False,
            "statusCode": status_code,
            "error": _scrub_secret(message, api_key),
            "source": "error",
            "errorType": error_type,
            "missingThesisFlags": missing_flags,
            "missingDataNotes": list(missing_data_notes),
            "fiscalPeriod": fiscal_period_value,
            "financialsSource": financials_source,
            "quantglassUsed": quantglass_used,
            "txTotalCount": tx_total_count,
            "txIncludedCount": tx_included_count,
            "symbol": base,
            "market": market_norm,
            "yahooSymbol": yahoo_symbol,
            "lang": locale,
            "model": effective_model,
            "updatedAt": _now_iso(),
        }

    if focus_tx_id and not any(str(tx.get("id") or "") == focus_tx_id for tx in symbol_transactions):
        return error_result(
            status_code=400,
            message="focusTxId not found for symbol",
            error_type="invalid_request",
            fiscal_period_value=fiscal_period,
            financials_source="unavailable",
            quantglass_used=False,
            tx_included_count=0,
        )

    data_sources: list[str] = ["Ledger"]
    technical_snapshot: dict = {}
    aligned_transactions: list[dict] = []
    tx_included_count = 0
    bars: list[dict] = []

    # ── Step 1: 5y daily chart → technical snapshot + aligned transactions. ──
    _emit_progress(
        on_progress,
        "chart",
        _progress_text(locale, "chart", yahoo=yahoo_symbol),
        symbol=f"{market_norm}:{base}",
    )
    if chart_fetcher is not None:
        try:
            chart = chart_fetcher(yahoo_symbol)
            chart_bars = chart.get("bars") if isinstance(chart, dict) else None
            if isinstance(chart_bars, list) and chart_bars:
                bars = chart_bars
                technical_snapshot = compute_technical_snapshot(bars)
                data_sources.append("Yahoo 5y Daily OHLCV")
            else:
                raise ValueError("chart unavailable")
        except Exception:
            if "chart_unavailable" not in missing_data_notes:
                missing_data_notes.append("chart_unavailable")
            technical_snapshot = {}
            bars = []
    aligned_transactions, _total = align_transactions_to_bars(
        symbol_transactions, bars, focus_tx_id=focus_tx_id
    )
    tx_included_count = len(aligned_transactions)

    # ── Step 2: Fib entry. ──
    _emit_progress(on_progress, "fib", _progress_text(locale, "fib"))
    fib_entry: Any = None
    if fib_fetcher is not None:
        try:
            target_price = holding.get("longTermTargetPrice") if isinstance(holding, dict) else None
            fib_result = fib_fetcher(yahoo_symbol, target_price=target_price)
            if isinstance(fib_result, dict) and fib_result:
                fib_entry = fib_result
                data_sources.append("Fib Entry")
            else:
                raise ValueError("fib unavailable")
        except Exception:
            if "fib_unavailable" not in missing_data_notes:
                missing_data_notes.append("fib_unavailable")
            fib_entry = None

    # ── Step 3: Macro snapshot (condensed). ──
    _emit_progress(on_progress, "macro", _progress_text(locale, "macro"))
    macro_snapshot: dict = {}
    if macro_fetcher is not None:
        try:
            macro_raw = macro_fetcher()
            macro_snapshot = _condense_macro_snapshot(macro_raw)
            if macro_snapshot:
                data_sources.append("Macro 5-Series")
            else:
                raise ValueError("macro unavailable")
        except Exception:
            if "macro_unavailable" not in missing_data_notes:
                missing_data_notes.append("macro_unavailable")
            macro_snapshot = {}

    # ── Step 4: Margin balance (best-effort, condensed). ──
    _emit_progress(on_progress, "margin", _progress_text(locale, "margin"))
    margin_balance: dict | None = None
    if margin_fetcher is not None:
        try:
            margin_raw = margin_fetcher(yahoo_symbol)
            margin_balance = _condense_margin_balance(margin_raw)
            if margin_balance is None:
                raise ValueError("margin unavailable")
        except Exception:
            if "margin_unavailable" not in missing_data_notes:
                missing_data_notes.append("margin_unavailable")
            margin_balance = None

    # ── Step 5: QuantGlass forecast — online only, strictly no substitute. ──
    quantglass_forecast: Any = None
    quantglass_used = False
    if qg_health_prober is not None and qg_forecast_fetcher is not None:
        _emit_progress(on_progress, "quantglass", _progress_text(locale, "qg_probe"))
        try:
            health = qg_health_prober()
        except Exception:
            health = None
        if isinstance(health, dict) and health.get("online") is True:
            _emit_progress(on_progress, "quantglass", _progress_text(locale, "qg_fetch"))
            try:
                forecast = qg_forecast_fetcher(yahoo_symbol)
            except Exception:
                forecast = None
            if isinstance(forecast, dict) and forecast:
                quantglass_forecast = forecast
                quantglass_used = True
                data_sources.append("QuantGlass")
            else:
                if "quantglass_offline_skipped" not in missing_data_notes:
                    missing_data_notes.append("quantglass_offline_skipped")
        else:
            _emit_progress(on_progress, "quantglass", _progress_text(locale, "qg_offline"))
            if "quantglass_offline_skipped" not in missing_data_notes:
                missing_data_notes.append("quantglass_offline_skipped")
    elif qg_health_prober is not None or qg_forecast_fetcher is not None:
        _emit_progress(on_progress, "quantglass", _progress_text(locale, "qg_offline"))
        if "quantglass_offline_skipped" not in missing_data_notes:
            missing_data_notes.append("quantglass_offline_skipped")

    # ── Step 6: Latest financials (Phase 7 reuse, else live assembly). ──
    _emit_progress(
        on_progress,
        "financials",
        _progress_text(locale, "fin_phase7" if phase7_hit is not None else "fin_live"),
    )
    financials_source = "unavailable"
    latest_financials: dict[str, Any] = {}
    live_fundamentals: dict = {}
    live_reverse_dcf: dict = {}
    live_filing: dict | None = None
    if phase7_hit is not None:
        financials_source = "phase7_cache"
        fiscal_period = str(phase7_hit.get("fiscalPeriod") or fiscal_period)
        latest_financials = {
            "fiscalPeriod": fiscal_period,
            "financialsSource": financials_source,
            "reverseDcf": phase7_hit.get("reverseDcf"),
            "summary": phase7_hit.get("summary"),
            "marketExpectation": phase7_hit.get("marketExpectation"),
            "moatAndCapital": phase7_hit.get("moatAndCapital"),
            "qualityAndRisks": phase7_hit.get("qualityAndRisks"),
            "nextQuarterKpis": phase7_hit.get("nextQuarterKpis"),
        }
    else:
        fundamentals: Any = {}
        if fundamentals_fetcher is not None:
            try:
                fetched = fundamentals_fetcher(yahoo_symbol)
                fundamentals = fetched if isinstance(fetched, dict) else {}
            except Exception:
                fundamentals = {}
                if "fundamentals_unavailable" not in missing_data_notes:
                    missing_data_notes.append("fundamentals_unavailable")
        else:
            fundamentals = {}
        live_fundamentals = fundamentals
        live_reverse_dcf = compute_reverse_dcf(fundamentals)

        filing_fetcher_fn = filing_fetcher or fetch_market_filing
        filing_obj: dict | None = None
        try:
            try:
                filing_result = filing_fetcher_fn(yahoo_symbol, market_norm, timeout=10.0)
            except TypeError:
                filing_result = filing_fetcher_fn(yahoo_symbol, market_norm)
            if isinstance(filing_result, tuple):
                filing_obj = filing_result[0] if filing_result and isinstance(filing_result[0], dict) else None
            elif isinstance(filing_result, dict):
                filing_obj = filing_result
        except Exception:
            filing_obj = None
        live_filing = filing_obj

        filing_text = str((filing_obj or {}).get("text") or "").strip()
        if filing_obj is not None and filing_text:
            financials_source = "live_full_text"
            filing_excerpt = filing_text
            if not _has_valid_fundamentals(fundamentals) and "fundamentals_unavailable" not in missing_data_notes:
                missing_data_notes.append("fundamentals_unavailable")
        elif _has_valid_fundamentals(fundamentals):
            financials_source = "live_numbers_only"
            filing_excerpt = ""
            if "filing_unavailable" not in missing_data_notes:
                missing_data_notes.append("filing_unavailable")
        else:
            financials_source = "unavailable"
            filing_excerpt = ""
            if "filing_unavailable" not in missing_data_notes:
                missing_data_notes.append("filing_unavailable")
            if "fundamentals_unavailable" not in missing_data_notes:
                missing_data_notes.append("fundamentals_unavailable")

        fiscal_period = derive_fiscal_period(fundamentals, filing_obj)
        latest_financials = {
            "fiscalPeriod": fiscal_period,
            "financialsSource": financials_source,
            "reverseDcf": live_reverse_dcf,
            "fundamentals": fundamentals,
            "filingExcerpt": filing_excerpt,
            "filingMeta": (
                {
                    "source": filing_obj.get("source"),
                    "form": filing_obj.get("form"),
                    "filingDate": filing_obj.get("filingDate"),
                    "url": filing_obj.get("url"),
                }
                if isinstance(filing_obj, dict)
                else None
            ),
        }

    if financials_source == "phase7_cache":
        data_sources.append("Phase 7 Financials Cache")
    elif financials_source in ("live_full_text", "live_numbers_only"):
        data_sources.append("Live Fundamentals")

    # ── Prompt assembly (pinned packet layout). ──
    live_prices: dict[tuple[str, str], float] = {}
    snap_close = _finite_float(technical_snapshot.get("close"))
    if snap_close is not None and snap_close > 0:
        live_prices[(market_norm, base)] = snap_close
    portfolio_headroom = compute_portfolio_headroom(ledger, live_prices=live_prices)
    focus_holding_headroom = next(
        (
            item for item in (portfolio_headroom.get("holdingsHeadroom") or [])
            if item.get("market") == market_norm and item.get("symbol") == base
        ),
        None,
    )

    holding_packet: dict[str, Any] = {}
    if isinstance(holding, dict):
        holding_packet = {
            "thesis": holding.get("thesis"),
            "invalidationCondition": holding.get("invalidationCondition"),
            "targetWeightPct": holding.get("targetWeightPct"),
            "longTermTargetPrice": holding.get("longTermTargetPrice"),
            "averageCost": holding.get("averageCost"),
            "quantity": holding.get("quantity"),
            "headroom": focus_holding_headroom,
        }
    packet = {
        "symbol": base,
        "market": market_norm,
        "yahooSymbol": yahoo_symbol,
        "focusTxId": focus_tx_id,
        "isClosedPosition": is_closed_position,
        "investmentGoal": investment_goal,
        "portfolioHeadroom": portfolio_headroom,
        "holdingThesis": holding_packet,
        "missingThesisFlags": missing_flags,
        "alignedTransactions": [_compact_tx_for_prompt(r) for r in aligned_transactions],
        "technicalSnapshot": technical_snapshot,
        "fibEntry": fib_entry,
        "macroSnapshot": macro_snapshot,
        "marginBalance": margin_balance,
        "quantglassForecast": quantglass_forecast,
        "latestFinancials": latest_financials,
    }
    messages = build_gatekeeper_prompt(packet, locale)

    # ── LLM call (injected caller; key never logged/cached). ──
    caller = llm_caller or call_openai_compatible_chat
    try:
        validated_base = validate_llm_base_url(effective_base)
    except ValueError as exc:
        return error_result(
            status_code=400,
            message=str(exc),
            error_type="invalid_request",
            fiscal_period_value=fiscal_period,
            financials_source=financials_source,
            quantglass_used=quantglass_used,
            tx_included_count=tx_included_count,
        )

    try:
        _emit_progress(
            on_progress,
            "llm",
            _progress_text(locale, "llm_single", model=effective_model, tx_count=tx_included_count),
            model=effective_model,
        )
        raw_result = _call_llm_caller(
            caller, validated_base, api_key, effective_model, messages,
            timeout=GATEKEEPER_LLM_TIMEOUT_SEC, max_tokens=None,
        )
        _emit_progress(on_progress, "parsing", _progress_text(locale, "parsing"))
        content = _extract_llm_content(raw_result)
        if isinstance(content, dict):
            # _extract_llm_content only returns structured dicts for Phase 7
            # section payloads; gatekeeper payloads arrive as JSON strings.
            # A dict here is still parsed through the same 2-section parser.
            parsed = parse_gatekeeper_response(content, locale)
        else:
            parsed = parse_gatekeeper_response(str(content or ""), locale)
    except LLMUpstreamError as exc:
        status_code = int(exc.status_code or 502)
        return error_result(
            status_code=status_code,
            message=str(exc.message or exc) or "LLM upstream error",
            error_type=exc.error_type or _classify_status(status_code),
            fiscal_period_value=fiscal_period,
            financials_source=financials_source,
            quantglass_used=quantglass_used,
            tx_included_count=tx_included_count,
        )
    except ValueError as exc:
        return error_result(
            status_code=502,
            message=str(exc),
            error_type="invalid_response",
            fiscal_period_value=fiscal_period,
            financials_source=financials_source,
            quantglass_used=quantglass_used,
            tx_included_count=tx_included_count,
        )
    except (TimeoutError, OSError) as exc:
        if isinstance(exc, TimeoutError) or "timed out" in str(exc).lower():
            return error_result(
                status_code=504,
                message="LLM request timed out",
                error_type="timeout",
                fiscal_period_value=fiscal_period,
                financials_source=financials_source,
                quantglass_used=quantglass_used,
                tx_included_count=tx_included_count,
            )
        return error_result(
            status_code=502,
            message=f"LLM network error: {type(exc).__name__}",
            error_type="network_error",
            fiscal_period_value=fiscal_period,
            financials_source=financials_source,
            quantglass_used=quantglass_used,
            tx_included_count=tx_included_count,
        )
    except Exception as exc:  # pragma: no cover - defensive degradation
        return error_result(
            status_code=502,
            message=f"LLM call failed: {type(exc).__name__}",
            error_type="upstream_error",
            fiscal_period_value=fiscal_period,
            financials_source=financials_source,
            quantglass_used=quantglass_used,
            tx_included_count=tx_included_count,
        )

    result: dict[str, Any] = {
        "ok": True,
        "cached": False,
        "schemaVersion": GATEKEEPER_SCHEMA_VERSION,
        "market": market_norm,
        "symbol": base,
        "yahooSymbol": yahoo_symbol,
        "focusTxId": focus_tx_id,
        "isClosedPosition": is_closed_position,
        "lang": locale,
        "model": effective_model,
        "verdict": parsed["verdict"],
        "verdictSummary": parsed["verdictSummary"],
        "missingThesisFlags": missing_flags,
        "missingDataNotes": list(missing_data_notes),
        "dataSources": data_sources,
        "fiscalPeriod": fiscal_period,
        "financialsSource": financials_source,
        "quantglassUsed": quantglass_used,
        "txTotalCount": tx_total_count,
        "txIncludedCount": tx_included_count,
        "disciplineAndFlaws": parsed["disciplineAndFlaws"],
        "financialsVsThesisGap": parsed["financialsVsThesisGap"],
        "updatedAt": _now_iso(),
    }

    _store_gatekeeper_cache(lookup_key, result)
    return result


# ──────────────────────────────────────────────────────────────────────────────
# All-instruments summary review (scope=all)
# ──────────────────────────────────────────────────────────────────────────────

def _all_scope_key_digest(items: list[tuple[str, str]]) -> str:
    raw = "|".join(f"{k}={v}" for k, v in sorted(items))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def run_discipline_gatekeeper_all(
    ledger: dict,
    *,
    watchlist: list[dict] | None = None,
    lang: str = "zh-Hant",
    force_refresh: bool = False,
    base_url: str = "",
    model: str = "",
    api_key: str = "",
    chart_fetcher: Callable | None = None,
    fib_fetcher: Callable | None = None,
    macro_fetcher: Callable | None = None,
    fundamentals_fetcher: Callable | None = None,
    qg_health_prober: Callable | None = None,
    qg_forecast_fetcher: Callable | None = None,
    financials_cache_getter: Callable | None = None,
    llm_caller: Callable | None = None,
    is_demo: bool = False,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
) -> dict:
    """Whole-portfolio summary review: ONE LLM call packaging every instrument.

    Per-instrument packet: thesis/anchors/quantity, recent aligned trades,
    technical snapshot, Fib entry, and financials (Phase 7 cache when
    present, otherwise fundamentals numbers + Reverse DCF — filing text is
    intentionally not fetched per instrument in all-scope so one summary
    request stays bounded).  Macro is fetched once; QuantGlass health is
    probed once and stays entirely absent offline (no substitute, D-11).
    Reports live only in memory; apiKey never enters cache keys/logs (D-15).
    """
    api_key = api_key or ""
    ledger = ledger if isinstance(ledger, dict) else {}
    portfolio = ledger.get("portfolio") if isinstance(ledger.get("portfolio"), dict) else {}
    investment_goal_raw = portfolio.get("investmentGoal")
    investment_goal = investment_goal_raw if isinstance(investment_goal_raw, dict) else {
        "strategy": "", "allocationPrinciples": "", "updatedAt": None,
    }
    holdings = portfolio.get("holdings") if isinstance(portfolio.get("holdings"), list) else []
    all_transactions = ledger.get("transactions") if isinstance(ledger.get("transactions"), list) else []
    locale = _normalize_lang(lang)
    effective_base = (base_url or "").strip() or DEFAULT_LLM_BASE_URL
    effective_model = (model or "").strip() or DEFAULT_LLM_MODEL
    goal_updated_at = investment_goal.get("updatedAt") if isinstance(investment_goal, dict) else None

    # ── Instrument universe: active holdings (quantity > 0) in ledger order,
    #    followed by deduplicated watchlist items; closed positions are excluded. ──
    watchlist_by_key: dict[tuple[str, str], dict] = {}
    for w in (watchlist or []):
        if not isinstance(w, dict):
            continue
        parsed_wl = _parse_watchlist_symbol(w.get("symbol"))
        if not parsed_wl or parsed_wl in watchlist_by_key:
            continue
        watchlist_by_key[parsed_wl] = w

    instruments: list[tuple[str, str, dict | None, dict | None]] = []
    seen: set[tuple[str, str]] = set()
    for h in holdings:
        if not isinstance(h, dict):
            continue
        if (_finite_float(h.get("quantity")) or 0.0) <= 0:
            continue
        mkt = str(h.get("market") or "").strip().upper()
        base = _base_symbol(h.get("symbol"))
        if mkt not in _VALID_MARKETS or not base or (mkt, base) in seen:
            continue
        seen.add((mkt, base))
        instruments.append((mkt, base, h, watchlist_by_key.get((mkt, base))))

    for (mkt, base), w in watchlist_by_key.items():
        if (mkt, base) in seen:
            continue
        seen.add((mkt, base))
        instruments.append((mkt, base, None, w))

    instruments_truncated = len(instruments) > MAX_ALL_INSTRUMENTS_IN_PROMPT
    instruments = instruments[:MAX_ALL_INSTRUMENTS_IN_PROMPT]

    active_keys = {(mkt, base) for mkt, base, _h, _w in instruments}
    scoped_txs = [
        tx for tx in all_transactions
        if isinstance(tx, dict)
        and (str(tx.get("market") or "").strip().upper(), _base_symbol(tx.get("symbol"))) in active_keys
    ]
    tx_total_count = len(scoped_txs)
    sorted_all_txs = sorted(scoped_txs, key=_tx_sort_key)
    latest_tx_id = str(sorted_all_txs[-1].get("id") or "") or None if sorted_all_txs else None
    thesis_digest = _all_scope_key_digest([
        (f"{mkt}:{base}", str((h or {}).get("thesisUpdatedAt") or ""))
        for mkt, base, h, _w in instruments
    ])
    holding_digest = "|".join([
        _all_scope_key_digest([
            (
                f"{mkt}:{base}",
                "|".join([
                    str((h or {}).get("quantity") or ""),
                    str((h or {}).get("averageCost") or ""),
                    str((h or {}).get("targetWeightPct") or ""),
                    str((h or {}).get("longTermTargetPrice") or ""),
                    str((h or {}).get("thesisUpdatedAt") or ""),
                    "1" if w is not None else "0",
                    str((w or {}).get("name") or ""),
                ]),
            )
            for mkt, base, h, w in instruments
        ]),
        _portfolio_headroom_digest(ledger),
    ])
    instrument_keys = [f"{mkt}:{base}" for mkt, base, _h, _w in instruments]

    missing_flags = extract_missing_thesis_flags(investment_goal, None, scoped_txs)
    missing_data_notes: list[str] = []
    if tx_total_count == 0:
        missing_data_notes.append("no_transactions")
    if instruments_truncated:
        missing_data_notes.append("instruments_truncated")

    def error_result(
        *,
        status_code: int,
        message: str,
        error_type: str,
        quantglass_used: bool = False,
        fiscal_period_value: str = "",
        financials_source: str = "unavailable",
        tx_included_count_value: int = 0,
    ) -> dict:
        return {
            "ok": False, "statusCode": status_code, "error": _scrub_secret(message, api_key),
            "source": "error", "errorType": error_type,
            "scope": "all", "instrumentCount": len(instruments), "instruments": instrument_keys,
            "missingThesisFlags": missing_flags, "missingDataNotes": list(missing_data_notes),
            "fiscalPeriod": fiscal_period_value, "financialsSource": financials_source, "quantglassUsed": quantglass_used,
            "txTotalCount": tx_total_count, "txIncludedCount": tx_included_count_value,
            "symbol": "ALL", "market": "ALL", "yahooSymbol": "ALL",
            "lang": locale, "model": effective_model, "updatedAt": _now_iso(),
        }

    if not instruments:
        return error_result(status_code=400, message="no instruments to review", error_type="invalid_request")

    _emit_progress(
        on_progress,
        "init",
        _progress_text(locale, "init_all", count=len(instruments), tx_count=tx_total_count),
    )

    cache_getter = financials_cache_getter or _default_financials_cache_getter
    phase7_hits_by_symbol: dict[str, dict | None] = {}
    phase7_period_items: list[tuple[str, str]] = []
    for mkt, base, _h, _w in instruments:
        ysym = to_portfolio_yahoo_symbol(mkt, base)
        p7_hit: dict | None = None
        try:
            hit = cache_getter(ysym, locale)
            if isinstance(hit, dict):
                p7_hit = hit
        except Exception:
            p7_hit = None
        phase7_hits_by_symbol[f"{mkt}:{base}"] = p7_hit
        phase7_period_items.append((f"{mkt}:{base}", str((p7_hit or {}).get("fiscalPeriod") or "")))
    fiscal_period_digest = _all_scope_key_digest(phase7_period_items)

    lookup_key = build_gatekeeper_cache_key(
        market="ALL", symbol="ALL", focus_tx_id=None,
        goal_updated_at=goal_updated_at, thesis_updated_at=thesis_digest,
        latest_tx_id=latest_tx_id, tx_count=tx_total_count,
        fiscal_period=fiscal_period_digest, lang=locale, model=effective_model,
        tx_digest=_tx_cache_digest(sorted_all_txs),
        holding_digest=holding_digest,
        base_url=effective_base,
        is_demo=is_demo,
    )
    if not force_refresh:
        cached = _lookup_gatekeeper_cache(lookup_key)
        if cached is not None:
            cached["cached"] = True
            _emit_progress(on_progress, "cache_hit", _progress_text(locale, "cache_hit"))
            return cached

    data_sources: list[str] = ["Ledger"]
    detail: list[dict[str, Any]] = []
    fiscal_periods: list[str] = []
    any_chart = any_fib = any_phase7 = any_live = False
    tx_included_count = 0

    total_instruments = len(instruments)
    progress_lock = threading.Lock()
    done_instruments = 0
    _emit_progress(
        on_progress,
        "instruments",
        _progress_text(locale, "all_instruments_start", total=total_instruments),
        current=0,
        total=total_instruments,
    )

    def _fetch_instrument(item: tuple[str, str, dict | None, dict | None]) -> dict[str, Any]:
        nonlocal done_instruments
        mkt, base, holding, watch_item = item
        ysym = to_portfolio_yahoo_symbol(mkt, base)
        inst_txs = [
            tx for tx in all_transactions
            if isinstance(tx, dict)
            and str(tx.get("market") or "").strip().upper() == mkt
            and _base_symbol(tx.get("symbol")) == base
        ]
        local_missing: list[str] = []
        bars: list[dict] = []
        technical_snapshot: dict = {}
        got_chart = False
        if chart_fetcher is not None:
            try:
                chart = chart_fetcher(ysym)
                chart_bars = chart.get("bars") if isinstance(chart, dict) else None
                if isinstance(chart_bars, list) and chart_bars:
                    bars = chart_bars
                    technical_snapshot = compute_technical_snapshot(bars)
                    got_chart = True
                else:
                    raise ValueError("chart unavailable")
            except Exception:
                local_missing.append("chart_unavailable")
        aligned, _total = align_transactions_to_bars(inst_txs, bars, max_items=MAX_ALL_TXS_PER_INSTRUMENT)
        fib_entry: Any = None
        got_fib = False
        if fib_fetcher is not None:
            try:
                target_price = holding.get("longTermTargetPrice") if isinstance(holding, dict) else None
                fib_result = fib_fetcher(ysym, target_price=target_price)
                if isinstance(fib_result, dict) and fib_result:
                    fib_entry = fib_result
                    got_fib = True
                else:
                    raise ValueError("fib unavailable")
            except Exception:
                local_missing.append("fib_unavailable")
        financials_packet: dict[str, Any] | None = None
        got_phase7 = False
        got_live = False
        fp = ""
        phase7_hit = phase7_hits_by_symbol.get(f"{mkt}:{base}")
        if phase7_hit is not None:
            got_phase7 = True
            fp = str(phase7_hit.get("fiscalPeriod") or "")
            financials_packet = {
                "fiscalPeriod": fp, "financialsSource": "phase7_cache",
                "reverseDcf": phase7_hit.get("reverseDcf"),
                "summary": phase7_hit.get("summary"),
                "marketExpectation": phase7_hit.get("marketExpectation"),
                "moatAndCapital": phase7_hit.get("moatAndCapital"),
                "qualityAndRisks": phase7_hit.get("qualityAndRisks"),
                "nextQuarterKpis": phase7_hit.get("nextQuarterKpis"),
            }
        elif fundamentals_fetcher is not None:
            try:
                fetched = fundamentals_fetcher(ysym)
                fundamentals = fetched if isinstance(fetched, dict) else {}
            except Exception:
                fundamentals = {}
            if _has_valid_fundamentals(fundamentals):
                got_live = True
                fp = derive_fiscal_period(fundamentals, None)
                financials_packet = {
                    "fiscalPeriod": fp, "financialsSource": "live_numbers_only",
                    "reverseDcf": compute_reverse_dcf(fundamentals),
                    "fundamentals": fundamentals,
                }
            else:
                local_missing.append("fundamentals_unavailable")
        entry = {
            "market": mkt, "symbol": base, "yahooSymbol": ysym,
            "name": (holding or {}).get("name") or (watch_item or {}).get("name") or (inst_txs[0].get("name") if inst_txs else None),
            "quantity": (holding or {}).get("quantity"),
            "averageCost": (holding or {}).get("averageCost"),
            "targetWeightPct": (holding or {}).get("targetWeightPct"),
            "longTermTargetPrice": (holding or {}).get("longTermTargetPrice"),
            "thesis": (holding or {}).get("thesis"),
            "invalidationCondition": (holding or {}).get("invalidationCondition"),
            "thesisUpdatedAt": (holding or {}).get("thesisUpdatedAt"),
            "isWatchlist": watch_item is not None,
            "isClosedPosition": False,
            "transactionCount": len(inst_txs),
            "recentTransactions": [_compact_tx_for_prompt(r) for r in aligned],
            "technicalSnapshot": technical_snapshot,
            "fibEntry": fib_entry,
            "financials": financials_packet,
        }
        with progress_lock:
            done_instruments += 1
            current_done = done_instruments
        _emit_progress(
            on_progress,
            "instruments",
            _progress_text(
                locale,
                "all_instrument_done",
                current=current_done,
                total=total_instruments,
                target=f"{mkt}:{base}",
            ),
            current=current_done,
            total=total_instruments,
            symbol=f"{mkt}:{base}",
        )
        return {
            "entry": entry,
            "txIncluded": len(aligned),
            "gotChart": got_chart,
            "gotFib": got_fib,
            "gotPhase7": got_phase7,
            "gotLive": got_live,
            "fiscalPeriod": fp,
            "missing": local_missing,
        }

    with ThreadPoolExecutor(max_workers=min(6, len(instruments))) as pool:
        fetched_items = list(pool.map(_fetch_instrument, instruments))

    for rec in fetched_items:
        detail.append(rec["entry"])
        tx_included_count += rec["txIncluded"]
        any_chart = any_chart or rec["gotChart"]
        any_fib = any_fib or rec["gotFib"]
        any_phase7 = any_phase7 or rec["gotPhase7"]
        any_live = any_live or rec["gotLive"]
        fp = rec["fiscalPeriod"]
        if fp and fp not in fiscal_periods:
            fiscal_periods.append(fp)
        for code in rec["missing"]:
            if code not in missing_data_notes:
                missing_data_notes.append(code)

    if any_chart:
        data_sources.append("Yahoo 5y Daily OHLCV")
    if any_fib:
        data_sources.append("Fib Entry")

    macro_snapshot: dict = {}
    _emit_progress(on_progress, "macro", _progress_text(locale, "all_macro"))
    if macro_fetcher is not None:
        try:
            macro_snapshot = _condense_macro_snapshot(macro_fetcher())
            if macro_snapshot:
                data_sources.append("Macro 5-Series")
            else:
                raise ValueError("macro unavailable")
        except Exception:
            if "macro_unavailable" not in missing_data_notes:
                missing_data_notes.append("macro_unavailable")
            macro_snapshot = {}

    # QuantGlass: probe health ONCE; offline block entirely absent (D-11).
    quantglass_forecast: Any = None
    quantglass_used = False
    if qg_health_prober is not None and qg_forecast_fetcher is not None:
        _emit_progress(on_progress, "quantglass", _progress_text(locale, "all_qg_probe"))
        try:
            health = qg_health_prober()
        except Exception:
            health = None
        if isinstance(health, dict) and health.get("online") is True:
            qg_total = len(detail)
            qg_done = 0
            qg_lock = threading.Lock()
            _emit_progress(
                on_progress,
                "quantglass",
                _progress_text(locale, "all_qg_start", total=qg_total),
                current=0,
                total=qg_total,
            )

            def _fetch_qg(item: dict[str, Any]) -> tuple[str, dict | None]:
                nonlocal qg_done
                ysym = item["yahooSymbol"]
                try:
                    fc = qg_forecast_fetcher(ysym)
                except Exception:
                    fc = None
                with qg_lock:
                    qg_done += 1
                    cur_qg = qg_done
                _emit_progress(
                    on_progress,
                    "quantglass",
                    _progress_text(locale, "all_qg_done", current=cur_qg, total=qg_total, yahoo=ysym),
                    current=cur_qg,
                    total=qg_total,
                    symbol=ysym,
                )
                return ysym, fc if isinstance(fc, dict) and fc else None

            per_instrument: dict[str, Any] = {}
            with ThreadPoolExecutor(max_workers=min(4, len(detail))) as pool:
                for ysym, fc in pool.map(_fetch_qg, detail):
                    if fc is not None:
                        per_instrument[ysym] = fc
            if per_instrument:
                quantglass_forecast = {"perInstrument": per_instrument}
                quantglass_used = True
                data_sources.append("QuantGlass")
            elif "quantglass_offline_skipped" not in missing_data_notes:
                missing_data_notes.append("quantglass_offline_skipped")
        else:
            _emit_progress(on_progress, "quantglass", _progress_text(locale, "all_qg_offline"))
            if "quantglass_offline_skipped" not in missing_data_notes:
                missing_data_notes.append("quantglass_offline_skipped")
    elif qg_health_prober is not None or qg_forecast_fetcher is not None:
        _emit_progress(on_progress, "quantglass", _progress_text(locale, "all_qg_offline"))
        if "quantglass_offline_skipped" not in missing_data_notes:
            missing_data_notes.append("quantglass_offline_skipped")

    if any_phase7:
        data_sources.append("Phase 7 Financials Cache")
    if any_live:
        data_sources.append("Live Fundamentals")
    financials_source = "live_numbers_only" if any_live else ("phase7_cache" if any_phase7 else "unavailable")
    fiscal_period_joined = ", ".join(fiscal_periods)

    live_prices_all: dict[tuple[str, str], float] = {}
    for item in detail:
        snap = item.get("technicalSnapshot") if isinstance(item.get("technicalSnapshot"), dict) else {}
        close_px = _finite_float(snap.get("close"))
        if close_px is not None and close_px > 0:
            live_prices_all[(str(item.get("market") or ""), str(item.get("symbol") or ""))] = close_px
    portfolio_headroom = compute_portfolio_headroom(ledger, live_prices=live_prices_all)

    packet = {
        "scope": "all",
        "investmentGoal": investment_goal,
        "portfolioHeadroom": portfolio_headroom,
        "instruments": detail,
        "missingThesisFlags": missing_flags,
        "macroSnapshot": macro_snapshot,
        "quantglassForecast": quantglass_forecast,
    }
    messages = build_gatekeeper_prompt(packet, locale)

    caller = llm_caller or call_openai_compatible_chat
    try:
        validated_base = validate_llm_base_url(effective_base)
    except ValueError as exc:
        return error_result(
            status_code=400, message=str(exc), error_type="invalid_request", quantglass_used=quantglass_used,
            fiscal_period_value=fiscal_period_joined, financials_source=financials_source, tx_included_count_value=tx_included_count,
        )
    try:
        _emit_progress(
            on_progress,
            "llm",
            _progress_text(locale, "llm_all", model=effective_model, count=len(detail)),
            model=effective_model,
        )
        raw_result = _call_llm_caller(
            caller, validated_base, api_key, effective_model, messages,
            timeout=GATEKEEPER_LLM_TIMEOUT_SEC, max_tokens=None,
        )
        _emit_progress(on_progress, "parsing", _progress_text(locale, "parsing"))
        content = _extract_llm_content(raw_result)
        parsed = parse_gatekeeper_response(content, locale) if isinstance(content, dict) else parse_gatekeeper_response(str(content or ""), locale)
    except LLMUpstreamError as exc:
        status_code = int(exc.status_code or 502)
        return error_result(
            status_code=status_code, message=str(exc.message or exc) or "LLM upstream error",
            error_type=exc.error_type or _classify_status(status_code), quantglass_used=quantglass_used,
            fiscal_period_value=fiscal_period_joined, financials_source=financials_source, tx_included_count_value=tx_included_count,
        )
    except ValueError as exc:
        return error_result(
            status_code=502, message=str(exc), error_type="invalid_response", quantglass_used=quantglass_used,
            fiscal_period_value=fiscal_period_joined, financials_source=financials_source, tx_included_count_value=tx_included_count,
        )
    except (TimeoutError, OSError) as exc:
        timed_out = isinstance(exc, TimeoutError) or "timed out" in str(exc).lower()
        return error_result(
            status_code=504 if timed_out else 502,
            message="LLM request timed out" if timed_out else f"LLM network error: {type(exc).__name__}",
            error_type="timeout" if timed_out else "network_error", quantglass_used=quantglass_used,
            fiscal_period_value=fiscal_period_joined, financials_source=financials_source, tx_included_count_value=tx_included_count,
        )
    except Exception as exc:  # pragma: no cover - defensive degradation
        return error_result(
            status_code=502, message=f"LLM call failed: {type(exc).__name__}", error_type="upstream_error", quantglass_used=quantglass_used,
            fiscal_period_value=fiscal_period_joined, financials_source=financials_source, tx_included_count_value=tx_included_count,
        )

    result: dict[str, Any] = {
        "ok": True, "cached": False, "schemaVersion": GATEKEEPER_SCHEMA_VERSION,
        "scope": "all", "instrumentCount": len(detail), "instruments": instrument_keys,
        "market": "ALL", "symbol": "ALL", "yahooSymbol": "ALL",
        "focusTxId": None, "isClosedPosition": False,
        "lang": locale, "model": effective_model,
        "verdict": parsed["verdict"], "verdictSummary": parsed["verdictSummary"],
        "missingThesisFlags": missing_flags,
        "missingDataNotes": list(missing_data_notes),
        "dataSources": data_sources,
        "fiscalPeriod": fiscal_period_joined,
        "financialsSource": financials_source,
        "quantglassUsed": quantglass_used,
        "txTotalCount": tx_total_count, "txIncludedCount": tx_included_count,
        "disciplineAndFlaws": parsed["disciplineAndFlaws"],
        "financialsVsThesisGap": parsed["financialsVsThesisGap"],
        "updatedAt": _now_iso(),
    }
    _store_gatekeeper_cache(lookup_key, result)
    return result
