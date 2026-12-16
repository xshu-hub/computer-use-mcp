// Local headless end-to-end benchmark. Usage: node test/bench-browser.mjs [auto|off] [sessions] [rounds] [orders|forms|frames]
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { isAbsolute } from 'node:path';
import { browserFixture, browserWaveStats } from './browser-fixture.mjs';
import { fileURLToPath } from 'node:url';
import { McpTestClient } from './mcp-test-client.mjs';

const [mode = process.platform === 'win32' ? 'auto' : 'off', count = '4', repeats = '5', scenario = 'orders'] = process.argv.slice(2);
const sessions = Number(count), rounds = Number(repeats);
assert.ok(['auto', 'off'].includes(mode));
assert.ok(['orders', 'forms', 'frames'].includes(scenario));
assert.ok(Number.isInteger(sessions) && sessions >= 1 && sessions <= 8);
assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 100);

// Opt in to a dedicated Chromium build without inheriting any profile, login or endpoint settings.
const custom = process.env.WCU_BROWSER_APP === 'custom';
const executable = process.env.WCU_BROWSER_EXE;
if (custom) assert.ok(executable && isAbsolute(executable) && existsSync(executable), 'Expected an absolute test browser executable');
const fixture = await browserFixture(mode, {
  WCU_COMPUTER_USE_ENABLED: '0', WCU_IMAGE_MODE: 'file',
  ...(custom && { WCU_BROWSER_APP: 'custom', WCU_BROWSER_EXE: executable }),
});
const rows = Array.from({ length: 80 }, (_, i) =>
  '<tr><td>Order ' + i + '</td><td><button>Inspect ' + i + '</button></td></tr>').join('');
const form = Array.from({ length: 160 }, (_, i) =>
  '<label>Field ' + i + '<input value="Record ' + i + '"></label>').join('');
const sections = Array.from({ length: 8 }, (_, i) =>
  '<iframe srcdoc="<p>Section ' + i + '</p><button>Inspect ' + i + '</button>"></iframe>').join('');
const site = http.createServer((req, res) => {
  const match = /^\/page\/(\d+)$/.exec(req.url);
  if (!match) return res.writeHead(404).end();
  const label = 'Workspace ' + match[1];
  res.writeHead(200, { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' });
  const controls = '<button>' + label + '</button><label><input type=checkbox>Complete</label>';
  const body = scenario === 'frames' ? '<iframe srcdoc="' + controls + '"></iframe>' + sections :
    controls + (scenario === 'forms' ? form : '<table>' + rows + '</table>');
  res.end('<!doctype html><title>' + label + '</title>' + body);
});
await new Promise((resolve, reject) => site.once('error', reject).listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + site.address().port + '/page/';
const samples = new Map(), images = new Set();
let calls = 0;
async function time(name, run) {
  const start = performance.now();
  const value = await run();
  if (!samples.has(name)) samples.set(name, []);
  samples.get(name).push(performance.now() - start);
  return value;
}
const server = fileURLToPath(new URL('../mcp/server.mjs', import.meta.url));
const started = performance.now();
const client = new McpTestClient(process.execPath, [server], { env: fixture.env });
const actors = Array.from({ length: sessions }, (_, i) => ({ browserSession: 'bench-' + i }));
const wave = (name, execute) => time(name, () => Promise.all(actors.map(execute)));
async function call(action, args) {
  calls++;
  const reply = await client.request('tools/call', { name: 'windows_computer_use_' + action, arguments: args });
  const text = reply.content[0].text;
  assert.ok(!reply.isError, action + ' failed: ' + text.slice(0, 400));
  return JSON.parse(text);
}
try {
  await client.init();
  samples.set('initialize', [performance.now() - started]);
  await time('toolsList', () => client.request('tools/list'));
  const open = async (actor, i) => {
    const result = await call('set_value', { browserSession: actor.browserSession, elementId: 'agent:new-tab', value: url + i });
    actor.browserTab = result.opened.id;
  };
  await wave('coldOpen', open);
  assert.equal(new Set(actors.map(a => a.browserTab)).size, sessions);
  const find = async (actor, i) => {
    const { results, tab } = await call('find', { ...actor, query: 'Workspace ' + i, controlType: 'button' });
    assert.equal(tab.id, actor.browserTab);
    assert.equal(results.length, 1);
    assert.equal(results[0].name, 'Workspace ' + i);
  };
  await wave('firstFind', find);
  for (let round = 0; round < rounds; round++) {
    await wave('find', find);
    await wave('tree', async actor => {
      const page = await call('accessibility_tree', actor);
      assert.equal(page.tab.id, actor.browserTab);
      assert.ok(page.lines > 0);
    });
    await wave('waitFor', async (actor, i) => {
      const wait = await call('wait_for', { ...actor, condition: 'text', query: 'Workspace ' + i, timeoutMs: 3000 });
      assert.equal(wait.verification, 'observed');
    });
    await wave('list', async actor => {
      const { browserLane } = await call('list_windows', { browserSession: actor.browserSession });
      const ids = browserLane.browsers.flatMap(browser => browser.tabs.map(tab => tab.id));
      assert.deepEqual(ids, [actor.browserTab], 'a workspace must only see its own tab');
    });
    await wave('batch', async actor => {
      const target = { text: 'Complete', controlType: 'checkbox' };
      const reply = await call('batch', { ...actor, steps: [
        { action: 'click', arguments: { target } },
        { action: 'expect', arguments: { target: { ...target, checked: round % 2 === 0 }, count: 1, timeoutMs: 1000 } },
      ] });
      assert.equal(reply.stopReason, 'completed');
    });
    const shots = await wave('screenshot', actor => call('screenshot', { ...actor, maxWidth: 640 }));
    // Validate files outside the measured interval.
    await Promise.all(shots.map(async ({ screenshot }) => {
      assert.equal(screenshot.delivery, 'file');
      assert.ok(screenshot.path && !images.has(screenshot.path));
      images.add(screenshot.path);
      const png = await readFile(screenshot.path);
      assert.equal(png.length, screenshot.bytes);
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(png.readUInt32BE(16), screenshot.width);
      assert.equal(png.readUInt32BE(20), screenshot.height);
    }));
  }
  await wave('warmOpen', open);
  await wave('close', actor => call('close_window', { browserSession: actor.browserSession }));
  const wavesMs = browserWaveStats(samples);
  console.log(JSON.stringify({ mode, sessions, rounds, scenario, calls, imageFiles: images.size, wavesMs,
    ...(custom && { browser: 'custom' }) }));
} catch (error) {
  console.error(client.stderr.slice(-1500));
  throw error;
} finally {
  site.close();
  site.closeAllConnections();
  await client.closeAsync(5000);
  await fixture.close();
}
