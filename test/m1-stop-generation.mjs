import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { StopLedger, STOPPED } from '../mcp/stop-ledger.mjs';
import { DesktopArbiter } from '../mcp/desktop-arbiter.mjs';
import { toolError } from '../mcp/tool-executor.mjs';
import { loadStartup } from '../mcp/config.mjs';
import { createProductionDomainAdapter } from '../mcp/server.mjs';
import { cleanTestEnv } from './e2e/concurrency-harness.mjs';

const started = performance.now();
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-stop-fixture-'));
const fixture = randomBytes(16).toString('hex');
process.env.NODE_ENV = 'test';
const ledgers = [];
function observer(id = fixture) {
  const ledger = new StopLedger({ controlRoot: root, fixture: id });
  ledgers.push(ledger);
  return ledger;
}
function nextState(ledger, matches) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error('Native stop notification timed out'));
    }, 2000);
    const off = ledger.subscribe((state, error) => {
      if (!error && !matches(state)) return;
      clearTimeout(timer);
      off();
      if (error) reject(error);
      else resolve(performance.now());
    });
  });
}

async function verifyResumedDirectLease(ledger, stopGeneration) {
  // With the Broker disabled, the native session can live outside WCU_DATA_DIR.
  // No input or worker dispatch is needed to prove that both use one generation.
  const env = cleanTestEnv(process.env, { WCU_DATA_DIR: path.join(root, 'domains'), WCU_TEST_DIRECT_ADAPTER: '1',
    WCU_TEST_NATIVE_FIXTURE: fixture, WCU_TEST_STOP_GROUP: 'wcu-test-' + fixture,
    WCU_BROWSER_ENABLED: '1', WCU_BROWSER_EXTENSION_SETUP: '0' });
  const startup = loadStartup({ argv: [], env });
  assert.equal(startup.config.concurrency.brokerMode, undefined);
  assert.notEqual(path.resolve(startup.paths.controlRoot), path.resolve(root));
  const desktop = new DesktopArbiter({ controlRoot: root, fixture, stopLedger: ledger });
  const transportInfo = { principal: 'local-user:fixture', connectionId: 'resumed', transport: 'stdio-legacy' };
  let adapter;
  try {
    adapter = await createProductionDomainAdapter({
      startup: { ...startup, desktopArbiter: desktop }, identity: { platform: 'win32', identityKey: 'fixture' },
      env, transportInfo,
    });
    const { snapshot, unsubscribe } = await adapter.subscribeStop(() => {});
    unsubscribe();
    assert.equal(snapshot.stopGeneration, stopGeneration);
    assert.equal(snapshot.latched, false);
    const ctx = { ...transportInfo, browserSession: 'browser', requestId: 'probe', turnId: null,
      trustedTurn: false, configRevision: 1, stopGeneration, deadlineMonoMs: performance.now() + 15000,
      signal: new AbortController().signal };
    const lease = await adapter.request('desktop', 'lease.acquire', { target: 'current', mode: 'read', wait: true }, ctx);
    assert.ok(lease.ticket);
    await adapter.request('desktop', 'lease.release', { ticket: lease.ticket }, ctx);
    await adapter.close();
    assert.equal((await desktop.queryBusy()).busy, false);
    assert.equal((await ledger.read()).latched, false);
  } finally {
    await adapter?.close();
    await desktop.close();
  }
}

function nextStop(ledger, after) {
  return nextState(ledger, state => state?.latched && state.stopGeneration > after);
}

try {
  const [a, b, c, d] = [observer(), observer(), observer(), observer()];
  const isolated = observer(randomBytes(16).toString('hex'));
  await Promise.all(ledgers.map(ledger => ledger.start()));
  const tick = Date.now();
  await a.request('publish', { now: tick });
  assert.equal(a.snapshot.stopGeneration, 1);
  await assert.rejects(b.admit('first-call'), { message: STOPPED });
  assert.equal((await c.request('admit', { now: tick + 29999 })).accepted, false);
  const report = JSON.parse(await readFile(path.join(a.native.root, 'stop-ledger.json'), 'utf8'));
  assert.equal(report.reportedBy, 'first-call');

  assert.equal((await c.request('admit', { now: tick + 30000 })).accepted, true);
  assert.equal((await a.read()).latched, false);
  assert.equal((await a.read()).resumeGeneration, 1);

  const legacyObserved = nextStop(d, 1);
  await b.request('legacy_publish');
  await legacyObserved;
  assert.equal((await c.read()).stopGeneration, 2);
  assert.equal((await c.resume(1)).accepted, false);
  assert.equal((await c.resume(2, { trustedTurn: true, latch: true })).accepted, false);
  const hardened = nextState(d, state => state?.stopGeneration === 2 && state.explicitOnly);
  assert.equal((await c.request('admit', { latch: true, now: tick + 60000 })).accepted, false);
  assert.equal((await c.request('admit', { latch: true, now: tick + 61000 })).accepted, false);
  await hardened;
  const resumed = nextState(d, state => state?.stopGeneration === 2 && !state.latched);
  assert.equal((await c.resume(2)).accepted, true);
  await resumed;
  assert.equal((await isolated.read()).stopGeneration, 0);

  const times = [];
  for (let i = 0; i < 30; i++) {
    const generation = (await a.read()).stopGeneration;
    const peers = [b, c, d].map(peer => nextStop(peer, generation));
    const start = performance.now();
    await a.publish('fixture');
    const received = await Promise.all(peers);
    times.push(Math.max(...received) - start);
    assert.equal((await c.resume(generation + 1, { trustedTurn: true })).accepted, true);
  }
  const p95 = times.sort((x, y) => x - y)[Math.ceil(times.length * 0.95) - 1];
  assert(p95 <= 150, `Native stop notifications took ${p95.toFixed(1)} ms p95`);

  // Consecutive stops must notify even when the manual-reset event
  // remains signaled. Do not issue any read from the observing peer.
  for (let i = 0; i < 2; i++) {
    const event = nextStop(d, a.snapshot.stopGeneration);
    await a.request('mark', { latch: true });
    await event;
    assert.equal(d.snapshot.stopGeneration, a.snapshot.stopGeneration);
  }
  const persisted = await a.read();
  assert.equal(persisted.explicitOnly, true);
  assert.match(STOPPED, /wait for the user/);
  assert.doesNotMatch(STOPPED, /resumes automatically/);
  assert.equal(toolError(new Error('COMPUTER_USE_STOPPED_BY_USER')).content[0].text, STOPPED);
  assert.equal(toolError(new Error('COMPUTER_USE_CANCELLED')).content[0].text, 'COMPUTER_USE_CANCELLED');
  await Promise.all([a, b, c, d].map(ledger => ledger.close()));
  const restarted = observer();
  assert.deepEqual(await restarted.start(), persisted);
  await assert.rejects(restarted.check(persisted.stopGeneration - 1), { message: STOPPED });
  assert.equal((await restarted.request('admit', { now:Date.now() + 60000 })).accepted,false);
  assert.equal((await restarted.resume(persisted.stopGeneration,{trustedTurn:true})).accepted,false);
  assert.equal((await restarted.resume(persisted.stopGeneration)).accepted, true);
  assert.equal((await restarted.check(persisted.stopGeneration)).latched, false);
  await verifyResumedDirectLease(restarted, persisted.stopGeneration);
  console.log(JSON.stringify({
    passed: true, fixtureMatrix: ['C-151', 'C-152', 'C-153', 'C-154', 'C-156'],
    node: process.version, environment: `${os.platform()} ${os.release()}`,
    durationMs: Math.round(performance.now() - started),
    stopNotificationP95Ms: Number(p95.toFixed(1)), samples: times.length,
    nativeObservers: 4, legacyCounter: true, persistedAfterRecreation: true, resumedDirectLease: true,
  }));
} finally {
  await Promise.all(ledgers.map(ledger => ledger.close()));
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
