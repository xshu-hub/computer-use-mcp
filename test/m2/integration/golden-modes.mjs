import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { compareAgainstGolden, computeLatencyStats } from '../../e2e/concurrency-harness.mjs';
import { listControlInstances, sendControlCommand } from '../../../mcp/control-channel.mjs';
import { McpTestClient } from '../../mcp-test-client.mjs';
import { brokerFixture } from './broker-fixture.mjs';
import { startHttpFixture } from './http-fixture.mjs';
import { REPO_ROOT, runSubprocess } from './gate-lib.mjs';
import { buildZeroInjectionEnv } from './prod-entry-framework.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-golden-'));
const serverPath = path.join(REPO_ROOT, 'mcp/server.mjs');
const prefix = 'windows_computer_use_';
const compare = (actual, baseline) => compareAgainstGolden(actual, baseline, 0.15);
const statistics = samples => computeLatencyStats(samples, { precision: 4 });
const timed = async operation => {
  const start = performance.now();
  const value = await operation();
  return { elapsed: performance.now() - start, value };
};
const data = result => {
  assert.notEqual(result.isError, true, result.content[0].text);
  return JSON.parse(result.content[0].text);
};

async function fixtureEnv(label, mode, extra = {}) {
  const cwd = path.join(root, label);
  await mkdir(cwd);
  const config = path.join(cwd, 'config.json');
  await writeFile(config, JSON.stringify({
    computerUseEnabled: false, browser: { enabled: true, extension: false, visible: false, attachUser: false },
    ...extra,
  }));
  return { cwd, env: buildZeroInjectionEnv(cwd, { WCU_BROKER_MODE: mode, WCU_CONFIG_FILE: config }) };
}

const call = (request, tool, args = {}) =>
  request('tools/call', { name: prefix + tool, arguments: args });
async function measureModes(protocol, start) {
  const labels = ['off', 'auto'];
  const cold = { off: [], auto: [] };
  const warmP95 = { off: [], auto: [] };
  const sizes = {};
  const fixtures = Object.fromEntries(await Promise.all(labels.map(async mode =>
    [mode, await fixtureEnv(protocol + '-' + mode, mode)])));
  const live = {};
  try {
    for (let run = 0; run < 10; run++) {
      const order = run % 2 ? [...labels].reverse() : labels;
      for (const mode of order) {
        const measurement = await timed(async () => {
          live[mode] = await start(fixtures[mode], mode);
          await live[mode].initialize();
          return live[mode].request('tools/list', {});
        });
        cold[mode].push(measurement.elapsed);
        sizes[mode] = Buffer.byteLength(JSON.stringify(measurement.value));
        await live[mode].readyForWarm?.();
      }
      // Sample each independent process pair rather than letting a single
      // off/auto launch pair determine the warm latency of the entire gate.
      const samples = { off: [], auto: [] };
      for (let sample = 0; sample < 70; sample++) {
        const callOrder = (sample + run) % 2 ? [...labels].reverse() : labels;
        for (const mode of callOrder) {
          const measured = await timed(() => call(live[mode].request, 'tools', { operation: 'describe', names: ['health'] }));
          assert.notEqual(measured.value.isError, true);
          if (sample >= 20) samples[mode].push(measured.elapsed);
        }
      }
      // Timing is complete. Neither fixture owns the other one's resources.
      // Drain both before starting the next pair, even on a cleanup error.
      const closed = await Promise.allSettled(labels.map(async mode => {
        warmP95[mode].push(statistics(samples[mode]).p95Ms);
        try { await live[mode].close(); }
        finally { delete live[mode]; }
      }));
      for (const item of closed) if (item.status === 'rejected') throw item.reason;
    }
    // Normalize each pair to its own off baseline before aggregating.
    // Dividing separately sorted medians loses the pairing between launches.
    const warmRatios = warmP95.auto.map((p95, index) => p95 / warmP95.off[index]);
    const relativeWarm = computeLatencyStats(warmRatios, { precision: 8 }).medianMs;
    return { cold: compare(statistics(cold.auto).medianMs, statistics(cold.off).medianMs),
      warm: { ...compare(relativeWarm, 1), unit: 'ratio', callsPerRun: 50, p95ByRun: warmP95 },
      schema: compare(sizes.auto, sizes.off) };
  } finally { await Promise.allSettled(Object.values(live).map(client => client.close())); }
}

async function busyDesktop() {
  const { env, cwd } = await fixtureEnv('busy', 'auto', { computerUseEnabled: true });
  env.WCU_BROWSER_LANE = 'on';
  const broker = await brokerFixture(env, cwd);
  const client = new McpTestClient(process.execPath, [serverPath], { cwd, env });
  const page = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' })
    .end('<title>Golden CDP</title><button>Fixture</button>'));
  await new Promise(resolve => page.listen(0, '127.0.0.1', resolve));
  const request = client.request.bind(client);
  let owner;
  try {
    await client.init(15000);
    const tabs = [];
    for (let index = 0; index < 4; index++) {
      const result = await call(request, 'set_value', { elementId: 'agent:new-tab',
        value: 'http://127.0.0.1:' + page.address().port + '/target-' + index });
      tabs.push(data(result).opened.id);
    }
    assert.equal(new Set(tabs).size, 4);
    const snapshots = async (rounds, desktopSkipped) => {
      const samples = [];
      const observe = async browserTab => {
        const result = await timed(() => call(request, 'find', {
          browserTab, query: 'Fixture', controlType: 'Button',
        }));
        assert.equal(data(result.value).results[0]?.name, 'Fixture');
        samples.push(result.elapsed);
      };
      const observations = async () => {
        for (let index = 0; index < rounds; index++) await Promise.all(tabs.map(observe));
      };
      const controls = rounds > 4 ? [
        call(request, 'list_windows').then(value => {
          const listing = data(value);
          assert.equal(listing.desktopSkipped, desktopSkipped);
          assert.equal(listing.windows.length, 0);
          assert.deepEqual(new Set(listing.browserLane.browsers.flatMap(b => b.tabs.map(tab => tab.id))), new Set(tabs));
        }),
        call(request, 'wait', { milliseconds: 1 }).then(value => assert.equal(data(value).milliseconds, 1)),
      ] : [];
      await Promise.all([observations(), ...controls]);
      return samples;
    };
    const { controlRoot } = broker.startup.paths;
    const instance = (await listControlInstances({ controlRoot, env })).find(entry =>
      entry.instanceId.startsWith('wcu-' + client.child.pid + '-'));
    assert.ok(instance, 'Missing busy benchmark stdio control instance');
    const desktopEnabled = computerUse => sendControlCommand({
      controlRoot, env, instanceId: instance.instanceId, action: 'session.set', params: { computerUse },
    });
    await snapshots(4);
    owner = await broker.attach();
    const baseline = [], busy = [], pairs = [];
    // Requests in one four-tab wave share a scheduler and are correlated.
    // Balance the order across pairs and pool every request (including the
    // first discovery) so one wave cannot determine the whole 95th percentile.
    for (let pair = 0; pair < 4; pair++) {
      const order = pair % 2 ? ['busy', 'baseline'] : ['baseline', 'busy'];
      const timings = { order };
      for (const mode of order) {
        const occupied = mode === 'busy';
        let lease;
        if (occupied) {
          lease = await owner.request('desktop', 'lease.acquire', { target: 'current', mode: 'write', wait: true }, { timeout: 12000 });
          assert.ok(lease?.ticket);
        }
        try {
          // Establish the desktop condition first in both modes. The same
          // session update is then the last operation before each timed wave.
          await desktopEnabled(occupied);
          const start = performance.now();
          const samples = await snapshots(25, occupied ? 'busy' : undefined);
          const elapsed = performance.now() - start;
          assert.equal(samples.length, tabs.length * 25);
          (occupied ? busy : baseline).push(...samples);
          timings[mode] = { elapsedMs: Math.round(elapsed), p95Ms: statistics(samples).p95Ms };
          if (occupied) {
            assert.ok(elapsed < 5000, 'Browser/discovery/wait must finish while desktop is still busy');
            while (performance.now() - start < 5000) await delay(Math.ceil(5000 - (performance.now() - start)));
            timings.busyHoldMs = Math.round(performance.now() - start);
          }
        } finally {
          if (lease) assert.equal((await owner.request('desktop', 'lease.release', lease)).released, true,
            'The desktop ticket must still belong to the benchmark at release');
        }
      }
      pairs.push(timings);
    }
    return { targets: tabs.length, busyHoldMs: Math.min(...pairs.map(pair => pair.busyHoldMs)),
      pairs, callsPerCondition: busy.length,
      ...(process.argv.includes('--samples') ? { samples: { baseline, busy } } : {}),
      completedBeforeRelease: true, backgroundP95: compare(statistics(busy).p95Ms, statistics(baseline).p95Ms) };
  } finally {
    page.closeAllConnections();
    await new Promise(resolve => page.close(resolve));
    await client.closeAsync(6000);
    await owner?.adapter.close();
    await broker.shutdown();
  }
}

try {
  let stdio, legacy, modern;
  if (!process.argv.includes('--busy-only')) {
    stdio = await measureModes('stdio', async ({ cwd, env }) => {
      const client = new McpTestClient(process.execPath, [serverPath], { env, cwd });
      return {
        initialize: () => client.init(15000),
        request: client.request.bind(client),
        close: () => client.closeAsync(5000),
        async readyForWarm() {
          const { resolveDataPaths } = await import('../../../mcp/data-paths.mjs');
          const controlRoot = resolveDataPaths(env).controlRoot;
          const end = performance.now() + 12000;
          do {
            const instances = await listControlInstances({ controlRoot, env, pruneDead: false });
            if (instances.some(instance => instance.instanceId.startsWith(`wcu-${client.child.pid}-`))) return;
            await delay(50);
          } while (performance.now() < end);
          assert.fail('stdio runtime was not ready before warm measurements');
        },
      };
    });
    const cli = path.join(REPO_ROOT, 'mcp/cli.mjs');
    const pairings = new Map();
    const http = (entry, protocol) => async ({ cwd, env }, mode) => {
      const key = protocol + mode;
      const listener = await startHttpFixture({ cli: entry, protocol, cwd, env, pairing: pairings.get(key), stopByControl: true });
      pairings.set(key, listener.pairing);
      return listener;
    };
    legacy = await measureModes('legacy', http(cli, 'legacy'));
    const sdkRoot = process.env.WCU_TEST_SDK_ROOT || REPO_ROOT;
    if (existsSync(path.join(sdkRoot, 'node_modules', '@modelcontextprotocol/server/package.json'))) {
      const stage = path.join(root, 'sdk-entry');
      await mkdir(stage);
      await Promise.all(['mcp', 'scripts', 'package.json'].map(relative =>
        cp(path.join(REPO_ROOT, relative), path.join(stage, relative), { recursive: true })));
      await symlink(path.join(sdkRoot, 'node_modules'), path.join(stage, 'node_modules'), 'junction');
      modern = await measureModes('modern', http(path.join(stage, 'mcp/cli.mjs'), 'modern'));
    } else {
      assert.notEqual(process.env.WCU_REQUIRE_MODERN_SDK, '1', 'Optional SDK 2.5.0 is required for this run');
      const setup = await fixtureEnv('missing-sdk', 'off');
      const missing = runSubprocess(process.execPath, [cli, '--http', '--protocol=modern'], setup);
      assert.equal(missing.ok, false);
      assert.match(missing.stderr, /WCU_MODERN_SDK_MISSING/);
      modern = { missingSdkVerified: true };
    }
  }
  const busy = await busyDesktop();
  const withinBudget = [stdio, legacy, modern].filter(Boolean).every(mode => Object.values(mode).every(metric => metric.withinBudget !== false))
    && busy.backgroundP95.withinBudget;
  console.log(JSON.stringify({ passed: !process.argv.includes('--enforce-latency') || withinBudget,
    withinBudget, stdio, legacy, modern, busy }));
  if (!withinBudget && process.argv.includes('--enforce-latency')) process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
}
