import assert from 'node:assert/strict';
import {
  SETTINGS_SCHEMA,
  DEFAULT_SETTINGS,
  CLIENT_DEFAULT_SETTINGS,
  CONFIG_SCHEMA,
  CONFIG_PATHS,
  CONCURRENCY_ENV_MAP,
  DEFAULT_CONFIG,
  STANDALONE_INDICATOR_DEFAULTS,
} from '../mcp/settings-schema.mjs';
import {
  normalizeConfig,
  normalizeSettings,
  nestedToFlatSettings,
  repairStaleConfig,
  repairStaleSettings,
  TOOL_NAMES,
} from '../mcp/settings.mjs';

assert.deepEqual(normalizeSettings({}).enabledTools, TOOL_NAMES);
assert.equal(DEFAULT_SETTINGS.taskListMode, 'auto');
assert.equal(DEFAULT_SETTINGS.indicatorText, STANDALONE_INDICATOR_DEFAULTS.zh);
assert.equal(CONFIG_PATHS.length, 92);
assert.equal(Object.keys(CONCURRENCY_ENV_MAP).length, 15);
for (const key of ['showChatControls', 'chatDefaultSince', 'compactWindowEnabled', 'communityNote', 'resumeToken']) {
  assert.ok(!Object.hasOwn(SETTINGS_SCHEMA, key));
}
for (const key of ['mode', 'previewToken', 'progressPreviewToken']) {
  assert.ok(!Object.hasOwn(CLIENT_DEFAULT_SETTINGS, key));
}
let boundaryCases = 0;
for (const [key, field] of Object.entries(SETTINGS_SCHEMA)) {
  if (field.type === 'boolean') {
    assert.throws(() => normalizeSettings({ [key]: 'true' }));
    assert.throws(() => normalizeSettings({ [key]: null }));
    assert.equal(normalizeSettings({ [key]: undefined })[key], DEFAULT_SETTINGS[key]);
    boundaryCases += 3;
  }
  if (field.type === 'integer') {
    for (const value of [field.min, field.max]) {
      assert.equal(normalizeSettings({ [key]: value })[key], value);
      boundaryCases++;
    }
    for (const value of [field.min - 1, field.max + 1, field.min + 0.5]) {
      assert.throws(() => normalizeSettings({ [key]: value }));
      boundaryCases++;
    }
  }
}

// Validate extended nested CONFIG_SCHEMA boundaries too.
let configBoundaryCases = 0;
for (const [dotPath, field] of Object.entries(CONFIG_SCHEMA)) {
  const buildPatch = val => {
    const parts = dotPath.split('.');
    let cur = val;
    for (let i = parts.length - 1; i >= 0; i--) cur = { [parts[i]]: cur };
    return cur;
  };
  if (field.type === 'integer') {
    assert.ok(normalizeConfig(buildPatch(field.min)));
    assert.ok(normalizeConfig(buildPatch(field.max)));
    assert.throws(() => normalizeConfig(buildPatch(field.min - 1)));
    assert.throws(() => normalizeConfig(buildPatch(field.max + 1)));
    configBoundaryCases += 4;
  } else if (field.type === 'enum') {
    assert.throws(() => normalizeConfig(buildPatch('__invalid_choice__')));
    configBoundaryCases++;
  }
}

const stale = repairStaleSettings({ browserApp: 'retired', browserVisible: 'yes', enabledTools: ['health', 'unknown'] });
assert.equal(stale.repaired.length, 3);
assert.equal(normalizeSettings(stale.value).browserApp, 'default');
assert.deepEqual(normalizeSettings(stale.value).enabledTools, ['health']);

const staleCfg = repairStaleConfig({ desktopTarget: 'current', browser: { app: 'retired' }, policy: { mode: 'invalid' } });
assert.equal(staleCfg.migrated, true);
assert.equal(staleCfg.entries.desktopTarget, 'quiet');
assert.equal(staleCfg.repaired.length, 2);

const roundTrip = nestedToFlatSettings(DEFAULT_CONFIG);
assert.equal(roundTrip.browserApp, DEFAULT_SETTINGS.browserApp);
assert.equal(roundTrip.indicatorText, DEFAULT_SETTINGS.indicatorText);

console.log(JSON.stringify({
  passed: true,
  settings: Object.keys(SETTINGS_SCHEMA).length,
  configPaths: CONFIG_PATHS.length,
  concurrencyEnvs: Object.keys(CONCURRENCY_ENV_MAP).length,
  boundaryCases,
  configBoundaryCases,
}));
