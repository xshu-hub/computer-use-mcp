// Per-connection and per-workspace isolated runtime state for observations,
// tree deltas, recall deduplication, in-memory redacted traces, drafts, and
// scoped call logging. Shared durable libraries (experience notes and saved
// workflows) live on disk; ephemeral execution state is strictly partitioned
// by { principal, connectionId, browserSession }.
import { createHash, randomUUID } from 'node:crypto';
import * as learning from './experience.mjs';
import { TreeDeltas } from './observation-budget.mjs';

export const BROWSER_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const DEFAULT_BROWSER_SESSION = 'default';
export const DEFAULT_MAX_BUCKETS = 16;
export const NAMED_MAX_BUCKETS = 64;
export const SESSION_TRACE_LIMIT = 40;
export const MAX_RECENT_RESULTS = 30;
export const DEFAULT_TRACE_TTL_MS = 15 * 60 * 1000;
export const RECALL_DEDUP_WINDOW_MS = 15 * 60 * 1000;

const LEARNING_QUIET = new Set([
  'health',
  'tools',
  'list_windows',
  'wait',
  'screenshot',
  'snapshot',
  'accessibility_tree',
  'element_info'
]);

const clampTraceTtl = (raw) => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 50 && n <= DEFAULT_TRACE_TTL_MS ? Math.trunc(n) : DEFAULT_TRACE_TTL_MS;
};

export function resolveTraceTtlMs(env = process.env) {
  return clampTraceTtl(env?.WCU_SESSION_TRACE_TTL_MS);
}

export function validateBrowserSession(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_BROWSER_SESSION;
  if (typeof raw !== 'string' || !BROWSER_SESSION_RE.test(raw)) {
    throw Error('INVALID_ARGUMENTS: browserSession must be 1-64 ASCII chars matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$.');
  }
  return raw;
}

// Workspace names use workspace-<full lowercase SHA-256 hex> over
// `${connectionId}\0${browserSession}`. Preserves case sensitivity and keeps
// trailing dots and Windows reserved names (CON, NUL, AUX, etc.) collision-free
// and NTFS-safe without creating directories under raw user-supplied names.
export function workspaceDirName(connectionId, browserSession = DEFAULT_BROWSER_SESSION) {
  const conn = typeof connectionId === 'string' && connectionId.length > 0 && !/[\x00-\x1f\x7f]/.test(connectionId)
    ? connectionId
    : 'default';
  const session = validateBrowserSession(browserSession);
  const digest = createHash('sha256').update(`${conn}\0${session}`).digest('hex');
  return `workspace-${digest}`;
}

function cleanScopePart(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 160 || /[\x00-\x1f\x7f]/.test(trimmed)) return fallback;
  return trimmed;
}

function normalizeTurnId(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (Number.isInteger(raw) && raw >= 1) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 120 || /[\x00-\x1f\x7f]/.test(trimmed)) return undefined;
    if (/^[1-9]\d*$/.test(trimmed)) return Number(trimmed);
    return trimmed;
  }
  return undefined;
}

export function normalizeContext(context = {}) {
  const ctx = context && typeof context === 'object' ? context : {};
  const connectionId = cleanScopePart(ctx.connectionId ?? ctx.sessionId, 'default');
  const principal = cleanScopePart(ctx.principal, 'local');
  const browserSession = validateBrowserSession(ctx.browserSession);
  const isNamed = browserSession !== DEFAULT_BROWSER_SESSION;
  const turnId = normalizeTurnId(ctx.turnId ?? ctx.turn);
  const trustedTurn = ctx.trustedTurn === true && turnId !== undefined;
  const scopeKey = `${principal}\0${connectionId}\0${browserSession}`;
  const workspaceDir = workspaceDirName(connectionId, browserSession);
  const learningIntent =
    ctx.learningIntent && typeof ctx.learningIntent === 'object' && !Array.isArray(ctx.learningIntent)
      ? ctx.learningIntent
      : null;
  return Object.freeze({
    connectionId,
    principal,
    browserSession,
    isNamed,
    turnId,
    trustedTurn,
    scopeKey,
    workspaceDir,
    learningIntent
  });
}

function sanitizeTraceEntry(raw, seq, now, trustedTurn) {
  const tool = String(raw?.tool ?? '').slice(0, 40);
  const item = {
    seq,
    at: Number.isFinite(raw?.at) ? raw.at : now,
    ...(trustedTurn !== undefined ? { turn: trustedTurn } : {}),
    ...(raw?.app ? { app: String(raw.app).slice(0, 200), label: String(raw.label ?? raw.app.slice(4)).slice(0, 120) } : {}),
    tool,
    ...(typeof raw?.operation === 'string' && raw.operation ? { operation: raw.operation.slice(0, 32) } : {}),
    ...(typeof raw?.method === 'string' && raw.method ? { method: raw.method.slice(0, 40) } : {}),
    ok: raw?.ok === true,
    ...(raw?.ok !== true && raw?.error ? { error: learning.errorCode(raw.error) } : {})
  };
  return item;
}

export class ScopedStateStore {
  constructor({
    maxDefaultBuckets = DEFAULT_MAX_BUCKETS,
    maxNamedBuckets = NAMED_MAX_BUCKETS,
    traceLimit = SESSION_TRACE_LIMIT,
    traceTtlMs,
    treeDeltaLimit = 6,
    recallWindowMs = RECALL_DEDUP_WINDOW_MS,
    env = process.env
  } = {}) {
    this.maxDefaultBuckets = maxDefaultBuckets;
    this.maxNamedBuckets = maxNamedBuckets;
    this.traceLimit = traceLimit;
    this.explicitTraceTtlMs = traceTtlMs;
    this.treeDeltaLimit = treeDeltaLimit;
    this.recallWindowMs = recallWindowMs;
    this.env = env;
    this.defaultBuckets = new Map();
    this.namedBuckets = new Map();
    this.traceSeq = 0;
  }

  traceTtlMs(env = this.env) {
    if (this.explicitTraceTtlMs !== undefined) return clampTraceTtl(this.explicitTraceTtlMs);
    return resolveTraceTtlMs(env);
  }

  _pool(isNamed) {
    return isNamed ? this.namedBuckets : this.defaultBuckets;
  }

  _cap(isNamed) {
    return isNamed ? this.maxNamedBuckets : this.maxDefaultBuckets;
  }

  _createBucket(norm, now) {
    return {
      scopeKey: norm.scopeKey,
      connectionId: norm.connectionId,
      principal: norm.principal,
      browserSession: norm.browserSession,
      isNamed: norm.isNamed,
      workspaceDir: norm.workspaceDir,
      createdAt: now,
      updatedAt: now,
      treeDeltas: new TreeDeltas(this.treeDeltaLimit),
      shownNotes: new Map(),
      shownWorkflows: new Map(),
      recentWindow: null,
      recentApp: { app: null, turnKey: null, at: 0 },
      tabSites: new Map(),
      windowPrograms: new Map(),
      traceEntries: [],
      learningIntent: null,
      serverTurnSeq: 1,
      activeTurn: null,
      draftIds: new Set()
    };
  }

  scopedState(context = {}, { now = Date.now() } = {}) {
    const norm = normalizeContext(context);
    const pool = this._pool(norm.isNamed);
    let bucket = pool.get(norm.scopeKey);
    if (bucket) {
      pool.delete(norm.scopeKey);
      pool.set(norm.scopeKey, bucket);
      bucket.updatedAt = now;
      return bucket;
    }
    const cap = this._cap(norm.isNamed);
    while (pool.size >= cap) {
      pool.delete(pool.keys().next().value);
    }
    bucket = this._createBucket(norm, now);
    pool.set(norm.scopeKey, bucket);
    return bucket;
  }

  hasScope(context = {}) {
    const norm = normalizeContext(context);
    return this._pool(norm.isNamed).has(norm.scopeKey);
  }

  effectiveTurnKey(context = {}, bucket = null) {
    const norm = normalizeContext(context);
    if (norm.turnId !== undefined) {
      return `${norm.connectionId}:${norm.turnId}`;
    }
    const target = bucket ?? this.scopedState(norm);
    return `${norm.connectionId}:srv-${target.serverTurnSeq}`;
  }

  advanceServerTurn(context = {}, { now = Date.now() } = {}) {
    const bucket = this.scopedState(context, { now });
    const previousTurnKey = `${bucket.connectionId}:srv-${bucket.serverTurnSeq}`;
    bucket.serverTurnSeq += 1;
    bucket.activeTurn = null;
    bucket.updatedAt = now;
    return {
      previousTurnKey,
      turnKey: `${bucket.connectionId}:srv-${bucket.serverTurnSeq}`,
      scopeKey: bucket.scopeKey
    };
  }

  rememberWindow(context, windowInfo, { now = Date.now() } = {}) {
    if (!windowInfo || typeof windowInfo !== 'object') return;
    const bucket = this.scopedState(context, { now });
    bucket.recentWindow = {
      ...(windowInfo.hwnd !== undefined ? { hwnd: Number(windowInfo.hwnd) } : {}),
      ...(windowInfo.processId !== undefined ? { processId: Number(windowInfo.processId) } : {}),
      ...(typeof windowInfo.title === 'string' ? { title: windowInfo.title } : {}),
      updatedAt: now
    };
  }

  rememberApp(context, app, { tabKey, hwnd, now = Date.now() } = {}) {
    if (!app || typeof app !== 'object' || !app.key) return;
    const norm = normalizeContext(context);
    const bucket = this.scopedState(norm, { now });
    const turnKey = this.effectiveTurnKey(norm, bucket);
    bucket.recentApp = { app, turnKey, at: now };
    if (tabKey) {
      bucket.tabSites.set(String(tabKey), app);
      while (bucket.tabSites.size > 128) bucket.tabSites.delete(bucket.tabSites.keys().next().value);
    }
    if (hwnd !== undefined && hwnd !== null) {
      bucket.windowPrograms.set(String(hwnd), app);
      while (bucket.windowPrograms.size > 128) bucket.windowPrograms.delete(bucket.windowPrograms.keys().next().value);
    }
  }

  registerDraft(context, draftId, { now = Date.now() } = {}) {
    if (!draftId) return;
    const bucket = this.scopedState(context, { now });
    bucket.draftIds.add(String(draftId));
  }

  unregisterDraft(context, draftId) {
    if (!draftId) return;
    const norm = normalizeContext(context);
    this._pool(norm.isNamed).get(norm.scopeKey)?.draftIds.delete(String(draftId));
  }

  shouldAttachRecall(context, kind, appKey, { now = Date.now(), windowMs = this.recallWindowMs } = {}) {
    if (!appKey) return false;
    const norm = normalizeContext(context);
    const bucket = this.scopedState(norm, { now });
    const map = kind === 'workflows' ? bucket.shownWorkflows : bucket.shownNotes;
    const seen = map.get(appKey);
    if (!seen) return true;
    if (norm.turnId !== undefined) {
      return seen.turnKey !== this.effectiveTurnKey(norm, bucket);
    }
    return now - seen.at >= windowMs;
  }

  markRecallAttached(context, kind, appKey, { now = Date.now() } = {}) {
    if (!appKey) return;
    const norm = normalizeContext(context);
    const bucket = this.scopedState(norm, { now });
    const map = kind === 'workflows' ? bucket.shownWorkflows : bucket.shownNotes;
    map.set(appKey, { turnKey: this.effectiveTurnKey(norm, bucket), at: now });
  }

  async recordShownNotes(context, appKey, ids, { env = this.env, now = Date.now(), revisions, recallKey = appKey, requireUse = false } = {}) {
    if (!appKey || !Array.isArray(ids) || !ids.length) return null;
    const norm = normalizeContext(context);
    const bucket = this.scopedState(norm, { now });
    const turn = this.effectiveTurnKey(norm, bucket);
    bucket.shownNotes.set(recallKey, { turnKey: turn, at: now, revisions });
    while (bucket.shownNotes.size > 256) bucket.shownNotes.delete(bucket.shownNotes.keys().next().value);
    const record = {
      v: 2,
      eventId: randomUUID(),
      at: now,
      kind: 'shown',
      ownerPid: process.pid,
      requireUse,
      scopeKey: learning.targetScope(norm.scopeKey, context.learningTarget),
      principal: norm.principal,
      connectionId: norm.connectionId,
      browserSession: norm.browserSession,
      turn,
      ...(norm.trustedTurn ? { trustedTurn: true } : {}),
      app: appKey,
      ...(revisions ? { revisions } : {}),
      ids: [...new Set(ids.filter((id) => typeof id === 'string' && id))]
    };
    await learning.appendChannel(record, env);
    return record;
  }

  async acknowledgeNote(context, app, id, recallKey) {
    const norm = normalizeContext(context);
    const bucket = this.scopedState(norm);
    const turn = this.effectiveTurnKey(norm, bucket);
    const seen = bucket.shownNotes.get(recallKey);
    const revision = seen?.revisions?.[id];
    if (!revision || seen.turnKey !== turn) return false;
    const note = (await learning.readApp(app.key, this.env))?.notes.find(n => n.id === id);
    if (!note || note.off || learning.computeNoteRevision(note) !== revision) return false;
    await learning.appendChannel({ v: 2, eventId: randomUUID(), at: Date.now(), kind: 'used',
      ownerPid: process.pid, trustedTurn: norm.trustedTurn,
      scopeKey: learning.targetScope(norm.scopeKey, context.learningTarget), principal: norm.principal,
      connectionId: norm.connectionId, turn, app: app.key, id, revision }, this.env);
    return true;
  }

  sweepExpiredTraces(now = Date.now(), env = this.env) {
    const ttl = this.traceTtlMs(env);
    for (const pool of [this.defaultBuckets, this.namedBuckets]) {
      for (const bucket of pool.values()) {
        if (!bucket.traceEntries.length) continue;
        bucket.traceEntries = bucket.traceEntries.filter(
          (item) => Number.isFinite(item?.at) && now - item.at <= ttl
        );
      }
    }
  }

  grantLearningIntent(context, { ttlMs = 5 * 60 * 1000, now = Date.now(), source = 'cli' } = {}) {
    const norm = normalizeContext(context);
    const bucket = this.scopedState(norm, { now });
    const clampedTtl = Math.max(1000, Math.min(15 * 60 * 1000, Math.round(Number(ttlMs) || 300000)));
    bucket.learningIntent = {
      granted: true,
      source: String(source || 'cli'),
      grantedAt: now,
      expiresAt: now + clampedTtl,
      ...(norm.turnId !== undefined ? { turnId: norm.turnId } : {})
    };
    return { ...bucket.learningIntent, scopeKey: norm.scopeKey };
  }

  revokeLearningIntent(context) {
    const norm = normalizeContext(context);
    const bucket = this._pool(norm.isNamed).get(norm.scopeKey);
    if (bucket) bucket.learningIntent = null;
  }

  hasLearningIntent(context, { now = Date.now() } = {}) {
    const norm = normalizeContext(context);
    const checkGrant = (grant) => {
      if (!grant || grant.granted === false) return false;
      if (!Number.isFinite(grant.expiresAt) || grant.expiresAt <= now) return false;
      if (grant.turnId !== undefined) {
        const grantTurn = normalizeTurnId(grant.turnId);
        if (grantTurn === undefined || norm.turnId === undefined || grantTurn !== norm.turnId) return false;
      }
      return true;
    };
    if (norm.learningIntent && checkGrant(norm.learningIntent)) return true;
    const bucket = this._pool(norm.isNamed).get(norm.scopeKey);
    return checkGrant(bucket?.learningIntent);
  }

  async recordCall(context, entry = {}, { learningMode: modeOpt, env = this.env, now = Date.now(), appendToChannel } = {}) {
    const mode = learning.learningMode(modeOpt ?? env?.WCU_LEARNING_MODE);
    const norm = normalizeContext(context);
    if (mode === 'off') return { recorded: false, reason: 'learning_off' };
    const tool = String(entry?.tool ?? '');
    if (!tool) return { recorded: false, reason: 'missing_tool' };
    if (!entry?.forceRecord && LEARNING_QUIET.has(tool)) {
      return { recorded: false, reason: 'quiet_tool' };
    }
    const bucket = this.scopedState(norm, { now });
    const ttl = this.traceTtlMs(env);
    bucket.traceEntries = bucket.traceEntries.filter((item) => Number.isFinite(item?.at) && now - item.at <= ttl);

    const turnKey = this.effectiveTurnKey(norm, bucket);
    // Prefer the result's actual target app over pre-call fallback attribution.
    let appObj = null;
    if (entry.actualApp && typeof entry.actualApp === 'object' && entry.actualApp.key) {
      appObj = entry.actualApp;
    } else if (typeof entry.app === 'string' && entry.app) {
      appObj = { key: entry.app, label: entry.label || entry.app.slice(4) };
    } else if (entry.tabKey && bucket.tabSites.has(String(entry.tabKey))) {
      appObj = bucket.tabSites.get(String(entry.tabKey));
    } else if (entry.hwnd !== undefined && bucket.windowPrograms.has(String(entry.hwnd))) {
      appObj = bucket.windowPrograms.get(String(entry.hwnd));
    } else if (
      bucket.recentApp.app &&
      (norm.turnId !== undefined ? bucket.recentApp.turnKey === turnKey : now - bucket.recentApp.at <= ttl)
    ) {
      appObj = bucket.recentApp.app;
    }

    const traceEntry = sanitizeTraceEntry(
      {
        ...entry,
        tool,
        ...(appObj ? { app: appObj.key, label: appObj.label } : {})
      },
      ++this.traceSeq,
      now,
      norm.turnId
    );

    bucket.traceEntries.push(traceEntry);
    if (bucket.traceEntries.length > this.traceLimit) {
      bucket.traceEntries.splice(0, bucket.traceEntries.length - this.traceLimit);
    }

    if (!bucket.activeTurn || bucket.activeTurn.turnKey !== turnKey) {
      bucket.activeTurn = { turnKey, startedAt: now, failedLast: traceEntry.ok !== true, lastActivityAt: now };
    } else {
      bucket.activeTurn.failedLast = traceEntry.ok !== true;
      bucket.activeTurn.lastActivityAt = now;
    }
    bucket.updatedAt = now;

    let channelRecord = null;
    if (appendToChannel === true || (appendToChannel !== false && mode === 'auto')) {
      channelRecord = {
        v: 2,
        eventId: randomUUID(),
        at: traceEntry.at,
        kind: 'call',
        ownerPid: process.pid,
        ...(entry.verdict ? { verdict: entry.verdict } : {}),
        scopeKey: learning.targetScope(norm.scopeKey, context.learningTarget),
        principal: norm.principal,
        connectionId: norm.connectionId,
        browserSession: norm.browserSession,
        turn: turnKey,
        ...(norm.trustedTurn ? { trustedTurn: true } : {}),
        ...(appObj ? { app: appObj.key, label: String(appObj.label ?? appObj.key.slice(4)).slice(0, 120) } : {}),
        ...(appObj?.route ? { route: appObj.route } : {}),
        tool: entry.navigation ? 'navigate' : traceEntry.tool,
        ...(traceEntry.operation ? { operation: traceEntry.operation } : {}),
        ...(typeof entry.control === 'string' && entry.control ? { control: entry.control.slice(0, 90) } : {}),
        ...(traceEntry.method ? { method: traceEntry.method } : {}),
        ...(entry.found !== undefined ? { found: entry.found } : {}),
        ok: traceEntry.ok === true,
        ...(traceEntry.error ? { error: traceEntry.error } : {})
      };
      await learning.appendChannel(channelRecord, env);
    }

    return { recorded: true, scopeKey: norm.scopeKey, turnKey, traceEntry, channelRecord };
  }

  readRecent(
    context = {},
    { appKey = null, now = Date.now(), requireExplicitIntent = false, learningMode: modeOpt, env = this.env } = {}
  ) {
    const mode = learning.learningMode(modeOpt ?? env?.WCU_LEARNING_MODE);
    if (mode === 'off') {
      return { ok: false, memoryOnly: true, count: 0, actions: [], reason: 'WCU_LEARNING_OFF' };
    }
    const norm = normalizeContext(context);
    if (requireExplicitIntent && !this.hasLearningIntent(norm, { now })) {
      return {
        ok: true,
        memoryOnly: true,
        count: 0,
        actions: [],
        reason: 'LEARNING_INTENT_REQUIRED'
      };
    }
    const ttl = this.traceTtlMs(env);
    const bucket = this._pool(norm.isNamed).get(norm.scopeKey);
    if (!bucket) {
      return { ok: true, memoryOnly: true, count: 0, actions: [] };
    }
    bucket.traceEntries = bucket.traceEntries.filter((item) => Number.isFinite(item?.at) && now - item.at <= ttl);
    const hasNumericTurn = Number.isInteger(norm.turnId) && norm.turnId >= 1;
    const minTurn = hasNumericTurn ? Math.max(1, norm.turnId - 1) : null;
    const filtered = bucket.traceEntries.filter((item) => {
      if (!Number.isFinite(item?.at) || now - item.at > ttl) return false;
      if (appKey && item.app !== appKey) return false;
      if (hasNumericTurn) {
        return Number.isInteger(item.turn) && item.turn >= minTurn && item.turn <= norm.turnId;
      }
      if (typeof norm.turnId === 'string') {
        return item.turn === norm.turnId;
      }
      return true;
    });
    const actions = filtered.slice(-MAX_RECENT_RESULTS);
    return { ok: true, memoryOnly: true, count: actions.length, actions };
  }

  closeWorkspace(connectionIdOrContext, browserSession, principal = 'local') {
    const norm = connectionIdOrContext && typeof connectionIdOrContext === 'object'
      ? normalizeContext(connectionIdOrContext)
      : normalizeContext({ connectionId: connectionIdOrContext, browserSession, principal });
    const pool = this._pool(norm.isNamed);
    const bucket = pool.get(norm.scopeKey);
    if (bucket) {
      bucket.treeDeltas.entries.clear();
      bucket.traceEntries.length = 0;
      bucket.shownNotes.clear();
      bucket.shownWorkflows.clear();
      bucket.tabSites.clear();
      bucket.windowPrograms.clear();
      bucket.draftIds.clear();
      bucket.learningIntent = null;
      pool.delete(norm.scopeKey);
      return { closed: true, scopeKey: norm.scopeKey, workspaceDir: norm.workspaceDir };
    }
    return { closed: false, scopeKey: norm.scopeKey, workspaceDir: norm.workspaceDir };
  }

  disconnectConnection(connectionIdOrContext, principal) {
    const isCtx = connectionIdOrContext && typeof connectionIdOrContext === 'object';
    const conn = cleanScopePart(isCtx ? connectionIdOrContext.connectionId : connectionIdOrContext, 'default');
    const princ = isCtx
      ? (connectionIdOrContext.principal !== undefined ? cleanScopePart(connectionIdOrContext.principal, 'local') : null)
      : (principal !== undefined ? cleanScopePart(principal, 'local') : null);
    const removed = [];
    for (const pool of [this.defaultBuckets, this.namedBuckets]) {
      for (const [key, bucket] of pool) {
        if (bucket.connectionId === conn && (princ === null || bucket.principal === princ)) {
          bucket.treeDeltas.entries.clear();
          bucket.traceEntries.length = 0;
          bucket.shownNotes.clear();
          bucket.shownWorkflows.clear();
          bucket.tabSites.clear();
          bucket.windowPrograms.clear();
          bucket.draftIds.clear();
          bucket.learningIntent = null;
          pool.delete(key);
          removed.push(key);
        }
      }
    }
    return { removedCount: removed.length, removed };
  }
  disconnectPrincipal(principal) {
    const princ = cleanScopePart(principal, '');
    if (!princ) return { removedCount: 0, removed: [] };
    const removed = [];
    for (const pool of [this.defaultBuckets, this.namedBuckets]) {
      for (const [key, bucket] of pool) {
        if (bucket.principal === princ) {
          bucket.treeDeltas.entries.clear();
          bucket.traceEntries.length = 0;
          bucket.shownNotes.clear();
          bucket.shownWorkflows.clear();
          bucket.tabSites.clear();
          bucket.windowPrograms.clear();
          bucket.draftIds.clear();
          bucket.learningIntent = null;
          pool.delete(key);
          removed.push(key);
        }
      }
    }
    return { removedCount: removed.length, removed };
  }

  listScopes({ principal, connectionId } = {}) {
    const princ = principal !== undefined ? cleanScopePart(principal, '') : null;
    const conn = connectionId !== undefined ? cleanScopePart(connectionId, '') : null;
    const out = [];
    for (const pool of [this.defaultBuckets, this.namedBuckets]) {
      for (const bucket of pool.values()) {
        if (princ !== null && bucket.principal !== princ) continue;
        if (conn !== null && bucket.connectionId !== conn) continue;
        out.push({
          scopeKey: bucket.scopeKey,
          principal: bucket.principal,
          connectionId: bucket.connectionId,
          browserSession: bucket.browserSession,
          isNamed: bucket.isNamed,
          traceCount: bucket.traceEntries.length,
          draftCount: bucket.draftIds.size
        });
      }
    }
    return out;
  }
}

export function createScopedStateStore(options = {}) {
  return new ScopedStateStore(options);
}

const defaultStore = createScopedStateStore();

export function scopedState(context = {}, options) {
  return defaultStore.scopedState(context, options);
}

export function recordCall(context = {}, entry = {}, options) {
  return defaultStore.recordCall(context, entry, options);
}

export function readRecentCalls(context = {}, options) {
  return defaultStore.readRecent(context, options);
}

export function closeScopedWorkspace(connectionId, browserSession, principal = 'local') {
  return defaultStore.closeWorkspace(connectionId, browserSession, principal);
}

export function disconnectScopedConnection(connectionId, principal = 'local') {
  return defaultStore.disconnectConnection(connectionId, principal);
}

export function disconnectScopedPrincipal(principal) {
  return defaultStore.disconnectPrincipal(principal);
}
