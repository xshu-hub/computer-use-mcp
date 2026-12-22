// node test/e2e/browser-business.mjs --matrix --rounds=3
// Add other channels/builds with repeated --browser=ABSOLUTE_PATH flags.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ordersSite, withBrowser } from './business-fixture.mjs';
import { computeLatencyStats } from './concurrency-harness.mjs';

async function checkExport(call, browserTab, root, page, expected) {
  const name = `orders-${page}`;
  const result = await call('evidence_bundle', { browserTab, name });
  const folder = path.join(root, 'evidence', name);
  assert.equal(result.committed, true);
  const manifest = JSON.parse(await readFile(path.join(folder, 'manifest.json'), 'utf8'));
  assert.deepEqual(result.bundle.manifest, manifest);
  for (const file of ['data.csv', 'data.csv.meta.json', 'extraction.json']) {
    const data = await readFile(path.join(folder, file));
    assert.equal(createHash('sha256').update(data).digest('hex'), manifest.files[file].sha256);
    if (file === 'data.csv') assert.equal(data.toString(), `Order,Amount\r\nTest-${page},${expected}\r\n`);
    if (file === 'extraction.json') assert.deepEqual(JSON.parse(data).rows, [{ Order: `Test-${page}`, Amount: String(expected) }]);
  }
}

async function exercise(options, checks) {
  const site = await ordersSite();
  try {
    const { metrics } = await withBrowser(options, async (call, env) => {
      const browserTab = (await call('set_value', { elementId: 'new-tab', value: site.url })).opened.id;
      const ref = async (query, controlType = 'Button') => {
        const { results } = await call('find', { browserTab, query, controlType });
        assert.equal(results.length, 1, query);
        return results[0].id;
      };
      let total = 0;
      for (const page of [1, 2]) {
        if (page === 2) await call('click', { elementId: await ref('Next page') });
        const { extraction } = await call('extract_table', { browserTab });
        const expected = site.amounts[page - 1];
        assert.deepEqual(extraction.rows, [{ Order: `Test-${page}`, Amount: String(expected) }]);
        total += Number(extraction.rows[0].Amount);
        checks.push(`orders-${page}`);
        await checkExport(call, browserTab, env.WCU_DATA_DIR, page, expected);
        checks.push(`export-${page}`);
      }
      await call('set_value', { elementId: await ref('Total amount', 'Edit'), value: String(total) });
      const click = await call('click', { elementId: await ref('Save total') }, true);
      assert.match(click, /Saving total/);
      await call('keypress', { browserTab, keys: ['Enter'] });
      const snapshot = await call('snapshot', { browserTab, includeScreenshot: false }, true);
      assert.ok(snapshot.includes(site.receipt), 'The original tab did not display the committed receipt');
      checks.push('alert');
    });
    const proof = await site.verify(options);
    checks.push('form', 'independent-receipt');
    return { metrics, proof };
  } finally { site.close(); }
}

function installed() {
  if (process.platform !== 'win32') return [['Chromium', '/usr/bin/chromium'], ['Chrome', '/usr/bin/google-chrome'], ['Firefox', process.env.WCU_TEST_FIREFOX_EXE || '/usr/bin/firefox']];
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
  return [['Chrome', 'Google/Chrome/Application/chrome.exe'], ['Edge', 'Microsoft/Edge/Application/msedge.exe'],
    ['Firefox', 'Mozilla Firefox/firefox.exe']].map(([name, rel]) => [name,
    process.env[`WCU_TEST_${name.toUpperCase()}_EXE`] || roots.map(root => path.join(root, rel)).find(existsSync)]);
}

function version(executable) {
  if (!executable || process.platform !== 'win32') return null;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '(Get-Item -LiteralPath $env:WCU_TEST_BINARY).VersionInfo.ProductVersion'],
  { env: { ...process.env, WCU_TEST_BINARY: executable }, windowsHide: true, timeout: 8000, encoding: 'utf8' }).trim();
}

const args = process.argv.slice(2);
const rounds = Number(args.find(arg => arg.startsWith('--rounds='))?.slice(9) ?? 1);
assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 100, '--rounds must be 1..100');
const candidates = args.includes('--matrix') ? installed() : [];
for (const arg of args.filter(arg => arg.startsWith('--browser='))) {
  const file = arg.slice(10);
  assert.ok(path.isAbsolute(file), '--browser requires an absolute path');
  candidates.push([path.basename(file), file]);
}
if (!candidates.length) candidates.push(['default', null]);
const mode = args.includes('--broker') ? 'auto' : 'off';
const results = [];
for (const [browser, executable] of candidates) {
  if ((browser !== 'default' && (!executable || !existsSync(executable))) || (mode === 'auto' && process.platform !== 'win32')) {
    results.push({ browser, status: 'SKIP', reason: mode === 'auto' && process.platform !== 'win32' ? 'Windows Broker required' : 'Browser not installed' });
    continue;
  }
  const samples = [];
  const row = { browser, samples };
  results.push(row);
  try {
    row.version = version(executable);
    for (let i = 0; i < rounds; ++i) {
      const sample = { checks: [] };
      samples.push(sample);
      Object.assign(sample, await exercise({ executable, mode }, sample.checks));
    }
    row.duration = computeLatencyStats(samples.map(sample => sample.metrics.durationMs));
    row.status = 'PASS';
  } catch (error) {
    row.reason = error.message.slice(0, 600);
    row.status = !executable && /BROWSER_LANE_UNAVAILABLE: [^\n]*(neither was found|none was found)/.test(row.reason) ? 'SKIP' : 'FAIL';
  }
}
const counts = Object.fromEntries(['PASS', 'FAIL', 'SKIP'].map(status => [status, results.filter(row => row.status === status).length]));
const status = counts.FAIL ? 'FAIL' : counts.SKIP ? 'SKIP' : 'PASS';
const historyFile = args.find(arg => arg.startsWith('--history='))?.slice('--history='.length);
const trend = [];
if (historyFile) {
  // Persist metrics only. No receipts, tab IDs, URLs or local browser paths.
  const saved = await readFile(historyFile, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const previous = saved.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)).reverse();
  const at = new Date().toISOString();
  for (const row of results) {
    const completed = row.samples?.filter(s => s.proof?.receiptVerified && s.proof.submissions === 1) ?? [];
    const record = { at, mode, browser: row.browser, version: row.version, status: row.status,
      attempted: row.samples?.length ?? 0, verified: completed.length,
      medianMs: row.duration?.medianMs, p95Ms: row.duration?.p95Ms,
      calls: completed.reduce((n, sample) => n + sample.metrics.calls, 0),
      responseBytes: completed.reduce((n, sample) => n + sample.metrics.responseBytes, 0) };
    const prior = previous.find(item => item.mode === mode && item.browser === row.browser && item.status === 'PASS');
    trend.push({ ...record, ...(prior && row.duration && { previousVersion: prior.version,
      medianDeltaMs: record.medianMs - prior.medianMs, p95DeltaMs: record.p95Ms - prior.p95Ms }) });
    await appendFile(historyFile, JSON.stringify(record) + '\n', { mode: 0o600 });
  }
}
console.log(JSON.stringify({ status, passed: status === 'PASS', mode, counts, rounds, results, ...(historyFile && { trend }) }));
process.exitCode = counts.FAIL ? 1 : counts.SKIP ? 77 : 0;
