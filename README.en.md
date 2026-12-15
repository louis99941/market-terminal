[繁體中文](README.md) | [English](README.en.md) | [日本語](README.ja.md)

<p align="center">
  <img src="docs/assets/hero-banner.png" alt="market-terminal Cross-Asset Quantitative Workstation" width="100%" />
</p>

<h1 align="center">market-terminal / Cross-Asset Decision Workstation</h1>

<p align="center">
  Zero-Dependency Python Stdlib Core × TradingView Lightweight Charts｜AI / Monte Carlo Forecasting, Multi-Market Portfolio Ledger &amp; Global Macro Monitor
</p>

<p align="center">
  <a href="https://github.com/ricky5932TW/market-terminal/archive/refs/heads/main.zip">
    <img src="https://img.shields.io/badge/%E2%AC%87%20Download%20ZIP%20(No%20CLI)-10B981?style=for-the-badge" alt="Download ZIP" />
  </a>
  <a href="#quick-start-3-steps-zero-setup">
    <img src="https://img.shields.io/badge/Quick%20Start-3%20Steps-1F2937?style=for-the-badge" alt="Quick Start" />
  </a>
  <a href="#short-video-tours">
    <img src="https://img.shields.io/badge/Video%20Tours-4%20Live%20Clips-FF9900?style=for-the-badge&logoColor=black" alt="Video Tours" />
  </a>
  <a href="https://market-terminal.readthedocs.io/zh-tw/latest/en/">
    <img src="https://img.shields.io/badge/Docs-Read%20the%20Docs%20(EN)-1F2937?style=for-the-badge" alt="Read the Docs EN" />
  </a>
  <a href="CHANGELOG.md">
    <img src="https://img.shields.io/badge/Release%20Notes-Changelog-1F2937?style=for-the-badge" alt="Changelog" />
  </a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white" alt="Python 3.10+" />
  <img src="https://img.shields.io/badge/Core-Zero%20Dependencies-0F766E" alt="Zero-Dep Core" />
  <img src="https://img.shields.io/badge/i18n-%E7%B9%81%E4%B8%AD%20%7C%20EN%20%7C%20%E6%97%A5%E6%9C%AC%E8%AA%9E%20%7C%20%E7%AE%80%E4%B8%AD-FF9900" alt="4-Language i18n" />
  <img src="https://img.shields.io/badge/AI%20Engine-4%20Models%20(QuantGlass)-7C3AED" alt="4-Model AI Engine" />
  <img src="https://img.shields.io/badge/Markets-TW%20%7C%20TWO%20%7C%20US%20%7C%20JP-1D4ED8" alt="TW/US/JP Multi-Market" />
  <img src="https://img.shields.io/badge/License-MIT-green" alt="MIT License" />
</p>

---

## What's New

<p align="center">
  <img src="docs/assets/whats-new-banner.png" alt="market-terminal Latest Release Highlights" width="100%" />
</p>

- **Watchlist Financials × Reverse DCF × 5Y Expectation Model**: Left-sidebar **Financials** drawer integrating SEC EDGAR (US), MOPS (TW/TWO), and TDnet (JP) filings, 10Y Reverse DCF, a 4-regime 5-Year Expectation Model (`v3`, with `EV/Sales` fallback and interactive sliders), plus a standalone BYOK **LLM Settings** sidebar tab ([Guide](docs/watchlist-financials.md)).
- **4-Tab Portfolio × Transactions Ledger × LLM Discipline Gatekeeper v3**: Expanded into **Overview**, **Transactions** (auto-syncing average cost & `TWD/USD/JPY` cash, with safe accounting reversal), **Snapshots Time-Machine**, and **Discipline Gatekeeper** (SSE-streaming goal alignment, cash/chip headroom co-pilot, and fundamentals check across single-ticker, focus-trade, and all-holdings scopes without penalizing blank trade notes) ([Docs](docs/portfolio-management.md)).
- **Pure White Theme × Large Font × 8-Module Backend Health**: Added a 5th **Pure White** (`white`) theme, `Standard / Large` font scaling, mutually exclusive sidebar popovers, and a live Backend Status panel tracking 8 modules ([UI Guide](docs/i18n-and-interface.md)).
- **4-Language UI, Watchlist Major News & Crosshair Sync**: Instant `繁體中文 / English / 日本語 / 简体中文` switching, deduplicated & keyless-translated Major News ([Guide](docs/watchlist-news.md)), and synchronized Daily/Weekly-Monthly crosshairs.

---

## Live Preview & Short Video Tours

<p align="center">
  <img src="docs/assets/demo-preview.gif" alt="Market Terminal Live Preview" width="100%" />
</p>

<p align="center">
  ▶ <a href="docs/assets/demo-walkthrough.mp4"><b>Watch Full Walkthrough (MP4)</b></a> ｜ <a href="https://market-terminal.readthedocs.io/zh-tw/latest/en/video-walkthroughs/"><b>Interactive Video Hub on Read the Docs →</b></a>
</p>

### Short Video Tours

| 1. 4-Language UI × Floating Sidebar × Crosshair Sync | 2. Dual-Chart Sync × MC Forecast × Macro Modal |
| :---: | :---: |
| <img src="docs/assets/demo-i18n-sidebar.gif" alt="i18n and Sidebar Theme Clip" width="100%" /><br/>▶ <a href="docs/assets/demo-i18n-sidebar.mp4">HD MP4</a> ｜ <a href="docs/i18n-and-interface.md">UI &amp; i18n Docs</a> | <img src="docs/assets/demo-chart-forecast.gif" alt="Chart Sync and Forecast Clip" width="100%" /><br/>▶ <a href="docs/assets/demo-chart-forecast.mp4">HD MP4</a> ｜ <a href="docs/forecast-engine.md">Forecast Engine</a> |
| **3. Watchlist Major News × Live Translation** | **4. Portfolio Time-Machine × Annual Heatmap (Demo Mode)** |
| <img src="docs/assets/demo-watchlist-news.gif" alt="Watchlist Major News Clip" width="100%" /><br/>▶ <a href="docs/assets/demo-watchlist-news.mp4">HD MP4</a> ｜ <a href="docs/watchlist-news.md">News Guide</a> | <img src="docs/assets/demo-portfolio-timemachine.gif" alt="Portfolio Time-Machine Clip" width="100%" /><br/>▶ <a href="docs/assets/demo-portfolio-timemachine.mp4">HD MP4</a> ｜ <a href="docs/portfolio-management.md">Portfolio Docs</a> |

---

## Quick Start (3 Steps, Zero Setup)

Only **Python 3.10+** is required—zero external packages needed for charting, indicators, portfolio tracking, and local Monte Carlo simulation:

1. **Download**: Click **[⬇ Download ZIP (No CLI)](https://github.com/ricky5932TW/market-terminal/archive/refs/heads/main.zip)** above and extract it.
2. **Launch**: Double-click **`start.bat`** (Windows), **`start.command`** (macOS), or run `./start.sh` (Linux).
3. **Explore**: Your browser opens `http://localhost:4173` automatically (press `F11` for fullscreen).

<details>
<summary>CLI Launch (Git / Developers)</summary>

```bash
git clone https://github.com/ricky5932TW/market-terminal.git
cd market-terminal
python server.py --port 4173
# Skip auto-starting 4-model AI workers if installed:
python server.py --port 4173 --no-models
```

</details>

<details>
<summary>Optional: Enable 4-Model AI Forecast Engine (QuantGlass)</summary>

- **Windows (PowerShell)**: Run `.\forecast_engine\scripts\setup_models.ps1` (add `-CpuOnly` if no GPU), then launch with `start.bat` or `start_models.bat`.
- **macOS / Linux**: Run `chmod +x forecast_engine/scripts/setup_models.sh start_models.sh && ./forecast_engine/scripts/setup_models.sh && ./start_models.sh`.

</details>

---

## Core Highlights

1. **Dual-Pane K-Line Terminal & Quantitative Indicators**: Synchronized Daily and Weekly/Monthly charts with **vertical/horizontal crosshair sync** and drawing tools; includes `MA`, `VMA`, `BB`, `VWAP`, `MACD`, `RSI`, plus `LIQ` (Liquidity Sweep), `SR/VP` (Volume Profile + Dynamic S/R), `SMV` (Smart Money Volume), `PE` (±SD valuation bands), `PB` (±SD valuation bands), and TW/US `Margin` balance 3-layer calculus sub-charts across **5 terminal themes (including Pure White)** and Standard/Large font scaling.
2. **AI Forecast × Fibonacci Entry Engine**: Streams 4 QuantGlass models or browser-side GBM Monte Carlo cones alongside automated Fibonacci entry levels directly onto K-line charts ([Forecast Docs](docs/forecast-engine.md)).
3. **Watchlist Financials, Reverse DCF & 5Y Expectation Model**: Fetches 4-market filings (SEC EDGAR / MOPS / TDnet) and Yahoo `quoteSummary` in the left **Financials** drawer, pairing Reverse DCF and interactive 5-year regime sliders with BYOK LLM qualitative summaries ([Financials Docs](docs/watchlist-financials.md)).
4. **4-Tab Multi-Market Ledger, Transactions & Discipline Gatekeeper v3**: Unified TWD accounting across `TW`, `TWO`, `US`, and `JP` (100-share lot aware) with per-trade ledger & safe reversal, whole-share rebalance alerts, `A → B` snapshot replay, annual heatmap, and SSE-streaming **LLM Discipline Gatekeeper** co-pilot for goal alignment, cash/chip headroom, and priority actions ([Portfolio Docs](docs/portfolio-management.md)).
5. **Global Macro, Watchlist News, Backend Health & 4-Language UI**: Tracks CNN Fear & Greed, Fed Hawk/Dove, US 10Y-2Y spread, USD/TWD, and OpenRouter AI usage (10-minute auto-refresh), paired with Watchlist Major News, 8-module Backend Status, and instant 4-language switching.

---

## Screenshots

| Terminal Overview: K-Lines × Forecast Cone | Daily K-Line: Indicators &amp; Fib Entry Grid |
| :---: | :---: |
| ![Terminal Overview](docs/assets/screen-terminal-forecast.png) | ![Daily K-Line Zoom](docs/assets/screen-kbar-zoom.png) |
| **4-Language Menu × Floating Left Sidebar** | **Watchlist Major News Drawer** |
| ![4-Language Menu](docs/assets/screen-i18n-sidebar.png) | ![Watchlist Major News](docs/assets/screen-watchlist-news.png) |
| **Multi-Market Portfolio &amp; Rebalance Radar** | **Time-Machine × Annual Heatmap (Demo Mode)** |
| ![Portfolio Management](docs/assets/screen-portfolio.png) | ![Time-Machine &amp; Annual Heatmap](docs/assets/screen-portfolio-timemachine.png) |

---

## Decision Workflow & Basic Usage

```mermaid
flowchart LR
    A["1. Macro & Cross-Asset Scan<br/>Sentiment, Rates, FX, AI"] --> B["2. Dual K-Lines & Indicators<br/>MA / SR-VP / PE / PB / Margin"]
    B --> C["3. Fib Entry & Forecast Cone<br/>Entry Levels + AI / MC"]
    C --> D["4. Watchlist News & Financials<br/>Filings / Reverse DCF / 5Y Model"]
    D --> E["5. 4-Tab Portfolio & Gatekeeper v3<br/>Transactions / Rebalance / Headroom"]
```

1. **Load Ticker**: Enter any ticker (e.g., `2330`, `NVDA`, `7203.T`) and press `GO`, or click from your watchlist.
2. **Customize UI & BYOK LLM**: Use the left rail icons for language (`繁中/EN/日本語/简中`), 5 themes (including Pure White), Standard/Large font size, crosshair sync, and standalone BYOK LLM settings.
3. **Toggle Indicators & Drawings**: Enable technical/Pine-style overlays above each chart and annotate with trendlines, zones, or the ruler.
4. **Run Forecasts**: Select a horizon (`10D–90D`), click Run (or `MC` offline), and overlay the probability cone onto the K-lines.
5. **Inspect News & Financials**: Open **Major News** for deduplicated headlines or **Financials** in the Watchlist drawer for Reverse DCF, 5Y scenarios, and LLM summaries.
6. **Manage Portfolio & Check Headroom**: Switch to Portfolio to log `transactions[]` (with safe reversal), track `TW/TWO/US/JP` rebalancing, replay snapshots, and run **Discipline Gatekeeper** headroom & priority checks.

---

## Documentation

Full documentation is hosted on **[Read the Docs](https://market-terminal.readthedocs.io/zh-tw/latest/en/)** (includes native English overview, video walkthroughs, and a built-in page auto-translate bar for all technical guides):

- [English Overview (Read the Docs)](https://market-terminal.readthedocs.io/zh-tw/latest/en/) · [Source](docs/en/index.md)
- [Video Walkthroughs (EN)](docs/en/video-walkthroughs.md) · [繁體中文首頁](README.md) · [日本語](README.ja.md)
- Technical Guides (zh-Hant, auto-translatable on Read the Docs): [UI & i18n](docs/i18n-and-interface.md) · [Forecast Engine](docs/forecast-engine.md) · [Portfolio Management](docs/portfolio-management.md) · [Watchlist News](docs/watchlist-news.md) · [Watchlist Financials & Valuation](docs/watchlist-financials.md) · [Charting & Indicators](docs/charting-and-indicators.md) · [Data Sources & API](docs/data-sources-and-api.md) · [Architecture](docs/architecture.md) · [FAQ](docs/faq.md) · [Changelog](CHANGELOG.md)

---

> **Disclaimer**: For market research, technical validation, and personal portfolio tracking only. Nothing herein constitutes investment advice.

Licensed under the [MIT License](LICENSE).

---

## Subsystems in Development

1. **Two-Way Securities Lending Optimal Rate Evaluator** (Standalone Module → alpha)
2. **Financial Creator Investment Team**
