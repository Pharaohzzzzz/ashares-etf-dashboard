'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchQuotes, fetchKlines, fetchRawCloses } = require('../server/provider');
const { createDatabase } = require('../server/db');
const { MarketService } = require('../server/service');

const etf = { code: '510300', name: '沪深300ETF', category: '宽基核心', tone: 'broad' };
const now = new Date('2026-11-27T02:31:00Z');
const east = (data) => Response.json({ rc: 0, data });
const bars = (rows) => Response.json({ code: 0, data: { sh510300: { day: rows } } });

function tencentQuote(stamp = '20261127103050') {
  const fields = Array(50).fill('');
  Object.assign(fields, { 2: '510300', 3: '4.062', 4: '4.034', 5: '4.03', 6: '122',
    30: stamp, 31: '0.028', 32: '0.69', 33: '4.075', 34: '4.02', 35: '4.062/122/49847', 37: '5' });
  return new Response(`v_sh510300="${fields.join('~')}";`);
}

test('an outdated Eastmoney row is replaced by a valid Tencent quote with turnover in yuan', async () => {
  const quote = (await fetchQuotes([etf], {
    now, expectedTradeDate: '2026-11-27', maxAgeSeconds: 180, retries: 0,
    fetchImpl: async (url) => url.includes('gtimg.cn') ? tencentQuote() : east({ diff: [
      { f12: etf.code, f2: 4.034, f6: 100, f124: Date.parse('2026-11-27T02:20:00Z') / 1000 }
    ] })
  }))[0];
  assert.equal(quote.quoteSource, '腾讯财经');
  assert.equal(quote.price, 4.062);
  assert.equal(quote.amount, 49847);
  assert.equal(quote.shares, null);
  assert.equal(quote.timestamp, Date.parse('2026-11-27T02:30:50Z') / 1000);
});

test('a partial outage preserves valid primary quotes and rejects stale or future Tencent rows', async () => {
  const second = { ...etf, code: '159915' };
  for (const invalid of ['20261126150000', '20261127103210', '20261131103100']) {
    const calls = [];
    const quotes = await fetchQuotes([second, etf], {
      now, expectedTradeDate: '2026-11-27', maxAgeSeconds: 180, retries: 0,
      fetchImpl: async (url) => {
        calls.push(url);
        return url.includes('gtimg.cn') ? tencentQuote(invalid) : east({ diff: [
          { f12: second.code, f2: 2.4, f6: 1, f124: now.getTime() / 1000 }
        ] });
      }
    });
    assert.deepEqual(quotes.map(({ code, quoteSource }) => [code, quoteSource]), [[second.code, '东方财富']]);
    assert.ok(calls.find((url) => url.includes('/q=sh510300') && !url.includes('sz159915')));
  }
});

test('raw close fallback uses unadjusted closes for finished dates and leaves adjusted bars intact', async () => {
  const rows = [['2026-11-26', '4.01', '4.062'], ['2026-11-27', '4.07', '4.08']];
  const fetchImpl = async (url) => {
    if (url.includes('gtimg.cn')) return bars(rows);
    if (url.includes('fqt=0')) return east({ klines: [] });
    return east({ klines: ['2026-11-26,3.9,4.01,4.08,3.88,100,400', '2026-11-27,4,4.05,4.07,4,100,410'] });
  };
  const output = await fetchKlines(etf, 8, { now, fetchImpl, retries: 0 });
  assert.deepEqual(output.map(({ close, rawClose, rawCloseSource, amount }) => [close, rawClose, rawCloseSource, amount]), [
    [4.01, 4.062, '腾讯财经', 400], [4.05, null, null, 410]
  ]);
  assert.deepEqual(await fetchRawCloses('1.510300', '2026-11-26', '2026-11-27', {
    now, fetchImpl, retries: 0
  }), [{ date: '2026-11-26', rawClose: 4.062, rawCloseSource: '腾讯财经' }]);
});

test('an Eastmoney daily outage still saves a Tencent close for official flow, without creating an adjusted daily bar', async (t) => {
  const db = createDatabase(':memory:');
  t.after(() => db.close());
  const afterClose = new Date('2026-11-27T07:30:00Z');
  const service = new MarketService({
    db, now: () => afterClose,
    klineProvider: (selected) => {
      if (selected.code !== etf.code) return [];
      return fetchKlines(selected, 8, {
        now: afterClose, retries: 0,
        fetchImpl: async (url) => url.includes('gtimg.cn') ? bars([['2026-11-27', '4.05', '4.062']])
          : new Response('', { status: 503 })
      });
    }
  });
  const quote = (await fetchQuotes([etf], {
    now, retries: 0,
    fetchImpl: async (url) => url.includes('gtimg.cn') ? tencentQuote() : new Response('', { status: 503 })
  }))[0];
  db.saveSnapshot(quote, '2026-11-27', afterClose.toISOString());
  db.saveShareHistory([
    { code: etf.code, tradeDate: '2026-11-26', shares: 1000, source: '上交所' },
    { code: etf.code, tradeDate: '2026-11-27', shares: 1100, source: '上交所' }
  ], afterClose.toISOString());
  await service.syncHistoricalBars({ tradeDate: '2026-11-27' });
  const row = service.getSummary().etfs.find(({ code }) => code === etf.code);
  assert.equal(db.countBars(etf.code), 0);
  assert.equal(row.quoteSource, '腾讯财经');
  assert.equal(row.estimatedSubscription, 100 * 4.062);
  assert.equal(row.shareMetricPriceSource, '腾讯财经不复权日线');
  assert.equal(service.getShareHistory(etf.code).range.points.at(-1).closeSource, '腾讯财经不复权日线');
});
