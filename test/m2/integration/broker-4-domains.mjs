import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { McpTestClient } from '../../mcp-test-client.mjs';
import { listControlInstances, resolveControlTransport, sendControlCommand } from '../../../mcp/control-channel.mjs';
import { connectMockMv3Extension } from '../browser/helpers.mjs';
import { createStubPythonSite, makeSyntheticPng } from '../vision/fixture.mjs';
import { brokerFixture } from './broker-fixture.mjs';
import { assertSharedBrokerIdentity } from './broker-pid-framework.mjs';
import { REPO_ROOT } from './gate-lib.mjs';
import { buildZeroInjectionEnv } from './prod-entry-framework.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-shared-domains-'));
const setup = path.join(root, 'config.json');
const site = path.join(root, 'models');
const traceFile = path.join(root, 'vision-trace.ndjson');
const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\wcu-m2-domains-' + randomBytes(12).toString('hex')
  : path.join(root, 'extension.sock');
const secret = randomBytes(32);
const secretFile = path.join(root, 'extension-secret');
const clientProcesses = [];
const stdioClients = [];
let extension, broker, failure;
// A Windows supervisor can still be closing inherited streams when its
// frontend exits. Launch from a stable directory so its cwd cannot lock the
// disposable data root. Config, pipe and model paths below are all absolute.
const cwd = REPO_ROOT;
try {
  await createStubPythonSite(site);
  await writeFile(secretFile, secret);
  await writeFile(setup, JSON.stringify({
    computerUseEnabled: false,
    browser: { enabled: true, extension: true, attachUser: false, visible: false },
    vision: { enabled: true, python: process.env.PYTHON || 'python', device: 'cpu' },
  }));
  const env = buildZeroInjectionEnv(root, {
    WCU_CONFIG_FILE: setup, WCU_BROKER_MODE: 'auto', WCU_BROWSER_LANE: 'on',
    WCU_BROWSER_EXTENSION_PIPE: pipe, WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
    PYTHONPATH: site, WCU_VISION_TRACE_FILE: traceFile, WCU_VISION_DEVICE: 'cpu',
  });
  broker = await brokerFixture(env, root);
  const fronts = Array.from({ length: 4 }, () => {
    const child = fork(path.join(REPO_ROOT, 'test/m2/broker/frontend.mjs'), [], { env, cwd, silent: true });
    const closed = once(child, 'close');
    clientProcesses.push({ child, closed });
    child.stdout.resume();
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const ready = once(child, 'message', { signal: AbortSignal.timeout(20000) });
    const pending = new Map();
    let sequence = 0;
    child.on('message', ({ id, value, error }) => {
      const request = pending.get(id);
      if (error) request?.reject(Object.assign(new Error(error.message), error));
      else request?.resolve(value);
    });
    void closed.then(() => {
      for (const request of pending.values()) request.reject(new Error('Broker frontend closed: ' + stderr));
    });
    return { child, closed, ready, async call(method, payload = {}) {
      const [hello] = await ready;
      assert.equal(hello.ready, true);
      const id = ++sequence;
      const request = Promise.withResolvers();
      pending.set(id, request);
      const timeout = setTimeout(() => request.reject(new Error(method + ' timed out: ' + stderr)), 25000);
      try {
        child.send({ id, method, payload, budget: 20000 });
        return await request.promise;
      } finally { clearTimeout(timeout); pending.delete(id); }
    } };
  });
  const attached = await Promise.all(fronts.map(front => front.call('attach')));
  const identity = assertSharedBrokerIdentity(attached, { expectedFrontendCount: 4 });
  await Promise.all(fronts.map(front => front.call('watch')));
  const warm = await fronts[0].call('browser:health');
  assert.equal(warm.mv3ListenerCount, 1);
  extension = connectMockMv3Extension({ pipe, secret, initialTabs: [
    { targetId: 'shared-mv3', title: 'Offline shared connector', url: 'https://fixture.example.test/' },
  ] });
  let timer;
  try {
    await Promise.race([extension.connected, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('MV3 fixture did not complete its handshake')), 15000);
    })]);
  } finally { clearTimeout(timer); }
  const extensionDeadline = performance.now() + 5000;
  for (;;) {
    const health = await fronts[0].call('browser:health');
    if (health.connectedBrowserCount === 1) break;
    assert.ok(performance.now() < extensionDeadline, 'Broker did not register the authenticated MV3 profile');
    await delay(25);
  }
  for (let index = 0; index < 4; index++) {
    stdioClients.push(new McpTestClient(process.execPath, [path.join(REPO_ROOT, 'mcp/server.mjs')], { env, cwd }));
  }
  const control = { env, controlRoot: broker.startup.paths.controlRoot, ...await resolveControlTransport({ env }) };
  const verifyStdioDomains = async clients => {
    const health = await Promise.all(clients.map(client => client.call('windows_computer_use_health', {})));
    for (const result of health) {
      assert.equal(result.isError, undefined, result.content[0].text);
      const { browserLane } = JSON.parse(result.content[0].text);
      assert.equal(browserLane.mv3ListenerCount, 1);
      assert.equal(browserLane.connectedBrowserCount, 1);
    }
    const end = performance.now() + 10000;
    let instances;
    do {
      const available = await listControlInstances({ ...control, pruneDead: false });
      instances = clients.map(client => available.find(instance => instance.instanceId.startsWith(`wcu-${client.child.pid}-`)));
      if (instances.every(Boolean)) break;
      await delay(50);
    } while (performance.now() < end);
    const diagnostics = await Promise.all(instances.map(instance => {
      assert.ok(instance, 'real stdio control descriptor missing');
      return sendControlCommand({ ...control, instanceId: instance.instanceId, action: 'diagnostics.broker' });
    }));
    const shared = assertSharedBrokerIdentity(diagnostics.map(item => item.result), { expectedFrontendCount: clients.length });
    assert.equal(shared.sharedBrokerPid, identity.sharedBrokerPid);
    assert.equal(shared.brokerGeneration, identity.brokerGeneration);
  };
  await Promise.all(stdioClients.map(client => client.init(15000)));
  await verifyStdioDomains(stdioClients);

  let requestIndex = 0;
  const parse = () => ({ backendKey: 'local-windows',
    image: { kind: 'base64', data: makeSyntheticPng(60, 40, 15 + 17 * requestIndex++).toString('base64') },
    bounds: { x: 0, y: 0, width: 60, height: 40 }, imageScale: 1, knownControls: [], words: [], mode: 'explicit' });
  async function check(front) {
    const [vision, browser] = await Promise.all([front.call('vision:parse', parse()), front.call('browser:health')]);
    assert.equal(vision.device, 'cpu');
    assert.equal(vision.parserGeneration, 1);
    assert.equal(vision.controls[0]?.name, 'Search');
    assert.equal(browser.mv3ListenerCount, 1);
    assert.equal(browser.connectedBrowserCount, 1);
  }
  await Promise.all(fronts.map(check));
  fronts[0].child.kill('SIGKILL');
  await fronts[0].closed;
  const exited = once(stdioClients[0].child, 'close');
  stdioClients[0].child.kill('SIGKILL');
  await exited;
  await verifyStdioDomains(stdioClients.slice(1));
  await delay(100);
  const survivors = await Promise.all(fronts.slice(1).map(front => front.call('attach')));
  assert.ok(survivors.every(front => front.brokerPid === identity.sharedBrokerPid && front.brokerGeneration === identity.brokerGeneration));
  await Promise.all(fronts.slice(1).map(check));
  const trace = (await readFile(traceFile, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
  const spawns = trace.filter(line => line.event === 'spawn');
  const detects = trace.filter(line => line.event === 'detect');
  assert.equal(spawns.length, 1);
  assert.equal(detects.length, 7);
  assert.ok(detects.every(line => line.pid === spawns[0].pid));
  await Promise.all(fronts.slice(1).map(front => front.call('close')));
  console.log(JSON.stringify({ passed: true, ...identity, frontends: 4, survivors: 3, mv3Listeners: 1,
    productionStdioFrontends: stdioClients.length, parserProcesses: spawns.length, parses: detects.length }));
} catch (error) {
  failure = error;
} finally {
  extension?.close();
  for (const { child } of clientProcesses) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  await Promise.allSettled(clientProcesses.map(({ closed }) => closed));
  const closed = await Promise.allSettled(stdioClients.map(client => client.closeAsync(6000)));
  const errors = closed.filter(item => item.status === 'rejected').map(item => item.reason);
  try { await broker?.shutdown(); }
  catch (error) { errors.push(error); }
  if (!errors.length) {
    try { await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 140 }); }
    catch (error) { errors.push(error); }
  }
  if (failure) errors.unshift(failure);
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Shared Broker test and cleanup failed');
}
