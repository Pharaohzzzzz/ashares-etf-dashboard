'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { API_VERSION, FINGERPRINT_FILES, getBuildId } = require('../server/runtime-version');

test('runtime version exposes a stable API contract and source fingerprint', () => {
  assert.equal(API_VERSION, 3);
  const first = getBuildId();
  const second = getBuildId();
  assert.match(first, /^[a-f0-9]{16}$/);
  assert.equal(first, second);
  const serverFiles = fs.readdirSync(path.join(__dirname, '..', 'server'))
    .filter((file) => file.endsWith('.js'));
  assert.deepEqual(serverFiles.filter((file) => !FINGERPRINT_FILES.includes(`server/${file}`)), []);
});

test('startup script detects an outdated backend before declaring it running', () => {
  const root = path.join(__dirname, '..');
  const script = fs.readFileSync(path.join(root, 'scripts', 'start-dashboard.ps1'), 'utf8');
  assert.match(script, /runtime-version\.js/);
  assert.match(script, /buildId/);
  assert.match(script, /apiVersion/);
  assert.match(script, /stop-dashboard\.ps1/);
});

test('Windows process guard accepts the same dashboard through a junction and rejects another entry',
  { skip: process.platform !== 'win32' }, (context) => {
    const root = path.join(__dirname, '..');
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'etf-process-test-'));
    const alias = path.join(fixture, 'alias');
    const other = path.join(fixture, 'index.js');
    fs.symlinkSync(root, alias, 'junction');
    fs.writeFileSync(other, '');
    context.after(() => {
      fs.unlinkSync(other);
      fs.rmdirSync(alias);
      fs.rmdirSync(fixture);
    });
    const result = execFileSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', [
        "$ErrorActionPreference = 'Stop'",
        '. $env:ETF_PROCESS_TEST_GUARD',
        "$nodePrefix = 'node.exe '",
        "$quote = [char]34",
        'Test-DashboardProcessEntry -CommandLine ($nodePrefix + $quote + $env:ETF_PROCESS_TEST_ALIAS + $quote) -EntryPath $env:ETF_PROCESS_TEST_EXPECTED -NodePath $env:ETF_PROCESS_TEST_NODE',
        'Test-DashboardProcessEntry -CommandLine ($nodePrefix + $quote + $env:ETF_PROCESS_TEST_OTHER + $quote) -EntryPath $env:ETF_PROCESS_TEST_EXPECTED -NodePath $env:ETF_PROCESS_TEST_NODE'
      ].join('\n')
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ETF_PROCESS_TEST_GUARD: path.join(root, 'scripts', 'dashboard-process.ps1'),
        ETF_PROCESS_TEST_NODE: process.execPath,
        ETF_PROCESS_TEST_EXPECTED: path.join(root, 'server', 'index.js'),
        ETF_PROCESS_TEST_ALIAS: path.join(alias, 'server', 'index.js'),
        ETF_PROCESS_TEST_OTHER: other
      }
    });
    assert.deepEqual(result.trim().split(/\r?\n/), ['True', 'False']);
  });
