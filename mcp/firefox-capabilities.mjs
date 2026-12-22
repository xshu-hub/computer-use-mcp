// Capability matrix for the experimental Firefox WebDriver BiDi lane.
// A capability is only marked verified after a runtime probe (or an enforced
// invariant). Unsupported/degraded entries always name the safe fallback.

export const FIREFOX_CAPABILITY_STATUS = Object.freeze({
  VERIFIED: 'verified',
  DEGRADED: 'degraded',
  UNSUPPORTED: 'unsupported',
  UNKNOWN: 'unknown',
});

export const FIREFOX_CAPABILITY_MATRIX_VERSION = 1;

const { VERIFIED, DEGRADED, UNSUPPORTED, UNKNOWN } = FIREFOX_CAPABILITY_STATUS;

function entry(status, detail, fallback) {
  return {
    status,
    ...(detail ? { detail } : {}),
    ...(fallback ? { fallback } : {}),
  };
}

function overallStatus(capabilities, probed) {
  const statuses = Object.values(capabilities).map(item => item.status);
  if (statuses.some(status => status === UNSUPPORTED || status === DEGRADED)) return DEGRADED;
  if (!probed || statuses.some(status => status === UNKNOWN)) return UNKNOWN;
  return VERIFIED;
}

/**
 * Build a serialisable capability/degradation matrix from detection results.
 * This function intentionally has no transport side effects; callers provide
 * the results of session.new and the read-only BiDi probes.
 */
export function createFirefoxCapabilityMatrix({
  probed = false,
  configuredEndpoint = false,
  keptProfile = false,
  majorVersion = null,
  perTabConcurrency = false,
  concurrentProbePassed = false,
  userContextApiSupported = false,
  userContext = false,
  userContextVerified = false,
  inputIsolation = false,
  processFallbackAvailable = !configuredEndpoint,
  profileLockProtected = keptProfile,
  serialScope = {},
  degradations = [],
} = {}) {
  const degradationSet = new Set(degradations);
  const capabilities = {
    bidiSession: probed
      ? entry(VERIFIED, 'session.new completed and the BiDi session is owned by this lane')
      : entry(UNKNOWN, 'session.new has not been probed yet', 'do not assume a usable session'),
    perTabConcurrency: !probed
      ? entry(UNKNOWN, 'concurrency probe has not run', 'serialize page operations by session')
      : perTabConcurrency
        ? entry(VERIFIED, `read-only concurrent probe passed${majorVersion == null ? '' : ` on Gecko ${majorVersion}`}`)
        : entry(DEGRADED, concurrentProbePassed ? 'Gecko declined per-tab concurrency' : 'concurrency probe failed or was not eligible', 'session-serialized page operations'),
    userContextIsolation: !probed
      ? entry(UNKNOWN, 'browser.getUserContexts/createUserContext has not been verified', 'use process fallback only when available')
      : userContext
        ? entry(VERIFIED, 'browser.createUserContext/removeUserContext round-trip passed')
        : entry(UNSUPPORTED, userContextVerified ? 'browser user contexts are unavailable' : 'browser user contexts are not verified', processFallbackAvailable && !keptProfile ? 'start an isolated Firefox process per workspace' : 'keep workspaces in the shared session'),
    inputIsolation: inputIsolation
      ? entry(VERIFIED, 'input actions are isolated by context')
      : entry(DEGRADED, 'input.performActions and input.releaseActions are not verified per context', 'serialize input and releaseActions at session scope'),
    processFallback: processFallbackAvailable
      ? entry(VERIFIED, 'the lane owns a browser process and can replace an unsupported user context')
      : entry(UNSUPPORTED, 'configured external endpoints cannot be replaced by this lane', 'keep the external session shared and report the limitation'),
    profileLock: keptProfile
      ? entry(profileLockProtected ? VERIFIED : DEGRADED, profileLockProtected ? 'kept profile is protected by owner and parent locks' : 'kept profile lock is not verified', 'do not share the kept profile')
      : entry(VERIFIED, 'ephemeral profile is private to the owned process'),
    visibleLaunch: entry(UNSUPPORTED, 'visible Firefox launch is not focus-safe on Windows', 'use headless Firefox or Chromium for visible windows'),
    domOutline: entry(DEGRADED, 'page observation uses DOM heuristics rather than native accessibility semantics', 're-observe and verify mutations'),
    screenshotScaling: entry(VERIFIED, 'PNG viewport screenshots may be scaled locally without changing page state'),
  };

  return {
    version: FIREFOX_CAPABILITY_MATRIX_VERSION,
    probed: Boolean(probed),
    detected: Boolean(probed),
    overall: overallStatus(capabilities, Boolean(probed)),
    browser: { name: 'Firefox-family', majorVersion },
    sessionMode: configuredEndpoint ? 'external-endpoint' : keptProfile ? 'owned-kept-profile' : 'owned-ephemeral',
    capabilities,
    degradations: [...new Set(degradations)],
    serialScope: { ...serialScope },
    // Kept as a top-level list so health consumers can render safe fallbacks
    // without understanding each capability entry.
    safeFallbacks: Object.values(capabilities).filter(item => item.fallback).map(item => item.fallback),
    // These are useful to callers that need to distinguish command support from
    // a command that was simply not exercised yet.
    unsupported: Object.entries(capabilities).filter(([, item]) => item.status === UNSUPPORTED).map(([name]) => name),
    degraded: Object.entries(capabilities).filter(([, item]) => item.status === DEGRADED).map(([name]) => name),
    verified: Object.entries(capabilities).filter(([, item]) => item.status === VERIFIED).map(([name]) => name),
  };
}

export function capabilityMatrixSummary(matrix) {
  const value = matrix ?? {};
  return {
    version: value.version ?? FIREFOX_CAPABILITY_MATRIX_VERSION,
    overall: value.overall ?? UNKNOWN,
    probed: Boolean(value.probed),
    unsupported: [...(value.unsupported ?? [])],
    degraded: [...(value.degraded ?? [])],
    verified: [...(value.verified ?? [])],
    safeFallbacks: [...(value.safeFallbacks ?? [])],
  };
}
