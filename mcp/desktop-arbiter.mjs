import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { NativeControlClient, StopLedger, STOPPED } from './stop-ledger.mjs';

const modes = new Set(['read', 'write', 'batch', 'approval']);
const busy = 'COMPUTER_USE_BUSY';
const cancelled = 'COMPUTER_USE_CANCELLED';
const lockTimeout = 'COMPUTER_USE_DESKTOP_LOCK_TIMEOUT';
const cleanupTimeoutMs = 10000;

function desktopTarget(target) {
  if (target === 'current' || target === 'background') return { background: target === 'background' };
  if (target?.desktop === 'current' || target?.desktop === 'background') {
    return { background: target.desktop === 'background', desktopName: target.desktopName };
  }
  throw new TypeError('Desktop target must identify the current or background desktop');
}

function abortError(signal) {
  return /^(?:COMPUTER_USE_STOPPED_BY_USER|BROWSER_TIMEOUT)(?::|$)/.test(signal.reason?.message)
    ? signal.reason : new Error(cancelled);
}

export function inputWaitLimits(env = process.env) {
  const limit = (key, fallback) => {
    const value = env.NODE_ENV === 'test' ? Number(env[key]) : 0;
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  };
  return { heldMs: limit('WCU_TEST_HELD_LIMIT_MS', 10000), fullscreenMs: limit('WCU_TEST_FULLSCREEN_LIMIT_MS', 20000) };
}

function normalizeNativeError(error) {
  if (error.message.startsWith('COMPUTER_USE_BACKEND_TIMEOUT')) error.backendTimeout = true;
  return error.message === 'COMPUTER_USE_STOPPED_BY_USER' ? new Error(STOPPED) : error;
}

export class DesktopArbiter {
  constructor(options = {}) {
    this.native = new NativeControlClient('desktop', options);
    this.stop = options.stopLedger ?? new StopLedger(options);
    this.ownsStop = !options.stopLedger;
    this.contentionMode = options.desktopContentionMode ?? 'smart_queue';
    this.maxWaiters = options.desktopMaxWaiters ?? 8;
    this.queueTimeoutMs = options.desktopQueueTimeoutMs ?? 15000;
    this.waitLimits = inputWaitLimits(options.env);
    this.progress = new Map();
    this.native.on('notification', message => {
      if (message.kind === 'waiting') this.progress.get(message.ticket)?.();
    });
  }

  async queryBusy() { return (await this.native.send('busy')).result; }
  async recoverBeforeReady() {
    const until = performance.now() + 3000;
    do {
      try {
        if ((await this.native.send('recover_before_ready', {}, Math.max(1, until - performance.now()))).result) return;
      } catch (error) {
        if (!/^COMPUTER_USE_CLIPBOARD_CLEANUP_PENDING\b/.test(error.message)) throw error;
      }
      const remaining = until - performance.now();
      if (remaining > 0) await delay(Math.min(remaining, 50));
    } while (performance.now() < until);
    throw new Error('WCU_BROKER_RECOVERY_PENDING');
  }
  generation() { return this.native.child ? this.workerGeneration : undefined; }
  subscribeActivity(listener) {
    const onMessage = message => { if (message.kind === 'lease') listener(message); };
    this.native.on('notification', onMessage);
    return () => this.native.off('notification', onMessage);
  }
  async pendingConsent() { return (await this.native.send('consent_status')).result; }
  async clearPendingConsent(ticket, attempt, { closed = false, connected = false } = {}) {
    return (await this.native.send('clear_consent', { ticket, attempt, closed, connected })).result;
  }

  async runDesktopApprovalSlot(context, startHelper) {
    const attempt = context.attemptId;
    while (Date.now() < context.deadline) {
      let helper, lease;
      try {
        await this.runTransaction('current', 'approval', context, async transaction => {
          helper = startHelper();
          helper.promise.catch(() => {});
          const identity = await helper.identity;
          transaction.signal.throwIfAborted();
          lease = transaction;
          await transaction.protectConsent(attempt, identity, { holdsInput: true });
          transaction.signal.throwIfAborted();
          const shown = await helper.show(transaction.legacyInputMutex);
          if (shown !== false) await transaction.markConsentWaiting(attempt);
        });
        const reply = await helper.promise;
        if (reply.decision !== 'busy') return reply;
      } finally {
        helper?.kill();
        await helper?.closed;
        await lease?.clearConsent(attempt, { closed: true });
      }
      await delay(Math.min(100, Math.max(0, context.deadline - Date.now())), undefined, { signal: context.signal });
    }
    return { decision: 'timeout' };
  }

  async runBrowserConsent(context, { pid, app, trigger }) {
    const attempt = randomBytes(16).toString('hex');
    const controller = new AbortController();
    const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
    const interrupted = Promise.withResolvers();
    const abort = () => interrupted.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    interrupted.promise.catch(() => {});
    const timer = setTimeout(() => controller.abort(new Error('BROWSER_TIMEOUT: timed out awaiting browser consent')),
      Math.max(0, context.deadline - Date.now()));
    let lease, pending, connected = false;
    const unsubscribe = this.stop.subscribe((state, error) => {
      if (lease && (error || state?.latched || state?.stopGeneration !== lease.stopGeneration)) {
        controller.abort(error ?? new Error(STOPPED));
      }
    });
    try {
      await this.runTransaction('current', 'approval', { ...context, signal }, async transaction => {
        lease = transaction;
        await transaction.protectBrowserConsent(attempt, pid, app);
        transaction.signal.throwIfAborted();
        const dispatched = Promise.withResolvers();
        pending = trigger(dispatched.resolve, signal);
        pending.catch(() => {});
        await Promise.race([dispatched.promise, pending]);
        transaction.signal.throwIfAborted();
        await transaction.markConsentWaiting(attempt);
      });
      const result = await Promise.race([pending, interrupted.promise]);
      connected = true;
      return result;
    } finally {
      clearTimeout(timer);
      unsubscribe();
      if (!connected) controller.abort(new Error(cancelled));
      signal.removeEventListener('abort', abort);
      if (lease) {
        try {
          const { result: { cleanupUntil } } = await lease.markConsentClosing(attempt);
          if (!connected) {
            // Chromium can keep its modal widget briefly after the socket closes.
            for (;;) {
              const consent = await this.pendingConsent();
              if (consent?.ticket !== lease.ticket || consent.attempt !== attempt || Date.now() >= cleanupUntil) break;
              await delay(Math.min(125, cleanupUntil - Date.now()));
            }
          }
        } catch {
          // Another coordinator can complete the persisted cleanup after disconnection.
        }
      }
    }
  }

  inputState() {
    return this.inputProbe ??= this.native.send('probe_input', {}, 6000).then(reply => reply.result)
      .finally(() => { this.inputProbe = undefined; });
  }

  async waitForSafeMoment({ signal, targetWindow, composing = () => false, deadline = Infinity, started = Date.now() } = {}) {
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      if (Date.now() >= deadline) throw new Error(lockTimeout);
      const state = await this.inputState();
      const fullScreen = state.fullscreen === true && state.foreground !== Number(targetWindow);
      const held = state.held === true;
      const ime = !held && !fullScreen && await composing() === true;
      const elapsed = Date.now() - started;
      if (!held && !fullScreen && (!ime || elapsed >= 5000)) return elapsed;
      if (held && elapsed >= this.waitLimits.heldMs) throw new Error('WCU_USER_INPUT_HELD: The user is holding input and no input was sent.');
      if (fullScreen && elapsed >= this.waitLimits.fullscreenMs) throw new Error('WCU_USER_FULLSCREEN: The user is presenting and no input was sent.');
      await delay(Math.min(fullScreen ? 500 : 60, Math.max(1, deadline - Date.now())), undefined, { signal })
        .catch(error => { throw signal?.aborted ? abortError(signal) : error; });
    }
  }

  async runTransaction(target, mode, context = {}, execute) {
    const desktop = desktopTarget(target);
    if (!modes.has(mode) || typeof execute !== 'function') throw new TypeError('Invalid desktop transaction');
    const controller = new AbortController();
    const { signal } = controller;
    const parentSignal = context.signal;
    const abort = () => controller.abort(abortError(parentSignal));
    if (parentSignal?.aborted) abort();
    parentSignal?.addEventListener('abort', abort, { once: true });

    const ticket = randomBytes(16).toString('hex');
    const budget = context.desktopQueueTimeoutMs ?? this.queueTimeoutMs;
    const deadline = Math.trunc(context.deadline ?? Date.now() + (context.timeoutMs ?? 30000) + budget);
    const immediate = mode !== 'approval' && (context.immediate === true || budget === 0 ||
      (context.desktopContentionMode ?? this.contentionMode) === 'fail_fast');
    const queueUntil = immediate || mode === 'approval' ? deadline : Math.min(deadline, Date.now() + budget);
    let generation, acquired = false, submitted = false, bodyError, parked = false, deadlineTimer;
    let rejectAborted;
    const interrupted = new Promise((_, reject) => { rejectAborted = reject; });
    // Allow aborts during startup before the callback race is installed.
    interrupted.catch(() => {});
    const nativeCancel = () => {
      rejectAborted(signal.reason);
      if (submitted) void this.native.send('cancel', { ticket }).catch(() => {});
    };
    signal.addEventListener('abort', nativeCancel, { once: true });
    const unsubscribe = this.stop.subscribe((state, error) => {
      if (generation === undefined) return;
      if (error) controller.abort(error);
      else if (state?.latched || state?.stopGeneration !== generation) controller.abort(new Error(STOPPED));
    });
    this.progress.set(ticket, () => {
      Promise.resolve().then(() => context.notifyProgress?.({ status: 'waiting', stage: 'desktop' })).catch(() => {});
    });
    try {
      signal.throwIfAborted();
      if (!Number.isSafeInteger(deadline) || !Number.isSafeInteger(queueUntil)) throw new RangeError('Invalid desktop deadline');
      const state = context.discovery ? await this.stop.read() : await this.stop.admit(context.connectionId ?? ticket);
      if (state.latched) throw new Error(STOPPED);
      generation = state.stopGeneration;
      if (context.stopGeneration !== undefined && context.stopGeneration !== generation) throw new Error(STOPPED);
      const native = await this.native.start();
      signal.throwIfAborted();
      if (Date.now() >= queueUntil) throw new Error(lockTimeout);
      submitted = true;
      const acquire = async (resume = false) => {
        const limit = resume ? Math.min(deadline, Date.now() + budget) : queueUntil;
        const { result } = await this.native.send('acquire', {
          ticket, mode, deadline, queueUntil: limit, immediate, stopGeneration: generation, resume,
          maxWaiters: this.maxWaiters,
        }, Math.max(1000, limit - Date.now() + 2000));
        return result;
      };
      let lease = await acquire();
      acquired = true;
      deadlineTimer = setTimeout(() => controller.abort(new Error(lockTimeout)), Math.max(1, deadline - Date.now()));
      signal.throwIfAborted();

      let writeGeneration = lease.writeGeneration;
      let workerIdentity;
      const dispatch = async (action, args = {}, options = {}) => {
        signal.throwIfAborted();
        const desk = options.target ? desktopTarget(options.target) : desktop;
        const remaining = Math.min(deadline - Date.now(), options.timeoutMs ?? Infinity);
        if (remaining <= 0) throw new Error(lockTimeout);
        const { result } = await this.native.send('dispatch', {
          ...desk, action, args, ticket, deadline: Date.now() + remaining,
          write: options.write === true, input: options.input === true,
        }, remaining + 2500).catch(error => { throw normalizeNativeError(error); });
        writeGeneration = result.writeGeneration;
        workerIdentity = Object.freeze(result.worker);
        if (desk.background === false) this.workerGeneration = `${this.native.child?.pid}:${result.worker.pid}:${result.worker.started}`;
        if (!result.value.ok) throw normalizeNativeError(new Error(result.value.error || 'COMPUTER_USE_BACKEND_FAILED'));
        return result.value;
      };
      const validate = async revalidate => {
        if (typeof revalidate !== 'function') throw new Error(`${busy}: Observe the desktop again before sending input`);
        // Protect a delayed main-desktop observation from legacy input on
        // the same worker thread that can dispatch its later write.
        await dispatch('', {}, { input: mode !== 'read' });
        const valid = await Promise.race([revalidate(transaction), interrupted]);
        if (valid !== true) throw new Error(`${busy}: Observe the desktop again before sending input`);
        await this.native.send('validate', { ticket });
      };
      const transaction = Object.freeze({
        signal, ticket, mode,
        stopGeneration: generation,
        legacyInputMutex: native.legacyInputMutex,
        get cancelEvent() { return lease.cancelEvent; },
        get generation() { return lease.generation; },
        get owner() { return Object.freeze(lease.owner); },
        get observedWriteGeneration() { return lease.observedWriteGeneration; },
        get writeGeneration() { return writeGeneration; },
        get workerIdentity() { return workerIdentity; },
        dispatch,
        checkStop: () => this.stop.check(generation),
        protectConsent: (attempt, targetIdentity, { holdsInput } = {}) => this.native.send('protect', { ticket, attempt, target: targetIdentity, holdsInput }),
        markConsentWaiting: attempt => this.native.send('consent_waiting', { ticket, attempt }),
        protectBrowserConsent: (attempt, browserPid, browserApp) => this.native.send('protect', { ticket, attempt, browserPid, browserApp }),
        markConsentClosing: attempt => this.native.send('consent_closing', { ticket, attempt }),
        clearConsent: (attempt, options) => this.clearPendingConsent(ticket, attempt, options),
        withBatchBarrier: async (waitForUser, revalidate) => {
          signal.throwIfAborted();
          if (mode !== 'batch' || parked) throw new Error(busy);
          await this.native.send('suspend_batch', { ticket }, cleanupTimeoutMs);
          acquired = false;
          parked = true;
          const result = await Promise.race([waitForUser(signal), interrupted]);
          signal.throwIfAborted();
          lease = await acquire(true);
          acquired = true;
          parked = false;
          writeGeneration = lease.writeGeneration;
          workerIdentity = undefined;
          await validate(revalidate);
          return result;
        },
      });
      if (lease.needsValidation || context.requireRevalidation) {
        await validate(context.revalidate);
      }
      await this.stop.check(generation);
      signal.throwIfAborted();
      return await Promise.race([execute(transaction), interrupted]);
    } catch (error) {
      bodyError = signal.aborted ? signal.reason : normalizeNativeError(error);
      throw bodyError;
    } finally {
      clearTimeout(deadlineTimer);
      this.progress.delete(ticket);
      unsubscribe();
      parentSignal?.removeEventListener('abort', abort);
      signal.removeEventListener('abort', nativeCancel);
      if (acquired) {
        try {
          await this.native.send('release', { ticket }, cleanupTimeoutMs);
        } catch (error) {
          if (!bodyError) throw normalizeNativeError(error);
        }
      } else if (submitted) {
        // A timed-out request might have reached native admission already.
        await this.native.send('cancel', { ticket }).catch(() => {});
      }
    }
  }

  async close() {
    await Promise.all([this.native.close(), ...(this.ownsStop ? [this.stop.close()] : [])]);
  }
}

export function createDesktopArbiter(options) { return new DesktopArbiter(options); }
