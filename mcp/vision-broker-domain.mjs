import { randomUUID } from 'node:crypto';
import { readFile, rmdir, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { brokerError, sameScope } from './broker-protocol.mjs';
import {
  DEFAULT_VISION_IDLE_MS,
  DEFAULT_VISION_MAX_WAITERS,
  LocalVisualParser,
  MAX_VISION_INFERENCE_MS,
  MAX_VISION_PNG_BYTES,
  decodeVisionPngBase64,
  validatePngBytes,
  validateVisionRegion,
  visionModels,
  visionPython,
} from './visual-controls.mjs';

export const VISION_ERROR_CODES = Object.freeze({
  DISABLED: 'WCU_VISION_DISABLED',
  INVALID_ARGS: 'WCU_VISION_INVALID_ARGS',
  INVALID_REGION: 'WCU_VISION_INVALID_REGION',
  INVALID_IMAGE: 'WCU_VISION_INVALID_IMAGE',
  INVALID_IMAGE_REF: 'WCU_VISION_INVALID_IMAGE_REF',
  IMAGE_STORE_FULL: 'WCU_VISION_IMAGE_STORE_FULL',
  QUEUE_FULL: 'WCU_VISION_QUEUE_FULL',
  TIMEOUT: 'WCU_VISION_TIMEOUT',
  PARSER_ERROR: 'WCU_VISION_PARSER_ERROR',
  CLOSED: 'WCU_VISION_CLOSED',
});

const DEFAULT_IMAGE_TTL_MS = 120_000;
const MAX_IMAGE_TTL_MS = MAX_VISION_INFERENCE_MS;
const DEFAULT_MAX_STAGED_IMAGES = 32;
const DEFAULT_MAX_STAGED_BYTES = 128 * 1024 * 1024;
const DEFAULT_SWEEP_INTERVAL_MS = 2_000;
const MAX_KNOWN_CONTROLS = 1024;
const MAX_WORDS = 1024;
const IMAGE_REF_PATTERN = /^imgref-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_MODES = new Set(['auto', 'explicit']);
const VALID_DEVICES = new Set(['auto', 'cpu', 'cuda']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneScope(scope) {
  return {
    principal: scope?.principal ?? null,
    connectionId: scope?.connectionId ?? null,
    browserSession: scope?.browserSession ?? null,
  };
}

function domainError(code, message, options) {
  const text = message && !String(message).startsWith(`${code}:`) ? `${code}: ${message}` : (message ?? code);
  return brokerError(code, text, options);
}

function validateBackendKey(value) {
  if (typeof value !== 'string') {
    throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'backendKey must be a non-empty string.');
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\0\r\n]/.test(trimmed)) {
    throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'backendKey is empty or contains invalid characters.');
  }
  return trimmed;
}

function validateBounds(bounds) {
  if (!isPlainObject(bounds)) {
    throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'bounds must be an object with finite x, y, width, height.');
  }
  const { x, y, width, height } = bounds;
  if (![x, y, width, height].every(n => typeof n === 'number' && Number.isFinite(n)) || width <= 0 || height <= 0) {
    throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'bounds must have finite coordinates and positive width/height.');
  }
  return { x, y, width, height };
}

function validateImageScale(imageScale) {
  if (typeof imageScale !== 'number' || !Number.isFinite(imageScale) || imageScale <= 0) {
    throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'imageScale must be a positive finite number.');
  }
  return imageScale;
}

function validateMode(mode) {
  if (mode === undefined) return 'auto';
  if (typeof mode !== 'string' || !VALID_MODES.has(mode)) {
    throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'mode must be "auto" or "explicit".');
  }
  return mode;
}

function validateBoxTuple(box, label) {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(n => typeof n === 'number' && Number.isFinite(n))) {
    throw domainError(VISION_ERROR_CODES.INVALID_ARGS, `${label} must be a 4-number array [left, top, right, bottom].`);
  }
  if (box[0] > box[2] || box[1] > box[3]) {
    throw domainError(VISION_ERROR_CODES.INVALID_ARGS, `${label} coordinates must satisfy left <= right and top <= bottom.`);
  }
  return [box[0], box[1], box[2], box[3]];
}

function validateKnownControls(knownControls) {
  if (knownControls === undefined) return [];
  if (!Array.isArray(knownControls) || knownControls.length > MAX_KNOWN_CONTROLS) {
    throw domainError(VISION_ERROR_CODES.INVALID_ARGS, `knownControls must be an array of at most ${MAX_KNOWN_CONTROLS} boxes.`);
  }
  return knownControls.map((box, i) => validateBoxTuple(box, `knownControls[${i}]`));
}

function validateWords(words) {
  if (words === undefined) return [];
  if (!Array.isArray(words) || words.length > MAX_WORDS) {
    throw domainError(VISION_ERROR_CODES.INVALID_ARGS, `words must be an array of at most ${MAX_WORDS} entries.`);
  }
  return words.map((entry, i) => {
    if (!isPlainObject(entry) || typeof entry.text !== 'string') {
      throw domainError(VISION_ERROR_CODES.INVALID_ARGS, `words[${i}] must be an object with string text and 4-number box.`);
    }
    return {
      text: entry.text.slice(0, 512),
      box: validateBoxTuple(entry.box, `words[${i}].box`),
    };
  });
}

function resolveVisionRuntimeConfig(snapshot, baseEnv = process.env) {
  const config = snapshot?.config ?? {};
  const settings = snapshot?.settings ?? {};
  const env = { ...baseEnv, ...(snapshot?.env ?? {}) };
  const vision = isPlainObject(config.vision) ? config.vision : {};
  const concurrency = isPlainObject(config.concurrency) ? config.concurrency : {};

  const enabled = typeof vision.enabled === 'boolean'
    ? vision.enabled
    : Boolean(settings.visualControlsEnabled ?? false);

  const rawFallback = vision.fallbackMode ?? settings.visualFallbackMode ?? 'auto';
  if (!VALID_MODES.has(rawFallback)) {
    throw domainError(VISION_ERROR_CODES.INVALID_ARGS, `Invalid vision.fallbackMode: ${String(rawFallback)}`);
  }

  const rawDevice = vision.device ?? env.WCU_VISION_DEVICE ?? 'auto';
  if (typeof rawDevice !== 'string' || !VALID_DEVICES.has(rawDevice)) {
    throw domainError(VISION_ERROR_CODES.INVALID_ARGS, `Invalid vision.device: ${String(rawDevice)}`);
  }

  const configuredPython = typeof vision.python === 'string' && vision.python.trim()
    ? vision.python.trim()
    : (typeof settings.visualPython === 'string' && settings.visualPython.trim() ? settings.visualPython.trim() : undefined);
  const configuredModelDir = typeof vision.modelDir === 'string' && vision.modelDir.trim()
    ? vision.modelDir.trim()
    : undefined;
  const cacheDir = typeof vision.cacheDir === 'string' && vision.cacheDir.trim()
    ? vision.cacheDir.trim()
    : null;

  const python = visionPython(configuredPython, env);
  const models = visionModels(env, configuredModelDir) ?? configuredModelDir ?? null;

  const rawMaxWaiters = concurrency.visionMaxWaiters ?? vision.maxWaiters ?? DEFAULT_VISION_MAX_WAITERS;
  const maxWaiters = Number.isInteger(rawMaxWaiters) && rawMaxWaiters >= 1 && rawMaxWaiters <= 64
    ? rawMaxWaiters
    : DEFAULT_VISION_MAX_WAITERS;

  const rawIdleMs = vision.idleMs ?? DEFAULT_VISION_IDLE_MS;
  const idleMs = Number.isFinite(rawIdleMs) && rawIdleMs >= 0
    ? Math.min(rawIdleMs, MAX_VISION_INFERENCE_MS)
    : DEFAULT_VISION_IDLE_MS;

  return {
    enabled,
    fallbackMode: rawFallback,
    device: rawDevice,
    configuredPython,
    python,
    configuredModelDir,
    models,
    cacheDir,
    maxWaiters,
    idleMs,
    env,
  };
}

export function createHostImageStore({
  rootDir,
  now = () => performance.now(),
  maxEntries = DEFAULT_MAX_STAGED_IMAGES,
  maxTotalBytes = DEFAULT_MAX_STAGED_BYTES,
  defaultTtlMs = DEFAULT_IMAGE_TTL_MS,
  maxTtlMs = MAX_IMAGE_TTL_MS,
  sweepIntervalMs = DEFAULT_SWEEP_INTERVAL_MS,
} = {}) {
  const baseRoot = rootDir
    ? path.resolve(rootDir)
    : path.join(os.tmpdir(), `wcu-vision-images-${process.pid}-${randomUUID().slice(0, 8)}`);
  const entries = new Map();
  const staging = new Set();
  const deletions = new Set();
  let totalBytes = 0;
  let directoryWork = Promise.resolve();
  let closing;
  let dirCreated = false;
  let closed = false;
  let sweepTimer = null;

  function ensureSweepTimer() {
    if (sweepTimer || closed || entries.size === 0) return;
    sweepTimer = setInterval(() => {
      void sweepExpired();
    }, sweepIntervalMs);
    sweepTimer.unref();
  }

  function stopSweepTimerIfEmpty() {
    if (entries.size === 0 && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  const withDirectory = operation => {
    const work = directoryWork.then(operation);
    directoryWork = work.catch(() => {});
    return work;
  };
  const removeEmptyDirectory = () => withDirectory(async () => {
    if (!entries.size && !staging.size && !deletions.size && dirCreated) {
      await rmdir(baseRoot);
      dirCreated = false;
    }
  });

  async function removeEntry(entry) {
    if (!entries.delete(entry.ref)) return false;
    clearTimeout(entry.timer);
    entry.timer = null;
    stopSweepTimerIfEmpty();
    const removal = unlink(entry.filePath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    deletions.add(removal);
    try { await removal; }
    finally {
      deletions.delete(removal);
      totalBytes -= entry.bytes;
    }
    await removeEmptyDirectory();
    return true;
  }

  async function sweepExpired() {
    const current = now();
    const expired = [];
    for (const entry of entries.values()) {
      if (current >= entry.expiresMonoMs) {
        if (entry.inUseCount > 0) entry.pendingDelete = true;
        else expired.push(entry);
      }
    }
    if (expired.length) {
      await Promise.allSettled(expired.map(entry => removeEntry(entry)));
    }
    return expired.length;
  }

  function stage({ scope, ...input }) {
    if (closed) return Promise.reject(domainError(VISION_ERROR_CODES.CLOSED, 'Vision host image store is closed.'));
    // Register before asynchronous expiry or I/O so close can join every stage.
    const reservation = { scope: cloneScope(scope) };
    const work = Promise.resolve().then(() => writeStage(reservation, input));
    reservation.work = work.finally(async () => {
      staging.delete(reservation);
      await removeEmptyDirectory();
    });
    staging.add(reservation);
    return reservation.work;
  }

  async function writeStage(reservation, { bytes, width, height, sha256, ttlMs, consumeOnParse, signal }) {
    const assertLive = () => {
      if (closed || reservation.cancelled) throw domainError(VISION_ERROR_CODES.CLOSED, 'Vision host image scope is closed.');
      signal?.throwIfAborted();
    };
    await sweepExpired();
    assertLive();

    let validated = { bytes, width, height, sha256 };
    if (!Buffer.isBuffer(bytes) || !sha256 || !Number.isInteger(width) || !Number.isInteger(height)) {
      validated = validatePngBytes(bytes, { strictChunks: true });
    }
    if (validated.bytes.length > MAX_VISION_PNG_BYTES) {
      throw domainError(VISION_ERROR_CODES.INVALID_IMAGE, `PNG image exceeds ${MAX_VISION_PNG_BYTES} byte limit.`);
    }
    const reservedCount = [...staging].filter(stage => stage.reserved).length;
    if (entries.size + reservedCount >= maxEntries || totalBytes + validated.bytes.length > maxTotalBytes) {
      throw domainError(VISION_ERROR_CODES.IMAGE_STORE_FULL, 'Host vision image store capacity exceeded.');
    }

    let effectiveTtlMs = defaultTtlMs;
    if (ttlMs !== undefined) {
      if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'ttlMs must be a positive finite number.');
      }
      effectiveTtlMs = Math.min(Math.max(1, Math.floor(ttlMs)), maxTtlMs);
    }

    const ref = `imgref-${randomUUID()}`;
    const filePath = path.join(baseRoot, `${ref}.png`);
    reservation.reserved = true;
    totalBytes += validated.bytes.length;
    let written = false;
    try {
      const { ensurePrivateStorageDirectory, writePrivateFileAtomic } = await import('./mcp-http.mjs');
      await withDirectory(async () => {
        if (!dirCreated) {
          await ensurePrivateStorageDirectory(baseRoot);
          dirCreated = true;
        }
      });
      assertLive();
      await writePrivateFileAtomic(filePath, validated.bytes, { exclusive: true, verifyParent: true });
      written = true;
      assertLive();
    } catch (error) {
      if (written) await unlink(filePath).catch(() => {});
      totalBytes -= validated.bytes.length;
      throw error;
    }

    const createdMonoMs = now();
    const expiresMonoMs = createdMonoMs + effectiveTtlMs;
    const entry = {
      ref,
      filePath,
      scope: reservation.scope,
      bytes: validated.bytes.length,
      width: validated.width,
      height: validated.height,
      sha256: validated.sha256,
      createdMonoMs,
      expiresMonoMs,
      consumeOnParse: Boolean(consumeOnParse),
      inUseCount: 0,
      pendingDelete: false,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      if (entry.inUseCount > 0) entry.pendingDelete = true;
      else void removeEntry(entry).catch(() => {});
    }, effectiveTtlMs);
    entry.timer.unref();

    entries.set(ref, entry);
    reservation.reserved = false;
    ensureSweepTimer();

    return {
      imageRef: ref,
      bytes: entry.bytes,
      width: entry.width,
      height: entry.height,
      sha256: entry.sha256,
      expiresAt: Date.now() + effectiveTtlMs,
      ttlMs: effectiveTtlMs,
    };
  }

  async function acquire(ref, scope) {
    if (closed) throw domainError(VISION_ERROR_CODES.CLOSED, 'Vision host image store is closed.');
    await sweepExpired();
    if (closed) throw domainError(VISION_ERROR_CODES.CLOSED, 'Vision host image store is closed.');
    if (typeof ref !== 'string' || !IMAGE_REF_PATTERN.test(ref)) {
      throw domainError(VISION_ERROR_CODES.INVALID_IMAGE_REF, 'Malformed or unknown vision imageRef.');
    }
    const entry = entries.get(ref);
    if (!entry) {
      throw domainError(VISION_ERROR_CODES.INVALID_IMAGE_REF, 'Vision imageRef not found or expired.');
    }
    if (!sameScope(entry.scope, scope)) {
      throw brokerError('WCU_BROKER_SCOPE', 'WCU_BROKER_SCOPE: imageRef belongs to a different scope.');
    }
    if (now() >= entry.expiresMonoMs) {
      await removeEntry(entry);
      throw domainError(VISION_ERROR_CODES.INVALID_IMAGE_REF, 'Vision imageRef expired.');
    }

    entry.inUseCount++;
    let released = false;
    const release = async (forceDelete = false) => {
      if (released) return;
      released = true;
      entry.inUseCount = Math.max(0, entry.inUseCount - 1);
      if (forceDelete || entry.consumeOnParse || entry.pendingDelete || closed || now() >= entry.expiresMonoMs) {
        await removeEntry(entry);
      }
    };

    try {
      const bytes = await readFile(entry.filePath);
      const validated = validatePngBytes(bytes, { strictChunks: true });
      return {
        bytes: validated.bytes,
        width: validated.width,
        height: validated.height,
        sha256: validated.sha256,
        entry,
        release,
      };
    } catch (error) {
      await release(true);
      if (error?.code === 'ENOENT') {
        throw domainError(VISION_ERROR_CODES.INVALID_IMAGE_REF, 'Vision imageRef backing file is no longer available.');
      }
      if (error?.code === VISION_ERROR_CODES.INVALID_IMAGE) {
        throw domainError(VISION_ERROR_CODES.INVALID_IMAGE, error.message);
      }
      throw error;
    }
  }

  async function releaseRef(ref, scope) {
    if (typeof ref !== 'string' || !IMAGE_REF_PATTERN.test(ref)) {
      return false;
    }
    const entry = entries.get(ref);
    if (!entry) return false;
    if (!sameScope(entry.scope, scope)) {
      throw brokerError('WCU_BROKER_SCOPE', 'WCU_BROKER_SCOPE: imageRef belongs to a different scope.');
    }
    if (entry.inUseCount > 0) {
      entry.pendingDelete = true;
      return true;
    }
    return removeEntry(entry);
  }

  async function closeScope(scope) {
    const pending = [...staging].filter(stage => sameScope(stage.scope, scope));
    for (const stage of pending) stage.cancelled = true;
    const matched = [];
    for (const entry of entries.values()) {
      if (sameScope(entry.scope, scope)) {
        if (entry.inUseCount > 0) entry.pendingDelete = true;
        else matched.push(entry);
      }
    }
    await Promise.allSettled([...pending.map(stage => stage.work), ...matched.map(entry => removeEntry(entry))]);
    return matched.length;
  }

  function close() {
    closed = true;
    clearInterval(sweepTimer);
    sweepTimer = null;
    return closing ??= (async () => {
      await Promise.allSettled([...staging].map(stage => stage.work));
      await Promise.allSettled([...entries.values()].map(removeEntry));
      await Promise.allSettled([...deletions]);
      await removeEmptyDirectory();
    })();
  }

  return {
    rootDir: baseRoot,
    stage,
    acquire,
    releaseRef,
    closeScope,
    sweepExpired,
    close,
    dispose: close,
    count: () => entries.size,
    stats: () => ({
      count: entries.size,
      totalBytes,
      maxEntries,
      maxTotalBytes,
      dir: dirCreated ? baseRoot : null,
    }),
  };
}

function waitChildClose(child, timeoutMs = 2000) {
  if (!child || child.exitCode !== null || typeof child.once !== 'function') return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref();
    child.once('close', done);
    child.once('exit', done);
  });
}

function normalizeParseError(error) {
  if (!error) return domainError(VISION_ERROR_CODES.PARSER_ERROR, 'Visual parser failed.');
  if (error.code === VISION_ERROR_CODES.QUEUE_FULL ||
      error.code === VISION_ERROR_CODES.TIMEOUT ||
      error.code === VISION_ERROR_CODES.INVALID_IMAGE ||
      error.code === VISION_ERROR_CODES.INVALID_REGION ||
      error.code === VISION_ERROR_CODES.INVALID_IMAGE_REF ||
      error.code === VISION_ERROR_CODES.INVALID_ARGS ||
      error.code === VISION_ERROR_CODES.DISABLED ||
      error.code === VISION_ERROR_CODES.CLOSED ||
      error.code === 'WCU_BROKER_SCOPE' ||
      error.code === 'WCU_BROKER_DEADLINE' ||
      error.code === 'COMPUTER_USE_CANCELLED' ||
      error.code === 'COMPUTER_USE_STOPPED_BY_USER') {
    return error;
  }
  const message = String(error.message ?? error);
  if (message.includes('WCU_VISION_QUEUE_FULL')) return domainError(VISION_ERROR_CODES.QUEUE_FULL, message);
  if (message.includes('WCU_VISION_TIMEOUT')) return domainError(VISION_ERROR_CODES.TIMEOUT, message);
  if (message.includes('COMPUTER_USE_CANCELLED')) return brokerError('COMPUTER_USE_CANCELLED', message);
  if (message.includes('COMPUTER_USE_STOPPED_BY_USER')) return brokerError('COMPUTER_USE_STOPPED_BY_USER', message);
  return domainError(VISION_ERROR_CODES.PARSER_ERROR, message);
}

export async function createDomain(services, options = {}) {
  const now = typeof services?.now === 'function' ? () => services.now() : () => performance.now();
  const baseEnv = options.env ?? process.env;
  let committed = resolveVisionRuntimeConfig(services?.config?.current?.(), baseEnv);
  let pendingRestartRequired = [];
  let closed = false;
  let closingPromise = null;

  const imageStoreRoot = options.imageStoreDir ?? (
    services?.paths?.controlRoot
      ? path.join(services.paths.controlRoot, 'vision-images', `${process.pid}-${randomUUID().slice(0, 8)}`)
      : undefined
  );
  const imageStore = createHostImageStore({
    rootDir: imageStoreRoot,
    now,
    ...(options.imageStore ?? {}),
  });

  // One serial parser + bounded FIFO queue per real backendKey.
  // Pure pixel computation runs completely outside services.desktop.
  const backends = new Map();

  function getOrCreateBackend(backendKey) {
    let entry = backends.get(backendKey);
    if (!entry) {
      const parser = new LocalVisualParser(committed.configuredPython, {
        env: committed.env,
        models: committed.models ?? undefined,
        device: committed.device,
        cacheDir: committed.cacheDir ?? undefined,
        maxWaiters: options.maxWaiters ?? committed.maxWaiters,
        idleMs: options.idleMs ?? committed.idleMs,
        ...(options.run ? { run: options.run } : {}),
        ...(options.worker ? { worker: options.worker } : {}),
      });
      entry = {
        backendKey,
        parser,
        activeJobs: new Set(),
        reservedWaiters: 0,
      };
      backends.set(backendKey, entry);
    }
    return entry;
  }

  function configureAllBackends(nextConfig) {
    for (const entry of backends.values()) {
      entry.parser.configure({
        python: nextConfig.configuredPython,
        models: nextConfig.models ?? undefined,
        device: nextConfig.device,
        cacheDir: nextConfig.cacheDir ?? undefined,
        env: nextConfig.env,
        maxWaiters: options.maxWaiters ?? nextConfig.maxWaiters,
        idleMs: options.idleMs ?? nextConfig.idleMs,
      });
    }
  }

  const unsubscribeConfig = services?.config?.subscribe?.(snapshot => {
    if (closed) return;
    try {
      const next = resolveVisionRuntimeConfig(snapshot, baseEnv);
      committed = next;
      configureAllBackends(committed);
    } catch {
      // Broker guards committed snapshots; ignore malformed observer notifications.
    }
  });

  function snapshotStatus() {
    let running = false;
    let queued = 0;
    let parserGeneration = 0;
    let activeJobs = 0;
    for (const entry of backends.values()) {
      const st = entry.parser.status();
      if (st.running) running = true;
      queued += st.queued;
      if (st.parserGeneration > parserGeneration) parserGeneration = st.parserGeneration;
      activeJobs += entry.activeJobs.size;
    }
    return {
      running,
      queued,
      parserGeneration,
      retainedResources: activeJobs + queued + imageStore.count(),
    };
  }

  async function prepareParse(payload, ctx) {
    if (!committed.enabled) {
      throw domainError(VISION_ERROR_CODES.DISABLED, 'Local visual controls are disabled in settings.');
    }
    if (!isPlainObject(payload)) {
      throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'parse payload must be an object.');
    }
    const backendKey = validateBackendKey(payload.backendKey);
    const bounds = validateBounds(payload.bounds);
    const imageScale = validateImageScale(payload.imageScale);
    const mode = validateMode(payload.mode);
    const knownControls = validateKnownControls(payload.knownControls);
    const words = validateWords(payload.words);

    const scope = cloneScope(ctx);
    let imageData;
    let releaseImageRef = null;
    if (isPlainObject(payload.image) && payload.image.kind === 'base64') {
      imageData = decodeVisionPngBase64(payload.image.data, { strictChunks: true });
    } else if (isPlainObject(payload.image) && payload.image.kind === 'imageRef') {
      const ref = payload.image.ref ?? payload.image.imageRef;
      const acquired = await imageStore.acquire(ref, scope);
      imageData = acquired;
      releaseImageRef = acquired.release;
    } else if (payload.image === undefined && typeof payload.imageRef === 'string') {
      const acquired = await imageStore.acquire(payload.imageRef, scope);
      imageData = acquired;
      releaseImageRef = acquired.release;
    } else {
      throw domainError(VISION_ERROR_CODES.INVALID_IMAGE, 'image must be { kind: "base64", data } or { kind: "imageRef", ref }.');
    }

    let region;
    try {
      region = validateVisionRegion(payload.region, {
        imageWidth: imageData.width,
        imageHeight: imageData.height,
      });
    } catch (error) {
      await releaseImageRef?.(false);
      throw error;
    }

    if (Number.isFinite(ctx?.deadlineMonoMs) && ctx.deadlineMonoMs <= now()) {
      await releaseImageRef?.(false);
      throw brokerError('WCU_BROKER_DEADLINE', 'WCU_BROKER_DEADLINE: vision request deadline expired.');
    }
    if (ctx?.signal?.aborted) {
      await releaseImageRef?.(false);
      throw ctx.signal.reason ?? brokerError('COMPUTER_USE_CANCELLED');
    }

    const backend = getOrCreateBackend(backendKey);
    const maxWaiters = backend.parser.maxWaiters;
    const isBusy = Boolean(backend.parser.pending || backend.parser.stopping || backend.reservedWaiters > 0);
    if (isBusy && (backend.parser.queue.length + backend.reservedWaiters) >= maxWaiters + (backend.parser.pending ? 0 : 1)) {
      await releaseImageRef?.(false);
      throw domainError(VISION_ERROR_CODES.QUEUE_FULL, `Visual queue for backend "${backendKey}" is full (maxWaiters=${maxWaiters}).`);
    }

    let released = false;
    let reserved = true;
    backend.reservedWaiters++;
    const releaseReservation = () => {
      if (!reserved) return;
      reserved = false;
      backend.reservedWaiters = Math.max(0, backend.reservedWaiters - 1);
    };

    let jobRecord = null;
    return {
      async invoke() {
        if (closed) throw domainError(VISION_ERROR_CODES.CLOSED, 'Vision domain is closed.');
        const controller = new AbortController();
        const externalSignal = ctx?.signal;
        const onExternalAbort = () => controller.abort(externalSignal.reason ?? brokerError('COMPUTER_USE_CANCELLED'));
        if (externalSignal) {
          if (externalSignal.aborted) {
            onExternalAbort();
          } else {
            externalSignal.addEventListener('abort', onExternalAbort, { once: true });
          }
        }
        jobRecord = { scope, controller, backendKey, mode, bounds, imageScale };
        backend.activeJobs.add(jobRecord);
        releaseReservation();
        try {
          const result = await backend.parser.parse(
            imageData.bytes,
            region,
            knownControls,
            words,
            {
              signal: controller.signal,
              deadlineMonoMs: ctx?.deadlineMonoMs,
              deadlineMs: ctx?.deadlineMs,
              scope,
            },
          );
          const device = result?.device === 'cuda' ? 'cuda' : 'cpu';
          const parserGeneration = Number.isSafeInteger(result?.parserGeneration) && result.parserGeneration > 0
            ? result.parserGeneration
            : backend.parser.status().parserGeneration;
          return {
            controls: Array.isArray(result?.controls) ? result.controls : [],
            device,
            parserGeneration,
          };
        } catch (error) {
          throw normalizeParseError(error);
        } finally {
          externalSignal?.removeEventListener('abort', onExternalAbort);
          backend.activeJobs.delete(jobRecord);
          jobRecord = null;
        }
      },
      async release() {
        if (released) return;
        released = true;
        releaseReservation();
        if (jobRecord) {
          backend.activeJobs.delete(jobRecord);
          jobRecord = null;
        }
        await releaseImageRef?.(false);
      },
    };
  }

  async function prepareStatus(payload) {
    if (payload !== undefined && payload !== null && !isPlainObject(payload)) {
      throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'status payload must be an object.');
    }
    const hasBackendKey = payload?.backendKey !== undefined;
    const backendKey = hasBackendKey ? validateBackendKey(payload.backendKey) : null;
    return {
      async invoke() {
        if (backendKey) {
          const entry = backends.get(backendKey);
          return entry
            ? entry.parser.status()
            : { running: false, queued: 0, parserGeneration: 0 };
        }
        const agg = snapshotStatus();
        const perBackend = {};
        for (const [key, entry] of backends) {
          perBackend[key] = entry.parser.status();
        }
        return {
          running: agg.running,
          queued: agg.queued,
          parserGeneration: agg.parserGeneration,
          backends: perBackend,
        };
      },
      async release() {},
    };
  }

  async function prepareHealth() {
    return {
      async invoke() {
        await imageStore.sweepExpired();
        const agg = snapshotStatus();
        const perBackend = {};
        for (const [key, entry] of backends) {
          perBackend[key] = {
            ...entry.parser.status(),
            active: entry.activeJobs.size,
          };
        }
        return {
          ok: !closed,
          enabled: committed.enabled,
          fallbackMode: committed.fallbackMode,
          device: committed.device,
          python: committed.python,
          models: committed.models,
          cacheDir: committed.cacheDir,
          maxWaiters: options.maxWaiters ?? committed.maxWaiters,
          idleMs: options.idleMs ?? committed.idleMs,
          running: agg.running,
          queued: agg.queued,
          parserGeneration: agg.parserGeneration,
          retainedResources: agg.retainedResources,
          backends: perBackend,
          imageStore: imageStore.stats(),
          restartRequired: [...pendingRestartRequired],
        };
      },
      async release() {},
    };
  }

  async function prepareImageStage(payload, ctx) {
    if (!committed.enabled) {
      throw domainError(VISION_ERROR_CODES.DISABLED, 'Local visual controls are disabled in settings.');
    }
    if (!isPlainObject(payload)) {
      throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'image.stage payload must be an object.');
    }
    const validated = decodeVisionPngBase64(payload.data, { strictChunks: true });
    if (payload.ttlMs !== undefined && (typeof payload.ttlMs !== 'number' || !Number.isFinite(payload.ttlMs) || payload.ttlMs <= 0)) {
      throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'ttlMs must be a positive finite number.');
    }
    if (payload.consumeOnParse !== undefined && typeof payload.consumeOnParse !== 'boolean') {
      throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'consumeOnParse must be a boolean.');
    }
    const scope = cloneScope(ctx);
    return {
      async invoke() {
        if (closed) throw domainError(VISION_ERROR_CODES.CLOSED, 'Vision domain is closed.');
        return imageStore.stage({
          bytes: validated.bytes,
          width: validated.width,
          height: validated.height,
          sha256: validated.sha256,
          scope,
          signal: ctx.signal,
          ttlMs: payload.ttlMs,
          consumeOnParse: payload.consumeOnParse === true,
        });
      },
      async release() {},
    };
  }

  async function prepareImageRelease(payload, ctx) {
    if (!isPlainObject(payload) || typeof payload.imageRef !== 'string') {
      throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'image.release requires a string imageRef.');
    }
    const scope = cloneScope(ctx);
    return {
      async invoke() {
        const released = await imageStore.releaseRef(payload.imageRef, scope);
        return { released };
      },
      async release() {},
    };
  }

  async function prepare(op, payload, ctx) {
    if (closed) throw domainError(VISION_ERROR_CODES.CLOSED, 'Vision domain is closed.');
    switch (op) {
      case 'parse': return prepareParse(payload, ctx);
      case 'status': return prepareStatus(payload);
      case 'health': return prepareHealth();
      case 'image.stage': return prepareImageStage(payload, ctx);
      case 'image.release': return prepareImageRelease(payload, ctx);
      default:
        throw brokerError('WCU_BROKER_OPERATION', `Unknown vision domain operation: ${String(op)}`);
    }
  }

  async function applyConfig(next) {
    if (closed) return { restartRequired: [] };
    const candidate = resolveVisionRuntimeConfig(next, baseEnv);
    const restartRequired = [];
    if (candidate.enabled !== committed.enabled) {
      restartRequired.push('vision.enabled');
    }
    if (candidate.fallbackMode !== committed.fallbackMode && (committed.enabled || candidate.enabled)) {
      restartRequired.push('vision.fallbackMode');
    }
    restartRequired.sort();

    // Hot-apply worker execution parameters immediately; keep restart-required
    // tool-schema keys at their previously committed values until restart.
    const effective = {
      ...candidate,
      enabled: restartRequired.includes('vision.enabled') ? committed.enabled : candidate.enabled,
      fallbackMode: restartRequired.includes('vision.fallbackMode') ? committed.fallbackMode : candidate.fallbackMode,
    };
    committed = effective;
    pendingRestartRequired = restartRequired;
    configureAllBackends(committed);
    return { restartRequired };
  }

  async function closeScope(scope, reason = 'Scope closed') {
    const cancelError = brokerError('COMPUTER_USE_CANCELLED', `COMPUTER_USE_CANCELLED: ${String(reason)}`);
    for (const entry of backends.values()) {
      for (const job of entry.activeJobs) {
        if (sameScope(job.scope, scope)) {
          job.controller.abort(cancelError);
        }
      }
      entry.parser.cancelScope(jobScope => sameScope(jobScope, scope), cancelError);
    }
    await imageStore.closeScope(scope);
  }

  function close() {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      closed = true;
      unsubscribeConfig?.();
      const closeError = domainError(VISION_ERROR_CODES.CLOSED, 'Vision domain closed.');
      const exits = [];
      for (const entry of backends.values()) {
        for (const job of entry.activeJobs) {
          job.controller.abort(closeError);
        }
        entry.activeJobs.clear();
        const child = entry.parser.child;
        if (child) exits.push(waitChildClose(child));
        entry.parser.close(closeError);
      }
      backends.clear();
      await Promise.allSettled(exits);
      await imageStore.close();
      if (services?.paths?.controlRoot && !options.imageStoreDir) {
        await rmdir(path.join(services.paths.controlRoot, 'vision-images')).catch(() => {});
      }
    })();
    return closingPromise;
  }

  return {
    prepare,
    applyConfig,
    closeScope,
    snapshot: snapshotStatus,
    close,
    dispose: close,
  };
}

// Adapter for D1 / VisualControls callers that routes VisualControls.parse()
// through the Broker vision domain (with inline base64 or host imageRef).
export function createBrokerVisionParser({
  adapter,
  backendKey = 'local-windows',
  getContext,
  useImageRef = false,
  imageRefTtlMs = DEFAULT_IMAGE_TTL_MS,
} = {}) {
  if (!adapter || typeof adapter.request !== 'function') {
    throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'createBrokerVisionParser requires a Broker adapter with request().');
  }
  const normalizedBackendKey = validateBackendKey(backendKey);

  return {
    backendKey: normalizedBackendKey,
    async parse(image, region, controls, words, request = {}) {
      const ctx = typeof getContext === 'function' ? await getContext(request) : request?.brokerContext;
      if (!ctx) {
        throw domainError(VISION_ERROR_CODES.INVALID_ARGS, 'Missing Broker RequestContext for vision parse.');
      }
      const bytes = Buffer.isBuffer(image) ? image : Buffer.from(image);
      const base64 = bytes.toString('base64');
      let imagePayload = { kind: 'base64', data: base64 };
      let stagedRef = null;
      if (useImageRef) {
        const staged = await adapter.request('vision', 'image.stage', {
          data: base64,
          ttlMs: imageRefTtlMs,
          consumeOnParse: true,
        }, ctx);
        stagedRef = staged.imageRef;
        imagePayload = { kind: 'imageRef', ref: stagedRef };
      }
      const payload = {
        backendKey: request?.backendKey || normalizedBackendKey,
        image: imagePayload,
        bounds: request?.bounds ?? { x: 0, y: 0, width: 1, height: 1 },
        imageScale: request?.imageScale ?? 1,
        ...(region ? { region } : {}),
        knownControls: Array.isArray(controls) ? controls : [],
        words: Array.isArray(words) ? words : [],
        mode: request?.mode === 'explicit' ? 'explicit' : 'auto',
      };
      try {
        return await adapter.request('vision', 'parse', payload, ctx);
      } catch (error) {
        if (stagedRef) {
          await adapter.request('vision', 'image.release', { imageRef: stagedRef }, ctx).catch(() => {});
        }
        throw error;
      }
    },
    async status(ctx) {
      return adapter.request('vision', 'status', { backendKey: normalizedBackendKey }, ctx);
    },
    async health(ctx) {
      return adapter.request('vision', 'health', {}, ctx);
    },
  };
}
