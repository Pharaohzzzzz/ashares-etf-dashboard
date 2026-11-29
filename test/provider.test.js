'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseOptionalNumber,
  parseQuote,
  parseBatchQuote,
  fetchQuote,
  fetchQuotes,
  parseKlines,
  parseTrends
} = require('../server/provider');

const etf = { code: '510300', name: '沪深300ETF华泰柏瑞', category: '宽基核心', tone: 'broad' };

test('parseQuote applies market decimal scaling', () => {
  const quote = parseQuote(etf, {
    f43: 4060,
    f44: 4072,
    f45: 4013,
    f46: 4046,
    f47: 27909417,
    f48: 11293465472,
    f58: '沪深300ETF华泰柏瑞',
    f59: 3,
    f60: 4058,
    f84: 49684087808,
    f86: 1795075898,
    f168: 562,
    f169: 2,
    f170: 5
  });
  assert.equal(quote.price, 4.06);
  assert.equal(quote.previousClose, 4.058);
  assert.equal(quote.change, 0.002);
  assert.equal(quote.changePercent, 0.05);
  assert.equal(quote.turnoverRate, 5.62);
  assert.equal(quote.shares, 49684087808);
});

test('parseBatchQuote maps list fields and derives snapshot shares', () => {
  const quote = parseBatchQuote(etf, {
    f2: 4.004,
    f3: -0.72,
    f4: -0.029,
    f5: 2457501,
    f6: 984225946,
    f8: 0.45,
    f12: etf.code,
    f14: etf.name,
    f15: 4.013,
    f16: 3.992,
    f17: 4.004,
    f18: 4.033,
    f20: 219461193183,
    f124: 1795573202
  });
  assert.equal(quote.price, 4.004);
  assert.equal(quote.previousClose, 4.033);
  assert.equal(quote.changePercent, -0.72);
  assert.equal(quote.volume, 2457501);
  assert.equal(quote.amount, 984225946);
  assert.equal(quote.turnoverRate, 0.45);
  assert.equal(quote.shares, 54810487808);
  assert.equal(quote.marketValue, 219461193183);
});

test('fetchQuotes requests the whole watchlist in one call', async () => {
  const calls = [];
  const secondEtf = { code: '159915', name: '创业板ETF易方达', category: '宽基核心', tone: 'growth' };
  const quotes = await fetchQuotes([etf, secondEtf], {
    retries: 0,
    fetchImpl: async (url) => {
      calls.push(url);
      return new Response(JSON.stringify({
        rc: 0,
        data: {
          diff: [
            { f12: etf.code, f14: etf.name, f2: 4.004, f20: 4004, f124: 1795573202 },
            { f12: secondEtf.code, f14: secondEtf.name, f2: 2.278, f20: 2278, f124: 1795573203 }
          ]
        }
      }), { status: 200 });
    }
  });
  assert.deepEqual(quotes.map((quote) => quote.code), [etf.code, secondEtf.code]);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0]);
  assert.equal(url.pathname, '/api/qt/ulist.np/get');
  assert.equal(url.searchParams.get('secids'), `1.${etf.code},0.${secondEtf.code}`);
});

test('fetchQuote falls back to the history host after a socket disconnect', async () => {
  const calls = [];
  const quote = await fetchQuote(etf, {
    retries: 0,
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.startsWith('https://push2.eastmoney.com')) {
        const cause = new Error('other side closed');
        cause.code = 'UND_ERR_SOCKET';
        throw new TypeError('fetch failed', { cause });
      }
      return new Response(JSON.stringify({
        rc: 0,
        data: { f43: 2280, f58: etf.name, f59: 3, f86: 1795572732 }
      }), { status: 200 });
    }
  });
  assert.equal(quote.price, 2.28);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].startsWith('https://push2his.eastmoney.com/'));
});

test('fetchQuote preserves the socket error code when every host fails', async () => {
  await assert.rejects(fetchQuote(etf, {
    retries: 0,
    fetchImpl: async () => {
      const cause = new Error('other side closed');
      cause.code = 'UND_ERR_SOCKET';
      throw new TypeError('fetch failed', { cause });
    }
  }), /UND_ERR_SOCKET/);
});

test('parseKlines converts CSV rows to ascending daily bars', () => {
  const bars = parseKlines(etf, {
    klines: [
      '2026-11-18,4.059,4.058,4.065,4.023,18843618,7639193014.000,1.04,0.40,0.016,3.79',
      '2026-11-19,4.046,4.060,4.072,4.013,27909417,11293465472.000,1.45,0.05,0.002,5.62'
    ]
  });
  assert.equal(bars.length, 2);
  assert.equal(bars[1].date, '2026-11-19');
  assert.equal(bars[1].close, 4.06);
  assert.equal(bars[1].amount, 11293465472);
});

test('parseTrends maps minute rows', () => {
  const trends = parseTrends(etf, {
    trends: ['2026-11-19 09:30,4.062,4.060,100,406000,0,0,4.0600']
  });
  assert.deepEqual(trends[0], {
    code: '510300',
    time: '2026-11-19 09:30',
    price: 4.062,
    average: 4.06,
    volume: 100,
    amount: 406000
  });
});

test('optional numeric fields preserve zero and reject missing or invalid values', () => {
  assert.equal(parseOptionalNumber('0', { nonNegative: true }), 0);
  assert.equal(parseOptionalNumber('', { nonNegative: true }), null);
  assert.equal(parseOptionalNumber('-', { nonNegative: true }), null);
  assert.equal(parseOptionalNumber('NaN', { nonNegative: true }), null);
  assert.equal(parseOptionalNumber('-1', { nonNegative: true }), null);
  assert.equal(parseOptionalNumber('-1'), -1);

  const quote = parseQuote(etf, {
    f43: 4060, f44: 4072, f45: 4013, f46: 4046,
    f47: '0', f48: '-', f58: etf.name, f59: 3,
    f60: 4058, f84: '', f86: 1795075898,
    f168: 'NaN', f169: 2, f170: 5
  });
  assert.equal(quote.volume, 0);
  assert.equal(quote.amount, null);
  assert.equal(quote.shares, null);
  assert.equal(quote.turnoverRate, null);

  const bars = parseKlines(etf, {
    klines: ['2026-11-19,4.046,4.060,4.072,4.013,0,-,1.45,,0.002,-1']
  });
  assert.equal(bars[0].volume, 0);
  assert.equal(bars[0].amount, null);
  assert.equal(bars[0].changePercent, null);
  assert.equal(bars[0].turnoverRate, null);
});
