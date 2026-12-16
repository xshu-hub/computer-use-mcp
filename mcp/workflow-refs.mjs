import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, unlinkSync } from 'node:fs';
import { mkdir, open, rename, unlink, lstat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { importDevtoolsFromFile, importDevtoolsRecording } from './devtools-importer.mjs';
import { cleanTextHint, computeDraftDigest, computeWorkflowDigest, getDraft, summarizeDraft, testCasesRoot } from './workflow-recorder.mjs';

export const WORKFLOW_REF_RE = /^wcu-ref-[a-f0-9]{32,64}$/;
export const DEFAULT_REF_TTL_MS = 5 * 60 * 1000;
export const MAX_REF_TTL_MS = 15 * 60 * 1000;
const MAX_REF_BYTES = 512 * 1024;
const MAX_VALUES_BYTES = 262144;
const UNC_OR_FILE_URL_RE = /^(?:[\\/]{2}|[\\/]\?[\\/]|file:\/\/)/i;
const BUSY_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const DEFAULT_CLAIM_RETRY_MS = 2500;
const DEFAULT_CLAIMED_MAX_AGE_MS = 30000;
const CLAIM_GUARD_RE = /^\.claim-(wcu-ref-[a-f0-9]{32,64})\.lock$/;

const stableJson = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
      : item
  );

export function normalizeRefScope(scope) {
  if (typeof scope === 'string') {
    const trimmed = scope.trim();
    return trimmed ? { principal: trimmed } : undefined;
  }
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return undefined;
  const out = {};
  for (const key of ['connectionId', 'principal', 'browserSession']) {
    if (typeof scope[key] === 'string' && scope[key].trim()) out[key] = scope[key].trim();
  }
  return Object.keys(out).length ? out : undefined;
}

const invalidRef = (message, code = 'WORKFLOW_REF_INVALID') => {
  throw Object.assign(Error(`${code}: ${message}`), { code });
};

async function unlinkWithRetry(target) {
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

export function workflowRefsDir(env = process.env) {
  return path.join(testCasesRoot(env), 'refs');
}

export function workflowProfileKey(env = process.env) {
  return createHash('sha256').update(path.resolve(testCasesRoot(env))).digest('hex');
}

function clampTtl(ttlMs) {
  const n = Number(ttlMs);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_REF_TTL_MS;
  return Math.max(1000, Math.min(MAX_REF_TTL_MS, Math.round(n)));
}

function refFilePath(refId, env = process.env) {
  if (!WORKFLOW_REF_RE.test(String(refId ?? ''))) invalidRef('invalid reference token.');
  return path.join(workflowRefsDir(env), `${refId}.json`);
}

function claimGuardPath(refId, env) {
  return path.join(workflowRefsDir(env), `.claim-${refId}.lock`);
}

function newRefId() {
  return `wcu-ref-${randomBytes(24).toString('hex')}`;
}

export function sweepExpiredRefsSync(env = process.env, now = Date.now(), { claimedMaxAgeMs = DEFAULT_CLAIMED_MAX_AGE_MS } = {}) {
  const dir = workflowRefsDir(env);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const guard = CLAIM_GUARD_RE.exec(entry.name);
    if (entry.isFile() && guard) {
      const lock = path.join(dir, entry.name);
      try {
        // A crash can leave the source in place. Retire it before the guard,
        // after even the longest possible reference lifetime has elapsed.
        if (now - lstatSync(lock).mtimeMs < MAX_REF_TTL_MS) continue;
        try { unlinkSync(path.join(dir, `${guard[1]}.json`)); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        unlinkSync(lock);
      } catch { /* Retry on the next sweep. */ }
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const pending = /^\.pending-(?:(\d+)-)?[a-f0-9]{24}\.json$/.exec(entry.name);
    if (pending) {
      const full = path.join(dir, entry.name);
      try {
        if (now - lstatSync(full).mtimeMs < MAX_REF_TTL_MS) continue;
        if (pending[1]) {
          try { process.kill(Number(pending[1]), 0); continue; }
          catch (error) { if (error.code !== 'ESRCH') continue; }
        }
        unlinkSync(full);
      } catch { /* Retry on the next sweep. */ }
      continue;
    }
    const isClaimed = entry.name.startsWith('.claimed-');
    if (entry.name.startsWith('.') && !isClaimed) continue;
    const full = path.join(dir, entry.name);
    try {
      const info = lstatSync(full);
      if (!info.isFile() || info.size > MAX_REF_BYTES) continue;
      if (isClaimed) {
        let shouldSweep = now - info.mtimeMs >= claimedMaxAgeMs;
        if (!shouldSweep) {
          try {
            const parsed = JSON.parse(readFileSync(full, 'utf8'));
            if (!Number.isFinite(parsed?.expiresAt) || parsed.expiresAt < now) shouldSweep = true;
          } catch {
            shouldSweep = true;
          }
        }
        // Crash-orphaned claimed refs are always swept and NEVER restored to their original path.
        if (shouldSweep) {
          try { unlinkSync(full); } catch {}
        }
        continue;
      }
      const parsed = JSON.parse(readFileSync(full, 'utf8'));
      if (!Number.isFinite(parsed?.expiresAt) || parsed.expiresAt < now) {
        unlinkSync(full);
      }
    } catch {
      // Leave unreadable active entries alone.
    }
  }
}

async function writeRefRecord(record, env = process.env, now = Date.now()) {
  const dir = workflowRefsDir(env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  sweepExpiredRefsSync(env, now);
  const file = refFilePath(record.refId, env);
  const tmp = path.join(dir, `.pending-${process.pid}-${randomBytes(12).toString('hex')}.json`);
  const payload = JSON.stringify(record) + '\n';
  if (Buffer.byteLength(payload, 'utf8') > MAX_REF_BYTES) {
    invalidRef('reference payload exceeds size limit.');
  }
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch((err) => {
      if (err?.code !== 'ENOENT') throw err;
    });
  }
  return file;
}

function readRefRecordSync(refId, env = process.env) {
  const file = refFilePath(refId, env);
  if (existsSync(claimGuardPath(refId, env))) return null;
  let info;
  try {
    info = lstatSync(file);
  } catch {
    return null;
  }
  if (!info.isFile() || info.size > MAX_REF_BYTES) return null;
  let fd;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(MAX_REF_BYTES + 1);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead !== info.size || bytesRead > MAX_REF_BYTES) return null;
    const parsed = JSON.parse(buf.subarray(0, bytesRead).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.refId !== refId) return null;
    return parsed;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

async function readAndParseRefFile(targetFile, expectedRefId) {
  let info;
  try {
    info = await lstat(targetFile);
  } catch (err) {
    if (err?.code === 'ENOENT') invalidRef('reference is missing, expired, or already used.');
    throw err;
  }
  if (!info.isFile() || info.size > MAX_REF_BYTES) {
    invalidRef('invalid reference record.');
  }
  let parsed;
  const handle = await open(targetFile, 'r');
  try {
    const buf = Buffer.alloc(MAX_REF_BYTES + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead !== info.size || bytesRead > MAX_REF_BYTES) {
      invalidRef('reference changed while reading.');
    }
    try {
      parsed = JSON.parse(buf.subarray(0, bytesRead).toString('utf8'));
    } catch {
      invalidRef('malformed reference record.');
    }
  } finally {
    await handle.close();
  }
  if (!parsed || typeof parsed !== 'object' || parsed.refId !== expectedRefId) {
    invalidRef('reference kind mismatch.');
  }
  return parsed;
}

function validateParsedRef(parsed, { refId, expectedKind, env, now, scope, validateRecord }) {
  if (!parsed || typeof parsed !== 'object' || parsed.refId !== refId || parsed.kind !== expectedKind) {
    invalidRef('reference kind mismatch.');
  }
  if (parsed.profileKey !== workflowProfileKey(env)) {
    invalidRef('reference does not belong to this profile.');
  }
  const expectedScope = normalizeRefScope(scope);
  if (parsed.scope !== undefined || expectedScope !== undefined) {
    if (!parsed.scope || !expectedScope || stableJson(parsed.scope) !== stableJson(expectedScope)) {
      invalidRef('reference does not belong to this caller scope.');
    }
  }
  if (!Number.isFinite(parsed.expiresAt) || parsed.expiresAt < now) {
    return { expired: true };
  }
  if (typeof validateRecord === 'function') {
    validateRecord(parsed);
  }
  return { expired: false };
}

async function consumeRefRecord(refId, expectedKind, optionsOrEnv = process.env, nowArg) {
  const isOptionsBag = nowArg === undefined && optionsOrEnv && typeof optionsOrEnv === 'object' &&
    ['env', 'now', 'scope', 'validateRecord', 'onAfterClaim', 'retryMs', 'signal'].some(k => Object.hasOwn(optionsOrEnv, k));
  const opts = isOptionsBag ? optionsOrEnv : { env: optionsOrEnv, now: nowArg };
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const retryMs = Number.isFinite(opts.retryMs) ? Math.max(0, opts.retryMs) : DEFAULT_CLAIM_RETRY_MS;
  const startRealMs = Date.now();
  const file = refFilePath(refId, env);
  const dir = workflowRefsDir(env);

  // Phase 1: Read-only precheck on immutable ref path.
  // Any kind/profile/scope/binding mismatch fails immediately WITHOUT modifying the file!
  let precheck;
  let precheckAttempt = 0;
  const precheckDeadlineMs = startRealMs + retryMs;
  while (true) {
    if (opts.signal?.aborted) invalidRef('reference consumption was cancelled.');
    try {
      precheck = await readAndParseRefFile(file, refId);
      break;
    } catch (err) {
      if (err?.code === 'WORKFLOW_REF_INVALID') throw err;
      if (BUSY_FS_CODES.has(err?.code)) {
        const remaining = precheckDeadlineMs - Date.now();
        if (remaining <= 0) invalidRef('reference is temporarily busy; retry shortly.');
        const waitMs = Math.min(remaining, 8 + (precheckAttempt % 5) * 6);
        try {
          await delay(waitMs, undefined, opts.signal ? { signal: opts.signal } : undefined);
        } catch {
          invalidRef('reference consumption was cancelled.');
        }
        precheckAttempt++;
        continue;
      }
      if (err?.code === 'ENOENT') invalidRef('reference is missing, expired, or already used.');
      throw err;
    }
  }

  const preStatus = validateParsedRef(precheck, {
    refId,
    expectedKind,
    env,
    now,
    scope: opts.scope,
    validateRecord: opts.validateRecord
  });
  if (preStatus.expired) {
    await unlinkWithRetry(file);
    invalidRef('reference has expired.');
  }

  // Phase 2: Windows may acknowledge concurrent renames opened against the
  // same file. Only the exclusive creator of this fixed path may move it.
  const claimedFile = path.join(
    dir,
    `.claimed-${refId}-${process.pid}-${Date.now()}-${randomBytes(8).toString('hex')}.json`
  );
  const remainingExpiryMs = Math.max(0, precheck.expiresAt - now);
  const claimDeadlineMs = Math.min(startRealMs + retryMs, startRealMs + remainingExpiryMs);
  const guardFile = claimGuardPath(refId, env);
  const retryFs = async operation => {
    for (let attempt = 0; ; attempt++) {
      if (opts.signal?.aborted) invalidRef('reference consumption was cancelled.');
      try { return await operation(); }
      catch (error) {
        if (error.code === 'EEXIST' || error.code === 'ENOENT') invalidRef('reference was already consumed.');
        if (!BUSY_FS_CODES.has(error.code)) throw error;
        const remaining = claimDeadlineMs - Date.now();
        if (remaining <= 0) invalidRef('reference could not be claimed before expiry.');
        await delay(Math.min(remaining, 8 + (attempt % 6) * 8), undefined, { signal: opts.signal })
          .catch(() => invalidRef('reference consumption was cancelled.'));
      }
    }
  };
  const guard = await retryFs(() => open(guardFile, 'wx', 0o600));
  let moved = false;
  let keepClaimedOnCrash = false;
  try {
    await guard.close();
    await retryFs(() => rename(file, claimedFile));
    moved = true;

    // Phase 3: Re-verify the claimed payload. Never restore the source.
    if (typeof opts.onAfterClaim === 'function') {
      try {
        await opts.onAfterClaim(claimedFile);
      } catch (hookErr) {
        if (hookErr?.leaveClaimedForCrashTest === true) keepClaimedOnCrash = true;
        throw hookErr;
      }
    }
    const verified = await readAndParseRefFile(claimedFile, refId);
    const effectiveNow = now + Math.max(0, Date.now() - startRealMs);
    const postStatus = validateParsedRef(verified, {
      refId,
      expectedKind,
      env,
      now: effectiveNow,
      scope: opts.scope,
      validateRecord: opts.validateRecord
    });
    if (postStatus.expired) {
      invalidRef('reference has expired.');
    }
    return verified;
  } finally {
    if (!keepClaimedOnCrash) await unlinkWithRetry(claimedFile);
    if (moved || await unlinkWithRetry(file)) await unlinkWithRetry(guardFile);
  }
}

function readValuesJsonFile(valuesPath) {
  const filePath = String(valuesPath ?? '').trim();
  if (!filePath || filePath.includes('\0') || UNC_OR_FILE_URL_RE.test(filePath) || !path.isAbsolute(filePath)) {
    throw Error('INVALID_TEST_CASE: valuesPath must be a local absolute path to a JSON file.');
  }
  let rawText;
  let fd;
  try {
    const info = lstatSync(filePath);
    if (!info.isFile() || info.size > MAX_VALUES_BYTES) throw Error('INVALID_TEST_CASE: invalid values file.');
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(MAX_VALUES_BYTES + 1);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead !== info.size || bytesRead > MAX_VALUES_BYTES) throw Error('INVALID_TEST_CASE: invalid values file.');
    rawText = buf.subarray(0, bytesRead).toString('utf8');
  } catch (error) {
    if (error.message?.startsWith('INVALID_TEST_CASE:')) throw error;
    throw Error('INVALID_TEST_CASE: unable to read values file.');
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw Error('INVALID_TEST_CASE: values file does not contain valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Error('INVALID_TEST_CASE: values JSON must be an object.');
  }
  return parsed;
}

const FENCE = String.fromCharCode(96).repeat(3);
function readSavedCaseSyncLocal(name, env = process.env) {
  const readable = Array.from(String(name).replace(/[^\p{L}\p{N}_-]+/gu, '-')).slice(0, 36).join('');
  const hash = createHash('sha256').update(String(name)).digest('hex');
  const file = path.join(testCasesRoot(env), `case-${readable}-${hash}.md`);
  const info = lstatSync(file);
  if (!info.isFile() || info.size > 262144) throw Error('INVALID_TEST_CASE: invalid saved workflow file.');
  const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const start = '\n' + FENCE + 'json\n';
  const end = '\n' + FENCE;
  const at = text.indexOf(start);
  const until = at === -1 ? -1 : text.indexOf(end, at + start.length);
  if (at === -1 || until === -1) throw Error('INVALID_TEST_CASE: missing saved workflow JSON.');
  const parsed = JSON.parse(text.slice(at + start.length, until));
  if (!parsed || parsed.version !== 2 || parsed.kind !== 'browser_workflow' || parsed.name !== name) {
    throw Error('INVALID_TEST_CASE: valuesRef requires a saved v2 browser workflow.');
  }
  return parsed;
}

export { computeDraftDigest };

export async function createImportRef({ devtoolsPath, devtoolsJson, title, description, ttlMs, scope, env = process.env, now = Date.now() } = {}) {
  if ((devtoolsJson === undefined || devtoolsJson === null) && !devtoolsPath) {
    throw Error('WORKFLOW_IMPORT_INVALID: provide devtoolsPath or devtoolsJson.');
  }
  if (devtoolsJson !== undefined && devtoolsJson !== null && devtoolsPath !== undefined) {
    throw Error('WORKFLOW_IMPORT_INVALID: provide devtoolsPath or devtoolsJson, not both.');
  }
  const opts = { title, description, now: new Date(now) };
  // Parse & sanitize immediately so raw change.value and URL secrets never touch disk.
  const draft = devtoolsPath ? importDevtoolsFromFile(devtoolsPath, opts) : importDevtoolsRecording(devtoolsJson, opts);
  const refId = newRefId();
  const expiresAt = now + clampTtl(ttlMs);
  const normalizedScope = normalizeRefScope(scope);
  await writeRefRecord(
    {
      version: 1,
      kind: 'import',
      refId,
      profileKey: workflowProfileKey(env),
      ...(normalizedScope ? { scope: normalizedScope } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt,
      draft
    },
    env,
    now
  );
  return {
    importRef: refId,
    expiresAt: new Date(expiresAt).toISOString(),
    summary: summarizeDraft(draft)
  };
}

export async function consumeImportRef(importRef, { env = process.env, now = Date.now(), scope, onAfterClaim, retryMs, signal } = {}) {
  const record = await consumeRefRecord(importRef, 'import', {
    env,
    now,
    scope,
    onAfterClaim,
    retryMs,
    signal,
    validateRecord(parsed) {
      if (!parsed.draft || parsed.draft.kind !== 'browser_workflow_draft') {
        invalidRef('corrupted import reference.');
      }
    }
  });
  return record.draft;
}

export async function createValuesRef({ name, values, valuesPath, ttlMs, scope, env = process.env, now = Date.now() } = {}) {
  if (typeof name !== 'string' || !name.trim()) {
    throw Error('INVALID_TEST_CASE: workflow name is required.');
  }
  if (values !== undefined && valuesPath !== undefined) {
    throw Error('INVALID_TEST_CASE: provide values or valuesPath, not both.');
  }
  const rawInput = valuesPath !== undefined ? readValuesJsonFile(valuesPath) : values;
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw Error('INVALID_TEST_CASE: values must be an object.');
  }
  let def;
  try {
    def = readSavedCaseSyncLocal(name, env);
  } catch (err) {
    if (err?.code === 'ENOENT') throw Error('TEST_CASE_NOT_FOUND: ' + name);
    throw err;
  }
  const expectedDigest = computeWorkflowDigest(def);
  if (def.digest && def.digest !== expectedDigest) {
    throw Error('INVALID_TEST_CASE: saved workflow integrity digest mismatch.');
  }
  const needed = new Map();
  for (const step of def.steps ?? []) {
    if (step?.type !== 'set_value') continue;
    const prev = needed.get(step.inputKey);
    needed.set(step.inputKey, {
      required: (prev?.required ?? false) || step.required !== false,
      sensitive: (prev?.sensitive ?? false) || step.sensitive === true
    });
  }
  const cleanValues = {};
  for (const [k, v] of Object.entries(rawInput)) {
    if (!needed.has(k)) throw Error('INVALID_TEST_CASE: unknown input parameter ' + k);
    if (needed.get(k).sensitive) {
      throw Error('INVALID_TEST_CASE: sensitive parameters cannot be supplied in valuesRef; enter them manually during replay.');
    }
    if (typeof v !== 'string' || v.length > 8192) {
      throw Error('INVALID_TEST_CASE: supply a string <= 8192 chars for ' + k);
    }
    cleanValues[k] = v;
  }
  for (const [k, meta] of needed) {
    if (meta.sensitive) continue;
    if (!Object.hasOwn(cleanValues, k)) {
      throw Error('INVALID_TEST_CASE: missing required runtime value for ' + k);
    }
  }
  const refId = newRefId();
  const expiresAt = now + clampTtl(ttlMs);
  const normalizedScope = normalizeRefScope(scope);
  await writeRefRecord(
    {
      version: 1,
      kind: 'values',
      refId,
      profileKey: workflowProfileKey(env),
      ...(normalizedScope ? { scope: normalizedScope } : {}),
      workflowName: def.name,
      workflowDigest: expectedDigest,
      createdAt: new Date(now).toISOString(),
      expiresAt,
      values: cleanValues
    },
    env,
    now
  );
  return {
    valuesRef: refId,
    workflowName: def.name,
    digest: expectedDigest,
    boundKeys: Object.keys(cleanValues).sort(),
    expiresAt: new Date(expiresAt).toISOString()
  };
}

export async function consumeValuesRef(valuesRef, { workflowName, workflowDigest, scope, env = process.env, now = Date.now(), onAfterClaim, retryMs, signal } = {}) {
  const record = await consumeRefRecord(valuesRef, 'values', {
    env,
    now,
    scope,
    onAfterClaim,
    retryMs,
    signal,
    validateRecord(parsed) {
      if (parsed.workflowName !== workflowName || parsed.workflowDigest !== workflowDigest) {
        invalidRef('valuesRef is not bound to this workflow version.');
      }
      if (!parsed.values || typeof parsed.values !== 'object' || Array.isArray(parsed.values)) {
        invalidRef('corrupted values reference.');
      }
    }
  });
  return record.values;
}

export async function createIntentRef({ operation, browserTab, draftId, name, ttlMs, scope, env = process.env, now = Date.now() } = {}) {
  if (!['start_record', 'save_draft'].includes(operation)) {
    invalidRef('intentRef supports start_record or save_draft only.');
  }
  const binding = { operation };
  if (operation === 'start_record') {
    const tab = String(browserTab ?? '').trim();
    if (!tab) invalidRef('start_record intent requires browserTab.');
    binding.browserTab = tab;
  } else if (operation === 'save_draft') {
    const draft = await getDraft(draftId, env);
    const cleanName = cleanTextHint(name, 200);
    if (!cleanName || cleanName !== String(name ?? '')) invalidRef('save_draft intent requires a valid workflow name.');
    binding.draftId = draft.draftId;
    binding.draftDigest = computeDraftDigest(draft);
    binding.name = cleanName;
  }
  const refId = newRefId();
  const expiresAt = now + clampTtl(ttlMs);
  const normalizedScope = normalizeRefScope(scope);
  await writeRefRecord(
    {
      version: 1,
      kind: 'intent',
      refId,
      profileKey: workflowProfileKey(env),
      ...(normalizedScope ? { scope: normalizedScope } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt,
      binding
    },
    env,
    now
  );
  return {
    intentRef: refId,
    operation,
    expiresAt: new Date(expiresAt).toISOString()
  };
}

function intentBindingMatches(binding, expected) {
  if (!binding || binding.operation !== expected?.operation) return false;
  if (expected.operation === 'start_record') {
    return typeof expected.browserTab === 'string' && binding.browserTab === expected.browserTab;
  }
  if (expected.operation === 'save_draft') {
    return (
      binding.draftId === expected.draftId &&
      binding.name === expected.name &&
      binding.draftDigest === expected.draftDigest
    );
  }
  return false;
}

export function peekValidIntentRefSync(intentRef, expected, env = process.env, now = Date.now(), scope) {
  if (!WORKFLOW_REF_RE.test(String(intentRef ?? ''))) return false;
  const record = readRefRecordSync(intentRef, env);
  if (!record || record.kind !== 'intent') return false;
  if (record.profileKey !== workflowProfileKey(env)) return false;
  const expectedScope = normalizeRefScope(scope);
  if (record.scope !== undefined || expectedScope !== undefined) {
    if (!record.scope || !expectedScope || stableJson(record.scope) !== stableJson(expectedScope)) return false;
  }
  if (!Number.isFinite(record.expiresAt) || record.expiresAt < now) return false;
  return intentBindingMatches(record.binding, expected);
}

export async function consumeIntentRef(intentRef, expected, { env = process.env, now = Date.now(), scope, onAfterClaim, retryMs, signal } = {}) {
  const record = await consumeRefRecord(intentRef, 'intent', {
    env,
    now,
    scope,
    onAfterClaim,
    retryMs,
    signal,
    validateRecord(parsed) {
      if (!intentBindingMatches(parsed.binding, expected)) {
        invalidRef('intentRef does not match the requested operation and target.');
      }
    }
  });
  return record.binding;
}

function deleteBindingMatches(binding, expected) {
  if (!binding || !expected || binding.targetType !== expected.targetType) return false;
  if (expected.targetType === 'workflow') {
    return (
      binding.name === expected.name &&
      binding.revision === expected.revision &&
      binding.digest === expected.digest
    );
  }
  if (expected.targetType === 'note') {
    return (
      binding.appKey === expected.appKey &&
      binding.noteId === expected.noteId &&
      binding.revision === expected.revision
    );
  }
  return false;
}

export async function createDeleteRef({ targetType, name, appKey, noteId, revision, digest, ttlMs, scope, env = process.env, now = Date.now() } = {}) {
  if (!['workflow', 'note'].includes(targetType)) {
    invalidRef('deleteRef supports workflow or note targets only.');
  }
  const binding = { targetType, revision: String(revision ?? '') };
  if (!binding.revision) invalidRef('deleteRef requires a revision.');
  if (targetType === 'workflow') {
    if (typeof name !== 'string' || !name.trim() || !digest) {
      invalidRef('workflow deleteRef requires name, revision, and digest.');
    }
    binding.name = name;
    binding.digest = String(digest);
  } else {
    if (typeof appKey !== 'string' || !appKey.trim() || typeof noteId !== 'string' || !noteId.trim()) {
      invalidRef('note deleteRef requires appKey, noteId, and revision.');
    }
    binding.appKey = appKey;
    binding.noteId = noteId;
  }
  const refId = newRefId();
  const expiresAt = now + clampTtl(ttlMs);
  const normalizedScope = normalizeRefScope(scope);
  await writeRefRecord(
    {
      version: 1,
      kind: 'delete',
      refId,
      profileKey: workflowProfileKey(env),
      ...(normalizedScope ? { scope: normalizedScope } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt,
      binding
    },
    env,
    now
  );
  return {
    deleteRef: refId,
    binding,
    expiresAt: new Date(expiresAt).toISOString()
  };
}

export function peekValidDeleteRefSync(deleteRef, expectedTarget, env = process.env, now = Date.now(), scope) {
  if (!WORKFLOW_REF_RE.test(String(deleteRef ?? ''))) return null;
  const record = readRefRecordSync(deleteRef, env);
  if (!record || record.kind !== 'delete') return null;
  if (record.profileKey !== workflowProfileKey(env)) return null;
  const expectedScope = normalizeRefScope(scope);
  if (record.scope !== undefined || expectedScope !== undefined) {
    if (!record.scope || !expectedScope || stableJson(record.scope) !== stableJson(expectedScope)) return null;
  }
  if (!Number.isFinite(record.expiresAt) || record.expiresAt < now) return null;
  if (expectedTarget && record.binding?.targetType !== expectedTarget.targetType) return null;
  if (expectedTarget?.targetType === 'workflow' && expectedTarget.name !== undefined && record.binding?.name !== expectedTarget.name) return null;
  if (expectedTarget?.targetType === 'note') {
    if (expectedTarget.appKey !== undefined && record.binding?.appKey !== expectedTarget.appKey) return null;
    if (expectedTarget.noteId !== undefined && record.binding?.noteId !== expectedTarget.noteId) return null;
  }
  return record;
}

export async function consumeDeleteRef(deleteRef, expected, { env = process.env, now = Date.now(), scope, onAfterClaim, retryMs, signal } = {}) {
  const record = await consumeRefRecord(deleteRef, 'delete', {
    env,
    now,
    scope,
    onAfterClaim,
    retryMs,
    signal,
    validateRecord(parsed) {
      if (!deleteBindingMatches(parsed.binding, expected)) {
        invalidRef('deleteRef does not match the live target version.');
      }
    }
  });
  return record.binding;
}
