// Offline regression checks for the shared learning store and asynchronous reviews.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as learning from '../mcp/experience.mjs';
import { createStandaloneLearner } from '../mcp/experience-learner.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-learning-channel-'));
const store = (name) => ({ WCU_DATA_DIR: path.join(root, name) });
const app = learning.appForUrl('https://editor.test');
const proposal = (text) => ({ app: app.key, kind: 'do', text });
async function reviewFixture(env, response, warnings = []) {
  await learning.appendTrace({ at: Date.now(), apps: [app.key], outcome: 'done', steps: [{ tool: 'find', ok: true }] }, env);
  return createStandaloneLearner({
    env,
    getSettings: () => ({ learningMode: 'auto' }),
    review: async () => JSON.stringify(response),
    logger: { warn: (_, code) => warnings.push(code) }
  });
}

async function checkRetention() {
  const env = store('channel');
  const file = path.join(learning.experienceDir(env), 'calls.jsonl');
  const now = Date.now();
  const limit = 512 * 1024;
  const row = (scopeKey, id, at = now) => ({ scopeKey, turn: '1', at, id, kind: 'call', tool: 'find', control: '界'.repeat(90) });
  const expired = row('A', 'expired', now - 6 * 3600 * 1000);
  const huge = { ...row('A', 'huge'), control: 'x'.repeat(limit) };
  const many = Array.from({ length: 1600 }, (_, i) => row(i % 2 ? 'B' : 'A', i, now - 2000 + i));

  // Reopen an oversized previous file with mixed scopes, a partial line,
  // a delayed older batch, and an oversized individual event.
  await mkdir(path.dirname(file), { recursive: true });
  const previous = [row('A', 'fresh'), ...many, huge, expired].map(item => JSON.stringify(item));
  await writeFile(file, previous.join('\n') + '\n{"partial":');
  assert.ok((await stat(file)).size > limit);
  assert.deepEqual(await Promise.all([
    learning.appendChannelBatch([row('B', 'latest'), huge, expired], env),
    learning.appendChannelBatch([row('A', 'latest')], env)
  ]), [1, 1]);
  assert.ok((await stat(file)).size <= limit);
  const text = await readFile(file, 'utf8');
  assert.ok(text.endsWith('\n'));
  const rows = text.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.ok(rows.length > 1000 && rows.length < many.length);
  assert.ok(rows.every(item => !['expired', 'huge', 0].includes(item.id)));
  assert.equal(rows[0].id, 'fresh');
  assert.ok(rows.some(item => item.id === 1599));
  for (const scopeKey of ['A', 'B']) {
    const actual = await learning.takeChannel({ scopeKey, turn: '1', env });
    assert.deepEqual(actual, rows.filter(item => item.scopeKey === scopeKey));
    assert.equal(actual.at(-1).id, 'latest');
  }
  assert.equal((await stat(file)).size, 0);

  // A single oversized batch also stays within the byte budget. A later
  // malformed event cannot discard previously accepted calls.
  const retained = await learning.appendChannelBatch(many, env);
  assert.ok(retained > 1000 && retained < many.length);
  const before = await readFile(file);
  assert.ok(before.length <= limit);
  assert.equal(await learning.appendChannelBatch([huge, expired], env), 0);
  assert.deepEqual(await readFile(file), before);
  await writeFile(file, JSON.stringify(expired) + '\n');
  assert.deepEqual(await learning.takeChannel({ scopeKey: 'A', turn: '1', env }), []);

  // Repeated compaction under concurrent long turns must retain the end of
  // every workspace, including those that completed well before the others.
  const long = Array.from({ length: 32 }, (_, i) => Array.from({ length: 90 }, (_, j) =>
    ({ ...row('worker-' + i, j), v: 2, tool: j === 89 ? 'expect' : 'set_value' })));
  for (const batch of long) await learning.appendChannelBatch(batch, env);
  assert.ok((await stat(file)).size <= limit);
  for (const batch of long) {
    const kept = await learning.takeChannel({ scopeKey: batch[0].scopeKey, turn: '1', env });
    assert.equal(kept[0].id, 0);
    assert.equal(kept.at(-1).tool, 'expect');
  }
}

async function checkConcurrentReview() {
  const env = store('concurrent');
  const save = async (text) => (await learning.saveNote(app, { text, source: 'auto' }, env)).note;
  const promoted = await save('Keep after promotion');
  const edited = await save('Original text');
  const changed = await save('Original kind');
  const eligible = await save('Retire once');
  const switched = await save('Already disabled');
  const duplicate = 'Manual addition';
  const learner = await reviewFixture(env, {
    notes: [proposal(duplicate), proposal('New suggestion'), proposal('new suggestion')],
    retire: [promoted.id, edited.id, changed.id, switched.id, eligible.id, eligible.id]
  });
  try {
    const started = await learner.reviewNow({
      async onBeforeCommit() {
        await Promise.all([
          learning.saveNote(app, { text: promoted.text }, env),
          learning.editNoteManagement(app.key, edited.id, { text: 'Edited', expectedRevision: learning.computeNoteRevision(edited) }, env),
          learning.editNoteManagement(app.key, changed.id, { kind: 'avoid', expectedRevision: learning.computeNoteRevision(changed) }, env),
          learning.setNoteOff(app.key, switched.id, true, env),
          learning.saveNote(app, { text: duplicate, kind: 'avoid' }, env).then(({ note }) => learning.setNoteOff(app.key, note.id, true, env))
        ]);
      }
    });
    assert.equal(started.started, true);
    await learner.settled();
    const { lastResult } = await learning.readLearningState(env);
    assert.deepEqual([lastResult.added, lastResult.retired], [1, 1]);
    const { notes } = await learning.readApp(app.key, env);
    const read = (id) => notes.find(note => note.id === id);
    assert.equal(read(promoted.id).source, 'user');
    assert.equal(read(promoted.id).off, false);
    assert.equal(read(edited.id).text, 'Edited');
    assert.equal(read(edited.id).off, false);
    assert.equal(read(changed.id).kind, 'avoid');
    assert.equal(read(changed.id).off, false);
    assert.equal(read(eligible.id).off, true);
    assert.equal(read(switched.id).off, true);
    const manual = notes.find(note => note.text === duplicate);
    assert.deepEqual([manual.off, manual.source, manual.kind], [true, 'user', 'avoid']);
    assert.equal(notes.filter(note => note.text.toLowerCase() === 'new suggestion').length, 1);
    await learning.saveNote(app, { text: duplicate }, env);
    assert.equal((await learning.readApp(app.key, env)).notes.find(note => note.id === manual.id).off, false);
  } finally {
    await learner.close();
  }
}

async function checkCapacity() {
  const env = store('capacity');
  for (let i = 0; i < learning.NOTES_PER_APP - 1; i++) await learning.saveNote(app, { text: 'User note ' + i }, env);
  const { note } = await learning.saveNote(app, { text: 'Automatic note', source: 'auto' }, env);
  const warnings = [];
  const learner = await reviewFixture(env, { notes: [proposal('Should not evict an edit')], retire: [] }, warnings);
  try {
    await learner.reviewNow({ onBeforeCommit: () => learning.editNoteManagement(app.key, note.id,
      { text: 'Edited during review', expectedRevision: learning.computeNoteRevision(note) }, env) });
    await learner.settled();
    const state = await learning.readLearningState(env);
    assert.equal(state.lastResult.added, 0);
    assert.equal(state.retryAfter, 0);
    assert.ok(warnings.includes('EXPERIENCE_FULL'));
    assert.ok((await learning.readApp(app.key, env)).notes.some(item => item.text === 'Edited during review'));
  } finally {
    await learner.close();
  }
}

async function checkIoRetry() {
  const env = store('retry');
  const dir = path.join(learning.experienceDir(env), 'apps');
  assert.deepEqual(await learning.listApps(env, { strictIO: true }), []);
  await assert.rejects(learning.listApps(env, { strictIO: true, requireDirectory: true }), { code: 'ENOENT' });
  const learner = await reviewFixture(env, { notes: [proposal('Retry me')], retire: [] });
  try {
    await learner.reviewNow({ onBeforeCommit: () => writeFile(dir, 'temporary file blocking the app directory') });
    await learner.settled();
    const failed = await learning.readLearningState(env);
    assert.equal(failed.reviewedUntil, 0);
    assert.ok(failed.retryAfter > Date.now());
    await rename(dir, dir + '-moved');
    assert.equal((await learner.reviewNow()).started, true);
    await learner.settled();
    const state = await learning.readLearningState(env);
    assert.equal(state.retryAfter, 0);
    assert.equal(state.lastResult.added, 1);
    assert.equal((await learning.readApp(app.key, env)).notes.length, 1);
    await writeFile(path.join(dir, 'damaged-0000000000000000.json'), '{broken');
    assert.equal((await learning.listApps(env, { strictIO: true })).length, 1);
    await mkdir(path.join(dir, 'unreadable-0000000000000000.json'));
    assert.equal((await learning.listApps(env)).length, 1);
    await assert.rejects(learning.listApps(env, { strictIO: true }), { code: 'EISDIR' });
  } finally {
    await learner.close();
  }
}

async function checkRecovery() {
  const env = store('interrupted');
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  const call = { kind: 'call', ownerPid: pid, turn: 'test', scopeKey: 'closed', principal: 'owner',
    app: app.key, tool: 'expect', ok: true, verdict: 'done' };
  await learning.appendChannel(call, env);
  await learning.appendChannel({ ...call, scopeKey: 'open', ownerPid: process.pid }, env);
  await learning.appendChannel({ ...call, scopeKey: 'host', trustedTurn: true }, env);
  await learning.appendChannel({ ...call, scopeKey: 'partial', verdict: undefined }, env);
  assert.equal(await learning.recoverInterruptedTurns(env, 'off'), 0);
  const concurrent = await Promise.all([1, 2].map(() => learning.recoverInterruptedTurns(env, 'auto')));
  assert.equal(concurrent[0] + concurrent[1], 2);
  assert.equal(await learning.recoverInterruptedTurns(env, 'auto'), 0);
  assert.deepEqual((await learning.readTraces(env)).map(t => t.outcome).sort(), ['done', 'unknown']);
  for (const scopeKey of ['host', 'open']) {
    assert.equal((await learning.takeChannel({ env, scopeKey, turn: 'test' })).length, 1);
  }
}

try {
  await checkRecovery();
  await checkRetention();
  await checkConcurrentReview();
  await checkCapacity();
  await checkIoRetry();
} finally {
  assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
