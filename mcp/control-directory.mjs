import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { connect, createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

export function limitedErrorLog(logger, windowMs = 60000, now = Date.now) {
  const recent = new Map();
  return error => {
    const key = String(error?.message ?? error), time = now(), seen = recent.get(key);
    if (seen && time - seen.at < windowMs) { seen.skipped++; return; }
    recent.delete(key); recent.set(key, { at: time, skipped: 0 });
    while (recent.size > 16) recent.delete(recent.keys().next().value);
    logger.error(error);
    if (seen?.skipped) {
      logger.warn?.('computer-use-mcp: the error above occurred %d more times in the last %d s.', seen.skipped, Math.round((time - seen.at) / 1000));
    }
  };
}

// Each instance keeps its control files in a directory named after its process,
// so a later start can distinguish a crash remnant from a live directory.
// Only this application's own temporary directories are eligible for cleanup.
export const CONTROL_PREFIXES = Object.freeze(['wcu-control-']);
const CONTROL_OWNER_RE = /^wcu-control-(\d+)-[^-]+$/;
const CONTROL_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

const processAlive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
};

const controlPipe = dir => process.platform === 'win32'
  ? '\\\\.\\pipe\\' + path.basename(dir)
  : path.join(dir, 'control.sock');

// A pipe belongs to this instance lifetime; unlike a PID it cannot be reused
// by an unrelated process after a crash. No polling or process queries.
export async function holdControlDir(dir) {
  mkdirSync(dir, { recursive: true });
  const server = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => server.once('error', reject).listen(controlPipe(dir), resolve));
  server.on('error', () => {});
  server.unref();
  try {
    writeFileSync(path.join(dir, '.pipe-owner'), '1');
  } catch (error) {
    server.close();
    throw error;
  }
  return () => server.close();
}

function controlPipeAlive(dir) {
  return new Promise(resolve => {
    const socket = connect(controlPipe(dir));
    const finish = alive => { socket.destroy(); resolve(alive); };
    socket.once('connect', () => finish(true));
    socket.once('error', error => finish(!['ENOENT', 'ECONNREFUSED'].includes(error.code)));
    socket.setTimeout(250, () => finish(true));
  });
}

export function removeControlDir(dir) {
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
  } catch (error) {
    if (error.code !== 'ENOENT') return false;
  }
  return !existsSync(dir);
}

export async function sweepControlDirs({
  tmp = os.tmpdir(),
  keep,
  now = Date.now(),
  maxAgeMs = CONTROL_MAX_AGE_MS,
  alive = processAlive,
} = {}) {
  const removed = [];
  let names;
  try { names = readdirSync(tmp); } catch { return removed; }
  for (const name of names) {
    if (!CONTROL_PREFIXES.some(prefix => name.startsWith(prefix))) continue;
    const dir = path.join(tmp, name);
    if (dir === keep) continue;
    const owner = CONTROL_OWNER_RE.exec(name);
    let orphan = false;
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      if (existsSync(path.join(dir, '.pipe-owner'))) orphan = !await controlPipeAlive(dir);
      else if (owner) {
        const pid = Number(owner[1]);
        orphan = pid !== process.pid && !alive(pid);
      } else {
        let touched = lstatSync(dir).mtimeMs;
        for (const file of readdirSync(dir)) {
          touched = Math.max(touched, lstatSync(path.join(dir, file)).mtimeMs);
        }
        orphan = now - touched > maxAgeMs;
      }
    } catch { continue; }
    if (orphan && removeControlDir(dir)) removed.push(name);
  }
  return removed;
}

function atomicWriteRaw(filePath, content) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

// Self-healing control directory manager:
// Keeps authoritative in-memory snapshots of all managed control files
// (settings, state, activity, host-ports, etc.) and restores the directory and
// files automatically if an external temp-file cleaner deletes them at runtime.
export async function createControlDirectoryManager({
  dir,
  baseDir = os.tmpdir(),
  prefix = 'wcu-control-',
  initialFiles = {},
  holdPipe = true,
  logger = console,
  onRecover = () => {},
} = {}) {
  const targetDir = dir || path.join(baseDir, `${prefix}${process.pid}-${randomBytes(4).toString('hex')}`);
  mkdirSync(targetDir, { recursive: true });

  const logError = limitedErrorLog(logger);
  const snapshots = new Map();
  let releasePipe = null;
  let timer = null;
  let closed = false;
  let recoveryCount = 0;

  if (holdPipe) {
    releasePipe = await holdControlDir(targetDir);
  }

  function serialize(data) {
    return typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n';
  }

  function filePathFor(name) {
    if (!name || path.isAbsolute(name) || name.includes('..') || name.includes('/') || name.includes('\\')) {
      throw new Error(`Invalid control file name: ${name}`);
    }
    return path.join(targetDir, name);
  }

  function writeFile(name, data) {
    if (closed) throw new Error('Control directory manager is closed');
    const serialized = serialize(data);
    snapshots.set(name, serialized);
    const full = filePathFor(name);
    atomicWriteRaw(full, serialized);
    if (holdPipe && !existsSync(path.join(targetDir, '.pipe-owner'))) {
      try { writeFileSync(path.join(targetDir, '.pipe-owner'), '1'); } catch { /* ignore */ }
    }
    return full;
  }

  function deleteFile(name) {
    snapshots.delete(name);
    try { unlinkSync(filePathFor(name)); } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  function readFile(name, { parseJson = false } = {}) {
    const full = filePathFor(name);
    let content;
    try {
      content = readFileSync(full, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT' && snapshots.has(name)) {
        content = snapshots.get(name);
      } else {
        throw error;
      }
    }
    return parseJson ? JSON.parse(content) : content;
  }

  function ensure() {
    if (closed) return { recovered: false, restoredFiles: [] };
    const restoredFiles = [];
    let dirMissing = false;
    try {
      dirMissing = !existsSync(targetDir) || !lstatSync(targetDir).isDirectory();
    } catch {
      dirMissing = true;
    }
    if (dirMissing) {
      mkdirSync(targetDir, { recursive: true });
    }
    if (holdPipe && !existsSync(path.join(targetDir, '.pipe-owner'))) {
      try {
        writeFileSync(path.join(targetDir, '.pipe-owner'), '1');
        restoredFiles.push('.pipe-owner');
      } catch (error) {
        logError(error);
      }
    }
    for (const [name, content] of snapshots.entries()) {
      const full = filePathFor(name);
      if (!existsSync(full)) {
        try {
          atomicWriteRaw(full, content);
          restoredFiles.push(name);
        } catch (error) {
          logError(error);
        }
      }
    }
    const recovered = dirMissing || restoredFiles.length > 0;
    if (recovered) {
      recoveryCount++;
      onRecover({ dir: targetDir, dirMissing, restoredFiles, recoveryCount });
    }
    return { recovered, dirMissing, restoredFiles, recoveryCount };
  }

  for (const [name, value] of Object.entries(initialFiles)) {
    writeFile(name, value);
  }

  function startSelfHealing(intervalMs = 1500) {
    if (timer || closed) return;
    timer = setInterval(() => {
      try { ensure(); } catch (error) { logError(error); }
    }, intervalMs);
    timer.unref?.();
  }

  function close({ remove = false } = {}) {
    if (closed) return;
    closed = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (releasePipe) {
      try { releasePipe(); } catch { /* ignore */ }
      releasePipe = null;
    }
    if (remove) {
      removeControlDir(targetDir);
    }
  }

  return {
    dir: targetDir,
    filePath: filePathFor,
    writeFile,
    deleteFile,
    readFile,
    ensure,
    startSelfHealing,
    close,
    getStats: () => ({
      dir: targetDir,
      files: [...snapshots.keys()],
      recoveryCount,
      closed,
    }),
  };
}
