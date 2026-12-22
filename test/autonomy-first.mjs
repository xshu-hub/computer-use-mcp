import assert from 'node:assert/strict';
import { autonomyDecision, requiresAssistForBrowserEffect, recoveryFor } from '../mcp/autonomy.mjs';

assert.equal(requiresAssistForBrowserEffect({ effectState: 'applied', outcome: {} }), false);
assert.equal(requiresAssistForBrowserEffect({ effectState: 'unknown', outcome: {
  channel: 'browser', tab: { id: 'tab-1', title: 'Checkout', url: 'https://shop.test/checkout' },
  verification: 'sent',
} }), false);
assert.deepEqual(autonomyDecision({ effectState: 'unknown', outcome: {
  channel: 'browser', tab: { id: 'tab-1' }, verification: 'sent',
} }), { continue: true, reason: 'sufficient_observation' });
assert.equal(requiresAssistForBrowserEffect({ effectState: 'unknown', outcome: { verification: 'unconfirmed' } }), true);
assert.equal(requiresAssistForBrowserEffect({ effectState: 'unknown', outcome: { stillLoading: true } }), true);
assert.deepEqual(autonomyDecision({ effectState: 'unknown', outcome: { dialog: { type: 'confirm' } } }), {
  continue: false, reason: 'effect_not_reconciled', assist: true,
});
assert.deepEqual(autonomyDecision({ hasExternalBlocker: true }), {
  continue: false, reason: 'external_information_required',
});
console.log('PASS autonomy-first effect classification');

for (const outcome of [{ stopReason: 'unconfirmed' }, { steps: [{ actionStatus: 'uncertain' }] }, { tabClosed: true }]) {
  assert.equal(requiresAssistForBrowserEffect({ effectState: 'unknown', outcome }), true);
}
const scope = {};
const tab = { document: 'loader', url: 'https://example.test/' };
const controller = recoveryFor(tab, scope);
const snapshot = { action: 'snapshot', read: true, args: {} };
const ok = async () => ({ meta: { ok: true } });
const ref = (await controller.execute({ ...snapshot, run: ok })).meta.observationRef;
assert.throws(() => recoveryFor(tab, {}).validate(ref), /BROWSER_OBSERVATION_STALE/);
let attempts = 0;
const retried = await controller.execute({ ...snapshot, run: async () => {
  if (++attempts === 1) throw new Error('BROWSER_CONTEXT_LOST: navigation');
  return ok();
} });
assert.equal(retried.meta.recovery.readRetries, 1);
assert.equal(attempts, 2);
attempts = 0;
await assert.rejects(controller.execute({ ...snapshot, run: () => {
  attempts++;
  throw new Error('BROWSER_CONTEXT_LOST: navigation');
} }), /BROWSER_CONTEXT_LOST/);
assert.equal(attempts, 2);
const click = { action: 'click', args: { elementId: 't1:4' } };
let writes = 0;
let observations = 0;
const observe = async () => { observations++; return 'Checkout'; };
const loading = await controller.execute({ ...click, observe, run: () => {
  writes++;
  tab.loading = true;
  setTimeout(() => { tab.loading = false; }, 10);
  return { meta: { ok: true, stillLoading: true } };
} });
assert.equal(writes, 1);
assert.equal(loading.meta.recovery.reobserved, true);
assert.equal(loading.meta.stillLoading, undefined);
assert.equal(observations, 1);
const pending = await controller.execute({ ...click, observe, run: () => {
  writes++;
  return { meta: { ok: true, verification: 'unconfirmed' } };
} });
assert.equal(observations, 2);
assert.equal(pending.meta.recovery.effectState, 'unknown');
const after = (await controller.execute({ ...snapshot, run: ok })).meta.observationRef;
const replay = () => { writes++; return ok(); };
await assert.rejects(controller.execute({ ...click, args: { ...click.args, observationRef: after }, run: replay }), /ASSIST_REPLAY_BLOCKED/);
await assert.rejects(controller.execute({ ...click, action: 'invoke', run: replay }), /ASSIST_REPLAY_BLOCKED/);
assert.equal(writes, 2);
await controller.execute({ action: 'click', args: { elementId: 't1:5' }, run: replay });
assert.equal(writes, 3);
await assert.rejects(controller.execute({ ...snapshot, request: { cancelled: true }, run: ok }), /COMPUTER_USE_CANCELLED/);
await assert.rejects(controller.execute({ ...snapshot, action: 'wait_for', args: { observationRef: after }, run: () => {
  tab.document = 'replacement';
  return ok();
} }), /BROWSER_OBSERVATION_STALE/);
console.log('PASS bounded recovery, readiness, no blind replay or ref-based confirmation, cancellation and isolated target guards');
