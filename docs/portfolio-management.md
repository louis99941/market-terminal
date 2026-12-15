# 多市場獨立記帳與再平衡

[← 返回文件首頁](index.md)

獨立記帳模組由前端計算引擎（`site/public/portfolio-engine.js`）、工作區介面（`site/public/portfolio-ui.js`）、紀律守門人引擎（`discipline_gatekeeper.py`）與後端帳本 API（`server.py`）組成，資料獨立儲存於專案根目錄 `portfolio_ledger.json`（格式範例見 `examples/portfolio_ledger.example.json`），不與瀏覽器主圖工作區狀態混用。

---

## 1. 支援市場與計價規則

| 市場代碼 | 交易所 / 範圍 | 計價幣別 | Yahoo 代碼轉換 | 預設最小交易單位 (`marketMinimumShares`) |
| :---: | :--- | :---: | :--- | :---: |
| `TW` | 台灣上市 | `TWD` | `<SYMBOL>.TW` | `1` 股 |
| `TWO` | 台灣上櫃 | `TWD` | `<SYMBOL>.TWO` | `1` 股 |
| `US` | 美國市場 | `USD` | `<SYMBOL>` | `1` 股 |
| `JP` | 日本市場 | `JPY` | `<SYMBOL>.T` | `100` 股 |

- **現金帳戶**：支援 `TWD`、`USD`、`JPY` 三幣別獨立餘額與 `targetCashWeightPct`（現金目標權重）。
- **標的自動識別**：新增持股時透過 `GET /api/portfolio/resolve?symbol=<SYM>&market=<AUTO|TW|TWO|US|JP>` 自動解析市場別、Yahoo 代碼與最新參考價。
- **K 線報價同步與手動覆寫**：總覽頁面透過 `syncQuotesFromKbarCache()` 同步主圖已載入之最新 K 線報價並沿用實際報價時間作為 `asOf`；每筆持股亦支援選填 `manualPriceOverride`（含 `price` 與 `asOf` ISO 日期），超過 1 日未更新的報價將以 `isQuoteStale()` 標記警示（基準時區 `Asia/Taipei`）。

---

## 2. 帳本資料結構 (`portfolio_ledger.json`)

首次啟動若檔案不存在，`server.py` 自動回傳預設空帳本：

```json
{
  "version": 1,
  "updatedAt": null,
  "portfolio": {
    "holdings": [],
    "cash": { "TWD": 0, "USD": 0, "JPY": 0 },
    "targetCashWeightPct": 0,
    "investmentGoal": { "strategy": "", "allocationPrinciples": "", "updatedAt": null }
  },
  "transactions": [],
  "history": [],
  "quoteCache": { "quotes": [], "fx": null, "fetchedAt": null },
  "settings": {
    "gapThresholdPct": 5,
    "marketMinimumShares": { "TW": 1, "TWO": 1, "US": 1, "JP": 100 }
  }
}
```

### 持股欄位 (`holdings[]`)

| 欄位 | 型別 | 說明 |
| :--- | :--- | :--- |
| `id` | `string` | 唯一識別碼 |
| `market` | `string` | `TW` / `TWO` / `US` / `JP` |
| `symbol` | `string` | 標的代碼（大寫正規化） |
| `name` | `string` | 顯示名稱 |
| `averageCost` | `number` | 原幣別平均成本 |
| `quantity` | `number` | 持有股數 |
| `targetWeightPct` | `number` | 目標配置權重（%） |
| `targetPrice` | `number \| null` | 選填目標價（用於計算距目標價空間） |
| `longTermTargetPrice` | `number \| null` | 選填長期合理目標價（供紀律守門人估值對照） |
| `thesis` | `string` | 選填核心持股理由（進場假設，上限 1,000 字元） |
| `invalidationCondition` | `string` | 選填論點失效／出場條件（上限 1,000 字元） |
| `thesisUpdatedAt` | `string \| null` | 持股理由最後更新時間戳 |
| `manualPriceOverride` | `object \| null` | 手動報價覆寫 `{ price, asOf }` |

---

## 3. 估值、匯率換算與再平衡演算法

### 3.1 TWD 基準估值 (`evaluatePortfolio`)

1. 透過 `POST /api/portfolio/quotes` 批次取得持股最新原幣收盤／即時價格與 `USD/TWD`、`JPY/TWD` 即期匯率，並以 `mergeMarketSnapshot()` 合併保留既有有效報價。
2. 計算各持股現值與損益：
   - $\text{原幣現值} = \text{quantity} \times \text{price}$
   - $\text{TWD 現值} = \text{原幣現值} \times \text{fxRate}$
   - $\text{TWD 未實現損益} = (\text{原幣現值} - \text{quantity} \times \text{averageCost}) \times \text{fxRate}$
3. 彙總 `totalStockTwd`、`totalCashTwd`、`totalAssetsTwd`，並計算每檔持股與現金的實際權重（%）。

### 3.2 偏離度與整股再平衡 (`recommendWholeShareTrade`)

- **相對偏離度**（`relativeAllocationGap`）：
  $$\text{gapPct} = \begin{cases} \frac{\text{currentPct} - \text{targetPct}}{\text{targetPct}} \times 100, & \text{targetPct} > 0 \\ 0 \text{ 或 } \infty, & \text{targetPct} = 0 \end{cases}$$
- **整股交易股數**：依原幣金額差異 `differenceNative` 除以市價 `quotePrice` 後，向下取整至市場最小交易單位 `minimumShares` 的整數倍：
  $$\text{shares} = \left\lfloor \frac{\lfloor |\text{differenceNative}| / \text{quotePrice} \rfloor}{\text{minimumShares}} \right\rfloor \times \text{minimumShares}$$
- **警示分級**（`rebalanceAlertLevel`）：
  - `none`：$|\text{gapPct}| < \text{gapThresholdPct}$（預設 `5%`）
  - `actionable`：超過閾值且建議股數 $\ge \text{minimumShares}$（或為現金項目）
  - `caution`：超過閾值但金額不足以買賣 1 個最小交易單位

---

## 4. 四分頁決策工作台與每日淨值快照 (`history[]`)

記帳工作區頂部提供四個分頁切換：**`總覽 Overview`**（5 格 KPI、現金帳戶、持股明細與配置比較／再平衡雷達）、**`交易明細 Transactions`**（逐筆買賣登錄、原因分類與安全沖正）、**`快照與年度 Snapshots · 時光機`** 以及 **`紀律守門人 Gatekeeper`**（組合投資目標與 LLM 審查）：

### 4.1 每日快照資料模型

每次估值完整（所有持股均有報價且所需匯率齊全）時，前端呼叫 `buildDailySnapshot()` 依台北時間日期（`YYYY-MM-DD`）產生當日快照並透過 `upsertDailySnapshot()` 寫入 `history[]`：

- `date`：ISO 日期字串（同日重複更新採覆寫）
- `totalAssetsTwd`：當日總資產（TWD）
- `allocations[]`：各持股（`kind: "holding"`）與各幣別現金（`kind: "cash"`）的 `valueTwd` 與 `weightPct`
- 選填擴充欄位（向下相容既有 3 欄位資料，並由 `server.py` `_sanitize_portfolio_history()` 驗證持久化）：`totalStockTwd`、`totalCashTwd`、`totalCostBasisTwd`、`unrealizedPlTwd`、`fxRates`、`note`（上限 240 字元）

### 4.2 快照走勢圖、時光機與跨年度熱力矩陣

- **資產快照歷史走勢圖**：以個股分色堆疊區域呈現資產組成，支援 `日 (1d) / 週 (1wk) / 月 (1mo)` 粒度聚合與 `1M / 3M / 6M / YTD / 1Y / ALL` 區間篩選，並以黃色虛線標示時光機游標。
- **時光機回放與 `A → B` 雙期比較**：透過時間軸滑桿或快速跳轉（`去年底` / `YTD 起點` / `LIVE 最新`）檢視任意歷史快照 KPI 與雙圓餅配置，亦可 **`釘選基準日 A`** 計算兩個時間點的資產、現金與各標的權重差額。
- **跨年度月變化熱力矩陣**：單表彙整各年度 `1月~12月` 月度總資產變化率熱力格及 `期初 / 期末 / 年變化 / 現金比`（採純總資產變化口徑），點擊任一月份格立即定位時光機至該月底快照。
- **手動補登與刪除**：支援透過 **`+ 手動補登快照`** 表單補寫歷史日期的股票／現金／成本／備註（`createManualSnapshot`），並可於下方分頁紀錄表執行定位、設為基準 A 或刪除（`deleteDailySnapshot`）。

前端同時於 `localStorage` 保留本地備份，並透過 `POST /api/portfolio` 同步持久化至 `portfolio_ledger.json`。

---

## 5. 交易明細帳務與安全沖正 (`transactions[]`)

投資組合採用頂層 `transactions[]` 陣列作為帳務核心流水帳，集中記錄各市場買賣行為、操作原因與已實現損益，並與持倉成本及多幣別現金帳戶連動更新。

### 5.1 資料結構與欄位定義

每筆交易紀錄包含以下欄位（由 `portfolio-engine.js` 與 `server.py` `_sanitize_portfolio_transactions()` 嚴格校驗）：

| 欄位名稱 | 型別 / 允許值 | 說明 |
| :--- | :--- | :--- |
| `id` | `string` | 交易唯一識別碼（格式 `tx_YYYYMMDDTHHMMSSZ_xxxxxx`），供編輯、刪除、沖正參照與 Gatekeeper 聚焦分析使用 |
| `market` | `string` | 市場別識別（`TW` / `TWO` / `US` / `JP`），決定計價幣別與最小交易單位規則 |
| `symbol` | `string` | 標的代碼 |
| `side` | `'buy' \| 'sell'` | 買賣方向：買進（`buy`）或賣出（`sell`） |
| `tradeDate` | `string` | 交易日期（ISO 日期格式），用於排序與日 K 線時間對齊 |
| `quantity` | `number` | 交易數量，寫入與編輯時強制通過市場最小交易單位（lot-enforced）規則驗證 |
| `price` | `number` | 成交單價（以該市場原幣別計價） |
| `reasonCat` | `enum` | 交易動機分類，限定為 7 種標準枚舉值（詳見下表） |
| `note` | `string` | 使用者補充之交易備註與當下情境說明 |
| `realizedPl` | `number \| null` | 原幣別已實現損益（買進為 `null`，賣出及對應沖正結算時為有限數值） |
| `realizedPlTwd` | `number \| null` | 換算為新台幣（`TWD`）之已實現損益 |
| `isReversal` | `boolean` | 標記此筆紀錄是否為安全沖正分錄 |
| `reversalOf` | `string \| null` | 當 `isReversal` 為 `true` 時，指向被沖正之原始交易 `id` |

#### 交易動機分類 (`reasonCat`)

| 枚舉值 | UI 標籤 | 說明 |
| :--- | :--- | :--- |
| `open_position` | 建立部位 | 初次建倉買進 |
| `add_position` | 加碼 | 既有持倉加碼 |
| `reduce_position` | 減碼 | 部分減碼或調節部位權重 |
| `take_profit` | 停利 | 達標停利出場 |
| `stop_loss` | 停損 | 觸及停損條件認賠出場 |
| `recurring_buy` | 定期定額 | 定期定額或紀律性分批買進 |
| `other` | 其他 | 其他交易原因（建議搭配 `note` 說明） |

### 5.2 帳務連動、原位編輯與安全會計沖正

- **持倉成本與多幣別現金自動同步**：新增、編輯、刪除或沖正任一筆 `transactions[]` 紀錄時，系統自動重算對應標的之持有股數與平均成本，並同步更新 `TWD` / `USD` / `JPY` 現金帳戶餘額（含現金不足與超賣防呆校驗）。
- **原位編輯與刪除**：可直接修正未沖正交易的欄位或刪除誤建紀錄，完成後自動重算相關持倉與現金。
- **安全會計沖正（Safe Accounting Reversal）**：針對已入帳且需保留歷史稽核軌跡的交易，可執行沖正產生反向對沖分錄（`isReversal: true`、`reversalOf` 指向原交易 `id`），在保留原始紀錄的前提下抵銷其對股數、成本、已實現損益與現金的影響；已存在沖正列的原交易會禁止再編輯。
- **篩選與排序**：支援依 **標的**、**類型**（買／賣）、**原因分類** 與 **期間** 篩選，以及依 **交易日期** 或 **更動日期** 排序。

---

## 6. 投資目標與 LLM 紀律守門人 (Discipline Gatekeeper v3)

紀律守門人（`discipline_gatekeeper.py`，`GATEKEEPER_SCHEMA_VERSION = "v3"`）定位為冷靜支援型的**投資目標與籌碼餘裕副駕駛（Co-pilot）**：結合組合投資方針、即時計算的現金與籌碼餘裕快照、單一持倉論點與客觀市場／財報數據，協助投資人對齊目標配置、盤點調整餘裕與優先處理事項，並檢視最新財報與原持股假設之間的落差。

### 6.1 投資目標、低摩擦記帳與盤點範圍

- **組合投資目標 (`portfolio.investmentGoal`)**：記錄 `strategy`（投資目標與核心紀律，上限 4,000 字元）與 `allocationPrinciples`（目標配置／標的原則，上限 4,000 字元）；此欄位為選填，未填寫時僅顯示溫和選填提示，仍會依目前目標權重、現金水位與部位餘裕整理建議。
- **低摩擦記帳原則**：留白或預設的交易原因（`reasonCat = "other"`／空白 `note`）與空白持股假設皆視為正常低摩擦記帳，系統不扣分也不責備（`extract_missing_thesis_flags()` 不將空白備註列為缺漏）。
- **共用側邊欄 BYOK 設定**：紀律守門人直接複用左側欄 **`LLM 設定`** 分頁（`#btnSidebarLlm`），不另存獨立金鑰。
- **三種盤點範圍（Scopes）**：

| Scope | 盤點對象與邊界 |
| :--- | :--- |
| `instrument` | 針對單一指定標的（含已清倉標的）之目標對齊、持股論點、交易紀錄與市場／財報資料進行盤點 |
| `focusTxId` | 鎖定單筆特定交易（依 `transactions[].id`），以該筆交易為核心並結合標的與整體籌碼餘裕脈絡檢視 |
| `all` | 全標的彙總盤點：單次 LLM 呼叫打包最多 **25 檔**有效持股（`quantity > 0`，排除已清倉部位）與去重後的自選股清單 |

### 6.2 籌碼餘裕引擎、上下文對齊與兩段式副駕駛報告

- **全組合籌碼與調整餘裕計算 (`compute_portfolio_headroom`)**：依最新市價／覆寫價／快取價與匯率計算 `portfolioHeadroom` 快照（並透過 `_portfolio_headroom_digest()` 納入快取鍵摘要確保變動即時失效快取），涵蓋各幣別現金緩衝與 `targetCashWeightPct` 偏離、`deployableExcessCashTwd`（可部署超額現金）、`unallocatedTargetWeightPct`（未配置目標空間）、`withinToleranceCount`（容忍區間內檔數），以及依 `gapThresholdPct` 與各市場最小交易單位 `marketMinimumShares`（`TW/TWO/US: 1`、`JP: 100`）試算之 `overweightTrimChips`（含 `unrealizedPlPct` 獲利緩衝與 `trimmableWholeShares`）與 `underweightAddRoom`（`addableWholeShares`）。Demo Mode 呼叫時亦透過 `demoLedger` 傳入 `quoteCache` 與 `settings`。
- **交易與 K 線對齊**：後端最多取用 **30 筆**交易（優先保留聚焦交易 `focusTxId`），依 `tradeDate` 對齊日 K 線，並組裝 `MA20` / `MA60` 偏離、52 週區間位階、費波那契開倉價、總經情緒快照、融資餘額，以及快取財報摘要／Reverse DCF 結果。
- **QuantGlass 離線不替代原則**：當 QuantGlass 4 模型在線時納入 AI 預測；**若服務離線則嚴格省略該區塊，絕不以本地蒙地卡羅（MC）模擬替代**。
- **兩段式副駕駛報告（無勝負判決標籤）**：LLM 依合約輸出 `goalAndHeadroomPriorities` 與 `fundamentalsAndThesisCheck`，後端 `parse_gatekeeper_response()` 同時相容新舊鍵名並正規化回向後相容 API 欄位（`disciplineAndFlaws`、`financialsVsThesisGap`），於介面呈現為以下兩大客觀區塊（沖正分錄僅視為帳務更正，不列為操作缺失）：
  1. **`目標對齊、手頭籌碼餘裕與優先建議`**（`disciplineAndFlaws`）：對齊 `investmentGoal` 與目標權重、盤點現金緩衝與超配／低配可調股數，並整理 1–2 項優先處理建議。
  2. **`基本面估值與持股假設檢視`**（`financialsVsThesisGap`）：對照最新財報、Reverse DCF、估值位階與 QuantGlass 預測（僅在線時）與原持股假設／失效條件。
- **SSE 串流與行程記憶體快取**：支援同步 `POST /api/portfolio/gatekeeper/review` 與串流 `POST /api/portfolio/gatekeeper/review/stream`（推播 `progress`、`heartbeat` 與 `result` 事件）；報告僅保存於處理序記憶體快取（`MAX_GATEKEEPER_CACHE_ENTRIES = 128`），絕不寫入磁碟。
