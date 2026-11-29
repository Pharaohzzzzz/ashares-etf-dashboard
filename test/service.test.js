'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase } = require('../server/db');
const { MarketService } = require('../server/service');
const { ETFS } = require('../config/etfs');

function createBars(count = 25) {
  return Array.from({ length: count }, (_, index) => {
    const day = String(index + 1).padStart(2, '0');
    return {
      date: `2026-10-${day}`,
      open: 4,
      close: 4 + index * 0.01,
      high: 4.1,
      low: 3.9,
      volume: 100,
      amount: 100,
      amplitude: 1,
      changePercent: 1,
      change: 0.01,
      turnoverRate: 1
    };
  });
}

function createConsecutiveBars(count) {
  const start = Date.UTC(2025, 0, 2);
  return Array.from({ length: count }, (_, index) => ({
    date: new Date(start + index * 86400000).toISOString().slice(0, 10),
    open: 4,
    close: 4 + index * 0.001,
    rawClose: 5 + index * 0.001,
    high: 4.1,
    low: 3.9,
    volume: 100,
    amount: 100,
    amplitude: 1,
    changePercent: 1,
    change: 0.01,
    turnoverRate: 1
  }));
}

function createBarsEnding(endDate, count) {
  const end = Date.parse(`${endDate}T00:00:00Z`);
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(end - (count - index - 1) * 86400000)
      .toISOString()
      .slice(0, 10);
    return {
      date,
      open: 4,
      close: 4 + index * 0.001,
      rawClose: 5 + index * 0.001,
      high: 4.1,
      low: 3.9,
      volume: 100,
      amount: 100,
      amplitude: 1,
      changePercent: 1,
      change: 0.01,
      turnoverRate: 1
    };
  });
}

async function mockOfficialIopv(etf) {
  return {
    code: etf.code,
    name: etf.name,
    marketPrice: 4,
    iopv: 4,
    tradeDate: '2026-10-26',
    dataTime: '2026-10-26 15:00:00',
    observedAt: '2026-10-26T07:00:00.000Z',
    source: '上交所',
    sourceKind: 'official',
    sourceUrl: 'https://www.sse.com.cn/',
    series: []
  };
}

async function mockSupplementaryIopv(etfs) {
  return new Map(etfs.map((etf) => [etf.code, {
    code: etf.code,
    marketPrice: 4,
    iopv: 4,
    tradeDate: '2026-10-26',
    dataTime: '2026-10-26 15:00:00',
    observedAt: '2026-10-26T07:00:00.000Z',
    source: '东方财富（补充）',
    sourceKind: 'supplementary',
    sourceUrl: 'https://quote.eastmoney.com/'
  }]));
}

test('summary calculates ratio, returns, shares and a broad resonance candidate', () => {
  const db = createDatabase(':memory:');
  db.upsertBars('510300', createBars());
  db.saveSnapshot({
    code: '510300', price: 4.4, previousClose: 4.3, change: 0.1,
    changePercent: 2, open: 4.3, high: 4.4, low: 4.2, volume: 300,
    amount: 300, turnoverRate: 3, shares: 1200, marketValue: 5000,
    timestamp: Date.parse('2026-10-26T07:00:00Z') / 1000
  }, '2026-10-26', '2026-10-26T07:00:00.000Z');
  db.saveSnapshot({
    code: '510300', price: 4.2, previousClose: 4.1, change: 0.1,
    changePercent: 2, open: 4.1, high: 4.2, low: 4.0, volume: 100,
    amount: 100, turnoverRate: 1, shares: 1000, marketValue: 4000,
    timestamp: Date.parse('2026-10-25T07:00:00Z') / 1000
  }, '2026-10-25', '2026-10-25T07:00:00.000Z');
  db.saveShareHistory([
    { code: '510300', tradeDate: '2026-10-25', shares: 1000, source: '上交所' },
    { code: '510300', tradeDate: '2026-10-26', shares: 1200, source: '上交所' }
  ], '2026-10-26T08:00:00.000Z');
  const service = new MarketService({
    db,
    now: () => new Date('2026-10-26T08:00:00.000Z')
  });
  const summary = service.getSummary();
  const row = summary.etfs.find((etf) => etf.code === '510300');
  assert.equal(row.volumeRatio, 3);
  assert.equal(row.quoteShares, 1200);
  assert.equal(row.shares, 1200);
  assert.equal(row.sharesSource, '上交所');
  assert.equal(row.shareDelta, 200);
  assert.equal(row.signals.some((signal) => signal.key === 'volume'), true);
  assert.equal(summary.totalAmount, 300);
  assert.deepEqual(summary.amountCoverage, { available: 1, total: 14 });
  db.close();
});

test('summary keeps the anomaly score and level after evaluation removal', () => {
  const db = createDatabase(':memory:');
  const bars = createConsecutiveBars(31);
  bars.at(-1).amount = 300;
  db.upsertBars('510300', bars);
  db.saveSnapshot({
    code: '510300', price: 4.2, previousClose: 4.1, change: 0.1,
    changePercent: 2, open: 4.1, high: 4.2, low: 4, volume: 300,
    amount: 300, turnoverRate: 3, shares: 1300, marketValue: 5460,
    timestamp: 1795114800
  }, bars.at(-1).date, '2026-11-20T07:00:00.000Z');
  db.saveShareHistory(bars.map((bar, index) => ({
    code: '510300',
    tradeDate: bar.date,
    shares: 100000 + index * 100,
    source: '上交所'
  })), '2026-11-20T08:00:00.000Z');
  const service = new MarketService({
    db,
    now: () => new Date('2026-11-20T08:00:00.000Z')
  });

  const row = service.getSummary().etfs.find((etf) => etf.code === '510300');
  assert.equal(row.scoreStatus, 'ready');
  assert.ok(Number.isFinite(row.score));
  assert.match(row.scoreLevel.label, /观察|活跃异动|高强度异动/);
  assert.equal(row.scoreComponents.length, 4);
  db.close();
});

test('summary excludes missing amounts from totals while preserving valid zero', () => {
  const db = createDatabase(':memory:');
  const quote = {
    code: '510300', price: 4, previousClose: 4, change: 0,
    changePercent: 0, open: 4, high: 4, low: 4, volume: 0,
    amount: 0, turnoverRate: 0, shares: 1000, marketValue: 4000,
    timestamp: Date.parse('2026-11-19T07:00:00Z') / 1000
  };
  db.saveSnapshot(quote, '2026-11-19', '2026-11-19T07:00:00.000Z');
  db.saveSnapshot({
    ...quote,
    code: '159919',
    amount: null,
    timestamp: Date.parse('2026-11-19T07:00:01Z') / 1000
  }, '2026-11-19', '2026-11-19T07:00:01.000Z');
  const service = new MarketService({
    db,
    now: () => new Date('2026-11-20T00:00:00.000Z')
  });
  const summary = service.getSummary();
  assert.equal(summary.totalAmount, 0);
  assert.deepEqual(summary.amountCoverage, { available: 1, total: 14 });
  db.close();
});

test('refreshQuotes uses the batch provider without per-ETF requests', async () => {
  const db = createDatabase(':memory:');
  let batchCalls = 0;
  let singleCalls = 0;
  const service = new MarketService({
    db,
    quoteBatchProvider: async (etfs) => {
      batchCalls += 1;
      return etfs.map((etf) => ({
        code: etf.code,
        name: etf.name,
        price: 4,
        previousClose: 4,
        change: 0,
        changePercent: 0,
        open: 4,
        high: 4,
        low: 4,
        volume: 100,
        amount: 100,
        turnoverRate: 1,
        shares: 1000,
        marketValue: 4000,
        timestamp: Date.parse('2026-10-26T07:00:00Z') / 1000
      }));
    },
    quoteProvider: async () => {
      singleCalls += 1;
      throw new Error('single quote provider should not run');
    },
    officialIopvProvider: mockOfficialIopv,
    supplementaryIopvProvider: mockSupplementaryIopv,
    now: () => new Date('2026-10-26T08:00:00.000Z')
  });
  const summary = await service.refreshQuotes();
  assert.equal(batchCalls, 1);
  assert.equal(singleCalls, 0);
  assert.equal(summary.quoteStatus, 'ok');
  assert.equal(summary.freshCount, ETFS.length);
  db.close();
});

test('a transient quote failure keeps recent snapshots fresh until they age out', () => {
  const db = createDatabase(':memory:');
  let now = new Date('2026-10-26T06:51:00.000Z');
  db.saveTradingCalendar([{
    date: '2026-10-26',
    isTrading: true,
    exchangeStatus: '1',
    name: null
  }], { source: '深交所', fetchedAt: '2026-10-26T06:45:00.000Z' });
  for (const etf of ETFS) {
    db.saveSnapshot({
      code: etf.code,
      price: 4,
      previousClose: 4,
      change: 0,
      changePercent: 0,
      open: 4,
      high: 4,
      low: 4,
      volume: 100,
      amount: 100,
      turnoverRate: 1,
      shares: 1000,
      marketValue: 4000,
      timestamp: Date.parse('2026-10-26T06:50:00Z') / 1000
    }, '2026-10-26', '2026-10-26T06:50:01.000Z');
    db.recordFetchStatus(etf.code, 'quote', {
      status: 'error',
      attemptedAt: '2026-10-26T06:50:30.000Z',
      successAt: '2026-10-26T06:50:01.000Z',
      error: 'fetch failed: UND_ERR_SOCKET'
    });
  }
  const service = new MarketService({ db, now: () => now });
  const recent = service.getSummary();
  assert.equal(recent.quoteStatus, 'ok');
  assert.equal(recent.staleCount, 0);
  assert.ok(recent.etfs.every((row) => (
    row.quoteStatus === 'fresh' &&
    !row.isStale &&
    /UND_ERR_SOCKET/.test(row.refreshWarning)
  )));

  now = new Date('2026-10-26T06:55:00.000Z');
  const aged = service.getSummary();
  assert.equal(aged.quoteStatus, 'error');
  assert.equal(aged.staleCount, ETFS.length);
  assert.ok(aged.etfs.every((row) => row.quoteStatus === 'stale' && !row.refreshWarning));
  db.close();
});

test('refreshQuotes records provider failures without discarding successes', async () => {
  const db = createDatabase(':memory:');
  let call = 0;
  const service = new MarketService({
    db,
    quoteProvider: async (etf) => {
      call += 1;
      if (call > 2) throw new Error('mock failure');
      return {
        code: etf.code, price: 1, previousClose: 1, change: 0,
        changePercent: 0, open: 1, high: 1, low: 1, volume: 1,
        amount: 1, turnoverRate: 0, shares: 1, marketValue: 1,
        timestamp: Date.parse('2026-10-26T07:00:00Z') / 1000
      };
    },
    officialIopvProvider: mockOfficialIopv,
    supplementaryIopvProvider: mockSupplementaryIopv,
    calendarProvider: async (date) => ({
      month: '2026-10',
      source: '深交所',
      sourceUrl: 'https://www.szse.cn/aboutus/calendar/',
      rows: [{
        date: '2026-10-26',
        isTrading: true,
        exchangeStatus: '1',
        name: null
      }]
    }),
    now: () => new Date('2026-10-26T08:00:00.000Z')
  });
  const summary = await service.refreshQuotes();
  assert.equal(summary.etfs.length, ETFS.length);
  assert.equal(summary.quoteStatus, 'partial');
  assert.equal(summary.staleCount, ETFS.length - 2);
  assert.equal(
    summary.logs.find((log) => log.scope === 'quotes')?.status,
    'partial'
  );
  db.close();
});

test('thirteen quote failures and one success are reported as partial data anomaly', async () => {
  const db = createDatabase(':memory:');
  const service = new MarketService({
    db,
    quoteProvider: async (etf) => {
      if (etf.code !== ETFS[0].code) throw new Error('mock quote failure');
      return {
        code: etf.code, price: 4, previousClose: 4, change: 0,
        changePercent: 0, open: 4, high: 4, low: 4, volume: 0,
        amount: 0, turnoverRate: 0, shares: 1000, marketValue: 4000,
        timestamp: Date.parse('2026-10-26T07:00:00Z') / 1000
      };
    },
    officialIopvProvider: mockOfficialIopv,
    supplementaryIopvProvider: mockSupplementaryIopv,
    now: () => new Date('2026-10-26T08:00:00.000Z')
  });
  const summary = await service.refreshQuotes();
  assert.equal(summary.etfs.length, ETFS.length);
  assert.equal(summary.quoteStatus, 'partial');
  assert.equal(summary.quoteStatusLabel, '部分数据异常');
  assert.equal(summary.freshCount, 1);
  assert.equal(summary.staleCount, 13);
  assert.equal(summary.etfs.filter((row) => row.quoteStatus === 'missing').length, 13);
  assert.ok(summary.etfs.every((row) => (
    'capturedAt' in row &&
    'dataTime' in row &&
    'quoteStatus' in row &&
    'staleness' in row &&
    'isStale' in row
  )));
  db.close();
});

test('a few rows older than the latest quote are marked stale individually', () => {
  const db = createDatabase(':memory:');
  const quote = {
    price: 4, previousClose: 4, change: 0, changePercent: 0,
    open: 4, high: 4, low: 4, volume: 100, amount: 100,
    turnoverRate: 0, shares: 1000, marketValue: 4000
  };
  db.saveSnapshot({
    ...quote,
    code: '510300',
    timestamp: Date.parse('2026-11-19T07:00:00.000Z') / 1000
  }, '2026-11-19', '2026-11-19T07:00:01.000Z');
  db.saveSnapshot({
    ...quote,
    code: '159919',
    timestamp: Date.parse('2026-11-18T07:00:00.000Z') / 1000
  }, '2026-11-18', '2026-11-18T07:00:01.000Z');
  const service = new MarketService({
    db,
    now: () => new Date('2026-11-20T01:00:00.000Z')
  });
  const summary = service.getSummary();
  const current = summary.etfs.find((row) => row.code === '510300');
  const older = summary.etfs.find((row) => row.code === '159919');
  assert.equal(current.isStale, false);
  assert.equal(current.quoteStatus, 'fresh');
  assert.equal(older.isStale, true);
  assert.equal(older.quoteStatus, 'stale');
  assert.match(older.staleness, /最新交易日/);
  assert.equal(summary.quoteStatus, 'partial');
  assert.equal(summary.oldestDataTime, '2026-11-18T07:00:00.000Z');
  assert.equal(summary.latestDataTime, '2026-11-19T07:00:00.000Z');
  assert.equal(summary.totalAmount, 100);
  assert.equal(summary.quoteAsOfDate, '2026-11-19');
  assert.equal(db.saveSnapshot({
    ...quote,
    code: '510300',
    timestamp: Date.parse('2026-11-19T06:00:00.000Z') / 1000
  }, '2026-11-19', '2026-11-20T01:00:00.000Z'), false);
  assert.equal(service.getSummary().etfs.find((row) => row.code === '510300').dataTime, current.dataTime);
  db.close();
});

test('invalid code returns no detail', () => {
  const db = createDatabase(':memory:');
  const service = new MarketService({ db });
  assert.equal(service.getDetail('000000'), null);
  db.close();
});

test('initialization continues when one ETF history request fails', async () => {
  const db = createDatabase(':memory:');
  const service = new MarketService({
    db,
    klineProvider: async (etf) => {
      if (etf.code === '510050') throw new Error('mock history failure');
      return createBars(1);
    },
    quoteProvider: async (etf) => ({
      code: etf.code, price: 1, previousClose: 1, change: 0,
      changePercent: 0, open: 1, high: 1, low: 1, volume: 1,
      amount: 1, turnoverRate: 0, shares: 1, marketValue: 1,
      timestamp: Date.parse('2026-10-26T07:00:00Z') / 1000
    }),
    sseShareProvider: async () => new Map(),
    szseShareProvider: async () => new Map(),
    officialIopvProvider: mockOfficialIopv,
    supplementaryIopvProvider: mockSupplementaryIopv,
    calendarProvider: async () => ({
      month: '2026-10',
      source: '深交所',
      sourceUrl: 'https://www.szse.cn/aboutus/calendar/',
      rows: [{
        date: '2026-10-26',
        isTrading: true,
        exchangeStatus: '1',
        name: null
      }]
    }),
    now: () => new Date('2026-10-26T08:00:00.000Z')
  });
  await service.initialize({ force: true });
  assert.equal(db.getLatestSnapshots().length, 14);
  assert.equal(service.getSummary().etfs.length, 14);
  db.close();
});

test('startup reconciles a new quote date over 520 bars and an official share gap', async () => {
  const db = createDatabase(':memory:');
  const fullBars = createBarsEnding('2026-11-19', 520);
  const oldBars = fullBars.slice(0, -5);
  const missingShareDate = '2026-11-18';
  for (const etf of ETFS) db.upsertBars(etf.code, oldBars);
  for (const etf of ETFS) {
    db.saveShareHistory(fullBars
      .slice(-251)
      .filter((bar) => bar.date !== missingShareDate)
      .map((bar, index) => ({
        code: etf.code,
        tradeDate: bar.date,
        shares: 100000 + index * 100,
        source: etf.code.startsWith('1') ? '深交所' : '上交所'
      })));
  }
  const requestedDates = fullBars.slice(-251).map((bar) => bar.date);
  for (const exchange of ['SSE', 'SZSE']) {
    db.markOfficialShareSyncDates(
      exchange,
      requestedDates.filter((date) => date !== missingShareDate)
    );
  }

  const quoteTimestamp = Date.parse('2026-11-19T07:00:00.000Z') / 1000;
  const historyCalls = [];
  const sseCalls = [];
  const szseCalls = [];
  const service = new MarketService({
    db,
    quoteProvider: async (etf) => ({
      code: etf.code,
      price: 4.4,
      previousClose: 4.3,
      change: 0.1,
      changePercent: 2,
      open: 4.3,
      high: 4.4,
      low: 4.2,
      volume: 100,
      amount: 100,
      turnoverRate: 1,
      shares: 2000,
      marketValue: 4000,
      timestamp: quoteTimestamp
    }),
    klineProvider: async (etf) => {
      historyCalls.push(etf.code);
      return fullBars;
    },
    sseShareProvider: async (date) => {
      sseCalls.push(date);
      return new Map(ETFS
        .filter((etf) => !etf.code.startsWith('1'))
        .map((etf) => [etf.code, 150000]));
    },
    szseShareProvider: async (codes, date) => {
      szseCalls.push(date);
      return new Map(codes.map((code) => [code, 150000]));
    },
    szseRangeProvider: async () => [],
    officialIopvProvider: mockOfficialIopv,
    supplementaryIopvProvider: mockSupplementaryIopv,
    calendarProvider: async () => ({
      month: '2026-11',
      source: '深交所',
      sourceUrl: 'https://www.szse.cn/aboutus/calendar/',
      rows: [{
        date: '2026-11-20',
        isTrading: true,
        exchangeStatus: '1',
        name: null
      }]
    }),
    now: () => new Date('2026-11-20T10:00:00.000Z')
  });

  await service.initialize();
  assert.equal(historyCalls.length, ETFS.length);
  assert.deepEqual(sseCalls, [missingShareDate]);
  assert.deepEqual(szseCalls, [missingShareDate]);
  assert.ok(db.getOfficialShareHistory('510300', 251)
    .some((row) => row.tradeDate === missingShareDate));

  const historyTask = db.getSyncTask('history');
  assert.equal(historyTask.status, 'success');
  assert.equal(historyTask.lastSuccessDate, '2026-11-19');
  assert.deepEqual(historyTask.failedDates, []);
  const status = service.getDataStatus();
  assert.equal(status.dates.quoteDate, '2026-11-19');
  assert.equal(status.dates.barDate, '2026-11-19');
  assert.equal(status.dates.officialShareDate, '2026-11-19');
  assert.equal(status.tasks.shares.lastSuccessDate, '2026-11-19');
  db.close();
});

test('official previous-day shares populate ETF share delta immediately', async () => {
  const db = createDatabase(':memory:');
  db.upsertBars('510300', [
    {
      date: '2026-11-17', open: 4, close: 4.05, high: 4.1, low: 3.9,
      volume: 100, amount: 100, amplitude: 1, changePercent: 1,
      change: 0.01, turnoverRate: 1
    },
    {
      date: '2026-11-18', open: 4, close: 4.1, high: 4.2, low: 3.9,
      volume: 100, amount: 100, amplitude: 1, changePercent: 1,
      change: 0.01, turnoverRate: 1
    }
  ]);
  db.saveSnapshot({
    code: '510300', price: 4.2, previousClose: 4.1, change: 0.1,
    changePercent: 2, open: 4.1, high: 4.2, low: 4.0, volume: 100,
    amount: 100, turnoverRate: 1, shares: 1200, marketValue: 4000,
    timestamp: Date.parse('2026-11-19T07:00:00Z') / 1000
  }, '2026-11-19', '2026-11-19T07:00:00.000Z');
  const service = new MarketService({
    db,
    sseShareProvider: async (date) => new Map([['510300', date === '2026-11-19' ? 1200 : 1000]]),
    szseShareProvider: async () => new Map(),
    now: () => new Date('2026-11-20T00:00:00.000Z')
  });
  const result = await service.syncOfficialShareHistory('2026-11-19');
  const row = result.summary.etfs.find((etf) => etf.code === '510300');
  assert.equal(result.tradeDate, '2026-11-18');
  assert.equal(row.shares, 1200);
  assert.equal(row.sharesSource, '上交所');
  assert.equal(row.previousShares, 1000);
  assert.equal(row.previousShareSource, '上交所');
  assert.equal(row.shareDelta, 200);
  assert.equal(row.estimatedSubscription, null);
  assert.equal(row.shareMetricPriceSource, null);
  db.close();
});

test('pending current official shares never mix quote snapshot with prior official shares', () => {
  const db = createDatabase(':memory:');
  const bars = createBarsEnding('2026-11-20', 25);
  db.upsertBars('510300', bars);
  db.saveSnapshot({
    code: '510300', price: 4.2, previousClose: 4.1, change: 0.1,
    changePercent: 2, open: 4.1, high: 4.2, low: 4.0, volume: 100,
    amount: 100, turnoverRate: 1, shares: 1000001, marketValue: 4000,
    timestamp: 1795114800
  }, '2026-11-20', '2026-11-20T05:48:00.000Z');
  db.saveShareHistory([
    { code: '510300', tradeDate: '2026-11-18', shares: 900000, source: '上交所' },
    { code: '510300', tradeDate: '2026-11-19', shares: 1000000, source: '上交所' }
  ], '2026-11-20T00:00:00.000Z');
  const service = new MarketService({
    db,
    now: () => new Date('2026-11-20T05:48:00.000Z')
  });

  const summary = service.getSummary();
  const row = summary.etfs.find((etf) => etf.code === '510300');
  const previousClose = bars.find((bar) => bar.date === '2026-11-19').rawClose;

  assert.equal(row.tradeDate, '2026-11-20');
  assert.equal(row.quoteShares, 1000001);
  assert.equal(row.shares, null);
  assert.equal(row.sharesSource, null);
  assert.equal(row.officialShares, 1000000);
  assert.equal(row.officialShareDate, '2026-11-19');
  assert.equal(row.officialShareSource, '上交所');
  assert.equal(row.previousOfficialShares, 1000000);
  assert.equal(row.previousOfficialShareDate, '2026-11-19');
  assert.equal(row.shareDelta, null);
  assert.equal(row.estimatedSubscription, null);
  assert.equal(row.shareMetricStatus, 'pending');
  assert.equal(row.latestOfficialShareDelta, 100000);
  assert.equal(row.latestOfficialShareDeltaDate, '2026-11-19');
  assert.equal(row.latestOfficialPreviousShares, 900000);
  assert.equal(row.latestOfficialPreviousDate, '2026-11-18');
  assert.equal(row.latestOfficialEstimatedSubscription, 100000 * previousClose);
  assert.equal(row.latestOfficialMetricStatus, 'ready');
  assert.equal(row.signals.some((signal) => signal.key === 'share-up'), false);
  assert.equal(summary.shareUpCount, 0);
  assert.equal(summary.shareMetricStatusCounts.pending >= 1, true);
  db.close();
});

test('current official shares become ready only from two continuous official records', () => {
  const db = createDatabase(':memory:');
  const bars = createBarsEnding('2026-11-20', 25);
  db.upsertBars('510300', bars);
  db.saveSnapshot({
    code: '510300', price: 4.2, previousClose: 4.1, change: 0.1,
    changePercent: 2, open: 4.1, high: 4.2, low: 4.0, volume: 100,
    amount: 100, turnoverRate: 1, shares: 1200001, marketValue: 4000,
    timestamp: 1795114800
  }, '2026-11-20', '2026-11-20T05:48:00.000Z');
  db.saveShareHistory([
    { code: '510300', tradeDate: '2026-11-19', shares: 1000000, source: '上交所' },
    { code: '510300', tradeDate: '2026-11-20', shares: 1200000, source: '上交所' }
  ], '2026-11-20T10:00:00.000Z');
  const service = new MarketService({
    db,
    now: () => new Date('2026-11-20T10:00:00.000Z')
  });

  const summary = service.getSummary();
  const row = summary.etfs.find((etf) => etf.code === '510300');
  const close = bars.find((bar) => bar.date === '2026-11-20').rawClose;

  assert.equal(row.quoteShares, 1200001);
  assert.equal(row.shares, 1200000);
  assert.equal(row.sharesSource, '上交所');
  assert.equal(row.previousOfficialShares, 1000000);
  assert.equal(row.previousOfficialShareDate, '2026-11-19');
  assert.equal(row.shareDelta, 200000);
  assert.equal(row.estimatedSubscription, 200000 * close);
  assert.equal(row.shareMetricStatus, 'ready');
  assert.equal(row.latestOfficialShareDelta, 200000);
  assert.equal(row.latestOfficialMetricStatus, 'ready');
  assert.equal(summary.shareUpCount, 1);
  assert.equal(summary.shareUpAsOfDate, '2026-11-20');
  db.close();
});

test('quote refresh preserves a same-day official share record and ready status', async () => {
  const db = createDatabase(':memory:');
  const bars = createBarsEnding('2026-11-20', 25);
  db.upsertBars('510300', bars);
  db.saveShareHistory([
    { code: '510300', tradeDate: '2026-11-19', shares: 1000000, source: '上交所' },
    { code: '510300', tradeDate: '2026-11-20', shares: 1200000, source: '上交所' }
  ], '2026-11-20T10:00:00.000Z');
  const service = new MarketService({
    db,
    quoteProvider: async (etf) => ({
      code: etf.code, price: 4.2, previousClose: 4.1, change: 0.1,
      changePercent: 2, open: 4.1, high: 4.2, low: 4.0, volume: 100,
      amount: 100, turnoverRate: 1,
      shares: etf.code === '510300' ? 1200001 : 1000,
      marketValue: 4000, timestamp: 1795114800
    }),
    officialIopvProvider: mockOfficialIopv,
    supplementaryIopvProvider: mockSupplementaryIopv,
    now: () => new Date('2026-11-20T05:48:00.000Z')
  });

  const summary = await service.refreshQuotes();
  const row = summary.etfs.find((etf) => etf.code === '510300');
  const record = db.getShareRecord('510300', '2026-11-20');

  assert.equal(record.shares, 1200000);
  assert.equal(record.source, '上交所');
  assert.equal(row.quoteShares, 1200001);
  assert.equal(row.shares, 1200000);
  assert.equal(row.shareDelta, 200000);
  assert.equal(row.shareMetricStatus, 'ready');
  db.close();
});

test('quote refresh keeps pending official metrics null and does not persist a pseudo delta', async () => {
  const db = createDatabase(':memory:');
  const bars = createBarsEnding('2026-11-20', 25);
  db.upsertBars('510300', bars);
  db.saveShareHistory([
    { code: '510300', tradeDate: '2026-11-18', shares: 900000, source: '上交所' },
    { code: '510300', tradeDate: '2026-11-19', shares: 1000000, source: '上交所' }
  ], '2026-11-20T00:00:00.000Z');
  const service = new MarketService({
    db,
    quoteProvider: async (etf) => ({
      code: etf.code, price: 4.2, previousClose: 4.1, change: 0.1,
      changePercent: 2, open: 4.1, high: 4.2, low: 4.0, volume: 100,
      amount: 100, turnoverRate: 1,
      shares: etf.code === '510300' ? 1000004 : 1000,
      marketValue: 4000, timestamp: 1795114800
    }),
    officialIopvProvider: mockOfficialIopv,
    supplementaryIopvProvider: mockSupplementaryIopv,
    now: () => new Date('2026-11-20T05:48:00.000Z')
  });

  const summary = await service.refreshQuotes();
  const row = summary.etfs.find((etf) => etf.code === '510300');
  const metric = db.raw.prepare(`
    SELECT shares, share_delta, estimated_subscription
    FROM daily_metrics
    WHERE code = '510300' AND trade_date = '2026-11-20'
  `).get();

  assert.equal(row.quoteShares, 1000004);
  assert.equal(row.shareMetricStatus, 'pending');
  assert.equal(row.shareDelta, null);
  assert.equal(row.estimatedSubscription, null);
  assert.equal(row.signals.some((signal) => signal.key === 'share-up'), false);
  assert.deepEqual({ ...metric }, {
    shares: null,
    share_delta: null,
    estimated_subscription: null
  });
  db.close();
});

test('a missing official trading day makes current share metrics insufficient', () => {
  const db = createDatabase(':memory:');
  const bars = createBarsEnding('2026-11-20', 25);
  db.upsertBars('510300', bars);
  db.saveSnapshot({
    code: '510300', price: 4.2, previousClose: 4.1, change: 0.1,
    changePercent: 2, open: 4.1, high: 4.2, low: 4.0, volume: 100,
    amount: 100, turnoverRate: 1, shares: 1000001, marketValue: 4000,
    timestamp: 1795114800
  }, '2026-11-20', '2026-11-20T05:48:00.000Z');
  db.saveShareHistory([
    { code: '510300', tradeDate: '2026-11-18', shares: 900000, source: '上交所' },
    { code: '510300', tradeDate: '2026-11-20', shares: 1200000, source: '上交所' }
  ], '2026-11-20T10:00:00.000Z');
  const service = new MarketService({
    db,
    now: () => new Date('2026-11-20T10:00:00.000Z')
  });

  const row = service.getSummary().etfs.find((etf) => etf.code === '510300');
  assert.equal(row.shareMetricStatus, 'insufficient');
  assert.equal(row.shareDelta, null);
  assert.equal(row.estimatedSubscription, null);
  assert.equal(row.signals.some((signal) => signal.key === 'share-up'), false);
  db.close();
});

test('a later official share sync turns the same pending date ready without restart', async () => {
  const db = createDatabase(':memory:');
  const bars = createBarsEnding('2026-11-20', 25);
  db.upsertBars('510300', bars);
  db.saveSnapshot({
    code: '510300', price: 4.2, previousClose: 4.1, change: 0.1,
    changePercent: 2, open: 4.1, high: 4.2, low: 4.0, volume: 100,
    amount: 100, turnoverRate: 1, shares: 1000001, marketValue: 4000,
    timestamp: 1795114800
  }, '2026-11-20', '2026-11-20T05:48:00.000Z');
  db.saveShareHistory([
    { code: '510300', tradeDate: '2026-11-18', shares: 900000, source: '上交所' },
    { code: '510300', tradeDate: '2026-11-19', shares: 1000000, source: '上交所' }
  ], '2026-11-20T00:00:00.000Z');
  const sseEtfs = ETFS.filter((etf) => etf.code.startsWith('5'));
  const szseEtfs = ETFS.filter((etf) => etf.code.startsWith('1'));
  const service = new MarketService({
    db,
    sseShareProvider: async (date) => new Map(sseEtfs.map((etf) => [
      etf.code,
      etf.code === '510300' && date === '2026-11-20' ? 1200000 : 1000000
    ])),
    szseShareProvider: async (codes) => new Map(codes.map((code) => [code, 1000000])),
    now: () => new Date('2026-11-20T10:00:00.000Z')
  });

  const before = service.getSummary().etfs.find((etf) => etf.code === '510300');
  assert.equal(before.shareMetricStatus, 'pending');
  await service.syncOfficialShareHistory('2026-11-20', { historyDays: 2 });
  const after = service.getSummary().etfs.find((etf) => etf.code === '510300');

  assert.equal(after.shareMetricStatus, 'ready');
  assert.equal(after.shares, 1200000);
  assert.equal(after.shareDelta, 200000);
  assert.equal(after.estimatedSubscription, 200000 * bars.at(-1).rawClose);
  db.close();
});

test('manual refresh triggers official share gap recovery after quotes', async () => {
  const db = createDatabase(':memory:');
  const bars = createBarsEnding('2026-11-20', 2);
  for (const etf of ETFS) db.upsertBars(etf.code, bars);
  db.saveShareHistory([
    { code: '510300', tradeDate: '2026-11-19', shares: 1000000, source: '上交所' }
  ], '2026-11-20T00:00:00.000Z');
  const sseEtfs = ETFS.filter((etf) => etf.code.startsWith('5'));
  const szseEtfs = ETFS.filter((etf) => etf.code.startsWith('1'));
  const shareCalls = [];
  let quoteCalls = 0;
  const service = new MarketService({
    db,
    quoteProvider: async (etf) => {
      quoteCalls += 1;
      return {
        code: etf.code, price: 4.2, previousClose: 4.1, change: 0.1,
        changePercent: 2, open: 4.1, high: 4.2, low: 4.0, volume: 100,
        amount: 100, turnoverRate: 1, shares: 1000001, marketValue: 4000,
        timestamp: Date.parse('2026-11-20T07:00:00.000Z') / 1000
      };
    },
    sseShareProvider: async (date) => {
      shareCalls.push(`SSE:${date}`);
      return new Map(sseEtfs.map((etf) => [
        etf.code,
        etf.code === '510300' && date === '2026-11-20' ? 1200000 : 1000000
      ]));
    },
    szseShareProvider: async (codes, date) => {
      shareCalls.push(`SZSE:${date}`);
      return new Map(codes.map((code) => [code, 1000000]));
    },
    officialIopvProvider: mockOfficialIopv,
    supplementaryIopvProvider: mockSupplementaryIopv,
    now: () => new Date('2026-11-20T10:00:00.000Z')
  });

  const summary = await service.refreshAllData();
  const row = summary.etfs.find((etf) => etf.code === '510300');
  assert.equal(quoteCalls, ETFS.length);
  assert.ok(shareCalls.includes('SSE:2026-11-20'));
  assert.ok(shareCalls.includes('SZSE:2026-11-20'));
  assert.equal(row.shareMetricStatus, 'ready');
  assert.equal(row.shares, 1200000);
  db.close();
});

test('official share sync status distinguishes waiting, failure and history gaps', async () => {
  const db = createDatabase(':memory:');
  const bars = createBarsEnding('2026-11-20', 2);
  for (const etf of ETFS) db.upsertBars(etf.code, bars);
  db.saveSnapshot({
    code: '510300', price: 4.2, previousClose: 4.1, change: 0.1,
    changePercent: 2, open: 4.1, high: 4.2, low: 4.0, volume: 100,
    amount: 100, turnoverRate: 1, shares: 1000001, marketValue: 4000,
    timestamp: Date.parse('2026-11-20T07:00:00.000Z') / 1000
  }, '2026-11-20', '2026-11-20T07:00:00.000Z');
  let mode = 'empty';
  const service = new MarketService({
    db,
    sseShareProvider: async () => {
      if (mode === 'error') throw new Error('mock exchange timeout');
      return new Map();
    },
    szseShareProvider: async () => new Map(),
    now: () => new Date('2026-11-20T10:00:00.000Z')
  });

  await service.syncOfficialShareHistory('2026-11-20', { historyDays: 1 });
  let status = service.getOfficialShareSyncStatus();
  assert.equal(status.state, 'waiting');
  assert.equal(status.targetDate, '2026-11-20');
  assert.equal(status.exchanges.SSE.actualCount, 0);
  assert.ok(status.lastAttemptAt);
  assert.ok(status.nextRetryAt);
  assert.match(status.message, /等待自动抓取/);
  assert.equal(db.getSyncTask('shares').status, 'pending');

  mode = 'error';
  await service.syncOfficialShareHistory('2026-11-20', { historyDays: 1 });
  status = service.getOfficialShareSyncStatus();
  assert.equal(status.state, 'failed');
  assert.equal(status.exchanges.SSE.status, 'failed');
  assert.match(status.exchanges.SSE.message, /timeout/);
  assert.equal(db.getSyncTask('shares').status, 'error');

  const sseCodes = ETFS.filter((etf) => etf.code.startsWith('5')).map((etf) => etf.code);
  const szseCodes = ETFS.filter((etf) => etf.code.startsWith('1')).map((etf) => etf.code);
  db.saveOfficialShareDay({
    exchange: 'SSE',
    tradeDate: '2026-11-20',
    entries: sseCodes.map((code) => ({
      code, tradeDate: '2026-11-20', shares: 1000, source: '上交所'
    })),
    expectedCodes: sseCodes,
    fetchedAt: '2026-11-20T10:10:00.000Z'
  });
  db.saveOfficialShareDay({
    exchange: 'SZSE',
    tradeDate: '2026-11-20',
    entries: szseCodes.map((code) => ({
      code, tradeDate: '2026-11-20', shares: 1000, source: '深交所'
    })),
    expectedCodes: szseCodes,
    fetchedAt: '2026-11-20T10:10:00.000Z'
  });
  status = service.getOfficialShareSyncStatus();
  assert.equal(status.state, 'incomplete');
  assert.equal(status.needsRetry, true);
  assert.ok(status.nextRetryAt);
  assert.equal(status.history.status, 'partial');
  assert.ok(status.history.missingRecentDates.includes('2026-11-19'));
  db.close();
});

test('weekend retry backfills the previous quote trading day', async () => {
  const db = createDatabase(':memory:');
  const bars = createBarsEnding('2026-11-20', 2);
  for (const etf of ETFS) db.upsertBars(etf.code, bars);
  db.saveSnapshot({
    code: '510300', price: 4.2, previousClose: 4.1, change: 0.1,
    changePercent: 2, open: 4.1, high: 4.2, low: 4.0, volume: 100,
    amount: 100, turnoverRate: 1, shares: 1000001, marketValue: 4000,
    timestamp: Date.parse('2026-11-20T07:00:00.000Z') / 1000
  }, '2026-11-20', '2026-11-20T07:00:00.000Z');
  db.startSyncTask('shares', {
    targetDates: ['2026-11-20'],
    attemptedAt: '2026-11-20T13:00:00.000Z'
  });
  db.finishSyncTask('shares', {
    status: 'partial',
    failedDates: ['2026-11-20'],
    message: '周五晚发布',
    attemptedAt: '2026-11-20T13:00:00.000Z'
  });
  const sseEtfs = ETFS.filter((etf) => etf.code.startsWith('5'));
  const szseEtfs = ETFS.filter((etf) => etf.code.startsWith('1'));
  const requested = [];
  let now = new Date('2026-11-20T23:59:59.000Z');
  const service = new MarketService({
    db,
    sseShareProvider: async (date) => {
      requested.push(date);
      return new Map(sseEtfs.map((etf) => [etf.code, 1000]));
    },
    szseShareProvider: async (codes, date) => {
      requested.push(date);
      return new Map(codes.map((code) => [code, 1000]));
    },
    calendarProvider: async () => ({
      month: '2026-11',
      source: '深交所',
      sourceUrl: 'https://www.szse.cn/aboutus/calendar/',
      rows: [{
        date: '2026-11-21',
        isTrading: false,
        exchangeStatus: '0',
        name: '周末'
      }]
    }),
    now: () => now
  });
  await service.ensureTradingCalendar({ force: true });

  assert.equal(await service.retryPendingOfficialShares(), null);
  assert.deepEqual(requested, []);
  assert.equal(service.getOfficialShareSyncStatus().nextRetryAt, '2026-11-21T00:00:00.000Z');
  now = new Date('2026-11-21T00:00:00.000Z');
  const result = await service.retryPendingOfficialShares();
  assert.ok(result);
  assert.ok(requested.includes('2026-11-20'));
  assert.equal(service.getOfficialShareSyncStatus().state, 'ready');
  db.close();
});

test('official history backfill covers the 250-day analytics window and stays idempotent', async () => {
  const db = createDatabase(':memory:');
  const bars = createConsecutiveBars(251);
  db.upsertBars('510300', bars);
  const lastDate = bars.at(-1).date;
  db.saveSnapshot({
    code: '510300', price: 4.4, previousClose: 4.3, change: 0.1,
    changePercent: 2, open: 4.3, high: 4.4, low: 4.2, volume: 100,
    amount: 100, turnoverRate: 1, shares: 2000, marketValue: 4000,
    timestamp: 1795114800
  }, lastDate, `${lastDate}T07:00:00.000Z`);
  const sseAttempts = [];
  let rangeCalls = 0;
  const sseEtfs = ETFS.filter((etf) => etf.code.startsWith('5'));
  const szseEtfs = ETFS.filter((etf) => etf.code.startsWith('1'));
  const service = new MarketService({
    db,
    sseShareProvider: async (date) => {
      sseAttempts.push(date);
      return new Map(sseEtfs.map((etf) => [etf.code, 1000 + sseAttempts.length]));
    },
    szseRangeProvider: async () => {
      rangeCalls += 1;
      return bars.flatMap((bar) => szseEtfs.map((etf) => ({
        code: etf.code,
        tradeDate: bar.date,
        shares: 900 + sseAttempts.length,
        source: '深交所'
      })));
    },
    now: () => new Date('2026-11-20T00:00:00.000Z')
  });

  const first = await service.syncOfficialShareHistory(lastDate);
  assert.equal(first.requestedDates.length, 251);
  assert.equal(sseAttempts.length, 251);
  assert.equal(rangeCalls, 3);
  assert.equal(db.countOfficialShareHistory('510300'), 251);
  assert.equal(db.recentLogs(1)[0].status, 'success');

  const second = await service.syncOfficialShareHistory(lastDate);
  assert.equal(second.requestedDates.length, 251);
  assert.equal(sseAttempts.length, 251);
  assert.equal(rangeCalls, 3);
  assert.equal(db.countOfficialShareHistory('510300'), 251);
  db.close();
});

test('one failed exchange does not discard the other exchange share history', async () => {
  const db = createDatabase(':memory:');
  const bars = createConsecutiveBars(5);
  db.upsertBars('159919', bars);
  const lastDate = bars.at(-1).date;
  db.saveSnapshot({
    code: '159919', price: 4.4, previousClose: 4.3, change: 0.1,
    changePercent: 2, open: 4.3, high: 4.4, low: 4.2, volume: 100,
    amount: 100, turnoverRate: 1, shares: 1200, marketValue: 4000,
    timestamp: 1795114800
  }, lastDate, `${lastDate}T07:00:00.000Z`);
  const service = new MarketService({
    db,
    sseShareProvider: async () => {
      throw new Error('mock SSE failure');
    },
    szseRangeProvider: async (codes, startDate, endDate) => [{
      code: '159919',
      tradeDate: endDate,
      shares: 1200,
      source: '深交所'
    }],
    now: () => new Date('2026-11-20T00:00:00.000Z')
  });

  const result = await service.syncOfficialShareHistory(lastDate, { historyDays: 5 });
  assert.equal(result.entries.length, 1);
  assert.equal(result.failures.length, 10);
  assert.equal(db.countOfficialShareHistory('159919'), 1);
  assert.equal(
    db.getCompletedOfficialShareSyncDates('SZSE', result.requestedDates).size,
    0
  );
  assert.equal(
    db.getOfficialShareSyncRecord('SZSE', result.requestedDates.at(-1)).status,
    'partial'
  );
  assert.equal(db.recentLogs(1)[0].status, 'partial');
  db.close();
});

test('empty and partial official responses remain pending and retry to success', async () => {
  const db = createDatabase(':memory:');
  const bars = createConsecutiveBars(1);
  const date = bars[0].date;
  db.upsertBars('510300', bars);
  db.saveSnapshot({
    code: '510300', price: 4.4, previousClose: 4.3, change: 0.1,
    changePercent: 2, open: 4.3, high: 4.4, low: 4.2, volume: 100,
    amount: 100, turnoverRate: 1, shares: 2000, marketValue: 4000,
    timestamp: 1795114800
  }, date, `${date}T07:00:00.000Z`);
  const sseEtfs = ETFS.filter((etf) => etf.code.startsWith('5'));
  let mode = 'empty';
  const service = new MarketService({
    db,
    sseShareProvider: async () => {
      if (mode === 'empty') return new Map();
      if (mode === 'partial') return new Map([[sseEtfs[0].code, 1000]]);
      return new Map(sseEtfs.map((etf) => [etf.code, 1000]));
    },
    szseRangeProvider: async () => [],
    now: () => new Date('2026-11-20T00:00:00.000Z')
  });

  await service.syncOfficialShareHistory(date, { historyDays: 1 });
  let record = db.getOfficialShareSyncRecord('SSE', date);
  assert.equal(record.status, 'pending');
  assert.equal(record.actualCount, 0);

  mode = 'partial';
  await service.syncOfficialShareHistory(date, { historyDays: 1 });
  record = db.getOfficialShareSyncRecord('SSE', date);
  assert.equal(record.status, 'partial');
  assert.equal(record.actualCount, 1);
  assert.equal(record.expectedCount, sseEtfs.length);

  mode = 'complete';
  const recovered = await service.syncOfficialShareHistory(date, { historyDays: 1 });
  record = db.getOfficialShareSyncRecord('SSE', date);
  assert.equal(record.status, 'success');
  assert.equal(record.actualCount, sseEtfs.length);
  assert.ok(recovered.entries.length >= sseEtfs.length);
  db.close();
});

test('share history API model exposes 20/60/250 windows and real coverage', () => {
  const db = createDatabase(':memory:');
  const bars = createConsecutiveBars(30);
  db.upsertBars('510300', bars);
  db.saveShareHistory(bars.map((bar, index) => ({
    code: '510300',
    tradeDate: bar.date,
    shares: 1000 + index * 10,
    source: '上交所'
  })));
  const service = new MarketService({
    db,
    now: () => new Date('2026-11-20T00:00:00.000Z')
  });
  const history = service.getShareHistory('510300', 20);
  assert.equal(history.range.days, 20);
  assert.equal(history.range.points.length, 20);
  assert.equal(history.range.coverage.availableDays, 20);
  assert.equal(history.range.coverage.status, 'complete');
  assert.equal(history.ranges[60].coverage.availableDays, 30);
  assert.equal(history.ranges[60].coverage.status, 'partial');
  assert.equal(history.streak.days, 29);
  assert.ok(Number.isFinite(history.range.periodEstimatedSubscription));
  assert.ok(Number.isFinite(history.range.sharePercentile));
  db.close();
});
