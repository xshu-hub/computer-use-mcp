// Shared three-tier M2/M3 gate runner primitives (Workflow G).
// Implements the three-tier model from docs/impl/workplan-m2m3.md §4:
//   - OFFLINE-ALL-OS
//   - OFFLINE-WIN32-NATIVE
//   - LIVE-AUTHORIZED
// Plus structured skip categories (device / account / platform / not-authorized),
// candidate SHA & package SHA-256 tracking, and explicit unexecuted environment task lists.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  REPO_ROOT,
  detectEnvironment,
  formatTap,
  isLiveDesktopEnabled,
  readPackageVersion,
  shouldFailReport,
  summarizeCases,
} from '../../e2e/concurrency-harness.mjs';

export { REPO_ROOT, formatTap, isLiveDesktopEnabled, readPackageVersion, shouldFailReport };

export const TIERS = Object.freeze({
  OFFLINE_ALL_OS: 'OFFLINE-ALL-OS',
  OFFLINE_WIN32_NATIVE: 'OFFLINE-WIN32-NATIVE',
  LIVE_AUTHORIZED: 'LIVE-AUTHORIZED',
});

export const SKIP_CATEGORIES = Object.freeze({
  DEVICE: 'device',
  ACCOUNT: 'account',
  PLATFORM: 'platform',
  NOT_AUTHORIZED: 'not-authorized',
});

export function getCandidateGitSha(root = REPO_ROOT) {
  const res = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 10000,
  });
  if (res.error || res.status !== 0) return 'unknown';
  return res.stdout.trim();
}

export async function hashFileSha256(filePath) {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

export function runSubprocess(command, args, { env = process.env, timeout = 120000, cwd = REPO_ROOT } = {}) {
  const t0 = performance.now();
  const res = spawnSync(command, args, {
    cwd,
    env,
    windowsHide: true,
    encoding: 'utf8',
    timeout,
    maxBuffer: 12 * 1024 * 1024,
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

export function tryParseJson(text) {
  const trimmed = String(text || '').trim();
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

export async function packTarballTo(destDir, root = REPO_ROOT) {
  const npmCli =
    process.env.npm_execpath ||
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const res = existsSync(npmCli)
    ? runSubprocess(
        process.execPath,
        [npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', destDir],
        { cwd: root },
      )
    : runSubprocess('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', destDir], { cwd: root });
  if (!res.ok) {
    throw new Error(res.stderr.trim() || 'npm pack failed');
  }
  const parsed = JSON.parse(res.stdout);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  const tarballPath = path.join(destDir, entry.filename);
  const sha256 = await hashFileSha256(tarballPath);
  return {
    tarballPath,
    filename: entry.filename,
    size: entry.size,
    sha256,
  };
}

export function probeRequiredFiles(relPaths, root = REPO_ROOT) {
  const present = [];
  const missing = [];
  for (const rel of relPaths) {
    if (existsSync(path.join(root, rel))) present.push(rel);
    else missing.push(rel);
  }
  return {
    allPresent: missing.length === 0,
    present,
    missing,
  };
}

export async function executeTieredGate(gate, context) {
  const t0 = performance.now();
  const tier = gate.tier;
  const wiring = tier === TIERS.LIVE_AUTHORIZED ? (gate.inspect?.() ?? { implemented: false }) : null;
  const liveAuthorized = context.liveDesktopEnabled && context.gateFilter === gate.id.toUpperCase();

  if (tier === TIERS.LIVE_AUTHORIZED && !liveAuthorized) {
    return {
      id: gate.id,
      gateId: gate.id,
      phase: gate.phase,
      tier,
      owners: gate.owners || [],
      name: gate.name,
      matrixIds: gate.matrixIds || [],
      ...(wiring ? { wiring, executionRequested: liveAuthorized } : {}),
      status: 'SKIP',
      skipCategory: SKIP_CATEGORIES.NOT_AUTHORIZED,
      reason: `SKIP/not-authorized: requires explicit user authorization (WCU_RUN_LIVE_DESKTOP=1 and --gate=${gate.id}).`,
      durationMs: 0,
    };
  }

  if (tier === TIERS.OFFLINE_WIN32_NATIVE && process.platform !== 'win32') {
    return {
      id: gate.id,
      gateId: gate.id,
      phase: gate.phase,
      tier,
      owners: gate.owners || [],
      name: gate.name,
      matrixIds: gate.matrixIds || [],
      ...(wiring ? { wiring, executionRequested: liveAuthorized } : {}),
      status: 'SKIP',
      skipCategory: SKIP_CATEGORIES.PLATFORM,
      reason: `Skipped on platform=${process.platform} (${TIERS.OFFLINE_WIN32_NATIVE} requires win32).`,
      durationMs: 0,
    };
  }

  try {
    if (wiring && !wiring.implemented) throw Error('LIVE_GATE_UNWIRED: ' + gate.id);
    const outcome = await gate.run(context);
    if (wiring && !['PASS', 'FAIL'].includes(outcome?.status)) throw Error('LIVE_GATE_INCOMPLETE: ' + gate.id);
    return {
      id: gate.id,
      gateId: gate.id,
      phase: gate.phase,
      tier,
      owners: gate.owners || [],
      name: gate.name,
      matrixIds: gate.matrixIds || [],
      ...(wiring ? { wiring, executionRequested: liveAuthorized } : {}),
      status: outcome.status,
      durationMs: outcome.durationMs ?? Math.round((performance.now() - t0) * 100) / 100,
      ...(outcome.skipCategory ? { skipCategory: outcome.skipCategory } : {}),
      ...(outcome.wiringTarget ? { wiringTarget: outcome.wiringTarget } : {}),
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(outcome.metrics ? { metrics: outcome.metrics } : {}),
      ...(outcome.evidencePaths ? { evidencePaths: outcome.evidencePaths } : {}),
    };
  } catch (error) {
    return {
      id: gate.id,
      gateId: gate.id,
      phase: gate.phase,
      tier,
      owners: gate.owners || [],
      name: gate.name,
      matrixIds: gate.matrixIds || [],
      ...(wiring ? { wiring, executionRequested: liveAuthorized } : {}),
      status: 'FAIL',
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      error: error?.message || String(error),
    };
  }
}

export function summarizeByTier(cases) {
  const byTier = {};
  for (const tierName of Object.values(TIERS)) {
    byTier[tierName] = summarizeCases(cases.filter((c) => c.tier === tierName));
  }
  const skipByCategory = {
    [SKIP_CATEGORIES.DEVICE]: 0,
    [SKIP_CATEGORIES.ACCOUNT]: 0,
    [SKIP_CATEGORIES.PLATFORM]: 0,
    [SKIP_CATEGORIES.NOT_AUTHORIZED]: 0,
  };
  for (const item of cases) {
    if (item.status === 'SKIP') {
      const cat = item.skipCategory || SKIP_CATEGORIES.DEVICE;
      skipByCategory[cat] = (skipByCategory[cat] || 0) + 1;
    }
  }
  return { byTier, skipByCategory };
}

export function createTieredGateReport({
  suite,
  milestone,
  version,
  candidateGitSha,
  packageSha256 = null,
  entry,
  durationMs,
  cases,
  strict,
  unexecutedEnvironmentTasks = [],
  evidencePaths = [],
  extra = {},
}) {
  const summary = summarizeCases(cases);
  const { byTier, skipByCategory } = summarizeByTier(cases);
  const pendingGates = cases
    .filter((c) => c.status === 'PENDING_WIRING')
    .map((c) => ({
      gateId: c.gateId,
      tier: c.tier,
      wiringTarget: c.wiringTarget || c.owners.join(','),
      reason: c.reason || '',
    }));

  return {
    schemaVersion: 2,
    suite,
    milestone,
    version,
    mode: strict ? 'strict' : 'infra',
    candidateGitSha,
    packageSha256,
    entry,
    matrixIds: [...new Set(cases.flatMap((c) => c.matrixIds || []))].sort(),
    environment: detectEnvironment(),
    durationMs: Math.round(durationMs),
    summary: {
      ...summary,
      byTier,
      skipByCategory,
    },
    pendingGates,
    liveInventory: cases.filter(item => item.wiring).map(({ id, wiring, executionRequested, status }) =>
      ({ id, ...wiring, executionRequested, status })),
    unexecutedEnvironmentTasks: unexecutedEnvironmentTasks.flatMap(task => {
      const record = cases.find(item => item.id === task.gateId);
      if (record?.status === 'PASS') return [];
      return [{ ...task, category: record?.skipCategory ?? (record ? 'failed' : 'not-selected') }];
    }),
    evidencePaths: [...new Set([...evidencePaths, ...cases.flatMap(c => c.evidencePaths ?? [])])],
    cases,
    ...extra,
  };
}

export function formatTieredReportText(report, title) {
  const lines = [];
  for (const c of report.cases) {
    const tag = `[${c.status}]`.padEnd(16);
    const tierTag = `[${c.tier}]`.padEnd(22);
    const detail = c.reason
      ? ` (${c.reason})`
      : c.error
        ? ` -> ${c.error.split(/\r?\n/)[0]}`
        : '';
    lines.push(`${tag} ${c.gateId.padEnd(22)} ${tierTag} ${c.name} (${c.durationMs}ms)${detail}`);
  }
  lines.push('');
  lines.push(
    `${title} [${report.mode}] (sha=${report.candidateGitSha.slice(0, 7)}${report.packageSha256 ? ` pkg=${report.packageSha256.slice(0, 12)}` : ''}): total=${report.summary.total} passed=${report.summary.passed} failed=${report.summary.failed} skipped=${report.summary.skipped} pendingWiring=${report.summary.pendingWiring} (${report.durationMs}ms)`,
  );
  for (const [tierName, stats] of Object.entries(report.summary.byTier)) {
    if (stats.total === 0) continue;
    lines.push(
      `  Tier ${tierName.padEnd(21)}: total=${stats.total} passed=${stats.passed} failed=${stats.failed} skipped=${stats.skipped} pendingWiring=${stats.pendingWiring}`,
    );
  }
  if (report.pendingGates.length > 0) {
    lines.push('Pending Wiring:');
    for (const item of report.pendingGates) {
      lines.push(`  - ${item.gateId} [${item.wiringTarget}]: ${item.reason}`);
    }
  }
  if (report.unexecutedEnvironmentTasks.length > 0) {
    lines.push('Unexecuted Environment Tasks:');
    for (const task of report.unexecutedEnvironmentTasks) {
      const cat = typeof task === 'string' ? 'device' : task.category;
      const desc = typeof task === 'string' ? task : `${task.gateId ? `${task.gateId}: ` : ''}${task.task}`;
      lines.push(`  - [${cat}] ${desc}`);
    }
  }
  return lines.join('\n');
}

export function parseCommonGateArgs(argv, usage) {
  const opts = {
    json: false,
    tap: false,
    strict: false,
    skipBench: false,
    skipPackSmoke: false,
    gate: null,
    tier: null,
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--tap') opts.tap = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--skip-bench') opts.skipBench = true;
    else if (arg === '--skip-pack-smoke') opts.skipPackSmoke = true;
    else if (arg.startsWith('--gate=') || arg === '--gate') {
      if (opts.gate !== null) throw new Error('Only one --gate may be selected');
      opts.gate = arg === '--gate' ? argv[++i] : arg.slice('--gate='.length);
      if (!opts.gate || opts.gate.startsWith('-')) throw new Error('Expected one gate ID');
    }
    else if (arg.startsWith('--evidence=') || arg === '--evidence') {
      if (opts.evidence) throw new Error('Only one --evidence manifest may be supplied');
      opts.evidence = arg === '--evidence' ? argv[++i] : arg.slice('--evidence='.length);
      if (!opts.evidence || opts.evidence.startsWith('-')) throw new Error('Expected evidence file');
    }
    else if (arg.startsWith('--tier=')) opts.tier = arg.slice('--tier='.length);
    else if (arg === '--tier' && argv[i + 1]) opts.tier = argv[++i];
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length);
    else if (arg === '--help' || arg === '-h') {
      console.log(usage);
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (opts.evidence && !/^M[23]-LIVE-/i.test(opts.gate ?? '')) throw Error('--evidence requires a live --gate');
  if (opts.tier && !Object.values(TIERS).includes(opts.tier)) {
    throw new Error(`Unknown --tier=${opts.tier} (expected ${Object.values(TIERS).join(', ')})`);
  }
  return opts;
}
