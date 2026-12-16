import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { crc32, inflateSync } from 'node:zlib';
import { resolveDataPaths } from './data-paths.mjs';

const workerFile = fileURLToPath(new URL('../scripts/visual-controls.py', import.meta.url));
const stale = (detail = 'observe the window again; its image, position or controls changed.') =>
  visionError('WCU_VISUAL_STALE', detail);
export const MAX_VISION_PNG_BYTES = 24 * 1024 * 1024;
export const MAX_VISION_PNG_PIXELS = 20_000_000;
export const MAX_VISION_INFERENCE_MS = 15 * 60_000;
export const DEFAULT_VISION_MAX_WAITERS = 8;
export const DEFAULT_VISION_IDLE_MS = 120_000;
export const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const maxPng = MAX_VISION_PNG_BYTES;
const visualMargin = 6;
const maxWorkerLineBytes = 512 * 1024;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function visionError(code, message = code) {
  const text = message === code || String(message).startsWith(`${code}:`) ? String(message) : `${code}: ${message}`;
  return Object.assign(new Error(text), { code });
}

export function validatePngBytes(input, { strictChunks = false } = {}) {
  const bytes = Buffer.isBuffer(input) ? input : (input instanceof Uint8Array ? Buffer.from(input.buffer, input.byteOffset, input.byteLength) : null);
  if (!bytes || bytes.length < 8) {
    throw visionError('WCU_VISION_INVALID_IMAGE', 'Image bytes must be a non-empty PNG buffer.');
  }
  if (bytes.length > MAX_VISION_PNG_BYTES) {
    throw visionError('WCU_VISION_INVALID_IMAGE', `PNG image exceeds ${MAX_VISION_PNG_BYTES} byte limit.`);
  }
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw visionError('WCU_VISION_INVALID_IMAGE', 'Image does not have a valid PNG signature.');
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (!strictChunks) {
    let width = null;
    let height = null;
    if (bytes.length >= 24 && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
      width = bytes.readUInt32BE(16);
      height = bytes.readUInt32BE(20);
    }
    return { bytes, width, height, sha256 };
  }
  if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') {
    throw visionError('WCU_VISION_INVALID_IMAGE', 'PNG image is missing a valid IHDR header.');
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  const compression = bytes[26];
  const filterMethod = bytes[27];
  const interlace = bytes[28];
  const validColorTypes = new Set([0, 2, 3, 4, 6]);
  const validBitDepths = new Set([1, 2, 4, 8, 16]);
  if (!width || !height || width * height > MAX_VISION_PNG_PIXELS || !validBitDepths.has(bitDepth) ||
      !validColorTypes.has(colorType) || compression !== 0 || filterMethod !== 0 || (interlace !== 0 && interlace !== 1)) {
    throw visionError('WCU_VISION_INVALID_IMAGE', 'PNG IHDR metadata is invalid or exceeds pixel bounds.');
  }
  let offset = 8;
  let seenIdat = false;
  let seenIend = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const next = offset + 12 + length;
    if (length > 0x7fffffff || next > bytes.length) {
      throw visionError('WCU_VISION_INVALID_IMAGE', 'PNG chunk is truncated or malformed.');
    }
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) {
      throw visionError('WCU_VISION_INVALID_IMAGE', 'PNG chunk type is invalid.');
    }
    const expectedCrc = bytes.readUInt32BE(next - 4);
    const actualCrc = crc32(bytes.subarray(offset + 4, next - 4)) >>> 0;
    if (actualCrc !== expectedCrc) {
      throw visionError('WCU_VISION_INVALID_IMAGE', `PNG ${type} chunk CRC mismatch.`);
    }
    if (type === 'IDAT') seenIdat = true;
    offset = next;
    if (type === 'IEND') {
      seenIend = true;
      break;
    }
  }
  if (!seenIdat || !seenIend) {
    throw visionError('WCU_VISION_INVALID_IMAGE', 'PNG image is incomplete (missing IDAT or IEND chunk).');
  }
  return { bytes, width, height, bitDepth, colorType, sha256 };
}

export function decodeVisionPngBase64(data, { strictChunks = true } = {}) {
  if (typeof data !== 'string' || data.length === 0) {
    throw visionError('WCU_VISION_INVALID_IMAGE', 'PNG image base64 payload must be a non-empty string.');
  }
  const normalized = data.replace(/[\r\n]/g, '');
  const maxEncoded = Math.ceil(MAX_VISION_PNG_BYTES / 3) * 4;
  if (normalized.length === 0 || normalized.length > maxEncoded || normalized.length % 4 !== 0 || !BASE64_PATTERN.test(normalized)) {
    throw visionError('WCU_VISION_INVALID_IMAGE', 'PNG image base64 payload is malformed or exceeds 24 MiB.');
  }
  const bytes = Buffer.from(normalized, 'base64');
  return validatePngBytes(bytes, { strictChunks });
}

export function validateVisionRegion(region, { imageWidth, imageHeight } = {}) {
  if (region === undefined || region === null) return null;
  if (!Array.isArray(region) || region.length !== 4) {
    throw visionError('WCU_VISION_INVALID_REGION', 'region must be a 4-number normalized rectangle [left, top, right, bottom].');
  }
  const [l, t, r, b] = region;
  if (![l, t, r, b].every(v => typeof v === 'number' && Number.isFinite(v))) {
    throw visionError('WCU_VISION_INVALID_REGION', 'region coordinates must be finite numbers.');
  }
  if (l < 0 || t < 0 || r > 1 || b > 1 || l >= r || t >= b) {
    throw visionError('WCU_VISION_INVALID_REGION', 'region must satisfy 0 <= left < right <= 1 and 0 <= top < bottom <= 1.');
  }
  if (Number.isInteger(imageWidth) && imageWidth > 0 && Number.isInteger(imageHeight) && imageHeight > 0) {
    const leftPx = Math.round(imageWidth * l);
    const topPx = Math.round(imageHeight * t);
    const rightPx = Math.round(imageWidth * r);
    const bottomPx = Math.round(imageHeight * b);
    if (leftPx >= rightPx || topPx >= bottomPx) {
      throw visionError('WCU_VISION_INVALID_REGION', 'region rounds to an empty pixel crop on the target image.');
    }
  }
  return [l, t, r, b];
}

function paeth(left, above, diagonal) {
  const estimate = left + above - diagonal;
  const a = Math.abs(estimate - left), b = Math.abs(estimate - above), c = Math.abs(estimate - diagonal);
  if (a <= b && a <= c) return left;
  return b <= c ? above : diagonal;
}

// PowerShell screenshots use non-interlaced 8-bit RGB/RGBA PNGs. Other
// encodings can still use the whole-image check. Bound the decompressed size
// independently of the capture's compressed-byte limit.
export function pngScanlines(bytes, { maxWidth = 1280, maxPixels = 8_000_000 } = {}) {
  if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const channels = bytes[25] === 6 ? 4 : bytes[25] === 2 ? 3 : 0;
  if (!width || width > maxWidth || !height || height > 16384 || !channels || bytes[24] !== 8 ||
      bytes[26] || bytes[27] || bytes[28] || width * height > maxPixels) return null;
  const chunks = [];
  let transparentKey = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const next = offset + 12 + bytes.readUInt32BE(offset);
    if (next > bytes.length) return null;
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    if (kind === 'IEND') break;
    if (kind === 'tRNS') transparentKey = true;
    if (kind === 'IDAT') chunks.push(bytes.subarray(offset + 8, next - 4));
    offset = next;
  }
  const stride = width * channels, rowSize = stride + 1, maxOutputLength = rowSize * height;
  return { width, height, channels, rowSize, maxOutputLength, chunks, transparentKey };
}

// Reconstruct one filtered row in place. Each view includes its leading filter byte.
export function unfilterPngRow(row, previous, channels) {
  const filter = row[0];
  if (filter === 0) return true;
  if (filter > 4) return false;
  for (let i = 1; i < row.length; i++) {
    const left = i > channels ? row[i - channels] : 0;
    const above = previous ? previous[i] : 0;
    const diagonal = previous && i > channels ? previous[i - channels] : 0;
    row[i] += filter === 1 ? left : filter === 2 ? above : filter === 3 ? (left + above) >> 1 : paeth(left, above, diagonal);
  }
  return true;
}

export function windowPixels(bytes) {
  const layout = pngScanlines(bytes);
  if (!layout) return null;
  const { width, height, channels, rowSize, maxOutputLength, chunks } = layout;
  let rows;
  try { rows = inflateSync(Buffer.concat(chunks), { maxOutputLength }); }
  catch { return null; }
  if (rows.length !== maxOutputLength) return null;
  let previous;
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * rowSize, (y + 1) * rowSize);
    if (!unfilterPngRow(row, previous, channels)) return null;
    previous = row;
  }
  return { width, height, channels, rowSize, rows };
}

export function regionDigest(pixels, { left, top, width, height }) {
  const hash = createHash('sha256');
  const row = Buffer.allocUnsafe(width * 4);
  for (let y = top; y < top + height; y++) {
    for (let x = 0, src = y * pixels.rowSize + left * pixels.channels + 1; x < row.length; x += 4, src += pixels.channels) {
      // System.Drawing reads the same pixels as 32-bit BGRA.
      row[x] = pixels.rows[src + 2];
      row[x + 1] = pixels.rows[src + 1];
      row[x + 2] = pixels.rows[src];
      row[x + 3] = pixels.channels === 4 ? pixels.rows[src + 3] : 255;
    }
    hash.update(row);
  }
  return hash.digest('hex');
}

export function controlRegion(pixels, bounds, box) {
  const sx = pixels.width / bounds.width, sy = pixels.height / bounds.height;
  const left = Math.max(0, Math.floor((box.x - bounds.x - visualMargin) * sx));
  const top = Math.max(0, Math.floor((box.y - bounds.y - visualMargin) * sy));
  const right = Math.min(pixels.width, Math.ceil((box.x + box.width - bounds.x + visualMargin) * sx));
  const bottom = Math.min(pixels.height, Math.ceil((box.y + box.height - bounds.y + visualMargin) * sy));
  if (right <= left || bottom <= top) return null;
  const region = { left, top, width: right - left, height: bottom - top, imageWidth: pixels.width, imageHeight: pixels.height };
  return { ...region, digest: regionDigest(pixels, region) };
}

export function verifyVisualGuard(guard, bytes, frameMeta = {}) {
  const fail = reason => ({ ok: false, code: 'WCU_VISUAL_STALE', reason });
  if (!guard || typeof guard !== 'object') return fail('Missing visual guard metadata.');
  const now = Number.isFinite(frameMeta.now) ? frameMeta.now : Date.now();
  if (Number.isFinite(guard.expires) && now > guard.expires) return fail('Visual guard expired.');
  if (frameMeta.occludedPossible || frameMeta.minimized || frameMeta.windowCaptureFailed) {
    return fail('Target window capture is occluded, minimized, or failed.');
  }
  if (guard.pid !== undefined && frameMeta.processId !== undefined && Number(frameMeta.processId) !== Number(guard.pid)) {
    return fail('Target window processId changed.');
  }
  const bounds = frameMeta.bounds;
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) || bounds.width <= 0 || bounds.height <= 0) {
    return fail('Target window bounds are invalid.');
  }
  if (bounds.width !== guard.width || bounds.height !== guard.height) {
    return fail('Target window size changed.');
  }
  if (guard.imageScale !== undefined && frameMeta.imageScale !== undefined && frameMeta.imageScale !== guard.imageScale) {
    return fail('Target window imageScale changed.');
  }
  if (guard.method !== undefined && frameMeta.method !== undefined && frameMeta.method !== guard.method) {
    return fail('Target window capture method changed.');
  }
  let validated;
  try {
    validated = validatePngBytes(bytes, { strictChunks: false });
  } catch {
    return fail('Window PNG unavailable.');
  }
  const digest = validated.sha256;
  let matchedBy = 'whole-image';
  if (digest !== guard.digest) {
    const region = guard.region;
    const pixels = region ? windowPixels(validated.bytes) : null;
    if (!pixels || pixels.width !== region.imageWidth || pixels.height !== region.imageHeight ||
        regionDigest(pixels, region) !== region.digest) {
      return fail('Control pixels changed since observation.');
    }
    matchedBy = 'region';
  }
  const x = Number.isFinite(guard.dx) ? bounds.x + guard.dx : undefined;
  const y = Number.isFinite(guard.dy) ? bounds.y + guard.dy : undefined;
  return { ok: true, matchedBy, digest, x, y, bounds };
}

// Where the setup guide puts its Python environment and, when Hugging Face
// cannot be reached directly, the models it prepares (the worker checks their
// SHA-256 before loading them, so a download mirror cannot swap them).
export function visionPaths(env = process.env) {
  const { dataRoot, visionDir } = resolveDataPaths(env);
  const pythonRelative = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
  return {
    python: path.join(dataRoot, 'vision', ...pythonRelative),
    models: visionDir,
    worker: workerFile,
  };
}

export function visionPython(configured, env = process.env) {
  if (env.WCU_VISION_PYTHON || configured) return env.WCU_VISION_PYTHON || configured;
  const { python } = visionPaths(env);
  return existsSync(python) ? python : 'python';
}

export function visionModels(env = process.env, configuredDir) {
  if (env.WCU_VISION_MODELS?.trim()) return env.WCU_VISION_MODELS.trim();
  const configured = typeof configuredDir === 'string' && configuredDir.trim() ? configuredDir.trim() : undefined;
  const { models } = visionPaths(env);
  return [configured, models].find(folder => folder && existsSync(path.join(folder, 'detector.pt')));
}

const maxInferenceMs = MAX_VISION_INFERENCE_MS;
export class LocalVisualParser {
  constructor(python, {
    env = process.env,
    run = spawn,
    maxWaiters = DEFAULT_VISION_MAX_WAITERS,
    idleMs = DEFAULT_VISION_IDLE_MS,
    models,
    device,
    cacheDir,
    worker = workerFile,
  } = {}) {
    this.baseEnv = { ...env };
    this.configuredPython = python;
    this.configuredModels = models;
    this.configuredDevice = device;
    this.configuredCacheDir = cacheDir;
    this.worker = worker;
    this.run = run;
    this.maxWaiters = Number.isInteger(maxWaiters) && maxWaiters >= 0 ? maxWaiters : DEFAULT_VISION_MAX_WAITERS;
    this.idleMs = Number.isFinite(idleMs) && idleMs >= 0 ? idleMs : DEFAULT_VISION_IDLE_MS;
    this.queue = [];
    this.parserGeneration = 0;
    this.pendingConfig = null;
    this._applyWorkerConfig();
  }

  _applyWorkerConfig() {
    const env = { ...this.baseEnv };
    this.python = visionPython(this.configuredPython, env);
    this.models = this.configuredModels !== undefined ? (this.configuredModels || undefined) : visionModels(env);
    this.env = { ...env, HF_HUB_DISABLE_IMPLICIT_TOKEN: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' };
    if (this.models) this.env.WCU_VISION_MODELS = this.models;
    else delete this.env.WCU_VISION_MODELS;
    if (this.configuredDevice) this.env.WCU_VISION_DEVICE = this.configuredDevice;
    if (this.configuredCacheDir && !this.env.HF_HOME) this.env.HF_HOME = this.configuredCacheDir;
  }

  configure({ python, models, device, cacheDir, env, maxWaiters, idleMs } = {}) {
    if (Number.isInteger(maxWaiters) && maxWaiters >= 0) this.maxWaiters = maxWaiters;
    if (Number.isFinite(idleMs) && idleMs >= 0) this.idleMs = idleMs;
    const nextBaseEnv = env !== undefined ? { ...env } : this.baseEnv;
    const nextPython = python !== undefined ? python : this.configuredPython;
    const nextModels = models !== undefined ? models : this.configuredModels;
    const nextDevice = device !== undefined ? device : this.configuredDevice;
    const nextCacheDir = cacheDir !== undefined ? cacheDir : this.configuredCacheDir;
    const resolvedPython = visionPython(nextPython, nextBaseEnv);
    const resolvedModels = nextModels !== undefined ? (nextModels || undefined) : visionModels(nextBaseEnv);
    const workerChanged = resolvedPython !== this.python ||
      resolvedModels !== this.models ||
      (nextDevice ?? nextBaseEnv.WCU_VISION_DEVICE) !== this.env.WCU_VISION_DEVICE ||
      nextCacheDir !== this.configuredCacheDir;
    const applyNow = () => {
      this.baseEnv = nextBaseEnv;
      this.configuredPython = nextPython;
      this.configuredModels = nextModels;
      this.configuredDevice = nextDevice;
      this.configuredCacheDir = nextCacheDir;
      this._applyWorkerConfig();
    };
    if (!workerChanged) {
      applyNow();
      return { recycled: false, deferred: false };
    }
    if (!this.pending && !this.stopping) {
      applyNow();
      if (this.child) {
        this.stopWorker();
        return { recycled: true, deferred: false };
      }
      return { recycled: false, deferred: false };
    }
    this.pendingConfig = applyNow;
    return { recycled: false, deferred: true };
  }

  status() {
    return { running: Boolean(this.child), queued: this.queue.length, parserGeneration: this.parserGeneration };
  }

  parse(image, region, controls, words, request) {
    const signal = request?.signal;
    if (signal?.aborted) return Promise.reject(signal.reason ?? visionError('COMPUTER_USE_CANCELLED', 'Visual request cancelled.'));
    if ((this.pending || this.stopping) && this.queue.length >= this.maxWaiters) {
      return Promise.reject(visionError('WCU_VISION_QUEUE_FULL', 'too many visual requests are waiting.'));
    }
    const monoRemaining = Number.isFinite(request?.deadlineMonoMs) ? request.deadlineMonoMs - performance.now() : Infinity;
    const wallRemaining = Number.isFinite(request?.deadlineMs) ? request.deadlineMs - Date.now() : Infinity;
    const remaining = Math.min(maxInferenceMs, monoRemaining, wallRemaining);
    const timeout = () => visionError('WCU_VISION_TIMEOUT', 'visual inference deadline expired.');
    if (remaining <= 0) return Promise.reject(timeout());
    const { promise, resolve, reject } = Promise.withResolvers();
    const job = { image, region, controls, words, scope: request?.scope ?? null, resolve, reject };
    const cleanup = () => {
      clearTimeout(job.timer);
      signal?.removeEventListener('abort', cancel);
      if (request?.cancelVision === cancel) delete request.cancelVision;
    };
    const cancel = () => this.cancel(job, signal?.reason ?? visionError('COMPUTER_USE_CANCELLED', 'Visual request cancelled.'));
    job.cleanup = cleanup;
    job.timer = setTimeout(() => this.cancel(job, timeout()), remaining);
    job.timer.unref();
    signal?.addEventListener('abort', cancel, { once: true });
    if (request) request.cancelVision = cancel;
    clearTimeout(this.idle);
    this.queue.push(job);
    this.advance();
    return promise;
  }

  start() {
    const child = this.run(this.python, ['-u', this.worker], { windowsHide: true, cwd: this.env.TEMP,
      stdio: ['pipe', 'pipe', 'ignore'], env: this.env });
    this.child = child;
    this.parserGeneration++;
    let buffer = '';
    const failed = error => {
      if (this.child === child) this.fail(error instanceof Error ? error : new Error('Visual parser exited'));
    };
    child.stdout.setEncoding('utf8').on('data', part => {
      if (this.child !== child) return;
      buffer += part;
      if (buffer.length > maxWorkerLineBytes) return failed(new Error('Invalid visual parser response'));
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let result;
        try {
          result = JSON.parse(line);
          if (result.error || !Array.isArray(result.controls)) throw new Error(result.error || 'Missing visual controls');
        } catch (error) { return failed(error); }
        this.finish({ ...result, parserGeneration: this.parserGeneration });
        if (this.child !== child) return;
      }
    });
    child.once('error', failed);
    child.once('close', () => {
      if (this.child !== child) return;
      this.child = undefined;
      this.finish(undefined, new Error('Visual parser exited'));
    });
    child.stdin.on('error', failed);
  }

  advance() {
    if (this.pending || this.stopping) return;
    if (this.pendingConfig) {
      const apply = this.pendingConfig;
      this.pendingConfig = null;
      apply();
      if (this.child) {
        this.stopWorker();
        return;
      }
    }
    const job = this.queue.shift();
    if (!job) {
      if (this.child) {
        this.idle = setTimeout(() => this.stopWorker(), this.idleMs);
        this.idle.unref();
      }
      return;
    }
    this.pending = job;
    try {
      if (!this.child) this.start();
      const { image, region, controls, words } = job;
      this.child.stdin.write(JSON.stringify({ image: image.toString('base64'), region, controls, words }) + '\n');
    } catch (error) { this.fail(error); }
  }

  finish(result, error) {
    const job = this.pending;
    this.pending = undefined;
    job?.cleanup();
    if (error) job?.reject(error); else job?.resolve(result);
    this.advance();
  }

  stopWorker() {
    clearTimeout(this.idle);
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    this.stopping = true;
    child.once('close', () => {
      this.stopping = false;
      this.advance();
    });
    child.kill();
  }

  fail(error) {
    this.stopWorker();
    this.finish(undefined, error);
  }

  cancel(job, error) {
    if (this.pending === job) return this.fail(error);
    const index = this.queue.indexOf(job);
    if (index === -1) return;
    this.queue.splice(index, 1);
    job.cleanup();
    job.reject(error);
  }

  cancelScope(matchFn, error = visionError('COMPUTER_USE_CANCELLED', 'Visual scope closed.')) {
    let cancelled = 0;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const job = this.queue[i];
      if (!matchFn(job.scope)) continue;
      this.queue.splice(i, 1);
      job.cleanup();
      job.reject(error);
      cancelled++;
    }
    if (this.pending && matchFn(this.pending.scope)) {
      this.fail(error);
      cancelled++;
    }
    return cancelled;
  }

  close(reason = 'Visual parser stopped') {
    const error = reason instanceof Error ? reason : new Error(reason);
    clearTimeout(this.idle);
    for (const job of this.queue.splice(0)) {
      job.cleanup();
      job.reject(error);
    }
    this.fail(error);
  }

  dispose(reason) {
    return this.close(reason);
  }
}

function sameBox(a,b) {
  if (!a || !b) return false;
  const w=Math.max(0, Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x));
  const h=Math.max(0, Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y));
  const overlap=w*h, smaller=Math.min(a.width*a.height,b.width*b.height);
  if (overlap > 0.55*(a.width*a.height+b.width*b.height-overlap)) return true;
  // A detector can report the glyph and its enclosing button separately.
  return overlap >= 0.9*smaller && smaller >= 0.15*Math.max(a.width*a.height,b.width*b.height) &&
    Math.abs(a.x+a.width/2-b.x-b.width/2) <= 0.25*Math.min(a.width,b.width) &&
    Math.abs(a.y+a.height/2-b.y-b.height/2) <= 0.25*Math.min(a.height,b.height);
}

async function observationFrame(raw, localPath) {
  const shot=raw?.screenshot, window=raw?.windowObservation, bounds=shot?.bounds;
  if (!Number(window?.hwnd) || !Number(window?.processId) || raw.targetResponsive===false || shot?.occludedPossible ||
      shot?.minimized || shot?.windowCaptureFailed || !['screen-region','printwindow'].includes(shot?.method) ||
      !bounds || ![bounds.x,bounds.y,bounds.width,bounds.height].every(Number.isFinite) || bounds.width<=0 || bounds.height<=0) {
    throw new Error('A visible, unobstructed window capture is required');
  }
  let bytes;
  if (typeof shot.base64==='string' && shot.base64.length<=Math.ceil(maxPng/3)*4) bytes=Buffer.from(shot.base64,'base64');
  else if (shot.path && (await stat(localPath(shot.path))).size<=maxPng) bytes=await readFile(localPath(shot.path));
  if (!bytes || bytes.length>maxPng || !bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) throw new Error('Window PNG unavailable');
  const target={nativeWindowHandle:Number(window.hwnd),processId:Number(window.processId)};
  const digest=createHash('sha256').update(bytes).digest('hex');
  const key=JSON.stringify([target,bounds.x,bounds.y,bounds.width,bounds.height,digest]);
  return {key,digest,bytes,target,bounds,token:window.token,imageScale:shot.imageScale,method:shot.method};
}

function relativeBox(box, area) {
  return [(box.x-area.x)/area.width,(box.y-area.y)/area.height,
    (box.x+box.width-area.x)/area.width,(box.y+box.height-area.y)/area.height];
}

function nativeBoxes(result) {
  const boxes=[];
  const visit=node=>{
    if (!node) return;
    if (node.name?.trim() && !node.isOffscreen && node.boundingBox?.width>0 && node.boundingBox?.height>0 &&
        ['Button','CheckBox','ComboBox','Edit','Hyperlink','ListItem','MenuItem','RadioButton','Slider','Spinner','SplitButton','TabItem','Text','TreeItem'].includes(node.controlType)) boxes.push(node.boundingBox);
    for (const child of node.children || []) visit(child);
  };
  visit(result.tree);
  for (const row of result.results || []) visit(row);
  return boxes;
}

function displayControls(detections,bounds) {
  const controls=[];
  const rank = d => d.source==='ocr' ? 0 : d.labelSource==='windowsGlyph' ? 1 : 2;
  for (const d of detections.slice(0,48).sort((a,b)=>rank(a)-rank(b))) {
    if (!Array.isArray(d.bbox) || d.bbox.length!==4 || !d.bbox.every(n=>Number.isFinite(n)&&n>=0&&n<=1)) continue;
    const [l,t,r,b]=d.bbox;
    const x=Math.round(bounds.x+l*bounds.width), y=Math.round(bounds.y+t*bounds.height);
    const box={x,y,width:Math.round(bounds.x+r*bounds.width)-x,height:Math.round(bounds.y+b*bounds.height)-y};
    if (box.width<2 || box.height<2 || controls.some(c=>sameBox(c.boundingBox,box))) continue;
    const source=d.source==='ocr'?'ocr':'vision';
    controls.push({source,controlType:source==='ocr'?'Text':'Custom',labelSource:source==='ocr'?'ocr':d.labelSource==='windowsGlyph'?'windowsGlyph':'caption',
      id:'visual-'+randomUUID(),name:String(d.name || 'Unlabelled control').slice(0,160),boundingBox:box});
  }
  // Drop a surrounding toolbar when the detector also found separate buttons
  // inside it. Its center can be empty space between two actionable icons.
  return controls.filter(({boundingBox:outer}) => {
    const inside=controls.map(c=>c.boundingBox).filter(b=>b!==outer &&
      b.x>=outer.x && b.y>=outer.y && b.x+b.width<=outer.x+outer.width &&
      b.y+b.height<=outer.y+outer.height);
    return !inside.some((a,i)=>inside.slice(i+1).some(b=>
      a.x+a.width<=b.x || b.x+b.width<=a.x || a.y+a.height<=b.y || b.y+b.height<=a.y));
  });
}

export class VisualControls {
  constructor(parser,capture,{localPath=p=>p,readOcr,waitMs=1500,backendKey='local-windows'}={}) {
    this.parser=parser; this.capture=capture; this.localPath=localPath; this.readOcr=readOcr; this.waitMs=waitMs;
    this.backendKey=backendKey;
    this.frames=new Map();
    this.inFlight=new Map();
  }
  async frame(target,request) {
    const frame=await observationFrame(await this.capture(target,request),this.localPath);
    if (frame.target.nativeWindowHandle!==target.nativeWindowHandle || frame.target.processId!==target.processId) throw stale();
    return frame;
  }
  async observe(result,target,request,region,useOcr=true,explicit=false) {
    try {
      const normalizedRegion = validateVisionRegion(region);
      const frame=await this.frame(target,request);
      const cacheKey=JSON.stringify([frame.key,normalizedRegion,useOcr]);
      const b=frame.bounds;
      const area=normalizedRegion ? {x:b.x+normalizedRegion[0]*b.width,y:b.y+normalizedRegion[1]*b.height,width:(normalizedRegion[2]-normalizedRegion[0])*b.width,height:(normalizedRegion[3]-normalizedRegion[1])*b.height} : b;
      const known=nativeBoxes(result);
      const layout=JSON.stringify(known.map(box=>relativeBox(box,area)));
      let entry=this.frames.get(cacheKey);
      if (entry && (Date.now()>entry.expires || (result.tree && entry.layout!==layout))) { this.frames.delete(cacheKey); entry=undefined; }
      if (!entry && this.failure && Date.now()<this.failure.until) throw new Error(this.failure.message);
      let activeJob = !entry ? this.inFlight.get(cacheKey) : undefined;
      if (!entry && !activeJob) {
        const job=(async()=>{
          const ocrRows=[];
          if (useOcr && this.readOcr) {
            // OCR and model detections must refer to the same window image.
            try {
              const ocr=await this.readOcr(frame.target,request);
              if ((await this.frame(frame.target,request)).key===frame.key) {
                for (const line of (ocr.lines ?? []).slice(0,64)) {
                  const lb=line.boundingBox, s=area;
                  if (!lb || !line.text || ![lb.x,lb.y,lb.width,lb.height].every(Number.isFinite) ||
                      lb.width<=0 || lb.height<=0 || lb.x<s.x || lb.y<s.y || lb.x+lb.width>s.x+s.width || lb.y+lb.height>s.y+s.height) continue;
                  ocrRows.push({source:'ocr',controlType:'Text',labelSource:'ocr',id:'visual-'+randomUUID(),name:String(line.text).slice(0,160),boundingBox:lb});
                }
              }
            } catch (err) { if (request?.cancelled) throw err; }
          }
          if (request?.cancelled) throw new Error('COMPUTER_USE_CANCELLED');
          const words=ocrRows.map(row=>({text:row.name,box:relativeBox(row.boundingBox,area)}));
          const parseRequest = {
            signal: request?.signal,
            deadlineMs: request?.deadlineMs,
            deadlineMonoMs: request?.deadlineMonoMs,
            scope: request?.scope,
            brokerContext: request?.visionContext,
            bounds: b,
            imageScale: frame.imageScale,
            mode: explicit ? 'explicit' : 'auto',
            backendKey: this.backendKey,
            get cancelVision() { return request?.cancelVision; },
            set cancelVision(fn) {
              if (!request) return;
              if (fn === undefined) delete request.cancelVision;
              else request.cancelVision = fn;
            },
          };
          const {controls,device}=await this.parser.parse(frame.bytes,normalizedRegion,known.map(box=>relativeBox(box,area)),words,parseRequest);
          const detected=displayControls(controls,area);
          const text=ocrRows.filter(n=>n.name.trim().length!==1 || !detected.some(c=>c.labelSource==='windowsGlyph' && sameBox(n.boundingBox,c.boundingBox)));
          const icons=detected.filter(c=>!text.some(n=>sameBox(n.boundingBox,c.boundingBox)));
          const controlsForFrame = [...text, ...icons];
          const pixels = windowPixels(frame.bytes);
          const regions = pixels ? controlsForFrame.map(control => controlRegion(pixels, b, control.boundingBox)) : [];
          const value={controls:controlsForFrame,regions,device,target:frame.target,bounds:b,digest:frame.digest,imageScale:frame.imageScale,method:frame.method,layout,expires:Date.now()+120000};
          this.frames.set(cacheKey,value);
          if (this.frames.size>4) this.frames.delete(this.frames.keys().next().value);
          return value;
        })().catch(err=>{
          if (!request?.cancelled && err?.code !== 'WCU_VISION_QUEUE_FULL') this.failure={message:err.message,until:Date.now()+15000};
          throw err;
        }).finally(()=>{ if (this.inFlight.get(cacheKey) === job) this.inFlight.delete(cacheKey); });
        this.inFlight.set(cacheKey, job);
        activeJob = job;
      }
      if (!entry) {
        let timer;
        try { entry=await Promise.race([activeJob,new Promise(resolve=>{timer=setTimeout(resolve,explicit?90000:this.waitMs);})]); }
        finally { clearTimeout(timer); }
      }
      if (!entry) return {status:'loading',hint:'Local model is processing this window. Observe it again.'};
      if (request?.cancelled) throw new Error('COMPUTER_USE_CANCELLED');
      if (explicit) entry.controls=entry.controls.map(c=>({...c,id:'visual-'+randomUUID()}));
      return {status:'ready',device:entry.device,controls:entry.controls.filter(c=>{
        const cb=c.boundingBox, x=cb.x+cb.width/2, y=cb.y+cb.height/2;
        return !known.some(n=>sameBox(n,cb) || (x>=n.x && x<n.x+n.width && y>=n.y && y<n.y+n.height));
      })};
    } catch (err) {
      if (request?.cancelled) throw err;
      return {status:'unavailable',reason:String(err.message).slice(0,500)};
    }
  }
  async resolve(action,args,request) {
    if (!['click','double_click','element_info'].includes(action)) throw new Error('WCU_VISUAL_ACTION: visual controls support element_info, click and double_click.');
    if (args.x!==undefined || args.y!==undefined || args.windowTitle!==undefined || args.observationToken!==undefined ||
        args.activate) throw new Error('WCU_VISUAL_TARGET: use the visual ID with its original window.');
    for (const entry of this.frames.values()) {
      const index = entry.controls.findIndex(c => c.id === args.elementId);
      if (index < 0 || Date.now() > entry.expires) continue;
      const control = entry.controls[index], region = entry.regions[index];
      for (const key of ['nativeWindowHandle','processId']) if (args[key]!==undefined && Number(args[key])!==entry.target[key]) throw stale();
      let frame;
      try { frame = await this.frame(entry.target,request); }
      catch (error) { if (request?.cancelled) throw error; else throw stale(); }
      if (request?.cancelled) throw stale();
      const verified = verifyVisualGuard({
        digest: entry.digest,
        region,
        imageScale: entry.imageScale,
        method: entry.method,
        width: entry.bounds.width,
        height: entry.bounds.height,
        expires: entry.expires,
        pid: entry.target.processId,
      }, frame.bytes, {
        bounds: frame.bounds,
        imageScale: frame.imageScale,
        method: frame.method,
        processId: frame.target.processId,
      });
      if (!verified.ok) throw stale();
      const box={...control.boundingBox,x:control.boundingBox.x+frame.bounds.x-entry.bounds.x,y:control.boundingBox.y+frame.bounds.y-entry.bounds.y};
      const x=box.x+Math.floor(box.width/2), y=box.y+Math.floor(box.height/2);
      const {elementId,...rest}=args;
      return {control:{...control,boundingBox:box},args:{...rest,...entry.target,x,y,
        ...(frame.token && {observationToken:frame.token}),dispatch:args.dispatch==='foreground'?'foreground':'background',
        _visualGuard:{digest:frame.digest,region,imageScale:frame.imageScale,width:frame.bounds.width,height:frame.bounds.height,dx:x-frame.bounds.x,dy:y-frame.bounds.y,expires:entry.expires,pid:entry.target.processId}}};
    }
    throw stale();
  }
}
