import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { loadStartup } from '../mcp/config.mjs';
import { listControlInstances, sendControlCommand } from '../mcp/control-channel.mjs';
import { readApp, readTraces, saveNote } from '../mcp/experience.mjs';
import { createStandaloneRuntime } from '../mcp/standalone-runtime.mjs';

async function fixture(t, { host = false, mode = 'auto', drainTurn = async () => {}, hasPendingTurn = () => false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'wcu-learning-scope-'));
  const saved = { ...process.env };
  const reset = key => /^(?:WCU_|WINDOWS_CU_|NODE_ENV$)/i.test(key);
  for (const key of Object.keys(process.env)) if (reset(key)) delete process.env[key];
  Object.assign(process.env, { NODE_ENV: 'test', WCU_TEST_LEGACY_BACKEND: '1', WCU_TEST_NO_TAKEOVER: '1',
    WCU_DATA_DIR: root, WCU_EXPERIENCE_DIR: join(root, 'experience'), WCU_LEARNING_MODE: mode });
  let runtime;
  t.after(async () => {
    try { await runtime?.close(); }
    finally {
      for (const key of Object.keys(process.env)) if (reset(key)) delete process.env[key];
      for (const key of Object.keys(saved)) if (reset(key)) process.env[key] = saved[key];
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const env = { ...process.env };
  const readStartup = () => loadStartup({ argv: [], env });
  const startup = readStartup();
  runtime = createStandaloneRuntime({ startup, readStartup, env, http: !host, version: 'fixture',
    getBrowser: () => assert.fail('No browser dispatch expected'), getLoadedBrowser: () => null,
    getLlmConfig: () => ({ provider: 'off' }), updateDesktop: async () => {} });
  const { state, getBinding, onImplicitCall, onDisconnect } = runtime.connection;
  const identity = { connectionId: 'fixture', principal: 'local' };
  const createContext = () => ({ ...identity, ...getBinding() });
  runtime.start({ createContext, drainTurn, hasPendingTurn, clearPlannedTurn() {}, getSessionTools: () => identity });
  const controlRoot = startup.paths.controlRoot;
  if (host) {
    const deadline = Date.now() + 5000;
    while (!(await listControlInstances({ controlRoot })).length) {
      assert.ok(Date.now() < deadline, 'Expected local control channel');
      await delay(20);
    }
  }
  async function task(browserSession, name, overrides = {}) {
    const context = { ...createContext(), browserSession, ...overrides };
    context.state = state.scopedState(context);
    const key = 'web:' + name + '.test';
    const { note } = await saveNote({ key, label: name }, { text: 'Select the search box.' }, env);
    await state.recordShownNotes(context, key, [note.id]);
    return {
      async call(ok, error, extra = {}) {
        const entry = { tool: 'click', app: key, ok, error, ...extra };
        onImplicitCall(context, entry);
        return state.recordCall(context, entry);
      },
      async check(outcome, steps) {
        const traces = (await readTraces(env)).filter(trace => trace.apps.includes(key));
        assert.deepEqual(traces.map(trace => [trace.outcome, trace.steps.map(step => step.ok)]),
          mode === 'auto' && outcome ? [[outcome, steps]] : [], key);
        const { shown, wins, losses, streak } = (await readApp(key, env)).notes.find(item => item.id === note.id);
        assert.deepEqual([shown, wins, losses, streak],
          !outcome ? [0, 0, 0, 0] : outcome === 'unknown' ? [1, 0, 0, 0] :
            outcome === 'done' ? [1, 1, 0, 0] : [1, 0, 1, Number(outcome === 'failed')], key);
      },
    };
  }
  return {
    task, onDisconnect, getBinding, onImplicitCall,
    command: (action, params) => sendControlCommand({ controlRoot, action, params, connectControl: ({ endpoint }) => connect(endpoint) }),
    async checkDrained() { assert.equal((await readFile(join(env.WCU_EXPERIENCE_DIR, 'calls.jsonl'), 'utf8')).trim(), ''); },
  };
}

test('idle settlement cannot rotate the turn during a pending native wait', async t => {
  let pending = false;
  const { getBinding, onImplicitCall } = await fixture(t, { hasPendingTurn: () => pending });
  const initial = getBinding().turnId;
  const context = { connectionId: 'fixture', principal: 'local', turnId: initial };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    onImplicitCall(context, { tool: 'click', ok: true });
    pending = true;
    t.mock.timers.tick(35000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(getBinding().turnId, initial);
    pending = false;
    onImplicitCall(context, { tool: 'wait_for', ok: true });
    t.mock.timers.tick(29999);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(getBinding().turnId, initial);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(getBinding().turnId, initial);
  } finally { t.mock.timers.reset(); }
});

test('implicit learning settles each browser session independently of completion order', async t => {
  const { task, onDisconnect, checkDrained } = await fixture(t);
  const a = await task('worker-a', 'alpha'), b = await task('worker-b', 'beta');
  await a.call(false);
  await b.call(true);
  await onDisconnect();
  await a.check('failed', [false]);
  await b.check('unknown', [true]);
  await checkDrained();
});

test('implicit learning keeps retries and sticky stops local to their original scope', async t => {
  const { task, onDisconnect, checkDrained } = await fixture(t);
  const a = await task('worker', 'alpha'), b = await task('other', 'beta');
  const c = await task('worker', 'gamma', { connectionId: 'second', principal: 'other' });
  await a.call(false);
  await b.call(false, 'COMPUTER_USE_STOPPED_BY_USER');
  await a.call(true);
  await b.call(true);
  await c.call(false);
  await onDisconnect();
  await onDisconnect();
  await a.check('unknown', [false, true]);
  await b.check('stopped', [false, true]);
  await c.check('failed', [false]);
  await checkDrained();
});

test('late completion during drain stays on its original turn when a workspace is reused', async t => {
  let drains = 0, next;
  const { task, onDisconnect, checkDrained } = await fixture(t, {
    async drainTurn() {
      if (++drains !== 1) return;
      next = await task('worker', 'next');
      await next.call(true);
      await previous.call(false);
    },
  });
  const previous = await task('worker', 'previous');
  await onDisconnect();
  assert.equal(drains, 1);
  await previous.check('failed', [false]);
  await next.check(null);
  await onDisconnect();
  await next.check('unknown', [true]);
  await checkDrained();
});

test('explicit learning scores notes without persisting automatic traces', async t => {
  const { task, onDisconnect, checkDrained } = await fixture(t, { mode: 'explicit' });
  const a = await task('worker-a', 'alpha'), b = await task('worker-b', 'beta');
  await b.call(true);
  await a.call(false);
  await onDisconnect();
  await a.check('failed');
  await b.check('unknown');
  await checkDrained();
});

test('disabled learning leaves even previously shown notes unscored', async t => {
  const { task, onDisconnect } = await fixture(t, { mode: 'off' });
  const a = await task('worker', 'alpha');
  assert.deepEqual(await a.call(true), { recorded: false, reason: 'learning_off' });
  await onDisconnect();
  await a.check(null);
});

test('an explicit host outcome overrides individual calls for its turn only', async t => {
  const { task, command, onDisconnect, checkDrained } = await fixture(t, { host: true });
  const earlier = await task('worker-a', 'earlier');
  await earlier.call(true);
  await command('session.begin', { turn: 1 });
  const a = await task('worker-a', 'alpha'), b = await task('worker-b', 'beta');
  await a.call(false);
  await b.call(true);
  await command('session.end', { turn: 1, reason: 'failed' });
  await onDisconnect();
  await earlier.check('unknown', [true]);
  await a.check('failed', [false]);
  await b.check('failed', [true]);
  await checkDrained();
});

test('verified actions, passive cleanup and multiple targets have separate learning semantics', async t => {
  const { task, onDisconnect } = await fixture(t);
  const a = await task('a', 'alpha'), b = await task('b', 'beta'), c = await task('c', 'gamma');
  await a.call(true, undefined, { verified: true });
  await a.call(true, undefined, { passive: true });
  await b.call(false);
  await b.call(true, undefined, { passive: true });
  await c.call(true, undefined, { target: 'first' });
  await c.call(true, undefined, { target: 'second', verified: true });
  await onDisconnect();
  await a.check('done', [true, true]);
  await b.check('failed', [false, true]);
  await c.check('unknown', [true, true]);
});
