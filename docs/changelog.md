# 更新日誌（Changelog）

[← 返回文件首頁](index.md)

本頁記錄 `market-terminal` 各版本的重要功能新增、架構調整與問題修復。

---

## [2026-12-15]

### Added（新增）
- **守門人全組合籌碼餘裕計算引擎（`compute_portfolio_headroom`）**：`discipline_gatekeeper.py` 新增 `compute_portfolio_headroom()` 與 `_portfolio_headroom_digest()`（納入快取鍵摘要），依帳本與即時報價計算多幣別現金緩衝、`deployableExcessCashTwd`、`unallocatedTargetWeightPct`、`withinToleranceCount`，以及遵循 `gapThresholdPct` 與 `marketMinimumShares`（`TW/TWO/US: 1`、`JP: 100`）之 `overweightTrimChips`（含 `unrealizedPlPct` 與 `trimmableWholeShares`）與 `underweightAddRoom`（`addableWholeShares`）。

### Changed（調整）
- **LLM 紀律守門人升級至 `v3`（目標對齊與籌碼餘裕副駕駛）**：`GATEKEEPER_SCHEMA_VERSION` 升至 `v3`，改為支援型副駕駛提示詞（`goalAndHeadroomPriorities` / `fundamentalsAndThesisCheck`，經 `parse_gatekeeper_response()` 相容正規化為 API 欄位 `disciplineAndFlaws` / `financialsVsThesisGap`）；`portfolio-ui.js` 與四語系字典同步更新文案為「目標對齊與籌碼餘裕盤點」、「目標對齊、手頭籌碼餘裕與優先建議」與「基本面估值與持股假設檢視」，不懲罰留白交易備註與持股假設（僅缺少 `portfolio.investmentGoal` 時顯示選填溫和提示），並於 Demo Mode 傳入 `quoteCache` 與 `settings` 至 `demoLedger`。

---

## [2026-12-13]

### Added（新增）
- **自選股財報抽屜、Reverse DCF 與 5 年預期模型**：新增 `watchlist_financials.py` 與 `site/public/watchlist-financials.js`，於左側自選股標題列加入 `財報` 按鈕（`#btnWatchlistFinancials` / `.wf-drawer`）。整合美股 SEC EDGAR、台股 MOPS、日股 TDnet 官方申報原文與 Yahoo `quoteSummary` 基本面，提供 10 年期 FCFE **Reverse DCF** 隱含成長反推、**5 年市場定價與情境模型（`v3`）**（4 種體制與 `EV/Sales` 備援、10% IRR 門檻、已透支年數與互動滑桿），以及四段式 BYOK LLM 質化摘要；申報或 LLM 失敗時自動降級為純數字或舊快取。
- **獨立左側欄 BYOK LLM 設定**：新增 `#btnSidebarLlm`（`llm` 抽屜頁籤），支援 OpenAI、OpenRouter 與合規自訂端點（`https://` 或本機迴圈位址），提供連線測試與模型清單讀取，API 金鑰僅保存於瀏覽器 `localStorage`。
- **獨立記帳 4 分頁、交易明細與安全沖正**：記帳工作區擴充為 **`總覽`**、**`交易明細`**、**`快照與年度`** 與 **`紀律守門人`** 四分頁；新增頂層 `transactions[]` 交易帳本、自動均價與多幣別現金同步、原位編輯／刪除、會計沖正（`isReversal` / `reversalOf`），以及 `investmentGoal`、`longTermTargetPrice`、`thesis`、`invalidationCondition` 欄位。
- **串流式 LLM 投資紀律守門人（Discipline Gatekeeper）**：新增 `discipline_gatekeeper.py` 與 `/api/portfolio/gatekeeper/review`（及 SSE `/review/stream`），支援單標的、`focusTxId` 聚焦與全標的彙總（最多 25 檔有效持股與自選股）審查，輸出雙區塊客觀報告（`disciplineAndFlaws`、`financialsVsThesisGap`），僅存於處理序記憶體快取。
- **第 5 套白色主題、加大字體與後端模組清單**：新增純白主題（`white`）、`標準 / 加大` 字體大小切換（`data-fontsize`），以及左側欄 `後端狀態` 分頁（`#sbModList`，顯示 8 項模組狀態）。

### Changed（調整）
- **左側欄左下彈窗互斥與 K 線同步時間修正**：`#langPopover`、`#crosshairSyncPopover` 與 `#sidebarDrawer` 改為互斥開啟；記帳總覽同步 K 線報價時使用實際報價時間作為 `asOf`。

---

## [2026-12-09]

### Added（新增）
- **股價淨值比（PB）估值副圖與反推指標**：於日K與週／月K新增 `PB` 指標按鈕與獨立副圖，結合 `/api/fundamentals` 新增之 `priceToBook` 與 `bookValue`（或於「參數」面板輸入手動淨值 BVPS），計算歷史 PB、`±1 SD / ±2 SD` 估值軌道並依目標 PB 反推合理價與潛在漲跌幅；補齊四語系翻譯鍵與 `tests/test_pb_valuation.py` 單元測試。
- **統一換行符規範**：新增 `.gitattributes` 統一專案文字檔為 LF（Windows 批次與 PowerShell 腳本維持 CRLF）。

### Removed（移除）
- **清理未使用之 `advisor` 模組**：移除未於主終端呼叫的 `forecast_engine/gateway/api/advisor.py`、`forecast_engine/gateway/core/advisor.py` 與 `gateway/app.py` 對應路由掛載。

---

## [2026-12-06]

### Added（新增）
- **四語系即時切換引擎（Zero-Dep i18n）**：新增 `site/public/i18n.js` 與四語系翻譯字典 `site/public/locales/{zh-Hant,en,ja,zh-Hans}.json`，支援 `?lang=`、`localStorage` 與瀏覽器語系優先偵測，並可由左側欄地球圖示或「風格與 K 棒」即時切換；新增 `scripts/extract-i18n.mjs --check` 及 `tests/test_i18n_server.py`、`tests/test_i18n_ui.mjs`。
- **多語系 SEO 與安全靜態端點**：`server.py` 新增白名單驗證之 `GET /locales/{lang}.json`、`GET /robots.txt` 與 `GET /sitemap.xml`（含 `hreflang` 與 JSON-LD 結構化資料）。
- **自選股重大新聞抽屜**：新增 `watchlist_news.py` 與 `site/public/watchlist-news.js`，提供 `GET /api/watchlist/news` 與 `POST /api/watchlist/news/translate`。彙整 Yahoo Finance 與 Google News RSS，跨來源 URL／48 小時窗口內標題相似度去重、主流財經媒體優先排序與多語關鍵字重大事件分類，支援市場／個股／時間窗／重大事件篩選、免費即時翻譯、12 分鐘新鮮快取與 2 小時逾時舊資料保留；區分 `NewsSourceError` 來源降級與單純無新聞回應。
- **測試與文件站升級**：新增 `docs/watchlist-news.md`、`docs/i18n-and-interface.md`、`docs/video-walkthroughs.md`、Bloomberg 風格 Material 元件及 4 部功能操作短片。

### Changed（調整）
- **十字線連動移至左側圖示列**：`#btnCrosshairSync` 移至左側欄底部，點擊彈出「垂直連動 / 水平連動」快速開關，精簡頂部控制列。
- **左側欄改為浮層抽屜**：固定在 30px 圖示列，展開時以 222px 抽屜浮出覆蓋圖表（含右側邊框與陰影），不再推擠主內容寬度。
- **配色與 K 棒設定移至左側欄**：頂部工具列移除 `Bloomberg / TradingView / Binance / IBKR`、`綠漲紅跌 / 紅漲綠跌`、`實心 / 空心` 三組按鈕，改集中到左側欄「風格與 K 棒」頁籤（兩欄按鈕格），頂部僅保留狀態儲存與閃爍模式。

---

## [2026-12-03]

### Added（新增）
- **日／週／月 K 線十字線連動**：於頂部控制列新增 `垂直連動`（依週一／月份對齊日 K 與週／月 K 時間軸）與 `水平連動`（對齊價格水準），支援獨立開關與工作區狀態儲存／還原。
- **獨立記帳雙分頁、快照時光機與跨年度熱力矩陣**：
  - 新增 **`總覽 Overview`** 與 **`快照與年度 Snapshots · 時光機`** 雙分頁，提供個股分色堆疊區域圖、`日 / 週 / 月` 粒度與 `1M–ALL` 區間切換。
  - 支援時光機時間軸滑桿、快速跳轉（去年底 / YTD / LIVE）、**`釘選基準日 A`**（`A → B` 雙期資產與權重差額比較）、唯讀快照預覽卡與分頁快照管理表。
  - 新增 **跨年度月變化熱力矩陣 × 年度績效總表**（`1月~12月` 熱力格與年度期初／期末／年變化／現金比，點擊月份格直接定位時光機）。
  - 擴充 `server.py` 與 `portfolio-engine.js` 快照欄位（`totalStockTwd`、`totalCashTwd`、`totalCostBasisTwd`、`unrealizedPlTwd`、`fxRates`、`note`），支援 **`+ 手動補登快照`**、單筆刪除快照，並將 Demo Mode 擴展為約 15 個月跨年度日快照。
- **價格每 10 分鐘自動整理**：於 `site/public/app.js` 與 `site/public/portfolio-ui.js` 新增定時刷新機制，每 10 分鐘自動同步頂部跨資產報價條、總經指標、自選股、當前標的日／週 K 線（保留縮放視角與畫線，不中斷預測串流）以及投資組合持股報價。
- **Read the Docs 文件站與常見問題**：新增 `.readthedocs.yaml`、`mkdocs.yml`、`docs/requirements.txt`、`docs/index.md`、`docs/faq.md`（涵蓋資料來源、更新頻率、4 模型與 MC 輸入／輸出／GitHub Source、以及 `MU` / `SNDK` 價格與拆股說明）與 `CHANGELOG.md`。
- **關閉自動啟動選項**：`server.py` 新增 `--no-models` CLI 參數（同步對應 `start_platform.ps1 -NoModels` 與 `start.sh --no-models`），可按需停用開機自動喚起 4 模型服務。

### Changed（調整）
- **預測引擎自動啟動與自動串流**：
  - `server.py` 啟動時若偵測到 4 模型虛擬環境齊備且未指定 `--no-models`，於背景執行緒自動喚起 QuantGlass 服務。
  - 前端開啟頁面時透過 `probeQuantGlassHealth(true)` 主動偵測並觸發啟動，就緒後自動對當前標的串流預測。
  - 修正 `_resolve_forecast_engine_root()` 與跨平台啟動腳本（`start_platform.ps1`、`start_models.ps1`、`start.sh`、`start_models.sh`）的虛擬環境解析邏輯：優先檢查內嵌 `forecast_engine/.venv-gateway`，未安裝時自動回退至同層 `../price_prediction`。
- **技術文件同步**：更新 `README.md` 與 `docs/data-sources-and-api.md`。

### Fixed（修復）
- **美債 10Y-2Y 利差讀取失敗**：美國財政部官網停用舊版 `daily-treasury-rates.csv/{year}/all?...` URL（HTTP 404），已將 `server.py` 中 `_load_us_10y2y_spread()` 更換為現行官方 `par-yield-curve-rates-{year}.csv` 與 `current-month.csv` 端點，並保留 `Yahoo ^TNX/2YY=F` 備援。

---

## [2026-12-02]

### Added（新增）
- **公開版初始發布（`b15d5cb`、`5fa853e`）**：
  - 零依賴 Python 標準庫後端（`server.py`）與 TradingView Lightweight Charts 雙欄終端介面。
  - 整合 QuantGlass 4 模型（`kronos-small`、`darts-conformal`、`neuralforecast-nhits` / `xLSTM`、`autogluon-tabular`）SSE 串流預測、瀏覽器端 GBM 蒙地卡羅備援與斐波那契開倉價參考。
  - 跨四市場（`TW` / `TWO` / `US` / `JP`）獨立記帳、目標權重再平衡試算與每日淨值快照。
  - 跨平台一鍵啟動腳本（`start.bat`、`start.command`、`start.sh`、`start_models.bat`、`start_models.sh`）、視覺操作導覽 GIF/MP4 與完整技術文件。
