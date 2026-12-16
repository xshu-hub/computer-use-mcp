// M1 Workflow State, Recorder Ownership, Transactional Drafts & Management CLI Gate (W4).
// Covers C-051, C-113..C-115, C-117..C-123, C-125, C-126.
// Uses isolated temp directories and mock CDP lanes; zero desktop input.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WorkflowRecorder,
  createDraftObject,
  discardDraft,
  getDraft,
  listDrafts,
  summarizeDraft,
  writeDraft
} from '../mcp/workflow-recorder.mjs';
import {
  WORKFLOW_OPERATIONS,
  clearWorkflowRecheckManagement,
  confirmDeleteWorkflow,
  editWorkflowManagement,
  getCase,
  listWorkflowsManagement,
  prepareDeleteWorkflow,
  recordWorkflowOutcome,
  saveDraftAsWorkflow,
  setWorkflowDisabledManagement,
  showWorkflowManagement
} from '../mcp/test-cases.mjs';
import * as learning from '../mcp/experience.mjs';
import { createLegacyProtocol } from '../mcp/protocol.mjs';
import {
  confirmDeleteNote,
  createManagementHandlers,
  prepareDeleteNote
} from '../mcp/experience-learner.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI_SCRIPT = path.join(REPO_ROOT, 'scripts', 'workflow-local.mjs');
const MATRIX_IDS = ['C-051', 'C-113', 'C-114', 'C-115', 'C-117', 'C-118', 'C-119', 'C-120', 'C-121', 'C-122', 'C-123', 'C-125', 'C-126'];

function runWorkflowCli(args, env, stdinText) {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [CLI_SCRIPT, ...args],
      { env: { ...process.env, ...env }, timeout: 15000, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '')
        });
      }
    );
    if (stdinText !== undefined) {
      child.stdin.write(stdinText);
      child.stdin.end();
    }
  });
}

function makeMockRecorderEnv(source = 'agent') {
  const cdpHandlers = new Set();
  const tab = {
    key: 't1001',
    targetId: 'phys-tgt-1001',
    tabGeneration: 'gen-1',
    sessionId: 'cdp-sess-1',
    mainFrameId: 'frame-main',
    url: 'https://portal.example.test/orders',
    title: 'Orders',
    closed: false,
    browser: {
      key: 'b-main',
      source,
      headless: false,
      connectionId: 'browser-conn-1',
      connectionGeneration: 'conn-gen-1',
      workflowRecording: true,
      cdp: {
        closed: false,
        listeners: cdpHandlers,
        async send(method, params) {
          if (method === 'WCU.recordStart') return { ok: true, origin: 'https://portal.example.test', urlTemplate: 'https://portal.example.test/orders' };
          if (method === 'WCU.recordStop') return { ok: true };
          return {};
        }
      }
    }
  };
  const lane = {
    async findTab(browserTab) {
      return browserTab === tab.key ? tab : null;
    },
    async send(_t, method) {
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 501 };
      if (method === 'Runtime.evaluate') return { result: { value: { href: tab.url, title: tab.title } } };
      return {};
    },
    onCdpEvent(_t, fn) {
      cdpHandlers.add(fn);
      return () => cdpHandlers.delete(fn);
    },
    setRecordingActive() {},
    registerRecordingCleanup() {}
  };
  return { lane, tab, cdpHandlers };
}

const startedAt = Date.now();
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m1-workflow-state-'));
const checks = {};

try {
  // 1. Transactional saveDraftAsWorkflow + idempotent commit receipt + conflict + discard race
  {
    const casesDir = path.join(root, 'tx-cases');
    const env = { WCU_TEST_CASE_DIR: casesDir };
    const draft = createDraftObject({
      draftId: 'draft-tx-crash-1',
      expectedOrigin: 'https://tx.example.test',
      expectedRoute: 'https://tx.example.test/step1',
      steps: [
        { type: 'navigate', urlTemplate: 'https://tx.example.test/step1', origin: 'https://tx.example.test' },
        { type: 'click', selector: '#go', textHint: 'Go', risky: true, riskReason: 'interactive_click' }
      ]
    });
    await writeDraft(draft, env);

    // Simulate a crash after the workflow is published and before its receipt is committed.
    await assert.rejects(
      saveDraftAsWorkflow(
        { draftId: draft.draftId, name: 'TxOrderFlow' },
        env,
        null,
        {
          onAfterPublish() {
            throw Error('SIMULATED_CRASH_BEFORE_DRAFT_UNLINK');
          }
        }
      ),
      /SIMULATED_CRASH_BEFORE_DRAFT_UNLINK/
    );
    // Draft still exists on disk right after simulated crash
    assert.equal((await getDraft(draft.draftId, env)).draftId, draft.draftId);

    // Conflicting commit against same committed draft MUST fail with WORKFLOW_DRAFT_CONFLICT
    await assert.rejects(
      saveDraftAsWorkflow({ draftId: draft.draftId, name: 'DifferentFlowName' }, env),
      /WORKFLOW_DRAFT_CONFLICT/
    );

    // Identical retry succeeds idempotently and cleans up the lingering draft!
    const retrySaved = await saveDraftAsWorkflow({ draftId: draft.draftId, name: 'TxOrderFlow' }, env);
    assert.equal(retrySaved.saved, 'TxOrderFlow');
    assert.equal(retrySaved.idempotent, true);
    await assert.rejects(getDraft(draft.draftId, env), /WORKFLOW_DRAFT_NOT_FOUND/);
    assert.equal((await getCase('TxOrderFlow', env)).digest, retrySaved.digest);

    // Restore the pre-publication disk state using a genuine pending receipt.
    const { createServerConnection } = await import('../mcp/server.mjs');
    let approvalCalls = 0;
    const app = createServerConnection({ approval: {
      prepare: () => ({ decision: { kind: 'allow' } }),
      authorize() { approvalCalls++; throw new Error('WCU_APPROVAL_REQUIRED: fixture approval denied'); },
    } });
    const context = app.createContext({});
    const scope = { connectionId: context.connectionId, principal: context.principal, browserSession: 'default' };
    const unpublished = createDraftObject({
      ownerScope: scope,
      draftId: 'draft-tx-before-publish',
      expectedOrigin: draft.expectedOrigin,
      expectedRoute: draft.expectedRoute,
      steps: draft.steps,
    });
    const input = { operation: 'save_draft', draftId: unpublished.draftId, name: 'UnpublishedFlow' };
    await writeDraft(unpublished, env);
    await assert.rejects(saveDraftAsWorkflow(input, env, null, {
      scope, async onAfterPublish({ file }) {
        await unlink(file);
        throw new Error('SIMULATED_CRASH_BEFORE_PUBLISH');
      },
    }), /SIMULATED_CRASH_BEFORE_PUBLISH/);
    const protocol = createLegacyProtocol(app);
    const priorCases = process.env.WCU_TEST_CASE_DIR;
    process.env.WCU_TEST_CASE_DIR = casesDir;
    const callSave = id => protocol.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: {
      name: 'windows_computer_use_batch', arguments: { testCase: input },
    } });
    try {
      await protocol.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-06-18', capabilities: {},
      } });
      const denied = (await callSave(2)).result;
      assert.equal(denied.isError, true, JSON.stringify(denied));
      assert.match(denied.content[0].text, /^WCU_APPROVAL_REQUIRED/);
      assert.equal(approvalCalls, 1);
      await assert.rejects(getCase(input.name, env), /TEST_CASE_NOT_FOUND/);
      assert.equal((await getDraft(unpublished.draftId, env, { scope })).draftId, unpublished.draftId);
      await saveDraftAsWorkflow(input, env, null, { scope });
      const replay = (await callSave(3)).result;
      assert.equal(replay.isError, undefined, JSON.stringify(replay));
      assert.equal(JSON.parse(replay.content[0].text).idempotent, true);
      assert.equal(approvalCalls, 1);
    } finally {
      if (priorCases === undefined) delete process.env.WCU_TEST_CASE_DIR;
      else process.env.WCU_TEST_CASE_DIR = priorCases;
      await protocol.close();
    }

    // Concurrent saveDraftAsWorkflow vs discardDraft race across 10 drafts
    for (let i = 0; i < 10; i++) {
      const d = createDraftObject({
        draftId: `draft-race-${i}`,
        expectedOrigin: 'https://tx.example.test',
        steps: [
          { type: 'navigate', urlTemplate: `https://tx.example.test/r/${i}`, origin: 'https://tx.example.test' }
        ]
      });
      await writeDraft(d, env);
      const [saveRes, discardRes] = await Promise.allSettled([
        saveDraftAsWorkflow({ draftId: d.draftId, name: `RaceFlow-${i}` }, env),
        discardDraft(d.draftId, env)
      ]);
      // Exactly one of save or discard succeeds!
      const saveOk = saveRes.status === 'fulfilled';
      const discardOk = discardRes.status === 'fulfilled';
      assert.notEqual(saveOk, discardOk, `Draft ${d.draftId}: exactly one of save or discard must win`);
      if (saveOk) {
        assert.match(String(discardRes.reason?.message ?? ''), /WORKFLOW_DRAFT_NOT_FOUND/);
        assert.equal((await getCase(`RaceFlow-${i}`, env)).name, `RaceFlow-${i}`);
      } else {
        assert.match(String(saveRes.reason?.message ?? ''), /WORKFLOW_DRAFT_NOT_FOUND/);
        await assert.rejects(getCase(`RaceFlow-${i}`, env), /TEST_CASE_NOT_FOUND/);
      }
      await assert.rejects(getDraft(d.draftId, env), /WORKFLOW_DRAFT_NOT_FOUND/);
    }
    checks.transactionalDraftSaveIdempotencyAndRace = true;
  }

  // 2. Scoped WorkflowRecorder ownership, target generation & extension stop isolation
  {
    const recDir = path.join(root, 'rec-cases');
    const env = { WCU_TEST_CASE_DIR: recDir };
    const { lane, tab } = makeMockRecorderEnv('agent');
    const recorder = new WorkflowRecorder({ env });
    const ownerScope = { connectionId: 'conn-1', principal: 'user-a', browserSession: 'ws-alpha' };
    const targetOwnership = { physicalTargetId: tab.targetId, tabGeneration: 'gen-1', connectionGeneration: 'conn-gen-1' };

    const started = await recorder.start({
      lane,
      browserTab: tab.key,
      name: 'Scoped Demo',
      scope: ownerScope,
      targetOwnership
    });
    assert.equal(started.recording, true);
    assert.ok(started.recordingId);
    assert.equal(recorder.activeSession().owner.browserSession, 'ws-alpha');

    // Wrong owners, wrong recordingId, wrong generation, wrong tab MUST all be rejected without stopping
    await assert.rejects(
      recorder.stop({ browserTab: tab.key, scope: { ...ownerScope, connectionId: 'conn-2' } }),
      /WORKFLOW_RECORDING_OWNER_MISMATCH/
    );
    await assert.rejects(
      recorder.stop({ browserTab: tab.key, scope: { ...ownerScope, browserSession: 'ws-beta' } }),
      /WORKFLOW_RECORDING_OWNER_MISMATCH/
    );
    await assert.rejects(
      recorder.stop({ browserTab: tab.key, recordingId: 'rec-wrong-id' }),
      /WORKFLOW_RECORDING_OWNER_MISMATCH/
    );
    await assert.rejects(
      recorder.stop({ browserTab: tab.key, targetOwnership: { ...targetOwnership, tabGeneration: 'gen-stale' } }),
      /WORKFLOW_RECORDING_OWNER_MISMATCH/
    );
    await assert.rejects(
      recorder.stop({ browserTab: 't9999', scope: ownerScope }),
      /WORKFLOW_RECORDING_NOT_ACTIVE/
    );
    assert.ok(recorder.activeSession(), 'Active recording must survive rejected foreign stop attempts');

    // Unrelated close events (wrong generation / recordingId / workspace) MUST NOT kill active recording
    assert.equal(await recorder.cleanupForClose(tab.key, { tabGeneration: 'gen-old' }), null);
    assert.equal(await recorder.cleanupForClose(tab.key, { recordingId: 'rec-other' }), null);
    assert.equal(await recorder.cleanupForClose(tab.key, { browserSession: 'ws-beta' }), null);
    assert.ok(recorder.activeSession(), 'Unrelated cleanupForClose must keep active recording intact');

    // Matching owner stop succeeds and attaches ownerScope to draft (hidden from summarizeDraft)
    const stopped = await recorder.stop({
      browserTab: tab.key,
      recordingId: started.recordingId,
      scope: ownerScope,
      targetOwnership
    });
    assert.deepEqual(stopped.draft.ownerScope, ownerScope);
    assert.equal(Object.hasOwn(summarizeDraft(stopped.draft), 'ownerScope'), false);
    await writeDraft(stopped.draft, env);
    assert.equal((await listDrafts(env, { scope: ownerScope })).drafts.length, 1);
    assert.equal((await listDrafts(env, { scope: { ...ownerScope, browserSession: 'ws-beta' } })).drafts.length, 0);

    // Extension WCU.recordingStopped matching rules
    const ext = makeMockRecorderEnv('extension');
    const extRecorder = new WorkflowRecorder({ env });
    const extStart = await extRecorder.start({ lane: ext.lane, browserTab: ext.tab.key, scope: ownerScope });
    for (const fn of ext.cdpHandlers) {
      fn({ method: 'WCU.recordingStopped', params: { recordingId: 'rec-foreign' } });
    }
    assert.ok(extRecorder.activeSession(), 'Mismatched recordingId on WCU.recordingStopped must be ignored');
    for (const fn of ext.cdpHandlers) {
      fn({ method: 'WCU.recordingStopped', params: { targetId: 'other-target' } });
    }
    assert.ok(extRecorder.activeSession(), 'Legacy WCU.recordingStopped for another targetId must be ignored');
    for (const fn of ext.cdpHandlers) {
      fn({ method: 'WCU.recordingStopped', params: { targetId: ext.tab.targetId } });
    }
    assert.equal(extRecorder.activeSession(), null, 'Legacy WCU.recordingStopped matching exact targetId must clean up');
    assert.ok(extStart.recordingId);
    checks.scopedRecorderOwnershipAndGeneration = true;
  }

  // 3. Workflow drift, human recheck clear, edit, toggle, two-step delete & WORKFLOW_CONFLICT
  {
    const mgmtRoot = path.join(root, 'mgmt-store');
    const env = {
      WCU_TEST_CASE_DIR: path.join(mgmtRoot, 'cases'),
      WCU_EXPERIENCE_DIR: path.join(mgmtRoot, 'exp'),
      WCU_LEARNED_INDEX_FILE: path.join(mgmtRoot, 'learned-index.json')
    };
    // Model-facing batch.testCase operations must NOT expose delete or recheck-clear
    assert.equal(WORKFLOW_OPERATIONS.includes('delete'), false);
    assert.equal(WORKFLOW_OPERATIONS.includes('recheck'), false);

    const draft = createDraftObject({
      draftId: 'draft-mgmt-1',
      expectedOrigin: 'https://ops.example.test',
      expectedRoute: 'https://ops.example.test/tickets',
      steps: [
        { type: 'navigate', urlTemplate: 'https://ops.example.test/tickets', origin: 'https://ops.example.test' },
        { type: 'set_value', selector: '#subject', inputKey: 'subject', inputType: 'text', sensitive: false, required: true },
        { type: 'click', selector: '#create', textHint: 'Create', risky: true, riskReason: 'interactive_click' }
      ]
    });
    await writeDraft(draft, env);
    const saved = await saveDraftAsWorkflow({ draftId: draft.draftId, name: 'CreateTicket' }, env);

    // Mark drift via execution failure
    await recordWorkflowOutcome(saved.saved, { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', expectedDigest: saved.digest }, env);
    const shownDrifted = await showWorkflowManagement(saved.saved, env);
    assert.equal(shownDrifted.needsRecheck, true);
    assert.equal(shownDrifted.lastFailureReason, 'WORKFLOW_PAGE_DRIFT');

    const handlers = createManagementHandlers({ env });
    // Stale revision rejected with WORKFLOW_CONFLICT
    await assert.rejects(
      handlers.workflows.clearRecheck(saved.saved, { expectedRevision: 'stale-rev', expectedDigest: shownDrifted.digest }),
      /WORKFLOW_CONFLICT/
    );
    await assert.rejects(
      handlers.workflows.edit(saved.saved, { aliases: ['工单'], expectedRevision: shownDrifted.revision, expectedDigest: '0'.repeat(64) }),
      /WORKFLOW_CONFLICT/
    );

    // Human clears needsRecheck with exact revision & digest
    const cleared = await handlers.workflows.clearRecheck(saved.saved, {
      expectedRevision: shownDrifted.revision,
      expectedDigest: shownDrifted.digest
    });
    assert.equal(cleared.needsRecheck, false);
    assert.notEqual(cleared.revision, shownDrifted.revision);

    // Old revision from before clearRecheck MUST fail edit!
    await assert.rejects(
      handlers.workflows.edit(saved.saved, { aliases: ['工单'], expectedRevision: shownDrifted.revision, expectedDigest: cleared.digest }),
      /WORKFLOW_CONFLICT/
    );

    // Edit aliases & description with current revision
    const edited = await handlers.workflows.edit(saved.saved, {
      aliases: ['工单', 'ticket'],
      description: 'Create support ticket',
      expectedRevision: cleared.revision,
      expectedDigest: cleared.digest
    });
    assert.deepEqual(edited.aliases, ['工单', 'ticket']);
    assert.equal(edited.description, 'Create support ticket');

    // Disable & re-enable
    const disabled = await handlers.workflows.disable(saved.saved, { expectedRevision: edited.revision, expectedDigest: edited.digest });
    assert.equal(disabled.disabled, true);
    const enabled = await handlers.workflows.enable(saved.saved, { expectedRevision: disabled.revision, expectedDigest: disabled.digest });
    assert.equal(enabled.disabled, false);

    // Two-step delete: prepare -> concurrent edit -> confirm MUST fail with WORKFLOW_CONFLICT!
    const prep1 = await handlers.workflows.prepareDelete(saved.saved, { expectedRevision: enabled.revision, expectedDigest: enabled.digest });
    const editedAfterPrep = await editWorkflowManagement(saved.saved, {
      aliases: ['ticket-v2'],
      expectedRevision: enabled.revision,
      expectedDigest: enabled.digest
    }, env);
    await assert.rejects(
      handlers.workflows.confirmDelete(saved.saved, { token: prep1.deleteToken }),
      /WORKFLOW_CONFLICT/
    );
    assert.equal((await showWorkflowManagement(saved.saved, env)).name, saved.saved, 'Workflow must survive conflicted delete');

    // Re-prepare with fresh revision -> confirmDelete succeeds, token replay fails
    const prep2 = await prepareDeleteWorkflow(saved.saved, { expectedRevision: editedAfterPrep.revision, expectedDigest: editedAfterPrep.digest, env });
    const delRes = await confirmDeleteWorkflow(saved.saved, { token: prep2.deleteToken, env });
    assert.equal(delRes.deleted, true);
    await assert.rejects(confirmDeleteWorkflow(saved.saved, { token: prep2.deleteToken, env }), /TEST_CASE_NOT_FOUND|WORKFLOW_REF_INVALID/);
    assert.equal((await listWorkflowsManagement(env)).workflows.length, 0);
    checks.workflowDriftRecheckAndTwoStepDeleteConflict = true;

    // 4. Note management: edit, disable/enable, two-step prepareDelete/confirmDelete & EXPERIENCE_CONFLICT
    const app = { key: 'win:vscode', label: 'VSCode', kind: 'window' };
    const createdNote = (await learning.saveNote(app, { text: 'Use Ctrl+P to open files quickly.' }, env)).note;
    const shownNote = await handlers.notes.show(app.key, createdNote.id);
    assert.ok(shownNote.revision);

    // Stale revision rejected
    await assert.rejects(
      handlers.notes.edit(app.key, createdNote.id, { text: 'Updated text.', expectedRevision: 'stale-note-rev' }),
      /EXPERIENCE_CONFLICT/
    );
    const editedNote = await handlers.notes.edit(app.key, createdNote.id, {
      text: 'Use Ctrl+P then type filename.',
      kind: 'do',
      expectedRevision: shownNote.revision
    });
    assert.notEqual(editedNote.revision, shownNote.revision);

    // Prepare note delete -> edit -> confirm MUST fail with EXPERIENCE_CONFLICT
    const notePrep1 = await prepareDeleteNote(app.key, createdNote.id, { expectedRevision: editedNote.revision, env });
    const disabledNote = await handlers.notes.disable(app.key, createdNote.id, { expectedRevision: editedNote.revision });
    assert.equal(disabledNote.off, true);
    await assert.rejects(
      confirmDeleteNote(app.key, createdNote.id, { token: notePrep1.deleteToken, env }),
      /EXPERIENCE_CONFLICT/
    );
    // Re-prepare with live revision -> confirmDelete succeeds
    const notePrep2 = await handlers.notes.prepareDelete(app.key, createdNote.id, { expectedRevision: disabledNote.revision });
    const noteDeleted = await handlers.notes.confirmDelete(app.key, createdNote.id, { token: notePrep2.deleteToken });
    assert.equal(noteDeleted.deleted, true);
    await assert.rejects(handlers.notes.show(app.key, createdNote.id), /EXPERIENCE_NOT_FOUND/);
    checks.noteManagementAndTwoStepDeleteConflict = true;
  }

  // 5. Real CLI verification of scripts/workflow-local.mjs (all ref + management subcommands)
  {
    const cliDir = path.join(root, 'cli-test');
    const cliEnv = { WCU_TEST_CASE_DIR: path.join(cliDir, 'cases') };
    const devtoolsFile = path.join(root, 'devtools-sample.json');
    await writeFile(
      devtoolsFile,
      JSON.stringify({
        title: 'CLI Flow',
        steps: [
          { type: 'navigate', url: 'https://cli.example.test/search' },
          { type: 'change', selectors: [['#q']], value: 'secret-draft-value' },
          { type: 'click', selectors: [['#go']] }
        ]
      })
    );

    const impCli = await runWorkflowCli(['import', devtoolsFile, '--name', 'CLI Search', '--description', 'CLI flow desc'], cliEnv);
    assert.equal(impCli.code, 0, impCli.stderr);
    const impJson = JSON.parse(impCli.stdout);
    assert.match(impJson.importRef, /^wcu-ref-/);

    // Save workflow from draft so CLI values / list / show / edit / recheck / prepare-delete / delete run end-to-end
    const draft = createDraftObject({
      draftId: 'draft-cli-1',
      expectedOrigin: 'https://cli.example.test',
      expectedRoute: 'https://cli.example.test/search',
      steps: [
        { type: 'navigate', urlTemplate: 'https://cli.example.test/search', origin: 'https://cli.example.test' },
        { type: 'set_value', selector: '#q', inputKey: 'query', inputType: 'text', sensitive: false, required: true },
        { type: 'click', selector: '#go', textHint: 'Go', risky: true, riskReason: 'interactive_click' }
      ]
    });
    await writeDraft(draft, cliEnv);

    const inspectCli = await runWorkflowCli(['inspect-draft', draft.draftId], cliEnv);
    assert.equal(inspectCli.code, 0, inspectCli.stderr);
    assert.equal(JSON.parse(inspectCli.stdout).draftId, draft.draftId);

    const intentCli = await runWorkflowCli(['intent', 'save_draft', '--draft', draft.draftId, '--name', 'CliSearchFlow'], cliEnv);
    assert.equal(intentCli.code, 0, intentCli.stderr);
    assert.match(JSON.parse(intentCli.stdout).intentRef, /^wcu-ref-/);

    const savedCli = await saveDraftAsWorkflow({ draftId: draft.draftId, name: 'CliSearchFlow' }, cliEnv);

    // values --file and --stdin
    const valsFile = path.join(root, 'vals.json');
    await writeFile(valsFile, JSON.stringify({ query: 'hello-file' }));
    const valFileCli = await runWorkflowCli(['values', savedCli.saved, '--file', valsFile], cliEnv);
    assert.equal(valFileCli.code, 0, valFileCli.stderr);
    assert.match(JSON.parse(valFileCli.stdout).valuesRef, /^wcu-ref-/);

    const valStdinCli = await runWorkflowCli(['values', savedCli.saved, '--stdin'], cliEnv, JSON.stringify({ query: 'hello-stdin' }));
    assert.equal(valStdinCli.code, 0, valStdinCli.stderr);
    assert.match(JSON.parse(valStdinCli.stdout).valuesRef, /^wcu-ref-/);

    // Drift -> list -> show -> recheck -> edit -> disable -> enable -> prepare-delete -> conflict -> delete
    await recordWorkflowOutcome(savedCli.saved, { ok: false, reason: 'WORKFLOW_TARGET_NOT_FOUND', expectedDigest: savedCli.digest }, cliEnv);
    const listCli = await runWorkflowCli(['list'], cliEnv);
    assert.equal(listCli.code, 0, listCli.stderr);
    assert.equal(JSON.parse(listCli.stdout).workflows.length, 1);

    const showCli = await runWorkflowCli(['show', savedCli.saved], cliEnv);
    assert.equal(showCli.code, 0, showCli.stderr);
    const shown = JSON.parse(showCli.stdout);
    assert.equal(shown.needsRecheck, true);

    const staleRecheck = await runWorkflowCli(['recheck', savedCli.saved, '--revision', 'bad-rev', '--digest', shown.digest], cliEnv);
    assert.notEqual(staleRecheck.code, 0);
    assert.match(staleRecheck.stderr, /WORKFLOW_CONFLICT/);

    const recheckCli = await runWorkflowCli(['recheck', savedCli.saved, '--revision', shown.revision, '--digest', shown.digest], cliEnv);
    assert.equal(recheckCli.code, 0, recheckCli.stderr);
    const afterRecheck = JSON.parse(recheckCli.stdout);
    assert.equal(afterRecheck.needsRecheck, false);

    const editCli = await runWorkflowCli(
      ['edit', savedCli.saved, '--aliases', '搜索,search', '--description', 'Updated CLI desc', '--revision', afterRecheck.revision, '--digest', afterRecheck.digest],
      cliEnv
    );
    assert.equal(editCli.code, 0, editCli.stderr);
    const afterEdit = JSON.parse(editCli.stdout);
    assert.deepEqual(afterEdit.aliases, ['搜索', 'search']);

    const prepDelCli = await runWorkflowCli(['prepare-delete', savedCli.saved, '--revision', afterEdit.revision, '--digest', afterEdit.digest], cliEnv);
    assert.equal(prepDelCli.code, 0, prepDelCli.stderr);
    const prepDel = JSON.parse(prepDelCli.stdout);
    assert.match(prepDel.deleteToken, /^wcu-ref-/);

    const delCli = await runWorkflowCli(['delete', savedCli.saved, '--token', prepDel.deleteToken], cliEnv);
    assert.equal(delCli.code, 0, delCli.stderr);
    assert.equal(JSON.parse(delCli.stdout).deleted, true);

    const listAfterDel = await runWorkflowCli(['list'], cliEnv);
    assert.equal(JSON.parse(listAfterDel.stdout).workflows.length, 0);
    checks.workflowLocalCliFullFlow = true;
  }

  console.log(
    JSON.stringify({
      passed: true,
      suite: 'm1-workflow-state',
      version: '0.1.0',
      matrixIds: MATRIX_IDS,
      env: { platform: process.platform, node: process.version },
      durationMs: Date.now() - startedAt,
      checks
    })
  );
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
