// Local tool directory sizes, CLI startup and repeatable stdio latency budgets.
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpTestClient } from './mcp-test-client.mjs';
import { compareAgainstGolden, computeLatencyStats } from './e2e/concurrency-harness.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

function cleanEnv(dataDir, extra = {}) {
  // Start each run with an isolated profile and no personal configuration.
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(?:WCU_|NODE_OPTIONS$|USERPROFILE$|HOME$|LOCALAPPDATA$)|_HOME$/i.test(k)),
  );
  return {
    ...base,
    NODE_ENV: 'test',
    WCU_DATA_DIR: dataDir,
    USERPROFILE: dataDir,
    HOME: dataDir,
    LOCALAPPDATA: dataDir,
    WCU_RUN_LIVE_DESKTOP: '0',
    WCU_BROWSER_EXTENSION_SETUP: '0',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_INDICATOR: '0',
    WCU_BROWSER_LANE: 'off',
    WCU_SETTINGS_JSON: JSON.stringify({ taskListMode: 'auto' }),
    ...extra,
  };
}

async function measureSchemaMode(serverPath, dataDir, label, extraEnv) {
  const env = cleanEnv(dataDir, extraEnv);
  delete env.WCU_ENABLED_TOOLS;
  const client = new McpTestClient(process.execPath, [serverPath], { cwd: dataDir, env });
  try {
    const init = await client.init(15000);
    const { tools } = await client.request('tools/list', {}, 15000);
    const serialized = JSON.stringify({ tools });
    return {
      mode: label,
      tools: tools.length,
      utf16CodeUnits: serialized.length,
      utf8Bytes: Buffer.byteLength(serialized, 'utf8'),
      instructionsUtf16CodeUnits: (init.instructions ?? '').length,
    };
  } finally {
    await client.closeAsync(2000);
  }
}

async function measureColdStartOnce(serverPath, dataDir, checkCatalog) {
  const env = cleanEnv(dataDir);
  const t0 = performance.now();
  const client = new McpTestClient(process.execPath, [serverPath], { cwd: dataDir, env });
  try {
    const info = await client.init(15000);
    const { tools } = await client.request('tools/list', {}, 15000);
    const elapsed = performance.now() - t0;
    checkCatalog?.({ info, tools });
    return elapsed;
  } finally {
    await client.closeAsync(2000);
  }
}

// Compare the public bin and the direct server without requiring a separate checkout.
async function benchmarkStartup(rounds) {
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 100) throw new RangeError('Use 1–100 cold runs.');
  const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const entries = { cli: pkg.bin['cu-mcp'], server: 'mcp/server.mjs' };
  const samples = { cli: [], server: [] };
  let catalogSha256;
  const checkCatalog = catalog => {
    const hash = createHash('sha256').update(JSON.stringify(catalog)).digest('hex');
    catalogSha256 ??= hash;
    if (hash !== catalogSha256) throw new Error('The two startup paths must expose the same initialization and tool list.');
  };
  const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-startup-'));
  try {
    // Warm the filesystem once. Each measurement starts a fresh process and profile.
    for (let i = 0; i <= rounds; i++) {
      for (const name of i % 2 ? ['cli', 'server'] : ['server', 'cli']) {
        const data = await mkdtemp(path.join(root, name + '-'));
        const elapsed = await measureColdStartOnce(path.join(REPO_ROOT, entries[name]), data, checkCatalog);
        if (i) samples[name].push(elapsed);
      }
    }
    const stats = values => ({ ...computeLatencyStats(values), samplesMs: values.map(n => Math.round(n * 1000) / 1000) });
    return { rounds, entries, catalogSha256, cli: stats(samples.cli), server: stats(samples.server) };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}

async function measureWarmedCalls(serverPath, dataDir, count = 50) {
  const env = cleanEnv(dataDir);
  const client = new McpTestClient(process.execPath, [serverPath], { cwd: dataDir, env });
  try {
    await client.init(15000);
    // Allow deferred startup work to finish on both processes before timing hot calls.
    await delay(100);
    for (let i = 0; i < 30; i++) {
      await client.call('tools', { operation: 'describe', names: ['health'] });
    }
    const samples = [];
    for (let i = 0; i < count; i++) {
      const t0 = performance.now();
      const res = await client.call('tools', { operation: 'describe', names: ['health'] });
      if (res.isError) throw new Error(`Warm benchmark call failed: ${JSON.stringify(res)}`);
      samples.push(performance.now() - t0);
    }
    return samples.map(value => Number(value.toFixed(4)));
  } finally {
    await client.closeAsync(2000);
  }
}

// Keep individual samples so the 15% release budget can be audited offline.
const baselineFile = new URL('./tool-baseline.json', import.meta.url);
const presets = { full: 26, lite: 12, lazy: 1 };
const hotBatches = 5;

async function sampleTools({ coldRuns, warmRuns }) {
  if (![coldRuns, warmRuns].every(count => Number.isSafeInteger(count) && count > 0)) {
    throw new RangeError('Benchmark run counts must be positive integers.');
  }
  const server = path.join(REPO_ROOT, 'mcp', 'server.mjs');
  const version = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-golden-bench-'));
  try {
    const schemaBytes = {};
    for (const [mode, count] of Object.entries(presets)) {
      const result = await measureSchemaMode(server, dataDir, mode, {
        WCU_TOOL_MODE: mode, WCU_COMPUTER_USE_ENABLED: '1', WCU_BROWSER_ENABLED: '1',
      });
      if (result.tools !== count) throw Error('Unexpected tool count for ' + mode + ': ' + result.tools);
      schemaBytes[mode] = result.utf8Bytes;
    }
    const coldMs = [];
    for (let i = 0; i < coldRuns; i++) {
      const elapsed = await measureColdStartOnce(server, dataDir);
      coldMs.push(Number(elapsed.toFixed(4)));
    }
    // Five independent processes avoid basing the tail on three calls
    // from one process. Pool every observation, including slow outliers.
    const warmMs = [];
    for (let i = 0; i < hotBatches; i++) warmMs.push(await measureWarmedCalls(server, dataDir, warmRuns));
    return {
      version, platform: process.platform, arch: process.arch, node: process.version,
      schemaBytes, coldMs, warmMs,
    };
  } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function baselineStats(data) {
  const timings = values => Array.isArray(values) && values.every(n => Number.isFinite(n) && n > 0);
  if (!Object.keys(presets).every(key => Number.isSafeInteger(data.schemaBytes?.[key]) && data.schemaBytes[key] > 0)
    || !timings(data.coldMs) || data.coldMs.length < 10
    || !Array.isArray(data.warmMs) || data.warmMs.length !== hotBatches
    || !data.warmMs.every(batch => timings(batch) && batch.length >= 50)) {
    throw new Error('Invalid test/tool-baseline.json');
  }
  return {
    cold: computeLatencyStats(data.coldMs),
    warm: computeLatencyStats(data.warmMs.flat(), { precision: 4 }),
  };
}

export function goldenVerdict(schemaWithinBudget, latencyWithinBudget, enforceLatency) {
  return { schemaWithinBudget, latencyWithinBudget, enforceLatency,
    passed: schemaWithinBudget && (!enforceLatency || latencyWithinBudget) };
}

export async function runGoldenComparison({
  coldRuns = 10, warmRuns = 50, maxRegressionRatio = 0.15, enforceLatency = false,
} = {}) {
  if (!Number.isFinite(maxRegressionRatio) || maxRegressionRatio < 0) throw new RangeError('Specify a non-negative regression limit.');
  const baseline = JSON.parse(await readFile(baselineFile, 'utf8'));
  const reference = baselineStats(baseline);
  const current = await sampleTools({ coldRuns, warmRuns });
  const schemaBytes = {};
  for (const [mode, tools] of Object.entries(presets)) {
    schemaBytes[mode] = { ...compareAgainstGolden(current.schemaBytes[mode], baseline.schemaBytes[mode], maxRegressionRatio), tools };
  }
  const cold = computeLatencyStats(current.coldMs);
  const warm = computeLatencyStats(current.warmMs.flat(), { precision: 4 });
  const medianComparison = compareAgainstGolden(cold.medianMs, reference.cold.medianMs, maxRegressionRatio);
  const p95Comparison = compareAgainstGolden(warm.p95Ms, reference.warm.p95Ms, maxRegressionRatio);
  const schemaWithinBudget = Object.values(schemaBytes).every(entry => entry.withinBudget);
  const latencyWithinBudget = medianComparison.withinBudget && p95Comparison.withinBudget;
  return {
    version: current.version, maxAllowedRegressionRatio: maxRegressionRatio, schemaBytes,
    baselineEnvironment: { version: baseline.version, platform: baseline.platform, arch: baseline.arch, node: baseline.node },
    coldStartToToolsList: { runs: cold.count, implementation: cold, baseline: reference.cold, medianComparison },
    warmedCalls: { runs: warm.count, batches: hotBatches, implementation: warm, baseline: reference.warm, p95Comparison },
    ...goldenVerdict(schemaWithinBudget, latencyWithinBudget, enforceLatency),
  };
}

async function runDefaultMeasurement(writeFileFlag) {
  const version = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
  const serverPath = path.join(REPO_ROOT, 'mcp', 'server.mjs');
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wcu-measure-ctx-'));
  try {
    const modes = [];
    const componentModes = [];
    for (const mode of ['full', 'lite', 'lazy']) {
      modes.push(
        await measureSchemaMode(serverPath, tmp, mode, {
          WCU_TOOL_MODE: mode,
          WCU_COMPUTER_USE_ENABLED: '1',
          WCU_BROWSER_ENABLED: '1',
        }),
      );
    }
    for (const [label, extraEnv] of [
      ['browserOnly', { WCU_TOOL_MODE: 'full', WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '1', WCU_SETTINGS_JSON: JSON.stringify({ computerUseEnabled: false, browserEnabled: true }) }],
      ['browserOnlyLazy', { WCU_TOOL_MODE: 'lazy', WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '1', WCU_SETTINGS_JSON: JSON.stringify({ computerUseEnabled: false, browserEnabled: true }) }],
      ['desktopOnly', { WCU_TOOL_MODE: 'full', WCU_COMPUTER_USE_ENABLED: '1', WCU_BROWSER_ENABLED: '0', WCU_SETTINGS_JSON: JSON.stringify({ computerUseEnabled: true, browserEnabled: false }) }],
      ['disabled', { WCU_TOOL_MODE: 'full', WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '0', WCU_SETTINGS_JSON: JSON.stringify({ computerUseEnabled: false, browserEnabled: false }) }],
    ]) {
      componentModes.push(await measureSchemaMode(serverPath, tmp, label, extraEnv));
    }
    const report = {
      version,
      measurement: 'JSON.stringify({tools: tools/list.tools}); instructions measured separately; no token estimate',
      modes,
      componentModes,
    };
    if (writeFileFlag) {
      const guide = new URL('../docs/tool-context.md', import.meta.url);
      const original = await readFile(guide, 'utf8');
      let markdown = original;
      for (const mode of [...modes, ...componentModes]) {
        const prefix = '| `' + mode.mode + '` |';
        const rows = markdown.split(/\r?\n/).filter(line => line.startsWith(prefix));
        if (rows.length !== 1 || !/^(?: [\d,]+ \|){4}$/.test(rows[0].slice(prefix.length))) {
          throw new Error('Missing or ambiguous tool context row for ' + mode.mode);
        }
        const values = [mode.tools, mode.utf8Bytes, mode.utf16CodeUnits, mode.instructionsUtf16CodeUnits];
        markdown = markdown.replace(rows[0], prefix + values.map(n => ' ' + n.toLocaleString('en-US') + ' |').join(''));
      }
      if (markdown !== original) await writeFile(guide, markdown);
      await writeFile(new URL('../docs/tool-context-sizes.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const modes = ['--startup', '--compare-baseline', '--sample-baseline', '--write'];
  if (args.filter(arg => modes.includes(arg)).length > 1) throw Error('Select only one measurement mode.');
  for (const arg of args) {
    if (!modes.includes(arg) && arg !== '--enforce-latency' && !/^--(?:cold-runs|warm-runs|max-regression)=/.test(arg)) {
      throw Error('Unknown measurement argument ' + arg);
    }
  }
  const getNum = (prefix, fallback) => {
    const hit = args.find((a) => a.startsWith(prefix));
    return hit ? Number(hit.slice(prefix.length)) : fallback;
  };
  const coldRuns = getNum('--cold-runs=', 10);
  if (args.includes('--startup')) {
    console.log(JSON.stringify(await benchmarkStartup(coldRuns)));
  } else if (args.includes('--sample-baseline')) {
    const data = await sampleTools({ coldRuns, warmRuns: getNum('--warm-runs=', 50) });
    baselineStats(data);
    console.log(JSON.stringify(data, null, 2));
  } else if (args.includes('--compare-baseline')) {
    const warmRuns = getNum('--warm-runs=', 50);
    const maxRegressionRatio = getNum('--max-regression=', 0.15);
    const enforceLatency = args.includes('--enforce-latency');
    const report = await runGoldenComparison({ coldRuns, warmRuns, maxRegressionRatio, enforceLatency });
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  } else {
    await runDefaultMeasurement(args.includes('--write'));
  }
}
