'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const registry = require('../config/etf-share-actions');

const code = '159516';
const rows = [
  ['2026-07-13', null, null, 1_000],
  ['2026-07-14', 'share_merge', 'confirmed', 500],
  ['2026-07-15', 'share_conversion', 'confirmed', 2_500],
  ['2026-07-16', 'share_merge', 'pending', 2_600],
  ['2026-07-17', 'distribution', 'confirmed', 2_700],
  ['2026-07-20', null, null, 2_600]
];
const fixtures = new Map(rows.filter(([, kind]) => kind).map(([date, kind, status]) => [
  date, { date, effectiveDate: date, kind, status, sourceUrl: `https://example.com/fixture-${date}` }
]));
const readAction = registry.getOfficialShareAction;
test.mock.method(registry, 'getOfficialShareAction', (symbol, date) =>
  symbol === code && fixtures.has(date) ? fixtures.get(date) : readAction(symbol, date)
);

const { createDatabase } = require('../server/db');
const { MarketService } = require('../server/service');
const { createApp } = require('../server/app');

test('bundled share adjustments match the fund managers’ official classifications', () => {
  const confirmed = [
    ['159516', '2026-03-27', 'share_split'],
    ['159516', '2026-07-09', 'share_split'],
    ['159919', '2019-01-11', 'share_conversion'],
    ['510500', '2015-04-14', 'share_conversion'],
    ['510500', '2022-08-26', 'share_split'],
    ['512100', '2022-09-02', 'share_merge'],
    ['512170', '2021-02-24', 'share_split'],
    ['512800', '2025-07-04', 'share_split'],
    ['515880', '2026-02-02', 'share_split'],
    ['515880', '2026-07-03', 'share_split'],
    ['588170', '2026-07-03', 'share_split']
  ];
  for (const [symbol, date, kind] of confirmed) {
    const event = readAction(symbol, date);
    assert.equal(event.kind, kind, `${symbol} ${date}`);
    assert.equal(event.status, 'confirmed');
    assert.equal(registry.getShareAdjustmentKind(event), kind);
    assert.match(event.sourceUrl, /^https:\/\//);
  }
});

test('confirmed merges and conversions retain their event kinds while pending and unrelated events preserve flow', async (context) => {
  const db = createDatabase(':memory:');
  const service = new MarketService({ db, now: () => new Date('2026-07-20T10:00:00Z') });
  const server = createApp({ service });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  for (const [index, [date, kind, status, shares]] of rows.entries()) {
    db.upsertBars(code, [{
      date, open: 2, close: 2, rawClose: 2, high: 2, low: 2, volume: 50, amount: 100,
      amplitude: 0, changePercent: 0, change: 0, turnoverRate: 1
    }]);
    db.saveShareHistory([{ code, tradeDate: date, shares, source: '深交所' }], `${date}T08:00:00Z`);
    db.saveSnapshot({
      code, price: 2, timestamp: Date.parse(`${date}T07:00:00Z`) / 1000,
      previousClose: 2, change: 0, changePercent: 0, open: 2, high: 2,
      low: 2, volume: 50, amount: 100, turnoverRate: 1, shares, marketValue: 2 * shares
    }, date, `${date}T07:00:00Z`);
    if (index === 0) continue;
    const summary = service.getSummary().etfs.find((item) => item.code === code);
    const point = service.getShareHistory(code).range.points.at(-1);
    const excluded = status === 'confirmed' && (kind === 'share_merge' || kind === 'share_conversion');
    const gap = excluded ? kind : null;
    const estimate = excluded ? null : (shares - rows[index - 1][3]) * 2;
    assert.equal(summary.shareMetricGapReason, gap);
    assert.equal(summary.latestOfficialMetricGapReason, gap);
    assert.equal(summary.estimatedSubscription, estimate);
    assert.equal(point.estimateGapReason, gap);
    assert.equal(point.estimatedSubscription, estimate);
    if (excluded) {
      assert.equal(summary.shareStreakDays, 0);
      const summaryCsv = await (await fetch(`${base}/api/export.csv`)).text();
      assert.ok(summaryCsv.includes(`,${kind},https://example.com/fixture-${date},`));
    }
  }
  const csv = await (await fetch(`${base}/api/export.csv?code=${code}&type=shares`)).text();
  assert.match(csv, /2026-07-14,500,,2,[^\r\n]*,share_merge,/);
  assert.match(csv, /2026-07-15,2500,,2,[^\r\n]*,share_conversion,/);
});
