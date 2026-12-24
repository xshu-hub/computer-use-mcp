// Opt-in WinForms benchmark. Only the fixture's own edit receives background
// writes. No activation, physical input, clipboard, screenshots or user profile.
// node test/bench-uia.mjs <results.json> [baseline-root] [rounds] [--broker]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { McpTestClient } from './mcp-test-client.mjs';

const [output, baseline, n = '10'] = process.argv.slice(2).filter(arg => arg !== '--broker');
const broker = process.argv.includes('--broker');
const rounds = Number(n);
assert(output && Number.isInteger(rounds) && rounds > 0 && rounds <= 100);
const sources = { current: path.resolve(import.meta.dirname, '..') };
if (baseline) sources.base = path.resolve(baseline);
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-native-bench-'));
const fixture = spawn('powershell.exe', ['-NoProfile', '-Sta', '-File', path.join(import.meta.dirname, 'uia-native-fixture.ps1'), root], {
  windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WCU_TEST_WINDOW_X: '-16000' },
});
let buffer = '', error = '';
const state = {};
fixture.stderr.on('data', b => error += b);
fixture.stdout.setEncoding('utf8').on('data', b => {
  const parts = (buffer + b).split('\n');
  buffer = parts.pop();
  for (const line of parts) Object.assign(state, JSON.parse(line.replace(/^\uFEFF/, '')));
});
const clients = {}, hashes = {}, samples = [];
const labels = Object.keys(sources);
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WCU_|WINDOWS_CU_)/i.test(key)));
async function run(label, round) {
  const client = clients[label];
  const target = { processId: state.pid, nativeWindowHandle: state.hwnd };
  const timings = {};
  async function call(step, action, args) {
    assert.equal(fixture.exitCode, null);
    const start = performance.now();
    const result = await client.call(action, { ...target, ...args });
    timings[step] = +(performance.now() - start).toFixed(3);
    assert(!result.isError, `${label} ${step} ${result.content[0].text.slice(0, 240)}`);
    assert(!result.content[0].text.includes('MASKED_FIXTURE_VALUE'));
    return JSON.parse(result.content[0].text);
  }
  const tree = await call('tree', 'accessibility_tree', { maxDepth: 5, includeOffscreen: true });
  assert(tree.nodeCount > 10 && !tree.truncated);
  const match = await call('first', 'find', { query: 'native needle', controlType: 'Edit', maxResults: 1, includeOffscreen: true });
  assert.equal(match.results.length, 1);
  const { id: elementId, value } = match.results[0];
  assert.equal(value, state.text ?? 'native needle');
  const info = await call('info', 'element_info', { elementId, detailLevel: 'full' });
  assert.equal(info.element.value, value);
  const text = `native needle ${label} ${round}`;
  const write = await call('write', 'set_value', { elementId, value: text, fallbackType: false });
  assert.equal(write.method, 'EM_REPLACESEL');
  const fresh = await call('readBack', 'element_info', { elementId, detailLevel: 'full' });
  assert.equal(fresh.element.value, text);
  const lookup = await call('value', 'find', { query: text, includeOffscreen: true });
  assert.deepEqual(lookup.results.map(r => r.id), [elementId]);
  assert.equal(state.text, text);
  const missing = await call('miss', 'find', { query: 'nonexistent control', includeOffscreen: true });
  assert.equal(missing.results.length, 0);
  assert(!missing.truncated && !lookup.truncated);
  timings.total = +Object.values(timings).reduce((a, b) => a + b).toFixed(3);
  samples.push({ label, round, timings, nodes: tree.nodeCount, firstScanned: match.scannedNodes, missScanned: missing.scannedNodes });
}

try {
  for (let i = 0; !state.ready && i < 300; i++) {
    assert.equal(fixture.exitCode, null, error);
    await delay(100);
  }
  assert(state.ready && state.pid === fixture.pid && state.hwnd !== state.foregroundAtReady);
  for (const label of labels) {
    const cwd = sources[label];
    hashes[label] = createHash('sha256').update(await readFile(path.join(cwd, 'scripts/windows-uia.ps1'))).digest('hex');
    const env = { ...clean, NODE_ENV: 'test', WCU_DATA_DIR: path.join(root, label), WCU_TEST_NATIVE_FIXTURE: randomBytes(16).toString('hex'),
      WCU_TEST_DIRECT_ADAPTER: broker ? '0' : '1', WCU_BROWSER_ENABLED: '0', WCU_INDICATOR: '0', WINDOWS_CU_POWERSHELL: 'powershell.exe' };
    const client = clients[label] = new McpTestClient(process.execPath, [path.join(cwd, 'mcp/server.mjs')], { cwd, env });
    await client.init();
  }
  // Discard two warm-up runs per process. Alternate which version goes first.
  for (let round = -2; round < rounds; round++) {
    for (const label of round % 2 ? [...labels].reverse() : labels) await run(label, round);
  }
  const summary = {};
  for (const label of labels) {
    const group = samples.filter(s => s.label === label && s.round >= 0);
    summary[label] = {};
    for (const step of Object.keys(group[0].timings)) {
      const data = group.map(s => s.timings[step]).sort((a, b) => a - b);
      summary[label][step] = { median: +((data[Math.floor((rounds - 1) / 2)] + data[Math.floor(rounds / 2)]) / 2).toFixed(3),
        p95: data[Math.ceil(rounds * 0.95) - 1] };
    }
  }
  const report = { broker, node: process.version, os: os.release(), hashes, rounds, units: 'ms', summary, samples };
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ broker, rounds, summary }));
} finally {
  await Promise.all(Object.values(clients).map(client => client.closeAsync(5000)));
  await writeFile(path.join(root, 'native-command.json'), '{"id":1,"action":"quit"}');
  for (let i = 0; fixture.exitCode === null && i < 50; i++) await delay(50);
  if (fixture.exitCode === null) fixture.kill();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
