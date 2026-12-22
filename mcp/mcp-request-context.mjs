import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { BROWSER_SESSION_PATTERN } from './catalog.mjs';

export const BROWSER_SESSION_META = 'computer-use-mcp/browserSession';
const browserSessionName = new RegExp(BROWSER_SESSION_PATTERN);

function validateBrowserSession(value) {
  if (typeof value !== 'string' || !browserSessionName.test(value)) {
    throw new Error('INVALID_ARGUMENTS: browserSession must be an ASCII name of 1–64 characters.');
  }
  return value;
}

export function createRequestContextFactory({
  principal = os.userInfo().username,
  connectionId = randomUUID(),
  authenticated = false,
  defaultBrowserSession,
  getDefaultBrowserSession = () => undefined,
  getBinding = () => ({}),
} = {}) {
  if (defaultBrowserSession === '') defaultBrowserSession = undefined;
  if (defaultBrowserSession !== undefined) validateBrowserSession(defaultBrowserSession);

  return ({ requestId, signal, meta, notify = () => {}, clientCapabilities, approvalInput } = {}) => {
    const binding = { ...getBinding() };
    if (binding.browserSession !== undefined) validateBrowserSession(binding.browserSession);
    const controller = new AbortController();
    signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const token = meta?.progressToken;
    const canReport = typeof token === 'string' || (typeof token === 'number' && Number.isFinite(token));
    let lastProgress = -Infinity;
    return {
      connectionId, principal, requestId, signal,
      turnId: authenticated ? binding.turnId == null ? null : String(binding.turnId) : binding.turnId,
      trustedTurn: binding.trustedTurn === true && binding.turnId != null,
      configRevision: binding.configRevision ?? 1,
      learningIntent: binding.learningIntent,
      requireInitialPlan: binding.requireInitialPlan === true,
      abortExecution: reason => controller.abort(reason),
      componentOverrides: { computerUse: binding.computerUse, browser: binding.browser },
      clientCapabilities, approvalInput,
      browserSession: authenticated ? null : undefined,
      // An explicit 'default' normalizes to null, but still pins this request.
      browserSessionBound: binding.browserSession !== undefined || Boolean(meta && Object.hasOwn(meta, BROWSER_SESSION_META)),
      resolveBrowserSession(args, acceptsBrowserSession) {
        const explicit = acceptsBrowserSession && Object.hasOwn(args, 'browserSession')
          ? validateBrowserSession(args.browserSession) : undefined;
        const supplied = explicit ?? (meta && Object.hasOwn(meta, BROWSER_SESSION_META)
          ? validateBrowserSession(meta[BROWSER_SESSION_META]) : undefined);
        if (binding.browserSession !== undefined && supplied !== undefined && supplied !== binding.browserSession) {
          throw new Error('BROWSER_SESSION_MISMATCH: the requested workspace does not match this application session.');
        }
        const effectiveDefault = getDefaultBrowserSession() ?? defaultBrowserSession;
        const selected = supplied ?? binding.browserSession ?? (effectiveDefault || undefined);
        return authenticated && (selected === undefined || selected === 'default') ? null : selected;
      },
      notifyProgress(progress, { total, message } = {}) {
        if (!canReport || signal?.aborted || !Number.isFinite(progress) || progress <= lastProgress) return;
        lastProgress = progress;
        return notify({ method: 'notifications/progress', params: {
          progressToken: token, progress,
          ...(total === undefined ? {} : { total }),
          ...(message === undefined ? {} : { message }),
        } });
      },
    };
  };
}
