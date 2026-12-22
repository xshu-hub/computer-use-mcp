import { randomUUID } from 'node:crypto';
import { INPUT_ACTIONS, isBrowserCall } from './catalog.mjs';
import { actionStatus, browserTargetKey } from './tool-executor.mjs';

const observations = new Set(['snapshot', 'find', 'accessibility_tree', 'element_info', 'screenshot', 'wait_for', 'extract_table']);

function writes(name, args = {}) {
  if (name === 'batch') {
    if (Array.isArray(args.steps)) return args.steps.some(s => writes(s.action, s.arguments));
    return !['list', 'show', 'list_drafts'].includes(args.testCase?.operation ?? args.experience?.operation);
  }
  return INPUT_ACTIONS.has(name) || name === 'launch_app' || name === 'evidence_bundle' || args?.activate === true;
}

// A transport failure after dispatch cannot prove that an input had no effect.
export function classifyEffect({ mutating, dispatched, failed, outcome, status, name, errorCode }) {
  if (!mutating) return 'not_applicable';
  if (status === 'input_required') return 'external_decision_required';
  if (!dispatched) return 'not_dispatched';
  // Dispatch to the broker precedes workspace admission and click hit testing.
  // A batch may already have applied earlier steps before the same failure.
  if (failed && name && name !== 'batch' && (errorCode === 'BROWSER_SESSION_LIMIT_REACHED' ||
      errorCode === 'BROWSER_FILE_CHOOSER_GUARD' || errorCode === 'BROWSER_NO_FOCUSED_FIELD' ||
      (errorCode === 'BROWSER_ELEMENT_COVERED' && ['click', 'double_click', 'invoke'].includes(name)))) return 'not_dispatched';
  if (failed || status === 'failed' || status === 'uncertain' || outcome?.unconfirmedEnterCount ||
      outcome?.tabClosed || outcome?.steps?.some(s => s.ok === false || s.actionStatus === 'uncertain')) return 'unknown';
  if (status === 'verified' || outcome?.bundle?.manifest) return 'verified_applied';
  return outcome?.verification === 'sent' ? 'dispatched' : 'acknowledged';
}

export function createRunTracker(manager) {
  const turns = new Map();
  return {
    begin(context, name, args) {
      // Broker-internal dispatch belongs to the frontend step, not a second run.
      if (context.internalCall || context.runDomainStep) return;
      const { connectionId } = context;
      const turnId = context.turnId ?? 'unscoped';
      const browserSession = context.browserSession ?? 'default';
      const key = `${connectionId}\0${browserSession}`;
      for (const [oldKey, entry] of turns) if (entry.run.status !== 'running') turns.delete(oldKey);
      const previous = turns.get(key);
      if (previous && previous.turnId !== turnId && !previous.run.activeCount) {
        manager.finishTurn(previous.scope, { status: 'done', reason: 'turn_ended' });
      }
      const scope = { connectionId, turnId, browserSession };
      const run = manager.get(scope);
      if (previous?.run !== run) turns.set(key, { scope, turnId, run });
      const mutating = writes(name, args);
      const step = run.beginStep({ requestId: context.requestId, tool: name,
        ...(mutating && { effectId: randomUUID() }), ...(observations.has(name) && { observationId: randomUUID() }) });
      Object.assign(context, { runDomainRun: run, runDomainStep: step, runMutating: mutating,
        runDomainMeta: process.env.WCU_RUN_DOMAIN_METADATA === '1' });
      run.phase('tool.started', { stepId: step.stepId, tool: name });
    },
    end(context, { name, args, result, error, outcome }) {
      const { runDomainRun: run, runDomainStep: step } = context;
      if (!step) return;
      const failed = Boolean(error || result?.isError || outcome?.ok === false);
      const status = context.inputRequired ? 'input_required' : actionStatus(outcome, failed);
      const tab = outcome?.tab ?? outcome?.opened;
      const browserTab = (isBrowserCall(args) && browserTargetKey(args)) || tab?.id;
      const errorCode = failed && /^(?:[A-Z][A-Z0-9_]{2,95})(?=:|\s|$)/.exec(error?.code || error?.message || result?.content?.[0]?.text)?.[0];
      const effectState = name === 'evidence_bundle' && ['EVIDENCE_EXISTS', 'EVIDENCE_INVALID', 'INVALID_ARGUMENTS',
        'BROWSER_DOM_READ_FAILED', 'BROWSER_TABLE_UNAVAILABLE'].includes(errorCode) ? 'verified_not_applied' :
        classifyEffect({ mutating: context.runMutating, dispatched: context.runDispatched, failed, outcome, status, name, errorCode });
      const data = { actionStatus: status, elapsedMs: Math.max(0, Date.now() - step.startedAt),
        ...(tab?.tabOrigin && { tabOrigin: tab.tabOrigin }),
        ...(tab?.profileKind && { profileKind: tab.profileKind }),
        ...(errorCode && { errorCode }),
        ...(browserTab && { browserTab }), ...(tab?.browser && { browser: tab.browser }),
        ...(outcome?.recovery && { recovery: outcome.recovery }),
        ...(outcome?.bundle && { evidence: { name: args.name, rows: outcome.bundle.metadata?.row_count,
          complete: outcome.bundle.manifest?.dataset_complete, checkpointAvailable: Boolean(outcome.checkpoint) } }) };
      const recovery = context.inputRequired ? { required: true, actions: ['approval'] } :
        outcome?.dialog ? { required: false, actions: ['handle_dialog'] } :
        outcome?.recovery?.fieldMatched ? { recovered: true, action: 'field_verified' } :
        outcome?.recovery?.reobserved ? { recovered: true, action: 'fresh_sync' } :
        outcome?.recovery?.readRetries ? { recovered: true, action: 'read_retry', attempt: outcome.recovery.readRetries + 1 } :
        effectState === 'unknown' ? { required: true, actions: ['reconcile'] } : outcome?.recovery;
      const ok = !failed && status !== 'failed';
      run.phase('tool.finished', { stepId: step.stepId, tool: name, status: ok ? 'done' : 'failed', effectState, data });
      run.finishStep({ stepId: step.stepId, ok, effectState, recovery, data });
      const key = `${context.connectionId}\0${context.browserSession ?? 'default'}`;
      const current = turns.get(key);
      if (current?.run === run) current.lastStatus = context.cancelled ? 'stopped' : ok ? 'done' : 'failed';
      else if (!run.activeCount && run.status === 'running') {
        manager.finishTurn({ connectionId: context.connectionId, turnId: context.turnId ?? 'unscoped',
          browserSession: context.browserSession ?? 'default' }, { status: ok ? 'done' : 'failed', reason: 'turn_ended' });
      }
      if (context.workspaceClosed) {
        const scope = { connectionId: context.connectionId, turnId: context.turnId ?? 'unscoped', browserSession: context.browserSession ?? 'default' };
        manager.finishTurn(scope, { status: 'done', reason: 'workspace_closed' });
        turns.delete(`${scope.connectionId}\0${scope.browserSession}`);
      }
    },
    settle(turnId, outcome) {
      for (const [key, entry] of turns) {
        if (entry.turnId !== turnId || entry.run.activeCount) continue;
        const status = ['done', 'failed', 'stopped'].includes(outcome) ? outcome : entry.lastStatus ?? 'done';
        manager.finishTurn(entry.scope, { status, reason: 'turn_ended' });
        turns.delete(key);
      }
    },
  };
}
