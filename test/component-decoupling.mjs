// Component decoupling: catalog partition, settings/bridge contracts,
// takeover helper isolation, scoped schemas/instructions, fail-closed execution, and 0-spawn checks.
import { copyExtensionFixture } from './copy-extension-fixture.mjs';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpTestClient } from './mcp-test-client.mjs';
import {
  TOOL_CATALOG,
  TOOL_NAMES,
  DESKTOP_ONLY_TOOLS,
  BROWSER_CAPABLE_TOOLS,
  isToolAvailableForComponents,
} from '../mcp/catalog.mjs';
import { SETTINGS_SCHEMA, DEFAULT_SETTINGS } from '../mcp/settings-schema.mjs';
import {
  normalizeSettings,
  repairStaleSettings,
  enabledToolsForSettings,
  toolSelectionKey,
  browserRoutingInstructions,
} from '../mcp/settings.mjs';
import { stdioLaunchConfig } from '../mcp/stdio-config.mjs';
import { TakeoverControl } from '../mcp/takeover.mjs';

const parseData = res => JSON.parse(res.content[0].text);
const stripDescriptions = value => Array.isArray(value)
  ? value.map(stripDescriptions)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'description').map(([k, v]) => [k, stripDescriptions(v)]))
    : value;

// 1. Catalog partition & helper
assert.deepEqual([...DESKTOP_ONLY_TOOLS].sort(), ['launch_app', 'move_window', 'ocr']);
assert.equal(BROWSER_CAPABLE_TOOLS.size, 24);
assert.equal(DESKTOP_ONLY_TOOLS.size + BROWSER_CAPABLE_TOOLS.size + 1, TOOL_CATALOG.length);
for (const tool of TOOL_CATALOG) {
  if (tool.management) {
    assert.equal(isToolAvailableForComponents(tool.name, { computerUseEnabled: false, browserEnabled: false }), true);
  } else if (tool.desktopOnly) {
    assert.equal(isToolAvailableForComponents(tool.name, { computerUseEnabled: false, browserEnabled: true }), false);
    assert.equal(isToolAvailableForComponents(tool.name, { computerUseEnabled: true, browserEnabled: false }), true);
  } else if (['extract_table', 'evidence_bundle'].includes(tool.name)) {
    assert.equal(isToolAvailableForComponents(tool.name, { computerUseEnabled: true, browserEnabled: false }), false);
    assert.equal(isToolAvailableForComponents(tool.name, { computerUseEnabled: false, browserEnabled: true }), true);
  } else {
    assert.equal(isToolAvailableForComponents(tool.name, { computerUseEnabled: false, browserEnabled: true }), true);
    assert.equal(isToolAvailableForComponents(tool.name, { computerUseEnabled: true, browserEnabled: false }), true);
    assert.equal(isToolAvailableForComponents(tool.name, { computerUseEnabled: false, browserEnabled: false }), false);
  }
}

// 2. Settings schema, repair, selection key, routing instructions, stdioLaunchConfig
assert.equal(SETTINGS_SCHEMA.computerUseEnabled.type, 'boolean');
assert.equal(SETTINGS_SCHEMA.browserEnabled.type, 'boolean');
assert.equal(DEFAULT_SETTINGS.computerUseEnabled, true);
assert.equal(DEFAULT_SETTINGS.browserEnabled, true);
assert.throws(() => normalizeSettings({ computerUseEnabled: 'no' }), /computerUseEnabled/);
assert.throws(() => normalizeSettings({ browserEnabled: 1 }), /browserEnabled/);
assert.throws(() => normalizeSettings({ computerUseEnabled: null }), /computerUseEnabled/);
assert.equal(normalizeSettings({ computerUseEnabled: undefined, browserEnabled: undefined }).computerUseEnabled, true);
assert.equal(normalizeSettings({ computerUseEnabled: undefined, browserEnabled: undefined }).browserEnabled, true);
const repaired = repairStaleSettings({ computerUseEnabled: 'bad', browserEnabled: 0 });
assert.deepEqual(repaired.repaired.sort(), ['browserEnabled: 0', 'computerUseEnabled: "bad"']);
const repairedNull = repairStaleSettings({ computerUseEnabled: null, browserEnabled: null });
assert.deepEqual(repairedNull.repaired.sort(), ['browserEnabled: null', 'computerUseEnabled: null']);
assert.deepEqual(repairedNull.value, {});

assert.deepEqual(enabledToolsForSettings({ computerUseEnabled: false, browserEnabled: true }).filter(n => DESKTOP_ONLY_TOOLS.has(n)), []);
assert.deepEqual(enabledToolsForSettings({ computerUseEnabled: false, browserEnabled: false }), ['tools']);
assert.deepEqual(enabledToolsForSettings({ toolPreset: 'custom', enabledTools: ['wait'], computerUseEnabled: false, browserEnabled: false }), []);
assert.equal(enabledToolsForSettings({ computerUseEnabled: true, browserEnabled: false }).length, 26);

assert.equal(
  toolSelectionKey({ computerUseEnabled: false, browserEnabled: true, desktopTarget: 'quiet' }),
  toolSelectionKey({ computerUseEnabled: false, browserEnabled: true, desktopTarget: 'fast' }),
  'desktopTarget changes must not alter key when computerUseEnabled=false',
);
assert.equal(
  toolSelectionKey({ computerUseEnabled: true, browserEnabled: false, browserFirst: true, browserApp: 'edge' }),
  toolSelectionKey({ computerUseEnabled: true, browserEnabled: false, browserFirst: false, browserApp: 'firefox' }),
  'browser sub-settings must not alter key when browserEnabled=false',
);
assert.notEqual(
  toolSelectionKey({ computerUseEnabled: true, browserEnabled: true }),
  toolSelectionKey({ computerUseEnabled: false, browserEnabled: true }),
);
assert.notEqual(
  toolSelectionKey({ computerUseEnabled: true, browserEnabled: true }),
  toolSelectionKey({ computerUseEnabled: true, browserEnabled: false }),
);

assert.equal(browserRoutingInstructions({ computerUseEnabled: true, browserEnabled: false }), '');
const browserOnlyInst = browserRoutingInstructions({ computerUseEnabled: false, browserEnabled: true });
assert.doesNotMatch(browserOnlyInst, /Computer Use is the fallback|Fall back to desktop UIA|For desktop fallback/i);
assert.match(browserOnlyInst, /Desktop Computer Use is disabled/i);

const cfgBrOff = stdioLaunchConfig({ computerUseEnabled: true, browserEnabled: false });
assert.equal(cfgBrOff.env.WCU_COMPUTER_USE_ENABLED, '1');
assert.equal(cfgBrOff.env.WCU_BROWSER_ENABLED, '0');

// 3. TakeoverControl isolation + Server MCP stdio isolation across all 4 modes
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-decouple-'));
try {
  await copyExtensionFixture(root);
  await cp(new URL('../mcp', import.meta.url), path.join(root, 'mcp'), {
    recursive: true,
    filter: source => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(source))) && !String(source).endsWith('.file-log.lock'),
  });
  await mkdir(path.join(root, 'scripts'));
  const spawnLog = path.join(root, 'ps-spawns.log');
  const reqLog = path.join(root, 'ps-reqs.jsonl');
  const takeoverLog = path.join(root, 'takeover-spawns.log');

  await writeFile(path.join(root, 'scripts/windows-uia.ps1'), `param([switch]$Persistent)
[IO.File]::AppendAllText('${spawnLog.replaceAll("'", "''")}', "spawned\`n")
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::In.ReadLine())) {
  [IO.File]::AppendAllText('${reqLog.replaceAll("'", "''")}', $line + [char]10)
  $r=$line | ConvertFrom-Json
  [Console]::WriteLine((@{id=$r.id;ok=$true;action=$r.action;windows=@();verification='sent'} | ConvertTo-Json -Depth 20 -Compress))
}
`);
  await writeFile(path.join(root, 'scripts/windows-takeover.ps1'), `
[IO.File]::AppendAllText('${takeoverLog.replaceAll("'", "''")}', "takeover\`n")
`);

  // TakeoverControl must never spawn helper when computerUseDisabled=true
  const cfgFile = path.join(root, 'cfg.json');
  const actFile = path.join(root, 'act.json');
  await writeFile(cfgFile, JSON.stringify({ computerUseEnabled: false, indicatorEnabled: true, progressOverlayEnabled: true }));
  await writeFile(actFile, JSON.stringify({ active: true, expiresAt: Date.now() + 60000, sessionId: 's1', turn: 1, indicator: true, progress: { startedAt: Date.now(), status: 'acting' } }));
  const takeover = new TakeoverControl({
    configFile: cfgFile,
    activityFile: actFile,
    computerUseDisabled: true,
    config: { computerUseEnabled: false },
  });
  assert.equal(takeover.helperDisabled, true);
  await takeover.sync();
  await takeover.begin({ quiet: false });
  await takeover.end({ quiet: false });
  await takeover.close();
  assert.equal(await readFile(takeoverLog, 'utf8').catch(() => ''), '', 'TakeoverControl must spawn 0 helpers when computerUseDisabled=true');

  const countSpawns = async () => (await readFile(spawnLog, 'utf8').catch(() => '')).split(/\r?\n/).filter(Boolean).length;
  const countReqs = async () => (await readFile(reqLog, 'utf8').catch(() => '')).split(/\r?\n/).filter(Boolean).length;
  const clearLogs = async () => { await rm(spawnLog, { force: true }); await rm(reqLog, { force: true }); };

  const withServer = async (extraEnv, fn) => {
    await clearLogs();
    const env = {
      ...process.env,
      NODE_ENV: 'test',
      WCU_DATA_DIR: root,
      WCU_TEST_LEGACY_BACKEND: '1',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_BROWSER_HEADLESS: '1',
      WCU_BROWSER_PROFILE: path.join(root, 'profiles'),
      ...extraEnv,
    };
    const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/server.mjs')], { env });
    try {
      const init = await client.init();
      await fn({ client, init });
    } finally {
      client.close();
    }
  };

  // Mode A: (true, true) backward compatibility
  await withServer({ WCU_COMPUTER_USE_ENABLED: '1', WCU_BROWSER_ENABLED: '1' }, async ({ client, init }) => {
    const listed = (await client.request('tools/list')).tools;
    assert.equal(listed.length, 28);
    assert.ok(listed.find(t => t.name === `set_value`).inputSchema.properties.browserTab);
    assert.match(init.instructions, /Browser-first policy|browserTab/i);
    assert.match(init.instructions, /Excel:/);
  });

  // Mode B: (false, true) Browser-only
  await withServer({ WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '1' }, async ({ client, init }) => {
    const listed = (await client.request('tools/list')).tools;
    assert.equal(listed.length, 25);
    for (const desktopOnly of ['launch_app', 'ocr', 'move_window']) {
      assert.equal(listed.some(t => t.name === desktopOnly), false, `${desktopOnly} must be hidden`);
    }
    const setVal = listed.find(t => t.name === `set_value`);
    assert.ok(setVal.inputSchema.properties.browserTab);
    assert.equal(setVal.inputSchema.properties.nativeWindowHandle, undefined);
    assert.equal(setVal.inputSchema.properties.fallbackType, undefined);
    const waitFor = listed.find(t => t.name === `wait_for`);
    assert.deepEqual(waitFor.inputSchema.properties.condition.enum, ['element', 'text']);
    assert.doesNotMatch(init.instructions, /Excel:|Computer Use is the fallback|Fall back to desktop UIA/i);

    // Schema parity between tools/list and tools describe
    for (const advertised of listed.filter(t => t.name !== `tools`)) {
      const described = parseData(await client.call(`tools`, { operation: 'describe', names: [advertised.name] }));
      assert.deepEqual(stripDescriptions(advertised.inputSchema), stripDescriptions(described.inputSchema));
    }

    const health = parseData(await client.call(`health`, {}));
    assert.equal(health.ok, true);
    assert.equal(health.computerUseEnabled, false);
    assert.equal(health.browserEnabled, true);
    const winList = parseData(await client.call(`list_windows`, {}));
    assert.deepEqual(winList.windows, []);
    const waitRes = await client.call(`wait`, { milliseconds: 5 });
    assert.notEqual(waitRes.isError, true);

    for (const [tool, args] of [
      ['launch_app', { target: 'notepad.exe' }],
      ['ocr', { query: 'hello' }],
      ['move_window', { x: 10, y: 10 }],
      ['click', { x: 10, y: 10 }],
      ['snapshot', { browserTab: 'desktop', windowTitle: 'Notepad' }],
      ['batch', { steps: [{ action: 'click', arguments: { x: 5, y: 5 } }] }],
    ]) {
      const res = await client.call(tool, args);
      assert.equal(res.isError, true, `${tool} must reject`);
      assert.match(res.content[0].text, /WCU_COMPUTER_USE_DISABLED/);
    }
    const toolsList = parseData(await client.call(`tools`, { operation: 'list' }));
    assert.equal(toolsList.mode, 'full');
    assert.equal(toolsList.tools.find(t => t.name === 'launch_app').available, false);
    assert.equal(toolsList.tools.find(t => t.name === 'set_value').available, true);
    // Standalone clients cannot set the session capability scope in tool arguments.
    const noElevateHealth = await client.call(`health`, { _wcuSessionTools: { computerUse: true, browser: true } });
    assert.equal(noElevateHealth.isError, true);
    assert.match(noElevateHealth.content[0].text, /WCU_POLICY_DENIED/);
    const noElevateClick = await client.call(`click`, { x: 10, y: 10, _wcuSessionTools: { computerUse: true, browser: true } });
    assert.equal(noElevateClick.isError, true);
    assert.match(noElevateClick.content[0].text, /WCU_POLICY_DENIED/);
    const badScopeRes = await client.call(`health`, { _wcuSessionTools: 'invalid' });
    assert.equal(badScopeRes.isError, true);
    assert.match(badScopeRes.content[0].text, /WCU_POLICY_DENIED/);
    assert.equal(await countSpawns(), 0, 'Browser-only mode must spawn 0 PowerShell helpers');
  });

  // Mode B (stdioLaunchConfig full vs custom selectionMode parity in (F, T))
  await withServer({
    WCU_COMPUTER_USE_ENABLED: '0',
    WCU_BROWSER_ENABLED: '1',
    WCU_TOOL_MODE: 'full',
    WCU_ENABLED_TOOLS: JSON.stringify(TOOL_NAMES.filter(n => !DESKTOP_ONLY_TOOLS.has(n))),
  }, async ({ client }) => {
    const toolsList = parseData(await client.call(`tools`, { operation: 'list' }));
    assert.equal(toolsList.mode, 'full', 'All 23 browser-capable tools in (F,T) must report mode full');
  });
  await withServer({
    WCU_COMPUTER_USE_ENABLED: '0',
    WCU_BROWSER_ENABLED: '1',
    WCU_TOOL_MODE: 'full',
    WCU_ENABLED_TOOLS: JSON.stringify(['health', 'set_value', 'tools']),
  }, async ({ client }) => {
    const toolsList = parseData(await client.call(`tools`, { operation: 'list' }));
    assert.equal(toolsList.mode, 'custom', 'True subset in (F,T) must still report mode custom');
  });

  // Mode C: (true, false) Desktop-only
  await withServer({ WCU_COMPUTER_USE_ENABLED: '1', WCU_BROWSER_ENABLED: '0' }, async ({ client, init }) => {
    const listed = (await client.request('tools/list')).tools;
    assert.equal(listed.length, 26);
    for (const tool of listed) {
      assert.equal(tool.inputSchema.properties?.observationRef, undefined);
      assert.ok(!['extract_table', 'evidence_bundle'].includes(tool.name));
      assert.equal(tool.inputSchema.properties?.browserTab, undefined, `${tool.name} must omit browserTab`);
    }
    assert.doesNotMatch(init.instructions || '', /Browser-first policy|browserTab/i);
    const health = parseData(await client.call(`health`, {}));
    assert.equal(health.computerUseEnabled, true);
    assert.equal(health.browserEnabled, false);
    assert.equal(health.browserLane.enabled, false);
    const winList = parseData(await client.call(`list_windows`, {}));
    assert.equal(winList.browserLane.enabled, false);

    for (const [tool, args] of [
      ['set_value', { elementId: 'new-tab', value: 'http://127.0.0.1:1/' }],
      ['set_value', { elementId: 'b1:connect', value: 'connect' }],
      ['snapshot', { browserTab: 't1' }],
      ['batch', { steps: [{ tool: 'wait', arguments: { milliseconds: 5 } }, { tool: 'snapshot', arguments: { browserTab: 't1' } }] }],
    ]) {
      const res = await client.call(tool, args);
      assert.equal(res.isError, true, `${tool} browser call must fail`);
      assert.match(res.content[0].text, /WCU_BROWSER_DISABLED/);
    }
    assert.equal(await countReqs(), 2, 'Only health + list_windows should reach PS backend');
    const clickRes = await client.call(`click`, { x: 10, y: 10 });
    assert.notEqual(clickRes.isError, true);
  });

  // Mode D: (false, false) Both off
  await withServer({ WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '0' }, async ({ client, init }) => {
    const listed = (await client.request('tools/list')).tools;
    assert.deepEqual(listed.map(t => t.name), [`tools`]);
    assert.equal(Object.hasOwn(init, 'instructions'), false);
    const clickRes = await client.call(`click`, { x: 1, y: 1 });
    assert.equal(clickRes.isError, true);
    assert.match(clickRes.content[0].text, /WCU_COMPUTER_USE_DISABLED/);
    const navRes = await client.call(`set_value`, { elementId: 'new-tab', value: 'http://127.0.0.1:1/' });
    assert.equal(navRes.isError, true);
    assert.match(navRes.content[0].text, /WCU_BROWSER_DISABLED/);
    const enableDesktopRes = await client.call(`tools`, { operation: 'enable', names: ['launch_app'] });
    assert.equal(enableDesktopRes.isError, true);
    assert.match(enableDesktopRes.content[0].text, /WCU_COMPUTER_USE_DISABLED: Both Computer Use and Browser Use are disabled/);
    const enableSharedRes = await client.call(`tools`, { operation: 'enable', names: ['click'] });
    assert.equal(enableSharedRes.isError, true);
    assert.match(enableSharedRes.content[0].text, /WCU_COMPUTER_USE_DISABLED: Both Computer Use and Browser Use are disabled/);
    assert.equal(await countSpawns(), 0);
  });

  // Legacy WCU_BROWSER_LANE='off' must keep browserEnabled=true and 28 tools
  await withServer({ WCU_BROWSER_LANE: 'off' }, async ({ client }) => {
    const listed = (await client.request('tools/list')).tools;
    assert.equal(listed.length, 28);
    const health = parseData(await client.call(`health`, {}));
    assert.equal(health.browserEnabled, true);
    assert.equal(health.browserLane.enabled, false);
  });

  console.log(JSON.stringify({ passed: true, catalogPartition: true, settingsAndBridge: true, takeoverIsolated: true, modesVerified: ['TT', 'FT', 'TF', 'FF', 'legacyBrowserLaneOff'] }));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
