[繁體中文](README.md) | [English](README.en.md) | [日本語](README.ja.md)

<p align="center">
  <img src="docs/assets/hero-banner.png" alt="market-terminal 跨資產 K 線預測與艙位決策終端" width="100%" />
</p>

<h1 align="center">market-terminal / 跨資產決策終端</h1>

<p align="center">
  零依賴 Python 標準庫核心 × TradingView Lightweight Charts｜整合 AI／蒙地卡羅 K 線預測、多市場獨立記帳與全球總經監控
</p>

<p align="center">
  <a href="https://github.com/ricky5932TW/market-terminal/archive/refs/heads/main.zip">
    <img src="https://img.shields.io/badge/%E2%AC%87%20%E4%B8%80%E9%8D%B5%E4%B8%8B%E8%BC%89%20ZIP%EF%BC%88%E5%85%8D%E6%8C%87%E4%BB%A4%EF%BC%89-10B981?style=for-the-badge" alt="一鍵下載 ZIP（免指令）" />
  </a>
  <a href="#快速開始免指令3-步驟即開">
    <img src="https://img.shields.io/badge/%E5%BF%AB%E9%80%9F%E9%96%8B%E5%A7%8B-3%20%E6%AD%A5%E9%A9%9F%E5%8D%B3%E9%96%8B-1F2937?style=for-the-badge" alt="快速開始" />
  </a>
  <a href="#互動式短片導覽short-video-tours">
    <img src="https://img.shields.io/badge/%E6%93%8D%E4%BD%9C%E7%9F%AD%E7%89%87-4%20%E6%AE%B5%E5%AF%A6%E6%A9%9F%E7%A4%BA%E7%AF%84-FF9900?style=for-the-badge&logoColor=black" alt="4 段實機操作短片" />
  </a>
  <a href="https://market-terminal.readthedocs.io/zh-tw/latest/">
    <img src="https://img.shields.io/badge/%E6%8A%80%E8%A1%93%E6%96%87%E4%BB%B6-Read%20the%20Docs-1F2937?style=for-the-badge" alt="技術文件" />
  </a>
  <a href="https://market-terminal.readthedocs.io/zh-tw/latest/en/">
    <img src="https://img.shields.io/badge/Docs-English%20%7C%20Auto%20Translate-0F766E?style=for-the-badge" alt="English Docs" />
  </a>
  <a href="CHANGELOG.md">
    <img src="https://img.shields.io/badge/%E6%9B%B4%E6%96%B0%E6%97%A5%E8%AA%8C-Changelog-1F2937?style=for-the-badge" alt="更新日誌" />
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

## 最新版本亮點（What's New）

<p align="center">
  <img src="docs/assets/whats-new-banner.png" alt="market-terminal 最新版本亮點：四語系、自選股重大新聞、十字線連動與時光機熱力矩陣" width="100%" />
</p>

- **四語系即時切換**：內建 `繁體中文 / English / 日本語 / 简体中文`，左側欄一鍵切換全站介面。
- **自選股重大新聞**：自動彙整、去重與分類重大消息，支援市場／時間篩選與免金鑰繁中翻譯（[指南](docs/watchlist-news.md)）。
- **浮層側欄 × 十字線連動**：不擠壓圖表的浮層側欄，日／週月 K 垂直與水平游標可獨立切換連動（[說明](docs/i18n-and-interface.md)）。
- **記帳時光機 × 年度熱力圖**：支援 `A → B` 雙期基準比較與 1–12 月跨年度報酬熱力矩陣（教學畫面皆為 Demo Mode）。

---

## 動態操作預覽

<p align="center">
  <img src="docs/assets/demo-preview.gif" alt="Market Terminal 實機操作預覽" width="100%" />
</p>

<p align="center">
  ▶ <a href="docs/assets/demo-walkthrough.mp4"><b>觀看完整示範影片（MP4）</b></a> ｜ <a href="https://market-terminal.readthedocs.io/zh-tw/latest/video-walkthroughs/"><b>Read the Docs 互動影片專頁 →</b></a>
</p>

### 互動式短片導覽（Short Video Tours）

| 1. 四語系切換 × 浮層風格 × 十字線連動 | 2. 雙欄 K 線連動 × MC 預測上圖 × 總經 Modal |
| :---: | :---: |
| <img src="docs/assets/demo-i18n-sidebar.gif" alt="四語系切換與介面風格短片" width="100%" /><br/>▶ <a href="docs/assets/demo-i18n-sidebar.mp4">高畫質 MP4</a> ｜ <a href="docs/i18n-and-interface.md">介面與多語系文件</a> | <img src="docs/assets/demo-chart-forecast.gif" alt="雙欄K線連動與預測上圖短片" width="100%" /><br/>▶ <a href="docs/assets/demo-chart-forecast.mp4">高畫質 MP4</a> ｜ <a href="docs/forecast-engine.md">預測與開倉模型</a> |
| **3. 自選股重大新聞抽屜 × 即時翻譯** | **4. 快照時光機 × 跨年度熱力矩陣（Demo Mode）** |
| <img src="docs/assets/demo-watchlist-news.gif" alt="自選股重大新聞與翻譯短片" width="100%" /><br/>▶ <a href="docs/assets/demo-watchlist-news.mp4">高畫質 MP4</a> ｜ <a href="docs/watchlist-news.md">重大新聞指南</a> | <img src="docs/assets/demo-portfolio-timemachine.gif" alt="快照時光機與跨年度熱力矩陣短片" width="100%" /><br/>▶ <a href="docs/assets/demo-portfolio-timemachine.mp4">高畫質 MP4</a> ｜ <a href="docs/portfolio-management.md">獨立記帳與再平衡</a> |

---

## 快速開始（免指令，3 步驟即開）

僅需系統預裝 **Python 3.10+**，免裝任何套件即可啟動完整終端與本地蒙地卡羅預測：

1. **一鍵下載**：點擊上方綠色 **[⬇ 一鍵下載 ZIP（免指令）](https://github.com/ricky5932TW/market-terminal/archive/refs/heads/main.zip)** 並解壓縮。
2. **雙擊啟動**：Windows 雙擊 **`start.bat`**｜macOS 雙擊 **`start.command`**｜Linux 執行 `./start.sh`。
3. **開始看盤**：瀏覽器自動開啟 `http://localhost:4173`（建議按 `F11` 全螢幕檢視）。

<details>
<summary>開發者指令啟動（Git / CLI）</summary>

```bash
git clone https://github.com/ricky5932TW/market-terminal.git
cd market-terminal
python server.py --port 4173
# 若已安裝 4 模型環境但不想於啟動時自動喚起：
python server.py --port 4173 --no-models
```

</details>

<details>
<summary>進階選配：啟用 4 模型 AI 預測引擎（QuantGlass）</summary>

若需啟用 4 模型 AI 串流預測，請先建立模型虛擬環境（有 `uv` 自動加速）：

- **Windows (PowerShell)**：`.\forecast_engine\scripts\setup_models.ps1`（無 GPU 可加 `-CpuOnly`），之後執行 `start.bat` 或 `start_models.bat` 即可自動串流。
- **macOS / Linux**：`chmod +x forecast_engine/scripts/setup_models.sh start_models.sh && ./forecast_engine/scripts/setup_models.sh && ./start_models.sh`

</details>

---

## 核心特色

1. **專業雙欄 K 線與量化指標**：日 K 搭配週／月 K 支援**垂直／水平十字線連動**與繪圖工具列；內建 `MA`、`VMA`、`BB`、`VWAP`、`MACD`、`RSI`，以及 `LIQ`（流動性掃單）、`SR/VP`（籌碼分佈與動態支撐壓力）、`SMV`（異常量能）、`PE`（估值±SD反推）與台／美股`融資`餘額微積分副圖，支援 4 套金融主題與台／美盤紅綠極性。
2. **AI 預測 × 費波那契開倉價**：串接 QuantGlass 4 模型預測與本地蒙地卡羅（MC）機率扇形區間，並自動以近一年低點與目標價試算費波那契回測開倉價，一鍵疊加至 K 線（詳見 [預測引擎與開倉模型](docs/forecast-engine.md)）。
3. **跨市場獨立記帳與時光機**：整合 `TW / TWO / US / JP` 持股與多幣別現金為台幣總資產，提供整股再平衡建議、每日淨值快照、`A → B` 時光機對比與跨年度熱力矩陣（詳見 [多市場獨立記帳與再平衡](docs/portfolio-management.md)）。
4. **總經儀表板、自選股新聞與四語系**：收錄 CNN 恐懼貪婪、Fed 鷹鴿、美債 10Y-2Y 利差、USD/TWD 與 OpenRouter 用量（每 10 分鐘自動整理），搭配自選股重大新聞抽屜與四語系即時切換。

---

## 實機畫面

| 總覽終端：K 線 × 預測扇形區間 | 日 K 放大：多指標與開倉價網格 |
| :---: | :---: |
| ![總覽終端與預測上圖](docs/assets/screen-terminal-forecast.png) | ![日 K 放大與指標疊加](docs/assets/screen-kbar-zoom.png) |
| **四語系選單 × 浮層左側欄** | **自選股重大新聞抽屜** |
| ![四語系選單與浮層左側欄](docs/assets/screen-i18n-sidebar.png) | ![自選股重大新聞抽屜](docs/assets/screen-watchlist-news.png) |
| **多市場艙位管理與再平衡試算** | **快照時光機 × 跨年度熱力矩陣（Demo Mode）** |
| ![多市場投資組合管理](docs/assets/screen-portfolio.png) | ![快照時光機與跨年度熱力矩陣](docs/assets/screen-portfolio-timemachine.png) |

---

## 決策流程與基本用法

```mermaid
flowchart LR
    A["1. 總經與跨資產掃描<br/>Macro & Cross-Asset"] --> B["2. 雙欄 K 線與量化指標<br/>MA / SR-VP / PE / 融資"]
    B --> C["3. 開倉價與機率預測<br/>Fib 買點 + AI / MC 扇形區間"]
    C --> D["4. 自選股重大新聞<br/>事件過濾 × 即時翻譯"]
    D --> E["5. 跨市場記帳與時光機<br/>再平衡建議 + A→B 快照"]
```

1. **查價與自選股**：頂部輸入代號（如 `2330`、`NVDA`、`7203.T`）按 `GO`，或點選左側自選股切換。
2. **切換語系與風格**：左側欄底部點擊地球圖示切換 4 種語言，畫盤圖示調整主題與 K 棒樣式，十字準星開關雙圖連動。
3. **開啟指標與畫線**：工具列一鍵開關技術／量化指標，左側繪圖列支援趨勢線、水平線、區間框與量測尺。
4. **執行預測並上圖**：右下預測面板點「執行」（或切 `MC`）並開啟「上圖」，於 K 線右側檢視分位數扇形區間。
5. **管理艙位與時光機**：切至左側「獨立記帳」管理 4 市場持股與再平衡，或在「快照與年度」進行時光機對比。
6. **瀏覽重大新聞**：自選股標題列點擊「重大新聞」，依市場與重大事件過濾並一鍵切換繁中翻譯。

---

## 詳細文件

完整線上文件託管於 **[Read the Docs](https://market-terminal.readthedocs.io/zh-tw/latest/)**（支援 [English 版本](https://market-terminal.readthedocs.io/zh-tw/latest/en/) 與頁面頂部多語系自動翻譯）：

| 文件 | 說明 |
| :--- | :--- |
| [線上文件首頁（中文 / EN）](https://market-terminal.readthedocs.io/zh-tw/latest/) | 系統總覽、互動元件導覽與 [English Overview](docs/en/index.md) |
| [操作影片導覽（中文 / EN）](docs/video-walkthroughs.md) | 4 部短片拆解與完整操作流程 MP4（[English](docs/en/video-walkthroughs.md)） |
| [多語系與介面客製化](docs/i18n-and-interface.md) | 4 語系即時切換、浮層側欄、十字線圖示與 SEO 設定 |
| [預測引擎與開倉模型](docs/forecast-engine.md) | QuantGlass 4 模型架構、SSE 串流、本地 MC 與費波那契開倉邏輯 |
| [多市場獨立記帳與再平衡](docs/portfolio-management.md) | 帳本格式、整股再平衡演算法、時光機與跨年度熱力矩陣 |
| [自選股重大新聞](docs/watchlist-news.md) | 跨來源去重、重大事件分類、翻譯快取與降級機制 |
| [圖表系統與技術指標](docs/charting-and-indicators.md) | Lightweight Charts 雙欄連動、Pine 風格疊加層與繪圖工具 |
| [資料來源與 API 規格](docs/data-sources-and-api.md) | 上游管線、快取策略與完整 REST / SSE API 參考 |
| [系統架構與部署指南](docs/architecture.md) | 零依賴後端、子程序管理與目錄結構 |
| [常見問題（FAQ）](https://market-terminal.readthedocs.io/zh-tw/latest/faq/) | 免數據源、Pine Script 改寫、連線與拆股常見疑問 |
| [更新日誌（CHANGELOG）](CHANGELOG.md) | 版本演進與功能更新紀錄（[docs/changelog.md](docs/changelog.md)） |

---

> **免責聲明**：本專案僅供市場研究、技術驗證與個人記帳用途，所有預測模型輸出與指標訊號均不構成任何投資建議。

採用 [MIT License](LICENSE) 授權。

---

## 開發中子系統

1. **雙向借券最佳利率評估**（獨立模組 → alpha）
2. **財經網紅投資團隊**


## Docker deployment (single-model CPU mode)

A Docker Compose deployment is available on the `docker` branch. It runs the web application, QuantGlass Gateway, and one CPU-only Kronos-small worker.

See [Docker deployment guide](docs/docker.md) for requirements, startup commands, persistent volumes, and resource tuning.

```bash
cp .env.example .env
docker compose build
docker compose up -d
```
