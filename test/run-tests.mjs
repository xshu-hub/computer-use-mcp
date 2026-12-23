// Each suite gets a separate process and TEMP/TMP directory. No physical input.
// Live UIA suites open and close only dedicated fixture windows.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePrivateTemp } from './private-temp.mjs';
import { cleanupIsolation, prepareIsolation } from './isolation-fixture.mjs';
import {
  M2_OFFLINE_SUITES,
  MODERN_HTTP_SUITE,
  modernHttpOutcome,
  SPLIT_FROM_ZERO_DESKTOP_TO_WIN32_NATIVE,
  SUITE_TIERS,
  W0_DROPPED_TO_WIN32_NATIVE,
  validateTierPartition,
} from './m2/integration/suite-tiers.mjs';

function parseRunnerArgs(argv) {
  let tier = process.env.WCU_TEST_TIER || null;
  let listTiers = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list-tiers') listTiers = true;
    else if (arg === '--tier' && argv[i + 1]) tier = argv[++i];
    else if (arg.startsWith('--tier=')) tier = arg.slice('--tier='.length);
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node test/run-tests.mjs [--tier=zero-desktop|win32-native|live-desktop|all] [--list-tiers]');
      process.exit(0);
    } else {
      throw new Error(`Unknown run-tests option: ${arg}`);
    }
  }
  return { tier, listTiers };
}

const runnerOpts = parseRunnerArgs(process.argv.slice(2));
if (process.platform !== 'win32' && !runnerOpts.listTiers) {
  throw new Error('These backend regression tests require Windows.');
}
const checkout = fileURLToPath(new URL('../', import.meta.url));
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const root = runnerOpts.listTiers
  ? path.join(os.tmpdir(), 'wcu-list-tiers-placeholder')
  : await mkdtemp(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-isolated-tests-'));
if (!runnerOpts.listTiers) {
  makePrivateTemp(root);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `artifactRoot=${root}\n`);
}
const suites = [
  ['stdio-smoke',process.execPath,['test/stdio-smoke.mjs']],
  ['data-paths',process.execPath,['test/data-paths.mjs']],
  ['background-desktop',process.execPath,['test/background-desktop.mjs']],
  ['work-modes-live',process.execPath,['test/work-modes-live.mjs']],
  ['work-mode-contract',process.execPath,['test/work-mode-contract.mjs']],
  ['input-hold',powershell,['-NoProfile','-File','test/input-hold.ps1']],
  ['input-release-sweep',process.execPath,['test/input-release-sweep.mjs']],
  ['input-compose',process.execPath,['test/input-compose.mjs']],
  ['stop-key-release',process.execPath,['test/stop-key-release.mjs']],
  ['release-identity',process.execPath,['test/release-identity.mjs']],
  ['browser-check',process.execPath,['test/browser-check.mjs']],
  ['visual-controls',process.execPath,['test/visual-controls.mjs']],
  ['observation-budget',process.execPath,['test/observation-budget.mjs']],
  ['input-mutex',process.execPath,['test/input-mutex.mjs']],
  ['shared-stop',process.execPath,['test/shared-stop.mjs']],
  ['native-cancel-poll', powershell, ['-Sta','-NoProfile','-File','test/native-cancel-poll.ps1']],
  ['native-key-chord',powershell,['-NoProfile','-File','test/native-key-chord.ps1']],
  ['takeover-remote',process.execPath,['test/takeover-remote.mjs']],
  ['activity-unicode',process.execPath,['test/activity-unicode.mjs']],
  ['ocr-memory-live',process.execPath,['test/ocr-memory-live.mjs']],
  ['clipboard-chromium',process.execPath,['test/clipboard-chromium.mjs']],
  ['precompiled-native',process.execPath,['test/precompiled-native.mjs']],
  ['browser-private-transport',process.execPath,['test/browser-private-transport.mjs']],
  ['browser-read-pressure', process.execPath, ['test/browser-read-pressure.mjs']],
  ['browser-frames',process.execPath,['test/browser-frames.mjs']],
  ['browser-observation',process.execPath,['test/browser-observation.mjs']],
  ['settings-schema',process.execPath,['test/settings-schema.mjs']],
  ['settings-matrix', process.execPath, ['test/settings-matrix.mjs']],
  ['backend-ready',process.execPath,['test/backend-ready.mjs']],
  ['rpc-protocol',process.execPath,['test/rpc-protocol.mjs']],
  ['catalog-contract',process.execPath,['test/catalog-contract.mjs']],
  ['printwindow-alignment',powershell,['-NoProfile','-File','test/printwindow-alignment.ps1']],
  ['native-host-guard',process.execPath,['test/native-host-guard.mjs']],
  ['input-safety-contract',powershell,['-NoProfile','-File','test/input-safety-contract.ps1']],
  ['native-click-packet',powershell,['-NoProfile','-File','test/native-click-packet.ps1']],
  ['policy',process.execPath,['test/policy.mjs']],
  ['security-regressions',process.execPath,['test/security-regressions.mjs']],
  ['protocol-validation',process.execPath,['test/protocol-validation.mjs']],
  ['cancellation-event-mcp',process.execPath,['test/cancellation-event-mcp.mjs']],
  ['capture-isolation',process.execPath,['test/capture-isolation.mjs']],
  ['takeover-restart',process.execPath,['test/takeover-restart.mjs']],
  ['clipboard-requester',powershell,['-NoProfile','-STA','-File','test/clipboard-requester.ps1']],
  ['clipboard-focus-contract',powershell,['-NoProfile','-File','test/clipboard-focus-contract.ps1']],
  ['presentation-failure',process.execPath,['test/presentation-failure.mjs']],
  ['control-dir-recovery',process.execPath,['test/control-dir-recovery.mjs']],
  ['diagnostics',process.execPath,['test/diagnostics.mjs']],
  ['clipboard-delayed',powershell,['-NoProfile','-STA','-File','test/clipboard-delayed.ps1']],
  ['browser-policy',process.execPath,['test/browser-policy.mjs']],
  ['source-encoding', process.execPath, ['test/source-encoding.mjs']],
  ['tool-context', process.execPath, ['test/tool-context.mjs']],
  ['lazy-tools', process.execPath, ['test/lazy-tools.mjs']],
  ['component-decoupling', process.execPath, ['test/component-decoupling.mjs']],
  ['session-tools-contract', process.execPath, ['test/session-tools-contract.mjs']],
  ['session-tool-toggle', process.execPath, ['test/session-tool-toggle.mjs']],
  ['schema-compatibility', process.execPath, ['test/schema-compatibility.mjs']],
  ['host-conversation-replay', process.execPath, ['test/host-conversation-replay.mjs']],
  ['takeover-native', process.execPath, ['test/takeover-native.mjs']],
  ['takeover-turn', process.execPath, ['test/takeover-turn.mjs']],
  ['wsl-interop', process.execPath, ['test/wsl-interop.mjs']],
  ['wsl-browser-lane', process.execPath, ['test/wsl-browser-lane.mjs']],
  ['wsl-policy-ui', process.execPath, ['test/wsl-policy-ui.mjs']],
  ['activity-series',process.execPath,['test/activity-series.mjs']],
  ['overlay-strings',process.execPath,['test/overlay-strings.mjs']],
  ['atomic-json', process.execPath, ['test/atomic-json.mjs']],
  ['takeover-cancellation', powershell, ['-NoProfile', '-File', 'test/takeover-cancellation.ps1']],
  ['selftest', process.execPath, ['mcp/server.mjs', '--self-test']],
  ['mcp-roundtrip', process.execPath, ['test/mcp-test.mjs', 'mcp/server.mjs', 'wait', '{"milliseconds":1}']],
  ['backend-lifecycle', process.execPath, ['test/backend-lifecycle.mjs']],
  ['backend-startup-error', process.execPath, ['test/backend-startup-error.mjs']],
  ['helper-assembly-load', powershell, ['-NoProfile', '-File', 'test/helper-assembly-load.ps1']],
  ['helper-assembly-concurrency', process.execPath, ['test/helper-assembly-concurrency.mjs']],
  ['launch-app', process.execPath, ['test/launch-app.mjs']],
  ['observation-contract', process.execPath, ['test/observation-contract.mjs']],
  ['screenshot-output', process.execPath, ['test/screenshot-output.mjs']],
  ['batch-actions', process.execPath, ['test/batch-actions.mjs']],
  ['batch-browser', process.execPath, ['test/batch-browser.mjs']],
  ['test-cases', process.execPath, ['test/test-cases.mjs']],
  ['workflow-recording', process.execPath, ['test/workflow-recording.mjs']],
  ['learned-recall-and-learning', process.execPath, ['test/learned-recall-and-learning.mjs']],
  ['extension-workflow-recording', process.execPath, ['test/extension-workflow-recording.mjs']],
  ['experience', process.execPath, ['test/experience.mjs']],
  ['describe-scope', process.execPath, ['test/describe-scope.mjs']],
  ['learning-scope', process.execPath, ['test/learning-scope.mjs']],
  ['learning-review', process.execPath, ['test/learning-review.mjs']],
  ['browser-attach-user', process.execPath, ['test/browser-attach-user.mjs']],
  ['browser-local-first', process.execPath, ['test/browser-local-first.mjs']],
  ['browser-extension', process.execPath, ['test/browser-extension.mjs']],
  ['browser-extension-popup', process.execPath, ['test/browser-extension-popup.mjs']],
  ['browser-indicator', process.execPath, ['test/browser-indicator.mjs']],
  ['browser-extension-install', process.execPath, ['test/browser-extension-install.mjs']],
  ['browser-extension-pipe', process.execPath, ['test/browser-extension-pipe.mjs']],
  ['browser-extension-tab-access', process.execPath, ['test/browser-extension-tab-access.mjs']],
  ['browser-extension-downloads', process.execPath, ['test/browser-extension-downloads.mjs']],
  ['browser-extension-groups', process.execPath, ['test/browser-extension-groups.mjs']],
  ['browser-extension-library', process.execPath, ['test/browser-extension-library.mjs']],
  ['progress-overlay', process.execPath, ['test/progress-overlay.mjs']],
  ['progress-summary', process.execPath, ['test/progress-summary.mjs']],
  ['m3-native-hooks', process.execPath, ['test/m3/native/hooks-and-env.mjs']],
  ['m3-bidi-concurrency', process.execPath, ['test/m3/bidi/bidi-concurrency.mjs']],
  ['m3-sampling-and-llm', process.execPath, ['test/m3/core/sampling-and-llm.mjs']],
  ['m3-management', process.execPath, ['test/m3/operations/management.mjs']],
  ['m3-sampling-and-review', process.execPath, ['test/m3/learning/sampling-and-review.mjs']],
  ['ui-copy', process.execPath, ['test/ui-copy.mjs']],
  ['progress-reading', process.execPath, ['test/progress-reading.mjs']],
  ['activation-cancellation', process.execPath, ['test/activation-cancellation.mjs']],
  ['native-window-discovery', process.execPath, ['test/native-window-discovery.mjs']],
  ['native-window-contract', powershell, ['-NoProfile', '-File', 'test/native-window-contract.ps1']],
  ['native-health-contract', powershell, ['-NoProfile', '-File', 'test/native-health-contract.ps1']],
  ['window-capture-contract', powershell, ['-NoProfile', '-File', 'test/window-capture-contract.ps1']],
  ['uia-cache-contract', powershell, ['-NoProfile', '-File', 'test/uia-cache-contract.ps1']],
  ['uia-native-smoke', process.execPath, ['test/uia-native-smoke.mjs', path.join(root, 'uia-native-smoke')]],
  ['quiet-native-mcp', process.execPath, ['test/quiet-native-mcp.mjs']],
  ['uia-chromium-smoke', process.execPath, ['test/uia-chromium-smoke.mjs', path.join(root, 'uia-chromium-smoke')]],
  ['uia-page-content-benchmark', process.execPath, ['test/uia-page-content-benchmark.mjs', path.join(root, 'uia-page-content-benchmark')]],
  ['uia-chromium-lazy-smoke', process.execPath, ['test/uia-chromium-lazy-smoke.mjs', path.join(root, 'uia-chromium-lazy-smoke')]],
  ['uia-gecko-smoke', process.execPath, ['test/uia-gecko-smoke.mjs', path.join(root, 'uia-gecko-smoke')]],
  ['sparse-canvas-smoke', process.execPath, ['test/sparse-canvas-smoke.mjs', path.join(root, 'sparse-canvas-smoke')]],
  ['browser-namespace', process.execPath, ['test/browser-namespace.mjs']],
  ['browser-transport', process.execPath, ['test/browser-transport.mjs']],
  ['browser-bidi-offline', process.execPath, ['test/browser-bidi.mjs']],
  ['autonomy-first', process.execPath, ['test/autonomy-first.mjs']],
  ['assist-lifecycle', process.execPath, ['test/assist-lifecycle.mjs']],
  ['browser-assist-integration', process.execPath, ['test/browser-assist-integration.mjs']],
  ['run-domain', process.execPath, ['test/run-domain.mjs']],
  ['management-run-timeline', process.execPath, ['test/m3/management-run-timeline.mjs']],
  ['management-run-center', process.execPath, ['test/m4/management-run-center.mjs']],
  ['structured-extraction', process.execPath, ['test/structured-extraction.mjs']],
  ['table-dom', process.execPath, ['test/table-dom.mjs']],
  ['table-controls', process.execPath, ['test/table-controls.mjs']],
  ['evidence-bundle', process.execPath, ['test/evidence-bundle.mjs']],
  ['browser-business', process.execPath, ['test/browser-business.mjs']],
  ['firefox-capabilities', process.execPath, ['test/firefox-capabilities.mjs']],
  ['browser-lane', process.execPath, ['test/browser-lane.mjs']],
  ['browser-visible', process.execPath, ['test/browser-visible.mjs']],
  ['browser-reconnect', process.execPath, ['test/browser-reconnect.mjs', ...(process.platform === 'win32' ? ['--broker'] : [])]],
  ['browser-crash-recovery', process.execPath, ['test/browser-crash-recovery.mjs']],
  ['browser-signin-sso', process.execPath, ['test/browser-signin-sso.mjs']],
  ['browser-keypress-hold', process.execPath, ['test/browser-keypress-hold.mjs']],
  ['batch-page-targets', process.execPath, ['test/batch-page-targets.mjs']],
  ['coordinate-contract', process.execPath, ['test/coordinate-contract.mjs']],
  ['corner-failsafe', process.execPath, ['test/corner-failsafe.mjs']],
  ['browser-signin', process.execPath, ['test/browser-signin.mjs']],
  ['browser-signin-allowlist', process.execPath, ['test/browser-signin-allowlist.mjs'], 240000],
  // 22 real Chrome/Edge restarts: 90-140 s on CI runners, past 180 s on a slow one.
  ['browser-profile-lifecycle', process.execPath, ['test/browser-profile-lifecycle.mjs', path.join(root, 'browser-profile-lifecycle')], 360000],
  ['ocr-query-contract', powershell, ['-NoProfile', '-File', 'test/ocr-query-contract.ps1']],
  ['ocr-reading', powershell, ['-NoProfile', '-File', 'test/ocr-reading.ps1']],
  ['native-input-errors', powershell, ['-NoProfile', '-File', 'test/native-input-errors.ps1']],
  ['input-upgrade-contract', powershell, ['-NoProfile', '-File', 'test/input-upgrade-contract.ps1']],
  ['less-takeover-contract', powershell, ['-NoProfile', '-File', 'test/less-takeover-contract.ps1']],
  // W6 standalone acceptance & concurrency infrastructure suites (zero real desktop input).
  ['bundle-startup', process.execPath, ['test/bundle-startup.mjs']],
  ['host-client-discovery', process.execPath, ['test/host-client-discovery.mjs']],
  ['host-compatibility', process.execPath, ['test/host-compatibility.mjs']],
  ['client-settings-contract', process.execPath, ['test/client-settings-contract.mjs']],
  ['peer-compatibility', process.execPath, ['test/peer-compatibility.mjs']],
  ['m1-client-matrix', process.execPath, ['test/m1-client-matrix.mjs']],
  ['m1-concurrency-scenarios', process.execPath, ['test/e2e/m1-concurrency-scenarios.mjs']],
  ...['host-settings-legacy', 'host-settings-integration', 'host-policy', 'host-learned-recall', 'legacy-settings', 'series-results']
    .map(name => [name, process.execPath, [`test/${name}.mjs`]]),
  ['e2e-helpers', process.execPath, ['test/m2/w0/e2e-helpers.mjs']],
  ['install-host-fixture', process.execPath, ['test/install-host-fixture.mjs', '--self-test']],
  ...['entry', 'native', 'notes', 'vision']
    .map(name => ['w0-' + name, process.execPath, [`test/m2/w0/${name}.mjs`]]),
  ...M2_OFFLINE_SUITES.map(([name, file]) => [name, process.execPath, [file]]),
  // Auto-register W1-W5 M1 workflow gates as soon as their files are merged.
  ...[
    'm1-config',
    'm1-approval',
    'm1-control',
    'm1-desktop-lease',
    'm1-stop-generation',
    'm1-browser-workspaces',
    'm1-browser-resources',
    'm1-shared-state',
    'm1-workflow-state',
    'm1-workflow-claims',
    'm1-protocol',
    'm1-target-routing',
  ]
    .filter((name) => existsSync(path.join(checkout, 'test', `${name}.mjs`)))
    .map((name) => [name, process.execPath, [`test/${name}.mjs`]]),
  ['m4-cli-owner', process.execPath, ['test/m4/cli-owner.mjs']],
  ['m4-host-fixture', process.execPath, ['test/m4/host/probe.mjs', 'stale']],
  ['m4-learning', process.execPath, ['test/m4/learning.mjs']],
  ['m4-management-ui', process.execPath, ['test/m4/management-ui.mjs']],
  ['m4-live-wiring', process.execPath, ['test/m4/live-wiring.mjs']],
  ['m4-direct-tools', process.execPath, ['test/m4/direct-tools.mjs']],
  ['m4-tools-only', process.execPath, ['test/m4/tools-only.mjs']],
  ['m4-fanout', process.execPath, ['test/m4/fanout.mjs']],
  ...(existsSync(path.join(checkout, 'test', 'm2', 'integration', 'frameworks-selftest.mjs'))
    ? [['m2-frameworks-selftest', process.execPath, ['test/m2/integration/frameworks-selftest.mjs']]]
    : []),
];
const partition = validateTierPartition(suites.map((suite) => suite[0]));
if (!partition.valid) {
  throw new Error(`Invalid test suite tier partition: ${JSON.stringify(partition)}`);
}
if (runnerOpts.listTiers) {
  const registeredSet = new Set(suites.map((suite) => suite[0]));
  console.log(
    JSON.stringify(
      {
        valid: partition.valid,
        counts: partition.counts,
        splitFromZeroDesktopToWin32Native: SPLIT_FROM_ZERO_DESKTOP_TO_WIN32_NATIVE,
        w0DroppedToWin32Native: W0_DROPPED_TO_WIN32_NATIVE,
        tiers: Object.fromEntries(
          Object.entries(SUITE_TIERS).map(([tierName, names]) => [
            tierName,
            names.filter((name) => registeredSet.has(name)),
          ]),
        ),
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

const results = [];
let selected = process.env.WCU_TEST_SUITES?.split(',').filter(Boolean);
if (runnerOpts.tier) {
  const tierSuites = SUITE_TIERS[runnerOpts.tier];
  if (!tierSuites && runnerOpts.tier !== 'all') {
    throw new Error(`Unknown test tier "${runnerOpts.tier}" (expected zero-desktop, win32-native, live-desktop, or all)`);
  }
  if (runnerOpts.tier !== 'zero-desktop' && process.env.WCU_RUN_LIVE_DESKTOP !== '1') {
    throw new Error(
      `Refusing to run tier "${runnerOpts.tier}" without WCU_RUN_LIVE_DESKTOP=1 (these suites may open real fixture/overlay windows, enumerate the interactive desktop, or install keyboard hooks). Use "npm run test:safe" for the zero-desktop offline subset.`,
    );
  }
  const registeredSet = new Set(suites.map((suite) => suite[0]));
  if (tierSuites) {
    if (selected?.some(name => !tierSuites.includes(name))) throw new Error('WCU_TEST_SUITES selection is outside the requested tier');
    selected ??= tierSuites.filter((name) => registeredSet.has(name));
  }
}
if (selected?.some(name => !suites.some(suite => suite[0] === name))) throw new Error('Unknown WCU_TEST_SUITES selection');
const effectiveLiveDesktop = runnerOpts.tier === 'zero-desktop' ? '0' : process.env.WCU_RUN_LIVE_DESKTOP;
console.log(`Isolated test artifacts: ${root}${runnerOpts.tier ? ` (tier=${runnerOpts.tier})` : ''}`);
// CI runners differ a lot in speed, and the live suites drive real browsers
// and UIA providers. On CI a failed suite runs once more in a fresh directory;
// both attempts keep their diagnostics, and only a repeated failure fails the
// run. Local runs never retry.
const attempts = process.env.CI ? 2 : 1;
// Windows PowerShell 5.1 uses legacy path limits in some .NET APIs. A long
// report path must not become the prefix of every compiled helper
// or nested temporary file. Keep the artifact paths and
// caller-selected output intact, and give the suites short private scratch.
const splitScratch = process.platform === 'win32' && process.env.WCU_TEST_OUTPUT &&
  path.resolve(process.env.WCU_TEST_OUTPUT).length > path.resolve(os.tmpdir()).length;
const scratch = splitScratch ? await mkdtemp(path.join(os.tmpdir(), 'wcu-isolated-tests-')) : null;
const scratchPath = scratch && await realpath(scratch);
if (scratch) makePrivateTemp(scratch);
for (const [name, command, args, timeout = 180000] of suites) {
  if (selected && !selected.includes(name)) continue;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const temp = path.join(root, attempt === 1 ? name : `${name}-retry`);
    await mkdir(temp);
    const work = scratch ? path.join(scratch, String(results.length)) : temp;
    if (scratch) await mkdir(work);
    let env = await prepareIsolation(work, process.env, { suite: name, attempt });
    env.WCU_TEST_OUTPUT = work;
    const start = Date.now();
    const result = spawnSync(command, args.map(arg => arg === path.join(root, name) ? temp : arg), {
      cwd: checkout,
      env: { ...env, TEMP: work, TMP: work, WCU_DATA_DIR: work, NODE_ENV: 'test',
        ...(scratch && { WCU_TEST_OUTPUT: work }),
        WCU_TEST_DIRECT_ADAPTER: env.WCU_TEST_DIRECT_ADAPTER ?? '1',
        WCU_BROWSER_HEADLESS: '1', WCU_TEST_NO_TAKEOVER: '1', WCU_INDICATOR: '0',
        ...(effectiveLiveDesktop !== undefined ? { WCU_RUN_LIVE_DESKTOP: effectiveLiveDesktop } : {}),
        ...(selected && effectiveLiveDesktop !== '1' ? { WCU_TEST_NATIVE_FIXTURE: randomBytes(16).toString('hex') } : {}) },
      windowsHide: true,
      encoding: 'utf8',
      timeout,
      maxBuffer: 4 * 1024 * 1024
    });
    await writeFile(path.join(temp, 'stdout.log'), result.stdout || '');
    await writeFile(path.join(temp, 'stderr.log'), (result.stderr || '') + (result.error ? '\n' + result.error.message : ''));
    const isolation = await cleanupIsolation(work, env);
    if (isolation.residual) {
      console.error(`Isolation residue for ${name} attempt ${attempt}: ${JSON.stringify({
        approvalLocks: isolation.approvalLocks,
        brokers: isolation.brokers,
        hostPorts: isolation.hostPorts,
      })}`);
    }
    const checked = name === MODERN_HTTP_SUITE ? modernHttpOutcome(result.stdout, env.WCU_REQUIRE_MODERN_SDK === '1') : null;
    const passed = result.status === 0 && !result.error && checked?.status !== 'FAIL';
    const skipReason = passed ? checked?.skipReason ?? result.stdout?.trim().match(/^SKIP[ \t]+([^\r\n]+)$/)?.[1] : undefined;
    // Keep stage timings visible in successful CI jobs as well as failures.
    if (['stdio-smoke','uia-native-smoke','uia-chromium-smoke','uia-page-content-benchmark','uia-chromium-lazy-smoke','uia-gecko-smoke','browser-lane'].includes(name) && result.stdout && !skipReason) console.log(result.stdout.trimEnd());
    results.push({ name, attempt, passed: passed && !skipReason, ...(skipReason ? { skipped: true, skipReason } : {}), exitCode: result.status, durationMs: Date.now() - start, isolation });
    await writeFile(path.join(root, 'results.json'), JSON.stringify({ powershell, node: process.version, results }, null, 2) + '\n');
    console.log(`${skipReason ? 'SKIP' : passed ? 'PASS' : 'FAIL'} ${name}${attempt > 1 ? ' (retry)' : ''} (${Date.now() - start} ms)${skipReason ? ` ${skipReason}` : ''}`);
    if (passed) {
      if (attempt > 1) console.log(`::warning title=${name} passed on retry::${name} failed once on this runner; the first attempt's diagnostics are in the ${name} folder of the regression artifact`);
      break;
    }
    if (!result.stderr && result.stdout) console.error(result.stdout.slice(-3000));
    if (result.stderr) console.error(result.stderr);
    if (result.error) console.error(result.error.message);
    console.error(`Diagnostics retained in ${temp}`);
    if (scratch) console.error(`Scratch retained in ${work}`);
    // Continue independent suites so one failure does not hide later results.
    if (attempt === attempts) process.exitCode = 1;
  }
}
if (scratch && results.every(item => item.passed || item.skipped)) {
  if (await realpath(scratch) !== scratchPath ||
      path.dirname(scratchPath) !== await realpath(os.tmpdir()) ||
      !/^wcu-isolated-tests-[A-Za-z0-9]{6}$/.test(path.basename(scratchPath))) {
    throw new Error('Test scratch directory changed during the run');
  }
  await rm(scratchPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
}
