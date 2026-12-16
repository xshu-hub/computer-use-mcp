import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { verifiedWindowsHelper } from './native-helpers.mjs';
import { browserError } from './browser-target-queue.mjs';
import { IN_WSL, isDrvFsPath } from './browser-wsl.mjs';
import { isWindowsPathString, windowsPath } from './data-paths.mjs';

const contention = new Set(['EACCES', 'EBUSY', 'EEXIST', 'ENOTEMPTY', 'EPERM', 'ENOTDIR', 'EISDIR', 'ERR_FS_EISDIR']);
const mightBeBusy = error => error.code === 'ENOENT' || contention.has(error.code);
const ownerPattern = /^owner-(\d+)-[a-f0-9]{16}$/;
const incompleteClaimMs = 2000;
const bootTime = Math.round((Date.now() / 1000 - os.uptime()) / 10) * 10;

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function removeEmpty(directory) {
  try { rmdirSync(directory); }
  catch (error) { if (!mightBeBusy(error)) throw error; }
}

function reap(lock, deadStaging = false) {
  try {
    const entry = lstatSync(lock);
    if (entry.isFile()) {
      const pid = Number(readFileSync(lock, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0 && pid <= 0xffffffff) {
        if (alive(pid)) return { pid };
      } else if (Date.now() - entry.mtimeMs < incompleteClaimMs) {
        // An old server may still be between creating its PID file and writing it.
        return {};
      }
      const current = lstatSync(lock);
      if (!current.isFile() || current.ino !== entry.ino || current.mtimeMs !== entry.mtimeMs || current.size !== entry.size) return {};
      unlinkSync(lock);
      return { removed: true };
    }
    if (!entry.isDirectory()) return { unexpected: true };
    const entries = readdirSync(lock);
    if (entries.length > 1) return { unexpected: true };
    if (!entries.length && !deadStaging && Date.now() - entry.mtimeMs < incompleteClaimMs) return {};
    if (entries.length === 1) {
      const owner = ownerPattern.exec(entries[0]);
      if (!owner) return { unexpected: true };
      const pid = Number(owner[1]);
      if (alive(pid)) return { pid };
      unlinkSync(path.join(lock, entries[0]));
    }
    rmdirSync(lock);
    return { removed: true };
  } catch (error) {
    if (!mightBeBusy(error)) throw error;
    return {};
  }
}

// Windows rename can replace an existing regular file with a directory.
// Claim with mkdir there, so an older server's live PID file remains intact.
// Only a successful creation AND owner marker on the same directory grant the lock.
function claim(lock, pending, marker) {
  if (process.platform !== 'win32') { renameSync(pending, lock); return; }
  mkdirSync(lock);
  const created = lstatSync(lock);
  try { writeFileSync(path.join(lock, marker), '', { flag: 'wx' }); }
  catch (error) { if (error.code !== 'ENOENT') removeEmpty(lock); throw error; }
  const current = lstatSync(lock);
  if (current.ino === created.ino) return;
  unlinkSync(path.join(lock, marker));
  const error = new Error('Another server replaced the empty lock directory');
  error.code = 'EBUSY';
  throw error;
}

export async function acquireProfileLock(lock, { timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const marker = 'owner-' + process.pid + '-' + randomBytes(8).toString('hex');
  const directory = path.dirname(lock), prefix = path.basename(lock) + '.pending-';
  const pending = process.platform === 'win32' ? null : mkdtempSync(path.join(directory, prefix + process.pid + '-'));
  let acquired = false;
  const release = async target => {
    for (let attempt = 0; ; attempt++) {
      try { unlinkSync(path.join(target, marker)); break; }
      catch (error) {
        if (error.code === 'ENOENT') break;
        if (!contention.has(error.code) || attempt >= 5) break;
        await delay(50);
      }
    }
    removeEmpty(target);
  };
  try {
    if (pending) writeFileSync(path.join(pending, marker), '', { flag: 'wx' });
    let retriedRemoval = false;
    for (;;) {
      try { claim(lock, pending, marker); acquired = true; break; }
      catch (error) { if (!mightBeBusy(error)) throw error; }
      const { removed, pid, unexpected } = reap(lock);
      if (removed && !retriedRemoval) { retriedRemoval = true; continue; }
      if (unexpected || Date.now() >= deadline) {
        const reason = unexpected ? 'The profile lock contains unexpected files.' :
          pid ? 'The profile lock belongs to running process ' + pid + '.' : 'Another Computer Use server may be using this browser. Try again.';
        throw new Error('BROWSER_PROFILE_BUSY: ' + reason);
      }
      await delay(100);
    }
    try {
      for (const entry of readdirSync(directory)) {
        if (!entry.startsWith(prefix)) continue;
        const owner = /^(\d+)-[A-Za-z0-9]{6}$/.exec(entry.slice(prefix.length));
        if (owner && !alive(Number(owner[1]))) reap(path.join(directory, entry), true);
      }
    } catch (error) { if (!mightBeBusy(error)) throw error; }
    return () => release(lock);
  } catch (error) {
    if (acquired || pending) await release(acquired ? lock : pending);
    throw error;
  }
}

export async function profileLock(profile, action) {
  const release = await acquireProfileLock(profile + '.wcu-lock');
  try { return await action(); }
  finally { await release(); }
}

const executeFile = promisify(execFile);

export async function browserProcessIdentity(pid, namespace) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === 'win32') {
      const helper = process.env.WCU_DISABLE_PRECOMPILED !== '1' && verifiedWindowsHelper('ipc');
      const { stdout } = helper
        ? await executeFile(helper, ['-Action', 'process-start', '-ProcessId', String(pid)], { windowsHide: true, timeout: 7000 })
        : await executeFile(process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().Ticks }`],
        { windowsHide: true, timeout: 15000 });
      const started = stdout.trim();
      return /^\d+$/.test(started) ? { pid, namespace, started } : started || alive(pid) ? undefined : null;
    }
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return { pid, namespace, started: `${boot}:${start}` };
  } catch (error) {
    if (process.platform !== 'win32' && error.code === 'ENOENT' && !alive(pid)) return null;
    return undefined;
  }
}

async function profileHasBrowser(profile) {
  const onWindows = process.platform === 'win32' || IN_WSL && (isWindowsPathString(profile) || isDrvFsPath(profile));
  if (onWindows) {
    const winProfile = windowsPath(profile, { wsl: IN_WSL });
    if (!isWindowsPathString(winProfile)) return undefined;
    // PowerShell 5.1 also interprets curly quotes as syntax. Decode the path as data.
    const encodedPath = Buffer.from(winProfile, 'utf8').toString('base64');
    const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Management; " +
      `$profilePath=[regex]::Escape([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}'))); ` +
      String.raw`$pattern='(?:^|\s)(?:"--user-data-dir=' + $profilePath + '"|--user-data-dir="' + $profilePath + '"|--user-data-dir=' + $profilePath + ')(?=\s|$)'; ` +
      "$q=New-Object Management.ManagementObjectSearcher('SELECT CommandLine FROM Win32_Process'); " +
      "foreach($p in $q.Get()) { if ($p.CommandLine -and $p.CommandLine -match $pattern) { [Console]::WriteLine('present'); exit } }; [Console]::WriteLine('absent')";
    try {
      const { stdout } = await executeFile(process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { windowsHide: true, timeout: 7000 });
      return stdout.trim() === 'present' ? true : stdout.trim() === 'absent' ? false : undefined;
    } catch { return undefined; }
  }
  const flag = '--user-data-dir=' + profile;
  try {
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        if (readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').includes(flag)) return true;
      } catch (error) {
        if (!['ENOENT', 'EACCES', 'EPERM', 'ESRCH'].includes(error.code)) return undefined;
      }
    }
    return false;
  } catch { return undefined; }
}

// Each fixed slot has one immutable generation marker. Removing that marker
// cannot remove a successor's claim. A launch intent without a confirmed
// child identity stays reserved if its creator dies between spawn and publish.
export class BrowserProcessSlots {
  constructor({ directory, namespace, identify = browserProcessIdentity, probe, profileAlive = profileHasBrowser, brokerProcess }) {
    this.directory = directory;
    this.namespace = namespace;
    this.identify = identify;
    this.probe = probe;
    this.profileAlive = profileAlive;
    if (namespace === 'win32' && brokerProcess?.pid === process.pid &&
        /^win:[0-9a-f-]{36}$/.test(brokerProcess.pidNs) && /^[1-9]\d{0,18}$/.test(brokerProcess.processStarted)) {
      // The launcher reports FILETIME. Slot records store .NET UTC ticks.
      // Both are 100 ns units, with epochs 1601-01-01 and 0001-01-01.
      const started = String(BigInt(brokerProcess.processStarted) + 504911232000000000n);
      this.owner = { pid: process.pid, namespace, started };
    }
  }

  async exited(identity) {
    if (!identity?.started) return false;
    const current = identity.namespace === this.namespace
      ? await this.identify(identity.pid, this.namespace)
      : await this.probe?.(identity);
    return current === null || Boolean(current?.started && current.started !== identity.started);
  }

  // Profile bindings and process slots refer to the same server. Share
  // its lookup, but allow a new attempt after a transient OS failure.
  async ownerIdentity() {
    const pending = this.owner ??= this.identify(process.pid, this.namespace);
    let identity;
    try {
      identity = await pending;
      return identity;
    } finally {
      if (!identity && this.owner === pending) this.owner = null;
    }
  }

  async reserve(limit, profile) {
    mkdirSync(this.directory, { recursive: true });
    const owner = await this.ownerIdentity();
    if (!owner) {
      throw browserError('BROWSER_BUSY', 'browser process startup identity could not be verified');
    }
    const occupied = this.slotDirectories();
    if (occupied.length >= limit) {
      // Windows process identity checks start PowerShell. Only probe when
      // capacity is exhausted, and share one bounded scan across contenders.
      this.recovery ??= this.reapOccupied(occupied).finally(() => { this.recovery = null; });
      await this.recovery;
      if (this.slotDirectories().length >= limit) {
        throw browserError('BROWSER_BUSY', 'the named browser process limit was reached');
      }
    }
    for (let index = 0; index < limit; index++) {
      const directory = path.join(this.directory, `browser-slot-${index}`);
      const generation = randomBytes(16).toString('hex');
      const file = path.join(directory, generation + '.json');
      try { mkdirSync(directory); }
      catch (error) { if (error.code === 'EEXIST') continue; throw error; }
      const created = lstatSync(directory);
      const record = { owner, generation, phase: 'intent', bootTime, ...(profile ? { profile } : {}) };
      try {
        writeFileSync(file, JSON.stringify(record), { flag: 'wx' });
        if (lstatSync(directory).ino !== created.ino) throw new Error('Browser process slot changed during acquisition');
      } catch (error) {
        try { unlinkSync(file); } catch { }
        if (mightBeBusy(error)) continue;
        throw error;
      }
      if (this.slotDirectories().length > limit) {
        this.remove(directory, file);
        throw browserError('BROWSER_BUSY', 'the named browser process limit was reached');
      }
      const update = () => {
        const pending = path.join(directory, generation + '.pending');
        writeFileSync(pending, JSON.stringify(record));
        renameSync(pending, file);
      };
      let released = false;
      return {
        register: async pid => {
          const child = await this.identify(pid, this.namespace);
          // The child may have exited while the OS identity probe was running.
          // In that case this directory may already belong to another launch.
          if (released) throw browserError('BROWSER_BUSY', 'the browser exited during registration');
          if (!child) {
            if (child === null) return;
            throw browserError('BROWSER_BUSY', 'browser process startup identity could not be verified');
          }
          record.child = child;
          record.phase = 'running';
          update();
        },
        release: () => {
          released = true;
          return this.remove(directory, file);
        },
      };
    }
    throw browserError('BROWSER_BUSY', 'the named browser process limit was reached');
  }

  slotDirectories() {
    return readdirSync(this.directory).filter(name => /^browser-slot-(?:[0-9]|1[0-5])$/.test(name));
  }

  async reapOccupied(occupied) {
    for (let i = 0; i < occupied.length; i += 2) {
      await Promise.all(occupied.slice(i, i + 2).map(slot => this.reap(path.join(this.directory, slot))));
    }
  }

  async reap(directory) {
    try {
      const files = readdirSync(directory);
      if (!files.length) {
        if (Date.now() - lstatSync(directory).mtimeMs < incompleteClaimMs) return false;
        removeEmpty(directory);
        return true;
      }
      const marker = files.find(file => /^[a-f0-9]{32}\.json$/.test(file));
      if (!marker) return false;
      const file = path.join(directory, marker);
      const record = JSON.parse(readFileSync(file, 'utf8'));
      if (record.phase === 'running') {
        if (!await this.exited(record.child)) return false;
      } else if (record.phase === 'intent') {
        const rebooted = record.owner?.namespace === this.namespace && Number.isFinite(record.bootTime) &&
          Math.abs(record.bootTime - bootTime) > 20;
        // A temporary browser uses the owner's anonymous CDP pipe. Once the owner
        // and its pipe have exited, a launch without a registered child can retire.
        if (!rebooted && Date.now() - lstatSync(file).mtimeMs < 30000) return false;
        if (!await this.exited(record.owner)) return false;
        if (record.profile && await this.profileAlive(record.profile) !== false) return false;
      } else return false;
      return this.remove(directory, file);
    } catch (error) {
      if (!mightBeBusy(error) && !(error instanceof SyntaxError)) throw error;
      return false;
    }
  }

  remove(directory, file) {
    try { unlinkSync(file.replace(/\.json$/, '.pending')); } catch (error) { if (!mightBeBusy(error)) throw error; }
    try { unlinkSync(file); } catch (error) {
      if (!mightBeBusy(error)) throw error;
      return false;
    }
    removeEmpty(directory);
    return true;
  }
}
