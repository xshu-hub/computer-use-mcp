// Concurrency, cancellation and migration tests with private, local-only fake reviewers.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import * as learning from '../mcp/experience.mjs';
import { createHttpReviewProvider, createStandaloneLearner, REVIEW_RETRY_MS, reviewWithModel } from '../mcp/experience-learner.mjs';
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
  // Navigation templates isolate automatic notes without storing raw URLs.
  const routeEnv = environment('routes');
  const route = path => learning.appForUrl('https://purchase.example.test' + path).route;
  const stock = route('/stock/42?account=private'), returns = route('/returns/42');
  assert.equal(stock, route('/stock/79'));
  assert.notEqual(stock, returns);
  assert.notEqual(route('/#/orders/10'), route('/#/returns/10'));
  assert.equal(route('/#/orders/10'), route('/#/orders/11?private=1'));
  const contextAt = suffix => learning.appForUrl('https://purchase.example.test' + suffix);
  const tenant = contextAt('/task/1?tenant=alpha&mode=stock');
  assert.notEqual(tenant.key, contextAt('/task/1?tenant=beta&mode=stock').key);
  assert.notEqual(contextAt('/accounts/1/task/2').key, contextAt('/accounts/2/task/2').key);
  assert.equal(tenant.key, contextAt('/task/2?mode=refund&tenant=alpha').key);
  assert.notEqual(tenant.route, contextAt('/task/2?mode=refund&tenant=alpha').route);
  assert.equal(tenant.route, contextAt('/task/2?mode=stock&tenant=alpha&utm=tracking').route);
  assert.doesNotMatch(learning.reviewInput([{ apps: [tenant.key], steps: [{ app: tenant.key, tool: 'find', ok: true }] }], []),
    /alpha|stock|~[0-9a-f]{24}/);
  for (const query of ['sample@example.test', '13800000000', '订单 TEST-00042', 'ticket #12345']) {
    assert.equal(learning.controlLabel({ query }), undefined);
  }
  const makeRun = (page, outcome, label, n = 0) => learning.buildTrace({
    outcome, records: [
      ...Array.from({ length: n }, () => ({ tool: 'set_value' })),
      { tool: 'find', control: 'button "Old"', found: 0 },
      { tool: 'find', control: 'button "' + label + '"', found: 1 },
      { tool: 'click' },
    ].map(step => ({ ...step, kind: 'call', app: app.key, route: page, ok: true })),
  });
  // A successful click followed by a malformed verification is not evidence
  // against that click. Older automatic mistakes must not bootstrap more advice.
  {
    const invalidEnv = environment('invalid-call');
    const invalidRun = makeRun(stock, 'done', 'West');
    const invalid = { app: app.key, route: stock, tool: 'batch', ok: false, error: 'INVALID_ARGUMENTS' };
    invalidRun.steps.push(invalid, { app: app.key, route: stock, tool: 'expect', ok: true });
    const older = { id: 'auto', route: stock, text: 'Click fails with INVALID_ARGUMENTS.', source: 'auto', kind: 'avoid' };
    const user = { ...older, id: 'manual', source: 'user' };
    assert.deepEqual(learning.notesForModel({ ...app, notes: [older, user] }, 3, stock).notes, [user]);
    const gap = learning.reviewInput([invalidRun], [{ ...app, notes: [older] }]);
    assert.doesNotMatch(gap, /INVALID_ARGUMENTS|FAILED/);
    assert.match(gap, /click.*….*expect/);
    assert.equal(invalidRun.steps.at(-2).error, 'INVALID_ARGUMENTS');
    assert.match(learning.reviewInput([{ ...invalidRun, steps: [{ ...invalid, error: 'CONTROL_NOT_FOUND' }] }], []),
      /FAILED CONTROL_NOT_FOUND/);
    const rejectedOnly = learning.planReview([{ ...invalidRun, steps: [invalid] }]);
    assert.equal(rejectedOnly.contexts.get(app.key).runs[0].outcome, 'unknown');
    for (let i = 0; i < 2; i++) await learning.appendTrace({ ...invalidRun, at: 100 + i }, invalidEnv);
    let reviewed = 0;
    const filtered = reviewer(invalidEnv, async input => {
      reviewed++;
      assert.doesNotMatch(input, /INVALID_ARGUMENTS/);
      return JSON.stringify({ notes: [
        { app: app.key, kind: 'avoid', text: older.text },
        { app: app.key, kind: 'do', text: 'Use West and verify the heading.' },
      ] });
    });
    await filtered.reviewNow();
    await filtered.settled();
    assert.equal(reviewed, 1);
    const corrected = await learning.readApp(app.key, invalidEnv);
    assert.deepEqual(corrected.notes.map(n => n.text), ['Use West and verify the heading.']);
  }

  const large = makeRun(stock, 'done', 'West', 84);
  assert.equal(large.steps.length, 40);
  assert.equal(learning.planReview([large]).groups.size, 1);
  const opposite = ['done', 'failed'].map(outcome => ({
    outcome, actions: [...large.steps, { tool: 'expect', ok: outcome === 'done' }],
  }));
  assert.equal(learning.hasConflictingOutcomes(opposite), true);
  assert.equal(learning.hasConflictingOutcomes([...opposite.slice(0, 1),
    { outcome: 'failed', actions: makeRun(stock, 'failed', 'Other').steps }]), false);
  for (let i = 0; i < 3; i++) {
    await learning.appendTrace(makeRun(stock, 'unknown', 'West'), routeEnv);
    await learning.appendTrace(makeRun(returns, 'failed', 'East'), routeEnv);
  }
  let unverifiedRequests = 0;
  const local = reviewer(routeEnv, async () => { unverifiedRequests++; return suggested; });
  await local.reviewNow();
  await local.settled();
  assert.equal(unverifiedRequests, 0);
  assert.equal((await local.status()).pending, 0);
  const saved = await learning.readApp(app.key, routeEnv);
  assert.equal(saved.notes.length, 1);
  assert.match(learning.notesForModel(saved, 3, stock).notes[0].text, /West/);
  assert.equal(learning.notesForModel(saved, 3, returns).block, null);
  assert.equal(learning.lookupCorrection([{ actions: large.steps, outcome: 'done' }], 'en'), null);
  assert.equal(learning.lookupCorrection(['West','West','Other','Other'].map(label =>
    ({ actions: makeRun(stock, 'unknown', label).steps, outcome: 'unknown' })), 'en'), null);
  const manual = await learning.saveNote(app, { text: 'Review totals.' }, routeEnv);
  await learning.recordOutcome(app.key, [manual.note.id], 'unknown', routeEnv);
  const [global] = learning.notesForModel(await learning.readApp(app.key, routeEnv), 3, returns).notes;
  assert.deepEqual([global.shown, global.wins, global.losses], [1, 0, 0]);

  // Local lookup corrections survive wording changes; repeated evidence of a
  // replacement retires only the superseded automatic locator in this route.
  for (const label of ['West', 'North']) {
    for (let i = 0; i < 2; i++) await learning.appendTrace(makeRun(stock, 'unknown', label), routeEnv);
    await local.reviewNow();
    await local.settled();
  }
  const corrected = await learning.readApp(app.key, routeEnv);
  assert.equal(corrected.notes.length, 3);
  assert.equal(corrected.notes.find(n => n.text.includes('West')).off, true);
  assert.equal(corrected.notes.find(n => n.text.includes('North')).off, false);
  assert.equal(corrected.notes.find(n => n.source === 'user').off, false);
  const pairedEnv = environment('paired');
  const paired = reviewer(pairedEnv, async () => JSON.stringify({ notes: [
    { app: app.key, kind: 'do', text: 'Use West.' },
    { app: app.key, kind: 'avoid', text: 'Avoid Old, use West.' },
  ] }));
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < 2; i++) await learning.appendTrace(makeRun(stock, 'done', 'West'), pairedEnv);
    await paired.reviewNow();
    await paired.settled();
  }
  const pairedNotes = (await learning.readApp(app.key, pairedEnv)).notes;
  assert.equal(pairedNotes.length, 1);
  assert.match(pairedNotes[0].text, /Old.*West/);

  const epoch = Date.UTC(2026, 0, 1), day = 86400000;
  const older = { source: 'auto', created: new Date(epoch).toISOString(), wins: 12, losses: 0 };
  const recent = { source: 'auto', created: new Date(epoch + 89 * day).toISOString(), wins: 0, losses: 0 };
  assert.equal(learning.rankNotes([older, recent], epoch + 90 * day)[0], recent);
  older.lastVerified = recent.created;
  assert.equal(learning.rankNotes([older, recent], epoch + 90 * day)[0], older);
  for (let d = 1; d <= 90; d++) {
    assert.equal(learning.reviewDue({ frequency: 'weekly', pending: 5, lastRun: epoch, now: epoch + d * day }), d >= 7);
  }

  const chainEnv = environment('chain');
  const chain = makeRun(stock, 'done', 'Inspect');
  chain.steps.push({ tool: 'expect', ok: true, app: app.key, route: returns });
  for (let i = 0; i < 2; i++) await learning.appendTrace(chain, chainEnv);
  const flow = reviewer(chainEnv, async () => { throw Error('A page does not inherit whole-flow success'); });
  await flow.reviewNow();
  await flow.settled();
  const linked = await learning.readApp(app.key, chainEnv);
  assert.match(learning.notesForModel(linked, 3, stock).notes[0].text, /Inspect/);
  assert.equal(learning.notesForModel(linked, 3, returns).block, null);
  const windows = { ...makeRun(stock, 'done', 'Review'), nextSurface: 'window' };
  const runs = learning.planReview([windows, windows]).contexts.get(app.key).runs;
  assert.match(learning.handoffHint(runs, 'en'), /desktop window/);
  assert.equal(learning.handoffHint([...runs, { outcome: 'failed' }], 'en'), undefined);

  // Providers choose their own output length, including hidden reasoning.
  const longText = ' '.repeat(40000) + empty;
  const unbounded = createHttpReviewProvider({
    provider: 'openai-compatible', endpoint: 'http://127.0.0.1:8080/v1/chat/completions', model: 'custom',
    maxTokens: 1,
  }, { fetchImpl: async (_, opts) => {
    const body = JSON.parse(opts.body);
    assert.equal(Object.hasOwn(body, 'max_tokens'), false);
    assert.equal(Object.hasOwn(body, 'thinking'), false);
    return Response.json({ choices: [{ message: { reasoning_content: 'x'.repeat(300000), content: longText } }] });
  } });
  assert.equal(await unbounded('review', {}), longText);
  const host = { llm: { prepareCall: async opts => {
    assert.equal(Object.hasOwn(opts, 'maxTokens'), false);
    return { config: {}, async *stream() {
      yield { type: 'text-delta', text: longText };
      yield { type: 'finish', reason: { kind: 'stop' } };
    } };
  } } };
  assert.equal(await reviewWithModel(host, { provider: 'host', model: 'other' }, 'review', new AbortController().signal), longText);

  // A truncated reply must not be committed, even if the prefix is valid
  // JSON. Split HTTP requests, bind proposals to the page shown in that part.
  const splitEnv = environment('split');
  for (let i = 0; i < 3; i++) {
    await learning.appendTrace(makeRun(stock, 'done', 'West'), splitEnv);
    await learning.appendTrace(makeRun(returns, 'done', 'East'), splitEnv);
  }
  let calls = 0, failLast = true;
  const split = createStandaloneLearner({
    env: splitEnv,
    getSettings: () => ({ learningMode: 'auto', llm: { provider: 'openai-compatible',
      endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-flash', getCredential: () => 'fixture' } }),
    fetchImpl: async (_, opts) => {
      const body = JSON.parse(opts.body), input = body.messages.at(-1).content;
      assert.equal(body.thinking.type, 'enabled');
      assert.equal(body.reasoning_effort, 'high');
      assert.equal(Object.hasOwn(body, 'max_tokens'), false);
      assert.ok(!input.includes(stock) && !input.includes(returns));
      calls++;
      const both = input.includes('West') && input.includes('East');
      const target = input.match(/^App (.+)$/m)[1];
      const text = input.includes('East') ? 'Choose East.' : 'Choose West.';
      const content = both ? '' : failLast && input.includes('East') ? 'oops' :
        JSON.stringify({ notes: [{ app: target, kind: 'do', text }], retire: [] });
      return Response.json({ choices: [{ finish_reason: both ? 'length' : 'stop', message: { content } }] });
    }
  });
  learners.push(split);
  await split.reviewNow();
  await split.settled();
  assert.equal(calls, 3);
  assert.equal((await split.status()).pending, 6);
  assert.equal(await learning.readApp(app.key, splitEnv), null);
  failLast = false;
  await split.reviewNow();
  await split.settled();
  assert.equal((await split.status()).pending, 0);
  const scopedApp = await learning.readApp(app.key, splitEnv);
  assert.deepEqual(learning.notesForModel(scopedApp, 3, stock).block.notes, ['Choose West.']);
  assert.deepEqual(learning.notesForModel(scopedApp, 3, returns).block.notes, ['Choose East.']);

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

  // An oversized scheduled review must not strand its last few records for a week.
  const backlog = environment('continuation');
  for (let i = 0; i < 5; i++) {
    const tr = sample(901 + i, 'y'.repeat(90));
    tr.steps = Array(40).fill(tr.steps[0]);
    await learning.appendTrace(tr, backlog);
  }
  const scheduled = createStandaloneLearner({
    env: backlog, getSettings: () => ({ learningMode: 'auto',
      llm: { provider: 'openai-compatible', endpoint: 'http://127.0.0.1:8080/', model: 'local' } }),
    fetchImpl: async () => Response.json({ choices: [{ message: { content: empty } }] }),
  });
  learners.push(scheduled);
  assert.equal((await scheduled.runScheduledReview()).started, true);
  await scheduled.settled();
  const remainder = (await scheduled.status()).pending;
  assert.ok(remainder > 0 && remainder < 5);
  assert.equal((await scheduled.runScheduledReview()).runs, remainder);
  await scheduled.settled();
  assert.equal((await scheduled.status()).pending, 0);
  await learning.appendTrace(sample(950, 'new task'), backlog);
  assert.equal((await scheduled.runScheduledReview()).reason, 'notDue');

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
