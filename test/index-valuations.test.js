'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');
const { createApp } = require('../server/app');
const { createIndexValuationLoader, parseBaifenwei, parseCsindex } = require('../server/index-valuations');

const baifenweiPage = `
  <table>
    <thead><tr>${['指数', '数据日', 'PE', 'PE 分位', 'PB', 'PB 分位', 'PS', 'PS 分位', 'PE 温度']
      .map((label) => `<th>${label}</th>`).join('')}</tr></thead>
    <tbody><tr id="idx-000300"><td><a><strong>沪深300</strong></a></td>
      <td data-v="2026-11-24">2026-11-24</td><td data-v="13.4625">13.46</td>
      <td data-v="65.5812"><div><span>65.6%</span></div></td><td data-v="1.3332">1.33</td>
      <td data-v="0"><span>0.0%</span></td><td data-v="">—</td><td data-v="101">—</td>
      <td data-v="65.5812"><span class="tag normal">正常</span></td>
    </tr></tbody>
  </table>`;

function csindexHistory(indexCode) {
  return {
    code: '200',
    data: [
      ['20261124', 20], ['20261120', 10], ['20261121', 20],
      ['20261122', 30], ['20261123', 0], ['20261125', null], ['20261126', 5]
    ].map(([tradeDate, peg]) => ({ indexCode, tradeDate, peg, indexNameCnAll: '跟踪指数' }))
  };
}

test('percentage values preserve zero and missing cells and reject a changed column layout', () => {
  const row = parseBaifenwei(baifenweiPage).get('000300');
  assert.deepEqual(row, {
    indexCode: '000300', indexName: '沪深300', date: '2026-11-24', source: 'baifenwei',
    pe: 13.4625, pePercentile: 65.5812, pb: 1.3332, pbPercentile: 0,
    ps: null, psPercentile: null, peTemperature: '正常'
  });
  assert.throws(() => parseBaifenwei(baifenweiPage.replace('<th>PB</th>', '<th>PS</th>')), /表头/);
});

test('CSI percentile compares only earlier valid positive PE on the requested index', () => {
  const body = csindexHistory('931743');
  body.data.push({ indexCode: '950125', tradeDate: '20261124', peg: 1 });
  const row = parseCsindex(body, '931743', '20161124', '20261124');
  assert.equal(row.pe, 20);
  assert.equal(row.pePercentile, 100 / 3);
  assert.equal(row.peTemperature, '正常');
  assert.equal(row.sampleCount, 3);
  assert.equal(row.sampleStart, '2026-11-20');
  assert.equal(row.pb, undefined);
  assert.throws(() => parseCsindex(body, '931743', '20161125', '20261125'), /缺少 PE/);
});

test('valuation API deduplicates refreshes and keeps the last snapshot after upstream failure', async (t) => {
  let time = Date.parse('2026-11-24T15:00:00+08:00');
  let requests = 0;
  let offline = false;
  const loadIndexValuations = createIndexValuationLoader({
    now: () => time,
    logger: { error() {} },
    fetchImpl: async (url) => {
      requests += 1;
      if (offline) throw new Error('upstream offline');
      const { hostname, searchParams } = new URL(url);
      return hostname === 'baifenwei.com'
        ? new Response(baifenweiPage)
        : Response.json(csindexHistory(searchParams.get('indexCode')));
    }
  });
  const server = createApp({ service: { getSummary: () => ({ etfs: [] }) }, loadIndexValuations });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const root = `http://127.0.0.1:${server.address().port}`;
  const read = async () => {
    const response = await fetch(`${root}/api/index-valuations`);
    assert.equal(response.status, 200);
    return (await response.json()).byEtf;
  };
  const [first, second] = await Promise.all([read(), read()]);
  assert.deepEqual(first, second);
  assert.equal(requests, 4);
  assert.deepEqual(first['510300'], first['159919']);
  assert.equal(first['159516'].source, 'csindex');
  assert.deepEqual(first['512800'], { indexCode: '399986' });

  time += 2 * 60 * 60 * 1000;
  offline = true;
  assert.deepEqual(await read(), first);
  assert.deepEqual(await read(), first);
  assert.equal(requests, 8);
  assert.deepEqual((await (await fetch(`${root}/api/summary`)).json()).etfs, []);
});
