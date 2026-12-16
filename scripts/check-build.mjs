import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifiedWindowsHelper } from '../mcp/native-helpers.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const ALLOWED_SHIPPED_DOCS = new Set([
  'docs/wiki/Home.md',
  'docs/wiki/architecture.md',
  'docs/wiki/windows-platform.md',
  'docs/wiki/app-technology-matrix.md',
  'docs/wiki/mcp-tools.md',
  'docs/wiki/safety.md',
  'docs/wiki/ATTRIBUTION.md',
]);
const SKILL_ROOT = 'skills/computer-use/';
export const SKILL_FILES = Object.freeze([
  'SKILL.md', 'agents/openai.yaml', 'references/browser.md', 'references/desktop.md',
  'references/learning.md', 'references/recovery.md',
].map(file => SKILL_ROOT + file));

export async function auditSkill(root, packed, pkg) {
  const names = new Set(packed.filter(name => name.startsWith('skills/')));
  if (names.size !== SKILL_FILES.length || SKILL_FILES.some(name => !names.has(name))) {
    throw new Error('Packaged Skill must contain exactly the reviewed entry, metadata and references');
  }
  const entry = await readFile(path.join(root, SKILL_FILES[0]), 'utf8');
  const front = entry.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1] ?? '';
  if (!/^name: computer-use\r?$/m.test(front) || !/^description: .{20,}/m.test(front)
    || !front.includes('package: ' + pkg.name) || !front.includes('version: "' + pkg.version + '"')) {
    throw new Error('Skill name, description or package provenance is missing or stale');
  }
  const references = new Set();
  for (const file of SKILL_FILES) {
    const body = await readFile(path.join(root, file), 'utf8');
    if (!body.trim() || /\[TODO/.test(body)) throw new Error('Empty or incomplete Skill file ' + file);
    for (const [, link] of body.matchAll(/\]\(([^)]+)\)/g)) {
      const target = path.posix.join(path.posix.dirname(file), link.split('#')[0]);
      if (!names.has(target)) throw new Error('Broken Skill link in ' + file + ' to ' + link);
      if (file === SKILL_FILES[0]) references.add(target);
    }
  }
  for (const file of SKILL_FILES.filter(name => name.includes('/references/'))) {
    if (!references.has(file)) throw new Error('Unreachable Skill reference ' + file);
  }
  return { name: 'computer-use', version: pkg.version, files: names.size, references: references.size };
}

const REQUIRED_WIKI_RESOURCES = [
  'docs/wiki/Home.md',
  'docs/wiki/architecture.md',
  'docs/wiki/windows-platform.md',
  'docs/wiki/app-technology-matrix.md',
  'docs/wiki/mcp-tools.md',
  'docs/wiki/safety.md',
];
const NON_WIKI_USER_DOCS = [
  'docs/computer-use-settings.md',
  'docs/browser-setup.md',
  'docs/browser-extension-privacy.md',
  'docs/browser-bidi.md',
  'docs/workflow-recording-design.md',
];
const REQUIRED_NATIVE_DLLS = ['native', 'ocr', 'clipboard', 'takeover'].map(
  (name) => `scripts/native/wcu-${name}-netfx.dll`,
);
const REQUIRED_STREAMS = ['A', 'B', 'D1', 'D2', 'E', 'F'];
const EXACT_RELATIVE_FILE_RE = /^[A-Za-z0-9_./-]+$/;
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+$/;
const TARGET_EXTENSION_DEV_ID = 'egojadnfbihmhoigbhnplgicggnjpkde';
const TARGET_EXTENSION_HOST_NAME = 'com.wcu.computer_use';
const TARGET_HMAC_DOMAIN = 'wcu-browser-v1';

const FORBIDDEN_PACK_PATTERN =
  /^(?!(?:mcp|client|extension|extension-host|scripts|docs)\/|(?:README(?:\.en)?\.md|CHANGELOG\.md|LICENSE|THIRD_PARTY\.md|package\.json)$)|(?:^|\/)(?:node_modules|test|\.[^/]+)\/|\.(?:log|patch|bak|diff|tmp|tgz|ya?ml)$|FILE_LOG|FILE_ORGANIZE|(?:^|\/)(?:PUBLISH\.md|mcp\/(?:[a-z0-9-]+-plugin|host-compat|restart)\.mjs|mcp\/client\.js|scripts\/(?:restart-[a-z0-9-]+\.ps1|build-client\.mjs))$/i;
const LEAK_PATH_PATTERN =
  /[CD]:\\Users\\(?!XXX)|[CD]:\\Downloads\\|Documents\\Codex|\.gemini\\antigravity/i;
const REMOVED_LEGACY_CODE_PATTERNS = [
  { label: 'retired host API route', pattern: /\/[\w-]+-computer-use-win\/api\//i },
  { label: 'retired npm updater (C-199)', pattern: /\bcreateNpmUpdateHandler\b/ },
  { label: 'removed C-199 pnpm-lock reference', pattern: /\bpnpm-lock\.yaml\b/ },
  { label: 'retired host issue URL', pattern: /[\w.-]+\/[\w-]+-computer-use-win\b/ },
];

function matchSimplePattern(filePath, pattern) {
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -2);
    return filePath.startsWith(prefix);
  }
  return filePath === pattern;
}

function isExactRelativePath(entry) {
  if (typeof entry !== 'string' || !entry) return false;
  if (!EXACT_RELATIVE_FILE_RE.test(entry)) return false;
  if (entry.startsWith('/') || entry.includes('..') || entry.includes('//')) return false;
  return true;
}

export function deriveChromeExtensionIdFromBase64Key(base64Key) {
  const der = Buffer.from(String(base64Key || ''), 'base64');
  if (der.length === 0) return null;
  const digest = createHash('sha256').update(der).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    const byte = digest[i];
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

function runNpmPackDryRun(root = ROOT) {
  const npmCli =
    process.env.npm_execpath ||
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const pack = existsSync(npmCli)
    ? spawnSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json', '--ignore-scripts'], {
        cwd: root,
        windowsHide: true,
        encoding: 'utf8',
      })
    : spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
        cwd: root,
        windowsHide: true,
        shell: process.platform === 'win32',
        encoding: 'utf8',
      });
  if (pack.error || pack.status !== 0) {
    throw new Error(pack.error?.message || pack.stderr || 'npm pack --dry-run failed');
  }
  const parsed = JSON.parse(pack.stdout);
  return Array.isArray(parsed) ? parsed[0] : parsed;
}

export function extractStaticSpecifiers(source) {
  // Strip line comments and block comments to avoid matching commented-out imports.
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
  const specifiers = [];
  const bindings = String.raw`(?:\{[^}]*\}|\*\s+as\s+[\w$]+|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)`;
  const pattern = new RegExp(String.raw`^\s*(?:import\s+(?:${bindings}\s+from\s+)?|export\s+(?:${bindings}|\*)\s+from\s+)['"]([^'"]+)['"]`, 'gm');
  let match;
  while ((match = pattern.exec(stripped)) !== null) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

export async function auditStaticImportGraph(entryRels, packedSet, root = ROOT) {
  const visited = new Set();
  const queue = [...entryRels];
  const externalSpecifiers = [];
  const missingRelativeFiles = [];

  while (queue.length > 0) {
    const rel = queue.shift().replaceAll('\\', '/');
    if (visited.has(rel)) continue;
    visited.add(rel);
    const full = path.join(root, rel);
    if (!existsSync(full)) {
      missingRelativeFiles.push(rel);
      continue;
    }
    const source = await readFile(full, 'utf8');
    for (const spec of extractStaticSpecifiers(source)) {
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
        if (!packedSet.has(resolved)) {
          missingRelativeFiles.push(`${rel} -> ${resolved}`);
        } else if (!visited.has(resolved)) {
          queue.push(resolved);
        }
      } else {
        externalSpecifiers.push(`${rel} -> ${spec}`);
      }
    }
  }

  return {
    checkedModules: visited.size,
    visitedModules: [...visited].sort(),
    externalSpecifiers,
    missingRelativeFiles,
  };
}

export function validateLockedVersions(pkg, lock) {
  const runtimeDeps = Object.keys(pkg.dependencies || {});
  if (runtimeDeps.length > 0) {
    throw new Error(
      `Default runtime must have zero third-party dependencies (use optionalDependencies for SDK v2): ${runtimeDeps.join(', ')}`,
    );
  }
  const peerDeps = Object.keys(pkg.peerDependencies || {});
  if (peerDeps.length > 0) {
    throw new Error(`Standalone package must not declare peerDependencies: ${peerDeps.join(', ')}`);
  }
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
    for (const [dep, ver] of Object.entries(pkg[field] || {})) {
      if (/^@deepseek-ai\//i.test(dep)) {
        throw new Error(`Retired host dependency still present in ${field}: ${dep}`);
      }
      if (!EXACT_SEMVER_RE.test(String(ver))) {
        throw new Error(`Dependency ${field}.${dep} must use an exact pinned semver version, got: ${ver}`);
      }
    }
  }

  const declaredLocked = pkg.wcuPackaging?.lockedVersions;
  if (!declaredLocked || typeof declaredLocked !== 'object') {
    throw new Error('package.json must declare wcuPackaging.lockedVersions');
  }
  for (const field of ['optionalDependencies', 'devDependencies']) {
    const actual = pkg[field] || {};
    const expected = declaredLocked[field] || {};
    const actualKeys = Object.keys(actual).sort();
    const expectedKeys = Object.keys(expected).sort();
    if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) {
      throw new Error(`wcuPackaging.lockedVersions.${field} keys differ from package.json.${field}`);
    }
    for (const key of actualKeys) {
      if (actual[key] !== expected[key]) {
        throw new Error(`wcuPackaging.lockedVersions.${field}.${key} (${expected[key]}) !== package.json (${actual[key]})`);
      }
    }
  }

  if (!lock || lock.lockfileVersion !== 3) {
    throw new Error(`package-lock.json must use lockfileVersion 3, got: ${lock?.lockfileVersion}`);
  }
  if (lock.version !== pkg.version) {
    throw new Error(`package-lock.json version (${lock.version}) must match package.json (${pkg.version})`);
  }
  const rootPkg = lock.packages?.[''];
  if (!rootPkg) {
    throw new Error('package-lock.json missing root packages[""] entry');
  }
  for (const field of ['optionalDependencies', 'devDependencies']) {
    const actual = pkg[field] || {};
    const locked = rootPkg[field] || {};
    for (const [dep, ver] of Object.entries(actual)) {
      if (locked[dep] !== ver) {
        throw new Error(`package-lock.json root ${field}.${dep} (${locked[dep]}) does not match package.json (${ver})`);
      }
    }
  }
  const sdkEntry = lock.packages?.['node_modules/@modelcontextprotocol/server'];
  const expectedSdkVersion = pkg.optionalDependencies?.['@modelcontextprotocol/server'];
  if (!sdkEntry || sdkEntry.version !== expectedSdkVersion || sdkEntry.optional !== true || !sdkEntry.integrity) {
    throw new Error(
      `package-lock.json must pin optional @modelcontextprotocol/server@${expectedSdkVersion} with integrity hash`,
    );
  }

  return {
    zeroRuntimeDeps: true,
    lockfileVersion: lock.lockfileVersion,
    optionalSdkPinned: `${expectedSdkVersion}`,
    pinnedCounts: {
      optionalDependencies: Object.keys(pkg.optionalDependencies || {}).length,
      devDependencies: Object.keys(pkg.devDependencies || {}).length,
    },
  };
}

export function validatePackageFilesSlots(pkg, packedSet, root = ROOT) {
  const pkgFiles = pkg.files || [];
  if (!Array.isArray(pkgFiles) || pkgFiles.length === 0) {
    throw new Error('package.json must declare a non-empty explicit files list');
  }
  const seenFiles = new Set();
  for (const entry of pkgFiles) {
    if (!isExactRelativePath(entry)) {
      throw new Error(
        `package.json "files" entry must be an exact relative file path without wildcards: ${JSON.stringify(entry)}`,
      );
    }
    if (seenFiles.has(entry)) {
      throw new Error(`Duplicate entry in package.json "files": ${entry}`);
    }
    seenFiles.add(entry);
    if (!existsSync(path.join(root, entry))) {
      throw new Error(`package.json "files" entry does not exist on disk: ${entry}`);
    }
    if (!packedSet.has(entry)) {
      throw new Error(`package.json "files" entry missing from npm pack output: ${entry}`);
    }
  }

  const packaging = pkg.wcuPackaging;
  if (!packaging || packaging.schemaVersion !== 1 || packaging.noWildcardsInFiles !== true) {
    throw new Error('package.json must declare wcuPackaging (schemaVersion: 1, noWildcardsInFiles: true)');
  }
  const slots = packaging.fileSlots;
  if (!slots || typeof slots !== 'object') {
    throw new Error('package.json missing wcuPackaging.fileSlots');
  }
  for (const stream of REQUIRED_STREAMS) {
    const def = slots[stream];
    if (!def || def.owner !== stream || !Array.isArray(def.pathRules) || !Array.isArray(def.reserved)) {
      throw new Error(`wcuPackaging.fileSlots.${stream} must declare owner, pathRules, and reserved[]`);
    }
  }

  const reservedByPath = new Map();
  const shippedSlots = [];
  const pendingSlots = [];

  for (const stream of REQUIRED_STREAMS) {
    for (const slot of slots[stream].reserved) {
      if (!isExactRelativePath(slot.path)) {
        throw new Error(`Invalid reserved slot path in stream ${stream}: ${JSON.stringify(slot.path)}`);
      }
      if (reservedByPath.has(slot.path)) {
        throw new Error(`Duplicate reserved slot path ${slot.path} across ${reservedByPath.get(slot.path)} and ${stream}`);
      }
      reservedByPath.set(slot.path, stream);
      const presentOnDisk = existsSync(path.join(root, slot.path));
      if (presentOnDisk) {
        if (!seenFiles.has(slot.path) || !packedSet.has(slot.path)) {
          throw new Error(
            `Landed reserved slot ${slot.path} (${stream}) exists on disk but is not registered in package.json "files"`,
          );
        }
        shippedSlots.push({ owner: stream, path: slot.path, phase: slot.phase });
      } else {
        pendingSlots.push({ owner: stream, path: slot.path, phase: slot.phase });
      }
    }
  }

  return {
    streamsRegistered: REQUIRED_STREAMS.length,
    totalReservedSlots: reservedByPath.size,
    shippedSlots,
    pendingSlots,
  };
}

export async function auditExtensionIdentity(root = ROOT) {
  const manifest = JSON.parse(await readFile(path.join(root, 'extension', 'manifest.json'), 'utf8'));
  const derivedDevId = deriveChromeExtensionIdFromBase64Key(manifest.key);
  const swText = await readFile(path.join(root, 'extension', 'sw.js'), 'utf8');
  const nodeHostText = await readFile(path.join(root, 'extension-host', 'host.mjs'), 'utf8');
  const csHostText = await readFile(path.join(root, 'extension-host', 'browser-host.cs'), 'utf8');
  const extServerText = await readFile(path.join(root, 'mcp', 'browser-extension.mjs'), 'utf8');
  const extInstallText = await readFile(path.join(root, 'mcp', 'browser-extension-install.mjs'), 'utf8');
  const tabGroupsText = await readFile(path.join(root, 'extension', 'task-tab-groups.js'), 'utf8');
  const popupHtmlText = await readFile(path.join(root, 'extension', 'popup.html'), 'utf8');
  const localeEn = JSON.parse(await readFile(path.join(root, 'extension', '_locales', 'en', 'messages.json'), 'utf8'));
  const localeZh = JSON.parse(await readFile(path.join(root, 'extension', '_locales', 'zh_CN', 'messages.json'), 'utf8'));

  const swHostMatch = swText.match(/\bconst\s+HOST\s*=\s*['"]([^'"]+)['"]/);
  const installHostMatch = extInstallText.match(/\bexport\s+const\s+HOST_NAME\s*=\s*['"]([^'"]+)['"]/);
  const nodeHmacMatch = nodeHostText.match(/\.update\(\[\s*['"]([^'"]+)['"]\s*,\s*role/);
  const csHmacMatch = csHostText.match(/Utf8\.GetBytes\(\s*"([^"\\]+)\\n"\s*\+\s*role/);
  const serverHmacMatch = extServerText.match(/['"]([a-z0-9-]+)['"]\s*,\s*role|update\(\[\s*['"]([^'"]+)['"]/i);

  const swHost = swHostMatch?.[1] ?? null;
  const installHost = installHostMatch?.[1] ?? null;
  const nodeHmacDomain = nodeHmacMatch?.[1] ?? null;
  const csHmacDomain = csHmacMatch?.[1] ?? null;
  const serverHmacDomain = serverHmacMatch?.[1] ?? serverHmacMatch?.[2] ?? null;

  const violations = [];
  const switched = derivedDevId === TARGET_EXTENSION_DEV_ID;

  if (!switched) {
    violations.push(`extension/manifest.json key must derive ${TARGET_EXTENSION_DEV_ID}, got ${derivedDevId}`);
  }
  if (swHost !== TARGET_EXTENSION_HOST_NAME) {
    violations.push(`extension/sw.js HOST must be ${TARGET_EXTENSION_HOST_NAME}, got ${swHost}`);
  }
  if (installHost !== TARGET_EXTENSION_HOST_NAME) {
    violations.push(`mcp/browser-extension-install.mjs HOST_NAME must be ${TARGET_EXTENSION_HOST_NAME}, got ${installHost}`);
  }
  if (swHost && installHost && swHost !== installHost) {
    violations.push(`Native messaging host mismatch between sw.js (${swHost}) and installer (${installHost})`);
  }
  for (const [component, domain] of [['host.mjs', nodeHmacDomain], ['browser-host.cs', csHmacDomain], ['browser-extension.mjs', serverHmacDomain]]) {
    if (domain !== TARGET_HMAC_DOMAIN) violations.push(`${component} must use HMAC domain ${TARGET_HMAC_DOMAIN}, got ${domain}`);
  }
  const groupTitles = [...tabGroupsText.matchAll(/(?:\btitle\s*:|group\.title\s*===)\s*['"]([^'"]*)['"]/g)];
  if (groupTitles.length < 2 || groupTitles.some(match => match[1] !== 'MCP')) {
    violations.push('extension/task-tab-groups.js must create and recognize MCP tab groups');
  }
  if (/[\w.-]+\/[\w-]+-computer-use-win\b/i.test(popupHtmlText)) {
    violations.push('extension/popup.html still links to a retired host');
  }
  for (const [localeName, table] of [['en', localeEn], ['zh_CN', localeZh]]) {
    const expectedName = localeName === 'en' ? 'Computer Use MCP Browser Connector' : 'Computer Use MCP 浏览器连接扩展';
    if (table.name?.message !== expectedName || !table.description?.message?.includes('Computer Use MCP')) {
      violations.push(`extension/_locales/${localeName}/messages.json must identify the standalone Browser Connector`);
    }
    for (const [key, entry] of Object.entries(table)) {
      const message = String(entry?.message ?? '').replace(/\$[A-Z_]+\$/g, '');
      const acronyms = message.match(/\b[A-Z]{2,}\b/g) ?? [];
      if (acronyms.some(word => !['MCP', 'REC'].includes(word)) || /\bDeepSeek\b|[\w-]+-computer-use-win\b/i.test(message)) {
        violations.push(`extension/_locales/${localeName}/messages.json#${key} contains an unexpected brand or acronym`);
      }
    }
  }

  return {
    switched,
    pendingOwner: switched ? null : 'B',
    derivedDevId,
    targetDevId: TARGET_EXTENSION_DEV_ID,
    hostNames: { sw: swHost, installer: installHost, target: TARGET_EXTENSION_HOST_NAME },
    hmacDomains: { nodeHost: nodeHmacDomain, csHost: csHmacDomain, server: serverHmacDomain },
    violations,
  };
}

export async function auditStaticAntiRegression(packedNames, root = ROOT) {
  const hits = [];
  const mcpPacked = packedNames.filter((rel) => /^mcp\/.*\.mjs$/.test(rel));
  for (const rel of mcpPacked) {
    const content = await readFile(path.join(root, rel), 'utf8');
    for (const rule of REMOVED_LEGACY_CODE_PATTERNS) {
      if (rule.pattern.test(content)) {
        hits.push(`${rel}: ${rule.label}`);
      }
    }
  }
  if (hits.length > 0) {
    throw new Error(`Retired host routes or C-199 code found in shipped mcp/ modules: ${hits.join('; ')}`);
  }
  return { checkedMcpModules: mcpPacked.length, removedLegacyClean: true };
}

export async function runPackAudit({
  root = ROOT,
} = {}) {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  const packed = runNpmPackDryRun(root);
  const files = packed?.files ?? [];
  const names = files.map((entry) => entry.path);
  const packedSet = new Set(names);

  // 1. Forbidden files & strict docs/ allowlist (only the 6 Wiki docs + ATTRIBUTION.md).
  const forbidden = names.filter((name) => !SKILL_FILES.includes(name) && FORBIDDEN_PACK_PATTERN.test(name));
  const disallowedDocs = names.filter((name) => name.startsWith('docs/') && !ALLOWED_SHIPPED_DOCS.has(name));
  if (forbidden.length) throw new Error(`Forbidden files in npm package: ${forbidden.join(', ')}`);
  if (disallowedDocs.length) {
    throw new Error(
      `Disallowed docs/ files in npm package (only the 6 Wiki resources + ATTRIBUTION.md are permitted): ${disallowedDocs.join(', ')}`,
    );
  }
  for (const docRel of NON_WIKI_USER_DOCS) {
    if (!existsSync(path.join(root, docRel))) {
      throw new Error(`Expected non-Wiki user doc missing in repository: ${docRel}`);
    }
    if (packedSet.has(docRel)) {
      throw new Error(`Non-Wiki doc must not be shipped in npm package: ${docRel}`);
    }
  }

  // 2. Required runtime, DLL, Wiki, license, and external PSL files.
  const required = [
    'LICENSE',
    'THIRD_PARTY.md',
    'README.md',
    'README.en.md',
    'CHANGELOG.md',
    'mcp/server.mjs',
    'mcp/public-suffix-list.mjs',
    'scripts/windows-uia.ps1',
    'scripts/wcu-data-paths.ps1',
    'scripts/native/manifest.json',
    'scripts/native/wcu-ipc-netfx.exe',
    'scripts/native/wcu-control-netfx.exe',
    'scripts/win-control-host.cs',
    'scripts/win-ipc-bridge.ps1',
    'extension/manifest.json',
    'extension-host/host.mjs',
    ...REQUIRED_NATIVE_DLLS,
    ...REQUIRED_WIKI_RESOURCES,
    'docs/wiki/ATTRIBUTION.md',
  ];
  const missing = required.filter((name) => !packedSet.has(name));
  if (missing.length) throw new Error(`Missing files in npm package: ${missing.join(', ')}`);

  for (const kind of ['ipc', 'control', 'desktop']) {
    if (!verifiedWindowsHelper(kind, path.join(root, 'scripts'))) {
      throw new Error('Windows ' + kind + ' executable or source does not match scripts/native/manifest.json.');
    }
  }

  // 3. package.json hygiene: bin targets, exact files & slot registry, locked versions.
  const binEntries = Object.entries(pkg.bin || {});
  if (binEntries.length === 0) throw new Error('package.json must declare bin entries');
  for (const [binName, target] of binEntries) {
    if (!packedSet.has(target)) {
      throw new Error(`bin.${binName} target missing from npm package: ${target}`);
    }
  }
  const lockedVersions = validateLockedVersions(pkg, lock);
  const slotRegistry = validatePackageFilesSlots(pkg, packedSet, root);
  const skill = await auditSkill(root, names, pkg);

  // 4. License & external MPL-2.0 PSL compliance checks.
  if (pkg.license !== 'MIT') throw new Error(`Expected package license MIT, got: ${pkg.license}`);
  const licenseText = await readFile(path.join(root, 'LICENSE'), 'utf8');
  // Pin the entire MIT text and its notices, ignoring checkout line endings.
  const licenseHash = createHash('sha256').update(licenseText.replace(/\r\n/g, '\n').trimEnd()).digest('hex');
  if (licenseHash !== 'd57ff7204a74098e8402075dee057e891b4e2b4bb77c976185662be443357c52') {
    throw new Error('LICENSE must preserve the MIT license and all copyright notices');
  }
  const thirdPartyText = await readFile(path.join(root, 'THIRD_PARTY.md'), 'utf8');
  for (const token of ['MPL-2.0', 'public-suffix-list.mjs', 'OmniParser', 'Florence']) {
    if (!thirdPartyText.includes(token)) {
      throw new Error(`THIRD_PARTY.md missing required license provenance entry: ${token}`);
    }
  }
  const pslHead = (await readFile(path.join(root, 'mcp', 'public-suffix-list.mjs'), 'utf8')).slice(0, 512);
  if (!/MPL-2\.0/i.test(pslHead)) {
    throw new Error('mcp/public-suffix-list.mjs must retain its MPL-2.0 license header');
  }

  // 5. Default stdio, CLI, and landed M2 entrypoints zero-dependency static import graph audit.
  const defaultGraphEntries = [
    ...new Set([
      ...binEntries.map(([, target]) => target),
      'mcp/server.mjs',
      'mcp/standalone-runtime.mjs',
      ...slotRegistry.shippedSlots.map((s) => s.path).filter((rel) => rel.endsWith('.mjs')),
    ]),
  ];
  const staticGraph = await auditStaticImportGraph(defaultGraphEntries, packedSet, root);
  if (staticGraph.externalSpecifiers.length > 0) {
    throw new Error(
      `Default entry static import graph must not import third-party packages: ${staticGraph.externalSpecifiers.join(', ')}`,
    );
  }
  if (staticGraph.missingRelativeFiles.length > 0) {
    throw new Error(
      `Static imports missing from npm package files list: ${staticGraph.missingRelativeFiles.join(', ')}`,
    );
  }

  // 6. Static anti-regression (removed host routes / C-199) & extension identity audit.
  const antiRegression = await auditStaticAntiRegression(names, root);
  const extensionIdentity = await auditExtensionIdentity(root);
  if (extensionIdentity.violations.length > 0) {
    throw new Error(
      `Extension B-5 brand/identity audit failed:\n- ${extensionIdentity.violations.join('\n- ')}`,
    );
  }

  // 8. Content leak scan across docs & package manifest (including non-Wiki user docs).
  const scanFiles = [
    'README.md',
    'README.en.md',
    'CHANGELOG.md',
    'package.json',
    ...REQUIRED_WIKI_RESOURCES,
    ...NON_WIKI_USER_DOCS,
  ];
  for (const rel of scanFiles) {
    const content = await readFile(path.join(root, rel), 'utf8');
    if (LEAK_PATH_PATTERN.test(content)) throw new Error(`Local path leaked in ${rel}`);
  }

  return {
    checked: true,
    fileCount: names.length,
    totalBytes: packed?.size ?? 0,
    skill,
    wikiResources: REQUIRED_WIKI_RESOURCES.length,
    nonWikiDocsExcluded: NON_WIKI_USER_DOCS.length,
    nativeDlls: REQUIRED_NATIVE_DLLS.length,
    windowsIpcVerified: true,
    windowsControlVerified: true,
    windowsDesktopDependenciesVerified: true,
    zeroRuntimeDeps: lockedVersions.zeroRuntimeDeps,
    lockedVersions,
    slotRegistry: {
      streamsRegistered: slotRegistry.streamsRegistered,
      totalReservedSlots: slotRegistry.totalReservedSlots,
      shippedCount: slotRegistry.shippedSlots.length,
      pendingCount: slotRegistry.pendingSlots.length,
      pendingSlots: slotRegistry.pendingSlots,
    },
    staticGraphModules: staticGraph.checkedModules,
    antiRegression,
    extensionIdentity: {
      switched: extensionIdentity.switched,
      pendingOwner: extensionIdentity.pendingOwner,
      derivedDevId: extensionIdentity.derivedDevId,
      hostNames: extensionIdentity.hostNames,
      violationCount: extensionIdentity.violations.length,
    },
    licensesVerified: true,
  };
}

function parseCliArgs(argv) {
  let pack = false;
  let requireB5Identity = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--pack') pack = true;
    else if (arg === '--require-b5-identity') requireB5Identity = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check-build.mjs [--pack] [--require-b5-identity]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { pack, requireB5Identity };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const cli = parseCliArgs(process.argv.slice(2));
  let native;
  if (process.platform === 'win32') {
    const shell = path.win32.join(
      process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const check = spawnSync(
      shell,
      ['-NoProfile', '-File', path.join(import.meta.dirname, 'build-native.ps1'), '-Check'],
      { windowsHide: true, encoding: 'utf8' },
    );
    if (check.error || check.status !== 0) throw new Error(check.error?.message || check.stderr);
    native = JSON.parse(check.stdout);
  }

  let packAudit;
  if (cli.pack || cli.requireB5Identity) {
    packAudit = await runPackAudit({
      root: ROOT,
    });
  }

  console.log(
    JSON.stringify({
      native: native ?? 'Check native artifacts on Windows',
      ...(packAudit ? { packAudit } : {}),
    }),
  );
}
