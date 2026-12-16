// Same-user local control channel, instance registry, host-port registry, and
// trusted CLI pre-authorization store.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer } from 'node:net';
import { Duplex } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { verifiedWindowsHelper } from './native-helpers.mjs';
import { DEFAULT_CONFIG } from './settings-schema.mjs';
import { backendEnv, isWsl, windowsPath } from './data-paths.mjs';
import { currentPidNamespace } from './browser-wsl.mjs';

export const CONTROL_PROTOCOL_VERSION = 1;
export const DEFAULT_PREAUTH_TTL_MS = 60000;
export const MAX_PREAUTH_TTL_MS = 15 * 60 * 1000;
const CONTROL_FRAME_BYTES = 256 * 1024;
const CONTROL_ID = /^[A-Za-z0-9._-]{1,120}$/;

function controlError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

export function createRecentDiagnostics() {
  const calls = [];
  return {
    recordCall({ name, result, error, context }) {
      if (typeof name !== 'string' || !/^windows_computer_use_[a-z_]{1,40}$/.test(name)) return;
      const failed = Boolean(error || result?.isError);
      const raw = context.takeoverError ?? error?.message ?? (failed ? result?.content?.[0]?.text : '');
      const errorCode = raw ? /^(?:[A-Za-z ]+?: )?((?:COMPUTER_USE|WCU|TOOL|INVALID|PLAN)_[A-Z0-9_]{1,64})(?:\b|:)/.exec(raw)?.[1] : undefined;
      const outcome = !failed ? 'ok' : /STOPPED/.test(errorCode) ? 'stopped' : /CANCELLED/.test(errorCode) ? 'cancelled'
        : /TIMEOUT|DEADLINE/.test(errorCode) ? 'timeout' : 'error';
      calls.push({ tool: name, completedAt: Date.now(), durationMs: Math.max(0, performance.now() - context.startedMonoMs),
        outcome, ...(errorCode ? { errorCode } : {}) });
      if (calls.length > 30) calls.shift();
    },
    recent: () => ({ calls: calls.map(item => ({ ...item })), logs: [] }),
  };
}

export function currentUserKey(env = process.env, platform = process.platform) {
  let name = '';
  try {
    name = os.userInfo().username || '';
  } catch {
    name = '';
  }
  if (!name) name = env.USERNAME || env.USER || 'unknown';
  const domain = platform === 'win32' ? (env.USERDOMAIN || '') : '';
  const combined = domain ? `${domain}\\${name}` : name;
  return platform === 'win32' ? combined.toLowerCase() : combined;
}

export function userIdentityHash(env = process.env, platform = process.platform) {
  return createHash('sha256').update(currentUserKey(env, platform)).digest('hex').slice(0, 16);
}

export async function resolveControlTransport({ env = process.env, identity, powershell } = {}) {
  const { resolveBrokerIdentity, listenWindowsEndpoint, connectWindowsControl, probeWindowsProcess,
    posixProcess } = await import('./broker-client.mjs');
  identity ??= await resolveBrokerIdentity({ env, powershell });
  if (identity.platform !== 'win32') {
    return { identity, processIdentity: posixProcess(), probeProcess: ({ pid }) => posixProcess(pid) };
  }
  return {
    identity, listenWindowsEndpoint,
    probeProcess: descriptor => probeWindowsProcess({ ...descriptor, env }),
    connectControl({ instanceId, endpoint }) {
      const v1Prefix = `\\\\.\\pipe\\wcu-control-v1-${identity.identityKey}-`;
      if (!instanceId && endpoint?.startsWith(v1Prefix)) {
        instanceId = endpoint.slice(v1Prefix.length);
        if (!CONTROL_ID.test(instanceId)) throw new Error('WCU_CONTROL_CONNECT_FAILED: invalid Windows control instance');
      }
      const expected = `\\\\.\\pipe\\wcu-control-v1-${identity.identityKey}-${instanceId}`;
      const legacyName = /^\\\\\.\\pipe\\(wcu-control-[a-f0-9]{16}-[A-Za-z0-9._-]{1,128})$/.exec(endpoint)?.[1];
      if (endpoint !== expected && !legacyName) throw new Error('WCU_CONTROL_CONNECT_FAILED: invalid Windows control endpoint');
      const child = connectWindowsControl({ instanceId, legacyName, identity, env, powershell });
      const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
      child.on('error', error => stream.destroy(error));
      stream.on('close', () => { if (child.exitCode === null) child.kill(); });
      return stream;
    },
  };
}

export function controlPipePath(instanceId, { controlRoot, env = process.env, platform = process.platform } = {}) {
  const safeId = String(instanceId).replace(/[^A-Za-z0-9._-]/g, '_');
  if (platform === 'win32') {
    return `\\\\.\\pipe\\wcu-control-${userIdentityHash(env, platform)}-${safeId}`;
  }
  return path.join(controlRoot, `control-${safeId}.sock`);
}

const runFile = promisify(execFile);
async function secureInstancesDirectory(directory) {
  const wsl = isWsl(process.env);
  const windowsDirectory = wsl ? windowsPath(directory, { wsl: true }) : directory;
  if (process.platform !== 'win32' && !(wsl && /^[a-z]:[\\/]/i.test(windowsDirectory))) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid control instances directory');
    if (info.uid !== process.getuid()) throw new Error('The control instances directory belongs to a different user');
    chmodSync(directory, 0o700);
    return;
  }
  // Elevated Windows tokens can default to a group owner. Create the leaf
  // with the user's SID and a protected ACL in the same operation. Never
  // take ownership of a directory provisioned by another account.
  mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
  const script = `
    $ErrorActionPreference = 'Stop'
    $dir = $env:WCU_INSTANCES_ACL_PATH
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $expected = [Security.AccessControl.DirectorySecurity]::new()
    $expected.SetOwner($sid)
    $expected.SetAccessRuleProtection($true, $false)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $expected.AddAccessRule($rule)
    $item = [IO.DirectoryInfo]::new($dir)
    $core = $PSVersionTable.PSEdition -eq 'Core'
    if (!$item.Exists) {
      if ($core) { [IO.FileSystemAclExtensions]::Create($item, $expected) }
      else { $item.Create($expected) }
    }
    $item.Refresh()
    if (!$item.Exists -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid control instances directory' }
    function Read-InstancesAcl {
      if ($core) { return [IO.FileSystemAclExtensions]::GetAccessControl($item) }
      return $item.GetAccessControl()
    }
    $acl = Read-InstancesAcl
    if (!$sid.Equals($acl.GetOwner([Security.Principal.SecurityIdentifier]))) { throw 'The control instances directory belongs to a different user' }
    if (!$acl.AreAccessRulesProtected -or $acl.GetSecurityDescriptorSddlForm('Access') -ne $expected.GetSecurityDescriptorSddlForm('Access')) {
      if ($core) { [IO.FileSystemAclExtensions]::SetAccessControl($item, $expected) }
      else { $item.SetAccessControl($expected) }
      $acl = Read-InstancesAcl
    }
    if (!$acl.AreAccessRulesProtected -or !$sid.Equals($acl.GetOwner([Security.Principal.SecurityIdentifier])) -or
        $acl.GetSecurityDescriptorSddlForm('Access') -ne $expected.GetSecurityDescriptorSddlForm('Access')) { throw 'The control directory ACL is not private' }
  `;
  const native = !wsl && process.env.WCU_DISABLE_PRECOMPILED !== '1' && verifiedWindowsHelper('ipc');
  const executable = wsl ? process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe'
    : path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await runFile(native || executable, native ? ['-Action', 'secure-instances'] :
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      env: backendEnv({ ...process.env, WCU_INSTANCES_ACL_PATH: windowsDirectory }, ['WCU_INSTANCES_ACL_PATH']),
      windowsHide: true, timeout: native ? 10000 : 15000,
    });
}

function atomicWritePrivate(filePath, content) {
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

function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function stableStringify(value) {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]]))
      : item,
  );
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'ESRCH' ? false : undefined;
  }
}

function probePipeAlive(pipePath, timeoutMs = 250) {
  return new Promise(resolve => {
    const socket = connect(pipePath);
    const finish = alive => {
      socket.destroy();
      resolve(alive);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', error => finish(!['ENOENT', 'ECONNREFUSED', 'EPIPE'].includes(error?.code)));
    socket.setTimeout(timeoutMs, () => finish(false));
  });
}

// ============================================================================
// Host Port Registry (C-167): feeds WCU_HOST_PORT_FILE consumed by policy.mjs
// ============================================================================

export function createHostPortRegistry({
  hostPortFile,
  extraPorts = [],
  controlDirManager = null,
  fileName = 'host-ports.json',
} = {}) {
  const entries = new Map(); // port string -> label
  const shard = hostPortFile && path.join(hostPortFile + '.d', `${process.pid}-${randomBytes(8).toString('hex')}.json`);
  if (shard) {
    mkdirSync(path.dirname(hostPortFile), { recursive: true });
    try { writeFileSync(hostPortFile, '{"ports":[],"pending":false}', { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  let pending = false;

  for (const port of extraPorts) {
    const p = String(port ?? '').trim();
    if (/^\d{1,5}$/.test(p)) entries.set(p, 'static');
  }

  function snapshot() {
    return {
      ports: [...entries.keys()].sort((a, b) => Number(a) - Number(b)),
      pending,
      updatedAt: Date.now(),
    };
  }

  function flush() {
    const data = snapshot();
    if (controlDirManager) {
      controlDirManager.writeFile(fileName, data);
    } else if (shard) {
      if (data.ports.length || data.pending) atomicWritePrivate(shard, JSON.stringify({ ...data, pidNs: currentPidNamespace() }) + '\n');
      else { try { unlinkSync(shard); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
    }
    return data;
  }

  function registerPort(port, label = 'local') {
    const p = String(port ?? '').trim();
    if (!/^\d{1,5}$/.test(p) || Number(p) < 1 || Number(p) > 65535) {
      throw new Error(`Invalid loopback port: ${port}`);
    }
    entries.set(p, label);
    return flush();
  }

  function unregisterPort(port) {
    const p = String(port ?? '').trim();
    entries.delete(p);
    return flush();
  }

  function setPending(value) {
    pending = Boolean(value);
    return flush();
  }

  // Write initial state immediately so policy.mjs can read a valid file.
  if (controlDirManager || hostPortFile) flush();

  return {
    registerPort,
    unregisterPort,
    setPending,
    flush,
    getPorts: () => [...entries.keys()],
    getState: snapshot,
    filePath: controlDirManager ? controlDirManager.filePath(fileName) : hostPortFile,
    close() {
      pending = false;
      entries.clear();
      return flush();
    },
  };
}

// ============================================================================
// Trusted CLI Pre-Authorization Store
// ============================================================================

export function createPreAuthStore({
  defaultTtlMs = DEFAULT_PREAUTH_TTL_MS,
  maxEntries = 128,
  now = Date.now,
} = {}) {
  const records = new Map(); // id -> record

  function prune() {
    const current = now();
    for (const [id, rec] of records.entries()) {
      if (rec.expiresAt <= current) records.delete(id);
    }
  }

  function submit({
    tool,
    args = {},
    principal = 'local-user',
    sessionId = '',
    browserSession = 'default',
    targetFingerprint = '',
    stopGeneration = null,
    ttlMs = defaultTtlMs,
    source = 'control-channel',
  } = {}) {
    prune();
    if (typeof tool !== 'string' || !tool.trim()) {
      throw new Error('Pre-authorization requires a tool name');
    }
    const clampedTtl = Math.max(1000, Math.min(MAX_PREAUTH_TTL_MS, Number(ttlMs) || defaultTtlMs));
    const current = now();
    const id = randomUUID();
    const record = {
      id,
      tool: tool.trim().replace(/^windows_computer_use_/, ''),
      canonicalArgs: stableStringify(args ?? {}),
      principal: String(principal || 'local-user'),
      sessionId: String(sessionId || ''),
      browserSession: String(browserSession || 'default'),
      targetFingerprint: String(targetFingerprint || ''),
      stopGeneration: Number.isInteger(stopGeneration) ? stopGeneration : null,
      createdAt: current,
      expiresAt: current + clampedTtl,
      source,
    };
    while (records.size >= maxEntries) {
      records.delete(records.keys().next().value);
    }
    records.set(id, record);
    return {
      id: record.id,
      tool: record.tool,
      sessionId: record.sessionId,
      browserSession: record.browserSession,
      expiresAt: record.expiresAt,
      stopGeneration: record.stopGeneration,
    };
  }

  function consume({
    tool,
    args = {},
    principal = 'local-user',
    sessionId = '',
    browserSession = 'default',
    targetFingerprint = '',
    stopGeneration = null,
  } = {}) {
    prune();
    const normalizedTool = String(tool ?? '').trim().replace(/^windows_computer_use_/, '');
    const canonicalArgs = stableStringify(args ?? {});
    const reqPrincipal = String(principal || 'local-user');
    const reqSession = String(sessionId || '');
    const reqBrowserSession = String(browserSession || 'default');
    const reqTarget = String(targetFingerprint || '');

    for (const [id, rec] of records.entries()) {
      if (rec.tool !== normalizedTool) continue;
      if (rec.canonicalArgs !== canonicalArgs) continue;
      if (rec.principal !== reqPrincipal) continue;
      if (rec.sessionId && rec.sessionId !== reqSession) continue;
      if (rec.browserSession !== reqBrowserSession) continue;
      if (rec.targetFingerprint !== reqTarget) continue;
      if (rec.stopGeneration !== null && rec.stopGeneration !== stopGeneration) continue;
      records.delete(id);
      return rec;
    }
    return null;
  }

  function clearForStopGeneration(newGeneration) {
    for (const [id, rec] of records.entries()) {
      if (rec.stopGeneration !== null && rec.stopGeneration < newGeneration) {
        records.delete(id);
      }
    }
  }

  function list() {
    prune();
    return [...records.values()].map(rec => ({
      id: rec.id,
      tool: rec.tool,
      sessionId: rec.sessionId,
      browserSession: rec.browserSession,
      expiresAt: rec.expiresAt,
      stopGeneration: rec.stopGeneration,
    }));
  }

  return { submit, consume, clearForStopGeneration, list, prune };
}

// ============================================================================
// Instance Registry Discovery & Target Selection
// ============================================================================

export async function listControlInstances({
  controlRoot,
  pruneDead = true,
  probeTimeoutMs = 250,
  env = process.env,
  identity,
  probeProcess,
} = {}) {
  const instancesDir = path.join(controlRoot, 'instances');
  if (!existsSync(instancesDir)) return [];
  await secureInstancesDirectory(instancesDir);
  // The CLI resolves its data root to a long Windows path. Registrations
  // made with an 8.3 TEMP path or alternate casing must use the same root.
  // Resolve only the directory verified above, never a path from a descriptor.
  const tokenDir = process.platform === 'win32' ? realpathSync.native(instancesDir) : instancesDir;
  const expectedUser = userIdentityHash(env);
  const live = [];
  let names = [];
  try { names = readdirSync(instancesDir); } catch { return []; }
  let transport;

  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const descPath = path.join(instancesDir, name);
    let raw, desc;
    try {
      raw = readFileSync(descPath, 'utf8');
      desc = JSON.parse(raw);
    } catch {
      continue;
    }
    const id = desc?.instanceId;
    if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,120}$/.test(id) || name !== id + '.json') continue;
    const pipePath = controlPipePath(id, { controlRoot, env });
    const tokenFile = path.join(tokenDir, id + '.token');
    if (desc.v === 1) {
      if (!identity) {
        transport ??= resolveControlTransport({ env }).catch(() => null);
        const resolved = await transport;
        if (resolved) ({ identity, probeProcess } = resolved);
      }
      if (!identity || desc.identityKey !== identity.identityKey || !desc.pidNs || !desc.processStarted ||
          typeof desc.processStarted !== 'string' || !Number.isSafeInteger(desc.pid) || desc.pid <= 0) continue;
      const endpoint = identity.platform === 'win32'
        ? `\\\\.\\pipe\\wcu-control-v1-${identity.identityKey}-${id}` : pipePath;
      if (desc.endpoint !== endpoint) continue;
      let probe;
      try { probe = await probeProcess?.(desc); }
      catch { /* an unavailable probe cannot authorize cleanup */ }
      const dead = probe?.state === 'dead' ||
        (probe?.state === 'alive' && probe.pidNs === desc.pidNs && probe.processStarted !== undefined &&
          probe.processStarted !== desc.processStarted);
      if (dead && probe.pidNs === desc.pidNs) {
        if (pruneDead) removeInstanceIfUnchanged(descPath, tokenFile, raw);
      } else {
        live.push({ ...desc, pipePath: endpoint, tokenFile, userHash: desc.userHash ?? expectedUser });
      }
      continue;
    }
    if (desc.v !== undefined) continue;
    if (desc.userHash && desc.userHash !== expectedUser) continue;
    const pidOk = isPidAlive(Number(desc.pid));
    const pipeOk = pidOk !== false && desc.userHash === expectedUser && desc.pipePath === pipePath &&
      desc.tokenFile === tokenFile && await probePipeAlive(pipePath, probeTimeoutMs);
    if (!pipeOk) {
      if (pruneDead && pidOk === false && !isWsl(env)) removeInstanceIfUnchanged(descPath, tokenFile, raw);
      continue;
    }
    live.push(desc);
  }
  live.sort((a, b) => Number(a.startedAt ?? 0) - Number(b.startedAt ?? 0));
  return live;
}

function removeInstanceIfUnchanged(descFile, tokenFile, raw) {
  try {
    if (readFileSync(descFile, 'utf8') !== raw) return;
    unlinkSync(descFile);
    unlinkSync(tokenFile);
  } catch { /* another reader or the owning process may have closed it */ }
}

export async function resolveTargetInstance({
  controlRoot,
  instanceId = null,
  pruneDead = true,
  env = process.env,
  identity,
  probeProcess,
} = {}) {
  const instances = await listControlInstances({ controlRoot, pruneDead, env, identity, probeProcess });
  if (instanceId) {
    const match = instances.find(item => item.instanceId === instanceId);
    if (!match) {
      const err = new Error(`WCU_INSTANCE_NOT_FOUND: control instance "${instanceId}" is not running`);
      err.code = 'WCU_INSTANCE_NOT_FOUND';
      err.instances = instances.map(i => i.instanceId);
      throw err;
    }
    return match;
  }
  if (instances.length === 0) {
    const err = new Error('WCU_INSTANCE_NOT_FOUND: no running computer-use-mcp instance found');
    err.code = 'WCU_INSTANCE_NOT_FOUND';
    err.instances = [];
    throw err;
  }
  if (instances.length > 1) {
    const ids = instances.map(i => i.instanceId);
    const err = new Error(`WCU_INSTANCE_AMBIGUOUS: multiple instances running (${ids.join(', ')}); specify --instance <id>`);
    err.code = 'WCU_INSTANCE_AMBIGUOUS';
    err.instances = ids;
    throw err;
  }
  return instances[0];
}

// ============================================================================
// Same-User Control Channel Server & Client
// ============================================================================

export async function createControlChannelServer({
  controlRoot,
  instanceId = `wcu-${process.pid}-${randomBytes(4).toString('hex')}`,
  version = '0.1.0',
  workMode = 'quiet',
  getConfig = () => DEFAULT_CONFIG,
  onToolsChanged = () => {},
  onSessionGet = null,
  onSessionSet = null,
  onSessionBegin = null,
  onSessionEnd = null,
  onResume = null,
  onStop = null,
  onApprove = null,
  onOverlayPreview = null,
  onConfigReload = null,
  onHealth = null,
  onHttpRevoke = null,
  onHttpStop = null,
  onDiagnosticsRecent = null,
  onDiagnosticsBroker = null,
  preAuthStore = createPreAuthStore(),
  env = process.env,
  platform = process.platform,
  identity,
  processIdentity,
  listenWindowsEndpoint,
} = {}) {
  if (!controlRoot) throw new Error('controlRoot is required');
  if (listenWindowsEndpoint && (identity?.platform !== 'win32' || !/^[a-f0-9]{32}$/.test(identity.identityKey))) {
    throw controlError('WCU_IPC_UNAVAILABLE', 'Windows control requires an authenticated identity.');
  }
  const instancesDir = path.join(controlRoot, 'instances');
  if (typeof instanceId !== 'string' || !CONTROL_ID.test(instanceId)) throw new Error('Invalid control instance ID');
  await secureInstancesDirectory(instancesDir);

  const userHash = userIdentityHash(env, platform);
  const token = randomBytes(32).toString('hex');
  let pipePath = controlPipePath(instanceId, { controlRoot, env, platform });
  const descFile = path.join(instancesDir, `${instanceId}.json`);
  const tokenDir = process.platform === 'win32' ? realpathSync.native(instancesDir) : instancesDir;
  const tokenFile = path.join(tokenDir, instanceId + '.token');

  // Default per-session state map (capped by global config ceiling) when caller
  // does not supply custom session handlers.
  const sessions = new Map();
  let currentStopState = { stopped: false, generation: 0, latched: false };

  function defaultSessionFor(sessionId = 'default') {
    const cfg = getConfig();
    const globalComputerUse = cfg?.computerUseEnabled !== false;
    const globalBrowser = cfg?.browser?.enabled !== false;
    const defaultOn = (cfg?.session?.defaultEnabled ?? 'on') !== 'off';
    const existing = sessions.get(sessionId);
    const desired = existing ?? {
      sessionId,
      computerUse: defaultOn,
      browser: defaultOn,
      turn: 0,
      turnActive: false,
      turnSource: null,
    };
    return {
      sessionId: desired.sessionId,
      computerUse: globalComputerUse && desired.computerUse,
      browser: globalBrowser && desired.browser,
      globalCeiling: { computerUse: globalComputerUse, browser: globalBrowser },
      cappedByGlobal: (desired.computerUse && !globalComputerUse) || (desired.browser && !globalBrowser),
      turn: desired.turn,
      turnActive: desired.turnActive,
      turnSource: desired.turnSource,
    };
  }

  async function dispatch(action, params = {}) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw controlError('INVALID_ARGUMENTS', 'Control parameters must be an object.');
    }
    const meta = {
      source: 'control-channel',
      instanceId,
      receivedAt: Date.now(),
    };

    if (action === 'ping') {
      return { pong: true, instanceId, pid: process.pid, version, protocolVersion: CONTROL_PROTOCOL_VERSION };
    }
    if (action === 'status' || action === 'health') {
      if (onHealth) return await onHealth(params, meta);
      return {
        instanceId,
        pid: process.pid,
        version,
        workMode,
        stop: { ...currentStopState },
        session: defaultSessionFor(params.sessionId || 'default'),
        preAuthCount: preAuthStore.list().length,
      };
    }
    if (action === 'session.status') {
      if (onSessionGet) return await onSessionGet(params, meta);
      return defaultSessionFor(params.sessionId || 'default');
    }
    if (action === 'session.set') {
      const cfg = getConfig();
      const globalComputerUse = cfg?.computerUseEnabled !== false;
      const globalBrowser = cfg?.browser?.enabled !== false;
      const sid = String(params.sessionId || 'default');
      const rawCu = params.computerUse !== undefined ? params.computerUse : params.desktop;
      const reqComputerUse = rawCu !== undefined ? Boolean(rawCu) : undefined;
      const reqBrowser = params.browser !== undefined ? Boolean(params.browser) : undefined;
      const effectiveComputerUse = reqComputerUse === undefined ? undefined : (globalComputerUse && reqComputerUse);
      const effectiveBrowser = reqBrowser === undefined ? undefined : (globalBrowser && reqBrowser);
      const cappedByGlobal = Boolean((reqComputerUse === true && !globalComputerUse) || (reqBrowser === true && !globalBrowser));

      if (onSessionSet) {
        const res = await onSessionSet(
          {
            sessionId: sid,
            computerUse: effectiveComputerUse,
            browser: effectiveBrowser,
            requested: { computerUse: reqComputerUse, browser: reqBrowser },
            cappedByGlobal,
            globalCeiling: { computerUse: globalComputerUse, browser: globalBrowser },
          },
          meta,
        );
        onToolsChanged({ sessionId: sid, state: res, source: 'control-channel' });
        return res;
      }

      const prev = sessions.get(sid) ?? {
        sessionId: sid,
        computerUse: (cfg?.session?.defaultEnabled ?? 'on') !== 'off',
        browser: (cfg?.session?.defaultEnabled ?? 'on') !== 'off',
        turn: 0,
        turnActive: false,
        turnSource: null,
      };
      if (effectiveComputerUse !== undefined) prev.computerUse = effectiveComputerUse;
      if (effectiveBrowser !== undefined) prev.browser = effectiveBrowser;
      sessions.set(sid, prev);
      const view = { ...defaultSessionFor(sid), cappedByGlobal };
      onToolsChanged({ sessionId: sid, state: view, source: 'control-channel' });
      return view;
    }
    if (action === 'session.begin') {
      const sid = String(params.sessionId || 'default');
      const { turn } = params;
      if (turn !== undefined && (!Number.isSafeInteger(turn) || turn < 1)) {
        throw controlError('INVALID_ARGUMENTS', 'Turn must be a positive safe integer.');
      }
      const payload = { sessionId: sid, turn, learningIntent: params.learningIntent === true, source: 'control-channel', at: meta.receivedAt };
      if (onSessionBegin) return await onSessionBegin(payload, meta);
      const prev = sessions.get(sid) ?? {
        sessionId: sid,
        computerUse: true,
        browser: true,
        turn: 0,
        turnActive: false,
        turnSource: null,
      };
      prev.turn = turn ?? (prev.turn + 1);
      prev.turnActive = true;
      prev.turnSource = 'control-channel';
      sessions.set(sid, prev);
      return { sessionId: sid, turn: prev.turn, turnActive: true, source: 'control-channel' };
    }
    if (action === 'session.end') {
      const sid = String(params.sessionId || 'default');
      if (params.turn !== undefined && (!Number.isSafeInteger(params.turn) || params.turn < 1)) {
        throw controlError('INVALID_ARGUMENTS', 'Turn must be a positive safe integer.');
      }
      const payload = { sessionId: sid, turn: params.turn, reason: params.reason, source: 'control-channel', at: meta.receivedAt };
      if (onSessionEnd) return await onSessionEnd(payload, meta);
      const prev = sessions.get(sid);
      if (prev) {
        prev.turnActive = false;
        prev.turnSource = 'control-channel';
      }
      return { sessionId: sid, turn: prev?.turn ?? 0, turnActive: false, source: 'control-channel' };
    }
    if (action === 'resume') {
      const expectedGeneration = params.expectedGeneration !== undefined && params.expectedGeneration !== null
        ? Number(params.expectedGeneration)
        : undefined;
      const payload = {
        source: 'control-channel',
        expectedGeneration,
        reason: String(params.reason || 'cli-resume'),
      };
      if (onResume) return await onResume(payload, meta);
      if (expectedGeneration !== undefined && expectedGeneration !== currentStopState.generation) {
        const err = new Error(`WCU_STOP_GENERATION_MISMATCH: expected generation ${expectedGeneration}, current is ${currentStopState.generation}`);
        err.code = 'WCU_STOP_GENERATION_MISMATCH';
        throw err;
      }
      currentStopState = { ...currentStopState, stopped: false, latched: false };
      return { resumed: true, generation: currentStopState.generation, source: 'control-channel' };
    }
    if (action === 'stop') {
      const browserSession = params.browserSession ? String(params.browserSession) : null;
      const payload = {
        source: 'control-channel',
        scope: browserSession ? 'browserSession' : 'global',
        browserSession,
        reason: String(params.reason || 'cli-stop'),
      };
      if (onStop) return await onStop(payload, meta);
      if (!browserSession) {
        currentStopState = {
          stopped: true,
          generation: currentStopState.generation + 1,
          latched: Boolean(getConfig()?.policy?.stopLatchUntilResume),
        };
        preAuthStore.clearForStopGeneration(currentStopState.generation);
      }
      return {
        stopped: true,
        scope: payload.scope,
        browserSession,
        generation: currentStopState.generation,
        source: 'control-channel',
      };
    }
    if (action === 'approve') {
      if (onApprove) return await onApprove(params, meta);
      const record = preAuthStore.submit({
        ...params,
        stopGeneration: params.stopGeneration ?? currentStopState.generation,
        source: 'control-channel',
      });
      return { approved: true, preAuth: record };
    }
    if (action === 'overlay.preview') {
      if (onOverlayPreview) return await onOverlayPreview(params, meta);
      return { triggered: true, progress: Boolean(params.progress), source: 'control-channel' };
    }
    if (action === 'config.reload') {
      if (onConfigReload) return await onConfigReload(params, meta);
      return { reloaded: true, source: 'control-channel' };
    }
    if (action === 'http.revoke' && onHttpRevoke) {
      if (typeof params.clientId !== 'string' || !CONTROL_ID.test(params.clientId)) {
        throw controlError('INVALID_ARGUMENTS', 'Invalid HTTP client ID.');
      }
      const { closedSessions } = await onHttpRevoke({ clientId: params.clientId });
      if (!Number.isSafeInteger(closedSessions) || closedSessions < 0) {
        throw controlError('WCU_CONTROL_ERROR', 'Invalid revocation result.');
      }
      return { closedSessions };
    }
    if (action === 'http.stop' && onHttpStop) return await onHttpStop();
    if (action === 'diagnostics.recent') {
      const recent = await onDiagnosticsRecent?.();
      return { instanceId, calls: recent?.calls?.slice(-30) ?? [], logs: recent?.logs?.slice(-200) ?? [] };
    }
    if (action === 'diagnostics.broker' && onDiagnosticsBroker) return await onDiagnosticsBroker();

    const err = new Error(`WCU_CONTROL_UNKNOWN_ACTION: unsupported control action "${action}"`);
    err.code = 'WCU_CONTROL_UNKNOWN_ACTION';
    throw err;
  }

  const sockets = new Set();
  const server = !listenWindowsEndpoint && createServer(socket => {
    let buffer = '';
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        if (Buffer.byteLength(buffer.slice(0, idx + 1)) > CONTROL_FRAME_BYTES) {
          socket.end(JSON.stringify({ ok: false, code: 'WCU_CONTROL_PAYLOAD_TOO_LARGE', error: 'Request too large' }) + '\n');
          return;
        }
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); }
        catch {
          socket.write(JSON.stringify({ id: null, ok: false, code: 'WCU_CONTROL_BAD_JSON', error: 'Malformed JSON' }) + '\n');
          continue;
        }
        void handleMessage(message, response => socket.write(JSON.stringify(response) + '\n'));
      }
      if (Buffer.byteLength(buffer) >= CONTROL_FRAME_BYTES) {
        socket.end(JSON.stringify({ ok: false, code: 'WCU_CONTROL_PAYLOAD_TOO_LARGE', error: 'Request too large' }) + '\n');
      }
    });
    socket.on('error', () => {});
  });

  async function handleMessage(msg, send) {
    const id = typeof msg?.id === 'string' && msg.id.length <= 128 || Number.isFinite(msg?.id) ? msg.id : null;
    if (!constantTimeEquals(msg?.token, token) || !constantTimeEquals(msg?.userHash, userHash)) {
      send({
        id,
        ok: false,
        code: 'WCU_CONTROL_UNAUTHORIZED',
        error: 'WCU_CONTROL_UNAUTHORIZED: invalid same-user control token',
      });
      return;
    }
    try {
      const result = await dispatch(String(msg.action ?? ''), msg.params ?? {});
      const response = { id, ok: true, result };
      const frameSize = () => Buffer.byteLength(JSON.stringify(response)) + 1;
      let size = frameSize();
      if (msg.action === 'diagnostics.recent') {
        while (size > CONTROL_FRAME_BYTES && (result.logs.length || result.calls.length)) {
          const calls = result.calls;
          const logs = result.logs;
          const list = logs.length && (!calls.length || logs[0].loggedAt <= calls[0].completedAt) ? logs : calls;
          list.shift();
          size = frameSize();
        }
      }
      if (size > CONTROL_FRAME_BYTES) {
        throw controlError('WCU_CONTROL_PAYLOAD_TOO_LARGE', 'Response too large.');
      }
      send(response);
    } catch (error) {
      send({
        id,
        ok: false,
        code: error?.code || 'WCU_CONTROL_ERROR',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const bridge = listenWindowsEndpoint && await listenWindowsEndpoint({
    kind: 'control', instanceId, identity, maxFrameBytes: CONTROL_FRAME_BYTES, env,
  }, connection => {
    if (connection.peer?.identityKey !== identity.identityKey) {
      connection.close();
      return;
    }
    connection.onMessage(message => {
      void handleMessage(message, response => connection.send(response)).catch(() => connection.close());
    });
  });
  if (bridge) {
    const owner = bridge.processIdentity;
    const expected = `\\\\.\\pipe\\wcu-control-v1-${identity.identityKey}-${instanceId}`;
    if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || typeof owner.pidNs !== 'string' ||
        !owner.pidNs.startsWith('win:') || typeof owner.processStarted !== 'string' || !owner.processStarted ||
        bridge.endpoint !== expected) {
      await bridge.close();
      throw controlError('WCU_IPC_UNAVAILABLE', 'Windows control descriptor requires the bridge process identity.');
    }
    pipePath = bridge.endpoint;
    processIdentity = owner;
  } else {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(pipePath, resolve);
    });
    server.on('error', () => {});
    server.unref?.();
    if (platform !== 'win32') {
      try { chmodSync(pipePath, 0o600); } catch { /* ignore */ }
    }
  }

  const descriptor = {
    instanceId,
    pid: process.pid,
    startedAt: Date.now(),
    pipePath,
    tokenFile,
    version,
    workMode,
    controlRoot,
    userHash,
    protocolVersion: CONTROL_PROTOCOL_VERSION,
    ...(onHttpRevoke ? { kind: 'http' } : {}),
    ...(processIdentity && { v: 1, endpoint: pipePath, identityKey: identity.identityKey, pid: processIdentity.pid,
      pidNs: processIdentity.pidNs, processStarted: processIdentity.processStarted, heartbeatAt: Date.now() }),
  };
  let closing;
  function close() {
    return closing ??= (async () => {
      try { unlinkSync(descFile); } catch { /* ignore */ }
      try { unlinkSync(tokenFile); } catch { /* ignore */ }
      for (const socket of sockets) socket.destroy();
      if (bridge) await bridge.close();
      else await new Promise(resolve => server.close(() => resolve()));
    })();
  }
  try {
    atomicWritePrivate(tokenFile, token + '\n');
    atomicWritePrivate(descFile, JSON.stringify(descriptor, null, 2) + '\n');
  } catch (error) {
    await close();
    throw error;
  }

  return {
    instanceId,
    pipePath,
    tokenFile,
    descFile,
    userHash,
    descriptor,
    preAuthStore,
    close,
  };
}

export async function sendControlCommand({
  controlRoot,
  instanceId = null,
  pipePath = null,
  token = null,
  userHash = null,
  action,
  params = {},
  timeoutMs = 5000,
  env = process.env,
  identity,
  probeProcess,
  connectControl,
} = {}) {
  let targetPipe = pipePath;
  let targetToken = token;
  let targetUserHash = userHash ?? userIdentityHash(env);
  let resolvedInstanceId = instanceId;

  if (!targetPipe) {
    const instance = await resolveTargetInstance({ controlRoot, instanceId, env, identity, probeProcess });
    targetPipe = instance.pipePath;
    resolvedInstanceId = instance.instanceId;
    targetUserHash = userHash ?? instance.userHash ?? targetUserHash;
    if (targetToken === null) {
      try {
        targetToken = readFileSync(instance.tokenFile, 'utf8').trim();
      } catch {
        const err = new Error(`WCU_CONTROL_UNAUTHORIZED: cannot read token for instance ${instance.instanceId}`);
        err.code = 'WCU_CONTROL_UNAUTHORIZED';
        throw err;
      }
    }
  }

  if (!connectControl && (process.platform === 'win32' || isWsl(env)) && /^\\\\\.\\pipe\\/.test(targetPipe)) {
    ({ identity, connectControl } = await resolveControlTransport({ env, identity }));
  }
  const socket = connectControl
    ? await connectControl({ instanceId: resolvedInstanceId, endpoint: targetPipe, identity, env })
    : connect(targetPipe);
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      const err = new Error(`WCU_CONTROL_TIMEOUT: control command "${action}" timed out after ${timeoutMs} ms`);
      err.code = 'WCU_CONTROL_TIMEOUT';
      reject(err);
    }, timeoutMs);

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(val);
    };

    socket.setEncoding('utf8');
    socket.once('error', error => {
      const err = new Error(`WCU_CONTROL_CONNECT_FAILED: ${error.message}`);
      err.code = error.code || 'WCU_CONTROL_CONNECT_FAILED';
      finish(err);
    });
    const send = () => {
      socket.write(JSON.stringify({
        id: requestId,
        token: targetToken ?? '',
        userHash: targetUserHash,
        action,
        params,
      }) + '\n');
    };
    if (socket.connecting !== true) send();
    else socket.once('connect', send);
    socket.on('data', chunk => {
      buffer += chunk;
      const idx = buffer.indexOf('\n');
      if (Buffer.byteLength(idx === -1 ? buffer : buffer.slice(0, idx + 1)) > CONTROL_FRAME_BYTES) {
        finish(controlError('WCU_CONTROL_PAYLOAD_TOO_LARGE', 'Response too large.'));
        return;
      }
      if (idx === -1) return;
      const line = buffer.slice(0, idx).trim();
      try {
        const response = JSON.parse(line);
        if (response.id !== requestId && !(response.id == null && response.ok === false)) throw new Error('Mismatched response ID');
        if (!response.ok) {
          const err = new Error(response.error || `Control error: ${response.code}`);
          err.code = response.code || 'WCU_CONTROL_ERROR';
          finish(err);
        } else {
          finish(null, { instanceId: resolvedInstanceId, result: response.result });
        }
      } catch {
        finish(new Error('WCU_CONTROL_BAD_RESPONSE: invalid JSON from control server'));
      }
    });
    socket.once('end', () => finish(controlError('WCU_CONTROL_CONNECT_FAILED', 'Control endpoint closed before replying.')));
  });
}
