// Pure-JS SETTINGS_SCHEMA / CONFIG_SCHEMA validation
// of legacy flat settings, input boundaries, and stale-value repair (zero host deps).
import assert from 'node:assert/strict';
import { SETTINGS_SCHEMA, DEFAULT_SETTINGS, CONFIG_SCHEMA } from '../mcp/settings-schema.mjs';
import {
  normalizeConfig,
  normalizeSettings,
  nestedToFlatSettings,
  repairStaleConfig,
  repairStaleSettings,
  enabledToolsForSettings,
  toolSelectionKey,
  TOOL_NAMES,
  LITE_TOOL_NAMES,
} from '../mcp/settings.mjs';

// 1. Legacy flat settings normalize cleanly into both flat and nested shapes.
const legacyFlat = {
  indicatorEnabled: false,
  cursorIndicatorEnabled: false,
  browserFirst: false,
  toolPreset: 'lite',
  desktopTarget: 'current',
  stopShortcut: 'Ctrl+Alt+K',
  progressLockShortcut: 'Ctrl+Shift+P',
};
const flatNormalized = normalizeSettings(legacyFlat);
assert.equal(flatNormalized.indicatorEnabled, false);
assert.equal(flatNormalized.cursorIndicatorEnabled, false);
assert.equal(flatNormalized.browserFirst, false);
assert.equal(flatNormalized.toolPreset, 'lite');
assert.equal(flatNormalized.desktopTarget, 'quiet');
assert.deepEqual(enabledToolsForSettings(flatNormalized), LITE_TOOL_NAMES);

const nestedNormalized = normalizeConfig(legacyFlat);
assert.equal(nestedNormalized.indicator.enabled, false);
assert.equal(nestedNormalized.indicator.cursorEnabled, false);
assert.equal(nestedNormalized.browser.first, false);
assert.equal(nestedNormalized.tools.preset, 'lite');
assert.equal(nestedNormalized.desktopTarget, 'quiet');
assert.equal(nestedNormalized.control.stopShortcut, 'Ctrl+Alt+K');
assert.equal(nestedNormalized.overlay.progressLockShortcut, 'Ctrl+Shift+P');
assert.deepEqual(nestedToFlatSettings(nestedNormalized), flatNormalized);

// 2. Input boundary enforcement: shortcuts, collision check, opacity/size/idle bounds, tools, domains.
for (const bad of ['Esc', 'Ctrl', 'F25', 'Ctrl+Ctrl+K']) {
  assert.throws(() => normalizeSettings({ stopShortcut: bad }));
  assert.throws(() => normalizeConfig({ control: { stopShortcut: bad } }));
}
assert.throws(
  () => normalizeSettings({ stopShortcut: 'F9', progressLockShortcut: 'F9' }),
  /must differ/,
);
assert.throws(
  () => normalizeConfig({ control: { stopShortcut: 'F9' }, overlay: { progressLockShortcut: 'F9' } }),
  /must differ/,
);
assert.throws(() => normalizeSettings({ progressOverlayOpacity: 19 }));
assert.throws(() => normalizeSettings({ progressOverlayOpacity: 101 }));
assert.throws(() => normalizeSettings({ enabledTools: ['not_a_real_tool'] }));
assert.throws(() => normalizeSettings({ browserSignInSites: ['http://example.com'] }));
assert.throws(() => normalizeConfig({ concurrency: { maxBrowserSessions: 0 } }));
assert.throws(() => normalizeConfig({ concurrency: { maxBrowserSessions: 33 } }));
assert.throws(() => normalizeConfig({ concurrency: { defaultBrowserSession: '../bad' } }));
assert.throws(() => normalizeConfig({ browser: { cdpUrl: 'file:///etc/passwd' } }));

// 3. Stale choices & retired host keys repair cleanly without dropping valid siblings.
const repairedFlat = repairStaleSettings({
  desktopTarget: 'background',
  browserApp: 'old-browser',
  indicatorEnabled: 'yes',
  enabledTools: ['wait', 'deleted_tool'],
  browserSignInSites: ['github.com', '127.0.0.1'],
});
assert.equal(repairedFlat.migrated, true);
assert.equal(repairedFlat.value.desktopTarget, 'quiet');
assert.equal(repairedFlat.repaired.length, 4);
assert.deepEqual(normalizeSettings(repairedFlat.value).enabledTools, ['wait']);
assert.deepEqual(normalizeSettings(repairedFlat.value).browserSignInSites, ['github.com']);

const repairedNested = repairStaleConfig({
  desktopTarget: 'current',
  showChatControls: true,
  compactWindowEnabled: true,
  browserApp: 'legacy',
  browser: { app: 'edge' }, // nested beats flat in same layer
});
assert.equal(repairedNested.migrated, true);
assert.equal(repairedNested.entries['browser.app'], 'edge');
assert.ok(repairedNested.droppedLegacyKeys.includes('showChatControls'));
assert.ok(repairedNested.droppedLegacyKeys.includes('compactWindowEnabled'));

// 4. toolPreset auto resolves to full / lazy / custom identically across flat and nested.
assert.equal(normalizeSettings({ toolPreset: 'auto', mode: 'full' }).toolPreset, 'full');
assert.equal(normalizeSettings({ toolPreset: 'auto', mode: 'lazy' }).toolPreset, 'lazy');
assert.equal(normalizeSettings({ toolPreset: 'auto', enabledTools: ['health'] }).toolPreset, 'custom');
assert.equal(toolSelectionKey(DEFAULT_SETTINGS), toolSelectionKey(normalizeConfig({})));
assert.equal(Object.keys(SETTINGS_SCHEMA).length, 43);
assert.equal(Object.keys(CONFIG_SCHEMA).length, 75);
assert.equal(TOOL_NAMES.length, 28);

console.log(JSON.stringify({
  passed: true,
  pureJsValidation: true,
  legacyFlatNormalized: true,
  staleRepairVerified: true,
  physicalInputSent: false,
}));
