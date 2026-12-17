// Standalone W1 settings / localization / loopback UI contract test.
// Check schema alignment, bilingual UI strings and the loopback management server.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SETTINGS,
  flatToNestedConfig,
  nestedToFlatSettings,
  normalizeSettings,
} from '../mcp/settings.mjs';
import {
  CONFIG_PATHS,
  CONFIG_SCHEMA,
  DEFAULT_CONFIG,
  SETTINGS_SCHEMA,
} from '../mcp/settings-schema.mjs';
import { createLocalUiServer, createManagementService } from '../mcp/cli.mjs';
import { buildUiSchemaDescriptor, createLocalUiServer as createWizardServer, loadUiStrings } from '../mcp/management-ui.mjs';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

// 1. Flat SETTINGS_SCHEMA <-> nested CONFIG_SCHEMA alignment.
assert.ok(CONFIG_PATHS.length >= 80, `Expected full nested schema, got ${CONFIG_PATHS.length}`);
const roundTripped = nestedToFlatSettings(flatToNestedConfig(DEFAULT_SETTINGS));
for (const key of Object.keys(SETTINGS_SCHEMA)) {
  assert.ok(Object.hasOwn(DEFAULT_SETTINGS, key), `DEFAULT_SETTINGS missing ${key}`);
  if (key === 'toolPreset') {
    assert.equal(DEFAULT_SETTINGS.toolPreset, 'auto');
    assert.equal(roundTripped.toolPreset, 'full', 'legacy flat auto maps to canonical full');
    continue;
  }
  assert.deepEqual(roundTripped[key], DEFAULT_SETTINGS[key], `Flat<->nested mismatch for ${key}`);
}
assert.deepEqual(normalizeSettings({}), { ...DEFAULT_SETTINGS, toolPreset: 'full' });
assert.ok(CONFIG_SCHEMA['concurrency.maxBrowserSessions']);
assert.ok(CONFIG_SCHEMA['concurrency.desktopMaxWaiters']);
assert.ok(CONFIG_SCHEMA['concurrency.brokerMode']);

// 2. Localization files client/strings/{en,zh}.json validity & key/placeholder parity.
const en = JSON.parse(readFileSync(path.join(repoRoot, 'client', 'strings', 'en.json'), 'utf8'));
const zh = JSON.parse(readFileSync(path.join(repoRoot, 'client', 'strings', 'zh.json'), 'utf8'));
const enKeys = Object.keys(en).sort();
const zhKeys = Object.keys(zh).sort();
assert.deepEqual(enKeys, zhKeys, 'en.json and zh.json must have identical keys');
const placeholders = text => [...String(text).matchAll(/\{[a-zA-Z0-9_]+\}/g)].map(m => m[0]).sort();
for (const key of enKeys) {
  assert.equal(typeof en[key], 'string', `en.${key} must be string`);
  assert.equal(typeof zh[key], 'string', `zh.${key} must be string`);
  assert.deepEqual(placeholders(en[key]), placeholders(zh[key]), `Placeholder mismatch on ${key}`);
}

for (const [locale, strings] of [['zh-CN', zh], ['en', en]]) {
  const dictionary = loadUiStrings(locale);
  assert.ok(Object.isFrozen(dictionary));
  assert.equal(loadUiStrings(locale.slice(0, 2)), dictionary);
  assert.deepEqual(dictionary, strings);
  const schema = buildUiSchemaDescriptor(locale);
  for (const field of schema.fields.filter(field => field.type === 'enum')) {
    const labels = field.values.map(value => field.valueLabels[value]);
    assert.equal(new Set(labels).size, field.values.length, field.path + ' needs distinct option labels');
    for (const label of labels) {
      assert.ok(label?.trim(), field.path + ' has an empty label');
      if (locale === 'zh-CN') assert.match(label, /\p{Script=Han}/u, field.path + ' needs a Chinese label');
    }
  }
  const titles = schema.sections.map(section => section.title);
  assert.equal(new Set(titles).size, titles.length, 'Settings navigation should distinguish each section');
  assert.equal(schema.sections.find(s => s.id === 'concurrency').title, strings.sectionConcurrency);
  for (const [path, key] of [
    ['browser.signInIsolation', 'signInIsolationHelp'],
    ['concurrency.defaultBrowserSession', 'browserSessionHelp'],
    ['concurrency.maxTabsPerSession', 'sessionTabsHelp'],
    ['concurrency.maxConcurrentScreenshots', 'screenshotLimitHelp'],
    ['concurrency.desktopContentionMode', 'desktopQueueHelp'],
  ]) {
    assert.ok(strings[key], path + ' needs localized help');
    assert.equal(schema.fields.find(field => field.path === path).help, strings[key]);
  }
}

// 3. Loopback management UI HTML & API security contract.
const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-client-contract-'));
try {
  const env = { ...process.env, WCU_DATA_DIR: path.join(scratch, 'data') };
  const service = createManagementService({ env });
  const ui = await createLocalUiServer({ service, locale: 'zh-CN' });
  try {
    const htmlRes = await fetch(ui.url + '/');
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
    assert.match(htmlRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    const landing = await htmlRes.text();
    assert.ok(!landing.includes(ui.sessionToken), 'The initial page contains no private session state');
    const localized = await fetch(ui.url + '/ui/session', {
      method: 'POST',
      headers: { 'x-wcu-request': '1', 'x-wcu-session': new URL(ui.launchUrl).hash.slice(1) },
    });
    assert.equal(localized.status, 200);
    const html = await localized.text();
    assert.ok(html.includes(zh.title), 'Renders localized zh title after opening the management URL');
    assert.ok(html.includes(ui.sessionToken), 'The localized UI uses its own session');

    // Missing session token rejected
    const noTok = await fetch(ui.url + '/api/config', { headers: { 'x-wcu-request': '1' } });
    assert.equal(noTok.status, 403);

    // Valid headers succeed
    const okRes = await fetch(ui.url + '/api/config', {
      headers: { 'x-wcu-request': '1', 'x-wcu-session': ui.sessionToken },
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.config.desktopTarget, 'direct');
    assert.equal(DEFAULT_CONFIG.desktopTarget, 'quiet');
  } finally {
    await ui.close();
  }

  for (const [locale, strings] of [['zh-CN', zh], ['en', en]]) {
    let diagnostics = { lastHandshakeError: { reason: 'policy_unsupported' } };
    const wizard = await createWizardServer({
      locale, env, managementService: {
        principal: 'local-user:fixture',
        async invoke({ command }) {
          if (command === 'config.show') return { config: DEFAULT_CONFIG };
          assert.equal(command, 'browser.extension');
          return { ok: true, diagnostics };
        },
      },
    });
    try {
      const getStatus = async (route = '/api/browser/extension', action) => {
        const headers = { 'x-wcu-request': '1', 'x-wcu-session': wizard.sessionToken };
        const reply = await fetch(wizard.url + route, action ? {
          method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ action }),
        } : { headers });
        assert.equal(reply.status, 200);
        return reply.json();
      };
      assert.equal((await getStatus()).guidance, strings.extensionNeedsUpdate);
      assert.equal((await getStatus('/api/browser/extension', 'status')).guidance, strings.extensionNeedsUpdate);
      assert.equal((await getStatus('/api/wizards/extension')).status.guidance, strings.extensionNeedsUpdate);
      diagnostics.connectedBrowsers = [{ app: 'edge' }];
      assert.equal((await getStatus()).guidance, undefined, 'A successful reconnect clears stale guidance');
      assert.equal((await getStatus()).connectionLabel, strings.extensionConnected.replace('{browser}', 'Edge'));
      diagnostics.connectedBrowsers[0].updatePending = true;
      assert.equal((await getStatus()).guidance, strings.extensionUpdatePending.replace('{browser}', 'Edge'));
      diagnostics = { hostStatus: { state: 'waiting', reason: 'waiting_for_server' } };
      assert.equal((await getStatus()).guidance, strings.extensionNeedsServer);
      diagnostics = { connectionState: 'disconnected', connectedBrowsers: [], lastHostEventByBrowser: { chrome: { state: 'connected' } } };
      assert.equal((await getStatus()).guidance, strings.extensionDisconnected);
    } finally { await wizard.close(); }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(JSON.stringify({
  passed: true,
  schemaPaths: CONFIG_PATHS.length,
  flatKeys: Object.keys(SETTINGS_SCHEMA).length,
  stringKeys: enKeys.length,
  loopbackUiContract: true,
}));
