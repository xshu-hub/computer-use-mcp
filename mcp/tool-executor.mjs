import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { ELEMENT_ID, INPUT_ACTIONS } from './catalog.mjs';
import { projectToolList } from './schema-compat.mjs';
import { STOPPED } from './takeover.mjs';

// This describes the effect of one call, never the entire user task. A
// successful dispatch alone cannot establish the state of the destination.
export function actionStatus(data, failed = false) {
  if (data?.stopReason === 'unconfirmed') return 'uncertain';
  if (failed || data?.ok === false) return 'failed';
  if (data?.conclusive === false) return 'uncertain';
  if (data?.timedOut || data?.verification === 'timeout') return 'failed';
  if (data?.action === 'batch' && data.steps?.length) {
    if (data.steps.some(step => step.actionStatus === 'uncertain')) return 'uncertain';
    if (data.steps.every(step => step.actionStatus === 'verified')) return 'verified';
  }
  if (data?.verification === 'unconfirmed' || data?.verified === false ||
      data?.dialog || data?.stillLoading || data?.closed === false || data?.activated === false ||
      data?.unconfirmedEnterCount || data?.tabClosed === true) return 'uncertain';
  if (data?.verification === 'observed' || data?.verified === true) return 'verified';
  return 'executed';
}

function describeOutcome(action, result) {
  const failed = result?.isError === true;
  if (!failed && !INPUT_ACTIONS.has(action) && !['launch_app', 'wait_for', 'batch'].includes(action)) return result;
  const first = result?.content?.[0];
  let data;
  if (first?.type === 'text' && typeof first.text === 'string' && first.text.startsWith('{')) {
    try { data = JSON.parse(first.text); } catch { /* preserve plain-text errors */ }
  }
  if (!failed && (!data || (action === 'batch' && data.action !== 'batch'))) return result;
  const status = actionStatus(data, failed);
  if (data) {
    data.actionStatus = status;
    if ((status === 'executed' || status === 'uncertain') && !data.verificationNote) {
      data.verificationNote = 'Read the target again to confirm the effect. Do not repeat a submission to check it.';
    }
    first.text = JSON.stringify(data);
  }
  result._meta = { ...result._meta, 'computer-use-mcp/actionStatus': status };
  return result;
}

function runDomainMeta(context) {
  if (!context.runDomainRun || !context.runDomainMeta) return undefined;
  const ids = context.runDomainRun.currentIds?.(context.runDomainStep?.stepId) ?? {};
  return {
    'computer-use-mcp/runId': context.runDomainRun.runId,
    ...(context.runDomainStep?.stepId ? { 'computer-use-mcp/stepId': context.runDomainStep.stepId } : {}),
    ...(ids.observationId ? { 'computer-use-mcp/observationId': ids.observationId } : {}),
    ...(ids.contextId ? { 'computer-use-mcp/contextId': ids.contextId } : {}),
    ...(ids.effectId ? { 'computer-use-mcp/effectId': ids.effectId } : {}),
  };
}

export function toolError(error) {
  let message = error?.message ?? String(error);
  if (/^BROWSER_ELEMENT_STALE\b/.test(message) && !message.includes('Discard stale IDs')) {
    message += ' Discard stale IDs. Stop this sequence and read the same tab again before another action.';
  }
  if (/OCR language .* is not installed/i.test(message) && !message.includes('Omit language')) {
    message += ' Omit language to use the Windows default. This OCR call did not verify the result.';
  }
  return { isError: true, _meta: { 'computer-use-mcp/actionStatus': 'failed' },
    content: [{ type: 'text', text: message === 'COMPUTER_USE_STOPPED_BY_USER' ? STOPPED : message }] };
}

// Compare only images actually returned to this client, after broker routing.
// Store bounded fingerprints, never page content. A repeat does not renew its TTL.
function compactPreview(history, context, name, args, result) {
  if (context.internalCall || result?.isError || !['click', 'scroll', 'set_value'].includes(name) ||
      !context.connectionId || args?.includeScreenshot !== undefined) return;
  const image = result?.content?.find(item => item.type === 'image');
  if (!image?.data || result.content[0]?.type !== 'text') return;
  let meta;
  try { meta = JSON.parse(result.content[0].text); } catch { return; }
  if (meta?.channel !== 'browser' || !meta.screenshot || meta.stillLoading) return;
  const tab = meta.opened?.id ?? meta.tab?.id ?? browserTargetKey(args);
  if (!tab) return;
  const scope = JSON.stringify([context.connectionId, context.principal, context.browserSession, context.turnId, tab]);
  const now = Date.now();
  const key = createHash('sha256').update(`${image.mimeType}/${meta.screenshot.cssScale}/`).update(image.data).digest('hex');
  const recent = (history.get(scope) ?? []).filter(item => now - item.at < 120000);
  const previous = recent.find(item => item.key === key);
  if (previous && !meta.opened) {
    result.content = result.content.filter(item => item !== image);
    delete meta.screenshot;
    meta.viewportRepeat = { ageMs: now - previous.at, hint: 'Identical preview omitted. Use snapshot for a fresh image.' };
    result.content[0].text = JSON.stringify(meta);
    return;
  }
  history.delete(scope);
  history.set(scope, [{ key, at: now }, ...recent.slice(0, 7)]);
  if (history.size > 128) history.delete(history.keys().next().value);
}

export function createToolExecutor({ listTools, callTool, listResources, readResource, listPrompts, getPrompt,
  onStart, onEnd, recordCall, schemaCompat }) {
  const previews = new Map();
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
        context.toolName = name;
        onStart(context);
        if (context.signal?.aborted) { cancel(); context.signal.throwIfAborted(); }
        await context.notifyProgress(0);
        result = await callTool(name, args, context);
        if (context.cancelled && !context.batchResult) {
          throw new Error(context.takeoverError || 'COMPUTER_USE_CANCELLED_AFTER_CURRENT_ACTION');
        }
        if (!context.inputRequired) await context.notifyProgress(1, { total: 1 });
        compactPreview(previews, context, name, args, result);
        const described = describeOutcome(name, result);
        if (context.runDomainRun && context.runDomainMeta) {
          described._meta = {
            ...described._meta,
            ...runDomainMeta(context),
          };
        }
        return described;
      } catch (failure) {
        error = failure;
        const failed = toolError(context.takeoverError || failure);
        if (context.runDomainRun && context.runDomainMeta) {
          failed._meta = {
            ...failed._meta,
            ...runDomainMeta(context),
          };
        }
        return failed;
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
