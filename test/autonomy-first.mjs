import assert from 'node:assert/strict';
import { autonomyDecision, requiresAssistForBrowserEffect, recoveryFor, withViewport, hasReceiptText, checkClickText } from '../mcp/autonomy.mjs';
import { createToolExecutor } from '../mcp/tool-executor.mjs';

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

const preview = (args, request, capture) => withViewport(tab,
  { meta: { ok: true, action: 'click', verification: 'sent', pageChange: 'diff' } }, args, request, capture);
let captures = 0;
const shot = async () => { captures++; return { base64: 'AAAA' }; };
assert.ok((await preview({ x: 0, y: 0 }, {}, shot)).screenshot);
await preview({ x: 0, y: 0, includeScreenshot: false }, {}, shot);
await preview({ includeScreenshot: true }, { batchSuppressObservation: true }, shot);
await preview({ includeScreenshot: true }, { deadlineAt: Date.now() + 500 }, shot);
assert.equal(captures, 1);
const failed = await preview({ includeScreenshot: true }, {}, async () => { throw new Error('timeout'); });
assert.equal(failed.meta.verification, 'sent');
assert.ok(failed.meta.ok && failed.meta.captureError && !failed.screenshot);
const changed = await preview({ x: 5, y: 7 }, {}, () => { tab.document = 'another'; return shot(); });
assert.ok(changed.meta.stillLoading && !changed.screenshot);
console.log('PASS optional viewport feedback, cancellation budget and document changes');

const previewExecutor = createToolExecutor({
  onStart() {}, onEnd() {}, recordCall() {},
  callTool: async contextName => ({ content: [
    { type: 'text', text: JSON.stringify({ ok: true, action: contextName, channel: 'browser', screenshot: { cssScale: 1 } }) },
    { type: 'text', text: 'fresh outline' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' },
  ] }),
});
const invoke = (overrides, args, action = 'click') => previewExecutor.callTool({
  connectionId: 'one', principal: 'person', browserSession: 'A', turnId: 'turn', notifyProgress() {}, ...overrides,
}, action, { browserTab: 'taaa', ...args });
assert.equal((await invoke()).content.length, 3);
const repeat = await invoke();
assert.equal(repeat.content.length, 2);
assert.ok(JSON.parse(repeat.content[0].text).viewportRepeat);
assert.equal(repeat.content[1].text, 'fresh outline');
for (const context of [{ connectionId: 'two' }, { principal: 'other' }, { browserSession: 'B' }, { turnId: 'next' }]) {
  assert.equal((await invoke(context)).content.length, 3);
}
assert.equal((await invoke({}, { browserTab: 'tbbb' })).content.length, 3);
assert.equal((await invoke({}, { includeScreenshot: true })).content.length, 3);
assert.equal((await invoke({}, {}, 'screenshot')).content.length, 3);

const empty = { lines: [{ text: 'textbox "Field" value="Saved"' }, { text: 'button "Saved"' }] };
assert.equal(hasReceiptText(empty, 'Saved'), false);
const saved = { rows: [{ role: 'heading', name: 'Order   SAVED' }] };
assert.equal(hasReceiptText(saved, 'order saved'), true);
assert.equal((await checkClickText(tab, {}, 'Saved', undefined, saved)).status, 'inconclusive');
await assert.rejects(checkClickText(tab, { cancelled: true }, 'Saved', false, empty), /CANCELLED/);
console.log('PASS preview scope isolation, explicit images and click text evidence');
