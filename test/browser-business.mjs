// Exercise the public protocol. No browser mocks, user profile or desktop input.
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { McpTestClient } from './mcp-test-client.mjs';
import { browserFixture } from './browser-fixture.mjs';
import { readEvidenceBundle } from '../mcp/evidence-bundle.mjs';
import { readRunTimeline } from '../mcp/management-service.mjs';
import { classifyEffect } from '../mcp/run-tracker.mjs';
import { createLocalUiServer, createManagementService } from '../mcp/cli.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const longValue = '中'.repeat(76000);
const fixture = http.createServer((_, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>请稍候</title>
    <table><tr><th>Name</th><th>Price</th><th>Price</th></tr>
    <tr><td rowspan="2">Book</td><td>10</td><td>20</td></tr><tr><td>30</td><td>40</td></tr></table>
    <table id="empty"><tr><th>Name</th></tr></table>
    <button onclick="alert('Saved')">Save</button>
    <button onclick="this.textContent='Completed'">Next</button>
    <div hidden>
      <table id="long"><tr><th>Notes</th></tr><tr><td>${longValue}</td></tr></table>
      <table id="mixed"><tr><th>Notes</th></tr><tr><td>before</td></tr>
        <tr><td>${'中'.repeat(65532)}🙂,&quot;end&quot;</td></tr><tr><td>after</td></tr></table>
      <table id="wide"><tr><td colspan="999">too wide</td></tr></table>
    </div>`);
});
await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
const value = `http://127.0.0.1:${fixture.address().port}/`;
const cases = [];
async function checkWorkspaceStop(client, env, target, other) {
  const ui = await createLocalUiServer({ service: createManagementService({ env }), env,
    hostPortFile: path.join(env.WCU_DATA_DIR, 'control', 'host-ports.json') });
  try {
    const api = async (route, body) => {
      const response = await fetch(ui.url + route, { headers: { 'x-wcu-request': '1', 'x-wcu-session': ui.sessionToken,
        'content-type': 'application/json' }, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
      assert.equal(response.status, 200, route);
      return response.json();
    };
    const waiting = client.call('wait_for', { ...target, condition: 'text', query: 'never present', timeoutMs: 8000 });
    const session = target.browserSession;
    const recent = await api('/api/runs/timeline?browserSession=' + session);
    const source = recent.runs.find(r => r.evidence?.name === 'prices');
    const body = { runId: source.runId, name: source.evidence.name, browserSession: session };
    const preview = await api('/api/runs/evidence', body);
    assert.deepEqual(preview.rows, [['Book', '10', '20'], ['Book', '30', '40']]);
    assert.match(preview.sha256, /^[a-f0-9]{64}$/);
    for (const variant of [{ browserSession: other.browserSession }, { name: '../prices' }, { runId: 'unknown' }]) {
      const denied = await fetch(ui.url + '/api/runs/evidence', { method: 'POST',
        headers: { 'x-wcu-request': '1', 'x-wcu-session': ui.sessionToken, 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, ...variant }) });
      assert.equal(denied.status, 404);
    }
    let live;
    for (let i = 0; i < 30; i++) {
      await delay(100);
      const timeline = await api('/api/runs/timeline?browserSession=' + session);
      live = timeline.runs.some(r => r.steps.some(s => s.tool === 'wait_for' && s.status === 'running'));
      if (live) break;
    }
    assert.ok(live, 'Run Center should show the actual pending wait');
    const { active, instanceId } = await api('/api/session?browserSession=' + session);
    assert.ok(active && instanceId, 'The live connection must own this run');
    const stop = await api('/api/session', { op: 'stop', instanceId, browserSession: session });
    assert.equal(stop.browserSession, session);
    assert.equal(stop.stopped, true);
    const cancelled = await waiting;
    assert.equal(cancelled.isError, true);
    assert.match(cancelled.content[0].text, /CANCELLED|STOPPED/);
    const stillActive = await client.call('extract_table', other);
    assert.equal(JSON.parse(stillActive.content[0].text).extraction.rows.length, 2);
  } finally { await ui.close(); }
}
async function exercise(mode) {
  const isolated = await browserFixture(mode === 'broker' ? 'auto' : 'off', { WCU_RUN_DOMAIN_METADATA: '1' });
  try { await verify(mode, isolated.env); } finally { await isolated.close(); }
}
async function verify(mode, env) {
  const dir = env.WCU_DATA_DIR;
  const client = new McpTestClient(process.execPath, [path.resolve(import.meta.dirname, '../mcp/server.mjs')], { env });
  const ids = new Map();
  const steps = [];
  async function call(name, args, expectedError) {
    const result = await client.call(name, args);
    const body = result.content[0].text;
    if (expectedError) {
      assert.equal(result.isError, true, body.slice(0, 200));
      assert.match(body, expectedError);
      return;
    }
    assert.notEqual(result.isError, true, `${mode} ${name}: ${body.slice(0, 300)}`);
    const meta = result._meta;
    const session = args.browserSession ?? 'default';
    const run = meta?.['computer-use-mcp/runId'];
    assert.ok(run, name);
    if (!ids.has(session)) ids.set(session, run);
    assert.equal(ids.get(session), run);
    steps.push(meta['computer-use-mcp/stepId']);
    if (name === 'extract_table') assert.equal(result.content.length, 1, 'do not duplicate the table');
    if (name === 'click') assert.ok(meta['computer-use-mcp/effectId']);
    return JSON.parse(body);
  }
  try {
    await client.init();
    const { tools } = await client.request('tools/list');
    const hints = tools.find(t => t.name === 'evidence_bundle').annotations;
    assert.equal(hints.readOnlyHint, false);
    assert.equal(hints.idempotentHint, false);
    const open = async browserSession => (await call('set_value', { browserSession, elementId: 'new-tab', value })).opened.id;
    const alpha = { browserSession: 'alpha', browserTab: await open('alpha') };
    const beta = { browserSession: 'beta', browserTab: await open('beta') };
    assert.notEqual(ids.get('alpha'), ids.get('beta'));
    const first = await call('extract_table', alpha);
    assert.deepEqual(first.extraction.rows, [{ Name: 'Book', Price: '10', Price_2: '20' }, { Name: 'Book', Price: '30', Price_2: '40' }]);
    assert.equal(first.extraction.dataset_complete, true);
    assert.ok(first.observationRef);
    await call('extract_table', { ...beta, observationRef: first.observationRef }, /BROWSER_OBSERVATION_STALE/);
    const empty = await call('extract_table', { ...alpha, selector: '#empty', observationRef: first.observationRef });
    assert.equal(empty.extraction.dataset_complete, true);
    assert.equal(empty.extraction.rows.length, 0);
    const blank = await call('evidence_bundle', { ...alpha, name: 'blank', selector: '#empty' });
    assert.equal(blank.committed, true);
    assert.equal(blank.bundle.metadata.row_count, 0);
    assert.equal(blank.extraction.dataset_complete, true);
    const stopped = await call('extract_table', { ...alpha, selector: '#long' });
    assert.equal(stopped.extraction.coverage.oversized_row, true);
    assert.match(stopped.extraction.warnings.join(' '), /evidence_bundle/);
    assert.ok(JSON.stringify(stopped).length < 10000);
    const large = await call('evidence_bundle', { ...alpha, name: 'long', selector: '#long' });
    assert.equal(large.committed, true);
    assert.equal(large.bundle.metadata.row_count, 1);
    assert.equal(large.extraction.dataset_complete, true);
    assert.equal(large.extraction.preview_omitted, 'size');
    assert.ok(JSON.stringify(large).length < 10000);
    assert.equal((await readEvidenceBundle(large.bundle.path)).csv, `Notes\r\n${longValue}\r\n`);
    const mixed = { ...alpha, name: 'mixed', selector: '#mixed' };
    const head = await call('evidence_bundle', mixed);
    assert.equal(head.next_offset, 1);
    const middle = await call('evidence_bundle', { ...mixed, offset: 1, checkpoint: head.checkpoint });
    assert.equal(middle.next_offset, 2);
    const tail = await call('evidence_bundle', { ...mixed, offset: 2, checkpoint: middle.checkpoint });
    assert.equal(tail.extraction.dataset_complete, true);
    const combined = await readEvidenceBundle(tail.bundle.path);
    assert.deepEqual(combined.extraction.rows.map(row => row.Notes), ['before', '中'.repeat(65532) + '🙂,"end"', 'after']);
    await call('evidence_bundle', { ...alpha, name: 'wide', selector: '#wide' }, /EVIDENCE_INVALID.*column scan budget/);
    assert.ok(!(await readdir(path.join(dir, 'evidence'))).some(name => name.includes('wide')));
    const task = { ...alpha, name: 'prices', limit: 1 };
    const part = await call('evidence_bundle', task);
    assert.equal(part.committed, false);
    assert.ok(part.checkpoint);
    assert.equal(part.next_offset, 1);
    const finish = await call('evidence_bundle', { ...task, checkpoint: part.checkpoint, offset: part.next_offset });
    assert.equal(finish.committed, true);
    assert.equal(finish.bundle.metadata.row_count, 2);
    const destination = path.join(dir, 'evidence', 'prices');
    assert.equal(path.resolve(finish.bundle.path), destination);
    await call('evidence_bundle', task, /EVIDENCE_EXISTS/);
    const saved = await readEvidenceBundle(destination);
    assert.deepEqual(saved.extraction.rows, first.extraction.rows);
    assert.equal(saved.manifest.dataset_complete, true);
    const find = async query => (await call('find', { ...alpha, query, maxResults: 1 })).results[0].id;
    const dialog = await call('click', { browserSession: 'alpha', elementId: await find('Save') });
    assert.equal(dialog.dialog.type, 'alert');
    await call('keypress', { ...alpha, keys: ['Enter'] });
    await call('click', { browserSession: 'alpha', elementId: await find('Next') });
    assert.ok(await find('Completed'));
    await Promise.all([150, 10].map(milliseconds => call('wait', { milliseconds })));
    if (mode === 'broker') await checkWorkspaceStop(client, env, alpha, beta);
  } finally {
    client.child.stdin.end();
    const exited = await client.exited;
    assert.equal(exited.code, 0, client.stderr.slice(-500));
  }
  const eventFile = path.join(dir, 'logs', 'run-events.jsonl');
  const events = (await readFile(eventFile, 'utf8')).trim().split('\n').map(JSON.parse);
  const starts = events.filter(e => e.type === 'step.started');
  const ends = events.filter(e => e.type === 'step.finished');
  assert.equal(starts.length, ends.length);
  for (const stepId of steps) assert.equal(ends.filter(e => e.stepId === stepId).length, 1);
  for (const e of events.filter(e => e.type === 'tool.finished' && ['find', 'wait', 'extract_table'].includes(e.tool))) {
    assert.equal(e.effectState, 'not_applicable');
  }
  const view = readRunTimeline({ eventFile, browserSession: 'alpha' });
  assert.ok(view.runs[0]?.steps.length > 3);
  assert.ok(view.runs[0].steps.some(step => step.tabOrigin === 'created_tab'));
  assert.ok(view.runs[0].steps.some(step => step.profileKind === 'temporary_profile'));
  assert.ok(view.runs[0].steps.some(step => step.effectState === 'verified_not_applied' && step.errorCode === 'EVIDENCE_EXISTS'));
  assert.ok(view.events.every(e => e.runId === ids.get('alpha')));
  cases.push({ mode, runs: ids.size, steps: ends.length, rows: 2 });
}
try {
  assert.equal(classifyEffect({ mutating: true, dispatched: true, failed: true }), 'unknown');
  assert.equal(classifyEffect({ mutating: true, dispatched: true, status: 'executed', outcome: { verification: 'sent' } }), 'dispatched');
  if (process.platform === 'win32') await exercise('broker');
  await exercise('direct');
  console.log(JSON.stringify({ passed: true, cases }));
} finally {
  fixture.close();
}
