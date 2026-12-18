import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { standardWindowsShell, runtimeWindowsHelper } from './native-helpers.mjs';
import { isWindowsPathString, isWsl, resolveDataPaths, windowsPath } from './data-paths.mjs';
import {
  brokerError, brokerPackageVersion, brokerVersionStatus, BROKER_FRAME_BYTES, canonicalJson, configLeaves, CONTROL_FRAME_BYTES, createBrokerFrameReader,
  encodeBrokerFrame, isDomainDiscovery, isGeneration, isHex, isId, parseBrokerJson, projectBrokerConfig, putConfigLeaf, registrationMac, sha256,
} from './broker-protocol.mjs';

const bridge = fileURLToPath(new URL('../scripts/win-ipc-bridge.ps1', import.meta.url));
const brokerEntry = fileURLToPath(new URL('./broker.mjs', import.meta.url));
const startupLimit = 5000;
// Windows PowerShell compiles the pipe bridge once per process. Its initial
// listener and identity probe can start alongside several other frontends.
// Connection and reconnection budgets are separate and stay at five seconds.
const windowsColdStartLimit = 15000;
const disconnected = (dispatch = 'not-started') => brokerError('WCU_BROKER_DISCONNECTED', undefined, {
  dispatch, retryable: dispatch === 'not-started',
});
const unavailable = () => brokerError('WCU_BROKER_UNAVAILABLE', undefined, { retryable: true });
const ipcUnavailable = () => brokerError('WCU_IPC_UNAVAILABLE');
const deadlineError = () => brokerError('WCU_BROKER_DEADLINE');
const stopError = () => brokerError('COMPUTER_USE_STOPPED_BY_USER');
// The fixture exercises Windows interop decisions over a real Windows pipe
// without starting WSL. Production always uses the process platform.
const wslBridge = options => isWsl(options.env ?? process.env) || (
  options.env?.NODE_ENV === 'test' && isHex(options.env?.WCU_TEST_NATIVE_FIXTURE, 32) && options.testWslBridge === true
);

function bridgeProcess(action, options = {}, args = []) {
  const { env = process.env, powershell = env.WINDOWS_CU_POWERSHELL || 'powershell.exe', detached = false,
    pathValues = {} } = options;
  const wsl = isWsl(env);
  const windows = name => {
    const value = windowsPath(name, { env, wsl });
    if (!isWindowsPathString(value) || !path.win32.isAbsolute(value) || /[\r\n\0]/.test(value)) throw ipcUnavailable();
    return value;
  };
  const childEnv = { ...env };
  if (action === 'ensure-broker') delete childEnv.ELECTRON_RUN_AS_NODE;
  const projected = Object.entries(pathValues).map(([name, value]) => {
    if (!value) return null;
    childEnv[name] = windows(value);
    return name;
  }).filter(Boolean);
  if (wsl) {
    if (env.NODE_ENV === 'test' && isHex(env.WCU_TEST_NATIVE_FIXTURE, 32)) {
      projected.push('NODE_ENV', 'WCU_TEST_NATIVE_FIXTURE', 'WCU_TEST_STOP_GROUP');
    }
    const previous = String(env.WSLENV ?? '').split(':').filter(entry => !projected.includes(entry.split('/')[0]));
    childEnv.WSLENV = [...previous.filter(Boolean), ...projected.map(name => name + '/w')].join(':');
  }
  // WSL and custom executables keep their configured interop route.
  // A detached supervisor must outlive the frontend that won the election.
  if (process.platform === 'win32' && !wsl && standardWindowsShell(powershell) &&
      env.WCU_DISABLE_PRECOMPILED !== '1') {
    const executable = runtimeWindowsHelper('ipc', env);
    if (executable) return spawn(executable, ['-Action', action, ...args], {
      env: childEnv, detached, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
  }
  if (detached && process.platform === 'win32') {
    // Windows PowerShell requires its normal console/stdio startup mode. A
    // detached Node launcher keeps the bridge out of this frontend's libuv
    // child Job, so hard exit of the elected frontend cannot end the Broker.
    const identityKey = args[args.indexOf('-IdentityKey') + 1];
    childEnv.WCU_BROKER_BRIDGE_POWERSHELL = powershell;
    if (process.versions.electron) childEnv.ELECTRON_RUN_AS_NODE = '1';
    return spawn(process.execPath, [brokerEntry, '--launch-bridge', identityKey], {
      env: childEnv, detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
  }
  return spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', windows(bridge), '-Action', action, ...args], {
    env: childEnv, detached: detached && process.platform !== 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export function launchWindowsSupervisor(identityKey) {
  if (process.platform !== 'win32' || !isHex(identityKey, 32)) throw ipcUnavailable();
  const env = { ...process.env };
  const powershell = env.WCU_BROKER_BRIDGE_POWERSHELL || 'powershell.exe';
  delete env.WCU_BROKER_BRIDGE_POWERSHELL;
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve, reject) => {
    const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', bridge, '-Action', 'ensure-broker', '-IdentityKey', identityKey], {
      env, windowsHide: true, stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
}

function bridgeQuery(action, options, args) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = bridgeProcess(action, options, args); } catch (error) { reject(error); return; }
    let stdout = '';
    // A cold script host can take longer than a live IPC connection.
    const timeout = action === 'identity' && /(?:powershell|pwsh)(?:\.exe)?$/i.test(child.spawnfile) ? 15000 : startupLimit;
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.setEncoding('utf8').on('data', part => {
      stdout += part;
      if (stdout.length > 8192) child.kill();
    });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.stdin.end();
    child.on('error', () => reject(ipcUnavailable()));
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) { reject(ipcUnavailable()); return; }
      try { resolve(parseBrokerJson(stdout)); } catch { reject(ipcUnavailable()); }
    });
  });
}

export async function probeWindowsIdentity(options = {}) {
  const identity = await bridgeQuery('identity', options, []);
  const { windowsSid, logonSessionId, sessionId, identityKey } = identity;
  if (identity.platform !== 'win32' || !/^S-1-(?:\d+-)*\d+$/.test(windowsSid) || !isHex(logonSessionId, 16) ||
    !Number.isSafeInteger(sessionId) || sessionId < 0 || identityKey !== sha256({ windowsSid, logonSessionId, sessionId }).slice(0, 32)) {
    throw ipcUnavailable();
  }
  return identity;
}

function validProcessOwner(pid, pidNs, processStarted) {
  return Number.isSafeInteger(pid) && pid > 0 && pid <= 2147483647 &&
    typeof pidNs === 'string' && /^win:[0-9a-f-]{36}$/.test(pidNs) &&
    typeof processStarted === 'string' && /^\d{1,20}$/.test(processStarted);
}

export async function probeWindowsProcess({ pid, pidNs, processStarted, env } = {}) {
  if (!validProcessOwner(pid, pidNs, processStarted)) return { state: 'unknown', pidNs };
  try {
    const result = await bridgeQuery('probe-process', { env }, [
      '-ProcessId', String(pid), '-PidNs', pidNs, '-ProcessStarted', processStarted,
    ]);
    if (['alive', 'dead', 'unknown'].includes(result.state) && /^win:[0-9a-f-]{36}$/.test(result.pidNs)) return result;
  } catch { /* unavailable probes may never authorize cleanup */ }
  return { state: 'unknown', pidNs };
}

export function posixProcess(pid = process.pid) {
  const ns = readlinkSync('/proc/self/ns/pid').match(/^pid:\[(\d+)\]$/)?.[1];
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!ns || !/^[0-9a-f-]{36}$/.test(bootId)) throw ipcUnavailable();
  const pidNs = 'linux:' + bootId + ':' + ns;
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/ +/);
    if (fields[0] === 'Z' || fields[0] === 'X') return { state: 'dead', pidNs };
    if (lstatSync('/proc/' + pid).uid !== process.getuid() ||
      readlinkSync('/proc/' + pid + '/ns/pid') !== 'pid:[' + ns + ']' || !/^\d+$/.test(fields[19])) {
      return { state: 'unknown', pidNs };
    }
    return { state: 'alive', pid, pidNs, processStarted: fields[19] };
  } catch (error) {
    return { state: error.code === 'ENOENT' || error.code === 'ESRCH' ? 'dead' : 'unknown', pidNs };
  }
}

export function posixIdentity() {
  const uid = process.getuid();
  const { pidNs } = posixProcess();
  return { platform: 'posix', uid, pidNs, identityKey: sha256({ uid, pidNs }).slice(0, 32) };
}

export function resolveBrokerIdentity({ env = process.env, powershell } = {}) {
  return process.platform === 'win32' || isWsl(env)
    ? probeWindowsIdentity({ env, powershell }) : posixIdentity();
}

// Exercise the in-process adapter in isolated test fixtures only.
export function useDirectFixture(env) {
  return env?.NODE_ENV === 'test' && env.WCU_TEST_DIRECT_ADAPTER === '1';
}

export function createConfiguredDomainAdapter(options) {
  const { startup } = options;
  const configProvider = options.configProvider ?? {
    current: () => ({ config: startup.config, settings: startup.settings, workMode: startup.workMode,
      env: options.env ?? process.env, revision: 1 }),
    subscribe: () => () => {},
  };
  const factory = useDirectFixture(options.env ?? process.env) ? createDirectAdapter : createBrokerAdapter;
  return factory({ ...options, configProvider });
}

export async function revokeExistingBroker({ startup, identity, env, principal }) {
  if (!existsSync(brokerFiles(startup.paths, identity).descriptor)) return { closedChannels: 0 };
  const adapter = createBrokerAdapter({
    startup, identity, env, existingOnly: true,
    configProvider: { current: () => ({ config: startup.config, workMode: startup.workMode, env, revision: 1 }) },
    transportInfo: { transport: 'local-control', principal: `local-user:${identity.identityKey}`, connectionId: randomUUID() },
  });
  try { return await adapter.revokePrincipal(principal); }
  finally { await adapter.close(); }
}

export function privateDirectory(dir, identity) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
    (identity.platform === 'posix' && (stat.uid !== identity.uid || (stat.mode & 0o077) !== 0))) throw ipcUnavailable();
  return dir;
}

export function unixBrokerPaths(identity, controlRoot = resolveDataPaths().controlRoot) {
  const scope = sha256(path.resolve(controlRoot)).slice(0, 24);
  const root = privateDirectory(path.join('/tmp', 'wcu-broker-v1-' + identity.identityKey + '-' + scope), identity);
  return { root, endpoint: path.join(root, 'broker.sock'), lock: path.join(root, 'owner.lock') };
}

export function brokerFiles(paths, identity) {
  const root = path.join(paths.controlRoot, 'broker');
  const instance = path.join(root, identity.identityKey);
  return {
    root, instance, key: path.join(root, 'frontend.key'), token: path.join(instance, 'management.token'),
    descriptor: path.join(instance, 'ready.json'), generation: path.join(instance, 'broker-generation.json'),
  };
}

export function readPrivateFile(file, identity, limit = 8192) {
  let fd;
  try {
    if (lstatSync(file).isSymbolicLink()) throw ipcUnavailable();
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit ||
      (identity.platform === 'posix' && (stat.uid !== identity.uid || (stat.mode & 0o077) !== 0))) throw ipcUnavailable();
    return readFileSync(fd);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function channelsFromBridge(input, output, { maxFrameBytes, onConnection, onError, broker = false }) {
  const open = new Map();
  const privateReads = new Map();
  let closed = false;
  const write = frame => {
    if (closed || !output.writable) throw disconnected();
    const bytes = encodeBrokerFrame(frame);
    if (bytes.length > maxFrameBytes) throw brokerError('WCU_IPC_FRAME_TOO_LARGE');
    if (output.writableLength + bytes.length > 2 * maxFrameBytes) throw disconnected();
    output.write(bytes);
  };
  const reader = createBrokerFrameReader({ maxFrameBytes, onInvalidFrame(source) {
    // Only the trusted bridge writes this outer prefix. Bad JSON inside a
    // client's value must not take unrelated channels off the pipe.
    const channelId = /^\{"type":"message","channelId":"([a-f0-9]{32})","value":/.exec(source)?.[1];
    if (!channelId) return false;
    try { write({ type: 'close', channelId, reason: 'invalid-frame' }); }
    catch { return false; }
    finally { open.get(channelId)?.close('invalid-frame'); }
    return true;
  } }, frame => {
    if (closed) return;
    const { type, channelId } = frame;
    if (broker && (type === 'pairings' || type === 'control-owner')) {
      const waiter = privateReads.get(frame.rid);
      if (waiter?.replyType === type) waiter.resolve(frame);
      return;
    }
    if (!isId(channelId)) throw ipcUnavailable();
    if (type === 'open') {
      if (open.has(channelId)) throw ipcUnavailable();
      const messages = new Set();
      const closes = new Set();
      const state = {
        message: value => { for (const callback of messages) callback(value); },
        close: reason => {
          if (!open.delete(channelId)) return;
          for (const callback of closes) callback(reason);
          messages.clear();
          closes.clear();
        },
      };
      open.set(channelId, state);
      onConnection({
        peer: frame.peer,
        send: value => write({ type: 'message', channelId, value }),
        close: (reason = 'local-close') => {
          if (!open.has(channelId)) return;
          if (!output.writable) return finish();
          try { write({ type: 'close', channelId, reason }); } finally { state.close(reason); }
        },
        onMessage: listener => { messages.add(listener); return () => messages.delete(listener); },
        onClose: listener => { closes.add(listener); return () => closes.delete(listener); },
      });
    } else if (type === 'message') open.get(channelId)?.message(frame.value);
    else if (type === 'close') open.get(channelId)?.close(frame.reason);
    else throw ipcUnavailable();
  }, onError);
  function finish() {
    if (closed) return;
    closed = true;
    for (const channel of open.values()) channel.close('bridge-closed');
    for (const waiter of privateReads.values()) waiter.reject(disconnected());
  }
  input.on('data', reader.push);
  input.on('end', () => { reader.end(); finish(); });
  input.on('error', finish);
  output.on('error', finish);
  output.on('finish', finish);
  async function privateRequest(request, replyType) {
    if (!broker) throw ipcUnavailable();
    const rid = randomBytes(16).toString('hex');
    const waiter = Promise.withResolvers();
    privateReads.set(rid, { ...waiter, replyType });
    const timer = setTimeout(() => waiter.reject(ipcUnavailable()), 3000).unref();
    try {
      write({ ...request, rid });
      return await waiter.promise;
    } finally {
      clearTimeout(timer);
      privateReads.delete(rid);
    }
  }
  return {
    close: finish,
    async readPairings() {
      const { bytes } = await privateRequest({ type: 'read-pairings' }, 'pairings');
      if (typeof bytes !== 'string' || bytes.length > Math.ceil(1024 * 1024 / 3) * 4) throw ipcUnavailable();
      return Buffer.from(bytes, 'base64');
    },
    // Only the Broker's private stream can request an owner check. A failed
    // probe must never allow the periodic sweep to remove an instance.
    async probeControlOwner({ pid, pidNs, processStarted }) {
      const unknown = { state: 'unknown', pidNs };
      if (!validProcessOwner(pid, pidNs, processStarted)) return unknown;
      try {
        const { result } = await privateRequest({ type: 'probe-control-owner', pid, pidNs, processStarted }, 'control-owner');
        if (result?.pidNs !== pidNs) return unknown;
        if (result.state === 'alive' && result.processStarted === processStarted) return result;
        if (result.state === 'dead' && (result.processStarted === undefined ||
            (validProcessOwner(pid, pidNs, result.processStarted) && result.processStarted !== processStarted))) return result;
      } catch { /* unavailable bridge or cancelled sweep */ }
      return unknown;
    },
  };
}

export function listenInheritedEndpoint({ maxFrameBytes = BROKER_FRAME_BYTES, input, output }, onConnection, onError) {
  return channelsFromBridge(input, output, { maxFrameBytes, onConnection, onError, broker: true });
}

export async function listenWindowsEndpoint({ kind, instanceId, identity, maxFrameBytes, env = process.env }, onConnection) {
  if (!['broker', 'control'].includes(kind) || (kind === 'control' ? !isId(instanceId) : instanceId !== undefined) ||
    identity?.platform !== 'win32' || !isHex(identity.identityKey, 32)) throw ipcUnavailable();
  const limit = kind === 'broker' ? BROKER_FRAME_BYTES : CONTROL_FRAME_BYTES;
  maxFrameBytes ??= limit;
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 2 || maxFrameBytes > limit) throw ipcUnavailable();
  const endpoint = windowsEndpoint(kind, identity, instanceId, env);
  const child = bridgeProcess('listen', { env }, [
    '-Kind', kind, '-IdentityKey', identity.identityKey, '-MaxFrameBytes', String(maxFrameBytes),
    ...(instanceId ? ['-InstanceId', instanceId] : []),
  ]);
  const ready = Promise.withResolvers();
  const exited = new Promise(resolve => child.once('close', resolve));
  const { close: finish } = channelsFromBridge(child.stdout, child.stdin, {
    maxFrameBytes, onConnection, onError: () => child.kill(),
  });
  const timer = setTimeout(() => child.kill(), windowsColdStartLimit);
  let status = '';
  child.stderr.setEncoding('utf8').on('data', part => {
    status = (status + part).slice(-512);
    const owner = /WCU_IPC_OWNER:(\{[^\n]+\})\r?\n/.exec(status)?.[1];
    if (status.includes('WCU_IPC_READY\n') && owner) {
      try { ready.resolve(parseBrokerJson(owner)); } catch { ready.reject(ipcUnavailable()); }
    }
  });
  child.on('error', () => ready.reject(ipcUnavailable()));
  exited.then(() => { finish(); ready.reject(ipcUnavailable()); });
  let owner;
  try { owner = await ready.promise; }
  catch (error) { child.kill(); throw error; }
  finally { clearTimeout(timer); }
  return {
    endpoint, owner, processIdentity: owner,
    async close() {
      finish();
      child.stdin.end();
      await exited;
    },
  };
}

export function connectWindowsControl({ instanceId, legacyName, identity, env = process.env, powershell } = {}) {
  if ((!legacyName && !isId(instanceId)) || identity?.platform !== 'win32' || !isHex(identity.identityKey, 32)) throw ipcUnavailable();
  const child = bridgeProcess('connect', { env, powershell }, [
    '-Kind', 'control', '-IdentityKey', identity.identityKey, '-ConnectMs', String(startupLimit),
    ...(legacyName ? ['-LegacyControlName', legacyName] : ['-InstanceId', instanceId]),
  ]);
  child.stderr.resume();
  return child;
}

export function windowsEndpoint(kind, identity, instanceId, env = process.env) {
  const fixture = kind === 'broker' && env.NODE_ENV === 'test' && env.WCU_TEST_NATIVE_FIXTURE;
  if (fixture && !isHex(fixture, 32)) throw ipcUnavailable();
  // Match BrokerSuffix in win-ipc-bridge.ps1. Only the broker endpoint and
  // election are per-root. Windows identity, desktop locks and stop stay shared.
  const root = kind === 'broker' && env.WCU_BROKER_CONTROL_ROOT;
  const canonical = value => path.win32.resolve(value).toLowerCase();
  const standard = env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'computer-use-mcp', 'control');
  const scope = root && (!standard || canonical(root) !== canonical(standard))
    ? '-root-' + createHash('sha256').update(canonical(root)).digest('hex').slice(0, 24) : '';
  const suffix = scope + (fixture ? '-test-' + fixture : instanceId ? '-' + instanceId : '');
  return '\\\\.\\pipe\\wcu-' + kind + '-v1-' + identity.identityKey + suffix;
}

function streamChannel(input, output, dispose, onDisconnect) {
  let consumer = () => {};
  let reason;
  let closed = false;
  function finish(error) {
    if (closed) return;
    closed = true;
    dispose();
    onDisconnect?.(error ?? reason);
  }
  const reader = createBrokerFrameReader({}, frame => consumer(frame), finish);
  input.on('data', reader.push);
  input.on('error', finish);
  input.on('end', () => { reader.end(); finish(); });
  output.on('error', finish);
  return {
    onMessage(fn) { consumer = fn; },
    get closed() { return closed; },
    send(frame) {
      if (closed || !output.writable) throw disconnected();
      const bytes = encodeBrokerFrame(frame);
      if (output.writableLength + bytes.length > 2 * BROKER_FRAME_BYTES) throw disconnected();
      output.write(bytes);
    },
    close: finish,
    setReason(error) { reason = error; },
  };
}

function connectPosix(identity, controlRoot, onDisconnect) {
  const socket = net.createConnection(unixBrokerPaths(identity, controlRoot).endpoint);
  return streamChannel(socket, socket, () => socket.destroy(), onDisconnect);
}

function connectWindows(identity, env, controlRoot, onWaiting, onDisconnect, onPeer, coordinateLaunch) {
  const child = bridgeProcess('connect', { env, pathValues: { WCU_BROKER_CONTROL_ROOT: controlRoot } }, ['-Kind', 'broker', '-IdentityKey', identity.identityKey,
    '-ConnectMs', String(startupLimit), ...(coordinateLaunch ? ['-CoordinateLaunch'] : [])]);
  const channel = streamChannel(child.stdout, child.stdin, () => { child.stdin.destroy(); child.kill(); }, onDisconnect);
  let status = '';
  child.stderr.setEncoding('utf8').on('data', part => {
    status = (status + part).slice(-512);
    if (status.includes('WCU_IPC_WAITING\n')) onWaiting();
    if (status.includes('WCU_IPC_DENIED\n')) channel.setReason(ipcUnavailable());
    const peer = /WCU_IPC_PEER:(\{[^\n]+\})\r?\n/.exec(status)?.[1];
    if (peer) {
      try { onPeer(parseBrokerJson(peer)); } catch { channel.close(ipcUnavailable()); }
    }
  });
  child.on('error', () => channel.close(ipcUnavailable()));
  child.on('close', () => channel.close());
  return channel;
}

// Derive the authoritative Windows startup from its own defaults and only the
// explicit shared configuration sent by the elected frontend.
export function bootstrapData(options, snapshot, paths) {
  const { startup, identity } = options;
  const explicitKeys = snapshot.explicitSharedKeys ?? startup.explicitSharedKeys ?? [];
  const windows = identity.platform === 'win32';
  const config = {};
  const leaves = configLeaves(snapshot.config);
  const projection = projectBrokerConfig(snapshot, {
    identity, paths, key: Buffer.alloc(32), explicitKeys, localBrowser: options.transportInfo?.localBrowser === true,
  });
  const projected = configLeaves(projection.sharedConfig);
  const source = startup.source;
  const shareSource = source?.watchPath && source.kind !== 'none' &&
    !(source.kind === 'default' && wslBridge(options));
  for (const name of projection.explicitSharedKeys) {
    if (name === 'nativeCacheDir' || name === 'controlRoot' || name === 'workMode') continue;
    const value = projected.has(name) && windows ? projected.get(name) : leaves.get(name);
    if (value !== undefined) putConfigLeaf(config, name, value);
  }
  return {
    v: 1, identityKey: identity.identityKey, config,
    ...(startup.brokerStartupOverrideKeys?.includes('workMode') ? { workMode: snapshot.workMode } : {}),
    revision: snapshot.revision, explicitSharedKeys: projection.explicitSharedKeys,
    ...(shareSource ? {
      sourcePath: windows ? windowsPath(source.watchPath, { env: snapshot.env }) : source.watchPath,
    } : {}),
    ...(startup.brokerManagedPolicy ? { managedPolicy: startup.brokerManagedPolicy } : {}),
    ...(Array.isArray(startup.brokerStartupOverrideKeys) ? { startupOverrideKeys: startup.brokerStartupOverrideKeys } : {}),
  };
}

function launchBroker(options, snapshot, paths) {
  const { identity, startup } = options;
  const env = options.env ?? process.env;
  const data = bootstrapData(options, snapshot, paths);
  const windows = identity.platform === 'win32';
  const child = windows ? bridgeProcess('ensure-broker', {
    env: { ...env, ...(process.versions.electron ? { WCU_BROKER_PREFERRED_NODE_MODE: '1' } : {}) },
    detached: true, powershell: startup.powershell || undefined,
    pathValues: {
      WCU_BROKER_ENTRY_PATH: startup.windowsBrokerEntry || brokerEntry,
      WCU_BROKER_CONTROL_ROOT: paths.controlRoot,
      WCU_BROKER_NATIVE_CACHE: paths.nativeCacheDir,
      WCU_BROKER_LAUNCHER_PATH: startup.windowsBrokerLauncher,
      WCU_BROKER_PREFERRED_NODE: process.platform === 'win32' && !wslBridge(options) ? process.execPath : undefined,
    },
  }, ['-IdentityKey', identity.identityKey]) : spawn(process.execPath, [brokerEntry, '--from-posix'], {
    detached: true, windowsHide: true, env: { ...env, WCU_BROKER_CONTROL_ROOT: paths.controlRoot,
      WCU_BROKER_NATIVE_CACHE: paths.nativeCacheDir },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const status = Promise.withResolvers();
  let output = '';
  child.unref();
  child.stdin.on('error', () => {});
  child.on('error', () => status.resolve('failed'));
  child.on('close', () => status.resolve('failed'));
  child.stdout.setEncoding('utf8').on('data', chunk => {
    output = (output + chunk).slice(-256);
    const state = /WCU_BROKER_LAUNCH:(claimed|running|no-node|denied|failed)\r?\n/.exec(output)?.[1];
    if (state) {
      child.stdout.destroy();
      child.stderr?.destroy();
      status.resolve(state);
    }
  });
  child.stdin.end(canonicalJson(data) + '\n');
  return status.promise;
}

function openRpc(channel, onPush, onFrame) {
  let nextRid = 0;
  let bg;
  const pending = new Map();
  channel.onMessage(frame => {
    if (frame?.v !== 1 || (bg !== undefined && frame.bg !== bg)) {
      channel.close(brokerError(frame?.v === 1 ? 'WCU_BROKER_STALE_GENERATION' : 'WCU_BROKER_VERSION'));
      return;
    }
    onFrame();
    if (frame.type === 'push' || frame.type === 'heartbeatAck') { onPush(frame); return; }
    const item = pending.get(frame.rid);
    if (!item) return;
    pending.delete(frame.rid);
    if (frame.type === 'error') {
      const { code, message, ...attributes } = frame.error;
      item.reject(brokerError(code, message, attributes));
    } else if (frame.type !== item.response) {
      item.reject(disconnected(item.dispatch));
      channel.close(ipcUnavailable());
    } else {
      item.accept?.(frame);
      item.resolve(frame);
    }
  });
  return {
    setGeneration(value) { bg = value; },
    send(type, fields) { channel.send({ v: 1, bg, type, ...fields }); },
    request(type, fields = {}, { timeout = startupLimit, signal, response = 'result', accept } = {}) {
      const rid = String(++nextRid);
      if (signal?.aborted) return Promise.reject(brokerError('COMPUTER_USE_CANCELLED'));
      if (timeout <= 0) return Promise.reject(deadlineError());
      const item = { ...Promise.withResolvers(), response, accept, dispatch: 'not-started' };
      const cancel = (error, reason) => {
        if (!pending.has(rid)) return;
        if (type === 'request' && !channel.closed) {
          const cancelRid = String(++nextRid);
          try { channel.send({ v: 1, bg, type: 'cancel', rid: cancelRid, targetRid: rid, reason }); }
          catch { channel.close(); }
        }
        pending.delete(rid);
        item.reject(error);
      };
      const abort = () => {
        const code = typeof signal.reason?.code === 'string' ? signal.reason.code : 'COMPUTER_USE_CANCELLED';
        const message = code === 'COMPUTER_USE_CANCELLED' ? code : signal.reason.message;
        cancel(brokerError(code, message, { dispatch: item.dispatch }), 'client-cancel');
      };
      pending.set(rid, item);
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => cancel(brokerError('WCU_BROKER_DEADLINE', undefined, { dispatch: item.dispatch }), 'client-cancel'), timeout);
      try {
        channel.send({ v: 1, ...(bg === undefined ? {} : { bg }), type, rid, ...fields });
        if (type === 'request') item.dispatch = 'unknown';
      } catch (error) { item.reject(error); }
      return item.promise.finally(() => {
        pending.delete(rid);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      });
    },
    disconnected(error) {
      for (const item of pending.values()) {
        item.reject(item.dispatch === 'not-started' && error?.code === 'WCU_IPC_UNAVAILABLE' ? error : disconnected(item.dispatch));
      }
    },
    close: channel.close,
  };
}

function versionInfo(value, zh) {
  const brokerVersion = typeof value === 'string' && /^[0-9][0-9A-Za-z.+-]{0,63}$/.test(value) ? value : null;
  const versionStatus = brokerVersionStatus(brokerVersion);
  const info = { clientVersion: brokerPackageVersion, brokerVersion, versionStatus };
  if (versionStatus !== 'current') {
    info.versionNotice = zh
      ? `后台服务版本${brokerVersion ?? '未知'}，客户端版本${brokerPackageVersion ?? '未知'}。任务结束后关闭所有使用此服务的客户端，等待约 2 分钟，再启动更新后的客户端。`
      : `Broker version ${brokerVersion ?? 'unknown'}, client version ${brokerPackageVersion ?? 'unknown'}. After tasks finish, close all clients using this service, wait about two minutes, then start the updated client.`;
  }
  return info;
}

// Doctor must not attach a frontend, launch a broker, or trigger an upgrade.
export async function inspectBrokerVersion(paths, env = process.env, identity) {
  try {
    if (!existsSync(path.join(paths.controlRoot, 'broker'))) return { state: 'inactive' };
    identity ??= await resolveBrokerIdentity({ env });
    const { descriptor } = brokerFiles(paths, identity);
    const ready = parseBrokerJson(readPrivateFile(descriptor, identity).toString('utf8'));
    if (ready.identityKey !== identity.identityKey || !Number.isSafeInteger(ready.pid) || ready.pid <= 0) return { state: 'unknown' };
    const owner = identity.platform === 'posix' ? posixProcess(ready.pid) : await probeWindowsProcess({ ...ready, env });
    if (owner.state !== 'alive') return { state: owner.state === 'dead' ? 'inactive' : 'unknown' };
    if (owner.pidNs !== ready.pidNs || owner.processStarted !== ready.processStarted) return { state: 'unknown' };
    const zh = /^zh/i.test(env.WCU_LOCALE || Intl.DateTimeFormat().resolvedOptions().locale);
    return { state: 'running', ...versionInfo(ready.brokerVersion, zh) };
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'inactive' : 'unknown' };
  }
}

export function createBrokerAdapter(options) {
  const { startup, identity, configProvider, transportInfo } = options;
  const env = options.env ?? process.env;
  const paths = startup.paths ?? resolveDataPaths(env);
  const files = brokerFiles(paths, identity);
  const role = transportInfo.transport === 'local-control' ? 'local-management' : 'frontend';
  const zh = /^zh/i.test(env.WCU_LOCALE || Intl.DateTimeFormat().resolvedOptions().locale);
  const stopListeners = new Set();
  const configListeners = new Set();
  const events = new Set();
  let link;
  // Windows may need to start Node plus several PowerShell workers before
  // the first authenticated handshake. Reconnection still has the original
  // five-second ceiling. Neither path extends the caller's own deadline.
  let previousBrokerPid;
  function previousLocalBrokerExited() {
    if (!previousBrokerPid || identity.platform !== 'win32' || process.platform !== 'win32' ||
        options.existingOnly || wslBridge(options)) return false;
    try { process.kill(previousBrokerPid, 0); }
    catch (error) { return error.code === 'ESRCH'; }
    return false;
  }
  const attachLimit = () => identity.platform === 'win32' && !previousBrokerPid && !options.existingOnly
    ? windowsColdStartLimit : startupLimit;
  let connecting;
  let attaching;
  let fallback;
  let fallbackStop;
  let fallbackConfig;
  let fallbackView;
  let fallbackState;
  let fallbackRequests = 0;
  let fallbackDraining = false;
  let closed = false;
  let launch;
  const budget = end => Math.max(0, Math.floor(end - performance.now()));

  // Only a fresh, local stdio client can trigger an automatic handover.
  // The descriptor is a hint. Recheck the authenticated generation, version
  // and capability on a management channel, never issue user-request shutdown.
  let checkedUpgrade = false;
  async function checkIdleUpgrade(end) {
    if (checkedUpgrade || options.existingOnly || !transportInfo.transport.startsWith('stdio') ||
        wslBridge(options) || startup.windowsBrokerLauncher || startup.windowsBrokerEntry) return;
    checkedUpgrade = true;
    let ready;
    try { ready = parseBrokerJson(readPrivateFile(files.descriptor, identity).toString('utf8')); }
    catch { return; }
    if (ready?.identityKey !== identity.identityKey || brokerVersionStatus(ready.brokerVersion) !== 'older') return;
    const manager = createBrokerAdapter({ ...options, existingOnly: true, transportInfo: {
      transport: 'local-control', principal: transportInfo.principal, connectionId: randomUUID(),
    } });
    try {
      await manager.upgradeIfIdle(ready, end);
    } catch {
      // A stale descriptor or an older management endpoint must not prevent
      // ordinary attachment. The normal handshake reports any real failure.
    } finally { await manager.close(); }
  }

  function configConflict(hello, details) {
    const root = details.differingKeys?.includes('controlRoot');
    const reason = root
      ? (zh ? '已有后台服务使用不同的数据目录。请统一 WCU_DATA_DIR 或取消自定义目录。'
        : 'The running Broker uses a different control root. Use the same WCU_DATA_DIR or unset the override.')
      : (zh ? '已有后台服务的共享配置与当前客户端不一致。请统一配置。'
        : 'The running Broker uses different shared settings. Use matching client settings.');
    const hint = zh ? '如需切换，先完成任务并关闭所有相关客户端，等待约 2 分钟后重启。'
      : 'To switch, finish active tasks, close all clients using the service, wait about two minutes, then restart.';
    return brokerError('WCU_BROKER_CONFIG_CONFLICT', 'WCU_BROKER_CONFIG_CONFLICT: ' + reason + ' ' + hint, {
      details: { brokerPid: hello.brokerPid, brokerGeneration: hello.bg, ...details },
    });
  }

  function setStop(connection, snapshot, push = false) {
    const previous = connection.stop;
    if (!Number.isSafeInteger(snapshot?.seq) || snapshot.seq < 0 ||
      !Number.isSafeInteger(snapshot.stopGeneration) || snapshot.stopGeneration < 0 || typeof snapshot.latched !== 'boolean' ||
      !Number.isFinite(snapshot.cooldownUntilMs) ||
      (push && (!previous || snapshot.seq !== previous.seq + 1 || snapshot.stopGeneration < previous.stopGeneration))) {
      connection.rpc.close();
      return false;
    }
    connection.stop = snapshot;
    if (previous && (snapshot.latched || previous.stopGeneration !== snapshot.stopGeneration)) {
      connection.stopController.abort(stopError());
      connection.stopController = new AbortController();
    }
    if (link === connection) for (const listener of stopListeners) listener(snapshot);
    return true;
  }

  function createLink(end) {
    const connection = { stopController: new AbortController() };
    const peer = Promise.withResolvers();
    connection.peer = peer.promise;
    peer.promise.catch(() => {});
    const cleanup = error => {
      peer.reject(error ?? disconnected());
      connection.rpc?.disconnected(error);
      clearInterval(connection.timer);
      clearTimeout(connection.liveness);
      connection.stop = null;
      if (link === connection) link = undefined;
    };
    let attempted = false;
    const start = () => {
      if (options.existingOnly || attempted || budget(end) <= 0 || closed) return;
      attempted = true;
      if (!launch) {
        launch = launchBroker(options, configProvider.current(), paths);
        launch.then(() => { launch = undefined; }, () => { launch = undefined; });
      }
      connection.launch = launch;
      connection.launch.then(state => {
        if (state === 'no-node' || state === 'denied' || state === 'failed' && wslBridge(options)) {
          channel.close(state === 'denied' ? ipcUnavailable() : disconnected());
        }
      }, () => {});
    };
    const channel = identity.platform === 'win32' ? connectWindows(identity, env, paths.controlRoot, start, cleanup, peer.resolve,
      !options.existingOnly && !wslBridge(options)) :
      connectPosix(identity, paths.controlRoot, error => {
        if (error?.code === 'ENOENT' || error?.code === 'ECONNREFUSED') start();
        cleanup(error);
      });
    connection.rpc = openRpc(channel, frame => {
      if (frame.type === 'heartbeatAck') {
        if (!Number.isSafeInteger(frame.seq) || frame.seq <= (connection.heartbeatAck ?? 0) ||
          frame.seq > connection.heartbeatSeq || (connection.stop && frame.stopSeq !== connection.stop.seq)) connection.rpc.close();
        connection.heartbeatAck = frame.seq;
      } else if (frame.topic === 'stop') {
        if (frame.seq !== frame.payload?.seq) connection.rpc.close();
        else setStop(connection, frame.payload, true);
      } else if (frame.topic === 'config') {
        if (!Number.isSafeInteger(frame.seq) || frame.seq !== connection.configSeq + 1 || !isGeneration(frame.payload?.revision)) {
          connection.rpc.close();
          return;
        }
        connection.configSeq = frame.seq;
        connection.config = frame.payload;
        if (link === connection) for (const listener of configListeners) listener(connection.config);
      } else if (frame.topic === 'domain') {
        for (const listener of events) listener(frame.scope, frame.payload);
      }
    }, () => connection.liveness?.refresh());
    // After a local crash the two PowerShell bridges can start in parallel.
    // Only an absent, previously authenticated Windows PID is a hint. The
    // supervisor still arbitrates election and the link still authenticates.
    if (previousLocalBrokerExited()) {
      try { start(); }
      catch (error) { connection.rpc.close(); throw error; }
    }
    return connection;
  }

  async function handshake(end) {
    const connection = createLink(end);
    connecting = connection;
    const { rpc } = connection;
    try {
      const hello = await rpc.request('hello', { versions: [1], role, nonce: randomBytes(32).toString('hex') },
        { response: 'helloAck', timeout: budget(end) });
      if (hello.identityKey !== identity.identityKey || !isGeneration(hello.bg) || !isGeneration(hello.brokerPid) ||
        !isHex(hello.nonce, 64) || !isGeneration(hello.proofExpiresAt) || hello.heartbeatMs !== 2000) throw ipcUnavailable();
      rpc.setGeneration(hello.bg);
      let key;
      try { key = readPrivateFile(files.key, identity, 32); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw configConflict(hello, { differingKeys: ['controlRoot'] });
      }
      if (key.length !== 32) throw ipcUnavailable();
      const snapshot = configProvider.current();
      const { fingerprint, keyHashes, explicitSharedKeys } = projectBrokerConfig(snapshot, {
        identity, paths, key, explicitKeys: snapshot.explicitSharedKeys ?? startup.explicitSharedKeys,
        localBrowser: transportInfo.localBrowser === true,
      });
      const processIdentity = identity.platform === 'posix' ? posixProcess() : await Promise.race([
        connection.peer, delay(budget(end), null, { ref: false }).then(() => { throw deadlineError(); }),
      ]);
      if (!isGeneration(processIdentity.pid) || typeof processIdentity.pidNs !== 'string' ||
          typeof processIdentity.processStarted !== 'string') throw ipcUnavailable();
      const registration = {
        frontendId: randomUUID(), pid: processIdentity.pid, pidNs: processIdentity.pidNs, processStarted: processIdentity.processStarted,
        transport: transportInfo.transport, principal: transportInfo.principal, connectionId: transportInfo.connectionId,
        fingerprint, keyHashes, explicitSharedKeys,
      };
      const expiresAt = hello.proofExpiresAt;
      const mac = registrationMac(key, { bg: hello.bg, identityKey: identity.identityKey, nonce: hello.nonce, role, ...registration, expiresAt });
      const registered = await rpc.request('register', {
        ...registration, transportProof: { expiresAt, mac },
        ...(role === 'local-management' ? { managementToken: readPrivateFile(files.token, identity, 43).toString('ascii') } : {}),
      }, { timeout: budget(end) }).catch(error => {
        if (error.code === 'WCU_BROKER_CONFIG_CONFLICT') throw configConflict(hello, error.details ?? {});
        // A previously used directory can still contain its old frontend key.
        // Distinguish that case from a scope rejection by the current owner.
        if (error.code === 'WCU_BROKER_SCOPE') {
          let owner;
          try { owner = parseBrokerJson(readPrivateFile(files.descriptor, identity).toString('utf8')); }
          catch (readError) { if (readError.code !== 'ENOENT') throw error; }
          if (!owner || owner.pid !== hello.brokerPid || owner.processStarted !== hello.processStarted ||
              owner.brokerGeneration !== hello.bg) throw configConflict(hello, { differingKeys: ['controlRoot'] });
        }
        throw error;
      });
      if (registered.value?.frontendId !== registration.frontendId || !isGeneration(registered.value?.configRevision)) throw ipcUnavailable();
      connection.supportsIdleUpgrade = registered.value.supportsIdleUpgrade === true;
      connection.info = { brokerPid: hello.brokerPid, brokerGeneration: hello.bg, configRevision: registered.value.configRevision,
        pidNs: hello.pidNs, processStarted: hello.processStarted, ...versionInfo(registered.value.brokerVersion, zh) };
      if (role === 'frontend') {
        await rpc.request('subscribe', { topic: 'stop' }, {
          response: 'subscribed', timeout: budget(end), accept({ seq, stopGeneration, latched, cooldownUntilMs }) {
            setStop(connection, { seq, stopGeneration, latched, cooldownUntilMs });
          },
        });
        if (!connection.stop) throw ipcUnavailable();
        await rpc.request('subscribe', { topic: 'config' }, {
          response: 'subscribed', timeout: budget(end), accept({ seq, state }) {
            if (!Number.isSafeInteger(seq) || seq < 0 || !isGeneration(state?.revision)) return rpc.close();
            connection.configSeq = seq;
            connection.config = state;
          },
        });
        if (!connection.config) throw ipcUnavailable();
      }
      connection.heartbeatSeq = 0;
      connection.liveness = setTimeout(() => rpc.close(), hello.heartbeatMs * 3).unref();
      connection.timer = setInterval(() => {
        try { rpc.send('heartbeat', { seq: ++connection.heartbeatSeq, lastStopSeq: connection.stop?.seq ?? 0 }); }
        catch { rpc.close(); }
      }, hello.heartbeatMs).unref();
      return connection;
    } catch (error) {
      rpc.close();
      error.launch = connection.launch;
      throw error;
    } finally {
      if (connecting === connection) connecting = undefined;
    }
  }

  async function ensure(end) {
    if (closed) throw disconnected();
    if (link) return link;
    if (attaching) return attaching;
    attaching = (async () => {
      await checkIdleUpgrade(end);
      for (let backoff = 25; budget(end) > 0 && !closed; backoff = Math.min(250, backoff * 2)) {
        try {
          const next = await handshake(end);
          if (closed) { next.rpc.close(); throw disconnected(); }
          if (fallback) {
            fallbackDraining = true;
            const drained = !fallbackRequests && await fallback.idle();
            if (!drained || fallbackRequests) {
              next.rpc.close();
              throw unavailable();
            }
            fallbackStop?.unsubscribe();
            fallbackConfig?.();
            const retired = fallback;
            fallback = undefined;
            fallbackStop = undefined;
            fallbackConfig = undefined;
            fallbackView = undefined;
            fallbackState = undefined;
            fallbackDraining = false;
            try { await retired.close(); }
            catch (error) { next.rpc.close(); throw error; }
          }
          if (closed) { next.rpc.close(); throw disconnected(); }
          link = next;
          previousBrokerPid = next.info.brokerPid;
          if (next.stop) for (const listener of stopListeners) listener(next.stop);
          if (next.config) for (const listener of configListeners) listener(next.config);
          return next;
        } catch (error) {
          if (!['WCU_BROKER_DISCONNECTED', 'WCU_BROKER_DEADLINE'].includes(error.code)) throw error;
          if (options.existingOnly) throw unavailable();
          if (error.launch) {
            const status = await Promise.race([error.launch, delay(budget(end), 'timeout', { ref: false })]);
            if (status === 'denied') throw ipcUnavailable();
            if (status === 'failed' && wslBridge(options)) throw unavailable();
            if (status === 'no-node' && role === 'frontend' && wslBridge(options) && !startup.windowsBrokerLauncher) {
              if (fallbackDraining) {
                if (fallbackRequests || !await fallback.idle()) throw unavailable();
                fallbackDraining = false;
              }
              if (!fallback) {
                fallback = createDirectAdapter(options);
                fallback.onDomainEvent((scope, event) => { for (const listener of events) listener(scope, event); });
                fallbackStop = await fallback.subscribeStop(view => {
                  fallbackView = view;
                  for (const listener of stopListeners) listener(view);
                });
                fallbackView ??= fallbackStop.snapshot;
                fallbackConfig = await fallback.subscribeConfig(state => {
                  fallbackState = state;
                  for (const listener of configListeners) listener(state);
                });
              }
              const notice = 'Windows Broker unavailable (no Windows Node >=22); using direct native arbitration';
              if (!startup.configNotices?.includes(notice)) startup.configNotices?.push(notice);
              return null;
            }
          }
          if (budget(end) > 0) await delay(Math.min(budget(end), backoff + Math.floor(Math.random() * 25)));
        }
      }
      throw unavailable();
    })().finally(() => { attaching = undefined; });
    return attaching;
  }

  async function ensureForRequest(end, signal) {
    const ready = Promise.withResolvers();
    const abort = () => ready.reject(brokerError('COMPUTER_USE_CANCELLED'));
    const timer = setTimeout(() => ready.reject(deadlineError()), budget(end));
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (signal?.aborted) abort();
      else ensure(Math.min(end, performance.now() + attachLimit())).then(ready.resolve, ready.reject);
      return await ready.promise;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  return {
    async attach({ deadlineMonoMs = Infinity, signal } = {}) {
      const end = Math.min(performance.now() + attachLimit(), deadlineMonoMs);
      const active = await ensureForRequest(end, signal);
      return active ? { ...active.info, configRevision: active.config?.revision ?? active.info.configRevision } : fallback.attach();
    },
    async subscribeStop(listener) {
      const active = fallback ? link : await ensure(performance.now() + startupLimit);
      const snapshot = active?.stop ?? (!active && fallbackView);
      if (!snapshot) throw disconnected();
      stopListeners.add(listener);
      return { snapshot, unsubscribe: () => stopListeners.delete(listener) };
    },
    async subscribeConfig(listener) {
      const active = fallback ? link : await ensure(performance.now() + startupLimit);
      const state = active?.config ?? (!active && fallbackState);
      if (!state) throw disconnected();
      listener(state);
      configListeners.add(listener);
      return () => configListeners.delete(listener);
    },
    onDomainEvent(listener) { events.add(listener); return () => events.delete(listener); },
    async request(domain, op, payload, ctx) {
      if (ctx.signal?.aborted) throw brokerError('COMPUTER_USE_CANCELLED');
      const end = ctx.deadlineMonoMs;
      if (!Number.isFinite(end) || budget(end) <= 0) throw deadlineError();
      const directRelease = fallback && ctx.brokerPid == null && domain === 'desktop' && op === 'lease.release';
      if (fallbackDraining && ctx.brokerPid === null && !directRelease) throw unavailable();
      const active = directRelease || fallback && ctx.brokerPid === null ? null : await ensureForRequest(end, ctx.signal);
      if (!active) {
        fallbackRequests++;
        try { return await fallback.request(domain, op, payload, ctx); }
        finally { fallbackRequests--; }
      }
      if (!active.stop) throw disconnected();
      if ((ctx.brokerGeneration !== undefined && ctx.brokerGeneration !== active.info.brokerGeneration) ||
          (ctx.brokerPid !== undefined && ctx.brokerPid !== active.info.brokerPid)) {
        throw brokerError('WCU_BROKER_STALE_GENERATION', undefined, { retryable: true });
      }
      const discovery = isDomainDiscovery(domain, op, payload);
      if (!discovery && active.stop.stopGeneration !== ctx.stopGeneration) throw stopError();
      const { principal, connectionId, browserSession, requestId, turnId, trustedTurn, stopGeneration, configRevision, deadlineMs } = ctx;
      const signal = discovery ? ctx.signal : ctx.signal ? AbortSignal.any([ctx.signal, active.stopController.signal]) : active.stopController.signal;
      const { value } = await active.rpc.request('request', {
        domain, op, scope: { principal, connectionId, browserSession }, requestId, turnId, trustedTurn, stopGeneration,
        configRevision, deadlineMs, remainingMs: budget(end), payload,
      }, { timeout: budget(end), signal });
      return value;
    },
    async closeScope(scope, reason) {
      if (fallback) await fallback.closeScope(scope, reason);
      if (link) await link.rpc.request('closeScope', { scope, reason });
    },
    async diagnostics() {
      const active = await ensure(performance.now() + startupLimit);
      return active ? { ...(await active.rpc.request('status')).value, ...versionInfo(active.info.brokerVersion, zh) } : fallback.diagnostics();
    },
    async upgradeIfIdle(expected, end = performance.now() + startupLimit) {
      if (role !== 'local-management' || !options.existingOnly) return { closed: false };
      const active = await ensure(end);
      if (!active.supportsIdleUpgrade || active.info.versionStatus !== 'older' ||
          active.info.brokerPid !== expected.pid || active.info.processStarted !== expected.processStarted ||
          active.info.brokerGeneration !== expected.brokerGeneration || active.info.brokerVersion !== expected.brokerVersion) {
        return { closed: false };
      }
      return (await active.rpc.request('shutdown', { reason: 'idle-upgrade', clientVersion: brokerPackageVersion },
        { timeout: budget(end) })).value;
    },
    async shutdown() {
      const active = await ensure(performance.now() + startupLimit);
      // The broker acknowledges only after draining all scopes and closing
      // managed browsers. This can outlast a connection handshake on Windows.
      return (await active.rpc.request('shutdown', { reason: 'user-request' }, { timeout: 20000 })).value;
    },
    async revokePrincipal(principal) {
      const active = await ensure(performance.now() + startupLimit);
      return (await active.rpc.request('revokePrincipal', { principal, reason: 'revoked' })).value;
    },
    async close() {
      closed = true;
      connecting?.rpc.close();
      link?.rpc.close();
      fallbackStop?.unsubscribe();
      fallbackConfig?.();
      await fallback?.close();
      stopListeners.clear();
      configListeners.clear();
      events.clear();
    },
  };
}

export function createDirectAdapter(options) {
  let local;
  let closed = false;
  const events = new Set();
  const get = () => {
    if (closed) throw disconnected();
    return local ??= import('./broker.mjs').then(module => module.createLocalDomainAdapter(options)).then(adapter => {
      for (const entry of events) entry.unsubscribe ??= adapter.onDomainEvent(entry.listener);
      return adapter;
    });
  };
  return {
    async attach() { return (await get()).attach(); },
    async subscribeStop(listener) { return (await get()).subscribeStop(listener); },
    async subscribeConfig(listener) { return (await get()).subscribeConfig(listener); },
    onDomainEvent(listener) {
      const entry = { listener, unsubscribe: null };
      events.add(entry);
      if (local) local.then(adapter => {
        if (events.has(entry)) entry.unsubscribe ??= adapter.onDomainEvent(listener);
      }).catch(() => {});
      return () => { events.delete(entry); entry.unsubscribe?.(); };
    },
    async request(domain, op, payload, ctx) { return (await get()).request(domain, op, payload, ctx); },
    async closeScope(scope, reason) { if (local) await (await local).closeScope(scope, reason); },
    async diagnostics() { return (await get()).diagnostics(); },
    async idle() { return (await get()).idle(); },
    async close() {
      closed = true;
      for (const entry of events) entry.unsubscribe?.();
      events.clear();
      if (local) await (await local).close();
    },
  };
}
