import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { brokerFiles, createConfiguredDomainAdapter, posixProcess, probeWindowsProcess, resolveBrokerIdentity } from '../../../mcp/broker-client.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { StopLedger } from '../../../mcp/stop-ledger.mjs';
import { McpTestClient } from '../../mcp-test-client.mjs';
import { REPO_ROOT } from './gate-lib.mjs';
import { buildZeroInjectionEnv } from './prod-entry-framework.mjs';

const run = promisify(execFile);
const prefix = 'windows_computer_use_';
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-broker-equivalence-'));
const app = path.join(root, 'app');
const page = http.createServer((_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end('<title>Offline workspace</title><button>Synthetic page</button>');
});
const windows = process.platform === 'win32';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKb0AAAAASUVORK5CYII=', 'base64');
const regressions = [];
process.env.NODE_ENV = 'test';

async function until(read, label) {
  const end = performance.now() + 12000;
  do {
    const result = await read();
    if (result) return result;
    await delay(100);
  } while (performance.now() < end);
  assert.fail(label);
}

async function regression(label, check) {
  try { await check(); }
  catch (error) { regressions.push(new Error(label, { cause: error })); }
}

async function disconnectBridge(client, env) {
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
    "$bridges = @(Get-CimInstance Win32_Process -Filter \"(Name='wcu-ipc-netfx.exe' OR Name='powershell.exe') AND ParentProcessId=$env:WCU_FIXTURE_FRONTEND\" |",
    '  Where-Object { ($_.Name -eq "wcu-ipc-netfx.exe" -or $_.CommandLine -like "*win-ipc-bridge.ps1*") -and $_.CommandLine -like "* -Action connect *" })',
    'if ($bridges.Count -ne 1) { throw "Expected one Broker client bridge" }',
    'Stop-Process -Id $bridges[0].ProcessId -ErrorAction Stop',
    '$bridges[0].ProcessId',
  ].join('\n')], {
    env: { ...env, WCU_FIXTURE_FRONTEND: String(client.child.pid) }, windowsHide: true,
  });
  assert.match(stdout.trim(), /^[1-9]\d*$/);
}

async function exercise(mode, count, cliFile = false) {
  const data = path.join(root, mode + count + (cliFile ? '-cli' : ''));
  await mkdir(data);
  await writeFile(path.join(data, 'synthetic.png'), png);
  const env = buildZeroInjectionEnv(data, {
    WCU_M2_FIXTURE_DIR: data, WCU_BROKER_MODE: mode, WCU_BROWSER_LANE: 'on',
    WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_ATTACH_USER: '0', WCU_TOOL_MODE: 'full',
    WCU_TEST_HELD_LIMIT_MS: '250', WCU_TEST_FULLSCREEN_LIMIT_MS: '250',
  });
  const fixture = env.WCU_TEST_NATIVE_FIXTURE;
  const configFile = path.join(data, 'config.json');
  // Support a dedicated Chromium build on development machines and CI.
  // The fixture still owns its profile, data directory and headless process.
  const binary = process.env.WCU_BROWSER_APP === 'custom' && process.env.WCU_BROWSER_EXE;
  if (binary) assert.ok(path.isAbsolute(binary) && existsSync(binary), 'Expected an absolute test browser executable');
  const config = { computerUseEnabled: windows, desktopTarget: 'quiet', imageMode: cliFile ? 'inline' : 'file',
    browser: { enabled: true, visible: false, attachUser: false, ...(binary && { app: 'custom', path: binary }) },
    policy: { stopLatchUntilResume: true }, privacy: { discovery: 'native' } };
  const argv = ['--config', configFile, ...(cliFile ? ['--image-mode', 'file'] : [])];
  await writeFile(configFile, JSON.stringify(config));
  const phase = value => writeFile(path.join(data, 'phase.txt'), value);
  await phase('discovery');
  const startup = loadStartup({ argv, env });
  const identity = await resolveBrokerIdentity({ env });
  const files = brokerFiles(startup.paths, identity);
  const ledger = windows ? new StopLedger({ controlRoot: startup.paths.controlRoot, fixture, env, stopLatchUntilResume: true }) : null;
  const ledgerFile = path.join(startup.paths.controlRoot, 'computer-use-mcp-control-' + fixture, 'stop-ledger.json');
  const imageOverride = index => index === 0 ? undefined : index % 2 ? 'inline' : 'file';
  const clients = Array.from({ length: count }, (_, index) => new McpTestClient(process.execPath,
    [path.join(app, 'mcp', 'server.mjs'), ...argv], { cwd: data, env: {
      ...env, ...(imageOverride(index) && { WCU_IMAGE_MODE: imageOverride(index) }),
    } }));
  const request = async (client, tool, args, timeout) => {
    try {
      if (!timeout) return await client.call(prefix + tool, args);
      return await client.request('tools/call', { name: prefix + tool, arguments: args }, timeout);
    } catch (cause) {
      throw new Error(`${mode} client ${clients.indexOf(client) + 1}/${count} ${tool}: ${cause.message}`, { cause });
    }
  };
  const call = async (client, tool, args = {}, code) => {
    const reply = await request(client, tool, args, 25000);
    const text = reply.content[0].text;
    if (code) {
      assert.equal(reply.isError, true, text);
      assert.match(text, new RegExp('^' + code + '\\b'));
      return code;
    }
    assert.equal(reply.isError, undefined, tool + ' → ' + text + '\n' + client.stderr);
    return JSON.parse(text);
  };
  const checkScreenshot = async (client, imageMode) => {
    const screenshot = await request(client, 'screenshot', { nativeWindowHandle: 42 });
    assert.equal(screenshot.isError, undefined, screenshot.content[0].text);
    const { screenshot: { width, height, mimeType, delivery, path: imagePath } } = JSON.parse(screenshot.content[0].text);
    assert.deepEqual({ width, height, mimeType }, { width: 1, height: 1, mimeType: 'image/png' });
    assert.equal(imagePath, path.join(data, 'synthetic.png'));
    if (imageMode === 'file') {
      assert.equal(delivery, 'file');
      assert.equal(screenshot.content.length, 1);
      assert.deepEqual(await readFile(imagePath), png);
    } else {
      assert.equal(screenshot.content[1]?.type, 'image', 'Expected inline PNG content');
      assert.deepEqual(Buffer.from(screenshot.content[1].data, 'base64'), png);
    }
  };
  const connect = transportInfo => createConfiguredDomainAdapter({ startup: loadStartup({ argv, env }), identity, env, existingOnly: true,
    transportInfo: { principal: 'local-user:' + identity.identityKey, connectionId: randomUUID(), ...transportInfo } });
  const observations = [];
  const workTabs = [];
  let admin;
  try {
    await Promise.all(clients.map(client => client.init(15000)));
    await Promise.all(clients.map(client => client.request('tools/list', {})));
    assert.equal(existsSync(files.generation), false);
    const scope = { browserSession: 'WorkCase' };
    for (const [index, client] of clients.entries()) {
      const observation = {};
      const health = await until(async () => {
        const result = await call(client, 'health');
        if (windows && result.desktopBusy && result.desktopProbe === 'deferred') return null;
        return result;
      }, 'Desktop fixture stayed busy before the first health probe');
      assert.equal(health.computerUseEnabled, windows);
      if (windows) assert.equal(health.syntheticWorker, true);
      observation.health = { ok: health.ok, syntheticWorker: health.syntheticWorker, workMode: health.workMode,
        browserEnabled: health.browserEnabled };

      const opened = await call(client, 'set_value', { ...scope, elementId: 'agent:new-tab',
        value: 'http://127.0.0.1:' + page.address().port + '/' });
      assert.ok(opened.opened?.id);
      workTabs.push(opened.opened.id);
      const listing = await until(async () => {
        const result = await call(client, 'list_windows', scope);
        return result.desktopSkipped === 'busy' ? null : result;
      }, 'Desktop fixture stayed busy before the first discovery');
      assert.ok(Array.isArray(listing.browserLane?.browsers), 'Mixed discovery must include the frontend browser workspace');
      if (windows) assert.equal(listing.windows[0]?.nativeWindowHandle, 42);
      const tabs = listing.browserLane.browsers.flatMap(browser => browser.tabs.map(tab => tab.id));
      assert.deepEqual(tabs, [opened.opened.id]);
      observation.listing = { windows: listing.windows, workspaceTabs: tabs.length };
      observation.browser = (await call(client, 'health')).browserLane.agent.state;

      if (windows) {
        await regression(`${mode}/${count} image mode (${cliFile ? 'CLI' : imageOverride(index) ? 'environment' : 'config'})`,
          () => checkScreenshot(client, imageOverride(index) ?? 'file'));
        const target = { nativeWindowHandle: 42, x: 2, y: 3 };
        await phase('held');
        const held = await call(client, 'click', target, 'WCU_USER_INPUT_HELD');
        await phase('fullscreen');
        const fullscreen = await call(client, 'click', target, 'WCU_USER_FULLSCREEN');
        await phase('upgrade');
        const upgrade = await call(client, 'click', { nativeWindowHandle: 42, elementId: 'fixture-control' });
        assert.equal(upgrade.userInputChecked, true);
        observation.quiet = { held, fullscreen, upgraded: upgrade.sent };

        const stopped = await ledger.publish('equivalence-test');
        assert.equal(JSON.parse(await readFile(ledgerFile, 'utf8')).reportedBy, null);
        const afterStop = await call(client, 'health');
        const windowsAfterStop = await call(client, 'list_windows', scope);
        assert.equal(afterStop.desktopStopped, true);
        assert.equal(windowsAfterStop.desktopSkipped, 'stopped');
        assert.ok(Array.isArray(windowsAfterStop.browserLane?.browsers),
          'Read-only browser discovery after stop: ' + JSON.stringify(windowsAfterStop.browserLane));
        assert.deepEqual(windowsAfterStop.browserLane.browsers.flatMap(browser => browser.tabs.map(tab => tab.id)), tabs);
        assert.equal(JSON.parse(await readFile(ledgerFile, 'utf8')).reportedBy, null);
        const denied = await call(client, 'click', target, 'COMPUTER_USE_STOPPED_BY_USER');
        assert.ok(JSON.parse(await readFile(ledgerFile, 'utf8')).reportedBy);
        await ledger.resume(stopped.stopGeneration);
        await until(async () => !(await call(client, 'health')).desktopStopped, 'Resume was not projected to health');
        await phase('resumed');
        const resumed = await call(client, 'click', target);
        assert.equal(resumed.sent, true);
        observation.stop = { health: afterStop.desktopStopped, listing: windowsAfterStop.desktopSkipped, denied, resumed: resumed.sent };
      }
      observations.push(observation);
    }
    await writeFile(configFile, JSON.stringify({ ...config, imageMode: cliFile ? 'file' : 'inline',
      privacy: { discovery: 'anonymous' } }));
    for (const [index, client] of clients.entries()) {
      const updated = await until(async () => {
        const reply = await request(client, 'list_windows', { browserSession: 'WorkCase' });
        if (reply.isError) {
          assert.match(reply.content[0].text, /^WCU_(?:BROKER_CONFIG_STALE|DESKTOP_SWITCHING)\b/);
          return null;
        }
        const listed = JSON.parse(reply.content[0].text);
        if (listed.desktopSkipped || windows && listed.windows[0]?.nativeWindowHandle !== 42) return null;
        const tabs = listed.browserLane.browsers.flatMap(browser => browser.tabs);
        return tabs.length === 1 && Object.keys(tabs[0]).length === 1 ? listed : null;
      }, 'Hot privacy projection never reached the production frontend');
      assert.ok(updated.windows.every(window => window.title === undefined && window.processId === undefined));
      observations[index].hotConfig = updated.windows;
      if (windows) await regression(`${mode}/${count} hot image mode`,
        () => checkScreenshot(client, imageOverride(index) ?? (cliFile ? 'file' : 'inline')));
    }
    if (count > 1) {
      // All client connections and anonymous workspaces have survived the
      // same hot update. Read them concurrently, then release the renderers
      // before launching the OS inspection process. Keep the clients alive.
      const parallel = await Promise.all(clients.map((client, index) =>
        call(client, 'find', { ...scope, browserTab: workTabs[index], query: 'Synthetic page', controlType: 'Button' })));
      for (const result of parallel) assert.equal(result.results[0]?.name, 'Synthetic page');
      await Promise.all(clients.map(client => call(client, 'close_window', scope)));
    }
    if (windows) {
      const logs = (await readdir(data)).filter(file => /^(probe|worker)-\d+\.log$/.test(file));
      const dispatches = (await Promise.all(logs.map(file => readFile(path.join(data, file), 'utf8')))).join('\n');
      assert.doesNotMatch(dispatches, /^(?:held|fullscreen) click$/m);
      assert.equal((dispatches.match(/^upgrade click$/gm) ?? []).length, count * 2);
      assert.equal((dispatches.match(/^resumed click$/gm) ?? []).length, count);
      assert.match(dispatches, /^upgrade revalidate_target$/m);
      if (mode === 'auto') {
        const frontendPids = clients.map(client => client.child.pid).join(',');
        const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Filter \"Name='powershell.exe' OR Name='wcu-control-netfx.exe'\" | Where-Object { " +
          '$_.ParentProcessId -in ($env:WCU_FIXTURE_FRONTENDS -split ",") -and $_.CommandLine -like "*-Role stop *" } | ForEach-Object ProcessId',
        ], { env: { ...env, WCU_FIXTURE_FRONTENDS: frontendPids }, windowsHide: true });
        assert.equal(stdout.trim(), '', 'Broker mode started an additional frontend StopLedger');
        if (cliFile) {
          const [client] = clients;
          const status = connect({ transport: 'local-control' });
          try {
            const before = await status.diagnostics();
            const sameGeneration = current => {
              assert.equal(current.brokerPid, before.brokerPid);
              assert.equal(current.brokerGeneration, before.brokerGeneration);
            };
            // Send stale wall-clock metadata through the authenticated production wire.
            await regression('Broker deadline with a sender clock behind the receiver', async () => {
              const connectionId = randomUUID();
              const principal = 'local-user:' + identity.identityKey;
              const sender = connect({ transport: 'stdio-legacy', connectionId, principal });
              try {
                const attached = await sender.attach();
                const { snapshot } = await sender.subscribeStop(() => {});
                const result = await sender.request('desktop', 'tool.call', {
                  name: prefix + 'click', arguments: { nativeWindowHandle: 42, x: 2, y: 3 }, grants: null,
                  sessionCapabilities: { computerUse: true, browser: false },
                }, {
                  ...attached, principal, connectionId, browserSession: null, requestId: 'clock-skew',
                  turnId: null, trustedTurn: false, stopGeneration: snapshot.stopGeneration,
                  deadlineMs: Date.now() - 10000, deadlineMonoMs: performance.now() + 5000,
                });
                assert.equal(result.isError, undefined, result.content[0].text);
                assert.equal(JSON.parse(result.content[0].text).sent, true);
              } finally { await sender.close(); }
            });
            await regression('Same-generation reconnect observes stop and resume while disconnected', async () => {
              const target = { nativeWindowHandle: 42, x: 2, y: 3 };
              const monitor = connect({ transport: 'stdio-legacy' });
              try {
                let state;
                await monitor.subscribeStop(snapshot => { state = snapshot; });
                await disconnectBridge(client, env);
                const stopped = await ledger.publish('disconnected-frontend');
                await until(() => state?.latched && state.stopGeneration === stopped.stopGeneration, 'Broker did not latch');
                assert.equal((await call(client, 'health')).desktopStopped, true);
                await call(client, 'click', target, 'COMPUTER_USE_STOPPED_BY_USER');
                await disconnectBridge(client, env);
                await ledger.resume(stopped.stopGeneration);
                await until(() => state?.latched === false, 'Broker did not resume');
                assert.equal((await call(client, 'health')).desktopStopped, undefined);
                assert.equal((await call(client, 'click', target)).sent, true);
                sameGeneration(await status.diagnostics());
              } finally { await monitor.close(); }
            });
            await regression('Same-generation reconnect observes the committed shared configuration', async () => {
              // The frontend is disconnected before the new revision is published.
              await disconnectBridge(client, env);
              await writeFile(configFile, JSON.stringify(config));
              const committed = await until(async () => {
                const current = await status.diagnostics();
                return current.configRevision > before.configRevision && current;
              }, 'Broker did not commit configuration while the frontend was disconnected');
              sameGeneration(committed);
              // Mixed discovery can legitimately skip a busy desktop. Check
              // the very first completed read, never retry a missing title.
              const listing = await until(async () => {
                const result = await call(client, 'list_windows', scope);
                return result.desktopSkipped === 'busy' ? null : result;
              }, 'Desktop fixture stayed busy after the configuration change');
              assert.equal(listing.desktopSkipped, undefined);
              assert.equal(listing.windows[0]?.nativeWindowHandle, 42);
              assert.equal(listing.windows[0]?.title, 'Synthetic window');
              await checkScreenshot(client, 'file');
              sameGeneration(await status.diagnostics());
            });
            const tree = treeDeltaBase => call(client, 'accessibility_tree', { ...scope, nativeWindowHandle: 42, treeDeltaBase });
            const first = await tree('start');
            assert.equal((await tree(first.treeId)).delta.fallback, undefined);
            await call(client, 'close_window', scope);
            assert.ok((await tree(first.treeId)).delta.fallback, 'Closing the workspace retained its Broker tree cache');
          } finally { await status.close(); }
        }
      }
    }
    return observations;
  } catch (error) {
    console.error(mode + '/' + count, error);
    throw error;
  } finally {
    await Promise.allSettled(clients.map(client => client.closeAsync(5000)));
    await ledger?.close();
    if (mode === 'auto' && existsSync(files.descriptor)) {
      const owner = JSON.parse(await readFile(files.descriptor, 'utf8'));
      admin = connect({ transport: 'local-control' });
      try { assert.equal((await admin.shutdown()).closed, true); }
      finally { await admin.close(); }
      await until(async () => !existsSync(files.descriptor) &&
        (windows ? (await probeWindowsProcess({ ...owner, env })).state === 'dead' : !posixProcess(owner.pid)),
      'Broker did not release its endpoint and exit');
    }
  }
}

try {
  await mkdir(app);
  await Promise.all(['mcp', 'scripts', 'extension', 'docs/wiki', 'package.json'].map(name =>
    cp(path.join(REPO_ROOT, name), path.join(app, name), { recursive: true })));
  await cp(path.join(REPO_ROOT, 'test/m2/integration/desktop-fixture.ps1'), path.join(app, 'scripts/windows-uia.ps1'));
  await new Promise(resolve => page.listen(0, '127.0.0.1', resolve));
  const [direct] = await exercise('off', 1);
  const [directCli] = await exercise('off', 1, true);
  assert.deepEqual(directCli, direct);
  if (!windows) {
    // With the desktop component disabled this still verifies the real browser
    // workspace and hot configuration paths. Native coverage runs on Windows.
    assert.equal(direct.health.syntheticWorker, undefined);
  }
  const [autoCli] = await exercise('auto', 1, true);
  assert.deepEqual(autoCli, direct);
  for (const observation of await exercise('auto', 4)) assert.deepEqual(observation, direct);
  if (regressions.length) throw new AggregateError(regressions, 'Production Broker regressions');
  console.log(JSON.stringify({ passed: true, toolsCallEquivalence: true, counts: [1, 1, 1, 4],
    desktop: windows ? 'isolated-powershell-fixture' : 'disabled' }));
} finally {
  page.closeAllConnections();
  await new Promise(resolve => page.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
}
