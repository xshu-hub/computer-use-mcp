import { stdioLaunchConfig } from '../../mcp/stdio-config.mjs';
import { assertStandaloneSessionIsolation, withStandaloneSession, withManagementUi } from './helpers.mjs';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  REPO_ROOT,
  parseToolJson,
  toolErrorText,
  withFakeUiaSession,
} from './helpers.mjs';

const settingsSchemaMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/settings-schema.mjs')).href);
const settingsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/settings.mjs')).href);
const diagnosticsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/diagnostics.mjs')).href);

const PFX = 'windows_computer_use_';

export const tier1Tests = [
  // =========================================================================
  // F1: desktopTarget (quiet / fast) & Work Mode Selection (5 tests)
  // =========================================================================
  {
    id: 'T1-F1-01',
    tier: 1,
    feature: 'F1',
    issues: [],
    name: 'SETTINGS_SCHEMA default desktopTarget is quiet and legacy targets migrate cleanly',
    async run() {
      const { DEFAULT_SETTINGS } = settingsSchemaMod;
      const { normalizeSettings, repairStaleSettings } = settingsMod;
      assert.equal(DEFAULT_SETTINGS.desktopTarget, 'quiet');
      assert.equal(normalizeSettings({}).desktopTarget, 'quiet');
      assert.equal(normalizeSettings({ desktopTarget: 'current' }).desktopTarget, 'quiet');
      assert.equal(normalizeSettings({ desktopTarget: 'background' }).desktopTarget, 'quiet');
      assert.deepEqual(repairStaleSettings({ desktopTarget: 'current' }), {
        value: { desktopTarget: 'quiet' },
        repaired: [],
        migrated: true,
      });
      assert.equal(repairStaleSettings({ desktopTarget: 'fast' }).migrated, false);
    },
  },
  {
    id: 'T1-F1-02',
    tier: 1,
    feature: 'F1',
    issues: [],
    name: 'toolSelectionKey shares server across quiet/fast',
    async run() {
      const { normalizeSettings, toolSelectionKey } = settingsMod;
      assert.equal(toolSelectionKey({ desktopTarget: 'quiet' }), toolSelectionKey({ desktopTarget: 'fast' }));
      assert.equal(normalizeSettings({ desktopTarget: 'fast', browserAttachUser: true }).browserAttachUser, true);
    },
  },
  {
    id: 'T1-F1-03',
    tier: 1,
    feature: 'F1',
    issues: [],
    name: 'MCP stdio quiet work mode checks input_state and marks _wcuLowDisruption on pointer click',
    async run() {
      await withFakeUiaSession({ WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }) }, async ({ client, fake }) => {
        const health = parseToolJson(await client.call(`${PFX}health`, {}));
        assert.equal(health.workMode, 'quiet');
        await fake.clearLog();
        const click = await client.call(`${PFX}click`, { x: 10, y: 12, activate: true });
        assert.notEqual(click.isError, true, toolErrorText(click));
        const invoke = await client.call(`${PFX}invoke`, { elementId: 'uia:rt:1.2.3' });
        assert.notEqual(invoke.isError, true, toolErrorText(invoke));
        const reqs = await fake.readRequests();
        assert.deepEqual(reqs.map(r => r.action), ['input_state', 'click', 'invoke']);
        assert.equal(reqs[1].args.activate, false);
        assert.equal(reqs[1].args._wcuLowDisruption, true);
        assert.equal(reqs[2].args._wcuLowDisruption, true);
      });
    },
  },
  {
    id: 'T1-F1-04',
    tier: 1,
    feature: 'F1',
    issues: [],
    name: 'MCP stdio fast work mode keeps target foregrounded on input without input_state pre-check',
    async run() {
      await withFakeUiaSession({ WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'fast' }) }, async ({ client, fake }) => {
        const health = parseToolJson(await client.call(`${PFX}health`, {}));
        assert.equal(health.workMode, 'fast');
        await fake.clearLog();
        await client.call(`${PFX}click`, { x: 8, y: 8 });
        await client.call(`${PFX}find`, { query: 'OK', nativeWindowHandle: 100, ocrFallback: false });
        const reqs = await fake.readRequests();
        assert.deepEqual(reqs.map(r => r.action), ['click', 'find']);
        assert.equal(reqs[0].args.activate, true);
        assert.equal(reqs[1].args.activate, false);
        assert.ok(reqs.every(r => r.args._wcuLowDisruption === undefined));
      });
    },
  },
  {
    id: 'T1-F1-05',
    tier: 1,
    feature: 'F1',
    issues: [],
    name: 'Standalone MCP stdio without WCU_SETTINGS_JSON runs in direct workMode',
    async run() {
      await withFakeUiaSession({}, async ({ client, fake }) => {
        const health = parseToolJson(await client.call(`${PFX}health`, {}));
        assert.equal(health.workMode, 'direct');
        await fake.clearLog();
        await client.call(`${PFX}click`, { x: 5, y: 5, activate: true });
        await client.call(`${PFX}click`, { x: 5, y: 5 });
        const reqs = await fake.readRequests();
        assert.deepEqual(reqs.map(r => r.action), ['click', 'click']);
        assert.equal(reqs[0].args.activate, true);
        assert.equal(reqs[1].args.activate, false);
      });
    },
  },

  {
    id: 'T1-F5-01',
    tier: 1,
    feature: 'F5',
    issues: ['104'],
    name: 'SETTINGS_SCHEMA includes computerUseEnabled and browserEnabled defaulting true and affects toolSelectionKey',
    async run() {
      const { DEFAULT_SETTINGS, SETTINGS_SCHEMA } = settingsSchemaMod;
      const { toolSelectionKey } = settingsMod;
      assert.equal(SETTINGS_SCHEMA.computerUseEnabled?.type, 'boolean');
      assert.equal(SETTINGS_SCHEMA.browserEnabled?.type, 'boolean');
      assert.equal(DEFAULT_SETTINGS.computerUseEnabled, true);
      assert.equal(DEFAULT_SETTINGS.browserEnabled, true);
      assert.notEqual(
        toolSelectionKey({ computerUseEnabled: true, browserEnabled: true }),
        toolSelectionKey({ computerUseEnabled: false, browserEnabled: true }),
      );
      assert.notEqual(
        toolSelectionKey({ computerUseEnabled: true, browserEnabled: true }),
        toolSelectionKey({ computerUseEnabled: true, browserEnabled: false }),
      );
    },
  },
  {
    id: 'T1-F5-02',
    tier: 1,
    feature: 'F5',
    issues: ['104'],
    name: 'MCP stdio with (computerUseEnabled=true, browserEnabled=true) exposes all 26 tools and both instruction blocks',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '1',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client, init }) => {
        const listed = (await client.request('tools/list')).tools;
        assert.equal(listed.length, 26);
        assert.ok(listed.some(t => t.name === `${PFX}launch_app`));
        assert.ok(listed.some(t => t.name === `${PFX}ocr`));
        const setVal = listed.find(t => t.name === `${PFX}set_value`);
        assert.ok(setVal.inputSchema.properties.browserTab);
        assert.match(init.instructions, /browser/i);
      });
    },
  },
  {
    id: 'T1-F5-03',
    tier: 1,
    feature: 'F5',
    issues: ['104'],
    name: 'MCP stdio with (computerUseEnabled=false, browserEnabled=true) hides desktop-only tools and desktop instructions',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client, init }) => {
        const listed = (await client.request('tools/list')).tools;
        const names = listed.map(t => t.name);
        assert.equal(names.includes(`${PFX}launch_app`), false, 'launch_app must be hidden when computerUseEnabled=false');
        assert.equal(names.includes(`${PFX}ocr`), false, 'ocr must be hidden when computerUseEnabled=false');
        assert.equal(names.includes(`${PFX}move_window`), false, 'move_window must be hidden when computerUseEnabled=false');
        assert.equal(names.includes(`${PFX}tools`), true);
        assert.equal(names.includes(`${PFX}set_value`), true);
        const setVal = listed.find(t => t.name === `${PFX}set_value`);
        assert.ok(setVal.inputSchema.properties.browserTab, 'browserTab must remain in browser-only mode');
        assert.equal(setVal.inputSchema.properties.nativeWindowHandle, undefined, 'desktop-only params must be pruned');
        assert.doesNotMatch(init.instructions || '', /Excel:/, 'desktopInstructions must be omitted');
      });
    },
  },
  {
    id: 'T1-F5-04',
    tier: 1,
    feature: 'F5',
    issues: ['104'],
    name: 'MCP stdio with (computerUseEnabled=true, browserEnabled=false) omits browserTab schema param and browser instructions',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '1',
        WCU_BROWSER_ENABLED: '0',
      }, async ({ client, init }) => {
        const listed = (await client.request('tools/list')).tools;
        const setVal = listed.find(t => t.name === `${PFX}set_value`);
        assert.ok(setVal, 'set_value must remain for desktop UIA');
        assert.equal(setVal.inputSchema.properties.browserTab, undefined, 'browserTab param must be omitted when browserEnabled=false');
        assert.ok(listed.some(t => t.name === `${PFX}launch_app`));
        assert.doesNotMatch(init.instructions || '', /Browser-first policy|browserTab/i, 'browserRoutingInstructions must be omitted');
      });
    },
  },
  {
    id: 'T1-F5-05',
    tier: 1,
    feature: 'F5',
    issues: ['104'],
    name: 'MCP stdio with (computerUseEnabled=false, browserEnabled=false) exposes 0 action tools and omits instructions',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '0',
      }, async ({ client, init }) => {
        const listed = (await client.request('tools/list')).tools;
        const actionTools = listed.filter(t => t.name !== `${PFX}tools`);
        assert.equal(actionTools.length, 0, `Expected 0 action tools, got: ${actionTools.map(t => t.name)}`);
        assert.equal(Object.hasOwn(init, 'instructions'), false, 'No instructions should be advertised when both lanes are off');
      });
    },
  },
  {
    id: 'T1-F5-06',
    tier: 1,
    feature: 'F5',
    issues: ['104'],
    name: 'stdioLaunchConfig propagates WCU_COMPUTER_USE_ENABLED and WCU_BROWSER_ENABLED flags',
    async run() {
      const b1 = stdioLaunchConfig({ computerUseEnabled: false, browserEnabled: true });
      assert.equal(b1.env.WCU_COMPUTER_USE_ENABLED, '0');
      assert.equal(b1.env.WCU_BROWSER_ENABLED, '1');
      const b2 = stdioLaunchConfig({ computerUseEnabled: true, browserEnabled: false });
      assert.equal(b2.env.WCU_COMPUTER_USE_ENABLED, '1');
      assert.equal(b2.env.WCU_BROWSER_ENABLED, '0');
    },
  },

  // =========================================================================
  // F6: Browser Lane & Settings UI Decoupling (5 tests)
  // =========================================================================
  {
    id: 'T1-F6-01',
    tier: 1,
    feature: 'F6',
    issues: ['104'],
    name: 'Browser-only mode (computerUseEnabled=false) spawns 0 PowerShell helpers across initialize, tools/list, health, list_windows',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client, fake }) => {
        await client.request('tools/list');
        const health = parseToolJson(await client.call(`${PFX}health`, {}));
        assert.equal(health.ok, true);
        const list = parseToolJson(await client.call(`${PFX}list_windows`, {}));
        assert.deepEqual(list.windows, []);
        assert.equal(await fake.spawnCount(), 0, 'Browser-only mode must spawn 0 PowerShell processes');
      });
    },
  },
  {
    id: 'T1-F6-02',
    tier: 1,
    feature: 'F6',
    issues: ['104'],
    name: 'Desktop-only mode (browserEnabled=false) keeps browserLane disabled in health/list_windows',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '1',
        WCU_BROWSER_ENABLED: '0',
        WCU_BROWSER_LANE: undefined,
      }, async ({ client }) => {
        const health = parseToolJson(await client.call(`${PFX}health`, {}));
        assert.equal(health.browserEnabled, false);
        const list = parseToolJson(await client.call(`${PFX}list_windows`, {}));
        assert.ok(!list.browserLane || list.browserLane.enabled === false || list.browserLane.agent?.state === 'disabled',
          'list_windows must not start or advertise active browserLane when browserEnabled=false');
      });
    },
  },
  {
    id: 'T1-F6-03',
    tier: 1,
    feature: 'F6',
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
    id: 'T1-F6-04',
    tier: 1,
    feature: 'F6',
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
    id: 'T1-F6-05',
    tier: 1,
    feature: 'F6',
    issues: ['104'],
    name: 'Loopback management updates browser.enabled through the standalone configuration API',
    async run() {
      await withManagementUi(async ({ ui, service, jsonHeaders }) => {
        const response = await fetch(new URL('/api/config', ui.url), { method: 'POST', headers: jsonHeaders,
          body: JSON.stringify({ op: 'set', path: 'browser.enabled', value: false }) });
        assert.equal(response.status, 200, await response.text());
        assert.equal(service.configGet('browser.enabled').value, false);
      });
    },
  },
  {
    id: 'T1-F7-02',
    tier: 1,
    feature: 'F7',
    issues: ['104'],
    name: 'Standalone control reports configured session defaults',
    async run() {
      await assertStandaloneSessionIsolation({  });
    },
  },
  {
    id: 'T1-F7-03',
    tier: 1,
    feature: 'F7',
    issues: ['104'],
    name: 'Local control changes the live tool catalogue without restarting stdio',
    async run() {
      await assertStandaloneSessionIsolation({ toggleBack: true });
    },
  },
  {
    id: 'T1-F7-04',
    tier: 1,
    feature: 'F7',
    issues: ['104'],
    name: 'A disabled MCP connection hides its tools and leaves a sibling connection enabled',
    async run() {
      await assertStandaloneSessionIsolation({  });
    },
  },
  {
    id: 'T1-F7-05',
    tier: 1,
    feature: 'F7',
    issues: ['104'],
    name: 'Authenticated local control restores tools for an active connection',
    async run() {
      await assertStandaloneSessionIsolation({ toggleBack: true });
    },
  },
  {
    id: 'T1-F8-01',
    tier: 1,
    feature: 'F8',
    issues: [],
    name: 'MCP stdio lifecycle supports initialize, ping, tools/list, resources/list, and resources/read',
    async run() {
      await withFakeUiaSession({}, async ({ client, init }) => {
        assert.equal(init.serverInfo.name, 'computer-use-mcp');
        assert.deepEqual(await client.request('ping'), {});
        const resources = await client.request('resources/list');
        assert.ok(Array.isArray(resources.resources) && resources.resources.length > 0);
        const firstUri = resources.resources[0].uri;
        assert.match(firstUri, /^computer-use-mcp:\/\/wiki\//);
        const content = await client.request('resources/read', { uri: firstUri });
        assert.ok(content.contents[0].text.length > 20);
      });
    },
  },
  {
    id: 'T1-F8-02',
    tier: 1,
    feature: 'F8',
    issues: [],
    name: 'Tool presets (full=26, lite=12, lazy=1, custom) and windows_computer_use_tools enable/disable/reset work with list_changed',
    async run() {
      await withFakeUiaSession({ WCU_TOOL_MODE: 'lazy' }, async ({ client }) => {
        const initTools = (await client.request('tools/list')).tools;
        assert.deepEqual(initTools.map(t => t.name), [`${PFX}tools`]);
        const listRes = parseToolJson(await client.call(`${PFX}tools`, { operation: 'list' }));
        assert.equal(listRes.mode, 'lazy');
        assert.equal(listRes.tools.length, 25);

        const desc = parseToolJson(await client.call(`${PFX}tools`, { operation: 'describe', names: ['wait'] }));
        assert.equal(desc.name, `${PFX}wait`);

        const notifBefore = client.notifications.length;
        parseToolJson(await client.call(`${PFX}tools`, { operation: 'enable', names: ['*'] }));
        assert.equal((await client.request('tools/list')).tools.length, 26);
        assert.equal(client.notifications.length, notifBefore + 1);
        assert.equal(client.notifications.at(-1).method, 'notifications/tools/list_changed');

        parseToolJson(await client.call(`${PFX}tools`, { operation: 'disable', names: ['*'] }));
        assert.deepEqual((await client.request('tools/list')).tools.map(t => t.name), [`${PFX}tools`]);

        parseToolJson(await client.call(`${PFX}tools`, { operation: 'enable', names: ['wait', 'health'] }));
        assert.equal((await client.request('tools/list')).tools.length, 3);

        parseToolJson(await client.call(`${PFX}tools`, { operation: 'reset' }));
        assert.deepEqual((await client.request('tools/list')).tools.map(t => t.name), [`${PFX}tools`]);
      });
    },
  },
  {
    id: 'T1-F8-03',
    tier: 1,
    feature: 'F8',
    issues: [],
    name: 'Standalone elicitation approves a fixture launch and keeps credentials out of its dispatch',
    async run() {
      await withFakeUiaSession({ env: { WCU_TEST_LEGACY_BACKEND: '1' } }, async ({ fake }) => {
        let prompts = 0;
        await withStandaloneSession({ serverPath: fake.serverPath, env: {
          WCU_TEST_LEGACY_BACKEND: '1', WCU_BROWSER_LANE: 'off', WCU_FAKE_LOG: fake.logFile,
          WCU_FAKE_SPAWN_LOG: fake.spawnLogFile,
        }, capabilities: { elicitation: {} }, onServerRequest(request) {
          assert.equal(request.method, 'elicitation/create');
          prompts++;
          return { action: 'accept', content: {} };
        } }, async ({ client }) => {
          const reply = await client.call(`${PFX}launch_app`, { target: 'notepad.exe', arguments: 'safe.txt' });
          assert.notEqual(reply.isError, true, toolErrorText(reply));
          assert.equal(prompts, 1);
          const rows = await fake.readRequests();
          assert.ok(rows.some(row => row.action === 'launch_app'));
          assert.ok(rows.every(row => !Object.hasOwn(row.args ?? {}, '_wcuApproval')));
        });
      });
    },
  },
  {
    id: 'T1-F8-04',
    tier: 1,
    feature: 'F8',
    issues: [],
    name: 'makeRedactor and describeArgs redact secrets, user/host names, paths, and typed values',
    async run() {
      const { makeRedactor, describeArgs } = diagnosticsMod;
      const redact = makeRedactor({
        user: 'AliceAdmin',
        host: 'DEV-WORKSTATION',
        home: 'C:\\Users\\AliceAdmin',
        secrets: ['my-super-secret-grant-token'],
      });
      const sample = 'User AliceAdmin on DEV-WORKSTATION at C:\\Users\\AliceAdmin\\secret.txt token=sk-1234567890abcdef1234 my-super-secret-grant-token';
      const cleaned = redact(sample);
      assert.equal(cleaned.includes('AliceAdmin'), false);
      assert.equal(cleaned.includes('DEV-WORKSTATION'), false);
      assert.equal(cleaned.includes('sk-1234567890'), false);
      assert.equal(cleaned.includes('my-super-secret-grant-token'), false);
      const argsSummary = describeArgs({ text: 'secret password 123', action: 'type_text' }, redact);
      assert.equal(argsSummary.text, '<19 chars>');
      assert.equal(argsSummary.action, 'type_text');
    },
  },
];
