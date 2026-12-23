// Action completion on a loopback server. No user profile or physical input.
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserLane } from '../mcp/browser.mjs';
import { browserFixture } from './browser-fixture.mjs';

const hits = new Map();
const server = http.createServer(async ({ url }, res) => {
  hits.set(url, (hits.get(url) ?? 0) + 1);
  res.setHeader('Cache-Control', 'no-store');
  if (url === '/frame' || url === '/pending') return; // closed by the next navigation
  if (url.startsWith('/step')) { await delay(230); return res.end('done'); }
  if (url === '/async.js') {
    res.setHeader('Content-Type', 'text/javascript');
    await delay(440);
    return res.end('document.querySelector("h1").textContent="Script completed"');
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (url === '/tail') return res.end('<h1>Ready now</h1><iframe src="/frame"></iframe>');
  if (url === '/script') return res.end(`<h1>Pending</h1><script>
    addEventListener('DOMContentLoaded', () => setTimeout(() => {
      const script = document.createElement('script');
      script.src = '/async.js';
      document.head.append(script);
    }, 55));
  </script>`);
  if (url === '/arrival') { await delay(300); return res.end('<h1>Redirect completed</h1>'); }
  res.end(`<!doctype html><h1>Waiting</h1>
    <a href="/tail">Frame</a><a href="/script">Script</a>
    <button onclick="later()">Delayed</button><button onclick="chain()">Chain</button>
    <button onclick="setTimeout(()=>location.assign('/arrival'),65)">Redirect</button>
    <button onclick="fetch('/pending',{method:'POST'})">Pending</button>
    <button onclick="setInterval(()=>heading.textContent=Date.now(),25)">Ticker</button>
    <button onclick="heading.textContent='Updated'">Fast</button>
    <script>
      const heading = document.querySelector('h1');
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      async function later() {
        heading.setAttribute('aria-busy','true');
        await wait(240);
        await (await fetch('/step-late')).text();
        heading.textContent = 'Validation completed';
        heading.removeAttribute('aria-busy');
      }
      async function chain() {
        for (let n=0; n<3; n++) { await wait(55); await (await fetch('/step'+n)).text(); }
        heading.textContent = 'Chain completed';
      }
    </script>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const fixture = await browserFixture('off', { WCU_BROWSER_APP: 'edge' });
const lane = new BrowserLane({ env: fixture.env });
try {
  const url = `http://127.0.0.1:${server.address().port}/`;
  const opened = await lane.run('set_value', { elementId: 'agent:new-tab', value: url }, {});
  const tab = lane.tabs.get(opened.meta.opened.id);
  const timings = {};
  const results = {};
  const click = async label => {
    await lane.run('set_value', { elementId: tab.key + ':address', value: url, includeScreenshot: false }, {});
    const [button] = (await lane.find(tab, { query: label, maxResults: 1 })).meta.results;
    const start = Date.now();
    const result = await lane.run('click', { elementId: button.id, button: 'left', includeScreenshot: false }, {});
    timings[label] = Date.now() - start;
    results[label] = result;
  };
  for (const label of ['Fast', 'Frame', 'Script', 'Delayed', 'Chain', 'Redirect', 'Pending', 'Ticker']) await click(label);
  console.log(JSON.stringify({ timings, hits: Object.fromEntries(hits),
    reasons: Object.fromEntries(Object.entries(results).map(([name, result]) => [name, result.meta.settleReason])) }));
  for (const [name, text] of Object.entries({ Fast: 'Updated', Script: 'Script completed', Delayed: 'Validation completed',
    Chain: 'Chain completed', Redirect: 'Redirect completed' })) {
    assert.ok(results[name].text.includes(text), `${name} returned before ${text}`);
    assert.equal(results[name].meta.settleReason, undefined, name);
  }
  assert.match(results.Frame.text, /Ready now/);
  assert.equal(results.Frame.meta.settleReason, 'resources_pending');
  assert.ok(timings.Frame < 2600, 'Do not wait out a long-tail frame when the main document is ready');
  assert.equal(results.Pending.meta.settleReason, 'network_pending');
  assert.ok(timings.Pending >= 2900 && timings.Pending < 5500, 'One request budget for an unresolved POST');
  assert.equal(results.Ticker.meta.settleReason, 'dom_changing');
  for (const route of ['/pending', '/tail', '/frame', '/script', '/async.js', '/arrival', '/step-late', '/step0', '/step1', '/step2']) {
    assert.equal(hits.get(route), 1, `Observe without replaying ${route}`);
  }

  // Cancel while the in-page observer is waiting on a continuously changing
  // document. A cancellation must retire its listener, even before CDP replies.
  const controller = new AbortController();
  const pending = lane.settle(tab, { signal: controller.signal }, tab.loadSeq, true);
  await delay(30);
  controller.abort();
  await assert.rejects(pending, /COMPUTER_USE_CANCELLED/);
  assert.equal(tab.dialogWaiters.length, 0);
  assert.equal(tab.loadWaiters.length, 0);
  await assert.rejects(lane.settle(tab, { deadlineAt: Date.now() + 40 }, tab.loadSeq, true), /BROWSER_TIMEOUT/);
  assert.equal(tab.dialogWaiters.length, 0);
  assert.equal(tab.loadWaiters.length, 0);
  await lane.send(tab, 'Runtime.evaluate', { expression: "setTimeout(() => alert('Paused'), 50)" });
  const before = Date.now();
  await lane.settle(tab, {}, tab.loadSeq, true);
  assert.equal(tab.dialog?.type, 'alert');
  assert.ok(Date.now() - before < 900);
  await lane.key(tab, ['escape']);
} finally {
  await lane.shutdown();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await fixture.close();
}
