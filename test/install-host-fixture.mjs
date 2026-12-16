// Offline standalone release tarball installation, config generation, and
// stdio verification fixture.
// Never touches user profiles or network registries. Zero desktop input.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpTestClient, disableDesktopForOfflineHealth } from './mcp-test-client.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

function parseArgs(argv) {
  let targetDir = null;
  let tarball = null;
  let selfTest = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--self-test') selfTest = true;
    else if (arg === '--dir' && argv[i + 1]) targetDir = argv[++i];
    else if (arg === '--tarball' && argv[i + 1]) tarball = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node test/install-host-fixture.mjs [--self-test] [--dir <abs-empty-dir>] [--tarball <tgz>]');
      process.exit(0);
    } else if (!arg.startsWith('--') && !targetDir) {
      targetDir = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { targetDir, tarball, selfTest: selfTest || !targetDir };
}

function packTarball(destDir) {
  const npmCli = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const packed = existsSync(npmCli)
    ? spawnSync(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', destDir], {
        cwd: REPO_ROOT,
        windowsHide: true,
        encoding: 'utf8',
      })
    : spawnSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', destDir], {
        cwd: REPO_ROOT,
        windowsHide: true,
        shell: process.platform === 'win32',
        encoding: 'utf8',
      });
  if (packed.error || packed.status !== 0) {
    throw new Error(packed.error?.message || packed.stderr || 'npm pack failed');
  }
  const parsed = JSON.parse(packed.stdout);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  return {
    tarballPath: path.join(destDir, entry.filename),
    filename: entry.filename,
    size: entry.size,
    fileCount: entry.entryCount ?? entry.files?.length ?? 0,
  };
}

function extractTarball(tarballPath, targetDir) {
  const tarCmd = process.platform === 'win32' ? 'tar.exe' : 'tar';
  const res = spawnSync(tarCmd, ['-xzf', tarballPath, '-C', targetDir], {
    windowsHide: true,
    encoding: 'utf8',
  });
  if (res.error || res.status !== 0) {
    throw new Error(res.error?.message || res.stderr || 'tar extract failed');
  }
}

export async function runInstallHostFixture({ targetDir = null, tarball = null, selfTest = true } = {}) {
  const started = performance.now();
  let ownedDir = false;
  let installRoot = targetDir;

  if (installRoot) {
    if (!path.isAbsolute(installRoot)) {
      throw new Error('Pass an absolute empty directory for --dir');
    }
    const existing = await readdir(installRoot).catch((err) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    if (existing.length > 0) {
      throw new Error(`Refusing to overwrite non-empty directory: ${installRoot}`);
    }
    await mkdir(installRoot, { recursive: true });
  } else {
    installRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-offline-install-'));
    ownedDir = true;
  }

  const packStage = await mkdtemp(path.join(os.tmpdir(), 'wcu-pack-stage-'));
  try {
    const packInfo = tarball
      ? { tarballPath: path.resolve(tarball), filename: path.basename(tarball), externalTarball: true }
      : packTarball(packStage);

    extractTarball(packInfo.tarballPath, installRoot);
    const packageDir = path.join(installRoot, 'package');
    const pkg = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));
    const serverPath = path.join(packageDir, pkg.bin['computer-use-mcp']);
    assert.ok(existsSync(serverPath), `Extracted server entry missing: ${serverPath}`);
    assert.equal(existsSync(path.join(packageDir, 'node_modules')), false, 'Offline release must run without node_modules');

    // Generate sample standalone client configuration pointing at extracted entry.
    const clientConfig = {
      mcpServers: {
        'computer-use': {
          command: process.execPath,
          args: [serverPath],
        },
      },
    };
    const configFilePath = path.join(installRoot, 'mcp-config.json');
    await writeFile(configFilePath, JSON.stringify(clientConfig, null, 2) + '\n', 'utf8');

    // Boot extracted package over stdio in an isolated temp data directory.
    const dataDir = path.join(installRoot, 'data');
    await mkdir(dataDir, { recursive: true });
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(?:WCU_|NODE_OPTIONS$)/i.test(k)),
    );
    const env = {
      ...baseEnv,
      NODE_ENV: 'test',
      WCU_DATA_DIR: dataDir,
      WCU_RUN_LIVE_DESKTOP: process.env.WCU_RUN_LIVE_DESKTOP === '1' ? '1' : '0',
      WCU_BROWSER_EXTENSION_SETUP: '0',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_TEST_NATIVE_FIXTURE: randomBytes(16).toString('hex'),
      WCU_INDICATOR: '0',
      WCU_BROWSER_LANE: 'off',
    };
    const client = new McpTestClient(clientConfig.mcpServers['computer-use'].command, clientConfig.mcpServers['computer-use'].args, {
      cwd: dataDir, env,
    });
    let healthStatus = 'skipped';
    let toolsCount = 0;
    let resourcesCount = 0;
    try {
      const init = await client.init(15000);
      assert.equal(init.serverInfo.version, pkg.version);
      const { tools } = await client.request('tools/list', {}, 15000);
      toolsCount = tools.length;
      assert.equal(toolsCount, 26);
      const { resources } = await client.request('resources/list', {}, 15000);
      resourcesCount = resources.length;
      assert.equal(resourcesCount, 7);
      for (const { uri } of resources) {
        const read = await client.request('resources/read', { uri }, 15000);
        assert.ok(read.contents[0].text.length > 0, uri);
      }
      if (process.platform === 'win32') {
        if (process.env.WCU_RUN_LIVE_DESKTOP !== '1') await disableDesktopForOfflineHealth(client, env);
        const healthRes = await client.call('windows_computer_use_health', {});
        assert.notEqual(healthRes.isError, true, JSON.stringify(healthRes));
        const health = JSON.parse(healthRes.content[0].text);
        assert.equal(health.ok, true);
        if (process.env.WCU_RUN_LIVE_DESKTOP !== '1') assert.equal(health.computerUseEnabled, false);
        healthStatus = 'ok';
      }
      assert.equal(client.invalidStdoutLines, 0);
    } finally {
      await client.closeAsync(2000);
    }

    return {
      passed: true,
      suite: 'install-host-fixture',
      version: pkg.version,
      tarball: packInfo.filename,
      zeroNodeModules: true,
      tools: toolsCount,
      resources: resourcesCount,
      health: healthStatus,
      keptDirectory: ownedDir && selfTest ? null : installRoot,
      durationMs: Math.round(performance.now() - started),
    };
  } finally {
    await rm(packStage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    if (ownedDir && selfTest) {
      await rm(installRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const opts = parseArgs(process.argv.slice(2));
  const report = await runInstallHostFixture(opts);
  console.log(JSON.stringify(report));
}
