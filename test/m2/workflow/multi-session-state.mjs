// M2 Workflow F: Multi-session / multi-principal state isolation (scoped-state.mjs),
// atomic turn settlement & crash recovery (experience.mjs / experience-learner.mjs),
// learned-index recall isolation, and M1/W0 progress-summary compatibility.
// Zero desktop interaction; isolated temp directory.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  appForUrl,
  readApp,
  readTraces,
  saveNote,
  settleTurn
} from '../../../mcp/experience.mjs';
import {
  createManagementHandlers,
  createStandaloneLearner
} from '../../../mcp/experience-learner.mjs';
import {
  queryLearnedRecall,
  syncLearnedIndex
} from '../../../mcp/learned-index.mjs';
import { createProgressSummarizer } from '../../../mcp/progress-summary.mjs';
import {
  createScopedStateStore,
  normalizeContext
} from '../../../mcp/scoped-state.mjs';
import { saveDraftAsWorkflow } from '../../../mcp/test-cases.mjs';
import { createDraftObject, writeDraft } from '../../../mcp/workflow-recorder.mjs';

const startedAt = Date.now();
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-wf-state-'));
const env = {
  ...process.env,
  WCU_DATA_DIR: root, WCU_LEARNING_MODE: 'auto',
  WCU_EXPERIENCE_DIR: path.join(root, 'experience'),
  WCU_TEST_CASE_DIR: path.join(root, 'cases'),
  WCU_LEARNED_INDEX_FILE: path.join(root, 'learned-index.json')
};
const checks = {};

try {
  // 1. Multi-principal, multi-connection, multi-workspace isolation & string/numeric turnId learningIntent
  {
    const store = createScopedStateStore({ env });
    const ctxOwner = { principal: 'local-user:owner', connectionId: 'c-owner', browserSession: null, turnId: '1', trustedTurn: true };
    const ctxAlpha1 = { principal: 'http-client:alpha', connectionId: 'c-alpha-1', browserSession: null, turnId: 5, trustedTurn: true };
    const ctxAlphaNamed = { principal: 'http-client:alpha', connectionId: 'c-alpha-2', browserSession: 'work-a', turnId: 'turn-uuid-9', trustedTurn: true };
    const ctxBeta = { principal: 'http-client:beta', connectionId: 'c-beta-1', browserSession: 'work-a', turnId: 5, trustedTurn: true };

    assert.equal(normalizeContext(ctxOwner).trustedTurn, true);
    assert.equal(normalizeContext({ principal: 'local-user:owner', connectionId: 'c-owner', trustedTurn: true }).trustedTurn, false);

    // Distinct workspaces & traces never leak across principals or sessions
    await store.recordCall(ctxOwner, { tool: 'click', ok: true, actualApp: appForUrl('https://owner.example.test') });
    await store.recordCall(ctxAlpha1, { tool: 'click', ok: true, actualApp: appForUrl('https://alpha.example.test') });
    await store.recordCall(ctxAlphaNamed, { tool: 'set_value', ok: true, actualApp: appForUrl('https://alpha.example.test') });
    await store.recordCall(ctxBeta, { tool: 'click', ok: true, actualApp: appForUrl('https://beta.example.test') });

    assert.equal(store.readRecent(ctxAlpha1).actions.length, 1);
    assert.equal(store.readRecent(ctxAlphaNamed).actions.length, 1);
    assert.equal(store.readRecent(ctxBeta).actions.length, 1);
    assert.equal(store.readRecent(ctxOwner).actions.length, 1);

    // Recall dedup isolated across principals even with same browserSession name 'work-a'
    const appKey = appForUrl('https://shared.example.test').key;
    assert.equal(store.shouldAttachRecall(ctxAlphaNamed, 'notes', appKey), true);
    store.markRecallAttached(ctxAlphaNamed, 'notes', appKey);
    assert.equal(store.shouldAttachRecall(ctxAlphaNamed, 'notes', appKey), false);
    assert.equal(store.shouldAttachRecall(ctxBeta, 'notes', appKey), true);

    // String/numeric turnId compatibility on learningIntent
    const tNow = Date.now();
    store.grantLearningIntent({ ...ctxAlpha1, turnId: '5' }, { ttlMs: 60000, now: tNow });
    assert.equal(store.hasLearningIntent({ ...ctxAlpha1, turnId: 5 }, { now: tNow }), true);
    assert.equal(store.hasLearningIntent({ ...ctxAlpha1, turnId: '5' }, { now: tNow }), true);
    assert.equal(store.hasLearningIntent({ ...ctxAlpha1, turnId: 6 }, { now: tNow }), false);
    assert.equal(store.hasLearningIntent({ ...ctxAlpha1, turnId: '6' }, { now: tNow }), false);
    assert.equal(store.hasLearningIntent({ principal: 'http-client:alpha', connectionId: 'c-alpha-1' }, { now: tNow }), false);
    assert.equal(store.hasLearningIntent(ctxBeta, { now: tNow }), false);

    // UUID string turnId learningIntent
    store.grantLearningIntent(ctxAlphaNamed, { ttlMs: 60000, now: tNow });
    assert.equal(store.hasLearningIntent({ ...ctxAlphaNamed, turnId: 'turn-uuid-9' }, { now: tNow }), true);
    assert.equal(store.hasLearningIntent({ ...ctxAlphaNamed, turnId: 'turn-uuid-10' }, { now: tNow }), false);
    assert.equal(store.hasLearningIntent({ principal: 'http-client:alpha', connectionId: 'c-alpha-2', browserSession: 'work-a' }, { now: tNow }), false);

    // Register drafts across principals and verify disconnectPrincipal purges ONLY revoked principal
    store.registerDraft(ctxAlpha1, 'draft-a1');
    store.registerDraft(ctxAlphaNamed, 'draft-a2');
    store.registerDraft(ctxBeta, 'draft-b1');
    assert.equal(store.listScopes({ principal: 'http-client:alpha' }).length, 2);
    assert.equal(store.listScopes({ principal: 'http-client:beta' }).length, 1);

    const revoked = store.disconnectPrincipal('http-client:alpha');
    assert.equal(revoked.removedCount, 2);
    assert.equal(store.listScopes({ principal: 'http-client:alpha' }).length, 0);
    assert.equal(store.listScopes({ principal: 'http-client:beta' }).length, 1);
    assert.equal(store.listScopes({ principal: 'local-user:owner' }).length, 1);
    assert.equal(store.readRecent(ctxBeta).actions.length, 1);
    assert.equal(store.readRecent(ctxOwner).actions.length, 1);
    checks.multiPrincipalScopedState = true;
  }

  // 2. Atomic multi-principal turn settlement, string/numeric turnId matching, concurrent dedup, crash recovery
  {
    const settleEnv = {
      ...env,
      WCU_EXPERIENCE_DIR: path.join(root, 'exp-settle')
    };
    const app = appForUrl('https://portal.example.test/dashboard');
    const noteAlpha = (await saveNote(app, { text: 'Alpha workflow hint' }, settleEnv)).note;
    const noteBeta = (await saveNote(app, { text: 'Beta workflow hint' }, settleEnv)).note;

    const store = createScopedStateStore({ env: settleEnv });
    const tStart = Date.now();
    const ctxAlpha = { principal: 'http-client:alpha', connectionId: 'conn-1', browserSession: null, turnId: 1, trustedTurn: true };
    const ctxBeta = { principal: 'http-client:beta', connectionId: 'conn-1', browserSession: null, turnId: 1, trustedTurn: true };
    const scopeAlpha = normalizeContext(ctxAlpha).scopeKey;
    const scopeBeta = normalizeContext(ctxBeta).scopeKey;

    await store.recordShownNotes(ctxAlpha, app.key, [noteAlpha.id], { now: tStart + 10 });
    await store.recordCall(ctxAlpha, { tool: 'click', ok: false, actualApp: app }, { now: tStart + 20, appendToChannel: true });

    await store.recordShownNotes(ctxBeta, app.key, [noteBeta.id], { now: tStart + 15 });
    await store.recordCall(ctxBeta, { tool: 'click', ok: true, actualApp: app }, { now: tStart + 25, appendToChannel: true });

    // Confirm calls.jsonl explicitly tags principal & trustedTurn
    const rawChannel = await readFile(path.join(settleEnv.WCU_EXPERIENCE_DIR, 'calls.jsonl'), 'utf8');
    const channelRows = rawChannel.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(channelRows.filter((r) => r.principal === 'http-client:alpha').length, 2);
    assert.equal(channelRows.filter((r) => r.principal === 'http-client:beta').length, 2);
    assert.ok(channelRows.every((r) => r.trustedTurn === true));

    // Settle alpha with string turn "1" (matches numeric 1!) & outcome 'failed' via concurrent callers -> exactly 1 commits!
    const alphaRace = await Promise.all([
      settleTurn({
        scopeKey: scopeAlpha,
        principal: 'http-client:alpha',
        turn: '1',
        outcome: 'failed',
        since: tStart,
        until: tStart + 1000,
        autoMode: true,
        env: settleEnv
      }),
      settleTurn({
        scopeKey: scopeAlpha,
        principal: 'http-client:alpha',
        turn: '1',
        outcome: 'failed',
        since: tStart,
        until: tStart + 1000,
        autoMode: true,
        env: settleEnv
      }),
      settleTurn({
        scopeKey: scopeAlpha,
        principal: 'http-client:alpha',
        turn: '1',
        outcome: 'failed',
        since: tStart,
        until: tStart + 1000,
        autoMode: true,
        env: settleEnv
      })
    ]);
    assert.equal(alphaRace.filter((r) => r.settled === true).length, 1);
    assert.equal(alphaRace.filter((r) => r.duplicate === true).length, 2);

    // Crash-after-stage recovery for Beta via standalone learner + direct settleTurn
    await assert.rejects(
      settleTurn({
        scopeKey: scopeBeta,
        principal: 'http-client:beta',
        turn: '1',
        outcome: 'done',
        since: tStart,
        until: tStart + 1000,
        autoMode: true,
        env: settleEnv,
        onAfterStage() {
          throw Error('SIMULATED_SETTLEMENT_CRASH');
        }
      }),
      /SIMULATED_SETTLEMENT_CRASH/
    );

    const learner = createStandaloneLearner({
      env: settleEnv,
      getSettings: () => ({ learningMode: 'auto', learningFrequency: 'weekly' })
    });
    const betaRes = await learner.settleTurn({
      scopeKey: scopeBeta,
      principal: 'http-client:beta',
      turn: '1',
      outcome: 'done',
      since: tStart,
      until: tStart + 1000
    });
    await learner.settled();
    assert.equal(betaRes.settled, true);

    // Verify ZERO cross-principal scoring bleed:
    // Alpha's note got losses=1, wins=0; Beta's note got wins=1, losses=0!
    const liveApp = await readApp(app.key, settleEnv);
    const liveAlpha = liveApp.notes.find((n) => n.id === noteAlpha.id);
    const liveBeta = liveApp.notes.find((n) => n.id === noteBeta.id);
    assert.equal(liveAlpha.losses, 1);
    assert.equal(liveAlpha.wins, 0);
    assert.equal(liveBeta.wins, 1);
    assert.equal(liveBeta.losses, 0);

    // Verify exactly 2 traces written (1 for alpha, 1 for beta)
    const traces = await readTraces(settleEnv);
    assert.equal(traces.length, 2);

    // Verify M3 auto-review remains non-invasive when no review model/sampling callback is wired
    const reviewStatus = await learner.reviewNow();
    assert.equal(reviewStatus.started, false);
    checks.atomicMultiPrincipalSettlement = true;
  }

  // 3. learned-index recall isolation (learningMode:'off', capability gating, management sync)
  {
    const idxEnv = {
      ...env,
      WCU_EXPERIENCE_DIR: path.join(root, 'exp-idx'),
      WCU_TEST_CASE_DIR: path.join(root, 'cases-idx'),
      WCU_LEARNED_INDEX_FILE: path.join(root, 'idx-isolated.json')
    };
    const crmApp = appForUrl('https://crm.example.test/leads');
    await saveNote(crmApp, { text: 'Always filter CRM leads by active quarter before exporting' }, idxEnv);

    const wfDraft = createDraftObject({
      draftId: 'draft-idx-crm',
      expectedOrigin: 'https://crm.example.test',
      expectedRoute: 'https://crm.example.test/leads',
      steps: [
        { type: 'navigate', urlTemplate: 'https://crm.example.test/leads', origin: 'https://crm.example.test' },
        { type: 'click', selector: '#export-csv', textHint: 'Export CSV', risky: true, riskReason: 'export' }
      ]
    });
    await writeDraft(wfDraft, idxEnv);
    await saveDraftAsWorkflow(
      {
        draftId: wfDraft.draftId,
        name: 'ExportCrmLeads',
        description: 'Export CRM leads report',
        aliases: ['crm leads export']
      },
      idxEnv
    );
    await syncLearnedIndex(idxEnv);

    // learningMode: 'auto' recalls BOTH note and workflow
    const recalledEnabled = await queryLearnedRecall({
      queryText: 'crm.example.test export CRM leads',
      env: idxEnv,
      learningMode: 'auto',
      activeCapabilities: { computerUse: true, browser: true }
    });
    assert.ok(recalledEnabled.candidates.some((c) => c.kind === 'workflow' && c.name === 'ExportCrmLeads'));
    assert.ok(recalledEnabled.candidates.some((c) => c.kind === 'note'));

    // learningMode: 'off' suppresses notes while keeping enabled workflows
    const recalledOff = await queryLearnedRecall({
      queryText: 'crm.example.test export CRM leads',
      env: idxEnv,
      learningMode: 'off',
      activeCapabilities: { computerUse: true, browser: true }
    });
    assert.equal(recalledOff.candidates.some((c) => c.kind === 'note'), false);
    assert.ok(recalledOff.candidates.some((c) => c.kind === 'workflow' && c.name === 'ExportCrmLeads'));

    // Capability gating: browser:false excludes browser workflow
    const recalledNoBrowser = await queryLearnedRecall({
      queryText: 'crm.example.test export CRM leads',
      env: idxEnv,
      learningMode: 'off',
      activeCapabilities: { computerUse: true, browser: false }
    });
    assert.equal(recalledNoBrowser.candidates.some((c) => c.name === 'ExportCrmLeads'), false);

    // Disabling workflow via createManagementHandlers immediately syncs learned-index
    const idxMgmt = createManagementHandlers({ env: idxEnv });
    const showWf = await idxMgmt.workflows.show('ExportCrmLeads');
    await idxMgmt.workflows.disable('ExportCrmLeads', {
      expectedRevision: showWf.revision,
      expectedDigest: showWf.digest
    });
    const recalledAfterDisable = await queryLearnedRecall({
      queryText: 'crm.example.test export CRM leads',
      env: idxEnv,
      learningMode: 'off',
      activeCapabilities: { computerUse: true, browser: true }
    });
    assert.equal(recalledAfterDisable.candidates.some((c) => c.name === 'ExportCrmLeads'), false);
    checks.learnedIndexRecallIsolation = true;
  }

  // 4. M1/W0 progress-summary zero-network / zero-desktop compatibility
  {
    const summarizer = createProgressSummarizer(null, {
      getSettings: () => ({ progressDisplayMode: 'source' }),
      getLocale: () => 'en'
    });
    summarizer.update({
      id: 'sess-1',
      turn: 1,
      progress: {
        status: 'acting',
        step: 1,
        steps: [{ step: 1, actions: [{ label: 'Click button', state: 'running' }], reasoning: '', reply: '' }]
      }
    });
    summarizer.close();
    checks.progressSummaryCompat = true;
  }

  console.log(JSON.stringify({ ok: true, suite: 'm2/workflow/multi-session-state', durationMs: Date.now() - startedAt, checks }));
} finally {
  await rm(root, { recursive: true, force: true });
}
