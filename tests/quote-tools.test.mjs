import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesQuoteSearch, compareQuotePrices, sourceHasFreshPrices, quoteIsFresh } from '../quote-tools.mjs';

test('finds Vietnamese products without accents, including purity and regional terms', () => {
  const row = { name: 'Nhẫn trơn 999.9', brand: 'Ngọc Thẩm', region: 'Đà Nẵng' };
  assert.ok(matchesQuoteSearch(row, 'nhan 9999 ngoc da nang'));
  assert.ok(matchesQuoteSearch(row, '  NHẪN   Thẩm  '));
  assert.ok(matchesQuoteSearch(row, ''));
  assert.ok(!matchesQuoteSearch(row, 'sjc'));
});

test('sorts price comparisons numerically and puts unpublished prices last', () => {
  const rows = [
    { id: 'missing', buy: null, sell: null, spread: null },
    { id: 'a', buy: 13_000_000, sell: 13_400_000, spread: 400_000 },
    { id: 'b', buy: 13_200_000, sell: 13_300_000, spread: 100_000 }
  ];
  for (const order of ['buy-high', 'sell-low', 'spread-low']) {
    assert.deepEqual([...rows].sort((a, b) => compareQuotePrices(a, b, order)).map(row => row.id), ['b', 'a', 'missing']);
  }
  assert.equal(compareQuotePrices(rows[0], rows[0], 'buy-high'), 0);
  assert.equal(compareQuotePrices(rows[1], rows[2], 'priority'), 0);
});

test('freshness requires a successful recent source check with published prices', () => {
  const now = Date.parse('2026-12-09T03:00:00Z');
  const source = { status: 'ok', rows: [{}], checkedAt: new Date(now - 15 * 60_000).toISOString() };
  assert.ok(sourceHasFreshPrices(source, now));
  assert.ok(!sourceHasFreshPrices(source, now + 1));
  assert.ok(!sourceHasFreshPrices({ ...source, status: 'cached' }, now));
  assert.ok(!sourceHasFreshPrices({ ...source, rows: [] }, now));
  assert.ok(!sourceHasFreshPrices({ ...source, checkedAt: null }, now));
  assert.ok(!sourceHasFreshPrices({ ...source, checkedAt: new Date(now + 120_000).toISOString() }, now));
});

test('fresh price filtering excludes cached, invalid and expired quote timestamps', () => {
  const now = Date.parse('2026-12-09T03:00:00Z');
  assert.ok(quoteIsFresh({ cached: false, time: null }, now));
  assert.ok(quoteIsFresh({ time: new Date(now - 86_400_000).toISOString() }, now));
  assert.ok(!quoteIsFresh({ cached: true, time: null }, now));
  assert.ok(!quoteIsFresh({ time: new Date(now - 86_400_001).toISOString() }, now));
  assert.ok(!quoteIsFresh({ time: 'invalid' }, now));
  assert.ok(!quoteIsFresh({ time: new Date(now + 120_000).toISOString() }, now));
});
