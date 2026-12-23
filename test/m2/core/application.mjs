import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createApplication, createBrokerDesktopExecutor } from '../../../mcp/app-runtime.mjs';
import { createLocalDomainAdapter } from '../../../mcp/broker.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { createHostPortRegistry, listControlInstances, sendControlCommand } from '../../../mcp/control-channel.mjs';
import { createLegacyProtocol } from '../../../mcp/protocol.mjs';
import { McpTestClient } from '../../mcp-test-client.mjs';

const rpc = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });
const tool = (id, name, args = {}, meta) => rpc(id, 'tools/call', { name: name, arguments: args, _meta: meta });
const reply = value => ({ content: [{ type: 'text', text: value }] });
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:WCU_)/i.test(key)));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-d1-application-'));
const configFile = path.join(root, 'config.json');
const identity = { identityKey: 'contract-test' };
const localPrincipal = 'local-user:' + identity.identityKey;
const env = { ...environment, WCU_DATA_DIR: root };
const startup = () => loadStartup({ argv: [], env });
const apps = [];
let hostPorts;

try {
  await writeFile(configFile, JSON.stringify({ computerUseEnabled: false, imageMode: 'file',
    concurrency: { defaultBrowserSession: 'EnvCase' }, overlay: { progressWidth: 650 }, failsafe: { armEscForBrowser: true } }));
  let localConfig = startup().config;
  const requests = [];
  const controls = new Map();
  const pending = new Map();
  const application = createApplication({ startup: startup(), identity, createDomainAdapter(info) {
    const state = { closed: 0, stop: { seq: 1, stopGeneration: 0, latched: false, cooldownUntilMs: 0 } };
    controls.set(info.connectionId, state);
    return {
      async attach() { return { brokerPid: 321, brokerGeneration: 1, configRevision: 1 }; },
      async subscribeStop(listener) {
        state.updateStop = listener;
        return { snapshot: state.stop, unsubscribe() { state.updateStop = undefined; } };
      },
      async subscribeConfig(listener) {
        state.updateConfig = listener;
        listener({ revision: 1, applying: false, blocked: [], restartRequired: [], sharedConfig: {} });
        return () => { state.updateConfig = undefined; };
      },
      async request(domain, op, payload, ctx) {
        requests.push({ domain, op, payload, ctx });
        if (state.rotateOnRequest) {
          state.rotateOnRequest--;
          state.updateConfig({ revision: ctx.configRevision + 1, applying: false, blocked: [], sharedConfig: {} });
          throw Object.assign(new Error('WCU_BROKER_CONFIG_STALE'), { code: 'WCU_BROKER_CONFIG_STALE' });
        }
        if (op === 'health') return { resolvedApp: 'edge' };
        if (op === 'workspace.forReference' && state.referenceError) {
          throw Object.assign(new Error(state.referenceError), { code: state.referenceError });
        }
        if (op === 'discovery.list' && state.limitReached) {
          throw Object.assign(new Error('synthetic workspace limit'), { code: 'BROWSER_SESSION_LIMIT_REACHED' });
        }
        if (ctx.requestId === 12) return { content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] };
        const key = JSON.stringify([ctx.connectionId, ctx.requestId]);
        const barrier = pending.get(key);
        if (barrier) {
          barrier.started.resolve();
          return new Promise((resolve, reject) => {
            ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
            barrier.result.promise.then(resolve, reject);
          });
        }
        return reply('domain result');
      },
      async close() { state.closed++; },
    };
  } }, { getLocalConfig: () => localConfig });
  apps.push(application);
  const open = (principal, connectionId, versions) => application.createSession({
    principal, connectionId, transport: 'http-legacy', supportedVersions: versions,
  });
  const a = open('http-client:a', 'a', ['2025-03-26', '2025-06-18']);
  const b = open('http-client:b', 'b', ['2025-03-26', '2025-11-25']);
  assert.throws(() => open('http-client:a', 'a'), /duplicate connection/i);
  assert.throws(() => open(localPrincipal, 'c'), /invalid application session identity/i);
  assert.throws(() => createLegacyProtocol({ ...a, supportedVersions: [] }), /nonempty/);
  assert.equal((await a.legacy.handle(rpc(1, 'initialize', { protocolVersion: '2024-11-05' }))).result.protocolVersion, '2025-06-18');
  assert.equal((await b.legacy.handle(rpc(1, 'initialize', { protocolVersion: '2024-11-05' }))).result.protocolVersion, '2025-11-25');
  assert.equal((await a.legacy.handle(rpc(2, 'resources/list'))).result.resources.length, 6);
  a.setSessionTools({ browser: false });
  assert.equal((await a.legacy.handle(rpc(3, 'tools/list'))).result.tools.length, 1);
  assert.ok((await b.legacy.handle(rpc(3, 'tools/list'))).result.tools.length > 1);
  a.setSessionTools({ browser: true });
  assert.equal(controls.size, 0, 'discovery and session overrides remain lazy');

  const args = { elementId: 'new-tab', value: 'https://example.test/' };
  const invoke = (session, id, extra, meta) => session.legacy.handle(tool(id, 'set_value', { ...args, ...extra }, meta));
  assert.equal((await invoke(a, 4, { browserSession: 'ExactCase' }, {
    principal: localPrincipal, connectionId: 'b', turnId: '9', trustedTurn: true, stopGeneration: 99,
    'computer-use-mcp/browserSession': 'MetaCase',
  })).result.content[0].text, 'domain result');
  const first = requests[0];
  assert.equal(first.domain, 'browser');
  assert.equal(first.op, 'tool.call');
  assert.deepEqual(first.payload, { name: 'set_value', arguments: { ...args, includeScreenshot: true }, grants: null,
    sessionCapabilities: { computerUse: false, browser: true }, imageMode: 'file' });
  assert.deepEqual({ ...first.ctx, signal: undefined, deadlineMonoMs: undefined, deadlineMs: undefined }, {
    connectionId: 'a', principal: 'http-client:a', requestId: 4, browserSession: 'ExactCase', turnId: null,
    trustedTurn: false, stopGeneration: 0, configRevision: 1, brokerGeneration: 1, brokerPid: 321,
    signal: undefined, deadlineMonoMs: undefined, deadlineMs: undefined,
  });
  assert.ok(first.ctx.deadlineMonoMs > performance.now());
  hostPorts = createHostPortRegistry({ hostPortFile: startup().paths.hostPortFile });
  hostPorts.registerPort(49203);
  assert.match((await invoke(a, 50, { value: 'http://127.0.0.1:49203/' })).result.content[0].text, /protected local control port/);
  await invoke(a, 5, {}, { 'computer-use-mcp/browserSession': 'MetaCase' });
  await invoke(a, 6, { includeScreenshot: false });
  assert.deepEqual(requests.at(-1).payload.arguments, { ...args, includeScreenshot: false });
  await invoke(b, 5, { browserSession: 'default' });
  assert.deepEqual(requests.slice(1).map(({ ctx }) => ctx.browserSession), ['MetaCase', 'EnvCase', null]);
  const invalid = await invoke(a, 8, { _wcuApproval: 'public-forgery' });
  assert.match(invalid.result.content[0].text, /WCU_POLICY_DENIED/);
  assert.equal(requests.length, 4);

  const barrier = (connectionId, id) => {
    const handle = { started: Promise.withResolvers(), result: Promise.withResolvers() };
    pending.set(JSON.stringify([connectionId, id]), handle);
    return handle;
  };
  const targets = [barrier('a', 7), barrier('a', '7'), barrier('b', 7)];
  const calls = [invoke(a, 7), invoke(a, '7'), invoke(b, 7)];
  await Promise.all(targets.map((item, index) => Promise.race([item.started.promise,
    calls[index].then(() => assert.fail('Distinct typed IDs must reach their domain independently')),
  ])));
  await a.legacy.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } });
  assert.match((await calls[0]).result.content[0].text, /COMPUTER_USE_CANCELLED/);
  targets[1].result.resolve(reply('string ID finished'));
  targets[2].result.resolve(reply('other connection finished'));
  assert.deepEqual((await Promise.all(calls.slice(1))).map(item => item.result.content[0].text),
    ['string ID finished', 'other connection finished']);
  assert.match((await invoke(a, 12)).result.content[0].text, /WCU_INVALID_TOOL_RESULT/);

  controls.get('a').updateConfig({ revision: 2, applying: true, blocked: ['WCU_BROWSER_SIGNIN_APPLYING'], sharedConfig: {} });
  assert.match((await invoke(a, 9)).result.content[0].text, /WCU_BROWSER_SIGNIN_APPLYING/);
  controls.get('a').updateConfig({ revision: 3, applying: false, blocked: [], sharedConfig: {
    browser: { enabled: false }, overlay: { progressOpacity: 65 }, failsafe: { cornerEnabled: true },
  } });
  assert.equal(a.effectiveConfig().overlay.progressWidth, 650);
  assert.equal(a.effectiveConfig().overlay.progressOpacity, 65);
  assert.equal(a.effectiveConfig().failsafe.armEscForBrowser, true);
  assert.equal(a.effectiveConfig().failsafe.cornerEnabled, true);
  assert.match((await invoke(a, 10)).result.content[0].text, /WCU_BROWSER_DISABLED/);
  localConfig = { ...localConfig, imageMode: 'inline' };
  assert.equal((await invoke(b, 13)).result.content[0].text, 'domain result');
  assert.equal(requests.at(-1).payload.imageMode, 'inline');
  // A browser switch can commit between admission and the broker's read.
  // Retry the complete discovery against one revision, never a mutation.
  const state = controls.get('b');
  const beforeSwitch = requests.length;
  state.rotateOnRequest = 1;
  const afterSwitch = await b.legacy.handle(tool(41, 'health', {}));
  assert.equal(afterSwitch.result.isError, undefined, afterSwitch.result.content[0].text);
  assert.equal(JSON.parse(afterSwitch.result.content[0].text).browserLane.resolvedApp, 'edge');
  assert.deepEqual(requests.slice(beforeSwitch).map(call => call.ctx.configRevision), [1, 2]);
  state.rotateOnRequest = 2;
  assert.match((await b.legacy.handle(tool(42, 'health', {}))).result.content[0].text, /WCU_BROKER_CONFIG_STALE/);
  assert.equal(state.rotateOnRequest, 0);
  state.rotateOnRequest = 1;
  assert.match((await invoke(b, 43)).result.content[0].text, /WCU_BROKER_CONFIG_STALE/);
  assert.equal(requests.length - beforeSwitch, 5);
  state.referenceError = 'WCU_BROKER_OPERATION';
  const legacyRead = id => b.legacy.handle(tool(id, 'accessibility_tree', { browserTab: 't123' }));
  assert.equal((await legacyRead(44)).result.content[0].text, 'domain result');
  assert.equal(requests.at(-1).ctx.browserSession, 'EnvCase');
  state.referenceError = 'WCU_BROKER_DISCONNECTED';
  assert.match((await legacyRead(45)).result.content[0].text, /WCU_BROKER_DISCONNECTED/);
  assert.equal(requests.at(-1).op, 'workspace.forReference');
  state.limitReached = true;
  const limited = (await b.legacy.handle(tool(46, 'list_windows', { browserSession: 'full' }))).result;
  assert.equal(limited.isError, true);
  assert.match(limited.content[0].text, /^BROWSER_SESSION_LIMIT_REACHED/);
  assert.equal((await b.legacy.handle(tool(47, 'list_windows', { browserSession: 'default' }))).result.isError, undefined);
  controls.get('b').updateStop({ seq: 2, stopGeneration: 1, latched: true, cooldownUntilMs: 0 });
  assert.match((await invoke(b, 10)).result.content[0].text, /COMPUTER_USE_STOPPED_BY_USER/);
  await application.close();
  assert.deepEqual([...controls.values()].map(state => state.closed), [1, 1]);

  let notifyRemote, notifyLocal, receiveLocal;
  let localCreates = 0;
  const dispatchedLocal = [];
  const wsl = createApplication({ startup: startup(), identity, createDomainAdapter() {
    return {
      async attach() { return { brokerPid: 321, brokerGeneration: 1, configRevision: 1 }; },
      async subscribeStop() { return { snapshot: { stopGeneration: 0 }, unsubscribe() {} }; },
      async subscribeConfig(listener) {
        notifyRemote = listener;
        listener({ revision: 1, applying: false, blocked: [], sharedConfig: { browser: { signIn: true } } });
        return () => {};
      },
      async request() { assert.fail('Linux dedicated browser was dispatched to Windows'); },
      async close() {},
    };
  } }, {
    hasLocalWslBrowser: () => true,
    async createLocalWslBrowser(_transport, source) {
      localCreates++;
      let applied = source.current();
      receiveLocal = () => {
        applied = source.current();
        notifyLocal({ revision: applied.revision, applying: false, blocked: [] });
      };
      const unsubscribe = source.subscribe(next => {
        assert.equal(next.config.browser.signIn, false);
        notifyLocal({ revision: applied.revision, applying: true, blocked: ['WCU_BROWSER_SIGNIN_APPLYING'] });
      });
      return {
        async subscribeConfig(listener) { notifyLocal = listener; receiveLocal(); return () => {}; },
        async request(_domain, _op, _payload, ctx) {
          assert.equal(ctx.configRevision, applied.revision);
          if (_op === 'workspace.forReference') return { browserSession: 'LinuxTask' };
          if (ctx.requestId === 25) {
            assert.equal(ctx.browserSession, 'LinuxTask');
            return reply('inferred local Chromium');
          }
          dispatchedLocal.push(applied.config.browser.signIn);
          return reply('local Chromium');
        },
        async close() { unsubscribe(); },
      };
    },
  });
  apps.push(wsl);
  const linuxFrontend = wsl.createSession({ principal: localPrincipal, connectionId: 'wslg', transport: 'stdio-legacy' });
  const localCall = id => linuxFrontend.legacy.handle(tool(id, 'set_value', args));
  assert.equal((await localCall(21)).result.content[0].text, 'local Chromium');
  notifyRemote({ revision: 1, applying: true, blocked: ['WCU_BROWSER_SIGNIN_APPLYING'], sharedConfig: {} });
  assert.match((await localCall(22)).result.content[0].text, /WCU_BROWSER_SIGNIN_APPLYING/);
  notifyRemote({ revision: 2, applying: false, blocked: [], sharedConfig: { browser: { signIn: false } } });
  assert.match((await localCall(23)).result.content[0].text, /WCU_BROWSER_SIGNIN_APPLYING/);
  receiveLocal();
  assert.equal((await localCall(24)).result.content[0].text, 'local Chromium');
  const localRead = await linuxFrontend.legacy.handle(tool(25, 'element_info', { elementId: 't123:5' }));
  assert.equal(localRead.result.content[0].text, 'inferred local Chromium');
  assert.equal(localCreates, 1);
  assert.deepEqual(dispatchedLocal, [true, false]);
  await wsl.close();

  await writeFile(configFile, JSON.stringify({ computerUseEnabled: false, browser: { enabled: true } }));
  const execute = createBrokerDesktopExecutor({ startup: startup(), services: {
    direct: true, config: { current: () => startup() }, desktop: {
      runTransaction() { assert.fail('local wait acquired desktop'); },
    },
  } });
  const ctx = { principal: localPrincipal, connectionId: 'desktop', requestId: 'wait', browserSession: null, turnId: null,
    trustedTurn: false, configRevision: 1, stopGeneration: 0, deadlineMs: Date.now() + 10000,
    deadlineMonoMs: performance.now() + 10000, signal: new AbortController().signal };
  const capabilities = { computerUse: false, browser: true };
  assert.equal((await execute({ name: 'wait', arguments: { milliseconds: 1 }, grants: null,
    sessionCapabilities: capabilities }, ctx)).isError, undefined);
  assert.match((await execute({ name: 'set_value', arguments: args, grants: null,
    sessionCapabilities: capabilities }, ctx)).content[0].text, /browser domain/);
  await execute.close();

  await writeFile(configFile, JSON.stringify({ computerUseEnabled: true, browser: { enabled: false } }));
  const desktopStartup = { ...startup(), desktopArbiter: {
    queryBusy: () => ({ busy: false }),
    async runTransaction(target, mode, options, dispatch) {
      assert.equal(target.desktop, 'current');
      assert.equal(mode, 'read');
      assert.equal(options.immediate, true);
      return dispatch({ async dispatch(action) {
        assert.equal(action, 'health');
        return { ok: true, action, syntheticWorker: true };
      } });
    },
  } };
  const desktopAdapter = await createLocalDomainAdapter({
    startup: desktopStartup, identity: { ...identity, platform: 'posix' },
    transportInfo: ctx, createDesktopExecutor: createBrokerDesktopExecutor,
  });
  try {
    const result = await desktopAdapter.request('desktop', 'tool.call', { name: 'health', arguments: {}, grants: null,
      sessionCapabilities: { computerUse: true, browser: false } }, ctx);
    assert.equal(result.isError, undefined, result.content[0].text);
    assert.equal(JSON.parse(result.content[0].text).syntheticWorker, true);
  } finally { await desktopAdapter.close(); }
  const affinities = new Map();
  const scopedDesktop = createBrokerDesktopExecutor({ startup: desktopStartup, services: {
    direct: true, config: { current: () => desktopStartup },
    desktop: { runTransaction({ ctx: request }, executeTransaction) {
      affinities.set(request.principal, request.nativeAffinity);
      return executeTransaction({ async dispatch(action) {
        if (action === 'test_case_application') return { ok: true };
        assert.equal(action, 'tree');
        return { ok: true, action, tree: { id: 'root', nativeWindowHandle: 42, children: [] } };
      } });
    } },
  } });
  try {
    const alice = { ...ctx, principal: 'http-client:alice', connectionId: 'alice' };
    const bob = { ...ctx, principal: 'http-client:bob', connectionId: 'bob' };
    const tree = async (scope, treeDeltaBase, nativeWindowHandle = 42) => {
      const result = await scopedDesktop({ name: 'accessibility_tree',
        arguments: { nativeWindowHandle, treeDeltaBase }, grants: null,
        sessionCapabilities: { computerUse: true, browser: false } }, scope);
      assert.equal(result.isError, undefined, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const first = await tree(alice, 'start');
    assert.match(first.treeId, /^t[0-9a-f]{12}$/);
    const sameScope = (await tree(alice, first.treeId)).delta;
    assert.equal(sameScope.base, first.treeId);
    assert.equal(sameScope.fallback, undefined);
    const bobTree = await tree(bob, first.treeId, 84);
    assert.ok(bobTree.delta.fallback);
    assert.equal(affinities.get(alice.principal).lastWindow.handle, 42);
    assert.equal(affinities.get(bob.principal).lastWindow.handle, 84);
    assert.ok((await tree({ ...alice, browserSession: 'Named' }, first.treeId)).delta.fallback);
    await scopedDesktop.closeScope(alice);
    assert.ok((await tree(alice, first.treeId)).delta.fallback);
    const bobDelta = (await tree(bob, bobTree.treeId, 84)).delta;
    assert.equal(bobDelta.base, bobTree.treeId);
    assert.equal(bobDelta.fallback, undefined);
  } finally { await scopedDesktop.close(); }
  await writeFile(configFile, JSON.stringify({ computerUseEnabled: false, browser: { enabled: true } }));

  // The real process uses the application and management entry points directly.
  const server = fileURLToPath(new URL('../../../mcp/server.mjs', import.meta.url));
  const cli = fileURLToPath(new URL('../../../mcp/cli.mjs', import.meta.url));
  const client = new McpTestClient(process.execPath, [server], { cwd: root, env: { ...env, WCU_BROWSER_LANE: 'off' } });
  try {
    await client.init();
    assert.equal((await client.call('wait', { milliseconds: 1 })).isError, undefined);
    const health = await client.call('health', {});
    assert.equal(health.isError, undefined);
    assert.equal(JSON.parse(health.content[0].text).computerUseEnabled, false);
    const controlRoot = startup().paths.controlRoot;
    let instance;
    for (let attempt = 0; attempt < 30 && !instance; attempt++) {
      [instance] = await listControlInstances({ controlRoot, env });
      if (!instance) await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.ok(instance);
    const receipt = (await sendControlCommand({ controlRoot, action: 'diagnostics.recent', env })).result;
    assert.deepEqual(receipt.calls.map(call => call.tool), ['wait', 'health']);
    assert.ok(receipt.calls.every(call => call.outcome === 'ok' && Number.isFinite(call.durationMs)));
    const { stdout } = await promisify(execFile)(process.execPath, [cli, 'config', 'get', 'browser.enabled'], { cwd: root, env });
    assert.equal(JSON.parse(stdout).value, true);
    await assert.rejects(promisify(execFile)(process.execPath, [cli, 'serve', '--http', '--host=localhost'], { cwd: root, env }),
      error => /--host must be 127\.0\.0\.1 or ::1/.test(error.stderr));
    await assert.rejects(promisify(execFile)(process.execPath, [server, '--http', '--stdio'], { cwd: root, env }),
      error => /Use --http with serve, without --stdio/.test(error.stderr));
  } finally { await client.closeAsync(2000); }

  console.log('PASS D1 application contract and real stdio/CLI entry');
} finally {
  await Promise.allSettled(apps.map(app => app.close()));
  hostPorts?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
