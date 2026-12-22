export function browserError(code, detail) {
  return Object.assign(new Error(`${code}: ${detail}`), { code });
}

export function browserStopError() {
  return browserError('COMPUTER_USE_STOPPED_BY_USER', 'Stopped by the user. Do not retry in this turn.');
}

export function checkBrowserRequest(context = {}) {
  if (context.signal?.aborted || context.cancelled) {
    // A user stop applies to the whole turn. Keep it distinguishable from
    // cancelling a single request without copying arbitrary abort reasons.
    const reason = context.signal?.reason;
    if (reason?.code === 'COMPUTER_USE_STOPPED_BY_USER') throw browserStopError();
    throw browserError('COMPUTER_USE_CANCELLED', 'browser call was cancelled');
  }
  if (Date.now() >= (context.deadlineAt ?? Infinity)) {
    throw browserError('BROWSER_TIMEOUT', 'browser call reached its deadline');
  }
}

// Cancellation belongs to the waiter. It must never release a running ticket.
export function waitForBrowser(pending, context = {}) {
  const { signal, deadlineAt = Infinity } = context;
  if (!signal && !Number.isFinite(deadlineAt) && !('cancelled' in context)) return pending;
  return new Promise((resolve, reject) => {
    const finish = (complete, value) => {
      clearTimeout(timer);
      clearInterval(poll);
      signal?.removeEventListener('abort', recheck);
      complete(value);
    };
    const recheck = () => {
      try { checkBrowserRequest(context); }
      catch (error) { finish(reject, error); }
    };
    const scheduleDeadline = () => setTimeout(onDeadline, Math.max(0, Math.min(2147483647, deadlineAt - Date.now())));
    const onDeadline = () => {
      if (Date.now() < deadlineAt) timer = scheduleDeadline();
      else recheck();
    };
    let timer = Number.isFinite(deadlineAt) ? scheduleDeadline() : undefined;
    const poll = 'cancelled' in context && !signal ? setInterval(recheck, 50) : undefined;
    signal?.addEventListener('abort', recheck, { once: true });
    // The transport may already be running. Observe its eventual rejection
    // before checking whether cancellation or a deadline already won.
    Promise.resolve(pending).then(value => finish(resolve, value), error => finish(reject, error));
    recheck();
  });
}

// An event, cancellation or deadline should also retire the losing timer and listener.
export async function waitForBrowserEvent(ms, context, subscribe) {
  checkBrowserRequest(context);
  const { promise, resolve } = Promise.withResolvers();
  const unsubscribe = subscribe?.(resolve);
  const timer = setTimeout(resolve, ms);
  try { await waitForBrowser(promise, context); }
  finally {
    clearTimeout(timer);
    unsubscribe?.();
  }
}

// A condition timeout is a normal observation result. A shorter caller deadline
// and cancellation remain errors. A zero timeout still permits one immediate sample.
export async function pollBrowserCondition({ timeoutMs = 5000, intervalMs = 250 }, context, sample, subscribe) {
  const end = Date.now() + timeoutMs;
  const limited = timeoutMs > 0 && end < (context?.deadlineAt ?? Infinity) ? {
    ...context, deadlineAt: end, get cancelled() { return context?.cancelled; },
  } : context;
  for (;;) {
    checkBrowserRequest(context);
    let result;
    try { result = await sample(limited); }
    catch (error) {
      checkBrowserRequest(context);
      if (Date.now() >= end && (error?.code === 'BROWSER_TIMEOUT' || error?.message?.startsWith('BROWSER_TIMEOUT:'))) return;
      throw error;
    }
    checkBrowserRequest(context);
    const remaining = end - Date.now();
    // A late positive response cannot verify a condition within the budget.
    if (result && (timeoutMs === 0 || remaining > 0)) return result;
    if (remaining <= 0) return;
    await waitForBrowserEvent(Math.min(remaining, Math.max(10, intervalMs)), context, subscribe);
    if (Date.now() >= end) {
      checkBrowserRequest(context);
      return;
    }
  }
}

// Keep large trees and forms from enqueueing one protocol call per node at
// once. Completion order must not change page order or element ids.
export async function mapBrowserReads(items, limit, context, read) {
  const results = new Array(items.length);
  let cursor = 0, failed = false;
  async function worker() {
    try {
      while (!failed && cursor < items.length) {
        checkBrowserRequest(context);
        const index = cursor++;
        results[index] = await read(items[index], index);
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  checkBrowserRequest(context);
  return results;
}

// One coordinator per physical browser generation. Reserved batches deny
// newcomers while accepted reads drain. A desktop transaction only try-locks.
export class BrowserTargetQueue {
  #targets = new Map();

  #notify(state, available) {
    for (const resolve of state.observers) resolve(available);
    state.observers.clear();
  }

  async acquire(key, { mode = 'write', immediate = false, context } = {}) {
    checkBrowserRequest(context);
    let state = this.#targets.get(key);
    if (!state) this.#targets.set(key, state = { queue: [], observers: new Set() });
    const { queue } = state;
    const batch = mode === 'batch';
    if (queue.some(ticket => ticket.mode === 'batch' || (batch && ticket.mode === 'write')) ||
        (immediate && queue.length)) {
      throw browserError('COMPUTER_USE_BUSY', 'the browser tab is busy');
    }
    let start;
    const ready = new Promise(resolve => { start = resolve; });
    const ticket = { mode, start };
    queue.push(ticket);
    if (batch) this.#notify(state, false);
    if (queue.length === 1) start();
    const release = () => {
      const index = queue.indexOf(ticket);
      if (index < 0) return;
      queue.splice(index, 1);
      if (index === 0) queue[0]?.start();
      if (!queue.length) {
        this.#targets.delete(key);
        this.#notify(state, true);
      }
    };
    try {
      await waitForBrowser(ready, context);
      checkBrowserRequest(context);
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  hasBlockingWrite(key) {
    const queue = this.#targets.get(key)?.queue;
    return Boolean(queue?.some(ticket => ticket.mode === 'batch' || ticket.mode === 'write'));
  }

  async available(key, context) {
    // Desktop callers only observe the queue before trying an immediate lock.
    // Enqueuing a read here lets simultaneous observers keep each other busy.
    while (true) {
      checkBrowserRequest(context);
      const state = this.#targets.get(key);
      if (!state) return;
      if (state.queue.some(ticket => ticket.mode === 'batch')) break;
      const { promise, resolve } = Promise.withResolvers();
      state.observers.add(resolve);
      try {
        if (!await waitForBrowser(promise, context)) break;
      } finally {
        state.observers.delete(resolve);
      }
    }
    throw browserError('COMPUTER_USE_BUSY', 'the browser tab is busy');
  }

  async run(key, options, execute) {
    const release = await this.acquire(key, options);
    try { return await execute(); }
    finally { release(); }
  }
}

class BrowserSlots {
  active = 0;
  waiting = [];

  async run(limit, context, execute) {
    const release = await this.acquire(limit, context);
    try { return await execute(); }
    finally { release(); }
  }

  async acquire(limit, context) {
    checkBrowserRequest(context);
    let granted = false;
    let grant;
    const ready = new Promise(resolve => {
      grant = () => {
        granted = true;
        this.active++;
        resolve();
      };
    });
    const waiter = { grant, limit };
    this.waiting.push(waiter);
    this.drain();
    const release = () => {
      if (granted) {
        granted = false;
        this.active--;
      }
      const index = this.waiting.indexOf(waiter);
      if (index >= 0) this.waiting.splice(index, 1);
      this.drain();
    };
    let doneWaiting;
    if (!granted) {
      try { doneWaiting = context?.onBrowserResourceWait?.(); } catch { /* Presentation is optional. */ }
    }
    try {
      await waitForBrowser(ready, context);
      checkBrowserRequest(context);
      return release;
    } catch (error) {
      release();
      throw error;
    } finally {
      try { doneWaiting?.(); } catch { /* Never leak a granted slot on a display failure. */ }
    }
  }

  drain() {
    while (this.waiting.length && this.active < this.waiting[0].limit) {
      this.waiting.shift().grant();
    }
  }
}

export class BrowserScreenshotSlots extends BrowserSlots {}

// Bound contention independently of the caller's deadline. Only admission
// waits here. No browser command has been dispatched or needs to be retried.
export class BrowserCallSlots extends BrowserSlots {
  async acquire(limit, context = {}) {
    const deadlineAt = Math.min(context.deadlineAt ?? Infinity, Date.now() + 2000);
    try {
      return await super.acquire(limit, { ...context, deadlineAt });
    } catch (error) {
      if (error.code !== 'BROWSER_TIMEOUT') throw error;
      checkBrowserRequest(context);
      throw browserError('BROWSER_BUSY', 'the browser call limit was reached after waiting for capacity');
    }
  }
}
