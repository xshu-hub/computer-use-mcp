// Exercise management handlers, revision conflicts, two-step atomic deletes,
// consistent CLI/HTTP/ManagementService responses, and expired ref cleanup.
// Zero desktop interaction; isolated temp directory.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadStartup } from '../../../mcp/config.mjs';
import { createManagementService } from '../../../mcp/management-service.mjs';
import { appForUrl, saveNote } from '../../../mcp/experience.mjs';
import {
  createExperienceHandler,
  createManagementHandlers
} from '../../../mcp/experience-learner.mjs';
import {
  recordWorkflowOutcome,
  saveDraftAsWorkflow
} from '../../../mcp/test-cases.mjs';
import { createDraftObject, writeDraft } from '../../../mcp/workflow-recorder.mjs';
import {
  MAX_REF_TTL_MS,
  createImportRef,
  createIntentRef,
  createValuesRef,
  workflowRefsDir
} from '../../../mcp/workflow-refs.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const WORKFLOW_CLI = path.join(REPO_ROOT, 'scripts', 'workflow-local.mjs');

function runWorkflowLocal(args, env) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [WORKFLOW_CLI, ...args],
      { env: { ...process.env, ...env }, timeout: 15000, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '')
        });
      }
    );
  });
}

async function httpJson(url, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
}

const startedAt = Date.now();
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-wf-mgmt-'));
const env = {
  ...process.env,
  WCU_DATA_DIR: root,
  WCU_EXPERIENCE_DIR: path.join(root, 'experience'),
  WCU_TEST_CASE_DIR: path.join(root, 'cases')
};
const checks = {};

let httpServer = null;
let mgmtService = null;

try {
  const owner = { principal: 'local-user:owner-f' };
  const otherOwner = { principal: 'local-user:other' };
  const handlers = createManagementHandlers({ env, owner });
  const startup = loadStartup({ argv: [], env });
  const identity = { identityKey: 'owner-f' };
  const actor = { principal: 'local-user:owner-f', source: 'ui' };
  mgmtService = createManagementService({ startup, env, identity });
  const invokeSvc = (command, payload) => mgmtService.invoke({ command, payload, actor });

  // 1. Unified note management: revision conflict shape, prepare/edit/confirm conflict, atomic race, ownerScope
  {
    const app = appForUrl('https://billing.example.test/invoices');
    const saved1 = await saveNote(app, { text: 'Initial invoice note' }, env);
    const saved2 = await saveNote(app, { text: 'Second note to delete via legacy' }, env);

    const listed = await handlers.notes.list();
    assert.equal(listed.apps.length, 1);
    const shown = await handlers.notes.showApp(app.key);
    assert.equal(shown.key, app.key);
    assert.equal(shown.notes.length, 2);
    const rev0 = shown.revision;
    assert.ok(typeof rev0 === 'string' && rev0.length === 16);

    // Edit with stale revision returns EXPERIENCE_CONFLICT + revision + details.actualRevision
    await assert.rejects(
      handlers.notes.edit(app.key, saved1.note.id, { text: 'stale', expectedRevision: '0'.repeat(16) }),
      (err) => {
        assert.equal(err.code, 'EXPERIENCE_CONFLICT');
        assert.equal(err.revision, rev0);
        assert.equal(err.details?.actualRevision, rev0);
        return true;
      }
    );

    // Same conflict through ManagementService maps to 409 WCU_VERSION_CONFLICT with details.actualRevision
    await assert.rejects(
      invokeSvc('notes.edit', { appKey: app.key, id: saved1.note.id, text: 'stale-svc', revision: '0'.repeat(16) }),
      (err) => {
        assert.equal(err.code, 'WCU_VERSION_CONFLICT');
        assert.equal(err.causeCode, 'EXPERIENCE_CONFLICT');
        assert.equal(err.status, 409);
        assert.equal(err.details?.actualRevision, rev0);
        return true;
      }
    );

    // Concurrent edits against the same revision: exactly 1 wins, the other gets EXPERIENCE_CONFLICT
    const concurrentEdits = await Promise.allSettled([
      handlers.notes.edit(app.key, saved1.note.id, { text: 'Concurrent edit A', expectedRevision: rev0 }),
      handlers.notes.edit(app.key, saved1.note.id, { text: 'Concurrent edit B', expectedRevision: rev0 })
    ]);
    const editFulfilled = concurrentEdits.filter((r) => r.status === 'fulfilled');
    const editRejected = concurrentEdits.filter((r) => r.status === 'rejected');
    assert.equal(editFulfilled.length, 1);
    assert.equal(editRejected.length, 1);
    assert.equal(editRejected[0].reason.code, 'EXPERIENCE_CONFLICT');
    const rev1 = (await handlers.notes.showApp(app.key)).revision;
    assert.notEqual(rev1, rev0);
    assert.equal(editRejected[0].reason.details?.actualRevision, rev1);

    // Two-step delete: prepare -> disable changes revision -> confirm MUST fail with EXPERIENCE_CONFLICT
    const prepBeforeEdit = await handlers.notes.prepareDelete(app.key, saved1.note.id, {
      expectedRevision: rev1,
      scope: owner
    });
    assert.ok(prepBeforeEdit.deleteToken.startsWith('wcu-ref-'));
    await handlers.notes.disable(app.key, saved1.note.id, { expectedRevision: rev1 });
    const appAfterDisable = await handlers.notes.showApp(app.key);
    const rev2 = appAfterDisable.revision;
    const noteRev2 = appAfterDisable.notes.find((n) => n.id === saved1.note.id).revision;
    assert.notEqual(rev2, rev1);

    await assert.rejects(
      handlers.notes.confirmDelete(app.key, saved1.note.id, {
        token: prepBeforeEdit.deleteToken,
        scope: owner
      }),
      (err) => {
        assert.equal(err.code, 'EXPERIENCE_CONFLICT');
        assert.equal(err.revision, noteRev2);
        assert.equal(err.details?.actualRevision, noteRev2);
        return true;
      }
    );
    // Note still exists after stale-confirm rejection
    assert.equal((await handlers.notes.showApp(app.key)).notes.some((n) => n.id === saved1.note.id), true);

    // Two-step delete: scope mismatch rejected (both object & string principal), then parallel confirm race has exactly 1 winner
    const prepRace = await handlers.notes.prepareDelete(app.key, saved1.note.id, {
      expectedRevision: rev2,
      scope: owner
    });
    await assert.rejects(
      handlers.notes.confirmDelete(app.key, saved1.note.id, {
        token: prepRace.deleteToken,
        scope: otherOwner
      }),
      { code: 'WORKFLOW_REF_INVALID' }
    );
    await assert.rejects(
      handlers.notes.confirmDelete(app.key, saved1.note.id, {
        token: prepRace.deleteToken,
        scope: 'local-user:other'
      }),
      { code: 'WORKFLOW_REF_INVALID' }
    );
    const noteConfirmRace = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        handlers.notes.confirmDelete(app.key, saved1.note.id, {
          token: prepRace.deleteToken,
          scope: owner
        })
      )
    );
    assert.equal(noteConfirmRace.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(
      noteConfirmRace.filter(
        (r) =>
          r.status === 'rejected' &&
          (r.reason?.code === 'WORKFLOW_REF_INVALID' || /^EXPERIENCE_NOT_FOUND:/.test(String(r.reason?.message ?? '')))
      ).length,
      5
    );
    // Replaying token after race MUST fail with WORKFLOW_REF_INVALID
    await assert.rejects(
      handlers.notes.confirmDelete(app.key, saved1.note.id, {
        token: prepRace.deleteToken,
        scope: owner
      }),
      { code: 'WORKFLOW_REF_INVALID' }
    );

    // Legacy deleteLegacy enforces revision through consume callback and succeeds with current revision
    const revAfterConfirm = (await handlers.notes.showApp(app.key)).revision;
    await assert.rejects(
      handlers.notes.deleteLegacy(app.key, saved2.note.id, async () => ({ revision: rev0 })),
      (err) => {
        assert.equal(err.code, 'EXPERIENCE_CONFLICT');
        assert.equal(err.revision, revAfterConfirm);
        assert.equal(err.details?.actualRevision, revAfterConfirm);
        return true;
      }
    );
    const delLegacy = await handlers.notes.deleteLegacy(app.key, saved2.note.id, async () => ({
      revision: revAfterConfirm
    }));
    assert.equal(delLegacy.deleted, true);
    checks.notesUnifiedAndRace = true;
  }

  // 2. Unified workflow management across createManagementHandlers, ManagementService, workflow-local CLI, and HTTP UI handler
  {
    const wfName = 'UnifiedBillingFlow';
    const draft = createDraftObject({
      draftId: 'draft-mgmt-billing',
      expectedOrigin: 'https://billing.example.test',
      expectedRoute: 'https://billing.example.test/invoices',
      steps: [
        { type: 'navigate', urlTemplate: 'https://billing.example.test/invoices', origin: 'https://billing.example.test' },
        { type: 'click', selector: '#refresh', textHint: 'Refresh', risky: false }
      ]
    });
    await writeDraft(draft, env);
    await saveDraftAsWorkflow(
      { draftId: draft.draftId, name: wfName, description: 'Open invoices and submit' },
      env
    );

    const shown0 = await handlers.workflows.show(wfName);
    const wfRev0 = shown0.revision;
    const wfDig0 = shown0.digest;
    assert.ok(typeof wfRev0 === 'string' && /^[a-f0-9]{16,64}$/.test(wfRev0));
    assert.ok(typeof wfDig0 === 'string' && /^[a-f0-9]{64}$/.test(wfDig0));

    // Stale edit through createManagementHandlers
    await assert.rejects(
      handlers.workflows.edit(wfName, {
        description: 'bad',
        expectedRevision: 'f'.repeat(16),
        expectedDigest: wfDig0
      }),
      (err) => {
        assert.equal(err.code, 'WORKFLOW_CONFLICT');
        assert.equal(err.revision, wfRev0);
        assert.equal(err.details?.actualRevision, wfRev0);
        return true;
      }
    );

    // Stale edit through HTTP experience handler returns HTTP 409 with revision + details.actualRevision
    const expHandler = createExperienceHandler(null, { trustTransport: true, env, owner });
    httpServer = http.createServer(async (req, res) => {
      await expHandler(req, res);
    });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = httpServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}/`;

    const originHeader = `http://127.0.0.1:${port}`;
    const crossOriginDenied = await httpJson(baseUrl, {
      method: 'POST',
      headers: { origin: 'https://evil.example.test' },
      body: {
        op: 'workflow-alias',
        name: wfName,
        aliases: ['nope'],
        revision: wfRev0,
        digest: wfDig0
      }
    });
    assert.equal(crossOriginDenied.status, 403);

    const httpConflict = await httpJson(baseUrl, {
      method: 'POST',
      headers: { origin: originHeader, 'sec-fetch-site': 'same-origin', 'x-wcu-request': '1' },
      body: {
        op: 'workflow-alias',
        name: wfName,
        aliases: ['invoice-refresh'],
        revision: 'f'.repeat(24),
        digest: wfDig0
      }
    });
    assert.equal(httpConflict.status, 409);
    assert.equal(httpConflict.json?.error, 'WORKFLOW_CONFLICT');
    assert.equal(httpConflict.json?.revision, wfRev0);
    assert.equal(httpConflict.json?.details?.actualRevision, wfRev0);

    // Edit via scripts/workflow-local.mjs CLI shares same storage & revision semantics
    const cliShow = await runWorkflowLocal(['show', wfName], env);
    assert.equal(cliShow.code, 0, cliShow.stderr);
    assert.equal(JSON.parse(cliShow.stdout).revision, wfRev0);

    const cliEditConflict = await runWorkflowLocal(
      ['edit', wfName, '--description', 'Stale CLI', '--revision', 'f'.repeat(16), '--digest', wfDig0],
      env
    );
    assert.notEqual(cliEditConflict.code, 0);
    assert.match(cliEditConflict.stderr, /WORKFLOW_CONFLICT/);

    const cliEditOk = await runWorkflowLocal(
      ['edit', wfName, '--description', 'Updated via workflow-local CLI', '--revision', wfRev0, '--digest', wfDig0],
      env
    );
    assert.equal(cliEditOk.code, 0, cliEditOk.stderr);
    const wfRev1 = JSON.parse(cliEditOk.stdout).revision;
    assert.notEqual(wfRev1, wfRev0);

    // ManagementService sees the CLI update immediately
    const svcShow = await invokeSvc('workflows.show', { name: wfName });
    assert.equal(svcShow.workflow.description, 'Updated via workflow-local CLI');
    assert.equal(svcShow.workflow.revision, wfRev1);

    // Simulate drift failure setting needsRecheck, then clear via workflow-local CLI
    await recordWorkflowOutcome(wfName, { ok: false, reason: 'WORKFLOW_PAGE_DRIFT' }, env);
    const afterDrift = await handlers.workflows.show(wfName);
    assert.equal(afterDrift.needsRecheck, true);
    const cliRecheck = await runWorkflowLocal(
      ['recheck', wfName, '--revision', afterDrift.revision, '--digest', afterDrift.digest],
      env
    );
    assert.equal(cliRecheck.code, 0, cliRecheck.stderr);
    const afterRecheck = await handlers.workflows.show(wfName);
    assert.equal(afterRecheck.needsRecheck, false);

    // Concurrent workflow edits against same revision -> exactly 1 succeeds
    const wfRev2 = afterRecheck.revision;
    const wfDig2 = afterRecheck.digest;
    const wfConcurrentEdits = await Promise.allSettled([
      handlers.workflows.edit(wfName, { description: 'Race A', expectedRevision: wfRev2, expectedDigest: wfDig2 }),
      handlers.workflows.edit(wfName, { description: 'Race B', expectedRevision: wfRev2, expectedDigest: wfDig2 })
    ]);
    assert.equal(wfConcurrentEdits.filter((r) => r.status === 'fulfilled').length, 1);
    const wfRejected = wfConcurrentEdits.find((r) => r.status === 'rejected');
    assert.equal(wfRejected.reason.code, 'WORKFLOW_CONFLICT');
    const wfRev3 = wfConcurrentEdits.find((r) => r.status === 'fulfilled').value.revision;
    assert.equal(wfRejected.reason.details?.actualRevision, wfRev3);

    // Workflow prepareDelete -> disable changes revision -> confirmDelete MUST fail with WORKFLOW_CONFLICT
    const wfPrepStale = await handlers.workflows.prepareDelete(wfName, {
      expectedRevision: wfRev3,
      expectedDigest: wfDig2,
      scope: owner
    });
    const wfDisabled = await handlers.workflows.disable(wfName, {
      expectedRevision: wfRev3,
      expectedDigest: wfDig2
    });
    const wfRev4 = wfDisabled.revision;
    await assert.rejects(
      handlers.workflows.confirmDelete(wfName, {
        token: wfPrepStale.deleteToken,
        scope: owner
      }),
      (err) => {
        assert.equal(err.code, 'WORKFLOW_CONFLICT');
        assert.equal(err.revision, wfRev4);
        assert.equal(err.details?.actualRevision, wfRev4);
        return true;
      }
    );

    // Workflow prepareDelete -> parallel confirmDelete race -> exactly 1 winner
    const wfPrepRace = await handlers.workflows.prepareDelete(wfName, {
      expectedRevision: wfRev4,
      expectedDigest: wfDig2,
      scope: owner
    });
    // Cross-owner confirm rejected
    await assert.rejects(
      handlers.workflows.confirmDelete(wfName, {
        token: wfPrepRace.deleteToken,
        scope: { principal: 'http-client:other' }
      }),
      { code: 'WORKFLOW_REF_INVALID' }
    );
    const wfConfirmRace = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        handlers.workflows.confirmDelete(wfName, {
          token: wfPrepRace.deleteToken,
          scope: owner
        })
      )
    );
    assert.equal(wfConfirmRace.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(
      wfConfirmRace.filter(
        (r) =>
          r.status === 'rejected' &&
          (r.reason?.code === 'WORKFLOW_REF_INVALID' ||
            r.reason?.code === 'TEST_CASE_NOT_FOUND' ||
            /^TEST_CASE_NOT_FOUND:/.test(String(r.reason?.message ?? '')))
      ).length,
      5
    );
    // Replaying token after race fails with WORKFLOW_REF_INVALID
    await assert.rejects(
      handlers.workflows.confirmDelete(wfName, {
        token: wfPrepRace.deleteToken,
        scope: owner
      }),
      { code: 'WORKFLOW_REF_INVALID' }
    );
    assert.equal((await handlers.workflows.list()).workflows.length, 0);
    checks.workflowsUnifiedCliHttpRace = true;
  }

  // 3. Deterministic expired ticket cleanup across delete/import/values/intent refs
  {
    const refsEnv = { WCU_TEST_CASE_DIR: path.join(root, 'expiry-cases') };
    const t0 = 1_700_000_000_000;
    const refsDir = workflowRefsDir(refsEnv);

    const expDraft = createDraftObject({
      draftId: 'draft-mgmt-expiry',
      expectedOrigin: 'https://exp.example.test',
      expectedRoute: 'https://exp.example.test/',
      steps: [
        { type: 'navigate', urlTemplate: 'https://exp.example.test/', origin: 'https://exp.example.test' },
        { type: 'set_value', selector: '#email', inputKey: 'email', inputType: 'email', sensitive: false }
      ]
    });
    await writeDraft(expDraft, refsEnv);
    await saveDraftAsWorkflow(
      { draftId: expDraft.draftId, name: 'ExpiryTargetFlow', description: 'Target for expiry test' },
      refsEnv
    );
    const expHandlers = createManagementHandlers({ env: refsEnv, owner });

    const delRef = await expHandlers.workflows.prepareDelete('ExpiryTargetFlow', {
      scope: owner,
      now: t0
    });
    const impRef = await createImportRef({
      devtoolsJson: JSON.stringify({ title: 'T', steps: [{ type: 'navigate', url: 'https://exp.example.test/' }] }),
      env: refsEnv,
      now: t0
    });
    const valRef = await createValuesRef({
      name: 'ExpiryTargetFlow',
      values: { email: 'user@example.test' },
      scope: owner,
      env: refsEnv,
      now: t0
    });
    const intRef = await createIntentRef({
      operation: 'start_record',
      browserTab: 't1',
      env: refsEnv,
      now: t0
    });

    const beforeFiles = (await readdir(refsDir)).filter((f) => f.endsWith('.json'));
    assert.equal(beforeFiles.length, 4);

    // Advance virtual clock beyond MAX_REF_TTL_MS and trigger active cleanup via confirmDelete
    const t1 = t0 + MAX_REF_TTL_MS + 5000;
    await assert.rejects(
      expHandlers.workflows.confirmDelete('ExpiryTargetFlow', {
        token: delRef.deleteToken,
        scope: owner,
        now: t1
      }),
      { code: 'WORKFLOW_REF_INVALID' }
    );

    // Verify all 4 expired ticket files were swept from disk
    const afterFiles = (await readdir(refsDir)).filter((f) => f.endsWith('.json'));
    assert.equal(afterFiles.length, 0, `Expected expired refs swept, remaining: ${afterFiles.join(', ')}`);
    assert.ok(impRef.importRef && valRef.valuesRef && intRef.intentRef);
    checks.expiredTicketSweep = true;
  }

  console.log(JSON.stringify({ ok: true, suite: 'm2/workflow/management-handlers', durationMs: Date.now() - startedAt, checks }));
} finally {
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  if (mgmtService) await mgmtService.close();
  await rm(root, { recursive: true, force: true });
}
