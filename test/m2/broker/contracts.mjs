import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { attachFrontends, startFrontend } from './frontend-fixture.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  bootstrapData, brokerFiles, connectWindowsControl, createDirectAdapter, inspectBrokerVersion, listenWindowsEndpoint, posixProcess, probeWindowsProcess, unixBrokerPaths, resolveBrokerIdentity,
} from '../../../mcp/broker-client.mjs';
import { brokerPackageVersion, brokerVersionStatus, canonicalJson, createBrokerFrameReader, encodeBrokerFrame, parseBrokerJson, projectBrokerConfig,
  registrationMac } from '../../../mcp/broker-protocol.mjs';
import { verifiedWindowsHelper } from '../../../mcp/native-helpers.mjs';
import { registerDomain } from '../../../mcp/broker.mjs';
import { StopLedger } from '../../../mcp/stop-ledger.mjs';
import { createDesktopArbiter } from '../../../mcp/desktop-arbiter.mjs';
import { resolveDataPaths } from '../../../mcp/data-paths.mjs';
import { assertBrokerProcess } from './process-identity.mjs';
import { loadStartup } from '../../../mcp/config.mjs';

const windows = process.platform === 'win32';
process.env.NODE_ENV = 'test';
// The Windows leak check matches exact script paths. A second MCP client
// using the same checkout must not count as an orphan (or hide a real one).
// Run all frontends, IPC helpers and brokers from one private copy.
if (windows && !process.argv.includes('--private-copy')) {
  const checkout = fileURLToPath(new URL('../../../', import.meta.url));
  const stage = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wcu-ipc-')));
  try {
    for (const file of ['package.json', 'mcp', 'scripts', 'client', 'test/m2/broker']) {
      await cp(path.join(checkout, file), path.join(stage, file), { recursive: true });
    }
    const child = spawnSync(process.execPath, [path.join(stage, 'test/m2/broker/contracts.mjs'),
      '--private-copy', ...process.argv.slice(2)], { windowsHide: true, stdio: 'inherit' });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  process.exit(process.exitCode);
}
const full = process.argv.includes('--leak-60s');
const wslNode = process.argv.find(arg => arg.startsWith('--wsl-node='))?.slice('--wsl-node='.length);
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-broker-'));
const fixture = randomBytes(16).toString('hex');
const env = { ...process.env, NODE_ENV: 'test', WCU_DATA_DIR: root, WCU_BROKER_FIXTURE_ROOT: root,
  WCU_TEST_NATIVE_FIXTURE: fixture, WCU_RUN_LIVE_DESKTOP: '0', WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '0',
  WCU_TEST_STOP_GROUP: 'wcu-broker-contract-' + fixture,

};
delete env.WCU_SETTINGS_JSON;
delete env.WCU_CONFIG_FILE;
const children = new Set();
const configFile = path.join(root, 'config.json');
const controlRoot = path.join(root, 'control');
await mkdir(controlRoot);
await writeFile(configFile, JSON.stringify({ desktopTarget: 'direct' }));
let identity;
let files;
let broker;
let admin;
const pids = new Map();
const started = performance.now();
let phase = 'cold attach';
const run = promisify(execFile);
const bridgePath = fileURLToPath(new URL('../../../scripts/win-ipc-bridge.ps1', import.meta.url));
const entryPath = fileURLToPath(new URL('../../../mcp/broker.mjs', import.meta.url));
const processSnapshot = async () => {
  if (!windows) return [];
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe' OR Name='powershell.exe' OR Name='wcu-ipc-netfx.exe' OR Name='wcu-control-netfx.exe'\" | Where-Object " +
    "{ $_.ProcessId -ne $PID -and ($_.ExecutablePath -eq $env:WCU_M2_FIXTURE_IPC -or $_.CommandLine -like ('*' + $env:WCU_M2_FIXTURE_BRIDGE + '*') " +
    "-or $_.CommandLine -like ('*' + $env:WCU_M2_FIXTURE_ENTRY + '*') " +
    "-or $_.CommandLine -like ('*-Fixture ' + $env:WCU_M2_FIXTURE_ID + '*')) } | ForEach-Object { $_.ProcessId }",
  ], { env: { ...env, WCU_M2_FIXTURE_BRIDGE: bridgePath, WCU_M2_FIXTURE_IPC: path.join(path.dirname(bridgePath), 'native/wcu-ipc-netfx.exe'), WCU_M2_FIXTURE_ENTRY: entryPath, WCU_M2_FIXTURE_ID: fixture },
    timeout: 15000, windowsHide: true });
  return stdout.split(/\s+/).filter(item => /^\d+$/.test(item)).map(Number);
};
assert.deepEqual(await processSnapshot(), [], 'Private fixture paths must start with no live processes');

function bootstrapConfigSource() {
  const identity = { platform: 'posix', identityKey: 'fixture' };
  const bootstrap = file => {
    const startup = loadStartup({ argv: ['--config', file], env });
    return { source: startup.source, data: bootstrapData({ startup, identity, env },
      { ...startup, revision: 1, env }, startup.paths) };
  };
  const missing = path.join(root, 'missing.json');
  const { source, data } = bootstrap(missing);
  assert.equal(source.kind, 'none');
  assert.equal(source.watchPath, missing);
  assert.equal(Object.hasOwn(data, 'sourcePath'), false, 'A missing config must not become a Broker source');
  assert.equal(bootstrap(configFile).data.sourcePath, configFile);
}

function start(args = [], override = {}) {
  const front = startFrontend({ ...env, ...override }, args);
  children.add(front);
  front.exited.then(() => children.delete(front));
  return front;
}

async function until(test, message, timeout = 6000) {
  const end = performance.now() + timeout;
  do {
    const value = await test();
    if (value) return value;
    await delay(25);
  } while (performance.now() < end);
  throw Error(message);
}

const failCode = code => error => error.code === code;
const acquire = (front, options, mode = 'read', wait = true) => front.begin('desktop:lease.acquire', {
  target: 'current', mode, wait,
}, options);
const release = (front, ticket, scope) => front.call('desktop:lease.release', { ticket }, { scope });
const status = front => front.call('desktop:lease.status');
const activity = (seq, status = 'running') => ({
  frameVersion: 1, seq, status, desktopLeaseActive: false, steps: [{ label: 'Fixture', status: 'running' }],
  counts: { total: 1, completed: 0, failed: 0 }, updatedAt: Date.now(), terminalUntil: null,
});

async function readReady() {
  try { return parseBrokerJson(await readFile(files.descriptor, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function state(record) {
  return windows ? probeWindowsProcess(record) : posixProcess(record.pid);
}
async function remember(expected, previous) {
  const descriptor = await readReady();
  assertBrokerProcess(expected, descriptor, await state(descriptor), previous);
  pids.set(descriptor.brokerGeneration, descriptor);
  return descriptor;
}
async function killBroker(record) {
  assert.equal((await state(record)).state, 'alive');
  process.kill(record.pid, 'SIGKILL');
  await until(async () => (await state(record)).state === 'dead', 'Broker process did not exit');
}

async function electedFrontend(record) {
  if (!windows) {
    const stat = await readFile('/proc/' + record.pid + '/stat', 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(/ +/)[1]);
  }
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference = 'Stop'; $candidate = [int]$env:WCU_M2_BROKER_PID; foreach ($n in 1..3) { " +
      "$p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $candidate); $candidate = $p.ParentProcessId; " +
      "if ($n -eq 2 -and $p.Name -eq 'wcu-ipc-netfx.exe') { break } }; $candidate",
  ], { env: { ...env, WCU_M2_BROKER_PID: String(record.pid) }, timeout: 5000, windowsHide: true });
  return Number(stdout.trim());
}

async function packagedBridge() {
  const executable = 'wcu-ipc-netfx.exe';
  const source = path.join(root, 'win-ipc-bridge.ps1');
  const packaged = path.join(path.dirname(bridgePath), 'native');
  const destination = path.join(root, 'native');
  await mkdir(destination);
  const target = path.join(destination, executable);
  const script = await readFile(bridgePath, 'utf8');
  const bytes = await readFile(path.join(packaged, executable));
  await writeFile(source, script.replace(/\r?\n/g, '\r\n'));
  await writeFile(path.join(destination, 'manifest.json'), await readFile(path.join(packaged, 'manifest.json')));
  assert.equal(verifiedWindowsHelper('ipc', root), null, 'Missing bridge must use the script');
  await writeFile(target, bytes);
  assert.equal(verifiedWindowsHelper('ipc', root), target);
  await writeFile(target, bytes.subarray(1));
  assert.equal(verifiedWindowsHelper('ipc', root), null, 'Changed executable must not run');
  await writeFile(target, bytes);
  await writeFile(source, script + '\n# source changed\n');
  assert.equal(verifiedWindowsHelper('ipc', root), null, 'Outdated bridge must use the script');
  for (const file of ['win-control-host.cs', 'windows-takeover.cs', 'native/wcu-control-netfx.exe', 'native/wcu-takeover-netfx.dll']) {
    await writeFile(path.join(root, file), await readFile(path.join(path.dirname(bridgePath), file)));
  }
  assert.equal(verifiedWindowsHelper('control', root), path.join(destination, 'wcu-control-netfx.exe'));
  assert.equal(verifiedWindowsHelper('desktop', root), null, 'Desktop coordination requires recovery libraries');
  for (const file of ['windows-uia.ps1', 'windows-clipboard.cs', 'native/wcu-native-netfx.dll', 'native/wcu-clipboard-netfx.dll']) {
    await writeFile(path.join(root, file), await readFile(path.join(path.dirname(bridgePath), file)));
  }
  const control = path.join(destination, 'wcu-control-netfx.exe');
  assert.equal(verifiedWindowsHelper('desktop', root), control);
  for (const file of ['windows-uia.ps1', 'windows-clipboard.cs', 'native/wcu-clipboard-netfx.dll', 'native/wcu-native-netfx.dll']) {
    const target = path.join(root, file);
    const original = await readFile(target);
    await writeFile(target, 'changed');
    assert.equal(verifiedWindowsHelper('desktop', root), null, 'Must reject a change in ' + file);
    assert.equal(verifiedWindowsHelper('control', root), control, 'Stop does not use desktop recovery libraries');
    await writeFile(target, original);
  }
  await writeFile(path.join(destination, 'wcu-takeover-netfx.dll'), 'wrong helper');
  assert.equal(verifiedWindowsHelper('control', root), null, 'Do not load a changed control library');
  if (windows) {
    const compiled = await resolveBrokerIdentity({ env: { ...env, WINDOWS_CU_POWERSHELL: '', WCU_DISABLE_PRECOMPILED: '0' } });
    const fallback = await resolveBrokerIdentity({ env: { ...env, WCU_DISABLE_PRECOMPILED: '1' } });
    assert.deepEqual(compiled, fallback, 'Script and packaged bridge must resolve the same identity');
  }
}

async function framing() {
  const output = [];
  const failures = [];
  const reader = createBrokerFrameReader({ maxFrameBytes: 100 }, view => output.push(view), error => failures.push(error));
  const frames = Buffer.concat([encodeBrokerFrame({ a: '停止', n: 0.000001, z: ['a', 'b'] }), encodeBrokerFrame({ v: 1 })]);
  for (const byte of frames) reader.push(Buffer.of(byte));
  assert.deepEqual(output, [{ a: '停止', n: 0.000001, z: ['a', 'b'] }, { v: 1 }]);
  reader.push(Buffer.from('{"a":1,"\\u0061":2}\n'));
  assert.equal(failures.length, 1);
  assert.throws(() => parseBrokerJson('{"n":1e309}'));
  assert.throws(() => parseBrokerJson('{"a":{"x":3,"x":4}}'));
  assert.throws(() => parseBrokerJson('{"s":"\\udc00"}'));
  assert.equal(canonicalJson({ z: -0, a: 'é' }), '{"a":"é","z":0}');
  for (const bad of [Buffer.from([0xff, 0x0a]), Buffer.alloc(100, 120), Buffer.from('{}')]) {
    let count = 0;
    const limited = createBrokerFrameReader({ maxFrameBytes: 100 }, () => assert.fail('Unexpected frame'), () => { count++; });
    limited.push(bad);
    limited.end();
    assert.equal(count, 1);
  }
}

async function launchRecovery() {
  // No broker accepts these connections. A waiting bridge must be able to
  // take over after the leader dies, and also when a leader stays stalled.
  const offline = { ...env, WCU_TEST_NATIVE_FIXTURE: randomBytes(16).toString('hex') };
  const probes = Array.from({ length: 3 }, () => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', bridgePath, '-Action', 'connect', '-Kind', 'broker', '-IdentityKey', identity.identityKey,
      '-ConnectMs', '5000', '-CoordinateLaunch'], { env: offline, windowsHide: true });
    const probe = { child, status: '', exited: new Promise(resolve => child.once('close', resolve)) };
    child.stderr.setEncoding('utf8').on('data', text => { probe.status += text; });
    child.stdout.resume();
    return probe;
  });
  const waiting = probe => probe.status.includes('WCU_IPC_WAITING\n');
  const deferred = probe => probe.status.includes('WCU_IPC_LAUNCH_DEFERRED\n');
  try {
    await until(() => probes.every(probe => waiting(probe) || deferred(probe)), 'Cold clients did not coordinate');
    const leaders = probes.filter(probe => !deferred(probe));
    assert.equal(leaders.length, 1, 'Exactly one bridge should request the initial launch');
    const followers = probes.filter(deferred);
    assert.ok(followers.every(probe => !waiting(probe)), 'Followers launched while the leader was starting');
    leaders[0].child.kill();
    await leaders[0].exited;
    await until(() => followers.some(waiting), 'No launch after the leader exited');
    assert.equal(followers.filter(waiting).length, 1, 'Multiple bridges took over from the first leader');
    await until(() => followers.every(waiting), 'A stalled launcher blocked the last client');
    assert.ok(followers.every(probe => probe.child.exitCode === null), 'Connections expired before recovery');
  } finally {
    for (const { child } of probes) if (child.exitCode === null && !child.killed) child.kill();
    await Promise.all(probes.map(probe => probe.exited));
  }
}

async function controlPipe() {
  if (!windows) return;
  const instanceId = randomBytes(16).toString('hex');
  const listener = await listenWindowsEndpoint({ kind: 'control', instanceId, identity }, wire => {
    assert.equal(wire.peer.identityKey, identity.identityKey);
    wire.onMessage(message => wire.send({ tokenPreserved: message.token === 'control-private-fixture' }));
  });
  const child = connectWindowsControl({ instanceId, identity });
  try {
    const received = Promise.withResolvers();
    const reader = createBrokerFrameReader({}, received.resolve, received.reject);
    child.stdout.on('data', reader.push);
    child.on('error', received.reject);
    child.stdin.write(encodeBrokerFrame({ token: 'control-private-fixture' }));
    assert.deepEqual(await Promise.race([received.promise, delay(5000, null, { ref: false })]), { tokenPreserved: true });
    assert.equal((await probeWindowsProcess(listener.owner)).state, 'alive');
    assert.equal((await probeWindowsProcess({ ...listener.owner, pidNs: 'win:00000000-0000-0000-0000-000000000000' })).state, 'unknown');
  } finally {
    child.stdin.end();
    await listener.close();
  }
}

function rawBroker() {
  if (!windows) {
    const socket = net.createConnection(broker.endpoint);
    socket.on('error', () => {});
    return { input: socket, output: socket, peer: Promise.resolve(posixProcess()), close: () => socket.destroy() };
  }
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', bridgePath,
    '-Action', 'connect', '-Kind', 'broker', '-IdentityKey', identity.identityKey, '-ConnectMs', '500'], {
    env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});
  const peer = Promise.withResolvers();
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr += chunk;
    const record = /WCU_IPC_PEER:(\{[^\n]+\})\r?\n/.exec(stderr)?.[1];
    if (record) peer.resolve(JSON.parse(record));
  });
  return { input: child.stdout, output: child.stdin, peer: peer.promise, close: () => child.stdin.end() };
}

async function staleGeneration() {
  const wire = rawBroker();
  const responses = [];
  const reader = createBrokerFrameReader({}, value => responses.push(value), error => { throw error; });
  wire.input.on('data', reader.push);
  try {
    wire.output.write(encodeBrokerFrame({ type: 'hello', v: 1, rid: 'hello', role: 'frontend', versions: [1], nonce: 'fixture' }));
    const hello = await until(() => responses[0], 'Raw Broker hello was not acknowledged');
    assert.equal(hello.type, 'helloAck');
    assert.equal(hello.brokerPid, broker.pid);
    assert.equal(hello.processStarted, broker.processStarted);
    wire.output.write(encodeBrokerFrame({ type: 'register', v: 1, rid: 'stale', bg: broker.brokerGeneration - 1 }));
    const stale = await until(() => responses[1], 'Stale generation did not receive a terminal error');
    assert.equal(stale.error.code, 'WCU_BROKER_STALE_GENERATION');
  } finally { wire.close(); }
}

async function domainContract() {
  const scope = { principal: 'local-user:' + identity.identityKey, connectionId: 'direct-plugin', browserSession: null };
  let constructed = 0;
  let invoked = 0;
  let released = 0;
  let candidate;
  registerDomain('vision', async services => {
    constructed++;
    assert.equal(services.identity.identityKey, identity.identityKey);
    assert.deepEqual(Object.keys(services.config).sort(), ['current', 'revision', 'subscribe']);
    return {
      async prepare(op, payload, ctx) {
        assert.equal(ctx.principal, scope.principal);
        return { async invoke() {
          invoked++;
          if (op === 'fail') throw new Error('Controlled fixture failure');
          return { revision: services.config.revision(), payload };
        }, async release() { released++; } };
      },
      snapshot: () => ({}), async closeScope() {}, async close() {},
      async applyConfig(next) {
        if (next.revision === 3) throw new Error('Offline configuration apply failure');
        return { restartRequired: [] };
      },
    };
  });
  assert.throws(() => registerDomain('vision', async () => ({})), /already registered/);
  const config = { computerUseEnabled: false };
  const adapter = createDirectAdapter({ startup: { paths: resolveDataPaths(env) }, identity, env,
    configProvider: {
      current: () => ({ config, settings: {}, env, workMode: 'direct', revision: 1 }),
      subscribe(listener) { candidate = listener; return () => {}; },
    },
    transportInfo: { ...scope, transport: 'stdio-legacy' },
  });
  try {
    const { snapshot, unsubscribe } = await adapter.subscribeStop(() => {});
    const ctx = { ...scope, requestId: 1, turnId: null, trustedTurn: false, configRevision: 1,
      stopGeneration: snapshot.stopGeneration, deadlineMs: Date.now() + 5000, deadlineMonoMs: performance.now() + 5000,
      signal: new AbortController().signal };
    assert.deepEqual(await adapter.request('vision', 'ok', { fixture: true }, ctx), { revision: 1, payload: { fixture: true } });
    await assert.rejects(adapter.request('vision', 'fail', {}, { ...ctx, requestId: 2 }), /Controlled fixture failure/);
    assert.equal(constructed, 1);
    assert.equal(invoked, 2);
    assert.equal(released, 2);
    const states = [];
    const unsubscribeConfig = await adapter.subscribeConfig(state => states.push(state));
    const next = { config: { ...config, vision: { enabled: false } }, settings: {}, env, workMode: 'quiet' };
    candidate({ config, settings: {}, env, workMode: 'direct', revision: 2 });
    await delay(800);
    assert.equal((await adapter.attach()).configRevision, 1, 'Repeated config must not stale a browser batch');
    candidate({ ...next, revision: 3 });
    await until(() => states.some(state => state.applying && state.blocked.includes('WCU_DESKTOP_SWITCHING')),
      'Direct adapter did not push the applying gate');
    await assert.rejects(adapter.request('vision', 'ok', {}, { ...ctx, requestId: 3 }), failCode('WCU_DESKTOP_SWITCHING'));
    candidate({ ...next, revision: 4 });
    await until(() => states.some(state => state.revision === 4 && !state.applying), 'Direct adapter did not push the committed revision');
    unsubscribeConfig();
    unsubscribe();
  } finally { await adapter.close(); }
}

async function registrationSecurity() {
  const key = await readFile(files.key);
  const startup = loadStartup({ argv: [], env });
  const projection = projectBrokerConfig({ config: startup.config, workMode: startup.workMode }, {
    key, identity, paths: { ...startup.paths, controlRoot }, explicitKeys: [],
  });
  for (const check of ['mac', 'token', 'expiry', 'frontend']) {
    const role = check === 'token' ? 'local-management' : 'frontend';
    const wire = rawBroker();
    const responses = [];
    const reader = createBrokerFrameReader({}, value => responses.push(value), error => { throw error; });
    wire.input.on('data', reader.push);
    const send = (type, rid, fields) => wire.output.write(encodeBrokerFrame({ v: 1, type, rid, ...fields }));
    try {
      send('hello', 'hello', { role, versions: [1], nonce: randomBytes(16).toString('hex') });
      const hello = await until(() => responses[0], 'Authentication hello missing');
      const peer = await Promise.race([wire.peer, delay(1000).then(() => assert.fail('IPC peer identity missing'))]);
      const { bg, nonce, proofExpiresAt } = hello;
      const registration = { frontendId: randomUUID(), connectionId: randomUUID(),
        pid: peer.pid, pidNs: peer.pidNs, processStarted: peer.processStarted, principal: 'local-user:' + identity.identityKey,
        transport: role === 'frontend' ? 'stdio-legacy' : 'local-control',
        fingerprint: projection.fingerprint, keyHashes: projection.keyHashes, explicitSharedKeys: [] };
      const expiresAt = proofExpiresAt;
      const mac = registrationMac(key, { ...registration, bg, identityKey: identity.identityKey, nonce, role, expiresAt });
      if (check === 'expiry') await delay(5100);
      send('register', 'register', {
        ...registration, bg, transportProof: { expiresAt, mac: check === 'mac' ? (mac[0] === '0' ? '1' : '0') + mac.slice(1) : mac },
        ...(check === 'token' && { managementToken: 'a'.repeat(43) }),
      });
      const answer = await until(() => responses[1], 'Registration did not reply');
      if (check !== 'frontend') {
        assert.equal(answer.error?.code, 'WCU_BROKER_SCOPE', check);
        continue;
      }
      assert.equal(answer.type, 'result', JSON.stringify(answer));
      send('shutdown', 'denied-shutdown', { bg, reason: 'user-request' });
      send('revokePrincipal', 'denied-revoke', { bg, principal: 'http-client:fixture', reason: 'revoked' });
      await until(() => responses.length >= 4, 'Management denial did not reply');
      assert.deepEqual(responses.slice(2).map(frame => frame.error?.code), ['WCU_BROKER_SCOPE', 'WCU_BROKER_SCOPE']);
    } finally { wire.close(); }
  }
}

async function fifo(fronts) {
  const [a, b, c, d] = fronts;
  const capacity = 8;
  const waves = 13;
  for (let wave = 0; wave < waves; wave++) {
    let holder = a;
    let lease = await acquire(a).promise;
    const queue = [];
    const order = [];
    for (let i = 0; i < capacity; i++) {
      const entry = [b, c, d][i % 3];
      const pending = acquire(entry);
      pending.promise.then(() => order.push(i)).catch(() => {});
      queue.push({ entry, pending });
      await until(async () => (await status(a)).queued === i + 1, 'FIFO ticket did not enter');
    }
    assert.equal(await acquire(b, {}, 'read', false).promise, null);
    await assert.rejects(acquire(b).promise, failCode('COMPUTER_USE_BUSY'));
    for (const [index, item] of queue.entries()) {
      await release(holder, lease.ticket);
      await until(() => order.length > index, 'Next FIFO lease did not dispatch');
      assert.equal(order[index], index, 'The oldest eligible ticket must dispatch first');
      lease = await item.pending.promise;
      holder = item.entry;
    }
    await release(holder, lease.ticket);
    assert.deepEqual(order, Array.from({ length: capacity }, (_, i) => i));
  }
  const hold = await acquire(a).promise;
  const pending = acquire(b);
  await until(async () => (await status(a)).queued === 1, 'Ticket to cancel did not enter');
  pending.cancel();
  await assert.rejects(pending.promise, failCode('COMPUTER_USE_CANCELLED'));
  await assert.rejects(acquire(b, { budget: 75 }).promise,
    error => ['WCU_BROKER_DEADLINE', 'COMPUTER_USE_DESKTOP_LOCK_TIMEOUT'].includes(error.code));
  await release(a, hold.ticket);
  await until(async () => !(await status(a)).busy && (await status(a)).queued === 0, 'Cancelled ticket leaked');
  return capacity * waves;
}

try {
  bootstrapConfigSource();
  await packagedBridge();
  await framing();
  const fronts = Array.from({ length: 4 }, () => start());
  const ready = await Promise.all(fronts.map(front => front.ready));
  identity = ready[0].identity;
  files = brokerFiles({ controlRoot }, identity);
  assert.equal(await readReady(), null, 'Frontend initialization must be lazy');
  assert.equal((await inspectBrokerVersion({ controlRoot }, process.env, identity)).state, 'inactive');
  assert.equal(new Set(fronts.map(front => front.pid)).size, 4);
  const { attachments, coldAttachMs, startupLaunches } = await attachFrontends(fronts);
  broker = await remember(attachments[0]);
  assert.equal(brokerVersionStatus(null), 'unknown');
  assert.equal(brokerVersionStatus('0.1.9', '0.1.10'), 'older');
  assert.equal(brokerVersionStatus('1.0.0', '0.1.10'), 'newer');
  assert.equal(brokerVersionStatus('0.1.0-beta', '0.1.0'), 'different');
  assert.equal(attachments[0].versionStatus, 'current');
  assert.equal(attachments[0].brokerVersion, brokerPackageVersion);
  assert.equal((await inspectBrokerVersion({ controlRoot }, process.env, identity)).versionStatus, 'current');
  assert.equal(broker.brokerGeneration, 1);
  assert.ok(attachments.every(info => info.brokerPid === broker.pid && info.brokerGeneration === 1));
  assert.ok(fronts.every(front => front.pid !== broker.pid));
  const parent = await electedFrontend(broker);
  const candidate = fronts.findIndex(front => front.pid === parent);
  assert.ok(candidate >= 0, 'The elected Broker must descend from one of the four cold frontends');
  [fronts[0], fronts[candidate]] = [fronts[candidate], fronts[0]];
  admin = start(['--management']);
  await admin.ready;
  assert.equal((await admin.call('diagnostics')).brokerPid, broker.pid);
  await Promise.all(fronts.map(front => front.call('watch')));
  phase = 'control, generation and domain contract';
  await controlPipe();
  await staleGeneration();
  await registrationSecurity();
  await domainContract();
  if (windows && wslNode) {
    phase = 'WSL interop';
    const fixturePath = fileURLToPath(new URL('./wsl-frontend.mjs', import.meta.url));
    const wslPath = async value => (await run('wsl.exe', ['--exec', 'wslpath', '-u', value], { timeout: 8000 })).stdout.trim();
    const [script, mappedRoot, cache] = await Promise.all([fixturePath, root, resolveDataPaths(env).nativeCacheDir].map(wslPath));
    const result = await run('wsl.exe', ['--exec', wslNode, script, mappedRoot, String(broker.pid), '1', cache, fixture], { timeout: 15000 });
    console.log(result.stdout.trim());
  }

  const conflict = start([], { WCU_BROKER_FIXTURE_CONFLICT: '1', WCU_PRIVACY_DISCOVERY: 'anonymous',
    WCU_SETTINGS_JSON: JSON.stringify({ privacy: { discovery: 'anonymous' } }) });
  await conflict.ready;
  await assert.rejects(conflict.call('attach'), error => error.code === 'WCU_BROKER_CONFIG_CONFLICT' &&
    error.details.differingKeys.includes('privacy.discovery'));
  await conflict.close();
  const foreign = start([], { WCU_BROKER_FIXTURE_ROOT: path.join(root, 'other-directory') });
  await foreign.ready;
  await assert.rejects(foreign.call('attach'), error => error.code === 'WCU_BROKER_CONFIG_CONFLICT' &&
    error.details.differingKeys.includes('controlRoot') && error.message.includes('WCU_DATA_DIR'));
  const oldDirectory = brokerFiles({ controlRoot: path.join(root, 'other-directory', 'control') }, identity);
  await mkdir(oldDirectory.root, { recursive: true });
  await writeFile(oldDirectory.key, randomBytes(32), { mode: 0o600 });
  await assert.rejects(foreign.call('attach'), error => error.code === 'WCU_BROKER_CONFIG_CONFLICT' &&
    error.details.differingKeys.includes('controlRoot') && error.message.includes('WCU_DATA_DIR'));
  await foreign.close();
  const direct = start(['--direct']);
  await direct.ready;
  assert.deepEqual(await direct.call('attach'), { brokerPid: null, brokerGeneration: 1, configRevision: 1 });
  assert.deepEqual(await status(direct), { busy: false, queued: 0, writeGeneration: 0 });
  assert.deepEqual(await direct.call('activity:publish', activity(1)), { accepted: true, seq: 1 });
  await direct.close();

  phase = 'activity and StopBus';
  assert.deepEqual(await fronts[0].call('activity:publish', activity(1)), { accepted: true, seq: 1 });
  assert.deepEqual(await fronts[0].call('activity:publish', activity(1)), { accepted: false, seq: 1 });
  // A wait uses the default scope even when adjacent actions use a named browser.
  assert.deepEqual(await fronts[0].call('activity:publish', activity(1), { scope: 'web' }), { accepted: true, seq: 1 });
  assert.deepEqual(await fronts[0].call('activity:clear', { turnId: '1' }, { scope: 'web' }), { cleared: true });
  assert.deepEqual(await fronts[0].call('activity:publish', activity(1)), { accepted: false, seq: 1 });
  assert.deepEqual(await fronts[1].call('activity:clear', { turnId: '1' }), { cleared: false });
  if (windows) {
    const desktop = createDesktopArbiter({ controlRoot, fixture, env });
    try {
      await desktop.recoverBeforeReady();
      const send = desktop.native.send.bind(desktop.native);
      let tries = 0;
      desktop.native.send = async (action, ...args) => {
        if (action === 'recover_before_ready' && ++tries === 1) throw new Error('COMPUTER_USE_CLIPBOARD_CLEANUP_PENDING');
        return send(action, ...args);
      };
      await desktop.recoverBeforeReady();
      assert.equal(tries, 2);
      desktop.native.send = async () => { throw new Error('unrelated fixture failure'); };
      await assert.rejects(desktop.recoverBeforeReady(), /unrelated fixture failure/);
    } finally { await desktop.close(); }
    const stop = new StopLedger({ controlRoot, fixture, env });
    try {
      const next = await stop.publish('fixture-stop');
      await until(() => fronts.every(front => front.events.some(event => event.event === 'stop' &&
        event.value.stopGeneration === next.stopGeneration && event.value.latched)), 'StopBus did not fan out');
      await assert.rejects(status(fronts[0]), failCode('COMPUTER_USE_STOPPED_BY_USER'));
      assert.deepEqual(await fronts[0].call('activity:publish', activity(2, 'stopped')), { accepted: true, seq: 2 });
      await stop.resume(next.stopGeneration, { trustedTurn: true });
      await until(() => fronts.every(front => front.events.some(event => event.event === 'stop' &&
        event.value.stopGeneration === next.stopGeneration && !event.value.latched)), 'StopBus did not resume');
    } finally { await stop.close(); }
  }
  phase = 'FIFO';
  const fifoTickets = await fifo(fronts);

  phase = 'hot config and frontend crash';
  await writeFile(configFile, JSON.stringify({ desktopTarget: 'direct', privacy: { discovery: 'anonymous' } }));
  await until(() => fronts.every(front => front.events.some(event => event.event === 'config' &&
    event.value.revision === 2 && event.value.sharedConfig.privacy.discovery === 'anonymous')), 'Hot config did not commit');
  const lease = await acquire(fronts[0]).promise;
  assert.deepEqual(await release(fronts[1], lease.ticket), { released: false });
  await fronts[0].kill();
  const fromNext = await acquire(fronts[1]).promise;
  assert.notEqual(lease.ticket, fromNext.ticket);
  assert.equal((await fronts[2].call('diagnostics')).brokerPid, broker.pid);
  const unknown = acquire(fronts[2], {}, 'write').promise;
  await until(async () => (await status(fronts[1])).queued === 1, 'Write did not reach Broker');
  phase = 'Broker crash and reconnect';
  await killBroker(broker);
  await assert.rejects(unknown, error => error.code === 'WCU_BROKER_DISCONNECTED' &&
    error.dispatch === 'unknown' && error.retryable === false);
  const next = await fronts[1].call('attach');
  assert.equal(next.brokerGeneration, 2);
  broker = await remember(next, broker);
  for (const front of fronts.slice(1)) await front.call('watch');
  assert.equal((await status(fronts[1])).queued, 0);
  assert.equal((await status(fronts[1])).busy, false);

  if (full) {
    phase = '60 second churn';
    const loopUntil = performance.now() + 60000;
    let cycles = 0;
    while (performance.now() < loopUntil) {
      const transient = start();
      await transient.ready;
      assert.equal((await transient.call('attach')).brokerPid, broker.pid);
      await transient.call('watch');
      const holder = fronts[1];
      const held = await acquire(holder).promise;
      const waiting = acquire(transient);
      await until(async () => (await status(holder)).queued === 1, 'Transient ticket did not queue');
      if (++cycles % 3 === 0) await transient.kill();
      else {
        waiting.cancel();
        await assert.rejects(waiting.promise, failCode('COMPUTER_USE_CANCELLED'));
        await transient.close();
      }
      await release(holder, held.ticket);
      await until(async () => !(await status(holder)).busy && (await status(holder)).queued === 0, 'Transient ticket leaked');
      if (cycles % 12 === 0) {
        await killBroker(broker);
        const resumed = await holder.call('attach');
        assert.equal(resumed.brokerGeneration, broker.brokerGeneration + 1);
        broker = await remember(resumed, broker);
        await holder.call('watch');
      }
    }
    assert.ok(cycles >= 12);
    // Drive expiry of a transferred lease without a frontend or helper release.
    await acquire(fronts[1], { budget: 250 }).promise;
    await until(async () => !(await status(fronts[1])).busy, 'Expired lease leaked');
    console.log('Leak churn >60s, cycles=' + cycles + ', Broker processes=' + pids.size);
  }
  phase = 'idle upgrade';
  // Stage a second distribution, leaving the running package and user files alone.
  const newer = path.join(root, 'updated');
  for (const file of ['mcp', 'scripts', 'client', 'test/m2/broker']) {
    await cp(fileURLToPath(new URL('../../../' + file, import.meta.url)), path.join(newer, file), { recursive: true });
  }
  const manifest = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
  await writeFile(path.join(newer, 'package.json'), JSON.stringify({ ...manifest, version: '99.0.0' }));
  const updated = await import(pathToFileURL(path.join(newer, 'test/m2/broker/frontend-fixture.mjs')));
  const updatedFrontend = () => {
    const front = updated.startFrontend(env);
    children.add(front);
    front.exited.then(() => children.delete(front));
    return front;
  };
  const during = updatedFrontend();
  await during.ready;
  const old = await during.call('attach');
  assert.equal(old.versionStatus, 'older');
  assert.equal(old.brokerPid, broker.pid);
  assert.ok((await during.call('diagnostics')).versionNotice);
  assert.equal((await fronts[1].call('diagnostics')).brokerPid, broker.pid);
  await during.close();
  await Promise.all(fronts.slice(1).map(front => front.close()));
  await admin.close();
  const after = updatedFrontend();
  await after.ready;
  const upgraded = await after.call('attach');
  assert.equal(upgraded.brokerVersion, '99.0.0');
  assert.equal(upgraded.versionStatus, 'current');
  broker = await remember(upgraded, broker);
  await after.close();
  phase = 'shutdown';
  admin = start(['--management']);
  await admin.ready;
  assert.deepEqual(await admin.call('shutdown'), { closed: true });
  await until(async () => (await state(broker)).state === 'dead' && !await readReady(), 'Broker did not shut down cleanly');
  assert.deepEqual(await readdir(files.instance), ['broker-generation.json']);
  if (!windows) {
    assert.deepEqual(await readdir(unixBrokerPaths(identity).root), []);
  } else {
    phase = 'launch recovery';
    await launchRecovery();
    await until(async () => (await processSnapshot()).length === 0,
      'A fixture-owned Windows IPC or native child remained after shutdown');
    await assert.rejects(run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', bridgePath, '-Action', 'connect', '-Kind', 'broker', '-IdentityKey', identity.identityKey, '-ConnectMs', '80'],
    { env, timeout: 5000, windowsHide: true }), error => error.code === 20 && error.stderr.includes('WCU_IPC_WAITING'));
  }
  for (const descriptor of pids.values()) assert.equal((await state(descriptor)).state, 'dead');
  console.log(JSON.stringify({ gateId: full ? 'M2-LEAK-60S' : 'M2-BROKER-4', platform: process.platform,
    brokerProcesses: pids.size, frontends: 4, coldAttachMs, startupLaunches, fifoTickets, elapsedMs: Math.round(performance.now() - started), passed: true }));
} catch (error) {
  throw new Error('Broker fixture failed during ' + phase, { cause: error });
} finally {
  if (broker && (await state(broker)).state === 'alive') {
    try {
      if (!admin) { admin = start(['--management']); await admin.ready; }
      await admin.call('shutdown');
    } catch { await killBroker(broker); }
  }
  await Promise.allSettled([...children].map(front => front.kill()));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
