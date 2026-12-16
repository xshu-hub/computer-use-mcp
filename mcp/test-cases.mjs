import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { mkdir, open, readdir, readFile, link, unlink, rename, lstat } from 'node:fs/promises';
import { pluginDataRoot } from './data-paths.mjs';
import { appForImage, appForUrl, withLock } from './experience.mjs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  assertBrowserUrl,
  collectWorkflowOrigins,
  computeWorkflowDigest,
  serializeApprovalGrants
} from './policy.mjs';
import {
  MAX_SELECTOR_LENGTH,
  MAX_WORKFLOW_STEPS,
  RISKY_KEYWORDS_RE,
  buildDraftParameters,
  classifyWorkflowClickRisk,
  cleanTextHint,
  computeDraftDigest,
  discardDraft,
  discardDraftUnlocked,
  draftFilePath,
  draftsDir,
  getDraft,
  isSensitiveFieldMeta,
  listDrafts,
  parseWorkflowRoute,
  routeMatchesPrefix,
  routeMatchesTemplate,
  sanitizeUrlForWorkflow,
  summarizeDraft,
  testCasesRoot,
  writeDraft
} from './workflow-recorder.mjs';
import {
  WORKFLOW_REF_RE,
  consumeDeleteRef,
  consumeValuesRef,
  createDeleteRef,
  normalizeRefScope,
  peekValidDeleteRefSync,
  sweepExpiredRefsSync
} from './workflow-refs.mjs';

import { MAX_WORKFLOW_ALIASES, MAX_ALIAS_LENGTH, WORKFLOW_OPERATIONS, caseStepSchema } from './workflow-schema.mjs';

export { computeWorkflowDigest, discardDraft, getDraft, listDrafts, summarizeDraft, writeDraft };
export { MAX_WORKFLOW_ALIASES, MAX_ALIAS_LENGTH, WORKFLOW_OPERATIONS, caseStepSchema };
export { windowRegionSchema, testCaseSchema } from './workflow-schema.mjs';

const actions = caseStepSchema.items.properties.action.enum;

const invalid = (message) => {
  throw Error('INVALID_TEST_CASE: ' + message);
};
function workflowConflict(message, actualRevision, actualDigest) {
  return Object.assign(new Error(`WORKFLOW_CONFLICT: ${message}`), {
    code: 'WORKFLOW_CONFLICT',
    ...(actualRevision !== undefined
      ? {
          revision: actualRevision,
          ...(actualDigest !== undefined ? { digest: actualDigest } : {}),
          details: {
            actualRevision,
            ...(actualDigest !== undefined ? { actualDigest } : {})
          }
        }
      : {})
  });
}
const clean = (text) =>
  typeof text === 'string' &&
  text.trim() &&
  text === text.trim() &&
  !/[\x00-\x1f\x7f]/.test(text) &&
  [...text].length <= 200;
const digest = (text) => createHash('sha256').update(text).digest('hex');
const folder = (env = process.env) => testCasesRoot(env);
function fileFor(name, env = process.env) {
  const readable = Array.from(name.replace(/[^\p{L}\p{N}_-]+/gu, '-'))
    .slice(0, 36)
    .join('');
  return path.join(folder(env), 'case-' + readable + '-' + digest(name) + '.md');
}
const fence = String.fromCharCode(96).repeat(3);

function validateSteps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 20) invalid('Use 1–20 steps.');
  for (const [index, step] of steps.entries()) {
    if (
      !step ||
      !actions.includes(step.action) ||
      !clean(step.name) ||
      Object.keys(step).some((k) => !Object.hasOwn(caseStepSchema.items.properties, k))
    )
      invalid('Invalid step or control name.');
    if (
      step.region !== undefined &&
      (!Array.isArray(step.region) ||
        step.region.length !== 4 ||
        step.region.some((n) => !Number.isFinite(n) || n < 0 || n > 1) ||
        step.region[0] >= step.region[2] ||
        step.region[1] >= step.region[3])
    )
      invalid('region must be normalized [left,top,right,bottom].');
    if (
      step.action === 'clickText' &&
      (steps[index + 1]?.action !== 'expectText' || !steps[index + 1].region)
    )
      invalid('Follow a visual click with a region and its expected new text.');
    if (step.action === 'clickText' && !step.region)
      invalid('clickText requires a recorded window region.');
    if (step.region && !['clickText', 'expectText'].includes(step.action))
      invalid('Only text-image steps take a region.');
    if (['expectText', 'clickText'].includes(step.action)) {
      if (step.controlType || step.automationId) invalid('An OCR/text step takes visible text in name.');
    } else if (!clean(step.controlType)) invalid('Give each control a name and controlType.');
    if (step.automationId !== undefined && !clean(step.automationId)) invalid('Invalid automationId.');
    if (
      step.action === 'set_value'
        ? typeof step.parameter !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(step.parameter)
        : step.parameter !== undefined
    )
      invalid('Only set_value takes a named parameter.');
  }
  if (!['expect', 'expectText'].includes(steps.at(-1).action)) invalid('End with an expected result.');
}

export function normalizeWorkflowAliases(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) invalid('aliases must be an array of short phrases.');
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') invalid('Each alias must be a non-empty string.');
    const cleaned = item.normalize('NFC').replace(/\s+/gu, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!cleaned || [...cleaned].length > MAX_ALIAS_LENGTH) {
      invalid(`Each alias must be 1–${MAX_ALIAS_LENGTH} characters without control characters.`);
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length > MAX_WORKFLOW_ALIASES) {
      invalid(`Use at most ${MAX_WORKFLOW_ALIASES} aliases.`);
    }
  }
  return out;
}

const VALID_V2_STEP_TYPES = new Set(['navigate', 'click', 'set_value', 'wait_for', 'keypress', 'manual_barrier']);
const VALID_SELECTOR = (sel) => typeof sel === 'string' && sel.trim().length > 0 && sel.length <= MAX_SELECTOR_LENGTH && !/[\x00-\x1f\x7f]/.test(sel);
const VALID_PARAM_KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

function validateV2Steps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_WORKFLOW_STEPS) {
    invalid(`Use 1–${MAX_WORKFLOW_STEPS} browser workflow steps.`);
  }
  for (const [index, step] of steps.entries()) {
    if (!step || typeof step !== 'object' || Array.isArray(step) || !VALID_V2_STEP_TYPES.has(step.type)) {
      invalid(`Invalid workflow step at ${index + 1}.`);
    }
    if (Object.hasOwn(step, 'value')) {
      invalid('Stored workflow steps must never contain raw input values.');
    }
    if (step.fallbackSelectors !== undefined) {
      if (!Array.isArray(step.fallbackSelectors) || step.fallbackSelectors.length > 3 || !step.fallbackSelectors.every(VALID_SELECTOR)) {
        invalid(`Invalid fallbackSelectors at step ${index + 1}.`);
      }
    }
    if (step.expectedRoute !== undefined) {
      if (typeof step.expectedRoute !== 'string' || !step.expectedRoute.trim()) {
        invalid(`Invalid expectedRoute at step ${index + 1}.`);
      }
      const sanitizedRoute = sanitizeUrlForWorkflow(step.expectedRoute);
      if (sanitizedRoute.urlTemplate !== step.expectedRoute) {
        invalid(`expectedRoute must be sanitized origin+pathname at step ${index + 1}.`);
      }
    }
    switch (step.type) {
      case 'navigate': {
        if (typeof step.urlTemplate !== 'string') invalid(`navigate requires urlTemplate at step ${index + 1}.`);
        const sanitized = sanitizeUrlForWorkflow(step.urlTemplate);
        if (sanitized.urlTemplate !== step.urlTemplate || (step.origin && step.origin !== sanitized.origin)) {
          invalid(`navigate URL must be sanitized origin+pathname at step ${index + 1}.`);
        }
        break;
      }
      case 'click': {
        if (!VALID_SELECTOR(step.selector)) invalid(`click requires a valid selector at step ${index + 1}.`);
        if (step.clickCount !== undefined && ![1, 2].includes(step.clickCount)) {
          invalid(`Invalid clickCount at step ${index + 1}.`);
        }
        break;
      }
      case 'set_value': {
        if (!VALID_SELECTOR(step.selector)) invalid(`set_value requires a valid selector at step ${index + 1}.`);
        if (typeof step.inputKey !== 'string' || !VALID_PARAM_KEY.test(step.inputKey)) {
          invalid(`set_value requires a valid inputKey at step ${index + 1}.`);
        }
        break;
      }
      case 'wait_for': {
        if (!step.selector && !step.urlPrefix) invalid(`wait_for requires selector or urlPrefix at step ${index + 1}.`);
        if (step.selector !== undefined && !VALID_SELECTOR(step.selector)) invalid(`Invalid selector at step ${index + 1}.`);
        if (step.urlPrefix !== undefined && (typeof step.urlPrefix !== 'string' || /[?#]/.test(step.urlPrefix))) {
          invalid(`Invalid urlPrefix at step ${index + 1}.`);
        }
        if (step.timeoutMs !== undefined && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 100 || step.timeoutMs > 60000)) {
          invalid(`Invalid timeoutMs at step ${index + 1}.`);
        }
        break;
      }
      case 'keypress': {
        if (step.key !== 'Enter') invalid(`Only Enter keypress is supported at step ${index + 1}.`);
        if (step.selector !== undefined && !VALID_SELECTOR(step.selector)) invalid(`Invalid selector at step ${index + 1}.`);
        break;
      }
      case 'manual_barrier': {
        if (typeof step.reason !== 'string' || !step.reason.trim()) invalid(`Invalid manual_barrier at step ${index + 1}.`);
        break;
      }
    }
  }
}

export function validateCaseRequest(input) {
  const { operation, name, description, draftId, importRef, valuesRef, intentRef, stepIndices, parameters, steps, values, replace, aliases } = input;
  if (Object.hasOwn(input, 'devtoolsJson') || Object.hasOwn(input, 'devtoolsPath') || Object.hasOwn(input, 'valuesPath')) {
    invalid('Raw devtoolsJson, devtoolsPath, and valuesPath inputs are not accepted on the model interface; use a trusted local importRef or valuesRef.');
  }
  if (Object.hasOwn(input, 'disabled') || Object.hasOwn(input, 'clearRecheck') || Object.hasOwn(input, 'needsRecheck')) {
    invalid('Workflow enable/disable and recheck status can only be changed by the user in Settings.');
  }
  if (!WORKFLOW_OPERATIONS.includes(operation)) invalid('Unsupported testCase operation: ' + operation);
  const validRef = (ref) => typeof ref === 'string' && WORKFLOW_REF_RE.test(ref);
  const forbidden = (cond, msg) => {
    if (cond) invalid(msg);
  };
  switch (operation) {
    case 'list':
      forbidden(
        name !== undefined || description !== undefined || draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for list.'
      );
      break;
    case 'show':
      if (!clean(name)) invalid('Give the case a name.');
      forbidden(
        description !== undefined || draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for show.'
      );
      break;
    case 'save':
      if (!clean(name)) invalid('Give the case a name.');
      if (aliases !== undefined) normalizeWorkflowAliases(aliases);
      if (description !== undefined && (typeof description !== 'string' || [...description].length > 500)) invalid('Invalid description.');
      forbidden(
        draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || values !== undefined,
        'Unexpected options for save.'
      );
      validateSteps(steps);
      break;
    case 'run':
      if (!clean(name)) invalid('Give the case a name.');
      if (values !== undefined && valuesRef !== undefined) invalid('Provide values (v1) or valuesRef (v2), not both.');
      if (valuesRef !== undefined && !validRef(valuesRef)) invalid('Provide a valid valuesRef.');
      forbidden(
        description !== undefined || draftId !== undefined || importRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for run.'
      );
      break;
    case 'start_record':
      if (name !== undefined && !clean(name)) invalid('Invalid recording name.');
      if (description !== undefined && (typeof description !== 'string' || [...description].length > 500)) invalid('Invalid description.');
      if (intentRef !== undefined && !validRef(intentRef)) invalid('Invalid intentRef.');
      forbidden(
        draftId !== undefined || importRef !== undefined || valuesRef !== undefined || stepIndices !== undefined ||
          parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for start_record.'
      );
      break;
    case 'stop_record':
      forbidden(
        name !== undefined || description !== undefined || draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for stop_record.'
      );
      break;
    case 'list_drafts':
      forbidden(
        name !== undefined || description !== undefined || draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for list_drafts.'
      );
      break;
    case 'discard_draft':
      if (typeof draftId !== 'string' || !/^[A-Za-z0-9_-]{4,80}$/.test(draftId)) invalid('Provide a valid draftId.');
      forbidden(
        name !== undefined || description !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for discard_draft.'
      );
      break;
    case 'save_draft':
      if (typeof draftId !== 'string' || !/^[A-Za-z0-9_-]{4,80}$/.test(draftId)) invalid('Provide a valid draftId.');
      if (!clean(name)) invalid('Give the workflow a name.');
      if (description !== undefined && (typeof description !== 'string' || [...description].length > 500)) invalid('Invalid description.');
      if (intentRef !== undefined && !validRef(intentRef)) invalid('Invalid intentRef.');
      if (aliases !== undefined) normalizeWorkflowAliases(aliases);
      forbidden(
        importRef !== undefined || valuesRef !== undefined || steps !== undefined || values !== undefined,
        'Unexpected options for save_draft.'
      );
      break;
    case 'import_devtools':
      if (!validRef(importRef)) invalid('Provide a valid importRef created by the local workflow CLI or host.');
      if (name !== undefined && !clean(name)) invalid('Invalid workflow name.');
      if (description !== undefined && (typeof description !== 'string' || [...description].length > 500)) invalid('Invalid description.');
      forbidden(
        draftId !== undefined || valuesRef !== undefined || intentRef !== undefined || stepIndices !== undefined || parameters !== undefined ||
          steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for import_devtools.'
      );
      break;
  }
}

const V1_ALLOWED_KEYS = new Set([
  'version',
  'name',
  'description',
  'target',
  'appKey',
  'appLabel',
  'aliases',
  'disabled',
  'needsRecheck',
  'lastRunAt',
  'lastSuccessAt',
  'lastFailureReason',
  'updatedAt',
  'steps'
]);

const V2_ALLOWED_KEYS = new Set([
  'version',
  'kind',
  'name',
  'description',
  'source',
  'recordingId',
  'target',
  'viewport',
  'parameters',
  'risky',
  'hasRiskySteps',
  'hasManualBarriers',
  'digest',
  'aliases',
  'disabled',
  'needsRecheck',
  'lastRunAt',
  'lastSuccessAt',
  'lastFailureReason',
  'createdAt',
  'updatedAt',
  'steps'
]);

const REPLAY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function validateOptionalMeta(data) {
  if (data.aliases !== undefined) normalizeWorkflowAliases(data.aliases);
  if (data.disabled !== undefined && typeof data.disabled !== 'boolean') invalid('Invalid disabled metadata.');
  if (data.needsRecheck !== undefined && typeof data.needsRecheck !== 'boolean') invalid('Invalid needsRecheck metadata.');
  if (data.recordingId !== undefined && (typeof data.recordingId !== 'string' || !REPLAY_ID_RE.test(data.recordingId))) {
    invalid('Invalid recordingId metadata.');
  }
  for (const field of ['lastRunAt', 'lastSuccessAt', 'updatedAt']) {
    if (data[field] !== undefined && (typeof data[field] !== 'string' || data[field].length > 64 || /[\x00-\x1f\x7f]/.test(data[field]))) {
      invalid(`Invalid ${field} metadata.`);
    }
  }
  if (data.lastFailureReason !== undefined && (typeof data.lastFailureReason !== 'string' || data.lastFailureReason.length > 120 || /[\x00-\x1f\x7f]/.test(data.lastFailureReason))) {
    invalid('Invalid lastFailureReason metadata.');
  }
  if (data.appKey !== undefined && (typeof data.appKey !== 'string' || !/^(?:win|web):[^\x00-\x1f\x7f]{1,200}$/u.test(data.appKey))) {
    invalid('Invalid appKey metadata.');
  }
  if (data.appLabel !== undefined && (typeof data.appLabel !== 'string' || !clean(data.appLabel))) {
    invalid('Invalid appLabel metadata.');
  }
}

export function workflowDigest(data) {
  return computeWorkflowDigest(data);
}

export function computeWorkflowContentDigest(data) {
  if (!data || typeof data !== 'object') return '';
  if (data.version === 2) return computeWorkflowDigest(data);
  return createHash('sha256')
    .update(JSON.stringify({ version: 1, name: data.name ?? '', target: data.target ?? null, steps: data.steps ?? [] }))
    .digest('hex');
}

export function computeWorkflowRevision(data) {
  if (!data || typeof data !== 'object') return '';
  return createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 24);
}

function validateDefinition(data) {
  if (!data || typeof data !== 'object') invalid('Unsupported saved case.');
  if (data.version === 1) {
    if (
      Object.keys(data).some((k) => !V1_ALLOWED_KEYS.has(k)) ||
      !clean(data.name) ||
      !data.target ||
      Object.keys(data.target).some((k) => !['kind', 'key'].includes(k)) ||
      !['browser', 'window'].includes(data.target.kind) ||
      !/^[a-f0-9]{64}$/.test(data.target.key)
    )
      invalid('Unsupported saved case.');
    validateOptionalMeta(data);
    validateSteps(data.steps);
    return data;
  }
  if (data.version === 2) {
    if (
      Object.keys(data).some((k) => !V2_ALLOWED_KEYS.has(k)) ||
      data.kind !== 'browser_workflow' ||
      !clean(data.name) ||
      !data.target ||
      data.target.kind !== 'browser' ||
      typeof data.target.origin !== 'string'
    ) {
      invalid('Unsupported saved browser workflow.');
    }
    if (data.target.origin) {
      const sanitized = sanitizeUrlForWorkflow(data.target.origin === 'file://' ? 'file:///' : data.target.origin);
      if (sanitized.origin !== data.target.origin) invalid('Invalid workflow origin.');
    }
    validateOptionalMeta(data);
    validateV2Steps(data.steps);
    const expected = computeWorkflowDigest(data);
    if (data.digest && data.digest !== expected) {
      invalid('Saved workflow integrity digest mismatch.');
    }
    return data;
  }
  invalid('Unsupported saved case.');
}

function parseDefinitionFromMarkdown(rawText) {
  const text = rawText.replace(/\r\n/g, '\n');
  const start = '\n' + fence + 'json\n',
    end = '\n' + fence;
  const at = text.indexOf(start),
    until = text.indexOf(end, at + start.length);
  if (at === -1 || until === -1) invalid('Missing case definition.');
  let data;
  try {
    data = JSON.parse(text.slice(at + start.length, until));
  } catch {
    invalid('Invalid JSON in local case.');
  }
  return validateDefinition(data);
}

async function readCase(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > 262144) invalid('Invalid local case file.');
  const handle = await open(file, 'r');
  try {
    const bytes = Buffer.alloc(262145);
    const size = (await handle.read(bytes, 0, bytes.length, 0)).bytesRead;
    if (size !== info.size || size > 262144) {
      throw Object.assign(Error('INVALID_TEST_CASE: File changed while reading.'), { code: 'CASE_CHANGED' });
    }
    return parseDefinitionFromMarkdown(bytes.subarray(0, size).toString('utf8'));
  } finally {
    await handle.close();
  }
}

export function getCaseSync(name, env = process.env) {
  if (!clean(name)) return null;
  const file = fileFor(name, env);
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 262144) return null;
    const data = parseDefinitionFromMarkdown(readFileSync(file, 'utf8'));
    if (data.name !== name) return null;
    if (data.version === 1) return { version: 1, name: data.name, target: data.target };
    const riskySteps = data.steps
      .map((s, i) => (s.risky ? { step: i + 1, type: s.type, riskReason: s.riskReason || 'sensitive_action' } : null))
      .filter(Boolean);
    return {
      version: 2,
      kind: 'browser_workflow',
      name: data.name,
      origin: data.target.origin,
      digest: data.digest ?? computeWorkflowDigest(data),
      hasRiskySteps: Boolean(data.hasRiskySteps || riskySteps.length > 0),
      riskySteps
    };
  } catch {
    return null;
  }
}

export async function getCase(name, env = process.env) {
  const file = fileFor(name, env);
  try {
    const data = await readCase(file);
    if (data.name !== name) invalid('Stored name changed. Save under a new name.');
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') throw Error('TEST_CASE_NOT_FOUND: ' + name);
    throw error;
  }
}

export async function listCaseDetails(env = process.env, { strictIO = false } = {}) {
  const dir = folder(env);
  let files;
  try {
    files = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (!strictIO && error.code === 'ENOENT') return { cases: [], skipped: 0 };
    throw error;
  }
  const cases = [];
  let skipped = 0;
  for (const file of files) {
    if (!file.isFile() || !/^case-.*-[a-f0-9]{64}\.md$/u.test(file.name)) continue;
    try {
      const data = await readCase(path.join(dir, file.name));
      if (path.basename(fileFor(data.name, env)) !== file.name) throw Error('renamed');
      cases.push(data);
    } catch (error) {
      // Never publish a partial search index after a transient read failure.
      if (strictIO && error.code) throw error;
      skipped++;
    }
  }
  cases.sort((a, b) => a.name.localeCompare(b.name));
  return { cases, skipped };
}

export async function listCases(env = process.env) {
  const { cases, skipped } = await listCaseDetails(env);
  return { cases: cases.map((item) => item.name), skipped };
}

export async function updateWorkflowMeta(name, patch = {}, env = process.env) {
  if (!clean(name)) invalid('Give the workflow a name.');
  const file = fileFor(name, env);
  return withLock(file, async () => {
    const data = await getCase(name, env);
    const liveRevision = computeWorkflowRevision(data);
    const liveDigest = computeWorkflowContentDigest(data);
    if (patch.requireExpectedVersion === true && (!patch.expectedRevision || !patch.expectedDigest)) {
      throw workflowConflict('workflow version check requires revision and digest.', liveRevision, liveDigest);
    }
    if (patch.expectedRevision !== undefined && liveRevision !== String(patch.expectedRevision)) {
      throw workflowConflict('workflow was modified since it was loaded.', liveRevision, liveDigest);
    }
    if (patch.expectedDigest !== undefined && liveDigest !== String(patch.expectedDigest)) {
      throw workflowConflict('workflow content changed.', liveRevision, liveDigest);
    }
    if (patch.requireEnabled === true && data.disabled === true) {
      return null;
    }
    const next = { ...data };
    if (Object.hasOwn(patch, 'aliases')) {
      const aliases = normalizeWorkflowAliases(patch.aliases);
      if (aliases.length) next.aliases = aliases;
      else delete next.aliases;
    }
    if (Object.hasOwn(patch, 'description')) {
      const cleanedDesc = patch.description === null || patch.description === '' ? undefined : cleanTextHint(patch.description, 500);
      if (cleanedDesc) next.description = cleanedDesc;
      else delete next.description;
    }
    if (Object.hasOwn(patch, 'disabled')) {
      if (typeof patch.disabled !== 'boolean') invalid('disabled must be boolean.');
      if (patch.disabled) next.disabled = true;
      else delete next.disabled;
    }
    if (Object.hasOwn(patch, 'needsRecheck')) {
      if (typeof patch.needsRecheck !== 'boolean') invalid('needsRecheck must be boolean.');
      if (patch.needsRecheck) next.needsRecheck = true;
      else {
        delete next.needsRecheck;
        delete next.lastFailureReason;
      }
    }
    if (Object.hasOwn(patch, 'lastRunAt') && typeof patch.lastRunAt === 'string') {
      next.lastRunAt = patch.lastRunAt;
    }
    if (Object.hasOwn(patch, 'lastSuccessAt') && typeof patch.lastSuccessAt === 'string') {
      next.lastSuccessAt = patch.lastSuccessAt;
    }
    if (Object.hasOwn(patch, 'lastFailureReason')) {
      const cleanedReason = cleanTextHint(patch.lastFailureReason, 100);
      if (cleanedReason) next.lastFailureReason = cleanedReason;
      else delete next.lastFailureReason;
    }
    next.updatedAt = new Date().toISOString();
    validateDefinition(next);
    await saveCase(next, true, env);
    return next;
  });
}

const RECHECK_IGNORED_REASONS = new Set([
  'COMPUTER_USE_CANCELLED',
  'WCU_APPROVAL_REQUIRED',
  'WCU_POLICY_DENIED',
  'WORKFLOW_DISABLED',
  'WORKFLOW_MANUAL_BARRIER',
  'WORKFLOW_REF_INVALID',
  'WORKFLOW_EXTENSION_UPDATE_REQUIRED',
  'INVALID_ARGUMENTS',
  'INVALID_TEST_CASE'
]);

export async function recordWorkflowOutcome(name, { ok, reason, expectedDigest } = {}, env = process.env) {
  if (!clean(name)) return null;
  const nowIso = new Date().toISOString();
  const code = String(reason ?? '').replace(/^WORKFLOW_STEP_FAILED\s*\(([^)]+)\).*$/, '$1').split(/[:\s]/)[0].trim();
  const identityGuard = {
    requireEnabled: true,
    ...(expectedDigest !== undefined ? { expectedDigest } : {})
  };
  if (ok) {
    return updateWorkflowMeta(name, { ...identityGuard, needsRecheck: false, lastRunAt: nowIso, lastSuccessAt: nowIso }, env).catch(() => null);
  }
  if (RECHECK_IGNORED_REASONS.has(code)) {
    return updateWorkflowMeta(name, { ...identityGuard, lastRunAt: nowIso }, env).catch(() => null);
  }
  return updateWorkflowMeta(
    name,
    { ...identityGuard, needsRecheck: true, lastRunAt: nowIso, lastFailureReason: cleanTextHint(reason || code || 'failed', 100) || 'failed' },
    env
  ).catch(() => null);
}

export async function deleteCase(name, { expectedRevision, expectedDigest, requireExpectedVersion = false } = {}, env = process.env) {
  if (!clean(name)) invalid('Give the workflow a name.');
  const file = fileFor(name, env);
  return withLock(file, async () => {
    try {
      const data = await readCase(file);
      if (data.name !== name) return false;
      const liveRevision = computeWorkflowRevision(data);
      const liveDigest = computeWorkflowContentDigest(data);
      if (requireExpectedVersion && (!expectedRevision || !expectedDigest)) {
        throw workflowConflict('workflow delete requires revision and digest.', liveRevision, liveDigest);
      }
      if (expectedRevision !== undefined && liveRevision !== String(expectedRevision)) {
        throw workflowConflict('workflow was modified since it was loaded.', liveRevision, liveDigest);
      }
      if (expectedDigest !== undefined && liveDigest !== String(expectedDigest)) {
        throw workflowConflict('workflow content changed.', liveRevision, liveDigest);
      }
      await unlink(file);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  });
}

function formatStepMarkdown(step, index) {
  if (step.type) {
    if (step.type === 'navigate') return `    ${index + 1}. navigate  ${step.urlTemplate}`;
    if (step.type === 'set_value') {
      const tag = step.sensitive ? ' [sensitive]' : '';
      return `    ${index + 1}. set_value  ${step.selector}  ($${step.inputKey})${tag}`;
    }
    if (step.type === 'click') {
      const labelPart = step.textHint ? ` "${step.textHint}"` : '';
      const riskPart = step.risky ? ' [risky]' : '';
      return `    ${index + 1}. click  ${step.selector}${labelPart}${riskPart}`;
    }
    if (step.type === 'wait_for') return `    ${index + 1}. wait_for  ${step.selector ?? step.urlPrefix}`;
    if (step.type === 'keypress') return `    ${index + 1}. keypress  ${step.key}${step.risky ? ' [risky]' : ''}`;
    if (step.type === 'manual_barrier') return `    ${index + 1}. manual_barrier  ${step.reason}`;
  }
  const target = [step.controlType, step.name].filter(Boolean).join(' · ');
  const parameter = step.parameter ? '  ($' + step.parameter + ')' : '';
  const region = step.region ? '  [' + step.region.join(', ') + ']' : '';
  return '    ' + (index + 1) + '. ' + step.action + '  ' + target + parameter + region;
}

export async function saveCase(data, replace, env = process.env) {
  const dir = folder(env);
  await mkdir(dir, { recursive: true });
  const file = fileFor(data.name, env),
    tmp = path.join(dir, '.pending-' + randomUUID());
  // Indented Markdown displays user-supplied names literally, even if they contain links or HTML.
  const lines = data.steps.map(formatStepMarkdown);
  const content = [
    '# Saved workflow',
    '',
    '    ' + data.name,
    ...(data.description ? ['', '    ' + data.description] : []),
    '',
    '## Steps',
    '',
    ...lines,
    '',
    '## Definition',
    '',
    fence + 'json',
    JSON.stringify(data, null, 2),
    fence,
    ''
  ].join('\n');
  const maxBytes = data.version === 2 ? 262144 : 65536;
  if (Buffer.byteLength(content) > maxBytes) {
    invalid(`The case exceeds ${data.version === 2 ? '256' : '64'} KiB. Shorten it before saving.`);
  }
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (replace) await rename(tmp, file);
    else await link(tmp, file);
  } catch (error) {
    if (error.code === 'EEXIST')
      throw Error('TEST_CASE_EXISTS: choose a new name or explicitly replace this case.');
    throw error;
  } finally {
    await unlink(tmp).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  return file;
}

export function summarizeWorkflowForModel(def) {
  if (!def || def.version !== 2) return def;
  return {
    version: 2,
    kind: 'browser_workflow',
    name: def.name,
    source: def.source,
    target: { kind: 'browser', origin: def.target?.origin || '' },
    parameters: (Array.isArray(def.parameters) ? def.parameters : []).map((p) => ({
      key: p.key,
      inputType: p.inputType || 'text',
      sensitive: p.sensitive === true,
      required: p.required !== false
    })),
    risky: def.risky === true,
    hasRiskySteps: def.hasRiskySteps === true,
    hasManualBarriers: def.hasManualBarriers === true,
    ...(Array.isArray(def.aliases) && def.aliases.length ? { aliases: def.aliases } : {}),
    ...(def.disabled ? { disabled: true } : {}),
    ...(def.needsRecheck ? { needsRecheck: true, ...(def.lastFailureReason ? { lastFailureReason: def.lastFailureReason } : {}) } : {}),
    ...(def.lastSuccessAt ? { lastSuccessAt: def.lastSuccessAt } : {}),
    digest: def.digest ?? computeWorkflowDigest(def),
    createdAt: def.createdAt,
    updatedAt: def.updatedAt,
    stepCount: Array.isArray(def.steps) ? def.steps.length : 0,
    steps: (def.steps ?? []).map((step, index) => ({
      step: index + 1,
      type: step.type,
      ...(step.inputKey ? { inputKey: step.inputKey, sensitive: step.sensitive === true } : {}),
      ...(step.key ? { key: step.key } : {}),
      ...(step.reason ? { reason: step.reason } : {}),
      ...(step.risky ? { risky: true, riskReason: step.riskReason } : {})
    }))
  };
}

const stableJson = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
      : item
  );

function draftReceiptPath(draftId, env = process.env) {
  return path.join(draftsDir(env), `.receipt-${draftId}.json`);
}

function computeDraftSaveRequestKey(input, draftDigest) {
  return createHash('sha256')
    .update(
      stableJson({
        draftId: String(input.draftId ?? ''),
        draftDigest: String(draftDigest ?? ''),
        name: String(input.name ?? ''),
        description: input.description ?? null,
        stepIndices: Array.isArray(input.stepIndices) ? input.stepIndices : null,
        parameters: input.parameters ?? null,
        aliases: Array.isArray(input.aliases) ? normalizeWorkflowAliases(input.aliases) : null,
        replace: input.replace === true
      })
    )
    .digest('hex');
}

async function readDraftReceipt(receiptFile) {
  try {
    const info = await lstat(receiptFile);
    if (!info.isFile() || info.size > 65536) return null;
    const parsed = JSON.parse(await readFile(receiptFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.requestKey !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeDraftReceipt(receiptFile, receipt) {
  const dir = path.dirname(receiptFile);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.receipt-tmp-${randomUUID()}.json`);
  const payload = JSON.stringify(receipt, null, 2) + '\n';
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, receiptFile);
  } finally {
    await unlink(tmp).catch((err) => {
      if (err?.code !== 'ENOENT') throw err;
    });
  }
}

function draftSaveResult(receipt, idempotent = false) {
  return {
    saved: receipt.name,
    file: receipt.file,
    version: 2,
    digest: receipt.digest,
    stepCount: receipt.stepCount,
    hasRiskySteps: receipt.hasRiskySteps,
    hasManualBarriers: receipt.hasManualBarriers,
    parameters: receipt.parameters,
    ...(idempotent ? { idempotent: true } : {}),
  };
}

function normalizeDraftScope(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return null;
  const out = {};
  if (typeof scope.principal === 'string' && scope.principal.trim()) out.principal = scope.principal.trim();
  if (typeof scope.connectionId === 'string' && scope.connectionId.trim()) out.connectionId = scope.connectionId.trim();
  if (scope.browserSession === null || scope.browserSession === '' || scope.browserSession === 'default') {
    out.browserSession = 'default';
  } else if (typeof scope.browserSession === 'string' && scope.browserSession.trim()) {
    out.browserSession = scope.browserSession.trim();
  }
  return Object.keys(out).length ? out : null;
}

export async function saveDraftAsWorkflow(input, env = process.env, preloadedDraft = null, options = {}) {
  if (!clean(input?.name)) invalid('Give the workflow a name.');
  const draftPath = draftFilePath(input?.draftId, env);
  const casePath = fileFor(input.name, env);
  const receiptFile = draftReceiptPath(input.draftId, env);
  const normalizedOptScope = normalizeDraftScope(options.scope);

  if (options.receiptOnly && !await readDraftReceipt(receiptFile)) return null;
  // Fixed lock order: draft lock -> workflow case lock (prevents AB-BA deadlock).
  return withLock(draftPath, () =>
    withLock(casePath, async () => {
      const existingReceipt = await readDraftReceipt(receiptFile);
      const liveCase = () => getCase(input.name, env).catch(error => {
        if (String(error.message).startsWith('TEST_CASE_NOT_FOUND:')) return null;
        throw error;
      });
      if (existingReceipt) {
        const receiptScope = normalizeDraftScope(existingReceipt.scope);
        if ((normalizedOptScope || receiptScope) && stableJson(normalizedOptScope ?? {}) !== stableJson(receiptScope ?? {})) {
          throw Error('WORKFLOW_DRAFT_NOT_FOUND: ' + input.draftId);
        }
        const key = computeDraftSaveRequestKey(input, existingReceipt.draftDigest);
        if (key !== existingReceipt.requestKey) throw Error('WORKFLOW_DRAFT_CONFLICT: this draft was already saved with different parameters.');
        if (existingReceipt.phase === 'committed') {
          await discardDraftUnlocked(input.draftId, env).catch(error => {
            if (!String(error.message).startsWith('WORKFLOW_DRAFT_NOT_FOUND:')) throw error;
          });
          return draftSaveResult(existingReceipt, true);
        }
        if (existingReceipt.phase !== 'pending') {
          if (options.receiptOnly) return null;
          throw Error('WORKFLOW_DRAFT_CONFLICT: draft save receipt has an invalid phase.');
        }
        const live = await liveCase();
        const liveRev = computeWorkflowRevision(live);
        // Only promote a pending receipt to committed when the live case on disk
        // actually proves publication occurred (and differs from pre-save revision).
        if (live !== null && liveRev === existingReceipt.revision && existingReceipt.revision !== existingReceipt.previousRevision) {
          await writeDraftReceipt(receiptFile, { ...existingReceipt, phase: 'committed' });
          await discardDraftUnlocked(input.draftId, env).catch(error => {
            if (!String(error.message).startsWith('WORKFLOW_DRAFT_NOT_FOUND:')) throw error;
          });
          return draftSaveResult(existingReceipt, true);
        }
        if (liveRev !== existingReceipt.previousRevision) {
          throw Error('WORKFLOW_DRAFT_CONFLICT: the destination changed after the save started.');
        }
      }
      if (options.receiptOnly) return null;
      const liveDraft = await getDraft(input.draftId, env, { scope: options.scope });
      const draft = preloadedDraft ?? liveDraft;
      const draftDigest = computeDraftDigest(draft);
      if (existingReceipt && existingReceipt.draftDigest !== draftDigest) {
        throw Error('WORKFLOW_DRAFT_CONFLICT: the draft changed after approval.');
      }

      let selectedSteps = draft.steps;
      if (Array.isArray(input.stepIndices)) {
        const seen = new Set();
        selectedSteps = [];
        for (const idx of input.stepIndices) {
          if (!Number.isInteger(idx) || idx < 1 || idx > draft.steps.length) {
            invalid(`stepIndices entry ${idx} is out of range (1..${draft.steps.length}).`);
          }
          if (!seen.has(idx)) {
            seen.add(idx);
            selectedSteps.push(draft.steps[idx - 1]);
          }
        }
      }
      if (!selectedSteps.length) {
        invalid('Draft has no steps to save.');
      }
      // Ensure every saved v2 click step is marked risky so pre-execute always
      // prompts and signs the step index before replay.
      selectedSteps = selectedSteps.map((step) => {
        if (step?.type === 'click' && step.risky !== true) {
          const risk = classifyWorkflowClickRisk({
            selector: step.selector,
            fallbackSelectors: step.fallbackSelectors,
            textHint: step.textHint
          });
          return { ...step, risky: true, riskReason: risk.riskReason };
        }
        return step;
      });
      validateV2Steps(selectedSteps);

      const parameters = buildDraftParameters(selectedSteps);
      if (input.parameters && typeof input.parameters === 'object') {
        for (const param of parameters) {
          const override = input.parameters[param.key];
          if (!override || typeof override !== 'object') continue;
          if (typeof override.description === 'string') {
            param.description = cleanTextHint(override.description, 200);
          }
          if (typeof override.required === 'boolean') {
            param.required = override.required;
          }
        }
      }

      const firstNav = selectedSteps.find((s) => s.type === 'navigate');
      const origin = draft.expectedOrigin || firstNav?.origin || '';
      const route = draft.expectedRoute || firstNav?.urlTemplate || '';
      const routeQueryOrHashRedacted = Boolean(draft.expectedRouteQueryOrHashRedacted || firstNav?.queryOrHashRedacted);
      const nowIso = existingReceipt?.committedAt ?? new Date().toISOString();
      const definition = {
        version: 2,
        kind: 'browser_workflow',
        name: input.name,
        ...(input.description || draft.description
          ? { description: cleanTextHint(input.description || draft.description, 500) }
          : {}),
        source: draft.source,
        ...(draft.source !== 'devtools' && typeof draft.recordingId === 'string' && REPLAY_ID_RE.test(draft.recordingId)
          ? { recordingId: draft.recordingId }
          : {}),
        target: {
          kind: 'browser',
          origin,
          ...(route ? { route } : {}),
          ...(routeQueryOrHashRedacted ? { routeQueryOrHashRedacted: true } : {}),
          ...(draft.expectedTitleHint ? { titleHint: draft.expectedTitleHint } : {})
        },
        ...(draft.viewport ? { viewport: draft.viewport } : {}),
        parameters,
        risky: selectedSteps.some((s) => s.risky === true),
        hasRiskySteps: selectedSteps.some((s) => s.risky === true),
        hasManualBarriers: selectedSteps.some((s) => s.type === 'manual_barrier'),
        ...(Array.isArray(input.aliases) && input.aliases.length ? { aliases: normalizeWorkflowAliases(input.aliases) } : {}),
        createdAt: draft.createdAt || nowIso,
        updatedAt: nowIso,
        steps: selectedSteps
      };
      definition.digest = workflowDigest(definition);

      validateDefinition(definition);
      const previousRevision = computeWorkflowRevision(await liveCase());
      if (previousRevision && input.replace !== true) throw Error('TEST_CASE_EXISTS: choose a new name or explicitly replace this case.');
      const file = casePath;
      const receipt = {
        version: 1,
        phase: 'pending',
        previousRevision,
        ...(options.scope ? { scope: options.scope } : {}),
        draftId: input.draftId,
        draftDigest,
        requestKey: computeDraftSaveRequestKey(input, draftDigest),
        name: definition.name,
        file,
        digest: definition.digest,
        revision: computeWorkflowRevision(definition),
        stepCount: definition.steps.length,
        hasRiskySteps: definition.hasRiskySteps,
        hasManualBarriers: definition.hasManualBarriers,
        parameters: definition.parameters,
        committedAt: nowIso
      };
      if (!existingReceipt) await writeDraftReceipt(receiptFile, receipt);
      else if (existingReceipt.revision !== receipt.revision || previousRevision !== existingReceipt.previousRevision) {
        throw Error('WORKFLOW_DRAFT_CONFLICT: the save no longer matches its recorded intent.');
      }
      await saveCase(definition, input.replace === true, env);
      await options.onAfterPublish?.({ receiptFile, receipt, file });
      await writeDraftReceipt(receiptFile, { ...receipt, phase: 'committed' });
      if (typeof options?.onAfterCaseSaved === 'function') {
        await options.onAfterCaseSaved({ draftId: input.draftId, file, receiptFile, receipt });
      }
      await discardDraftUnlocked(input.draftId, env);
      return draftSaveResult(receipt);
    })
  );
}

export function formatWorkflowManagementItem(data) {
  if (!data || typeof data !== 'object') return null;
  const contentDigest = computeWorkflowContentDigest(data);
  return {
    name: data.name,
    version: data.version,
    kind: data.version === 2 ? 'browser_workflow' : 'desktop_workflow',
    ...(data.description ? { description: data.description } : {}),
    ...(data.source ? { source: data.source } : {}),
    target: data.target,
    ...(data.appKey ? { appKey: data.appKey } : {}),
    ...(data.appLabel ? { appLabel: data.appLabel } : {}),
    aliases: Array.isArray(data.aliases) ? data.aliases : [],
    disabled: data.disabled === true,
    needsRecheck: data.needsRecheck === true,
    ...(data.lastFailureReason ? { lastFailureReason: data.lastFailureReason } : {}),
    ...(data.lastRunAt ? { lastRunAt: data.lastRunAt } : {}),
    ...(data.lastSuccessAt ? { lastSuccessAt: data.lastSuccessAt } : {}),
    ...(data.createdAt ? { createdAt: data.createdAt } : {}),
    ...(data.updatedAt ? { updatedAt: data.updatedAt } : {}),
    stepCount: Array.isArray(data.steps) ? data.steps.length : 0,
    ...(Array.isArray(data.parameters) ? { parameters: data.parameters } : {}),
    risky: data.risky === true,
    hasRiskySteps: data.hasRiskySteps === true,
    hasManualBarriers: data.hasManualBarriers === true,
    digest: contentDigest,
    revision: computeWorkflowRevision(data)
  };
}

export async function listWorkflowsManagement(env = process.env) {
  const { cases, skipped } = await listCaseDetails(env);
  return { workflows: cases.map(formatWorkflowManagementItem), skipped };
}

export async function showWorkflowManagement(name, env = process.env) {
  const data = await getCase(name, env);
  return {
    ...formatWorkflowManagementItem(data),
    steps: data.steps
  };
}

export async function editWorkflowManagement(
  name,
  { aliases, description, expectedRevision, expectedDigest, requireExpectedVersion = true } = {},
  env = process.env
) {
  const patch = {
    ...(aliases !== undefined ? { aliases } : {}),
    ...(description !== undefined ? { description } : {}),
    expectedRevision,
    expectedDigest,
    requireExpectedVersion
  };
  const updated = await updateWorkflowMeta(name, patch, env);
  return formatWorkflowManagementItem(updated);
}

export async function setWorkflowDisabledManagement(
  name,
  disabled,
  { expectedRevision, expectedDigest, requireExpectedVersion = true } = {},
  env = process.env
) {
  const updated = await updateWorkflowMeta(
    name,
    { disabled: Boolean(disabled), expectedRevision, expectedDigest, requireExpectedVersion },
    env
  );
  return formatWorkflowManagementItem(updated);
}

export async function clearWorkflowRecheckManagement(
  name,
  { expectedRevision, expectedDigest, requireExpectedVersion = true } = {},
  env = process.env
) {
  const updated = await updateWorkflowMeta(
    name,
    { needsRecheck: false, expectedRevision, expectedDigest, requireExpectedVersion },
    env
  );
  return formatWorkflowManagementItem(updated);
}

export async function prepareDeleteWorkflow(
  name,
  { expectedRevision, expectedDigest, ttlMs, scope, env = process.env, now = Date.now() } = {}
) {
  if (!clean(name)) invalid('Give the workflow a name.');
  sweepExpiredRefsSync(env, now);
  const file = fileFor(name, env);
  const snapshot = await withLock(file, async () => {
    const data = await getCase(name, env);
    const liveRevision = computeWorkflowRevision(data);
    const liveDigest = computeWorkflowContentDigest(data);
    if (expectedRevision !== undefined && liveRevision !== String(expectedRevision)) {
      throw workflowConflict('workflow was modified since it was loaded.', liveRevision, liveDigest);
    }
    if (expectedDigest !== undefined && liveDigest !== String(expectedDigest)) {
      throw workflowConflict('workflow content changed.', liveRevision, liveDigest);
    }
    return { name: data.name, revision: liveRevision, digest: liveDigest };
  });
  const ref = await createDeleteRef({
    targetType: 'workflow',
    name: snapshot.name,
    revision: snapshot.revision,
    digest: snapshot.digest,
    ttlMs,
    scope,
    env,
    now
  });
  return {
    deleteToken: ref.deleteRef,
    name: snapshot.name,
    revision: snapshot.revision,
    digest: snapshot.digest,
    expiresAt: ref.expiresAt
  };
}

export async function confirmDeleteWorkflow(
  name,
  { token, expectedRevision, expectedDigest, scope, env = process.env, now = Date.now() } = {}
) {
  if (!clean(name)) invalid('Give the workflow a name.');
  sweepExpiredRefsSync(env, now);
  if (typeof token !== 'string' || !WORKFLOW_REF_RE.test(token) ||
      !peekValidDeleteRefSync(token, { targetType: 'workflow', name }, env, now, scope)) {
    throw Object.assign(Error('WORKFLOW_REF_INVALID: delete confirmation token is required.'), { code: 'WORKFLOW_REF_INVALID' });
  }
  const file = fileFor(name, env);
  return withLock(file, async () => {
    let data;
    try {
      data = await readCase(file);
    } catch (error) {
      if (error?.code === 'ENOENT') throw Error('TEST_CASE_NOT_FOUND: ' + name);
      throw error;
    }
    if (data.name !== name) throw Error('TEST_CASE_NOT_FOUND: ' + name);
    const liveRevision = computeWorkflowRevision(data);
    const liveDigest = computeWorkflowContentDigest(data);
    if (expectedRevision !== undefined && liveRevision !== String(expectedRevision)) {
      throw workflowConflict('workflow was modified since it was loaded.', liveRevision, liveDigest);
    }
    if (expectedDigest !== undefined && liveDigest !== String(expectedDigest)) {
      throw workflowConflict('workflow content changed.', liveRevision, liveDigest);
    }
    const peeked = peekValidDeleteRefSync(token, { targetType: 'workflow', name: data.name }, env, now, scope);
    if (!peeked) {
      throw Object.assign(
        Error('WORKFLOW_REF_INVALID: delete confirmation token is invalid, expired, or does not match this workflow.'),
        { code: 'WORKFLOW_REF_INVALID' }
      );
    }
    if (peeked.binding?.revision !== liveRevision || peeked.binding?.digest !== liveDigest) {
      throw workflowConflict('workflow was modified after delete confirmation was prepared.', liveRevision, liveDigest);
    }
    await consumeDeleteRef(
      token,
      { targetType: 'workflow', name: data.name, revision: liveRevision, digest: liveDigest },
      { env, now, scope }
    );
    await unlink(file);
    return { deleted: true, name: data.name, revision: liveRevision, digest: liveDigest };
  });
}

function identity(state) {
  if (state.url !== undefined) {
    const url = new URL(state.url);
    if (!['https:', 'http:', 'file:'].includes(url.protocol)) invalid('Use an application page.');
    return { kind: 'browser', key: digest(url.protocol + '//' + url.host + '\n' + url.pathname) };
  }
  // WinForms appends a process-specific suffix to its registered window class.
  if (!state.application) invalid('Cannot identify the target application.');
  return {
    kind: 'window',
    key: digest(
      state.application.toLowerCase() +
        '\n' +
        state.title +
        '\n' +
        String(state.className).replace(/\.app\.0\..*$/i, '.app')
    )
  };
}

function bindings(steps, values = {}) {
  const needed = new Set(steps.filter((s) => s.action === 'set_value').map((s) => s.parameter));
  if (Object.keys(values).some((k) => !needed.has(k))) invalid('Unknown input parameter.');
  for (const key of needed)
    if (!Object.hasOwn(values, key) || typeof values[key] !== 'string' || values[key].length > 8192)
      invalid('Supply a string for ' + key + '.');
  return values;
}

function bindWorkflowValues(steps, rawInput = {}) {
  if (rawInput !== undefined && (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput))) {
    invalid('values must be an object.');
  }
  const inputMap = rawInput ?? {};
  const needed = new Map();
  for (const step of steps) {
    if (step.type !== 'set_value') continue;
    const prev = needed.get(step.inputKey);
    needed.set(step.inputKey, {
      required: (prev?.required ?? false) || step.required !== false,
      sensitive: (prev?.sensitive ?? false) || step.sensitive === true
    });
  }
  if (Object.keys(inputMap).some((k) => !needed.has(k))) {
    invalid('Unknown input parameter.');
  }
  for (const [key, meta] of needed) {
    // Sensitive parameters ALWAYS halt at execution with WORKFLOW_MANUAL_BARRIER.
    if (meta.sensitive) continue;
    if (!Object.hasOwn(inputMap, key) || typeof inputMap[key] !== 'string' || inputMap[key].length > 8192) {
      invalid('Supply a string for ' + key + '.');
    }
  }
  return inputMap;
}

function requiredTools(step) {
  if (step.action === 'clickText') return ['ocr', 'click'];
  if (step.region) return ['ocr'];
  if (step.action === 'expectText') return ['wait_for'];
  return step.action === 'expect' ? ['find'] : ['find', step.action];
}

function requiredV2Tools(step) {
  switch (step.type) {
    case 'navigate':
      return ['set_value'];
    case 'click':
      return [step.clickCount === 2 ? 'double_click' : 'click'];
    case 'set_value':
      return ['set_value'];
    case 'wait_for':
      return ['wait_for'];
    case 'keypress':
      return ['keypress'];
    default:
      return [];
  }
}

const nativeOptions = {
  invoke: { fallbackClick: false },
  click: { dispatch: 'background' },
  set_value: { fallbackType: false }
};

const isExpectation = (step) => step.action === 'expect' || step.action === 'expectText';
const sameControl = (step) => (candidate) =>
  candidate.name === step.name && (!step.automationId || candidate.automationId === step.automationId);
const STALE_HINT =
  'The expected result was already showing before the step that should produce it, so this run could not tell a working step from a broken one. Reset the window or page (or record an expected result that appears only after the steps) and run again.';

function checkActionResult(result, allowQueuedClick = false) {
  if (
    result?.dialog ||
    result?.fileChooser ||
    result?.openedTabs?.length ||
    result?.tabClosed ||
    result?.stillLoading
  )
    throw Error('TEST_CASE_TARGET_CHANGED');
  if (result?.ok !== true) throw Error('unconfirmedAction');
  if (allowQueuedClick && result.method === 'postmessage') return;
  if (result.verified === false || result.verification === 'unconfirmed') throw Error('unconfirmedAction');
}

export async function resolveSingleSelector(lane, tab, selector) {
  const send = (method, params) =>
    typeof lane.send === 'function' ? lane.send(tab, method, params) : tab.browser.cdp.send(method, params, tab.sessionId);

  // Extension 0.1.3+ static MV3 selector resolution (zero dynamic JS over native pipe).
  if (tab?.browser?.source === 'extension') {
    const res = await send('WCU.workflowResolveSelector', { selector });
    if (!res || typeof res !== 'object') return { status: 'missing' };
    if (res.documentChanged) return { status: 'missing', documentChanged: true, documentVersion: res.documentVersion };
    if (res.status === 'found' && Number.isInteger(res.backendNodeId) && res.backendNodeId > 0) {
      return { status: 'found', backendNodeId: res.backendNodeId, ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {}) };
    }
    if (res.status === 'ambiguous' && Number.isInteger(res.count)) {
      return { status: 'ambiguous', count: res.count, ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {}) };
    }
    return { status: 'missing', ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {}) };
  }

  if (!selector.startsWith('text=') && typeof lane.getBackendNodeForSelector === 'function') {
    let res;
    try {
      res = await lane.getBackendNodeForSelector(tab, selector);
    } catch (error) {
      if (/Could not find node/i.test(String(error?.message)) && typeof lane.send === 'function') {
        await lane.send(tab, 'DOM.getDocument', { depth: 0 }).catch(() => {});
        res = await lane.getBackendNodeForSelector(tab, selector);
      } else {
        throw error;
      }
    }
    if (!res) return { status: 'missing' };
    if (typeof res === 'number' && res > 0) return { status: 'found', backendNodeId: res };
    if (typeof res === 'object') {
      // Leased replay and recording callers still consume the original
      // found/ambiguous/count fields and the node metadata.
      if (Number.isInteger(res.count) && res.count === 0) return { ...res, status: 'missing' };
      if (Number.isInteger(res.count) && res.count > 1) return { ...res, status: 'ambiguous' };
      if (res.backendNodeId) return { ...res, status: 'found' };
    }
    return { status: 'missing' };
  }

  const resolveInFrame = async () => {
    if (selector.startsWith('text=')) {
      const targetText = selector.slice('text='.length).trim();
      let objectId = '';
      try {
        const evalRes = await send('Runtime.evaluate', {
          expression: `(() => {
            const want = ${JSON.stringify(targetText)}.replace(/\\s+/g, ' ').trim();
            const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], [role="link"], label, input[type="submit"], input[type="button"]'));
            const matches = nodes.filter(el => {
              const t = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
              return t === want;
            });
            globalThis.__wcuWorkflowMatchedNodes = matches;
            return matches.length;
          })()`,
          returnByValue: true
        });
        const count = Number(evalRes?.result?.value ?? 0);
        if (count === 0) return { status: 'missing' };
        if (count > 1) return { status: 'ambiguous', count };
        const obj = await send('Runtime.evaluate', {
          expression: 'globalThis.__wcuWorkflowMatchedNodes && globalThis.__wcuWorkflowMatchedNodes[0]',
          returnByValue: false
        });
        objectId = obj?.result?.objectId || '';
        if (!objectId) return { status: 'missing' };
        const described = await send('DOM.describeNode', { objectId });
        const backendNodeId = described?.node?.backendNodeId;
        return backendNodeId ? { status: 'found', backendNodeId } : { status: 'missing' };
      } finally {
        if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
        await send('Runtime.evaluate', {
          expression: 'try { delete globalThis.__wcuWorkflowMatchedNodes; } catch {}',
          returnByValue: true
        }).catch(() => {});
      }
    }

    let objectId = '';
    try {
      const evalRes = await send('Runtime.evaluate', {
        expression: `(() => {
          try {
            return document.querySelectorAll(${JSON.stringify(selector)}).length;
          } catch {
            return -1;
          }
        })()`,
        returnByValue: true
      });
      const count = Number(evalRes?.result?.value ?? 0);
      if (count <= 0) return { status: 'missing' };
      if (count > 1) return { status: 'ambiguous', count };
      const obj = await send('Runtime.evaluate', {
        expression: `document.querySelector(${JSON.stringify(selector)})`,
        returnByValue: false
      });
      objectId = obj?.result?.objectId || '';
      if (!objectId) return { status: 'missing' };
      const described = await send('DOM.describeNode', { objectId });
      const backendNodeId = described?.node?.backendNodeId;
      return backendNodeId ? { status: 'found', backendNodeId } : { status: 'missing' };
    } finally {
      if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
    }
  };

  if (typeof lane.frames?.scope === 'function') {
    return lane.frames.scope(resolveInFrame);
  }
  return resolveInFrame();
}

async function resolveWorkflowTarget(lane, tab, step) {
  const candidates = [step.selector, ...(step.fallbackSelectors ?? [])].filter(Boolean);
  let ambiguousCount = 0;
  let documentChanged = false;
  const uniqueMatches = new Map();
  for (const cand of candidates) {
    try {
      const outcome = await resolveSingleSelector(lane, tab, cand);
      if (outcome.documentChanged) {
        documentChanged = true;
        break;
      }
      if (outcome.status === 'found') {
        if (!uniqueMatches.has(outcome.backendNodeId)) {
          uniqueMatches.set(outcome.backendNodeId, { selector: cand, documentVersion: outcome.documentVersion });
        }
      } else if (outcome.status === 'ambiguous') {
        ambiguousCount ||= outcome.count;
      }
    } catch {
      // Try next fallback selector cleanly.
    }
  }
  if (documentChanged) {
    return { found: false, documentChanged: true };
  }
  if (uniqueMatches.size > 1) {
    return { found: false, conflicting: true, distinctMatches: uniqueMatches.size };
  }
  if (uniqueMatches.size === 1) {
    const [[backendNodeId, info]] = uniqueMatches.entries();
    return { found: true, backendNodeId, selector: info.selector, ...(info.documentVersion !== undefined ? { documentVersion: info.documentVersion } : {}) };
  }
  return { found: false, ...(ambiguousCount ? { ambiguous: true, count: ambiguousCount } : {}) };
}

function originOfUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl ?? ''));
    if (parsed.protocol === 'file:') return 'file://';
    return parsed.origin;
  } catch {
    return '';
  }
}

function hasRedactedPath(route) {
  return parseWorkflowRoute(route)?.segments.includes(':token') ?? false;
}

async function inspectLiveInputSensitivity(lane, tab, backendNodeId, expectedDocVersion) {
  const send =
    typeof lane?.send === 'function'
      ? (m, p) => lane.send(tab, m, p)
      : tab?.browser?.cdp?.send
        ? (m, p) => tab.browser.cdp.send(m, p, tab.sessionId)
        : tab?.cdp?.send
          ? tab.cdp.send.bind(tab.cdp)
          : null;
  if (!send || typeof backendNodeId !== 'number') {
    return { sensitive: true, reason: 'unverified_input' };
  }
  if (tab?.browser?.source === 'extension') {
    try {
      const res = await send('WCU.workflowInspectInput', {
        backendNodeId,
        ...(expectedDocVersion !== undefined ? { expectedDocVersion } : {})
      });
      if (!res || typeof res.sensitive !== 'boolean') return { sensitive: true, reason: 'unverified_input' };
      return {
        sensitive: res.sensitive,
        ...(res.reason ? { reason: res.reason } : {}),
        ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {})
      };
    } catch {
      return { sensitive: true, reason: 'unverified_input' };
    }
  }
  let objectId = '';
  try {
    const described = await send('DOM.describeNode', { backendNodeId });
    const attrs = described?.node?.attributes;
    if (!described?.node || !Array.isArray(attrs)) {
      return { sensitive: true, reason: 'unverified_input' };
    }
    const attrMap = Object.create(null);
    for (let i = 0; i + 1 < attrs.length; i += 2) {
      const k = String(attrs[i] ?? '').toLowerCase();
      attrMap[k] = String(attrs[i + 1] ?? '').trim();
    }
    if (
      isSensitiveFieldMeta({
        inputType: attrMap.type || '',
        autocomplete: attrMap.autocomplete || '',
        name: attrMap.name || '',
        id: attrMap.id || '',
        ariaLabel: attrMap['aria-label'] || '',
        placeholder: attrMap.placeholder || ''
      })
    ) {
      return { sensitive: true, reason: 'live_sensitive_field' };
    }
    const resolved = await send('DOM.resolveNode', { backendNodeId });
    objectId = resolved?.object?.objectId || '';
    if (!objectId) {
      return { sensitive: true, reason: 'unverified_input' };
    }
    let liveMeta = null;
    try {
      const evalRes = await send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() {
          if (!this || this.nodeType !== 1) return null;
          const attr = (k) => String(this.getAttribute(k) || '').trim();
          const labelParts = [];
          if (this.labels && this.labels.length) {
            for (const lbl of Array.from(this.labels).slice(0, 4)) {
              const txt = String(lbl.innerText || lbl.textContent || '').trim();
              if (txt) labelParts.push(txt);
            }
          }
          const labelledBy = attr('aria-labelledby');
          if (labelledBy) {
            for (const refId of labelledBy.split(/\\s+/).slice(0, 4)) {
              const refEl = refId ? document.getElementById(refId) : null;
              const txt = refEl ? String(refEl.innerText || refEl.textContent || '').trim() : '';
              if (txt) labelParts.push(txt);
            }
          }
          const closestLabel = this.closest ? this.closest('label') : null;
          if (closestLabel) {
            const txt = String(closestLabel.innerText || closestLabel.textContent || '').trim();
            if (txt) labelParts.push(txt);
          }
          return {
            inputType: String((typeof this.type === 'string' && this.type) || attr('type') || '').trim(),
            autocomplete: attr('autocomplete'),
            name: attr('name'),
            id: attr('id'),
            ariaLabel: [attr('aria-label'), ...labelParts].filter(Boolean).join(' ').slice(0, 240),
            placeholder: attr('placeholder')
          };
        }`,
        returnByValue: true
      });
      if (evalRes?.exceptionDetails) {
        return { sensitive: true, reason: 'unverified_input' };
      }
      liveMeta = evalRes?.result?.value ?? null;
    } finally {
      if (objectId) {
        await send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
    if (!liveMeta || typeof liveMeta !== 'object') {
      return { sensitive: true, reason: 'unverified_input' };
    }
    const meta = {
      inputType: liveMeta.inputType || attrMap.type || '',
      autocomplete: liveMeta.autocomplete || attrMap.autocomplete || '',
      name: liveMeta.name || attrMap.name || '',
      id: liveMeta.id || attrMap.id || '',
      ariaLabel: liveMeta.ariaLabel || attrMap['aria-label'] || '',
      placeholder: liveMeta.placeholder || attrMap.placeholder || ''
    };
    if (isSensitiveFieldMeta(meta)) {
      return { sensitive: true, reason: 'live_sensitive_field' };
    }
    return { sensitive: false };
  } catch {
    return { sensitive: true, reason: 'unverified_input' };
  }
}

function collectNodeText(node, depth = 0) {
  if (!node || depth > 4) return '';
  if (node.nodeType === 3) return String(node.nodeValue ?? '');
  if (!Array.isArray(node.children)) return '';
  return node.children.map((c) => collectNodeText(c, depth + 1)).join(' ');
}

async function inspectLiveClickRisk(lane, tab, backendNodeId, expectedDocVersion) {
  const send =
    typeof lane?.send === 'function'
      ? (m, p) => lane.send(tab, m, p)
      : tab?.browser?.cdp?.send
        ? (m, p) => tab.browser.cdp.send(m, p, tab.sessionId)
        : tab?.cdp?.send
          ? tab.cdp.send.bind(tab.cdp)
          : null;
  if (!send || typeof backendNodeId !== 'number') {
    return { risky: true, reason: 'unverified_click_target' };
  }
  if (tab?.browser?.source === 'extension') {
    try {
      const res = await send('WCU.workflowInspectClick', {
        backendNodeId,
        ...(expectedDocVersion !== undefined ? { expectedDocVersion } : {})
      });
      if (!res || typeof res.risky !== 'boolean') return { risky: true, reason: 'unverified_click_target' };
      return {
        risky: res.risky,
        ...(res.reason ? { reason: res.reason } : {}),
        ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {})
      };
    } catch {
      return { risky: true, reason: 'unverified_click_target' };
    }
  }

  let info = null;
  let objectId = '';
  try {
    const resolved = await send('DOM.resolveNode', { backendNodeId }).catch(() => null);
    objectId = resolved?.object?.objectId || '';
    if (objectId) {
      const evalRes = await send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() {
          if (!this || this.nodeType !== 1) return null;
          const tag = String(this.tagName || '').toLowerCase();
          const attrType = String(this.getAttribute('type') || '').toLowerCase().trim();
          const propType = typeof this.type === 'string' ? this.type.toLowerCase().trim() : '';
          const type = propType || attrType;
          const role = String(this.getAttribute('role') || '').toLowerCase().trim();
          const name = String(this.getAttribute('name') || '').trim();
          const id = String(this.getAttribute('id') || '').trim();
          const ariaLabel = String(this.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
          const text = String(this.innerText || this.textContent || '').replace(/\\s+/g, ' ').trim();
          const inForm = Boolean(this.form || (typeof this.closest === 'function' && this.closest('form')));
          return { tag, type, role, name, id, ariaLabel, text, inForm };
        }`,
        returnByValue: true
      });
      if (evalRes?.result?.value && typeof evalRes.result.value === 'object') {
        info = evalRes.result.value;
      }
    }
  } catch {
    return { risky: true, reason: 'unverified_click_target' };
  } finally {
    if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
  }

  if (!info) {
    try {
      const described = await send('DOM.describeNode', { backendNodeId, depth: 2 });
      const node = described?.node;
      if (!node || typeof node.nodeName !== 'string' || !node.nodeName.trim()) {
        return { risky: true, reason: 'unverified_click_target' };
      }
      const attrs = Array.isArray(node.attributes) ? node.attributes : [];
      let type = '';
      let role = '';
      let ariaLabel = '';
      let name = '';
      let id = '';
      for (let i = 0; i + 1 < attrs.length; i += 2) {
        const k = String(attrs[i] ?? '').toLowerCase();
        const v = String(attrs[i + 1] ?? '').trim();
        if (k === 'type') type = v.toLowerCase();
        if (k === 'role') role = v.toLowerCase();
        if (k === 'name') name = v;
        if (k === 'id') id = v;
        if (k === 'aria-label') ariaLabel = v.replace(/\s+/g, ' ').trim();
      }
      const text = String(node.innerText ?? collectNodeText(node)).replace(/\s+/g, ' ').trim();
      info = { tag: node.nodeName.toLowerCase(), type, role, name, id, ariaLabel, text, inForm: false };
    } catch {
      return { risky: true, reason: 'unverified_click_target' };
    }
  }

  if (!info || !info.tag) {
    return { risky: true, reason: 'unverified_click_target' };
  }
  if (info.type === 'submit' || (info.tag === 'button' && !info.type && info.inForm)) {
    return { risky: true, reason: 'submit_button' };
  }
  const combinedText = [info.text, info.ariaLabel, info.name, info.id].filter(Boolean).join(' ');
  if (RISKY_KEYWORDS_RE.test(combinedText)) {
    return { risky: true, reason: 'sensitive_action_label' };
  }
  const isButton =
    info.tag === 'button' ||
    (info.tag === 'input' && (info.type === 'button' || info.type === 'submit' || info.type === 'image')) ||
    info.role === 'button';
  if (isButton && !info.text && !info.ariaLabel) {
    return { risky: true, reason: 'unlabeled_button_click' };
  }
  return { risky: false };
}

export async function executeBrowserWorkflow(
  input,
  data,
  options = {}
) {
  if (options.replayLease || (options.adapter && options.target && options.requestContext)) {
    return executeBrowserWorkflowWithLease(input, data, options);
  }
  const { lane, tab, state, call, allowed, deadline, check, env = process.env, policyApproved = false, approvalGrants, resolvedValues, scope, signal,
    publicTabKey = tab?.key } = options;
  if (!data || data.version !== 2 || data.kind !== 'browser_workflow') {
    invalid('Unsupported browser workflow.');
  }
  if (data.disabled === true) {
    throw Error('WORKFLOW_DISABLED: this saved workflow is disabled in Settings; re-enable it before running.');
  }
  if (input?.values !== undefined || input?.valuesPath !== undefined) {
    invalid('v2 browser workflows do not accept model-supplied inline values or file paths; supply a trusted valuesRef.');
  }
  const browserSource = tab?.browser?.source;
  if (browserSource && browserSource !== 'agent' && browserSource !== 'extension') {
    throw Error('WCU_POLICY_DENIED: browser workflow replay requires the dedicated browser or a connected browser extension.');
  }
  const isPersonalExtension = browserSource === 'extension';
  if (isPersonalExtension && tab.browser?.workflowReplay !== true) {
    throw Error('WORKFLOW_EXTENSION_UPDATE_REQUIRED: update or reload the browser extension to 0.1.3 or later to replay workflows in your personal browser.');
  }
  const expectedDigest = computeWorkflowDigest(data);
  if (data.digest && data.digest !== expectedDigest) {
    invalid('Saved workflow integrity digest mismatch.');
  }
  const stepsSnapshot = Object.freeze(structuredClone(data.steps));
  const riskyIndices = [];
  for (let i = 0; i < stepsSnapshot.length; i++) {
    if (stepsSnapshot[i]?.risky === true) riskyIndices.push(i);
  }
  const hasRisky = Boolean(data.risky === true || data.hasRiskySteps || riskyIndices.length > 0);
  const approvedSteps = approvalGrants?.workflowSteps?.get?.(data.name);
  const digestMatchesGrant =
    typeof data.digest === 'string' &&
    data.digest === expectedDigest &&
    approvalGrants?.workflowDigests?.get?.(data.name) === expectedDigest;
  const initialBrowserKey = String(tab?.browser?.key ?? '').trim();
  const initialConnectionId = String(tab?.browser?.connectionId ?? tab?.browser?.url ?? '').trim();
  const initialTabGeneration = String(tab?.targetId ?? tab?.key ?? '').trim();
  const extSend = isPersonalExtension
    ? (typeof lane?.send === 'function'
        ? (m, p) => lane.send(tab, m, p)
        : tab?.browser?.cdp?.send
          ? (m, p) => tab.browser.cdp.send(m, p, tab.sessionId)
          : tab?.cdp?.send
            ? tab.cdp.send.bind(tab.cdp)
            : null)
    : null;
  let personalAllowedOrigin = '';
  let activeDocVersion;
  let currentTabOrigin = '';
  let lastFocusedBackendNodeId = null;
  let lastFocusedDocVersion = null;
  const readExtensionTabState = async () => {
    if (!isPersonalExtension || !extSend) return null;
    if (typeof lane?.session === 'function' && !tab.sessionId) {
      await lane.session(tab);
    }
    try {
      const res = await extSend('WCU.workflowTabState', {});
      if (res && typeof res === 'object') return res;
    } catch {}
    return null;
  };
  if (isPersonalExtension) {
    const { origins, hasNonHttpOrigin } = collectWorkflowOrigins(data);
    if (hasNonHttpOrigin || origins.length !== 1) {
      throw Error('WCU_POLICY_DENIED: personal browser workflow replay supports a single disclosed http(s) origin only.');
    }
    personalAllowedOrigin = origins[0];
    if (!initialBrowserKey || !initialConnectionId || !initialTabGeneration) {
      throw Error('WCU_POLICY_DENIED: personal browser workflow replay requires verified tab identity metadata.');
    }
    const personalGrant = (approvalGrants?.workflowRunEntries ?? []).find(
      (entry) =>
        entry?.personalReplay === true &&
        entry?.browserSource === 'extension' &&
        entry?.name === data.name &&
        entry?.digest === expectedDigest &&
        entry?.allowedOrigin === personalAllowedOrigin &&
        entry?.tabKey === publicTabKey &&
        entry?.browserKey === initialBrowserKey &&
        entry?.connectionId === initialConnectionId &&
        entry?.tabGeneration === initialTabGeneration &&
        typeof entry?.tabOrigin === 'string' &&
        entry.tabOrigin.length > 0
    );
    const liveRiskOk =
      riskyIndices.length === 0 ||
      (approvedSteps instanceof Set && riskyIndices.every((idx) => approvedSteps.has(idx)));
    if (!personalGrant || !digestMatchesGrant || !liveRiskOk) {
      throw Error('WCU_APPROVAL_REQUIRED: replaying a workflow in your personal browser requires explicit signed approval bound to this browser tab, origin, generation, and workflow digest.');
    }
    if (!extSend) {
      throw Error('WCU_POLICY_DENIED: personal browser workflow replay requires constrained extension dispatch.');
    }
    if (!Number.isInteger(personalGrant.documentVersion) || personalGrant.documentVersion < 0) {
      throw Error('WCU_APPROVAL_REQUIRED: personal browser workflow replay requires a signed documentVersion from approval time.');
    }
    const liveState = await state();
    if (liveState?.closed || liveState?.dialog) {
      return { ok: false, reason: liveState?.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED', step: 1, completed: 0 };
    }
    const extState = await readExtensionTabState();
    const liveOrigin = extState?.origin || originOfUrl(liveState?.url);
    if (!liveOrigin || liveOrigin !== personalGrant.tabOrigin) {
      return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
    }
    if (!Number.isInteger(extState?.documentVersion)) {
      return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
    }
    if (extState.documentVersion !== personalGrant.documentVersion) {
      return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
    }
    activeDocVersion = extState.documentVersion;
    currentTabOrigin = liveOrigin;
  } else {
    const workflowRunGranted =
      digestMatchesGrant &&
      (approvedSteps instanceof Set
        ? riskyIndices.every((idx) => approvedSteps.has(idx))
        : riskyIndices.length === 0 &&
          (policyApproved === true ||
            approvalGrants?.workflows?.has?.(data.name) === true ||
            approvalGrants?.workflowRuns?.has?.(JSON.stringify({ name: data.name, operation: 'run' })) === true));
    if (hasRisky && !workflowRunGranted) {
      throw Error('WCU_APPROVAL_REQUIRED: executing this workflow requires signed approval matching workflow digest and risky steps.');
    }
  }
  const consumedSteps = new Set();
  const consumeRiskyStep = (stepIndex) => {
    if (!digestMatchesGrant || !(approvedSteps instanceof Set) || !approvedSteps.has(stepIndex) || consumedSteps.has(stepIndex)) {
      throw Error(`WCU_APPROVAL_REQUIRED: step ${stepIndex + 1} is not covered by signed workflow approval.`);
    }
    consumedSteps.add(stepIndex);
  };

  for (const step of stepsSnapshot) {
    for (const tool of requiredV2Tools(step)) {
      if (!allowed(tool)) throw Error('TOOL_DISABLED_IN_SETTINGS: ' + tool);
    }
  }

  let runtimeRawValues = resolvedValues;
  if (runtimeRawValues === undefined && input?.valuesRef !== undefined) {
    runtimeRawValues = await consumeValuesRef(input.valuesRef, {
      workflowName: data.name,
      workflowDigest: expectedDigest,
      env, scope, signal
    });
  }
  const values = bindWorkflowValues(stepsSnapshot, runtimeRawValues ?? {});
  let completed = 0;
  let lastOrigin = data.target?.origin || '';
  let lastRoute = data.target?.route || '';
  let lastRouteQueryOrHashRedacted = data.target?.routeQueryOrHashRedacted === true;

  const checkLiveConnection = (stepIndex) => {
    if (!isPersonalExtension) return null;
    const liveConn = String(tab?.browser?.connectionId ?? tab?.browser?.url ?? '');
    if (tab?.closed || tab?.browser?.cdp?.closed || tab?.browser?.status === 'disconnected' ||
        String(tab?.browser?.key ?? '') !== initialBrowserKey || liveConn !== initialConnectionId) {
      return { ok: false, reason: 'TEST_CASE_TARGET_CHANGED', step: stepIndex + 1, completed };
    }
    return null;
  };

  const checkDrift = async (expectedOrigin, expectedRoute, stepIndex, queryOrHashRedacted = false) => {
    const connErr = checkLiveConnection(stepIndex);
    if (connErr) return connErr;
    if (!expectedOrigin && !expectedRoute && !queryOrHashRedacted) return null;
    if (expectedRoute && hasRedactedPath(expectedRoute)) {
      return {
        ok: false,
        reason: 'WORKFLOW_MANUAL_BARRIER',
        barrier: 'REDACTED_ACTION_ROUTE',
        step: stepIndex + 1,
        completed
      };
    }
    if (queryOrHashRedacted) {
      return {
        ok: false,
        reason: 'WORKFLOW_MANUAL_BARRIER',
        barrier: 'REDACTED_QUERY_OR_HASH_ROUTE',
        step: stepIndex + 1,
        completed
      };
    }
    const now = await state();
    if (now.closed || now.dialog) {
      return {
        ok: false,
        reason: now.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED',
        step: stepIndex + 1,
        completed
      };
    }
    if (expectedOrigin) {
      const actualOrigin = originOfUrl(now.url);
      if (actualOrigin !== expectedOrigin) {
        return {
          ok: false,
          reason: 'WORKFLOW_PAGE_DRIFT',
          step: stepIndex + 1,
          completed
        };
      }
    }
    if (expectedRoute && !routeMatchesTemplate(now.url, expectedRoute)) {
      return {
        ok: false,
        reason: 'WORKFLOW_PAGE_DRIFT',
        step: stepIndex + 1,
        completed
      };
    }
    return null;
  };

  for (const [index, step] of stepsSnapshot.entries()) {
    check();
    if (Date.now() >= deadline) {
      return { ok: false, reason: 'TEST_CASE_TIMEOUT', step: index + 1, completed };
    }

    const failed = (reason, extra = {}) => ({
      ok: false,
      reason,
      step: index + 1,
      completed,
      ...extra
    });

    if (step.type === 'manual_barrier') {
      return failed('WORKFLOW_MANUAL_BARRIER', {
        barrier: step.reason,
        message: 'Manual verification barrier encountered; complete manually before continuing.'
      });
    }

    if (step.type === 'navigate') {
      if (hasRedactedPath(step.urlTemplate)) {
        return failed('WORKFLOW_MANUAL_BARRIER', {
          barrier: 'REDACTED_NAVIGATION_URL',
          message: 'The recorded address contains a private path segment. Complete this step manually.'
        });
      }
      if (step.queryOrHashRedacted === true) {
        return failed('WORKFLOW_MANUAL_BARRIER', {
          barrier: 'REDACTED_QUERY_OR_HASH_URL',
          message: 'The recorded address relied on query or hash parameters that were omitted for privacy. Complete this step manually.'
        });
      }
      if (isPersonalExtension) {
        const navOrigin = originOfUrl(step.urlTemplate);
        if (!navOrigin || navOrigin !== personalAllowedOrigin || (step.origin && step.origin !== personalAllowedOrigin)) {
          throw Error('WCU_POLICY_DENIED: navigation target is outside the approved personal browser workflow origin.');
        }
        assertBrowserUrl(step.urlTemplate, { env, approved: false, grants: approvalGrants });
        if (!Number.isInteger(activeDocVersion) || !currentTabOrigin) return failed('WORKFLOW_PAGE_DRIFT');
        const navDispatch = await extSend('WCU.workflowNavigate', {
          expectedDocVersion: activeDocVersion,
          expectedCurrentOrigin: currentTabOrigin,
          expectedTargetOrigin: personalAllowedOrigin,
          url: step.urlTemplate
        });
        if (!navDispatch?.ok) {
          if (navDispatch?.reason === 'navigation_failed') return failed('BROWSER_NAVIGATION_FAILED');
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        // Allow top-level navigation to land on the expected route/new document generation.
        const settleUntil = Math.min(deadline, Date.now() + 5000);
        let extAfter = null;
        while (Date.now() <= settleUntil) {
          check();
          const now = await state();
          if (now?.closed || now?.dialog) return failed(now?.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED');
          extAfter = await readExtensionTabState();
          const landedRoute = routeMatchesTemplate(extAfter?.url || now?.url || '', step.urlTemplate);
          const docAdvanced = Number.isInteger(extAfter?.documentVersion) && extAfter.documentVersion !== activeDocVersion;
          if (extAfter && extAfter.origin === personalAllowedOrigin && Number.isInteger(extAfter.documentVersion) && (landedRoute || docAdvanced)) {
            if (landedRoute) break;
          }
          if (Date.now() >= settleUntil) break;
          await delay(50);
        }
        const postNavDrift = await checkDrift(step.origin, step.urlTemplate, index);
        if (postNavDrift) return postNavDrift;
        if (!extAfter || extAfter.origin !== personalAllowedOrigin || !Number.isInteger(extAfter.documentVersion)) {
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        activeDocVersion = extAfter.documentVersion;
        currentTabOrigin = extAfter.origin;
        lastFocusedBackendNodeId = null;
        lastFocusedDocVersion = null;
        if (tab && typeof tab === 'object') {
          tab.documentVersion = extAfter.documentVersion;
          lane?.syncUserTabs?.();
        }
      } else {
        assertBrowserUrl(step.urlTemplate, { env, approved: false, grants: approvalGrants });
        const res = await call('set_value', {
          elementId: `${tab.key}:address`,
          value: step.urlTemplate
        });
        if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
        const postNavDrift = await checkDrift(step.origin, step.urlTemplate, index);
        if (postNavDrift) return postNavDrift;
      }
      lastOrigin = step.origin;
      lastRoute = step.urlTemplate;
      lastRouteQueryOrHashRedacted = false;
      completed++;
      continue;
    }

    if (step.type === 'wait_for') {
      const expectedOrigin = step.origin || lastOrigin || data.target?.origin || '';
      const navigationOrigin = step.urlPrefix ? originOfUrl(step.urlPrefix) : '';
      if (isPersonalExtension && step.urlPrefix && navigationOrigin !== personalAllowedOrigin) {
        throw Error('WCU_POLICY_DENIED: wait_for target is outside the approved personal browser workflow origin.');
      }
      if (!step.urlPrefix) {
        const drift = await checkDrift(expectedOrigin, '', index);
        if (drift) return drift;
      }
      const waitBudget = Math.max(100, Math.min(step.timeoutMs ?? 5000, deadline - Date.now()));
      const waitUntil = Date.now() + waitBudget;
      let matched = false;
      while (Date.now() <= waitUntil) {
        check();
        if (step.urlPrefix) {
          const now = await state();
          if (now.closed || now.dialog) return failed(now.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED');
          if (routeMatchesPrefix(now.url, step.urlPrefix)) {
            matched = true;
            try {
              const sanitizedNow = sanitizeUrlForWorkflow(now.url);
              lastOrigin = sanitizedNow.origin;
              lastRoute = sanitizedNow.urlTemplate;
              lastRouteQueryOrHashRedacted = Boolean(step.queryOrHashRedacted || sanitizedNow.queryOrHashRedacted);
            } catch {}
            break;
          }
          const currentOrigin = originOfUrl(now.url);
          if (expectedOrigin && currentOrigin !== expectedOrigin && currentOrigin !== navigationOrigin) {
            return failed('WORKFLOW_PAGE_DRIFT');
          }
        } else if (step.selector) {
          const target = await resolveWorkflowTarget(lane, tab, step);
          if (isPersonalExtension && target.documentChanged) {
            return failed('WORKFLOW_PAGE_DRIFT');
          }
          if (target.found) {
            if (isPersonalExtension && (!Number.isInteger(target.documentVersion) || target.documentVersion !== activeDocVersion)) {
              return failed('WORKFLOW_PAGE_DRIFT');
            }
            matched = true;
            break;
          }
        }
        if (Date.now() >= waitUntil) break;
        await delay(150);
      }
      if (!matched) return failed('WORKFLOW_WAIT_TIMEOUT');
      if (isPersonalExtension) {
        const extAfter = await readExtensionTabState();
        if (!extAfter || extAfter.origin !== personalAllowedOrigin || !Number.isInteger(extAfter.documentVersion)) {
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        if (step.urlPrefix) {
          activeDocVersion = extAfter.documentVersion;
          currentTabOrigin = extAfter.origin;
          lastFocusedBackendNodeId = null;
          lastFocusedDocVersion = null;
        } else if (extAfter.documentVersion !== activeDocVersion) {
          // Plain selector waits do not record an expected document transition;
          // reject any unexpected same-URL reload/replacement.
          return failed('WORKFLOW_PAGE_DRIFT');
        }
      }
      completed++;
      continue;
    }

    const expectedOrigin = step.origin || lastOrigin || data.target?.origin || '';
    if (isPersonalExtension && expectedOrigin !== personalAllowedOrigin) {
      throw Error('WCU_POLICY_DENIED: step target origin is outside the approved personal browser workflow origin.');
    }
    const expectedRoute = step.expectedRoute || lastRoute || data.target?.route || '';
    const expectedQueryOrHashRedacted = step.queryOrHashRedacted === true || (!step.expectedRoute && lastRouteQueryOrHashRedacted);
    const drift = await checkDrift(expectedOrigin, expectedRoute, index, expectedQueryOrHashRedacted);
    if (drift) return drift;

    if (step.type === 'keypress') {
      if (step.risky) consumeRiskyStep(index);
      if (isPersonalExtension) {
        if (!Number.isInteger(activeDocVersion)) return failed('WORKFLOW_PAGE_DRIFT');
        let expectedBackendNodeId = null;
        if (step.selector) {
          const target = await resolveWorkflowTarget(lane, tab, step);
          if (!target.found) {
            if (target.documentChanged) return failed('WORKFLOW_PAGE_DRIFT');
            return failed('WORKFLOW_TARGET_NOT_FOUND', {
              ...(target.ambiguous ? { ambiguous: target.count } : {}),
              ...(target.conflicting ? { conflicting: true, distinctMatches: target.distinctMatches } : {})
            });
          }
          if (!Number.isInteger(target.documentVersion) || target.documentVersion !== activeDocVersion) {
            return failed('WORKFLOW_PAGE_DRIFT');
          }
          expectedBackendNodeId = target.backendNodeId;
        } else if (Number.isInteger(lastFocusedBackendNodeId) && lastFocusedDocVersion === activeDocVersion) {
          expectedBackendNodeId = lastFocusedBackendNodeId;
        } else {
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'UNVERIFIED_KEYPRESS_TARGET',
            detail: 'missing_expected_focus_target',
            message: 'Enter keypress target could not be verified on this page; complete manually.'
          });
        }
        const dispatch = await extSend('WCU.workflowKeypress', {
          expectedDocVersion: activeDocVersion,
          expectedOrigin: personalAllowedOrigin,
          key: step.key,
          expectedBackendNodeId,
          allowRisky: step.risky === true
        });
        if (!dispatch?.ok) {
          if (dispatch?.reason === 'document_changed' || dispatch?.reason === 'origin_mismatch') {
            return failed('WORKFLOW_PAGE_DRIFT');
          }
          if (dispatch?.reason === 'target_missing') return failed('WORKFLOW_TARGET_NOT_FOUND');
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'UNVERIFIED_KEYPRESS_TARGET',
            detail: typeof dispatch?.reason === 'string' ? dispatch.reason : 'unverified_focus',
            message: 'Focused control did not match the expected step target; complete manually.'
          });
        }
      } else {
        const res = await call('keypress', { browserTab: tab.key, keys: [step.key] });
        if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
      }
      completed++;
      continue;
    }

    // click or set_value
    const connErr = checkLiveConnection(index);
    if (connErr) return connErr;
    const resolved = await resolveWorkflowTarget(lane, tab, step);
    if (!resolved.found) {
      if (resolved.documentChanged) return failed('WORKFLOW_PAGE_DRIFT');
      return failed('WORKFLOW_TARGET_NOT_FOUND', {
        ...(resolved.ambiguous ? { ambiguous: resolved.count } : {}),
        ...(resolved.conflicting ? { conflicting: true, distinctMatches: resolved.distinctMatches } : {})
      });
    }
    if (isPersonalExtension) {
      if (!Number.isInteger(resolved.documentVersion) || !Number.isInteger(activeDocVersion) || resolved.documentVersion !== activeDocVersion) {
        return failed('WORKFLOW_PAGE_DRIFT');
      }
    }
    let nodeRef = resolved.backendNodeId;
    if (typeof nodeRef === 'number' && typeof lane.frames?.node === 'function') {
      if (!tab.frames?.get(tab.mainFrameId) && typeof lane.frames?.refresh === 'function') {
        await lane.frames.refresh(tab).catch(() => {});
      }
      const frame = tab.frames?.get(tab.mainFrameId);
      if (frame) nodeRef = lane.frames.node(frame, nodeRef);
    }
    const elementId = typeof lane.idFor === 'function' ? lane.idFor(tab, nodeRef) : `${tab.key}:${resolved.backendNodeId}`;

    if (step.type === 'click') {
      if (step.risky) {
        consumeRiskyStep(index);
      } else {
        // Always inspect live DOM on any non-risky click (never skip by aria-label/name/textHint).
        // Stop cleanly with WORKFLOW_MANUAL_BARRIER instead of an un-approvable approval loop.
        const liveClick = await inspectLiveClickRisk(lane, tab, resolved.backendNodeId, resolved.documentVersion);
        if (liveClick.reason === 'document_changed') return failed('WORKFLOW_PAGE_DRIFT');
        if (liveClick.risky) {
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'UNAPPROVED_RISKY_CLICK',
            ...(liveClick.reason ? { detail: liveClick.reason } : {}),
            message: 'Click target requires user confirmation or manual action.'
          });
        }
      }
      const latestDrift = await checkDrift(expectedOrigin, expectedRoute, index, expectedQueryOrHashRedacted);
      if (latestDrift) return latestDrift;
      if (isPersonalExtension) {
        const dispatch = await extSend('WCU.workflowClick', {
          backendNodeId: resolved.backendNodeId,
          expectedDocVersion: resolved.documentVersion,
          expectedOrigin: personalAllowedOrigin,
          clickCount: step.clickCount === 2 ? 2 : 1,
          allowRisky: step.risky === true
        });
        if (!dispatch?.ok) {
          if (dispatch?.reason === 'unapproved_risky_click') {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'UNAPPROVED_RISKY_CLICK',
              detail: dispatch.reason,
              message: 'Click target requires user confirmation or manual action.'
            });
          }
          if (['target_covered', 'target_not_visible', 'target_disabled', 'frame_mismatch', 'hit_test_failed'].includes(dispatch?.reason)) {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'CLICK_TARGET_OCCLUDED',
              detail: dispatch.reason,
              message: 'Click target is obscured, outside the viewport, disabled, or in a different frame; complete manually.'
            });
          }
          if (dispatch?.reason === 'target_missing') return failed('WORKFLOW_TARGET_NOT_FOUND');
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        if (dispatch.documentVersion === activeDocVersion) {
          lastFocusedBackendNodeId = resolved.backendNodeId;
          lastFocusedDocVersion = activeDocVersion;
        } else {
          lastFocusedBackendNodeId = null;
          lastFocusedDocVersion = null;
        }
      } else {
        const res = await call(step.clickCount === 2 ? 'double_click' : 'click', { elementId });
        if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
      }
      completed++;
      continue;
    }

    if (step.type === 'set_value') {
      const liveCheck = step.sensitive
        ? { sensitive: true, reason: 'recorded_sensitive' }
        : await inspectLiveInputSensitivity(lane, tab, resolved.backendNodeId, resolved.documentVersion);
      if (liveCheck.reason === 'document_changed') return failed('WORKFLOW_PAGE_DRIFT');
      if (liveCheck?.sensitive) {
        return failed('WORKFLOW_MANUAL_BARRIER', {
          barrier: 'SENSITIVE_INPUT',
          ...(liveCheck.reason ? { detail: liveCheck.reason } : {}),
          inputKey: step.inputKey,
          message: 'Sensitive or unverified input requires manual entry during replay.'
        });
      }
      if (!Object.hasOwn(values, step.inputKey) || typeof values[step.inputKey] !== 'string') {
        return failed('WORKFLOW_VALUE_MISSING', {
          inputKey: step.inputKey,
          message: `Missing runtime value for "${step.inputKey}".`
        });
      }
      // Never leak runtime values or verifyValue into logs or responses.
      const latestDrift = await checkDrift(expectedOrigin, expectedRoute, index, expectedQueryOrHashRedacted);
      if (latestDrift) return latestDrift;
      if (isPersonalExtension) {
        const dispatch = await extSend('WCU.workflowSetValue', {
          backendNodeId: resolved.backendNodeId,
          expectedDocVersion: resolved.documentVersion,
          expectedOrigin: personalAllowedOrigin,
          value: values[step.inputKey]
        });
        if (!dispatch?.ok) {
          if (dispatch?.reason === 'sensitive_input') {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'SENSITIVE_INPUT',
              detail: 'live_sensitive_field',
              inputKey: step.inputKey,
              message: 'Sensitive or unverified input requires manual entry during replay.'
            });
          }
          if (['unsupported_control', 'control_readonly', 'control_disabled', 'option_not_found', 'option_disabled'].includes(dispatch?.reason)) {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'UNSUPPORTED_OR_LOCKED_CONTROL',
              detail: dispatch.reason,
              inputKey: step.inputKey,
              message: 'Control is read-only, disabled, or unsupported for automated replay; complete manually.'
            });
          }
          if (dispatch?.reason === 'target_missing') return failed('WORKFLOW_TARGET_NOT_FOUND');
          if (['set_value_exception', 'set_value_failed', 'value_rejected', 'setter_unavailable'].includes(dispatch?.reason)) {
            return failed('WORKFLOW_SET_VALUE_FAILED', { detail: dispatch.reason });
          }
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        lastFocusedBackendNodeId = resolved.backendNodeId;
        lastFocusedDocVersion = activeDocVersion;
      } else {
        let res;
        try {
          res = await call('set_value', { elementId, value: values[step.inputKey] });
        } catch (err) {
          const code = /^[A-Z][A-Z0-9_]+/.exec(String(err?.message ?? ''))?.[0] || 'TEST_CASE_STEP_FAILED';
          if (code === 'WCU_APPROVAL_REQUIRED' || code === 'WCU_POLICY_DENIED' || code === 'COMPUTER_USE_CANCELLED') {
            throw new Error(`${code}: browser workflow execution aborted.`);
          }
          return failed(code);
        }
        if (res && Object.hasOwn(res, 'verifyValue')) delete res.verifyValue;
        if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
      }
      completed++;
      continue;
    }
  }

  return {
    ok: true,
    name: data.name,
    version: 2,
    completed,
    stepCount: stepsSnapshot.length,
    verification: 'observed'
  };
}

// Only the caller owns the target, permissions and cancellation. The template
// contains selectors and assertions, never runtime inputs, absolute click coordinates or stale element handles.
export async function executeCase(input, { first, state, call, check, allowed, deadline, env = process.env, deferSave = false }) {
  const saving = input.operation === 'save',
    target = identity(first);
  const appMeta = saving
    ? (first.url !== undefined ? appForUrl(first.url) : appForImage(first.application))
    : null;
  const aliases = saving && Array.isArray(input.aliases) ? normalizeWorkflowAliases(input.aliases) : [];
  const data = saving
    ? {
        version: 1,
        name: input.name,
        ...(input.description ? { description: cleanTextHint(input.description, 500) } : {}),
        target,
        ...(appMeta ? { appKey: appMeta.key, appLabel: appMeta.label } : {}),
        ...(aliases.length ? { aliases } : {}),
        updatedAt: new Date().toISOString(),
        steps: input.steps
      }
    : await getCase(input.name, env);
  if (data.version !== 1) invalid('Use browser workflow execution for version 2 workflows.');
  if (!saving && data.disabled === true) {
    throw Error('WORKFLOW_DISABLED: this saved workflow is disabled in Settings; re-enable it before running.');
  }
  if (target.kind !== data.target.kind || target.key !== data.target.key)
    return { ok: false, reason: 'targetChanged' };
  const values = saving ? {} : bindings(data.steps, input.values);
  const planned = saving ? [data.steps.at(-1)] : data.steps;
  for (const step of data.steps) {
    if (target.kind === 'browser' && step.region)
      invalid('Window OCR regions require a native Windows window.');
    if (target.kind === 'browser' && step.automationId) invalid('automationId is for Windows controls.');
    for (const tool of requiredTools(step)) {
      if (!allowed(tool)) throw Error('TOOL_DISABLED_IN_SETTINGS: ' + tool);
    }
  }
  async function guard() {
    check();
    if (Date.now() >= deadline) throw Error('TEST_CASE_TIMEOUT');
    const now = await state();
    check();
    if (
      now.closed ||
      now.dialog ||
      now.title !== first.title ||
      now.document !== first.document ||
      now.load !== first.load ||
      now.url !== first.url ||
      (first.documentVersion !== undefined && (!isValidDocumentVersion(now.documentVersion) || now.documentVersion !== first.documentVersion)) ||
      (Array.isArray(now.windows) && Array.isArray(first.windows) && now.windows.some((id) => !first.windows.includes(id)))
    )
      throw Error('TEST_CASE_TARGET_CHANGED');
  }
  const observations = { find: 0, ocr: 0, wait_for: 0 };
  async function read(tool, args) {
    observations[tool]++;
    return call(tool, args);
  }
  async function readRegion(step) {
    const result = await read('ocr', { region: step.region, query: step.name, includeScreenshot: false });
    if (result.occludedPossible || result.source !== 'window') throw Error('unreliableCapture');
    const hits = result.matched ?? [];
    if (hits.length > 1) throw Error('ambiguous');
    const literal = (value) =>
      String(value ?? '')
        .normalize('NFC')
        .replace(/\s+/gu, ' ')
        .trim()
        .toLowerCase();
    const hit = hits[0];
    return {
      hit: hit && literal(hit.line) === literal(step.name) ? hit : null,
      observation: result.windowObservation
    };
  }
  const controlQuery = (step) => ({
    controlType: step.controlType,
    query: step.automationId ?? step.name,
    maxResults: 200,
    ...(target.kind === 'window' ? { ocrFallback: false } : {})
  });
  // An expected result has to come from the action just before it. Already
  // showing before that action (a success message left by an earlier run, for
  // example), it would pass even when the action did nothing.
  async function alreadyShown(expectation) {
    if (expectation.region) return Boolean((await readRegion(expectation)).hit);
    if (expectation.action === 'expectText') {
      const seen = await read('wait_for', {
        condition: 'text',
        query: expectation.name,
        appear: true,
        timeoutMs: 100
      });
      return seen?.verification === 'observed' || seen?.found === true;
    }
    const found = await read('find', controlQuery(expectation));
    const candidates = found.results ?? [];
    if (found.truncated || candidates.length >= 200) throw Error('incompleteSearch');
    return candidates.some(sameControl(expectation));
  }
  let completed = 0;
  for (const step of planned) {
    const index = saving ? data.steps.length : completed + 1;
    const next = saving ? undefined : data.steps[completed + 1];
    // Only the action right before an expectation must produce it; saving
    // checks the final expectation alone and runs no action.
    const produces = !isExpectation(step) && next !== undefined && isExpectation(next);
    const failed = (reason, actual) => ({
      ok: false,
      reason,
      step: index,
      completed,
      observations,
      expected: step.name,
      ...(actual === undefined ? {} : { actual })
    });
    const stale = () => ({
      ...failed('checkpointAlreadyPresent'),
      step: index + 1,
      expected: next.name,
      hint: STALE_HINT
    });
    try {
      await guard();
      if (step.region) {
        const until = Math.min(deadline, Date.now() + 3000);
        let hit, observation;
        if (produces) {
          // PostMessage confirms queueing only, so the result must be new.
          if (await alreadyShown(next)) return stale();
          await guard();
        }
        for (;;) {
          ({ hit, observation } = await readRegion(step));
          if (hit) break;
          if (Date.now() >= until) return failed('expectationNotMet');
          await delay(150);
          await guard();
        }
        if (step.action === 'clickText') {
          if (!observation?.token || !Number.isFinite(hit.word?.x) || !Number.isFinite(hit.word?.y))
            return failed('unreliableCapture');
          await guard();
          const acted = await call('click', {
            x: hit.word.x,
            y: hit.word.y,
            dispatch: 'background',
            observationToken: observation.token
          });
          checkActionResult(acted, true);
        }
      } else if (step.action === 'expectText') {
        const observed = await read('wait_for', {
          condition: 'text',
          query: step.name,
          appear: true,
          timeoutMs: Math.max(100, Math.min(3000, deadline - Date.now()))
        });
        if (observed?.verification !== 'observed')
          return failed('expectationNotMet', observed?.verification);
      } else {
        const until = Math.min(deadline, Date.now() + 3000);
        let hit;
        for (;;) {
          const found = await read('find', controlQuery(step));
          const candidates = found.results ?? [];
          if (found.truncated || candidates.length >= 200) return failed('incompleteSearch');
          const matches = candidates.filter(sameControl(step));
          if (matches.length > 1) return failed('ambiguous', matches.length);
          if (matches.length === 1) {
            hit = matches[0];
            break;
          }
          if (Date.now() >= until)
            return failed(
              step.action === 'expect' ? 'expectationNotMet' : 'controlMissing',
              candidates
                .filter((c) => step.automationId && c.automationId === step.automationId)
                .slice(0, 3)
                .map((c) => c.name)
            );
          await delay(120);
          await guard();
        }
        if (step.action !== 'expect') {
          if (produces && (await alreadyShown(next))) return stale();
          await guard();
          const opts = target.kind === 'window' ? nativeOptions[step.action] : {};
          const acted = await call(step.action, {
            elementId: hit.id,
            ...opts,
            ...(step.action === 'set_value' ? { value: values[step.parameter] } : {})
          });
          checkActionResult(acted);
        }
      }
      await guard();
    } catch (error) {
      return failed(String(error.message).split(':')[0].slice(0, 100));
    }
    completed++;
  }
  if (saving)
    return {
      ok: true,
      saved: data.name,
      ...(deferSave ? { deferredCase: data } : { file: await saveCase(data, input.replace, env) }),
      verified: 'finalExpectation',
      actionsReplayed: 0,
      observations
    };
  return { ok: true, name: data.name, completed, observations, verification: 'observed' };
}

// ---------------------------------------------------------------------------
// M2 B <-> F Replay Lease Consumption (contracts-m2.md §4 & §7).

export const REPLAY_STEP_NAMES = Object.freeze([
  'click', 'double_click', 'move', 'drag', 'scroll', 'type_text', 'keypress',
  'focus', 'invoke', 'set_value', 'wait_for', 'activate_window',
  'navigate', 'tab.state', 'element.publish', 'selector.resolve', 'input.inspect', 'click.inspect',
  'WCU.workflowTabState', 'WCU.workflowResolveSelector', 'WCU.workflowInspectInput',
  'WCU.workflowInspectClick', 'WCU.workflowNavigate', 'WCU.workflowClick',
  'WCU.workflowSetValue', 'WCU.workflowKeypress'
]);
const REPLAY_STEP_NAME_SET = new Set(REPLAY_STEP_NAMES);
const BROWSER_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function replayError(code, message, extra = {}) {
  return Object.assign(new Error(`${code}: ${message}`), { code, ...extra });
}

export function isValidDocumentVersion(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function validateTargetRef(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    throw replayError('INVALID_ARGUMENTS', 'Replay target must be a valid TargetRef object.');
  }
  const { controllerId, controllerGeneration, targetId, documentVersion } = target;
  if (typeof controllerId !== 'string' || !REPLAY_ID_RE.test(controllerId)) {
    throw replayError('INVALID_ARGUMENTS', 'TargetRef.controllerId must be a valid Id.');
  }
  if (!Number.isSafeInteger(controllerGeneration) || controllerGeneration <= 0) {
    throw replayError('INVALID_ARGUMENTS', 'TargetRef.controllerGeneration must be a positive integer.');
  }
  if (typeof targetId !== 'string' || !targetId.trim() || targetId.length > 256 || /[\x00-\x1f\x7f]/.test(targetId)) {
    throw replayError('INVALID_ARGUMENTS', 'TargetRef.targetId must be a non-empty string.');
  }
  if (!isValidDocumentVersion(documentVersion)) {
    throw replayError('INVALID_ARGUMENTS', 'TargetRef.documentVersion must be a non-negative integer.');
  }
  return Object.freeze({
    controllerId,
    controllerGeneration,
    targetId,
    documentVersion
  });
}

function normalizeReplayBrowserSession(raw) {
  if (raw === undefined || raw === null || raw === '' || raw === 'default') return null;
  if (typeof raw !== 'string' || !BROWSER_SESSION_RE.test(raw)) {
    throw replayError('WCU_BROKER_SCOPE', 'Invalid browserSession in replay scope.');
  }
  return raw;
}

function validateReplayContext(requestContext, scope) {
  if (!requestContext || typeof requestContext !== 'object' || Array.isArray(requestContext)) {
    throw replayError('WCU_BROKER_SCOPE', 'Replay requires an authenticated RequestContext.');
  }
  const principal = typeof requestContext.principal === 'string' ? requestContext.principal.trim() : '';
  const connectionId = typeof requestContext.connectionId === 'string' ? requestContext.connectionId.trim() : '';
  if (!principal || /[\x00-\x1f\x7f]/.test(principal) || !REPLAY_ID_RE.test(connectionId)) {
    throw replayError('WCU_BROKER_SCOPE', 'Replay RequestContext requires valid principal and connectionId.');
  }
  const browserSession = normalizeReplayBrowserSession(requestContext.browserSession);
  if (scope !== undefined && scope !== null) {
    if (typeof scope !== 'object' || Array.isArray(scope)) {
      throw replayError('WCU_BROKER_SCOPE', 'Invalid replay scope.');
    }
    if (scope.principal !== undefined && String(scope.principal).trim() !== principal) {
      throw replayError('WCU_BROKER_SCOPE', 'Replay principal mismatch across caller scopes.');
    }
    if (scope.connectionId !== undefined && String(scope.connectionId).trim() !== connectionId) {
      throw replayError('WCU_BROKER_SCOPE', 'Replay connectionId mismatch across caller scopes.');
    }
    if (scope.browserSession !== undefined) {
      const scopeSession = normalizeReplayBrowserSession(scope.browserSession);
      if (scopeSession !== browserSession) {
        throw replayError('WCU_BROKER_SCOPE', 'Replay browserSession mismatch across caller scopes.');
      }
    }
  }
  return {
    ...requestContext,
    principal,
    connectionId,
    browserSession
  };
}

export function buildWorkflowBinding(def) {
  if (!def || typeof def !== 'object' || ![1, 2].includes(def.version) || !clean(def.name)) {
    invalid('Workflow binding requires a valid v1 or v2 workflow definition.');
  }
  validateDefinition(def);
  return {
    workflowName: def.name,
    revision: computeWorkflowRevision(def),
    digest: computeWorkflowContentDigest(def)
  };
}

export function validatePersonalReplayGrant(grant, expected = {}) {
  if (!grant || typeof grant !== 'object' || Array.isArray(grant)) {
    throw replayError('WCU_APPROVAL_REQUIRED', 'Personal browser workflow replay requires a signed personalGrant.');
  }
  const nonEmpty = (val) => typeof val === 'string' && val.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(val);
  if (
    grant.operation !== 'run' ||
    !nonEmpty(grant.name) ||
    typeof grant.digest !== 'string' || !SHA256_HEX_RE.test(grant.digest) ||
    !nonEmpty(grant.expectedOrigin) ||
    !nonEmpty(grant.allowedOrigin) ||
    !Array.isArray(grant.riskySteps) ||
    grant.riskySteps.some((idx) => !Number.isSafeInteger(idx) || idx < 0) ||
    grant.personalReplay !== true ||
    grant.browserSource !== 'extension' ||
    !nonEmpty(grant.tabKey) ||
    !nonEmpty(grant.browserKey) ||
    !nonEmpty(grant.connectionId) ||
    !nonEmpty(grant.tabGeneration) ||
    !nonEmpty(grant.tabOrigin)
  ) {
    throw replayError('WCU_APPROVAL_REQUIRED', 'personalGrant is missing required signed binding fields.');
  }
  if (!isValidDocumentVersion(grant.documentVersion)) {
    throw replayError('WCU_APPROVAL_REQUIRED', 'personalGrant.documentVersion must be a non-negative integer.');
  }
  if (expected.workflowName !== undefined && grant.name !== expected.workflowName) {
    throw replayError('WCU_APPROVAL_REQUIRED', 'personalGrant workflow name mismatch.');
  }
  if (expected.digest !== undefined && grant.digest !== expected.digest) {
    throw replayError('WCU_APPROVAL_REQUIRED', 'personalGrant workflow digest mismatch.');
  }
  if (expected.allowedOrigin !== undefined && grant.allowedOrigin !== expected.allowedOrigin) {
    throw replayError('WCU_APPROVAL_REQUIRED', 'personalGrant allowedOrigin mismatch.');
  }
  if (expected.tabKey !== undefined && grant.tabKey !== expected.tabKey) {
    throw replayError('WCU_APPROVAL_REQUIRED', 'personalGrant tabKey mismatch.');
  }
  if (expected.browserKey !== undefined && grant.browserKey !== expected.browserKey) {
    throw replayError('WCU_APPROVAL_REQUIRED', 'personalGrant browserKey mismatch.');
  }
  if (expected.connectionId !== undefined && grant.connectionId !== expected.connectionId) {
    throw replayError('WCU_APPROVAL_REQUIRED', 'personalGrant connectionId mismatch.');
  }
  if (expected.tabGeneration !== undefined && grant.tabGeneration !== expected.tabGeneration) {
    throw replayError('WCU_APPROVAL_REQUIRED', 'personalGrant tabGeneration mismatch.');
  }
  if (Array.isArray(expected.riskyIndices)) {
    const grantedSet = new Set(grant.riskySteps);
    if (!expected.riskyIndices.every((idx) => grantedSet.has(idx))) {
      throw replayError('WCU_APPROVAL_REQUIRED', 'personalGrant riskySteps does not cover all workflow risky steps.');
    }
  }
  return {
    operation: 'run',
    name: grant.name,
    digest: grant.digest,
    expectedOrigin: grant.expectedOrigin,
    allowedOrigin: grant.allowedOrigin,
    riskySteps: [...grant.riskySteps],
    personalReplay: true,
    browserSource: 'extension',
    tabKey: grant.tabKey,
    browserKey: grant.browserKey,
    connectionId: grant.connectionId,
    tabGeneration: grant.tabGeneration,
    tabOrigin: grant.tabOrigin,
    documentVersion: grant.documentVersion
  };
}

function projectSerializedGrants(grants, approvalGrants) {
  if (grants !== undefined && grants !== null) {
    return grants;
  }
  if (approvalGrants) {
    return serializeApprovalGrants(approvalGrants);
  }
  return null;
}

function resolveApprovedWorkflowEntries(serializedGrants, approvalGrants) {
  if (Array.isArray(serializedGrants?.workflows)) return serializedGrants.workflows;
  if (Array.isArray(approvalGrants?.workflowRunEntries)) return approvalGrants.workflowRunEntries;
  return [];
}

function resolvePersonalGrantForReplay(data, {
  expectedDigest,
  allowedOrigin,
  riskyIndices,
  serializedGrants,
  approvalGrants,
  personalGrant,
  tabKey,
  browserKey,
  connectionId,
  tabGeneration
}) {
  const approvedEntries = resolveApprovedWorkflowEntries(serializedGrants, approvalGrants);
  const candidate =
    personalGrant ??
    approvalGrants?.personalWorkflowRuns?.get?.(data.name) ??
    approvedEntries.find(
      (entry) =>
        entry?.personalReplay === true &&
        entry?.browserSource === 'extension' &&
        entry?.name === data.name &&
        entry?.digest === expectedDigest
    );
  const validated = validatePersonalReplayGrant(candidate, {
    workflowName: data.name,
    digest: expectedDigest,
    allowedOrigin,
    riskyIndices,
    ...(tabKey ? { tabKey } : {}),
    ...(browserKey ? { browserKey } : {}),
    ...(connectionId ? { connectionId } : {}),
    ...(tabGeneration ? { tabGeneration } : {})
  });
  // contracts-m2.md §7: personalGrant MUST match an approved workflow entry from the same call.
  const matchedApproved = approvedEntries.some((entry) => {
    try {
      const norm = validatePersonalReplayGrant(entry);
      return stableJson(norm) === stableJson(validated);
    } catch {
      return false;
    }
  });
  if (!matchedApproved) {
    throw replayError(
      'WCU_APPROVAL_REQUIRED',
      'personalGrant does not match an approved workflow grant entry for this call.'
    );
  }
  return validated;
}

export function buildReplayRequest({
  def,
  target,
  grants,
  approvalGrants,
  personalGrant,
  sessionCapabilities = { computerUse: true, browser: true },
  needsDesktop = false,
  recordingId,
  isPersonalExtension = false,
  tabKey,
  browserKey,
  connectionId,
  tabGeneration
} = {}) {
  if (!def || typeof def !== 'object' || ![1, 2].includes(def.version)) {
    invalid('ReplayRequest requires a valid v1 or v2 workflow definition.');
  }
  validateDefinition(def);
  if (def.disabled === true) {
    throw replayError('WORKFLOW_DISABLED', 'this saved workflow is disabled in Settings; re-enable it before running.');
  }
  const validatedTarget = validateTargetRef(target);
  const revision = computeWorkflowRevision(def);
  const expectedDigest = computeWorkflowContentDigest(def);
  if (def.version === 2 && def.digest && def.digest !== expectedDigest) {
    invalid('Saved workflow integrity digest mismatch.');
  }
  const rawRecordingId = recordingId !== undefined ? recordingId : def.recordingId;
  let resolvedRecordingId;
  if (rawRecordingId !== undefined && rawRecordingId !== null && rawRecordingId !== '') {
    if (typeof rawRecordingId !== 'string' || !REPLAY_ID_RE.test(rawRecordingId)) {
      throw replayError('INVALID_ARGUMENTS', 'ReplayRequest.recordingId must be a valid Id.');
    }
    resolvedRecordingId = rawRecordingId;
  }
  const serializedGrants = projectSerializedGrants(grants, approvalGrants);
  const riskyIndices = def.version === 2
    ? (def.steps ?? []).reduce((acc, step, i) => (step?.risky === true ? [...acc, i] : acc), [])
    : [];

  let validatedPersonalGrant;
  if (isPersonalExtension || personalGrant !== undefined) {
    if (def.version !== 2) {
      throw replayError('WCU_POLICY_DENIED', 'Personal browser replay is supported for v2 workflows only.');
    }
    const { origins, hasNonHttpOrigin } = collectWorkflowOrigins(def);
    if (hasNonHttpOrigin || origins.length !== 1) {
      throw replayError('WCU_POLICY_DENIED', 'personal browser workflow replay supports a single disclosed http(s) origin only.');
    }
    validatedPersonalGrant = resolvePersonalGrantForReplay(def, {
      expectedDigest,
      allowedOrigin: origins[0],
      riskyIndices,
      serializedGrants,
      approvalGrants,
      personalGrant,
      tabKey,
      browserKey,
      connectionId,
      tabGeneration
    });
  }

  return {
    target: validatedTarget,
    workflowName: def.name,
    revision,
    digest: expectedDigest,
    ...(resolvedRecordingId ? { recordingId: resolvedRecordingId } : {}),
    grants: serializedGrants,
    ...(validatedPersonalGrant ? { personalGrant: validatedPersonalGrant } : {}),
    sessionCapabilities: {
      computerUse: sessionCapabilities?.computerUse !== false,
      browser: sessionCapabilities?.browser !== false
    },
    needsDesktop: Boolean(needsDesktop)
  };
}

let cachedBrowserDomainFacade;
async function tryLoadBrowserReplayFacade() {
  if (cachedBrowserDomainFacade !== undefined) return cachedBrowserDomainFacade;
  try {
    const mod = await import('./browser-broker-domain.mjs');
    cachedBrowserDomainFacade = typeof mod?.withExclusiveTarget === 'function' ? mod.withExclusiveTarget : null;
  } catch {
    cachedBrowserDomainFacade = null;
  }
  return cachedBrowserDomainFacade;
}

function wrapReplayHandle(rawLease, expectedTarget) {
  if (!rawLease || typeof rawLease !== 'object' || typeof rawLease.leaseId !== 'string' || !REPLAY_ID_RE.test(rawLease.leaseId)) {
    throw replayError('WCU_BROKER_OPERATION', 'Invalid replay lease handle from browser domain.');
  }
  const boundTarget = validateTargetRef(rawLease.target);
  if (
    expectedTarget &&
    (boundTarget.controllerId !== expectedTarget.controllerId ||
      boundTarget.controllerGeneration !== expectedTarget.controllerGeneration ||
      boundTarget.targetId !== expectedTarget.targetId)
  ) {
    throw replayError('WCU_BROKER_SCOPE', 'Acquired replay lease target does not match requested target.');
  }
  let lastStepIndex = -1;
  return {
    leaseId: rawLease.leaseId,
    target: boundTarget,
    async assertDocumentVersion(expectedVersion) {
      if (!isValidDocumentVersion(expectedVersion)) {
        throw replayError('INVALID_ARGUMENTS', 'expectedDocumentVersion must be a non-negative integer.');
      }
      await rawLease.assertDocumentVersion(expectedVersion);
    },
    async step(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw replayError('INVALID_ARGUMENTS', 'ReplayStep must be an object.');
      }
      if (!Number.isSafeInteger(input.index) || input.index < 0 || input.index <= lastStepIndex) {
        throw replayError('INVALID_ARGUMENTS', 'ReplayStep.index must strictly increase from 0.');
      }
      if (input.workflowStepIndex !== null && (!Number.isSafeInteger(input.workflowStepIndex) || input.workflowStepIndex < 0)) {
        throw replayError('INVALID_ARGUMENTS', 'ReplayStep.workflowStepIndex must be null or a non-negative integer.');
      }
      if (typeof input.name !== 'string' || !REPLAY_STEP_NAME_SET.has(input.name)) {
        throw replayError('WCU_POLICY_DENIED', `Unsupported replay step name: ${String(input.name ?? '')}`);
      }
      if (!input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments)) {
        throw replayError('INVALID_ARGUMENTS', 'ReplayStep.arguments must be a JSON object.');
      }
      if (!isValidDocumentVersion(input.expectedDocumentVersion)) {
        throw replayError('INVALID_ARGUMENTS', 'ReplayStep.expectedDocumentVersion must be a non-negative integer.');
      }
      lastStepIndex = input.index;
      const res = await rawLease.step(input);
      if (!res || typeof res !== 'object' || !isValidDocumentVersion(res.documentVersion)) {
        throw replayError('WORKFLOW_PAGE_DRIFT', 'Replay step result missing valid non-negative integer documentVersion.');
      }
      return res;
    },
    async capture(input) {
      if (!input || typeof input !== 'object' || !isValidDocumentVersion(input.expectedDocumentVersion)) {
        throw replayError('INVALID_ARGUMENTS', 'Replay capture requires a non-negative integer expectedDocumentVersion.');
      }
      const res = await rawLease.capture({
        options: input.options && typeof input.options === 'object' ? input.options : {},
        expectedDocumentVersion: input.expectedDocumentVersion
      });
      if (!res || typeof res !== 'object' || !isValidDocumentVersion(res.documentVersion)) {
        throw replayError('WORKFLOW_PAGE_DRIFT', 'Replay capture result missing valid non-negative integer documentVersion.');
      }
      return res;
    }
  };
}

export async function consumeReplayLease(adapter, request, ctx, run, { withExclusiveTarget } = {}) {
  const validCtx = validateReplayContext(ctx);
  const expectedTarget = validateTargetRef(request?.target);
  if (typeof run !== 'function') {
    throw replayError('INVALID_ARGUMENTS', 'consumeReplayLease requires a run callback.');
  }
  const facade = typeof withExclusiveTarget === 'function'
    ? withExclusiveTarget
    : (adapter ? await tryLoadBrowserReplayFacade() : null);
  if (typeof facade === 'function') {
    return facade(adapter, request, validCtx, (lease) => run(wrapReplayHandle(lease, expectedTarget)));
  }
  if (!adapter || typeof adapter.request !== 'function') {
    throw replayError('WCU_BROKER_DOMAIN_UNAVAILABLE', 'Browser replay lease requires a DomainAdapter or withExclusiveTarget facade.');
  }
  const acquired = await adapter.request('browser', 'replay.acquire', request, validCtx);
  const leaseId = acquired?.leaseId;
  const target = validateTargetRef(acquired?.target);
  if (typeof leaseId !== 'string' || !REPLAY_ID_RE.test(leaseId)) {
    throw replayError('WCU_BROKER_OPERATION', 'Browser replay.acquire returned an invalid leaseId.');
  }
  const rawHandle = {
    leaseId,
    target,
    async assertDocumentVersion(expectedVersion) {
      const checked = await adapter.request('browser', 'replay.assert', { leaseId, expectedDocumentVersion: expectedVersion }, validCtx);
      if (!isValidDocumentVersion(checked?.documentVersion) || checked.documentVersion !== expectedVersion) {
        throw replayError('WORKFLOW_PAGE_DRIFT', 'Document version changed during workflow replay.');
      }
    },
    async step(stepInput) {
      return adapter.request('browser', 'replay.step', { leaseId, ...stepInput }, validCtx);
    },
    async capture({ options, expectedDocumentVersion }) {
      return adapter.request('browser', 'replay.capture', { leaseId, options, expectedDocumentVersion }, validCtx);
    }
  };
  const wrappedHandle = wrapReplayHandle(rawHandle, expectedTarget);
  let outcome = 'error';
  try {
    const result = await run(wrappedHandle);
    outcome = result && typeof result === 'object' && result.ok === false
      ? (result.reason === 'COMPUTER_USE_CANCELLED' ? 'cancelled' : 'error')
      : 'ok';
    return result;
  } catch (error) {
    const raw = String(error?.code ?? error?.message ?? '');
    outcome = validCtx.signal?.aborted || raw.startsWith('COMPUTER_USE_CANCELLED') ? 'cancelled' : 'error';
    throw error;
  } finally {
    const releaseCtx = {
      ...validCtx,
      signal: new AbortController().signal,
      deadlineMs: Math.max(Date.now() + 3000, Number(validCtx.deadlineMs) || 0),
      deadlineMonoMs: Math.max(performance.now() + 3000, Number(validCtx.deadlineMonoMs) || 0)
    };
    await adapter.request('browser', 'replay.release', { leaseId, outcome }, releaseCtx).catch(() => {});
  }
}

function classifyReplayStepError(error) {
  const code = String(error?.code || (/^([A-Z][A-Z0-9_]+)/.exec(String(error?.message ?? ''))?.[1] ?? ''));
  return code;
}

export async function executeBrowserWorkflowWithLease(
  input,
  data,
  {
    adapter,
    withExclusiveTarget,
    replayLease,
    target,
    requestContext,
    scope,
    grants,
    approvalGrants,
    personalGrant,
    browserSource,
    sessionCapabilities = { computerUse: true, browser: true },
    needsDesktop = false,
    recordingId,
    allowed = () => true,
    deadline = Date.now() + 30000,
    check = () => {},
    env = process.env,
    policyApproved = false,
    resolvedValues,
    signal,
    publicTabKey,
    browserKey,
    connectionId: browserConnectionId,
    tabGeneration,
    verifyLiveDefinition = false,
    captureFinalObservation = null
  } = {}
) {
  if (!data || data.version !== 2 || data.kind !== 'browser_workflow') {
    invalid('Unsupported browser workflow.');
  }
  if (data.disabled === true) {
    throw replayError('WORKFLOW_DISABLED', 'this saved workflow is disabled in Settings; re-enable it before running.');
  }
  if (input?.values !== undefined || input?.valuesPath !== undefined) {
    invalid('v2 browser workflows do not accept model-supplied inline values or file paths; supply a trusted valuesRef.');
  }
  const validCtx = validateReplayContext(requestContext, scope);
  const effectiveSignal = signal ?? validCtx.signal;
  const effectiveCheck = () => {
    check();
    if (effectiveSignal?.aborted) throw replayError('COMPUTER_USE_CANCELLED', 'Workflow replay was cancelled.');
  };
  const expectedDigest = computeWorkflowDigest(data);
  if (data.digest && data.digest !== expectedDigest) {
    invalid('Saved workflow integrity digest mismatch.');
  }
  const expectedRevision = computeWorkflowRevision(data);
  if (verifyLiveDefinition) {
    const liveDef = await getCase(data.name, env);
    const liveRevision = computeWorkflowRevision(liveDef);
    const liveDigest = computeWorkflowDigest(liveDef);
    if (liveRevision !== expectedRevision || liveDigest !== expectedDigest) {
      throw workflowConflict('workflow changed before replay started.', liveRevision, liveDigest);
    }
  }
  if (browserSource && browserSource !== 'agent' && browserSource !== 'extension') {
    throw replayError('WCU_POLICY_DENIED', 'browser workflow replay requires the dedicated browser or a connected browser extension.');
  }
  const isPersonalExtension = browserSource === 'extension' || Boolean(personalGrant);
  const stepsSnapshot = Object.freeze(structuredClone(data.steps));
  const riskyIndices = [];
  for (let i = 0; i < stepsSnapshot.length; i++) {
    if (stepsSnapshot[i]?.risky === true) riskyIndices.push(i);
  }
  const hasRisky = Boolean(data.risky === true || data.hasRiskySteps || riskyIndices.length > 0);
  const serializedGrants = projectSerializedGrants(grants, approvalGrants);
  const approvedEntries = resolveApprovedWorkflowEntries(serializedGrants, approvalGrants);
  const matchedNormalEntry = approvedEntries.find((e) => e?.name === data.name && e?.digest === expectedDigest);
  const approvedSteps = approvalGrants?.workflowSteps?.get?.(data.name) ??
    (Array.isArray(matchedNormalEntry?.riskySteps) ? new Set(matchedNormalEntry.riskySteps) : undefined);
  const digestMatchesGrant =
    expectedDigest === (data.digest ?? expectedDigest) &&
    (approvalGrants?.workflowDigests?.get?.(data.name) === expectedDigest || Boolean(matchedNormalEntry));

  let personalAllowedOrigin = '';
  let validatedPersonalGrant = null;
  if (isPersonalExtension) {
    const { origins, hasNonHttpOrigin } = collectWorkflowOrigins(data);
    if (hasNonHttpOrigin || origins.length !== 1) {
      throw replayError('WCU_POLICY_DENIED', 'personal browser workflow replay supports a single disclosed http(s) origin only.');
    }
    personalAllowedOrigin = origins[0];
    validatedPersonalGrant = resolvePersonalGrantForReplay(data, {
      expectedDigest,
      allowedOrigin: personalAllowedOrigin,
      riskyIndices,
      serializedGrants,
      approvalGrants,
      personalGrant,
      tabKey: publicTabKey,
      browserKey,
      connectionId: browserConnectionId,
      tabGeneration
    });
  } else {
    const workflowRunGranted =
      digestMatchesGrant &&
      (approvedSteps instanceof Set
        ? riskyIndices.every((idx) => approvedSteps.has(idx))
        : riskyIndices.length === 0 &&
          (policyApproved === true ||
            approvalGrants?.workflows?.has?.(data.name) === true ||
            Boolean(matchedNormalEntry)));
    if (hasRisky && !workflowRunGranted) {
      throw replayError('WCU_APPROVAL_REQUIRED', 'executing this workflow requires signed approval matching workflow digest and risky steps.');
    }
  }

  for (const step of stepsSnapshot) {
    for (const tool of requiredV2Tools(step)) {
      if (!allowed(tool)) throw replayError('TOOL_DISABLED_IN_SETTINGS', tool);
    }
  }

  const effectiveTarget = replayLease ? validateTargetRef(replayLease.target) : validateTargetRef(target);
  if (isPersonalExtension && effectiveTarget.documentVersion !== validatedPersonalGrant.documentVersion) {
    return {
      ok: false,
      reason: 'WORKFLOW_PAGE_DRIFT',
      step: 1,
      completed: 0,
      documentVersion: effectiveTarget.documentVersion
    };
  }

  const replayReq = buildReplayRequest({
    def: data,
    target: effectiveTarget,
    grants: serializedGrants,
    approvalGrants,
    personalGrant: validatedPersonalGrant ?? undefined,
    sessionCapabilities,
    needsDesktop,
    recordingId,
    isPersonalExtension,
    tabKey: publicTabKey,
    browserKey,
    connectionId: browserConnectionId,
    tabGeneration
  });

  // Consume valuesRef scoped to caller's Scope BEFORE dispatching side-effect steps.
  const effectiveRefScope = scope !== undefined
    ? normalizeRefScope(scope)
    : normalizeRefScope({
        principal: validCtx.principal,
        connectionId: validCtx.connectionId,
        ...(validCtx.browserSession ? { browserSession: validCtx.browserSession } : {})
      });
  let runtimeRawValues = resolvedValues;
  if (runtimeRawValues === undefined && input?.valuesRef !== undefined) {
    runtimeRawValues = await consumeValuesRef(input.valuesRef, {
      workflowName: data.name,
      workflowDigest: expectedDigest,
      env,
      scope: effectiveRefScope,
      signal: effectiveSignal
    });
  }
  const values = bindWorkflowValues(stepsSnapshot, runtimeRawValues ?? {});

  const consumedSteps = new Set();
  const consumeRiskyStep = (stepIndex) => {
    const allowedSet = isPersonalExtension
      ? new Set(validatedPersonalGrant.riskySteps)
      : approvedSteps;
    if (!digestMatchesGrant || !(allowedSet instanceof Set) || !allowedSet.has(stepIndex) || consumedSteps.has(stepIndex)) {
      throw replayError('WCU_APPROVAL_REQUIRED', `step ${stepIndex + 1} is not covered by signed workflow approval.`);
    }
    consumedSteps.add(stepIndex);
  };

  const runWithLease = async (lease) => {
    let callIndex = 0;
    let activeDocVersion = lease.target.documentVersion;
    if (!isValidDocumentVersion(activeDocVersion)) {
      return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
    }
    if (isPersonalExtension && activeDocVersion !== validatedPersonalGrant.documentVersion) {
      return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0, documentVersion: activeDocVersion };
    }

    const invokeStep = async (name, workflowStepIndex, stepArgs, expectedDoc = activeDocVersion) => {
      effectiveCheck();
      return lease.step({
        index: callIndex++,
        workflowStepIndex,
        name,
        arguments: stepArgs ?? {},
        expectedDocumentVersion: expectedDoc
      });
    };

    const readTabState = async (workflowStepIndex) => {
      const name = isPersonalExtension ? 'WCU.workflowTabState' : 'tab.state';
      const out = await invokeStep(name, workflowStepIndex, {}, activeDocVersion);
      return out;
    };

    let currentTabOrigin = '';
    let lastFocusedBackendNodeId = null;
    let lastFocusedDocVersion = null;
    let completed = 0;
    let lastOrigin = data.target?.origin || '';
    let lastRoute = data.target?.route || '';
    let lastRouteQueryOrHashRedacted = data.target?.routeQueryOrHashRedacted === true;

    // Initial pre-step state verification (workflowStepIndex: null).
    try {
      const initialOut = await readTabState(null);
      const initialState = initialOut?.result ?? {};
      if (initialState.closed || initialState.dialog) {
        return { ok: false, reason: initialState.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED', step: 1, completed: 0 };
      }
      if (initialOut.documentVersion !== activeDocVersion) {
        return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0, documentVersion: initialOut.documentVersion };
      }
      const liveOrigin = initialState.origin || originOfUrl(initialState.url);
      if (isPersonalExtension) {
        if (!liveOrigin || liveOrigin !== validatedPersonalGrant.tabOrigin) {
          return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0, documentVersion: activeDocVersion };
        }
      }
      currentTabOrigin = liveOrigin;
    } catch (error) {
      const code = classifyReplayStepError(error);
      if (code === 'WORKFLOW_PAGE_DRIFT' || code === 'WCU_DOCUMENT_VERSION_MISMATCH') {
        return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
      }
      if (code === 'WCU_REPLAY_LEASE_EXPIRED') {
        return { ok: false, reason: 'WCU_REPLAY_LEASE_EXPIRED', step: 1, completed: 0 };
      }
      throw error;
    }

    const resolveCandidates = async (step, stepIndex) => {
      const candidates = [step.selector, ...(step.fallbackSelectors ?? [])].filter(Boolean);
      const resolveName = isPersonalExtension ? 'WCU.workflowResolveSelector' : 'selector.resolve';
      let ambiguousCount = 0;
      const uniqueMatches = new Map();
      for (const cand of candidates) {
        const out = await invokeStep(resolveName, stepIndex, { selector: cand }, activeDocVersion);
        const res = out?.result ?? {};
        if (res.documentChanged || out.documentVersion !== activeDocVersion) {
          return { found: false, documentChanged: true, documentVersion: out.documentVersion };
        }
        if (res.status === 'found' && Number.isInteger(res.backendNodeId) && res.backendNodeId > 0) {
          if (!uniqueMatches.has(res.backendNodeId)) {
            uniqueMatches.set(res.backendNodeId, {
              selector: cand,
              elementId: typeof res.elementId === 'string' && res.elementId ? res.elementId : undefined,
              documentVersion: out.documentVersion
            });
          }
        } else if (res.status === 'ambiguous' && Number.isInteger(res.count)) {
          ambiguousCount ||= res.count;
        }
      }
      if (uniqueMatches.size > 1) {
        return { found: false, conflicting: true, distinctMatches: uniqueMatches.size };
      }
      if (uniqueMatches.size === 1) {
        const [[backendNodeId, info]] = uniqueMatches.entries();
        return { found: true, backendNodeId, selector: info.selector, elementId: info.elementId, documentVersion: info.documentVersion };
      }
      return { found: false, ...(ambiguousCount ? { ambiguous: true, count: ambiguousCount } : {}) };
    };

    const checkDrift = async (expectedOrigin, expectedRoute, stepIndex, queryOrHashRedacted = false) => {
      if (!expectedOrigin && !expectedRoute && !queryOrHashRedacted) return null;
      if (expectedRoute && hasRedactedPath(expectedRoute)) {
        return { ok: false, reason: 'WORKFLOW_MANUAL_BARRIER', barrier: 'REDACTED_ACTION_ROUTE', step: stepIndex + 1, completed };
      }
      if (queryOrHashRedacted) {
        return { ok: false, reason: 'WORKFLOW_MANUAL_BARRIER', barrier: 'REDACTED_QUERY_OR_HASH_ROUTE', step: stepIndex + 1, completed };
      }
      const stateOut = await readTabState(stepIndex);
      const nowState = stateOut?.result ?? {};
      if (nowState.closed || nowState.dialog) {
        return { ok: false, reason: nowState.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED', step: stepIndex + 1, completed };
      }
      if (stateOut.documentVersion !== activeDocVersion) {
        return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: stepIndex + 1, completed, documentVersion: stateOut.documentVersion };
      }
      if (expectedOrigin) {
        const actualOrigin = nowState.origin || originOfUrl(nowState.url);
        if (actualOrigin !== expectedOrigin) {
          return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: stepIndex + 1, completed };
        }
      }
      if (expectedRoute && !routeMatchesTemplate(nowState.url, expectedRoute)) {
        return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: stepIndex + 1, completed };
      }
      return null;
    };

    for (const [index, step] of stepsSnapshot.entries()) {
      effectiveCheck();
      if (Date.now() >= deadline) {
        return { ok: false, reason: 'TEST_CASE_TIMEOUT', step: index + 1, completed };
      }
      const failed = (reason, extra = {}) => ({
        ok: false,
        reason,
        step: index + 1,
        completed,
        ...extra
      });

      try {
        if (step.type === 'manual_barrier') {
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: step.reason,
            message: 'Manual verification barrier encountered; complete manually before continuing.'
          });
        }

        if (step.type === 'navigate') {
          if (hasRedactedPath(step.urlTemplate)) {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'REDACTED_NAVIGATION_URL',
              message: 'The recorded address contains a private path segment. Complete this step manually.'
            });
          }
          if (step.queryOrHashRedacted === true) {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'REDACTED_QUERY_OR_HASH_URL',
              message: 'The recorded address relied on query or hash parameters that were omitted for privacy. Complete this step manually.'
            });
          }
          if (isPersonalExtension) {
            const navOrigin = originOfUrl(step.urlTemplate);
            if (!navOrigin || navOrigin !== personalAllowedOrigin || (step.origin && step.origin !== personalAllowedOrigin)) {
              throw replayError('WCU_POLICY_DENIED', 'navigation target is outside the approved personal browser workflow origin.');
            }
            assertBrowserUrl(step.urlTemplate, { env, approved: false, grants: approvalGrants });
            const navOut = await invokeStep(
              'WCU.workflowNavigate',
              index,
              {
                expectedDocVersion: activeDocVersion,
                expectedCurrentOrigin: currentTabOrigin,
                expectedTargetOrigin: personalAllowedOrigin,
                url: step.urlTemplate
              },
              activeDocVersion
            );
            const navDispatch = navOut?.result ?? {};
            if (!navDispatch.ok) {
              if (navDispatch.reason === 'navigation_failed') return failed('BROWSER_NAVIGATION_FAILED');
              return failed('WORKFLOW_PAGE_DRIFT');
            }
            activeDocVersion = navOut.documentVersion;
            const afterOut = await readTabState(index);
            const afterState = afterOut?.result ?? {};
            if (afterState.closed || afterState.dialog) {
              return failed(afterState.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED');
            }
            const afterOrigin = afterState.origin || originOfUrl(afterState.url);
            if (afterOrigin !== personalAllowedOrigin || !routeMatchesTemplate(afterState.url, step.urlTemplate)) {
              return failed('WORKFLOW_PAGE_DRIFT', { documentVersion: afterOut.documentVersion });
            }
            activeDocVersion = afterOut.documentVersion;
            currentTabOrigin = afterOrigin;
            lastFocusedBackendNodeId = null;
            lastFocusedDocVersion = null;
          } else {
            assertBrowserUrl(step.urlTemplate, { env, approved: false, grants: approvalGrants });
            const navOut = await invokeStep('navigate', index, { url: step.urlTemplate }, activeDocVersion);
            const navRes = navOut?.result ?? {};
            if (navRes.dialog || navRes.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
            activeDocVersion = navOut.documentVersion;
            const postNavDrift = await checkDrift(step.origin, step.urlTemplate, index);
            if (postNavDrift) return postNavDrift;
          }
          lastOrigin = step.origin;
          lastRoute = step.urlTemplate;
          lastRouteQueryOrHashRedacted = false;
          completed++;
          continue;
        }

        if (step.type === 'wait_for') {
          const expectedOrigin = step.origin || lastOrigin || data.target?.origin || '';
          const navigationOrigin = step.urlPrefix ? originOfUrl(step.urlPrefix) : '';
          if (isPersonalExtension && step.urlPrefix && navigationOrigin !== personalAllowedOrigin) {
            throw replayError('WCU_POLICY_DENIED', 'wait_for target is outside the approved personal browser workflow origin.');
          }
          if (!step.urlPrefix) {
            const drift = await checkDrift(expectedOrigin, '', index);
            if (drift) return drift;
          }
          const waitBudget = Math.max(100, Math.min(step.timeoutMs ?? 5000, deadline - Date.now()));
          const waitUntil = Date.now() + waitBudget;
          let matched = false;
          while (Date.now() <= waitUntil) {
            effectiveCheck();
            if (step.urlPrefix) {
              const stateOut = await readTabState(index);
              const nowState = stateOut?.result ?? {};
              if (nowState.closed || nowState.dialog) return failed(nowState.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED');
              if (routeMatchesPrefix(nowState.url, step.urlPrefix)) {
                activeDocVersion = stateOut.documentVersion;
                currentTabOrigin = nowState.origin || originOfUrl(nowState.url);
                lastFocusedBackendNodeId = null;
                lastFocusedDocVersion = null;
                try {
                  const sanitizedNow = sanitizeUrlForWorkflow(nowState.url);
                  lastOrigin = sanitizedNow.origin;
                  lastRoute = sanitizedNow.urlTemplate;
                  lastRouteQueryOrHashRedacted = Boolean(step.queryOrHashRedacted || sanitizedNow.queryOrHashRedacted);
                } catch {}
                matched = true;
                break;
              }
              const currentOrigin = nowState.origin || originOfUrl(nowState.url);
              if (expectedOrigin && currentOrigin !== expectedOrigin && currentOrigin !== navigationOrigin) {
                return failed('WORKFLOW_PAGE_DRIFT', { documentVersion: stateOut.documentVersion });
              }
            } else if (step.selector) {
              const resolved = await resolveCandidates(step, index);
              if (resolved.documentChanged) return failed('WORKFLOW_PAGE_DRIFT', { documentVersion: resolved.documentVersion });
              if (resolved.found) {
                if (resolved.documentVersion !== activeDocVersion) {
                  return failed('WORKFLOW_PAGE_DRIFT', { documentVersion: resolved.documentVersion });
                }
                matched = true;
                break;
              }
            }
            if (Date.now() >= waitUntil) break;
            await delay(50);
          }
          if (!matched) return failed('WORKFLOW_WAIT_TIMEOUT');
          if (!step.urlPrefix) {
            await lease.assertDocumentVersion(activeDocVersion);
          }
          completed++;
          continue;
        }

        const expectedOrigin = step.origin || lastOrigin || data.target?.origin || '';
        if (isPersonalExtension && expectedOrigin !== personalAllowedOrigin) {
          throw replayError('WCU_POLICY_DENIED', 'step target origin is outside the approved personal browser workflow origin.');
        }
        const expectedRoute = step.expectedRoute || lastRoute || data.target?.route || '';
        const expectedQueryOrHashRedacted = step.queryOrHashRedacted === true || (!step.expectedRoute && lastRouteQueryOrHashRedacted);
        const drift = await checkDrift(expectedOrigin, expectedRoute, index, expectedQueryOrHashRedacted);
        if (drift) return drift;

        if (step.type === 'keypress') {
          if (step.risky) consumeRiskyStep(index);
          if (isPersonalExtension) {
            let expectedBackendNodeId = null;
            if (step.selector) {
              const resolved = await resolveCandidates(step, index);
              if (!resolved.found) {
                if (resolved.documentChanged) return failed('WORKFLOW_PAGE_DRIFT', { documentVersion: resolved.documentVersion });
                return failed('WORKFLOW_TARGET_NOT_FOUND', {
                  ...(resolved.ambiguous ? { ambiguous: resolved.count } : {}),
                  ...(resolved.conflicting ? { conflicting: true, distinctMatches: resolved.distinctMatches } : {})
                });
              }
              expectedBackendNodeId = resolved.backendNodeId;
            } else if (Number.isInteger(lastFocusedBackendNodeId) && lastFocusedDocVersion === activeDocVersion) {
              expectedBackendNodeId = lastFocusedBackendNodeId;
            } else {
              return failed('WORKFLOW_MANUAL_BARRIER', {
                barrier: 'UNVERIFIED_KEYPRESS_TARGET',
                detail: 'missing_expected_focus_target',
                message: 'Enter keypress target could not be verified on this page; complete manually.'
              });
            }
            const kpOut = await invokeStep(
              'WCU.workflowKeypress',
              index,
              {
                expectedDocVersion: activeDocVersion,
                expectedOrigin: personalAllowedOrigin,
                key: step.key,
                expectedBackendNodeId
              },
              activeDocVersion
            );
            const dispatch = kpOut?.result ?? {};
            if (!dispatch.ok) {
              if (dispatch.reason === 'document_changed' || dispatch.reason === 'origin_mismatch') return failed('WORKFLOW_PAGE_DRIFT');
              if (dispatch.reason === 'target_missing') return failed('WORKFLOW_TARGET_NOT_FOUND');
              return failed('WORKFLOW_MANUAL_BARRIER', {
                barrier: 'UNVERIFIED_KEYPRESS_TARGET',
                detail: typeof dispatch.reason === 'string' ? dispatch.reason : 'unverified_focus'
              });
            }
            activeDocVersion = kpOut.documentVersion;
          } else {
            await lease.assertDocumentVersion(activeDocVersion);
            const kpOut = await invokeStep('keypress', index, { keys: [step.key] }, activeDocVersion);
            const res = kpOut?.result ?? {};
            if (res.dialog || res.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
            activeDocVersion = kpOut.documentVersion;
          }
          completed++;
          continue;
        }

        // click or set_value
        const resolved = await resolveCandidates(step, index);
        if (!resolved.found) {
          if (resolved.documentChanged) return failed('WORKFLOW_PAGE_DRIFT', { documentVersion: resolved.documentVersion });
          return failed('WORKFLOW_TARGET_NOT_FOUND', {
            ...(resolved.ambiguous ? { ambiguous: resolved.count } : {}),
            ...(resolved.conflicting ? { conflicting: true, distinctMatches: resolved.distinctMatches } : {})
          });
        }
        if (resolved.documentVersion !== activeDocVersion) {
          return failed('WORKFLOW_PAGE_DRIFT', { documentVersion: resolved.documentVersion });
        }

        let elementId = resolved.elementId;
        if (!isPersonalExtension && !elementId) {
          const pubOut = await invokeStep('element.publish', index, { backendNodeId: resolved.backendNodeId }, activeDocVersion);
          if (pubOut.documentVersion !== activeDocVersion) {
            return failed('WORKFLOW_PAGE_DRIFT', { documentVersion: pubOut.documentVersion });
          }
          elementId = pubOut?.result?.elementId;
        }

        if (step.type === 'click') {
          if (step.risky) {
            consumeRiskyStep(index);
          } else {
            const inspectName = isPersonalExtension ? 'WCU.workflowInspectClick' : 'click.inspect';
            const inspectOut = await invokeStep(
              inspectName,
              index,
              { backendNodeId: resolved.backendNodeId, expectedDocVersion: activeDocVersion },
              activeDocVersion
            );
            const liveClick = inspectOut?.result ?? { risky: true, reason: 'unverified_click_target' };
            if (liveClick.reason === 'document_changed' || inspectOut.documentVersion !== activeDocVersion) {
              return failed('WORKFLOW_PAGE_DRIFT', { documentVersion: inspectOut.documentVersion });
            }
            if (liveClick.risky) {
              return failed('WORKFLOW_MANUAL_BARRIER', {
                barrier: 'UNAPPROVED_RISKY_CLICK',
                ...(liveClick.reason ? { detail: liveClick.reason } : {}),
                message: 'Click target requires user confirmation or manual action.'
              });
            }
          }
          await lease.assertDocumentVersion(activeDocVersion);
          if (isPersonalExtension) {
            const clickOut = await invokeStep(
              'WCU.workflowClick',
              index,
              {
                backendNodeId: resolved.backendNodeId,
                expectedDocVersion: activeDocVersion,
                expectedOrigin: personalAllowedOrigin,
                clickCount: step.clickCount === 2 ? 2 : 1
              },
              activeDocVersion
            );
            const dispatch = clickOut?.result ?? {};
            if (!dispatch.ok) {
              if (dispatch.reason === 'unapproved_risky_click') {
                return failed('WORKFLOW_MANUAL_BARRIER', { barrier: 'UNAPPROVED_RISKY_CLICK', detail: dispatch.reason });
              }
              if (['target_covered', 'target_not_visible', 'target_disabled', 'frame_mismatch', 'hit_test_failed'].includes(dispatch.reason)) {
                return failed('WORKFLOW_MANUAL_BARRIER', { barrier: 'CLICK_TARGET_OCCLUDED', detail: dispatch.reason });
              }
              if (dispatch.reason === 'target_missing') return failed('WORKFLOW_TARGET_NOT_FOUND');
              return failed('WORKFLOW_PAGE_DRIFT');
            }
            if (clickOut.documentVersion === activeDocVersion) {
              lastFocusedBackendNodeId = resolved.backendNodeId;
              lastFocusedDocVersion = activeDocVersion;
            } else {
              activeDocVersion = clickOut.documentVersion;
              lastFocusedBackendNodeId = null;
              lastFocusedDocVersion = null;
            }
          } else {
            const clickOut = await invokeStep(
              step.clickCount === 2 ? 'double_click' : 'click',
              index,
              { ...(elementId ? { elementId } : {}), backendNodeId: resolved.backendNodeId },
              activeDocVersion
            );
            const res = clickOut?.result ?? {};
            if (res.dialog || res.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
            activeDocVersion = clickOut.documentVersion;
          }
          completed++;
          continue;
        }

        if (step.type === 'set_value') {
          if (step.sensitive) {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'SENSITIVE_INPUT',
              detail: 'recorded_sensitive',
              inputKey: step.inputKey,
              message: 'Sensitive or unverified input requires manual entry during replay.'
            });
          }
          const inspectName = isPersonalExtension ? 'WCU.workflowInspectInput' : 'input.inspect';
          const inspectOut = await invokeStep(
            inspectName,
            index,
            { backendNodeId: resolved.backendNodeId, expectedDocVersion: activeDocVersion },
            activeDocVersion
          );
          const liveCheck = inspectOut?.result ?? { sensitive: true, reason: 'unverified_input' };
          if (liveCheck.reason === 'document_changed' || inspectOut.documentVersion !== activeDocVersion) {
            return failed('WORKFLOW_PAGE_DRIFT', { documentVersion: inspectOut.documentVersion });
          }
          if (liveCheck.sensitive) {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'SENSITIVE_INPUT',
              ...(liveCheck.reason ? { detail: liveCheck.reason } : {}),
              inputKey: step.inputKey,
              message: 'Sensitive or unverified input requires manual entry during replay.'
            });
          }
          if (!Object.hasOwn(values, step.inputKey) || typeof values[step.inputKey] !== 'string') {
            return failed('WORKFLOW_VALUE_MISSING', { inputKey: step.inputKey });
          }
          await lease.assertDocumentVersion(activeDocVersion);
          if (isPersonalExtension) {
            const setOut = await invokeStep(
              'WCU.workflowSetValue',
              index,
              {
                backendNodeId: resolved.backendNodeId,
                expectedDocVersion: activeDocVersion,
                expectedOrigin: personalAllowedOrigin,
                value: values[step.inputKey]
              },
              activeDocVersion
            );
            const dispatch = setOut?.result ?? {};
            if (!dispatch.ok) {
              if (dispatch.reason === 'sensitive_input') {
                return failed('WORKFLOW_MANUAL_BARRIER', { barrier: 'SENSITIVE_INPUT', detail: 'live_sensitive_field', inputKey: step.inputKey });
              }
              if (['unsupported_control', 'control_readonly', 'control_disabled', 'option_not_found', 'option_disabled'].includes(dispatch.reason)) {
                return failed('WORKFLOW_MANUAL_BARRIER', { barrier: 'UNSUPPORTED_OR_LOCKED_CONTROL', detail: dispatch.reason, inputKey: step.inputKey });
              }
              if (dispatch.reason === 'target_missing') return failed('WORKFLOW_TARGET_NOT_FOUND');
              if (['set_value_exception', 'set_value_failed', 'value_rejected', 'setter_unavailable'].includes(dispatch.reason)) {
                return failed('WORKFLOW_SET_VALUE_FAILED', { detail: dispatch.reason });
              }
              return failed('WORKFLOW_PAGE_DRIFT');
            }
            activeDocVersion = setOut.documentVersion;
            lastFocusedBackendNodeId = resolved.backendNodeId;
            lastFocusedDocVersion = activeDocVersion;
          } else {
            const setOut = await invokeStep(
              'set_value',
              index,
              { ...(elementId ? { elementId } : {}), backendNodeId: resolved.backendNodeId, value: values[step.inputKey] },
              activeDocVersion
            );
            const res = setOut?.result ?? {};
            if (res && Object.hasOwn(res, 'verifyValue')) delete res.verifyValue;
            if (res.dialog || res.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
            activeDocVersion = setOut.documentVersion;
          }
          completed++;
          continue;
        }
      } catch (error) {
        const code = classifyReplayStepError(error);
        if (code === 'WORKFLOW_PAGE_DRIFT' || code === 'WCU_DOCUMENT_VERSION_MISMATCH') {
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        if (code === 'WCU_REPLAY_LEASE_EXPIRED') {
          return failed('WCU_REPLAY_LEASE_EXPIRED');
        }
        if (
          code === 'WCU_APPROVAL_REQUIRED' ||
          code === 'WCU_POLICY_DENIED' ||
          code === 'WCU_BROKER_SCOPE' ||
          code === 'COMPUTER_USE_CANCELLED' ||
          code === 'COMPUTER_USE_BUSY'
        ) {
          throw error;
        }
        return failed(code || 'TEST_CASE_STEP_FAILED');
      }
    }

    let observation;
    if (captureFinalObservation) {
      const capOut = await lease.capture({
        options: typeof captureFinalObservation === 'object' ? captureFinalObservation : {},
        expectedDocumentVersion: activeDocVersion
      });
      observation = capOut.result;
      activeDocVersion = capOut.documentVersion;
    }

    return {
      ok: true,
      name: data.name,
      version: 2,
      revision: replayReq.revision,
      digest: replayReq.digest,
      ...(replayReq.recordingId ? { recordingId: replayReq.recordingId } : {}),
      completed,
      stepCount: stepsSnapshot.length,
      documentVersion: activeDocVersion,
      verification: 'observed',
      ...(observation !== undefined ? { observation } : {})
    };
  };

  if (replayLease) {
    return runWithLease(wrapReplayHandle(replayLease, effectiveTarget));
  }
  return consumeReplayLease(adapter, replayReq, validCtx, runWithLease, { withExclusiveTarget });
}

export async function executeCaseWithLease(
  input,
  {
    adapter,
    withExclusiveTarget,
    replayLease,
    target,
    requestContext,
    scope,
    grants = null,
    approvalGrants = null,
    sessionCapabilities = { computerUse: true, browser: true },
    needsDesktop = false,
    allowed = () => true,
    check = () => {},
    deadline = Date.now() + 30000,
    env = process.env,
    findControl,
    captureFinalObservation = null
  } = {}
) {
  if (input?.operation !== 'run' || !clean(input?.name)) {
    invalid('executeCaseWithLease requires a saved v1 browser case run request.');
  }
  const validCtx = validateReplayContext(requestContext, scope);
  const def = await getCase(input.name, env);
  if (def.version !== 1 || def.target?.kind !== 'browser') {
    invalid('executeCaseWithLease supports v1 browser workflows only.');
  }
  const effectiveTarget = replayLease ? validateTargetRef(replayLease.target) : validateTargetRef(target);
  const replayReq = buildReplayRequest({
    def,
    target: effectiveTarget,
    grants,
    approvalGrants,
    sessionCapabilities,
    needsDesktop
  });

  const runWithLease = async (lease) => {
    let callIndex = 0;
    const expectedDoc = lease.target.documentVersion;
    const invokeStep = (name, workflowStepIndex, stepArgs) =>
      lease.step({
        index: callIndex++,
        workflowStepIndex,
        name,
        arguments: stepArgs ?? {},
        expectedDocumentVersion: expectedDoc
      });
    const state = async () => {
      const out = await invokeStep('tab.state', null, { legacyCase: true });
      const s = out.result ?? {};
      return {
        ...s,
        windows: Array.isArray(s.windows) ? s.windows : [],
        documentVersion: out.documentVersion
      };
    };
    const first = await state();
    let stepCursor = 0;
    const call = async (tool, toolArgs) => {
      if (tool === 'find') {
        if (typeof findControl === 'function') return findControl(toolArgs, { lease, expectedDocumentVersion: expectedDoc });
        const out = await invokeStep('selector.resolve', stepCursor, { query: toolArgs.query, controlType: toolArgs.controlType });
        return out.result;
      }
      await lease.assertDocumentVersion(expectedDoc);
      const out = await invokeStep(tool, stepCursor, toolArgs);
      if (tool !== 'wait_for') stepCursor++;
      return out.result?.meta ?? out.result;
    };
    const result = await executeCase(input, { first, state, call, check, allowed, deadline, env });
    let observation;
    if (result.ok && captureFinalObservation) {
      const capOut = await lease.capture({
        options: typeof captureFinalObservation === 'object' ? captureFinalObservation : {},
        expectedDocumentVersion: expectedDoc
      });
      observation = capOut.result;
    }
    return {
      ...result,
      version: 1,
      revision: replayReq.revision,
      digest: replayReq.digest,
      documentVersion: expectedDoc,
      ...(observation !== undefined ? { observation } : {})
    };
  };

  if (replayLease) {
    return runWithLease(wrapReplayHandle(replayLease, effectiveTarget));
  }
  return consumeReplayLease(adapter, replayReq, validCtx, runWithLease, { withExclusiveTarget });
}
