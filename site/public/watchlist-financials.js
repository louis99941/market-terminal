/**
 * Watchlist Financials Drawer UI
 * - Pure helpers: validateLlmBaseUrl, normalizeLlmSettings, resolveLlmToggleState,
 *   resolveSummaryViewState, parseModelListPayload, resolveModelSelectState,
 *   formatFundamentalsMetrics, escapeHtml, sanitizeExternalUrl,
 *   normalizeExpectationSection, countSectionBullets
 * - Drawer controller: init, open, close, selectTicker, onWatchlistChanged, onActiveSymbolChanged
 * - Vanilla JS IIFE module, zero npm dependencies
 *
 * Architecture (Clean Architecture, lightweight): pure domain helpers at the
 * inward layer (no DOM/fetch/storage side effects) are separated from the
 * outer drawer controller (DOM, localStorage, QuantData gateway calls).
 * The stored API key is only ever read at the outer layer to build a request
 * body; it is never rendered into any input value and never logged.
 */
(function (global) {
  'use strict';

  // ============================================================
  // Constants & BYOK presets (per D-02, D-03, D-14)
  // ============================================================

  var STORAGE_KEY_SETTINGS = 'wf_llm_settings_v1';
  var STORAGE_KEY_ENABLED = 'wf_llm_enabled_v1';

  var PROVIDER_PRESETS = {
    openai: {
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o-mini'
    },
    openrouter: {
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'openai/gpt-4o-mini'
    },
    custom: {
      baseUrl: '',
      defaultModel: 'gpt-4o-mini'
    }
  };

  var ALLOWED_LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];

  // Schema v3: remove subjective valuation tier assertions (high/moderate/low).
  // Only neutral/unavailable remain for backwards-compatible payload parsing.
  var VALID_EXPECTATION_TIERS = ['neutral', 'unavailable'];

  var SECTION_LABEL_KEYS = {
    marketExpectation: 'watchlistFinancials.section_marketExpectation',
    moatAndCapital: 'watchlistFinancials.section_moatAndCapital',
    qualityAndRisks: 'watchlistFinancials.section_qualityAndRisks',
    nextQuarterKpis: 'watchlistFinancials.section_nextQuarterKpis'
  };

  var TIER_LABEL_KEYS = {
    neutral: 'watchlistFinancials.tier_neutral',
    unavailable: 'watchlistFinancials.tier_unavailable'
  };

  var EXPECTATION_MODEL_HORIZON_YEARS = 5;
  var EXPECTATION_MODEL_DEFAULT_GROWTH = 0.075;
  var EXPECTATION_MODEL_MIN_GROWTH = 0.01;
  var EXPECTATION_MODEL_MAX_GROWTH = 0.35;
  var EXPECTATION_MODEL_MAX_PS_GROWTH = 0.36;
  var EXPECTATION_MODEL_EXIT_PE_GROWTH_CAP = 0.26;
  var EXPECTATION_MODEL_MIN_EXIT_PE = 8.0;
  var EXPECTATION_MODEL_MAX_EXIT_PE = 28.0;
  var EXPECTATION_MODEL_NON_US_PE_MULTIPLIER = 1.0;
  var EXPECTATION_MODEL_TARGET_IRR = 0.10;
  var EXPECTATION_MODEL_NA_MULTIPLE_RATIO = 4.0;
  var EXPECTATION_MODEL_NA_MIN_IRR = -0.25;
  // 4-regime parameter table: [wNear, g0]
  var EXPECTATION_REGIME_WEIGHTS = {
    compounder: [0.50, 0.075],
    turnaround: [0.45, 0.065],
    financial: [0.35, 0.055],
    cyclical: [0.25, 0.050]
  };
  var EXPECTATION_SLIDER_BOUNDS_PE = {
    growthMin: 0.0,
    growthMax: 0.55,
    growthStep: 0.01,
    exitPeMin: 6.0,
    exitPeMax: 40.0,
    exitPeStep: 0.1,
    dilutionMin: -0.05,
    dilutionMax: 0.15,
    dilutionStep: 0.005
  };
  var EXPECTATION_SLIDER_BOUNDS_PS = {
    growthMin: 0.0,
    growthMax: 0.55,
    growthStep: 0.01,
    exitPeMin: 0.3,
    exitPeMax: 25.0,
    exitPeStep: 0.1,
    dilutionMin: -0.05,
    dilutionMax: 0.15,
    dilutionStep: 0.005
  };
  var EXPECTATION_SLIDER_BOUNDS = EXPECTATION_SLIDER_BOUNDS_PE;

  // ============================================================
  // Pure Domain Helpers (no DOM/fetch/storage side effects)
  // ============================================================

  function t(key, vars, fb) {
    if (global.QuantI18n && typeof global.QuantI18n.t === 'function') {
      return global.QuantI18n.t(key, vars, fb);
    }
    var out = typeof fb === 'string' ? fb : String(key || '');
    if (vars && typeof vars === 'object') {
      out = out.replace(/\{([A-Za-z0-9_.-]+)\}/g, function (m, k) {
        return Object.prototype.hasOwnProperty.call(vars, k) && vars[k] !== undefined && vars[k] !== null
          ? String(vars[k])
          : m;
      });
    }
    return out;
  }

  function getLangSafe() {
    if (global.QuantI18n && typeof global.QuantI18n.getLang === 'function') {
      return global.QuantI18n.getLang();
    }
    return 'zh-Hant';
  }

  function getLocaleTag() {
    var lang = getLangSafe();
    if (lang === 'en') return 'en-US';
    if (lang === 'ja') return 'ja-JP';
    if (lang === 'zh-Hans') return 'zh-CN';
    return 'zh-TW';
  }

  /**
   * Validate an LLM base URL against the D-02 policy: https anywhere, or
   * http only for localhost / 127.0.0.1 / [::1]; no embedded credentials.
   * @param {string} rawUrl
   * @returns {{valid: boolean, normalized: string, errorKey: string|null}}
   */
  function validateLlmBaseUrl(rawUrl) {
    var raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!raw) return { valid: false, normalized: '', errorKey: 'invalidUrl' };
    var parsed;
    try {
      parsed = new URL(raw);
    } catch (_) {
      return { valid: false, normalized: '', errorKey: 'invalidUrl' };
    }
    if (parsed.username || parsed.password) {
      return { valid: false, normalized: '', errorKey: 'credentialsInUrl' };
    }
    var host = String(parsed.hostname || '').toLowerCase();
    if (host.charAt(0) === '[' && host.charAt(host.length - 1) === ']') {
      host = host.slice(1, -1);
    }
    var isLocal = ALLOWED_LOCAL_HOSTS.indexOf(host) !== -1;
    if (parsed.protocol === 'https:') {
      if (!host) return { valid: false, normalized: '', errorKey: 'invalidUrl' };
    } else if (parsed.protocol === 'http:') {
      if (!isLocal) return { valid: false, normalized: '', errorKey: 'remoteHttp' };
    } else {
      return { valid: false, normalized: '', errorKey: 'schemeNotAllowed' };
    }
    var normalized = parsed.origin + parsed.pathname.replace(/\/+$/, '');
    return { valid: true, normalized: normalized, errorKey: null };
  }

  /**
   * Sanitize raw stored/form settings into display-safe metadata.
   * The raw apiKey is NEVER included in the returned object; only a boolean
   * hasApiKey flag and a masked hint are exposed to the UI layer.
   * @param {object} raw - possibly { provider, baseUrl, model, apiKey }
   * @returns {{provider: string, baseUrl: string, model: string,
   *            hasApiKey: boolean, keyMasked: string}}
   */
  function normalizeLlmSettings(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};
    var provider = typeof src.provider === 'string' && PROVIDER_PRESETS[src.provider]
      ? src.provider
      : 'openai';
    var preset = PROVIDER_PRESETS[provider];
    var baseUrl = '';
    var rawBase = typeof src.baseUrl === 'string' ? src.baseUrl.trim() : '';
    if (rawBase) {
      var check = validateLlmBaseUrl(rawBase);
      baseUrl = check.valid ? check.normalized : preset.baseUrl;
    } else {
      baseUrl = preset.baseUrl;
    }
    var model = typeof src.model === 'string' && src.model.trim()
      ? src.model.trim()
      : preset.defaultModel;
    var hasApiKey = typeof src.apiKey === 'string' && src.apiKey.trim().length > 0;
    return {
      provider: provider,
      baseUrl: baseUrl,
      model: model,
      hasApiKey: hasApiKey,
      keyMasked: hasApiKey ? '••••••••' : ''
    };
  }

  /**
   * Resolve the LLM master toggle state (per D-14). With a key configured the
   * toggle defaults ON unless the user previously stored an OFF preference;
   * without a key the switch is inert (enabled false, interactive false).
   * @param {boolean} hasKey
   * @param {boolean|string|null|undefined} storedPreference
   * @returns {{enabled: boolean, interactive: boolean}}
   */
  function resolveLlmToggleState(hasKey, storedPreference) {
    if (!hasKey) return { enabled: false, interactive: false };
    var off = storedPreference === false || storedPreference === 'false';
    return { enabled: !off, interactive: true };
  }

  function _extractSummarySections(result) {
    if (!result || typeof result !== 'object') return null;
    var sections = result.summary && typeof result.summary === 'object' ? result.summary : result;
    if (!sections || typeof sections !== 'object') return null;
    var hasAny = Boolean(sections.marketExpectation)
      || Boolean(sections.moatAndCapital)
      || Boolean(sections.qualityAndRisks)
      || Boolean(sections.nextQuarterKpis);
    return hasAny ? sections : null;
  }

  /**
   * Normalize a Schema v3 marketExpectation payload into { tier, takeaway }
   * (pure). Subjective high/moderate/low assertions are removed; tier is
   * strictly allowlisted to VALID_EXPECTATION_TIERS ('neutral' | 'unavailable').
   * @param {*} raw - { tier, takeaway } object (takeaway may fall back to
   *   summary/text), a bare string, an array of strings, or null/empty.
   * @param {string} [unavailableTier] - when 'unavailable', forces tier.
   * @returns {{tier: string, takeaway: string}}
   */
  function normalizeExpectationSection(raw, unavailableTier) {
    var fallbackTier = unavailableTier === 'unavailable'
      ? 'unavailable'
      : (VALID_EXPECTATION_TIERS.indexOf(unavailableTier) !== -1 ? unavailableTier : 'neutral');
    var rawTier = '';
    var takeaway = '';
    if (typeof raw === 'string') {
      takeaway = raw.trim();
    } else if (Array.isArray(raw)) {
      takeaway = raw.filter(function (v) { return typeof v === 'string' && v.trim(); }).join(' ');
    } else if (raw && typeof raw === 'object') {
      rawTier = typeof raw.tier === 'string' ? raw.tier.trim().toLowerCase() : '';
      var textValue = typeof raw.takeaway === 'string' && raw.takeaway.trim()
        ? raw.takeaway
        : (typeof raw.summary === 'string' && raw.summary.trim()
          ? raw.summary
          : (typeof raw.text === 'string' ? raw.text : ''));
      takeaway = typeof textValue === 'string' ? textValue.trim() : '';
    }
    var tier;
    if (unavailableTier === 'unavailable') {
      tier = 'unavailable';
    } else if (VALID_EXPECTATION_TIERS.indexOf(rawTier) !== -1) {
      tier = rawTier;
    } else {
      tier = fallbackTier;
    }
    return { tier: tier, takeaway: takeaway };
  }

  /**
   * Count real bullets in a section (pure). Returns 0 when the normalized
   * list is empty or holds only the localized no-data placeholder.
   * @param {*} value
   * @param {string} [noDataLabel]
   * @returns {number}
   */
  function countSectionBullets(value, noDataLabel) {
    var items = _normalizeBulletList(value);
    if (!items.length) return 0;
    if (items.length === 1 && typeof noDataLabel === 'string' && noDataLabel
      && items[0].trim() === String(noDataLabel).trim()) {
      return 0;
    }
    return items.length;
  }

  /**
   * Deterministic view-state machine for the LLM summary area
   * (per D-05, D-14, D-18).
   * @param {object} input - { hasKey, llmEnabled, loading, summaryResult, error }
   * @returns {string} 'no_key'|'disabled'|'loading'|'ready'|'stale'|'error'|'idle'
   */
  function resolveSummaryViewState(input) {
    var inp = input && typeof input === 'object' ? input : {};
    var result = inp.summaryResult || inp.summary || inp.result || null;
    var hasSections = Boolean(_extractSummarySections(result));
    var hasResult = Boolean(result && (result.ok || hasSections));
    var errText = typeof inp.error === 'string' && inp.error.trim()
      ? inp.error
      : (inp.error ? String(inp.error) : '');
    if (!inp.hasKey) return 'no_key';
    if (inp.llmEnabled === false) return 'disabled';
    if (inp.loading) return 'loading';
    if (errText) return hasResult ? 'stale' : 'error';
    if (hasResult && (result.stale === true || (result.ok === true && result.degraded === true))) {
      return 'stale';
    }
    if (hasResult) return 'ready';
    return 'idle';
  }

  /**
   * Parse a provider/gateway model-list payload into a deduped id list
   * (pure: no DOM/fetch/storage side effects). Accepts {data:[{id}]},
   * {models:[...]}, or a bare array; keeps trimmed non-empty string ids
   * (objects contribute their id), dedupes preserving first-occurrence
   * order, and returns [] on null/malformed input.
   * @param {*} payload
   * @returns {string[]}
   */
  function parseModelListPayload(payload) {
    var entries = null;
    if (Array.isArray(payload)) {
      entries = payload;
    } else if (payload && typeof payload === 'object') {
      if (Array.isArray(payload.data)) entries = payload.data;
      else if (Array.isArray(payload.models)) entries = payload.models;
      else return [];
    } else {
      return [];
    }
    var out = [];
    var seen = {};
    entries.forEach(function (entry) {
      var candidate = entry && typeof entry === 'object' ? entry.id : entry;
      if (typeof candidate !== 'string') return;
      var text = candidate.trim();
      if (!text || Object.prototype.hasOwnProperty.call(seen, text)) return;
      seen[text] = true;
      out.push(text);
    });
    return out;
  }

  /**
   * Resolve model-select visibility/selection (pure).
   * @param {object} input - {models, currentModel}
   * @returns {{showSelect: boolean, options: string[], selectedValue: string}}
   */
  function resolveModelSelectState(input) {
    var inp = input && typeof input === 'object' ? input : {};
    var options = parseModelListPayload({ models: inp.models });
    var current = typeof inp.currentModel === 'string' ? inp.currentModel.trim() : '';
    return {
      showSelect: options.length > 0,
      options: options,
      selectedValue: current && options.indexOf(current) !== -1 ? current : ''
    };
  }

  /**
   * Escape HTML for safe rendering.
   * @param {string} str
   * @returns {string}
   */
  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    var s = typeof str === 'string' ? str : String(str);
    return s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Sanitize external URL - only allow http: or https:.
   * @param {string} url
   * @returns {string} Sanitized URL or empty string
   */
  function sanitizeExternalUrl(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      var u = new URL(url);
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.toString() : '';
    } catch (_) {
      return '';
    }
  }

  function _numOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    var n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function _formatMetric(value, unavailableLabel) {
    var n = _numOrNull(value);
    if (n === null) return unavailableLabel || '--';
    return n.toFixed(2);
  }

  var METRIC_DEFS = [
    { key: 'trailingPE', labelKey: 'watchlistFinancials.trailingPE', fallback: 'Trailing PE' },
    { key: 'forwardPE', labelKey: 'watchlistFinancials.forwardPE', fallback: 'Forward PE' },
    { key: 'trailingEps', labelKey: 'watchlistFinancials.trailingEps', fallback: 'Trailing EPS' },
    { key: 'forwardEps', labelKey: 'watchlistFinancials.forwardEps', fallback: 'Forward EPS' },
    { key: 'priceToBook', labelKey: 'watchlistFinancials.priceToBook', fallback: 'P/B' },
    { key: 'bookValue', labelKey: 'watchlistFinancials.bookValue', fallback: 'Book Value' }
  ];

  /**
   * Extract numeric display rows from a /api/fundamentals payload (per D-05).
   * @param {object} fundamentals
   * @param {string} [unavailableLabel] - display token for missing values
   * @returns {{rows: Array, trailingPE: number|null, forwardPE: number|null,
   *            trailingEps: number|null, forwardEps: number|null,
   *            priceToBook: number|null, bookValue: number|null,
   *            source: string, isStaleCache: boolean, available: boolean}}
   */
  function formatFundamentalsMetrics(fundamentals, unavailableLabel) {
    var f = fundamentals && typeof fundamentals === 'object' ? fundamentals : {};
    var unavail = typeof unavailableLabel === 'string' && unavailableLabel ? unavailableLabel : null;
    var out = {
      rows: [],
      trailingPE: _numOrNull(f.trailingPE),
      forwardPE: _numOrNull(f.forwardPE),
      trailingEps: _numOrNull(f.trailingEps),
      forwardEps: _numOrNull(f.forwardEps),
      priceToBook: _numOrNull(f.priceToBook),
      bookValue: _numOrNull(f.bookValue),
      source: typeof f.source === 'string' ? f.source : '',
      isStaleCache: Boolean(f.isStaleCache),
      available: Boolean(f.available)
    };
    METRIC_DEFS.forEach(function (def) {
      out.rows.push({
        key: def.key,
        labelKey: def.labelKey,
        fallback: def.fallback,
        value: out[def.key],
        display: _formatMetric(out[def.key], unavail)
      });
    });
    if (f.available === undefined) {
      out.available = out.rows.some(function (r) { return r.value !== null; });
    }
    return out;
  }

  function _formatPercent(value, unavailableLabel, signed) {
    var n = _numOrNull(value);
    if (n === null) return unavailableLabel || '--';
    var pct = n * 100;
    var sign = signed && pct > 0 ? '+' : '';
    return sign + pct.toFixed(1) + '%';
  }

  /**
   * Format a backend Reverse DCF payload for UI display (pure, no DOM/IO).
   * @param {object} reverseDcf
   * @param {string} [unavailableLabel]
   * @returns {{available: boolean, reason: string|null, impliedGrowth: number|null,
   *            impliedGrowthDisplay: string, discountRateDisplay: string,
   *            terminalGrowthDisplay: string, fcfYieldDisplay: string,
   *            fcfMarginDisplay: string, discountRateSource: string}}
   */
  function formatReverseDcfSummary(reverseDcf, unavailableLabel) {
    var r = reverseDcf && typeof reverseDcf === 'object' ? reverseDcf : {};
    var unavail = typeof unavailableLabel === 'string' && unavailableLabel ? unavailableLabel : '--';
    var available = Boolean(r.available) && _numOrNull(r.impliedGrowth10y) !== null;
    var impliedGrowth = _numOrNull(r.impliedGrowth10y);
    return {
      available: available,
      reason: typeof r.reason === 'string' ? r.reason : null,
      impliedGrowth: impliedGrowth,
      impliedGrowthDisplay: available ? _formatPercent(impliedGrowth, unavail, true) : unavail,
      discountRateDisplay: _formatPercent(r.discountRate, unavail, false),
      terminalGrowthDisplay: _formatPercent(r.terminalGrowth, unavail, false),
      fcfYieldDisplay: _formatPercent(r.fcfYield, unavail, false),
      fcfMarginDisplay: _formatPercent(r.fcfMargin, unavail, false),
      discountRateSource: typeof r.discountRateSource === 'string' ? r.discountRateSource : 'default'
    };
  }

  function _posOrNull(value) {
    var n = _numOrNull(value);
    return n !== null && n > 0 ? n : null;
  }

  function _clampNum(value, lo, hi) {
    return Math.max(lo, Math.min(hi, value));
  }

  function _roundDec(value, decimals) {
    var factor = Math.pow(10, decimals);
    return Math.round(value * factor) / factor;
  }

  function _softCap(x, lo, hi, scale) {
    var loVal = lo === undefined ? -0.15 : lo;
    var hiVal = hi === undefined ? 0.45 : hi;
    var s = scale === undefined ? 0.15 : scale;
    if (x > hiVal) return hiVal + s * Math.tanh((x - hiVal) / s);
    if (x < loVal) return loVal + s * Math.tanh((x - loVal) / s);
    return x;
  }

  function _formatCompactMarketCap(val, currency) {
    if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return '';
    var ccy = typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() + ' ' : '';
    if (val >= 1e12) return ccy + (val / 1e12).toFixed(2) + 'T';
    if (val >= 1e9) return ccy + (val / 1e9).toFixed(1) + 'B';
    if (val >= 1e6) return ccy + (val / 1e6).toFixed(0) + 'M';
    return ccy + String(Math.round(val));
  }

  function _isPeakCycle(forwardPE, trend0y, trend1y, sector, profitMargins, revGrowth) {
    if (
      forwardPE !== null && forwardPE < 8.0 &&
      trend0y !== null && trend1y !== null &&
      trend0y > 0.80 && trend1y < 0.35 * trend0y
    ) {
      return true;
    }
    return Boolean(
      sector !== 'Financial Services' &&
      forwardPE !== null && forwardPE < 6.0 &&
      profitMargins !== null && profitMargins > 0.45 &&
      revGrowth !== null && revGrowth > 1.0
    );
  }

  function _classifyExpectationRegime(f, trailingPE, forwardPE, revGrowth, roe, profitMargins, trend0y, trend1y, effectivePE) {
    var sector = String(f.sector || '').trim();
    var industry = String(f.industry || '').trim();
    if (sector === 'Financial Services') return 'financial';
    var peRef = effectivePE !== undefined && effectivePE !== null
      ? effectivePE
      : (trailingPE !== null ? trailingPE : forwardPE);
    var isPeakCycle = _isPeakCycle(forwardPE, trend0y, trend1y, sector, profitMargins, revGrowth);
    var isTradAuto = industry.indexOf('Auto') !== -1 && (peRef === null || peRef < 25.0);
    if (sector === 'Energy' || sector === 'Basic Materials' || isTradAuto || isPeakCycle) {
      return 'cyclical';
    }
    if (
      trailingPE === null ||
      (roe !== null && roe <= 0) ||
      (profitMargins !== null && profitMargins <= 0)
    ) {
      return 'turnaround';
    }
    return 'compounder';
  }

  function _computeScenarioRow(currentMultiple, baseEps, currentPrice, growth, exitMultiple, horizon, dilution, dividendYield) {
    var d = dilution || 0;
    var yDiv = dividendYield || 0;
    var gEff = (1 + growth) * (1 - d) - 1;
    var growthFactor = Math.pow(1 + gEff, horizon);
    var multipleRatio = exitMultiple / currentMultiple;
    var priceRatio = multipleRatio * growthFactor;
    var multipleContrib = multipleRatio > 0 ? (Math.pow(multipleRatio, 1 / horizon) - 1) : null;
    var priceIrr = priceRatio > 0 ? (Math.pow(priceRatio, 1 / horizon) - 1) : null;
    var totalIrr = priceIrr !== null ? (priceIrr + yDiv) : null;
    var rG = _roundDec(gEff, 4) + 0;
    var rM = multipleContrib !== null && Number.isFinite(multipleContrib) ? (_roundDec(multipleContrib, 4) + 0) : null;
    var rD = _roundDec(yDiv, 4) + 0;
    var irrVal = totalIrr !== null && Number.isFinite(totalIrr) ? (_roundDec(totalIrr, 4) + 0) : null;
    return {
      growth: _roundDec(growth, 4) + 0,
      effectiveGrowth: rG,
      exitPE: _roundDec(exitMultiple, 2),
      eps5y: baseEps !== null ? _roundDec(baseEps * growthFactor, 2) : null,
      targetPrice: currentPrice !== null ? _roundDec(currentPrice * priceRatio, 2) : null,
      growthContribution: rG,
      multipleContribution: rM,
      dividendContribution: rD,
      impliedIrr5y: irrVal
    };
  }

  function _computeSteadyNetMargin(effOpRegime, grossM, opM, profitMargins, fcfMargin, revGrowth, trailingPE) {
    var gmPot;
    if (grossM !== null) {
      gmPot = _clampNum(0.025 + 0.42 * Math.pow(grossM, 1.12), 0.035, 0.365);
    } else if (opM !== null && opM > 0) {
      gmPot = _clampNum(opM * 0.78, 0.04, 0.32);
    } else {
      gmPot = 0.12;
    }

    var cands = [];
    if (profitMargins !== null) cands.push(Math.min(profitMargins, 0.38));
    if (opM !== null) cands.push(opM * 0.78);
    if (fcfMargin !== null) cands.push(fcfMargin * 0.85);
    var provenM = cands.length ? Math.max.apply(null, cands) : null;

    if (effOpRegime === 'cyclical') {
      return _clampNum(0.70 * gmPot + 0.30 * 0.10, 0.04, 0.25);
    }
    if (provenM !== null && provenM >= 0.06) {
      return _clampNum(0.55 * gmPot + 0.45 * _clampNum(provenM, 0.04, 0.38), 0.035, 0.375);
    }
    if (trailingPE !== null && trailingPE > 0 && (fcfMargin === null || fcfMargin > 0)) {
      return _clampNum(gmPot, 0.04, 0.30);
    }
    var r40 = (revGrowth !== null ? revGrowth : 0.10) + (fcfMargin !== null ? fcfMargin : (opM !== null ? opM : -0.05));
    var realization = _clampNum(0.55 + 0.75 * r40, 0.42, 1.05);
    return _clampNum(gmPot * realization, 0.035, 0.32);
  }

  /**
   * Compute deterministic 5-year What's-Priced-In expectation model from
   * fundamentals and optional slider overrides (pure, no DOM/IO).
   * Mirrors watchlist_financials.compute_expectation_model exactly.
   * @param {object} fundamentals
   * @param {object} [reverseDcf]
   * @param {object} [overrides] - { baseGrowth?: number, exitPE?: number, dilution?: number, regime?: string }
   * @param {object} [seedModel] - optional backend expectationModel fallback
   * @returns {object}
   */
  function computeExpectationModel(fundamentals, reverseDcf, overrides, seedModel) {
    var f = fundamentals && typeof fundamentals === 'object' ? fundamentals : {};
    var rdcf = reverseDcf && typeof reverseDcf === 'object' ? reverseDcf : null;
    var seed = seedModel && typeof seedModel === 'object' ? seedModel : null;
    var horizon = (seed && _posOrNull(seed.horizonYears)) || EXPECTATION_MODEL_HORIZON_YEARS;

    var currentPrice = _posOrNull(f.currentPrice) || (seed ? _posOrNull(seed.currentPrice) : null);
    var trailingPE = _posOrNull(f.trailingPE);
    var forwardPE = _posOrNull(f.forwardPE) || (seed ? _posOrNull(seed.forwardPE) : null);
    var trailingEps = _posOrNull(f.trailingEps);
    var forwardEps = _posOrNull(f.forwardEps);
    var revGrowth = _numOrNull(f.revenueGrowth);
    var earnGrowth = _numOrNull(f.earningsGrowth);
    var grossM = _posOrNull(f.grossMargins);
    var opM = _numOrNull(f.operatingMargins);
    var profitMargins = _numOrNull(f.profitMargins);
    var roe = _numOrNull(f.returnOnEquity);
    var payout = _numOrNull(f.payoutRatio);
    var trend0y = _numOrNull(f.earningsGrowth0y);
    var trend1y = _numOrNull(f.earningsGrowth1y);
    var sector = String(f.sector || '').trim();

    var quoteCcy = String(f.quoteCurrency || '').trim().toUpperCase();
    var finCcy = String(f.financialCurrency || '').trim().toUpperCase();
    var currencyMismatch = Boolean(quoteCcy && finCcy && quoteCcy !== finCcy);

    var shares = _posOrNull(f.sharesOutstanding);
    var marketCap = _posOrNull(f.marketCap);
    if (marketCap === null && !currencyMismatch && currentPrice !== null && shares !== null) {
      marketCap = currentPrice * shares;
    }
    var totalRevenue = _posOrNull(f.totalRevenue);
    var fcf = _numOrNull(f.freeCashflow);
    var fcfMargin = rdcf ? _numOrNull(rdcf.fcfMargin) : null;
    if (fcfMargin === null && fcf !== null && totalRevenue !== null) {
      fcfMargin = fcf / totalRevenue;
    }

    var yDiv = 0;
    var divSource = 'none';
    var rawDiv = _numOrNull(f.dividendYield);
    if (rawDiv !== null && rawDiv >= 0) {
      var normDiv = rawDiv > 0.25 ? (rawDiv / 100) : rawDiv;
      yDiv = _clampNum(normDiv, 0.0, 0.15);
      divSource = yDiv > 0 ? 'reported' : 'none';
    } else if (payout !== null && payout > 0 && payout <= 1.2 && trailingPE !== null && trailingPE > 0) {
      yDiv = _clampNum(payout / trailingPE, 0.0, 0.12);
      divSource = 'payout_implied';
    } else if (seed && _numOrNull(seed.dividendYield) !== null && _numOrNull(seed.dividendYield) > 0) {
      yDiv = _clampNum(_numOrNull(seed.dividendYield), 0.0, 0.15);
      divSource = typeof seed.dividendYieldSource === 'string' ? seed.dividendYieldSource : 'reported';
    }

    var effectivePE = trailingPE;
    var baseEps = trailingEps;
    var peBasis = 'trailing';
    if (effectivePE === null && currentPrice !== null && trailingEps !== null) {
      effectivePE = currentPrice / trailingEps;
    }
    if (effectivePE === null && forwardPE !== null) {
      effectivePE = forwardPE;
      baseEps = forwardEps;
      peBasis = 'forward';
    } else if (baseEps === null && currentPrice !== null && effectivePE !== null) {
      baseEps = currentPrice / effectivePE;
    }
    if (effectivePE === null && seed && _posOrNull(seed.rawCurrentPE || seed.currentPE) !== null && seed.valuationBasis !== 'ps') {
      effectivePE = _posOrNull(seed.rawCurrentPE || seed.currentPE);
      baseEps = _posOrNull(seed.baseEps);
      peBasis = typeof seed.peBasis === 'string' ? seed.peBasis : 'trailing';
    }

    var isPeakCycle = _isPeakCycle(forwardPE, trend0y, trend1y, sector, profitMargins, revGrowth);
    var normalRegime = (seed && typeof seed.autoRegime === 'string' && EXPECTATION_REGIME_WEIGHTS[seed.autoRegime] &&
      trailingPE === null && forwardPE === null && roe === null && !sector)
      ? seed.autoRegime
      : _classifyExpectationRegime(f, trailingPE, forwardPE, revGrowth, roe, profitMargins, trend0y, trend1y, effectivePE);

    var evRatio = 1.0;
    if (normalRegime !== 'financial' && !currencyMismatch && marketCap !== null && marketCap > 0) {
      var rawDebt = _posOrNull(f.totalDebt);
      var rawCash = _posOrNull(f.totalCash);
      var rawEv = _posOrNull(f.enterpriseValue);
      var ev;
      if (rawDebt !== null || rawCash !== null) {
        ev = marketCap + (rawDebt || 0) - (rawCash || 0);
      } else if (rawEv !== null) {
        ev = rawEv;
      } else {
        ev = marketCap;
      }
      evRatio = _clampNum(ev / marketCap, 0.25, 3.50);
    }

    var salesPossible = !currencyMismatch && normalRegime !== 'financial' && marketCap !== null && totalRevenue !== null;
    var gaapUnprofitable = trailingPE === null || trailingPE <= 0;
    var fpeDistortion = gaapUnprofitable && (
      forwardPE === null ||
      forwardPE > 45.0 ||
      forwardPE < 12.0 ||
      (opM !== null && opM < 0.05)
    );
    var thinMarginExplosion = Boolean(
      trailingPE !== null &&
      trailingPE > 80.0 &&
      profitMargins !== null &&
      profitMargins < 0.05
    );
    var autoPs = salesPossible && (effectivePE === null || effectivePE <= 0 || fpeDistortion || thinMarginExplosion);
    var autoRegime = autoPs ? 'ps' : normalRegime;

    var ov = overrides && typeof overrides === 'object' ? overrides : null;
    var ovRegime = ov && typeof ov.regime === 'string' ? ov.regime : null;
    var regime;
    if (ovRegime === 'ps') {
      regime = salesPossible ? 'ps' : autoRegime;
    } else if (ovRegime && EXPECTATION_REGIME_WEIGHTS[ovRegime]) {
      regime = ovRegime;
    } else {
      regime = autoRegime;
    }

    var usePs = regime === 'ps' && salesPossible;
    var effOpRegime = usePs ? normalRegime : regime;
    var evRatioActive = effOpRegime === 'financial' ? 1.0 : evRatio;

    var steadyNm = _computeSteadyNetMargin(effOpRegime, grossM, opM, profitMargins, fcfMargin, revGrowth, trailingPE);
    var steadyNmOut = _roundDec(steadyNm, 4) + 0;

    var regWeights = EXPECTATION_REGIME_WEIGHTS[effOpRegime] || EXPECTATION_REGIME_WEIGHTS.compounder;
    var wNear = regWeights[0];
    var g0 = regWeights[1];
    var peRefGrowth;
    var peGrowthSource = 'default';
    if (seed && _numOrNull(seed.autoBaseGrowth) !== null && !usePs && trailingEps === null && revGrowth === null && earnGrowth === null && trend1y === null) {
      peRefGrowth = _clampNum(_numOrNull(seed.autoBaseGrowth), EXPECTATION_MODEL_MIN_GROWTH, EXPECTATION_MODEL_MAX_GROWTH);
      peGrowthSource = typeof seed.baseGrowthSource === 'string' ? seed.baseGrowthSource : 'default';
    } else {
      var sigs = [];
      if (trend1y !== null) {
        sigs.push([0.50, _softCap(trend1y)]);
        peGrowthSource = 'analyst_1y';
      }
      if (trailingEps !== null && forwardEps !== null && trailingEps > 0) {
        var fg = (forwardEps / trailingEps) - 1;
        var wFg = (revGrowth !== null && Math.abs(fg - revGrowth) > 0.30 && (revGrowth < 0.02 || fg < -0.20)) ? 0.15 : 0.30;
        sigs.push([wFg, _softCap(fg)]);
        if (peGrowthSource === 'default') peGrowthSource = 'forward_eps';
      }
      if (revGrowth !== null) {
        sigs.push([0.20, _softCap(revGrowth)]);
        if (peGrowthSource === 'default') peGrowthSource = 'fundamentals';
      }
      if (!sigs.length && earnGrowth !== null) {
        sigs.push([0.20, _softCap(earnGrowth)]);
        peGrowthSource = 'fundamentals';
      }

      var gAnchor = g0;
      if (roe !== null && roe > 0) {
        var retention = (payout !== null && payout >= 0 && payout <= 1.2) ? _clampNum(1 - payout, 0.05, 0.90) : 0.65;
        var sgr = _clampNum(roe * retention, 0.01, 0.16);
        gAnchor = 0.50 * sgr + 0.50 * g0;
      }
      var gNear = gAnchor;
      if (sigs.length) {
        var weightedSum = 0;
        var weightTotal = 0;
        for (var si = 0; si < sigs.length; si += 1) {
          weightedSum += sigs[si][0] * sigs[si][1];
          weightTotal += sigs[si][0];
        }
        gNear = weightedSum / weightTotal;
      }
      if (isPeakCycle && effOpRegime === 'cyclical') {
        if (trend1y !== null && trend1y < 0) {
          peRefGrowth = Math.max(-0.15, trend1y);
          peGrowthSource = 'peak_cycle_decay';
        } else {
          peRefGrowth = Math.min(gAnchor, 0.05);
          peGrowthSource = 'peak_cycle_anchor';
        }
      } else {
        peRefGrowth = _clampNum(wNear * gNear + (1 - wNear) * gAnchor, EXPECTATION_MODEL_MIN_GROWTH, EXPECTATION_MODEL_MAX_GROWTH);
      }
    }

    var autoBaseGrowth;
    var growthSource;
    if (usePs) {
      if (isPeakCycle && normalRegime === 'cyclical') {
        autoBaseGrowth = _roundDec(peRefGrowth, 4) + 0;
        growthSource = peGrowthSource;
      } else {
        var gRevNear = revGrowth !== null ? _softCap(revGrowth, -0.15, 0.45, 0.15) : 0.12;
        autoBaseGrowth = _roundDec(_clampNum(0.55 * gRevNear + 0.45 * 0.10, EXPECTATION_MODEL_MIN_GROWTH, EXPECTATION_MODEL_MAX_PS_GROWTH), 4) + 0;
        growthSource = revGrowth !== null ? 'revenue_ps' : 'default';
      }
    } else {
      autoBaseGrowth = _roundDec(peRefGrowth, 4) + 0;
      growthSource = peGrowthSource;
    }

    var fairPeNum;
    if (seed && _posOrNull(seed.coupledExitPE || seed.fairExitPE) !== null && forwardPE === null && trailingPE === null && roe === null && grossM === null) {
      fairPeNum = _roundDec(_clampNum(_posOrNull(seed.coupledExitPE || seed.fairExitPE), 6.0, 40.0), 1);
    } else if (effOpRegime === 'financial') {
      var pb = _posOrNull(f.priceToBook);
      var effRoe;
      if (roe !== null && roe > 0) {
        effRoe = _clampNum(roe, 0.05, 0.22);
      } else if (pb !== null && trailingPE !== null && trailingPE > 0) {
        effRoe = _clampNum(pb / trailingPE, 0.05, 0.22);
      } else {
        effRoe = 0.10;
      }
      var fairPb = (effRoe - 0.025) / (0.085 - 0.025);
      fairPeNum = _roundDec(_clampNum(fairPb / effRoe, 8.0, 15.5), 1);
    } else if (effOpRegime === 'cyclical') {
      fairPeNum = _roundDec(_clampNum(10.5 + 8.0 * steadyNm + 15.0 * _clampNum(peRefGrowth - 0.04, -0.04, 0.08), 8.0, 15.0), 1);
    } else {
      var gmEff = grossM !== null ? grossM : _clampNum(steadyNm / 0.35, 0.15, 0.75);
      var qualityPe = 12.5 + 9.5 * _clampNum(gmEff, 0.08, 0.88);
      var growthPe = 28.0 * (Math.min(peRefGrowth, EXPECTATION_MODEL_EXIT_PE_GROWTH_CAP) - 0.07);
      var capexPen = 0.0;
      if (profitMargins !== null && profitMargins > 0.08 && fcfMargin !== null) {
        var conv = fcfMargin / profitMargins;
        if (conv < 0.80) capexPen = _clampNum((0.80 - conv) * 4.5, 0.0, 3.8);
      }
      var peRaw = qualityPe + growthPe - capexPen;
      if (evRatioActive > 1.20 && fcf !== null && fcf < 0) {
        peRaw *= 0.88;
      }
      var peLo = effOpRegime === 'turnaround' ? 8.0 : 10.0;
      var peHi = effOpRegime === 'turnaround' ? 20.0 : 28.0;
      fairPeNum = _roundDec(_clampNum(peRaw, peLo, peHi), 1);
    }
    var fairEvsNum = _roundDec(_clampNum(fairPeNum * steadyNm, 0.3, 25.0), 1);

    var capexDivergence = Boolean(seed && seed.capexDivergence);
    if (profitMargins !== null && profitMargins > 0.05 && fcfMargin !== null && fcfMargin < profitMargins * 0.6) {
      capexDivergence = true;
    }
    if (rdcf && rdcf.available === true && _numOrNull(rdcf.impliedGrowth10y) !== null &&
      _numOrNull(rdcf.impliedGrowth10y) >= 0.18 && forwardPE !== null && forwardPE <= 18.0) {
      capexDivergence = true;
    }

    var warningFlags = [];
    if (isPeakCycle) warningFlags.push('peak_cycle');
    if (gaapUnprofitable && forwardPE !== null && forwardPE < 15.0) warningFlags.push('non_gaap_trap');
    if (thinMarginExplosion) warningFlags.push('thin_margin');
    if (normalRegime !== 'financial' && evRatio >= 1.20) warningFlags.push('high_leverage');
    if (normalRegime !== 'financial' && fcf !== null && fcf < 0) warningFlags.push('negative_fcf_burn');

    var peakNormalizedPE = null;
    if (isPeakCycle && effectivePE !== null && profitMargins !== null && profitMargins > steadyNm * 1.3) {
      peakNormalizedPE = _roundDec(effectivePE * evRatioActive * (profitMargins / steadyNm), 1);
    }

    var bounds = Object.assign({}, usePs ? EXPECTATION_SLIDER_BOUNDS_PS : EXPECTATION_SLIDER_BOUNDS_PE);
    var fairExitMultiple = usePs ? fairEvsNum : fairPeNum;

    if (!usePs && (effectivePE === null || effectivePE <= 0)) {
      var unavailGrowth = ov && _numOrNull(ov.baseGrowth) !== null
        ? _roundDec(_clampNum(_numOrNull(ov.baseGrowth), bounds.growthMin, bounds.growthMax), 4) + 0
        : autoBaseGrowth;
      var unavailExit = ov && _numOrNull(ov.exitPE) !== null
        ? _roundDec(_clampNum(_numOrNull(ov.exitPE), bounds.exitPeMin, bounds.exitPeMax), 1)
        : fairExitMultiple;
      var unavailDil = ov && _numOrNull(ov.dilution) !== null
        ? _roundDec(_clampNum(_numOrNull(ov.dilution), bounds.dilutionMin, bounds.dilutionMax), 4) + 0
        : 0.0;
      return {
        available: false,
        reason: 'missing_earnings_multiple',
        modelStatus: 'unavailable',
        valuationBasis: 'pe',
        horizonYears: horizon,
        peBasis: peBasis,
        currentPE: null,
        rawCurrentPE: null,
        forwardPE: forwardPE !== null ? _roundDec(forwardPE, 2) : null,
        currentPrice: currentPrice !== null ? _roundDec(currentPrice, 2) : null,
        baseEps: baseEps !== null ? _roundDec(baseEps, 2) : null,
        autoBaseGrowth: autoBaseGrowth,
        baseGrowthSource: growthSource,
        fairExitPE: fairExitMultiple,
        autoExitPE: fairExitMultiple,
        autoRegime: autoRegime,
        regime: regime,
        isPeakCycle: isPeakCycle,
        nonUsDiscount: false,
        evRatio: _roundDec(evRatioActive, 2),
        isEvAdjusted: false,
        dividendYield: _roundDec(yDiv, 4) + 0,
        dividendYieldSource: divSource,
        steadyNetMargin: steadyNmOut,
        coupledExitPE: fairPeNum,
        coupledExitEVS: fairEvsNum,
        autoDilution: 0.0,
        activeDilution: unavailDil,
        activeBaseGrowth: unavailGrowth,
        activeExitPE: unavailExit,
        isCustom: (regime !== autoRegime) || Math.abs(unavailGrowth - autoBaseGrowth) > 1e-4 || Math.abs(unavailExit - fairExitMultiple) > 1e-2 || Math.abs(unavailDil) > 1e-4,
        yearsPricedIn: null,
        unrecoverableMultiple: false,
        growthContribution: null,
        multipleContribution: null,
        requiredGrowth10pct: null,
        requiredScale5y: null,
        impliedMarketCap5y: null,
        scenarios: null,
        capexDivergence: capexDivergence,
        warningFlags: warningFlags,
        peakNormalizedPE: peakNormalizedPE,
        sliderBounds: bounds
      };
    }

    var currentMultiple = usePs
      ? ((marketCap * evRatioActive) / totalRevenue)
      : (effectivePE * evRatioActive);
    var baseExitExact = Math.min(fairExitMultiple, currentMultiple);
    var autoExitMultiple = _roundDec(baseExitExact, 1);

    var activeGrowth = ov && _numOrNull(ov.baseGrowth) !== null
      ? _roundDec(_clampNum(_numOrNull(ov.baseGrowth), bounds.growthMin, bounds.growthMax), 4) + 0
      : autoBaseGrowth;
    var hasExitOverride = Boolean(ov && _numOrNull(ov.exitPE) !== null);
    var activeExitPE = hasExitOverride
      ? _roundDec(_clampNum(_numOrNull(ov.exitPE), bounds.exitPeMin, bounds.exitPeMax), 1)
      : autoExitMultiple;
    var activeExitExact = hasExitOverride ? activeExitPE : baseExitExact;
    var activeDilution = ov && _numOrNull(ov.dilution) !== null
      ? _roundDec(_clampNum(_numOrNull(ov.dilution), bounds.dilutionMin, bounds.dilutionMax), 4) + 0
      : 0.0;
    var isCustom = (regime !== autoRegime) || Math.abs(activeGrowth - autoBaseGrowth) > 1e-4 || Math.abs(activeExitPE - autoExitMultiple) > 1e-2 || Math.abs(activeDilution) > 1e-4;

    var gEff = (1 + activeGrowth) * (1 - activeDilution) - 1;
    var yearsPricedIn = null;
    var unrecoverableMultiple = false;
    if (currentMultiple <= activeExitExact) {
      yearsPricedIn = 0.0;
    } else if (gEff > 1e-4) {
      yearsPricedIn = _roundDec(Math.log(currentMultiple / activeExitExact) / Math.log(1 + gEff), 2);
    } else {
      unrecoverableMultiple = true;
    }

    var reqGRaw = (
      Math.max(0.01, 1 + EXPECTATION_MODEL_TARGET_IRR - yDiv) *
      Math.pow(currentMultiple / activeExitExact, 1 / horizon)
    ) / (1 - activeDilution) - 1;
    var reqGrowth10 = Number.isFinite(reqGRaw) ? (_roundDec(reqGRaw, 4) + 0) : null;
    var requiredScale5y = (reqGrowth10 !== null && reqGrowth10 > -0.95)
      ? _roundDec(Math.pow(1 + reqGrowth10, horizon), 2)
      : null;
    var impliedMcap5y = (!currencyMismatch && marketCap !== null && currentMultiple > 0)
      ? _roundDec(marketCap * Math.pow(1 + activeGrowth, horizon) * (activeExitExact / currentMultiple), 2)
      : null;

    if (currentMultiple / activeExitExact > 10.0) {
      warningFlags.push('extreme_multiple');
    }

    var bearG = _clampNum(activeGrowth - 0.05, bounds.growthMin, bounds.growthMax);
    var bullG = _clampNum(activeGrowth + 0.05, bounds.growthMin, bounds.growthMax);
    var stepM = usePs ? Math.max(0.3, _roundDec(activeExitPE * 0.2, 1)) : 3.0;
    var bearM = _clampNum(activeExitPE - stepM, bounds.exitPeMin, bounds.exitPeMax);
    var bullM = _clampNum(activeExitPE + stepM, bounds.exitPeMin, bounds.exitPeMax);

    var baseEpsActive = usePs ? null : baseEps;
    var baseScenario = _computeScenarioRow(currentMultiple, baseEpsActive, currentPrice, activeGrowth, activeExitExact, horizon, activeDilution, yDiv);

    return {
      available: true,
      reason: null,
      modelStatus: 'applicable',
      valuationBasis: usePs ? 'ps' : 'pe',
      horizonYears: horizon,
      peBasis: usePs ? 'ps' : peBasis,
      currentPE: _roundDec(currentMultiple, 2),
      rawCurrentPE: effectivePE !== null ? _roundDec(effectivePE, 2) : null,
      forwardPE: forwardPE !== null ? _roundDec(forwardPE, 2) : null,
      currentPrice: currentPrice !== null ? _roundDec(currentPrice, 2) : null,
      baseEps: baseEpsActive !== null ? _roundDec(baseEpsActive, 2) : null,
      autoBaseGrowth: autoBaseGrowth,
      baseGrowthSource: growthSource,
      fairExitPE: fairExitMultiple,
      autoExitPE: autoExitMultiple,
      autoRegime: autoRegime,
      regime: regime,
      isPeakCycle: isPeakCycle,
      nonUsDiscount: false,
      evRatio: _roundDec(evRatioActive, 2),
      isEvAdjusted: Boolean(Math.abs(evRatioActive - 1.0) >= 0.05 && effOpRegime !== 'financial'),
      dividendYield: _roundDec(yDiv, 4) + 0,
      dividendYieldSource: divSource,
      steadyNetMargin: steadyNmOut,
      coupledExitPE: fairPeNum,
      coupledExitEVS: fairEvsNum,
      autoDilution: 0.0,
      activeDilution: activeDilution,
      activeBaseGrowth: activeGrowth,
      activeExitPE: activeExitPE,
      isCustom: isCustom,
      yearsPricedIn: yearsPricedIn,
      unrecoverableMultiple: unrecoverableMultiple,
      growthContribution: baseScenario.growthContribution,
      multipleContribution: baseScenario.multipleContribution,
      requiredGrowth10pct: reqGrowth10,
      requiredScale5y: requiredScale5y,
      impliedMarketCap5y: impliedMcap5y,
      scenarios: {
        bear: _computeScenarioRow(currentMultiple, baseEpsActive, currentPrice, bearG, bearM, horizon, activeDilution, yDiv),
        base: baseScenario,
        bull: _computeScenarioRow(currentMultiple, baseEpsActive, currentPrice, bullG, bullM, horizon, activeDilution, yDiv)
      },
      capexDivergence: capexDivergence,
      warningFlags: warningFlags,
      peakNormalizedPE: peakNormalizedPE,
      sliderBounds: bounds
    };
  }

  // ============================================================
  // Storage adapters (outer layer only; guarded for non-browser)
  // ============================================================

  function _storageGet(key) {
    try {
      if (global.localStorage && typeof global.localStorage.getItem === 'function') {
        return global.localStorage.getItem(key);
      }
    } catch (_) { /* ignore privacy-mode errors */ }
    return null;
  }

  function _storageSet(key, value) {
    try {
      if (global.localStorage && typeof global.localStorage.setItem === 'function') {
        global.localStorage.setItem(key, value);
      }
    } catch (_) { /* ignore quota/privacy errors */ }
  }

  function _loadRawSettings() {
    var rawText = _storageGet(STORAGE_KEY_SETTINGS);
    if (!rawText) return { provider: 'openai', baseUrl: PROVIDER_PRESETS.openai.baseUrl, model: PROVIDER_PRESETS.openai.defaultModel, apiKey: '' };
    try {
      var parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object') throw new Error('bad settings');
      return {
        provider: typeof parsed.provider === 'string' ? parsed.provider : 'openai',
        baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : '',
        model: typeof parsed.model === 'string' ? parsed.model : '',
        apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : ''
      };
    } catch (_) {
      return { provider: 'openai', baseUrl: PROVIDER_PRESETS.openai.baseUrl, model: PROVIDER_PRESETS.openai.defaultModel, apiKey: '' };
    }
  }

  function _saveRawSettings(settings) {
    _storageSet(STORAGE_KEY_SETTINGS, JSON.stringify({
      provider: settings.provider,
      baseUrl: settings.baseUrl,
      model: settings.model,
      apiKey: settings.apiKey || ''
    }));
  }

  function _readEnabledPreference() {
    var raw = _storageGet(STORAGE_KEY_ENABLED);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return null;
  }

  function _toEpochMs(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value < 1e12 ? value * 1000 : value;
    }
    if (typeof value === 'string' && value.trim()) {
      var num = Number(value);
      if (Number.isFinite(num)) return num < 1e12 ? num * 1000 : num;
      var parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed : NaN;
    }
    return NaN;
  }

  function _formatUpdatedAt(value) {
    var ms = _toEpochMs(value);
    if (!Number.isFinite(ms)) return typeof value === 'string' ? value : '';
    try {
      return new Date(ms).toLocaleString(getLocaleTag(), {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit'
      });
    } catch (_) {
      return new Date(ms).toISOString();
    }
  }

  function _normalizeBulletList(value) {
    if (Array.isArray(value)) {
      return value.filter(function (v) { return typeof v === 'string' && v.trim(); });
    }
    if (typeof value === 'string' && value.trim()) return [value];
    return [];
  }

  // ============================================================
  // Drawer UI Controller (outer layer: DOM + QuantData gateway)
  // ============================================================

  var WatchlistFinancials = {
    // Constants & pure helpers exposed for testing / reuse
    STORAGE_KEY_SETTINGS: STORAGE_KEY_SETTINGS,
    STORAGE_KEY_ENABLED: STORAGE_KEY_ENABLED,
    PROVIDER_PRESETS: PROVIDER_PRESETS,
    validateLlmBaseUrl: validateLlmBaseUrl,
    normalizeLlmSettings: normalizeLlmSettings,
    resolveLlmToggleState: resolveLlmToggleState,
    resolveSummaryViewState: resolveSummaryViewState,
    parseModelListPayload: parseModelListPayload,
    resolveModelSelectState: resolveModelSelectState,
    formatFundamentalsMetrics: formatFundamentalsMetrics,
    formatReverseDcfSummary: formatReverseDcfSummary,
    computeExpectationModel: computeExpectationModel,
    EXPECTATION_SLIDER_BOUNDS: EXPECTATION_SLIDER_BOUNDS,
    normalizeExpectationSection: normalizeExpectationSection,
    countSectionBullets: countSectionBullets,
    VALID_EXPECTATION_TIERS: VALID_EXPECTATION_TIERS,
    SECTION_LABEL_KEYS: SECTION_LABEL_KEYS,
    TIER_LABEL_KEYS: TIER_LABEL_KEYS,
    escapeHtml: escapeHtml,
    sanitizeExternalUrl: sanitizeExternalUrl,

    _state: {
      isOpen: false,
      selectedSymbol: null,
      fundamentals: null,
      fundamentalsLoading: false,
      summaryResult: null,
      summaryError: null,
      summaryLoading: false,
      loadingSymbol: null,
      testStatus: null
    },

    _elements: {},

    _config: {
      onSelectSymbol: null,
      getWatchlist: null,
      getActiveSymbol: null,
      onBeforeOpen: null,
      onOpenSettings: null
    },

    _langUnsub: null,
    _requestSeq: 0,
    _fundamentalsSeq: 0,
    _summaryPromiseBySymbol: {},
    _lastGoodBySymbol: {},
    _expectationOverridesBySymbol: {},

    // --------------------------------------------------------------------
    // Initialization (no network calls here: strictly on-demand per D-16)
    // --------------------------------------------------------------------
    init: function (config) {
      var cfg = config || {};
      this._elements = {
        drawer: cfg.drawerEl || null,
        triggerBtn: cfg.triggerBtn || null,
        sidebar: cfg.sidebarEl || null,
        settingsMount: cfg.settingsEl || null
      };
      this._config = {
        onSelectSymbol: typeof cfg.onSelectSymbol === 'function' ? cfg.onSelectSymbol : function () {},
        getWatchlist: typeof cfg.getWatchlist === 'function' ? cfg.getWatchlist : function () { return []; },
        getActiveSymbol: typeof cfg.getActiveSymbol === 'function' ? cfg.getActiveSymbol : function () { return null; },
        onBeforeOpen: typeof cfg.onBeforeOpen === 'function' ? cfg.onBeforeOpen : null,
        onOpenSettings: typeof cfg.onOpenSettings === 'function' ? cfg.onOpenSettings : null
      };

      if (!this._elements.drawer || !this._elements.triggerBtn) return;

      this._state.selectedSymbol = this._pickInitialSymbol();
      this._renderDrawerStructure();
      this._renderSettingsStructure();
      this._bindEvents();
      this._syncToggle();

      if (!this._langUnsub && global.QuantI18n && typeof global.QuantI18n.onChange === 'function') {
        var self = this;
        this._langUnsub = global.QuantI18n.onChange(function () { self.refreshLocale(); });
      }
    },

    _pickInitialSymbol: function () {
      var active = null;
      try { active = this._config.getActiveSymbol(); } catch (_) { active = null; }
      if (active) return String(active);
      var list = this._getWatchlistSymbols();
      return list.length ? list[0] : null;
    },

    _getWatchlistSymbols: function () {
      var items = [];
      try { items = this._config.getWatchlist() || []; } catch (_) { items = []; }
      if (!Array.isArray(items)) return [];
      var out = [];
      items.forEach(function (it) {
        var sym = typeof it === 'string' ? it : (it && it.symbol);
        if (sym) out.push(String(sym));
      });
      return out;
    },

    _currentSettings: function () {
      return normalizeLlmSettings(_loadRawSettings());
    },

    // Raw BYOK settings for existing modules (e.g. portfolio gatekeeper) at explicit user action only; the raw key is never rendered.
    getRawLlmSettings: function () {
      return _loadRawSettings();
    },

    _toggleState: function () {
      var hasKey = this._currentSettings().hasApiKey;
      return resolveLlmToggleState(hasKey, _readEnabledPreference());
    },

    _renderDrawerStructure: function () {
      var drawer = this._elements.drawer;
      if (!drawer) return;
      // Static skeleton only: every dynamic/user value is rendered later via
      // textContent. Labels go through escapeHtml(t(...)) as in watchlist-news.
      drawer.innerHTML =
        '<header class="wf-head">' +
          '<div class="wf-head-left">' +
            '<span class="wf-head-title">' + escapeHtml(t('watchlistFinancials.title', undefined, '財報與 LLM 摘要')) + '</span>' +
            '<span class="wf-head-symbol mono" id="wfSymbolBadge"></span>' +
          '</div>' +
          '<div class="wf-head-right">' +
            '<button type="button" class="wf-toggle" id="wfLlmToggle" role="switch" aria-checked="true" aria-label="' + escapeHtml(t('watchlistFinancials.llmToggle', undefined, 'LLM 摘要開關')) + '" title="' + escapeHtml(t('watchlistFinancials.llmToggleTitle', undefined, 'LLM 摘要總開關')) + '">' +
              '<span class="wf-toggle-track"><span class="wf-toggle-thumb"></span></span>' +
              '<span class="wf-toggle-label">' + escapeHtml(t('watchlistFinancials.llmToggle', undefined, 'LLM')) + '</span>' +
            '</button>' +
            '<button type="button" class="wf-btn-icon" id="wfCloseBtn" aria-label="' + escapeHtml(t('watchlistFinancials.close', undefined, '關閉')) + '">×</button>' +
          '</div>' +
        '</header>' +
        '<div class="wf-ticker-bar">' +
          '<select class="wf-symbol-select mono" id="wfSymbolSelect" aria-label="' + escapeHtml(t('watchlistFinancials.tickerSelect', undefined, '自選股')) + '"></select>' +
        '</div>' +
        '<div class="wf-body" id="wfBody">' +
          '<section class="wf-metrics" id="wfMetrics"></section>' +
          '<section class="wf-expectation-model" id="wfExpectationModel"></section>' +
          '<section class="wf-summary-area" id="wfSummaryArea"></section>' +
        '</div>';

      var q = function (sel) { return drawer.querySelector(sel); };
      this._elements.symbolBadge = q('#wfSymbolBadge');
      this._elements.toggleBtn = q('#wfLlmToggle');
      this._elements.closeBtn = q('#wfCloseBtn');
      this._elements.symbolSelect = q('#wfSymbolSelect');
      this._elements.metricsEl = q('#wfMetrics');
      this._elements.expectationModelEl = q('#wfExpectationModel');
      this._elements.summaryEl = q('#wfSummaryArea');

      this._updateTickerSelect();
    },

    // Standalone BYOK settings form: lives in the bottom-left rail's LLM
    // panel (settingsEl mount), NOT in the watchlist financials drawer.
    _renderSettingsStructure: function () {
      var mount = this._elements.settingsMount;
      if (!mount) return;
      mount.innerHTML =
        '<section class="wf-settings is-standalone" id="wfSettingsPanel">' +
          '<label class="wf-field"><span class="wf-field-label">' + escapeHtml(t('watchlistFinancials.provider', undefined, '供應商')) + '</span>' +
            '<select class="wf-input mono" id="wfProviderSelect">' +
              '<option value="openai">OpenAI</option>' +
              '<option value="openrouter">OpenRouter</option>' +
              '<option value="custom">' + escapeHtml(t('watchlistFinancials.providerCustom', undefined, '自訂')) + '</option>' +
            '</select>' +
          '</label>' +
          '<label class="wf-field"><span class="wf-field-label">' + escapeHtml(t('watchlistFinancials.baseUrl', undefined, 'Base URL')) + '</span>' +
            '<input type="text" class="wf-input mono" id="wfBaseUrlInput" autocomplete="off" spellcheck="false" placeholder="https://api.openai.com/v1" />' +
          '</label>' +
          '<label class="wf-field"><span class="wf-field-label">' + escapeHtml(t('watchlistFinancials.model', undefined, '模型')) + '</span>' +
            '<input type="text" class="wf-input mono" id="wfModelInput" autocomplete="off" spellcheck="false" placeholder="gpt-4o-mini" />' +
            '<div class="wf-model-row">' +
              '<button type="button" class="wf-btn-secondary mono" id="wfFetchModelsBtn">' + escapeHtml(t('watchlistFinancials.fetchModels', undefined, '讀取模型清單')) + '</button>' +
              '<select class="wf-input mono wf-model-select" id="wfModelSelect" aria-label="' + escapeHtml(t('watchlistFinancials.model', undefined, '模型')) + '" hidden>' +
                '<option value="">' + escapeHtml(t('watchlistFinancials.modelsSelectPlaceholder', undefined, '選擇模型…')) + '</option>' +
              '</select>' +
            '</div>' +
          '</label>' +
          '<label class="wf-field"><span class="wf-field-label">' + escapeHtml(t('watchlistFinancials.apiKey', undefined, 'API 金鑰')) + '</span>' +
            '<input type="password" class="wf-input mono" id="wfApiKeyInput" autocomplete="off" spellcheck="false" value="" />' +
          '</label>' +
          '<div class="wf-key-row">' +
            '<span class="wf-key-hint mono" id="wfKeyHint" hidden></span>' +
            '<button type="button" class="wf-btn-ghost mono" id="wfClearKeyBtn" hidden>' + escapeHtml(t('watchlistFinancials.clearKey', undefined, '清除金鑰')) + '</button>' +
          '</div>' +
          '<div class="wf-settings-actions">' +
            '<button type="button" class="wf-btn-secondary mono" id="wfTestBtn">' + escapeHtml(t('watchlistFinancials.testConnection', undefined, '測試連線')) + '</button>' +
            '<button type="button" class="wf-btn-primary mono" id="wfSaveBtn">' + escapeHtml(t('watchlistFinancials.save', undefined, '儲存')) + '</button>' +
          '</div>' +
          '<div class="wf-test-status mono" id="wfTestStatus" role="status"></div>' +
        '</section>';

      var q = function (sel) { return mount.querySelector(sel); };
      this._elements.providerSelect = q('#wfProviderSelect');
      this._elements.baseUrlInput = q('#wfBaseUrlInput');
      this._elements.modelInput = q('#wfModelInput');
      this._elements.fetchModelsBtn = q('#wfFetchModelsBtn');
      this._elements.modelSelect = q('#wfModelSelect');
      this._elements.apiKeyInput = q('#wfApiKeyInput');
      this._elements.keyHint = q('#wfKeyHint');
      this._elements.clearKeyBtn = q('#wfClearKeyBtn');
      this._elements.testBtn = q('#wfTestBtn');
      this._elements.saveBtn = q('#wfSaveBtn');
      this._elements.testStatusEl = q('#wfTestStatus');
      this._syncSettingsForm();
    },

    _notifySettingsChanged: function () {
      if (typeof document === 'undefined' || typeof CustomEvent !== 'function') return;
      try { document.dispatchEvent(new CustomEvent('quant:llm-settings-changed')); } catch (_) { /* best-effort */ }
    },

    _openSettings: function () {
      if (typeof this._config.onOpenSettings === 'function') {
        try { this._config.onOpenSettings(); } catch (_) { /* best-effort */ }
      }
      this._syncSettingsForm();
    },

    // Public: re-read stored settings into the standalone form (never prefills the key).
    syncSettingsForm: function () {
      this._syncSettingsForm();
    },

    _bindEvents: function () {
      var self = this;
      var els = this._elements;

      els.triggerBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (self._state.isOpen) self.close(); else self.open();
      });

      els.closeBtn.addEventListener('click', function () { self.close(); });

      els.toggleBtn.addEventListener('click', function () { self._onToggleClick(); });

      els.symbolSelect.addEventListener('change', function () {
        var sym = els.symbolSelect.value;
        if (sym) self.selectTicker(sym, { syncMain: true });
      });

      if (els.providerSelect) {
        els.providerSelect.addEventListener('change', function () {
          var preset = PROVIDER_PRESETS[els.providerSelect.value] || PROVIDER_PRESETS.openai;
          if (preset.baseUrl) els.baseUrlInput.value = preset.baseUrl;
          if (preset.defaultModel) els.modelInput.value = preset.defaultModel;
          self._resetModelSelect();
        });
      }
      if (els.fetchModelsBtn) {
        els.fetchModelsBtn.addEventListener('click', function () { self._onFetchModels(); });
      }
      if (els.modelSelect) {
        els.modelSelect.addEventListener('change', function () {
          var picked = els.modelSelect.value;
          if (picked && els.modelInput) els.modelInput.value = picked;
        });
      }
      if (els.testBtn) els.testBtn.addEventListener('click', function () { self._onTestConnection(); });
      if (els.saveBtn) els.saveBtn.addEventListener('click', function () { self._onSaveSettings(); });
      if (els.clearKeyBtn) els.clearKeyBtn.addEventListener('click', function () { self._onClearKey(); });

      if (typeof document !== 'undefined' && document.addEventListener) {
        document.addEventListener('click', function (e) {
          if (!self._state.isOpen) return;
          var target = e.target;
          if (target && typeof target.closest === 'function' && target.closest('.sb-wl-item, #sidebarDrawer')) {
            return;
          }
          var drawer = self._elements.drawer;
          var trigger = self._elements.triggerBtn;
          if (drawer && !drawer.contains(target) && trigger && !trigger.contains(target)) {
            self.close();
          }
        });
        document.addEventListener('keydown', function (e) {
          if (e.key === 'Escape' && self._state.isOpen) self.close();
        });
      }

      els.drawer.addEventListener('click', function (e) { e.stopPropagation(); });
    },

    _updateTickerSelect: function () {
      var select = this._elements.symbolSelect;
      if (!select) return;
      var symbols = this._getWatchlistSymbols();
      var current = this._state.selectedSymbol;
      select.innerHTML = '';
      symbols.forEach(function (sym) {
        var opt = document.createElement('option');
        opt.value = sym;
        opt.textContent = sym;
        select.appendChild(opt);
      });
      if (current && symbols.indexOf(current) !== -1) {
        select.value = current;
      } else if (symbols.length) {
        select.value = symbols[0];
      }
    },

    _syncToggle: function () {
      var btn = this._elements.toggleBtn;
      if (!btn) return;
      var state = this._toggleState();
      btn.setAttribute('aria-checked', state.enabled ? 'true' : 'false');
      btn.classList.toggle('is-on', state.enabled);
      btn.classList.toggle('is-disabled', !state.interactive);
      btn.disabled = !state.interactive;
      btn.title = t('watchlistFinancials.llmToggleTitle', undefined, 'LLM 摘要總開關');
      btn.setAttribute('aria-label', t('watchlistFinancials.llmToggle', undefined, 'LLM 摘要開關'));
    },

    _syncSettingsForm: function () {
      var els = this._elements;
      if (!els.providerSelect) return;
      var settings = this._currentSettings();
      els.providerSelect.value = settings.provider;
      els.baseUrlInput.value = settings.baseUrl || '';
      els.modelInput.value = settings.model || '';
      // NEVER prefill the stored key into the DOM (per D-02/T-05-06).
      els.apiKeyInput.value = '';
      this._resetModelSelect();
      this._renderKeyHint(settings.hasApiKey);
    },

    _resetModelSelect: function () {
      var select = this._elements.modelSelect;
      if (!select || typeof document === 'undefined') return;
      select.innerHTML = '';
      var opt = document.createElement('option');
      opt.value = '';
      opt.textContent = t('watchlistFinancials.modelsSelectPlaceholder', undefined, '選擇模型…');
      select.appendChild(opt);
      select.value = '';
      select.hidden = true;
    },

    _renderKeyHint: function (hasKey) {
      var els = this._elements;
      if (!els.keyHint) return;
      els.keyHint.hidden = !hasKey;
      els.keyHint.textContent = hasKey
        ? t('watchlistFinancials.keySaved', undefined, '金鑰已儲存（••••••••）')
        : '';
      if (els.clearKeyBtn) els.clearKeyBtn.hidden = !hasKey;
    },

    _onToggleClick: function () {
      var current = this._toggleState();
      if (!current.interactive) return; // no key: inert no-op (per D-14)
      var next = !current.enabled;
      _storageSet(STORAGE_KEY_ENABLED, next ? 'true' : 'false');
      this._syncToggle();
      if (!next) {
        this._requestSeq += 1;
        this._state.summaryLoading = false;
      }
      this._renderSummaryArea();
      if (next && this._state.isOpen) {
        this._loadSummary({ forceRefresh: false });
      }
    },

    _readFormSettings: function () {
      var els = this._elements;
      var stored = _loadRawSettings();
      var typedKey = els.apiKeyInput ? String(els.apiKeyInput.value || '') : '';
      return {
        provider: els.providerSelect ? els.providerSelect.value : stored.provider,
        baseUrl: els.baseUrlInput ? String(els.baseUrlInput.value || '') : stored.baseUrl,
        model: els.modelInput ? String(els.modelInput.value || '') : stored.model,
        apiKeyCandidate: typedKey.trim() ? typedKey : (stored.apiKey || '')
      };
    },

    _setTestStatus: function (text, kind) {
      var el = this._elements.testStatusEl;
      if (!el) return;
      el.textContent = text || '';
      el.className = 'wf-test-status mono' + (kind ? ' is-' + kind : '');
    },

    _onTestConnection: function () {
      var self = this;
      var form = this._readFormSettings();
      var check = validateLlmBaseUrl(form.baseUrl);
      if (!check.valid) {
        this._setTestStatus(t('watchlistFinancials.invalidUrl', undefined, 'Base URL 格式不正確'), 'error');
        return;
      }
      if (!form.apiKeyCandidate) {
        this._setTestStatus(t('watchlistFinancials.missingKey', undefined, '尚未設定 API 金鑰'), 'error');
        return;
      }
      if (this._elements.testBtn) this._elements.testBtn.disabled = true;
      this._setTestStatus(t('watchlistFinancials.testing', undefined, '測試連線中…'), '');
      var gateway = global.QuantData;
      var preset = PROVIDER_PRESETS[form.provider] || PROVIDER_PRESETS.openai;
      var trimmedModel = String(form.model || '').trim();
      var call = gateway && typeof gateway.testWatchlistFinancialsConnection === 'function'
        ? gateway.testWatchlistFinancialsConnection({
            baseUrl: check.normalized,
            model: trimmedModel || preset.defaultModel,
            apiKey: form.apiKeyCandidate
          })
        : Promise.resolve({ ok: false, statusCode: 0, error: 'gateway unavailable', errorType: 'network' });
      Promise.resolve(call).then(function (result) {
        if (self._elements.testBtn) self._elements.testBtn.disabled = false;
        if (result && result.ok) {
          var latency = Number.isFinite(Number(result.latencyMs)) ? Number(result.latencyMs) : 0;
          self._setTestStatus(
            t('watchlistFinancials.connectionOk', { latencyMs: latency }, '連線成功（' + latency + 'ms）'),
            'ok'
          );
        } else {
          var code = result && result.statusCode ? result.statusCode : '';
          var reason = (result && result.error) || '';
          self._setTestStatus(
            t('watchlistFinancials.connectionFail', { statusCode: code, error: reason },
              '連線失敗' + (code ? '（HTTP ' + code + '）' : '') + (reason ? '：' + reason : '')),
            'error'
          );
        }
      }).catch(function () {
        if (self._elements.testBtn) self._elements.testBtn.disabled = false;
        self._setTestStatus(t('watchlistFinancials.connectionFail', { statusCode: '', error: '' }, '連線失敗'), 'error');
      });
    },

    _onFetchModels: function () {
      var self = this;
      var form = this._readFormSettings();
      var check = validateLlmBaseUrl(form.baseUrl);
      if (!check.valid) {
        this._setTestStatus(t('watchlistFinancials.invalidUrl', undefined, 'Base URL 格式不正確'), 'error');
        return;
      }
      if (!form.apiKeyCandidate) {
        this._setTestStatus(t('watchlistFinancials.missingKey', undefined, '尚未設定 API 金鑰'), 'error');
        return;
      }
      if (this._elements.fetchModelsBtn) this._elements.fetchModelsBtn.disabled = true;
      this._setTestStatus(t('watchlistFinancials.modelsLoading', undefined, '讀取模型清單中…'), '');
      var gateway = global.QuantData;
      var call = gateway && typeof gateway.fetchWatchlistFinancialsModels === 'function'
        ? gateway.fetchWatchlistFinancialsModels({
            baseUrl: check.normalized,
            apiKey: form.apiKeyCandidate
          })
        : Promise.resolve({ ok: false, statusCode: 0, models: [], errorType: 'network' });
      Promise.resolve(call).then(function (result) {
        if (self._elements.fetchModelsBtn) self._elements.fetchModelsBtn.disabled = false;
        var models = parseModelListPayload(result);
        var currentModel = self._elements.modelInput
          ? String(self._elements.modelInput.value || '').trim()
          : '';
        var state = resolveModelSelectState({ models: models, currentModel: currentModel });
        if (result && result.ok && state.showSelect) {
          var select = self._elements.modelSelect;
          if (select && typeof document !== 'undefined') {
            select.innerHTML = '';
            var placeholder = document.createElement('option');
            placeholder.value = '';
            placeholder.textContent = t('watchlistFinancials.modelsSelectPlaceholder', undefined, '選擇模型…');
            select.appendChild(placeholder);
            state.options.forEach(function (modelId) {
              var opt = document.createElement('option');
              opt.value = modelId;
              opt.textContent = modelId;
              select.appendChild(opt);
            });
            select.value = state.selectedValue;
            select.hidden = false;
          }
          self._setTestStatus(
            t('watchlistFinancials.modelsLoaded', { count: models.length }, '已讀取 {count} 個模型'),
            'ok'
          );
        } else if (result && result.ok) {
          self._resetModelSelect();
          self._setTestStatus(t('watchlistFinancials.modelsEmpty', undefined, '供應商未回傳任何模型，請手動輸入'), 'error');
        } else {
          self._resetModelSelect();
          var errorType = result && result.errorType ? String(result.errorType) : '';
          if (errorType === 'authentication_failed') {
            self._setTestStatus(t('watchlistFinancials.modelsAuthFailed', undefined, '金鑰驗證失敗（HTTP 401），請檢查 API 金鑰後再試，或手動輸入模型'), 'error');
          } else if (errorType === 'model_or_endpoint_not_found') {
            self._setTestStatus(t('watchlistFinancials.modelsUnavailable', undefined, '此供應商不提供模型清單端點，請手動輸入模型名稱'), 'error');
          } else if (errorType === 'timeout') {
            self._setTestStatus(t('watchlistFinancials.modelsTimeout', undefined, '讀取逾時，請重試或手動輸入模型'), 'error');
          } else {
            var code = result && result.statusCode ? result.statusCode : '';
            var reason = (result && result.error) || '';
            self._setTestStatus(
              t('watchlistFinancials.modelsFetchFailed', { statusCode: code, error: reason },
                '讀取模型清單失敗（HTTP {statusCode}）：{error}'),
              'error'
            );
          }
        }
      }).catch(function () {
        if (self._elements.fetchModelsBtn) self._elements.fetchModelsBtn.disabled = false;
        self._setTestStatus(t('watchlistFinancials.modelsFetchFailed', { statusCode: '', error: '' }, '讀取模型清單失敗'), 'error');
      });
    },

    _onSaveSettings: function () {
      var form = this._readFormSettings();
      var check = validateLlmBaseUrl(form.baseUrl);
      if (!check.valid) {
        this._setTestStatus(t('watchlistFinancials.invalidUrl', undefined, 'Base URL 格式不正確'), 'error');
        return;
      }
      var preset = PROVIDER_PRESETS[form.provider] || PROVIDER_PRESETS.openai;
      _saveRawSettings({
        provider: form.provider,
        baseUrl: check.normalized,
        model: form.model.trim() ? form.model.trim() : preset.defaultModel,
        apiKey: form.apiKeyCandidate || ''
      });
      if (this._elements.apiKeyInput) this._elements.apiKeyInput.value = '';
      this._setTestStatus(t('watchlistFinancials.saved', undefined, '已儲存'), 'ok');
      this._renderKeyHint(this._currentSettings().hasApiKey);
      this._syncToggle();
      this._renderSummaryArea();
      this._notifySettingsChanged();
      if (this._state.isOpen && this._toggleState().enabled) {
        this._loadSummary({ forceRefresh: false });
      }
    },

    _onClearKey: function () {
      var stored = _loadRawSettings();
      _saveRawSettings({
        provider: stored.provider,
        baseUrl: stored.baseUrl,
        model: stored.model,
        apiKey: ''
      });
      if (this._elements.apiKeyInput) this._elements.apiKeyInput.value = '';
      this._setTestStatus('', '');
      this._renderKeyHint(false);
      this._syncToggle();
      this._renderSummaryArea();
      this._notifySettingsChanged();
    },

    // --------------------------------------------------------------------
    // Public API
    // --------------------------------------------------------------------
    open: function () {
      if (this._state.isOpen || !this._elements.drawer) return;
      if (typeof this._config.onBeforeOpen === 'function') {
        try { this._config.onBeforeOpen(); } catch (_) { /* mutual exclusion is best-effort */ }
      }
      if (!this._state.selectedSymbol) {
        this._state.selectedSymbol = this._pickInitialSymbol();
      }
      this._state.isOpen = true;
      this._elements.drawer.hidden = false;
      if (this._elements.triggerBtn) this._elements.triggerBtn.classList.add('active');
      this._updateTickerSelect();
      this._syncToggle();
      this._loadCurrentSymbol({ forceRefresh: false });
    },

    close: function () {
      if (!this._state.isOpen) return;
      this._state.isOpen = false;
      this._requestSeq += 1;
      this._fundamentalsSeq += 1;
      this._state.summaryLoading = false;
      this._summaryPromiseBySymbol = {};
      if (this._elements.drawer) this._elements.drawer.hidden = true;
      if (this._elements.triggerBtn) this._elements.triggerBtn.classList.remove('active');
    },

    isOpen: function () {
      return Boolean(this._state.isOpen);
    },

    selectTicker: function (sym, opts) {
      var options = opts && typeof opts === 'object' ? opts : {};
      var next = sym ? String(sym) : null;
      if (!next) return;
      var changed = next !== this._state.selectedSymbol;
      this._state.selectedSymbol = next;
      this._state.summaryResult = this._lastGoodBySymbol[next] || null;
      this._state.summaryError = null;
      this._updateTickerSelect();
      if (options.syncMain !== false && this._config.onSelectSymbol) {
        try { this._config.onSelectSymbol(next); } catch (_) { /* noop */ }
      }
      if (this._state.isOpen && changed) {
        this._loadCurrentSymbol({ forceRefresh: false });
      } else if (this._state.isOpen) {
        this._renderAll();
      }
    },

    onWatchlistChanged: function (items) {
      this._updateTickerSelect();
      var symbols = this._getWatchlistSymbols();
      if (Array.isArray(items)) {
        symbols = items.map(function (it) {
          return typeof it === 'string' ? it : (it && it.symbol);
        }).filter(Boolean).map(String);
      }
      var current = this._state.selectedSymbol;
      if (!current || symbols.indexOf(current) === -1) {
        var next = this._pickInitialSymbol() || (symbols.length ? symbols[0] : null);
        if (next !== current) {
          this._state.selectedSymbol = next;
          this._state.summaryResult = next ? (this._lastGoodBySymbol[next] || null) : null;
          this._state.summaryError = null;
          this._updateTickerSelect();
          if (this._state.isOpen && next) this._loadCurrentSymbol({ forceRefresh: false });
          else this._renderAll();
        }
      }
    },

    onActiveSymbolChanged: function (sym) {
      var next = sym ? String(sym) : null;
      if (!next || next === this._state.selectedSymbol) {
        if (next) this._updateTickerSelect();
        return;
      }
      this._state.selectedSymbol = next;
      this._state.summaryResult = this._lastGoodBySymbol[next] || null;
      this._state.summaryError = null;
      this._state.fundamentals = null;
      this._updateTickerSelect();
      if (this._state.isOpen) {
        this._loadCurrentSymbol({ forceRefresh: false });
      } else {
        this._renderAll();
      }
    },

    refreshLocale: function () {
      if (!this._elements.drawer) return;
      var drawer = this._elements.drawer;
      var mount = this._elements.settingsMount;
      var findEl = function (sel) {
        return drawer.querySelector(sel) || (mount ? mount.querySelector(sel) : null);
      };
      var setText = function (sel, key, fb, vars) {
        var el = findEl(sel);
        if (el) el.textContent = t(key, vars, fb);
      };
      var setAttr = function (sel, attr, key, fb) {
        var el = findEl(sel);
        if (el) el.setAttribute(attr, t(key, undefined, fb));
      };
      setText('.wf-head-title', 'watchlistFinancials.title', '財報與 LLM 摘要');
      setAttr('#wfCloseBtn', 'aria-label', 'watchlistFinancials.close', '關閉');
      setAttr('#wfSymbolSelect', 'aria-label', 'watchlistFinancials.tickerSelect', '自選股');
      setText('#wfFetchModelsBtn', 'watchlistFinancials.fetchModels', '讀取模型清單');
      setText('#wfTestBtn', 'watchlistFinancials.testConnection', '測試連線');
      setText('#wfSaveBtn', 'watchlistFinancials.save', '儲存');
      setAttr('#wfModelSelect', 'aria-label', 'watchlistFinancials.model', '模型');
      if (mount) {
        var labelSpecs = [
          ['#wfProviderSelect', 'watchlistFinancials.provider', '供應商'],
          ['#wfBaseUrlInput', 'watchlistFinancials.baseUrl', 'Base URL'],
          ['#wfModelInput', 'watchlistFinancials.model', '模型'],
          ['#wfApiKeyInput', 'watchlistFinancials.apiKey', 'API 金鑰']
        ];
        labelSpecs.forEach(function (spec) {
          var ctrl = mount.querySelector(spec[0]);
          var field = ctrl && ctrl.closest ? ctrl.closest('.wf-field') : null;
          var lbl = field ? field.querySelector('.wf-field-label') : null;
          if (lbl) lbl.textContent = t(spec[1], undefined, spec[2]);
        });
        var customOpt = mount.querySelector('#wfProviderSelect option[value="custom"]');
        if (customOpt) customOpt.textContent = t('watchlistFinancials.providerCustom', undefined, '自訂');
      }
      var modelSelectEl = this._elements.modelSelect;
      if (modelSelectEl && modelSelectEl.options && modelSelectEl.options[0]) {
        modelSelectEl.options[0].textContent = t('watchlistFinancials.modelsSelectPlaceholder', undefined, '選擇模型…');
      }
      setText('#wfClearKeyBtn', 'watchlistFinancials.clearKey', '清除金鑰');
      this._syncToggle();
      this._renderKeyHint(this._currentSettings().hasApiKey);
      this._renderAll();
    },

    // --------------------------------------------------------------------
    // Data loading (strictly on-demand: only from open/select/toggle/save)
    // --------------------------------------------------------------------
    _loadCurrentSymbol: function (opts) {
      this._loadFundamentals();
      var toggle = this._toggleState();
      if (toggle.enabled) {
        this._loadSummary(opts || {});
      } else {
        this._renderAll();
      }
    },

    _loadFundamentals: function () {
      var sym = this._state.selectedSymbol;
      var gateway = global.QuantData;
      if (!sym || !gateway || typeof gateway.fetchFundamentals !== 'function') {
        this._state.fundamentals = null;
        this._renderFundamentals();
        this._renderExpectationModel();
        return;
      }
      var self = this;
      var seq = ++this._fundamentalsSeq;
      this._state.fundamentalsLoading = true;
      this._renderFundamentals();
      this._renderExpectationModel();
      Promise.resolve()
        .then(function () { return gateway.fetchFundamentals(sym); })
        .then(function (data) {
          if (seq !== self._fundamentalsSeq) return;
          self._state.fundamentals = data && typeof data === 'object' ? data : null;
        })
        .catch(function () {
          if (seq !== self._fundamentalsSeq) return;
          self._state.fundamentals = null;
        })
        .finally(function () {
          if (seq !== self._fundamentalsSeq) return;
          self._state.fundamentalsLoading = false;
          self._renderFundamentals();
          self._renderExpectationModel();
          self._renderSymbolBadge();
        });
    },

    _loadSummary: function (opts) {
      var options = opts && typeof opts === 'object' ? opts : {};
      var sym = this._state.selectedSymbol;
      if (!sym || !this._state.isOpen) return null;
      var toggle = this._toggleState();
      if (!toggle.enabled) {
        this._renderSummaryArea();
        return null;
      }
      if (this._state.summaryLoading && this._state.loadingSymbol === sym && !options.forceRefresh) {
        return this._summaryPromiseBySymbol[sym] || null;
      }
      var stored = _loadRawSettings();
      var settings = normalizeLlmSettings(stored);
      if (!settings.hasApiKey) {
        this._renderSummaryArea();
        return null;
      }
      var gateway = global.QuantData;
      if (!gateway || typeof gateway.fetchWatchlistFinancialsSummary !== 'function') {
        this._state.summaryError = t('watchlistFinancials.summaryUnavailable', undefined, '摘要服務不可用');
        this._renderSummaryArea();
        return null;
      }
      var self = this;
      var seq = ++this._requestSeq;
      this._state.summaryLoading = true;
      this._state.loadingSymbol = sym;
      this._state.summaryError = null;
      this._renderSummaryArea();

      var promise = Promise.resolve()
        .then(function () {
          return gateway.fetchWatchlistFinancialsSummary({
            symbol: sym,
            lang: getLangSafe(),
            forceRefresh: Boolean(options.forceRefresh),
            baseUrl: settings.baseUrl,
            model: settings.model,
            apiKey: stored.apiKey || ''
          });
        })
        .then(function (result) {
          if (seq !== self._requestSeq) return;
          if (result && (result.ok || result.stale) && _extractSummarySections(result)) {
            self._lastGoodBySymbol[sym] = result;
            self._state.summaryResult = result;
            self._state.summaryError = result.stale ? (result.degradedReason || result.error || null) : null;
          } else {
            var errText = (result && result.error) || t('watchlistFinancials.summaryFailed', undefined, '摘要生成失敗');
            var prior = self._lastGoodBySymbol[sym] || self._state.summaryResult;
            if (prior && _extractSummarySections(prior)) {
              self._state.summaryResult = Object.assign({}, prior, {
                stale: true,
                degraded: true,
                degradedReason: errText
              });
              self._state.summaryError = errText;
            } else {
              self._state.summaryResult = null;
              self._state.summaryError = errText;
            }
          }
        })
        .catch(function (err) {
          if (seq !== self._requestSeq) return;
          var errText = String((err && err.message) || err);
          var prior = self._lastGoodBySymbol[sym] || self._state.summaryResult;
          if (prior && _extractSummarySections(prior)) {
            self._state.summaryResult = Object.assign({}, prior, {
              stale: true,
              degraded: true,
              degradedReason: errText
            });
            self._state.summaryError = errText;
          } else {
            self._state.summaryResult = null;
            self._state.summaryError = errText;
          }
        })
        .finally(function () {
          if (seq !== self._requestSeq) return;
          self._state.summaryLoading = false;
          self._state.loadingSymbol = null;
          delete self._summaryPromiseBySymbol[sym];
          self._renderExpectationModel();
          self._renderSummaryArea();
        });
      this._summaryPromiseBySymbol[sym] = promise;
      return promise;
    },

    // --------------------------------------------------------------------
    // Rendering (dynamic values strictly via textContent / createElement)
    // --------------------------------------------------------------------
    _el: function (tag, className, text) {
      var node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    },

    _renderAll: function () {
      this._renderSymbolBadge();
      this._renderFundamentals();
      this._renderExpectationModel();
      this._renderSummaryArea();
    },

    _renderExpectationModel: function () {
      var box = this._elements.expectationModelEl;
      if (!box) return;
      box.innerHTML = '';
      var sym = this._state.selectedSymbol;
      if (!sym) return;
      if (this._state.fundamentalsLoading && !this._state.fundamentals) return;

      var self = this;
      var result = this._state.summaryResult;
      var rdcf = (result && result.reverseDcf && typeof result.reverseDcf === 'object') ? result.reverseDcf : null;
      var seedModel = (result && result.expectationModel && typeof result.expectationModel === 'object') ? result.expectationModel : null;
      var overrides = this._expectationOverridesBySymbol[sym] || null;
      var model = computeExpectationModel(this._state.fundamentals, rdcf, overrides, seedModel);

      var card = this._el('div', 'wf-exp-card' + (model.available ? '' : ' is-unavailable'));
      var head = this._el('div', 'wf-exp-head');
      head.appendChild(this._el('span', 'wf-exp-title',
        t('watchlistFinancials.expectationModelTitle', undefined, '5年市場定價與情境模型')));

      var resetBtn = this._el('button', 'wf-btn-ghost wf-exp-reset mono',
        t('watchlistFinancials.expectationReset', undefined, '重設自動'));
      resetBtn.type = 'button';
      resetBtn.hidden = !model.isCustom;
      head.appendChild(resetBtn);
      card.appendChild(head);

      if (!model.available) {
        card.appendChild(this._el('div', 'wf-exp-note',
          t('watchlistFinancials.expectationUnavailable', undefined, '缺少本益比或盈餘資料，暫無法推算 5 年情境模型')));
        box.appendChild(card);
        return;
      }

      var unavail = t('watchlistFinancials.unavailable', undefined, '—');
      var hero = this._el('div', 'wf-exp-hero');
      var pricedInEl = this._el('div', 'wf-exp-pricedin mono');
      var reqGrowthEl = this._el('div', 'wf-exp-reqgrowth mono');
      var subMetaEl = this._el('div', 'wf-exp-submeta mono');
      hero.appendChild(pricedInEl);
      hero.appendChild(reqGrowthEl);
      hero.appendChild(subMetaEl);
      card.appendChild(hero);

      var warningsBox = this._el('div', 'wf-exp-warnings');
      warningsBox.hidden = true;
      card.appendChild(warningsBox);

      var REGIME_ORDER = ['compounder', 'cyclical', 'financial', 'turnaround', 'ps'];
      var REGIME_FALLBACKS = {
        compounder: '穩態成長型 (EV/E)',
        cyclical: '景氣循環型 (EV/E)',
        financial: '金融型 (P/B-ROE)',
        turnaround: '轉機復甦型 (EV/E)',
        ps: '營收定價型 (EV/Sales)'
      };
      var regimeRow = this._el('div', 'wf-exp-regime-row');
      var regimeMeta = this._el('span', 'wf-exp-regime-meta');
      var regimeLabelText = t('watchlistFinancials.expectationRegimeLabel', undefined, '套用模型');
      regimeMeta.appendChild(this._el('span', 'wf-exp-regime-label', regimeLabelText));
      var peakTagEl = this._el('span', 'wf-exp-regime-tag',
        t('watchlistFinancials.expectationPeakCycleTag', undefined, '循環高峰'));
      peakTagEl.hidden = !model.isPeakCycle;
      regimeMeta.appendChild(peakTagEl);
      var regimeSelect = document.createElement('select');
      regimeSelect.className = 'wf-exp-regime-select';
      regimeSelect.setAttribute('aria-label', regimeLabelText);
      var autoTagText = t('watchlistFinancials.expectationRegimeAutoTag', undefined, ' · 自動');
      REGIME_ORDER.forEach(function (regKey) {
        var opt = document.createElement('option');
        opt.value = regKey;
        var baseLabel = t('watchlistFinancials.expectationRegime_' + regKey, undefined, REGIME_FALLBACKS[regKey]);
        opt.textContent = regKey === model.autoRegime ? (baseLabel + autoTagText) : baseLabel;
        regimeSelect.appendChild(opt);
      });
      regimeSelect.value = model.regime;
      regimeRow.appendChild(regimeMeta);
      regimeRow.appendChild(regimeSelect);
      card.appendChild(regimeRow);

      var bounds = model.sliderBounds || EXPECTATION_SLIDER_BOUNDS;
      var slidersWrap = this._el('div', 'wf-exp-sliders');

      var growthRow = this._el('label', 'wf-exp-slider-row');
      var growthTop = this._el('span', 'wf-exp-slider-top');
      var growthLabelEl = this._el('span', 'wf-exp-slider-label',
        t('watchlistFinancials.expectationSliderGrowth', undefined, '參考 5Y 獲利年增率'));
      growthTop.appendChild(growthLabelEl);
      var growthValEl = this._el('span', 'wf-exp-slider-val mono');
      growthTop.appendChild(growthValEl);
      var growthInput = document.createElement('input');
      growthInput.type = 'range';
      growthInput.className = 'wf-exp-range';
      growthInput.min = String(Math.round(bounds.growthMin * 100));
      growthInput.max = String(Math.round(bounds.growthMax * 100));
      growthInput.step = String(Math.max(1, Math.round(bounds.growthStep * 100)));
      growthInput.value = String(Math.round(model.activeBaseGrowth * 100));
      growthInput.setAttribute('aria-label', t('watchlistFinancials.expectationSliderGrowth', undefined, '參考 5Y 獲利年增率'));
      growthRow.appendChild(growthTop);
      growthRow.appendChild(growthInput);
      slidersWrap.appendChild(growthRow);

      var peRow = this._el('label', 'wf-exp-slider-row');
      var peTop = this._el('span', 'wf-exp-slider-top');
      var peLabelEl = this._el('span', 'wf-exp-slider-label',
        t('watchlistFinancials.expectationSliderExitPe', undefined, '5Y 穩態終值倍數'));
      peTop.appendChild(peLabelEl);
      var peValEl = this._el('span', 'wf-exp-slider-val mono');
      peTop.appendChild(peValEl);
      var peInput = document.createElement('input');
      peInput.type = 'range';
      peInput.className = 'wf-exp-range';
      peInput.min = String(bounds.exitPeMin);
      peInput.max = String(bounds.exitPeMax);
      peInput.step = String(bounds.exitPeStep);
      peInput.value = String(model.activeExitPE);
      peInput.setAttribute('aria-label', t('watchlistFinancials.expectationSliderExitPe', undefined, '5Y 穩態終值倍數'));
      peRow.appendChild(peTop);
      peRow.appendChild(peInput);
      slidersWrap.appendChild(peRow);

      var dilMinPct = typeof bounds.dilutionMin === 'number' ? _roundDec(bounds.dilutionMin * 100, 1) : -5;
      var dilMaxPct = typeof bounds.dilutionMax === 'number' ? _roundDec(bounds.dilutionMax * 100, 1) : 15;
      var dilStepPct = typeof bounds.dilutionStep === 'number' ? _roundDec(bounds.dilutionStep * 100, 1) : 0.5;
      var dilRow = this._el('label', 'wf-exp-slider-row');
      var dilTop = this._el('span', 'wf-exp-slider-top');
      var dilLabelText = t('watchlistFinancials.expectationSliderDilution', undefined, '年淨稀釋(+) / 回購(-)率');
      var dilLabelEl = this._el('span', 'wf-exp-slider-label', dilLabelText);
      dilTop.appendChild(dilLabelEl);
      var dilValEl = this._el('span', 'wf-exp-slider-val mono');
      dilTop.appendChild(dilValEl);
      var dilInput = document.createElement('input');
      dilInput.type = 'range';
      dilInput.className = 'wf-exp-range';
      dilInput.min = String(dilMinPct);
      dilInput.max = String(dilMaxPct);
      dilInput.step = String(dilStepPct);
      dilInput.value = String(_roundDec((model.activeDilution || 0) * 100, 1));
      dilInput.setAttribute('aria-label', dilLabelText);
      dilRow.appendChild(dilTop);
      dilRow.appendChild(dilInput);
      slidersWrap.appendChild(dilRow);
      card.appendChild(slidersWrap);

      var table = document.createElement('table');
      table.className = 'wf-exp-table mono';
      var thead = document.createElement('thead');
      var headTr = document.createElement('tr');
      var colExitEl = null;
      [
        t('watchlistFinancials.expectationColScenario', undefined, '情境'),
        t('watchlistFinancials.expectationColGrowthContrib', undefined, '每股成長'),
        t('watchlistFinancials.expectationColMultipleContrib', undefined, '倍數變動'),
        t('watchlistFinancials.expectationColExitPe', undefined, '終值倍數'),
        t('watchlistFinancials.expectationColTarget', undefined, '5Y 目標價'),
        t('watchlistFinancials.expectationColIrr', undefined, '總年化')
      ].forEach(function (label, idx) {
        var th = document.createElement('th');
        th.textContent = label;
        if (idx === 3) colExitEl = th;
        headTr.appendChild(th);
      });
      thead.appendChild(headTr);
      table.appendChild(thead);

      var tbody = document.createElement('tbody');
      var scenarioDefs = [
        { key: 'bear', labelKey: 'watchlistFinancials.expectationBear', fallback: '保守', rowClass: '' },
        { key: 'base', labelKey: 'watchlistFinancials.expectationBase', fallback: '標準', rowClass: 'is-base' },
        { key: 'bull', labelKey: 'watchlistFinancials.expectationBull', fallback: '樂觀', rowClass: '' }
      ];
      var cellRefs = {};
      scenarioDefs.forEach(function (def) {
        var tr = document.createElement('tr');
        if (def.rowClass) tr.className = def.rowClass;
        var tdName = document.createElement('td');
        tdName.textContent = t(def.labelKey, undefined, def.fallback);
        var tdG = document.createElement('td');
        var tdM = document.createElement('td');
        var tdPe = document.createElement('td');
        var tdTarget = document.createElement('td');
        var tdIrr = document.createElement('td');
        tdIrr.className = 'wf-exp-irr';
        tr.appendChild(tdName);
        tr.appendChild(tdG);
        tr.appendChild(tdM);
        tr.appendChild(tdPe);
        tr.appendChild(tdTarget);
        tr.appendChild(tdIrr);
        tbody.appendChild(tr);
        cellRefs[def.key] = { g: tdG, m: tdM, pe: tdPe, target: tdTarget, irr: tdIrr };
      });
      table.appendChild(tbody);
      card.appendChild(table);

      function applyModel(m) {
        var isPs = m.valuationBasis === 'ps';
        var curBounds = m.sliderBounds || EXPECTATION_SLIDER_BOUNDS;
        peInput.min = String(curBounds.exitPeMin);
        peInput.max = String(curBounds.exitPeMax);
        peInput.step = String(curBounds.exitPeStep);

        var growthLabelText = isPs
          ? t('watchlistFinancials.expectationSliderRevGrowth', undefined, '參考 5Y 營收年增率')
          : t('watchlistFinancials.expectationSliderGrowth', undefined, '參考 5Y 獲利年增率');
        growthLabelEl.textContent = growthLabelText;
        growthInput.setAttribute('aria-label', growthLabelText);

        var peLabelText = isPs
          ? t('watchlistFinancials.expectationSliderExitPs', undefined, '5Y 穩態終值 EV/Sales')
          : t('watchlistFinancials.expectationSliderExitPe', undefined, '5Y 穩態終值倍數');
        peLabelEl.textContent = peLabelText;
        peInput.setAttribute('aria-label', peLabelText);

        if (colExitEl) {
          colExitEl.textContent = isPs
            ? t('watchlistFinancials.expectationColExitPs', undefined, '終值 EV/S')
            : t('watchlistFinancials.expectationColExitPe', undefined, '終值倍數');
        }

        // 1A Hero Headline: Required growth & 5Y scale multiplier to earn 10% annualized total return.
        if (m.requiredGrowth10pct !== null && m.requiredGrowth10pct !== undefined) {
          var reqFmt = _formatPercent(m.requiredGrowth10pct, unavail, true);
          var scaleFmt = (m.requiredScale5y !== null && m.requiredScale5y !== undefined)
            ? m.requiredScale5y.toFixed(2)
            : unavail;
          pricedInEl.textContent = isPs
            ? t('watchlistFinancials.expectationHeroRevBar', { growth: reqFmt, scale: scaleFmt }, '達年化 10% 門檻：5Y 營收需年增 ' + reqFmt + '（放大 ' + scaleFmt + 'x）')
            : t('watchlistFinancials.expectationHeroEpsBar', { growth: reqFmt, scale: scaleFmt }, '達年化 10% 門檻：5Y 獲利需年增 ' + reqFmt + '（放大 ' + scaleFmt + 'x）');
        } else {
          pricedInEl.textContent = t('watchlistFinancials.expectationUnavailable', undefined, '缺少本益比或盈餘資料，暫無法推算 5 年情境模型');
        }

        var compParts = [];
        if (m.unrecoverableMultiple) {
          compParts.push(t('watchlistFinancials.expectationPricedInUnrecoverable', undefined, '每股淨成長 ≤ 0%，無法靠成長消化倍數'));
        } else if (m.yearsPricedIn === 0) {
          compParts.push(t('watchlistFinancials.expectationPricedInZero', undefined, '現價低於設定終值倍數（已透支 0 年）'));
        } else if (m.yearsPricedIn !== null) {
          compParts.push(t('watchlistFinancials.expectationPricedInYears', { years: m.yearsPricedIn.toFixed(1) }, '以標準情境成長，現價已透支約 ' + m.yearsPricedIn.toFixed(1) + ' 年'));
        }
        var fObj = self._state.fundamentals || {};
        var actualRevG = _numOrNull(fObj.revenueGrowth);
        var actualEpsG = _numOrNull(fObj.earningsGrowth1y);
        if (isPs && actualRevG !== null) {
          compParts.push(t('watchlistFinancials.expectationActualRevGrowth', { growth: _formatPercent(actualRevG, unavail, true) }, '當前營收年增 ' + _formatPercent(actualRevG, unavail, true)));
        } else if (!isPs && actualEpsG !== null) {
          compParts.push(t('watchlistFinancials.expectationActualEpsGrowth', { growth: _formatPercent(actualEpsG, unavail, true) }, '預估明年 EPS ' + _formatPercent(actualEpsG, unavail, true)));
        } else if (!isPs && actualRevG !== null) {
          compParts.push(t('watchlistFinancials.expectationActualRevGrowth', { growth: _formatPercent(actualRevG, unavail, true) }, '當前營收年增 ' + _formatPercent(actualRevG, unavail, true)));
        }
        var mcapFmt = _formatCompactMarketCap(m.impliedMarketCap5y, fObj.quoteCurrency || fObj.currency);
        if (mcapFmt) {
          compParts.push(t('watchlistFinancials.expectationImpliedMcap5y', { mcap: mcapFmt }, '5Y 隱含市值 ' + mcapFmt));
        }
        if (compParts.length) {
          reqGrowthEl.textContent = compParts.join(' · ');
          reqGrowthEl.hidden = false;
        } else {
          reqGrowthEl.textContent = '';
          reqGrowthEl.hidden = true;
        }

        peakTagEl.hidden = !m.isPeakCycle;
        table.hidden = false;

        var basisLabel = isPs
          ? (m.isEvAdjusted ? 'EV/Sales' : 'P/S')
          : (m.isEvAdjusted ? 'EV/E' : (m.peBasis === 'forward' ? 'Forward PE' : 'Trailing PE'));
        var metaParts = [basisLabel + ' ' + m.currentPE.toFixed(1) + 'x'];
        if (m.isEvAdjusted && m.rawCurrentPE !== null && m.rawCurrentPE !== undefined && !isPs) {
          metaParts.push('PE ' + m.rawCurrentPE.toFixed(1) + 'x · EV/MC ' + m.evRatio.toFixed(2) + 'x');
        } else if (isPs && m.isEvAdjusted) {
          metaParts.push('EV/MC ' + m.evRatio.toFixed(2) + 'x');
        } else if (!isPs && m.peBasis !== 'forward' && m.forwardPE !== null) {
          metaParts.push('Forward PE ' + m.forwardPE.toFixed(1) + 'x');
        }
        if (isPs && m.steadyNetMargin !== null && m.steadyNetMargin !== undefined) {
          metaParts.push(t('watchlistFinancials.expectationMetaSteadyMargin', {
            margin: (m.steadyNetMargin * 100).toFixed(1) + '%',
            pe: (m.coupledExitPE || 0).toFixed(1) + 'x'
          }, '穩態淨利率 ' + (m.steadyNetMargin * 100).toFixed(1) + '% ↔ 終值 PE ' + (m.coupledExitPE || 0).toFixed(1) + 'x'));
        }
        if (m.dividendYield && m.dividendYield > 0) {
          metaParts.push(t('watchlistFinancials.expectationMetaDiv', {
            yield: (m.dividendYield * 100).toFixed(2) + '%'
          }, '殖利率 ' + (m.dividendYield * 100).toFixed(2) + '%'));
        }
        metaParts.push(m.isCustom
          ? t('watchlistFinancials.expectationModeCustom', undefined, '自訂假設')
          : t('watchlistFinancials.expectationModeAuto', undefined, '自動推算'));
        subMetaEl.textContent = metaParts.join(' · ');

        // Honest structural red-flag warnings.
        warningsBox.innerHTML = '';
        var flagList = Array.isArray(m.warningFlags) ? m.warningFlags : [];
        var shownCapex = false;
        flagList.forEach(function (flag) {
          var msg = '';
          if (flag === 'peak_cycle') {
            msg = m.peakNormalizedPE
              ? t('watchlistFinancials.expectationWarnPeakCycleNorm', { pe: m.peakNormalizedPE.toFixed(1) + 'x' }, '警示：循環高峰超低本益比（按穩態淨利率還原現價約 ' + m.peakNormalizedPE.toFixed(1) + 'x），勿將高峰利潤率當作常態。')
              : t('watchlistFinancials.expectationWarnPeakCycle', undefined, '警示：循環高峰盈餘與超低 Forward PE 特徵，請切換營收倍數或手動下修成長與終值驗證。');
          } else if (flag === 'non_gaap_trap') {
            msg = t('watchlistFinancials.expectationWarnNonGaapTrap', undefined, '警示：GAAP 仍在虧損但 Non-GAAP Forward PE 偏低（可能受 SBC 剔除美化），已自動改採 EV/Sales 口徑。');
          } else if (flag === 'thin_margin') {
            msg = t('watchlistFinancials.expectationWarnThinMargin', undefined, '警示：當前 GAAP 淨利率極薄導致 P/E 失真放大，已自動改採 EV/Sales 口徑。');
          } else if (flag === 'high_leverage') {
            msg = t('watchlistFinancials.expectationWarnHighLeverage', { ratio: (m.evRatio || 1).toFixed(2) + 'x' }, '警示：淨負債顯著（EV/市值 = ' + (m.evRatio || 1).toFixed(2) + 'x），已改用企業價值 EV 口徑定價。');
          } else if (flag === 'negative_fcf_burn') {
            msg = t('watchlistFinancials.expectationWarnNegFcf', undefined, '警示：自由現金流為負，請留意潛在增發稀釋或融資壓力（可用下方稀釋滑桿模擬）。');
          }
          if (msg) {
            warningsBox.appendChild(self._el('div', 'wf-exp-capex-note', msg));
          }
        });
        if (m.capexDivergence && flagList.indexOf('negative_fcf_burn') === -1 && !shownCapex) {
          warningsBox.appendChild(self._el('div', 'wf-exp-capex-note',
            t('watchlistFinancials.expectationCapexNote', undefined,
              '提示：Forward PE 與單期 FCF 殖利率明顯背離，可能受資本支出週期影響，建議並看盈餘與現金流口徑。')));
        }
        warningsBox.hidden = warningsBox.childNodes.length === 0;

        growthValEl.textContent = Math.round(m.activeBaseGrowth * 100) + '%';
        peValEl.textContent = m.activeExitPE.toFixed(1) + 'x';
        var dilPctVal = (m.activeDilution || 0) * 100;
        dilValEl.textContent = (dilPctVal > 0 ? '+' : '') + dilPctVal.toFixed(1) + '%';
        regimeSelect.value = m.regime;
        resetBtn.hidden = !m.isCustom;

        scenarioDefs.forEach(function (def) {
          var sc = m.scenarios && m.scenarios[def.key];
          var refs = cellRefs[def.key];
          if (!sc || !refs) return;
          refs.g.textContent = _formatPercent(sc.growthContribution !== undefined ? sc.growthContribution : sc.growth, unavail, true);
          refs.m.textContent = _formatPercent(sc.multipleContribution, unavail, true);
          refs.pe.textContent = sc.exitPE !== null ? sc.exitPE.toFixed(1) + 'x' : unavail;
          refs.target.textContent = sc.targetPrice !== null ? sc.targetPrice.toFixed(1) : unavail;
          refs.irr.textContent = _formatPercent(sc.impliedIrr5y, unavail, true);
        });
      }

      applyModel(model);

      function onSliderInput() {
        var nextOverrides = {
          baseGrowth: Number(growthInput.value) / 100,
          exitPE: Number(peInput.value),
          dilution: Number(dilInput.value) / 100
        };
        if (regimeSelect.value !== model.autoRegime) {
          nextOverrides.regime = regimeSelect.value;
        }
        self._expectationOverridesBySymbol[sym] = nextOverrides;
        var nextModel = computeExpectationModel(self._state.fundamentals, rdcf, nextOverrides, seedModel);
        applyModel(nextModel);
      }

      regimeSelect.addEventListener('change', function () {
        var curDil = Number(dilInput.value) / 100;
        var nextOv = {};
        if (regimeSelect.value !== model.autoRegime) {
          nextOv.regime = regimeSelect.value;
        }
        if (Math.abs(curDil) > 1e-4) {
          nextOv.dilution = curDil;
        }
        if (Object.keys(nextOv).length) {
          self._expectationOverridesBySymbol[sym] = nextOv;
        } else {
          delete self._expectationOverridesBySymbol[sym];
        }
        var nextModel = computeExpectationModel(
          self._state.fundamentals,
          rdcf,
          self._expectationOverridesBySymbol[sym] || null,
          seedModel
        );
        applyModel(nextModel);
        growthInput.value = String(Math.round(nextModel.activeBaseGrowth * 100));
        peInput.value = String(nextModel.activeExitPE);
      });

      growthInput.addEventListener('input', onSliderInput);
      peInput.addEventListener('input', onSliderInput);
      dilInput.addEventListener('input', onSliderInput);
      resetBtn.addEventListener('click', function () {
        delete self._expectationOverridesBySymbol[sym];
        var autoModel = computeExpectationModel(self._state.fundamentals, rdcf, null, seedModel);
        applyModel(autoModel);
        regimeSelect.value = autoModel.autoRegime;
        growthInput.value = String(Math.round(autoModel.activeBaseGrowth * 100));
        peInput.value = String(autoModel.activeExitPE);
        dilInput.value = '0';
      });

      box.appendChild(card);
    },

    _renderSymbolBadge: function () {
      var badge = this._elements.symbolBadge;
      if (!badge) return;
      badge.textContent = this._state.selectedSymbol || '';
    },

    _renderFundamentals: function () {
      var box = this._elements.metricsEl;
      if (!box) return;
      box.innerHTML = '';
      var sym = this._state.selectedSymbol;
      var heading = this._el('div', 'wf-section-heading', t('watchlistFinancials.metricsTitle', undefined, '財報數字'));
      box.appendChild(heading);
      if (!sym) {
        box.appendChild(this._el('div', 'wf-empty-note', t('watchlistFinancials.emptyWatchlist', undefined, '尚無自選股')));
        return;
      }
      if (this._state.fundamentalsLoading && !this._state.fundamentals) {
        var skel = this._el('div', 'wf-skeleton');
        for (var i = 0; i < 3; i++) skel.appendChild(this._el('div', 'wf-skeleton-line'));
        box.appendChild(skel);
        return;
      }
      var unavail = t('watchlistFinancials.unavailable', undefined, '—');
      var metrics = formatFundamentalsMetrics(this._state.fundamentals, unavail);
      var grid = this._el('div', 'wf-metrics-grid');
      metrics.rows.forEach(function (row) {
        var card = document.createElement('div');
        card.className = 'wf-metric-card';
        var label = document.createElement('span');
        label.className = 'wf-metric-label';
        label.textContent = t(row.labelKey, undefined, row.fallback);
        var value = document.createElement('span');
        value.className = 'wf-metric-value mono';
        value.textContent = row.display;
        card.appendChild(label);
        card.appendChild(value);
        grid.appendChild(card);
      });
      box.appendChild(grid);
      if (metrics.source || metrics.isStaleCache) {
        var metaParts = [];
        if (metrics.source) {
          metaParts.push(t('watchlistFinancials.sourceLabel', undefined, '來源') + '：' + metrics.source);
        }
        if (metrics.isStaleCache) {
          metaParts.push(t('watchlistFinancials.staleCache', undefined, '快取資料'));
        }
        box.appendChild(this._el('div', 'wf-metrics-meta mono', metaParts.join(' · ')));
      }
    },

    _viewState: function () {
      var toggle = this._toggleState();
      return resolveSummaryViewState({
        hasKey: this._currentSettings().hasApiKey,
        llmEnabled: toggle.enabled,
        loading: this._state.summaryLoading,
        summaryResult: this._state.summaryResult,
        error: this._state.summaryError
      });
    },

    _renderSummaryArea: function () {
      var box = this._elements.summaryEl;
      if (!box) return;
      var self = this;
      box.innerHTML = '';
      var state = this._viewState();

      if (state === 'no_key') {
        var noKey = this._el('div', 'wf-no-key-card');
        noKey.appendChild(this._el('div', 'wf-no-key-title', t('watchlistFinancials.noKeyTitle', undefined, '尚未設定 API 金鑰')));
        noKey.appendChild(this._el('div', 'wf-no-key-desc', t('watchlistFinancials.noKeyDesc', undefined, '在設定中填入 API 金鑰後即可生成質化摘要；數字區照常顯示。')));
        var openBtn = this._el('button', 'wf-btn-primary mono', t('watchlistFinancials.openSettings', undefined, '前往設定'));
        openBtn.type = 'button';
        openBtn.addEventListener('click', function () { self._openSettings(); });
        noKey.appendChild(openBtn);
        box.appendChild(noKey);
        return;
      }

      if (state === 'disabled') {
        box.appendChild(this._el('div', 'wf-disabled-note', t('watchlistFinancials.disabledNote', undefined, 'LLM 摘要已關閉')));
        return;
      }

      if (state === 'loading') {
        var skel = this._el('div', 'wf-skeleton');
        for (var i = 0; i < 5; i++) skel.appendChild(this._el('div', 'wf-skeleton-line'));
        box.appendChild(skel);
        return;
      }

      if (state === 'error') {
        var errCard = this._el('div', 'wf-error-card');
        errCard.appendChild(this._el('div', 'wf-error-text', this._state.summaryError || t('watchlistFinancials.summaryFailed', undefined, '摘要生成失敗')));
        var retryBtn = this._el('button', 'wf-btn-secondary mono', t('watchlistFinancials.retry', undefined, '重試'));
        retryBtn.type = 'button';
        retryBtn.addEventListener('click', function () { self._loadSummary({ forceRefresh: false }); });
        errCard.appendChild(retryBtn);
        box.appendChild(errCard);
        return;
      }

      if (state === 'idle') {
        box.appendChild(this._el('div', 'wf-idle-note', t('watchlistFinancials.idleNote', undefined, '開啟面板即按需生成摘要')));
        return;
      }

      this._renderReadySummary(box, state === 'stale');
    },

    _renderReadySummary: function (box, isStale) {
      var self = this;
      var result = this._state.summaryResult || {};
      var sections = _extractSummarySections(result) || {};

      if (isStale) {
        var reason = result.degradedReason || this._state.summaryError || '';
        var staleText = t('watchlistFinancials.staleNotice', undefined, '顯示快取摘要（已過期）');
        box.appendChild(this._el('div', 'wf-degraded-banner is-stale', reason ? staleText + '：' + reason : staleText));
      }

      if (result.reverseDcf && typeof result.reverseDcf === 'object') {
        this._renderReverseDcfCard(box, result.reverseDcf);
      }

      this._appendExpectationSection(box, sections.marketExpectation, result.reverseDcf);
      this._appendCollapsibleSection(box, 'moatAndCapital', sections.moatAndCapital, 'is-moat');
      this._appendCollapsibleSection(box, 'qualityAndRisks', sections.qualityAndRisks, 'is-risk');
      this._appendCollapsibleSection(box, 'nextQuarterKpis', sections.nextQuarterKpis, 'is-kpi');

      // Collapsed-by-default data source summary (placed below the report per UX layout)
      var details = document.createElement('details');
      details.className = 'wf-source-details';
      var summaryToggle = document.createElement('summary');
      summaryToggle.className = 'wf-source-summary';
      summaryToggle.appendChild(this._el('span', 'wf-source-summary-title',
        t('watchlistFinancials.sourceSummaryToggle', undefined, '資料來源摘要')));
      var period = result.fiscalPeriod || '';
      if (period || result.filingDegraded) {
        var hintParts = [];
        if (period) hintParts.push(period);
        if (result.filingDegraded) {
          hintParts.push(t('watchlistFinancials.numbersOnlyTag', undefined, '僅財報數字'));
        }
        summaryToggle.appendChild(this._el('span', 'wf-source-summary-hint mono', hintParts.join(' · ')));
      }
      details.appendChild(summaryToggle);

      var sourceBody = this._el('div', 'wf-source-body');
      if (result.filingDegraded) {
        sourceBody.appendChild(this._el('div', 'wf-degraded-banner',
          t('watchlistFinancials.numbersOnlyNotice', undefined, '原文暫不可用，僅依財報數字摘要')));
      }
      var sources = Array.isArray(result.dataSources) && result.dataSources.length
        ? result.dataSources.join(', ')
        : ((result.filing && result.filing.source) || '');
      var updated = _formatUpdatedAt(result.updatedAt);
      var metaText = [
        sources ? t('watchlistFinancials.sourceLabel', undefined, '來源') + '：' + sources : '',
        period ? t('watchlistFinancials.periodLabel', undefined, '期別') + '：' + period : '',
        updated ? t('watchlistFinancials.updatedAtLabel', undefined, '更新') + '：' + updated : ''
      ].filter(Boolean).join(' · ');
      if (metaText) {
        sourceBody.appendChild(this._el('div', 'wf-meta-text mono', metaText));
      }
      details.appendChild(sourceBody);
      box.appendChild(details);

      // Bottom action bar placed below the collapsed source summary
      var actions = this._el('div', 'wf-bottom-actions');
      var filingUrl = sanitizeExternalUrl(result.filing && result.filing.url);
      if (filingUrl) {
        var link = this._el('a', 'wf-btn-ghost wf-meta-link mono',
          t('watchlistFinancials.viewFiling', undefined, '查看原文'));
        link.href = filingUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        actions.appendChild(link);
      }
      var regenBtn = this._el('button', 'wf-btn-secondary mono',
        t('watchlistFinancials.regenerate', undefined, '重新生成'));
      regenBtn.type = 'button';
      regenBtn.addEventListener('click', function () { self._loadSummary({ forceRefresh: true }); });
      actions.appendChild(regenBtn);
      box.appendChild(actions);
    },

    _renderReverseDcfCard: function (box, reverseDcf) {
      var unavail = t('watchlistFinancials.unavailable', undefined, '—');
      var rdcf = formatReverseDcfSummary(reverseDcf, unavail);
      var card = this._el('div', 'wf-rdcf-card' + (rdcf.available ? '' : ' is-unavailable'));
      var head = this._el('div', 'wf-rdcf-head');
      head.appendChild(this._el('span', 'wf-rdcf-title',
        t('watchlistFinancials.reverseDcfTitle', undefined, 'Reverse DCF 市場隱含預期')));
      if (rdcf.available) {
        var metric = this._el('span', 'wf-rdcf-cagr mono');
        metric.textContent = t('watchlistFinancials.reverseDcfImpliedCagr', undefined, '隱含 10Y FCF CAGR') + ' ' + rdcf.impliedGrowthDisplay;
        head.appendChild(metric);
        card.appendChild(head);

        var metaParts = [
          t('watchlistFinancials.reverseDcfDiscountRate', undefined, '折現率') + ' ' + rdcf.discountRateDisplay,
          t('watchlistFinancials.reverseDcfTerminalGrowth', undefined, '永續') + ' ' + rdcf.terminalGrowthDisplay,
          t('watchlistFinancials.reverseDcfFcfYield', undefined, 'FCF 殖利率') + ' ' + rdcf.fcfYieldDisplay
        ];
        if (rdcf.fcfMarginDisplay !== unavail) {
          metaParts.push(t('watchlistFinancials.reverseDcfFcfMargin', undefined, 'FCF 利潤率') + ' ' + rdcf.fcfMarginDisplay);
        }
        card.appendChild(this._el('div', 'wf-rdcf-meta mono', metaParts.join(' · ')));
      } else {
        card.appendChild(head);
        var noteKey;
        var noteFallback;
        if (rdcf.reason === 'non_positive_fcf') {
          noteKey = 'watchlistFinancials.reverseDcfUnavailableNegative';
          noteFallback = '自由現金流為負或零，Reverse DCF 改以估值倍數解讀';
        } else if (rdcf.reason === 'out_of_range') {
          noteKey = 'watchlistFinancials.reverseDcfUnavailableOutOfRange';
          noteFallback = '隱含成長率超出估算區間，Reverse DCF 改以估值倍數解讀';
        } else {
          noteKey = 'watchlistFinancials.reverseDcfUnavailableMissing';
          noteFallback = '缺少市值或 FCF 資料，Reverse DCF 改以現有財報倍數解讀';
        }
        card.appendChild(this._el('div', 'wf-rdcf-note', t(noteKey, undefined, noteFallback)));
      }
      box.appendChild(card);
    },

    _appendExpectationSection: function (box, raw, reverseDcf) {
      var unavailableTier = (reverseDcf && reverseDcf.available === false) ? 'unavailable' : undefined;
      var normalized = normalizeExpectationSection(raw, unavailableTier);
      var card = this._el('div', 'wf-section-card is-expectation');
      var headRow = this._el('div', 'wf-section-head-row');
      headRow.appendChild(this._el('span', 'wf-section-heading',
        t('watchlistFinancials.section_marketExpectation', undefined, '市場定價條件')));
      card.appendChild(headRow);
      var takeaway = normalized.takeaway
        || t('watchlistFinancials.noData', undefined, '無資料');
      card.appendChild(this._el('p', 'wf-conclusion-text', takeaway));
      box.appendChild(card);
    },

    _appendCollapsibleSection: function (box, key, value, toneClass) {
      var noDataLabel = t('watchlistFinancials.noData', undefined, '無資料');
      var fallbacks = {
        moatAndCapital: '護城河與資本配置',
        qualityAndRisks: '財報品質與紅旗風險',
        nextQuarterKpis: '下季驗證 KPI'
      };
      var count = countSectionBullets(value, noDataLabel);
      // Native details/summary with NO open attribute: collapsed by default,
      // and DOM rebuild on every render resets Sections 2-4 (D-07).
      var details = document.createElement('details');
      details.className = 'wf-section-details ' + toneClass;
      var summary = document.createElement('summary');
      summary.className = 'wf-section-summary';
      summary.appendChild(this._el('span', 'wf-section-summary-title',
        t(SECTION_LABEL_KEYS[key], undefined, fallbacks[key])));
      summary.appendChild(this._el('span', 'wf-section-count mono', '(' + count + ')'));
      details.appendChild(summary);

      var body = this._el('div', 'wf-section-body');
      var items = _normalizeBulletList(value);
      if (!items.length || count === 0) {
        body.appendChild(this._el('div', 'wf-section-empty', noDataLabel));
      } else {
        var ul = document.createElement('ul');
        ul.className = 'wf-bullet-list';
        items.forEach(function (itemText) {
          var li = document.createElement('li');
          li.textContent = itemText;
          ul.appendChild(li);
        });
        body.appendChild(ul);
      }
      details.appendChild(body);
      box.appendChild(details);
    },

    destroy: function () {
      this.close();
      if (this._langUnsub) {
        this._langUnsub();
        this._langUnsub = null;
      }
      if (this._elements.drawer) this._elements.drawer.innerHTML = '';
      if (this._elements.settingsMount) this._elements.settingsMount.innerHTML = '';
      this._elements = {};
      this._config = {};
    }
  };

  global.WatchlistFinancials = WatchlistFinancials;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = WatchlistFinancials;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
