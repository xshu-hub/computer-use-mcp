import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { bootstrapData, brokerFiles, createBrokerAdapter, probeWindowsIdentity,
  probeWindowsProcess } from '../../../mcp/broker-client.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { OVERLAY_STRINGS } from '../../../mcp/overlay-strings.mjs';

assert.equal(process.platform, 'win32');
process.env.NODE_ENV = 'test';
const run = promisify(execFile);
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-native-share-'));
const fixture = () => randomBytes(16).toString('hex');
const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const env = { ...process.env, NODE_ENV: 'test', WCU_RUN_LIVE_DESKTOP: '0', WCU_DATA_DIR: root,
  WCU_TEST_NATIVE_FIXTURE: fixture(), WCU_TEST_STOP_GROUP: 'wcu-m2-share-' + randomUUID(),
  WCU_TEST_NO_TAKEOVER: '1', LOCALAPPDATA: root, TEMP: root, TMP: root,
  WCU_COMPUTER_USE_ENABLED: '1', WCU_BROWSER_ENABLED: '0', };
for (const name of ['WINDOWS_CU_POWERSHELL', 'WCU_SETTINGS_JSON', 'WCU_CONFIG_FILE', 'WCU_BACKGROUND_FILE', 'WCU_BROKER_LAUNCHER_PATH',
  'WCU_BROKER_PREFERRED_NODE', 'WCU_STATE_FILE', 'WCU_LAYOUT_FILE', 'WCU_ACTIVITY_FILE']) delete env[name];
const startupFor = values => loadStartup({ argv: [], env: values });
const initial = startupFor(env);
const { controlRoot } = initial.paths;
const nativeRoot = path.join(controlRoot, 'computer-use-mcp-control-' + env.WCU_TEST_NATIVE_FIXTURE);
const identity = await probeWindowsIdentity({ env });
const files = brokerFiles(initial.paths, identity);
const fronts = [];
const adapters = [];
let ready;
let admin;
let handoverAdmin;

async function until(check, label, timeout = 6000) {
  const end = performance.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(30);
  } while (performance.now() < end);
  throw Error(label);
}

async function view(file) {
  for (let attempt = 0; ; attempt++) {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      if (!['EBUSY', 'EPERM'].includes(error.code) || attempt === 5) throw error;
      await delay(10);
    }
  }
}

function front() {
  const child = fork(path.resolve(import.meta.dirname, '../broker/frontend.mjs'), [], { env, silent: true });
  let stderr = '', sequence = 0;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdout.resume();
  const exited = once(child, 'close');
  const pending = new Map();
  const started = once(child, 'message').then(([message]) => { assert.equal(message.ready, true); return message; });
  child.on('message', message => {
    const response = pending.get(message.id);
    if (!response) return;
    if (message.error) {
      const elapsed = Math.round(performance.now() - response.started);
      const error = Object.assign(new Error(message.error.message), message.error);
      error.message = `${response.method} #${message.id} (${elapsed} ms): ${error.message}`;
      response.reject(error);
    } else response.resolve(message.value);
  });
  void exited.then(() => { for (const response of pending.values()) response.reject(Error(stderr)); });
  const api = {
    child, exited, started,
    request(method, payload = {}, scope) {
      const id = ++sequence;
      const response = Promise.withResolvers();
      pending.set(id, { ...response, method, started: performance.now() });
      const expiry = setTimeout(() => response.reject(Error('Fixture request hung: ' + method + ' ' + stderr)), 15000);
      const promise = response.promise.finally(() => { clearTimeout(expiry); pending.delete(id); });
      promise.catch(() => {});
      child.send({ id, method, payload, scope, budget: 10000 });
      return { promise, cancel: () => child.send({ method: 'cancel', dispatchId: id }) };
    },
    call(method, payload) { return api.request(method, payload).promise; },
  };
  fronts.push(api);
  return api;
}

function adapter(settings, environment, extra = {}, transport = 'stdio-legacy', principal = 'local-user:' + identity.identityKey) {
  const { config, workMode, explicitSharedKeys } = settings;
  const configProvider = { current: () => ({ config, settings: settings.settings, workMode, explicitSharedKeys,
    revision: 1, env: environment }), subscribe: () => () => {} };
  const instance = createBrokerAdapter({ startup: settings, identity, env: environment, configProvider,
    transportInfo: { principal, transport, connectionId: randomUUID() }, ...extra });
  adapters.push(instance);
  return instance;
}

const frame = (label, seq = 1, status = 'running') => ({
  frameVersion: 1, seq, updatedAt: 1, status, desktopLeaseActive: true,
  steps: [{ label, status: 'running' }], counts: { total: 1, completed: 0, failed: 0 }, terminalUntil: null,
});
const consent = attemptId => ({ attemptId, channel: 'native',
  prompt: { title: 'Isolated fixture', message: 'No interactive approval dialog', allowLabel: 'Allow', denyLabel: 'Deny',
    locale: 'en', timeoutMs: 7000 } });
const nativeLedger = () => view(path.join(nativeRoot, 'desktop-lease.json'));
const alive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
};

try {
  // The standalone bridge probe compiles its own reader and buffers 25
  // simultaneous replies. Finish it before launching the four clients.
  const bridgeTest = await run(shell, ['-NoProfile', '-File', path.join(import.meta.dirname, 'bridge-fixture.ps1'), '-Root', root],
    { env, timeout: 15000, windowsHide: true });
  assert.deepEqual(JSON.parse(bridgeTest.stdout), { ownerCompatible: true, rejectsWideAcl: true, pairingBurst: 25, ownerChecks: 3 });

  const clients = Array.from({ length: 4 }, front);
  await Promise.all(clients.map(client => client.started));
  const sessions = await Promise.all(clients.map(client => client.call('attach')));
  ready = await view(files.descriptor);
  assert.ok(ready.pid > 0 && ready.processStarted);
  assert.ok(sessions.every(item => item.brokerPid === ready.pid && item.brokerGeneration === ready.brokerGeneration));
  assert.equal((await probeWindowsProcess({ ...ready, env })).state, 'alive');
  await Promise.all(clients.map(client => client.call('watch')));
  admin = adapter(initial, env, { existingOnly: true }, 'local-control');
  const [a, b, c, d] = clients;
  const status = client => client.call('activity:fixture.status');

  const lease = await a.call('desktop:lease.acquire', { mode: 'read', target: 'current', wait: true });
  const repeated = { ...frame('lease holder'),
    steps: Array.from({ length: 3 }, () => ({ label: 'lease holder', status: 'done' })),
    counts: { total: 3, completed: 3, failed: 0 },
    display: { mode: 'source', text: 'lease holder · lease holder · lease holder' } };
  assert.deepEqual(await a.call('activity:publish', repeated), { accepted: true, seq: 1 });
  for (const [index, client] of [b, c, d].entries()) await client.call('activity:publish', frame('recent ' + index));
  const statusByClient = await Promise.all(clients.map(status));
  const helperPid = statusByClient[0].helperPid;
  assert.ok(helperPid > 0 && helperPid !== ready.pid && alive(helperPid));
  for (const state of statusByClient) {
    assert.equal(state.helperPid, helperPid);
    assert.equal(state.isolatedProgress, true);
    assert.equal(state.progressVisible, true);
    assert.match(state.progressContent, /lease holder × 3/);
    assert.equal(state.progressContent.match(/lease holder/g).length, 1);
    assert.equal(state.keyboardInstalls, 0);
    assert.equal(state.uiWindowCount, 0);
  }
  const processes = await run(shell, ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe' OR Name='wcu-control-netfx.exe'\" | Where-Object { $_.ProcessId -ne $PID -and " +
    "$_.CommandLine -like ('*-Fixture ' + $env:WCU_TEST_NATIVE_FIXTURE + '*') -and $_.CommandLine -like '*-IsolatedProgress*' } " +
    '| ForEach-Object { $_.ProcessId }'], { env, windowsHide: true, timeout: 10000 });
  assert.deepEqual(processes.stdout.trim().split(/\s+/).map(Number), [helperPid], 'Exactly one ProgressFrame process belongs to the fixture');
  await a.call('desktop:lease.release', { ticket: lease.ticket });
  await until(async () => (await status(a)).progressContent?.includes('recent 2'), 'Most recent activity was not projected');
  await d.call('activity:publish', frame('terminal frame', 2, 'done'));
  assert.match((await status(a)).progressContent, /recent 1/);
  assert.equal((await d.call('activity:publish', frame('late frame', 3))).accepted, false);

  await b.request('activity:publish', { ...frame('page A'), taskState: 'running' }, 'alpha').promise;
  await b.request('activity:publish', { ...frame('page B'), taskState: 'blocked' }, 'beta').promise;
  const grouped = await until(async () => {
    const value = await status(b);
    return value.progressContent?.includes('alpha') && value.progressContent.includes('beta') && value;
  }, 'Named browser tasks were not grouped');
  assert.doesNotMatch(grouped.progressContent, /lease holder|recent 1/);
  for (const [index, [taskState, key]] of [
    ['resource_wait', 'browserResourceWait'], ['workspace_full', 'browserWorkspaceFull'],
    ['stale', 'browserStale'], ['covered', 'browserCovered'], ['error', 'browserError'],
  ].entries()) {
    const update = { ...frame('unused label', index + 2), taskState };
    await b.request('activity:publish', update, 'alpha').promise;
    await until(async () => {
      const { progressContent } = await status(b);
      const row = JSON.parse(progressContent ?? '{}').tasks?.find(task => task.name === 'alpha');
      // The isolated helper exposes the received payload, not a visible window.
      // Built-in error text is looked up by the native renderer at draw time.
      return row?.state === taskState && (taskState === 'error' || Object.values(OVERLAY_STRINGS).some(words => row.label === words[key]));
    }, `Missing localized browser state ${taskState}`);
  }
  await b.request('activity:clear', { turnId:'1' }, 'alpha').promise;
  await b.request('activity:clear', { turnId:'1' }, 'beta').promise;

  const first = randomUUID();
  const second = randomUUID();
  const firstRequest = a.request('desktop:consent.show', consent(first));
  const secondPrefix = path.join(nativeRoot, 'consent-' + second.replaceAll('-', ''));
  const firstPrefix = path.join(nativeRoot, 'consent-' + first.replaceAll('-', ''));
  const pending = await until(async () => (await nativeLedger())?.consent, 'Native consent was not persisted');
  assert.equal(pending.attempt, first);
  await until(async () => (await nativeLedger())?.consent?.phase === 'waiting', 'Synthetic dialog did not reach waiting');
  assert.ok(alive(pending.target.pid));
  const secondRequest = b.request('desktop:consent.show', consent(second));
  await until(async () => (await nativeLedger())?.queue?.some(entry => entry.mode === 'approval'), 'Second approval did not queue');
  assert.equal((await nativeLedger()).consent.ticket, pending.ticket);
  const observe = await c.call('desktop:lease.acquire', { mode: 'read', target: 'current', wait: false });
  assert.ok(observe?.ticket, 'Unrelated observation must proceed while waiting for consent');
  await c.call('desktop:lease.release', { ticket: observe.ticket });
  firstRequest.cancel();
  await assert.rejects(firstRequest.promise, { code: 'COMPUTER_USE_CANCELLED' });
  await until(async () => (await nativeLedger())?.consent?.attempt === second, 'Second approval was not promoted');
  assert.equal(alive(pending.target.pid), false, 'An approval reply cannot advance the slot before its helper exits');
  assert.ok(await readFile(firstPrefix + '.closed', 'utf8'));
  await until(async () => readFile(secondPrefix + '.shown', 'utf8').catch(() => null), 'Second helper not shown');
  // The helper reads once as soon as the file exists. Publish the complete
  // decision atomically so it cannot consume an empty file under load.
  await writeFile(secondPrefix + '.pending', 'deny');
  await rename(secondPrefix + '.pending', secondPrefix + '.decision');
  assert.deepEqual(await secondRequest.promise, { outcome: 'deny' });
  assert.equal((await nativeLedger()).consent ?? null, null);

  // Reuse the Broker's private file protocol that the existing desktop
  // executor uses to request its hidden desktop. The fixture owns a real
  // Windows Job and keeps the desktop creation call disabled.
  const hiddenFile = path.join(files.instance, 'hidden-desktop.json');
  assert.equal(await view(hiddenFile), null, 'An absent request file must not start a desktop owner');
  await writeFile(path.join(files.instance, 'hidden-desktop-request.json'), '{}');
  const owned = await until(() => view(hiddenFile), 'Hidden desktop owner was not published');
  assert.match(owned.name, /^Wincu-[0-9a-f]{32}$/);
  assert.ok(alive(owned.pid));
  d.child.kill('SIGKILL');
  await d.exited;
  assert.equal((await status(c)).helperPid, helperPid);
  assert.deepEqual(await view(hiddenFile), owned);

  // Only the modeled WSL side requires the explicit script bridge. The Windows
  // clients above exercise the default packaged entry point.
  const projectedEnv = { ...env, WINDOWS_CU_POWERSHELL: shell, PATH: root, WCU_DATA_DIR: path.join(root, 'client-defaults') };
  await mkdir(projectedEnv.WCU_DATA_DIR);
  await writeFile(path.join(projectedEnv.WCU_DATA_DIR, 'config.json'), JSON.stringify({
    workMode: 'fast', locale: 'ru', overlay: { progressEnabled: false },
  }));
  const projected = startupFor(projectedEnv);
  assert.equal(projected.source.kind, 'default');
  // Model WSL implicit defaults. The Windows authority retains its defaults.
  projected.explicitSharedKeys = [];
  projected.paths = { ...projected.paths, controlRoot, nativeCacheDir: initial.paths.nativeCacheDir };
  const modeled = { env: projectedEnv, startup: projected, identity, testWslBridge: true };
  const bootstrap = bootstrapData(modeled, { ...projected, revision: 1, env: projectedEnv }, projected.paths);
  assert.equal(Object.hasOwn(bootstrap, 'sourcePath'), false);
  const wsl = adapter(projected, projectedEnv, { testWslBridge: true });
  assert.equal((await wsl.attach()).brokerPid, ready.pid, 'An existing Windows Broker does not require a launcher');
  const conflict = { ...projected, explicitSharedKeys: ['overlay.progressEnabled'] };
  const conflicting = adapter(conflict, projectedEnv, { testWslBridge: true });
  await assert.rejects(conflicting.attach(), { code: 'WCU_BROKER_CONFIG_CONFLICT' });
  await Promise.all([conflicting.close(), wsl.close()]);

  assert.equal((await c.call('activity:publish', frame('before Broker hard exit', 2))).accepted, true);
  assert.equal((await status(c)).helperPid, helperPid);
  const original = ready;
  assert.ok(alive(owned.pid));
  process.kill(original.pid, 'SIGKILL');
  await until(() => !alive(helperPid) && !alive(owned.pid) && !alive(original.pid), 'Broker Job did not retire its children');
  const reconnectStart = performance.now();
  const elected = await until(async () => {
    const attached = await c.call('attach');
    return attached.brokerGeneration > original.brokerGeneration ? attached : null;
  }, 'Frontend did not observe the successor Broker generation', 12000);
  const reconnectMs = Math.round(performance.now() - reconnectStart);
  ready = await view(files.descriptor);
  assert.equal(ready.pid, elected.brokerPid);
  assert.notDeepEqual([ready.pid, ready.processStarted], [original.pid, original.processStarted]);
  assert.equal(ready.brokerGeneration, original.brokerGeneration + 1);
  assert.equal(await view(hiddenFile), null);
  assert.deepEqual(await admin.shutdown(), { closed: true });
  await until(() => !alive(ready.pid), 'Elected Broker did not exit');
  // The fallback fixture has its own control root and service. Retire the
  // four-client fixture before bootstrapping that independent handover.
  await Promise.all([a, b, c].map(async client => {
    assert.equal(await client.call('close'), true);
    assert.equal((await client.exited)[0], 0);
  }));
  ready = undefined;
  await admin.close();

  const absent = { ...projectedEnv, WCU_DATA_DIR: path.join(root, 'no-host-node'), WCU_TEST_NATIVE_FIXTURE: fixture(),
    WCU_TEST_STOP_GROUP: 'wcu-m2-no-node-' + randomUUID() };
  const noNode = startupFor(absent);
  const fallback = adapter(noNode, absent, { testWslBridge: true });
  assert.deepEqual(await fallback.attach(), { brokerPid: null, brokerGeneration: 1, configRevision: 1 });
  assert.match(noNode.configNotices.join('\n'), /no Windows Node >=22/);
  await fallback.close();
  const detached = brokerFiles(noNode.paths, identity);
  await writeFile(detached.generation, 'invalid generation');
  await assert.rejects(adapter(noNode, absent, { testWslBridge: true }).attach(), { code: 'WCU_BROKER_UNAVAILABLE' });
  await rm(detached.generation);
  const aclFailure = await run(shell, ['-NoProfile', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    "$file = $env:WCU_TEST_WIDE_FILE",
    "[IO.File]::WriteAllBytes($file, (New-Object byte[] 32))",
    "$acl = [IO.File]::GetAccessControl($file)",
    "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'Read','Allow'))",
    "[IO.File]::SetAccessControl($file,$acl)",
  ].join('\n')], { env: { ...env, WCU_TEST_WIDE_FILE: detached.key }, windowsHide: true, timeout: 10000 });
  assert.equal(aclFailure.stderr, '');
  await assert.rejects(adapter(noNode, absent, { testWslBridge: true }).attach(), { code: 'WCU_IPC_UNAVAILABLE' });
  await rm(detached.key);

  const fallbackScope = { principal: 'local-user:' + identity.identityKey, connectionId: randomUUID(), browserSession: null };
  const draining = createBrokerAdapter({ startup: noNode, identity, env: absent, testWslBridge: true,
    configProvider: { current: () => ({ config: noNode.config, settings: noNode.settings, workMode: noNode.workMode,
      env: absent, revision: 1 }), subscribe: () => () => {} },
    transportInfo: { ...fallbackScope, transport: 'stdio-legacy' } });
  adapters.push(draining);
  await draining.attach();
  const pinned = { ...fallbackScope, requestId: 1, turnId: null, trustedTurn: false, brokerPid: null,
    brokerGeneration: 1, stopGeneration: 0, configRevision: 1, deadlineMs: Date.now() + 12000,
    deadlineMonoMs: performance.now() + 12000, signal: new AbortController().signal };
  const prior = await draining.request('desktop', 'lease.acquire', { target: 'current', mode: 'read', wait: true }, pinned);
  const restoredEnv = { ...absent, PATH: env.PATH };
  delete restoredEnv.WINDOWS_CU_POWERSHELL;
  const windowsStarter = adapter(noNode, restoredEnv);
  handoverAdmin = adapter(noNode, restoredEnv, { existingOnly: true }, 'local-control');
  const nextOwner = await windowsStarter.attach();
  assert.ok(nextOwner.brokerPid > 0);
  await assert.rejects(draining.attach(), { code: 'WCU_BROKER_UNAVAILABLE' });
  await assert.rejects(draining.request('desktop', 'lease.acquire', { target: 'current', mode: 'read', wait: true },
    { ...pinned, requestId: 2 }), { code: 'WCU_BROKER_UNAVAILABLE' });
  assert.deepEqual(await draining.request('desktop', 'lease.release', { ticket: prior.ticket },
    { ...pinned, requestId: 3 }), { released: true });
  assert.equal((await draining.attach()).brokerPid, nextOwner.brokerPid);
  assert.deepEqual(await handoverAdmin.shutdown(), { closed: true });
  await until(() => !alive(nextOwner.brokerPid), 'Handover Broker did not exit');
  handoverAdmin = undefined;

  console.log(JSON.stringify({ gateId: 'M2-NATIVE-SHARE', frontendProcesses: 4, helpers: 1,
    helperPid, brokerPid: original.pid, hiddenOwnerPid: owned.pid, isolated: true, lateApprovalDiscarded: true, jobHardExit: true,
    reconnectMs, pairingReads: 25, ownerChecks: 3, modeledWslDefaults: true, launcherFallback: 'no-node-only' }));
} finally {
  await handoverAdmin?.shutdown().catch(() => {});
  if (ready && alive(ready.pid)) {
    try { await (admin ?? adapter(initial, env, { existingOnly: true }, 'local-control')).shutdown(); }
    catch { process.kill(ready.pid, 'SIGKILL'); }
  }
  await Promise.allSettled(adapters.map(item => item.close()));
  await Promise.all(fronts.map(async client => {
    if (client.child.exitCode === null && client.child.signalCode === null) client.child.kill('SIGKILL');
    await client.exited;
  }));
  await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
}
