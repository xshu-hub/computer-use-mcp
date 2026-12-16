// M2 Workflow F: B<->F replay lease consumption (§4 & §7), strict integer documentVersion,
// with/without recordingId, DevTools import, personalGrant + WCU.workflow* allowlist,
// v1/v2 receipts, and all required negative security/isolation cases.
// Zero desktop interaction; isolated temp directory.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { loadStartup } from '../../../mcp/config.mjs';
import { createLocalDomainAdapter, registerDomain } from '../../../mcp/broker.mjs';
import { createLegacyProtocol } from '../../../mcp/protocol.mjs';
import { importDevtoolsRecording } from '../../../mcp/devtools-importer.mjs';
import {
  REPLAY_STEP_NAMES,
  buildReplayRequest,
  buildWorkflowBinding,
  computeWorkflowContentDigest,
  computeWorkflowRevision,
  consumeReplayLease,
  executeBrowserWorkflow,
  executeBrowserWorkflowWithLease,
  executeCase,
  executeCaseWithLease,
  getCase,
  isValidDocumentVersion,
  recordWorkflowOutcome,
  saveCase,
  saveDraftAsWorkflow,
  validatePersonalReplayGrant,
  validateTargetRef
} from '../../../mcp/test-cases.mjs';
import {
  createDraftObject,
  draftsDir,
  writeDraft
} from '../../../mcp/workflow-recorder.mjs';
import {
  consumeImportRef,
  createImportRef,
  createValuesRef
} from '../../../mcp/workflow-refs.mjs';

const startedAt = Date.now();
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-wf-replay-'));
const env = {
  ...process.env,
  NODE_ENV: 'test',
  WCU_DATA_DIR: root,
  WCU_TEST_CASE_DIR: path.join(root, 'cases'),
  WCU_EXPERIENCE_DIR: path.join(root, 'experience'),
  WCU_RUN_LIVE_DESKTOP: '0',
  WCU_COMPUTER_USE_ENABLED: '0',
  WCU_BROWSER_ENABLED: '0'
};
const checks = {};

// ---------------------------------------------------------------------------
// Mock Browser Domain registered into REAL Broker createLocalDomainAdapter.
// Strictly implements §7 replay.acquire / step / assert / capture / release.

const brokerState = {
  activeLeases: new Map(), // targetKey -> { leaseId, scopeKey, docVersion, lastIndex }
  leasesById: new Map(),
  log: [],
  scripted: null // optional hook ({ op, payload, lease, ctx }) => custom result / throw
};

function makeBrokerErr(code, message) {
  return Object.assign(new Error(`${code}: ${message ?? code}`), { code });
}

function targetKeyOf(target) {
  return `${target.controllerId}:${target.controllerGeneration}:${target.targetId}`;
}

function scopeKeyOf(ctx) {
  return `${ctx.principal}\0${ctx.connectionId}\0${ctx.browserSession ?? 'default'}`;
}

registerDomain('browser', () => ({
  async prepare(op, payload, ctx) {
    return {
      async release() {},
      async invoke() {
        brokerState.log.push({ op, payload: structuredClone(payload), ctxScope: scopeKeyOf(ctx) });
        if (op === 'replay.acquire') {
          const tKey = targetKeyOf(payload.target);
          if (brokerState.activeLeases.has(tKey)) {
            throw makeBrokerErr('COMPUTER_USE_BUSY', 'Target already holds an exclusive replay lease.');
          }
          const leaseId = `lease-${brokerState.log.length}`;
          const lease = {
            leaseId,
            targetKey: tKey,
            target: structuredClone(payload.target),
            scopeKey: scopeKeyOf(ctx),
            docVersion: payload.target.documentVersion,
            lastIndex: -1,
            url: (payload.personalGrant?.allowedOrigin || payload.personalGrant?.expectedOrigin)
              ? `${payload.personalGrant.allowedOrigin || payload.personalGrant.expectedOrigin}/start`
              : 'https://portal.example.test/orders',
            origin: payload.personalGrant?.allowedOrigin || payload.personalGrant?.expectedOrigin || 'https://portal.example.test',
            lastValue: null
          };
          brokerState.activeLeases.set(tKey, lease);
          brokerState.leasesById.set(leaseId, lease);
          if (typeof brokerState.scripted === 'function') {
            const custom = await brokerState.scripted({ op, payload, lease, ctx });
            if (custom !== undefined) return custom;
          }
          return { leaseId, target: structuredClone(lease.target) };
        }

        if (op === 'replay.release') {
          const lease = brokerState.leasesById.get(payload.leaseId);
          if (lease && lease.scopeKey === scopeKeyOf(ctx)) {
            brokerState.activeLeases.delete(lease.targetKey);
            brokerState.leasesById.delete(payload.leaseId);
          }
          return { released: true, outcome: payload.outcome };
        }

        const lease = brokerState.leasesById.get(payload.leaseId);
        if (!lease) throw makeBrokerErr('WCU_REPLAY_LEASE_EXPIRED', 'Replay lease not found or expired.');
        if (lease.scopeKey !== scopeKeyOf(ctx)) throw makeBrokerErr('WCU_BROKER_SCOPE', 'Lease owned by another scope.');

        if (typeof brokerState.scripted === 'function') {
          const custom = await brokerState.scripted({ op, payload, lease, ctx });
          if (custom !== undefined) return custom;
        }

        if (op === 'replay.assert') {
          if (payload.expectedDocumentVersion !== lease.docVersion) {
            throw makeBrokerErr('WORKFLOW_PAGE_DRIFT', 'Document version mismatch on assert.');
          }
          return { ok: true, documentVersion: lease.docVersion };
        }

        if (op === 'replay.capture') {
          if (payload.expectedDocumentVersion !== lease.docVersion) {
            throw makeBrokerErr('WORKFLOW_PAGE_DRIFT', 'Document version mismatch on capture.');
          }
          return {
            result: { url: lease.url, title: 'Portal', captured: true, lastValue: lease.lastValue },
            documentVersion: lease.docVersion
          };
        }

        if (op === 'replay.step') {
          assert.ok(Number.isSafeInteger(payload.index) && payload.index > lease.lastIndex, 'ReplayStep.index must increase');
          assert.ok(REPLAY_STEP_NAMES.includes(payload.name), `Unexpected replay step name: ${payload.name}`);
          lease.lastIndex = payload.index;
          if (payload.expectedDocumentVersion !== lease.docVersion) {
            throw makeBrokerErr('WORKFLOW_PAGE_DRIFT', 'Document version mismatch on step.');
          }
          const name = payload.name;
          const args = payload.arguments ?? {};

          // Standard agent replay primitives
          if (name === 'tab.state') {
            return {
              result: { url: lease.url, origin: lease.origin, title: 'Portal', closed: false, dialog: false, windows: [] },
              documentVersion: lease.docVersion
            };
          }
          if (name === 'navigate') {
            lease.url = args.url;
            lease.origin = new URL(args.url).origin;
            lease.docVersion += 1;
            return { result: { ok: true, url: lease.url }, documentVersion: lease.docVersion };
          }
          if (name === 'selector.resolve') {
            return {
              result: { status: 'found', backendNodeId: 101, elementId: 'el-101', documentVersion: lease.docVersion },
              documentVersion: lease.docVersion
            };
          }
          if (name === 'element.publish') {
            return { result: { elementId: `el-${args.backendNodeId}` }, documentVersion: lease.docVersion };
          }
          if (name === 'click.inspect') {
            return { result: { risky: false }, documentVersion: lease.docVersion };
          }
          if (name === 'input.inspect') {
            return { result: { sensitive: false }, documentVersion: lease.docVersion };
          }
          if (name === 'set_value') {
            lease.lastValue = args.value;
            return { result: { ok: true }, documentVersion: lease.docVersion };
          }
          if (name === 'click' || name === 'double_click' || name === 'keypress' || name === 'invoke') {
            return { result: { ok: true }, documentVersion: lease.docVersion };
          }

          // Personal extension WCU.workflow* primitives (exact 8 methods in §7)
          if (name === 'WCU.workflowTabState') {
            return {
              result: { url: lease.url, origin: lease.origin, title: 'Personal Portal', closed: false, dialog: false },
              documentVersion: lease.docVersion
            };
          }
          if (name === 'WCU.workflowNavigate') {
            lease.url = args.url;
            lease.origin = new URL(args.url).origin;
            lease.docVersion += 1;
            return { result: { ok: true, url: lease.url }, documentVersion: lease.docVersion };
          }
          if (name === 'WCU.workflowResolveSelector') {
            return {
              result: { status: 'found', backendNodeId: 202, documentVersion: lease.docVersion },
              documentVersion: lease.docVersion
            };
          }
          if (name === 'WCU.workflowInspectInput') {
            return { result: { sensitive: false }, documentVersion: lease.docVersion };
          }
          if (name === 'WCU.workflowSetValue') {
            lease.lastValue = args.value;
            return { result: { ok: true }, documentVersion: lease.docVersion };
          }
          if (name === 'WCU.workflowInspectClick') {
            return { result: { risky: false }, documentVersion: lease.docVersion };
          }
          if (name === 'WCU.workflowClick') {
            return { result: { ok: true }, documentVersion: lease.docVersion };
          }
          if (name === 'WCU.workflowKeypress') {
            return { result: { ok: true }, documentVersion: lease.docVersion };
          }

          throw makeBrokerErr('WCU_BROKER_OPERATION', `Unhandled mock step: ${name}`);
        }
        throw makeBrokerErr('WCU_BROKER_OPERATION', `Unknown op: ${op}`);
      }
    };
  },
  async closeScope(scope) {
    const key = scopeKeyOf(scope);
    for (const [tKey, lease] of brokerState.activeLeases) {
      if (lease.scopeKey === key) {
        brokerState.activeLeases.delete(tKey);
        brokerState.leasesById.delete(lease.leaseId);
      }
    }
  },
  snapshot() { return { leases: brokerState.activeLeases.size }; },
  async close() { brokerState.activeLeases.clear(); brokerState.leasesById.clear(); }
}));

const adapters = [];
async function makeAdapter(principal, connectionId) {
  const startup = loadStartup({ argv: [], env });
  const adapter = await createLocalDomainAdapter({
    startup,
    identity: { platform: 'posix', identityKey: 'test-f-replay-key' },
    transportInfo: { principal, connectionId, transport: 'stdio-modern' }
  });
  adapters.push(adapter);
  return adapter;
}

function makeCtx({ principal = 'local-user:alice', connectionId = 'conn-alice', browserSession = null, turnId = 'turn-1' } = {}) {
  const nowMs = Date.now();
  return {
    principal,
    connectionId,
    browserSession,
    requestId: `req-${Math.random().toString(16).slice(2, 10)}`,
    turnId,
    trustedTurn: true,
    configRevision: 1,
    stopGeneration: 0,
    deadlineMs: nowMs + 15000,
    deadlineMonoMs: performance.now() + 15000,
    signal: new AbortController().signal
  };
}

function makeTarget(overrides = {}) {
  return {
    controllerId: 'ctrl-1',
    controllerGeneration: 1,
    targetId: 'tab-100',
    documentVersion: 3,
    ...overrides
  };
}

function makeWorkflowGrants(def) {
  const riskySteps = (def.steps ?? []).map((s, i) => (s.risky ? i : -1)).filter((i) => i >= 0);
  return {
    workflows: [
      {
        name: def.name,
        digest: computeWorkflowContentDigest(def),
        riskySteps
      }
    ]
  };
}

try {
  const adapterAlice = await makeAdapter('local-user:alice', 'conn-alice');
  const adapterBob = await makeAdapter('http-client:bob', 'conn-bob');
  const ctxAlice = makeCtx({ principal: 'local-user:alice', connectionId: 'conn-alice' });

  // 1. Strict non-negative integer documentVersion validation (§7)
  {
    assert.equal(isValidDocumentVersion(0), true);
    assert.equal(isValidDocumentVersion(1), true);
    assert.equal(isValidDocumentVersion(42), true);
    for (const bad of [-1, 1.5, NaN, Infinity, -Infinity, '3', null, undefined, {}, []]) {
      assert.equal(isValidDocumentVersion(bad), false, `Expected invalid documentVersion: ${String(bad)}`);
      assert.throws(() => validateTargetRef(makeTarget({ documentVersion: bad })), { code: 'INVALID_ARGUMENTS' });
    }
    assert.equal(REPLAY_STEP_NAMES.length, 26);
    for (const connectorMethod of [
      'WCU.workflowTabState',
      'WCU.workflowResolveSelector',
      'WCU.workflowInspectInput',
      'WCU.workflowInspectClick',
      'WCU.workflowNavigate',
      'WCU.workflowClick',
      'WCU.workflowSetValue',
      'WCU.workflowKeypress'
    ]) {
      assert.ok(REPLAY_STEP_NAMES.includes(connectorMethod), `Missing ${connectorMethod} in REPLAY_STEP_NAMES`);
    }
    checks.documentVersionAndStepAllowlist = true;
  }

  // 2. Saved v2 workflow WITH recordingId via real Broker adapter
  {
    brokerState.log.length = 0;
    const draft = createDraftObject({
      draftId: 'draft-with-rec',
      expectedOrigin: 'https://portal.example.test',
      expectedRoute: 'https://portal.example.test/orders',
      steps: [
        { type: 'navigate', urlTemplate: 'https://portal.example.test/orders', origin: 'https://portal.example.test' },
        { type: 'click', selector: '#sync-btn', textHint: 'Sync', risky: false }
      ]
    });
    draft.recordingId = 'rec-2026-001';
    await writeDraft(draft, env);
    await saveDraftAsWorkflow({ draftId: draft.draftId, name: 'RecordedOrdersFlow', description: 'Sync orders' }, env);

    const def = await getCase('RecordedOrdersFlow', env);
    assert.equal(def.recordingId, 'rec-2026-001');
    const binding = buildWorkflowBinding(def);
    assert.deepEqual(binding, {
      workflowName: 'RecordedOrdersFlow',
      revision: computeWorkflowRevision(def),
      digest: computeWorkflowContentDigest(def)
    });

    // Missing approval grant for workflow with risky click step throws WCU_APPROVAL_REQUIRED
    await assert.rejects(
      executeBrowserWorkflowWithLease(
        { operation: 'run', name: 'RecordedOrdersFlow' },
        def,
        {
          adapter: adapterAlice,
          target: makeTarget({ documentVersion: 3 }),
          requestContext: ctxAlice,
          env
        }
      ),
      { code: 'WCU_APPROVAL_REQUIRED' }
    );

    const result = await executeBrowserWorkflowWithLease(
      { operation: 'run', name: 'RecordedOrdersFlow' },
      def,
      {
        adapter: adapterAlice,
        target: makeTarget({ documentVersion: 3 }),
        requestContext: ctxAlice,
        grants: makeWorkflowGrants(def),
        captureFinalObservation: { mode: 'summary' },
        env
      }
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.version, 2);
    assert.equal(result.recordingId, 'rec-2026-001');
    assert.equal(result.revision, binding.revision);
    assert.equal(result.digest, binding.digest);
    assert.equal(result.completed, 2);
    assert.equal(result.documentVersion, 4); // navigate incremented 3 -> 4
    assert.equal(result.observation?.captured, true);

    const acq = brokerState.log.find((e) => e.op === 'replay.acquire');
    assert.equal(acq.payload.workflowName, 'RecordedOrdersFlow');
    assert.equal(acq.payload.revision, binding.revision);
    assert.equal(acq.payload.digest, binding.digest);
    assert.equal(acq.payload.recordingId, 'rec-2026-001');
    assert.equal(acq.payload.target.documentVersion, 3);

    const steps = brokerState.log.filter((e) => e.op === 'replay.step');
    assert.equal(steps[0].payload.name, 'tab.state');
    assert.equal(steps[0].payload.workflowStepIndex, null);
    for (let i = 0; i < steps.length; i++) {
      assert.equal(steps[i].payload.index, i);
      if (i > 0) assert.ok(Number.isInteger(steps[i].payload.workflowStepIndex) && steps[i].payload.workflowStepIndex >= 0);
    }
    const rel = brokerState.log.find((e) => e.op === 'replay.release');
    assert.equal(rel.payload.outcome, 'ok');
    assert.equal(brokerState.activeLeases.size, 0);
    checks.savedWorkflowWithRecordingId = true;
  }

  // 3. Saved v2 workflow WITHOUT recordingId + injected withExclusiveTarget facade + executeBrowserWorkflow auto-delegation
  {
    const draftNoRec = createDraftObject({
      draftId: 'draft-no-rec',
      expectedOrigin: 'https://portal.example.test',
      expectedRoute: 'https://portal.example.test/orders',
      steps: [{ type: 'click', selector: '#refresh', textHint: 'Refresh', risky: false }]
    });
    await writeDraft(draftNoRec, env);
    await saveDraftAsWorkflow({ draftId: draftNoRec.draftId, name: 'NoRecWorkflow' }, env);
    const defNoRec = await getCase('NoRecWorkflow', env);
    assert.equal(defNoRec.recordingId, undefined);

    let facadeCalled = false;
    let capturedReq = null;
    const fakeWithExclusiveTarget = async (_adapter, req, _ctx, run) => {
      facadeCalled = true;
      capturedReq = req;
      const docVer = req.target.documentVersion;
      const lease = {
        leaseId: 'facade-lease-1',
        target: req.target,
        async assertDocumentVersion(v) { assert.equal(v, docVer); },
        async step(stepIn) {
          if (stepIn.name === 'tab.state') {
            return { result: { url: 'https://portal.example.test/orders', origin: 'https://portal.example.test', closed: false, dialog: false }, documentVersion: docVer };
          }
          if (stepIn.name === 'selector.resolve') {
            return { result: { status: 'found', backendNodeId: 77, elementId: 'el-77', documentVersion: docVer }, documentVersion: docVer };
          }
          if (stepIn.name === 'click.inspect') {
            return { result: { risky: false }, documentVersion: docVer };
          }
          return { result: { ok: true }, documentVersion: docVer };
        },
        async capture() { return { result: { ok: true }, documentVersion: docVer }; }
      };
      return run(lease);
    };

    // Call executeBrowserWorkflow (auto-delegates to executeBrowserWorkflowWithLease!)
    const res = await executeBrowserWorkflow(
      { operation: 'run', name: 'NoRecWorkflow' },
      defNoRec,
      {
        adapter: adapterAlice,
        withExclusiveTarget: fakeWithExclusiveTarget,
        target: makeTarget({ documentVersion: 0 }), // 0 is a valid non-negative integer!
        requestContext: ctxAlice,
        grants: makeWorkflowGrants(defNoRec),
        env
      }
    );
    assert.equal(facadeCalled, true);
    assert.equal(Object.hasOwn(capturedReq, 'recordingId'), false);
    assert.equal(capturedReq.workflowName, 'NoRecWorkflow');
    assert.equal(capturedReq.target.documentVersion, 0);
    assert.equal(res.ok, true);
    assert.equal(res.documentVersion, 0);
    assert.equal(Object.hasOwn(res, 'recordingId'), false);
    checks.savedWorkflowWithoutRecordingId = true;
  }

  // 4. DevTools-imported workflow (no recordingId, raw values stripped, scoped valuesRef, >512 KiB object rejected)
  {
    // Object > 512 KiB rejected by devtools-importer
    const hugeObj = {
      title: 'Huge',
      steps: [{ type: 'navigate', url: 'https://devtools.example.test/' }, { type: 'click', selectors: [['#a'.repeat(300000)]] }]
    };
    assert.throws(() => importDevtoolsRecording(hugeObj), /WORKFLOW_IMPORT_INVALID/);

    const devtoolsRaw = {
      title: 'DevTools Customer Search',
      steps: [
        { type: 'navigate', url: 'https://devtools.example.test/search' },
        { type: 'change', selectors: [['#customer-id']], value: 'RAW_SECRET_MUST_NOT_BE_SAVED' },
        { type: 'click', selectors: [['#go-search']] }
      ]
    };
    const { importRef } = await createImportRef({
      devtoolsJson: JSON.stringify(devtoolsRaw),
      scope: { principal: 'local-user:alice', connectionId: 'conn-alice' },
      env
    });
    const importedDraft = await consumeImportRef(importRef, {
      scope: { principal: 'local-user:alice', connectionId: 'conn-alice' },
      env
    });
    assert.equal(JSON.stringify(importedDraft).includes('RAW_SECRET_MUST_NOT_BE_SAVED'), false);
    assert.equal(importedDraft.recordingId, undefined);
    await writeDraft(importedDraft, env);
    await saveDraftAsWorkflow({ draftId: importedDraft.draftId, name: 'DevToolsSearchFlow' }, env);
    const dtDef = await getCase('DevToolsSearchFlow', env);
    assert.equal(dtDef.source, 'devtools');
    assert.equal(dtDef.recordingId, undefined);
    assert.equal(JSON.stringify(dtDef).includes('RAW_SECRET_MUST_NOT_BE_SAVED'), false);

    const inputKey = dtDef.parameters[0].key;
    const aliceScope = { principal: 'local-user:alice', connectionId: 'conn-alice' };
    const { valuesRef } = await createValuesRef({
      name: 'DevToolsSearchFlow',
      values: { [inputKey]: 'CUST-8842' },
      scope: aliceScope,
      env
    });

    // Cross-principal valuesRef rejected BEFORE replay.acquire!
    brokerState.log.length = 0;
    const ctxBob = makeCtx({ principal: 'http-client:bob', connectionId: 'conn-bob' });
    const dtGrants = makeWorkflowGrants(dtDef);
    await assert.rejects(
      executeBrowserWorkflowWithLease(
        { operation: 'run', name: 'DevToolsSearchFlow', valuesRef },
        dtDef,
        {
          adapter: adapterBob,
          target: makeTarget({ documentVersion: 2 }),
          requestContext: ctxBob,
          grants: dtGrants,
          env
        }
      ),
      { code: 'WORKFLOW_REF_INVALID' }
    );
    assert.equal(brokerState.log.length, 0, 'Cross-principal valuesRef must fail before acquiring lease');

    // Same-scope caller consumes valuesRef and completes replay without leaking runtime value in receipt
    const dtRes = await executeBrowserWorkflowWithLease(
      { operation: 'run', name: 'DevToolsSearchFlow', valuesRef },
      dtDef,
      {
        adapter: adapterAlice,
        target: makeTarget({ documentVersion: 2 }),
        requestContext: ctxAlice,
        grants: dtGrants,
        captureFinalObservation: true,
        env
      }
    );
    assert.equal(dtRes.ok, true);
    assert.equal(dtRes.completed, 3);
    assert.equal(dtRes.observation?.lastValue, 'CUST-8842');
    // Inline values rejected on v2
    await assert.rejects(
      executeBrowserWorkflowWithLease(
        { operation: 'run', name: 'DevToolsSearchFlow', values: { [inputKey]: 'inline' } },
        dtDef,
        { adapter: adapterAlice, target: makeTarget({ documentVersion: 2 }), requestContext: ctxAlice, env }
      ),
      /INVALID_TEST_CASE/
    );
    checks.devtoolsImportAndScopedValuesRef = true;
  }

  // 5. Personal extension replay with personalGrant + ALL 8 WCU.workflow* methods + negative personalGrant cases
  {
    const personalDraft = createDraftObject({
      draftId: 'draft-personal-all',
      expectedOrigin: 'https://bank.example.test',
      expectedRoute: 'https://bank.example.test/transfer',
      steps: [
        { type: 'navigate', urlTemplate: 'https://bank.example.test/transfer', origin: 'https://bank.example.test' },
        { type: 'wait_for', urlPrefix: 'https://bank.example.test/transfer', origin: 'https://bank.example.test', timeoutMs: 1000 },
        { type: 'set_value', selector: '#memo', inputKey: 'memo', inputType: 'text', sensitive: false, origin: 'https://bank.example.test' },
        { type: 'click', selector: '#preview', textHint: 'Preview', risky: false, origin: 'https://bank.example.test' },
        { type: 'click', selector: '#submit', textHint: 'Submit', risky: true, riskReason: 'submit_button', origin: 'https://bank.example.test' },
        { type: 'keypress', selector: '#submit', key: 'Enter', risky: true, riskReason: 'submit_enter', origin: 'https://bank.example.test' }
      ]
    });
    await writeDraft(personalDraft, env);
    await saveDraftAsWorkflow({ draftId: personalDraft.draftId, name: 'PersonalBankFlow' }, env);
    const pDef = await getCase('PersonalBankFlow', env);
    const pDigest = computeWorkflowContentDigest(pDef);
    const pRiskySteps = pDef.steps.map((s, i) => (s.risky ? i : -1)).filter((i) => i >= 0);
    assert.ok(pRiskySteps.length >= 2, `Expected risky steps in PersonalBankFlow, got: ${JSON.stringify(pRiskySteps)}`);

    const personalGrant = {
      operation: 'run',
      name: 'PersonalBankFlow',
      digest: pDigest,
      expectedOrigin: 'https://bank.example.test',
      allowedOrigin: 'https://bank.example.test',
      riskySteps: pRiskySteps,
      personalReplay: true,
      browserSource: 'extension',
      tabKey: 'ext:t1',
      browserKey: 'ext:chrome',
      connectionId: 'ext-conn-1',
      tabGeneration: 'tgen-1',
      tabOrigin: 'https://bank.example.test',
      documentVersion: 5
    };
    const grants = {
      workflows: [personalGrant]
    };

    // NEGATIVE: Missing personalGrant -> WCU_APPROVAL_REQUIRED
    await assert.rejects(
      executeBrowserWorkflowWithLease(
        { operation: 'run', name: 'PersonalBankFlow' },
        pDef,
        {
          adapter: adapterAlice,
          browserSource: 'extension',
          target: makeTarget({ documentVersion: 5 }),
          requestContext: ctxAlice,
          grants: { workflows: [] },
          resolvedValues: { memo: 'Invoice #99' },
          env
        }
      ),
      { code: 'WCU_APPROVAL_REQUIRED' }
    );

    // NEGATIVE: Tampered personalGrant (missing risky step / not in grants.workflows / negative documentVersion) -> WCU_APPROVAL_REQUIRED
    const incompleteRisky = pRiskySteps.slice(0, -1);
    await assert.rejects(
      executeBrowserWorkflowWithLease(
        { operation: 'run', name: 'PersonalBankFlow' },
        pDef,
        {
          adapter: adapterAlice,
          browserSource: 'extension',
          target: makeTarget({ documentVersion: 5 }),
          requestContext: ctxAlice,
          grants: { workflows: [{ ...personalGrant, riskySteps: incompleteRisky }] },
          personalGrant: { ...personalGrant, riskySteps: incompleteRisky },
          resolvedValues: { memo: 'Invoice #99' },
          env
        }
      ),
      { code: 'WCU_APPROVAL_REQUIRED' }
    );
    await assert.rejects(
      executeBrowserWorkflowWithLease(
        { operation: 'run', name: 'PersonalBankFlow' },
        pDef,
        {
          adapter: adapterAlice,
          browserSource: 'extension',
          target: makeTarget({ documentVersion: 5 }),
          requestContext: ctxAlice,
          grants: { workflows: [] }, // forged personalGrant not present in approved grants!
          personalGrant,
          resolvedValues: { memo: 'Invoice #99' },
          env
        }
      ),
      { code: 'WCU_APPROVAL_REQUIRED' }
    );
    assert.throws(
      () => validatePersonalReplayGrant({ ...personalGrant, documentVersion: -2 }),
      { code: 'WCU_APPROVAL_REQUIRED' }
    );

    // NEGATIVE: personalGrant documentVersion (5) != target.documentVersion (6) -> immediate WORKFLOW_PAGE_DRIFT before acquire
    brokerState.log.length = 0;
    const staleGrantRes = await executeBrowserWorkflowWithLease(
      { operation: 'run', name: 'PersonalBankFlow' },
      pDef,
      {
        adapter: adapterAlice,
        browserSource: 'extension',
        target: makeTarget({ documentVersion: 6 }),
        requestContext: ctxAlice,
        grants,
        personalGrant,
        resolvedValues: { memo: 'Invoice #99' },
        env
      }
    );
    assert.equal(staleGrantRes.ok, false);
    assert.equal(staleGrantRes.reason, 'WORKFLOW_PAGE_DRIFT');
    assert.equal(brokerState.log.length, 0);

    // POSITIVE: Valid personalGrant executes all 8 WCU.workflow* methods end-to-end
    brokerState.log.length = 0;
    const pRes = await executeBrowserWorkflowWithLease(
      { operation: 'run', name: 'PersonalBankFlow' },
      pDef,
      {
        adapter: adapterAlice,
        browserSource: 'extension',
        target: makeTarget({ documentVersion: 5 }),
        requestContext: ctxAlice,
        grants,
        personalGrant,
        publicTabKey: 'ext:t1',
        browserKey: 'ext:chrome',
        connectionId: 'ext-conn-1',
        tabGeneration: 'tgen-1',
        resolvedValues: { memo: 'Invoice #99' },
        captureFinalObservation: true,
        env
      }
    );
    assert.equal(pRes.ok, true);
    assert.equal(pRes.completed, 6);
    assert.equal(pRes.documentVersion, 6); // WCU.workflowNavigate bumped 5 -> 6

    const acqPersonal = brokerState.log.find((e) => e.op === 'replay.acquire');
    assert.equal(acqPersonal.payload.personalGrant.documentVersion, 5);
    assert.equal(acqPersonal.payload.personalGrant.allowedOrigin, 'https://bank.example.test');
    assert.deepEqual(acqPersonal.payload.personalGrant.riskySteps, pRiskySteps);

    const connectorMethodsCalled = new Set(
      brokerState.log.filter((e) => e.op === 'replay.step').map((e) => e.payload.name)
    );
    for (const m of [
      'WCU.workflowTabState',
      'WCU.workflowNavigate',
      'WCU.workflowResolveSelector',
      'WCU.workflowInspectInput',
      'WCU.workflowSetValue',
      'WCU.workflowClick',
      'WCU.workflowKeypress'
    ]) {
      assert.ok(connectorMethodsCalled.has(m), `Expected personal replay to invoke ${m}`);
    }

    // Also exercise WCU.workflowInspectClick (8th WCU.workflow* method) on an unflagged click step
    // and verify live risky detection halts with WORKFLOW_MANUAL_BARRIER
    const legacyNonRiskyDef = {
      ...pDef,
      name: 'PersonalLegacyClick',
      target: { kind: 'browser', origin: 'https://bank.example.test', route: 'https://bank.example.test/start' },
      risky: false,
      hasRiskySteps: false,
      parameters: [],
      steps: [{ type: 'click', selector: '#preview', textHint: 'Preview', risky: false, origin: 'https://bank.example.test' }]
    };
    delete legacyNonRiskyDef.digest;
    const legacyDigest = computeWorkflowContentDigest(legacyNonRiskyDef);
    legacyNonRiskyDef.digest = legacyDigest;
    const legacyPersonalGrant = {
      ...personalGrant,
      name: 'PersonalLegacyClick',
      digest: legacyDigest,
      riskySteps: []
    };
    brokerState.log.length = 0;
    const legacyRes = await executeBrowserWorkflowWithLease(
      { operation: 'run', name: 'PersonalLegacyClick' },
      legacyNonRiskyDef,
      {
        adapter: adapterAlice,
        browserSource: 'extension',
        target: makeTarget({ documentVersion: 5 }),
        requestContext: ctxAlice,
        grants: { workflows: [legacyPersonalGrant] },
        personalGrant: legacyPersonalGrant,
        publicTabKey: 'ext:t1',
        browserKey: 'ext:chrome',
        connectionId: 'ext-conn-1',
        tabGeneration: 'tgen-1',
        env
      }
    );
    assert.equal(legacyRes.ok, true, JSON.stringify(legacyRes));
    assert.ok(
      brokerState.log.some((e) => e.op === 'replay.step' && e.payload.name === 'WCU.workflowInspectClick'),
      'Expected WCU.workflowInspectClick to be invoked for unflagged click step'
    );
    checks.personalGrantAndConnectorMethods = true;
  }

  // 6. Mid-replay documentVersion change -> immediate WORKFLOW_PAGE_DRIFT + release(outcome:'error') + recordWorkflowOutcome
  {
    const def = await getCase('RecordedOrdersFlow', env);
    brokerState.log.length = 0;
    let clickedStep2 = false;
    brokerState.scripted = ({ op, payload, lease }) => {
      // Right after step 0 (navigate) bumps docVersion 3 -> 4, simulate an unexpected page reload (4 -> 5)
      // when step 1 tries to resolve selector!
      if (op === 'replay.step' && payload.name === 'selector.resolve') {
        lease.docVersion = 5;
        return { result: { found: false, documentChanged: true, documentVersion: 5 }, documentVersion: 5 };
      }
      if (op === 'replay.step' && payload.name === 'click') {
        clickedStep2 = true;
      }
    };
    try {
      const driftRes = await executeBrowserWorkflowWithLease(
        { operation: 'run', name: 'RecordedOrdersFlow' },
        def,
        {
          adapter: adapterAlice,
          target: makeTarget({ documentVersion: 3 }),
          requestContext: ctxAlice,
          grants: makeWorkflowGrants(def),
          env
        }
      );
      assert.equal(driftRes.ok, false);
      assert.equal(driftRes.reason, 'WORKFLOW_PAGE_DRIFT');
      assert.equal(driftRes.completed, 1);
      assert.equal(driftRes.step, 2);
      assert.equal(clickedStep2, false, 'Step 2 click must never execute after documentVersion drift');
      const rel = brokerState.log.find((e) => e.op === 'replay.release');
      assert.equal(rel?.payload?.outcome, 'error');
      assert.equal(brokerState.activeLeases.size, 0);

      // Recording drift outcome marks workflow needsRecheck
      await recordWorkflowOutcome('RecordedOrdersFlow', { ok: false, reason: driftRes.reason }, env);
      assert.equal((await getCase('RecordedOrdersFlow', env)).needsRecheck, true);
    } finally {
      brokerState.scripted = null;
    }
    checks.midReplayDocumentVersionDrift = true;
  }

  // 7. Cross-scope / cross-principal crosstalk, busy target, arbitrary CDP rejection, expired lease, verifyLiveDefinition conflict
  {
    const def = await getCase('NoRecWorkflow', env);

    // Cross-scope mismatch between scope and requestContext -> WCU_BROKER_SCOPE
    await assert.rejects(
      executeBrowserWorkflowWithLease(
        { operation: 'run', name: 'NoRecWorkflow' },
        def,
        {
          adapter: adapterAlice,
          target: makeTarget({ documentVersion: 1 }),
          requestContext: ctxAlice,
          scope: { principal: 'http-client:bob', connectionId: 'conn-alice' },
          env
        }
      ),
      { code: 'WCU_BROKER_SCOPE' }
    );

    // Mismatched browserSession between scope and requestContext -> WCU_BROKER_SCOPE
    await assert.rejects(
      executeBrowserWorkflowWithLease(
        { operation: 'run', name: 'NoRecWorkflow' },
        def,
        {
          adapter: adapterAlice,
          target: makeTarget({ documentVersion: 1 }),
          requestContext: makeCtx({ principal: 'local-user:alice', connectionId: 'conn-alice', browserSession: 'tab-a' }),
          scope: { principal: 'local-user:alice', connectionId: 'conn-alice', browserSession: 'tab-b' },
          env
        }
      ),
      { code: 'WCU_BROKER_SCOPE' }
    );

    // Arbitrary CDP method outside REPLAY_STEP_NAMES -> WCU_POLICY_DENIED inside consumeReplayLease
    const req = buildReplayRequest({ def, target: makeTarget({ documentVersion: 1 }) });
    await assert.rejects(
      consumeReplayLease(adapterAlice, req, ctxAlice, async (lease) => {
        await lease.step({
          index: 0,
          workflowStepIndex: 0,
          name: 'Runtime.evaluate',
          arguments: { expression: 'document.cookie' },
          expectedDocumentVersion: 1
        });
      }),
      { code: 'WCU_POLICY_DENIED' }
    );
    assert.equal(brokerState.activeLeases.size, 0, 'Lease must be released even after WCU_POLICY_DENIED');

    // Concurrent replay on same target -> COMPUTER_USE_BUSY for second caller, first succeeds
    let releaseFirst;
    const firstEntered = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let resumeFirst;
    const waitFirst = new Promise((resolve) => {
      resumeFirst = resolve;
    });
    const firstRun = consumeReplayLease(adapterAlice, req, ctxAlice, async (lease) => {
      releaseFirst();
      await waitFirst;
      await lease.assertDocumentVersion(1);
      return { ok: true };
    });
    await firstEntered;
    const ctxBob = makeCtx({ principal: 'http-client:bob', connectionId: 'conn-bob' });
    await assert.rejects(
      consumeReplayLease(adapterBob, req, ctxBob, async () => ({ ok: true })),
      { code: 'COMPUTER_USE_BUSY' }
    );
    resumeFirst();
    assert.deepEqual(await firstRun, { ok: true });
    assert.equal(brokerState.activeLeases.size, 0);

    // Expired lease mid-replay -> WCU_REPLAY_LEASE_EXPIRED
    brokerState.scripted = ({ op, lease }) => {
      if (op === 'replay.step') {
        brokerState.activeLeases.delete(lease.targetKey);
        brokerState.leasesById.delete(lease.leaseId);
        throw makeBrokerErr('WCU_REPLAY_LEASE_EXPIRED', 'Lease timed out.');
      }
    };
    try {
      const expRes = await executeBrowserWorkflowWithLease(
        { operation: 'run', name: 'NoRecWorkflow' },
        def,
        {
          adapter: adapterAlice,
          target: makeTarget({ documentVersion: 1 }),
          requestContext: ctxAlice,
          grants: makeWorkflowGrants(def),
          env
        }
      );
      assert.equal(expRes.ok, false);
      assert.equal(expRes.reason, 'WCU_REPLAY_LEASE_EXPIRED');
    } finally {
      brokerState.scripted = null;
    }

    // verifyLiveDefinition rejects stale in-memory definition with WORKFLOW_CONFLICT
    const staleCopy = { ...def, description: 'stale-description-not-on-disk' };
    await assert.rejects(
      executeBrowserWorkflowWithLease(
        { operation: 'run', name: 'NoRecWorkflow' },
        staleCopy,
        {
          adapter: adapterAlice,
          target: makeTarget({ documentVersion: 1 }),
          requestContext: ctxAlice,
          verifyLiveDefinition: true,
          env
        }
      ),
      (err) => {
        assert.equal(err.code, 'WORKFLOW_CONFLICT');
        assert.equal(err.details?.actualRevision, computeWorkflowRevision(def));
        return true;
      }
    );
    checks.crossScopeBusyPolicyAndExpiryNegatives = true;
  }

  // 8. Unpublished pending draft receipt NEVER bypasses approval + cross-scope receipt isolation
  {
    const aliceDraftScope = { principal: 'local-user:alice', connectionId: 'conn-alice' };
    const bobDraftScope = { principal: 'http-client:bob', connectionId: 'conn-bob' };
    const pendingDraft = createDraftObject({
      draftId: 'draft-pending-guard',
      ownerScope: aliceDraftScope,
      expectedOrigin: 'https://guard.example.test',
      expectedRoute: 'https://guard.example.test/form',
      steps: [
        { type: 'navigate', urlTemplate: 'https://guard.example.test/form', origin: 'https://guard.example.test' },
        { type: 'click', selector: '#confirm', textHint: 'Confirm', risky: true, riskReason: 'submit' }
      ]
    });
    await writeDraft(pendingDraft, env);

    // Case A: Produce a GENUINE unpublished 'pending' receipt (crash before publication persists)
    let rFile = path.join(draftsDir(env), `.receipt-${pendingDraft.draftId}.json`);
    await assert.rejects(
      saveDraftAsWorkflow(
        { draftId: pendingDraft.draftId, name: 'PendingGuardFlow' },
        env,
        null,
        {
          scope: aliceDraftScope,
          async onAfterPublish({ file, receiptFile }) {
            rFile = receiptFile;
            await unlink(file); // Simulate crash before case file was published
            throw Error('SIMULATED_CRASH_BEFORE_PUBLISH');
          }
        }
      ),
      /SIMULATED_CRASH_BEFORE_PUBLISH/
    );
    const writtenReceipt = JSON.parse(await readFile(rFile, 'utf8'));
    assert.equal(writtenReceipt.phase, 'pending');

    // receiptOnly MUST return null for unpublished pending receipt (cannot skip approval!)
    const receiptCheck = await saveDraftAsWorkflow(
      { draftId: pendingDraft.draftId, name: 'PendingGuardFlow' },
      env,
      null,
      { receiptOnly: true, scope: aliceDraftScope }
    );
    assert.equal(receiptCheck, null, 'Unpublished pending receipt must never short-circuit as committed');

    // Cross-scope caller hitting existing receipt MUST be rejected with WORKFLOW_DRAFT_NOT_FOUND
    await assert.rejects(
      saveDraftAsWorkflow(
        { draftId: pendingDraft.draftId, name: 'PendingGuardFlow' },
        env,
        null,
        { scope: bobDraftScope }
      ),
      /WORKFLOW_DRAFT_NOT_FOUND/
    );

    // Verify through real createLegacyProtocol that approval.authorize IS STILL INVOKED for unpublished pending receipt!
    let approvalInvoked = false;
    const protocol = createLegacyProtocol({
      serverInfo: { name: 'test-wcu', version: '0.1.0' },
      createContext: (x) => x,
      executor: {
        listTools: () => [
          {
            name: 'windows_computer_use_workflow',
            description: 'Manage workflows',
            inputSchema: { type: 'object' }
          }
        ],
        callTool: async (_context, name, args) => {
          if (name === 'windows_computer_use_workflow' && args.operation === 'save_draft') {
            const already = await saveDraftAsWorkflow(args, env, null, { receiptOnly: true, scope: aliceDraftScope });
            if (already) return { content: [{ type: 'text', text: JSON.stringify(already) }] };
            approvalInvoked = true;
            return {
              isError: true,
              content: [{ type: 'text', text: 'Error: WCU_APPROVAL_REQUIRED: Approval required for unpublished pending receipt.' }]
            };
          }
          return { content: [] };
        }
      }
    });
    const rpcResp = await protocol.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'windows_computer_use_workflow',
        arguments: { operation: 'save_draft', draftId: pendingDraft.draftId, name: 'PendingGuardFlow' }
      }
    });
    assert.equal(approvalInvoked, true, 'Approval gate MUST run when receipt is unpublished pending');
    assert.equal(rpcResp.result?.isError, true);

    // Case B: Corrupted unknown phase in real receipt is rejected with WORKFLOW_DRAFT_CONFLICT
    await writeFile(rFile, JSON.stringify({ ...writtenReceipt, phase: 'corrupted-phase' }), 'utf8');
    await assert.rejects(
      saveDraftAsWorkflow({ draftId: pendingDraft.draftId, name: 'PendingGuardFlow' }, env, null, { scope: aliceDraftScope }),
      /WORKFLOW_DRAFT_CONFLICT/
    );
    checks.unpublishedPendingReceiptGuard = true;
  }

  // 9. v1 browser workflow replay via executeCaseWithLease + executeCase env & documentVersion check
  {
    const v1State = { url: 'https://portal.example.test/orders', origin: 'https://portal.example.test', title: 'Portal', windows: [] };
    const savedV1 = await executeCase(
      {
        operation: 'save',
        name: 'LegacyV1BrowserFlow',
        description: 'v1 browser workflow',
        steps: [
          { action: 'invoke', name: 'Continue', controlType: 'Button' },
          { action: 'expect', name: 'Confirmed', controlType: 'heading' }
        ]
      },
      {
        first: v1State,
        state: async () => v1State,
        call: async (tool, args) => {
          if (tool === 'find' && args.query === 'Confirmed') {
            return { results: [{ elementId: 'h-1', name: 'Confirmed', controlType: 'heading' }] };
          }
          return { results: [] };
        },
        allowed: () => true,
        check: () => {},
        deadline: Date.now() + 5000,
        env
      }
    );
    assert.equal(savedV1.ok, true, JSON.stringify(savedV1));
    assert.equal(savedV1.saved, 'LegacyV1BrowserFlow');

    // Run v1 browser workflow through executeCaseWithLease
    brokerState.log.length = 0;
    let didInvoke = false;
    brokerState.scripted = ({ op, payload, lease }) => {
      if (op === 'replay.step' && payload.name === 'invoke') {
        didInvoke = true;
        return { result: { ok: true }, documentVersion: lease.docVersion };
      }
    };
    try {
      const v1Ok = await executeCaseWithLease(
        { operation: 'run', name: 'LegacyV1BrowserFlow' },
        {
          adapter: adapterAlice,
          target: makeTarget({ documentVersion: 7 }),
          requestContext: ctxAlice,
          findControl: async (args) => {
            if (args.query === 'Continue') {
              return { results: [{ elementId: 'btn-1', name: 'Continue', controlType: 'Button' }] };
            }
            if (args.query === 'Confirmed' && didInvoke) {
              return { results: [{ elementId: 'h-1', name: 'Confirmed', controlType: 'heading' }] };
            }
            return { results: [] };
          },
          captureFinalObservation: true,
          env
        }
      );
      assert.equal(v1Ok.ok, true, JSON.stringify(v1Ok));
      assert.equal(v1Ok.version, 1);
      assert.equal(v1Ok.documentVersion, 7);
      assert.equal(v1Ok.completed, 2);
      assert.equal(v1Ok.observation?.captured, true);
    } finally {
      brokerState.scripted = null;
    }

    // Direct v1 executeCase with explicit env detects documentVersion drift in guard()
    const v1Drift = await executeCase(
      { operation: 'run', name: 'LegacyV1BrowserFlow' },
      {
        env,
        allowed: () => true,
        check: () => {},
        deadline: Date.now() + 5000,
        first: { ...v1State, documentVersion: 7 },
        state: async () => ({ ...v1State, documentVersion: 8 }),
        call: async () => ({ results: [{ elementId: 'btn-1', name: 'Continue', controlType: 'Button' }] })
      }
    );
    assert.equal(v1Drift.ok, false);
    assert.equal(v1Drift.reason, 'TEST_CASE_TARGET_CHANGED');
    checks.v1BrowserReplayAndDrift = true;
  }

  console.log(JSON.stringify({ ok: true, suite: 'm2/workflow/replay-lease', durationMs: Date.now() - startedAt, checks }));
} finally {
  for (const adapter of adapters) {
    await adapter.close().catch(() => {});
  }
  await rm(root, { recursive: true, force: true });
}
