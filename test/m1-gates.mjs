// One-command M1 Acceptance Gate Orchestrator (W6)
// Runs parity, negative schema parity, pack hygiene, offline tarball smoke,
// standalone startup/discovery/protocol compatibility, client matrix, concurrency
// stress & fault-injection suites, golden benchmark, and auto-discovers W1-W5
// M1 workflow gates. Safe for parallel development: zero real desktop input
// unless WCU_RUN_LIVE_DESKTOP=1.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  LIVE_DESKTOP_SKIP_REASON,
  REPO_ROOT,
  capabilityMetrics,
  cleanTestEnv,
  createGateReport,
  formatTap,
  goldenMetrics,
  isLiveDesktopEnabled,
  readPackageVersion,
  shouldFailReport,
} from './e2e/concurrency-harness.mjs';

const WORKFLOW_GATES = [
  { id: 'G-W1-CONFIG', owner: 'W1', script: 'test/m1-config.mjs', matrixIds: ['C-182', 'C-184'] },
  { id: 'G-W1-APPROVAL', owner: 'W1', script: 'test/m1-approval.mjs', matrixIds: ['C-169', 'C-170'] },
  { id: 'G-W1-CONTROL', owner: 'W1', script: 'test/m1-control.mjs', matrixIds: ['C-176', 'C-183', 'C-186'] },
  { id: 'G-W2-DESKTOP-LEASE', owner: 'W2', script: 'test/m1-desktop-lease.mjs', matrixIds: ['C-054', 'C-060', 'C-074', 'C-156'] },
  { id: 'G-W2-STOP-GEN', owner: 'W2', script: 'test/m1-stop-generation.mjs', matrixIds: ['C-151', 'C-152', 'C-153', 'C-154'] },
  { id: 'G-W3-BROWSER-WS', owner: 'W3', script: 'test/m1-browser-workspaces.mjs', matrixIds: ['C-079', 'C-083'] },
  { id: 'G-W3-BROWSER-RES', owner: 'W3', script: 'test/m1-browser-resources.mjs', matrixIds: ['C-080', 'C-085'] },
  { id: 'G-W4-SHARED-STATE', owner: 'W4', script: 'test/m1-shared-state.mjs', matrixIds: ['C-119', 'C-169', 'C-170'] },
  { id: 'G-W4-WORKFLOW-STATE', owner: 'W4', script: 'test/m1-workflow-state.mjs', matrixIds: ['C-113', 'C-114', 'C-115', 'C-117', 'C-118', 'C-121', 'C-123', 'C-124', 'C-129'] },
  { id: 'G-W4-WORKFLOW-CLAIMS', owner: 'W4', script: 'test/m1-workflow-claims.mjs', matrixIds: ['C-113', 'C-115'] },
  { id: 'G-W5-PROTOCOL', owner: 'W5', script: 'test/m1-protocol.mjs', matrixIds: ['C-172', 'C-173', 'C-174', 'C-175'] },
  { id: 'G-W5-ROUTING', owner: 'W5', script: 'test/m1-target-routing.mjs', matrixIds: ['C-002', 'C-004', 'C-018', 'C-022', 'C-025'] },
];

function parseArgs(argv) {
  const opts = {
    json: false,
    tap: false,
    strict: false,
    skipBench: false,
    skipPackSmoke: false,
    gate: null,
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--tap') opts.tap = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--skip-bench') opts.skipBench = true;
    else if (arg === '--skip-pack-smoke') opts.skipPackSmoke = true;
    else if (arg.startsWith('--gate=')) opts.gate = arg.slice('--gate='.length);
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length);
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node test/m1-gates.mjs [--json|--tap] [--strict] [--skip-bench] [--skip-pack-smoke] [--gate=<id>] [--out=<file>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function runSubprocess(command, args, { env = process.env, timeout = 120000, cwd = REPO_ROOT } = {}) {
  const t0 = performance.now();
  const res = spawnSync(command, args, {
    cwd,
    env,
    windowsHide: true,
    encoding: 'utf8',
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
  const durationMs = Math.round((performance.now() - t0) * 100) / 100;
  return {
    ok: !res.error && res.status === 0,
    exitCode: res.status,
    stdout: res.stdout || '',
    stderr: (res.stderr || '') + (res.error ? `\n${res.error.message}` : ''),
    durationMs,
  };
}

function tryParseJson(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      if (!line.trim().startsWith('{')) continue;
      try {
        return JSON.parse(line);
      } catch {}
    }
    return null;
  }
}

function packTarballTo(destDir) {
  const npmCli =
    process.env.npm_execpath ||
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const res = existsSync(npmCli)
    ? runSubprocess(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', destDir])
    : runSubprocess('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', destDir]);
  if (!res.ok) {
    throw new Error(res.stderr.trim() || 'npm pack failed');
  }
  const parsed = JSON.parse(res.stdout);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  return {
    tarballPath: path.join(destDir, entry.filename),
    filename: entry.filename,
    size: entry.size,
  };
}

export async function runM1Gates(options = {}) {
  const startedAt = performance.now();
  const version = await readPackageVersion();
  const strict = Boolean(options.strict);
  const gateFilter = options.gate ? options.gate.toUpperCase() : null;
  const pythonCmd = process.env.PYTHON || 'python';

  const gates = [
    {
      id: 'G-PARITY',
      name: 'M1 tool schemas and capability matrix coverage',
      matrixIds: ['C-174', 'C-175', 'C-190'],
      async run() {
        const args = ['docs/design/tools/check_parity_coverage.py', '--expect-browser-session'];
        const res = runSubprocess(pythonCmd, args);
        if (!res.ok) return { status: 'FAIL', error: (res.stderr || res.stdout).trim(), durationMs: res.durationMs };
        return { status: 'PASS', durationMs: res.durationMs, metrics: capabilityMetrics(tryParseJson(res.stdout)) };
      },
    },
    {
      id: 'G-PARITY-NEG',
      name: 'Schema and capability matrix negative tests',
      matrixIds: ['C-174', 'C-190'],
      async run() {
        const res = runSubprocess(pythonCmd, ['docs/design/tools/check_parity_coverage.py', '--self-test-negatives']);
        if (!res.ok) return { status: 'FAIL', error: (res.stderr || res.stdout).trim(), durationMs: res.durationMs };
        const parsed = tryParseJson(res.stdout);
        return { status: 'PASS', durationMs: res.durationMs, metrics: capabilityMetrics(parsed, { negatives: true }) };
      },
    },
    {
      id: 'G-PACK',
      name: 'Native DLL integrity, npm pack hygiene, zero-dep static graph & license audit',
      matrixIds: ['C-177', 'C-179', 'C-180', 'C-191'],
      async run() {
        const res = runSubprocess(process.execPath, ['scripts/check-build.mjs', '--pack']);
        if (!res.ok) return { status: 'FAIL', error: (res.stderr || res.stdout).trim(), durationMs: res.durationMs };
        const parsed = tryParseJson(res.stdout);
        return { status: 'PASS', durationMs: res.durationMs, metrics: parsed?.packAudit ?? {} };
      },
    },
    {
      id: 'G-TARBALL-SMOKE',
      name: 'Offline tarball extraction (zero node_modules) & stdio smoke verification',
      matrixIds: ['C-172', 'C-177', 'C-179'],
      async run() {
        if (options.skipPackSmoke) {
          return { status: 'SKIP', reason: 'Skipped via --skip-pack-smoke' };
        }
        const stage = await mkdtemp(path.join(os.tmpdir(), 'wcu-m1-tarball-'));
        const t0 = performance.now();
        try {
          const packed = packTarballTo(stage);
          const installRes = runSubprocess(process.execPath, [
            'test/install-host-fixture.mjs',
            '--self-test',
            '--tarball',
            packed.tarballPath,
          ]);
          if (!installRes.ok) {
            return {
              status: 'FAIL',
              error: (installRes.stderr || installRes.stdout).trim(),
              durationMs: Math.round(performance.now() - t0),
            };
          }
          let npmExecSmoke = 'skipped (npm_execpath unavailable)';
          const npmCli =
            process.env.npm_execpath ||
            path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
          if (existsSync(npmCli)) {
            const smokeRes = runSubprocess(
              process.execPath,
              ['test/stdio-smoke.mjs', packed.tarballPath],
              { env: { ...process.env, npm_execpath: npmCli } },
            );
            if (!smokeRes.ok) {
              return {
                status: 'FAIL',
                error: (smokeRes.stderr || smokeRes.stdout).trim(),
                durationMs: Math.round(performance.now() - t0),
              };
            }
            npmExecSmoke = 'passed';
          }
          return {
            status: 'PASS',
            durationMs: Math.round(performance.now() - t0),
            metrics: { tarball: packed.filename, sizeBytes: packed.size, npmExecSmoke },
          };
        } finally {
          await rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
        }
      },
    },
    {
      id: 'G-BUNDLE',
      name: 'Standalone bundle startup (zero node_modules, Node & Electron Node-mode)',
      matrixIds: ['C-172', 'C-179'],
      async run() {
        const res = runSubprocess(process.execPath, ['test/bundle-startup.mjs']);
        if (!res.ok) return { status: 'FAIL', error: (res.stderr || res.stdout).trim(), durationMs: res.durationMs };
        const parsed = tryParseJson(res.stdout);
        return {
          status: 'PASS',
          durationMs: res.durationMs,
          metrics: { runtimesTested: parsed?.results?.map((r) => r.runtime) ?? [] },
        };
      },
    },
    {
      id: 'G-DISCOVERY',
      name: 'Standalone package entry, 28/12/1/custom presets & 6 Wiki resource discovery',
      matrixIds: ['C-174', 'C-175', 'C-177'],
      async run() {
        const res = runSubprocess(process.execPath, ['test/host-client-discovery.mjs']);
        if (!res.ok) return { status: 'FAIL', error: (res.stderr || res.stdout).trim(), durationMs: res.durationMs };
        const parsed = tryParseJson(res.stdout);
        return { status: 'PASS', durationMs: res.durationMs, metrics: parsed?.presets ?? {} };
      },
    },
    {
      id: 'G-PEER-COMPAT',
      name: 'Multi-client MCP protocol negotiation & dual framing (NDJSON + Content-Length)',
      matrixIds: ['C-172', 'C-173'],
      async run() {
        const args = ['test/peer-compatibility.mjs'];
        if (strict) args.push('--strict');
        const res = runSubprocess(process.execPath, args);
        const parsed = tryParseJson(res.stdout);
        if (!res.ok) {
          return {
            status: 'FAIL',
            error: (res.stderr || res.stdout).trim(),
            durationMs: res.durationMs,
            metrics: parsed ?? {},
          };
        }
        return {
          status: 'PASS',
          durationMs: res.durationMs,
          metrics: {
            contentLengthFraming: parsed?.contentLengthFraming,
            supports20251125: parsed?.supports20251125,
            modernAdapterPresent: parsed?.modernAdapterPresent,
            pendingWiringCount: parsed?.pendingWiring?.length ?? 0,
          },
        };
      },
    },
    {
      id: 'G-CLIENT-MATRIX',
      name: 'Stdio protocol clients and product configuration fixtures',
      matrixIds: ['C-172', 'C-173', 'C-174', 'C-175', 'C-177'],
      async run() {
        const args = ['test/m1-client-matrix.mjs', '--json'];
        if (strict) args.push('--strict');
        const res = runSubprocess(process.execPath, args);
        const parsed = tryParseJson(res.stdout);
        if (!res.ok || !parsed?.summary || parsed.summary.failed !== 0 || !parsed.cases?.some(item => item.status === 'PASS')) {
          return {
            status: 'FAIL',
            error: (res.stderr || res.stdout).trim(),
            durationMs: res.durationMs,
            metrics: parsed?.summary ?? {},
          };
        }
        return {
          status: 'PASS',
          durationMs: res.durationMs,
          metrics: parsed?.summary ?? {},
        };
      },
    },
    {
      id: 'G-CONCURRENCY',
      name: 'Concurrency simulations and isolated stdio scenarios',
      matrixIds: ['C-151', 'C-152', 'C-156', 'C-169', 'C-172', 'C-174'],
      async run() {
        const args = ['test/e2e/m1-concurrency-scenarios.mjs', '--json'];
        if (strict) args.push('--strict');
        const res = runSubprocess(process.execPath, args);
        const parsed = tryParseJson(res.stdout);
        if (!res.ok || !parsed?.summary || parsed.summary.failed !== 0 || !parsed.cases?.some(item => item.status === 'PASS')) {
          return {
            status: 'FAIL',
            error: (res.stderr || res.stdout).trim(),
            durationMs: res.durationMs,
            metrics: parsed?.summary ?? {},
          };
        }
        return {
          status: 'PASS',
          durationMs: res.durationMs,
          metrics: parsed?.summary ?? {},
        };
      },
    },
    {
      id: 'G-GOLDEN-BENCH',
      name: 'Golden baseline: 10 cold starts median, 5 x 50 warmed calls combined p95, UTF-8 schema size (<= +15%)',
      matrixIds: ['C-174', 'C-190'],
      async run() {
        if (options.skipBench) {
          return { status: 'SKIP', reason: 'Skipped via --skip-bench' };
        }
        const args = ['test/measure-tool-context.mjs', '--compare-baseline'];
        if (strict) args.push('--enforce-latency');
        const res = runSubprocess(process.execPath, args);
        const parsed = tryParseJson(res.stdout);
        if (!res.ok) {
          return {
            status: 'FAIL',
            error: (res.stderr || res.stdout).trim(),
            durationMs: res.durationMs,
            metrics: parsed ?? {},
          };
        }
        return {
          status: 'PASS',
          durationMs: res.durationMs,
          metrics: goldenMetrics(parsed, { strict }),
        };
      },
    },
    // Auto-discovered W1-W5 workflow acceptance gates from docs/impl/workplan.md
    ...WORKFLOW_GATES.map((wf) => ({
      id: wf.id,
      name: `${wf.owner} workflow acceptance gate (${wf.script})`,
      matrixIds: wf.matrixIds,
      async run() {
        const fullPath = path.join(REPO_ROOT, wf.script);
        if (!existsSync(fullPath)) {
          return {
            status: 'PENDING_WIRING',
            wiringTarget: wf.owner,
            reason: `${wf.script} not yet present (awaiting ${wf.owner} merge).`,
          };
        }
        const isoTemp = await mkdtemp(path.join(os.tmpdir(), `wcu-${wf.id.toLowerCase()}-`));
        try {
          // Keep an explicit shell override. Supplying one by default would
          // disable the packaged native entry points in every workflow.
          const env = cleanTestEnv(process.env, {
            TEMP: isoTemp,
            TMP: isoTemp,
            WCU_DATA_DIR: isoTemp,
          });
          const res = runSubprocess(process.execPath, [wf.script], { env, timeout: 180000 });
          if (!res.ok) {
            return {
              status: 'FAIL',
              error: (tryParseJson(res.stderr)?.error || (res.stderr || res.stdout).trim()).slice(0, 3000),
              durationMs: res.durationMs,
            };
          }
          return {
            status: 'PASS',
            durationMs: res.durationMs,
            metrics: tryParseJson(res.stdout) ?? { exitCode: 0 },
          };
        } finally {
          await rm(isoTemp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
        }
      },
    })),
    {
      id: 'G-LIVE-HEALTH',
      name: 'Read-only Windows health in direct and quiet modes (opt-in)',
      matrixIds: ['C-054'],
      async run() {
        if (!isLiveDesktopEnabled()) {
          return { status: 'SKIP', reason: LIVE_DESKTOP_SKIP_REASON };
        }
        const res = runSubprocess(process.execPath, [
          'test/e2e/m1-concurrency-scenarios.mjs',
          '--scenario=M1-LIVE-01',
          '--json',
        ]);
        const scenario = tryParseJson(res.stdout)?.cases?.find(item => item.id === 'M1-LIVE-01');
        if (!res.ok || !scenario) return { status: 'FAIL', error: (res.stderr || res.stdout).trim(), durationMs: res.durationMs };
        return { status: scenario.status, durationMs: res.durationMs, metrics: scenario.metrics, reason: scenario.reason };
      },
    },
  ];

  const selected = gateFilter ? gates.filter((g) => g.id.toUpperCase() === gateFilter) : gates;
  if (selected.length === 0) {
    throw new Error(`Unknown --gate=${options.gate}`);
  }

  const cases = [];
  for (const gate of selected) {
    const t0 = performance.now();
    try {
      const outcome = await gate.run();
      cases.push({
        id: gate.id,
        name: gate.name,
        matrixIds: gate.matrixIds,
        status: outcome.status,
        durationMs: outcome.durationMs ?? Math.round((performance.now() - t0) * 100) / 100,
        ...(outcome.wiringTarget ? { wiringTarget: outcome.wiringTarget } : {}),
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(outcome.metrics ? { metrics: outcome.metrics } : {}),
      });
    } catch (error) {
      cases.push({
        id: gate.id,
        name: gate.name,
        matrixIds: gate.matrixIds,
        status: 'FAIL',
        durationMs: Math.round((performance.now() - t0) * 100) / 100,
        error: error?.message || String(error),
      });
    }
  }

  return createGateReport({
    suite: 'm1-gates',
    version,
    matrixIds: selected.flatMap((g) => g.matrixIds),
    durationMs: performance.now() - startedAt,
    cases,
    extra: {
      mode: strict ? 'strict' : 'infra',
      unexecutedEnvironmentTasks: [
        'Interactive Windows input, clipboard, and hidden-desktop acceptance',
        'Windows + WSL2 mixed multi-process acceptance (requires active WSL2 distro with interop)',
        'Real external GUI client acceptance (Claude Desktop, Cursor, Antigravity, Codex, Gemini CLI)',
        '30-minute soak stress & resource leak verification (post W1-W5 merge)',
      ],
    },
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const opts = parseArgs(process.argv.slice(2));
  const report = await runM1Gates(opts);
  if (opts.out) {
    await mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
    await writeFile(path.resolve(opts.out), JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  if (opts.tap) {
    process.stdout.write(formatTap(report));
  } else if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const c of report.cases) {
      const detail = c.reason ? ` (${c.reason})` : c.error ? ` -> ${c.error.split(/\r?\n/)[0]}` : '';
      console.log(`[${c.status}] ${c.id.padEnd(19)} ${c.name} (${c.durationMs}ms)${detail}`);
    }
    console.log(
      `\nM1 Gate Summary [${report.mode}]: total=${report.summary.total} passed=${report.summary.passed} failed=${report.summary.failed} skipped=${report.summary.skipped} pendingWiring=${report.summary.pendingWiring} (${report.durationMs}ms)`,
    );
  }
  process.exit(shouldFailReport(report, { strict: opts.strict }) ? 1 : 0);
}
