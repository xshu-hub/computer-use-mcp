// Mirror fallback and a managed install containing an external directory link.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkReleaseProject } from '../scripts/check-release-project.mjs';
import { probeReplaceable } from '../mcp/update-guard.mjs';
import {
  applyStandaloneUpdate,
  checkStandaloneUpdate,
  computeDirectoryDigest,
  managedUpdaterPaths,
  stageStandaloneUpdate,
  evaluateAutoUpdatePolicy,
  rollbackStandaloneUpdate,
} from '../mcp/npm-update.mjs';

// Standalone update check (mirror fallback) + apply (dev checkout refusal, lock check, swap & rollback).
async function testStandaloneUpdate(work) {
  const scoped = path.join(work, 'node_modules', '@xshu', 'computer-use-mcp');
  mkdirSync(scoped, { recursive: true });
  assert.deepEqual(await probeReplaceable(scoped), { ready: true, checked: true });
  assert.equal((await probeReplaceable(path.join(work, '@xshu', 'computer-use-mcp'))).checked, false);
  // 1. Mirror fallback on 429 & network failure; stops on 404.
  const seenUrls = [];
  const checkRes = await checkStandaloneUpdate({
    currentVersion: '0.1.0',
    packageName: '@xshu/computer-use-mcp',
    registries: ['https://r1.invalid', 'https://r2.invalid', 'https://r3.invalid'],
    fetchImpl: async (url) => {
      seenUrls.push(url);
      if (url.startsWith('https://r1.invalid')) throw new Error('ECONNRESET');
      if (url.startsWith('https://r2.invalid')) return { ok: false, status: 429, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ name: '@xshu/computer-use-mcp', version: '0.2.0', repository: 'git+https://github.com/xshu-hub/computer-use-mcp.git' }) };
    },
  });
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.updateAvailable, true);
  assert.equal(checkRes.latestVersion, '0.2.0');
  assert.equal(checkRes.source, 'https://r3.invalid');
  assert.equal(seenUrls.length, 3);

  const notFoundSeen = [];
  await assert.rejects(
    () => checkStandaloneUpdate({
      currentVersion: '0.1.0',
      packageName: '@xshu/computer-use-mcp',
      registries: ['https://r1.invalid', 'https://r2.invalid'],
      fetchImpl: async (url) => {
        notFoundSeen.push(url);
        return { ok: false, status: 404, json: async () => ({}) };
      },
    }),
    err => err.updateCode === 'NPM_CHECK_FAILED' && err.code === 'NPM_CHECK_FAILED'
  );
  assert.equal(notFoundSeen.length, 1, '404 stops fallback');

  // An unrelated project can have the same npm name and a newer version.
  // Refuse unknown metadata before fetching any tarball or trying a mirror.
  const local = { name: '@xshu/computer-use-mcp', version: '2.0.0', repository: { url: 'git+https://github.com/xshu-hub/computer-use-mcp.git' } };
  const unrelated = { ...local, repository: { url: 'git+https://github.com/fixture/another-project.git' } };
  const mismatch = { code: 'UPDATE_PROJECT_MISMATCH' };
  for (const manifest of [unrelated, { ...local, repository: undefined }, { ...local, name: 'computer-use-mcp' },
    { ...local, repository: local.repository.url + '/other' }]) {
    let reads = 0;
    const fetchImpl = async () => { reads++; return Response.json(manifest); };
    await assert.rejects(checkStandaloneUpdate({ currentVersion: '0.1.0', fetchImpl }), mismatch);
    assert.equal(reads, 1);
    await assert.rejects(checkReleaseProject(fetchImpl), mismatch);
  }
  await checkReleaseProject(async () => Response.json(local));
  await checkReleaseProject(async () => new Response(null, { status: 404 }));
  await assert.rejects(checkReleaseProject(async () => new Response(null, { status: 503 })), /HTTP 503/);

  const managed = path.join(work, 'wrong-project');
  mkdirSync(managed);
  const installed = path.join(managed, 'package.json');
  const before = JSON.stringify({ ...local, version: '0.1.0' });
  writeFileSync(installed, before);
  const source = { installDir: managed, targetVersion: unrelated.version };
  const stageUpdate = async directory => writeFileSync(path.join(directory, 'package.json'), JSON.stringify(unrelated));
  await assert.rejects(stageStandaloneUpdate({ ...source, stageUpdate }), mismatch);
  await assert.rejects(applyStandaloneUpdate({ ...source, stageUpdate }), mismatch);
  await assert.rejects(stageStandaloneUpdate({ ...source, manifest: { ...unrelated, dist: {} },
    fetchImpl: async () => assert.fail('no archive request expected') }), mismatch);
  // An old updater could already have a complete, digest-matching stage.
  const paths = managedUpdaterPaths(managed);
  mkdirSync(paths.stagedDir);
  await stageUpdate(paths.stagedDir);
  writeFileSync(paths.stagedReceiptFile, JSON.stringify({ version: unrelated.version,
    contentDigest: computeDirectoryDigest(paths.stagedDir).digest }));
  await assert.rejects(applyStandaloneUpdate({ ...source, fromStaged: true }), mismatch);
  assert.equal(readFileSync(installed, 'utf8'), before);

  // 2. Refuses git dev checkout
  const devDir = path.join(work, 'dev-checkout');
  mkdirSync(path.join(devDir, '.git'), { recursive: true });
  writeFileSync(path.join(devDir, 'package.json'), JSON.stringify({ name: '@xshu/computer-use-mcp', version: '0.1.0' }));
  await assert.rejects(
    () => applyStandaloneUpdate({ installDir: devDir, targetVersion: '0.2.0', stageUpdate: async () => {} }),
    err => err.code === 'DEV_CHECKOUT_UNSUPPORTED'
  );

  // 3. Refuses locked directory via probeReplaceable
  const lockedDir = path.join(work, 'standalone-locked');
  mkdirSync(lockedDir, { recursive: true });
  writeFileSync(path.join(lockedDir, 'package.json'), JSON.stringify({ name: '@xshu/computer-use-mcp', version: '0.1.0' }));
  await assert.rejects(
    () => applyStandaloneUpdate({
      installDir: lockedDir,
      targetVersion: '0.2.0',
      probe: async () => ({ ready: false, checked: true, code: 'EBUSY' }),
      stageUpdate: async () => {},
    }),
    err => err.code === 'UPDATE_LOCKED'
  );

  // 4. Atomic swap success
  const goodDir = path.join(work, 'standalone-good');
  mkdirSync(goodDir, { recursive: true });
  writeFileSync(path.join(goodDir, 'package.json'), JSON.stringify({ name: '@xshu/computer-use-mcp', version: '0.1.0' }));
  const applied = await applyStandaloneUpdate({
    installDir: goodDir,
    targetVersion: '0.2.0',
    stageUpdate: async (stagingDir) => {
      writeFileSync(path.join(stagingDir, 'package.json'), JSON.stringify({ name: '@xshu/computer-use-mcp', version: '0.2.0', repository: 'git+https://github.com/xshu-hub/computer-use-mcp.git' }));
      writeFileSync(path.join(stagingDir, 'marker.txt'), 'v2');
    },
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.installedVersion, '0.2.0');
  assert.equal(JSON.parse(readFileSync(path.join(goodDir, 'package.json'), 'utf8')).version, '0.2.0');
  assert.equal(readFileSync(path.join(goodDir, 'marker.txt'), 'utf8'), 'v2');

  // 5. Rollback on verify failure leaves original version intact
  const rbDir = path.join(work, 'standalone-rollback');
  mkdirSync(rbDir, { recursive: true });
  writeFileSync(path.join(rbDir, 'package.json'), JSON.stringify({ name: '@xshu/computer-use-mcp', version: '0.1.0' }));
  await assert.rejects(
    () => applyStandaloneUpdate({
      installDir: rbDir,
      targetVersion: '0.2.0',
      stageUpdate: async (stagingDir) => {
        writeFileSync(path.join(stagingDir, 'package.json'), JSON.stringify({ name: '@xshu/computer-use-mcp', version: '0.2.0', repository: 'git+https://github.com/xshu-hub/computer-use-mcp.git' }));
      },
      verifyInstall: async () => { throw new Error('smoke test failed'); },
    }),
    /smoke test failed/
  );
  assert.equal(JSON.parse(readFileSync(path.join(rbDir, 'package.json'), 'utf8')).version, '0.1.0');
}

const work = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'wcu-npm-links-')));
try {
  await testStandaloneUpdate(work);
  const external = path.join(work, 'outside-install');
  const installDir = path.join(work, 'managed-install');
  const link = path.join(installDir, 'shared');
  mkdirSync(external);
  mkdirSync(installDir);
  writeFileSync(path.join(external, 'sentinel.txt'), 'external data');
  writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: '@xshu/computer-use-mcp', version: '0.1.0' }));
  symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir');
  const oldTarget = readlinkSync(link);
  const options = {
    installDir, currentVersion: '0.1.0', targetVersion: '0.2.0',
    async stageUpdate(stage) {
      writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name: '@xshu/computer-use-mcp', version: '0.2.0', repository: 'git+https://github.com/xshu-hub/computer-use-mcp.git' }));
    },
  };
  await assert.rejects(applyStandaloneUpdate({ ...options, async verifyInstall(stage) {
    writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name: '@xshu/computer-use-mcp', version: 'bad' }));
  } }), /Installed version verification failed/);
  assert.equal(readlinkSync(link), oldTarget, 'Rollback restores the same link after the swap');
  assert.equal(readFileSync(path.join(link, 'sentinel.txt'), 'utf8'), 'external data');
  assert.equal((await applyStandaloneUpdate({ ...options, keepBackup: true })).installedVersion, '0.2.0');
  assert.equal(readFileSync(path.join(external, 'sentinel.txt'), 'utf8'), 'external data');
  const rolledBack = await rollbackStandaloneUpdate({ installDir });
  assert.equal(rolledBack.restoredVersion, '0.1.0');
  assert.equal(readlinkSync(link), oldTarget, 'Explicit rollback restores the same link intact');
  assert.equal(readFileSync(path.join(link, 'sentinel.txt'), 'utf8'), 'external data');
  const defaultPolicy = evaluateAutoUpdatePolicy({ config: { update: { check: true, auto: false } }, installDir });
  assert.equal(defaultPolicy.checkEnabled, true);
  assert.equal(defaultPolicy.autoEnabled, false);
  assert.equal(defaultPolicy.autoUpdateScheduled, false);
  console.log(JSON.stringify({ passed: true, mirrorFallback: true, rollbackRestoresLinks: true, linkedFoldersUntouched: true, explicitRollbackPreservesLinks: true }));
} finally {
  rmSync(work, { recursive: true, force: true });
}
