import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { chmodSync, existsSync, linkSync, lstatSync, readdirSync, renameSync, unlinkSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopArbiter } from './desktop-arbiter.mjs';
import { isSignInPolicyTightening } from './browser-signin-policy.mjs';
import { StopLedger, STOPPED } from './stop-ledger.mjs';
import { publishFileLock, tryRecoverFileLock } from './file-lock.mjs';
import { resolveDataPaths } from './data-paths.mjs';
import { createBrokerTakeover, DESKTOP_IDLE_MS } from './takeover.mjs';
import { BROWSER_TASK_STATES } from './overlay-strings.mjs';
import { defaultExtensionProjection, extensionSetupAllowed, prepareBrowserExtension } from './browser-extension-install.mjs';
import { listControlInstances } from './control-channel.mjs';
import { createBackgroundDesktopOwner } from './background-desktop.mjs';
import {
  brokerError, brokerPackageVersion, brokerVersionStatus, BROKER_FRAME_BYTES, canonicalJson, configLeaves, createBrokerFrameReader, encodeBrokerFrame,
  isDomainDiscovery, isGeneration, isHex, isId, isRpcId, ownsScope, parseBrokerJson, projectBrokerConfig, putConfigLeaf, sameScope,
  registrationMac, sendBrokerResponse, validSecret,
} from './broker-protocol.mjs';
import {
  brokerFiles, launchWindowsSupervisor, listenInheritedEndpoint, posixIdentity, posixProcess, privateDirectory, probeWindowsIdentity,
  readPrivateFile, unixBrokerPaths, windowsEndpoint,
} from './broker-client.mjs';

const definitions = new Map();
const heartbeatMs = 2000;
const drainMs = 120000;
const stopError = () => brokerError('COMPUTER_USE_STOPPED_BY_USER', STOPPED);
const deadline = () => brokerError('WCU_BROKER_DEADLINE');
const scopeError = () => brokerError('WCU_BROKER_SCOPE');
const closedError = () => brokerError('WCU_BROKER_DISCONNECTED', undefined, { retryable: true });
const busy = () => brokerError('COMPUTER_USE_BUSY', undefined, { retryable: true });
const cancelled = () => brokerError('COMPUTER_USE_CANCELLED');
const defaultSnapshot = startup => ({
  config: startup.config ?? {}, settings: startup.settings ?? {}, workMode: startup.workMode ?? 'direct',
  env: startup.toStdioEnv?.() ?? startup.env ?? {}, configNotices: startup.configNotices ?? [], revision: 1,
});
const noop = () => {};
const transientCodes = new Set(['COMPUTER_USE_BUSY', 'WCU_BROWSER_SIGNIN_APPLYING', 'WCU_DESKTOP_SWITCHING']);
const knownDomains = new Set(['desktop', 'activity', 'browser', 'vision']);
const transports = new Set(['stdio-legacy', 'stdio-modern', 'http-legacy', 'http-modern']);
const limits = { vision: 900000, activity: 5000, desktop: 300000, browser: 300000 };
const write = mode => mode === 'write' || mode === 'batch';
const nativeEnabled = ({ config }) =>
  (config.computerUseEnabled !== false || config.browser?.enabled !== false);

export function registerDomain(name, createDomain) {
  if (!knownDomains.has(name) || ['desktop', 'activity'].includes(name) || typeof createDomain !== 'function') {
    throw new TypeError('Invalid broker domain registration');
  }
  if (definitions.has(name)) throw new Error('Broker domain is already registered: ' + name);
  definitions.set(name, createDomain);
}

function immutable(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) immutable(item);
  return Object.freeze(value);
}

function freezeConfig(input) {
  if (!isGeneration(input?.revision) || !['quiet', 'fast', 'direct'].includes(input.workMode)) throw new Error('Invalid broker config snapshot');
  return immutable(structuredClone(input));
}

function settingsWithRestart(next, current, dots) {
  const config = structuredClone(next.config);
  const previous = configLeaves(current.config);
  for (const name of dots) {
    const childKeys = [...new Set([...previous.keys(), ...configLeaves(next.config).keys()])];
    for (const key of childKeys) if (key === name || key.startsWith(name + '.')) putConfigLeaf(config, key, previous.get(key));
  }
  return config;
}

function gateChanges(previous, candidate) {
  const blocked = [];
  if (isSignInPolicyTightening(previous.settings, candidate.settings)) blocked.push('WCU_BROWSER_SIGNIN_APPLYING');
  if (previous.workMode !== candidate.workMode) blocked.push('WCU_DESKTOP_SWITCHING');
  return blocked;
}

function createConfigService({ source, identity, paths, key, explicitKeys, handlers, notify }) {
  let snapshot = freezeConfig(source.current());
  const fingerprint = value => projectBrokerConfig(value, { identity, paths, key, explicitKeys });
  let actual = fingerprint(snapshot);
  let desired = actual;
  let state = immutable({ revision: snapshot.revision, applying: false, blocked: [], restartRequired: [], sharedConfig: actual.sharedConfig });
  const subscribers = new Set();
  let timer;
  let pending;
  let applying;
  let closed = false;
  let seq = 0;
  function publish(fields) {
    state = immutable({ ...state, ...fields });
    notify?.(++seq, state);
  }
  function relevant(domain, before, after) {
    const changed = name => canonicalJson(before.config[name] ?? null) !== canonicalJson(after.config[name] ?? null);
    if (['concurrency', 'policy', 'privacy', 'failsafe', 'control', 'guard'].some(changed)) return true;
    if (domain === 'desktop') {
      return before.workMode !== after.workMode || ['desktopTarget', 'computerUseEnabled', 'overlay', 'indicator'].some(changed);
    }
    if (domain === 'activity') return ['overlay', 'indicator', 'locale'].some(changed);
    return changed(domain);
  }
  async function retainRestartValues(candidate, restart) {
    if (!restart.size) return candidate;
    const config = settingsWithRestart(candidate, snapshot, restart);
    const workMode = restart.has('workMode') ? snapshot.workMode : candidate.workMode;
    const [{ nestedToFlatSettings }, { projectConfigToEnv }] = await Promise.all([import('./settings.mjs'), import('./config.mjs')]);
    const settings = nestedToFlatSettings(config);
    const env = projectConfigToEnv(config, { settings, paths, workMode, env: candidate.env });
    return { ...candidate, config, settings, workMode, env };
  }

  async function apply() {
    if (closed || applying || !pending) return;
    const candidate = pending;
    pending = undefined;
    const applyWork = async () => {
      const restart = new Set();
      try {
        for (const [domain, task] of handlers) {
          if (!relevant(domain, snapshot, candidate)) continue;
          const handler = await task;
          if (handler.applyConfig) {
            const response = await handler.applyConfig(candidate);
            for (const name of response.restartRequired) {
              if (typeof name !== 'string' || !/^[a-z][a-z\d]*(?:\.[a-z][a-z\d]*)*$/i.test(name)) throw new Error('Invalid restart config key');
              restart.add(name);
            }
          }
        }
        const restartRequired = [...restart].sort();
        snapshot = freezeConfig(await retainRestartValues(candidate, restart));
        actual = fingerprint(snapshot);
        desired = fingerprint(candidate);
        publish({ applying: Boolean(pending && state.blocked.length), blocked: pending ? gateChanges(snapshot, pending) : [],
          revision: snapshot.revision, restartRequired, sharedConfig: actual.sharedConfig });
        for (const listener of subscribers) {
          try { listener(snapshot); } catch { /* a subscriber cannot invalidate the committed snapshot */ }
        }
      } catch {
        // Preserve the last commit and keep changed resources gated after a
        // partial apply. The next candidate must converge before reopening.
        const gates = new Set(state.blocked);
        for (const domain of handlers.keys()) {
          if (relevant(domain, snapshot, candidate)) gates.add(domain === 'browser' ? 'WCU_BROWSER_SIGNIN_APPLYING' : 'WCU_DESKTOP_SWITCHING');
        }
        publish({ applying: true, blocked: [...gates] });
      }
    };
    applying = applyWork();
    try { await applying; } finally {
      applying = undefined;
      if (pending && !timer) void apply();
    }
  }
  let lastRevision = snapshot.revision;
  const unsubscribe = source.subscribe(input => {
    const candidate = freezeConfig(input);
    if (closed || candidate.revision <= lastRevision) return;
    lastRevision = candidate.revision;
    // A missing file's first stat notification and file touches can repeat
    // the committed config. An identical snapshot must not stale active calls.
    if (!pending && !applying && !state.applying &&
        isDeepStrictEqual({ ...candidate, revision: snapshot.revision }, snapshot)) return;
    pending = candidate;
    const gates = gateChanges(snapshot, candidate);
    clearTimeout(timer);
    timer = undefined;
    if (gates.length) {
      publish({ applying: true, blocked: [...new Set([...state.blocked, ...gates])] });
      void apply();
    } else {
      timer = setTimeout(() => { timer = undefined; void apply(); }, 700).unref();
    }
  });
  return {
    current: () => snapshot,
    revision: () => snapshot.revision,
    subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener); },
    state: () => state,
    seq: () => seq,
    gate(domain, revision, discovery = false) {
      const sector = discovery ? null : domain === 'browser' ? 'WCU_BROWSER_SIGNIN_APPLYING'
        : domain !== 'activity' ? 'WCU_DESKTOP_SWITCHING' : null;
      if (state.blocked.includes(sector)) throw brokerError(sector, undefined, { retryable: true });
      if (revision !== snapshot.revision) throw brokerError('WCU_BROKER_CONFIG_STALE', undefined, { retryable: true });
    },
    compare(frame, role, { brokerPid, brokerGeneration }) {
      const required = role === 'local-management' ? ['controlRoot'] :
        [...new Set(['controlRoot', 'nativeCacheDir', ...frame.explicitSharedKeys])].sort();
      const differingKeys = required.filter(name => {
        const hash = frame.keyHashes[name];
        return !isHex(hash, 64) || (hash !== actual.keyHashes[name] &&
          !(state.restartRequired.some(key => name === key || name.startsWith(key + '.')) && hash === desired.keyHashes[name]));
      });
      if (differingKeys.length) throw brokerError('WCU_BROKER_CONFIG_CONFLICT', undefined, { details: {
        brokerPid, brokerGeneration, activeFingerprint: actual.fingerprint, requestedFingerprint: frame.fingerprint, differingKeys,
      } });
    },
    async close() {
      closed = true;
      pending = undefined;
      clearTimeout(timer);
      unsubscribe();
      await applying;
      subscribers.clear();
    },
  };
}

function createSharedStop(native, initialLatch, notify) {
  let snapshot = Object.freeze({ seq: 0, stopGeneration: 0, latched: false, cooldownUntilMs: 0 });
  let fault;
  let latch = initialLatch;
  const subscribers = new Set();
  function accept(state, error) {
    if (!state) {
      fault = error ?? closedError();
      for (const listener of subscribers) listener(null, fault);
      notify?.(null);
      return;
    }
    fault = undefined;
    const stateView = {
      stopGeneration: state.stopGeneration, latched: state.latched,
      cooldownUntilMs: state.latched && !state.explicitOnly ? state.stoppedAt + 30000 : 0,
    };
    if (snapshot.stopGeneration === stateView.stopGeneration && snapshot.latched === stateView.latched &&
      snapshot.cooldownUntilMs === stateView.cooldownUntilMs) return;
    snapshot = Object.freeze({ seq: snapshot.seq + 1, ...stateView });
    for (const listener of subscribers) listener(snapshot);
    notify?.(snapshot);
  }
  const unsubscribe = native?.subscribe(accept);
  return {
    async start() {
      if (native) {
        const initial = await native.start();
        if (!initial) throw closedError();
        accept(initial);
      }
    },
    setLatch(next) { latch = next; if (native) native.latch = next; },
    snapshot() { if (fault) throw fault; return snapshot; },
    subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener); },
    async admit(source) {
      if (native) accept(await native.admit(source, { latch }));
      if (fault) throw fault;
      if (snapshot.latched) throw stopError();
      return snapshot;
    },
    async check(expected, allowLatched = false) {
      if (native) accept(await (allowLatched ? native.read() : native.check(expected)));
      if (fault) throw fault;
      if ((!allowLatched && snapshot.latched) || snapshot.stopGeneration !== expected) throw stopError();
      return snapshot;
    },
    async close({ closeNative = true } = {}) {
      unsubscribe?.();
      subscribers.clear();
      if (closeNative) await native?.close();
    },
  };
}

function createDesktopService({ native, config, stopBus, direct, background }) {
  const waiting = [];
  const current = new Set();
  const activeLeases = new Map();
  const approvals = new Set();
  const unsubscribeActivity = native?.subscribeActivity?.(({ ticket, phase }) => {
    const entry = activeLeases.get(ticket);
    if (entry) entry.held = phase === 'acquired';
  });
  const scopeActive = frame => [...activeLeases.values()].some(({ ctx, held }) =>
    held && sameScope(ctx, frame) && ctx.turnId === frame.turnId);
  let closed = false;
  let writeGeneration = 0;
  function promote() {
    if (current.size || closed) return;
    const ticket = waiting.shift();
    if (!ticket) return;
    current.add(ticket);
    ticket.start.resolve();
  }
  function release(ticket) {
    current.delete(ticket);
    promote();
  }
  function admit(options, immediate) {
    const { ctx, mode } = options;
    if (closed) throw closedError();
    const state = config.current().config.concurrency ?? {};
    const occupied = [...current, ...waiting];
    const timeout = 15000;
    if (occupied.length && (immediate || state.desktopContentionMode === 'fail_fast' ||
      mode === 'batch' || occupied.some(ticket => ticket.mode === 'batch') ||
      (write(mode) && occupied.some(ticket => write(ticket.mode))) || waiting.length >= 8)) throw busy();
    const ticket = { mode, ctx, start: Promise.withResolvers() };
    const expire = error => {
      const index = waiting.indexOf(ticket);
      if (index !== -1) {
        waiting.splice(index, 1);
        ticket.start.reject(error);
      }
    };
    const abort = () => expire(ctx.signal.reason ?? cancelled());
    const timer = setTimeout(() => expire(brokerError('COMPUTER_USE_DESKTOP_LOCK_TIMEOUT', undefined, { retryable: true })),
      Math.min(timeout, ctx.deadlineMonoMs - performance.now())).unref();
    ctx.signal.addEventListener('abort', abort, { once: true });
    waiting.push(ticket);
    promote();
    return { ticket, ready: ticket.start.promise.finally(() => {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', abort);
    }) };
  }
  async function run(options, execute, immediate = false) {
    const { ctx, mode, target, desktopName, revalidate, requireRevalidation } = options;
    if (!['read', 'write', 'batch', 'approval'].includes(mode) || !['current', 'background'].includes(target)) throw scopeError();
    ctx.signal.throwIfAborted();
    if (closed) throw closedError();
    const local = direct ? null : admit(options, immediate);
    try {
      await local?.ready;
      ctx.signal.throwIfAborted();
      config.gate('desktop', ctx.configRevision);
      if (!ctx.discovery) await stopBus.check(ctx.stopGeneration);
      ctx.signal.throwIfAborted();
      if (ctx.deadlineMonoMs <= performance.now()) throw deadline();
      const inLease = async lease => {
        config.gate('desktop', ctx.configRevision);
        if (!ctx.discovery) await stopBus.check(ctx.stopGeneration);
        ctx.signal.throwIfAborted();
        if (options.writeGeneration !== undefined && lease.writeGeneration !== options.writeGeneration && !revalidate) throw busy();
        activeLeases.set(lease.ticket, { ctx, held: true });
        try { return await execute(lease); }
        finally { activeLeases.delete(lease.ticket); }
      };
      if (native && nativeEnabled(config.current())) {
        const name = target === 'background' && !desktopName && background ? await background.ensure(ctx.signal) : desktopName;
        return await native.runTransaction({ desktop: target, desktopName: name }, mode, {
          ...ctx, deadline: Date.now() + Math.floor(ctx.deadlineMonoMs - performance.now()), revalidate,
          requireRevalidation: requireRevalidation || (options.writeGeneration !== undefined && !!revalidate), immediate,
        }, inLease);
      }
      if (write(mode)) writeGeneration++;
      const lease = { ticket: randomUUID(), writeGeneration, signal: ctx.signal };
      if (requireRevalidation || options.writeGeneration !== undefined && revalidate) {
        if (!revalidate || !await revalidate(lease)) throw busy();
      }
      return await inLease(lease);
    } finally {
      if (local) release(local.ticket);
    }
  }
  async function acquire(options, immediate) {
    const acquired = Promise.withResolvers();
    const released = Promise.withResolvers();
    const { ctx } = options;
    const work = run(options, async lease => {
      acquired.resolve(lease);
      await released.promise;
    }, immediate);
    work.catch(acquired.reject);
    try {
      const lease = await acquired.promise;
      const abort = () => released.resolve();
      ctx.signal.addEventListener('abort', abort, { once: true });
      if (ctx.signal.aborted) abort();
      work.finally(() => ctx.signal.removeEventListener('abort', abort)).catch(noop);
      return { ticket: lease.ticket, writeGeneration: lease.writeGeneration, signal: lease.signal,
        async release() { released.resolve(); await work; } };
    } catch (error) {
      if (immediate && String(error.code ?? error.message).startsWith('COMPUTER_USE_BUSY')) return null;
      throw error;
    }
  }
  async function consent(ctx, attemptId, run) {
    if (!native || !nativeEnabled(config.current())) throw brokerError('WCU_BROKER_DOMAIN_UNAVAILABLE');
    const key = JSON.stringify([ctx.connectionId, ctx.browserSession, attemptId]);
    if (closed || approvals.has(key) || approvals.size >= 9) throw busy();
    approvals.add(key);
    try {
      await stopBus.check(ctx.stopGeneration);
      config.gate('desktop', ctx.configRevision);
      ctx.signal.throwIfAborted();
      return await run(native);
    } finally { approvals.delete(key); }
  }
  return {
    runTransaction: (options, execute) => run(options, execute, options.immediate === true),
    tryAcquire: options => acquire(options, true),
    acquire,
    scopeActive,
    hasLocalReservation: () => current.size > 0,
    waitForSafeMoment: native?.waitForSafeMoment?.bind(native),
    runBrowserConsent(ctx, options) {
      return consent(ctx, randomUUID(), arbiter => arbiter.runBrowserConsent({
        ...ctx, deadline: Date.now() + Math.floor(ctx.deadlineMonoMs - performance.now()),
      }, options));
    },
    async showConsent(ctx, attemptId, prompt) {
      if (!native || config.current().config.computerUseEnabled === false) return { outcome: 'unavailable' };
      const { showBrokerApproval } = await import('./approval.mjs');
      return consent(ctx, attemptId, arbiter => showBrokerApproval({
        native: arbiter, ctx, attemptId, prompt, env: { ...process.env, ...config.current().env },
      }));
    },
    async queryBusy() {
      const state = native && nativeEnabled(config.current()) ? await native.queryBusy() : { busy: false, queued: 0, writeGeneration };
      return { busy: current.size > 0 || state.busy, queued: waiting.length + state.queued, writeGeneration: state.writeGeneration };
    },
    async idle() {
      if (current.size || waiting.length || approvals.size) return false;
      if (!native?.native?.child) return true;
      return !await native.pendingConsent() && !(await native.queryBusy()).busy;
    },
    approvalCount: () => approvals.size,
    async close({ closeNative = true } = {}) {
      closed = true;
      unsubscribeActivity?.();
      if (closeNative) await native?.close();
    },
  };
}

// Admission normalizes the window list and removes the workspace selector.
// Leave noncanonical or extended requests to the complete tool validator.
function isWindowListQuery(args) {
  return typeof args?.includeInvisible === 'boolean' && Number.isSafeInteger(args.maxWindows) &&
    args.maxWindows >= 1 && args.maxWindows <= 200 && Object.keys(args).length === 2;
}

function createDesktopDomain({ services, desktop, startup, createDesktopExecutor }) {
  const leases = new Map();
  let executor;
  function prepare(op, payload, ctx) {
    if (op === 'lease.status') return () => desktop.queryBusy();
    if (op === 'stop.admit') return () => services.stopBus.snapshot();
    if (op === 'overlay.preview' && typeof payload?.progress === 'boolean') {
      return () => {
        const takeover = services.getTakeover?.();
        if (!takeover) throw brokerError('WCU_BROKER_DOMAIN_UNAVAILABLE');
        return takeover.preview({ progress: payload.progress, signal: ctx.signal });
      };
    }
    if (op === 'tool.call') {
      if (typeof createDesktopExecutor !== 'function') throw brokerError('WCU_BROKER_DOMAIN_UNAVAILABLE');
      return async () => {
        // The frontend has already validated the mixed listing and starts
        // browser discovery separately. A locally reserved desktop cannot
        // contribute any windows. Avoid loading the desktop executor or
        // starting native helpers just to report that it was skipped.
        if (payload?.mergeDiscovery === true && payload.name === 'list_windows' &&
            payload.sessionCapabilities?.computerUse === true && payload.sessionCapabilities.browser === false &&
            desktop.hasLocalReservation() && services.config.current().config.computerUseEnabled !== false &&
            isWindowListQuery(payload.arguments)) {
          const desktopSkipped = services.stopBus.snapshot().latched ? 'stopped' : 'busy';
          return { content: [{ type: 'text', text: JSON.stringify({
            ok: true, action: 'list_windows', windows: [], desktopSkipped,
          }) }] };
        }
        executor ??= Promise.resolve().then(() => createDesktopExecutor({ startup, services }));
        return (await executor)(payload, ctx);
      };
    }
    if (op === 'lease.release') return async () => {
      const record = leases.get(payload?.ticket);
      if (!record || !sameScope(record.ctx, ctx)) return { released: false };
      await release(payload.ticket);
      return { released: true };
    };
    if (op === 'consent.show' && payload?.channel === 'native' && isId(payload.attemptId)) {
      return () => showConsent(desktop, payload, ctx);
    }
    throw brokerError('WCU_BROKER_OPERATION');
  }
  async function release(ticket) {
    const record = leases.get(ticket);
    if (!record) return;
    clearTimeout(record.timer);
    record.lease.signal.removeEventListener('abort', record.expire);
    try { await (record.cleanup ??= record.lease.release()); } finally { leases.delete(ticket); }
  }
  const unsubscribeStop = services.stopBus.subscribe(view => {
    for (const [ticket, { ctx }] of leases) {
      if (!view || view.latched || view.stopGeneration !== ctx.stopGeneration) void release(ticket).catch(noop);
    }
  });
  return {
    async prepare(op, payload, ctx) {
      if (op !== 'lease.acquire') return { invoke: prepare(op, payload, ctx), release: async () => {} };
      if (!payload || !['read', 'write'].includes(payload.mode) || typeof payload.wait !== 'boolean') throw scopeError();
      const { target, mode, wait } = payload;
      const lease = await desktop.acquire({ target, mode, ctx }, !wait);
      return {
        async invoke() {
          if (!lease) return null;
          const remaining = ctx.deadlineMonoMs - performance.now();
          if (remaining <= 0 || lease.signal.aborted) throw deadline();
          const expire = () => { void release(lease.ticket).catch(noop); };
          const timer = setTimeout(expire, remaining).unref();
          lease.signal.addEventListener('abort', expire, { once: true });
          leases.set(lease.ticket, { lease, ctx, timer, expire });
          return { ticket: lease.ticket, writeGeneration: lease.writeGeneration };
        },
        async release() { if (lease && !leases.has(lease.ticket)) await lease.release(); },
      };
    },
    async closeScope(scope, reason) {
      await Promise.allSettled([...leases].filter(([, record]) => sameScope(record.ctx, scope)).map(([key]) => release(key)));
      const toolExecutor = await executor?.catch(noop);
      await toolExecutor?.closeScope?.(scope, reason);
    },
    snapshot() { return { retainedResources: leases.size, pendingApprovals: desktop.approvalCount() }; },
    async close() {
      unsubscribeStop();
      await Promise.allSettled([...leases.keys()].map(release));
      const toolExecutor = await executor?.catch(noop);
      if (typeof toolExecutor?.close === 'function') await toolExecutor.close();
    },
  };
}

async function showConsent(desktop, { attemptId, prompt }, ctx) {
  if (!prompt || !['zh', 'en', 'ru'].includes(prompt.locale) || !isGeneration(prompt.timeoutMs) ||
    !['title', 'message', 'allowLabel', 'denyLabel'].every(key => typeof prompt[key] === 'string' && prompt[key].length <= 4096)) {
    throw scopeError();
  }
  return desktop.showConsent(ctx, attemptId, prompt);
}

// Keep the original steps and counts for ordering and diagnostics. Only the
// native window needs a compact list, without the same labels echoed below.
function visibleSteps({ steps, display }) {
  const runs = [];
  for (const { label, status } of steps) {
    const last = runs.at(-1);
    if (last?.label === label && last.status === status) last.count++;
    else runs.push({ label, status, count: 1 });
  }
  const repeated = display?.mode === 'source' && display.text === steps.map(step => step.label).join(' · ');
  return {
    brokerSteps: runs.map(({ label, status, count }) => ({ label: count > 1 ? label + ' × ' + count : label, status })),
    ...(display && !repeated ? { displayMode: display.mode, displayText: display.text } : {}),
  };
}

export function createActivityDomain({ config, desktop, getTakeover, finishDesktopTurn, fixture, now }) {
  const frames = new Map();
  const order = new Map();
  const waits = new Map();
  const terminal = new Set(['done', 'failed', 'stopped']);
  let displayed = null;
  let takeover;
  const frameKey = (frame, id) => JSON.stringify([frame.principal, frame.connectionId, frame.browserSession, id]);
  function stateFor({ key, frame, received }, time) {
    if (frame.taskState === 'recent' && time - received >= 2500) return 'idle';
    const { total, completed, failed } = frame.counts;
    const active = total - completed - failed;
    if (frame.status === 'running' && active > 0 && waits.get(key)?.size >= active) return 'resource_wait';
    return frame.taskState;
  }
  function render() {
    const time = now();
    for (const [key, entry] of frames) if (entry.until <= time) frames.delete(key);
    const list = [...frames.values()];
    for (const entry of list) {
      entry.terminal = terminal.has(entry.frame.status);
      entry.active = !entry.terminal && desktop.scopeActive(entry.frame);
    }
    list.sort((a, b) => Number(b.active) - Number(a.active) || Number(a.terminal) - Number(b.terminal) ||
      b.received - a.received || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const selected = config.current().config.overlay?.progressEnabled === false ? undefined : list[0];
    // Render only named workspaces belonging to this connection and turn.
    // Aggregation is local to the overlay, never returned to another client.
    const scope = selected?.frame;
    const tasks = scope && !selected.active && scope.display?.mode !== 'summary' ? [...frames.values()]
      .filter(({ key, frame }) => (frame.taskState || waits.has(key)) && frame.connectionId === scope.connectionId &&
        frame.principal === scope.principal && frame.turnId === scope.turnId)
      .slice(-32).map(entry => ({
        name: entry.frame.browserSession,
        label: entry.frame.steps.findLast(step => step.status === 'running')?.label ?? entry.frame.steps.at(-1)?.label ?? '',
        state: stateFor(entry, time),
      })) : [];
    const idle = !!tasks.length && tasks.every(task => task.state === 'idle' || task.state === 'closed');
    const fingerprint = selected ? JSON.stringify([selected.key, selected.frame.seq, selected.active, config.revision(), tasks]) : null;
    if (fingerprint === displayed) return;
    displayed = fingerprint;
    takeover ??= getTakeover?.();
    if (!takeover) return;
    const frame = selected?.frame;
    const view = frame ? {
      active: !selected.terminal, sessionId: frame.connectionId, turn: frame.turnId, updatedAt: Date.now(),
      expiresAt: selected.terminal ? 0 : Date.now() + Math.max(0, selected.until - time),
      ...(selected.terminal ? { lingerUntil: Date.now() + Math.max(0, selected.until - time) } : {}),
      desktopLease: { active: selected.active }, indicator: selected.active,
      progress: { status: frame.status, startedAt: frame.startedAt, endedAt: selected.terminal ? frame.endedAt : 0,
        step: frame.counts.total, ...visibleSteps(frame), ...frame.counts,
        ...(tasks.length && { tasks, idle: !selected.terminal && idle }) },
    } : { active: false, indicator: false, updatedAt: Date.now() };
    takeover.setBrokerActivity(view);
  }
  const timer = setInterval(render, 1000).unref();
  function publish(frame, ctx) {
    if (!sameScope(frame, ctx) || frame?.frameVersion !== 1 || !isId(frame.turnId) || frame.turnId !== ctx.turnId ||
      !isGeneration(frame.seq) || !Number.isSafeInteger(frame.updatedAt) || typeof frame.desktopLeaseActive !== 'boolean' ||
      !['running', 'waiting', 'done', 'failed', 'stopped'].includes(frame.status) ||
      !Array.isArray(frame.steps) || frame.steps.length > 8 || frame.steps.some(step =>
        !step || typeof step.label !== 'string' || [...step.label].length > 120 || !['running', 'done', 'failed'].includes(step.status)) ||
      !['total', 'completed', 'failed'].every(key => Number.isSafeInteger(frame.counts?.[key]) && frame.counts[key] >= 0) ||
      frame.counts.completed + frame.counts.failed > frame.counts.total ||
      (frame.display !== undefined && (!frame.display || !['source', 'summary'].includes(frame.display.mode) ||
        typeof frame.display.text !== 'string' || [...frame.display.text].length > 512))) throw scopeError();
    const key = frameKey(ctx, frame.turnId);
    const previous = order.get(key);
    if (previous && (!sameScope(previous.scope, ctx) || previous.seq >= frame.seq || previous.terminal)) {
      return { accepted: false, seq: previous.seq };
    }
    const time = now();
    const ended = terminal.has(frame.status);
    if (ended) finishDesktopTurn(ctx, frame.turnId);
    const display = config.current().config.overlay?.progressMode ?? 'source';
    const bound = {
      ...ctxScope(ctx), turnId: frame.turnId, status: frame.status, seq: frame.seq,
      startedAt: previous?.startedAt ?? Date.now(),
      ...(ctx.browserSession && BROWSER_TASK_STATES.includes(frame.taskState)
        ? { taskState: frame.taskState } : {}),
      ...(ended ? { endedAt: Date.now() } : {}),
      steps: frame.steps.map(({ label, status }) => ({ label, status })),
      counts: { total: frame.counts.total, completed: frame.counts.completed, failed: frame.counts.failed },
      ...(frame.display?.mode === display ? { display: { mode: display, text: frame.display.text } } : {}),
    };
    order.set(key, { scope: ctxScope(ctx), seq: frame.seq, terminal: ended, startedAt: bound.startedAt });
    // Keep ordering across a presentation timeout. A late implicit turn/end
    // must not bring the panel back after it has already been dismissed.
    const implicit = !ctx.trustedTurn && !ctx.browserSession;
    const lifetime = implicit && frame.status === 'waiting' ? DESKTOP_IDLE_MS : ended ? 20000 : 30000;
    if (implicit && ended && (frames.get(key)?.until ?? 0) <= time) frames.delete(key);
    else frames.set(key, { key, frame: bound, received: time, until: time + lifetime });
    render();
    return { accepted: true, seq: frame.seq };
  }
  return {
    // Browser scheduling and the display share this process. Never send
    // callbacks, request IDs or waiting scopes back to another client.
    onBrowserResourceWait(ctx) {
      if (!ctx.browserSession) return;
      const key = frameKey(ctx, String(ctx.turnId ?? 'unscoped'));
      const pending = waits.get(key) ?? new Set();
      waits.set(key, pending);
      pending.add(ctx);
      render();
      return () => {
        if (!pending.delete(ctx) || waits.get(key) !== pending) return;
        if (!pending.size) waits.delete(key);
        render();
      };
    },
    async prepare(op, payload, ctx) {
      if (fixture && ['fixture.status', 'fixture.displays', 'fixture.advance'].includes(op)) {
        return { async release() {}, async invoke() {
          const helper = takeover ?? getTakeover?.();
          await helper?.brokerUpdate;
          if (!helper?.helperProcessId) return null;
          const command = { 'fixture.status': 'status', 'fixture.displays': 'test_displays', 'fixture.advance': 'test_advance' }[op];
          const params = op === 'fixture.displays' ? { displays: payload?.displays }
            : op === 'fixture.advance' ? { milliseconds: payload?.milliseconds } : {};
          return { helperPid: helper.helperProcessId, ...await helper.command(command, params) };
        } };
      }
      if (!['publish', 'clear'].includes(op)) throw brokerError('WCU_BROKER_OPERATION');
      return { async release() {}, async invoke() {
        if (op === 'publish') return publish(payload, ctx);
        if (!isId(payload?.turnId)) throw scopeError();
        const key = frameKey(ctx, payload.turnId);
        if (!sameScope(order.get(key)?.scope, ctx)) return { cleared: false };
        const cleared = frames.delete(key);
        finishDesktopTurn(ctx, payload.turnId);
        render();
        return { cleared };
      } };
    },
    async closeScope(scope) {
      for (const [key, item] of order) {
        if (!sameScope(item.scope, scope)) continue;
        order.delete(key);
        if (!item.terminal) frames.delete(key);
      }
      render();
    },
    snapshot() { return { frames: frames.size }; },
    async close() { clearInterval(timer); frames.clear(); order.clear(); waits.clear(); render(); await takeover?.brokerUpdate; },
  };
}

const terminalActivity = (domain, op, payload) => domain === 'activity' &&
  (op === 'clear' || op === 'publish' && ['done', 'failed', 'stopped'].includes(payload?.status));

const ctxScope = ({ principal, connectionId, browserSession }) => ({ principal, connectionId, browserSession });

function makeRuntime({ startup, identity, bridge, configProvider, createDesktopExecutor, key, paths, direct, notify = {} }) {
  const source = configProvider ?? { current: () => defaultSnapshot(startup), subscribe: () => noop };
  const handlers = new Map();
  const config = createConfigService({
    source, identity, paths, key, handlers, explicitKeys: startup.explicitSharedKeys, notify: notify.config,
  });
  const initial = config.current();
  const nativeEnv = { ...process.env, ...initial.env };
  const fixture = nativeEnv.NODE_ENV === 'test' ? nativeEnv.WCU_TEST_NATIVE_FIXTURE : undefined;
  const nativeOptions = {
    powershell: startup.powershell || undefined, controlRoot: paths.controlRoot, fixture, env: nativeEnv,
    stopLatchUntilResume: initial.config.policy?.stopLatchUntilResume, ...initial.config.concurrency,
  };
  const suppliedStop = startup.stopLedger ?? startup.desktopArbiter?.stop;
  const nativeStop = suppliedStop ?? (identity.platform === 'win32' ? new StopLedger(nativeOptions) : null);
  const stopBus = createSharedStop(nativeStop, nativeOptions.stopLatchUntilResume, notify.stop);
  config.subscribe(snapshot => stopBus.setLatch(snapshot.config.policy?.stopLatchUntilResume === true));
  const native = startup.desktopArbiter ?? (identity.platform === 'win32' ?
    createDesktopArbiter({ ...nativeOptions, stopLedger: nativeStop }) : null);
  config.subscribe(({ config: { concurrency } }) => {
    if (!native) return;
    native.contentionMode = concurrency.desktopContentionMode;
  });
  const background = !direct && identity.platform === 'win32' && !nativeEnv.WCU_BACKGROUND_FILE && createBackgroundDesktopOwner({
    controlFile: startup.brokerBackgroundFile, fixture, env: nativeEnv,
  });
  let takeover;
  const getTakeover = !direct && identity.platform === 'win32' ? () => takeover ??= createBrokerTakeover({
    powershell: nativeOptions.powershell, stopLedger: nativeStop, config: config.current().settings,
    computerUseDisabled: config.current().config.computerUseEnabled === false,
    locale: config.current().config.locale, layoutFile: paths.overlayLayoutFile, stateFile: paths.stateFile,
  }) : undefined;
  config.subscribe(snapshot => takeover?.applyBrokerConfig(snapshot));
  const desktop = createDesktopService({ native, config, stopBus, direct, background });
  const services = Object.freeze({
    identity, paths, direct, startup, stopLedger: nativeStop,
    // The Windows launcher read this creation time from the process it
    // spawned. It is never taken from client configuration or an RPC.
    ...(!direct && identity.platform === 'win32' && bridge?.process && bridge.process.identityKey === identity.identityKey &&
      bridge.process.pid === process.pid && { brokerProcess: bridge.process }),
    request: (domain, op, payload, ctx) => execute(domain, op, payload, ctx),
    ...(getTakeover && { getTakeover }),
    config: Object.freeze({ current: config.current, revision: config.revision, subscribe: config.subscribe }),
    stopBus: Object.freeze({ snapshot: stopBus.snapshot, subscribe: stopBus.subscribe, admit: stopBus.admit, check: stopBus.check }),
    desktop: Object.freeze({
      runTransaction: (options, run) => desktop.runTransaction(options, run), tryAcquire: desktop.tryAcquire,
      runBrowserConsent: desktop.runBrowserConsent, queryBusy: desktop.queryBusy, generation: () => native?.generation?.(),
      waitForSafeMoment: desktop.waitForSafeMoment,
      ...(background && { ensureBackground: background.ensure, backgroundName: background.name }),
    }),
    now: () => performance.now(), emit: notify.domain ?? noop,
  });
  const passive = new Map();
  let closing;
  const imports = {
    browser: () => import('./browser-broker-domain.mjs'),
    vision: () => import('./vision-broker-domain.mjs'),
  };
  const extensionOptions = {
    pluginRoot: path.dirname(path.dirname(fileURLToPath(import.meta.url))),
    config: initial.config, settings: initial.settings, env: nativeEnv, controlRoot: paths.controlRoot, identity,
  };
  const extensionProjection = defaultExtensionProjection(extensionOptions);
  const needExtension = extensionProjection.enabled &&
    (Object.hasOwn(nativeEnv, 'WCU_BROWSER_EXTENSION_PIPE') ? Boolean(nativeEnv.WCU_BROWSER_EXTENSION_PIPE)
      : existsSync(extensionProjection.secretFile) || extensionSetupAllowed(extensionOptions));
  function domain(name) {
    if (!knownDomains.has(name)) throw brokerError('WCU_BROKER_OPERATION');
    if (!handlers.has(name)) {
      const task = Promise.resolve().then(async () => {
        if (name === 'desktop') return createDesktopDomain({ services, desktop, startup, createDesktopExecutor: createDesktopExecutor && (args => {
          getTakeover?.();
          return createDesktopExecutor(args);
        }) });
        if (name === 'activity') return createActivityDomain({ config, desktop, getTakeover, fixture, now: services.now,
          finishDesktopTurn: (scope, id) => takeover?.finishDesktopTurn(scope, id) });
        const factory = definitions.get(name) ?? (await imports[name]().catch(error => {
          if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/' + {
            browser: 'browser-broker-domain.mjs', vision: 'vision-broker-domain.mjs',
          }[name])) throw brokerError('WCU_BROKER_DOMAIN_UNAVAILABLE');
          throw error;
        })).createDomain;
        if (name !== 'browser' || !needExtension) return factory(services);
        let prepared;
        if (!Object.hasOwn(nativeEnv, 'WCU_BROWSER_EXTENSION_PIPE')) {
          prepared = await prepareBrowserExtension(extensionOptions).catch(error => {
            process.stderr.write(`Browser extension setup: ${error.code ?? 'WCU_BROWSER_EXTENSION_SETUP_FAILED'}\n`);
          });
        }
        const env = prepared?.prepared || existsSync(extensionProjection.secretFile) ? extensionProjection.env : undefined;
        return factory(services, { env });
      }).then(handler => {
        passive.set(name, handler);
        return handler;
      });
      handlers.set(name, task);
      task.catch(() => { if (handlers.get(name) === task) handlers.delete(name); });
    }
    return handlers.get(name);
  }
  async function execute(domainName, op, payload, ctx, authorize, dispatched) {
    const discovery = isDomainDiscovery(domainName, op, payload);
    const check = async admit => {
      ctx.signal.throwIfAborted();
      if (ctx.deadlineMonoMs <= performance.now()) throw deadline();
      await authorize?.();
      config.gate(domainName, ctx.configRevision, discovery || domainName === 'desktop' && op === 'stop.admit');
      if (!discovery) {
        if (admit && domainName !== 'activity') await stopBus.admit(ctx.connectionId);
        await stopBus.check(ctx.stopGeneration, terminalActivity(domainName, op, payload));
      }
      ctx.signal.throwIfAborted();
    };
    await check(true);
    const handler = await domain(domainName);
    ctx.signal.throwIfAborted();
    const domainContext = domainName === 'browser' && !direct && ctx.browserSession ? {
      ...ctx, onBrowserResourceWait: () => passive.get('activity')?.onBrowserResourceWait(ctx),
    } : ctx;
    const prepared = await handler.prepare(op, payload, domainContext);
    let result;
    let fault;
    try {
      await check(false);
      dispatched?.();
      result = await prepared.invoke();
      ctx.signal.throwIfAborted();
    } catch (error) { fault = error; }
    try { await prepared.release(); } catch (error) { fault ??= error; }
    if (fault) throw fault;
    ctx.signal.throwIfAborted();
    return result;
  }
  return {
    services, config, stopBus, execute,
    async start() {
      // The desktop coordinator and stop monitor are independent processes.
      // Neither may outlive a failed startup or serve work before both are ready.
      if (!direct && native && nativeEnabled(config.current())) {
        const results = await Promise.allSettled([native.recoverBeforeReady(), stopBus.start()]);
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      } else await stopBus.start();
      await background?.start?.();
      if (needExtension) void domain('browser').catch(error => {
        process.stderr.write(`Browser extension listener: ${error.code ?? 'WCU_BROWSER_EXTENSION_UNAVAILABLE'}\n`);
      });
    },
    async closeScope(scope, reason) {
      await Promise.allSettled([...handlers.values()].map(async task => (await task).closeScope(scope, reason)));
      takeover?.finishDesktopTurn(scope);
    },
    status(management) {
      return Object.fromEntries([...passive].map(([name, handler]) => [name, management ?
        sanitizeStatus(handler.snapshot()) : { available: true }]));
    },
    async idle() {
      for (const handler of passive.values()) {
        const view = handler.snapshot();
        if (view?.retainedResources || view?.pendingRecovery || view?.pendingApprovals) return false;
      }
      return !background?.name?.() && desktop.idle();
    },
    close() {
      return closing ??= (async () => {
        await config.close();
        await Promise.allSettled([...handlers.values()].map(async task => (await task).close()));
        await Promise.allSettled([
          desktop.close({ closeNative: !startup.desktopArbiter }), takeover?.close(), background?.close?.(),
        ]);
        await stopBus.close({ closeNative: !suppliedStop });
      })();
    },
  };
}

function sanitizeStatus(view) {
  return Object.fromEntries(Object.entries(view ?? {}).filter(([key, value]) =>
    /^(?:busy|queued|writeGeneration|retainedResources|pendingRecovery|pendingApprovals|frames|running|parserGeneration|mv3ListenerCount|personalCdpOwnerCount)$/.test(key) &&
    (typeof value === 'boolean' || Number.isSafeInteger(value))));
}

export async function createLocalDomainAdapter(options) {
  const { startup, identity, transportInfo } = options;
  const paths = startup.paths ?? resolveDataPaths();
  const events = new Set();
  const configListeners = new Set();
  const active = new Set();
  const scopes = new Map();
  const runtime = makeRuntime({ ...options, paths, key: randomBytes(32), direct: true, notify: {
    domain(scope, event) { if (ownsScope(transportInfo, scope)) for (const listener of events) listener(scope, event); },
    config(_seq, state) {
      for (const listener of configListeners) {
        try { listener(state); } catch { /* Observers cannot invalidate a config transition. */ }
      }
    },
  } });
  const { stopBus, config } = runtime;
  let start;
  let closed = false;
  const attach = async () => {
    if (closed) throw closedError();
    await (start ??= runtime.start());
    return { brokerPid: null, brokerGeneration: 1, configRevision: config.revision() };
  };
  async function closeScope(scope, reason) {
    if (!ownsScope(transportInfo, scope)) throw scopeError();
    const selected = [...active].filter(item => sameScope(item.ctx, scope));
    for (const item of selected) item.controller.abort(cancelled());
    await Promise.allSettled(selected.map(item => item.work));
    await runtime.closeScope(scope, reason);
    scopes.delete(scope.browserSession);
  }
  return {
    attach, closeScope,
    async subscribeStop(listener) {
      await attach();
      return { snapshot: stopBus.snapshot(), unsubscribe: stopBus.subscribe(view => { if (view) listener(view); }) };
    },
    async subscribeConfig(listener) {
      await attach();
      listener(config.state());
      configListeners.add(listener);
      return () => configListeners.delete(listener);
    },
    onDomainEvent(listener) { events.add(listener); return () => events.delete(listener); },
    async request(domain, op, payload, ctx) {
      if (!ownsScope(transportInfo, ctx)) throw scopeError();
      await attach();
      const remaining = Math.floor(ctx.deadlineMonoMs - performance.now());
      if (!(remaining > 0)) throw deadline();
      const controller = new AbortController();
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
      const unsubscribe = isDomainDiscovery(domain, op, payload) || terminalActivity(domain, op, payload) ? noop : stopBus.subscribe((state, error) => {
        if (error || state?.latched || state?.stopGeneration !== ctx.stopGeneration) controller.abort(error ?? stopError());
      });
      const timer = setTimeout(() => controller.abort(deadline()), Math.min(remaining, limits[domain] ?? remaining)).unref();
      const scope = ctxScope(ctx);
      scopes.set(ctx.browserSession, scope);
      const item = { ctx, controller, work: runtime.execute(domain, op, payload, { ...ctx, signal }) };
      active.add(item);
      try { return await item.work; } finally { clearTimeout(timer); unsubscribe(); active.delete(item); }
    },
    async diagnostics() {
      const info = await attach();
      return { ...info, domains: runtime.status(false) };
    },
    async idle() { return active.size === 0 && await runtime.idle() && active.size === 0; },
    async close() {
      closed = true;
      await Promise.allSettled([...scopes.values()].map(scope => closeScope(scope, 'session-close')));
      events.clear();
      configListeners.clear();
      await runtime.close();
    },
  };
}

function remove(file) {
  try { unlinkSync(file); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

function atomicPrivate(file, bytes, exclusive = false) {
  const temp = file + '.' + randomUUID() + '.part';
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
    if (exclusive) linkSync(temp, file);
    else renameSync(temp, file);
  } finally { remove(temp); }
}

function jsonFile(file, value) { atomicPrivate(file, canonicalJson(value) + '\n'); }

function acquireUnix(identity, owner, controlRoot) {
  const paths = unixBrokerPaths(identity, controlRoot);
  const marker = 'wcu-broker-owner-v1';
  const createOwner = kind => ({ ...owner, marker: kind, generation: randomUUID() });
  const record = createOwner(marker);
  const options = {
    marker, createOwner, remove, staleMs: Infinity,
    parse(raw, expected) {
      const value = parseBrokerJson(raw);
      return value?.marker === expected && isGeneration(value.pid) && isId(value.generation) &&
        typeof value.pidNs === 'string' && /^\d+$/.test(value.processStarted) ? value : null;
    },
    isDead(candidate) {
      if (candidate.pidNs !== identity.pidNs) return false;
      const observed = posixProcess(candidate.pid);
      return observed.state === 'dead' || observed.state === 'alive' && observed.processStarted !== candidate.processStarted;
    },
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      publishFileLock(paths.lock, record);
      return { ...paths, release() { remove(paths.lock); } };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!tryRecoverFileLock(paths.lock, options)) break;
    }
  }
  throw brokerError('WCU_BROKER_ALREADY_RUNNING');
}

async function listenUnix(endpoint, onConnection) {
  const server = net.createServer(socket => {
    const closes = new Set();
    const messages = new Set();
    const reader = createBrokerFrameReader({}, message => { for (const receive of messages) receive(message); }, () => socket.destroy());
    socket.on('data', reader.push);
    socket.on('error', noop);
    socket.on('end', reader.end);
    socket.on('close', () => { for (const listener of closes) listener('eof'); closes.clear(); messages.clear(); });
    onConnection({
      peer: null,
      send(frame) {
        const bytes = encodeBrokerFrame(frame);
        if (socket.destroyed || socket.writableLength + bytes.length > 2 * BROKER_FRAME_BYTES) throw closedError();
        socket.write(bytes);
      },
      close() { socket.end(); socket.destroySoon(); },
      onMessage(listener) { messages.add(listener); return () => messages.delete(listener); },
      onClose(listener) { closes.add(listener); return () => closes.delete(listener); },
    });
  });
  // Only the owner may unlink an old endpoint, and only after proving the
  // previous owner died. An unrelated inode is never removed here.
  try {
    if (!lstatSync(endpoint).isSocket()) throw brokerError('WCU_IPC_UNAVAILABLE');
    remove(endpoint);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      server.removeListener('error', reject);
      server.on('error', noop);
      resolve();
    });
  });
  try { chmodSync(endpoint, 0o600); }
  catch (error) { server.close(); throw error; }
  return () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function createHttpPairingCheck(paths, identity, readWindowsPairings) {
  const file = path.join(paths.controlRoot, 'http-pairings.json');
  let previous;
  let reading = Promise.resolve();
  async function read() {
    if (identity.platform !== 'win32') return readPrivateFile(file, identity, 1024 * 1024);
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > 1024n * 1024n) {
      throw brokerError('WCU_IPC_UNAVAILABLE');
    }
    const version = [stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size, stat.nlink].join(':');
    if (previous?.version === version && performance.now() < previous.expires) return previous.bytes;
    const entry = { version, expires: Infinity };
    previous = entry;
    entry.bytes = reading.then(() => readWindowsPairings()).then(bytes => {
      entry.expires = performance.now() + 1000;
      return bytes;
    }).catch(error => {
      if (previous === entry) previous = undefined;
      throw error;
    });
    reading = entry.bytes.catch(noop);
    return entry.bytes;
  }
  return async clientId => {
    try {
      const store = parseBrokerJson((await read()).toString('utf8'));
      if (store.v !== 1 || !Array.isArray(store.pairings)) return false;
      const ids = new Set();
      for (const pair of store.pairings) {
        if (!pair || !isId(pair.clientId) || ids.has(pair.clientId) || !isHex(pair.tokenDigest, 64) ||
          !Number.isSafeInteger(pair.createdAt) || pair.createdAt < 0 ||
          (pair.revokedAt !== null && (!Number.isSafeInteger(pair.revokedAt) || pair.revokedAt < 0))) return false;
        ids.add(pair.clientId);
      }
      return store.pairings.some(pair => pair.clientId === clientId && pair.revokedAt === null);
    } catch { return false; }
  };
}

function normalizedFailure(error, dispatch) {
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z_0-9]+$/.test(error.code) ? error.code :
    /^(COMPUTER_USE_[A-Z_0-9]+|BROWSER_[A-Z_0-9]+|WORKFLOW_[A-Z_0-9]+|WCU_[A-Z_0-9]+)(?::|$)/.exec(error?.message)?.[1] ?? 'WCU_BROKER_OPERATION_FAILED';
  return {
    code, message: error?.code === code || code === 'COMPUTER_USE_STOPPED_BY_USER' || code.startsWith('COMPUTER_USE_') ||
      code.startsWith('BROWSER_') || code.startsWith('WORKFLOW_') ? error.message : code,
    retryable: dispatch === 'not-started' && (error?.retryable === true || transientCodes.has(code)), dispatch,
    ...(code === 'WCU_BROKER_CONFIG_CONFLICT' && error.details ? { details: error.details } : {}),
  };
}

function validRequest(frame) {
  return knownDomains.has(frame.domain) && isId(frame.op) && isRpcId(frame.requestId) &&
    (frame.turnId === null || typeof frame.turnId === 'string' && frame.turnId.length <= 128) &&
    typeof frame.trustedTurn === 'boolean' && (!frame.trustedTurn || frame.turnId !== null) &&
    isGeneration(frame.configRevision) && Number.isSafeInteger(frame.stopGeneration) && frame.stopGeneration >= 0 &&
    Number.isSafeInteger(frame.deadlineMs) && frame.deadlineMs > 0 && Object.hasOwn(frame, 'payload');
}

export async function startBroker(options) {
  const { startup, identity, bridge } = options;
  const paths = startup.paths ?? resolveDataPaths();
  const windows = identity.platform === 'win32';
  if (windows && (!bridge || bridge.identityKey !== identity.identityKey)) throw brokerError('WCU_IPC_UNAVAILABLE');
  if (!windows && identity.identityKey !== posixIdentity().identityKey) throw brokerError('WCU_IPC_UNAVAILABLE');
  const owner = windows ? bridge.process : posixProcess();
  const unix = windows ? null : acquireUnix(identity, owner, paths.controlRoot);
  const endpoint = windows ? windowsEndpoint('broker', identity, undefined, { ...process.env, ...startup.env, WCU_BROKER_CONTROL_ROOT: paths.controlRoot }) : unix.endpoint;
  const files = brokerFiles(paths, identity);
  let brokerGeneration;
  let runtime;
  let key;
  let managementToken;
  let stop;
  let config;
  let stopEndpoint;
  let sweep;
  let idleSince;
  let checkingIdle = false;
  let accepting = false;
  let closing;
  let domainSeq = 0;
  let descriptor;
  let published = false;
  const channels = new Set();
  let windowsEndpointBridge;
  let instanceSweep, instanceSweepAt = 0;
  const hasHttpPairing = createHttpPairingCheck(paths, identity, () => windowsEndpointBridge.readPairings());
  const scopesInUse = new Map();
  const cleanups = new Set();
  const info = { brokerPid: process.pid, brokerVersion: brokerPackageVersion,
    get brokerGeneration() { return brokerGeneration; } };
  const track = work => {
    cleanups.add(work);
    work.finally(() => cleanups.delete(work)).catch(noop);
    return work;
  };
  const pruneInstances = () => instanceSweep ??= listControlInstances({
    controlRoot: paths.controlRoot, env: process.env, identity,
    probeProcess: owner => windows ? windowsEndpointBridge?.probeControlOwner(owner) : posixProcess(owner.pid),
  }).catch(noop).finally(() => { instanceSweep = undefined; });

  function close() {
    return closing ??= (async () => {
      accepting = false;
      clearInterval(sweep);
      for (const channel of channels) channel.close('broker-shutdown');
      await Promise.allSettled([...cleanups]);
      try {
        await pruneInstances();
        await runtime?.close();
        await stopEndpoint?.();
      } finally {
        try {
          if (published) remove(files.descriptor);
          if (managementToken) remove(files.token);
        } finally { unix?.release(); }
      }
    })();
  }

  function connection(wire) {
    let liveness;
    let stage = 'hello';
    let challenge;
    let ownerInfo;
    let stopSubscribed = false;
    let configSubscribed = false;
    let heartbeatSeq = 0;
    let live = true;
    const used = new Set();
    const requests = new Map();
    const scopes = new Map();
    const closingScopes = new Set();
    const seenDomains = new Set();
    const send = frame => {
      if (!live) return;
      try { sendBrokerResponse(wire, { v: 1, bg: brokerGeneration, ...frame }); }
      catch { shutdown('send-failed'); }
    };
    const result = (rid, value) => send({ rid, type: 'result', value });
    const fail = (rid, error, dispatch = 'not-started') => send({ rid, type: 'error', error: normalizedFailure(error, dispatch) });
    const authorize = async () => {
      if (ownerInfo?.clientId && !await hasHttpPairing(ownerInfo.clientId)) throw scopeError();
    };
    function closeScope(scope, reason) {
      const matches = [...requests.values()].filter(record => sameScope(record.ctx, scope));
      for (const item of matches) item.controller.abort(cancelled());
      return track((async () => {
        await Promise.allSettled(matches.map(item => item.work));
        await runtime.closeScope(scope, reason);
        scopes.delete(scope.browserSession);
        closingScopes.delete(scope.browserSession);
      })());
    }
    function shutdown(reason, closeWire = true) {
      if (!live) return;
      live = false;
      clearTimeout(liveness);
      channels.delete(channel);
      for (const item of requests.values()) item.controller.abort(cancelled());
      track((async () => {
        await Promise.allSettled([...requests.values()].map(item => item.work));
        await Promise.allSettled([...scopes.values()].map(scope => closeScope(scope, reason)));
        if (ownerInfo) scopesInUse.delete(ownerInfo.connectionId);
      })());
      if (closeWire) {
        try { wire.close(reason); } catch { /* EOF already cleaned channel state */ }
      }
    }
    async function register(frame) {
      const { nonce, role, expiresAt, until } = challenge;
      challenge = undefined;
      const proof = frame.transportProof;
      const expected = windows ? wire.peer : (isGeneration(frame.pid) && posixProcess(frame.pid));
      if (!expected || (windows && expected.identityKey !== identity.identityKey) || expected.pid !== frame.pid ||
        expected.pidNs !== frame.pidNs || expected.processStarted !== frame.processStarted || typeof frame.processStarted !== 'string' ||
        performance.now() >= until || proof?.expiresAt !== expiresAt || !isId(frame.frontendId) || !isId(frame.connectionId) ||
        !isHex(frame.fingerprint, 64) || !frame.keyHashes || Array.isArray(frame.keyHashes) || typeof frame.keyHashes !== 'object' ||
        !Array.isArray(frame.explicitSharedKeys) || frame.explicitSharedKeys.some((key, i, all) =>
          typeof key !== 'string' || !/^[a-z][a-z\d]*(?:\.[a-z][a-z\d]*)*$/i.test(key) || i > 0 && all[i - 1] >= key)) throw scopeError();
      const mac = registrationMac(key, {
        ...frame, bg: brokerGeneration, identityKey: identity.identityKey, nonce, role, expiresAt,
      });
      if (!validSecret(proof.mac, mac, /^[0-9a-f]{64}$/)) throw scopeError();
      const local = 'local-user:' + identity.identityKey;
      let clientId;
      if (role === 'local-management') {
        if (frame.transport !== 'local-control' || frame.principal !== local ||
          !validSecret(frame.managementToken, managementToken, /^[A-Za-z0-9_-]{43}$/)) throw scopeError();
      } else {
        if (!transports.has(frame.transport) || frame.managementToken !== undefined) throw scopeError();
        if (frame.transport.startsWith('stdio')) {
          if (frame.principal !== local) throw scopeError();
        } else {
          clientId = typeof frame.principal === 'string' ? /^http-client:([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(frame.principal)?.[1] : null;
          if (!clientId || !await hasHttpPairing(clientId)) throw scopeError();
        }
      }
      if (scopesInUse.has(frame.connectionId)) throw scopeError();
      if (!live) return;
      config.compare(frame, role, info);
      ownerInfo = { role, principal: frame.principal, connectionId: frame.connectionId, clientId };
      scopesInUse.set(frame.connectionId, channel);
      stage = 'ready';
      result(frame.rid, { frontendId: frame.frontendId, configRevision: config.revision(),
        brokerVersion: brokerPackageVersion, supportsIdleUpgrade: true });
    }
    function request(frame) {
      if (!accepting) throw closedError();
      if (!stopSubscribed || !configSubscribed || !ownsScope(ownerInfo, frame.scope) || !validRequest(frame)) throw scopeError();
      if (!isGeneration(frame.remainingMs)) throw deadline();
      const scope = ctxScope(frame.scope);
      if (closingScopes.has(scope.browserSession)) throw scopeError();
      if ([...requests.values()].some(item => item.ctx.requestId === frame.requestId)) throw scopeError();
      const controller = new AbortController();
      const remaining = Math.min(frame.remainingMs, limits[frame.domain]);
      const ctx = {
        ...scope, requestId: frame.requestId, turnId: frame.turnId, trustedTurn: frame.trustedTurn,
        configRevision: frame.configRevision, stopGeneration: frame.stopGeneration, deadlineMs: frame.deadlineMs,
        deadlineMonoMs: performance.now() + remaining, signal: controller.signal,
      };
      const item = { ctx, controller, dispatch: 'not-started', discovery: isDomainDiscovery(frame.domain, frame.op, frame.payload) || terminalActivity(frame.domain, frame.op, frame.payload) };
      seenDomains.add(frame.domain);
      scopes.set(scope.browserSession, scope);
      requests.set(frame.rid, item);
      const timer = setTimeout(() => controller.abort(deadline()), remaining).unref();
      item.work = (async () => {
        try {
          const value = await runtime.execute(frame.domain, frame.op, frame.payload, ctx, authorize, () => { item.dispatch = 'started'; });
          result(frame.rid, value);
        } catch (error) {
          fail(frame.rid, error, item.dispatch);
        } finally {
          clearTimeout(timer);
          requests.delete(frame.rid);
        }
      })();
    }
    function receive(frame) {
      if (!live) return;
      const { rid, type, bg, v } = frame ?? {};
      const opening = stage !== 'ready';
      try {
        if (v !== 1) throw brokerError('WCU_BROKER_VERSION');
        if (stage !== 'hello' && bg !== brokerGeneration) throw brokerError('WCU_BROKER_STALE_GENERATION');
        if (type !== 'heartbeat') {
          if (!isId(rid) || used.has(rid) || used.size >= 100000) { shutdown('invalid-rid'); return; }
          used.add(rid);
        }
        if (stage === 'hello') {
          if (type !== 'hello' || bg !== undefined || !Array.isArray(frame.versions) ||
            !frame.versions.includes(1) || !['frontend', 'local-management'].includes(frame.role) || !isId(frame.nonce)) {
            throw brokerError('WCU_BROKER_VERSION');
          }
          const expiresAt = Date.now() + 5000;
          challenge = { nonce: randomBytes(32).toString('hex'), role: frame.role, expiresAt, until: performance.now() + 5000 };
          stage = 'register';
          send({ rid, type: 'helloAck', nonce: challenge.nonce, proofExpiresAt: expiresAt,
            brokerPid: process.pid, processStarted: owner.processStarted, pidNs: owner.pidNs, identityKey: identity.identityKey, heartbeatMs });
        } else if (stage === 'register') {
          if (type !== 'register') throw scopeError();
          stage = 'registering';
          void register(frame).catch(error => { fail(rid, error); shutdown('protocol-error'); });
        } else if (stage !== 'ready') {
          throw scopeError();
        } else if (type === 'heartbeat') {
          const stopSeq = stop.snapshot().seq;
          if (!isGeneration(frame.seq) || frame.seq <= heartbeatSeq || !Number.isSafeInteger(frame.lastStopSeq) ||
            frame.lastStopSeq < 0 || frame.lastStopSeq > stopSeq || Object.hasOwn(frame, 'rid')) throw scopeError();
          heartbeatSeq = frame.seq;
          send({ type: 'heartbeatAck', seq: frame.seq, stopSeq });
        } else if (type === 'status') {
          const management = ownerInfo.role === 'local-management';
          const domains = runtime.status(management);
          result(rid, { ...info, configRevision: config.revision(), domains: management ? domains :
            Object.fromEntries(Object.entries(domains).filter(([name]) => seenDomains.has(name))) });
        } else if (ownerInfo.role === 'local-management') {
          if (type === 'shutdown' && frame.reason === 'idle-upgrade') {
            // Only this authenticated management connection may be present.
            // Check again after the native idle probe, then stop accepting
            // synchronously. Never evict a frontend for an upgrade.
            const alone = () => live && accepting && channels.size === 1 && !cleanups.size && stop.snapshot()?.latched === false;
            void (async () => {
              if (brokerVersionStatus(brokerPackageVersion, frame.clientVersion) !== 'older' ||
                  !alone() || !await runtime.idle() || !alone()) return result(rid, { closed: false });
              accepting = false;
              result(rid, { closed: true });
              await close();
            })().catch(error => fail(rid, error));
          } else if (type === 'shutdown' && frame.reason === 'user-request') {
            if (!accepting) throw closedError();
            accepting = false;
            const other = [...channels].filter(item => item !== channel);
            for (const item of other) item.close('broker-shutdown');
            void (async () => {
              await Promise.allSettled([...cleanups]);
              await runtime.close();
              result(rid, { closed: true });
              await close();
            })().catch(error => { fail(rid, error); void close().catch(noop); });
          } else if (type === 'revokePrincipal' && frame.reason === 'revoked' &&
            typeof frame.principal === 'string' && /^http-client:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(frame.principal)) {
            const affected = [...channels].filter(item => item.principal() === frame.principal);
            for (const item of affected) item.close('revoked');
            result(rid, { closedChannels: affected.length });
          } else throw scopeError();
        } else if (type === 'subscribe' && ['stop', 'config'].includes(frame.topic)) {
          void authorize().then(() => {
            if (frame.topic === 'stop') {
              send({ rid, type: 'subscribed', topic: 'stop', ...stop.snapshot() });
              stopSubscribed = true;
            } else {
              send({ rid, type: 'subscribed', topic: 'config', seq: config.seq(), state: config.state() });
              configSubscribed = true;
            }
          }).catch(error => fail(rid, error));
        } else if (type === 'request') {
          request(frame);
        } else if (type === 'cancel' && ['client-cancel', 'session-close'].includes(frame.reason)) {
          requests.get(frame.targetRid)?.controller.abort(cancelled());
          result(rid, { cancelled: true });
        } else if (type === 'closeScope' && typeof frame.reason === 'string' && ownsScope(ownerInfo, frame.scope)) {
          const scope = ctxScope(frame.scope);
          if (closingScopes.has(scope.browserSession)) throw scopeError();
          closingScopes.add(scope.browserSession);
          closeScope(scope, frame.reason).then(() => result(rid, { closed: true }), error => fail(rid, error));
        } else throw scopeError();
        if (live) liveness?.refresh();
      } catch (error) {
        if (isId(rid)) fail(rid, error);
        if (opening || !isId(rid) || error.code === 'WCU_BROKER_STALE_GENERATION' || error.code === 'WCU_BROKER_VERSION') shutdown('protocol-error');
      }
    }
    const channel = {
      close: shutdown,
      principal: () => ownerInfo?.principal,
      checkHttp() { if (ownerInfo?.clientId) void authorize().catch(() => shutdown('revoked')); },
      stop(state) {
        if (!state) { shutdown('stop-unavailable'); return; }
        if (stopSubscribed) send({ type: 'push', topic: 'stop', seq: state.seq, payload: state });
        for (const item of requests.values()) {
          if (!item.discovery && (state.latched || item.ctx.stopGeneration !== state.stopGeneration)) item.controller.abort(stopError());
        }
      },
      config(seq, state) { if (configSubscribed) send({ type: 'push', topic: 'config', seq, payload: state }); },
      emit(seq, scope, event) {
        if (ownerInfo?.role === 'frontend' && ownsScope(ownerInfo, scope) && scopes.has(scope.browserSession)) {
          send({ type: 'push', topic: 'domain', seq, scope, payload: event });
        }
      },
    };
    if (!accepting) { wire.close('broker-not-ready'); return; }
    idleSince = undefined;
    channels.add(channel);
    liveness = setTimeout(() => shutdown('heartbeat-expired'), heartbeatMs * 3).unref();
    wire.onMessage(receive);
    wire.onClose(reason => shutdown(reason, false));
  }

  try {
    privateDirectory(files.root, identity);
    privateDirectory(files.instance, identity);
    for (const name of readdirSync(files.instance)) {
      if (/^(?:ready\.json|broker-generation\.json|management\.token)\.[a-f0-9-]{36}\.part$/.test(name)) {
        remove(path.join(files.instance, name));
      }
    }
    try { atomicPrivate(files.key, randomBytes(32), true); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    key = readPrivateFile(files.key, identity, 32);
    if (key.length !== 32) throw brokerError('WCU_IPC_UNAVAILABLE');
    let previous = 0;
    try {
      const generation = parseBrokerJson(readPrivateFile(files.generation, identity).toString('utf8'));
      if (generation.v !== 1 || !isGeneration(generation.brokerGeneration)) throw brokerError('WCU_BROKER_GENERATION_CORRUPT');
      previous = generation.brokerGeneration;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    brokerGeneration = previous + 1;
    if (!isGeneration(brokerGeneration)) throw brokerError('WCU_BROKER_GENERATION_CORRUPT');
    jsonFile(files.generation, { v: 1, brokerGeneration });
    const token = randomBytes(32).toString('base64url');
    atomicPrivate(files.token, token);
    managementToken = token;
    runtime = makeRuntime({ ...options, key, paths, direct: false, notify: {
      stop(state) {
        for (const channel of channels) channel.stop(state);
        if (!state) void close().catch(noop);
      },
      config(seq, state) { for (const channel of channels) channel.config(seq, state); },
      domain(scope, event) {
        const seq = ++domainSeq;
        for (const channel of channels) channel.emit(seq, scope, event);
      },
    } });
    ({ stopBus: stop, config } = runtime);
    if (windows) {
      windowsEndpointBridge = listenInheritedEndpoint(bridge, connection, () => { void close().catch(noop); });
      stopEndpoint = () => {
        windowsEndpointBridge.close();
        bridge.input.pause();
        bridge.input.unref?.();
      };
    } else stopEndpoint = await listenUnix(endpoint, connection);
    await runtime.start();
    descriptor = {
      v: 1, instanceId: identity.identityKey, identityKey: identity.identityKey, pid: process.pid, pidNs: owner.pidNs,
      processStarted: owner.processStarted, brokerGeneration, brokerVersion: brokerPackageVersion, endpoint, heartbeatAt: Date.now(),
    };
    jsonFile(files.descriptor, descriptor);
    published = true;
    accepting = true;
    sweep = setInterval(() => {
      for (const channel of channels) channel.checkHttp();
      if (performance.now() - instanceSweepAt >= 5000) {
        instanceSweepAt = performance.now();
        void pruneInstances();
      }
      if (Math.floor(Date.now() / heartbeatMs) !== Math.floor(descriptor.heartbeatAt / heartbeatMs)) {
        const next = { ...descriptor, heartbeatAt: Date.now() };
        try {
          jsonFile(files.descriptor, next);
          descriptor = next;
        } catch (error) {
          if (!['EACCES', 'EBUSY', 'EPERM'].includes(error.code)) void close().catch(noop);
        }
      }
      if (!channels.size && !cleanups.size && !checkingIdle && accepting) {
        checkingIdle = true;
        void runtime.idle().then(idle => {
          if (!idle || channels.size || cleanups.size) { idleSince = undefined; return; }
          idleSince ??= performance.now();
          if (performance.now() - idleSince >= drainMs) return close();
        }).catch(() => { idleSince = undefined; }).finally(() => { checkingIdle = false; });
      }
    }, 1000);
    return { endpoint, brokerGeneration, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function readBootstrap(stream) {
  const chunks = [];
  let length = 0;
  return new Promise((resolve, reject) => {
    const read = chunk => {
      length += chunk.length;
      const lf = chunk.indexOf(10);
      chunks.push(chunk);
      if (length > 1024 * 1024) { reject(brokerError('WCU_IPC_UNAVAILABLE')); stream.destroy(); }
      else if (lf !== -1) {
        stream.pause();
        stream.off('data', read);
        if (lf !== chunk.length - 1) { reject(brokerError('WCU_IPC_UNAVAILABLE')); return; }
        try {
          const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, length - 1));
          resolve(parseBrokerJson(text));
        } catch (error) { reject(error); }
      }
    };
    stream.on('data', read);
    stream.once('end', () => reject(brokerError('WCU_IPC_UNAVAILABLE')));
    stream.once('error', reject);
  });
}

async function launchMain(mode) {
  const windows = mode === '--from-bridge';
  if (windows !== (process.platform === 'win32')) throw brokerError('WCU_IPC_UNAVAILABLE');
  const data = await readBootstrap(process.stdin);
  const identity = windows ? await probeWindowsIdentity() : posixIdentity();
  const controlRoot = process.env.WCU_BROKER_CONTROL_ROOT;
  const cache = process.env.WCU_BROKER_NATIVE_CACHE;
  if (data?.v !== 1 || data.identityKey !== identity.identityKey || !path.isAbsolute(controlRoot ?? '') ||
    !path.isAbsolute(cache ?? '') || !isGeneration(data.revision)) throw brokerError('WCU_IPC_UNAVAILABLE');
  if (windows && (!data.process || data.process.pid !== process.pid || !/^win:[0-9a-f-]{36}$/.test(data.process.pidNs) ||
    !/^\d+$/.test(data.process.processStarted))) throw brokerError('WCU_IPC_UNAVAILABLE');
  const { loadStartup } = await import('./config.mjs');
  const baseEnv = { ...process.env };
  delete baseEnv.WCU_SETTINGS_JSON;
  if (data.sourcePath !== undefined && !path.isAbsolute(data.sourcePath)) throw brokerError('WCU_IPC_UNAVAILABLE');
  const argv = data.sourcePath ? ['--config', data.sourcePath] : [];
  const base = loadStartup({ argv, env: baseEnv, managedPolicy: data.managedPolicy });
  const baseLeaves = configLeaves(base.config);
  const overrides = {};
  for (const [name, value] of configLeaves(data.config)) {
    const sameAsFile = baseLeaves.has(name) && canonicalJson(baseLeaves.get(name)) === canonicalJson(value);
    const explicitlyFrozen = data.startupOverrideKeys?.some?.(key => name === key || name.startsWith(key + '.'));
    if (!sameAsFile || explicitlyFrozen) putConfigLeaf(overrides, name, value);
  }
  // A POSIX child inherits the frontend's scope and settings. Windows uses
  // its own data and process defaults plus the explicitly bound overlays.
  if (data.workMode !== undefined) overrides.workMode = data.workMode;
  const env = baseEnv;
  const paths = { ...resolveDataPaths(env), controlRoot, nativeCacheDir: cache };
  for (const name of ['activityFile', 'stateFile', 'instancesDir', 'hostPortFile']) {
    paths[name] = path.join(controlRoot, path.basename(paths[name]));
  }
  const load = () => loadStartup({ argv, env, managedPolicy: data.managedPolicy, brokerOverrides: overrides });
  const brokerBackgroundFile = windows && !env.WCU_BACKGROUND_FILE
    ? path.join(brokerFiles(paths, identity).instance, 'hidden-desktop.json') : undefined;
  const startup = { ...load(), paths, explicitSharedKeys: data.explicitSharedKeys, brokerBackgroundFile };
  let revision = data.revision;
  let state = { ...defaultSnapshot(startup), revision };
  const configProvider = {
    current: () => state,
    subscribe(listener) {
      const file = startup.source.watchPath;
      watchFile(file, { persistent: false, interval: 300 }, () => {
        try {
          const next = load();
          state = { ...defaultSnapshot(next), revision: ++revision };
          listener(state);
        } catch { /* leave the last valid candidate active */ }
      });
      return () => unwatchFile(file);
    },
  };
  const createDesktopExecutor = async args => {
    const projected = args.startup.toStdioEnv();
    Object.assign(process.env, projected, { WCU_DATA_DIR: paths.dataDir, WCU_HOST_PORT_FILE: paths.hostPortFile });
    if (brokerBackgroundFile) process.env.WCU_BACKGROUND_FILE = brokerBackgroundFile;
    return (await import('./app-runtime.mjs')).createBrokerDesktopExecutor(args);
  };
  // The bridge keeps its listener idle until the generation and StopBus are
  // ready. A single byte-stream is then used for all accepted channels.
  const bridge = windows ? { identityKey: identity.identityKey, process: data.process, input: process.stdin, output: process.stdout } : null;
  const broker = await startBroker({ startup, identity, configProvider, createDesktopExecutor, bridge });
  if (windows) {
    process.stdout.write(encodeBrokerFrame({ type: 'ready' }));
    process.stdin.resume();
    process.stdin.once('end', () => { void broker.close().finally(() => process.exit()); });
  } else process.stdout.write('WCU_BROKER_LAUNCH:claimed\n', () => { process.stdout.destroy(); });
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { void broker.close().finally(() => process.exit()); });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (mode === '--launch-bridge') {
    Promise.resolve().then(() => launchWindowsSupervisor(process.argv[3])).then(
      code => { process.exitCode = code; },
      () => { process.exitCode = 1; },
    );
  } else if (mode === '--from-bridge' || mode === '--from-posix') {
    launchMain(mode).catch(error => {
      if (mode === '--from-posix') process.stdout.write('WCU_BROKER_LAUNCH:' +
        (error.code === 'WCU_BROKER_ALREADY_RUNNING' ? 'running' : 'failed') + '\n');
      else process.stderr.write((error.code ?? 'WCU_BROKER_UNAVAILABLE') + '\n');
      process.exitCode = 1;
    });
  }
}
