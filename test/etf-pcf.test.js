'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/app');

const shanghaiXml = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:test"><FundInstrumentID>510300</FundInstrumentID><TradingDay>20261127</TradingDay>
<CreationRedemptionUnit>900000</CreationRedemptionUnit><NAVperCU>3576679.03</NAVperCU>
<EstimatedCashComponent>-42.12</EstimatedCashComponent>
<ComponentList><Component><InstrumentID>000001</InstrumentID><InstrumentName>测试&amp;基金</InstrumentName>
<UnderlyingSecurityID>102</UnderlyingSecurityID><Quantity>2100</Quantity><SubstitutionFlag>2</SubstitutionFlag>
<SubstitutionCashAmount>35000</SubstitutionCashAmount></Component></ComponentList></Document>`;
const shenzhenXml = `<Document><SecurityID>159516</SecurityID><TradingDay>20261127</TradingDay>
<CreationRedemptionUnit>3000000.00</CreationRedemptionUnit>
<Components><Component><UnderlyingSecurityID>159900</UnderlyingSecurityID>
<UnderlyingSymbol>申赎现金</UnderlyingSymbol><ComponentShare>0</ComponentShare><SubstituteFlag>2</SubstituteFlag>
<CreationCashSubstitute>1000</CreationCashSubstitute><RedemptionCashSubstitute>990</RedemptionCashSubstitute>
</Component></Components></Document>`;
const when = new Date('2026-11-27T09:00:00Z');

test('official PCF parser keeps securities, dates and cash fields distinct for both exchanges', () => {
  const { parsePcf } = require('../server/etf-pcf');
  const sse = parsePcf(Buffer.from(shanghaiXml), '510300');
  assert.equal(sse.tradeDate, '2026-11-27');
  assert.equal(sse.creationUnit, 900000);
  assert.equal(sse.estimatedCash, -42.12);
  assert.deepEqual(sse.components[0], { code: '000001', name: '测试&基金', market: '102',
    quantity: 2100, cashFlag: '2', creationCash: 35000, redemptionCash: 35000, isCash: false });
  const szse = parsePcf(Buffer.from(shenzhenXml), '159516');
  assert.equal(szse.components[0].isCash, true);
  assert.equal(szse.components[0].quantity, 0);
  assert.equal(szse.components[0].redemptionCash, 990);
  assert.throws(() => parsePcf(Buffer.from(shenzhenXml), '159915'), /基金代码/);
  assert.throws(() => parsePcf(Buffer.from(shanghaiXml.replace('20261127', '20261131')), '510300'), /交易日期/);
});

test('SZSE loader requests the latest matching official XML, shares concurrent calls, and labels stale cache', async () => {
  const { createPcfLoader } = require('../server/etf-pcf');
  let current = when;
  let down = false;
  const requested = [];
  const load = createPcfLoader({ now: () => current, logger: { warn() {} }, fetchImpl: async (url) => {
    requested.push(String(url));
    if (down) return new Response('', { status: 503 });
    if (String(url).includes('ShowReport')) return Response.json([{ data: [
      { url: 'pcf_159516_20261126.xml' }, { url: 'pcf_159915_20261130.xml' },
      { url: 'pcf_159516_20261127.xml' }
    ] }]);
    return new Response(shenzhenXml);
  } });
  const [first, second] = await Promise.all([load('159516'), load('159516')]);
  assert.deepEqual(first, second);
  assert.equal(first.source, '深交所');
  assert.equal(first.stale, false);
  assert.equal(requested.length, 2);
  assert.match(requested[1], /pcf_159516_20261127\.xml$/);
  current = new Date('2026-11-28T09:00:00Z');
  down = true;
  const stale = await load('159516');
  assert.equal(stale.stale, true);
  assert.equal(stale.tradeDate, first.tradeDate);
  assert.equal(stale.fetchedAt, first.fetchedAt);
});

test('PCF endpoint only accepts monitored ETFs and isolates upstream errors', async (t) => {
  const calls = [];
  const server = createApp({
    service: { getEtfConfig: (code) => code === '510300' || code === '159516' },
    logger: { error() {} },
    loadPcf: async (code) => {
      calls.push(code);
      if (code === '159516') throw new Error('upstream unavailable');
      return { code, tradeDate: '2026-11-27', components: [] };
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/etfs/';
  const response = await fetch(base + '510300/pcf');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).code, '510300');
  assert.equal((await fetch(base + '510500/pcf')).status, 400);
  const failed = await fetch(base + '159516/pcf');
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).error.code, 'PCF_UNAVAILABLE');
  assert.deepEqual(calls, ['510300', '159516']);
});
