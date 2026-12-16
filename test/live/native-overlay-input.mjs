// Opt in only on an exclusive test desktop. Exercise OS mouse and keyboard
// input on the live progress window and a dedicated receiver. The fixed F24
// shortcut, cancel event, stop group and on-disk layout belong to this test.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { packageRoot } from '../m4/tools-client.mjs';

assert.equal(process.platform, 'win32');
assert.ok(process.env.WCU_RUN_LIVE_DESKTOP === '1' && process.argv.includes('--live'),
  'Simulated input requires --live, authorization and an exclusive Windows test desktop');
const fixture = randomUUID().replaceAll('-', '');
process.env.NODE_ENV = 'test';
process.env.WCU_TEST_STOP_GROUP = 'wcu-test-' + fixture;
const { TakeoverControl, previewProgress } = await import(pathToFileURL(path.join(packageRoot, 'mcp/takeover.mjs')));
const shell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const root = await mkdtemp(path.join(os.tmpdir(), 'overlay input '));
const layoutFile = path.join(root, 'layout.json');
const receiver = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-File',
  path.join(import.meta.dirname, 'overlay-receiver.ps1'), '-Fixture', fixture],
  { cwd: root, windowsHide: true, timeout: 65000 });
const closed = once(receiver, 'close');
const lines = createInterface({ input: receiver.stdout })[Symbol.asyncIterator]();
let errors = '', control;
receiver.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-2000); });
receiver.stdin.on('error', () => {});
async function response() {
  const { done, value } = await lines.next();
  assert.ok(!done, errors || 'Test receiver stopped');
  return JSON.parse(value);
}
async function status(match) {
  for (let n = 0; n < 50; n++) {
    const state = await control.command('status');
    if (match(state)) return state;
    await delay(40);
  }
  assert.fail('Overlay did not reach ' + match);
}
async function gesture(action, expectedClicks) {
  const { progressWindow, progressBounds: { x, y }, progressClickThrough } = await status(s => s.progressVisible);
  if (action !== 'toggle') assert.equal(progressClickThrough, action === 'pass');
  assert.ok(control.child && control.helperProcessId === control.child.pid);
  receiver.stdin.write(JSON.stringify({ action, x, y, window: progressWindow, owner: control.child.pid }) + '\n');
  assert.deepEqual(await response(), { action, clicks: expectedClicks, released: true });
}
async function closeHelper() {
  const child = control.child;
  await control.close();
  assert.ok(!control.child && child.exitCode === 0 && !child.signalCode, 'Helper did not exit cleanly');
}

try {
  const { ready, x, y } = await response();
  assert.equal(ready, true);
  const show = async () => {
    control = new TakeoverControl({ powershell: shell, locale: 'en', configFile: null,
      layoutFile, stateFile: null, activityFile: null, testMode: true, config: {
        indicatorEnabled: false, cursorIndicatorEnabled: false, progressLockShortcut: 'F24',
        progressOverlayEnabled: true, progressOverlayLocked: true, progressOverlayPosition: 'custom',
        progressOverlayX: x, progressOverlayY: y, progressOverlayWidth: 400, progressOverlayHeight: 240,
      } });
    await control.command('progress', { enabled: true, settings: control.config, progress: previewProgress('en') });
    return status(s => s.progressVisible && s.progressLocked && s.progressClickThrough);
  };
  const initial = await show();
  assert.deepEqual(initial.progressBounds, { x, y, width: 400, height: 240 });
  await delay(250);
  await gesture('pass', 1);
  await gesture('toggle', 1);
  await status(s => !s.progressLocked && !s.progressClickThrough);
  await gesture('drag', 1);
  const moved = await status(s => s.progressBounds.x !== x && s.progressBounds.y !== y);
  assert.deepEqual(moved.progressBounds, { x: x + 64, y: y + 32, width: 400, height: 240 });
  await gesture('toggle', 1);
  await status(s => s.progressLocked && s.progressClickThrough);
  await control.layoutWrite;
  const { patch } = JSON.parse(await readFile(layoutFile, 'utf8'));
  assert.equal(patch.progressOverlayX, x + 64);
  assert.equal(patch.progressOverlayY, y + 32);
  assert.equal(patch.progressOverlayLocked, true);
  await closeHelper();

  const restored = await show();
  assert.deepEqual(restored.progressBounds, moved.progressBounds);
  await delay(250);
  await gesture('pass', 2);
  await gesture('toggle', 2);
  await status(s => !s.progressLocked && !s.progressClickThrough);
  await gesture('toggle', 2);
  await status(s => s.progressLocked && s.progressClickThrough);
  // Cancel while the real preview command is awaiting acknowledgment.
  const abort = new AbortController();
  const pending = control.preview({ progress: true, signal: abort.signal });
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await status(s => !s.progressVisible && !s.armed && !s.windows);
  await closeHelper();
  receiver.stdin.end();
  assert.deepEqual(await closed, [0, null], errors);
  console.log(JSON.stringify({ shell, testWindowClicks: 2, dragDelta: [64, 32], layoutRestored: true,
    shortcutAfterRestart: true, cancelledPreview: true, released: true, helperExits: 2, passed: true }));
} finally {
  receiver.stdin.end();
  await control?.close();
  await closed;
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
