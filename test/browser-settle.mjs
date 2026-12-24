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
  if (url === '/frame' || url === '/pending' || url === '/decoration') return; // closed by the next navigation
  if (url === '/theme.css') {
    await delay(270);
    res.setHeader('Content-Type', 'text/css');
    return res.end('body { color: blue }');
  }
  if (url.startsWith('/step')) { await delay(230); return res.end('done'); }
  if (url === '/async.js') {
    res.setHeader('Content-Type', 'text/javascript');
    await delay(440);
    return res.end('document.querySelector("h1").textContent="Script completed"');
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (url === '/image') return res.end('<h1>Available</h1><img src="/decoration">');
  if (url === '/style') return res.end(`<h1>Pending</h1><script>
    const link=document.createElement('link'); link.rel='stylesheet'; link.href='/theme.css';
    link.onload=()=>document.querySelector('h1').textContent='Styled'; document.head.append(link);
  </script>`);
  if (url === '/edit') return res.end(`<input aria-label="City"><h1>Waiting</h1><script>
    document.querySelector('input').oninput = () => {
      const h = document.querySelector('h1'); h.setAttribute('aria-busy','true');
      setTimeout(async () => {
        await fetch('/step-field'); h.textContent='Validated'; h.removeAttribute('aria-busy');
      }, 85);
    };
  </script>`);
  if (url === '/local') return res.end(`<input aria-label="City"><h1>Before</h1>
    <button onclick="document.querySelector('h1').textContent='After'">Change</button>`);
  if (url === '/tail') return res.end('<h1>Ready now</h1><iframe src="/frame"></iframe>');
  if (url === '/script') return res.end(`<h1>Pending</h1><script>
    addEventListener('DOMContentLoaded', () => setTimeout(() => {
      const script = document.createElement('script');
      script.src = '/async.js';
      document.head.append(script);
    }, 55));
  </script>`);
  if (url === '/arrival' || url === '/arrival?late') { await delay(300); return res.end('<h1>Redirect completed</h1>'); }
  res.end(`<!doctype html><h1>Waiting</h1>
    <a href="/tail">Frame</a><a href="/script">Script</a>
    <button onclick="later()">Delayed</button><button onclick="chain()">Chain</button>
    <button onclick="setTimeout(()=>location.assign('/arrival'),65)">Redirect</button>
    <button onclick="fetch('/pending',{method:'POST'})">Pending</button>
    <button onclick="setInterval(()=>heading.textContent=Date.now(),25)">Ticker</button>
    <button onclick="heading.textContent='Updated'">Fast</button>
    <button onclick="heading.textContent='Working'; setTimeout(()=>location.assign('/arrival?late'),65)">Intermediate</button>
    <button onclick="heading.textContent='Working'; setTimeout(async()=>{const result=await fetch('/step-post',{method:'POST'});heading.textContent=(await result.text())==='done'?'Receipt returned':'Rejected'},65)">Submit</button>
    <button onclick="heading.textContent='Temporary'; requestAnimationFrame(()=>heading.textContent='Reconciled')">Redraw</button>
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
  const opened = await lane.run('set_value', { elementId: 'agent:new-tab', value: url + 'image' }, {});
  const tab = lane.tabs.get(opened.meta.opened.id);
  const timings = {};
  const navigate = name => lane.run('set_value', { elementId: tab.key + ':address', value: url + name, includeScreenshot: false }, {});
  assert.equal(opened.meta.settleReason, 'resources_pending');
  assert.match(opened.text, /Available/);
  assert.equal(tab.network, false);
  assert.equal(tab.acting, 0);
  const imageStart = Date.now();
  const image = await navigate('image');
  timings.Image = Date.now() - imageStart;
  assert.equal(image.meta.settleReason, 'resources_pending');
  assert.match(image.text, /Available/);
  assert.ok(timings.Image < 2600, 'Explicit navigation should not wait for a hanging image');
  assert.match((await navigate('style')).text, /Styled/, 'A stylesheet can affect element visibility and layout');
  await navigate('edit');
  const [field] = (await lane.find(tab, { query: 'City', maxResults: 1 })).meta.results;
  const batch = { batchSuppressObservation: true, batchStep: { nextElement: true } };
  const edit = await lane.run('set_value', { elementId: field.id, value: 'Paris' }, batch);
  assert.equal(edit.meta.verifyValue, 'Paris');
  assert.match((await lane.run('snapshot', { browserTab: tab.key, includeScreenshot: false }, {})).text, /Validated/);
  assert.equal(hits.get('/step-field'), 1);
  assert.equal(hits.get('/image'), 2);
  await navigate('local');
  const [localField] = (await lane.find(tab, { query: 'City', maxResults: 1 })).meta.results;
  const [change] = (await lane.find(tab, { query: 'Change', maxResults: 1 })).meta.results;
  const feedback = lane.localFeedback, call = lane.call;
  const armed = [];
  lane.call = function (target, objectId, fn, ...args) {
    if (fn === globalThis.wcuPageOperations.SELECT_ALL) armed.push('select');
    return call.call(this, target, objectId, fn, ...args);
  };
  lane.localFeedback = function (target, kind) {
    armed.push(kind);
    return feedback.call(this, target, kind);
  };
  try {
    await lane.run('set_value', { elementId: localField.id, value: 'London' }, batch);
    await lane.run('set_value', { elementId: localField.id, value: 'Rome' }, { batchSuppressObservation: true });
    await lane.run('click', { elementId: change.id, button: 'left' }, { batchSuppressObservation: true });
    assert.deepEqual(armed, ['inputFrame', 'select', 'select'],
      'Arm before selection to avoid racing insertText, only when the next element is explicit');
    assert.equal(feedback.call(lane, {tracking:true, requests:new Set(), frames:new Map([['main', {}]]),
      browser:{source:'extension'}}, 'inputFrame'), undefined, 'An older extension must not receive new page operations');
  } finally { lane.localFeedback = feedback; lane.call = call; }
  const results = {};
  const click = async label => {
    await navigate('');
    const [button] = (await lane.find(tab, { query: label, maxResults: 1 })).meta.results;
    const start = Date.now();
    const result = await lane.run('click', { elementId: button.id, button: 'left', includeScreenshot: false }, {});
    timings[label] = Date.now() - start;
    results[label] = result;
  };
  for (const label of ['Fast', 'Frame', 'Script', 'Delayed', 'Chain', 'Redirect', 'Intermediate', 'Submit', 'Redraw', 'Pending', 'Ticker']) await click(label);
  console.log(JSON.stringify({ timings, hits: Object.fromEntries(hits),
    reasons: Object.fromEntries(Object.entries(results).map(([name, result]) => [name, result.meta.settleReason])) }));
  for (const [name, text] of Object.entries({ Fast: 'Updated', Script: 'Script completed', Delayed: 'Validation completed',
    Chain: 'Chain completed', Redirect: 'Redirect completed', Intermediate: 'Redirect completed',
    Submit: 'Receipt returned', Redraw: 'Reconciled' })) {
    assert.ok(results[name].text.includes(text), `${name} returned before ${text}`);
    assert.equal(results[name].meta.settleReason, undefined, name);
  }
  assert.match(results.Frame.text, /Ready now/);
  assert.equal(results.Frame.meta.settleReason, 'resources_pending');
  assert.ok(timings.Frame < 2600, 'Do not wait out a long-tail frame when the main document is ready');
  assert.equal(results.Pending.meta.settleReason, 'network_pending');
  assert.ok(timings.Pending >= 2900 && timings.Pending < 5500, 'One request budget for an unresolved POST');
  assert.equal(results.Ticker.meta.settleReason, 'dom_changing');
  for (const route of ['/pending', '/tail', '/frame', '/script', '/async.js', '/arrival', '/arrival?late', '/step-post', '/step-late', '/step0', '/step1', '/step2']) {
    assert.equal(hits.get(route), 1, `Observe without replaying ${route}`);
  }

  // Cancel while the in-page observer is waiting on a continuously changing
  // document. A cancellation must retire its listener, even before CDP replies.
  const controller = new AbortController();
  const pending = lane.settle(tab, { signal: controller.signal }, tab.loadSeq, { localEdit: true });
  await delay(30);
  controller.abort();
  await assert.rejects(pending, /COMPUTER_USE_CANCELLED/);
  assert.equal(tab.dialogWaiters.length, 0);
  assert.equal(tab.loadWaiters.length, 0);
  await assert.rejects(lane.settle(tab, { deadlineAt: Date.now() + 40 }, tab.loadSeq, { localEdit: true }), /BROWSER_TIMEOUT/);
  assert.equal(tab.dialogWaiters.length, 0);
  assert.equal(tab.loadWaiters.length, 0);
  await lane.send(tab, 'Runtime.evaluate', { expression: "setTimeout(() => alert('Paused'), 50)" });
  const before = Date.now();
  await lane.settle(tab, {}, tab.loadSeq, { localEdit: true });
  assert.equal(tab.dialog?.type, 'alert');
  assert.ok(Date.now() - before < 900);
  await lane.key(tab, ['escape']);
} finally {
  await lane.shutdown();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await fixture.close();
}
