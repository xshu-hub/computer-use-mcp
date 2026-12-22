import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StopLedger } from '../mcp/stop-ledger.mjs';
import { createScopedStateStore } from '../mcp/scoped-state.mjs';
import { BrowserTargetQueue, waitForBrowser } from '../mcp/browser-target-queue.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { BROWSER_SESSION_META } from '../mcp/mcp-request-context.mjs';
import { createRunDomainManager } from '../mcp/run-domain.mjs';
import { createLegacyProtocol } from '../mcp/protocol.mjs';
import { browserTargetKey, createLocalTargetQueue } from '../mcp/tool-executor.mjs';

process.env.NODE_ENV = 'test';
process.env.WCU_TEST_NO_TAKEOVER = '1';
const { createServerConnection } = await import('../mcp/server.mjs');

const start = performance.now();
let next = 0;
const request = (protocol, method, params) => protocol.handle({ jsonrpc: '2.0', method, params, id: ++next });
const call = async (protocol, action, args, workspace) => (await request(protocol, 'tools/call', {
  name: action, arguments: args, ...(workspace === undefined ? {} : { _meta: { [BROWSER_SESSION_META]: workspace } }),
})).result;
const data = result => { assert.equal(result.isError, undefined, result.content[0].text); return JSON.parse(result.content[0].text); };
const rejects = (result, pattern) => { assert.equal(result.isError, true); assert.match(result.content[0].text, pattern); };

function fixture() {
  const refs = new Map(), workspaces = new Set(), browserQueue = createLocalTargetQueue(), desktopQueue = createLocalTargetQueue();
  const entries = [], native = [], browserRuns = [], authorizations = [], scoped = [];
  const connection = context => `${context.principal}\0${context.connectionId}`;
  const browser = {
    resolveWorkspace: context => `${connection(context)}\0${context.browserSession ?? 'default'}`,
    sessionForReference(context, key) {
      const entry = refs.get(key);
      if (entry?.connection === connection(context)) return entry.workspace.split('\0').at(-1);
    },
    resolveTarget(_action, args, context) {
      const workspace = browser.resolveWorkspace(context);
      const ref = browserTargetKey(args);
      if (args.elementId?.endsWith('new-tab')) return { workspace, ref: 'new-tab' };
      const entry = refs.get(ref);
      if (!entry || entry.connection !== connection(context)) {
        throw new Error(args.elementId ? 'BROWSER_ELEMENT_STALE' : 'BROWSER_TAB_NOT_FOUND');
      }
      if (entry.workspace !== workspace) throw new Error('BROWSER_SESSION_MISMATCH');
      return { workspace, ref };
    },
    runOnTarget: (target, context, execute) => browserQueue.run(target.ref, context.mode, context, ticket => execute({
      run: (action, args) => browser.runOnTicket(target, action, args, context, ticket), batchState: browser.batchState,
    })),
    async run(action, args, context) {
      const target = browser.resolveTarget(action, args, context);
      if (target.ref === 'new-tab') return browser.runOnTicket(target, action, args, context);
      return browser.runOnTarget(target, { ...context, mode: 'read' }, ticket => ticket.run(action, args));
    },
    async runOnTicket(target, action, args, context, ticket) {
      browserRuns.push({ target, action, args, ticket, suppressObservation: context.batchSuppressObservation });
      assert.equal(Object.hasOwn(args, 'browserSession'), false);
      if (target.ref === 'new-tab') {
        workspaces.add(target.workspace);
        const id = 't' + (refs.size + 1);
        refs.set(id, { workspace: target.workspace, connection: connection(context) });
        return { meta: { ok: true, opened: { id }, session: context.browserSession, opener: args.elementId } };
      }
      return { meta: { ok: true, action, session: context.browserSession } };
    },
    batchState: () => ({ windows: [], url: 'https://example.test/', document: 1, load: 1 }),
    listWindows(context) {
      const workspace = browser.resolveWorkspace(context);
      const tabs = [...refs].filter(([, tab]) => tab.workspace === workspace).map(([id]) => ({ id }));
      return { tabs, browsers: [{ processId: 3, id: 'b1' }] };
    },
    health: () => ({ enabled: true }),
    closeWorkspace(context) {
      const workspace = browser.resolveWorkspace(context);
      if (!workspaces.delete(workspace)) throw new Error('BROWSER_SESSION_NOT_FOUND');
      for (const [ref, tab] of refs) if (tab.workspace === workspace) refs.delete(ref);
      return { ok: true, workspaceClosed: true };
    },
  };
  let blockNative;
  const desktop = {
    generation: () => 1,
    queryBusy: () => ({ busy: desktopQueue.isBusy('desktop') }),
    runTransaction(target, mode, context, execute) {
      native.push({ target, mode, context });
      return desktopQueue.run('desktop', mode, context, () => execute({ async dispatch(action, args) {
        if (blockNative && action === 'click') { blockNative.started(); await blockNative.done; }
        if (action === 'list_windows') {
          return { ok: true, action, windows: [{ nativeWindowHandle: 11, processId: 3, name: 'Fixture' }] };
        }
        if (action === 'health') return { ok: true, action, inputDesktopAvailable: true, synthetic: true };
        return { ok: true, action, args, verification: 'sent', inputDesktopAvailable: true };
      } }));
    },
  };
  const approval = { authorize(context, _name, args) {
    authorizations.push({ context, args });
  } };
  const state = {
    scopedState(context) { scoped.push(context); return {}; },
    recordCall(context, entry) { entries.push({ context, entry }); },
  };
  const open = options => createLegacyProtocol(createServerConnection({ browser, desktop, approval, state, ...options }));
  return { open, native, browserRuns, authorizations, scoped, entries,
    blockNative: () => {
      const entered = Promise.withResolvers(), resume = Promise.withResolvers();
      blockNative = { started: entered.resolve, done: resume.promise };
      return { entered: entered.promise, release: resume.resolve };
    },
  };
}

test('C-002–C-025 named browser routes, precedence, trusted binding and workspace close', async () => {
  const f = fixture();
  const p = f.open({ defaultBrowserSession: 'env', principal: 'local-fixture' });
  const fresh = f.open({ defaultBrowserSession: 'Explicit', principal: 'local-fixture' });
  const opener = { elementId: 'agent:new-tab', value: 'https://example.test/' };
  assert.equal(data(await call(p, 'set_value', opener)).session, 'env');
  assert.equal(data(await call(p, 'set_value', opener, 'meta')).session, 'meta');
  const opened = data(await call(p, 'set_value', { ...opener, browserSession: 'Explicit' }, 'meta'));
  assert.equal(opened.opener, 'agent:new-tab');
  const id = opened.opened.id;
  assert.deepEqual(data(await call(p, 'list_windows', {}, 'Explicit')).browserLane.tabs, [{ id }]);
  assert.equal(data(await call(p, 'focus', { elementId: id + ':3', browserSession: 'Explicit' })).action, 'focus');
  rejects(await call(p, 'snapshot', { browserTab: id }, 'explicit'), /^BROWSER_SESSION_MISMATCH(?:\n|$)/);
  rejects(await call(fresh, 'snapshot', { browserTab: id }), /^BROWSER_TAB_NOT_FOUND(?:\n|$)/);
  rejects(await call(fresh, 'focus', { elementId: id + ':3' }), /^BROWSER_ELEMENT_STALE(?:\n|$)/);
  rejects(await call(p, 'set_value', { ...opener, browserSession: 'bad/name' }), /^INVALID_ARGUMENTS/);
  rejects(await call(p, 'set_value', { ...opener, browserSession: 'bad\n' }), /^INVALID_ARGUMENTS/);
  const trusted = f.open({ getBinding: () => ({ browserSession: 'bound', turnId: 'trusted-turn', computerUse: false }) });
  assert.equal(data(await call(trusted, 'set_value', opener)).session, 'bound');
  rejects(await call(trusted, 'set_value', { ...opener, browserSession: 'other' }), /^BROWSER_SESSION_MISMATCH/);
  rejects(await call(trusted, 'set_value', opener, 'other'), /^BROWSER_SESSION_MISMATCH/);
  const lastAuthorization = f.authorizations.at(-1);
  assert.equal(lastAuthorization.context.turnId, 'trusted-turn');
  assert.equal(lastAuthorization.context.browserSession, 'bound');
  assert.equal(f.scoped.at(-1), lastAuthorization.context);
  assert(!Object.hasOwn(f.entries.at(-1).entry, 'args'));
  assert.equal(data(await call(trusted, 'close_window', { browserSession: 'bound' })).workspaceClosed, true);
  rejects(await call(trusted, 'close_window', { browserSession: 'bound' }), /^BROWSER_SESSION_NOT_FOUND/);
  rejects(await call(p, 'close_window', { browserSession: 'default' }), /^INVALID_ARGUMENTS/);
  assert.equal(data(await call(p, 'close_window', { activate: false }, 'Explicit')).action, 'close_window');
  assert.equal(data(await call(p, 'close_window', { activate: false, browserSession: 'Explicit' })).action, 'close_window');
  assert.equal(data(await call(p, 'close_window', { browserSession: 'Explicit' })).workspaceClosed, true);
  rejects(await call(p, 'snapshot', { browserTab: id }, 'Explicit'), /^BROWSER_TAB_NOT_FOUND(?:\n|$)/);
});

test('omitted workspace is resolved before activity, approval, scoped state and run tracking', async () => {
  const f = fixture();
  const recorded = [], events = [];
  const runDomain = createRunDomainManager({ onEvent: event => events.push(event) });
  let binding = {};
  const p = f.open({ authenticated: true, defaultBrowserSession: 'fallback', getBinding: () => binding, runDomain,
    activity: { onCallStart({ browserSession }) { recorded.push(browserSession); } } });
  const opened = data(await call(p, 'set_value', { elementId: 'agent:new-tab', value: 'https://example.test/', browserSession: 'named' }));
  const browserTab = opened.opened.id;
  assert.equal(data(await call(p, 'snapshot', { browserTab })).session, 'named');
  assert.equal(data(await call(p, 'focus', { elementId: browserTab + ':3' })).session, 'named');
  assert.deepEqual(recorded, ['named', 'named', 'named']);
  assert.deepEqual(f.scoped.map(c => c.browserSession), recorded);
  assert.deepEqual(f.authorizations.map(a => a.context.browserSession), recorded);
  assert.deepEqual(events.filter(e => e.type === 'step.finished').map(e => e.browserSession), recorded);
  rejects(await call(p, 'focus', { browserTab, elementId: 'tother:3' }), /^INVALID_ARGUMENTS/);
  rejects(await call(p, 'snapshot', { browserTab, browserSession: 'default' }), /^BROWSER_SESSION_MISMATCH/);
  rejects(await call(p, 'snapshot', { browserTab }, 'default'), /^BROWSER_SESSION_MISMATCH/);
  binding = { browserSession: 'default' };
  rejects(await call(p, 'snapshot', { browserTab }), /^BROWSER_SESSION_MISMATCH/);
  await runDomain.close();
});

test('browser-only batch expect identifies a missing tab without trying desktop actions', async () => {
  const f = fixture();
  const p = f.open({ getBinding: () => ({ computerUse: false, browser: true }) });
  try {
    for (const action of ['expect', 'click']) {
      rejects(await call(p, 'batch', { browserSession: 'worker', steps: [
        { action, arguments: { target: { text: 'Saved', controlType: 'heading' } } }
      ] }), /^INVALID_ARGUMENTS: .*browserTab.*opened\.id/);
    }
    rejects(await call(p, 'batch', { browserSession: 'worker', steps: [
      { action: 'click', arguments: { x: 5, y: 5 } }
    ] }), /^WCU_COMPUTER_USE_DISABLED/);
    assert.equal(f.native.length + f.browserRuns.length, 0);
  } finally { await p.close(); }
});

test('C-004/C-018/C-025 native busy discovery, independent timer and batch target lease', async () => {
  const f = fixture();
  const p = f.open();
  const opened = data(await call(p, 'set_value', { elementId: 'new-tab', value: 'https://example.test/', browserSession: 'worker-1' }));
  const browserTab = opened.opened.id;
  const initialHealth = data(await call(p, 'health', {}));
  assert.equal(initialHealth.synthetic, true);
  assert.equal(initialHealth.inputDesktopAvailable, true);
  const barrier = f.blockNative();
  const active = call(p, 'click', { x: 15, y: 15, nativeWindowHandle: 11 });
  try {
    await barrier.entered;
    const count = f.native.length;
    const view = data(await call(p, 'list_windows', { browserSession: 'worker-1' }));
    assert.deepEqual(view.windows, []);
    assert.deepEqual(view.browserLane.tabs, [{ id: browserTab }]);
    assert.equal(view.desktopSkipped, 'busy');
    const health = data(await call(p, 'health', {}));
    assert.equal(health.desktopBusy, true);
    assert.equal(health.inputDesktopAvailable, true);
    assert.equal(health.synthetic, true);
    assert.equal(data(await call(p, 'wait', { milliseconds: 1 })).milliseconds, 1);
    assert.equal(f.native.length, count);

    rejects(await call(p, 'batch', { browserTab, browserSession: 'worker-1', steps: [
      { action: 'wait', arguments: { milliseconds: 1, browserSession: 'worker-1' } },
    ] }), /INVALID_ARGUMENTS: browserSession belongs at the batch level/);
    const batch = call(p, 'batch', { browserTab, browserSession: 'worker-1', steps: [
      { action: 'click', arguments: { x: 1, y: 2 } },
      { action: 'wait', arguments: { milliseconds: 20 } },
      { action: 'click', arguments: { x: 3, y: 4 } },
    ] });
    const deadline = Date.now() + 2000;
    while (!f.browserRuns.some(run => run.action === 'click') && Date.now() < deadline) await delay(1);
    assert(f.browserRuns.some(run => run.action === 'click'));
    rejects(await call(p, 'snapshot', { browserTab, browserSession: 'worker-1' }), /^COMPUTER_USE_BUSY/);
    const result = await batch;
    assert.equal(data(result).completed, 3);
    assert.ok(result.content.some(part => part.text === 'Final observation:'));
    const clicks = f.browserRuns.filter(run => run.action === 'click');
    assert.equal(clicks[0].ticket, clicks[1].ticket);
    assert.ok(clicks.every(step => step.suppressObservation === true));
    await call(p, 'click', { browserTab, browserSession: 'worker-1', x: 1, y: 2 });
    assert.equal(f.browserRuns.at(-1).action, 'click');
    assert.ok(!f.browserRuns.at(-1).suppressObservation);
    assert.equal(f.native.length, count);
  } finally { barrier.release(); await active; }
  assert.equal(data(await call(p, 'list_windows', { browserSession: 'worker-1' })).windows[0].browser, 'b1');
});

test('C-173/C-174/C-176 component ceiling and global stop retain request isolation', async () => {
  const f = fixture();
  const desktopOnly = f.open({ getBinding: () => ({ browser: false }) });
  const tools = (await request(desktopOnly, 'tools/list')).result.tools;
  assert.equal(tools.find(t => t.name === 'snapshot').inputSchema.properties.browserSession, undefined);
  rejects(await call(desktopOnly, 'set_value', { elementId: 'agent:new-tab', value: 'https://example.test/' }), /^WCU_BROWSER_DISABLED/);

  const subscriptions = new Set();
  const admitted = Promise.withResolvers();
  const stop = {
    subscribe(listener) { subscriptions.add(listener); return () => subscriptions.delete(listener); },
    async start() {},
    admit() { assert.equal(subscriptions.size, 1); admitted.resolve(); return { stopGeneration: 1 }; },
  };
  const watched = f.open({ stop });
  const waiting = call(watched, 'wait', { milliseconds: 250 });
  await admitted.promise;
  await delay(1);
  for (const listener of subscriptions) listener({ stopGeneration: 2, latched: true });
  rejects(await waiting, /^COMPUTER_USE_STOPPED_BY_USER/);
  assert.equal(subscriptions.size, 0);
  assert.equal(data(await call(f.open(), 'wait', { milliseconds: 1 })).milliseconds, 1);
  console.log(JSON.stringify({ matrix: 'C-002–C-025/C-171/C-173/C-176/C-194', version: '2025-11-25', platform: process.platform, node: process.version, elapsedMs: Math.round(performance.now() - start) }));
});

test('direct desktop discovery and a fresh call use the resumed generation without clearing a later stop', async () => {
  const f = fixture();
  let state = { latched: false, stopGeneration: 2 };
  const listeners = new Set();
  let admissions = 0;
  const stop = {
    async read() { return state; },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async start() { for (const listener of listeners) listener(state); },
    async admit() {
      admissions++;
      if (state.latched) throw new Error('COMPUTER_USE_STOPPED_BY_USER');
      return state;
    },
  };
  // Broker-off stdio still has a route for browser operations. The first
  // native snapshot may report a nonzero generation before any admission.
  const open = () => f.open({ authenticated: true, routeTool: async () => undefined, stop });
  const p = open();
  try {
    assert.equal(data(await call(p, 'health', {})).synthetic, true);
    assert.equal(data(await call(p, 'list_windows', {})).windows.length, 1);
    assert.deepEqual(f.native.map(entry => entry.context.stopGeneration), [2, 2]);
    assert.equal(admissions, 0);
    state = { latched: true, stopGeneration: 3 };
    assert.equal(data(await call(p, 'health', {})).desktopStopped, true);
    assert.equal(data(await call(p, 'list_windows', {})).desktopSkipped, 'stopped');
    assert.equal(f.native.length, 2);
    assert.equal(admissions, 0);
    state = { latched: false, stopGeneration: 3 };
    assert.equal(data(await call(p, 'health', {})).desktopStopped, undefined);
    assert.equal(f.native.at(-1).context.stopGeneration, 3);
  } finally { await p.close(); }
  const restarted = open();
  try {
    assert.equal(data(await call(restarted, 'wait', { milliseconds: 1 })).milliseconds, 1);
    assert.equal(admissions, 1);
    assert.equal(listeners.size, 0);
  } finally { await restarted.close(); }
});

test('FIX1 Gemini BLOCKER-1 · health does not report or clear an isolated native stop', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-health-stop-'));
  const fixture = randomBytes(16).toString('hex');
  const stopLedger = new StopLedger({ controlRoot: root, fixture });
  const desktop = { queryBusy: () => assert.fail('STOP health must not probe the desktop') };
  const readLedger = async () => JSON.parse(await readFile(path.join(root, 'computer-use-mcp-control-' + fixture, 'stop-ledger.json'), 'utf8'));
  const protocol = createLegacyProtocol(createServerConnection({ desktop, stop: stopLedger,
    browser: { health: () => ({ enabled: true }) } }));
  try {
    await request(protocol, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    await stopLedger.publish('fixture');
    const outcome = await call(protocol, 'health', {});
    const stop = await readLedger();
    assert.equal(stop.reportedBy, null, JSON.stringify(stop));
    const result = data(outcome);
    assert.equal(result.desktopStopped, true);
    assert.equal(result.browserLane.enabled, true);
    await assert.rejects(stopLedger.admit('first-write'), /COMPUTER_USE_STOPPED_BY_USER/);
    assert.equal((await readLedger()).reportedBy, 'first-write');
  } finally {
    await protocol.close();
    await stopLedger.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('FIX1 Gemini BLOCKER-2 · batch recent honors opt-in explicit learning intent', async () => {
  const state = createScopedStateStore();
  let requireExplicitIntent = false;
  let mode = 'auto';
  const app = createServerConnection({ state, getConfig: () => ({ computerUseEnabled: true,
    browser: { enabled: true }, learning: { mode, requireExplicitIntent } }) });
  const protocol = createLegacyProtocol(app);
  try {
    await request(protocol, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    await state.recordCall(app.createContext({}), { tool: 'click', ok: true }, { learningMode: 'auto', appendToChannel: false });
    const args = { experience: { operation: 'recent' } };
    for (mode of ['auto', 'off', 'auto']) {
      const listed = (await request(protocol, 'tools/list')).result.tools.find(t => t.name === 'batch');
      const detailed = data(await call(protocol, 'tools', { operation: 'describe', names: ['batch'] }));
      for (const tool of [listed, detailed]) {
        assert.equal(Object.hasOwn(tool.inputSchema.properties, 'experience'), mode === 'auto');
        assert.equal(tool.description.includes('experience'), mode === 'auto');
      }
      if (mode === 'off') assert.equal((await call(protocol, 'batch', args)).isError, true);
    }
    assert.equal(data(await call(protocol, 'batch', args)).count, 1);
    requireExplicitIntent = true;
    assert.equal(data(await call(protocol, 'batch', args)).reason, 'LEARNING_INTENT_REQUIRED');
  } finally { await protocol.close(); }
});

test('an already stopped call still observes a late browser transport rejection', async () => {
  for (const [context, code] of [
    [{ signal: AbortSignal.abort() }, 'COMPUTER_USE_CANCELLED'],
    [{ deadlineAt: Date.now() - 1 }, 'BROWSER_TIMEOUT'],
  ]) {
    const transport = Promise.withResolvers();
    await assert.rejects(async () => waitForBrowser(transport.promise, context), { code });
    transport.reject(new Error('browser disconnected after the caller stopped'));
    await delay(0); // Allow Node to report an unhandled rejection to the test runner.
  }
});

test('same-tab availability observers drain together without holding a read ticket', async () => {
  const queue = new BrowserTargetQueue();
  const release = await queue.acquire('tab', { mode: 'read' });
  const deadlineAt = Date.now() + 500;
  const waiting = Array.from({ length: 8 }, () => queue.available('tab', { deadlineAt }));
  release();
  await Promise.all(waiting);
  const unlock = await queue.acquire('tab', { mode: 'batch', immediate: true });
  unlock();
});

test('cancelling or expiring an availability observer does not unlock a running tab', async () => {
  const queue = new BrowserTargetQueue();
  const release = await queue.acquire('tab');
  const abort = new AbortController();
  const cancelled = queue.available('tab', { signal: abort.signal });
  const survivor = queue.available('tab', { deadlineAt: Date.now() + 1500 });
  abort.abort();
  await assert.rejects(cancelled, { code: 'COMPUTER_USE_CANCELLED' });
  await assert.rejects(queue.available('tab', { deadlineAt: Date.now() + 30 }), { code: 'BROWSER_TIMEOUT' });
  await assert.rejects(queue.acquire('tab', { immediate: true }), { code: 'COMPUTER_USE_BUSY' });
  await queue.run('other', { immediate: true }, () => {});
  release();
  await survivor;
  await assert.rejects(queue.available('tab', { signal: abort.signal }), { code: 'COMPUTER_USE_CANCELLED' });
});

test('a reserved batch rejects both pending and new availability observers', async () => {
  const queue = new BrowserTargetQueue();
  const release = await queue.acquire('tab', { mode: 'read' });
  const observer = queue.available('tab', { deadlineAt: Date.now() + 500 });
  const batch = queue.acquire('tab', { mode: 'batch' });
  await assert.rejects(observer, { code: 'COMPUTER_USE_BUSY' });
  await assert.rejects(queue.available('tab'), { code: 'COMPUTER_USE_BUSY' });
  release();
  (await batch)();
});

test('FIX1 Gemini BLOCKER-5 · real browser target queue expires a batch waiting on a read', async () => {
  const queue = new BrowserTargetQueue();
  const release = await queue.acquire('t1', { mode: 'read' });
  const entered = Promise.withResolvers();
  const protocol = createLegacyProtocol(createServerConnection({ browser: {
    resolveWorkspace() {},
    resolveTarget: () => ({ kind: 'browser-tab', browserTab: 't1' }),
    runOnTarget: (target, context) => {
      entered.resolve();
      return queue.run(target.browserTab, { mode: context.mode, context }, () => { throw new Error('batch reached dispatch'); });
    },
  } }));
  const oldBudget = process.env.WCU_BATCH_BUDGET_MS;
  process.env.WCU_BATCH_BUDGET_MS = '60';
  try {
    await request(protocol, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const result = call(protocol, 'batch', { browserTab: 't1', steps: [{ action: 'wait', arguments: { milliseconds: 1 } }] });
    await entered.promise;
    const outcome = await Promise.race([result, delay(800, null, { ref: false })]);
    assert.ok(outcome, 'The browser queue exceeded the batch deadline');
    rejects(outcome, /BROWSER_TIMEOUT/);
  } finally {
    release();
    if (oldBudget === undefined) delete process.env.WCU_BATCH_BUDGET_MS;
    else process.env.WCU_BATCH_BUDGET_MS = oldBudget;
    await protocol.close();
  }
});

for (const { action, args, code, firstWait } of [
  { action: 'activate_window', args: { nativeWindowHandle: 11 }, code: 'WCU_USER_INPUT_NOT_READY', firstWait: 1 },
  { action: 'click', args: { elementId: 'uia:rt:1-2' }, code: 'WCU_NEEDS_INPUT', firstWait: 0 },
]) {
  test(`FIX2 NEW-MAJOR-2: ${code} preserves the generation across a lock-free wait`, async () => {
    const priorMode = process.env.WCU_WORK_MODE;
    process.env.WCU_WORK_MODE = 'quiet';
    let generation = 5, waits = 0, dispatches = 0, validations = 0, held = false;
    const desktop = {
      async waitForSafeMoment() {
        assert.equal(held, false);
        if (++waits > firstWait) generation++;
        return 0;
      },
      async runTransaction(_target, mode, context, execute) {
        assert.equal(mode, 'write');
        held = true;
        const lease = {
          get writeGeneration() { return generation; },
          observedWriteGeneration: generation,
          async dispatch(name, params) {
            assert.equal(name, action);
            assert.equal(params._wcuCheckUserInput, dispatches > 0 || firstWait === 1 ? true : undefined);
            generation++;
            if (++dispatches === 1) throw new Error(code);
            return { ok: true, action };
          },
        };
        try {
          if (context.requireRevalidation && !await context.revalidate(lease)) throw new Error('COMPUTER_USE_BUSY: observed desktop changed');
          return await execute(lease);
        } finally { held = false; }
      },
    };
    const protocol = createLegacyProtocol(createServerConnection({ desktop,
      revalidateDesktop(_request, target, lease) {
        validations++;
        assert.equal(target.args.elementId, args.elementId);
        return lease.writeGeneration === (target.writeGeneration ?? lease.observedWriteGeneration);
      },
    }));
    try {
      await request(protocol, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
      rejects(await call(protocol, action, args), /^COMPUTER_USE_BUSY/);
      assert.equal(validations, 1);
      assert.equal(dispatches, 1);
    } finally {
      if (priorMode === undefined) delete process.env.WCU_WORK_MODE;
      else process.env.WCU_WORK_MODE = priorMode;
      await protocol.close();
    }
  });
}

test('FIX2 NEW-MAJOR-3: a queued hidden-desktop batch revalidates its desktop and observation', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-hidden-batch-'));
  const priorBackgroundFile = process.env.WCU_BACKGROUND_FILE;
  const desktopName = 'Wincu-' + '1'.repeat(32);
  const observationToken = '2'.repeat(32);
  const file = path.join(root, 'background.json');
  await writeFile(file, JSON.stringify({ name: desktopName }));
  process.env.WCU_BACKGROUND_FILE = file;
  const reader = Promise.withResolvers(), probeStarted = Promise.withResolvers();
  const windows = [{ nativeWindowHandle: 17, processId: 2, name: 'Hidden fixture' }];
  let validated = false;
  const desktop = {
    async runTransaction(target, mode, context, execute) {
      const lease = { async dispatch(action, _args, options) {
        assert.equal(action, 'list_windows');
        assert.equal(options.target.desktop, 'background');
        assert.equal(options.target.desktopName, desktopName);
        return { ok: true, windows };
      } };
      if (mode === 'read') {
        probeStarted.resolve();
        await reader.promise;
      } else {
        await reader.promise;
        if (!await context.revalidate(lease)) throw new Error('COMPUTER_USE_BUSY: target disappeared');
        assert.equal(target.desktop, 'background');
      }
      return execute(lease);
    },
  };
  const protocol = createLegacyProtocol(createServerConnection({ desktop,
    revalidateDesktop(_request, target) {
      validated = true;
      return target.desktop === 'background' && target.args.observationToken === observationToken;
    },
  }));
  try {
    await request(protocol, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const pending = call(protocol, 'batch', { nativeWindowHandle: 17, observationToken,
      steps: [{ action: 'wait', arguments: { milliseconds: 1 } }] });
    await Promise.race([probeStarted.promise, delay(40)]);
    reader.resolve();
    assert.equal(data(await pending).completed, 1);
    assert.equal(validated, true);
  } finally {
    reader.resolve();
    if (priorBackgroundFile === undefined) delete process.env.WCU_BACKGROUND_FILE;
    else process.env.WCU_BACKGROUND_FILE = priorBackgroundFile;
    await protocol.close();
    await rm(root, { recursive: true, force: true });
  }
});
