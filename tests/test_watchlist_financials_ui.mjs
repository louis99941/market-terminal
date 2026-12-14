/**
 * Zero-dependency unit tests for the Watchlist Financials pure logic layer.
 * Uses only Node.js built-ins: node:test, node:assert/strict, node:vm, node:fs.
 *
 * Verifies: validateLlmBaseUrl (D-02 scheme/credential policy),
 * normalizeLlmSettings key hygiene (D-02/D-03), resolveLlmToggleState (D-14),
 * resolveSummaryViewState transitions (D-05/D-14/D-18), escapeHtml /
 * sanitizeExternalUrl XSS guards (D-02), formatFundamentalsMetrics (D-05),
 * and the zero-disclaimer guard across all 4 locales (D-15).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../site/public/watchlist-financials.js');
const source = fs.readFileSync(srcPath, 'utf8');

// Load the IIFE module in a minimal sandbox and capture the WatchlistFinancials export.
const sandbox = { console, Date, URL, Map, Set, Array, Number, String, Boolean, Object, JSON, RegExp, Error };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: srcPath });

const WF = sandbox.WatchlistFinancials;
assert.ok(WF, 'WatchlistFinancials export must exist in sandbox');

const {
  validateLlmBaseUrl,
  normalizeLlmSettings,
  resolveLlmToggleState,
  resolveSummaryViewState,
  parseModelListPayload,
  resolveModelSelectState,
  escapeHtml,
  sanitizeExternalUrl,
  formatFundamentalsMetrics,
  formatReverseDcfSummary,
  normalizeExpectationSection,
  countSectionBullets
} = WF;

test('module exposes storage keys and provider presets (D-02/D-03)', () => {
  assert.equal(WF.STORAGE_KEY_SETTINGS, 'wf_llm_settings_v1');
  assert.equal(WF.STORAGE_KEY_ENABLED, 'wf_llm_enabled_v1');
  assert.equal(WF.PROVIDER_PRESETS.openai.baseUrl, 'https://api.openai.com/v1');
  assert.equal(WF.PROVIDER_PRESETS.openai.defaultModel, 'gpt-4o-mini');
  assert.equal(WF.PROVIDER_PRESETS.openrouter.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(WF.PROVIDER_PRESETS.openrouter.defaultModel, 'openai/gpt-4o-mini');
  assert.equal(WF.PROVIDER_PRESETS.custom.baseUrl, '');
});

test('validateLlmBaseUrl accepts https endpoints and localhost http (D-02)', () => {
  const accepted = [
    'https://api.openai.com/v1',
    'https://openrouter.ai/api/v1',
    'http://localhost:8080/v1',
    'http://127.0.0.1:8080/v1',
    'http://[::1]:8080/v1'
  ];
  for (const url of accepted) {
    const r = validateLlmBaseUrl(url);
    assert.equal(r.valid, true, `expected valid: ${url} (errorKey=${r.errorKey})`);
    assert.equal(r.errorKey, null);
    assert.ok(r.normalized.startsWith('http'), `normalized should be http(s): ${r.normalized}`);
  }
  assert.equal(validateLlmBaseUrl('https://api.openai.com/v1/').normalized, 'https://api.openai.com/v1');
});

test('validateLlmBaseUrl rejects remote http, dangerous schemes, and credentials (D-02)', () => {
  const rejected = [
    'http://remote.example.com/v1',
    'http://evil.example.com/v1',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'ftp://example.com/v1',
    'https://user:pass@api.openai.com/v1',
    'http://user:pass@localhost:8080/v1',
    '',
    'not a url'
  ];
  for (const url of rejected) {
    const r = validateLlmBaseUrl(url);
    assert.equal(r.valid, false, `expected invalid: ${url}`);
    assert.equal(r.normalized, '');
    assert.ok(typeof r.errorKey === 'string' && r.errorKey.length > 0, `errorKey required for: ${url}`);
  }
  assert.equal(validateLlmBaseUrl('http://remote.example.com/v1').errorKey, 'remoteHttp');
  assert.equal(validateLlmBaseUrl('https://user:pass@api.openai.com/v1').errorKey, 'credentialsInUrl');
});

test('normalizeLlmSettings defaults model and never exposes the raw key (D-02/D-03)', () => {
  const bare = normalizeLlmSettings({});
  assert.equal(bare.provider, 'openai');
  assert.equal(bare.baseUrl, 'https://api.openai.com/v1');
  assert.equal(bare.model, 'gpt-4o-mini');
  assert.equal(bare.hasApiKey, false);

  const sentinel = 'sk-secret-test-key-9999';
  const withKey = normalizeLlmSettings({ provider: 'openai', apiKey: sentinel });
  assert.equal(withKey.hasApiKey, true);
  assert.equal(withKey.model, 'gpt-4o-mini');
  assert.ok(!JSON.stringify(withKey).includes(sentinel), 'raw apiKey must never appear in sanitized metadata');
  assert.equal(withKey.apiKey, undefined);
  assert.ok(withKey.keyMasked.length > 0, 'masked hint expected when a key exists');

  const whitespaceKey = normalizeLlmSettings({ apiKey: '   ' });
  assert.equal(whitespaceKey.hasApiKey, false);

  const openRouter = normalizeLlmSettings({ provider: 'openrouter' });
  assert.equal(openRouter.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(openRouter.model, 'openai/gpt-4o-mini');

  const badProvider = normalizeLlmSettings({ provider: 'nope', model: 'm1' });
  assert.equal(badProvider.provider, 'openai');
  assert.equal(badProvider.model, 'm1');

  const badUrl = normalizeLlmSettings({ provider: 'openai', baseUrl: 'http://remote.example.com/v1' });
  assert.equal(badUrl.baseUrl, 'https://api.openai.com/v1', 'invalid remote http falls back to preset');
});

test('resolveLlmToggleState mirrors the D-14 master switch contract', () => {
  // Field-wise comparisons: vm-sandbox objects fail cross-realm deepStrictEqual.
  const expectToggle = (hasKey, pref, enabled, interactive) => {
    const r = resolveLlmToggleState(hasKey, pref);
    assert.equal(r.enabled, enabled, `hasKey=${hasKey} pref=${String(pref)} enabled`);
    assert.equal(r.interactive, interactive, `hasKey=${hasKey} pref=${String(pref)} interactive`);
  };
  expectToggle(true, null, true, true);
  expectToggle(true, undefined, true, true);
  expectToggle(true, false, false, true);
  expectToggle(true, 'false', false, true);
  expectToggle(true, true, true, true);
  expectToggle(false, null, false, false);
  expectToggle(false, true, false, false);
});

test('resolveSummaryViewState covers no-key, disabled, loading, ready, stale, error, idle (D-05/D-14/D-18)', () => {
  const readyResult = { ok: true, summary: { marketExpectation: { tier: 'moderate', takeaway: 'Balanced valuation.' }, moatAndCapital: ['Strong ROIC.'] } };

  assert.equal(resolveSummaryViewState({ hasKey: false, llmEnabled: true }), 'no_key');
  assert.equal(resolveSummaryViewState({ hasKey: false, llmEnabled: false }), 'no_key');
  assert.equal(resolveSummaryViewState({ hasKey: true, llmEnabled: false }), 'disabled');
  assert.equal(resolveSummaryViewState({ hasKey: true, llmEnabled: false, loading: true }), 'disabled');
  assert.equal(resolveSummaryViewState({ hasKey: true, llmEnabled: true, loading: true }), 'loading');
  assert.equal(
    resolveSummaryViewState({ hasKey: true, llmEnabled: true, summaryResult: readyResult }),
    'ready'
  );
  // Stale flag on a retained cached summary.
  assert.equal(
    resolveSummaryViewState({
      hasKey: true,
      llmEnabled: true,
      summaryResult: { ...readyResult, stale: true, degraded: true }
    }),
    'stale'
  );
  // Error after a prior good summary retains the summary as stale.
  assert.equal(
    resolveSummaryViewState({
      hasKey: true,
      llmEnabled: true,
      error: 'HTTP 429',
      summaryResult: readyResult
    }),
    'stale'
  );
  // Error with no prior cache is a plain error state.
  assert.equal(
    resolveSummaryViewState({ hasKey: true, llmEnabled: true, error: 'HTTP 500', summaryResult: null }),
    'error'
  );
  assert.equal(resolveSummaryViewState({ hasKey: true, llmEnabled: true }), 'idle');
});

test('normalizeExpectationSection allowlists tiers and handles bare strings (Schema v3)', () => {
  assert.equal(normalizeExpectationSection({ tier: 'neutral', takeaway: 'Operational conditions.' }).tier, 'neutral');
  assert.equal(normalizeExpectationSection({ tier: 'high', takeaway: 'Demanding bar.' }).tier, 'neutral');
  assert.equal(normalizeExpectationSection({ tier: 'moderate', takeaway: 'Balanced.' }).tier, 'neutral');
  assert.equal(normalizeExpectationSection({ tier: 'low', takeaway: 'Low bar.' }).tier, 'neutral');
  assert.equal(normalizeExpectationSection({ tier: 'unavailable', takeaway: 'Multiples basis.' }).tier, 'unavailable');
  // Unknown tier defaults to neutral when a takeaway is present.
  const unknown = normalizeExpectationSection({ tier: 'bogus', takeaway: 'Present takeaway.' });
  assert.equal(unknown.tier, 'neutral');
  assert.equal(unknown.takeaway, 'Present takeaway.');
  // Forced unavailable overrides even a valid tier.
  const forced = normalizeExpectationSection({ tier: 'neutral', takeaway: 'x' }, 'unavailable');
  assert.equal(forced.tier, 'unavailable');
  // Bare-string wrapping.
  const bare = normalizeExpectationSection('Plain takeaway.');
  assert.equal(bare.tier, 'neutral');
  assert.equal(bare.takeaway, 'Plain takeaway.');
  const bareForced = normalizeExpectationSection('Plain takeaway.', 'unavailable');
  assert.equal(bareForced.tier, 'unavailable');
  assert.equal(bareForced.takeaway, 'Plain takeaway.');
  // takeaway fallbacks to summary/text.
  assert.equal(normalizeExpectationSection({ tier: 'low', summary: 'From summary.' }).takeaway, 'From summary.');
  assert.equal(normalizeExpectationSection({ tier: 'low', text: 'From text.' }).takeaway, 'From text.');
  // null / empty graceful fallback.
  const fromNull = normalizeExpectationSection(null);
  assert.equal(fromNull.tier, 'neutral');
  assert.equal(fromNull.takeaway, '');
  const fromEmpty = normalizeExpectationSection({});
  assert.equal(fromEmpty.tier, 'neutral');
  assert.equal(fromEmpty.takeaway, '');
  assert.equal(normalizeExpectationSection(null, 'unavailable').tier, 'unavailable');
  assert.equal(normalizeExpectationSection(undefined, 'unavailable').tier, 'unavailable');
});

test('computeExpectationModel auto-derives scenarios, supports slider overrides, and flags CapEx divergence', () => {
  const tsmc = {
    currentPrice: 2010,
    trailingPE: 20.62,
    forwardPE: 13.4,
    trailingEps: 97.47,
    forwardEps: 149.95,
    revenueGrowth: 0.509,
    earningsGrowth: 0.687,
    profitMargins: 0.42,
    freeCashflow: 1040,
    totalRevenue: 4920
  };
  const auto = WF.computeExpectationModel(tsmc, { available: true, impliedGrowth10y: 0.211, fcfMargin: 0.211 });
  assert.equal(auto.available, true);
  assert.equal(auto.isCustom, false);
  assert.equal(auto.capexDivergence, true);
  assert.ok(auto.scenarios.bear.impliedIrr5y < auto.scenarios.base.impliedIrr5y);
  assert.ok(auto.scenarios.base.impliedIrr5y < auto.scenarios.bull.impliedIrr5y);

  const custom = WF.computeExpectationModel(tsmc, null, { baseGrowth: 0.15, exitPE: 15.0 });
  assert.equal(custom.available, true);
  assert.equal(custom.isCustom, true);
  assert.equal(custom.activeBaseGrowth, 0.15);
  assert.equal(custom.activeExitPE, 15.0);
  assert.ok(custom.yearsPricedIn > 2.0 && custom.yearsPricedIn < 2.5);

  const missing = WF.computeExpectationModel({ priceToBook: 2.0 });
  assert.equal(missing.available, false);
  assert.equal(missing.reason, 'missing_earnings_multiple');
  assert.equal(missing.scenarios, null);
});

test('countSectionBullets counts real bullets and treats single no-data as 0 (D-07/D-08)', () => {
  assert.equal(countSectionBullets(['a', 'b', 'c'], '無資料'), 3);
  assert.equal(countSectionBullets(['a', 'b', 'c', 'd'], '無資料'), 4);
  assert.equal(countSectionBullets([], '無資料'), 0);
  assert.equal(countSectionBullets(null, '無資料'), 0);
  assert.equal(countSectionBullets(undefined, '無資料'), 0);
  assert.equal(countSectionBullets(['無資料'], '無資料'), 0);
  assert.equal(countSectionBullets(['No data'], 'No data'), 0);
  assert.equal(countSectionBullets(['データなし'], 'データなし'), 0);
  // zh-Hans case (07-REVIEWS R1 residual): backend _NO_DATA_TEXT aligned to
  // locale noData '无数据', and the renderer passes that exact label.
  assert.equal(countSectionBullets(['无数据'], '无数据'), 0);
  // Single real bullet with a different label still counts.
  assert.equal(countSectionBullets(['Real point.'], '無資料'), 1);
  // No-data label among several items does not collapse the count.
  assert.equal(countSectionBullets(['無資料', 'Real point.'], '無資料'), 2);
  assert.equal(countSectionBullets('single string', '無資料'), 1);
});

test('escapeHtml neutralizes script and quote payloads in LLM output (D-02)', () => {
  assert.equal(
    escapeHtml('<script>alert(1)</script>'),
    '&lt;script&gt;alert(1)&lt;/script&gt;'
  );
  assert.equal(
    escapeHtml('<img src=x onerror="alert(1)">'),
    '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'
  );
  assert.equal(escapeHtml("a & b 'c'"), 'a &amp; b &#39;c&#39;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml('plain text'), 'plain text');
});

test('sanitizeExternalUrl allows only http/https links (D-02)', () => {
  assert.equal(sanitizeExternalUrl('https://example.com/filing'), 'https://example.com/filing');
  assert.equal(sanitizeExternalUrl('http://example.com/filing'), 'http://example.com/filing');
  assert.equal(sanitizeExternalUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeExternalUrl('data:text/html,<script>'), '');
  assert.equal(sanitizeExternalUrl('file:///etc/passwd'), '');
  assert.equal(sanitizeExternalUrl(''), '');
  assert.equal(sanitizeExternalUrl(null), '');
});

test('formatFundamentalsMetrics extracts the numeric display rows (D-05)', () => {
  const m = formatFundamentalsMetrics({
    trailingPE: 12.345,
    forwardPE: 10,
    trailingEps: 45.2,
    forwardEps: null,
    priceToBook: 2.5,
    bookValue: 320.75,
    source: 'yahoo_crumb',
    isStaleCache: true,
    available: true
  });
  assert.equal(m.trailingPE, 12.345);
  assert.equal(m.forwardPE, 10);
  assert.equal(m.trailingEps, 45.2);
  assert.equal(m.forwardEps, null);
  assert.equal(m.priceToBook, 2.5);
  assert.equal(m.bookValue, 320.75);
  assert.equal(m.source, 'yahoo_crumb');
  assert.equal(m.isStaleCache, true);
  assert.equal(m.available, true);
  assert.equal(m.rows.length, 6);
  const byKey = Object.fromEntries(m.rows.map((r) => [r.key, r]));
  assert.equal(byKey.trailingPE.display, '12.35');
  assert.equal(byKey.forwardEps.display, '--');
  assert.equal(byKey.forwardEps.value, null);

  const empty = formatFundamentalsMetrics(null, 'N/A');
  assert.equal(empty.rows.every((r) => r.value === null), true);
  assert.equal(empty.rows[0].display, 'N/A');
  assert.equal(empty.available, false);
});

test('parseModelListPayload trims, drops invalid, and dedupes preserving provider order', () => {
  const plain = (v) => [...v];
  assert.deepEqual(
    plain(parseModelListPayload({ data: [{ id: ' b ' }, { id: 'a' }, { id: 'b' }, {}] })),
    ['b', 'a']
  );
  assert.deepEqual(plain(parseModelListPayload({ models: ['x', 'x'] })), ['x']);
  assert.deepEqual(plain(parseModelListPayload([' a ', '', 42, null, 'b', 'a'])), ['a', 'b']);
  assert.deepEqual(plain(parseModelListPayload({ data: [{ id: '  ' }, { id: 7 }, ' c '] })), ['c']);
  assert.deepEqual(plain(parseModelListPayload(null)), []);
  assert.deepEqual(plain(parseModelListPayload(undefined)), []);
  assert.deepEqual(plain(parseModelListPayload({})), []);
  assert.deepEqual(plain(parseModelListPayload({ data: 'x' })), []);
  assert.deepEqual(plain(parseModelListPayload('nope')), []);
});

test('resolveModelSelectState selects current model or falls back to placeholder', () => {
  const selected = resolveModelSelectState({ models: ['a', 'b'], currentModel: 'b' });
  assert.equal(selected.showSelect, true);
  assert.deepEqual([...selected.options], ['a', 'b']);
  assert.equal(selected.selectedValue, 'b');

  const placeholder = resolveModelSelectState({ models: ['a'], currentModel: 'zzz' });
  assert.equal(placeholder.showSelect, true);
  assert.deepEqual([...placeholder.options], ['a']);
  assert.equal(placeholder.selectedValue, '');

  const empty = resolveModelSelectState({ models: [], currentModel: 'zzz' });
  assert.equal(empty.showSelect, false);
  assert.deepEqual([...empty.options], []);
  assert.equal(empty.selectedValue, '');

  const missing = resolveModelSelectState(null);
  assert.equal(missing.showSelect, false);
  assert.equal(missing.selectedValue, '');
});

test('model text input remains alongside fetch button and select in source', () => {
  assert.ok(source.includes('id="wfModelInput"'), 'free-text model input must remain');
  assert.ok(source.includes('type="text" class="wf-input mono" id="wfModelInput"'), 'model input stays a text input');
  assert.ok(source.includes('id="wfFetchModelsBtn"'), 'fetch models button must exist');
  assert.ok(source.includes('id="wfModelSelect"'), 'model select must exist');
  assert.ok(source.includes('_onFetchModels'), 'fetch handler must exist');
  assert.ok(source.includes('fetchWatchlistFinancialsModels'), 'fetch handler must call the gateway wrapper');
  // Provider ids are rendered via createElement/textContent only.
  assert.ok(source.includes("document.createElement('option')"), 'options must be created via createElement');
  assert.ok(source.includes('opt.textContent = modelId'), 'option text must use textContent');
  assert.ok(!source.includes('innerHTML = modelId'), 'provider ids must never flow into innerHTML');
  // Fetch is wired only to the button click.
  const fetchCalls = [...source.matchAll(/_onFetchModels\s*\(/g)].length;
  assert.equal(fetchCalls, 1, `expected exactly one _onFetchModels() call site (button), got ${fetchCalls}`);
  // Selecting an option copies only into the model input (never the apiKey input).
  assert.ok(source.includes('els.modelInput.value = picked'), 'select change must copy into model input only');
});

test('model-list i18n keys exist in all four locales with matching placeholders', () => {
  const keys = [
    'fetchModels',
    'modelsLoading',
    'modelsLoaded',
    'modelsEmpty',
    'modelsSelectPlaceholder',
    'modelsAuthFailed',
    'modelsUnavailable',
    'modelsTimeout',
    'modelsFetchFailed'
  ];
  const placeholders = (s) => [...String(s).matchAll(/\{([A-Za-z0-9_.-]+)\}/g)].map((m) => m[1]).sort();
  for (const lang of ['zh-Hant', 'en', 'ja', 'zh-Hans']) {
    const file = path.resolve(__dirname, `../site/public/locales/${lang}.json`);
    const dict = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of keys) {
      assert.ok(
        typeof dict.watchlistFinancials[key] === 'string' && dict.watchlistFinancials[key].length > 0,
        `${lang} watchlistFinancials.${key} must exist`
      );
    }
    assert.deepEqual(placeholders(dict.watchlistFinancials.modelsLoaded), ['count'], `${lang} modelsLoaded placeholders`);
    assert.deepEqual(
      placeholders(dict.watchlistFinancials.modelsFetchFailed),
      ['error', 'statusCode'],
      `${lang} modelsFetchFailed placeholders`
    );
  }
});

test('zero disclaimer strings in any locale watchlistFinancials namespace (D-15)', () => {
  const banned = ['免責', '不構成投資建議', 'not financial advice', '投資助言ではありません', '投資建議'];
  for (const lang of ['zh-Hant', 'en', 'ja', 'zh-Hans']) {
    const file = path.resolve(__dirname, `../site/public/locales/${lang}.json`);
    const dict = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(dict.watchlistFinancials, `${lang} must define watchlistFinancials`);
    assert.ok(dict.watchlist.financialsBtn, `${lang} must define watchlist.financialsBtn`);
    assert.ok(dict.watchlist.financialsAria, `${lang} must define watchlist.financialsAria`);
    assert.ok(Object.keys(dict.watchlistFinancials).length >= 40, `${lang} watchlistFinancials too small`);
    const serialized = JSON.stringify(dict.watchlistFinancials);
    for (const phrase of banned) {
      assert.ok(!serialized.includes(phrase), `${lang} watchlistFinancials must not contain: ${phrase}`);
    }
  }
});

test('source file never prefills the stored apiKey into a DOM value (D-02)', () => {
  // The password input is rendered with an empty value and only ever
  // assigned '' afterwards; no code path writes a stored secret to .value.
  assert.ok(source.includes('id="wfApiKeyInput"'), 'password input must exist');
  assert.ok(source.includes('type="password"'), 'apiKey input must be password-masked');
  assert.ok(source.includes('autocomplete="off"'), 'apiKey input must disable autocomplete');
  const valueAssignments = [...source.matchAll(/apiKeyInput\.value\s*=\s*([^;\n]+)/g)].map((m) => m[1].trim());
  assert.ok(valueAssignments.length >= 1, 'expected explicit apiKey input assignments');
  for (const rhs of valueAssignments) {
    assert.equal(rhs, "''", `apiKey input must only be assigned empty string, got: ${rhs}`);
  }
});

test('source file contains zero disclaimer strings (D-15)', () => {
  for (const phrase of ['免責', '不構成投資建議', 'not financial advice', '投資助言ではありません']) {
    assert.ok(!source.includes(phrase), `watchlist-financials.js must not contain: ${phrase}`);
  }
});

test('formatReverseDcfSummary formats implied CAGR and handles unavailable states', () => {
  const ok = formatReverseDcfSummary({
    available: true,
    reason: null,
    impliedGrowth10y: 0.1426,
    discountRate: 0.095,
    terminalGrowth: 0.025,
    fcfYield: 0.0312,
    fcfMargin: 0.248,
    discountRateSource: 'capm_beta'
  });
  assert.equal(ok.available, true);
  assert.equal(ok.impliedGrowthDisplay, '+14.3%');
  assert.equal(ok.discountRateDisplay, '9.5%');
  assert.equal(ok.terminalGrowthDisplay, '2.5%');
  assert.equal(ok.fcfYieldDisplay, '3.1%');
  assert.equal(ok.fcfMarginDisplay, '24.8%');

  const neg = formatReverseDcfSummary({
    available: false,
    reason: 'non_positive_fcf',
    impliedGrowth10y: null,
    discountRate: 0.095,
    terminalGrowth: 0.025
  }, 'N/A');
  assert.equal(neg.available, false);
  assert.equal(neg.reason, 'non_positive_fcf');
  assert.equal(neg.impliedGrowthDisplay, 'N/A');
  assert.equal(neg.discountRateDisplay, '9.5%');

  const outOfRange = formatReverseDcfSummary({
    available: false,
    reason: 'out_of_range',
    impliedGrowth10y: null,
    discountRate: 0.095,
    terminalGrowth: 0.025
  }, 'N/A');
  assert.equal(outOfRange.available, false);
  assert.equal(outOfRange.reason, 'out_of_range');
  assert.equal(outOfRange.impliedGrowthDisplay, 'N/A');
});

test('data source summary is collapsed by default and action buttons sit below it', () => {
  const fnStart = source.indexOf('_renderReadySummary: function');
  const fnEnd = source.indexOf('_renderReverseDcfCard: function');
  assert.ok(fnStart !== -1 && fnEnd > fnStart, '_renderReadySummary block must exist');
  const body = source.slice(fnStart, fnEnd);

  // Collapsed <details> with no open attribute set
  assert.ok(body.includes("document.createElement('details')"), 'must use native <details> element');
  assert.ok(body.includes('wf-source-details'), 'must style collapsed details container');
  assert.ok(!body.includes('details.open = true'), 'source summary details must stay collapsed by default');
  assert.ok(!body.includes("details.setAttribute('open'"), 'source summary details must not set open attribute');

  // Ordering inside _renderReadySummary: v2 sections -> wf-source-details -> wf-bottom-actions
  const lastSectionIdx = body.indexOf("this._appendCollapsibleSection(box, 'nextQuarterKpis'");
  const detailsAppendIdx = body.indexOf('box.appendChild(details)');
  const actionsAppendIdx = body.indexOf('box.appendChild(actions)');
  const regenIdx = body.indexOf("t('watchlistFinancials.regenerate'");
  assert.ok(lastSectionIdx > 0, 'nextQuarterKpis section must be appended');
  assert.ok(detailsAppendIdx > lastSectionIdx, 'source details must be appended after report sections');
  assert.ok(actionsAppendIdx > detailsAppendIdx, 'bottom actions must be appended below source details');
  assert.ok(regenIdx > detailsAppendIdx && regenIdx < actionsAppendIdx, 'regenerate button must live in bottom actions');
});

test('_renderReadySummary renders v2 sections: expectation expanded, sections 2-4 collapsed details (D-03/D-05/D-06/D-07)', () => {
  const fnStart = source.indexOf('_renderReadySummary: function');
  const fnEnd = source.indexOf('_renderReverseDcfCard: function');
  assert.ok(fnStart !== -1 && fnEnd > fnStart, '_renderReadySummary block must exist');
  const body = source.slice(fnStart, fnEnd);

  // Ordering: marketExpectation -> moatAndCapital -> qualityAndRisks -> nextQuarterKpis
  // -> wf-source-details -> wf-bottom-actions
  const idxMarket = body.indexOf('sections.marketExpectation');
  const idxMoat = body.indexOf("'moatAndCapital'");
  const idxQuality = body.indexOf("'qualityAndRisks'");
  const idxKpi = body.indexOf("'nextQuarterKpis'");
  const idxSource = body.indexOf('wf-source-details');
  const idxActions = body.indexOf('wf-bottom-actions');
  assert.ok(idxMarket > 0, 'marketExpectation must be rendered first');
  assert.ok(idxMoat > idxMarket, 'moatAndCapital must follow marketExpectation');
  assert.ok(idxQuality > idxMoat, 'qualityAndRisks must follow moatAndCapital');
  assert.ok(idxKpi > idxQuality, 'nextQuarterKpis must follow qualityAndRisks');
  assert.ok(idxSource > idxKpi, 'source details must follow the 4 sections');
  assert.ok(idxActions > idxSource, 'bottom actions must follow source details');
  assert.ok(body.includes('_appendExpectationSection'), 'Section 1 must use _appendExpectationSection');
  assert.ok(body.includes('_appendCollapsibleSection'), 'Sections 2-4 must use _appendCollapsibleSection');

  // Section 1 helper: always-expanded assertion-free card (no subjective tier badge).
  const expStart = source.indexOf('_appendExpectationSection: function');
  const expEnd = source.indexOf('_appendCollapsibleSection: function');
  assert.ok(expStart !== -1 && expEnd > expStart, '_appendExpectationSection block must exist');
  const expBody = source.slice(expStart, expEnd);
  assert.ok(expBody.includes('wf-section-card is-expectation'), 'Section 1 card must be is-expectation');
  assert.ok(expBody.includes('wf-section-head-row'), 'Section 1 must render head row');
  assert.ok(!expBody.includes('wf-tier-badge'), 'Section 1 must not render subjective tier badge');
  assert.ok(expBody.includes('wf-conclusion-text'), 'Section 1 must render takeaway text');
  assert.ok(
    expBody.includes('normalizeExpectationSection(raw, unavailableTier)'),
    'Section 1 must normalize via normalizeExpectationSection(raw, unavailableTier)'
  );
  assert.ok(!expBody.includes('raw.tier'), 'Section 1 must never read raw.tier');

  // Sections 2-4 helper: native details, no open attribute, title + (count).
  const colStart = source.indexOf('_appendCollapsibleSection: function');
  const colEnd = source.indexOf('destroy: function');
  assert.ok(colStart !== -1 && colEnd > colStart, '_appendCollapsibleSection block must exist');
  const colBody = source.slice(colStart, colEnd);
  assert.ok(colBody.includes("document.createElement('details')"), 'must use native <details>');
  assert.ok(colBody.includes('wf-section-details'), 'must use wf-section-details class');
  assert.ok(colBody.includes('wf-section-summary'), 'must use wf-section-summary');
  assert.ok(colBody.includes('wf-section-summary-title'), 'must render summary title span');
  assert.ok(colBody.includes('wf-section-count mono'), 'must render count span');
  assert.ok(colBody.includes('wf-section-body'), 'must render body div');
  assert.ok(!colBody.includes('details.open = true'), 'details must never be opened programmatically');
  assert.ok(!colBody.includes("details.setAttribute('open'"), 'details must not set open attribute');
  assert.ok(!colBody.includes('.open = true'), 'no open=true assignment allowed');
  // LLM output strictly via textContent in the collapsible body.
  assert.ok(colBody.includes('li.textContent = itemText'), 'bullets must use textContent');
  assert.ok(!colBody.includes('innerHTML = itemText'), 'bullets must never use innerHTML');
  // R1 residual: explicit localized no-data label passed to countSectionBullets.
  assert.ok(
    colBody.includes("var noDataLabel = t('watchlistFinancials.noData', undefined, '無資料');"),
    'noDataLabel must be defined explicitly via t(watchlistFinancials.noData)'
  );
  assert.ok(
    colBody.includes('countSectionBullets(value, noDataLabel)'),
    'count must come from countSectionBullets(value, noDataLabel)'
  );

  // Reverse DCF card: all three unavailable reasons handled distinctly.
  const rdcfStart = source.indexOf('_renderReverseDcfCard: function');
  const rdcfEnd = source.indexOf('_appendExpectationSection: function');
  assert.ok(rdcfStart !== -1 && rdcfEnd > rdcfStart, '_renderReverseDcfCard block must exist');
  const rdcfBody = source.slice(rdcfStart, rdcfEnd);
  assert.ok(rdcfBody.includes("rdcf.reason === 'non_positive_fcf'"), 'non_positive_fcf branch required');
  assert.ok(rdcfBody.includes("rdcf.reason === 'out_of_range'"), 'out_of_range branch required');
  assert.ok(
    rdcfBody.includes("'watchlistFinancials.reverseDcfUnavailableOutOfRange'"),
    'out_of_range must use reverseDcfUnavailableOutOfRange key'
  );
  assert.ok(rdcfBody.includes('reverseDcfUnavailableMissing'), 'missing_inputs fallback required');
});

test('legacy section renderer is deleted and legacy keys absent from JS source (R3)', () => {
  assert.ok(!source.includes('_appendSection'), '_appendSection must no longer exist in watchlist-financials.js');
  const legacyLiterals = [
    'section_conclusion',
    'section_bullPoints',
    'section_bearRisks',
    'section_recentChanges',
    'section_watchItems'
  ];
  for (const lit of legacyLiterals) {
    assert.ok(!source.includes(lit), `watchlist-financials.js must not contain legacy key literal: ${lit}`);
  }
});

test('Phase 7 CSS is polarity-safe: tier badge and collapsible sections use no --up/--down (D-03)', () => {
  const cssPath = path.resolve(__dirname, '../site/public/styles.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  const ruleBlock = (selector) => {
    const start = css.indexOf(selector);
    assert.ok(start !== -1, `${selector} rule must exist in styles.css`);
    const open = css.indexOf('{', start);
    const close = css.indexOf('}', open);
    assert.ok(open !== -1 && close > open, `${selector} rule block must close`);
    return css.slice(open, close + 1);
  };
  const selectors = [
    '.wf-section-card.is-expectation',
    '.wf-tier-badge.is-high',
    '.wf-tier-badge.is-moderate',
    '.wf-tier-badge.is-low',
    '.wf-tier-badge.is-unavailable',
    '.wf-section-details',
    '.wf-section-details.is-moat',
    '.wf-section-details.is-risk',
    '.wf-section-details.is-kpi',
    '.wf-section-summary',
    '.wf-section-summary-title::before',
    '.wf-section-count',
    '.wf-section-body'
  ];
  for (const sel of selectors) {
    const block = ruleBlock(sel);
    assert.ok(!block.includes('--up'), `${sel} must not reference --up`);
    assert.ok(!block.includes('--down'), `${sel} must not reference --down`);
  }
  // Chevron lives on the title span, mirroring .wf-source-summary-title.
  const chevronOpen = ".wf-section-details[open] .wf-section-summary-title::before";
  const chevronBlock = ruleBlock(chevronOpen);
  assert.ok(chevronBlock.includes('rotate(90deg)'), 'open section chevron must rotate 90deg');
  assert.ok(!chevronBlock.includes('--up') && !chevronBlock.includes('--down'), 'chevron must be polarity-safe');
  // Expected polarity-safe tokens are actually used.
  assert.ok(ruleBlock('.wf-tier-badge.is-high').includes('--status-amber-text'));
  assert.ok(ruleBlock('.wf-tier-badge.is-moderate').includes('--accent'));
  assert.ok(ruleBlock('.wf-tier-badge.is-low').includes('--status-green-text'));
  assert.ok(ruleBlock('.wf-tier-badge.is-unavailable').includes('--text-secondary'));
  assert.ok(ruleBlock('.wf-section-details.is-moat').includes('--status-green'));
  assert.ok(ruleBlock('.wf-section-details.is-risk').includes('--status-red'));
  assert.ok(ruleBlock('.wf-section-details.is-kpi').includes('--accent-2'));
});

test('JS-referenced Phase 7 i18n keys exist in all four locales (R2 cross-check)', () => {
  // extract-i18n --check only verifies cross-locale parity; this test is the
  // JS <-> locale gate: every statically referenced key must exist.
  const referenced = [
    ...Object.values(WF.SECTION_LABEL_KEYS),
    ...Object.values(WF.TIER_LABEL_KEYS),
    'watchlistFinancials.reverseDcfUnavailableOutOfRange',
    'watchlistFinancials.expectationModelTitle',
    'watchlistFinancials.expectationSliderGrowth',
    'watchlistFinancials.expectationSliderExitPe'
  ];
  assert.ok(referenced.length >= 9, 'expected at least 9 referenced i18n keys');
  for (const fullKey of referenced) {
    assert.ok(fullKey.startsWith('watchlistFinancials.'), `referenced key must be namespaced: ${fullKey}`);
    assert.ok(source.includes(fullKey), `watchlist-financials.js must statically reference: ${fullKey}`);
  }
  for (const lang of ['zh-Hant', 'en', 'ja', 'zh-Hans']) {
    const file = path.resolve(__dirname, `../site/public/locales/${lang}.json`);
    const dict = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const fullKey of referenced) {
      const subKey = fullKey.slice('watchlistFinancials.'.length);
      assert.ok(
        typeof dict.watchlistFinancials[subKey] === 'string' && dict.watchlistFinancials[subKey].length > 0,
        `${lang} watchlistFinancials.${subKey} must exist and be non-empty`
      );
    }
  }
});

test('Reverse DCF, 5Y expectation model, and source-summary i18n keys exist in all four locales', () => {
  const keys = [
    'sourceSummaryToggle',
    'numbersOnlyTag',
    'reverseDcfTitle',
    'reverseDcfImpliedCagr',
    'reverseDcfDiscountRate',
    'reverseDcfTerminalGrowth',
    'reverseDcfFcfYield',
    'reverseDcfFcfMargin',
    'reverseDcfUnavailableNegative',
    'reverseDcfUnavailableMissing',
    'reverseDcfUnavailableOutOfRange',
    'section_marketExpectation',
    'section_moatAndCapital',
    'section_qualityAndRisks',
    'section_nextQuarterKpis',
    'tier_neutral',
    'tier_unavailable',
    'expectationModelTitle',
    'expectationReset',
    'expectationUnavailable',
    'expectationCapexNote',
    'expectationSliderGrowth',
    'expectationSliderExitPe',
    'expectationColScenario',
    'expectationColGrowth',
    'expectationColExitPe',
    'expectationColTarget',
    'expectationColIrr',
    'expectationBear',
    'expectationBase',
    'expectationBull',
    'expectationPricedInZero',
    'expectationPricedInYears',
    'expectationPricedInZeroGrowth',
    'expectationModeCustom',
    'expectationModeAuto',
    'expectationRegimeLabel',
    'expectationRegimeAutoTag',
    'expectationNonUsTag',
    'expectationRegime_compounder',
    'expectationRegime_cyclical',
    'expectationRegime_financial',
    'expectationRegime_turnaround',
    'expectationRegime_ps',
    'expectationSliderRevGrowth',
    'expectationSliderExitPs',
    'expectationColExitPs'
  ];
  const legacyKeys = [
    'section_conclusion',
    'section_bullPoints',
    'section_bearRisks',
    'section_recentChanges',
    'section_watchItems',
    'tier_high',
    'tier_moderate',
    'tier_low'
  ];
  for (const lang of ['zh-Hant', 'en', 'ja', 'zh-Hans']) {
    const file = path.resolve(__dirname, `../site/public/locales/${lang}.json`);
    const dict = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of keys) {
      assert.ok(
        typeof dict.watchlistFinancials[key] === 'string' && dict.watchlistFinancials[key].length > 0,
        `${lang} watchlistFinancials.${key} must exist`
      );
    }
    for (const key of legacyKeys) {
      assert.equal(dict.watchlistFinancials[key], undefined, `${lang} legacy key must be removed: ${key}`);
    }
  }
});

test('computeExpectationModel maintains strict monotonicity and zero P/E-anchoring cliff', () => {
  for (const field of ['earningsGrowth1y', 'revenueGrowth', 'fwdEps']) {
    let prevG = null;
    for (let pct = -30; pct <= 150; pct += 1) {
      const gVal = pct / 100;
      const f = {
        trailingPE: 20.0,
        trailingEps: 10.0,
        sector: 'Technology',
        returnOnEquity: 0.25,
        payoutRatio: 0.20,
        beta: 1.1
      };
      if (field === 'fwdEps') {
        f.forwardEps = 10.0 * (1 + gVal);
      } else {
        f[field] = gVal;
      }
      const m = WF.computeExpectationModel(f);
      if (prevG !== null) {
        assert.ok(m.autoBaseGrowth >= prevG, `Non-monotonic on ${field} at ${pct}%: ${prevG} -> ${m.autoBaseGrowth}`);
        assert.ok(m.autoBaseGrowth - prevG < 0.006, `Cliff on ${field} at ${pct}%: ${prevG} -> ${m.autoBaseGrowth}`);
      }
      prevG = m.autoBaseGrowth;
    }
  }

  const fairExitPes = new Set();
  for (const pe of [10, 18, 30, 44.9, 45.1, 70, 100]) {
    const m = WF.computeExpectationModel({
      trailingPE: pe,
      forwardPE: pe,
      trailingEps: 5.0,
      forwardEps: 5.6,
      revenueGrowth: 0.12,
      earningsGrowth1y: 0.12,
      returnOnEquity: 0.35,
      payoutRatio: 0.30,
      beta: 0.85,
      sector: 'Consumer Defensive'
    });
    fairExitPes.add(m.fairExitPE);
    assert.ok(m.autoExitPE <= pe, `autoExitPE ${m.autoExitPE} > currentPE ${pe}`);
    assert.ok(m.multipleContribution <= 0, `multipleContribution ${m.multipleContribution} > 0`);
  }
  assert.equal(fairExitPes.size, 1);
});

test('computeExpectationModel removes blanket 0.9x non-US discount and matches Python parity across 12 review stocks', () => {
  const baseTsmc = {
    trailingPE: 20.0,
    forwardPE: 14.0,
    trailingEps: 100.0,
    forwardEps: 140.0,
    revenueGrowth: 0.40,
    earningsGrowth1y: 0.35,
    returnOnEquity: 0.40,
    payoutRatio: 0.25,
    grossMargins: 0.57,
    profitMargins: 0.45,
    sector: 'Technology',
    industry: 'Semiconductors'
  };
  const adr = WF.computeExpectationModel({ ...baseTsmc, symbol: 'TSM', quoteCurrency: 'USD', financialCurrency: 'TWD' });
  const tw = WF.computeExpectationModel({ ...baseTsmc, symbol: '2330.TW', quoteCurrency: 'TWD', financialCurrency: 'TWD' });
  assert.equal(adr.nonUsDiscount, false);
  assert.equal(tw.nonUsDiscount, false);
  assert.equal(adr.autoBaseGrowth, tw.autoBaseGrowth);
  assert.equal(adr.fairExitPE, tw.fairExitPE);

  const sparse = WF.computeExpectationModel({ trailingPE: 18.0 });
  assert.equal(sparse.available, true);
  assert.equal(sparse.regime, 'compounder');
  assert.equal(sparse.nonUsDiscount, false);
  assert.equal(sparse.autoBaseGrowth, 0.075);

  const reviewCases = [
    { name: 'MU', f: { symbol: 'MU', quoteCurrency: 'USD', sector: 'Technology', industry: 'Semiconductors', trailingPE: 10.2, forwardPE: 4.3, trailingEps: 74.33, forwardEps: 176.0, revenueGrowth: 2.56, earningsGrowth0y: 1.32, earningsGrowth1y: 0.16, grossMargins: 0.86, profitMargins: 0.638, returnOnEquity: 0.88, payoutRatio: 0.007, marketCap: 760e9, totalRevenue: 133.2e9, totalDebt: 5.2e9, totalCash: 43.4e9, freeCashflow: 35e9 } },
    { name: 'RIVN', f: { symbol: 'RIVN', quoteCurrency: 'USD', sector: 'Consumer Cyclical', industry: 'Auto Manufacturers', trailingPE: null, forwardPE: null, revenueGrowth: 0.27, grossMargins: 0.0917, operatingMargins: -0.42, profitMargins: -0.458, marketCap: 17.5e9, totalRevenue: 6.48e9, totalDebt: 5.0e9, totalCash: 5.2e9, freeCashflow: -4.19e9 }, ov: { dilution: 0.09 } },
    { name: '8306.T', f: { symbol: '8306.T', quoteCurrency: 'JPY', sector: 'Financial Services', industry: 'Banks - Diversified', trailingPE: 12.5, forwardPE: 11.8, revenueGrowth: 0.12, earningsGrowth1y: 0.08, returnOnEquity: 0.113, payoutRatio: 0.408, dividendYield: 0.0327, marketCap: 22e12 } },
    { name: 'SNAP', f: { symbol: 'SNAP', quoteCurrency: 'USD', sector: 'Communication Services', industry: 'Internet Content', trailingPE: null, forwardPE: 6.9, revenueGrowth: 0.11, grossMargins: 0.53, operatingMargins: 0.0015, profitMargins: -0.023, marketCap: 9.2e9, totalRevenue: 6.57e9, totalDebt: 3.6e9, totalCash: 2.1e9, freeCashflow: 0.2e9 } },
    { name: 'ORCL', f: { symbol: 'ORCL', quoteCurrency: 'USD', sector: 'Technology', industry: 'Software - Infrastructure', trailingPE: 15.2, forwardPE: 12.5, trailingEps: 6.38, forwardEps: 7.8, revenueGrowth: 0.16, earningsGrowth1y: 0.18, grossMargins: 0.64, profitMargins: 0.24, returnOnEquity: 0.41, dividendYield: 0.0206, marketCap: 303e9, totalRevenue: 65e9, totalDebt: 169.1e9, totalCash: 37.1e9, freeCashflow: -28.7e9 } },
    { name: 'NVDA', f: { symbol: 'NVDA', quoteCurrency: 'USD', sector: 'Technology', industry: 'Semiconductors', trailingPE: 13.7, forwardPE: 9.5, trailingEps: 9.31, forwardEps: 13.4, revenueGrowth: 1.03, earningsGrowth0y: 1.02, earningsGrowth1y: 0.45, grossMargins: 0.749, profitMargins: 0.55, returnOnEquity: 1.17, dividendYield: 0.0078, marketCap: 3070e9, totalRevenue: 200e9, totalDebt: 10e9, totalCash: 45e9, freeCashflow: 100e9 } },
    { name: '2330.TW', f: { symbol: '2330.TW', quoteCurrency: 'TWD', sector: 'Technology', industry: 'Semiconductors', trailingPE: 20.6, forwardPE: 15.5, trailingEps: 97.5, forwardEps: 130.0, revenueGrowth: 0.509, earningsGrowth1y: 0.28, grossMargins: 0.57, profitMargins: 0.45, returnOnEquity: 0.35, dividendYield: 0.0132, marketCap: 52e12, totalRevenue: 4.92e12, totalDebt: 1.0e12, totalCash: 2.1e12, freeCashflow: 1.04e12 } },
    { name: 'RKLB', f: { symbol: 'RKLB', quoteCurrency: 'USD', sector: 'Industrials', industry: 'Aerospace & Defense', trailingPE: null, forwardPE: 780.1, revenueGrowth: 0.73, grossMargins: 0.31, operatingMargins: -0.25, profitMargins: -0.28, marketCap: 38.5e9, totalRevenue: 0.97e9, totalDebt: 0.4e9, totalCash: 4.85e9, freeCashflow: -0.15e9 } },
    { name: 'TSLA', f: { symbol: 'TSLA', quoteCurrency: 'USD', sector: 'Consumer Cyclical', industry: 'Auto Manufacturers', trailingPE: 383.7, forwardPE: 164.2, trailingEps: 1.05, forwardEps: 2.45, revenueGrowth: 0.15, earningsGrowth1y: 0.25, grossMargins: 0.182, operatingMargins: 0.055, profitMargins: 0.0347, returnOnEquity: 0.06, marketCap: 1300e9, totalRevenue: 97.7e9, totalDebt: 12e9, totalCash: 45.4e9, freeCashflow: 4.5e9 } },
    { name: 'SNOW', f: { symbol: 'SNOW', quoteCurrency: 'USD', sector: 'Technology', industry: 'Software', trailingPE: null, forwardPE: 84.1, revenueGrowth: 0.36, grossMargins: 0.68, operatingMargins: -0.18, profitMargins: -0.172, marketCap: 98e9, totalRevenue: 6.0e9, totalDebt: 2.3e9, totalCash: 4.6e9, freeCashflow: 1.38e9 }, ov: { dilution: 0.0385 } },
    { name: 'INTC', f: { symbol: 'INTC', quoteCurrency: 'USD', sector: 'Technology', industry: 'Semiconductors', trailingPE: null, forwardPE: 30.5, forwardEps: 1.79, revenueGrowth: 0.209, earningsGrowth0y: 2.54, earningsGrowth1y: 0.206, grossMargins: 0.38, operatingMargins: 0.153, profitMargins: -0.201, returnOnEquity: -0.096, marketCap: 290.5e9, totalRevenue: 55e9, totalDebt: 50.1e9, totalCash: 54.0e9, freeCashflow: -2.0e9 } },
    { name: 'PLTR_PE', f: { symbol: 'PLTR', quoteCurrency: 'USD', sector: 'Technology', industry: 'Software - Infrastructure', trailingPE: 124.0, forwardPE: 70.1, trailingEps: 1.45, forwardEps: 2.57, revenueGrowth: 0.96, earningsGrowth0y: 1.28, earningsGrowth1y: 0.50, grossMargins: 0.847, profitMargins: 0.503, returnOnEquity: 0.409, marketCap: 433e9, totalRevenue: 7.28e9, totalDebt: 0.22e9, totalCash: 10.6e9, freeCashflow: 3.2e9 } },
    { name: 'PLTR_PS', f: { symbol: 'PLTR', quoteCurrency: 'USD', sector: 'Technology', industry: 'Software - Infrastructure', trailingPE: 124.0, forwardPE: 70.1, trailingEps: 1.45, forwardEps: 2.57, revenueGrowth: 0.96, earningsGrowth0y: 1.28, earningsGrowth1y: 0.50, grossMargins: 0.847, profitMargins: 0.503, returnOnEquity: 0.409, marketCap: 433e9, totalRevenue: 7.28e9, totalDebt: 0.22e9, totalCash: 10.6e9, freeCashflow: 3.2e9 }, ov: { regime: 'ps' } }
  ];

  const pyScript = [
    'import json, sys, watchlist_financials as wf',
    'items = json.loads(sys.stdin.read())',
    'print(json.dumps([wf.compute_expectation_model(x["f"], overrides=x.get("ov")) for x in items]))'
  ].join('\n');
  const pyOut = JSON.parse(execFileSync('python', ['-c', pyScript], {
    cwd: path.resolve(__dirname, '..'),
    input: JSON.stringify(reviewCases),
    encoding: 'utf8'
  }));

  reviewCases.forEach((item, idx) => {
    const jsModel = WF.computeExpectationModel(item.f, null, item.ov || null);
    const pyModel = pyOut[idx];
    assert.equal(jsModel.regime, pyModel.regime, `${item.name} regime parity`);
    assert.equal(jsModel.valuationBasis, pyModel.valuationBasis, `${item.name} valuationBasis parity`);
    assert.equal(jsModel.nonUsDiscount, false, `${item.name} nonUsDiscount disabled`);
    assert.deepEqual([...(jsModel.warningFlags || [])], pyModel.warningFlags, `${item.name} warningFlags parity`);
    assert.ok(Math.abs(jsModel.autoBaseGrowth - pyModel.autoBaseGrowth) <= 1e-4, `${item.name} growth parity`);
    assert.ok(Math.abs(jsModel.fairExitPE - pyModel.fairExitPE) <= 0.1, `${item.name} fairExitPE parity`);
    assert.ok(Math.abs(jsModel.autoExitPE - pyModel.autoExitPE) <= 0.1, `${item.name} exitPE parity`);
    assert.ok(Math.abs(jsModel.steadyNetMargin - pyModel.steadyNetMargin) <= 1e-4, `${item.name} steadyNetMargin parity`);
    assert.ok(Math.abs(jsModel.dividendYield - pyModel.dividendYield) <= 1e-4, `${item.name} dividendYield parity`);
    assert.ok(Math.abs(jsModel.requiredGrowth10pct - pyModel.requiredGrowth10pct) <= 1e-4, `${item.name} reqGrowth10 parity`);
    assert.ok(Math.abs((jsModel.yearsPricedIn ?? -1) - (pyModel.yearsPricedIn ?? -1)) <= 0.02, `${item.name} yearsPricedIn parity`);
    assert.ok(Math.abs(jsModel.scenarios.base.impliedIrr5y - pyModel.scenarios.base.impliedIrr5y) <= 1e-4, `${item.name} IRR parity`);
    assert.ok(jsModel.multipleContribution <= 0, `${item.name} zero multiple expansion`);
  });
});

test('v2 expectation hero, dilution slider, warnings, and large-font CSS invariants hold', () => {
  assert.ok(source.includes('expectationSliderDilution'), 'dilution slider i18n key must be wired');
  assert.ok(source.includes('expectationHeroEpsBar'), '1A EPS hero i18n key must be wired');
  assert.ok(source.includes('expectationHeroRevBar'), '1A Rev hero i18n key must be wired');
  assert.ok(!source.includes('expectationNonUsTag'), 'legacy 0.9x non-US badge must not be rendered');

  const cssPath = path.resolve(__dirname, '../site/public/styles.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  const largeExpLines = css.split('\n').filter((l) => l.includes('[data-fontsize="large"]') && l.includes('.wf-exp-'));
  assert.ok(largeExpLines.length >= 5, 'expected large-font rules for wf-exp-*');
  for (const line of largeExpLines) {
    assert.ok(!line.includes('color'), `large-font rule must not override color: ${line}`);
    assert.ok(!line.includes('background'), `large-font rule must not override background: ${line}`);
    assert.ok(!line.includes('border-color'), `large-font rule must not override border-color: ${line}`);
  }

  // Verify placeholder parity across all 4 locales for new v2 keys.
  const newKeysWithVars = {
    expectationHeroEpsBar: ['growth', 'scale'],
    expectationHeroRevBar: ['growth', 'scale'],
    expectationActualRevGrowth: ['growth'],
    expectationActualEpsGrowth: ['growth'],
    expectationImpliedMcap5y: ['mcap'],
    expectationMetaDiv: ['yield'],
    expectationMetaSteadyMargin: ['margin', 'pe'],
    expectationWarnPeakCycleNorm: ['pe'],
    expectationWarnHighLeverage: ['ratio']
  };
  const extraPlainKeys = [
    'expectationSliderDilution',
    'expectationPricedInUnrecoverable',
    'expectationWarnPeakCycle',
    'expectationWarnNonGaapTrap',
    'expectationWarnThinMargin',
    'expectationWarnNegFcf'
  ];
  const ph = (str) => [...String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
  for (const lang of ['zh-Hant', 'en', 'ja', 'zh-Hans']) {
    const file = path.resolve(__dirname, `../site/public/locales/${lang}.json`);
    const dict = JSON.parse(fs.readFileSync(file, 'utf8')).watchlistFinancials;
    for (const [k, vars] of Object.entries(newKeysWithVars)) {
      assert.equal(typeof dict[k], 'string', `${lang} missing ${k}`);
      assert.deepEqual(ph(dict[k]), [...vars].sort(), `${lang} ${k} placeholder parity`);
    }
    for (const k of extraPlainKeys) {
      assert.ok(typeof dict[k] === 'string' && dict[k].length > 0, `${lang} missing ${k}`);
    }
  }
});

test('computeExpectationModel supports regime override with live recalculation and autoRegime tracking', () => {
  const mu = {
    symbol: 'MU',
    quoteCurrency: 'USD',
    sector: 'Technology',
    industry: 'Semiconductors',
    trailingPE: 10.2,
    forwardPE: 3.7,
    trailingEps: 74.33,
    forwardEps: 203.59,
    revenueGrowth: 3.79,
    earningsGrowth0y: 1.32,
    earningsGrowth1y: 0.163,
    returnOnEquity: 0.883,
    payoutRatio: 0.007,
    profitMargins: 0.638,
    grossMargins: 0.86,
    totalDebt: 5.2e9,
    totalCash: 43.4e9,
    marketCap: 858.9e9
  };
  const autoMu = WF.computeExpectationModel(mu);
  assert.equal(autoMu.autoRegime, 'cyclical');
  assert.equal(autoMu.regime, 'cyclical');
  assert.equal(autoMu.isPeakCycle, true);
  assert.equal(autoMu.isCustom, false);
  assert.ok(autoMu.autoBaseGrowth <= 0.05);
  assert.ok(autoMu.multipleContribution <= 0);

  const compMu = WF.computeExpectationModel(mu, null, { regime: 'compounder' });
  assert.equal(compMu.autoRegime, 'cyclical');
  assert.equal(compMu.regime, 'compounder');
  assert.equal(compMu.isCustom, true);
  assert.ok(compMu.autoBaseGrowth > autoMu.autoBaseGrowth);
  assert.ok(compMu.fairExitPE > autoMu.fairExitPE);
  assert.ok(compMu.multipleContribution <= 0);
});

test('computeExpectationModel supports P/S fallback for loss-making stocks, momentum override, and Py parity', () => {
  const lossMaker = {
    symbol: 'LOSS',
    quoteCurrency: 'USD',
    currentPrice: 50.0,
    trailingPE: null,
    forwardPE: null,
    marketCap: 20e9,
    totalRevenue: 2e9,
    revenueGrowth: 0.35,
    grossMargins: 0.72,
    totalDebt: 5e8,
    totalCash: 3e9
  };
  const psAuto = WF.computeExpectationModel(lossMaker);
  assert.equal(psAuto.available, true);
  assert.equal(psAuto.valuationBasis, 'ps');
  assert.equal(psAuto.peBasis, 'ps');
  assert.equal(psAuto.autoRegime, 'ps');
  assert.equal(psAuto.regime, 'ps');
  assert.equal(psAuto.isCustom, false);
  assert.equal(psAuto.currentPE, 8.75);
  assert.equal(psAuto.sliderBounds.exitPeMin, 0.3);
  assert.equal(psAuto.sliderBounds.exitPeMax, 25.0);
  assert.equal(psAuto.sliderBounds.exitPeStep, 0.1);

  const pltr = {
    symbol: 'PLTR',
    quoteCurrency: 'USD',
    sector: 'Technology',
    industry: 'Software - Infrastructure',
    currentPrice: 180.0,
    trailingPE: 124.0,
    forwardPE: 70.1,
    trailingEps: 1.45,
    forwardEps: 2.57,
    revenueGrowth: 0.959,
    earningsGrowth0y: 1.28,
    earningsGrowth1y: 0.504,
    returnOnEquity: 0.409,
    payoutRatio: 0.0,
    profitMargins: 0.503,
    grossMargins: 0.847,
    totalDebt: 2.25e8,
    totalCash: 1.06e10,
    marketCap: 4.33e11,
    totalRevenue: 7.28e9
  };
  const pltrPs = WF.computeExpectationModel(pltr, null, { regime: 'ps' });
  assert.equal(pltrPs.available, true);
  assert.equal(pltrPs.valuationBasis, 'ps');
  assert.equal(pltrPs.autoRegime, 'compounder');
  assert.equal(pltrPs.regime, 'ps');
  assert.equal(pltrPs.isCustom, true);

  const pyScript = [
    'import json, sys, watchlist_financials as wf',
    'loss, pltr = json.loads(sys.stdin.read())',
    'print(json.dumps([wf.compute_expectation_model(loss), wf.compute_expectation_model(pltr, overrides={"regime": "ps"})]))'
  ].join('\n');
  const [pyLoss, pyPltrPs] = JSON.parse(execFileSync('python', ['-c', pyScript], {
    cwd: path.resolve(__dirname, '..'),
    input: JSON.stringify([lossMaker, pltr]),
    encoding: 'utf8'
  }));
  assert.equal(psAuto.autoBaseGrowth, pyLoss.autoBaseGrowth);
  assert.equal(psAuto.autoExitPE, pyLoss.autoExitPE);
  assert.equal(pltrPs.autoBaseGrowth, pyPltrPs.autoBaseGrowth);
  assert.equal(pltrPs.autoExitPE, pyPltrPs.autoExitPE);
});
