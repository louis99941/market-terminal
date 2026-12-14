/**
 * Portfolio Accounting & Valuation Engine (Independent Ledger)
 * Rebuilt in vanilla JS for the Investment Decision Terminal.
 */
(function (global) {
  'use strict';

  const MARKETS = ['TW', 'TWO', 'US', 'JP'];
  const CURRENCIES = ['TWD', 'USD', 'JPY'];
  const MARKET_CURRENCY_MAP = {
    TW: 'TWD',
    TWO: 'TWD',
    US: 'USD',
    JP: 'JPY',
  };
  const DEFAULT_MARKET_MINIMUM_SHARES = {
    TW: 1,
    TWO: 1,
    US: 1,
    JP: 100,
  };
  const TX_REASON_CATS = ['open_position', 'add_position', 'reduce_position', 'take_profit', 'stop_loss', 'recurring_buy', 'other'];
  const GATEKEEPER_VERDICTS = ['aligned', 'minor_deviation', 'severe_flaw'];
  const GK_ALL_KEY = '__ALL__';
  const PORTFOLIO_GOAL_MAX_LEN = 4000;
  const HOLDING_THESIS_MAX_LEN = 1000;
  function round2(x) { return Math.round(Number(x) * 100) / 100; }
  const ALLOCATION_PALETTE = [
    '#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899',
    '#06b6d4', '#6366f1', '#14b8a6', '#f97316', '#a855f7',
    '#84cc16', '#d946ef', '#0ea5e9', '#f43f5e', '#eab308',
  ];
  const CASH_COLOR = '#64748b';
  const UNALLOCATED_COLOR = '#475569';

  function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  function validNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
  }

  function positive(value) {
    return validNumber(value) && value > 0;
  }

  function quoteKey(market, symbol) {
    return `${String(market || '').trim().toUpperCase()}:${String(symbol || '').trim().toUpperCase()}`;
  }

  function toYahooSymbol(market, symbol) {
    const sym = String(symbol || '').trim().toUpperCase();
    if (!sym) return '';
    if (market === 'TW') return sym.endsWith('.TW') ? sym : `${sym}.TW`;
    if (market === 'TWO') return sym.endsWith('.TWO') ? sym : `${sym}.TWO`;
    if (market === 'JP') return sym.endsWith('.T') ? sym : `${sym}.T`;
    return sym;
  }

  function isValidIsoDate(asOf) {
    if (typeof asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return false;
    const date = new Date(`${asOf}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === asOf;
  }

  function isValidIsoTimestamp(value) {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (trimmed.length < 1 || trimmed.length > 64) return false;
    if (!/^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}/.test(trimmed)) return false;
    return Number.isFinite(Date.parse(trimmed));
  }

  function trimCappedString(value, maxLen) {
    return typeof value === 'string' ? value.trim().slice(0, maxLen) : '';
  }

  function normalizeInvestmentGoal(raw) {
    const src = isRecord(raw) ? raw : {};
    const updatedAt = isValidIsoTimestamp(src.updatedAt) ? src.updatedAt.trim() : null;
    return {
      strategy: trimCappedString(src.strategy, PORTFOLIO_GOAL_MAX_LEN),
      allocationPrinciples: trimCappedString(src.allocationPrinciples, PORTFOLIO_GOAL_MAX_LEN),
      updatedAt,
    };
  }

  function normalizeHoldingThesis(rawHolding) {
    const src = isRecord(rawHolding) ? rawHolding : {};
    const thesisUpdatedAt = isValidIsoTimestamp(src.thesisUpdatedAt) ? src.thesisUpdatedAt.trim() : null;
    return {
      thesis: trimCappedString(src.thesis, HOLDING_THESIS_MAX_LEN),
      invalidationCondition: trimCappedString(src.invalidationCondition, HOLDING_THESIS_MAX_LEN),
      thesisUpdatedAt,
    };
  }

  function taipeiDate(now) {
    const d = now instanceof Date ? now : new Date();
    return d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
  }

  function isQuoteStale(asOf, todayStr) {
    if (!isValidIsoDate(asOf)) return true;
    const ref = isValidIsoDate(todayStr) ? todayStr : taipeiDate();
    const a = Date.parse(`${asOf}T00:00:00Z`);
    const b = Date.parse(`${ref}T00:00:00Z`);
    return b - a > 86400 * 1000;
  }

  function createManualQuote(market, symbol, price, asOf) {
    const m = String(market || '').trim().toUpperCase();
    const sym = String(symbol || '').trim().toUpperCase();
    if (!MARKETS.includes(m) || !sym || !positive(price) || !isValidIsoDate(asOf)) return null;
    return {
      market: m,
      symbol: sym,
      currency: MARKET_CURRENCY_MAP[m],
      price: Number(price),
      asOf,
      source: '手動輸入',
    };
  }

  function mergeMarketSnapshot(prevSnapshot, freshSnapshot) {
    const prevQuotes = Array.isArray(prevSnapshot && prevSnapshot.quotes) ? prevSnapshot.quotes : [];
    const freshQuotes = Array.isArray(freshSnapshot && freshSnapshot.quotes) ? freshSnapshot.quotes : [];
    const quoteMap = new Map();

    for (const q of prevQuotes) {
      if (isRecord(q) && MARKETS.includes(q.market) && typeof q.symbol === 'string' && q.symbol.trim() && positive(q.price)) {
        quoteMap.set(quoteKey(q.market, q.symbol), {
          ...q,
          symbol: q.symbol.trim().toUpperCase(),
          currency: MARKET_CURRENCY_MAP[q.market],
        });
      }
    }
    for (const q of freshQuotes) {
      if (isRecord(q) && MARKETS.includes(q.market) && typeof q.symbol === 'string' && q.symbol.trim() && positive(q.price)) {
        quoteMap.set(quoteKey(q.market, q.symbol), {
          ...q,
          symbol: q.symbol.trim().toUpperCase(),
          currency: MARKET_CURRENCY_MAP[q.market],
        });
      }
    }

    const prevFx = isRecord(prevSnapshot && prevSnapshot.fx) ? prevSnapshot.fx : null;
    const freshFx = isRecord(freshSnapshot && freshSnapshot.fx) ? freshSnapshot.fx : null;
    const mergedRates = { TWD: 1 };
    let fxAsOf = (freshFx && isValidIsoDate(freshFx.asOf) ? freshFx.asOf : null) ||
                 (prevFx && isValidIsoDate(prevFx.asOf) ? prevFx.asOf : '') || '';
    let fxSource = (freshFx && typeof freshFx.source === 'string' && freshFx.source) ||
                   (prevFx && typeof prevFx.source === 'string' && prevFx.source) || '';

    for (const c of ['USD', 'JPY']) {
      const freshRate = freshFx && isRecord(freshFx.rates) ? freshFx.rates[c] : undefined;
      const prevRate = prevFx && isRecord(prevFx.rates) ? prevFx.rates[c] : undefined;
      if (positive(freshRate)) {
        mergedRates[c] = freshRate;
      } else if (positive(prevRate)) {
        mergedRates[c] = prevRate;
      }
    }

    const hasForeignFx = positive(mergedRates.USD) || positive(mergedRates.JPY);
    const fx = hasForeignFx ? { base: 'TWD', rates: mergedRates, asOf: fxAsOf, source: fxSource } : null;
    const errors = Array.isArray(freshSnapshot && freshSnapshot.errors) ? freshSnapshot.errors : [];

    return {
      quotes: Array.from(quoteMap.values()),
      fx,
      errors,
    };
  }

  function validatePortfolioDocument(input) {
    if (!isRecord(input)) return ['投資組合資料格式錯誤'];
    const errors = [];
    if (!Array.isArray(input.holdings)) errors.push('持股資料必須是清單');
    if (!isRecord(input.cash)) errors.push('現金資料格式錯誤');
    if (isRecord(input.cash)) {
      for (const currency of CURRENCIES) {
        const amount = input.cash[currency];
        if (!validNumber(amount) || amount < 0) {
          errors.push(`${currency} 現金必須是大於或等於零的有限數字`);
        }
      }
    }
    if (
      input.targetCashWeightPct !== undefined &&
      (!validNumber(input.targetCashWeightPct) || input.targetCashWeightPct < 0 || input.targetCashWeightPct > 100)
    ) {
      errors.push('現金目標比例必須介於 0% 到 100%');
    }
    if (input.investmentGoal !== undefined && input.investmentGoal !== null) {
      if (!isRecord(input.investmentGoal)) {
        errors.push('全組合投資目標格式錯誤');
      } else {
        for (const field of ['strategy', 'allocationPrinciples']) {
          const v = input.investmentGoal[field];
          if (v !== undefined && v !== null && (typeof v !== 'string' || v.trim().length > PORTFOLIO_GOAL_MAX_LEN)) {
            errors.push(`投資目標 ${field} 格式錯誤或超過 ${PORTFOLIO_GOAL_MAX_LEN} 字`);
          }
        }
        const goalUpdatedAt = input.investmentGoal.updatedAt;
        if (goalUpdatedAt !== undefined && goalUpdatedAt !== null && goalUpdatedAt !== '' && !isValidIsoTimestamp(goalUpdatedAt)) {
          errors.push('投資目標更新時間格式錯誤');
        }
      }
    }
    if (!Array.isArray(input.holdings)) return errors;

    let targetTotal = 0;
    const seen = new Set();
    input.holdings.forEach((entry, i) => {
      if (!isRecord(entry)) {
        errors.push(`第 ${i + 1} 項持股格式錯誤`);
        return;
      }
      const market = entry.market;
      const symbol = entry.symbol;
      if (typeof market !== 'string' || !MARKETS.includes(market)) {
        errors.push(`第 ${i + 1} 項市場代碼無效`);
      }
      if (typeof symbol !== 'string' || !symbol.trim()) {
        errors.push(`第 ${i + 1} 項股票代碼不可空白`);
      }
      if (entry.name !== undefined && typeof entry.name !== 'string') {
        errors.push(`第 ${i + 1} 項名稱格式錯誤`);
      }
      for (const [field, label] of [['thesis', '持股理由'], ['invalidationCondition', '失效條件']]) {
        const v = entry[field];
        if (v !== undefined && v !== null && (typeof v !== 'string' || v.trim().length > HOLDING_THESIS_MAX_LEN)) {
          errors.push(`第 ${i + 1} 項${label}格式錯誤或超過 ${HOLDING_THESIS_MAX_LEN} 字`);
        }
      }
      if (entry.thesisUpdatedAt !== undefined && entry.thesisUpdatedAt !== null && entry.thesisUpdatedAt !== '' && !isValidIsoTimestamp(entry.thesisUpdatedAt)) {
        errors.push(`第 ${i + 1} 項持股理由更新時間格式錯誤`);
      }
      if (entry.manualPriceOverride !== undefined && entry.manualPriceOverride !== null) {
        const q = entry.manualPriceOverride;
        if (
          !isRecord(q) ||
          q.market !== market ||
          typeof symbol !== 'string' ||
          q.symbol !== symbol.trim().toUpperCase() ||
          !positive(q.price) ||
          !isValidIsoDate(q.asOf) ||
          q.currency !== MARKET_CURRENCY_MAP[market] ||
          q.source !== '手動輸入'
        ) {
          errors.push(`第 ${i + 1} 項手動市價資料無效`);
        }
      }
      for (const field of ['averageCost', 'quantity', 'targetWeightPct']) {
        if (!validNumber(entry[field])) {
          errors.push(`第 ${i + 1} 項 ${field} 必須是有限數字`);
        }
      }
      if (entry.longTermTargetPrice !== undefined && entry.longTermTargetPrice !== null && !positive(entry.longTermTargetPrice)) {
        errors.push(`第 ${i + 1} 項長期目標價必須大於零`);
      }
      if (validNumber(entry.averageCost) && entry.averageCost < 0) {
        errors.push(`第 ${i + 1} 項平均成本不可為負數`);
      }
      if (validNumber(entry.quantity) && entry.quantity < 0) {
        errors.push(`第 ${i + 1} 項股數不可為負數`);
      }
      if (validNumber(entry.targetWeightPct)) {
        if (entry.targetWeightPct < 0 || entry.targetWeightPct > 100) {
          errors.push(`第 ${i + 1} 項目標比例必須介於 0% 到 100%`);
        } else {
          targetTotal += entry.targetWeightPct;
        }
      }
      if (typeof market === 'string' && typeof symbol === 'string' && symbol.trim()) {
        const key = `${market}:${symbol.trim().toUpperCase()}`;
        if (seen.has(key)) errors.push(`標的重複：${key}`);
        seen.add(key);
      }
    });

    targetTotal += validNumber(input.targetCashWeightPct) ? input.targetCashWeightPct : 0;
    if (targetTotal > 100 + 1e-9) {
      errors.push('股票與現金目標比例合計不可超過 100%');
    }
    return errors;
  }

  function evaluatePortfolio(doc, snapshot) {
    const safeDoc = doc || { holdings: [], cash: { TWD: 0, USD: 0, JPY: 0 }, targetCashWeightPct: 0 };
    const safeSnap = snapshot || { quotes: [], fx: null, errors: [] };
    const missing = [];
    const requiredFx = new Set();

    if ((safeDoc.cash && safeDoc.cash.USD) > 0) requiredFx.add('USD');
    if ((safeDoc.cash && safeDoc.cash.JPY) > 0) requiredFx.add('JPY');
    for (const holding of safeDoc.holdings || []) {
      if (holding.quantity > 0) {
        const currency = MARKET_CURRENCY_MAP[holding.market];
        if (currency && currency !== 'TWD') requiredFx.add(currency);
      }
    }

    const fx = { TWD: 1, USD: undefined, JPY: undefined };
    for (const currency of ['USD', 'JPY']) {
      const rate = safeSnap.fx && safeSnap.fx.rates ? safeSnap.fx.rates[currency] : undefined;
      if (positive(rate)) fx[currency] = rate;
    }
    for (const currency of requiredFx) {
      if (!fx[currency]) {
        missing.push({ type: 'fx', key: currency, message: `缺少 ${currency} 兌新台幣匯率` });
      }
    }

    const quoteList = Array.isArray(safeSnap.quotes) ? safeSnap.quotes : [];
    const rows = (safeDoc.holdings || []).map((instrument) => {
      const currency = MARKET_CURRENCY_MAP[instrument.market];
      const normSym = String(instrument.symbol || '').trim().toUpperCase();
      const quote =
        instrument.manualPriceOverride ||
        quoteList.find((q) => q.market === instrument.market && String(q.symbol || '').trim().toUpperCase() === normSym);
      const hasQuote = positive(quote && quote.price);
      const rate = fx[currency];

      if (instrument.quantity > 0 && !hasQuote) {
        missing.push({
          type: 'quote',
          key: `${instrument.market}:${normSym}`,
          message: `缺少 ${normSym} 行情`,
        });
      }

      const currentValueTwd =
        instrument.quantity === 0 ? 0 : hasQuote && rate ? instrument.quantity * quote.price * rate : undefined;
      const unrealizedPlTwd =
        instrument.quantity === 0 ? 0 : hasQuote && rate ? (quote.price - instrument.averageCost) * instrument.quantity * rate : undefined;
      const cost = instrument.quantity * instrument.averageCost;

      return {
        instrument,
        currency,
        fxRateTwd: rate,
        quote: hasQuote ? quote : undefined,
        currentValueTwd,
        unrealizedPlTwd,
        unrealizedPlNative:
          instrument.quantity === 0 ? 0 : hasQuote && rate ? (quote.price - instrument.averageCost) * instrument.quantity : undefined,
        unrealizedPlPct:
          instrument.quantity === 0 ? 0 : hasQuote && cost > 0 ? (((quote.price - instrument.averageCost) * instrument.quantity) / cost) * 100 : undefined,
      };
    });

    let cashTwd = safeDoc.cash && validNumber(safeDoc.cash.TWD) ? safeDoc.cash.TWD : 0;
    for (const currency of ['USD', 'JPY']) {
      const bal = safeDoc.cash ? safeDoc.cash[currency] : 0;
      if (bal > 0) {
        cashTwd = cashTwd !== undefined && fx[currency] ? cashTwd + bal * fx[currency] : undefined;
      }
    }

    const complete = missing.length === 0;
    const cashTargetWeightPct = safeDoc.targetCashWeightPct ?? 0;
    const totalStockTwd = complete ? rows.reduce((sum, row) => sum + (row.currentValueTwd ?? 0), 0) : undefined;
    const totalCashTwd = complete ? cashTwd : undefined;
    const totalAssetsTwd =
      complete && totalStockTwd !== undefined && totalCashTwd !== undefined ? totalStockTwd + totalCashTwd : undefined;

    const costInputsValid = (safeDoc.holdings || []).every((holding) => {
      const currency = MARKET_CURRENCY_MAP[holding.market];
      return (
        currency !== undefined &&
        validNumber(holding.averageCost) &&
        holding.averageCost >= 0 &&
        validNumber(holding.quantity) &&
        holding.quantity >= 0 &&
        (holding.quantity === 0 || (fx[currency] !== undefined && Number.isFinite(fx[currency])))
      );
    });
    const costBasisValue = costInputsValid
      ? (safeDoc.holdings || []).reduce((sum, holding) => {
          const currency = MARKET_CURRENCY_MAP[holding.market];
          const rate = fx[currency] ?? 1;
          return sum + holding.averageCost * holding.quantity * rate;
        }, 0)
      : undefined;
    const totalCostBasisTwd = costBasisValue !== undefined && Number.isFinite(costBasisValue) ? costBasisValue : undefined;
    const totalUnrealizedPlTwd =
      complete && totalStockTwd !== undefined && totalCostBasisTwd !== undefined
        ? totalStockTwd - totalCostBasisTwd
        : undefined;

    if (complete && totalAssetsTwd !== undefined) {
      for (const row of rows) {
        const value = row.currentValueTwd ?? 0;
        row.currentWeightPct = totalAssetsTwd > 0 ? (value / totalAssetsTwd) * 100 : undefined;
        row.targetAmountTwd = (totalAssetsTwd * row.instrument.targetWeightPct) / 100;
        row.differenceTwd = value - row.targetAmountTwd;
        row.differenceNative =
          row.fxRateTwd !== undefined && row.fxRateTwd > 0 ? row.differenceTwd / row.fxRateTwd : undefined;
      }
    }

    return {
      complete,
      missing,
      holdings: rows,
      cashTargetWeightPct,
      totalStockTwd,
      totalCashTwd,
      totalAssetsTwd,
      totalCostBasisTwd,
      totalUnrealizedPlTwd,
      cashTargetAmountTwd:
        complete && totalAssetsTwd !== undefined ? (totalAssetsTwd * cashTargetWeightPct) / 100 : undefined,
      cashDifferenceTwd:
        complete && totalAssetsTwd !== undefined && totalCashTwd !== undefined
          ? totalCashTwd - (totalAssetsTwd * cashTargetWeightPct) / 100
          : undefined,
    };
  }

  function recommendWholeShareTrade(differenceNative, quotePrice, minimumShares) {
    const minSh = minimumShares === undefined ? 1 : minimumShares;
    if (
      differenceNative === undefined ||
      !Number.isFinite(differenceNative) ||
      quotePrice === undefined ||
      !Number.isFinite(quotePrice) ||
      quotePrice <= 0 ||
      !Number.isInteger(minSh) ||
      minSh < 1
    ) {
      return null;
    }
    if (differenceNative === 0) return { side: 'none', shares: 0 };
    const side = differenceNative > 0 ? 'sell' : 'buy';
    const rawShares = Math.floor(Math.abs(differenceNative) / quotePrice);
    const shares = Math.floor(rawShares / minSh) * minSh;
    return { side, shares };
  }

  function relativeAllocationGap(currentPct, targetPct) {
    if (
      currentPct === undefined ||
      targetPct === undefined ||
      !Number.isFinite(currentPct) ||
      !Number.isFinite(targetPct)
    ) {
      return undefined;
    }
    return targetPct === 0 ? (currentPct === 0 ? 0 : Infinity) : ((currentPct - targetPct) / targetPct) * 100;
  }

  function rebalanceAlertLevel(gapPct, thresholdPct, shares, minimumShares, isCash) {
    if (gapPct === undefined || Number.isNaN(gapPct) || Math.abs(gapPct) < thresholdPct) return 'none';
    if (isCash) return 'actionable';
    if (shares === undefined || !Number.isInteger(minimumShares) || minimumShares < 1) return 'caution';
    return shares >= minimumShares ? 'actionable' : 'caution';
  }

  function targetPriceGapPct(currentPrice, targetPrice) {
    if (!positive(currentPrice) || !positive(targetPrice)) return null;
    return (targetPrice / currentPrice - 1) * 100;
  }

  function targetPriceGapFromCostPct(averageCost, targetPrice) {
    if (!positive(averageCost) || !positive(targetPrice)) return null;
    return (targetPrice / averageCost - 1) * 100;
  }

  function scaleAllocationPercent(percent) {
    const value = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
    const cutoff = 15;
    const expandedWidth = 70;
    return value <= cutoff
      ? (value / cutoff) * expandedWidth
      : expandedWidth + ((value - cutoff) / (100 - cutoff)) * (100 - expandedWidth);
  }

  function isDailySnapshot(value) {
    if (!isRecord(value)) return false;
    if (!isValidIsoDate(value.date) || !validNumber(value.totalAssetsTwd) || value.totalAssetsTwd < 0 || !Array.isArray(value.allocations)) {
      return false;
    }
    for (const numField of ['totalStockTwd', 'totalCashTwd', 'totalCostBasisTwd']) {
      if (value[numField] !== undefined && (!validNumber(value[numField]) || value[numField] < 0)) return false;
    }
    if (value.unrealizedPlTwd !== undefined && !validNumber(value.unrealizedPlTwd)) return false;
    if (value.note !== undefined && (typeof value.note !== 'string' || value.note.length > 240)) return false;
    if (value.fxRates !== undefined) {
      if (!isRecord(value.fxRates)) return false;
      for (const cur of Object.keys(value.fxRates)) {
        if (!CURRENCIES.includes(cur) || !positive(value.fxRates[cur])) return false;
      }
    }
    return value.allocations.every(
      (item) =>
        isRecord(item) &&
        typeof item.key === 'string' &&
        item.key.length <= 180 &&
        typeof item.label === 'string' &&
        item.label.length <= 120 &&
        (item.kind === 'holding' || item.kind === 'cash') &&
        validNumber(item.valueTwd) &&
        item.valueTwd >= 0 &&
        validNumber(item.weightPct) &&
        item.weightPct >= 0
    );
  }

  function buildDailySnapshot(valuation, date, cash, fxRates, note) {
    const total = valuation && valuation.totalAssetsTwd;
    if (!valuation || !valuation.complete || total === undefined || !Number.isFinite(total) || total < 0 || !isValidIsoDate(date)) {
      return null;
    }
    const allocations = (valuation.holdings || []).map(({ instrument, currentValueTwd }) => ({
      key: `holding:${instrument.market}:${String(instrument.symbol || '').trim().toUpperCase()}`,
      label: instrument.name || instrument.symbol,
      kind: 'holding',
      valueTwd: currentValueTwd ?? 0,
      weightPct: total > 0 ? ((currentValueTwd ?? 0) / total) * 100 : 0,
    }));

    if (cash && valuation.totalCashTwd !== undefined) {
      for (const currency of CURRENCIES) {
        const rate = currency === 'TWD' ? 1 : fxRates && fxRates[currency];
        if (cash[currency] > 0 && (!Number.isFinite(rate) || !rate)) return null;
        if (!cash[currency]) continue;
        const valueTwd = cash[currency] * (rate || 1);
        allocations.push({
          key: `cash:${currency}`,
          label: `${currency} 現金`,
          kind: 'cash',
          valueTwd,
          weightPct: total > 0 ? (valueTwd / total) * 100 : 0,
        });
      }
    } else if (valuation.totalCashTwd !== undefined) {
      allocations.push({
        key: 'cash:all',
        label: '現金',
        kind: 'cash',
        valueTwd: valuation.totalCashTwd,
        weightPct: total > 0 ? (valuation.totalCashTwd / total) * 100 : 0,
      });
    }

    if (allocations.some((item) => !Number.isFinite(item.valueTwd) || item.valueTwd < 0 || !Number.isFinite(item.weightPct))) {
      return null;
    }

    const snap = { date, totalAssetsTwd: total, allocations };
    if (validNumber(valuation.totalStockTwd) && valuation.totalStockTwd >= 0) {
      snap.totalStockTwd = valuation.totalStockTwd;
    }
    if (validNumber(valuation.totalCashTwd) && valuation.totalCashTwd >= 0) {
      snap.totalCashTwd = valuation.totalCashTwd;
    }
    if (validNumber(valuation.totalCostBasisTwd) && valuation.totalCostBasisTwd >= 0) {
      snap.totalCostBasisTwd = valuation.totalCostBasisTwd;
    }
    if (validNumber(valuation.totalUnrealizedPlTwd)) {
      snap.unrealizedPlTwd = valuation.totalUnrealizedPlTwd;
    }
    if (isRecord(fxRates)) {
      const cleanFx = {};
      for (const cur of CURRENCIES) {
        if (positive(fxRates[cur])) cleanFx[cur] = fxRates[cur];
      }
      if (Object.keys(cleanFx).length) snap.fxRates = cleanFx;
    }
    if (typeof note === 'string' && note.trim()) {
      snap.note = note.trim().slice(0, 240);
    }
    return snap;
  }

  function upsertDailySnapshot(history, next) {
    const byDate = new Map();
    for (const snapshot of Array.isArray(history) ? history : []) {
      if (isDailySnapshot(snapshot)) byDate.set(snapshot.date, snapshot);
    }
    if (isDailySnapshot(next)) byDate.set(next.date, next);
    return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
  }

  function parseDailyHistory(value) {
    if (!Array.isArray(value)) return [];
    return value.filter(isDailySnapshot).reduce((acc, row) => upsertDailySnapshot(acc, row), []);
  }

  function createTransactionId(now) {
    const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const p = (n, w) => String(n).padStart(w, '0');
    const stamp = `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1, 2)}${p(d.getUTCDate(), 2)}T${p(d.getUTCHours(), 2)}${p(d.getUTCMinutes(), 2)}${p(d.getUTCSeconds(), 2)}Z`;
    let rand = '';
    const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
    try {
      const buf = new Uint32Array(1);
      const cr = globalThis.crypto && globalThis.crypto.getRandomValues ? globalThis.crypto : (typeof crypto !== 'undefined' ? crypto : null);
      if (cr) { cr.getRandomValues(buf); let n = buf[0]; for (let i = 0; i < 6; i += 1) { rand += alphabet[n % 36]; n = Math.floor(n / 36) + (i === 5 ? buf[0] % 36 : 0); } }
    } catch (e) { rand = ''; }
    if (rand.length < 6) { let n = Math.floor(Math.random() * 2176782336); rand = ''; for (let i = 0; i < 6; i += 1) { rand += alphabet[n % 36]; n = Math.floor(n / 36); } }
    return `tx_${stamp}_${rand.slice(0, 6)}`;
  }

  function isValidTransaction(row) {
    if (!isRecord(row)) return false;
    if (typeof row.id !== 'string' || !row.id.trim()) return false;
    if (!isValidIsoDate(row.date)) return false;
    if (!MARKETS.includes(row.market)) return false;
    if (typeof row.symbol !== 'string' || !row.symbol.trim() || row.symbol.trim().length > 32) return false;
    if (typeof row.name !== 'string' || row.name.length > 120) return false;
    if (row.side !== 'buy' && row.side !== 'sell') return false;
    if (!positive(row.quantity) || !positive(row.price)) return false;
    if (!positive(row.amount) || Math.abs(round2(row.quantity * row.price) - row.amount) > 0.01) return false;
    if (row.currency !== MARKET_CURRENCY_MAP[row.market]) return false;
    if (!TX_REASON_CATS.includes(row.reasonCat)) return false;
    if (row.note !== undefined && row.note !== null && typeof row.note !== 'string') return false;
    if (typeof row.note === 'string' && row.note.length > 240) return false;
    const plFinite = validNumber(row.realizedPl) && validNumber(row.realizedPlTwd);
    const plNull = (row.realizedPl === null || row.realizedPl === undefined) && (row.realizedPlTwd === null || row.realizedPlTwd === undefined);
    if (!plFinite && !plNull) return false;
    if (!row.reversalOf) { if (row.side === 'sell' && !plFinite) return false; if (row.side === 'buy' && !plNull) return false; }
    if (row.reversalOf !== null && row.reversalOf !== undefined && typeof row.reversalOf !== 'string') return false;
    if (row.updatedAt !== undefined && row.updatedAt !== null && !isValidIsoTimestamp(row.updatedAt)) return false;
    return true;
  }

  function parseTransactions(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const row of value) {
      if (!isRecord(row)) continue;
      let candidate = row;
      if (typeof row.note === 'string' && row.note.length > 240) candidate = { ...row, note: row.note.slice(0, 240) };
      if (isValidTransaction(candidate)) out.push(candidate);
    }
    return out;
  }

  function findTransactionById(list, id) {
    if (!Array.isArray(list)) return undefined;
    return list.find((t) => t && t.id === id);
  }

  function lotFor(doc, market) {
    const settings = doc && isRecord(doc.settings) ? doc.settings : {};
    const lots = isRecord(settings.marketMinimumShares) ? settings.marketMinimumShares : {};
    const v = validNumber(lots[market]) && lots[market] > 0 ? lots[market] : DEFAULT_MARKET_MINIMUM_SHARES[market];
    return v && v > 0 ? v : 1;
  }
  function isLotMultiple(qty, lot) { if (lot <= 1) return true; const r = qty % lot; return Math.min(r, lot - r) <= 1e-9 || r <= 1e-9; }

  function validateTransaction(tx, doc) {
    const errors = [];
    const safeDoc = isRecord(doc) ? doc : {};
    const txs = Array.isArray(safeDoc.transactions) ? safeDoc.transactions : [];
    const portfolio = isRecord(safeDoc.portfolio) ? safeDoc.portfolio : {};
    const holdings = Array.isArray(portfolio.holdings) ? portfolio.holdings : [];
    const cash = isRecord(portfolio.cash) ? portfolio.cash : {};
    if (!isRecord(tx)) return ['交易資料格式錯誤'];
    if (typeof tx.id !== 'string' || !tx.id.trim()) errors.push('交易識別碼不可空白');
    else if (txs.some((t) => t && t.id === tx.id)) errors.push('交易識別碼重複');
    if (!isValidIsoDate(tx.date)) errors.push('交易日期無效');
    if (!MARKETS.includes(tx.market)) errors.push('交易市場無效');
    if (typeof tx.symbol !== 'string' || !tx.symbol.trim() || tx.symbol.trim().length > 32) errors.push('交易標的代碼無效');
    if (typeof tx.name !== 'string' || tx.name.length > 120) errors.push('交易名稱無效');
    if (tx.side !== 'buy' && tx.side !== 'sell') errors.push('交易類型必須是買進或賣出');
    if (!positive(tx.quantity)) errors.push('交易股數必須大於零');
    if (!positive(tx.price)) errors.push('交易價格必須大於零');
    if (!positive(tx.amount)) errors.push('交易金額必須大於零');
    else if (positive(tx.quantity) && positive(tx.price) && Math.abs(round2(tx.quantity * tx.price) - tx.amount) > 0.01) errors.push('交易金額必須等於股數乘成交價');
    if (tx.currency !== MARKET_CURRENCY_MAP[tx.market]) errors.push('交易幣別必須與市場一致');
    if (!TX_REASON_CATS.includes(tx.reasonCat)) errors.push('交易原因分類無效');
    if (tx.note !== undefined && tx.note !== null) {
      if (typeof tx.note !== 'string') errors.push('交易備註格式錯誤');
      else if (tx.note.length > 240) errors.push('交易備註不得超過 240 字');
    }
    if ((tx.reversalOf !== null && tx.reversalOf !== undefined && typeof tx.reversalOf !== 'string')) errors.push('沖正目標格式錯誤');
    if (tx.updatedAt !== undefined && tx.updatedAt !== null && !isValidIsoTimestamp(tx.updatedAt)) errors.push('交易更動時間格式錯誤');
    const orig = tx.reversalOf ? findTransactionById(txs, tx.reversalOf) : null;
    const isReversal = Boolean(tx.reversalOf);
    if (isReversal) {
      if (!orig) errors.push('沖正目標不存在');
      else {
        if (orig.reversalOf) errors.push('沖正列本身不得被沖正');
        if (txs.some((t) => t && t.reversalOf === tx.reversalOf)) errors.push('該交易已被沖正');
      }
    }
    if (positive(tx.quantity) && MARKETS.includes(tx.market)) {
      if (!isLotMultiple(tx.quantity, lotFor(safeDoc, tx.market))) errors.push(`交易股數必須為最小單位 ${lotFor(safeDoc, tx.market)} 的整數倍`);
    }
    const key = quoteKey(tx.market, tx.symbol);
    const holding = holdings.find((h) => h && typeof h.market === 'string' && typeof h.symbol === 'string' && quoteKey(h.market, h.symbol) === key);
    const fxRates = safeDoc.quoteCache && isRecord(safeDoc.quoteCache.fx) && isRecord(safeDoc.quoteCache.fx.rates) ? safeDoc.quoteCache.fx.rates : {};
    const fxOf = (cur) => (cur === 'TWD' ? 1 : (positive(fxRates[cur]) ? fxRates[cur] : undefined));
    if (!isReversal) {
      if (tx.side === 'buy') {
        if (positive(tx.amount) && tx.currency && validNumber(cash[tx.currency]) && round2(tx.amount) > round2(cash[tx.currency])) errors.push('該幣別現金不足');
        else if (positive(tx.amount) && tx.currency && !validNumber(cash[tx.currency])) errors.push('該幣別現金不足');
      } else if (tx.side === 'sell') {
        if (!holding) errors.push('賣出標的必須是現有持股');
        else if (positive(tx.quantity) && tx.quantity > holding.quantity) errors.push('賣出股數超過持有股數');
        if (tx.market && tx.currency !== 'TWD' && fxOf(tx.currency) === undefined) errors.push('缺少匯率，無法賣出');
        if (tx.currency === 'TWD' && fxOf('TWD') === undefined) errors.push('缺少匯率，無法賣出');
      }
    } else if (orig) {
      if (orig.side === 'buy' && tx.side === 'sell') {
        if (!holding) errors.push('沖正股數超過持有股數');
        else if (positive(tx.quantity) && tx.quantity > holding.quantity) errors.push('沖正股數超過持有股數');
      } else if (orig.side === 'sell' && tx.side === 'buy') {
        if (positive(tx.amount) && tx.currency && validNumber(cash[tx.currency]) && round2(tx.amount) > round2(cash[tx.currency])) errors.push('該幣別現金不足');
        else if (positive(tx.amount) && tx.currency && !validNumber(cash[tx.currency])) errors.push('該幣別現金不足');
      }
    }
    return errors;
  }

  function cloneLedgerDoc(doc) {
    const src = isRecord(doc) ? doc : {};
    const clone = { ...src };
    clone.portfolio = {
      ...(isRecord(src.portfolio) ? src.portfolio : {}),
      holdings: (Array.isArray(src.portfolio && src.portfolio.holdings) ? src.portfolio.holdings : []).map((h) => ({ ...h })),
      cash: { ...((src.portfolio && src.portfolio.cash) || {}) },
    };
    if (src.portfolio && src.portfolio.investmentGoal !== undefined) {
      clone.portfolio.investmentGoal = normalizeInvestmentGoal(src.portfolio.investmentGoal);
    }
    if (isRecord(src.settings)) { clone.settings = { ...src.settings }; if (isRecord(src.settings.marketMinimumShares)) clone.settings.marketMinimumShares = { ...src.settings.marketMinimumShares }; }
    if (Array.isArray(src.transactions)) clone.transactions = src.transactions.map((t) => ({ ...t }));
    else clone.transactions = [];
    if (isRecord(src.quoteCache)) clone.quoteCache = { ...src.quoteCache, fx: isRecord(src.quoteCache.fx) ? { ...src.quoteCache.fx, rates: { ...((src.quoteCache.fx && src.quoteCache.fx.rates) || {}) } } : src.quoteCache.fx, quotes: Array.isArray(src.quoteCache.quotes) ? src.quoteCache.quotes.map((q) => ({ ...q })) : src.quoteCache.quotes };
    if (Array.isArray(src.history)) clone.history = src.history.map((h) => ({ ...h }));
    return clone;
  }

  function applyTransaction(doc, tx) {
    const clone = cloneLedgerDoc(doc);
    const errors = validateTransaction(tx, clone);
    if (errors.length) return { ok: false, errors };
    const currency = tx.currency;
    const amount = round2(tx.amount);
    const key = quoteKey(tx.market, tx.symbol);
    const holdings = clone.portfolio.holdings;
    let holding = holdings.find((h) => quoteKey(h.market, h.symbol) === key);
    const isReversal = Boolean(tx.reversalOf);
    const orig = isReversal ? findTransactionById(clone.transactions, tx.reversalOf) : null;
    const fxRates = clone.quoteCache && isRecord(clone.quoteCache.fx) && isRecord(clone.quoteCache.fx.rates) ? clone.quoteCache.fx.rates : {};
    const stored = { ...tx };
    if (tx.note === undefined) delete stored.note;
    if (stored.reversalOf === undefined) stored.reversalOf = null;
    if (!isReversal && tx.side === 'buy') {
      stored.realizedPl = null; stored.realizedPlTwd = null;
      if (!holding) {
        holding = { market: tx.market, symbol: String(tx.symbol).trim().toUpperCase(), name: tx.name, averageCost: tx.price, quantity: tx.quantity, targetWeightPct: validNumber(tx.targetWeightPct) ? tx.targetWeightPct : 0 };
        holdings.push(holding);
      } else {
        const oldQty = holding.quantity; const oldAvg = holding.averageCost;
        holding.averageCost = (oldQty * oldAvg + tx.quantity * tx.price) / (oldQty + tx.quantity);
        holding.quantity = oldQty + tx.quantity;
      }
      clone.portfolio.cash[currency] = round2((validNumber(clone.portfolio.cash[currency]) ? clone.portfolio.cash[currency] : 0) - amount);
    } else if (!isReversal && tx.side === 'sell') {
      const fx = currency === 'TWD' ? 1 : fxRates[currency];
      const realized = round2((tx.price - holding.averageCost) * tx.quantity);
      stored.realizedPl = realized;
      stored.realizedPlTwd = round2(realized * fx);
      holding.quantity -= tx.quantity;
      clone.portfolio.cash[currency] = round2((validNumber(clone.portfolio.cash[currency]) ? clone.portfolio.cash[currency] : 0) + amount);
    } else if (isReversal && orig && orig.side === 'buy') {
      // buy-reversal: sell-like undo
      const oldQty = holding.quantity; const oldAvg = holding.averageCost;
      const remaining = oldQty - tx.quantity;
      if (remaining === 0) { holding.averageCost = 0; holding.quantity = 0; }
      else {
        const newAvg = (oldQty * oldAvg - tx.quantity * orig.price) / remaining;
        if (newAvg < -1e-9) return { ok: false, errors: ['沖正後平均成本不可為負數'] };
        holding.averageCost = newAvg < 0 ? 0 : newAvg;
        holding.quantity = remaining;
      }
      stored.realizedPl = validNumber(tx.realizedPl) ? round2(tx.realizedPl) : null; stored.realizedPlTwd = validNumber(tx.realizedPlTwd) ? round2(tx.realizedPlTwd) : null;
      clone.portfolio.cash[currency] = round2((validNumber(clone.portfolio.cash[currency]) ? clone.portfolio.cash[currency] : 0) + amount);
    } else if (isReversal && orig && orig.side === 'sell') {
      if (!holding) {
        holding = { market: tx.market, symbol: String(tx.symbol).trim().toUpperCase(), name: orig.name, averageCost: orig.price, quantity: tx.quantity, targetWeightPct: 0 };
        holdings.push(holding);
      } else {
        const oldQty = holding.quantity; const oldAvg = holding.averageCost;
        holding.averageCost = oldQty + tx.quantity === 0 ? orig.price : (oldQty * oldAvg + tx.quantity * orig.price) / (oldQty + tx.quantity);
        holding.quantity = oldQty + tx.quantity;
      }
      stored.realizedPl = round2(-Number(orig.realizedPl || 0));
      stored.realizedPlTwd = round2(-Number(orig.realizedPlTwd || 0));
      clone.portfolio.cash[currency] = round2((validNumber(clone.portfolio.cash[currency]) ? clone.portfolio.cash[currency] : 0) - amount);
    } else {
      return { ok: false, errors: ['沖正目標無效'] };
    }
    if (typeof stored.note === 'string') stored.note = stored.note.slice(0, 240);
    clone.transactions.push(stored);
    const docErrors = validatePortfolioDocument(clone.portfolio);
    if (docErrors.length) return { ok: false, errors: docErrors };
    return { ok: true, doc: clone };
  }

  // In-place edit/delete of an existing transaction row. Holdings and
  // cash are materialized state with a baseline outside the transaction
  // list (holdings can be adjusted directly), so replaying from zero
  // would lose that baseline. Instead adjust the CURRENT holdings/cash
  // by the inverse effect of the old row and the forward effect of the
  // new row (delta anchored on current state). Known limitation: editing
  // an early buy does not re-price later sells of the same instrument;
  // their stored realizedPl may drift from a full replay.
  // Deleting/editing history must not fail just because the materialized
  // cash (which can be adjusted independently of transactions) would go
  // negative when a sell's proceeds are removed. Clamp at zero; the user
  // can correct cash via the cash settings if the true balance differs.
  function clampNegativeCash(clone) {
    const cash = clone.portfolio && isRecord(clone.portfolio.cash) ? clone.portfolio.cash : null;
    if (!cash) return;
    Object.keys(cash).forEach((cur) => {
      if (validNumber(cash[cur]) && cash[cur] < 0) cash[cur] = 0;
    });
  }

  function findHoldingIndex(holdings, market, symbol) {
    const key = quoteKey(market, symbol);
    return holdings.findIndex((h) => h && typeof h.market === 'string' && typeof h.symbol === 'string' && quoteKey(h.market, h.symbol) === key);
  }

  function applyInverseEffect(clone, row) {
    const holdings = clone.portfolio.holdings;
    const currency = row.currency;
    const amount = round2(row.amount);
    const idx = findHoldingIndex(holdings, row.market, row.symbol);
    let holding = idx >= 0 ? holdings[idx] : null;
    if (row.reversalOf) {
      const orig = findTransactionById(clone.transactions, row.reversalOf);
      if (!orig) return '沖正目標不存在';
      if (orig.side === 'buy') {
        // reversal-of-buy is a sell-like row: inverse buys the shares back
        if (!holding) {
          holding = { market: row.market, symbol: String(row.symbol).trim().toUpperCase(), name: orig.name, averageCost: orig.price, quantity: row.quantity, targetWeightPct: 0 };
          holdings.push(holding);
        } else {
          const oldQty = holding.quantity;
          holding.averageCost = oldQty + row.quantity === 0 ? orig.price : (oldQty * holding.averageCost + row.quantity * orig.price) / (oldQty + row.quantity);
          holding.quantity = oldQty + row.quantity;
        }
        clone.portfolio.cash[currency] = round2((validNumber(clone.portfolio.cash[currency]) ? clone.portfolio.cash[currency] : 0) - amount);
      } else {
        // reversal-of-sell is a buy-like row: applyTransaction restored shares
        // at orig.price, so inverse must deduct at orig.price as well.
        if (!holding) return '沖正股數超過持有股數';
        const oldQty = holding.quantity;
        const remaining = oldQty - row.quantity;
        if (remaining <= 0) { holding.averageCost = 0; holding.quantity = 0; }
        else {
          const newAvg = (oldQty * holding.averageCost - row.quantity * orig.price) / remaining;
          if (newAvg < -1e-9) return '沖正後平均成本不可為負數';
          holding.averageCost = newAvg < 0 ? 0 : newAvg;
          holding.quantity = remaining;
        }
        clone.portfolio.cash[currency] = round2((validNumber(clone.portfolio.cash[currency]) ? clone.portfolio.cash[currency] : 0) + amount);
      }
      return null;
    }
    if (row.side === 'buy') {
      // Clamp instead of blocking: the instrument may already be fully
      // sold (or removed), in which case this buy's shares no longer
      // exist in holdings — deleting/editing it must not fail on the
      // reduction. The row is removed/patched anyway; the final
      // validatePortfolioDocument still guards the resulting state.
      if (!holding) {
        // nothing to deduct
      } else {
        const oldQty = holding.quantity;
        const remaining = oldQty - row.quantity;
        if (remaining <= 0) { holding.averageCost = 0; holding.quantity = 0; }
        else {
          const newAvg = (oldQty * holding.averageCost - row.quantity * row.price) / remaining;
          holding.averageCost = !validNumber(newAvg) || newAvg < 0 ? 0 : newAvg;
          holding.quantity = remaining;
        }
      }
      clone.portfolio.cash[currency] = round2((validNumber(clone.portfolio.cash[currency]) ? clone.portfolio.cash[currency] : 0) + amount);
    } else {
      // sell inverse: buy the shares back at the implied average cost at
      // sell time (price - realizedPl/quantity), NOT the sell price —
      // a sell did not change averageCost, so undo must restore it.
      if (!holding) {
        const rawAvg0 = validNumber(row.realizedPl) && positive(row.quantity) ? row.price - row.realizedPl / row.quantity : row.price;
        const impliedAvg0 = Math.max(0, rawAvg0);
        holding = { market: row.market, symbol: String(row.symbol).trim().toUpperCase(), name: row.name, averageCost: impliedAvg0, quantity: row.quantity, targetWeightPct: 0 };
        holdings.push(holding);
      } else {
        const rawAvg = validNumber(row.realizedPl) && positive(row.quantity) ? row.price - row.realizedPl / row.quantity : row.price;
        const impliedAvg = Math.max(0, rawAvg);
        const oldQty = holding.quantity;
        holding.averageCost = oldQty + row.quantity === 0 ? impliedAvg : (oldQty * holding.averageCost + row.quantity * impliedAvg) / (oldQty + row.quantity);
        holding.quantity = oldQty + row.quantity;
      }
      clone.portfolio.cash[currency] = round2((validNumber(clone.portfolio.cash[currency]) ? clone.portfolio.cash[currency] : 0) - amount);
    }
    return null;
  }

  function applyForwardEffect(clone, row) {
    const holdings = clone.portfolio.holdings;
    const currency = row.currency;
    const amount = round2(row.amount);
    const idx = findHoldingIndex(holdings, row.market, row.symbol);
    let holding = idx >= 0 ? holdings[idx] : null;
    if (row.side === 'buy') {
      if (!holding) {
        holding = { market: row.market, symbol: String(row.symbol).trim().toUpperCase(), name: row.name, averageCost: row.price, quantity: row.quantity, targetWeightPct: validNumber(row.targetWeightPct) ? row.targetWeightPct : 0 };
        holdings.push(holding);
      } else {
        const oldQty = holding.quantity;
        holding.averageCost = (oldQty * holding.averageCost + row.quantity * row.price) / (oldQty + row.quantity);
        holding.quantity = oldQty + row.quantity;
      }
      clone.portfolio.cash[currency] = round2((validNumber(clone.portfolio.cash[currency]) ? clone.portfolio.cash[currency] : 0) - amount);
      row.realizedPl = null; row.realizedPlTwd = null;
    } else {
      if (!holding) return '賣出標的必須是現有持股';
      const fxRates = clone.quoteCache && isRecord(clone.quoteCache.fx) && isRecord(clone.quoteCache.fx.rates) ? clone.quoteCache.fx.rates : {};
      const fx = currency === 'TWD' ? 1 : fxRates[currency];
      if (!validNumber(fx)) return '缺少匯率，無法賣出';
      const realized = round2((row.price - holding.averageCost) * row.quantity);
      row.realizedPl = realized;
      row.realizedPlTwd = round2(realized * fx);
      holding.quantity -= row.quantity;
      clone.portfolio.cash[currency] = round2((validNumber(clone.portfolio.cash[currency]) ? clone.portfolio.cash[currency] : 0) + amount);
    }
    return null;
  }

  function updateTransaction(doc, id, patch) {
    const clone = cloneLedgerDoc(doc);
    const txs = clone.transactions;
    const at = txs.findIndex((t) => t && t.id === id);
    if (at < 0) return { ok: false, errors: ['交易不存在'] };
    const orig = txs[at];
    if (orig.reversalOf) return { ok: false, errors: ['沖正列不可編輯'] };
    if (txs.some((t) => t && t.reversalOf === id)) return { ok: false, errors: ['該交易已有沖正列，請先刪除沖正列'] };
    const p = isRecord(patch) ? patch : {};
    const updated = {
      ...orig,
      date: p.date !== undefined ? p.date : orig.date,
      market: p.market !== undefined ? p.market : orig.market,
      symbol: String(p.symbol !== undefined ? p.symbol : orig.symbol || '').trim().toUpperCase(),
      name: p.name !== undefined ? p.name : orig.name,
      side: p.side !== undefined ? p.side : orig.side,
      quantity: p.quantity !== undefined ? p.quantity : orig.quantity,
      price: p.price !== undefined ? p.price : orig.price,
      reasonCat: p.reasonCat !== undefined ? p.reasonCat : orig.reasonCat,
      note: p.note !== undefined ? p.note : orig.note,
    };
    updated.currency = MARKET_CURRENCY_MAP[updated.market];
    updated.amount = positive(updated.quantity) && positive(updated.price) ? round2(updated.quantity * updated.price) : NaN;
    updated.updatedAt = new Date().toISOString();

    const sameInstrument = orig.market === updated.market && quoteKey(orig.market, orig.symbol) === quoteKey(updated.market, updated.symbol);
    const metadataOnly = sameInstrument && orig.side === updated.side && orig.quantity === updated.quantity && orig.price === updated.price;

    if (metadataOnly) {
      const metaErrors = [];
      if (!isValidIsoDate(updated.date)) metaErrors.push('交易日期無效');
      if (typeof updated.name !== 'string' || updated.name.length > 120) metaErrors.push('交易名稱無效');
      if (!TX_REASON_CATS.includes(updated.reasonCat)) metaErrors.push('交易原因分類無效');
      if (updated.note !== undefined && updated.note !== null) {
        if (typeof updated.note !== 'string') metaErrors.push('交易備註格式錯誤');
        else if (updated.note.length > 240) metaErrors.push('交易備註不得超過 240 字');
      }
      if (metaErrors.length) return { ok: false, errors: metaErrors };
      if (!isValidTransaction(updated)) return { ok: false, errors: ['交易資料不完整'] };
      txs.splice(at, 1, updated);
      return { ok: true, doc: clone };
    }

    const holdings = clone.portfolio.holdings;
    const origIdx = findHoldingIndex(holdings, orig.market, orig.symbol);
    const origHolding = origIdx >= 0 ? holdings[origIdx] : null;
    const partialSoldBuyEdit = sameInstrument && orig.side === 'buy' && updated.side === 'buy' && (!origHolding || origHolding.quantity < orig.quantity);

    if (partialSoldBuyEdit) {
      const fieldErrors = [];
      if (!isValidIsoDate(updated.date)) fieldErrors.push('交易日期無效');
      if (!MARKETS.includes(updated.market)) fieldErrors.push('交易市場無效');
      if (typeof updated.symbol !== 'string' || !updated.symbol.trim() || updated.symbol.trim().length > 32) fieldErrors.push('交易標的代碼無效');
      if (typeof updated.name !== 'string' || updated.name.length > 120) fieldErrors.push('交易名稱無效');
      if (!positive(updated.quantity)) fieldErrors.push('交易股數必須大於零');
      if (!positive(updated.price)) fieldErrors.push('交易價格必須大於零');
      if (!positive(updated.amount)) fieldErrors.push('交易金額必須大於零');
      if (!TX_REASON_CATS.includes(updated.reasonCat)) fieldErrors.push('交易原因分類無效');
      if (updated.note !== undefined && updated.note !== null) {
        if (typeof updated.note !== 'string') fieldErrors.push('交易備註格式錯誤');
        else if (updated.note.length > 240) fieldErrors.push('交易備註不得超過 240 字');
      }
      if (positive(updated.quantity) && MARKETS.includes(updated.market)) {
        const lot = lotFor(clone, updated.market);
        if (!isLotMultiple(updated.quantity, lot)) fieldErrors.push(`交易股數必須為最小單位 ${lot} 的整數倍`);
      }
      if (fieldErrors.length) return { ok: false, errors: fieldErrors };

      const currency = updated.currency;
      const deltaQty = updated.quantity - orig.quantity;
      const deltaAmt = round2(updated.amount - orig.amount);
      const curCash = validNumber(clone.portfolio.cash[currency]) ? clone.portfolio.cash[currency] : 0;
      if (deltaAmt > 0 && round2(deltaAmt) > round2(curCash)) {
        return { ok: false, errors: ['該幣別現金不足'] };
      }
      clone.portfolio.cash[currency] = round2(curCash - deltaAmt);
      clampNegativeCash(clone);

      if (deltaQty > 0) {
        if (!origHolding) {
          holdings.push({ market: updated.market, symbol: updated.symbol, name: updated.name, averageCost: updated.price, quantity: deltaQty, targetWeightPct: validNumber(updated.targetWeightPct) ? updated.targetWeightPct : 0 });
        } else {
          const oldQty = origHolding.quantity;
          origHolding.averageCost = (oldQty * origHolding.averageCost + deltaQty * updated.price) / (oldQty + deltaQty);
          origHolding.quantity = oldQty + deltaQty;
        }
      } else if (deltaQty < 0) {
        if (origHolding) {
          const nextQty = origHolding.quantity - Math.abs(deltaQty);
          if (nextQty <= 0) { origHolding.quantity = 0; origHolding.averageCost = 0; }
          else { origHolding.quantity = nextQty; }
        }
      } else if (origHolding && origHolding.quantity > 0 && deltaAmt !== 0) {
        origHolding.averageCost = Math.max(0, (origHolding.quantity * origHolding.averageCost + deltaAmt) / origHolding.quantity);
      }
      updated.realizedPl = null;
      updated.realizedPlTwd = null;
      if (!isValidTransaction(updated)) return { ok: false, errors: ['交易資料不完整'] };
      txs.splice(at, 1, updated);
      const docErrors = validatePortfolioDocument(clone.portfolio);
      if (docErrors.length) return { ok: false, errors: docErrors };
      return { ok: true, doc: clone };
    }

    const inverseErr = applyInverseEffect(clone, orig);
    if (inverseErr) return { ok: false, errors: [inverseErr] };
    txs.splice(at, 1);
    const errors = validateTransaction(updated, clone);
    if (errors.length) return { ok: false, errors };
    const forwardErr = applyForwardEffect(clone, updated);
    if (forwardErr) return { ok: false, errors: [forwardErr] };
    if (!sameInstrument && orig.side === 'buy') {
      const staleIdx = findHoldingIndex(holdings, orig.market, orig.symbol);
      if (staleIdx >= 0) {
        const stale = holdings[staleIdx];
        if (stale && stale.quantity === 0 && (stale.targetWeightPct || 0) === 0 && !stale.thesis && !stale.invalidationCondition) {
          holdings.splice(staleIdx, 1);
        }
      }
    }
    if (!isValidTransaction(updated)) return { ok: false, errors: ['交易資料不完整'] };
    txs.splice(at, 0, updated);
    clampNegativeCash(clone);
    const docErrors = validatePortfolioDocument(clone.portfolio);
    if (docErrors.length) return { ok: false, errors: docErrors };
    return { ok: true, doc: clone };
  }

  function deleteTransaction(doc, id) {
    const clone = cloneLedgerDoc(doc);
    const txs = clone.transactions;
    const at = txs.findIndex((t) => t && t.id === id);
    if (at < 0) return { ok: false, errors: ['交易不存在'] };
    const row = txs[at];
    if (!row.reversalOf && txs.some((t) => t && t.reversalOf === id)) return { ok: false, errors: ['該交易已有沖正列，請先刪除沖正列'] };
    const inverseErr = applyInverseEffect(clone, row);
    if (inverseErr) return { ok: false, errors: [inverseErr] };
    txs.splice(at, 1);
    clampNegativeCash(clone);
    const docErrors = validatePortfolioDocument(clone.portfolio);
    if (docErrors.length) return { ok: false, errors: docErrors };
    return { ok: true, doc: clone };
  }

  function createManualSnapshot(input) {
    if (!isRecord(input) || !isValidIsoDate(input.date)) return null;
    const stock = Number(input.totalStockTwd);
    const cash = Number(input.totalCashTwd);
    if (!validNumber(stock) || stock < 0 || !validNumber(cash) || cash < 0) return null;
    const total = stock + cash;
    const hasCost = input.totalCostBasisTwd !== undefined && input.totalCostBasisTwd !== null && input.totalCostBasisTwd !== '';
    const cost = hasCost ? Number(input.totalCostBasisTwd) : undefined;
    if (cost !== undefined && (!validNumber(cost) || cost < 0)) return null;

    let allocations = Array.isArray(input.allocations) && input.allocations.length ? input.allocations : null;
    if (!allocations) {
      allocations = [];
      if (stock > 0 || cash === 0) {
        allocations.push({
          key: 'holding:manual',
          label: '股票部位（手動）',
          kind: 'holding',
          valueTwd: stock,
          weightPct: total > 0 ? (stock / total) * 100 : 0,
        });
      }
      if (cash > 0) {
        allocations.push({
          key: 'cash:all',
          label: '現金',
          kind: 'cash',
          valueTwd: cash,
          weightPct: total > 0 ? (cash / total) * 100 : 0,
        });
      }
    }

    const snap = {
      date: input.date,
      totalAssetsTwd: total,
      allocations,
      totalStockTwd: stock,
      totalCashTwd: cash,
    };
    if (cost !== undefined) {
      snap.totalCostBasisTwd = cost;
      snap.unrealizedPlTwd = stock - cost;
    }
    if (typeof input.note === 'string' && input.note.trim()) {
      snap.note = input.note.trim().slice(0, 240);
    }
    return isDailySnapshot(snap) ? snap : null;
  }

  function deleteDailySnapshot(history, date) {
    if (!Array.isArray(history)) return [];
    return history
      .filter((row) => isDailySnapshot(row) && row.date !== date)
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  function filterHistoryByRange(history, rangeKey) {
    const sorted = (Array.isArray(history) ? history : []).slice().sort((a, b) => a.date.localeCompare(b.date));
    if (!sorted.length || !rangeKey || rangeKey === 'ALL') return sorted;
    const latestDate = sorted[sorted.length - 1].date;
    const latestMs = Date.parse(`${latestDate}T00:00:00Z`);
    if (rangeKey === 'YTD') {
      const yearPrefix = `${latestDate.slice(0, 4)}-`;
      return sorted.filter((row) => row.date.startsWith(yearPrefix));
    }
    const daysMap = { '1M': 30, '3M': 90, '6M': 180, '1Y': 365 };
    const days = daysMap[rangeKey];
    if (!days) return sorted;
    const cutoff = latestMs - days * 86400 * 1000;
    return sorted.filter((row) => Date.parse(`${row.date}T00:00:00Z`) >= cutoff);
  }

  function aggregateHistory(history, granularity) {
    const sorted = (Array.isArray(history) ? history : []).slice().sort((a, b) => a.date.localeCompare(b.date));
    if (!sorted.length || !granularity || granularity === '1d') return sorted;
    const buckets = new Map();
    for (const row of sorted) {
      let key = row.date;
      if (granularity === '1mo') {
        key = row.date.slice(0, 7);
      } else if (granularity === '1wk') {
        const dt = new Date(`${row.date}T00:00:00Z`);
        const day = dt.getUTCDay() || 7;
        dt.setUTCDate(dt.getUTCDate() + 4 - day);
        const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
        const weekNo = Math.ceil(((dt - yearStart) / 86400000 + 1) / 7);
        key = `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
      }
      buckets.set(key, row);
    }
    return Array.from(buckets.values());
  }

  function snapshotCashTwd(snap) {
    if (!snap) return 0;
    if (validNumber(snap.totalCashTwd)) return snap.totalCashTwd;
    return (snap.allocations || [])
      .filter((a) => a.kind === 'cash')
      .reduce((sum, a) => sum + (a.valueTwd || 0), 0);
  }

  function computeAnnualMatrix(history) {
    const sorted = (Array.isArray(history) ? history : []).slice().sort((a, b) => a.date.localeCompare(b.date));
    if (!sorted.length) return [];
    const monthlyEnds = aggregateHistory(sorted, '1mo');
    const monthIdxMap = new Map(monthlyEnds.map((s, idx) => [s.date.slice(0, 7), idx]));
    const years = Array.from(new Set(sorted.map((s) => s.date.slice(0, 4)))).sort();

    return years.map((year) => {
      const yearRows = sorted.filter((s) => s.date.startsWith(`${year}-`));
      const prevYearEnd = sorted.filter((s) => Number(s.date.slice(0, 4)) === Number(year) - 1).pop();
      const baseSnap = prevYearEnd || yearRows[0];
      const endSnap = yearRows[yearRows.length - 1];
      const netChangeTwd = endSnap.totalAssetsTwd - baseSnap.totalAssetsTwd;
      const netChangePct = baseSnap.totalAssetsTwd > 0 ? (netChangeTwd / baseSnap.totalAssetsTwd) * 100 : 0;
      const endCashPct = endSnap.totalAssetsTwd > 0 ? (snapshotCashTwd(endSnap) / endSnap.totalAssetsTwd) * 100 : 0;

      const months = {};
      for (let m = 1; m <= 12; m++) {
        const ym = `${year}-${String(m).padStart(2, '0')}`;
        const mIdx = monthIdxMap.get(ym);
        if (mIdx === undefined) {
          months[m] = null;
          continue;
        }
        const cellSnap = monthlyEnds[mIdx];
        const prevEnd = mIdx > 0 ? monthlyEnds[mIdx - 1] : sorted[0];
        const pctChange =
          prevEnd && prevEnd.totalAssetsTwd > 0
            ? ((cellSnap.totalAssetsTwd - prevEnd.totalAssetsTwd) / prevEnd.totalAssetsTwd) * 100
            : 0;
        months[m] = {
          date: cellSnap.date,
          totalAssetsTwd: cellSnap.totalAssetsTwd,
          pctChange,
        };
      }

      return {
        year,
        months,
        baseAssetsTwd: baseSnap.totalAssetsTwd,
        endAssetsTwd: endSnap.totalAssetsTwd,
        netChangeTwd,
        netChangePct,
        endCashPct,
      };
    });
  }

  function createDemoData() {
    const today = taipeiDate();
    const portfolio = {
      holdings: [
        { market: 'TW', symbol: '2330', name: '台積電', averageCost: 890, quantity: 1000, targetWeightPct: 40, longTermTargetPrice: 1250, thesis: 'AI 加速器需求延續且市占率穩居龍頭', invalidationCondition: '連續兩季營收年增轉負或毛利率跌破 50%', thesisUpdatedAt: `${today}T00:00:00Z` },
        { market: 'TWO', symbol: '6488', name: '環球晶', averageCost: 410, quantity: 400, targetWeightPct: 12, longTermTargetPrice: 520 },
        { market: 'US', symbol: 'NVDA', name: 'NVIDIA', averageCost: 112.5, quantity: 80, targetWeightPct: 26, longTermTargetPrice: 175, thesis: '資料中心資本支出成長且 CUDA 生態護城河穩固', invalidationCondition: '主要雲端客戶資本支出轉為年減', thesisUpdatedAt: `${today}T00:00:00Z` },
        { market: 'JP', symbol: '7203', name: 'Toyota', averageCost: 2650, quantity: 200, targetWeightPct: 10, longTermTargetPrice: 3200 },
      ],
      cash: { TWD: 165000, USD: 2200, JPY: 180000 },
      targetCashWeightPct: 12,
      investmentGoal: {
        strategy: '以權值成長股為核心，搭配多元市場分散波動',
        allocationPrinciples: '單一市場不超過五成，高波動個股合計不超過三成',
        updatedAt: `${today}T00:00:00Z`,
      },
    };
    const snapshot = {
      quotes: [
        { market: 'TW', symbol: '2330', currency: 'TWD', price: 1035, asOf: today, source: '示範報價' },
        { market: 'TWO', symbol: '6488', currency: 'TWD', price: 388, asOf: today, source: '示範報價' },
        { market: 'US', symbol: 'NVDA', currency: 'USD', price: 138.4, asOf: today, source: '示範報價' },
        { market: 'JP', symbol: '7203', currency: 'JPY', price: 2820, asOf: today, source: '示範報價' },
      ],
      fx: {
        base: 'TWD',
        rates: { TWD: 1, USD: 32.45, JPY: 0.214 },
        asOf: today,
        source: '示範匯率',
      },
      errors: [],
    };
    const baseEval = evaluatePortfolio(portfolio, snapshot);
    const history = [];
    const totalDays = 450; // ~15 months spanning prior year + current year
    const startMs = Date.parse(`${today}T00:00:00Z`) - totalDays * 86400 * 1000;
    const endMs = Date.parse(`${today}T00:00:00Z`);

    let step = 0;
    for (let ms = startMs; ms <= endMs; ms += 86400 * 1000) {
      const dt = new Date(ms);
      const day = dt.getUTCDay();
      const ds = dt.toISOString().slice(0, 10);
      if ((day === 0 || day === 6) && ds !== today) continue;

      const progress = (ms - startMs) / Math.max(1, endMs - startMs);
      const wave = Math.sin(step * 0.16) * 0.018 + Math.cos(step * 0.045) * 0.025;
      const stockFactor = ds === today ? 1 : 0.72 + progress * 0.28 + wave;
      const cashFactor = ds === today ? 1 : 0.85 + progress * 0.15 + Math.sin(step * 0.08) * 0.01;
      const costFactor = ds === today ? 1 : 0.78 + progress * 0.22;

      const stockTwd = Math.round((baseEval.totalStockTwd || 0) * stockFactor);
      const cashTwd = Math.round((baseEval.totalCashTwd || 0) * cashFactor);
      const totalAssetsTwd = stockTwd + cashTwd;
      const costBasisTwd = Math.round((baseEval.totalCostBasisTwd || 0) * costFactor);
      const unrealizedPlTwd = stockTwd - costBasisTwd;

      const rawHoldingAllocs = (baseEval.holdings || []).map((row, hIdx) => {
        const hWave = ds === today ? 1 : 1 + Math.sin(step * 0.03 + hIdx * 1.4) * 0.06;
        return {
          key: `holding:${row.instrument.market}:${row.instrument.symbol}`,
          label: row.instrument.name || row.instrument.symbol,
          kind: 'holding',
          rawVal: (row.currentValueTwd || 0) * hWave,
        };
      });
      const rawSum = rawHoldingAllocs.reduce((s, a) => s + a.rawVal, 0) || 1;
      const allocations = rawHoldingAllocs.map((a) => {
        const valueTwd = Math.round((a.rawVal / rawSum) * stockTwd);
        return {
          key: a.key,
          label: a.label,
          kind: 'holding',
          valueTwd,
          weightPct: totalAssetsTwd > 0 ? (valueTwd / totalAssetsTwd) * 100 : 0,
        };
      });
      if (cashTwd > 0) {
        allocations.push({
          key: 'cash:all',
          label: '現金',
          kind: 'cash',
          valueTwd: cashTwd,
          weightPct: totalAssetsTwd > 0 ? (cashTwd / totalAssetsTwd) * 100 : 0,
        });
      }

      const snap = {
        date: ds,
        totalAssetsTwd,
        allocations,
        totalStockTwd: stockTwd,
        totalCashTwd: cashTwd,
        totalCostBasisTwd: costBasisTwd,
        unrealizedPlTwd,
        fxRates: { ...snapshot.fx.rates },
      };
      if (ds === today) snap.note = '示範即時快照';
      history.push(snap);
      step += 1;
    }
    const transactions = [
      { id: 'tx_demo_2330_open', date: today, market: 'TW', symbol: '2330', name: '台積電', side: 'buy', quantity: 1000, price: 890, amount: 890000, currency: 'TWD', realizedPl: null, realizedPlTwd: null, reasonCat: 'open_position', note: '示範建倉', reversalOf: null, createdAt: `${today}T02:41:21Z` },
      { id: 'tx_demo_nvda_sell', date: today, market: 'US', symbol: 'NVDA', name: 'NVIDIA', side: 'sell', quantity: 20, price: 138.4, amount: 2768, currency: 'USD', realizedPl: 518, realizedPlTwd: round2(518 * 32.45), reasonCat: 'take_profit', reversalOf: null, createdAt: `${today}T02:42:21Z` },
      { id: 'tx_demo_6488_buy', date: today, market: 'TWO', symbol: '6488', name: '環球晶', side: 'buy', quantity: 400, price: 410, amount: 164000, currency: 'TWD', realizedPl: null, realizedPlTwd: null, reasonCat: 'open_position', reversalOf: null, createdAt: `${today}T02:43:21Z` },
      { id: 'tx_demo_6488_reversal', date: today, market: 'TWO', symbol: '6488', name: '環球晶', side: 'sell', quantity: 100, price: 410, amount: 41000, currency: 'TWD', realizedPl: 0, realizedPlTwd: 0, reasonCat: 'open_position', note: '沖正 tx_demo_6488_buy', reversalOf: 'tx_demo_6488_buy', createdAt: `${today}T02:44:21Z` },
      { id: 'tx_demo_7203_buy', date: today, market: 'JP', symbol: '7203', name: 'Toyota', side: 'buy', quantity: 200, price: 2650, amount: 530000, currency: 'JPY', realizedPl: null, realizedPlTwd: null, reasonCat: 'recurring_buy', reversalOf: null, createdAt: `${today}T02:45:21Z` },
    ];
    return { portfolio, snapshot, history, transactions };
  }

  function normalizeGatekeeperVerdict(value) {
    if (typeof value !== 'string') return 'minor_deviation';
    const normalized = value.trim().toLowerCase();
    return GATEKEEPER_VERDICTS.includes(normalized) ? normalized : 'minor_deviation';
  }

  function verdictLampClass(verdict) {
    return 'is-' + normalizeGatekeeperVerdict(verdict);
  }

  function verdictLabelKey(verdict) {
    const normalized = normalizeGatekeeperVerdict(verdict);
    if (normalized === 'aligned') return 'portfolio.gkVerdictAligned';
    if (normalized === 'severe_flaw') return 'portfolio.gkVerdictSevere';
    return 'portfolio.gkVerdictMinor';
  }

  function gatekeeperStringList(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const item of value) {
      if (typeof item !== 'string') continue;
      const text = item.trim();
      if (text) out.push(text);
    }
    return out.slice(0, 20);
  }

  function normalizeGatekeeperReport(raw) {
    const src = isRecord(raw) ? raw : {};
    const rawFlags = isRecord(src.missingThesisFlags) ? src.missingThesisFlags : {};
    return {
      verdict: normalizeGatekeeperVerdict(src.verdict),
      verdictSummary: typeof src.verdictSummary === 'string' ? src.verdictSummary.trim().slice(0, 500) : '',
      missingThesisFlags: {
        missingPortfolioGoal: rawFlags.missingPortfolioGoal === true,
        missingTradeReasons: rawFlags.missingTradeReasons === true,
        missingHoldingThesis: rawFlags.missingHoldingThesis === true,
        missingInvalidationCondition: rawFlags.missingInvalidationCondition === true,
        hasAnyMissing: rawFlags.hasAnyMissing === true,
      },
      missingDataNotes: gatekeeperStringList(src.missingDataNotes),
      disciplineAndFlaws: gatekeeperStringList(src.disciplineAndFlaws),
      financialsVsThesisGap: gatekeeperStringList(src.financialsVsThesisGap),
      cached: src.cached === true,
      fiscalPeriod: typeof src.fiscalPeriod === 'string' ? src.fiscalPeriod.trim() : '',
      quantglassUsed: src.quantglassUsed === true,
      isClosedPosition: src.isClosedPosition === true,
      market: typeof src.market === 'string' ? src.market.trim().toUpperCase() : '',
      symbol: typeof src.symbol === 'string' ? src.symbol.trim().toUpperCase() : '',
      scope: src.scope === 'all' ? 'all' : 'instrument',
      instrumentCount: Number.isFinite(Number(src.instrumentCount)) ? Number(src.instrumentCount) : 0,
    };
  }

  function buildGatekeeperInstrumentList(portfolio, transactions) {
    const seen = new Set();
    const holdingsOut = [];
    const holdings = portfolio && Array.isArray(portfolio.holdings) ? portfolio.holdings : [];
    for (const h of holdings) {
      if (!isRecord(h) || !MARKETS.includes(h.market)) continue;
      const symbol = typeof h.symbol === 'string' ? h.symbol.trim().toUpperCase() : '';
      if (!symbol) continue;
      const key = quoteKey(h.market, symbol);
      if (seen.has(key)) continue;
      seen.add(key);
      holdingsOut.push({
        key,
        market: h.market,
        symbol,
        name: typeof h.name === 'string' ? h.name : '',
        closed: !(Number(h.quantity) > 0),
      });
    }
    const closedOnly = [];
    const txs = Array.isArray(transactions) ? transactions : [];
    for (const tx of txs) {
      if (!isRecord(tx) || !MARKETS.includes(tx.market)) continue;
      const symbol = typeof tx.symbol === 'string' ? tx.symbol.trim().toUpperCase() : '';
      if (!symbol) continue;
      const key = quoteKey(tx.market, symbol);
      if (seen.has(key)) continue;
      seen.add(key);
      closedOnly.push({
        key,
        market: tx.market,
        symbol,
        name: typeof tx.name === 'string' ? tx.name : '',
        closed: true,
      });
    }
    closedOnly.sort((a, b) => a.key.localeCompare(b.key));
    return holdingsOut.concat(closedOnly);
  }

  function filterGatekeeperTransactions(transactions, market, symbol) {
    const targetSymbol = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
    const indexed = (Array.isArray(transactions) ? transactions : [])
      .map((row, idx) => ({ row, idx }))
      .filter(({ row }) => isRecord(row)
        && row.market === market
        && (typeof row.symbol === 'string' ? row.symbol.trim().toUpperCase() : '') === targetSymbol);
    indexed.sort((a, b) => {
      const byDate = String(b.row.date || '').localeCompare(String(a.row.date || ''));
      if (byDate) return byDate;
      const byCreated = String(b.row.createdAt || '').localeCompare(String(a.row.createdAt || ''));
      if (byCreated) return byCreated;
      return b.idx - a.idx;
    });
    return indexed.map(({ row }) => ({ ...row }));
  }

  const api = {
    MARKETS,
    CURRENCIES,
    MARKET_CURRENCY_MAP,
    DEFAULT_MARKET_MINIMUM_SHARES,
    ALLOCATION_PALETTE,
    CASH_COLOR,
    UNALLOCATED_COLOR,
    quoteKey,
    toYahooSymbol,
    isValidIsoDate,
    isValidIsoTimestamp,
    normalizeInvestmentGoal,
    normalizeHoldingThesis,
    taipeiDate,
    isQuoteStale,
    createManualQuote,
    mergeMarketSnapshot,
    validatePortfolioDocument,
    evaluatePortfolio,
    recommendWholeShareTrade,
    relativeAllocationGap,
    rebalanceAlertLevel,
    targetPriceGapPct,
    targetPriceGapFromCostPct,
    scaleAllocationPercent,
    isDailySnapshot,
    buildDailySnapshot,
    upsertDailySnapshot,
    parseDailyHistory,
    createManualSnapshot,
    deleteDailySnapshot,
    filterHistoryByRange,
    aggregateHistory,
    computeAnnualMatrix,
    createDemoData,
    TX_REASON_CATS,
    PORTFOLIO_GOAL_MAX_LEN,
    HOLDING_THESIS_MAX_LEN,
    round2,
    isValidTransaction,
    parseTransactions,
    validateTransaction,
    applyTransaction,
    updateTransaction,
    deleteTransaction,
    createTransactionId,
    findTransactionById,
    GATEKEEPER_VERDICTS,
    GK_ALL_KEY,
    normalizeGatekeeperVerdict,
    verdictLampClass,
    verdictLabelKey,
    normalizeGatekeeperReport,
    buildGatekeeperInstrumentList,
    filterGatekeeperTransactions,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (global) {
    global.PortfolioEngine = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
