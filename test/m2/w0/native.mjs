import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveDataPaths, backendEnv } from '../../../mcp/data-paths.mjs';
import { DesktopArbiter, inputWaitLimits } from '../../../mcp/desktop-arbiter.mjs';
import { TakeoverControl } from '../../../mcp/takeover.mjs';
import { normalizeConfig } from '../../../mcp/settings.mjs';
import { BrowserLane } from '../../../mcp/browser.mjs';
import { BrowserProcessSlots } from '../../../mcp/browser-profile-lock.mjs';
import { isInteractiveDesktopAvailable } from '../../../mcp/approval.mjs';
import { PLAN_REQUIRED } from '../../../mcp/activity.mjs';
import { appendTrace } from '../../../mcp/experience.mjs';
import { createStandaloneLearner } from '../../../mcp/experience-learner.mjs';
import { overlayLocale, systemLocale } from '../../../mcp/overlay-strings.mjs';
import { withStandaloneSession } from '../../e2e/helpers.mjs';

const root = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), 'wcu-native-paths-'));
try {
  if (process.platform === 'win32') {
    const physical = path.join(root, '物理目录');
    const junction = path.join(root, 'data link');
    mkdirSync(physical);
    symlinkSync(physical, junction, 'junction');
    const env = { ...process.env, LOCALAPPDATA: root, WCU_DATA_DIR: path.join(junction, 'new 文件') };
    const command = ". ./scripts/native-loader.ps1; ConvertTo-Json -Compress @((Get-WcuDataRoot),(Get-WcuNativeCachePath))";
    const reported = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " + command], { env, encoding: 'utf8', windowsHide: true }));
    const paths = resolveDataPaths(env);
    assert.deepEqual(reported, [paths.dataRoot, paths.nativeCacheDir]);
    assert.equal(paths.dataRoot, path.join(physical, 'new 文件'));
    assert.equal(backendEnv({ WCU_DATA_DIR: '/mnt/d/新 文件', WSLENV: 'WCU_DATA_DIR/p' }, [], { wsl: true }).WCU_DATA_DIR,
      'D:\\新 文件');
    const slots = new BrowserProcessSlots({ directory: root, namespace: 'win32' });
    assert.equal(await slots.profileAlive(path.join(root, "浏览器 '配置’ “x”")), false);
  }

  const limits = { WCU_TEST_HELD_LIMIT_MS: '7', WCU_TEST_FULLSCREEN_LIMIT_MS: '9' };
  assert.deepEqual(inputWaitLimits(limits), { heldMs: 10000, fullscreenMs: 20000 });
  const desktop = new DesktopArbiter({ env: { ...limits, NODE_ENV: 'test' } });
  desktop.inputState = async () => ({ held: true });
  await assert.rejects(desktop.waitForSafeMoment({ started: Date.now() - 10 }), /WCU_USER_INPUT_HELD/);
  desktop.inputState = async () => ({ fullscreen: true });
  await assert.rejects(desktop.waitForSafeMoment({ started: Date.now() - 10 }), /WCU_USER_FULLSCREEN/);
  await desktop.close();

  const browser = new BrowserLane({ env: { WCU_BROWSER_LANE: 'off' } });
  const candidate = { url: 'http://127.0.0.1:1', app: 'edge' };
  for (const [reason, expected] of [
    ['COMPUTER_USE_STOPPED_BY_USER', 'COMPUTER_USE_STOPPED_BY_USER'],
    ['COMPUTER_USE_CANCELLED', 'COMPUTER_USE_CANCELLED'],
    ['BROWSER_TIMEOUT: budget exhausted', 'BROWSER_ATTACH_TIMEDOUT'],
    ['ECONNRESET', 'BROWSER_ATTACH_DISCONNECTED'],
  ]) {
    browser.connect = async () => { throw new Error(reason); };
    await assert.rejects(browser.attachUserCandidate(candidate, 'user', {}), new RegExp(`^Error: ${expected}`));
  }
  await browser.close();

  const noTakeover = { WCU_TEST_NO_TAKEOVER: '1', SESSIONNAME: 'Console' };
  assert.equal(isInteractiveDesktopAvailable({ ...noTakeover, NODE_ENV: 'production' }, { platform: 'win32' }), true);
  assert.equal(isInteractiveDesktopAvailable({ ...noTakeover, NODE_ENV: 'test' }, { platform: 'win32' }), false);

  // Spawn Node as the executable under test. It rejects the Chromium flags
  // before running any script, so no browser or desktop window can be opened.
  for (const NODE_ENV of ['production', 'test']) {
    const lane = new BrowserLane({ env: { ...process.env, NODE_ENV, WCU_BROWSER_EXE: process.execPath,
      WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_SIGNIN: '0', WCU_BROWSER_PROFILE: path.join(root, 'browser-' + NODE_ENV),
      WCU_BROWSER_EXTENSION_PIPE: '', WCU_TEST_WINDOW_X: '2468' } });
    let launchArgs;
    lane.connect = async ({ child }) => {
      launchArgs = child.spawnargs;
      throw new Error('end synthetic launch before CDP handshake');
    };
    try {
      await assert.rejects(lane.launchAgent(), /BROWSER_LANE_UNAVAILABLE/);
      assert.ok(launchArgs.includes('--headless=new'));
      assert.equal(launchArgs.includes('--window-position=2468,80'), NODE_ENV === 'test');
    } finally { await lane.close(); }
  }

  const layoutFile = path.join(root, 'custom', 'layout.json');
  const takeover = new TakeoverControl({ configFile: null, stateFile: null, activityFile: null, layoutFile, locale: 'ru' });
  takeover.disabledForTest = false;
  const history = [];
  takeover.command = async (name, payload) => { history.push({ name, payload }); };
  assert.deepEqual(await takeover.preview(), { triggered: true, progress: false });
  assert.ok(takeover.previewUntil > Date.now() + 1600);
  await takeover.preview({ progress: true });
  assert.ok(takeover.previewUntil > Date.now() + 59000);
  assert.equal(history[1].name, 'progress');
  assert.equal(history[1].payload.enabled, true);
  assert.equal(history[1].payload.preview, true);
  assert.equal(history[1].payload.locale, 'ru');
  assert.ok(history[1].payload.settings && history[1].payload.progress);
  const until = takeover.previewUntil;
  takeover.command = async () => { throw new Error('fixture offline'); };
  await assert.rejects(takeover.preview({ progress: true }), /fixture offline/);
  assert.equal(takeover.previewUntil, until);
  const abort = new AbortController();
  const cancellation = new Error('fixture cancelled');
  takeover.command = async () => abort.abort(cancellation);
  await assert.rejects(takeover.preview({ progress: true, signal: abort.signal }), error => error === cancellation);
  assert.equal(takeover.previewUntil, 0);

  await takeover.saveLayout({ progressOverlayX: -450, progressOverlayY: -230 }, {
    progressOverlayX: takeover.config.progressOverlayX, progressOverlayY: takeover.config.progressOverlayY,
  });
  assert.equal(JSON.parse(readFileSync(layoutFile)).patch.progressOverlayX, -450);
  // Several events can leave the helper before the next progress update
  // echoes its settings. The last action wins within that sequence only.
  const reports = new Map();
  const lock = 'progressOverlayLocked', width = 'progressOverlayWidth';
  const base = { [lock]: takeover.config[lock], [width]: takeover.config[width] };
  const report = (changes, series = reports) => takeover.saveLayout(changes, base, series);
  await Promise.all([
    report({ [lock]: !base[lock] }),
    report({ [width]: 510, [lock]: !base[lock] }),
    report({ [width]: 520 }),
    report({ [lock]: base[lock] }),
  ]);
  assert.equal(takeover.config[lock], base[lock], 'quick relock must persist');
  assert.equal(takeover.config[width], 520, 'successive resizing must persist the latest size');
  await report({ [width]: 550 }, new Map());
  assert.equal(takeover.config[width], 520, 'a new helper cannot overwrite the last edit using stale settings');
  takeover.applyConfig({ ...takeover.baseConfig, [width]: 640 });
  await report({ [width]: 570 });
  assert.equal(takeover.config[width], 640, 'a changed setting takes precedence over a stale layout');
  assert.equal(JSON.parse(readFileSync(layoutFile)).patch[width], 520);
  await takeover.close();
  assert.equal(takeover.previewUntil, 0);
  const restarted = new TakeoverControl({ layoutFile, configFile: null, stateFile: null, activityFile: null });
  assert.equal(restarted.config.progressOverlayX, -450);
  assert.equal(restarted.config.progressOverlayY, -230);
  assert.equal(restarted.config[lock], base[lock]);
  assert.equal(restarted.config[width], 520);
  await restarted.close();

  // All observations in this fixture resolve through an in-process lease with
  // synthetic results. A native worker or browser process is never constructed.
  process.env.NODE_ENV = 'test';
  process.env.WCU_TEST_NO_TAKEOVER = '1';
  const { createServerConnection } = await import('../../../mcp/server.mjs');
  const config = normalizeConfig({ privacy: { discovery: 'anonymous', windowCapture: 'print-window-only' } });
  const dispatched = [];
  const app = createServerConnection({ getConfig: () => config, desktop: {
    queryBusy: async () => ({ busy: false }),
    runTransaction: async (_target, _mode, _context, run) => run({ async dispatch(action, args) {
      dispatched.push({ action, args });
      if (action === 'health') return { ok: true };
      if (action === 'list_windows') return { ok: true, windows: [{ nativeWindowHandle: 451, processId: 77,
        name: 'Confidential window', className: 'PrivateApp', boundingBox: { x: -30 } }] };
      return { ok: true, screenshot: { method: 'screen' } };
    } }),
  }, browser: {
    listWindows: async () => ({ browsers: [{ id: 'browser-1', processId: 77, tabs: [{ id: 'tab-1', title: 'Private tab', url: 'https://private.invalid/' }] }] }),
    health: async () => { throw new Error('Confidential browser error'); },
  } });
  const call = (action, args = {}) => app.executor.callTool(app.createContext({}), 'windows_computer_use_' + action, args);
  try {
    const nativeAndBrowser = JSON.parse((await call('list_windows')).content[0].text);
    assert.deepEqual(nativeAndBrowser.windows, [{ nativeWindowHandle: 451, browser: 'browser-1' }]);
    assert.deepEqual(nativeAndBrowser.browserLane.browsers[0].tabs, [{ id: 'tab-1' }]);
    assert.deepEqual(JSON.parse((await call('health')).content[0].text).browserLane, { error: 'Browser discovery unavailable.' });
    for (const action of ['snapshot', 'screenshot', 'ocr']) {
      const result = await call(action, { nativeWindowHandle: 451 });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      assert.equal(dispatched.at(-1).args.nativeWindowHandle, 451);
      assert.equal(dispatched.at(-1).args._wcuWindowCapture, 'print-window-only');
    }
    config.privacy.windowCapture = 'no-occluded-fallback';
    await call('screenshot', { nativeWindowHandle: 451 });
    assert.equal(dispatched.at(-1).args._wcuWindowCapture, 'no-occluded-fallback');
    config.privacy = { discovery: 'native', windowCapture: 'standard' };
    assert.match((await call('list_windows')).content[0].text, /Confidential window/);
  } finally { await app.close(); }

  // Health checks remain available during a trusted turn.
  const planConfig = normalizeConfig({ taskListMode: 'plan', computerUseEnabled: false, session: { requireInitialPlan: true } });
  const planApp = createServerConnection({ getConfig: () => planConfig, getBinding: () => ({ trustedTurn: true, turnId: '5' }),
    browser: { health: async () => ({ enabled: true }) } });
  try {
    const send = tool => planApp.executor.callTool(planApp.createContext({}), 'windows_computer_use_' + tool, {});
    assert.equal((await send('health')).isError, undefined);
    assert.equal((await send('wait')).error.message, PLAN_REQUIRED);
  } finally { await planApp.close(); }

  for (const locale of ['zh-CN', 'en-US', 'ru-RU', '']) {
    const expected = overlayLocale(locale || systemLocale());
    await withStandaloneSession({ env: { WCU_TEST_LEGACY_BACKEND: '1', WCU_LOCALE: locale } },
      async ({ client, control, dataRoot }) => {
        await control('session.begin', { turn: 1 });
        await client.call('windows_computer_use_wait', { milliseconds: 1 });
        const { controlRoot } = resolveDataPaths({ ...process.env, WCU_DATA_DIR: dataRoot });
        const instance = readdirSync(controlRoot).find(name => name.startsWith('wcu-'));
        const activity = JSON.parse(readFileSync(path.join(controlRoot, instance, 'activity.json'), 'utf8'));
        assert.equal(activity.locale, expected);
        assert.equal(activity.trustedTurn, true);
      });
    const env = { WCU_DATA_DIR: path.join(root, 'learning-' + expected + '-' + locale), WCU_LOCALE: locale };
    await appendTrace({ at: Date.now(), apps: ['web:example.test'], outcome: 'done', steps: [{ tool: 'find', ok: true }] }, env);
    let observed;
    const learner = createStandaloneLearner({ env, getSettings: () => ({ learningMode: 'auto' }),
      review: async (_input, { locale }) => { observed = locale; return '{"notes":[],"retire":[]}'; } });
    assert.equal((await learner.reviewNow()).started, true);
    await learner.settled();
    assert.equal(observed, expected);
  }
  console.log('PASS W0 Windows/WSL2 path projection, bounded wait, preview and layout');
} finally {
  rmSync(root, { recursive: true, force: true });
}
