import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLocalUiServer } from '../../mcp/management-ui.mjs';
import { readRunTimeline } from '../../mcp/management-service.mjs';
import { createRunDomainManager, defaultRunEventFile } from '../../mcp/run-domain.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-run-timeline-'));
const eventFile = path.join(root, 'logs', 'run-events.jsonl');
const jsonl = records => records.map(record => JSON.stringify(record)).join('\n') + '\n';
const alpha = [
  { runId: 'run-1', eventId: 'e1', type: 'run.started', at: 1000, data: { connectionId: 'private-id', scope: { browserSession: 'alpha' }, maxSteps: 1000 } },
  { runId: 'run-1', eventId: 'e2', type: 'step.started', at: 1001, stepId: 'step-1', tool: 'click', label: 'private-label' },
  { runId: 'run-1', eventId: 'e3', type: 'step.finished', at: 1002, stepId: 'step-1', status: 'done', effectState: 'applied', data: {
    token: 'private-token', url: 'https://user:pass@example.test/private-path?q=private', args: { text: 'private-form' },
    browserTab: 'tab1', browser: 'edge', actionStatus: 'verified', elapsedMs: 1,
    evidence: { name: 'orders', rows: 0, complete: true, checkpointAvailable: false, checkpoint: 'private-ref', path: 'private-dir' },
    recovery: { required: false, actions: ['fresh_sync'], form: 'private-value', reason: 'Bearer private-token' },
  } },
  { runId: 'run-1', eventId: 'e4', type: 'run.finished', at: 1003, status: 'done' },
];
const beta = [
  { runId: 'run-2', type: 'run.started', browserSession: 'beta', at: 1000 },
  { runId: 'run-2', type: 'step.started', stepId: 'a', tool: 'wait', at: 1002 },
  { runId: 'run-2', type: 'step.started', stepId: 'b', tool: 'find', at: 1002 },
  { runId: 'run-2', type: 'tool.finished', stepId: 'b', data: { browser: 'chrome', actionStatus: 'verified' }, at: 1004 },
  { runId: 'run-2', type: 'step.finished', stepId: 'b', status: 'done', at: 1004 },
  { runId: 'run-2', type: 'step.finished', stepId: 'a', status: 'failed', at: 1005 },
];
const records = [alpha[0], ...beta.slice(0, 3), ...alpha.slice(1), ...beta.slice(3)];
const readFiltered = options => readRunTimeline({ browserSession: 'alpha', ...options });
let ui;
try {
  assert.equal(readRunTimeline().source, 'none');
  assert.equal(readRunTimeline({ dataDir: root }).missing, true);
  assert.equal(readRunTimeline({ eventFile: root }).ok, false);
  assert.equal(readRunTimeline({ runDomain: { events() { throw Error('private'); } } }).error, 'RUN_TIMELINE_UNAVAILABLE');
  await mkdir(path.dirname(eventFile));
  await writeFile(eventFile, jsonl(records) + 'not-json\n');
  const timeline = readFiltered({ eventFile });
  assert.equal(timeline.ok, true);
  assert.equal(timeline.source, 'file');
  assert.equal(timeline.skipped, 1);
  assert.equal(timeline.events.length, 4);
  assert.ok(timeline.events.every(event => event.browserSession === 'alpha'));
  assert.equal(timeline.runs.length, 1);
  assert.equal(timeline.runs[0].status, 'done');
  assert.equal(timeline.runs[0].maxSteps, 1000);
  assert.equal(timeline.runs[0].steps[0].effectState, 'applied');
  assert.equal(timeline.runs[0].steps[0].browserTab, 'tab1');
  assert.deepEqual(timeline.runs[0].recovery, { required: false, actions: ['fresh_sync'] });
  assert.deepEqual(timeline.runs[0].evidence, { name: 'orders', rows: 0, complete: true, checkpointAvailable: false });
  assert.doesNotMatch(JSON.stringify(timeline), /private|user:pass|example.test|beta|run-2/);
  const all = readRunTimeline({ dataDir: root });
  assert.equal(all.runs[0].browserSession, 'beta');
  assert.deepEqual(all.runs[0].steps.map(step => [step.tool, step.status, step.browser]), [['wait', 'failed', undefined], ['find', 'done', 'chrome']]);

  const injected = { events: () => records };
  assert.equal(readFiltered({ dataDir: root, runDomain: injected }).source, 'active');
  assert.equal(readFiltered({ eventFile, runDomain: injected }).source, 'file');
  const conflict = readFiltered({ runDomain: { events: () => [...alpha, { ...alpha[2], browserSession: 'beta' }] } });
  assert.deepEqual(conflict.events, []);
  const active = readFiltered({ runDomain: { list: () => [
    { runId: 'active-1', browserSession: 'alpha', status: 'running', steps: [{ status: 'running', effectState: 'unknown', fields: 'private' }] },
    { runId: 'active-2', browserSession: 'beta', steps: [] },
    { runId: 'unscoped', steps: [] },
  ] } });
  assert.equal(active.source, 'active');
  assert.equal(active.runs.length, 1);
  assert.equal(active.runs[0].runId, 'active-1');
  assert.equal(active.runs[0].steps[0].effectState, 'unknown');
  assert.doesNotMatch(JSON.stringify(active), /private|beta|unscoped/);

  ui = await createLocalUiServer({ managementService: { paths: { dataDir: root } }, env: {} });
  const url = ui.url + '/api/runs/timeline?browserSession=alpha';
  const headers = { 'x-wcu-request': '1', 'x-wcu-session': ui.sessionToken };
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url, { headers: { ...headers, authorization: 'Bearer wrong' } })).status, 403);
  assert.equal((await fetch(url, { headers, method: 'POST' })).status, 405);
  assert.equal((await fetch(url + '%20oops', { headers })).status, 400);
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), JSON.parse(JSON.stringify(timeline)));

  // Bound file reads by bytes, discard a partial UTF-8 line, retain old scope
  // declarations in the read window even when they fall outside the event cap.
  const noise = Array.from({ length: 225 }, (_, i) => ({ ...beta[1], stepId: 'b' + i, browserSession: 'beta' }));
  await writeFile(eventFile, jsonl([alpha[0], { padding: '字'.repeat(200000) }, ...alpha, ...noise]));
  const bounded = readRunTimeline({ eventFile });
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.events.length, 200);
  assert.equal(bounded.skipped, 0);
  assert.equal(readFiltered({ eventFile }).events.length, 4);
  await writeFile(eventFile, jsonl([alpha[0], ...noise.map(({ browserSession, ...record }) => ({ ...record, runId: 'run-1' }))]));
  assert.equal(readFiltered({ eventFile }).events.length, 200);
  await writeFile(eventFile, 'x'.repeat(512 * 1024 + 1 - Buffer.byteLength(jsonl(alpha)) - 1) + '\n' + jsonl(alpha));
  assert.equal(readFiltered({ eventFile }).events.length, 4);
  const liveDataDir = path.join(root, 'live');
  const manager = createRunDomainManager({ eventFile: defaultRunEventFile(liveDataDir), now: () => 12345 });
  const live = manager.get({ connectionId: 'runtime', browserSession: 'alpha', turnId: 'turn' });
  const first = live.beginStep({ tool: 'wait' });
  const second = live.beginStep({ tool: 'find' });
  live.finishStep({ stepId: second.stepId, data: { recovery: { readRetries: 1, pageReady: { ready: true }, reobserved: true } } });
  live.checkpoint({ stepId: first.stepId });
  live.finishStep({ stepId: first.stepId, ok: false });
  live.finish({ status: 'failed' });
  await manager.close();
  const written = readFiltered({ dataDir: liveDataDir, connectionId: 'runtime' });
  assert.equal(written.source, 'file');
  assert.equal(written.runs[0].checkpointAvailable, true);
  assert.equal(written.runs[0].stats.failed, 1);
  assert.equal(written.runs[0].stepCount, 2);
  assert.equal(written.runs[0].steps[0].status, 'failed');
  assert.deepEqual(written.runs[0].steps[1].recovery, { readRetries: 1, pageReady: true, reobserved: true });
  assert.deepEqual(written.events.map(event => event.seq), [1, 2, 3, 4, 5, 6, 7]);
  assert.doesNotMatch(JSON.stringify(written), /runtime|checkpointId|connectionId|turnId|effectId/);
  assert.deepEqual(readFiltered({ dataDir: liveDataDir, connectionId: 'other' }).events, []);
  console.log('management run timeline ok');
} finally {
  await ui?.close();
  await rm(root, { recursive: true, force: true });
}
