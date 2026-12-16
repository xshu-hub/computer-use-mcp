// C-113/C-115. Exercise claim contention on the actual filesystem using four Node processes.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeleteTokenStore } from '../mcp/cli.mjs';
import { consumeIntentRef, createIntentRef, MAX_REF_TTL_MS, peekValidIntentRefSync,
  sweepExpiredRefsSync, workflowRefsDir } from '../mcp/workflow-refs.mjs';

const operation = 'start_record';
const browserTab = 'agent:test';
const expected = { operation, browserTab };
const contendersPerProcess = 8;
const processCount = 4;
const rounds = 48;
const deleteTarget = { kind: 'workflow-delete', target: 'fixture' };

if (process.argv.includes('--worker')) {
  process.on('message', async ({ source, token, deleteToken, tokenFile, worker, env }) => {
    const deleteStore = tokenFile ? createDeleteTokenStore({ tokenFile }) : null;
    const results = await Promise.allSettled(Array.from({ length: contendersPerProcess }, (_, index) => source
      ? rename(source, `${source}-${worker}-${index}`)
      : deleteStore ? deleteStore.consume(deleteToken, deleteTarget) : consumeIntentRef(token, expected, { env })));
    process.send(results.map(result => result.status === 'fulfilled' ? 'ok' : result.reason.code));
  });
  process.send('ready');
} else {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m1-claims-'));
  const env = { WCU_TEST_CASE_DIR: path.join(root, 'cases') };
  const children = Array.from({ length: processCount }, () => fork(fileURLToPath(import.meta.url), ['--worker'], {
    windowsHide: true,
    execArgv: [],
  }));
  const exits = children.map(child => once(child, 'exit'));
  const barrier = async payload => (await Promise.all(children.map(async (child, worker) => {
    const reply = once(child, 'message', { signal: AbortSignal.timeout(15000) });
    child.send({ ...payload, worker, env });
    return (await reply)[0];
  }))).flat();
  try {
    await Promise.all(children.map(child => once(child, 'message', { signal: AbortSignal.timeout(15000) })));
    let renameMultipleSuccesses = 0;
    let maximumRenameSuccesses = 0;
    for (let round = 0; round < rounds; round++) {
      const source = path.join(root, `rename-${round}`);
      await writeFile(source, 'one source');
      const raw = await barrier({ source });
      const succeeded = raw.filter(code => code === 'ok').length;
      assert.ok(succeeded >= 1, JSON.stringify(raw));
      if (succeeded > 1) renameMultipleSuccesses++;
      maximumRenameSuccesses = Math.max(maximumRenameSuccesses, succeeded);
      const { intentRef: token } = await createIntentRef({ ...expected, env });
      const claims = await barrier({ token });
      assert.equal(claims.filter(code => code === 'ok').length, 1, JSON.stringify(claims));
      assert.equal(claims.filter(code => code === 'WORKFLOW_REF_INVALID').length, 31, JSON.stringify(claims));
    }

    // Simulate termination just after exclusive creation, before the source moves.
    const { intentRef: token } = await createIntentRef({ ...expected, env });
    closeSync(openSync(path.join(workflowRefsDir(env), `.claim-${token}.lock`), 'wx'));
    assert.equal(peekValidIntentRefSync(token, expected, env), false);
    await assert.rejects(consumeIntentRef(token, expected, { env }), { code: 'WORKFLOW_REF_INVALID' });
    sweepExpiredRefsSync(env, Date.now() + MAX_REF_TTL_MS + 1000);
    await assert.rejects(consumeIntentRef(token, expected, { env }), { code: 'WORKFLOW_REF_INVALID' });
    const tokenFile = path.join(root, 'delete-tokens.json');
    const deleteStore = createDeleteTokenStore({ tokenFile });
    const { token: deleteToken } = await deleteStore.issue(deleteTarget);
    await assert.rejects(deleteStore.consume(deleteToken, { ...deleteTarget, target: 'unrelated' }), { code: 'WCU_CONFIRMATION_REQUIRED' });
    const deletes = await barrier({ deleteToken, tokenFile });
    assert.equal(deletes.filter(code => code === 'ok').length, 1, JSON.stringify(deletes));
    assert.equal(deletes.filter(code => code === 'WCU_CONFIRMATION_REQUIRED').length, 31, JSON.stringify(deletes));
    console.log(JSON.stringify({ rounds, processCount, contendersPerProcess, renameMultipleSuccesses,
      maximumRenameSuccesses, exactlyOnceRounds: rounds, deleteTokenWinners: 1 }));
  } finally {
    children.forEach(child => child.disconnect());
    await Promise.all(exits);
    await rm(root, { recursive: true, force: true });
  }
}
