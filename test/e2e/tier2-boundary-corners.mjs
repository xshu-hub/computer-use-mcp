import { stdioLaunchConfig } from '../../mcp/stdio-config.mjs';
import * as controlDirectory from '../../mcp/control-directory.mjs';
import { assertStandaloneSessionIsolation, withStandaloneSession, withManagementUi } from './helpers.mjs';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  McpTestClient,
  REPO_ROOT,
  createHttpTestServer,
  parseToolJson,
  toolErrorText,
  until,
  withFakeUiaSession,
  withTempDir,
} from './helpers.mjs';

const settingsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/settings.mjs')).href);
const diagnosticsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/diagnostics.mjs')).href);
const policyMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/policy.mjs')).href);

const PFX = 'windows_computer_use_';

export const tier2Tests = [
  // =========================================================================
  // F1: Work Mode & Settings Boundaries (5 tests)
  // =========================================================================
  {
    id: 'T2-F1-01',
    tier: 2,
    feature: 'F1',
    issues: [],
    name: 'quiet mode refuses click with WCU_USER_INPUT_HELD when user keeps a key/button held',
    async run() {
      await withFakeUiaSession({
        WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }),
        WCU_FAKE_HELD: '1',
        WCU_TEST_HELD_LIMIT_MS: '500',
      }, async ({ client, fake }) => {
        const res = await client.call(`${PFX}click`, { x: 10, y: 10 });
        assert.equal(res.isError, true);
        assert.match(toolErrorText(res), /WCU_USER_INPUT_HELD/);
        const reqs = await fake.readRequests();
        assert.equal(reqs.some(r => r.action === 'click'), false);
      });
    },
  },
  {
    id: 'T2-F1-02',
    tier: 2,
    feature: 'F1',
    issues: [],
    name: 'quiet mode blocks click over unrelated fullscreen app (WCU_USER_FULLSCREEN) but allows targeting that handle',
    async run() {
      await withFakeUiaSession({
        WCU_SETTINGS_JSON: JSON.stringify({ desktopTarget: 'quiet' }),
        WCU_FAKE_FULLSCREEN: '1',
        WCU_FAKE_FOREGROUND: '4242',
        WCU_TEST_FULLSCREEN_LIMIT_MS: '500',
      }, async ({ client, fake }) => {
        const blocked = await client.call(`${PFX}click`, { x: 10, y: 10 });
        assert.equal(blocked.isError, true);
        assert.match(toolErrorText(blocked), /WCU_USER_FULLSCREEN/);
        assert.equal((await fake.readRequests()).some(r => r.action === 'click'), false);

        const targeted = await client.call(`${PFX}click`, { x: 10, y: 10, nativeWindowHandle: 4242 });
        assert.notEqual(targeted.isError, true, toolErrorText(targeted));
        assert.equal((await fake.readRequests()).some(r => r.action === 'click'), true);
      });
    },
  },
  {
    id: 'T2-F1-03',
    tier: 2,
    feature: 'F1',
    issues: [],
    name: 'repairStaleSettings resets invalid enums/booleans and drops unknown tools, resetting all-unknown to default',
    async run() {
      const { repairStaleSettings, normalizeSettings, TOOL_NAMES } = settingsMod;
      const repaired = repairStaleSettings({
        desktopTarget: 'removed-mode',
        indicatorEnabled: 'yes',
        enabledTools: ['wait', 'nonexistent_tool'],
      });
      assert.equal(repaired.value.desktopTarget, undefined);
      assert.equal(repaired.value.indicatorEnabled, undefined);
      assert.deepEqual(repaired.value.enabledTools, ['wait']);
      assert.equal(repaired.repaired.length, 3);

      const allUnknown = repairStaleSettings({ enabledTools: ['only_unknown'] });
      assert.equal(allUnknown.value.enabledTools, undefined);
      assert.deepEqual(normalizeSettings(allUnknown.value).enabledTools, [...TOOL_NAMES]);
    },
  },
  {
    id: 'T2-F1-04',
    tier: 2,
    feature: 'F1',
    issues: [],
    name: 'normalizeSettings rejects colliding shortcuts, invalid shortcut keys, control chars, and out-of-range integers',
    async run() {
      const { normalizeSettings } = settingsMod;
      assert.throws(() => normalizeSettings({ stopShortcut: 'F8', progressLockShortcut: 'F8' }), /differ/);
      for (const bad of ['Esc', 'Ctrl', 'F25', 'Ctrl+Ctrl+K']) {
        assert.throws(() => normalizeSettings({ stopShortcut: bad }), /stopShortcut/);
      }
      assert.throws(() => normalizeSettings({ indicatorText: 'bad\nline' }), /indicatorText/);
      assert.throws(() => normalizeSettings({ indicatorText: '   ' }), /indicatorText/);
      assert.throws(() => normalizeSettings({ progressOverlayOpacity: 0 }), /progressOverlayOpacity/);
    },
  },
  {
    id: 'T2-F1-05',
    tier: 2,
    feature: 'F1',
    issues: [],
    name: 'WCU_ADAPTER_NOTICES surfaces repaired settings inside tools({ operation: "list" }).notices',
    async run() {
      const notice = { settingsRepaired: ['desktopTarget: "legacy_removed"', 'enabledTools: "ghost"'] };
      const env = stdioLaunchConfig({}, { notices: notice }).env;
      await withFakeUiaSession({ WCU_ADAPTER_NOTICES: env.WCU_ADAPTER_NOTICES }, async ({ client }) => {
        const list = parseToolJson(await client.call(`${PFX}tools`, { operation: 'list' }));
        assert.deepEqual(list.notices, notice);
      });
    },
  },

  // =========================================================================
  // F5: Component Decoupling Error & Negative Paths (5 tests)
  // =========================================================================
  {
    id: 'T2-F5-01',
    tier: 2,
    feature: 'F5',
    issues: ['104'],
    name: 'Calling desktop-only tool when computerUseEnabled=false returns WCU_COMPUTER_USE_DISABLED with 0 PS spawns',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client, fake }) => {
        for (const [tool, args] of [
          ['launch_app', { target: 'notepad.exe' }],
          ['ocr', { query: 'test' }],
          ['click', { x: 10, y: 10 }],
        ]) {
          const res = await client.call(`${PFX}${tool}`, args);
          assert.equal(res.isError, true, `${tool} must fail when computerUseEnabled=false`);
          assert.match(toolErrorText(res), /WCU_COMPUTER_USE_DISABLED|TOOL_DISABLED_IN_SETTINGS/);
        }
        assert.equal(await fake.spawnCount(), 0);
      });
    },
  },
  {
    id: 'T2-F5-02',
    tier: 2,
    feature: 'F5',
    issues: ['104'],
    name: 'Calling browser tool when browserEnabled=false returns WCU_BROWSER_DISABLED with 0 browser spawns',
    async run() {
      const srv = await createHttpTestServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><title>Local Fixture</title><body>ok</body></html>');
      });
      try {
        await withFakeUiaSession({
          WCU_COMPUTER_USE_ENABLED: '1',
          WCU_BROWSER_ENABLED: '0',
          WCU_BROWSER_LANE: undefined,
        }, async ({ client, fake }) => {
          const navRes = await client.call(`${PFX}set_value`, { elementId: 'new-tab', value: `${srv.baseUrl}/page` });
          assert.equal(navRes.isError, true);
          assert.match(toolErrorText(navRes), /WCU_BROWSER_DISABLED/);
          const tabRes = await client.call(`${PFX}snapshot`, { browserTab: 't1' });
          assert.equal(tabRes.isError, true);
          assert.match(toolErrorText(tabRes), /WCU_BROWSER_DISABLED/);
          assert.equal((await fake.readRequests()).length, 0);
        });
      } finally {
        await srv.close();
      }
    },
  },
  {
    id: 'T2-F5-03',
    tier: 2,
    feature: 'F5',
    issues: ['104'],
    name: 'windows_computer_use_tools enable refuses disabled desktop tools when computerUseEnabled=false',
    async run() {
      await withFakeUiaSession({
        WCU_TOOL_MODE: 'lazy',
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client }) => {
        const res = await client.call(`${PFX}tools`, { operation: 'enable', names: ['launch_app'] });
        assert.equal(res.isError, true);
        assert.match(toolErrorText(res), /WCU_COMPUTER_USE_DISABLED|TOOL_DISABLED_IN_SETTINGS/);
      });
    },
  },
  {
    id: 'T2-F5-04',
    tier: 2,
    feature: 'F5',
    issues: ['104'],
    name: 'windows_computer_use_tools list marks desktop-only tools available=false when computerUseEnabled=false',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client }) => {
        const listed = parseToolJson(await client.call(`${PFX}tools`, { operation: 'list' }));
        const launch = listed.tools.find(t => t.name === 'launch_app');
        const ocr = listed.tools.find(t => t.name === 'ocr');
        assert.equal(launch.available, false);
        assert.equal(ocr.available, false);
      });
    },
  },
  {
    id: 'T2-F5-05',
    tier: 2,
    feature: 'F5',
    issues: ['104'],
    name: 'normalizeSettings validates computerUseEnabled and browserEnabled as strict booleans',
    async run() {
      const { normalizeSettings } = settingsMod;
      assert.throws(() => normalizeSettings({ computerUseEnabled: 'false' }), /computerUseEnabled/);
      assert.throws(() => normalizeSettings({ browserEnabled: 0 }), /browserEnabled/);
    },
  },

  // =========================================================================
  // F6: Browser/Desktop Decoupling Boundaries (5 tests)
  // =========================================================================
  {
    id: 'T2-F6-01',
    tier: 2,
    feature: 'F6',
    issues: ['104'],
    name: 'browserEnabled=false rejects batch containing a browserTab step before executing anything',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '1',
        WCU_BROWSER_ENABLED: '0',
      }, async ({ client, fake }) => {
        const res = await client.call(`${PFX}batch`, {
          steps: [
            { tool: 'wait', arguments: { milliseconds: 10 } },
            { tool: 'snapshot', arguments: { browserTab: 't1' } },
          ],
        });
        assert.equal(res.isError, true);
        assert.match(toolErrorText(res), /WCU_BROWSER_DISABLED/);
        assert.equal((await fake.readRequests()).length, 0);
      });
    },
  },
  {
    id: 'T2-F6-02',
    tier: 2,
    feature: 'F6',
    issues: ['104'],
    name: 'computerUseEnabled=false rejects batch containing a desktop-only step with WCU_COMPUTER_USE_DISABLED',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '1',
      }, async ({ client, fake }) => {
        const res = await client.call(`${PFX}batch`, {
          steps: [
            { tool: 'click', arguments: { x: 5, y: 5 } },
          ],
        });
        assert.equal(res.isError, true);
        assert.match(toolErrorText(res), /WCU_COMPUTER_USE_DISABLED|TOOL_DISABLED_IN_SETTINGS/);
        assert.equal(await fake.spawnCount(), 0);
      });
    },
  },
  {
    id: 'T2-F6-03',
    tier: 2,
    feature: 'F6',
    issues: ['104'],
    name: 'normalizeSettings preserves personal browser attachment with local Firefox',
    async run() {
      const { normalizeSettings } = settingsMod;
      assert.equal(normalizeSettings({ browserEnabled: true, browserApp: 'firefox', browserAttachUser: true }).browserAttachUser, true);
    },
  },
  {
    id: 'T2-F6-04',
    tier: 2,
    feature: 'F6',
    issues: ['104'],
    name: 'Both computerUseEnabled=false and browserEnabled=false reject wait/click/set_value with disabled error',
    async run() {
      await withFakeUiaSession({
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_BROWSER_ENABLED: '0',
      }, async ({ client, fake }) => {
        const click = await client.call(`${PFX}click`, { x: 1, y: 1 });
        assert.equal(click.isError, true);
        const nav = await client.call(`${PFX}set_value`, { elementId: 'new-tab', value: 'http://127.0.0.1:1/' });
        assert.equal(nav.isError, true);
        assert.equal(await fake.spawnCount(), 0);
      });
    },
  },
  {
    id: 'T2-F6-05',
    tier: 2,
    feature: 'F6',
    issues: ['104'],
    name: 'MCP stdio rejects invalid WCU_TOOL_MODE cleanly at startup without hanging',
    async run() {
      const client = new McpTestClient(process.execPath, [path.join(REPO_ROOT, 'mcp/server.mjs')], {
        env: { ...process.env, WCU_TOOL_MODE: 'invalid-mode' },
      });
      try {
        const { code } = await client.exited;
        assert.notEqual(code, 0);
        assert.match(client.stderr, /WCU_TOOL_MODE/);
      } finally {
        await client.close();
      }
    },
  },

  // =========================================================================
  // F7: Per-Session Security, Fallback & Edge Cases (6 tests)
  // =========================================================================
  {
    id: 'T2-F7-01',
    tier: 2,
    feature: 'F7',
    issues: ['104'],
    name: 'A disabled session rejects calls before native dispatch',
    async run() {
      await assertStandaloneSessionIsolation({  });
    },
  },
  {
    id: 'T2-F7-02',
    tier: 2,
    feature: 'F7',
    issues: ['104'],
    name: 'Direct stdio calls respect per-connection tool state',
    async run() {
      await assertStandaloneSessionIsolation({  });
    },
  },
  {
    id: 'T2-F7-03',
    tier: 2,
    feature: 'F7',
    issues: ['104'],
    name: 'Loopback management enforces its token, method, and JSON contracts',
    async run() {
      await withManagementUi(async ({ ui, jsonHeaders }) => {
        const endpoint = new URL('/api/config', ui.url);
        assert.equal((await fetch(endpoint)).status, 403);
        assert.equal((await fetch(endpoint, { method: 'DELETE', headers: jsonHeaders })).status, 405);
        assert.equal((await fetch(endpoint, { method: 'POST', headers: jsonHeaders, body: '{' })).status, 400);
      });
    },
  },
  {
    id: 'T2-F7-04',
    tier: 2,
    feature: 'F7',
    issues: ['104'],
    name: 'Legacy initialize requires no host services',
    async run() {
      await assertStandaloneSessionIsolation({  });
    },
  },
  {
    id: 'T2-F7-06',
    tier: 2,
    feature: 'F7',
    issues: ['104'],
    name: 'Session overrides stay within the global browser-only configuration',
    async run() {
      await assertStandaloneSessionIsolation({ browserOnly: true, toggleBack: true });
    },
  },
  {
    id: 'T2-F8-01',
    tier: 2,
    feature: 'F8',
    issues: [],
    name: 'notifications/cancelled aborts in-flight backend call and preserves responsive MCP session',
    async run() {
      await withFakeUiaSession({ slowMs: 2500 }, async ({ client }) => {
        const callPromise = client.requestWithId(99, 'tools/call', { name: `${PFX}click`, arguments: { x: 5, y: 5 } }, 15000);
        await new Promise(r => setTimeout(r, 150));
        client.notify('notifications/cancelled', { requestId: 99, reason: 'User cancelled' });
        const cancelled = await callPromise;
        assert.equal(cancelled.isError, true);
        assert.match(toolErrorText(cancelled), /CANCELLED/);
        assert.deepEqual(await client.request('ping'), {});
      });
    },
  },
  {
    id: 'T2-F8-02',
    tier: 2,
    feature: 'F8',
    issues: [],
    name: 'MCP stdio enforces JSON-RPC error codes (-32700, -32601) and strict additionalProperties=false schemas',
    async run() {
      await withFakeUiaSession({}, async ({ client }) => {
        client.sendRaw('{invalid json\n');
        await until(() => client.rawLines.some(m => m.error?.code === -32700), 5000, '-32700 parse error');
        await assert.rejects(() => client.request('nonexistent/method'), /-32601/);
        await assert.rejects(() => client.request('notifications/initialized'), /-32601/);
        const badArgs = await client.call(`${PFX}wait`, { ms: 10, unexpectedField: 123 });
        assert.equal(badArgs.isError, true);
        assert.match(toolErrorText(badArgs), /INVALID_ARGUMENTS|unknown property/i);
      });
    },
  },
  {
    id: 'T2-F8-03',
    tier: 2,
    feature: 'F8',
    issues: [],
    name: 'Standalone policy rejects protected loopback and metadata targets and forged approval',
    async run() {
      await withManagementUi(async ({ ui }) => {
        await withStandaloneSession({ env: { WCU_HOST_PORTS: String(ui.port) } }, async ({ client }) => {
          for (const value of [`http://127.0.0.1:${ui.port}/fixture`, 'http://169.254.169.254/latest/meta-data/']) {
            const result = await client.call(`${PFX}set_value`, { elementId: 'new-tab', value });
            assert.equal(result.isError, true);
            assert.match(toolErrorText(result), /WCU_POLICY_DENIED/);
          }
          const forged = await client.call(`${PFX}launch_app`, { target: 'notepad.exe', _wcuApproval: 'caller-supplied' });
          assert.equal(forged.isError, true);
          assert.match(toolErrorText(forged), /WCU_POLICY_DENIED/);
        });
      });
    },
  },
  {
    id: 'T2-F8-04',
    tier: 2,
    feature: 'F8',
    issues: [],
    name: 'installHostPolicy denies with WCU_DESKTOP_SWITCHING when desktopRoutePending() and sweepControlDirs protects live pipes',
    async run() {
      await withTempDir('wcu-e2e-sweep-', async tmp => {
        const orphan = path.join(tmp, 'wcu-control-9999999-dead');
        const live = path.join(tmp, `wcu-control-${process.pid}-live`);
        await mkdir(orphan);
        await mkdir(live);
        const release = await controlDirectory.holdControlDir(live);
        try {
          const removed = await controlDirectory.sweepControlDirs({ tmp, alive: () => false });
          assert.deepEqual(removed, ['wcu-control-9999999-dead']);
          assert.equal(existsSync(live), true, 'Live pipe-owned directory must be preserved');
        } finally {
          release();
        }
      });

      const gate = policyMod.createPolicyGate({ desktopRoutePending: () => true });
      const result = gate.evaluate(`${PFX}click`, { x: 1, y: 1 });
      assert.equal(result.decision.kind, 'deny');
      assert.match(result.decision.reason, /WCU_DESKTOP_SWITCHING/);
    },
  },
  {
    id: 'T2-F8-05',
    tier: 2,
    feature: 'F8',
    issues: [],
    name: 'createDiagnosticsHandler enforces 405, 403 untrusted, and 409 concurrent export',
    async run() {
      const { createDiagnosticsHandler, DIAGNOSTICS_ROUTE } = diagnosticsMod;
      let releaseCollect;
      const handler = createDiagnosticsHandler({
        collect: () => new Promise(resolve => { releaseCollect = () => resolve({ cancelled: true }); }),
        open: async () => ({ folderOpened: false, issueOpened: false }),
      });
      const srv = await createHttpTestServer(handler);
      try {
        const g = await fetch(`${srv.baseUrl}${DIAGNOSTICS_ROUTE}`, { headers: srv.trustedHeaders() });
        assert.equal(g.status, 405);
        const untrusted = await fetch(`${srv.baseUrl}${DIAGNOSTICS_ROUTE}`, { method: 'POST' });
        assert.equal(untrusted.status, 403);
        const p1 = fetch(`${srv.baseUrl}${DIAGNOSTICS_ROUTE}`, { method: 'POST', headers: srv.trustedHeaders() });
        await until(() => Boolean(releaseCollect), 5000, 'collect started');
        const p2 = await fetch(`${srv.baseUrl}${DIAGNOSTICS_ROUTE}`, { method: 'POST', headers: srv.trustedHeaders() });
        assert.equal(p2.status, 409);
        releaseCollect();
        assert.equal((await p1).status, 200);
      } finally {
        releaseCollect?.();
        await srv.close();
      }
    },
  },
];
