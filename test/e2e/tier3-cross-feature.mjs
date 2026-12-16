import { assertStandaloneSessionIsolation, withManagementUi } from './helpers.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  REPO_ROOT,
  parseToolJson,
  toolErrorText,
  withFakeUiaSession,
} from './helpers.mjs';

const settingsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/settings.mjs')).href);

const PFX = 'windows_computer_use_';

export const tier3Tests = [
  {
    id: 'T3-03',
    tier: 3,
    feature: 'F5',
    features: ['F5', 'F6', 'F8'],
    issues: ['104'],
    name: 'browserOnly (computerUseEnabled=false, browserEnabled=true) + lazy preset omits desktop tools even after enable ["*"]',
    async run() {
      await withFakeUiaSession({
        WCU_TOOL_MODE: 'lazy',
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client, fake, init }) => {
        assert.deepEqual((await client.request('tools/list')).tools.map(t => t.name), [`${PFX}tools`]);
        assert.doesNotMatch(init.instructions || '', /Excel:/);
        parseToolJson(await client.call(`${PFX}tools`, { operation: 'enable', names: ['*'] }));
        const unlocked = (await client.request('tools/list')).tools.map(t => t.name);
        assert.equal(unlocked.includes(`${PFX}launch_app`), false);
        assert.equal(unlocked.includes(`${PFX}ocr`), false);
        assert.equal(unlocked.includes(`${PFX}set_value`), true);
        assert.equal(await fake.spawnCount(), 0);
      });
    },
  },
  {
    id: 'T3-04',
    tier: 3,
    feature: 'F7',
    features: ['F5', 'F7'],
    issues: ['104'],
    name: 'Browser-only connections keep isolated session overrides',
    async run() {
      await assertStandaloneSessionIsolation({ browserOnly: true });
    },
  },
  {
    id: 'T3-05',
    tier: 3,
    feature: 'F1',
    features: ['F1', 'F5', 'F6'],
    issues: ['104'],
    name: 'desktopOnly (browserEnabled=false) preserves quiet vs fast workMode while rejecting browser calls',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '1',
        WCU_BROWSER_ENABLED: '0',
        WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet', browserEnabled: false }),
      }, async ({ client, fake }) => {
        const health = parseToolJson(await client.call(`${PFX}health`, {}));
        assert.equal(health.workMode, 'quiet');
        await fake.clearLog();
        const click = await client.call(`${PFX}click`, { x: 10, y: 10 });
        assert.notEqual(click.isError, true, toolErrorText(click));
        const reqs = await fake.readRequests();
        assert.deepEqual(reqs.map(r => r.action), ['input_state', 'click']);
        assert.equal(reqs[1].args._wcuLowDisruption, true);
        const browserCall = await client.call(`${PFX}set_value`, { elementId: 'new-tab', value: 'http://127.0.0.1:1/' });
        assert.equal(browserCall.isError, true);
        assert.match(toolErrorText(browserCall), /WCU_BROWSER_DISABLED/);
      });
    },
  },
  {
    id: 'T3-08',
    tier: 3,
    feature: 'F6',
    features: ['F5', 'F6'],
    issues: ['104'],
    name: 'Loopback management updates computerUseEnabled through the standalone configuration API',
    async run() {
      await withManagementUi(async ({ ui, service, jsonHeaders }) => {
        const response = await fetch(new URL('/api/config', ui.url), { method: 'POST', headers: jsonHeaders,
          body: JSON.stringify({ op: 'set', path: 'computerUseEnabled', value: false }) });
        assert.equal(response.status, 200, await response.text());
        assert.equal(service.configGet('computerUseEnabled').value, false);
      });
    },
  },
  {
    id: 'T3-09',
    tier: 3,
    feature: 'F6',
    features: ['F1', 'F6'],
    issues: ['104'],
    name: 'browserFirst and personal browser attachment preserve local Firefox',
    async run() {
      const { normalizeSettings } = settingsMod;
      const ff = normalizeSettings({ desktopTarget: 'quiet', browserEnabled: true, browserApp: 'firefox', browserFirst: true, browserAttachUser: true });
      assert.equal(ff.browserAttachUser, true);
    },
  },
  {
    id: 'T3-10',
    tier: 3,
    feature: 'F7',
    features: ['F7', 'F8'],
    issues: ['104'],
    name: 'Lazy tool enable respects the connection component ceiling',
    async run() {
      await assertStandaloneSessionIsolation({ lazy: true });
    },
  },
  {
    id: 'T3-12',
    tier: 3,
    feature: 'F7',
    features: ['F7', 'F8'],
    issues: ['104'],
    name: 'Toggling one stdio session leaves sibling tools available',
    async run() {
      await assertStandaloneSessionIsolation({ toggleBack: true });
    },
  },
];
