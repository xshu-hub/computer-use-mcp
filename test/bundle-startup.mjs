// Standalone package startup fixture.
// Copies ONLY the shipped package.json:files manifest into an isolated path
// with spaces and ZERO node_modules, then runs the package entry via Node and
// (when installed) Electron in ELECTRON_RUN_AS_NODE=1 mode against a
// deterministic synthetic PowerShell worker (zero desktop side effects).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TOOL_NAMES } from '../mcp/catalog.mjs';
import { createLegacyProtocol } from '../mcp/protocol.mjs';
import { McpTestClient, disableDesktopForOfflineHealth } from './mcp-test-client.mjs';

const checkout = fileURLToPath(new URL('../', import.meta.url));

const SYNTHETIC_UIA = `param([switch]$Persistent)
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $request = $line | ConvertFrom-Json
  if ($request.action -notin @('list_windows', 'wait')) { throw 'Unexpected fixture action' }
  if ($request.action -eq 'wait') { Start-Sleep -Milliseconds 1 }
  [Console]::WriteLine((@{id=$request.id;ok=$true;action=$request.action;testFixture=$true} | ConvertTo-Json -Compress))
}
`;

export async function makeShippedPackageCopy() {
  const pkg = JSON.parse(await readFile(path.join(checkout, 'package.json'), 'utf8'));
  const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-bundle-startup-'));
  const installed = path.join(root, 'install with spaces', 'computer-use-mcp');
  await mkdir(installed, { recursive: true });
  await cp(path.join(checkout, 'package.json'), path.join(installed, 'package.json'));
  for (const rel of pkg.files || []) {
    const src = path.join(checkout, rel);
    if (!existsSync(src)) continue;
    const dst = path.join(installed, rel);
    await mkdir(path.dirname(dst), { recursive: true });
    await cp(src, dst);
  }
  assert.equal(existsSync(path.join(installed, 'node_modules')), false, 'Shipped copy must have zero node_modules');
  await writeFile(path.join(installed, 'scripts', 'windows-uia.ps1'), '\ufeff' + SYNTHETIC_UIA, 'utf8');
  return { root, installed, pkg };
}

async function resolveElectronBinary() {
  try {
    const mod = await import('electron');
    const exe = typeof mod.default === 'string' ? mod.default : null;
    if (exe && existsSync(exe)) return exe;
  } catch {}
  return null;
}

export async function probeStandaloneEntry({ command, serverPath, cwd, extraEnv = {}, expectedVersion }) {
  const started = performance.now();
  const stagesMs = {};
  async function timed(name, fn) {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      stagesMs[name] = Math.round((performance.now() - t0) * 100) / 100;
    }
  }

  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(?:WCU_|NODE_OPTIONS$|ELECTRON_RUN_AS_NODE$)/i.test(k)),
  );
  const env = {
    ...baseEnv,
    NODE_ENV: 'test',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_TEST_LEGACY_BACKEND: '1',
    WCU_BROKER_MODE: 'off',
    WCU_INDICATOR: '0',
    WCU_BROWSER_LANE: 'off',
    WINDOWS_CU_POWERSHELL: process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe',
    ...extraEnv,
  };

  const client = new McpTestClient(command, [serverPath], { cwd, env });
  try {
    const init = await timed('connect', () => client.init(15000));
    assert.equal(init.serverInfo.name, 'computer-use-mcp');
    assert.equal(init.serverInfo.version, expectedVersion);

    const list = await timed('listTools', () => client.request('tools/list', {}, 15000));
    assert.equal(list.tools.length, TOOL_NAMES.length);

    const enabled = await timed('enable', () =>
      client.call('windows_computer_use_tools', { operation: 'enable', names: ['health', 'list_windows', 'wait'] }),
    );
    assert.notEqual(enabled.isError, true, JSON.stringify(enabled));

    const worker = await timed('worker', () => client.call('windows_computer_use_list_windows', {}));
    assert.equal(JSON.parse(worker.content[0].text).testFixture, true);
    assert.ok(stagesMs.worker < 10000, `Synthetic worker exceeded 10000ms: ${stagesMs.worker}ms`);
    await disableDesktopForOfflineHealth(client, env, { requireSameProcess: true });
    const healthReply = await timed('health', () => client.call('windows_computer_use_health', {}));
    assert.notEqual(healthReply.isError, true, JSON.stringify(healthReply));
    const health = JSON.parse(healthReply.content[0].text);
    assert.equal(health.ok, true);
    assert.equal(health.computerUseEnabled, false);

    const waitReply = await timed('wait', () => client.call('windows_computer_use_wait', { milliseconds: 1 }));
    assert.notEqual(waitReply.isError, true, JSON.stringify(waitReply));

    const resources = await timed('listResources', () => client.request('resources/list', {}, 15000));
    assert.equal(resources.resources.length, 7);
    assert.equal(client.invalidStdoutLines, 0);

    return {
      connected: true,
      serverInfo: init.serverInfo,
      protocolVersion: init.protocolVersion,
      toolCount: list.tools.length,
      resourceCount: resources.resources.length,
      healthOk: true,
      waitOk: true,
      zeroNodeModules: true,
      singleProcessStdio: true,
      elapsedMs: Math.round(performance.now() - started),
      stagesMs,
    };
  } finally {
    await client.closeAsync(2000);
  }
}

async function main() {
  const suiteStarted = performance.now();
  const fixture = await makeShippedPackageCopy();
  try {
    const serverPath = path.join(fixture.installed, fixture.pkg.bin['computer-use-mcp']);
    const electronExe = await resolveElectronBinary();
    const runtimes = [
      { name: 'node', command: process.execPath, extraEnv: {} },
      { name: 'node-electron-flag', command: process.execPath, extraEnv: { ELECTRON_RUN_AS_NODE: '1' } },
    ];
    if (electronExe) {
      runtimes.push({ name: 'electron-run-as-node', command: electronExe, extraEnv: { ELECTRON_RUN_AS_NODE: '1' } });
    }

    const results = [];
    for (const rt of runtimes) {
      const dataDir = path.join(fixture.root, `${rt.name}-data`);
      await mkdir(dataDir, { recursive: true });
      const outcome = await probeStandaloneEntry({
        command: rt.command,
        serverPath,
        cwd: dataDir,
        expectedVersion: fixture.pkg.version,
        extraEnv: {
          ...rt.extraEnv,
          TEMP: dataDir,
          TMP: dataDir,
          WCU_DATA_DIR: dataDir,
        },
      });
      results.push({ runtime: rt.name, ...outcome });
    }

    // Only modify the disposable copy, after the normal launch checks. Tool
    // discovery must work before the progress tracker or case executor runs.
    for (const name of ['test-cases.mjs', 'progress-summary.mjs']) {
      const file = path.join(fixture.installed, 'mcp', name);
      assert.ok(existsSync(file), name + ' must ship in the package');
      await appendFile(file, '\nthrow new Error("Unexpected eager initialization of ' + name + '");\n');
    }
    await import(pathToFileURL(serverPath).href);
    const { createServerConnection } = await import(pathToFileURL(path.join(fixture.installed, 'mcp', 'server.mjs')).href);
    const app = createServerConnection();
    const protocol = createLegacyProtocol(app);
    try {
      const reply = await protocol.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
      assert.ok(reply.result?.tools.length > 0, JSON.stringify(reply.error));
    } finally {
      protocol.close();
      await app.close();
    }

    const report = {
      passed: true,
      discoveryDeferred: true,
      suite: 'bundle-startup',
      version: fixture.pkg.version,
      zeroRuntimeDependencies: true,
      electronBinaryTested: Boolean(electronExe),
      durationMs: Math.round(performance.now() - suiteStarted),
      results,
    };
    console.log(JSON.stringify(report));
  } finally {
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
