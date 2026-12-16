// M2 Offline B-5 Brand, Identity, Coexistence & Auto-Prepare Test Suite
// ZERO writes to real Windows registry HKCU — uses an isolated in-memory mock
// `reg` store and isolated temporary directories so pre-existing registrations
// are never touched or modified.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTENSION_HMAC_DOMAIN, handshakeMac, supportsExtensionPolicy } from '../../../mcp/browser-extension.mjs';
import {
  EXTENSION_IDS,
  EXTENSION_RELEASE_PROFILE,
  EXTENSION_STORES,
  HOST_NAME,
  REGISTRY_ROOTS,
  defaultExtensionProjection,
  extensionIds,
  extensionPaths,
  extensionPipe,
  installExtensionHost,
  prepareBrowserExtension,
  resolveExtensionReleaseProfile,
  storeFor,
  uninstallExtensionHost,
} from '../../../mcp/browser-extension-install.mjs';
import { auditExtensionIdentity } from '../../../scripts/check-build.mjs';

const OTHER_HOST = 'com.example.computer_use';
const OTHER_EXTENSION = 'abcdefghijklmnopabcdefghijklmnop';
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-b5-coexist-'));

// In-memory mock Windows registry (NEVER executes real reg.exe!)
function createMockReg(initialEntries = {}) {
  const store = new Map(Object.entries(initialEntries));
  const ops = [];
  const reg = async (cmd, key, ...rest) => {
    ops.push([cmd, key, ...rest]);
    if (cmd === 'query') {
      if (!store.has(key)) return { status: 1, stdout: '' };
      return { status: 0, stdout: `\r\n${key}\r\n    (Default)    REG_SZ    ${store.get(key)}\r\n` };
    }
    if (cmd === 'add') {
      const idx = rest.indexOf('/d');
      const val = idx >= 0 ? rest[idx + 1] : '';
      store.set(key, val);
      return { status: 0, stdout: 'The operation completed successfully.' };
    }
    if (cmd === 'delete') {
      const existed = store.delete(key);
      return { status: existed ? 0 : 1, stdout: existed ? 'The operation completed successfully.' : '' };
    }
    return { status: 1, stdout: '' };
  };
  return { reg, store, ops };
}

try {
  // 1. Static B-5 identity audit matches check-build.mjs --require-b5-identity with 0 violations!
  const audit = await auditExtensionIdentity(repoRoot);
  assert.equal(audit.switched, true);
  assert.equal(audit.pendingOwner, null);
  assert.deepEqual(audit.violations, [], `Expected 0 B-5 violations, got: ${audit.violations.join('; ')}`);
  assert.equal(audit.derivedDevId, EXTENSION_IDS[0]);
  assert.notEqual(audit.derivedDevId, OTHER_EXTENSION);
  assert.equal(HOST_NAME, 'com.wcu.computer_use');
  assert.equal(EXTENSION_HMAC_DOMAIN, 'wcu-browser-v1');
  assert.equal(audit.hmacDomains.nodeHost, 'wcu-browser-v1');
  assert.equal(audit.hmacDomains.csHost, 'wcu-browser-v1');
  assert.equal(audit.hmacDomains.server, 'wcu-browser-v1');

  // Verify HMAC domain consistency directly against handshakeMac
  const testSecret = Buffer.from('0123456789abcdef0123456789abcdef');
  assert.equal(handshakeMac(testSecret, 'host', 'a', 'b').length, 64);

  // 2. Default release profile: listed:false, empty new store IDs, legacy upgrade chain disabled!
  assert.equal(EXTENSION_RELEASE_PROFILE.listed, false);
  assert.equal(EXTENSION_RELEASE_PROFILE.legacyUpgradeChainEnabled, false);
  assert.equal(EXTENSION_STORES.chrome.id, '');
  assert.equal(EXTENSION_STORES.chrome.listed, false);
  assert.equal(EXTENSION_STORES.edge.id, '');
  assert.equal(EXTENSION_STORES.edge.listed, false);
  assert.equal(storeFor('chrome'), null);
  assert.equal(storeFor('edge'), null);
  assert.deepEqual(extensionIds(), [EXTENSION_IDS[0]], 'Default allowed_origins has ONLY new dev ID');
  assert.ok(!extensionIds().includes(OTHER_EXTENSION));

  // Custom release profile cleanly overlays store IDs without modifying default constant!
  const customProfile = resolveExtensionReleaseProfile({
    listed: true,
    stores: { chrome: { id: 'abcdefghijklmnopabcdefghijklmnop', listed: true } },
  });
  assert.equal(customProfile.listed, true);
  assert.equal(customProfile.legacyUpgradeChainEnabled, false);
  assert.deepEqual(extensionIds(customProfile.stores), [EXTENSION_IDS[0], 'abcdefghijklmnopabcdefghijklmnop']);
  assert.equal(
    storeFor('chrome', customProfile.stores)?.url,
    'https://chromewebstore.google.com/detail/abcdefghijklmnopabcdefghijklmnop',
  );

  // 3. Pipe naming & independent storage directory
  const pipeA = extensionPipe('CORP\\Alice');
  const pipeB = extensionPipe('corp\\alice');
  const pipeObj = extensionPipe({ identityKey: 'deadbeef01234567' });
  assert.match(pipeA, /^\\\\\.\\pipe\\wcu-browser-[0-9a-f]{16}$/);
  assert.equal(pipeA, pipeB);
  assert.match(pipeObj, /^\\\\\.\\pipe\\wcu-browser-[0-9a-f]{16}$/);
  assert.notEqual(pipeA, pipeObj);
  const paths = extensionPaths(root);
  assert.equal(paths.base, path.join(root, 'computer-use-mcp'));
  assert.ok(paths.stateFile.endsWith(path.join('control', 'browser-extension.json')));

  // 4. Coexistence with an unrelated host and its storage folder.
  const otherDir = path.join(root, 'example-app', 'browser-host');
  mkdirSync(otherDir, { recursive: true });
  const otherManifestPath = path.join(otherDir, `${OTHER_HOST}.json`);
  writeFileSync(otherManifestPath, JSON.stringify({ name: OTHER_HOST, legacy: true }));

  const initialReg = Object.fromEntries(
    Object.values(REGISTRY_ROOTS).map(r => [`${r}\\${OTHER_HOST}`, otherManifestPath]),
  );
  const { reg, store, ops } = createMockReg(initialReg);
  const allBrowsers = Object.keys(REGISTRY_ROOTS);

  const installed = await installExtensionHost({
    pluginRoot: repoRoot,
    localAppData: root,
    browsers: allBrowsers,
    reg,
    native: false,
    executable: 'C:\\Program Files\\nodejs\\node.exe',
  });
  assert.deepEqual(installed.registrations, { chrome: 'added', edge: 'added', brave: 'added', chromium: 'added' });
  assert.equal(path.basename(installed.manifest), 'com.wcu.computer_use.json');
  const writtenManifest = JSON.parse(readFileSync(installed.manifest, 'utf8'));
  assert.equal(writtenManifest.name, 'com.wcu.computer_use');
  assert.equal(writtenManifest.description, 'Computer Use MCP browser host');
  assert.deepEqual(writtenManifest.allowed_origins, [`chrome-extension://${EXTENSION_IDS[0]}/`]);

  // All four registrations and the other application's manifest must survive.
  for (const regRoot of Object.values(REGISTRY_ROOTS)) {
    assert.equal(store.get(`${regRoot}\\${OTHER_HOST}`), otherManifestPath, 'Existing registry key untouched');
    assert.equal(store.get(`${regRoot}\\${HOST_NAME}`), installed.manifest, 'WCU registers its own host beside the existing one');
  }
  assert.equal(existsSync(otherManifestPath), true, 'Existing host folder untouched');
  assert.equal(ops.some(([, k]) => k.includes(OTHER_HOST)), false, 'Installer leaves other hosts alone');

  // Simulate another installation owning chrome's com.wcu.computer_use key -> uninstall must NOT delete foreign manifest!
  const foreignKey = `${REGISTRY_ROOTS.chrome}\\${HOST_NAME}`;
  store.set(foreignKey, 'C:\\OtherInstall\\com.wcu.computer_use.json');

  const removed = await uninstallExtensionHost({ localAppData: root, reg });
  assert.deepEqual(removed, { chrome: false, edge: true, brave: true, chromium: true }, 'Uninstall removes ONLY entries pointing to our manifest');
  assert.equal(store.get(foreignKey), 'C:\\OtherInstall\\com.wcu.computer_use.json', 'Foreign manifest path preserved');
  for (const regRoot of Object.values(REGISTRY_ROOTS)) {
    assert.equal(store.get(`${regRoot}\\${OTHER_HOST}`), otherManifestPath, 'Uninstall preserves other host registrations');
  }
  assert.equal(existsSync(otherManifestPath), true, 'Uninstall preserves the other host folder');

  // 5. D1 defaultExtensionProjection & prepareBrowserExtension matrix
  const pEnabled = defaultExtensionProjection({
    config: { browser: { enabled: true, extension: true }, desktopTarget: 'local' },
    localAppData: root,
    env: {},
    inWsl: false,
    platform: 'win32',
    identity: { identityKey: 'user-id-abc' },
  });
  assert.equal(pEnabled.enabled, true);
  assert.match(pEnabled.pipe, /^\\\\\.\\pipe\\wcu-browser-[0-9a-f]{16}$/);
  assert.ok(pEnabled.env.WCU_BROWSER_EXTENSION_PIPE === pEnabled.pipe);
  assert.ok(pEnabled.env.WCU_BROWSER_EXTENSION_SECRET_FILE === pEnabled.secretFile);
  assert.ok(pEnabled.env.WCU_BROWSER_EXTENSION_STATE_FILE === pEnabled.stateFile);
  assert.ok(pEnabled.env.WCU_BROWSER_EXTENSION_SEEN_FILE === pEnabled.seenFile);

  assert.equal(defaultExtensionProjection({ config: { browser: { enabled: false, extension: true } }, env: {}, inWsl: false, platform: 'win32' }).reason, 'browser_disabled');
  assert.equal(defaultExtensionProjection({ config: { browser: { enabled: true, extension: false } }, env: {}, inWsl: false, platform: 'win32' }).reason, 'extension_disabled');
  assert.equal(defaultExtensionProjection({ config: { browser: { enabled: true, extension: true } }, env: {}, inWsl: true, platform: 'linux' }).reason, 'wsl');

  // prepareBrowserExtension respects 0 / 1 / git-checkout / temp / WSL
  const prepOff = await prepareBrowserExtension({
    pluginRoot: 'C:\\FormalInstall\\computer-use-mcp',
    config: { browser: { enabled: true, extension: true } },
    env: { WCU_BROWSER_EXTENSION_SETUP: '0' },
    inWsl: false,
    platform: 'win32',
    reg: () => { throw new Error('Must not call reg when WCU_BROWSER_EXTENSION_SETUP=0'); },
  });
  assert.equal(prepOff.prepared, false);
  assert.equal(prepOff.reason, 'setup_not_allowed');

  const prepGit = await prepareBrowserExtension({
    pluginRoot: repoRoot,
    tmp: repoRoot,
    localAppData: root,
    config: { browser: { enabled: true, extension: true } },
    env: {},
    inWsl: false,
    platform: 'win32',
    reg: () => { throw new Error('Must not call reg in git checkout without =1'); },
  });
  assert.equal(prepGit.prepared, false);
  assert.equal(prepGit.reason, 'setup_not_allowed');

  const prepForce1Reg = createMockReg(initialReg);
  const prepForced = await prepareBrowserExtension({
    pluginRoot: repoRoot,
    config: { browser: { enabled: true, extension: true } },
    env: { WCU_BROWSER_EXTENSION_SETUP: '1' },
    inWsl: false,
    platform: 'win32',
    localAppData: root,
    browsers: ['chrome', 'edge'],
    reg: prepForce1Reg.reg,
    native: false,
  });
  assert.equal(prepForced.prepared, true);
  assert.deepEqual(prepForced.setup.registrations, { chrome: 'added', edge: 'added' });
  for (const [browsers, succeeds, reason] of [
    [['chrome', 'edge'], false, 'registration_failed'],
    [['chrome', 'edge'], true, 'partially_installed'],
    [[], false, 'no_browsers'],
  ]) {
    const setup = await prepareBrowserExtension({ pluginRoot: repoRoot, localAppData: root, force: true,
      config: { browser: { enabled: true, extension: true } }, env: {}, inWsl: false, platform: 'win32', native: false,
      browsers, reg: async (op, key) => ({ status: op === 'add' && succeeds && key === `${REGISTRY_ROOTS.chrome}\\${HOST_NAME}` ? 0 : 1 }),
    });
    assert.equal(setup.prepared, succeeds);
    assert.equal(setup.reason, reason);
  }
  assert.equal(prepForce1Reg.store.get(`${REGISTRY_ROOTS.chrome}\\${OTHER_HOST}`), otherManifestPath);

  // A cached service worker can see the new manifest while still using
  // an older operation set. Refuse it before dispatching any action.
  const manifest = JSON.parse(readFileSync(path.join(repoRoot, 'extension', 'manifest.json'), 'utf8'));
  assert.equal(supportsExtensionPolicy({ version: manifest.version, tabPolicy: 2 }), true);
  for (const tabPolicy of [undefined, 1, '2', 3]) {
    assert.equal(supportsExtensionPolicy({ version: manifest.version, tabPolicy }), false);
  }
  assert.equal(supportsExtensionPolicy({ version: '0.1.2', tabPolicy: 2 }), false);

  // 6. Verify the extension and its operation catalogue use the agreed protocol.
  const pageOpsText = readFileSync(path.join(repoRoot, 'extension', 'page-operations.js'), 'utf8');
  const swText = readFileSync(path.join(repoRoot, 'extension', 'sw.js'), 'utf8');
  const debugPolicyText = readFileSync(path.join(repoRoot, 'extension', 'debug-policy.js'), 'utf8');
  assert.ok(pageOpsText.includes('globalThis.wcuPageOperations'), 'Named page operations are available to the worker');
  for (const method of ['WCU.recordStart', 'WCU.recordStop', 'WCU.findInLibrary', 'WCU.userStopped']) {
    assert.ok(swText.includes(method), `Expected ${method} in sw.js`);
  }
  for (const method of ['WCU.workflowTabState', 'WCU.workflowResolveSelector', 'WCU.workflowInspectInput', 'WCU.workflowInspectClick', 'WCU.workflowNavigate', 'WCU.workflowClick', 'WCU.workflowSetValue', 'WCU.workflowKeypress']) {
    assert.ok(debugPolicyText.includes(method), `Expected ${method} in debug-policy.js`);
  }

  console.log(JSON.stringify({
    passed: true,
    b5Violations: 0,
    derivedDevId: audit.derivedDevId,
    hostName: HOST_NAME,
    hmacDomain: EXTENSION_HMAC_DOMAIN,
    legacyCoexistenceIntact: true,
    uninstallOnlyOwn: true,
    projectionAndSetupMatrix: true,
    frozenLiteralsPreserved: true,
  }));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
