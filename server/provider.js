'use strict';

const { getMarket } = require('../config/etfs');
const { scale } = require('./metrics');
const { shanghaiClock } = require('./trading-calendar');
const { fetchTencentQuotes, fetchTencentRawCloses } = require('./tencent-market');

const EASTMONEY_SOURCE = '东方财富';
const HISTORY_HOST = 'https://push2his.eastmoney.com';
const QUOTE_HOSTS = [
  'https://push2.eastmoney.com',
  HISTORY_HOST,
  'https://push2delay.eastmoney.com'
];
const SEARCH_HOST = 'https://searchadapter.eastmoney.com';
const BATCH_QUOTE_FIELDS = 'f12,f13,f14,f2,f3,f4,f5,f6,f8,f15,f16,f17,f18,f20,f124';

function parseOptionalNumber(value, { nonNegative = false } = {}) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text || text === '-' || text.toLowerCase() === 'nan') return null;
  const number = Number(text.replaceAll(',', ''));
  if (!Number.isFinite(number) || (nonNegative && number < 0)) return null;
  return number;
}

async function fetchJson(url, { retries = 2, fetchImpl = fetch, timeout = 8000 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          Referer: 'https://quote.eastmoney.com/',
          Accept: 'application/json,text/plain,*/*'
        },
        signal: AbortSignal.timeout(timeout)
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      if (body.rc !== 0 || !body.data) throw new Error(`行情接口返回异常: rc=${body.rc}`);
      return body.data;
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
      }
    }
  }
  const causeCode = lastError?.cause?.code;
  const message = causeCode ? `${lastError.message}: ${causeCode}` : lastError.message;
  throw new Error(message, { cause: lastError });
}

function parseQuote(etf, data) {
  const decimals = Number(data.f59 ?? 3);
  const price = scale(data.f43, decimals);
  const previousClose = scale(data.f60, decimals);
  const change = scale(data.f169, decimals);
  return {
    code: etf.code,
    name: data.f58 || etf.name,
    category: etf.category,
    tone: etf.tone,
    price,
    previousClose,
    change: change ?? (price !== null && previousClose !== null ? price - previousClose : null),
    changePercent: scale(data.f170, 2),
    open: scale(data.f46, decimals),
    high: scale(data.f44, decimals),
    low: scale(data.f45, decimals),
    volume: parseOptionalNumber(data.f47, { nonNegative: true }),
    amount: parseOptionalNumber(data.f48, { nonNegative: true }),
    turnoverRate: scale(data.f168, 2),
    shares: parseOptionalNumber(data.f84, { nonNegative: true }),
    marketValue: parseOptionalNumber(data.f116, { nonNegative: true }),
    timestamp: parseOptionalNumber(data.f86, { nonNegative: true }),
    quoteSource: EASTMONEY_SOURCE
  };
}

function parseBatchQuote(etf, data) {
  const price = parseOptionalNumber(data.f2);
  const marketValue = parseOptionalNumber(data.f20, { nonNegative: true });
  return {
    code: etf.code,
    name: data.f14 || etf.name,
    category: etf.category,
    tone: etf.tone,
    price,
    previousClose: parseOptionalNumber(data.f18),
    change: parseOptionalNumber(data.f4),
    changePercent: parseOptionalNumber(data.f3),
    open: parseOptionalNumber(data.f17),
    high: parseOptionalNumber(data.f15),
    low: parseOptionalNumber(data.f16),
    volume: parseOptionalNumber(data.f5, { nonNegative: true }),
    amount: parseOptionalNumber(data.f6, { nonNegative: true }),
    turnoverRate: parseOptionalNumber(data.f8),
    shares: Number.isFinite(price) && price > 0 && Number.isFinite(marketValue)
      ? Math.round(marketValue / price)
      : null,
    marketValue,
    timestamp: parseOptionalNumber(data.f124, { nonNegative: true }),
    quoteSource: EASTMONEY_SOURCE
  };
}

async function fetchQuote(etf, options = {}) {
  const secid = `${getMarket(etf.code)}.${etf.code}`;
  const fields = 'f43,f44,f45,f46,f47,f48,f57,f58,f59,f60,f84,f85,f86,f116,f168,f169,f170';
  const quotes = await fetchMarketQuotes([etf], async (host, _, request) => {
    const data = await fetchJson(`${host}/api/qt/stock/get?secid=${secid}&fields=${fields}`, request);
    return [parseQuote(etf, data)];
  }, options);
  return quotes[0];
}

async function fetchQuotes(etfs, options = {}) {
  if (!etfs.length) return [];
  return fetchMarketQuotes(etfs, async (host, missing, request) => {
    const secids = missing.map((etf) => `${getMarket(etf.code)}.${etf.code}`).join(',');
    const params = new URLSearchParams({ fltt: '2', invt: '2', fields: BATCH_QUOTE_FIELDS, secids });
    const data = await fetchJson(`${host}/api/qt/ulist.np/get?${params}`, request);
    const rows = Array.isArray(data.diff) ? data.diff : data.diff ? [data.diff] : [];
    const rowsByCode = new Map(rows.map((row) => [String(row.f12), row]));
    return missing.flatMap((etf) => rowsByCode.has(etf.code) ? [parseBatchQuote(etf, rowsByCode.get(etf.code))] : []);
  }, options);
}

async function fetchMarketQuotes(etfs, loadEastmoney, {
  fetchImpl = fetch, retries = 0, now = () => new Date(), expectedTradeDate = null, maxAgeSeconds = null
} = {}) {
  const quotes = new Map();
  let lastError;
  const providers = QUOTE_HOSTS.map((host) => (missing) =>
    loadEastmoney(host, missing, { retries, fetchImpl, timeout: 4000 }));
  providers.push((missing) => fetchTencentQuotes(missing, fetchImpl));
  for (const load of providers) {
    const missing = etfs.filter((etf) => !quotes.has(etf.code));
    if (!missing.length) break;
    try {
      const candidates = await load(missing);
      const current = typeof now === 'function' ? now() : now;
      const age = current.getTime() / 1000;
      for (const quote of candidates) {
        if (quotes.has(quote.code) || !(quote.price > 0) || !(quote.timestamp > 0) ||
            quote.timestamp > age + 30 || (maxAgeSeconds !== null && age - quote.timestamp > maxAgeSeconds)) continue;
        const quoteDate = shanghaiClock(new Date(quote.timestamp * 1000)).date;
        if (quoteDate > shanghaiClock(current).date || (expectedTradeDate && quoteDate !== expectedTradeDate)) continue;
        quotes.set(quote.code, quote);
      }
    } catch (error) {
      lastError = error;
    }
  }
  if (!quotes.size) {
    const causeCode = lastError?.cause?.code;
    const message = lastError?.message || '行情接口未返回监控池的有效报价';
    throw new Error(causeCode ? message + ': ' + causeCode : message, { cause: lastError });
  }
  return etfs.flatMap((etf) => quotes.has(etf.code) ? [quotes.get(etf.code)] : []);
}

async function lookupEtf(code) {
  const url = `${SEARCH_HOST}/api/suggest/get?input=${encodeURIComponent(code)}&type=14&count=20`;
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      Referer: 'https://quote.eastmoney.com/',
      Accept: 'application/json,text/plain,*/*'
    },
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error(`ETF 查询接口 HTTP ${response.status}`);
  const body = await response.json();
  const rows = body?.QuotationCodeTable?.Data;
  const candidates = Array.isArray(rows) ? rows : rows ? [rows] : [];
  const match = candidates.find((row) => (
    row.Code === code &&
    ['1', '0'].includes(String(row.MktNum)) &&
    row.QuoteID
  ));
  if (!match) return null;
  return {
    code: match.Code,
    name: match.Name,
    market: Number(match.MktNum),
    exchange: Number(match.MktNum) === 1 ? '上交所' : '深交所',
    securityType: match.SecurityTypeName || '基金'
  };
}

function parseKlines(etf, data) {
  return (data.klines || []).map((row) => {
    const [date, open, close, high, low, volume, amount, amplitude, pctChange, change, turnoverRate] =
      row.split(',');
    return {
      code: etf.code,
      date,
      open: parseOptionalNumber(open),
      close: parseOptionalNumber(close),
      high: parseOptionalNumber(high),
      low: parseOptionalNumber(low),
      volume: parseOptionalNumber(volume, { nonNegative: true }),
      amount: parseOptionalNumber(amount, { nonNegative: true }),
      amplitude: parseOptionalNumber(amplitude, { nonNegative: true }),
      changePercent: parseOptionalNumber(pctChange),
      change: parseOptionalNumber(change),
      turnoverRate: parseOptionalNumber(turnoverRate, { nonNegative: true })
    };
  });
}

async function fetchKlines(etf, limit = 520, { now = new Date(), fetchImpl = fetch, retries = 2 } = {}) {
  const secid = `${getMarket(etf.code)}.${etf.code}`;
  const fields1 = 'f1,f2,f3,f4,f5,f6';
  const fields2 = 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61';
  const url = `${HISTORY_HOST}/api/qt/stock/kline/get?secid=${secid}&klt=101&lmt=${limit}&end=20500101&fields1=${fields1}&fields2=${fields2}`;
  const [adjusted, raw] = await Promise.allSettled([
    fetchJson(`${url}&fqt=1`, { fetchImpl, retries }).then((data) => parseKlines(etf, data)),
    fetchJson(`${url}&fqt=0`, { fetchImpl, retries }).then((data) => parseKlines(etf, data))
  ]);
  const { date, minute } = shanghaiClock(now);
  const finished = (dateKey) => dateKey < date || (dateKey === date && minute >= '15:00');
  const rawCloses = new Map((raw.value || []).filter((bar) => bar.close > 0 && finished(bar.date)).map((bar) =>
    [bar.date, { date: bar.date, rawClose: bar.close, rawCloseSource: EASTMONEY_SOURCE }]));
  const adjustedBars = (adjusted.value || []).filter((bar) => bar.close > 0);
  if (!adjustedBars.length) {
    const fallback = rawCloses.size ? [] :
      (await fetchTencentRawCloses(secid, '', '', limit, fetchImpl).catch(() => [])).filter((row) => finished(row.date));
    const closes = rawCloses.size ? [...rawCloses.values()] : fallback;
    if (adjusted.status === 'rejected' || closes.length) {
      const error = new Error(adjusted.reason?.message || '东方财富未返回前复权日线', { cause: adjusted.reason });
      error.rawCloses = closes;
      throw error;
    }
    return [];
  }
  const missing = adjustedBars.filter((bar) => finished(bar.date) && !rawCloses.has(bar.date));
  if (missing.length) {
    const fallback = await fetchTencentRawCloses(secid, missing[0].date, missing.at(-1).date, limit, fetchImpl)
      .catch(() => []);
    for (const row of fallback) {
      if (finished(row.date) && !rawCloses.has(row.date)) rawCloses.set(row.date, row);
    }
  }
  return adjustedBars.map((bar) => ({
    ...bar, rawClose: rawCloses.get(bar.date)?.rawClose ?? null, rawCloseSource: rawCloses.get(bar.date)?.rawCloseSource ?? null
  }));
}

async function fetchRawCloses(secid, startDate, endDate, {
  limit = 400, now = new Date(), fetchImpl = fetch, retries = 2
} = {}) {
  const params = new URLSearchParams({
    secid, klt: '101', fqt: '0', lmt: String(limit),
    beg: startDate.replaceAll('-', ''), end: endDate.replaceAll('-', ''),
    fields1: 'f1,f2,f3,f4,f5,f6', fields2: 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61'
  });
  const { date: today, minute } = shanghaiClock(now);
  const eligible = ({ date }) => date >= startDate && date <= endDate &&
    (date < today || (date === today && minute >= '15:00'));
  let primaryError;
  try {
    const data = await fetchJson(`${HISTORY_HOST}/api/qt/stock/kline/get?${params}`, { fetchImpl, retries });
    const rows = parseKlines({ code: secid.split('.')[1] }, data)
      .filter((row) => row.close > 0 && eligible(row));
    if (rows.length) return rows.map(({ date, close }) => ({ date, rawClose: close, rawCloseSource: EASTMONEY_SOURCE }));
  } catch (error) {
    primaryError = error;
  }
  // A bounded Tencent response cannot establish the first listing date across many years.
  if (limit > 640) {
    if (primaryError) throw primaryError;
    return [];
  }
  try {
    return (await fetchTencentRawCloses(secid, startDate, endDate, limit, fetchImpl)).filter(eligible);
  } catch (error) {
    throw primaryError || error;
  }
}

function parseTrends(etf, data) {
  return (data.trends || []).map((row) => {
    const [time, price, average, volume, amount] = row.split(',');
    return {
      code: etf.code,
      time,
      price: parseOptionalNumber(price),
      average: parseOptionalNumber(average),
      volume: parseOptionalNumber(volume, { nonNegative: true }),
      amount: parseOptionalNumber(amount, { nonNegative: true })
    };
  });
}

async function fetchTrends(etf) {
  const secid = `${getMarket(etf.code)}.${etf.code}`;
  const url = `${HISTORY_HOST}/api/qt/stock/trends2/get?secid=${secid}&ndays=1&iscr=0&iscca=0&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11&fields2=f51,f52,f53,f54,f55,f56,f57,f58`;
  return parseTrends(etf, await fetchJson(url));
}

module.exports = {
  parseOptionalNumber,
  fetchJson,
  parseQuote,
  parseBatchQuote,
  fetchQuote,
  fetchQuotes,
  lookupEtf,
  parseKlines,
  fetchKlines,
  fetchRawCloses,
  parseTrends,
  fetchTrends
};

