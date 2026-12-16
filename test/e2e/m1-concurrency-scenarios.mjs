// M1 Concurrency Stress & Fault-Injection Scenario Suite (W6 Infrastructure)
// Safe by default: uses fake desktop workers and injectable doubles so parallel
// workflows on the same Windows host are never disturbed.
// Live desktop scenarios stay skipped unless WCU_RUN_LIVE_DESKTOP=1.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { McpTestClient } from '../mcp-test-client.mjs';
import {
  AtomicClaimStoreDouble,
  BrowserWorkspaceControllerDouble,
  DesktopArbiterDouble,
  LIVE_DESKTOP_SKIP_REASON,
  REPO_ROOT,
  StopBusDouble,
  cleanTestEnv,
  computeLatencyStats,
  computeMaxOverlap,
  createFakeDesktopWorkspace,
  createGateReport,
  createStdioCluster,
  fileExists,
  formatTap,
  isLiveDesktopEnabled,
  probeWorkflowModule,
  readLiveDesktopHealth,
  readPackageVersion,
  runMultiAgentWorkload,
  shouldFailReport,
  spawnEphemeralHolderProcess,
} from './concurrency-harness.mjs';

const PFX = 'windows_computer_use_';

function parseArgs(argv) {
  let json = false;
  let tap = false;
  let strict = false;
  let scenario = null;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--tap') tap = true;
    else if (arg === '--strict') strict = true;
    else if (arg.startsWith('--scenario=')) scenario = arg.slice('--scenario='.length);
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node test/e2e/m1-concurrency-scenarios.mjs [--json|--tap] [--strict] [--scenario=<id>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { json, tap, strict, scenario };
}

async function runCase(meta, fn) {
  const t0 = performance.now();
  try {
    const out = await fn();
    const durationMs = Math.round((performance.now() - t0) * 100) / 100;
    if (out && ['SKIP', 'PENDING_WIRING'].includes(out.status)) {
      return {
        ...meta,
        status: out.status,
        wiringTarget: out.wiringTarget,
        reason: out.reason,
        metrics: out.metrics,
        durationMs,
      };
    }
    return {
      ...meta,
      status: 'PASS',
      metrics: out?.metrics ?? out ?? {},
      durationMs,
    };
  } catch (error) {
    const durationMs = Math.round((performance.now() - t0) * 100) / 100;
    return {
      ...meta,
      status: 'FAIL',
      error: error?.message || String(error),
      durationMs,
    };
  }
}

export async function runM1ConcurrencyScenarios({ scenarioFilter = null } = {}) {
  const startedAt = performance.now();
  const version = await readPackageVersion();

  const definitions = [
    {
      id: 'M1-CONC-01',
      name: 'Single-stdio multi-subagent concurrent tools/call & typed JSON-RPC IDs',
      matrixIds: ['C-172', 'C-173', 'C-174'],
      async run() {
        const fake = await createFakeDesktopWorkspace({ slowMs: 20 });
        const client = new McpTestClient(process.execPath, [fake.serverPath], {
          cwd: fake.root,
          env: cleanTestEnv(process.env, fake.baseEnv),
        });
        try {
          const init = await client.init(15000);
          assert.ok(init.protocolVersion);

          // Concurrent mixed read-only discovery + tool calls with typed numeric & string IDs.
          const [listNum, listStr, resList, workload] = await Promise.all([
            client.requestWithId(101, 'tools/list', {}, 15000),
            client.requestWithId('101', 'tools/list', {}, 15000),
            client.requestWithId('subagent-res:1', 'resources/list', {}, 15000),
            runMultiAgentWorkload(client, [
              { agentId: 'a1', id: 'a1:1', tool: `${PFX}tools`, args: { operation: 'list' } },
              { agentId: 'a2', id: 'a2:1', tool: `${PFX}tools`, args: { operation: 'describe', names: ['health'] } },
              { agentId: 'a3', id: 203, tool: `${PFX}list_windows`, args: {} },
              { agentId: 'a4', id: 'a4:1', tool: `${PFX}wait`, args: { milliseconds: 10 } },
              { agentId: 'a5', id: 205, tool: `${PFX}list_windows`, args: { maxWindows: 5 } },
            ]),
          ]);

          assert.equal(listNum.tools.length, 26);
          assert.equal(listStr.tools.length, 26);
          assert.equal(resList.resources.length, 7);
          assert.equal(workload.results.filter((r) => r.ok).length, 5, JSON.stringify(workload.results));
          assert.equal(client.invalidStdoutLines, 0, 'stdout must remain pure JSON-RPC under concurrent calls');

          // Duplicate in-flight JSON-RPC ID rejection.
          await fake.setFault({ waitBarrierOnAction: 'list_windows', barrierTimeoutMs: 3000 });
          const dupResponses = [];
          const collectDup = (chunk) => {
            for (const line of String(chunk).split('\n')) {
              if (!line.trim()) continue;
              try {
                const msg = JSON.parse(line);
                if (msg.id === 'dup-id-1') dupResponses.push(msg);
              } catch {}
            }
          };
          client.child.stdout.on('data', collectDup);
          try {
            client.sendRaw({
              jsonrpc: '2.0',
              id: 'dup-id-1',
              method: 'tools/call',
              params: { name: `${PFX}list_windows`, arguments: {} },
            });
            await delay(80);
            client.sendRaw({
              jsonrpc: '2.0',
              id: 'dup-id-1',
              method: 'tools/call',
              params: { name: `${PFX}list_windows`, arguments: {} },
            });
            const waitDupDeadline = Date.now() + 2000;
            while (!dupResponses.some((m) => m.error) && Date.now() < waitDupDeadline) {
              await delay(20);
            }
            await fake.releaseBarrier();
            const waitDoneDeadline = Date.now() + 3000;
            while (dupResponses.length < 2 && Date.now() < waitDoneDeadline) {
              await delay(20);
            }
          } finally {
            client.child.stdout.off('data', collectDup);
          }
          const dupErrorMsg = dupResponses.find((m) => m.error);
          const dupOkMsg = dupResponses.find((m) => m.result);
          assert.ok(dupErrorMsg && dupErrorMsg.error.code === -32600, `Expected -32600 duplicate ID error, got: ${JSON.stringify(dupResponses)}`);
          assert.ok(dupOkMsg && dupOkMsg.result?.isError !== true, `Expected original in-flight request to succeed, got: ${JSON.stringify(dupResponses)}`);

          return {
            metrics: {
              concurrentAgents: workload.results.length,
              typedIdCollisionFree: true,
              duplicateInFlightErrorCode: dupErrorMsg.error.code,
              latency: workload.latency,
            },
          };
        } finally {
          await client.closeAsync(2000);
          await fake.cleanup();
        }
      },
    },
    {
      id: 'M1-CONC-01B',
      name: 'Single-stdio browserSession routing & _meta propagation wiring check (W5+W3)',
      matrixIds: ['C-002', 'C-022', 'C-174'],
      async run() {
        const fake = await createFakeDesktopWorkspace();
        const client = new McpTestClient(process.execPath, [fake.serverPath], {
          cwd: fake.root,
          env: cleanTestEnv(process.env, { ...fake.baseEnv, WCU_BROWSER_LANE: 'on', WCU_BROWSER_ENABLED: '1' }),
        });
        try {
          await client.init(15000);
          const { tools } = await client.request('tools/list', {}, 10000);
          const snapshot = tools.find((t) => t.name === `${PFX}snapshot`);
          const hasBrowserSession = Boolean(snapshot?.inputSchema?.properties?.browserSession);
          if (!hasBrowserSession) {
            return {
              status: 'PENDING_WIRING',
              wiringTarget: 'W5+W3',
              reason: 'Optional browserSession parameter not yet advertised by mcp/catalog.mjs / mcp/server.mjs (awaiting W5+W3 merge).',
              metrics: { advertisedBrowserSession: false },
            };
          }
          // When W5+W3 land: verify explicit close_window({browserSession:'default'}) -> INVALID_ARGUMENTS
          // and close_window({browserSession:'nonexistent'}) -> BROWSER_SESSION_NOT_FOUND.
          const defaultClose = await client.call(`${PFX}close_window`, { browserSession: 'default' });
          assert.equal(defaultClose.isError, true);
          assert.match(defaultClose.content[0].text, /INVALID_ARGUMENTS/);
          const missingClose = await client.call(`${PFX}close_window`, { browserSession: 'nonexistent-w6' });
          assert.equal(missingClose.isError, true);
          assert.match(missingClose.content[0].text, /BROWSER_SESSION_NOT_FOUND/);
          return {
            metrics: { advertisedBrowserSession: true, explicitCloseRoutingVerified: true },
          };
        } finally {
          await client.closeAsync(2000);
          await fake.cleanup();
        }
      },
    },
    {
      id: 'M1-CONC-02',
      name: 'Multi-stdio process cluster (4 independent stdio processes, isolated data roots)',
      matrixIds: ['C-172', 'C-178'],
      async run() {
        const fake = await createFakeDesktopWorkspace({ slowMs: 15 });
        const sharedStopGroup = `wcu-cluster-stop-${Date.now()}`;
        const cluster = await createStdioCluster({
          count: 4,
          serverPath: fake.serverPath,
          cwd: fake.root,
          env: (idx) => ({
            ...fake.baseEnv,
            WCU_DATA_DIR: path.join(fake.dataDir, `proc-${idx}`),
            WCU_TEST_STOP_GROUP: sharedStopGroup,
          }),
        });
        try {
          const rounds = 6;
          const perProc = await Promise.all(
            cluster.clients.map(async (client, idx) => {
              const t0 = performance.now();
              const { tools } = await client.request('tools/list', {}, 15000);
              const { resources } = await client.request('resources/list', {}, 15000);
              assert.equal(tools.length, 26);
              assert.equal(resources.length, 7);
              for (let i = 0; i < rounds; i++) {
                const listing = await client.call(`${PFX}list_windows`, {});
                assert.notEqual(listing.isError, true, `proc ${idx} list_windows ${i}: ${listing.content[0]?.text}`);
                assert.equal(JSON.parse(listing.content[0].text).windows[0].title, 'Fake Fixture Window');
              }
              const waitRes = await client.call(`${PFX}wait`, { milliseconds: 5 });
              assert.notEqual(waitRes.isError, true, `proc ${idx} wait: ${waitRes.content[0]?.text}`);
              assert.equal(client.invalidStdoutLines, 0);
              return { proc: idx, durationMs: Math.round(performance.now() - t0) };
            }),
          );
          const arrivals = (await fake.readArrived()).filter(entry => entry.action === 'list_windows');
          assert.equal(new Set(arrivals.map(entry => entry.pid)).size, cluster.clients.length);
          assert.equal(arrivals.length, cluster.clients.length * rounds);
          return {
            metrics: {
              listedWindows: arrivals.length,
              processCount: cluster.clients.length,
              ownedPidsCount: cluster.ownedPids.size,
              latency: computeLatencyStats(perProc.map((p) => p.durationMs)),
            },
          };
        } finally {
          await cluster.closeAll();
          await fake.cleanup();
        }
      },
    },
    {
      id: 'M1-CONC-02B',
      name: 'Desktop arbiter module import',
      matrixIds: ['C-054', 'C-060', 'C-156'],
      async run() {
        const probe = await probeWorkflowModule('mcp/desktop-arbiter.mjs');
        if (!probe.exists) {
          return {
            status: 'PENDING_WIRING',
            wiringTarget: 'W2',
            reason: 'mcp/desktop-arbiter.mjs not yet present (awaiting W2 merge). Contract verified in M1-CONC-03/04 doubles.',
            metrics: { moduleExists: false },
          };
        }
        assert.equal(probe.loaded, true, `Failed to import mcp/desktop-arbiter.mjs: ${probe.error}`);
        return { metrics: { moduleExists: true, exports: probe.exports } };
      },
    },
    {
      id: 'M1-CONC-03',
      name: 'Desktop contention rules (smart_queue, fail_fast, head-of-line isolation, consent guard)',
      matrixIds: ['C-004', 'C-018', 'C-025', 'C-169'],
      async run() {
        const arbiter = new DesktopArbiterDouble({ contentionMode: 'smart_queue', queueTimeoutMs: 500, maxWaiters: 4 });
        const browser = new BrowserWorkspaceControllerDouble();
        const tabs = [1, 2, 3, 4].map((i) => browser.openTab('conn-1', `w-${i}`).tabId);

        // 1. Hold desktop write busy for 150ms; verify:
        //    - competing write is immediately rejected (COMPUTER_USE_BUSY)
        //    - read queues and succeeds after write completes
        //    - 4 browser tabs complete in parallel BEFORE desktop finishes (no head-of-line block!)
        let releaseWrite;
        const holdWrite = new Promise((resolve) => { releaseWrite = resolve; });
        const writeStarted = performance.now();
        const activeWrite = arbiter.runTransaction('desktop:primary', 'write', {}, async () => {
          await holdWrite;
          return 'write-ok';
        });

        await assert.rejects(
          () => arbiter.runTransaction('desktop:primary', 'write', {}, async () => 'should-not-run'),
          (err) => err.code === 'COMPUTER_USE_BUSY',
        );

        const queuedRead = arbiter.runTransaction('desktop:primary', 'read', {}, async () => 'read-after-write');

        const browserRuns = await Promise.all(
          tabs.map((tabId, i) =>
            browser.runOnTab('conn-1', `w-${i + 1}`, tabId, {
              execute: async () => {
                const startMs = performance.now();
                await delay(30);
                return { tabId, startMs, endMs: performance.now() };
              },
            }),
          ),
        );
        const browserDoneBeforeDesktop = performance.now() - writeStarted;
        assert.equal(computeMaxOverlap(browserRuns), 4, 'All 4 browser tabs must overlap while desktop is busy');
        assert.equal(arbiter.isBusy(), true, 'Desktop write must still be active when browser tabs finish');

        releaseWrite();
        assert.equal(await activeWrite, 'write-ok');
        assert.equal(await queuedRead, 'read-after-write');
        assert.equal(arbiter.maxConcurrent, 1, 'Native desktop concurrency must never exceed 1');

        // 2. Queued write behind active read fails if writeGeneration changed, succeeds if unchanged.
        let releaseRead;
        const readGate = new Promise((resolve) => { releaseRead = resolve; });
        const activeRead = arbiter.runTransaction('desktop:primary', 'read', {}, async () => {
          await readGate;
          return 'read-ok';
        });
        const staleWritePromise = arbiter.runTransaction(
          'desktop:primary',
          'write',
          { observedWriteGeneration: arbiter.writeGeneration - 1 },
          async () => 'stale-write',
        );
        releaseRead();
        assert.equal(await activeRead, 'read-ok');
        await assert.rejects(
          () => staleWritePromise,
          (err) => err.code === 'COMPUTER_USE_BUSY',
        );

        // 3. fail_fast rejects ordinary read contention, while consent display bypasses fail_fast.
        let releaseHold;
        const holdGate = new Promise((resolve) => { releaseHold = resolve; });
        const busyRead = arbiter.runTransaction('desktop:primary', 'read', {}, async () => {
          await holdGate;
        });
        await assert.rejects(
          () => arbiter.runTransaction('desktop:primary', 'read', { contentionMode: 'fail_fast' }, async () => {}),
          (err) => err.code === 'COMPUTER_USE_BUSY',
        );
        const consentDisplay = arbiter.runTransaction('desktop:primary', 'consent', { contentionMode: 'fail_fast' }, async () => {
          arbiter.publishPendingConsent({ ownerId: 'approval-1', windowTitle: 'Approve Action', expiresAt: Date.now() + 5000 });
          return 'consent-shown';
        });
        releaseHold();
        await busyRead;
        assert.equal(await consentDisplay, 'consent-shown');

        // While pendingNativeConsent is active, external writes are blocked, while read_no_side_effect passes.
        await assert.rejects(
          () => arbiter.runTransaction('desktop:primary', 'write', {}, async () => {}),
          (err) => err.code === 'COMPUTER_USE_BUSY',
        );
        const safeRead = await arbiter.runTransaction('desktop:primary', 'read_no_side_effect', {}, async () => 'safe-read');
        assert.equal(safeRead, 'safe-read');
        arbiter.clearPendingConsent('approval-1');

        // 4. Queue timeout & abort cancellation.
        let releaseTimeoutHold;
        const timeoutGate = new Promise((resolve) => { releaseTimeoutHold = resolve; });
        const holder = arbiter.runTransaction('desktop:primary', 'read', {}, async () => {
          await timeoutGate;
        });
        const ac = new AbortController();
        const cancelledWaiter = arbiter.runTransaction('desktop:primary', 'read', { signal: ac.signal }, async () => 'never');
        ac.abort('user-cancel');
        await assert.rejects(() => cancelledWaiter, (err) => err.code === 'COMPUTER_USE_CANCELLED');
        await assert.rejects(
          () => arbiter.runTransaction('desktop:primary', 'read', { timeoutMs: 40 }, async () => 'never'),
          (err) => err.code === 'COMPUTER_USE_DESKTOP_LOCK_TIMEOUT',
        );
        releaseTimeoutHold();
        await holder;

        return {
          metrics: {
            maxDesktopConcurrency: arbiter.maxConcurrent,
            browserOverlapDuringDesktopBusy: computeMaxOverlap(browserRuns),
            browserFinishedMs: Math.round(browserDoneBeforeDesktop),
          },
        };
      },
    },
    {
      id: 'M1-CONC-04',
      name: 'Lock-holder crash recovery & fake worker crash respawn (only owned child PIDs killed)',
      matrixIds: ['C-156', 'C-178', 'C-180'],
      async run() {
        // Part A: Ephemeral owned child process crash -> dead-owner recovery -> COMPUTER_USE_PREVIOUS_INPUT_INTERRUPTED
        const arbiter = new DesktopArbiterDouble();
        const holderProc = await spawnEphemeralHolderProcess(15000);
        let holderAlive = true;
        try {
          arbiter.injectCrashedHolder({
            ownerPid: holderProc.pid,
            startTime: holderProc.startTime,
            generation: 7,
            mode: 'write',
            hasOwnedKeys: true,
          });
          // Recovery must refuse while owner process is still alive.
          const blocked = await arbiter.recoverIfAbandoned(() => holderAlive);
          assert.equal(blocked.recovered, false);
          assert.equal(blocked.reason, 'owner_still_alive');

          // Kill ONLY the ephemeral holder child we spawned.
          await holderProc.killAndWait();
          holderAlive = false;

          const recovered = await arbiter.recoverIfAbandoned(() => holderAlive);
          assert.equal(recovered.recovered, true);
          assert.equal(recovered.sweptKeys, true);
          assert.equal(arbiter.ownedInputShards.size, 0);

          // First subsequent write must receive COMPUTER_USE_PREVIOUS_INPUT_INTERRUPTED.
          await assert.rejects(
            () => arbiter.runTransaction('desktop:primary', 'write', {}, async () => 'should-fail'),
            (err) => err.code === 'COMPUTER_USE_PREVIOUS_INPUT_INTERRUPTED',
          );
          // Next write after consuming the interruption flag succeeds.
          const nextWrite = await arbiter.runTransaction('desktop:primary', 'write', {}, async () => 'recovered-ok');
          assert.equal(nextWrite, 'recovered-ok');
        } finally {
          if (holderAlive) await holderProc.killAndWait();
        }

        // Part B: Real mcp/server.mjs worker crash injection & automatic clean respawn
        const fake = await createFakeDesktopWorkspace();
        const client = new McpTestClient(process.execPath, [fake.serverPath], {
          cwd: fake.root,
          env: cleanTestEnv(process.env, fake.baseEnv),
        });
        try {
          await client.init(15000);
          const before = await client.call(`${PFX}list_windows`, {});
          assert.notEqual(before.isError, true);
          const pidBefore = JSON.parse(before.content[0].text).windows[0].processId;
          assert.ok(Number.isInteger(pidBefore));

          await fake.setFault({ crashOnAction: 'list_windows', writeOwnedInputShard: true });
          const crashedCall = await client.call(`${PFX}list_windows`, { maxWindows: 5 });
          assert.equal(crashedCall.isError, true, 'Crashing worker call must surface explicit tool error');

          await fake.setFault(null);
          const after = await client.call(`${PFX}list_windows`, {});
          assert.notEqual(after.isError, true, 'Server must cleanly respawn worker after crash');
          const pidAfter = JSON.parse(after.content[0].text).windows[0].processId;
          assert.ok(Number.isInteger(pidAfter));
          assert.notEqual(pidAfter, pidBefore, 'Respawned worker must have a new PID');
          assert.equal(client.invalidStdoutLines, 0);

          return {
            metrics: {
              ownedHolderRecovered: true,
              firstWriteInterruptedFlagged: true,
              workerRespawned: pidBefore !== pidAfter,
            },
          };
        } finally {
          await client.closeAsync(2000);
          await fake.cleanup();
        }
      },
    },
    {
      id: 'M1-CONC-05',
      name: 'Local cancellation isolation vs Global StopBus fanout p95 (<= 150ms) & resume rules',
      matrixIds: ['C-151', 'C-152', 'C-153', 'C-154'],
      async run() {
        // Part A: StopBusDouble contract & 30-sample warmed fanout p95 <= 150ms
        const stopBus = new StopBusDouble({ cooldownMs: 30000, latchUntilResume: false });
        const fanoutSamples = [];
        const subscriberCount = 4;
        const unsubs = [];
        let observedBySubscribers = 0;

        for (let i = 0; i < subscriberCount; i++) {
          unsubs.push(
            stopBus.subscribe((event) => {
              observedBySubscribers++;
              fanoutSamples.push(performance.now() - event.publishedAtPerfMs);
            }),
          );
        }

        const baseNow = 1_700_000_000_000;
        for (let round = 0; round < 30; round++) {
          const ev = stopBus.publishStop({ source: round % 2 === 0 ? 'esc' : 'extension', now: baseNow + round * 100 });
          stopBus.resume({ expectedGeneration: ev.generation, trusted: true });
        }
        for (const unsub of unsubs) unsub();

        const fanoutStats = computeLatencyStats(fanoutSamples);
        assert.equal(observedBySubscribers, 30 * subscriberCount);
        assert.ok(fanoutStats.p95Ms <= 150, `StopBus fanout p95 exceeded 150ms: ${fanoutStats.p95Ms}ms`);

        // First restricted call -> STOPPED; cooldown < 30s still STOPPED; >= 30s auto-recovers.
        const ev = stopBus.publishStop({ source: 'esc', now: baseNow });
        const first = stopBus.checkDispatch({ callerId: 'stdio-1', now: baseNow + 100 });
        assert.equal(first.allowed, false);
        assert.equal(first.code, 'STOPPED');
        assert.equal(first.firstReport, true);

        const stillStopped = stopBus.checkDispatch({ callerId: 'stdio-1', now: baseNow + 10000 });
        assert.equal(stillStopped.allowed, false);
        assert.equal(stillStopped.code, 'STOPPED');

        // Stale resume generation must not clear newer stop.
        const staleResume = stopBus.resume({ expectedGeneration: ev.generation - 1, trusted: true });
        assert.equal(staleResume.resumed, false);
        assert.equal(staleResume.reason, 'stale_generation');

        // Untrusted resume must fail.
        assert.throws(
          () => stopBus.resume({ expectedGeneration: ev.generation, trusted: false }),
          (err) => err.code === 'UNTRUSTED_RESUME',
        );

        // Cooldown recovery at >= 30s.
        const recovered = stopBus.checkDispatch({ callerId: 'stdio-1', now: baseNow + 30000 });
        assert.equal(recovered.allowed, true);
        assert.equal(recovered.recoveredByCooldown, true);

        // Hard latch mode ignores 30s cooldown and requires explicit resume.
        const latchedBus = new StopBusDouble({ cooldownMs: 30000, latchUntilResume: true });
        const latchEv = latchedBus.publishStop({ source: 'esc', now: baseNow });
        assert.equal(latchedBus.checkDispatch({ callerId: 'stdio-1', now: baseNow + 100 }).code, 'STOPPED');
        assert.equal(latchedBus.checkDispatch({ callerId: 'stdio-1', now: baseNow + 120000 }).code, 'STOPPED');
        assert.equal(latchedBus.resume({ expectedGeneration: latchEv.generation, trusted: true }).resumed, true);
        assert.equal(latchedBus.checkDispatch({ callerId: 'stdio-1', now: baseNow + 120001 }).allowed, true);

        // Part B: Local cancellation against real mcp/server.mjs does not corrupt protocol stream.
        const fake = await createFakeDesktopWorkspace();
        const client = new McpTestClient(process.execPath, [fake.serverPath], {
          cwd: fake.root,
          env: cleanTestEnv(process.env, fake.baseEnv),
        });
        try {
          await client.init(15000);
          await fake.setFault({ waitBarrierOnAction: 'find', barrierTimeoutMs: 2500 });
          const cancelId = 'local-cancel-1';
          const inflight = client.requestWithId(
            cancelId,
            'tools/call',
            { name: `${PFX}find`, arguments: { query: 'needle', ocrFallback: false } },
            10000,
          );
          await delay(100);
          client.cancel(cancelId, 'local_test_cancel');
          await fake.releaseBarrier();
          await inflight.catch(() => {});
          // Discovery/read-only health remains functional on the same connection.
          const afterTools = await client.request('tools/list', {}, 10000);
          assert.equal(afterTools.tools.length, 26);
          assert.equal(client.invalidStdoutLines, 0);
        } finally {
          await client.closeAsync(2000);
          await fake.cleanup();
        }

        return {
          metrics: {
            fanoutSamples: fanoutStats.count,
            fanoutP95Ms: fanoutStats.p95Ms,
            cooldownRecoveryVerified: true,
            hardLatchVerified: true,
            localCancelStreamClean: true,
          },
        };
      },
    },
    {
      id: 'M1-CONC-06',
      name: 'Browser workspace stress (8x20 barrier, >=4 overlap, quotas, 32-way first-window race)',
      matrixIds: ['C-079', 'C-083', 'C-174'],
      async run() {
        const ctrl = new BrowserWorkspaceControllerDouble({
          maxBrowserSessions: 8,
          maxTabsPerSession: 8,
          maxTotalTabs: 32,
          maxInFlightBrowserCalls: 16,
          maxConcurrentScreenshots: 4,
        });

        // 1. Directory hash isolation (case-sensitive, reserved names, trailing dots).
        const dirLower = BrowserWorkspaceControllerDouble.workspaceDirName('c1', 'worker-1');
        const dirUpper = BrowserWorkspaceControllerDouble.workspaceDirName('c1', 'Worker-1');
        const dirReserved = BrowserWorkspaceControllerDouble.workspaceDirName('c1', 'CON.');
        assert.match(dirLower, /^workspace-[0-9a-f]{64}$/);
        assert.notEqual(dirLower, dirUpper);
        assert.match(dirReserved, /^workspace-[0-9a-f]{64}$/);

        // 2. 8 named workspaces x 20 rounds with overlap barrier.
        const workspaceNames = Array.from({ length: 8 }, (_, i) => `worker-${i + 1}`);
        const wsTabs = workspaceNames.map((name) => ({
          name,
          tabId: ctrl.openTab('conn-a', name).tabId,
        }));

        const intervals = [];
        let completedOps = 0;
        // Run 8 workspaces in parallel, each doing 20 sequential rounds (respecting in-flight cap <= 16).
        await Promise.all(
          wsTabs.map(async ({ name, tabId }) => {
            for (let round = 0; round < 20; round++) {
              const isScreenshot = round % 5 === 0;
              await ctrl.runOnTab('conn-a', name, tabId, {
                isScreenshot,
                isBatch: round === 19,
                execute: async () => {
                  const startMs = performance.now();
                  await delay(4);
                  const endMs = performance.now();
                  intervals.push({ name, round, startMs, endMs });
                  completedOps++;
                },
              });
            }
          }),
        );
        const maxOverlap = computeMaxOverlap(intervals);
        assert.equal(completedOps, 160);
        assert.ok(maxOverlap >= 4, `Expected >=4 overlapping workspace tabs, observed ${maxOverlap}`);
        assert.ok(ctrl.maxObservedInFlight <= 16);
        assert.ok(ctrl.maxObservedScreenshots <= 4);

        // 3. Same physical tab: 20 queued writes execute in strict FIFO order.
        const fifoOrder = [];
        const fifoTab = wsTabs[0].tabId;
        const batch1 = Array.from({ length: 10 }, (_, i) =>
          ctrl.runOnTab('conn-a', wsTabs[0].name, fifoTab, {
            execute: async () => {
              await delay(2);
              fifoOrder.push(i);
            },
          }),
        );
        await Promise.all(batch1);
        const batch2 = Array.from({ length: 10 }, (_, i) =>
          ctrl.runOnTab('conn-a', wsTabs[0].name, fifoTab, {
            execute: async () => {
              await delay(2);
              fifoOrder.push(10 + i);
            },
          }),
        );
        await Promise.all(batch2);
        assert.deepEqual(fifoOrder, Array.from({ length: 20 }, (_, i) => i));

        // 4. Cross-workspace and cross-connection ownership isolation.
        assert.throws(
          () => ctrl.assertTabOwnership('conn-a', 'worker-2', wsTabs[0].tabId),
          (err) => err.code === 'BROWSER_SESSION_MISMATCH',
        );
        assert.throws(
          () => ctrl.assertTabOwnership('conn-b', 'worker-1', wsTabs[0].tabId),
          (err) => err.code === 'BROWSER_TAB_NOT_FOUND',
        );

        // 5. Quota limits: 9th session rejected; explicit close frees quota.
        assert.throws(
          () => ctrl.ensureSession('conn-a', 'worker-9'),
          (err) => err.code === 'BROWSER_SESSION_LIMIT_REACHED',
        );
        assert.throws(
          () => ctrl.closeWorkspace('conn-a', 'default'),
          (err) => err.code === 'INVALID_ARGUMENTS',
        );
        assert.throws(
          () => ctrl.closeWorkspace('conn-a', 'never-created'),
          (err) => err.code === 'BROWSER_SESSION_NOT_FOUND',
        );
        const closed = ctrl.closeWorkspace('conn-a', 'worker-8');
        assert.equal(closed.closed, true);
        ctrl.ensureSession('conn-a', 'worker-9');

        // 6. 32-way concurrent first-window creation race -> singleflight creation + retry on fault.
        let failFirst = true;
        await assert.rejects(
          () =>
            ctrl.ensureFirstWindow('conn-a', 'worker-9', async () => {
              await delay(5);
              if (failFirst) {
                failFirst = false;
                throw new Error('INJECTED_FIRST_WINDOW_FAIL');
              }
              return { windowId: 'win-1' };
            }),
          /INJECTED_FIRST_WINDOW_FAIL/,
        );
        const raceWins = await Promise.all(
          Array.from({ length: 32 }, () =>
            ctrl.ensureFirstWindow('conn-a', 'worker-9', async () => {
              await delay(10);
              return { windowId: 'win-recovered' };
            }),
          ),
        );
        assert.ok(raceWins.every((w) => w.windowId === 'win-recovered'));
        assert.equal(ctrl.firstWindowCreatedCount.get('conn-a\0worker-9'), 1);

        return {
          metrics: {
            completedOps,
            maxOverlap,
            maxObservedInFlight: ctrl.maxObservedInFlight,
            maxObservedScreenshots: ctrl.maxObservedScreenshots,
            firstWindowRaceCreations: 1,
          },
        };
      },
    },
    {
      id: 'M1-CONC-06B',
      name: 'Browser workspace controller live wiring check (W3 browser-workspaces)',
      matrixIds: ['C-079', 'C-083'],
      async run() {
        const probe = await probeWorkflowModule('mcp/browser-workspaces.mjs');
        if (!probe.exists) {
          return {
            status: 'PENDING_WIRING',
            wiringTarget: 'W3',
            reason: 'mcp/browser-workspaces.mjs not yet present (awaiting W3 merge). Contract verified in M1-CONC-06.',
            metrics: { moduleExists: false },
          };
        }
        assert.equal(probe.loaded, true, `Failed to import mcp/browser-workspaces.mjs: ${probe.error}`);
        return { metrics: { moduleExists: true, exports: probe.exports } };
      },
    },
    {
      id: 'M1-CONC-07',
      name: 'Shared-state races: 20 distinct grants, 10-way duplicate nonce/ref, wrong-kind precheck, crash-after-claim',
      matrixIds: ['C-119', 'C-169', 'C-170'],
      async run() {
        const tmp = await mkdtemp(path.join(os.tmpdir(), 'wcu-claim-race-'));
        try {
          const store = new AtomicClaimStoreDouble(tmp);
          const ledgerPath = path.join(tmp, 'grants-ledger.json');

          // 1. 20 distinct grants across 4 concurrent worker batches -> all 20 succeed.
          const distinctResults = await Promise.all(
            Array.from({ length: 20 }, (_, i) => store.consumeGrant(ledgerPath, `nonce-distinct-${i}`)),
          );
          assert.equal(distinctResults.filter((r) => r.consumed).length, 20);

          // 2. 10-way concurrent duplicate nonce -> exactly 1 succeeds, 9 replayed.
          const dupGrantOutcomes = await Promise.allSettled(
            Array.from({ length: 10 }, () => store.consumeGrant(ledgerPath, 'nonce-single-use')),
          );
          const grantWinners = dupGrantOutcomes.filter((o) => o.status === 'fulfilled');
          const grantReplayed = dupGrantOutcomes.filter(
            (o) => o.status === 'rejected' && o.reason?.code === 'APPROVAL_GRANT_REPLAYED',
          );
          assert.equal(grantWinners.length, 1);
          assert.equal(grantReplayed.length, 9);

          // 3. Wrong-kind precheck MUST NOT consume valid ref; subsequent valid claim succeeds.
          const refPath = await store.writeRef('wcu-ref-a1b2c3d4', {
            kind: 'import',
            payload: { steps: ['step1'] },
          });
          await assert.rejects(
            () => store.claimRef('wcu-ref-a1b2c3d4', { expectedKind: 'values' }),
            (err) => err.code === 'WORKFLOW_REF_INVALID',
          );
          assert.equal(await fileExists(refPath), true, 'Wrong-kind precheck must leave ref file intact');
          const validPayload = await store.claimRef('wcu-ref-a1b2c3d4', { expectedKind: 'import' });
          assert.deepEqual(validPayload, { steps: ['step1'] });

          // 4. 10-way concurrent claim of same ref -> exactly 1 wins.
          await store.writeRef('wcu-ref-race0001', { kind: 'values', payload: { secret: 'ok' } });
          const refRace = await Promise.allSettled(
            Array.from({ length: 10 }, () => store.claimRef('wcu-ref-race0001', { expectedKind: 'values' })),
          );
          assert.equal(refRace.filter((o) => o.status === 'fulfilled').length, 1);
          assert.equal(
            refRace.filter((o) => o.status === 'rejected' && o.reason?.code === 'WORKFLOW_REF_INVALID').length,
            9,
          );

          // 5. Crash-after-claim leaves original ref unavailable (never re-consumed).
          await store.writeRef('wcu-ref-crash001', { kind: 'intent', payload: { action: 'run' } });
          let crashClaimedPath = null;
          await assert.rejects(
            () => store.claimRef('wcu-ref-crash001', { expectedKind: 'intent', crashAfterClaim: true }),
            (err) => {
              crashClaimedPath = err.claimedPath;
              return err.code === 'SIMULATED_CRASH_AFTER_CLAIM';
            },
          );
          assert.ok(crashClaimedPath && (await fileExists(crashClaimedPath)));
          await assert.rejects(
            () => store.claimRef('wcu-ref-crash001', { expectedKind: 'intent' }),
            (err) => err.code === 'WORKFLOW_REF_INVALID',
          );

          return {
            metrics: {
              distinctGrantsSucceeded: 20,
              duplicateNonceWinners: 1,
              duplicateRefWinners: 1,
              wrongKindPrecheckPreservedRef: true,
              crashAfterClaimBlockedReplay: true,
            },
          };
        } finally {
          await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }).catch(() => {});
        }
      },
    },
    {
      id: 'M1-CONC-07B',
      name: 'Scoped recent actions through MCP tools/call',
      matrixIds: ['C-119', 'C-126', 'C-129'],
      async run() {
        const { stdout } = await promisify(execFile)(process.execPath, ['--test', '--test-reporter=tap',
          '--test-name-pattern=FIX1 Gemini BLOCKER-2', 'test/m1-target-routing.mjs'], {
          cwd: REPO_ROOT, windowsHide: true, timeout: 15000,
        });
        assert.match(stdout, /# pass 1\b/);
        assert.match(stdout, /# fail 0\b/);
        return { metrics: { productionAssertions: 2 } };
      },
    },
    {
      id: 'M1-LIVE-01',
      name: 'Live desktop acceptance guard (dual startpoint direct vs quiet; opt-in via WCU_RUN_LIVE_DESKTOP=1)',
      matrixIds: ['C-001', 'C-054', 'C-074'],
      async run() {
        if (!isLiveDesktopEnabled()) {
          return {
            status: 'SKIP',
            reason: LIVE_DESKTOP_SKIP_REASON,
            metrics: { liveDesktopEnabled: false },
          };
        }
        // Opt-in live desktop read-only dual-startpoint verification (no mouse/keyboard input).
        const tmp = await mkdtemp(path.join(os.tmpdir(), 'wcu-live-dual-'));
        const emptyConfig = path.join(tmp, 'config.json');
        await writeFile(emptyConfig, '{}\n', 'utf8');
        const serverPath = path.join(REPO_ROOT, 'mcp', 'server.mjs');
        const directClient = new McpTestClient(process.execPath, [serverPath], {
          cwd: tmp,
          env: cleanTestEnv(process.env, { WCU_DATA_DIR: path.join(tmp, 'direct') }),
        });
        const quietClient = new McpTestClient(process.execPath, [serverPath], {
          cwd: tmp,
          env: cleanTestEnv(process.env, {
            WCU_DATA_DIR: path.join(tmp, 'quiet'),
            WCU_CONFIG_FILE: emptyConfig,
            WCU_SETTINGS_JSON: '{}',
          }),
        });
        try {
          await directClient.init(15000);
          await quietClient.init(15000);
          const directHealth = await readLiveDesktopHealth(directClient);
          const quietHealth = await readLiveDesktopHealth(quietClient);
          for (const result of [directHealth, quietHealth]) {
            assert.equal(result.ok, true);
            assert.equal(result.desktopStopped, undefined);
            assert.equal(result.desktopBusy, undefined);
            assert.equal(result.desktopTarget, 'current');
          }
          assert.equal(directHealth.workMode, 'direct');
          assert.equal(quietHealth.workMode, 'quiet');
          return {
            metrics: { directWorkMode: directHealth.workMode, quietWorkMode: quietHealth.workMode,
              directDesktop: directHealth.desktopTarget, quietDesktop: quietHealth.desktopTarget },
          };
        } finally {
          await directClient.closeAsync(2000);
          await quietClient.closeAsync(2000);
          await rm(tmp, { recursive: true, force: true }).catch(() => {});
        }
      },
    },
  ];

  const selected = scenarioFilter
    ? definitions.filter((d) => d.id.toLowerCase() === scenarioFilter.toLowerCase())
    : definitions;

  if (selected.length === 0) {
    throw new Error(`No scenario matched --scenario=${scenarioFilter}`);
  }

  const cases = [];
  for (const def of selected) {
    cases.push(await runCase({ id: def.id, name: def.name, matrixIds: def.matrixIds }, def.run));
  }

  return createGateReport({
    suite: 'm1-concurrency-scenarios',
    version,
    matrixIds: selected.flatMap((d) => d.matrixIds),
    durationMs: performance.now() - startedAt,
    cases,
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const opts = parseArgs(process.argv.slice(2));
  const report = await runM1ConcurrencyScenarios({ scenarioFilter: opts.scenario });
  if (opts.tap) {
    process.stdout.write(formatTap(report));
  } else if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const c of report.cases) {
      const extra = c.reason ? ` (${c.reason})` : c.error ? ` -> ${c.error}` : '';
      console.log(`[${c.status}] ${c.id} ${c.name} (${c.durationMs}ms)${extra}`);
    }
    console.log(
      `Summary: total=${report.summary.total} passed=${report.summary.passed} failed=${report.summary.failed} skipped=${report.summary.skipped} pendingWiring=${report.summary.pendingWiring} (${report.durationMs}ms)`,
    );
  }
  process.exit(shouldFailReport(report, { strict: opts.strict }) ? 1 : 0);
}
