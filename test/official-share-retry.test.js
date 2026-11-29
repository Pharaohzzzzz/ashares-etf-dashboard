'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase } = require('../server/db');
const { MarketService } = require('../server/service');
const { officialShareFetchAt } = require('../server/official-share-retry');

test('official share fetch is scheduled for 08:00 Shanghai time the next calendar day', () => {
  assert.equal(officialShareFetchAt('2026-11-20'), '2026-11-21T00:00:00.000Z');
  assert.equal(officialShareFetchAt('2026-12-31'), '2027-01-01T00:00:00.000Z');
});

function shareBatchFixture(context) {
  const db = createDatabase(':memory:');
  context.after(() => db.close());
  const code = '510300';
  const dates = Array.from({ length: 18 }, (_, index) =>
    new Date(Date.UTC(2026, 10, index + 2)).toISOString().slice(0, 10)
  ).filter((date) => ![0, 6].includes(new Date(date).getUTCDay()));
  for (const etf of db.getEtfs()) if (etf.code !== code) db.removeEtf(etf.code);
  db.upsertBars(code, dates.map((date) => ({
    date, open: 4, close: 4, rawClose: 4, high: 4, low: 4, volume: 100,
    amount: 400, amplitude: 0, changePercent: 0, change: 0, turnoverRate: 1
  })));
  return { db, code, dates };
}

test('the daily share batch is separate from resumable historical batches after a cold start', async (context) => {
  const { db, code, dates } = shareBatchFixture(context);
  const latest = dates.at(-1);
  const eligibleMorning = officialShareFetchAt(latest);
  let now = new Date(Date.parse(eligibleMorning) - 1000);
  const requested = [];
  const providers = {
    db,
    now: () => now,
    sseShareProvider: async (date) => {
      requested.push(date);
      return date === latest ? new Map() : new Map([[code, 1000]]);
    }
  };
  const coldService = new MarketService(providers);
  assert.equal(await coldService.retryPendingOfficialShares(), null);
  assert.deepEqual(requested, []);
  now = new Date(eligibleMorning);
  await coldService.retryPendingOfficialShares();
  assert.equal(requested[0], latest);
  assert.equal(db.getSyncTask('sharesDaily').status, 'pending');
  assert.equal(coldService.getOfficialShareSyncStatus().scheduleState, 'attempted');
  const restarted = new MarketService(providers);
  await restarted.retryPendingOfficialShares();
  await restarted.retryPendingOfficialShares();
  assert.deepEqual(requested.toSorted(), dates);
  assert.equal(requested.filter((date) => date === latest).length, 1);
  assert.equal(db.getSyncTask('sharesHistory').status, 'success');
});

test('a crash before source requests leaves an eligible daily batch recoverable on restart', async (context) => {
  const { db, code, dates } = shareBatchFixture(context);
  const latest = dates.at(-1);
  const attemptedAt = officialShareFetchAt(latest);
  const requested = [];
  db.startSyncTask('sharesDaily', { targetDates: [latest], attemptedAt });
  const restarted = new MarketService({
    db,
    now: () => new Date(attemptedAt),
    sseShareProvider: async (date) => {
      requested.push(date);
      return new Map([[code, 1000]]);
    }
  });
  await restarted.retryPendingOfficialShares();
  assert.equal(requested[0], latest);
  assert.equal(db.getSyncTask('sharesDaily').status, 'success');
  await restarted.retryPendingOfficialShares();
  assert.equal(requested.filter((date) => date === latest).length, 1);
});
