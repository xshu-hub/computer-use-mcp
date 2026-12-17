// Same-brokerPid assertion framework for M2-BROKER-4 & M2-NATIVE-SHARE (Workflow G).
// Validates contracts-m2.md §2.1–2.2 & workplan-m2m3.md §4:
//   1. Lazy attachment: initialize / tools/list / resources/list must NOT spawn Broker.
//   2. Concurrent cold-start convergence: N real frontends converge on identical non-null
//      brokerPid, brokerGeneration, processStarted, and pidNs.
//   3. Singleton domain ownership: <= 1 MV3 listener, <= 1 personal CDP owner,
//      <= 1 vision queue per real backend.
//   4. Hard-kill resilience: SIGKILL 1 real frontend -> remaining N-1 frontends keep
//      the exact same brokerPid/brokerGeneration and dead frontend scope is reclaimed.
//   5. direct adapter isomorphism: brokerPid === null while keeping equivalent semantics.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { REPO_ROOT, probeRequiredFiles, runSubprocess, tryParseJson } from './gate-lib.mjs';

export const BROKER_REQUIRED_MODULES = Object.freeze([
  'mcp/broker.mjs',
  'mcp/broker-client.mjs',
  'mcp/broker-protocol.mjs',
  'mcp/app-runtime.mjs',
]);

export function assertLazyAttachBeforeDomainCall(preDomainProbes) {
  assert.ok(Array.isArray(preDomainProbes) && preDomainProbes.length > 0, 'preDomainProbes must be a non-empty array');
  for (const [idx, probe] of preDomainProbes.entries()) {
    assert.equal(
      probe?.brokerPid ?? null,
      null,
      `Frontend #${idx} must not spawn/attach Broker before first domain call (observed brokerPid=${probe?.brokerPid})`,
    );
    assert.equal(
      Boolean(probe?.attached),
      false,
      `Frontend #${idx} reported attached=true during initialize/tools/list`,
    );
  }
  return { lazyVerified: true, frontendCount: preDomainProbes.length };
}

export function assertSharedBrokerIdentity(
  probes,
  {
    expectedFrontendCount = 4,
    expectNonNullPid = true,
    maxMv3Listeners = 1,
    maxPersonalCdpOwners = 1,
    maxVisionQueuesPerBackend = 1,
  } = {},
) {
  assert.ok(Array.isArray(probes), 'probes must be an array');
  assert.equal(
    probes.length,
    expectedFrontendCount,
    `Expected ${expectedFrontendCount} frontend probes, got ${probes.length}`,
  );

  const pids = new Set();
  const generations = new Set();
  const startTimes = new Set();
  const pidNamespaces = new Set();

  for (const [idx, probe] of probes.entries()) {
    assert.ok(probe && typeof probe === 'object', `Frontend #${idx} probe missing`);
    if (expectNonNullPid) {
      assert.ok(
        Number.isInteger(probe.brokerPid) && probe.brokerPid > 0,
        `Frontend #${idx} must report a positive integer brokerPid, got ${JSON.stringify(probe.brokerPid)}`,
      );
      assert.ok(
        Number.isInteger(probe.brokerGeneration) && probe.brokerGeneration >= 1,
        `Frontend #${idx} must report positive integer brokerGeneration, got ${JSON.stringify(probe.brokerGeneration)}`,
      );
      assert.ok(
        typeof probe.processStarted === 'string' && probe.processStarted.length > 0,
        `Frontend #${idx} must report broker processStarted identity`,
      );
      assert.ok(
        typeof probe.pidNs === 'string' && probe.pidNs.length > 0,
        `Frontend #${idx} must report broker pidNs identity`,
      );
    }
    pids.add(probe.brokerPid ?? null);
    generations.add(probe.brokerGeneration ?? null);
    startTimes.add(probe.processStarted ?? null);
    pidNamespaces.add(probe.pidNs ?? null);

    const domains = probe.domains || {};
    if (domains.mv3ListenerCount !== undefined) {
      assert.ok(
        domains.mv3ListenerCount <= maxMv3Listeners,
        `Frontend #${idx} observed mv3ListenerCount=${domains.mv3ListenerCount} > ${maxMv3Listeners}`,
      );
    }
    if (domains.personalCdpOwnerCount !== undefined) {
      assert.ok(
        domains.personalCdpOwnerCount <= maxPersonalCdpOwners,
        `Frontend #${idx} observed personalCdpOwnerCount=${domains.personalCdpOwnerCount} > ${maxPersonalCdpOwners}`,
      );
    }
    if (domains.visionQueuesByBackend && typeof domains.visionQueuesByBackend === 'object') {
      for (const [backendKey, count] of Object.entries(domains.visionQueuesByBackend)) {
        assert.ok(
          count <= maxVisionQueuesPerBackend,
          `Frontend #${idx} observed ${count} vision queues for backend "${backendKey}" (max ${maxVisionQueuesPerBackend})`,
        );
      }
    }
  }

  assert.equal(
    pids.size,
    1,
    `All ${expectedFrontendCount} frontends must converge on one brokerPid; observed ${[...pids].join(', ')}`,
  );
  assert.equal(
    generations.size,
    1,
    `All frontends must observe the same brokerGeneration; observed ${[...generations].join(', ')}`,
  );
  assert.equal(
    startTimes.size,
    1,
    `All frontends must observe the same broker processStarted; observed ${[...startTimes].join(', ')}`,
  );
  assert.equal(
    pidNamespaces.size,
    1,
    `All frontends must observe the same broker pidNs; observed ${[...pidNamespaces].join(', ')}`,
  );

  return {
    sharedBrokerPid: [...pids][0],
    brokerGeneration: [...generations][0],
    processStarted: [...startTimes][0],
    pidNs: [...pidNamespaces][0],
    frontendCount: probes.length,
  };
}

export async function assertSurvivesFrontendHardKill({
  frontends,
  killIndex = 0,
  queryStatus,
  waitExitMs = 5000,
  settleMs = 400,
}) {
  assert.ok(Array.isArray(frontends) && frontends.length >= 2, 'Need at least 2 frontends to test hard-kill survival');
  const beforeProbes = await Promise.all(frontends.map((fe) => queryStatus(fe)));
  const baseline = assertSharedBrokerIdentity(beforeProbes, { expectedFrontendCount: frontends.length });

  const victim = frontends[killIndex];
  const survivors = frontends.filter((_, idx) => idx !== killIndex);
  assert.ok(victim?.child?.pid, 'Victim frontend must expose a real child process with pid');
  const victimExited = new Promise((resolve) => {
    if (victim.child.exitCode !== null || victim.child.signalCode !== null) {
      resolve({ code: victim.child.exitCode, signal: victim.child.signalCode });
      return;
    }
    victim.child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  victim.child.kill('SIGKILL');
  const exitOutcome = await Promise.race([
    victimExited,
    delay(waitExitMs).then(() => {
      throw new Error(`Victim frontend pid=${victim.child.pid} did not exit within ${waitExitMs}ms after SIGKILL`);
    }),
  ]);

  if (settleMs > 0) await delay(settleMs);
  const afterProbes = await Promise.all(survivors.map((fe) => queryStatus(fe)));
  const after = assertSharedBrokerIdentity(afterProbes, { expectedFrontendCount: survivors.length });

  assert.equal(
    after.sharedBrokerPid,
    baseline.sharedBrokerPid,
    `Surviving frontends changed brokerPid after hard kill (${baseline.sharedBrokerPid} -> ${after.sharedBrokerPid})`,
  );
  assert.equal(
    after.brokerGeneration,
    baseline.brokerGeneration,
    `Surviving frontends changed brokerGeneration after hard kill (${baseline.brokerGeneration} -> ${after.brokerGeneration})`,
  );
  assert.equal(
    after.processStarted,
    baseline.processStarted,
    'Surviving frontends observed a restarted broker after killing one frontend',
  );

  return {
    killedPid: victim.child.pid,
    exitOutcome,
    sharedBrokerPid: after.sharedBrokerPid,
    brokerGeneration: after.brokerGeneration,
    survivorCount: survivors.length,
  };
}

export function assertOffModeIsomorphism({ offProbe, brokerProbe }) {
  assert.equal(offProbe?.brokerPid ?? null, null, 'direct adapter must report brokerPid === null');
  assert.ok(
    Number.isInteger(brokerProbe?.brokerPid) && brokerProbe.brokerPid > 0,
    'automatic broker must report a positive brokerPid',
  );
  assert.equal(
    offProbe?.toolResultOk,
    brokerProbe?.toolResultOk,
    'direct adapter and automatic broker must produce isomorphic tool outcomes',
  );
  return { isomorphic: true };
}

export async function runBroker4Gate({ root = REPO_ROOT } = {}) {
  const modules = probeRequiredFiles(BROKER_REQUIRED_MODULES, root);
  const candidateSuites = [
    'test/m2/integration/broker-4.mjs',
    'test/m2/broker/broker-4.mjs',
  ];
  const suiteScript = candidateSuites.find((rel) => existsSync(path.join(root, rel))) || null;

  if (!modules.allPresent || !suiteScript) {
    const missingDesc = [
      ...(modules.missing.length ? [`modules: ${modules.missing.join(', ')}`] : []),
      ...(!suiteScript ? [`integration suite: ${candidateSuites[0]}`] : []),
    ];
    return {
      status: 'PENDING_WIRING',
      wiringTarget: 'A,D1,B,E',
      reason: `Awaiting M2 Broker & AppRuntime wiring (${missingDesc.join('; ')}). Same-brokerPid framework ready.`,
      metrics: {
        frameworkReady: true,
        presentModules: modules.present,
        missingModules: modules.missing,
        suiteScript,
      },
    };
  }

  const res = runSubprocess(process.execPath, [suiteScript, '--json'], { cwd: root, timeout: 180000 });
  const parsed = tryParseJson(res.stdout);
  if (!res.ok || !parsed?.passed) {
    return {
      status: 'FAIL',
      durationMs: res.durationMs,
      error: (res.stderr || res.stdout).trim().slice(-2000),
      metrics: parsed ?? {},
    };
  }
  if (parsed.preDomainProbes) assertLazyAttachBeforeDomainCall(parsed.preDomainProbes);
  if (parsed.sharedProbes) assertSharedBrokerIdentity(parsed.sharedProbes, { expectedFrontendCount: 4 });
  const equivalence = runSubprocess(process.execPath, ['test/m2/integration/broker-equivalence.mjs'], { cwd: root, timeout: 180000 });
  const differential = tryParseJson(equivalence.stdout);
  const durationMs = res.durationMs + equivalence.durationMs;
  if (!equivalence.ok || !differential?.toolsCallEquivalence || !parsed.toolsCallVerified || !parsed.lazyVerified) {
    return { status: 'FAIL', durationMs, error: (equivalence.stderr || equivalence.stdout).trim().slice(-4000) };
  }
  const metrics = { ...parsed, differential };
  const domains = probeRequiredFiles(['mcp/browser-broker-domain.mjs', 'mcp/vision-broker-domain.mjs',
    'test/m2/integration/broker-4-domains.mjs'], root);
  if (!domains.allPresent) {
    return { status: 'PENDING_WIRING', durationMs, metrics, wiringTarget: 'B,E',
      reason: `Production tools/call equivalence passed. Waiting for shared B/E ownership probes (${domains.missing.join(', ')}).` };
  }
  const sharedDomains = runSubprocess(process.execPath, ['test/m2/integration/broker-4-domains.mjs'], { cwd: root, timeout: 180000 });
  const ownership = tryParseJson(sharedDomains.stdout);
  if (!sharedDomains.ok || !ownership?.passed) {
    return { status: 'FAIL', durationMs: durationMs + sharedDomains.durationMs, error: sharedDomains.stderr || sharedDomains.stdout };
  }
  return {
    status: 'PASS',
    durationMs: durationMs + sharedDomains.durationMs,
    metrics: { ...metrics, ownership },
  };
}
