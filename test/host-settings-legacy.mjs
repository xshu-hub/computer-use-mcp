// Read legacy flat fields from an explicit source,
// verify sanitization, flat->nested mapping, repair notices, and migration.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectLegacyDataRoots } from '../mcp/data-paths.mjs';
import { loadStartup, migrateLegacyData } from '../mcp/config.mjs';
import { enabledToolsForSettings, STANDALONE_INDICATOR_DEFAULTS } from '../mcp/settings.mjs';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-legacy-settings-host-'));
try {
  const legacyRoot = path.join(scratch, 'previous-data');
  const targetRoot = path.join(scratch, 'standalone');
  mkdirSync(legacyRoot, { recursive: true });

  // Populate legacy settings file containing flat keys, retired host keys, and stale values.
  writeFileSync(path.join(legacyRoot, 'settings.json'), JSON.stringify({
    indicatorEnabled: false,
    browserFirst: false,
    desktopTarget: 'current',
    toolPreset: 'custom',
    enabledTools: ['wait', 'removed_legacy_tool'],
    browserSignInSites: ['github.com', 'http://plain.example'],
    showChatControls: true,
    chatDefaultSince: 12345,
    compactWindowEnabled: true,
    communityNote: 'link',
    resumeToken: 7,
    indicatorText: STANDALONE_INDICATOR_DEFAULTS.en,
  }), 'utf8');

  const env = { WCU_DATA_DIR: targetRoot, WCU_LEGACY_DATA_DIR: legacyRoot };
  const roots = detectLegacyDataRoots(env);
  assert.deepEqual(roots, [{ source: 'WCU_LEGACY_DATA_DIR', path: legacyRoot, exists: true }]);
  const migrated = migrateLegacyData({ env });
  assert.equal(migrated.ok, true);
  assert.ok(migrated.migrated.includes('config.json'));
  assert.ok(migrated.configNotices.some(n => n.includes('Repaired migrated settings')));
  assert.ok(migrated.configNotices.some(n => n.includes('Dropped retired settings')));

  const saved = JSON.parse(readFileSync(path.join(targetRoot, 'config.json'), 'utf8'));
  assert.equal(saved.indicator.enabled, false);
  assert.equal(saved.browser.first, false);
  assert.equal(saved.desktopTarget, 'quiet');
  assert.equal(saved.tools.preset, 'custom');
  assert.deepEqual(saved.tools.enabledTools, ['wait']);
  assert.deepEqual(saved.browser.signInSites, ['github.com']);
  assert.equal(saved.indicator.text, STANDALONE_INDICATOR_DEFAULTS.zh);

  // Loading standalone startup from the migrated data root honors every mapped setting.
  const startup = loadStartup({ argv: [], env: { WCU_DATA_DIR: targetRoot } });
  assert.equal(startup.hasConfigFile, true);
  assert.equal(startup.workMode, 'quiet');
  assert.deepEqual(enabledToolsForSettings(startup.config), ['wait']);
  assert.equal(startup.settings.indicatorEnabled, false);
  assert.equal(startup.settings.browserFirst, false);

  // Also test direct loading of a legacy flat config file via --config.
  const directLegacy = loadStartup({
    argv: ['--config', path.join(legacyRoot, 'settings.json')],
    env: { WCU_DATA_DIR: path.join(scratch, 'other') },
  });
  assert.equal(directLegacy.config.desktopTarget, 'quiet');
  assert.deepEqual(directLegacy.config.tools.enabledTools, ['wait']);
  assert.ok(directLegacy.configNotices.length > 0);

  console.log(JSON.stringify({
    passed: true,
    legacyRootDetected: true,
    migratedAndRepaired: true,
    retiredKeysDropped: true,
    physicalInputSent: false,
  }));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
