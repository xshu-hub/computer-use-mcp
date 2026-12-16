import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { appForUrl, saveNote, readApp, recordOutcome } from '../../../mcp/experience.mjs';
import { createDeleteTokenStore, createManagementService, runCli as invokeCli } from '../../../mcp/cli.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { prepareDeleteNote } from '../../../mcp/experience-learner.mjs';
import { saveCase } from '../../../mcp/test-cases.mjs';

const root = mkdtempSync(path.join(os.tmpdir(), 'wcu-w0-notes-'));
const env = { ...process.env, WCU_DATA_DIR: root, WCU_EXPERIENCE_DIR: path.join(root, 'notes 中文'),
  WCU_TEST_CASE_DIR: path.join(root, 'workflows 中文') };
const runCli = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, ['mcp/cli.mjs', ...args], { env })).stdout);
const cli = (...args) => runCli('notes', ...args);
try {
  const app = appForUrl('https://example.test');
  const { note } = await saveNote(app, { text: 'Use the dashboard.' }, env);
  await recordOutcome(app.key, [note.id], 'done', env);
  await recordOutcome(app.key, [note.id], 'failed', env);
  const shown = (await cli('show', app.key)).app;
  const results = await Promise.allSettled(['Open the dashboard.', 'Inspect the dashboard.'].map(text =>
    cli('edit', app.key, note.id, '--text', text, '--revision', shown.revision)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const live = (await readApp(app.key, env)).notes[0];
  assert.equal(live.id, note.id);
  assert.deepEqual([live.wins, live.losses, live.shown], [1, 1, 2]);
  await assert.rejects(prepareDeleteNote(app.key, note.id, { env, expectedRevision: shown.revision }),
    error => error.message.startsWith('EXPERIENCE_CONFLICT:') && typeof error.revision === 'string' && error.revision !== shown.revision);
  const prepared = await cli('prepare-delete', app.key, note.id);
  assert.equal((await cli('delete', app.key, note.id, '--token', prepared.token)).deleted, true);
  await assert.rejects(cli('delete', app.key, note.id, '--token', prepared.token));
  const legacy = (await saveNote(app, { text: 'Keep existing confirmation tokens valid.' }, env)).note;
  const legacyRevision = (await cli('show', app.key)).app.revision;
  const legacyTokens = createDeleteTokenStore({ tokenFile: path.join(root, 'cli-delete-tokens.json') });
  const issued = await legacyTokens.issue({ kind: 'note-delete', target: `${app.key}:${legacy.id}`, revision: legacyRevision });
  assert.equal((await cli('delete', app.key, legacy.id, '--token', issued.token)).deleted, true);

  const workflow = { name: 'legacy-workflow', version: 2, kind: 'browser_workflow',
    target: { kind: 'browser', origin: 'https://example.test' },
    steps: [{ type: 'navigate', urlTemplate: 'https://example.test/' }] };
  const projectedEnv = { ...env, WCU_TEST_CASE_DIR: path.join(root, 'projected workflows') };
  const startup = loadStartup({ argv: [], env: projectedEnv });
  const service = createManagementService({ env, startup });
  const workflows = (...args) => invokeCli(['workflows', ...args], { env, service });
  try {
    await saveCase(workflow, true, env);
    await saveCase(workflow, true, projectedEnv);
    const { revision, digest } = (await workflows('show', workflow.name)).workflow;
    const stale = await legacyTokens.issue({ kind: 'workflow-delete', target: workflow.name, revision, digest });
    await saveCase({ ...workflow, steps: [{ type: 'navigate', urlTemplate: 'https://example.test/changed' }] }, true, projectedEnv);
    await assert.rejects(workflows('delete', workflow.name, '--token', stale.token), /WORKFLOW_CONFLICT/);
    const current = (await workflows('show', workflow.name)).workflow;
    const valid = await legacyTokens.issue({ kind: 'workflow-delete', target: workflow.name, revision: current.revision, digest: current.digest });
    assert.equal((await workflows('delete', workflow.name, '--token', valid.token)).deleted, true);
    await assert.rejects(workflows('show', workflow.name), /TEST_CASE_NOT_FOUND/);
    assert.equal((await runCli('workflows', 'show', workflow.name)).workflow.digest, digest);
  } finally { await service.close(); }
  console.log('PASS W0 note edits use compare-and-write under the same app lock');
} finally {
  rmSync(root, { recursive: true, force: true });
}
