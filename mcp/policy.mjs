import {createHash, createHmac, randomUUID, timingSafeEqual} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {realpathSync, readFileSync, readdirSync, statSync, lstatSync, unlinkSync} from 'node:fs';
import {readFile, unlink} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {atomicJson, IN_WSL} from './takeover.mjs';
import {currentPidNamespace, probeLocalPid} from './browser-wsl.mjs';
import {pluginDataRoot} from './data-paths.mjs';
import {publishFileLock, tryRecoverFileLock, windowsPidReused} from './file-lock.mjs';
import { DESKTOP_ONLY_TOOLS, isBrowserCall } from './catalog.mjs';
import {formatText, overlayStrings, systemLocale} from './overlay-strings.mjs';
import {computeDraftDigest, computeWorkflowDigest, DRAFT_ID_RE, draftsDir} from './workflow-recorder.mjs';
import {peekValidIntentRefSync} from './workflow-refs.mjs';

export {computeWorkflowDigest};

const PROCESS_INSTANCE_ID = randomUUID();
const PROCESS_START_TIME_MS = Math.trunc(Date.now() - process.uptime() * 1000);
const BUSY_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const DEFAULT_LEDGER_LOCK_TIMEOUT_MS = 2500;
const MUTATING_ACTIONS = new Set([
  'click', 'double_click', 'drag', 'scroll', 'type_text', 'keypress',
  'invoke', 'set_value', 'activate_window', 'close_window', 'move_window', 'launch_app'
]);

function readLinuxProcStartTicks(pid) {
  if (process.platform !== 'linux') return null;
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen < 0) return null;
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
    // Field 22 in /proc/<pid>/stat is index 19 after comm + state (field 3).
    return typeof fields[19] === 'string' && /^\d+$/.test(fields[19]) ? fields[19] : null;
  } catch {
    return null;
  }
}

const PROCESS_START_TICKS = readLinuxProcStartTicks(process.pid);

function syncSleep(ms) {
  const waitMs = Math.max(1, Math.trunc(ms));
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  } catch {
    const until = Date.now() + waitMs;
    while (Date.now() < until) {}
  }
}

function unlinkWithRetrySync(target) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      unlinkSync(target);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return true;
      if (!BUSY_FS_CODES.has(error?.code)) return false;
      syncSleep(5);
    }
  }
  return false;
}

async function unlinkWithRetryAsync(target) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await unlink(target);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return true;
      if (!BUSY_FS_CODES.has(error?.code)) return false;
      await delay(5);
    }
  }
  return false;
}

export function currentLockOwnerIdentity(marker = 'wcu-approval') {
  return {
    marker,
    version: 2,
    pid: process.pid,
    pidNs: currentPidNamespace(),
    instanceId: PROCESS_INSTANCE_ID,
    startTimeMs: PROCESS_START_TIME_MS,
    ...(PROCESS_START_TICKS ? { procStartTicks: PROCESS_START_TICKS } : {}),
    generation: randomUUID(),
    acquiredAt: Date.now()
  };
}

export function isLockOwnerConfirmedDead(owner, options = {}) {
  if (!owner || typeof owner !== 'object' || owner.version !== 2) return false;
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  if (typeof owner.pidNs !== 'string' || !owner.pidNs) return false;
  if (typeof owner.generation !== 'string' || owner.generation.length < 8) return false;
  if (!Number.isFinite(owner.startTimeMs)) return false;
  if (typeof options.probeOwner === 'function') {
    const probed = options.probeOwner(owner);
    return Boolean(probed && probed.known === true && probed.alive === false);
  }
  if (owner.pidNs !== currentPidNamespace()) return false;
  if (owner.pid === process.pid) {
    return typeof owner.instanceId === 'string' && owner.instanceId !== PROCESS_INSTANCE_ID;
  }
  const probe = probeLocalPid(owner.pid, owner.pidNs);
  if (!probe.alive && probe.known) return true;
  if (probe.alive && process.platform === 'linux' && typeof owner.procStartTicks === 'string') {
    const liveTicks = readLinuxProcStartTicks(owner.pid);
    if (liveTicks === null) return true;
    if (liveTicks !== owner.procStartTicks) return true;
  }
  return probe.alive && windowsPidReused(owner);
}

function parseV2LockRecord(rawText, expectedMarker) {
  try {
    const parsed = JSON.parse(rawText);
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.marker === expectedMarker &&
      parsed.version === 2 &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.pidNs === 'string' &&
      typeof parsed.generation === 'string' &&
      parsed.generation.length >= 8 &&
      Number.isFinite(parsed.startTimeMs)
    ) {
      return parsed;
    }
  } catch {}
  return null;
}

const short = name => String(name ?? '').replace(/^(?:mcp__[^_]+__|web:)?windows_computer_use_/, '');
export const isWincuTool = name => /^(?:mcp__[^_]+__|web:)?windows_computer_use_[a-z_]+$/.test(name);
export const parseArguments = value => {
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return {}; } }
  return value && typeof value === 'object' ? value : {};
};
const list = value => String(value ?? '').split('|').map(x => x.trim()).filter(Boolean);
const absolute = value => path.isAbsolute(value) || path.win32.isAbsolute(value);
const unc = value => {
  const text = String(value ?? '').trim();
  return /^(?:[\\/]{2}|[\\/]\?[\\/])/.test(text) || /^file:\/\/(?!\/|localhost(?:\/|$))/i.test(text);
};
const stable = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const verdict = (kind, reason, displayReason = reason) => ({kind, reason, displayReason});

const ALLOWED_NAV_SCHEMES = new Set(['http:', 'https:', 'file:', 'about:', 'data:']);
const BLOCKED_SCRIPT_OR_INTERNAL_SCHEMES = new Set([
  'javascript:', 'blob:', 'vbscript:', 'filesystem:',
  'chrome:', 'chrome-untrusted:', 'edge:', 'devtools:', 'view-source:',
  'about:config', 'moz-extension:'
]);
const SHORTHAND_HOST_URL = /^[\w-]+(\.[\w-]+)+(?::\d+)?(?:[/?#]\S*)?$/;
function coerceNavUrl(value) {
  const text = String(value ?? '').trim();
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text) && SHORTHAND_HOST_URL.test(text)) return `https://${text}`;
  return text;
}

function ipv4Octets(host) {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split('.').map(Number);
  return parts.every(n => n >= 0 && n <= 255) ? parts : null;
}

function expandIpv6(raw) {
  let host = String(raw).toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (!host.includes(':')) return null;
  const lastColon = host.lastIndexOf(':');
  const tail = host.slice(lastColon + 1);
  let tailGroups = null;
  if (tail.includes('.')) {
    const v4 = ipv4Octets(tail);
    if (!v4) return null;
    tailGroups = [((v4[0] << 8) | v4[1]).toString(16), ((v4[2] << 8) | v4[3]).toString(16)];
    host = host.slice(0, lastColon);
  }
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const suffix = tailGroups ? [...right, ...tailGroups] : right;
  const missing = 8 - (left.length + suffix.length);
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...left, ...Array(Math.max(0, missing)).fill('0'), ...suffix];
  if (groups.length !== 8 || !groups.every(g => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map(g => parseInt(g, 16));
}

function classifyHost(rawHost) {
  const host = String(rawHost ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.+$/, '');
  const metadata =
    host === 'metadata' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'metadata.goog' ||
    host === 'instance-data';
  let local = host === 'localhost' || host.endsWith('.localhost');
  const checkV4 = o => ({
    local: o[0] === 127 || o[0] === 0,
    metadata: (o[0] === 169 && o[1] === 254) || (o[0] === 100 && o[1] === 100 && o[2] === 100 && o[3] === 200)
  });
  const v4 = ipv4Octets(host);
  if (v4) {
    const r = checkV4(v4);
    return {host, local: local || r.local, metadata: metadata || r.metadata};
  }
  const g = expandIpv6(host);
  if (g) {
    const zero5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    const isUnspecified = zero5 && g[5] === 0 && g[6] === 0 && g[7] === 0;
    const isLoopback6 = zero5 && g[5] === 0 && g[6] === 0 && g[7] === 1;
    const isAwsImds6 = g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254;
    const isLinkLocal6 = (g[0] & 0xffc0) === 0xfe80;
    if (isUnspecified || isLoopback6) local = true;
    let meta6 = metadata || isAwsImds6 || isLinkLocal6;
    const isMapped = zero5 && g[5] === 0xffff;
    const isCompat = zero5 && g[5] === 0 && !(g[6] === 0 && g[7] <= 1);
    const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    if (isMapped || isCompat || isNat64) {
      const r = checkV4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
      if (r.local) local = true;
      if (r.metadata) meta6 = true;
    }
    return {host, local, metadata: meta6};
  }
  return {host, local, metadata};
}

const browserPrivateEnv = new Set(['WCU_APPROVAL_SECRET','WCU_APPROVAL_LEDGER','WCU_INPUT_MARKER','WCU_CANCEL_EVENT','WCU_READY_EVENT','__COMPAT_LAYER']);

export function browserChildEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key])=>!browserPrivateEnv.has(key.toUpperCase())));
}

function readHostPorts(env = process.env, extraPorts = []) {
  const ports = [...list(env.WCU_HOST_PORTS), ...(Array.isArray(extraPorts) ? extraPorts.map(String).filter(Boolean) : [])];
  let pending = false;
  const portFile = env.WCU_HOST_PORT_FILE;
  if (portFile) {
    let shards = [];
    try { shards = readdirSync(portFile + '.d'); }
    catch (error) { if (error.code !== 'ENOENT') throw Error('WCU_POLICY_UNAVAILABLE: host address policy could not be read.'); }
    const sources = [{ file: portFile }];
    for (const shard of shards) {
      const match = /^(\d+)-[a-f0-9]{16}\.json$/.exec(shard);
      if (match) sources.push({ file: path.join(portFile + '.d', shard), pid: Number(match[1]) });
    }
    for (const { file, pid } of sources) {
      let state;
      try { state = JSON.parse(readFileSync(file, 'utf8')); }
      catch (error) {
        if (pid !== undefined && error.code === 'ENOENT') continue;
        throw Error('WCU_POLICY_UNAVAILABLE: host address policy could not be read.');
      }
      // Old shards and writers across Windows/WSL do not have locally verifiable PIDs.
      if (pid !== undefined && typeof state?.pidNs === 'string' && state.pidNs) {
        const { alive, known } = probeLocalPid(pid, state.pidNs);
        if (known && !alive) continue;
      }
      if (Array.isArray(state?.ports)) ports.push(...state.ports.map(String));
      pending ||= Boolean(state?.pending);
    }
  }
  return {ports, pending};
}

const USER_TAB_SHARD_RE = /^owner-[A-Za-z0-9_-]+\.json$/;
const scopedPolicyTabs = Symbol('scoped browser policy tabs');

export function withBrowserPolicyTabs(env, tabs) {
  return tabs ? { ...env, [scopedPolicyTabs]: tabs } : env;
}

function readUserTabs(env = process.env) {
  if (env[scopedPolicyTabs]) return env[scopedPolicyTabs];
  if (!env.WCU_USER_TABS_FILE) return {};
  let baseTabs = {};
  let baseIsSharded = false;
  try {
    const parsed = JSON.parse(readFileSync(env.WCU_USER_TABS_FILE, 'utf8'));
    baseIsSharded = parsed?.sharded === true;
    if (!baseIsSharded && parsed?.tabs && typeof parsed.tabs === 'object') {
      baseTabs = parsed.tabs;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw Error('WCU_POLICY_UNAVAILABLE: user tab approval state could not be read.');
    }
  }
  const shardDir = `${env.WCU_USER_TABS_FILE}.d`;
  let entries;
  try {
    entries = readdirSync(shardDir);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return baseIsSharded ? {} : baseTabs;
    }
    throw Error('WCU_POLICY_UNAVAILABLE: user tab approval state could not be read.');
  }
  const shards = [];
  for (const name of entries) {
    if (!USER_TAB_SHARD_RE.test(name)) continue;
    const file = path.join(shardDir, name);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw Error('WCU_POLICY_UNAVAILABLE: user tab approval state could not be read.');
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.tabs || typeof parsed.tabs !== 'object') continue;
    if (Number.isInteger(parsed.pid) && parsed.pid > 0) {
      const probe = probeLocalPid(parsed.pid, parsed.pidNs);
      if (!probe.alive && probe.known) continue;
    }
    shards.push(parsed);
  }
  shards.sort((a, b) => Number(a.updatedAt ?? 0) - Number(b.updatedAt ?? 0));
  const merged = baseIsSharded ? {} : { ...baseTabs };
  for (const shard of shards) {
    for (const [key, value] of Object.entries(shard.tabs)) {
      merged[key] = value;
    }
  }
  return merged;
}

export function canonicalizeBrowserUrl(value) {
  const url = new URL(coerceNavUrl(value));
  const scheme = url.protocol.toLowerCase();
  const {host, local, metadata} = classifyHost(url.hostname);
  const defaultPort = scheme === 'https:' || scheme === 'wss:' ? '443' : (scheme === 'http:' || scheme === 'ws:' ? '80' : '');
  const effectivePort = url.port || defaultPort;
  return {url, scheme, host, local, metadata, effectivePort};
}

export function isBlockedRuntimeRequestUrl(value, env = process.env, options) {
  if (options === undefined && ['env','hostPortFile','isNavigation','allowLocalFile','approvedFileUrl','checkFileRoots'].some(key=>Object.hasOwn(env,key))) {
    options=env;
    env=options.env ?? process.env;
  }
  const {isNavigation=false,allowLocalFile=false,approvedFileUrl,checkFileRoots=false,hostPortFile}=options??{};
  if (hostPortFile) env={...env,WCU_HOST_PORT_FILE:hostPortFile};
  let info;
  try {
    info = canonicalizeBrowserUrl(value);
  } catch {
    return {blocked: true, reason: 'WCU_POLICY_DENIED: invalid request URL.'};
  }
  const {url, scheme, host, local, metadata, effectivePort} = info;
  if (scheme === 'about:') {
    const href = url.href.toLowerCase();
    if (href === 'about:blank' || href === 'about:srcdoc') return {blocked: false};
    return {blocked: true, reason: 'WCU_POLICY_DENIED: internal browser about URLs are blocked.'};
  }
  if (scheme === 'file:') {
    if (host && host !== 'localhost') return {blocked: true, reason: 'WCU_POLICY_DENIED: network file URLs are blocked.'};
    let file;
    try { file=localFilePath(url); }
    catch { return {blocked:true,reason:'WCU_POLICY_DENIED: invalid or network file URL.'}; }
    if (allowLocalFile || (approvedFileUrl && canonicalFileUrl(url)===canonicalFileUrl(approvedFileUrl)) ||
        (checkFileRoots && inRoots(file,list(env.WCU_ALLOWED_FILE_ROOTS)))) return {blocked:false};
    return {blocked: true, reason: 'WCU_POLICY_DENIED: unapproved file URL navigation is blocked.'};
  }
  if (scheme === 'data:' || (!isNavigation && ['blob:','chrome-extension:','extension:'].includes(scheme))) return {blocked: false};
  if (BLOCKED_SCRIPT_OR_INTERNAL_SCHEMES.has(scheme) || (isNavigation && !ALLOWED_NAV_SCHEMES.has(scheme)) || !['http:', 'https:', 'ws:', 'wss:'].includes(scheme)) {
    return {blocked: true, reason: `WCU_POLICY_DENIED: ${scheme} URLs are blocked.`};
  }
  if (metadata) return {blocked: true, reason: 'WCU_POLICY_DENIED: cloud metadata addresses are blocked.'};
  if (local) {
    const {ports, pending} = readHostPorts(env, options?.protectedPorts);
    if (pending) throw Error('WCU_POLICY_UNAVAILABLE: host address policy is starting.');
    if (ports.includes(effectivePort)) return {blocked: true, reason: 'WCU_POLICY_DENIED: this address belongs to a protected local control port.'};
  }
  return {blocked: false};
}

function localFilePath(url) {
  const decoded=decodeURIComponent(url.pathname);
  if ((url.hostname && url.hostname!=='localhost') || decoded.startsWith('//') || /[\\\x00]/.test(decoded)) {
    throw new Error('WCU_POLICY_DENIED: invalid or network file URL.');
  }
  const file=fileURLToPath(url);
  return process.platform === 'win32' ? file : file.replace(/^\/([A-Za-z]:\/)/,'$1');
}

export const canonicalFileUrl = value => {
  const parsed = new URL(String(value));
  parsed.hash = '';
  parsed.search = '';
  parsed.pathname = parsed.pathname.replace(/^\/[A-Za-z]:/, m => m.toLowerCase());
  return parsed.href;
};

const hasWindowsDrive = value => /^[A-Za-z]:/.test(String(value ?? '').trim());
const isWindowsDriveAbs = value => /^[A-Za-z]:[\\/]/.test(String(value ?? '').trim());
const isPosixAbs = value => String(value ?? '').trim().startsWith('/');
const sha256Hex = value => createHash('sha256').update(String(value)).digest('hex');

const unescapeMountField = text =>
  String(text ?? '')
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\');

function isConfirmedDrvFsMount(targetPath, mountsText) {
  let text = mountsText;
  if (text === undefined) {
    try { text = readFileSync('/proc/mounts', 'utf8'); } catch { return false; }
  }
  if (!text) return false;
  const normalized = path.posix.resolve(String(targetPath ?? '').replaceAll('\\', '/'));
  let bestLen = -1;
  let bestMatch = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    const source = unescapeMountField(parts[0]);
    const mountPoint = path.posix.resolve(unescapeMountField(parts[1]));
    const fsType = parts[2];
    const mountOpts = unescapeMountField(parts[3]);
    const matches = mountPoint === '/'
      ? normalized.startsWith('/')
      : normalized === mountPoint || normalized.startsWith(mountPoint + '/');
    if (matches && mountPoint.length > bestLen) {
      bestLen = mountPoint.length;
      bestMatch = { source, fsType, mountOpts };
    }
  }
  if (!bestMatch) return false;
  if (bestMatch.fsType === 'drvfs') return true;
  if (bestMatch.fsType === '9p') {
    return /^[a-z]:/i.test(bestMatch.source) || /(?:^|,|;)aname=drvfs(?:;|,|$)/i.test(bestMatch.mountOpts);
  }
  return false;
}

const runWslpath = (flag, file) => execFileSync('wslpath', [flag, file], {
  encoding: 'utf8',
  timeout: 5000,
  stdio: ['ignore', 'pipe', 'ignore'],
  windowsHide: true,
}).trim();

function strictWslToWin(posixFile, options = {}) {
  if (typeof options.windowsPath === 'function') return options.windowsPath(posixFile);
  if (typeof options.convert === 'function') {
    const out = String(options.convert('-w', posixFile) ?? '').trim();
    return out || posixFile;
  }
  if (!isConfirmedDrvFsMount(posixFile, options.mountsText)) {
    throw Error('WCU_POLICY_DENIED: Cross-boundary upload from WSL-only path to Windows browser is not supported; move the file under a DrvFs Windows drive mount or use the Linux browser.');
  }
  try {
    const converted = runWslpath('-w', posixFile);
    if (converted) return converted;
  } catch {}
  throw Error('WCU_POLICY_DENIED: WSL path could not be mapped to a Windows drive via wslpath.');
}

function strictWslToLinux(winFile, options = {}) {
  if (typeof options.linuxPath === 'function') return options.linuxPath(winFile);
  if (typeof options.convert === 'function') {
    const out = String(options.convert('-u', winFile) ?? '').trim();
    return out || winFile;
  }
  try {
    const converted = runWslpath('-u', winFile);
    if (converted && converted.startsWith('/')) return converted;
  } catch {}
  throw Error('WCU_POLICY_DENIED: Windows upload path could not be mapped inside WSL via wslpath.');
}

function inferBrowserFs(args, env = process.env, options = {}) {
  if (options.browserFs === 'win32' || options.browserFs === 'linux') return options.browserFs;
  const inWsl = options.inWsl ?? IN_WSL;
  const tabKey = options.browserTab
    ? String(options.browserTab).replace(/^web:/i, '').toLowerCase()
    : targetTabKey(args);
  if (tabKey) {
    const entry = readUserTabs(env)[tabKey];
    if (entry?.browserFs === 'win32' || entry?.browserFs === 'linux') return entry.browserFs;
    if (inWsl) return 'unknown';
  }
  return inWsl ? 'linux' : (process.platform === 'win32' ? 'win32' : 'linux');
}

const uploadGrantKey = (filePath, browserFs) =>
  browserFs === 'win32' || (!browserFs && process.platform === 'win32')
    ? String(filePath).toLowerCase()
    : String(filePath);

function fileIdentityOf(info) {
  if (!info || typeof info !== 'object') return undefined;
  const id = {};
  if (Number.isFinite(Number(info.dev))) id.dev = Number(info.dev);
  if (Number.isFinite(Number(info.ino))) id.ino = Number(info.ino);
  if (Number.isFinite(Number(info.size))) id.size = Number(info.size);
  if (Number.isFinite(Number(info.mtimeMs))) id.mtimeMs = Math.trunc(Number(info.mtimeMs));
  return Object.keys(id).length ? id : undefined;
}

function resolveUploadTarget(value, options = {}) {
  const env = options.env ?? process.env;
  const inWsl = options.inWsl ?? IN_WSL;
  const browserFs = inferBrowserFs(options.args, env, { ...options, inWsl });
  if (browserFs === 'unknown') {
    throw Error('WCU_POLICY_DENIED: target browser filesystem is unknown; refresh browser tabs or specify browserFs.');
  }
  const realpath = options.realpath ?? (realpathSync.native ?? realpathSync);
  const stat = options.stat ?? statSync;
  const raw = String(value ?? '').trim();
  if (!raw || raw.includes('\0') || unc(raw)) {
    throw Error('WCU_POLICY_DENIED: network file paths are not supported.');
  }
  if (!inWsl) {
    const resolved = process.platform === 'win32' ? path.win32.resolve(raw) : path.posix.resolve(raw);
    let real = resolved;
    try { real = realpath(raw); } catch {}
    let fileId;
    try {
      const info = stat(raw);
      if (info?.isFile?.()) fileId = fileIdentityOf(info);
    } catch {}
    const canonicalReal = process.platform === 'win32' ? path.win32.resolve(real).toLowerCase() : path.posix.resolve(real);
    return { path: resolved, realPath: canonicalReal, checkPath: raw, displayPath: resolved, browserFs, ...(fileId ? { fileId } : {}) };
  }
  if (browserFs === 'linux') {
    if (hasWindowsDrive(raw)) {
      throw Error('WCU_POLICY_DENIED: Windows drive paths cannot be uploaded to a Linux browser.');
    }
    if (!isPosixAbs(raw)) {
      throw Error('WCU_POLICY_DENIED: upload path must be an absolute POSIX path.');
    }
    let realPosix;
    try {
      realPosix = path.posix.resolve(realpath(raw));
    } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist or cannot be resolved.');
    }
    let info;
    try {
      info = stat(realPosix);
    } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist.');
    }
    if (!info?.isFile?.()) {
      throw Error('WCU_POLICY_DENIED: upload target must be a regular file.');
    }
    const fileId = fileIdentityOf(info);
    return { path: realPosix, realPath: realPosix, checkPath: realPosix, displayPath: realPosix, browserFs: 'linux', ...(fileId ? { fileId } : {}) };
  }
  if (isPosixAbs(raw)) {
    let realPosix;
    try {
      realPosix = path.posix.resolve(realpath(raw));
    } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist or cannot be resolved.');
    }
    let info;
    try {
      info = stat(realPosix);
    } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist.');
    }
    if (!info?.isFile?.()) {
      throw Error('WCU_POLICY_DENIED: upload target must be a regular file.');
    }
    const win = strictWslToWin(realPosix, options);
    if (!/^[A-Za-z]:\\/.test(win)) {
      throw Error('WCU_POLICY_DENIED: Cross-boundary upload from WSL-only path to Windows browser is not supported; move the file under /mnt/<drive>/ or use the Linux browser.');
    }
    const canonicalWin = path.win32.resolve(win);
    const fileId = fileIdentityOf(info);
    return { path: canonicalWin, realPath: canonicalWin, checkPath: realPosix, displayPath: canonicalWin, browserFs: 'win32', ...(fileId ? { fileId } : {}) };
  }
  if (isWindowsDriveAbs(raw)) {
    const winResolved = path.win32.resolve(raw);
    const linuxCandidate = strictWslToLinux(winResolved, options);
    if (!linuxCandidate || !linuxCandidate.startsWith('/')) {
      throw Error('WCU_POLICY_DENIED: Windows upload path could not be mapped inside WSL.');
    }
    let realPosix;
    try {
      realPosix = path.posix.resolve(realpath(linuxCandidate));
    } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist or cannot be resolved.');
    }
    let info;
    try {
      info = stat(realPosix);
    } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist.');
    }
    if (!info?.isFile?.()) {
      throw Error('WCU_POLICY_DENIED: upload target must be a regular file.');
    }
    const realWin = strictWslToWin(realPosix, options);
    if (!/^[A-Za-z]:\\/.test(realWin)) {
      throw Error('WCU_POLICY_DENIED: Cross-boundary upload from WSL-only path to Windows browser is not supported; move the file under /mnt/<drive>/ or use the Linux browser.');
    }
    const canonicalRealWin = path.win32.resolve(realWin);
    const fileId = fileIdentityOf(info);
    return { path: canonicalRealWin, realPath: canonicalRealWin, checkPath: realPosix, displayPath: canonicalRealWin, browserFs: 'win32', ...(fileId ? { fileId } : {}) };
  }
  throw Error('WCU_POLICY_DENIED: upload path must be an absolute POSIX or Windows drive path.');
}

export function normalizeUploadPath(value, options = {}) {
  return resolveUploadTarget(value, options).path;
}

const TEST_CASE_FENCE = String.fromCharCode(96).repeat(3);
function testCaseFileFor(name, env = process.env) {
  const dir = env.WCU_TEST_CASE_DIR || path.join(pluginDataRoot(env), 'test-cases');
  const readable = Array.from(String(name).replace(/[^\p{L}\p{N}_-]+/gu, '-')).slice(0, 36).join('');
  const hash = createHash('sha256').update(String(name)).digest('hex');
  return path.join(dir, `case-${readable}-${hash}.md`);
}
function readSavedCaseSync(name, env = process.env) {
  if (typeof name !== 'string' || !name.trim()) return null;
  try {
    const file = testCaseFileFor(name, env);
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 524288) return null;
    const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const start = '\n' + TEST_CASE_FENCE + 'json\n';
    const end = '\n' + TEST_CASE_FENCE;
    const at = text.indexOf(start);
    if (at === -1) return null;
    const until = text.indexOf(end, at + start.length);
    if (until === -1) return null;
    const parsed = JSON.parse(text.slice(at + start.length, until));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.name !== undefined && parsed.name !== name) return null;
    return parsed;
  } catch {
    return null;
  }
}
const isRiskyWorkflow = def => Boolean(def && def.version === 2 && (def.risky === true || def.hasRiskySteps === true || (Array.isArray(def.steps) && def.steps.some(s => s && s.risky === true))));
const isBrowserWorkflowDef = def => Boolean(def && (def.version === 2 || def.kind === 'browser_workflow' || def.target?.kind === 'browser'));
function httpOriginOf(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const u = new URL(raw.trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : '';
  } catch {
    return '';
  }
}
export function collectWorkflowOrigins(def) {
  const origins = new Set();
  let hasNonHttpOrigin = false;
  const add = raw => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const o = httpOriginOf(raw);
    if (o) origins.add(o);
    else hasNonHttpOrigin = true;
  };
  if (def?.target?.origin) add(def.target.origin);
  if (def?.target?.route) add(def.target.route);
  for (const step of Array.isArray(def?.steps) ? def.steps : []) {
    if (!step || typeof step !== 'object') continue;
    if (step.origin) add(step.origin);
    if (step.urlTemplate) add(step.urlTemplate);
    if (step.expectedRoute) add(step.expectedRoute);
    if (step.urlPrefix) add(step.urlPrefix);
  }
  return { origins: [...origins], hasNonHttpOrigin };
}
function readWorkflowApprovalMeta(name, env = process.env) {
  const def = readSavedCaseSync(name, env);
  if (!def) return null;
  const digest = computeWorkflowDigest(def);
  const expectedOrigin = typeof def.target?.origin === 'string' ? def.target.origin : '';
  const { origins, hasNonHttpOrigin } = collectWorkflowOrigins(def);
  const riskySteps = Array.isArray(def.steps)
    ? def.steps.reduce((acc, s, idx) => (s && s.risky === true ? [...acc, idx] : acc), [])
    : [];
  return {
    def,
    digest,
    expectedOrigin,
    origins,
    hasNonHttpOrigin,
    riskySteps,
    isRisky: isRiskyWorkflow(def),
    isBrowser: isBrowserWorkflowDef(def),
  };
}
function readDraftApprovalMeta(draftId, env = process.env) {
  if (typeof draftId !== 'string' || !DRAFT_ID_RE.test(draftId)) return null;
  try {
    const file = path.join(draftsDir(env), `${draftId}.json`);
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 262144) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || parsed.version !== 2 || parsed.kind !== 'browser_workflow_draft' || parsed.draftId !== draftId || !Array.isArray(parsed.steps)) {
      return null;
    }
    return {
      draftId,
      digest: computeDraftDigest(parsed),
      stepCount: parsed.steps.length,
      expectedOrigin: typeof parsed.expectedOrigin === 'string' ? parsed.expectedOrigin : '',
      hasRiskySteps: parsed.hasRiskySteps === true,
    };
  } catch {
    return null;
  }
}
const workflowRunKey = (name, digest) => stable({ operation: 'run', name: String(name), ...(digest ? { digest: String(digest) } : {}) });

const isConnectId = id => /^(?:web:)?b[0-9a-z]+:connect$/i.test(String(id ?? ''));
const isNavId = id => /(?:^|:)(?:new-tab|address)$/.test(String(id ?? ''));
const isPageId = id => /^(?:web:)?(?:t[a-z0-9]+:|page:)/i.test(String(id ?? ''));
const targetTabKey = args => {
  if (!args || typeof args !== 'object') return '';
  const raw = typeof args.browserTab === 'string' && args.browserTab
    ? args.browserTab
    : (/^(?:web:)?(t[0-9a-z]+):/i.exec(String(args.elementId ?? ''))?.[1] ?? '');
  return raw.replace(/^web:/i, '').toLowerCase();
};
const uploadFilesOf = value => String(value ?? '').split(/\r?\n|\|/).map(x => x.trim()).filter(Boolean);
// A browser batch step can name its page element with a target that the server
// matches on the page. It is classified as the page element of its tab
// that it becomes, so a file sent through it asks first, like any upload.
const locatorStepArgs = stepArgs => {
  if (stepArgs.elementId !== undefined || !stepArgs.target || typeof stepArgs.target !== 'object') return stepArgs;
  const tabKey = targetTabKey(stepArgs);
  return tabKey ? { ...stepArgs, elementId: `${tabKey}:0` } : stepArgs;
};
const existingLocalFile = (file, options = {}) => {
  const text = String(file ?? '').trim();
  if (!text || text.includes('\0') || unc(text)) return false;
  const inWsl = options.inWsl ?? IN_WSL;
  const stat = options.stat ?? statSync;
  if (inWsl) {
    const stat = options.stat ?? statSync;
    if (isPosixAbs(text)) {
      try { return stat(text).isFile(); } catch { return false; }
    }
    if (isWindowsDriveAbs(text)) {
      try {
        const mapped = strictWslToLinux(path.win32.resolve(text), options);
        if (!mapped || !mapped.startsWith('/')) return false;
        return stat(mapped).isFile();
      } catch { return false; }
    }
    return false;
  }
  if (!absolute(text)) return false;
  try { return stat(text).isFile(); } catch { return false; }
};
const isLnkTarget = value => /\.lnk$/i.test(String(value ?? '').trim().replace(/[. ]+$/, ''));
// The backend's list (Invoke-LaunchApp): these run the commands in their
// arguments and are refused with arguments even after an approval, so asking
// the user first would show a prompt whose answer cannot matter.
const COMMAND_HOSTS = new Set(['cmd', 'powershell', 'pwsh', 'wt', 'wsl', 'bash', 'sh', 'conhost', 'wscript', 'cscript', 'mshta', 'rundll32', 'regsvr32', 'msiexec', 'forfiles', 'schtasks', 'pcalua', 'ftp', 'python', 'pythonw', 'node', 'deno', 'bun', 'perl', 'ruby', 'php']);
const commandHostName = (target, env) => {
  let expanded = String(target ?? '').trim().replace(/^"|"$/g, '').replace(/%([^%]+)%/g, (whole, name) => env?.[name] ?? process.env[name] ?? whole);
  if (absolute(expanded) && !unc(expanded)) {
    try { expanded=(realpathSync.native??realpathSync)(expanded); } catch {}
  }
  const name = path.win32.basename(expanded).split(':',1)[0].replace(/[. ]+$/, '').replace(/\.(?:exe|com)$/i, '').toLowerCase();
  return COMMAND_HOSTS.has(name) ? name : null;
};
const launchKey = args => `${String(args.target ?? '').trim().toLowerCase()}\0${String(args.arguments ?? '').trim()}`;

function toStringList(value) {
  if (Array.isArray(value)) return value.map(x => String(x ?? '').trim()).filter(Boolean);
  if (typeof value === 'string') return list(value);
  return [];
}

function normalizeHotkeyChord(chord) {
  const raw = String(chord ?? '').trim().toLowerCase();
  if (!raw) return '';
  const parts = raw.split('+').map(p => p.trim()).filter(Boolean).map(token => {
    if (token === 'control' || token === 'ctl') return 'ctrl';
    if (token === 'meta' || token === 'super' || token === 'windows' || token === 'lwin' || token === 'rwin') return 'win';
    if (token === 'escape') return 'esc';
    if (token === 'return') return 'enter';
    if (token === 'del') return 'delete';
    return token;
  });
  if (!parts.length) return '';
  const modOrder = ['ctrl', 'alt', 'shift', 'win'];
  const mods = [];
  const keys = [];
  for (const part of parts) {
    if (modOrder.includes(part)) {
      if (!mods.includes(part)) mods.push(part);
    } else {
      keys.push(part);
    }
  }
  mods.sort((a, b) => modOrder.indexOf(a) - modOrder.indexOf(b));
  return [...mods, ...keys].join('+');
}

function matchesAllowedLaunchProgram(target, allowedPrograms) {
  if (!Array.isArray(allowedPrograms) || !allowedPrograms.length) return false;
  const want = String(target ?? '').trim().toLowerCase();
  return Boolean(want) && allowedPrograms.some(p => p.toLowerCase() === want);
}

function matchesAllowedApp(target, allowedApps) {
  if (!Array.isArray(allowedApps) || !allowedApps.length) return true;
  const raw = String(target ?? '').trim().replace(/^"|"$/g, '').toLowerCase();
  if (!raw) return false;
  const base = path.win32.basename(raw).replace(/[. ]+$/, '');
  const stem = base.replace(/\.(?:exe|com|lnk)$/i, '');
  return allowedApps.some(item => {
    const allowed = String(item ?? '').trim().replace(/^"|"$/g, '').toLowerCase();
    if (!allowed) return false;
    const allowedBase = path.win32.basename(allowed).replace(/[. ]+$/, '');
    const allowedStem = allowedBase.replace(/\.(?:exe|com|lnk)$/i, '');
    return raw === allowed || base === allowed || base === allowedBase || stem === allowedStem;
  });
}

export function normalizePolicyConfig(policyInput, env = process.env) {
  const root = policyInput && typeof policyInput === 'object' ? policyInput : {};
  const p = root.policy && typeof root.policy === 'object' ? root.policy : root;
  const b = root.browser && typeof root.browser === 'object' ? root.browser : {};
  const rawMode = String(p.mode ?? 'standard').trim().toLowerCase();
  const mode = rawMode === 'guarded' || rawMode === 'strict' ? rawMode : 'standard';
  const rawApprovalMode = String(p.approvalMode ?? 'prompt').trim().toLowerCase();
  const approvalMode = rawApprovalMode === 'full-access' ? 'full-access' : 'prompt';
  return {
    mode,
    approvalMode,
    allowLaunchArguments: Boolean(p.allowLaunchArguments) || env?.WCU_ALLOW_LAUNCH_ARGUMENTS === '1',
    allowedLaunchPrograms: [...new Set([...toStringList(p.allowedLaunchPrograms), ...list(env?.WCU_ALLOWED_LAUNCH_PROGRAMS)])],
    allowedFileRoots: [...new Set([...toStringList(p.allowedFileRoots), ...toStringList(b.allowedFileRoots), ...list(env?.WCU_ALLOWED_FILE_ROOTS)])],
    allowedUploadRoots: [...new Set([...toStringList(p.allowedUploadRoots), ...toStringList(b.allowedUploadRoots), ...list(env?.WCU_ALLOWED_UPLOAD_ROOTS)])],
    allowedApps: [...new Set(toStringList(p.allowedApps))],
    blockedHotkeys: [...new Set(toStringList(p.blockedHotkeys).map(normalizeHotkeyChord).filter(Boolean))],
    allowTemporaryPaste: p.allowTemporaryPaste !== false,
    protectedPorts: [...new Set(toStringList(p.protectedPorts))],
  };
}

function normalizeClassifyArgs(envOrOptions, localeArg, extraOptions) {
  const hasOptionBag = extraOptions === undefined && envOrOptions && typeof envOrOptions === 'object'
    && ['env', 'policy', 'browserFs', 'inWsl', 'realpath', 'stat', 'windowsPath', 'linuxPath', 'convert', 'distro', 'mountsText'].some(k => Object.hasOwn(envOrOptions, k));
  const options = extraOptions ?? (hasOptionBag ? envOrOptions : {});
  const env = options.env ?? (hasOptionBag ? process.env : envOrOptions);
  const locale = localeArg ?? env?.WCU_LOCALE ?? systemLocale();
  return { options, env, locale };
}

export function prepareApprovalCheck(name, args = {}, envOrOptions = process.env, localeArg, seenTabs, extraOptions) {
  const { options, env, locale } = normalizeClassifyArgs(envOrOptions, localeArg, extraOptions);
  const policyCfg = normalizePolicyConfig(options.policy, env);
  const strings = overlayStrings(locale);
  const reqs = {
    launches: new Set(),
    fileUrls: new Set(),
    uploads: new Set(),
    uploadRealPaths: new Set(),
    uploadEntries: [],
    connectTargets: new Set(),
    userTabs: new Set(),
    workflows: new Set(),
    workflowRuns: new Set(),
    workflowDigests: new Map(),
    workflowSteps: new Map(),
    personalWorkflowRuns: new Map(),
    workflowRunEntries: [],
    workflowActionEntries: [],
    guardedActions: new Set(),
  };
  const seenUploadEntries = new Set();
  const seenWorkflows = new Set();
  const seenWorkflowActions = new Set();
  let isWorkflowGate = false;

  const pushWorkflowAction = (entry) => {
    const key = stable(entry);
    if (!seenWorkflowActions.has(key)) {
      seenWorkflowActions.add(key);
      reqs.workflowActionEntries.push(entry);
    }
  };

  const tabAsk = (operationArgs, seen) => {
    const tabKey = targetTabKey(operationArgs);
    if (tabKey) reqs.userTabs.add(tabKey);
    if (!tabKey || (seen && seen.has(tabKey))) return null;
    const entry = readUserTabs(env)[tabKey];
    if (!entry || !entry.requiresApproval || entry.approved) return null;
    if (seen) seen.add(tabKey);
    const label = entry.label || entry.origin || tabKey;
    return verdict('ask', 'WCU_APPROVAL_REQUIRED: accessing this existing browser tab requires approval.', formatText(strings.approveUserTab, label));
  };

  const evaluate = (opName, opArgs, tabs) => {
    const safeArgs = opArgs && typeof opArgs === 'object' ? opArgs : {};
    const action = short(opName);
    if (action === 'batch') {
      const asks = [];
      const localTabs = tabs ?? new Set();
      const topTabAsk = tabAsk(safeArgs, localTabs);
      if (topTabAsk) asks.push(topTabAsk);
      const tc = safeArgs.testCase;
      if (tc?.operation === 'run' && typeof tc.name === 'string') {
        const meta = readWorkflowApprovalMeta(tc.name, env);
        const tabKey = targetTabKey(safeArgs);
        const tabEntry = tabKey ? readUserTabs(env)[tabKey] : null;
        const isPersonalExtensionRun = Boolean(meta?.def?.version === 2 && tabEntry?.source === 'extension');
        if (isPersonalExtensionRun) {
          // Personal browser replay enforces a single disclosed HTTP(S)
          // origin and verified tab/connection/generation metadata (fail closed).
          const browserKey = String(tabEntry.browserKey ?? '').trim();
          const connectionId = String(tabEntry.connectionId ?? '').trim();
          const tabGeneration = String(tabEntry.tabGeneration ?? '').trim();
          const tabOrigin = httpOriginOf(tabEntry.origin);
          const documentVersion = tabEntry.documentVersion;
          if (!browserKey || !connectionId || !tabGeneration || !tabOrigin || !Number.isInteger(documentVersion) || documentVersion < 0) {
            return verdict('deny', 'WCU_POLICY_DENIED: personal browser workflow replay requires verified tab identity, http(s) page origin, and document version.');
          }
          if (meta.hasNonHttpOrigin || meta.origins.length !== 1) {
            return verdict('deny', 'WCU_POLICY_DENIED: personal browser workflow replay supports a single disclosed http(s) origin only.');
          }
          const allowedOrigin = meta.origins[0];
          const firstStep = Array.isArray(meta.def.steps) ? meta.def.steps[0] : null;
          const startsWithAllowedNav = firstStep?.type === 'navigate' && httpOriginOf(firstStep.urlTemplate) === allowedOrigin;
          if (tabOrigin !== allowedOrigin && !startsWithAllowedNav) {
            return verdict('deny', 'WCU_POLICY_DENIED: personal browser tab origin does not match the workflow origin.');
          }
          isWorkflowGate = true;
          const wfKey = workflowRunKey(tc.name, meta.digest);
          reqs.workflows.add(tc.name);
          reqs.workflowRuns.add(wfKey);
          reqs.workflowRuns.add(workflowRunKey(tc.name));
          reqs.workflowDigests.set(tc.name, meta.digest);
          reqs.workflowSteps.set(tc.name, new Set(meta.riskySteps));
          const entry = {
            operation: 'run',
            name: tc.name,
            digest: meta.digest,
            expectedOrigin: allowedOrigin,
            allowedOrigin,
            riskySteps: meta.riskySteps,
            personalReplay: true,
            browserSource: 'extension',
            tabKey,
            browserKey,
            connectionId,
            tabGeneration,
            tabOrigin,
            documentVersion,
          };
          const dedupeKey = stable(entry);
          if (!seenWorkflows.has(dedupeKey)) {
            seenWorkflows.add(dedupeKey);
            reqs.workflowRunEntries.push(entry);
            reqs.personalWorkflowRuns.set(tc.name, entry);
          }
          const siteLabel = tabOrigin === allowedOrigin ? allowedOrigin : `${tabOrigin} → ${allowedOrigin}`;
          const riskNote = meta.riskySteps.length
            ? (locale.startsWith('zh') ? `含 ${meta.riskySteps.length} 处风险操作` : `${meta.riskySteps.length} sensitive step(s)`)
            : (locale.startsWith('zh') ? '个人浏览器回放' : 'personal browser replay');
          asks.push(verdict(
            'ask',
            'WCU_APPROVAL_REQUIRED: running a saved workflow in your personal browser requires explicit approval.',
            formatText(strings.approveWorkflowRunPersonal, tc.name, siteLabel, riskNote)
          ));
        } else if (meta && meta.isRisky) {
          isWorkflowGate = true;
          const wfKey = workflowRunKey(tc.name, meta.digest);
          reqs.workflows.add(tc.name);
          reqs.workflowRuns.add(wfKey);
          reqs.workflowRuns.add(workflowRunKey(tc.name));
          reqs.workflowDigests.set(tc.name, meta.digest);
          reqs.workflowSteps.set(tc.name, new Set(meta.riskySteps));
          const entry = {
            operation: 'run',
            name: tc.name,
            digest: meta.digest,
            expectedOrigin: meta.expectedOrigin,
            riskySteps: meta.riskySteps,
          };
          const dedupeKey = stable(entry);
          if (!seenWorkflows.has(dedupeKey)) {
            seenWorkflows.add(dedupeKey);
            reqs.workflowRunEntries.push(entry);
          }
          asks.push(verdict(
            'ask',
            'WCU_APPROVAL_REQUIRED: running this saved workflow includes sensitive actions and requires approval.',
            formatText(strings.approveWorkflowRun, tc.name)
          ));
        } else if (meta === null) {
          reqs.workflowRuns.add(workflowRunKey(tc.name));
        }
      } else if (tc?.operation === 'start_record') {
        const tabName = String(safeArgs.browserTab ?? '').trim();
        const tabEntry = tabName ? readUserTabs(env)[tabName.replace(/^web:/i, '').toLowerCase()] : null;
        const isExt = tabEntry?.source === 'extension';
        const expected = {
          operation: 'start_record',
          browserTab: tabName,
          ...(isExt ? { browserSource: 'extension' } : {}),
        };
        if (!(tc.intentRef && peekValidIntentRefSync(tc.intentRef, expected, env, Date.now(), options.refScope))) {
          isWorkflowGate = true;
          pushWorkflowAction(expected);
          asks.push(verdict(
            'ask',
            'WCU_APPROVAL_REQUIRED: starting browser workflow recording requires user confirmation.',
            formatText(isExt ? strings.approveWorkflowRecordExtension : strings.approveWorkflowRecord, tabName || 'browser')
          ));
        }
      } else if (tc?.operation === 'save_draft') {
        const draftId = String(tc.draftId ?? '');
        const wfName = String(tc.name ?? '');
        const draftMeta = readDraftApprovalMeta(draftId, env);
        const expected = draftMeta
          ? { operation: 'save_draft', draftId: draftMeta.draftId, draftDigest: draftMeta.digest, name: wfName }
          : { operation: 'save_draft', draftId, draftDigest: '', name: wfName };
        if (!(draftMeta && tc.intentRef && peekValidIntentRefSync(tc.intentRef, expected, env, Date.now(), options.refScope))) {
          isWorkflowGate = true;
          pushWorkflowAction(expected);
          asks.push(verdict(
            'ask',
            'WCU_APPROVAL_REQUIRED: saving a workflow draft requires user confirmation.',
            formatText(strings.approveWorkflowSave, wfName || draftId, String(draftMeta?.stepCount ?? 0))
          ));
        }
      }
      for (const step of Array.isArray(safeArgs.steps) ? safeArgs.steps : []) {
        if (!step || typeof step !== 'object') continue;
        const stepArgs = locatorStepArgs({...safeArgs, ...(step.arguments && typeof step.arguments === 'object' ? step.arguments : {}), steps: undefined});
        const next = evaluate(step.action, stepArgs, localTabs);
        if (next.kind === 'deny') return next;
        if (next.kind === 'ask') asks.push(next);
      }
      if (asks.length) return verdict('ask', 'WCU_APPROVAL_REQUIRED: this batch includes sensitive operations.', asks.map(x => x.displayReason).join('\n\n'));
      return verdict('allow');
    }

    const userTabNeed = tabAsk(safeArgs, tabs);
    const applyModeGate = (baseDecision) => {
      if (baseDecision.kind === 'deny') return baseDecision;
      if (policyCfg.mode === 'strict' && MUTATING_ACTIONS.has(action)) {
        return verdict('deny', `WCU_POLICY_DENIED: ${action} is disabled in strict policy mode.`);
      }
      if (policyCfg.mode === 'guarded' && MUTATING_ACTIONS.has(action)) {
        reqs.guardedActions.add(action);
        if (baseDecision.kind === 'allow') {
          return verdict('ask', `WCU_APPROVAL_REQUIRED: ${action} requires approval in guarded policy mode.`);
        }
      }
      return baseDecision;
    };
    if (action === 'keypress' && policyCfg.blockedHotkeys.length) {
      const chords = [safeArgs.keys];
      if (Array.isArray(safeArgs.thenKeys)) {
        for (const item of safeArgs.thenKeys) {
          chords.push(typeof item === 'string' ? item : item?.keys);
        }
      }
      for (const chord of chords) {
        const normalized = normalizeHotkeyChord(chord);
        if (normalized && policyCfg.blockedHotkeys.includes(normalized)) {
          return verdict('deny', `WCU_POLICY_DENIED: keyboard shortcut "${chord}" is blocked by policy.`);
        }
      }
    }
    if (action === 'type_text' && policyCfg.allowTemporaryPaste === false) {
      if (safeArgs.method === 'clipboard' || safeArgs.mode === 'paste' || safeArgs.paste === true || safeArgs.useClipboard === true) {
        return verdict('deny', 'WCU_POLICY_DENIED: temporary clipboard paste is disabled by policy.');
      }
    }
    if (action === 'launch_app') {
      if (unc(safeArgs.target) || unc(safeArgs.workingDirectory)) return verdict('deny', 'WCU_POLICY_DENIED: network application paths are not supported.');
      const argText = String(safeArgs.arguments ?? '').trim();
      const commandHost = argText ? commandHostName(safeArgs.target, env) : null;
      if (commandHost) return verdict('deny', `LAUNCH_COMMAND_REFUSED: ${commandHost} runs the commands in its arguments. launch_app starts command interpreters and script hosts only without arguments; run commands with a shell tool.`);
      if (policyCfg.allowedApps.length && !matchesAllowedApp(safeArgs.target, policyCfg.allowedApps)) {
        return verdict('deny', 'WCU_POLICY_DENIED: launching this application is not allowed by policy.');
      }
      if (argText || isLnkTarget(safeArgs.target)) {
        const whitelisted = policyCfg.allowLaunchArguments || matchesAllowedLaunchProgram(safeArgs.target, policyCfg.allowedLaunchPrograms);
        if (!whitelisted || options.collectWhitelisted === true) reqs.launches.add(launchKey(safeArgs));
        if (!whitelisted) {
          const prompt = argText
            ? formatText(strings.approveLaunchArgs, String(safeArgs.target ?? ''), argText)
            : formatText(strings.approveLaunch, String(safeArgs.target ?? ''));
          const reason = argText
            ? 'WCU_APPROVAL_REQUIRED: launching an application with arguments requires approval.'
            : 'WCU_APPROVAL_REQUIRED: launching a shortcut (.lnk) requires approval.';
          return applyModeGate(verdict('ask', reason, prompt));
        }
      }
    }
    if (action === 'set_value') {
      if (isConnectId(safeArgs.elementId)) {
        reqs.connectTargets.add(String(safeArgs.elementId).toLowerCase());
        return applyModeGate(verdict('ask', 'WCU_APPROVAL_REQUIRED: connecting a personal browser requires approval.', strings.approveConnectBrowser));
      }
      if (isNavId(safeArgs.elementId)) {
        let urlDecision;
        try { urlDecision = classifyUrl(safeArgs.value, env, locale, options, policyCfg); } catch (error) { if (error.code === 'ERR_INVALID_URL') return applyModeGate(userTabNeed ?? verdict('allow')); throw error; }
        if (urlDecision.kind === 'deny') return urlDecision;
        if (urlDecision.kind === 'ask' || options.collectWhitelisted === true) {
          try {
            const parsed = new URL(coerceNavUrl(safeArgs.value));
            if (parsed.protocol.toLowerCase() === 'file:') reqs.fileUrls.add(canonicalFileUrl(parsed.href));
          } catch {}
        }
        if (urlDecision.kind === 'ask' && userTabNeed) return applyModeGate(verdict('ask', userTabNeed.reason, `${userTabNeed.displayReason}\n\n${urlDecision.displayReason}`));
        if (urlDecision.kind === 'ask') return applyModeGate(urlDecision);
        return applyModeGate(userTabNeed ?? urlDecision);
      }
      const files = uploadFilesOf(safeArgs.value);
      if (files.some(unc)) return verdict('deny', 'WCU_POLICY_DENIED: network file paths are not supported.');
      const uploadOpts = { ...options, env, args: safeArgs };
      if (files.length && isPageId(safeArgs.elementId) && files.every(file => existingLocalFile(file, uploadOpts))) {
        if (safeArgs.target && typeof safeArgs.target === 'object' && safeArgs.target.match === 'all') {
          return verdict('deny', 'WCU_POLICY_DENIED: uploading local files cannot use target match "all"; match a single upload control.');
        }
        let targets;
        try {
          targets = files.map(file => resolveUploadTarget(file, uploadOpts));
        } catch (error) {
          if (String(error?.message ?? '').startsWith('WCU_POLICY_DENIED')) return verdict('deny', error.message);
          throw error;
        }
        const uploadWhitelisted = policyCfg.allowedUploadRoots.length > 0 && targets.every(target => inRoots(target.checkPath, policyCfg.allowedUploadRoots, uploadOpts));
        if (uploadWhitelisted && options.collectWhitelisted !== true) return applyModeGate(userTabNeed ?? verdict('allow'));
        const tabKey = targetTabKey(safeArgs);
        for (const target of targets) {
          const pathKey = uploadGrantKey(target.path, target.browserFs);
          const realKey = uploadGrantKey(target.realPath, target.browserFs);
          reqs.uploads.add(pathKey);
          reqs.uploadRealPaths.add(realKey);
          const entry = {
            path: pathKey,
            realPath: realKey,
            browserFs: target.browserFs,
            ...(tabKey ? { tabKey } : {}),
            ...(target.fileId ? { fileId: target.fileId } : {}),
          };
          const entryKey = stable(entry);
          if (!seenUploadEntries.has(entryKey)) {
            seenUploadEntries.add(entryKey);
            reqs.uploadEntries.push(entry);
          }
        }
        if (uploadWhitelisted) return applyModeGate(userTabNeed ?? verdict('allow'));
        const shownPaths = targets.map(t => (options.inWsl ?? IN_WSL) ? t.path : t.displayPath);
        const uploadVerdict = verdict('ask', 'WCU_APPROVAL_REQUIRED: sending local files to a page requires approval.', formatText(strings.approveUpload, shownPaths.join('\n')));
        return applyModeGate(userTabNeed ? verdict('ask', userTabNeed.reason, `${userTabNeed.displayReason}\n\n${uploadVerdict.displayReason}`) : uploadVerdict);
      }
    }
    return applyModeGate(userTabNeed ?? verdict('allow'));
  };

  const decision = evaluate(name, args, seenTabs);
  reqs.uploadEntries.sort((a, b) => a.path.localeCompare(b.path) || a.realPath.localeCompare(b.realPath) || String(a.tabKey ?? '').localeCompare(String(b.tabKey ?? '')));
  reqs.workflowRunEntries.sort((a, b) => a.name.localeCompare(b.name) || a.digest.localeCompare(b.digest));
  reqs.workflowActionEntries.sort((a, b) => stable(a).localeCompare(stable(b)));
  return { decision, reqs, isWorkflowGate };
}

export function classifyOperation(name, args = {}, envOrOptions = process.env, localeArg, seenTabs, extraOptions) {
  return prepareApprovalCheck(name, args, envOrOptions, localeArg, seenTabs, extraOptions).decision;
}

function classifyUrl(value, env = process.env, locale = env?.WCU_LOCALE || systemLocale(), options = {}, policyCfgArg) {
  const policyCfg = policyCfgArg ?? normalizePolicyConfig(options?.policy, env);
  const {url, scheme, host, local, metadata, effectivePort} = canonicalizeBrowserUrl(value);
  if (!ALLOWED_NAV_SCHEMES.has(scheme)) return verdict('deny', `WCU_POLICY_DENIED: ${scheme} URLs are blocked.`);
  if (scheme === 'about:') {
    if (url.href.toLowerCase() === 'about:blank') return verdict('allow');
    return verdict('deny', 'WCU_POLICY_DENIED: internal browser about URLs are blocked.');
  }
  if (metadata) return verdict('deny', 'WCU_POLICY_DENIED: cloud metadata addresses are blocked.');
  if (local) {
    const {ports, pending} = readHostPorts(env, policyCfg.protectedPorts);
    if (pending) throw Error('WCU_POLICY_UNAVAILABLE: host address policy is starting.');
    if (ports.includes(effectivePort)) return verdict('deny', 'WCU_POLICY_DENIED: this address belongs to a protected local control port.');
  }
  if (scheme === 'file:') {
    if (host && host !== 'localhost') return verdict('deny', 'WCU_POLICY_DENIED: network file URLs are blocked.');
    if (process.platform === 'win32') {
      try { if (unc(fileURLToPath(url))) return verdict('deny', 'WCU_POLICY_DENIED: network file URLs are blocked.'); }
      catch { return verdict('deny', 'WCU_POLICY_DENIED: invalid file URL.'); }
    }
    if (policyCfg.allowedFileRoots.length > 0) {
      try {
        const file = localFilePath(url);
        if (inRoots(file, policyCfg.allowedFileRoots, options)) return verdict('allow');
      } catch {}
    }
    return verdict('ask', 'WCU_APPROVAL_REQUIRED: reading a local file in a browser requires approval.', formatText(overlayStrings(locale).approveOpenFile, url.href));
  }
  return verdict('allow');
}

const inRoots = (file, roots, options = {}) => roots.some(root => {
  const inWsl = options.inWsl ?? IN_WSL;
  const realpath = options.realpath ?? realpathSync;
  try {
    const fInput = inWsl && isWindowsDriveAbs(file) ? strictWslToLinux(path.win32.resolve(file), options) : file;
    const rInput = inWsl && isWindowsDriveAbs(root) ? strictWslToLinux(path.win32.resolve(root), options) : root;
    const fReal = realpath(fInput);
    const rReal = realpath(rInput);
    const impl = /^[a-z]:/i.test(fReal) || /^[a-z]:/i.test(rReal) ? path.win32 : (inWsl ? path.posix : path);
    const relative = impl.relative(impl.resolve(rReal), impl.resolve(fReal));
    return relative === '' || (!relative.startsWith('..' + impl.sep) && relative !== '..' && !impl.isAbsolute(relative));
  } catch { return false; }
});

export function collectApprovalRequirements(name, args = {}, env = process.env, options = {}) {
  return prepareApprovalCheck(name, args, env, undefined, undefined, options).reqs;
}

export function assertBrowserUrl(value, {env = process.env, policy, approved = false, approvedFileUrl, grants, inWsl, realpath, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText} = {}) {
  const opts = { env, policy, inWsl, realpath, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText };
  const policyCfg = normalizePolicyConfig(policy, env);
  const decision = classifyUrl(value, env, undefined, opts, policyCfg);
  if (decision.kind === 'deny') throw Error(decision.reason);
  const { url, scheme } = canonicalizeBrowserUrl(value);
  if (scheme === 'file:') {
    const file = localFilePath(url);
    const canonical = canonicalFileUrl(url.href);
    const granted = approved || grants?.fileUrls?.has(canonical) || (approvedFileUrl && canonical === canonicalFileUrl(approvedFileUrl));
    if (!granted && !inRoots(file, policyCfg.allowedFileRoots, opts)) {
      throw Error(decision.kind === 'ask' ? decision.reason : 'WCU_APPROVAL_REQUIRED: reading a local file in a browser requires approval.');
    }
  }
  return value;
}

export function assertUpload(files, {env = process.env, policy, approved = false, grants, browserFs, inWsl, browserTab, realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText} = {}) {
  if (files.some(unc)) throw Error('WCU_POLICY_DENIED: network upload paths are blocked.');
  const policyCfg = normalizePolicyConfig(policy, env);
  const uploadOpts = { env, policy, browserFs, inWsl, browserTab, realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText };
  const targets = files.map(file => resolveUploadTarget(file, uploadOpts));
  const normalizedTab = browserTab ? String(browserTab).replace(/^web:/i, '').toLowerCase() : '';
  const allGranted = Boolean(grants?.uploads) && targets.length > 0 && targets.every(target => {
    const pathKey = uploadGrantKey(target.path, target.browserFs);
    const realKey = uploadGrantKey(target.realPath, target.browserFs);
    if (!grants.uploads.has(pathKey)) return false;
    if (grants.uploadRealPaths && !grants.uploadRealPaths.has(realKey)) return false;
    if (Array.isArray(grants.uploadEntries) && grants.uploadEntries.length) {
      return grants.uploadEntries.some(entry =>
        entry.path === pathKey &&
        entry.realPath === realKey &&
        (!entry.browserFs || entry.browserFs === target.browserFs) &&
        (!normalizedTab || !entry.tabKey || entry.tabKey === normalizedTab) &&
        (!entry.fileId || (target.fileId && stable(entry.fileId) === stable(target.fileId)))
      );
    }
    return true;
  });
  const roots = policyCfg.allowedUploadRoots;
  if (!approved && !allGranted && !targets.every(target => inRoots(target.checkPath, roots, uploadOpts))) {
    throw Error('WCU_APPROVAL_REQUIRED: uploading local files requires approval.');
  }
  return { targets, browserPaths: targets.map(t => t.path) };
}

function assertTabApproved(tabKey, userTabs, approved, grants) {
  if (!tabKey) return;
  const entry = userTabs[tabKey];
  if (entry?.requiresApproval && !entry.approved && !approved && !grants?.userTabs?.has(tabKey)) {
    throw Error('WCU_APPROVAL_REQUIRED: accessing this existing browser tab requires approval.');
  }
}

export function assertOperation(name, args, {env = process.env, policy, approved = false, allowBrowserNativeConnectConsent = false, grants, _userTabs, browserFs, inWsl, realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText, refScope} = {}) {
  const action = short(name);
  const policyCfg = normalizePolicyConfig(policy, env);
  const getUserTabs = () => _userTabs ?? (_userTabs = readUserTabs(env));
  const opOptions = { env, policy, browserFs, inWsl, realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText, refScope };
  if (action === 'batch') {
    const top = classifyOperation('batch', args, env, undefined, undefined, opOptions);
    if (top.kind === 'deny') throw Error(top.reason);
    const topTab = targetTabKey(args);
    if (topTab) assertTabApproved(topTab, getUserTabs(), approved, grants);
    if (args?.testCase?.operation === 'run' && typeof args.testCase.name === 'string') {
      const meta = readWorkflowApprovalMeta(args.testCase.name, env);
      const tabKey = targetTabKey(args);
      const tabEntry = tabKey ? getUserTabs()[tabKey] : null;
      const isPersonalExtensionRun = Boolean(meta?.def?.version === 2 && tabEntry?.source === 'extension');
      if (isPersonalExtensionRun) {
        const browserKey = String(tabEntry.browserKey ?? '').trim();
        const connectionId = String(tabEntry.connectionId ?? '').trim();
        const tabGeneration = String(tabEntry.tabGeneration ?? '').trim();
        const tabOrigin = httpOriginOf(tabEntry.origin);
        const documentVersion = tabEntry.documentVersion;
        if (!browserKey || !connectionId || !tabGeneration || !tabOrigin || !Number.isInteger(documentVersion) || documentVersion < 0 || meta.hasNonHttpOrigin || meta.origins.length !== 1) {
          throw Error('WCU_POLICY_DENIED: personal browser workflow replay requires verified single-origin tab identity and document version.');
        }
        const allowedOrigin = meta.origins[0];
        const expectedPersonal = {
          operation: 'run',
          name: args.testCase.name,
          digest: meta.digest,
          expectedOrigin: allowedOrigin,
          allowedOrigin,
          riskySteps: meta.riskySteps,
          personalReplay: true,
          browserSource: 'extension',
          tabKey,
          browserKey,
          connectionId,
          tabGeneration,
          tabOrigin,
          documentVersion,
        };
        const hasPersonalGrant = Array.isArray(grants?.workflowRunEntries) &&
          grants.workflowRunEntries.some(e => stable(e) === stable(expectedPersonal));
        if (!hasPersonalGrant) {
          throw Error('WCU_APPROVAL_REQUIRED: running a saved workflow in your personal browser requires explicit signed approval.');
        }
      } else if (meta?.isRisky) {
        const digestOk = !(grants?.workflowDigests instanceof Map) || grants.workflowDigests.get(args.testCase.name) === meta.digest;
        if (!approved && (!digestOk || !grants?.workflowRuns?.has(workflowRunKey(args.testCase.name, meta.digest)))) {
          throw Error('WCU_APPROVAL_REQUIRED: running this saved workflow includes sensitive actions and requires approval.');
        }
      }
    } else if (args?.testCase?.operation === 'start_record') {
      const tabName = String(args.browserTab ?? '').trim();
      const tabEntry = tabName ? getUserTabs()[tabName.replace(/^web:/i, '').toLowerCase()] : null;
      const expected = {
        operation: 'start_record',
        browserTab: tabName,
        ...(tabEntry?.source === 'extension' ? { browserSource: 'extension' } : {}),
      };
      const hasIntentRef = Boolean(args.testCase.intentRef && peekValidIntentRefSync(args.testCase.intentRef, expected, env, Date.now(), refScope));
      const hasGrantAction = Array.isArray(grants?.workflowActionEntries) && grants.workflowActionEntries.some(e => stable(e) === stable(expected));
      if (!approved && !hasIntentRef && !hasGrantAction) {
        throw Error('WCU_APPROVAL_REQUIRED: starting browser workflow recording requires user confirmation.');
      }
    } else if (args?.testCase?.operation === 'save_draft') {
      const draftId = String(args.testCase.draftId ?? '');
      const wfName = String(args.testCase.name ?? '');
      const draftMeta = readDraftApprovalMeta(draftId, env);
      const expected = draftMeta
        ? { operation: 'save_draft', draftId: draftMeta.draftId, draftDigest: draftMeta.digest, name: wfName }
        : { operation: 'save_draft', draftId, draftDigest: '', name: wfName };
      const hasIntentRef = Boolean(draftMeta && args.testCase.intentRef && peekValidIntentRefSync(args.testCase.intentRef, expected, env, Date.now(), refScope));
      const hasGrantAction = Array.isArray(grants?.workflowActionEntries) && grants.workflowActionEntries.some(e => stable(e) === stable(expected));
      if (!approved && !hasIntentRef && !hasGrantAction) {
        throw Error('WCU_APPROVAL_REQUIRED: saving a workflow draft requires user confirmation.');
      }
    }
    for (const step of Array.isArray(args?.steps) ? args.steps : []) {
      if (!step || typeof step !== 'object') continue;
      assertOperation(step.action, locatorStepArgs({...args, ...(step.arguments && typeof step.arguments === 'object' ? step.arguments : {}), steps: undefined}), {env, policy, approved, allowBrowserNativeConnectConsent, grants, _userTabs, browserFs, inWsl, realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText});
    }
    return;
  }
  const decision = classifyOperation(name, args, env, undefined, undefined, opOptions);
  if (decision.kind === 'deny') throw Error(decision.reason);
  if (decision.kind === 'ask' && !approved) {
    const tabKey = targetTabKey(args);
    if (tabKey) assertTabApproved(tabKey, getUserTabs(), false, grants);
    if (policyCfg.mode === 'guarded' && MUTATING_ACTIONS.has(action) && grants?.guardedActions?.has(action)) {
      // Guarded mutation requirement satisfied by signed grant; still verify specific requirements below.
    } else if (policyCfg.mode === 'guarded' && MUTATING_ACTIONS.has(action)) {
      if (action !== 'launch_app' && action !== 'set_value') throw Error(decision.reason);
    }
    if (action === 'launch_app') {
      if (grants?.launches?.has(launchKey(args)) || policyCfg.allowLaunchArguments || matchesAllowedLaunchProgram(args.target, policyCfg.allowedLaunchPrograms)) {
        if (policyCfg.mode === 'guarded' && !grants?.guardedActions?.has(action)) throw Error(decision.reason);
        return;
      }
      throw Error(decision.reason);
    }
    if (action === 'set_value' && isConnectId(args.elementId)) {
      if (grants?.connectTargets?.has(String(args.elementId).toLowerCase()) || allowBrowserNativeConnectConsent === true) return;
      throw Error(decision.reason);
    }
    if (action === 'set_value' && isNavId(args.elementId)) {
      assertBrowserUrl(args.value, {env, policy, grants, inWsl, realpath, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText});
      if (policyCfg.mode === 'guarded' && !grants?.guardedActions?.has(action)) throw Error(decision.reason);
      return;
    }
    if (action === 'set_value') {
      const files = uploadFilesOf(args.value);
      const uploadOpts = { ...opOptions, args };
      if (files.length && files.every(file => existingLocalFile(file, uploadOpts)) && isPageId(args.elementId)) {
        assertUpload(files, {env, policy, grants, browserFs, inWsl, browserTab: targetTabKey(args), realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText});
        if (policyCfg.mode === 'guarded' && !grants?.guardedActions?.has(action)) throw Error(decision.reason);
        return;
      }
      if (policyCfg.mode === 'guarded' && !grants?.guardedActions?.has(action)) throw Error(decision.reason);
      return;
    }
    if (tabKey) return;
    if (policyCfg.mode === 'guarded' && grants?.guardedActions?.has(action)) return;
    throw Error(decision.reason);
  }
  // Even when classifyOperation returned allow because of an explicit whitelist,
  // re-verify upload and file:// URL targets at execution time against realpaths.
  if (decision.kind === 'allow' && !approved) {
    if (action === 'set_value' && isNavId(args.elementId)) {
      try {
        if (canonicalizeBrowserUrl(args.value).scheme === 'file:') {
          assertBrowserUrl(args.value, {env, policy, grants, inWsl, realpath, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText});
        }
      } catch (error) {
        if (error?.code !== 'ERR_INVALID_URL') throw error;
      }
    } else if (action === 'set_value') {
      const files = uploadFilesOf(args.value);
      const uploadOpts = { ...opOptions, args };
      if (files.length && files.every(file => existingLocalFile(file, uploadOpts)) && isPageId(args.elementId)) {
        assertUpload(files, {env, policy, grants, browserFs, inWsl, browserTab: targetTabKey(args), realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText});
      }
    }
  }
}

function redactGrantArgs(name, args) {
  if (short(name) !== 'batch' || !args || typeof args !== 'object' || !args.testCase || typeof args.testCase !== 'object') {
    return args;
  }
  const tc = args.testCase;
  const nextTc = { ...tc };
  if (Object.hasOwn(tc, 'values')) {
    const vals = tc.values && typeof tc.values === 'object' && !Array.isArray(tc.values) ? tc.values : {};
    delete nextTc.values;
    nextTc.valuesKeys = Object.keys(vals).sort();
    nextTc.valuesDigest = sha256Hex(stable(tc.values));
  }
  if (Object.hasOwn(tc, 'devtoolsJson')) {
    delete nextTc.devtoolsJson;
    nextTc.devtoolsDigest = sha256Hex(typeof tc.devtoolsJson === 'string' ? tc.devtoolsJson : stable(tc.devtoolsJson));
  }
  return { ...args, testCase: nextTc };
}

export function normalizeGrantScope(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return undefined;
  const out = {};
  for (const key of ['connectionId', 'principal', 'browserSession', 'issuerDomain', 'targetId']) {
    if (typeof scope[key] === 'string' && scope[key].trim()) out[key] = scope[key].trim();
  }
  if (typeof scope.requestId === 'string' && scope.requestId.length > 0) out.requestId = scope.requestId;
  else if (typeof scope.requestId === 'number' && Number.isFinite(scope.requestId)) out.requestId = scope.requestId;
  if (Number.isInteger(scope.stopGeneration) && scope.stopGeneration >= 0) out.stopGeneration = scope.stopGeneration;
  if (Number.isInteger(scope.documentVersion) && scope.documentVersion >= 0) out.documentVersion = scope.documentVersion;
  return Object.keys(out).length ? out : undefined;
}

// A grant exists only after passing the approval gate. It is bound to
// this call's exact arguments (and optional caller scope), expires quickly,
// and is consumed once via the shared replay ledger.
export function mintGrant(name, args, secret, now = Date.now(), options) {
  const reqs = options?.reqs ?? collectApprovalRequirements(name, args, options?.env ?? process.env, options);
  const rawTtl = Number(options?.ttlMs);
  const ttlMs = Number.isFinite(rawTtl) ? Math.max(1000, Math.min(120000, Math.trunc(rawTtl))) : 120000;
  const scope = normalizeGrantScope(options?.scope);
  const guardedActions = reqs.guardedActions instanceof Set && reqs.guardedActions.size ? [...reqs.guardedActions].sort() : undefined;
  const body = {
    name: short(name),
    args: redactGrantArgs(name, args),
    uploads: reqs.uploadEntries ?? [],
    workflows: reqs.workflowRunEntries ?? [],
    workflowActions: reqs.workflowActionEntries ?? [],
    ...(guardedActions ? { guardedActions } : {}),
    ...(scope ? { scope } : {}),
    nonce: randomUUID(),
    expires: now + ttlMs,
  };
  const payload = Buffer.from(stable(body)).toString('base64url');
  return payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
}

function ledgerUnavailableError(message = 'WCU_APPROVAL_STATE_UNAVAILABLE: approval state is busy or unavailable; no action was executed.', extra = {}) {
  return Object.assign(Error(message), { code: 'WCU_APPROVAL_STATE_UNAVAILABLE', ...extra });
}

function tryRecoverDeadLedgerLock(lock, options) {
  return tryRecoverFileLock(lock, { marker: 'wcu-approval', parse: parseV2LockRecord,
    createOwner: currentLockOwnerIdentity, isDead: owner => isLockOwnerConfirmedDead(owner, options),
    remove: unlinkWithRetrySync });
}

function releaseOwnedLedgerLockSync(lock, owner) {
  if (!owner) return;
  try {
    const raw = readFileSync(lock, 'utf8');
    const parsed = parseV2LockRecord(raw, 'wcu-approval');
    if (parsed && parsed.generation !== owner.generation) return;
  } catch (error) {
    if (error?.code === 'ENOENT') return;
  }
  unlinkWithRetrySync(lock);
}

async function releaseOwnedLedgerLockAsync(lock, owner) {
  if (!owner) return;
  try {
    const raw = await readFile(lock, 'utf8');
    const parsed = parseV2LockRecord(raw, 'wcu-approval');
    if (parsed && parsed.generation !== owner.generation) return;
  } catch (error) {
    if (error?.code === 'ENOENT') return;
  }
  await unlinkWithRetryAsync(lock);
}

function commitLedgerEntrySync(file, nonce, expires, effectiveNow) {
  if (expires < effectiveNow) return false;
  let entries = [];
  try {
    entries = JSON.parse(readFileSync(file, 'utf8')).used;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw ledgerUnavailableError();
  }
  if (!Array.isArray(entries) || entries.some(item => !Array.isArray(item) || typeof item[0] !== 'string' || !Number.isFinite(item[1]))) {
    throw ledgerUnavailableError();
  }
  entries = entries.filter(item => item[1] >= effectiveNow);
  if (entries.some(item => item[0] === nonce)) return false;
  entries.push([nonce, expires]);
  atomicJson(file, { used: entries });
  return true;
}

function reserveNonce(file, nonce, expires, now, options = {}) {
  const lock = file + '.lock';
  const waitStartMs = Date.now();
  const timeoutMs = Number.isFinite(options?.lockTimeoutMs) ? Math.max(0, options.lockTimeoutMs) : DEFAULT_LEDGER_LOCK_TIMEOUT_MS;
  const maxWaitMs = Math.max(0, Math.min(timeoutMs, Math.max(0, expires - now) + 50));
  const deadlineMs = waitStartMs + maxWaitMs;
  let owner = null;
  let attempt = 0;

  try {
    while (true) {
      if (options?.signal?.aborted) {
        throw ledgerUnavailableError('WCU_APPROVAL_STATE_UNAVAILABLE: approval verification was cancelled.', { cancelled: true });
      }
      try {
        const nextOwner = currentLockOwnerIdentity();
        publishFileLock(lock, nextOwner);
        owner = nextOwner;
        break;
      } catch (error) {
        if (error?.code === 'ENOENT') throw ledgerUnavailableError();
        if (error?.code !== 'EEXIST' && !BUSY_FS_CODES.has(error?.code)) throw ledgerUnavailableError();
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) throw ledgerUnavailableError();
        if (attempt >= 2) {
          if (tryRecoverDeadLedgerLock(lock, options)) {
            attempt++;
            continue;
          }
        }
        const sleepMs = Math.min(remaining, 5 + (attempt % 5) * 4 + Math.floor(Math.random() * 6));
        syncSleep(sleepMs);
        attempt++;
      }
    }
    const effectiveNow = now + Math.max(0, Date.now() - waitStartMs);
    return commitLedgerEntrySync(file, nonce, expires, effectiveNow);
  } catch (error) {
    if (error?.code === 'WCU_APPROVAL_STATE_UNAVAILABLE') throw error;
    throw ledgerUnavailableError();
  } finally {
    releaseOwnedLedgerLockSync(lock, owner);
  }
}

async function reserveNonceAsync(file, nonce, expires, now, options = {}) {
  const lock = file + '.lock';
  const waitStartMs = Date.now();
  const timeoutMs = Number.isFinite(options?.lockTimeoutMs) ? Math.max(0, options.lockTimeoutMs) : DEFAULT_LEDGER_LOCK_TIMEOUT_MS;
  const maxWaitMs = Math.max(0, Math.min(timeoutMs, Math.max(0, expires - now) + 50));
  const deadlineMs = waitStartMs + maxWaitMs;
  let owner = null;
  let attempt = 0;

  try {
    while (true) {
      if (options?.signal?.aborted) {
        throw ledgerUnavailableError('WCU_APPROVAL_STATE_UNAVAILABLE: approval verification was cancelled.', { cancelled: true });
      }
      try {
        const nextOwner = currentLockOwnerIdentity();
        publishFileLock(lock, nextOwner);
        owner = nextOwner;
        break;
      } catch (error) {
        if (error?.code === 'ENOENT') throw ledgerUnavailableError();
        if (error?.code !== 'EEXIST' && !BUSY_FS_CODES.has(error?.code)) throw ledgerUnavailableError();
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) throw ledgerUnavailableError();
        if (attempt >= 2) {
          if (tryRecoverDeadLedgerLock(lock, options)) {
            attempt++;
            continue;
          }
        }
        const sleepMs = Math.min(remaining, 5 + (attempt % 5) * 4 + Math.floor(Math.random() * 6));
        try {
          await delay(sleepMs, undefined, options?.signal ? { signal: options.signal } : undefined);
        } catch {
          throw ledgerUnavailableError('WCU_APPROVAL_STATE_UNAVAILABLE: approval verification was cancelled.', { cancelled: true });
        }
        attempt++;
      }
    }
    const effectiveNow = now + Math.max(0, Date.now() - waitStartMs);
    return commitLedgerEntrySync(file, nonce, expires, effectiveNow);
  } catch (error) {
    if (error?.code === 'WCU_APPROVAL_STATE_UNAVAILABLE') throw error;
    throw ledgerUnavailableError();
  } finally {
    await releaseOwnedLedgerLockAsync(lock, owner);
  }
}

function verifyGrantBody(token, name, args, secret, used, now, options) {
  if (!secret || typeof token !== 'string') return null;
  const [payload, signature, extra] = token.split('.');
  if (extra !== undefined || !payload || !signature) return null;
  const want = createHmac('sha256', secret).update(payload).digest();
  const got = Buffer.from(signature, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(want, got)) return null;
  const body = JSON.parse(Buffer.from(payload, 'base64url'));
  if (!Number.isFinite(body.expires) || typeof body.nonce !== 'string' || !body.nonce || body.expires < now || body.expires > now + 125000 || body.name !== short(name)) return null;
  if (used instanceof Map) {
    for (const [nonce, expires] of used) if (expires < now) used.delete(nonce);
    if (used.has(body.nonce)) return null;
  }
  if (stable(body.args) !== stable(redactGrantArgs(name, args))) return null;
  const expectedScope = normalizeGrantScope(options?.scope);
  if (body.scope !== undefined || expectedScope !== undefined) {
    if (!body.scope || !expectedScope || stable(body.scope) !== stable(expectedScope)) return null;
  }
  const reqs = collectApprovalRequirements(name, args, options?.env ?? process.env, options);
  if (body.uploads !== undefined && stable(body.uploads) !== stable(reqs.uploadEntries)) return null;
  if (body.workflows !== undefined && stable(body.workflows) !== stable(reqs.workflowRunEntries)) return null;
  if (body.workflowActions !== undefined && stable(body.workflowActions) !== stable(reqs.workflowActionEntries)) return null;
  if (body.guardedActions !== undefined) {
    const liveGuarded = reqs.guardedActions instanceof Set ? [...reqs.guardedActions].sort() : [];
    if (stable(body.guardedActions) !== stable(liveGuarded)) return null;
  }
  return { body, reqs };
}

function indexGrantEntries(reqs, {uploads, workflows, workflowActions, guardedActions}) {
  reqs.uploadEntries = uploads;
  reqs.uploads = new Set(uploads.map(u => u.path));
  reqs.uploadRealPaths = new Set(uploads.map(u => u.realPath));
  reqs.workflowRunEntries = workflows;
  reqs.workflows = new Set(workflows.map(w => w.name));
  reqs.workflowRuns = new Set(workflows.flatMap(w => [workflowRunKey(w.name, w.digest), workflowRunKey(w.name)]));
  reqs.workflowDigests = new Map(workflows.map(w => [w.name, w.digest]));
  reqs.workflowSteps = new Map(workflows.map(w => [w.name, new Set(w.riskySteps ?? [])]));
  reqs.personalWorkflowRuns = new Map(workflows.filter(w => w.personalReplay === true && w.browserSource === 'extension').map(w => [w.name, w]));
  reqs.workflowActionEntries = workflowActions;
  reqs.guardedActions = new Set(guardedActions);
  return reqs;
}

const grantSets = ['launches', 'fileUrls', 'connectTargets', 'userTabs', 'guardedActions'];
const grantEntries = { uploads: 'uploadEntries', workflows: 'workflowRunEntries', workflowActions: 'workflowActionEntries' };

export function serializeApprovalGrants(grants) {
  if (grants == null) return null;
  return deserializeGrantShape(Object.fromEntries([
    ...grantSets.map(key => [key, [...(grants[key] ?? [])]]),
    ...Object.entries(grantEntries).map(([key, field]) => [key, grants[field] ?? []]),
  ]));
}

function deserializeGrantShape(value) {
  const invalid = () => new Error('WCU_POLICY_DENIED: invalid approval snapshot.');
  const keys = [...grantSets, ...Object.keys(grantEntries)];
  if (!value || typeof value !== 'object' || Object.keys(value).length !== keys.length) throw invalid();
  for (const key of keys) {
    const items = value[key];
    if (!Object.hasOwn(value, key) || !Array.isArray(items)) throw invalid();
    if (grantSets.includes(key)) {
      if (Array.from(items).some(item => typeof item !== 'string')) throw invalid();
    } else if (Array.from(items).some(item => !item || typeof item !== 'object' || Array.isArray(item))) throw invalid();
  }
  function copyJson(item) {
    if (item === null || ['boolean', 'string'].includes(typeof item) || Number.isFinite(item)) return item;
    if (Array.isArray(item)) return Array.from(item, copyJson);
    if (!item || (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)) throw invalid();
    return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, copyJson(child)]));
  }
  const result = copyJson(value);
  if (result.uploads.some(entry => typeof entry.path !== 'string' || typeof entry.realPath !== 'string') ||
      result.workflows.some(entry => typeof entry.name !== 'string' || typeof entry.digest !== 'string' ||
        (entry.riskySteps !== undefined && (!Array.isArray(entry.riskySteps) ||
          entry.riskySteps.some(index => !Number.isSafeInteger(index) || index < 0)))) ||
      result.workflowActions.some(entry => typeof entry.operation !== 'string')) throw invalid();
  return result;
}

export function deserializeApprovalGrants(value) {
  if (value === null) return null;
  const fields = deserializeGrantShape(value);
  return indexGrantEntries(Object.fromEntries(grantSets.map(key => [key, new Set(fields[key])])), fields);
}

function finalizeGrantSnapshot(body, reqs, used, consumedAt) {
  if (used instanceof Map) used.set(body.nonce, body.expires);
  const uploads = Array.isArray(body.uploads) ? body.uploads : [];
  const workflows = Array.isArray(body.workflows) ? body.workflows : [];
  const workflowActions = Array.isArray(body.workflowActions) ? body.workflowActions : [];
  const guardedActions = Array.isArray(body.guardedActions) ? body.guardedActions : [];
  indexGrantEntries(reqs, { uploads, workflows, workflowActions, guardedActions });
  return {
    ok: true,
    nonce: body.nonce,
    expires: body.expires,
    ...(body.scope ? { scope: body.scope } : {}),
    consumedAt,
    uploads,
    workflows,
    workflowActions,
    guardedActions,
    grants: reqs,
  };
}

function buildGrantTicket(snapshot, name) {
  let completed = false;
  const ticket = {
    id: snapshot.nonce,
    name: short(name),
    expires: snapshot.expires,
    scope: snapshot.scope,
    consumedAt: snapshot.consumedAt,
    uploads: snapshot.uploads,
    workflows: snapshot.workflows,
    workflowActions: snapshot.workflowActions,
    guardedActions: snapshot.guardedActions,
    grants: snapshot.grants,
    get completed() { return completed; },
    completeOnce(fn) {
      if (completed) {
        throw Object.assign(
          Error('WCU_GRANT_ALREADY_COMPLETED: this claimed approval ticket has already been used.'),
          { code: 'WCU_GRANT_ALREADY_COMPLETED' }
        );
      }
      completed = true;
      return typeof fn === 'function' ? fn(ticket) : ticket;
    }
  };
  return ticket;
}

export function consumeGrantSnapshot(token, name, args, secret, used, now = Date.now(), registryFile, options) {
  if (!secret || typeof token !== 'string') return { ok: false };
  try {
    const verified = verifyGrantBody(token, name, args, secret, used, now, options);
    if (!verified) return { ok: false };
    const { body, reqs } = verified;
    if (registryFile && !reserveNonce(registryFile, body.nonce, body.expires, now, options)) return { ok: false };
    return finalizeGrantSnapshot(body, reqs, used, now);
  } catch (error) {
    if (error?.code === 'WCU_APPROVAL_STATE_UNAVAILABLE') throw error;
    return { ok: false };
  }
}

export async function consumeGrantSnapshotAsync(token, name, args, secret, used, now = Date.now(), registryFile, options) {
  if (!secret || typeof token !== 'string') return { ok: false };
  try {
    const verified = verifyGrantBody(token, name, args, secret, used, now, options);
    if (!verified) return { ok: false };
    const { body, reqs } = verified;
    if (registryFile && !(await reserveNonceAsync(registryFile, body.nonce, body.expires, now, options))) return { ok: false };
    return finalizeGrantSnapshot(body, reqs, used, now);
  } catch (error) {
    if (error?.code === 'WCU_APPROVAL_STATE_UNAVAILABLE') throw error;
    return { ok: false };
  }
}

export function consumeGrant(token, name, args, secret, used, now = Date.now(), registryFile, options) {
  return consumeGrantSnapshot(token, name, args, secret, used, now, registryFile, options).ok;
}

export async function consumeGrantAsync(token, name, args, secret, used, now = Date.now(), registryFile, options) {
  return (await consumeGrantSnapshotAsync(token, name, args, secret, used, now, registryFile, options)).ok;
}

export function claimGrantTicket(token, name, args, secret, used, now = Date.now(), registryFile, options) {
  const snapshot = consumeGrantSnapshot(token, name, args, secret, used, now, registryFile, options);
  if (!snapshot.ok) return { ok: false };
  return { ...snapshot, ticket: buildGrantTicket(snapshot, name) };
}

export async function claimGrantTicketAsync(token, name, args, secret, used, now = Date.now(), registryFile, options) {
  const snapshot = await consumeGrantSnapshotAsync(token, name, args, secret, used, now, registryFile, options);
  if (!snapshot.ok) return { ok: false };
  return { ...snapshot, ticket: buildGrantTicket(snapshot, name) };
}

const NATIVE_TARGET_KEYS = ['windowTitle', 'processId', 'nativeWindowHandle'];
const BROWSER_WORKFLOW_OPS = new Set([
  'list_drafts', 'discard_draft', 'import_devtools', 'save_draft', 'start_record', 'stop_record'
]);
const LIBRARY_WORKFLOW_OPS = new Set(['list', 'show', ...BROWSER_WORKFLOW_OPS]);

export function checkSessionToolAccess(name, args = {}, sessionState, env = process.env) {
  if (!isWincuTool(name) || !sessionState || typeof sessionState !== 'object') return null;
  const computerUse = sessionState.computerUse !== false;
  const browser = sessionState.browser !== false;
  if (computerUse && browser) return null;
  if (!computerUse && !browser) {
    return 'WCU_DISABLED_IN_SESSION: Computer Use MCP and Browser Use are disabled for this conversation.';
  }
  const action = short(name);
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (action === 'tools') {
    if (!computerUse && input.operation === 'enable' && Array.isArray(input.names)) {
      if (input.names.some(item => DESKTOP_ONLY_TOOLS.has(short(item)))) {
        return 'WCU_DISABLED_IN_SESSION: Desktop Computer Use is disabled for this conversation.';
      }
    }
    return null;
  }
  if (action === 'batch') {
    const steps = Array.isArray(input.steps) ? input.steps : [];
    const op = input.testCase?.operation;
    const meta = op === 'run' && typeof input.testCase?.name === 'string'
      ? readWorkflowApprovalMeta(input.testCase.name, env)
      : null;
    const isV2WorkflowRun = op === 'run' && meta?.def?.version === 2;
    const isBrowserWorkflowRun = op === 'run' && ((Boolean(input.browserTab) && input.browserTab !== 'desktop' && meta?.def?.version !== 1) || Boolean(meta?.isBrowser));
    const hasBrowserStep = isBrowserCall(input) || BROWSER_WORKFLOW_OPS.has(op) || isV2WorkflowRun || isBrowserWorkflowRun || steps.some(step => {
      const stepArgs = step?.arguments && typeof step.arguments === 'object' ? step.arguments : {};
      return isBrowserCall({ ...(input.browserTab ? { browserTab: input.browserTab } : {}), ...stepArgs });
    });
    if (!browser && hasBrowserStep) {
      return 'WCU_DISABLED_IN_SESSION: Browser Use is disabled for this conversation.';
    }
    if (!computerUse) {
      const hasDesktopTarget = input.browserTab === 'desktop' || NATIVE_TARGET_KEYS.some(key => input[key] !== undefined);
      const hasDesktopStep = !input.browserTab || input.browserTab === 'desktop' || steps.some(step => {
        const stepAction = short(step?.action ?? step?.tool);
        if (DESKTOP_ONLY_TOOLS.has(stepAction)) return true;
        if (stepAction === 'wait') return false;
        const stepArgs = step?.arguments && typeof step.arguments === 'object' ? step.arguments : {};
        if (NATIVE_TARGET_KEYS.some(key => stepArgs[key] !== undefined)) return true;
        return !isBrowserCall({ ...(input.browserTab ? { browserTab: input.browserTab } : {}), ...stepArgs });
      });
      const browserWorkflowAllowed = browser && !input.steps && input.experience === undefined && !hasDesktopTarget && (
        LIBRARY_WORKFLOW_OPS.has(op) || isBrowserWorkflowRun
      );
      if (!browserWorkflowAllowed && (hasDesktopTarget || hasDesktopStep)) {
        return 'WCU_DISABLED_IN_SESSION: Desktop Computer Use is disabled for this conversation.';
      }
    }
    return null;
  }
  const browserCall = isBrowserCall(input);
  if (!browser && browserCall) {
    return 'WCU_DISABLED_IN_SESSION: Browser Use is disabled for this conversation.';
  }
  if (!computerUse) {
    if (DESKTOP_ONLY_TOOLS.has(action) || (!['health', 'list_windows', 'wait'].includes(action) && !browserCall)) {
      return 'WCU_DISABLED_IN_SESSION: Desktop Computer Use is disabled for this conversation.';
    }
  }
  return null;
}

export function isBrowserSignInGatedCall(name, args, env = process.env) {
  const action = short(name);
  if (action === 'list_windows') return true;
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (action === 'batch') {
    const steps = Array.isArray(input.steps) ? input.steps : [];
    const op = input.testCase?.operation;
    const meta = op === 'run' && typeof input.testCase?.name === 'string'
      ? readWorkflowApprovalMeta(input.testCase.name, env)
      : null;
    const isV2WorkflowRun = op === 'run' && meta?.def?.version === 2;
    const isBrowserWorkflowRun = op === 'run' && ((Boolean(input.browserTab) && input.browserTab !== 'desktop' && meta?.def?.version !== 1) || Boolean(meta?.isBrowser));
    return isBrowserCall(input) || BROWSER_WORKFLOW_OPS.has(op) || isV2WorkflowRun || isBrowserWorkflowRun || steps.some(step => {
      const stepArgs = step?.arguments && typeof step.arguments === 'object' ? step.arguments : {};
      return isBrowserCall({ ...(input.browserTab ? { browserTab: input.browserTab } : {}), ...stepArgs });
    });
  }
  return isBrowserCall(input);
}

export function signTraceScope(sessionId, turn, secret, { recentAllowed = false, recentExp } = {}) {
  if (!secret || typeof sessionId !== 'string' || !sessionId) return undefined;
  if (recentAllowed && (!Number.isInteger(turn) || turn < 1 || !Number.isInteger(recentExp))) return undefined;
  const purpose = recentAllowed ? `recent:${Math.trunc(recentExp)}` : 'write';
  return createHmac('sha256', secret).update(`wcu-trace-scope\n${sessionId}\n${turn ?? ''}\n${purpose}`).digest('hex').slice(0, 32);
}

export function verifyTraceScope(scope, secret, now = Date.now()) {
  if (!secret || typeof secret !== 'string') return null;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return null;
  if (typeof scope.sessionId !== 'string' || !scope.sessionId || scope.sessionId.length > 160 || /[\x00-\x1f\x7f]/.test(scope.sessionId)) return null;
  const turn = scope.turn === undefined ? undefined : (Number.isInteger(scope.turn) && scope.turn >= 0 ? scope.turn : null);
  if (turn === null) return null;
  const recentAllowed = scope.recentAllowed === true;
  if (recentAllowed && (!Number.isInteger(turn) || turn < 1)) return null;
  const recentExp = recentAllowed ? (Number.isInteger(scope.recentExp) ? scope.recentExp : null) : undefined;
  if (recentAllowed && (recentExp === null || recentExp <= now)) return null;
  const expected = signTraceScope(scope.sessionId, turn, secret, { recentAllowed, recentExp });
  if (!expected) return null;
  const given = typeof scope.sig === 'string' ? scope.sig : '';
  const a = Buffer.from(given, 'utf8'), b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return {
    sessionId: scope.sessionId,
    ...(turn !== undefined ? { turn } : {}),
    ...(recentAllowed ? { recentAllowed: true, recentExp } : {})
  };
}

// Standalone policy gate for generic MCP hosts / CLI / HTTP servers.
export function createPolicyGate(runtime = {}) {
  const usedGrants = runtime.usedGrants instanceof Map ? runtime.usedGrants : new Map();
  const getNow = () => (typeof runtime.now === 'function' ? runtime.now() : Date.now());
  const getSecret = () => (typeof runtime.getApprovalSecret === 'function' ? runtime.getApprovalSecret() : runtime.approvalSecret);
  const getLedger = () => (typeof runtime.getApprovalLedger === 'function' ? runtime.getApprovalLedger() : runtime.approvalLedger);
  const getPolicy = () => (typeof runtime.getPolicy === 'function' ? runtime.getPolicy() : runtime.policy);

  const buildEnv = (extraEnv) => {
    const baseEnv = typeof runtime.getEnv === 'function' ? runtime.getEnv() : runtime.env;
    const hostPorts = typeof runtime.getHostPorts === 'function' ? runtime.getHostPorts() : (runtime.hostPorts ?? []);
    const hostPortFile = typeof runtime.getHostPortFile === 'function' ? runtime.getHostPortFile() : runtime.hostPortFile;
    const userTabsFile = typeof runtime.getUserTabsFile === 'function' ? runtime.getUserTabsFile() : runtime.userTabsFile;
    return {
      ...(baseEnv && typeof baseEnv === 'object' ? baseEnv : {}),
      ...(hostPorts?.length ? { WCU_HOST_PORTS: hostPorts.map(String).join('|') } : {}),
      ...(hostPortFile ? { WCU_HOST_PORT_FILE: hostPortFile } : {}),
      ...(userTabsFile ? { WCU_USER_TABS_FILE: userTabsFile } : {}),
      ...(process.env.WCU_TEST_CASE_DIR ? { WCU_TEST_CASE_DIR: process.env.WCU_TEST_CASE_DIR } : {}),
      ...(process.env.WCU_DATA_DIR ? { WCU_DATA_DIR: process.env.WCU_DATA_DIR } : {}),
      WCU_LOCALE: runtime.getLocale?.() ?? runtime.locale ?? systemLocale(),
      ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}),
    };
  };

  const buildTraceScope = (name, args, context = {}) => {
    const secret = getSecret();
    const sessionId = typeof context.sessionId === 'string' && context.sessionId
      ? context.sessionId
      : (typeof context.connectionId === 'string' ? context.connectionId : '');
    if (!sessionId || !secret) return undefined;
    const turn = Number.isInteger(context.turn) && context.turn >= 1 ? context.turn : undefined;
    const isRecentRead = short(name) === 'batch' && args?.experience?.operation === 'recent';
    const recentGrant = isRecentRead && turn !== undefined
      ? runtime.learningIntentFor?.(sessionId, turn, context)
      : null;
    const recentAllowed = Boolean(turn !== undefined && recentGrant && Number.isInteger(recentGrant.expiresAt) && recentGrant.expiresAt > getNow());
    return {
      sessionId,
      ...(turn !== undefined ? { turn } : {}),
      ...(recentAllowed ? { recentAllowed: true, recentExp: recentGrant.expiresAt } : {}),
      sig: signTraceScope(sessionId, turn, secret, {
        recentAllowed,
        ...(recentAllowed ? { recentExp: recentGrant.expiresAt } : {}),
      }),
    };
  };

  const evaluate = (name, rawArgs, context = {}) => {
    const args = parseArguments(rawArgs);
    const currentEnv = buildEnv(context.env);
    const currentPolicy = context.policy ?? getPolicy();
    if (Object.hasOwn(args, '_wcuApproval') || Object.hasOwn(args, '_wcuSessionTools') || Object.hasOwn(args, '_wcuTraceScope')) {
      return {
        decision: verdict('deny', 'WCU_POLICY_DENIED: approval credentials cannot be supplied by a tool caller.'),
        reqs: null,
        isWorkflowGate: false,
        env: currentEnv,
        policy: currentPolicy,
        sessionState: null,
      };
    }
    const sessionState = context.sessionState ?? runtime.sessionToolsFor?.(context);
    const sessionDenial = checkSessionToolAccess(name, args, sessionState, currentEnv);
    if (sessionDenial) {
      return { decision: verdict('deny', sessionDenial), reqs: null, isWorkflowGate: false, env: currentEnv, policy: currentPolicy, sessionState };
    }
    if (runtime.browserSignInPending?.() && isBrowserSignInGatedCall(name, args, currentEnv)) {
      return {
        decision: verdict('deny', 'WCU_BROWSER_SIGNIN_APPLYING: updated browser sign-in isolation settings are still being applied; wait a moment and try again.'),
        reqs: null,
        isWorkflowGate: false,
        env: currentEnv,
        policy: currentPolicy,
        sessionState,
      };
    }
    if (runtime.desktopRoutePending?.()) {
      return {
        decision: verdict('deny', 'WCU_DESKTOP_SWITCHING: wait for the chosen desktop to connect before running Computer Use again.'),
        reqs: null,
        isWorkflowGate: false,
        env: currentEnv,
        policy: currentPolicy,
        sessionState,
      };
    }
    const prepared = prepareApprovalCheck(name, args, currentEnv, currentEnv.WCU_LOCALE, undefined, {
      ...(context.fsOptions ?? {}),
      policy: currentPolicy,
    });
    return { ...prepared, env: currentEnv, policy: currentPolicy, sessionState };
  };

  const authorize = async (name, rawArgs, context = {}) => {
    const args = parseArguments(rawArgs);
    const evaluated = evaluate(name, args, context);
    const { decision, reqs, isWorkflowGate, env: currentEnv, policy: currentPolicy, sessionState } = evaluated;
    const scopedTools = sessionState && (sessionState.computerUse === false || sessionState.browser === false)
      ? { computerUse: sessionState.computerUse !== false, browser: sessionState.browser !== false }
      : undefined;
    const traceScope = buildTraceScope(name, args, context);

    if (decision.kind === 'deny') {
      return { allowed: false, decision, reqs, isWorkflowGate, env: currentEnv, policy: currentPolicy };
    }
    if (decision.kind === 'allow') {
      return { allowed: true, decision, reqs, isWorkflowGate, env: currentEnv, policy: currentPolicy, sessionTools: scopedTools, traceScope };
    }

    const policyCfg = normalizePolicyConfig(currentPolicy, currentEnv);
    const snapshot = {
      args: stable(args),
      uploads: stable(reqs.uploadEntries),
      workflows: stable(reqs.workflowRunEntries),
      workflowActions: stable(reqs.workflowActionEntries),
      guardedActions: stable([...(reqs.guardedActions ?? [])].sort()),
    };
    const skipPrompt = !isWorkflowGate && (
      policyCfg.approvalMode === 'full-access' ||
      Boolean(runtime.fullAccessSkipsApproval?.(context))
    );

    if (!skipPrompt) {
      if (typeof runtime.requestApproval !== 'function') {
        return { allowed: false, decision, reqs, isWorkflowGate, env: currentEnv, policy: currentPolicy };
      }
      const approvalRes = await runtime.requestApproval({
        name,
        args,
        decision,
        reqs,
        isWorkflowGate,
        context,
        signal: context.signal,
      });
      const approved = approvalRes === true || approvalRes === 'allow' || approvalRes?.approved === true || approvalRes?.kind === 'allow';
      const cancelled = Boolean(context.signal?.aborted || approvalRes === 'cancel' || approvalRes?.cancelled === true);
      if (!approved) {
        if (!cancelled && approvalRes?.allowBrowserNativeConnectConsent === true && short(name) === 'set_value' && isConnectId(args.elementId)) {
          return {
            allowed: true,
            decision,
            reqs,
            isWorkflowGate,
            env: currentEnv,
            policy: currentPolicy,
            allowBrowserNativeConnectConsent: true,
            sessionTools: scopedTools,
            traceScope,
          };
        }
        return {
          allowed: false,
          cancelled,
          decision: cancelled ? verdict('deny', 'COMPUTER_USE_CANCELLED: approval was cancelled.') : decision,
          reqs,
          isWorkflowGate,
          env: currentEnv,
          policy: currentPolicy,
        };
      }
    }

    // Re-verify live state and target identity after approval (TOCTOU guard).
    const liveArgs = parseArguments(typeof context.getLiveArgs === 'function' ? context.getLiveArgs() : rawArgs);
    const liveEnv = buildEnv(context.env);
    const livePolicy = context.policy ?? getPolicy();
    if (runtime.browserSignInPending?.() && isBrowserSignInGatedCall(name, liveArgs, liveEnv)) {
      throw Error('WCU_BROWSER_SIGNIN_APPLYING: updated browser sign-in isolation settings are still being applied; wait a moment and try again.');
    }
    if (runtime.desktopRoutePending?.()) {
      throw Error('WCU_DESKTOP_SWITCHING: wait for the chosen desktop to connect before running Computer Use again.');
    }
    const liveState = context.sessionState ?? runtime.sessionToolsFor?.(context);
    if (liveState) {
      const liveDenial = checkSessionToolAccess(name, liveArgs, liveState, liveEnv);
      if (liveDenial) throw Error(liveDenial);
    }
    if (stable(liveArgs) !== snapshot.args) {
      throw Error('WCU_APPROVAL_REQUIRED: arguments changed after the approval request.');
    }
    const liveReqs = collectApprovalRequirements(name, liveArgs, liveEnv, {
      ...(context.fsOptions ?? {}),
      policy: livePolicy,
    });
    if (stable(liveReqs.uploadEntries) !== snapshot.uploads) {
      throw Error('WCU_APPROVAL_REQUIRED: upload target changed after the approval request.');
    }
    if (stable(liveReqs.workflowRunEntries) !== snapshot.workflows) {
      throw Error('WCU_APPROVAL_REQUIRED: workflow definition changed after the approval request.');
    }
    if (stable(liveReqs.workflowActionEntries) !== snapshot.workflowActions) {
      throw Error('WCU_APPROVAL_REQUIRED: workflow action target changed after the approval request.');
    }
    if (stable([...(liveReqs.guardedActions ?? [])].sort()) !== snapshot.guardedActions) {
      throw Error('WCU_APPROVAL_REQUIRED: policy requirements changed after the approval request.');
    }

    const secret = getSecret();
    const grantScope = normalizeGrantScope(context.scope);
    const grant = secret
      ? mintGrant(name, liveArgs, secret, getNow(), {
          env: liveEnv,
          policy: livePolicy,
          reqs: liveReqs,
          scope: grantScope,
          ttlMs: context.grantTtlMs,
        })
      : undefined;
    const liveScopedTools = liveState
      ? (liveState.computerUse === false || liveState.browser === false
        ? { computerUse: liveState.computerUse !== false, browser: liveState.browser !== false }
        : undefined)
      : scopedTools;
    return {
      allowed: true,
      decision,
      reqs: liveReqs,
      isWorkflowGate,
      env: liveEnv,
      policy: livePolicy,
      grant,
      scope: grantScope,
      sessionTools: liveScopedTools,
      traceScope,
    };
  };

  const verifyAndConsumeGrant = async (token, name, rawArgs, context = {}) => {
    const args = parseArguments(rawArgs);
    const currentEnv = buildEnv(context.env);
    const currentPolicy = context.policy ?? getPolicy();
    const secret = getSecret();
    const ledgerFile = context.approvalLedger ?? getLedger();
    const scope = normalizeGrantScope(context.scope);
    return claimGrantTicketAsync(token, name, args, secret, usedGrants, getNow(), ledgerFile, {
      ...(context.fsOptions ?? {}),
      env: currentEnv,
      policy: currentPolicy,
      scope,
      signal: context.signal,
      lockTimeoutMs: context.lockTimeoutMs,
      probeOwner: context.probeOwner,
    });
  };

  return {
    buildEnv,
    evaluate,
    authorize,
    verifyAndConsumeGrant,
    usedGrants,
  };
}

// Adapter for clients with separate pre-execution and execution events.
export function installHostPolicy(ctx, runtime) {
  const gated = new WeakMap();
  const sessionScoped = new WeakMap();
  const gate = createPolicyGate(runtime);
  const disposePreExecute = ctx.on('tools/pre-execute', async (exec, next) => {
    if (!isWincuTool(exec.name)) return next();
    const args = parseArguments(exec.arguments);
    const sessionState = runtime.sessionToolsFor?.(exec.agent);
    const evaluated = gate.evaluate(exec.name, args, { sessionState });
    const decision = evaluated.decision;
    if (decision.kind === 'ask') {
      gated.set(exec, {
        args: stable(args),
        uploads: stable(evaluated.reqs.uploadEntries),
        workflows: stable(evaluated.reqs.workflowRunEntries),
        workflowActions: stable(evaluated.reqs.workflowActionEntries),
        guardedActions: stable([...(evaluated.reqs.guardedActions ?? [])].sort()),
      });
    }
    if (decision.kind === 'deny') return decision;
    if (sessionState && (sessionState.computerUse === false || sessionState.browser === false)) {
      sessionScoped.set(exec, {
        computerUse: sessionState.computerUse !== false,
        browser: sessionState.browser !== false,
      });
    }
    const downstream = await next();
    if (decision.kind !== 'ask' || downstream.kind !== 'allow') return downstream;
    // The grant is still minted in tools/execute, bound to these arguments.
    return decision;
  }, {global: true});
  ctx.on('tools/execute', async (exec, next) => {
    if (!isWincuTool(exec?.name)) return next();
    const isGated = gated.has(exec);
    const initialScope = sessionScoped.get(exec);
    if (initialScope) sessionScoped.delete(exec);
    const liveState = runtime.sessionToolsFor?.(exec.agent);
    const pendingSignIn = Boolean(runtime.browserSignInPending?.());
    const agentSessionId = typeof (exec.agent?.session?.id ?? exec.agent?.id) === 'string' ? (exec.agent?.session?.id ?? exec.agent?.id) : '';
    const agentTurn = exec.agent?.phase?.kind === 'running' && Number.isInteger(exec.agent.phase.turn) && exec.agent.phase.turn >= 1 ? exec.agent.phase.turn : undefined;
    const rawArgsForScope = parseArguments(exec.arguments);
    const isRecentRead = short(exec.name) === 'batch' && rawArgsForScope?.experience?.operation === 'recent';
    const recentGrant = isRecentRead && agentSessionId && Number.isInteger(agentTurn) && agentTurn >= 1 && runtime.approvalSecret
      ? runtime.learningIntentFor?.(agentSessionId, agentTurn)
      : null;
    const recentAllowed = Boolean(Number.isInteger(agentTurn) && agentTurn >= 1 && recentGrant && Number.isInteger(recentGrant.expiresAt) && recentGrant.expiresAt > Date.now());
    const traceScope = agentSessionId && runtime.approvalSecret
      ? {
          sessionId: agentSessionId,
          ...(agentTurn !== undefined ? { turn: agentTurn } : {}),
          ...(recentAllowed ? { recentAllowed: true, recentExp: recentGrant.expiresAt } : {}),
          sig: signTraceScope(agentSessionId, agentTurn, runtime.approvalSecret, {
            recentAllowed,
            ...(recentAllowed ? { recentExp: recentGrant.expiresAt } : {})
          })
        }
      : undefined;
    if (!isGated && !initialScope && !liveState && !pendingSignIn && !traceScope) return next();
    const previous = exec.arguments;
    const args = parseArguments(previous);
    const currentEnv = gate.buildEnv();
    if (pendingSignIn && isBrowserSignInGatedCall(exec.name, args, currentEnv)) {
      throw Error('WCU_BROWSER_SIGNIN_APPLYING: updated browser sign-in isolation settings are still being applied; wait a moment and try again.');
    }
    if (!isGated && !initialScope && !liveState && !traceScope) return next();
    let liveReqs;
    if (isGated) {
      const approved = gated.get(exec);
      gated.delete(exec);
      if (stable(args) !== approved.args) throw Error('WCU_APPROVAL_REQUIRED: arguments changed after the approval request.');
      liveReqs = collectApprovalRequirements(exec.name, args, currentEnv);
      if (stable(liveReqs.uploadEntries) !== approved.uploads) throw Error('WCU_APPROVAL_REQUIRED: upload target changed after the approval request.');
      if (stable(liveReqs.workflowRunEntries) !== approved.workflows) throw Error('WCU_APPROVAL_REQUIRED: workflow definition changed after the approval request.');
      if (stable(liveReqs.workflowActionEntries) !== approved.workflowActions) throw Error('WCU_APPROVAL_REQUIRED: workflow action target changed after the approval request.');
      if (stable([...(liveReqs.guardedActions ?? [])].sort()) !== approved.guardedActions) throw Error('WCU_APPROVAL_REQUIRED: policy requirements changed after the approval request.');
    }
    if (liveState) {
      const liveDenial = checkSessionToolAccess(exec.name, args, liveState, currentEnv);
      if (liveDenial) throw Error(liveDenial);
    }
    const scopedTools = liveState
      ? (liveState.computerUse === false || liveState.browser === false
        ? { computerUse: liveState.computerUse !== false, browser: liveState.browser !== false }
        : undefined)
      : (initialScope && (initialScope.computerUse === false || initialScope.browser === false)
        ? initialScope
        : undefined);
    if (!isGated && !scopedTools && !traceScope) return next();
    const nextArgs = { ...args };
    if (isGated) nextArgs._wcuApproval = mintGrant(exec.name, args, runtime.approvalSecret, Date.now(), { env: currentEnv, reqs: liveReqs });
    if (scopedTools) nextArgs._wcuSessionTools = scopedTools;
    if (traceScope) nextArgs._wcuTraceScope = traceScope;
    exec.arguments = nextArgs;
    try { return await next(); } finally { exec.arguments = previous; }
  }, {global: true});
  return {disposePreExecute};
}
