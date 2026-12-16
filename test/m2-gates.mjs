// Three-tier M2 Acceptance Gate Orchestrator (Workflow G).
// Implements docs/impl/workplan-m2m3.md §4 (OFFLINE-ALL-OS / OFFLINE-WIN32-NATIVE / LIVE-AUTHORIZED).
// Safe for parallel development: WCU_RUN_LIVE_DESKTOP defaults to 0 (opt-in only with --gate=<id>).
import { bindLiveGate } from './live/registry.mjs';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { capabilityMetrics, cleanTestEnv, goldenMetrics } from './e2e/concurrency-harness.mjs';
import {
  REPO_ROOT,
  SKIP_CATEGORIES,
  TIERS,
  createTieredGateReport,
  executeTieredGate,
  formatTap,
  formatTieredReportText,
  getCandidateGitSha,
  isLiveDesktopEnabled,
  packTarballTo,
  parseCommonGateArgs,
  probeRequiredFiles,
  readPackageVersion,
  runSubprocess,
  shouldFailReport,
  tryParseJson,
} from './m2/integration/gate-lib.mjs';
import { runBroker4Gate } from './m2/integration/broker-pid-framework.mjs';
import { runLeak60sGate } from './m2/integration/leak-60s-framework.mjs';
import { M2_OFFLINE_SUITES, MODERN_HTTP_SUITE, modernHttpOutcome } from './m2/integration/suite-tiers.mjs';
import { runProdEntryGate } from './m2/integration/prod-entry-framework.mjs';

const M2_UNEXECUTED_ENVIRONMENT_TASKS = Object.freeze([
  {
    gateId: 'M2-LIVE-DESKTOP',
    category: SKIP_CATEGORIES.NOT_AUTHORIZED,
    owners: ['A', 'D1', 'G'],
    task: 'Dedicated Win10/11 direct & quiet real input, hidden desktop, mixed DPI, multi-monitor negative layout, Office/Edit/Chromium clipboard ownership, Esc/MV3 Stop p95 <=150ms, 30-min soak.',
  },
  {
    gateId: 'M2-LIVE-BROWSER',
    category: SKIP_CATEGORIES.NOT_AUTHORIZED,
    owners: ['B', 'F'],
    task: 'Real Chrome/Edge unpacked MV3 extension, Brave/Chromium executable checks, 4 frontends approved on distinct tabs, single MV3 listener, 4 concurrent subagents.',
  },
  {
    gateId: 'M2-LIVE-VISION',
    category: SKIP_CATEGORIES.NOT_AUTHORIZED,
    owners: ['E', 'A', 'D1'],
    task: 'Real Python CPU/CUDA vision parser, 5-file model hashes, Segoe glyphs, real CJK/small-text OCR, occluded PrintWindow modes, and anonymous discovery.',
  },
  {
    gateId: 'M2-LIVE-CLIENTS',
    category: SKIP_CATEGORIES.NOT_AUTHORIZED,
    owners: ['D1', 'D2', 'G'],
    task: '6-client matrix (Claude Desktop, Claude Code, Codex, Cursor, Antigravity, Gemini CLI), Windows+WSL2 shared brokerPid, WSLg local browser routing, and dual-era loopback HTTP.',
  },
  {
    gateId: 'M2-LIVE-COEXIST',
    category: SKIP_CATEGORIES.NOT_AUTHORIZED,
    owners: ['A', 'B', 'D1', 'G'],
    task: 'Computer Use MCP alongside another desktop client (WCU-Input-v1 and WCU-AllStop-v1, separate native hosts, preserved HKCU entries, idempotent config migrate --from).',
  },
  {
    gateId: 'WIN32-NATIVE-SPLIT',
    category: SKIP_CATEGORIES.NOT_AUTHORIZED,
    owners: ['A', 'D1', 'D2', 'F', 'G'],
    task: '5 split-out Win32 desktop-window/hook suites (native-host-guard, update-guard, activity-unicode, activity-series, security-regressions) via WCU_RUN_LIVE_DESKTOP=1 npm run test:win32-native.',
  },
]);

function makeIsolatedEnv(isoTemp, extra = {}) {
  return cleanTestEnv(process.env, {
    TEMP: isoTemp,
    TMP: isoTemp,
    WCU_DATA_DIR: isoTemp,
    WCU_RUN_LIVE_DESKTOP: '0',
    WCU_BROWSER_EXTENSION_SETUP: '0',
    ...extra,
  });
}

async function runScriptBatch(scripts, { root = REPO_ROOT, timeout = 180000 } = {}) {
  const results = [];
  let totalDurationMs = 0;
  for (const item of scripts) {
    const isoTemp = await mkdtemp(path.join(os.tmpdir(), `wcu-m2-${item.name}-`));
    try {
      const env = makeIsolatedEnv(isoTemp, item.env || {});
      const res = runSubprocess(item.command, item.args, { cwd: root, env, timeout: item.timeout ?? timeout });
      totalDurationMs += res.durationMs;
      const checked = item.structured ? modernHttpOutcome(res.stdout, item.env.WCU_REQUIRE_MODERN_SDK === '1') : null;
      const report = checked?.report;
      const status = res.ok ? checked?.status ?? 'PASS' : 'FAIL';
      results.push({ name: item.name, status, ...(status !== 'SKIP' && { ok: status === 'PASS' }),
        durationMs: res.durationMs, ...(report && { report }) });
      if (status === 'FAIL') {
        return {
          ok: false,
          failedScript: item.name,
          durationMs: Math.round(totalDurationMs * 100) / 100,
          error: `[${item.name}] ${(res.stderr || res.stdout).trim().slice(-2000)}`,
          results,
        };
      }
    } finally {
      await rm(isoTemp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  }
  return {
    ok: true,
    durationMs: Math.round(totalDurationMs * 100) / 100,
    results,
  };
}

function suitesFor(...domains) {
  return M2_OFFLINE_SUITES.filter(([, file]) => domains.some(domain => file.startsWith('test/m2/' + domain + '/')))
    .map(([name, file]) => ({ name, command: process.execPath, args: [file],
      structured: name === MODERN_HTTP_SUITE,
      env: name === MODERN_HTTP_SUITE ? {
        WCU_REQUIRE_MODERN_SDK: process.env.WCU_REQUIRE_MODERN_SDK,
        WCU_TEST_SDK_ROOT: process.env.WCU_TEST_SDK_ROOT,
      } : undefined }));
}

const batchGateResult = batch => batch.ok
  ? { status: 'PASS', durationMs: batch.durationMs, metrics: { results: batch.results } }
  : { status: 'FAIL', durationMs: batch.durationMs, error: batch.error, metrics: { results: batch.results } };

export async function runM2Gates(options = {}) {
  const startedAt = performance.now();
  const root = options.root || REPO_ROOT;
  const version = await readPackageVersion(root);
  const candidateGitSha = getCandidateGitSha(root);
  const strict = Boolean(options.strict);
  const gateFilter = options.gate ? options.gate.toUpperCase() : null;
  const tierFilter = options.tier || null;
  const pythonCmd = process.env.PYTHON || 'python';
  const powershellCmd = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
  const liveDesktopEnabled = isLiveDesktopEnabled();

  const sharedStage = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-gates-pack-'));
  let sharedTarball = null;
  let brokerContracts;
  const verifyBrokerContracts = () => brokerContracts ??= runScriptBatch([
    { name: 'broker-contracts-60s', command: process.execPath, args: ['test/m2/broker/contracts.mjs', '--leak-60s'] },
  ], { root, timeout: 180000 });
  async function ensureSharedTarball() {
    if (!sharedTarball) {
      sharedTarball = await packTarballTo(sharedStage, root);
    }
    return sharedTarball;
  }

  const gates = [
    {
      id: 'W0-ENTRY',
      phase: 'W0',
      tier: TIERS.OFFLINE_ALL_OS,
      owners: ['D1', 'F', 'E', 'G'],
      name: 'W0 entry/config/notes/vision/e2e-helpers & G integration frameworks offline checks',
      matrixIds: ['C-123', 'C-127', 'C-131', 'C-171', 'C-176', 'CFG-003', 'CFG-026'],
      async run() {
        const batch = await runScriptBatch(
          [
            { name: 'w0-entry', command: process.execPath, args: ['test/m2/w0/entry.mjs'] },
            { name: 'w0-notes', command: process.execPath, args: ['test/m2/w0/notes.mjs'] },
            { name: 'w0-vision', command: process.execPath, args: ['test/m2/w0/vision.mjs'] },
            { name: 'e2e-helpers', command: process.execPath, args: ['test/m2/w0/e2e-helpers.mjs'] },
            { name: 'm2-frameworks-selftest', command: process.execPath, args: ['test/m2/integration/frameworks-selftest.mjs'] },
          ],
          { root },
        );
        if (!batch.ok) return { status: 'FAIL', durationMs: batch.durationMs, error: batch.error, metrics: { results: batch.results } };
        return { status: 'PASS', durationMs: batch.durationMs, metrics: { scriptsPassed: batch.results.length, results: batch.results } };
      },
    },
    {
      id: 'W0-PRIVACY-NATIVE',
      phase: 'W0',
      tier: TIERS.OFFLINE_WIN32_NATIVE,
      owners: ['A', 'B', 'D1'],
      name: 'W0 synthetic windowCapture privacy, preview/layout/limits, quoting',
      matrixIds: ['C-160', 'C-181', 'CFG-037', 'CFG-055', 'ENV-015', 'ENV-016', 'ENV-088', 'ENV-090', 'ENV-091', 'ENV-092'],
      async run() {
        const suitesList = ['w0-native', 'window-capture-contract'];
        const env = {
          ...process.env,
          WCU_RUN_LIVE_DESKTOP: '0',
          WCU_TEST_SUITES: suitesList.join(','),
          WINDOWS_CU_POWERSHELL: powershellCmd,
        };
        const res = runSubprocess(process.execPath, ['test/run-tests.mjs'], { cwd: root, env, timeout: 240000 });
        if (!res.ok) {
          return {
            status: 'FAIL',
            durationMs: res.durationMs,
            error: (res.stderr || res.stdout).trim().slice(-2000),
            metrics: { suites: suitesList },
          };
        }
        return {
          status: 'PASS',
          durationMs: res.durationMs,
          metrics: { suitesPassed: suitesList.length, suites: suitesList },
        };
      },
    },
    {
      id: 'M2-M1-REGRESSION',
      phase: 'M2',
      tier: TIERS.OFFLINE_ALL_OS,
      owners: ['G', 'D1', 'A', 'B', 'F'],
      name: 'Same-candidate M1 strict offline regression (pendingWiring=0, 8-workspace concurrency)',
      matrixIds: ['C-151', 'C-152', 'C-156', 'C-169', 'C-172', 'C-174', 'C-182', 'C-183'],
      async run() {
        const env = { ...process.env, WCU_RUN_LIVE_DESKTOP: '0' };
        const res = runSubprocess(
          process.execPath,
          ['test/m1-gates.mjs', '--strict', '--skip-bench', '--skip-pack-smoke', '--json'],
          { cwd: root, env, timeout: 240000 },
        );
        const parsed = tryParseJson(res.stdout);
        if (!res.ok || !parsed?.summary || parsed.summary.failed !== 0 || parsed.summary.pendingWiring !== 0) {
          const failures = parsed?.cases?.filter(item => ['FAIL', 'PENDING_WIRING'].includes(item.status))
            .map(item => `${item.id} [${item.status}] ${item.error ?? item.reason ?? ''}`).join('\n');
          return {
            status: 'FAIL',
            durationMs: res.durationMs,
            error: (failures || res.stderr || res.stdout).trim().slice(0, 6000),
            metrics: parsed?.summary ?? {},
          };
        }
        return {
          status: 'PASS',
          durationMs: res.durationMs,
          metrics: parsed.summary,
        };
      },
    },
    {
      id: 'M2-PARITY-PACK',
      phase: 'M2',
      tier: TIERS.OFFLINE_ALL_OS,
      owners: ['G', 'B', 'D1', 'A', 'D2', 'E'],
      name: 'Capability coverage, negative tests, package slots, tarball smoke and extension identity',
      matrixIds: ['C-103', 'C-104', 'C-174', 'C-177', 'C-179', 'C-180', 'C-190', 'C-191'],
      async run() {
        const t0 = performance.now();
        const parity = runSubprocess(pythonCmd, ['docs/design/tools/check_parity_coverage.py', '--expect-browser-session'], { cwd: root });
        if (!parity.ok) return { status: 'FAIL', durationMs: Math.round(performance.now() - t0), error: (parity.stderr || parity.stdout).trim() };
        const coverage = capabilityMetrics(tryParseJson(parity.stdout));

        const neg = runSubprocess(pythonCmd, ['docs/design/tools/check_parity_coverage.py', '--self-test-negatives'], { cwd: root });
        if (!neg.ok) return { status: 'FAIL', durationMs: Math.round(performance.now() - t0), error: (neg.stderr || neg.stdout).trim() };
        const negatives = capabilityMetrics(tryParseJson(neg.stdout), { negatives: true });

        const packRes = runSubprocess(process.execPath, ['scripts/check-build.mjs', '--pack'], { cwd: root });
        if (!packRes.ok) return { status: 'FAIL', durationMs: Math.round(performance.now() - t0), error: (packRes.stderr || packRes.stdout).trim() };
        const packJson = tryParseJson(packRes.stdout)?.packAudit;

        let tarballMetrics = { skipped: true };
        if (!options.skipPackSmoke) {
          const packed = await ensureSharedTarball();
          const offlineEnv = { ...process.env, WCU_RUN_LIVE_DESKTOP: '0' };
          const installRes = runSubprocess(
            process.execPath,
            ['test/install-host-fixture.mjs', '--self-test', '--tarball', packed.tarballPath],
            { cwd: root, env: offlineEnv },
          );
          if (!installRes.ok) {
            return { status: 'FAIL', durationMs: Math.round(performance.now() - t0), error: (installRes.stderr || installRes.stdout).trim() };
          }
          const npmCli =
            process.env.npm_execpath ||
            path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
          let npmExecSmoke = 'skipped';
          if (existsSync(npmCli)) {
            const smokeRes = runSubprocess(
              process.execPath,
              ['test/stdio-smoke.mjs', packed.tarballPath],
              { cwd: root, env: { ...offlineEnv, npm_execpath: npmCli } },
            );
            if (!smokeRes.ok) {
              return { status: 'FAIL', durationMs: Math.round(performance.now() - t0), error: (smokeRes.stderr || smokeRes.stdout).trim() };
            }
            npmExecSmoke = 'passed';
          }
          tarballMetrics = { filename: packed.filename, sha256: packed.sha256, sizeBytes: packed.size, npmExecSmoke };
        }

        const pendingM2Slots = (packJson?.slotRegistry?.pendingSlots || []).filter((s) => s.phase === 'M2');
        const b5Switched = Boolean(packJson?.extensionIdentity?.switched);
        const durationMs = Math.round(performance.now() - t0);

        if (pendingM2Slots.length > 0 || !b5Switched) {
          const pendingOwners = [
            ...new Set([
              ...pendingM2Slots.map((s) => s.owner),
              ...(!b5Switched ? ['B'] : []),
            ]),
          ].sort();
          return {
            status: 'PENDING_WIRING',
            wiringTarget: pendingOwners.join(','),
            durationMs,
            reason: `Baseline parity/negatives/pack/tarball PASSED; awaiting ${pendingM2Slots.length} M2 file slots, and B-5 extension identity switch.`,
            metrics: {
              ...coverage, ...negatives,
              baselineParityPackPassed: true,
              fileCount: packJson?.fileCount,
              pendingM2SlotsCount: pendingM2Slots.length,
              extensionIdentitySwitched: b5Switched,
              tarball: tarballMetrics,
            },
          };
        }

        return {
          status: 'PASS',
          durationMs,
          metrics: {
            ...coverage, ...negatives,
            fileCount: packJson?.fileCount,
            extensionIdentitySwitched: b5Switched,
            tarball: tarballMetrics,
          },
        };
      },
    },
    {
      id: 'M2-BROKER-4',
      phase: 'M2',
      tier: TIERS.OFFLINE_ALL_OS,
      owners: ['A', 'D1', 'B', 'E'],
      name: '4 zero-injection stdio frontends share one Broker and survive a hard frontend exit',
      matrixIds: ['C-075', 'C-102', 'C-103', 'C-131', 'C-171', 'C-183'],
      async run() {
        const production = await runBroker4Gate({ root });
        if (production.status !== 'PASS') return production;
        const shared = await runScriptBatch(suitesFor('browser', 'vision').filter(({ name }) => name.endsWith('-broker-domain')), { root });
        const result = batchGateResult(shared);
        return { ...result, durationMs: production.durationMs + shared.durationMs,
          metrics: { ...production.metrics, sharedDomains: shared.results } };
      },
    },
    {
      id: 'M2-NATIVE-SHARE',
      phase: 'M2',
      tier: TIERS.OFFLINE_WIN32_NATIVE,
      owners: ['A', 'B', 'D1'],
      name: 'Win32 Broker pipe ACL/identity, shared ProgressFrame helper PID, WSL2 bridge & limited fallback',
      matrixIds: ['C-075', 'C-159', 'C-161', 'C-163', 'ENV-014', 'ENV-034'],
      async run() {
        const baseline = await verifyBrokerContracts();
        if (!baseline.ok) return { status: 'FAIL', durationMs: baseline.durationMs, error: baseline.error };
        const probe = probeRequiredFiles(
          ['mcp/broker.mjs', 'mcp/broker-client.mjs', 'scripts/win-ipc-bridge.ps1', 'test/m2/native/native-share.mjs'],
          root,
        );
        if (!probe.allPresent) {
          return {
            status: 'PENDING_WIRING',
            wiringTarget: 'A,B,D1',
            reason: `Windows pipe, StopBus and native lease contracts PASSED; awaiting shared ProgressFrame and WSL2 fallback coverage (${probe.missing.join(', ')}).`,
            durationMs: baseline.durationMs,
            metrics: { baseline: baseline.results, present: probe.present, missing: probe.missing },
          };
        }
        const batch = await runScriptBatch(
          [...suitesFor('native').filter(({ name }) => name.endsWith('-native-share')),
            ...suitesFor('browser').filter(({ name }) => name.endsWith('-broker-domain')),
            { name: 'http-port-alignment', command: process.execPath, args: ['test/m2/transport/http-legacy.mjs'] }],
          { root },
        );
        if (!batch.ok) return { status: 'FAIL', durationMs: batch.durationMs, error: batch.error };
        return { status: 'PASS', durationMs: batch.durationMs, metrics: { results: batch.results } };
      },
    },
    {
      id: 'M2-LEAK-60S',
      phase: 'M2',
      tier: TIERS.OFFLINE_ALL_OS,
      owners: ['G', 'A', 'D1', 'D2', 'B', 'E', 'F'],
      name: '60s offline soak: churn, cancel, SIGKILL, TTL sweep <=10s, zero residual children/pipes/leases',
      matrixIds: ['C-075', 'C-102', 'C-185'],
      async run() {
        const baseline = await verifyBrokerContracts();
        if (!baseline.ok) return { status: 'FAIL', durationMs: baseline.durationMs, error: baseline.error };
        const result = await runLeak60sGate({ root });
        return { ...result, metrics: { ...result.metrics, brokerContracts: baseline.results } };
      },
    },
    {
      id: 'M2-VISION-WORKFLOW',
      phase: 'M2',
      tier: TIERS.OFFLINE_ALL_OS,
      owners: ['E', 'F', 'B'],
      name: 'Broker vision FIFO & exclusive workflow replay',
      matrixIds: ['C-116', 'C-121', 'C-131'],
      async run() {
        return batchGateResult(await runScriptBatch(suitesFor('vision', 'workflow', 'browser').filter(({ name }) => !name.endsWith('-b5-coexistence')), { root }));
      },
    },
    {
      id: 'M2-HTTP',
      phase: 'M2',
      tier: TIERS.OFFLINE_ALL_OS,
      owners: ['D2', 'D1', 'A'],
      name: 'Dual-era loopback Streamable HTTP: pairing, revoke cascade, SSE replay, 406 & multi-instance diagnostics',
      matrixIds: ['C-185', 'C-186', 'C-176', 'CFG-003'],
      async run() {
        const suites = suitesFor('transport');
        if (strict) for (const suite of suites) if (suite.structured) suite.env.WCU_REQUIRE_MODERN_SDK = '1';
        return batchGateResult(await runScriptBatch(suites, { root }));
      },
    },
    {
      id: 'M2-PROD-ENTRY',
      phase: 'M2',
      tier: TIERS.OFFLINE_ALL_OS,
      owners: ['G', 'D1', 'D2', 'A', 'B'],
      name: 'Zero-injection production entry (source + zero-node_modules tarball: CLI, direct stdio, HTTP)',
      matrixIds: ['C-104', 'C-123', 'C-185', 'C-186'],
      async run() {
        const core = await runScriptBatch([
          { name: 'application', command: process.execPath, args: ['test/m2/core/application.mjs'] },
          { name: 'management-security', command: process.execPath, args: ['test/m2/core/management-security.mjs'] },
        ], { root });
        if (!core.ok) return { status: 'FAIL', durationMs: core.durationMs, error: core.error };
        const packed = options.skipPackSmoke ? null : await ensureSharedTarball();
        const result = await runProdEntryGate({ root, tarballPath: packed?.tarballPath ?? null, phase: 'M2' });
        return { ...result, metrics: { ...result.metrics, coreContracts: core.results } };
      },
    },
    {
      id: 'M2-EXT-INSTALL',
      phase: 'M2',
      tier: TIERS.OFFLINE_WIN32_NATIVE,
      owners: ['B', 'D1'],
      name: 'C-104 formal auto-setup, isolated HKCU coexistence, host --probe & ENV-068 opt-out',
      matrixIds: ['C-103', 'C-104', 'C-187', 'CFG-024', 'ENV-064', 'ENV-065', 'ENV-066', 'ENV-067', 'ENV-068', 'ENV-069'],
      async run() {
        const probe = probeRequiredFiles(['mcp/browser-broker-domain.mjs', 'test/m2/browser/b5-coexistence.mjs'], root);
        if (!probe.allPresent) {
          return {
            status: 'PENDING_WIRING',
            wiringTarget: 'B,D1',
            reason: `Awaiting B-5 extension identity switch and auto-setup wiring (missing: ${probe.missing.join(', ')}).`,
            metrics: { present: probe.present, missing: probe.missing },
          };
        }
        const batch = await runScriptBatch(
          [{ name: 'm2-ext-install', command: process.execPath, args: ['test/m2/browser/b5-coexistence.mjs'] }],
          { root },
        );
        if (!batch.ok) return { status: 'FAIL', durationMs: batch.durationMs, error: batch.error };
        return { status: 'PASS', durationMs: batch.durationMs, metrics: { results: batch.results } };
      },
    },
    {
      id: 'M2-GOLDEN',
      phase: 'M2',
      tier: TIERS.OFFLINE_ALL_OS,
      owners: ['G', 'A', 'B', 'D1', 'D2'],
      name: 'Golden baseline <= +15% (stdio auto/off, legacy/modern HTTP, 5s busy desktop + 4 warmed CDP)',
      matrixIds: ['C-174', 'C-190'],
      async run() {
        if (options.skipBench) {
          return { status: 'SKIP', skipCategory: SKIP_CATEGORIES.DEVICE, reason: 'Skipped via --skip-bench' };
        }
        const args = ['test/measure-tool-context.mjs', '--compare-baseline'];
        if (strict) args.push('--enforce-latency');
        const res = runSubprocess(process.execPath, args, { cwd: root, timeout: 180000 });
        const parsed = tryParseJson(res.stdout);
        if (!res.ok) {
          return { status: 'FAIL', durationMs: res.durationMs, error: (res.stderr || res.stdout).trim(), metrics: parsed ?? {} };
        }
        const modesSuite = 'test/m2/integration/golden-modes.mjs';
        const m2ModesProbe = probeRequiredFiles(['mcp/broker.mjs', 'mcp/mcp-http.mjs', modesSuite], root);
        const baselineMetrics = { baselineGoldenPassed: true, ...goldenMetrics(parsed, { strict }) };
        if (!m2ModesProbe.allPresent) {
          return {
            status: 'PENDING_WIRING',
            wiringTarget: 'A,B,D1,D2',
            durationMs: res.durationMs,
            reason: `Baseline stdio golden benchmark PASSED (<= +15%); awaiting M2 broker/HTTP/busy-desktop modes (${m2ModesProbe.missing.join(', ')}).`,
            metrics: { ...baselineMetrics, missingM2Modules: m2ModesProbe.missing },
          };
        }
        // Up to 60 process starts, 4,200 tool calls and the busy-desktop
        // fixture. The process watchdog includes setup and cleanup. Each
        // measured mode still enforces its own 15% latency and size budget.
        const modes = runSubprocess(process.execPath, [modesSuite, ...(strict ? ['--enforce-latency'] : [])],
          { cwd: root, timeout: 420000 });
        const modeMetrics = tryParseJson(modes.stdout);
        if (!modes.ok || !modeMetrics?.passed) {
          return { status: 'FAIL', durationMs: res.durationMs + modes.durationMs, error: modes.stderr || modes.stdout,
            metrics: { ...baselineMetrics, modes: modeMetrics } };
        }
        return { status: 'PASS', durationMs: res.durationMs + modes.durationMs, metrics: { ...baselineMetrics, modes: modeMetrics } };
      },
    },
    {
      id: 'M2-NATIVE-HARD-EXIT',
      phase: 'M2',
      tier: TIERS.OFFLINE_WIN32_NATIVE,
      owners: ['A'],
      name: '4 DLL/manifest integrity, cache repair & hard-kill (SIGKILL/TerminateProcess) DPAPI clipboard recovery',
      matrixIds: ['C-159', 'C-181'],
      async run() {
        const nativeCheck = runSubprocess(
          powershellCmd,
          ['-NoProfile', '-File', 'scripts/build-native.ps1', '-Check'],
          { cwd: root },
        );
        if (!nativeCheck.ok) {
          return { status: 'FAIL', durationMs: nativeCheck.durationMs, error: (nativeCheck.stderr || nativeCheck.stdout).trim() };
        }
        const nativeJson = tryParseJson(nativeCheck.stdout);
        const probe = probeRequiredFiles(['test/m2/native/hard-exit.mjs'], root);
        if (!probe.allPresent) {
          return {
            status: 'PENDING_WIRING',
            wiringTarget: 'A',
            durationMs: nativeCheck.durationMs,
            reason: 'Native DLL integrity checkpoint PASSED; awaiting A hard-exit DPAPI recovery suite (test/m2/native/hard-exit.mjs).',
            metrics: { nativeIntegrity: nativeJson, missing: probe.missing },
          };
        }
        const batch = await runScriptBatch(
          [{ name: 'm2-hard-exit', command: process.execPath, args: ['test/m2/native/hard-exit.mjs'] }],
          { root },
        );
        if (!batch.ok) return { status: 'FAIL', durationMs: batch.durationMs, error: batch.error };
        return { status: 'PASS', durationMs: batch.durationMs, metrics: { nativeIntegrity: nativeJson, results: batch.results } };
      },
    },
    // Five expanded M2 LIVE-AUTHORIZED gates (docs/impl/workplan-m2m3.md §4–§5)
    ...[
      { id: 'M2-LIVE-DESKTOP', owners: ['A', 'D1', 'G'], name: 'Authorized live Windows desktop, hidden desktop, DPI, clipboard, Esc/Stop & 30m soak', matrixIds: ['C-064', 'C-074', 'C-075', 'C-155', 'C-159', 'C-161', 'C-163'] },
      { id: 'M2-LIVE-BROWSER', owners: ['B', 'F'], name: 'Authorized live Chrome/Edge/Brave/Chromium MV3, 4 frontends, recording/replay & downloads', matrixIds: ['C-098', 'C-099', 'C-102', 'C-103', 'C-104', 'C-105', 'C-106', 'C-107', 'C-108', 'C-115', 'C-116', 'C-121'] },
      { id: 'M2-LIVE-VISION', owners: ['E', 'A', 'D1'], name: 'Authorized live Python CPU/CUDA vision, Segoe glyphs, CJK OCR, occluded capture & anonymous discovery', matrixIds: ['C-131', 'C-132', 'C-133', 'C-134', 'C-135', 'C-136', 'C-137', 'C-138'] },
      { id: 'M2-LIVE-CLIENTS', owners: ['D1', 'D2', 'G'], name: 'Authorized live 6-client matrix, Windows/WSL2 shared brokerPid, WSLg & dual-era HTTP', matrixIds: ['C-171', 'C-176', 'C-183', 'C-185', 'C-186'] },
      { id: 'M2-LIVE-COEXIST', owners: ['A', 'B', 'D1', 'G'], name: 'Authorized live multi-client coexistence, Chrome and Edge native host registration and config migration', matrixIds: ['C-104', 'C-187'] },
    ].map(liveGate => bindLiveGate({ ...liveGate, phase: 'M2', tier: TIERS.LIVE_AUTHORIZED })),
  ];

  let selected = gates;
  if (tierFilter) {
    selected = selected.filter((g) => g.tier === tierFilter);
  }
  if (gateFilter) {
    selected = selected.filter((g) => g.id.toUpperCase() === gateFilter);
  }
  if (selected.length === 0) {
    throw new Error(`No M2 gates matched filter (gate=${options.gate ?? 'all'}, tier=${options.tier ?? 'all'})`);
  }

  try {
    const cases = [];
    for (const gate of selected) {
      const result = await executeTieredGate(gate, {
        strict,
        gateFilter,
        liveDesktopEnabled, candidateGitSha, evidence: options.evidence,
      });
      cases.push(result);
    }

    return createTieredGateReport({
      suite: 'm2-gates',
      milestone: 'M2',
      version,
      candidateGitSha,
      packageSha256: sharedTarball?.sha256 ?? null,
      entry: `node test/m2-gates.mjs${strict ? ' --strict' : ''}${gateFilter ? ` --gate=${gateFilter}` : ''}${tierFilter ? ` --tier=${tierFilter}` : ''}`,
      durationMs: performance.now() - startedAt,
      cases,
      strict,
      unexecutedEnvironmentTasks: M2_UNEXECUTED_ENVIRONMENT_TASKS,
      evidencePaths: options.out ? [path.resolve(options.out)] : [],
    });
  } finally {
    await rm(sharedStage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const opts = parseCommonGateArgs(
    process.argv.slice(2),
    'Usage: node test/m2-gates.mjs [--json|--tap] [--strict] [--tier=OFFLINE-ALL-OS|OFFLINE-WIN32-NATIVE|LIVE-AUTHORIZED] [--gate=<id>] [--evidence=<manifest.json>] [--skip-bench] [--skip-pack-smoke] [--out=<file>]',
  );
  const report = await runM2Gates(opts);
  if (opts.out) {
    await mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
    await writeFile(path.resolve(opts.out), JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  if (opts.tap) {
    process.stdout.write(formatTap(report));
  } else if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTieredReportText(report, 'M2 Gate Summary'));
  }
  process.exit(shouldFailReport(report, { strict: opts.strict }) ? 1 : 0);
}
