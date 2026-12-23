import {readSafeValue} from './page-values.mjs';
import {assertBrowserUrl, isBlockedRuntimeRequestUrl, canonicalFileUrl, browserChildEnv} from './policy.mjs';
// Experimental Gecko lane. Own a fresh browser, or connect only to an endpoint
// explicitly configured by the user. DOM semantics approximate, not replace, AX.
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, openSync, closeSync } from 'node:fs';
import path from 'node:path';
import { pluginDataRoot } from './data-paths.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { domOutline, domElement, domFocused } from './browser-bidi-dom.mjs';
import { BIDI_TAB_HINT, browserElementId, browserTabListing, clipBrowserText as clip } from './browser-workspaces.mjs';
import { acquireProfileLock } from './browser-profile-lock.mjs';
import { BrowserTargetQueue, browserError, checkBrowserRequest as check, pollBrowserCondition, waitForBrowser } from './browser-target-queue.mjs';
import { createFirefoxCapabilityMatrix } from './firefox-capabilities.mjs';
import { dispatchedMutation, recoveryFor, withViewport, hasReceiptText, checkClickText, clickGuidance } from './autonomy.mjs';

export const GECKO_APP_ID = '{ec8030f7-c20a-464f-9b0e-13a3a9e97384}';
export const MIN_CONCURRENT_GECKO_MAJOR = 128;
const READ_BIDI_ACTIONS = new Set(['tree', 'snapshot', 'find', 'wait_for', 'screenshot', 'element_info', 'extract_table']);
const fail = (code, detail) => { throw browserError(code, detail); };
export function parseGeckoMajorVersion(version) {
  const match = /^(\d+)(?:\.|$)/.exec(String(version ?? '').trim());
  return match ? Number(match[1]) : null;
}
function isUnsupportedBidiCommand(error) {
  return /BROWSER_BIDI_ERROR:\s*(?:unknown command|unsupported operation|invalid argument)/i.test(String(error?.message ?? ''));
}
const READ_SAFE_SRC = readSafeValue.toString();
const wrappedBidiFns = new WeakMap();
function wrappedBidiFn(fn) {
  let src = wrappedBidiFns.get(fn);
  if (!src) {
    src = `function (...args) { const readSafeValue = ${READ_SAFE_SRC}; return (${fn.toString()}).apply(this, args); }`;
    wrappedBidiFns.set(fn, src);
  }
  return src;
}
function scrollPageBy(x, y) {
  const before = [scrollX, scrollY];
  scrollBy({ left: x, top: y, behavior: 'instant' });
  return { before, after: [scrollX, scrollY] };
}

import { extractTableDom, readTableDom } from './table-dom.mjs';

// reg.exe prints in the OEM code page (GBK on Chinese Windows), so a browser
// installed under a Chinese folder came back garbled when read as UTF-8.
const OEM_ENCODINGS = { 874: 'windows-874', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5' };
export function oemText(bytes, page) {
  try { return new TextDecoder(OEM_ENCODINGS[page] ?? `cp${page}`).decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}
const regBytes = args => new Promise(resolve => execFile('reg.exe', args,
  { windowsHide: true, timeout: 5000, encoding: 'buffer' }, (error, stdout) => resolve(error ? null : stdout)));
let oemPage;
async function regQuery(args) {
  const bytes = await regBytes(args);
  if (!bytes) return '';
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { }
  oemPage ??= regBytes(['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'OEMCP'])
    .then(output => /OEMCP\s+REG_SZ\s+(\d+)/.exec(output?.toString('latin1') ?? '')?.[1]);
  return oemText(bytes, await oemPage);
}

export function geckoApplication(executable) {
  if (!executable || !existsSync(executable)) return null;
  for (const file of [path.join(path.dirname(executable), 'application.ini'), path.join(path.dirname(executable), 'browser', 'application.ini')]) {
    try {
      const app = /(?:^|\r?\n)\[App\]\s*\r?\n([\s\S]*?)(?=\r?\n\[|$)/i.exec(readFileSync(file, 'utf8'))?.[1] ?? '';
      const value = key => new RegExp(`^${key}=(.*)$`, 'mi').exec(app)?.[1].trim();
      if (value('ID')?.toLowerCase() === GECKO_APP_ID) return { path: executable, key: 'firefox', engine: 'gecko', name: value('Name') || 'Gecko', version: value('Version') };
    } catch { }
  }
  return null;
}

// An enterprise policy that turns off developer tools also keeps WebDriver
// BiDi from listening: Firefox then prints only its headless notice, and the
// launch would wait for the full timeout. Firefox reads policies from
// distribution\policies.json beside the program and from
// Software\Policies\Mozilla\<application.ini Name> in HKLM and HKCU; forks
// such as Iceweasel keep Name=Firefox, so Firefox's policies apply to them.
export async function geckoPolicyBlock(executable, { app = geckoApplication(executable), query = regQuery } = {}) {
  if (!app) return null;
  const dir = path.dirname(executable);
  for (const file of [path.join(dir, 'distribution', 'policies.json'), path.join(dir, 'browser', 'distribution', 'policies.json')]) {
    try {
      if (JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''))?.policies?.DisableDeveloperTools === true) return { source: file };
    } catch { }
  }
  const name = /^[\w .-]+$/.test(app.name ?? '') ? app.name : 'Firefox';
  for (const hive of ['HKLM', 'HKCU']) {
    const key = `${hive}\\SOFTWARE\\Policies\\Mozilla\\${name}`;
    if (/DisableDeveloperTools\s+REG_DWORD\s+0x0*1\s*$/mi.test(await query(['query', key, '/v', 'DisableDeveloperTools']))) return { source: key };
  }
  return null;
}

// Why a browser did not start, in words the agent can pass on. `reason` is for
// the settings page's Check (mcp/browser-check.mjs).
const DLL_NOT_FOUND = [3221225781, -1073741515]; // 0xC0000135
const startFailure = (message, reason, extra = {}) => Object.assign(new Error(message), { reason, ...extra });
export function geckoStartError(kind, { executable, code, error, stderr = '', label = 'Firefox' } = {}) {
  const tail = stderr.slice(-2000);
  if (kind === 'spawn') {
    if (error?.code === 'ENOENT') return startFailure(`BROWSER_LANE_UNAVAILABLE: ${executable} was not found`, 'notFound');
    if (error?.code === 'UNKNOWN') return startFailure(`BROWSER_LANE_UNAVAILABLE: Windows refused to start ${executable} (spawn UNKNOWN). Smart App Control or an application control policy may be blocking an unsigned program (Windows Security > App & browser control); use a signed browser such as Firefox, or allow this one.`, 'blocked');
    return Object.assign(error, { reason: 'spawn' });
  }
  if (kind === 'exit') {
    if (DLL_NOT_FOUND.includes(code)) return startFailure(`BROWSER_LANE_UNAVAILABLE: ${label} exited ${code} (0xC0000135: a DLL it needs is missing). Install the Microsoft Visual C++ 2015-2022 x64 runtime (vcruntime140.dll, vcruntime140_1.dll, msvcp140.dll); some Firefox forks, such as Iceweasel, do not include it. ${tail}`.trimEnd(), 'dll', { exitCode: code });
    return startFailure(`BROWSER_LANE_UNAVAILABLE: ${label} exited ${code}; ${tail}`, 'exited', { exitCode: code });
  }
  // Only the headless notice, and no listening line: what an enterprise
  // policy against developer tools looks like when the pre-check missed it.
  const lines = tail.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const notice = lines.length > 0 && lines.every(line => /You are running in headless mode/i.test(line));
  return startFailure(`BROWSER_TIMEOUT: ${label} startup; ${tail}` + (notice ? ' Only the headless notice appeared: an enterprise policy (DisableDeveloperTools) may have turned off developer tools; about:policies in that browser lists the active policies.' : ''), 'timeout', { headlessOnly: notice });
}

// The Windows default browser first when it is a Firefox-family one (its
// ProgId), then App Paths; do not require firefox.exe or browserName=firefox.
export async function discoverGecko(env = process.env, progId, query = regQuery) {
  if (env.WCU_BROWSER_EXE) {
    const app = geckoApplication(env.WCU_BROWSER_EXE);
    if (!app) fail('BROWSER_ENGINE_MISMATCH', 'WCU_BROWSER_EXE has no Firefox-family application.ini ID');
    return app;
  }
  const candidates = [];
  if (/^FirefoxURL-/i.test(progId ?? '')) {
    const command = await query(['query', `HKCR\\${progId}\\shell\\open\\command`, '/ve']);
    const value = /REG_SZ\s+(.*)/.exec(command)?.[1];
    const exe = /^"([^"]+\.exe)"/i.exec(value ?? '')?.[1] ?? /^(.+?\.exe)(?:\s|$)/i.exec(value ?? '')?.[1];
    if (exe) candidates.push(exe);
  }
  for (const hive of ['HKCU', 'HKLM']) {
    const output = await query(['query', `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths`, '/s']);
    for (const match of output.matchAll(/REG_(?:EXPAND_)?SZ\s+"?([^\r\n]+?\.exe)"?\s*$/gmi)) {
      candidates.push(match[1].replace(/%([^%]+)%/g, (_, key) => env[key] ?? `%${key}%`));
    }
  }
  return candidates.map(geckoApplication).find(Boolean) ?? null;
}

class BidiCommandTimeout extends Error {
  constructor(method) {
    super(`BROWSER_TIMEOUT: ${method}; outcome unknown, do not automatically retry mutations`);
    this.method = method;
  }
}

export class BidiConnection {
  constructor(socket, trace = () => {}) {
    this.socket = socket; this.trace = trace; this.next = 0; this.pending = new Map(); this.listeners = new Set(); this.closed = false;
    socket.addEventListener('message', event => this.receive(event.data));
    socket.addEventListener('close', () => this.fail(new Error('BROWSER_DISCONNECTED: BiDi socket closed')));
    socket.addEventListener('error', () => this.fail(new Error('BROWSER_DISCONNECTED: BiDi socket error')));
  }
  static async open(url, { timeoutMs = 5000, trace, WebSocketImpl = WebSocket, canRetry = () => true } = {}) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'ws:' || !['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname) || parsed.username || parsed.password || parsed.hash) fail('BROWSER_ENDPOINT', 'loopback ws endpoint without credentials or fragment required');
    if (parsed.pathname === '/') parsed.pathname = '/session';
    // A local endpoint may briefly reject a new upgrade during handoff.
    // Retry only the handshake, before session.new or any page command.
    const deadline = performance.now() + timeoutMs;
    for (let attempt = 0; ; attempt++) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) fail('BROWSER_TIMEOUT', 'BiDi WebSocket open');
      const socket = new WebSocketImpl(parsed.href);
      const connection = new BidiConnection(socket, trace);
      const opened = await new Promise(resolve => {
        const timer = setTimeout(() => finish('timeout'), remaining);
        const finish = event => {
          clearTimeout(timer);
          for (const type of ['open', 'close', 'error']) socket.removeEventListener(type, finish);
          resolve(event.type ?? event);
        };
        for (const type of ['open', 'close', 'error']) socket.addEventListener(type, finish);
      });
      if (opened === 'open') return connection;
      connection.close();
      if (opened === 'timeout') fail('BROWSER_TIMEOUT', 'BiDi WebSocket open');
      if (attempt || deadline - performance.now() <= 150 || !canRetry()) fail('BROWSER_DISCONNECTED', 'BiDi upgrade failed');
      trace?.('retryUpgrade', { attempt: 2 });
      await delay(150);
      if (!canRetry()) fail('BROWSER_DISCONNECTED', 'BiDi upgrade cancelled');
    }
  }
  receive(data) {
    let message;
    try { message = JSON.parse(String(data)); } catch { this.fail(new Error('BROWSER_PROTOCOL: invalid JSON')); return; }
    this.trace('receive', message);
    if (message.type === 'event') { for (const listener of this.listeners) listener(message); return; }
    const item = this.pending.get(message.id);
    if (!item) return;
    this.pending.delete(message.id); clearTimeout(item.timer);
    if (message.type === 'error') item.reject(new Error(`BROWSER_BIDI_ERROR: ${message.error}: ${message.message}`));
    else if (message.type === 'success') item.resolve(message.result);
    else item.reject(new Error('BROWSER_PROTOCOL: unexpected BiDi response type'));
  }
  send(method, params = {}, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error('BROWSER_DISCONNECTED: BiDi socket closed'));
    const message = { id: ++this.next, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(message.id); reject(new BidiCommandTimeout(method)); }, timeoutMs);
      this.pending.set(message.id, { resolve, reject, timer });
      try { this.trace('send', message); this.socket.send(JSON.stringify(message)); }
      catch (error) { clearTimeout(timer); this.pending.delete(message.id); reject(error); }
    });
  }
  fail(error) { this.closed = true; for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); } this.pending.clear(); }
  close() { this.fail(new Error('BROWSER_DISCONNECTED: closed by lane')); try { this.socket.close(); } catch { } }
}

export const FIREFOX_PREFS = Object.freeze({
  'browser.shell.checkDefaultBrowser': false, 'browser.startup.page': 0,
  'browser.startup.homepage': 'about:blank', 'browser.startup.homepage_override.mstone': 'ignore',
  'startup.homepage_welcome_url': '', 'startup.homepage_welcome_url.additional': '',
  'browser.aboutwelcome.enabled': false, 'browser.newtabpage.enabled': false,
  'browser.sessionstore.resume_from_crash': false, 'browser.sessionstore.resume_session_once': false,
  'browser.tabs.warnOnClose': false, 'browser.warnOnQuitShortcut': false,
  // app.update.disabledForTesting stops runtime update checks while RemoteAgent is active.
  'app.update.auto': false, 'app.update.enabled': false, 'app.update.disabledForTesting': true, 'app.normandy.enabled': false,
  'datareporting.policy.dataSubmissionEnabled': false, 'datareporting.healthreport.uploadEnabled': false,
  'toolkit.telemetry.enabled': false, 'toolkit.telemetry.unified': false,
  'browser.discovery.enabled': false,
  'accessibility.force_disabled': -1, 'accessibility.uia.enable': 1,
  'browser.tabs.loadInBackground': true, 'browser.tabs.loadDivertedInBackground': true,
});

export function geckoProfileName(executable) {
  // Branches can have incompatible profile versions; never share kept cookies
  // or session files just because two executables have the same engine ID.
  return 'kept-firefox-' + createHash('sha1').update(path.resolve(executable).toLowerCase()).digest('hex').slice(0, 16);
}

// A Firefox that still has a profile open makes a second one on the same
// folder wait without an error: only the headless notice, no BiDi port.
// While it runs, its parent.lock cannot be opened (EBUSY). A browser that is
// just closing lets go within about 0.1 s, so wait a moment before saying busy.
export async function geckoProfileBusy(profile, { waitMs = 3000, open = openSync, close = closeSync } = {}) {
  const lock = path.join(profile, 'parent.lock'), deadline = Date.now() + waitMs;
  for (;;) {
    try { close(open(lock, 'r+')); return false; }
    catch (error) { if (error?.code !== 'EBUSY') return false; }
    if (Date.now() >= deadline) return true;
    await delay(100);
  }
}

export async function launchGecko({ executable, root, headless = true, keep = false, timeoutMs = 20000, trace = () => {}, spawnImpl = spawn, env = process.env, policy = geckoPolicyBlock, profileBusy = geckoProfileBusy }) {
  // Firefox 161 activated its native startup window on Windows even with
  // background tabs. Keep automatic Gecko launch headless.
  if (!headless) fail('BROWSER_BIDI_VISIBLE_UNVERIFIED', 'visible Firefox startup can take keyboard focus on Windows; choose Chrome or Edge for a visible window');
  const blocked = await policy(executable);
  if (blocked) {
    const name = geckoApplication(executable)?.name ?? 'this browser';
    throw startFailure(`BROWSER_POLICY_BLOCKED: an enterprise policy (DisableDeveloperTools, in ${blocked.source}) turns off developer tools, so ${name} cannot start WebDriver BiDi for MCP. Remove that policy or choose another browser; about:policies in ${name} lists the active policies.`, 'policy', { source: blocked.source });
  }
  mkdirSync(root, { recursive: true });
  const profile = keep ? path.join(root, geckoProfileName(executable)) : mkdtempSync(path.join(root, `bidi-${process.pid}-`));
  // Coordinate with the kept-profile cleaner via the outer sibling lock
  // (`<profile>.wcu-lock`) before creating/claiming `wcu-bidi-owner`, while
  // keeping `wcu-bidi-owner` inside the profile so other processes see
  // that this profile is in use.
  let release = async () => {};
  const releaseOuter = keep ? await acquireProfileLock(profile + '.wcu-lock', { timeoutMs: 2500 }) : async () => {};
  try {
    mkdirSync(profile, { recursive: true });
    release = keep ? await acquireProfileLock(path.join(profile, 'wcu-bidi-owner'), { timeoutMs: 0 }) : async () => {};
    // The owner lock above stops a second instance; a browser left running by an
    // earlier run (or started by hand on this folder) is caught here, before it
    // would make the new one wait 20 s for nothing.
    if (keep && await profileBusy(profile)) {
      await release();
      const name = geckoApplication(executable)?.name ?? 'Firefox';
      throw startFailure(`BROWSER_PROFILE_IN_USE: the kept sign-in profile ${profile} is open in another ${name} process, perhaps one left running by an earlier Computer Use run. A second ${name} on the same folder would wait without an error. Close that ${name} (in Task Manager, end the ${path.basename(executable)} processes) and try again.`, 'profileInUse');
    }
  } finally {
    await releaseOuter();
  }
  const args =['-no-remote', '-new-instance', '-profile', profile, '-headless', '--remote-debugging-port', '0', 'about:blank'];
  let child;
  try {
    writeFileSync(path.join(profile, 'user.js'), Object.entries(FIREFOX_PREFS).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n') + '\n');
    // Mozilla Bug 2055849: MOZ_DISABLE_UPDATE_PROCESSING stops startup ProcessUpdates()
    // before user.js is read, preventing updater.exe exit-0 aborts and forced restarts of
    // the user's regular Firefox instance.
    const childEnv = Object.fromEntries(Object.entries(browserChildEnv(env)).filter(([k]) => k.toUpperCase() !== 'MOZ_DISABLE_UPDATE_PROCESSING'));
    childEnv.MOZ_DISABLE_UPDATE_PROCESSING = '1';
    trace('launch', { executable, args, profile });
    child = spawnImpl(executable, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: childEnv });
  } catch (error) {
    await release();
    if (!keep) rmSync(profile, { recursive: true, force: true });
    throw error;
  }
  // A program Windows refused to start emits 'error' and no 'exit': there is
  // no process to wait for.
  let stderr = '', exited = false, spawnFailed = false, cleanupPromise;
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exited = true; trace('exit', { pid: child.pid, code, signal }); resolve(); }));
  child.stdout.on('data', data => trace('stdout', String(data)));
  const cleanup = () => {
    if (!exited) return;
    return cleanupPromise ??= release().then(() => {
      if (!keep) rmSync(profile, { recursive: true, force: true });
    }).catch(error => trace('cleanupError', error.message));
  };
  void exit.then(cleanup);
  const stop = async () => { if (!exited) child.kill(); if (!spawnFailed) await Promise.race([exit, delay(3000, undefined, { ref: false })]); await cleanup(); };
  try {
    const endpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(geckoStartError('timeout', { stderr })), timeoutMs);
      const finish = (error, url) => { clearTimeout(timer); error ? reject(error) : resolve(url); };
      child.once('error', error => { exited = true; spawnFailed = child.pid === undefined; finish(geckoStartError('spawn', { executable, error })); });
      child.once('exit', code => finish(geckoStartError('exit', { code, stderr })));
      child.stderr.on('data', data => {
        stderr = (stderr + data).slice(-16000); trace('stderr', String(data));
        const url = /WebDriver BiDi listening on (ws:\/\/[^\s]+)/.exec(stderr)?.[1];
        if (url) finish(null, url);
      });
    });
    return { child, profile, endpoint, stop, cleanup, exit, get exited() { return exited; }, get stderr() { return stderr; } };
  } catch (error) { await stop(); throw error; }
}

export function remoteValue(value) {
  if (!value) return undefined;
  if (value.type === 'node' || value.type === 'window') return value;
  if (value.type === 'array') return (value.value ?? []).map(remoteValue);
  if (value.type === 'object') return Object.fromEntries((value.value ?? []).map(([key, item]) => [typeof key === 'string' ? key : remoteValue(key), remoteValue(item)]));
  if (value.type === 'null') return null;
  return value.value;
}
export function localValue(value) {
  if (value === null) return { type: 'null' };
  if (Array.isArray(value)) return { type: 'array', value: value.map(localValue) };
  if (typeof value === 'object') return { type: 'object', value: Object.entries(value).map(([key, item]) => [key, localValue(item)]) };
  return { type: typeof value, ...(value === undefined ? {} : { value }) };
}
export function bidiUrl(value) {
  const text = String(value ?? '').trim();
  if (/^(?:https?|file):\/\//i.test(text) || text === 'about:blank' || /^data:/i.test(text)) return text;
  if (/^[\w-]+(\.[\w-]+)+(?::\d+)?(?:[/?#]\S*)?$/.test(text)) return `https://${text}`;
  fail('INVALID_ARGUMENTS', 'address requires a URL; use a search URL for search terms');
}
const SPECIAL_KEYS = { enter: '\uE007', tab: '\uE004', backspace: '\uE003', delete: '\uE017', escape: '\uE00C', esc: '\uE00C',
  left: '\uE012', up: '\uE013', right: '\uE014', down: '\uE015', home: '\uE011', end: '\uE010', pageup: '\uE00E', pagedown: '\uE00F', space: ' ' };
const MODIFIERS = { ctrl: '\uE009', control: '\uE009', shift: '\uE008', alt: '\uE00A', option: '\uE00A', meta: '\uE03D', win: '\uE03D' };
export function keyActions(keys) {
  if (!Array.isArray(keys) || !keys.length) fail('INVALID_ARGUMENTS', 'keys must contain one non-modifier');
  const modifiers = [], ordinary = [];
  for (const key of keys) {
    if (typeof key !== 'string') fail('INVALID_ARGUMENTS', 'keys must be strings');
    if (/[\uE000-\uF8FF\u0000-\u001F\u007F]/u.test(key)) fail('INVALID_ARGUMENTS', 'key contains reserved or control codepoints');
    const lower = key.toLowerCase();
    if (MODIFIERS[lower]) modifiers.push(MODIFIERS[lower]); else ordinary.push(key);
  }
  if (ordinary.length !== 1) fail('INVALID_ARGUMENTS', 'keys must contain one non-modifier');
  const lower = ordinary[0].toLowerCase();
  if((modifiers.includes(MODIFIERS.ctrl)&&['c','v','x','insert'].includes(lower)) || (modifiers.includes(MODIFIERS.shift)&&['insert','delete'].includes(lower)))fail('BROWSER_CLIPBOARD_SHORTCUT','Use type_text or set_value instead of the system clipboard.');
  if (modifiers.includes(MODIFIERS.ctrl) && ['l', 't', 'n', 'w', 'r', 'tab'].includes(lower) || modifiers.includes(MODIFIERS.alt) || modifiers.includes(MODIFIERS.meta) || /^f\d+$/i.test(lower))
    fail('BROWSER_UI_SHORTCUT', 'browser chrome shortcuts are unavailable; use address/new-tab/close_window');
  const value = SPECIAL_KEYS[lower] ?? (Array.from(ordinary[0]).length === 1 ? ordinary[0] : null);
  if (!value) fail('INVALID_ARGUMENTS', 'unsupported key');
  return [...new Set(modifiers)].map(value => ({ type: 'keyDown', value })).concat([{ type: 'keyDown', value }, { type: 'keyUp', value }], [...new Set(modifiers)].reverse().map(value => ({ type: 'keyUp', value })));
}

export class BidiBrowserLane {
  constructor({ env = process.env, connection, executable, progId, trace = () => {}, spawnImpl, policy, profileBusy, webSocketImpl, launchImpl, withScreenshotSlot = (_tab, take) => take() } = {}) {
    this.env = env; this.connection = connection; this.executable = executable; this.progId = progId; this.trace = trace;
    this.spawnImpl = spawnImpl; this.policy = policy; this.profileBusy = profileBusy;
    this.webSocketImpl = webSocketImpl; this.launchImpl = launchImpl;
    this.withScreenshotSlot = withScreenshotSlot;
    this.key = 'b' + randomBytes(8).toString('hex'); this.tabs = new Map(); this.contexts = new Map();
    this.nextId = 0;
    this._queueSentinel = Promise.resolve();
    this.queue = this._queueSentinel;
    this.tabQueues = new BrowserTargetQueue();
    this.sessionQueue = new BrowserTargetQueue();
    this.inputQueue = new BrowserTargetQueue();
    this.heldScope = new AsyncLocalStorage();
    this.managedUserContexts = new Set();
    this.launchWaiters = new Set();
    this.stopping = false; this.seriesActive = () => false;
    this.onTabClosed = null;
    this.sessionId = null;
    this.sessionCreateCount = 0;
    this.lastSessionError = null;
    this.capabilities = this.initialCapabilities();
    this.browserAdapter = this.createBrowserAdapter();
    if (connection) this.listen(connection);
  }
  createBrowserAdapter() {
    const lane = this;
    return {
      isBidi: true,
      bidiLane: lane,
      get key() { return lane.key; },
      get source() { return lane.owned ? 'agent' : 'configured'; },
      get headless() { return true; },
      get kept() { return Boolean(!lane.env.WCU_BROWSER_BIDI_URL && lane.env.WCU_BROWSER_SIGNIN === '1'); },
      policyRetired: false,
      cdp: {
        get closed() { return Boolean(!lane.connection || lane.connection.closed); },
      },
    };
  }
  initialCapabilities() {
    const configuredEndpoint = Boolean(this.env.WCU_BROWSER_BIDI_URL);
    const keptProfile = !configuredEndpoint && this.env.WCU_BROWSER_SIGNIN === '1';
    const majorVersion = parseGeckoMajorVersion(this.executable?.version);
    const degradations = [];
    if (configuredEndpoint) {
      degradations.push('external_endpoint_single_session', 'external_endpoint_no_process_fallback');
    }
    if (keptProfile) degradations.push('kept_profile_single_process_lock');
    degradations.push('input_release_session_serial');
    const capabilities = {
      probed: false,
      sessionMode: configuredEndpoint ? 'external-endpoint' : keptProfile ? 'owned-kept-profile' : 'owned-ephemeral',
      browserName: this.executable?.name ?? null,
      browserVersion: this.executable?.version ?? null,
      majorVersion,
      perTabConcurrency: false,
      concurrentProbePassed: false,
      userContextApiSupported: false,
      userContext: false,
      userContextVerified: false,
      inputIsolation: false,
      processFallbackAvailable: !configuredEndpoint,
      profileLockProtected: keptProfile,
      serialScope: {
        session: configuredEndpoint ? 'single-external-session' : 'single-session',
        pageOps: 'session',
        inputOps: 'session',
        storageIsolation: keptProfile ? 'shared-kept-profile' : configuredEndpoint ? 'shared-external-endpoint' : 'unprobed',
      },
      degradations,
    };
    capabilities.capabilityMatrix = createFirefoxCapabilityMatrix({ ...capabilities, configuredEndpoint, keptProfile });
    return capabilities;
  }
  concurrencyDiagnostics() {
    const caps = this.capabilities;
    return {
      probed: caps.probed,
      sessionMode: caps.sessionMode,
      sessionId: this.sessionId,
      sessionCreateCount: this.sessionCreateCount,
      browserName: caps.browserName,
      browserVersion: caps.browserVersion,
      majorVersion: caps.majorVersion,
      perTabConcurrency: caps.perTabConcurrency,
      concurrentProbePassed: caps.concurrentProbePassed,
      userContextApiSupported: caps.userContextApiSupported,
      userContextIsolation: caps.userContext,
      userContextVerified: caps.userContextVerified,
      workspaceIsolation: caps.serialScope.storageIsolation,
      inputIsolation: caps.inputIsolation,
      processFallbackAvailable: caps.processFallbackAvailable,
      profileLockProtected: caps.profileLockProtected,
      serialScope: { ...caps.serialScope },
      degradations: [...caps.degradations],
      capabilityMatrix: caps.capabilityMatrix,
      ...(this.lastSessionError ? { lastSessionError: this.lastSessionError } : {}),
    };
  }
  addDegradation(code) {
    if (!this.capabilities.degradations.includes(code)) {
      this.capabilities.degradations.push(code);
    }
  }
  async send(method, params = {}, timeoutMs = 15000, request) {
    check(request);
    if (!this.connection || this.connection.closed) fail('BROWSER_DISCONNECTED', 'BiDi session is unavailable');
    const pending = this.connection.send(method, params, timeoutMs);
    if (!request || (!request.signal && !Number.isFinite(request.deadlineAt) && !('cancelled' in request))) {
      return pending;
    }
    pending.catch(() => {});
    return waitForBrowser(pending, request);
  }
  forgetTab(tab) {
    if (!tab) return;
    tab.closed = true;
    for (const wake of tab.promptWaiters) wake();
    this.tabs.delete(tab.key);
    this.contexts.delete(tab.context);
    this.onTabClosed?.(tab);
  }
  listen(connection) {
    connection.listeners.add(message => {
      if (connection !== this.connection || connection.closed) return;
      const p = message.params ?? {};
      if (message.method === 'network.beforeRequestSent' && p.isBlocked && p.request?.request) {
        const reqTab = this.contexts.get(p.context);
        let blocked = false;
        try {
          blocked = isBlockedRuntimeRequestUrl(p.request.url ?? '', this.env, { isNavigation: Boolean(p.navigation), approvedFileUrl:reqTab?.approvedFileUrl, checkFileRoots:true }).blocked;
        } catch { blocked = true; }
        this.connection?.send(blocked ? 'network.failRequest' : 'network.continueRequest', { request: p.request.request }, 3000).catch(() => {});
        return;
      }
      const tab = this.contexts.get(p.context);
      if (message.method === 'browsingContext.contextCreated' && p.parent == null && p.context) this.tabFor(p);
      if (!tab) return;
      if (message.method === 'browsingContext.contextDestroyed') { this.forgetTab(tab); }
      if (message.method === 'browsingContext.navigationStarted') {
        tab.document = (tab.document ?? 1) + 1;
        tab.ids.clear(); tab.byShared.clear(); tab.last = null; tab.url = p.url;
        if (tab.approvedFileUrl && (!/^file:/i.test(p.url ?? '') || canonicalFileUrl(p.url)!==tab.approvedFileUrl)) tab.approvedFileUrl=undefined;
      }
      if (message.method === 'browsingContext.userPromptOpened') {
        tab.dialog = { type: p.type, message: p.message, ...(p.defaultValue !== undefined ? { defaultValue: p.defaultValue } : {}) };
        for (const wake of tab.promptWaiters) wake();
      }
      if (message.method === 'browsingContext.userPromptClosed') tab.dialog = null;
    });
  }
  async probeCapabilities(sessionResult) {
    const sessionCaps = sessionResult?.capabilities && typeof sessionResult.capabilities === 'object' ? sessionResult.capabilities : {};
    const configuredEndpoint = Boolean(this.env.WCU_BROWSER_BIDI_URL);
    const keptProfile = !configuredEndpoint && this.env.WCU_BROWSER_SIGNIN === '1';
    const browserName = sessionCaps.browserName ?? this.executable?.name ?? null;
    const browserVersion = sessionCaps.browserVersion ?? this.executable?.version ?? null;
    const majorVersion = parseGeckoMajorVersion(browserVersion);
    const versionTooOld = majorVersion !== null && majorVersion < MIN_CONCURRENT_GECKO_MAJOR;
    const degradations = new Set();

    if (configuredEndpoint) {
      degradations.add('external_endpoint_single_session');
      degradations.add('external_endpoint_no_process_fallback');
    }
    if (keptProfile) degradations.add('kept_profile_single_process_lock');

    // Engine-level per-context input/release isolation is unverified in Gecko BiDi;
    // serialize input.performActions + input.releaseActions pairs at session scope.
    const inputIsolation = false;
    degradations.add('input_release_session_serial');

    // 1. Read-only user context capability probe.
    let userContextApiSupported = false;
    try {
      const res = await this.connection.send('browser.getUserContexts', {}, 5000);
      if (Array.isArray(res?.userContexts)) userContextApiSupported = true;
    } catch (error) {
      if (this.connection?.closed) throw error;
      if (!isUnsupportedBidiCommand(error) && !/BROWSER_BIDI_ERROR:/.test(error.message)) throw error;
    }

    // 2. Read-only concurrent command probe over the single BiDi WebSocket session.
    let concurrentProbePassed = false;
    if (!versionTooOld && (userContextApiSupported || majorVersion !== null)) {
      try {
        const [a, b] = await Promise.all([
          this.connection.send('browsingContext.getTree', { maxDepth: 0 }, 5000),
          this.connection.send('browsingContext.getTree', { maxDepth: 0 }, 5000),
        ]);
        concurrentProbePassed = Array.isArray(a?.contexts) && Array.isArray(b?.contexts);
      } catch (error) {
        if (this.connection?.closed) throw error;
        concurrentProbePassed = false;
        degradations.add('concurrent_probe_failed');
      }
    }

    let perTabConcurrency = false;
    if (versionTooOld) {
      degradations.add('legacy_gecko_version');
    } else if (concurrentProbePassed && (majorVersion === null ? userContextApiSupported : majorVersion >= MIN_CONCURRENT_GECKO_MAJOR)) {
      perTabConcurrency = true;
    } else {
      degradations.add('bidi_capability_unverified');
    }

    // 3. Verify browser.createUserContext + browser.removeUserContext on owned ephemeral Gecko.
    // Never mutate user contexts speculatively during startup on external endpoints or kept profiles.
    let userContext = false;
    let userContextVerified = false;
    if (versionTooOld || !userContextApiSupported) {
      userContext = false;
      userContextVerified = true;
      degradations.add('user_context_unsupported');
      if (!configuredEndpoint && !keptProfile) degradations.add('workspace_process_fallback');
    } else if (!configuredEndpoint && !keptProfile) {
      let createdId = null;
      try {
        const created = await this.connection.send('browser.createUserContext', {}, 5000);
        if (typeof created?.userContext === 'string' && created.userContext && created.userContext !== 'default') {
          createdId = created.userContext;
          await this.connection.send('browser.removeUserContext', { userContext: createdId }, 5000);
          createdId = null;
          userContext = true;
          userContextVerified = true;
        } else {
          userContext = false;
          userContextVerified = true;
          degradations.add('user_context_unsupported');
          degradations.add('workspace_process_fallback');
        }
      } catch (error) {
        if (createdId && this.connection && !this.connection.closed) {
          await this.connection.send('browser.removeUserContext', { userContext: createdId }, 3000).catch(() => {});
        }
        if (this.connection?.closed) throw error;
        userContext = false;
        userContextVerified = true;
        degradations.add('user_context_unsupported');
        degradations.add('workspace_process_fallback');
      }
    }

    const storageIsolation = userContext
      ? 'user-context'
      : keptProfile
        ? 'shared-kept-profile'
        : configuredEndpoint
          ? (userContextApiSupported ? 'external-on-demand' : 'shared-external-endpoint')
          : 'process-fallback';

    this.capabilities = {
      probed: true,
      sessionMode: configuredEndpoint ? 'external-endpoint' : keptProfile ? 'owned-kept-profile' : 'owned-ephemeral',
      browserName,
      browserVersion,
      majorVersion,
      perTabConcurrency,
      concurrentProbePassed,
      userContextApiSupported,
      userContext,
      userContextVerified,
      inputIsolation,
      processFallbackAvailable: !configuredEndpoint,
      profileLockProtected: keptProfile,
      serialScope: {
        session: configuredEndpoint ? 'single-external-session' : 'single-session',
        pageOps: perTabConcurrency ? 'tab' : 'session',
        inputOps: inputIsolation ? 'tab' : 'session',
        storageIsolation,
      },
      degradations: [...degradations],
    };
    this.capabilities.capabilityMatrix = createFirefoxCapabilityMatrix({
      ...this.capabilities,
      configuredEndpoint,
      keptProfile,
      degradations: [...degradations],
    });
    this.trace('capabilities', this.capabilities);
    return this.capabilities;
  }
  async createUserContext(request) {
    await this.ensure(request);
    check(request);
    if (this.capabilities.userContextVerified && !this.capabilities.userContext) {
      fail('BROWSER_CONTEXT_UNVERIFIED', 'BiDi endpoint does not support browser.createUserContext');
    }
    const pending = this.connection.send('browser.createUserContext', {}, 5000);
    let created;
    try {
      created = await waitForBrowser(pending, request);
    } catch (error) {
      if (error.code === 'COMPUTER_USE_CANCELLED' || error.code === 'BROWSER_TIMEOUT') {
        void pending.then(res => {
          if (typeof res?.userContext === 'string' && res.userContext && res.userContext !== 'default' && this.connection && !this.connection.closed) {
            this.connection.send('browser.removeUserContext', { userContext: res.userContext }, 3000).catch(() => {});
          }
        }, () => {});
        throw error;
      }
      if (this.connection?.closed) throw error;
      this.capabilities.userContext = false;
      this.capabilities.userContextVerified = true;
      this.addDegradation('user_context_unsupported');
      if (this.capabilities.processFallbackAvailable && !this.capabilities.profileLockProtected) {
        this.addDegradation('workspace_process_fallback');
        this.capabilities.serialScope.storageIsolation = 'process-fallback';
      } else if (this.capabilities.sessionMode === 'external-endpoint') {
        this.capabilities.serialScope.storageIsolation = 'shared-external-endpoint';
      }
      fail('BROWSER_CONTEXT_UNVERIFIED', `BiDi browser.createUserContext failed: ${error.message}`);
    }
    const userContext = created?.userContext;
    if (typeof userContext !== 'string' || !userContext || userContext === 'default') {
      this.capabilities.userContext = false;
      this.capabilities.userContextVerified = true;
      this.addDegradation('user_context_unsupported');
      fail('BROWSER_CONTEXT_UNVERIFIED', 'BiDi browser.createUserContext returned an invalid userContext');
    }
    this.capabilities.userContext = true;
    this.capabilities.userContextVerified = true;
    if (this.capabilities.sessionMode === 'external-endpoint') {
      this.capabilities.serialScope.storageIsolation = 'user-context';
    }
    this.managedUserContexts.add(userContext);
    try {
      check(request);
    } catch (error) {
      await this.removeUserContext(userContext);
      throw error;
    }
    return userContext;
  }
  async removeUserContext(userContext) {
    if (!userContext || userContext === 'default') return;
    this.managedUserContexts.delete(userContext);
    for (const tab of [...this.tabs.values()]) {
      if (tab.userContext === userContext) this.forgetTab(tab);
    }
    if (this.connection && !this.connection.closed) {
      await this.connection.send('browser.removeUserContext', { userContext }, 5000).catch(() => {});
    }
  }
  async waitForLaunch(request) {
    // Cancellation belongs to one caller. The first caller may have left
    // while a peer is still waiting for the same cold browser.
    const waiter = { request };
    this.launchWaiters.add(waiter);
    try {
      const connection = await waitForBrowser(this.launching, request);
      check(request);
      return connection;
    } finally { this.launchWaiters.delete(waiter); }
  }
  async ensure(request) {
    check(request);
    if (this.stopping) fail('BROWSER_DISCONNECTED', 'lane is stopping');
    if (this.env.WCU_BROWSER_LANE === 'off') fail('BROWSER_LANE_UNAVAILABLE', 'browser lane is disabled');
    if (this.launching) return this.waitForLaunch(request);
    if (this.connection?.closed) fail('BROWSER_DISCONNECTED', 'restart lane after disconnect; mutation replay is unsafe');
    if (this.connection) return this.connection;
    const start = async allowRestart => {
      let endpoint = this.env.WCU_BROWSER_BIDI_URL;
      const disposable = !endpoint && this.env.WCU_BROWSER_SIGNIN !== '1';
      // A single recovery budget covers both stages of a shared cold start.
      // Another caller may still need it after the first waiter cancelled.
      const hasWaiter = () => !this.stopping &&
        [...this.launchWaiters].some(({ request: current }) =>
          !current?.cancelled && !current?.signal?.aborted && Date.now() < (current?.deadlineAt ?? Infinity));
      const canRestart = () => allowRestart && disposable && hasWaiter();
      if (!endpoint) {
        if (this.env.WCU_BROWSER_SIGNIN === '1' && this.env.WCU_BROWSER_SIGNIN_MODE === 'allowlist') {
          fail('BROWSER_SIGNIN_ALLOWLIST_UNSUPPORTED_IN_FIREFOX', 'Site-selected Keep sign-ins (allowlist) is only supported on Chromium browsers (Chrome, Edge, or custom Chromium); choose Chrome or Edge, or switch Keep sign-ins scope to All sites / turn Keep sign-ins off.');
        }
        this.executable ??= await discoverGecko(this.env, this.progId);
        if (!this.executable) fail('BROWSER_LANE_UNAVAILABLE', 'no registered Firefox-family application found; set WCU_BROWSER_EXE');
        // Always headless: a visible Gecko window that never takes the
        // foreground is not verified yet. Settings turn 显示浏览器窗口 off for
        // Firefox, and health and list_windows report visible:false.
        const launch = this.launchImpl ?? launchGecko;
        try {
          this.owned = await launch({ executable: this.executable.path,
            root: this.env.WCU_BROWSER_PROFILE || path.join(pluginDataRoot(this.env), 'agent-browser'),
            headless: true, keep: this.env.WCU_BROWSER_SIGNIN === '1', trace: this.trace, env: this.env,
            ...(this.spawnImpl ? { spawnImpl: this.spawnImpl } : {}),
            ...(this.policy ? { policy: this.policy } : {}),
            ...(this.profileBusy ? { profileBusy: this.profileBusy } : {}) });
        } catch (error) {
          // launchGecko observed a clean exit before advertising an endpoint
          // and awaited cleanup. Recheck policy with a fresh temporary profile.
          if (error?.reason !== 'exited' || error.exitCode !== 0 || !canRestart()) throw error;
          this.trace('restartAfterEarlyExit', { attempt: 2 });
          return start(false);
        }
        endpoint = this.owned.endpoint;
      }
      try {
        const openOpts = { trace: this.trace, canRetry: hasWaiter, ...(this.webSocketImpl ? { WebSocketImpl: this.webSocketImpl } : {}) };
        const connection = await BidiConnection.open(endpoint, openOpts);
        this.connection = connection;
        const startSession = unhandledPromptBehavior => connection.send('session.new', { capabilities: { alwaysMatch: { unhandledPromptBehavior } } });
        let sessionResult;
        try { sessionResult = await startSession({ default: 'ignore' }); }
        catch (error) {
          // Older Gecko validates the string form before creating a session.
          // Never retry an ambiguous failure or displace an occupied session.
          if (!/^BROWSER_BIDI_ERROR: invalid argument: .*unhandledPromptBehavior.*string/i.test(error.message)) throw error;
          sessionResult = await startSession('ignore');
        }
        this.sessionOwned = true;
        this.sessionId = sessionResult?.sessionId ?? null;
        this.sessionCreateCount++;
        this.lastSessionError = null;
        this.listen(connection);
        await connection.send('session.subscribe', { events: ['browsingContext.contextCreated', 'browsingContext.contextDestroyed', 'browsingContext.navigationStarted', 'browsingContext.userPromptOpened', 'browsingContext.userPromptClosed', 'network.beforeRequestSent'] });
        await connection.send('network.addIntercept', { phases: ['beforeRequestSent'] });
        await this.refresh();
        await this.probeCapabilities(sessionResult);
        return connection;
      } catch (error) {
        // A failed session.new can mean another client owns the single Gecko
        // session. Never end that client's session or close its browser.
        if (!this.sessionOwned) {
          this.lastSessionError = String(error?.message ?? error);
          if (/session not created|Maximum number/i.test(this.lastSessionError)) {
            this.addDegradation('external_session_busy_not_preempted');
          }
        }
        if (this.sessionOwned && this.connection && !this.connection.closed) await this.connection.send('session.end', {}, 3000).catch(() => {});
        this.sessionOwned = false; this.sessionId = null; this.connection?.close(); this.connection = null;
        for (const tab of [...this.tabs.values()]) this.forgetTab(tab);
        const owned = this.owned;
        await owned?.stop();
        this.owned = null;
        // No page operation has run yet. If the first subscription stalled,
        // only a confirmed exit of our temporary child permits a clean start.
        // Never repeat a command on the old connection, or replace a kept or
        // caller-provided browser. All concurrent callers await this launch.
        if (owned?.exited === true && error instanceof BidiCommandTimeout &&
            error.method === 'session.subscribe' && canRestart()) {
          this.trace('restartAfterSubscriptionTimeout', { attempt: 2 });
          return start(false);
        }
        throw error;
      }
    };
    this.launching = start(true).finally(() => { this.launching = null; });
    return this.waitForLaunch(request);
  }
  tabFor(info) {
    if (!info.context) fail('BROWSER_BIDI_CONTEXT', 'browser returned an invalid context; check content-process startup errors');
    let tab = this.contexts.get(info.context);
    if (!tab) {
      // 64 bits, as the Chromium lane's tab ids: unique across server runs, and
      // half the cost of 128 on every outline line that repeats the tab id.
      tab = {
        key: 't' + randomBytes(8).toString('hex'),
        context: info.context,
        targetId: info.context,
        userContext: info.userContext ?? 'default',
        browser: this.browserAdapter,
        document: 1,
        ids: new Map(),
        byShared: new Map(),
        promptWaiters: new Set(),
        last: null,
        title: '',
        url: info.url ?? 'about:blank',
        dialog: null,
        opened: false,
        closed: false,
        unpublished: Boolean(info.userContext && info.userContext !== 'default' && this.managedUserContexts.has(info.userContext)),
      };
      this.tabs.set(tab.key, tab); this.contexts.set(tab.context, tab);
    }
    if (info.url !== undefined) tab.url = info.url;
    if (info.userContext !== undefined) tab.userContext = info.userContext;
    return tab;
  }
  idFor(tab, sharedId) {
    if (!sharedId) fail('BROWSER_PROTOCOL', 'DOM outline returned a node without sharedId');
    return browserElementId(tab, tab.byShared, sharedId, sharedId, () => ++this.nextId);
  }
  describe(tab) {
    return {
      id: tab.key,
      title: tab.title,
      url: tab.url,
      browser: this.key,
      tabOrigin: tab.opened ? 'created_tab' : this.owned ? 'dedicated_tab' : 'existing_tab',
      profileKind: this.env.WCU_BROWSER_BIDI_URL ? 'external_profile' : this.env.WCU_BROWSER_SIGNIN === '1' ? 'persistent_profile' : 'temporary_profile',
      ...(tab.userContext && tab.userContext !== 'default' ? { userContext: tab.userContext } : {}),
    };
  }
  // As in the Chromium lane: a page that is not interactive within 15 s keeps
  // loading in its tab, and the call says so instead of failing. The
  // command stays pending; its late answer, or its failure, only clears the
  // mark. A navigation that fails within the 15 s still fails the call.
  async navigate(tab, url, request) {
    const answer = this.connection.send('browsingContext.navigate', { context: tab.context, url, wait: 'interactive' }, 120000).then(() => 'done');
    answer.then(() => { if (tab.navigatingTo === url) tab.navigatingTo = null; }, () => { if (tab.navigatingTo === url) tab.navigatingTo = null; });
    let timer;
    const slow = new Promise(resolve => { timer = setTimeout(resolve, this.navigateAnswerMs ?? 15000, 'slow'); });
    try {
      const raced = Promise.race([answer, slow]);
      raced.catch(() => {});
      const result = request ? await waitForBrowser(raced, request) : await raced;
      tab.navigatingTo = result === 'slow' ? url : null;
      return result;
    } finally { clearTimeout(timer); }
  }
  slowNavigation(tab) {
    return { stillLoading: true, navigatingTo: tab.navigatingTo, verification: 'sent', verificationNote: `${tab.navigatingTo} has not answered within 15 s; the tab keeps loading it. Read the tab again later or wait_for an element.` };
  }
  async refresh() {
    const { contexts } = await this.connection.send('browsingContext.getTree', { maxDepth: 0 });
    if (contexts.some(info => !info.context)) fail('BROWSER_BIDI_CONTEXT', 'Firefox returned context=null; inspect content-process startup errors');
    for (const info of contexts) if (info.context) this.tabFor(info);
    const live = new Set(contexts.map(info => info.context));
    for (const tab of [...this.tabs.values()]) if (!live.has(tab.context)) { this.forgetTab(tab); }
  }
  async call(tab, fn, args = [], sharedId, request) {
    assertBrowserUrl(tab.url || 'about:blank', {env:this.env, approvedFileUrl:tab.approvedFileUrl, grants:request?.approvalGrants, approved:request?.policyApproved===true});
    const declaration = wrappedBidiFn(fn);
    const result = await this.send('script.callFunction', { functionDeclaration: declaration, target: { context: tab.context, sandbox: 'wcu-bidi' },
      awaitPromise: false, arguments: args.map(localValue), ...(sharedId ? { this: { sharedId } } : {}), serializationOptions: { maxObjectDepth: 8, maxDomDepth: 0 } }, 15000, request);
    if (result.type === 'exception') {
      const message = result.exceptionDetails?.text || 'script exception';
      throw new Error(message.includes('BROWSER_') || message.includes('INVALID_ARGUMENTS') ? message : `BROWSER_SCRIPT_ERROR: ${message}`);
    }
    return remoteValue(result.result);
  }
  async untilPrompt(tab, action) {
    let wake;
    const prompt = new Promise(resolve => { wake = () => resolve(undefined); tab.promptWaiters.add(wake); });
    try {
      const raced = Promise.race([Promise.resolve().then(action), prompt]);
      raced.catch(() => {});
      return await raced;
    } finally { tab.promptWaiters.delete(wake); }
  }
  async checkLocation(tab, request) {
    const rootOpts = { env: this.env, approvedFileUrl: tab.approvedFileUrl, grants: request?.approvalGrants, approved: request?.policyApproved === true };
    const childOpts = { env: this.env, approvedFileUrl: tab.approvedFileUrl };
    assertBrowserUrl(tab.url || 'about:blank', rootOpts);
    const tree = await this.send('browsingContext.getTree', { root: tab.context }, 15000, request);
    const walk = (node, isChild = false) => {
      if (!node || typeof node !== 'object') return;
      if (node.url && !/^about:(?:blank|srcdoc)$/i.test(node.url)) assertBrowserUrl(node.url, isChild ? childOpts : rootOpts);
      for (const child of node.children ?? []) walk(child, true);
    };
    for (const root of tree?.contexts ?? []) walk(root, false);
  }
  async readDom(tab, selection, request) {
    const result = await this.untilPrompt(tab, () => this.call(tab, domOutline, [10000, selection], undefined, request), request);
    if (!result || tab.dialog) return { title: tab.title, url: tab.url, entries: [], truncated: false, iframes: 0 };
    tab.title = (result.title ?? '').toWellFormed(); tab.url = result.url;
    assertBrowserUrl(tab.url||'about:blank',{env:this.env, approvedFileUrl:tab.approvedFileUrl, grants:request?.approvalGrants, approved:request?.policyApproved===true});
    return result;
  }
  domRow(tab, { node, role, name, value, states }) {
    return { id: this.idFor(tab, node.sharedId), role, name, value, states };
  }
  async outline(tab, maxNodes = 500, request) {
    const result = await this.readDom(tab, { maxEntries: maxNodes }, request);
    const rows = result.entries.slice(0, maxNodes).map(item => this.domRow(tab, item));
    return { ...result, rows, lines: rows.map(row => `[${row.id}] ${row.role} ${JSON.stringify(clip(row.name, 160))}${row.value ? ` value=${JSON.stringify(clip(row.value, 120))}` : ''}${row.states.length ? ` (${row.states.join(', ')})` : ''}`), truncated: result.truncated || result.entries.length > maxNodes };
  }
  page(tab, action, outline, detail = {}, full = false) {
    const header = `Tab [${tab.key}] ${JSON.stringify(tab.title)} ${tab.url}\n[${tab.key}:address] address`;
    let mode = 'full', lines = outline.lines;
    if (!full && tab.last) { mode = 'diff'; const before = new Set(tab.last), after = new Set(lines); lines = [...tab.last.filter(line => !after.has(line)).map(line => '- ' + line), ...lines.filter(line => !before.has(line)).map(line => '+ ' + line)]; }
    tab.last = outline.lines;
    return { meta: { ok: true, action, channel: 'browser', backend: 'bidi', background: true, tab: this.describe(tab), outlineSource: 'DOM heuristics', pageChange: mode,
      lines: outline.lines.length, truncated: outline.truncated, iframes: outline.iframes, ...detail }, text: header + '\n' + (lines.join('\n') || '(no outline changes)') };
  }
  async runOnTab(tab, { mode = 'write', request } = {}, execute) {
    check(request);
    if (!this.capabilities.perTabConcurrency) {
      if (this.heldScope.getStore()?.session) return execute();
      if (this.queue !== this._queueSentinel) {
        await waitForBrowser(this.queue.catch(() => {}), request);
        check(request);
      }
      return this.sessionQueue.run('session', { mode, context: request }, () =>
        this.heldScope.run({ session: true, context: tab?.context ?? null }, () => {
          check(request);
          return execute();
        }),
      );
    }
    if (!tab?.context) return execute();
    if (this.heldScope.getStore()?.context === tab.context) return execute();
    return this.tabQueues.run(tab.context, { mode, context: request }, () =>
      this.heldScope.run({ session: false, context: tab.context }, () => {
        check(request);
        return execute();
      }),
    );
  }
  async run(action, args = {}, request, options = {}) {
    if (action === 'keypress' && args.holdMs > 0) fail('BROWSER_BIDI_UNSUPPORTED', 'keypress holdMs is supported in Chromium tabs only.');
    if (action === 'click' && args.modifiers?.length) fail('BROWSER_BIDI_UNSUPPORTED', 'click modifiers are supported in Chromium tabs only.');
    check(request);
    if (this.env.WCU_BROWSER_LANE === 'off') fail('BROWSER_LANE_UNAVAILABLE', 'browser lane is disabled');
    const conflict = ['windowTitle', 'processId', 'nativeWindowHandle', 'x', 'y'].filter(key => args[key] !== undefined);
    if (conflict.length) fail('INVALID_ARGUMENTS', `browser targets cannot combine with ${conflict.join(', ')}`);
    const normalizedAction = action === 'accessibility_tree' ? 'tree' : action;
    if (normalizedAction === 'invoke' && (args.action ?? 'default') !== 'default') fail('INVALID_ARGUMENTS', 'only default invoke is supported in a page');
    const match = /^(?:web:)?(t[0-9a-z]+):(\d+|address)$/.exec(args.elementId ?? '');
    const opener = /^(?:(b[0-9a-z]+):)?new-tab$/.exec(args.elementId ?? '');
    if (match && args.browserTab && args.browserTab !== match[1]) fail('INVALID_ARGUMENTS', 'elementId and browserTab disagree');

    if (opener) {
      if (args.observationRef !== undefined) fail('BROWSER_OBSERVATION_STALE', 'An observation belongs to an existing browser tab.');
      if (normalizedAction !== 'set_value') fail('INVALID_ARGUMENTS', 'new-tab requires set_value');
      if (opener[1] && opener[1] !== this.key) fail('BROWSER_TAB_NOT_FOUND', 'unknown browser');
      const url = bidiUrl(args.value);
      assertBrowserUrl(url, { env: this.env, grants: request?.approvalGrants, approved: request?.policyApproved === true });
      await this.ensure(request);
      check(request);
      const result = this.capabilities.perTabConcurrency ? await this.openTabPage(url, request, args)
        : await this.runOnTab(null, { mode: 'write', request }, () => this.openTabPage(url, request, args));
      const opened = this.tabs.get(result?.meta?.opened?.id);
      return opened ? recoveryFor(opened, options.workspace ?? this).publish(result) : result;
    }

    const tab = this.tabs.get(match?.[1] ?? args.browserTab);
    if (!tab || tab.closed) fail('BROWSER_TAB_NOT_FOUND', 'read list_windows for current tab ids');
    if (!this.connection || this.connection.closed) fail('BROWSER_DISCONNECTED', 'BiDi session is unavailable');
    const mode = request?.mode ?? (READ_BIDI_ACTIONS.has(normalizedAction) ? 'read' : 'write');
    const recovery = options.recovery ?? recoveryFor(tab, this);
    if (normalizedAction === 'wait_for') {
      // Only the observation needs the tab (or legacy session) ticket. An
      // enclosing batch already owns it and remains atomic across polls.
      const result = await this.waitFor(tab, args, request, (query, limited) =>
        this.runOnTab(tab, { mode, request: limited }, () => {
          recovery.validate(args.observationRef);
          return this.runPage('find', query, limited, tab, match);
        }));
      recovery.validate(args.observationRef);
      return recovery.publish(result, args);
    }
    return this.runOnTab(tab, { mode, request }, () => {
      options.guard?.();
      return recovery.execute({
        action: normalizedAction, args, request, read: READ_BIDI_ACTIONS.has(normalizedAction), assist: options.assist,
        observe: async () => (await this.outline(tab, 100, request)).lines.join('\n'),
        verifyField: async () => {
          const sharedId = tab.ids.get(Number(match?.[2]));
          if (!sharedId) return;
          await this.checkLocation(tab, request);
          const { tag, type, value } = await this.call(tab, domElement, ['info'], sharedId, request);
          if (['input', 'textarea'].includes(tag) && !['file', 'checkbox', 'radio', 'password'].includes(type)) return value;
        },
        run: () => this.runPage(normalizedAction, args, request, tab, match),
      });
    });
  }
  async openTabPage(url, request, args) {
    check(request);
    const userContext = request?.bidiUserContext || undefined;
    const createParams = { type: 'tab', background: true, ...(userContext ? { userContext } : {}) };
    const createPending = this.connection.send('browsingContext.create', createParams);
    let created;
    try {
      created = await waitForBrowser(createPending, request);
    } catch (error) {
      if (error.code === 'COMPUTER_USE_CANCELLED' || error.code === 'BROWSER_TIMEOUT') {
        void createPending.then(info => {
          if (info?.context && this.connection && !this.connection.closed) {
            this.connection.send('browsingContext.close', { context: info.context, promptUnload: false }, 3000).catch(() => {});
          }
        }, () => {});
        throw error;
      }
      if (userContext && isUnsupportedBidiCommand(error)) {
        this.capabilities.userContext = false;
        this.capabilities.userContextVerified = true;
        this.addDegradation('user_context_unsupported');
        fail('BROWSER_CONTEXT_UNVERIFIED', `BiDi browsingContext.create rejected userContext: ${error.message}`);
      }
      throw error;
    }
    if (userContext && created?.userContext && created.userContext !== userContext) {
      if (created?.context && this.connection && !this.connection.closed) {
        await this.connection.send('browsingContext.close', { context: created.context, promptUnload: false }, 3000).catch(() => {});
      }
      this.capabilities.userContext = false;
      this.capabilities.userContextVerified = true;
      this.addDegradation('user_context_unsupported');
      fail('BROWSER_CONTEXT_UNVERIFIED', 'BiDi browsingContext.create did not honor requested userContext');
    }
    const tab = this.tabFor({ ...created, ...(userContext ? { userContext } : {}) });
    tab.opened = true;
    if (request?.unpublished) tab.unpublished = true;
    try {
      return await this.runOnTab(tab, { mode: 'write', request }, async () => {
        check(request);
        if ((request?.policyApproved || request?.approvalGrants?.fileUrls?.size) && /^file:/i.test(url)) tab.approvedFileUrl = canonicalFileUrl(url);
        const loaded = await this.untilPrompt(tab, () => this.navigate(tab, url, request), request);
        const detail = { opened: this.describe(tab) };
        if (loaded === 'slow' && !tab.dialog) {
          return { meta: { ok: true, channel: 'browser', backend: 'bidi', action: 'set_value', tab: this.describe(tab), background: true, ...detail, ...this.slowNavigation(tab) } };
        }
        const page = await this.finishMutation(tab, 'set_value', detail, request, true);
        return withViewport(tab, page, args, request, () => this.screenshot(tab, 1600, request, true));
      });
    } catch (error) {
      if (request?.closeOnOpenAbort !== false && !tab.closed && this.connection && !this.connection.closed) {
        await this.connection.send('browsingContext.close', { context: tab.context, promptUnload: false }, 3000).catch(() => {});
        this.forgetTab(tab);
      }
      throw error;
    }
  }
  async finishMutation(tab, action, detail, request, isOpener = false, query, beforeText) {
    if (tab.dialog) return this.dialogResult(tab, action, detail);
    check(request);
    // Bound settling, never infer task success from a successfully sent action.
    if (!request?.batchSuppressObservation) await this.untilPrompt(tab, () => waitForBrowser(delay(80), request));
    if (tab.dialog) return this.dialogResult(tab, action, detail);
    if (request?.batchSuppressObservation) {
      await this.checkLocation(tab, request);
      if (detail.opened) detail.opened = this.describe(tab);
      return { meta: { ok: true, channel: 'browser', backend: 'bidi', action, tab: this.describe(tab), verification: 'sent', ...detail } };
    }
    let outline = await this.outline(tab, 500, request);
    if (query && !tab.dialog) {
      const observed = await checkClickText(tab, request, query, beforeText, outline, limited => this.outline(tab, 500, limited));
      detail.textCheck = observed.status;
      detail.verificationNote = clickGuidance(observed.status);
      outline = observed.outline;
    }
    if (tab.dialog) return this.dialogResult(tab, action, detail);
    if (detail.opened) detail.opened = this.describe(tab);
    return this.page(tab, action, outline, { verification: 'sent', verificationNote: 'Inspect resulting page state; DOM outline is heuristic.', ...detail }, isOpener);
  }
  async runPage(action, args, request, resolvedTab, resolvedMatch) {
    if (this.env.WCU_BROWSER_LANE === 'off') fail('BROWSER_LANE_UNAVAILABLE', 'browser lane is disabled');
    const conflict = ['windowTitle', 'processId', 'nativeWindowHandle', 'x', 'y'].filter(key => args[key] !== undefined);
    if (conflict.length) fail('INVALID_ARGUMENTS', `browser targets cannot combine with ${conflict.join(', ')}`);
    if (action === 'accessibility_tree') action = 'tree';
    if (action === 'invoke' && (args.action ?? 'default') !== 'default') fail('INVALID_ARGUMENTS', 'only default invoke is supported in a page');
    const match = resolvedMatch !== undefined ? resolvedMatch : /^(?:web:)?(t[0-9a-z]+):(\d+|address)$/.exec(args.elementId ?? '');
    const opener = /^(?:(b[0-9a-z]+):)?new-tab$/.exec(args.elementId ?? '');
    let tab = resolvedTab, sharedId, detail = {};
    if (match && args.browserTab && args.browserTab !== match[1]) fail('INVALID_ARGUMENTS', 'elementId and browserTab disagree');
    if (opener) {
      if (action !== 'set_value') fail('INVALID_ARGUMENTS', 'new-tab requires set_value');
      if (opener[1] && opener[1] !== this.key) fail('BROWSER_TAB_NOT_FOUND', 'unknown browser');
      const url = bidiUrl(args.value); assertBrowserUrl(url, {env:this.env, grants:request?.approvalGrants, approved:request?.policyApproved===true}); await this.ensure(request); check(request);
      return this.openTabPage(url, request, args);
    }
    tab ??= this.tabs.get(match?.[1] ?? args.browserTab);
    if (!tab || tab.closed) fail('BROWSER_TAB_NOT_FOUND', 'read list_windows for current tab ids');
    if (!this.connection || this.connection.closed) fail('BROWSER_DISCONNECTED', 'BiDi session is unavailable');
    if (match && match[2] !== 'address') {
      sharedId = tab.ids.get(Number(match[2]));
      if (!sharedId) fail('BROWSER_ELEMENT_STALE', 'element is no longer in this document; read the page again');
    }
    if (match?.[2] === 'address' && action !== 'set_value') fail('INVALID_ARGUMENTS', 'address requires set_value');
    if(match?.[2]!=='address')assertBrowserUrl(tab.url||'about:blank',{env:this.env,approvedFileUrl:tab.approvedFileUrl,grants:request?.approvalGrants,approved:request?.policyApproved===true});
    if (tab.dialog) return this.handleDialog(tab, action, args, request);
    const needsElement = ['click', 'double_click', 'move', 'invoke', 'focus', 'set_value', 'element_info'];
    if (needsElement.includes(action) && !match) fail('INVALID_ARGUMENTS', action + ' requires an element id');
    check(request);
    if (['tree', 'snapshot'].includes(action)) {
      const outlined = await this.outline(tab, args.maxNodes ?? 500, request);
      if (tab.dialog) return this.dialogResult(tab, action, detail);
      const result = this.page(tab, action, outlined, tab.navigatingTo ? { stillLoading: true, navigatingTo: tab.navigatingTo } : {}, true);
      if (action === 'snapshot' && args.includeScreenshot) result.screenshot = await this.screenshot(tab, args.maxWidth, request);
      return result;
    }
    if (action === 'extract_table') {
      const extraction = await readTableDom(args, async params => {
        await this.checkLocation(tab, request);
        const result = await this.call(tab, extractTableDom, params, undefined, request);
        await this.checkLocation(tab, request);
        return result;
      }, request.signal);
      return { meta: { ok: true, channel: 'browser', backend: 'bidi', action, tab: this.describe(tab), extraction } };
    }
    if (action === 'find') return this.find(tab, args, request);
    if (action === 'screenshot') return { meta: { ok: true, channel: 'browser', backend: 'bidi', action, tab: this.describe(tab) }, screenshot: await this.screenshot(tab, args.maxWidth, request) };
    if (action === 'element_info') return { meta: { ok: true, channel: 'browser', action, ...await this.call(tab, domElement, ['info'], sharedId, request) } };
    if (action === 'close_window') {
      await this.untilPrompt(tab, () => this.send('browsingContext.close', { context: tab.context, promptUnload: true }, 15000, request), request);
      if (tab.dialog) return this.dialogResult(tab, action);
      this.forgetTab(tab);
      return { meta: { ok: true, channel: 'browser', action, closed: true } };
    }
    const query = action === 'click' && !request?.batchSuppressObservation && args.expectText;
    const beforeText = query ? hasReceiptText(await this.outline(tab, 500, request), query) : undefined;
    if (tab.dialog) return this.dialogResult(tab, action, detail);
    let loaded;
    await this.untilPrompt(tab, async () => {
      if (action === 'set_value' && match[2] === 'address') {
        const url = bidiUrl(args.value); assertBrowserUrl(url, {env:this.env, grants:request?.approvalGrants, approved:request?.policyApproved===true}); tab.approvedFileUrl=(request?.policyApproved||request?.approvalGrants?.fileUrls?.size)&&/^file:/i.test(url)?canonicalFileUrl(url):undefined;
        tab.document = (tab.document ?? 1) + 1;
        tab.ids.clear(); tab.byShared.clear(); tab.last = null;
        loaded = await this.navigate(tab, url, request);
      } else if (['click', 'double_click', 'invoke', 'move'].includes(action)) {
        await this.call(tab, domElement, ['prepareClick'], sharedId, request); check(request);
        const button = ({ left: 0, middle: 1, right: 2 })[args.button ?? 'left'];
        if (button === undefined) fail('INVALID_ARGUMENTS', 'unknown mouse button');
        const actions = [{ type: 'pointerMove', x: 0, y: 0, origin: { type: 'element', element: { sharedId } } }];
        if (action !== 'move') for (let i = 0; i < (action === 'double_click' ? 2 : 1); i++) actions.push({ type: 'pointerDown', button }, { type: 'pointerUp', button });
        await this.perform(tab, [{ type: 'pointer', id: 'wcu-pointer', parameters: { pointerType: 'mouse' }, actions }], request);
      } else if (action === 'focus') await this.call(tab, domElement, ['focus'], sharedId, request);
      else if (action === 'set_value') { detail.verifyValue = await dispatchedMutation(this.call(tab, domElement, ['set', args.value], sharedId, request)); detail.inputMethod = 'DOM setter and synthetic events'; }
      else if (action === 'type_text') {
        if (typeof args.text !== 'string') fail('INVALID_ARGUMENTS', 'text must be a string');
        if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uE000-\uF8FF]/u.test(args.text)) fail('INVALID_ARGUMENTS', 'text contains control or WebDriver reserved Private Use Area characters');
        const focused = await this.call(tab, domFocused, [], undefined, request);
        const actions = Array.from(args.text).flatMap(value => [{ type: 'keyDown', value }, { type: 'keyUp', value }]);
        if (actions.length) await this.perform(tab, [{ type: 'key', id: 'wcu-keyboard', actions }], request);
        if (!tab.dialog) detail.verifyValue = await this.call(tab, domElement, ['read'], focused.sharedId, request);
      } else if (action === 'keypress') await this.perform(tab, [{ type: 'key', id: 'wcu-keyboard', actions: keyActions(args.keys) }], request);
      else if (action === 'scroll') {
        const dx = args.deltaX ?? 0, dy = args.deltaY ?? 480;
        if (![dx, dy].every(Number.isFinite)) fail('INVALID_ARGUMENTS', 'scroll deltas must be finite');
        if (sharedId) detail.elementScroll = await this.call(tab, domElement, ['scroll', [dx, dy]], sharedId, request);
        else detail.pageScroll = await this.call(tab, scrollPageBy, [dx, dy], undefined, request);
        detail.inputMethod = 'DOM scrollBy';
      } else fail('BROWSER_BIDI_UNSUPPORTED', action + ' is not supported by this prototype');
    }, request);
    if (loaded === 'slow' && !tab.dialog) return { meta: { ok: true, channel: 'browser', backend: 'bidi', action, tab: this.describe(tab), ...detail, ...this.slowNavigation(tab) } };
    const page = await this.finishMutation(tab, action, detail, request, false, query, beforeText);
    return withViewport(tab, page, args, request, () => this.screenshot(tab, 1600, request, true));
  }
  async perform(tab, actions, request) {
    check(request);
    const executePair = async () => {
      check(request);
      const sent = this.connection.send('input.performActions', { context: tab.context, actions });
      sent.catch(() => {});
      let settled = false;
      sent.then(() => { settled = true; }, () => { settled = true; });
      try {
        await (request ? waitForBrowser(sent, request) : sent);
      } finally {
        if (!settled) {
          await Promise.race([sent.catch(() => {}), delay(500, undefined, { ref: false })]);
        }
        if (this.connection && !this.connection.closed) {
          await this.connection.send('input.releaseActions', { context: tab.context }, 3000).catch(() => {});
        }
      }
    };
    if (this.capabilities.inputIsolation) return executePair();
    return this.inputQueue.run('input', { mode: 'write', context: request }, executePair);
  }
  dialogResult(tab, action, detail = {}) { return { meta: { ok: true, channel: 'browser', backend: 'bidi', action, tab: this.describe(tab), dialog: tab.dialog, verification: 'sent', ...detail } }; }
  async handleDialog(tab, action, args, request) {
    if (action === 'type_text' && tab.dialog.type === 'prompt') { tab.dialog.text = args.text; return this.dialogResult(tab, action); }
    const key = args.keys?.length === 1 ? String(args.keys[0]).toLowerCase() : '';
    if (action !== 'keypress' || !['enter', 'escape', 'esc'].includes(key)) fail('BROWSER_DIALOG_OPEN', 'use keypress Enter/Escape; type_text sets a prompt response');
    const dialog = tab.dialog;
    const accept = key === 'enter', userText = tab.dialog.text ?? tab.dialog.defaultValue;
    await this.send('browsingContext.handleUserPrompt', { context: tab.context, accept, ...(accept && userText !== undefined && tab.dialog.type === 'prompt' ? { userText } : {}) }, 15000, request);
    if (tab.dialog === dialog) tab.dialog = null;
    await waitForBrowser(delay(80), request);
    if (tab.dialog) return this.dialogResult(tab, action, { handledDialog: accept ? 'accepted' : 'dismissed' });
    return this.page(tab, action, await this.outline(tab, 500, request), { handledDialog: accept ? 'accepted' : 'dismissed' });
  }
  async find(tab, args, request) {
    if (typeof args.query !== 'string' || !args.query.trim()) fail('INVALID_ARGUMENTS', 'find requires query');
    const query = args.query.toLowerCase(), maxEntries = args.maxResults ?? 50;
    const type = args.controlType?.toLowerCase();
    const role = type === 'edit' ? 'textbox' : type === 'hyperlink' ? 'link' : type || null;
    const outline = await this.readDom(tab, { maxEntries, query, role }, request);
    if (tab.dialog) return this.dialogResult(tab, 'find');
    // Recheck the returned subset locally before publishing any ids.
    const results = outline.entries.filter(row => (!role || role === row.role) &&
      `${row.name} ${row.value}`.toLowerCase().includes(query))
      .slice(0, maxEntries).map(item => this.domRow(tab, item));
    return { meta: { ok: true, channel: 'browser', action: 'find', count: results.length, results, truncated: outline.truncated }, text: results.map(row => `[${row.id}] ${row.role} ${JSON.stringify(row.name)}`).join('\n') };
  }
  async waitFor(tab, args, request, sample = (query, context) => this.find(tab, query, context)) {
    if (!['text', 'element'].includes(args.condition)) fail('INVALID_ARGUMENTS', 'wait_for condition must be text or element');
    if (!args.query?.trim()) fail('INVALID_ARGUMENTS', 'wait_for requires query');
    const start = Date.now();
    const query = { ...args, maxResults: 1 };
    const found = await pollBrowserCondition({ intervalMs: 100, ...args }, request, async limited => {
      if (tab.dialog) fail('BROWSER_DIALOG_OPEN', 'handle prompt before waiting');
      const result = await sample(query, limited);
      if (tab.closed) fail('BROWSER_TAB_NOT_FOUND', 'the page closed while waiting');
      if (tab.dialog) fail('BROWSER_DIALOG_OPEN', 'handle prompt before waiting');
      // A positive match is conclusive even on a partial scan. Do not
      // report disappearance when the DOM visit budget ran out first.
      if (result.meta.truncated && result.meta.count === 0) return false;
      return (result.meta.count > 0) === (args.appear ?? true);
    }, wake => {
      tab.promptWaiters.add(wake);
      return () => tab.promptWaiters.delete(wake);
    });
    return { meta: { ok: Boolean(found), channel: 'browser', action: 'wait_for',
      verification: found ? 'observed' : 'timeout', elapsedMs: Date.now() - start } };
  }
  async screenshot(tab, maxWidth = 1600, request, preview = false) {
    // Cancellation stops the caller immediately. Once sent, the image
    // occupies its slot until the transport returns or times out.
    const pending = this.withScreenshotSlot(tab, async () => {
      check(request);
      if (tab.closed) fail('BROWSER_TAB_NOT_FOUND', 'the page closed while waiting for a screenshot');
      await this.checkLocation(tab, request);
      const { data } = await this.send('browsingContext.captureScreenshot', { context: tab.context, origin: 'viewport', format: { type: 'image/png' } }, preview ? 1800 : 15000);
      check(request);
      const { bidiViewportPng } = await import('./browser-png.mjs');
      return bidiViewportPng(data, maxWidth, request);
    });
    return waitForBrowser(pending, request);
  }
  async annotateWindows(result, { filter = () => true, ensureExternal = true } = {}) {
    if (this.env.WCU_BROWSER_LANE === 'off') return result;
    if (this.launching) await this.launching;
    if (ensureExternal && this.env.WCU_BROWSER_BIDI_URL) await this.ensure();
    if (this.connection && !this.connection.closed) await this.refresh();
    const visibleTabs = [...this.tabs.values()].filter(tab => !tab.closed && !tab.unpublished && filter(tab));
    result.browserLane = { browsers: this.connection && !this.connection.closed ? [{ id: this.key, name: this.executable?.name ?? 'Gecko', source: this.owned ? 'agent' : 'configured', backend: 'bidi',
      ...(this.owned?.child.pid ? { processId: this.owned.child.pid } : {}),
      visible: this.owned ? false : null, newTab: `${this.key}:new-tab`, ...browserTabListing(visibleTabs, tab => this.describe(tab)) }] : [],
      use: BIDI_TAB_HINT };
    for (const window of result.windows ?? []) if (this.owned?.child.pid && window.processId === this.owned.child.pid && window.className === 'MozillaWindowClass') window.browser = this.key;
    return result;
  }
  async health() {
    if (!this.env.WCU_BROWSER_BIDI_URL) this.executable ??= await discoverGecko(this.env, this.progId);
    const diag = this.concurrencyDiagnostics();
    const limitations = [
      'automatic Firefox launch runs headless because visible startup can take keyboard focus on Windows',
      'DOM outline',
      diag.perTabConcurrency
        ? 'one BiDi session per browser; pure page ops overlap per tab while input actions and releaseActions remain session-serialized'
        : 'one session per browser; no sharing or reconnect broker',
      'no indicator',
      'unscaled screenshots',
    ];
    return { enabled: this.env.WCU_BROWSER_LANE !== 'off', app: 'firefox', resolvedApp: 'firefox', backend: 'bidi', experimental: true,
      agentBrowser: this.executable?.path ?? null, configuredEndpoint: Boolean(this.env.WCU_BROWSER_BIDI_URL), visible: this.env.WCU_BROWSER_BIDI_URL ? null : false, keepSignIns: this.env.WCU_BROWSER_SIGNIN === '1',
      connected: this.connection && !this.connection.closed ? [{ id: this.key, source: this.owned ? 'agent' : 'configured' }] : [],
      concurrency: diag,
      limitations };
  }
  async shutdown() {
    this.stopping = true;
    if (this.launching) await this.launching.catch(() => {});
    if (!this.owned && this.managedUserContexts.size && this.connection && !this.connection.closed) {
      for (const userContext of [...this.managedUserContexts]) {
        await this.removeUserContext(userContext);
      }
    } else {
      this.managedUserContexts.clear();
    }
    if (this.connection && !this.connection.closed && this.owned) {
      // browser.close asks Gecko to flush cookies. Always restrict to our child.
      await this.connection.send('browser.close', {}, 3000).catch(() => {});
      await Promise.race([this.owned.exit, delay(1500)]);
    } else if (this.sessionOwned && this.connection && !this.connection.closed) {
      // The caller owns the configured browser and its tabs/profile. Release
      // only the session created here, so another client may connect later.
      await this.connection.send('session.end', {}, 3000).catch(() => {});
    }
    for (const tab of [...this.tabs.values()]) this.forgetTab(tab);
    this.sessionOwned = false;
    this.sessionId = null;
    this.connection?.close(); await this.owned?.stop();
  }
  close() {
    this.stopping = true;
    for (const tab of [...this.tabs.values()]) this.forgetTab(tab);
    this.connection?.close();
    if (this.owned && !this.owned.exited) this.owned.child.kill();
  }
}
