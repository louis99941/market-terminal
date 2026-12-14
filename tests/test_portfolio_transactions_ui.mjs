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

const { TX_REASON_CATS, isValidTransaction, parseTransactions, validateTransaction, applyTransaction, updateTransaction, deleteTransaction, createTransactionId, findTransactionById } = E;

function makeDoc(over = {}) {
  const doc = {
    portfolio: {
      holdings: [{ market: 'TW', symbol: '2330', name: '台積電', averageCost: 900, quantity: 1000, targetWeightPct: 40 }],
      cash: { TWD: 2000000, USD: 5000, JPY: 1000000 },
      targetCashWeightPct: 0,
    },
    history: [{ date: '2026-12-10', totalAssetsTwd: 123, allocations: [] }],
    transactions: [],
    quoteCache: { quotes: [], fx: { rates: { TWD: 1, USD: 32.45, JPY: 0.214 } }, fetchedAt: null },
    settings: { gapThresholdPct: 5, marketMinimumShares: { TW: 1, TWO: 1, US: 1, JP: 100 } },
  };
  return { ...doc, ...over, portfolio: { ...doc.portfolio, ...(over.portfolio || {}) } };
}

let seq = 0;
function tx(over = {}) {
  seq += 1;
  const base = {
    id: `tx_20261211T024121Z_${String(seq).padStart(6, '0')}`,
    date: '2026-12-11', market: 'TW', symbol: '2330', name: '台積電', side: 'buy',
    quantity: 500, price: 960, amount: 480000, currency: 'TWD',
    realizedPl: null, realizedPlTwd: null, reasonCat: 'add_position', reversalOf: null,
    createdAt: '2026-12-11T02:41:21Z',
  };
  return { ...base, ...over };
}

test('exports and enum', () => {
  assert.deepEqual([...TX_REASON_CATS], ['open_position', 'add_position', 'reduce_position', 'take_profit', 'stop_loss', 'recurring_buy', 'other']);
  for (const f of [isValidTransaction, parseTransactions, validateTransaction, applyTransaction, createTransactionId, findTransactionById]) assert.equal(typeof f, 'function');
  assert.match(createTransactionId(new Date('2026-12-11T02:41:21Z')), /^tx_\d{8}T\d{6}Z_[0-9a-z]{6}$/);
});

test('buy weighted average + cash debit TW', () => {
  const doc = makeDoc();
  const r = applyTransaction(doc, tx());
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const h = r.doc.portfolio.holdings.find((x) => x.symbol === '2330');
  assert.equal(h.quantity, 1500);
  assert.ok(Math.abs(h.averageCost - (1000 * 900 + 500 * 960) / 1500) < 1e-9);
  assert.equal(r.doc.portfolio.cash.TWD, 2000000 - 480000);
  assert.equal(r.doc.transactions.length, 1);
  assert.equal(r.doc.transactions[0].realizedPl, null);
  // input untouched
  assert.equal(doc.portfolio.holdings[0].quantity, 1000);
  assert.equal(doc.transactions.length, 0);
});

test('buy new holding defaults target 0 and cash per market', () => {
  const doc = makeDoc();
  const r1 = applyTransaction(doc, tx({ market: 'US', symbol: 'NVDA', name: 'NVIDIA', currency: 'USD', quantity: 10, price: 100, amount: 1000 }));
  assert.equal(r1.ok, true, JSON.stringify(r1.errors));
  const h1 = r1.doc.portfolio.holdings.find((x) => x.symbol === 'NVDA');
  assert.equal(h1.averageCost, 100); assert.equal(h1.quantity, 10); assert.equal(h1.targetWeightPct, 0);
  assert.equal(r1.doc.portfolio.cash.USD, 5000 - 1000);
  const r2 = applyTransaction(doc, tx({ market: 'JP', symbol: '7203', name: 'Toyota', currency: 'JPY', quantity: 200, price: 2000, amount: 400000, targetWeightPct: 5 }));
  assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  const h2 = r2.doc.portfolio.holdings.find((x) => x.symbol === '7203');
  assert.equal(h2.targetWeightPct, 5);
  assert.equal(r2.doc.portfolio.cash.JPY, 1000000 - 400000);
});

test('sell realized native+TWD, avg unchanged, zero-qty retained', () => {
  const doc = makeDoc();
  const sell = tx({ side: 'sell', quantity: 1000, price: 1000, amount: 1000000, realizedPl: 0, realizedPlTwd: 0, reasonCat: 'take_profit' });
  const r = applyTransaction(doc, sell);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const h = r.doc.portfolio.holdings.find((x) => x.symbol === '2330');
  assert.equal(h.quantity, 0); assert.equal(h.averageCost, 900);
  assert.equal(r.doc.transactions[0].realizedPl, 100000);
  assert.equal(r.doc.transactions[0].realizedPlTwd, 100000); // TWD fx=1
  assert.equal(r.doc.portfolio.cash.TWD, 2000000 + 1000000);
});

test('sell US realized converts TWD', () => {
  const doc = makeDoc({ portfolio: { holdings: [{ market: 'US', symbol: 'NVDA', name: 'NVIDIA', averageCost: 100, quantity: 100, targetWeightPct: 0 }], cash: { TWD: 0, USD: 0, JPY: 0 } } });
  const r = applyTransaction(doc, tx({ market: 'US', symbol: 'NVDA', name: 'NVIDIA', currency: 'USD', side: 'sell', quantity: 10, price: 120, amount: 1200, realizedPl: 0, realizedPlTwd: 0 }));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.doc.transactions[0].realizedPl, 200);
  assert.equal(r.doc.transactions[0].realizedPlTwd, Math.round(200 * 32.45 * 100) / 100);
});

test('oversell blocks and doc deep-equal unchanged', () => {
  const doc = makeDoc();
  const snap = JSON.stringify(doc);
  const r = applyTransaction(doc, tx({ side: 'sell', quantity: 2000, price: 1000, amount: 2000000, realizedPl: 0, realizedPlTwd: 0 }));
  assert.equal(r.ok, false); assert.ok(r.errors.length >= 1);
  assert.equal(JSON.stringify(doc), snap);
});

test('sell missing FX blocks', () => {
  const doc = makeDoc({ portfolio: { holdings: [{ market: 'US', symbol: 'NVDA', name: 'NVIDIA', averageCost: 100, quantity: 100, targetWeightPct: 0 }] } });
  doc.quoteCache = { quotes: [], fx: { rates: { TWD: 1 } } };
  const r = applyTransaction(doc, tx({ market: 'US', symbol: 'NVDA', name: 'NVIDIA', currency: 'USD', side: 'sell', quantity: 10, price: 120, amount: 1200, realizedPl: 0, realizedPlTwd: 0 }));
  assert.equal(r.ok, false);
});

test('insufficient cash blocks candidate untouched; equal allowed', () => {
  const doc = makeDoc();
  const snap = JSON.stringify(doc);
  const poor = tx({ quantity: 5000, price: 1000, amount: 5000000 });
  const r = applyTransaction(doc, poor);
  assert.equal(r.ok, false); assert.equal(JSON.stringify(doc), snap);
  const exactDoc = makeDoc(); exactDoc.portfolio.cash.TWD = 480000;
  const r2 = applyTransaction(exactDoc, tx());
  assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  assert.equal(r2.doc.portfolio.cash.TWD, 0);
});

test('JP lot block/allow, TW fractional allowed', () => {
  const doc = makeDoc();
  const bad = applyTransaction(doc, tx({ market: 'JP', symbol: '7203', name: 'Toyota', currency: 'JPY', quantity: 150, price: 2000, amount: 300000 }));
  assert.equal(bad.ok, false);
  const good = applyTransaction(doc, tx({ market: 'JP', symbol: '7203', name: 'Toyota', currency: 'JPY', quantity: 200, price: 2000, amount: 400000 }));
  assert.equal(good.ok, true, JSON.stringify(good.errors));
  const frac = applyTransaction(doc, tx({ quantity: 10.5, price: 100, amount: 1050 }));
  assert.equal(frac.ok, true, JSON.stringify(frac.errors));
});

test('settings lot override respected', () => {
  const doc = makeDoc(); doc.settings.marketMinimumShares.JP = 50;
  const r = applyTransaction(doc, tx({ market: 'JP', symbol: '7203', name: 'Toyota', currency: 'JPY', quantity: 150, price: 2000, amount: 300000 }));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
});

test('buy reversal recomputes avg incl zero', () => {
  const doc = makeDoc();
  const buyTx = tx(); // 500 @960 onto 1000@900
  const r1 = applyTransaction(doc, buyTx); assert.equal(r1.ok, true);
  const rev = tx({ id: 'tx_20261211T030000Z_rev001', side: 'sell', quantity: 500, price: 960, amount: 480000, reversalOf: buyTx.id, realizedPl: null, realizedPlTwd: null });
  const r2 = applyTransaction(r1.doc, rev);
  assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  const h = r2.doc.portfolio.holdings.find((x) => x.symbol === '2330');
  assert.equal(h.quantity, 1000);
  assert.ok(Math.abs(h.averageCost - 900) < 1e-9);
  assert.equal(r2.doc.portfolio.cash.TWD, 2000000);
  // full reversal to zero: reverse remaining original? Use fresh scenario
  const doc2 = makeDoc({ portfolio: { holdings: [{ market: 'TW', symbol: '2330', name: '台積電', averageCost: 960, quantity: 500, targetWeightPct: 0 }] } });
  doc2.transactions = [{ ...tx(), id: 'tx_orig00000000000001', quantity: 500, price: 960, amount: 480000 }];
  const rev2 = tx({ id: 'tx_20261211T030000Z_rev002', side: 'sell', quantity: 500, price: 960, amount: 480000, reversalOf: 'tx_orig00000000000001' });
  const rz = applyTransaction(doc2, rev2);
  assert.equal(rz.ok, true, JSON.stringify(rz.errors));
  assert.equal(rz.doc.portfolio.holdings[0].quantity, 0);
  assert.equal(rz.doc.portfolio.holdings[0].averageCost, 0);
});

test('sell reversal negates realized and recreates deleted holding', () => {
  const doc = makeDoc();
  const sellTx = tx({ side: 'sell', quantity: 400, price: 1000, amount: 400000, realizedPl: 40000, realizedPlTwd: 40000, reasonCat: 'reduce_position' });
  const r1 = applyTransaction(doc, sellTx); assert.equal(r1.ok, true, JSON.stringify(r1.errors));
  // delete holding as user might
  const docDel = { ...r1.doc, portfolio: { ...r1.doc.portfolio, holdings: r1.doc.portfolio.holdings.filter((h) => h.symbol !== '2330') } };
  const rev = tx({ id: 'tx_20261211T030000Z_rev003', side: 'buy', quantity: 400, price: 1000, amount: 400000, reversalOf: sellTx.id, realizedPl: 0, realizedPlTwd: 0 });
  const r2 = applyTransaction(docDel, rev);
  assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  const stored = r2.doc.transactions[r2.doc.transactions.length - 1];
  assert.equal(stored.realizedPl, -40000);
  assert.equal(stored.realizedPlTwd, -40000);
  assert.equal(sellTx.realizedPl + stored.realizedPl, 0);
  const h = r2.doc.portfolio.holdings.find((x) => x.symbol === '2330');
  assert.ok(h); assert.equal(h.quantity, 400); assert.equal(h.averageCost, 1000); assert.equal(h.targetWeightPct, 0);
});

test('double reversal and reversal-of-reversal blocked', () => {
  const doc = makeDoc();
  const buyTx = tx();
  const r1 = applyTransaction(doc, buyTx); assert.equal(r1.ok, true);
  const rev1 = tx({ id: 'tx_20261211T030000Z_rev010', side: 'sell', reversalOf: buyTx.id });
  const r2 = applyTransaction(r1.doc, rev1); assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  const rev2 = tx({ id: 'tx_20261211T030000Z_rev011', side: 'sell', reversalOf: buyTx.id });
  assert.equal(applyTransaction(r2.doc, rev2).ok, false);
  const revOfRev = tx({ id: 'tx_20261211T030000Z_rev012', side: 'buy', reversalOf: rev1.id });
  assert.equal(applyTransaction(r2.doc, revOfRev).ok, false);
  assert.equal(findTransactionById(r2.doc.transactions, buyTx.id).id, buyTx.id);
});

test('buy reversal oversell blocks', () => {
  const doc = makeDoc({ portfolio: { holdings: [{ market: 'TW', symbol: '2330', name: '台積電', averageCost: 900, quantity: 100, targetWeightPct: 0 }] } });
  doc.transactions = [{ ...tx(), id: 'tx_orig00000000000002', quantity: 500, price: 960, amount: 480000 }];
  const rev = tx({ id: 'tx_rev000000000000003', side: 'sell', quantity: 500, price: 960, amount: 480000, reversalOf: 'tx_orig00000000000002', realizedPl: 0, realizedPlTwd: 0 });
  // fix id format not needed client-side; quantity exceeds holding
  assert.equal(applyTransaction(doc, rev).ok, false);
});

test('parseTransactions filter + truncate-keep + backdated', () => {
  const good = tx(); const badEnum = tx({ reasonCat: 'nope' }); const badDate = tx({ date: '2026-13-40' });
  const badAmt = tx({ amount: 1 });
  const longNote = tx({ note: 'x'.repeat(300) });
  const backdated = tx({ date: '2020-01-02' });
  const parsed = parseTransactions([good, badEnum, badDate, badAmt, longNote, backdated, 'junk', null]);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[1].note.length, 240);
  assert.equal(parsed[2].date, '2020-01-02');
  assert.equal(parseTransactions('nope').length, 0);
});

test('D-08 apply never touches history', () => {
  const doc = makeDoc();
  const histBefore = JSON.stringify(doc.history);
  const r = applyTransaction(doc, tx({ date: '2020-01-02' }));
  assert.equal(r.ok, true);
  assert.equal(JSON.stringify(r.doc.history), histBefore);
  assert.equal(r.doc.transactions[0].date, '2020-01-02');
});

test('sell of non-held blocks', () => {
  const doc = makeDoc();
  const r = applyTransaction(doc, tx({ symbol: '9999', name: 'X', side: 'sell', quantity: 10, price: 100, amount: 1000, realizedPl: 0, realizedPlTwd: 0 }));
  assert.equal(r.ok, false);
});

test('validateTransaction duplicate id', () => {
  const doc = makeDoc();
  const t = tx();
  const r1 = applyTransaction(doc, t); assert.equal(r1.ok, true);
  assert.ok(validateTransaction(t, r1.doc).length >= 1);
});

test('in-place update: same id, no new row, inverse+forward delta, updatedAt stamped', () => {
  const doc = makeDoc();
  const buy = tx();
  const r1 = applyTransaction(doc, buy); assert.equal(r1.ok, true, JSON.stringify(r1.errors));
  const r2 = updateTransaction(r1.doc, buy.id, { price: 950, quantity: 400, note: '更正' });
  assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  assert.equal(r2.doc.transactions.length, 1);
  const row = r2.doc.transactions[0];
  assert.equal(row.id, buy.id);
  assert.equal(row.amount, 380000);
  assert.equal(row.note, '更正');
  assert.ok(typeof row.updatedAt === 'string' && row.updatedAt.length > 0);
  assert.equal(isValidTransaction(row), true);
  const h = r2.doc.portfolio.holdings.find((x) => x.symbol === '2330');
  assert.equal(h.quantity, 1400);
  assert.ok(Math.abs(h.averageCost - (1000 * 900 + 400 * 950) / 1400) < 1e-9);
  assert.equal(r2.doc.portfolio.cash.TWD, 2000000 - 380000);
});

test('in-place update of sell re-prices realized against post-inverse average', () => {
  const doc = makeDoc();
  const sell = tx({ id: 'tx_20261211T024121Z_s10001', side: 'sell', quantity: 400, price: 1000, amount: 400000, realizedPl: 40000, realizedPlTwd: 40000 });
  const r1 = applyTransaction(doc, sell); assert.equal(r1.ok, true, JSON.stringify(r1.errors));
  const r2 = updateTransaction(r1.doc, sell.id, { price: 1100 });
  assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  const row = r2.doc.transactions[0];
  assert.equal(row.realizedPl, 80000);
  assert.equal(row.realizedPlTwd, 80000);
  const h = r2.doc.portfolio.holdings.find((x) => x.symbol === '2330');
  assert.equal(h.quantity, 600);
  assert.equal(h.averageCost, 900);
});

test('deleteTransaction removes row and reverses its effect', () => {
  const doc = makeDoc();
  const buy = tx();
  const r1 = applyTransaction(doc, buy); assert.equal(r1.ok, true);
  const r2 = deleteTransaction(r1.doc, buy.id);
  assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  assert.equal(r2.doc.transactions.length, 0);
  const h = r2.doc.portfolio.holdings.find((x) => x.symbol === '2330');
  assert.equal(h.quantity, 1000);
  assert.equal(h.averageCost, 900);
  assert.equal(r2.doc.portfolio.cash.TWD, 2000000);
});

test('delete/update blockers: sold-out buy clamps, reversed original, reversal row edit', () => {
  const doc = makeDoc();
  const buy = tx();
  const r1 = applyTransaction(doc, buy); assert.equal(r1.ok, true);
  const sell = tx({ id: 'tx_20261211T024121Z_s20001', side: 'sell', quantity: 1400, price: 1000, amount: 1400000, realizedPl: 140000, realizedPlTwd: 140000 });
  const r2 = applyTransaction(r1.doc, sell); assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  // Buy fully sold since: deleting clamps the holding at zero instead of
  // blocking (user-reported 'cannot delete' case); the sell row remains
  // historical truth and cash is clamped at zero, never negative.
  const delBuy = deleteTransaction(r2.doc, buy.id);
  assert.equal(delBuy.ok, true, JSON.stringify(delBuy.errors));
  const hAfter = delBuy.doc.portfolio.holdings.find((x) => x.symbol === '2330');
  assert.equal(hAfter.quantity, 0);
  assert.ok(delBuy.doc.portfolio.cash.TWD >= 0);
  const rev = tx({ id: 'tx_20261211T024121Z_r30001', side: 'sell', quantity: 500, price: 960, amount: 480000, realizedPl: null, realizedPlTwd: null, reversalOf: buy.id });
  const r3 = applyTransaction(r1.doc, rev); assert.equal(r3.ok, true, JSON.stringify(r3.errors));
  assert.equal(updateTransaction(r3.doc, buy.id, { price: 1 }).ok, false);
  assert.equal(deleteTransaction(r3.doc, buy.id).ok, false);
  assert.equal(updateTransaction(r3.doc, rev.id, { price: 1 }).ok, false);
  const delRev = deleteTransaction(r3.doc, rev.id);
  assert.equal(delRev.ok, true, JSON.stringify(delRev.errors));
  assert.equal(delRev.doc.transactions.length, 1);
});

test('demo coherence + reversal pair', () => {
  const demo = E.createDemoData();
  assert.ok(Array.isArray(demo.transactions));
  assert.ok(demo.transactions.length >= 4 && demo.transactions.length <= 6);
  const parsed = parseTransactions(demo.transactions);
  assert.equal(parsed.length, demo.transactions.length);
  const rev = demo.transactions.find((t) => t.reversalOf);
  assert.ok(rev, 'demo must contain a reversal pair');
  assert.ok(findTransactionById(demo.transactions, rev.reversalOf));
  for (const t of demo.transactions) assert.equal(isValidTransaction(t), true, t.id);
});

test('editing note on fully-sold buy does not resurrect shares', () => {
  const doc = makeDoc({ portfolio: { holdings: [], cash: { TWD: 1000000, USD: 0, JPY: 0 } } });
  const buy = tx({ id: 'tx_20261211T030001Z_b10001', quantity: 1000, price: 100, amount: 100000 });
  const r1 = applyTransaction(doc, buy); assert.equal(r1.ok, true, JSON.stringify(r1.errors));
  const sell = tx({ id: 'tx_20261211T030002Z_s10001', side: 'sell', quantity: 1000, price: 110, amount: 110000, realizedPl: 10000, realizedPlTwd: 10000 });
  const r2 = applyTransaction(r1.doc, sell); assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  const r3 = updateTransaction(r2.doc, buy.id, { note: 'fix typo' });
  assert.equal(r3.ok, true, JSON.stringify(r3.errors));
  const h = r3.doc.portfolio.holdings.find((x) => x.symbol === '2330');
  assert.equal(h.quantity, 0);
  assert.equal(r3.doc.portfolio.cash.TWD, r2.doc.portfolio.cash.TWD);
});

test('editing quantity/price on partially-sold buy applies net delta without resurrecting sold shares', () => {
  const doc = makeDoc({ portfolio: { holdings: [], cash: { TWD: 1000000, USD: 0, JPY: 0 } } });
  const buy = tx({ id: 'tx_20261211T030101Z_b10002', quantity: 1000, price: 100, amount: 100000 });
  const r1 = applyTransaction(doc, buy); assert.equal(r1.ok, true, JSON.stringify(r1.errors));
  const sell = tx({ id: 'tx_20261211T030102Z_s10002', side: 'sell', quantity: 600, price: 120, amount: 72000, realizedPl: 12000, realizedPlTwd: 12000 });
  const r2 = applyTransaction(r1.doc, sell); assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  // Increase original buy from 1000 -> 1100 at price 100 (net +100 shares, -10000 cash)
  const r3 = updateTransaction(r2.doc, buy.id, { quantity: 1100, price: 100 });
  assert.equal(r3.ok, true, JSON.stringify(r3.errors));
  const h = r3.doc.portfolio.holdings.find((x) => x.symbol === '2330');
  assert.equal(h.quantity, 500);
  assert.equal(r3.doc.portfolio.cash.TWD, r2.doc.portfolio.cash.TWD - 10000);
});

test('deleting reversal-of-sell restores pre-reversal averageCost and quantity', () => {
  const doc = makeDoc(); // 1000 shares @ avgCost 900
  const sell = tx({ id: 'tx_20261211T030201Z_s10003', side: 'sell', quantity: 400, price: 1200, amount: 480000, realizedPl: 120000, realizedPlTwd: 120000 });
  const r1 = applyTransaction(doc, sell); assert.equal(r1.ok, true, JSON.stringify(r1.errors));
  const rev = tx({ id: 'tx_20261211T030202Z_r10003', side: 'buy', quantity: 400, price: 1200, amount: 480000, realizedPl: -120000, realizedPlTwd: -120000, reversalOf: sell.id });
  const r2 = applyTransaction(r1.doc, rev); assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  const r3 = deleteTransaction(r2.doc, rev.id);
  assert.equal(r3.ok, true, JSON.stringify(r3.errors));
  const h = r3.doc.portfolio.holdings.find((x) => x.symbol === '2330');
  assert.equal(h.quantity, 600);
  assert.ok(Math.abs(h.averageCost - 900) < 1e-6);
});
