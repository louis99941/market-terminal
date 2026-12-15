import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const enginePath = path.join(root, 'site/public/portfolio-engine.js');
const engineSource = fs.readFileSync(enginePath, 'utf8');
const sandbox = { console, Date, URL, Map, Set, Array, Number, String, Boolean, Object, JSON, RegExp, Error };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(engineSource, sandbox, { filename: enginePath });
const E = sandbox.PortfolioEngine;
assert.ok(E, 'PortfolioEngine export must exist');

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function readSource(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

const uiSource = readSource('site/public/portfolio-ui.js');
const dataSource = readSource('site/public/data.js');
const wfSource = readSource('site/public/watchlist-financials.js');
const cssSource = readSource('site/public/styles.css');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing start marker ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `missing end marker ${endMarker}`);
  return source.slice(start, end);
}

const gatekeeperSlice = sliceBetween(uiSource, 'function renderGatekeeperTabHtml', 'function render()');

test('engine verdicts and lamp mapping (D-03/D-14)', () => {
  assert.deepEqual(plain(E.GATEKEEPER_VERDICTS), ['aligned', 'minor_deviation', 'severe_flaw']);
  assert.equal(E.normalizeGatekeeperVerdict('aligned'), 'aligned');
  assert.equal(E.normalizeGatekeeperVerdict(' ALIGNED '), 'aligned');
  assert.equal(E.normalizeGatekeeperVerdict('minor_deviation'), 'minor_deviation');
  assert.equal(E.normalizeGatekeeperVerdict('severe_flaw'), 'severe_flaw');
  for (const bad of ['', null, undefined, 'ok', 123]) {
    assert.equal(E.normalizeGatekeeperVerdict(bad), 'minor_deviation', String(bad));
  }
  assert.equal(E.verdictLampClass('aligned'), 'is-aligned');
  assert.equal(E.verdictLampClass('minor_deviation'), 'is-minor_deviation');
  assert.equal(E.verdictLampClass('severe_flaw'), 'is-severe_flaw');
  assert.equal(E.verdictLampClass('unknown'), 'is-minor_deviation');
  assert.equal(E.verdictLabelKey('aligned'), 'portfolio.gkVerdictAligned');
  assert.equal(E.verdictLabelKey('minor_deviation'), 'portfolio.gkVerdictMinor');
  assert.equal(E.verdictLabelKey('severe_flaw'), 'portfolio.gkVerdictSevere');
});

test('engine report normalization (D-03/D-14)', () => {
  const fallback = E.normalizeGatekeeperReport(null);
  assert.equal(fallback.verdict, 'minor_deviation');
  assert.deepEqual(plain(fallback.missingDataNotes), []);
  assert.deepEqual(plain(fallback.disciplineAndFlaws), []);
  assert.deepEqual(plain(fallback.financialsVsThesisGap), []);
  assert.deepEqual(plain(fallback.missingThesisFlags), {
    missingPortfolioGoal: false,
    missingTradeReasons: false,
    missingHoldingThesis: false,
    missingInvalidationCondition: false,
    hasAnyMissing: false,
  });

  const bullets = Array.from({ length: 25 }, (_, i) => (i % 5 === 0 ? 123 : i % 5 === 1 ? '   ' : `  bullet-${i}  `));
  const report = E.normalizeGatekeeperReport({
    verdict: 'SEVERE_FLAW',
    verdictSummary: '  摘要  ',
    disciplineAndFlaws: bullets,
    financialsVsThesisGap: [' gap '],
    missingDataNotes: 'not-an-array',
    missingThesisFlags: { missingHoldingThesis: true },
    cached: true,
    fiscalPeriod: ' 2026Q3 ',
    quantglassUsed: true,
    isClosedPosition: false,
    market: ' tw ',
    symbol: ' 2330 ',
  });
  assert.equal(report.verdict, 'severe_flaw');
  assert.equal(report.verdictSummary, '摘要');
  assert.ok(report.disciplineAndFlaws.length <= 20);
  assert.ok(report.disciplineAndFlaws.every((x) => typeof x === 'string' && x === x.trim() && x.length > 0));
  assert.deepEqual(plain(report.missingDataNotes), []);
  assert.equal(report.missingThesisFlags.missingHoldingThesis, true);
  assert.equal(report.market, 'TW');
  assert.equal(report.symbol, '2330');
});

test('engine instrument list with closed positions (D-08)', () => {
  const list = E.buildGatekeeperInstrumentList(
    {
      holdings: [
        { market: 'TW', symbol: '2330', name: '台積電', quantity: 1000 },
        { market: 'US', symbol: 'NVDA', name: 'NVIDIA', quantity: 0 },
      ],
    },
    [
      { market: 'TW', symbol: '2330', name: '台積電' },
      { market: 'JP', symbol: '7203', name: 'Toyota' },
      { market: 'US', symbol: 'NVDA', name: 'NVIDIA' },
    ],
  );
  assert.deepEqual(plain(list.map((it) => it.key)), ['TW:2330', 'US:NVDA', 'JP:7203']);
  assert.deepEqual(plain(list.map((it) => it.closed)), [false, true, true]);
  assert.equal(new Set(list.map((it) => it.key)).size, list.length);
});

test('engine focus transaction filter copies and sorts (D-06)', () => {
  const rows = [
    { id: 'a', market: 'TW', symbol: '2330', date: '2026-12-10', createdAt: '2026-12-10T01:00:00Z' },
    { id: 'b', market: 'TW', symbol: '2330', date: '2026-12-12', createdAt: '2026-12-12T01:00:00Z' },
    { id: 'c', market: 'TW', symbol: '2330', date: '2026-12-12', createdAt: '2026-12-12T02:00:00Z' },
    { id: 'd', market: 'US', symbol: 'NVDA', date: '2026-12-12', createdAt: '2026-12-12T03:00:00Z' },
    { id: 'e', market: 'TW', symbol: '6488', date: '2026-12-12', createdAt: '2026-12-12T04:00:00Z' },
  ];
  const filtered = E.filterGatekeeperTransactions(rows, 'TW', '2330');
  assert.deepEqual(plain(filtered.map((r) => r.id)), ['c', 'b', 'a']);
  filtered[0].id = 'mutated';
  assert.equal(rows[2].id, 'c');
});

test('tab order and gatekeeper render contract (D-13/D-14)', () => {
  const order = ['overview', 'transactions', 'snapshots', 'gatekeeper']
    .map((name) => uiSource.indexOf(`data-pf-tab="${name}"`));
  assert.ok(order.every((idx) => idx >= 0));
  assert.ok(order[0] < order[1] && order[1] < order[2] && order[2] < order[3]);
  for (const id of ['pfGkGoalForm', 'pfGkSymbolSelect', 'pfGkFocusTxSelect', 'pfGkRunBtn', 'pfGkRerunBtn', 'pfGkMetaBar', 'pfGkDisciplineList', 'pfGkFinancialsList']) {
    assert.ok(gatekeeperSlice.includes(`id="${id}"`), id);
  }
  assert.ok(!gatekeeperSlice.includes('pfGkLamp'));
  assert.ok(!gatekeeperSlice.includes('pfGkVerdictSummary'));
  assert.ok(!gatekeeperSlice.includes('<details'));
  assert.ok(!/免責|免责|disclaimer|不構成投資建議/i.test(gatekeeperSlice));
});

test('XSS escaping contract in gatekeeper render (D-14)', () => {
  assert.ok(gatekeeperSlice.includes('${escapeHtml(bullet)}'));
  assert.ok(gatekeeperSlice.includes('escapeHtml(metaText)'));
  assert.ok(!gatekeeperSlice.includes('${bullet}'));
});

test('holding form hides when not editing and removes overview thesis fields', () => {
  assert.ok(!uiSource.includes('pfHoldThesis'));
  assert.ok(!uiSource.includes('pfHoldInvalidation'));
  const formIdx = uiSource.indexOf('id="pfHoldingForm"');
  assert.ok(formIdx >= 0);
  const beforeForm = uiSource.slice(Math.max(0, formIdx - 120), formIdx);
  assert.ok(/editingHolding\s*\?/.test(beforeForm), 'pfHoldingForm should render only when editingHolding is truthy');
});

test('no auto-fire, no quick-jump, no second key form (D-05/D-07/D-13)', () => {
  const matches = [...uiSource.matchAll(/runGatekeeperReview\(/g)];
  assert.ok(matches.length <= 4, `runGatekeeperReview occurrences: ${matches.length}`);
  assert.ok(!uiSource.includes('data-pf-gk-jump'));
  assert.ok(!uiSource.includes('pfGkJump'));
  assert.ok(!uiSource.includes('pfGkApiKey'));
  const txFormStart = uiSource.indexOf('id="pfTxForm"');
  const txFormEnd = uiSource.indexOf('</form>', txFormStart);
  assert.ok(txFormStart >= 0 && txFormEnd > txFormStart);
  assert.ok(!uiSource.slice(txFormStart, txFormEnd).includes('pfGk'));
});

test('CSS polarity safety (D-14)', () => {
  const start = cssSource.indexOf('PHASE 8: DISCIPLINE GATEKEEPER');
  const end = cssSource.indexOf('FONT SIZE OPTION', start);
  assert.ok(start >= 0 && end > start);
  const slice = cssSource.slice(start, end);
  for (const needle of ['.pf-gk-lamp.is-aligned', '.pf-gk-lamp.is-minor_deviation', '.pf-gk-lamp.is-severe_flaw', '.pf-gk-textarea', 'height: auto', '--status-green', '--status-amber', '--status-red']) {
    assert.ok(slice.includes(needle), needle);
  }
  assert.ok(!slice.includes('var(--up)'));
  assert.ok(!slice.includes('var(--down)'));
  const largeLines = cssSource.split('\n').filter((line) => line.includes('[data-fontsize="large"] .pf-gk-'));
  assert.ok(largeLines.length >= 5);
  for (const line of largeLines) {
    assert.ok(line.includes('font-size'), line);
    assert.ok(!line.includes('background'), line);
    assert.ok(!line.includes('border-color'), line);
    assert.ok(!/(^|[\\s{;])color\\s*:/.test(line), line);
  }
});

test('four-locale gatekeeper key alignment (D-14)', () => {
  const locales = ['zh-Hant', 'en', 'ja', 'zh-Hans'];
  const portfolios = locales.map((name) => JSON.parse(fs.readFileSync(path.join(root, `site/public/locales/${name}.json`), 'utf8')).portfolio);
  const counts = portfolios.map((p) => Object.keys(p).length);
  assert.ok(counts.every((n) => n === counts[0]), counts.join(','));
  const expectedKeys = [
    'gkTab', 'gkGoalSectionTitle', 'gkGoalStrategyLabel', 'gkGoalAllocationLabel', 'gkGoalSave', 'gkGoalUpdatedAt', 'gkGoalSaved',
    'gkThesisLabel', 'gkThesisPlaceholder', 'gkInvalidationLabel', 'gkInvalidationPlaceholder', 'gkReviewSectionTitle', 'gkSymbolLabel',
    'gkNoInstrument', 'gkClosedTag', 'gkFocusTxLabel', 'gkFocusTxAll', 'gkRunReview', 'gkRerunReview', 'gkReviewing',
    'gkVerdictAligned', 'gkVerdictMinor', 'gkVerdictSevere', 'gkCachedNote', 'gkFiscalPeriod', 'gkMissingThesisTitle',
    'gkMissingPortfolioGoal', 'gkMissingHoldingThesis', 'gkMissingInvalidation', 'gkMissingDataTitle',
    'gkMissingData_quantglass_offline_skipped', 'gkMissingData_chart_unavailable', 'gkMissingData_fib_unavailable',
    'gkMissingData_macro_unavailable', 'gkMissingData_margin_unavailable', 'gkMissingData_fundamentals_unavailable',
    'gkMissingData_filing_unavailable', 'gkMissingData_no_transactions', 'gkSectionDiscipline', 'gkSectionFinancialsGap',
    'gkNoData', 'gkIdleHint', 'gkNoKeyTitle', 'gkNoKeyHint', 'gkOpenSettings', 'gkReviewFailed', 'gkRetry', 'gkSelectInstrumentFirst',
    'gkAllInstruments', 'gkAllScopeNote', 'gkMissingTradeReasons',
  ];
  assert.equal(expectedKeys.length, 51);
  for (const portfolio of portfolios) {
    for (const key of expectedKeys) {
      assert.equal(typeof portfolio[key], 'string', key);
      assert.ok(portfolio[key].trim().length > 0, key);
    }
    assert.ok(portfolio.gkGoalUpdatedAt.includes('{date}'));
    assert.ok(portfolio.gkFiscalPeriod.includes('{period}'));
  }
});

test('all-instruments scope contract (gkAllInstruments)', () => {
  assert.equal(E.GK_ALL_KEY, '__ALL__');
  assert.ok(gatekeeperSlice.includes('gkAllInstruments'));
  assert.ok(gatekeeperSlice.includes('gkAllScopeNote'));
  assert.ok(uiSource.includes("scope: isAllScope ? 'all' : 'instrument'"));
  const allReport = E.normalizeGatekeeperReport({ scope: 'all', instrumentCount: 3, verdict: 'aligned' });
  assert.equal(allReport.scope, 'all');
  assert.equal(allReport.instrumentCount, 3);
  const singleReport = E.normalizeGatekeeperReport({ verdict: 'aligned' });
  assert.equal(singleReport.scope, 'instrument');
  assert.equal(singleReport.instrumentCount, 0);
});

test('endpoint and BYOK reuse contract (D-15)', () => {
  assert.ok(dataSource.includes("'/api/portfolio/gatekeeper/review'"));
  assert.ok(dataSource.includes('fetchDisciplineGatekeeperReview'));
  assert.ok(uiSource.includes('fetchDisciplineGatekeeperReview'));
  assert.ok(uiSource.includes('wf_llm_settings_v1'));
  assert.ok(uiSource.includes('getRawLlmSettings'));
  assert.ok(wfSource.includes('getRawLlmSettings'));
});

test('investment goal auto-save, draft preservation, blur flush, and locale keys', () => {
  for (const needle of ['saveInvestmentGoal', 'gkGoalDraft', 'gkGoalSaveTimer', 'skipRender', 'updateGoalStatusDom']) {
    assert.ok(uiSource.includes(needle), needle);
  }
  assert.ok(uiSource.includes("addEventListener('blur', handleGoalBlur)"));
  assert.ok(uiSource.includes("addEventListener('input', handleGoalInput)"));
  const runReviewStart = uiSource.indexOf('async function runGatekeeperReview(');
  const runReviewEnd = uiSource.indexOf('async function refreshMarketQuotes(');
  assert.ok(runReviewStart >= 0 && runReviewEnd > runReviewStart);
  const runReviewSlice = uiSource.slice(runReviewStart, runReviewEnd);
  assert.ok(runReviewSlice.includes('gkGoalDraft') && runReviewSlice.includes('saveInvestmentGoal'));

  assert.ok(cssSource.includes('.pf-gk-goal-actions .t-btn.primary'));
  assert.ok(cssSource.includes('.pf-gk-actions .t-btn.primary'));

  const locales = ['zh-Hant', 'en', 'ja', 'zh-Hans'];
  const portfolios = locales.map((name) => JSON.parse(fs.readFileSync(path.join(root, `site/public/locales/${name}.json`), 'utf8')).portfolio);
  const counts = portfolios.map((p) => Object.keys(p).length);
  assert.ok(counts.every((n) => n === counts[0]), counts.join(','));
  for (const portfolio of portfolios) {
    for (const key of ['gkGoalSaving', 'gkGoalUnsaved', 'gkGoalAutoSaved', 'gkGoalSaveFailed', 'gkGoalDemoHint']) {
      assert.equal(typeof portfolio[key], 'string', key);
      assert.ok(portfolio[key].trim().length > 0, key);
    }
    assert.ok(portfolio.gkGoalAutoSaved.includes('{time}'));
  }
});

test('global keydown shortcuts ignore TEXTAREA, IME composition, contentEditable, and portfolio view', () => {
  const appSource = fs.readFileSync(path.join(root, 'site/public/app.js'), 'utf8');
  const start = appSource.indexOf("window.addEventListener('keydown'");
  const end = appSource.indexOf('const ro = new ResizeObserver', start);
  assert.ok(start >= 0 && end > start);
  const slice = appSource.slice(start, end);
  for (const needle of ['TEXTAREA', 'isContentEditable', 'e.isComposing', "state.activeView === 'portfolio'"]) {
    assert.ok(slice.includes(needle), needle);
  }
});

test('gatekeeper SSE progress streaming contract (data.js, portfolio-ui.js, CSS, locales)', () => {
  assert.ok(dataSource.includes("'/api/portfolio/gatekeeper/review/stream'"));
  assert.ok(dataSource.includes('dispatchGatekeeperSseBlock'));
  assert.ok(dataSource.includes('onProgress'));
  for (const needle of ['pfGkStreamLog', 'pfGkElapsed', 'pfGkStatusText', 'updateGatekeeperProgressDom', 'stopGatekeeperProgressTimer']) {
    assert.ok(uiSource.includes(needle), needle);
  }
  assert.ok(gatekeeperSlice.includes('renderGatekeeperStreamLinesHtml'));
  assert.ok(!gatekeeperSlice.includes('${line.message}'));

  const locales = ['zh-Hant', 'en', 'ja', 'zh-Hans'];
  for (const name of locales) {
    const portfolio = JSON.parse(fs.readFileSync(path.join(root, `site/public/locales/${name}.json`), 'utf8')).portfolio;
    for (const key of ['gkStreamConnecting', 'gkStreamHeartbeat', 'gkElapsed']) {
      assert.equal(typeof portfolio[key], 'string', `${name}.${key}`);
      assert.ok(portfolio[key].trim().length > 0, `${name}.${key}`);
    }
    assert.ok(portfolio.gkElapsed.includes('{elapsed}'), `${name}.gkElapsed`);
    assert.ok(portfolio.gkStreamHeartbeat.includes('{elapsed}'), `${name}.gkStreamHeartbeat`);
  }
});

test('demoLedger forwards quoteCache and settings and UI never nags on blank trade notes', () => {
  const runReviewStart = uiSource.indexOf('async function runGatekeeperReview(');
  const runReviewEnd = uiSource.indexOf('async function refreshMarketQuotes(');
  assert.ok(runReviewStart >= 0 && runReviewEnd > runReviewStart);
  const runReviewSlice = uiSource.slice(runReviewStart, runReviewEnd);
  assert.ok(runReviewSlice.includes('quoteCache: demoData.snapshot'));
  assert.ok(runReviewSlice.includes('settings: demoData.settings'));
  assert.ok(!gatekeeperSlice.includes('missingTradeReasons'));
});
