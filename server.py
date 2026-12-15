#!/usr/bin/env python3
"""投資決策平台 — static file server + live market data proxy (zero dependencies).

Run:  python server.py            (port 4173, serves ./site/public)
      python server.py --port 8080

Endpoints
  GET  /api/chart?symbol=2330.TW&interval=1d|1wk|1mo&range=5y
  GET  /api/quotes?symbols=2330.TW,TXF,NVDA,SOX,SPX,USD/TWD,US10Y,VIX
  GET  /api/macro
  GET  /api/fib-entry?symbol=NVDA&target_price=&base_price=
  GET  /api/qg/health
  GET  /api/qg/forecast/stream?symbol=NVDA&timeframe=1d&horizon=30&model_ids=...&live=true
  POST /api/qg/start
  POST /api/shutdown
  GET  /api/health
  GET  /api/watchlist/news
  POST /api/watchlist/news/translate
  POST /api/watchlist/financials/summary
  POST /api/watchlist/financials/test-connection
  POST /api/watchlist/financials/models
  POST /api/portfolio/gatekeeper/review
  POST /api/portfolio/gatekeeper/review/stream

Data source: Yahoo Finance v8 chart API, in-memory TTL cache (60 s).
"""
from __future__ import annotations

import argparse
import contextlib
import csv
import http.client
import http.cookiejar
import io
import json
import math
import os
import queue
import re
import socket
import subprocess
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# Watchlist news module
from watchlist_news import build_watchlist_news, translate_article_summary
from watchlist_financials import build_watchlist_financials_summary, get_cached_financials_summary, list_llm_models, test_llm_connection
from discipline_gatekeeper import run_discipline_gatekeeper, run_discipline_gatekeeper_all

ROOT = Path(__file__).resolve().parent
STATIC_DIR = ROOT / "site" / "public"
LOCALES_DIR = STATIC_DIR / "locales"
DATA_DIR = Path(os.environ.get("APP_DATA_DIR", str(ROOT))).expanduser()
DATA_DIR.mkdir(parents=True, exist_ok=True)
STATE_FILE = DATA_DIR / "saved_state.json"
_state_lock = threading.Lock()
WATCHLIST_FILE = DATA_DIR / "watchlist.json"
_watchlist_lock = threading.Lock()
PORTFOLIO_FILE = DATA_DIR / "portfolio_ledger.json"
_portfolio_lock = threading.Lock()
KRONOS_PARAMS_FILE = DATA_DIR / "kronos_params.json"
_kronos_params_lock = threading.Lock()


def _persist_kronos_params(params: dict | None) -> None:
    with _kronos_params_lock:
        current = {"version": 1, "models": {}}
        try:
            loaded = json.loads(KRONOS_PARAMS_FILE.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and isinstance(loaded.get("models"), dict):
                current = loaded
        except FileNotFoundError:
            pass
        except (OSError, json.JSONDecodeError) as exc:
            raise RuntimeError(f"無法讀取 Kronos 設定檔：{exc}") from exc
        models = dict(current.get("models") or {})
        if params is None:
            models.pop("kronos-small", None)
        else:
            models["kronos-small"] = params
        if not models:
            with contextlib.suppress(FileNotFoundError):
                KRONOS_PARAMS_FILE.unlink()
            return
        document = {"version": 1, "updated_at": datetime.now(timezone.utc).isoformat(), "models": models}
        encoded = json.dumps(document, ensure_ascii=False, indent=2, allow_nan=False)
        tmp_file = KRONOS_PARAMS_FILE.with_name(KRONOS_PARAMS_FILE.name + ".tmp")
        tmp_file.write_text(encoded + "\\n", encoding="utf-8")
        os.replace(tmp_file, KRONOS_PARAMS_FILE)
VALID_PORTFOLIO_MARKETS = ("TW", "TWO", "US", "JP")
PORTFOLIO_MARKET_CURRENCY = {"TW": "TWD", "TWO": "TWD", "US": "USD", "JP": "JPY"}
VALID_PORTFOLIO_CURRENCIES = ("TWD", "USD", "JPY")
DEFAULT_MARKET_MIN_SHARES = {"TW": 1, "TWO": 1, "US": 1, "JP": 100}
VALID_PORTFOLIO_TX_REASON_CATS = ("open_position", "add_position", "reduce_position", "take_profit", "stop_loss", "recurring_buy", "other")
_PORTFOLIO_TX_ID_RE = re.compile(r"^tx_\d{8}T\d{6}Z_[0-9a-z]{6}$")
PORTFOLIO_GOAL_MAX_LEN = 4000
HOLDING_THESIS_MAX_LEN = 1000
def _resolve_forecast_engine_root() -> Path:
    for env_key in ("FORECAST_ENGINE_ROOT", "PRICE_PREDICTION_ROOT"):
        val = os.environ.get(env_key, "").strip()
        if val:
            return Path(val)
    embedded = ROOT / "forecast_engine"
    sibling = ROOT.parent / "price_prediction"
    if _venv_python(embedded, ".venv-gateway").is_file():
        return embedded
    if _venv_python(sibling, ".venv-gateway").is_file():
        return sibling
    if embedded.is_dir():
        return embedded
    return sibling


def _venv_python(root: Path, venv_dir: str) -> Path:
    if sys.platform == "win32":
        return root / venv_dir / "Scripts" / "python.exe"
    return root / venv_dir / "bin" / "python"


PRICE_PREDICTION_ROOT = _resolve_forecast_engine_root()
QUANTGLASS_URL = os.environ.get("QUANTGLASS_URL", "http://mt-gateway:8000").rstrip("/")
QUANTGLASS_KRONOS_URL = os.environ.get("QUANTGLASS_KRONOS_URL", "http://mt-kronos:8004").rstrip("/")
QUANTGLASS_MANAGED_EXTERNALLY = os.environ.get("QUANTGLASS_MANAGED_EXTERNALLY", "").strip().lower() in {"1", "true", "yes"}
QUANTGLASS_MODELS = ("kronos-small",)
QUANTGLASS_WORKER_PORTS: dict[str, int] = {"kronos": 8004}
QUANTGLASS_SERVICES: tuple[tuple[str, str, str, int, str], ...] = (
    ("kronos", ".venv-kronos", "workers.kronos_worker.app:app", 8004, "/health"),
    ("gateway", ".venv-gateway", "gateway.app:app", 8000, "/api/health"),
)


def _has_quantglass_venvs(root: Path) -> bool:
    return root.is_dir() and all(
        _venv_python(root, venv_dir).is_file()
        for _name, venv_dir, _app, _port, _hp in QUANTGLASS_SERVICES
    )
CACHE_TTL = 60.0
MACRO_CACHE_TTL = 300.0
ANALYST_TARGET_TTL = 21600.0  # 6 hours
ANALYST_NEGATIVE_TTL = 600.0  # 10 minutes for unavailable/transient failures
MARGIN_CACHE_TTL = 21600.0  # 6 hours
MARGIN_NEGATIVE_TTL = 600.0  # 10 minutes for unavailable/transient failures
UPSTREAM_TIMEOUT = 10.0
QG_SSE_TIMEOUT = 300.0
QG_START_GRACE_SEC = 120.0
VALID_QG_TIMEFRAMES = {"1m", "5m", "15m", "1h", "4h", "1d"}
FIB_RATIOS: tuple[float, ...] = (0.0, 0.236, 0.382, 0.5, 0.618, 0.786, 1.0, 1.618, 2.618)
FIB_LABELS: tuple[str, ...] = ("0", "0.236", "0.382", "0.5", "0.618", "0.786", "1", "1.618", "2.618")
ABOVE_TARGET_CAP_GRID = 5.0  # 0.786 Fibonacci level
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
YAHOO_HOSTS = ("https://query1.finance.yahoo.com", "https://query2.finance.yahoo.com")

# Internal display symbol -> Yahoo symbol
SYMBOL_MAP: dict[str, str] = {
    "TXF": "^TWII",       # 台指期 proxied by TAIEX spot index
    "TAIEX": "^TWII",
    "TWII": "^TWII",
    "SOX": "^SOX",
    "SPX": "^GSPC",
    "GSPC": "^GSPC",
    "NDX": "^NDX",
    "DJI": "^DJI",
    "USD/TWD": "TWD=X",
    "USDTWD": "TWD=X",
    "US10Y": "^TNX",
    "TNX": "^TNX",
    "VIX": "^VIX",
    "DXY": "DX-Y.NYB",
    "KOSPI": "^KS11",
    "KS11": "^KS11",
    "WTI": "CL=F",
    "OIL": "CL=F",
    "CL": "CL=F",
    "GOLD": "GC=F",
    "XAU": "GC=F",
    "GC": "GC=F",
    "BTC": "BTC-USD",
    "BITCOIN": "BTC-USD",
    "N225": "^N225",
    "NK225": "^N225",
    "NIKKEI": "^N225",
    "NIKKEI225": "^N225",
}
VALID_INTERVALS = {"1d", "1wk", "1mo"}
VALID_RANGES = {"1mo", "3mo", "6mo", "1y", "2y", "5y", "10y", "ytd", "max"}
SYMBOL_RE = re.compile(r"^[A-Za-z0-9^=.\-/:]{1,20}$")
VALID_LOCALES = frozenset({"zh-Hant", "en", "ja", "zh-Hans"})
LOCALE_CODE_RE = re.compile(r"^[a-z]{2}(?:-[A-Za-z]{2,4})?$")


def _normalize_raw_symbol(symbol: str) -> str:
    s = unicodedata.normalize("NFKC", symbol).strip().upper()
    s = re.sub(r"\s*:\s*", ":", s)
    m = re.fullmatch(r"(?:TYO|TSE|JP|JPX):([0-9A-Z]{4})", s)
    if m:
        return f"{m.group(1)}.T"
    m = re.fullmatch(r"(?:TW|TWSE|TPE):(\d{4,6}[A-Z]?)", s)
    if m:
        return f"{m.group(1)}.TW"
    m = re.fullmatch(r"(?:TWO|TPEX|OTC):(\d{4,6}[A-Z]?)", s)
    if m:
        return f"{m.group(1)}.TWO"
    m = re.fullmatch(r"([0-9A-Z]{4})\.(?:JP|TYO|TSE|JPX)", s)
    if m:
        return f"{m.group(1)}.T"
    if re.fullmatch(r"\d(?=[0-9A-Z]*[A-Z])[0-9A-Z]{3}", s):
        return f"{s}.T"
    return s


def to_yahoo(symbol: str) -> str:
    s = _normalize_raw_symbol(symbol)
    if s in SYMBOL_MAP:
        return SYMBOL_MAP[s]
    if re.fullmatch(r"\d{4,6}[A-Z]?", s):       # Taiwan numeric code, e.g. 2330 / 00878 / 00632R
        return s + ".TW"
    return s


_resolved: dict[str, str] = {}


def resolve_yahoo(symbol: str) -> str:
    """Map to a Yahoo symbol; bare 4-digit codes probe .TW -> .TWO -> .T (TSE)."""
    norm = _normalize_raw_symbol(symbol)
    if norm in SYMBOL_MAP:
        return SYMBOL_MAP[norm]
    if re.fullmatch(r"\d{4}", norm):
        cache_key = norm
        candidates = [f"{norm}.TW", f"{norm}.TWO", f"{norm}.T"]
    elif re.fullmatch(r"\d{4,6}[A-Z]?", norm):
        cache_key = norm
        candidates = [f"{norm}.TW", f"{norm}.TWO"]
    elif norm.endswith(".TW"):
        cache_key = norm
        candidates = [norm, norm[:-3] + ".TWO"]
    else:
        return norm

    if cache_key in _resolved:
        return _resolved[cache_key]
    last: UpstreamError | None = None
    for cand in candidates:
        try:
            if parse_bars(fetch_yahoo_chart(cand, "1d", "5d")):
                _resolved[cache_key] = cand
                return cand
            last = UpstreamError(404, f"no data for {cand}")
        except UpstreamError as e:
            if e.status != 404:
                raise
            last = e
    raise UpstreamError(404, f"unknown symbol {symbol} (tried {', '.join(candidates)})") from last


# ---------------------------------------------------------------- cache / fetch
_cache: dict[str, tuple[float, object]] = {}
_cache_lock = threading.Lock()


class UpstreamError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _http_text(url: str, extra_headers: dict[str, str] | None = None, timeout: float = UPSTREAM_TIMEOUT) -> str:
    headers = {"User-Agent": USER_AGENT, "Accept": "*/*"}
    if extra_headers:
        headers.update(extra_headers)
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def _http_json(url: str, extra_headers: dict[str, str] | None = None, timeout: float = UPSTREAM_TIMEOUT) -> dict:
    headers = {"Accept": "application/json"}
    if extra_headers:
        headers.update(extra_headers)
    return json.loads(_http_text(url, extra_headers=headers, timeout=timeout))


def _cached(key: str, ttl: float, loader):
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and now - hit[0] < ttl:
            return hit[1]
    val = loader()
    with _cache_lock:
        _cache[key] = (time.monotonic(), val)
    return val


def fetch_yahoo_chart(ysym: str, interval: str, rng: str) -> dict:
    key = f"{ysym}|{interval}|{rng}"
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and now - hit[0] < CACHE_TTL:
            return hit[1]  # type: ignore[return-value]

    q = urllib.parse.urlencode({"interval": interval, "range": rng, "includePrePost": "false", "events": "div,split"})
    path = f"/v8/finance/chart/{urllib.parse.quote(ysym, safe='')}?{q}"
    last_err: Exception | None = None
    for host in YAHOO_HOSTS:
        try:
            data = _http_json(host + path)
            break
        except urllib.error.HTTPError as e:
            if e.code == 404:
                raise UpstreamError(404, f"unknown symbol {ysym}") from e
            if e.code == 429:
                raise UpstreamError(429, f"rate limited by upstream for {ysym}") from e
            last_err = e
        except Exception as e:  # network / timeout / json
            last_err = e
    else:
        raise UpstreamError(502, f"upstream fetch failed for {ysym}: {last_err}")

    chart = data.get("chart") or {}
    if chart.get("error"):
        err = chart["error"]
        code = 404 if (err.get("code") or "").lower() == "not found" else 502
        raise UpstreamError(code, f"{ysym}: {err.get('description') or err.get('code')}")
    result = (chart.get("result") or [None])[0]
    if not result:
        raise UpstreamError(404, f"no data for {ysym}")

    with _cache_lock:
        _cache[key] = (time.monotonic(), result)
    return result


# ---------------------------------------------------------------- normalisation
def _round(v, nd=4):
    return None if v is None else round(float(v), nd)


def parse_bars(result: dict) -> list[dict]:
    meta = result.get("meta") or {}
    tz = timezone(timedelta(seconds=int(meta.get("gmtoffset") or 0)))
    ts = result.get("timestamp") or []
    quote = ((result.get("indicators") or {}).get("quote") or [{}])[0]
    o, h, l, c, v = (quote.get(k) or [] for k in ("open", "high", "low", "close", "volume"))
    def ok(x) -> bool:
        return isinstance(x, (int, float)) and math.isfinite(x) and x > 0

    by_date: dict[str, dict] = {}
    for i, t in enumerate(ts):
        if t is None:
            continue
        op, hi, lo, cl = (arr[i] if i < len(arr) else None for arr in (o, h, l, c))
        if not (ok(op) and ok(hi) and ok(lo) and ok(cl)):
            continue                              # drop null / NaN / zero bars entirely
        vol = v[i] if i < len(v) else None
        date = datetime.fromtimestamp(t, tz).strftime("%Y-%m-%d")
        by_date[date] = {                         # later duplicate (live bar) wins
            "date": date,
            "time": int(t),
            "open": _round(op),
            "high": _round(max(hi, op, cl)),
            "low": _round(min(lo, op, cl)),
            "close": _round(cl),
            "volume": int(vol) if isinstance(vol, (int, float)) and math.isfinite(vol) and vol > 0 else 0,
        }
    bars = [by_date[d] for d in sorted(by_date)]
    # Yahoo appends a trailing "live" bar (stamped with regularMarketTime) to weekly/monthly
    # series; fold it into the period it belongs to so there is exactly one bar per period.
    interval = meta.get("dataGranularity")
    if interval in ("1wk", "1mo") and len(bars) >= 2:
        prev, last = bars[-2], bars[-1]
        same = (
            last["time"] - prev["time"] < 7 * 86400
            if interval == "1wk"
            else last["date"][:7] == prev["date"][:7]
        )
        if same:
            prev["close"] = last["close"]
            prev["high"] = max(prev["high"], last["high"])
            prev["low"] = min(prev["low"], last["low"])
            prev["volume"] = max(prev["volume"], last["volume"])
            bars.pop()
    return bars


def build_quote(symbol: str) -> dict:
    """Spot / prevClose / change derived from recent DAILY bars (correct for any chart interval)."""
    ysym = resolve_yahoo(symbol)
    result = fetch_yahoo_chart(ysym, "1d", "5d")
    meta = result.get("meta") or {}
    bars = parse_bars(result)
    tzoff = int(meta.get("gmtoffset") or 0)
    tz = timezone(timedelta(seconds=tzoff))
    spot = meta.get("regularMarketPrice")
    mtime = meta.get("regularMarketTime")
    if spot is None and bars:
        spot = bars[-1]["close"]
    if mtime is None and bars:
        mtime = bars[-1]["time"]
    mdate = datetime.fromtimestamp(mtime, tz).strftime("%Y-%m-%d") if mtime else None

    prev = None
    if bars:
        if bars[-1]["date"] == mdate and len(bars) >= 2:
            prev = bars[-2]["close"]
        elif bars[-1]["date"] != mdate:
            prev = bars[-1]["close"]
    if prev is None:
        prev = meta.get("previousClose") or meta.get("chartPreviousClose")

    chg = (spot - prev) if (spot is not None and prev) else None
    updated = datetime.fromtimestamp(mtime, tz) if mtime else None
    return {
        "symbol": symbol,
        "yahooSymbol": ysym,
        "name": meta.get("shortName") or meta.get("longName") or ysym,
        "exchange": meta.get("fullExchangeName") or meta.get("exchangeName"),
        "currency": meta.get("currency"),
        "spot": _round(spot),
        "prevClose": _round(prev),
        "chg": _round(chg),
        "chgPct": _round(chg / prev * 100, 4) if chg is not None else None,
        "dayHigh": _round(meta.get("regularMarketDayHigh")),
        "dayLow": _round(meta.get("regularMarketDayLow")),
        "volume": meta.get("regularMarketVolume"),
        "regularMarketTime": mtime,
        "updatedAt": updated.isoformat() if updated else None,
        "updatedAtLocal": updated.strftime("%m-%d %H:%M") if updated else None,
        "exchangeTimezone": meta.get("exchangeTimezoneName"),
        "gmtoffset": tzoff,
        "marketState": "REGULAR" if mtime and time.time() - mtime < 15 * 60 else "CLOSED",
        "source": "live",
    }


def build_chart(symbol: str, interval: str, rng: str) -> dict:
    ysym = resolve_yahoo(symbol)
    result = fetch_yahoo_chart(ysym, interval, rng)
    bars = parse_bars(result)
    if not bars:
        raise UpstreamError(404, f"no bars for {ysym}")
    q = build_quote(symbol)
    # Keep the last bar consistent with the live spot so every pane reads the same number.
    spot = q["spot"]
    if spot is not None and q["regularMarketTime"]:
        last = bars[-1]
        same_period = (
            last["date"] == q["updatedAt"][:10]
            if interval == "1d"
            else q["regularMarketTime"] >= last["time"]
        )
        if same_period:
            last["close"] = spot
            last["high"] = max(last["high"], spot)
            last["low"] = min(last["low"], spot)
    return {**q, "interval": interval, "range": rng, "count": len(bars), "bars": bars}


# ---------------------------------------------------------------- macro snapshot
def _load_cnn_fear_greed() -> dict:
    data = _http_json(
        "https://production.dataviz.cnn.io/index/fearandgreed/graphdata",
        extra_headers={
            "Referer": "https://edition.cnn.com/",
            "Origin": "https://edition.cnn.com",
        },
        timeout=12.0,
    )
    fg = data.get("fear_and_greed") or {}
    score = fg.get("score")
    if score is None:
        raise UpstreamError(502, "CNN Fear & Greed missing score")
    score_val = round(float(score), 1)
    hist_raw = ((data.get("fear_and_greed_historical") or {}).get("data")) or []
    by_date: dict[str, float] = {}
    for pt in hist_raw:
        x = pt.get("x")
        y = pt.get("y")
        if x is None or y is None:
            continue
        d = datetime.fromtimestamp(float(x) / 1000.0, tz=timezone.utc).strftime("%Y-%m-%d")
        by_date[d] = round(float(y), 1)
    series = [{"date": d, "value": by_date[d]} for d in sorted(by_date)][-120:]

    prev_close = fg.get("previous_close")
    prev_1w = fg.get("previous_1_week")
    prev_1m = fg.get("previous_1_month")
    delta_1d = round(score_val - float(prev_close), 1) if prev_close is not None else None
    delta_1w = round(score_val - float(prev_1w), 1) if prev_1w is not None else None

    updated_at = series[-1]["date"][5:] if series else ""
    updated_at_iso = f"{series[-1]['date']}T00:00:00+00:00" if series else None
    ts_str = fg.get("timestamp")
    if ts_str:
        with contextlib.suppress(Exception):
            dt = datetime.fromisoformat(str(ts_str).replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            updated_at_iso = dt.astimezone(timezone.utc).isoformat()
            dt_tw = dt.astimezone(timezone(timedelta(hours=8)))
            updated_at = dt_tw.strftime("%m-%d %H:%M")

    return {
        "ok": True,
        "value": score_val,
        "rating": fg.get("rating") or "",
        "previousClose": round(float(prev_close), 1) if prev_close is not None else None,
        "previous1w": round(float(prev_1w), 1) if prev_1w is not None else None,
        "previous1m": round(float(prev_1m), 1) if prev_1m is not None else None,
        "delta1d": delta_1d,
        "delta1w": delta_1w,
        "updatedAt": updated_at,
        "updatedAtIso": updated_at_iso,
        "series": series,
        "sourceName": "CNN",
        "sourceUrl": "https://edition.cnn.com/markets/fear-and-greed",
    }


def _load_ocmacro_hawk_dove() -> dict:
    data = _http_json("https://ocmacro.com/data/fed-hawk-dove.json", timeout=12.0)
    latest = data.get("latest") or {}
    idx_val = latest.get("index")
    if idx_val is None:
        raise UpstreamError(502, "ocmacro missing latest index")
    by_date: dict[str, float] = {}
    for row in data.get("series") or []:
        d = row.get("date")
        v = row.get("index")
        if d and v is not None:
            by_date[str(d)] = round(float(v), 2)
    series = [{"date": d, "value": by_date[d]} for d in sorted(by_date)][-90:]
    as_of = str(latest.get("date") or data.get("asOf") or "")
    return {
        "ok": True,
        "value": round(float(idx_val), 2),
        "stance": latest.get("stance") or "",
        "flow": round(float(latest["flow"]), 2) if latest.get("flow") is not None else None,
        "dispersion": round(float(latest["dispersion"]), 2) if latest.get("dispersion") is not None else None,
        "changeSinceLastMeeting": (
            round(float(latest["changeSinceLastMeeting"]), 2)
            if latest.get("changeSinceLastMeeting") is not None
            else None
        ),
        "updatedAt": as_of[5:] if len(as_of) >= 10 else as_of,
        "updatedAtIso": f"{as_of[:10]}T00:00:00+00:00" if len(as_of) >= 10 else None,
        "asOf": as_of,
        "series": series,
        "sourceName": "ocmacro.com",
        "sourceUrl": "https://ocmacro.com/dashboard/fed",
    }


def _parse_treasury_csv(text: str) -> list[tuple[str, float, float, float]]:
    rows: list[tuple[str, float, float, float]] = []
    reader = csv.DictReader(io.StringIO(text))
    for r in reader:
        raw_date = (r.get("Date") or "").strip()
        raw_10 = (r.get("10 Yr") or "").strip()
        raw_2 = (r.get("2 Yr") or "").strip()
        if not (raw_date and raw_10 and raw_2):
            continue
        try:
            dt = datetime.strptime(raw_date, "%m/%d/%Y").strftime("%Y-%m-%d")
            y10 = float(raw_10)
            y2 = float(raw_2)
        except ValueError:
            continue
        rows.append((dt, round((y10 - y2) * 100.0, 1), round(y10, 2), round(y2, 2)))
    return rows


def _load_us_10y2y_spread() -> dict:
    year = datetime.now(timezone.utc).year
    rows: list[tuple[str, float, float, float]] = []
    source_name = "US Treasury"
    treasury_base = "https://home.treasury.gov/resource-center/data-chart-center/interest-rates"
    with contextlib.suppress(Exception):
        url = f"{treasury_base}/daily-treasury-rate-archives/par-yield-curve-rates-{year}.csv"
        rows.extend(_parse_treasury_csv(_http_text(url, timeout=12.0)))
    with contextlib.suppress(Exception):
        cur_url = f"{treasury_base}/current-month/par-yield-curve/csv/current-month.csv"
        rows.extend(_parse_treasury_csv(_http_text(cur_url, timeout=12.0)))
    if len(rows) < 90:
        with contextlib.suppress(Exception):
            prev_url = f"{treasury_base}/daily-treasury-rate-archives/par-yield-curve-rates-{year - 1}.csv"
            rows.extend(_parse_treasury_csv(_http_text(prev_url, timeout=12.0)))

    if len(rows) < 2:
        source_name = "Yahoo ^TNX/2YY=F"
        b10 = parse_bars(fetch_yahoo_chart("^TNX", "1d", "6mo"))
        b2 = parse_bars(fetch_yahoo_chart("2YY=F", "1d", "6mo"))
        map2 = {b["date"]: b["close"] for b in b2}
        rows = []
        for b in b10:
            if b["date"] in map2:
                y10 = float(b["close"])
                y2 = float(map2[b["date"]])
                rows.append((b["date"], round((y10 - y2) * 100.0, 1), round(y10, 2), round(y2, 2)))

    if len(rows) < 2:
        raise UpstreamError(502, "insufficient US 10Y-2Y data")

    by_date = {dt: (bps, y10, y2) for dt, bps, y10, y2 in rows}
    ordered = [(dt, *by_date[dt]) for dt in sorted(by_date)][-120:]
    latest_dt, latest_bps, latest_y10, latest_y2 = ordered[-1]
    prev_bps = ordered[-2][1] if len(ordered) >= 2 else latest_bps
    return {
        "ok": True,
        "valueBps": latest_bps,
        "valuePct": round(latest_bps / 100.0, 2),
        "deltaBps": round(latest_bps - prev_bps, 1),
        "y10": latest_y10,
        "y2": latest_y2,
        "updatedAt": latest_dt[5:],
        "updatedAtIso": f"{latest_dt}T00:00:00+00:00",
        "series": [{"date": dt, "value": bps} for dt, bps, _, _ in ordered],
        "sourceName": source_name,
        "isFallback": source_name != "US Treasury",
        "fallbackFrom": "US Treasury" if source_name != "US Treasury" else None,
    }


def _load_usdtwd_fx() -> dict:
    result = fetch_yahoo_chart("TWD=X", "1d", "6mo")
    bars = parse_bars(result)
    if not bars:
        raise UpstreamError(502, "no TWD=X bars")
    q = build_quote("USD/TWD")
    series = [{"date": b["date"], "value": round(float(b["close"]), 4)} for b in bars[-120:]]
    spot = q.get("spot")
    if spot is not None and series:
        updated_date = (q.get("updatedAt") or "")[:10]
        if updated_date == series[-1]["date"]:
            series[-1]["value"] = round(float(spot), 4)
    return {
        "ok": True,
        "spot": spot,
        "prevClose": q.get("prevClose"),
        "chg": q.get("chg"),
        "chgPct": q.get("chgPct"),
        "updatedAt": q.get("updatedAtLocal") or series[-1]["date"][5:],
        "updatedAtIso": q.get("updatedAt") or f"{series[-1]['date']}T00:00:00+00:00",
        "series": series,
        "sourceName": "Yahoo",
    }


def _load_openrouter_tokens() -> dict:
    data = _http_json(
        "https://openrouter.ai/api/frontend/v1/public/stats/rankings/market-share",
        timeout=12.0,
    )
    raw = data.get("data") or []
    parsed: list[dict] = []
    for row in raw:
        dt = row.get("x")
        ys = row.get("ys") or {}
        if not dt or not isinstance(ys, dict):
            continue
        total = sum(float(v) for v in ys.values() if isinstance(v, (int, float)) and v > 0)
        if total <= 0:
            continue
        non_other = [(k, float(v)) for k, v in ys.items() if k != "others" and isinstance(v, (int, float))]
        top_author, top_val = max(non_other, key=lambda kv: kv[1]) if non_other else ("", 0.0)
        parsed.append({
            "date": str(dt),
            "total": total,
            "topAuthor": top_author,
            "topSharePct": round(top_val / total * 100.0, 1) if total > 0 else None,
        })
    parsed.sort(key=lambda r: r["date"])
    if len(parsed) < 2:
        raise UpstreamError(502, "OpenRouter rankings market-share empty")

    # Exclude partial in-progress week so weekly trend chart never shows an artificial cliff drop.
    wtd = None
    utc_today = datetime.now(timezone.utc).date()
    with contextlib.suppress(ValueError):
        last_mon = datetime.strptime(parsed[-1]["date"], "%Y-%m-%d").date()
        if (utc_today - last_mon).days < 7 and len(parsed) >= 3:
            wtd = parsed[-1]
            parsed = parsed[:-1]

    latest = parsed[-1]
    prev = parsed[-2]
    wow_pct = round((latest["total"] - prev["total"]) / prev["total"] * 100.0, 1) if prev["total"] > 0 else None
    four_w_pct = None
    if len(parsed) >= 5 and parsed[-5]["total"] > 0:
        four_w_pct = round((latest["total"] - parsed[-5]["total"]) / parsed[-5]["total"] * 100.0, 1)

    return {
        "ok": True,
        "totalTokens": int(latest["total"]),
        "totalTrillions": round(latest["total"] / 1e12, 2),
        "wowPct": wow_pct,
        "fourWeekPct": four_w_pct,
        "topAuthor": latest["topAuthor"],
        "topSharePct": latest["topSharePct"],
        "weekDate": latest["date"],
        "updatedAt": f"{latest['date'][5:]}週",
        "updatedAtIso": f"{latest['date']}T00:00:00+00:00",
        "wtdTrillions": round(wtd["total"] / 1e12, 2) if wtd else None,
        "series": [{"date": r["date"], "value": round(r["total"] / 1e12, 3)} for r in parsed],
        "sourceName": "OpenRouter",
        "sourceUrl": "https://openrouter.ai/rankings",
    }


def fetch_cnn_fear_greed() -> dict:
    return _cached("macro:cnn_fg", MACRO_CACHE_TTL, _load_cnn_fear_greed)


def fetch_ocmacro_hawk_dove() -> dict:
    return _cached("macro:ocmacro_hd", MACRO_CACHE_TTL, _load_ocmacro_hawk_dove)


def fetch_us_10y2y_spread() -> dict:
    return _cached("macro:us_10y2y", MACRO_CACHE_TTL, _load_us_10y2y_spread)


def fetch_usdtwd_fx() -> dict:
    return _cached("macro:usdtwd", CACHE_TTL, _load_usdtwd_fx)


def fetch_openrouter_tokens() -> dict:
    return _cached("macro:openrouter_tok", MACRO_CACHE_TTL, _load_openrouter_tokens)


def build_macro_snapshot() -> dict:
    tasks = {
        "fearGreed": fetch_cnn_fear_greed,
        "hawkDove": fetch_ocmacro_hawk_dove,
        "spread10y2y": fetch_us_10y2y_spread,
        "usdtwd": fetch_usdtwd_fx,
        "openrouterTokens": fetch_openrouter_tokens,
    }

    def run_one(item):
        key, fn = item
        try:
            return key, fn()
        except Exception as e:
            return key, {"ok": False, "error": str(e)}

    with ThreadPoolExecutor(max_workers=5) as pool:
        results = dict(pool.map(run_one, tasks.items()))
    results["fetchedAt"] = datetime.now(timezone.utc).isoformat()
    return results


# ---------------------------------------------------------------- Fib entry & QuantGlass integration
_CRYPTO_QUOTES = {"USD", "USDT", "USDC", "BUSD", "FDUSD", "BTC", "ETH"}
_analyst_lock = threading.Lock()
_analyst_cache: dict[str, tuple[float, float, dict | None, str]] = {}  # sym -> (ts, ttl, data, source)
_fundamentals_lock = threading.Lock()
_fundamentals_cache: dict[str, tuple[float, float, dict | None, str]] = {}  # sym -> (ts, ttl, data, source)
_margin_lock = threading.Lock()
_margin_cache: dict[str, tuple[float, float, dict]] = {}  # cache_key -> (ts, ttl, payload)


# ---------------------------------------------------------------- margin balance (TW FinMind / US FINRA)
_US_MARGIN_INDICES = {"^GSPC", "^NDX", "^SOX", "^DJI"}


def _is_us_margin_symbol(ysym: str) -> bool:
    s = (ysym or "").strip().upper()
    if not s:
        return False
    if s in _US_MARGIN_INDICES:
        return True
    if s.startswith("^") or s.endswith("=X") or s.endswith("=F") or "." in s:
        return False
    if "-" in s:
        parts = s.rsplit("-", 1)
        if len(parts) == 2 and parts[1] in _CRYPTO_QUOTES and len(parts[0]) >= 2:
            return False
    return True


def _load_tw_market_margin() -> dict:
    start_date = (datetime.now(timezone.utc) - timedelta(days=2010)).strftime("%Y-%m-%d")
    url = (
        "https://api.finmindtrade.com/api/v4/data"
        f"?dataset=TaiwanStockTotalMarginPurchaseShortSale&start_date={start_date}"
    )
    data = _http_json(url, timeout=15.0)
    if data.get("status") != 200:
        raise UpstreamError(502, f"FinMind TW market margin error: {data.get('msg') or data.get('status')}")
    by_date: dict[str, float] = {}
    for row in data.get("data") or []:
        if row.get("name") != "MarginPurchaseMoney":
            continue
        dt = str(row.get("date") or "").strip()
        val = row.get("TodayBalance")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", dt) or val is None:
            continue
        try:
            num = float(val)
        except (TypeError, ValueError):
            continue
        if math.isfinite(num) and num > 0:
            by_date[dt] = round(num / 1e8, 2)
    series = [{"date": dt, "value": by_date[dt]} for dt in sorted(by_date)]
    return {
        "ok": True,
        "available": bool(series),
        "kind": "tw_market",
        "label": "台股大盤融資餘額",
        "unit": "億元",
        "cadence": "daily",
        "sourceName": "FinMind (TWSE)",
        "series": series,
        **({"reason": "此標的無融資餘額資料"} if not series else {}),
    }


def _load_tw_stock_margin(stock_id: str) -> dict:
    start_date = (datetime.now(timezone.utc) - timedelta(days=2010)).strftime("%Y-%m-%d")
    url = (
        "https://api.finmindtrade.com/api/v4/data"
        f"?dataset=TaiwanStockMarginPurchaseShortSale&data_id={urllib.parse.quote(stock_id)}"
        f"&start_date={start_date}"
    )
    data = _http_json(url, timeout=15.0)
    if data.get("status") != 200:
        raise UpstreamError(502, f"FinMind TW stock margin error: {data.get('msg') or data.get('status')}")
    by_date: dict[str, int] = {}
    for row in data.get("data") or []:
        dt = str(row.get("date") or "").strip()
        val = row.get("MarginPurchaseTodayBalance")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", dt) or val is None:
            continue
        try:
            num = float(val)
        except (TypeError, ValueError):
            continue
        if math.isfinite(num) and num >= 0:
            by_date[dt] = int(round(num))
    series = [{"date": dt, "value": by_date[dt]} for dt in sorted(by_date)]
    return {
        "ok": True,
        "available": bool(series),
        "kind": "tw_stock",
        "label": f"{stock_id} 融資餘額",
        "unit": "張",
        "cadence": "daily",
        "sourceName": "FinMind",
        "series": series,
        **({"reason": "此標的無融資餘額資料"} if not series else {}),
    }


def _parse_finra_xlsx(raw: bytes) -> dict[str, float]:
    by_month: dict[str, float] = {}
    ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        sst: list[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            sroot = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in sroot.findall("s:si", ns):
                sst.append("".join(t.text or "" for t in si.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t")))
        sheet_name = "xl/worksheets/sheet1.xml"
        if sheet_name not in zf.namelist():
            sheet_candidates = [n for n in zf.namelist() if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")]
            if not sheet_candidates:
                return by_month
            sheet_name = sorted(sheet_candidates)[0]
        sheet = ET.fromstring(zf.read(sheet_name))
        for row in sheet.findall(".//s:sheetData/s:row", ns):
            vals: list[str] = []
            for c in row.findall("s:c", ns):
                ctype = c.attrib.get("t")
                if ctype == "inlineStr":
                    txt = "".join(t.text or "" for t in c.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t"))
                    vals.append(txt.strip())
                    continue
                v = c.find("s:v", ns)
                if v is None or v.text is None:
                    vals.append("")
                elif ctype == "s":
                    idx = int(v.text)
                    vals.append(sst[idx].strip() if 0 <= idx < len(sst) else "")
                else:
                    vals.append(v.text.strip())
                if len(vals) >= 2:
                    break
            if len(vals) < 2:
                continue
            ym = vals[0]
            if not re.fullmatch(r"\d{4}-\d{2}", ym):
                continue
            try:
                num = float(vals[1].replace(",", ""))
            except ValueError:
                continue
            if math.isfinite(num) and num > 0:
                by_month[ym] = round(num / 1000.0, 2)
    return by_month


def _parse_finra_html(html: str) -> dict[str, float]:
    by_month: dict[str, float] = {}
    for row_html in re.findall(r"<tr[^>]*>.*?</tr>", html, re.S):
        cells = [
            re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", c)).strip()
            for c in re.findall(r"<t[hd][^>]*>.*?</t[hd]>", row_html, re.S)
        ]
        if len(cells) < 2:
            continue
        m_str = cells[0]
        if not re.fullmatch(r"[A-Za-z]{3}-\d{2}", m_str):
            continue
        try:
            ym = datetime.strptime(m_str, "%b-%y").strftime("%Y-%m")
            num = float(cells[1].replace(",", ""))
        except ValueError:
            continue
        if math.isfinite(num) and num > 0:
            by_month[ym] = round(num / 1000.0, 2)
    return by_month


def _load_finra_us_margin() -> dict:
    by_month: dict[str, float] = {}
    finra_headers = {"User-Agent": "Mozilla/5.0", "Accept": "*/*"}
    try:
        req = urllib.request.Request(
            "https://www.finra.org/sites/default/files/2021-03/margin-statistics.xlsx",
            headers=finra_headers,
        )
        with urllib.request.urlopen(req, timeout=15.0) as resp:
            raw = resp.read()
        by_month = _parse_finra_xlsx(raw)
    except Exception:
        by_month = {}

    if not by_month:
        req = urllib.request.Request(
            "https://www.finra.org/rules-guidance/key-topics/margin-accounts/margin-statistics",
            headers=finra_headers,
        )
        with urllib.request.urlopen(req, timeout=15.0) as resp:
            html = resp.read().decode("utf-8", errors="replace")
        by_month = _parse_finra_html(html)

    if not by_month:
        raise UpstreamError(502, "FINRA margin statistics empty")

    ordered_months = sorted(by_month)[-84:]
    series = [{"date": f"{ym}-01", "month": ym, "value": by_month[ym]} for ym in ordered_months]
    return {
        "ok": True,
        "available": bool(series),
        "kind": "us_finra",
        "label": "FINRA 美股融資餘額",
        "unit": "B USD",
        "cadence": "monthly",
        "sourceName": "FINRA",
        "series": series,
    }


def fetch_margin_balance(symbol: str) -> dict:
    try:
        ysym = resolve_yahoo(symbol)
    except UpstreamError:
        ysym = to_yahoo(symbol)

    if ysym == "^TWII":
        cache_key = "tw_market"
        loader = _load_tw_market_margin
    elif ysym.endswith(".TW") or ysym.endswith(".TWO"):
        stock_id = ysym.rsplit(".", 1)[0]
        cache_key = f"tw_stock:{stock_id}"
        loader = lambda: _load_tw_stock_margin(stock_id)
    elif _is_us_margin_symbol(ysym):
        cache_key = "us_finra"
        loader = _load_finra_us_margin
    else:
        return {
            "ok": True,
            "available": False,
            "kind": "unsupported",
            "label": "融資餘額",
            "reason": "僅支援台股與美股融資餘額",
            "series": [],
        }

    now = time.monotonic()
    with _margin_lock:
        hit = _margin_cache.get(cache_key)
        if hit and now - hit[0] < hit[1]:
            return hit[2]

    try:
        payload = loader()
        ttl = MARGIN_CACHE_TTL if payload.get("available") else MARGIN_NEGATIVE_TTL
    except Exception as exc:
        payload = {
            "ok": True,
            "available": False,
            "kind": cache_key.split(":", 1)[0],
            "label": "融資餘額",
            "reason": f"融資資料暫時無法取得 ({exc})",
            "series": [],
        }
        ttl = MARGIN_NEGATIVE_TTL

    with _margin_lock:
        _margin_cache[cache_key] = (time.monotonic(), ttl, payload)
    return payload

_yahoo_crumb_lock = threading.Lock()
_yahoo_crumb_state: dict[str, object] = {"ts": 0.0, "crumb": None, "opener": None}

_qg_start_lock = threading.Lock()
_qg_start_ts: float = 0.0
_qg_procs: dict[str, subprocess.Popen] = {}
_active_httpd: ThreadingHTTPServer | None = None
_shutdown_lock = threading.Lock()
_shutdown_initiated = False


def load_saved_state() -> dict:
    with _state_lock:
        if not STATE_FILE.is_file():
            return {"ok": True, "exists": False, "state": None}
        try:
            data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        except Exception:
            return {"ok": False, "exists": False, "error": "corrupt state file"}
        if not isinstance(data, dict):
            return {"ok": False, "exists": False, "error": "corrupt state file"}
        return {"ok": True, "exists": True, "state": data}


def save_workspace_state(raw_body: bytes) -> dict:
    if len(raw_body) > 512 * 1024:
        raise UpstreamError(400, "state payload too large")
    try:
        payload = json.loads(raw_body.decode("utf-8"))
    except Exception as exc:
        raise UpstreamError(400, f"invalid state json: {exc}") from exc
    if not isinstance(payload, dict):
        raise UpstreamError(400, "invalid state payload")
    payload.setdefault("savedAt", datetime.now(timezone.utc).isoformat())
    encoded = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
    tmp_file = STATE_FILE.with_suffix(".tmp")
    with _state_lock:
        tmp_file.write_bytes(encoded)
        os.replace(tmp_file, STATE_FILE)
    return {"ok": True, "savedAt": payload["savedAt"], "bytes": len(encoded)}


def delete_workspace_state() -> dict:
    with _state_lock:
        with contextlib.suppress(FileNotFoundError):
            STATE_FILE.unlink()
    return {"ok": True, "deleted": True}


def _read_watchlist_locked() -> list[dict]:
    if not WATCHLIST_FILE.is_file():
        return []
    try:
        data = json.loads(WATCHLIST_FILE.read_text(encoding="utf-8"))
    except Exception:
        return []
    raw_items = data.get("items") if isinstance(data, dict) else data
    if not isinstance(raw_items, list):
        return []
    items: list[dict] = []
    seen: set[str] = set()
    for entry in raw_items:
        if not isinstance(entry, dict):
            continue
        sym = str(entry.get("symbol") or "").strip().upper()
        if not sym or sym in seen:
            continue
        seen.add(sym)
        items.append({
            "symbol": sym,
            "name": str(entry.get("name") or sym).strip() or sym,
            "addedAt": str(entry.get("addedAt") or ""),
        })
    return items


def _write_watchlist_locked(items: list[dict]) -> None:
    payload = {
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "items": items,
    }
    encoded = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
    tmp_file = WATCHLIST_FILE.with_suffix(".tmp")
    tmp_file.write_bytes(encoded)
    os.replace(tmp_file, WATCHLIST_FILE)


def load_watchlist() -> dict:
    with _watchlist_lock:
        items = _read_watchlist_locked()
    return {"ok": True, "items": items}


def _normalize_watchlist_symbol(raw_symbol: str) -> str:
    sym = _normalize_raw_symbol(raw_symbol)
    if not sym or not SYMBOL_RE.match(sym):
        raise UpstreamError(400, "invalid symbol")
    if sym in SYMBOL_MAP:
        return sym
    if re.fullmatch(r"\d{4,6}[A-Z]?", sym):
        with contextlib.suppress(UpstreamError):
            return resolve_yahoo(sym)
        return sym + ".TW"
    return sym


def add_watchlist_item(raw_body: bytes) -> dict:
    if len(raw_body) > 64 * 1024:
        raise UpstreamError(400, "watchlist payload too large")
    try:
        payload = json.loads(raw_body.decode("utf-8")) if raw_body else {}
    except Exception as exc:
        raise UpstreamError(400, f"invalid json: {exc}") from exc
    if not isinstance(payload, dict):
        raise UpstreamError(400, "invalid watchlist payload")

    sym = _normalize_watchlist_symbol(str(payload.get("symbol") or ""))
    name = str(payload.get("name") or "").strip()
    if not name or name.upper() == sym:
        with contextlib.suppress(Exception):
            q = build_quote(sym)
            qname = str(q.get("name") or "").strip()
            if qname:
                name = qname
    if not name:
        name = sym

    with _watchlist_lock:
        items = _read_watchlist_locked()
        existing = next((it for it in items if it["symbol"].upper() == sym), None)
        if existing is not None:
            if name and name != sym and existing.get("name") == sym:
                existing["name"] = name
                _write_watchlist_locked(items)
            return {"ok": True, "item": existing, "items": items, "duplicate": True}

        item = {
            "symbol": sym,
            "name": name,
            "addedAt": datetime.now(timezone.utc).isoformat(),
        }
        items.append(item)
        _write_watchlist_locked(items)
    return {"ok": True, "item": item, "items": items}


def remove_watchlist_item(raw_symbol: str) -> dict:
    raw = unicodedata.normalize("NFKC", raw_symbol).strip().upper()
    if not raw:
        raise UpstreamError(400, "missing symbol")
    sym = _normalize_raw_symbol(raw)
    candidates = {raw, sym}
    if re.fullmatch(r"\d{4,6}[A-Z]?", sym):
        candidates.add(sym + ".TW")
        candidates.add(sym + ".TWO")
        if re.fullmatch(r"\d{4}", sym):
            candidates.add(sym + ".T")

    with _watchlist_lock:
        items = _read_watchlist_locked()
        new_items = [it for it in items if it["symbol"].upper() not in candidates]
        removed = len(new_items) != len(items)
        if removed:
            _write_watchlist_locked(new_items)
    return {"ok": True, "removed": sym if removed else None, "items": new_items}


# ---------------------------------------------------------------- independent portfolio ledger
def _is_valid_iso_date(s: object) -> bool:
    if not isinstance(s, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return False
    try:
        datetime.strptime(s, "%Y-%m-%d")
        return True
    except ValueError:
        return False


def _is_valid_iso_timestamp(s: object) -> bool:
    if not isinstance(s, str):
        return False
    stripped = s.strip()
    if not (1 <= len(stripped) <= 64):
        return False
    if "T" not in stripped and "t" not in stripped:
        return False
    try:
        datetime.fromisoformat(stripped.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


def _default_investment_goal() -> dict:
    return {"strategy": "", "allocationPrinciples": "", "updatedAt": None}


def _sanitize_investment_goal(raw: object) -> dict:
    if not isinstance(raw, dict):
        return _default_investment_goal()
    strategy = raw.get("strategy")
    principles = raw.get("allocationPrinciples")
    updated_at = raw.get("updatedAt")
    return {
        "strategy": (strategy.strip()[:PORTFOLIO_GOAL_MAX_LEN] if isinstance(strategy, str) else ""),
        "allocationPrinciples": (principles.strip()[:PORTFOLIO_GOAL_MAX_LEN] if isinstance(principles, str) else ""),
        "updatedAt": updated_at.strip() if _is_valid_iso_timestamp(updated_at) else None,
    }


def _sanitize_portfolio_document(doc: dict) -> dict:
    copied = dict(doc)
    copied["investmentGoal"] = _sanitize_investment_goal(doc.get("investmentGoal"))
    holdings = doc.get("holdings") or []
    if isinstance(holdings, list):
        sanitized_holdings = []
        for holding in holdings:
            if not isinstance(holding, dict):
                sanitized_holdings.append(holding)
                continue
            holding_copy = dict(holding)
            trimmed_thesis = str(holding.get("thesis") or "").strip()[:HOLDING_THESIS_MAX_LEN]
            trimmed_inv = str(holding.get("invalidationCondition") or "").strip()[:HOLDING_THESIS_MAX_LEN]
            ts_raw = holding.get("thesisUpdatedAt")
            ts_or_none = ts_raw.strip() if _is_valid_iso_timestamp(ts_raw) else None
            if (
                "thesis" in holding
                or "invalidationCondition" in holding
                or "thesisUpdatedAt" in holding
                or trimmed_thesis != ""
                or trimmed_inv != ""
                or ts_or_none is not None
            ):
                holding_copy["thesis"] = trimmed_thesis
                holding_copy["invalidationCondition"] = trimmed_inv
                holding_copy["thesisUpdatedAt"] = ts_or_none
            sanitized_holdings.append(holding_copy)
        copied["holdings"] = sanitized_holdings
    return copied


def _is_finite_num(v: object) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def validate_portfolio_document(doc: object) -> list[str]:
    if not isinstance(doc, dict):
        return ["投資組合資料格式錯誤"]
    errors: list[str] = []
    holdings = doc.get("holdings")
    cash = doc.get("cash")
    if not isinstance(holdings, list):
        errors.push("持股資料必須是清單") if hasattr(errors, "push") else errors.append("持股資料必須是清單")
    if not isinstance(cash, dict):
        errors.append("現金資料格式錯誤")
    else:
        for cur in VALID_PORTFOLIO_CURRENCIES:
            amt = cash.get(cur)
            if not _is_finite_num(amt) or amt < 0:
                errors.append(f"{cur} 現金必須是大於或等於零的有限數字")

    target_cash = doc.get("targetCashWeightPct")
    if target_cash is not None and (not _is_finite_num(target_cash) or target_cash < 0 or target_cash > 100):
        errors.append("現金目標比例必須介於 0% 到 100%")

    goal = doc.get("investmentGoal")
    if goal is not None:
        if not isinstance(goal, dict):
            errors.append("全組合投資目標格式錯誤")
        else:
            for field in ("strategy", "allocationPrinciples"):
                if field in goal and goal.get(field) is not None:
                    val = goal.get(field)
                    if not isinstance(val, str) or len(val.strip()) > PORTFOLIO_GOAL_MAX_LEN:
                        errors.append(f"投資目標 {field} 格式錯誤或超過 {PORTFOLIO_GOAL_MAX_LEN} 字")
            if "updatedAt" in goal and goal.get("updatedAt") is not None and goal.get("updatedAt") != "":
                if not _is_valid_iso_timestamp(goal.get("updatedAt")):
                    errors.append("投資目標更新時間格式錯誤")

    if not isinstance(holdings, list):
        return errors

    target_total = 0.0
    seen: set[str] = set()
    for i, entry in enumerate(holdings):
        idx = i + 1
        if not isinstance(entry, dict):
            errors.append(f"第 {idx} 項持股格式錯誤")
            continue
        market = entry.get("market")
        symbol = entry.get("symbol")
        if not isinstance(market, str) or market not in VALID_PORTFOLIO_MARKETS:
            errors.append(f"第 {idx} 項市場代碼無效")
        if not isinstance(symbol, str) or not symbol.strip():
            errors.append(f"第 {idx} 項股票代碼不可空白")
        if entry.get("name") is not None and not isinstance(entry.get("name"), str):
            errors.append(f"第 {idx} 項名稱格式錯誤")
        for field, label in (("thesis", "持股理由"), ("invalidationCondition", "失效條件")):
            if field in entry and entry.get(field) is not None:
                val = entry.get(field)
                if not isinstance(val, str) or len(val.strip()) > HOLDING_THESIS_MAX_LEN:
                    errors.append(f"第 {idx} 項{label}格式錯誤或超過 {HOLDING_THESIS_MAX_LEN} 字")
        if "thesisUpdatedAt" in entry and entry.get("thesisUpdatedAt") is not None and entry.get("thesisUpdatedAt") != "":
            if not _is_valid_iso_timestamp(entry.get("thesisUpdatedAt")):
                errors.append(f"第 {idx} 項持股理由更新時間格式錯誤")

        manual = entry.get("manualPriceOverride")
        if manual is not None:
            sym_up = symbol.strip().upper() if isinstance(symbol, str) else ""
            expected_cur = PORTFOLIO_MARKET_CURRENCY.get(market, "") if isinstance(market, str) else ""
            if (
                not isinstance(manual, dict)
                or manual.get("market") != market
                or manual.get("symbol") != sym_up
                or not _is_finite_num(manual.get("price"))
                or manual.get("price", 0) <= 0
                or not _is_valid_iso_date(manual.get("asOf"))
                or manual.get("currency") != expected_cur
                or manual.get("source") != "手動輸入"
            ):
                errors.append(f"第 {idx} 項手動市價資料無效")

        for field in ("averageCost", "quantity", "targetWeightPct"):
            if not _is_finite_num(entry.get(field)):
                errors.append(f"第 {idx} 項 {field} 必須是有限數字")

        tp = entry.get("longTermTargetPrice")
        if tp is not None and (not _is_finite_num(tp) or tp <= 0):
            errors.append(f"第 {idx} 項長期目標價必須大於零")
        if _is_finite_num(entry.get("averageCost")) and entry["averageCost"] < 0:
            errors.append(f"第 {idx} 項平均成本不可為負數")
        if _is_finite_num(entry.get("quantity")) and entry["quantity"] < 0:
            errors.append(f"第 {idx} 項股數不可為負數")
        if _is_finite_num(entry.get("targetWeightPct")):
            tw = float(entry["targetWeightPct"])
            if tw < 0 or tw > 100:
                errors.append(f"第 {idx} 項目標比例必須介於 0% 到 100%")
            else:
                target_total += tw

        if isinstance(market, str) and isinstance(symbol, str) and symbol.strip():
            key = f"{market}:{symbol.strip().upper()}"
            if key in seen:
                errors.append(f"標的重複：{key}")
            seen.add(key)

    if _is_finite_num(target_cash):
        target_total += float(target_cash)
    if target_total > 100.0 + 1e-9:
        errors.append("股票與現金目標比例合計不可超過 100%")
    return errors


def _default_portfolio_ledger() -> dict:
    return {
        "version": 1,
        "updatedAt": None,
        "portfolio": {
            "holdings": [],
            "cash": {"TWD": 0, "USD": 0, "JPY": 0},
            "targetCashWeightPct": 0,
            "investmentGoal": _default_investment_goal(),
        },
        "history": [],
        "transactions": [],
        "quoteCache": {"quotes": [], "fx": None, "fetchedAt": None},
        "settings": {
            "gapThresholdPct": 5,
            "marketMinimumShares": dict(DEFAULT_MARKET_MIN_SHARES),
        },
    }


def _sanitize_portfolio_history(raw_history: object) -> list[dict]:
    if not isinstance(raw_history, list):
        return []
    by_date: dict[str, dict] = {}
    for row in raw_history:
        if not isinstance(row, dict):
            continue
        date = row.get("date")
        total = row.get("totalAssetsTwd")
        allocs = row.get("allocations")
        if not _is_valid_iso_date(date) or not _is_finite_num(total) or total < 0 or not isinstance(allocs, list):
            continue
        valid_allocs = []
        ok = True
        for item in allocs:
            if not isinstance(item, dict):
                ok = False
                break
            k = item.get("key")
            lbl = item.get("label")
            kind = item.get("kind")
            vt = item.get("valueTwd")
            wp = item.get("weightPct")
            if (
                not isinstance(k, str)
                or len(k) > 180
                or not isinstance(lbl, str)
                or len(lbl) > 120
                or kind not in ("holding", "cash")
                or not _is_finite_num(vt)
                or vt < 0
                or not _is_finite_num(wp)
                or wp < 0
            ):
                ok = False
                break
            valid_allocs.append(
                {
                    "key": k,
                    "label": lbl,
                    "kind": kind,
                    "valueTwd": float(vt),
                    "weightPct": float(wp),
                }
            )
        if ok:
            entry: dict = {
                "date": date,
                "totalAssetsTwd": float(total),
                "allocations": valid_allocs,
            }
            for num_key in ("totalStockTwd", "totalCashTwd", "totalCostBasisTwd"):
                val = row.get(num_key)
                if _is_finite_num(val) and float(val) >= 0:
                    entry[num_key] = float(val)
            pl_val = row.get("unrealizedPlTwd")
            if _is_finite_num(pl_val):
                entry["unrealizedPlTwd"] = float(pl_val)
            raw_fx = row.get("fxRates")
            if isinstance(raw_fx, dict):
                clean_fx = {}
                for cur in ("TWD", "USD", "JPY"):
                    r = raw_fx.get(cur)
                    if _is_finite_num(r) and float(r) > 0:
                        clean_fx[cur] = float(r)
                if clean_fx:
                    entry["fxRates"] = clean_fx
            raw_note = row.get("note")
            if isinstance(raw_note, str):
                cleaned_note = raw_note.strip()[:240]
                if cleaned_note:
                    entry["note"] = cleaned_note
            by_date[date] = entry
    return [by_date[d] for d in sorted(by_date)]


def _sanitize_portfolio_transactions(raw_transactions: object, strict: bool = False) -> list[dict]:
    """Allowlist-rebuild transactions (top-level sibling of history).

    strict=True (save path): any invalid row raises UpstreamError(400)
    so the whole save is rejected before any write (D-04/D-10).
    strict=False (read path): drop only individually unreadable rows.
    Non-list input: strict rejects, tolerant returns [].
    """
    def _fail(index: int, reason: str) -> None:
        if strict:
            raise UpstreamError(400, f"transactions[{index}]: {reason}")

    if not isinstance(raw_transactions, list):
        if strict:
            raise UpstreamError(400, "transactions: must be a list")
        return []
    # First pass: per-row field validation, index-preserving for errors.
    cleaned: list[tuple[int, dict]] = []
    for idx, row in enumerate(raw_transactions):
        if not isinstance(row, dict):
            _fail(idx, "row must be an object")
            continue
        tx_id = row.get("id")
        if not isinstance(tx_id, str) or not _PORTFOLIO_TX_ID_RE.fullmatch(tx_id):
            _fail(idx, "id must match tx_<YYYYMMDDTHHMMSSZ>_<6-char base36>")
            continue
        date = row.get("date")
        if not _is_valid_iso_date(date):
            _fail(idx, "date must be a valid ISO date")
            continue
        market = row.get("market")
        if market not in VALID_PORTFOLIO_MARKETS:
            _fail(idx, "market must be one of TW/TWO/US/JP")
            continue
        raw_symbol = row.get("symbol")
        if not isinstance(raw_symbol, str) or not raw_symbol.strip() or len(raw_symbol.strip()) > 32:
            _fail(idx, "symbol must be a non-empty string <= 32 chars")
            continue
        symbol = raw_symbol.strip().upper()
        name = row.get("name")
        if not isinstance(name, str) or len(name) > 120:
            _fail(idx, "name must be a string <= 120 chars")
            continue
        side = row.get("side")
        if side not in ("buy", "sell"):
            _fail(idx, "side must be buy or sell")
            continue
        quantity = row.get("quantity")
        price = row.get("price")
        amount = row.get("amount")
        if not _is_finite_num(quantity) or float(quantity) <= 0:
            _fail(idx, "quantity must be a finite number > 0")
            continue
        if not _is_finite_num(price) or float(price) <= 0:
            _fail(idx, "price must be a finite number > 0")
            continue
        if not _is_finite_num(amount) or float(amount) <= 0:
            _fail(idx, "amount must be a finite number > 0")
            continue
        if abs(round(float(quantity) * float(price), 2) - float(amount)) > 0.01:
            _fail(idx, "amount must equal round(quantity*price, 2) within 0.01")
            continue
        currency = row.get("currency")
        if currency != PORTFOLIO_MARKET_CURRENCY[market]:
            _fail(idx, "currency must match the market currency")
            continue
        reason_cat = row.get("reasonCat")
        if reason_cat not in VALID_PORTFOLIO_TX_REASON_CATS:
            _fail(idx, "reasonCat is not in the allowed vocabulary")
            continue
        raw_note = row.get("note")
        if raw_note is not None and not isinstance(raw_note, str):
            _fail(idx, "note must be a string")
            continue
        note = raw_note.strip()[:240] if isinstance(raw_note, str) else ""
        realized_pl = row.get("realizedPl")
        realized_pl_twd = row.get("realizedPlTwd")
        reversal_of = row.get("reversalOf")
        if reversal_of is not None and not isinstance(reversal_of, str):
            _fail(idx, "reversalOf must be null or a transaction id string")
            continue
        pl_finite = _is_finite_num(realized_pl) and _is_finite_num(realized_pl_twd)
        pl_null = realized_pl is None and realized_pl_twd is None
        if reversal_of:
            if not (pl_finite or pl_null):
                _fail(idx, "reversal transactions require both realized fields finite or both null")
                continue
        elif side == "sell":
            if not pl_finite:
                _fail(idx, "sell transactions require finite realizedPl and realizedPlTwd")
                continue
        else:
            if not pl_null:
                _fail(idx, "buy transactions must have null realizedPl/realizedPlTwd")
                continue
        created_at = row.get("createdAt")
        if created_at is not None and not isinstance(created_at, str):
            _fail(idx, "createdAt must be an ISO string")
            continue
        updated_at = row.get("updatedAt")
        if updated_at is not None and not _is_valid_iso_timestamp(updated_at):
            _fail(idx, "updatedAt must be a valid ISO timestamp")
            continue
        entry: dict = {
            "id": tx_id,
            "date": date,
            "market": market,
            "symbol": symbol,
            "name": name,
            "side": side,
            "quantity": float(quantity),
            "price": float(price),
            "amount": float(amount),
            "currency": currency,
            "realizedPl": float(realized_pl) if _is_finite_num(realized_pl) else None,
            "realizedPlTwd": float(realized_pl_twd) if _is_finite_num(realized_pl_twd) else None,
            "reasonCat": reason_cat,
            "reversalOf": reversal_of,
            "createdAt": created_at if isinstance(created_at, str) else "",
        }
        if note:
            entry["note"] = note
        if isinstance(updated_at, str) and updated_at.strip():
            entry["updatedAt"] = updated_at.strip()
        cleaned.append((idx, entry))
    seen_ids: set[str] = set()
    for idx, entry in cleaned:
        if entry["id"] in seen_ids:
            _fail(idx, f"duplicate id {entry['id']}")
        seen_ids.add(entry["id"])
    if strict:
        # duplicate check above already raised; rebuild without dupes only defensively
        deduped: list[dict] = []
        seen2: set[str] = set()
        for _i, e in cleaned:
            if e["id"] not in seen2:
                seen2.add(e["id"])
                deduped.append(e)
        cleaned = [(i, e) for i, e in enumerate(deduped)]
    else:
        deduped2: list[tuple[int, dict]] = []
        seen3: set[str] = set()
        for i, e in cleaned:
            if e["id"] not in seen3:
                seen3.add(e["id"])
                deduped2.append((i, e))
        cleaned = deduped2
    by_id = {e["id"]: e for _i, e in cleaned}
    reversed_targets: set[str] = set()
    drop_ids: set[str] = set()
    for idx, entry in cleaned:
        target_id = entry.get("reversalOf")
        if target_id is None:
            continue
        target = by_id.get(target_id)
        if target is None:
            _fail(idx, f"reversalOf references unknown id {target_id}")
            drop_ids.add(entry["id"])
            continue
        if target.get("reversalOf") is not None:
            _fail(idx, "reversal rows cannot themselves be reversed")
            drop_ids.add(entry["id"])
            continue
        if target_id in reversed_targets:
            _fail(idx, f"id {target_id} is already reversed")
            drop_ids.add(entry["id"])
            continue
        reversed_targets.add(target_id)
    return [e for _i, e in cleaned if e["id"] not in drop_ids] if not strict else [e for _i, e in cleaned]


def _sanitize_portfolio_settings(raw_settings: object) -> dict:
    base = {
        "gapThresholdPct": 5,
        "marketMinimumShares": dict(DEFAULT_MARKET_MIN_SHARES),
    }
    if not isinstance(raw_settings, dict):
        return base
    gap = raw_settings.get("gapThresholdPct")
    if _is_finite_num(gap) and 0.1 <= float(gap) <= 10000:
        base["gapThresholdPct"] = float(gap)
    min_sh = raw_settings.get("marketMinimumShares")
    if isinstance(min_sh, dict):
        for m in VALID_PORTFOLIO_MARKETS:
            val = min_sh.get(m)
            if isinstance(val, int) and not isinstance(val, bool) and 1 <= val <= 1_000_000:
                base["marketMinimumShares"][m] = val
    return base


def _sanitize_quote_cache(raw_cache: object, fallback: dict | None = None) -> dict:
    prev = fallback if isinstance(fallback, dict) else {"quotes": [], "fx": None, "fetchedAt": None}
    if not isinstance(raw_cache, dict):
        return prev
    q_map: dict[str, dict] = {}
    for src_list in (prev.get("quotes") or [], raw_cache.get("quotes") or []):
        if not isinstance(src_list, list):
            continue
        for q in src_list:
            if not isinstance(q, dict):
                continue
            mkt = q.get("market")
            sym = q.get("symbol")
            prc = q.get("price")
            as_of = q.get("asOf")
            if (
                mkt in VALID_PORTFOLIO_MARKETS
                and isinstance(sym, str)
                and sym.strip()
                and _is_finite_num(prc)
                and prc > 0
                and _is_valid_iso_date(as_of)
            ):
                sym_up = sym.strip().upper()
                q_map[f"{mkt}:{sym_up}"] = {
                    "market": mkt,
                    "symbol": sym_up,
                    "currency": PORTFOLIO_MARKET_CURRENCY[mkt],
                    "price": float(prc),
                    "asOf": as_of,
                    "source": str(q.get("source") or "Yahoo Finance"),
                }

    fx_out = prev.get("fx")
    cand_fx = raw_cache.get("fx")
    if isinstance(cand_fx, dict) and isinstance(cand_fx.get("rates"), dict):
        rates = {"TWD": 1.0}
        prev_rates = fx_out.get("rates") if isinstance(fx_out, dict) and isinstance(fx_out.get("rates"), dict) else {}
        for cur in ("USD", "JPY"):
            r = cand_fx["rates"].get(cur)
            if _is_finite_num(r) and r > 0:
                rates[cur] = float(r)
            elif _is_finite_num(prev_rates.get(cur)) and prev_rates[cur] > 0:
                rates[cur] = float(prev_rates[cur])
        if "USD" in rates or "JPY" in rates:
            fx_out = {
                "base": "TWD",
                "rates": rates,
                "asOf": str(cand_fx.get("asOf") or (fx_out.get("asOf") if isinstance(fx_out, dict) else "") or ""),
                "source": str(cand_fx.get("source") or (fx_out.get("source") if isinstance(fx_out, dict) else "") or "Yahoo Finance"),
            }

    fetched_at = raw_cache.get("fetchedAt") or prev.get("fetchedAt")
    return {
        "quotes": list(q_map.values()),
        "fx": fx_out,
        "fetchedAt": str(fetched_at) if fetched_at else None,
    }


def _read_portfolio_locked() -> dict:
    base = _default_portfolio_ledger()
    if not PORTFOLIO_FILE.is_file():
        return base
    try:
        data = json.loads(PORTFOLIO_FILE.read_text(encoding="utf-8"))
    except Exception:
        return base
    if not isinstance(data, dict):
        return base
    p = data.get("portfolio")
    if isinstance(p, dict) and not validate_portfolio_document(p):
        base["portfolio"] = _sanitize_portfolio_document(p)
    base["version"] = int(data["version"]) if isinstance(data.get("version"), int) else 1
    base["updatedAt"] = data.get("updatedAt")
    base["history"] = _sanitize_portfolio_history(data.get("history"))
    base["transactions"] = _sanitize_portfolio_transactions(data.get("transactions"))
    base["quoteCache"] = _sanitize_quote_cache(data.get("quoteCache"))
    base["settings"] = _sanitize_portfolio_settings(data.get("settings"))
    return base


def _write_portfolio_locked(payload: dict) -> None:
    encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")  # compact write (4MiB cap strategy)
    tmp_file = PORTFOLIO_FILE.with_suffix(".tmp")
    tmp_file.write_bytes(encoded)
    os.replace(tmp_file, PORTFOLIO_FILE)


def load_portfolio_ledger() -> dict:
    with _portfolio_lock:
        data = _read_portfolio_locked()
    return {"ok": True, **data}


def save_portfolio_ledger(raw_body: bytes) -> dict:
    # Portfolio cap raised 512KB -> 4MiB jointly with drain floor 8MiB + compact write (D-10 append-only; state cap untouched).
    if len(raw_body) > 4 * 1024 * 1024:
        raise UpstreamError(400, "portfolio payload too large")
    try:
        payload = json.loads(raw_body.decode("utf-8")) if raw_body else {}
    except Exception as exc:
        raise UpstreamError(400, f"invalid json: {exc}") from exc
    if not isinstance(payload, dict):
        raise UpstreamError(400, "invalid portfolio payload")

    portfolio = payload.get("portfolio")
    errors = validate_portfolio_document(portfolio)
    if errors:
        raise UpstreamError(400, "；".join(errors))

    with _portfolio_lock:
        existing = _read_portfolio_locked()
        next_data = {
            "version": existing["version"] + 1,
            "updatedAt": datetime.now(timezone.utc).isoformat(),
            "portfolio": _sanitize_portfolio_document(portfolio),
            "history": _sanitize_portfolio_history(payload.get("history", existing["history"])),
            "transactions": _sanitize_portfolio_transactions(payload.get("transactions", existing["transactions"]), strict=True),
            "quoteCache": _sanitize_quote_cache(payload.get("quoteCache"), existing["quoteCache"]),
            "settings": _sanitize_portfolio_settings(payload.get("settings", existing["settings"])),
        }
        _write_portfolio_locked(next_data)
    return {"ok": True, **next_data}


def _portfolio_candidate_yahoos(market: str, symbol: str) -> list[str]:
    sym = unicodedata.normalize("NFKC", symbol).strip().upper()
    base = re.sub(r"\.(TW|TWO|T)$", "", sym)
    if market == "TW":
        return [f"{base}.TW", f"{base}.TWO"]
    if market == "TWO":
        return [f"{base}.TWO", f"{base}.TW"]
    if market == "JP":
        return [f"{base}.T"]
    cands = [base]
    if "." in base and not base.endswith(".US"):
        cands.append(base.replace(".", "-"))
    return cands


def _extract_yahoo_spot_and_date(result: dict) -> tuple[float, str]:
    meta = result.get("meta") or {}
    bars = parse_bars(result)
    spot = meta.get("regularMarketPrice")
    if not _is_finite_num(spot) or spot <= 0:
        spot = bars[-1]["close"] if bars else None
    if not _is_finite_num(spot) or spot <= 0:
        raise UpstreamError(502, "missing positive quote price")

    mtime = meta.get("regularMarketTime")
    tz_tw = timezone(timedelta(hours=8))
    if isinstance(mtime, (int, float)) and mtime > 0:
        as_of = datetime.fromtimestamp(mtime, tz_tw).strftime("%Y-%m-%d")
    elif bars:
        as_of = bars[-1]["date"]
    else:
        as_of = datetime.now(tz_tw).strftime("%Y-%m-%d")
    return float(spot), as_of


def _quote_as_of_taipei(q: dict) -> str:
    tz_tw = timezone(timedelta(hours=8))
    mtime = q.get("regularMarketTime")
    if isinstance(mtime, (int, float)) and mtime > 0:
        return datetime.fromtimestamp(mtime, tz_tw).strftime("%Y-%m-%d")
    updated_at = q.get("updatedAt")
    if isinstance(updated_at, str) and len(updated_at) >= 10 and _is_valid_iso_date(updated_at[:10]):
        return updated_at[:10]
    return datetime.now(tz_tw).strftime("%Y-%m-%d")


def _fetch_portfolio_instrument_quote(market: str, sym: str) -> dict:
    last_err: Exception | None = None
    for cand in _portfolio_candidate_yahoos(market, sym):
        try:
            q = build_quote(cand)
            spot = q.get("spot")
            if _is_finite_num(spot) and float(spot) > 0:
                return {
                    "market": market,
                    "symbol": sym,
                    "currency": PORTFOLIO_MARKET_CURRENCY[market],
                    "price": round(float(spot), 4),
                    "asOf": _quote_as_of_taipei(q),
                    "source": "K棒即時報價 (Yahoo)",
                    "name": q.get("name") or sym,
                    "yahooSymbol": q.get("yahooSymbol") or cand,
                }
        except UpstreamError as exc:
            if exc.status == 429:
                raise
            last_err = exc
        except Exception as exc:
            last_err = exc

        # 5d 查無資料時（例如連假期間）改以 1mo 備援
        try:
            res = fetch_yahoo_chart(cand, "1d", "1mo")
            price, as_of = _extract_yahoo_spot_and_date(res)
            meta = res.get("meta") or {}
            return {
                "market": market,
                "symbol": sym,
                "currency": PORTFOLIO_MARKET_CURRENCY[market],
                "price": round(price, 4),
                "asOf": as_of,
                "source": "K棒即時報價 (Yahoo)",
                "name": meta.get("shortName") or meta.get("longName") or sym,
                "yahooSymbol": cand,
            }
        except UpstreamError as exc:
            if exc.status == 429:
                raise
            last_err = exc
        except Exception as exc:
            last_err = exc

    raise UpstreamError(404, f"{last_err or 'no quote data'}")


def _resolve_portfolio_candidates(raw_symbol: str, raw_market: str = "AUTO") -> tuple[str, list[tuple[str, str]]]:
    s = unicodedata.normalize("NFKC", raw_symbol).strip().upper()
    s = re.sub(r"\s*:\s*", ":", s)
    if not s or not SYMBOL_RE.match(s):
        raise UpstreamError(400, "invalid symbol")

    mkt = unicodedata.normalize("NFKC", raw_market or "AUTO").strip().upper() or "AUTO"
    if mkt not in ("AUTO", *VALID_PORTFOLIO_MARKETS):
        mkt = "AUTO"

    # Respect explicit market prefix/suffix first
    m = re.fullmatch(r"(?:TYO|TSE|JP|JPX):([0-9A-Z]+)", s)
    if m:
        base = m.group(1)
        return base, [("JP", f"{base}.T")]
    m = re.fullmatch(r"(?:TW|TWSE|TPE):([0-9A-Z]+)", s)
    if m:
        base = m.group(1)
        return base, [("TW", f"{base}.TW"), ("TWO", f"{base}.TWO")]
    m = re.fullmatch(r"(?:TWO|TPEX|OTC):([0-9A-Z]+)", s)
    if m:
        base = m.group(1)
        return base, [("TWO", f"{base}.TWO"), ("TW", f"{base}.TW")]
    m = re.fullmatch(r"([0-9A-Z]+)\.(?:T|JP|TYO|TSE|JPX)", s)
    if m:
        base = m.group(1)
        return base, [("JP", f"{base}.T")]
    if s.endswith(".TWO"):
        base = s[:-4]
        return base, [("TWO", f"{base}.TWO"), ("TW", f"{base}.TW")]
    if s.endswith(".TW"):
        base = s[:-3]
        return base, [("TW", f"{base}.TW"), ("TWO", f"{base}.TWO")]

    base = s
    if mkt == "JP":
        return base, [("JP", f"{base}.T")]
    if mkt == "TW":
        return base, [("TW", f"{base}.TW"), ("TWO", f"{base}.TWO")]
    if mkt == "TWO":
        return base, [("TWO", f"{base}.TWO"), ("TW", f"{base}.TW")]
    if mkt == "US":
        cands = [("US", base)]
        if "." in base and not base.endswith(".US"):
            cands.append(("US", base.replace(".", "-")))
        return base, cands

    # AUTO mode: scan TWSE (.TW) / TPEx (.TWO) for numeric/TW ETF codes, US for others; never scan JP unless specified
    if re.fullmatch(r"\d{4,6}[A-Z]?", base):
        return base, [("TW", f"{base}.TW"), ("TWO", f"{base}.TWO")]
    cands = [("US", base)]
    if "." in base and not base.endswith(".US"):
        cands.append(("US", base.replace(".", "-")))
    return base, cands


def resolve_portfolio_instrument(raw_symbol: str, raw_market: str = "AUTO") -> dict:
    base, candidates = _resolve_portfolio_candidates(raw_symbol, raw_market)
    last_err: Exception | None = None
    for resolved_mkt, ysym in candidates:
        try:
            q = build_quote(ysym)
            spot = q.get("spot")
            if _is_finite_num(spot) and float(spot) > 0:
                actual_ysym = str(q.get("yahooSymbol") or ysym).upper()
                if actual_ysym.endswith(".TWO"):
                    resolved_mkt = "TWO"
                elif actual_ysym.endswith(".TW"):
                    resolved_mkt = "TW"
                elif actual_ysym.endswith(".T"):
                    resolved_mkt = "JP"
                return {
                    "ok": True,
                    "market": resolved_mkt,
                    "symbol": base,
                    "yahooSymbol": actual_ysym,
                    "name": q.get("name") or base,
                    "currency": PORTFOLIO_MARKET_CURRENCY[resolved_mkt],
                    "price": round(float(spot), 4),
                    "asOf": _quote_as_of_taipei(q),
                    "source": "K棒即時報價 (Yahoo)",
                }
        except UpstreamError as exc:
            if exc.status == 429:
                raise
            last_err = exc
        except Exception as exc:
            last_err = exc

        try:
            res = fetch_yahoo_chart(ysym, "1d", "1mo")
            price, as_of = _extract_yahoo_spot_and_date(res)
            meta = res.get("meta") or {}
            return {
                "ok": True,
                "market": resolved_mkt,
                "symbol": base,
                "yahooSymbol": ysym,
                "name": meta.get("shortName") or meta.get("longName") or base,
                "currency": PORTFOLIO_MARKET_CURRENCY[resolved_mkt],
                "price": round(price, 4),
                "asOf": as_of,
                "source": "K棒即時報價 (Yahoo)",
            }
        except UpstreamError as exc:
            if exc.status == 429:
                raise
            last_err = exc
        except Exception as exc:
            last_err = exc

    raise UpstreamError(404, f"找不到標的 {raw_symbol}（已嘗試 {', '.join(y for _, y in candidates)}）：{last_err or 'no data'}")


def fetch_portfolio_market_snapshot(raw_body: bytes) -> dict:
    if len(raw_body) > 128 * 1024:
        raise UpstreamError(400, "request too large")
    try:
        payload = json.loads(raw_body.decode("utf-8")) if raw_body else {}
    except Exception as exc:
        raise UpstreamError(400, f"invalid json: {exc}") from exc
    if not isinstance(payload, dict):
        raise UpstreamError(400, "invalid payload")

    instruments = payload.get("instruments") or []
    if not isinstance(instruments, list):
        raise UpstreamError(400, "instruments must be a list")

    targets: list[tuple[str, str]] = []
    seen_req: set[str] = set()
    for item in instruments[:80]:
        if not isinstance(item, dict):
            continue
        market = str(item.get("market") or "").strip().upper()
        sym = str(item.get("symbol") or "").strip().upper()
        if market not in VALID_PORTFOLIO_MARKETS or not sym:
            continue
        key = f"{market}:{sym}"
        if key in seen_req:
            continue
        seen_req.add(key)
        targets.append((market, sym))

    fresh_quotes: list[dict] = []
    errors: list[dict] = []
    rate_limited = False

    def _run_quote(item: tuple[str, str]):
        market, sym = item
        try:
            return ("ok", item, _fetch_portfolio_instrument_quote(market, sym))
        except UpstreamError as exc:
            return ("429" if exc.status == 429 else "err", item, str(exc))
        except Exception as exc:
            return ("err", item, str(exc))

    if targets:
        with ThreadPoolExecutor(max_workers=min(6, len(targets))) as pool:
            for status_kind, (market, sym), res in pool.map(_run_quote, targets):
                if status_kind == "ok":
                    fresh_quotes.append(res)
                elif status_kind == "429":
                    if not rate_limited:
                        rate_limited = True
                        errors.append({"message": "行情來源速率受限 (HTTP 429)，已保留先前快取報價"})
                else:
                    errors.append({"symbol": f"{market}:{sym}", "message": f"無法取得 {market}:{sym} 行情：{res}"})

    fx_rates: dict[str, float] = {"TWD": 1.0}
    fx_as_of = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")

    if not rate_limited:
        try:
            usd_q = build_quote("USD/TWD")
            usd_spot = usd_q.get("spot")
            if _is_finite_num(usd_spot) and float(usd_spot) > 0:
                fx_rates["USD"] = round(float(usd_spot), 6)
                fx_as_of = _quote_as_of_taipei(usd_q)
            else:
                usd_res = fetch_yahoo_chart("TWD=X", "1d", "1mo")
                usd_price, usd_date = _extract_yahoo_spot_and_date(usd_res)
                fx_rates["USD"] = round(usd_price, 6)
                fx_as_of = usd_date
        except UpstreamError as exc:
            if exc.status == 429:
                rate_limited = True
                errors.append({"message": "匯率來源速率受限 (HTTP 429)，已保留先前快取匯率"})
            else:
                errors.append({"symbol": "USD/TWD", "message": f"無法取得 USD/TWD 匯率：{exc}"})
        except Exception as exc:
            errors.append({"symbol": "USD/TWD", "message": f"無法取得 USD/TWD 匯率：{exc}"})

    if not rate_limited:
        jpy_ok = False
        for jpy_sym in ("JPYTWD=X",):
            try:
                jpy_q = build_quote(jpy_sym)
                jpy_spot = jpy_q.get("spot")
                if _is_finite_num(jpy_spot) and float(jpy_spot) > 0:
                    fx_rates["JPY"] = round(float(jpy_spot), 6)
                    fx_as_of = _quote_as_of_taipei(jpy_q)
                    jpy_ok = True
                    break
            except UpstreamError as exc:
                if exc.status == 429:
                    rate_limited = True
                    errors.append({"message": "匯率來源速率受限 (HTTP 429)，已保留先前快取匯率"})
                    break
            except Exception:
                pass
            if not jpy_ok and not rate_limited:
                try:
                    jpy_res = fetch_yahoo_chart(jpy_sym, "1d", "1mo")
                    jpy_price, jpy_date = _extract_yahoo_spot_and_date(jpy_res)
                    fx_rates["JPY"] = round(jpy_price, 6)
                    fx_as_of = jpy_date
                    jpy_ok = True
                except UpstreamError as exc:
                    if exc.status == 429:
                        rate_limited = True
                        errors.append({"message": "匯率來源速率受限 (HTTP 429)，已保留先前快取匯率"})
                except Exception:
                    pass

        if not jpy_ok and not rate_limited and "USD" in fx_rates:
            try:
                usdjpy_q = build_quote("JPY=X")
                usdjpy_spot = usdjpy_q.get("spot")
                if _is_finite_num(usdjpy_spot) and float(usdjpy_spot) > 0:
                    fx_rates["JPY"] = round(fx_rates["USD"] / float(usdjpy_spot), 6)
                    fx_as_of = _quote_as_of_taipei(usdjpy_q)
                    jpy_ok = True
                else:
                    usdjpy_res = fetch_yahoo_chart("JPY=X", "1d", "1mo")
                    usdjpy_price, usdjpy_date = _extract_yahoo_spot_and_date(usdjpy_res)
                    if usdjpy_price > 0:
                        fx_rates["JPY"] = round(fx_rates["USD"] / usdjpy_price, 6)
                        fx_as_of = usdjpy_date
                        jpy_ok = True
            except UpstreamError as exc:
                if exc.status == 429:
                    rate_limited = True
                    errors.append({"message": "匯率來源速率受限 (HTTP 429)，已保留先前快取匯率"})
            except Exception:
                pass

        if not jpy_ok and not rate_limited:
            errors.append({"symbol": "JPY/TWD", "message": "無法取得 JPY/TWD 匯率"})

    fresh_fx = (
        {"base": "TWD", "rates": fx_rates, "asOf": fx_as_of, "source": "K棒即時匯率 (Yahoo)"}
        if ("USD" in fx_rates or "JPY" in fx_rates)
        else None
    )
    fetched_at = datetime.now(timezone.utc).isoformat()

    with _portfolio_lock:
        existing = _read_portfolio_locked()
        merged_cache = _sanitize_quote_cache(
            {"quotes": fresh_quotes, "fx": fresh_fx, "fetchedAt": fetched_at},
            existing["quoteCache"],
        )
        existing["quoteCache"] = merged_cache
        _write_portfolio_locked(existing)

    return {
        "ok": True,
        "quotes": merged_cache["quotes"],
        "fx": merged_cache["fx"],
        "errors": errors,
        "fetchedAt": fetched_at,
        "rateLimited": rate_limited,
    }


def _is_non_analyst_symbol(ysym: str) -> bool:
    s = ysym.strip().upper()
    if not s or s.startswith("^") or s.endswith("=X") or s.endswith("=F"):
        return True
    if "-" in s:
        parts = s.rsplit("-", 1)
        if len(parts) == 2 and parts[1] in _CRYPTO_QUOTES and len(parts[0]) >= 2:
            return True
    return False


def _parse_url_host_port(url: str) -> tuple[str, int, bool]:
    p = urllib.parse.urlparse(url)
    is_https = p.scheme == "https"
    host = p.hostname or "127.0.0.1"
    port = p.port or (443 if is_https else 80)
    return host, port, is_https


def _tcp_port_open(host: str, port: int, timeout: float = 0.3) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _probe_http_health(host: str, port: int, path: str, timeout: float = 1.5) -> tuple[bool, str | None]:
    conn: http.client.HTTPConnection | None = None
    try:
        conn = http.client.HTTPConnection(host, port, timeout=timeout)
        conn.request("GET", path, headers={"Accept": "application/json"})
        resp = conn.getresponse()
        raw = resp.read(524288)
        if resp.status != 200:
            return False, f"HTTP {resp.status}"
        data = json.loads(raw.decode("utf-8", errors="replace"))
        if isinstance(data, dict) and data.get("status") == "ok":
            return True, None
        return False, "unhealthy status"
    except Exception as exc:
        return False, str(exc)
    finally:
        if conn is not None:
            with contextlib.suppress(Exception):
                conn.close()


def probe_quantglass_health() -> dict:
    global _qg_start_ts
    gw_host, gw_port, _ = _parse_url_host_port(QUANTGLASS_URL)
    kronos_host, kronos_port, _ = _parse_url_host_port(QUANTGLASS_KRONOS_URL)
    targets = [("gateway", gw_host, gw_port, "/api/health"), ("kronos", kronos_host, kronos_port, "/health")]
    def _check(item):
        name, host, port, path = item
        ok, err = _probe_http_health(host, port, path, timeout=1.5)
        return name, ok, err
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = {name: (ok, err) for name, ok, err in pool.map(_check, targets)}
    gw_ok = results["gateway"][0]
    workers = {"kronos": results["kronos"][0]}
    all_workers_ok, any_worker_ok = all(workers.values()), any(workers.values())
    ready_count, total_count = int(gw_ok) + sum(1 for value in workers.values() if value), 1 + len(workers)
    now, crashed = time.monotonic(), []
    with _qg_start_lock:
        for name, proc in list(_qg_procs.items()):
            port_up = gw_ok if name == "gateway" else workers.get(name, False)
            if port_up:
                _qg_procs.pop(name, None)
            else:
                rc = proc.poll()
                if rc is not None:
                    crashed.append(name)
                    _qg_procs.pop(name, None)
        starting = _qg_start_ts > 0.0 and (now - _qg_start_ts) < QG_START_GRACE_SEC
    if gw_ok and all_workers_ok:
        online, error_msg = True, None
    elif starting:
        online, error_msg = False, f"啟動中 ({ready_count}/{total_count} 就緒)..."
    elif crashed:
        online, error_msg = bool(gw_ok and any_worker_ok), f"模型服務啟動失敗: {', '.join(crashed)}"
    elif not gw_ok:
        online, error_msg = False, "QuantGlass gateway offline"
    elif not any_worker_ok:
        online, error_msg = False, "Kronos worker offline"
    else:
        online, error_msg = True, None
    return {"online": bool(online), "gatewayOnline": bool(gw_ok), "allWorkersOnline": bool(all_workers_ok),
            "readyCount": ready_count, "totalCount": total_count, "gateway_url": QUANTGLASS_URL,
            "starting": bool(starting), "venvReady": QUANTGLASS_MANAGED_EXTERNALLY or _has_quantglass_venvs(PRICE_PREDICTION_ROOT),
            "workers": workers, "models": list(QUANTGLASS_MODELS), "error": error_msg}

def collect_quantglass_forecast_summary(
    symbol: str, *, horizon: int = 30, timeout: float = 20.0
) -> dict | None:
    """Collect QuantGlass terminal-horizon quantiles for the gatekeeper.

    Returns ``None`` immediately when the gateway is offline (never waits,
    never substitutes a local simulation).  On success, reads the SSE
    stream until ``stream_complete``/EOF/timeout and returns
    ``{symbol, horizon, models, entrySignal}`` with finite-only
    ``{p10,p25,p50,p75,p90,steps}`` per model, else ``None``.
    """
    try:
        health = probe_quantglass_health()
    except Exception:
        return None
    if not isinstance(health, dict) or not health.get("online"):
        return None

    conn: http.client.HTTPConnection | None = None
    try:
        ysym = resolve_yahoo(symbol)
    except Exception:
        ysym = symbol
    models_summary: dict[str, dict] = {}
    entry_signal: Any = None
    current_event = ""
    current_data: list[str] = []
    try:
        gw_host, gw_port, is_https = _parse_url_host_port(QUANTGLASS_URL)
        conn_cls = http.client.HTTPSConnection if is_https else http.client.HTTPConnection
        conn = conn_cls(gw_host, gw_port, timeout=1.5)
        conn.connect()
        if conn.sock is not None:
            conn.sock.settimeout(timeout)
        upstream_qs = urllib.parse.urlencode(
            {
                "symbol": ysym,
                "timeframe": "1d",
                "horizon": str(horizon),
                "model_ids": ",".join(QUANTGLASS_MODELS),
                "live": "true",
            }
        )
        conn.request(
            "GET",
            f"/api/forecast/stream?{upstream_qs}",
            headers={
                "Accept": "text/event-stream",
                "Cache-Control": "no-cache",
                "Connection": "close",
            },
        )
        resp = conn.getresponse()
        if resp.status != 200:
            return None

        def _consume_event(event_name: str, data_lines: list[str]) -> bool:
            nonlocal entry_signal
            if event_name == "stream_complete":
                return True
            payload_text = "\n".join(data_lines).strip()
            if not payload_text:
                return False
            try:
                data = json.loads(payload_text)
            except (ValueError, TypeError):
                return False
            if not isinstance(data, dict):
                return False
            if event_name == "entry_signal":
                entry_signal = data
                return False
            if event_name == "model_forecast":
                pred = data.get("prediction") if isinstance(data.get("prediction"), dict) else data
                mid = data.get("model_id") or pred.get("model_id")
                quantiles = pred.get("quantiles") if isinstance(pred, dict) else None
                if mid and isinstance(quantiles, list) and quantiles:
                    term = quantiles[-1]
                    if isinstance(term, dict):
                        p50 = term.get("q50")
                        if isinstance(p50, (int, float)) and not isinstance(p50, bool) and math.isfinite(p50):
                            summary: dict[str, Any] = {"steps": len(quantiles)}
                            for out_key, in_key in (
                                ("p10", "q10"), ("p25", "q25"), ("p50", "q50"),
                                ("p75", "q75"), ("p90", "q90"),
                            ):
                                val = term.get(in_key)
                                if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val):
                                    summary[out_key] = float(val)
                            models_summary[str(mid)] = summary
                return False
            return False

        while True:
            raw_line = resp.readline()
            if not raw_line:
                break
            line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
            if line == "":
                if current_event or current_data:
                    done = _consume_event(current_event, current_data)
                    current_event, current_data = "", []
                    if done:
                        break
                continue
            if line.startswith("event:"):
                current_event = line[len("event:"):].strip()
            elif line.startswith("data:"):
                current_data.append(line[len("data:"):].strip())
        if current_event or current_data:
            _consume_event(current_event, current_data)
    except Exception:
        return None
    finally:
        if conn is not None:
            with contextlib.suppress(Exception):
                conn.close()

    if not models_summary:
        return None
    return {
        "symbol": ysym,
        "horizon": horizon,
        "models": models_summary,
        "entrySignal": entry_signal,
    }


def start_quantglass_services() -> dict:
    global _qg_start_ts
    health = probe_quantglass_health()
    if QUANTGLASS_MANAGED_EXTERNALLY:
        return {"started": True, "status": "already_online" if health["online"] else "managed_externally", "managedBy": "docker-compose", "models": list(QUANTGLASS_MODELS)}
    if health["gatewayOnline"] and health["allWorkersOnline"]:
        return {"started": True, "status": "already_online"}

    if not PRICE_PREDICTION_ROOT.is_dir():
        raise UpstreamError(
            500,
            f"forecast_engine directory not found: {PRICE_PREDICTION_ROOT}",
        )

    missing_bins: list[str] = []
    for name, venv_dir, _app, _port, _path in QUANTGLASS_SERVICES:
        py_exe = _venv_python(PRICE_PREDICTION_ROOT, venv_dir)
        if not py_exe.is_file():
            missing_bins.append(f"{name}:{py_exe}")
    if missing_bins:
        setup_hint = (
            "forecast_engine/scripts/setup_models.ps1"
            if sys.platform == "win32"
            else "forecast_engine/scripts/setup_models.sh"
        )
        raise UpstreamError(
            500,
            f"missing QuantGlass venv python: {', '.join(missing_bins)}. Run {setup_hint} first.",
        )

    gw_host, _gw_port, _ = _parse_url_host_port(QUANTGLASS_URL)
    data_dir = PRICE_PREDICTION_ROOT / "data"
    data_dir.mkdir(parents=True, exist_ok=True)

    env = {**os.environ, "QUANTGLASS_WORKER_MODE": "live", "PYTHONUNBUFFERED": "1"}
    creationflags = 0
    if sys.platform == "win32":
        creationflags = (
            getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
        )

    spawned_names: list[str] = []
    with _qg_start_lock:
        for name, venv_dir, app_spec, port, _health_path in QUANTGLASS_SERVICES:
            if _tcp_port_open(gw_host, port, timeout=0.25):
                continue
            existing = _qg_procs.get(name)
            if existing is not None and existing.poll() is None:
                continue

            py_exe = _venv_python(PRICE_PREDICTION_ROOT, venv_dir)
            log_path = data_dir / f"qg_{name}.log"
            log_fh = open(log_path, "ab")
            try:
                proc = subprocess.Popen(
                    [str(py_exe), "-m", "uvicorn", app_spec, "--host", gw_host, "--port", str(port)],
                    cwd=str(PRICE_PREDICTION_ROOT),
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=log_fh,
                    stderr=subprocess.STDOUT,
                    creationflags=creationflags,
                    close_fds=True,
                )
                _qg_procs[name] = proc
                spawned_names.append(name)
            except Exception as exc:
                raise UpstreamError(500, f"failed to launch {name}: {exc}") from exc
            finally:
                with contextlib.suppress(Exception):
                    log_fh.close()

        _qg_start_ts = time.monotonic()

    return {"started": True, "status": "starting", "spawned": spawned_names}


def _find_listening_pids_on_ports(ports: set[int]) -> set[int]:
    if not ports:
        return set()
    pids: set[int] = set()
    self_pid = os.getpid()
    if sys.platform == "win32":
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        with contextlib.suppress(Exception):
            res = subprocess.run(
                ["netstat", "-ano", "-p", "TCP"],
                capture_output=True,
                text=True,
                timeout=5,
                creationflags=creationflags,
            )
            for line in (res.stdout or "").splitlines():
                parts = line.split()
                if len(parts) < 5 or parts[0].upper() != "TCP" or parts[3].upper() != "LISTENING":
                    continue
                local_addr = parts[1]
                if ":" not in local_addr:
                    continue
                with contextlib.suppress(ValueError):
                    port = int(local_addr.rsplit(":", 1)[1])
                    pid = int(parts[4])
                    if port in ports and pid > 0 and pid != self_pid:
                        pids.add(pid)
    else:
        with contextlib.suppress(Exception):
            for port in ports:
                res = subprocess.run(
                    ["lsof", "-ti", f"tcp:{port}", "-sTCP:LISTEN"],
                    capture_output=True,
                    text=True,
                    timeout=3,
                )
                for tok in (res.stdout or "").split():
                    with contextlib.suppress(ValueError):
                        pid = int(tok)
                        if pid > 0 and pid != self_pid:
                            pids.add(pid)
    return pids


def stop_quantglass_services() -> list[int]:
    global _qg_start_ts
    if QUANTGLASS_MANAGED_EXTERNALLY:
        return []
    stopped: set[int] = set()
    self_pid = os.getpid()

    with _qg_start_lock:
        for proc in _qg_procs.values():
            if proc.poll() is None:
                if proc.pid and proc.pid != self_pid:
                    stopped.add(proc.pid)
                with contextlib.suppress(Exception):
                    proc.terminate()
        _qg_procs.clear()
        _qg_start_ts = 0.0

    target_ports = {port for _, _, _, port, _ in QUANTGLASS_SERVICES}
    with contextlib.suppress(Exception):
        _, gw_port, _ = _parse_url_host_port(QUANTGLASS_URL)
        if gw_port > 0:
            target_ports.add(gw_port)

    listening_pids = _find_listening_pids_on_ports(target_ports)
    all_pids = stopped | listening_pids

    if sys.platform == "win32":
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        for pid in sorted(all_pids):
            with contextlib.suppress(Exception):
                subprocess.run(
                    ["taskkill", "/PID", str(pid), "/T", "/F"],
                    capture_output=True,
                    timeout=5,
                    creationflags=creationflags,
                )
    else:
        import signal
        for pid in sorted(all_pids):
            with contextlib.suppress(Exception):
                os.kill(pid, signal.SIGTERM)

    return sorted(all_pids)


def _schedule_server_shutdown(delay: float = 0.35) -> None:
    global _shutdown_initiated
    with _shutdown_lock:
        if _shutdown_initiated:
            return
        _shutdown_initiated = True

    def _shutdown_worker():
        time.sleep(max(0.05, delay))
        srv = _active_httpd
        if srv is not None:
            with contextlib.suppress(Exception):
                srv.shutdown()
            with contextlib.suppress(Exception):
                srv.server_close()
        os._exit(0)

    threading.Thread(target=_shutdown_worker, daemon=True, name="shutdown-worker").start()


def fib_ratio_to_grid(r: float) -> float:
    """Map Fibonacci retracement ratio to piecewise-linear grid index (0..8) with linear extrapolation."""
    rf = float(r)
    if rf < FIB_RATIOS[0]:
        return (rf - FIB_RATIOS[0]) / (FIB_RATIOS[1] - FIB_RATIOS[0])
    if rf > FIB_RATIOS[-1]:
        return float(len(FIB_RATIOS) - 1) + (rf - FIB_RATIOS[-1]) / (FIB_RATIOS[-1] - FIB_RATIOS[-2])
    for i in range(len(FIB_RATIOS) - 1):
        lo, hi = FIB_RATIOS[i], FIB_RATIOS[i + 1]
        if lo <= rf <= hi:
            return float(i) + (rf - lo) / (hi - lo)
    return float(len(FIB_RATIOS) - 1)


def fib_grid_to_ratio(g: float) -> float:
    """Map grid index g back to Fibonacci ratio with piecewise-linear inverse interpolation."""
    gf = float(g)
    if not math.isfinite(gf):
        return 0.5
    if gf < 0.0:
        return FIB_RATIOS[0] + gf * (FIB_RATIOS[1] - FIB_RATIOS[0])
    last_idx = float(len(FIB_RATIOS) - 1)
    if gf > last_idx:
        return FIB_RATIOS[-1] + (gf - last_idx) * (FIB_RATIOS[-1] - FIB_RATIOS[-2])
    lo_idx = int(math.floor(gf))
    if lo_idx >= len(FIB_RATIOS) - 1:
        return FIB_RATIOS[-1]
    frac = gf - lo_idx
    return FIB_RATIOS[lo_idx] + frac * (FIB_RATIOS[lo_idx + 1] - FIB_RATIOS[lo_idx])


def _percentile_linear(values: list[float], q: float) -> float:
    """Numpy-compatible linear percentile interpolation (method='linear')."""
    if not values:
        return 0.0
    s = sorted(values)
    n = len(s)
    if n == 1:
        return float(s[0])
    pos = (q / 100.0) * (n - 1)
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return float(s[lo])
    return float(s[lo] + (pos - lo) * (s[hi] - s[lo]))


def round_clean_entry_price(price: float) -> float:
    """Round raw reference entry price to a clean order-book step (mirrors fib_entry.py)."""
    p = float(price)
    if not math.isfinite(p) or p <= 0.0:
        return 0.0
    if p >= 2000.0:
        step = 100.0
    elif p >= 1000.0:
        step = 50.0
    elif p >= 200.0:
        step = 10.0
    elif p >= 50.0:
        step = 5.0
    elif p >= 10.0:
        step = 1.0
    elif p >= 1.0:
        step = 0.5
    else:
        return round(p, 4)
    rounded = round(p / step) * step
    return round(float(max(step if p >= 1.0 else 0.0001, rounded)), 4)


def _describe_fib_grid_band(grid_val: float) -> str:
    if grid_val >= 6.0:
        return f"> 1.0 (高於目標價，約 {fib_grid_to_ratio(grid_val):.3f})"
    if grid_val <= 0.0:
        return f"<= 0 (低於起漲點，約 {fib_grid_to_ratio(grid_val):.3f})"
    lo_idx = max(0, min(len(FIB_LABELS) - 2, int(math.floor(grid_val))))
    hi_idx = lo_idx + 1
    return f"{FIB_LABELS[lo_idx]} ~ {FIB_LABELS[hi_idx]}"


def _get_yahoo_crumb_opener(force_refresh: bool = False) -> tuple[urllib.request.OpenerDirector, str]:
    now = time.monotonic()
    with _yahoo_crumb_lock:
        if (
            not force_refresh
            and _yahoo_crumb_state["crumb"]
            and _yahoo_crumb_state["opener"]
            and (now - float(_yahoo_crumb_state["ts"])) < 1800.0
        ):
            return _yahoo_crumb_state["opener"], str(_yahoo_crumb_state["crumb"])  # type: ignore[return-value]

        jar = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
        opener.addheaders = [
            ("User-Agent", USER_AGENT),
            ("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
            ("Accept-Language", "en-US,en;q=0.9"),
        ]
        # fc.yahoo.com intentionally returns 404 while setting the A3 session cookie
        try:
            with opener.open("https://fc.yahoo.com", timeout=6.0) as r:
                r.read(256)
        except urllib.error.HTTPError:
            pass

        req = urllib.request.Request(
            "https://query1.finance.yahoo.com/v1/test/getcrumb",
            headers={"User-Agent": USER_AGENT, "Accept": "text/plain"},
        )
        with opener.open(req, timeout=6.0) as r:
            crumb = r.read().decode("utf-8", errors="replace").strip()
        if not crumb or "<" in crumb:
            raise RuntimeError("invalid yahoo crumb")

        _yahoo_crumb_state["ts"] = time.monotonic()
        _yahoo_crumb_state["crumb"] = crumb
        _yahoo_crumb_state["opener"] = opener
        return opener, crumb


def _fetch_yahoo_analyst_via_crumb(ysym: str) -> dict[str, float] | None:
    for attempt in range(2):
        try:
            opener, crumb = _get_yahoo_crumb_opener(force_refresh=(attempt > 0))
            url = (
                f"https://query2.finance.yahoo.com/v10/finance/quoteSummary/"
                f"{urllib.parse.quote(ysym, safe='')}?"
                f"{urllib.parse.urlencode({'modules': 'financialData', 'crumb': crumb})}"
            )
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
            with opener.open(req, timeout=6.0) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
            res_list = ((data.get("quoteSummary") or {}).get("result")) or []
            if not res_list:
                return None
            fd = res_list[0].get("financialData") or {}
            field_map = {
                "mean": "targetMeanPrice",
                "median": "targetMedianPrice",
                "low": "targetLowPrice",
                "high": "targetHighPrice",
                "current": "currentPrice",
            }
            parsed: dict[str, float] = {}
            for dst, src in field_map.items():
                val = fd.get(src)
                if isinstance(val, dict):
                    val = val.get("raw")
                try:
                    fv = float(val)
                    if math.isfinite(fv) and fv > 0.0:
                        parsed[dst] = round(fv, 4)
                except (TypeError, ValueError):
                    continue
            if parsed.get("mean") or parsed.get("median"):
                return parsed
            return None
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403) and attempt == 0:
                continue
            return None
        except Exception:
            if attempt == 0:
                continue
            return None
    return None


def _fetch_yahoo_analyst_via_venv_yfinance(ysym: str) -> dict[str, float] | None:
    py_exe = _venv_python(PRICE_PREDICTION_ROOT, ".venv-gateway")
    if not py_exe.is_file():
        return None
    code = (
        "import json, math, os, shutil, sys, tempfile\n"
        "try:\n"
        "    import certifi\n"
        "    src = certifi.where()\n"
        "    dst = os.path.join(tempfile.gettempdir(), 'quantglass_cacert.pem')\n"
        "    if not os.path.isfile(dst):\n"
        "        shutil.copyfile(src, dst)\n"
        "    os.environ['SSL_CERT_FILE'] = dst\n"
        "    os.environ['CURL_CA_BUNDLE'] = dst\n"
        "except Exception:\n"
        "    pass\n"
        "import yfinance as yf\n"
        "raw = yf.Ticker(sys.argv[1]).analyst_price_targets\n"
        "out = {}\n"
        "if isinstance(raw, dict):\n"
        "    for k in ('mean', 'median', 'low', 'high', 'current'):\n"
        "        try:\n"
        "            v = float(raw.get(k))\n"
        "            if math.isfinite(v) and v > 0:\n"
        "                out[k] = round(v, 4)\n"
        "        except Exception:\n"
        "            pass\n"
        "print(json.dumps(out))\n"
    )
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if sys.platform == "win32" else 0
    try:
        proc = subprocess.run(
            [str(py_exe), "-c", code, ysym],
            capture_output=True,
            text=True,
            timeout=10.0,
            creationflags=creationflags,
        )
        if proc.returncode != 0:
            return None
        out = json.loads((proc.stdout or "").strip() or "{}")
        if isinstance(out, dict) and (out.get("mean") or out.get("median")):
            return out
    except Exception:
        return None
    return None


def fetch_analyst_target_price_meta(ysym: str) -> tuple[dict[str, float] | None, str]:
    sym = ysym.strip().upper()
    if _is_non_analyst_symbol(sym):
        return None, "none"
    now = time.monotonic()
    with _analyst_lock:
        hit = _analyst_cache.get(sym)
        if hit and (now - hit[0]) < hit[1]:
            return hit[2], hit[3]

    source = "yahoo_crumb"
    result = _fetch_yahoo_analyst_via_crumb(sym)
    if result is None:
        result = _fetch_yahoo_analyst_via_venv_yfinance(sym)
        source = "yfinance_fallback" if result is not None else "none"

    ttl = ANALYST_TARGET_TTL if result is not None else ANALYST_NEGATIVE_TTL
    with _analyst_lock:
        prev = _analyst_cache.get(sym)
        if result is None and prev and prev[2] is not None:
            return prev[2], "stale_cache"
        _analyst_cache[sym] = (time.monotonic(), ttl, result, source)
    return result, source


def fetch_analyst_target_price(ysym: str) -> dict[str, float] | None:
    result, _source = fetch_analyst_target_price_meta(ysym)
    return result


def _extract_yahoo_float(val) -> float | None:
    if isinstance(val, dict):
        val = val.get("raw")
    try:
        fv = float(val)
        if math.isfinite(fv) and fv > 0.0:
            return round(fv, 4)
    except (TypeError, ValueError):
        pass
    return None


def _extract_yahoo_signed_float(val) -> float | None:
    """Extract a finite Yahoo numeric value, preserving zero and negative values (e.g. FCF, margins)."""
    if isinstance(val, dict):
        val = val.get("raw")
    try:
        fv = float(val)
        if math.isfinite(fv):
            return round(fv, 4)
    except (TypeError, ValueError):
        pass
    return None


_EXTRA_POSITIVE_FUNDAMENTAL_KEYS: tuple[str, ...] = (
    "currentPrice",
    "marketCap",
    "enterpriseValue",
    "sharesOutstanding",
    "beta",
    "totalRevenue",
    "totalCash",
    "totalDebt",
)
_EXTRA_SIGNED_FUNDAMENTAL_KEYS: tuple[str, ...] = (
    "freeCashflow",
    "operatingCashflow",
    "revenueGrowth",
    "earningsGrowth",
    "grossMargins",
    "operatingMargins",
    "profitMargins",
    "returnOnEquity",
    "payoutRatio",
    "dividendYield",
    "earningsGrowth0y",
    "earningsGrowth1y",
)
_EXTRA_FUNDAMENTAL_KEYS: tuple[str, ...] = (
    _EXTRA_POSITIVE_FUNDAMENTAL_KEYS + _EXTRA_SIGNED_FUNDAMENTAL_KEYS
)


def _normalize_dividend_yield(
    raw_dy: float | None,
    trailing_dy: float | None = None,
    div_rate: float | None = None,
    price: float | None = None,
) -> float | None:
    """Normalise Yahoo dividend yield to a decimal ratio in [0, 0.25].

    Guards against yfinance returning percentage points (e.g. 3.27 instead of
    0.0327) by cross-checking trailingAnnualDividendYield and dividendRate/price.
    """
    tdy_ok = trailing_dy is not None and math.isfinite(trailing_dy) and 0.0 <= trailing_dy <= 0.25
    rate_ratio: float | None = None
    if (
        div_rate is not None
        and price is not None
        and math.isfinite(div_rate)
        and math.isfinite(price)
        and div_rate > 0.0
        and price > 0.0
    ):
        cand = div_rate / price
        if 0.0 < cand <= 0.25:
            rate_ratio = cand

    if raw_dy is not None and math.isfinite(raw_dy) and raw_dy >= 0.0:
        if raw_dy > 0.25:
            if rate_ratio is not None:
                return round(rate_ratio, 4)
            if tdy_ok:
                return round(float(trailing_dy), 4)
            if raw_dy <= 25.0:
                return round(raw_dy / 100.0, 4)
            return None
        if tdy_ok and trailing_dy > 0.0 and raw_dy > trailing_dy * 20.0:
            return round(float(trailing_dy), 4)
        return round(raw_dy, 4)

    if rate_ratio is not None:
        return round(rate_ratio, 4)
    if tdy_ok:
        return round(float(trailing_dy), 4)
    return None


def _fetch_yahoo_fundamentals_via_crumb(ysym: str) -> dict[str, Any] | None:
    for attempt in range(2):
        try:
            opener, crumb = _get_yahoo_crumb_opener(force_refresh=(attempt > 0))
            url = (
                f"https://query2.finance.yahoo.com/v10/finance/quoteSummary/"
                f"{urllib.parse.quote(ysym, safe='')}?"
                f"{urllib.parse.urlencode({'modules': 'summaryDetail,defaultKeyStatistics,financialData,assetProfile,earningsTrend', 'crumb': crumb})}"
            )
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
            with opener.open(req, timeout=6.0) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
            res_list = ((data.get("quoteSummary") or {}).get("result")) or []
            if not res_list:
                return None
            r0 = res_list[0]
            sd = r0.get("summaryDetail") or {}
            ks = r0.get("defaultKeyStatistics") or {}
            fd = r0.get("financialData") or {}
            ap = r0.get("assetProfile") or {}
            et_list = ((r0.get("earningsTrend") or {}).get("trend")) or []
            parsed: dict[str, Any] = {}
            for key, val in (
                ("trailingPE", sd.get("trailingPE")),
                ("forwardPE", sd.get("forwardPE") or ks.get("forwardPE")),
                ("trailingEps", ks.get("trailingEps")),
                ("forwardEps", ks.get("forwardEps")),
                ("priceToBook", ks.get("priceToBook") or sd.get("priceToBook")),
                ("bookValue", ks.get("bookValue")),
                ("currentPrice", fd.get("currentPrice")),
                ("marketCap", sd.get("marketCap")),
                ("enterpriseValue", ks.get("enterpriseValue")),
                ("sharesOutstanding", ks.get("sharesOutstanding")),
                ("beta", sd.get("beta") or ks.get("beta")),
                ("totalRevenue", fd.get("totalRevenue")),
                ("totalCash", fd.get("totalCash")),
                ("totalDebt", fd.get("totalDebt")),
            ):
                fv = _extract_yahoo_float(val)
                if fv is not None:
                    parsed[key] = fv
            for key in _EXTRA_SIGNED_FUNDAMENTAL_KEYS:
                fv = _extract_yahoo_signed_float(fd.get(key))
                if fv is not None:
                    parsed[key] = fv
            payout_fv = _extract_yahoo_signed_float(sd.get("payoutRatio"))
            if payout_fv is not None:
                parsed["payoutRatio"] = payout_fv
            dy_norm = _normalize_dividend_yield(
                _extract_yahoo_signed_float(sd.get("dividendYield")),
                trailing_dy=_extract_yahoo_signed_float(sd.get("trailingAnnualDividendYield")),
                div_rate=_extract_yahoo_float(sd.get("dividendRate") or sd.get("trailingAnnualDividendRate")),
                price=parsed.get("currentPrice"),
            )
            if dy_norm is not None:
                parsed["dividendYield"] = dy_norm
            for item in et_list:
                if not isinstance(item, dict):
                    continue
                period = item.get("period")
                if period == "0y":
                    gv = _extract_yahoo_signed_float((item.get("growth") or {}).get("raw"))
                    if gv is not None:
                        parsed["earningsGrowth0y"] = gv
                elif period == "+1y":
                    gv = _extract_yahoo_signed_float((item.get("growth") or {}).get("raw"))
                    if gv is not None:
                        parsed["earningsGrowth1y"] = gv
            sector = str(ap.get("sector") or "").strip()
            industry = str(ap.get("industry") or "").strip()
            if sector:
                parsed["sector"] = sector
            if industry:
                parsed["industry"] = industry
            quote_ccy = str(sd.get("currency") or "").strip()
            fin_ccy = str(fd.get("financialCurrency") or "").strip()
            currency = fin_ccy or quote_ccy
            if currency:
                parsed["currency"] = currency
            if quote_ccy:
                parsed["quoteCurrency"] = quote_ccy
            if fin_ccy:
                parsed["financialCurrency"] = fin_ccy
            if parsed:
                return parsed
            return None
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403) and attempt == 0:
                continue
            return None
        except Exception:
            if attempt == 0:
                continue
            return None
    return None


def _fetch_yahoo_fundamentals_via_venv_yfinance(ysym: str) -> dict[str, Any] | None:
    py_exe = _venv_python(PRICE_PREDICTION_ROOT, ".venv-gateway")
    if not py_exe.is_file():
        return None
    pos_keys = (
        "trailingPE", "forwardPE", "trailingEps", "forwardEps",
        "priceToBook", "bookValue",
    ) + _EXTRA_POSITIVE_FUNDAMENTAL_KEYS
    code = (
        "import json, math, os, shutil, sys, tempfile\n"
        "try:\n"
        "    import certifi\n"
        "    src = certifi.where()\n"
        "    dst = os.path.join(tempfile.gettempdir(), 'quantglass_cacert.pem')\n"
        "    if not os.path.isfile(dst):\n"
        "        shutil.copyfile(src, dst)\n"
        "    os.environ['SSL_CERT_FILE'] = dst\n"
        "    os.environ['CURL_CA_BUNDLE'] = dst\n"
        "except Exception:\n"
        "    pass\n"
        "import yfinance as yf\n"
        "info = yf.Ticker(sys.argv[1]).info or {}\n"
        "out = {}\n"
        f"for k in {pos_keys!r}:\n"
        "    try:\n"
        "        v = float(info.get(k))\n"
        "        if math.isfinite(v) and v > 0:\n"
        "            out[k] = round(v, 4)\n"
        "    except Exception:\n"
        "        pass\n"
        f"for k in {tuple(k for k in _EXTRA_SIGNED_FUNDAMENTAL_KEYS if k != 'dividendYield')!r}:\n"
        "    try:\n"
        "        v = float(info.get(k))\n"
        "        if math.isfinite(v):\n"
        "            out[k] = round(v, 4)\n"
        "    except Exception:\n"
        "        pass\n"
        "for k in ('dividendYield', 'trailingAnnualDividendYield', 'dividendRate', 'trailingAnnualDividendRate'):\n"
        "    try:\n"
        "        v = float(info.get(k))\n"
        "        if math.isfinite(v):\n"
        "            out['_raw_' + k] = v\n"
        "    except Exception:\n"
        "        pass\n"
        "cur = str(info.get('financialCurrency') or info.get('currency') or '').strip()\n"
        "if cur:\n"
        "    out['currency'] = cur\n"
        "q_cur = str(info.get('currency') or '').strip()\n"
        "if q_cur:\n"
        "    out['quoteCurrency'] = q_cur\n"
        "f_cur = str(info.get('financialCurrency') or '').strip()\n"
        "if f_cur:\n"
        "    out['financialCurrency'] = f_cur\n"
        "sec = str(info.get('sector') or '').strip()\n"
        "if sec:\n"
        "    out['sector'] = sec\n"
        "ind = str(info.get('industry') or '').strip()\n"
        "if ind:\n"
        "    out['industry'] = ind\n"
        "print(json.dumps(out))\n"
    )
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if sys.platform == "win32" else 0
    try:
        proc = subprocess.run(
            [str(py_exe), "-c", code, ysym],
            capture_output=True,
            text=True,
            timeout=10.0,
            creationflags=creationflags,
        )
        if proc.returncode != 0:
            return None
        out = json.loads((proc.stdout or "").strip() or "{}")
        if isinstance(out, dict) and out:
            dy_norm = _normalize_dividend_yield(
                out.pop("_raw_dividendYield", None),
                trailing_dy=out.pop("_raw_trailingAnnualDividendYield", None),
                div_rate=out.pop("_raw_dividendRate", None) or out.pop("_raw_trailingAnnualDividendRate", None),
                price=out.get("currentPrice"),
            )
            for k in list(out.keys()):
                if k.startswith("_raw_"):
                    out.pop(k, None)
            if dy_norm is not None:
                out["dividendYield"] = dy_norm
            return out
    except Exception:
        return None
    return None


def _build_fundamentals_response(
    symbol: str, ysym: str, data: dict[str, Any] | None, source: str
) -> dict[str, Any]:
    d = data or {}
    payload: dict[str, Any] = {
        "ok": True,
        "available": bool(data),
        "symbol": symbol,
        "yahooSymbol": ysym,
        "trailingPE": d.get("trailingPE"),
        "forwardPE": d.get("forwardPE"),
        "trailingEps": d.get("trailingEps"),
        "forwardEps": d.get("forwardEps"),
        "priceToBook": d.get("priceToBook"),
        "bookValue": d.get("bookValue"),
        "currency": d.get("currency"),
        "quoteCurrency": d.get("quoteCurrency"),
        "financialCurrency": d.get("financialCurrency"),
        "sector": d.get("sector"),
        "industry": d.get("industry"),
        "source": source,
        "isFallback": source == "yfinance_fallback",
        "isStaleCache": source == "stale_cache",
    }
    for key in _EXTRA_FUNDAMENTAL_KEYS:
        payload[key] = d.get(key)
    return payload


def _is_non_fundamental_asset(ysym: str) -> bool:
    """Return True for Yahoo chart instruments that do not publish company fundamentals.

    ETF/index/fund symbols (for example 0050.TW) are valid tradable instruments,
    but Yahoo quoteSummary often has no company financialData for them. Inspect
    chart metadata, which is commonly already cached by quote/chart requests.
    Network/metadata failures must not block the normal fundamentals fallback.
    """
    try:
        chart = fetch_yahoo_chart(ysym, "1d", "5d")
        meta = chart.get("meta") or {}
        instrument_type = str(
            meta.get("instrumentType") or meta.get("quoteType") or ""
        ).strip().upper()
        return instrument_type in {"ETF", "MUTUALFUND", "MONEYMARKET", "INDEX"}
    except Exception:
        return False


def fetch_fundamentals(symbol: str) -> dict:
    ysym = resolve_yahoo(symbol)
    sym = ysym.strip().upper()
    if _is_non_analyst_symbol(sym) or _is_non_fundamental_asset(sym):
        return _build_fundamentals_response(symbol, ysym, None, "none")
    now = time.monotonic()
    with _fundamentals_lock:
        hit = _fundamentals_cache.get(sym)
        if hit and (now - hit[0]) < hit[1]:
            return _build_fundamentals_response(symbol, ysym, hit[2], hit[3])

    source = "yahoo_crumb"
    result = _fetch_yahoo_fundamentals_via_crumb(sym)
    if result is None:
        result = _fetch_yahoo_fundamentals_via_venv_yfinance(sym)
        source = "yfinance_fallback" if result is not None else "none"

    ttl = ANALYST_TARGET_TTL if result is not None else ANALYST_NEGATIVE_TTL
    with _fundamentals_lock:
        prev = _fundamentals_cache.get(sym)
        if result is None and prev and prev[2] is not None:
            result = prev[2]
            source = "stale_cache"
        else:
            _fundamentals_cache[sym] = (time.monotonic(), ttl, result, source)

    return _build_fundamentals_response(symbol, ysym, result, source)


def compute_fib_entry_local(
    bars: list[dict],
    symbol: str,
    yahoo_symbol: str,
    spot: float | None = None,
    target_price: float | None = None,
    base_price: float | None = None,
    analyst_targets: dict[str, float] | None = None,
    half_year_days: int = 180,
) -> dict:
    """Pure-stdlib exact implementation of price_prediction/gateway/core/fib_entry.py."""
    clean_bars: list[tuple[datetime, dict]] = []
    for b in bars or []:
        try:
            dt = datetime.strptime(str(b["date"])[:10], "%Y-%m-%d")
            hi, lo, cl = float(b["high"]), float(b["low"]), float(b["close"])
            if math.isfinite(hi) and math.isfinite(lo) and math.isfinite(cl) and cl > 0 and lo > 0:
                clean_bars.append((dt, b))
        except Exception:
            continue
    clean_bars.sort(key=lambda item: item[0])

    if not clean_bars:
        return {
            "status": "no_data",
            "source": "local",
            "symbol": symbol,
            "yahooSymbol": yahoo_symbol,
            "spot": spot,
            "message": "尚無日線歷史資料，無法推算斐波那契參考開倉價位。",
            "analyst_targets": analyst_targets,
            "fib_levels": [],
        }

    now_dt = clean_bars[-1][0]
    current_price = float(spot) if (spot is not None and math.isfinite(float(spot)) and float(spot) > 0) else float(clean_bars[-1][1]["close"])

    # 1. Resolve target price (Fib 1.0)
    resolved_target: float | None = None
    target_source = "none"
    if target_price is not None and math.isfinite(target_price) and target_price > 0.0:
        resolved_target = float(target_price)
        target_source = "user"
    elif isinstance(analyst_targets, dict):
        if analyst_targets.get("mean") and float(analyst_targets["mean"]) > 0.0:
            resolved_target = float(analyst_targets["mean"])
            target_source = "analyst_mean"
        elif analyst_targets.get("median") and float(analyst_targets["median"]) > 0.0:
            resolved_target = float(analyst_targets["median"])
            target_source = "analyst_median"

    # 2. Resolve 1-year takeoff low (Fib 0.0)
    base_date: str | None = None
    if base_price is not None and math.isfinite(base_price) and base_price > 0.0:
        resolved_base = float(base_price)
        base_source = "user"
    else:
        win_start = now_dt - timedelta(days=400)
        win_end = now_dt - timedelta(days=120)
        y_win = [(dt, b) for dt, b in clean_bars if win_start <= dt <= win_end]
        if len(y_win) < 10:
            cutoff_365 = now_dt - timedelta(days=365)
            y_win = [(dt, b) for dt, b in clean_bars if dt >= cutoff_365]
        if not y_win:
            y_win = clean_bars
        min_dt, min_bar = min(y_win, key=lambda item: float(item[1]["low"]))
        resolved_base = float(min_bar["low"])
        base_date = min_dt.strftime("%Y-%m-%d")
        base_source = "auto_1y_low"

    if resolved_target is None:
        return {
            "status": "needs_target",
            "source": "local",
            "symbol": symbol,
            "yahooSymbol": yahoo_symbol,
            "spot": round(current_price, 4),
            "base_price": round(resolved_base, 4),
            "base_date": base_date,
            "base_source": base_source,
            "target_price": None,
            "target_source": "none",
            "analyst_targets": analyst_targets,
            "mean_grid": None,
            "anchor_grid": None,
            "swing_grids": None,
            "half_swing_grids": None,
            "entry_grid": None,
            "entry_ratio": None,
            "raw_entry_price": None,
            "recommended_entry_price": None,
            "distance_to_spot_pct": None,
            "is_above_target_regime": False,
            "fib_levels": [],
            "rule_summary": "",
            "message": "此標的尚無自動分析師平均目標價（例如指數、加密貨幣或台股 ETF），請手動填入目標價以計算開倉價位。",
        }

    if resolved_target <= resolved_base:
        return {
            "status": "invalid_range",
            "source": "local",
            "symbol": symbol,
            "yahooSymbol": yahoo_symbol,
            "spot": round(current_price, 4),
            "base_price": round(resolved_base, 4),
            "base_date": base_date,
            "base_source": base_source,
            "target_price": round(resolved_target, 4),
            "target_source": target_source,
            "analyst_targets": analyst_targets,
            "mean_grid": None,
            "anchor_grid": None,
            "swing_grids": None,
            "half_swing_grids": None,
            "entry_grid": None,
            "entry_ratio": None,
            "raw_entry_price": None,
            "recommended_entry_price": None,
            "distance_to_spot_pct": None,
            "is_above_target_regime": False,
            "fib_levels": [],
            "rule_summary": "",
            "message": f"目標價 ({resolved_target:.2f}) 須高於起漲價位 ({resolved_base:.2f})，請調整目標價或手動指定起漲點。",
        }

    # 3. Extract half-year window and project onto Fibonacci grid
    half_start = now_dt - timedelta(days=int(max(30, half_year_days)))
    half_bars = [b for dt, b in clean_bars if dt >= half_start]
    if len(half_bars) < 10:
        half_bars = [b for _, b in clean_bars[-min(len(clean_bars), 126):]]

    span = resolved_target - resolved_base
    g_c = [fib_ratio_to_grid((float(b["close"]) - resolved_base) / span) for b in half_bars]

    mean_grid = sum(g_c) / len(g_c)
    mean_ratio = fib_grid_to_ratio(mean_grid)
    mean_price = resolved_base + mean_ratio * span

    p15_grid = _percentile_linear(g_c, 15.0)
    p85_grid = _percentile_linear(g_c, 85.0)
    raw_swing_grids = max(0.0, p85_grid - p15_grid)
    swing_grids = min(2.5, max(0.5, raw_swing_grids))
    half_swing_grids = 0.5 * swing_grids

    if mean_grid > ABOVE_TARGET_CAP_GRID:
        is_above_target_regime = True
        anchor_grid = ABOVE_TARGET_CAP_GRID
        anchor_label = "0.786 基準線（長期高於目標價封頂）"
    else:
        is_above_target_regime = False
        anchor_grid = mean_grid
        anchor_label = f"半年均線位置 ({mean_ratio:.3f})"

    entry_grid = max(0.0, anchor_grid - half_swing_grids)
    entry_ratio = fib_grid_to_ratio(entry_grid)
    raw_entry_price = resolved_base + entry_ratio * span
    recommended_entry_price = round_clean_entry_price(raw_entry_price)
    distance_to_spot_pct = ((recommended_entry_price - current_price) / max(1e-8, current_price)) * 100.0

    fib_levels = [
        {
            "ratio": float(r),
            "label": lbl,
            "price": round(resolved_base + float(r) * span, 4),
        }
        for r, lbl in zip(FIB_RATIOS, FIB_LABELS)
    ]

    mean_band_label = _describe_fib_grid_band(mean_grid)
    rule_summary = (
        f"起漲點 {resolved_base:.2f} (0) → 目標價 {resolved_target:.2f} (1)；"
        f"近半年平均回測位於 {mean_band_label}，震盪幅度 {swing_grids:.2f} 格（半幅 {half_swing_grids:.2f} 格）。"
        f"基準採「{anchor_label}」扣減 {half_swing_grids:.2f} 格得精算價 {raw_entry_price:.2f}，"
        f"取整數參考開倉價 {recommended_entry_price:g}。"
    )

    return {
        "status": "ok",
        "source": "local",
        "symbol": symbol,
        "yahooSymbol": yahoo_symbol,
        "spot": round(current_price, 4),
        "base_price": round(resolved_base, 4),
        "base_date": base_date,
        "base_source": base_source,
        "target_price": round(resolved_target, 4),
        "target_source": target_source,
        "analyst_targets": analyst_targets,
        "half_year_bars": len(half_bars),
        "mean_grid": round(mean_grid, 4),
        "mean_ratio": round(mean_ratio, 4),
        "mean_price": round(mean_price, 4),
        "mean_band_label": mean_band_label,
        "anchor_grid": round(anchor_grid, 4),
        "anchor_label": anchor_label,
        "swing_grids": round(swing_grids, 4),
        "half_swing_grids": round(half_swing_grids, 4),
        "entry_grid": round(entry_grid, 4),
        "entry_ratio": round(entry_ratio, 4),
        "raw_entry_price": round(raw_entry_price, 4),
        "recommended_entry_price": recommended_entry_price,
        "distance_to_spot_pct": round(distance_to_spot_pct, 2),
        "is_above_target_regime": is_above_target_regime,
        "fib_levels": fib_levels,
        "rule_summary": rule_summary,
    }


def _try_proxy_qg_fib_entry(
    symbol: str,
    ysym: str,
    target_price: float | None,
    base_price: float | None,
) -> dict | None:
    gw_host, gw_port, is_https = _parse_url_host_port(QUANTGLASS_URL)
    if not _tcp_port_open(gw_host, gw_port, timeout=0.25):
        return None

    params: dict[str, str] = {"symbol": ysym}
    if target_price is not None:
        params["target_price"] = str(target_price)
    if base_price is not None:
        params["base_price"] = str(base_price)

    path = f"/api/fib-entry?{urllib.parse.urlencode(params)}"
    conn_cls = http.client.HTTPSConnection if is_https else http.client.HTTPConnection
    conn: http.client.HTTPConnection | None = None
    try:
        conn = conn_cls(gw_host, gw_port, timeout=4.0)
        conn.request("GET", path, headers={"Accept": "application/json"})
        resp = conn.getresponse()
        if resp.status != 200:
            return None
        data = json.loads(resp.read().decode("utf-8", errors="replace"))
        if not isinstance(data, dict) or data.get("status") not in ("ok", "needs_target", "invalid_range"):
            return None

        # Verify target_price / base_price overrides match what was requested
        if target_price is not None:
            rt = data.get("target_price")
            if rt is None or abs(float(rt) - target_price) > max(1e-3, 1e-4 * target_price):
                return None
        if base_price is not None:
            rb = data.get("base_price")
            if rb is None or abs(float(rb) - base_price) > max(1e-3, 1e-4 * base_price):
                return None

        spot_val = data.get("current_price") if data.get("current_price") is not None else data.get("spot")
        return {
            "status": data.get("status"),
            "source": "quantglass",
            "symbol": symbol,
            "yahooSymbol": ysym,
            "spot": spot_val,
            "base_price": data.get("base_price"),
            "base_date": data.get("base_date"),
            "base_source": data.get("base_source"),
            "target_price": data.get("target_price"),
            "target_source": data.get("target_source"),
            "analyst_targets": data.get("analyst_targets"),
            "half_year_bars": data.get("half_year_bars"),
            "mean_grid": data.get("mean_grid"),
            "mean_ratio": data.get("mean_ratio"),
            "mean_price": data.get("mean_price"),
            "mean_band_label": data.get("mean_band_label"),
            "anchor_grid": data.get("anchor_grid"),
            "anchor_label": data.get("anchor_label"),
            "swing_grids": data.get("swing_grids"),
            "half_swing_grids": data.get("half_swing_grids"),
            "entry_grid": data.get("entry_grid"),
            "entry_ratio": data.get("entry_ratio"),
            "raw_entry_price": data.get("raw_entry_price"),
            "recommended_entry_price": data.get("recommended_entry_price"),
            "distance_to_spot_pct": data.get("distance_to_spot_pct"),
            "is_above_target_regime": bool(data.get("is_above_target_regime", False)),
            "fib_levels": data.get("fib_levels") or [],
            "rule_summary": data.get("rule_summary") or "",
            **({"message": data["message"]} if data.get("message") else {}),
        }
    except Exception:
        return None
    finally:
        if conn is not None:
            with contextlib.suppress(Exception):
                conn.close()


def build_fib_entry(
    symbol: str,
    target_price: float | None = None,
    base_price: float | None = None,
) -> dict:
    ysym = resolve_yahoo(symbol)

    # 1. Try QuantGlass gateway first (fast skip if port closed)
    proxied = _try_proxy_qg_fib_entry(symbol, ysym, target_price, base_price)
    if proxied is not None:
        return proxied

    # 2. Local zero-dependency exact computation using 5y daily bars + analyst targets
    chart = build_chart(symbol, "1d", "5y")
    if target_price is not None:
        analyst_targets, analyst_source = None, "user"
    else:
        analyst_targets, analyst_source = fetch_analyst_target_price_meta(ysym)
    res = compute_fib_entry_local(
        bars=chart.get("bars") or [],
        symbol=symbol,
        yahoo_symbol=ysym,
        spot=chart.get("spot"),
        target_price=target_price,
        base_price=base_price,
        analyst_targets=analyst_targets,
    )
    res["analystSource"] = analyst_source
    res["analystFallback"] = analyst_source == "yfinance_fallback"
    res["analystStaleCache"] = analyst_source == "stale_cache"
    return res


def _parse_optional_pos_float(raw: str | None, name: str) -> float | None:
    if raw is None or not raw.strip():
        return None
    try:
        v = float(raw.strip())
    except ValueError as exc:
        raise UpstreamError(400, f"invalid {name}") from exc
    if not math.isfinite(v) or v <= 0.0:
        raise UpstreamError(400, f"{name} must be positive")
    return v


# ---------------------------------------------------------------- HTTP handler
class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "application/javascript",
        ".mjs": "application/javascript",
        ".css": "text/css",
        ".json": "application/json",
        ".svg": "image/svg+xml",
        ".html": "text/html; charset=utf-8",
    }

    def log_message(self, fmt, *args):
        sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))

    def end_headers(self):
        if not self.path.startswith("/api/") and not getattr(self, "_cache_control_sent", False):
            self.send_header("Cache-Control", "no-cache")
        self._cache_control_sent = False
        super().end_headers()

    def _json(self, status: int, payload: object):
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cache_control_sent = True
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(self, status: int, body: bytes, content_type: str, cache_control: str = "no-cache"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self._cache_control_sent = True
        self.send_header("Cache-Control", cache_control)
        self.end_headers()
        self.wfile.write(body)

    def _serve_root_file(self, filename: str, content_type: str):
        root_dir = ROOT.resolve()
        target = (ROOT / filename).resolve()
        if not target.is_relative_to(root_dir) or not target.is_file():
            return self._json(404, {"error": f"{filename} not found", "source": "error"})
        return self._send_bytes(200, target.read_bytes(), content_type, cache_control="no-cache")

    def _serve_locale_json(self, path: str):
        lower_path = path.lower()
        if (
            ".." in lower_path
            or "\\" in lower_path
            or "%2e" in lower_path
            or "%2f" in lower_path
            or "%5c" in lower_path
        ):
            return self._json(400, {"error": "invalid locale", "source": "error"})
        rel = path[len("/locales/"):]
        if not rel or "/" in rel or not rel.endswith(".json"):
            return self._json(400, {"error": "invalid locale", "source": "error"})
        lang = rel[:-5]
        if not LOCALE_CODE_RE.match(lang):
            return self._json(400, {"error": "invalid locale", "source": "error"})
        if lang not in VALID_LOCALES:
            return self._json(404, {"error": "unknown locale", "source": "error"})
        locales_root = LOCALES_DIR.resolve()
        target = (LOCALES_DIR / f"{lang}.json").resolve()
        if not target.is_relative_to(locales_root):
            return self._json(400, {"error": "invalid locale", "source": "error"})
        if not target.is_file():
            return self._json(404, {"error": "locale not found", "source": "error"})
        return self._send_bytes(
            200,
            target.read_bytes(),
            "application/json; charset=utf-8",
            cache_control="no-cache",
        )

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Accept")
        self.send_header("Access-Control-Max-Age", "600")
        self.end_headers()

    def _drain_request_body(self) -> bytes:
        raw_len = self.headers.get("Content-Length")
        if not raw_len:
            return b""
        try:
            length = max(0, min(8 * 1024 * 1024, int(raw_len)))  # drain floor 8MiB > 4MiB portfolio cap
        except ValueError:
            return b""
        return self.rfile.read(length) if length > 0 else b""

    def _proxy_qg_forecast_stream(self, qs: dict[str, list[str]]):
        symbol = unicodedata.normalize("NFKC", (qs.get("symbol") or [""])[0]).strip()
        if not symbol or not SYMBOL_RE.match(symbol):
            return self._json(400, {"online": False, "error": "invalid symbol"})

        timeframe = (qs.get("timeframe") or ["1d"])[0].strip() or "1d"
        if timeframe not in VALID_QG_TIMEFRAMES:
            return self._json(400, {"online": False, "error": f"invalid timeframe: {timeframe}"})

        raw_horizon = (qs.get("horizon") or ["30"])[0].strip() or "30"
        try:
            horizon = int(raw_horizon)
        except ValueError:
            return self._json(400, {"online": False, "error": f"invalid horizon: {raw_horizon}"})
        if horizon < 1 or horizon > 256:
            return self._json(400, {"online": False, "error": "horizon must be between 1 and 256"})

        raw_models = (qs.get("model_ids") or [",".join(QUANTGLASS_MODELS)])[0]
        model_list = [m.strip() for m in raw_models.split(",") if m.strip()]
        model_ids_param = ",".join(model_list) if model_list else ",".join(QUANTGLASS_MODELS)

        raw_live = (qs.get("live") or ["true"])[0].strip().lower()
        live_param = "false" if raw_live in ("0", "false", "no") else "true"

        ysym = resolve_yahoo(symbol)
        gw_host, gw_port, is_https = _parse_url_host_port(QUANTGLASS_URL)
        conn_cls = http.client.HTTPSConnection if is_https else http.client.HTTPConnection
        conn: http.client.HTTPConnection | None = None
        try:
            conn = conn_cls(gw_host, gw_port, timeout=1.5)
            conn.connect()
        except Exception:
            if conn is not None:
                with contextlib.suppress(Exception):
                    conn.close()
            return self._json(503, {"online": False, "error": "QuantGlass gateway offline"})

        try:
            if conn.sock is not None:
                conn.sock.settimeout(QG_SSE_TIMEOUT)
            upstream_qs = urllib.parse.urlencode(
                {
                    "symbol": ysym,
                    "timeframe": timeframe,
                    "horizon": str(horizon),
                    "model_ids": model_ids_param,
                    "live": live_param,
                }
            )
            conn.request(
                "GET",
                f"/api/forecast/stream?{upstream_qs}",
                headers={
                    "Accept": "text/event-stream",
                    "Cache-Control": "no-cache",
                    "Connection": "close",
                },
            )
            resp = conn.getresponse()
            if resp.status != 200:
                detail = resp.read(4096).decode("utf-8", errors="replace").strip()
                return self._json(
                    resp.status,
                    {"online": True, "error": detail or f"QuantGlass HTTP {resp.status}"},
                )

            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Accel-Buffering", "no")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True

            while True:
                line = resp.readline()
                if not line:
                    break
                try:
                    self.wfile.write(line)
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    break
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except socket.timeout:
            with contextlib.suppress(Exception):
                err_frame = (
                    "event: model_error\n"
                    f"data: {json.dumps({'model_id': '', 'error': 'QuantGlass SSE stream timed out'}, ensure_ascii=False)}\n\n"
                ).encode("utf-8")
                self.wfile.write(err_frame)
                self.wfile.flush()
        except Exception as exc:
            # Headers may not have been sent yet if error happened before getresponse()
            with contextlib.suppress(Exception):
                self._json(503, {"online": False, "error": f"QuantGlass gateway error: {exc}"})
        finally:
            if conn is not None:
                with contextlib.suppress(Exception):
                    conn.close()

    def _proxy_qg_registry(self, method: str, upstream_path: str, body: bytes = b""):
        gw_host, gw_port, is_https = _parse_url_host_port(QUANTGLASS_URL)
        conn_cls = http.client.HTTPSConnection if is_https else http.client.HTTPConnection
        conn = None
        try:
            conn = conn_cls(gw_host, gw_port, timeout=8.0)
            headers = {"Accept": "application/json", "Connection": "close"}
            if method == "POST": headers["Content-Type"] = "application/json"
            conn.request(method, upstream_path, body=body if method == "POST" else None, headers=headers)
            response = conn.getresponse()
            raw = response.read(1024 * 1024)
            try: payload = json.loads(raw.decode("utf-8")) if raw else {}
            except (UnicodeDecodeError, json.JSONDecodeError): payload = {"error": raw.decode("utf-8", errors="replace")[:4000]}
            if not isinstance(payload, dict): payload = {"data": payload}
            if method == "POST" and 200 <= response.status < 300:
                if upstream_path == "/api/registry/reload-params":
                    request_payload = json.loads(body.decode("utf-8")) if body else {}
                    if request_payload.get("model_id") == "kronos-small" and isinstance(request_payload.get("params"), dict):
                        _persist_kronos_params(request_payload["params"])
                elif upstream_path.startswith("/api/registry/reset-params"):
                    model_id = (urllib.parse.parse_qs(urllib.parse.urlparse(upstream_path).query).get("model_id") or [""])[0]
                    if not model_id or model_id == "kronos-small": _persist_kronos_params(None)
            return self._json(response.status, payload)
        except Exception as exc:
            return self._json(503, {"error": f"QuantGlass registry request failed: {exc}", "source": "error"})
        finally:
            if conn is not None:
                with contextlib.suppress(Exception): conn.close()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        body = self._drain_request_body()
        try:
            if parsed.path == "/api/state":
                return self._json(200, save_workspace_state(body))
            if parsed.path == "/api/watchlist":
                return self._json(200, add_watchlist_item(body))
            if parsed.path == "/api/portfolio":
                return self._json(200, save_portfolio_ledger(body))
            if parsed.path == "/api/portfolio/gatekeeper/review":
                return self._handle_portfolio_gatekeeper_review(body)
            if parsed.path == "/api/portfolio/gatekeeper/review/stream":
                return self._handle_portfolio_gatekeeper_review_stream(body)
            if parsed.path == "/api/portfolio/quotes":
                return self._json(200, fetch_portfolio_market_snapshot(body))
            if parsed.path == "/api/watchlist/news/translate":
                return self._handle_watchlist_news_translate(body)
            if parsed.path == "/api/watchlist/financials/summary":
                return self._handle_watchlist_financials_summary(body)
            if parsed.path == "/api/watchlist/financials/test-connection":
                return self._handle_watchlist_financials_test_connection(body)
            if parsed.path == "/api/watchlist/financials/models":
                return self._handle_watchlist_financials_models(body)
            if parsed.path == "/api/qg/registry/reload-params":
                return self._proxy_qg_registry("POST", "/api/registry/reload-params", body)
            if parsed.path == "/api/qg/registry/reset-params":
                model_id = (urllib.parse.parse_qs(parsed.query).get("model_id") or [""])[0].strip()
                query = urllib.parse.urlencode({"model_id": model_id}) if model_id else ""
                upstream = "/api/registry/reset-params" + ("?" + query if query else "")
                return self._proxy_qg_registry("POST", upstream, b"")
            if parsed.path == "/api/qg/start":
                return self._json(200, start_quantglass_services())
            if parsed.path == "/api/shutdown":
                payload = {}
                if body:
                    with contextlib.suppress(Exception):
                        decoded = json.loads(body.decode("utf-8"))
                        if isinstance(decoded, dict):
                            payload = decoded
                if payload.get("confirm") is not True:
                    return self._json(400, {"ok": False, "error": "confirmation required"})
                stopped_pids = stop_quantglass_services()
                _schedule_server_shutdown(0.35)
                return self._json(200, {"ok": True, "status": "shutting_down", "stoppedPids": stopped_pids})
            return self._json(404, {"error": "unknown endpoint", "source": "error"})
        except UpstreamError as e:
            return self._json(e.status, {"error": str(e), "source": "error"})
        except Exception as e:  # pragma: no cover
            return self._json(500, {"error": f"internal: {e}", "source": "error"})

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        body = self._drain_request_body()
        qs = urllib.parse.parse_qs(parsed.query)
        try:
            if parsed.path == "/api/state":
                return self._json(200, delete_workspace_state())
            if parsed.path == "/api/watchlist":
                sym = (qs.get("symbol") or [""])[0].strip()
                if not sym and body:
                    with contextlib.suppress(Exception):
                        sym = str(json.loads(body.decode("utf-8")).get("symbol") or "").strip()
                return self._json(200, remove_watchlist_item(sym))
            return self._json(404, {"error": "unknown endpoint", "source": "error"})
        except UpstreamError as e:
            return self._json(e.status, {"error": str(e), "source": "error"})
        except Exception as e:  # pragma: no cover
            return self._json(500, {"error": f"internal: {e}", "source": "error"})

    def _handle_watchlist_news(self, qs: dict[str, list[str]]):
        """Handle GET /api/watchlist/news"""
        watchlist_data = load_watchlist()
        watchlist_items = watchlist_data.get("items", [])

        # Parse query params
        refresh_raw = (qs.get("refresh") or [""])[0].strip().lower()
        force_refresh = refresh_raw in ("1", "true", "yes")

        days_raw = (qs.get("days") or ["7"])[0].strip()
        try:
            days = int(days_raw)
        except ValueError:
            days = 7
        days = max(1, min(7, days))  # clamp to {1, 3, 7} per spec

        symbol_filter = (qs.get("symbol") or [""])[0].strip()
        symbol_filter = unicodedata.normalize("NFKC", symbol_filter).upper() if symbol_filter else None
        if symbol_filter == "ALL":
            symbol_filter = None

        market_filter = (qs.get("market") or ["ALL"])[0].strip().upper()
        if market_filter not in ("ALL", "TW", "TWO", "US", "JP"):
            market_filter = "ALL"
        market_filter = None if market_filter == "ALL" else market_filter

        major_only_raw = (qs.get("major_only") or [""])[0].strip().lower()
        major_only = major_only_raw in ("1", "true", "yes")

        result = build_watchlist_news(
            watchlist_items,
            force_refresh=force_refresh,
            days=days,
            symbol=symbol_filter,
            market=market_filter,
            major_only=major_only,
        )
        return self._json(200, result)

    def _handle_watchlist_news_translate(self, body: bytes):
        """Handle POST /api/watchlist/news/translate"""
        # Cap body size at 16 KB
        if len(body) > 16 * 1024:
            return self._json(400, {"ok": False, "error": "request body too large (max 16 KB)"})

        try:
            payload = json.loads(body.decode("utf-8")) if body else {}
        except Exception as exc:
            return self._json(400, {"ok": False, "error": f"invalid JSON: {exc}"})

        if not isinstance(payload, dict):
            return self._json(400, {"ok": False, "error": "invalid payload"})

        article_id = str(payload.get("id") or "").strip()
        text = str(payload.get("text") or "").strip()
        source_lang = str(
            payload.get("sourceLang") or payload.get("source_lang") or payload.get("lang") or "auto"
        ).strip()
        if not source_lang or source_lang.lower() in ("zh-hant", "zh-tw", "zh_tw", "zh-hant-tw"):
            source_lang = "auto"

        if not article_id:
            return self._json(400, {"ok": False, "error": "missing article id"})
        if not text:
            return self._json(400, {"ok": False, "error": "missing text"})
        if len(text) > 4000:
            return self._json(400, {"ok": False, "error": "text too long (max 4000 chars)"})

        result = translate_article_summary(article_id, text, source_lang=source_lang)
        return self._json(200, result)

    @staticmethod
    def _financials_llm_fields(payload):
        """Extract LLM fields from a flat or nested ``llm`` payload (never logged)."""
        nested = payload.get("llm") if isinstance(payload.get("llm"), dict) else {}
        base_url = str(
            payload.get("baseUrl") or nested.get("baseUrl")
            or nested.get("base_url") or ""
        ).strip()
        model = str(
            payload.get("model") or nested.get("model") or ""
        ).strip()
        secret = str(
            payload.get("apiKey") or payload.get("api_key")
            or nested.get("apiKey") or nested.get("api_key") or ""
        )
        return base_url, model, secret

    @staticmethod
    def _financials_bool(value):
        if isinstance(value, bool):
            return value
        return str(value or "").strip().lower() in ("1", "true", "yes")

    def _handle_watchlist_financials_summary(self, body: bytes):
        """Handle POST /api/watchlist/financials/summary"""
        if len(body) > 32 * 1024:
            return self._json(400, {"ok": False, "error": "request body too large (max 32 KB)"})

        try:
            payload = json.loads(body.decode("utf-8")) if body else {}
        except Exception:
            return self._json(400, {"ok": False, "error": "invalid JSON"})

        if not isinstance(payload, dict):
            return self._json(400, {"ok": False, "error": "invalid payload"})

        symbol = unicodedata.normalize("NFKC", str(payload.get("symbol") or "")).strip()
        if not symbol or not SYMBOL_RE.match(symbol):
            return self._json(400, {"ok": False, "error": "invalid symbol"})

        base_url, model, secret = self._financials_llm_fields(payload)
        if not secret:
            return self._json(400, {"ok": False, "code": "missing_api_key", "error": "API key required"})
        if not model:
            return self._json(400, {"ok": False, "code": "missing_model", "error": "model required"})

        lang = str(payload.get("lang") or payload.get("locale") or "zh-Hant").strip() or "zh-Hant"
        force_refresh = self._financials_bool(payload.get("forceRefresh"))

        fundamentals = fetch_fundamentals(symbol)
        result = build_watchlist_financials_summary(
            symbol,
            fundamentals,
            lang=lang,
            force_refresh=force_refresh,
            base_url=base_url,
            model=model,
            api_key=secret,
        )

        if result.get("ok") or result.get("stale"):
            return self._json(200, result)
        status_code = result.get("statusCode")
        if status_code == 400:
            http_status = 400
        elif status_code in (401, 403, 404, 429, 502, 503, 504):
            http_status = int(status_code)
        else:
            http_status = 502
        return self._json(http_status, result)

    def _parse_gatekeeper_review_request(self, body: bytes):
        """Parse and validate POST /api/portfolio/gatekeeper/review(|/stream) payload."""
        if len(body) > 64 * 1024:
            return None, (400, {"ok": False, "error": "request body too large (max 64 KB)", "source": "error"})

        try:
            payload = json.loads(body.decode("utf-8")) if body else {}
        except Exception:
            return None, (400, {"ok": False, "error": "invalid JSON", "source": "error"})

        if not isinstance(payload, dict):
            return None, (400, {"ok": False, "error": "invalid payload", "source": "error"})

        scope = str(payload.get("scope") or "instrument").strip().lower()
        if scope not in ("instrument", "all"):
            return None, (400, {"ok": False, "error": "invalid scope", "source": "error"})

        market = unicodedata.normalize("NFKC", str(payload.get("market") or "")).strip().upper()
        symbol = unicodedata.normalize("NFKC", str(payload.get("symbol") or "")).strip().upper()
        if scope == "instrument":
            if market not in VALID_PORTFOLIO_MARKETS:
                return None, (400, {"ok": False, "error": "invalid market", "source": "error"})
            if not symbol or not SYMBOL_RE.match(symbol):
                return None, (400, {"ok": False, "error": "invalid symbol", "source": "error"})

        raw_focus = payload.get("focusTxId")
        if raw_focus is None:
            focus_tx_id = None
        elif isinstance(raw_focus, str) and raw_focus.strip() and len(raw_focus.strip()) <= 64:
            focus_tx_id = raw_focus.strip()
        else:
            return None, (400, {"ok": False, "error": "invalid focusTxId", "source": "error"})

        lang = str(payload.get("lang") or payload.get("locale") or "zh-Hant").strip() or "zh-Hant"
        force_refresh = self._financials_bool(payload.get("forceRefresh"))
        if scope == "all" and focus_tx_id is not None:
            return None, (400, {"ok": False, "error": "focusTxId is not supported in all scope", "source": "error"})

        base_url, model, secret = self._financials_llm_fields(payload)
        if not secret:
            return None, (400, {"ok": False, "code": "missing_api_key", "error": "API key required", "source": "error"})
        if not model:
            return None, (400, {"ok": False, "code": "missing_model", "error": "model required", "source": "error"})

        demo_ledger = payload.get("demoLedger")
        is_demo_ledger = isinstance(demo_ledger, dict)
        ledger = demo_ledger if is_demo_ledger else load_portfolio_ledger()

        return {
            "scope": scope,
            "market": market,
            "symbol": symbol,
            "focus_tx_id": focus_tx_id,
            "lang": lang,
            "force_refresh": force_refresh,
            "base_url": base_url,
            "model": model,
            "secret": secret,
            "is_demo_ledger": is_demo_ledger,
            "ledger": ledger,
        }, None

    def _run_gatekeeper_review_job(self, req: dict, on_progress=None) -> dict:
        if req["scope"] == "all":
            watchlist_items: list[dict] = []
            if not req.get("is_demo_ledger"):
                wl_payload = load_watchlist()
                if isinstance(wl_payload, dict) and isinstance(wl_payload.get("items"), list):
                    watchlist_items = wl_payload["items"]
            return run_discipline_gatekeeper_all(
                req["ledger"],
                watchlist=watchlist_items,
                lang=req["lang"],
                force_refresh=req["force_refresh"],
                base_url=req["base_url"],
                model=req["model"],
                api_key=req["secret"],
                chart_fetcher=lambda sym: build_chart(sym, "1d", "5y"),
                fib_fetcher=lambda sym, target_price=None: build_fib_entry(sym, target_price=target_price),
                macro_fetcher=build_macro_snapshot,
                fundamentals_fetcher=fetch_fundamentals,
                financials_cache_getter=get_cached_financials_summary,
                is_demo=req["is_demo_ledger"],
                on_progress=on_progress,
            )
        return run_discipline_gatekeeper(
            req["market"],
            req["symbol"],
            req["ledger"],
            focus_tx_id=req["focus_tx_id"],
            lang=req["lang"],
            force_refresh=req["force_refresh"],
            base_url=req["base_url"],
            model=req["model"],
            api_key=req["secret"],
            chart_fetcher=lambda sym: build_chart(sym, "1d", "5y"),
            fib_fetcher=lambda sym, target_price=None: build_fib_entry(sym, target_price=target_price),
            macro_fetcher=build_macro_snapshot,
            fundamentals_fetcher=fetch_fundamentals,
            margin_fetcher=fetch_margin_balance,
            financials_cache_getter=get_cached_financials_summary,
            is_demo=req["is_demo_ledger"],
            on_progress=on_progress,
        )

    def _handle_portfolio_gatekeeper_review(self, body: bytes):
        """Handle POST /api/portfolio/gatekeeper/review (in-memory only, D-15)."""
        req, err = self._parse_gatekeeper_review_request(body)
        if err is not None:
            return self._json(err[0], err[1])

        result = self._run_gatekeeper_review_job(req)

        if result.get("ok") is True:
            return self._json(200, result)
        status_code = result.get("statusCode")
        if status_code == 400:
            http_status = 400
        elif status_code in (401, 403, 404, 429, 502, 503, 504):
            http_status = int(status_code)
        else:
            http_status = 502
        return self._json(http_status, result)

    def _handle_portfolio_gatekeeper_review_stream(self, body: bytes):
        """Handle POST /api/portfolio/gatekeeper/review/stream with SSE progress."""
        req, err = self._parse_gatekeeper_review_request(body)
        if err is not None:
            return self._json(err[0], err[1])

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

        event_q: queue.Queue = queue.Queue()
        started = time.monotonic()

        def _worker():
            try:
                res = self._run_gatekeeper_review_job(
                    req,
                    on_progress=lambda ev: event_q.put(("progress", dict(ev) if isinstance(ev, dict) else {"message": str(ev)})),
                )
            except Exception as exc:
                res = {
                    "ok": False,
                    "statusCode": 502,
                    "error": f"Gatekeeper review failed: {type(exc).__name__}",
                    "source": "error",
                }
            event_q.put(("result", res))

        threading.Thread(target=_worker, daemon=True).start()

        try:
            while True:
                try:
                    kind, payload = event_q.get(timeout=2.0)
                except queue.Empty:
                    hb = {"elapsedSec": round(time.monotonic() - started, 1)}
                    frame = f"event: heartbeat\ndata: {json.dumps(hb, ensure_ascii=False)}\n\n".encode("utf-8")
                    self.wfile.write(frame)
                    self.wfile.flush()
                    continue

                if kind == "progress":
                    ev_obj = dict(payload) if isinstance(payload, dict) else {"message": str(payload)}
                    ev_obj["elapsedSec"] = round(time.monotonic() - started, 1)
                    frame = f"event: progress\ndata: {json.dumps(ev_obj, ensure_ascii=False)}\n\n".encode("utf-8")
                    self.wfile.write(frame)
                    self.wfile.flush()
                elif kind == "result":
                    frame = f"event: result\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")
                    self.wfile.write(frame)
                    self.wfile.flush()
                    break
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass

    def _handle_watchlist_financials_test_connection(self, body: bytes):
        """Handle POST /api/watchlist/financials/test-connection"""
        if len(body) > 16 * 1024:
            return self._json(400, {"ok": False, "error": "request body too large (max 16 KB)"})

        try:
            payload = json.loads(body.decode("utf-8")) if body else {}
        except Exception:
            return self._json(400, {"ok": False, "error": "invalid JSON"})

        if not isinstance(payload, dict):
            return self._json(400, {"ok": False, "error": "invalid payload"})

        base_url, model, secret = self._financials_llm_fields(payload)
        result = test_llm_connection(base_url, model, secret)
        return self._json(200, result)

    def _handle_watchlist_financials_models(self, body: bytes):
        """Handle POST /api/watchlist/financials/models"""
        if len(body) > 16 * 1024:
            return self._json(400, {"ok": False, "error": "request body too large (max 16 KB)"})

        try:
            payload = json.loads(body.decode("utf-8")) if body else {}
        except Exception:
            return self._json(400, {"ok": False, "error": "invalid JSON"})

        if not isinstance(payload, dict):
            return self._json(400, {"ok": False, "error": "invalid payload"})

        base_url, model, secret = self._financials_llm_fields(payload)
        result = list_llm_models(base_url, secret)
        return self._json(200, result)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith("/locales/"):
            return self._serve_locale_json(parsed.path)
        if parsed.path == "/robots.txt":
            return self._serve_root_file("robots.txt", "text/plain; charset=utf-8")
        if parsed.path == "/sitemap.xml":
            return self._serve_root_file("sitemap.xml", "application/xml; charset=utf-8")
        if not parsed.path.startswith("/api/"):
            return super().do_GET()
        qs = urllib.parse.parse_qs(parsed.query)
        try:
            if parsed.path == "/api/health":
                return self._json(200, {"ok": True, "cacheEntries": len(_cache), "ttl": CACHE_TTL})
            if parsed.path == "/api/state":
                return self._json(200, load_saved_state())
            if parsed.path == "/api/watchlist":
                return self._json(200, load_watchlist())
            if parsed.path == "/api/watchlist/news":
                return self._handle_watchlist_news(qs)
            if parsed.path == "/api/portfolio":
                return self._json(200, load_portfolio_ledger())
            if parsed.path == "/api/portfolio/resolve":
                symbol = unicodedata.normalize("NFKC", (qs.get("symbol") or [""])[0]).strip()
                market = unicodedata.normalize("NFKC", (qs.get("market") or ["AUTO"])[0]).strip() or "AUTO"
                return self._json(200, resolve_portfolio_instrument(symbol, market))
            if parsed.path == "/api/fundamentals":
                symbol = unicodedata.normalize("NFKC", (qs.get("symbol") or [""])[0]).strip()
                if not symbol or not SYMBOL_RE.match(symbol):
                    return self._json(400, {"error": "invalid symbol", "source": "error"})
                return self._json(200, fetch_fundamentals(symbol))
            if parsed.path == "/api/margin":
                symbol = unicodedata.normalize("NFKC", (qs.get("symbol") or [""])[0]).strip()
                if not symbol or not SYMBOL_RE.match(symbol):
                    return self._json(400, {"error": "invalid symbol", "source": "error"})
                return self._json(200, fetch_margin_balance(symbol))
            if parsed.path == "/api/macro":
                return self._json(200, build_macro_snapshot())
            if parsed.path == "/api/qg/registry/models":
                timeframe = (qs.get("timeframe") or ["1d"])[0].strip() or "1d"
                if timeframe not in VALID_QG_TIMEFRAMES: return self._json(400, {"error": f"invalid timeframe: {timeframe}"})
                try: horizon = int((qs.get("horizon") or ["30"])[0])
                except ValueError: return self._json(400, {"error": "invalid horizon"})
                if horizon < 1 or horizon > 256: return self._json(400, {"error": "horizon must be between 1 and 256"})
                query = urllib.parse.urlencode({"timeframe": timeframe, "horizon": str(horizon)})
                return self._proxy_qg_registry("GET", "/api/registry/models?" + query)
            if parsed.path == "/api/qg/health":
                return self._json(200, probe_quantglass_health())
            if parsed.path == "/api/qg/forecast/stream":
                return self._proxy_qg_forecast_stream(qs)
            if parsed.path == "/api/fib-entry":
                symbol = unicodedata.normalize("NFKC", (qs.get("symbol") or [""])[0]).strip()
                if not symbol or not SYMBOL_RE.match(symbol):
                    return self._json(400, {"error": "invalid symbol", "source": "error"})
                target_price = _parse_optional_pos_float((qs.get("target_price") or [None])[0], "target_price")
                base_price = _parse_optional_pos_float((qs.get("base_price") or [None])[0], "base_price")
                return self._json(200, build_fib_entry(symbol, target_price=target_price, base_price=base_price))
            if parsed.path == "/api/chart":
                symbol = unicodedata.normalize("NFKC", (qs.get("symbol") or [""])[0]).strip()
                interval = (qs.get("interval") or ["1d"])[0]
                rng = (qs.get("range") or ["5y"])[0]
                if not symbol or not SYMBOL_RE.match(symbol):
                    return self._json(400, {"error": "invalid symbol", "source": "error"})
                if interval not in VALID_INTERVALS or rng not in VALID_RANGES:
                    return self._json(400, {"error": "invalid interval/range", "source": "error"})
                return self._json(200, build_chart(symbol, interval, rng))
            if parsed.path == "/api/quotes":
                raw = unicodedata.normalize("NFKC", (qs.get("symbols") or [""])[0])
                symbols = [s.strip() for s in raw.split(",") if s.strip()][:40]
                if not symbols or not all(SYMBOL_RE.match(s) for s in symbols):
                    return self._json(400, {"error": "invalid symbols", "source": "error"})

                def one(sym):
                    try:
                        return build_quote(sym)
                    except UpstreamError as e:
                        return {"symbol": sym, "yahooSymbol": to_yahoo(sym), "error": str(e), "source": "error"}

                with ThreadPoolExecutor(max_workers=8) as pool:
                    quotes = list(pool.map(one, symbols))
                return self._json(200, {"quotes": quotes, "fetchedAt": datetime.now(timezone.utc).isoformat()})
            return self._json(404, {"error": "unknown endpoint", "source": "error"})
        except UpstreamError as e:
            return self._json(e.status, {"error": str(e), "symbol": (qs.get("symbol") or [""])[0], "source": "error"})
        except Exception as e:  # pragma: no cover
            return self._json(500, {"error": f"internal: {e}", "source": "error"})


class DualStackServer(ThreadingHTTPServer):
    """Listen on both ::1 and 127.0.0.1 so http://localhost works regardless of resolver order."""
    address_family = socket.AF_INET6
    daemon_threads = True

    def server_bind(self):
        with contextlib.suppress(Exception):
            self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        super().server_bind()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=4173)
    ap.add_argument("--host", default="::")
    args = ap.parse_args()
    handler = partial(Handler, directory=str(STATIC_DIR))
    try:
        httpd = DualStackServer((args.host, args.port), handler) if ":" in args.host else None
    except OSError:
        httpd = None
    if httpd is None:
        host = "0.0.0.0" if ":" in args.host else args.host
        httpd = ThreadingHTTPServer((host, args.port), handler)
        httpd.daemon_threads = True
    global _active_httpd
    _active_httpd = httpd
    print(f"Serving {STATIC_DIR} + live market API on http://localhost:{args.port}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
