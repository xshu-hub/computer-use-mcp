// Offline M3-BIDI Acceptance Gate Suite (C-109, ENV-055).
// Exercises real loopback WebSocket BiDi connections (port 0, zero host Firefox required)
// and outputs machine-readable JSON metrics consumed by test/m3-gates.mjs (--gate=M3-BIDI).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { BrowserLane } from '../../../mcp/browser.mjs';
import { BidiBrowserLane, GECKO_APP_ID, launchGecko } from '../../../mcp/browser-bidi.mjs';
import { FakeBidiServer } from './fake-bidi-server.mjs';

const startedAt = performance.now();
const FAKE_SERVER_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fake-bidi-server.mjs');
const tempRoot = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-m3-bidi-'));

function makeMockGeckoApp(dir, { name = 'MockFirefox', version = '158.0' } = {}) {
  mkdirSync(dir, { recursive: true });
  const exe = path.join(dir, 'mock-firefox.exe');
  writeFileSync(exe, 'mock-gecko-fixture');
  writeFileSync(path.join(dir, 'application.ini'), `[App]\nName=${name}\nVersion=${version}\nID=${GECKO_APP_ID}\n`);
  return exe;
}

function makeInProcessLaunch(server, profileBase) {
  let launches = 0;
  const launchImpl = async ({ root }) => {
    launches++;
    const base = root || profileBase;
    mkdirSync(base, { recursive: true });
    const profile = mkdtempSync(path.join(base, 'inproc-bidi-'));
    const endpoint = server.endpoint || await server.listen();
    let exited = false;
    const exit = Promise.withResolvers();
    const stop = async () => {
      if (!exited) {
        exited = true;
        exit.resolve();
      }
      rmSync(profile, { recursive: true, force: true });
    };
    return {
      child: { pid: process.pid + launches * 1000, kill: () => { void stop(); } },
      profile,
      endpoint,
      stop,
      cleanup: async () => {},
      exit: exit.promise,
      get exited() { return exited; },
      get stderr() { return `WebDriver BiDi listening on ${endpoint}\n`; },
    };
  };
  return { launchImpl, getLaunchCount: () => launches };
}

const noDesktop = {
  runTransaction() {
    throw new Error('M3-BIDI offline fixture must never request a desktop transaction');
  },
};

const ctx = (browserSession, extra = {}) => ({
  connectionId: 'm3-bidi-conn-1',
  principal: 'local-user:m3-bidi-test',
  browserSession,
  ...extra,
});

const metrics = {
  passed: false,
  gateId: 'M3-BIDI',
  matrices: ['C-109', 'ENV-055'],
  environment: process.platform,
  node: process.version,
  scenarios: {},
};

try {
  // =========================================================================
  // Scenario 1: Multi-tab pure page overlap via sync barrier + same-tab serial
  // =========================================================================
  {
    const server = new FakeBidiServer({ browserVersion: '158.0' });
    await server.listen();
    const appExe = makeMockGeckoApp(path.join(tempRoot, 'app-s1'), { version: '158.0' });
    const { launchImpl } = makeInProcessLaunch(server, path.join(tempRoot, 'profiles-s1'));
    const lane = new BrowserLane({
      env: {
        WCU_BROWSER_APP: 'firefox',
        WCU_BROWSER_EXE: appExe,
        WCU_BROWSER_HEADLESS: '1',
        WCU_BROWSER_SIGNIN: '0',
        WCU_BROWSER_PROFILE: path.join(tempRoot, 'profiles-s1'),
        WCU_BROWSER_DOWNLOADS: path.join(tempRoot, 'downloads-s1'),
      },
      controlDirectory: path.join(tempRoot, 'ctrl-s1'),
      desktop: noDesktop,
      bidiOptions: { launchImpl, policy: async () => null },
    });

    try {
      const defaultCtx = ctx('default');
      const openA = await lane.run('set_value', { elementId: 'new-tab', value: 'https://tab-a.test/?title=TabA' }, defaultCtx);
      const openB = await lane.run('set_value', { elementId: 'new-tab', value: 'https://tab-b.test/?title=TabB' }, defaultCtx);
      const tabA = openA.meta.opened.id;
      const tabB = openB.meta.opened.id;
      assert.notEqual(tabA, tabB);
      assert.equal(server.sessionNewCount, 1, 'Must reuse single BiDi WebSocket session');

      // Reset timeline before barrier measurement
      server.pageOpTimeline.length = 0;
      server.peakConcurrentPageOps = 0;
      server.pageOpDelayMs = 25;

      const barrier = server.setBarrier({
        count: 2,
        filter: ({ method }) => method === 'script.callFunction',
        timeoutMs: 5000,
      });

      const [snapA, snapB] = await Promise.all([
        lane.run('snapshot', { browserTab: tabA }, defaultCtx),
        lane.run('snapshot', { browserTab: tabB }, defaultCtx),
      ]);
      const barrierParticipants = await barrier.promise;
      barrier.clear();
      server.pageOpDelayMs = 0;

      assert.equal(snapA.meta.ok, true);
      assert.equal(snapB.meta.ok, true);
      assert.match(snapA.text, /TabA/);
      assert.match(snapB.text, /TabB/);
      assert.equal(server.sessionNewCount, 1, 'Single BiDi session must never be recreated');
      assert.ok(server.peakConcurrentPageOps >= 2, `Expected peakConcurrentPageOps >= 2, got ${server.peakConcurrentPageOps}`);

      const ops = server.pageOpTimeline.filter(op => op.method === 'script.callFunction');
      assert.equal(ops.length, 2);
      const overlapStart = Math.max(ops[0].startMs, ops[1].startMs);
      const overlapEnd = Math.min(ops[0].endMs, ops[1].endMs);
      const overlapMs = Math.round((overlapEnd - overlapStart) * 100) / 100;
      assert.ok(overlapEnd > overlapStart, `Expected actual overlapping intervals, got ${JSON.stringify(ops)}`);

      // Also verify BrowserLane.resolveTarget + runOnTarget overlap concurrently across tabs
      const targetA = await lane.resolveTarget('snapshot', { browserTab: tabA }, defaultCtx);
      const targetB = await lane.resolveTarget('snapshot', { browserTab: tabB }, defaultCtx);
      assert.equal(targetA.kind, 'browser-bidi-tab');
      assert.equal(targetB.kind, 'browser-bidi-tab');
      let targetActive = 0, targetPeak = 0;
      const targetBarrier = Promise.withResolvers();
      await Promise.all([
        lane.runOnTarget(targetA, defaultCtx, async ({ run }) => {
          targetActive++;
          targetPeak = Math.max(targetPeak, targetActive);
          if (targetActive >= 2) targetBarrier.resolve();
          try {
            await Promise.race([targetBarrier.promise, delay(3000).then(() => { throw new Error('runOnTarget barrier timeout'); })]);
            const res = await run('snapshot', { browserTab: tabA });
            assert.equal(res.meta.ok, true);
          } finally { targetActive--; }
        }),
        lane.runOnTarget(targetB, defaultCtx, async ({ run }) => {
          targetActive++;
          targetPeak = Math.max(targetPeak, targetActive);
          if (targetActive >= 2) targetBarrier.resolve();
          try {
            await Promise.race([targetBarrier.promise, delay(3000).then(() => { throw new Error('runOnTarget barrier timeout'); })]);
            const res = await run('snapshot', { browserTab: tabB });
            assert.equal(res.meta.ok, true);
          } finally { targetActive--; }
        }),
      ]);
      assert.ok(targetPeak >= 2, `Expected runOnTarget peak >= 2, got ${targetPeak}`);

      // Same-tab strict FIFO serialization + batch exclusivity
      const tabAContext = targetA.generation;
      server.maxInFlightByContext.set(tabAContext, 0);
      server.pageOpDelayMs = 20;
      const sameTabOrder = [];
      await Promise.all([1, 2, 3, 4].map(n =>
        lane.run('snapshot', { browserTab: tabA }, defaultCtx).then(() => { sameTabOrder.push(n); }),
      ));
      server.pageOpDelayMs = 0;
      assert.deepEqual(sameTabOrder, [1, 2, 3, 4], 'Same-tab calls must finish in strict FIFO order');
      assert.equal(server.maxInFlightByContext.get(tabAContext), 1, 'Same-tab max in-flight ops must be 1');

      // Batch exclusivity on tabA blocks concurrent write to tabA, while tabB continues unimpeded
      const batchEntered = Promise.withResolvers();
      const batchRelease = Promise.withResolvers();
      const batchJob = lane.runOnTarget(targetA, { ...defaultCtx, mode: 'batch' }, async ({ run }) => {
        batchEntered.resolve();
        await batchRelease.promise;
        return run('snapshot', { browserTab: tabA });
      });
      await batchEntered.promise;
      await assert.rejects(
        lane.run('snapshot', { browserTab: tabA }, defaultCtx),
        /COMPUTER_USE_BUSY/,
        'Same-tab call during exclusive batch must fail with COMPUTER_USE_BUSY',
      );
      const tabBDuringBatch = await lane.run('snapshot', { browserTab: tabB }, defaultCtx);
      assert.equal(tabBDuringBatch.meta.ok, true, 'Other tab must remain unblocked during tabA batch');
      batchRelease.resolve();
      assert.equal((await batchJob).meta.ok, true);

      const health = await lane.health();
      assert.equal(health.concurrency.perTabConcurrency, true);
      assert.equal(health.concurrency.serialScope.pageOps, 'tab');
      assert.equal(health.concurrency.serialScope.inputOps, 'session');

      metrics.scenarios.multiTabOverlapAndSameTabSerial = {
        passed: true,
        sessionNewCount: server.sessionNewCount,
        peakConcurrentPageOps: server.peakConcurrentPageOps,
        runOnTargetPeak: targetPeak,
        barrierParticipants: barrierParticipants.length,
        overlapMs,
        intervals: ops.map(op => ({
          context: op.context,
          startMs: Math.round(op.startMs * 100) / 100,
          endMs: Math.round(op.endMs * 100) / 100,
        })),
        sameTabMaxInFlight: server.maxInFlightByContext.get(tabAContext),
        sameTabFifoOrder: sameTabOrder,
        batchExclusivityVerified: true,
      };
    } finally {
      await lane.shutdown();
      await server.close();
    }
  }

  // =========================================================================
  // Scenario 2: Independent temporary workspaces via browser.createUserContext
  //             + storage isolation + single-tab & single-workspace cancellation
  // =========================================================================
  {
    const server = new FakeBidiServer({ browserVersion: '158.0' });
    await server.listen();
    const appExe = makeMockGeckoApp(path.join(tempRoot, 'app-s2'), { version: '158.0' });
    const { launchImpl } = makeInProcessLaunch(server, path.join(tempRoot, 'profiles-s2'));
    const lane = new BrowserLane({
      env: {
        WCU_BROWSER_APP: 'firefox',
        WCU_BROWSER_EXE: appExe,
        WCU_BROWSER_HEADLESS: '1',
        WCU_BROWSER_SIGNIN: '0',
        WCU_BROWSER_PROFILE: path.join(tempRoot, 'profiles-s2'),
        WCU_BROWSER_DOWNLOADS: path.join(tempRoot, 'downloads-s2'),
      },
      controlDirectory: path.join(tempRoot, 'ctrl-s2'),
      concurrency: () => ({ maxConcurrentScreenshots: 1 }),
      desktop: noDesktop,
      bidiOptions: { launchImpl, policy: async () => null },
    });

    try {
      const ctxAlpha = ctx('worker-alpha');
      const ctxBeta = ctx('worker-beta');

      const [openAlpha, openBeta] = await Promise.all([
        lane.run('set_value', { elementId: 'new-tab', value: 'https://storage.test/?setCookie=alpha-secret-111&title=Alpha' }, ctxAlpha),
        lane.run('set_value', { elementId: 'new-tab', value: 'https://storage.test/?setCookie=beta-secret-222&title=Beta' }, ctxBeta),
      ]);
      const tabAlpha = openAlpha.meta.opened.id;
      const tabBeta = openBeta.meta.opened.id;
      const ucAlpha = openAlpha.meta.opened.userContext;
      const ucBeta = openBeta.meta.opened.userContext;

      assert.equal(server.sessionNewCount, 1, 'Named workspaces with createUserContext must share one BiDi session');
      assert.ok(ucAlpha && ucAlpha !== 'default', 'worker-alpha must receive non-default userContext');
      assert.ok(ucBeta && ucBeta !== 'default', 'worker-beta must receive non-default userContext');
      assert.notEqual(ucAlpha, ucBeta, 'Workspaces must get distinct userContexts');

      // Both workspaces share the same physical screenshot budget. Even a
      // cancelled caller cannot release an already-dispatched capture early.
      const firstShot = Promise.withResolvers(), finishShot = Promise.withResolvers();
      const originalTrack = server.trackPageOp;
      const alphaTab = lane.workspaces.lookup(tabAlpha, lane.workspaces.workspace(ctxAlpha, false), false);
      const slots = lane.workspaces.controller(alphaTab.browser).screenshots;
      let shots = 0;
      server.trackPageOp = async function (target, method, ...rest) {
        if (method === 'browsingContext.captureScreenshot' && ++shots === 1) {
          firstShot.resolve();
          await finishShot.promise;
        }
        return originalTrack.call(this, target, method, ...rest);
      };
      try {
        const current = new AbortController(), queued = new AbortController();
        const first = lane.run('screenshot', { browserTab: tabAlpha }, { ...ctxAlpha, signal: current.signal });
        await firstShot.promise;
        const next = lane.run('snapshot', { browserTab: tabBeta, includeScreenshot: true }, { ...ctxBeta, signal: queued.signal });
        for (let i = 0; !slots.waiting.length && i < 200; i++) await delay(5);
        assert.equal(slots.waiting.length, 1);
        current.abort();
        await assert.rejects(first, /COMPUTER_USE_CANCELLED/);
        assert.equal(slots.active, 1);
        queued.abort();
        await assert.rejects(next, /COMPUTER_USE_CANCELLED/);
        assert.equal(shots, 1);
        assert.equal(slots.waiting.length, 0);
        finishShot.resolve();
        const nextShot = await lane.run('snapshot', { browserTab: tabBeta, includeScreenshot: true, maxWidth: 640 }, ctxBeta);
        assert.equal(nextShot.screenshot.mimeType, 'image/png');
        assert.deepEqual([nextShot.screenshot.width, nextShot.screenshot.height], [640, 360]);
        assert.equal(shots, 2);
        assert.equal(slots.active, 0);
      } finally {
        finishShot.resolve();
        server.trackPageOp = originalTrack;
      }

      // Verify storage isolation by navigating both workspaces to a neutral check URL on same origin
      const [verifyAlpha, verifyBeta] = await Promise.all([
        lane.run('set_value', { elementId: `${tabAlpha}:address`, value: 'https://storage.test/check' }, ctxAlpha),
        lane.run('set_value', { elementId: `${tabBeta}:address`, value: 'https://storage.test/check' }, ctxBeta),
      ]);
      assert.match(verifyAlpha.text, /cookie=alpha-secret-111/);
      assert.doesNotMatch(verifyAlpha.text, /beta-secret-222/);
      assert.match(verifyBeta.text, /cookie=beta-secret-222/);
      assert.doesNotMatch(verifyBeta.text, /alpha-secret-111/);

      // Verify listWindows & cross-workspace/cross-connection reference isolation
      const listAlpha = await lane.listWindows(ctxAlpha);
      const listBeta = await lane.listWindows(ctxBeta);
      assert.deepEqual(listAlpha.browsers.flatMap(b => b.tabs.map(t => t.id)), [tabAlpha]);
      assert.deepEqual(listBeta.browsers.flatMap(b => b.tabs.map(t => t.id)), [tabBeta]);
      await assert.rejects(lane.run('snapshot', { browserTab: tabAlpha }, ctxBeta), /BROWSER_SESSION_MISMATCH/);
      await assert.rejects(
        lane.run('snapshot', { browserTab: tabAlpha }, ctx('worker-alpha', { connectionId: 'other-conn' })),
        /BROWSER_TAB_NOT_FOUND/,
      );

      // Single-tab request cancellation must NOT affect the other tab/workspace
      const targetAlpha = await lane.resolveTarget('snapshot', { browserTab: tabAlpha }, ctxAlpha);
      const holdSingle = server.holdContext(targetAlpha.generation);
      const abortSingle = new AbortController();
      const pendingAlphaSingle = lane.run('snapshot', { browserTab: tabAlpha }, { ...ctxAlpha, signal: abortSingle.signal });
      await holdSingle.entered;
      const betaDuringSingleCancel = lane.run('snapshot', { browserTab: tabBeta }, ctxBeta);
      abortSingle.abort();
      await assert.rejects(pendingAlphaSingle, /COMPUTER_USE_CANCELLED/);
      holdSingle.release();
      const betaRes1 = await betaDuringSingleCancel;
      assert.equal(betaRes1.meta.ok, true);
      assert.match(betaRes1.text, /cookie=beta-secret-222/);

      // Whole-workspace cancellation (closeWorkspace) must remove ONLY alpha's userContext and keep beta healthy
      const holdClose = server.holdContext(targetAlpha.generation);
      const pendingAlphaClose = lane.run('snapshot', { browserTab: tabAlpha }, ctxAlpha);
      await holdClose.entered;
      const closingAlpha = lane.closeWorkspace(ctxAlpha);
      const betaDuringClose = lane.run('snapshot', { browserTab: tabBeta }, ctxBeta);
      await assert.rejects(pendingAlphaClose, /COMPUTER_USE_CANCELLED/);
      holdClose.release();
      const closedMeta = await closingAlpha;
      assert.equal(closedMeta.meta.closed, true);
      const betaRes2 = await betaDuringClose;
      assert.equal(betaRes2.meta.ok, true);
      assert.match(betaRes2.text, /cookie=beta-secret-222/);

      assert.equal(server.userContexts.has(ucAlpha), false, 'Closed workspace userContext must be removed');
      assert.equal(server.userContexts.has(ucBeta), true, 'Other workspace userContext must remain active');
      await assert.rejects(lane.run('snapshot', { browserTab: tabAlpha }, ctxAlpha), /BROWSER_TAB_NOT_FOUND/);
      assert.equal(server.sessionNewCount, 1);

      const health = await lane.health();
      assert.equal(health.concurrency.userContextIsolation, true);
      assert.equal(health.concurrency.workspaceIsolation, 'user-context');

      metrics.scenarios.userContextStorageAndCancelIsolation = {
        passed: true,
        sessionNewCount: server.sessionNewCount,
        userContexts: { alpha: ucAlpha, beta: ucBeta },
        storageIsolated: true,
        singleTabCancelIsolated: true,
        workspaceCloseCancelIsolated: true,
        removedAlphaUserContext: !server.userContexts.has(ucAlpha),
        betaRemainedActive: server.userContexts.has(ucBeta),
      };
    } finally {
      await lane.shutdown();
      await server.close();
    }
  }

  // =========================================================================
  // Scenario 3: Missing browser.createUserContext falls back to isolated
  //             temporary Gecko processes (real child processes & temp profiles)
  // =========================================================================
  {
    const appExe = makeMockGeckoApp(path.join(tempRoot, 'app-s3'), { version: '158.0' });
    const spawnedChildren = [];
    const spawnImpl = (_exe, args, options) => {
      const child = spawn(process.execPath, [FAKE_SERVER_SCRIPT, '--no-create-user-context', '--version=158.0', ...args], options);
      const profileIdx = args.indexOf('-profile');
      spawnedChildren.push({
        child,
        pid: child.pid,
        profile: profileIdx >= 0 ? args[profileIdx + 1] : null,
      });
      return child;
    };

    const lane = new BrowserLane({
      env: {
        WCU_BROWSER_APP: 'firefox',
        WCU_BROWSER_EXE: appExe,
        WCU_BROWSER_HEADLESS: '1',
        WCU_BROWSER_SIGNIN: '0',
        WCU_BROWSER_PROFILE: path.join(tempRoot, 'profiles-s3'),
        WCU_BROWSER_DOWNLOADS: path.join(tempRoot, 'downloads-s3'),
      },
      controlDirectory: path.join(tempRoot, 'ctrl-s3'),
      desktop: noDesktop,
      bidiOptions: { spawnImpl, policy: async () => null },
    });

    try {
      const ctxP1 = ctx('worker-proc-1');
      const ctxP2 = ctx('worker-proc-2');

      const [open1, open2] = await Promise.all([
        lane.run('set_value', { elementId: 'new-tab', value: 'https://fallback.test/?setCookie=proc1-token&title=P1' }, ctxP1),
        lane.run('set_value', { elementId: 'new-tab', value: 'https://fallback.test/?setCookie=proc2-token&title=P2' }, ctxP2),
      ]);

      const tab1 = open1.meta.opened.id;
      const tab2 = open2.meta.opened.id;
      assert.match(open1.text, /cookie=proc1-token/);
      assert.match(open2.text, /cookie=proc2-token/);

      const ws1 = lane.workspaces.workspace(ctxP1, false);
      const ws2 = lane.workspaces.workspace(ctxP2, false);
      const bind1 = lane.bidiWorkspaces.get(ws1);
      const bind2 = lane.bidiWorkspaces.get(ws2);
      assert.equal(bind1.dedicated, true);
      assert.equal(bind2.dedicated, true);
      assert.equal(bind1.isolation, 'process-fallback');
      assert.equal(bind2.isolation, 'process-fallback');
      assert.notEqual(bind1.lane, bind2.lane);

      const pid1 = bind1.lane.owned.child.pid;
      const pid2 = bind2.lane.owned.child.pid;
      const profile1 = bind1.lane.owned.profile;
      const profile2 = bind2.lane.owned.profile;
      assert.ok(Number.isInteger(pid1) && Number.isInteger(pid2));
      assert.notEqual(pid1, pid2, 'Fallback workspaces must run in distinct OS child processes');
      assert.notEqual(profile1, profile2, 'Fallback workspaces must have distinct temporary profile directories');
      assert.equal(existsSync(path.join(profile1, 'user.js')), true);
      assert.equal(existsSync(path.join(profile2, 'user.js')), true);

      // Re-verify storage isolation across the two processes
      const [check1, check2] = await Promise.all([
        lane.run('set_value', { elementId: `${tab1}:address`, value: 'https://fallback.test/verify' }, ctxP1),
        lane.run('set_value', { elementId: `${tab2}:address`, value: 'https://fallback.test/verify' }, ctxP2),
      ]);
      assert.match(check1.text, new RegExp(`cookie=proc1-token pid=${pid1}`));
      assert.doesNotMatch(check1.text, /proc2-token/);
      assert.match(check2.text, new RegExp(`cookie=proc2-token pid=${pid2}`));
      assert.doesNotMatch(check2.text, /proc1-token/);

      const health = await lane.health();
      assert.equal(health.concurrency.userContextIsolation, false);
      assert.equal(health.concurrency.workspaceIsolation, 'process-fallback');
      assert.equal(health.concurrency.fallbackProcessCount, 2);
      assert.ok(health.concurrency.degradations.includes('user_context_unsupported'));
      assert.ok(health.concurrency.degradations.includes('workspace_process_fallback'));

      // Closing worker-proc-1 must stop only process 1 and remove profile1 while worker-proc-2 keeps working
      await lane.closeWorkspace(ctxP1);
      assert.equal(bind1.lane.owned.exited, true, 'Closed fallback workspace process must exit');
      assert.equal(existsSync(profile1), false, 'Closed fallback workspace temp profile must be removed');
      assert.equal(bind2.lane.owned.exited, false, 'Remaining fallback workspace process must stay alive');

      const stillAlive = await lane.run('snapshot', { browserTab: tab2 }, ctxP2);
      assert.equal(stillAlive.meta.ok, true);
      assert.match(stillAlive.text, /cookie=proc2-token/);

      await lane.shutdown();
      assert.equal(bind2.lane.owned.exited, true, 'Shutdown must terminate remaining fallback process');
      assert.equal(existsSync(profile2), false, 'Shutdown must remove remaining temp profile');

      metrics.scenarios.missingCreateUserContextProcessFallback = {
        passed: true,
        distinctPids: [pid1, pid2],
        distinctProfiles: true,
        storageIsolated: true,
        workspaceIsolation: health.concurrency.workspaceIsolation,
        fallbackProcessCount: health.concurrency.fallbackProcessCount,
        degradations: health.concurrency.degradations,
        cleanedUpProfilesAfterCloseAndShutdown: true,
      };
    } finally {
      await lane.shutdown();
    }
  }

  // =========================================================================
  // Scenario 4: Paired input.performActions + input.releaseActions serialization
  //             (including error recovery + non-input page overlap)
  // =========================================================================
  {
    const server = new FakeBidiServer({
      browserVersion: '158.0',
      performDelayMs: 35,
      releaseDelayMs: 25,
    });
    await server.listen();
    const appExe = makeMockGeckoApp(path.join(tempRoot, 'app-s4'), { version: '158.0' });
    const { launchImpl } = makeInProcessLaunch(server, path.join(tempRoot, 'profiles-s4'));
    const lane = new BrowserLane({
      env: {
        WCU_BROWSER_APP: 'firefox',
        WCU_BROWSER_EXE: appExe,
        WCU_BROWSER_HEADLESS: '1',
        WCU_BROWSER_SIGNIN: '0',
        WCU_BROWSER_PROFILE: path.join(tempRoot, 'profiles-s4'),
        WCU_BROWSER_DOWNLOADS: path.join(tempRoot, 'downloads-s4'),
      },
      controlDirectory: path.join(tempRoot, 'ctrl-s4'),
      desktop: noDesktop,
      bidiOptions: { launchImpl, policy: async () => null },
    });

    try {
      const defaultCtx = ctx('default');
      const [oA, oB, oC] = await Promise.all([
        lane.run('set_value', { elementId: 'new-tab', value: 'https://input.test/?title=InA' }, defaultCtx),
        lane.run('set_value', { elementId: 'new-tab', value: 'https://input.test/?title=InB' }, defaultCtx),
        lane.run('set_value', { elementId: 'new-tab', value: 'https://input.test/?title=InC' }, defaultCtx),
      ]);
      const tabA = oA.meta.opened.id;
      const tabB = oB.meta.opened.id;
      const tabC = oC.meta.opened.id;
      const btnA = oA.text.match(/\[(t[0-9a-z]+:\d+)\] button "Action"/)?.[1];
      const btnB = oB.text.match(/\[(t[0-9a-z]+:\d+)\] button "Action"/)?.[1];
      assert.ok(btnA && btnB);

      server.inputTimeline.length = 0;
      server.peakConcurrentInputOps = 0;
      server.pageOpTimeline.length = 0;
      server.pageOpDelayMs = 20;

      // Fire concurrent input actions across tabA and tabB plus a pure page snapshot on tabC
      const [clickA, keyB, clickB, snapC] = await Promise.all([
        lane.run('click', { elementId: btnA }, defaultCtx),
        lane.run('keypress', { browserTab: tabB, keys: ['a'] }, defaultCtx),
        lane.run('click', { elementId: btnB }, defaultCtx),
        lane.run('snapshot', { browserTab: tabC }, defaultCtx),
      ]);
      assert.equal(clickA.meta.ok, true);
      assert.equal(keyB.meta.ok, true);
      assert.equal(clickB.meta.ok, true);
      assert.equal(snapC.meta.ok, true);
      server.pageOpDelayMs = 0;

      // Verify strict pairing: performActions(ctx) -> releaseActions(ctx) with ZERO overlap
      assert.equal(server.peakConcurrentInputOps, 1, 'Input actions and releaseActions must never overlap');
      assert.equal(server.inputTimeline.length, 6, 'Expected 3 performActions + 3 releaseActions');
      const pairs = [];
      for (let i = 0; i < server.inputTimeline.length; i += 2) {
        const perf = server.inputTimeline[i];
        const rel = server.inputTimeline[i + 1];
        assert.equal(perf.method, 'input.performActions');
        assert.equal(rel.method, 'input.releaseActions');
        assert.equal(perf.context, rel.context, 'releaseActions must match the preceding performActions context');
        assert.ok(perf.endMs <= rel.startMs + 0.5, 'releaseActions must start after performActions completes');
        if (i > 0) {
          const prevRel = server.inputTimeline[i - 1];
          assert.ok(prevRel.endMs <= perf.startMs + 0.5, 'Next performActions must wait until previous releaseActions completes');
        }
        pairs.push({ context: perf.context, performStartMs: perf.startMs, releaseEndMs: rel.endMs });
      }

      // Verify pure page snapshot on tabC ran while input ops were active (not blocked by input lock)
      const tabCTarget = await lane.resolveTarget('snapshot', { browserTab: tabC }, defaultCtx);
      const snapCOp = server.pageOpTimeline.find(op => op.context === tabCTarget.generation && op.method === 'script.callFunction');
      assert.ok(snapCOp, 'Expected tabC snapshot telemetry');
      const inputWindowStart = server.inputTimeline[0].startMs;
      const inputWindowEnd = server.inputTimeline.at(-1).endMs;
      const purePageOverlappedInput = snapCOp.startMs < inputWindowEnd && snapCOp.endMs > inputWindowStart;
      assert.equal(purePageOverlappedInput, true, 'Pure page op on another tab should overlap with input window');

      // Verify error in input.performActions STILL completes releaseActions before next tab starts input
      server.inputTimeline.length = 0;
      server.peakConcurrentInputOps = 0;
      const targetA = await lane.resolveTarget('click', { elementId: btnA }, defaultCtx);
      server.failNextPerformForContext.add(targetA.generation);
      const [failedClick, nextKey] = await Promise.allSettled([
        lane.run('click', { elementId: btnA }, defaultCtx),
        delay(10).then(() => lane.run('keypress', { browserTab: tabB, keys: ['b'] }, defaultCtx)),
      ]);
      assert.equal(failedClick.status, 'rejected');
      assert.equal(nextKey.status, 'fulfilled');
      assert.equal(server.peakConcurrentInputOps, 1);
      assert.equal(server.inputTimeline.length, 4);
      assert.equal(server.inputTimeline[0].method, 'input.performActions');
      assert.equal(server.inputTimeline[0].failed, true);
      assert.equal(server.inputTimeline[1].method, 'input.releaseActions');
      assert.equal(server.inputTimeline[1].context, server.inputTimeline[0].context);
      assert.equal(server.inputTimeline[2].method, 'input.performActions');
      assert.ok(server.inputTimeline[1].endMs <= server.inputTimeline[2].startMs + 0.5);

      // Verify cancellation mid-input STILL completes releaseActions before next tab starts input
      server.inputTimeline.length = 0;
      server.peakConcurrentInputOps = 0;
      server.performDelayMs = 60;
      const cancelInputA = new AbortController();
      const [cancelledInputA, nextInputB] = await Promise.allSettled([
        lane.run('keypress', { browserTab: tabA, keys: ['x'] }, { ...defaultCtx, signal: cancelInputA.signal }),
        delay(10).then(() => {
          setTimeout(() => cancelInputA.abort(), 15);
          return lane.run('keypress', { browserTab: tabB, keys: ['y'] }, defaultCtx);
        }),
      ]);
      server.performDelayMs = 35;
      assert.equal(cancelledInputA.status, 'rejected');
      assert.match(cancelledInputA.reason.message, /COMPUTER_USE_CANCELLED/);
      assert.equal(nextInputB.status, 'fulfilled');
      assert.equal(nextInputB.value.meta.ok, true);
      assert.equal(server.peakConcurrentInputOps, 1);
      assert.equal(server.inputTimeline.length, 4);
      assert.equal(server.inputTimeline[0].method, 'input.performActions');
      assert.equal(server.inputTimeline[1].method, 'input.releaseActions');
      assert.equal(server.inputTimeline[1].context, server.inputTimeline[0].context);
      assert.equal(server.inputTimeline[2].method, 'input.performActions');
      assert.equal(server.inputTimeline[3].method, 'input.releaseActions');
      assert.ok(server.inputTimeline[1].endMs <= server.inputTimeline[2].startMs + 0.5);

      const health = await lane.health();
      assert.equal(health.concurrency.inputIsolation, false);
      assert.equal(health.concurrency.serialScope.inputOps, 'session');
      assert.ok(health.concurrency.degradations.includes('input_release_session_serial'));

      metrics.scenarios.pairedInputReleaseSerialization = {
        passed: true,
        peakConcurrentInputOps: server.peakConcurrentInputOps,
        pairedTransitionsVerified: pairs.length,
        errorRecoveryReleasePaired: true,
        cancelMidInputReleasePaired: true,
        purePageOverlappedInputWindow: purePageOverlappedInput,
        inputSerialScope: health.concurrency.serialScope.inputOps,
      };
    } finally {
      await lane.shutdown();
      await server.close();
    }
  }

  // =========================================================================
  // Scenario 5: External WCU_BROWSER_BIDI_URL non-preemption, kept profile lock,
  //             and legacy Gecko capability degradation reporting
  // =========================================================================
  {
    // 5a: Shared external WCU_BROWSER_BIDI_URL endpoint (modern without createUserContext)
    const extServer = new FakeBidiServer({
      browserVersion: '158.0',
      supportsGetUserContexts: true,
      supportsCreateUserContext: false,
      initialTabs: [{ context: 'ext-pre-1', url: 'https://external.test/keep', title: 'PreExisting' }],
    });
    const extEndpoint = await extServer.listen();
    const lane1 = new BrowserLane({ env: { WCU_BROWSER_BIDI_URL: extEndpoint }, desktop: noDesktop });
    const lane2 = new BrowserLane({ env: { WCU_BROWSER_BIDI_URL: extEndpoint }, desktop: noDesktop });

    let externalMetrics;
    try {
      const def1 = ctx('default');
      const listed1 = await lane1.listWindows(def1);
      const extPreRef = listed1.browsers[0].tabs[0].id;
      assert.equal(extServer.sessionNewCount, 1);

      // Second controller must be rejected without preempting or ending lane1's session
      await assert.rejects(lane2.listWindows(ctx('default', { connectionId: 'conn-2' })), /Maximum number of active sessions/);
      assert.equal(extServer.rejectedSessionNewCount, 1);
      assert.equal(extServer.sessionEndCount, 0, 'Rejected client must never call session.end');
      assert.equal(extServer.browserCloseCount, 0, 'Rejected client must never call browser.close');

      const health2Blocked = await lane2.health();
      assert.ok(health2Blocked.concurrency.degradations.includes('external_session_busy_not_preempted'));

      // Lane 1's session and pre-existing external tab remain completely intact
      const snapPre = await lane1.run('snapshot', { browserTab: extPreRef }, def1);
      assert.equal(snapPre.meta.ok, true);
      assert.match(snapPre.text, /PreExisting/);

      // Named workspace on external endpoint without createUserContext degrades without spawning local processes
      const extNamed = ctx('ext-worker');
      const extOpened = await lane1.run('set_value', { elementId: 'new-tab', value: 'https://external.test/ws?title=WsTab' }, extNamed);
      assert.equal(extOpened.meta.ok, true);
      assert.equal(lane1.bidiWorkspaceLanes.size, 0, 'External endpoint must never spawn local fallback processes');
      await lane1.closeWorkspace(extNamed);
      assert.equal(extServer.contexts.has('ext-pre-1'), true, 'Closing named workspace must preserve pre-existing external tabs');

      const health1 = await lane1.health();
      assert.equal(health1.concurrency.sessionMode, 'external-endpoint');
      assert.equal(health1.concurrency.processFallbackAvailable, false);
      assert.equal(health1.concurrency.serialScope.session, 'single-external-session');
      assert.ok(health1.concurrency.degradations.includes('external_endpoint_single_session'));
      assert.ok(health1.concurrency.degradations.includes('external_endpoint_no_process_fallback'));
      assert.ok(health1.concurrency.degradations.includes('user_context_unsupported'));

      // Shutdown lane1 sends session.end only (never browser.close), allowing lane2 to connect cleanly
      await lane1.shutdown();
      assert.equal(extServer.sessionEndCount, 1);
      assert.equal(extServer.browserCloseCount, 0);
      assert.equal(extServer.contexts.has('ext-pre-1'), true);

      const listed2 = await lane2.listWindows(ctx('default', { connectionId: 'conn-2' }));
      assert.equal(listed2.browsers[0].tabs.length, 1);
      await lane2.shutdown();
      assert.equal(extServer.sessionEndCount, 2);
      assert.equal(extServer.browserCloseCount, 0);

      externalMetrics = {
        nonPreemptionVerified: true,
        rejectedSessionNewCount: extServer.rejectedSessionNewCount,
        browserCloseCount: extServer.browserCloseCount,
        sessionEndCount: extServer.sessionEndCount,
        preExistingTabPreserved: extServer.contexts.has('ext-pre-1'),
        serialScope: health1.concurrency.serialScope,
        degradations: health1.concurrency.degradations,
      };
    } finally {
      await lane1.shutdown();
      await lane2.shutdown();
      await extServer.close();
    }

    // 5b: Legacy Gecko (version 115.0, missing userContext APIs) degrades to session-wide serialization
    const legacyServer = new FakeBidiServer({
      browserVersion: '115.10.0esr',
      supportsGetUserContexts: false,
      supportsCreateUserContext: false,
      pageOpDelayMs: 35,
    });
    const legacyEndpoint = await legacyServer.listen();
    const legacyLane = new BrowserLane({ env: { WCU_BROWSER_BIDI_URL: legacyEndpoint }, desktop: noDesktop });

    let legacyMetrics;
    try {
      const defLegacy = ctx('default');
      const lA = await legacyLane.run('set_value', { elementId: 'new-tab', value: 'https://legacy.test/a?title=LegA' }, defLegacy);
      const lB = await legacyLane.run('set_value', { elementId: 'new-tab', value: 'https://legacy.test/b?title=LegB' }, defLegacy);
      legacyServer.peakConcurrentPageOps = 0;
      legacyServer.pageOpTimeline.length = 0;

      const [rA, rB] = await Promise.all([
        legacyLane.run('snapshot', { browserTab: lA.meta.opened.id }, defLegacy),
        legacyLane.run('snapshot', { browserTab: lB.meta.opened.id }, defLegacy),
      ]);
      assert.equal(rA.meta.ok, true);
      assert.equal(rB.meta.ok, true);
      assert.equal(legacyServer.peakConcurrentPageOps, 1, 'Legacy Gecko must strictly serialize across tabs');

      const lOps = legacyServer.pageOpTimeline.filter(op => op.method === 'script.callFunction');
      assert.equal(lOps.length, 2);
      assert.ok(lOps[0].endMs <= lOps[1].startMs + 0.5, 'Legacy Gecko page ops must not overlap');

      const legacyHealth = await legacyLane.health();
      assert.equal(legacyHealth.concurrency.perTabConcurrency, false);
      assert.equal(legacyHealth.concurrency.serialScope.pageOps, 'session');
      assert.equal(legacyHealth.concurrency.serialScope.inputOps, 'session');
      assert.ok(legacyHealth.concurrency.degradations.includes('legacy_gecko_version'));
      assert.ok(legacyHealth.concurrency.degradations.includes('user_context_unsupported'));

      legacyMetrics = {
        browserVersion: legacyHealth.concurrency.browserVersion,
        perTabConcurrency: legacyHealth.concurrency.perTabConcurrency,
        measuredPeakPageOps: legacyServer.peakConcurrentPageOps,
        serialScope: legacyHealth.concurrency.serialScope,
        degradations: legacyHealth.concurrency.degradations,
      };
    } finally {
      await legacyLane.shutdown();
      await legacyServer.close();
    }

    // 5c: Concurrent-probe-rejecting endpoint degrades to session-wide serialization
    const probeRejectServer = new FakeBidiServer({
      browserVersion: '158.0',
      rejectConcurrentCommands: true,
    });
    const probeRejectEndpoint = await probeRejectServer.listen();
    const probeRejectLane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: probeRejectEndpoint } });
    let probeRejectMetrics;
    try {
      await probeRejectLane.ensure();
      const health = await probeRejectLane.health();
      assert.equal(health.concurrency.perTabConcurrency, false);
      assert.equal(health.concurrency.serialScope.pageOps, 'session');
      assert.ok(health.concurrency.degradations.includes('concurrent_probe_failed'));
      probeRejectMetrics = {
        perTabConcurrency: health.concurrency.perTabConcurrency,
        serialScope: health.concurrency.serialScope,
        degradations: health.concurrency.degradations,
      };
    } finally {
      await probeRejectLane.shutdown();
      await probeRejectServer.close();
    }

    // 5d: Kept profile occupancy lock protection + unscoped default single-session compatibility
    const keptAppExe = makeMockGeckoApp(path.join(tempRoot, 'app-kept'), { version: '158.0' });
    const keptRoot = path.join(tempRoot, 'profiles-kept');
    let keptSpawns = 0;
    const keptSpawnImpl = (_exe, args, options) => {
      keptSpawns++;
      return spawn(process.execPath, [FAKE_SERVER_SCRIPT, '--version=158.0', ...args], options);
    };
    const keptLane = new BrowserLane({
      env: {
        WCU_BROWSER_APP: 'firefox',
        WCU_BROWSER_EXE: keptAppExe,
        WCU_BROWSER_HEADLESS: '1',
        WCU_BROWSER_SIGNIN: '1',
        WCU_BROWSER_PROFILE: keptRoot,
        WCU_BROWSER_DOWNLOADS: path.join(tempRoot, 'downloads-kept'),
      },
      controlDirectory: path.join(tempRoot, 'ctrl-kept'),
      desktop: noDesktop,
      bidiOptions: { spawnImpl: keptSpawnImpl, policy: async () => null },
    });
    let keptMetrics;
    try {
      // Unscoped default single-session call (no connectionId / no browserSession) preserves raw 16-hex tab IDs
      const opened = await keptLane.run('set_value', { elementId: 'new-tab', value: 'https://kept.test/?title=KeptDefault' });
      assert.equal(opened.meta.ok, true);
      assert.match(opened.meta.opened.id, /^t[0-9a-f]{16}$/, 'Default unscoped BiDi call must keep 16-hex tab IDs');
      assert.equal(keptSpawns, 1);

      // Second launch on the same kept profile must be blocked by wcu-bidi-owner lock without spawning
      await assert.rejects(
        launchGecko({
          executable: keptAppExe,
          root: keptRoot,
          keep: true,
          spawnImpl: keptSpawnImpl,
          policy: async () => null,
        }),
        /BROWSER_PROFILE_BUSY/,
      );
      assert.equal(keptSpawns, 1, 'Blocked kept profile launch must never spawn a second process');

      const keptHealth = await keptLane.health();
      assert.equal(keptHealth.concurrency.sessionMode, 'owned-kept-profile');
      assert.equal(keptHealth.concurrency.profileLockProtected, true);
      assert.ok(keptHealth.concurrency.degradations.includes('kept_profile_single_process_lock'));

      keptMetrics = {
        profileLockProtected: true,
        secondLaunchBlockedWithoutSpawn: keptSpawns === 1,
        defaultUnscopedTabIdCompatible: /^t[0-9a-f]{16}$/.test(opened.meta.opened.id),
        serialScope: keptHealth.concurrency.serialScope,
        degradations: keptHealth.concurrency.degradations,
      };
    } finally {
      await keptLane.shutdown();
    }

    metrics.scenarios.externalEndpointKeptProfileAndLegacyDegradation = {
      passed: true,
      externalEndpoint: externalMetrics,
      legacyGecko: legacyMetrics,
      concurrentProbeFallback: probeRejectMetrics,
      keptProfile: keptMetrics,
    };
  }

  metrics.passed = true;
  metrics.durationMs = Math.round(performance.now() - startedAt);
  console.log(JSON.stringify(metrics, null, 2));
} finally {
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
