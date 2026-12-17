import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  backendEnv,
  defaultDataPath,
  detectLegacyDataRoots,
  linuxPath,
  nativeCachePath,
  pluginDataRoot,
  resolveDataPaths,
  resolveDataRoot,
  windowsPath,
} from '../mcp/data-paths.mjs';
import { extensionPaths, installExtensionHost } from '../mcp/browser-extension-install.mjs';
import { BrowserLane } from '../mcp/browser.mjs';
import { appForUrl, readApp, saveNote } from '../mcp/experience.mjs';
import { makePrivateTemp } from './private-temp.mjs';

const scratch = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'wcu-paths-')));
makePrivateTemp(scratch);

const savedEnv = {
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  WCU_DATA_DIR: process.env.WCU_DATA_DIR,
  WCU_EXPERIENCE_DIR: process.env.WCU_EXPERIENCE_DIR,
  WCU_LEGACY_DATA_DIR: process.env.WCU_LEGACY_DATA_DIR,
};

try {
  const home = path.join(scratch, 'user');
  const local = path.join(home, 'AppData', 'Local');
  Object.assign(process.env, { USERPROFILE: home, LOCALAPPDATA: local });
  delete process.env.WCU_DATA_DIR;
  delete process.env.WCU_EXPERIENCE_DIR;
  delete process.env.WCU_LEGACY_DATA_DIR;

  const standaloneDefault = path.join(local, 'computer-use-mcp');
  const previous = path.join(scratch, 'previous-data');
  const app = appForUrl('https://example.org/');
  const pluginRoot = path.resolve(import.meta.dirname, '..');

  let registeredManifest;
  const installation = {
    pluginRoot,
    native: false,
    browsers: ['edge'],
    reg: async (operation, ...args) => {
      if (operation === 'add') registeredManifest = args[args.indexOf('/d') + 1];
      return { status: 0, stdout: registeredManifest ? 'REG_SZ  ' + registeredManifest : '' };
    },
  };

  function checkStandaloneRoot(expected) {
    assert.equal(resolveDataRoot(), expected);
    assert.equal(pluginDataRoot(), expected);
    assert.equal(extensionPaths().base, expected);
    assert.equal(
      new BrowserLane({ env: { ...process.env, WCU_BROWSER_PROFILE: '', WCU_BROWSER_EXTENSION_PIPE: '' } }).agentDir,
      path.join(expected, 'agent-browser'),
    );
  }

  // 1. Clean standalone default is %LOCALAPPDATA%\computer-use-mcp and creates no folders on lookup
  checkStandaloneRoot(standaloneDefault);
  assert.equal(existsSync(standaloneDefault) || existsSync(previous), false, 'Lookup creates no folders');
  assert.equal(nativeCachePath(), path.join(standaloneDefault, 'native-cache'));

  // 2. Relative WCU_DATA_DIR is ignored; valid absolute WCU_DATA_DIR (including CJK & spaces) wins
  process.env.WCU_DATA_DIR = 'C:relative';
  checkStandaloneRoot(standaloneDefault);
  process.env.WCU_DATA_DIR = path.join(scratch, 'WCU 自定义');
  checkStandaloneRoot(process.env.WCU_DATA_DIR);
  await saveNote(app, { text: 'First run at a custom WCU data dir.' });
  assert.ok(existsSync(path.join(process.env.WCU_DATA_DIR, 'experience')));
  assert.equal(existsSync(standaloneDefault), false);
  delete process.env.WCU_DATA_DIR;

  // 3. Only an explicit, absolute migration source is considered. It never
  // changes storage for the service, browser, or connector.
  assert.deepEqual(detectLegacyDataRoots(), []);
  process.env.WCU_LEGACY_DATA_DIR = 'relative';
  assert.deepEqual(detectLegacyDataRoots(), []);
  process.env.WCU_LEGACY_DATA_DIR = previous;
  assert.deepEqual(detectLegacyDataRoots(), [{ source: 'WCU_LEGACY_DATA_DIR', path: previous, exists: false }]);
  assert.equal(existsSync(previous), false);
  mkdirSync(previous, { recursive: true });
  assert.deepEqual(detectLegacyDataRoots(), [{ source: 'WCU_LEGACY_DATA_DIR', path: previous, exists: true }]);
  checkStandaloneRoot(standaloneDefault);
  process.env.WCU_DATA_DIR = path.join(scratch, 'override-wcu');
  checkStandaloneRoot(process.env.WCU_DATA_DIR);
  delete process.env.WCU_DATA_DIR;
  delete process.env.WCU_LEGACY_DATA_DIR;

  // A default LocalAppData tree can inherit a read-only group rule. Protect
  // just the app folder, including when the client created it before install.
  const acl = dir => execFileSync('icacls.exe', [dir], { windowsHide: true });
  mkdirSync(local, { recursive: true });
  execFileSync('icacls.exe', [local, '/grant', '*S-1-1-0:(OI)(CI)(RX)'], { windowsHide: true });
  mkdirSync(path.join(standaloneDefault, 'control'), { recursive: true });
  // Elevated Windows runners can assign Administrators as the default owner.
  // Exercise the user-owned repair case without relaxing the installer ACL check.
  const sid = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, encoding: 'utf8' })
    .match(/S-1-\d+(?:-\d+)+/i)?.[0];
  assert.ok(sid, 'Expected a Windows user SID');
  execFileSync('icacls.exe', [standaloneDefault, '/setowner', '*' + sid], { windowsHide: true });
  const parentBefore = acl(local);
  const fixed = await installExtensionHost(installation);
  assert.ok(existsSync(fixed.secretFile));
  assert.deepEqual(acl(local), parentBefore, 'Never modify LocalAppData itself');
  const protectedAcl = acl(standaloneDefault);
  await installExtensionHost(installation);
  assert.deepEqual(acl(standaloneDefault), protectedAcl, 'A second install keeps the protected ACL');

  // Keep the same inherited rule on a custom directory. Native PowerShell
  // should report the path in UTF-8, without the localized error stack.
  const custom = path.join(local, '共享 目录');
  process.env.WCU_DATA_DIR = custom;
  mkdirSync(custom);
  const unchanged = acl(custom);
  await assert.rejects(installExtensionHost(installation), error =>
    error.code === 'WCU-ACL' && error.message.includes('private NTFS') && error.message.includes(custom) &&
    !error.message.includes('CategoryInfo') && !error.message.includes('\uFFFD'));
  assert.deepEqual(acl(custom), unchanged);
  assert.equal(existsSync(extensionPaths().secretFile), false);
  delete process.env.WCU_DATA_DIR;

  for (const [name, permission] of [['explicit', 'RX'], ['writable', 'M']]) {
    const location = path.join(scratch, name);
    process.env.LOCALAPPDATA = location;
    const target = path.join(location, 'computer-use-mcp');
    mkdirSync(target, { recursive: true });
    execFileSync('icacls.exe', [name === 'explicit' ? target : location, '/grant', '*S-1-1-0:(OI)(CI)(' + permission + ')'], { windowsHide: true });
    const before = acl(target);
    await assert.rejects(installExtensionHost(installation), /private NTFS/);
    assert.deepEqual(acl(target), before);
    assert.equal(existsSync(extensionPaths().secretFile), false);
  }
  process.env.LOCALAPPDATA = local;

  // 4. Cross-volume / junction migration for standalone WCU_DATA_DIR
  const freshBase = path.join(scratch, 'standalone-base');
  mkdirSync(freshBase, { recursive: true });
  process.env.WCU_DATA_DIR = freshBase;
  const { note } = await saveNote(app, { text: 'Remember this before junction move.' });
  const before = await installExtensionHost(installation);
  assert.equal(registeredManifest, before.manifest);
  const secret = readFileSync(before.secretFile);

  const volumeFolder = mkdtempSync(path.join(process.env.WCU_TEST_DATA_VOLUME || scratch, 'wcu-迁移 目标-'));
  makePrivateTemp(volumeFolder);
  const physical = path.join(realpathSync.native(volumeFolder), 'computer-use-mcp');
  const copy = spawnSync('robocopy.exe', [freshBase, physical, '/E', '/COPY:DATS', '/XJ', '/R:0', '/W:0'], { encoding: 'utf8', windowsHide: true });
  assert.ifError(copy.error);
  assert.ok(copy.status !== null && copy.status < 8, 'Copying fixture with NTFS ACLs failed: ' + copy.status);
  const junctionLink = path.join(home, 'redirected-wcu');
  mkdirSync(home, { recursive: true });
  renameSync(freshBase, freshBase + '.backup');
  symlinkSync(physical, junctionLink, 'junction');
  process.env.WCU_DATA_DIR = junctionLink;
  checkStandaloneRoot(physical);
  const after = await installExtensionHost(installation);
  assert.ok(readFileSync(after.secretFile).equals(secret));
  assert.equal((await readApp(app.key)).notes[0].id, note.id);

  // First write through a junction pointing to a brand-new folder succeeds
  const freshTarget = path.join(volumeFolder, 'fresh-sub');
  mkdirSync(freshTarget);
  const freshJunction = path.join(home, 'fresh-wcu-junction');
  symlinkSync(freshTarget, freshJunction, 'junction');
  process.env.WCU_DATA_DIR = path.join(freshJunction, 'nested-data');
  checkStandaloneRoot(path.join(realpathSync.native(freshTarget), 'nested-data'));
  await saveNote(app, { text: 'First write through a junction.' });
  assert.ok(existsSync(path.join(freshTarget, 'nested-data', 'experience', 'apps')));

  // 5. Shared-folder NTFS ACL protection stays enforced
  process.env.WCU_DATA_DIR = path.join(scratch, 'shared');
  mkdirSync(process.env.WCU_DATA_DIR, { recursive: true });
  execFileSync('icacls.exe', [process.env.WCU_DATA_DIR, '/grant', '*S-1-1-0:(OI)(CI)(RX)'], { windowsHide: true });
  await assert.rejects(installExtensionHost({ pluginRoot, native: false, browsers: [] }), /private NTFS/);
  assert.equal(existsSync(extensionPaths().secretFile), false, 'A shared destination never receives a connector secret');

  // 6. WSL2 path interop helpers & structured resolveDataPaths
  assert.equal(defaultDataPath({ HOME: '/home/dev' }, { platform: 'linux' }), '/home/dev/.local/share/computer-use-mcp');
  const wslEnv = backendEnv(
    { WCU_DATA_DIR: '/mnt/d/数据/wcu', WCU_APPROVAL_SECRET: 'raw', WSLENV: 'WCU_DATA_DIR/p' },
    [],
    { wsl: true },
  );
  assert.equal(wslEnv.WCU_DATA_DIR, 'D:\\数据\\wcu');
  assert.equal(wslEnv.WCU_APPROVAL_SECRET, 'raw');
  assert.equal(wslEnv.WSLENV, 'WCU_DATA_DIR/w');
  assert.equal(linuxPath(windowsPath('/mnt/c/Work/file.txt', { wsl: true })), '/mnt/c/Work/file.txt');
  const paths = resolveDataPaths({ WCU_DATA_DIR: path.join(scratch, 'resolved-check') });
  assert.equal(paths.configFile, path.join(paths.dataRoot, 'config.json'));
  assert.equal(paths.controlRoot, path.join(paths.dataRoot, 'control'));

  console.log(JSON.stringify({
    passed: true,
    standaloneDefault: true,
    inheritedReadRepair: true,
    utf8AclErrors: true,
    junctionMigration: true,
    sharedFolderProtection: true,
    wslInterop: true,
  }));
} finally {
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  rmSync(scratch, { recursive: true, force: true });
}
