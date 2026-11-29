'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');

function reviewHarness(fetch) {
  const context = vm.createContext({
    AbortController,
    fetch,
    document: {
      querySelector: () => ({}),
      createElement: (tag) => ({
        tag, classList: { add() {} }, children: [],
        append(...children) { this.children.push(...children); }
      })
    },
    window: { addEventListener() {} },
    setInterval() {}
  });
  vm.runInContext(source.replace(/\ninitializePage\(\);/, ''), context);
  vm.runInContext(`
    createElement = (tag, className, textContent) => ({
      tag, className, textContent, children: [], handlers: {}, dataset: {},
      classList: { toggle() {} },
      style: { setProperty() {} },
      append(...children) { this.children.push(...children); },
      setAttribute() {},
      addEventListener(type, handler) { this.handlers[type] = handler; }
    });
  `, context);
  return { evaluate: (code) => vm.runInContext(code, context) };
}

test('share table shows the last official value and date without a scheduled-fetch badge', () => {
  const { evaluate } = reviewHarness();
  const result = evaluate(`(() => {
    state.summary = { apiVersion: EXPECTED_API_VERSION, shareSyncStatus: {
      targetDate: '2026-11-24', scheduleState: 'scheduled'
    } };
    const row = {
      code: '159915', tradeDate: '2026-11-24', shareMetricStatus: 'pending',
      latestOfficialMetricStatus: 'ready', latestOfficialShareDeltaDate: '2026-11-23',
      latestOfficialShareDelta: 741000000, latestOfficialEstimatedSubscription: 1700595000
    };
    const cells = ['shareDelta', 'estimatedSubscription'].map((field) => {
      const [button, date] = createShareMetricCell(row, field).children[0].children;
      return [button.children[0].textContent, date.textContent];
    });
    state.rows = [{ ...row, code: '159516', latestOfficialShareDelta: 411000000 }, row];
    state.sortKey = 'shareDelta';
    return { cells, sortedCodes: visibleRows().map((item) => item.code) };
  })()`);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    cells: [['+7.41 亿份', '11-23'], ['+17.01 亿', '11-23']],
    sortedCodes: ['159915', '159516']
  });
});

test('a recent quote refresh failure shows an update-delay badge instead of stale data', () => {
  const { evaluate } = reviewHarness();
  const children = evaluate(`(() => {
    const row = {
      code: '510300', name: '沪深300ETF华泰柏瑞', category: '宽基核心', tone: 'broad',
      isStale: false, quoteStatus: 'fresh', refreshWarning: '最近抓取失败：UND_ERR_SOCKET',
      isPinned: false, isHighlighted: false, historyStatus: 'ready'
    };
    return createEtfCell(row).children[0].children[2].children;
  })()`);
  const warning = children.find((child) => child.textContent === '更新延迟');
  assert.equal(warning.className, 'freshness-tag');
  assert.match(warning.title, /UND_ERR_SOCKET/);
  assert.ok(children.every((child) => child.textContent !== '数据过期'));
});

test('confirmed splits, merges and conversions segment the 250-day chart even on its last day', () => {
  const { evaluate } = reviewHarness();
  for (const [kind, label] of [
    ['share_split', '份额拆分'], ['share_merge', '份额合并'], ['share_conversion', '份额折算']
  ]) {
    const points = [
      { tradeDate: '2026-11-20', shares: 1e8, cumulativeEstimatedSubscription: 1e8, estimatedSegment: 1 },
      { tradeDate: '2026-11-23', shares: 2e8, estimateGapReason: kind, shareAction: { kind, status: 'confirmed' } }
    ];
    const chart = evaluate(`buildShareOption({ points: ${JSON.stringify(points)} }, {}, false)`);
    assert.equal(chart.series[1].name, '分段累计估算净申赎');
    assert.equal(chart.series[1].data[1], null);
    assert.match(chart.tooltip.formatter([{dataIndex:1}]), new RegExp(`公告确认${label}`));
  }
});

test('a pending share event keeps the estimate and evidence identifies its review status and kind', () => {
  const { evaluate } = reviewHarness();
  const action = { kind: 'share_merge', status: 'pending', date: '2026-11-23' };
  const point = {
    tradeDate: '2026-11-23', shares: 2e8, cumulativeEstimatedSubscription: 1e8, estimatedSegment: 1,
    estimateGapReason: 'share_merge', shareAction: action
  };
  const chart = evaluate(`buildShareOption({ points: ${JSON.stringify([point])} }, {}, false)`);
  assert.equal(chart.series[1].name, '累计估算净申赎');
  assert.equal(chart.series[1].data[0], 1);
  assert.match(chart.tooltip.formatter([{dataIndex:0}]), /份额合并待核对/);
  assert.doesNotMatch(chart.tooltip.formatter([{dataIndex:0}]), /公告确认/);
  const dividend = {
    ...point, estimateGapReason: null, shareAction: { kind: 'distribution', status: 'confirmed' }
  };
  const unchanged = evaluate(`buildShareOption({ points: ${JSON.stringify([dividend])} }, {}, false)`);
  assert.equal(unchanged.series[1].name, '累计估算净申赎');
  assert.equal(unchanged.series[1].data[0], 1);
  const evidenceText = (event, status) => {
    const evidence = { shares: { status } };
    return evaluate(`createReviewEvidence(${JSON.stringify(evidence)}, null, null, ${JSON.stringify(event)})`)
      .children[1].children[1].children[1].children[0].textContent;
  };
  assert.match(evidenceText(action, 'ready'), /份额合并待核对/);
  assert.match(evidenceText({ ...action, status: 'confirmed' }, 'corporate_action'), /份额合并已核对/);
});
