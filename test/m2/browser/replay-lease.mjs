// M2 Offline B<->F Replay Lease & Recording Broker Regression Suite
// Covers contracts-m2.md §7:
// - withExclusiveTarget facade & replay.acquire/step/assert/capture/release
// - Non-negative integer documentVersion enforcement & document-change rejection
// - Saved v2 & DevTools-imported replay WITHOUT recordingId
// - Personal MV3 replay personalGrant binding & Broker-computed allowRisky (ignores caller allowRisky!)
// - Exact 26 ReplayStepName allowlist (rejects arbitrary CDP methods)
// - Exclusive lock semantics (rejects concurrent write, waits for active read)
// - needsDesktop lock order & mid-lease non-blocking tryAcquire
// - Lease expiration (WCU_REPLAY_LEASE_EXPIRED), StopBus, cross-scope rejection, closeScope cleanup
// - Broker recording.start/stop draft write & owner mismatch protection
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  REPLAY_STEP_NAMES,
  withExclusiveTarget,
} from '../../../mcp/browser-broker-domain.mjs';
import { getDraft } from '../../../mcp/workflow-recorder.mjs';
import {
  connectMockMv3Extension,
  createMockCdpServer,
  createMockDesktopService,
  createMockStopBus,
  createTestBrowserDomain,
  makeCtx,
  makeScope,
} from './helpers.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-browser-replay-'));
const pipe = `\\\\.\\pipe\\wcu-m2-replay-test-${randomBytes(8).toString('hex')}`;
const secretFile = path.join(root, 'secret');
const secret = randomBytes(32);
await writeFile(secretFile, secret);

const paths = {
  dataRoot: root,
  controlRoot: path.join(root, 'control'),
  logsDir: path.join(root, 'logs'),
  userTabsFile: path.join(root, 'user-tabs.json'),
  browserProfileDir: path.join(root, 'agent-browser'),
  browserDownloadsDir: path.join(root, 'downloads'),
  testCasesDir: path.join(root, 'test-cases'),
};

const readGates = new Map();
const dedicatedCdp = await createMockCdpServer({
  headless: false, // visible so mid-lease native desktop step exercises tryAcquire!
  product: 'Chrome/134.0.0.0',
  initialTabs: [
    { targetId: 'ded-tab-1', title: 'Dedicated App', url: 'https://erp.example.test/form' },
  ],
  async onCommand({ method, sessionId, sessions }) {
    if (method === 'Accessibility.getFullAXTree' && sessionId) {
      const tid = sessions.get(sessionId);
      const gate = readGates.get(tid);
      if (gate) {
        gate.enter?.();
        await gate.release;
      }
    }
    return undefined;
  },
});

const stopBus = createMockStopBus();
const desktop = createMockDesktopService({ busy: false });
const { handler, adapter } = await createTestBrowserDomain({
  config: { browser: { enabled: true } },
  env: {
    NODE_ENV: 'test',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_BROWSER_HEADLESS: '0',
    WCU_BROWSER_EXTENSION_PIPE: pipe,
    WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
    WCU_USER_TABS_FILE: paths.userTabsFile,
    WCU_TEST_CASE_DIR: paths.testCasesDir,
  },
  paths,
  desktop,
  stopBus,
});

const CAPS = { computerUse: true, browser: true };
const DIGEST = createHash('sha256').update('workflow-v2-sample').digest('hex');
const emptyGrants = (extra = {}) => ({
  launches: [], fileUrls: [], connectTargets: [], userTabs: [],
  uploads: [], workflows: [], workflowActions: [], guardedActions: [],
  ...extra,
});
const waitFor = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await delay(25);
  }
  throw new Error('Timed out waiting for condition');
};

let ext = null;
try {
  assert.equal(REPLAY_STEP_NAMES.length, 26, 'Exact 26 ReplayStepName enum entries per contracts-m2.md §7');
  await handler.lane.extensionReady;

  // Connect dedicated Chromium protocol double & MV3 extension protocol double.
  const dedBrowser = await handler.lane.connect({
    key: 'bded0001',
    url: dedicatedCdp.wsUrl,
    name: 'Chrome (agent)',
    source: 'agent',
  }, 5000);
  dedBrowser.headless = false;
  await handler.lane.pages(dedBrowser);

  ext = connectMockMv3Extension({
    pipe,
    secret,
    profile: 'replay-ext-profile',
    initialTabs: [
      { targetId: 'ext-replay-1', title: 'Personal ERP', url: 'https://erp.example.test/order', documentVersion: 3 },
    ],
  });
  await ext.connected;

  const scopeA = makeScope('replay-conn-a', null);
  const scopeB = makeScope('replay-conn-b', null);

  const listA = await waitFor(async () => {
    const l = await adapter.request('browser', 'discovery.list', { sessionCapabilities: CAPS }, makeCtx(scopeA));
    return l.tabs.some(t => t.title === 'Personal ERP') && l.tabs.some(t => t.title === 'Dedicated App') ? l : null;
  });
  const dedTabPublic = listA.tabs.find(t => t.title === 'Dedicated App');
  const extTabPublic = listA.tabs.find(t => t.title === 'Personal ERP');
  assert.equal(dedTabPublic.documentVersion, 0, 'Non-extension tab initializes documentVersion at 0');
  assert.equal(extTabPublic.documentVersion, 3, 'MV3 extension tab reports extension documentVersion');

  const dedApproval = await adapter.request('browser', 'target.resolveApproval', {
    name: 'windows_computer_use_snapshot',
    arguments: { browserTab: dedTabPublic.id },
    sessionCapabilities: CAPS,
  }, makeCtx(scopeA));
  const dedTarget = dedApproval.targetRef;
  assert.equal(dedTarget.documentVersion, 0);

  // 1. Saved v2 / DevTools-imported replay WITHOUT recordingId!
  for (const badDocVersion of [-1, 1.5, '0', null, undefined]) {
    await assert.rejects(
      adapter.request('browser', 'replay.acquire', {
        target: { ...dedTarget, documentVersion: badDocVersion },
        workflowName: 'devtools-imported-checkout',
        revision: 'rev-1',
        digest: DIGEST,
        grants: null,
        sessionCapabilities: CAPS,
        needsDesktop: false,
      }, makeCtx(scopeA)),
      /INVALID_ARGUMENTS/,
      `documentVersion=${String(badDocVersion)} must be rejected`,
    );
  }

  let capturedPng = null;
  await withExclusiveTarget(
    adapter,
    {
      target: dedTarget,
      workflowName: 'devtools-imported-checkout',
      revision: 'rev-1',
      digest: DIGEST,
      // recordingId intentionally OMITTED for saved v2 / DevTools-imported replay!
      grants: null,
      sessionCapabilities: CAPS,
      needsDesktop: false,
    },
    makeCtx(scopeA),
    async lease => {
      assert.ok(lease.leaseId);
      assert.equal(lease.target.documentVersion, 0);

      // Concurrent external write on the SAME tab must immediately fail COMPUTER_USE_BUSY!
      await assert.rejects(
        adapter.request('browser', 'tool.call', {
          name: 'windows_computer_use_click',
          arguments: { browserTab: dedTabPublic.id, x: 20, y: 20 },
          grants: null,
          sessionCapabilities: CAPS,
        }, makeCtx(scopeA)),
        /COMPUTER_USE_BUSY/,
        'External write on leased tab must immediately fail COMPUTER_USE_BUSY',
      );

      // Another scope trying to touch this leaseId fails WCU_BROKER_SCOPE!
      await assert.rejects(
        adapter.request('browser', 'replay.assert', {
          leaseId: lease.leaseId,
          expectedDocumentVersion: 0,
        }, makeCtx(scopeB)),
        /WCU_BROKER_SCOPE/,
      );

      await lease.assertDocumentVersion(0);

      // Arbitrary CDP methods strictly denied!
      for (const badMethod of ['Runtime.evaluate', 'Page.addScriptToEvaluateOnNewDocument', 'WCU.workflowFocus', 'WCU.workflowResolveTarget']) {
        await assert.rejects(
          lease.step({ index: 0, workflowStepIndex: null, name: badMethod, arguments: {}, expectedDocumentVersion: 0 }),
          /WCU_POLICY_DENIED/,
          `${badMethod} must be denied`,
        );
      }

      // Valid dedicated replay helpers with workflowStepIndex: null and strictly increasing index:
      const st = await lease.step({ index: 0, workflowStepIndex: null, name: 'tab.state', arguments: {}, expectedDocumentVersion: 0 });
      assert.equal(st.result.origin, 'https://erp.example.test');
      assert.equal(st.documentVersion, 0);

      // Duplicate / non-increasing index rejected!
      await assert.rejects(
        lease.step({ index: 0, workflowStepIndex: null, name: 'tab.state', arguments: {}, expectedDocumentVersion: 0 }),
        /INVALID_ARGUMENTS/,
      );
      // Action step with workflowStepIndex: null rejected!
      await assert.rejects(
        lease.step({ index: 1, workflowStepIndex: null, name: 'navigate', arguments: { url: 'https://erp.example.test/step2' }, expectedDocumentVersion: 0 }),
        /INVALID_ARGUMENTS/,
      );

      const sel = await lease.step({ index: 1, workflowStepIndex: null, name: 'selector.resolve', arguments: { selector: '#search' }, expectedDocumentVersion: 0 });
      assert.equal(sel.result.found, true);
      assert.equal(sel.result.status, 'found');
      assert.equal(sel.result.count, 1);
      assert.equal(sel.result.ambiguous, false);
      assert.equal(sel.result.tagName, 'input');
      assert.equal(sel.result.backendNodeId, 201);

      const inspIn = await lease.step({ index: 2, workflowStepIndex: null, name: 'input.inspect', arguments: { backendNodeId: 201 }, expectedDocumentVersion: 0 });
      assert.equal(inspIn.result.sensitive, false);

      const inspClick = await lease.step({ index: 3, workflowStepIndex: null, name: 'click.inspect', arguments: { backendNodeId: 201 }, expectedDocumentVersion: 0 });
      assert.equal(inspClick.result.risky, false);

      const pub = await lease.step({ index: 4, workflowStepIndex: null, name: 'element.publish', arguments: { backendNodeId: 201 }, expectedDocumentVersion: 0 });
      assert.match(pub.result.elementId, /^t[0-9a-z]+:\d+$/);

      // Expected navigate advances integer documentVersion from 0 -> 1!
      const nav = await lease.step({ index: 5, workflowStepIndex: 0, name: 'navigate', arguments: { url: 'https://erp.example.test/step2' }, expectedDocumentVersion: 0 });
      assert.equal(nav.documentVersion, 1, 'Expected navigate increments integer documentVersion');

      // Capture screenshot under lease!
      const cap = await lease.capture({ options: { maxWidth: 640 }, expectedDocumentVersion: 1 });
      assert.equal(cap.documentVersion, 1);
      capturedPng = Buffer.from(cap.result.base64, 'base64');
      assert.equal(capturedPng.toString('ascii', 1, 4), 'PNG');

      // Unexpected mid-replay document change rejects with WORKFLOW_DOCUMENT_CHANGED!
      dedicatedCdp.navigateWithinDocument('ded-tab-1', 'https://erp.example.test/unexpected');
      await delay(20);
      await assert.rejects(
        lease.assertDocumentVersion(1),
        /WORKFLOW_DOCUMENT_CHANGED/,
      );
      await assert.rejects(
        lease.step({ index: 6, workflowStepIndex: null, name: 'tab.state', arguments: {}, expectedDocumentVersion: 1 }),
        /WORKFLOW_DOCUMENT_CHANGED/,
      );
    },
  );
  assert.ok(capturedPng);
  // After withExclusiveTarget finishes, lease is released and external call succeeds!
  const afterLeaseSnap = await adapter.request('browser', 'tool.call', {
    name: 'windows_computer_use_snapshot',
    arguments: { browserTab: dedTabPublic.id },
    grants: null,
    sessionCapabilities: CAPS,
  }, makeCtx(scopeA));
  assert.equal(afterLeaseSnap.isError, undefined);

  // 2. Active read drains before replay.acquire enters!
  const readStarted = Promise.withResolvers();
  const readRelease = Promise.withResolvers();
  readGates.set('ded-tab-1', { enter: () => readStarted.resolve(), release: readRelease.promise });
  const activeRead = adapter.request('browser', 'tool.call', {
    name: 'windows_computer_use_snapshot',
    arguments: { browserTab: dedTabPublic.id },
    grants: null,
    sessionCapabilities: CAPS,
  }, makeCtx(scopeA));
  await readStarted.promise;
  let replayAcquired = false;
  const freshDedTarget = (await adapter.request('browser', 'target.resolveApproval', {
    name: 'windows_computer_use_snapshot',
    arguments: { browserTab: dedTabPublic.id },
    sessionCapabilities: CAPS,
  }, makeCtx(scopeA))).targetRef;
  const waitingAcquire = adapter.request('browser', 'replay.acquire', {
    target: freshDedTarget,
    workflowName: 'drain-read-test',
    revision: 'rev-1',
    digest: DIGEST,
    grants: null,
    sessionCapabilities: CAPS,
    needsDesktop: false,
  }, makeCtx(scopeA)).then(r => { replayAcquired = true; return r; });
  await delay(40);
  assert.equal(replayAcquired, false, 'replay.acquire waits while active read is in flight');
  readGates.delete('ded-tab-1');
  readRelease.resolve();
  const [, acquiredAfterRead] = await Promise.all([activeRead, waitingAcquire]);
  assert.equal(replayAcquired, true);
  await adapter.request('browser', 'replay.release', { leaseId: acquiredAfterRead.leaseId, outcome: 'ok' }, makeCtx(scopeA));

  // 3. Personal MV3 extension replay: personalGrant binding + Broker-computed allowRisky (ignores caller allowRisky!)
  const extApproval = await adapter.request('browser', 'target.resolveApproval', {
    name: 'windows_computer_use_snapshot',
    arguments: { browserTab: extTabPublic.id },
    sessionCapabilities: CAPS,
  }, makeCtx(scopeA));
  const extTarget = extApproval.targetRef;
  const extPolicyTab = extApproval.policyTabs[extTabPublic.id];
  assert.equal(extTarget.documentVersion, 3);

  // Missing personalGrant on extension tab -> WCU_POLICY_DENIED!
  await assert.rejects(
    adapter.request('browser', 'replay.acquire', {
      target: extTarget,
      workflowName: 'personal-order',
      revision: 'rev-2',
      digest: DIGEST,
      grants: null,
      sessionCapabilities: CAPS,
      needsDesktop: false,
    }, makeCtx(scopeA)),
    /WCU_POLICY_DENIED/,
  );

  const validPersonalGrant = {
    operation: 'run',
    name: 'personal-order',
    digest: DIGEST,
    expectedOrigin: 'https://erp.example.test',
    allowedOrigin: 'https://erp.example.test',
    riskySteps: [2], // ONLY workflowStepIndex 2 is approved as risky!
    personalReplay: true,
    browserSource: 'extension',
    tabKey: extTabPublic.id,
    browserKey: extPolicyTab.browserKey,
    connectionId: extPolicyTab.connectionId,
    tabGeneration: extPolicyTab.tabGeneration,
    tabOrigin: 'https://erp.example.test',
    documentVersion: 3,
  };

  // Tampered personalGrant (wrong digest / wrong origin / missing in grants.workflows) -> WCU_POLICY_DENIED!
  await assert.rejects(
    adapter.request('browser', 'replay.acquire', {
      target: extTarget,
      workflowName: 'personal-order',
      revision: 'rev-2',
      digest: DIGEST,
      grants: emptyGrants(), // workflow NOT in grants!
      personalGrant: validPersonalGrant,
      sessionCapabilities: CAPS,
      needsDesktop: false,
    }, makeCtx(scopeA)),
    /WCU_POLICY_DENIED/,
  );
  await assert.rejects(
    adapter.request('browser', 'replay.acquire', {
      target: extTarget,
      workflowName: 'personal-order',
      revision: 'rev-2',
      digest: DIGEST,
      grants: emptyGrants({ workflows: [{ ...validPersonalGrant, riskySteps: [] }] }), // mismatch with personalGrant!
      personalGrant: validPersonalGrant,
      sessionCapabilities: CAPS,
      needsDesktop: false,
    }, makeCtx(scopeA)),
    /WCU_POLICY_DENIED/,
  );

  // Valid personalGrant: caller forges allowRisky:true on UNAPPROVED step 1 -> Broker forces allowRisky:false!
  // On APPROVED step 2 -> Broker forces allowRisky:true even when caller sends allowRisky:false!
  ext.workflowCalls.length = 0;
  await withExclusiveTarget(
    adapter,
    {
      target: extTarget,
      workflowName: 'personal-order',
      revision: 'rev-2',
      digest: DIGEST,
      grants: emptyGrants({ workflows: [validPersonalGrant] }),
      personalGrant: validPersonalGrant,
      sessionCapabilities: CAPS,
      needsDesktop: false,
    },
    makeCtx(scopeA),
    async lease => {
      const s0 = await lease.step({ index: 0, workflowStepIndex: null, name: 'WCU.workflowTabState', arguments: {}, expectedDocumentVersion: 3 });
      assert.equal(s0.result.origin, 'https://erp.example.test');

      // Step 1 is NOT in riskySteps=[2]; caller tries to forge allowRisky: true!
      const s1 = await lease.step({
        index: 1,
        workflowStepIndex: 1,
        name: 'WCU.workflowClick',
        arguments: { backendNodeId: 777, allowRisky: true },
        expectedDocumentVersion: 3,
      });
      assert.equal(s1.result.ok, false, 'Unapproved risky step must be rejected even if caller forged allowRisky:true');
      assert.equal(s1.result.reason, 'unapproved_risky_click');
      assert.equal(ext.workflowCalls.at(-1).params.allowRisky, false, 'Broker overrode forged allowRisky to false');

      // Step 2 IS in riskySteps=[2]; even if caller passes allowRisky: false, Broker authorizes step 2!
      const s2 = await lease.step({
        index: 2,
        workflowStepIndex: 2,
        name: 'WCU.workflowClick',
        arguments: { backendNodeId: 777, allowRisky: false },
        expectedDocumentVersion: 3,
      });
      assert.equal(s2.result.ok, true);
      assert.equal(ext.workflowCalls.at(-1).params.allowRisky, true, 'Broker computed allowRisky=true from approved grants');
    },
  );

  // 4. Mid-lease native desktop step uses NON-BLOCKING tryAcquire -> COMPUTER_USE_BUSY when desktop is busy!
  desktop.events.length = 0;
  desktop.setBusy(true);
  await withExclusiveTarget(
    adapter,
    {
      target: freshDedTarget,
      workflowName: 'mid-lease-native',
      revision: 'rev-1',
      digest: DIGEST,
      grants: null,
      sessionCapabilities: CAPS,
      needsDesktop: false,
    },
    makeCtx(scopeA),
    async lease => {
      await assert.rejects(
        lease.step({
          index: 0,
          workflowStepIndex: 0,
          name: 'activate_window',
          arguments: {},
          expectedDocumentVersion: freshDedTarget.documentVersion,
        }),
        /COMPUTER_USE_BUSY/,
        'Mid-lease native step must fail fast via non-blocking tryAcquire when desktop is busy',
      );
    },
  );
  assert.ok(desktop.events.some(e => e.op === 'tryAcquire' && e.busy === true));
  assert.equal(desktop.activeLeases, 0);

  desktop.setBusy(false);
  const originalTry = desktop.tryAcquire;
  try {
    await withExclusiveTarget(adapter, {
      target: freshDedTarget, workflowName: 'late-native-ticket', revision: 'rev-1', digest: DIGEST,
      grants: null, sessionCapabilities: CAPS, needsDesktop: false,
    }, makeCtx(scopeA), async lease => {
      const ctx = { ...makeCtx(scopeA), deadlineMonoMs: performance.now() + 15 };
      desktop.tryAcquire = async options => {
        const ticket = await originalTry(options);
        await delay(25);
        return ticket;
      };
      await assert.rejects(adapter.request('browser', 'replay.step', {
        leaseId: lease.leaseId, index: 0, workflowStepIndex: 0, name: 'activate_window',
        arguments: {}, expectedDocumentVersion: freshDedTarget.documentVersion,
      }, ctx), /WCU_BROKER_DEADLINE/);
      assert.equal(desktop.activeLeases, 0, 'Expired child step must release its late desktop ticket');
    });
  } finally { desktop.tryAcquire = originalTry; }

  // Cancel after the physical target has been locked, but before a lease can be returned.
  {
    const acquire = { target: freshDedTarget, workflowName: 'cancel-late', revision: 'rev-1', digest: DIGEST,
      grants: null, sessionCapabilities: CAPS, needsDesktop: true };
    const workspace = handler.lane.workspaces;
    const assertLive = workspace.assertLive;
    const cancel = new AbortController();
    try {
      workspace.assertLive = function (tab, ctx) {
        const result = assertLive.call(this, tab, ctx);
        cancel.abort(new Error('COMPUTER_USE_CANCELLED'));
        return result;
      };
      await assert.rejects(adapter.request('browser', 'replay.acquire', acquire, {
        ...makeCtx(scopeA), signal: cancel.signal,
      }), /COMPUTER_USE_CANCELLED/);
      assert.equal(desktop.activeLeases, 0);
    } finally { workspace.assertLive = assertLive; }
    await withExclusiveTarget(adapter, acquire, makeCtx(scopeA), async lease => assert.ok(lease.leaseId));
  }

  // 5. needsDesktop: true acquires desktop then try-locks target, releasing desktop on release!
  desktop.events.length = 0;
  desktop.setBusy(false);
  await withExclusiveTarget(
    adapter,
    {
      target: freshDedTarget,
      workflowName: 'needs-desktop-replay',
      revision: 'rev-1',
      digest: DIGEST,
      grants: null,
      sessionCapabilities: CAPS,
      needsDesktop: true,
    },
    makeCtx(scopeA),
    async lease => {
      assert.equal(desktop.activeLeases, 1, 'Desktop lease held during needsDesktop replay');
      await lease.assertDocumentVersion(freshDedTarget.documentVersion);
    },
  );
  assert.equal(desktop.activeLeases, 0, 'Desktop lease released after needsDesktop replay');

  // 6. Lease expiration (WCU_REPLAY_LEASE_EXPIRED) & StopBus auto-release!
  const shortLease = await adapter.request('browser', 'replay.acquire', {
    target: freshDedTarget,
    workflowName: 'short-ttl',
    revision: 'rev-1',
    digest: DIGEST,
    grants: null,
    sessionCapabilities: CAPS,
    needsDesktop: false,
  }, makeCtx(scopeA, { budgetMs: 60 }));
  await delay(100);
  await assert.rejects(
    adapter.request('browser', 'replay.assert', {
      leaseId: shortLease.leaseId,
      expectedDocumentVersion: freshDedTarget.documentVersion,
    }, makeCtx(scopeA)),
    /WCU_REPLAY_LEASE_EXPIRED/,
  );

  // StopBus trip auto-releases active replay lease!
  const stopLease = await adapter.request('browser', 'replay.acquire', {
    target: freshDedTarget,
    workflowName: 'stop-bus-test',
    revision: 'rev-1',
    digest: DIGEST,
    grants: null,
    sessionCapabilities: CAPS,
    needsDesktop: false,
  }, makeCtx(scopeA));
  stopBus.trip();
  await delay(20);
  await assert.rejects(
    adapter.request('browser', 'replay.assert', {
      leaseId: stopLease.leaseId,
      expectedDocumentVersion: freshDedTarget.documentVersion,
    }, makeCtx(scopeA)),
    /WCU_REPLAY_LEASE_EXPIRED|COMPUTER_USE_STOPPED_BY_USER/,
  );
  stopBus.resume();

  // 7. Broker recording.start / recording.stop + owner mismatch protection!
  const recStart = await adapter.request('browser', 'recording.start', {
    name: 'windows_computer_use_batch',
    arguments: { browserTab: extTabPublic.id, testCase: { operation: 'record_start', name: 'Recorded Order' } },
    grants: null,
    sessionCapabilities: CAPS,
  }, makeCtx(scopeA));
  const recStartMeta = JSON.parse(recStart.content[0].text);
  assert.equal(recStartMeta.recording, true);
  assert.ok(recStartMeta.recordingId);
  ext.emitRecordingEvent({ kind: 'click', selector: '#submit-btn', tag: 'button', textHint: 'Submit', isSubmit: true });
  await delay(20);

  // Different scope cannot stop scopeA's recording!
  await assert.rejects(
    adapter.request('browser', 'recording.stop', {
      name: 'windows_computer_use_batch',
      arguments: { testCase: { operation: 'record_stop', recordingId: recStartMeta.recordingId } },
      grants: null,
      sessionCapabilities: CAPS,
    }, makeCtx(scopeB)),
    /WORKFLOW_RECORDING_NOT_ACTIVE|WORKFLOW_RECORDING_OWNER_MISMATCH/,
  );

  const recStop = await adapter.request('browser', 'recording.stop', {
    name: 'windows_computer_use_batch',
    arguments: { browserTab: extTabPublic.id, testCase: { operation: 'record_stop', recordingId: recStartMeta.recordingId } },
    grants: null,
    sessionCapabilities: CAPS,
  }, makeCtx(scopeA));
  const recStopMeta = JSON.parse(recStop.content[0].text);
  assert.equal(recStopMeta.stopped, true);
  assert.ok(recStopMeta.draftId);
  const savedDraft = await getDraft(recStopMeta.draftId, { WCU_TEST_CASE_DIR: paths.testCasesDir });
  assert.equal(savedDraft.steps.length, 1);
  assert.equal(savedDraft.steps[0].risky, true);

  await adapter.closeScope(scopeA, 'session-close');
  await adapter.closeScope(scopeB, 'session-close');
  assert.equal(adapter.snapshot().retainedResources, 0, 'Zero retainedResources after cleanup');

  console.log(JSON.stringify({
    passed: true,
    replayStepNames: REPLAY_STEP_NAMES.length,
    savedV2WithoutRecordingId: true,
    integerDocumentVersion: true,
    documentChangeRejected: true,
    personalGrantEnforced: true,
    callerAllowRiskyIgnored: true,
    arbitraryCdpRejected: true,
    exclusiveLockAndReadDrain: true,
    desktopLockOrderAndTryAcquire: true,
    leaseExpiryAndStopBus: true,
    recordingOwnerBound: true,
  }));
} finally {
  ext?.close();
  await adapter.close();
  await dedicatedCdp.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
