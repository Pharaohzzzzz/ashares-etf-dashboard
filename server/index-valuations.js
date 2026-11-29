'use strict';

const BAIFENWEI_URL = 'https://baifenwei.com/indices/';
const CSINDEX_URL = 'https://www.csindex.com.cn/csindex-home/perf/index-perf';
const CACHE_MS = 2 * 60 * 60 * 1000;
const ETF_INDICES = {
  '510050': '000016',
  '510300': '000300',
  '510500': '000905',
  '512100': '000852',
  '159919': '000300',
  '159915': '399006',
  '588000': '000688',
  '159516': '931743',
  '588170': '950125',
  '515880': '931160',
  '512800': '399986',
  '512170': '399989',
  '512880': '399975',
  '513180': 'HSTECH'
};
const CSINDEX_CODES = ['931743', '950125', '931160'];
const METRICS = ['pe', 'pePercentile', 'pb', 'pbPercentile', 'ps', 'psPercentile'];
const TEMPERATURES = ['极冷', '偏冷', '正常', '偏热', '极热', '盈利为负'];

function parseBaifenwei(html) {
  const columns = '指数|数据日|PE|PE 分位|PB|PB 分位|PS|PS 分位|PE 温度';
  const headings = [...html.matchAll(/<th\b[^>]*>([^<]*)<\/th>/g)].map((match) => match[1].trim());
  if (!headings.join('|').includes(columns)) throw new Error('百分位估值表头已变更');

  const valuations = new Map();
  for (const [, indexCode, body] of html.matchAll(/<tr\b[^>]*\bid="idx-([A-Z0-9]+)"[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [...body.matchAll(/<td\b([^>]*)>([\s\S]*?)<\/td>/g)];
    if (cells.length !== 9) continue;
    const value = (column) => /\bdata-v="([^"]*)"/.exec(cells[column][1])?.[1];
    const date = value(1);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;

    const values = METRICS.map((key, offset) => {
      const raw = value(offset + 2);
      const number = /^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : null;
      const isPercentile = key.endsWith('Percentile');
      return [key, Number.isFinite(number) && (!isPercentile || (number >= 0 && number <= 100)) ? number : null];
    });
    if (values.every(([, number]) => number === null)) continue;
    const indexName = /<strong>([^<]+)<\/strong>/.exec(cells[0][2])?.[1];
    const temperature = /<span\b[^>]*>([^<]+)<\/span>/.exec(cells[8][2])?.[1]?.trim();
    valuations.set(indexCode, {
      indexCode, indexName, date, source: 'baifenwei', ...Object.fromEntries(values),
      peTemperature: TEMPERATURES.includes(temperature) ? temperature : null
    });
  }
  if (!valuations.size) throw new Error('百分位估值表无有效记录');
  return valuations;
}

function asDate(tradeDate) {
  return tradeDate.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
}

function parseCsindex(body, indexCode, startDate, endDate) {
  if (body.code !== '200' || !Array.isArray(body.data)) throw new Error('中证指数行情响应无效');
  const rowsByDate = new Map();
  for (const row of body.data) {
    if (row.indexCode === indexCode && /^\d{8}$/.test(row.tradeDate) &&
        row.tradeDate >= startDate && row.tradeDate <= endDate) {
      rowsByDate.set(row.tradeDate, row);
    }
  }
  const rows = [...rowsByDate.values()].sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
  const current = rows.pop();
  if (!current || !Number.isFinite(current.peg) || current.peg === 0) {
    throw new Error('中证指数最新记录缺少 PE');
  }
  const history = rows.filter((row) => Number.isFinite(row.peg) && row.peg > 0);
  const pe = current.peg;
  const pePercentile = history.length && pe > 0
    ? 100 * history.filter((row) => row.peg < pe).length / history.length
    : null;
  const peTemperature = pe < 0 ? TEMPERATURES[5] : pePercentile === null ? null
    : TEMPERATURES[[10, 30, 70, 90].filter((cutoff) => pePercentile >= cutoff).length];
  return {
    indexCode, indexName: current.indexNameCnAll, source: 'csindex',
    date: asDate(current.tradeDate), pe, pePercentile, peTemperature,
    sampleCount: history.length, sampleStart: history.length ? asDate(history[0].tradeDate) : null
  };
}

function createIndexValuationLoader({ fetchImpl = fetch, now = Date.now, logger = console } = {}) {
  const valuations = new Map();
  let refreshAfter = 0;
  let pending;

  async function request(url, options) {
    const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  }

  async function refresh() {
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
    })
      .format(now()).replaceAll('-', '');
    const start = `${Number(today.slice(0, 4)) - 10}${today.slice(4)}`;
    const sources = [
      [BAIFENWEI_URL, async () => parseBaifenwei(await (await request(BAIFENWEI_URL)).text())],
      ...CSINDEX_CODES.map((indexCode) => [indexCode, async () => {
        const url = `${CSINDEX_URL}?${new URLSearchParams({ indexCode, startDate: start, endDate: today })}`;
        const response = await request(url, { headers: { Referer: 'https://www.csindex.com.cn/' } });
        const valuation = parseCsindex(await response.json(), indexCode, start, today);
        return new Map([[indexCode, valuation]]);
      }])
    ];
    await Promise.all(sources.map(async ([source, load]) => {
      try {
        for (const [code, valuation] of await load()) {
          const previous = valuations.get(code);
          if (!previous || valuation.date > previous.date ||
              (valuation.date === previous.date && (valuation.source === 'baifenwei' || previous.source !== 'baifenwei'))) {
            valuations.set(code, valuation);
          }
        }
      } catch (error) {
        logger.error(`[index-valuations] ${source}: ${error.message}`);
      }
    }));
    refreshAfter = now() + CACHE_MS;
  }

  return async function loadIndexValuations() {
    if (now() >= refreshAfter) {
      pending ??= refresh().finally(() => { pending = null; });
      await pending;
    }
    return Object.fromEntries(Object.entries(ETF_INDICES).map(([etfCode, indexCode]) => [
      etfCode, valuations.get(indexCode) ?? { indexCode }
    ]));
  };
}

module.exports = { createIndexValuationLoader, parseBaifenwei, parseCsindex };
