// Zero-injection production entry gate framework for M2-PROD-ENTRY & M3-PROD-ENTRY (Workflow G).
// Enforces docs/impl/workplan-m2m3.md §4 (M2-PROD-ENTRY / M3-PROD-ENTRY):
//   - Exercises real CLI (mcp/cli.mjs), direct stdio (mcp/server.mjs), and HTTP entrypoints
//     from BOTH source tree AND offline-extracted release tarball (zero node_modules).
//   - Strictly forbids deps.* injection, NODE_OPTIONS module hooks (--import/--loader/--require),
//     or synthetic handler swaps.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { McpTestClient, disableDesktopForOfflineHealth } from '../../mcp-test-client.mjs';
import { REPO_ROOT, hashFileSha256, packTarballTo, probeRequiredFiles, runSubprocess } from './gate-lib.mjs';

export const M2_PROD_ENTRY_MODULES = Object.freeze([
  'mcp/app-runtime.mjs',
  'mcp/management-service.mjs',
  'mcp/broker.mjs',
  'mcp/mcp-http.mjs',
  'mcp/cli-commands/http.mjs',
  'mcp/cli-commands/doctor.mjs',
]);

export const M3_PROD_ENTRY_MODULES = Object.freeze([
  'mcp/management-ui.mjs',
  'mcp/cli-commands/ui.mjs',
  'mcp/cli-commands/update.mjs',
]);

const FORBIDDEN_INJECTION_ENV_KEYS = [
  'NODE_OPTIONS',
  'WCU_TEST_LEGACY_BACKEND',
  'WCU_TEST_DEPS',
  'WCU_MOCK_MODULE',
  'WCU_LEARNING_REVIEWER',
];

export function assertZeroInjectionEnv(env) {
  for (const key of FORBIDDEN_INJECTION_ENV_KEYS) {
    if (env[key] !== undefined && env[key] !== '') {
      throw new Error(`Zero-injection violation: forbidden env key "${key}" is set`);
    }
  }
  return { zeroInjection: true };
}

export function buildZeroInjectionEnv(dataDir, overrides = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(?:WCU_|NODE_OPTIONS$|ELECTRON_RUN_AS_NODE$)/i.test(key),
    ),
  );
  const env = {
    ...base,
    NODE_ENV: 'test',
    WCU_DATA_DIR: dataDir,
    WCU_RUN_LIVE_DESKTOP: '0',
    WCU_BROWSER_EXTENSION_SETUP: '0',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_TEST_NATIVE_FIXTURE: randomBytes(16).toString('hex'),
    WCU_INDICATOR: '0',
    WCU_BROWSER_LANE: 'off',
    ...overrides,
  };
  assertZeroInjectionEnv(env);
  return env;
}

export function assertTarballZeroNodeModules(extractedPackageDir) {
  assert.ok(existsSync(path.join(extractedPackageDir, 'package.json')), 'Extracted package.json missing');
  assert.equal(
    existsSync(path.join(extractedPackageDir, 'node_modules')),
    false,
    `Extracted release package must contain zero node_modules: ${extractedPackageDir}`,
  );
  return { zeroNodeModules: true };
}

function extractTarball(tarballPath, destDir) {
  const tarCmd = process.platform === 'win32' ? 'tar.exe' : 'tar';
  const res = spawnSync(tarCmd, ['-xzf', tarballPath, '-C', destDir], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 60000,
  });
  if (res.error || res.status !== 0) {
    throw new Error(res.error?.message || res.stderr || 'tar extract failed');
  }
}

export async function runZeroInjectionStdioProbe({
  entryPath,
  args = [],
  dataDir,
  expectedVersion,
  expectTools = 26,
  expectWikiResources = 6,
}) {
  await mkdir(dataDir, { recursive: true });
  const env = buildZeroInjectionEnv(dataDir);
  const client = new McpTestClient(process.execPath, [entryPath, ...args], { cwd: dataDir, env });
  try {
    const init = await client.init(15000);
    assert.equal(init.serverInfo.version, expectedVersion);
    const { tools } = await client.request('tools/list', {}, 15000);
    assert.equal(tools.length, expectTools);
    const { resources } = await client.request('resources/list', {}, 15000);
    const wikiCount = resources.filter((r) => r.uri.startsWith('computer-use-mcp://wiki/')).length;
    assert.equal(wikiCount, expectWikiResources);
    if (process.platform === 'win32') {
      await disableDesktopForOfflineHealth(client, env);
      const healthRes = await client.call('windows_computer_use_health', {});
      assert.notEqual(healthRes.isError, true, JSON.stringify(healthRes));
      const health = JSON.parse(healthRes.content[0].text);
      assert.equal(health.ok, true);
      assert.equal(health.computerUseEnabled, false);
    }
    assert.equal(client.invalidStdoutLines, 0);
    return {
      ok: true,
      protocolVersion: init.protocolVersion,
      tools: tools.length,
      wikiResources: wikiCount,
    };
  } finally {
    await client.closeAsync(2000);
  }
}

export async function runZeroInjectionCliProbe({ cliPath, dataDir }) {
  await mkdir(dataDir, { recursive: true });
  const env = buildZeroInjectionEnv(dataDir);
  const commands = [
    ['workflows', 'list'],
    ['notes', 'list'],
    ['config', 'validate'],
  ];
  const outputs = {};
  for (const argv of commands) {
    const res = runSubprocess(process.execPath, [cliPath, ...argv], { cwd: dataDir, env, timeout: 30000 });
    assert.equal(res.ok, true, `CLI "${argv.join(' ')}" failed: ${res.stderr || res.stdout}`);
    outputs[argv.join(' ')] = JSON.parse(res.stdout);
  }
  return { ok: true, commandsChecked: Object.keys(outputs) };
}

export async function runZeroInjectionBaselineSuite({ root = REPO_ROOT, tarballPath = null } = {}) {
  const started = performance.now();
  const stage = await mkdtemp(path.join(os.tmpdir(), 'wcu-prod-entry-'));
  try {
    const sourcePkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    const packDest = path.join(stage, 'pack');
    await mkdir(packDest, { recursive: true });
    const packInfo = tarballPath
      ? { tarballPath: path.resolve(tarballPath), filename: path.basename(tarballPath), sha256: await hashFileSha256(tarballPath) }
      : await packTarballTo(packDest, root);
    const extractDir = path.join(stage, 'extracted');
    await mkdir(extractDir, { recursive: true });
    extractTarball(packInfo.tarballPath, extractDir);
    const pkgDir = path.join(extractDir, 'package');
    assertTarballZeroNodeModules(pkgDir);

    const results = {
      sourceServerStdio: await runZeroInjectionStdioProbe({
        entryPath: path.join(root, 'mcp', 'server.mjs'),
        dataDir: path.join(stage, 'src-server'),
        expectedVersion: sourcePkg.version,
      }),
      sourceCliStdio: await runZeroInjectionStdioProbe({
        entryPath: path.join(root, 'mcp', 'cli.mjs'),
        dataDir: path.join(stage, 'src-cli-stdio'),
        expectedVersion: sourcePkg.version,
      }),
      sourceCliCommands: await runZeroInjectionCliProbe({
        cliPath: path.join(root, 'mcp', 'cli.mjs'),
        dataDir: path.join(stage, 'src-cli-cmds'),
      }),
      tarballServerStdio: await runZeroInjectionStdioProbe({
        entryPath: path.join(pkgDir, 'mcp', 'server.mjs'),
        dataDir: path.join(stage, 'tgz-server'),
        expectedVersion: sourcePkg.version,
      }),
      tarballCliStdio: await runZeroInjectionStdioProbe({
        entryPath: path.join(pkgDir, 'mcp', 'cli.mjs'),
        dataDir: path.join(stage, 'tgz-cli-stdio'),
        expectedVersion: sourcePkg.version,
      }),
      tarballCliCommands: await runZeroInjectionCliProbe({
        cliPath: path.join(pkgDir, 'mcp', 'cli.mjs'),
        dataDir: path.join(stage, 'tgz-cli-cmds'),
      }),
    };

    return {
      passed: true,
      zeroInjection: true,
      zeroNodeModules: true,
      tarball: packInfo.filename,
      ...(packInfo.sha256 ? { packageSha256: packInfo.sha256 } : {}),
      durationMs: Math.round(performance.now() - started),
      checks: results,
    };
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

export async function runProdEntryGate({ root = REPO_ROOT, tarballPath = null, phase = 'M2' } = {}) {
  if (phase === 'M3' && !tarballPath) {
    const stage = await mkdtemp(path.join(os.tmpdir(), 'wcu-m3-prod-pack-'));
    try {
      const pack = await packTarballTo(stage, root);
      return await runProdEntryGate({ root, phase, tarballPath: pack.tarballPath });
    } finally {
      await rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  // Always run zero-injection baseline probes right now so regressions FAIL immediately.
  const baseline = await runZeroInjectionBaselineSuite({ root, tarballPath });

  const requiredModules = phase === 'M3'
    ? [...M2_PROD_ENTRY_MODULES, ...M3_PROD_ENTRY_MODULES]
    : M2_PROD_ENTRY_MODULES;
  const modeSuite = `test/m2/integration/prod-entry-${phase.toLowerCase()}-modes.mjs`;
  const probe = probeRequiredFiles([...requiredModules, modeSuite], root);

  if (!probe.allPresent) {
    return {
      status: 'PENDING_WIRING',
      wiringTarget: phase === 'M3' ? 'D1,D2,F' : 'D1,D2,A,B,C',
      reason: `Baseline source+tarball zero-injection probes PASSED; awaiting ${phase} production modules: ${probe.missing.join(', ')}.`,
      durationMs: baseline.durationMs,
      metrics: {
        frameworkReady: true,
        baselinePassed: true,
        baselineChecks: Object.keys(baseline.checks),
        packageSha256: baseline.packageSha256 ?? null,
        presentModules: probe.present,
        missingModules: probe.missing,
      },
    };
  }

  // This subprocess exercises source and extracted package modes in sequence.
  // M2 alone includes multiple browser and HTTP runs.
  // Keep each probe's deadline. Allow time for the entire Windows matrix.
  const modes = runSubprocess(process.execPath, [modeSuite, ...(tarballPath ? ['--tarball=' + tarballPath] : [])],
    { cwd: root, timeout: 420000 });
  if (!modes.ok) return { status: 'FAIL', durationMs: baseline.durationMs + modes.durationMs,
    error: modeSuite + ' (' + modes.durationMs + 'ms) ' + (modes.stderr || modes.stdout) };
  return {
    status: 'PASS',
    durationMs: baseline.durationMs + modes.durationMs,
    metrics: { ...baseline, modeSuite, modes: JSON.parse(modes.stdout) },
  };
}
