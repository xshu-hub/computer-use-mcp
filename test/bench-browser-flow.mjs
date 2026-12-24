// node test/bench-browser-flow.mjs results.json [baseline-root] [rounds] [--broker]
// Named arguments also work, e.g. --output results.json --candidate-root . --rounds 20.
// Only disposable headless Edge profiles, a loopback fixture and the stdio MCP client.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { browserFixture } from './browser-fixture.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  broker: { type: 'boolean' }, output: { type: 'string' }, rounds: { type: 'string' },
  'candidate-root': { type: 'string' }, 'baseline-root': { type: 'string' },
} });
const output = values.output ?? positionals.shift();
const baseline = values['baseline-root'] ?? positionals.shift();
const rounds = Number(values.rounds ?? positionals.shift() ?? 20);
assert(output && !positionals.length && Number.isInteger(rounds) && rounds > 0 && rounds <= 100,
  'Expected output.json [baseline-root] [rounds from 1 to 100] [--broker]');
const roots = { current: path.resolve(values['candidate-root'] ?? path.join(import.meta.dirname, '..')) };
if (baseline) roots.base = path.resolve(baseline);
const labels = Object.keys(roots);
const tasks = ['click', 'search', 'delayed'];
const broker = Boolean(values.broker);
const clients = {}, samples = [], logs = new Map();
const clock = () => performance.now();
const dispatchMs = 65, responseMs = 180;

// Same geometry for all cases. Use small, separately identified beacons for
// milestones so the test never needs a second DevTools or desktop connection.
const page = `<!doctype html><meta charset="utf-8"><title>Search fixture</title>
<link rel="icon" href="data:,"><style>body{font:18px Arial;background:#eee}
input,button{position:absolute;top:120px;height:48px;font:inherit;box-sizing:border-box}
input{left:40px;width:612px}button{left:668px;width:132px}p{position:absolute;left:40px;top:200px}</style>
<input aria-label="Search" placeholder="Search" id="q"><button id="b">Search</button><p id="r">No search yet</p>
<script>
  const emit = name => navigator.sendBeacon(name, '');
  const q = document.querySelector('#q'), b = document.querySelector('#b'), r = document.querySelector('#r');
  q.oninput = e => emit(e.isTrusted && q.value === 'Jev' ? 'input' : 'invalid');
  b.onclick = async e => {
    emit(e.isTrusted ? 'click' : 'invalid');
    if (location.pathname.endsWith('/delayed')) {
      await new Promise(resolve => setTimeout(resolve, ${dispatchMs}));
      const reply = await fetch('submit', { method: 'POST' });
      r.textContent = await reply.text();
      emit('receipt');
    } else r.textContent = q.value ? 'Results for ' + q.value : 'Type something first';
    requestAnimationFrame(() => requestAnimationFrame(() => emit('frame')));
  };
</script>`;

const server = createServer(async (req, res) => {
  req.resume();
  const [, id, action] = req.url.split('/');
  const log = logs.get(id);
  if (req.method === 'GET' && (action === 'init' || (log && tasks.includes(action)))) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(page);
  }
  if (!log || req.method !== 'POST') return res.writeHead(404).end();
  log.push({ action, at: clock() });
  if (action === 'submit') {
    await delay(responseMs);
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Receipt confirmed');
  }
  res.writeHead(204).end();
});

async function digest(root) {
  const hash = createHash('sha256');
  for (const file of ['mcp/server.mjs', 'mcp/browser.mjs', 'mcp/autonomy.mjs', 'extension/page-operations.js']) {
    hash.update(await readFile(path.join(root, file)));
  }
  return hash.digest('hex');
}

async function start(label, origin) {
  const cwd = roots[label];
  const hash = await digest(cwd);
  const fixture = await browserFixture(broker ? 'auto' : 'off', {
    WCU_BROWSER_APP: 'edge', WCU_COMPUTER_USE_ENABLED: '0',
    WCU_SETTINGS_JSON: JSON.stringify({ browserExtension: false, browserApp: 'edge', computerUseEnabled: false,
      browserSignIn: false, browserVisible: false }),
  });
  const client = new McpTestClient(process.execPath, [path.join(cwd, 'mcp/server.mjs')], { env: fixture.env, cwd });
  const call = async (name, args) => {
    const reply = await client.call(name, args);
    client.transcript.length = 0; // Do not retain preview images across rounds.
    assert(!reply.isError, `${label} ${name} failed: ${reply.content[0].text.slice(0, 200)}`);
    return JSON.parse(reply.content[0].text);
  };
  const state = clients[label] = { client, fixture, call, hash };
  await client.init();
  state.tab = (await call('set_value', { elementId: 'agent:new-tab', value: origin + '/0/init', includeScreenshot: false })).opened.id;
  const { browserLane } = await call('list_windows', {});
  const browser = browserLane.browsers.find(b => b.tabs?.some(tab => tab.id === state.tab));
  assert.equal(browser?.source, 'agent');
  assert.equal(browser.visible, false);
  assert.match(browser.name, /Edge/i);
}

async function run(label, task, round, origin) {
  const { call, tab } = clients[label];
  const id = String(logs.size + 1), log = [];
  logs.set(id, log);
  await call('set_value', { elementId: tab + ':address', value: `${origin}/${id}/${task}`, includeScreenshot: false });
  const find = async (query, controlType) => {
    const { results } = await call('find', { browserTab: tab, query, controlType });
    assert(results.length > 0, `${label} ${task} missing ${query}`);
    return results[0].id;
  };
  const field = await find('Search', 'Edit'), button = await find('Search', 'Button');
  const expected = { click: 'Type something first', search: 'Results for Jev', delayed: 'Receipt confirmed' }[task];
  const args = task === 'search' ? { browserTab: tab, steps: [
    { action: 'set_value', arguments: { elementId: field, value: 'Jev' } },
    { action: 'click', arguments: { elementId: button } },
  ] } : task === 'click' ? { browserTab: tab, x: 734, y: 144, button: 'left' }
    : { browserTab: tab, elementId: button, expectText: expected };
  const start = clock();
  const result = await call(task === 'search' ? 'batch' : 'click', args);
  const done = clock() - start;
  if (task === 'search') {
    assert.equal(result.completed, 2);
    assert.equal(result.stopReason, 'completed');
  }
  if (task === 'delayed') assert.equal(result.textCheck, 'appeared', 'The original click must verify the delayed receipt');
  // Independent verification is outside the measured request. Wait for the
  // frame even if a faster client has already returned to its caller.
  await find(expected);
  const deadline = clock() + 3000;
  const events = task === 'search' ? ['input', 'click', 'frame'] : task === 'delayed'
    ? ['click', 'submit', 'receipt', 'frame'] : ['click', 'frame'];
  while (log.length < events.length && clock() < deadline) await delay(10);
  const times = Object.fromEntries(log.map(e => [e.action, e.at - start]));
  assert.deepEqual(log.map(e => e.action).sort(), [...events].sort(), `${label} ${task} events`);
  const timings = { ...times, done, tail: done - times.click, clickToFrame: times.frame - times.click };
  if (task === 'search') timings.gap = times.click - times.input;
  if (task === 'delayed') timings.submitToReceipt = times.receipt - times.submit;
  if (round >= 0) samples.push({ label, round, task, timings, writes: log.filter(e => e.action === 'submit').length });
  return log.length;
}

function percentiles(values) {
  values.sort((a, b) => a - b);
  const at = p => {
    const i = (values.length - 1) * p, lo = Math.floor(i);
    return +(values[lo] + (i - lo) * (values[Math.ceil(i)] - values[lo])).toFixed(3);
  };
  return { p50: at(.5), p95: at(.95) };
}

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const counts = [];
try {
  for (const label of labels) await start(label, origin);
  for (let round = -1; round < rounds; round++) {
    for (const task of tasks) {
      for (const label of round % 2 ? [...labels].reverse() : labels) counts.push(await run(label, task, round, origin));
    }
  }
} finally {
  server.close();
  server.closeAllConnections();
  await Promise.all(Object.values(clients).map(async ({ client, fixture }) => {
    try { await client.closeAsync(7000); } finally { await fixture.close(); }
  }));
}

// A late duplicate must still fail the run after an individual trial finished.
assert.deepEqual([...logs.values()].map(log => log.length), counts);
const summary = {}, hashes = {};
for (const label of labels) {
  hashes[label] = clients[label].hash;
  assert.equal(await digest(roots[label]), hashes[label], `${label} changed during measurement`);
  summary[label] = {};
  for (const task of tasks) {
    const rows = samples.filter(r => r.label === label && r.task === task);
    assert.equal(rows.length, rounds);
    const timings = Object.fromEntries(Object.keys(rows[0].timings).map(key => [key, percentiles(rows.map(r => r.timings[key]))]));
    summary[label][task] = { count: rows.length, inputs: rows.filter(r => r.timings.input !== undefined).length,
      clicks: rows.filter(r => r.timings.click !== undefined).length, writes: rows.reduce((n, r) => n + r.writes, 0), timings };
  }
}
const report = { passed: true, node: process.version, transport: 'stdio', broker, rounds, warmups: 1,
  units: 'ms', browser: 'headless Edge', dispatchMs, responseMs, hashes,
  metrics: 'Navigation and target lookup excluded. Input/click/receipt/frame are loopback beacon arrivals. Frame follows two animation callbacks, not monitor presentation. Done is the tool response, before independent find. Gap = click minus input. Tail = done minus click. Writes count business POSTs only. Percentiles use linear interpolation.',
  summary, samples };
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ passed: true, broker, rounds, summary }));
