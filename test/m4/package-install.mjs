// Exercise an offline installation using the ordinary npm tarball and CLI.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { McpTestClient } from '../mcp-test-client.mjs';
import { buildZeroInjectionEnv } from '../m2/integration/prod-entry-framework.mjs';

const tarball = path.resolve(process.argv[2]);
const root = await mkdtemp(path.join(os.tmpdir(), 'cu package '));
const windows = process.platform === 'win32';
const env = buildZeroInjectionEnv(path.join(root, 'state'), windows ? {
  LOCALAPPDATA: path.join(root, 'local'), WCU_BROKER_MODE: 'auto',
} : {});
const npm = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
try {
  if (windows) await mkdir(env.LOCALAPPDATA);
  const args = ['install', ...(windows ? ['--global'] : []), '--prefix', root, '--offline', '--omit=optional', '--no-audit', '--no-fund',
    '--ignore-scripts', '--no-save', '--no-package-lock', tarball];
  const proc = existsSync(npm) ? [process.execPath, [npm, ...args]] : ['npm', args];
  const install = () => {
    const result = spawnSync(...proc, { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.doesNotMatch(result.stderr, /EBUSY|EPERM|ENOTEMPTY/);
  };
  install();
  const installed = path.join(root, 'node_modules', '@xshu', 'computer-use-mcp');
  const pkg = JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@xshu/computer-use-mcp');
  assert.deepEqual(Object.keys(pkg.bin), ['cu-mcp']);
  for (const retired of ['npm-update.mjs', 'update-guard.mjs', 'cli-commands/update.mjs']) {
    assert.ok(!existsSync(path.join(installed, 'mcp', retired)));
  }
  if (windows) {
    const module = pathToFileURL(path.join(installed, 'mcp/native-helpers.mjs')).href;
    const probe = async (local = env.LOCALAPPDATA) => {
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e',
        `import { runtimeWindowsHelper as get } from ${JSON.stringify(module)};
         console.log(JSON.stringify(['ipc','control','desktop'].map(role => get(role))))`],
      { env: { ...env, LOCALAPPDATA: local }, cwd: root, windowsHide: true, timeout: 20000 });
      return JSON.parse(stdout);
    };
    const launched = await Promise.all(Array.from({ length: 4 }, probe));
    for (const paths of launched) assert.deepEqual(paths, launched[0]);
    const [ipc, control, desktop] = launched[0];
    assert.equal(control, desktop);
    // The runner's TEMP can contain a short profile name like RUNNER~1.
    const cache = path.join(realpathSync.native(env.LOCALAPPDATA), 'computer-use-mcp', 'native-cache');
    for (const exe of [ipc, desktop]) {
      assert.ok(exe?.startsWith(cache + path.sep));
      assert.deepEqual(await readFile(exe), await readFile(path.join(installed, 'scripts/native', path.basename(exe))));
    }
    assert.ok(!(await readdir(cache)).some(file => file.startsWith('.run-')));
    const junction = path.join(root, 'LINK~1');
    await symlink(env.LOCALAPPDATA, junction, 'junction');
    assert.deepEqual(await probe(junction), [null, null, null], 'A short-looking junction must not reuse the cache');
    const unexpected = path.join(path.dirname(ipc), 'partial.txt');
    await writeFile(unexpected, 'incomplete');
    assert.equal((await probe())[0], null, 'Unexpected files must disable this native runtime');
    await rm(unexpected);
    assert.deepEqual(await probe(), launched[0]);
  }
  const cli = path.join(installed, pkg.bin['cu-mcp']);
  const help = spawnSync(process.execPath, [cli, '--help', '--all'], { env, windowsHide: true, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.doesNotMatch(help.stdout, /cu-mcp update/);
  const client = new McpTestClient(process.execPath, [cli], { env, cwd: root });
  try {
    await client.init(15000);
    const { tools } = await client.request('tools/list', {});
    assert.ok(tools.some(t => t.name === 'health'));
    if (windows) {
      // npm retires a package into the same directory on every install. A
      // locked binary can merely warn once, then fail the second reinstall.
      const wait = async () => assert.equal((await client.call('wait', { milliseconds: 1 })).isError, undefined);
      await wait();
      for (let round = 0; round < 2; round++) {
        install();
        assert.deepEqual(await readdir(path.dirname(installed)), ['computer-use-mcp']);
        await wait();
      }
    }
    console.log(JSON.stringify({ passed: true, version: pkg.version, tools: tools.length, liveReinstalls: windows ? 2 : 0 }));
  } finally { await client.closeAsync(5000); }
} finally { await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); }
