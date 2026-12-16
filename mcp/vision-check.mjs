// "Check environment" for local icon recognition, run from the settings page.
// It answers what the guide's steps need: which Python the setting selects,
// its version, the packages the worker imports, and where the models will
// come from. Python only reports versions here; no model is loaded.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { trustedRequest } from './diagnostics.mjs';
import { verifyVisualGuard, visionModels, visionPaths, visionPython } from './visual-controls.mjs';

export const VISION_CHECK_ROUTE = '/api/vision-check';
const MODEL = 'microsoft/OmniParser-v2.0';
const REVISION = 'f55d0750e5b94db2125ef0b45b0fa4a85ddc59b4';
// The modules scripts/visual-controls.py imports, by their import names.
export const VISION_PACKAGES = Object.freeze(['torch', 'torchvision', 'transformers', 'huggingface_hub', 'PIL', 'numpy', 'timm', 'einops', 'safetensors']);
// Pinned SHA-256 digests matching scripts/visual-controls.py PREPARED_HASHES.
export const PREPARED_MODEL_HASHES = Object.freeze({
  'detector.pt': '11c6cbb77f22569fab22d86c76407a83ec81ab89dbfe28279854822d6e3fb00c',
  'caption/model.safetensors': '01b934b0fe2d07b181e2d07752f16ae27c9d0ea88ddffe13a9a003aa9680f233',
  'caption/configuration_florence2.py': '653bafddc9651eaff1583a16db4a2bb27d33ec7d541dfab7201aaa4ecaa1cfbf',
  'caption/modeling_florence2.py': '5bb7aa72c6ba62e96e1bbae6bc1aaf7b4e8e28cdfc62e670de3d5b67eeab1fdf',
  'caption/processing_florence2.py': '4bd7158536cbf1c7891fc8efd94437d79fd09f07f539c7398fab8a885d7d8bca',
});
export const PREPARED_LICENSE_FILES = Object.freeze([
  'detector-LICENSE',
  'caption/LICENSE',
  'florence-LICENSE',
]);
const PROBE = [
  'import importlib.util, json, os, sys',
  `missing = [m for m in ${JSON.stringify(VISION_PACKAGES)} if importlib.util.find_spec(m) is None]`,
  'cached = None',
  "if 'huggingface_hub' not in missing:",
  '    try:',
  '        from huggingface_hub import try_to_load_from_cache',
  `        cached = isinstance(try_to_load_from_cache(${JSON.stringify(MODEL)}, 'icon_detect_v3/model.pt', revision=${JSON.stringify(REVISION)}), str)`,
  '    except Exception:',
  '        cached = None',
  "print(json.dumps({'version': '%d.%d.%d' % sys.version_info[:3], 'executable': sys.executable, 'missing': missing, 'cached': cached}))",
].join('\n');

// Python 3.11 brings hashlib.file_digest, which checks prepared models; the
// pinned PyTorch 2.7 ships wheels up to 3.13.
export function pythonVersionState(version) {
  const [major, minor] = String(version ?? '').split('.').map(Number);
  if (!Number.isInteger(major) || !Number.isInteger(minor)) return null;
  if (major !== 3 || minor < 11) return 'old';
  return minor > 13 ? 'new' : 'ok';
}

function probePython(python, { timeoutMs = 30000, run = spawn } = {}) {
  return new Promise(resolve => {
    let output = '', settled = false;
    const done = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    let child;
    try {
      child = run(python, ['-c', PROBE], { windowsHide: true, cwd: process.env.TEMP || undefined,
        stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' } });
    } catch { return done({ found: false }); }
    const timer = setTimeout(() => { try { child.kill(); } catch {} done({ found: false, timedOut: true }); }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-8192); });
    child.once('error', () => done({ found: false }));
    child.once('close', code => {
      // The Windows "python" alias that opens the Microsoft Store prints no JSON.
      try {
        const result = JSON.parse(output.trim().split(/\r?\n/).at(-1));
        if (code === 0 && typeof result?.version === 'string') return done({ found: true, ...result });
      } catch {}
      done({ found: false });
    });
  });
}

async function reachable(endpoint, { timeoutMs = 6000, request = fetch } = {}) {
  try {
    const response = await request(endpoint.replace(/\/+$/, '') + '/api/models/' + MODEL + '/revision/' + REVISION,
      { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    return response.status < 500;
  } catch { return false; }
}

function parseBooleanFlag(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  }
  return undefined;
}

export function resolveVisionSwitch(settings = {}, env = process.env) {
  const vision = settings?.vision && typeof settings.vision === 'object' ? settings.vision : {};
  const explicitSetting = typeof vision.enabled === 'boolean'
    ? vision.enabled
    : (typeof settings?.visualControlsEnabled === 'boolean' ? settings.visualControlsEnabled : undefined);
  const envEnabled = parseBooleanFlag(env.WCU_VISION_ENABLED ?? env.WCU_VISUAL_CONTROLS);
  const enabled = explicitSetting ?? envEnabled ?? false;
  const rawMode = vision.fallbackMode ?? settings?.visualFallbackMode ?? env.WCU_VISION_FALLBACK_MODE ?? 'auto';
  const fallbackMode = rawMode === 'explicit' ? 'explicit' : 'auto';
  const rawDevice = String(vision.device ?? env.WCU_VISION_DEVICE ?? 'auto').trim().toLowerCase();
  const device = ['auto', 'cpu', 'cuda'].includes(rawDevice) ? rawDevice : 'auto';
  return {
    enabled,
    explicit: explicitSetting !== undefined || envEnabled !== undefined,
    fallbackMode,
    automaticFallback: enabled && fallbackMode === 'auto',
    device,
  };
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', () => resolve(hash.digest('hex')));
  });
}

export async function verifyPreparedModels(modelsDir) {
  if (!modelsDir || typeof modelsDir !== 'string') {
    return {
      ok: false,
      dir: null,
      files: [],
      missing: Object.keys(PREPARED_MODEL_HASHES),
      mismatched: [],
      licenses: { present: [], missing: [...PREPARED_LICENSE_FILES] },
    };
  }
  const files = [];
  const missing = [];
  const mismatched = [];
  for (const [name, expectedSha256] of Object.entries(PREPARED_MODEL_HASHES)) {
    const target = path.join(modelsDir, ...name.split('/'));
    if (!existsSync(target)) {
      missing.push(name);
      files.push({ name, expectedSha256, actualSha256: null, ok: false, reason: 'missing' });
      continue;
    }
    try {
      const actualSha256 = await sha256File(target);
      const ok = actualSha256 === expectedSha256;
      if (!ok) mismatched.push(name);
      files.push({ name, expectedSha256, actualSha256, ok, ...(ok ? {} : { reason: 'sha256-mismatch' }) });
    } catch (error) {
      mismatched.push(name);
      files.push({ name, expectedSha256, actualSha256: null, ok: false, reason: String(error?.message ?? error) });
    }
  }
  const presentLicenses = [];
  const missingLicenses = [];
  for (const name of PREPARED_LICENSE_FILES) {
    const target = path.join(modelsDir, ...name.split('/'));
    if (existsSync(target)) presentLicenses.push(name);
    else missingLicenses.push(name);
  }
  return {
    ok: missing.length === 0 && mismatched.length === 0,
    dir: modelsDir,
    files,
    missing,
    mismatched,
    licenses: { present: presentLicenses, missing: missingLicenses },
  };
}

// Pre-dispatch local image and backend metadata re-verification.
// Default (enabled=true) enforces visual guard matching; an explicit switch
// (`enabled: false` or `verify: false`) skips pixel verification explicitly.
export function verifyPreDispatchVisual({
  guard,
  bytes,
  bounds,
  imageScale,
  method,
  processId,
  backendKey,
  expectedBackendKey,
  occludedPossible = false,
  minimized = false,
  windowCaptureFailed = false,
  now,
  enabled = true,
  verify,
} = {}) {
  const active = typeof verify === 'boolean' ? verify : enabled !== false;
  if (!active) {
    return { ok: true, skipped: true, reason: 'explicitly-disabled' };
  }
  if (expectedBackendKey !== undefined && backendKey !== undefined && backendKey !== expectedBackendKey) {
    return { ok: false, code: 'WCU_VISUAL_STALE', reason: 'Target backend changed since observation.' };
  }
  return verifyVisualGuard(guard, bytes, {
    bounds,
    imageScale,
    method,
    processId,
    occludedPossible,
    minimized,
    windowCaptureFailed,
    now,
  });
}

export async function checkVisionEnvironment({ settings = {}, env = process.env, probe = probePython, reach = reachable, verifyModels = false } = {}) {
  const paths = visionPaths(env);
  const flags = resolveVisionSwitch(settings, env);
  const python = visionPython(settings.vision?.python ?? settings.visualPython, env);
  const found = await probe(python);
  const prepared = visionModels(env, settings.vision?.modelDir);
  const endpoint = env.HF_ENDPOINT || 'https://huggingface.co';
  const models = prepared ? 'prepared' : found.cached === true ? 'cached' : 'download';
  const modelIntegrity = verifyModels && prepared ? await verifyPreparedModels(prepared) : null;
  return {
    ok: true,
    enabled: flags.enabled,
    fallbackMode: flags.fallbackMode,
    device: flags.device,
    python: { path: python, found: Boolean(found.found), version: found.version ?? null, executable: found.executable ?? null,
      versionState: found.found ? pythonVersionState(found.version) : null },
    missing: Array.isArray(found.missing) ? found.missing.filter(name => VISION_PACKAGES.includes(name)) : null,
    models, modelsFolder: prepared ?? null, preparedFolder: paths.models ?? null, worker: paths.worker,
    endpoint, reachable: models === 'download' ? await reach(endpoint) : null,
    ...(modelIntegrity ? { modelIntegrity } : {}),
  };
}

export function createVisionCheckHandler({ settings = () => ({}), check = checkVisionEnvironment, env = process.env } = {}) {
  let running;
  return async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    if (!trustedRequest(request)) return send(403, { ok: false });
    // The paths the guide's commands need, without starting Python.
    if (request.method === 'GET') {
      const paths = visionPaths(env);
      const flags = resolveVisionSwitch(settings(), env);
      return send(200, {
        ok: true,
        enabled: flags.enabled,
        fallbackMode: flags.fallbackMode,
        device: flags.device,
        preparedFolder: paths.models ?? null,
        worker: paths.worker,
      });
    }
    if (request.method !== 'POST') return send(405, { ok: false });
    try {
      running ??= check({ settings: settings(), env }).finally(() => { running = undefined; });
      return send(200, await running);
    } catch (error) {
      return send(500, { ok: false, error: String(error?.message ?? error).slice(0, 300) });
    }
  };
}
