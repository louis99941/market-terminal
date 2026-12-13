/**
 * Independent Portfolio Accounting Workspace UI Controller
 * Renders into #portfolioWorkspace and communicates with /api/portfolio & /api/portfolio/quotes
 * (with localStorage fallback if backend is unreachable).
 */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'investment-platform:portfolio-ledger-v1';

  const state = {
    container: null,
    onReturnToTerminal: null,
    onOpenSymbol: null,
    getWatchlist: null,
    getActiveSymbol: null,
    docClickBound: false,
    persistQueue: null,
    autoFilledName: '',
    resolvedDraft: null,
    resolveSeq: 0,
    mode: 'local', // 'local' | 'demo'
    loading: false,
    refreshing: false,
    saving: false,
    statusMsg: '',
    statusKey: null,
    statusVars: null,
    statusKind: '', // '' | 'ok' | 'err' | 'warn'
    langSubscribed: false,
    editingKey: null, // null or `${market}:${symbol}`
    manualModalKey: null,
    comparisonSort: 'current-desc',
    activeTab: 'overview', // 'overview' | 'transactions' | 'snapshots' | 'gatekeeper'
    txDraft: null,
    txPage: 1,
    txPageSize: 10,
    txFilters: { instrument: '', side: '', reason: '', from: '', to: '' },
    txError: null,
    txErrorKind: '',
    txReverseId: null,
    txReverseNote: '',
    txReverseDate: '',
    txEditId: null,
    txDeleteId: null,
    txSortMode: 'trade', // 'trade' (by tx date) | 'modified' (by last edit)
    txResolvedDraft: null,
    txResolveSeq: 0,
    txAutoFilledName: '',
    txAutoFilledKey: '',
    rangeFilter: '3M', // '1M' | '3M' | '6M' | 'YTD' | '1Y' | 'ALL'
    granularity: '1d', // '1d' | '1wk' | '1mo'
    scrubDate: null,
    pinnedDate: null,
    showAddSnapForm: false,
    historyPage: 0,
    historyPageSize: 10,
    ledger: {
      version: 1,
      updatedAt: null,
      portfolio: {
        holdings: [],
        cash: { TWD: 0, USD: 0, JPY: 0 },
        targetCashWeightPct: 0,
        investmentGoal: { strategy: '', allocationPrinciples: '', updatedAt: null },
      },
      history: [],
      transactions: [],
      quoteCache: { quotes: [], fx: null, fetchedAt: null },
      settings: {
        gapThresholdPct: 5,
        marketMinimumShares: { TW: 1, TWO: 1, US: 1, JP: 100 },
      },
    },
    demo: null,
    gatekeeper: {
      instrumentKey: '',
      focusTxId: '',
      loading: false,
      errorKind: '',
      errorText: '',
      result: null,
      seq: 0,
      progressStage: '',
      progressMessage: '',
      progressLines: [],
      startedAt: 0,
      elapsedSec: 0,
      lastHeartbeatSec: 0,
      timerId: null,
    },
    gkGoalError: '',
    gkGoalDraft: null,
    gkGoalSaveState: 'idle',
    gkGoalSaveTimer: null,
    gkGoalSavePromise: null,
  };

  function E() {
    return global.PortfolioEngine;
  }

  function t(key, vars, fb) {
    if (global.QuantI18n && typeof global.QuantI18n.t === 'function') {
      return global.QuantI18n.t(key, vars, fb);
    }
    let out = typeof fb === 'string' ? fb : String(key || '');
    if (vars && typeof vars === 'object') {
      out = out.replace(/\{([A-Za-z0-9_.-]+)\}/g, (m, k) =>
        Object.prototype.hasOwnProperty.call(vars, k) && vars[k] !== undefined && vars[k] !== null
          ? String(vars[k])
          : m
      );
    }
    return out;
  }

  function numLocale() {
    const lang = global.QuantI18n && typeof global.QuantI18n.getLang === 'function'
      ? global.QuantI18n.getLang()
      : 'zh-Hant';
    if (lang === 'en') return 'en-US';
    if (lang === 'ja') return 'ja-JP';
    if (lang === 'zh-Hans') return 'zh-CN';
    return 'zh-TW';
  }

  function translateSource(src) {
    if (!src) return '';
    if (src === 'K棒即時報價') return t('portfolio.sourceLiveQuote', undefined, src);
    if (src === 'K棒即時匯率') return t('portfolio.sourceLiveFx', undefined, src);
    if (src === 'K棒即時報價 (Yahoo)') return t('portfolio.sourceYahooQuote', undefined, src);
    return src;
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtInt(val) {
    if (val === undefined || val === null || !Number.isFinite(val)) return '—';
    return new Intl.NumberFormat(numLocale(), { maximumFractionDigits: 0 }).format(val);
  }

  function fmtNum(val, maxFrac) {
    if (val === undefined || val === null || !Number.isFinite(val)) return '—';
    return new Intl.NumberFormat(numLocale(), {
      minimumFractionDigits: 0,
      maximumFractionDigits: maxFrac === undefined ? 2 : maxFrac,
    }).format(val);
  }

  function fmtPrice(val, currency) {
    if (val === undefined || val === null || !Number.isFinite(val)) return '—';
    const frac = currency === 'JPY' ? 1 : currency === 'TWD' ? 2 : 2;
    return new Intl.NumberFormat(numLocale(), {
      minimumFractionDigits: 0,
      maximumFractionDigits: frac,
    }).format(val);
  }

  function fmtSignedTwd(val) {
    if (val === undefined || val === null || !Number.isFinite(val)) return '—';
    const sign = val > 0 ? '+' : val < 0 ? '-' : '';
    return `${sign}NT$ ${fmtInt(Math.abs(val))}`;
  }

  function fmtSignedPct(val) {
    if (val === undefined || val === null || !Number.isFinite(val)) return '—';
    const sign = val > 0 ? '+' : val < 0 ? '-' : '';
    return `${sign}${Math.abs(val).toFixed(2)}%`;
  }

  function signClass(val) {
    if (val === undefined || val === null || !Number.isFinite(val) || Math.abs(val) < 1e-9) return 'neu';
    return val > 0 ? 'up' : 'down';
  }

  const NON_PORTFOLIO_SYMBOLS = new Set([
    'TXF', 'TAIEX', 'TWII', 'SOX', 'SPX', 'GSPC', 'NDX', 'DJI', 'N225', 'NK225',
    'NIKKEI', 'NIKKEI225', 'KOSPI', 'KS11', 'USD/TWD', 'USDTWD', 'US10Y', 'TNX',
    'VIX', 'DXY', 'WTI', 'OIL', 'CL', 'GOLD', 'XAU', 'GC', 'BTC', 'BITCOIN',
  ]);

  function foldHalfWidthUpper(raw) {
    return String(raw || '')
      .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
      .replace(/\u3000/g, ' ')
      .trim()
      .toUpperCase();
  }

  function parseKbarSymbol(rawSym, fallbackName) {
    let s = foldHalfWidthUpper(rawSym).replace(/\s*:\s*/g, ':');
    if (!s || NON_PORTFOLIO_SYMBOLS.has(s)) return null;
    if (s.startsWith('^') || s.endsWith('=X') || s.endsWith('=F') || s.endsWith('-USD')) return null;

    let market = 'US';
    let symbol = s;
    let m;

    if ((m = s.match(/^(?:TW|TWSE|TPE):([0-9A-Z]+)$/))) {
      market = 'TW';
      symbol = m[1];
    } else if ((m = s.match(/^(?:TWO|TPEX|OTC):([0-9A-Z]+)$/))) {
      market = 'TWO';
      symbol = m[1];
    } else if ((m = s.match(/^(?:TYO|TSE|JP|JPX):([0-9A-Z]+)$/))) {
      market = 'JP';
      symbol = m[1];
    } else if (s.endsWith('.TWO')) {
      market = 'TWO';
      symbol = s.slice(0, -4);
    } else if (s.endsWith('.TW')) {
      market = 'TW';
      symbol = s.slice(0, -3);
    } else if ((m = s.match(/^([0-9A-Z]{4})\.(?:T|JP|TYO|TSE|JPX)$/))) {
      market = 'JP';
      symbol = m[1];
    } else if (/^\d{4,6}[A-Z]?$/.test(s)) {
      market = 'TW';
      symbol = s;
    } else if (/^\d(?=[0-9A-Z]*[A-Z])[0-9A-Z]{3}$/.test(s)) {
      market = 'JP';
      symbol = s;
    }

    const yahooSymbol = E().toYahooSymbol(market, symbol);
    const qd = global.QuantData;
    const liveAsset = qd && qd.ASSETS ? qd.ASSETS[yahooSymbol] || qd.ASSETS[s] : null;
    const uniItem = qd && Array.isArray(qd.QUICK_UNIVERSE)
      ? qd.QUICK_UNIVERSE.find((u) => u.symbol === yahooSymbol || u.symbol === s)
      : null;
    const resolvedName =
      (uniItem && uniItem.name) ||
      (liveAsset && liveAsset.name && liveAsset.name !== yahooSymbol ? liveAsset.name : '') ||
      (fallbackName && fallbackName !== rawSym ? fallbackName : '') ||
      '';

    return {
      market,
      symbol,
      yahooSymbol,
      name: resolvedName,
    };
  }

  function getCandidateStocks() {
    const eng = E();
    const qd = global.QuantData;
    const byKey = new Map();

    const addCandidate = (rawSym, rawName, tag) => {
      const parsed = parseKbarSymbol(rawSym, rawName);
      if (!parsed) return;
      const key = eng.quoteKey(parsed.market, parsed.symbol);
      const liveAsset = qd && qd.ASSETS ? qd.ASSETS[parsed.yahooSymbol] : null;
      const liveSpot =
        liveAsset && liveAsset.source === 'live' && liveAsset.stats && Number.isFinite(liveAsset.stats.spot) && liveAsset.stats.spot > 0
          ? liveAsset.stats.spot
          : null;
      const existing = byKey.get(key);
      if (existing) {
        if (!existing.name && parsed.name) existing.name = parsed.name;
        if (existing.liveSpot === null && liveSpot !== null) existing.liveSpot = liveSpot;
        return;
      }
      byKey.set(key, {
        ...parsed,
        key,
        tag,
        liveSpot,
        currency: eng.MARKET_CURRENCY_MAP[parsed.market] || 'USD',
      });
    };

    if (typeof state.getActiveSymbol === 'function') {
      const activeSym = state.getActiveSymbol();
      if (activeSym) addCandidate(activeSym, '', t('portfolio.sourceCurrentK', undefined, '目前K棒'));
    }

    if (typeof state.getWatchlist === 'function') {
      const wl = state.getWatchlist() || [];
      wl.forEach((it) => {
        if (it && it.symbol) addCandidate(it.symbol, it.name || '', t('portfolio.sourceWatchlist', undefined, '自選股'));
      });
    }

    if (qd && qd.ASSETS) {
      Object.keys(qd.ASSETS).forEach((sym) => {
        const asset = qd.ASSETS[sym];
        if (asset && asset.source === 'live') {
          addCandidate(sym, asset.name || '', t('portfolio.sourceCache', undefined, 'K棒快取'));
        }
      });
    }

    if (qd && Array.isArray(qd.QUICK_UNIVERSE)) {
      qd.QUICK_UNIVERSE.forEach((u) => {
        if (u && u.symbol) addCandidate(u.symbol, u.name || '', t('portfolio.sourcePopular', undefined, '常用標的'));
      });
    }

    return Array.from(byKey.values());
  }

  // Canonical signature of quoteCache in the shape the server persists
  // (_sanitize_quote_cache keeps only market/symbol/currency/price/asOf/source
  // per quote and base/rates/asOf/source for fx; fetchedAt is excluded).
  // K-bar fresh quotes use source 'K棒即時報價'/'K棒即時匯率' while the server
  // stores 'K棒即時報價 (Yahoo)'/'K棒即時匯率 (Yahoo)', so the trailing
  // ' (Yahoo)' suffix is stripped and quotes are sorted by market:symbol —
  // otherwise an unchanged re-sync would look changed on every activation.
  function quoteCacheSignature(cache) {
    const qc = cache && typeof cache === 'object' ? cache : {};
    const normSource = (s) => String(s || '').trim().replace(/\s*\(Yahoo\)\s*$/, '');
    const byKey = new Map();
    (Array.isArray(qc.quotes) ? qc.quotes : []).forEach((q) => {
      if (!q || typeof q !== 'object') return;
      const market = String(q.market || '').trim().toUpperCase();
      const symbol = String(q.symbol || '').trim().toUpperCase();
      const price = Number(q.price);
      if (!market || !symbol || !Number.isFinite(price) || price <= 0) return;
      byKey.set(`${market}:${symbol}`, {
        market,
        symbol,
        currency: String(q.currency || ''),
        price: Number(price.toFixed(4)),
        asOf: String(q.asOf || ''),
        source: normSource(q.source),
      });
    });
    const quotes = Array.from(byKey.values()).sort((a, b) => `${a.market}:${a.symbol}`.localeCompare(`${b.market}:${b.symbol}`));
    let fx = null;
    if (qc.fx && typeof qc.fx === 'object' && qc.fx.rates && typeof qc.fx.rates === 'object') {
      const rates = {};
      Object.keys(qc.fx.rates)
        .sort()
        .forEach((cur) => {
          const rate = Number(qc.fx.rates[cur]);
          if (Number.isFinite(rate)) rates[cur] = Number(rate.toFixed(6));
        });
      fx = { base: String(qc.fx.base || ''), rates, asOf: String(qc.fx.asOf || ''), source: normSource(qc.fx.source) };
    }
    return JSON.stringify({ quotes, fx });
  }

  function syncQuotesFromKbarCache() {
    if (state.mode !== 'local') return false;
    const qd = global.QuantData;
    const eng = E();
    if (!qd || !qd.ASSETS) return false;

    const holdings = (state.ledger.portfolio && state.ledger.portfolio.holdings) || [];
    const today = eng.taipeiDate();
    const quoteAsOf = (asset) => {
      const rt = Number(asset && asset.regularMarketTime);
      if (Number.isFinite(rt) && rt > 0) return eng.taipeiDate(new Date(rt * 1000));
      const lb = Array.isArray(asset && asset.daily) && asset.daily.length ? asset.daily[asset.daily.length - 1] : null;
      return lb && eng.isValidIsoDate(lb.date) ? lb.date : today;
    };
    const freshQuotes = [];

    holdings.forEach((h) => {
      const base = String(h.symbol || '').trim().toUpperCase();
      if (!base) return;
      const cands =
        h.market === 'TW'
          ? [`${base}.TW`, `${base}.TWO`]
          : h.market === 'TWO'
            ? [`${base}.TWO`, `${base}.TW`]
            : [eng.toYahooSymbol(h.market, base)];

      for (const ysym of cands) {
        const asset = qd.ASSETS[ysym];
        if (asset && asset.source === 'live' && asset.stats && Number.isFinite(asset.stats.spot) && asset.stats.spot > 0) {
          const asOf = quoteAsOf(asset);
          freshQuotes.push({
            market: h.market,
            symbol: base,
            currency: eng.MARKET_CURRENCY_MAP[h.market],
            price: Number(asset.stats.spot.toFixed(4)),
            asOf,
            source: 'K棒即時報價',
          });
          break;
        }
      }
    });

    let freshFx = null;
    const usdAsset = qd.ASSETS['USD/TWD'];
    if (usdAsset && usdAsset.source === 'live' && usdAsset.stats && Number.isFinite(usdAsset.stats.spot) && usdAsset.stats.spot > 0) {
      const asOf = quoteAsOf(usdAsset);
      freshFx = {
        base: 'TWD',
        rates: { TWD: 1, USD: Number(usdAsset.stats.spot.toFixed(6)) },
        asOf,
        source: 'K棒即時匯率',
      };
    }

    if (!freshQuotes.length && !freshFx) return false;

    const prevSignature = quoteCacheSignature(state.ledger.quoteCache);
    const merged = eng.mergeMarketSnapshot(state.ledger.quoteCache, {
      quotes: freshQuotes,
      fx: freshFx,
      errors: (state.ledger.quoteCache && state.ledger.quoteCache.errors) || [],
    });
    if (quoteCacheSignature({ quotes: merged.quotes, fx: merged.fx }) === prevSignature) return false;
    state.ledger.quoteCache = {
      quotes: merged.quotes,
      fx: merged.fx,
      fetchedAt: new Date().toISOString(),
      errors: merged.errors,
    };
    return true;
  }

  function setFormHint(msg, kind) {
    const el = state.container ? state.container.querySelector('#pfFormHint') : null;
    if (!el) return;
    el.textContent = msg;
    el.className = `pane-ts mono${kind ? ' ' + kind : ''}`;
  }

  async function resolveHoldingInput(rawSym, rawMarket, opts) {
    const q = foldHalfWidthUpper(rawSym);
    const mkt = foldHalfWidthUpper(rawMarket || 'AUTO') || 'AUTO';
    if (!q) {
      state.resolvedDraft = null;
      return null;
    }

    const reqKey = `${mkt}:${q}`;
    if (state.resolvedDraft && state.resolvedDraft.rawKey === reqKey && !(opts && opts.force)) {
      return state.resolvedDraft;
    }

    const seq = ++state.resolveSeq;
    const quiet = Boolean(opts && opts.quiet);
    if (!quiet) {
      const mktLabel = mkt === 'AUTO' ? t('portfolio.scanningAuto', undefined, '台股上市櫃 / 美股') : mkt;
      setFormHint(t('portfolio.scanningMarket', { market: mktLabel, query: q }, `正在掃描 ${mktLabel}：${q}…`), '');
    }

    try {
      const resp = await fetch(
        `/api/portfolio/resolve?symbol=${encodeURIComponent(q)}&market=${encodeURIComponent(mkt)}`,
        { cache: 'no-store' }
      );
      const data = await resp.json().catch(() => ({}));
      if (seq !== state.resolveSeq) return null;
      if (!resp.ok || !data || !data.ok) {
        throw new Error((data && data.error) || `HTTP ${resp.status}`);
      }

      const qd = global.QuantData;
      const uniItem =
        qd && Array.isArray(qd.QUICK_UNIVERSE)
          ? qd.QUICK_UNIVERSE.find((u) => u.symbol === data.yahooSymbol || u.symbol === data.symbol)
          : null;
      const resolvedName = (uniItem && uniItem.name) || data.name || data.symbol;

      const draft = {
        rawKey: reqKey,
        market: data.market,
        symbol: data.symbol,
        yahooSymbol: data.yahooSymbol,
        name: resolvedName,
        currency: data.currency,
        price: data.price,
        asOf: data.asOf,
        source: data.source || 'K棒即時報價 (Yahoo)',
      };
      state.resolvedDraft = draft;

      const nameInput = state.container ? state.container.querySelector('#pfHoldName') : null;
      if (nameInput && !state.editingKey) {
        const curName = nameInput.value.trim();
        if (!curName || curName === state.autoFilledName) {
          nameInput.value = resolvedName;
          state.autoFilledName = resolvedName;
        }
      }

      const eng = E();
      const merged = eng.mergeMarketSnapshot(state.ledger.quoteCache, {
        quotes: [
          {
            market: draft.market,
            symbol: draft.symbol,
            currency: draft.currency,
            price: draft.price,
            asOf: draft.asOf,
            source: draft.source,
          },
        ],
        fx: null,
        errors: (state.ledger.quoteCache && state.ledger.quoteCache.errors) || [],
      });
      state.ledger.quoteCache = {
        quotes: merged.quotes,
        fx: merged.fx,
        fetchedAt: new Date().toISOString(),
        errors: merged.errors,
      };

      setFormHint(
        t(
          'portfolio.resolvedPreview',
          {
            market: draft.market,
            symbol: draft.symbol,
            name: draft.name,
            currency: draft.currency,
            price: fmtPrice(draft.price, draft.currency),
          },
          `已辨識：${draft.market}:${draft.symbol} · ${draft.name} · 現價 ${draft.currency} ${fmtPrice(draft.price, draft.currency)}`
        ),
        'up'
      );
      return draft;
    } catch (err) {
      if (seq === state.resolveSeq) {
        state.resolvedDraft = null;
        if (!quiet) {
          setFormHint(
            t('portfolio.unresolvedHint', { query: q }, `無法自動辨識 ${q}（若為日股請將市場改為 JP）`),
            'down'
          );
        }
      }
      return null;
    }
  }

  function setTxFormHint(msg, kind) {
    const el = state.container ? state.container.querySelector('#pfTxFormHint') : null;
    if (!el) return;
    el.textContent = msg;
    el.className = `pane-ts mono pf-tx-hint${kind ? ' ' + kind : ''}`;
  }

  async function resolveTxInput(rawSym, rawMarket, opts) {
    const q = foldHalfWidthUpper(rawSym);
    const mkt = foldHalfWidthUpper(rawMarket || 'AUTO') || 'AUTO';
    if (!q) {
      state.txResolvedDraft = null;
      return null;
    }
    const reqKey = `${mkt}:${q}`;
    if (state.txResolvedDraft && state.txResolvedDraft.rawKey === reqKey && !(opts && opts.force)) {
      return state.txResolvedDraft;
    }
    const seq = ++state.txResolveSeq;
    const quiet = Boolean(opts && opts.quiet);
    if (!quiet) {
      const mktLabel = mkt === 'AUTO' ? t('portfolio.scanningAuto', undefined, '台股上市櫃 / 美股') : mkt;
      setTxFormHint(t('portfolio.scanningMarket', { market: mktLabel, query: q }, `正在掃描 ${mktLabel}：${q}…`), '');
    }
    try {
      const resp = await fetch(`/api/portfolio/resolve?symbol=${encodeURIComponent(q)}&market=${encodeURIComponent(mkt)}`, { cache: 'no-store' });
      const data = await resp.json().catch(() => ({}));
      if (seq !== state.txResolveSeq) return null;
      if (!resp.ok || !data || !data.ok) throw new Error((data && data.error) || `HTTP ${resp.status}`);
      const qd = global.QuantData;
      const uniItem = qd && Array.isArray(qd.QUICK_UNIVERSE) ? qd.QUICK_UNIVERSE.find((u) => u.symbol === data.yahooSymbol || u.symbol === data.symbol) : null;
      const resolvedName = (uniItem && uniItem.name) || data.name || data.symbol;
      const draft = { rawKey: reqKey, market: data.market, symbol: data.symbol, yahooSymbol: data.yahooSymbol, name: resolvedName, currency: data.currency, price: data.price, asOf: data.asOf, source: data.source || 'K棒即時報價 (Yahoo)' };
      state.txResolvedDraft = draft;
      const nameInput = state.container ? state.container.querySelector('#pfTxName') : null;
      if (nameInput) {
        const curName = nameInput.value.trim();
        const resolvedKey = `${draft.market}:${draft.symbol}`;
        const nameIsAutoForOther = Boolean(state.txAutoFilledName) && curName === state.txAutoFilledName && state.txAutoFilledKey !== resolvedKey;
        if (!curName || curName === state.txAutoFilledName || nameIsAutoForOther) {
          nameInput.value = resolvedName;
          state.txAutoFilledName = resolvedName;
          state.txAutoFilledKey = resolvedKey;
          state.txDraft = { ...(state.txDraft && typeof state.txDraft === 'object' ? state.txDraft : {}), name: resolvedName };
        }
      }
      const merged = E().mergeMarketSnapshot(state.ledger.quoteCache, { quotes: [{ market: draft.market, symbol: draft.symbol, currency: draft.currency, price: draft.price, asOf: draft.asOf, source: draft.source }], fx: null, errors: (state.ledger.quoteCache && state.ledger.quoteCache.errors) || [] });
      state.ledger.quoteCache = { quotes: merged.quotes, fx: merged.fx, fetchedAt: new Date().toISOString(), errors: merged.errors };
      setTxFormHint(t('portfolio.resolvedPreview', { market: draft.market, symbol: draft.symbol, name: draft.name, currency: draft.currency, price: fmtPrice(draft.price, draft.currency) }, `已辨識：${draft.market}:${draft.symbol} · ${draft.name} · 現價 ${draft.currency} ${fmtPrice(draft.price, draft.currency)}`), 'up');
      return draft;
    } catch (err) {
      if (seq === state.txResolveSeq) {
        state.txResolvedDraft = null;
        const nameInput = state.container ? state.container.querySelector('#pfTxName') : null;
        if (nameInput) {
          const curName = nameInput.value.trim();
          if (curName && curName === state.txAutoFilledName) {
            state.txAutoFilledName = '';
            state.txAutoFilledKey = '';
            state.txDraft = { ...(state.txDraft && typeof state.txDraft === 'object' ? state.txDraft : {}), name: curName };
          }
        }
        if (!quiet) setTxFormHint(t('portfolio.unresolvedHint', { query: q }, `無法自動辨識 ${q}（若為日股請將市場改為 JP）`), 'down');
      }
      return null;
    }
  }

  function txLatestQuotePrice(market, symbol) {
    if (!market || !symbol) return null;
    const eng = E();
    const base = foldHalfWidthUpper(symbol);
    const qd = global.QuantData;
    if (qd && qd.ASSETS) {
      const cands = market === 'TW' ? [`${base}.TW`, `${base}.TWO`] : market === 'TWO' ? [`${base}.TWO`, `${base}.TW`] : [eng.toYahooSymbol(market, base)];
      for (const ysym of cands) {
        const asset = qd.ASSETS[ysym];
        if (asset && asset.source === 'live' && asset.stats && Number.isFinite(asset.stats.spot) && asset.stats.spot > 0) return Number(asset.stats.spot);
      }
    }
    const snap = activeData().snapshot;
    const quotes = snap && Array.isArray(snap.quotes) ? snap.quotes : [];
    const key = eng.quoteKey(market, base);
    const hit = quotes.find((q) => q && eng.quoteKey(q.market, q.symbol) === key && Number.isFinite(Number(q.price)) && Number(q.price) > 0);
    return hit ? Number(hit.price) : null;
  }

  function activeData() {
    if (state.mode === 'demo') {
      if (!state.demo) state.demo = E().createDemoData();
      return {
        portfolio: state.demo.portfolio,
        snapshot: state.demo.snapshot,
        history: state.demo.history,
        transactions: state.demo.transactions || [],
        settings: state.ledger.settings,
      };
    }
    return {
      portfolio: state.ledger.portfolio,
      snapshot: state.ledger.quoteCache || { quotes: [], fx: null, errors: [] },
      history: state.ledger.history || [],
      transactions: state.ledger.transactions || [],
      settings: state.ledger.settings,
    };
  }

  function saveLocalBackup() {
    try {
      global.localStorage.setItem(STORAGE_KEY, JSON.stringify(state.ledger));
    } catch {
      // Ignore quota errors
    }
  }

  function loadLocalBackup() {
    try {
      const raw = global.localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function normalizeLedger(raw) {
    const eng = E();
    const def = {
      version: 1,
      updatedAt: null,
      portfolio: { holdings: [], cash: { TWD: 0, USD: 0, JPY: 0 }, targetCashWeightPct: 0, investmentGoal: eng.normalizeInvestmentGoal(undefined) },
      history: [],
      transactions: [],
      quoteCache: { quotes: [], fx: null, fetchedAt: null },
      settings: { gapThresholdPct: 5, marketMinimumShares: { ...eng.DEFAULT_MARKET_MINIMUM_SHARES } },
    };
    if (!raw || typeof raw !== 'object') return def;

    const p = raw.portfolio && typeof raw.portfolio === 'object' ? raw.portfolio : {};
    const cash = p.cash && typeof p.cash === 'object' ? p.cash : {};
    const portfolio = {
      holdings: Array.isArray(p.holdings)
        ? p.holdings.map((h) => {
            if (!h || typeof h !== 'object') return { ...h };
            const mapped = { ...h };
            const normalizedThesis = eng.normalizeHoldingThesis(h);
            const hasThesisKey =
              'thesis' in h || 'invalidationCondition' in h || 'thesisUpdatedAt' in h;
            const hasMeaningfulThesis =
              normalizedThesis.thesis !== '' ||
              normalizedThesis.invalidationCondition !== '' ||
              normalizedThesis.thesisUpdatedAt !== null;
            if (hasThesisKey || hasMeaningfulThesis) {
              mapped.thesis = normalizedThesis.thesis;
              mapped.invalidationCondition = normalizedThesis.invalidationCondition;
              mapped.thesisUpdatedAt = normalizedThesis.thesisUpdatedAt;
            }
            return mapped;
          })
        : [],
      cash: {
        TWD: Number.isFinite(Number(cash.TWD)) && Number(cash.TWD) >= 0 ? Number(cash.TWD) : 0,
        USD: Number.isFinite(Number(cash.USD)) && Number(cash.USD) >= 0 ? Number(cash.USD) : 0,
        JPY: Number.isFinite(Number(cash.JPY)) && Number(cash.JPY) >= 0 ? Number(cash.JPY) : 0,
      },
      targetCashWeightPct:
        Number.isFinite(Number(p.targetCashWeightPct)) && Number(p.targetCashWeightPct) >= 0
          ? Number(p.targetCashWeightPct)
          : 0,
      investmentGoal: eng.normalizeInvestmentGoal(p.investmentGoal),
    };

    const qc = raw.quoteCache && typeof raw.quoteCache === 'object' ? raw.quoteCache : {};
    const quoteCache = {
      quotes: Array.isArray(qc.quotes) ? qc.quotes : [],
      fx: qc.fx || null,
      fetchedAt: qc.fetchedAt || null,
      errors: Array.isArray(qc.errors) ? qc.errors : [],
    };

    const st = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
    const gap = Number(st.gapThresholdPct);
    const minSh = st.marketMinimumShares && typeof st.marketMinimumShares === 'object' ? st.marketMinimumShares : {};
    const settings = {
      gapThresholdPct: Number.isFinite(gap) && gap >= 0.1 && gap <= 10000 ? gap : 5,
      marketMinimumShares: {
        TW: Number.isInteger(minSh.TW) && minSh.TW >= 1 ? minSh.TW : 1,
        TWO: Number.isInteger(minSh.TWO) && minSh.TWO >= 1 ? minSh.TWO : 1,
        US: Number.isInteger(minSh.US) && minSh.US >= 1 ? minSh.US : 1,
        JP: Number.isInteger(minSh.JP) && minSh.JP >= 1 ? minSh.JP : 100,
      },
    };

    return {
      version: Number.isInteger(raw.version) ? raw.version : 1,
      updatedAt: raw.updatedAt || null,
      portfolio,
      history: eng.parseDailyHistory(raw.history),
      transactions: eng.parseTransactions(raw.transactions),
      quoteCache,
      settings,
    };
  }

  function maybeRecordDailySnapshot(valuation) {
    if (state.mode !== 'local') return false;
    const eng = E();
    const snapData = state.ledger.quoteCache;
    const fxRates = snapData && snapData.fx ? snapData.fx.rates : undefined;
    const today = eng.taipeiDate();
    const existing = state.ledger.history.find((h) => h.date === today);
    const next = eng.buildDailySnapshot(
      valuation,
      today,
      state.ledger.portfolio.cash,
      fxRates,
      existing && existing.note ? existing.note : undefined
    );
    if (!next) return false;

    if (existing && JSON.stringify(existing) === JSON.stringify(next)) return false;
    state.ledger.history = eng.upsertDailySnapshot(state.ledger.history, next);
    return true;
  }

  async function fetchLedgerFromServer() {
    state.loading = true;
    render();
    try {
      const resp = await fetch('/api/portfolio', { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (data && data.ok) {
        state.ledger = normalizeLedger(data);
        const syncedChanged = syncQuotesFromKbarCache();
        const evalRes = E().evaluatePortfolio(state.ledger.portfolio, state.ledger.quoteCache);
        if (maybeRecordDailySnapshot(evalRes)) {
          saveLocalBackup();
          void persistLedger({ silent: true });
        } else {
          saveLocalBackup();
          if (syncedChanged && evalRes.complete) void persistLedger({ silent: true });
        }
        setStatusKey('portfolio.loadedFromBackend', null, '已從本機後端載入帳本', 'ok');
        if (state.mode === 'local' && (state.ledger.portfolio.holdings || []).length > 0 && !evalRes.complete) {
          void refreshMarketQuotes();
        }
      }
    } catch {
      const backup = loadLocalBackup();
      if (backup) {
        state.ledger = normalizeLedger(backup);
        setStatusKey('portfolio.offlineCached', null, '後端離線，已載入瀏覽器暫存帳本', 'warn');
      } else {
        setStatusKey('portfolio.offlineNew', null, '後端尚未連線（可先使用示範模式或新增持股）', 'warn');
      }
    } finally {
      state.loading = false;
      render();
    }
  }

  // Serialize ledger writes: a queued persist reads state.ledger when it
  // actually runs (never a stale snapshot captured earlier), so overlapping
  // callers (onActivate sync persist vs. refreshMarketQuotes vs. user save)
  // cannot write out of order or clobber a newer ledger with an older one.
  function persistLedger(opts) {
    const run = () => persistLedgerLocked(opts);
    const queued = (state.persistQueue || Promise.resolve()).then(run, run);
    state.persistQueue = queued.then(
      () => {},
      () => {}
    );
    return queued;
  }

  async function persistLedgerLocked(opts) {
    const silent = Boolean(opts && opts.silent);
    const skipRender = Boolean(opts && opts.skipRender);
    if (state.mode !== 'local') return true;
    const eng = E();
    const errs = eng.validatePortfolioDocument(state.ledger.portfolio);
    if (errs.length) {
      setStatus(errs[0], 'err');
      if (!skipRender) render();
      return false;
    }

    const evalRes = eng.evaluatePortfolio(state.ledger.portfolio, state.ledger.quoteCache);
    maybeRecordDailySnapshot(evalRes);
    saveLocalBackup();

    state.saving = true;
    if (!silent && !skipRender) render();
    try {
      const resp = await fetch('/api/portfolio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          portfolio: state.ledger.portfolio,
          history: state.ledger.history,
          transactions: state.ledger.transactions,
          quoteCache: state.ledger.quoteCache,
          settings: state.ledger.settings,
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${resp.status}`);
      }
      state.ledger = normalizeLedger(data);
      saveLocalBackup();
      if (!silent) setStatusKey('portfolio.savedToLedger', null, '帳本已儲存至 portfolio_ledger.json', 'ok');
      return true;
      } catch (err) {
        if (!silent) {
          const msg = err && err.message ? err.message : String(err);
          const isTxReject = /transaction|明細|交易|invalid.*row|row.*invalid/i.test(msg) && !/too large|exceeds|過大|413|payload/i.test(msg);
          const isOversize = /too large|exceeds|過大| oversize|413|payload/i.test(msg);
          if (/413/.test(msg) || isOversize) {
            setStatusKey('portfolio.txOversize', { msg }, `帳本過大，伺服器拒絕儲存：${msg}`, 'err');
          } else if (isTxReject || /400/.test(msg)) {
            setStatusKey('portfolio.txSaveRejected', { msg }, `伺服器拒絕儲存：${msg}`, 'err');
          } else {
            setStatusKey(
              'portfolio.saveFailedCached',
              { msg },
              `後端儲存失敗（已暫存瀏覽器）：${msg}`,
              'warn'
            );
          }
        }
        return false;
    } finally {
      state.saving = false;
      if (!skipRender) render();
    }
  }

  function formatGoalDateTime(iso) {
    if (!iso) return null;
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return {
      localDate: `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`,
      time: `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`,
    };
  }

  function formatGoalStatusText(goal) {
    if (state.mode !== 'local') {
      return goal && goal.updatedAt
        ? t('portfolio.gkGoalUpdatedAt', { date: String(goal.updatedAt).slice(0, 10) }, '最後更新：' + String(goal.updatedAt).slice(0, 10))
        : '';
    }
    if (state.gkGoalSaveState === 'saving') {
      return t('portfolio.gkGoalSaving', undefined, '儲存中…');
    }
    if (state.gkGoalSaveState === 'dirty') {
      return t('portfolio.gkGoalUnsaved', undefined, '尚未儲存（將自動儲存）');
    }
    if (state.gkGoalSaveState === 'saved' && goal && goal.updatedAt) {
      const fmt = formatGoalDateTime(goal.updatedAt);
      if (fmt && fmt.time) {
        return t('portfolio.gkGoalAutoSaved', { time: fmt.time }, '已自動儲存 · ' + fmt.time);
      }
    }
    return goal && goal.updatedAt
      ? t('portfolio.gkGoalUpdatedAt', { date: String(goal.updatedAt).slice(0, 10) }, '最後更新：' + String(goal.updatedAt).slice(0, 10))
      : '';
  }

  function updateGoalStatusDom() {
    const c = state.container;
    if (!c) return;
    const eng = E();
    const goal = eng.normalizeInvestmentGoal(state.ledger.portfolio && state.ledger.portfolio.investmentGoal);
    const updatedEl = c.querySelector('#pfGkGoalUpdatedAt');
    if (updatedEl) {
      updatedEl.textContent = formatGoalStatusText(goal);
      updatedEl.dataset.saveState = state.gkGoalSaveState || 'idle';
    }
    const errEl = c.querySelector('#pfGkGoalError');
    if (errEl) {
      if (state.gkGoalError) {
        errEl.className = 'pf-tx-error-text mono';
        errEl.setAttribute('role', 'alert');
        errEl.textContent = state.gkGoalError;
      } else {
        errEl.className = '';
        errEl.removeAttribute('role');
        errEl.textContent = '';
      }
    }
  }

  async function saveInvestmentGoal(opts) {
    const source = (opts && opts.source) || 'manual';
    if (state.gkGoalSaveTimer) {
      clearTimeout(state.gkGoalSaveTimer);
      state.gkGoalSaveTimer = null;
    }
    if (state.mode !== 'local') {
      if (source === 'manual') {
        setStatusKey('portfolio.gkGoalDemoHint', null, '示範模式不儲存，請切換至本機帳本', 'warn');
        render();
      }
      return false;
    }
    if (source === 'manual' && state.gkGoalSavePromise) {
      await state.gkGoalSavePromise;
    }
    const eng = E();
    const c = state.container;
    const stratEl = c ? c.querySelector('#pfGkGoalStrategy') : null;
    const allocEl = c ? c.querySelector('#pfGkGoalAllocation') : null;
    const prevGoal = eng.normalizeInvestmentGoal(state.ledger.portfolio.investmentGoal);
    const rawStrategy = stratEl
      ? stratEl.value
      : (state.gkGoalDraft ? state.gkGoalDraft.strategy : prevGoal.strategy);
    const rawAllocation = allocEl
      ? allocEl.value
      : (state.gkGoalDraft ? state.gkGoalDraft.allocationPrinciples : prevGoal.allocationPrinciples);
    const strategy = String(rawStrategy || '').trim();
    const allocationPrinciples = String(rawAllocation || '').trim();
    const changed = strategy !== prevGoal.strategy || allocationPrinciples !== prevGoal.allocationPrinciples;

    if (!changed) {
      state.gkGoalDraft = null;
      state.gkGoalError = '';
      state.gkGoalSaveState = prevGoal.updatedAt ? 'saved' : 'idle';
      if (source === 'manual') {
        setStatusKey('portfolio.gkGoalSaved', null, '投資目標已儲存', 'ok');
        render();
      } else {
        updateGoalStatusDom();
      }
      return true;
    }

    const nextGoal = {
      strategy,
      allocationPrinciples,
      updatedAt: new Date().toISOString(),
    };
    const nextPortfolio = { ...state.ledger.portfolio, investmentGoal: nextGoal };
    const errs = eng.validatePortfolioDocument(nextPortfolio);
    if (errs.length) {
      state.gkGoalError = errs[0];
      state.gkGoalSaveState = 'error';
      setStatus(errs[0], 'err');
      if (source === 'manual') render();
      else updateGoalStatusDom();
      return false;
    }

    state.ledger.portfolio = nextPortfolio;
    state.gkGoalSaveState = 'saving';
    state.gkGoalError = '';
    updateGoalStatusDom();

    const savePromise = persistLedger({ silent: true, skipRender: source !== 'manual' });
    state.gkGoalSavePromise = savePromise;
    let saved = false;
    try {
      saved = await savePromise;
    } finally {
      if (state.gkGoalSavePromise === savePromise) {
        state.gkGoalSavePromise = null;
      }
    }

    const draftChangedDuringSave = Boolean(
      state.gkGoalDraft &&
      (state.gkGoalDraft.strategy.trim() !== strategy ||
       state.gkGoalDraft.allocationPrinciples.trim() !== allocationPrinciples)
    );

    if (saved) {
      if (draftChangedDuringSave) {
        state.gkGoalSaveState = 'dirty';
        state.gkGoalSaveTimer = setTimeout(() => { void saveInvestmentGoal({ source: 'auto' }); }, 800);
        if (source === 'manual') render();
        else updateGoalStatusDom();
      } else {
        state.gkGoalDraft = null;
        state.gkGoalSaveState = 'saved';
        state.gkGoalError = '';
        if (source === 'manual') {
          setStatusKey('portfolio.gkGoalSaved', null, '投資目標已儲存', 'ok');
          render();
        } else {
          updateGoalStatusDom();
        }
      }
      return true;
    }

    state.gkGoalDraft = state.gkGoalDraft || { strategy: rawStrategy, allocationPrinciples: rawAllocation };
    state.gkGoalSaveState = 'error';
    state.gkGoalError = t('portfolio.gkGoalSaveFailed', undefined, '儲存失敗，請稍後再試');
    if (source === 'manual') render();
    else updateGoalStatusDom();
    return false;
  }

  function stopGatekeeperProgressTimer() {
    if (state.gatekeeper.timerId) {
      clearInterval(state.gatekeeper.timerId);
      state.gatekeeper.timerId = null;
    }
  }

  function formatElapsedClock(sec) {
    const total = Math.max(0, Math.floor(Number(sec) || 0));
    if (total < 60) return `${total}s`;
    const mins = Math.floor(total / 60);
    const rem = total % 60;
    return `${mins}m ${String(rem).padStart(2, '0')}s`;
  }

  function buildGatekeeperElapsedText(gk) {
    const elapsedStr = formatElapsedClock(gk.elapsedSec);
    const baseText = t('portfolio.gkElapsed', { elapsed: elapsedStr }, `已耗時 ${elapsedStr}`);
    if (gk.lastHeartbeatSec > 0) {
      const hbStr = formatElapsedClock(gk.lastHeartbeatSec);
      return `${baseText} · ${t('portfolio.gkStreamHeartbeat', { elapsed: hbStr }, `後端活躍 ${hbStr}`)}`;
    }
    return baseText;
  }

  function renderGatekeeperStreamLinesHtml(lines) {
    return (lines || []).map((line) => (
      `<div class="pf-gk-stream-line"><span class="pf-gk-stream-ts">[${escapeHtml(formatElapsedClock(line.elapsedSec))}]</span><span class="pf-gk-stream-msg">${escapeHtml(line.message || '')}</span></div>`
    )).join('');
  }

  function updateGatekeeperProgressDom() {
    const c = state.container;
    if (!c) return;
    const gk = state.gatekeeper;
    const statusTextEl = c.querySelector('#pfGkStatusText');
    if (statusTextEl) {
      statusTextEl.textContent = gk.progressMessage || t('portfolio.gkReviewing', undefined, '審查中…（連線後端串流進度）');
    }
    const elapsedEl = c.querySelector('#pfGkElapsed');
    if (elapsedEl) {
      elapsedEl.textContent = buildGatekeeperElapsedText(gk);
    }
    const logEl = c.querySelector('#pfGkStreamLog');
    if (logEl) {
      logEl.innerHTML = renderGatekeeperStreamLinesHtml(gk.progressLines);
      logEl.scrollTop = logEl.scrollHeight;
    }
  }

  async function runGatekeeperReview(forceRefresh) {
    if (state.gatekeeper.loading) return;
    if (state.mode === 'local' && state.gkGoalDraft) {
      await saveInvestmentGoal({ source: 'flush' });
    }
    const isAllScope = state.gatekeeper.instrumentKey === GK_ALL_KEY;
    const parts = state.gatekeeper.instrumentKey && !isAllScope ? state.gatekeeper.instrumentKey.split(':') : [];
    const market = parts[0] || '';
    const symbol = parts.slice(1).join(':') || '';
    if (!isAllScope && (!market || !symbol)) {
      state.gatekeeper.errorKind = 'failed';
      state.gatekeeper.errorText = t('portfolio.gkSelectInstrumentFirst', undefined, '請先選擇審查標的');
      render();
      return;
    }
    const settings = loadGatekeeperLlmSettings();
    if (!settings.apiKey.trim()) {
      state.gatekeeper.errorKind = 'no_key';
      state.gatekeeper.errorText = '';
      render();
      return;
    }
    const gateway = global.QuantData;
    if (!gateway || typeof gateway.fetchDisciplineGatekeeperReview !== 'function') {
      state.gatekeeper.errorKind = 'failed';
      state.gatekeeper.errorText = t('portfolio.gkReviewFailed', undefined, '紀律審查失敗') + ': QuantData unavailable';
      render();
      return;
    }
    stopGatekeeperProgressTimer();
    const seq = ++state.gatekeeper.seq;
    const initialMsg = t('portfolio.gkStreamConnecting', undefined, '正在連線至後端並初始化審查…');
    state.gatekeeper.loading = true;
    state.gatekeeper.errorKind = '';
    state.gatekeeper.errorText = '';
    state.gatekeeper.progressStage = 'init';
    state.gatekeeper.progressMessage = initialMsg;
    state.gatekeeper.progressLines = [{ elapsedSec: 0, message: initialMsg }];
    state.gatekeeper.startedAt = Date.now();
    state.gatekeeper.elapsedSec = 0;
    state.gatekeeper.lastHeartbeatSec = 0;
    render();
    state.gatekeeper.timerId = setInterval(() => {
      if (seq !== state.gatekeeper.seq || !state.gatekeeper.loading) {
        stopGatekeeperProgressTimer();
        return;
      }
      state.gatekeeper.elapsedSec = Math.max(0, Math.floor((Date.now() - state.gatekeeper.startedAt) / 1000));
      updateGatekeeperProgressDom();
    }, 1000);
    const payload = {
      market,
      symbol,
      scope: isAllScope ? 'all' : 'instrument',
      focusTxId: isAllScope ? null : (state.gatekeeper.focusTxId || null),
      lang: global.QuantI18n && typeof global.QuantI18n.getLang === 'function' ? global.QuantI18n.getLang() : 'zh-Hant',
      forceRefresh: Boolean(forceRefresh),
      baseUrl: settings.baseUrl,
      model: settings.model,
      apiKey: settings.apiKey,
      onProgress: (ev) => {
        if (seq !== state.gatekeeper.seq || !ev || typeof ev !== 'object') return;
        const sec = Number.isFinite(Number(ev.elapsedSec))
          ? Math.max(0, Math.floor(Number(ev.elapsedSec)))
          : Math.max(0, Math.floor((Date.now() - state.gatekeeper.startedAt) / 1000));
        state.gatekeeper.elapsedSec = Math.max(state.gatekeeper.elapsedSec, sec);
        if (ev.type === 'heartbeat') {
          state.gatekeeper.lastHeartbeatSec = sec;
          updateGatekeeperProgressDom();
          return;
        }
        if (ev.type === 'progress') {
          const msg = String(ev.message || '').trim();
          if (ev.stage) state.gatekeeper.progressStage = String(ev.stage);
          if (msg) {
            state.gatekeeper.progressMessage = msg;
            const prev = state.gatekeeper.progressLines;
            if (!prev.length || prev[prev.length - 1].message !== msg) {
              prev.push({ elapsedSec: sec, message: msg });
              if (prev.length > 40) prev.shift();
            }
          }
          state.gatekeeper.lastHeartbeatSec = sec;
          updateGatekeeperProgressDom();
        }
      },
    };
    if (state.mode === 'demo') {
      const demoData = activeData();
      payload.demoLedger = { portfolio: demoData.portfolio, transactions: demoData.transactions };
    }
    const result = await gateway.fetchDisciplineGatekeeperReview(payload);
    if (seq !== state.gatekeeper.seq) return;
    stopGatekeeperProgressTimer();
    state.gatekeeper.loading = false;
    const eng2 = E();
    if (result && result.ok) {
      state.gatekeeper.result = eng2.normalizeGatekeeperReport(result);
      state.gatekeeper.errorKind = '';
      state.gatekeeper.errorText = '';
    } else {
      state.gatekeeper.result = null;
      state.gatekeeper.errorKind = 'failed';
      state.gatekeeper.errorText = result && result.error ? String(result.error) : t('portfolio.gkReviewFailed', undefined, '紀律審查失敗');
    }
    render();
  }

  async function refreshMarketQuotes() {
    if (state.mode !== 'local' || state.refreshing) return;
    const eng = E();
    const instruments = (state.ledger.portfolio.holdings || []).map((h) => ({
      market: h.market,
      symbol: h.symbol,
    }));
    state.refreshing = true;
    setStatusKey('portfolio.updatingQuotes', null, '正在向 Yahoo Finance 更新最新報價與匯率…', '');
    render();

    try {
      const resp = await fetch('/api/portfolio/quotes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruments }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${resp.status}`);
      }
      const merged = eng.mergeMarketSnapshot(state.ledger.quoteCache, {
        quotes: data.quotes || [],
        fx: data.fx || null,
        errors: data.errors || [],
      });
      state.ledger.quoteCache = {
        quotes: merged.quotes,
        fx: merged.fx,
        fetchedAt: data.fetchedAt || new Date().toISOString(),
        errors: data.errors || [],
      };
      const evalRes = eng.evaluatePortfolio(state.ledger.portfolio, state.ledger.quoteCache);
      if (maybeRecordDailySnapshot(evalRes)) {
        await persistLedger({ silent: true });
      } else {
        saveLocalBackup();
      }
      if (data.rateLimited) {
        setStatusKey('portfolio.rateLimited429', null, '行情來源速率受限 (HTTP 429)，已保留先前快取報價', 'warn');
      } else if (data.errors && data.errors.length) {
        setStatusKey(
          'portfolio.updatedWithErrors',
          { count: data.errors.length },
          `已更新報價，但有 ${data.errors.length} 項提醒`,
          'warn'
        );
      } else {
        setStatusKey('portfolio.quotesUpdated', null, '報價與匯率已更新', 'ok');
      }
    } catch (err) {
      setStatusKey(
        'portfolio.updateFailedCached',
        { msg: err.message },
        `更新行情失敗（已保留舊快取）：${err.message}`,
        'err'
      );
    } finally {
      state.refreshing = false;
      render();
    }
  }

  function setStatus(msg, kind) {
    state.statusMsg = msg || '';
    state.statusKey = null;
    state.statusVars = null;
    state.statusKind = kind || '';
    state.txError = null;
  }

  function setStatusKey(key, vars, fb, kind) {
    state.statusKey = key;
    state.statusVars = vars || null;
    state.statusMsg = t(key, vars, fb);
    state.statusKind = kind || '';
    state.txError = null;
  }

  function activeStatusMessage() {
    if (state.txError) return t(state.txError.key, state.txError.vars, state.txError.fb);
    if (state.statusKey) {
      return t(state.statusKey, state.statusVars, state.statusMsg);
    }
    return state.statusMsg;
  }

  function buildPieGradient(slices, total) {
    if (total <= 0 || !slices.length) return 'var(--bg-hover)';
    let cur = 0;
    const stops = slices.map((s) => {
      const start = (cur / total) * 100;
      cur += s.pct;
      const end = (cur / total) * 100;
      return `${s.color} ${start.toFixed(2)}% ${end.toFixed(2)}%`;
    });
    return `conic-gradient(${stops.join(', ')})`;
  }

  function buildPieLabels(slices, total, size) {
    let start = 0;
    const candidates = [];
    slices.forEach((slice, order) => {
      const midpoint = start + slice.pct / 2;
      start += slice.pct;
      if (total <= 0 || slice.pct / total < 0.08) return;
      const angle = (midpoint / total) * Math.PI * 2 - Math.PI / 2;
      const fullLabel = String(slice.shortLabel || slice.name || '');
      const label = fullLabel.length > 5 ? `${fullLabel.slice(0, 4)}…` : fullLabel;
      const width = Math.max(label.length * 5.5, 29);
      const radius = size * (order % 2 === 0 ? 0.35 : 0.45);
      candidates.push({
        slice,
        x: Math.max(width / 2 + 2, Math.min(size - width / 2 - 2, size / 2 + Math.cos(angle) * radius)),
        y: Math.max(16, Math.min(size - 16, size / 2 + Math.sin(angle) * radius)),
        label,
        order,
        width,
      });
    });
    const placed = [];
    candidates
      .slice()
      .sort((a, b) => b.slice.pct - a.slice.pct)
      .forEach((cand) => {
        const overlaps = placed.some(
          (other) =>
            Math.abs(cand.x - other.x) < (cand.width + other.width) / 2 + 2 &&
            Math.abs(cand.y - other.y) < 20
        );
        if (!overlaps) placed.push(cand);
      });
    return placed.sort((a, b) => a.order - b.order);
  }

  function renderAllocationPreviewHtml(evaluation, settings) {
    const eng = E();
    const holdings = evaluation.holdings || [];
    const totalAssetsTwd = evaluation.totalAssetsTwd || 0;
    const totalCashTwd = evaluation.totalCashTwd;
    const complete = Boolean(evaluation.complete);
    const cashTargetWeightPct = evaluation.cashTargetWeightPct || 0;
    const gapThreshold = settings.gapThresholdPct || 5;
    const minSharesMap = settings.marketMinimumShares || eng.DEFAULT_MARKET_MINIMUM_SHARES;

    const colorMap = new Map();
    holdings.forEach((h, i) => {
      const key = eng.quoteKey(h.instrument.market, h.instrument.symbol);
      const color =
        i < eng.ALLOCATION_PALETTE.length
          ? eng.ALLOCATION_PALETTE[i]
          : `hsl(${(i * 137.5) % 360}, 65%, 52%)`;
      colorMap.set(key, color);
    });

    const targetSlices = [];
    let targetSum = 0;
    holdings.forEach((h) => {
      const pct = h.instrument.targetWeightPct || 0;
      if (pct > 0) {
        targetSum += pct;
        const key = eng.quoteKey(h.instrument.market, h.instrument.symbol);
        targetSlices.push({
          id: key,
          name: h.instrument.name || h.instrument.symbol,
          shortLabel: h.instrument.symbol,
          pct,
          color: colorMap.get(key) || '#94a3b8',
        });
      }
    });
    const cashLabel = t('portfolio.cash', undefined, '現金');
    const unallocatedLabel = t('portfolio.unallocated', undefined, '未配置');
    const unallocatedTarget = Math.max(0, 100 - targetSum - cashTargetWeightPct);
    if (cashTargetWeightPct > 0) {
      targetSlices.push({ id: '__cash__', name: cashLabel, pct: cashTargetWeightPct, color: eng.CASH_COLOR });
    }
    if (unallocatedTarget > 0) {
      targetSlices.push({ id: '__unallocated__', name: unallocatedLabel, pct: unallocatedTarget, color: eng.UNALLOCATED_COLOR });
    }

    const isCurrentValid = complete && totalAssetsTwd > 0;
    const currentSlices = [];
    if (isCurrentValid) {
      holdings.forEach((h) => {
        const pct = h.currentWeightPct ?? (h.currentValueTwd != null ? (h.currentValueTwd / totalAssetsTwd) * 100 : 0);
        if (pct > 0) {
          const key = eng.quoteKey(h.instrument.market, h.instrument.symbol);
          currentSlices.push({
            id: key,
            name: h.instrument.name || h.instrument.symbol,
            shortLabel: h.instrument.symbol,
            pct,
            color: colorMap.get(key) || '#94a3b8',
          });
        }
      });
      const cashPct = totalCashTwd != null ? (totalCashTwd / totalAssetsTwd) * 100 : 0;
      if (cashPct > 0) {
        currentSlices.push({ id: '__cash__', name: cashLabel, pct: cashPct, color: eng.CASH_COLOR });
      }
    }

    const pieSize = 136;
    const totalTargetWeight = targetSlices.reduce((s, x) => s + x.pct, 0);
    const totalCurrentWeight = currentSlices.reduce((s, x) => s + x.pct, 0);
    const targetLabels = buildPieLabels(targetSlices, totalTargetWeight, pieSize);
    const currentLabels = buildPieLabels(currentSlices, totalCurrentWeight, pieSize);
    const currentPctById = new Map(currentSlices.map((s) => [s.id, s.pct]));

    const comparisonRows = [];
    holdings.forEach((h) => {
      const id = eng.quoteKey(h.instrument.market, h.instrument.symbol);
      const currentPct = isCurrentValid ? currentPctById.get(id) ?? 0 : undefined;
      const targetPct = h.instrument.targetWeightPct || 0;
      if ((currentPct ?? 0) <= 0 && targetPct <= 0 && h.instrument.quantity <= 0) return;
      comparisonRows.push({
        id,
        name: h.instrument.name || h.instrument.symbol,
        color: colorMap.get(id) || '#94a3b8',
        currentPct,
        targetPct,
      });
    });
    const currentCashPct = isCurrentValid ? currentPctById.get('__cash__') ?? 0 : undefined;
    if (cashTargetWeightPct > 0 || (currentCashPct ?? 0) > 0) {
      comparisonRows.push({
        id: '__cash__',
        name: cashLabel,
        color: eng.CASH_COLOR,
        currentPct: currentCashPct,
        targetPct: cashTargetWeightPct,
      });
    }
    if (unallocatedTarget > 0) {
      comparisonRows.push({
        id: '__unallocated__',
        name: unallocatedLabel,
        color: eng.UNALLOCATED_COLOR,
        currentPct: undefined,
        targetPct: unallocatedTarget,
      });
    }

    const sortField = state.comparisonSort.startsWith('current') ? 'currentPct' : 'targetPct';
    const sortAsc = state.comparisonSort.endsWith('asc');
    comparisonRows.sort((a, b) => {
      if (a[sortField] === undefined) return b[sortField] === undefined ? 0 : 1;
      if (b[sortField] === undefined) return -1;
      return (a[sortField] - b[sortField]) * (sortAsc ? 1 : -1);
    });

    const legendRows = [];
    holdings.forEach((h) => {
      const id = eng.quoteKey(h.instrument.market, h.instrument.symbol);
      const pct = h.instrument.targetWeightPct || 0;
      const currentPct = isCurrentValid ? currentPctById.get(id) ?? 0 : undefined;
      if (pct <= 0 && h.instrument.quantity <= 0) return;
      const minSh = minSharesMap[h.instrument.market] || 1;
      const trade = eng.recommendWholeShareTrade(h.differenceNative, h.quote && h.quote.price, minSh);
      legendRows.push({
        id,
        name: h.instrument.name || h.instrument.symbol,
        pct,
        currentPct,
        gapPct: currentPct === undefined ? undefined : pct - currentPct,
        color: colorMap.get(id) || '#94a3b8',
        suggestedShares: trade ? trade.shares : undefined,
        side: trade ? trade.side : 'none',
        minimumShares: minSh,
        isCash: false,
      });
    });
    if (cashTargetWeightPct > 0 || (currentCashPct ?? 0) > 0) {
      legendRows.push({
        id: '__cash__',
        name: cashLabel,
        pct: cashTargetWeightPct,
        currentPct: currentCashPct,
        gapPct: currentCashPct === undefined ? undefined : cashTargetWeightPct - currentCashPct,
        color: eng.CASH_COLOR,
        isCash: true,
      });
    }

    const over = legendRows
      .filter((r) => r.gapPct !== undefined && r.gapPct < -0.05)
      .sort((a, b) => Math.abs(b.gapPct) - Math.abs(a.gapPct));
    const under = legendRows
      .filter((r) => r.gapPct !== undefined && r.gapPct > 0.05)
      .sort((a, b) => b.gapPct - a.gapPct);
    const balanced = legendRows.filter((r) => r.gapPct !== undefined && Math.abs(r.gapPct) <= 0.05);

    const renderAlertGroup = (title, items) => {
      if (!items.length) return '';
      return `
        <div class="pf-alert-group">
          <div class="pf-alert-group-h mono">${escapeHtml(title)} (${items.length})</div>
          <ul class="pf-alert-list">
            ${items
              .map((r) => {
                const rel = eng.relativeAllocationGap(r.currentPct, r.pct);
                const level = eng.rebalanceAlertLevel(
                  rel,
                  gapThreshold,
                  r.suggestedShares,
                  r.minimumShares || 1,
                  r.isCash
                );
                const gapTxt =
                  Math.abs(r.gapPct) < 0.05
                    ? t('portfolio.reachedTarget', undefined, '已達目標')
                    : r.gapPct > 0
                    ? t('portfolio.underGap', { gap: r.gapPct.toFixed(1) }, `還差 ${r.gapPct.toFixed(1)} pp`)
                    : t('portfolio.overGap', { gap: Math.abs(r.gapPct).toFixed(1) }, `超出 ${Math.abs(r.gapPct).toFixed(1)} pp`);
                const actionTxt =
                  !r.isCash && r.suggestedShares > 0
                    ? r.side === 'sell'
                      ? t('portfolio.suggestSell', { shares: fmtInt(r.suggestedShares) }, ` · 建議賣出 ${fmtInt(r.suggestedShares)} 股`)
                      : t('portfolio.suggestBuy', { shares: fmtInt(r.suggestedShares) }, ` · 建議買進 ${fmtInt(r.suggestedShares)} 股`)
                    : '';
                const curStr = r.currentPct !== undefined ? r.currentPct.toFixed(1) + '%' : '—';
                const relStr =
                  rel !== undefined && Number.isFinite(rel)
                    ? t('portfolio.relPctSuffix', { rel: `${rel > 0 ? '+' : ''}${rel.toFixed(1)}%` }, ` (相對 ${rel > 0 ? '+' : ''}${rel.toFixed(1)}%)`)
                    : '';
                return `
                  <li class="pf-alert-item level-${level}">
                    <div class="pf-alert-row">
                      <span class="pf-dot" style="background:${r.color}"></span>
                      <span class="pf-alert-name">${escapeHtml(r.name)}</span>
                      <span class="pf-alert-gap mono">${escapeHtml(gapTxt)}${escapeHtml(actionTxt)}</span>
                    </div>
                    <div class="pf-alert-sub mono">
                      ${escapeHtml(t('portfolio.curTargetRel', { cur: curStr, tgt: r.pct.toFixed(1) }, `目前 ${curStr} / 目標 ${r.pct.toFixed(1)}%`))}${escapeHtml(relStr)}
                    </div>
                  </li>
                `;
              })
              .join('')}
          </ul>
        </div>
      `;
    };

    return `
      <section class="pane pf-panel">
        <div class="pane-head">
          <div class="head-left">
            <h2 class="pane-title">${escapeHtml(t('portfolio.comparisonTitle', undefined, '配置比較與再平衡雷達'))}</h2>
          </div>
          <div class="pf-head-tools mono">
            <label class="pf-inline-label">
              ${escapeHtml(t('portfolio.sortLabel', undefined, '排序'))}
              <select id="pfComparisonSort" class="pf-select mono">
                <option value="current-desc" ${state.comparisonSort === 'current-desc' ? 'selected' : ''}>${escapeHtml(t('portfolio.sortCurDesc', undefined, '目前比例 高→低'))}</option>
                <option value="current-asc" ${state.comparisonSort === 'current-asc' ? 'selected' : ''}>${escapeHtml(t('portfolio.sortCurAsc', undefined, '目前比例 低→高'))}</option>
                <option value="target-desc" ${state.comparisonSort === 'target-desc' ? 'selected' : ''}>${escapeHtml(t('portfolio.sortTgtDesc', undefined, '目標比例 高→低'))}</option>
                <option value="target-asc" ${state.comparisonSort === 'target-asc' ? 'selected' : ''}>${escapeHtml(t('portfolio.sortTgtAsc', undefined, '目標比例 低→高'))}</option>
              </select>
            </label>
          </div>
        </div>
        <div class="pf-alloc-grid">
          <div class="pf-pies-col">
            <div class="pf-pies-row">
              <div class="pf-pie-box">
                <div class="pf-pie-title mono">${escapeHtml(t('portfolio.targetAlloc', undefined, '目標配置'))}</div>
                <div class="pf-pie" style="width:${pieSize}px;height:${pieSize}px;background:${buildPieGradient(targetSlices, totalTargetWeight)}">
                  ${targetLabels
                    .map(
                      (lb) =>
                        `<span class="pf-pie-lbl mono" style="left:${lb.x}px;top:${lb.y}px">${escapeHtml(lb.label)}</span>`
                    )
                    .join('')}
                </div>
              </div>
              <div class="pf-pie-box">
                <div class="pf-pie-title mono">${escapeHtml(t('portfolio.currentAlloc', undefined, '目前配置'))}</div>
                <div class="pf-pie" style="width:${pieSize}px;height:${pieSize}px;background:${
                  isCurrentValid ? buildPieGradient(currentSlices, totalCurrentWeight) : 'var(--bg-hover)'
                }">
                  ${
                    isCurrentValid
                      ? currentLabels
                          .map(
                            (lb) =>
                              `<span class="pf-pie-lbl mono" style="left:${lb.x}px;top:${lb.y}px">${escapeHtml(lb.label)}</span>`
                          )
                          .join('')
                      : `<span class="pf-pie-empty mono">${escapeHtml(complete ? t('portfolio.noAssets', undefined, '尚無資產') : t('portfolio.incompleteVal', undefined, '估值不完整'))}</span>`
                  }
                </div>
              </div>
            </div>

            <div class="pf-comp-table mono">
              <div class="pf-comp-head">
                <span>${escapeHtml(t('portfolio.colAsset', undefined, '資產'))}</span>
                <span>${escapeHtml(t('portfolio.colCurrent', undefined, '目前'))}</span>
                <span>${escapeHtml(t('portfolio.colTarget', undefined, '目標'))}</span>
              </div>
              ${comparisonRows
                .map(
                  (r) => `
                <div class="pf-comp-row">
                  <span class="pf-comp-name"><i class="pf-dot" style="background:${r.color}"></i>${escapeHtml(r.name)}</span>
                  <span>${r.currentPct === undefined ? '—' : r.currentPct.toFixed(1) + '%'}</span>
                  <span>${r.targetPct.toFixed(1)}%</span>
                </div>
              `
                )
                .join('')}
            </div>
          </div>

          <div class="pf-rebalance-col">
            <div class="pf-rebalance-settings mono">
              <label class="pf-setting-item">
                <span>${escapeHtml(t('portfolio.relDriftThreshold', undefined, '相對偏離門檻 (%)'))}</span>
                <input type="number" id="pfGapThresholdInput" class="pf-input mono" step="0.5" min="0.1" max="10000" value="${gapThreshold}" />
              </label>
              <div class="pf-min-shares-grid">
                ${eng.MARKETS.map(
                  (m) => `
                  <label class="pf-setting-item">
                    <span>${escapeHtml(t('portfolio.minLotShares', { market: m }, `${m} 最小股數`))}</span>
                    <input type="number" class="pf-input mono pf-min-shares-inp" data-min-market="${m}" min="1" max="1000000" step="1" value="${
                      minSharesMap[m] || 1
                    }" />
                  </label>
                `
                ).join('')}
              </div>
            </div>
            <div class="pf-alerts-wrap">
              ${
                over.length || under.length || balanced.length
                  ? `${renderAlertGroup(t('portfolio.groupOver', undefined, '超出目標（減碼候選）'), over)}${renderAlertGroup(t('portfolio.groupUnder', undefined, '低於目標（加碼候選）'), under)}${renderAlertGroup(t('portfolio.groupBalanced', undefined, '已達目標'), balanced)}`
                  : `<div class="pf-empty mono">${escapeHtml(t('portfolio.noTargetItems', undefined, '尚無目標配置項目'))}</div>`
              }
            </div>
          </div>
        </div>
      </section>
    `;
  }

  function getChartHistoryRows(snapshots) {
    const eng = E();
    const ranged = eng.filterHistoryByRange(snapshots || [], state.rangeFilter);
    return eng.aggregateHistory(ranged, state.granularity);
  }

  function formatChartDateLabel(dateStr, rows) {
    if (!rows || !rows.length) return dateStr || '';
    const multiYear = rows[0].date.slice(0, 4) !== rows[rows.length - 1].date.slice(0, 4);
    if (state.granularity === '1mo' || multiYear) return dateStr.slice(0, 7);
    return dateStr.slice(5, 10);
  }

  function getSnapshotCashTwd(snap) {
    if (!snap) return 0;
    if (Number.isFinite(snap.totalCashTwd)) return snap.totalCashTwd;
    return (snap.allocations || [])
      .filter((a) => a.kind === 'cash')
      .reduce((s, a) => s + (a.valueTwd || 0), 0);
  }

  function getSnapshotStockTwd(snap) {
    if (!snap) return 0;
    if (Number.isFinite(snap.totalStockTwd)) return snap.totalStockTwd;
    return Math.max(0, (snap.totalAssetsTwd || 0) - getSnapshotCashTwd(snap));
  }

  function buildStackedSeries(rows, x, y) {
    const eng = E();
    const keys = [];
    const seen = new Set();
    const meta = new Map();

    rows.forEach((r) => {
      (r.allocations || []).forEach((item) => {
        if (!seen.has(item.key)) {
          seen.add(item.key);
          keys.push(item.key);
          const color =
            item.kind === 'cash'
              ? eng.CASH_COLOR
              : meta.size < eng.ALLOCATION_PALETTE.length
              ? eng.ALLOCATION_PALETTE[meta.size]
              : `hsl(${(meta.size * 137.5) % 360}, 65%, 52%)`;
          meta.set(item.key, { label: item.label || item.key, color });
        }
      });
    });

    const cumulative = rows.map(() => 0);
    const areas = keys.map((key) => {
      const lower = cumulative.slice();
      rows.forEach((row, i) => {
        const match = (row.allocations || []).find((a) => a.key === key);
        cumulative[i] += match ? match.valueTwd : 0;
      });
      const upper = cumulative.slice();
      const points =
        rows.length === 1
          ? `${x(0).toFixed(1)},${y(upper[0]).toFixed(1)} ${(x(0) + 120).toFixed(1)},${y(upper[0]).toFixed(1)} ${(x(0) + 120).toFixed(1)},${y(lower[0]).toFixed(1)} ${x(0).toFixed(1)},${y(lower[0]).toFixed(1)}`
          : [
              ...upper.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`),
              ...lower.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).reverse(),
            ].join(' ');
      return { key, label: meta.get(key).label, color: meta.get(key).color, points };
    });

    return {
      areas,
      legend: keys.map((k) => ({ key: k, ...meta.get(k) })),
    };
  }

  function renderChartToolbarHtml(extraHtml) {
    const grans = [
      ['1d', t('portfolio.granDay', undefined, '日')],
      ['1wk', t('portfolio.granWeek', undefined, '週')],
      ['1mo', t('portfolio.granMonth', undefined, '月')],
    ];
    const ranges = ['1M', '3M', '6M', 'YTD', '1Y', 'ALL'];
    return `
      <div class="pf-chart-tools mono">
        <div class="pf-gran-group" role="group" aria-label="${escapeHtml(t('portfolio.granAria', undefined, '週期'))}">
          ${grans
            .map(
              ([g, lbl]) =>
                `<button type="button" class="pf-seg-btn ${state.granularity === g ? 'active' : ''}" data-pf-gran="${g}">${escapeHtml(lbl)}</button>`
            )
            .join('')}
        </div>
        <div class="pf-range-group" role="group" aria-label="${escapeHtml(t('portfolio.rangeAria', undefined, '長度'))}">
          ${ranges
            .map(
              (r) =>
                `<button type="button" class="pf-seg-btn ${state.rangeFilter === r ? 'active' : ''}" data-pf-range="${r}">${r}</button>`
            )
            .join('')}
        </div>
        ${extraHtml || ''}
      </div>
    `;
  }

  function renderSnapshotsTabHtml(portfolio, snapshots, evaluation) {
    const eng = E();
    const sortedAsc = (snapshots || []).slice().sort((a, b) => a.date.localeCompare(b.date));
    const latestDate = sortedAsc.length ? sortedAsc[sortedAsc.length - 1].date : eng.taipeiDate();
    if (!state.scrubDate || !sortedAsc.some((s) => s.date === state.scrubDate)) {
      state.scrubDate = latestDate;
    }
    const scrubIdx = Math.max(0, sortedAsc.findIndex((s) => s.date === state.scrubDate));
    const curSnap = sortedAsc.length ? sortedAsc[scrubIdx] : null;
    const isLive = !curSnap || curSnap.date === latestDate;
    const baseSnap = state.pinnedDate ? sortedAsc.find((s) => s.date === state.pinnedDate) || null : null;

    const rows = getChartHistoryRows(sortedAsc);
    const width = 880;
    const height = 210;
    const pad = { left: 70, right: 36, top: 16, bottom: 28 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;
    const maxVal = Math.max(1, ...rows.map((r) => r.totalAssetsTwd || 0)) * 1.06;
    const x = (i) => pad.left + (rows.length <= 1 ? plotW / 2 : (i / (rows.length - 1)) * plotW);
    const y = (v) => pad.top + (1 - Math.max(0, v) / maxVal) * plotH;
    const stacked = buildStackedSeries(rows, x, y);
    const line = rows.map((r, i) => `${x(i).toFixed(1)},${y(r.totalAssetsTwd).toFixed(1)}`).join(' ');
    const scrubChartIdx = curSnap ? rows.findIndex((r) => r.date === curSnap.date) : -1;
    const showDots = rows.length <= 90;

    const colorMap = new Map(stacked.legend.map((it) => [it.key, it.color]));
    const colorOf = (k) => colorMap.get(k) || '#64748b';

    const annualRows = eng.computeAnnualMatrix(sortedAsc);
    const months = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

    const prevYearEnd = sortedAsc.filter((s) => s.date.slice(0, 4) === String(Number(latestDate.slice(0, 4)) - 1)).pop();
    const ytdStart = sortedAsc.find((s) => s.date.startsWith(`${latestDate.slice(0, 4)}-`));

    const pageSize = state.historyPageSize;
    const pages = Math.max(1, Math.ceil(sortedAsc.length / pageSize));
    const activePage = Math.min(state.historyPage, pages - 1);
    const visibleRows = sortedAsc.slice().reverse().slice(activePage * pageSize, (activePage + 1) * pageSize);

    // Dual pies for Time-Machine preview card
    const targetSlices = (portfolio.holdings || [])
      .filter((h) => h.targetWeightPct > 0)
      .map((h, idx) => ({
        name: h.name || h.symbol,
        pct: h.targetWeightPct,
        color: colorOf(`holding:${h.market}:${String(h.symbol || '').trim().toUpperCase()}`) || eng.ALLOCATION_PALETTE[idx % eng.ALLOCATION_PALETTE.length],
      }));
    const cashTarget = Number(portfolio.targetCashWeightPct) || 0;
    if (cashTarget > 0) targetSlices.push({ name: t('portfolio.cash', undefined, '現金'), pct: cashTarget, color: eng.CASH_COLOR });

    const snapSlices = curSnap
      ? (curSnap.allocations || [])
          .filter((a) => a.weightPct > 0)
          .map((a) => ({ name: String(a.label || ''), pct: a.weightPct, color: colorOf(a.key) }))
      : [];

    const tmPieSize = 120;
    const tmTargetTotal = targetSlices.reduce((s, x) => s + x.pct, 0);
    const tmSnapTotal = snapSlices.reduce((s, x) => s + x.pct, 0);
    const tmTargetLabels = buildPieLabels(targetSlices, tmTargetTotal, tmPieSize);
    const tmSnapLabels = buildPieLabels(snapSlices, tmSnapTotal, tmPieSize);

    const curStock = curSnap ? getSnapshotStockTwd(curSnap) : 0;
    const curCash = curSnap ? getSnapshotCashTwd(curSnap) : 0;
    const curCost = curSnap && Number.isFinite(curSnap.totalCostBasisTwd) ? curSnap.totalCostBasisTwd : undefined;
    const curPl =
      curSnap && Number.isFinite(curSnap.unrealizedPlTwd)
        ? curSnap.unrealizedPlTwd
        : curCost !== undefined
        ? curStock - curCost
        : undefined;

    const baseStock = baseSnap ? getSnapshotStockTwd(baseSnap) : undefined;
    const baseCash = baseSnap ? getSnapshotCashTwd(baseSnap) : undefined;

    return `
      <!-- Time-Machine Scrubber Bar -->
      <section class="pane pf-panel pf-tm-bar">
        <div class="pf-tm-top">
          <div class="pf-tm-status mono">
            <span class="pf-tm-badge ${isLive ? 'live' : 'replay'}">
              ${escapeHtml(
                isLive
                  ? t('portfolio.liveBadge', { date: latestDate }, `● LIVE ${latestDate}`)
                  : t('portfolio.tmReadonly', { date: curSnap.date }, `⏪ 時光機唯讀預覽：${curSnap.date}`)
              )}
            </span>
            ${
              baseSnap
                ? `<span class="pf-tm-pin-badge">${escapeHtml(
                    t('portfolio.compareAB', { base: baseSnap.date, cur: curSnap.date }, `📌 A→B 對比：${baseSnap.date} → ${curSnap.date}`)
                  )}</span>`
                : ''
            }
          </div>
          <div class="pf-tm-actions mono">
            ${
              prevYearEnd
                ? `<button type="button" class="t-btn" data-pf-jump="${escapeHtml(prevYearEnd.date)}">${escapeHtml(t('portfolio.prevYearEnd', undefined, '去年底'))}</button>`
                : ''
            }
            ${
              ytdStart
                ? `<button type="button" class="t-btn" data-pf-jump="${escapeHtml(ytdStart.date)}">${escapeHtml(t('portfolio.ytdStart', undefined, '今年起點'))}</button>`
                : ''
            }
            ${
              curSnap
                ? `<button type="button" class="t-btn ${baseSnap ? 'active' : ''}" id="pfTmPinBtn">${escapeHtml(
                    baseSnap
                      ? t('portfolio.clearBaseA', { date: baseSnap.date }, `取消基準 (${baseSnap.date})`)
                      : t('portfolio.pinBaseA', { date: curSnap.date }, `📌 釘選 ${curSnap.date} 為基準 A`)
                  )}</button>`
                : ''
            }
            ${
              !isLive
                ? `<button type="button" class="t-btn primary" id="pfTmBackLive">${escapeHtml(t('portfolio.backToLive', undefined, '回到最新'))}</button>`
                : ''
            }
          </div>
        </div>
        ${
          sortedAsc.length > 1
            ? `
          <div class="pf-tm-slider-row mono">
            <span>${escapeHtml(sortedAsc[0].date)}</span>
            <input type="range" id="pfTmSlider" min="0" max="${sortedAsc.length - 1}" value="${scrubIdx}" />
            <span>${escapeHtml(latestDate)}</span>
          </div>
        `
            : ''
        }
      </section>

      <!-- Snapshot Stacked Area Chart + Manual Entry Form -->
      <section class="pane pf-panel">
        <div class="pane-head">
          <div class="head-left">
            <h2 class="pane-title">${escapeHtml(t('portfolio.historyTitle', undefined, '資產快照歷史走勢'))}</h2>
            <span class="pane-tag mono">${escapeHtml(
              state.mode === 'demo' ? t('portfolio.demoDataTag', undefined, '示範資料') : t('portfolio.taipeiDailyTag', undefined, '台北時間每日快照')
            )} · ${escapeHtml(t('portfolio.totalRecords', { count: sortedAsc.length }, `共 ${sortedAsc.length} 筆`))}</span>
          </div>
          ${renderChartToolbarHtml(
            `<button type="button" class="t-btn" id="pfToggleAddSnap">${escapeHtml(
              state.showAddSnapForm ? t('portfolio.collapseAddSnap', undefined, '收合補登') : t('portfolio.addSnapBtn', undefined, '+ 手動補登快照')
            )}</button>`
          )}
        </div>
        <div class="pf-history-body">
          ${
            state.showAddSnapForm
              ? `
            <form id="pfAddSnapForm" class="pf-add-snap-form">
              <label class="pf-field">
                <span>${escapeHtml(t('portfolio.snapDate', undefined, '快照日期'))}</span>
                <input type="date" id="pfSnapDate" class="pf-input mono" value="${escapeHtml(latestDate)}" required />
              </label>
              <label class="pf-field">
                <span>${escapeHtml(t('portfolio.stockValueInput', undefined, '股票市值 (TWD)'))}</span>
                <input type="number" id="pfSnapStock" class="pf-input mono" min="0" step="any" value="${
                  evaluation.complete && evaluation.totalStockTwd !== undefined ? Math.round(evaluation.totalStockTwd) : 0
                }" required />
              </label>
              <label class="pf-field">
                <span>${escapeHtml(t('portfolio.cashValueInput', undefined, '現金水位 (TWD)'))}</span>
                <input type="number" id="pfSnapCash" class="pf-input mono" min="0" step="any" value="${
                  evaluation.complete && evaluation.totalCashTwd !== undefined ? Math.round(evaluation.totalCashTwd) : 0
                }" required />
              </label>
              <label class="pf-field">
                <span>${escapeHtml(t('portfolio.costOptional', undefined, '投入成本 (選填)'))}</span>
                <input type="number" id="pfSnapCost" class="pf-input mono" min="0" step="any" value="${
                  evaluation.totalCostBasisTwd !== undefined ? Math.round(evaluation.totalCostBasisTwd) : ''
                }" placeholder="${escapeHtml(t('portfolio.optionalPlaceholder', undefined, '選填'))}" />
              </label>
              <label class="pf-field">
                <span>${escapeHtml(t('portfolio.noteOptional', undefined, '備註 (選填)'))}</span>
                <input type="text" id="pfSnapNote" class="pf-input" maxlength="240" placeholder="${escapeHtml(t('portfolio.notePlaceholder', undefined, '例如：手動補登'))}" />
              </label>
              <div class="pf-cash-submit">
                <button type="submit" class="t-btn primary">${escapeHtml(t('portfolio.writeSnapBtn', undefined, '寫入快照'))}</button>
              </div>
            </form>
          `
              : ''
          }
          ${
            rows.length === 0
              ? `<div class="pf-empty mono">${escapeHtml(t('portfolio.emptyHistory', undefined, '尚無每日資產紀錄。當持股報價與匯率完整時，系統將自動寫入今日快照。'))}</div>`
              : `
            <svg viewBox="0 0 ${width} ${height}" class="pf-history-svg" role="img" aria-label="${escapeHtml(t('portfolio.historySvgAria', undefined, '每日總資產與個股堆疊走勢圖'))}">
              ${[0, 0.5, 1]
                .map((frac) => {
                  const val = maxVal * frac;
                  const yy = y(val).toFixed(1);
                  const unitLbl = t('portfolio.tenThousandUnit', { val: fmtInt(val / 10000) }, `${fmtInt(val / 10000)}萬`);
                  return `
                    <line x1="${pad.left}" x2="${width - pad.right}" y1="${yy}" y2="${yy}" stroke="var(--grid-line)" stroke-dasharray="3 3" />
                    <text x="${pad.left - 8}" y="${Number(yy) + 4}" text-anchor="end" font-size="11" fill="var(--text-muted)" class="mono">${escapeHtml(unitLbl)}</text>
                  `;
                })
                .join('')}
              ${stacked.areas
                .map(
                  (a) =>
                    `<polygon points="${a.points}" fill="${a.color}" fill-opacity="0.54"><title>${escapeHtml(a.label)}</title></polygon>`
                )
                .join('')}
              ${
                rows.length > 1
                  ? `<polyline points="${line}" fill="none" stroke="var(--accent)" stroke-width="2.2" stroke-linejoin="round" />`
                  : ''
              }
              ${
                scrubChartIdx >= 0
                  ? `<line x1="${x(scrubChartIdx).toFixed(1)}" x2="${x(scrubChartIdx).toFixed(1)}" y1="${pad.top}" y2="${height - pad.bottom}" stroke="var(--status-amber)" stroke-width="2" stroke-dasharray="4 2" />`
                  : ''
              }
              ${rows
                .map((row, i) => {
                  const cx = x(i).toFixed(1);
                  const cy = y(row.totalAssetsTwd).toFixed(1);
                  const isScrub = curSnap && row.date === curSnap.date;
                  const isLast = i === rows.length - 1;
                  const anchor = isLast ? 'end' : i === 0 ? 'start' : 'middle';
                  const showLabel = i === 0 || isLast || i % Math.max(1, Math.floor(rows.length / 6)) === 0;
                  const tip = `${row.date}：NT$ ${fmtInt(row.totalAssetsTwd)}`;
                  return `
                    ${
                      showDots || isScrub
                        ? `<circle cx="${cx}" cy="${cy}" r="${isScrub ? '5' : '3'}" fill="${isScrub ? 'var(--status-amber)' : 'var(--accent)'}"><title>${escapeHtml(tip)}</title></circle>`
                        : ''
                    }
                    ${
                      showLabel
                        ? `<text x="${cx}" y="${height - 6}" text-anchor="${anchor}" font-size="11" fill="var(--text-muted)" class="mono">${escapeHtml(
                            formatChartDateLabel(row.date, rows)
                          )}</text>`
                        : ''
                    }
                  `;
                })
                .join('')}
            </svg>
            <div class="pf-history-legend mono">
              ${stacked.legend
                .map(
                  (it) =>
                    `<span><i class="pf-dot" style="background:${it.color}"></i>${escapeHtml(it.label)}</span>`
                )
                .join('')}
            </div>
          `
          }
        </div>
      </section>

      <!-- Unified Annual Heatmap Matrix + Cross-Year Table -->
      <section class="pane pf-panel">
        <div class="pane-head">
          <div class="head-left">
            <h2 class="pane-title">${escapeHtml(t('portfolio.annualMatrixTitle', undefined, '跨年度月變化熱力矩陣 × 年度績效總表'))}</h2>
            <span class="pane-tag mono">${escapeHtml(t('portfolio.annualMatrixSub', undefined, '純總資產變化 · 點擊月份直接定位時光機'))}</span>
          </div>
          <span class="pane-ts mono">${escapeHtml(annualRows.length ? `${annualRows[0].year} – ${annualRows[annualRows.length - 1].year}` : t('common.noData', undefined, '無資料'))}</span>
        </div>
        <div class="pf-table-wrap">
          ${
            annualRows.length === 0
              ? `<div class="pf-empty mono">${escapeHtml(t('portfolio.noMonthlyData', undefined, '尚無跨月資料可彙總'))}</div>`
              : `
            <table class="pf-heatmap-table mono">
              <thead>
                <tr>
                  <th>${escapeHtml(t('portfolio.colYear', undefined, '年度'))}</th>
                  ${months.map((m) => `<th>${escapeHtml(t('portfolio.monthCell', { month: m }, `${m}月`))}</th>`).join('')}
                  <th class="num pf-hm-sep">${escapeHtml(t('portfolio.colBegin', undefined, '期初'))}</th>
                  <th class="num">${escapeHtml(t('portfolio.colEnd', undefined, '期末'))}</th>
                  <th class="num">${escapeHtml(t('portfolio.colAnnualChg', undefined, '年變化'))}</th>
                  <th class="num">${escapeHtml(t('portfolio.colCashRatio', undefined, '現金比'))}</th>
                </tr>
              </thead>
              <tbody>
                ${annualRows
                  .map(
                    (yRow) => `
                  <tr>
                    <td class="pf-hm-yr">${escapeHtml(yRow.year)}</td>
                    ${months
                      .map((m) => {
                        const cell = yRow.months[m];
                        if (!cell) return '<td class="pf-hm-empty">—</td>';
                        const isCur = curSnap && cell.date === curSnap.date;
                        const isPin = baseSnap && cell.date === baseSnap.date;
                        const cls = cell.pctChange >= 0 ? 'up' : 'down';
                        const alpha = Math.min(0.45, Math.max(0.12, Math.abs(cell.pctChange) / 15)).toFixed(2);
                        const cellTitle = t(
                          'portfolio.clickLocateSnap',
                          { date: cell.date, val: fmtInt(cell.totalAssetsTwd) },
                          `點擊定位時光機至 ${cell.date}（總資產 NT$ ${fmtInt(cell.totalAssetsTwd)}）`
                        );
                        return `
                          <td>
                            <button type="button" class="pf-heat-cell ${cls} ${isCur ? 'is-cur' : ''} ${isPin ? 'is-pin' : ''}"
                              data-pf-mdate="${escapeHtml(cell.date)}"
                              style="--hm-alpha:${alpha}"
                              title="${escapeHtml(cellTitle)}">
                              ${cell.pctChange > 0 ? '+' : ''}${cell.pctChange.toFixed(1)}%
                            </button>
                          </td>
                        `;
                      })
                      .join('')}
                    <td class="num pf-hm-sep">${escapeHtml(t('portfolio.tenThousandUnit', { val: fmtInt(yRow.baseAssetsTwd / 10000) }, `${fmtInt(yRow.baseAssetsTwd / 10000)}萬`))}</td>
                    <td class="num">${escapeHtml(t('portfolio.tenThousandUnit', { val: fmtInt(yRow.endAssetsTwd / 10000) }, `${fmtInt(yRow.endAssetsTwd / 10000)}萬`))}</td>
                    <td class="num ${signClass(yRow.netChangeTwd)}">${fmtSignedPct(yRow.netChangePct)}</td>
                    <td class="num">${yRow.endCashPct.toFixed(1)}%</td>
                  </tr>
                `
                  )
                  .join('')}
              </tbody>
            </table>
          `
          }
        </div>
      </section>

      <!-- Time-Machine Read-Only Preview Card -->
      ${
        curSnap
          ? `
        <section class="pane pf-panel">
          <div class="pane-head">
            <div class="head-left">
              <h2 class="pane-title">${escapeHtml(t('portfolio.tmPreviewTitle', { date: curSnap.date }, `時光機快照預覽：${curSnap.date}`))}</h2>
              <span class="pane-tag mono">${escapeHtml(t('portfolio.tmReadonlyNote', undefined, '唯讀檢視（不影響真實帳本）'))}</span>
            </div>
            <span class="pane-ts mono">${escapeHtml(curSnap.note || t('portfolio.autoSnapNote', undefined, '自動紀錄快照'))}</span>
          </div>
          <div class="pf-snap-preview">
            <div class="pf-snap-kpis">
              <div class="pf-kpi-card">
                <div class="pf-kpi-lbl">${escapeHtml(t('portfolio.tmTotalAssets', undefined, '當時總資產'))}</div>
                <div class="pf-kpi-val mono">NT$ ${fmtInt(curSnap.totalAssetsTwd)}</div>
                <div class="pf-kpi-sub mono ${baseSnap ? signClass(curSnap.totalAssetsTwd - baseSnap.totalAssetsTwd) : ''}">
                  ${escapeHtml(
                    baseSnap
                      ? t(
                          'portfolio.tmVsBase',
                          {
                            date: baseSnap.date,
                            diff: fmtSignedTwd(curSnap.totalAssetsTwd - baseSnap.totalAssetsTwd),
                            pct: fmtSignedPct(
                              baseSnap.totalAssetsTwd > 0 ? ((curSnap.totalAssetsTwd - baseSnap.totalAssetsTwd) / baseSnap.totalAssetsTwd) * 100 : 0
                            ),
                          },
                          `較 ${baseSnap.date}：${fmtSignedTwd(curSnap.totalAssetsTwd - baseSnap.totalAssetsTwd)} (${fmtSignedPct(
                            baseSnap.totalAssetsTwd > 0 ? ((curSnap.totalAssetsTwd - baseSnap.totalAssetsTwd) / baseSnap.totalAssetsTwd) * 100 : 0
                          )})`
                        )
                      : t('portfolio.tmPeriodNet', undefined, '期別快照淨值')
                  )}
                </div>
              </div>
              <div class="pf-kpi-card">
                <div class="pf-kpi-lbl">${escapeHtml(t('portfolio.tmStockCash', undefined, '股票 / 現金'))}</div>
                <div class="pf-kpi-val mono">${fmtInt(curStock)} / ${fmtInt(curCash)}</div>
                <div class="pf-kpi-sub mono">
                  ${escapeHtml(
                    baseSnap
                      ? t(
                          'portfolio.tmStockCashDiff',
                          { stock: fmtSignedTwd(curStock - baseStock), cash: fmtSignedTwd(curCash - baseCash) },
                          `股票 ${fmtSignedTwd(curStock - baseStock)} · 現金 ${fmtSignedTwd(curCash - baseCash)}`
                        )
                      : t(
                          'portfolio.tmCashRatio',
                          { pct: curSnap.totalAssetsTwd > 0 ? ((curCash / curSnap.totalAssetsTwd) * 100).toFixed(1) : '0.0' },
                          `現金佔比 ${curSnap.totalAssetsTwd > 0 ? ((curCash / curSnap.totalAssetsTwd) * 100).toFixed(1) : '0.0'}%`
                        )
                  )}
                </div>
              </div>
              <div class="pf-kpi-card">
                <div class="pf-kpi-lbl">${escapeHtml(t('portfolio.tmInvestedCost', undefined, '當時投入成本'))}</div>
                <div class="pf-kpi-val mono">${escapeHtml(
                  curCost !== undefined ? `NT$ ${fmtInt(curCost)}` : t('portfolio.tmLegacyCostMissing', undefined, '舊快照未紀錄')
                )}</div>
                <div class="pf-kpi-sub mono">${escapeHtml(t('portfolio.tmLegacyCompat', undefined, '向下相容舊版快照'))}</div>
              </div>
              <div class="pf-kpi-card">
                <div class="pf-kpi-lbl">${escapeHtml(t('portfolio.tmUnrealizedPl', undefined, '當時未實現損益'))}</div>
                <div class="pf-kpi-val mono ${curPl !== undefined ? signClass(curPl) : ''}">${
                  curPl !== undefined ? fmtSignedTwd(curPl) : '—'
                }</div>
                <div class="pf-kpi-sub mono">${escapeHtml(
                  curPl !== undefined && curCost > 0
                    ? fmtSignedPct((curPl / curCost) * 100)
                    : t('portfolio.tmContainsDetail', undefined, '含當期快照明細')
                )}</div>
              </div>
            </div>

            <div class="pf-snap-body">
              <div class="pf-pies-row">
                <div class="pf-pie-box">
                  <div class="pf-pie-title mono">${escapeHtml(t('portfolio.targetAlloc', undefined, '目標配置'))}</div>
                  <div class="pf-pie" style="width:${tmPieSize}px;height:${tmPieSize}px;background:${buildPieGradient(
                    targetSlices,
                    tmTargetTotal
                  )}">
                    ${tmTargetLabels
                      .map(
                        (lb) =>
                          `<span class="pf-pie-lbl mono" style="left:${lb.x}px;top:${lb.y}px">${escapeHtml(lb.label)}</span>`
                      )
                      .join('')}
                  </div>
                </div>
                <div class="pf-pie-box">
                  <div class="pf-pie-title mono">${escapeHtml(t('portfolio.tmDateAlloc', { date: curSnap.date }, `${curSnap.date} 配置`))}</div>
                  <div class="pf-pie" style="width:${tmPieSize}px;height:${tmPieSize}px;background:${buildPieGradient(
                    snapSlices,
                    tmSnapTotal
                  )}">
                    ${tmSnapLabels
                      .map(
                        (lb) =>
                          `<span class="pf-pie-lbl mono" style="left:${lb.x}px;top:${lb.y}px">${escapeHtml(lb.label)}</span>`
                      )
                      .join('')}
                  </div>
                </div>
              </div>

              <div class="pf-table-wrap">
                <table class="term-table mono pf-table">
                  <thead>
                    <tr>
                      <th>${escapeHtml(t('portfolio.colAssetItem', undefined, '資產項目'))}</th>
                      <th class="num">${escapeHtml(t('portfolio.colSnapshotValue', undefined, '當時市值 (TWD)'))}</th>
                      ${baseSnap ? `<th class="num">${escapeHtml(t('portfolio.colDiffVsBase', { date: baseSnap.date }, `較 ${baseSnap.date} 增減`))}</th>` : ''}
                      <th class="num">${escapeHtml(t('portfolio.colSnapshotWeight', undefined, '當時佔比'))}</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${(curSnap.allocations || [])
                      .map((item) => {
                        const baseItem = baseSnap
                          ? (baseSnap.allocations || []).find((b) => b.key === item.key)
                          : null;
                        const dV = baseSnap ? item.valueTwd - (baseItem ? baseItem.valueTwd : 0) : 0;
                        const dW = baseSnap ? item.weightPct - (baseItem ? baseItem.weightPct : 0) : 0;
                        return `
                          <tr>
                            <td><span class="pf-comp-name"><i class="pf-dot" style="background:${colorOf(item.key)}"></i>${escapeHtml(
                              item.label
                            )}</span></td>
                            <td class="num">NT$ ${fmtInt(item.valueTwd)}</td>
                            ${
                              baseSnap
                                ? `<td class="num ${signClass(dV)}">${fmtSignedTwd(dV)} (${dW >= 0 ? '+' : ''}${dW.toFixed(1)}%)</td>`
                                : ''
                            }
                            <td class="num">${item.weightPct.toFixed(1)}%</td>
                          </tr>
                        `;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </section>
      `
          : ''
      }

      <!-- Paginated Snapshot Management Table -->
      <section class="pane pf-panel">
        <div class="pane-head">
          <div class="head-left">
            <h2 class="pane-title">${escapeHtml(t('portfolio.snapMgmtTitle', undefined, '快照紀錄管理'))}</h2>
            <span class="pane-tag mono">${escapeHtml(t('portfolio.totalRecords', { count: sortedAsc.length }, `共 ${sortedAsc.length} 筆`))}</span>
          </div>
          <div class="pf-history-pager mono">
            <label>${escapeHtml(t('portfolio.perPage', undefined, '每頁'))}
              <select id="pfHistoryPageSize" class="pf-select mono">
                ${[5, 10, 20, 30, 50]
                  .map(
                    (c) =>
                      `<option value="${c}" ${pageSize === c ? 'selected' : ''}>${escapeHtml(t('portfolio.recordsUnit', { count: c }, `${c} 筆`))}</option>`
                  )
                  .join('')}
              </select>
            </label>
            <button type="button" class="t-btn" id="pfHistPrev" ${activePage === 0 ? 'disabled' : ''}>${escapeHtml(t('portfolio.prevPage', undefined, '上一頁'))}</button>
            <span>${escapeHtml(t('portfolio.pageIndicator', { page: activePage + 1, pages }, `第 ${activePage + 1} / ${pages} 頁`))}</span>
            <button type="button" class="t-btn" id="pfHistNext" ${activePage >= pages - 1 ? 'disabled' : ''}>${escapeHtml(t('portfolio.nextPage', undefined, '下一頁'))}</button>
          </div>
        </div>
        <div class="pf-table-wrap">
          ${
            visibleRows.length === 0
              ? `<div class="pf-empty mono">${escapeHtml(t('portfolio.noSnapRecords', undefined, '尚無快照紀錄'))}</div>`
              : `
            <table class="term-table mono pf-table">
              <thead>
                <tr>
                  <th>${escapeHtml(t('portfolio.colDate', undefined, '日期'))}</th>
                  <th class="num">${escapeHtml(t('portfolio.totalAssetsTwd', undefined, '總資產 (TWD)'))}</th>
                  <th>${escapeHtml(t('portfolio.colDist', undefined, '資產分佈'))}</th>
                  <th>${escapeHtml(t('portfolio.colNote', undefined, '備註'))}</th>
                  <th>${escapeHtml(t('portfolio.colActions', undefined, '操作'))}</th>
                </tr>
              </thead>
              <tbody>
                ${visibleRows
                  .map(
                    (row) => `
                  <tr class="${curSnap && row.date === curSnap.date ? 'pf-row-active' : ''}">
                    <td>${escapeHtml(row.date)}</td>
                    <td class="num">NT$ ${fmtInt(row.totalAssetsTwd)}</td>
                    <td>
                      <div class="pf-stack-track pf-stack-inline">
                        ${(row.allocations || [])
                          .filter((it) => it.weightPct > 0)
                          .map(
                            (it) =>
                              `<span style="width:${it.weightPct.toFixed(2)}%;background:${colorOf(
                                it.key
                              )}" title="${escapeHtml(it.label)} ${it.weightPct.toFixed(1)}%"></span>`
                          )
                          .join('')}
                      </div>
                    </td>
                    <td>${escapeHtml(row.note || '—')}</td>
                    <td>
                      <div class="pf-row-actions">
                        <button type="button" class="t-btn" data-pf-jump="${escapeHtml(row.date)}">${escapeHtml(t('portfolio.locateTm', undefined, '定位時光機'))}</button>
                        <button type="button" class="t-btn" data-pf-pin="${escapeHtml(row.date)}">${escapeHtml(t('portfolio.setBaseA', undefined, '設為基準 A'))}</button>
                        <button type="button" class="t-btn pf-del-btn" data-pf-del-snap="${escapeHtml(row.date)}" ${
                          state.mode === 'demo' ? 'disabled' : ''
                        }>${escapeHtml(t('common.delete', undefined, '刪除'))}</button>
                      </div>
                    </td>
                  </tr>
                `
                  )
                  .join('')}
              </tbody>
            </table>
          `
          }
        </div>
      </section>
    `;
  }

  function txReasonLabel(cat) {
    return t(`portfolio.txReason_${cat}`, undefined, String(cat || ''));
  }

  const GK_ALL_KEY = '__ALL__';
  const GATEKEEPER_MISSING_DATA_KEYS = {
    quantglass_offline_skipped: 'portfolio.gkMissingData_quantglass_offline_skipped',
    chart_unavailable: 'portfolio.gkMissingData_chart_unavailable',
    fib_unavailable: 'portfolio.gkMissingData_fib_unavailable',
    macro_unavailable: 'portfolio.gkMissingData_macro_unavailable',
    margin_unavailable: 'portfolio.gkMissingData_margin_unavailable',
    fundamentals_unavailable: 'portfolio.gkMissingData_fundamentals_unavailable',
    filing_unavailable: 'portfolio.gkMissingData_filing_unavailable',
    no_transactions: 'portfolio.gkMissingData_no_transactions',
  };

  function loadGatekeeperLlmSettings() {
    const fallback = { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: '' };
    const toSettings = (s) => {
      if (!s || typeof s !== 'object') return null;
      return {
        baseUrl: typeof s.baseUrl === 'string' && s.baseUrl.trim() ? s.baseUrl.trim() : fallback.baseUrl,
        model: typeof s.model === 'string' && s.model.trim() ? s.model.trim() : fallback.model,
        apiKey: typeof s.apiKey === 'string' ? s.apiKey : '',
      };
    };
    if (global.WatchlistFinancials && typeof global.WatchlistFinancials.getRawLlmSettings === 'function') {
      const viaAccessor = toSettings(global.WatchlistFinancials.getRawLlmSettings());
      if (viaAccessor) return viaAccessor;
    }
    try {
      const raw = global.localStorage ? global.localStorage.getItem('wf_llm_settings_v1') : null;
      if (raw) {
        const viaStorage = toSettings(JSON.parse(raw));
        if (viaStorage) return viaStorage;
      }
    } catch (_) {}
    return fallback;
  }

  function gatekeeperMissingDataText(code) {
    const key = GATEKEEPER_MISSING_DATA_KEYS[code];
    return key ? t(key, undefined, code) : code;
  }

  function renderTransactionsTabHtml(portfolio, transactions, evaluation) {
    const eng = E();
    const isDemo = state.mode === 'demo';
    const holdings = (portfolio && portfolio.holdings) || [];
    if (!state.txDraft || typeof state.txDraft !== 'object') state.txDraft = {};
    const draft = {
      side: 'buy', market: 'AUTO', symbol: '', name: '', date: eng.taipeiDate(),
      quantity: '', price: '', reasonCat: 'open_position', note: '', targetPct: '',
      lockedKey: null, holdingKey: '', ...state.txDraft,
    };
    if (!draft.date) draft.date = eng.taipeiDate();
    draft.side = draft.side === 'sell' ? 'sell' : 'buy';
    state.txDraft = draft;
    const locked = draft.side === 'buy' && Boolean(draft.lockedKey);
    const holdingByKey = new Map(holdings.map((h) => [eng.quoteKey(h.market, h.symbol), h]));
    const selectedHoldingKey = draft.holdingKey || draft.lockedKey || (holdings.length ? eng.quoteKey(holdings[0].market, holdings[0].symbol) : '');
    const selHolding = holdingByKey.get(selectedHoldingKey) || null;
    const draftExisting = draft.market && draft.market !== 'AUTO' && draft.symbol
      ? holdingByKey.get(eng.quoteKey(draft.market, foldHalfWidthUpper(draft.symbol))) || null
      : null;
    const isExistingBuy = locked || Boolean(draftExisting);
    const cats = Array.from(eng.TX_REASON_CATS || []);
    const reasonOpts = cats.map((cat) => `<option value="${escapeHtml(cat)}" ${draft.reasonCat === cat ? 'selected' : ''}>${escapeHtml(txReasonLabel(cat))}</option>`).join('');
    const qtyN = Number(draft.quantity);
    const priceN = Number(draft.price);
    const previewAmt = Number.isFinite(qtyN) && Number.isFinite(priceN) && qtyN > 0 && priceN > 0 ? eng.round2(qtyN * priceN) : null;
    const mktOpts = ['AUTO', 'TW', 'TWO', 'US', 'JP'].map((m) => `<option value="${m}" ${draft.market === m ? 'selected' : ''}>${m === 'AUTO' ? escapeHtml(t('portfolio.marketAuto', undefined, '自動 (台/美)')) : m}</option>`).join('');
    const sideOpts = `<option value="buy" ${draft.side === 'buy' ? 'selected' : ''}>${escapeHtml(t('portfolio.txSideBuy', undefined, '買進'))}</option><option value="sell" ${draft.side === 'sell' ? 'selected' : ''}>${escapeHtml(t('portfolio.txSideSell', undefined, '賣出'))}</option>`;
    const holdingOptsBase = holdings.length
      ? holdings.map((h) => { const k = eng.quoteKey(h.market, h.symbol); return `<option value="${escapeHtml(k)}" ${k === selectedHoldingKey ? 'selected' : ''}>${escapeHtml(`${h.market}:${h.symbol}`)}${h.name ? ` ${escapeHtml(h.name)}` : ''}</option>`; }).join('')
      : '<option value="">—</option>';
    // Edit mode: keep the original instrument selectable even if it is no
    // longer in holdings (e.g. a sell whose position was later removed).
    let holdingOpts = holdingOptsBase;
    let editRowForSel = null;
    if (state.txEditId) {
      const editRow = (Array.isArray(transactions) ? transactions : []).find((r) => r && r.id === state.txEditId);
      if (editRow) {
        editRowForSel = editRow;
        const editKey = eng.quoteKey(editRow.market, editRow.symbol);
        if (!holdingByKey.has(editKey)) holdingOpts = `<option value="${escapeHtml(editKey)}" selected>${escapeHtml(`${editRow.market}:${editRow.symbol}`)}${editRow.name ? ` ${escapeHtml(editRow.name)}` : ''}</option>` + holdingOptsBase;
      }
    }
    const previewCcy = draft.side === 'sell'
      ? (selHolding ? eng.MARKET_CURRENCY_MAP[selHolding.market] : (editRowForSel && selectedHoldingKey === eng.quoteKey(editRowForSel.market, editRowForSel.symbol) ? editRowForSel.currency : ''))
      : (draft.market && draft.market !== 'AUTO' ? eng.MARKET_CURRENCY_MAP[draft.market] : '');
    const previewText = previewAmt === null ? '—' : previewCcy ? `${previewCcy} ${fmtPrice(previewAmt, previewCcy)}` : fmtPrice(previewAmt);
    const nameVal = draft.side === 'sell'
      ? (selHolding ? selHolding.name || '' : (editRowForSel && selectedHoldingKey === eng.quoteKey(editRowForSel.market, editRowForSel.symbol) ? editRowForSel.name || '' : ''))
      : draft.name || '';
    const dis = isDemo ? 'disabled' : '';
    const indexed = (Array.isArray(transactions) ? transactions : []).map((row, idx) => ({ row, idx }));
    indexed.sort((a, b) => {
      if (state.txSortMode === 'modified') {
        const byModified = String(b.row.updatedAt || b.row.createdAt || '').localeCompare(String(a.row.updatedAt || a.row.createdAt || ''));
        if (byModified) return byModified;
      }
      const byDate = String(b.row.date || '').localeCompare(String(a.row.date || ''));
      if (byDate) return byDate;
      const byCreated = String(b.row.createdAt || '').localeCompare(String(a.row.createdAt || ''));
      if (byCreated) return byCreated;
      return b.idx - a.idx;
    });
    const sorted = indexed.map((x) => x.row);
    const reversedIds = new Set(sorted.filter((r) => r.reversalOf).map((r) => r.reversalOf));
    if (!state.txFilters || typeof state.txFilters !== 'object') state.txFilters = { instrument: '', side: '', reason: '', from: '', to: '' };
    const filters = state.txFilters;
    const instMap = new Map();
    holdings.forEach((h) => { const k = eng.quoteKey(h.market, h.symbol); instMap.set(k, { key: k, market: h.market, symbol: h.symbol, name: h.name || '' }); });
    sorted.forEach((r) => { const k = eng.quoteKey(r.market, r.symbol); if (!instMap.has(k)) instMap.set(k, { key: k, market: r.market, symbol: r.symbol, name: r.name || '' }); });
    const instOpts = Array.from(instMap.values()).sort((a, b) => `${a.market}:${a.symbol}`.localeCompare(`${b.market}:${b.symbol}`))
      .map((it) => `<option value="${escapeHtml(it.key)}" ${filters.instrument === it.key ? 'selected' : ''}>${escapeHtml(`${it.market}:${it.symbol}`)}${it.name ? ` ${escapeHtml(it.name)}` : ''}</option>`).join('');
    const filtered = sorted.filter((r) => {
      if (filters.instrument && eng.quoteKey(r.market, r.symbol) !== filters.instrument) return false;
      if (filters.side && r.side !== filters.side) return false;
      if (filters.reason && r.reasonCat !== filters.reason) return false;
      if (filters.from && String(r.date || '') < filters.from) return false;
      if (filters.to && String(r.date || '') > filters.to) return false;
      return true;
    });
    const pageSize = [5, 10, 20, 30, 50].includes(state.txPageSize) ? state.txPageSize : 10;
    const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
    const activePage = Math.min(Math.max(0, (state.txPage || 1) - 1), pages - 1);
    const visible = filtered.slice(activePage * pageSize, (activePage + 1) * pageSize);
    const reverseDateVal = state.txReverseDate || eng.taipeiDate();
    const rowsHtml = visible.map((row) => {
      const isReversal = Boolean(row.reversalOf);
      const isReversed = reversedIds.has(row.id);
      const rp = Number.isFinite(Number(row.realizedPl)) && row.realizedPl !== null && row.realizedPl !== undefined ? Number(row.realizedPl) : null;
      const realizedText = rp === null ? '—' : row.currency === 'TWD' ? fmtSignedTwd(rp) : `${row.currency} ${rp > 0 ? '+' : ''}${fmtPrice(rp, row.currency)}`;
      const sideBadge = `<span class="pf-tx-badge ${row.side === 'buy' ? 'pf-tx-badge-buy' : 'pf-tx-badge-sell'}">${escapeHtml(row.side === 'buy' ? t('portfolio.txSideBuy', undefined, '買進') : t('portfolio.txSideSell', undefined, '賣出'))}</span>`;
      const revBadge = isReversal ? `<span class="pf-tx-badge pf-tx-badge-reversal">${escapeHtml(t('portfolio.txReversalBadge', undefined, '沖正'))}</span>` : '';
      const reversedBadge = isReversed ? `<span class="pf-tx-badge pf-tx-badge-reversed">${escapeHtml(t('portfolio.txReversedBadge', undefined, '已沖正'))}</span>` : '';
      const canReverse = !isDemo && !isReversal && !isReversed;
      const confirmHtml = canReverse && state.txReverseId === row.id
        ? `<div class="pf-tx-reverse-confirm mono"><div>${escapeHtml(t('portfolio.txReversalConfirm', undefined, '確認沖正此筆交易？'))}</div><div>${escapeHtml(`${row.date} ${row.market}:${row.symbol} ${fmtNum(row.quantity, 4)} × ${row.currency} ${fmtPrice(row.price, row.currency)} = ${row.currency} ${fmtPrice(row.amount, row.currency)}`)}</div><label class="pf-field"><span>${escapeHtml(t('portfolio.txDate', undefined, '日期'))}</span><input type="date" id="pfTxReverseDate" class="pf-input mono" value="${escapeHtml(reverseDateVal)}" /></label><label class="pf-field"><span>${escapeHtml(t('portfolio.txNote', undefined, '備註'))}</span><input type="text" id="pfTxReverseNote" class="pf-input" maxlength="240" value="${escapeHtml(state.txReverseNote || '')}" /></label><div class="pf-tx-reverse-actions"><button type="button" class="t-btn primary" id="pfTxReverseConfirm" data-pf-tx-reverse-confirm="${escapeHtml(row.id)}">${escapeHtml(t('portfolio.txReverseBtn', undefined, '沖正'))}</button><button type="button" class="t-btn" id="pfTxReverseCancel">${escapeHtml(t('common.cancel', undefined, '取消'))}</button></div></div>`
        : '';
      const canEdit = !isDemo && !isReversal;
      const canDelete = !isDemo;
      const editBtnHtml = canEdit ? `<button type="button" class="t-btn pf-tx-edit-btn" data-pf-tx-edit="${escapeHtml(row.id)}">${escapeHtml(t('portfolio.txEditBtn', undefined, '編輯'))}</button>` : '';
      const deleteBtnHtml = canDelete ? `<button type="button" class="t-btn pf-del-btn pf-tx-delete-btn" data-pf-tx-delete="${escapeHtml(row.id)}">${escapeHtml(t('portfolio.txDeleteBtn', undefined, '刪除'))}</button>` : '';
      const deleteConfirmHtml = canDelete && state.txDeleteId === row.id
        ? `<div class="pf-tx-delete-confirm mono"><div>${escapeHtml(t('portfolio.txDeleteConfirm', undefined, '確認刪除此筆交易？'))}</div><div>${escapeHtml(`${row.date} ${row.market}:${row.symbol} ${fmtNum(row.quantity, 4)} × ${row.currency} ${fmtPrice(row.price, row.currency)} = ${row.currency} ${fmtPrice(row.amount, row.currency)}`)}</div>${state.txError ? `<div class="pf-tx-error-text">${escapeHtml(state.txError.key ? t(state.txError.key, state.txError.vars, state.txError.fb || state.txError.key) : (state.txError.fb || ''))}</div>` : ''}<div class="pf-tx-delete-actions"><button type="button" class="t-btn pf-del-btn" id="pfTxDeleteConfirm" data-pf-tx-delete-confirm="${escapeHtml(row.id)}">${escapeHtml(t('portfolio.txDeleteBtn', undefined, '刪除'))}</button><button type="button" class="t-btn" id="pfTxDeleteCancel">${escapeHtml(t('common.cancel', undefined, '取消'))}</button></div></div>`
        : '';
      const actionHtml = canReverse || canEdit || canDelete
        ? `${editBtnHtml}${canReverse ? `<button type="button" class="t-btn pf-tx-reverse-btn" data-pf-tx-reverse="${escapeHtml(row.id)}">${escapeHtml(t('portfolio.txReverseBtn', undefined, '沖正'))}</button>` : ''}${deleteBtnHtml}${confirmHtml}${deleteConfirmHtml}`
        : '';
      return `<tr class="${isReversal ? 'pf-tx-row-reversal' : ''}"><td class="mono">${escapeHtml(row.date || '')}</td><td><div class="pf-sym-cell"><span class="pf-mkt-badge">${escapeHtml(row.market || '')}</span><span>${escapeHtml(row.symbol || '')}</span></div>${row.name ? `<div class="pf-sym-name">${escapeHtml(row.name)}</div>` : ''}</td><td>${sideBadge}${revBadge}${reversedBadge}</td><td class="num mono">${escapeHtml(`${fmtNum(row.quantity, 4)} × ${row.currency || ''} ${fmtPrice(row.price, row.currency)} = ${row.currency || ''} ${fmtPrice(row.amount, row.currency)}`)}</td><td class="num mono ${rp !== null ? signClass(rp) : ''}">${escapeHtml(realizedText)}</td><td><div>${escapeHtml(txReasonLabel(row.reasonCat))}</div>${row.note ? `<div class="pf-sub">${escapeHtml(row.note)}</div>` : ''}</td><td><div class="pf-row-actions">${actionHtml}</div></td></tr>`;
    }).join('');
    return `
      <section class="pane pf-panel pf-tx-panel">
        <div class="pane-head">
          <div class="head-left">
            <h2 class="pane-title">${escapeHtml(state.txEditId ? t('portfolio.txEditTitle', undefined, '編輯交易') : t('portfolio.txFormTitle', undefined, '登錄交易'))}</h2>
            <span class="pane-tag mono">${escapeHtml(t('portfolio.totalRecords', { count: sorted.length }, `共 ${sorted.length} 筆`))}</span>
          </div>
          <span class="pane-ts mono" id="pfTxFormHint">${escapeHtml(t('portfolio.scanningAuto', undefined, '台股上市櫃 / 美股'))} · ${escapeHtml(t('portfolio.marketJpOpt', undefined, 'JP (日股)'))}</span>
        </div>
        <form id="pfTxForm" class="pf-tx-form">
          <label class="pf-field pf-tx-field"><span>${escapeHtml(t('portfolio.txColSide', undefined, '類型'))}</span><select id="pfTxSide" class="pf-select mono" ${dis}>${sideOpts}</select></label>
          <label class="pf-field pf-tx-field" id="pfTxMarketField" ${draft.side === 'sell' ? 'hidden' : ''}><span>${escapeHtml(t('portfolio.market', undefined, '市場'))}</span><select id="pfTxMarket" class="pf-select mono" ${dis} ${locked ? 'disabled' : ''}>${mktOpts}</select></label>
          <label class="pf-field pf-tx-field" id="pfTxSymbolField" ${draft.side === 'sell' ? 'hidden' : ''}><span>${escapeHtml(t('portfolio.codeLabel', undefined, '代碼'))}</span><span class="pf-sym-search-wrap" id="pfTxSymSearchWrap"><input type="text" id="pfTxSymbol" class="pf-input mono" autocomplete="off" placeholder="${escapeHtml(t('portfolio.symbolInputPlaceholder', undefined, '輸入代碼或搜尋'))}" value="${escapeHtml(draft.symbol || '')}" ${dis} ${locked ? 'disabled' : ''} required /><span class="symbol-dropdown pf-sym-dropdown" id="pfTxSymDropdown" hidden></span></span></label>
          <label class="pf-field pf-tx-field" id="pfTxHoldingField" ${draft.side === 'buy' ? 'hidden' : ''}><span>${escapeHtml(t('portfolio.txFilterInstrument', undefined, '標的'))}</span><select id="pfTxHoldingSelect" class="pf-select mono" ${dis} required>${holdingOpts}</select></label>
          <label class="pf-field pf-tx-field"><span>${escapeHtml(t('portfolio.nameOptional', undefined, '名稱 (選填)'))}</span><input type="text" id="pfTxName" class="pf-input" placeholder="${escapeHtml(t('portfolio.nameOptionalPlaceholder', undefined, '選填，留空可不填'))}" value="${escapeHtml(nameVal)}" ${dis} ${draft.side === 'sell' ? 'disabled' : ''} /></label>
          <label class="pf-field pf-tx-field"><span>${escapeHtml(t('portfolio.txDate', undefined, '日期'))}</span><input type="date" id="pfTxDate" class="pf-input mono" value="${escapeHtml(draft.date || eng.taipeiDate())}" ${dis} required /></label>
          <label class="pf-field pf-tx-field"><span>${escapeHtml(t('portfolio.txQuantity', undefined, '股數'))}</span><input type="number" id="pfTxQty" class="pf-input mono" min="0" step="any" value="${escapeHtml(draft.quantity === undefined || draft.quantity === null ? '' : String(draft.quantity))}" ${dis} required /></label>
          <label class="pf-field pf-tx-field"><span>${escapeHtml(t('portfolio.txPrice', undefined, '成交價'))}</span><span class="pf-tx-price-row"><input type="number" id="pfTxPrice" class="pf-input mono" min="0" step="any" value="${escapeHtml(draft.price === undefined || draft.price === null ? '' : String(draft.price))}" ${dis} required /><button type="button" class="t-btn" id="pfTxFillQuote" ${dis}>${escapeHtml(t('portfolio.txFillQuote', undefined, '帶入報價'))}</button></span></label>
          <div class="pf-field pf-tx-field"><span>${escapeHtml(t('portfolio.txAmount', undefined, '金額'))}</span><span id="pfTxAmountPreview" class="mono pf-tx-amount-preview">${escapeHtml(previewText)}</span></div>
          <label class="pf-field pf-tx-field"><span>${escapeHtml(t('portfolio.txReason', undefined, '操作原因'))}</span><select id="pfTxReason" class="pf-select mono" ${dis} required>${reasonOpts}</select></label>
          <label class="pf-field pf-tx-field pf-tx-field-wide"><span>${escapeHtml(t('portfolio.txNote', undefined, '備註'))}</span><input type="text" id="pfTxNote" class="pf-input" maxlength="240" placeholder="${escapeHtml(t('portfolio.notePlaceholder', undefined, '例如：手動補登'))}" value="${escapeHtml(draft.note || '')}" ${dis} /></label>
          <label class="pf-field pf-tx-field" id="pfTxTargetField" ${draft.side === 'sell' || isExistingBuy || state.txEditId ? 'hidden' : ''}><span>${escapeHtml(t('portfolio.txTargetPctOpt', undefined, '目標比例選填 (%)'))}</span><input type="number" id="pfTxTargetPct" class="pf-input mono" min="0" max="100" step="0.1" value="${escapeHtml(draft.targetPct === undefined || draft.targetPct === null ? '' : String(draft.targetPct))}" placeholder="0" ${dis} ${draft.side === 'sell' || isExistingBuy || state.txEditId ? 'disabled' : ''} /></label>
          <div class="pf-tx-submit"><button type="submit" class="t-btn primary" ${dis}>${escapeHtml(state.txEditId ? t('portfolio.txEditSubmit', undefined, '儲存變更') : draft.side === 'sell' ? t('portfolio.txSubmitSell', undefined, '登錄賣出') : t('portfolio.txSubmitBuy', undefined, '登錄買進'))}</button>${state.txEditId ? `<button type="button" class="t-btn" id="pfTxEditCancel">${escapeHtml(t('common.cancel', undefined, '取消'))}</button>` : ''}</div>
        </form>
      </section>
      <section class="pane pf-panel pf-tx-panel">
        <div class="pane-head">
          <div class="head-left">
            <h2 class="pane-title">${escapeHtml(t('portfolio.transactionsTab', undefined, '交易明細 Transactions'))}</h2>
            <span class="pane-tag mono">${escapeHtml(t('portfolio.totalRecords', { count: filtered.length }, `共 ${filtered.length} 筆`))}</span>
          </div>
        </div>
        <div class="pf-tx-filters mono">
          <label class="pf-field pf-tx-field"><span>${escapeHtml(t('portfolio.txFilterInstrument', undefined, '標的'))}</span><select id="pfTxFilterInstrument" class="pf-select mono"><option value="">—</option>${instOpts}</select></label>
          <label class="pf-field pf-tx-field"><span>${escapeHtml(t('portfolio.txFilterSide', undefined, '類型'))}</span><select id="pfTxFilterSide" class="pf-select mono"><option value="" ${!filters.side ? 'selected' : ''}>—</option><option value="buy" ${filters.side === 'buy' ? 'selected' : ''}>${escapeHtml(t('portfolio.txSideBuy', undefined, '買進'))}</option><option value="sell" ${filters.side === 'sell' ? 'selected' : ''}>${escapeHtml(t('portfolio.txSideSell', undefined, '賣出'))}</option></select></label>
          <label class="pf-field pf-tx-field"><span>${escapeHtml(t('portfolio.txFilterReason', undefined, '原因分類'))}</span><select id="pfTxFilterReason" class="pf-select mono"><option value="">—</option>${cats.map((cat) => `<option value="${escapeHtml(cat)}" ${filters.reason === cat ? 'selected' : ''}>${escapeHtml(txReasonLabel(cat))}</option>`).join('')}</select></label>
          <label class="pf-field pf-tx-field"><span>${escapeHtml(t('portfolio.txFilterPeriod', undefined, '期間'))}</span><span class="pf-tx-period"><input type="date" id="pfTxPeriodFrom" class="pf-input mono" value="${escapeHtml(filters.from || '')}" /><input type="date" id="pfTxPeriodTo" class="pf-input mono" value="${escapeHtml(filters.to || '')}" /></span></label>
          <label class="pf-field pf-tx-field"><span>${escapeHtml(t('portfolio.txSortLabel', undefined, '排序'))}</span><select id="pfTxSort" class="pf-select mono"><option value="trade" ${state.txSortMode !== 'modified' ? 'selected' : ''}>${escapeHtml(t('portfolio.txSortByTradeDate', undefined, '交易日期'))}</option><option value="modified" ${state.txSortMode === 'modified' ? 'selected' : ''}>${escapeHtml(t('portfolio.txSortByModified', undefined, '更動日期'))}</option></select></label>
          <div class="pf-tx-filter-reset"><button type="button" class="t-btn" id="pfTxFilterReset">${escapeHtml(t('portfolio.txFilterReset', undefined, '重置篩選'))}</button></div>
        </div>
        <div class="pf-table-wrap">
          ${visible.length === 0 ? `<div class="pf-empty mono">${escapeHtml(t('portfolio.txNoData', undefined, '尚無交易明細'))}</div>` : `<table class="term-table mono pf-table pf-tx-table"><thead><tr><th>${escapeHtml(t('portfolio.txColDate', undefined, '日期'))}</th><th>${escapeHtml(t('portfolio.txColInstrument', undefined, '標的'))}</th><th>${escapeHtml(t('portfolio.txColSide', undefined, '類型'))}</th><th class="num">${escapeHtml(t('portfolio.txColQtyPrice', undefined, '股數 × 成交價 = 金額'))}</th><th class="num">${escapeHtml(t('portfolio.txColRealized', undefined, '已實現損益'))}</th><th>${escapeHtml(t('portfolio.txColReason', undefined, '原因分類 + 備註'))}</th><th>${escapeHtml(t('portfolio.colActions', undefined, '操作'))}</th></tr></thead><tbody>${rowsHtml}</tbody></table>`}
        </div>
        <div class="pf-history-pager mono pf-tx-pager">
          <label>${escapeHtml(t('portfolio.perPage', undefined, '每頁'))}<select id="pfTxPageSize" class="pf-select mono">${[5, 10, 20, 30, 50].map((s) => `<option value="${s}" ${pageSize === s ? 'selected' : ''}>${escapeHtml(t('portfolio.recordsUnit', { count: s }, `${s} 筆`))}</option>`).join('')}</select></label>
          <button type="button" class="t-btn" id="pfTxPrev" ${activePage === 0 ? 'disabled' : ''}>${escapeHtml(t('portfolio.prevPage', undefined, '上一頁'))}</button>
          <span>${escapeHtml(t('portfolio.pageIndicator', { page: activePage + 1, pages }, `第 ${activePage + 1} / ${pages} 頁`))}</span>
          <button type="button" class="t-btn" id="pfTxNext" ${activePage >= pages - 1 ? 'disabled' : ''}>${escapeHtml(t('portfolio.nextPage', undefined, '下一頁'))}</button>
          <span>${escapeHtml(t('portfolio.totalRecords', { count: filtered.length }, `共 ${filtered.length} 筆`))}</span>
        </div>
      </section>
    `;
  }

  function renderGatekeeperTabHtml(portfolio, transactions) {
    const eng = E();
    const isDemo = state.mode === 'demo';
    const gk = state.gatekeeper;
    const goal = eng.normalizeInvestmentGoal(portfolio && portfolio.investmentGoal);
    const goalDisplay = (state.mode === 'local' && state.gkGoalDraft) ? state.gkGoalDraft : goal;
    const goalDisabled = isDemo ? 'disabled' : '';
    const settings = loadGatekeeperLlmSettings();
    const hasKey = !!(settings && typeof settings.apiKey === 'string' && settings.apiKey.trim().length > 0);
    const instruments = eng.buildGatekeeperInstrumentList(portfolio, transactions);
    const instrumentKeys = new Set(instruments.map((it) => it.key));
    const isAllScope = gk.instrumentKey === GK_ALL_KEY;
    if (!isAllScope && !instrumentKeys.has(gk.instrumentKey)) {
      gk.instrumentKey = instruments.length ? instruments[0].key : '';
    }
    const nowAllScope = gk.instrumentKey === GK_ALL_KEY;
    const selParts = gk.instrumentKey ? gk.instrumentKey.split(':') : [];
    const selMarket = selParts[0] || '';
    const selSymbol = selParts.slice(1).join(':') || '';
    const focusRows = eng.filterGatekeeperTransactions(transactions, selMarket, selSymbol);
    if (!focusRows.some((row) => row.id === gk.focusTxId)) gk.focusTxId = '';
    const runDisabled = gk.loading || !gk.instrumentKey ? 'disabled' : '';
    const instrumentOpts = instruments.length
      ? `<option value="${GK_ALL_KEY}" ${gk.instrumentKey === GK_ALL_KEY ? 'selected' : ''}>${escapeHtml(t('portfolio.gkAllInstruments', undefined, '全標的'))}</option>` + instruments.map((it) => {
          const label = `${it.market}:${it.symbol}` + (it.name ? ` ${it.name}` : '') + (it.closed ? ` · ${t('portfolio.gkClosedTag', undefined, '已清倉')}` : '');
          return `<option value="${escapeHtml(it.key)}" ${it.key === gk.instrumentKey ? 'selected' : ''}>${escapeHtml(label)}</option>`;
        }).join('')
      : `<option value="">${escapeHtml(t('portfolio.gkNoInstrument', undefined, '尚無持股或交易紀錄'))}</option>`;
    const focusOptsFirst = `<option value="">${escapeHtml(t('portfolio.gkFocusTxAll', undefined, '全部交易（標的整體）'))}</option>`;
    const focusOpts = nowAllScope ? '' : focusRows.map((row) => {
      const sideText = row.side === 'buy' ? t('portfolio.txSideBuy', undefined, '買進') : t('portfolio.txSideSell', undefined, '賣出');
      const label = `${row.date || ''} · ${sideText} · ${fmtNum(row.quantity, 4)} × ${row.currency || ''} ${fmtPrice(row.price, row.currency)}`;
      return `<option value="${escapeHtml(row.id || '')}" ${row.id === gk.focusTxId ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('');
    let reportHtml = '';
    if (gk.result) {
      const rep = eng.normalizeGatekeeperReport(gk.result);
      const metaParts = [];
      if (rep.scope === 'all') metaParts.push(t('portfolio.gkAllScopeNote', { count: rep.instrumentCount }, ('全標的彙總 · ' + rep.instrumentCount + ' 檔')));
      if (rep.fiscalPeriod) metaParts.push(t('portfolio.gkFiscalPeriod', { period: rep.fiscalPeriod }, ('財報期別：' + rep.fiscalPeriod)));
      if (rep.cached) metaParts.push(t('portfolio.gkCachedNote', undefined, '快取結果'));
      const metaText = metaParts.join(' · ');
      const disciplineItems = rep.disciplineAndFlaws.length
        ? rep.disciplineAndFlaws.map((bullet) => `<li>${escapeHtml(bullet)}</li>`).join('')
        : `<li>${escapeHtml(t('portfolio.gkNoData', undefined, '無資料'))}</li>`;
      const financialsItems = rep.financialsVsThesisGap.length
        ? rep.financialsVsThesisGap.map((bullet) => `<li>${escapeHtml(bullet)}</li>`).join('')
        : `<li>${escapeHtml(t('portfolio.gkNoData', undefined, '無資料'))}</li>`;
      const missingThesisHtml = rep.missingThesisFlags.hasAnyMissing
        ? `<div class="pf-gk-missing-thesis" id="pfGkMissingThesis"><div class="pf-gk-missing-title">${escapeHtml(t('portfolio.gkMissingThesisTitle', undefined, '缺少基準論點，建議補填'))}</div>${rep.missingThesisFlags.missingPortfolioGoal ? `<div>${escapeHtml(t('portfolio.gkMissingPortfolioGoal', undefined, '尚未填寫投資目標與核心紀律'))}</div>` : ''}${rep.missingThesisFlags.missingTradeReasons ? `<div>${escapeHtml(t('portfolio.gkMissingTradeReasons', undefined, '該標的交易明細皆尚未填寫操作原因或備註'))}</div>` : ''}</div>`
        : '';
      const missingDataHtml = rep.missingDataNotes.length
        ? `<div class="pf-gk-missing-data mono" id="pfGkMissingData"><span class="pf-gk-missing-title">${escapeHtml(t('portfolio.gkMissingDataTitle', undefined, '缺料提示'))}</span> ${rep.missingDataNotes.map((code) => escapeHtml(gatekeeperMissingDataText(code))).join(' · ')}</div>`
        : '';
      const metaBarHtml = metaText
        ? `<div class="pf-gk-meta-bar mono" id="pfGkMetaBar">${escapeHtml(metaText)}</div>`
        : '';
      reportHtml = metaBarHtml
        + missingThesisHtml + missingDataHtml
        + `<section class="pf-gk-section"><h3 class="pf-gk-section-title">${escapeHtml(t('portfolio.gkSectionDiscipline', undefined, '交易紀律與執行觀察'))}</h3><ul class="pf-gk-bullet-list" id="pfGkDisciplineList">${disciplineItems}</ul></section>`
        + `<section class="pf-gk-section"><h3 class="pf-gk-section-title">${escapeHtml(t('portfolio.gkSectionFinancialsGap', undefined, '最新財報與原理由落差'))}</h3><ul class="pf-gk-bullet-list" id="pfGkFinancialsList">${financialsItems}</ul></section>`;
    } else if (gk.loading) {
      reportHtml = '';
    } else if (gk.errorKind === 'failed') {
      reportHtml = `<div class="pf-gk-error-card" id="pfGkError"><span id="pfGkErrorText">${escapeHtml(gk.errorText || t('portfolio.gkReviewFailed', undefined, '紀律審查失敗'))}</span><button type="button" class="t-btn" id="pfGkRetryBtn">${escapeHtml(t('portfolio.gkRetry', undefined, '重試'))}</button></div>`;
    } else if (gk.errorKind === 'no_key' || !hasKey) {
      reportHtml = `<div class="pf-gk-no-key-card" id="pfGkNoKey"><div class="pf-gk-no-key-title">${escapeHtml(t('portfolio.gkNoKeyTitle', undefined, '尚未設定 API 金鑰'))}</div><div>${escapeHtml(t('portfolio.gkNoKeyHint', undefined, '在左下角「LLM 設定」填入 API 金鑰後即可啟動守門人審查。'))}</div><button type="button" class="t-btn primary" id="pfGkOpenSettingsBtn">${escapeHtml(t('portfolio.gkOpenSettings', undefined, '前往 LLM 設定'))}</button></div>`;
    } else {
      reportHtml = `<div class="pf-gk-idle mono" id="pfGkIdle">${escapeHtml(t('portfolio.gkIdleHint', undefined, '選擇標的後按「啟動紀律審查」，由 LLM 依交易紀律與財報落差進行事後審查。'))}</div>`;
    }
    const skeletonHtml = gk.loading ? `<div class="pf-gk-skeleton" id="pfGkSkeleton">${'<div class="pf-gk-skeleton-line"></div>'.repeat(2)}</div>` : '';
    const statusHtml = gk.loading
      ? `<div class="pf-gk-status mono is-loading" id="pfGkStatus" role="status"><span class="pf-gk-live-dot" aria-hidden="true"></span><span class="pf-gk-status-text" id="pfGkStatusText">${escapeHtml(gk.progressMessage || t('portfolio.gkReviewing', undefined, '審查中…（連線後端串流進度）'))}</span><span class="pf-gk-elapsed" id="pfGkElapsed">${escapeHtml(buildGatekeeperElapsedText(gk))}</span></div>`
        + `<div class="pf-gk-stream-log mono" id="pfGkStreamLog" aria-live="polite">${renderGatekeeperStreamLinesHtml(gk.progressLines)}</div>`
      : `<div class="pf-gk-status mono" id="pfGkStatus" role="status"></div>`;
    return `
      <section class="pane pf-panel pf-gk-goal-panel">
        <div class="pane-head"><div class="head-left"><h2 class="pane-title">${escapeHtml(t('portfolio.gkGoalSectionTitle', undefined, '投資目標'))}</h2></div></div>
        <form class="pf-gk-goal-form" id="pfGkGoalForm">
          <label class="pf-field pf-gk-field-wide"><span>${escapeHtml(t('portfolio.gkGoalStrategyLabel', undefined, '投資目標與核心紀律'))}</span><textarea id="pfGkGoalStrategy" class="pf-input pf-gk-textarea" maxlength="4000" rows="3" placeholder="${escapeHtml(t('portfolio.gkGoalStrategyLabel', undefined, '投資目標與核心紀律'))}" ${goalDisabled}>${escapeHtml(goalDisplay.strategy)}</textarea></label>
          <label class="pf-field pf-gk-field-wide"><span>${escapeHtml(t('portfolio.gkGoalAllocationLabel', undefined, '目標配置／標的原則'))}</span><textarea id="pfGkGoalAllocation" class="pf-input pf-gk-textarea" maxlength="4000" rows="3" placeholder="${escapeHtml(t('portfolio.gkGoalAllocationLabel', undefined, '目標配置／標的原則'))}" ${goalDisabled}>${escapeHtml(goalDisplay.allocationPrinciples)}</textarea></label>
          <div class="pf-gk-goal-actions"><button type="submit" class="t-btn primary" id="pfGkGoalSave" ${goalDisabled}>${escapeHtml(t('portfolio.gkGoalSave', undefined, '儲存投資目標'))}</button><span class="pf-sub mono pf-gk-goal-status" id="pfGkGoalUpdatedAt" data-save-state="${escapeHtml(state.gkGoalSaveState || 'idle')}">${escapeHtml(formatGoalStatusText(goal))}</span></div>
          ${state.gkGoalError ? `<div class="pf-tx-error-text mono" id="pfGkGoalError" role="alert">${escapeHtml(state.gkGoalError)}</div>` : '<div id="pfGkGoalError"></div>'}
        </form>
      </section>
      <section class="pane pf-panel pf-gk-review-panel">
        <div class="pane-head"><div class="head-left"><h2 class="pane-title">${escapeHtml(t('portfolio.gkReviewSectionTitle', undefined, '標的紀律審查'))}</h2></div></div>
        <div class="pf-gk-controls">
          <label class="pf-field"><span>${escapeHtml(t('portfolio.gkSymbolLabel', undefined, '審查標的'))}</span><select id="pfGkSymbolSelect" class="pf-select mono" ${instruments.length ? '' : 'disabled'}>${instrumentOpts}</select></label>
          <label class="pf-field"><span>${escapeHtml(t('portfolio.gkFocusTxLabel', undefined, '聚焦交易（選填）'))}</span><select id="pfGkFocusTxSelect" class="pf-select mono" ${nowAllScope ? 'disabled' : ''}>${focusOptsFirst}${focusOpts}</select></label>
          <div class="pf-gk-actions"><button type="button" class="t-btn primary" id="pfGkRunBtn" ${runDisabled}>${escapeHtml(t('portfolio.gkRunReview', undefined, '啟動紀律審查'))}</button><button type="button" class="t-btn" id="pfGkRerunBtn" ${runDisabled}>${escapeHtml(t('portfolio.gkRerunReview', undefined, '重新審查'))}</button></div>
        </div>
        ${statusHtml}
        ${skeletonHtml}
        <div class="pf-gk-report" id="pfGkReport">${reportHtml}</div>
      </section>
    `;
  }

  function render() {
    const container = state.container;
    if (!container) return;
    const eng = E();
    const { portfolio, snapshot, history, transactions, settings } = activeData();
    const evaluation = eng.evaluatePortfolio(portfolio, snapshot);
    const today = eng.taipeiDate();

    const totalStockTarget = (portfolio.holdings || []).reduce((s, h) => s + (Number(h.targetWeightPct) || 0), 0);
    const cashTarget = Number(portfolio.targetCashWeightPct) || 0;
    const unallocatedTarget = Math.max(0, 100 - totalStockTarget - cashTarget);

    const editingHolding = state.editingKey
      ? (portfolio.holdings || []).find((h) => eng.quoteKey(h.market, h.symbol) === state.editingKey) || null
      : null;

    const manualHolding = state.manualModalKey
      ? (portfolio.holdings || []).find((h) => eng.quoteKey(h.market, h.symbol) === state.manualModalKey) || null
      : null;

    const fxRates = snapshot && snapshot.fx ? snapshot.fx.rates : null;
    const fxAsOf = snapshot && snapshot.fx ? snapshot.fx.asOf : '';
    const fxSource = snapshot && snapshot.fx ? snapshot.fx.source : '';
    const fetchErrors = (snapshot && Array.isArray(snapshot.errors) ? snapshot.errors : []).filter(Boolean);

    const actualStockPct =
      evaluation.complete && evaluation.totalAssetsTwd > 0 && evaluation.totalStockTwd !== undefined
        ? (evaluation.totalStockTwd / evaluation.totalAssetsTwd) * 100
        : undefined;
    const actualCashPct =
      evaluation.complete && evaluation.totalAssetsTwd > 0 && evaluation.totalCashTwd !== undefined
        ? (evaluation.totalCashTwd / evaluation.totalAssetsTwd) * 100
        : undefined;
    const totalPlPct =
      evaluation.complete && evaluation.totalCostBasisTwd > 0 && evaluation.totalUnrealizedPlTwd !== undefined
        ? (evaluation.totalUnrealizedPlTwd / evaluation.totalCostBasisTwd) * 100
        : undefined;

    const isDemo = state.mode === 'demo';
    const statusText = activeStatusMessage();
    const txStatusText = state.txError ? (state.txError.key ? t(state.txError.key, state.txError.vars, state.txError.fb) : state.txError.msg) : '';
    const incompleteLbl = t('portfolio.incomplete', undefined, '不完整');
    const actualStockStr = actualStockPct !== undefined ? actualStockPct.toFixed(1) + '%' : '—';
    const actualCashStr = actualCashPct !== undefined ? actualCashPct.toFixed(1) + '%' : '—';
    const idleFormHint = `${t('portfolio.scanningAuto', undefined, '台股上市櫃 / 美股')} · ${t('portfolio.marketJpOpt', undefined, 'JP (日股)')}`;

    container.innerHTML = `
      <div class="pf-shell">
        <header class="pf-header">
          <div class="pf-title-group">
            <h1 class="pf-title">${escapeHtml(t('portfolio.dashboardTitle', undefined, '獨立記帳 · 投資組合資產儀表板'))}</h1>
            <span class="pf-mode-pill mono ${isDemo ? 'demo' : 'local'}">
              ${escapeHtml(
                isDemo
                  ? t('portfolio.demoBadge', undefined, '示範模式（不寫入真實帳本）')
                  : t('portfolio.ledgerBadge', undefined, '獨立帳本 (portfolio_ledger.json)')
              )}
            </span>
            ${
              statusText
                ? `<span class="pf-status-msg mono ${state.txError ? (state.txErrorKind || 'err') : state.statusKind}">${escapeHtml(statusText)}</span>`
                : ''
            }
          </div>
          <div class="pf-actions">
            <button type="button" class="t-btn" id="pfBtnRefresh" ${isDemo || state.refreshing ? 'disabled' : ''}>
              ${escapeHtml(
                state.refreshing
                  ? t('portfolio.refreshing', undefined, '更新中…')
                  : t('portfolio.refreshQuotes', undefined, '更新市場行情')
              )}
            </button>
            <button type="button" class="t-btn ${isDemo ? 'active' : ''}" id="pfBtnToggleDemo">
              ${escapeHtml(
                isDemo
                  ? t('portfolio.switchToReal', undefined, '切回真實帳本')
                  : t('portfolio.switchToDemo', undefined, '切換示範模式')
              )}
            </button>
            <button type="button" class="t-btn" id="pfBtnExport">${escapeHtml(t('portfolio.exportJson', undefined, '匯出 JSON'))}</button>
            <button type="button" class="t-btn" id="pfBtnImport" ${isDemo ? 'disabled' : ''}>${escapeHtml(t('portfolio.importJson', undefined, '匯入 JSON'))}</button>
            <input type="file" id="pfImportFileInput" accept="application/json,.json" hidden />
            <button type="button" class="t-btn primary" id="pfBtnReturn">${escapeHtml(t('portfolio.returnToChart', undefined, '返回看盤'))}</button>
          </div>
        </header>

        <nav class="pf-tabs mono" aria-label="${escapeHtml(t('portfolio.tabsAria', undefined, '記帳視圖切換'))}">
          <button type="button" class="pf-tab-btn ${state.activeTab === 'overview' ? 'active' : ''}" data-pf-tab="overview">
            ${escapeHtml(t('portfolio.overviewTab', undefined, '總覽 Overview'))}
          </button>
          <button type="button" class="pf-tab-btn ${state.activeTab === 'transactions' ? 'active' : ''}" data-pf-tab="transactions">
            ${escapeHtml(t('portfolio.transactionsTab', undefined, '交易明細 Transactions'))}
          </button>
          <button type="button" class="pf-tab-btn ${state.activeTab === 'snapshots' ? 'active' : ''}" data-pf-tab="snapshots">
            ${escapeHtml(t('portfolio.snapshotsTab', undefined, '快照與年度 Snapshots · 時光機'))}
          </button>
          <button type="button" class="pf-tab-btn ${state.activeTab === 'gatekeeper' ? 'active' : ''}" data-pf-tab="gatekeeper">${escapeHtml(t('portfolio.gkTab', undefined, '紀律守門人 Gatekeeper'))}</button>
        </nav>

        ${
          !evaluation.complete || fetchErrors.length
            ? `
          <div class="pf-banner mono ${!evaluation.complete ? 'warn' : 'info'}" role="alert">
            ${
              !evaluation.complete
                ? `<div><strong>${escapeHtml(t('portfolio.incompleteBannerTitle', undefined, '估值不完整（已隱藏總資產與目標差額，不會以 0 或成本替代）：'))}</strong>${evaluation.missing
                    .map((m) => escapeHtml(m.message))
                    .join('、')}</div>`
                : ''
            }
            ${
              fetchErrors.length
                ? `<div><strong>${escapeHtml(t('portfolio.quoteNoticeTitle', undefined, '行情提醒：'))}</strong>${fetchErrors
                    .map((e) => escapeHtml(e.message || e.symbol || ''))
                    .join('；')}</div>`
                : ''
            }
          </div>
        `
            : ''
        }

        ${
          state.activeTab === 'snapshots'
            ? renderSnapshotsTabHtml(portfolio, history, evaluation)
            : state.activeTab === 'transactions'
              ? renderTransactionsTabHtml(portfolio, transactions, evaluation)
              : state.activeTab === 'gatekeeper'
                ? renderGatekeeperTabHtml(portfolio, transactions)
                : `
        <!-- KPI SUMMARY -->
        <section class="pf-kpi-grid">
          <div class="pf-kpi-card">
            <div class="pf-kpi-lbl">${escapeHtml(t('portfolio.totalAssetsTwd', undefined, '總資產 (TWD)'))}</div>
            <div class="pf-kpi-val mono">${escapeHtml(evaluation.complete ? `NT$ ${fmtInt(evaluation.totalAssetsTwd)}` : incompleteLbl)}</div>
            <div class="pf-kpi-sub mono">${escapeHtml(t('portfolio.twdBasis', undefined, '計價基準：TWD'))}</div>
          </div>
          <div class="pf-kpi-card">
            <div class="pf-kpi-lbl">${escapeHtml(t('portfolio.stockValueTwd', undefined, '股票市值 (TWD)'))}</div>
            <div class="pf-kpi-val mono">${escapeHtml(evaluation.complete ? `NT$ ${fmtInt(evaluation.totalStockTwd)}` : incompleteLbl)}</div>
            <div class="pf-kpi-sub mono">${escapeHtml(
              t('portfolio.ratioTargetSub', { actual: actualStockStr, target: totalStockTarget.toFixed(1) }, `佔比 ${actualStockStr} / 目標 ${totalStockTarget.toFixed(1)}%`)
            )}</div>
          </div>
          <div class="pf-kpi-card">
            <div class="pf-kpi-lbl">${escapeHtml(t('portfolio.cashTotalTwd', undefined, '現金總額 (TWD)'))}</div>
            <div class="pf-kpi-val mono">${escapeHtml(evaluation.complete ? `NT$ ${fmtInt(evaluation.totalCashTwd)}` : incompleteLbl)}</div>
            <div class="pf-kpi-sub mono">${escapeHtml(
              t('portfolio.ratioTargetSub', { actual: actualCashStr, target: cashTarget.toFixed(1) }, `佔比 ${actualCashStr} / 目標 ${cashTarget.toFixed(1)}%`)
            )}</div>
          </div>
          <div class="pf-kpi-card">
            <div class="pf-kpi-lbl">${escapeHtml(t('portfolio.costBasisTwd', undefined, '總投入成本 (TWD)'))}</div>
            <div class="pf-kpi-val mono">${escapeHtml(
              evaluation.totalCostBasisTwd !== undefined ? `NT$ ${fmtInt(evaluation.totalCostBasisTwd)}` : incompleteLbl
            )}</div>
            <div class="pf-kpi-sub mono">${escapeHtml(t('portfolio.fxConvertedSub', undefined, '依目前匯率換算'))}</div>
          </div>
          <div class="pf-kpi-card">
            <div class="pf-kpi-lbl">${escapeHtml(t('portfolio.unrealizedPricePl', undefined, '未實現價格損益'))}</div>
            <div class="pf-kpi-val mono ${evaluation.complete ? signClass(evaluation.totalUnrealizedPlTwd) : ''}">
              ${escapeHtml(
                evaluation.complete
                  ? `${fmtSignedTwd(evaluation.totalUnrealizedPlTwd)} (${fmtSignedPct(totalPlPct)})`
                  : incompleteLbl
              )}
            </div>
            <div class="pf-kpi-sub mono">${escapeHtml(t('portfolio.pricePlSub', undefined, '價格損益（現時匯率換算，不含歷史匯兌）'))}</div>
          </div>
        </section>

        <!-- FX & CASH BAR -->
        <section class="pane pf-panel">
          <div class="pane-head">
            <div class="head-left">
              <h2 class="pane-title">${escapeHtml(t('portfolio.cashSectionTitle', undefined, '現金餘額與匯率基準'))}</h2>
              <span class="pane-tag mono">
                USD/TWD ${fxRates && fxRates.USD ? fxRates.USD.toFixed(3) : '—'} · JPY/TWD ${
                  fxRates && fxRates.JPY ? fxRates.JPY.toFixed(4) : '—'
                }
                ${fxSource ? `(${escapeHtml(translateSource(fxSource))} ${escapeHtml(fxAsOf || '')})` : ''}
              </span>
            </div>
            <span class="pane-ts mono">${escapeHtml(
              t('portfolio.unallocatedPct', { pct: unallocatedTarget.toFixed(1) }, `未配置目標比例：${unallocatedTarget.toFixed(1)}%`)
            )}</span>
          </div>
          <form class="pf-cash-form" id="pfCashForm">
            <label class="pf-field">
              <span>${escapeHtml(t('portfolio.twdCash', undefined, 'TWD 現金'))}</span>
              <input type="number" id="pfCashTwd" class="pf-input mono" min="0" step="any" value="${portfolio.cash.TWD}" ${isDemo ? 'disabled' : ''} />
            </label>
            <label class="pf-field">
              <span>${escapeHtml(t('portfolio.usdCash', undefined, 'USD 現金'))}</span>
              <input type="number" id="pfCashUsd" class="pf-input mono" min="0" step="any" value="${portfolio.cash.USD}" ${isDemo ? 'disabled' : ''} />
            </label>
            <label class="pf-field">
              <span>${escapeHtml(t('portfolio.jpyCash', undefined, 'JPY 現金'))}</span>
              <input type="number" id="pfCashJpy" class="pf-input mono" min="0" step="any" value="${portfolio.cash.JPY}" ${isDemo ? 'disabled' : ''} />
            </label>
            <label class="pf-field">
              <span>${escapeHtml(t('portfolio.cashTargetPct', undefined, '現金目標比例 (%)'))}</span>
              <input type="number" id="pfCashTargetPct" class="pf-input mono" min="0" max="100" step="0.1" value="${cashTarget}" ${isDemo ? 'disabled' : ''} />
            </label>
            <div class="pf-cash-submit">
              <button type="submit" class="t-btn primary" ${isDemo || !editingHolding ? 'disabled' : ''}>${escapeHtml(t('portfolio.saveCash', undefined, '儲存現金設定'))}</button>
            </div>
          </form>
        </section>

        <!-- HOLDINGS FORM + TABLE -->
        <section class="pane pf-panel">
          <div class="pane-head">
            <div class="head-left">
              <h2 class="pane-title">${escapeHtml(t('portfolio.holdingsSectionTitle', undefined, '持股明細與再平衡試算'))}</h2>
              <span class="pane-tag mono">${escapeHtml(t('portfolio.holdingCount', { count: (portfolio.holdings || []).length }, `${(portfolio.holdings || []).length} 檔標的`))}</span>
            </div>
            <span class="pane-ts mono" id="pfFormHint">${escapeHtml(
              editingHolding
                ? t('portfolio.editingHint', { market: editingHolding.market, symbol: editingHolding.symbol }, `編輯中：${editingHolding.market}:${editingHolding.symbol}`)
                : isDemo || !editingHolding
                  ? t('portfolio.txHoldingSettingsHint', undefined, '新增持股請至交易明細以買進登錄；此表單僅供設定既有持股')
                  : idleFormHint
            )}</span>
          </div>

          ${
            editingHolding
              ? `<form class="pf-holding-form" id="pfHoldingForm">
            <label class="pf-field">
              <span>${escapeHtml(t('portfolio.market', undefined, '市場'))}</span>
              <select id="pfHoldMarket" class="pf-select mono" ${isDemo ? 'disabled' : ''}>
                ${eng.MARKETS.map(
                  (m) => `<option value="${m}" ${editingHolding.market === m ? 'selected' : ''}>${m}</option>`
                ).join('')}
              </select>
            </label>
            <label class="pf-field pf-sym-field">
              <span>${escapeHtml(t('portfolio.codeLabel', undefined, '代碼'))}</span>
              <div class="pf-sym-search-wrap" id="pfSymSearchWrap">
                <input type="text" id="pfHoldSymbol" class="pf-input mono" autocomplete="off" placeholder="${escapeHtml(t('portfolio.symbolInputPlaceholder', undefined, '輸入代碼或搜尋'))}" value="${escapeHtml(editingHolding.symbol)}" ${isDemo ? 'disabled' : ''} required />
                <div class="symbol-dropdown pf-sym-dropdown" id="pfSymDropdown" hidden></div>
              </div>
            </label>
            <label class="pf-field">
              <span>${escapeHtml(t('portfolio.nameOptional', undefined, '名稱 (選填)'))}</span>
              <input type="text" id="pfHoldName" class="pf-input" placeholder="${escapeHtml(t('portfolio.nameOptionalPlaceholder', undefined, '選填，留空可不填'))}" value="${escapeHtml(editingHolding.name || '')}" ${isDemo ? 'disabled' : ''} />
            </label>
            <label class="pf-field">
              <span>${escapeHtml(t('portfolio.targetPct', undefined, '目標比例 (%)'))}</span>
              <input type="number" id="pfHoldTargetPct" class="pf-input mono" min="0" max="100" step="0.1" value="${editingHolding.targetWeightPct}" placeholder="0" ${isDemo ? 'disabled' : ''} required />
            </label>
            <label class="pf-field">
              <span>${escapeHtml(t('portfolio.longTargetOptional', undefined, '長期目標價 (選填)'))}</span>
              <input type="number" id="pfHoldTargetPrice" class="pf-input mono" min="0" step="any" value="${editingHolding.longTermTargetPrice ? editingHolding.longTermTargetPrice : ''}" placeholder="—" ${isDemo ? 'disabled' : ''} />
            </label>
            <div class="pf-holding-btns">
              <button type="submit" class="t-btn primary" ${isDemo ? 'disabled' : ''}>
                ${escapeHtml(t('portfolio.updateHolding', undefined, '更新持股'))}
              </button>
              <button type="button" class="t-btn" id="pfBtnCancelEdit">${escapeHtml(t('portfolio.cancel', undefined, '取消'))}</button>
            </div>
          </form>`
              : ''
          }

          <div class="pf-table-wrap">
            <table class="term-table mono pf-table">
              <thead>
                <tr>
                  <th>${escapeHtml(t('portfolio.symbol', undefined, '標的'))}</th>
                  <th class="num">${escapeHtml(t('portfolio.colSharesCost', undefined, '股數 / 均價'))}</th>
                  <th class="num">${escapeHtml(t('portfolio.colPriceSource', undefined, '現價 / 來源'))}</th>
                  <th class="num">${escapeHtml(t('portfolio.colMarketValue', undefined, '市值 (TWD)'))}</th>
                  <th class="num">${escapeHtml(t('portfolio.colWeightTarget', undefined, '現佔比 / 目標'))}</th>
                  <th class="num">${escapeHtml(t('portfolio.colGapRebalance', undefined, '目標差額 / 再平衡'))}</th>
                  <th class="num">${escapeHtml(t('portfolio.colPricePl', undefined, '價格損益'))}</th>
                  <th class="num">${escapeHtml(t('portfolio.colLongTarget', undefined, '長期目標價'))}</th>
                  <th>${escapeHtml(t('portfolio.colActions', undefined, '操作'))}</th>
                </tr>
              </thead>
              <tbody>
                ${
                  evaluation.holdings.length === 0
                    ? `<tr><td colspan="9" class="pf-empty-cell">${escapeHtml(t('portfolio.emptyTable', undefined, '尚無持股，請於上方表單新增或切換示範模式查看範例'))}</td></tr>`
                    : evaluation.holdings
                        .map((row) => {
                          const h = row.instrument;
                          const key = eng.quoteKey(h.market, h.symbol);
                          const q = row.quote;
                          const stale = q ? eng.isQuoteStale(q.asOf, today) : false;
                          const minSh = settings.marketMinimumShares[h.market] || 1;
                          const trade = eng.recommendWholeShareTrade(row.differenceNative, q && q.price, minSh);
                          const gapCur = eng.targetPriceGapPct(q && q.price, h.longTermTargetPrice);
                          const gapCost = eng.targetPriceGapFromCostPct(h.averageCost, h.longTermTargetPrice);
                          const yahooSym = eng.toYahooSymbol(h.market, h.symbol);

                          let tradeHtml = '—';
                          if (trade) {
                            if (trade.side === 'none' || trade.shares === 0) {
                              tradeHtml = `<span class="neu">${escapeHtml(t('portfolio.flat', undefined, '持平'))}</span>`;
                            } else if (trade.side === 'buy') {
                              tradeHtml = `<span class="up">${escapeHtml(t('portfolio.buyShares', { shares: fmtInt(trade.shares) }, `買進 ${fmtInt(trade.shares)} 股`))}</span>`;
                            } else {
                              tradeHtml = `<span class="down">${escapeHtml(t('portfolio.sellShares', { shares: fmtInt(trade.shares) }, `賣出 ${fmtInt(trade.shares)} 股`))}</span>`;
                            }
                          }

                          return `
                            <tr>
                              <td>
                                <div class="pf-sym-cell">
                                  <span class="pf-mkt-badge">${escapeHtml(h.market)}</span>
                                  <button type="button" class="pf-sym-link mono" data-open-sym="${escapeHtml(yahooSym)}" title="${escapeHtml(t('portfolio.openInTerminalTitle', { symbol: yahooSym }, `在主終端開啟 ${yahooSym}`))}">${escapeHtml(h.symbol)}</button>
                                </div>
                                ${h.name ? `<div class="pf-sym-name">${escapeHtml(h.name)}</div>` : ''}
                              </td>
                              <td class="num">
                                <div>${escapeHtml(t('portfolio.sharesUnit', { qty: fmtNum(h.quantity, 4) }, `${fmtNum(h.quantity, 4)} 股`))}</div>
                                <div class="pf-sub">${escapeHtml(row.currency)} ${fmtPrice(h.averageCost, row.currency)}</div>
                              </td>
                              <td class="num">
                                <div>${q ? `${escapeHtml(row.currency)} ${fmtPrice(q.price, row.currency)}` : `<span class="pf-missing">${escapeHtml(t('portfolio.missingPrice', undefined, '缺價'))}</span>`}</div>
                                ${
                                  q
                                    ? `<div class="pf-sub ${stale ? 'stale' : ''}">${escapeHtml(translateSource(q.source))} · ${escapeHtml(q.asOf)}${stale ? ` ${escapeHtml(t('portfolio.staleTag', undefined, '(過期)'))}` : ''}</div>`
                                    : ''
                                }
                              </td>
                              <td class="num">
                                ${row.currentValueTwd !== undefined ? `NT$ ${fmtInt(row.currentValueTwd)}` : '—'}
                              </td>
                              <td class="num">
                                <div>${row.currentWeightPct !== undefined ? row.currentWeightPct.toFixed(1) + '%' : '—'}</div>
                                <div class="pf-sub">${escapeHtml(t('portfolio.targetPrefix', { pct: h.targetWeightPct.toFixed(1) }, `目標 ${h.targetWeightPct.toFixed(1)}%`))}</div>
                              </td>
                              <td class="num">
                                <div>${row.differenceTwd !== undefined ? fmtSignedTwd(row.differenceTwd) : '—'}</div>
                                <div class="pf-sub">${tradeHtml}</div>
                              </td>
                              <td class="num ${signClass(row.unrealizedPlTwd)}">
                                <div>${row.unrealizedPlTwd !== undefined ? fmtSignedTwd(row.unrealizedPlTwd) : '—'}</div>
                                <div class="pf-sub">${row.unrealizedPlPct !== undefined ? fmtSignedPct(row.unrealizedPlPct) : '—'}</div>
                              </td>
                              <td class="num">
                                ${
                                  h.longTermTargetPrice
                                    ? `<div>${escapeHtml(row.currency)} ${fmtPrice(h.longTermTargetPrice, row.currency)}</div>
                                       <div class="pf-sub">${escapeHtml(
                                         t(
                                           'portfolio.gapCurCost',
                                           {
                                             cur: gapCur !== null ? fmtSignedPct(gapCur) : '—',
                                             cost: gapCost !== null ? fmtSignedPct(gapCost) : '—',
                                           },
                                           `距現價 ${gapCur !== null ? fmtSignedPct(gapCur) : '—'} / 成本 ${gapCost !== null ? fmtSignedPct(gapCost) : '—'}`
                                         )
                                       )}</div>`
                                    : '—'
                                }
                              </td>
                              <td>
                                <div class="pf-row-actions">
                                  <button type="button" class="t-btn pf-tx-quick-btn" data-pf-tx-buy="${escapeHtml(key)}" ${isDemo ? 'disabled' : ''}>${escapeHtml(t('portfolio.txQuickBuy', undefined, '買進'))}</button><button type="button" class="t-btn pf-tx-quick-btn" data-pf-tx-sell="${escapeHtml(key)}" ${isDemo ? 'disabled' : ''}>${escapeHtml(t('portfolio.txQuickSell', undefined, '賣出'))}</button><button type="button" class="t-btn" data-edit-key="${escapeHtml(key)}" ${isDemo ? 'disabled' : ''}>${escapeHtml(t('common.edit', undefined, '編輯'))}</button>
                                  <button type="button" class="t-btn" data-manual-key="${escapeHtml(key)}" ${isDemo ? 'disabled' : ''}>${escapeHtml(t('portfolio.manualPriceBtn', undefined, '手動價'))}</button>
                                  <button type="button" class="t-btn pf-del-btn" data-del-key="${escapeHtml(key)}" ${isDemo ? 'disabled' : ''}>${escapeHtml(t('common.delete', undefined, '刪除'))}</button>
                                </div>
                              </td>
                            </tr>
                          `;
                        })
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </section>

        ${renderAllocationPreviewHtml(evaluation, settings)}
        `
        }

        ${
          manualHolding
            ? `
          <div class="shutdown-modal-backdrop" id="pfManualModal" role="dialog" aria-modal="true" aria-label="${escapeHtml(t('portfolio.manualModalAria', undefined, '設定手動市價'))}">
            <div class="shutdown-modal">
              <header class="shutdown-modal-head">
                <span class="shutdown-modal-title">${escapeHtml(
                  t('portfolio.manualModalTitle', { market: manualHolding.market, symbol: manualHolding.symbol }, `手動市價覆寫 · ${manualHolding.market}:${manualHolding.symbol}`)
                )}</span>
                <button type="button" class="shutdown-modal-close" id="pfManualClose">&times;</button>
              </header>
              <form id="pfManualForm" class="shutdown-modal-body">
                <label class="pf-field">
                  <span>${escapeHtml(
                    t('portfolio.priceCurrency', { currency: eng.MARKET_CURRENCY_MAP[manualHolding.market] }, `價格 (${eng.MARKET_CURRENCY_MAP[manualHolding.market]})`)
                  )}</span>
                  <input type="number" id="pfManualPrice" class="pf-input mono" min="0" step="any" value="${
                    manualHolding.manualPriceOverride ? manualHolding.manualPriceOverride.price : ''
                  }" required />
                </label>
                <label class="pf-field" style="margin-top:8px;">
                  <span>${escapeHtml(t('portfolio.quoteDateFmt', undefined, '報價日期 (YYYY-MM-DD)'))}</span>
                  <input type="date" id="pfManualDate" class="pf-input mono" value="${
                    manualHolding.manualPriceOverride ? manualHolding.manualPriceOverride.asOf : today
                  }" required />
                </label>
                <footer class="shutdown-modal-foot" style="margin-top:14px;padding:0;border:none;background:transparent;">
                  ${
                    manualHolding.manualPriceOverride
                      ? `<button type="button" class="sb-btn danger" id="pfManualClear">${escapeHtml(t('portfolio.clearOverride', undefined, '清除覆寫'))}</button>`
                      : ''
                  }
                  <button type="button" class="sb-btn" id="pfManualCancel">${escapeHtml(t('portfolio.cancel', undefined, '取消'))}</button>
                  <button type="submit" class="sb-btn primary">${escapeHtml(t('portfolio.applyManualPrice', undefined, '套用手動價'))}</button>
                </footer>
              </form>
            </div>
          </div>
        `
            : ''
        }
      </div>
    `;

    bindEvents();
  }

  function bindEvents() {
    const c = state.container;
    if (!c) return;
    const eng = E();

    const byId = (id) => c.querySelector(`#${id}`);

    byId('pfBtnReturn')?.addEventListener('click', () => {
      if (state.mode === 'local' && state.gkGoalDraft) {
        void saveInvestmentGoal({ source: 'flush' });
      }
      if (typeof state.onReturnToTerminal === 'function') state.onReturnToTerminal();
    });

    byId('pfBtnToggleDemo')?.addEventListener('click', () => {
      state.mode = state.mode === 'demo' ? 'local' : 'demo';
      state.editingKey = null;
      state.manualModalKey = null;
      state.historyPage = 0;
      state.txDraft = null;
      state.txPage = 1;
      state.txFilters = { instrument: '', side: '', reason: '', from: '', to: '' };
      state.txReverseId = null;
      state.txReverseNote = '';
      state.txEditId = null;
      state.txDeleteId = null;
      state.txError = null;
      if (state.gkGoalSaveTimer) {
        clearTimeout(state.gkGoalSaveTimer);
        state.gkGoalSaveTimer = null;
      }
      state.gkGoalDraft = null;
      state.gkGoalSaveState = 'idle';
      state.gkGoalError = '';
      state.gatekeeper = { instrumentKey: '', focusTxId: '', loading: false, errorKind: '', errorText: '', result: null, seq: state.gatekeeper.seq + 1 };
      if (state.mode === 'demo') {
        setStatusKey('portfolio.switchedToDemo', null, '已切換至示範模式（不影響真實帳本）', '');
      } else {
        setStatusKey('portfolio.switchedToReal', null, '已切回獨立真實帳本', '');
      }
      render();
    });

    byId('pfBtnRefresh')?.addEventListener('click', () => {
      void refreshMarketQuotes();
    });

    byId('pfBtnExport')?.addEventListener('click', () => {
      const payload =
        state.mode === 'demo'
          ? { exportedAt: new Date().toISOString(), mode: 'demo', ...activeData() }
          : { exportedAt: new Date().toISOString(), mode: 'local', ...state.ledger };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `portfolio-ledger-${eng.taipeiDate()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setStatusKey('portfolio.exportedJson', null, '已匯出 JSON 備份', 'ok');
      render();
    });

    const importInput = byId('pfImportFileInput');
    byId('pfBtnImport')?.addEventListener('click', () => {
      importInput?.click();
    });
    importInput?.addEventListener('change', async (ev) => {
      const file = ev.target.files && ev.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const candidate = parsed.portfolio ? parsed : { portfolio: parsed };
        const errs = eng.validatePortfolioDocument(candidate.portfolio);
        if (errs.length) {
          setStatusKey('portfolio.importFailed', { msg: errs[0] }, `匯入失敗：${errs[0]}`, 'err');
          render();
          return;
        }
        // Fail-closed: any invalid tx row refuses the whole import (state.ledger untouched).
        const rawTx = Array.isArray(candidate.transactions) ? candidate.transactions : [];
        const parsedTx = eng.parseTransactions(rawTx);
        let txInvalid = parsedTx.length !== rawTx.length;
        if (!txInvalid) {
          const seenIds = new Set();
          for (const row of parsedTx) {
            if (!eng.isValidTransaction(row)) { txInvalid = true; break; }
            if (seenIds.has(row.id)) { txInvalid = true; break; }
            seenIds.add(row.id);
            if (row.reversalOf && !parsedTx.some((t) => t.id === row.reversalOf)) { txInvalid = true; break; }
          }
        }
        if (txInvalid) {
          setStatusKey('portfolio.txSaveRejected', { msg: 'invalid transaction row' }, '伺服器拒絕儲存：invalid transaction row', 'err');
          render();
          return;
        }
        state.ledger = normalizeLedger(candidate);
        await persistLedger();
        setStatusKey('portfolio.importedJson', null, '已匯入 JSON 並儲存帳本', 'ok');
      } catch (err) {
        setStatusKey('portfolio.importInvalidJson', { msg: err.message }, `匯入 JSON 格式錯誤：${err.message}`, 'err');
      } finally {
        ev.target.value = '';
        render();
      }
    });

    byId('pfCashForm')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (state.mode !== 'local') return;
      const twd = Number(byId('pfCashTwd').value);
      const usd = Number(byId('pfCashUsd').value);
      const jpy = Number(byId('pfCashJpy').value);
      const targetCashWeightPct = Number(byId('pfCashTargetPct').value);
      const nextPortfolio = {
        ...state.ledger.portfolio,
        cash: { TWD: twd, USD: usd, JPY: jpy },
        targetCashWeightPct,
      };
      const errs = eng.validatePortfolioDocument(nextPortfolio);
      if (errs.length) {
        setStatus(errs[0], 'err');
        render();
        return;
      }
      state.ledger.portfolio = nextPortfolio;
      await persistLedger();
    });

    byId('pfHoldingForm')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (state.mode !== 'local') return;
      let market = byId('pfHoldMarket').value;
      let rawSymbol = foldHalfWidthUpper(byId('pfHoldSymbol').value);
      let symbol = rawSymbol;
      let name = byId('pfHoldName').value.trim();

      if (!state.editingKey) return;
      const existing = state.editingKey
        ? state.ledger.portfolio.holdings.find((h) => eng.quoteKey(h.market, h.symbol) === state.editingKey)
        : null;
      if (!existing) return;
      const averageCost = existing.averageCost;
      const quantity = existing.quantity;

      const parsedSym = parseKbarSymbol(symbol);
      if (
        parsedSym &&
        (/\.(TW|TWO|T|JP|TYO|TSE|JPX)$/i.test(symbol) || /^(TW|TWSE|TPE|TWO|TPEX|OTC|TYO|TSE|JP|JPX):/i.test(symbol))
      ) {
        market = parsedSym.market;
        symbol = parsedSym.symbol;
      } else {
        symbol = symbol.replace(/\.(TW|TWO|T)$/i, '');
      }

      const targetWeightPct = Number(byId('pfHoldTargetPct').value);
      const rawTp = byId('pfHoldTargetPrice').value.trim();
      const longTermTargetPrice = rawTp ? Number(rawTp) : undefined;

      const entry = {
        market,
        symbol,
        name,
        averageCost: existing.averageCost,
        quantity: existing.quantity,
        targetWeightPct,
      };
      if (longTermTargetPrice !== undefined) entry.longTermTargetPrice = longTermTargetPrice;
      if (existing && existing.manualPriceOverride) entry.manualPriceOverride = existing.manualPriceOverride;
      if ('thesis' in existing || 'invalidationCondition' in existing || 'thesisUpdatedAt' in existing) {
        entry.thesis = existing.thesis || '';
        entry.invalidationCondition = existing.invalidationCondition || '';
        entry.thesisUpdatedAt = existing.thesisUpdatedAt || null;
      }

      const nextHoldings = state.ledger.portfolio.holdings.map((h) =>
        eng.quoteKey(h.market, h.symbol) === state.editingKey ? entry : h
      );

      const nextPortfolio = { ...state.ledger.portfolio, holdings: nextHoldings };
      const errs = eng.validatePortfolioDocument(nextPortfolio);
      if (errs.length) {
        setStatus(errs[0], 'err');
        render();
        return;
      }
      state.ledger.portfolio = nextPortfolio;
      state.editingKey = null;
      state.autoFilledName = '';
      state.resolvedDraft = null;
      const saved = await persistLedger();
      if (saved) {
        syncQuotesFromKbarCache();
        void refreshMarketQuotes();
      }
    });

    const symInput = byId('pfHoldSymbol');
    const symDropdown = byId('pfSymDropdown');
    const mktSelect = byId('pfHoldMarket');
    const nameInput = byId('pfHoldName');

    if (symInput && symDropdown && !symInput.disabled) {
      const showSymSuggestions = (rawQuery) => {
        const q = foldHalfWidthUpper(rawQuery);
        const curMkt = mktSelect ? mktSelect.value : 'AUTO';
        const candidates = getCandidateStocks().filter((item) => {
          if (curMkt === 'JP') return item.market === 'JP';
          if (curMkt === 'AUTO' && item.market === 'JP' && !q) return false;
          return true;
        });
        const matches = candidates
          .filter(
            (item) =>
              !q ||
              item.symbol.includes(q) ||
              item.yahooSymbol.includes(q) ||
              item.name.toUpperCase().includes(q) ||
              item.market.includes(q)
          )
          .slice(0, 12);

        let html = matches
          .map((item) => {
            const priceText = item.liveSpot !== null ? `${item.currency} ${fmtPrice(item.liveSpot, item.currency)}` : item.tag;
            return `
              <button type="button" class="symbol-opt" data-pf-mkt="${escapeHtml(item.market)}" data-pf-sym="${escapeHtml(item.symbol)}" data-pf-name="${escapeHtml(item.name || '')}">
                <span class="pf-opt-left">
                  <span class="pf-opt-mkt">${escapeHtml(item.market)}</span>
                  <span>${escapeHtml(item.symbol)}</span>
                  ${item.name ? `<span class="so-name">${escapeHtml(item.name)}</span>` : ''}
                </span>
                <span class="so-name pf-opt-price">${escapeHtml(priceText)}</span>
              </button>
            `;
          })
          .join('');

        if (/^\d{4,6}[A-Z]?$/.test(q)) {
          if (!matches.some((m) => m.market === 'TW' && m.symbol === q)) {
            html += `
              <button type="button" class="symbol-opt" data-pf-mkt="TW" data-pf-sym="${escapeHtml(q)}" data-pf-name="">
                <span class="pf-opt-left"><span class="pf-opt-mkt">TW</span><span>${escapeHtml(q)}</span></span>
                <span class="so-name">${escapeHtml(t('watchlist.searchTse', undefined, '台股上市'))}</span>
              </button>
            `;
          }
          if (!matches.some((m) => m.market === 'TWO' && m.symbol === q)) {
            html += `
              <button type="button" class="symbol-opt" data-pf-mkt="TWO" data-pf-sym="${escapeHtml(q)}" data-pf-name="">
                <span class="pf-opt-left"><span class="pf-opt-mkt">TWO</span><span>${escapeHtml(q)}</span></span>
                <span class="so-name">${escapeHtml(t('watchlist.searchOtc', undefined, '台股上櫃'))}</span>
              </button>
            `;
          }
          if (curMkt === 'JP' && /^\d{4}$/.test(q) && !matches.some((m) => m.market === 'JP' && m.symbol === q)) {
            html += `
              <button type="button" class="symbol-opt" data-pf-mkt="JP" data-pf-sym="${escapeHtml(q)}" data-pf-name="">
                <span class="pf-opt-left"><span class="pf-opt-mkt">JP</span><span>${escapeHtml(q)}</span></span>
                <span class="so-name">${escapeHtml(t('watchlist.searchTyo', undefined, '日股 東證'))}</span>
              </button>
            `;
          }
        }

        symDropdown.innerHTML = html;
        symDropdown.hidden = !html;

        symDropdown.querySelectorAll('.symbol-opt').forEach((btn) => {
          btn.addEventListener('mousedown', (ev) => {
            ev.preventDefault();
            const pickedMkt = btn.dataset.pfMkt;
            const pickedSym = btn.dataset.pfSym;
            const pickedName = btn.dataset.pfName || '';
            if (mktSelect && pickedMkt) mktSelect.value = pickedMkt;
            if (symInput && pickedSym) symInput.value = pickedSym;
            if (nameInput) {
              const curName = nameInput.value.trim();
              if (!curName || curName === state.autoFilledName) {
                nameInput.value = pickedName;
                state.autoFilledName = pickedName;
              }
            }
            symDropdown.hidden = true;
            if (pickedSym) {
              void resolveHoldingInput(pickedSym, pickedMkt || 'AUTO');
            }
          });
        });
      };

      symInput.addEventListener('focus', () => {
        if (state.symSuppressOpen) return;
        showSymSuggestions(symInput.value);
        // Clicking into this input must also close the other form's dropdown.
        const otherDd = state.container ? state.container.querySelector('#pfTxSymDropdown') : null;
        if (otherDd) otherDd.hidden = true;
      });
      symInput.addEventListener('click', () => {
        if (symDropdown.hidden) showSymSuggestions(symInput.value);
      });
      symInput.addEventListener('input', () => {
        state.resolvedDraft = null;
        showSymSuggestions(symInput.value);
      });
      symInput.addEventListener('blur', () => {
        symDropdown.hidden = true;
        state.symSuppressOpen = true;
        const val = symInput.value.trim();
        if (val) {
          void resolveHoldingInput(val, mktSelect ? mktSelect.value : 'AUTO');
        }
        // resolve/click paths triggered by the same interaction may dispatch
        // a focus/click on this input right after blur; suppress that one
        // reopen until the next tick, then re-arm.
        setTimeout(() => { state.symSuppressOpen = false; }, 0);
      });
      symInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') {
          symDropdown.hidden = true;
          symInput.blur();
        }
      });
      mktSelect?.addEventListener('change', () => {
        state.resolvedDraft = null;
        const val = symInput.value.trim();
        if (val) {
          void resolveHoldingInput(val, mktSelect.value);
        }
      });
    }

    const txMapTxError = (msg) => {
      const m = String(msg || '');
      if (m.includes('已有沖正列')) return { key: 'portfolio.txEditBlockedByReversal', vars: null, fb: '該交易已有沖正列，請先刪除沖正列' };
      if (m.includes('沖正列不可編輯')) return { key: 'portfolio.txEditInvalid', vars: null, fb: '沖正列不可編輯（可直接刪除）' };
      if (m.includes('現金必須') || m.includes('現金不足')) return { key: 'portfolio.txInsufficientCash', vars: null, fb: '該幣別現金不足，無法登錄此筆交易' };
      if (m.includes('匯率')) return { key: 'portfolio.txFxRequired', vars: null, fb: '缺少匯率，無法賣出' };
      if (m.includes('最小單位') || m.includes('整數倍') || m.includes('最小股數')) return { key: 'portfolio.txInvalidLot', vars: null, fb: '股數必須符合該市場最小交易單位' };
      if (m.includes('持有股數') || m.includes('現有持股') || m.includes('超過持有')) return { key: 'portfolio.txOversell', vars: null, fb: '賣出股數超過持有股數' };
      if (m.includes('沖正')) return { key: 'portfolio.txSaveRejected', vars: { msg: m }, fb: `伺服器拒絕儲存：${m}` };
      if (m.includes('購入') || m.includes('購入數量') || m.includes('購入超')) return { key: 'portfolio.txOversell', vars: null, fb: '賣出股數超過持有股數' };
      return { key: 'portfolio.txSaveRejected', vars: { msg: m }, fb: `伺服器拒絕儲存：${m}` };
    };

    const setTxError = (errObj, kind) => {
      if (errObj && typeof errObj === 'object' && errObj.key) {
        state.txError = { key: errObj.key, vars: errObj.vars || null, fb: errObj.fb || '' };
      } else if (typeof errObj === 'string') {
        state.txError = txMapTxError(errObj);
      } else {
        state.txError = null;
      }
      state.txErrorKind = kind || 'err';
    };

    const syncTxDraftFromDom = () => {
      const sideEl = byId('pfTxSide');
      if (!sideEl) return null;
      const prev = state.txDraft && typeof state.txDraft === 'object' ? state.txDraft : {};
      const next = { ...prev };
      if (byId('pfTxMarket')) next.market = byId('pfTxMarket').value;
      if (byId('pfTxSymbol')) next.symbol = byId('pfTxSymbol').value;
      if (byId('pfTxHoldingSelect')) next.holdingKey = byId('pfTxHoldingSelect').value;
      if (sideEl.value === 'sell') { next.side = 'sell'; if (next.holdingKey) next.lockedKey = next.holdingKey; } else { next.side = 'buy'; }
      if (byId('pfTxName')) next.name = byId('pfTxName').value;
      if (byId('pfTxDate')) next.date = byId('pfTxDate').value;
      if (byId('pfTxQty')) next.quantity = byId('pfTxQty').value;
      if (byId('pfTxPrice')) next.price = byId('pfTxPrice').value;
      if (byId('pfTxReason')) next.reasonCat = byId('pfTxReason').value;
      if (byId('pfTxNote')) next.note = byId('pfTxNote').value;
      if (byId('pfTxTargetPct')) next.targetPct = byId('pfTxTargetPct').value;
      state.txDraft = next;
      return next;
    };

    const updateTxPreview = () => {
      const prevEl = byId('pfTxAmountPreview');
      if (!prevEl) return;
      const qty = Number(byId('pfTxQty')?.value);
      const price = Number(byId('pfTxPrice')?.value);
      const side = byId('pfTxSide')?.value || 'buy';
      let ccy = '';
      if (side === 'sell') {
        const hk = byId('pfTxHoldingSelect')?.value;
        const h = hk ? state.ledger.portfolio.holdings.find((x) => eng.quoteKey(x.market, x.symbol) === hk) : null;
        ccy = h ? eng.MARKET_CURRENCY_MAP[h.market] : '';
      } else {
        const mk = byId('pfTxMarket')?.value;
        ccy = mk && mk !== 'AUTO' ? eng.MARKET_CURRENCY_MAP[mk] : '';
      }
      prevEl.textContent = Number.isFinite(qty) && Number.isFinite(price) && qty > 0 && price > 0 ? (ccy ? `${ccy} ${fmtPrice(eng.round2(qty * price), ccy)}` : fmtPrice(eng.round2(qty * price))) : '—';
    };

    const refreshTxSideVisibility = () => {
      const side = byId('pfTxSide')?.value || 'buy';
      const isSell = side === 'sell';
      const mktF = byId('pfTxMarketField');
      const symF = byId('pfTxSymbolField');
      const holdF = byId('pfTxHoldingField');
      const tgtF = byId('pfTxTargetField');
      if (mktF) mktF.hidden = isSell;
      if (symF) symF.hidden = isSell;
      if (holdF) holdF.hidden = !isSell;
      const symInp = byId('pfTxSymbol');
      if (symInp) symInp.required = !isSell;
      const holdSel = byId('pfTxHoldingSelect');
      if (holdSel) {
        holdSel.required = isSell;
        // A hidden required control blocks form submission with no visible
        // field to fix; clear it whenever its field is hidden.
        if (!isSell) holdSel.setCustomValidity('');
      }
      const mktSel = byId('pfTxMarket');
      if (mktSel && isSell) mktSel.setCustomValidity('');
      const nameInp = byId('pfTxName');
      if (nameInp) nameInp.disabled = isSell || state.mode !== 'local';
      if (isSell) {
        const hk = byId('pfTxHoldingSelect')?.value;
        const h = hk ? state.ledger.portfolio.holdings.find((x) => eng.quoteKey(x.market, x.symbol) === hk) : null;
        if (h && nameInp) nameInp.value = h.name || '';
        if (tgtF) { tgtF.hidden = true; const tp = byId('pfTxTargetPct'); if (tp) tp.disabled = true; }
      } else {
        const locked = Boolean(state.txDraft && state.txDraft.lockedKey);
        const mk = byId('pfTxMarket')?.value || '';
        const sym = foldHalfWidthUpper(byId('pfTxSymbol')?.value || '');
        const existing = mk && mk !== 'AUTO' && sym ? state.ledger.portfolio.holdings.find((h) => eng.quoteKey(h.market, h.symbol) === eng.quoteKey(mk, sym)) : null;
        const showTgt = !locked && !existing;
        if (tgtF) { tgtF.hidden = !showTgt; const tp = byId('pfTxTargetPct'); if (tp) tp.disabled = !showTgt || state.mode !== 'local'; }
      }
      updateTxPreview();
    };

    const txForm = byId('pfTxForm');
    if (txForm) {
      const sideSel = byId('pfTxSide');
      sideSel?.addEventListener('change', () => {
        syncTxDraftFromDom();
        state.txDraft = { ...(state.txDraft || {}), side: sideSel.value };
        if (sideSel.value === 'sell') {
          const hk = byId('pfTxHoldingSelect')?.value;
          const h = hk ? state.ledger.portfolio.holdings.find((x) => eng.quoteKey(x.market, x.symbol) === hk) : null;
          if (h) state.txDraft = { ...state.txDraft, holdingKey: hk, lockedKey: hk, name: h.name || '' };
        } else {
          state.txDraft = { ...state.txDraft, lockedKey: null };
          // Returning to buy must leave no sell-side state behind: drop the
          // locked holding selection so the buy form starts unlocked and the
          // (now hidden) holding select holds no stale value.
          const holdSel = byId('pfTxHoldingSelect');
          if (holdSel) holdSel.value = '';
          state.txDraft = { ...state.txDraft, holdingKey: '', lockedKey: null };
        }
        state.txResolvedDraft = null;
        setTxError(null);
        render();
      });
      ['pfTxMarket', 'pfTxSymbol', 'pfTxHoldingSelect', 'pfTxName', 'pfTxDate', 'pfTxQty', 'pfTxPrice', 'pfTxReason', 'pfTxNote', 'pfTxTargetPct'].forEach((id) => {
        const el = byId(id);
        if (!el) return;
        el.addEventListener('input', () => { syncTxDraftFromDom(); if (id === 'pfTxQty' || id === 'pfTxPrice') updateTxPreview(); });
        el.addEventListener('change', () => { syncTxDraftFromDom(); if (id === 'pfTxMarket' || id === 'pfTxSymbol' || id === 'pfTxHoldingSelect') refreshTxSideVisibility(); });
      });
      const fillBtn = byId('pfTxFillQuote');
      fillBtn?.addEventListener('click', () => {
        if (state.mode !== 'local') return;
        const side = byId('pfTxSide')?.value || 'buy';
        let market = '';
        let symbol = '';
        if (side === 'sell') {
          const hk = byId('pfTxHoldingSelect')?.value;
          const h = hk ? state.ledger.portfolio.holdings.find((x) => eng.quoteKey(x.market, x.symbol) === hk) : null;
          if (h) { market = h.market; symbol = h.symbol; }
        } else {
          market = byId('pfTxMarket')?.value || '';
          symbol = foldHalfWidthUpper(byId('pfTxSymbol')?.value || '');
          if (market === 'AUTO' && state.txResolvedDraft) { market = state.txResolvedDraft.market; symbol = state.txResolvedDraft.symbol; }
        }
        const price = txLatestQuotePrice(market, symbol);
        const priceEl = byId('pfTxPrice');
        if (price !== null && priceEl) { priceEl.value = String(price); syncTxDraftFromDom(); updateTxPreview(); }
      });
      const txSymInput = byId('pfTxSymbol');
      const txSymDropdown = byId('pfTxSymDropdown');
      const txMktSelect = byId('pfTxMarket');
      const txNameInput = byId('pfTxName');
      if (txSymInput && txSymDropdown && !txSymInput.disabled) {
        const showTxSuggestions = (rawQuery) => {
          const q = foldHalfWidthUpper(rawQuery);
          const curMkt = txMktSelect ? txMktSelect.value : 'AUTO';
          const candidates = getCandidateStocks().filter((item) => {
            if (curMkt === 'JP') return item.market === 'JP';
            if (curMkt === 'AUTO' && item.market === 'JP' && !q) return false;
            return true;
          });
          const matches = candidates.filter((item) => !q || item.symbol.includes(q) || item.yahooSymbol.includes(q) || item.name.toUpperCase().includes(q) || item.market.includes(q)).slice(0, 12);
          let html = matches.map((item) => {
            const priceText = item.liveSpot !== null ? `${item.currency} ${fmtPrice(item.liveSpot, item.currency)}` : item.tag;
            return `<button type="button" class="symbol-opt" data-pf-mkt="${escapeHtml(item.market)}" data-pf-sym="${escapeHtml(item.symbol)}" data-pf-name="${escapeHtml(item.name || '')}"><span class="pf-opt-left"><span class="pf-opt-mkt">${escapeHtml(item.market)}</span><span>${escapeHtml(item.symbol)}</span>${item.name ? `<span class="so-name">${escapeHtml(item.name)}</span>` : ''}</span><span class="so-name pf-opt-price">${escapeHtml(priceText)}</span></button>`;
          }).join('');
          if (/^\d{4,6}[A-Z]?$/.test(q)) {
            if (!matches.some((m) => m.market === 'TW' && m.symbol === q)) html += `<button type="button" class="symbol-opt" data-pf-mkt="TW" data-pf-sym="${escapeHtml(q)}" data-pf-name=""><span class="pf-opt-left"><span class="pf-opt-mkt">TW</span><span>${escapeHtml(q)}</span></span><span class="so-name">${escapeHtml(t('watchlist.searchTse', undefined, '台股上市'))}</span></button>`;
            if (!matches.some((m) => m.market === 'TWO' && m.symbol === q)) html += `<button type="button" class="symbol-opt" data-pf-mkt="TWO" data-pf-sym="${escapeHtml(q)}" data-pf-name=""><span class="pf-opt-left"><span class="pf-opt-mkt">TWO</span><span>${escapeHtml(q)}</span></span><span class="so-name">${escapeHtml(t('watchlist.searchOtc', undefined, '台股上櫃'))}</span></button>`;
            if (curMkt === 'JP' && /^\d{4}$/.test(q) && !matches.some((m) => m.market === 'JP' && m.symbol === q)) html += `<button type="button" class="symbol-opt" data-pf-mkt="JP" data-pf-sym="${escapeHtml(q)}" data-pf-name=""><span class="pf-opt-left"><span class="pf-opt-mkt">JP</span><span>${escapeHtml(q)}</span></span><span class="so-name">${escapeHtml(t('watchlist.searchTyo', undefined, '日股 東證'))}</span></button>`;
          }
          txSymDropdown.innerHTML = html;
          txSymDropdown.hidden = !html;
          txSymDropdown.querySelectorAll('.symbol-opt').forEach((btn) => {
            btn.addEventListener('mousedown', (ev) => {
              ev.preventDefault();
              const pickedMkt = btn.dataset.pfMkt;
              const pickedSym = btn.dataset.pfSym;
              const pickedName = btn.dataset.pfName || '';
              if (txMktSelect && pickedMkt) txMktSelect.value = pickedMkt;
              if (txSymInput && pickedSym) txSymInput.value = pickedSym;
              if (txNameInput) {
                const curName = txNameInput.value.trim();
                if (!curName || curName === state.txAutoFilledName) { txNameInput.value = pickedName; state.txAutoFilledName = pickedName; state.txAutoFilledKey = pickedMkt ? `${pickedMkt}:${pickedSym}` : ''; }
              }
              state.txDraft = { ...(state.txDraft || {}), market: pickedMkt || (txMktSelect ? txMktSelect.value : 'AUTO'), symbol: pickedSym || txSymInput.value, name: txNameInput ? txNameInput.value : pickedName };
              txSymDropdown.hidden = true;
              if (pickedSym) void resolveTxInput(pickedSym, pickedMkt || 'AUTO');
            });
          });
        };
        txSymInput.addEventListener('focus', () => {
          if (state.txSymSuppressOpen) return;
          showTxSuggestions(txSymInput.value);
          const otherDd = state.container ? state.container.querySelector('#pfSymDropdown') : null;
          if (otherDd) otherDd.hidden = true;
        });
        txSymInput.addEventListener('click', () => { if (txSymDropdown.hidden) showTxSuggestions(txSymInput.value); });
        txSymInput.addEventListener('input', () => { state.txResolvedDraft = null; showTxSuggestions(txSymInput.value); });
        txSymInput.addEventListener('blur', () => { txSymDropdown.hidden = true; state.txSymSuppressOpen = true; const val = txSymInput.value.trim(); if (val) void resolveTxInput(val, txMktSelect ? txMktSelect.value : 'AUTO'); setTimeout(() => { state.txSymSuppressOpen = false; }, 0); });
        txSymInput.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { txSymDropdown.hidden = true; txSymInput.blur(); } });
        txMktSelect?.addEventListener('change', () => { state.txResolvedDraft = null; const val = txSymInput.value.trim(); if (val) void resolveTxInput(val, txMktSelect.value); });
      }
      refreshTxSideVisibility();
      txForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (state.mode !== 'local') return;
        syncTxDraftFromDom();
        const draft = { ...(state.txDraft || {}) };
        const side = draft.side === 'sell' ? 'sell' : 'buy';
        const date = (byId('pfTxDate')?.value || '').trim();
        const quantity = Number(byId('pfTxQty')?.value);
        const price = Number(byId('pfTxPrice')?.value);
        const reasonCat = byId('pfTxReason')?.value || '';
        const note = (byId('pfTxNote')?.value || '').trim().slice(0, 240);
        let market = '';
        let symbol = '';
        let name = '';
        let targetWeightPct;
        if (side === 'buy') {
          market = (byId('pfTxMarket')?.value || 'AUTO').trim().toUpperCase();
          const rawSym = foldHalfWidthUpper(byId('pfTxSymbol')?.value || '');
          symbol = rawSym;
          name = (byId('pfTxName')?.value || '').trim();
          const needResolve = market === 'AUTO' || !name;
          if (needResolve) {
            const resolved = await resolveTxInput(rawSym, market);
            if (resolved) { market = resolved.market; symbol = resolved.symbol; const rKey = eng.quoteKey(resolved.market, resolved.symbol); const nameIsStaleAuto = Boolean(name) && name === state.txAutoFilledName && state.txAutoFilledKey !== rKey; const nameNeverAuto = Boolean(name) && name !== state.txAutoFilledName; const nameMatchesResolved = Boolean(name) && name === resolved.name; if (!name || nameIsStaleAuto || (!nameNeverAuto && !nameMatchesResolved)) name = resolved.name; }
            else if (market === 'AUTO') { setStatusKey('portfolio.symbolNotFound', { symbol: rawSym }, `找不到 ${rawSym}（已掃描台股上市櫃與美股，若為日股請選 JP）`, 'err'); render(); return; }
          }
          const parsedSym = parseKbarSymbol(symbol);
          if (parsedSym && (/\.(TW|TWO|T|JP|TYO|TSE|JPX)$/i.test(symbol) || /^(TW|TWSE|TPE|TWO|TPEX|OTC|TYO|TSE|JP|JPX):/i.test(symbol))) { market = parsedSym.market; symbol = parsedSym.symbol; }
          else { symbol = symbol.replace(/\.(TW|TWO|T)$/i, ''); }
          const tpVal = (byId('pfTxTargetPct')?.value || '').trim();
          targetWeightPct = tpVal ? Number(tpVal) : undefined;
        } else {
          const hk = byId('pfTxHoldingSelect')?.value || '';
          const h = hk ? state.ledger.portfolio.holdings.find((x) => eng.quoteKey(x.market, x.symbol) === hk) : null;
          const editRow = state.txEditId ? eng.findTransactionById(state.ledger.transactions || [], state.txEditId) : null;
          if (h) {
            market = h.market; symbol = h.symbol; name = h.name || '';
          } else if (editRow && hk === eng.quoteKey(editRow.market, editRow.symbol)) {
            market = editRow.market; symbol = editRow.symbol; name = editRow.name || '';
          } else {
            setTxError({ key: 'portfolio.txOversell', vars: null, fb: '賣出股數超過持有股數' });
            render();
            return;
          }
        }
        const currency = eng.MARKET_CURRENCY_MAP[market];
        if (!currency || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(price) || price <= 0 || !date || !reasonCat) {
          setTxError({ key: 'portfolio.txSaveRejected', vars: { msg: t('portfolio.txFormTitle', undefined, '登錄交易') }, fb: '交易資料不完整' });
          render();
          return;
        }
        const fxRates = state.ledger.quoteCache && state.ledger.quoteCache.fx && state.ledger.quoteCache.fx.rates ? state.ledger.quoteCache.fx.rates : {};
        const fxOf = (cur) => (cur === 'TWD' ? 1 : Number.isFinite(Number(fxRates[cur])) && Number(fxRates[cur]) > 0 ? Number(fxRates[cur]) : undefined);
        if (side === 'sell' && fxOf(currency) === undefined) {
          setTxError({ key: 'portfolio.txFxRequired', vars: null, fb: '缺少匯率，無法賣出' });
          render();
          return;
        }
        const amount = eng.round2(quantity * price);
        let realizedPl = null;
        let realizedPlTwd = null;
        if (side === 'sell') {
          const h = state.ledger.portfolio.holdings.find((x) => eng.quoteKey(x.market, x.symbol) === eng.quoteKey(market, symbol));
          const fx = fxOf(currency);
          realizedPl = eng.round2((price - (h ? h.averageCost : 0)) * quantity);
          realizedPlTwd = eng.round2(realizedPl * fx);
        }
        const txRow = { id: eng.createTransactionId(), date, market, symbol, name: name || '', side, quantity, price, amount, currency, realizedPl, realizedPlTwd, reasonCat, note, reversalOf: null, createdAt: new Date().toISOString() };
        if (targetWeightPct !== undefined) txRow.targetWeightPct = targetWeightPct;
        // Edit mode: update the original row in place (same id, updatedAt
        // stamped by the engine) — holdings/cash adjust by inverse+forward
        // delta inside updateTransaction, no reversal row is appended.
        const editingId = state.txEditId || null;
        if (editingId) {
          const patch = { date, market, symbol, name: name || '', side, quantity, price, reasonCat, note };
          const updResult = eng.updateTransaction(state.ledger, editingId, patch);
          if (!updResult || updResult.ok !== true) {
            const firstErr = updResult && Array.isArray(updResult.errors) && updResult.errors.length ? updResult.errors[0] : '交易驗證失敗';
            setTxError(txMapTxError(firstErr));
            render();
            return;
          }
          state.ledger = updResult.doc;
          state.txEditId = null;
          state.txDraft = null;
          state.txResolvedDraft = null;
          state.txAutoFilledName = '';
          state.txAutoFilledKey = '';
          state.txPage = 1;
          setTxError(null);
          const savedEdit = await persistLedger();
          if (savedEdit) { syncQuotesFromKbarCache(); void refreshMarketQuotes(); }
          render();
          return;
        }
        const result = eng.applyTransaction(state.ledger, txRow);
        if (!result || result.ok !== true) {
          const firstErr = result && Array.isArray(result.errors) && result.errors.length ? result.errors[0] : '交易驗證失敗';
          setTxError(txMapTxError(firstErr));
          render();
          return;
        }
        state.ledger = result.doc;
        state.txDraft = null;
        state.txEditId = null;
        state.txResolvedDraft = null;
        state.txAutoFilledName = '';
        state.txAutoFilledKey = '';
        state.txPage = 1;
        setTxError(null);
        const savedTx = await persistLedger();
        if (savedTx) { syncQuotesFromKbarCache(); void refreshMarketQuotes(); }
        render();
      });
    }

    c.querySelectorAll('[data-pf-tx-buy], [data-pf-tx-sell]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (state.mode !== 'local') return;
        const isBuy = btn.hasAttribute('data-pf-tx-buy');
        const key = isBuy ? btn.dataset.pfTxBuy : btn.dataset.pfTxSell;
        const h = key ? state.ledger.portfolio.holdings.find((x) => eng.quoteKey(x.market, x.symbol) === key) : null;
        if (!h) return;
        const qPrice = txLatestQuotePrice(h.market, h.symbol);
        state.txDraft = { side: isBuy ? 'buy' : 'sell', market: h.market, symbol: h.symbol, name: h.name || '', date: eng.taipeiDate(), quantity: '', price: qPrice !== null ? String(qPrice) : '', reasonCat: isBuy ? 'add_position' : 'reduce_position', note: '', targetPct: '', lockedKey: key, holdingKey: key, priceHint: qPrice };
        state.txResolvedDraft = null;
        state.txAutoFilledName = h.name || '';
        state.txAutoFilledKey = key;
        state.txReverseId = null;
        state.txEditId = null;
        state.txDeleteId = null;
        state.txError = null;
        state.activeTab = 'transactions';
        render();
      });
    });

    const bindTxSort = () => {
      const el = byId('pfTxSort');
      el?.addEventListener('change', () => {
        syncTxDraftFromDom();
        state.txSortMode = el.value === 'modified' ? 'modified' : 'trade';
        state.txPage = 1;
        render();
      });
    };
    bindTxSort();
    const bindTxFilter = (id, field) => {
      const el = byId(id);
      el?.addEventListener('change', () => {
        syncTxDraftFromDom();
        state.txFilters = { ...(state.txFilters || {}), [field]: el.value };
        state.txPage = 1;
        render();
      });
      el?.addEventListener('input', () => { if (el.type === 'date') { syncTxDraftFromDom(); state.txFilters = { ...(state.txFilters || {}), [field]: el.value }; state.txPage = 1; render(); } });
    };
    bindTxFilter('pfTxFilterInstrument', 'instrument');
    bindTxFilter('pfTxFilterSide', 'side');
    bindTxFilter('pfTxFilterReason', 'reason');
    bindTxFilter('pfTxPeriodFrom', 'from');
    bindTxFilter('pfTxPeriodTo', 'to');
    byId('pfTxFilterReset')?.addEventListener('click', () => {
      syncTxDraftFromDom();
      state.txFilters = { instrument: '', side: '', reason: '', from: '', to: '' };
      state.txPage = 1;
      render();
    });
    byId('pfTxPageSize')?.addEventListener('change', (ev) => {
      syncTxDraftFromDom();
      state.txPageSize = Number(ev.target.value) || 10;
      state.txPage = 1;
      render();
    });
    byId('pfTxPrev')?.addEventListener('click', () => { syncTxDraftFromDom(); state.txPage = Math.max(1, (state.txPage || 1) - 1); render(); });
    byId('pfTxNext')?.addEventListener('click', () => { syncTxDraftFromDom(); state.txPage = (state.txPage || 1) + 1; render(); });

    c.querySelectorAll('[data-pf-tx-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (state.mode !== 'local') return;
        syncTxDraftFromDom();
        const id = btn.dataset.pfTxEdit || null;
        const row = id ? eng.findTransactionById(state.ledger.transactions || [], id) : null;
        if (!row || row.reversalOf) return;
        const txs = state.ledger.transactions || [];
        if (txs.some((r) => r.reversalOf === row.id)) { setTxError({ key: 'portfolio.txEditBlockedByReversal', vars: null, fb: '該交易已有沖正列，請先刪除沖正列' }); render(); return; }
        const key = eng.quoteKey(row.market, row.symbol);
        state.txEditId = row.id;
        state.txReverseId = null;
        state.txDeleteId = null;
        state.txDraft = { side: row.side, market: row.market, symbol: row.symbol, name: row.name || '', date: row.date || eng.taipeiDate(), quantity: row.quantity, price: row.price, reasonCat: row.reasonCat || 'other', note: row.note || '', targetPct: '', lockedKey: row.side === 'sell' ? key : null, holdingKey: row.side === 'sell' ? key : '' };
        state.txResolvedDraft = null;
        state.txError = null;
        render();
      });
    });
    byId('pfTxEditCancel')?.addEventListener('click', () => { state.txEditId = null; state.txDraft = null; state.txResolvedDraft = null; setTxError(null); render(); });

    c.querySelectorAll('[data-pf-tx-delete]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (state.mode !== 'local') { setTxError({ key: 'portfolio.txEditInvalid', vars: null, fb: '示範模式不可刪除交易' }); render(); return; }
        state.txDeleteId = btn.dataset.pfTxDelete || null;
        state.txReverseId = null;
        state.txError = null;
        render();
      });
    });
    byId('pfTxDeleteCancel')?.addEventListener('click', () => { state.txDeleteId = null; render(); });
    byId('pfTxDeleteConfirm')?.addEventListener('click', async () => {
      if (state.mode !== 'local') { setTxError({ key: 'portfolio.txEditInvalid', vars: null, fb: '示範模式不可刪除交易' }); render(); return; }
      const delId = state.txDeleteId;
      if (!delId) return;
      const result = eng.deleteTransaction(state.ledger, delId);
      if (!result || result.ok !== true) {
        state.txDeleteId = delId;
        const firstErr = result && Array.isArray(result.errors) && result.errors.length ? result.errors[0] : '交易驗證失敗';
        setTxError(txMapTxError(firstErr));
        render();
        return;
      }
      state.ledger = result.doc;
      state.txDeleteId = null;
      if (state.txEditId === delId) {
        state.txEditId = null;
        state.txDraft = null;
        state.txResolvedDraft = null;
      }
      state.txPage = 1;
      setTxError(null);
      const savedDel = await persistLedger();
      if (savedDel) { syncQuotesFromKbarCache(); void refreshMarketQuotes(); }
      render();
    });

    c.querySelectorAll('[data-pf-tx-reverse]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (state.mode !== 'local') return;
        state.txReverseId = btn.dataset.pfTxReverse || null;
        state.txReverseNote = '';
        state.txReverseDate = eng.taipeiDate();
        state.txEditId = null;
        state.txDraft = null;
        state.txDeleteId = null;
        state.txError = null;
        render();
      });
    });
    const captureReverseInputs = () => {
      const noteEl = byId('pfTxReverseNote');
      const dateEl = byId('pfTxReverseDate');
      if (noteEl) state.txReverseNote = noteEl.value;
      if (dateEl) state.txReverseDate = dateEl.value;
    };
    const revNoteEl = byId('pfTxReverseNote');
    revNoteEl?.addEventListener('input', captureReverseInputs);
    const revDateEl = byId('pfTxReverseDate');
    revDateEl?.addEventListener('change', captureReverseInputs);
    byId('pfTxReverseCancel')?.addEventListener('click', () => { state.txReverseId = null; state.txReverseNote = ''; render(); });
    byId('pfTxReverseConfirm')?.addEventListener('click', async () => {
      if (state.mode !== 'local') return;
      captureReverseInputs();
      const origId = state.txReverseId;
      if (!origId) return;
      const orig = eng.findTransactionById(state.ledger.transactions || [], origId);
      if (!orig) { setTxError({ key: 'portfolio.txSaveRejected', vars: { msg: origId }, fb: `伺服器拒絕儲存：${origId}` }); render(); return; }
      const userNote = (state.txReverseNote || '').trim();
      const revDate = state.txReverseDate || eng.taipeiDate();
      const revSide = orig.side === 'buy' ? 'sell' : 'buy';
      let revRealizedPl = null;
      let revRealizedPlTwd = null;
      if (orig.side === 'sell') {
        revRealizedPl = eng.round2(-Number(orig.realizedPl || 0));
        revRealizedPlTwd = eng.round2(-Number(orig.realizedPlTwd || 0));
      }
      const revTx = { id: eng.createTransactionId(), date: revDate, market: orig.market, symbol: orig.symbol, name: orig.name || '', side: revSide, quantity: orig.quantity, price: orig.price, amount: eng.round2(orig.quantity * orig.price), currency: orig.currency, realizedPl: revRealizedPl, realizedPlTwd: revRealizedPlTwd, reasonCat: orig.reasonCat, note: `沖正 ${orig.id}${userNote ? `：${userNote}` : ''}`.slice(0, 240), reversalOf: orig.id, createdAt: new Date().toISOString() };
      const result = eng.applyTransaction(state.ledger, revTx);
      if (!result || result.ok !== true) {
        const firstErr = result && Array.isArray(result.errors) && result.errors.length ? result.errors[0] : '交易驗證失敗';
        setTxError(txMapTxError(firstErr));
        render();
        return;
      }
      state.ledger = result.doc;
      state.txReverseId = null;
      state.txReverseNote = '';
      state.txReverseDate = '';
      state.txPage = 1;
      setTxError(null);
      const savedRev = await persistLedger();
      if (savedRev) { syncQuotesFromKbarCache(); void refreshMarketQuotes(); }
      render();
    });

    byId('pfBtnCancelEdit')?.addEventListener('click', () => {
      state.editingKey = null;
      render();
    });

    c.querySelectorAll('[data-open-sym]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sym = btn.dataset.openSym;
        if (sym && typeof state.onOpenSymbol === 'function') state.onOpenSymbol(sym);
      });
    });

    c.querySelectorAll('[data-edit-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.editingKey = btn.dataset.editKey || null;
        render();
      });
    });

    c.querySelectorAll('[data-del-key]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (state.mode !== 'local') return;
        const key = btn.dataset.delKey;
        state.ledger.portfolio.holdings = state.ledger.portfolio.holdings.filter(
          (h) => eng.quoteKey(h.market, h.symbol) !== key
        );
        if (state.editingKey === key) state.editingKey = null;
        await persistLedger();
      });
    });

    c.querySelectorAll('[data-manual-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.manualModalKey = btn.dataset.manualKey || null;
        render();
      });
    });

    byId('pfManualClose')?.addEventListener('click', () => {
      state.manualModalKey = null;
      render();
    });
    byId('pfManualCancel')?.addEventListener('click', () => {
      state.manualModalKey = null;
      render();
    });
    byId('pfManualClear')?.addEventListener('click', async () => {
      if (!state.manualModalKey || state.mode !== 'local') return;
      state.ledger.portfolio.holdings = state.ledger.portfolio.holdings.map((h) => {
        if (eng.quoteKey(h.market, h.symbol) !== state.manualModalKey) return h;
        const copy = { ...h };
        delete copy.manualPriceOverride;
        return copy;
      });
      state.manualModalKey = null;
      await persistLedger();
    });
    byId('pfManualForm')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!state.manualModalKey || state.mode !== 'local') return;
      const target = state.ledger.portfolio.holdings.find(
        (h) => eng.quoteKey(h.market, h.symbol) === state.manualModalKey
      );
      if (!target) return;
      const price = Number(byId('pfManualPrice').value);
      const asOf = byId('pfManualDate').value;
      const mq = eng.createManualQuote(target.market, target.symbol, price, asOf);
      if (!mq) {
        setStatusKey('portfolio.manualPriceInvalid', null, '手動市價必須為正數且日期格式正確', 'err');
        render();
        return;
      }
      state.ledger.portfolio.holdings = state.ledger.portfolio.holdings.map((h) =>
        eng.quoteKey(h.market, h.symbol) === state.manualModalKey ? { ...h, manualPriceOverride: mq } : h
      );
      state.manualModalKey = null;
      await persistLedger();
    });

    byId('pfComparisonSort')?.addEventListener('change', (ev) => {
      state.comparisonSort = ev.target.value;
      render();
    });

    byId('pfGapThresholdInput')?.addEventListener('change', async (ev) => {
      const val = Number(ev.target.value);
      if (!Number.isFinite(val) || val < 0.1 || val > 10000) return;
      state.ledger.settings.gapThresholdPct = val;
      if (state.mode === 'local') await persistLedger({ silent: true });
      else render();
    });

    c.querySelectorAll('.pf-min-shares-inp').forEach((inp) => {
      inp.addEventListener('change', async (ev) => {
        const m = ev.target.dataset.minMarket;
        const val = Number(ev.target.value);
        if (!m || !Number.isInteger(val) || val < 1 || val > 1000000) return;
        state.ledger.settings.marketMinimumShares[m] = val;
        if (state.mode === 'local') await persistLedger({ silent: true });
        else render();
      });
    });

    byId('pfHistoryPageSize')?.addEventListener('change', (ev) => {
      state.historyPageSize = Number(ev.target.value) || 10;
      state.historyPage = 0;
      state.txDraft = null;
      state.txPage = 1;
      state.txFilters = { instrument: '', side: '', reason: '', from: '', to: '' };
      state.txReverseId = null;
      state.txReverseNote = '';
      state.txEditId = null;
      state.txDeleteId = null;
      state.txError = null;
      render();
    });
    byId('pfHistPrev')?.addEventListener('click', () => {
      state.historyPage = Math.max(0, state.historyPage - 1);
      render();
    });
    byId('pfHistNext')?.addEventListener('click', () => {
      state.historyPage += 1;
      render();
    });

    // Tab Navigation (overview | transactions | snapshots | gatekeeper)
    c.querySelectorAll('[data-pf-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextTab = btn.dataset.pfTab;
        if (nextTab === 'overview' || nextTab === 'snapshots' || nextTab === 'transactions' || nextTab === 'gatekeeper') {
          if (state.activeTab === 'gatekeeper' && nextTab !== 'gatekeeper' && state.mode === 'local' && state.gkGoalDraft) {
            void saveInvestmentGoal({ source: 'flush' });
          }
          state.activeTab = nextTab;
          render();
        }
      });
    });

    const handleGoalInput = () => {
      if (state.mode !== 'local') return;
      const stratVal = byId('pfGkGoalStrategy')?.value ?? '';
      const allocVal = byId('pfGkGoalAllocation')?.value ?? '';
      state.gkGoalDraft = { strategy: stratVal, allocationPrinciples: allocVal };
      state.gkGoalSaveState = 'dirty';
      state.gkGoalError = '';
      updateGoalStatusDom();
      if (state.gkGoalSaveTimer) clearTimeout(state.gkGoalSaveTimer);
      state.gkGoalSaveTimer = setTimeout(() => {
        void saveInvestmentGoal({ source: 'auto' });
      }, 800);
    };
    const handleGoalBlur = (ev) => {
      if (ev && ev.relatedTarget && ev.relatedTarget.id === 'pfGkGoalSave') return;
      if (state.mode === 'local' && state.gkGoalDraft) {
        void saveInvestmentGoal({ source: 'blur' });
      }
    };
    byId('pfGkGoalStrategy')?.addEventListener('input', handleGoalInput);
    byId('pfGkGoalAllocation')?.addEventListener('input', handleGoalInput);
    byId('pfGkGoalStrategy')?.addEventListener('blur', handleGoalBlur);
    byId('pfGkGoalAllocation')?.addEventListener('blur', handleGoalBlur);

    byId('pfGkGoalForm')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      await saveInvestmentGoal({ source: 'manual' });
    });
    byId('pfGkSymbolSelect')?.addEventListener('change', (ev) => {
      state.gatekeeper.instrumentKey = ev.target.value;
      state.gatekeeper.focusTxId = '';
      state.gatekeeper.result = null;
      state.gatekeeper.errorKind = '';
      state.gatekeeper.errorText = '';
      state.gatekeeper.loading = false;
      stopGatekeeperProgressTimer();
      state.gatekeeper.seq += 1;
      render();
    });
    byId('pfGkFocusTxSelect')?.addEventListener('change', (ev) => {
      state.gatekeeper.focusTxId = ev.target.value;
      state.gatekeeper.result = null;
      state.gatekeeper.errorKind = '';
      state.gatekeeper.errorText = '';
      state.gatekeeper.loading = false;
      stopGatekeeperProgressTimer();
      state.gatekeeper.seq += 1;
      render();
    });
    byId('pfGkRunBtn')?.addEventListener('click', () => { void runGatekeeperReview(false); });
    byId('pfGkRerunBtn')?.addEventListener('click', () => { void runGatekeeperReview(true); });
    byId('pfGkRetryBtn')?.addEventListener('click', () => { void runGatekeeperReview(false); });
    byId('pfGkOpenSettingsBtn')?.addEventListener('click', () => {
      document.dispatchEvent(new CustomEvent('quant:open-sidebar-tab', { detail: { tab: 'llm' } }));
    });

    // Range & Granularity Controls
    c.querySelectorAll('[data-pf-range]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.rangeFilter = btn.dataset.pfRange || '3M';
        render();
      });
    });
    c.querySelectorAll('[data-pf-gran]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.granularity = btn.dataset.pfGran || '1d';
        render();
      });
    });

    // Time-Machine & Heatmap Controls
    byId('pfTmSlider')?.addEventListener('input', (ev) => {
      const { history } = activeData();
      const sorted = (history || []).slice().sort((a, b) => a.date.localeCompare(b.date));
      const target = sorted[Number(ev.target.value)];
      if (target) {
        state.scrubDate = target.date;
        render();
      }
    });
    c.querySelectorAll('[data-pf-jump], [data-pf-mdate]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const d = btn.dataset.pfJump || btn.dataset.pfMdate;
        if (d) {
          state.scrubDate = d;
          render();
        }
      });
    });
    byId('pfTmPinBtn')?.addEventListener('click', () => {
      if (!state.scrubDate) return;
      state.pinnedDate = state.pinnedDate === state.scrubDate ? null : state.scrubDate;
      render();
    });
    c.querySelectorAll('[data-pf-pin]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const d = btn.dataset.pfPin;
        if (d) {
          state.pinnedDate = d;
          render();
        }
      });
    });
    byId('pfTmBackLive')?.addEventListener('click', () => {
      const { history } = activeData();
      const sorted = (history || []).slice().sort((a, b) => a.date.localeCompare(b.date));
      state.scrubDate = sorted.length ? sorted[sorted.length - 1].date : eng.taipeiDate();
      render();
    });

    // Manual Snapshot Add & Delete
    byId('pfToggleAddSnap')?.addEventListener('click', () => {
      state.showAddSnapForm = !state.showAddSnapForm;
      render();
    });
    byId('pfAddSnapForm')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const date = byId('pfSnapDate')?.value;
      const totalStockTwd = Number(byId('pfSnapStock')?.value);
      const totalCashTwd = Number(byId('pfSnapCash')?.value);
      const costRaw = byId('pfSnapCost')?.value?.trim();
      const totalCostBasisTwd = costRaw ? Number(costRaw) : undefined;
      const note = byId('pfSnapNote')?.value || '';

      const snap = eng.createManualSnapshot({
        date,
        totalStockTwd,
        totalCashTwd,
        totalCostBasisTwd,
        note,
      });
      if (!snap) {
        setStatusKey('portfolio.snapshotInvalid', null, '快照日期或金額格式錯誤', 'err');
        render();
        return;
      }
      if (state.mode === 'demo' && state.demo) {
        state.demo.history = eng.upsertDailySnapshot(state.demo.history, snap);
        state.scrubDate = snap.date;
        state.showAddSnapForm = false;
        setStatusKey('portfolio.demoSnapSaved', { date: snap.date }, `已於示範模式寫入快照 ${snap.date}`, 'ok');
        render();
        return;
      }
      state.ledger.history = eng.upsertDailySnapshot(state.ledger.history, snap);
      state.scrubDate = snap.date;
      state.showAddSnapForm = false;
      await persistLedger();
    });
    c.querySelectorAll('[data-pf-del-snap]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (state.mode !== 'local') return;
        const d = btn.dataset.pfDelSnap;
        if (!d) return;
        state.ledger.history = eng.deleteDailySnapshot(state.ledger.history, d);
        if (state.scrubDate === d) state.scrubDate = null;
        if (state.pinnedDate === d) state.pinnedDate = null;
        await persistLedger();
      });
    });
  }

  function init(opts) {
    state.container = opts && opts.container ? opts.container : document.getElementById('portfolioWorkspace');
    state.onReturnToTerminal = opts && opts.onReturnToTerminal;
    state.onOpenSymbol = opts && opts.onOpenSymbol;
    state.getWatchlist = opts && typeof opts.getWatchlist === 'function' ? opts.getWatchlist : null;
    state.getActiveSymbol = opts && typeof opts.getActiveSymbol === 'function' ? opts.getActiveSymbol : null;
    if (!state.docClickBound) {
      state.docClickBound = true;
      document.addEventListener('click', (ev) => {
        const wrap = state.container ? state.container.querySelector('#pfSymSearchWrap') : null;
        const dd = state.container ? state.container.querySelector('#pfSymDropdown') : null;
        if (wrap && dd && !wrap.contains(ev.target)) dd.hidden = true;
        const txWrap = state.container ? state.container.querySelector('#pfTxSymSearchWrap') : null;
        const txDd = state.container ? state.container.querySelector('#pfTxSymDropdown') : null;
        if (txWrap && txDd && !txWrap.contains(ev.target)) txDd.hidden = true;
      });
      // Escape closes either symbol dropdown even when focus has already
      // moved off its input (per-input keydown alone cannot cover that).
      document.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Escape') return;
        const dd = state.container ? state.container.querySelector('#pfSymDropdown') : null;
        if (dd) dd.hidden = true;
        const txDd2 = state.container ? state.container.querySelector('#pfTxSymDropdown') : null;
        if (txDd2) txDd2.hidden = true;
      });
    }
    if (!state.llmSettingsSubscribed) {
      state.llmSettingsSubscribed = true;
      document.addEventListener('quant:llm-settings-changed', () => {
        if (state.container && state.activeTab === 'gatekeeper') {
          state.gatekeeper.errorKind = '';
          state.gatekeeper.errorText = '';
          render();
        }
      });
    }
    if (!state.goalUnloadBound) {
      state.goalUnloadBound = true;
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden' && state.mode === 'local' && state.gkGoalDraft) {
          void saveInvestmentGoal({ source: 'flush' });
        }
      });
    }
    if (!state.langSubscribed && global.QuantI18n && typeof global.QuantI18n.onChange === 'function') {
      state.langSubscribed = true;
      global.QuantI18n.onChange(() => {
        if (state.container) render();
      });
    }
    if (state.container) {
      render();
      void fetchLedgerFromServer();
    }
  }

  function onActivate() {
    const syncedChanged = syncQuotesFromKbarCache();
    render();
    if (state.mode === 'local' && !state.refreshing && (state.ledger.portfolio.holdings || []).length > 0) {
      const evalRes = E().evaluatePortfolio(state.ledger.portfolio, state.ledger.quoteCache);
      if (!evalRes.complete) {
        void refreshMarketQuotes();
      } else if (syncedChanged) {
        void persistLedger({ silent: true });
      }
    }
  }

  function autoRefreshIfNeeded() {
    if (state.mode !== 'local' || state.refreshing) return;
    if ((state.ledger.portfolio.holdings || []).length > 0) {
      void refreshMarketQuotes();
    }
  }

  global.PortfolioWorkspace = {
    init,
    onActivate,
    refreshMarketQuotes,
    autoRefreshIfNeeded,
  };
})(window);
