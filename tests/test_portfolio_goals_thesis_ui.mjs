import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../site/public/portfolio-engine.js');
const source = fs.readFileSync(srcPath, 'utf8');
const sandbox = { console, Date, URL, Map, Set, Array, Number, String, Boolean, Object, JSON, RegExp, Error };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: srcPath });
const E = sandbox.PortfolioEngine;
assert.ok(E, 'PortfolioEngine export must exist');

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

const {
  PORTFOLIO_GOAL_MAX_LEN,
  HOLDING_THESIS_MAX_LEN,
  isValidIsoTimestamp,
  normalizeInvestmentGoal,
  normalizeHoldingThesis,
  validatePortfolioDocument,
  applyTransaction,
  createDemoData,
} = E;

function holding(over = {}) {
  return {
    market: 'TW',
    symbol: '2330',
    name: '台積電',
    averageCost: 900,
    quantity: 1000,
    targetWeightPct: 40,
    longTermTargetPrice: 1250,
    ...over,
  };
}

function portfolio(over = {}) {
  return {
    holdings: [holding()],
    cash: { TWD: 2000000, USD: 1000, JPY: 1000000 },
    targetCashWeightPct: 0,
    ...over,
  };
}

function goal(over = {}) {
  return {
    strategy: '核心權值成長',
    allocationPrinciples: '單一市場不超過五成',
    updatedAt: '2026-12-12T00:00:00Z',
    ...over,
  };
}

function makeDoc(p = portfolio()) {
  return {
    portfolio: p,
    transactions: [],
    quoteCache: { quotes: [], fx: { rates: { TWD: 1, USD: 32.45, JPY: 0.214 } }, fetchedAt: null },
    settings: { gapThresholdPct: 5, marketMinimumShares: { TW: 1, TWO: 1, US: 1, JP: 100 } },
  };
}

function tx(over = {}) {
  return {
    id: 'tx_20261212T010101Z_abcdef',
    date: '2026-12-12',
    market: 'TW',
    symbol: '2330',
    name: '台積電',
    side: 'buy',
    quantity: 500,
    price: 960,
    amount: 480000,
    currency: 'TWD',
    realizedPl: null,
    realizedPlTwd: null,
    reasonCat: 'add_position',
    reversalOf: null,
    createdAt: '2026-12-12T01:01:01Z',
    ...over,
  };
}

test('exports constants and normalizers', () => {
  assert.equal(PORTFOLIO_GOAL_MAX_LEN, 4000);
  assert.equal(HOLDING_THESIS_MAX_LEN, 1000);
  for (const fn of [isValidIsoTimestamp, normalizeInvestmentGoal, normalizeHoldingThesis]) {
    assert.equal(typeof fn, 'function');
  }
  assert.equal(isValidIsoTimestamp('2026-12-12T00:00:00Z'), true);
  assert.equal(isValidIsoTimestamp('2026-12-12'), false);
  assert.equal(isValidIsoTimestamp('not-a-date'), false);
  assert.deepEqual(plain(normalizeInvestmentGoal(undefined)), { strategy: '', allocationPrinciples: '', updatedAt: null });
  assert.deepEqual(plain(normalizeHoldingThesis({})), { thesis: '', invalidationCondition: '', thesisUpdatedAt: null });
  assert.equal(normalizeInvestmentGoal({ strategy: '  a  ' }).strategy, 'a');
});

test('validatePortfolioDocument accepts legacy and valid goal/thesis', () => {
  assert.deepEqual(plain(validatePortfolioDocument(portfolio())), []);
  const valid = portfolio({
    holdings: [holding({ thesis: '需求延續', invalidationCondition: '毛利率下滑', thesisUpdatedAt: '2026-12-12T01:00:00Z' })],
    investmentGoal: goal(),
  });
  assert.deepEqual(plain(validatePortfolioDocument(valid)), []);
});

test('validatePortfolioDocument rejects overlong, wrong-type, and bad timestamps', () => {
  const overlongGoal = 'x'.repeat(4001);
  const overlongThesis = 'x'.repeat(1001);
  const cases = [
    portfolio({ investmentGoal: goal({ strategy: overlongGoal }) }),
    portfolio({ investmentGoal: goal({ allocationPrinciples: overlongGoal }) }),
    portfolio({ holdings: [holding({ thesis: overlongThesis })] }),
    portfolio({ holdings: [holding({ invalidationCondition: overlongThesis })] }),
    portfolio({ investmentGoal: 'not-an-object' }),
    portfolio({ investmentGoal: goal({ strategy: 123 }) }),
    portfolio({ investmentGoal: goal({ updatedAt: 'not-a-date' }) }),
    portfolio({ investmentGoal: goal({ updatedAt: '2026-12-12' }) }),
    portfolio({ holdings: [holding({ thesis: 123 })] }),
    portfolio({ holdings: [holding({ thesisUpdatedAt: 'not-a-date' })] }),
    portfolio({ holdings: [holding({ thesisUpdatedAt: '2026-12-12' })] }),
  ];
  cases.forEach((doc, i) => {
    assert.ok(validatePortfolioDocument(doc).length > 0, `case ${i} should be rejected`);
  });
});

test('applyTransaction preserves investmentGoal and holding thesis without mutating input', () => {
  const doc = makeDoc(portfolio({
    holdings: [holding({ thesis: 'AI 需求延續', invalidationCondition: '毛利率跌破五十%', thesisUpdatedAt: '2026-12-12T01:00:00Z' })],
    investmentGoal: goal(),
  }));
  const result = applyTransaction(doc, tx());
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(plain(result.doc.portfolio.investmentGoal), goal());
  assert.notEqual(result.doc.portfolio.investmentGoal, doc.portfolio.investmentGoal);
  const saved = result.doc.portfolio.holdings.find((h) => h.symbol === '2330');
  assert.equal(saved.thesis, 'AI 需求延續');
  assert.equal(saved.invalidationCondition, '毛利率跌破五十%');
  assert.equal(saved.thesisUpdatedAt, '2026-12-12T01:00:00Z');
  result.doc.portfolio.investmentGoal.strategy = 'mutated';
  assert.equal(doc.portfolio.investmentGoal.strategy, goal().strategy);

  const sell = applyTransaction(doc, tx({ side: 'sell', quantity: 100, price: 1000, amount: 100000, realizedPl: 0, realizedPlTwd: 0, reasonCat: 'take_profit' }));
  assert.equal(sell.ok, true, JSON.stringify(sell.errors));
  assert.equal(sell.doc.portfolio.holdings[0].thesis, 'AI 需求延續');
  assert.deepEqual(plain(sell.doc.portfolio.investmentGoal), goal());
});

test('createDemoData includes goal and filled/empty demo thesis states', () => {
  const demo = createDemoData();
  assert.deepEqual(plain(validatePortfolioDocument(demo.portfolio)), []);
  assert.ok(demo.portfolio.investmentGoal.strategy.trim());
  assert.ok(demo.portfolio.investmentGoal.allocationPrinciples.trim());
  assert.equal(isValidIsoTimestamp(demo.portfolio.investmentGoal.updatedAt), true);
  const bySymbol = Object.fromEntries(demo.portfolio.holdings.map((h) => [h.symbol, h]));
  assert.ok(bySymbol['2330'].thesis.trim());
  assert.ok(bySymbol['2330'].invalidationCondition.trim());
  assert.equal(isValidIsoTimestamp(bySymbol['2330'].thesisUpdatedAt), true);
  assert.ok(bySymbol.NVDA.thesis.trim());
  assert.ok(bySymbol.NVDA.invalidationCondition.trim());
  assert.equal(isValidIsoTimestamp(bySymbol.NVDA.thesisUpdatedAt), true);
  assert.ok(!bySymbol['6488'].thesis);
});

test('portfolio-ui source contract for normalizeLedger and pfHoldingForm preservation', () => {
  const uiPath = path.resolve(__dirname, '../site/public/portfolio-ui.js');
  const uiSource = fs.readFileSync(uiPath, 'utf8');
  const normalizeStart = uiSource.indexOf('function normalizeLedger(raw)');
  const normalizeEnd = uiSource.indexOf('function maybeRecordDailySnapshot', normalizeStart);
  assert.ok(normalizeStart >= 0 && normalizeEnd > normalizeStart);
  const normalizeBody = uiSource.slice(normalizeStart, normalizeEnd);
  assert.match(normalizeBody, /normalizeInvestmentGoal/);
  assert.match(normalizeBody, /normalizeHoldingThesis/);

  const formStart = uiSource.indexOf("byId('pfHoldingForm')");
  assert.ok(formStart >= 0);
  const formBody = uiSource.slice(formStart, formStart + 3000);
  assert.match(formBody, /existing\.thesis/);
  assert.match(formBody, /existing\.invalidationCondition/);
  assert.match(formBody, /existing\.thesisUpdatedAt/);
});
