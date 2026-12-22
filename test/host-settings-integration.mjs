// Standalone configuration hot reload, tool selection
// updates, preset transitions, component decoupling, and failure recovery.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  atomicWriteJson,
  createConfigWatcher,
  loadStartup,
  setConfigValue,
} from '../mcp/config.mjs';
import { enabledToolsForSettings, toolSelectionKey, TOOL_NAMES, LITE_TOOL_NAMES } from '../mcp/settings.mjs';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-settings-integration-'));
try {
  const cfgFile = path.join(scratch, 'config.json');
  atomicWriteJson(cfgFile, {
    tools: { mode: 'full', preset: 'full' },
    indicator: { enabled: false },
  });

  const notifications = [];
  let failOnce = false;
  const initial = loadStartup({ argv: ['--config', cfgFile], env: { WCU_DATA_DIR: scratch } });
  assert.equal(enabledToolsForSettings(initial.config).length, 28);

  const watcher = createConfigWatcher({
    configFile: cfgFile,
    initialConfig: initial.config,
    debounceMs: 60,
    watchFile: false,
    onApply: async (next, meta) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient apply error');
      }
      notifications.push({
        generation: meta.generation,
        tools: enabledToolsForSettings(next),
        key: toolSelectionKey(next),
        desktopTarget: next.desktopTarget,
      });
    },
  });

  try {
    // 1. Custom tool selection persists & updates catalog count
    setConfigValue(cfgFile, 'tools.preset', 'custom');
    setConfigValue(cfgFile, 'tools.enabledTools', ['screenshot', 'wait']);
    await watcher.reloadFromDisk().promise;
    assert.deepEqual(notifications.at(-1).tools, ['wait', 'screenshot']);

    // 2. Preset switches preserve custom list & update counts (custom -> lite -> full -> custom)
    setConfigValue(cfgFile, 'tools.preset', 'lite');
    await watcher.reloadFromDisk().promise;
    assert.equal(notifications.at(-1).tools.length, LITE_TOOL_NAMES.length);

    setConfigValue(cfgFile, 'tools.preset', 'full');
    await watcher.reloadFromDisk().promise;
    assert.equal(notifications.at(-1).tools.length, TOOL_NAMES.length);

    setConfigValue(cfgFile, 'tools.preset', 'custom');
    await watcher.reloadFromDisk().promise;
    assert.deepEqual(notifications.at(-1).tools, ['wait', 'screenshot']);

    // 3. Component decoupling (browser-only vs desktop-only)
    setConfigValue(cfgFile, 'tools.preset', 'full');
    setConfigValue(cfgFile, 'computerUseEnabled', false);
    setConfigValue(cfgFile, 'browser.enabled', true);
    await watcher.reloadFromDisk().promise;
    assert.equal(notifications.at(-1).tools.includes('launch_app'), false);
    assert.equal(notifications.at(-1).tools.length, 25);

    setConfigValue(cfgFile, 'computerUseEnabled', true);
    setConfigValue(cfgFile, 'browser.enabled', false);
    await watcher.reloadFromDisk().promise;
    assert.deepEqual(notifications.at(-1).tools, TOOL_NAMES.filter(name => !['extract_table', 'evidence_bundle'].includes(name)));

    // 4. Validation rejects invalid updates while leaving persisted config intact
    const beforeInvalid = readFileSync(cfgFile, 'utf8');
    assert.throws(() => setConfigValue(cfgFile, 'overlay.progressOpacity', 0));
    assert.throws(() => setConfigValue(cfgFile, 'control.stopShortcut', 'Esc'));
    assert.equal(readFileSync(cfgFile, 'utf8'), beforeInvalid);

    // 5. Failed hot reload keeps previous committed state and recovers on next reload
    failOnce = true;
    setConfigValue(cfgFile, 'indicator.position', 'bottom');
    await watcher.reloadFromDisk().promise;
    assert.equal(watcher.getState().committed.indicator.position, 'top');
    assert.match(watcher.getState().lastError, /transient apply error/);

    await watcher.reloadFromDisk().promise;
    assert.equal(watcher.getState().committed.indicator.position, 'bottom');
    assert.equal(watcher.getState().lastError, null);
  } finally {
    watcher.close();
  }

  console.log(JSON.stringify({
    passed: true,
    hotReloadVerified: true,
    presetSwitchingVerified: true,
    componentDecouplingVerified: true,
    failureRecoveryVerified: true,
    physicalInputSent: false,
  }));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
