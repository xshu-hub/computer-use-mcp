// Exercise all persisted aliases through the standalone config editor and loader.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadStartup, setConfigValue } from '../mcp/config.mjs';
import { FLAT_TO_NESTED_PATH, SETTINGS_SCHEMA } from '../mcp/settings-schema.mjs';
import { getConfigByPath, normalizeSettings } from '../mcp/settings.mjs';

function casesFor(key, field) {
  switch (field.type) {
    case 'boolean': return [[true, false], ['unsupported']];
    case 'enum': return [field.values, ['unsupported']];
    case 'integer': return [[field.min, field.default, field.max], [field.min - 1, field.max + 1, 1.5]];
    case 'text': return [
      [key === 'indicatorText' ? 'Audit banner' : 'C:\\Tools\\custom.exe', field.default],
      ['a\nb', 'x'.repeat(field.maxLength + 1), ...(field.allowEmpty ? [] : [''])],
    ];
    case 'shortcut': return [['Ctrl+Alt+K', ''], ['Esc', 'Ctrl+Ctrl+K', 'F25']];
    case 'domains': return [[['github.com', 'docs.notion.so'], []], [['duckdns.org'], ['http://example.com']]];
    case 'tools': return [[['health', 'tools'], [], field.default], [['unknown-tool']]];
    default: throw new Error('Missing settings test cases for ' + key);
  }
}

export async function runSettingsMatrix({ root } = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wcu-settings-matrix-'));
  const configFile = path.join(dataDir, 'config.json');
  const results = [];
  try {
    const persistent = Object.keys(SETTINGS_SCHEMA).filter(key => !SETTINGS_SCHEMA[key].command);
    assert.deepEqual(Object.keys(FLAT_TO_NESTED_PATH).sort(), persistent.slice().sort());
    for (const key of persistent) {
      const canonical = FLAT_TO_NESTED_PATH[key];
      const [valid, invalid] = casesFor(key, SETTINGS_SCHEMA[key]);
      // Each setting starts from defaults so preset and shortcut interactions
      // cannot hide an incorrect standalone mapping.
      rmSync(configFile, { force: true });
      for (const value of valid) {
        const expected = normalizeSettings({ [key]: value })[key];
        const updated = setConfigValue(configFile, key, value);
        assert.equal(updated.path, canonical);
        assert.deepEqual(updated.value, expected, key);
        const saved = JSON.parse(readFileSync(configFile, 'utf8'));
        assert.deepEqual(getConfigByPath(saved, canonical), expected, canonical);
        const startup = loadStartup({ argv: [], env: { WCU_DATA_DIR: dataDir } });
        assert.deepEqual(startup.settings[key], expected, key);
        results.push({ key, value, status: 'pass' });
      }
      const previous = readFileSync(configFile, 'utf8');
      for (const value of invalid) {
        assert.throws(() => setConfigValue(configFile, key, value), 'Expected invalid ' + key);
        assert.equal(readFileSync(configFile, 'utf8'), previous, 'Invalid update changed ' + canonical);
        results.push({ key, value, invalid: true, status: 'pass' });
      }
    }
    for (const key of ['previewToken', 'progressPreviewToken', 'unknownField']) {
      assert.throws(() => setConfigValue(configFile, key, 1), /Unknown config key/);
    }
    const summary = { passed: true, keys: persistent.length, cases: results.length };
    if (root) writeFileSync(path.join(root, 'settings-matrix.json'), JSON.stringify({ ...summary, results }, null, 2));
    return summary;
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await runSettingsMatrix()));
}
