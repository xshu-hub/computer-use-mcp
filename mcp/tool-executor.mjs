import { setTimeout as delay } from 'node:timers/promises';
import { ELEMENT_ID } from './catalog.mjs';
import { projectToolList } from './schema-compat.mjs';
import { STOPPED } from './takeover.mjs';

export function toolError(error) {
  const message = error?.message ?? String(error);
  return { isError: true, content: [{ type: 'text', text: message === 'COMPUTER_USE_STOPPED_BY_USER' ? STOPPED : message }] };
}

export function createToolExecutor({ listTools, callTool, listResources, readResource, listPrompts, getPrompt,
  onStart, onEnd, recordCall, schemaCompat }) {
  return {
    listTools: context => projectToolList(listTools(context), schemaCompat),
    listResources,
    readResource,
    listPrompts,
    getPrompt,
    async callTool(context, name, args) {
      let result, error;
      const cancel = () => context.cancel(new Error('COMPUTER_USE_CANCELLED'));
      context.signal?.addEventListener('abort', cancel, { once: true });
      try {
        onStart(context);
        if (context.signal?.aborted) { cancel(); context.signal.throwIfAborted(); }
        await context.notifyProgress(0);
        result = await callTool(name, args, context);
        if (context.cancelled && !context.batchResult) {
          throw new Error(context.takeoverError || 'COMPUTER_USE_CANCELLED_AFTER_CURRENT_ACTION');
        }
        if (!context.inputRequired) await context.notifyProgress(1, { total: 1 });
        return result;
      } catch (failure) {
        error = failure;
        return toolError(context.takeoverError || failure);
      } finally {
        context.signal?.removeEventListener('abort', cancel);
        onEnd(context);
        if (!context.inputRequired) await recordCall(context, { name, args, result, error });
      }
    },
  };
}

// I0 compatibility scheduler. Integrated adapters replace this with W2's
// cross-process arbiter and W3's verified physical browser target queues.
export function createLocalTargetQueue({ rejectParallelWrites = false } = {}) {
  const targets = new Map();
  return {
    isBusy: target => targets.has(target),
    async run(target, mode, context, execute) {
      context.signal?.throwIfAborted();
      const entries = targets.get(target) ?? [];
      const refuseWriter = mode === 'batch' || (rejectParallelWrites && mode === 'write');
      if (entries.some(entry => entry.mode === 'batch' || (refuseWriter && entry.mode === 'write'))) {
        throw new Error('COMPUTER_USE_BUSY: the target has an active or queued exclusive operation.');
      }
      let release;
      const entry = { mode, done: new Promise(resolve => { release = resolve; }) };
      const predecessor = entries.at(-1);
      entries.push(entry);
      targets.set(target, entries);
      try {
        if (predecessor) await waitForTurn(predecessor.done, context.signal);
        context.signal?.throwIfAborted();
        if (context.cancelled) throw new Error(context.takeoverError || 'COMPUTER_USE_CANCELLED');
        return await execute({});
      } finally {
        entries.splice(entries.indexOf(entry), 1);
        // A cancelled waiter cannot let its successor overtake the holder.
        if (predecessor) void predecessor.done.then(release);
        else release();
        if (!entries.length) targets.delete(target);
      }
    },
  };
}

async function waitForTurn(ready, signal) {
  if (!signal) return ready;
  let abort;
  try {
    await Promise.race([ready, new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}

export function browserTargetKey(args) {
  if (typeof args.browserTab === 'string') return args.browserTab;
  if (typeof args.elementId === 'string') return ELEMENT_ID.exec(args.elementId)?.[1];
}

export async function waitForDuration(milliseconds, context, includeElapsed) {
  const start = Date.now();
  const remaining = Math.max(0, (context.deadlineMs ?? Infinity) - start);
  await delay(Math.min(milliseconds, remaining), undefined, { signal: context.signal });
  if (milliseconds > remaining) throw new Error('COMPUTER_USE_TIMEOUT: batch wall-clock budget expired during wait.');
  return { ok: true, action: 'wait', milliseconds, ...(includeElapsed ? { elapsedMs: Date.now() - start } : {}) };
}
