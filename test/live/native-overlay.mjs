// Opt-in supplement for M3-LIVE-NATIVE and M3-LIVE-OPS. The windows and
// clocks are real. Shortcut and layout events stay inside the test helper.
// This does not attest physical drag, global hotkey or release acceptance.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { buildZeroInjectionEnv } from '../m2/integration/prod-entry-framework.mjs';
import { packageRoot } from '../m4/tools-client.mjs';
import { temporaryChrome } from '../m4/temporary-chrome.mjs';

assert.equal(process.env.WCU_RUN_LIVE_DESKTOP, '1', 'Requires an authorized exclusive Windows desktop');
assert.equal(process.platform, 'win32');
const load = module => import(pathToFileURL(path.join(packageRoot, 'mcp', module + '.mjs')));
const { createLocalUiServer } = await load('management-ui');
const { createManagementService } = await load('cli');
const { TakeoverControl, previewProgress } = await load('takeover');
const { loadStartup } = await load('config');

async function check(locale) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wcu overlay '));
  const layoutFile = path.join(root, 'layout.json');
  const env = buildZeroInjectionEnv(root, { WCU_CONFIG_FILE: path.join(root, 'settings.json') });
  const loadSettings = () => loadStartup({ env, argv: [] });
  const controls = [];
  const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
  let browser, ui, page;
  try {
    await writeFile(env.WCU_CONFIG_FILE, JSON.stringify({ locale, computerUseEnabled: true }));
    const startup = loadSettings();
    const identity = { identityKey: 'test-overlay-' + locale };
    const managementService = createManagementService({ env, startup, identity });
    const config = () => ({ ...loadSettings().settings, indicatorEnabled: true, cursorIndicatorEnabled: false,
      progressLockShortcut: 'Ctrl+Alt+P', progressOverlayEnabled: true, progressOverlayLocked: true });
    const controller = () => {
      const control = new TakeoverControl({ powershell, locale, config: config(), testMode: true, layoutFile,
        configFile: null, stateFile: null, activityFile: null });
      controls.push(control);
      return control;
    };
    let control = controller();
    const status = () => control.command('status');
    const initial = await status();
    let start;
    ui = await createLocalUiServer({ env, startup, identity, managementService, locale,
      async onOverlayPreview({ progress }) {
        control.applyConfig(config());
        start = performance.now();
        return control.preview({ progress });
      } });
    browser = await temporaryChrome(path.join(root, 'temporary-browser'));
    page = await browser.page(ui.launchUrl);
    await page.click('[data-tab="advanced"]');
    await page.fill('#advanced-section', 'overlay');
    await page.fill('[data-path="overlay.progressWidth"] cu-editor', 480);
    await page.wait('#save-status.ok');
    assert.equal(loadSettings().config.overlay.progressWidth, 480);
    const saved = await readFile(env.WCU_CONFIG_FILE, 'utf8');
    const preview = async (progress, duration) => {
      const button = progress ? 'cu-button.primary' : 'cu-button:not(.primary)';
      await page.click('#wizard-main .row-actions ' + button);
      await page.until('document.querySelector("#wizard-main pre").textContent.includes(' + JSON.stringify('"progress": ' + progress) + ')');
      const active = state => progress ? state.progressVisible : state.armed && state.windows > 0;
      let state = await status();
      assert.equal(active(state), true);
      assert.equal(state.foreground, initial.foreground, 'Preview activated a window');
      if (progress) {
        assert.equal(state.progressBounds.width, 480);
        assert.equal(state.progressLocked, false);
        assert.equal(state.progressClickThrough, false);
        assert.ok(state.progressContent.includes(previewProgress(locale).steps[0].reasoning));
      } else assert.equal(state.overlayClickThrough, true);
      let lastVisible = 0;
      while (active(state) && performance.now() - start < duration + 2500) {
        lastVisible = performance.now() - start;
        await delay(duration - lastVisible > 600 ? 200 : 25);
        state = await status();
      }
      const elapsedMs = Math.round(performance.now() - start);
      assert.ok(!state.armed && !state.progressVisible && !state.windows && !state.paused);
      assert.ok(lastVisible >= duration - 250 && elapsedMs <= duration + 2000, String(elapsedMs));
      assert.equal(await readFile(env.WCU_CONFIG_FILE, 'utf8'), saved);
      console.log(JSON.stringify({ powershell, locale, duration, lastVisibleMs: Math.round(lastVisible), elapsedMs, savedWidth: 480 }));
    };
    await preview(false, 1800);
    await preview(true, 60000);
    const show = () => control.command('progress', { enabled: true, settings: control.config, locale, progress: previewProgress(locale) });
    await show();
    assert.equal((await status()).progressClickThrough, true);
    const toggle = async () => {
      for (const vk of [0xA2, 0xA4, 0x50]) await control.command('test_key', { vk, down: true });
      for (const vk of [0x50, 0xA4, 0xA2]) await control.command('test_key', { vk, down: false });
      await control.layoutWrite;
    };
    await toggle();
    assert.equal((await status()).progressClickThrough, false);
    await control.command('test_progress_layout', { x: 120, y: 110, width: 520, height: 340 });
    await control.layoutWrite;
    assert.equal(JSON.parse(await readFile(layoutFile, 'utf8')).patch.progressOverlayWidth, 520);
    await toggle();
    assert.equal((await status()).progressClickThrough, true);
    await control.close();
    control = controller();
    await show();
    const recovered = await status();
    assert.deepEqual(recovered.progressBounds, { x: 120, y: 110, width: 520, height: 340 });
    assert.equal(recovered.progressLocked, true);
    assert.equal(recovered.progressClickThrough, true);
    await toggle();
    assert.equal((await status()).progressLocked, false);
    await toggle();
    assert.equal((await status()).progressLocked, true);
    await control.command('progress', { enabled: false, settings: control.config });
    assert.equal((await status()).progressVisible, false);
    assert.deepEqual(browser.errors, []);
    assert.equal(await readFile(env.WCU_CONFIG_FILE, 'utf8'), saved);
    console.log(JSON.stringify({ powershell, locale, helperShortcut: true, helperLayoutRestored: true, clickThrough: true, physicalInput: false }));
  } finally {
    const cleanup = await Promise.allSettled([page?.close(), ui?.close(), ...controls.map(c => c.close())]);
    await browser?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    for (const item of cleanup) if (item.status === 'rejected') throw item.reason;
    assert.ok(controls.every(c => !c.child));
  }
}

for (const locale of ['zh', 'en']) await check(locale);
