// Verify the public launch contract with both supported MCP protocol modes.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadStartup } from '../mcp/config.mjs';
import { browserRoutingInstructions } from '../mcp/settings.mjs';
import { stdioLaunchConfig } from '../mcp/stdio-config.mjs';

const root = mkdtempSync(path.join(os.tmpdir(), 'wcu-client-config-'));
try {
  const flat = {
    browserApp: 'edge', browserVisible: false, browserExtension: true,
    browserSignIn: true, browserSignInMode: 'allowlist', browserSignInSites: ['example.org'],
  };
  const nested = {
    browser: {
      app: 'edge', visible: false, extension: true,
      signIn: true, signInMode: 'allowlist', signInSites: ['example.org'],
    },
  };
  for (const protocol of ['legacy', 'modern']) {
    for (const schemaCompat of ['native', 'relaxed']) {
      const runtime = { protocol, schemaCompat };
      const launch = stdioLaunchConfig(nested, runtime);
      assert.deepEqual(stdioLaunchConfig(flat, runtime), launch);
      const startup = loadStartup({
        argv: launch.args.slice(1),
        env: { ...launch.env, WCU_DATA_DIR: root },
      });
      assert.deepEqual(startup.protocol, { mode: protocol, schemaCompat });
      assert.equal(startup.settings.browserApp, 'edge');
      assert.deepEqual(startup.config.browser.signInSites, ['example.org']);
      assert.equal(startup.config.browser.visible, false);
      const instructions = browserRoutingInstructions(startup.config);
      assert.match(instructions, /"agent:new-tab"/);
      assert.match(instructions, /"Show window"/);
    }
  }
  const mixed = stdioLaunchConfig({ ...flat, browser: { app: 'firefox' } });
  assert.equal(mixed.env.WCU_BROWSER_APP, 'firefox', 'nested values take precedence over flat aliases');
  console.log(JSON.stringify({ passed: true, protocolModes: 2, schemaModes: 2, flatConfigCompatible: true }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
