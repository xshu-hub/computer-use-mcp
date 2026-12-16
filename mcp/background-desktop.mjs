import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { watchFile, unwatchFile } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { atomicJsonAsync, DEFAULT_POWERSHELL, WORK_DIR } from './takeover.mjs';

export function backgroundDesktopArgs(name) {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    fileURLToPath(new URL('../scripts/background-desktop.ps1', import.meta.url)), '-DesktopName', name];
}

// The server asks the desktop supervisor for the hidden desktop by writing this file
// next to the one where the adapter then puts the desktop's name.
export const backgroundRequestFile = file => file.replace(/\.json$/i, '') + '-request.json';

export function startBackgroundDesktop(onExit, { fixture, env = process.env } = {}) {
  if (process.platform !== 'win32') throw new Error('WCU_BACKGROUND_DESKTOP_UNAVAILABLE: use a native Windows host.');
  const name = 'Wincu-' + randomUUID().replaceAll('-', '');
  const child = spawn(DEFAULT_POWERSHELL, [...backgroundDesktopArgs(name), '-Own', ...(fixture ? ['-Fixture', fixture] : [])],
    { cwd: WORK_DIR, windowsHide: true, env });
  let disposed = false, started = false, stderr = '';
  child.stdin.on('error', () => {}); // The owner may already have exited at cleanup.
  child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-2048); });
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    if (!disposed && started) onExit?.(new Error(stderr.trim() || `Background desktop owner exited (${signal ?? code})`));
    resolve();
  }));
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Background desktop startup timed out')), 20000);
    child.once('error', reject);
    closed.then(() => reject(new Error(stderr.trim() || 'Background desktop owner closed before startup')));
    lines.on('line', line => {
      if (line !== name) return;
      started = true;
      resolve();
    });
    closed.then(() => clearTimeout(timeout));
    lines.once('close', () => {
      if (!started) reject(new Error(stderr.trim() || 'Background desktop owner closed its output before startup'));
    });
  });
  function dispose() {
    if (!disposed) {
      disposed = true;
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 3000);
      timer.unref();
      closed.then(() => clearTimeout(timer));
    }
    return closed;
  }
  return { name, pid: child.pid, ready: ready.then(() => { lines.close(); }, error => { void dispose(); throw error; }), dispose };
}

export function createBackgroundDesktopOwner({ controlFile, fixture, env }) {
  const requestFile = controlFile && backgroundRequestFile(controlFile);
  let owner, published, closed;
  const remove = file => file && rm(file, { force: true, maxRetries: 3 }).catch(() => {});
  let publication = Promise.resolve();
  function setState(value) {
    if (!controlFile) return Promise.resolve();
    publication = publication.catch(() => {}).then(() => value ? atomicJsonAsync(controlFile, value) : remove(controlFile));
    return publication;
  }
  async function ensure(signal) {
    signal?.throwIfAborted();
    if (closed) throw Error('COMPUTER_USE_STOPPING');
    if (!owner) {
      const child = owner = startBackgroundDesktop(() => {
        if (owner !== child) return;
        owner = undefined;
        void setState(null);
      }, { fixture, env });
      published = child.ready.then(async () => {
        if (closed || owner !== child) throw Error('WCU_BACKGROUND_DESKTOP_UNAVAILABLE');
        await setState({ name: child.name, pid: child.pid });
        return child.name;
      }).catch(async error => {
        await child.dispose();
        if (owner === child) owner = undefined;
        throw error;
      });
    }
    if (!signal) return published;
    const cancelled = Promise.withResolvers();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try { return await Promise.race([published, cancelled.promise]); }
    finally { signal.removeEventListener('abort', abort); }
  }
  function request(current) {
    // watchFile also reports a missing file at startup and on deletion.
    // Starting an owner on that notification prevents an idle broker exiting.
    if (closed || !current.isFile()) return;
    void ensure().catch(() => closed ? undefined : setState({ at: Date.now(), error: 'WCU_BACKGROUND_DESKTOP_UNAVAILABLE' }));
  }
  return {
    ensure,
    name: () => owner?.name,
    async start() {
      if (!requestFile) return;
      await Promise.all([remove(controlFile), remove(requestFile)]);
      watchFile(requestFile, { persistent: false, interval: 100 }, request);
    },
    async close() {
      closed = true;
      if (requestFile) unwatchFile(requestFile, request);
      await owner?.dispose();
      await published?.catch(() => {});
      owner = undefined;
      await Promise.all([setState(null), remove(requestFile)]);
    },
  };
}
