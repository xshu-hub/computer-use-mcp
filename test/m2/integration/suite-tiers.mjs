// Authoritative suite tiering for test/run-tests.mjs (M2 Batch 1 Workflow G).
// Separates strictly zero-desktop-contact suites from Windows native suites
// that open fixture/overlay windows, enumerate the real desktop, or install
// WH_KEYBOARD_LL hooks, and from full live desktop/browser suites.

export const SPLIT_FROM_ZERO_DESKTOP_TO_WIN32_NATIVE = Object.freeze([
  {
    name: 'native-host-guard',
    reason: 'Launches uia-native-fixture.ps1 opening a visible WinForms window and runs real UIA find.',
  },
  {
    name: 'activity-unicode',
    reason: 'Launches windows-takeover.ps1 -TestMode showing ProgressFrame/border overlays and installing WH_KEYBOARD_LL hook.',
  },
  {
    name: 'activity-series',
    reason: 'Launches windows-takeover.ps1 -TestMode showing ProgressFrame/border overlays and installing WH_KEYBOARD_LL hook.',
  },
  {
    name: 'security-regressions',
    reason: 'Section 10 launches windows-takeover.ps1 -TestMode which installs a WH_KEYBOARD_LL hook.',
  },
]);

export const W0_DROPPED_TO_WIN32_NATIVE = Object.freeze([
  {
    name: 'selftest',
    reason: 'Runs live native desktop backend self-test.',
  },
  {
    name: 'takeover-remote',
    reason: 'Exercises takeover helper with live desktop probe.',
  },
  {
    name: 'precompiled-native',
    reason: 'Loads and invokes precompiled native helpers against host session.',
  },
  {
    name: 'helper-assembly-concurrency',
    reason: 'Spawns concurrent native helper processes touching native-cache and host helpers.',
  },
]);

export const MODERN_HTTP_SUITE = 'm2-transport-http-modern';

// This suite can exit successfully after testing the missing-SDK path only.
// Both the tier runner and strict gates must check its structured result.
export function modernHttpOutcome(stdout, required = false) {
  let report;
  try { report = JSON.parse(stdout); } catch { return { status: 'FAIL' }; }
  if (report?.suite !== MODERN_HTTP_SUITE || !Array.isArray(report.checks)) return { status: 'FAIL', report };
  if (report.status === 'SKIP' && !required) {
    const reason = report.checks.find(check => check?.status === 'SKIP')?.reason;
    return { status: 'SKIP', report, skipReason: reason || 'Optional modern HTTP SDK unavailable' };
  }
  const passed = report.status === 'PASS' && report.sdkVersion === '2.5.0' &&
    report.checks.some(check => check?.name === 'modern-http-2026-07-28-lifecycle-and-isolation') &&
    report.checks.every(check => check?.passed === true && (check.status === undefined || check.status === 'PASS'));
  return { status: passed ? 'PASS' : 'FAIL', report };
}

// Offline suites must not interact with desktop windows, overlays, keyboard hooks or input.
// Strictly zero-desktop-contact offline safe whitelist (80 inherited zero-desktop
// suites + M2 integration frameworks self-test). Safe to run on shared machines
// without touching real desktop windows, overlays, keyboard hooks or input.
export const M2_OFFLINE_SUITES = Object.freeze([
  ['m2-browser-broker-domain', 'test/m2/browser/broker-domain.mjs'],
  ['m2-browser-replay-lease', 'test/m2/browser/replay-lease.mjs'],
  ['m2-browser-b5-coexistence', 'test/m2/browser/b5-coexistence.mjs'],
  ['m2-native-native-share', 'test/m2/native/native-share.mjs'],
  ['m2-native-hard-exit', 'test/m2/native/hard-exit.mjs'],
  ['m2-vision-broker-domain', 'test/m2/vision/broker-domain.mjs'],
  ['m2-vision-models-and-check', 'test/m2/vision/models-and-check.mjs'],
  ['m2-workflow-run-all', 'test/m2/workflow/run-all.mjs'],
  ['m2-transport-pairing-store', 'test/m2/transport/pairing-store.mjs'],
  ['m2-transport-http-legacy', 'test/m2/transport/http-legacy.mjs'],
  [MODERN_HTTP_SUITE, 'test/m2/transport/http-modern.mjs'],
  ['m2-transport-diagnostics-ops', 'test/m2/transport/diagnostics-ops.mjs'],
]);

export const ZERO_DESKTOP_SAFE_SUITES = Object.freeze([
  'stdio-smoke',
  'data-paths',
  'work-mode-contract',
  'release-identity',
  'browser-check',
  'observation-budget',
  'screenshot-output',
  'browser-private-transport',
  'browser-read-pressure',
  'browser-frames',
  'browser-observation',
  'settings-schema',
  'settings-matrix',
  'rpc-protocol',
  'catalog-contract',
  'policy',
  'protocol-validation',
  'control-dir-recovery',
  'diagnostics',
  'browser-policy',
  'source-encoding',
  'tool-context',
  'lazy-tools',
  'component-decoupling',
  'session-tools-contract',
  'session-tool-toggle',
  'schema-compatibility',
  'host-conversation-replay',
  'wsl-interop',
  'wsl-browser-lane',
  'wsl-policy-ui',
  'overlay-strings',
  'atomic-json',
  'mcp-roundtrip',
  'backend-startup-error',
  'batch-browser',
  'test-cases',
  'workflow-recording',
  'learned-recall-and-learning',
  'experience',
  'describe-scope',
  'learning-scope',
  'learning-review',
  'browser-attach-user',
  'browser-namespace',
  'browser-transport',
  'browser-bidi-offline',
  'autonomy-first',
  'assist-lifecycle',
  'browser-assist-integration',
  'run-domain',
  'management-run-timeline',
  'management-run-center',
  'structured-extraction',
  'table-dom',
  'table-controls',
  'evidence-bundle',
  'browser-business',
  'browser-extension-popup',
  'browser-indicator',
  'firefox-capabilities',
  'bundle-startup',
  'host-client-discovery',
  'host-compatibility',
  'client-settings-contract',
  'peer-compatibility',
  'm1-client-matrix',
  'm1-concurrency-scenarios',
  'm1-config',
  'm1-approval',
  'm1-control',
  'm1-desktop-lease',
  'm1-stop-generation',
  'm1-browser-workspaces',
  'm1-browser-resources',
  'm4-cli-owner',
  'm4-host-fixture',
  'm4-learning',
  'm4-management-ui',
  'm4-live-wiring',
  'm4-direct-tools',
  'm4-tools-only',
  'm4-fanout',
  'm1-shared-state',
  'm1-workflow-state',
  'm1-workflow-claims',
  'm1-protocol',
  'm1-target-routing',
  'input-upgrade-contract',
  'backend-lifecycle',
  'progress-summary',
  'm3-native-hooks',
  'm3-bidi-concurrency',
  'm3-sampling-and-llm',
  'm3-management',
  'm3-sampling-and-review',
  'ui-copy',
  'window-capture-contract',
  'visual-controls',
  'host-settings-legacy',
  'host-settings-integration',
  'host-policy',
  'host-learned-recall',
  'legacy-settings',
  'series-results',
  'e2e-helpers',
  'install-host-fixture',
  'w0-entry',
  'w0-native',
  'w0-notes',
  'w0-vision',
  'm2-frameworks-selftest',
  ...M2_OFFLINE_SUITES.map(([name]) => name),
]);

// Windows native tier: suites that open fixture/overlay windows, enumerate the
// interactive desktop, install WH_KEYBOARD_LL hooks, or drive Win32 native helpers.
// Explicitly requires opt-in (WCU_RUN_LIVE_DESKTOP=1) on a dedicated Windows session.
export const WIN32_NATIVE_SUITES = Object.freeze([
  ...SPLIT_FROM_ZERO_DESKTOP_TO_WIN32_NATIVE.map((entry) => entry.name),
  ...W0_DROPPED_TO_WIN32_NATIVE.map((entry) => entry.name),
  'background-desktop',
  'input-hold',
  'input-release-sweep',
  'input-compose',
  'stop-key-release',
  'input-mutex',
  'shared-stop',
  'native-cancel-poll',
  'native-key-chord',
  'backend-ready',
  'printwindow-alignment',
  'input-safety-contract',
  'native-click-packet',
  'cancellation-event-mcp',
  'capture-isolation',
  'takeover-restart',
  'clipboard-requester',
  'clipboard-focus-contract',
  'presentation-failure',
  'clipboard-delayed',
  'takeover-native',
  'takeover-turn',
  'takeover-cancellation',
  'helper-assembly-load',
  'launch-app',
  'observation-contract',
  'batch-actions',
  'progress-overlay',
  'progress-reading',
  'activation-cancellation',
  'native-window-discovery',
  'native-window-contract',
  'native-health-contract',
  'uia-cache-contract',
  'uia-native-smoke',
  'quiet-native-mcp',
  'ocr-query-contract',
  'ocr-reading',
  'coordinate-contract',
  'corner-failsafe',
  'native-input-errors',
  'less-takeover-contract',
]);

// Live interactive desktop / live browser / live OCR / extension profile suites.
export const LIVE_DESKTOP_SUITES = Object.freeze([
  'work-modes-live',
  'ocr-memory-live',
  'clipboard-chromium',
  'uia-chromium-smoke',
  'uia-page-content-benchmark',
  'uia-chromium-lazy-smoke',
  'uia-gecko-smoke',
  'sparse-canvas-smoke',
  'browser-lane',
  'browser-visible',
  'browser-reconnect',
  'browser-crash-recovery',
  'browser-signin-sso',
  'browser-keypress-hold',
  'batch-page-targets',
  'browser-signin',
  'browser-signin-allowlist',
  'browser-profile-lifecycle',
  'browser-local-first',
  'browser-extension',
  'browser-extension-install',
  'browser-extension-pipe',
  'browser-extension-tab-access',
  'browser-extension-downloads',
  'browser-extension-groups',
  'browser-extension-library',
  'extension-workflow-recording',
]);

export const SUITE_TIERS = Object.freeze({
  'zero-desktop': ZERO_DESKTOP_SAFE_SUITES,
  'win32-native': WIN32_NATIVE_SUITES,
  'live-desktop': LIVE_DESKTOP_SUITES,
});

export function validateTierPartition(registeredSuiteNames) {
  const registered = new Set(registeredSuiteNames);
  const seen = new Map();
  const overlaps = [];
  const unknownInTier = [];

  for (const [tierName, list] of Object.entries(SUITE_TIERS)) {
    for (const suiteName of list) {
      if (seen.has(suiteName)) {
        overlaps.push(`${suiteName} (${seen.get(suiteName)} & ${tierName})`);
      } else {
        seen.set(suiteName, tierName);
      }
      if (suiteName !== 'm2-frameworks-selftest' && !registered.has(suiteName)) {
        unknownInTier.push(`${tierName}:${suiteName}`);
      }
    }
  }

  const unclassified = [...registered].filter((name) => !seen.has(name));
  const zeroSet = new Set(ZERO_DESKTOP_SAFE_SUITES);
  const forbiddenInZero = SPLIT_FROM_ZERO_DESKTOP_TO_WIN32_NATIVE
    .map((entry) => entry.name)
    .filter((name) => zeroSet.has(name));

  return {
    valid: overlaps.length === 0 && unknownInTier.length === 0 && unclassified.length === 0 && forbiddenInZero.length === 0,
    counts: {
      registered: registered.size,
      zeroDesktop: ZERO_DESKTOP_SAFE_SUITES.filter((name) => registered.has(name)).length,
      win32Native: WIN32_NATIVE_SUITES.filter((name) => registered.has(name)).length,
      liveDesktop: LIVE_DESKTOP_SUITES.filter((name) => registered.has(name)).length,
    },
    overlaps,
    unknownInTier,
    unclassified,
    forbiddenInZero,
  };
}
