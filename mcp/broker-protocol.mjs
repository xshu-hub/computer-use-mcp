import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { windowsPath } from './data-paths.mjs';

export const BROKER_FRAME_BYTES = 36 * 1024 * 1024;
export const CONTROL_FRAME_BYTES = 256 * 1024;
const invalidUnicode = /[\uD800-\uDFFF]/u;

// Capture the package at module load. A global npm upgrade can replace the
// files while the old process is still running. Wire protocol v1 is separate.
export const brokerPackageVersion = (() => {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? null; }
  catch { return null; }
})();

export function brokerVersionStatus(running, client = brokerPackageVersion) {
  if (typeof running !== 'string' || !running || typeof client !== 'string' || !client) return 'unknown';
  if (running === client) return 'current';
  // Only stable numeric releases have an automatic upgrade order.
  const release = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
  if (!release.test(running) || !release.test(client)) return 'different';
  const a = running.split('.').map(Number), b = client.split('.').map(Number);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? 'older' : 'newer';
  return 'different';
}

// Only encoding failures are guaranteed to happen before any bytes are sent.
class FrameEncodingError extends Error {}

// RFC 8785 uses the ECMAScript number representation and UTF-16 key order.
export function canonicalJson(value, depth = 0) {
  if (depth > 128) throw new FrameEncodingError('Broker JSON nesting limit exceeded');
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value === 'string' && !invalidUnicode.test(value)) return JSON.stringify(value);
  const nested = item => canonicalJson(item, depth + 1);
  if (Array.isArray(value)) return '[' + Array.from(value, nested).join(',') + ']';
  if (value && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    return '{' + Object.keys(value).sort().map(key => nested(key) + ':' + nested(value[key])).join(',') + '}';
  }
  throw new FrameEncodingError('Invalid broker JSON value');
}

export function parseBrokerJson(source) {
  const value = JSON.parse(source);
  // JSON.parse validates grammar but collapses duplicate keys, including escaped
  // aliases. Walk the original token stream before trusting any binding.
  const tokens = /["{}\[\],:]|[^\s"{}\[\],:]+/g;
  const quoted = /["\\]/g;
  const stack = [];
  const keySuffix = /\s*:/y;
  for (let match; (match = tokens.exec(source));) {
    const token = match[0];
    if (token === '"') {
      quoted.lastIndex = match.index + 1;
      while (quoted.exec(source)[0] === '\\') quoted.lastIndex++;
      const bare = source.slice(match.index + 1, quoted.lastIndex - 1);
      const decoded = bare.includes('\\') ? JSON.parse('"' + bare + '"') : bare;
      if (invalidUnicode.test(decoded)) throw new Error('Invalid broker Unicode value');
      keySuffix.lastIndex = tokens.lastIndex = quoted.lastIndex;
      if (keySuffix.test(source)) {
        const keys = stack.at(-1);
        if (keys.has(decoded)) throw new Error('Duplicate broker JSON key');
        keys.add(decoded);
      }
    } else if (token === '{' || token === '[') {
      if (stack.length >= 128) throw new FrameEncodingError('Broker JSON nesting limit exceeded');
      stack.push(token === '{' ? new Set() : null);
    } else if (token === '}' || token === ']') {
      stack.pop();
    } else if (/^[-0-9]/.test(token) && !Number.isFinite(Number(token))) {
      throw new Error('Invalid broker number');
    }
  }
  return value;
}

export function encodeBrokerFrame(frame) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new TypeError('Broker frame must be an object');
  const bytes = Buffer.from(canonicalJson(frame) + '\n');
  if (bytes.length > BROKER_FRAME_BYTES) throw new FrameEncodingError('Broker frame exceeds byte limit');
  return bytes;
}

// A bad result belongs to one request. Keep the channel and its other
// in-flight tasks alive. Never resend an operation or retry a transport write.
export function sendBrokerResponse(wire, frame) {
  try { wire.send(frame); }
  catch (error) {
    if (!(error instanceof FrameEncodingError) || (frame.type !== 'result' && frame.type !== 'error')) throw error;
    const dispatch = frame.type === 'result' ? 'started' : frame.error.dispatch;
    wire.send({
      v: frame.v, bg: frame.bg, type: 'error', rid: frame.rid,
      error: {
        code: 'WCU_BROKER_OPERATION_FAILED', message: 'Broker could not encode the response. Check the operation before retrying.',
        dispatch, retryable: false,
      },
    });
  }
}

export function createBrokerFrameReader({ maxFrameBytes = BROKER_FRAME_BYTES, onInvalidFrame } = {}, onFrame, onError) {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 2) throw new TypeError('Invalid broker frame limit');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let parts = [];
  let length = 0;
  let ended = false;
  function fail(error) {
    ended = true;
    parts = [];
    onError(error);
  }
  return {
    push(bytes) {
      const chunk = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      for (let offset = 0; !ended && offset < chunk.length;) {
        const lf = chunk.indexOf(10, offset);
        const part = chunk.subarray(offset, lf === -1 ? chunk.length : lf);
        length += part.length;
        if (length + 1 > maxFrameBytes) return fail(new Error('Broker frame exceeds byte limit'));
        if (part.length) parts.push(part);
        if (lf === -1) return;
        let source;
        try {
          source = decoder.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts, length));
        } catch (error) { return fail(error); }
        parts = [];
        length = 0;
        try {
          const frame = parseBrokerJson(source);
          if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Broker frame must be an object');
          onFrame(frame);
        } catch (error) { if (!onInvalidFrame?.(source)) return fail(error); }
        offset = lf + 1;
      }
    },
    end() {
      if (!ended && length) fail(new Error('Incomplete broker frame'));
      ended = true;
    },
  };
}

export const sha256 = value => createHash('sha256').update(canonicalJson(value)).digest('hex');
export const isHex = (value, size) => typeof value === 'string' && value.length === size && /^[0-9a-f]+$/.test(value);
export const isId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
export const isGeneration = value => Number.isSafeInteger(value) && value > 0;
export const isRpcId = value => typeof value === 'string' || typeof value === 'number' && Number.isFinite(value);
export const sameScope = (a, b) => a?.principal === b?.principal && a?.connectionId === b?.connectionId &&
  a?.browserSession === b?.browserSession;
export const ownsScope = (owner, scope) => scope?.principal === owner.principal && scope?.connectionId === owner.connectionId &&
  (scope.browserSession === null || typeof scope.browserSession === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(scope.browserSession));

export function brokerError(code, message = code, { dispatch = 'not-started', retryable = false, details } = {}) {
  return Object.assign(new Error(message), { code, dispatch, retryable, ...(details === undefined ? {} : { details }) });
}

export function registrationMac(key, properties) {
  const { bg, identityKey, nonce, role, frontendId, pid, pidNs, processStarted, transport, principal, connectionId,
    fingerprint, keyHashes, explicitSharedKeys, expiresAt } = properties;
  return createHmac('sha256', key).update('wcu-broker-register-v1\n').update(canonicalJson({
    bg, identityKey, nonce, role, frontendId, pid, pidNs, processStarted, transport, principal, connectionId,
    fingerprint, keyHashes, explicitSharedKeys, expiresAt,
  })).digest('hex');
}

export function validSecret(actual, expected, format) {
  return typeof actual === 'string' && format.test(actual) && actual.length === expected.length &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

const sharedRoots = new Set(['computerUseEnabled', 'desktopTarget', 'workMode', 'vision', 'browser',
  'concurrency', 'privacy', 'policy', 'guard', 'overlay', 'indicator', 'failsafe', 'locale', 'controlRoot', 'nativeCacheDir']);
const frontendKeys = new Set(['concurrency.brokerMode', 'concurrency.defaultBrowserSession', 'browser.first', 'browser.session',
  'browser.defaultSession', 'browser.wsl', 'browser.wslg', 'browser.linux']);
const windowsPaths = new Set(['browser.path', 'browser.profileDir', 'browser.downloadsDir', 'browser.allowedFileRoots',
  'browser.allowedUploadRoots', 'vision.python', 'vision.modelDir', 'vision.cacheDir', 'guard.hostExecutable',
  'controlRoot', 'nativeCacheDir']);
const secretKey = /(?:secret|password|token|credential|apikey|bearer|cdpUrl|bidiUrl)$/i;

export function configLeaves(value, prefix = '', out = new Map()) {
  for (const [key, item] of Object.entries(value ?? {})) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    const name = prefix ? prefix + '.' + key : key;
    if (item && typeof item === 'object' && !Array.isArray(item)) configLeaves(item, name, out);
    else out.set(name, item);
  }
  return out;
}

export function putConfigLeaf(target, name, item) {
  const pieces = name.split('.');
  if (pieces.some(key => ['__proto__', 'constructor', 'prototype'].includes(key))) throw new Error('Invalid config path');
  const key = pieces.pop();
  for (const piece of pieces) target = target[piece] ??= {};
  if (item === undefined) delete target[key];
  else target[key] = item;
}

export function projectBrokerConfig(snapshot, { identity, paths, key, explicitKeys = [], localBrowser = false } = {}) {
  const leaves = configLeaves({
    ...snapshot.config, workMode: snapshot.workMode, controlRoot: paths.controlRoot, nativeCacheDir: paths.nativeCacheDir,
  });
  const explicit = [...new Set(explicitKeys)].sort();
  const publicConfig = {};
  const binding = {};
  const keyHashes = {};
  const explicitSharedKeys = new Set(['controlRoot', 'nativeCacheDir']);
  for (const [name, input] of leaves) {
    if (input === undefined || !(sharedRoots.has(name.split('.')[0]) || name === 'control.stopShortcut') ||
      frontendKeys.has(name) || [...frontendKeys].some(root => name.startsWith(root + '.')) ||
      (localBrowser && /^browser\.(?:app|path|profileDir|downloadsDir|visible|bidiUrl)(?:\.|$)/.test(name))) continue;
    let value = input;
    const declared = explicit.some(parent => name === parent || name.startsWith(parent + '.'));
    if (declared) explicitSharedKeys.add(name);
    if (identity.platform === 'win32' && windowsPaths.has(name)) {
      const normalize = entry => {
        if (typeof entry !== 'string' || !entry || (!path.isAbsolute(entry) && !path.win32.isAbsolute(entry))) return entry;
        let native = windowsPath(entry, { env: snapshot.env });
        if (process.platform === 'win32') {
          try { native = realpathSync.native(native); } catch { /* the configured path may be created later */ }
        }
        return path.win32.normalize(native).toLowerCase();
      };
      value = Array.isArray(input) ? input.map(normalize) : normalize(input);
    }
    if (secretKey.test(name)) {
      value = createHmac('sha256', key).update('wcu-broker-config-v1\n' + name + '\n')
        .update(canonicalJson(value)).digest('hex');
    } else {
      putConfigLeaf(publicConfig, name, value);
    }
    putConfigLeaf(binding, name, value);
    keyHashes[name] = sha256(value);
  }
  return { fingerprint: sha256(binding), keyHashes, explicitSharedKeys: [...explicitSharedKeys].sort(), sharedConfig: publicConfig };
}
export function isDomainDiscovery(domain, op, payload) {
  if (domain === 'browser' && (op === 'health' || op === 'discovery.list')) return true;
  if (domain === 'vision' && (op === 'status' || op === 'health')) return true;
  return (domain === 'browser' || domain === 'desktop') && op === 'tool.call' &&
    ['health', 'list_windows'].includes(payload?.name);
}
