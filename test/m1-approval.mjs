// M1 W1 Acceptance Test: standalone approval adapter.
// Uses mocked elicitation and native helper spawners so zero real GUI windows
// or physical desktop operations occur on a shared Windows host.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  approvalPromptStrings,
  computeApprovalDeadline,
  createApprovalManager,
  isInteractiveDesktopAvailable,
} from '../mcp/approval.mjs';
import { createPreAuthStore } from '../mcp/control-channel.mjs';
import { consumeGrantSnapshot } from '../mcp/policy.mjs';
import { DEFAULT_CONFIG } from '../mcp/settings-schema.mjs';
import { DesktopArbiter } from '../mcp/desktop-arbiter.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const startedAt = Date.now();
const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-m1-approval-'));
const checks = [];

async function check(name, matrixIds, fn) {
  const t0 = Date.now();
  await fn();
  checks.push({ name, matrixIds, passed: true, durationMs: Date.now() - t0 });
}

function makeConfig(overrides = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  for (const [section, value] of Object.entries(overrides)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && cfg[section] && typeof cfg[section] === 'object') {
      Object.assign(cfg[section], value);
    } else {
      cfg[section] = value;
    }
  }
  return cfg;
}

try {
  // 1. Hard deny never prompts even in full-access; standard allow passes; forged internal fields denied
  await check('hard-deny-precedence-and-forged-cred-rejection', ['C-168', 'C-169', 'C-170'], async () => {
    let promptCalls = 0;
    const mgr = createApprovalManager({
      getConfig: () => makeConfig({ policy: { approvalMode: 'full-access' } }),
      spawnHelper: () => { promptCalls++; throw new Error('must not prompt'); },
      isDesktopInteractive: () => true,
    });

    // Forged _wcuApproval in tool arguments is denied immediately
    const forged = await mgr.requestApproval({
      toolName: 'launch_app',
      args: { target: 'notepad.exe', _wcuApproval: 'fake' },
    });
    assert.equal(forged.approved, false);
    assert.equal(forged.code, 'WCU_POLICY_DENIED');

    // Command-host with arguments (cmd.exe /c ...) is hard denied even in full-access
    const cmdDeny = await mgr.requestApproval({
      toolName: 'launch_app',
      args: { target: 'cmd.exe', arguments: ['/c', 'whoami'] },
    });
    assert.equal(cmdDeny.approved, false);
    assert.equal(cmdDeny.code, 'WCU_POLICY_DENIED');

    // Cloud metadata URL is hard denied even in full-access
    const metaDeny = await mgr.requestApproval({
      toolName: 'set_value',
      args: { elementId: 'new-tab', value: 'http://169.254.169.254/latest/meta-data/' },
    });
    assert.equal(metaDeny.approved, false);
    assert.equal(metaDeny.code, 'WCU_POLICY_DENIED');

    // Standard read operation passes without prompting
    const allowed = await mgr.requestApproval({
      toolName: 'list_windows',
      args: {},
    });
    assert.equal(allowed.approved, true);
    assert.equal(allowed.status, 'allowed');
    assert.equal(promptCalls, 0);
  });

  // 2. Per-requirement whitelisting: whitelisted requirement passes alone, mixed batch still prompts!
  await check('per-requirement-whitelist-and-partial-bypass', ['C-169', 'ENV-018', 'ENV-019', 'ENV-020', 'ENV-021'], async () => {
    const allowedDir = path.join(scratch, 'allowed-files');
    const otherDir = path.join(scratch, 'other-files');
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    const allowedFile = path.join(allowedDir, 'doc.html');
    const blockedFile = path.join(otherDir, 'secret.txt');
    writeFileSync(allowedFile, '<p>ok</p>', 'utf8');
    writeFileSync(blockedFile, 'secret', 'utf8');

    let promptCount = 0;
    const mgr = createApprovalManager({
      getConfig: () => makeConfig({
        policy: { allowedLaunchPrograms: ['notepad.exe'] },
        browser: { allowedFileRoots: [allowedDir] },
      }),
      isDesktopInteractive: () => true,
      spawnHelper: () => {
        promptCount++;
        return { pid: 1001, promise: Promise.resolve({ decision: 'allow' }), kill: () => {} };
      },
    });

    // Whitelisted launch program skips prompt and mints single-use grant
    const launchRes = await mgr.requestApproval({
      toolName: 'launch_app',
      args: { target: 'notepad.exe', arguments: ['readme.txt'] },
    });
    assert.equal(launchRes.approved, true);
    assert.equal(launchRes.channel, 'whitelist');
    assert.ok(launchRes.grant);
    assert.equal(promptCount, 0);

    // Whitelisted file:// URL inside allowedFileRoots skips prompt
    const fileRes = await mgr.requestApproval({
      toolName: 'set_value',
      args: { elementId: 'new-tab', value: pathToFileURL(allowedFile).href },
    });
    assert.equal(fileRes.approved, true);
    assert.equal(fileRes.channel, 'whitelist');
    assert.equal(promptCount, 0);

    // Unwhitelisted file:// URL outside allowedFileRoots STILL prompts!
    const otherFileRes = await mgr.requestApproval({
      toolName: 'set_value',
      args: { elementId: 'new-tab', value: pathToFileURL(blockedFile).href },
    });
    assert.equal(otherFileRes.approved, true);
    assert.equal(otherFileRes.channel, 'native');
    assert.equal(promptCount, 1);

    // Mixed batch: whitelisted launch_app + unwhitelisted file:// URL -> MUST prompt!
    const mixedBatch = await mgr.requestApproval({
      toolName: 'batch',
      args: {
        steps: [
          { action: 'launch_app', arguments: { target: 'notepad.exe', arguments: ['a.txt'] } },
          { action: 'set_value', arguments: { elementId: 'new-tab', value: pathToFileURL(blockedFile).href } },
        ],
      },
    });
    assert.equal(mixedBatch.approved, true);
    assert.equal(mixedBatch.channel, 'native');
    assert.equal(promptCount, 2);
  });

  // 3. Elicitation allow/decline + progress heartbeats + NO cross-channel retry on explicit user decline + auto fallback when elicitation unavailable
  await check('elicitation-heartbeat-no-retry-on-decline-and-auto-fallback', ['C-169', 'C-170'], async () => {
    let nativeCalls = 0;
    const mgr = createApprovalManager({
      getConfig: () => makeConfig({ policy: { approvalChannel: 'auto', approvalTimeoutMs: 5000 } }),
      isDesktopInteractive: () => true,
      progressHeartbeatMs: 25,
      spawnHelper: payload => {
        nativeCalls++;
        assert.ok(payload.title && payload.allowLabel && payload.denyLabel);
        return { pid: 2002, promise: Promise.resolve({ decision: 'allow' }), kill: () => {} };
      },
    });

    // Elicitation accepts + emits progress heartbeats
    const progressEvents = [];
    const accepted = await mgr.requestApproval({
      toolName: 'launch_app',
      args: { target: 'calc.exe', arguments: ['/x'] },
      context: {
        capabilities: { elicitation: true },
        notifyProgress: ev => progressEvents.push(ev),
        elicit: async () => {
          await new Promise(r => setTimeout(r, 65));
          return { action: 'accept', content: { approved: true } };
        },
      },
    });
    assert.equal(accepted.approved, true);
    assert.equal(accepted.channel, 'elicitation');
    assert.ok(progressEvents.length >= 1, 'progress heartbeat sent while waiting');
    assert.equal(nativeCalls, 0);

    // Elicitation explicit decline MUST NOT retry on native helper!
    const declined = await mgr.requestApproval({
      toolName: 'launch_app',
      args: { target: 'calc.exe', arguments: ['/x'] },
      context: {
        capabilities: { elicitation: true },
        elicit: async () => ({ action: 'decline' }),
      },
    });
    assert.equal(declined.approved, false);
    assert.equal(declined.status, 'declined');
    assert.equal(declined.code, 'WCU_APPROVAL_DENIED');
    assert.equal(nativeCalls, 0, 'must not retry native helper after explicit user decline');

    // Elicitation unavailable in auto mode cleanly falls back to native helper
    const fallback = await mgr.requestApproval({
      toolName: 'launch_app',
      args: { target: 'calc.exe', arguments: ['/x'] },
      context: {
        capabilities: { elicitation: true },
        elicit: async () => {
          const err = new Error('Method not found');
          err.code = 'WCU_ELICITATION_UNSUPPORTED';
          throw err;
        },
      },
    });
    assert.equal(fallback.approved, true);
    assert.equal(fallback.channel, 'native');
    assert.equal(nativeCalls, 1);
  });

  // 4. Native display slot + pendingNativeConsent transitions + AbortSignal / StopBus / timeout kill & discard late reply
  await check('native-display-slot-consent-lifecycle-cancel-stop-timeout', ['C-169', 'C-170', 'C-165'], async () => {
    const consentTransitions = [];
    const arbiterCalls = [];
    let stopGeneration = 0;
    const stopListeners = new Set();
    const mockStopBus = {
      getGeneration: () => stopGeneration,
      isStopped: () => false,
      subscribe: fn => {
        stopListeners.add(fn);
        return () => stopListeners.delete(fn);
      },
      fireStop: () => {
        stopGeneration++;
        for (const fn of stopListeners) fn(stopGeneration);
      },
    };
    const mockArbiter = {
      async runTransaction(target, mode, ctx, execute) {
        arbiterCalls.push({ target, mode, attemptId: ctx.attemptId });
        return execute({ slot: 'mock-w2-slot' });
      },
    };

    // 4a. AbortSignal kills helper immediately and discards late allow reply
    let killed = false;
    let resolveLate;
    const ac = new AbortController();
    const mgrCancel = createApprovalManager({
      getConfig: () => makeConfig({ policy: { approvalChannel: 'native', approvalTimeoutMs: 5000 } }),
      desktopArbiter: mockArbiter,
      stopBus: mockStopBus,
      isDesktopInteractive: () => true,
      onConsentStateChange: st => consentTransitions.push(st ? st.state : 'cleared'),
      spawnHelper: () => ({
        pid: 3001,
        promise: new Promise(resolve => { resolveLate = resolve; }),
        kill: () => { killed = true; resolveLate?.({ decision: 'allow' }); },
      }),
    });

    const cancelPromise = mgrCancel.requestApproval({
      toolName: 'launch_app',
      args: { target: 'notepad.exe', arguments: ['a.txt'] },
      context: { signal: ac.signal },
    });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(mgrCancel.getActiveConsent()?.state, 'waiting');
    ac.abort();
    const cancelRes = await cancelPromise;
    assert.equal(killed, true, 'helper killed immediately on AbortSignal');
    assert.equal(cancelRes.approved, false);
    assert.equal(cancelRes.status, 'cancelled');
    assert.equal(mgrCancel.getActiveConsent(), null, 'consent state cleared after cancel');
    assert.equal(arbiterCalls[0].mode, 'approval');
    assert.ok(consentTransitions.includes('starting'));
    assert.ok(consentTransitions.includes('waiting'));
    assert.ok(consentTransitions.includes('cleared'));

    // 4b. StopBus event kills helper immediately and returns STOPPED
    let stopKilled = false;
    let resolveStopLate;
    const mgrStop = createApprovalManager({
      getConfig: () => makeConfig({ policy: { approvalChannel: 'native', approvalTimeoutMs: 5000 } }),
      desktopArbiter: mockArbiter,
      stopBus: mockStopBus,
      isDesktopInteractive: () => true,
      spawnHelper: () => ({
        pid: 3002,
        promise: new Promise(resolve => { resolveStopLate = resolve; }),
        kill: () => { stopKilled = true; resolveStopLate?.({ decision: 'allow' }); },
      }),
    });
    const stopPromise = mgrStop.requestApproval({
      toolName: 'launch_app',
      args: { target: 'notepad.exe', arguments: ['b.txt'] },
    });
    await new Promise(r => setTimeout(r, 20));
    mockStopBus.fireStop();
    const stopRes = await stopPromise;
    assert.equal(stopKilled, true);
    assert.equal(stopRes.approved, false);
    assert.equal(stopRes.status, 'stopped');
    assert.equal(stopRes.code, 'COMPUTER_USE_STOPPED_BY_USER');

    // 4c. Shared deadline (shorter callDeadlineMs) expires & kills helper
    let timeoutKilled = false;
    let resolveTimeoutLate;
    const mgrTimeout = createApprovalManager({
      getConfig: () => makeConfig({ policy: { approvalChannel: 'native', approvalTimeoutMs: 10000 } }),
      isDesktopInteractive: () => true,
      spawnHelper: () => ({
        pid: 3003,
        promise: new Promise(resolve => { resolveTimeoutLate = resolve; }),
        kill: () => { timeoutKilled = true; resolveTimeoutLate?.({ decision: 'allow' }); },
      }),
    });
    const timeoutRes = await mgrTimeout.requestApproval({
      toolName: 'launch_app',
      args: { target: 'notepad.exe', arguments: ['c.txt'] },
      context: { callDeadlineMs: Date.now() + 45 },
    });
    assert.equal(timeoutKilled, true);
    assert.equal(timeoutRes.approved, false);
    assert.equal(timeoutRes.status, 'timeout');
    assert.equal(computeApprovalDeadline({ now: 1000, approvalTimeoutMs: 45000, callDeadlineMs: 5000, clientDeadlineMs: 3000 }), 3000);
  });

  // 5. Headless fast WCU_APPROVAL_REQUIRED, b…:connect browser-native-allow fallback, CLI pre-auth,
  //    TOCTOU post-approval rejection, full-access workflow gate preservation, and single-use HMAC grant verification
  await check('headless-connect-preauth-toctou-and-single-use-hmac', ['C-168', 'C-169', 'C-170'], async () => {
    const preAuthStore = createPreAuthStore();
    const mgrHeadless = createApprovalManager({
      getConfig: () => makeConfig({ browser: { attachUser: true } }),
      preAuthStore,
      isDesktopInteractive: () => false,
    });

    // Headless normal launch_app fails fast with WCU_APPROVAL_REQUIRED
    const noChannel = await mgrHeadless.requestApproval({
      toolName: 'launch_app',
      args: { target: 'notepad.exe', arguments: ['x.txt'] },
    });
    assert.equal(noChannel.approved, false);
    assert.equal(noChannel.status, 'unavailable');
    assert.equal(noChannel.code, 'WCU_APPROVAL_REQUIRED');

    // Headless SSH check helper
    assert.equal(isInteractiveDesktopAvailable({ SSH_CONNECTION: '1.2.3.4 22 5.6.7.8 50000' }), false);

    // b…:connect with attachUser=true falls back to browser-native-allow when both channels unavailable
    const connectFallback = await mgrHeadless.requestApproval({
      toolName: 'set_value',
      args: { elementId: 'b8cc51ffe5a1770f:connect', value: 'connect' },
    });
    assert.equal(connectFallback.approved, true);
    assert.equal(connectFallback.status, 'browser-native-allow');
    assert.equal(connectFallback.channel, 'browser-native');

    // CLI pre-authorization bypasses headless UI unavailability and mints verifiable single-use HMAC grant!
    const launchArgs = { target: 'notepad.exe', arguments: ['preauth.txt'] };
    preAuthStore.submit({
      tool: 'launch_app',
      args: launchArgs,
      sessionId: 'sess-1',
      browserSession: 'default',
      stopGeneration: 0,
    });
    const preAuthRes = await mgrHeadless.requestApproval({
      toolName: 'launch_app',
      args: launchArgs,
      context: { sessionId: 'sess-1', browserSession: 'default' },
    });
    assert.equal(preAuthRes.approved, true);
    assert.equal(preAuthRes.channel, 'cli-preauth');
    assert.ok(preAuthRes.grant);

    // Verify grant with W4 policy.consumeGrantSnapshot (succeeds ONCE, replay fails!)
    const usedNonces = new Map();
    const ledgerFile = path.join(scratch, 'approval-ledger.json');
    const firstConsume = consumeGrantSnapshot(preAuthRes.grant, 'launch_app', launchArgs, mgrHeadless.approvalSecret, usedNonces, Date.now(), ledgerFile);
    assert.equal(firstConsume.ok, true);
    const replayConsume = consumeGrantSnapshot(preAuthRes.grant, 'launch_app', launchArgs, mgrHeadless.approvalSecret, usedNonces, Date.now(), ledgerFile);
    assert.equal(replayConsume.ok, false, 'single-use HMAC grant must reject replay');

    // Post-approval TOCTOU re-verification rejects target drift!
    const mgrToctou = createApprovalManager({
      getConfig: () => makeConfig({ policy: { approvalChannel: 'native' } }),
      isDesktopInteractive: () => true,
      spawnHelper: () => ({ pid: 4001, promise: Promise.resolve({ decision: 'allow' }), kill: () => {} }),
    });
    const drifted = await mgrToctou.requestApproval({
      toolName: 'launch_app',
      args: { target: 'notepad.exe', arguments: ['doc.txt'] },
      context: {
        reverifyTarget: async () => ({ ok: false, reason: 'WCU_APPROVAL_REQUIRED: file identity changed' }),
      },
    });
    assert.equal(drifted.approved, false);
    assert.equal(drifted.status, 'target-changed');
    assert.equal(drifted.code, 'WCU_APPROVAL_REQUIRED');

    // Full-access mode STILL prompts on workflow start_record gate!
    let workflowPrompted = false;
    const mgrFullAccess = createApprovalManager({
      getConfig: () => makeConfig({ policy: { approvalMode: 'full-access', approvalChannel: 'native' } }),
      isDesktopInteractive: () => true,
      spawnHelper: () => {
        workflowPrompted = true;
        return { pid: 4002, promise: Promise.resolve({ decision: 'deny' }), kill: () => {} };
      },
    });
    const wfRes = await mgrFullAccess.requestApproval({
      toolName: 'batch',
      args: { browserTab: 'b1:t1', testCase: { operation: 'start_record' } },
    });
    assert.equal(workflowPrompted, true, 'full-access must preserve workflow recording confirmation');
    assert.equal(wfRes.approved, false);
    assert.equal(wfRes.status, 'declined');

    // Guarded / strict mode + blockedHotkeys + zh/en/ru strings
    const mgrGuarded = createApprovalManager({
      getConfig: () => makeConfig({
        policy: {
          mode: 'guarded',
          approvalChannel: 'native',
          blockedHotkeys: ['Ctrl+Alt+Delete'],
        },
      }),
      isDesktopInteractive: () => true,
      spawnHelper: () => ({ pid: 4003, promise: Promise.resolve({ decision: 'deny' }), kill: () => {} }),
    });
    const blockedKey = await mgrGuarded.requestApproval({
      toolName: 'keypress',
      args: { keys: ['Alt', 'Ctrl', 'Delete'] },
    });
    assert.equal(blockedKey.approved, false);
    assert.equal(blockedKey.code, 'WCU_POLICY_DENIED');

    const guardedWrite = await mgrGuarded.requestApproval({
      toolName: 'click',
      args: { x: 10, y: 10 },
    });
    assert.equal(guardedWrite.approved, false);
    assert.equal(guardedWrite.status, 'declined');

    for (const loc of ['zh', 'en', 'ru']) {
      const s = approvalPromptStrings(loc);
      assert.equal(s.locale, loc);
      assert.ok(s.title && s.allow && s.deny);
    }
  });

  await check('native-display-slot-short-lease-with-legacy-contention', ['C-165', 'C-169', 'C-170'], async () => {
    const arbiter = Object.create(DesktopArbiter.prototype);
    const phases = [];
    const signal = new AbortController().signal;
    arbiter.runTransaction = async (_target, mode, _context, execute) => {
      assert.equal(mode, 'approval');
      phases.push('leased');
      await execute({ signal, legacyInputMutex: 'fixture',
        protectConsent: async () => phases.push('protected'), markConsentWaiting: async () => phases.push('waiting'),
        clearConsent: async () => phases.push('cleared') });
      phases.push('released');
    };
    let attempt = 0;
    const reply = await arbiter.runDesktopApprovalSlot({ signal, attemptId: 'fixture', deadline: Date.now() + 2000 }, () => {
      const attemptNumber = ++attempt;
      const response = Promise.withResolvers();
      return { identity: Promise.resolve({ pid: 42, started: '1' }), closed: Promise.resolve(), promise: response.promise,
        kill() {}, show(mutex) {
          assert.equal(mutex, 'fixture');
          phases.push('display');
          return new Promise(resolve => setImmediate(() => {
            assert.equal(phases.at(-1), 'display');
            phases.push('shown');
            resolve();
            setImmediate(() => {
              assert.equal(phases.at(-1), 'released');
              response.resolve({ decision: attemptNumber === 1 ? 'busy' : 'allow' });
            });
          }));
        } };
    });
    assert.equal(reply.decision, 'allow');
    const cycle = ['leased', 'protected', 'display', 'shown', 'waiting', 'released', 'cleared'];
    assert.deepEqual(phases, [...cycle, ...cycle]);
  });

  const report = {
    suite: 'm1-approval',
    passed: true,
    version: pkg.version,
    env: { platform: process.platform, node: process.version },
    durationMs: Date.now() - startedAt,
    checks,
  };
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  const report = {
    suite: 'm1-approval',
    passed: false,
    version: pkg.version,
    env: { platform: process.platform, node: process.version },
    durationMs: Date.now() - startedAt,
    error: error instanceof Error ? error.stack || error.message : String(error),
    checks,
  };
  console.error(JSON.stringify(report, null, 2));
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
