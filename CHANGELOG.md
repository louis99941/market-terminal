# Changelog

本檔案記錄 `market-terminal` 各版本的重要更新；完整文件站版本請參閱 [docs/changelog.md](docs/changelog.md)。

---

## [2026-12-15]

### Added
- **守門人全組合籌碼餘裕計算引擎（`compute_portfolio_headroom`）**：`discipline_gatekeeper.py` 新增 `compute_portfolio_headroom()` 與 `_portfolio_headroom_digest()`（納入快取鍵摘要），計算多幣別現金緩衝對照 `targetCashWeightPct`、`deployableExcessCashTwd`、`unallocatedTargetWeightPct`、`withinToleranceCount`，並依 `gapThresholdPct` 與各市場最小交易單位 `marketMinimumShares`（`TW/TWO/US: 1`、`JP: 100`）整理 `overweightTrimChips`（含 `unrealizedPlPct` 獲利緩衝與 `trimmableWholeShares`）與 `underweightAddRoom`（`addableWholeShares`）。

### Changed
- **LLM 紀律守門人升級至 `v3`（目標對齊與籌碼餘裕副駕駛）**：`GATEKEEPER_SCHEMA_VERSION` 升至 `v3`，改採冷靜支援型的目標對齊與籌碼餘裕副駕駛提示詞。LLM 回傳 `goalAndHeadroomPriorities` 與 `fundamentalsAndThesisCheck`，`parse_gatekeeper_response()` 同時相容新鍵與舊鍵（`disciplineAndFlaws` / `financialsVsThesisGap`）並正規化輸出為向後相容 API 欄位；`portfolio-ui.js` 與四語系字典同步更新介面標題（「目標對齊與籌碼餘裕盤點」／「目標對齊、手頭籌碼餘裕與優先建議」／「基本面估值與持股假設檢視」），將留白交易備註與持股假設視為正常低摩擦記帳（不予責備，僅未填 `portfolio.investmentGoal` 時顯示選填提示），並於 Demo Mode 的 `demoLedger` 補傳 `quoteCache` 與 `settings`。

---

## [2026-12-13]

### Added
- **自選股財報抽屜、Reverse DCF 與 5 年預期模型**：新增 `watchlist_financials.py` 與 `site/public/watchlist-financials.js`，於自選股標題列新增 `財報` 入口（`#btnWatchlistFinancials` / `.wf-drawer`）。後端串接美股 SEC EDGAR、台股 MOPS、日股 TDnet 官方申報原文與 Yahoo `quoteSummary` 基本面，提供 10 年期 FCFE **Reverse DCF** 隱含成長反推、**5 年市場定價與情境模型（`v3`）**（支援 `compounder` / `turnaround` / `financial` / `cyclical` 四種體制與虧損／微利／Non-GAAP 陷阱自動切換 `EV/Sales` 備援、10% IRR 門檻、已透支年數與互動式成長率／終值倍數／稀釋率滑桿），以及四段式 BYOK LLM 質化摘要，原文或 LLM 異常時自動降級為純數字指標或舊快取。
- **獨立左側欄 BYOK LLM 設定面板**：新增 `#btnSidebarLlm`（`llm` 分頁），集中管理 OpenAI、OpenRouter 與自訂 OpenAI 相容端點（僅限 `https://` 或 `localhost`/`127.0.0.1`/`::1`），支援連線測試（`POST /api/watchlist/financials/test-connection`）與動態讀取模型清單（`POST /api/watchlist/financials/models`）；API 金鑰僅存於瀏覽器 `localStorage`，不落盤、不入日誌與快取鍵並自錯誤訊息脫敏。
- **獨立記帳 4 分頁架構、交易明細與安全沖正**：將記帳工作區擴充為 **`總覽 Overview`**、**`交易明細 Transactions`**、**`快照與年度 Snapshots · 時光機`** 與 **`紀律守門人 Gatekeeper`**；新增頂層 `transactions[]` 交易帳本（支援買賣登錄、市場最小交易單位校驗、7 種操作原因分類、自動重算持股均價與 `TWD / USD / JPY` 現金餘額、原位編輯／刪除、篩選排序及會計級安全沖正 `isReversal` / `reversalOf`），並於組合層級與持股層級新增 `investmentGoal`、`longTermTargetPrice`、`thesis` 與 `invalidationCondition`。
- **串流式 LLM 投資紀律守門人（Discipline Gatekeeper）**：新增 `discipline_gatekeeper.py` 與 `POST /api/portfolio/gatekeeper/review`（同步）／`review/stream`（SSE `progress` / `heartbeat` / `result`），支援 **單一標的**（`instrument`）、**單筆交易聚焦**（`focusTxId`）與 **全標的彙總**（`all`，涵蓋最多 25 檔有效持股與去重自選股並排除已清倉標的）三種審查範圍；將最多 30 筆交易對齊日 K、技術位階（MA20/MA60/52 週）、費波那契開倉價、總經情緒、融資餘額、QuantGlass 預測（離線時嚴格省略、絕不以 MC 替代）與快取財報彙整為雙區塊客觀報告（`disciplineAndFlaws`、`financialsVsThesisGap`），僅存於處理序記憶體快取。
- **白色主題、字體大小切換與後端模組健康面板**：於「風格與 K 棒」新增第 5 套 **白色主題（`white` / Google Drive 風格）**（含冷啟動與圖表配色同步）及 **`標準 / 加大` 字體切換（`data-fontsize`）**；新增左側欄 **`後端狀態`** 分頁（`#sbModList`）即時顯示 8 項後端與引擎模組狀態。

### Changed
- **左下角功能列彈窗互斥與 K 線報價同步**：將 `#langPopover`、`#crosshairSyncPopover` 與 `#sidebarDrawer` 改為互斥開啟避免重疊遮擋；投資組合 `Overview` 同步主圖 K 線快取報價時改用實際報價時間作為 `asOf`。

---

## [2026-12-09]

### Added
- **股價淨值比（PB）估值副圖與反推指標**：新增 `calcPBValuation` 計算引擎與獨立 PB 副圖（支援日K與週／月K），繪製歷史 PB、EMA 均線、`±1 SD / ±2 SD` 估值軌道與目標 PB 反推合理價，並支援於「參數」輸入目標 PB 與手動淨值（BVPS）覆寫；後端 `/api/fundamentals` 同步擴充 `priceToBook` 與 `bookValue` 欄位，補齊四語系字典鍵值與 `tests/test_pb_valuation.py` 測試。
- **跨系統換行符規範**：新增 `.gitattributes` 統一文字檔為 LF（`.bat`/`.cmd`/`.ps1` 維持 CRLF），消除跨環境假性差異。

### Removed
- **清理未使用之 `advisor` 模組**：移除未經主終端前端與 `server.py` 呼叫的 `forecast_engine/gateway/api/advisor.py`、`forecast_engine/gateway/core/advisor.py` 及其路由掛載。

---

## [2026-12-06]

### Added
- **四語系即時切換引擎（Zero-Dep i18n）**：新增 `site/public/i18n.js` 與四語系翻譯字典 `site/public/locales/{zh-Hant,en,ja,zh-Hans}.json`，支援透過 URL `?lang=`、`localStorage`、瀏覽器語系自動偵測，並可從左側欄地球圖示選單或「風格與 K 棒」即時切換；新增 `scripts/extract-i18n.mjs --check` 確保鍵值 100% 齊備，以及 `tests/test_i18n_server.py`、`tests/test_i18n_ui.mjs`。
- **多語系 SEO 與安全靜態端點**：`server.py` 新增嚴格白名單驗證之 `GET /locales/{lang}.json`、`GET /robots.txt` 與 `GET /sitemap.xml`（含 `hreflang` 與 JSON-LD 結構化資料）。
- **自選股重大新聞抽屜**：新增 `watchlist_news.py` 與 `site/public/watchlist-news.js`，提供 `GET /api/watchlist/news` 與 `POST /api/watchlist/news/translate`。彙整 Yahoo Finance 與 Google News RSS、跨來源 URL／48 小時窗口內標題相似度去重、主流財經媒體優先排序與多語關鍵字重大事件分類，並支援市場／個股／時間窗／重大事件篩選、免費即時翻譯、12 分鐘新鮮快取與 2 小時逾時舊資料保留；區分 `NewsSourceError` 來源失敗降級與單純無新聞回應。
- **操作短片與 Read the Docs 升級**：新增 `docs/i18n-and-interface.md`、`docs/video-walkthroughs.md`、Bloomberg 風格客製化 Read the Docs 元件（Grid Cards、多系統分頁教學與互動短片播放）及 4 部功能操作短片。

### Changed
- **日／週／月 K 線十字線連動移至左側圖示列**：頂部工具列精簡版面，`#btnCrosshairSync` 移至左側欄底部，點擊彈出「垂直連動 / 水平連動」快速開關。
- **左側欄改為浮層抽屜**：固定在 30px 圖示列，展開時以 222px 抽屜浮出覆蓋圖表（含右側邊框與陰影），不再推擠主內容寬度。
- **配色與 K 棒設定移至左側欄**：頂部工具列移除 `Bloomberg / TradingView / Binance / IBKR`、`綠漲紅跌 / 紅漲綠跌`、`實心 / 空心` 三組按鈕，改集中到左側欄「風格與 K 棒」頁籤（兩欄按鈕格），頂部僅保留狀態儲存與閃爍模式。

---

## [2026-12-03]

### Added
- **日／週／月 K 線十字線連動（垂直 & 水平獨立切換）**：頂部工具列新增 `垂直連動`（日期對齊週／月 K）與 `水平連動`（價位對齊）開關（支援 `localStorage` 與工作區狀態儲存／還原），移動任一圖表游標時同步顯示另一圖表對應日期與價格水準。
- **獨立記帳雙分頁、快照時光機與跨年度月變化熱力矩陣**：
  - 記帳工作區拆分 **`總覽 Overview`** 與 **`快照與年度 Snapshots · 時光機`** 雙分頁，保留總覽配置並集中歷史淨值與年度分析。
  - **資產快照歷史走勢圖**：支援個股獨立分色堆疊區域圖、`日 / 週 / 月` 粒度切換與 `1M / 3M / 6M / YTD / 1Y / ALL` 區間篩選，並附黃色虛線標示時光機游標位置。
  - **時光機時間軸與 A → B 雙期比較**：支援拖動歷史日期、快速跳轉（`去年底` / `YTD 起點` / `LIVE 最新`）與 **`釘選基準日 A`**，於唯讀快照卡比較 `A → B` 資產、股票／現金與各標的權重變化。
  - **跨年度月變化熱力矩陣**：單表呈現 `1月~12月` 漲跌幅熱力格及年度 `期初 / 期末 / 年變化 / 現金比`，點擊任一月份格立即將時光機定位至該月底快照。
  - **手動補登與刪除快照**：擴充快照資料模型（`totalStockTwd`、`totalCashTwd`、`totalCostBasisTwd`、`unrealizedPlTwd`、`fxRates`、`note`），支援補登歷史快照、單列刪除與 15 個月跨年度 Demo 資料。
- **價格每 10 分鐘自動整理**：於 `site/public/app.js` 與 `site/public/portfolio-ui.js` 新增 10 分鐘定時刷新，同步更新跨資產報價條、總經指標、自選股、當前標的日／週 K 線（保留縮放視角與畫線）及投資組合持股報價。
- **Read the Docs 文件站與常見問題**：新增 `.readthedocs.yaml`、`mkdocs.yml`、`docs/requirements.txt`、`docs/index.md`、`docs/faq.md`（包含資料來源、更新頻率、4 模型與 MC 輸入／輸出／GitHub Source、以及 `MU` / `SNDK` 價格與拆股說明）與 `docs/changelog.md`。
- **關閉自動啟動選項**：`server.py` 新增 `--no-models` 參數，與 `start_platform.ps1 -NoModels`、`start.sh --no-models` 一致。

### Changed
- **預測引擎自動啟動與自動串流**：`server.py` 啟動與前端開啟頁面時自動喚起 QuantGlass 4 模型服務，就緒後自動對當前標的串流預測；修正虛擬環境路徑解析優先順序（內嵌 `forecast_engine/` 優先，未安裝時自動回退至 `../price_prediction`）。
- **文件同步**：更新 `README.md` 與 `docs/data-sources-and-api.md`。

### Fixed
- **美債 10Y-2Y 利差讀取失敗**：將停用的美國財政部舊 CSV URL（HTTP 404）更換為現行官方 `par-yield-curve-rates-{year}.csv` 與 `current-month.csv` 端點，並保留 `Yahoo ^TNX/2YY=F` 備援。

---

## [2026-12-02]

### Added
- 公開版初始發布（`b15d5cb`、`5fa853e`）：零依賴 `server.py`、Lightweight Charts 雙欄看盤終端、QuantGlass 4 模型 SSE 預測與本地 GBM 蒙地卡羅備援、四市場獨立記帳與再平衡、跨平台一鍵啟動腳本（Windows / macOS / Linux）與實機畫面／導覽影片。
