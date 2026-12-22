import assert from 'node:assert/strict';
import {
  AssistLifecycle,
  BLOCKED_REPLAY_STATES,
  assertCanReplayWrite,
  canReplayWrite,
  createAssistLifecycle,
} from '../mcp/assist-lifecycle.mjs';

const ids = ['assist-1', 'assist-2', 'assist-3', 'assist-4'];
const nextId = () => ids.shift();

// request -> wait -> complete is a single, observable lifecycle.
{
  const events = [];
  const assist = createAssistLifecycle({ requestId: nextId, onEvent: event => events.push(event) });
  const requested = assist.request({ reason: 'captcha', observationId: 'obs-old', contextId: 'ctx-old' });
  assert.equal(requested.status, 'requested');
  assert.equal(requested.before.observationId, 'obs-old');
  const waiting = assist.wait(requested.requestId);
  assert.equal(assist.snapshot().status, 'waiting');
  const finished = assist.complete(requested.requestId, { manualChanged: true });
  assert.equal(finished.status, 'completed');
  assert.deepEqual(finished.invalidated, { observation: true, context: true });
  assert.deepEqual(finished.recovery.actions, ['fresh_sync', 'replan']);
  assert.equal((await waiting).status, 'completed');
  assert.ok(events.some(event => event.type === 'assist.requested'));
  assert.ok(events.some(event => event.type === 'assist.fresh_sync') === false);
}

// User abort has its own terminal state and never becomes an implicit retry.
{
  const assist = new AssistLifecycle({ requestId: nextId });
  const request = assist.request({ reason: 'login' });
  const pending = assist.wait(request.requestId);
  const aborted = assist.abort(request.requestId);
  assert.equal(aborted.status, 'user_aborted');
  assert.equal(aborted.outcome, 'user_aborted');
  assert.equal((await pending).status, 'user_aborted');
  assert.throws(() => assist.freshSync(request.requestId), /ASSIST_FRESH_SYNC_NOT_REQUIRED/);
}

// Manual intervention invalidates both old context and observation refs.
{
  const assist = createAssistLifecycle({ requestId: nextId });
  const request = assist.request({ observationId: 'o1', contextId: 'c1' });
  assist.intervene(request.requestId, { reason: 'operator_changed_page' });
  assert.equal(assist.needsFreshSync(), true);
  assert.equal(assist.canReplayWrite('applied').allowed, false);
  assert.equal(assist.canReplayWrite('dialog_pending').allowed, false);
  assert.equal(assist.canReplayWrite('unknown').allowed, false);
  assert.throws(() => assist.assertCanReplayWrite('unknown'), error => error.code === 'ASSIST_REPLAY_BLOCKED');
  const synced = assist.freshSync(request.requestId, { observationId: 'o2', contextId: 'c2' });
  assert.equal(synced.after.observationId, 'o2');
  assert.equal(synced.after.contextId, 'c2');
  assert.equal(synced.invalidated.observation, false);
  assert.equal(synced.invalidated.context, false);
  assert.equal(assist.canReplayWrite('applied').allowed, false);
  assert.throws(() => assist.assertCanReplayWrite('applied'), error => error.code === 'ASSIST_REPLAN_REQUIRED');
  // Replan is deliberately separate from sync, so the caller must acknowledge
  // the new page before writing again.
  const replanned = assist.replan(request.requestId, { planId: 'p1' });
  assert.equal(replanned.planId, 'p1');
  assert.equal(assist.canReplayWrite('applied').allowed, true);
}

// The standalone guard covers all uncertain/dialog/timeout outcomes.
for (const state of BLOCKED_REPLAY_STATES) {
  const decision = canReplayWrite({ effectState: state });
  assert.equal(decision.allowed, false, state);
  assert.throws(() => assertCanReplayWrite({ effectState: state }), error => error.code === 'ASSIST_REPLAY_BLOCKED');
}
assert.equal(canReplayWrite({ effectState: 'not_applied' }).allowed, true);
assert.equal(canReplayWrite({ effectState: 'applied' }).allowed, true);
assert.equal(canReplayWrite({ effectState: 'applied', write: false }).allowed, true);

// A timeout wakes waiters and requires fresh sync/replan before any replay.
{
  const assist = createAssistLifecycle({ requestId: nextId });
  const request = assist.request({ timeoutMs: 15 });
  const result = await assist.wait(request.requestId);
  assert.equal(result.status, 'timed_out');
  assert.equal(result.outcome, 'timeout');
  assert.equal(assist.needsFreshSync(), true);
  assert.equal(assist.canReplayWrite('applied').allowed, false);
  const synced = assist.freshSync(request.requestId);
  assert.equal(synced.invalidated.observation, false);
  assist.replan(request.requestId);
}

console.log('PASS assist lifecycle request/wait/abort, invalidation, replay guard, fresh sync/replan and timeout');
