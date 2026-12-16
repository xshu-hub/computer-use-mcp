import { assertStandaloneSessionIsolation, withStandaloneSession } from './helpers.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  McpTestClient,
  REPO_ROOT,
  createFakeUiaRoot,
  createHttpTestServer,
  parseToolJson,
  toolErrorText,
  withTempDir,
} from './helpers.mjs';

const execFileAsync = promisify(execFile);
const settingsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/settings.mjs')).href);
const diagnosticsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'mcp/diagnostics.mjs')).href);

const PFX = 'windows_computer_use_';

export const tier4Tests = [
  {
    id: 'T4-03',
    tier: 4,
    feature: 'F6',
    features: ['F5', 'F6', 'F8'],
    issues: ['104'],
    name: 'Scenario 3: Browser-only + lazy preset spawns 0 PS helpers, reduces context, and navigates local headless page',
    async run() {
      const pageSrv = await createHttpTestServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>E2E Browser Fixture</title></head><body><h1>Browser Only Heading</h1><button id="btn">Click Fixture</button></body></html>');
      });
      const fake = await createFakeUiaRoot();
      await withTempDir('wcu-e2e-t4-browser-', async profileDir => {
        // Measure baseline full tool list payload size vs browserOnly + lazy.
        const fullClient = new McpTestClient(process.execPath, [fake.serverPath], {
          env: { ...process.env, WCU_TOOL_MODE: 'full', WCU_BROWSER_LANE: 'off', WCU_FAKE_SPAWN_LOG: fake.spawnLogFile },
        });
        const browserOnlyClient = new McpTestClient(process.execPath, [fake.serverPath], {
          env: {
            ...process.env,
            WCU_TOOL_MODE: 'lazy',
            NODE_ENV: 'test',
            WCU_DATA_DIR: profileDir,
            WCU_TEST_LEGACY_BACKEND: '1',
            WCU_TEST_NO_TAKEOVER: '1',
            WCU_COMPUTER_USE_ENABLED: '0',
            WCU_BROWSER_ENABLED: '1',
            WCU_BROWSER_VISIBLE: '0',
            WCU_BROWSER_HEADLESS: '1',
            WCU_BROWSER_PROFILE: profileDir,
            WCU_FAKE_SPAWN_LOG: fake.spawnLogFile,
            WCU_SETTINGS_JSON: JSON.stringify({ computerUseEnabled: false, browserEnabled: true, toolPreset: 'lazy', browserVisible: false }),
          },
        });
        try {
          await fullClient.init();
          const fullTools = await fullClient.request('tools/list');
          const fullSize = JSON.stringify(fullTools).length;
          await fullClient.close();

          const init = await browserOnlyClient.init();
          const lazyTools = await browserOnlyClient.request('tools/list');
          assert.equal(lazyTools.tools.length, 1);
          assert.ok(JSON.stringify(lazyTools).length < fullSize, 'Lazy browser-only tool schema must reduce context size');
          assert.doesNotMatch(init.instructions || '', /Excel:/);

          parseToolJson(await browserOnlyClient.call(`${PFX}tools`, { operation: 'enable', names: ['set_value', 'snapshot', 'close_window', 'list_windows'] }));
          const nav = await browserOnlyClient.call(`${PFX}set_value`, { elementId: 'agent:new-tab', value: pageSrv.baseUrl, browserSession: 'tier4' });
          if (nav.isError && /BROWSER_LANE_UNAVAILABLE/.test(toolErrorText(nav))) {
            // If Chromium/Edge binary is absent on host, still assert 0 PowerShell spawns.
            assert.equal(await fake.spawnCount(), 0);
            return;
          }
          assert.notEqual(nav.isError, true, toolErrorText(nav));
          const navMeta = parseToolJson(nav);
          const tabId = navMeta.opened?.id || navMeta.tabId || navMeta.browserTab;
          assert.ok(tabId, `Expected opened tab id in ${JSON.stringify(navMeta)}`);
          const snap = await browserOnlyClient.call(`${PFX}snapshot`, { browserTab: tabId, browserSession: 'tier4', includeScreenshot: false });
          assert.notEqual(snap.isError, true, toolErrorText(snap));
          const allText = snap.content.map(c => c.text || '').join('\n');
          assert.match(allText, /Browser Only Heading|Click Fixture|E2E Browser Fixture/);
          const closed = await browserOnlyClient.call(`${PFX}close_window`, { browserSession: 'tier4' });
          assert.notEqual(closed.isError, true, toolErrorText(closed));
          assert.equal(await fake.spawnCount(), 0, 'Browser-only workflow must spawn ZERO PowerShell helpers');
        } finally {
          await fullClient.close();
          await browserOnlyClient.close();
          await fake.cleanup();
          await pageSrv.close();
        }
      });
    },
  },
  {
    id: 'T4-04',
    tier: 4,
    feature: 'F7',
    features: ['F5', 'F6', 'F7', 'F8'],
    issues: ['104'],
    name: 'Independent stdio processes keep local control toggles isolated',
    async run() {
      await assertStandaloneSessionIsolation({ toggleBack: true });
    },
  },
  {
    id: 'T4-05',
    tier: 4,
    feature: 'F8',
    features: ['F1', 'F7', 'F8'],
    issues: ['104'],
    name: 'Scenario 5: Legacy 0.1.x upgrade + stale settings repair + redacted diagnostics export',
    async run() {
      const legacyInput = { desktopTarget: 'background', toolPreset: 'custom', enabledTools: ['wait', 'removed_tool_v0'] };
      const repaired = settingsMod.repairStaleSettings(legacyInput);
      assert.equal(repaired.migrated, true);
      assert.equal(repaired.value.desktopTarget, 'quiet');
      assert.deepEqual(repaired.value.enabledTools, ['wait']);
      assert.ok(repaired.repaired.length >= 1);

      await withStandaloneSession({ env: { WCU_SETTINGS_JSON: JSON.stringify(repaired.value) } }, async ({ client }) => {
        const { tools } = await client.request('tools/list');
        assert.deepEqual(tools.map(tool => tool.name), [`${PFX}wait`]);
        // Also verify diagnostics redaction over HTTP POST handler without opening Explorer/Browser.
        const diagSrv = await createHttpTestServer(diagnosticsMod.createDiagnosticsHandler({
          collect: async () => {
            const redact = diagnosticsMod.makeRedactor({ secrets: ['secret-99999999'] });
            const redacted = redact('User secret-99999999 sk-1234567890abcdef1234');
            assert.equal(redacted.includes('secret-99999999'), false);
            assert.equal(redacted.includes('sk-1234567890'), false);
            return { cancelled: true };
          },
          open: async () => ({ folderOpened: false, issueOpened: false }),
        }));
        try {
          const resp = await fetch(`${diagSrv.baseUrl}${diagnosticsMod.DIAGNOSTICS_ROUTE}`, {
            method: 'POST',
            headers: diagSrv.trustedHeaders(),
          });
          assert.equal(resp.status, 200);
        } finally {
          await diagSrv.close();
        }
      });
    },
  },
  {
    id: 'T4-06',
    tier: 4,
    feature: 'F8',
    features: ['F1', 'F5', 'F6', 'F7', 'F8'],
    issues: ['104'],
    name: 'Scenario 6: Live mcp/server.mjs --self-test + live stdio roundtrip (file PNG) using the standalone package',
    async run() {
      // 1. Live --self-test.
      let selfTestStdout = '';
      try {
        const res = await execFileAsync(process.execPath, [path.join(REPO_ROOT, 'mcp/server.mjs'), '--self-test'], {
          windowsHide: true,
          timeout: 45000,
          encoding: 'utf8',
          env: { ...process.env, WCU_TEST_NO_TAKEOVER: '1', WCU_INDICATOR: '0', WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_VISIBLE: '0' },
        });
        selfTestStdout = res.stdout;
      } catch (err) {
        if (err.stdout) selfTestStdout = err.stdout;
        else throw err;
      }
      const selfTest = JSON.parse(selfTestStdout.trim());
      assert.equal(selfTest.server?.name, 'computer-use-mcp');
      assert.equal(selfTest.tools, 25);
      assert.equal(selfTest.backend?.ok, true);
      assert.equal(selfTest.backend?.uiAutomation, true);
      const canScreenshot = selfTest.ok === true && selfTest.screenshot?.ok === true;

      // 2. Live stdio roundtrip with real Windows UIA backend (read-only: health, list_windows, wait, snapshot).
      await withTempDir('wcu-e2e-t4-live-', async tmp => {
        const client = new McpTestClient(process.execPath, [path.join(REPO_ROOT, 'mcp/server.mjs')], {
          env: {
            ...process.env,
            TEMP: tmp,
            TMP: tmp,
            WCU_IMAGE_MODE: 'file',
            WCU_TEST_NO_TAKEOVER: '1',
            WCU_INDICATOR: '0',
            WCU_BROWSER_LANE: 'off',
          },
        });
        let shotPath = null;
        try {
          await client.init();
          const health = parseToolJson(await client.call(`${PFX}health`, {}));
          assert.equal(health.ok, true);
          const wins = parseToolJson(await client.call(`${PFX}list_windows`, {}));
          assert.equal(wins.ok, true);
          assert.ok(Array.isArray(wins.windows));
          const waited = parseToolJson(await client.call(`${PFX}wait`, { milliseconds: 20 }));
          assert.equal(waited.ok, true);
          const snap = parseToolJson(await client.call(`${PFX}snapshot`, { includeScreenshot: canScreenshot, maxDepth: 1, maxNodes: 5 }));
          assert.equal(snap.ok, true);
          if (canScreenshot && snap.screenshot?.path) {
            shotPath = snap.screenshot.path;
            const bytes = await readFile(shotPath);
            assert.ok(bytes.length > 100);
            assert.equal(bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')), true);
          }
        } finally {
          await client.close();
          if (shotPath) await unlink(shotPath).catch(() => {});
        }
      });

    },
  },
];
