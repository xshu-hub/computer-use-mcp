// 60-second offline leak gate framework for M2-LEAK-60S (Workflow G).
// Implements docs/impl/workplan-m2m3.md §4 (M2-LEAK-60S):
//   - Sustains real child processes & loopback workloads for >= 60s
//     (connect/disconnect, category isolation, expiry/cancel, random frontend SIGKILL,
//     re-election, quota saturation).
//   - Stops admission, waits through full TTL sweep window (two <= 5s cycles, <= 10s),
//     executes explicit same-user shutdown, and diffs OS + directory snapshots.
//   - Strictly requires ZERO: orphan child PIDs, sockets/pipes, active sessions,
//     leftover tickets/tokens, leftover temp contexts, and stale target leases.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { REPO_ROOT, probeRequiredFiles, runSubprocess, tryParseJson } from './gate-lib.mjs';

export const LEAK_60S_REQUIRED_MODULES = Object.freeze([
  'mcp/broker.mjs',
  'mcp/app-runtime.mjs',
  'mcp/mcp-http.mjs',
]);

export const DEFAULT_SOAK_MS = 60_000;
export const DEFAULT_SWEEP_WINDOW_MS = 10_000;
export const DEFAULT_SWEEP_INTERVAL_MS = 5_000;

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'EPERM') return true;
    return false;
  }
}

async function listFilesRecursive(dirPath, baseDir = dirPath) {
  if (!dirPath || !existsSync(dirPath)) return [];
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    const rel = path.relative(baseDir, full).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      out.push({ rel, kind: 'dir' });
      out.push(...(await listFilesRecursive(full, baseDir)));
    } else {
      out.push({ rel, kind: 'file' });
    }
  }
  return out;
}

async function isIdleNativeDesktopLedger(file) {
  try {
    const state = JSON.parse(await readFile(file, 'utf8'));
    // The native coordinator persists monotonic generations across elections. Any
    // ownership, queued work, recovery marker or unknown state is still residue.
    return state?.schemaVersion === 1 &&
      Object.keys(state).every(key => ['schemaVersion', 'queue', 'leaseGeneration', 'writeGeneration', 'interrupted'].includes(key)) &&
      Array.isArray(state.queue) && state.queue.length === 0 &&
      [state.leaseGeneration, state.writeGeneration].every(value => value === undefined || Number.isSafeInteger(value) && value >= 0) &&
      (state.interrupted === undefined || state.interrupted === false);
  } catch { return false; }
}

export async function captureLeakSnapshot({
  controlDir = null,
  dataDir = null,
  trackedPids = [],
  trackedChildren = [],
  queryActiveState = null,
  allowedPersistentFiles = new Set([
    'broker/frontend.key',
    'broker-generation.json',
    'http-pairings.json',
    'config.json',
    'settings.json',
  ]),
} = {}) {
  // Children tracked by ChildProcess handle are provably dead once Node records exitCode/signalCode,
  // avoiding false positives from aggressive Windows PID reuse over a 60s soak.
  const aliveFromChildren = trackedChildren
    .filter((child) => child && Number.isInteger(child.pid) && child.exitCode === null && child.signalCode === null && isPidAlive(child.pid))
    .map((child) => child.pid);
  const aliveFromRawPids = [...new Set(trackedPids)].filter((pid) => isPidAlive(pid));
  const orphanChildPids = [...new Set([...aliveFromChildren, ...aliveFromRawPids])];
  // Broker paths use native long names. TEMP on a Windows runner may be
  // an 8.3 alias of the same directory. Canonicalize the two roots before
  // matching the already checked idle ledger across the two traversals.
  if (controlDir && existsSync(controlDir)) controlDir = await realpath(controlDir);
  if (dataDir && existsSync(dataDir)) dataDir = await realpath(dataDir);
  const controlEntries = await listFilesRecursive(controlDir);
  const dataEntries = await listFilesRecursive(dataDir);

  const orphanSocketsOrPipes = [];
  const leftoverTicketsOrTokens = [];
  const leftoverTempContexts = [];
  const staleTargetLeases = [];
  const idleCoordinatorFiles = new Set();

  for (const { rel, kind } of controlEntries) {
    if (kind === 'dir') continue;
    if (allowedPersistentFiles.has(rel)) continue;
    if (/^computer-use-mcp-control-[a-f0-9]{32}\/desktop-lease\.json$/.test(rel) &&
        await isIdleNativeDesktopLedger(path.resolve(controlDir, rel))) {
      idleCoordinatorFiles.add(path.resolve(controlDir, rel));
      continue;
    }
    const base = path.posix.basename(rel);
    if (/\.(?:sock|pipe)$/i.test(base) || /^(?:control-|instance-|broker-ready)/.test(base) && base.endsWith('.json')) {
      orphanSocketsOrPipes.push(`control/${rel}`);
    } else if (/\.(?:token|ticket|lock)$/i.test(base) || /(?:token|ticket|ref|pending)/i.test(base)) {
      leftoverTicketsOrTokens.push(`control/${rel}`);
    } else if (/(?:temp-context|ephemeral|workspace-tmp)/i.test(rel)) {
      leftoverTempContexts.push(`control/${rel}`);
    } else if (/(?:lease|replay-lease|target-lease)/i.test(rel)) {
      staleTargetLeases.push(`control/${rel}`);
    }
  }

  for (const { rel, kind } of dataEntries) {
    if (kind === 'dir') continue;
    if (allowedPersistentFiles.has(rel) || idleCoordinatorFiles.has(path.resolve(dataDir, rel))) continue;
    const base = path.posix.basename(rel);
    if (/(?:temp-context|ephemeral|workspace-tmp)/i.test(rel)) {
      leftoverTempContexts.push(`data/${rel}`);
    } else if (/(?:lease|replay-lease|target-lease)/i.test(rel)) {
      staleTargetLeases.push(`data/${rel}`);
    } else if (/(?:workflow-ref|delete-token|pending-consent)/i.test(base)) {
      leftoverTicketsOrTokens.push(`data/${rel}`);
    }
  }

  const activeState = queryActiveState ? (await queryActiveState()) || {} : {};
  const activeSessions = Number(activeState.activeSessions ?? 0);
  if (Array.isArray(activeState.orphanSocketsOrPipes)) orphanSocketsOrPipes.push(...activeState.orphanSocketsOrPipes);
  if (Array.isArray(activeState.leftoverTicketsOrTokens)) leftoverTicketsOrTokens.push(...activeState.leftoverTicketsOrTokens);
  if (Array.isArray(activeState.leftoverTempContexts)) leftoverTempContexts.push(...activeState.leftoverTempContexts);
  if (Array.isArray(activeState.staleTargetLeases)) staleTargetLeases.push(...activeState.staleTargetLeases);

  return {
    capturedAt: new Date().toISOString(),
    counts: {
      orphanChildPids: orphanChildPids.length,
      orphanSocketsOrPipes: orphanSocketsOrPipes.length,
      activeSessions,
      leftoverTicketsOrTokens: leftoverTicketsOrTokens.length,
      leftoverTempContexts: leftoverTempContexts.length,
      staleTargetLeases: staleTargetLeases.length,
    },
    details: {
      orphanChildPids,
      orphanSocketsOrPipes,
      activeSessions,
      leftoverTicketsOrTokens,
      leftoverTempContexts,
      staleTargetLeases,
    },
  };
}

export function assertZeroLeaks(snapshot) {
  assert.ok(snapshot && snapshot.counts, 'snapshot must include counts');
  const violations = [];
  for (const [key, count] of Object.entries(snapshot.counts)) {
    if (count !== 0) {
      violations.push(`${key}=${count} (${JSON.stringify(snapshot.details?.[key] ?? count)})`);
    }
  }
  if (violations.length > 0) {
    const err = new Error(`Offline leak gate detected non-zero post-shutdown residue: ${violations.join('; ')}`);
    err.code = 'WCU_LEAK_DETECTED';
    err.snapshot = snapshot;
    throw err;
  }
  return { clean: true, counts: snapshot.counts };
}

export async function runOfflineLeakSoak({
  durationMs = DEFAULT_SOAK_MS,
  sweepWindowMs = DEFAULT_SWEEP_WINDOW_MS,
  sweepPollMs = 500,
  minSweepChecks = 2,
  controlDir = null,
  dataDir = null,
  runCycle,
  shutdown,
  queryActiveState = null,
  allowedPersistentFiles,
} = {}) {
  assert.equal(typeof runCycle, 'function', 'runCycle callback is required');
  assert.equal(typeof shutdown, 'function', 'shutdown callback is required');
  assert.ok(durationMs > 0, 'durationMs must be positive');

  const startedAt = performance.now();
  const trackedPids = new Set();
  const trackedChildren = new Set();
  const trackPid = (pid) => {
    if (Number.isInteger(pid) && pid > 0) trackedPids.add(pid);
  };
  const untrackPid = (pid) => {
    trackedPids.delete(pid);
  };
  const trackChild = (child) => {
    if (child && Number.isInteger(child.pid) && child.pid > 0) trackedChildren.add(child);
  };

  let cyclesCompleted = 0;
  let hardKills = 0;
  let cancellations = 0;
  let quotaSaturations = 0;

  while (performance.now() - startedAt < durationMs) {
    const elapsedMs = Math.round(performance.now() - startedAt);
    const remainingMs = Math.max(0, Math.round(durationMs - elapsedMs));
    const outcome = (await runCycle({
      cycleIndex: cyclesCompleted,
      elapsedMs,
      remainingMs,
      trackPid,
      untrackPid,
      trackChild,
    })) || {};
    cyclesCompleted++;
    hardKills += Number(outcome.hardKills || 0);
    cancellations += Number(outcome.cancellations || 0);
    quotaSaturations += Number(outcome.quotaSaturations || 0);
  }

  const soakElapsedMs = Math.round(performance.now() - startedAt);

  // Stop admission, run explicit same-user shutdown, and wait through bounded TTL recovery window.
  await shutdown();

  const sweepStartedAt = performance.now();
  let sweepChecks = 0;
  let finalSnapshot = null;
  while (true) {
    finalSnapshot = await captureLeakSnapshot({
      controlDir,
      dataDir,
      trackedPids: [...trackedPids],
      trackedChildren: [...trackedChildren],
      queryActiveState,
      ...(allowedPersistentFiles ? { allowedPersistentFiles } : {}),
    });
    sweepChecks++;
    const totalLeaks = Object.values(finalSnapshot.counts).reduce((sum, n) => sum + n, 0);
    const sweepElapsed = performance.now() - sweepStartedAt;
    if (totalLeaks === 0 && sweepChecks >= minSweepChecks) break;
    if (sweepElapsed >= sweepWindowMs) break;
    await delay(Math.min(sweepPollMs, Math.max(20, sweepWindowMs - sweepElapsed)));
  }

  const sweepElapsedMs = Math.round(performance.now() - sweepStartedAt);
  assertZeroLeaks(finalSnapshot);

  return {
    passed: true,
    soakElapsedMs,
    sweepElapsedMs,
    sweepChecks,
    cyclesCompleted,
    hardKills,
    cancellations,
    quotaSaturations,
    trackedPidCount: trackedPids.size + trackedChildren.size,
    leaks: finalSnapshot.counts,
  };
}

export async function runLeak60sGate({ root = REPO_ROOT, durationMs = DEFAULT_SOAK_MS } = {}) {
  const modules = probeRequiredFiles(LEAK_60S_REQUIRED_MODULES, root);
  const workloadScript = 'test/m2/integration/leak-60s-workload.mjs';
  const workloadExists = existsSync(path.join(root, workloadScript));

  if (!modules.allPresent || !workloadExists) {
    const missingDesc = [
      ...(modules.missing.length ? [`modules: ${modules.missing.join(', ')}`] : []),
      ...(!workloadExists ? [`workload: ${workloadScript}`] : []),
    ];
    return {
      status: 'PENDING_WIRING',
      wiringTarget: 'A,D1,D2,B,C,E,F',
      reason: `Awaiting M2 Broker/HTTP/AppRuntime wiring (${missingDesc.join('; ')}). 60s leak soak framework ready.`,
      metrics: {
        frameworkReady: true,
        requiredDurationMs: durationMs,
        requiredSweepWindowMs: DEFAULT_SWEEP_WINDOW_MS,
        presentModules: modules.present,
        missingModules: modules.missing,
        workloadExists,
      },
    };
  }

  const res = runSubprocess(
    process.execPath,
    [workloadScript, `--soak-ms=${durationMs}`, '--json'],
    { cwd: root, timeout: durationMs + 60_000 },
  );
  const parsed = tryParseJson(res.stdout);
  if (!res.ok || !parsed?.passed) {
    return {
      status: 'FAIL',
      durationMs: res.durationMs,
      error: (res.stderr || res.stdout).trim().slice(-2000),
      metrics: parsed ?? {},
    };
  }
  assertZeroLeaks({ counts: parsed.leaks, details: parsed.leaks });
  return {
    status: 'PASS',
    durationMs: res.durationMs,
    metrics: parsed,
  };
}
