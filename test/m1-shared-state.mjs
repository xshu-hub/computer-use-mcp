// M1 Shared-State & Persistence Concurrency Gate (W4).
// Covers C-025, C-118, C-119, C-120, C-124, C-125, C-127, C-129, C-166, C-168, C-169, C-170.
// Uses isolated temp directories and real multi-process child workers; zero desktop input.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import {
  claimGrantTicketAsync,
  consumeGrantAsync,
  currentLockOwnerIdentity,
  mintGrant
} from '../mcp/policy.mjs';
import {
  consumeImportRef,
  consumeIntentRef,
  consumeValuesRef,
  createImportRef,
  createIntentRef,
  createValuesRef,
  sweepExpiredRefsSync,
  workflowRefsDir
} from '../mcp/workflow-refs.mjs';
import { createDraftObject, writeDraft } from '../mcp/workflow-recorder.mjs';
import { saveDraftAsWorkflow } from '../mcp/test-cases.mjs';
import * as learning from '../mcp/experience.mjs';
import {
  computeSourceStamp,
  learnedIndexPath,
  rebuildLearnedIndex
} from '../mcp/learned-index.mjs';
import { createScopedStateStore, workspaceDirName } from '../mcp/scoped-state.mjs';
import { ScopedTreeDeltas } from '../mcp/observation-budget.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const MATRIX_IDS = ['C-025', 'C-118', 'C-119', 'C-120', 'C-124', 'C-125', 'C-127', 'C-129', 'C-166', 'C-168', 'C-169', 'C-170'];

// ---------------------------------------------------------------------------
// Multi-process child worker mode
// ---------------------------------------------------------------------------
if (process.argv.includes('--worker')) {
  const mode = process.argv[process.argv.indexOf('--worker') + 1];
  const payload = JSON.parse(process.argv[process.argv.indexOf('--payload') + 1]);
  const out = {};

  if (mode === 'consume-distinct-grants') {
    const { grants, secret, ledger, now } = payload;
    let ok = 0;
    const errors = [];
    for (const item of grants) {
      try {
        const res = await consumeGrantAsync(item.token, item.name, item.args, secret, new Map(), now, ledger, { lockTimeoutMs: 8000 });
        if (res) ok++;
        else errors.push('false');
      } catch (err) {
        errors.push(String(err?.message ?? err));
      }
    }
    out.ok = ok;
    out.errors = errors;
  } else if (mode === 'consume-same-grant') {
    const { token, name, args, secret, ledger, now, startAt } = payload;
    const wait = startAt - Date.now();
    if (wait > 0) await delay(wait);
    try {
      out.ok = await consumeGrantAsync(token, name, args, secret, new Map(), now, ledger, { lockTimeoutMs: 8000 });
    } catch (err) {
      out.ok = false;
      out.error = String(err?.message ?? err);
    }
  } else if (mode === 'consume-ref') {
    const { kind, refId, casesDir, workflowName, workflowDigest, expectedIntent, scope, startAt } = payload;
    const wait = startAt - Date.now();
    if (wait > 0) await delay(wait);
    const env = { WCU_TEST_CASE_DIR: casesDir };
    try {
      if (kind === 'import') {
        const draft = await consumeImportRef(refId, { env, scope, retryMs: 4000 });
        out.ok = Boolean(draft?.draftId);
      } else if (kind === 'values') {
        const vals = await consumeValuesRef(refId, { workflowName, workflowDigest, env, scope, retryMs: 4000 });
        out.ok = Boolean(vals && typeof vals === 'object');
      } else if (kind === 'intent') {
        const binding = await consumeIntentRef(refId, expectedIntent, { env, scope, retryMs: 4000 });
        out.ok = Boolean(binding?.operation);
      }
    } catch (err) {
      out.ok = false;
      out.error = String(err?.message ?? err);
    }
  } else if (mode === 'create-300th-app') {
    const { expDir, appKey, appLabel, startAt } = payload;
    const wait = startAt - Date.now();
    if (wait > 0) await delay(wait);
    const env = { WCU_EXPERIENCE_DIR: expDir };
    try {
      await learning.saveNote({ key: appKey, label: appLabel, kind: 'window' }, { text: `note for ${appLabel}` }, env);
      out.ok = true;
    } catch (err) {
      out.ok = false;
      out.error = String(err?.message ?? err);
    }
  } else if (mode === 'settle-turn') {
    const { expDir, scopeKey, turn, settlementKey, outcome, since, until, autoMode, count, startAt } = payload;
    const wait = startAt - Date.now();
    if (wait > 0) await delay(wait);
    const env = { WCU_EXPERIENCE_DIR: expDir };
    const results = await Promise.all(
      Array.from({ length: count }, () =>
        learning.settleTurn({ scopeKey, turn, settlementKey, outcome, since, until, autoMode, env })
      )
    );
    out.settledCount = results.filter((r) => r.settled).length;
    out.duplicateCount = results.filter((r) => r.duplicate).length;
  } else {
    throw Error(`Unknown worker mode: ${mode}`);
  }

  process.stdout.write(JSON.stringify(out));
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function runWorker(mode, payload, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [THIS_FILE, '--worker', mode, '--payload', JSON.stringify(payload)],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          return reject(Error(`Worker ${mode} failed: ${err.message}\nstderr: ${stderr}\nstdout: ${stdout}`));
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseErr) {
          reject(Error(`Worker ${mode} invalid JSON (${parseErr.message}): ${stdout}`));
        }
      }
    );
  });
}

function holdReadOnlyShareLockWindows(filePath, holdMs) {
  if (process.platform !== 'win32') return null;
  const escaped = filePath.replaceAll("'", "''");
  const script = `$fs = [System.IO.File]::Open('${escaped}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read); Write-Output 'LOCKED'; Start-Sleep -Milliseconds ${Math.trunc(holdMs)}; $fs.Close(); Write-Output 'UNLOCKED'`;
  return new Promise((resolve, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: holdMs + 10000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) reject(Error(`Share-lock holder failed: ${err.message} ${stderr}`));
        else resolve(stdout);
      }
    );
    let readyResolved = false;
    child.stdout.on('data', (chunk) => {
      if (!readyResolved && String(chunk).includes('LOCKED')) {
        readyResolved = true;
        resolve.onLocked?.();
      }
    });
  });
}

const startedAt = Date.now();
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m1-shared-state-'));
const checks = {};

try {
  // 1. 4 child processes x 20 distinct grants (80 total) concurrently against shared ledger
  {
    const ledger = path.join(root, 'approval-grants.json');
    const secret = 'm1-shared-secret-key';
    const now = Date.now();
    const batches = Array.from({ length: 4 }, (_, procIdx) =>
      Array.from({ length: 20 }, (_, i) => {
        const args = { target: `app-${procIdx}-${i}.exe`, arguments: `--job=${procIdx}-${i}` };
        return {
          name: 'launch_app',
          args,
          token: mintGrant('launch_app', args, secret, now)
        };
      })
    );
    const workerResults = await Promise.all(
      batches.map((grants) => runWorker('consume-distinct-grants', { grants, secret, ledger, now }))
    );
    const totalOk = workerResults.reduce((sum, r) => sum + r.ok, 0);
    assert.equal(totalOk, 80, `All 80 distinct grants across 4 processes must succeed (got ${JSON.stringify(workerResults)})`);
    const ledgerJson = JSON.parse(await readFile(ledger, 'utf8'));
    assert.equal(ledgerJson.used.length, 80, 'Ledger must persist all 80 unique nonces');
    checks.fourProc80DistinctGrants = true;
  }

  // 2. 10-way concurrent consumption of SAME grant nonce (multi-process) -> exactly 1 succeeds
  {
    const ledger = path.join(root, 'same-grant-ledger.json');
    const secret = 'm1-same-nonce-secret';
    const now = Date.now();
    const args = { target: 'deploy.exe', arguments: '--prod' };
    const token = mintGrant('launch_app', args, secret, now);
    const startAt = Date.now() + 250;
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        runWorker('consume-same-grant', { token, name: 'launch_app', args, secret, ledger, now, startAt })
      )
    );
    const winners = results.filter((r) => r.ok === true);
    assert.equal(winners.length, 1, `10-way same-nonce race must have exactly 1 winner (got ${winners.length})`);

    // Claimed grant ticket enforces single completion
    const ticketToken = mintGrant('launch_app', args, secret, now);
    const claimed = await claimGrantTicketAsync(ticketToken, 'launch_app', args, secret, new Map(), now, ledger);
    assert.equal(claimed.ok, true);
    let ran = 0;
    claimed.ticket.completeOnce(() => { ran++; });
    assert.equal(ran, 1);
    assert.throws(() => claimed.ticket.completeOnce(() => { ran++; }), /WCU_GRANT_ALREADY_COMPLETED/);
    assert.equal(ran, 1);
    checks.tenWaySameNonceExactlyOnce = true;
  }

  // 3. Dead v2 lock recovery vs live lock & legacy v1 lock protection
  {
    const ledger = path.join(root, 'recover-ledger.json');
    const lock = ledger + '.lock';
    const secret = 'm1-recover-secret';
    const now = Date.now();
    const args = { target: 'recover.exe', arguments: '--ok' };

    // Dead v2 lock (nonexistent PID) is recovered cleanly under .recover lock
    const deadOwner = { ...currentLockOwnerIdentity('wcu-approval'), pid: 99999999 };
    await writeFile(lock, JSON.stringify(deadOwner), 'utf8');
    const tok1 = mintGrant('launch_app', args, secret, now);
    assert.equal(await consumeGrantAsync(tok1, 'launch_app', args, secret, new Map(), now, ledger, { lockTimeoutMs: 2000 }), true);

    // Live v2 lock (confirmed alive via probeOwner) fails closed and is NOT deleted
    const liveOwner = { ...currentLockOwnerIdentity('wcu-approval'), pid: 777777 };
    const liveRaw = JSON.stringify(liveOwner);
    await writeFile(lock, liveRaw, 'utf8');
    const tok2 = mintGrant('launch_app', args, secret, now);
    await assert.rejects(
      consumeGrantAsync(tok2, 'launch_app', args, secret, new Map(), now, ledger, {
        lockTimeoutMs: 120,
        probeOwner: () => ({ known: true, alive: true })
      }),
      /WCU_APPROVAL_STATE_UNAVAILABLE/
    );
    assert.equal(await readFile(lock, 'utf8'), liveRaw, 'Live v2 lock must remain untouched');
    await rm(lock, { force: true });

    // Legacy v1 lock fails closed and is NOT deleted
    const legacyRaw = JSON.stringify({ marker: 'wcu-approval', pid: 99999999 });
    await writeFile(lock, legacyRaw, 'utf8');
    await assert.rejects(
      consumeGrantAsync(tok2, 'launch_app', args, secret, new Map(), now, ledger, { lockTimeoutMs: 120 }),
      /WCU_APPROVAL_STATE_UNAVAILABLE/
    );
    assert.equal(await readFile(lock, 'utf8'), legacyRaw, 'Legacy v1 lock must remain untouched');
    await rm(lock, { force: true });
    checks.deadV2LockRecoveryAndLiveProtection = true;
  }

  // 4. 10-way concurrent SAME importRef, valuesRef, intentRef (multi-process) -> exactly 1 each
  {
    const casesDir = path.join(root, 'refs-cases');
    const env = { WCU_TEST_CASE_DIR: casesDir };
    const devtoolsJson = JSON.stringify({
      title: 'Ref Race Flow',
      steps: [
        { type: 'navigate', url: 'https://ref-race.example.test/form' },
        { type: 'change', selectors: [['#email']], value: 'user@example.test' },
        { type: 'click', selectors: [['#submit']] }
      ]
    });

    // 4a. importRef 10-way race
    const imp = await createImportRef({ devtoolsJson, env });
    const startImp = Date.now() + 250;
    const impResults = await Promise.all(
      Array.from({ length: 10 }, () => runWorker('consume-ref', { kind: 'import', refId: imp.importRef, casesDir, startAt: startImp }))
    );
    assert.equal(impResults.filter((r) => r.ok).length, 1, '10-way importRef must succeed exactly once');

    // Save workflow so we can test valuesRef & intentRef
    const draft = createDraftObject({
      draftId: 'draft-ref-race-1',
      expectedOrigin: 'https://ref-race.example.test',
      expectedRoute: 'https://ref-race.example.test/form',
      steps: [
        { type: 'navigate', urlTemplate: 'https://ref-race.example.test/form', origin: 'https://ref-race.example.test' },
        { type: 'set_value', selector: '#email', inputKey: 'email', inputType: 'email', sensitive: false, required: true }
      ]
    });
    await writeDraft(draft, env);
    const saved = await saveDraftAsWorkflow({ draftId: draft.draftId, name: 'RefRaceFlow' }, env);

    // 4b. valuesRef 10-way race
    const valRef = await createValuesRef({ name: saved.saved, values: { email: 'alice@example.test' }, env });
    const startVal = Date.now() + 250;
    const valResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        runWorker('consume-ref', {
          kind: 'values',
          refId: valRef.valuesRef,
          casesDir,
          workflowName: saved.saved,
          workflowDigest: saved.digest,
          startAt: startVal
        })
      )
    );
    assert.equal(valResults.filter((r) => r.ok).length, 1, '10-way valuesRef must succeed exactly once');

    // 4c. intentRef 10-way race
    const intentRef = await createIntentRef({ operation: 'start_record', browserTab: 't1', env });
    const startInt = Date.now() + 250;
    const intResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        runWorker('consume-ref', {
          kind: 'intent',
          refId: intentRef.intentRef,
          casesDir,
          expectedIntent: { operation: 'start_record', browserTab: 't1' },
          startAt: startInt
        })
      )
    );
    assert.equal(intResults.filter((r) => r.ok).length, 1, '10-way intentRef must succeed exactly once');
    checks.tenWayRefsExactlyOnce = true;

    // 5. Wrong-kind / wrong-digest / wrong-scope / wrong-binding precheck MUST NOT consume ref
    const scoped = { connectionId: 'conn-A', principal: 'local', browserSession: 'worker-1' };
    const localRef = await createImportRef({ devtoolsJson, env });
    await assert.rejects(consumeImportRef(localRef.importRef, { scope: scoped, env }), /WORKFLOW_REF_INVALID/);
    await assert.rejects(consumeImportRef(localRef.importRef, { scope: { principal: 'http-client:fixture' }, env }), /WORKFLOW_REF_INVALID/);
    assert.equal((await consumeImportRef(localRef.importRef, { env })).kind, 'browser_workflow_draft');
    const scopedImp = await createImportRef({ devtoolsJson, scope: scoped, env });
    await assert.rejects(consumeValuesRef(scopedImp.importRef, { workflowName: saved.saved, workflowDigest: saved.digest, scope: scoped, env }), /WORKFLOW_REF_INVALID/);
    await assert.rejects(consumeImportRef(scopedImp.importRef, { scope: { ...scoped, browserSession: 'worker-2' }, env }), /WORKFLOW_REF_INVALID/);
    const validImp = await consumeImportRef(scopedImp.importRef, { scope: scoped, env });
    assert.equal(validImp.kind, 'browser_workflow_draft', 'Valid consumer must succeed after wrong probes');

    // Wrong workflow digest probe racing concurrently against valid valuesRef consumer
    const valRace = await createValuesRef({ name: saved.saved, values: { email: 'bob@example.test' }, env });
    const [wrongDigestRes, validDigestRes] = await Promise.allSettled([
      consumeValuesRef(valRace.valuesRef, { workflowName: saved.saved, workflowDigest: '0'.repeat(64), env }),
      consumeValuesRef(valRace.valuesRef, { workflowName: saved.saved, workflowDigest: saved.digest, env })
    ]);
    assert.equal(wrongDigestRes.status, 'rejected');
    assert.equal(validDigestRes.status, 'fulfilled');
    assert.equal(validDigestRes.value.email, 'bob@example.test');
    checks.wrongProbePrecheckPreservesRef = true;

    // 6. Crash-after-claim + sweep + expiry + Windows legacy-reader sharing conflict retry
    const crashImp = await createImportRef({ devtoolsJson, env });
    let capturedClaimedPath = null;
    await assert.rejects(
      consumeImportRef(crashImp.importRef, {
        env,
        onAfterClaim(claimedFile) {
          capturedClaimedPath = claimedFile;
          throw Object.assign(Error('SIMULATED_CRASH_AFTER_CLAIM'), { leaveClaimedForCrashTest: true });
        }
      }),
      /SIMULATED_CRASH_AFTER_CLAIM/
    );
    assert.ok(capturedClaimedPath, 'Claimed path must exist after simulated crash');
    // Original path must NOT be restored -> replay fails
    await assert.rejects(consumeImportRef(crashImp.importRef, { env }), /WORKFLOW_REF_INVALID/);
    const refsDirEntriesBefore = await readdir(workflowRefsDir(env));
    assert.ok(refsDirEntriesBefore.some((f) => f === path.basename(capturedClaimedPath)));
    sweepExpiredRefsSync(env, Date.now() + 60000);
    const refsDirEntriesAfter = await readdir(workflowRefsDir(env));
    assert.equal(refsDirEntriesAfter.some((f) => f === path.basename(capturedClaimedPath)), false, 'Sweep must remove orphaned .claimed-* file');
    assert.equal(refsDirEntriesAfter.some((f) => f === `${crashImp.importRef}.json`), false, 'Sweep must NEVER restore claimed ref');

    // Expired ref rejected
    const nowExp = 100_000;
    const expImp = await createImportRef({ devtoolsJson, ttlMs: 1000, env, now: nowExp });
    await assert.rejects(consumeImportRef(expImp.importRef, { env, now: nowExp + 2000 }), /WORKFLOW_REF_INVALID/);

    // Windows legacy-reader sharing lock retry (EPERM/EACCES/EBUSY -> succeeds once reader closes)
    if (process.platform === 'win32') {
      const shareImp = await createImportRef({ devtoolsJson, env });
      const refPath = path.join(workflowRefsDir(env), `${shareImp.importRef}.json`);
      let onLockedResolve;
      const lockedReady = new Promise((r) => { onLockedResolve = r; });
      const escaped = refPath.replaceAll("'", "''");
      const psScript = `$fs = [System.IO.File]::Open('${escaped}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read); [Console]::WriteLine('LOCKED'); [Console]::Out.Flush(); Start-Sleep -Milliseconds 300; $fs.Close()`;
      const holderPromise = new Promise((resolve, reject) => {
        const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { timeout: 10000, windowsHide: true }, (err) => {
          if (err) reject(err); else resolve();
        });
        child.stdout.on('data', (chunk) => {
          if (String(chunk).includes('LOCKED')) onLockedResolve();
        });
      });
      await lockedReady;
      const consumedDuringLock = await consumeImportRef(shareImp.importRef, { env, retryMs: 4000 });
      await holderPromise;
      assert.equal(consumedDuringLock.kind, 'browser_workflow_draft', 'Consumer must retry past transient Windows sharing conflict and succeed');
      checks.windowsShareConflictRetry = true;
    } else {
      checks.windowsShareConflictRetry = 'skipped-non-win32';
    }
    checks.crashAfterClaimAndExpiry = true;
  }

  // 7. Concurrent creation of the 300th app (299 pre-seeded + 12 concurrent processes)
  {
    const expDir = path.join(root, 'exp-cap-300');
    const env = { WCU_EXPERIENCE_DIR: expDir };
    const appsFolder = path.join(expDir, 'apps');
    await mkdir(appsFolder, { recursive: true });
    // Pre-seed 299 valid app files directly for speed
    const { createHash } = await import('node:crypto');
    await Promise.all(
      Array.from({ length: 299 }, (_, i) => {
        const key = `win:seedapp${i}`;
        const h = createHash('sha256').update(key).digest('hex').slice(0, 16);
        const file = path.join(appsFolder, `win-seedapp${i}-${h}.json`);
        return writeFile(
          file,
          JSON.stringify({
            version: 1,
            key,
            label: `seedapp${i}`,
            kind: 'window',
            notes: [{ id: String(i + 1).padStart(8, '0'), text: `seed ${i}`, kind: 'do', source: 'user', created: new Date().toISOString(), shown: 0, wins: 0, losses: 0, streak: 0, off: false }]
          })
        );
      })
    );
    const startAt = Date.now() + 300;
    const raceResults = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        runWorker('create-300th-app', {
          expDir,
          appKey: `win:racerapp${i}`,
          appLabel: `racerapp${i}`,
          startAt
        })
      )
    );
    const successes = raceResults.filter((r) => r.ok === true);
    const fullErrors = raceResults.filter((r) => !r.ok && /EXPERIENCE_FULL/.test(r.error ?? ''));
    assert.equal(successes.length, 1, `Exactly 1 of 12 racers must create the 300th app (got ${successes.length}, errors=${JSON.stringify(raceResults.filter((r) => !r.ok))})`);
    assert.equal(fullErrors.length, 11, 'All other 11 racers must fail with EXPERIENCE_FULL');
    const listed = await learning.listApps(env);
    assert.equal(listed.length, 300, 'Total stored apps must be strictly capped at 300');
    checks.concurrent300thAppCap = true;
  }

  // 8. Out-of-order learned-index.json commit (older scan S1 attempts commit AFTER newer S2)
  {
    const idxRoot = path.join(root, 'idx-race');
    const env = {
      WCU_EXPERIENCE_DIR: path.join(idxRoot, 'exp'),
      WCU_TEST_CASE_DIR: path.join(idxRoot, 'cases'),
      WCU_LEARNED_INDEX_FILE: path.join(idxRoot, 'learned-index.json')
    };
    await learning.saveNote({ key: 'win:alpha', label: 'Alpha', kind: 'window' }, { text: 'Alpha tip one.' }, env);
    let s1PausedResolve;
    let s1ReleaseResolve;
    const s1Paused = new Promise((r) => { s1PausedResolve = r; });
    const s1Release = new Promise((r) => { s1ReleaseResolve = r; });

    const s1Promise = rebuildLearnedIndex(env, {
      persist: true,
      async beforeCommit() {
        s1PausedResolve();
        await s1Release;
      }
    });
    await s1Paused;

    // While S1 is paused right before acquiring the index lock, mutate sources and commit S2!
    await learning.saveNote({ key: 'win:beta', label: 'Beta', kind: 'window' }, { text: 'Beta tip two.' }, env);
    const s2 = await rebuildLearnedIndex(env, { persist: true });
    const liveStampAfterS2 = await computeSourceStamp(env);
    assert.equal(s2.sourceStamp, liveStampAfterS2);
    assert.equal(s2.entries.length, 2);

    // Release stale S1 -> S1 must refuse to overwrite S2 on disk!
    s1ReleaseResolve();
    await s1Promise;
    const diskIndex = JSON.parse(await readFile(learnedIndexPath(env), 'utf8'));
    assert.equal(diskIndex.sourceStamp, liveStampAfterS2, 'Disk learned-index.json must retain newer S2 stamp');
    assert.equal(diskIndex.entries.length, 2, 'Disk learned-index.json must keep both Alpha and Beta');
    checks.outOfOrderIndexCommitBlocked = true;
  }

  // 9. 100x concurrent duplicate turn settlement (multi-process + crash-after-stage + zero cross-scope scoring)
  {
    const expDir = path.join(root, 'exp-settle');
    const env = { WCU_EXPERIENCE_DIR: expDir };
    const calc = { key: 'win:calc', label: 'Calc', kind: 'window' };
    const paint = { key: 'win:paint', label: 'Paint', kind: 'window' };
    const n1 = (await learning.saveNote(calc, { text: 'Use keyboard digits in Calc.' }, env)).note;
    const n2 = (await learning.saveNote(paint, { text: 'Select brush tool first.' }, env)).note;

    const nowTs = Date.now();
    await learning.appendChannel({ at: nowTs, kind: 'shown', scopeKey: 'conn-A::ws-1', turn: 'conn-A::ws-1:1', app: calc.key, ids: [n1.id] }, env);
    await learning.appendChannel({ at: nowTs + 1, kind: 'call', scopeKey: 'conn-A::ws-1', turn: 'conn-A::ws-1:1', app: calc.key, label: 'Calc', tool: 'click', ok: true }, env);
    await learning.appendChannel({ at: nowTs + 2, kind: 'shown', scopeKey: 'conn-B::ws-2', turn: 'conn-B::ws-2:1', app: paint.key, ids: [n2.id] }, env);
    await learning.appendChannel({ at: nowTs + 3, kind: 'call', scopeKey: 'conn-B::ws-2', turn: 'conn-B::ws-2:1', app: paint.key, label: 'Paint', tool: 'click', ok: true }, env);

    // 4 child processes x 25 concurrent settlements = 100 duplicate calls for scope A
    const startAt = Date.now() + 250;
    const settleWorkers = await Promise.all(
      Array.from({ length: 4 }, () =>
        runWorker('settle-turn', {
          expDir,
          scopeKey: 'conn-A::ws-1',
          turn: 'conn-A::ws-1:1',
          settlementKey: 'conn-A::ws-1#1',
          outcome: 'done',
          since: nowTs - 100,
          until: nowTs + 500,
          autoMode: true,
          count: 25,
          startAt
        })
      )
    );
    const totalSettled = settleWorkers.reduce((sum, r) => sum + r.settledCount, 0);
    assert.equal(totalSettled, 1, 'Only one worker may commit the turn');
    assert.equal(settleWorkers.reduce((sum, r) => sum + r.duplicateCount, 0), 99);

    const calcAfter = (await learning.readApp(calc.key, env)).notes.find((n) => n.id === n1.id);
    const paintAfter = (await learning.readApp(paint.key, env)).notes.find((n) => n.id === n2.id);
    assert.equal(calcAfter.shown, 1, 'Calc note shown must be incremented EXACTLY ONCE across 100 concurrent settlements');
    assert.equal(calcAfter.wins, 1, 'Calc note wins must be incremented EXACTLY ONCE across 100 concurrent settlements');
    assert.equal(paintAfter.shown, 0, 'Unrelated scope-B note must NOT be cross-scored');
    const tracesAfterA = await learning.readTraces(env);
    assert.equal(tracesAfterA.length, 1, 'traces.jsonl must contain EXACTLY ONE trace for scope-A');

    const settleFile = path.join(learning.experienceDir(env), 'settlement-ledger.json');
    const savedLedger = await readFile(settleFile, 'utf8');
    await unlink(settleFile);
    await mkdir(settleFile);
    try {
      await assert.rejects(learning.settleTurn({ scopeKey: 'conn-B::ws-2', turn: 'conn-B::ws-2:1',
        settlementKey: 'conn-B::ws-2#1', env, autoMode: true, outcome: 'failed' }));
    } finally {
      await rmdir(settleFile);
      await writeFile(settleFile, savedLedger);
    }

    // Crash-after-stage recovery on scope-B: first call throws after staging, second resumes cleanly once
    await assert.rejects(
      learning.settleTurn({
        scopeKey: 'conn-B::ws-2',
        turn: 'conn-B::ws-2:1',
        settlementKey: 'conn-B::ws-2#1',
        outcome: 'failed',
        since: nowTs - 100,
        until: nowTs + 500,
        autoMode: true,
        env,
        onAfterStage() {
          throw Error('SIMULATED_CRASH_AFTER_STAGE');
        }
      }),
      /SIMULATED_CRASH_AFTER_STAGE/
    );
    const resumedB = await learning.settleTurn({
      scopeKey: 'conn-B::ws-2',
      turn: 'conn-B::ws-2:1',
      settlementKey: 'conn-B::ws-2#1',
      outcome: 'failed',
      since: nowTs - 100,
      until: nowTs + 500,
      autoMode: true,
      env
    });
    assert.equal(resumedB.settled, true);
    const dupB = await learning.settleTurn({
      scopeKey: 'conn-B::ws-2',
      turn: 'conn-B::ws-2:1',
      settlementKey: 'conn-B::ws-2#1',
      outcome: 'failed',
      since: nowTs - 100,
      until: nowTs + 500,
      autoMode: true,
      env
    });
    assert.equal(dupB.duplicate, true);
    const paintFinal = (await learning.readApp(paint.key, env)).notes.find((n) => n.id === n2.id);
    assert.deepEqual([paintFinal.shown, paintFinal.losses, paintFinal.streak], [1, 1, 1]);
    assert.equal((await learning.readTraces(env)).length, 2);
    checks.hundredWayIdempotentSettlementAndScopeIsolation = true;
  }

  // Local duplicates must follow the committed result, including after an
  // interrupted stage. The same key in a different ledger is independent.
  {
    const turn = { settlementKey: 'shared-turn', records: [], env: { WCU_EXPERIENCE_DIR: path.join(root, 'local-a') } };
    const other = { ...turn, env: { WCU_EXPERIENCE_DIR: path.join(root, 'local-b') } };
    const failed = learning.settleTurn({
      ...turn, outcome: 'failed', onAfterStage() { throw Error('INTERRUPTED_STAGE'); }
    });
    const [first, follower, independent] = await Promise.allSettled([
      failed, learning.settleTurn(turn), learning.settleTurn(other)
    ]);
    assert.equal(first.status, 'rejected');
    assert.match(first.reason.message, /INTERRUPTED_STAGE/);
    // One waiter resumes the durable stage. Its own default outcome must
    // never replace the failed outcome recorded by the interrupted writer.
    assert.equal(follower.status, 'fulfilled');
    assert.equal(follower.value.settled, true);
    assert.equal(follower.value.outcome, 'failed');
    assert.equal(independent.value.settled, true);
    assert.equal(independent.value.outcome, 'done');
    const duplicates = await Promise.all([learning.settleTurn(turn), learning.settleTurn(turn)]);
    for (const duplicate of duplicates) {
      assert.deepEqual(duplicate, { settled: false, duplicate: true, settlementKey: turn.settlementKey, outcome: 'failed' });
    }
    checks.localSettlementRetryAndLedgerIsolation = true;
  }

  // 10. Scoped state isolation & NTFS-safe collision-free workspace directory names
  {
    const dirNames = new Set();
    for (const [conn, ws] of [
      ['conn-A', 'worker-1'],
      ['conn-A', 'Worker-1'],
      ['conn-A', 'worker.'],
      ['conn-A', 'CON'],
      ['conn-A', 'NUL'],
      ['conn-A', 'PRN'],
      ['conn-A', 'COM1'],
      ['conn-B', 'worker-1']
    ]) {
      const d = workspaceDirName(conn, ws);
      assert.match(d, /^workspace-[a-f0-9]{64}$/, `workspaceDirName must use fixed workspace-<sha256> format: ${d}`);
      assert.equal(dirNames.has(d), false, `Collision detected for ${conn}/${ws}`);
      dirNames.add(d);
    }

    const store = createScopedStateStore({ env: { WCU_LEARNING_MODE: 'auto' } });
    const ctxA1 = { connectionId: 'conn-A', principal: 'user1', browserSession: 'worker-1', turnId: 1 };
    const ctxA2 = { connectionId: 'conn-A', principal: 'user1', browserSession: 'Worker-1', turnId: 1 };
    const ctxB1 = { connectionId: 'conn-B', principal: 'user1', browserSession: 'worker-1', turnId: 1 };

    await store.recordCall(ctxA1, { tool: 'set_value', app: 'web:a.test', ok: true }, { appendToChannel: false });
    await store.recordCall(ctxA2, { tool: 'click', app: 'web:a2.test', ok: true }, { appendToChannel: false });
    await store.recordCall(ctxB1, { tool: 'find', app: 'web:b.test', ok: true }, { appendToChannel: false });

    assert.deepEqual(store.readRecent(ctxA1).actions.map((a) => a.app), ['web:a.test']);
    assert.deepEqual(store.readRecent(ctxA2).actions.map((a) => a.app), ['web:a2.test']);
    assert.deepEqual(store.readRecent(ctxB1).actions.map((a) => a.app), ['web:b.test']);

    // Recall dedup isolated across workspaces and connections
    assert.equal(store.shouldAttachRecall(ctxA1, 'notes', 'win:notepad'), true);
    store.markRecallAttached(ctxA1, 'notes', 'win:notepad');
    assert.equal(store.shouldAttachRecall(ctxA1, 'notes', 'win:notepad'), false);
    assert.equal(store.shouldAttachRecall(ctxA2, 'notes', 'win:notepad'), true);
    assert.equal(store.shouldAttachRecall(ctxB1, 'notes', 'win:notepad'), true);

    // Observation TreeDeltas isolated per scope
    const scopedDeltas = new ScopedTreeDeltas({ limitPerScope: 6 });
    const treeA = { tree: { id: 'r1', name: 'A', role: 'Window', children: [{ id: 'c1', name: 'BtnA', role: 'Button' }] } };
    const treeB = { tree: { id: 'r1', name: 'B', role: 'Window', children: [{ id: 'c2', name: 'BtnB', role: 'Button' }] } };
    const dA = scopedDeltas.apply('conn-A::worker-1', 'start', 't1', treeA, { named: true });
    const dB = scopedDeltas.apply('conn-B::worker-1', 'start', 't1', treeB, { named: true });
    assert.ok(dA.treeId && dB.treeId);
    // Cross-scope base treeId must fall back to baseUnknown!
    const crossScope = scopedDeltas.apply('conn-B::worker-1', dA.treeId, 't1', treeB, { named: true });
    assert.equal(crossScope.delta?.fallback, 'baseUnknown');
    // Same-scope delta succeeds cleanly
    const sameScopeA = scopedDeltas.apply('conn-A::worker-1', dA.treeId, 't1', treeA, { named: true });
    assert.equal(sameScopeA.delta?.unchanged, 2);
    // Deleting scope A clears only A, leaving B intact
    scopedDeltas.deleteScope('conn-A::worker-1');
    const afterDeleteA = scopedDeltas.apply('conn-A::worker-1', dA.treeId, 't1', treeA, { named: true });
    assert.equal(afterDeleteA.delta?.fallback, 'baseUnknown');
    const stillValidB = scopedDeltas.apply('conn-B::worker-1', dB.treeId, 't1', treeB, { named: true });
    assert.equal(stillValidB.delta?.unchanged, 2);

    // Workspace close & connection disconnect cleanup
    assert.equal(store.closeWorkspace(ctxA1).closed, true);
    assert.equal(store.readRecent(ctxA1).count, 0);
    assert.equal(store.readRecent(ctxA2).count, 1);
    assert.equal(store.disconnectConnection('conn-B').removedCount, 1);
    assert.equal(store.readRecent(ctxB1).count, 0);
    checks.scopedStateAndNtfsDirIsolation = true;
  }

  console.log(
    JSON.stringify({
      passed: true,
      suite: 'm1-shared-state',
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
