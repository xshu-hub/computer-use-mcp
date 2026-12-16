// Concurrency, cancellation and migration tests with private, local-only fake reviewers.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import * as learning from '../mcp/experience.mjs';
import { createStandaloneLearner, REVIEW_RETRY_MS } from '../mcp/experience-learner.mjs';
import { createScopedStateStore, normalizeContext } from '../mcp/scoped-state.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-review-'));
const environment = name => ({
  WCU_DATA_DIR: root, WCU_EXPERIENCE_DIR: path.join(root, name), WCU_TEST_CASE_DIR: path.join(root, 'workflows'),
});
const app = learning.appForUrl('https://purchase.example.test/demo');
const sample = (at, tag) => ({
  at, outcome: 'done', apps: [app.key], steps: [{ app: app.key, tool: 'find', control: tag, ok: true }],
});
const empty = '{"notes":[],"retire":[]}';
const suggested = JSON.stringify({ notes: [{ app: app.key, text: 'Read the total first.', kind: 'do' }], retire: [] });
const learners = [];
function reviewer(env, review, options = {}) {
  const learner = createStandaloneLearner({
    env, review, getSettings: () => ({ learningMode: 'auto' }), ...options,
  });
  learners.push(learner);
  return learner;
}

try {
  // The legacy cursor applies only to legacy records. A delayed or same-ms
  // append must stay visible, even if there is no turn settlement key.
  const env = environment('late');
  await mkdir(env.WCU_EXPERIENCE_DIR);
  await writeFile(path.join(env.WCU_EXPERIENCE_DIR, 'traces.jsonl'), JSON.stringify(sample(150, 'old')) + '\n');
  await learning.writeLearningState({ reviewedUntil: 150 }, env);
  await learning.appendTrace(sample(200, 'first'), env);
  const prompts = [];
  const first = reviewer(env, async input => {
    prompts.push(input);
    if (prompts.length === 1) {
      await learning.appendTrace(sample(100, 'late'), env);
      await learning.appendTrace(sample(200, 'tie'), env);
    }
    return empty;
  });
  assert.equal((await first.reviewNow()).runs, 1);
  await first.settled();
  assert.equal((await first.status()).pending, 2);
  assert.equal((await first.reviewNow()).runs, 2);
  await first.settled();
  assert.doesNotMatch(prompts[0], /find (old|late|tie)/);
  assert.match(prompts[1], /find late/);
  assert.match(prompts[1], /find tie/);
  assert.doesNotMatch(prompts[1], /find (old|first)/);
  assert.equal((await first.reviewNow()).reason, 'nothingNew');
  assert.equal((await learning.readLearningState(env)).reviewedUntil, 200);
  await learning.appendTrace(sample(200, 'tie'), env);
  assert.equal((await first.status()).pending, 1);
  const failed = reviewer(env, async () => { throw Error('temporary'); }, { now: () => 1000 });
  await failed.reviewNow();
  await failed.settled();
  assert.equal((await learning.readLearningState(env)).retryAfter, 1000 + REVIEW_RETRY_MS);
  assert.equal((await first.status()).pending, 1);

  // One cooperative reviewer per directory, without blocking another root.
  if (process.platform === 'win32' || process.platform === 'linux') {
    let calls = 0;
    const blocked = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const workers = Array.from({ length: 8 }, () => reviewer(env, async () => {
      calls++;
      entered.resolve();
      await blocked.promise;
      return empty;
    }));
    try {
      const starts = await Promise.all(workers.map(worker => worker.reviewNow()));
      assert.equal(starts.filter(result => result.started).length, 1);
      await entered.promise;
      const other = environment('other');
      await learning.appendTrace(sample(1, 'other'), other);
      const independent = reviewer(other, async () => empty);
      assert.equal((await independent.reviewNow()).started, true);
      await independent.settled();
      assert.equal((await independent.status()).pending, 0);
      assert.equal(calls, 1);
    } finally {
      blocked.resolve();
      await Promise.all(workers.map(worker => worker.settled()));
    }
    assert.equal((await first.status()).pending, 0);
  }

  // A provider that ignores cancellation must release the review slot.
  const slowEnv = environment('slow');
  await learning.appendTrace(sample(300, 'slow'), slowEnv);
  const late = Promise.withResolvers();
  let entered = false;
  const slow = reviewer(slowEnv, async () => { entered = true; return late.promise; }, { timeoutMs: 100 });
  await slow.reviewNow();
  await slow.close();
  assert.ok(entered);
  assert.equal((await learning.readLearningState(slowEnv)).lastResult.code, 'REVIEW_TIMEOUT');
  assert.equal((await slow.status()).pending, 1);
  const next = reviewer(slowEnv, async () => empty);
  assert.equal((await next.reviewNow()).started, true);
  await next.settled();
  late.resolve(suggested);
  await yieldTurn();
  assert.equal((await next.status()).notes, 0);
  assert.equal((await next.status()).pending, 0);

  // Cancellation after parsing the model answer still precedes the commit.
  const stop = new AbortController();
  await learning.appendTrace(sample(301, 'cancel'), slowEnv);
  const cancelled = reviewer(slowEnv, async () => suggested);
  await cancelled.reviewNow({ signal: stop.signal, onBeforeCommit: () => stop.abort() });
  await cancelled.settled();
  assert.equal((await cancelled.status()).notes, 0);
  assert.equal((await cancelled.status()).pending, 1);

  // An edit between display and settlement must not disable the new text.
  const scoringEnv = environment('scoring');
  const { note } = await learning.saveNote(app, { text: 'Old hint' }, scoringEnv);
  const revision = learning.computeNoteRevision(note);
  for (let i = 0; i < 2; i++) await learning.recordOutcome(app.key, [note.id], 'failed', scoringEnv);
  const context = { principal: 'local', connectionId: 'test', browserSession: 'orders', turnId: 1, trustedTurn: true };
  const store = createScopedStateStore({ env: scoringEnv });
  await store.recordShownNotes(context, app.key, [note.id], { revisions: { [note.id]: revision } });
  const result = await learning.settleTurn({
    env: scoringEnv, scopeKey: normalizeContext(context).scopeKey, turn: 1, outcome: 'failed',
    onAfterStage: () => learning.editNoteManagement(app.key, note.id, { text: 'New hint', expectedRevision: revision }, scoringEnv),
  });
  assert.equal(result.settled, true);
  const current = (await learning.readApp(app.key, scoringEnv)).notes[0];
  assert.equal(current.text, 'New hint');
  assert.equal(current.shown, 2);
  assert.equal(current.off, false);
  assert.equal(current.streak, 0);
  const updated = learning.computeNoteRevision(current);
  const applied = await learning.recordOutcome(app.key, [note.id], 'done', { env: scoringEnv, revisions: { [note.id]: updated } });
  assert.equal(applied.applied, true);
  // One model call must actually receive every short run in a 20-task review.
  const manyEnv = environment('twenty');
  for (let i = 0; i < 20; i++) await learning.appendTrace(sample(800, 'case-' + i + '!'), manyEnv);
  const manyInputs = [];
  const many = reviewer(manyEnv, async input => { manyInputs.push(input); return empty; });
  assert.equal((await many.reviewNow()).runs, 20);
  await many.settled();
  assert.equal(manyInputs.length, 1);
  for (let i = 0; i < 20; i++) assert.ok(manyInputs[0].includes('case-' + i + '!'), 'Missing task ' + i);
  assert.equal((await many.status()).pending, 0);

  // An oversized review stays bounded, never loses an app header, and leaves
  // other work pending. The provider cannot edit an app it was not shown.
  for (const legacy of [false, true]) {
    const largeEnv = environment(legacy ? 'oversized-log' : 'oversized');
    const rows = Array.from({ length: 9 }, (_, n) => {
      const key = 'web:queue-' + n + '.test';
      return {
        at: 900, outcome: 'done', apps: [key],
        steps: Array.from({ length: 40 }, (_, index) => ({
          app: key, tool: 'find', control: 'marker-' + n + '!' + index + '🙂'.repeat(35), ok: true,
        })),
      };
    });
    const last = learning.appForUrl('https://queue-8.test');
    const initial = await learning.saveNote(last, { text: 'Use the filters.', kind: 'do', source: 'auto' }, largeEnv);
    if (legacy) {
      await writeFile(path.join(largeEnv.WCU_EXPERIENCE_DIR, 'traces.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    } else {
      for (const row of rows) await learning.appendTrace(row, largeEnv);
    }
    const seen = new Set();
    const bounded = reviewer(largeEnv, async input => {
      assert.ok(input.length <= 14000 && input.isWellFormed(), 'Review budget or Unicode boundary');
      assert.ok(input.startsWith('App '));
      for (const [n, row] of rows.entries()) {
        if (!input.includes('App ' + row.apps[0])) continue;
        assert.ok(input.includes('marker-' + n + '!'));
        assert.ok(!seen.has(n), 'Replayed acknowledged task ' + n);
        seen.add(n);
      }
      if (seen.size === rows.length) return empty;
      return JSON.stringify({ notes: [{ app: last.key, text: 'Unseen suggestion.', kind: 'do' }], retire: [initial.note.id] });
    });
    for (let turn = 0; turn < rows.length && seen.size < rows.length; turn++) {
      const before = seen.size;
      const started = await bounded.reviewNow();
      await bounded.settled();
      assert.ok(seen.size > before, 'No progress on pending records');
      assert.equal(started.runs, seen.size - before);
      assert.equal((await bounded.status()).pending, rows.length - seen.size);
      if (!turn) assert.ok(seen.size < rows.length);
    }
    assert.equal(seen.size, rows.length);
    const retained = await learning.readApp(last.key, largeEnv);
    assert.equal(retained.notes.length, 1);
    assert.ok(!retained.notes[0].off);
  }

  // Malformed model output must not silently acknowledge a successful batch.
  const invalidEnv = environment('bad-reply');
  await learning.appendTrace(sample(40, 'do-not-drop'), invalidEnv);
  const invalid = reviewer(invalidEnv, async () => '{"status":"overloaded"}');
  await invalid.reviewNow();
  await invalid.settled();
  assert.equal((await invalid.status()).pending, 1);
  assert.ok((await learning.readLearningState(invalidEnv)).retryAfter > 0);

  // A single wide task must retain app headers and well-formed Unicode.
  assert.doesNotMatch(learning.reviewInput([{ ...sample(42, 'x'), steps: [{ tool: '…' }] }], []), /FAILED/);
  const wideKeys = Array.from({ length: 40 }, (_, n) => 'web:' + n + 'x'.repeat(190));
  const wide = learning.reviewInput([{
    apps: wideKeys, at: 10, outcome: 'failed',
    steps: wideKeys.map(key => ({ app: key, tool: 'find', control: '🙂'.repeat(45), method: 'browser', error: 'NO_MATCH' })),
  }], []);
  assert.ok(wide.isWellFormed() && wide.length <= 14000);
  for (const key of wideKeys) assert.ok(wide.includes('App ' + key + '\n'));

  // Only load this batch's app files. Directory scans are separately bounded.
  const library = environment('library');
  const apps = Array.from({ length: 24 }, (_, i) => learning.appForUrl('https://library-' + i + '.test'));
  for (const site of apps) await learning.saveNote(site, { text: 'Find the menu.' }, library);
  await learning.appendTrace({ ...sample(41, 'library'), apps: [apps[0].key], steps: [{ tool: 'find', ok: true }] }, library);
  const scoped = reviewer(library, async () => empty);
  const originalRead = fs.readFile;
  let reads = 0, active = 0, peak = 0;
  try {
    fs.readFile = async (name, ...args) => {
      if (typeof name !== 'string' || !name.startsWith(library.WCU_EXPERIENCE_DIR + path.sep)
          || !/-[0-9a-f]{16}\.json$/.test(name)) return originalRead(name, ...args);
      peak = Math.max(peak, ++active);
      reads++;
      try { await yieldTurn(); return await originalRead(name, ...args); }
      finally { active--; }
    };
    syncBuiltinESMExports();
    await scoped.reviewNow();
    await scoped.settled();
    assert.equal(reads, 1);
    reads = peak = 0;
    assert.equal((await learning.listApps(library)).length, apps.length);
    assert.equal(reads, apps.length);
    assert.equal(peak, 8);
    assert.equal(active, 0);
  } finally {
    fs.readFile = originalRead;
    syncBuiltinESMExports();
  }

  // Notes excluded by the prompt budget cannot be retired by a guessed ID.
  const crowded = environment('crowded');
  const hints = [];
  for (let n = 0; n < 12; n++) {
    const { note } = await learning.saveNote(app, { text: 'Tip ' + n + ' ' + 'step '.repeat(37), source: 'auto' }, crowded);
    hints.push(note);
  }
  for (let n = 0; n < 3; n++) {
    const trace = sample(1000 + n, 'x'.repeat(90));
    trace.steps = Array(40).fill(trace.steps[0]);
    await learning.appendTrace(trace, crowded);
  }
  let unshown = [];
  const limited = reviewer(crowded, async input => {
    assert.ok(input.length <= 14000);
    unshown = hints.filter(note => !input.includes('[' + note.id + ']'));
    return JSON.stringify({ notes: [], retire: unshown.map(note => note.id) });
  });
  await limited.reviewNow();
  await limited.settled();
  assert.ok(unshown.length > 0 && unshown.length < hints.length);
  assert.ok((await learning.readApp(app.key, crowded)).notes.every(note => !note.off));

  console.log('PASS learning review: late and equal timestamps, shared queue, retry, cancellation, revision scoring, prompt budgets, targeted app reads');
} finally {
  await Promise.all(learners.map(learner => learner.close()));
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
