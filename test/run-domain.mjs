import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRun, createRunDomainManager, defaultRunEventFile } from '../mcp/run-domain.mjs';
import { createRunTracker } from '../mcp/run-tracker.mjs';

for (const [name, code, effect] of [
  ['click', 'BROWSER_ELEMENT_COVERED', 'not_dispatched'],
  ['click', 'BROWSER_FILE_CHOOSER_GUARD', 'not_dispatched'],
  ['type_text', 'BROWSER_NO_FOCUSED_FIELD', 'not_dispatched'],
  ['batch', 'BROWSER_FILE_CHOOSER_GUARD', 'unknown'],
  ['set_value', 'BROWSER_SESSION_LIMIT_REACHED', 'not_dispatched'],
  ['batch', 'BROWSER_ELEMENT_COVERED', 'unknown'],
  ['click', 'BROWSER_DISCONNECTED', 'unknown'],
]) {
  const tracked = createRun();
  const tracker = createRunTracker({ get: () => tracked });
  const context = { connectionId: 'one', runDispatched: true };
  const args = name === 'batch' ? { steps: [{ action: 'click' }] } : {};
  tracker.begin(context, name, args);
  tracker.end(context, { name, args, result: { isError: true, content: [{ text: `${code}: fixture` }] } });
  assert.equal(tracked.snapshot().steps[0].effectState, effect);
  assert.equal(tracked.stats().unknownEffects, Number(effect === 'unknown'));
}

// The original serial API continues to work, including automatic ID creation.
const events = [];
const run = createRun({ runId: 'run-test', now: () => 1000, maxSteps: 2, onEvent: event => events.push(event) });
assert.equal(run.start().status, 'running');
assert.equal(run.beginStep({ tool: 'click', label: 'Submit', requestId: 'r1' }).index, 1);
run.phase('observation.created', { data: { text: 'safe', password: 'do-not-log' } });
run.phase('action.dispatched', { data: { token: 'do-not-log' } });
const ids = run.currentIds();
assert.match(ids.observationId, /^[0-9a-f-]{36}$/);
assert.match(ids.effectId, /^[0-9a-f-]{36}$/);
assert.equal(run.events().at(-1).effectId, ids.effectId);
run.finishStep({ ok: true, effectState: 'applied' });
assert.equal(run.snapshot().steps[0].effectState, 'applied');
run.finish({ status: 'done', reason: 'completed' });
assert.equal(run.snapshot().status, 'done');
assert.deepEqual(events.map(event => event.type), ['run.started', 'step.started', 'observation.created', 'action.dispatched', 'step.finished', 'run.finished']);
assert.doesNotMatch(JSON.stringify(events), /do-not-log/);
assert.throws(() => run.beginStep(), /RUN_NOT_ACTIVE/);
assert.equal(run.phase('tool.finished'), null);
assert.equal(run.finish({ status: 'failed' }).status, 'done');

// Same turn, identical timestamps, concurrent requests finishing in either order.
for (const reversed of [false, true]) {
  const parallel = createRun({ now: () => 7, maxSteps: 2 });
  const a = parallel.beginStep({ tool: 'click', requestId: 'r1', effectId: 'eff-1' });
  const b = parallel.beginStep({ tool: 'snapshot', requestId: 'r2', observationId: 'obs-2' });
  assert.throws(() => parallel.beginStep(), /RUN_MAX_STEPS/);
  assert.throws(() => parallel.finishStep(), /RUN_STEP_ID_REQUIRED/);
  assert.equal(parallel.currentIds(a.stepId).effectId, 'eff-1');
  assert.equal(parallel.currentIds(b.stepId).observationId, 'obs-2');
  assert.equal(parallel.currentIds(b.stepId).effectId, undefined);
  assert.notEqual(a.contextId, b.contextId);
  const checkpoint = parallel.checkpoint({ stepId: a.stepId, value: 'do-not-log' });
  assert.equal(checkpoint.effectId, 'eff-1');
  assert.doesNotMatch(JSON.stringify(checkpoint), /do-not-log/);
  const order = reversed ? [b, a] : [a, b];
  for (const { stepId, tool } of order) {
    const phase = parallel.phase('tool.finished', { stepId });
    assert.equal(phase.tool, tool);
    const finished = parallel.finishStep({ stepId, ok: tool === 'snapshot' });
    assert.equal(finished.stepId, stepId);
    assert.equal(parallel.finishStep({ stepId }), null);
    assert.equal(parallel.phase('late', { stepId }), null);
  }
  assert.equal(parallel.stats().succeeded, 1);
  assert.equal(parallel.stats().failed, 1);
  assert.equal(parallel.stats().unknownEffects, 1);
  assert.equal(parallel.stats().remaining, 0);
  assert.deepEqual(parallel.finish().steps.map(s => [s.status, s.effectState]), [['failed', 'unknown'], ['done', 'not_applicable']]);
  assert.deepEqual(parallel.recoveryReference(), checkpoint);
  assert.deepEqual(parallel.events().filter(e => e.type === 'step.finished').map(e => e.stepId), order.map(s => s.stepId));
}

const active = createRun({ runId: 'active' });
active.beginStep({ tool: 'type_text' });
active.beginStep({ tool: 'click' });
assert.equal(active.finish().status, 'stopped');
assert.equal(active.stats().active, 0);
assert.ok(active.snapshot().steps.every(s => s.effectState === 'unknown'));
assert.equal(active.events().at(-1).recovery.required, true);
assert.equal(active.events().filter(e => e.type === 'step.finished').length, 2);
assert.deepEqual(active.events().filter(e => e.type === 'run.checkpoint').map(e => e.stepId),
  active.snapshot().steps.map(s => s.stepId));
assert.equal(active.events().at(-1).data.checkpoint.checkpointId, active.recoveryReference().checkpointId);
const partial = createRun();
const exportStep = partial.beginStep({ tool: 'evidence_bundle', effectId: 'bundle' });
partial.finishStep({ stepId: exportStep.stepId, effectState: 'verified_applied',
  data: { evidence: { checkpointAvailable: true, rows: 10 } } });
assert.equal(partial.recoveryReference().effectId, 'bundle');
assert.equal(partial.recoveryReference().stepId, exportStep.stepId);
assert.throws(() => createRun({ now: () => 10, deadlineMs: 10 }).beginStep(), /RUN_DEADLINE/);
assert.throws(() => createRun({ maxSteps: 0 }).beginStep(), /RUN_MAX_STEPS/);

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-run-domain-'));
const eventFile = defaultRunEventFile(root);
assert.equal(eventFile, path.join(root, 'logs', 'run-events.jsonl'));
const readLog = async file => (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
try {
  const manager = createRunDomainManager({ now: () => 1, eventFile, maxSteps: 1 });
  const scope = { connectionId: 'c', turnId: '1', browserSession: 'alpha' };
  const alpha = manager.get(scope);
  assert.equal(manager.get(scope), alpha);
  const a = alpha.beginStep({ tool: 'click', effectId: 'eff-1' });
  assert.throws(() => alpha.beginStep(), /RUN_MAX_STEPS/);
  const beta = manager.get({ ...scope, browserSession: 'beta' });
  assert.notEqual(alpha.runId, beta.runId);
  const b = beta.beginStep({ tool: 'find', observationId: 'obs-1' });
  alpha.phase('tool.finished', { stepId: a.stepId, data: { password: 'do-not-log' } });
  beta.finishStep({ stepId: b.stepId });
  alpha.finishStep({ stepId: a.stepId, effectState: 'verified_applied', data: { actionStatus: 'verified', elapsedMs: 13 } });
  assert.equal(manager.finishTurn({ connectionId: 'c', turnId: '1' }), 2);
  assert.equal(manager.list().length, 0);
  const expected = manager.events();
  assert.deepEqual(expected.map(e => e.type), ['run.started', 'step.started', 'run.started', 'step.started',
    'tool.finished', 'step.finished', 'step.finished', 'run.finished', 'run.finished']);
  const filtered = manager.events(scope);
  assert.deepEqual(filtered.map(e => e.seq), [1, 2, 3, 4, 5]);
  assert.ok(filtered.every(e => e.runId === alpha.runId && e.browserSession === 'alpha'));
  assert.equal(filtered[0].data.maxSteps, 1);
  assert.equal(filtered[3].effectId, 'eff-1');
  assert.equal(filtered[3].data.actionStatus, 'verified');
  await manager.flush();
  assert.equal(manager.stats().persistence.written, expected.length);
  const persisted = await readLog(eventFile);
  assert.deepEqual(persisted, JSON.parse(JSON.stringify(expected)));
  assert.doesNotMatch(JSON.stringify(persisted), /do-not-log/);
  const c = manager.get(scope);
  assert.notEqual(c.runId, alpha.runId);
  manager.finish(scope);
  assert.notEqual(manager.get(scope).runId, c.runId);
  assert.equal(manager.finishConnection('other'), 0);
  await manager.close();
  assert.equal((await readLog(eventFile)).at(-1).reason, 'manager_closed');
  assert.throws(() => manager.get(scope), /RUN_MANAGER_CLOSED/);

  // An outstanding call survives idle collection and capacity pressure. Its idle
  // clock starts again on completion. In-memory limits don't reset step budgets.
  let time = 1;
  const bounded = createRunDomainManager({ now: () => time, idleMs: 10, maxRuns: 1, maxEvents: 3 });
  const slow = bounded.get(scope);
  slow.beginStep({ tool: 'wait' });
  time += 20;
  assert.equal(bounded.get(scope), slow);
  assert.throws(() => bounded.get({ browserSession: 'beta' }), /RUN_CAPACITY/);
  time += 20;
  slow.finishStep({});
  assert.equal(bounded.list().length, 1);
  time += 11;
  assert.equal(bounded.list().length, 0);
  assert.equal(slow.status, 'stopped');
  assert.equal(slow.snapshot().reason, 'idle_timeout');
  assert.deepEqual(slow.events().map(e => e.seq), [2, 3, 4]);
  assert.equal(bounded.events().length, 3);
  assert.equal(bounded.stats().droppedEvents, 1);
  await bounded.close();

  const rotatedFile = path.join(root, 'rotated.jsonl');
  const rotated = createRunDomainManager({ eventFile: rotatedFile, maxFileBytes: 1500 });
  const rotating = rotated.get(scope);
  for (let i = 0; i < 10; i++) {
    rotating.phase('progress', { data: { attempt: i } });
    await rotated.flush();
  }
  await rotated.close();
  assert.ok(rotated.stats().persistence.rotations > 0);
  assert.equal(rotated.stats().persistence.dropped, 0);
  for (const file of [rotatedFile, `${rotatedFile}.1`]) {
    assert.ok((await stat(file)).size <= 1500);
    assert.ok((await readLog(file)).length);
  }
  const overflow = createRunDomainManager({ eventFile, maxPendingBytes: 8 });
  overflow.get(scope);
  await overflow.close();
  assert.equal(overflow.stats().persistence.dropped, 2);
  const unwritable = createRunDomainManager({ eventFile: path.join(eventFile, 'not-a-file') });
  unwritable.get(scope);
  await unwritable.close();
  assert.ok(unwritable.stats().persistence.errors > 0);
  assert.equal(unwritable.stats().persistence.dropped, 2);
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
console.log(JSON.stringify({ passed: true, events: events.length, concurrentOrders: 2, isolatedRuns: 2, persistence: true }));
