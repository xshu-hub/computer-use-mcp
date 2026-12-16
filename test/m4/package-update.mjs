// Run only on this checkout's freshly built, trusted npm tarball. All requests
// terminate inside the fixture, including those using the default mirror URLs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadStartup } from '../../mcp/config.mjs';
import { run as update } from '../../mcp/cli-commands/update.mjs';
import { DEFAULT_PACKAGE_NAME, DEFAULT_REGISTRIES, computeDirectoryDigest, extractTarballTgz } from '../../mcp/npm-update.mjs';
import { acquireUpdateLock } from '../../mcp/update-guard.mjs';
import { buildZeroInjectionEnv } from '../m2/integration/prod-entry-framework.mjs';
import { McpTestClient } from '../mcp-test-client.mjs';

const tarball = await readFile(process.argv[2]);
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu update '));
const installDir = path.join(root, 'managed');
const env = buildZeroInjectionEnv(path.join(root, 'state'), { WCU_BROKER_MODE: 'off' });
const startup = loadStartup({ argv: [], env });
const boot = async () => {
  const client = new McpTestClient(process.execPath, [path.join(installDir, 'mcp/server.mjs')], { env, cwd: root });
  try {
    await client.init(15000);
    const { tools } = await client.request('tools/list', {});
    assert.ok(tools.some(tool => tool.name === 'windows_computer_use_health'));
    return tools.map(tool => tool.name).sort();
  } finally { await client.closeAsync(5000); }
};

try {
  await mkdir(installDir);
  extractTarballTgz(tarball, installDir);
  const candidate = computeDirectoryDigest(installDir);
  const file = path.join(installDir, 'package.json');
  const pkg = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(pkg.name, DEFAULT_PACKAGE_NAME);
  // Give an isolated copy a synthetic previous version. The marker catches
  // partial installations and rollbacks that restore only package.json.
  const old = '0.0.0-fixture';
  await writeFile(file, JSON.stringify({ ...pkg, version: old }));
  await writeFile(path.join(installDir, 'previous.txt'), 'old installation');
  const previous = computeDirectoryDigest(installDir);
  const initial = await boot();

  const requests = [];
  const [official, tencent, taobao] = DEFAULT_REGISTRIES;
  const metadata = base => base + '/' + encodeURIComponent(pkg.name) + '/latest';
  const url = taobao + '/' + pkg.name + '/-/' + pkg.name.split('/').at(-1) + '-' + pkg.version + '.tgz';
  const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64');
  async function fetchImpl(input) {
    const address = String(input);
    requests.push(address);
    if (address === metadata(official)) return new Response(null, { status: 503 });
    if (address === metadata(tencent)) return new Response(null, { status: 502 });
    if (address === metadata(taobao)) return Response.json({ name: pkg.name, version: pkg.version, repository: pkg.repository, dist: { tarball: url, integrity } });
    if (address === url) return new Response(tarball);
    throw Error('Unexpected request in update fixture');
  }
  const run = (flags, policy = { check: true, auto: false }) => update({
    flags, installDir, env, fetchImpl, registries: DEFAULT_REGISTRIES,
    startup: { ...startup, config: { ...startup.config, update: policy } },
  });
  assert.equal((await run({ scheduled: true, check: true }, { check: false, auto: true })).reason, 'check_disabled');
  await assert.rejects(run({ stage: true, offline: true }), { code: 'UPDATE_OFFLINE' });
  assert.deepEqual(requests, []);
  const staged = await run({ stage: true });
  assert.equal(staged.staged, true);
  const expected = [...DEFAULT_REGISTRIES.map(metadata), url];
  assert.deepEqual(requests, expected);
  assert.deepEqual(computeDirectoryDigest(installDir), previous);
  const lock = acquireUpdateLock(installDir);
  try {
    await assert.rejects(run({ apply: true, offline: true }), { code: 'UPDATE_LOCKED' });
  } finally { lock.release(); }
  assert.deepEqual(computeDirectoryDigest(installDir), previous);
  let occupiedRootRefused = false;
  if (process.platform === 'win32') {
    // A second process keeps the real installation directory in use. The
    // filesystem probe must refuse replacement even without an updater lock.
    const holder = spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdout.write("ready")'],
      { cwd: installDir, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = once(holder, 'close');
    try {
      await once(holder, 'spawn');
      await once(holder.stdout, 'data', { signal: AbortSignal.timeout(10000) });
      await assert.rejects(run({ apply: true, offline: true }), { code: 'UPDATE_LOCKED' });
      occupiedRootRefused = true;
    } finally {
      holder.stdin.end();
      await closed;
    }
    assert.deepEqual(computeDirectoryDigest(installDir), previous);
  }
  const applied = await run({ apply: true, offline: true });
  assert.equal(applied.installedVersion, pkg.version);
  assert.equal(applied.rollbackAvailable, true);
  assert.deepEqual(computeDirectoryDigest(installDir), candidate);
  assert.deepEqual(await boot(), initial);
  const rolled = await run({ rollback: true, offline: true });
  assert.equal(rolled.restoredVersion, old);
  assert.deepEqual(computeDirectoryDigest(installDir), previous);
  assert.deepEqual(await boot(), initial);
  assert.deepEqual(requests, expected, 'offline apply and rollback must not contact a registry');
  console.log(JSON.stringify({ passed: true, version: pkg.version, syntheticPrevious: old, files: candidate.fileCount,
    simulatedMirrors: [503, 502, 200], lockRefused: true, occupiedRootRefused, offlineApply: true, rollbackVerified: true, stdioStarts: 3 }));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
