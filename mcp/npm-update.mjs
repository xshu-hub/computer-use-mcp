// Check, stage, verify, atomically replace, and roll back a standalone managed
// computer-use-mcp installation (C-189 / CFG-049 / CFG-050).
// Zero external dependencies: pure-JS SemVer, SRI/SHA-1 integrity checks,
// safe ustar/PAX .tgz extraction, three-registry mirror fallback (official ->
// Tencent -> npmmirror), occupancy lock protection, and automatic rollback.
import path from 'node:path';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import {
  inspectManagedInstall,
  isUpdateLocked,
  probeReplaceable,
  withUpdateLock,
} from './update-guard.mjs';

export const STANDALONE_UPDATE_ROUTE = '/api/update';
export const DEFAULT_PACKAGE_NAME = '@xshu/computer-use-mcp';
export const OFFICIAL_REGISTRY = 'https://registry.npmjs.org';
export const NPM_MIRRORS = Object.freeze([
  'https://mirrors.cloud.tencent.com/npm',
  'https://registry.npmmirror.com',
]);
export const DEFAULT_REGISTRIES = Object.freeze([OFFICIAL_REGISTRY, ...NPM_MIRRORS]);

const MAX_TARBALL_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 4096;
const MAX_EXTRACTED_BYTES = 128 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

const readManifest = directory => JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { updateCode: code, code, ...extra });

// The unscoped npm name is also used by an unrelated project. A matching
// repository prevents accidental cross-project upgrades. It does not replace
// registry trust, archive integrity or the staged directory digest.
export const UPDATE_REPOSITORY = 'https://github.com/xshu-hub/computer-use-mcp';
export function assertUpdateProject(manifest, packageName = DEFAULT_PACKAGE_NAME) {
  const repository = typeof manifest?.repository === 'string' ? manifest.repository : manifest?.repository?.url;
  const address = typeof repository === 'string'
    ? repository.trim().toLowerCase().replace(/^git\+/, '').replace(/\/$/, '').replace(/\.git$/, '') : '';
  if (!packageName || manifest?.name !== packageName || address !== UPDATE_REPOSITORY) {
    throw fail('UPDATE_PROJECT_MISMATCH',
      'The package name and repository must match ' + packageName + ' at ' + UPDATE_REPOSITORY +
      '. Use a local build or a registry serving this project.');
  }
}

// Pure-JS zero-dependency SemVer helpers (avoids requiring external `semver` package).
const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').map(id => (/^\d+$/.test(id) ? Number(id) : id)) : [],
    build: m[5] ?? '',
    version: `${m[1]}.${m[2]}.${m[3]}${m[4] ? '-' + m[4] : ''}`,
  };
}

export function validSemver(raw) {
  return parseSemver(raw)?.version ?? null;
}

export function compareSemver(a, b) {
  const pa = typeof a === 'object' && a ? a : parseSemver(a);
  const pb = typeof b === 'object' && b ? b : parseSemver(b);
  if (!pa || !pb) throw new TypeError(`Invalid semver comparison: ${String(a)} vs ${String(b)}`);
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  const ap = pa.prerelease, bp = pb.prerelease;
  if (!ap.length && !bp.length) return 0;
  if (!ap.length) return 1;
  if (!bp.length) return -1;
  const len = Math.max(ap.length, bp.length);
  for (let i = 0; i < len; i++) {
    if (i >= ap.length) return -1;
    if (i >= bp.length) return 1;
    const ai = ap[i], bi = bp[i];
    if (ai === bi) continue;
    const an = typeof ai === 'number', bn = typeof bi === 'number';
    if (an && bn) return ai > bi ? 1 : -1;
    if (an !== bn) return an ? -1 : 1;
    return ai > bi ? 1 : -1;
  }
  return 0;
}

export function validSemverRange(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === '*' || /^x(?:\.x){0,2}$/i.test(trimmed)) return '*';
  const branches = trimmed.split(/\s*\|\|\s*/);
  if (branches.some(b => !b.trim())) return null;
  const tokenRe = /^(?:>=|<=|>|<|=|\^|~)?v?(?:\d+|x|\*)(?:\.(?:\d+|x|\*)){0,2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/i;
  for (const branch of branches) {
    const tokens = branch.trim().split(/\s+/);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === '-' && i > 0 && i < tokens.length - 1) continue;
      if (!tokenRe.test(tok)) return null;
    }
  }
  return trimmed;
}

export const builtinSemver = Object.freeze({
  valid: validSemver,
  clean: validSemver,
  validRange: validSemverRange,
  compare: compareSemver,
  gt: (a, b) => compareSemver(a, b) > 0,
  gte: (a, b) => compareSemver(a, b) >= 0,
  lt: (a, b) => compareSemver(a, b) < 0,
  lte: (a, b) => compareSemver(a, b) <= 0,
  eq: (a, b) => compareSemver(a, b) === 0,
});

// ---------------------------------------------------------------------------
// Managed Updater Sibling Paths & State Persistence

export function managedUpdaterPaths(installDir) {
  const resolved = path.resolve(installDir);
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  return {
    installDir: resolved,
    parent,
    base,
    stagedDir: path.join(parent, `.${base}.wcu-staged`),
    stagedReceiptFile: path.join(parent, `.${base}.wcu-staged-receipt.json`),
    rollbackDir: path.join(parent, `.${base}.wcu-rollback`),
    stateFile: path.join(parent, `.${base}.wcu-update-state.json`),
  };
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

// ---------------------------------------------------------------------------
// URL Validation, Cryptographic Integrity & Deterministic Directory Sign-Off

export function assertSafeRegistryUrl(rawUrl, label = 'registry URL') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw fail('INVALID_REGISTRY_URL', `Invalid ${label}: must be a non-empty URL.`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw fail('INVALID_REGISTRY_URL', `Invalid ${label}: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw fail('INVALID_REGISTRY_URL', `${label} must not embed credentials.`);
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto === 'https:') return parsed.href.replace(/\/+$/, '');
  if (proto === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return parsed.href.replace(/\/+$/, '');
  }
  throw fail('INVALID_REGISTRY_URL', `${label} must use HTTPS (or loopback HTTP for local testing): ${rawUrl}`);
}

function safeDigestEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function verifyTarballIntegrity(buffer, { integrity = null, shasum = null, requireIntegrity = true } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw fail('UPDATE_INTEGRITY_FAILED', 'Downloaded tarball is empty.');
  }
  const sha512B64 = createHash('sha512').update(buffer).digest('base64');
  const sha256B64 = createHash('sha256').update(buffer).digest('base64');
  const sha256Hex = createHash('sha256').update(buffer).digest('hex');
  const sha1Hex = createHash('sha1').update(buffer).digest('hex');
  const sha1B64 = createHash('sha1').update(buffer).digest('base64');

  const hasIntegrity = typeof integrity === 'string' && integrity.trim().length > 0;
  const hasShasum = typeof shasum === 'string' && shasum.trim().length > 0;
  if (!hasIntegrity && !hasShasum) {
    if (requireIntegrity) {
      throw fail('UPDATE_INTEGRITY_FAILED', 'Registry metadata did not provide integrity or shasum for tarball verification.');
    }
    return {
      verified: false,
      sri: `sha512-${sha512B64}`,
      sha256: sha256Hex,
      shasum: sha1Hex,
    };
  }

  if (hasIntegrity) {
    const tokens = integrity.trim().split(/\s+/).filter(Boolean);
    let matched = false;
    let checked = 0;
    for (const token of tokens) {
      const m = /^(sha512|sha256|sha1)-([A-Za-z0-9+/=]+)$/i.exec(token);
      if (!m) continue;
      checked++;
      const alg = m[1].toLowerCase();
      const expected = m[2];
      const actual = alg === 'sha512' ? sha512B64 : alg === 'sha256' ? sha256B64 : sha1B64;
      if (safeDigestEqual(actual, expected)) matched = true;
    }
    if (checked === 0 || !matched) {
      throw fail('UPDATE_INTEGRITY_FAILED', `Tarball SRI integrity mismatch (expected ${integrity.trim()}).`);
    }
  }

  if (hasShasum) {
    const expectedHex = shasum.trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(expectedHex) || !safeDigestEqual(sha1Hex, expectedHex)) {
      throw fail('UPDATE_INTEGRITY_FAILED', `Tarball SHA-1 shasum mismatch (expected ${expectedHex}, got ${sha1Hex}).`);
    }
  }

  return {
    verified: true,
    sri: `sha512-${sha512B64}`,
    sha256: sha256Hex,
    shasum: sha1Hex,
  };
}

// Pure-JS safe POSIX ustar / PAX / GNU-longname .tgz extractor (zero external
// binaries or npm deps; blocks traversal, absolute paths, symlinks, hardlinks).
function parseTarOctal(buf, start, length) {
  const raw = buf.subarray(start, start + length).toString('ascii').replace(/\0.*$/, '').trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw fail('UPDATE_INTEGRITY_FAILED', `Malformed tar octal field: ${raw}`);
  }
  return parseInt(raw, 8);
}

function parseTarString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const zero = slice.indexOf(0);
  return (zero === -1 ? slice : slice.subarray(0, zero)).toString('utf8');
}

function verifyTarHeaderChecksum(block) {
  const declared = parseTarOctal(block, 148, 8);
  let unsignedSum = 0;
  for (let i = 0; i < 512; i++) {
    unsignedSum += (i >= 148 && i < 156) ? 32 : block[i];
  }
  if (declared !== unsignedSum) {
    throw fail('UPDATE_INTEGRITY_FAILED', 'Tarball header checksum mismatch.');
  }
}

function parsePaxRecords(buf) {
  const out = {};
  const text = buf.toString('utf8');
  let offset = 0;
  while (offset < text.length) {
    const sp = text.indexOf(' ', offset);
    if (sp === -1) break;
    const len = Number(text.slice(offset, sp));
    if (!Number.isSafeInteger(len) || len <= 0) break;
    const record = text.slice(sp + 1, offset + len);
    const eq = record.indexOf('=');
    if (eq > 0) {
      out[record.slice(0, eq)] = record.slice(eq + 1).replace(/\n$/, '');
    }
    offset += len;
  }
  return out;
}

function normalizeTarEntryPath(rawPath, stripPackagePrefix) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw fail('UPDATE_INTEGRITY_FAILED', `Unsafe tarball entry path: ${JSON.stringify(rawPath)}`);
  }
  let cleaned = rawPath.replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '.') return null;
  if (stripPackagePrefix) {
    if (cleaned === 'package') return null;
    if (cleaned.startsWith('package/')) cleaned = cleaned.slice('package/'.length);
  }
  if (!cleaned || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) {
    throw fail('UPDATE_INTEGRITY_FAILED', `Tarball entry must be relative: ${rawPath}`);
  }
  const parts = cleaned.split('/');
  if (parts.some(seg => !seg || seg === '.' || seg === '..')) {
    throw fail('UPDATE_INTEGRITY_FAILED', `Tarball path traversal blocked: ${rawPath}`);
  }
  return parts.join('/');
}

export function extractTarballTgz(tgzBuffer, destDir, {
  maxFiles = MAX_EXTRACTED_FILES,
  maxBytes = MAX_EXTRACTED_BYTES,
} = {}) {
  if (!Buffer.isBuffer(tgzBuffer) || tgzBuffer.length === 0) {
    throw fail('UPDATE_INTEGRITY_FAILED', 'Empty tarball buffer.');
  }
  let tar;
  try {
    tar = gunzipSync(tgzBuffer, { maxOutputLength: maxBytes + 4 * 1024 * 1024 });
  } catch (error) {
    throw fail('UPDATE_INTEGRITY_FAILED', `Could not decompress tarball: ${error?.message ?? error}`);
  }
  if (tar.length < 1024 || tar.length % 512 !== 0) {
    throw fail('UPDATE_INTEGRITY_FAILED', 'Invalid tar archive alignment.');
  }

  // First pass: detect standard npm `package/` top-level prefix.
  const entries = [];
  let offset = 0;
  let paxNext = null;
  let gnuLongName = null;
  let totalBytes = 0;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every(byte => byte === 0)) break;

    verifyTarHeaderChecksum(header);
    const typeFlag = String.fromCharCode(header[156] || 48);
    const nameField = parseTarString(header, 0, 100);
    const prefixField = parseTarString(header, 345, 155);
    const baseName = prefixField ? `${prefixField}/${nameField}` : nameField;
    let size = parseTarOctal(header, 124, 12);
    if (paxNext && paxNext.size !== undefined) {
      const paxSize = Number(paxNext.size);
      if (Number.isSafeInteger(paxSize) && paxSize >= 0) size = paxSize;
    }
    const padded = Math.ceil(size / 512) * 512;
    if (offset + size > tar.length || offset + padded > tar.length) {
      throw fail('UPDATE_INTEGRITY_FAILED', 'Truncated tar entry payload.');
    }
    const body = tar.subarray(offset, offset + size);
    offset += padded;

    if (typeFlag === 'x') {
      paxNext = parsePaxRecords(body);
      continue;
    }
    if (typeFlag === 'g') {
      continue;
    }
    if (typeFlag === 'L') {
      gnuLongName = body.toString('utf8').replace(/\0.*$/, '');
      continue;
    }
    const fullName = paxNext?.path ?? gnuLongName ?? baseName;
    paxNext = null;
    gnuLongName = null;

    if (typeFlag === '5') {
      entries.push({ kind: 'dir', rawPath: fullName, body: null });
    } else if (typeFlag === '0' || typeFlag === '\0') {
      totalBytes += size;
      if (totalBytes > maxBytes) {
        throw fail('UPDATE_INTEGRITY_FAILED', 'Extracted tarball exceeds maximum allowed size.');
      }
      if (entries.length >= maxFiles) {
        throw fail('UPDATE_INTEGRITY_FAILED', 'Extracted tarball exceeds maximum file count.');
      }
      entries.push({ kind: 'file', rawPath: fullName, body });
    } else {
      throw fail('UPDATE_INTEGRITY_FAILED', `Unsupported or unsafe tar entry type "${typeFlag}" for ${fullName}.`);
    }
  }

  const nonEmptyPaths = entries.map(e => e.rawPath.replace(/^\.\/+/, '').replace(/\/+$/, '')).filter(Boolean);
  const stripPackagePrefix = nonEmptyPaths.length > 0 && nonEmptyPaths.every(p => p === 'package' || p.startsWith('package/'));
  const resolvedDest = path.resolve(destDir);
  mkdirSync(resolvedDest, { recursive: true });

  let filesExtracted = 0;
  for (const entry of entries) {
    const rel = normalizeTarEntryPath(entry.rawPath, stripPackagePrefix);
    if (!rel) continue;
    const outPath = path.resolve(resolvedDest, ...rel.split('/'));
    if (outPath !== resolvedDest && !outPath.startsWith(resolvedDest + path.sep)) {
      throw fail('UPDATE_INTEGRITY_FAILED', `Tarball entry escapes staging directory: ${entry.rawPath}`);
    }
    if (entry.kind === 'dir') {
      mkdirSync(outPath, { recursive: true });
    } else {
      mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileSync(outPath, entry.body);
      filesExtracted++;
    }
  }
  return { filesExtracted, totalBytes };
}

export function computeDirectoryDigest(dir) {
  const root = path.resolve(dir);
  const hash = createHash('sha256');
  let fileCount = 0;

  function walk(current, relPrefix) {
    const names = readdirSync(current).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const full = path.join(current, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        hash.update(`L\0${rel}\0${readlinkSync(full)}\n`);
        continue;
      }
      if (stat.isDirectory()) {
        hash.update(`D\0${rel}\n`);
        walk(full, rel);
        continue;
      }
      if (stat.isFile()) {
        const fileHash = createHash('sha256').update(readFileSync(full)).digest('hex');
        hash.update(`F\0${rel}\0${stat.size}\0${fileHash}\n`);
        fileCount++;
      }
    }
  }

  walk(root, '');
  return {
    digest: hash.digest('hex'),
    fileCount,
  };
}

// ---------------------------------------------------------------------------
// Policy Guard for CFG-049 (update.check=true) & CFG-050 (update.auto=false)

export function evaluateAutoUpdatePolicy({
  config = null,
  installDir,
  offline = false,
  env = process.env,
} = {}) {
  const checkEnabled = config?.update?.check !== false;
  const autoEnabled = config?.update?.auto === true;
  const isOffline = Boolean(offline || env?.WCU_UPDATE_OFFLINE === '1');
  const install = inspectManagedInstall(installDir, { offline: isOffline });

  const notices = [];
  let checkScheduled = true;
  let checkReason = 'enabled';
  if (isOffline) {
    checkScheduled = false;
    checkReason = 'offline';
    notices.push('Offline mode is active: automatic update checks and auto-updates are disabled.');
  } else if (!checkEnabled) {
    checkScheduled = false;
    checkReason = 'check_disabled';
    notices.push('Automatic update checks are disabled (update.check=false). Run explicit `update --check` to check manually.');
  }

  let autoUpdateScheduled = false;
  let autoUpdateReason = 'disabled_by_config';
  if (!autoEnabled) {
    autoUpdateReason = 'disabled_by_config';
    notices.push('Auto-update is disabled (update.auto=false). Enable `update.auto` explicitly to schedule managed updates.');
  } else if (isOffline) {
    autoUpdateReason = 'offline';
    notices.push('Auto-update is disabled while offline.');
  } else if (!checkEnabled) {
    autoUpdateReason = 'check_disabled';
    notices.push('Auto-update requires `update.check=true` and is currently paused.');
  } else if (!install.managed) {
    autoUpdateReason = install.reason || 'unmanaged_install';
    notices.push(
      install.installKind === 'dev-checkout'
        ? 'Auto-update is disabled for development git checkouts; update with git instead.'
        : `Auto-update is disabled because installation directory is not managed (${autoUpdateReason}).`,
    );
  } else {
    autoUpdateScheduled = true;
    autoUpdateReason = 'scheduled';
  }

  return {
    checkEnabled,
    autoEnabled,
    offline: isOffline,
    managed: install.managed,
    installKind: install.installKind,
    installReason: install.reason,
    currentVersion: install.version,
    packageName: install.packageName,
    checkScheduled,
    checkReason,
    autoUpdateScheduled,
    autoUpdateReason,
    notices,
  };
}

// ---------------------------------------------------------------------------
// Three-Mirror Registry Check & Tarball Staging

function resolveRegistryList({ registry = OFFICIAL_REGISTRY, registries } = {}) {
  const rawList = Array.isArray(registries) && registries.length > 0
    ? registries
    : (registry === OFFICIAL_REGISTRY ? DEFAULT_REGISTRIES : [registry]);
  return rawList.map(source => assertSafeRegistryUrl(String(source), 'registry URL'));
}

// Standalone update checker (C-189): probes npm official registry,
// Tencent mirror and npmmirror in order, falling back on network error / 408 / 429 / 5xx.
export async function checkStandaloneUpdate({
  currentVersion,
  packageName = DEFAULT_PACKAGE_NAME,
  registry = OFFICIAL_REGISTRY,
  registries,
  fetchImpl = fetch,
  signal,
  timeoutMs = 8000,
} = {}) {
  const sources = resolveRegistryList({ registry, registries });
  const attemptedSources = [];
  let failure;
  for (const cleanSource of sources) {
    let response;
    try {
      const reqSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
      response = await fetchImpl(`${cleanSource}/${encodeURIComponent(packageName)}/latest`, {
        cache: 'no-store',
        redirect: 'error',
        signal: reqSignal,
      });
    } catch (error) {
      signal?.throwIfAborted?.();
      const message = String(error?.message ?? error).slice(0, 200);
      attemptedSources.push({ source: cleanSource, error: message });
      failure = fail('NPM_CHECK_FAILED', message);
      continue;
    }
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      attemptedSources.push({ source: cleanSource, status: response.status });
      failure = fail('NPM_CHECK_FAILED', 'npm HTTP ' + response.status);
      continue;
    }
    if (!response.ok) {
      throw fail('NPM_CHECK_FAILED', 'npm HTTP ' + response.status);
    }
    const manifest = await response.json();
    assertUpdateProject(manifest, packageName);
    const latestVersion = validSemver(manifest?.version);
    if (!latestVersion) throw fail('NPM_CHECK_FAILED', 'Invalid version in registry response');
    const cur = validSemver(currentVersion);
    const updateAvailable = cur ? builtinSemver.gt(latestVersion, cur) : true;
    attemptedSources.push({ source: cleanSource, status: response.status, ok: true });
    const dist = manifest?.dist && typeof manifest.dist === 'object'
      ? {
        tarball: typeof manifest.dist.tarball === 'string' ? manifest.dist.tarball : null,
        integrity: typeof manifest.dist.integrity === 'string' ? manifest.dist.integrity : null,
        shasum: typeof manifest.dist.shasum === 'string' ? manifest.dist.shasum : null,
      }
      : null;
    return {
      ok: true,
      packageName,
      currentVersion: cur ?? String(currentVersion ?? ''),
      latestVersion,
      updateAvailable,
      source: cleanSource,
      attemptedSources,
      ...(dist ? { dist } : {}),
      manifest,
    };
  }
  throw failure ?? fail('NPM_CHECK_FAILED', 'npm unavailable');
}

async function readResponseBuffer(response, maxBytes = MAX_TARBALL_DOWNLOAD_BYTES) {
  if (typeof response.arrayBuffer === 'function') {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw fail('UPDATE_INTEGRITY_FAILED', 'Tarball exceeds maximum allowed download size.');
    }
    return Buffer.from(ab);
  }
  if (typeof response.bytes === 'function') {
    const bytes = await response.bytes();
    if (bytes.byteLength > maxBytes) {
      throw fail('UPDATE_INTEGRITY_FAILED', 'Tarball exceeds maximum allowed download size.');
    }
    return Buffer.from(bytes);
  }
  throw fail('NPM_DOWNLOAD_FAILED', 'Fetch implementation did not return binary payload.');
}

function buildTarballCandidates({ manifest, packageName, targetVersion, sources }) {
  const urls = [];
  const add = raw => {
    if (!raw || typeof raw !== 'string') return;
    const safe = assertSafeRegistryUrl(raw, 'tarball URL');
    if (!urls.includes(safe)) urls.push(safe);
  };
  if (manifest?.dist?.tarball) add(manifest.dist.tarball);
  const shortName = packageName.includes('/') ? packageName.split('/').pop() : packageName;
  for (const source of sources) {
    add(`${source}/${encodeURIComponent(packageName)}/-/${encodeURIComponent(shortName)}-${encodeURIComponent(targetVersion)}.tgz`);
  }
  return urls;
}

export async function downloadAndStageFromRegistries({
  stageDir,
  packageName = DEFAULT_PACKAGE_NAME,
  targetVersion,
  manifest = null,
  registry = OFFICIAL_REGISTRY,
  registries,
  fetchImpl = fetch,
  signal,
  timeoutMs = 30_000,
  requireIntegrity = true,
} = {}) {
  const cleanTarget = validSemver(targetVersion ?? manifest?.version);
  if (!cleanTarget) throw fail('RESOLVED_VERSION_MISMATCH', 'Invalid target version.');
  const sources = resolveRegistryList({ registry, registries });

  let resolvedManifest = manifest;
  let resolvedSource = sources[0];
  if (!resolvedManifest || validSemver(resolvedManifest.version) !== cleanTarget || !resolvedManifest.dist) {
    const check = await checkStandaloneUpdate({
      currentVersion: '0.0.0',
      packageName,
      registries: sources,
      fetchImpl,
      signal,
      timeoutMs: Math.min(timeoutMs, 10_000),
    });
    if (check.latestVersion !== cleanTarget) {
      throw fail('RESOLVED_VERSION_MISMATCH', `Registry latest version ${check.latestVersion} does not match target ${cleanTarget}.`);
    }
    resolvedManifest = check.manifest;
    resolvedSource = check.source;
  }

  assertUpdateProject(resolvedManifest, packageName);
  const candidates = buildTarballCandidates({
    manifest: resolvedManifest,
    packageName,
    targetVersion: cleanTarget,
    sources: [resolvedSource, ...sources.filter(s => s !== resolvedSource)],
  });
  const integrity = resolvedManifest?.dist?.integrity ?? null;
  const shasum = resolvedManifest?.dist?.shasum ?? null;

  let failure = null;
  let downloaded = null;
  let usedUrl = null;
  for (const tarballUrl of candidates) {
    let response;
    try {
      const reqSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
      response = await fetchImpl(tarballUrl, {
        cache: 'no-store',
        redirect: 'error',
        signal: reqSignal,
      });
    } catch (error) {
      signal?.throwIfAborted?.();
      failure = fail('NPM_DOWNLOAD_FAILED', String(error?.message ?? error).slice(0, 200));
      continue;
    }
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      failure = fail('NPM_DOWNLOAD_FAILED', `Tarball download HTTP ${response.status}`);
      continue;
    }
    if (!response.ok) {
      throw fail('NPM_DOWNLOAD_FAILED', `Tarball download HTTP ${response.status}`);
    }
    downloaded = await readResponseBuffer(response);
    usedUrl = tarballUrl;
    break;
  }
  if (!downloaded) {
    throw failure ?? fail('NPM_DOWNLOAD_FAILED', 'Could not download package tarball from any configured registry.');
  }

  const verified = verifyTarballIntegrity(downloaded, { integrity, shasum, requireIntegrity });
  const extracted = extractTarballTgz(downloaded, stageDir);
  return {
    source: resolvedSource,
    tarballUrl: usedUrl,
    integrity: verified.sri,
    shasum: verified.shasum,
    sha256: verified.sha256,
    integrityVerified: verified.verified,
    filesExtracted: extracted.filesExtracted,
    totalBytes: extracted.totalBytes,
  };
}

// ---------------------------------------------------------------------------
// Staging, Atomic Swap, Automatic Rollback, Explicit Rollback & Status

function verifyStagedReceiptOnDisk(paths, expectedVersion = null) {
  const receipt = readJsonSafe(paths.stagedReceiptFile);
  if (!receipt || !existsSync(paths.stagedDir)) return null;
  if (expectedVersion && receipt.version !== expectedVersion) return null;
  const manifest = readManifest(paths.stagedDir);
  if (!manifest || manifest.version !== receipt.version) {
    throw fail('UPDATE_INTEGRITY_FAILED', 'Staged manifest does not match sign-off receipt.');
  }
  const actual = computeDirectoryDigest(paths.stagedDir);
  if (typeof receipt.contentDigest !== 'string' || !safeDigestEqual(actual.digest, receipt.contentDigest)) {
    throw fail('UPDATE_INTEGRITY_FAILED', 'Staged directory content digest failed sign-off verification.');
  }
  return { receipt, manifest, contentDigest: actual.digest, fileCount: actual.fileCount };
}

export async function stageStandaloneUpdate({
  installDir,
  packageName = DEFAULT_PACKAGE_NAME,
  targetVersion,
  currentVersion,
  manifest = null,
  registry = OFFICIAL_REGISTRY,
  registries,
  fetchImpl = fetch,
  stageUpdate,
  verifyInstall,
  requireIntegrity = true,
  signal,
  now = Date.now,
} = {}) {
  if (!installDir || !path.isAbsolute(installDir)) {
    throw fail('INVALID_INSTALL_DIR', 'installDir must be an absolute path.');
  }
  if (existsSync(path.join(installDir, '.git'))) {
    throw fail('DEV_CHECKOUT_UNSUPPORTED', 'Development git checkouts are updated via git, not standalone self-update.');
  }
  const install = inspectManagedInstall(installDir);
  if (!install.managed) {
    throw fail('INVALID_INSTALL_DIR', `Installation directory is not managed (${install.reason ?? 'invalid'}).`);
  }
  const effectiveCurrent = validSemver(currentVersion) ?? validSemver(install.version);
  const cleanTarget = validSemver(targetVersion ?? manifest?.version);
  if (!cleanTarget) throw fail('RESOLVED_VERSION_MISMATCH', 'Invalid target version.');
  if (effectiveCurrent && !builtinSemver.gt(cleanTarget, effectiveCurrent)) {
    throw fail('RESOLVED_VERSION_MISMATCH', 'Target version must be newer than current version.');
  }
  signal?.throwIfAborted?.();

  return withUpdateLock(installDir, async () => {
    const paths = managedUpdaterPaths(installDir);
    const runId = randomUUID().slice(0, 8);
    const tmpStage = path.join(paths.parent, `.${paths.base}.wcu-stage-${runId}`);
    const oldStaged = path.join(paths.parent, `.${paths.base}.wcu-staged-old-${runId}`);
    await mkdir(tmpStage, { recursive: true });
    try {
      let downloadMeta = null;
      if (typeof stageUpdate === 'function') {
        await stageUpdate(tmpStage, { targetVersion: cleanTarget, signal, manifest });
      } else {
        downloadMeta = await downloadAndStageFromRegistries({
          stageDir: tmpStage,
          packageName: packageName || install.packageName || DEFAULT_PACKAGE_NAME,
          targetVersion: cleanTarget,
          manifest,
          registry,
          registries,
          fetchImpl,
          signal,
          requireIntegrity,
        });
      }
      signal?.throwIfAborted?.();

      const stagedManifest = readManifest(tmpStage);
      if (stagedManifest?.version !== cleanTarget) {
        throw fail('RESOLVED_VERSION_MISMATCH', `Staged version ${stagedManifest?.version} does not match ${cleanTarget}.`);
      }
      assertUpdateProject(stagedManifest, packageName);
      if (typeof verifyInstall === 'function') {
        await verifyInstall(tmpStage, { targetVersion: cleanTarget, manifest: stagedManifest });
      }
      signal?.throwIfAborted?.();

      const { digest: contentDigest, fileCount } = computeDirectoryDigest(tmpStage);
      const receipt = {
        v: 1,
        packageName: stagedManifest.name ?? packageName,
        version: cleanTarget,
        previousVersion: effectiveCurrent ?? null,
        source: downloadMeta?.source ?? null,
        tarballUrl: downloadMeta?.tarballUrl ?? null,
        integrity: downloadMeta?.integrity ?? null,
        shasum: downloadMeta?.shasum ?? null,
        integrityVerified: Boolean(downloadMeta?.integrityVerified),
        contentDigest,
        fileCount,
        stagedAt: now(),
      };

      if (existsSync(paths.stagedDir)) {
        await rename(paths.stagedDir, oldStaged);
      }
      try {
        await rename(tmpStage, paths.stagedDir);
      } catch (swapError) {
        if (existsSync(oldStaged) && !existsSync(paths.stagedDir)) {
          await rename(oldStaged, paths.stagedDir).catch(() => {});
        }
        throw swapError;
      }
      await rm(oldStaged, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      await writeJsonAtomic(paths.stagedReceiptFile, receipt);

      const prevState = readJsonSafe(paths.stateFile) ?? { v: 1 };
      await writeJsonAtomic(paths.stateFile, {
        ...prevState,
        v: 1,
        installDir: paths.installDir,
        currentVersion: effectiveCurrent ?? null,
        lastAction: 'stage',
        staged: receipt,
        updatedAt: now(),
      });

      return {
        ok: true,
        action: 'stage',
        staged: true,
        installDir: paths.installDir,
        stagedDir: paths.stagedDir,
        targetVersion: cleanTarget,
        previousVersion: effectiveCurrent ?? null,
        source: receipt.source,
        integrity: receipt.integrity,
        contentDigest,
        fileCount,
        receipt,
      };
    } catch (error) {
      await rm(tmpStage, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
      throw error;
    }
  });
}

// Standalone atomic installer (C-189):
// 1. Reject dev git checkout (left to git/package manager).
// 2. Acquire exclusive update lock + occupancy probe via probeReplaceable(installDir, { managed: true }).
// 3. Reuse verified pre-staged directory OR stage new build (via custom stageUpdate or 3-mirror download+integrity).
// 4. Verify staged version, content digest sign-off & optional verifyInstall callback.
// 5. Atomic swap (installDir -> backup, stage -> installDir) with automatic rollback on failure.
// 6. When keepBackup=true, persist rollback snapshot + state receipt for `update --rollback`.
export async function applyStandaloneUpdate({
  installDir,
  packageName = DEFAULT_PACKAGE_NAME,
  targetVersion,
  currentVersion,
  manifest = null,
  registry = OFFICIAL_REGISTRY,
  registries,
  fetchImpl,
  stageUpdate,
  verifyInstall,
  verifyLive,
  probe = probeReplaceable,
  requireIntegrity = true,
  fromStaged = false,
  keepBackup = false,
  signal,
  logger,
  now = Date.now,
} = {}) {
  if (!installDir || !path.isAbsolute(installDir)) {
    throw fail('INVALID_INSTALL_DIR', 'installDir must be an absolute path.');
  }
  if (existsSync(path.join(installDir, '.git'))) {
    throw fail('DEV_CHECKOUT_UNSUPPORTED', 'Development git checkouts are updated via git, not standalone self-update.');
  }
  const paths = managedUpdaterPaths(installDir);
  const existingManifest = existsSync(path.join(installDir, 'package.json')) ? readManifest(installDir) : null;
  const effectiveCurrent = validSemver(currentVersion) ?? validSemver(existingManifest?.version);

  const preStagedReceipt = fromStaged ? readJsonSafe(paths.stagedReceiptFile) : null;
  const cleanTarget = validSemver(targetVersion ?? manifest?.version ?? preStagedReceipt?.version);
  if (!cleanTarget) throw fail('RESOLVED_VERSION_MISMATCH', 'Invalid target version.');
  if (effectiveCurrent && !builtinSemver.gt(cleanTarget, effectiveCurrent)) {
    throw fail('RESOLVED_VERSION_MISMATCH', 'Target version must be newer than current version.');
  }

  const canDownloadFromRegistry = typeof stageUpdate !== 'function' && !fromStaged && (
    manifest?.dist ||
    (Array.isArray(registries) && registries.length > 0) ||
    typeof fetchImpl === 'function'
  );
  if (typeof stageUpdate !== 'function' && !fromStaged && !canDownloadFromRegistry) {
    throw fail('UPDATER_UNAVAILABLE', 'No stageUpdate handler supplied for standalone update.');
  }
  signal?.throwIfAborted?.();

  return withUpdateLock(installDir, async () => {
    const probeResult = await probe(installDir, { managed: true, logger });
    if (!probeResult?.ready) {
      throw fail('UPDATE_LOCKED', `Install directory is in use (${probeResult?.code ?? 'LOCKED'}).`);
    }
    signal?.throwIfAborted?.();

    const runId = randomUUID().slice(0, 8);
    const stageDir = path.join(paths.parent, `.${paths.base}.wcu-stage-${runId}`);
    const backupDir = path.join(paths.parent, `.${paths.base}.wcu-backup-${runId}`);
    const failedDir = path.join(paths.parent, `.${paths.base}.wcu-failed-${runId}`);
    const oldRollbackDir = path.join(paths.parent, `.${paths.base}.wcu-rollback-old-${runId}`);

    let usingPreStaged = false;
    let downloadMeta = null;
    let stagedSignoff = null;
    let swapped = false;
    let backedUp = false;

    try {
      if (fromStaged) {
        const verified = verifyStagedReceiptOnDisk(paths, cleanTarget);
        if (!verified) {
          throw fail('UPDATE_STAGE_MISSING', `No verified staged build found for version ${cleanTarget}.`);
        }
        assertUpdateProject(verified.manifest, packageName);
        stagedSignoff = verified.receipt;
        usingPreStaged = true;
        await rename(paths.stagedDir, stageDir);
        if (typeof verifyInstall === 'function') {
          await verifyInstall(stageDir, { targetVersion: cleanTarget, manifest: verified.manifest });
        }
      } else {
        await mkdir(stageDir, { recursive: true });
        if (typeof stageUpdate === 'function') {
          await stageUpdate(stageDir, { targetVersion: cleanTarget, signal, manifest });
        } else {
          downloadMeta = await downloadAndStageFromRegistries({
            stageDir,
            packageName: packageName || existingManifest?.name || DEFAULT_PACKAGE_NAME,
            targetVersion: cleanTarget,
            manifest,
            registry,
            registries,
            fetchImpl: fetchImpl ?? fetch,
            signal,
            requireIntegrity,
          });
        }
        signal?.throwIfAborted?.();

        const stagedManifest = readManifest(stageDir);
        if (stagedManifest?.version !== cleanTarget) {
          throw fail('RESOLVED_VERSION_MISMATCH', `Staged version ${stagedManifest?.version} does not match ${cleanTarget}.`);
        }
        assertUpdateProject(stagedManifest, packageName);
        if (typeof verifyInstall === 'function') {
          await verifyInstall(stageDir, { targetVersion: cleanTarget, manifest: stagedManifest });
        }
        const computed = computeDirectoryDigest(stageDir);
        stagedSignoff = {
          v: 1,
          packageName: stagedManifest.name ?? packageName,
          version: cleanTarget,
          previousVersion: effectiveCurrent ?? null,
          source: downloadMeta?.source ?? null,
          integrity: downloadMeta?.integrity ?? null,
          shasum: downloadMeta?.shasum ?? null,
          integrityVerified: Boolean(downloadMeta?.integrityVerified),
          contentDigest: computed.digest,
          fileCount: computed.fileCount,
          stagedAt: now(),
        };
      }
      signal?.throwIfAborted?.();

      // Atomic swap phase: move current -> backup, stage -> installDir.
      await rename(installDir, backupDir);
      backedUp = true;
      await rename(stageDir, installDir);
      swapped = true;

      const liveManifest = readManifest(installDir);
      if (liveManifest?.version !== cleanTarget) {
        throw fail('RESOLVED_VERSION_MISMATCH', 'Installed version verification failed after swap.');
      }
      assertUpdateProject(liveManifest, packageName);
      if (typeof verifyLive === 'function') {
        await verifyLive(installDir, { targetVersion: cleanTarget, manifest: liveManifest, signoff: stagedSignoff });
      }

      if (usingPreStaged) {
        await rm(paths.stagedReceiptFile, { force: true }).catch(() => {});
      }

      let rollbackAvailable = false;
      if (keepBackup) {
        if (existsSync(paths.rollbackDir)) {
          await rename(paths.rollbackDir, oldRollbackDir).catch(() => {});
        }
        await rename(backupDir, paths.rollbackDir);
        await rm(oldRollbackDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
        rollbackAvailable = true;
        const prevState = readJsonSafe(paths.stateFile) ?? { v: 1 };
        await writeJsonAtomic(paths.stateFile, {
          ...prevState,
          v: 1,
          installDir: paths.installDir,
          currentVersion: cleanTarget,
          previousVersion: effectiveCurrent ?? null,
          lastAction: 'apply',
          lastReceipt: stagedSignoff,
          staged: null,
          rollback: {
            available: true,
            version: effectiveCurrent ?? null,
            createdAt: now(),
            backupDir: paths.rollbackDir,
          },
          updatedAt: now(),
        });
      } else {
        await rm(backupDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      }

      return {
        ok: true,
        action: 'apply',
        updated: true,
        installedVersion: cleanTarget,
        previousVersion: effectiveCurrent ?? currentVersion ?? null,
        source: stagedSignoff?.source ?? null,
        integrity: stagedSignoff?.integrity ?? null,
        contentDigest: stagedSignoff?.contentDigest ?? null,
        rollbackAvailable,
        restartRequired: true,
      };
    } catch (original) {
      if (backedUp) {
        try {
          if (swapped && existsSync(installDir)) {
            await rename(installDir, failedDir).catch(() => {});
          }
          if (existsSync(backupDir) && !existsSync(installDir)) {
            await rename(backupDir, installDir);
          }
          await rm(failedDir, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
        } catch {
          throw fail('UPDATE_RECOVERY_REQUIRED', backupDir);
        }
      } else if (usingPreStaged && existsSync(stageDir) && !existsSync(paths.stagedDir)) {
        await rename(stageDir, paths.stagedDir).catch(() => {});
      }
      await rm(stageDir, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
      throw original;
    }
  });
}

export async function rollbackStandaloneUpdate({
  installDir,
  probe = probeReplaceable,
  signal,
  logger,
  now = Date.now,
} = {}) {
  if (!installDir || !path.isAbsolute(installDir)) {
    throw fail('INVALID_INSTALL_DIR', 'installDir must be an absolute path.');
  }
  if (existsSync(path.join(installDir, '.git'))) {
    throw fail('DEV_CHECKOUT_UNSUPPORTED', 'Development git checkouts cannot use standalone rollback.');
  }
  const paths = managedUpdaterPaths(installDir);
  if (!existsSync(paths.rollbackDir) || !existsSync(path.join(paths.rollbackDir, 'package.json'))) {
    throw fail('UPDATE_ROLLBACK_UNAVAILABLE', 'No rollback backup is available for this installation.');
  }
  signal?.throwIfAborted?.();

  return withUpdateLock(installDir, async () => {
    const probeResult = await probe(installDir, { managed: true, logger });
    if (!probeResult?.ready) {
      throw fail('UPDATE_LOCKED', `Install directory is in use (${probeResult?.code ?? 'LOCKED'}).`);
    }
    signal?.throwIfAborted?.();

    const currentManifest = existsSync(path.join(installDir, 'package.json')) ? readManifest(installDir) : null;
    const backupManifest = readManifest(paths.rollbackDir);
    const restoredVersion = validSemver(backupManifest?.version);
    if (!restoredVersion) {
      throw fail('UPDATE_ROLLBACK_UNAVAILABLE', 'Rollback backup manifest is invalid.');
    }

    const runId = randomUUID().slice(0, 8);
    const displacedDir = path.join(paths.parent, `.${paths.base}.wcu-displaced-${runId}`);
    let displaced = false;
    let restored = false;
    try {
      await rename(installDir, displacedDir);
      displaced = true;
      await rename(paths.rollbackDir, installDir);
      restored = true;

      const liveManifest = readManifest(installDir);
      if (liveManifest?.version !== restoredVersion) {
        throw fail('RESOLVED_VERSION_MISMATCH', 'Rollback version verification failed.');
      }
      await rm(displacedDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});

      const prevState = readJsonSafe(paths.stateFile) ?? { v: 1 };
      await writeJsonAtomic(paths.stateFile, {
        ...prevState,
        v: 1,
        installDir: paths.installDir,
        currentVersion: restoredVersion,
        previousVersion: currentManifest?.version ?? null,
        lastAction: 'rollback',
        rollback: { available: false, version: null, createdAt: null },
        updatedAt: now(),
      });

      return {
        ok: true,
        action: 'rollback',
        rolledBack: true,
        restoredVersion,
        previousVersion: currentManifest?.version ?? null,
        restartRequired: true,
      };
    } catch (error) {
      if (displaced) {
        try {
          if (restored && existsSync(installDir)) {
            await rename(installDir, paths.rollbackDir).catch(() => {});
          }
          if (existsSync(displacedDir) && !existsSync(installDir)) {
            await rename(displacedDir, installDir);
          }
        } catch {
          throw fail('UPDATE_RECOVERY_REQUIRED', displacedDir);
        }
      }
      throw error;
    }
  });
}

export function getUpdateStatus({
  installDir,
  config = null,
  env = process.env,
  offline = false,
  currentVersion = null,
} = {}) {
  const policy = evaluateAutoUpdatePolicy({ config, installDir, offline, env });
  const paths = installDir && path.isAbsolute(installDir) ? managedUpdaterPaths(installDir) : null;
  const state = paths ? readJsonSafe(paths.stateFile) : null;

  let staged = null;
  if (paths && existsSync(paths.stagedDir) && existsSync(paths.stagedReceiptFile)) {
    const receipt = readJsonSafe(paths.stagedReceiptFile);
    if (receipt) {
      staged = {
        available: true,
        version: receipt.version ?? null,
        source: receipt.source ?? null,
        integrity: receipt.integrity ?? null,
        contentDigest: receipt.contentDigest ?? null,
        stagedAt: receipt.stagedAt ?? null,
      };
    }
  }

  let rollback = { available: false, version: null, createdAt: null };
  if (paths && existsSync(paths.rollbackDir) && existsSync(path.join(paths.rollbackDir, 'package.json'))) {
    try {
      const rbManifest = readManifest(paths.rollbackDir);
      rollback = {
        available: true,
        version: rbManifest?.version ?? state?.rollback?.version ?? null,
        createdAt: state?.rollback?.createdAt ?? null,
      };
    } catch { /* ignore unreadable backup */ }
  }

  return {
    ok: true,
    action: 'status',
    installDir: paths?.installDir ?? String(installDir ?? ''),
    packageName: policy.packageName ?? DEFAULT_PACKAGE_NAME,
    currentVersion: validSemver(currentVersion) ?? policy.currentVersion ?? null,
    managed: policy.managed,
    installKind: policy.installKind,
    locked: paths ? isUpdateLocked(paths.installDir) : false,
    policy: {
      check: policy.checkEnabled,
      auto: policy.autoEnabled,
      offline: policy.offline,
    },
    autoSchedule: {
      checkScheduled: policy.checkScheduled,
      checkReason: policy.checkReason,
      autoUpdateScheduled: policy.autoUpdateScheduled,
      autoUpdateReason: policy.autoUpdateReason,
    },
    registries: [...DEFAULT_REGISTRIES],
    staged,
    rollback,
    lastAction: state?.lastAction ?? null,
    updatedAt: state?.updatedAt ?? null,
    notices: policy.notices,
  };
}

export async function scheduleAutoUpdateIfAllowed({
  config = null,
  installDir,
  offline = false,
  packageName = DEFAULT_PACKAGE_NAME,
  registry = OFFICIAL_REGISTRY,
  registries,
  fetchImpl = fetch,
  stageUpdate,
  verifyInstall,
  verifyLive,
  probe = probeReplaceable,
  requireIntegrity = true,
  signal,
  logger,
  env = process.env,
  now = Date.now,
} = {}) {
  const policy = evaluateAutoUpdatePolicy({ config, installDir, offline, env });
  if (!policy.autoUpdateScheduled) {
    return {
      ok: true,
      action: 'auto',
      scheduled: false,
      updated: false,
      reason: policy.autoUpdateReason,
      policy: {
        check: policy.checkEnabled,
        auto: policy.autoEnabled,
        offline: policy.offline,
        managed: policy.managed,
        installKind: policy.installKind,
      },
      notices: policy.notices,
    };
  }

  const check = await checkStandaloneUpdate({
    currentVersion: policy.currentVersion,
    packageName: packageName || policy.packageName || DEFAULT_PACKAGE_NAME,
    registry,
    registries,
    fetchImpl,
    signal,
  });
  if (!check.updateAvailable) {
    return {
      ok: true,
      action: 'auto',
      scheduled: true,
      updated: false,
      reason: 'up_to_date',
      currentVersion: check.currentVersion,
      latestVersion: check.latestVersion,
      source: check.source,
      notices: policy.notices,
    };
  }

  const applied = await applyStandaloneUpdate({
    installDir,
    packageName: check.packageName,
    targetVersion: check.latestVersion,
    currentVersion: check.currentVersion,
    manifest: check.manifest,
    registry,
    registries,
    fetchImpl,
    stageUpdate,
    verifyInstall,
    verifyLive,
    probe,
    requireIntegrity,
    keepBackup: true,
    signal,
    logger,
    now,
  });
  return {
    ...applied,
    action: 'auto',
    scheduled: true,
    notices: policy.notices,
  };
}
