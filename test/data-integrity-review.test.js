'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDatabase } = require('../server/db');
const { createApp } = require('../server/app');
const { MarketService } = require('../server/service');
const { buildSignalScores } = require('../server/signal-score');

const splitCode = '159516';
const priorDate = '2026-07-08';
const splitDate = '2026-07-09';
const nextDate = '2026-07-10';

function bar(date, rawClose = 1.9, amount = 100) {
  return {
    date, open: 1.9, close: 1.9, rawClose, high: 2, low: 1, volume: 100, amount,
    amplitude: 10, changePercent: 1, change: 0.1, turnoverRate: 1
  };
}

function quote(code, at, price = 1.945) {
  return {
    code, price, timestamp: Date.parse(at) / 1000, previousClose: 1.9, change: 0.045,
    changePercent: 2, open: 1.9, high: 2, low: 1.9, volume: 100, amount: 100,
    turnoverRate: 1, shares: null, marketValue: null
  };
}

function official(code, tradeDate, shares) {
  return { code, tradeDate, shares, source: '深交所' };
}

async function serve(context, service) {
  const server = createApp({ service });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return (route, options) => fetch(base + route, options);
}

test('confirmed 159516 split does not create flow in overview, history, streak or CSV', async (context) => {
  const db = createDatabase(':memory:');
  context.after(() => db.close());
  const service = new MarketService({ db, now: () => new Date(`${splitDate}T10:00:00Z`) });
  db.upsertBars(splitCode, [bar(priorDate, 1.768), bar(splitDate, 1.945)]);
  db.saveShareHistory([
    official(splitCode, priorDate, 24_569_179_986),
    official(splitCode, splitDate, 51_770_359_972)
  ], `${splitDate}T09:00:00Z`);
  db.saveSnapshot(quote(splitCode, `${splitDate}T07:00:00Z`), splitDate, `${splitDate}T07:00:01Z`);
  const row = service.getSummary().etfs.find(({ code }) => code === splitCode);
  assert.equal(row.officialShares, 51_770_359_972);
  assert.equal(row.shareDelta, null);
  assert.equal(row.estimatedSubscription, null);
  assert.equal(row.latestOfficialEstimatedSubscription, null);
  assert.equal(row.shareStreakDays, 0);
  assert.equal(row.shareMetricGapReason, 'share_split');
  assert.match(row.shareAction.sourceUrl, /1225417952/);

  const history = service.getShareHistory(splitCode).range.points.at(-1);
  assert.equal(history.shareDelta, null);
  assert.equal(history.estimatedSubscription, null);
  assert.equal(history.estimateGapReason, 'share_split');

  const request = await serve(context, service);
  const summaryCsv = await (await request('/api/export.csv')).text();
  const shareCsv = await (await request('/api/export.csv?code=159516&type=shares')).text();
  assert.doesNotMatch(summaryCsv, /27201179986|52906295072/);
  assert.match(summaryCsv, /1225417952/);
  assert.match(shareCsv, /share_split/);
});

test('split interrupts scoring without suppressing the next ordinary trading day', () => {
  const dates = Array.from({ length: 24 }, (_, index) => new Date(Date.UTC(2026, 5, 16 + index))
    .toISOString().slice(0, 10));
  dates.push(nextDate);
  const shares = dates.map((date, index) => official(splitCode, date, date < splitDate
    ? 24_569_179_986 + index
    : date === splitDate ? 51_770_359_972 : 51_770_360_072));
  const rows = buildSignalScores([{
    etf: { code: splitCode, name: '半导体设备ETF国泰', category: '半导体' },
    bars: dates.map((date) => bar(date, 1.9, date >= splitDate ? 250 : 100)),
    shares
  }], { tradingDates: dates });
  assert.ok(rows.some(({ date }) => date === priorDate));
  assert.ok(!rows.some(({ date }) => date === splitDate));
  const ordinary = rows.find(({ date }) => date === nextDate);
  assert.equal(ordinary.components.find(({ key }) => key === 'shareChange').actual, 100);
  assert.equal(ordinary.components.find(({ key }) => key === 'streak').actual, 1);
});

test('opening a legacy database invalidates only split-dependent cached metrics', (context) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etf-action-cache-'));
  let repaired;
  context.after(() => {
    repaired?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, 'fixture.db');
  const legacy = createDatabase(file);
  const rawShares = 51_770_359_972;
  legacy.saveShareHistory([official(splitCode, splitDate, rawShares)], '2026-07-09T09:00:00Z');
  const insert = legacy.raw.prepare(`
    INSERT INTO daily_metrics
      (code, trade_date, shares, share_delta, estimated_subscription, signals_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const signals = [{ key: 'volume' }, { key: 'share-up' }, { key: 'candidate' }];
  insert.run(splitCode, splitDate, rawShares, 27_201_179_986, 52_906_295_072.77,
    JSON.stringify(signals), '2026-07-09T10:00:00Z');
  insert.run(splitCode, nextDate, rawShares + 100, 100, 190,
    JSON.stringify(signals), '2026-07-10T10:00:00Z');
  legacy.close();

  repaired = createDatabase(file);
  const [split, normal] = repaired.raw.prepare('SELECT * FROM daily_metrics ORDER BY trade_date').all();
  assert.equal(split.share_delta, null);
  assert.equal(split.estimated_subscription, null);
  assert.deepEqual(JSON.parse(split.signals_json), [{ key: 'volume' }]);
  assert.equal(split.shares, rawShares);
  assert.equal(repaired.getOfficialShareRecord(splitCode, splitDate).shares, rawShares);
  assert.equal(normal.estimated_subscription, 190);
});

test('future and mismatched dates are rejected and a legacy poisoned row neither hides nor blocks real quotes', (context) => {
  const db = createDatabase(':memory:');
  context.after(() => db.close());
  const capturedAt = `${nextDate}T02:00:00Z`;
  const futureAt = '2026-07-11T02:00:00.000Z';
  const source = quote(splitCode, futureAt);
  assert.equal(db.saveSnapshot(source, '2026-07-11', capturedAt), false);
  assert.equal(db.saveSnapshot(quote(splitCode, capturedAt), priorDate, capturedAt), false);

  db.raw.prepare('INSERT INTO snapshots(code, captured_at, trade_date, data_time, price) VALUES (?, ?, ?, ?, ?)')
    .run(splitCode, capturedAt, '2026-07-11', futureAt, 3);
  assert.equal(db.getLatestSnapshots().length, 0);
  const validAt = `${nextDate}T02:00:30.000Z`;
  assert.equal(db.saveSnapshot(quote(splitCode, validAt), nextDate, validAt), true);
  assert.equal(db.getLatestSnapshots()[0].trade_date, nextDate);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM snapshots').get().count, 2);
});

test('quote acceptance uses response time for a legitimate slow refresh', async (context) => {
  const db = createDatabase(':memory:');
  context.after(() => db.close());
  let now = new Date(`${nextDate}T02:00:00Z`);
  const responseAt = `${nextDate}T02:00:45.000Z`;
  const service = new MarketService({
    db,
    now: () => now,
    quoteProvider: async ({ code }) => {
      now = new Date(responseAt);
      return quote(code, responseAt);
    },
    officialIopvProvider: async () => { throw new Error('no IOPV for this fixture'); },
    supplementaryIopvProvider: async () => new Map()
  });
  const summary = await service.refreshQuotes();
  assert.equal(summary.quoteAsOfDate, nextDate);
  assert.equal(summary.etfs.find(({ code }) => code === splitCode).capturedAt, responseAt);
});
