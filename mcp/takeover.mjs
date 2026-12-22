import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, statSync } from 'node:fs';
import { mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeWindowsHelper } from './native-helpers.mjs';
import { DEFAULT_SETTINGS, normalizeSettings } from './settings.mjs';
import { browserTaskLabel, helperStrings, overlayLocale, overlayStrings, systemLocale } from './overlay-strings.mjs';
import { RpcFramer } from './protocol.mjs';

export const STOPPED = 'COMPUTER_USE_STOPPED_BY_USER: The user stopped computer use. End this task and wait for the user to ask to continue. Do not retry or resume on your own. The operator may need to clear the current stop.';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MAX_BLOCKED_SERIES = 32;
const HELPER_IDLE_MS = 30000;
export const ACTIVITY_IDLE_MS = 30000;
// Hide the presentation sooner than we expire the client's implicit turn.
export const DESKTOP_IDLE_MS = 8000;
async function readControl(file) {
  for (let attempt = 0; ; attempt++) {
    try { return JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) {
      if (!BUSY_CODES.has(error.code) || attempt >= 4) throw error;
      await sleep(10 * (attempt + 1));
    }
  }
}
const helperScript = fileURLToPath(new URL('../scripts/windows-takeover.ps1', import.meta.url));
// Child processes start in the user's home folder, never inside this package.
// On Windows a working directory inside the package can block updates.
export const WORK_DIR = os.homedir();
export const DEFAULT_POWERSHELL=process.platform==='win32'
  ? path.win32.join(process.env.SystemRoot||process.env.WINDIR||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
  : 'powershell.exe';

export function controlHost(powershell, env, role) {
  if (process.platform !== 'win32' || powershell !== DEFAULT_POWERSHELL ||
      env.WINDOWS_CU_POWERSHELL || env.WCU_DISABLE_PRECOMPILED === '1') return null;
  return runtimeWindowsHelper(role === 'desktop' ? 'desktop' : 'control', env);
}

// WSL: This server can run inside WSL and reach powershell.exe
// through interop. A Windows process resolves a Linux path such as
// /home/me/x.ps1 against its own current drive, so started from /mnt/c it
// looked for C:\home\me\x.ps1. Scripts therefore get their Windows form
// (wslpath -w), Windows paths in results get their Linux form for the client's file
// tools, and a variable set here reaches a Windows process only when WSLENV
// names it.
const readText = file => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };
export const IN_WSL = process.platform === 'linux' && (!!process.env.WSL_DISTRO_NAME || !!process.env.WSL_INTEROP || /microsoft/i.test(readText('/proc/sys/kernel/osrelease')));
const wslpath = (flag, file) => execFileSync('wslpath', [flag, file], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
export function windowsPath(file, { wsl = IN_WSL, distro = process.env.WSL_DISTRO_NAME, convert = wslpath } = {}) {
  if (!wsl || typeof file !== 'string' || !file.startsWith('/')) return file;
  try { const converted = convert('-w', file); if (converted) return converted; } catch { }
  const drive = /^\/mnt\/([a-z])(?=\/|$)(.*)$/i.exec(file);
  if (drive) return `${drive[1].toUpperCase()}:${(drive[2] || '/').replaceAll('/', '\\')}`;
  return distro ? `\\\\wsl.localhost\\${distro}${file.replaceAll('/', '\\')}` : file;
}
export function linuxPath(file, { wsl = IN_WSL, convert = wslpath } = {}) {
  if (!wsl || typeof file !== 'string' || !/^[A-Za-z]:[\\/]/.test(file)) return file;
  try { const converted = convert('-u', file); if (converted) return converted; } catch { }
  return `/mnt/${file[0].toLowerCase()}${file.slice(2).replaceAll('\\', '/')}`;
}
// The variables named here reach Windows processes as they are (/w: only
// when WSL starts a Windows process; /u would mean the other way round).
export function windowsEnv(env, names, { wsl = IN_WSL } = {}) {
  if (!wsl) return env;
  const shared = String(env.WSLENV ?? '').split(':').filter(Boolean);
  const listed = new Set(shared.map(item => item.split('/')[0]));
  for (const name of names) if (!listed.has(name)) shared.push(name + '/w');
  return { ...env, WSLENV: shared.join(':') };
}
const windowsScripts = new Map();
export function windowsScript(file) {
  if (!windowsScripts.has(file)) windowsScripts.set(file, windowsPath(file));
  return windowsScripts.get(file);
}
// What "Open overlay to adjust" shows: the same layout as a real run.
export function previewProgress(locale) {
  const words = overlayStrings(locale), scroll = words.labels.scroll[0];
  return { step: 2, status: 'acting', tool: 'scroll', action: scroll, steps: [
    { step: 1, actions: [{ label: words.newTab, state: 'done' }], reasoning: words.previewFirst, reply: '' },
    { step: 2, actions: [{ label: scroll, state: 'running' }], reasoning: words.previewSecond, reply: '' }] };
}

// Windows refuses to replace a file that another process holds open without
// delete sharing (a reader, an antivirus scan) for a moment, with EPERM, EACCES
// or EBUSY. Retry the replace briefly, as graceful-fs does for rename on win32.
const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
function pause(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { const end = Date.now() + ms; while (Date.now() < end) { } }
}
function replaceFile(from, to) {
  for (let delay = 10, waited = 0; ; delay = Math.min(delay * 2, 100)) {
    try { renameSync(from, to); return; }
    catch (error) {
      if (!BUSY_CODES.has(error?.code) || waited >= 1000) throw error;
      pause(delay); waited += delay;
    }
  }
}

const ensuredDirs = new Set();
const wellFormedReplacer = (_key, item) => typeof item === 'string' ? item.toWellFormed() : item;
const serializeJsonLine = value => JSON.stringify(value, wellFormedReplacer) + '\n';
const statVersionKey = file => {
  const st = statSync(file, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.mtimeNs}:${st.size}` : '';
};

// A temp-file cleanup (Storage Sense, Disk Cleanup, a third-party cleaner) can
// delete a control folder while the server runs. A write then puts the folder
// back and goes on, instead of failing once before the next write recreates it.
const missingFolder = error => error?.code === 'ENOENT';

export function atomicJson(file, value) {
  if (!file) return;
  const dir = path.dirname(file);
  if (!ensuredDirs.has(dir)) { mkdirSync(dir, { recursive: true }); ensuredDirs.add(dir); }
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    // A stream may temporarily end with half an emoji. Keep its original
    // buffer in memory, but send well-formed strings to the .NET JSON reader.
    const text = serializeJsonLine(value);
    try { writeFileSync(temporary, text, 'utf8'); }
    catch (error) {
      if (!missingFolder(error)) throw error;
      mkdirSync(dir, { recursive: true });
      writeFileSync(temporary, text, 'utf8');
    }
    replaceFile(temporary, file);
  } catch (error) {
    ensuredDirs.delete(dir);
    // This temporary file belongs to this failed write and has no further use.
    try { unlinkSync(temporary); } catch { }
    throw error;
  }
}

async function replaceFileAsync(from, to) {
  for (let delay = 10, waited = 0; ; delay = Math.min(delay * 2, 100)) {
    try { await rename(from, to); return; }
    catch (error) {
      if (!BUSY_CODES.has(error?.code) || waited >= 1000) throw error;
      await sleep(delay); waited += delay;
    }
  }
}

export async function atomicJsonAsync(file, value) {
  if (!file) return;
  const dir = path.dirname(file);
  if (!ensuredDirs.has(dir)) { await mkdir(dir, { recursive: true }); ensuredDirs.add(dir); }
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const text = serializeJsonLine(value);
    try { await writeFile(temporary, text, 'utf8'); }
    catch (error) {
      if (!missingFolder(error)) throw error;
      await mkdir(dir, { recursive: true });
      await writeFile(temporary, text, 'utf8');
    }
    await replaceFileAsync(temporary, file);
  } catch (error) {
    ensuredDirs.delete(dir);
    try { await unlink(temporary); } catch { }
    throw error;
  }
}

const brokerTakeovers = new WeakMap();

export function createBrokerTakeover(options) {
  const controller = new TakeoverControl({ ...options, configFile: null, activityFile: null, brokerOwned: true });
  brokerTakeovers.set(options.stopLedger, controller);
  return controller;
}

export class TakeoverControl {
  constructor({ powershell = DEFAULT_POWERSHELL, onStop = () => {}, configFile = process.env.WCU_CONFIG_FILE,
    stateFile = process.env.WCU_STATE_FILE, activityFile=process.env.WCU_ACTIVITY_FILE,testMode = false, config = {}, locale = process.env.WCU_LOCALE || undefined, layoutFile = process.env.WCU_LAYOUT_FILE,
    helperIdleMs = HELPER_IDLE_MS, computerUseDisabled = false, stopLedger, brokerOwned = false } = {}) {
    const shared = stopLedger && brokerTakeovers.get(stopLedger);
    if (shared) {
      // The existing desktop executor constructs its controller with the
      // Broker's StopLedger. Adopt its callback on the same native owner.
      shared.onStop = onStop;
      return shared;
    }
    this.powershell = powershell; this.onStop = onStop; this.configFile = configFile; this.stateFile = stateFile;
    this.brokerOwned = brokerOwned;
    this.desktopTurns = new Map();
    this.isolatedFixture = brokerOwned && Boolean(stopLedger?.native?.fixture);
    // The overlay's language: the interface language the host writes into
    // the activity file, unless a caller fixes one; standalone, the system's.
    this.fixedLocale = locale; this.locale = overlayLocale(locale ?? systemLocale());
    this.testMode = testMode; this.config = normalizeSettings(config); this.active = 0; this.shown = 0; this.paused = false;
    this.computerUseDisabled = Boolean(computerUseDisabled);
    this.stopLedger = stopLedger;
    this.armOnly = 0;
    this.layoutFile = layoutFile;
    try { this.layout = JSON.parse(readFileSync(layoutFile, 'utf8')); } catch {}
    this.applyConfig(config);
    this.layoutWrite=Promise.resolve();
    this.progressPreviewToken=this.config.progressPreviewToken;
    this.suppressedLingerKey=null;
    this.activityFile=activityFile;this.seriesHeld=false;this.seriesIndicator=false;this.seriesKey=null;this.stoppedSeriesKey=null;this.stopEventSeriesKey=null;this.blockedSeries=new Map();
    this.eventName = `Local\\WCU-${randomUUID()}`; this.waiters = new Map(); this.nextId = 0;
    this.armedChild = null;
    this.helperIdleMs = helperIdleMs;
    this.previewUntil = 0;
    this.resumeToken = this.config.resumeToken; this.previewToken = this.config.previewToken; this.pauseMessage = STOPPED;
    this.backgroundOnly = process.env.WCU_BACKGROUND_DESKTOP === '1';
    this.disabledForTest = !this.isolatedFixture && process.env.NODE_ENV === 'test' && process.env.WCU_TEST_NO_TAKEOVER === '1';
    try {
      const saved = JSON.parse(readFileSync(this.stateFile, 'utf8'));
      this.paused = saved.paused === true;
      this.stoppedAt = saved.stoppedAt ?? 0;
      this.stopReported = saved.stopReported === true;
      this.pauseMessage = saved.pauseMessage ?? STOPPED;
      this.resumeToken = saved.resumeToken ?? this.resumeToken;
      this.stoppedSeriesKey=saved.stoppedSeriesKey??null;
      this.stopEventSeriesKey=saved.stopEventSeriesKey??null;
      this.blockedSeries=new Map(Object.entries(saved.blockedSeries??(this.stoppedSeriesKey?{[this.stoppedSeriesKey]:this.pauseMessage}:{})).slice(-MAX_BLOCKED_SERIES));
      const { updatedAt, ...body } = saved;
      this.lastStateKey = JSON.stringify(body);
      if (saved.active > 0) this.persist('previous-worker-ended');
    } catch (error) { if (this.stateFile && error.code !== 'ENOENT') throw error; }
    if (stopLedger) {
      this.unsubscribeStop = stopLedger.subscribe(state => {
        if (state?.latched) this.fail(new Error(STOPPED), { broadcast: false });
      });
    }
    if (configFile||activityFile) this.pollControls();
  }
  setBrokerActivity(activity) {
    if (this.closed) return;
    this.cachedActivity = activity;
    // A publish can arrive while an earlier native command awaits its ACK.
    this.brokerUpdate = (this.brokerUpdate ?? Promise.resolve()).then(() => this.sync())
      .catch(error => this.presentationError(error));
  }
  // Only a real foreground operation can start a banner. Progress frames
  // (including concurrent browser agents) neither own nor renew it.
  trackDesktopCall(ctx, quiet) {
    if ((!this.brokerOwned && !this.stopLedger) || !ctx?.turnId || !ctx.connectionId || this.paused || this.closed) return;
    const { principal, connectionId, browserSession = null, turnId } = ctx;
    const key = JSON.stringify([principal, connectionId, browserSession, turnId]);
    let turn = this.desktopTurns.get(key);
    if (!turn) {
      if (quiet || !this.config.indicatorEnabled || this.helperDisabled) return;
      turn = { principal, connectionId, browserSession, turnId, active: 0 };
      this.desktopTurns.set(key, turn);
    }
    clearTimeout(turn.timer);
    turn.active++;
    return () => {
      if (--turn.active || ctx.trustedTurn || this.desktopTurns.get(key) !== turn) return;
      turn.timer = setTimeout(() => this.finishDesktopTurn(turn, turnId), DESKTOP_IDLE_MS).unref();
    };
  }
  finishLocalTurn(turnId) {
    if (this.brokerOwned) return;
    for (const turn of this.desktopTurns.values()) {
      if (turn.turnId === turnId) this.finishDesktopTurn(turn, turnId);
    }
  }
  finishDesktopTurn(scope, turnId) {
    if (!this.desktopTurns.size) return;
    for (const [key, turn] of this.desktopTurns) {
      if (scope && (turn.principal !== scope.principal || turn.connectionId !== scope.connectionId ||
          turn.browserSession !== scope.browserSession || (turnId !== undefined && turn.turnId !== turnId))) continue;
      clearTimeout(turn.timer);
      this.desktopTurns.delete(key);
    }
    if (!this.desktopTurns.size && scope && !this.closed) {
      this.desktopReleasePending = true;
      this.setBrokerActivity(this.cachedActivity);
    }
  }
  applyBrokerConfig({ config, settings }) {
    this.applyConfig(settings);
    this.computerUseDisabled = config.computerUseEnabled === false;
    if (this.helperDisabled || !this.config.indicatorEnabled) {
      this.desktopReleasePending = this.desktopTurns.size > 0;
      this.finishDesktopTurn();
    }
    this.locale = overlayLocale(config.locale ?? systemLocale());
    this.setBrokerActivity(this.cachedActivity);
  }
  applyConfig(config) {
    this.baseConfig = normalizeSettings(config);
    const saved = this.layout;
    const patch = Object.fromEntries(['progressOverlayWidth', 'progressOverlayHeight', 'progressOverlayX',
      'progressOverlayY', 'progressOverlayPosition', 'progressOverlayLocked'].flatMap(key =>
      saved?.patch?.[key] !== undefined && saved.base?.[key] === this.baseConfig[key] ? [[key, saved.patch[key]]] : []));
    this.config = normalizeSettings({ ...this.baseConfig, ...patch });
  }

  saveLayout(patch, base, reports) {
    if (!this.layoutFile) return this.layoutWrite;
    this.layoutWrite = this.layoutWrite.then(async () => {
      const changed = {};
      for (const key of Object.keys(this.baseConfig)) {
        if (!key.startsWith('progressOverlay') || patch?.[key] === undefined || base?.[key] === undefined) continue;
        // Rapid local changes (unlock, resize, relock) can share the same
        // displayed baseline until the next progress update. Accept a follow-up
        // only if our own last write still accounts for the difference.
        const last = reports?.get(key);
        const continued = last && last.base === base[key] && last.value === this.config[key] &&
          last.setting === this.baseConfig[key];
        if (base[key] === this.config[key] || continued) changed[key] = patch[key];
      }
      if (!Object.keys(changed).length) return;
      const entry = { id: randomUUID(), patch: { ...this.layout?.patch, ...changed },
        base: { ...this.layout?.base, ...Object.fromEntries(Object.keys(changed).map(key => [key, this.baseConfig[key]])) } };
      await atomicJsonAsync(this.layoutFile, entry);
      this.layout = entry;
      for (const key of Object.keys(changed)) {
        reports?.set(key, { base: base[key], value: changed[key], setting: entry.base[key] });
      }
      this.applyConfig(this.baseConfig);
    }).catch(error => this.presentationError(error));
    return this.layoutWrite;
  }

  async preview({ progress = false, signal } = {}) {
    signal?.throwIfAborted();
    if (this.helperDisabled) throw new Error('WCU_OVERLAY_UNAVAILABLE: the takeover helper is disabled.');
    if (this.paused || this.stopLedger?.snapshot?.latched) throw new Error(STOPPED);
    const durationMs = progress ? 60000 : 1800;
    await (progress
      ? this.command('progress', { enabled: true, preview: true, settings: { ...this.config, progressOverlayEnabled: true }, locale: this.locale,
        remoteIndicatorVisible: this.config.remoteIndicatorVisible, progress: previewProgress(this.locale) })
      : this.command('preview', this.config));
    if (this.closed || this.paused || signal?.aborted) {
      this.previewUntil = 0;
      this.progressPreviewUntil = 0;
      clearTimeout(this.previewTimer);
      if (this.child && !this.closed) {
        await this.command(progress ? 'progress' : 'preview_cancel', progress
          ? { enabled: false, settings: { ...this.config, progressOverlayEnabled: false } } : {}).catch(() => {});
      }
      this.scheduleHelperIdle();
      signal?.throwIfAborted();
      throw new Error(this.closed ? 'COMPUTER_USE_STOPPING' : STOPPED);
    }
    this.previewUntil = Math.max(this.previewUntil, Date.now() + durationMs);
    if (progress) this.progressPreviewUntil = this.previewUntil;
    clearTimeout(this.previewTimer);
    this.previewTimer = setTimeout(() => {
      this.previewUntil = 0;
      this.progressPreviewUntil = 0;
      this.scheduleHelperIdle();
    }, this.previewUntil - Date.now()).unref();
    this.scheduleHelperIdle();
    return { triggered: true, progress };
  }

  get helperDisabled() {
    return this.backgroundOnly || this.disabledForTest ||
      (this.armOnly === 0 && (this.computerUseDisabled || this.config.computerUseEnabled === false));
  }
  get seriesNeedsHelper() {
    if (this.brokerOwned || this.stopLedger) return this.desktopTurns.size > 0;
    return !this.stopLedger && this.seriesHeld && this.seriesIndicator && (
      this.config.indicatorEnabled || this.config.cursorIndicatorEnabled || this.config.progressOverlayEnabled ||
      this.shown > 0 || (this.child && this.armedChild === this.child)
    );
  }
  get armConfiguration() {
    // Keep the last reported automation target visible between calls. The
    // real Windows cursor belongs to the user again as soon as input stops.
    if (this.desktopTurns.size && !this.shown) return { ...this.config, replaceCursor: false };
    return this.armOnly > 0 && this.shown === 0 ?
      { ...this.config, indicatorEnabled: false, cursorIndicatorEnabled: false } : this.config;
  }
  pollControls() {
    if (this.closed) return;
    this.poll = setTimeout(async () => {
      try { await this.sync(); } catch (error) { this.presentationError(error); }
      this.pollControls();
    }, this.active || this.seriesHeld || this.progressVisible || this.previewUntil > Date.now() ? 250 : 750);
    this.poll.unref();
  }
  helperInUse() {
    return this.starting || this.waiters.size || this.active || this.progressVisible ||
      this.previewUntil > Date.now() || (this.seriesNeedsHelper && !this.paused);
  }
  scheduleHelperIdle() {
    if (this.closed || !this.child || this.helperInUse()) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    } else if (!this.idleTimer) {
      this.idleTimer = setTimeout(async () => {
        this.idleTimer = undefined;
        const child = this.child;
        if (!child || this.helperInUse()) return;
        try {
          const status = await this.command('status');
          // A progress window can defer closing while the user adjusts it.
          if (this.child === child && !this.helperInUse() && !status.progressVisible) {
            this.killHelper(new Error('Takeover helper idle'), child, { failIfActive: false });
            this.helperFailed = false;
          }
        } catch (error) {
          this.presentationError(error);
        } finally {
          this.scheduleHelperIdle();
        }
      }, this.helperIdleMs);
      this.idleTimer.unref();
    }
  }
  persist(reason) {
    const body = {
      pid: process.pid, paused: this.paused, active: this.active, seriesActive: this.seriesHeld, reason: reason ?? null,
      stoppedAt: this.stoppedAt ?? 0, stopEventSeriesKey: this.stopEventSeriesKey, stopReported: this.stopReported === true, stoppedSeriesKey: this.stoppedSeriesKey,
      blockedSeries: Object.fromEntries(this.blockedSeries), pauseMessage: this.paused ? this.pauseMessage : null,
    };
    const key = JSON.stringify(body);
    if (this.lastStateKey === key && !this.stateWritePending) return;
    this.lastStateKey = key;
    this.writeState(body);
  }
  writeState(body) {
    try {
      atomicJson(this.stateFile, { ...body, updatedAt: new Date().toISOString() });
      this.stateWritePending = false;
    } catch (error) {
      this.stateWritePending = true;
      this.presentationError(error);
    }
  }
  presentationError(error) {
    if (Date.now() - (this.lastPresentationWarning ?? 0) < 10000) return;
    this.lastPresentationWarning = Date.now();
    process.stderr.write('Computer Use display/state update failed: ' + error.message + '\n');
  }
  async resumeOperation(clearScope=true){
    const child = this.child;
    if (child) {
      try { await this.command('resume'); }
      catch (error) { this.killHelper(error, child, { failIfActive: false }); }
    }
    this.paused=false;this.helperFailed=false;if(clearScope)this.stoppedSeriesKey=null;
    this.persist('new-operation');
  }
  sync() {
    // Each caller needs a read after its own config/turn update. Reusing an
    // in-flight read can otherwise apply the previous turn's stopped state.
    const pending=(this.syncing??Promise.resolve()).catch(()=>{}).then(()=>this.syncInner());
    this.syncing=pending;
    return pending.finally(()=>{
      if(this.syncing===pending)this.syncing=null;
      this.scheduleHelperIdle();
    });
  }
  // A temp-file cleanup can delete the control folder while the server runs.
  // A missing file is reported once and its last contents stay in use until
  // the client writes it again. Reading it four times a second, failing each time and
  // logging every 10 s, stopped the overlay and never recovered.
  async readControlFile(file, name) {
    try {
      const value = await readControl(file);
      if (this.missingControls?.delete(name) && !this.missingControls.size) process.stderr.write('Computer Use control files are back.\n');
      return { value };
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      this.noteMissingControl(name, file);
      return undefined;
    }
  }
  noteMissingControl(name, file) {
    this.missingControls ??= new Set();
    if (this.missingControls.has(name)) return;
    if (!this.missingControls.size) process.stderr.write(`Computer Use control file ${path.basename(file)} is missing (a temp-file cleanup may have deleted ${path.dirname(file)}); the last settings stay in use until the supervisor writes it again.\n`);
    this.missingControls.add(name);
  }
  restoreState() {
    // Retry the newest state even if a failed replacement left an older file.
    const key = this.lastStateKey;
    if (this.stateFile && key !== undefined && (this.stateWritePending || !statVersionKey(this.stateFile))) {
      this.writeState(JSON.parse(key));
    }
  }
  async syncInner() {
    if (this.closed) return;
    // One synchronous read each: an async read keeps the file open across
    // event-loop turns, and a writer in the same process (tests run the host's
    // publisher here) retrying its replace synchronously would wait it out.
    if (this.configFile) {
      const configKey = statVersionKey(this.configFile);
      if (!configKey) this.noteMissingControl('settings', this.configFile);
      else if (configKey !== this.configStatKey || this.missingControls?.has('settings')) {
        const saved = await this.readControlFile(this.configFile, 'settings');
        if (saved) { this.applyConfig(saved.value); this.configStatKey = configKey; }
      }
    }
    this.restoreState();
    if(this.activityFile||this.brokerOwned||this.desktopReleasePending){
      if (this.activityFile) {
        const activityKey = statVersionKey(this.activityFile);
        if (!activityKey) this.noteMissingControl('activity', this.activityFile);
        else if (activityKey !== this.activityStatKey || this.missingControls?.has('activity')) {
          const saved = await this.readControlFile(this.activityFile, 'activity');
          if (saved) { this.cachedActivity = saved.value; this.activityStatKey = activityKey; }
        }
      }
      // Without a file the last activity stays until its lease (expiresAt) or
      // its linger time runs out, as when the client stops writing it.
      const activity = this.cachedActivity ?? {};
      if(this.fixedLocale===undefined&&typeof activity.locale==='string')this.locale=overlayLocale(activity.locale);
      const now = Date.now();
      const held=activity.active===true&&Number.isFinite(activity.expiresAt)&&activity.expiresAt>now;
      const key=held?JSON.stringify([activity.sessionId,activity.turn]):this.seriesKey;
      // A failure while this read is still under way belongs to this series:
      // blocking the previous one would let the next read resume and retry.
      this.syncKey=key;
      // A series of browser-lane calls is held for turn tracking but shows
      // nothing; the indicator starts with the series' first desktop call.
      const indicator=held&&activity.indicator!==false;
      // After the turn ends the overlay keeps showing its final state for a
      // short time; that holds no series, indicator or stop key.
      const turnKey=`${activity.sessionId??''}:${activity.turn??''}:${activity.progress?.startedAt??0}`;
      const rawLingering=!held&&!!activity.progress&&Number.isFinite(activity.lingerUntil)&&activity.lingerUntil>now;
      if(this.config.progressPreviewToken!==this.progressPreviewToken&&this.config.progressPreviewToken>0&&rawLingering)this.suppressedLingerKey=turnKey;
      const lingering=rawLingering&&turnKey!==this.suppressedLingerKey;
      const progressPayload={enabled:!this.helperDisabled&&this.config.progressOverlayEnabled&&(held||lingering),turnKey,remoteIndicatorVisible:this.config.remoteIndicatorVisible,locale:this.locale,settings:this.config,progress:{...activity.progress,status:this.paused&&held?'stopped':activity.progress?.status??'waiting'}};
      this.progressVisible = progressPayload.enabled;
      const progress=JSON.stringify(progressPayload);
      // After the helper failed, the overlay does not start it again in this
      // series: the poll would launch PowerShell four times a second.
      if((held || !(this.progressPreviewUntil > now))&&this.sentProgress!==progress&&(this.child||(!this.helperFailed&&progressPayload.enabled))){
        try {
          await this.command('progress',progressPayload);
          // A live turn replaces the preview. Its final and hide updates must
          // still reach the helper during the old preview's timeout.
          if (held && progressPayload.enabled) this.progressPreviewUntil = 0;
          this.sentProgress=progress;
        }
        catch (error) { this.presentationError(error); }
      }
      if(held&&!this.blockedSeries.has(key)&&this.paused&&this.active===0&&!(this.stopLedger&&this.pauseMessage===STOPPED))await this.resumeOperation();
      const releasing = this.desktopReleasePending;
      const changed=releasing||held!==this.seriesHeld||key!==this.seriesKey||indicator!==this.seriesIndicator;
      this.desktopReleasePending = false;
      this.seriesKey=key;
      this.seriesHeld=held;this.seriesIndicator=indicator;
      if(changed || (this.seriesNeedsHelper && (!this.child || this.armedChild !== this.child))){
        if(!this.paused&&!this.blockedSeries.has(key)&&(!this.helperDisabled||this.armedChild)){
          try {
            if(this.seriesNeedsHelper&&!this.helperDisabled)await this.command('begin',this.armConfiguration);
            else if(releasing && !this.shown && this.armOnly && this.child)await this.command('begin',this.armConfiguration);
            else if(this.shown===0&&this.armOnly===0&&this.child)await this.command('end');
          } catch (error) { this.fail(error); throw error; }
        }
        this.persist();
      }
    }
    const presentation=JSON.stringify([this.config.indicatorEnabled,this.config.cursorIndicatorEnabled,this.config.remoteIndicatorVisible,this.config.indicatorStopHint,this.config.desktopTarget==='fast',this.config.indicatorPosition,this.config.stopShortcut,this.locale]);
    if (this.child && this.sentPresentation!==presentation) {
      await this.command((this.seriesNeedsHelper||this.shown>0||this.armOnly>0)&&!this.paused&&!this.blockedSeries.has(this.seriesKey)?'begin':'configure', this.armConfiguration);
      this.sentPresentation=presentation;
      this.sentShortcut = this.config.stopShortcut; this.sentCursorIndicator = this.config.cursorIndicatorEnabled;this.sentRemoteVisible=this.config.remoteIndicatorVisible;
    }
    if (this.config.previewToken !== this.previewToken) {
      this.previewToken = this.config.previewToken;
      if (!this.paused && this.active === 0 && !this.helperDisabled) {
        await this.preview();
      }
    }
    if(this.config.progressPreviewToken!==this.progressPreviewToken){
      this.progressPreviewToken=this.config.progressPreviewToken;
      if(!this.helperDisabled&&this.progressPreviewToken>0)try {
        await this.preview({ progress: true });
      } catch(error) { this.presentationError(error); }
    }
  }
  // The helper's Windows process id, which the backend watches during input.
  // Under WSL the child's own pid is that of the interop process.
  get helperProcessId() { return this.child ? (this.helperPid || this.child.pid || 0) : 0; }
  // Whether the user is in the middle of input-method text (pinyin typed, not
  // committed yet), from the stop listener's keyboard hook. Null while the
  // helper is not running: it has seen no keys.
  async composing() {
    if (this.helperDisabled || !this.child) return null;
    try { return (await this.command('input_state')).composing === true; } catch { return null; }
  }
  // A quiet lease (browser-lane calls) checks the stopped state and counts as an
  // action in progress, but neither shows the indicator nor arms the stop keys.
  // Quiet calls send no real input, so they need no stop listener: when the
  // listener failed (it did not start, or it exited), they keep working and
  // only real input stays refused. A stop by the user refuses everything.
  async begin({ quiet = false, armEsc = false, desktopContext } = {}) {
    if (this.stopLedger) {
      await this.stopLedger.admit(this.eventName);
      if (this.paused && this.pauseMessage === STOPPED) {
        for (const [key, reason] of this.blockedSeries) if (reason === STOPPED) this.blockedSeries.delete(key);
        await this.resumeOperation();
      }
    }
    // A read that found the helper failing has paused the series; the checks
    // below then decide.
    try { await this.sync(); } catch (error) { this.presentationError(error); }
    const arm = quiet && armEsc;
    const refuses = message => !((quiet && !arm) && message !== STOPPED);
    if(this.paused&&(!this.activityFile||this.pauseMessage===STOPPED)&&this.active===0&&!(this.stopLedger&&this.pauseMessage===STOPPED)) {
      const userStopped = this.pauseMessage === STOPPED;
      const reported = this.stopReported === true;
      if(userStopped) { this.stopReported=true; this.persist('stop-reported'); }
      if(!userStopped || (reported && Date.now()-(this.stoppedAt??0)>=30000)) {
        if (userStopped) for (const [key, reason] of this.blockedSeries) if (reason === STOPPED) this.blockedSeries.delete(key);
        await this.resumeOperation();
      }
    }
    if(this.seriesHeld&&this.blockedSeries.has(this.seriesKey)&&refuses(this.blockedSeries.get(this.seriesKey)))throw new Error(this.blockedSeries.get(this.seriesKey));
    if (this.paused&&refuses(this.pauseMessage)) throw new Error(this.pauseMessage);
    if (this.closed) throw new Error('COMPUTER_USE_STOPPING');
    const reveal = !quiet && this.shown === 0 && (this.armOnly > 0 || this.desktopTurns.size > 0);
    this.active++; if (!quiet) this.shown++;
    if (arm) this.armOnly++;
    this.scheduleHelperIdle();
    try { if ((!quiet||arm)&&!this.helperDisabled&&(reveal||!this.child||this.armedChild!==this.child)) {
      try { await this.command('begin', this.armConfiguration); this.sentShortcut = this.config.stopShortcut; this.sentCursorIndicator = this.config.cursorIndicatorEnabled;this.sentRemoteVisible=this.config.remoteIndicatorVisible; }
      catch (error) { this.fail(error); throw new Error(this.paused ? this.pauseMessage : error.message); }
    }
    if (this.paused&&refuses(this.pauseMessage)) throw new Error(this.pauseMessage);
    this.persist();
    return this.trackDesktopCall(desktopContext, quiet);
    } catch(error) { this.active=Math.max(0,this.active-1);if(!quiet)this.shown=Math.max(0,this.shown-1);if(arm)this.armOnly=Math.max(0,this.armOnly-1);this.persist();this.scheduleHelperIdle();throw error; }
  }
  async end({ quiet = false, armEsc = false, desktopCall } = {}) {
    desktopCall?.();
    this.active = Math.max(0, this.active - 1); if (!quiet) this.shown = Math.max(0, this.shown - 1); this.persist(this.paused ? 'stopped-by-user' : null);
    if (quiet && armEsc) this.armOnly = Math.max(0, this.armOnly - 1);
    if (!quiet && !this.shown && this.desktopTurns.size && this.child && !this.paused) {
      // Return the user's pointer immediately, keeping the banner and Esc.
      await this.command('configure', this.armConfiguration).catch(error => this.fail(error));
    } else if ((!quiet || armEsc) && this.shown === 0 && !this.seriesNeedsHelper && this.child && !this.paused) {
      if (!this.armOnly) await this.command('end').catch(error => this.fail(error));
      else if (!quiet) await this.command('begin', this.armConfiguration).catch(error => this.fail(error));
    }
    this.scheduleHelperIdle();
  }
  fail(error, { broadcast = true } = {}) {
    if (this.closed || (this.paused && (this.pauseMessage === STOPPED || error?.message !== STOPPED))) return;
    this.finishDesktopTurn();
    this.armedChild = null;
    this.paused = true;
    const key=this.syncKey??this.seriesKey;
    // Preserve the identity of the last actual hotkey event, including after
    // resume and subsequent helper failures change the current blocked series.
    if(error?.message === STOPPED){this.stoppedAt=Date.now();this.stopEventSeriesKey=key;this.stopReported=false;}
    this.stoppedSeriesKey=key;
    this.pauseMessage = error?.message === STOPPED ? STOPPED : `COMPUTER_USE_PAUSED: ${error?.message ?? error}. Desktop input is paused for this series (reading the screen and browser-lane calls still work). Do not retry desktop input in this turn; the next user turn reconnects automatically.`;
    if(key!==null){
      this.blockedSeries.set(key,this.pauseMessage);
      if(this.blockedSeries.size>MAX_BLOCKED_SERIES)this.blockedSeries.delete(this.blockedSeries.keys().next().value);
    }
    this.persist(String(error?.message ?? error));
    // This also covers a control-file or presentation failure while input runs.
    const physical = this.pauseMessage === STOPPED;
    if (physical && broadcast && this.stopLedger) {
      void this.stopLedger.publish().catch(error => this.presentationError(error));
    }
    this.child?.stdin.write(serializeJsonLine({command:'cancel_input'})+
      serializeJsonLine({command:physical && broadcast && !this.stopLedger ? 'stop' : 'pause'}),()=>{});
    this.onStop(new Error(this.pauseMessage));
  }
  killHelper(error, child = this.child, { failIfActive = true } = {}) {
    if (!child) return;
    const current = this.child === child;
    if (current) {
      this.retiring = this.childClosed;
      this.child = null;
      this.armedChild = null;
      this.helperPid = 0;
      this.sentProgress = undefined;
      this.sentPresentation = undefined;
      this.helperFailed = true;
    }
    for (const [id,pending] of this.waiters) {
      if (pending.child !== child) continue;
      clearTimeout(pending.timer);
      this.waiters.delete(id);
      pending.reject(error);
    }
    if (child.exitCode === null && child.signalCode === null) child.kill();
    if (current && !this.closed && failIfActive) {
      if (this.shown > 0 || this.armOnly > 0 || this.seriesIndicator || this.desktopTurns.size) this.fail(error);
      else this.presentationError(error);
    }
  }
  async start() {
    if (this.stopLedger) await this.stopLedger.start();
    await this.retiring;
    if (this.closed) throw Error('COMPUTER_USE_STOPPING');
    if (this.starting) return this.starting;
    if (this.child) return;
    this.starting = new Promise((resolve, reject) => {
      let diagnostic = '', ready = false;
      this.helperPid = 0;
      const host = controlHost(this.powershell, process.env);
      const args = host ? [] : ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', windowsScript(helperScript)];
      args.push('-CancelEvent', this.eventName);
      if (this.testMode) args.push('-TestMode');
      if (this.isolatedFixture) args.push('-IsolatedProgress');
      if (this.stopLedger) args.push(...this.stopLedger.nativeArgs);
      const helperEnv={...process.env};delete helperEnv.WCU_APPROVAL_SECRET;delete helperEnv.WCU_APPROVAL_LEDGER;
      const child = this.child = spawn(host ?? this.powershell, args, { cwd: WORK_DIR, env:windowsEnv(helperEnv,Object.keys(helperEnv).filter(name=>name.startsWith('WCU_'))), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.childClosed = new Promise(resolve => child.once('close', resolve));
      const startupFailure = error => {
        clearTimeout(deadline);
        reject(error);
        this.killHelper(error, child, { failIfActive: false });
      };
      const deadline = setTimeout(() => startupFailure(new Error('Takeover stop listener startup timed out')), 15000);
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-6000); });
      // Never carry an event sequence over a helper restart or an acknowledged
      // display update. Queued writes retain the map they arrived with.
      let layoutReports = new Map();
      const output = new RpcFramer({
        allowHeaders: false, maxBytes: 4*1024*1024,
        onError: error => {
          if (/size limit/.test(error.message)) {
            if (!ready) startupFailure(error);
            else this.killHelper(error, child);
          }
        },
        onMessage: message => {
          if (this.child !== child || !message || typeof message !== 'object') return;
          if (message.kind === 'ready') {
            if (this.isolatedFixture ? message.isolatedProgress !== true || message.hookActive !== false : message.hookActive !== true) {
              startupFailure(Error('Takeover stop listener is not ready')); return;
            }
            ready = true; this.helperFailed=false;this.helperPid = Number.isSafeInteger(message.pid) && message.pid > 0 ? message.pid : 0; clearTimeout(deadline); resolve(); }
          else if (message.kind === 'stopped') this.fail(new Error(STOPPED), { broadcast: false });
          else if (message.kind === 'progress-layout') {
            void this.saveLayout(message.patch, message.base, layoutReports);
          }
          else {
            const pending = this.waiters.get(message.id); if (!pending || pending.child !== child) return;
            clearTimeout(pending.timer); this.waiters.delete(message.id);
            if (message.ok && pending.command === 'progress') layoutReports = new Map();
            if (message.ok && pending.command === 'begin' && !this.paused && !this.closed) this.armedChild = child;
            if (!message.ok && pending.command === 'begin') {
              const error = new Error(message.error || 'Takeover stop listener did not acknowledge arming');
              pending.reject(error);
              this.killHelper(error,child);
              return;
            }
            Promise.resolve(this.layoutWrite).then(() => {
              if (message.ok && this.child === child) pending.resolve(message);
              else pending.reject(new Error(message.error || 'Takeover stop listener disconnected'));
            });
          }
        },
      });
      child.stdout.on('data', chunk => { if (this.child === child) output.push(chunk); });
      let handledDeath=false;
      const died = error => {
        if(handledDeath)return;handledDeath=true;
        clearTimeout(deadline);
        const failure = error ?? new Error(`Takeover stop listener exited${diagnostic ? ': ' + diagnostic : ''}`);
        if (!ready) reject(failure);
        this.killHelper(failure, child, { failIfActive: ready });
      };
      child.once('error', died); child.once('exit', () => died());
      child.stdin.on('error', () => {});
    }).finally(() => { this.starting = null; });
    return this.starting;
  }
  // Every command that draws text carries the words in the overlay's language,
  // and an unchanged default banner text follows that language.
  withWords(command, params) {
    if (!['begin', 'configure', 'preview', 'progress'].includes(command)) return params;
    const sent = { ...params, strings: helperStrings(this.locale) };
    if (command === 'progress' && Array.isArray(params.progress?.tasks)) {
      const tasks = params.progress.tasks.map(task => {
        const label = browserTaskLabel(task?.state, this.locale);
        return label ? { ...task, label } : task;
      });
      sent.progress = { ...params.progress, tasks };
    }
    if (command !== 'progress') {
      sent.indicatorText = overlayStrings(this.locale).indicatorDefault;
      // In Foreground mode the assistant moves the real pointer, so the Windows pointer
      // itself uses the overlay shape. Less disruption keeps the user's own.
      sent.replaceCursor = params.replaceCursor !== false && this.config.cursorIndicatorEnabled !== false && this.config.desktopTarget === 'fast';
    }
    return sent;
  }
  async command(command, params = {}) {
    if(this.closed&&command!=='close')throw Error('COMPUTER_USE_STOPPING');
    if (command !== 'close') await this.start();
    if ((command === 'begin' || command === 'preview') && this.stopLedger?.snapshot?.latched) throw new Error(STOPPED);
    const child = this.child;
    if (!child || (this.closed && command !== 'close')) throw Error('Takeover stop listener is not available');
    if (['begin','end','resume','close'].includes(command)) this.armedChild = null;
    params = this.withWords(command, params);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const failIfActive = command !== 'resume' && command !== 'close';
      const timer = setTimeout(() => this.killHelper(new Error(`Takeover ${command} timed out`), child, { failIfActive }), 5000);
      this.waiters.set(id, { resolve, reject, timer, child, command });
      try {
        child.stdin.write(serializeJsonLine({ ...params, id, command }), error => {
          if (error) this.killHelper(error, child, { failIfActive });
        });
      } catch (error) { this.killHelper(error, child, { failIfActive }); }
    });
  }
  close() { return this.closing ??= this.closeHelper(); }
  async closeHelper() {
    this.finishDesktopTurn();
    this.closed = true; this.previewUntil = 0; this.progressPreviewUntil = 0;
    clearTimeout(this.poll); clearTimeout(this.idleTimer); clearTimeout(this.previewTimer);
    this.unsubscribeStop?.();
    const child = this.child;
    if (child) {
      if (!this.starting) {
        let timer;
        const exited = this.childClosed;
        const stopping = this.command('close').catch(() => {}).finally(() => child.stdin.end()).then(() => exited);
        await Promise.race([stopping,new Promise(resolve => { timer=setTimeout(resolve,1000); })]);
        clearTimeout(timer);
      }
      this.killHelper(new Error('Computer Use is shutting down'), child, { failIfActive: false });
    }
    await this.retiring;
    await this.brokerUpdate;
    await this.layoutWrite;
  }
}
