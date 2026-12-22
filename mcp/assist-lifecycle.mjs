import { randomUUID } from 'node:crypto';

export const ASSIST_SCHEMA_VERSION = 1;
export const ASSIST_STATES = Object.freeze([
  'idle',
  'requested',
  'waiting',
  'completed',
  'aborted',
  'user_aborted',
  'timed_out',
]);

// These outcomes mean that a previous write may or may not have happened.  A
// caller must observe/reconcile first; blindly replaying the write is unsafe.
export const BLOCKED_REPLAY_STATES = Object.freeze([
  'unknown',
  'dialog_pending',
  'timeout',
  'timed_out',
]);
const BLOCKED_REPLAY = new Set(BLOCKED_REPLAY_STATES);

const errorWithCode = (code, message, details = {}) => Object.assign(new Error(`${code}: ${message}`), { code, ...details });
const idOf = value => value == null ? null : String(value);
const finiteMs = value => Number.isFinite(value) && value >= 0 ? value : null;
const clone = value => value == null ? value : structuredClone(value);
const unpackRequest = (requestId, options = {}) => {
  if (requestId && typeof requestId === 'object') {
    return [requestId.requestId, { ...requestId, ...options }];
  }
  return [requestId, options];
};

function replayDecision(effectState, { lifecycle = null, write = true } = {}) {
  const state = String(effectState ?? '').toLowerCase();
  if (!write) return { allowed: true, reason: 'read_only' };
  if (BLOCKED_REPLAY.has(state)) {
    return {
      allowed: false,
      code: 'ASSIST_REPLAY_BLOCKED',
      effectState: state,
      reason: `effect state ${state} requires fresh sync before a write can be replayed`,
      recovery: ['fresh_sync', 'replan'],
    };
  }
  if (lifecycle && lifecycle.needsFreshSync()) {
    const needsSync = lifecycle._request?.invalidated?.observation || lifecycle._request?.invalidated?.context;
    return {
      allowed: false,
      code: needsSync ? 'ASSIST_FRESH_SYNC_REQUIRED' : 'ASSIST_REPLAN_REQUIRED',
      effectState: state || undefined,
      reason: needsSync ? 'manual intervention invalidated the observation and context' : 'fresh sync completed; replan is required before writing',
      recovery: needsSync ? ['fresh_sync', 'replan'] : ['replan'],
    };
  }
  return { allowed: true, reason: 'effect state is replayable' };
}

/** Return a non-throwing decision for whether a write may be replayed. */
export function canReplayWrite(input = {}) {
  if (typeof input === 'string') input = { effectState: input };
  const { effectState, lifecycle, write = true } = input ?? {};
  return replayDecision(effectState, { lifecycle, write });
}

/** Throw a stable, inspectable error when replaying a write is unsafe. */
export function assertCanReplayWrite(input = {}) {
  const decision = canReplayWrite(input);
  if (!decision.allowed) throw errorWithCode(decision.code, decision.reason, decision);
  return true;
}

export class AssistLifecycle {
  constructor({
    now = Date.now,
    defaultTimeoutMs = null,
    onEvent = () => {},
    requestId = randomUUID,
  } = {}) {
    this.now = now;
    this.defaultTimeoutMs = finiteMs(defaultTimeoutMs);
    this.onEvent = onEvent;
    this.requestId = requestId;
    this._request = null;
    this._waiters = new Set();
    this._timer = null;
    this._observationGeneration = 0;
    this._contextGeneration = 0;
    this._currentObservationId = null;
    this._currentContextId = null;
    this._history = [];
  }

  _emit(type, data = {}) {
    const event = Object.freeze({
      schemaVersion: ASSIST_SCHEMA_VERSION,
      eventId: randomUUID(),
      type,
      at: this.now(),
      ...clone(data),
    });
    this._history.push(event);
    try { this.onEvent(event); } catch { /* observers must not break lifecycle */ }
    return event;
  }

  _clearTimer() {
    if (this._timer !== null) clearTimeout(this._timer);
    this._timer = null;
  }

  _wake() {
    const snapshot = this.snapshot();
    const waiters = [...this._waiters];
    this._waiters.clear();
    for (const resolve of waiters) resolve(snapshot);
  }

  _setStatus(status, details = {}) {
    this._request.status = status;
    this._request.updatedAt = this.now();
    Object.assign(this._request, details);
    this._emit(`assist.${status}`, { requestId: this._request.requestId, ...details });
    if (['completed', 'aborted', 'user_aborted', 'timed_out'].includes(status)) {
      this._clearTimer();
      this._wake();
    }
    return this.snapshot();
  }

  _timeout() {
    if (!this._request || !['requested', 'waiting'].includes(this._request.status)) return;
    this._request.invalidated = { observation: true, context: true };
    this._setStatus('timed_out', {
      outcome: 'timeout',
      recovery: { required: true, actions: ['fresh_sync', 'replan'] },
    });
  }

  /** Start a browser-scoped human-assistance request. */
  request({
    reason = 'manual_intervention',
    observationId = undefined,
    contextId = undefined,
    observation = undefined,
    context = undefined,
    timeoutMs = undefined,
    metadata = undefined,
  } = {}) {
    if (this._request && ['requested', 'waiting'].includes(this._request.status)) {
      throw errorWithCode('ASSIST_ALREADY_ACTIVE', 'an assist request is already waiting');
    }
    this._clearTimer();
    const timeout = timeoutMs === undefined ? this.defaultTimeoutMs : finiteMs(timeoutMs);
    const requestId = idOf(this.requestId());
    if (!requestId) throw errorWithCode('ASSIST_INVALID_REQUEST', 'requestId must be non-empty');
    const before = {
      observationId: idOf(observationId ?? observation),
      contextId: idOf(contextId ?? context),
      observationGeneration: this._observationGeneration,
      contextGeneration: this._contextGeneration,
    };
    this._request = {
      requestId,
      status: 'requested',
      reason: idOf(reason) || 'manual_intervention',
      requestedAt: this.now(),
      updatedAt: this.now(),
      timeoutMs: timeout,
      deadlineAt: timeout == null ? null : this.now() + timeout,
      before,
      after: null,
      invalidated: { observation: false, context: false },
      recovery: { required: false, actions: [] },
      metadata: clone(metadata),
    };
    this._emit('assist.requested', { requestId, reason: this._request.reason, before });
    if (timeout != null) this._timer = setTimeout(() => this._timeout(), timeout);
    return this.snapshot();
  }

  /** Wait for complete, abort, user_aborted, or timeout. */
  wait(requestId = this._request?.requestId, options = {}) {
    [requestId, options] = unpackRequest(requestId, options);
    const { timeoutMs } = options;
    const request = this._require(requestId);
    if (!['requested', 'waiting'].includes(request.status)) return Promise.resolve(this.snapshot());
    if (request.status === 'requested') this._setStatus('waiting');
    const waitMs = finiteMs(timeoutMs);
    return new Promise(resolve => {
      this._waiters.add(resolve);
      if (waitMs != null) {
        setTimeout(() => {
          if (!this._waiters.has(resolve)) return;
          this._waiters.delete(resolve);
          this._timeout();
          resolve(this.snapshot());
        }, waitMs);
      }
    });
  }

  /** Mark that a human changed the page; old refs are immediately stale. */
  intervene(requestId = this._request?.requestId, options = {}) {
    [requestId, options] = unpackRequest(requestId, options);
    const { observationId, contextId, reason = 'manual_intervention' } = options;
    const request = this._require(requestId);
    if (!['requested', 'waiting'].includes(request.status)) {
      throw errorWithCode('ASSIST_NOT_WAITING', `cannot intervene while status is ${request.status}`);
    }
    request.invalidated = { observation: true, context: true };
    request.recovery = { required: true, actions: ['fresh_sync', 'replan'] };
    request.interventionAt = this.now();
    request.interventionReason = idOf(reason);
    request.intervention = {
      observationId: idOf(observationId),
      contextId: idOf(contextId),
    };
    this._emit('assist.intervened', { requestId: request.requestId, invalidated: request.invalidated });
    return this.snapshot();
  }

  /** Finish human assistance. Completion defaults to changed=true for safety. */
  complete(requestId = this._request?.requestId, options = {}) {
    [requestId, options] = unpackRequest(requestId, options);
    const {
      manualChanged = true,
      observationId,
      contextId,
      outcome = 'completed',
      reason = 'manual_completed',
    } = options;
    const request = this._require(requestId);
    if (!['requested', 'waiting'].includes(request.status)) {
      throw errorWithCode('ASSIST_NOT_WAITING', `cannot complete while status is ${request.status}`);
    }
    if (manualChanged) {
      request.invalidated = { observation: true, context: true };
      request.recovery = { required: true, actions: ['fresh_sync', 'replan'] };
    }
    request.outcome = idOf(outcome) || 'completed';
    request.completionReason = idOf(reason);
    request.after = {
      observationId: idOf(observationId),
      contextId: idOf(contextId),
      observationGeneration: this._observationGeneration,
      contextGeneration: this._contextGeneration,
    };
    return this._setStatus('completed', { outcome: request.outcome });
  }

  resolve(requestId, options) { return this.complete(requestId, options); }

  abort(requestId = this._request?.requestId, options = {}) {
    [requestId, options] = unpackRequest(requestId, options);
    const { reason = 'user_aborted' } = options;
    const request = this._require(requestId);
    if (!['requested', 'waiting'].includes(request.status)) {
      throw errorWithCode('ASSIST_NOT_WAITING', `cannot abort while status is ${request.status}`);
    }
    const normalized = idOf(reason) || 'user_aborted';
    return this._setStatus(normalized === 'user_aborted' ? 'user_aborted' : 'aborted', {
      outcome: normalized,
      recovery: { required: false, actions: [] },
    });
  }

  /** Apply a fresh observation/context after manual work, invalidating old refs. */
  freshSync(requestId = this._request?.requestId, options = {}) {
    [requestId, options] = unpackRequest(requestId, options);
    const { observationId, contextId } = options;
    const request = this._require(requestId);
    if (!request.invalidated.observation && !request.invalidated.context) {
      throw errorWithCode('ASSIST_FRESH_SYNC_NOT_REQUIRED', 'fresh sync is only valid after intervention or timeout');
    }
    this._observationGeneration++;
    this._contextGeneration++;
    this._currentObservationId = idOf(observationId) || `observation-${this._observationGeneration}`;
    this._currentContextId = idOf(contextId) || `context-${this._contextGeneration}`;
    request.after = {
      observationId: this._currentObservationId,
      contextId: this._currentContextId,
      observationGeneration: this._observationGeneration,
      contextGeneration: this._contextGeneration,
    };
    request.invalidated = { observation: false, context: false };
    request.recovery = { required: true, actions: ['replan'] };
    request.syncedAt = this.now();
    this._emit('assist.fresh_sync', { requestId: request.requestId, after: request.after });
    return this.snapshot();
  }

  sync(requestId, options) { return this.freshSync(requestId, options); }

  /** Produce a new plan token; freshSync must happen first after intervention. */
  replan(requestId = this._request?.requestId, options = {}) {
    [requestId, options] = unpackRequest(requestId, options);
    const { planId = randomUUID(), summary = undefined } = options;
    const request = this._require(requestId);
    if (request.invalidated.observation || request.invalidated.context || !request.after) {
      throw errorWithCode('ASSIST_FRESH_SYNC_REQUIRED', 'replan requires fresh sync after manual intervention');
    }
    request.planId = idOf(planId);
    request.replannedAt = this.now();
    request.recovery = { required: false, actions: [] };
    if (summary !== undefined) request.planSummary = clone(summary);
    this._emit('assist.replanned', { requestId: request.requestId, planId: request.planId });
    return this.snapshot();
  }

  needsFreshSync() {
    return Boolean(this._request?.invalidated?.observation || this._request?.invalidated?.context || this._request?.recovery?.required);
  }

  needsRecovery() { return this.needsFreshSync(); }

  canReplayWrite(effectState) { return canReplayWrite({ effectState, lifecycle: this }); }
  assertCanReplayWrite(effectState) { return assertCanReplayWrite({ effectState, lifecycle: this }); }

  _require(requestId) {
    if (!this._request || idOf(requestId) !== this._request.requestId) {
      throw errorWithCode('ASSIST_NOT_FOUND', 'unknown assist request', { requestId: idOf(requestId) });
    }
    return this._request;
  }

  snapshot() {
    if (!this._request) return { schemaVersion: ASSIST_SCHEMA_VERSION, status: 'idle', observationGeneration: this._observationGeneration, contextGeneration: this._contextGeneration };
    return clone({ schemaVersion: ASSIST_SCHEMA_VERSION, ...this._request });
  }

  events() { return this._history.map(clone); }
  close() { this._clearTimer(); this._wake(); this._request = null; }
}

export function createAssistLifecycle(options) { return new AssistLifecycle(options); }
export const createAssist = createAssistLifecycle;
