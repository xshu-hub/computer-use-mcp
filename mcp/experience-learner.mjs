// Self-learning lifecycle, standalone turn settlement, periodic review, and
// unified workflow/note management handlers.
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { isDesktopTool } from './activity.mjs';
import { trustedRequest } from './diagnostics.mjs';
import * as learning from './experience.mjs';
import { syncLearnedIndex } from './learned-index.mjs';
import { overlayLocale, systemLocale } from './overlay-strings.mjs';
import { resolveDataPaths } from './data-paths.mjs';
import {
  LLM_ERROR_CODES,
  LLM_DEFAULT_TIMEOUT_MS,
  LLM_MAX_TIMEOUT_MS,
  isDeepSeekReviewModel,
  createHttpLlmClient,
  createSamplingLlmClient,
  validateLlmConfig
} from './progress-summary.mjs';
import {
  clearWorkflowRecheckManagement,
  computeWorkflowContentDigest,
  computeWorkflowRevision,
  confirmDeleteWorkflow,
  deleteCase,
  editWorkflowManagement,
  listCaseDetails,
  listWorkflowsManagement,
  prepareDeleteWorkflow,
  setWorkflowDisabledManagement,
  showWorkflowManagement,
  updateWorkflowMeta
} from './test-cases.mjs';
import {
  WORKFLOW_REF_RE,
  consumeDeleteRef,
  createDeleteRef,
  peekValidDeleteRefSync,
  sweepExpiredRefsSync
} from './workflow-refs.mjs';

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

export function isTrustedLocalExperienceRequest(request, { trustTransport = false } = {}) {
  if (!trustedRequest(request)) return false;
  const headers = request?.headers ?? {};
  const host = String(headers.host ?? '').trim();
  if (!host || !LOOPBACK_HOST_RE.test(host)) return false;
  if (headers['x-forwarded-for'] !== undefined || headers.forwarded !== undefined) return false;
  const remote = request?.socket?.remoteAddress ?? request?.connection?.remoteAddress;
  if (remote === undefined) return Boolean(trustTransport);
  return LOOPBACK_ADDRS.has(String(remote));
}

function exactKeys(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return Object.keys(obj).every((key) => allowed.includes(key));
}

export const WCU_EXPERIENCE_ROUTE = '/api/experience';
export const EXPERIENCE_ROUTE = '/api/experience';
export const REVIEW_TIMEOUT_MS = 120000;
// A failed review is not retried at every turn end.
export const REVIEW_RETRY_MS = 3600 * 1000;

const routeOf = (session) => {
  try {
    const config = session?.requestHeader?.()?.config;
    return config?.provider && config?.model ? { provider: config.provider, model: config.model } : null;
  } catch {
    return null;
  }
};

// One request on the session's own route, without tools, screenshots, user
// prompts or the conversation: only the records and the current notes.
export async function reviewWithModel(ctx, route, input, signal, locale = 'zh') {
  signal.throwIfAborted();
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm;
  if (!llm?.prepareCall || !route?.provider || !route?.model) throw Error('The review model is unavailable');
  const call = await llm.prepareCall(
    { provider: route.provider, model: route.model },
    signal,
    controls => controls
  );
  signal.throwIfAborted();
  const options = {
    ...call.config,
    ...(route.sessionId ? { sessionId: route.sessionId } : {}),
    purpose: 'computer-use-learning',
    signal,
    system: learning.reviewSystemPrompt(locale),
    messages: [
      { id: randomUUID(), role: 'user', source: { kind: 'computer-use-learning' }, content: [{ type: 'text', text: input }] }
    ]
  };
  let text = '',
    finish;
  for await (const chunk of call.stream(options)) {
    signal.throwIfAborted();
    if (chunk.type === 'text-delta') text += String(chunk.text ?? '');
    if (chunk.type === 'finish') finish = chunk.reason?.kind;
  }
  signal.throwIfAborted();
  if (finish === 'max-tokens') throw Object.assign(Error('Model truncated the review.'), { code: 'REVIEW_TRUNCATED' });
  if (!text.trim() || finish !== 'stop') throw Error('The review did not produce a usable answer');
  return text;
}

async function buildLearningStatusSnapshot({ env = process.env, mode, frequency, reviewing = false, queued = false } = {}) {
  const [apps, state, traces, { cases }] = await Promise.all([
    learning.listApps(env),
    learning.readLearningState(env),
    learning.readTraces(env),
    listCaseDetails(env).catch(() => ({ cases: [] }))
  ]);
  const pending = learning.pendingTraces(traces, state).length;
  const workflows = cases.map((def) => {
    const origin = def.version === 2 ? String(def.target?.origin ?? '') : '';
    const site = origin && origin !== 'file://' ? learning.appForUrl(origin) : null;
    return {
      name: def.name,
      version: def.version,
      digest: computeWorkflowContentDigest(def),
      revision: computeWorkflowRevision(def),
      appKey: def.version === 2 ? (site?.key ?? '') : String(def.appKey ?? ''),
      appLabel: def.version === 2 ? (site?.label || origin || '') : String(def.appLabel ?? ''),
      origin,
      description: String(def.description ?? ''),
      stepCount: Array.isArray(def.steps) ? def.steps.length : 0,
      aliases: Array.isArray(def.aliases) ? def.aliases : [],
      disabled: def.disabled === true,
      needsRecheck: def.needsRecheck === true,
      lastFailureReason: String(def.lastFailureReason ?? ''),
      lastSuccessAt: String(def.lastSuccessAt ?? ''),
      hasRiskySteps: def.hasRiskySteps === true
    };
  });
  return {
    ok: true,
    mode,
    frequency,
    notes: apps.reduce((sum, app) => sum + app.notes.length, 0),
    apps: apps.map((app) => ({
      key: app.key,
      label: app.label,
      kind: app.kind,
      notes: app.notes.map(({ id, text, kind, source, shown, used, wins, losses, off, route }) => ({
        id,
        text,
        kind,
        source,
        shown,
        used,
        wins,
        losses,
        off,
        revision: learning.computeNoteRevision({ id, text, kind, source, off, route })
      }))
    })),
    workflows,
    workflowCount: workflows.length,
    pending,
    lastRun: state.lastRun || null,
    lastResult: state.lastResult,
    reviewing: Boolean(reviewing),
    queued: Boolean(queued)
  };
}

// Coalesce schedulers for one data directory. A peer may have committed
// between our optimistic snapshot and acquiring the reviewer endpoint.
async function reserveReview(env, state, pending, stopped) {
  const release = await learning.tryClaimReview(env);
  if (!release) return { reason: 'running' };
  try {
    const live = await learning.readLearningState(env);
    const reason = stopped() || (live.retryAfter !== state.retryAfter ? 'retryLater' :
      live.reviewedUntil !== state.reviewedUntil || learning.pendingTraces(pending, live).length !== pending.length
        ? 'nothingNew' : null);
    if (!reason) return { release, plan: learning.planReview(pending) };
    await release();
    return { reason };
  } catch (error) {
    await release();
    throw error;
  }
}

// A custom reviewer may ignore AbortSignal. Never let it hold the slot or
// apply a late reply, even if its own promise never settles.
async function reviewOrAbort(signal, invoke) {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers();
  const cancel = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([aborted.promise, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return invoke();
    })]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function executeReviewCycle({
  splitTruncated,
  expectedReviewedUntil = 0,
  plan,
  invokeReview,
  locale,
  env = process.env,
  now = Date.now,
  nowMono = () => performance.now(),
  timeoutMs = REVIEW_TIMEOUT_MS,
  deadlineMonoMs,
  signal: parentSignal,
  warn = () => {},
  onBeforeCommit
}) {
  const pending = plan.traces;
  // While the backlog is split, use exact acknowledgements, keeping the
  // time cursor behind any unreviewed records without persisted identities.
  const maxTraceAt = plan.partial ? expectedReviewedUntil : Math.max(0, ...pending.map(trace => trace.at));
  const reviewKey = learning.computeReviewSettlementKey(pending, expectedReviewedUntil);
  const traceIds = pending.map(trace => trace.reviewId).filter(Boolean);
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const parentRemMs = Number.isFinite(deadlineMonoMs) ? Math.floor(deadlineMonoMs - nowMono()) : Infinity;
  const effectiveTimeoutMs = Math.min(
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : REVIEW_TIMEOUT_MS,
    parentRemMs
  );
  const deadline = nowMono() + effectiveTimeoutMs;
  const timeout = () => controller.abort(Object.assign(Error('Review timed out.'), { code: 'REVIEW_TIMEOUT' }));
  const timer = setTimeout(timeout, Math.max(1, effectiveTimeoutMs));

  try {
    if (effectiveTimeoutMs <= 0) timeout();
    controller.signal.throwIfAborted();
    const labels = Object.assign({}, ...pending.map((trace) => trace.labels ?? {}));
    const keys = [...plan.groups.keys()];
    // A review needs only the apps in this batch, not the entire library.
    const stored = await learning.readAppFiles(keys, async key => {
      controller.signal.throwIfAborted();
      const { app, route } = plan.contexts.get(key);
      const storedApp = await learning.readApp(app, env) ?? {
        key: app, label: labels[app] ?? app.slice(4), kind: app.startsWith('web:') ? 'site' : 'window', notes: [],
      };
      return { ...storedApp, key, route, notes: storedApp.notes.filter(n => n.source === 'user' || n.route === route) };
    });
    const { sections, visibleNotes } = learning.formatReview(plan, stored);
    // Only notes the reviewer received can be retired or replaced at capacity.
    const apps = stored.map(app => ({ ...app, notes: app.notes.filter(note => visibleNotes.has(note)) }));
    // Run the model/sampling request strictly OUTSIDE any disk lock.
    const notes = [], retire = [];
    function addLocator(index, correction, suggested = []) {
      const locator = learning.locatorEvidence(correction);
      const previous = apps[index].notes.filter(n => n.source === 'auto' && n.locator);
      for (const note of previous) {
        if (note.locator.found === locator.missing ||
            (note.locator.missing === locator.missing && note.locator.found !== locator.found)) retire.push(note.id);
      }
      const mentionsBoth = note => note.text.includes(correction.from) && note.text.includes(correction.to);
      const matches = note => note.kind === 'do' && (note.locator
        ? note.locator.missing === locator.missing && note.locator.found === locator.found
        : note.text.includes(correction.to));
      const candidate = suggested.find(matches);
      const paired = suggested.some(note => note.kind === 'avoid' && mentionsBoth(note));
      const other = suggested.filter(note => !matches(note) && !mentionsBoth(note));
      if (!apps[index].notes.some(matches)) {
        // When advice overlaps or disagrees, prefer the two observable facts.
        const text = paired || !candidate ? correction.text : candidate.text;
        other.unshift({ app: keys[index], kind: 'do', text, locator });
      }
      return other;
    }
    const eligible = [];
    for (const [index, key] of keys.entries()) {
      const { runs } = plan.contexts.get(key);
      if (learning.hasConflictingOutcomes(runs)) continue;
      const handoff = learning.handoffHint(runs, locale);
      if (handoff) notes.push({ app: key, kind: 'do', text: handoff });
      if (runs.some(run => run.outcome === 'done')) eligible.push(index);
      else {
        // No model call for unconfirmed outcomes. In particular, do not let
        // an unrelated failed submission become a recommendation.
        const correction = learning.lookupCorrection(runs, locale);
        if (correction) notes.push(...addLocator(index, correction));
      }
    }
    // Isolate each response to the exact groups shown. No disk mutations or
    // acknowledgements until every part is valid. Sampling stays single-call.
    async function reviewPart(indices) {
      const remaining = Math.ceil(deadline - nowMono());
      if (remaining <= 0) timeout();
      controller.signal.throwIfAborted();
      let text;
      try {
        text = await reviewOrAbort(controller.signal, () => invokeReview(
          indices.map(i => sections[i]).join('\n\n'), controller.signal, locale,
          { deadlineMonoMs: deadline, timeoutMs: remaining }));
      } catch (error) {
        if (error?.code !== 'REVIEW_TRUNCATED' || !splitTruncated || indices.length < 2) throw error;
        const mid = Math.floor(indices.length / 2);
        await reviewPart(indices.slice(0, mid));
        return reviewPart(indices.slice(mid));
      }
      controller.signal.throwIfAborted();
      const part = learning.parseReview(text, { apps: indices.map(i => apps[i]), keys: indices.map(i => keys[i]) });
      for (const index of indices) {
        const key = keys[index];
        const suggested = part.notes.filter(note => note.app === key);
        const correction = learning.lookupCorrection(plan.contexts.get(key).runs, locale);
        const proposals = correction ? addLocator(index, correction, suggested) : suggested;
        notes.push(...proposals.slice(0, 3));
      }
      retire.push(...part.retire);
    }
    if (eligible.length) await reviewPart(eligible);
    if (typeof onBeforeCommit === 'function') {
      await reviewOrAbort(controller.signal, () => onBeforeCommit({ reviewKey, expectedReviewedUntil, maxTraceAt, notes, retire }));
    }

    // Re-verify cursor & single-settlement key INSIDE the disk lock before
    // applying any note mutations or advancing learning-state.json.
    const commit = await learning.commitReviewOutcome(
      {
        expectedReviewedUntil,
        maxTraceAt,
        reviewKey,
        traceIds,
        continuationId: plan.continuationId,
        signal: controller.signal,
        runs: pending.length,
        now: now(),
        async apply() {
          let added = 0;
          for (const note of notes) {
            const app = apps.find((item) => item.key === note.app);
            try {
              const saved = await learning.saveNote({ ...app, key: plan.contexts.get(note.app).app }, {
                text: note.text, kind: note.kind, source: 'auto', reviewedNotes: app.notes, route: app.route, locator: note.locator
              }, env);
              if (!saved.existed) added++;
            } catch (error) {
              // A full library can skip a suggestion. Transient I/O failures
              // must leave the review pending for the normal retry path.
              if (error?.code !== 'EXPERIENCE_FULL') throw error;
              warn(error);
            }
          }
          let retired = 0;
          for (const id of new Set(retire)) {
            const app = apps.find((item) => item.notes.some((note) => note.id === id));
            const original = app?.notes.find((note) => note.id === id);
            if (original?.source !== 'auto' || original.off) continue;
            const reviewedRevision = learning.computeNoteRevision(original);
            if (await learning.setNoteOff(plan.contexts.get(app.key).app, id, true, env, { reviewedRevision })) {
              retired++;
            }
          }
          return { added, retired };
        }
      },
      env
    );

    if (!commit.committed) {
      return {
        committed: false,
        duplicate: true,
        staleCursor: commit.staleCursor,
        reviewKey,
        reviewedUntil: commit.reviewedUntil
      };
    }

    if (commit.result.added > 0 || commit.result.retired > 0) {
      await syncLearnedIndex(env).catch(() => {});
    }
    return { committed: true, duplicate: false, ...commit.result };
  } catch (error) {
    await learning.recordReviewFailure(
      {
        expectedReviewedUntil,
        maxTraceAt,
        reviewKey,
        traceIds,
        error,
        retryMs: REVIEW_RETRY_MS,
        now: now()
      },
      env
    );
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    parentSignal?.removeEventListener?.('abort', onParentAbort);
  }
}

export function reviewerFromModule(file) {
  const url = pathToFileURL(path.resolve(file)).href;
  return async (input, options) => {
    const { default: review } = await import(url);
    if (typeof review !== 'function') throw new TypeError('The reviewer module must default-export a review function.');
    return review(input, options);
  };
}

// External OpenAI-compatible HTTP reviewer per contract §8.
export function createHttpReviewProvider(
  llmConfig,
  {
    fetchImpl = fetch,
    timeoutMs = REVIEW_TIMEOUT_MS,
    nowMono = () => performance.now()
  } = {}
) {
  const validated = validateLlmConfig(llmConfig);
  if (!validated.enabled) return null;
  if (isDeepSeekReviewModel(validated) && validated.timeoutMs === LLM_DEFAULT_TIMEOUT_MS) {
    validated.timeoutMs = LLM_MAX_TIMEOUT_MS;
  }
  const client = createHttpLlmClient(validated, { fetchImpl, nowMono });
  const cappedTimeoutMs = Math.min(validated.timeoutMs, timeoutMs);

  const reviewer = async (input, { signal, locale = 'zh', deadlineMonoMs, timeoutMs: callTimeoutMs } = {}) => {
    const res = await client({
      review: true,
      systemPrompt: learning.reviewSystemPrompt(locale),
      messages: [{ role: 'user', content: input }],
      timeoutMs: Math.min(cappedTimeoutMs, Number.isFinite(callTimeoutMs) && callTimeoutMs > 0 ? callTimeoutMs : cappedTimeoutMs),
      deadlineMonoMs,
      signal
    });
    if (res.truncated) throw Object.assign(Error('Review output exceeded the token limit.'), { code: 'REVIEW_TRUNCATED' });
    return res.text;
  };
  reviewer.kind = 'openai-compatible';
  reviewer.noFallback = true;
  reviewer.config = client.config;
  return reviewer;
}

// Associated-request MCP Sampling reviewer per contract §8.
export function createSamplingReviewProvider({
  requestContext = null,
  sampleMessage = null,
  scopedSampler = null,
  expectedScope = null,
  timeoutMs = REVIEW_TIMEOUT_MS,
  nowMono = () => performance.now()
} = {}) {
  const client = createSamplingLlmClient({ requestContext, sampleMessage, scopedSampler, expectedScope, nowMono });
  if (!client) return null;

  const reviewer = async (
    input,
    { signal, locale = 'zh', deadlineMonoMs, timeoutMs: callTimeoutMs, expectedScope: callScope } = {}
  ) => {
    const res = await client({
      systemPrompt: learning.reviewSystemPrompt(locale),
      messages: [{ role: 'user', content: { type: 'text', text: input } }],
      review: true,
      timeoutMs: Math.min(timeoutMs, Number.isFinite(callTimeoutMs) && callTimeoutMs > 0 ? callTimeoutMs : timeoutMs),
      deadlineMonoMs,
      signal,
      expectedScope: callScope ?? expectedScope
    });
    return res.text;
  };
  reviewer.kind = 'sampling';
  reviewer.noFallback = true;
  reviewer.sampler = client.sampler;
  return reviewer;
}

// Unified review provider resolution strictly per contract §8:
// - Custom injected review callback (e.g. WCU_LEARNING_REVIEWER / tests) if provided.
// - Priority 1: Explicit configured HTTP LLM provider (invalid config -> WCU_LLM_CONFIG_INVALID, never falls back).
// - Priority 2: Associated live request's Sampling (ONLY when allowSampling !== false).
// - Out-of-request scheduled review passes allowSampling: false -> ONLY uses explicit HTTP provider.
// - No provider available -> returns null so traces remain pending.
export function resolveReviewProvider({
  llm = null,
  requestContext = null,
  sampleMessage = null,
  scopedSampler = null,
  expectedScope = null,
  review = null,
  allowSampling = true,
  fetchImpl = fetch,
  timeoutMs = REVIEW_TIMEOUT_MS,
  nowMono = () => performance.now()
} = {}) {
  if (typeof review === 'function') return review;
  if (llm !== null && llm !== undefined) {
    const validated = validateLlmConfig(llm);
    if (validated.enabled) {
      return createHttpReviewProvider(validated, {
        fetchImpl,
        timeoutMs,
        nowMono
      });
    }
  }
  if (allowSampling !== false) {
    return createSamplingReviewProvider({
      requestContext,
      sampleMessage,
      scopedSampler,
      expectedScope,
      timeoutMs,
      nowMono
    });
  }
  return null;
}

// Standalone learner for MCP server / CLI / HTTP.
export function createStandaloneLearner({
  env = process.env,
  getSettings = () => ({}),
  getLlmConfig = null,
  getLocale = () => env.WCU_LOCALE || systemLocale(),
  now = Date.now,
  nowMono = () => performance.now(),
  review = null,
  timeoutMs = REVIEW_TIMEOUT_MS,
  schedulerIntervalMs = 60_000,
  autoSchedule = false,
  fetchImpl = fetch,
  logger = null
} = {}) {
  const finishing = new Set();
  let reviewing = null;
  let queued = false;
  let schedulerTimer = null;
  let closed = false;

  const mode = () => learning.learningMode(getSettings().learningMode);
  const frequency = () =>
    learning.LEARNING_FREQUENCIES.includes(getSettings().learningFrequency) ? getSettings().learningFrequency : 'weekly';
  const resolveLlmConfig = () => {
    if (typeof getLlmConfig === 'function') return getLlmConfig();
    return getSettings()?.llm ?? null;
  };
  const locale = () => {
    try {
      return overlayLocale(getLocale());
    } catch {
      return 'zh';
    }
  };
  const warn = (error) => {
    try {
      logger?.warn?.('computer-use-mcp: self-learning: %s', error?.code ?? error?.message ?? error);
    } catch {}
  };

  async function startReview({
    force = false,
    review: overrideReview,
    route = null,
    llm: overrideLlm,
    requestContext = null,
    sampleMessage = null,
    scopedSampler = null,
    expectedScope = null,
    allowSampling,
    signal,
    deadlineMonoMs,
    onBeforeCommit,
    scheduled = false
  } = {}) {
    if (closed) return { started: false, reason: 'closed' };
    if (reviewing) return { started: false, reason: 'running' };
    const state = await learning.readLearningState(env);
    const pending = learning.pendingTraces(await learning.readTraces(env), state);
    if (closed || reviewing) return { started: false, reason: closed ? 'closed' : 'running' };
    if (!pending.length) {
      queued = false;
      return { started: false, reason: 'nothingNew' };
    }
    if (!force && state.retryAfter && now() < state.retryAfter) {
      return { started: false, reason: 'retryLater', retryAfter: state.retryAfter };
    }
    if (!force && (scheduled || !queued) && !pending.some(trace => trace.reviewId === state.continuationId)) {
      if (!learning.reviewDue({ frequency: frequency(), lastRun: state.lastRun, pending: pending.length, now: now() })) {
        return { started: false, reason: 'notDue' };
      }
    }

    const effectiveAllowSampling =
      allowSampling === false
        ? false
        : allowSampling === true || Boolean(requestContext || sampleMessage || scopedSampler);

    let reviewer;
    try {
      reviewer = resolveReviewProvider({
        llm: overrideLlm !== undefined ? overrideLlm : resolveLlmConfig(),
        requestContext: effectiveAllowSampling ? requestContext : null,
        sampleMessage: effectiveAllowSampling ? sampleMessage : null,
        scopedSampler: effectiveAllowSampling ? scopedSampler : null,
        expectedScope,
        review: scheduled ? null : overrideReview ?? review,
        allowSampling: effectiveAllowSampling,
        fetchImpl,
        timeoutMs,
        nowMono
      });
    } catch (error) {
      if (force) throw error;
      warn(error);
      return {
        started: false,
        reason: 'invalidConfig',
        code: error?.code ?? LLM_ERROR_CODES.CONFIG_INVALID
      };
    }

    if (typeof reviewer !== 'function') {
      if (force) queued = true;
      return { started: false, reason: 'noReviewer' };
    }
    const expectedReviewedUntil = state.reviewedUntil;
    const providerKind = reviewer.kind ?? 'custom';
    const reviewLocale = locale();
    const { reason, release, plan } = await reserveReview(env, state, pending, () => closed ? 'closed' : reviewing ? 'running' : null);
    if (!release) return { started: false, reason };
    queued = false;
    reviewing = executeReviewCycle({
      splitTruncated: reviewer.kind === 'openai-compatible',
      expectedReviewedUntil,
      plan,
      invokeReview: (input, sig, loc, callOpts) =>
        reviewer(input, {
          signal: sig,
          locale: loc,
          route,
          expectedScope,
          deadlineMonoMs: callOpts?.deadlineMonoMs,
          timeoutMs: callOpts?.timeoutMs
        }),
      locale: reviewLocale,
      env,
      now,
      nowMono,
      timeoutMs,
      deadlineMonoMs: deadlineMonoMs ?? requestContext?.deadlineMonoMs,
      signal: signal ?? requestContext?.signal,
      warn,
      onBeforeCommit
    })
      .finally(release)
      .catch(warn)
      .finally(() => {
        reviewing = null;
      });
    return { started: true, runs: plan.traces.length, provider: providerKind };
  }

  // Out-of-request scheduled review (CFG-052): strictly uses explicit external
  // HTTP provider only (never Sampling), honoring daily/weekly/tasks20, 5-turn
  // floor, and 1-hour failure backoff.
  async function runScheduledReview(opts = {}) {
    if (closed) return { started: false, reason: 'closed' };
    if (mode() !== 'auto') return { started: false, reason: 'notAuto' };
    let llm;
    try {
      llm = opts.llm ?? resolveLlmConfig();
    } catch (error) {
      warn(error);
      return { started: false, reason: 'invalidConfig', code: error?.code ?? LLM_ERROR_CODES.CONFIG_INVALID };
    }
    if (!llm || llm.provider === 'off') return { started: false, reason: 'noReviewer' };
    return startReview({
      ...opts,
      llm,
      scheduled: true,
      force: false,
      allowSampling: false,
      requestContext: null,
      sampleMessage: null,
      scopedSampler: null
    });
  }

  async function runRequestReview(requestContext, takeSampler) {
    if (closed || mode() !== 'auto' || reviewing || requestContext.signal?.aborted) return;
    let sampler;
    try {
      const llm = resolveLlmConfig();
      // Explicit HTTP and custom reviewers are already serviced by turn settlement.
      if (llm?.provider !== 'off' || review) return;
      sampler = takeSampler();
      if (!sampler) return;
      const result = await startReview({ llm, requestContext, scopedSampler: sampler });
      if (result.started) await reviewing;
    } catch (error) {
      warn(error);
    } finally {
      sampler?.end();
    }
  }

  function stopScheduler() {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
  }

  function startScheduler({ intervalMs = schedulerIntervalMs } = {}) {
    if (closed) return;
    stopScheduler();
    const stepMs = Number.isFinite(intervalMs) && intervalMs > 0 ? Math.max(10, Math.trunc(intervalMs)) : 60_000;
    schedulerTimer = setInterval(() => {
      void runScheduledReview().catch(warn);
    }, stepMs);
    schedulerTimer.unref?.();
  }

  if (autoSchedule) {
    startScheduler({ intervalMs: schedulerIntervalMs });
  }

  async function settleTurn({
    scopeKey,
    nextSurface,
    principal,
    turn,
    outcome = 'done',
    since,
    until = now(),
    records,
    settlementKey,
    allowLegacyTimeWindow = true,
    onAfterStage,
    review: overrideReview,
    route = null,
    llm: overrideLlm,
    requestContext = null,
    sampleMessage = null,
    scopedSampler = null,
    expectedScope = null,
    allowSampling,
    onBeforeCommit
  } = {}) {
    if (mode() === 'off') return { settled: false, reason: 'off' };
    const task = (async () => {
      const result = await learning.settleTurn({
        scopeKey,
        nextSurface,
        principal,
        turn,
        outcome,
        since,
        until,
        records,
        autoMode: mode() === 'auto',
        settlementKey,
        allowLegacyTimeWindow,
        env,
        now: now(),
        onAfterStage
      });
      if (result.settled && mode() === 'auto') {
        await startReview({
          force: false,
          review: overrideReview,
          route,
          llm: overrideLlm,
          requestContext,
          sampleMessage,
          scopedSampler,
          expectedScope,
          allowSampling,
          onBeforeCommit
        }).catch(warn);
      }
      return result;
    })();
    finishing.add(task);
    try {
      return await task;
    } finally {
      finishing.delete(task);
    }
  }

  async function settled() {
    while (finishing.size) await Promise.allSettled([...finishing]);
    await reviewing;
  }

  async function close() {
    closed = true;
    stopScheduler();
    await settled();
  }

  return {
    recordToolCall: (record) => learning.appendChannel(record, env),
    settleTurn,
    status: () => buildLearningStatusSnapshot({ env, mode: mode(), frequency: frequency(), reviewing, queued }),
    reviewNow: (opts = {}) =>
      mode() === 'auto' || opts.allowExplicit === true
        ? startReview({
            force: true,
            review: opts.review,
            route: opts.route,
            llm: opts.llm,
            requestContext: opts.requestContext,
            sampleMessage: opts.sampleMessage,
            scopedSampler: opts.scopedSampler,
            expectedScope: opts.expectedScope,
            allowSampling: opts.allowSampling,
            signal: opts.signal,
            deadlineMonoMs: opts.deadlineMonoMs,
            onBeforeCommit: opts.onBeforeCommit
          })
        : Promise.resolve({ started: false, reason: 'notAuto' }),
    runScheduledReview,
    runRequestReview,
    startScheduler,
    stopScheduler,
    settled,
    close
  };
}

// Two-step note deletion bound to note revision via single-use deleteRef.
export async function prepareDeleteNote(
  appKey,
  id,
  { expectedRevision, ttlMs, scope, env = process.env, now = Date.now() } = {}
) {
  sweepExpiredRefsSync(env, now);
  const note = await learning.prepareNoteDeleteSnapshot(appKey, id, { expectedRevision }, env);
  const ref = await createDeleteRef({
    targetType: 'note',
    appKey: note.appKey,
    noteId: note.id,
    revision: note.revision,
    ttlMs,
    scope,
    env,
    now
  });
  return {
    deleteToken: ref.deleteRef,
    appKey: note.appKey,
    id: note.id,
    revision: note.revision,
    appRevision: note.appRevision,
    expiresAt: ref.expiresAt
  };
}

export async function confirmDeleteNote(
  appKey,
  id,
  { token, expectedRevision, scope, env = process.env, now = Date.now() } = {}
) {
  sweepExpiredRefsSync(env, now);
  if (typeof token !== 'string' || !WORKFLOW_REF_RE.test(token) ||
      !peekValidDeleteRefSync(token, { targetType: 'note', appKey, noteId: id }, env, now, scope)) {
    throw Object.assign(Error('WORKFLOW_REF_INVALID: delete confirmation token is required.'), { code: 'WORKFLOW_REF_INVALID' });
  }
  const result = await learning.deleteNoteWithRevision(
    appKey,
    id,
    {
      expectedRevision,
      requireExpectedVersion: false,
      async beforeUnlink({ app, note, liveRevision }) {
        const peeked = peekValidDeleteRefSync(token, { targetType: 'note', appKey: app.key, noteId: note.id }, env, now, scope);
        if (!peeked) {
          throw Object.assign(
            Error('WORKFLOW_REF_INVALID: delete confirmation token is invalid, expired, or does not match this note.'),
            { code: 'WORKFLOW_REF_INVALID' }
          );
        }
        if (peeked.binding?.revision !== liveRevision) {
          throw Object.assign(
            Error('EXPERIENCE_CONFLICT: note was modified after delete confirmation was prepared.'),
            { code: 'EXPERIENCE_CONFLICT', revision: liveRevision, details: { actualRevision: liveRevision } }
          );
        }
        await consumeDeleteRef(
          token,
          { targetType: 'note', appKey: app.key, noteId: note.id, revision: liveRevision },
          { env, now, scope }
        );
      }
    },
    env
  );
  await syncLearnedIndex(env).catch(() => {});
  return result;
}

// Unified management handlers shared by CLI, management UI, and management service.
export function createManagementHandlers({
  env: sourceEnv = process.env,
  paths,
  owner,
  learner = null,
  getSettings = () => ({}),
  getLlmConfig = null,
  getLocale = () => sourceEnv.WCU_LOCALE || systemLocale(),
  now = Date.now,
  nowMono = () => performance.now(),
  review = null,
  fetchImpl = fetch,
  schedulerIntervalMs
} = {}) {
  const resolvedPaths = paths ?? resolveDataPaths(sourceEnv);
  const env = {
    ...sourceEnv,
    WCU_DATA_DIR: resolvedPaths.dataRoot,
    WCU_EXPERIENCE_DIR: resolvedPaths.experienceDir,
    WCU_TEST_CASE_DIR: resolvedPaths.testCasesDir,
    WCU_LEARNED_INDEX_FILE: resolvedPaths.learnedIndexFile
  };
  const activeLearner =
    learner ??
    createStandaloneLearner({
      env,
      getSettings,
      getLlmConfig,
      getLocale,
      now,
      nowMono,
      review,
      fetchImpl,
      ...(schedulerIntervalMs !== undefined ? { schedulerIntervalMs } : {})
    });
  return {
    workflows: {
      list: () => listWorkflowsManagement(env),
      show: (name) => showWorkflowManagement(name, env),
      async edit(name, opts = {}) {
        const updated = await editWorkflowManagement(name, opts, env);
        await syncLearnedIndex(env).catch(() => {});
        return updated;
      },
      async enable(name, opts = {}) {
        const updated = await setWorkflowDisabledManagement(name, false, opts, env);
        await syncLearnedIndex(env).catch(() => {});
        return updated;
      },
      async disable(name, opts = {}) {
        const updated = await setWorkflowDisabledManagement(name, true, opts, env);
        await syncLearnedIndex(env).catch(() => {});
        return updated;
      },
      async clearRecheck(name, opts = {}) {
        const updated = await clearWorkflowRecheckManagement(name, opts, env);
        await syncLearnedIndex(env).catch(() => {});
        return updated;
      },
      prepareDelete: (name, opts = {}) => prepareDeleteWorkflow(name, { scope: owner, ...opts, env, now: opts.now ?? now() }),
      async confirmDelete(name, opts = {}) {
        const res = await confirmDeleteWorkflow(name, { scope: owner, ...opts, env, now: opts.now ?? now() });
        await syncLearnedIndex(env).catch(() => {});
        return res;
      },
      async deleteLegacy(name, opts) {
        const removed = await deleteCase(name, { ...opts, requireExpectedVersion: true }, env);
        if (removed) await syncLearnedIndex(env).catch(() => {});
        return removed;
      },
    },
    notes: {
      list: () => learning.listNotesManagement(env),
      showApp: key => learning.showAppNotesManagement(key, env),
      show: (appKey, id) => learning.showNoteManagement(appKey, id, env),
      async edit(appKey, id, opts = {}) {
        const updated = await learning.editNoteManagement(appKey, id, opts, env);
        await syncLearnedIndex(env).catch(() => {});
        return updated;
      },
      async enable(appKey, id, opts = {}) {
        const updated = await learning.setNoteEnabledManagement(appKey, id, true, opts, env);
        await syncLearnedIndex(env).catch(() => {});
        return updated;
      },
      async disable(appKey, id, opts = {}) {
        const updated = await learning.setNoteEnabledManagement(appKey, id, false, opts, env);
        await syncLearnedIndex(env).catch(() => {});
        return updated;
      },
      prepareDelete: (appKey, id, opts = {}) => prepareDeleteNote(appKey, id, { scope: owner, ...opts, env, now: opts.now ?? now() }),
      confirmDelete: (appKey, id, opts = {}) => confirmDeleteNote(appKey, id, { scope: owner, ...opts, env, now: opts.now ?? now() }),
      async deleteLegacy(appKey, id, consume) {
        const result = await learning.deleteNoteWithRevision(appKey, id, {
          requireExpectedVersion: false,
          async beforeUnlink({ app }) {
            const record = await consume();
            const actualRevision = learning.computeAppNotesRevision(app);
            if (record.revision !== actualRevision) {
              throw Object.assign(
                Error('EXPERIENCE_CONFLICT: notes changed after delete confirmation was prepared.'),
                { code: 'EXPERIENCE_CONFLICT', revision: actualRevision, details: { actualRevision } }
              );
            }
          },
        }, env);
        await syncLearnedIndex(env).catch(() => {});
        return result;
      }
    },
    learn: {
      status: () => activeLearner.status(),
      reviewNow: (opts = {}) => activeLearner.reviewNow(opts),
      runScheduledReview: (opts = {}) =>
        typeof activeLearner.runScheduledReview === 'function'
          ? activeLearner.runScheduledReview(opts)
          : Promise.resolve({ started: false, reason: 'unsupported' }),
      startScheduler: (opts = {}) => activeLearner.startScheduler?.(opts),
      stopScheduler: () => activeLearner.stopScheduler?.(),
      settleTurn: (opts = {}) => activeLearner.settleTurn(opts),
      settled: () => activeLearner.settled(),
      close: () => (typeof activeLearner.close === 'function' ? activeLearner.close() : activeLearner.settled())
    }
  };
}

export function installLearner(
  ctx,
  { env = process.env, getSettings = () => ({}), getLocale = systemLocale, now = Date.now, review = reviewWithModel, timeoutMs = REVIEW_TIMEOUT_MS } = {}
) {
  const turns = new Map(),
    finishing = new Set();
  let lastRoute = null,
    reviewing = null,
    queued = false,
    closed = false;
  const mode = () => learning.learningMode(getSettings().learningMode);
  const frequency = () =>
    learning.LEARNING_FREQUENCIES.includes(getSettings().learningFrequency) ? getSettings().learningFrequency : 'weekly';
  const locale = () => {
    try {
      return overlayLocale(getLocale());
    } catch {
      return 'zh';
    }
  };
  const warn = (error) => {
    try {
      ctx.logger?.warn?.('computer-use-mcp: self-learning: %s', error?.message ?? error);
    } catch {}
  };

  // Only the turn's last result matters: a turn whose final computer-use
  // call failed did not end well, even when the model wrapped up politely.
  ctx.on(
    'tools/execute',
    async (exec, next) => {
      if (!isDesktopTool(exec.name) || mode() === 'off') return next();
      const session = exec.agent?.session;
      const turn = exec.agent?.phase?.kind === 'running' ? exec.agent.phase.turn : undefined;
      if (!session?.id || turn === undefined) return next();
      let entry = turns.get(session.id);
      if (!entry || entry.turn !== turn) {
        entry = { turn, startedAt: now(), failedLast: false };
        turns.set(session.id, entry);
        while (turns.size > 16) turns.delete(turns.keys().next().value);
      }
      try {
        const result = await next();
        entry.failedLast = result?.isError === true;
        return result;
      } catch (error) {
        entry.failedLast = true;
        throw error;
      }
    },
    { global: true }
  );

  ctx.on(
    'session/event',
    (session, event) => {
      if (event?.type !== 'turn/end') return;
      const entry = turns.get(session?.id);
      if (!entry || entry.turn !== event.data?.turn) return;
      turns.delete(session.id);
      const kind = event.data?.reason?.kind;
      const outcome = kind === 'aborted' ? 'stopped' : kind === 'error' || entry.failedLast ? 'failed' : 'done';
      const route = routeOf(session);
      if (route) lastRoute = { ...route, sessionId: session.id };
      const done = finish(session.id, entry, outcome)
        .catch(warn)
        .finally(() => finishing.delete(done));
      finishing.add(done);
    },
    { global: true }
  );

  async function finish(sessionId, entry, outcome) {
    const turnTag = `${sessionId}:${entry.turn}`;
    const result = await learning.settleTurn({
      scopeKey: sessionId,
      turn: turnTag,
      outcome,
      since: entry.startedAt,
      until: now(),
      autoMode: mode() === 'auto' && !closed,
      settlementKey: turnTag,
      env,
      now: now()
    });
    if (!result.settled || mode() !== 'auto' || closed) return;
    await startReview(false);
  }

  // Starts a review when one is due (or asked for), in the background.
  async function startReview(force) {
    if (reviewing) return { started: false, reason: 'running' };
    const state = await learning.readLearningState(env);
    const pending = learning.pendingTraces(await learning.readTraces(env), state);
    if (!pending.length) {
      queued = false;
      return { started: false, reason: 'nothingNew' };
    }
    if (!force && !queued) {
      if (state.retryAfter && now() < state.retryAfter) return { started: false, reason: 'retryLater' };
      if (!pending.some(trace => trace.reviewId === state.continuationId) &&
          !learning.reviewDue({ frequency: frequency(), lastRun: state.lastRun, pending: pending.length, now: now() }))
        return { started: false, reason: 'notDue' };
    }
    // Asked from the settings page before any turn this run: the next turn
    // end, which brings a model route, runs it.
    if (!lastRoute) {
      queued = true;
      return { started: false, reason: 'nextTurn' };
    }
    const reviewLocale = locale();
    const { reason, release, plan } = await reserveReview(env, state, pending, () => closed ? 'closed' : reviewing ? 'running' : null);
    if (!release) return { started: false, reason };
    queued = false;
    reviewing = executeReviewCycle({
      expectedReviewedUntil: state.reviewedUntil,
      plan,
      invokeReview: (input, signal, loc) => review(ctx, lastRoute, input, signal, loc),
      locale: reviewLocale,
      env,
      now,
      timeoutMs,
      warn
    })
      .finally(release)
      .catch(warn)
      .finally(() => {
        reviewing = null;
      });
    return { started: true, runs: plan.traces.length };
  }

  function status() {
    return buildLearningStatusSnapshot({ env, mode: mode(), frequency: frequency(), reviewing, queued });
  }

  ctx.effect?.(() => () => {
    closed = true;
    turns.clear();
  });

  return {
    status,
    // From the settings page: review now, or at the next turn end when no
    // model route is known yet.
    reviewNow: () => (mode() === 'auto' ? startReview(true) : Promise.resolve({ started: false, reason: 'notAuto' })),
    // Resolves when finished turns and a running review are written.
    async settled() {
      while (finishing.size) await Promise.allSettled([...finishing]);
      await reviewing;
    }
  };
}

async function readJson(request, limit = 8192) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

// The settings page: GET lists notes, saved workflows and review state; POST
// updates notes or workflow metadata (never executable workflow steps) or
// triggers a learning review.
export function createExperienceHandler(learner, { trustTransport = false, env = process.env, paths, owner, now = Date.now } = {}) {
  const handlers = createManagementHandlers({ env, paths, owner, learner, now });
  return async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    if (!isTrustedLocalExperienceRequest(request, { trustTransport })) return send(403, { ok: false, error: 'FORBIDDEN' });
    try {
      if (request.method === 'GET') return send(200, await handlers.learn.status());
      if (request.method !== 'POST') return send(405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
      const body = await readJson(request);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { ok: false, error: 'INVALID_BODY' });
      if (body.op === 'delete') {
        if (!exactKeys(body, ['op', 'id', 'key']) || typeof body.id !== 'string' || (body.key !== undefined && typeof body.key !== 'string')) {
          return send(400, { ok: false, error: 'INVALID_EXPERIENCE' });
        }
        const deleted = Boolean(await learning.forgetNote(body.id, body.key, env));
        if (deleted) await syncLearnedIndex(env).catch(() => {});
        return send(200, { ok: deleted });
      }
      if (body.op === 'switch') {
        if (!exactKeys(body, ['op', 'key', 'id', 'off']) || typeof body.key !== 'string' || typeof body.id !== 'string' || typeof body.off !== 'boolean') {
          return send(400, { ok: false, error: 'INVALID_EXPERIENCE' });
        }
        const changed = await learning.setNoteOff(body.key, body.id, body.off, env);
        if (changed) await syncLearnedIndex(env).catch(() => {});
        return send(200, { ok: changed });
      }
      if (body.op === 'note-edit') {
        if (!exactKeys(body, ['op', 'key', 'id', 'text', 'kind', 'revision']) ||
            typeof body.key !== 'string' || typeof body.id !== 'string' ||
            typeof body.revision !== 'string' || !body.revision) {
          return send(400, { ok: false, error: 'INVALID_EXPERIENCE' });
        }
        const note = await handlers.notes.edit(body.key, body.id, {
          text: body.text,
          kind: body.kind,
          expectedRevision: body.revision,
          requireExpectedVersion: true
        });
        return send(200, { ok: true, note });
      }
      if (body.op === 'note-prepare-delete') {
        if (!exactKeys(body, ['op', 'key', 'id', 'revision']) ||
            typeof body.key !== 'string' || typeof body.id !== 'string') {
          return send(400, { ok: false, error: 'INVALID_EXPERIENCE' });
        }
        const prepared = await handlers.notes.prepareDelete(body.key, body.id, {
          ...(body.revision ? { expectedRevision: body.revision } : {})
        });
        return send(200, { ok: true, ...prepared });
      }
      if (body.op === 'note-confirm-delete') {
        if (!exactKeys(body, ['op', 'key', 'id', 'token', 'revision']) ||
            typeof body.key !== 'string' || typeof body.id !== 'string' || typeof body.token !== 'string') {
          return send(400, { ok: false, error: 'INVALID_EXPERIENCE' });
        }
        const deleted = await handlers.notes.confirmDelete(body.key, body.id, {
          token: body.token,
          ...(body.revision ? { expectedRevision: body.revision } : {})
        });
        return send(200, { ok: true, ...deleted });
      }
      if (body.op === 'review') {
        if (!exactKeys(body, ['op'])) return send(400, { ok: false, error: 'INVALID_BODY' });
        return send(200, { ok: true, ...(await handlers.learn.reviewNow()) });
      }
      if (body.op === 'workflow-switch') {
        if (!exactKeys(body, ['op', 'name', 'disabled', 'revision', 'digest']) ||
            typeof body.name !== 'string' || typeof body.disabled !== 'boolean' ||
            typeof body.revision !== 'string' || !body.revision || typeof body.digest !== 'string' || !body.digest) {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        const op = body.disabled ? handlers.workflows.disable : handlers.workflows.enable;
        await op(body.name, {
          expectedRevision: body.revision,
          expectedDigest: body.digest,
          requireExpectedVersion: true
        });
        return send(200, { ok: true });
      }
      if (body.op === 'workflow-alias') {
        if (!exactKeys(body, ['op', 'name', 'aliases', 'revision', 'digest']) ||
            typeof body.name !== 'string' || !Array.isArray(body.aliases) ||
            typeof body.revision !== 'string' || !body.revision || typeof body.digest !== 'string' || !body.digest) {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        await handlers.workflows.edit(body.name, {
          aliases: body.aliases,
          expectedRevision: body.revision,
          expectedDigest: body.digest,
          requireExpectedVersion: true
        });
        return send(200, { ok: true });
      }
      if (body.op === 'workflow-recheck') {
        if (!exactKeys(body, ['op', 'name', 'revision', 'digest']) ||
            typeof body.name !== 'string' ||
            typeof body.revision !== 'string' || !body.revision || typeof body.digest !== 'string' || !body.digest) {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        await handlers.workflows.clearRecheck(body.name, {
          expectedRevision: body.revision,
          expectedDigest: body.digest,
          requireExpectedVersion: true
        });
        return send(200, { ok: true });
      }
      if (body.op === 'workflow-delete') {
        if (!exactKeys(body, ['op', 'name', 'revision', 'digest']) ||
            typeof body.name !== 'string' ||
            typeof body.revision !== 'string' || !body.revision || typeof body.digest !== 'string' || !body.digest) {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        const removed = await handlers.workflows.deleteLegacy(body.name, {
          expectedRevision: body.revision,
          expectedDigest: body.digest,
          requireExpectedVersion: true
        });
        return send(200, { ok: removed });
      }
      if (body.op === 'workflow-prepare-delete') {
        if (!exactKeys(body, ['op', 'name', 'revision', 'digest']) || typeof body.name !== 'string') {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        const prepared = await handlers.workflows.prepareDelete(body.name, {
          ...(body.revision ? { expectedRevision: body.revision } : {}),
          ...(body.digest ? { expectedDigest: body.digest } : {})
        });
        return send(200, { ok: true, ...prepared });
      }
      if (body.op === 'workflow-confirm-delete') {
        if (!exactKeys(body, ['op', 'name', 'token', 'revision', 'digest']) ||
            typeof body.name !== 'string' || typeof body.token !== 'string') {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        const deleted = await handlers.workflows.confirmDelete(body.name, {
          token: body.token,
          ...(body.revision ? { expectedRevision: body.revision } : {}),
          ...(body.digest ? { expectedDigest: body.digest } : {})
        });
        return send(200, { ok: true, ...deleted });
      }
      return send(400, { ok: false, error: 'UNSUPPORTED_OP' });
    } catch (error) {
      const raw = String(error?.message ?? error);
      const code = /^[A-Z][A-Z0-9_]+/.exec(raw)?.[0] || (/SyntaxError|Request too large/i.test(raw) ? 'INVALID_BODY' : 'INTERNAL_ERROR');
      if (code === 'INVALID_TEST_CASE' || code === 'INVALID_EXPERIENCE' || code === 'INVALID_BODY' || code === 'WORKFLOW_REF_INVALID' || code === 'WCU_LLM_CONFIG_INVALID') {
        return send(400, { ok: false, error: code });
      }
      if (code === 'WCU_SAMPLING_DENIED') return send(403, { ok: false, error: code });
      if (code === 'WCU_LLM_UNAVAILABLE' || code === 'WCU_SAMPLING_UNAVAILABLE' || code === 'WCU_SAMPLING_TIMEOUT') {
        return send(503, { ok: false, error: code });
      }
      if (code === 'TEST_CASE_NOT_FOUND' || code === 'EXPERIENCE_NOT_FOUND') return send(404, { ok: false, error: code });
      if (code === 'WORKFLOW_CONFLICT' || code === 'EXPERIENCE_CONFLICT') {
        return send(409, {
          ok: false,
          error: code,
          ...(error?.revision !== undefined
            ? {
                revision: error.revision,
                details: {
                  actualRevision: error.revision,
                  ...(error?.digest !== undefined ? { actualDigest: error.digest } : {})
                }
              }
            : {})
        });
      }
      return send(500, { ok: false, error: 'INTERNAL_ERROR' });
    }
  };
}
