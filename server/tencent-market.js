'use strict';

const { getMarket } = require('../config/etfs');

// Quote and raw daily row formats: https://github.com/simonlin1212/a-stock-data
const TENCENT_SOURCE = '腾讯财经';
const QUOTE_URL = 'https://qt.gtimg.cn/q=';
const DAY_URL = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get';
const SHANGHAI_OFFSET = 8 * 60 * 60 * 1000;

function number(value) {
  if (value == null || String(value).trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function quoteTimestamp(value) {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const local = year + '-' + month + '-' + day + 'T' + hour + ':' + minute + ':' + second;
  const time = Date.parse(local + '+08:00');
  return Number.isFinite(time) && new Date(time + SHANGHAI_OFFSET).toISOString().startsWith(local)
    ? time / 1000 : null;
}

async function request(url, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: { Referer: 'https://gu.qq.com/', 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(4500)
  });
  if (!response.ok) throw new Error('腾讯财经 HTTP ' + response.status);
  return response;
}

async function fetchTencentQuotes(etfs, fetchImpl) {
  const symbols = new Map(etfs.map((etf) => [(getMarket(etf.code) === 1 ? 'sh' : 'sz') + etf.code, etf]));
  const response = await request(QUOTE_URL + [...symbols.keys()].join(','), fetchImpl);
  const body = new TextDecoder('gb18030').decode(await response.arrayBuffer());
  const quotes = [];
  for (const [, symbol, payload] of body.matchAll(/v_((?:sh|sz)\d{6})="([^"]*)";/g)) {
    const fields = payload.split('~');
    const etf = symbols.get(symbol);
    if (!etf || fields[2] !== etf.code) continue;
    const exactAmount = number(fields[35]?.split('/')[2]);
    const amountWan = number(fields[37]);
    const amount = exactAmount ?? (amountWan === null ? null : amountWan * 10000);
    quotes.push({
      code: etf.code, name: fields[1] || etf.name, category: etf.category, tone: etf.tone,
      price: number(fields[3]), previousClose: number(fields[4]), open: number(fields[5]),
      volume: number(fields[6]), timestamp: quoteTimestamp(fields[30]), change: number(fields[31]),
      changePercent: number(fields[32]), high: number(fields[33]), low: number(fields[34]),
      amount: amount !== null && amount >= 0 ? amount : null, turnoverRate: number(fields[38]),
      shares: null, marketValue: null, quoteSource: TENCENT_SOURCE
    });
  }
  return quotes;
}

async function fetchTencentRawCloses(secid, start, end, limit, fetchImpl) {
  const [market, code] = secid.split('.');
  const symbol = (market === '1' ? 'sh' : 'sz') + code;
  const params = new URLSearchParams({ param: [symbol, 'day', start, end, Math.min(limit, 640), ''].join(',') });
  const response = await request(DAY_URL + '?' + params, fetchImpl);
  const body = await response.json();
  const rows = body?.data?.[symbol]?.day;
  if (body.code !== 0 || !Array.isArray(rows)) throw new Error('腾讯财经未返回不复权日线');
  return rows.flatMap(([date, , value]) => {
    const rawClose = number(value);
    return /^\d{4}-\d{2}-\d{2}$/.test(date) && rawClose > 0
      ? [{ date, rawClose, rawCloseSource: TENCENT_SOURCE }] : [];
  });
}

module.exports = { TENCENT_SOURCE, fetchTencentQuotes, fetchTencentRawCloses };
