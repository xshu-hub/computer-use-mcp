// Local, deterministic workloads measure tool calls and response bytes, not
// model tokens or success rates on OSWorld/real music services.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpTestClient } from './mcp-test-client.mjs';
import { browserFixture } from './browser-fixture.mjs';
import { runBatchExpect } from '../mcp/browser.mjs';

// Use a simulated clock to distinguish a quick recheck from a busy loop.
// Successful matches must still be validated against a fresh document state.
async function checkExpectTiming({ readMs, readyAt, timeoutMs, cancel = false }) {
  let time = 0, synced = 0;
  const reads = [];
  const outcome = await runBatchExpect({
    locator: { text: 'Ready' }, min: 1, max: 1, timeoutMs, deadline: 5000, batchDeadline: 5000,
    now: () => time,
    locate: async () => {
      reads.push(time);
      time += readMs;
      return { count: time >= readyAt ? 1 : 0, document: 'doc', load: 1 };
    },
    state: async () => { synced++; return { document: 'doc', load: 1 }; },
    wait: async ms => { time += ms; return !cancel; },
    isCancelled: () => false, classifyError: () => 'error',
  });
  assert.equal(synced, outcome.ok ? 1 : 0);
  return { reads, reason: outcome.reason };
}
assert.deepEqual(await checkExpectTiming({ readMs: 5, readyAt: 70, timeoutMs: 150 }), { reads: [0, 80], reason: null });
assert.deepEqual(await checkExpectTiming({ readMs: 5, readyAt: 800, timeoutMs: 600 }), { reads: [0, 80, 255, 510], reason: 'expectation' });
assert.deepEqual(await checkExpectTiming({ readMs: 40, readyAt: 70, timeoutMs: 500 }), { reads: [0, 290], reason: null });
assert.deepEqual(await checkExpectTiming({ readMs: 5, readyAt: 70, timeoutMs: 500, cancel: true }), { reads: [0], reason: 'cancelled' });

const page = `<!doctype html><meta charset="utf-8"><title>Batch fixture</title>
<label>Name <input id="name"></label><label>City <input id="city"></label><label>Note <textarea id="note"></textarea></label>
<label><input type="checkbox" id="agree">Agree</label><button onclick="document.querySelector('#out').textContent='FORM:'+document.querySelector('#name').value+':'+document.querySelector('#city').value+':'+document.querySelector('#note').value+':'+document.querySelector('#agree').checked">Submit fixture</button>
<label>Song <input id="song"></label><button onclick="document.querySelector('#out').textContent=document.querySelector('#song').value==='晴天'?'MUSIC:晴天:周杰伦':'MUSIC:empty'">Search song</button>
<form><label>Checked field<input oninput="setTimeout(()=>document.getElementById('guarded').disabled=true,25)"></label>
<button type="button" id="guarded" onclick="document.querySelector('#out').textContent='MUST_NOT_RUN'">Guarded submit</button></form>
<button onclick="document.querySelector('#out').textContent='Working'; setTimeout(()=>location.assign('/destination'),65)">Transition</button>
<button onclick="location.href='/destination'">Navigate</button><button onclick="alert('fixture dialog')">Dialog</button><button onclick="window.open('/destination')">Popup</button>
<button onclick="document.querySelector('#out').textContent='MUST_NOT_RUN'">Forbidden later step</button><p id="out">Ready</p>`;
const site = http.createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); response.end(request.url.startsWith('/destination') ? '<!doctype html><title>Destination</title><h1>Destination</h1>' : page); });
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-batch-browser-'));
await mkdir(path.join(root, 'local'));
const serverFixture = await browserFixture(process.env.WCU_TEST_DIRECT_ADAPTER === '0' ? 'auto' : 'off', {
  WCU_IMAGE_MODE: 'file', LOCALAPPDATA: path.join(root, 'local'),
});
const serverEntry = fileURLToPath(new URL('../mcp/server.mjs', import.meta.url));
const client = new McpTestClient(process.execPath, [serverEntry], { env: serverFixture.env });
const call = (name, args = {}) => client.call(name, args);
const data = result => JSON.parse(result.content[0].text);
const good = result => { assert.equal(result.isError, undefined, JSON.stringify(result)); return data(result); };
const open = async () => good(await call('set_value', { elementId: 'new-tab', value: `http://127.0.0.1:${site.address().port}/` })).opened.id;
const find = async (tab, query, controlType) => good(await call('find', { browserTab: tab, query, ...(controlType ? { controlType } : {}), maxResults: 20 })).results;
const ref = async (tab, query, controlType) => { const rows = await find(tab, query, controlType); assert.ok(rows.length, query); return rows[0].id; };
const reports = [], stops = [];
try {
  await client.init();
  const definitions=new Map((await client.request('tools/list')).tools.map(tool=>[tool.name,tool.inputSchema]));
  for (const workload of ['form','music']) {
    for (const mode of ['single','batch']) {
      const tab = await open();
      let steps, expected;
      if (workload === 'form') {
        steps = [];
        for (const [label,value] of [['Name','Fixture'],['City','Taipei'],['Note','test']]) steps.push({ action: 'set_value', arguments: { elementId: await ref(tab,label,'Edit'), value } });
        steps.push({ action: 'set_value', arguments: { elementId: await ref(tab,'Agree','CheckBox'), value: 'true' } });
        steps.push({ action: 'click', arguments: { elementId: await ref(tab,'Submit fixture','Button') } });
        expected = 'FORM:Fixture:Taipei:test:true';
      } else {
        steps = [{ action: 'set_value', arguments: { elementId: await ref(tab,'Song','Edit'), value: '晴天' } }, { action: 'click', arguments: { elementId: await ref(tab,'Search song','Button') } }];
        expected = 'MUSIC:晴天:周杰伦';
      }
      const results = [], started = performance.now();
      if (mode === 'single') for (const step of steps) { const result = await call(step.action, { ...(definitions.get(step.action).properties.browserTab?{browserTab:tab}:{}), ...step.arguments }); good(result); results.push(result); }
      else { const result = await call('batch', { browserTab: tab, steps }); good(result); assert.equal(data(result).completed, steps.length); results.push(result); assert.equal(result.content.filter(block => block.text === 'Final observation:').length, 1); }
      const durationMs = Math.round(performance.now() - started);
      assert.ok((await find(tab,expected)).length, 'The final form/search result must match');
      reports.push({ workload, mode, actions: steps.length, toolCalls: results.length, responseBytes: results.reduce((sum,result) => sum + Buffer.byteLength(JSON.stringify(result)), 0), durationMs, finalState: expected });
      await call('close_window', { browserTab: tab });
    }
  }
  {
    const tab = await open();
    const field = await ref(tab, 'Checked field', 'Edit'), submit = await ref(tab, 'Guarded submit', 'Button');
    const result = await call('batch', { browserTab: tab, steps: [
      { action: 'set_value', arguments: { elementId: field, value: 'review' } },
      { action: 'click', arguments: { elementId: submit } },
    ] });
    assert.equal(result.isError, true, 'Delayed validation must prevent the next action');
    assert.equal(data(result).completed, 1);
    assert.match(data(result).steps[1].error, /BROWSER_ELEMENT_DISABLED/);
    assert.equal((await find(tab, 'MUST_NOT_RUN')).length, 0);
    await call('close_window', { browserTab: tab });
  }
  for (const [button,reason] of [['Navigate','navigation'],['Transition','navigation'],['Dialog','dialog'],['Popup','newWindow']]) {
    const tab = await open();
    const first = await ref(tab,button,'Button'), later = await ref(tab,'Forbidden later step','Button');
    const result = await call('batch', { browserTab: tab, steps: [{ action: 'click', arguments: { elementId: first } }, { action: 'click', arguments: { elementId: later } }] });
    assert.equal(result.isError, true); assert.equal(data(result).stopReason, reason); assert.equal(data(result).completed, 1);
    assert.equal(data(result).steps.length, 1);
    if (reason === 'dialog') await call('keypress', { browserTab: tab, keys: ['Escape'] });
    assert.equal((await find(tab,'MUST_NOT_RUN')).length, 0);
    stops.push(reason); await call('close_window', { browserTab: tab });
  }
  // The same changes caused by the last step complete the plan.
  for (const [button,reason] of [['Navigate','navigation'],['Dialog','dialog'],['Popup','newWindow']]) {
    const tab = await open();
    const song = await ref(tab,'Song','Edit'), last = await ref(tab,button,'Button');
    const result = await call('batch', { browserTab: tab, steps: [{ action: 'set_value', arguments: { elementId: song, value: 'fixture' } }, { action: 'click', arguments: { elementId: last } }] });
    assert.equal(result.isError, undefined, JSON.stringify(data(result)));
    assert.equal(data(result).ok, true); assert.equal(data(result).completed, 2);
    assert.equal(data(result).stopReason, 'completed'); assert.equal(data(result).afterLastStep, reason);
    if (reason === 'dialog') await call('keypress', { browserTab: tab, keys: ['Escape'] });
    stops.push('last-' + reason); await call('close_window', { browserTab: tab });
  }
  const artifact = path.join(root, 'results.json');
  await writeFile(artifact, JSON.stringify({ passed: true, reports, stops, scope: 'real headless Chromium and local deterministic form/music fixtures; no model inference', root }, null, 2));
  console.log(JSON.stringify({ passed: true, reports, stops, artifact, root }));
} finally {
  try { await client.closeAsync(6000); }
  finally {
    site.close();
    site.closeAllConnections();
    await serverFixture.close();
  }
}
