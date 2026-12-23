import { randomUUID } from 'node:crypto';
import { browserError, checkBrowserRequest, waitForBrowserEvent } from './browser-target-queue.mjs';

const UNRESOLVED_EFFECT_KEYS = Object.freeze([
  'verification',
  'conclusive',
  'verified',
  'stillLoading',
  'closed',
  'activated',
  'tabClosed',
  'stopReason',
  'steps',
]);

/**
 * Decide whether an uncertain browser effect needs a human decision.
 * A normal browser result with no unresolved marker is sufficient evidence to
 * keep the agent moving. Explicitly unresolved results remain protected.
 */
export function requiresAssistForBrowserEffect({ effectState, outcome } = {}) {
  if (String(effectState ?? '').toLowerCase() !== 'unknown') return false;
  if (!outcome || typeof outcome !== 'object') return true;
  if (outcome.dialog) return true;
  if (outcome.conclusive === false || outcome.verified === false) return true;
  if (outcome.stillLoading === true || outcome.closed === false || outcome.activated === false || outcome.tabClosed === true) return true;
  if (['unconfirmed', 'timeout', 'unknown', 'uncertain'].includes(outcome.verification) ||
      ['unconfirmed', 'timeout', 'unknown'].includes(outcome.stopReason) || outcome.actionStatus === 'uncertain') return true;
  if (Array.isArray(outcome.steps) && outcome.steps.some(step => requiresAssistForBrowserEffect({ effectState, outcome: step }))) return true;
  return false;
}

export function autonomyDecision({ effectState, outcome, hasExternalBlocker = false } = {}) {
  if (hasExternalBlocker) return { continue: false, reason: 'external_information_required' };
  if (requiresAssistForBrowserEffect({ effectState, outcome })) {
    return { continue: false, reason: 'effect_not_reconciled', assist: true };
  }
  return { continue: true, reason: 'sufficient_observation' };
}

export { UNRESOLVED_EFFECT_KEYS };

// A reference identifies the observed document, never a permission or a
// guarantee about the current DOM. Element and frame checks still run live.
const observations = new WeakMap();
const versionOf = tab => JSON.stringify([tab.document, tab.documentVersion, tab.navSeq, tab.url, tab.browser?.connectionGeneration]);
const ready = tab => !tab.navigatingTo && (!tab.loading || tab.domReady);

// Compare actual page text, not the URL, attributes, field contents or the
// click target's own label. A text match alone cannot prove a transaction.
export function hasReceiptText(outline, query) {
  const normalize = s => s.trim().replace(/\s+/g, ' ').toLowerCase();
  const wanted = normalize(query);
  if (outline.rows) {
    if (outline.rows.some(row => /^(?:text|heading|status|alert|cell)$/.test(row.role) && normalize(row.name ?? '').includes(wanted))) return true;
    return outline.truncated ? undefined : false;
  }
  return (outline.allLines ?? outline.lines).some(line => {
    const text = line.plain ?? /^(?:heading|status|alert|cell) "(.*)"/.exec(line.text)?.[1];
    return text !== undefined && normalize(text).includes(wanted);
  });
}

// Read under the original tab lease. Only the read is retried, never the click.
export async function checkClickText(tab, request, query, before, initial, read) {
  const end = Math.min(Date.now() + 1200, (request?.deadlineAt ?? Infinity) - 250);
  let outline = initial;
  for (const pause of [0, 100, 200, 350, 450]) {
    checkBrowserRequest(request);
    if (pause) {
      if (Date.now() + pause >= end) break;
      await waitForBrowserEvent(pause, request);
      if (!ready(tab) || tab.closed || tab.crashed || tab.dialog) break;
      const limited = { ...request, deadlineAt: end, get cancelled() { return request?.cancelled; } };
      try { outline = await read(limited); }
      catch (error) {
        checkBrowserRequest(request);
        if (error?.code !== 'BROWSER_TIMEOUT' && !error?.message?.startsWith('BROWSER_TIMEOUT:')) throw error;
        break;
      }
    }
    if (!outline || tab.dialog || tab.closed || !ready(tab)) break;
    if (hasReceiptText(outline, query)) {
      return { outline, status: before === false ? 'appeared' : before ? 'already_present' : 'inconclusive' };
    }
  }
  return { outline, status: 'not_observed' };
}

export function clickGuidance(status) {
  if (status === 'appeared') return 'Expected text appeared. Verify it belongs to this action.';
  if (status === 'already_present') return 'Expected text was present before the click. Check for a new result.';
  return 'No new confirmation observed. Check the current state before repeating the click.';
}

// Optional feedback is part of the same target lease as the action. Never
// report a successful write as failed just because its preview was unavailable.
export async function withViewport(tab, result, args, request, capture) {
  const meta = result.meta;
  const automatic = meta.action === 'click' && (args.x !== undefined ||
    meta.pageChange === 'full' || meta.pageChange === 'unchanged' || meta.backend === 'bidi');
  if (!(args.includeScreenshot ?? automatic) || request?.batchSuppressObservation ||
      !meta.ok || meta.dialog || meta.fileChooser || meta.stillLoading || tab.dialog ||
      !ready(tab) || tab.closed || tab.crashed) return result;
  checkBrowserRequest(request);
  if ((request?.deadlineAt ?? Infinity) - Date.now() < 1000) {
    meta.captureError = 'Low time budget. Use snapshot for a fresh viewport.';
    return result;
  }
  const before = versionOf(tab);
  try {
    const shot = await capture();
    if (versionOf(tab) !== before || tab.closed || tab.dialog || !ready(tab)) {
      meta.captureError = 'Page changed during capture. Observe the current tab again.';
      meta.stillLoading = true;
    } else if (shot.base64.length > 4 * 1024 * 1024) {
      meta.captureError = 'Preview too large. Use screenshot with a smaller maxWidth.';
    } else {
      result.screenshot = shot;
    }
  } catch (error) {
    if (/^(?:COMPUTER_USE_|WCU_)/.test(error?.code ?? '')) throw error;
    meta.captureError = 'Viewport unavailable. Check the outline or request a fresh snapshot.';
  }
  checkBrowserRequest(request);
  return result;
}

const writable = new Set(['click', 'double_click', 'invoke', 'keypress', 'type_text', 'set_value', 'drag']);
const transientRead = /^(?:BROWSER_FRAME_STALE|BROWSER_DOCUMENT_CHANGED|BROWSER_CONTEXT_LOST)\b|^(?:Runtime\.[\w]+: )?(?:Execution context was destroyed|Cannot find context with specified id)/i;
const timedOutWrite = /^BROWSER_TIMEOUT: (?:Input\.|DOM\.setFileInputFiles|input\.performActions)/;
const verifyNote = 'Check the original result in a fresh snapshot or transaction history. Do not repeat an unconfirmed submission.';

// Mark only calls that actually invoked a DOM setter. The same transport RPC
// is also used for pre-dispatch reads, whose timeout must not block the tab.
export async function dispatchedMutation(pending) {
  try { return await pending; }
  catch (error) {
    if (/^BROWSER_TIMEOUT:/.test(error?.message)) error.dispatched = true;
    throw error;
  }
}

// Never retain the requested text, form value or page contents for replay.
function targetKey(action, args) {
  const kind = ['invoke', 'click', 'double_click'].includes(action) ? 'click' : action;
  const target = args.elementId ?? (Array.isArray(args.keys) ? args.keys.join('+').toLowerCase() : `${args.x},${args.y}`);
  return `${kind}:${target}`;
}

export function recoveryFor(tab, scope) {
  let states = observations.get(scope);
  if (!states) observations.set(scope, states = new WeakMap());
  let state = states.get(tab);
  if (!state) states.set(tab, state = new RecoveryController(tab));
  return state;
}

export class RecoveryController {
  constructor(tab) {
    this.tab = tab;
    this.pending = new Map();
  }

  invalidate() { this.ref = undefined; }

  guards(requestId) {
    return requestId && [...this.pending.values()].includes(requestId);
  }

  validate(ref) {
    if (ref === undefined) return;
    if (!this.ref || ref !== this.ref || this.version !== versionOf(this.tab) || this.tab.closed || this.tab.crashed || this.tab.navigatingTo) {
      throw browserError('BROWSER_OBSERVATION_STALE', 'Read this tab again. The reference belongs to another tab or an earlier document.');
    }
  }

  publish(result, args = {}) {
    const { tab } = this;
    const meta = result?.meta;
    if (!meta || meta.ok === false || tab.closed || tab.crashed || tab.dialog || meta.dialog || meta.stillLoading || !ready(tab)) return result;
    const version = versionOf(tab);
    if (!this.ref || this.version !== version) {
      this.ref = randomUUID();
      this.version = version;
    }
    meta.observationRef = this.ref;
    if (args.observationRef === this.ref) meta.observationReused = true;
    return result;
  }

  async pageReady(request) {
    let attempts = 0;
    const tab = this.tab;
    for (const ms of [25, 50, 100, 200]) {
      checkBrowserRequest(request);
      if (ready(tab) || tab.closed || tab.crashed || tab.dialog) break;
      await waitForBrowserEvent(ms, request);
      attempts++;
    }
    checkBrowserRequest(request);
    return { attempts, ready: ready(tab) };
  }

  async execute({ action, args, request, read, run, observe, assist, verifyField }) {
    const tab = this.tab;
    const writing = !read && writable.has(action) && !/:address$/.test(args.elementId ?? '');
    const dialog = tab.dialog;
    const recovery = {};
    const key = writing ? targetKey(action, args) : null;
    const markPending = () => {
      this.invalidate();
      this.pending.set(key, assist?.request?.(action) ?? true);
    };
    const checkedField = async () => {
      if (action !== 'set_value' || !verifyField || !args.elementId || !ready(tab) || tab.dialog || tab.closed) return false;
      checkBrowserRequest(request);
      const version = versionOf(tab);
      const value = await verifyField();
      checkBrowserRequest(request);
      return version === versionOf(tab) && typeof value === 'string' && !value.startsWith('[redacted;') && value === args.value;
    };
    const verified = () => {
      const pending = this.pending.get(key);
      this.pending.delete(key);
      if (pending && !this.guards(pending)) assist?.reconciled?.(pending);
      return this.publish({ meta: { ok: true, channel: 'browser', action, verification: 'observed',
        verificationNote: 'The target field already contains the requested value. No input was replayed.',
        recovery: { ...recovery, fieldMatched: true, replayed: false } } }, args);
    };
    const reconcile = async () => {
      let confirmed = false;
      try { confirmed = await checkedField(); }
      finally { if (!confirmed) markPending(); }
      return confirmed;
    };
    this.validate(args.observationRef);
    if (!dialog && (writing || read) && !ready(tab) && action !== 'wait_for') {
      recovery.pageReady = await this.pageReady(request);
      if (writing && !recovery.pageReady.ready && !tab.dialog) {
        throw browserError('BROWSER_PAGE_NOT_READY', 'Navigation is pending. Observe the page before sending input.');
      }
    }
    if (writing && !tab.dialog && this.pending.has(key)) {
      const id = this.pending.get(key);
      if (await checkedField()) return verified();
      if (!assist?.resolved?.(id)) throw browserError('ASSIST_REPLAY_BLOCKED', verifyNote);
      this.pending.delete(key);
    }
    let result;
    for (let attempt = 0; ; attempt++) {
      checkBrowserRequest(request);
      this.validate(args.observationRef);
      const before = versionOf(tab);
      try {
        result = await run();
        if (read) this.validate(args.observationRef);
        if (read && before !== versionOf(tab) && !tab.dialog && action !== 'wait_for') {
          throw browserError('BROWSER_DOCUMENT_CHANGED', 'The page navigated while being read. Read the page again.');
        }
        break;
      } catch (error) {
        if (writing && !dialog && (error?.dispatched === true || timedOutWrite.test(error?.message))) {
          if (await reconcile()) return verified();
          checkBrowserRequest(request);
          throw Object.assign(new Error(`${error.message} ${verifyNote}`, { cause: error }), { code: error.code, effectState: 'unknown' });
        }
        if (!read || attempt || tab.dialog || !transientRead.test(error?.message ?? '')) throw error;
        await waitForBrowserEvent(40, request);
        recovery.pageReady = await this.pageReady(request);
        recovery.readRetries = 1;
      }
    }
    const meta = result?.meta;
    if (!meta) return result;
    if (meta.dialog || tab.dialog) {
      // Only a caller's explicit response may accept a confirm, prompt or
      // beforeunload. No generic effect guard can consume that response.
      recovery.dialog = (meta.dialog ?? tab.dialog).type;
      recovery.next = recovery.dialog === 'prompt' ? ['type_text', 'keypress'] : ['keypress'];
    } else if (dialog && meta.handledDialog) {
      recovery.dialog = meta.handledDialog;
      assist?.dialogHandled?.();
    } else if (writing && !tab.closed && requiresAssistForBrowserEffect({ effectState: 'unknown', outcome: meta })) {
      // A read can prove readiness, but cannot prove an arbitrary purchase
      // or submission. Never invoke run() twice for a write.
      const uncertain = requiresAssistForBrowserEffect({ effectState: 'unknown', outcome: { ...meta, stillLoading: false } });
      if (uncertain && await reconcile()) return verified();
      recovery.pageReady = await this.pageReady(request);
      if (recovery.pageReady.ready && !tab.dialog) {
        if (uncertain && await checkedField()) return verified();
        const text = await observe();
        result.text = text;
        recovery.reobserved = true;
        if (meta.stillLoading) {
          delete meta.stillLoading;
          delete meta.navigatingTo;
        }
      }
      if (uncertain) {
        meta.verificationNote = verifyNote;
        recovery.effectState = 'unknown';
      }
    }
    if (Object.keys(recovery).length) meta.recovery = recovery;
    this.publish(result, args);
    return result;
  }
}
