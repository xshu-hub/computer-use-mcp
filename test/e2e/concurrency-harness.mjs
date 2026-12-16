// Reusable concurrency stress, fault-injection, and M1 gate reporting harness.
// Safe for parallel execution: zero real desktop mouse/keyboard/foreground/clipboard operations.
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, open, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpTestClient } from '../mcp-test-client.mjs';

export const REPO_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const LIVE_DESKTOP_ENV = 'WCU_RUN_LIVE_DESKTOP';
export const LIVE_DESKTOP_SKIP_REASON =
  'Live desktop tests are skipped by default to avoid interfering with the interactive desktop; set WCU_RUN_LIVE_DESKTOP=1 to enable.';

export function isLiveDesktopEnabled(env = process.env) {
  return env[LIVE_DESKTOP_ENV] === '1';
}

// An initial nonblocking desktop read may legitimately defer to a busy
// owner. Only retry that response, never a stop or a failed tool call.
export async function readLiveDesktopHealth(client) {
  const deadline = performance.now() + 5000;
  for (;;) {
    const response = await client.call('windows_computer_use_health', {});
    if (response.isError) throw new Error(response.content[0].text);
    const result = JSON.parse(response.content[0].text);
    if (result.desktopStopped) throw new Error('Desktop is stopped during live health probe');
    if (!result.desktopBusy || result.desktopProbe !== 'deferred') return result;
    if (performance.now() >= deadline) throw new Error('Desktop stayed busy during live health probe');
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}

export async function readPackageVersion(root = REPO_ROOT) {
  const raw = await readFile(path.join(root, 'package.json'), 'utf8');
  return JSON.parse(raw).version;
}

export function detectEnvironment() {
  return {
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    node: process.version,
    powershell: process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe',
    wsl: Boolean(process.env.WSL_DISTRO_NAME),
    ci: Boolean(process.env.CI),
    liveDesktopEnabled: isLiveDesktopEnabled(),
  };
}

export async function probeWorkflowModule(relativePath, root = REPO_ROOT) {
  const fullPath = path.join(root, relativePath);
  if (!existsSync(fullPath)) {
    return { path: relativePath, exists: false, loaded: false, exports: [] };
  }
  try {
    const mod = await import(pathToFileURL(fullPath).href);
    return {
      path: relativePath,
      exists: true,
      loaded: true,
      exports: Object.keys(mod).sort(),
      module: mod,
    };
  } catch (error) {
    return {
      path: relativePath,
      exists: true,
      loaded: false,
      exports: [],
      error: error?.message || String(error),
    };
  }
}

export function createSamplePngBuffer() {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const sig = Buffer.from('89504e470d0a1a0a', 'hex');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = Buffer.from('789c6360f8cf800f0002850180', 'hex');
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

export function computeLatencyStats(samplesMs, { precision = 2 } = {}) {
  const clean = samplesMs.filter((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  if (clean.length === 0) {
    return { count: 0, minMs: 0, medianMs: 0, p95Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const scale = 10 ** precision;
  const round = n => Math.round(n * scale) / scale;
  const mid = Math.floor(clean.length / 2);
  const median = clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
  const p95Index = Math.min(clean.length - 1, Math.max(0, Math.ceil(clean.length * 0.95) - 1));
  const mean = clean.reduce((sum, n) => sum + n, 0) / clean.length;
  return {
    count: clean.length,
    minMs: round(clean[0]),
    medianMs: round(median),
    p95Ms: round(clean[p95Index]),
    maxMs: round(clean[clean.length - 1]),
    meanMs: round(mean),
  };
}

export function compareAgainstGolden(actual, baseline, maxRegressionRatio = 0.15) {
  const ratio = baseline > 0 ? (actual - baseline) / baseline : (actual === 0 ? 0 : Infinity);
  return {
    actual,
    baseline,
    delta: Math.round((actual - baseline) * 100) / 100,
    regressionRatio: Number.isFinite(ratio) ? Math.round(ratio * 10000) / 10000 : null,
    maxAllowedRatio: maxRegressionRatio,
    withinBudget: baseline === 0 ? actual === 0 : ratio <= maxRegressionRatio,
  };
}

export function capabilityMetrics(report, { negatives = false } = {}) {
  if (report?.passed !== true) throw new Error('The capability checker did not report a passing result.');
  if (negatives) {
    const { negativeCases, results } = report;
    if (!Number.isSafeInteger(negativeCases) || negativeCases < 18 || !Array.isArray(results) ||
        results.length !== negativeCases || new Set(results.map(item => item?.case)).size !== negativeCases ||
        results.some(item => item?.rejected !== true || !item.case || !item.error)) {
      throw new Error('The capability checker did not confirm rejection of all negative cases.');
    }
    return { negativeCases };
  }
  const required = {
    covered: 309, total: 309, tools: 26, browserSessionTools: 20, settings: 47,
    configPaths: 92, concurrencyOverrides: 15, startupModes: 10,
  };
  for (const [name, expected] of Object.entries(required)) {
    if (report[name] !== expected) throw new Error(`Incomplete capability coverage for ${name}: expected ${expected}, got ${report[name]}.`);
  }
  if (!Number.isSafeInteger(report.behaviorChecks) || report.behaviorChecks < 12) {
    throw new Error('Missing required capability behavior checks.');
  }
  return { ...required, behaviorChecks: report.behaviorChecks, expectBrowserSession: true };
}

export function goldenMetrics(report, { strict = false } = {}) {
  if (report?.passed !== true || report.maxAllowedRegressionRatio !== 0.15 || report.schemaWithinBudget !== true ||
      (strict && (report.enforceLatency !== true || report.latencyWithinBudget !== true))) {
    throw new Error('The benchmark did not confirm the required 15% regression limit.');
  }
  const schema = report.schemaBytes?.full;
  const cold = report.coldStartToToolsList;
  const warm = report.warmedCalls;
  const baseline = {
    schemaFullBytes: schema?.baseline,
    coldMedianMs: cold?.baseline?.medianMs,
    warmP95Ms: warm?.baseline?.p95Ms,
  };
  const metrics = {
    schemaFullBytes: schema?.actual,
    schemaRegressionRatio: schema?.regressionRatio,
    coldMedianMs: cold?.implementation?.medianMs,
    coldRegressionRatio: cold?.medianComparison?.regressionRatio,
    warmP95Ms: warm?.implementation?.p95Ms,
    warmRegressionRatio: warm?.p95Comparison?.regressionRatio,
  };
  if (![...Object.values(baseline), ...Object.values(metrics)].every(Number.isFinite)) {
    throw new Error('The benchmark returned incomplete baseline or measurement data.');
  }
  return { baseline, ...metrics };
}

export function normalizeGoldenValue(value, { tempRoots = [] } = {}) {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeGoldenValue(item, { tempRoots }));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const normalizedKey = key === 'adapterNotices' ? 'configNotices' : key;
      const val = value[key];
      if (key === 'pid' || key === 'processId' || key === 'workerPid') {
        out[normalizedKey] = '<PID>';
      } else if (key === 'timestamp' || key === 'startedAt' || key === 'updatedAt' || key === 'at') {
        out[normalizedKey] = '<TIMESTAMP>';
      } else if (key === 'observationToken' && typeof val === 'string' && /^[0-9a-f]{32}$/.test(val)) {
        out[normalizedKey] = '<OBS_TOKEN>';
      } else if (key === 'connectionId' || key === 'requestId' || key === 'traceId') {
        out[normalizedKey] = `<${key.toUpperCase()}>`;
      } else {
        out[normalizedKey] = normalizeGoldenValue(val, { tempRoots });
      }
    }
    return out;
  }
  if (typeof value === 'string') {
    let text = value;
    for (const root of tempRoots) {
      if (root) text = text.split(root).join('<TMP_ROOT>');
    }
    text = text.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, '<ISO_TIME>');
    text = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>');
    return text;
  }
  return value;
}

export function computeMaxOverlap(intervals) {
  const events = [];
  for (const item of intervals) {
    if (typeof item.startMs !== 'number' || typeof item.endMs !== 'number') continue;
    events.push({ ts: item.startMs, delta: 1 });
    events.push({ ts: item.endMs, delta: -1 });
  }
  events.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.delta - b.delta));
  let current = 0;
  let maxOverlap = 0;
  for (const event of events) {
    current += event.delta;
    if (current > maxOverlap) maxOverlap = current;
  }
  return maxOverlap;
}

export function summarizeCases(cases) {
  const summary = {
    total: cases.length,
    passed: 0,
    failed: 0,
    skipped: 0,
    pendingWiring: 0,
  };
  for (const item of cases) {
    if (item.status === 'PASS') summary.passed++;
    else if (item.status === 'FAIL') summary.failed++;
    else if (item.status === 'SKIP') summary.skipped++;
    else if (item.status === 'PENDING_WIRING') summary.pendingWiring++;
  }
  return summary;
}

export function createGateReport({ suite, version, matrixIds = [], durationMs, cases, extra = {} }) {
  return {
    schemaVersion: 1,
    suite,
    version,
    matrixIds: [...new Set(matrixIds)].sort(),
    environment: detectEnvironment(),
    durationMs: Math.round(durationMs),
    summary: summarizeCases(cases),
    cases,
    ...extra,
  };
}

export function formatTap(report) {
  const lines = ['TAP version 13', `1..${report.cases.length}`];
  report.cases.forEach((item, index) => {
    const num = index + 1;
    const tag = item.matrixIds?.length ? ` [${item.matrixIds.join(',')}]` : '';
    if (item.status === 'PASS') {
      lines.push(`ok ${num} - ${item.id}: ${item.name}${tag}`);
    } else if (item.status === 'SKIP') {
      lines.push(`ok ${num} - ${item.id}: ${item.name}${tag} # SKIP ${item.reason || 'skipped'}`);
    } else if (item.status === 'PENDING_WIRING') {
      lines.push(`ok ${num} - ${item.id}: ${item.name}${tag} # TODO pending wiring (${item.wiringTarget || 'W1-W5'}): ${item.reason || ''}`);
    } else {
      lines.push(`not ok ${num} - ${item.id}: ${item.name}${tag}`);
      if (item.error) lines.push(`  ---\n  message: ${JSON.stringify(item.error)}\n  ...`);
    }
  });
  return lines.join('\n') + '\n';
}

export function shouldFailReport(report, { strict = false } = {}) {
  if (report.summary.failed > 0) return true;
  if (strict && report.summary.pendingWiring > 0) return true;
  return false;
}

export function cleanTestEnv(baseEnv = process.env, overrides = {}) {
  const env = Object.fromEntries(
    Object.entries(baseEnv).filter(([key]) => !/^(?:WCU_|NODE_OPTIONS$)/i.test(key)),
  );
  return {
    ...env,
    NODE_ENV: 'test',
    WCU_BROKER_MODE: 'off',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_INDICATOR: '0',
    WCU_BROWSER_HEADLESS: '1',
    WCU_TEST_NATIVE_FIXTURE: randomBytes(16).toString('hex'),
    ...overrides,
  };
}

export async function createFakeDesktopWorkspace({ slowMs = 0, actionDelays = {}, copyWiki = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-conc-fake-'));
  const ignoreLogs = (src) => {
    const name = path.basename(String(src));
    return !/^FILE_(LOG|INDEX|HISTORY)\./.test(name) && !name.endsWith('.file-log.lock');
  };
  await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true, filter: ignoreLogs });
  await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
  await mkdir(path.join(root, 'extension'), { recursive: true });
  await cp(path.join(REPO_ROOT, 'extension', 'page-operations.js'), path.join(root, 'extension', 'page-operations.js'));
  await cp(path.join(REPO_ROOT, 'extension', 'manifest.json'), path.join(root, 'extension', 'manifest.json'));
  if (copyWiki) {
    await mkdir(path.join(root, 'docs', 'wiki'), { recursive: true });
    for (const name of ['Home.md', 'architecture.md', 'windows-platform.md', 'app-technology-matrix.md', 'mcp-tools.md', 'safety.md']) {
      await cp(path.join(REPO_ROOT, 'docs', 'wiki', name), path.join(root, 'docs', 'wiki', name));
    }
  }
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  await mkdir(path.join(root, 'control'), { recursive: true });
  await mkdir(path.join(root, 'data'), { recursive: true });

  const timelineFile = path.join(root, 'timeline.jsonl');
  const faultFile = path.join(root, 'fault.json');
  const barrierFile = path.join(root, 'barrier.go');
  const arrivedFile = path.join(root, 'arrived.jsonl');
  const pngBase64 = createSamplePngBuffer().toString('base64');
  const harnessLockName = `Local\\WCU-HarnessTimeline-${randomUUID()}`;

  const psScript = `param([switch]$Persistent)
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
$ErrorActionPreference = 'Stop'
$timelinePath = $env:WCU_FAKE_TIMELINE
$faultPath = $env:WCU_FAKE_FAULT_FILE
$barrierPath = $env:WCU_FAKE_BARRIER_FILE
$arrivedPath = $env:WCU_FAKE_ARRIVED_FILE
$lockName = $env:WCU_FAKE_LOCK_NAME
$activeCounterPath = $env:WCU_FAKE_ACTIVE_FILE
$mutex = New-Object System.Threading.Mutex($false, $lockName)

function Write-TimelineEvent([string]$action, [string]$eventName, [int]$delta, $requestId = $null) {
  if (-not $timelinePath -and -not $arrivedPath) { return }
  $acquired = $false
  try {
    $acquired = $mutex.WaitOne(5000)
    if (-not $acquired) { throw 'Timed out waiting to write the fixture timeline' }
    # All four backends share both append-only logs. Only serialize the
    # bookkeeping, leaving the actual action and any barrier outside the lock.
    if ($arrivedPath -and $eventName -eq 'enter') {
      $arrival = @{pid=$PID;id=$requestId;action=$action;tsMs=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()} | ConvertTo-Json -Compress
      [IO.File]::AppendAllText($arrivedPath, $arrival + [char]10)
    }
    if (-not $timelinePath) { return }
    $active = 0
    if ($activeCounterPath -and [IO.File]::Exists($activeCounterPath)) {
      $raw = [IO.File]::ReadAllText($activeCounterPath).Trim()
      if ($raw) { $active = [int]$raw }
    }
    $active = [Math]::Max(0, $active + $delta)
    if ($activeCounterPath) {
      [IO.File]::WriteAllText($activeCounterPath, [string]$active)
    }
    $entry = @{
      pid = $PID
      action = $action
      event = $eventName
      active = $active
      tsMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    } | ConvertTo-Json -Compress
    [IO.File]::AppendAllText($timelinePath, $entry + [char]10)
  } finally {
    if ($acquired) { try { $mutex.ReleaseMutex() } catch {} }
  }
}

[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID} | ConvertTo-Json -Compress))
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $req = $line | ConvertFrom-Json
  $action = [string]$req.action
  Write-TimelineEvent $action 'enter' 1 $req.id
  try {
    $fault = $null
    if ($faultPath -and [IO.File]::Exists($faultPath)) {
      try { $fault = [IO.File]::ReadAllText($faultPath) | ConvertFrom-Json } catch {}
    }
    if ($fault -and $fault.waitBarrierOnAction -and ($fault.waitBarrierOnAction -eq $action)) {
      $deadline = [DateTime]::UtcNow.AddMilliseconds($(if ($fault.barrierTimeoutMs) { [int]$fault.barrierTimeoutMs } else { 5000 }))
      while ($barrierPath -and (-not [IO.File]::Exists($barrierPath)) -and ([DateTime]::UtcNow -lt $deadline)) {
        Start-Sleep -Milliseconds 20
      }
    }
    if ($fault -and $fault.crashOnAction -and ($fault.crashOnAction -eq $action)) {
      if ($fault.writeOwnedInputShard -and $env:WCU_INPUT_RECOVERY_FILE) {
        [IO.File]::WriteAllText($env:WCU_INPUT_RECOVERY_FILE, (@{pid=$PID;keys=@('Shift');buttons=@('left');generation=1} | ConvertTo-Json -Compress))
      }
      Write-TimelineEvent $action 'crash' -1
      [Environment]::Exit(77)
    }
    $delayMs = 0
    if ($env:WCU_FAKE_SLOW_MS) { $delayMs = [int]$env:WCU_FAKE_SLOW_MS }
    if ($env:WCU_FAKE_ACTION_DELAYS_JSON) {
      $delayMap = $env:WCU_FAKE_ACTION_DELAYS_JSON | ConvertFrom-Json
      $prop = $delayMap.PSObject.Properties[$action]
      if ($prop) { $delayMs = [int]$prop.Value }
    }
    if ($delayMs -gt 0 -and $action -ne 'input_state') {
      Start-Sleep -Milliseconds $delayMs
    }
    if ($fault -and $fault.returnErrorOnAction -and ($fault.returnErrorOnAction -eq $action)) {
      $errMsg = if ($fault.errorMessage) { [string]$fault.errorMessage } else { 'INJECTED_FAULT' }
      [Console]::WriteLine((@{id=$req.id;ok=$false;action=$action;error=$errMsg} | ConvertTo-Json -Compress))
      continue
    }
    if ($action -eq 'input_state') {
      [Console]::WriteLine((@{id=$req.id;ok=$true;action='input_state';held=$false;fullscreen=$false;notification=5;foreground=1001} | ConvertTo-Json -Compress))
      continue
    }
    if ($action -eq 'health') {
      [Console]::WriteLine((@{id=$req.id;ok=$true;action='health';backend='fake-uia';pid=$PID;activeWindow=@{nativeWindowHandle=1001;title='Fake Fixture Window'}} | ConvertTo-Json -Depth 6 -Compress))
      continue
    }
    if ($action -eq 'list_windows') {
      [Console]::WriteLine((@{id=$req.id;ok=$true;action='list_windows';windows=@(@{nativeWindowHandle=1001;processId=$PID;title='Fake Fixture Window';minimized=$false})} | ConvertTo-Json -Depth 6 -Compress))
      continue
    }
    if ($action -eq 'wait') {
      $ms = if ($req.args -and $req.args.milliseconds) { [int]$req.args.milliseconds } else { 1 }
      Start-Sleep -Milliseconds ([Math]::Min($ms, 10000))
      [Console]::WriteLine((@{id=$req.id;ok=$true;action='wait';milliseconds=$ms} | ConvertTo-Json -Compress))
      continue
    }
    if ($action -eq 'screenshot') {
      [Console]::WriteLine((@{id=$req.id;ok=$true;action='screenshot';screenshot=@{mimeType='image/png';base64='${pngBase64}';width=1;height=1;dpiScale=1;imageScale=1}} | ConvertTo-Json -Depth 6 -Compress))
      continue
    }
    [Console]::WriteLine((@{id=$req.id;ok=$true;action=$action;verification='sent';fakeWorker=$true;pid=$PID} | ConvertTo-Json -Depth 8 -Compress))
  } finally {
    Write-TimelineEvent $action 'exit' -1
  }
}
`;

  await writeFile(path.join(root, 'scripts', 'windows-uia.ps1'), '\ufeff' + psScript, 'utf8');

  const activeFile = path.join(root, 'active.count');
  const baseEnv = {
    WCU_DATA_DIR: path.join(root, 'data'),
    WCU_BROWSER_LANE: 'off',
    WCU_TEST_LEGACY_BACKEND: '1',
    WCU_FAKE_TIMELINE: timelineFile,
    WCU_FAKE_ACTIVE_FILE: activeFile,
    WCU_FAKE_FAULT_FILE: faultFile,
    WCU_FAKE_BARRIER_FILE: barrierFile,
    WCU_FAKE_ARRIVED_FILE: arrivedFile,
    WCU_FAKE_LOCK_NAME: harnessLockName,
    WCU_FAKE_SLOW_MS: String(slowMs || 0),
    WCU_FAKE_ACTION_DELAYS_JSON: JSON.stringify(actionDelays),
    WCU_TEST_STOP_GROUP: `wcu-test-stop-${randomUUID()}`,
  };

  return {
    root,
    serverPath: path.join(root, 'mcp', 'server.mjs'),
    controlDir: path.join(root, 'control'),
    dataDir: path.join(root, 'data'),
    timelineFile,
    faultFile,
    barrierFile,
    arrivedFile,
    baseEnv,
    async setFault(faultConfig) {
      if (!faultConfig) {
        await rm(faultFile, { force: true }).catch(() => {});
        return;
      }
      await writeFile(faultFile, JSON.stringify(faultConfig, null, 2), 'utf8');
    },
    async releaseBarrier() {
      await writeFile(barrierFile, String(Date.now()), 'utf8');
    },
    async resetBarrier() {
      await rm(barrierFile, { force: true }).catch(() => {});
    },
    async readTimeline() {
      const raw = await readFile(timelineFile, 'utf8').catch(() => '');
      return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
    async readArrived() {
      const raw = await readFile(arrivedFile, 'utf8').catch(() => '');
      return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
    async maxObservedConcurrency() {
      const events = await this.readTimeline();
      return events.reduce((max, ev) => Math.max(max, Number(ev.active) || 0), 0);
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    },
  };
}

export async function createStdioCluster({ count, serverPath, cwd, env = {}, clientOptions = {}, initTimeout = 15000 }) {
  const clients = [];
  const ownedPids = new Set();
  try {
    for (let i = 0; i < count; i++) {
      const instanceEnv = typeof env === 'function' ? env(i) : env;
      const client = new McpTestClient(process.execPath, [serverPath], {
        cwd,
        env: cleanTestEnv(process.env, instanceEnv),
        ...clientOptions,
      });
      if (client.child.pid) ownedPids.add(client.child.pid);
      clients.push(client);
    }
    const inits = await Promise.all(clients.map((client) => client.init(initTimeout)));
    return {
      clients,
      inits,
      ownedPids,
      async closeAll() {
        await Promise.allSettled(clients.map((client) => client.closeAsync(2000)));
      },
    };
  } catch (error) {
    await Promise.allSettled(clients.map((client) => client.closeAsync(1000)));
    throw error;
  }
}

export async function runMultiAgentWorkload(client, tasks) {
  const results = await Promise.all(
    tasks.map(async (task, index) => {
      const startMs = performance.now();
      const requestId = task.id ?? `agent-${task.agentId ?? index}:${index + 1}`;
      try {
        const result = await client.callWithMeta(task.tool, task.args ?? {}, task.meta, {
          id: requestId,
          timeout: task.timeout ?? 15000,
        });
        const endMs = performance.now();
        return {
          agentId: task.agentId ?? `agent-${index}`,
          requestId,
          tool: task.tool,
          ok: result?.isError !== true,
          isError: result?.isError === true,
          result,
          startMs,
          endMs,
          durationMs: Math.round((endMs - startMs) * 100) / 100,
        };
      } catch (error) {
        const endMs = performance.now();
        return {
          agentId: task.agentId ?? `agent-${index}`,
          requestId,
          tool: task.tool,
          ok: false,
          isError: true,
          error: error?.message || String(error),
          startMs,
          endMs,
          durationMs: Math.round((endMs - startMs) * 100) / 100,
        };
      }
    }),
  );
  return {
    results,
    maxOverlap: computeMaxOverlap(results),
    latency: computeLatencyStats(results.map((r) => r.durationMs)),
  };
}

// ============================================================================
// Injectable contract doubles for deterministic unit and concurrency tests.
// ============================================================================

export class DesktopArbiterDouble {
  constructor({
    contentionMode = 'smart_queue',
    queueTimeoutMs = 15000,
    maxWaiters = 8,
  } = {}) {
    this.contentionMode = contentionMode;
    this.queueTimeoutMs = queueTimeoutMs;
    this.maxWaiters = maxWaiters;
    this.active = null;
    this.waiters = [];
    this.writeGeneration = 0;
    this.maxConcurrent = 0;
    this.currentConcurrent = 0;
    this.pendingInterruptedWrite = false;
    this.pendingNativeConsent = null;
    this.consentQueue = [];
    this.recoveredOwners = [];
    this.ownedInputShards = new Map();
  }

  isBusy() {
    return this.active !== null;
  }

  injectCrashedHolder({ ownerPid, startTime, generation, mode = 'write', hasOwnedKeys = false }) {
    this.active = {
      id: `crashed-${ownerPid}`,
      mode,
      crashed: true,
      ownerPid,
      startTime,
      generation,
      stage: 'possibly_dispatched',
    };
    if (hasOwnedKeys) {
      this.ownedInputShards.set(`${ownerPid}-${startTime}-${generation}`, {
        ownerPid,
        startTime,
        generation,
        keys: ['Control'],
      });
    }
  }

  async recoverIfAbandoned(isProcessAlive = () => false) {
    if (!this.active || !this.active.crashed) return { recovered: false };
    if (isProcessAlive(this.active.ownerPid, this.active.startTime)) {
      return { recovered: false, reason: 'owner_still_alive' };
    }
    const dead = this.active;
    const shardKey = `${dead.ownerPid}-${dead.startTime}-${dead.generation}`;
    const sweptKeys = this.ownedInputShards.has(shardKey);
    this.ownedInputShards.delete(shardKey);
    this.recoveredOwners.push({ ownerPid: dead.ownerPid, generation: dead.generation, sweptKeys });
    if (dead.mode === 'write' || dead.mode === 'batch') {
      this.pendingInterruptedWrite = true;
    }
    this.active = null;
    this._pump();
    return { recovered: true, sweptKeys, generation: dead.generation };
  }

  publishPendingConsent({ ownerId, windowTitle, expiresAt }) {
    if (this.pendingNativeConsent) {
      const err = new Error('CONSENT_SLOT_BUSY');
      err.code = 'CONSENT_SLOT_BUSY';
      throw err;
    }
    this.pendingNativeConsent = { ownerId, windowTitle, expiresAt, state: 'awaiting_user' };
  }

  clearPendingConsent(ownerId) {
    if (this.pendingNativeConsent?.ownerId === ownerId) {
      this.pendingNativeConsent = null;
    }
  }

  async runTransaction(target, mode, context = {}, execute) {
    if (this.active?.crashed) {
      await this.recoverIfAbandoned(context.isProcessAlive);
    }

    if (this.pendingNativeConsent && mode !== 'consent' && mode !== 'read_no_side_effect') {
      const err = new Error('COMPUTER_USE_BUSY: native consent dialog active');
      err.code = 'COMPUTER_USE_BUSY';
      throw err;
    }

    if (mode === 'write' && this.pendingInterruptedWrite) {
      this.pendingInterruptedWrite = false;
      const err = new Error('COMPUTER_USE_PREVIOUS_INPUT_INTERRUPTED');
      err.code = 'COMPUTER_USE_PREVIOUS_INPUT_INTERRUPTED';
      throw err;
    }

    const isWriteLike = mode === 'write' || mode === 'batch';
    const observedGen = context.observedWriteGeneration ?? this.writeGeneration;
    const effectiveMode = context.contentionMode ?? this.contentionMode;

    if (this.active) {
      if (this.active.mode === 'batch' && mode !== 'consent') {
        const err = new Error('COMPUTER_USE_BUSY: exclusive batch in progress');
        err.code = 'COMPUTER_USE_BUSY';
        throw err;
      }
      if (isWriteLike && (this.active.mode === 'write' || this.active.mode === 'batch' || this.waiters.some((w) => w.mode === 'write' || w.mode === 'batch'))) {
        const err = new Error('COMPUTER_USE_BUSY: competing write active or queued');
        err.code = 'COMPUTER_USE_BUSY';
        throw err;
      }
      if (effectiveMode === 'fail_fast' && mode !== 'consent') {
        const err = new Error('COMPUTER_USE_BUSY: fail_fast contention');
        err.code = 'COMPUTER_USE_BUSY';
        throw err;
      }
      if (mode !== 'consent' && this.waiters.length >= this.maxWaiters) {
        const err = new Error('COMPUTER_USE_BUSY: desktop queue full');
        err.code = 'COMPUTER_USE_BUSY';
        throw err;
      }

      const timeoutMs = Math.min(context.timeoutMs ?? this.queueTimeoutMs, this.queueTimeoutMs);
      await new Promise((resolve, reject) => {
        const ticket = { mode, target, resolve, reject, cancelled: false, timer: null };
        const onAbort = () => {
          ticket.cancelled = true;
          clearTimeout(ticket.timer);
          this.waiters = this.waiters.filter((w) => w !== ticket);
          const err = new Error('COMPUTER_USE_CANCELLED');
          err.code = 'COMPUTER_USE_CANCELLED';
          reject(err);
        };
        if (context.signal?.aborted) {
          onAbort();
          return;
        }
        context.signal?.addEventListener('abort', onAbort, { once: true });
        ticket.cleanup = () => {
          clearTimeout(ticket.timer);
          context.signal?.removeEventListener('abort', onAbort);
        };
        ticket.timer = setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== ticket);
          ticket.cleanup();
          const err = new Error('COMPUTER_USE_DESKTOP_LOCK_TIMEOUT');
          err.code = 'COMPUTER_USE_DESKTOP_LOCK_TIMEOUT';
          reject(err);
        }, timeoutMs);
        if (mode === 'consent') this.waiters.unshift(ticket);
        else this.waiters.push(ticket);
      });

      if (isWriteLike && observedGen !== this.writeGeneration) {
        const err = new Error('COMPUTER_USE_BUSY: target writeGeneration changed while waiting; re-observe');
        err.code = 'COMPUTER_USE_BUSY';
        throw err;
      }
    }

    const lease = {
      id: randomUUID(),
      target,
      mode,
      generation: this.writeGeneration + (isWriteLike ? 1 : 0),
    };
    this.active = lease;
    this.currentConcurrent++;
    if (this.currentConcurrent > this.maxConcurrent) {
      this.maxConcurrent = this.currentConcurrent;
    }
    if (isWriteLike) this.writeGeneration++;

    const txAbort = new AbortController();
    const forwardAbort = () => txAbort.abort(context.signal.reason);
    if (context.signal?.aborted) txAbort.abort(context.signal.reason);
    else context.signal?.addEventListener('abort', forwardAbort, { once: true });

    try {
      return await execute({ lease, signal: txAbort.signal, writeGeneration: this.writeGeneration });
    } finally {
      context.signal?.removeEventListener('abort', forwardAbort);
      this.currentConcurrent--;
      if (this.active === lease) this.active = null;
      this._pump();
    }
  }

  _pump() {
    if (this.active || this.waiters.length === 0) return;
    const next = this.waiters.shift();
    if (!next || next.cancelled) {
      this._pump();
      return;
    }
    next.cleanup?.();
    next.resolve();
  }
}

export class StopBusDouble {
  constructor({ cooldownMs = 30000, latchUntilResume = false } = {}) {
    this.cooldownMs = cooldownMs;
    this.latchUntilResume = latchUntilResume;
    this.stopGeneration = 0;
    this.stoppedAt = null;
    this.reportedBy = new Set();
    this.subscribers = new Set();
  }

  subscribe(listener) {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  publishStop({ source = 'esc', now = Date.now() } = {}) {
    const publishedAt = performance.now();
    this.stopGeneration++;
    this.stoppedAt = now;
    this.reportedBy.clear();
    const event = {
      generation: this.stopGeneration,
      source,
      stoppedAt: now,
      publishedAtPerfMs: publishedAt,
    };
    for (const listener of [...this.subscribers]) {
      listener(event);
    }
    return event;
  }

  resume({ expectedGeneration, trusted = true }) {
    if (!trusted) {
      const err = new Error('UNTRUSTED_RESUME');
      err.code = 'UNTRUSTED_RESUME';
      throw err;
    }
    if (expectedGeneration !== this.stopGeneration) {
      return { resumed: false, reason: 'stale_generation', currentGeneration: this.stopGeneration };
    }
    this.stoppedAt = null;
    this.reportedBy.clear();
    return { resumed: true, generation: this.stopGeneration };
  }

  checkDispatch({ callerId = 'default', now = Date.now() } = {}) {
    if (this.stoppedAt === null) return { allowed: true, generation: this.stopGeneration };
    const elapsed = now - this.stoppedAt;
    const alreadyReported = this.reportedBy.has(callerId);
    if (!this.latchUntilResume && alreadyReported && elapsed >= this.cooldownMs) {
      this.stoppedAt = null;
      this.reportedBy.clear();
      return { allowed: true, recoveredByCooldown: true, generation: this.stopGeneration };
    }
    this.reportedBy.add(callerId);
    return {
      allowed: false,
      code: 'STOPPED',
      generation: this.stopGeneration,
      firstReport: !alreadyReported,
    };
  }
}

export class BrowserWorkspaceControllerDouble {
  constructor({
    maxBrowserSessions = 8,
    maxTabsPerSession = 8,
    maxTotalTabs = 32,
    maxInFlightBrowserCalls = 16,
    maxConcurrentScreenshots = 4,
  } = {}) {
    this.limits = {
      maxBrowserSessions,
      maxTabsPerSession,
      maxTotalTabs,
      maxInFlightBrowserCalls,
      maxConcurrentScreenshots,
    };
    this.sessions = new Map();
    this.targetQueues = new Map();
    this.targetLocks = new Map();
    this.firstWindowInflight = new Map();
    this.firstWindowCreatedCount = new Map();
    this.inFlightNamed = 0;
    this.maxObservedInFlight = 0;
    this.inFlightScreenshots = 0;
    this.maxObservedScreenshots = 0;
    this.screenshotWaiters = [];
    this.downloads = new Map();
  }

  static workspaceDirName(connectionId, sessionName) {
    const digest = createHash('sha256').update(`${connectionId}\0${sessionName}`, 'utf8').digest('hex');
    return `workspace-${digest}`;
  }

  ensureSession(connectionId, sessionName) {
    const key = `${connectionId}\0${sessionName}`;
    if (this.sessions.has(key)) return this.sessions.get(key);
    const countForConn = [...this.sessions.values()].filter((s) => s.connectionId === connectionId && s.name !== 'default').length;
    if (sessionName !== 'default' && countForConn >= this.limits.maxBrowserSessions) {
      const err = new Error('BROWSER_SESSION_LIMIT_REACHED');
      err.code = 'BROWSER_SESSION_LIMIT_REACHED';
      throw err;
    }
    const state = {
      connectionId,
      name: sessionName,
      dirName: BrowserWorkspaceControllerDouble.workspaceDirName(connectionId, sessionName),
      tabs: new Set(),
      cookies: new Map(),
      lastActivityAt: Date.now(),
    };
    this.sessions.set(key, state);
    return state;
  }

  openTab(connectionId, sessionName, tabId = `t-${randomUUID().slice(0, 8)}`) {
    const session = this.ensureSession(connectionId, sessionName);
    if (sessionName !== 'default') {
      if (session.tabs.size >= this.limits.maxTabsPerSession) {
        const err = new Error('BROWSER_TAB_LIMIT_REACHED');
        err.code = 'BROWSER_TAB_LIMIT_REACHED';
        throw err;
      }
      const totalTabs = new Set([...this.sessions.values()].filter((s) => s.name !== 'default').flatMap((s) => [...s.tabs])).size;
      if (totalTabs >= this.limits.maxTotalTabs) {
        const err = new Error('BROWSER_TAB_LIMIT_REACHED');
        err.code = 'BROWSER_TAB_LIMIT_REACHED';
        throw err;
      }
    }
    session.tabs.add(tabId);
    session.lastActivityAt = Date.now();
    return { tabId, session };
  }

  async ensureFirstWindow(connectionId, sessionName, createFn) {
    const key = `${connectionId}\0${sessionName}`;
    if (this.firstWindowInflight.has(key)) {
      return await this.firstWindowInflight.get(key);
    }
    const promise = (async () => {
      const win = await createFn();
      this.firstWindowCreatedCount.set(key, (this.firstWindowCreatedCount.get(key) || 0) + 1);
      return win;
    })();
    this.firstWindowInflight.set(key, promise);
    try {
      return await promise;
    } catch (error) {
      this.firstWindowInflight.delete(key);
      throw error;
    }
  }

  assertTabOwnership(connectionId, sessionName, tabId) {
    for (const session of this.sessions.values()) {
      if (!session.tabs.has(tabId)) continue;
      if (session.connectionId !== connectionId) {
        const err = new Error('BROWSER_TAB_NOT_FOUND');
        err.code = 'BROWSER_TAB_NOT_FOUND';
        throw err;
      }
      if (session.name !== sessionName) {
        const err = new Error('BROWSER_SESSION_MISMATCH');
        err.code = 'BROWSER_SESSION_MISMATCH';
        throw err;
      }
      return session;
    }
    const err = new Error('BROWSER_TAB_NOT_FOUND');
    err.code = 'BROWSER_TAB_NOT_FOUND';
    throw err;
  }

  async runOnTab(connectionId, sessionName, tabId, { isScreenshot = false, isBatch = false, execute }) {
    this.assertTabOwnership(connectionId, sessionName, tabId);
    const isNamed = sessionName !== 'default';
    if (isNamed) {
      if (this.inFlightNamed >= this.limits.maxInFlightBrowserCalls) {
        const err = new Error('BROWSER_BUSY: maxInFlightBrowserCalls reached');
        err.code = 'BROWSER_BUSY';
        throw err;
      }
      this.inFlightNamed++;
      if (this.inFlightNamed > this.maxObservedInFlight) this.maxObservedInFlight = this.inFlightNamed;
    }

    const prev = this.targetQueues.get(tabId) || Promise.resolve();
    let releaseQueue;
    const tail = new Promise((resolve) => { releaseQueue = resolve; });
    this.targetQueues.set(tabId, prev.then(() => tail));

    try {
      await prev;
      if (isBatch && this.targetLocks.get(tabId) === 'batch') {
        const err = new Error('COMPUTER_USE_BUSY');
        err.code = 'COMPUTER_USE_BUSY';
        throw err;
      }
      if (isBatch) this.targetLocks.set(tabId, 'batch');
      if (isScreenshot && isNamed) {
        await this._acquireScreenshotSlot();
      }
      try {
        return await execute();
      } finally {
        if (isScreenshot && isNamed) this._releaseScreenshotSlot();
        if (isBatch) this.targetLocks.delete(tabId);
      }
    } finally {
      releaseQueue();
      if (isNamed) this.inFlightNamed--;
    }
  }

  async _acquireScreenshotSlot() {
    if (this.inFlightScreenshots < this.limits.maxConcurrentScreenshots) {
      this.inFlightScreenshots++;
      if (this.inFlightScreenshots > this.maxObservedScreenshots) {
        this.maxObservedScreenshots = this.inFlightScreenshots;
      }
      return;
    }
    await new Promise((resolve) => this.screenshotWaiters.push(resolve));
    this.inFlightScreenshots++;
    if (this.inFlightScreenshots > this.maxObservedScreenshots) {
      this.maxObservedScreenshots = this.inFlightScreenshots;
    }
  }

  _releaseScreenshotSlot() {
    this.inFlightScreenshots--;
    const next = this.screenshotWaiters.shift();
    if (next) next();
  }

  closeWorkspace(connectionId, sessionName) {
    if (sessionName === 'default') {
      const err = new Error('INVALID_ARGUMENTS: cannot close default workspace');
      err.code = 'INVALID_ARGUMENTS';
      throw err;
    }
    const key = `${connectionId}\0${sessionName}`;
    const session = this.sessions.get(key);
    if (!session) {
      const err = new Error('BROWSER_SESSION_NOT_FOUND');
      err.code = 'BROWSER_SESSION_NOT_FOUND';
      throw err;
    }
    const closedTabs = [...session.tabs];
    this.sessions.delete(key);
    this.firstWindowInflight.delete(key);
    return { closed: true, session: sessionName, closedTabs };
  }
}

export class AtomicClaimStoreDouble {
  constructor(dir) {
    this.dir = dir;
  }

  async writeRef(id, { kind, profile = 'default', expiresAt = Date.now() + 300000, payload = {} }) {
    const filePath = path.join(this.dir, `${id}.json`);
    const data = { id, kind, profile, expiresAt, payload };
    await writeFile(filePath, JSON.stringify(data), 'utf8');
    return filePath;
  }

  async claimRef(id, { expectedKind, expectedProfile = 'default', now = Date.now(), crashAfterClaim = false } = {}) {
    const filePath = path.join(this.dir, `${id}.json`);
    let raw;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch {
      const err = new Error('WORKFLOW_REF_INVALID: missing');
      err.code = 'WORKFLOW_REF_INVALID';
      throw err;
    }
    const record = JSON.parse(raw);
    // Read-only precheck: wrong kind or profile MUST NOT consume the ref!
    if (record.kind !== expectedKind || record.profile !== expectedProfile || now > record.expiresAt) {
      const err = new Error('WORKFLOW_REF_INVALID: precheck failed');
      err.code = 'WORKFLOW_REF_INVALID';
      throw err;
    }
    // Windows NTFS MoveFileExW can let two concurrent renames of the same source
    // succeed sequentially on the same MFT entry. Guard the one-way claim with an
    // atomic O_CREAT|O_EXCL marker before renaming so at most one caller can claim.
    const claimMarkerPath = path.join(this.dir, `${id}.claim-lock`);
    let markerHandle = null;
    try {
      markerHandle = await open(claimMarkerPath, 'wx');
      await markerHandle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
      await markerHandle.close();
      markerHandle = null;
    } catch (error) {
      if (markerHandle) await markerHandle.close().catch(() => {});
      const err = new Error(`WORKFLOW_REF_INVALID: already claimed (${error.code})`);
      err.code = 'WORKFLOW_REF_INVALID';
      throw err;
    }

    const claimedPath = path.join(this.dir, `${id}.claimed.${randomUUID()}.json`);
    let claimed = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rename(filePath, claimedPath);
        claimed = true;
        break;
      } catch (error) {
        if (error.code === 'ENOENT') {
          const err = new Error('WORKFLOW_REF_INVALID: already claimed');
          err.code = 'WORKFLOW_REF_INVALID';
          throw err;
        }
        if (['EPERM', 'EACCES', 'EBUSY'].includes(error.code) && attempt < 4) {
          await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
          continue;
        }
        const err = new Error(`WORKFLOW_REF_INVALID: ${error.code}`);
        err.code = 'WORKFLOW_REF_INVALID';
        throw err;
      }
    }
    if (!claimed) {
      const err = new Error('WORKFLOW_REF_INVALID: claim exhausted');
      err.code = 'WORKFLOW_REF_INVALID';
      throw err;
    }
    if (crashAfterClaim) {
      const err = new Error('SIMULATED_CRASH_AFTER_CLAIM');
      err.code = 'SIMULATED_CRASH_AFTER_CLAIM';
      err.claimedPath = claimedPath;
      throw err;
    }
    let verified;
    try {
      verified = JSON.parse(await readFile(claimedPath, 'utf8'));
    } catch (error) {
      const err = new Error(`WORKFLOW_REF_INVALID: verify failed (${error.code})`);
      err.code = 'WORKFLOW_REF_INVALID';
      throw err;
    }
    await unlink(claimedPath).catch(() => {});
    await unlink(claimMarkerPath).catch(() => {});
    return verified.payload;
  }

  async consumeGrant(ledgerPath, nonce, options = {}) {
    return await consumeGrantAtomic(ledgerPath, nonce, options);
  }
}

export async function consumeGrantAtomic(ledgerPath, nonce, { retries = 100, retryDelayMs = 15 } = {}) {
  const lockPath = `${ledgerPath}.lock`;
  for (let attempt = 0; attempt < retries; attempt++) {
    let acquired = false;
    let handle = null;
    try {
      handle = await open(lockPath, 'wx');
      acquired = true;
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
      await handle.close();
      handle = null;

      let ledger = { used: {} };
      try {
        ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      if (Object.hasOwn(ledger.used, nonce)) {
        const err = new Error('APPROVAL_GRANT_REPLAYED');
        err.code = 'APPROVAL_GRANT_REPLAYED';
        throw err;
      }
      ledger.used[nonce] = Date.now();
      const tmpPath = `${ledgerPath}.${randomUUID()}.tmp`;
      await writeFile(tmpPath, JSON.stringify(ledger), 'utf8');
      for (let r = 0; r < 10; r++) {
        try {
          await rename(tmpPath, ledgerPath);
          break;
        } catch (err) {
          if (['EPERM', 'EACCES', 'EBUSY'].includes(err.code) && r < 9) {
            await new Promise((resolve) => setTimeout(resolve, 10 * (r + 1)));
            continue;
          }
          await unlink(tmpPath).catch(() => {});
          throw err;
        }
      }
      return { consumed: true, nonce };
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      if (!acquired && ['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs + Math.floor(Math.random() * 10)));
        continue;
      }
      throw error;
    } finally {
      if (acquired) {
        for (let u = 0; u < 5; u++) {
          try {
            await unlink(lockPath);
            break;
          } catch (err) {
            if (err.code === 'ENOENT') break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
      }
    }
  }
  const err = new Error('APPROVAL_LEDGER_LOCK_TIMEOUT');
  err.code = 'APPROVAL_LEDGER_LOCK_TIMEOUT';
  throw err;
}

export async function spawnEphemeralHolderProcess(holdMs = 10000) {
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${Number(holdMs) || 10000});`], {
    windowsHide: true,
    stdio: 'ignore',
  });
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return {
    pid: child.pid,
    startTime: Date.now(),
    child,
    exited,
    async killAndWait() {
      try { child.kill('SIGKILL'); } catch {}
      return await Promise.race([
        exited,
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 3000)),
      ]);
    },
  };
}

export async function fileExists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}
