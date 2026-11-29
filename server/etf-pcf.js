'use strict';

const { SaxesParser } = require('saxes');
const { getMarket } = require('../config/etfs');
const { shanghaiClock } = require('./trading-calendar');

// Exchange endpoints and XML fields: https://akshare.akfamily.xyz/data/fund/fund_public.html#fund-etf-pcf
const SSE_URL = 'https://query.sse.com.cn/etfDownload/downloadETF2Bulletin.do';
const SZSE_INDEX = 'https://www.szse.cn/api/report/ShowReport/data';
const SZSE_FILES = 'https://reportdocs.static.szse.cn/files/text/ETFDown/';
const CACHE_MS = 30 * 60 * 1000;

function documentText(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('gb18030', { fatal: true }).decode(bytes);
  }
}

function decimal(value) {
  if (!value) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function parsePcf(bytes, code) {
  const shenzhen = getMarket(code) === 0;
  const group = shenzhen ? 'Components' : 'ComponentList';
  const metadata = Object.create(null);
  const components = [];
  const stack = [];
  let component;
  const parser = new SaxesParser();
  parser.on('doctype', () => { throw new Error('申赎清单 XML 包含不支持的文档类型'); });
  parser.on('opentag', ({ name }) => {
    const tag = name.split(':').at(-1);
    stack.push({ tag, text: '' });
    if (stack.length === 3 && stack[1].tag === group && tag === 'Component') {
      component = Object.create(null);
    }
  });
  const readText = (text) => {
    if (stack.length === 2 || (stack.length === 4 && component)) stack.at(-1).text += text;
  };
  parser.on('text', readText);
  parser.on('cdata', readText);
  parser.on('closetag', () => {
    const { tag, text } = stack.pop();
    if (stack.length === 1 && tag !== group) metadata[tag] = text.trim();
    if (component && stack.length === 3) component[tag] = text.trim();
    if (component && stack.length === 2 && tag === 'Component') {
      const securityCode = component[shenzhen ? 'UnderlyingSecurityID' : 'InstrumentID'];
      const quantity = decimal(component[shenzhen ? 'ComponentShare' : 'Quantity']);
      if (!securityCode || quantity === null || quantity < 0) throw new Error('申赎清单证券代码或数量无效');
      components.push({
        code: securityCode,
        name: component[shenzhen ? 'UnderlyingSymbol' : 'InstrumentName'] || null,
        market: component[shenzhen ? 'UnderlyingSecurityIDSource' : 'UnderlyingSecurityID'] || null,
        quantity,
        cashFlag: component[shenzhen ? 'SubstituteFlag' : 'SubstitutionFlag'] || null,
        creationCash: decimal(component[shenzhen ? 'CreationCashSubstitute' : 'SubstitutionCashAmount']),
        redemptionCash: decimal(component[shenzhen ? 'RedemptionCashSubstitute' : 'SubstitutionCashAmount']),
        isCash: shenzhen && securityCode === '159900'
      });
      component = null;
    }
  });
  parser.write(documentText(bytes)).close();
  if (metadata[shenzhen ? 'SecurityID' : 'FundInstrumentID'] !== code) {
    throw new Error('申赎清单基金代码与请求不符');
  }
  const tradeDate = metadata.TradingDay?.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  const dateMs = Date.parse(tradeDate + 'T00:00:00Z');
  if (!Number.isFinite(dateMs) || new Date(dateMs).toISOString().slice(0, 10) !== tradeDate) {
    throw new Error('申赎清单交易日期无效');
  }
  const creationUnit = decimal(metadata.CreationRedemptionUnit);
  if (!components.length || !(creationUnit > 0)) throw new Error('申赎清单缺少证券明细或最小申赎单位');
  return {
    code, tradeDate, creationUnit, components,
    navPerUnit: decimal(metadata.NAVperCU),
    previousCash: decimal(metadata[shenzhen ? 'CashComponent' : 'PreCashComponent']),
    estimatedCash: decimal(metadata[shenzhen ? 'EstimateCashComponent' : 'EstimatedCashComponent'])
  };
}

function createPcfLoader({ fetchImpl = fetch, now = () => new Date(), logger = console } = {}) {
  const cached = new Map();
  const pending = new Map();

  async function request(url, referer) {
    const response = await fetchImpl(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', ...(referer ? { Referer: referer } : {}) },
      signal: AbortSignal.timeout(6500)
    });
    if (!response.ok) throw new Error('交易所申赎清单 HTTP ' + response.status);
    return response;
  }

  async function refresh(code, attemptedAt) {
    const shenzhen = getMarket(code) === 0;
    let url = SSE_URL + '?fundCode=' + code;
    let filingDate;
    if (shenzhen) {
      const start = new Date(attemptedAt.getTime() - 30 * 86400000);
      const params = new URLSearchParams({
        SHOWTYPE: 'JSON', CATALOGID: 'sgshqd', TABKEY: 'tab1', txtJCorDH: code,
        txtStart: shanghaiClock(start).date, txtEnd: shanghaiClock(attemptedAt).date
      });
      const index = await request(SZSE_INDEX + '?' + params, 'https://www.szse.cn/');
      const matches = JSON.stringify(await index.json()).matchAll(new RegExp('pcf_' + code + '_(\\d{8})', 'g'));
      filingDate = [...matches].map((match) => match[1]).sort().at(-1);
      if (!filingDate) throw new Error('深交所近期未公布该 ETF 的申赎清单');
      url = SZSE_FILES + 'pcf_' + code + '_' + filingDate + '.xml';
    }
    const response = await request(url, shenzhen ? null : 'https://www.sse.com.cn/');
    const pcf = parsePcf(await response.arrayBuffer(), code);
    if (filingDate && filingDate !== pcf.tradeDate.replaceAll('-', '')) {
      throw new Error('深交所申赎清单日期与公告索引不一致');
    }
    const previous = cached.get(code);
    if (previous && pcf.tradeDate < previous.tradeDate) throw new Error('交易所返回了更早的申赎清单');
    const result = {
      ...pcf, source: shenzhen ? '深交所' : '上交所',
      sourceUrl: shenzhen ? url : 'https://www.sse.com.cn/disclosure/fund/etflist/',
      fetchedAt: now().toISOString(), stale: false
    };
    cached.set(code, result);
    return result;
  }

  return async function loadPcf(code) {
    if (!/^(?:5\d{5}|15\d{4})$/.test(code)) throw new Error('该基金代码不支持查询申赎清单');
    const current = now();
    const previous = cached.get(code);
    if (previous && current.getTime() - Date.parse(previous.fetchedAt) < CACHE_MS &&
        shanghaiClock(new Date(previous.fetchedAt)).date === shanghaiClock(current).date) return previous;
    if (!pending.has(code)) {
      const task = refresh(code, current).catch((error) => {
        logger.warn?.(`[etf-pcf] ${code}: ${error.message}`);
        if (previous) return { ...previous, stale: true };
        throw error;
      }).finally(() => pending.delete(code));
      pending.set(code, task);
    }
    return pending.get(code);
  };
}

module.exports = { createPcfLoader, parsePcf };
