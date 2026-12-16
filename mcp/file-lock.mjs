import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, fstatSync, linkSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function publishFileLock(file, owner) {
  const staged = path.join(path.dirname(file), '.lock-' + owner.generation + '.pending');
  let fd;
  try {
    fd = openSync(staged, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify(owner));
    linkSync(staged, file);
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
      try { unlinkSync(staged); } catch { /* the published lock is authoritative */ }
    }
  }
}

function readLock(file, parse) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.size > 4096n) return null;
    const owner = parse(readFileSync(fd, 'utf8'));
    return { owner, touched: Number(info.mtimeMs),
      generation: owner?.generation ?? [info.ino, info.mtimeNs, info.size].join('/') };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function tryRecoverFileLock(file, { marker, parse, createOwner, isDead, remove, staleMs = 10000 }, depth = 0) {
  const snapshot = readLock(file, raw => parse(raw, marker));
  const dead = record => record && (record.owner ? isDead(record.owner) : Date.now() - record.touched > staleMs);
  if (!dead(snapshot) || depth > 32) return false;
  // Each recovery generation has its own guard. If its owner dies, a second
  // recovery guard serializes removal of that guard before replacement.
  const directory = realpathSync.native(path.dirname(file));
  const physical = path.join(directory, path.basename(file));
  const key = process.platform === 'win32' ? physical.toLowerCase() : physical;
  const suffix = createHash('sha256').update(key + '\0' + snapshot.generation).digest('hex').slice(0, 32);
  const guard = path.join(path.dirname(file), '.recover-' + suffix);
  const recoveryOptions = { marker: marker.replace(/-recover$/, '') + '-recover', parse, createOwner, isDead, remove, staleMs };
  try {
    publishFileLock(guard, createOwner(recoveryOptions.marker));
  } catch (error) {
    if (error.code === 'EEXIST') tryRecoverFileLock(guard, recoveryOptions, depth + 1);
    return false;
  }
  try {
    const live = readLock(file, raw => parse(raw, marker));
    return live?.generation === snapshot.generation && dead(live) ? remove(file) : false;
  } finally {
    remove(guard);
  }
}

export function windowsPidReused(owner) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(owner?.pid) || owner.pid <= 0 ||
      !Number.isFinite(owner.acquiredAt) || !Number.isFinite(owner.startTimeMs) || Date.now() - owner.acquiredAt < 2000) return false;
  try {
    const processStart = execFileSync(process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${owner.pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToFileTimeUtc()`],
    { windowsHide: true, encoding: 'utf8', timeout: 1200, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!/^\d+$/.test(processStart)) return false;
    const milliseconds = Number((BigInt(processStart) - 116444736000000000n) / 10000n);
    return milliseconds > owner.startTimeMs + 250;
  } catch { return false; }
}
