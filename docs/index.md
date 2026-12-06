# market-terminal / 跨資產決策終端

![market-terminal 跨資產 K 線預測與艙位決策終端](assets/hero-banner.png)

零依賴 **Python 標準庫核心 × TradingView Lightweight Charts**｜整合 **4 模型 AI／蒙地卡羅 K 線預測**、**多市場獨立記帳與再平衡**、**自選股重大新聞** 及 **全球總經監控** 的本地優先個人量化工作站。

---

## 快速開始（免指令，3 步驟即開）

僅需系統預裝 **Python 3.10+**，不需安裝任何第三方套件即可啟動完整終端、K 線與本地蒙地卡羅預測：

1. **一鍵下載**：從 GitHub 下載 [market-terminal-main.zip](https://github.com/ricky5932TW/market-terminal/archive/refs/heads/main.zip) 並解壓縮。
2. **雙擊啟動**：
   - **Windows**：雙擊資料夾內的 **`start.bat`**
   - **macOS**：雙擊資料夾內的 **`start.command`**（首次若受系統安全阻擋，右鍵 →「打開」即可）
   - **Linux**：執行 `./start.sh`
3. **開始看盤**：瀏覽器會自動開啟 `http://localhost:4173`（建議按 **`F11` 全螢幕**，macOS 為 `Control + Command + F`，避免高密度多欄跑版）。免自備數據源、免手動下載歷史資料，即可即時查價、疊加預測區間與管理多市場艙位。

!!! tip "4 模型 AI 預測自動啟動與 10 分鐘自動整理"
    - 若已依 [預測引擎與開倉模型](forecast-engine.md) 建立 4 組虛擬環境，啟動 `server.py` 與開啟頁面時會**自動喚起 QuantGlass 4 模型服務**，就緒後自動對當前標的串流預測（如需停用可加上 `--no-models` 或 `-NoModels`）。
    - 前端每 **10 分鐘**自動刷新跨資產報價條、總經指標、自選股、當前標的日／週 K 線（保留縮放與畫線）及投資組合報價。

!!! tip "自選股重大新聞與新版左側欄"
    - 左側自選股標題列的 **「重大新聞」** 可開啟新聞抽屜，整合 Yahoo Finance 與 Google News RSS，支援跨來源去重、市場／個股／時間篩選、重大事件分類與繁中翻譯；詳見 [自選股重大新聞使用指南](watchlist-news.md)。
    - 配色、K 棒漲跌方向與實體樣式已移至 **「風格與 K 棒」** 頁籤；左側欄改為 30px 圖示列與 222px 浮層抽屜，展開時不再推擠圖表。

---

## 實機畫面

| 總覽終端：K 線 × 預測扇形區間 | 日 K 放大：多指標與開倉價網格 |
| :---: | :---: |
| ![總覽終端與預測上圖](assets/screen-terminal-forecast.png) | ![日 K 放大與指標疊加](assets/screen-kbar-zoom.png) |
| **多市場艙位管理與再平衡試算** | **自選股重大新聞 × 總經深度檢視** |
| ![多市場投資組合管理](assets/screen-portfolio.png) | ![自選股重大新聞抽屜](assets/screen-watchlist-news.png) |

### 自選股重大新聞抽屜

[![自選股重大新聞：跨來源彙整、篩選與繁中翻譯](assets/screen-watchlist-news.png)](watchlist-news.md)

---

## 文件導覽

| 章節 | 說明 |
| :--- | :--- |
| [預測引擎與開倉模型](forecast-engine.md) | QuantGlass Gateway / Worker 架構、4 模型規格、SSE 串流、本地 GBM 蒙地卡羅與斐波那契開倉邏輯 |
| [多市場獨立記帳與再平衡](portfolio-management.md) | 帳本 Schema、跨市場幣別換算、目標權重偏離度、整股再平衡、雙分頁快照時光機與跨年度熱力矩陣 |
| [自選股重大新聞](watchlist-news.md) | Yahoo Finance / Google News 彙整、跨來源去重、市場與重大事件篩選、繁中翻譯、快取及來源降級 |
| [圖表系統與技術指標](charting-and-indicators.md) | Lightweight Charts 雙欄與十字線連動、內建指標與 Pine 風格疊加層（LIQ / SR/VP / SMV / PE / 融資）、繪圖工具與新版外觀設定 |
| [資料來源與 HTTP API 規格](data-sources-and-api.md) | Yahoo Finance / Google News / 美國財政部 / FinMind / FINRA 等資料管線、TTL 快取與完整 REST / SSE API |
| [系統架構與部署指南](architecture.md) | 零依賴後端、子程序生命週期、環境變數優先順序、啟動腳本與目錄結構 |
| [常見問題（FAQ）](faq.md) | 免數據源／免下載歷史資料、Pine Script 與自寫指標、交易所連線、`F11` 全螢幕排版、4 模型來源與 `MU` / `SNDK` 拆股說明 |
| [更新日誌（Changelog）](changelog.md) | 版本演進、功能新增與問題修復紀錄 |

---

> **免責聲明**：本專案僅供市場研究、技術驗證與個人記帳用途，所有預測模型輸出與指標訊號均不構成任何投資建議。
