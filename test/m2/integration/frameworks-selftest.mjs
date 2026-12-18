// Self-test for M2 Batch 1 Workflow G infrastructure:
//   1. Suite tier partition (4 split-out Win32 suites strictly excluded from zero-desktop)
//   2. Package slot registry and B-5 check
//   3. Same-brokerPid assertion framework (real child processes, hard-kill survival, divergent PID rejection)
//   4. 60s offline leak soak framework (real child processes, clean pass & injected leak rejection)
//   5. Zero-injection production entry framework (clean env & forbidden hook/node_modules rejection)
// Zero real desktop mouse/keyboard/foreground/clipboard/window/hook operations.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import {
  auditExtensionIdentity,
  runPackAudit,
} from '../../../scripts/check-build.mjs';
import {
  MODERN_HTTP_SUITE,
  modernHttpOutcome,
  SPLIT_FROM_ZERO_DESKTOP_TO_WIN32_NATIVE,
  WIN32_NATIVE_SUITES,
  ZERO_DESKTOP_SAFE_SUITES,
} from './suite-tiers.mjs';
import {
  assertLazyAttachBeforeDomainCall,
  assertOffModeIsomorphism,
  assertSharedBrokerIdentity,
  assertSurvivesFrontendHardKill,
} from './broker-pid-framework.mjs';
import {
  assertZeroLeaks,
  captureLeakSnapshot,
  runOfflineLeakSoak,
} from './leak-60s-framework.mjs';
import {
  assertTarballZeroNodeModules,
  assertZeroInjectionEnv,
  buildZeroInjectionEnv,
} from './prod-entry-framework.mjs';
import { goldenVerdict } from '../../measure-tool-context.mjs';
import { assertBrokerProcess } from '../broker/process-identity.mjs';
import { REPO_ROOT, runSubprocess, tryParseJson } from './gate-lib.mjs';

const startedAt = performance.now();
const tmp = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-g-selftest-'));

try {
  // -------------------------------------------------------------------------
  // 1. Suite tier partition & opt-in enforcement
  // -------------------------------------------------------------------------
  const listRes = runSubprocess(process.execPath, ['test/run-tests.mjs', '--list-tiers'], { cwd: REPO_ROOT });
  assert.equal(listRes.ok, true, listRes.stderr || listRes.stdout);
  const tiersJson = tryParseJson(listRes.stdout);
  assert.equal(tiersJson.valid, true, 'Suite tier partition must be valid');

  const skippedSdk = JSON.stringify({ suite: MODERN_HTTP_SUITE, status: 'SKIP',
    checks: [{ passed: true }, { status: 'SKIP', reason: 'SDK missing' }] });
  assert.equal(modernHttpOutcome(skippedSdk).status, 'SKIP');
  assert.equal(modernHttpOutcome(skippedSdk).skipReason, 'SDK missing');
  assert.equal(modernHttpOutcome(skippedSdk, true).status, 'FAIL');
  const fullSdk = { suite: MODERN_HTTP_SUITE, status: 'PASS', sdkVersion: '2.5.0',
    checks: [{ name: 'modern-http-2026-07-28-lifecycle-and-isolation', passed: true }] };
  assert.equal(modernHttpOutcome(JSON.stringify(fullSdk), true).status, 'PASS');
  for (const invalid of [{ sdkVersion: '0.0.0' }, { suite: 'another' }, { checks: [] },
    { checks: [{ name: 'modern-http-missing-sdk-diagnostic', passed: true }] },
    { checks: [...fullSdk.checks, { status: 'SKIP' }] }, { checks: [...fullSdk.checks, { passed: false }] },
    { status: 'FAIL' }]) {
    assert.equal(modernHttpOutcome(JSON.stringify({ ...fullSdk, ...invalid })).status, 'FAIL');
  }
  assert.equal(modernHttpOutcome('missing report').status, 'FAIL');
  assert.deepEqual(goldenVerdict(true, false, true), {
    schemaWithinBudget: true, latencyWithinBudget: false, enforceLatency: true, passed: false,
  });
  assert.equal(goldenVerdict(true, false, false).passed, true);
  assert.equal(goldenVerdict(false, true, false).passed, false);
  assert.equal(goldenVerdict(true, true, true).passed, true);

  const zeroSet = new Set(ZERO_DESKTOP_SAFE_SUITES);
  const win32Set = new Set(WIN32_NATIVE_SUITES);
  for (const moved of SPLIT_FROM_ZERO_DESKTOP_TO_WIN32_NATIVE) {
    assert.equal(zeroSet.has(moved.name), false, `${moved.name} must NOT remain in zero-desktop safe tier`);
    assert.equal(win32Set.has(moved.name), true, `${moved.name} must be listed in win32-native tier`);
  }
  assert.deepEqual(SPLIT_FROM_ZERO_DESKTOP_TO_WIN32_NATIVE.map(suite => suite.name), [
    'native-host-guard', 'activity-unicode', 'activity-series', 'security-regressions',
  ]);

  const envWithoutLive = { ...process.env };
  delete envWithoutLive.WCU_RUN_LIVE_DESKTOP;
  const blockedNative = runSubprocess(
    process.execPath,
    ['test/run-tests.mjs', '--tier=win32-native'],
    { cwd: REPO_ROOT, env: envWithoutLive },
  );
  assert.equal(blockedNative.ok, false, 'win32-native tier must refuse to run without WCU_RUN_LIVE_DESKTOP=1');
  assert.match(blockedNative.stderr, /WCU_RUN_LIVE_DESKTOP=1/);

  // -------------------------------------------------------------------------
  // 2. Package contents and B-5 probe
  // -------------------------------------------------------------------------
  const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.wcuPackaging.fileSlots), ['A', 'B', 'D1', 'D2', 'E', 'F']);
  const extId = await auditExtensionIdentity(REPO_ROOT);
  if (!extId.switched) {
    await assert.rejects(
      runPackAudit({ root: REPO_ROOT, requireB5Identity: true }),
      /Extension B-5 brand\/identity audit failed/,
      '--require-b5-identity must fail until Stream B switches extension identity',
    );
  }

  // -------------------------------------------------------------------------
  // 3. Same-brokerPid assertion framework (with 4 real child processes)
  // -------------------------------------------------------------------------
  assertLazyAttachBeforeDomainCall([
    { brokerPid: null, attached: false },
    { brokerPid: null, attached: false },
  ]);
  assert.throws(
    () => assertLazyAttachBeforeDomainCall([{ brokerPid: 1234, attached: true }]),
    /must not spawn\/attach Broker before first domain call/,
  );

  const sharedBrokerPid = process.pid;
  const sharedMeta = {
    brokerPid: sharedBrokerPid,
    brokerGeneration: 1,
    processStarted: '2026-12-11T00:00:00.000Z',
    pidNs: process.platform === 'win32' ? 'win:test-boot' : 'linux:test-boot:1',
    domains: { mv3ListenerCount: 1, personalCdpOwnerCount: 1, visionQueuesByBackend: { host: 1 } },
  };
  assert.throws(
    () =>
      assertSharedBrokerIdentity(
        [sharedMeta, { ...sharedMeta, brokerPid: sharedBrokerPid + 1 }, sharedMeta, sharedMeta],
        { expectedFrontendCount: 4 },
      ),
    /must converge on one brokerPid/,
  );
  assert.throws(
    () =>
      assertSharedBrokerIdentity(
        [{ ...sharedMeta, domains: { mv3ListenerCount: 2 } }, sharedMeta, sharedMeta, sharedMeta],
        { expectedFrontendCount: 4 },
      ),
    /mv3ListenerCount=2/,
  );

  // Model a recycled PID. A stale process, an incorrect generation, and
  // a disagreement between the client and OS must each fail independently.
  const before = { pid: sharedBrokerPid, processStarted: '100', pidNs: sharedMeta.pidNs, brokerGeneration: 1 };
  const after = { ...before, brokerGeneration: 2, processStarted: '200' };
  const report = { ...sharedMeta, brokerGeneration: 2, processStarted: '200' };
  const alive = { state: 'alive', pidNs: after.pidNs, processStarted: '200' };
  assertBrokerProcess(report, after, alive, before);
  assert.throws(() => assertBrokerProcess(report, after, alive, { ...before, processStarted: '200' }), /identity/);
  assert.throws(() => assertBrokerProcess(report, after, alive, { ...before, brokerGeneration: 2 }));
  assert.throws(() => assertBrokerProcess(report, after, { ...alive, processStarted: '100' }, before));
  assert.throws(() => assertBrokerProcess({ ...report, pidNs: 'other' }, after, alive, before));
  assert.throws(() => assertBrokerProcess(report, after, { ...alive, state: 'dead' }, before));

  const dummyFrontends = [];
  try {
    for (let i = 0; i < 4; i++) {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      dummyFrontends.push({ id: `fe-${i}`, child });
    }
    const killResult = await assertSurvivesFrontendHardKill({
      frontends: dummyFrontends,
      killIndex: 0,
      settleMs: 50,
      async queryStatus(fe) {
        assert.equal(fe.child.exitCode, null, `Surviving frontend ${fe.id} unexpectedly exited`);
        return sharedMeta;
      },
    });
    assert.equal(killResult.survivorCount, 3);
    assert.equal(killResult.sharedBrokerPid, sharedBrokerPid);
  } finally {
    for (const fe of dummyFrontends) {
      if (fe.child.exitCode === null && fe.child.signalCode === null) {
        fe.child.kill('SIGKILL');
      }
    }
  }
  assertOffModeIsomorphism({
    offProbe: { brokerPid: null, toolResultOk: true },
    brokerProbe: { brokerPid: sharedBrokerPid, toolResultOk: true },
  });

  // -------------------------------------------------------------------------
  // 4. 60s offline leak soak framework (fast soak + injected leak rejection)
  // -------------------------------------------------------------------------
  const soakControl = path.join(tmp, 'soak-control');
  const soakData = path.join(tmp, 'soak-data');
  await mkdir(soakControl, { recursive: true });
  await mkdir(soakData, { recursive: true });

  const spawnedChildren = [];
  const soakReport = await runOfflineLeakSoak({
    durationMs: 350,
    sweepWindowMs: 2000,
    sweepPollMs: 50,
    minSweepChecks: 2,
    controlDir: soakControl,
    dataDir: soakData,
    async runCycle({ cycleIndex, trackChild }) {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 10000)'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      trackChild(child);
      spawnedChildren.push(child);
      const tokenPath = path.join(soakControl, `cycle-${cycleIndex}.token`);
      await writeFile(tokenPath, 'temp', 'utf8');
      await delay(30);
      child.kill('SIGKILL');
      await new Promise((resolve) => child.once('exit', resolve));
      await rm(tokenPath, { force: true });
      return { hardKills: 1, cancellations: 1 };
    },
    async shutdown() {
      for (const child of spawnedChildren) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    },
    async queryActiveState() {
      return { activeSessions: 0 };
    },
  });
  assert.equal(soakReport.passed, true);
  assert.ok(soakReport.cyclesCompleted >= 1);

  const coordinator = path.join(soakControl, 'computer-use-mcp-control-' + 'a'.repeat(32));
  await mkdir(coordinator);
  const desktopLedger = path.join(coordinator, 'desktop-lease.json');
  const checkDesktopLedger = async (state, expected) => {
    await writeFile(desktopLedger, JSON.stringify(state));
    const view = await captureLeakSnapshot({ controlDir: soakControl, dataDir: soakControl });
    assert.equal(view.counts.staleTargetLeases, expected);
    if (process.platform === 'win32') {
      const alias = await captureLeakSnapshot({ controlDir: soakControl, dataDir: soakControl.toUpperCase() });
      assert.equal(alias.counts.staleTargetLeases, expected, 'both scans must recognize the same physical ledger');
    }
  };
  const idleDesktop = { schemaVersion: 1, queue: [], leaseGeneration: 13, writeGeneration: 7 };
  await checkDesktopLedger(idleDesktop, 0);
  for (const remaining of [{ active: { ticket: 'live' } }, { queue: [{}] }, { batch: {} }, { consent: {} }, { interrupted: true }]) {
    await checkDesktopLedger({ ...idleDesktop, ...remaining }, 2);
  }
  await rm(desktopLedger);

  // Inject a leaked token file + leaked live child process and verify assertZeroLeaks catches both!
  const leakChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  const leakedToken = path.join(soakControl, 'orphan.token');
  await writeFile(leakedToken, 'leaked', 'utf8');
  try {
    const leakySnap = await captureLeakSnapshot({
      controlDir: soakControl,
      dataDir: soakData,
      trackedChildren: [leakChild],
      queryActiveState: async () => ({ activeSessions: 1 }),
    });
    assert.throws(() => assertZeroLeaks(leakySnap), (err) => {
      assert.equal(err.code, 'WCU_LEAK_DETECTED');
      assert.match(err.message, /orphanChildPids=1/);
      assert.match(err.message, /leftoverTicketsOrTokens=1/);
      assert.match(err.message, /activeSessions=1/);
      return true;
    });
  } finally {
    leakChild.kill('SIGKILL');
    await rm(leakedToken, { force: true });
  }

  // -------------------------------------------------------------------------
  // 5. Zero-injection production entry guardrails
  // -------------------------------------------------------------------------
  const cleanEnv = buildZeroInjectionEnv(path.join(tmp, 'clean-data'));
  assertZeroInjectionEnv(cleanEnv);
  assert.throws(
    () => assertZeroInjectionEnv({ ...cleanEnv, NODE_OPTIONS: '--import=./fake.mjs' }),
    /Zero-injection violation: forbidden env key "NODE_OPTIONS"/,
  );
  assert.throws(
    () => assertZeroInjectionEnv({ ...cleanEnv, WCU_TEST_LEGACY_BACKEND: '1' }),
    /Zero-injection violation: forbidden env key "WCU_TEST_LEGACY_BACKEND"/,
  );

  const cleanPkgDir = path.join(tmp, 'clean-pkg');
  await mkdir(cleanPkgDir, { recursive: true });
  await writeFile(path.join(cleanPkgDir, 'package.json'), '{}', 'utf8');
  assertTarballZeroNodeModules(cleanPkgDir);

  const dirtyPkgDir = path.join(tmp, 'dirty-pkg');
  await mkdir(path.join(dirtyPkgDir, 'node_modules'), { recursive: true });
  await writeFile(path.join(dirtyPkgDir, 'package.json'), '{}', 'utf8');
  assert.throws(() => assertTarballZeroNodeModules(dirtyPkgDir), /zero node_modules/);

  console.log(
    JSON.stringify({
      passed: true,
      suite: 'm2-frameworks-selftest',
      tierCounts: tiersJson.counts,
      soakCycles: soakReport.cyclesCompleted,
      durationMs: Math.round(performance.now() - startedAt),
    }),
  );
} finally {
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
