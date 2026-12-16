import assert from 'node:assert/strict';
import { createActivityTracker } from '../mcp/activity.mjs';
import { mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ACTIVITY_IDLE_MS, DESKTOP_IDLE_MS, TakeoverControl } from '../mcp/takeover.mjs';

const scope = { principal: 'user', connectionId: 'one', browserSession: null, turnId: 't', trustedTurn: true };
const options = { brokerOwned: true, configFile: null, activityFile: null, stateFile: null, testMode: true,
  config: { indicatorEnabled: true, indicatorIdleMs: 200, progressOverlayEnabled: false, desktopTarget: 'fast' } };
async function call(control, desktopContext, quiet = false) {
  const desktopCall = await control.begin({ quiet, desktopContext });
  await control.end({ quiet, desktopCall });
}

// Presentation times out without resetting the underlying step counter.
let clock = 1000;
const activity = createActivityTracker({ now: () => clock, enforceInitialPlan: false });
try {
  const start = (tool, requestId) => activity.onCallStart({ ...scope, trustedTurn: false, tool, requestId });
  const initial = start('activate_window', 1);
  activity.onCallEnd(initial);
  clock += DESKTOP_IDLE_MS;
  assert.equal(activity.getState().active, false);
  assert.equal(activity.getState().progress, undefined);
  const wait = start('wait_for', 2);
  clock += ACTIVITY_IDLE_MS + 5000;
  assert.equal(activity.getState().progress.step, 2);
  activity.onCallEnd(wait);
  const last = start('click', 3);
  assert.equal(activity.getState().progress.step, 3);
  activity.onCallEnd(last);
  clock += ACTIVITY_IDLE_MS;
  activity.endTurn(scope);
  assert.equal(activity.getState().progress, undefined);
} finally { activity.close(); }

// The broker expires stale frames after 30 seconds. Long waits renew their
// own frame without advancing the step counter or keeping a finished call alive.
const frames = [];
const remote = createActivityTracker({ now: () => clock, enforceInitialPlan: false,
  adapter: { async request(domain, op, frame) {
    assert.equal(domain, 'activity');
    assert.equal(op, 'publish');
    frames.push(frame);
    return { accepted: true };
  } } });
mock.timers.enable({ apis: ['setTimeout'] });
try {
  const wait = remote.onCallStart({ ...scope, tool: 'wait_for', requestId: 1 });
  for (let i = 0; i < 4; ++i) {
    clock += 10000;
    mock.timers.tick(10000);
  }
  assert.equal(frames.length, 5);
  assert(frames.every((frame, i) => frame.status === 'running' && frame.counts.total === 1 &&
    (i === 0 || frame.seq > frames[i - 1].seq)));
  remote.onCallEnd(wait);
  clock += 10000;
  mock.timers.tick(10000);
  assert.equal(frames.length, 6);
  assert.equal(frames.at(-1).status, 'waiting');
} finally { remote.close(); mock.timers.reset(); }

// Deterministic timeout and interleaving checks. No input or real desktop lease.
const control = new TakeoverControl(options);
control.disabledForTest = false;
const commands = [];
control.command = async (command, params) => {
  control.child ??= {};
  if (command === 'begin') control.armedChild = control.child;
  if (command === 'end') control.armedChild = null;
  commands.push({ command, params });
};
mock.timers.enable({ apis: ['setTimeout'] });
try {
  await call(control, scope, true);
  assert.equal(commands.length, 0);
  const implicit = { ...scope, trustedTurn: false };
  await call(control, implicit);
  assert.equal(control.active, 0);
  assert.equal(commands.at(-1).params.replaceCursor, false);
  assert.equal(commands.at(-1).params.cursorIndicatorEnabled, true);
  mock.timers.tick(DESKTOP_IDLE_MS - 1);
  await call(control, implicit, true);
  mock.timers.tick(DESKTOP_IDLE_MS - 1);
  control.setBrokerActivity({ active: false, indicator: false });
  await control.brokerUpdate;
  assert(!commands.some(c => c.command === 'end'));
  mock.timers.tick(1);
  await control.brokerUpdate;
  assert.equal(commands.at(-1).command, 'end');

  const other = { ...scope, connectionId: 'two' };
  await call(control, scope);
  await call(control, other);
  mock.timers.tick(ACTIVITY_IDLE_MS * 2);
  control.finishDesktopTurn(scope, 'older');
  control.finishDesktopTurn({ ...scope, browserSession: 'web' }, scope.turnId);
  assert.equal(control.desktopTurns.size, 2);
  control.finishDesktopTurn(scope, scope.turnId);
  assert.equal(control.desktopTurns.size, 1);
  await control.begin({ quiet: true, armEsc: true });
  control.finishDesktopTurn(other);
  await control.brokerUpdate;
  assert.equal(commands.at(-1).command, 'begin');
  assert.equal(commands.at(-1).params.indicatorEnabled, false);
  await control.end({ quiet: true, armEsc: true });
  assert.equal(commands.at(-1).command, 'end');
} finally {
  control.child = null;
  await control.close();
  mock.timers.reset();
}

if (process.platform === 'win32') {
  // The direct stdio runtime uses a stop ledger rather than broker frames.
  const local = new TakeoverControl({ ...options, brokerOwned: false, stopLedger: { admit: async () => {}, subscribe: () => () => {}, start: async () => {}, nativeArgs: [] } });
  local.disabledForTest = false;
  try {
    await call(local, { ...scope, trustedTurn: false });
    await delay(1300);
    assert((await local.command('status')).banners > 0);
    await call(local, { ...scope, trustedTurn: false });
    local.finishLocalTurn(scope.turnId);
    await local.brokerUpdate;
    await delay(700);
    assert.equal((await local.command('status')).banners, 0);
  } finally { await local.close(); }
  const native = new TakeoverControl(options);
  native.disabledForTest = false;
  try {
    await call(native, scope);
    await delay(1100);
    const first = await native.command('status');
    assert(first.armed && first.banners > 0 && !first.cursorSkin && !first.pointerVisible);
    await native.command('test_point_to', { x: 520, y: 320 });
    await call(native, scope, true);
    const between = await native.command('status');
    assert(between.pointerVisible && !between.cursorSkin);
    assert.deepEqual([between.agentPointer.x, between.agentPointer.y], [520, 320]);
    await call(native, scope);
    const next = await native.command('status');
    assert.equal(next.banners, first.banners);
    assert.equal(next.keyboardInstalls, first.keyboardInstalls);
    native.finishDesktopTurn(scope, scope.turnId);
    await native.brokerUpdate;
    // A second end during the first fade cannot restart the delay.
    await delay(250);
    await native.command('end');
    await delay(245);
    const done = await native.command('status');
    assert(!done.armed && !done.banners);
    await call(native, scope);
    const stopped = await native.command('test_key', { vk: 0x1b, down: true });
    assert(stopped.paused && !stopped.banners);
  } finally { await native.close(); }
}
console.log('Desktop indicator turn lifetime passed');
