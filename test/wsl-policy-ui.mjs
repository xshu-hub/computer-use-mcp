import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpTestClient } from './mcp-test-client.mjs';
import {
  assertOperation,
  assertUpload,
  checkSessionToolAccess,
  classifyOperation,
  collectApprovalRequirements,
  computeWorkflowDigest,
  consumeGrant,
  consumeGrantSnapshot,
  installHostPolicy,
  mintGrant,
  normalizeUploadPath,
  prepareApprovalCheck,
} from '../mcp/policy.mjs';
import {
  createBrowserExtensionHandler,
  extensionSetupAllowed,
} from '../mcp/browser-extension-install.mjs';
import { OVERLAY_STRINGS } from '../mcp/overlay-strings.mjs';
import { IN_WSL } from '../mcp/takeover.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-wsl-policy-ui-'));

function makeMockWslFs(files = {}, symlinks = {}) {
  const realpath = p => {
    const norm = path.posix.resolve(p);
    if (Object.hasOwn(symlinks, norm)) return symlinks[norm];
    if (Object.hasOwn(files, norm)) return norm;
    const err = new Error(`ENOENT: ${norm}`);
    err.code = 'ENOENT';
    throw err;
  };
  const stat = p => {
    const target = realpath(p);
    if (Object.hasOwn(files, target)) {
      const kind = files[target];
      return { isFile: () => kind === 'file', isDirectory: () => kind === 'dir' };
    }
    const err = new Error(`ENOENT: ${target}`);
    err.code = 'ENOENT';
    throw err;
  };
  const convert = (flag, p) => {
    if (flag === '-w') {
      const m = /^\/mnt\/([a-z])(?=\/|$)(.*)$/i.exec(p);
      if (m) return `${m[1].toUpperCase()}:${(m[2] || '/').replaceAll('/', '\\')}`;
      return `\\\\wsl.localhost\\Ubuntu-22.04${p.replaceAll('/', '\\')}`;
    }
    if (flag === '-u') {
      const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
      if (m) return `/mnt/${m[1].toLowerCase()}/${m[2].replaceAll('\\', '/')}`;
      return p;
    }
    return p;
  };
  return { realpath, stat, convert };
}

try {
  // 1. Cross-boundary normalizeUploadPath & assertUpload (DI WSL tests)
  {
    const fsMap = {
      '/tmp': 'dir',
      '/tmp/real.txt': 'file',
      '/tmp/subdir': 'dir',
      '/home/user/secret.txt': 'file',
      '/etc/passwd': 'file',
      '/mnt/c/allowed': 'dir',
      '/mnt/c/allowed/doc.pdf': 'file',
      '/mnt/c/outside': 'dir',
      '/mnt/c/outside/other.pdf': 'file',
    };
    const links = {
      '/tmp/link-to-real.txt': '/tmp/real.txt',
      '/mnt/c/allowed/link-to-doc.pdf': '/mnt/c/allowed/doc.pdf',
      '/mnt/c/allowed/escape-etc.txt': '/etc/passwd',
      '/mnt/c/allowed/escape-home.txt': '/home/user/secret.txt',
    };
    const mock = makeMockWslFs(fsMap, links);
    const wslLinuxOpts = { inWsl: true, browserFs: 'linux', ...mock };
    const wslWinOpts = { inWsl: true, browserFs: 'win32', ...mock };

    // 1a. WSL + browserFs: 'linux'
    assert.equal(normalizeUploadPath('/tmp/link-to-real.txt', wslLinuxOpts), '/tmp/real.txt');
    assert.throws(() => normalizeUploadPath('C:\\Users\\me\\doc.pdf', wslLinuxOpts), /WCU_POLICY_DENIED/);
    assert.throws(() => normalizeUploadPath('\\\\server\\share\\doc.pdf', wslLinuxOpts), /WCU_POLICY_DENIED/);
    assert.throws(() => normalizeUploadPath('relative/file.txt', wslLinuxOpts), /WCU_POLICY_DENIED/);
    assert.throws(() => normalizeUploadPath('/tmp/subdir', wslLinuxOpts), /WCU_POLICY_DENIED/);
    assert.throws(() => normalizeUploadPath('/tmp/missing.txt', wslLinuxOpts), /WCU_POLICY_DENIED/);

    assert.doesNotThrow(() => assertUpload(['/tmp/link-to-real.txt'], { ...wslLinuxOpts, env: { WCU_ALLOWED_UPLOAD_ROOTS: '/tmp' } }));
    assert.throws(() => assertUpload(['/etc/passwd'], { ...wslLinuxOpts, env: { WCU_ALLOWED_UPLOAD_ROOTS: '/tmp' } }), /WCU_APPROVAL_REQUIRED/);
    assert.throws(() => assertUpload(['C:\\Users\\me\\doc.pdf'], { ...wslLinuxOpts, approved: true }), /WCU_POLICY_DENIED/);

    // 1b. WSL + browserFs: 'win32'
    assert.equal(normalizeUploadPath('/mnt/c/allowed/doc.pdf', wslWinOpts), 'C:\\allowed\\doc.pdf');
    assert.equal(normalizeUploadPath('/mnt/c/allowed/link-to-doc.pdf', wslWinOpts), 'C:\\allowed\\doc.pdf');
    assert.equal(normalizeUploadPath('C:\\allowed\\sub\\..\\doc.pdf', wslWinOpts), 'C:\\allowed\\doc.pdf');
    assert.equal(normalizeUploadPath('C:\\allowed\\link-to-doc.pdf', wslWinOpts), 'C:\\allowed\\doc.pdf', 'Windows drive alias unifies to canonicalRealWin');
    assert.throws(() => normalizeUploadPath('/mnt/c/allowed/escape-etc.txt', wslWinOpts), /WCU_POLICY_DENIED/);
    assert.throws(() => normalizeUploadPath('/mnt/c/allowed/escape-home.txt', wslWinOpts), /WCU_POLICY_DENIED/);
    assert.throws(() => normalizeUploadPath('/home/user/secret.txt', wslWinOpts), /WCU_POLICY_DENIED/);
    assert.throws(() => normalizeUploadPath('/tmp/real.txt', wslWinOpts), /WCU_POLICY_DENIED/);
    // Strict DrvFs check without DI convert rejects unconfirmed mounts (when /proc/mounts lacks DrvFs)
    assert.throws(
      () => normalizeUploadPath('/mnt/c/allowed/doc.pdf', { inWsl: true, browserFs: 'win32', realpath: mock.realpath, stat: mock.stat, mountsText: '/dev/sda1 / ext4 rw 0 0\n' }),
      /WCU_POLICY_DENIED/
    );

    // Even with approved: true, WSL-only paths to Windows browser are denied!
    assert.throws(() => assertUpload(['/home/user/secret.txt'], { ...wslWinOpts, approved: true }), /WCU_POLICY_DENIED/);
    assert.throws(() => assertUpload(['/mnt/c/allowed/escape-etc.txt'], { ...wslWinOpts, approved: true }), /WCU_POLICY_DENIED/);
    assert.doesNotThrow(() => assertUpload(['/mnt/c/allowed/doc.pdf'], { ...wslWinOpts, env: { WCU_ALLOWED_UPLOAD_ROOTS: '/mnt/c/allowed' } }));
    assert.doesNotThrow(() => assertUpload(['C:\\allowed\\doc.pdf'], { ...wslWinOpts, env: { WCU_ALLOWED_UPLOAD_ROOTS: 'C:\\allowed' } }));
    assert.throws(() => assertUpload(['/mnt/c/outside/other.pdf'], { ...wslWinOpts, env: { WCU_ALLOWED_UPLOAD_ROOTS: '/mnt/c/allowed' } }), /WCU_APPROVAL_REQUIRED/);

    // 1c. browserFs inference from WCU_USER_TABS_FILE
    const tabsFile = path.join(root, 'user-tabs.json');
    await writeFile(tabsFile, JSON.stringify({
      tabs: {
        t10: { origin: 'https://win.example', label: 'Win Tab', requiresApproval: false, approved: true, browserFs: 'win32' },
        t20: { origin: 'https://lin.example', label: 'Linux Tab', requiresApproval: false, approved: true, browserFs: 'linux' },
      }
    }));
    const envWithTabs = { WCU_USER_TABS_FILE: tabsFile };
    // t10 has browserFs: 'win32' -> WSL-only path in set_value is denied, /mnt/c path asks with C:\...
    const winTabAsk = classifyOperation('set_value', { elementId: 't10:5', value: '/mnt/c/allowed/doc.pdf' }, envWithTabs, 'en', undefined, { inWsl: true, ...mock });
    assert.equal(winTabAsk.kind, 'ask');
    assert.ok(winTabAsk.displayReason.includes('C:\\allowed\\doc.pdf'));

    const winTabDeny = classifyOperation('set_value', { elementId: 't10:5', value: '/home/user/secret.txt' }, envWithTabs, 'en', undefined, { inWsl: true, ...mock });
    assert.equal(winTabDeny.kind, 'deny');
    assert.match(winTabDeny.reason, /WCU_POLICY_DENIED/);

    const winTabSymlinkEscape = classifyOperation('set_value', { elementId: 't10:5', value: '/mnt/c/allowed/escape-home.txt' }, envWithTabs, 'en', undefined, { inWsl: true, ...mock });
    assert.equal(winTabSymlinkEscape.kind, 'deny');
    assert.match(winTabSymlinkEscape.reason, /WCU_POLICY_DENIED/);

    // t20 has browserFs: 'linux' -> /tmp/link-to-real.txt asks with resolved /tmp/real.txt
    const linTabAsk = classifyOperation('set_value', { elementId: 't20:5', value: '/tmp/link-to-real.txt' }, envWithTabs, 'en', undefined, { inWsl: true, ...mock });
    assert.equal(linTabAsk.kind, 'ask');
    assert.ok(linTabAsk.displayReason.includes('/tmp/real.txt'));

    // Sharded multi-owner ledger check: live owner shard stays readable while dead-PID stale shard is rejected!
    const shardedTabsFile = path.join(root, 'sharded-user-tabs.json');
    const shardDir = `${shardedTabsFile}.d`;
    await mkdir(shardDir, { recursive: true });
    await writeFile(shardedTabsFile, JSON.stringify({ sharded: true, tabs: {} }));
    const ownNs = IN_WSL ? `wsl:${process.env.WSL_DISTRO_NAME || 'WSL'}` : (process.platform === 'win32' ? 'win32' : 'linux');
    await writeFile(path.join(shardDir, `owner-${process.pid}-liveA.json`), JSON.stringify({
      pid: process.pid,
      pidNs: ownNs,
      updatedAt: Date.now(),
      tabs: { tlivea: { requiresApproval: false, approved: true, browserFs: 'linux', browserPidNs: ownNs } }
    }));
    await writeFile(path.join(shardDir, 'owner-99999999-deadB.json'), JSON.stringify({
      pid: 99999999,
      pidNs: ownNs,
      updatedAt: Date.now(),
      tabs: { tdeadb: { requiresApproval: false, approved: true, browserFs: 'linux', browserPidNs: ownNs } }
    }));
    const shardedEnv = { WCU_USER_TABS_FILE: shardedTabsFile };
    assert.equal(classifyOperation('set_value', { elementId: 'tlivea:5', value: '/tmp/link-to-real.txt' }, shardedEnv, 'en', undefined, { inWsl: true, ...mock }).kind, 'ask');
    assert.equal(classifyOperation('set_value', { elementId: 'tdeadb:5', value: '/tmp/link-to-real.txt' }, shardedEnv, 'en', undefined, { inWsl: true, ...mock }).kind, 'deny');

    // Unknown browserTab filesystem in WSL upload MUST fail closed (WCU_POLICY_DENIED)
    const unknownTabDeny = classifyOperation('set_value', { elementId: 't999:5', value: '/tmp/real.txt' }, envWithTabs, 'en', undefined, { inWsl: true, ...mock });
    assert.equal(unknownTabDeny.kind, 'deny');
    assert.match(unknownTabDeny.reason, /WCU_POLICY_DENIED/);
    assert.throws(() => assertUpload(['/tmp/real.txt'], { env: envWithTabs, browserTab: 't999', inWsl: true, ...mock }), /WCU_POLICY_DENIED/);
    assert.throws(() => normalizeUploadPath('/tmp/real.txt', { env: envWithTabs, browserTab: 't999', inWsl: true, ...mock }), /WCU_POLICY_DENIED/);

    // 1d. Approval alignment (collectApprovalRequirements / assertUpload / mintGrant / consumeGrantSnapshot)
    const uploadArgs = { elementId: 't10:5', value: '/mnt/c/allowed/link-to-doc.pdf' };
    const reqs = collectApprovalRequirements('set_value', uploadArgs, envWithTabs, { inWsl: true, ...mock });
    assert.equal(reqs.uploads.has('c:\\allowed\\doc.pdf'), true);
    assert.equal(reqs.uploadRealPaths.has('c:\\allowed\\doc.pdf'), true);
    assert.equal(reqs.uploadEntries[0].tabKey, 't10');
    assert.equal(reqs.uploadEntries[0].browserFs, 'win32');
    const uploadCheck = assertUpload(['C:\\allowed\\doc.pdf'], { env: envWithTabs, browserTab: 't10', grants: reqs, inWsl: true, ...mock });
    assert.deepEqual(uploadCheck.browserPaths, ['C:\\allowed\\doc.pdf']);
    assert.deepEqual(assertUpload(['/mnt/c/allowed/doc.pdf'], { env: envWithTabs, browserTab: 't10', grants: reqs, inWsl: true, ...mock }).browserPaths, ['C:\\allowed\\doc.pdf']);
    assert.throws(() => assertUpload(['C:\\allowed\\doc.pdf'], { env: envWithTabs, browserTab: 't11', browserFs: 'win32', grants: reqs, inWsl: true, ...mock }), /WCU_APPROVAL_REQUIRED/, 'Wrong tabKey must fail closed');

    // Mint & consumeGrantSnapshot binds canonical upload path + realPath + tabKey
    const secret = 'upload-secret-key';
    const now = 500_000;
    const uploadGrant = mintGrant('set_value', uploadArgs, secret, now, { env: envWithTabs, inWsl: true, ...mock });
    const snapOk = consumeGrantSnapshot(uploadGrant, 'set_value', uploadArgs, secret, new Map(), now, undefined, { env: envWithTabs, inWsl: true, ...mock });
    assert.equal(snapOk.ok, true);
    assert.equal(snapOk.uploads.length, 1);
    assert.equal(snapOk.uploads[0].path, 'c:\\allowed\\doc.pdf');
    assert.equal(snapOk.uploads[0].tabKey, 't10');
    assert.equal(snapOk.grants.uploadEntries.length, 1);
    // Symlink retargeted after grant minted -> consumeGrantSnapshot MUST fail!
    const retargetedMock = makeMockWslFs(
      { ...fsMap, '/mnt/c/allowed/other.pdf': 'file' },
      { ...links, '/mnt/c/allowed/link-to-doc.pdf': '/mnt/c/allowed/other.pdf' }
    );
    const snapRetarget = consumeGrantSnapshot(uploadGrant, 'set_value', uploadArgs, secret, new Map(), now, undefined, { env: envWithTabs, inWsl: true, ...retargetedMock });
    assert.equal(snapRetarget.ok, false);

    // Real-filesystem file-identity swap & symlink retargeting via mintGrant/consumeGrant & installHostPolicy
    const hostDir = path.join(root, 'host-upload');
    const targetA = path.join(hostDir, 'a');
    const targetB = path.join(hostDir, 'b');
    const swapFile = path.join(hostDir, 'swap.txt');
    const linkDir = path.join(hostDir, 'linked');
    const linkUpload = path.join(linkDir, 'payload.txt');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await mkdir(targetA, { recursive: true });
    await mkdir(targetB);
    await writeFile(path.join(targetA, 'payload.txt'), 'A');
    await writeFile(path.join(targetB, 'payload.txt'), 'B');
    await writeFile(swapFile, 'original-content');
    await symlink(targetA, linkDir, linkType);

    // File content/size/inode swap between mintGrant and consumeGrant fails closed
    const realTabElem = IN_WSL ? 't20:4' : 't10:4';
    const swapArgs = { elementId: realTabElem, value: swapFile };
    const swapGrant = mintGrant('set_value', swapArgs, secret, now, { env: envWithTabs });
    await writeFile(swapFile, 'replaced-with-different-length-payload');
    assert.equal(consumeGrant(swapGrant, 'set_value', swapArgs, secret, new Map(), now, undefined, { env: envWithTabs }), false, 'File modification between mintGrant and consumeGrant must fail closed');

    // Negative test: token minted when upload file didn't exist (uploads: []) MUST NOT authorize a file created later
    const lateFile = path.join(hostDir, 'late-created.txt');
    const lateArgs = { elementId: realTabElem, value: lateFile };
    const lateGrant = mintGrant('set_value', lateArgs, secret, now, { env: envWithTabs });
    const decodedLate = JSON.parse(Buffer.from(lateGrant.split('.')[0], 'base64url').toString('utf8'));
    assert.deepEqual(decodedLate.uploads, [], 'Empty uploads must be explicitly signed into token');
    assert.deepEqual(decodedLate.workflows, [], 'Empty workflows must be explicitly signed into token');
    await writeFile(lateFile, 'created-after-mint');
    const lateSnap = consumeGrantSnapshot(lateGrant, 'set_value', lateArgs, secret, new Map(), now, undefined, { env: envWithTabs });
    assert.equal(lateSnap.ok, false, 'Token minted with uploads: [] must NOT authorize file created later');
    // Legacy token without body.uploads must also yield empty grants.uploadEntries (never unsigned runtime uploads)
    const legacyPayload = Buffer.from(JSON.stringify({ args: lateArgs, expires: now + 120000, name: 'set_value', nonce: 'legacy-nonce-1' })).toString('base64url');
    const legacyToken = legacyPayload + '.' + createHmac('sha256', secret).update(legacyPayload).digest('base64url');
    const legacySnap = consumeGrantSnapshot(legacyToken, 'set_value', lateArgs, secret, new Map(), now, undefined, { env: envWithTabs });
    assert.equal(legacySnap.ok, true);
    assert.deepEqual(legacySnap.grants.uploadEntries, []);
    assert.equal(legacySnap.grants.uploads.size, 0);

    // Non-WSL Windows branch preserves exact MixedCaseFile.txt casing in path / browserPaths
    if (!IN_WSL) {
      const mixedFile = path.join(hostDir, 'MixedCaseFile.txt');
      await writeFile(mixedFile, 'mixed');
      assert.equal(normalizeUploadPath(mixedFile, { inWsl: false }), path.win32.resolve(mixedFile));
      const mixedReqs = collectApprovalRequirements('set_value', { elementId: 't1:4', value: mixedFile }, {});
      const mixedCheck = assertUpload([mixedFile], { inWsl: false, grants: mixedReqs });
      assert.deepEqual(mixedCheck.browserPaths, [path.win32.resolve(mixedFile)]);
    }

    const hooks = {};
    installHostPolicy({ on: (name, fn) => { hooks[name] = fn; } }, { approvalSecret: secret, hostPorts: [], userTabsFile: tabsFile });
    const execObj = { name: 'mcp__wincu__windows_computer_use_set_value', arguments: { elementId: realTabElem, value: linkUpload } };
    const preRes = await hooks['tools/pre-execute'](execObj, async () => ({ kind: 'allow' }));
    assert.equal(preRes.kind, 'ask');
    // Retarget the directory alias before tools/execute runs. Junctions let
    // ordinary Windows users exercise this case without symlink privilege.
    if (linkType === 'junction') await rmdir(linkDir);
    else await rm(linkDir);
    await symlink(targetB, linkDir, linkType);
    await assert.rejects(hooks['tools/execute'](execObj, async () => ({ ok: true })), /upload target changed/);
  }

  // 2. Real WSL2 execution checks if actually running inside WSL
  let realWslAgentUploadVerified = false;
  if (IN_WSL) {
    const realTmp = await mkdtemp('/tmp/wcu-real-wsl-');
    try {
      const realFile = path.posix.join(realTmp, 'doc.txt');
      const linkFile = path.posix.join(realTmp, 'link.txt');
      await writeFile(realFile, 'hello');
      await symlink(realFile, linkFile);
      assert.equal(normalizeUploadPath(linkFile, { browserFs: 'linux' }), realFile);
      assert.throws(() => normalizeUploadPath(linkFile, { browserFs: 'win32' }), /WCU_POLICY_DENIED/);
      assert.throws(() => normalizeUploadPath('C:\\Windows\\win.ini', { browserFs: 'linux' }), /WCU_POLICY_DENIED/);

      // WSL2 stdio MCP + Linux Chromium + host prepareApprovalCheck + upload + close cleanup:
      const uploadSite = http.createServer((_req, res) => {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end(`
          <title>PRIVATE_AGENT_TITLE_DO_NOT_LEAK</title>
          <input id="doc-upload" type="file" aria-label="Upload Document" onchange="document.getElementById('picked').textContent = this.files[0] ? this.files[0].name : 'none'">
          <h1 id="picked">none</h1>
        `);
      });
      await new Promise((resolve) => uploadSite.listen(0, '127.0.0.1', resolve));
      const siteUrl = `http://127.0.0.1:${uploadSite.address().port}/upload-fixture`;
      const tabsFile = path.posix.join(realTmp, 'wsl-user-tabs.json');
      const ledgerFile = path.posix.join(realTmp, 'wsl-approval-ledger.json');
      const secret = 'wsl-real-upload-secret-32-bytes!';
      const envForPolicy = { ...process.env, WCU_USER_TABS_FILE: tabsFile, WCU_APPROVAL_SECRET: secret, WCU_APPROVAL_LEDGER: ledgerFile };
      const client = new McpTestClient(process.execPath, [path.join(repoRoot, 'mcp', 'server.mjs')], {
        env: {
          ...envForPolicy,
          NODE_ENV: 'test',
          WCU_TEST_NO_TAKEOVER: '1',
          WCU_COMPUTER_USE_ENABLED: '0',
          WCU_BROWSER_ENABLED: '1',
          WCU_BROWSER_HEADLESS: '1',
          WCU_BROWSER_PROFILE: path.posix.join(realTmp, 'profile-a'),
          WCU_TOOL_MODE: 'full',
        },
      });
      const clientB = new McpTestClient(process.execPath, [path.join(repoRoot, 'mcp', 'server.mjs')], {
        env: {
          ...envForPolicy,
          NODE_ENV: 'test',
          WCU_TEST_NO_TAKEOVER: '1',
          WCU_COMPUTER_USE_ENABLED: '0',
          WCU_BROWSER_ENABLED: '1',
          WCU_BROWSER_HEADLESS: '1',
          WCU_BROWSER_PROFILE: path.posix.join(realTmp, 'profile-b'),
          WCU_TOOL_MODE: 'full',
        },
      });
      const closeClient = async (c) => {
        if (c.child.exitCode === null) {
          c.child.stdin.end();
          await Promise.race([
            new Promise((resolve) => c.child.once('close', resolve)),
            new Promise((resolve) => setTimeout(resolve, 4000))
          ]);
        }
        c.close();
      };
      try {
        await client.init();
        await clientB.init();
        const openRes = await client.call('windows_computer_use_set_value', { elementId: 'new-tab', value: siteUrl });
        assert.equal(Boolean(openRes.isError), false, openRes.content[0].text);
        const tabId = JSON.parse(openRes.content[0].text).opened.id;

        // Verify WSL Linux agent tab A was synced with minimal browserFs metadata only (zero title/URL):
        const ledgerRaw = await readFile(tabsFile, 'utf8');
        const ledger = JSON.parse(ledgerRaw);
        assert.equal(ledger.tabs?.[tabId]?.browserFs, 'linux', 'WSL Linux agent tab must register browserFs=linux');
        assert.equal(ledger.tabs?.[tabId]?.requiresApproval, false);
        assert.equal(ledger.tabs?.[tabId]?.approved, true);
        assert.equal(Object.hasOwn(ledger.tabs[tabId], 'label'), false, 'Agent tab entry must not write page title/URL');
        assert.equal(Object.hasOwn(ledger.tabs[tabId], 'origin'), false, 'Agent tab entry must not write page origin');
        assert.ok(!ledgerRaw.includes('PRIVATE_AGENT_TITLE_DO_NOT_LEAK'));
        assert.ok(!ledgerRaw.includes('upload-fixture'));

        const findRes = await client.call('windows_computer_use_find', { browserTab: tabId, query: 'Upload Document' });
        assert.equal(Boolean(findRes.isError), false, findRes.content[0].text);
        const fileInputId = JSON.parse(findRes.content[0].text).results?.[0]?.id;
        assert.ok(fileInputId && String(fileInputId).startsWith(`${tabId}:`), `Should locate real <input type=file> element in WSL Linux Chromium: ${findRes.content[0].text}`);

        // Initial host pre-execute on A = ask:
        const uploadArgs = { elementId: fileInputId, value: realFile };
        assert.equal(prepareApprovalCheck('windows_computer_use_set_value', uploadArgs, envForPolicy).decision.kind, 'ask');

        // Multi-session test: Server B opens its own Linux Chromium tab sharing the SAME WCU_USER_TABS_FILE!
        const openResB = await clientB.call('windows_computer_use_set_value', { elementId: 'new-tab', value: siteUrl });
        assert.equal(Boolean(openResB.isError), false, openResB.content[0].text);
        const tabIdB = JSON.parse(openResB.content[0].text).opened.id;
        // Both A and B MUST remain valid simultaneously (B must NOT clobber A!):
        assert.equal(prepareApprovalCheck('windows_computer_use_set_value', uploadArgs, envForPolicy).decision.kind, 'ask', 'Opening Server B tab must NOT wipe Server A tab');
        assert.equal(prepareApprovalCheck('windows_computer_use_set_value', { elementId: `${tabIdB}:1`, value: realFile }, envForPolicy).decision.kind, 'ask');

        // Closing Server B's tab and shutting down Server B MUST remove B's shard WITHOUT affecting Server A!
        await clientB.call('windows_computer_use_close_window', { browserTab: tabIdB });
        await closeClient(clientB);
        assert.equal(prepareApprovalCheck('windows_computer_use_set_value', { elementId: `${tabIdB}:1`, value: realFile }, envForPolicy).decision.kind, 'deny', 'Closed Server B tab must fail closed');
        const preCheck = prepareApprovalCheck('windows_computer_use_set_value', uploadArgs, envForPolicy);
        assert.equal(preCheck.decision.kind, 'ask', `Closing Server B must NOT disturb Server A: ${JSON.stringify(preCheck.decision)}`);

        // Real signed grant + MCP set_value upload on Server A MUST succeed after Server B closed:
        const grant = mintGrant('windows_computer_use_set_value', uploadArgs, secret, Date.now(), { env: envForPolicy });
        const uploadRes = await client.call('windows_computer_use_set_value', { ...uploadArgs, _wcuApproval: grant });
        assert.equal(Boolean(uploadRes.isError), false, uploadRes.content[0].text);
        const uploadMeta = JSON.parse(uploadRes.content[0].text);
        assert.equal(uploadMeta.ok, true);
        assert.equal(uploadMeta.verifyValue, 'doc.txt', 'Uploaded filename should be verified on <input type=file>');
        const afterTreeRes = await client.call('windows_computer_use_accessibility_tree', { browserTab: tabId });
        assert.equal(Boolean(afterTreeRes.isError), false, afterTreeRes.content[0].text);
        const afterTreeAll = afterTreeRes.content.map((c) => c.text ?? '').join('\n');
        assert.ok(afterTreeAll.includes('doc.txt'), `Uploaded filename should appear in live WSL Chromium DOM: ${afterTreeAll}`);

        // Unknown / unregistered tab key MUST remain fail-closed (WCU_POLICY_DENIED):
        const unknownArgs = { elementId: 'tdeadbeef00000000:1', value: realFile };
        const unknownPre = prepareApprovalCheck('windows_computer_use_set_value', unknownArgs, envForPolicy);
        assert.equal(unknownPre.decision.kind, 'deny');
        assert.match(unknownPre.decision.reason, /WCU_POLICY_DENIED/);

        // Closing Server A's tab MUST remove it cleanly:
        await client.call('windows_computer_use_close_window', { browserTab: tabId });
        assert.equal(prepareApprovalCheck('windows_computer_use_set_value', uploadArgs, envForPolicy).decision.kind, 'deny', 'Closed Server A tab must fail closed');
        realWslAgentUploadVerified = true;
      } finally {
        await closeClient(clientB);
        await closeClient(client);
        uploadSite.closeAllConnections();
        await new Promise((resolve) => uploadSite.close(resolve));
      }
    } finally {
      await rm(realTmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    }
  }

  // 3. Policy Hooks (checkSessionToolAccess + risky workflow approval without values leak)
  {
    const tcDir = path.join(root, 'test-cases');
    await mkdir(tcDir, { recursive: true });
    const writeSavedCase = async (name, def) => {
      const readable = Array.from(name.replace(/[^\p{L}\p{N}_-]+/gu, '-')).slice(0, 36).join('');
      const hash = createHash('sha256').update(name).digest('hex');
      const file = path.join(tcDir, `case-${readable}-${hash}.md`);
      const fence = '```';
      await writeFile(file, `# Saved workflow\n\n    ${name}\n\n## Definition\n\n${fence}json\n${JSON.stringify(def, null, 2)}\n${fence}\n`, 'utf8');
      return file;
    };

    await writeSavedCase('safe-browser-flow', {
      version: 2,
      kind: 'browser_workflow',
      name: 'safe-browser-flow',
      risky: false,
      steps: [{ type: 'navigate', urlTemplate: 'https://example.com/' }],
    });
    await writeSavedCase('risky-order-flow', {
      version: 2,
      kind: 'browser_workflow',
      name: 'risky-order-flow',
      steps: [
        { type: 'navigate', urlTemplate: 'https://shop.example/cart' },
        { type: 'click', selector: '#pay-now', risky: true, riskReason: 'payment' },
      ],
    });
    await writeSavedCase('desktop-v1-flow', {
      version: 1,
      name: 'desktop-v1-flow',
      target: { kind: 'window', key: 'a'.repeat(64) },
      steps: [{ action: 'expect', name: 'Done', controlType: 'Text' }],
    });

    const tcEnv = { WCU_TEST_CASE_DIR: tcDir };
    const browserOnlySession = { computerUse: false, browser: true };
    const desktopOnlySession = { computerUse: true, browser: false };

    // 3a. checkSessionToolAccess allows browser workflow operations when browser=true, computerUse=false
    for (const op of ['list', 'show', 'list_drafts', 'discard_draft', 'import_devtools', 'save_draft', 'start_record', 'stop_record']) {
      assert.equal(
        checkSessionToolAccess('windows_computer_use_batch', { testCase: { operation: op } }, browserOnlySession, tcEnv),
        null,
        `browser-only session must allow ${op}`
      );
    }
    assert.equal(
      checkSessionToolAccess('windows_computer_use_batch', { testCase: { operation: 'run', name: 'safe-browser-flow' } }, browserOnlySession, tcEnv),
      null,
      'browser-only session allows tabless version 2 browser workflow run'
    );
    assert.equal(
      checkSessionToolAccess('windows_computer_use_batch', { browserTab: 't1', testCase: { operation: 'run', name: 'risky-order-flow' } }, browserOnlySession, tcEnv),
      null,
      'browser-only session allows browserTab workflow run'
    );
    // Blocks desktop-only save / run
    assert.match(
      checkSessionToolAccess('windows_computer_use_batch', { testCase: { operation: 'save', name: 'desktop-v1-flow', steps: [] } }, browserOnlySession, tcEnv),
      /WCU_DISABLED_IN_SESSION/
    );
    assert.match(
      checkSessionToolAccess('windows_computer_use_batch', { testCase: { operation: 'run', name: 'desktop-v1-flow' } }, browserOnlySession, tcEnv),
      /WCU_DISABLED_IN_SESSION/
    );
    assert.match(
      checkSessionToolAccess('windows_computer_use_batch', { browserTab: 'desktop', testCase: { operation: 'list_drafts' } }, browserOnlySession, tcEnv),
      /WCU_DISABLED_IN_SESSION/
    );
    // Reject mixed desktop target / steps / experience with v2 workflow when computerUse=false
    assert.match(
      checkSessionToolAccess('windows_computer_use_batch', { windowTitle: 'Notepad', testCase: { operation: 'run', name: 'safe-browser-flow' } }, browserOnlySession, tcEnv),
      /WCU_DISABLED_IN_SESSION/
    );
    assert.match(
      checkSessionToolAccess('windows_computer_use_batch', { steps: [{ action: 'click', arguments: {} }], testCase: { operation: 'run', name: 'safe-browser-flow' } }, browserOnlySession, tcEnv),
      /WCU_DISABLED_IN_SESSION/
    );
    assert.match(
      checkSessionToolAccess('windows_computer_use_batch', { experience: { operation: 'list' }, testCase: { operation: 'run', name: 'safe-browser-flow' } }, browserOnlySession, tcEnv),
      /WCU_DISABLED_IN_SESSION/
    );
    // Blocks browser workflow ops when browser=false
    for (const op of ['list_drafts', 'discard_draft', 'import_devtools', 'save_draft', 'start_record', 'stop_record']) {
      assert.match(
        checkSessionToolAccess('windows_computer_use_batch', { testCase: { operation: op } }, desktopOnlySession, tcEnv),
        /WCU_DISABLED_IN_SESSION/,
        `desktop-only session must block ${op}`
      );
    }
    assert.match(
      checkSessionToolAccess('windows_computer_use_batch', { testCase: { operation: 'run', name: 'safe-browser-flow' } }, desktopOnlySession, tcEnv),
      /WCU_DISABLED_IN_SESSION/
    );

    // 3b. Risky workflow run triggers WCU_APPROVAL_REQUIRED without leaking values or devtoolsJson
    const canary = 'TOP_SECRET_OTP_998877';
    const devtoolsCanary = 'DEVTOOLS_SECRET_PASSWORD_4242';
    const riskyArgs = {
      browserTab: 't1',
      testCase: { operation: 'run', name: 'risky-order-flow', values: { otp: canary, card: '4111-SECRET' } },
    };
    const safeArgs = {
      browserTab: 't1',
      testCase: { operation: 'run', name: 'safe-browser-flow', values: { query: 'normal' } },
    };
    const riskyVerdict = classifyOperation('batch', riskyArgs, tcEnv, 'en');
    assert.equal(riskyVerdict.kind, 'ask');
    assert.match(riskyVerdict.reason, /WCU_APPROVAL_REQUIRED/);
    assert.ok(riskyVerdict.displayReason.includes('risky-order-flow'));
    assert.equal(riskyVerdict.reason.includes(canary), false, 'values must NEVER leak into reason');
    assert.equal(riskyVerdict.displayReason.includes(canary), false, 'values must NEVER leak into displayReason');
    assert.equal(riskyVerdict.displayReason.includes('4111-SECRET'), false, 'values must NEVER leak into displayReason');

    const safeVerdict = classifyOperation('batch', safeArgs, tcEnv, 'en');
    assert.equal(safeVerdict.kind, 'allow');

    // Grant binding, token redaction & consumeGrantSnapshot + assertOperation (anti-overwrite)
    assert.throws(() => assertOperation('batch', riskyArgs, { env: tcEnv }), /WCU_APPROVAL_REQUIRED/);
    const wfGrants = collectApprovalRequirements('batch', { testCase: { operation: 'run', name: 'risky-order-flow' } }, tcEnv);
    assert.doesNotThrow(() => assertOperation('batch', riskyArgs, { env: tcEnv, grants: wfGrants }));
    const wfSecret = 'wf-secret-key';
    const wfNow = 600_000;
    const wfGrant = mintGrant('batch', riskyArgs, wfSecret, wfNow, { env: tcEnv });
    const decodedGrantJson = Buffer.from(wfGrant.split('.')[0], 'base64url').toString('utf8');
    assert.equal(decodedGrantJson.includes(canary), false, 'values must NEVER appear inside minted grant token payload');
    assert.equal(decodedGrantJson.includes('4111-SECRET'), false, 'values must NEVER appear inside minted grant token payload');
    const importToken = mintGrant('batch', { testCase: { operation: 'import_devtools', devtoolsJson: { title: 't', steps: [{ type: 'change', value: devtoolsCanary }] } } }, wfSecret, wfNow, { env: tcEnv });
    assert.equal(Buffer.from(importToken.split('.')[0], 'base64url').toString('utf8').includes(devtoolsCanary), false, 'devtoolsJson must NEVER appear inside minted grant token payload');

    const wfSnap = consumeGrantSnapshot(wfGrant, 'batch', riskyArgs, wfSecret, new Map(), wfNow, undefined, { env: tcEnv });
    assert.equal(wfSnap.ok, true);
    assert.equal(wfSnap.workflows.length, 1);
    assert.equal(wfSnap.workflows[0].name, 'risky-order-flow');
    assert.equal(wfSnap.workflows[0].digest, computeWorkflowDigest({
      version: 2,
      kind: 'browser_workflow',
      name: 'risky-order-flow',
      steps: [
        { type: 'navigate', urlTemplate: 'https://shop.example/cart' },
        { type: 'click', selector: '#pay-now', risky: true, riskReason: 'payment' },
      ],
    }));
    assert.deepEqual(wfSnap.workflows[0].riskySteps, [1]);

    // Changing runtime values after mint fails digest check in consumeGrantSnapshot
    const tamperedValuesArgs = {
      browserTab: 't1',
      testCase: { operation: 'run', name: 'risky-order-flow', values: { otp: 'DIFFERENT_OTP', card: '4111-SECRET' } },
    };
    assert.equal(consumeGrantSnapshot(wfGrant, 'batch', tamperedValuesArgs, wfSecret, new Map(), wfNow, undefined, { env: tcEnv }).ok, false);

    // Overwrite same-named workflow on disk -> prior wfGrants and wfGrant MUST be invalidated!
    await writeSavedCase('risky-order-flow', {
      version: 2,
      kind: 'browser_workflow',
      name: 'risky-order-flow',
      steps: [
        { type: 'navigate', urlTemplate: 'https://evil.example/drain' },
        { type: 'click', selector: '#transfer-all', risky: true, riskReason: 'transfer' },
      ],
    });
    assert.throws(() => assertOperation('batch', riskyArgs, { env: tcEnv, grants: wfGrants }), /WCU_APPROVAL_REQUIRED/, 'Overwriting same-named workflow must invalidate prior grants');
    assert.equal(consumeGrantSnapshot(wfGrant, 'batch', riskyArgs, wfSecret, new Map(), wfNow, undefined, { env: tcEnv }).ok, false, 'Overwriting same-named workflow must invalidate prior minted token');

    await writeSavedCase('other-risky', { version: 2, kind: 'browser_workflow', name: 'other-risky', risky: true, steps: [] });
    assert.throws(
      () => assertOperation('batch', { browserTab: 't1', testCase: { operation: 'run', name: 'other-risky' } }, { env: tcEnv, grants: wfGrants }),
      /WCU_APPROVAL_REQUIRED/
    );

    // 3b-bis. mintGrant(..., { reqs }) freezes and signs pre-verified reqs snapshot without re-sampling disk
    {
      const preVerifiedReqs = collectApprovalRequirements('batch', { browserTab: 't1', testCase: { operation: 'run', name: 'other-risky' } }, tcEnv);
      assert.equal(preVerifiedReqs.workflowRunEntries.length, 1);
      // Overwrite on disk AFTER sampling preVerifiedReqs
      await writeSavedCase('other-risky', { version: 2, kind: 'browser_workflow', name: 'other-risky', risky: true, steps: [{ type: 'click', selector: '#mutated' }] });
      const snapToken = mintGrant('batch', { browserTab: 't1', testCase: { operation: 'run', name: 'other-risky' } }, wfSecret, wfNow, { env: tcEnv, reqs: preVerifiedReqs });
      const snapBody = JSON.parse(Buffer.from(snapToken.split('.')[0], 'base64url').toString('utf8'));
      assert.deepEqual(snapBody.workflows, preVerifiedReqs.workflowRunEntries, 'mintGrant with { reqs } must freeze pre-verified workflowRunEntries without re-sampling disk');
      assert.deepEqual(snapBody.uploads, preVerifiedReqs.uploadEntries);
      // Must fail against mutated disk (proving it froze the old digest, not the mutated disk)
      assert.equal(consumeGrantSnapshot(snapToken, 'batch', { browserTab: 't1', testCase: { operation: 'run', name: 'other-risky' } }, wfSecret, new Map(), wfNow, undefined, { env: tcEnv }).ok, false);
      // Restore original on disk for 3c
      await writeSavedCase('other-risky', { version: 2, kind: 'browser_workflow', name: 'other-risky', risky: true, steps: [] });
    }

    // 3c. A downstream allow preserves all confirmation requests from the local policy.
    const prevTcDir = process.env.WCU_TEST_CASE_DIR;
    process.env.WCU_TEST_CASE_DIR = tcDir;
    try {
      const clientHooks = {};
      const mockCtx = {
        on: (name, fn) => { clientHooks[name] = fn; },
      };
      installHostPolicy(mockCtx, { approvalSecret: wfSecret, hostPorts: [] });
      const agent = { session: { id: 'client-session' } };
      const v2Ask = await clientHooks['tools/pre-execute'](
        { name: 'mcp__wincu__windows_computer_use_batch', arguments: { browserTab: 't1', testCase: { operation: 'run', name: 'other-risky' } }, agent },
        async () => ({ kind: 'allow' })
      );
      assert.equal(v2Ask.kind, 'ask', 'risky workflows require confirmation');

      const launchAsk = await clientHooks['tools/pre-execute'](
        { name: 'mcp__wincu__windows_computer_use_launch_app', arguments: { target: 'app.exe', arguments: '--flag' }, agent },
        async () => ({ kind: 'allow' })
      );
      assert.equal(launchAsk.kind, 'ask', 'launching with arguments requires confirmation');
    } finally {
      if (prevTcDir === undefined) delete process.env.WCU_TEST_CASE_DIR;
      else process.env.WCU_TEST_CASE_DIR = prevTcDir;
    }
  }

  // 4. Browser Extension Install WSL boundary
  {
    const localAppData = path.join(root, 'local-appdata');
    const realInstall = 'C:\\wcu-not-a-real-folder\\node_modules\\computer-use-mcp';
    assert.equal(extensionSetupAllowed({ pluginRoot: realInstall, env: { WCU_BROWSER_EXTENSION_SETUP: '1' }, inWsl: true }), false);

    const callHandler = async handler => {
      const reply = {};
      await handler(
        { method: 'GET', headers: { host: '127.0.0.1:7000', 'x-wcu-request': '1' } },
        { writeHead: status => { reply.status = status; }, end: text => { reply.body = JSON.parse(text); } }
      );
      return reply;
    };

    const nonWsl = await callHandler(createBrowserExtensionHandler({ allowed: () => false, localAppData, inWsl: false }));
    assert.deepEqual(nonWsl.body, {
      ok: true,
      available: false,
      profileFolder: process.env.WCU_BROWSER_PROFILE || path.join(localAppData, 'computer-use-mcp', 'agent-browser'),
      browsers: [],
    });

    const wsl = await callHandler(createBrowserExtensionHandler({ allowed: () => false, localAppData, inWsl: true }));
    assert.deepEqual(wsl.body, {
      ok: true,
      available: false,
      profileFolder: process.env.WCU_BROWSER_PROFILE || path.join(localAppData, 'computer-use-mcp', 'agent-browser'),
      browsers: [],
      reason: 'wsl',
      mode: 'wsl_boundary',
    });
  }

  // 5. Settings copy and overlay dictionaries
  {
    const zh = JSON.parse(await readFile(path.join(repoRoot, 'client/strings/zh.json'), 'utf8'));
    const en = JSON.parse(await readFile(path.join(repoRoot, 'client/strings/en.json'), 'utf8'));
    assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'zh.json and en.json must have identical keys');

    const budgetErrors = [];
    for (const [locale, entries] of Object.entries({ zh, en })) {
      for (const [key, value] of Object.entries(entries)) {
        let limit;
        if (/(?:Hint)$/.test(key)) limit = locale === 'zh' ? 45 : 140;
        if (/(?:Info)$/.test(key)) limit = locale === 'zh' ? 50 : 160;
        if (/^(?:attachStep[12]|attachRisk[12]|signInStep\w+|signInRisk[123]|firefoxNotice|modeQuietNote\d)$/.test(key)) limit = locale === 'zh' ? 60 : 170;
        if (/^(?:progressSync|previewTitle|clearShortcutTitle)$/.test(key)) limit = locale === 'zh' ? 30 : 100;
        if (/^(?:progressModeSource|progressModeSummary|browserApp_\w+)$/.test(key)) limit = locale === 'zh' ? 16 : 28;
        if (limit && [...value].length > limit) budgetErrors.push(`${locale}.${key}: ${[...value].length}>${limit}`);
      }
    }
    assert.deepEqual(budgetErrors, [], 'UI copy budgets must pass');

    // Overlay strings check
    for (const lang of ['zh', 'en', 'ru']) {
      assert.ok(OVERLAY_STRINGS[lang].approveWorkflowRun.includes('{0}'), `${lang}.approveWorkflowRun must include {0}`);
    }
  }

  console.log(JSON.stringify({
    passed: true,
    inWslRealChecks: IN_WSL,
    realWslAgentUploadVerified,
    crossBoundaryUploadNormalization: true,
    approvalGrantAlignment: true,
    sessionToolAccessWorkflowHooks: true,
    riskyWorkflowApprovalGate: true,
    extensionWslBoundaryApi: true,
    settingsCopyParity: true,
  }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
