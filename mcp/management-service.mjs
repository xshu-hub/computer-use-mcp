import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { defaultRunEventFile } from './run-domain.mjs';
import { validateBrowserSession } from './scoped-state.mjs';

export { createManagementService } from './cli.mjs';
export { createManagementHandlers as createManagementLearningHandlers } from './experience-learner.mjs';

const MAX_EVENTS = 200;
const MAX_BYTES = 512 * 1024;

// Keep identifiers exact. Truncating or cleaning an invalid ID could merge two runs.
function id(value) {
  return typeof value === 'string' && /^[\w.-]{1,128}$/.test(value) ? value : undefined;
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function sessionOf(record) {
  const names = [record.browserSession, record.scope?.browserSession,
    record.data?.browserSession, record.data?.scope?.browserSession].filter(value => value != null);
  if (!names.length) return undefined;
  if (!names.every(name => name === names[0])) return null;
  try { return validateBrowserSession(names[0]); } catch { return null; }
}

function recoverySummary(value) {
  if (id(value)) return { action: value };
  if (!value || typeof value !== 'object') return undefined;
  const summary = {};
  for (const key of ['action', 'decision', 'status', 'reason', 'strategy', 'dialog', 'verification', 'effectState']) {
    if (id(value[key])) summary[key] = value[key];
  }
  if (Array.isArray(value.actions)) summary.actions = value.actions.slice(0, 8).filter(id);
  for (const key of ['attempt', 'readRetries']) if (count(value[key]) != null) summary[key] = value[key];
  for (const key of ['required', 'recovered', 'reobserved', 'fieldMatched', 'replayed']) {
    if (typeof value[key] === 'boolean') summary[key] = value[key];
  }
  if (typeof value.pageReady?.ready === 'boolean') summary.pageReady = value.pageReady.ready;
  return Object.keys(summary).length ? summary : undefined;
}

// Only project public progress fields. In particular no arguments, labels, principals,
// page content, URLs, output paths, credentials, checkpoint tokens or raw errors.
function progress(data = {}) {
  const out = {};
  for (const key of ['browserTab', 'browser', 'actionStatus', 'errorCode']) if (id(data[key])) out[key] = data[key];
  if (['created_tab', 'dedicated_tab', 'existing_tab'].includes(data.tabOrigin)) out.tabOrigin = data.tabOrigin;
  if (['personal_profile', 'persistent_profile', 'temporary_profile', 'external_profile'].includes(data.profileKind)) out.profileKind = data.profileKind;
  for (const key of ['elapsedMs', 'maxSteps', 'attempt', 'index']) if (count(data[key]) != null) out[key] = data[key];
  const recovery = recoverySummary(data.recovery);
  if (recovery) out.recovery = recovery;
  if (data.stats) {
    const stats = {};
    for (const key of ['total', 'succeeded', 'failed', 'elapsedMs', 'unknownEffects']) {
      if (count(data.stats[key]) != null) stats[key] = data.stats[key];
    }
    if (Object.keys(stats).length) out.stats = stats;
  }
  if (data.evidence && typeof data.evidence === 'object') {
    const { name, rows, complete, checkpointAvailable } = data.evidence;
    const evidence = {};
    if (id(name)) evidence.name = name;
    if (count(rows) != null) evidence.rows = rows;
    if (typeof complete === 'boolean') evidence.complete = complete;
    if (typeof checkpointAvailable === 'boolean') evidence.checkpointAvailable = checkpointAvailable;
    if (Object.keys(evidence).length) out.evidence = evidence;
  }
  return out;
}

function projectEvent(raw, browserSession) {
  const event = { schemaVersion: count(raw.schemaVersion) ?? 1, runId: raw.runId, type: raw.type };
  if (browserSession) event.browserSession = browserSession;
  if (count(raw.at) != null) event.at = raw.at;
  if (count(raw.seq) != null) event.seq = raw.seq;
  for (const key of ['eventId', 'stepId', 'tool', 'status', 'reason', 'effectState']) {
    if (id(raw[key])) event[key] = raw[key];
  }
  const data = progress(raw.data ?? {});
  const recovery = recoverySummary(raw.recovery) ?? data.recovery;
  if (recovery) event.recovery = recovery;
  if (Object.keys(data).length) event.data = data;
  return event;
}

function byUpdate(a, b) { return (b.updatedAt ?? 0) - (a.updatedAt ?? 0); }

function timelineFromEvents(records, source, { browserSession, connectionId, truncated = false, skipped = 0 }) {
  // Older logs only contain a session on run.started. Resolve it before limiting
  // the response, and quarantine conflicting IDs instead of guessing ownership.
  const owners = new Map();
  const connections = new Map();
  const events = [];
  for (const record of records) {
    if (!id(record?.runId) || !id(record.type)) { skipped++; continue; }
    const session = sessionOf(record);
    if (session !== undefined) {
      const previous = owners.get(record.runId);
      owners.set(record.runId, previous === undefined || previous === session ? session : null);
    }
    if (connectionId) {
      const owner = record.connectionId ?? record.data?.connectionId ?? record.data?.scope?.connectionId;
      if (owner != null && connections.get(record.runId) !== false) connections.set(record.runId, owner === connectionId);
    }
  }
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (!id(record?.runId) || !id(record.type)) continue;
    const owner = owners.get(record.runId);
    if (owner === null) { skipped++; continue; }
    if (browserSession && browserSession !== owner) continue;
    if (connectionId && !connections.get(record.runId)) continue;
    if (events.length === MAX_EVENTS) { truncated = true; break; }
    events.push(projectEvent(record, owner));
  }
  events.reverse();
  const groups = new Map();
  for (const event of events) {
    const { runId, type, at, stepId, data } = event;
    if (!groups.has(runId)) groups.set(runId, {
      run: { runId, browserSession: event.browserSession, status: 'unknown', startedAt: null, updatedAt: null, steps: [] },
      steps: new Map(),
    });
    const { run, steps } = groups.get(runId);
    if (at != null) run.updatedAt = Math.max(run.updatedAt ?? 0, at);
    if (data?.maxSteps != null) run.maxSteps = data.maxSteps;
    if (data?.index != null) run.stepCount = Math.max(run.stepCount ?? 0, data.index);
    if (data?.stats) run.stats = data.stats;
    if (type === 'run.checkpoint') run.checkpointAvailable = true;
    if (type === 'run.started') {
      run.startedAt = at ?? null;
      if (run.status === 'unknown') run.status = 'running';
    }
    if (type === 'run.finished') {
      run.status = event.status || 'done';
      run.reason = event.reason;
    }
    if (event.recovery) run.recovery = event.recovery;
    if (data?.evidence) run.evidence = data.evidence;
    if (!stepId) continue;
    if (!steps.has(stepId)) {
      const step = { stepId, status: 'running', effectState: null };
      steps.set(stepId, step);
      run.steps.push(step);
    }
    const step = steps.get(stepId);
    Object.assign(step, data);
    if (event.tool) step.tool = event.tool;
    if (event.recovery) step.recovery = event.recovery;
    if (event.effectState) step.effectState = event.effectState;
    if (type === 'step.started') {
      step.startedAt = at ?? null;
      if (run.status === 'unknown') run.status = 'running';
    }
    if (type === 'step.finished') {
      step.status = event.status || 'done';
      step.finishedAt = at ?? null;
    }
  }
  const runs = Array.from(groups.values(), ({ run }) => run).sort(byUpdate);
  return { ok: true, source, events, runs, truncated, skipped };
}

function timelineFromSnapshots(records, { browserSession, connectionId }) {
  const runs = [];
  let truncated = false;
  let remaining = MAX_EVENTS;
  for (let i = records.length - 1; i >= 0; i--) {
    const raw = records[i];
    if (!id(raw?.runId)) continue;
    if (connectionId && raw.connectionId !== connectionId) continue;
    const owner = sessionOf(raw);
    if (owner === null || (browserSession && browserSession !== owner)) continue;
    if (!remaining || runs.length >= MAX_EVENTS) { truncated = true; break; }
    const steps = Array.isArray(raw.steps) ? raw.steps : [];
    if (steps.length > remaining) truncated = true;
    runs.push({ runId: raw.runId, browserSession: owner, status: id(raw.status) || 'running',
      startedAt: count(raw.startedAt) ?? null, updatedAt: count(raw.updatedAt) ?? null, ...progress(raw),
      steps: steps.slice(-remaining).filter(Boolean).map(step => ({ ...progress(step),
        stepId: id(step.stepId), tool: id(step.tool), status: id(step.status), effectState: id(step.effectState),
        startedAt: count(step.startedAt), finishedAt: count(step.finishedAt) })),
    });
    remaining -= Math.min(remaining, steps.length);
  }
  return { ok: true, source: 'active', events: [], runs: runs.sort(byUpdate), truncated, skipped: 0 };
}

function readTail(file, scope) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Invalid event source');
    // One look-behind byte distinguishes a complete first line from a partial one.
    const start = Math.max(0, stat.size - MAX_BYTES - 1);
    const buffer = Buffer.alloc(stat.size - start);
    const length = readSync(fd, buffer, 0, buffer.length, start);
    const truncated = stat.size > MAX_BYTES;
    const first = truncated ? buffer.indexOf(10) + 1 : 0;
    const events = [];
    let skipped = 0;
    if (!truncated || first > 0) {
      for (const line of buffer.toString('utf8', first, length).split('\n')) {
        if (!line.trim()) continue;
        try { events.push(JSON.parse(line)); } catch { skipped++; }
      }
    }
    return timelineFromEvents(events, 'file', { ...scope, truncated, skipped });
  } finally { closeSync(fd); }
}

/** Resolve an explicit file or injected domain before consulting the local data directory. */
export function readRunTimeline({ eventFile, runDomain, dataDir, browserSession, connectionId } = {}) {
  const scope = { browserSession, connectionId };
  const empty = { events: [], runs: [], truncated: false, skipped: 0 };
  if (browserSession) validateBrowserSession(browserSession);
  const file = eventFile || (!runDomain && dataDir ? defaultRunEventFile(dataDir) : null);
  if (file) {
    try { return readTail(file, scope); }
    catch (error) {
      if (!runDomain) return error.code === 'ENOENT'
        ? { ...empty, ok: true, source: 'file', missing: true }
        : { ...empty, ok: false, source: 'file', error: 'RUN_TIMELINE_UNAVAILABLE' };
    }
  }
  if (runDomain) {
    try {
      const events = runDomain.events?.() ?? runDomain.listEvents?.();
      if (Array.isArray(events)) return timelineFromEvents(events, 'active', scope);
      const snapshots = runDomain.list?.();
      if (Array.isArray(snapshots)) return timelineFromSnapshots(snapshots, scope);
    } catch { /* Do not disclose local paths or provider errors. */ }
    return { ...empty, ok: false, source: 'active', error: 'RUN_TIMELINE_UNAVAILABLE' };
  }
  return { ...empty, ok: true, source: 'none' };
}
