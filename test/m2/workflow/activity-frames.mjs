// M2 Workflow F: F->A sanitized ActivityFrame (§6), real Broker createActivityDomain
// integration, string/numeric turnId migration, PLAN_REQUIRED alignment, and read-only
// WCU_ACTIVITY_FILE projection. Zero desktop interaction; isolated temp directory.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  ACTIVITY_FRAME_VERSION,
  MAX_ACTIVITY_DISPLAY_CHARS,
  MAX_ACTIVITY_LABEL_CHARS,
  MAX_ACTIVITY_STEPS,
  PLAN_REQUIRED,
  buildActivityFrame,
  clearActivity,
  createActivityTracker,
  isTrustedActivityTurn,
  normalizeActivityBrowserSession,
  normalizeActivityTurnId,
  publishActivity,
  readExternalActivityFrame,
  sanitizeActivityLabel,
  sanitizeActivityText
} from '../../../mcp/activity.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { createActivityDomain, createLocalDomainAdapter } from '../../../mcp/broker.mjs';
import { BrowserCallSlots } from '../../../mcp/browser-target-queue.mjs';

const startedAt = Date.now();
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-wf-activity-'));
const env = {
  ...process.env,
  NODE_ENV: 'test',
  WCU_DATA_DIR: root,
  WCU_RUN_LIVE_DESKTOP: '0',
  WCU_COMPUTER_USE_ENABLED: '0',
  WCU_BROWSER_ENABLED: '0'
};
const checks = {};
const adapters = [];

function makeAdapter(principal, connectionId) {
  const startup = loadStartup({ argv: [], env });
  const identity = { platform: 'posix', identityKey: 'test-f-activity-key' };
  return createLocalDomainAdapter({
    startup,
    identity,
    transportInfo: { principal, connectionId, transport: 'stdio-modern' }
  });
}

function makeCtx({ principal, connectionId, browserSession = null, turnId, trustedTurn = true, configRevision = 1, stopGeneration = 0 }) {
  const nowMs = Date.now();
  return {
    principal,
    connectionId,
    browserSession,
    requestId: `req-${Math.random().toString(16).slice(2, 10)}`,
    turnId,
    trustedTurn,
    configRevision,
    stopGeneration,
    deadlineMs: nowMs + 5000,
    deadlineMonoMs: performance.now() + 5000,
    signal: new AbortController().signal
  };
}

try {
  // 1. turnId & browserSession normalization + strict text/label sanitization
  {
    assert.equal(normalizeActivityTurnId(1), '1');
    assert.equal(normalizeActivityTurnId(42), '42');
    assert.equal(normalizeActivityTurnId('42'), '42');
    assert.equal(normalizeActivityTurnId('turn_abc.1-2'), 'turn_abc.1-2');
    assert.equal(normalizeActivityTurnId(0), null);
    assert.equal(normalizeActivityTurnId(-5), null);
    assert.equal(normalizeActivityTurnId(1.5), null);
    assert.equal(normalizeActivityTurnId(''), null);
    assert.equal(normalizeActivityTurnId('bad space'), null);
    assert.equal(normalizeActivityTurnId('../escape'), null);

    assert.equal(isTrustedActivityTurn({ trustedTurn: true, turnId: 'turn-1' }), true);
    assert.equal(isTrustedActivityTurn({ trustedTurn: true, turn: 7 }), true);
    assert.equal(isTrustedActivityTurn({ trustedTurn: false, turnId: 'turn-1' }), false);
    assert.equal(isTrustedActivityTurn({ trustedTurn: true }), false);

    assert.equal(normalizeActivityBrowserSession(undefined), null);
    assert.equal(normalizeActivityBrowserSession(null), null);
    assert.equal(normalizeActivityBrowserSession(''), null);
    assert.equal(normalizeActivityBrowserSession('default'), null);
    assert.equal(normalizeActivityBrowserSession('work-1'), 'work-1');
    assert.throws(() => normalizeActivityBrowserSession('../bad'), { code: 'INVALID_ARGUMENTS' });

    // Sanitizer strips credentials, tokens, URL query/fragment, data URIs, wcu-ref/del, control chars
    const dirty =
      'Open https://sso.example.test/auth?code=secret123#frag ' +
      'with Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig ' +
      'password=supersecret api_key=sk-9999 ' +
      'ref wcu-ref-0123456789abcdef0123456789abcdef ' +
      'del wcu-del-deadbeef ' +
      'img data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==\x00\x07';
    const cleaned = sanitizeActivityText(dirty, 512);
    assert.ok(cleaned.includes('https://sso.example.test/auth'));
    for (const forbidden of ['secret123', '#frag', 'eyJhbGciOiJIUzI1NiJ9', 'supersecret', 'sk-9999', 'wcu-ref-', 'wcu-del-', 'iVBORw0KGgo']) {
      assert.equal(cleaned.includes(forbidden), false, `Sanitized text leaked: ${forbidden}`);
    }
    assert.equal(/[\x00-\x1f\x7f]/.test(cleaned), false);

    // Surrogate-safe code-point truncation (CJK + emoji)
    const longEmoji = '测试🚀'.repeat(100);
    const label = sanitizeActivityLabel(longEmoji);
    assert.ok([...label].length <= MAX_ACTIVITY_LABEL_CHARS);
    assert.equal(/[\uD800-\uDFFF]/.test(label.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), false);

    const longDisplay = sanitizeActivityText('摘要✨'.repeat(300), MAX_ACTIVITY_DISPLAY_CHARS);
    assert.ok([...longDisplay].length <= MAX_ACTIVITY_DISPLAY_CHARS);
    assert.equal(/[\uD800-\uDFFF]/.test(longDisplay.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), false);
    checks.sanitizationAndNormalization = true;
  }

  // 2. buildActivityFrame validation, step cap, counts invariant, and scope enforcement
  {
    const ctx = makeCtx({ principal: 'local-user:alice', connectionId: 'conn-a', browserSession: null, turnId: 'turn-1' });
    const manySteps = Array.from({ length: 14 }, (_, i) => ({
      label: `Step ${i + 1} https://fakeAccount:encoded%21Credential@corp.test/p?secret=${i}`,
      status: i < 12 ? 'done' : 'running'
    }));
    const frame = buildActivityFrame(
      {
        seq: 1,
        status: 'acting',
        desktopLeaseActive: true,
        steps: manySteps,
        counts: { total: 14, completed: 12, failed: 0 },
        display: { mode: 'summary', text: 'Open https://fakeAccount:encoded%21Credential@corp.test/p with token=abc123' }
      },
      ctx,
      { now: () => 1700000000000 }
    );
    assert.equal(frame.frameVersion, ACTIVITY_FRAME_VERSION);
    assert.equal(frame.status, 'running');
    assert.equal(frame.steps.length, MAX_ACTIVITY_STEPS);
    assert.equal(frame.steps.some((s) => s.label.includes('secret=')), false);
    assert.equal(frame.display?.mode, 'summary');
    assert.equal(frame.display?.text.includes('abc123'), false);
    assert.doesNotMatch(JSON.stringify(frame), /fakeAccount|encoded%21Credential/);
    assert.equal(sanitizeActivityText('https://fakeAccount:credential@[bad'), '[redacted]');
    assert.equal(frame.terminalUntil, null);

    // Mismatched scope/turnId throws WCU_BROKER_SCOPE
    assert.throws(
      () => buildActivityFrame({ seq: 1, principal: 'local-user:bob', status: 'running' }, ctx),
      { code: 'WCU_BROKER_SCOPE' }
    );
    assert.throws(
      () => buildActivityFrame({ seq: 1, connectionId: 'conn-other', status: 'running' }, ctx),
      { code: 'WCU_BROKER_SCOPE' }
    );
    assert.throws(
      () => buildActivityFrame({ seq: 1, turnId: 'turn-other', status: 'running' }, ctx),
      { code: 'WCU_BROKER_SCOPE' }
    );
    assert.throws(
      () => buildActivityFrame({ seq: 1, browserSession: 'other-tab', status: 'running' }, ctx),
      { code: 'WCU_BROKER_SCOPE' }
    );
    // Invalid seq / counts invariant rejected
    assert.throws(() => buildActivityFrame({ seq: 0, status: 'running' }, ctx), { code: 'INVALID_ARGUMENTS' });
    assert.throws(
      () => buildActivityFrame({ seq: 1, status: 'running', counts: { total: 2, completed: 2, failed: 1 } }, ctx),
      { code: 'INVALID_ARGUMENTS' }
    );
    checks.frameValidation = true;
  }

  // 3. Live F->A integration against REAL Broker createActivityDomain (multi-slot, seq monotonic, terminal-once, clear)
  {
    const adapterA = await makeAdapter('local-user:alice', 'front-a');
    const adapterB = await makeAdapter('http-client:bob', 'front-b');
    adapters.push(adapterA, adapterB);

    const ctxA1 = makeCtx({ principal: 'local-user:alice', connectionId: 'front-a', browserSession: null, turnId: '1' });
    const ctxA2 = makeCtx({ principal: 'local-user:alice', connectionId: 'front-a', browserSession: 'work-a', turnId: 'turn-uuid-a2' });
    const ctxB1 = makeCtx({ principal: 'http-client:bob', connectionId: 'front-b', browserSession: 'sess-b', turnId: 'turn-b1' });

    // Slot A1: seq 1 running -> seq 2 running -> seq 2 duplicate rejected -> seq 3 done -> seq 4 post-terminal rejected
    const r1 = await publishActivity(
      { seq: 1, status: 'running', desktopLeaseActive: false, steps: [{ label: 'Inspect window', status: 'running' }] },
      ctxA1,
      { adapter: adapterA }
    );
    assert.equal(r1.accepted, true);
    assert.equal(r1.seq, 1);
    assert.equal(r1.frame.frameVersion, ACTIVITY_FRAME_VERSION);

    const r2 = await publishActivity(
      { seq: 2, status: 'running', desktopLeaseActive: true, steps: [{ label: 'Click button', status: 'done' }] },
      ctxA1,
      { adapter: adapterA }
    );
    assert.equal(r2.accepted, true);
    assert.equal(r2.seq, 2);

    // Stale/duplicate seq rejected by Broker activity domain
    const rDup = await publishActivity(
      { seq: 2, status: 'running', desktopLeaseActive: true, steps: [] },
      ctxA1,
      { adapter: adapterA }
    );
    assert.equal(rDup.accepted, false);
    assert.equal(rDup.seq, 2);

    // Terminal frame accepted once
    const rDone = await publishActivity(
      { seq: 3, status: 'done', desktopLeaseActive: false, steps: [{ label: 'Click button', status: 'done' }] },
      ctxA1,
      { adapter: adapterA }
    );
    assert.equal(rDone.accepted, true);
    assert.equal(rDone.seq, 3);

    // Post-terminal publish for same (connectionId, turnId) rejected (terminal-once guard!)
    const rAfterTerminal = await publishActivity(
      { seq: 4, status: 'running', desktopLeaseActive: false, steps: [] },
      ctxA1,
      { adapter: adapterA }
    );
    assert.equal(rAfterTerminal.accepted, false);
    assert.equal(rAfterTerminal.seq, 3);

    // Slot A2 (UUID string turnId + named browserSession) & Slot B1 (different frontend/principal) publish independently
    const rA2 = await publishActivity(
      { seq: 1, status: 'running', desktopLeaseActive: false, steps: [{ label: 'Browse portal', status: 'running' }] },
      ctxA2,
      { adapter: adapterA }
    );
    assert.equal(rA2.accepted, true);
    assert.equal(rA2.seq, 1);

    const rB1 = await publishActivity(
      { seq: 1, status: 'waiting', desktopLeaseActive: false, steps: [] },
      ctxB1,
      { adapter: adapterB }
    );
    assert.equal(rB1.accepted, true);
    assert.equal(rB1.seq, 1);

    // Clearing Slot A1 returns { cleared: true } and does not affect A2
    const clearedA1 = await clearActivity('1', ctxA1, { adapter: adapterA });
    assert.deepEqual(clearedA1, { cleared: true });

    // Slot A2 can still advance its seq after A1 cleared
    const rA2Next = await publishActivity(
      { seq: 2, status: 'done', desktopLeaseActive: false, steps: [{ label: 'Browse portal', status: 'done' }] },
      ctxA2,
      { adapter: adapterA }
    );
    assert.equal(rA2Next.accepted, true);
    assert.equal(rA2Next.seq, 2);

    // Clearing B1 with A's adapter fails scope ownership in Broker
    await assert.rejects(
      clearActivity('turn-b1', ctxB1, { adapter: adapterA }),
      { code: 'WCU_BROKER_SCOPE' }
    );
    checks.liveBrokerActivityDomain = true;
  }

  {
    const frames = [];
    const tracker = createActivityTracker({ onActivityFrame: frame => frames.push(frame) });
    const base = { principal: 'local-user:alice', connectionId: 'one', turnId: 'common', trustedTurn: true };
    const a = { ...base, browserSession: 'Alpha' };
    const b = { ...base, browserSession: 'Beta' };
    try {
      const first = tracker.onCallStart({ ...a, requestId: 'a', tool: 'click', args: {} });
      assert.equal(tracker.buildFrame(b).counts.total, 0);
      const second = tracker.onCallStart({ ...b, requestId: 'b', tool: 'type_text', args: {} });
      tracker.onCallEnd({ callKey: first.callKey, requestContext: b });
      assert.equal(frames.at(-1).browserSession, 'Alpha');
      assert.equal(tracker.buildFrame(a).counts.completed, 1);
      assert.equal(tracker.buildFrame(b).counts.completed, 0);
      tracker.onCallEnd({ callKey: second.callKey });
      assert.equal(frames.at(-1).browserSession, 'Beta');
      assert.equal(tracker.buildFrame(b).counts.total, 1);
      assert.ok(frames.every((frame, i) => i === 0 || frame.seq > frames[i - 1].seq));
    } finally { tracker.close(); }
    checks.namedWorkspacesKeepIndependentActivity = true;
  }

  {
    const frames = [];
    const tracker = createActivityTracker({ getLocale: () => 'en', onActivityFrame: frame => frames.push(frame) });
    const scope = { principal: 'local-user:alice', connectionId: 'one', turnId: 'one', browserSession: 'alpha' };
    let requestId = 0;
    const begin = (tool = 'click', browserSession = 'alpha') => tracker.onCallStart({ ...scope, browserSession, tool, requestId: ++requestId });
    const taskState = () => tracker.getState().progress.tasks[0].state;
    try {
      const slots = new BrowserCallSlots();
      const release = await slots.acquire(1);
      const call = begin();
      const pending = slots.acquire(1, call);
      assert.equal(taskState(), 'resource_wait');
      assert.equal(frames.at(-1).taskState, 'resource_wait');
      const sibling = begin();
      assert.equal(taskState(), 'running', 'one active call in the same workspace is still running');
      tracker.onCallEnd(sibling);
      assert.equal(taskState(), 'resource_wait');
      release();
      (await pending)();
      assert.equal(taskState(), 'running');
      tracker.onCallEnd(call);
      assert.equal(taskState(), 'recent');
      const cancel = new AbortController();
      const blocker = await slots.acquire(1);
      const cancelled = begin();
      const blocked = slots.acquire(1, { ...cancelled, signal: cancel.signal });
      assert.equal(taskState(), 'resource_wait');
      cancel.abort();
      await assert.rejects(blocked, { code: 'COMPUTER_USE_CANCELLED' });
      blocker();
      assert.equal(taskState(), 'running');
      tracker.onCallEnd({ ...cancelled, ok: false });
      assert.equal(taskState(), 'error');
      for (const [errorCode, state] of [
        ['BROWSER_SESSION_LIMIT_REACHED', 'workspace_full'], ['BROWSER_TAB_LIMIT_REACHED', 'tabs_full'],
        ['BROWSER_ELEMENT_COVERED', 'covered'], ['BROWSER_TAB_NOT_FOUND', 'tab_missing'],
        ['BROWSER_ELEMENT_STALE', 'stale'], ['BROWSER_DOCUMENT_CHANGED', 'stale'],
        ['BROWSER_OBSERVATION_STALE', 'stale'], ['BROWSER_SESSION_MISMATCH', 'workspace_mismatch'],
        ['BROWSER_BUSY', 'busy'], ['COMPUTER_USE_BUSY', 'busy'], ['BROWSER_TIMEOUT', 'error'],
        ['unknown BROWSER_ELEMENT_COVERED', 'error'],
      ]) {
        const active = begin();
        assert.equal(taskState(), 'running');
        tracker.onCallEnd({ ...active, ok: false, errorCode: `${errorCode}: private-value` });
        assert.equal(taskState(), state);
        assert.equal(frames.at(-1).taskState, state);
        assert.equal(buildActivityFrame(frames.at(-1), scope).taskState, state);
      }
      tracker.onCallEnd({ ...begin('batch'), ok: false, batchError: 'BROWSER_ELEMENT_COVERED: private-value' });
      assert.equal(taskState(), 'covered');
      tracker.onCallEnd({ ...begin('list_windows', 'beta'), ok: true, browserLaneError: 'BROWSER_SESSION_LIMIT_REACHED: private-value' });
      assert.equal(frames.at(-1).taskState, 'workspace_full');
      assert.equal(frames.at(-1).counts.failed, 0, 'desktop listing still succeeded');
      assert.equal(taskState(), 'covered');
      tracker.onCallEnd({ ...begin('find', null), ok: false, errorCode: 'BROWSER_TAB_NOT_FOUND' });
      assert.match(frames.at(-1).steps.at(-1).label, /Tab not found/);
      tracker.onCallEnd(begin());
      assert.equal(taskState(), 'recent', 'fresh success clears the previous failure');
      assert.doesNotMatch(JSON.stringify([frames, tracker.getState()]), /private-value/);
      assert.equal(buildActivityFrame({ ...frames.at(-1), taskState: 'private-value' }, scope).taskState, undefined);
    } finally { tracker.close(); }
    checks.browserWaitAndFailureStates = true;
  }

  {
    let view;
    const domain = createActivityDomain({ now: Date.now, config: { current: () => ({ config: {} }), revision: () => 1 },
      desktop: { scopeActive: () => false }, getTakeover: () => ({ setBrokerActivity(value) { view = value; } }) });
    const scope = { principal: 'local-user:alice', connectionId: 'one', turnId: 'one', browserSession: 'alpha' };
    const frame = buildActivityFrame({ seq: 1, status: 'running', taskState: 'running',
      steps: [{ label: 'Action', status: 'running' }] }, scope);
    try {
      await (await domain.prepare('publish', frame, scope)).invoke();
      const other = domain.onBrowserResourceWait({ ...scope, connectionId: 'other' });
      assert.equal(view.progress.tasks[0].state, 'running');
      const end = domain.onBrowserResourceWait(scope);
      assert.equal(view.progress.tasks[0].state, 'resource_wait');
      assert.equal(view.progress.idle, false);
      end();
      assert.equal(view.progress.tasks[0].state, 'running');
      other();
    } finally { await domain.close(); }
    checks.scopedBrokerResourceWait = true;
  }

  {
    let clock = Date.now();
    const tracker = createActivityTracker({ now: () => clock });
    const base = { connectionId: 'tui', turnId: 'one' };
    try {
      const first = tracker.onCallStart({ ...base, browserSession: 'A', requestId: 1, tool: 'click' });
      const second = tracker.onCallStart({ ...base, browserSession: 'B', requestId: 2, tool: 'wait' });
      assert.equal(tracker.getState().progress.step, 2);
      assert.deepEqual(tracker.getState().progress.tasks.map(t=>t.name), ['A','B']);
      tracker.onCallEnd({ callKey: second.callKey, requestContext: { browserObservation: { blocked: true } } });
      assert.deepEqual(tracker.getState().progress.tasks.map(t=>t.state), ['running','blocked']);
      assert.equal(tracker.getState().progress.tool, 'click');
      tracker.onCallEnd({ callKey: first.callKey });
      clock += 3000;
      assert.equal(tracker.getState().progress.idle,true);
      assert.deepEqual(tracker.getState().progress.tasks.map(t=>t.state),['idle','blocked']);
      const third = tracker.onCallStart({ ...base, requestId: 3, tool: 'accessibility_tree' });
      assert.equal(tracker.getState().progress.idle,false);
      assert.deepEqual(tracker.getState().progress.steps.map(item => item.step), [1, 2, 3]);
      tracker.onCallEnd({ callKey: third.callKey });
      const closed = tracker.onCallStart({ ...base, browserSession:'A', requestId: 6, tool: 'close_window' });
      tracker.onCallEnd({ callKey: closed.callKey, requestContext:{workspaceClosed:true} });
      const query = tracker.onCallStart({ ...base, browserSession:'A', requestId: 7, tool: 'list_windows' });
      tracker.onCallEnd({ callKey: query.callKey });
      assert.equal(tracker.getState().progress.tasks[0].state,'closed');
      const next = tracker.onCallStart({ ...base, turnId: 'two', requestId: 4, tool: 'click' });
      assert.equal(tracker.getState().progress.step, 1);
      tracker.onCallEnd({ callKey: next.callKey });
      tracker.onAssistantText({ sessionId: 'tui', turnId: 'two', step: 7, text: 'Explicit step' });
      const explicit = tracker.onCallStart({ ...base, turnId: 'two', requestId: 5, tool: 'wait' });
      assert.equal(tracker.getState().progress.step, 7);
      tracker.onCallEnd({ callKey: explicit.callKey });
    } finally { tracker.close(); }
    checks.standaloneStepFallback = true;
  }

  // 4. createActivityTracker: PLAN_REQUIRED alignment, string/numeric turnId migration, and zero mutation on refusal
  {
    let clock = 1_700_100_000_000;
    let settings = { taskListMode: 'plan', requireInitialPlan: true, progressOverlayEnabled: true };
    const emittedFrames = [];
    const tracker = createActivityTracker({
      connectionId: 'conn-plan',
      principal: 'local-user:alice',
      enforceInitialPlan: true,
      getSettings: () => settings,
      now: () => clock,
      onActivityFrame: (frame) => emittedFrames.push(frame)
    });

    try {
      // Untrusted / turnless call is NOT blocked by PLAN_REQUIRED
      const untrusted = tracker.onCallStart({
        connectionId: 'conn-plan',
        requestId: 'r-untrusted',
        tool: 'screenshot',
        args: {},
        trustedTurn: false
      });
      assert.equal(untrusted.allowed, true);
      tracker.onCallEnd({ connectionId: 'conn-plan', callKey: untrusted.callKey, ok: true });

      // Begin trusted turn with numeric 1 -> blocked without plan; refusal MUST NOT mutate counts or emit frame
      tracker.beginTurn({ connectionId: 'conn-plan', turn: 1, trustedTurn: true });
      const countBeforeRefusal = emittedFrames.length;
      const refused = tracker.onCallStart({
        connectionId: 'conn-plan',
        turn: 1,
        requestId: 'r-no-plan',
        tool: 'click',
        args: { x: 10, y: 20 }
      });
      assert.equal(refused.allowed, false);
      assert.equal(refused.error, PLAN_REQUIRED);
      assert.equal(emittedFrames.length, countBeforeRefusal, 'Refused call must not publish an activity frame');

      // Provide initial plan on numeric turn 1 -> allowed
      const plannedCall = tracker.onCallStart({
        connectionId: 'conn-plan',
        turn: 1,
        requestId: 'r-with-plan',
        tool: 'screenshot',
        args: { plan: ['Capture screen and inspect form'] }
      });
      assert.equal(plannedCall.allowed, true);
      assert.equal(plannedCall.turnId, '1');
      tracker.onCallEnd({ connectionId: 'conn-plan', callKey: plannedCall.callKey, ok: true });

      // Follow-up call using string turnId "1" shares the SAME planned turn (NOT re-blocked!)
      const stringTurnFollowup = tracker.onCallStart({
        connectionId: 'conn-plan',
        turnId: '1',
        trustedTurn: true,
        requestId: 'r-str-1',
        tool: 'click',
        args: { x: 50, y: 60 }
      });
      assert.equal(stringTurnFollowup.allowed, true);
      tracker.onCallEnd({ connectionId: 'conn-plan', callKey: stringTurnFollowup.callKey, ok: true });

      // Verify frame built for turn "1" has counts { total: 2, completed: 2, failed: 0 } (refused call excluded!)
      const built1 = tracker.buildFrame(
        makeCtx({ principal: 'local-user:alice', connectionId: 'conn-plan', turnId: '1' })
      );
      assert.equal(built1.counts.total, 2);
      assert.equal(built1.counts.completed, 2);
      assert.equal(built1.counts.failed, 0);

      // End turn 1, start trusted UUID turn "turn-uuid-2" -> requires a fresh plan
      tracker.endTurn({ connectionId: 'conn-plan', turnId: '1', outcome: 'done' });
      tracker.beginTurn({ connectionId: 'conn-plan', turnId: 'turn-uuid-2', trustedTurn: true });
      const refusedTurn2 = tracker.onCallStart({
        connectionId: 'conn-plan',
        turnId: 'turn-uuid-2',
        requestId: 'r-t2-no-plan',
        tool: 'click',
        args: { x: 1, y: 2 }
      });
      assert.equal(refusedTurn2.allowed, false);
      assert.equal(refusedTurn2.error, PLAN_REQUIRED);

      // Provide plan -> allowed; then clearPlannedTurn -> demands plan again
      const okTurn2 = tracker.onCallStart({
        connectionId: 'conn-plan',
        turnId: 'turn-uuid-2',
        requestId: 'r-t2-plan',
        tool: 'screenshot',
        args: { plan: ['Step two plan'] }
      });
      assert.equal(okTurn2.allowed, true);
      tracker.onCallEnd({ connectionId: 'conn-plan', callKey: okTurn2.callKey, ok: true });

      tracker.clearPlannedTurn({ connectionId: 'conn-plan', turnId: 'turn-uuid-2' });
      const refusedAfterClear = tracker.onCallStart({
        connectionId: 'conn-plan',
        turnId: 'turn-uuid-2',
        requestId: 'r-t2-after-clear',
        tool: 'click',
        args: { x: 3, y: 4 }
      });
      assert.equal(refusedAfterClear.allowed, false);
      assert.equal(refusedAfterClear.error, PLAN_REQUIRED);

      // taskListMode='auto' disables PLAN_REQUIRED enforcement
      settings = { taskListMode: 'auto', requireInitialPlan: true, progressOverlayEnabled: true };
      const autoAllowed = tracker.onCallStart({
        connectionId: 'conn-plan',
        turnId: 'turn-uuid-2',
        requestId: 'r-t2-auto',
        tool: 'click',
        args: { x: 3, y: 4 }
      });
      assert.equal(autoAllowed.allowed, true);
      tracker.onCallEnd({ connectionId: 'conn-plan', callKey: autoAllowed.callKey, ok: true });
    } finally {
      tracker.close();
    }
    checks.planRequiredAndTurnMigration = true;
  }

  // 5. Read-only WCU_ACTIVITY_FILE projection into Broker without overwriting external file
  {
    const extFile = path.join(root, 'external-activity.json');
    const rawExternal = JSON.stringify({
      active: true,
      sessionId: 'foreign-session-do-not-trust',
      turn: 999,
      desktopLease: { active: true },
      progress: {
        status: 'acting',
        displayMode: 'summary',
        summary: 'Opening https://corp.test/app?token=leaked999 password=mysecret',
        steps: [
          {
            step: 1,
            actions: [
              { label: 'Click https://corp.test/x?auth=xyz Bearer tok12345', state: 'done' },
              { label: 'Type wcu-ref-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', state: 'running' }
            ]
          }
        ]
      }
    }, null, 2);
    await writeFile(extFile, rawExternal, 'utf8');

    const adapterExt = await makeAdapter('local-user:ext-owner', 'conn-ext');
    adapters.push(adapterExt);
    const ctxExt = makeCtx({
      principal: 'local-user:ext-owner',
      connectionId: 'conn-ext',
      browserSession: null,
      turnId: 'turn-ext-1'
    });

    // Direct readExternalActivityFrame
    const projected = readExternalActivityFrame(extFile, ctxExt, { seq: 1 });
    assert.ok(projected);
    assert.equal(projected.connectionId, 'conn-ext');
    assert.equal(projected.principal, 'local-user:ext-owner');
    assert.equal(projected.turnId, 'turn-ext-1');
    assert.equal(projected.status, 'running');
    assert.equal(projected.desktopLeaseActive, true);
    assert.equal(projected.steps.length, 2);
    assert.equal(JSON.stringify(projected).includes('foreign-session'), false);
    assert.equal(JSON.stringify(projected).includes('leaked999'), false);
    assert.equal(JSON.stringify(projected).includes('mysecret'), false);
    assert.equal(JSON.stringify(projected).includes('tok12345'), false);
    assert.equal(JSON.stringify(projected).includes('wcu-ref-'), false);

    // Via tracker.syncExternalActivity against real Broker adapter (even if activityFile===extFile!)
    const extTracker = createActivityTracker({
      activityFile: extFile,
      externalActivityFile: extFile,
      connectionId: 'conn-ext',
      principal: 'local-user:ext-owner',
      adapter: adapterExt
    });
    try {
      const pubRes = await extTracker.syncExternalActivity(ctxExt);
      assert.equal(pubRes.accepted, true);
      assert.equal(pubRes.seq, 1);
    } finally {
      extTracker.close();
    }

    // External WCU_ACTIVITY_FILE MUST remain byte-for-byte untouched!
    const afterBytes = await readFile(extFile, 'utf8');
    assert.equal(afterBytes, rawExternal, 'Read-only WCU_ACTIVITY_FILE must never be overwritten');
    checks.readOnlyExternalActivityProjection = true;
  }

  console.log(JSON.stringify({ ok: true, suite: 'm2/workflow/activity-frames', durationMs: Date.now() - startedAt, checks }));
} finally {
  for (const adapter of adapters) {
    await adapter.close().catch(() => {});
  }
  await rm(root, { recursive: true, force: true });
}
