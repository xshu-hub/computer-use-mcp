import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';

export function defaultRunEventFile(dataDir) {
  return path.join(dataDir, 'logs', 'run-events.jsonl');
}

const DEFAULT_MAX_STEPS = 1000;
const DEFAULT_IDLE_MS = 5 * 60 * 1000;
const ID_KEYS = ['observationId', 'contextId', 'effectId'];
const SENSITIVE_KEY = /(?:pass(?:word)?|secret|token|authorization|cookie|api[-_]?key|credential|private|access[_-]?key)/i;

function safeText(value, max = 240) {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return text ? text.slice(0, max) : undefined;
}

function safeValue(value, key = '', depth = 0, budget = { remaining: 128 }) {
  if (SENSITIVE_KEY.test(key)) return '[REDACTED]';
  if (--budget.remaining < 0 || depth >= 5) return '[TRUNCATED]';
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return safeText(value, 1000) ?? '';
  if (Array.isArray(value)) return Object.freeze(value.slice(0, 64).map(item => safeValue(item, '', depth + 1, budget)));
  if (typeof value === 'object') {
    const out = {};
    for (const name of Object.keys(value).slice(0, 64)) {
      if (budget.remaining <= 0) break;
      if (name !== '__proto__' && name.length <= 128) out[name] = safeValue(value[name], name, depth + 1, budget);
    }
    return Object.freeze(out);
  }
  return undefined;
}

function cleanMeta(meta) {
  const out = {};
  for (const key of ['tool', 'label', 'scope', 'reason', 'status', 'effectState']) {
    if (typeof meta[key] === 'string') out[key] = safeText(meta[key]);
  }
  if (meta.recovery !== undefined) out.recovery = safeValue(meta.recovery, 'recovery');
  for (const key of ['requestId', ...ID_KEYS]) {
    if (meta[key] != null) out[key] = safeText(String(meta[key]), 128);
  }
  return out;
}

function scopeOf(scope) {
  return { connectionId: scope.connectionId ?? 'default', turnId: scope.turnId ?? 'unscoped',
    browserSession: scope.browserSession ?? 'default' };
}

function idsOf(step) {
  return Object.fromEntries(ID_KEYS.filter(key => step?.[key]).map(key => [key, step[key]]));
}

function checkLimit(n, name, min = 1) {
  if (!Number.isSafeInteger(n) || n < min) throw new RangeError(`Invalid ${name}`);
}

// A bounded journal retains publication order, including ties across workspaces.
function journal(limit) {
  checkLimit(limit, 'maxEvents');
  const records = [];
  let next = 0;
  return {
    add(event) { records[next] = event; next = (next + 1) % limit; },
    read() { return records.length < limit ? records.slice() : records.slice(next).concat(records.slice(0, next)); },
  };
}

export function createRun({
  runId = randomUUID(), now = Date.now, maxSteps = DEFAULT_MAX_STEPS, deadlineMs = null,
  maxEvents = 1024, onEvent = () => {}, metadata = {},
} = {}) {
  checkLimit(maxSteps, 'maxSteps', 0);
  if (deadlineMs !== null && !Number.isFinite(deadlineMs)) throw new RangeError('Invalid deadlineMs');
  const startedAt = now();
  const scope = scopeOf(metadata);
  const events = journal(maxEvents);
  const steps = [];
  const active = new Map();
  let status = 'running', updatedAt = startedAt, seq = 0;
  let finishedAt, reason, recovery, checkpoint;
  let succeeded = 0, failed = 0, unknownEffects = 0;

  function resolveStep(stepId) {
    if (stepId != null) return active.get(stepId);
    // Preserve the old single-step API, but never guess between concurrent requests.
    if (active.size > 1) throw new Error('RUN_STEP_ID_REQUIRED: concurrent steps require a stepId.');
    return active.values().next().value;
  }

  function emit(type, input = {}, step) {
    const fields = cleanMeta(input);
    if (step) {
      for (const key of ID_KEYS) if (fields[key]) step[key] = fields[key];
      if (!step.observationId && /observation|snapshot|observed|accessibility|tree/i.test(type)) step.observationId = randomUUID();
      if (!step.effectId && /^(?:action|effect|dispatch|apply|mutation|write)\b/i.test(type)) step.effectId = randomUUID();
    }
    updatedAt = now();
    const event = Object.freeze({ schemaVersion: 1, runId, eventId: randomUUID(), seq: ++seq, type, at: updatedAt,
      ...fields, ...scope,
      ...(step && { stepId: step.stepId, tool: step.tool, requestId: step.requestId, ...idsOf(step) }),
      ...(input.data && typeof input.data === 'object' && { data: safeValue(input.data) }) });
    events.add(event);
    try { onEvent(event); } catch { /* observers cannot interrupt a tool call */ }
    return event;
  }

  function start() {
    if (!seq) emit('run.started', { data: { ...scope, maxSteps, ...(deadlineMs !== null && { deadlineMs }) } });
  }

  // A reference is an audit cursor only. It never authorizes replay of an input.
  function recordCheckpoint(step) {
    checkpoint = Object.freeze({ checkpointId: randomUUID(), runId, ...scope, at: now(),
      ...(step && { stepId: step.stepId, ...idsOf(step) }), completed: succeeded + failed });
    emit('run.checkpoint', { data: checkpoint }, step);
    return checkpoint;
  }

  function finishStep({ stepId, ok = true, effectState, recovery, data } = {}) {
    const step = resolveStep(stepId);
    if (!step) return null;
    active.delete(step.stepId);
    step.status = ok ? 'done' : 'failed';
    step.effectState = safeText(effectState) ?? (step.effectId || !ok ? 'unknown' : 'not_applicable');
    step.finishedAt = now();
    if (recovery !== undefined) step.recovery = safeValue(recovery);
    if (ok) succeeded++; else failed++;
    if (step.effectState === 'unknown') unknownEffects++;
    if (step.recovery?.required || data?.evidence?.checkpointAvailable) recordCheckpoint(step);
    emit('step.finished', { status: step.status, effectState: step.effectState, recovery: step.recovery, data }, step);
    return { ...step };
  }

  const stats = () => ({ total: steps.length, active: active.size, succeeded, failed, unknownEffects,
    remaining: maxSteps - steps.length, eventCount: seq, droppedEvents: Math.max(0, seq - maxEvents),
    elapsedMs: Math.max(0, (finishedAt ?? now()) - startedAt) });

  function snapshot() {
    return { schemaVersion: 1, runId, ...scope, status, startedAt, updatedAt, maxSteps,
      ...(deadlineMs !== null && { deadlineMs }), ...(finishedAt !== undefined && { finishedAt, reason }),
      ...(checkpoint && { checkpoint }), ...(recovery && { recovery }), stats: stats(),
      steps: steps.map(step => ({ ...step })), eventCount: seq };
  }

  return {
    runId, snapshot, stats, finishStep,
    get status() { return status; },
    get activeCount() { return active.size; },
    get updatedAt() { return updatedAt; },
    start() { start(); return snapshot(); },
    beginStep(meta = {}) {
      if (status !== 'running') throw new Error('RUN_NOT_ACTIVE: cannot begin a step after the run ended.');
      if (steps.length >= maxSteps) throw new Error('RUN_MAX_STEPS: run step budget exhausted.');
      if (deadlineMs !== null && now() >= deadlineMs) throw new Error('RUN_DEADLINE: run deadline expired.');
      start();
      const step = { ...cleanMeta(meta), stepId: randomUUID(), index: steps.length + 1, status: 'running', startedAt: now() };
      step.contextId ||= randomUUID();
      steps.push(step);
      active.set(step.stepId, step);
      emit('step.started', { ...step, data: { index: step.index, maxSteps } }, step);
      return { ...step };
    },
    currentIds(stepId) { return idsOf(resolveStep(stepId)); },
    phase(type, data = {}) {
      if (status !== 'running') return null;
      const step = resolveStep(data.stepId);
      if (!step && data.stepId != null) return null;
      start();
      return emit(type, data, step);
    },
    checkpoint({ stepId } = {}) {
      if (status !== 'running') return null;
      const step = resolveStep(stepId);
      if (stepId != null && !step) return null;
      start();
      return recordCheckpoint(step);
    },
    recoveryReference() { return checkpoint ?? null; },
    finish({ status: requested = 'done', reason: why, recovery: advice, data } = {}) {
      if (status !== 'running') return snapshot();
      start();
      const interrupted = active.size > 0;
      status = ['failed', 'stopped'].includes(requested) ? requested : interrupted ? 'stopped' : 'done';
      reason = safeText(why) ?? (interrupted ? 'turn_ended_with_active_step' : undefined);
      recovery = safeValue(advice ?? (status === 'stopped' || unknownEffects ? {
        required: true, actions: ['reconcile'], reason: reason ?? 'unknown_effect',
      } : undefined));
      for (const stepId of active.keys()) finishStep({ stepId, ok: false, effectState: 'unknown', recovery });
      finishedAt = now();
      emit('run.finished', { status, reason, recovery, data: { ...data, stats: stats(), ...(checkpoint && { checkpoint }) } });
      return snapshot();
    },
    events: events.read,
  };
}

// One in-flight batch per writer. Queue overflow and I/O errors are observable,
// but a slow disk must never block or cause repetition of a browser action.
function createWriter(eventFile, maxFileBytes, maxPendingBytes) {
  checkLimit(maxFileBytes, 'maxFileBytes');
  checkLimit(maxPendingBytes, 'maxPendingBytes');
  const counters = { written: 0, dropped: 0, errors: 0, rotations: 0 };
  let pending = [], bytes = 0, writing, initialized = false;
  async function drain() {
    while (pending.length) {
      const batch = pending;
      const length = bytes;
      pending = [];
      bytes = 0;
      try {
        if (!initialized) {
          await mkdir(path.dirname(eventFile), { recursive: true, mode: 0o700 });
          initialized = true;
        }
        const size = await stat(eventFile).then(info => info.size, error => {
          if (error.code !== 'ENOENT') throw error;
          return 0;
        });
        if (size + length > maxFileBytes) {
          await rename(eventFile, `${eventFile}.1`);
          counters.rotations++;
        }
        await appendFile(eventFile, batch.join(''), { mode: 0o600,
          flag: constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) });
        counters.written += batch.length;
      } catch (error) {
        initialized = false;
        counters.errors++;
        counters.lastError = error.code ?? 'WRITE_FAILED';
        counters.dropped += batch.length;
      }
    }
  }
  function schedule() {
    writing ??= Promise.resolve().then(drain).finally(() => {
      writing = undefined;
      if (pending.length) schedule();
    });
  }
  return {
    add(event) {
      if (!eventFile) return;
      const line = JSON.stringify(event) + '\n';
      const length = Buffer.byteLength(line);
      if (bytes + length > Math.min(maxPendingBytes, maxFileBytes)) { counters.dropped++; return; }
      pending.push(line);
      bytes += length;
      schedule();
    },
    async flush() { while (writing) await writing; },
    stats: () => ({ ...counters, pendingBytes: bytes }),
  };
}

function matches(entry, scope = {}) {
  return Object.entries(scope).every(([key, value]) => value == null || entry[key] === value);
}

export function createRunDomainManager({
  now = Date.now, idleMs = DEFAULT_IDLE_MS, onEvent = () => {}, eventFile,
  maxRuns = 64, maxEvents = 4096, maxSteps = DEFAULT_MAX_STEPS, maxFileBytes = 8 * 1024 * 1024,
  maxPendingBytes = 1024 * 1024,
} = {}) {
  checkLimit(maxRuns, 'maxRuns');
  checkLimit(idleMs, 'idleMs', 0);
  const runs = new Map();
  const history = journal(maxEvents);
  const writer = createWriter(eventFile, maxFileBytes, maxPendingBytes);
  let closed = false, eventCount = 0;
  function publish(event) {
    eventCount++;
    history.add(event);
    writer.add(event);
    onEvent(event);
  }
  const keyOf = scope => JSON.stringify(scopeOf(scope));
  function sweep() {
    const time = now();
    for (const [key, entry] of runs) {
      if (entry.run.activeCount || time - Math.max(entry.touchedAt, entry.run.updatedAt) <= idleMs) continue;
      entry.run.finish({ status: 'stopped', reason: 'idle_timeout' });
      runs.delete(key);
    }
  }
  function get(scope = {}, options = {}) {
    if (closed) throw new Error('RUN_MANAGER_CLOSED');
    sweep();
    const key = keyOf(scope);
    const existing = runs.get(key);
    if (existing?.run.status === 'running') {
      existing.touchedAt = now();
      return existing.run;
    }
    runs.delete(key);
    if (runs.size >= maxRuns) {
      // Evict settled runs only. Evicting a live turn would reset its step budget.
      const settled = [...runs].find(([, entry]) => entry.run.status !== 'running');
      if (!settled) throw new Error('RUN_CAPACITY: too many active runs.');
      runs.delete(settled[0]);
    }
    const owner = scopeOf(scope);
    const run = createRun({ maxSteps, maxEvents: Math.min(maxEvents, 1024), ...options, now, metadata: owner,
      onEvent(event) { publish(event); options.onEvent?.(event); } });
    runs.set(key, { scope: owner, run, touchedAt: now() });
    run.start();
    return run;
  }
  function finishMatching(scope, options) {
    let count = 0;
    for (const [key, entry] of runs) if (matches(entry.scope, scope)) {
      entry.run.finish(options);
      count++;
      if (options?.remove !== false) runs.delete(key);
    }
    return count;
  }
  return {
    get, sweep, flush: writer.flush,
    finish(scope = {}, options) { return runs.get(keyOf(scope))?.run.finish(options) ?? null; },
    finishTurn(scope, options = {}) { return finishMatching(scope, options); },
    finishConnection(connectionId, options = {}) { return finishMatching({ connectionId }, options); },
    list() { sweep(); return [...runs.values()].map(entry => entry.run.snapshot()); },
    events(scope = {}) { return history.read().filter(event => matches(event, scope)); },
    stats() { return { runs: runs.size, eventCount, droppedEvents: Math.max(0, eventCount - maxEvents), persistence: writer.stats() }; },
    close() {
      closed = true;
      finishMatching({}, { status: 'stopped', reason: 'manager_closed' });
      return writer.flush();
    },
  };
}
