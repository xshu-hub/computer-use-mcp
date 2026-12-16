// Occupancy guard, managed installation inspection, and cross-process update
// lock for standalone self-updates (C-189 / CFG-049 / CFG-050).
// Renaming the install directory away and straight back verifies nothing holds
// an open file handle or working directory inside it before an atomic swap.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { trustedRequest } from './diagnostics.mjs';

export const UPDATE_READY_ROUTE = '/api/update-ready';
export const STANDALONE_UPDATE_READY_ROUTE = '/api/update-ready';
export const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const UPDATE_LOCK_MARKER = 'wcu-update-lock-v1';
const DEFAULT_LOCK_STALE_MS = 5 * 60_000;
const activeInProcessLocks = new Set();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const lockError = (code, message) => Object.assign(new Error(message), { code, updateCode: code });

function normalizeLockKey(installDir) {
  const resolved = path.resolve(String(installDir || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

export function updateLockPath(installDir) {
  const resolved = path.resolve(installDir);
  return path.join(path.dirname(resolved), `.${path.basename(resolved)}.wcu-update.lock`);
}

function readLockRecord(lockFile) {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.marker === UPDATE_LOCK_MARKER &&
      Number.isSafeInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.generation === 'string' &&
      parsed.generation.length > 0
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function isUpdateLocked(installDir, { staleMs = DEFAULT_LOCK_STALE_MS, now = Date.now } = {}) {
  if (!installDir || !path.isAbsolute(installDir)) return false;
  const key = normalizeLockKey(installDir);
  if (activeInProcessLocks.has(key)) return true;
  const lockFile = updateLockPath(installDir);
  if (!fs.existsSync(lockFile)) return false;
  const record = readLockRecord(lockFile);
  if (!record) return false;
  if (!isPidAlive(record.pid)) return false;
  if (Number.isFinite(record.acquiredAt) && now() - record.acquiredAt > staleMs) return false;
  return true;
}

export function acquireUpdateLock(installDir, { staleMs = DEFAULT_LOCK_STALE_MS, now = Date.now } = {}) {
  if (!installDir || !path.isAbsolute(installDir)) {
    throw lockError('INVALID_INSTALL_DIR', 'installDir must be an absolute path.');
  }
  const resolved = path.resolve(installDir);
  const key = normalizeLockKey(resolved);
  if (activeInProcessLocks.has(key)) {
    throw lockError('UPDATE_LOCKED', 'Another update is already running for this installation.');
  }

  const parent = path.dirname(resolved);
  if (!fs.existsSync(parent)) {
    throw lockError('INVALID_INSTALL_DIR', `Parent directory does not exist: ${parent}`);
  }
  const lockFile = updateLockPath(resolved);
  const generation = randomUUID();
  const payload = JSON.stringify({
    marker: UPDATE_LOCK_MARKER,
    pid: process.pid,
    generation,
    acquiredAt: now(),
    installDir: resolved,
  });

  const tryCreate = () => {
    const fd = fs.openSync(lockFile, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, payload + '\n', 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };

  let created = false;
  for (let attempt = 0; attempt < 2 && !created; attempt++) {
    try {
      tryCreate();
      created = true;
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw lockError('UPDATE_LOCKED', `Could not acquire update lock (${error?.code ?? 'ERROR'}).`);
      }
      const existing = readLockRecord(lockFile);
      const stale = !existing ||
        !isPidAlive(existing.pid) ||
        (Number.isFinite(existing.acquiredAt) && now() - existing.acquiredAt > staleMs);
      if (attempt === 0 && stale) {
        try { fs.unlinkSync(lockFile); } catch { /* raced with another process */ }
        continue;
      }
      throw lockError('UPDATE_LOCKED', `Install directory update lock is held by PID ${existing?.pid ?? 'unknown'}.`);
    }
  }
  if (!created) {
    throw lockError('UPDATE_LOCKED', 'Install directory update lock is already held.');
  }

  activeInProcessLocks.add(key);
  let released = false;
  return {
    lockFile,
    generation,
    release() {
      if (released) return;
      released = true;
      activeInProcessLocks.delete(key);
      try {
        const current = readLockRecord(lockFile);
        if (current?.generation === generation) {
          fs.unlinkSync(lockFile);
        }
      } catch { /* ignore cleanup race */ }
    },
  };
}

export async function withUpdateLock(installDir, fn, options = {}) {
  const lock = acquireUpdateLock(installDir, options);
  try {
    return await fn(lock);
  } finally {
    lock.release();
  }
}

// Classify whether `installDir` is a managed standalone installation eligible
// for atomic self-update. Development git checkouts and symlinked directories
// are explicitly marked unmanaged so auto-update stays disabled with a hint.
export function inspectManagedInstall(installDir, { offline = false } = {}) {
  if (!installDir || typeof installDir !== 'string' || !path.isAbsolute(installDir)) {
    return {
      managed: false,
      installKind: 'invalid',
      reason: 'invalid_install_dir',
      installDir: String(installDir ?? ''),
      packageName: null,
      version: null,
      offline: Boolean(offline),
    };
  }
  const resolved = path.resolve(installDir);
  if (!fs.existsSync(resolved)) {
    return {
      managed: false,
      installKind: 'missing',
      reason: 'install_dir_missing',
      installDir: resolved,
      packageName: null,
      version: null,
      offline: Boolean(offline),
    };
  }
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    return {
      managed: false,
      installKind: 'invalid',
      reason: 'install_dir_unreadable',
      installDir: resolved,
      packageName: null,
      version: null,
      offline: Boolean(offline),
    };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return {
      managed: false,
      installKind: 'invalid',
      reason: stat.isSymbolicLink() ? 'symlink_install_dir' : 'install_dir_not_directory',
      installDir: resolved,
      packageName: null,
      version: null,
      offline: Boolean(offline),
    };
  }

  let manifest = null;
  const manifestPath = path.join(resolved, 'package.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        manifest = parsed;
      }
    } catch {
      manifest = null;
    }
  }
  const packageName = typeof manifest?.name === 'string' ? manifest.name : null;
  const version = typeof manifest?.version === 'string' ? manifest.version : null;

  if (fs.existsSync(path.join(resolved, '.git'))) {
    return {
      managed: false,
      installKind: 'dev-checkout',
      reason: 'dev_checkout',
      installDir: resolved,
      packageName,
      version,
      offline: Boolean(offline),
    };
  }
  if (!manifest || !version) {
    return {
      managed: false,
      installKind: 'invalid',
      reason: 'manifest_missing',
      installDir: resolved,
      packageName,
      version,
      offline: Boolean(offline),
    };
  }
  return {
    managed: true,
    installKind: 'managed',
    reason: null,
    installDir: resolved,
    packageName,
    version,
    offline: Boolean(offline),
  };
}

// { ready, checked, code? }. When `managed` is true (standalone updater-managed
// installation directory), probes the folder regardless of whether its parent is
// `node_modules`. Otherwise, only a package inside `node_modules` is
// probed so a dev checkout is left untouched.
export async function probeReplaceable(root = PLUGIN_ROOT, { managed = false, rename = fs.renameSync, wait = sleep, logger } = {}) {
  const parent = path.dirname(root);
  const modules = path.basename(parent).startsWith('@') ? path.dirname(parent) : parent;
  if (!managed && path.basename(modules).toLowerCase() !== 'node_modules') {
    return { ready: true, checked: false };
  }
  const aside = `${root}.wcu-update-check-${process.pid}`;
  try { rename(root, aside); }
  catch (error) { return { ready: false, checked: true, code: String(error?.code || 'ERROR') }; }
  // Back in the same moment. Something that opened a file in the moved folder
  // meanwhile (an indexer, a scanner) lets go shortly; keep retrying without
  // blocking the caller.
  for (let attempt = 1; ; attempt++) {
    try { rename(aside, root); return { ready: true, checked: true }; }
    catch (error) {
      if (attempt === 1) logger?.warn?.('computer-use-mcp: the update check is putting the install folder back: %s', error?.message ?? error);
      if (attempt >= 600) throw error;
      await wait(attempt < 40 ? 25 : 100);
    }
  }
}

// Route handler for POST /api/update-ready. Returns ready=false with
// OPERATION_BUSY while another update is active so folders are never moved
// mid-replacement.
export function createUpdateReadyHandler({ probe = probeReplaceable, logger, busy = () => false, root = PLUGIN_ROOT, managed = false } = {}) {
  return async (request, response) => {
    const send = (status, data) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(data));
    };
    if (!trustedRequest(request)) return send(403, { ok: false });
    if (request.method !== 'POST') return send(405, { ok: false });
    if (busy() || isUpdateLocked(root)) return send(200, { ok: true, ready: false, checked: false, code: 'OPERATION_BUSY' });
    try {
      const result = await probe(root, { managed, logger });
      if (!result.ready) logger?.warn?.('computer-use-mcp: an update was not started: something holds the install folder open (%s)', result.code);
      send(200, { ok: true, ...result });
    } catch (error) {
      logger?.error?.('computer-use-mcp: the update check could not put the install folder back: %s', error?.message ?? error);
      send(500, { ok: false, error: String(error?.message || error).slice(0, 300) });
    }
  };
}
