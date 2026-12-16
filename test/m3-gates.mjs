import { bindLiveGate } from './live/registry.mjs';
// Three-tier M3 Acceptance Gate Orchestrator (Workflow G).
// Implements docs/impl/workplan-m2m3.md §4 (OFFLINE-ALL-OS / OFFLINE-WIN32-NATIVE / LIVE-AUTHORIZED).
// Inherits same-candidate W0/M2 offline gates plus M3 BiDi, Sampling/LLM & UI/Update production entry,
// native hooks/PS7 OCR/ENV-087..092, and P2 parity/pack gates.
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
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
  parseCommonGateArgs,
  probeRequiredFiles,
  readPackageVersion,
  runSubprocess,
  shouldFailReport,
  tryParseJson,
} from './m2/integration/gate-lib.mjs';
import { runProdEntryGate } from './m2/integration/prod-entry-framework.mjs';
import { runM2Gates } from './m2-gates.mjs';

const M3_UNEXECUTED_ENVIRONMENT_TASKS = Object.freeze([
  {
    gateId: 'M3-LIVE-NATIVE',
    category: SKIP_CATEGORIES.NOT_AUTHORIZED,
    owners: ['A'],
    task: 'Real PowerShell 7 -> 5.1 OCR bridge, language packs, space paths, 1.8s/60s preview overlays, drag persistence, click-through, and lock shortcut recovery.',
  },
  {
    gateId: 'M3-LIVE-BIDI',
    category: SKIP_CATEGORIES.NOT_AUTHORIZED,
    owners: ['B'],
    task: 'Real Firefox Gecko BiDi overlapping multi-tab actions, external endpoint & legacy degradation, context/input release, and local cancellation.',
  },
  {
    gateId: 'M3-LIVE-OPS',
    category: SKIP_CATEGORIES.NOT_AUTHORIZED,
    owners: ['D2', 'G'],
    task: 'Real bilingual management UI wizard & preview, isolated managed update directory lock/busy test, offline/update.check=false, official/Tencent/npmmirror fallback and rollback.',
  },
  {
    gateId: 'M3-LIVE-LEARNING',
    category: SKIP_CATEGORIES.NOT_AUTHORIZED,
    owners: ['F', 'D1', 'D2'],
    task: 'Real client Sampling multi-turn capability, user-selected external LLM provider, out-of-request scheduled review, redaction, and source fallback.',
  },
]);

export async function runM3Gates(options = {}) {
  const startedAt = performance.now();
  const root = options.root || REPO_ROOT;
  const version = await readPackageVersion(root);
  const candidateGitSha = getCandidateGitSha(root);
  const strict = Boolean(options.strict);
  const gateFilter = options.gate ? options.gate.toUpperCase() : null;
  const tierFilter = options.tier || null;
  const powershellCmd = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
  const liveDesktopEnabled = isLiveDesktopEnabled();

  let inheritedPackageSha256 = null;

  const gates = [
    {
      id: 'M3-M2-INHERITED',
      phase: 'M3',
      tier: TIERS.OFFLINE_ALL_OS,
      owners: ['G', 'A', 'B', 'D1', 'D2', 'E', 'F'],
      name: 'Inherited same-candidate W0 & M2 offline gates',
      matrixIds: ['C-075', 'C-103', 'C-104', 'C-123', 'C-131', 'C-171', 'C-176', 'C-183', 'C-185', 'C-186'],
      async run() {
        const m2Report = await runM2Gates({
          root,
          strict,
          skipBench: options.skipBench,
          skipPackSmoke: options.skipPackSmoke,
        });
        inheritedPackageSha256 = m2Report.packageSha256;
        const metrics = { ...m2Report.summary, cases: m2Report.cases };
        if (m2Report.summary.failed > 0) {
          const failedIds = m2Report.cases.filter((c) => c.status === 'FAIL').map((c) => c.gateId);
          return {
            status: 'FAIL',
            durationMs: m2Report.durationMs,
            error: `Inherited M2 offline gate(s) failed: ${failedIds.join(', ')}`,
            metrics,
          };
        }
        if (m2Report.summary.pendingWiring > 0) {
          return {
            status: 'PENDING_WIRING',
            wiringTarget: 'M2-ALL',
            durationMs: m2Report.durationMs,
            reason: `Inherited M2 offline gates: ${m2Report.summary.passed} PASS, 0 FAIL, ${m2Report.summary.pendingWiring} PENDING_WIRING (${m2Report.pendingGates.map((g) => g.gateId).join(', ')}).`,
            metrics: {
              m2Summary: m2Report.summary,
              m2PendingGates: m2Report.pendingGates,
            },
          };
        }
        return {
          status: 'PASS',
          durationMs: m2Report.durationMs,
          metrics,
        };
      },
    },
    {
      id: 'M3-BIDI',
      phase: 'M3',
      tier: TIERS.OFFLINE_ALL_OS,
      owners: ['B'],
      name: 'Gecko BiDi multi-tab overlap via barrier, context isolation, input release & external fallback',
      matrixIds: ['C-109', 'ENV-055'],
      async run() {
        const probe = probeRequiredFiles(['test/m3/bidi/bidi-concurrency.mjs'], root);
        if (!probe.allPresent) {
          return {
            status: 'PENDING_WIRING',
            wiringTarget: 'B',
            reason: `Awaiting M3 BiDi concurrency suite (${probe.missing.join(', ')}).`,
            metrics: { missing: probe.missing },
          };
        }
        const res = runSubprocess(process.execPath, ['test/m3/bidi/bidi-concurrency.mjs'], { cwd: root, timeout: 180000 });
        if (!res.ok) return { status: 'FAIL', durationMs: res.durationMs, error: (res.stderr || res.stdout).trim().slice(-2000) };
        return { status: 'PASS', durationMs: res.durationMs, metrics: tryParseJson(res.stdout) ?? { ok: true } };
      },
    },
    {
      id: 'M3-PROD-ENTRY',
      phase: 'M3',
      tier: TIERS.OFFLINE_ALL_OS,
      owners: ['D1', 'D2', 'F', 'G'],
      name: 'Zero-injection M3 production entry: Sampling/loopback LLM (C-162/C-128) & UI/Update (C-188/C-189)',
      matrixIds: ['C-128', 'C-130', 'C-162', 'C-188', 'C-189', 'CFG-028', 'CFG-049', 'CFG-050', 'CFG-052'],
      async run() {
        return runProdEntryGate({ root, phase: 'M3' });
      },
    },
    {
      id: 'M3-NATIVE-HOOKS',
      phase: 'M3',
      tier: TIERS.OFFLINE_WIN32_NATIVE,
      owners: ['A', 'B', 'D1'],
      name: 'DLL checkpoint, PS7->5.1 fake OCR, preview, native hooks & ENV-087..092 prod-ignore/test-active',
      matrixIds: ['C-047', 'C-160', 'C-181', 'CFG-037', 'CFG-055', 'ENV-041', 'ENV-087', 'ENV-088', 'ENV-089', 'ENV-090', 'ENV-091', 'ENV-092'],
      async run() {
        const nativeCheck = runSubprocess(
          powershellCmd,
          ['-NoProfile', '-File', 'scripts/build-native.ps1', '-Check'],
          { cwd: root },
        );
        if (!nativeCheck.ok) {
          return { status: 'FAIL', durationMs: nativeCheck.durationMs, error: (nativeCheck.stderr || nativeCheck.stdout).trim() };
        }
        const probe = probeRequiredFiles(['test/m3/native/hooks-and-env.mjs'], root);
        if (!probe.allPresent) {
          return {
            status: 'PENDING_WIRING',
            wiringTarget: 'A,B,D1',
            durationMs: nativeCheck.durationMs,
            reason: `Native DLL checkpoint PASSED; awaiting M3 native hooks & ENV-087..092 suite (${probe.missing.join(', ')}).`,
            metrics: { nativeIntegrity: tryParseJson(nativeCheck.stdout), missing: probe.missing },
          };
        }
        const res = runSubprocess(process.execPath, ['test/m3/native/hooks-and-env.mjs'], { cwd: root, timeout: 180000 });
        if (!res.ok) return { status: 'FAIL', durationMs: res.durationMs, error: (res.stderr || res.stdout).trim().slice(-2000) };
        return { status: 'PASS', durationMs: res.durationMs, metrics: tryParseJson(res.stdout) ?? { ok: true } };
      },
    },
    {
      id: 'M3-PARITY-PACK',
      phase: 'M3',
      tier: TIERS.OFFLINE_ALL_OS,
      owners: ['G', 'A', 'B', 'D1', 'D2', 'F'],
      name: 'M3 package contents and extension identity',
      matrixIds: ['C-047', 'C-109', 'C-128', 'C-130', 'C-160', 'C-162', 'C-181', 'C-188', 'C-189'],
      async run() {
        const packRes = runSubprocess(process.execPath, ['scripts/check-build.mjs', '--pack'], { cwd: root });
        if (!packRes.ok) {
          return { status: 'FAIL', durationMs: packRes.durationMs, error: (packRes.stderr || packRes.stdout).trim() };
        }
        const packJson = tryParseJson(packRes.stdout)?.packAudit;
        const pendingSlots = packJson?.slotRegistry?.pendingSlots || [];
        const b5Switched = Boolean(packJson?.extensionIdentity?.switched);
        if (pendingSlots.length > 0 || !b5Switched) {
          return {
            status: 'PENDING_WIRING',
            wiringTarget: 'G,A,B,D1,D2,E',
            durationMs: packRes.durationMs,
            reason: `check:pack PASSED; awaiting ${pendingSlots.length} M2/M3 package slots and B-5 extension identity switch.`,
            metrics: {
              packChecked: true,
              pendingSlotCount: pendingSlots.length,
              extensionIdentitySwitched: b5Switched,
            },
          };
        }
        return { status: 'PASS', durationMs: packRes.durationMs, metrics: packJson };
      },
    },
    // Four expanded M3 LIVE-AUTHORIZED gates (docs/impl/workplan-m2m3.md §4–§5)
    ...[
      { id: 'M3-LIVE-NATIVE', owners: ['A'], name: 'Authorized live PS7/5.1 OCR, language packs, 1.8s/60s preview, drag & shortcut recovery', matrixIds: ['C-047', 'C-160', 'CFG-037', 'CFG-055'] },
      { id: 'M3-LIVE-BIDI', owners: ['B'], name: 'Authorized live Gecko BiDi multi-tab overlap, external endpoint fallback & cancel', matrixIds: ['C-109', 'ENV-055'] },
      { id: 'M3-LIVE-OPS', owners: ['D2', 'G'], name: 'Authorized live bilingual management UI wizard & isolated managed updater mirror/rollback', matrixIds: ['C-188', 'C-189', 'CFG-049', 'CFG-050'] },
      { id: 'M3-LIVE-LEARNING', owners: ['F', 'D1', 'D2'], name: 'Authorized live Sampling/LLM provider, scheduled review, redaction & fallback', matrixIds: ['C-128', 'C-130', 'C-162', 'CFG-028', 'CFG-052'] },
    ].map(liveGate => bindLiveGate({ ...liveGate, phase: 'M3', tier: TIERS.LIVE_AUTHORIZED })),
  ];

  let selected = gates;
  if (tierFilter) selected = selected.filter((g) => g.tier === tierFilter);
  if (gateFilter) selected = selected.filter((g) => g.id.toUpperCase() === gateFilter);
  if (selected.length === 0) {
    throw new Error(`No M3 gates matched filter (gate=${options.gate ?? 'all'}, tier=${options.tier ?? 'all'})`);
  }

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
    suite: 'm3-gates',
    milestone: 'M3',
    version,
    candidateGitSha,
    packageSha256: inheritedPackageSha256,
    entry: `node test/m3-gates.mjs${strict ? ' --strict' : ''}${gateFilter ? ` --gate=${gateFilter}` : ''}${tierFilter ? ` --tier=${tierFilter}` : ''}`,
    durationMs: performance.now() - startedAt,
    cases,
    strict,
    unexecutedEnvironmentTasks: M3_UNEXECUTED_ENVIRONMENT_TASKS,
    evidencePaths: options.out ? [path.resolve(options.out)] : [],
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const opts = parseCommonGateArgs(
    process.argv.slice(2),
    'Usage: node test/m3-gates.mjs [--json|--tap] [--strict] [--tier=OFFLINE-ALL-OS|OFFLINE-WIN32-NATIVE|LIVE-AUTHORIZED] [--gate=<id>] [--evidence=<manifest.json>] [--skip-bench] [--skip-pack-smoke] [--out=<file>]',
  );
  const report = await runM3Gates(opts);
  if (opts.out) {
    await mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
    await writeFile(path.resolve(opts.out), JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  if (opts.tap) {
    process.stdout.write(formatTap(report));
  } else if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTieredReportText(report, 'M3 Gate Summary'));
  }
  process.exit(shouldFailReport(report, { strict: opts.strict }) ? 1 : 0);
}
