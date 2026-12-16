// Usage: node test/bench-firefox.mjs [tabs] [rounds] [buttons per page] [screenshot maxWidth]
// Measure Firefox DOM reads directly through BiDi, without MCP transport time.
import assert from 'node:assert/strict';
import http from 'node:http';
import { BidiBrowserLane, discoverGecko } from '../mcp/browser-bidi.mjs';
import { browserFixture, browserWaveStats } from './browser-fixture.mjs';

const [tabs = 1, rounds = 10, buttons = 2000, maxWidth] = process.argv.slice(2).map(Number);
assert.ok(Number.isInteger(tabs) && tabs >= 1 && tabs <= 8);
assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 100);
assert.ok(Number.isInteger(buttons) && buttons >= 50 && buttons <= 9000);

if (maxWidth !== undefined) assert.ok(Number.isInteger(maxWidth) && maxWidth >= 1 && maxWidth <= 7680);
const fixture = await browserFixture('off', { WCU_COMPUTER_USE_ENABLED: '0' });
const rows = Array.from({ length: buttons - 1 }, (_, i) => '<button>Choice ' + i + '</button>').join('');
const site = http.createServer((req, res) => {
  const match = /^\/page\/(\d+)$/.exec(req.url);
  if (!match) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' });
  res.end('<!doctype html><title>Firefox</title>' + rows + '<button>Last ' + match[1] + '</button>');
});
const samples = new Map();
const sizes = { native: [], scaled: [] };
let lane;
try {
  const executable = await discoverGecko(fixture.env);
  assert.ok(executable, 'Install Firefox before running this benchmark');
  await new Promise((resolve, reject) => site.once('error', reject).listen(0, '127.0.0.1', resolve));
  lane = new BidiBrowserLane({ env: fixture.env, executable });
  const actors = [];
  for (let i = 0; i < tabs; i++) {
    const value = 'http://127.0.0.1:' + site.address().port + '/page/' + i;
    const opened = await lane.run('set_value', { elementId: 'new-tab', value });
    actors.push({ browserTab: opened.meta.opened.id, query: 'Last ' + i, controlType: 'button' });
  }
  assert.equal(new Set(actors.map(actor => actor.browserTab)).size, tabs);
  // Drop one warm-up round. Every wave waits for the slowest tab.
  for (let round = 0; round <= rounds; round++) {
    for (const action of ['find', 'tree', 'wait_for']) {
      const started = performance.now();
      const results = await Promise.all(actors.map(actor => {
        if (action === 'tree') return lane.run(action, { browserTab: actor.browserTab, maxNodes: 50 });
        if (action === 'find') return lane.run(action, { ...actor, maxResults: 1 });
        return lane.run(action, { ...actor, condition: 'element', timeoutMs: 5000 });
      }));
      const elapsed = performance.now() - started;
      if (!samples.has(action)) samples.set(action, []);
      if (round) samples.get(action).push(elapsed);
      for (const [index, { meta }] of results.entries()) {
        if (action === 'find') {
          assert.equal(meta.count, 1);
          assert.equal(meta.results[0].name, actors[index].query);
        } else if (action === 'tree') {
          assert.equal(meta.lines, 50);
          assert.equal(meta.truncated, buttons > 50);
        } else assert.equal(meta.verification, 'observed');
      }
    }
    if (maxWidth !== undefined) {
      const captured = {};
      for (const mode of round % 2 ? ['native', 'scaled'] : ['scaled', 'native']) {
        const start = performance.now();
        const shots = await Promise.all(actors.map(({ browserTab }) =>
          lane.run('screenshot', { browserTab, maxWidth: mode === 'scaled' ? maxWidth : 0 })));
        const name = mode + 'Screenshot';
        const elapsed = performance.now() - start;
        if (!samples.has(name)) samples.set(name, []);
        if (round) samples.get(name).push(elapsed);
        captured[mode] = shots.map(({ screenshot }) => {
          const bytes = Buffer.from(screenshot.base64, 'base64');
          assert.equal(bytes.readUInt32BE(16), screenshot.width);
          assert.equal(bytes.readUInt32BE(20), screenshot.height);
          if (round) sizes[mode].push(bytes.length);
          return { width: screenshot.width, height: screenshot.height };
        });
      }
      for (const [i, { width, height }] of captured.native.entries()) {
        const target = Math.min(width, maxWidth);
        assert.deepEqual(captured.scaled[i], { width: target, height: Math.max(1, Math.round(height * target / width)) });
      }
    }
  }
  const elementIds = actors.map(actor => lane.tabs.get(actor.browserTab).ids.size);
  console.log(JSON.stringify({ browser: executable.name, perTabConcurrency: lane.capabilities.perTabConcurrency,
    tabs, rounds, buttons, elementIds, wavesMs: browserWaveStats(samples),
    ...(maxWidth !== undefined && { maxWidth, pngBytes: Object.fromEntries(Object.entries(sizes).map(([mode, bytes]) =>
      [mode, Math.round(bytes.reduce((a, b) => a + b, 0) / bytes.length)])) }) }));
} finally {
  site.close();
  site.closeAllConnections();
  try { await lane?.shutdown(); }
  finally { await fixture.close(); }
}
