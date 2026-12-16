import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { McpTestClient } from '../../mcp-test-client.mjs';
import { brokerFixture } from './broker-fixture.mjs';
import { runOfflineLeakSoak } from './leak-60s-framework.mjs';
import { REPO_ROOT } from './gate-lib.mjs';
import { buildZeroInjectionEnv } from './prod-entry-framework.mjs';
import { startHttpFixture } from './http-fixture.mjs';

const durationMs = Number(process.argv.find(arg => arg.startsWith('--soak-ms='))?.split('=')[1] ?? 60000);
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-leak-'));
const configFile = path.join(root, 'config.json');
await writeFile(configFile, JSON.stringify({
  computerUseEnabled: false, browser: { enabled: true, extension: false },
  concurrency: { brokerMode: 'auto', desktopMaxWaiters: 1, desktopQueueTimeoutMs: 1000 },
}));
const env = buildZeroInjectionEnv(root, { WCU_CONFIG_FILE: configFile });
const fixture = await brokerFixture(env, root);
const desktopLease = { target: 'current', mode: 'write', wait: true };
const clients = new Set();
let generation;
let reelections = 0;
let expiries = 0;
let http;
let httpSessions = 0;
let nextProgress = 0;
const progress = process.argv.includes('--progress');
try {
  http = await startHttpFixture({ cli: path.join(REPO_ROOT, 'mcp/cli.mjs'), env, cwd: root });
  const result = await runOfflineLeakSoak({
    durationMs,
    controlDir: fixture.startup.paths.controlRoot,
    dataDir: root,
    async runCycle({ cycleIndex, elapsedMs, trackPid, trackChild }) {
      if (progress && elapsedMs >= nextProgress) {
        // Diagnostic only. A checkpoint never substitutes for the final sweep.
        console.error(JSON.stringify({ elapsedMs, cyclesCompleted: cycleIndex, httpSessions, expiries, reelections }));
        nextProgress += 60000;
      }
      const client = new McpTestClient(process.execPath, [path.join(REPO_ROOT, 'mcp/server.mjs')], { cwd: root, env });
      trackChild(client.child);
      clients.add(client);
      const holder = await fixture.attach();
      const waiter = await fixture.attach();
      trackPid(holder.attached.brokerPid);
      let hardKills = 0;
      try {
        assert.equal((await client.init(15000)).serverInfo.name, 'computer-use-mcp');
        await http.initialize();
        assert.ok((await http.request('tools/list')).tools.length > 1);
        const wait = await http.request('tools/call', { name: 'windows_computer_use_wait', arguments: { milliseconds: 1 } });
        assert.equal(JSON.parse(wait.content[0].text).milliseconds, 1);
        const library = await http.request('tools/call', { name: 'windows_computer_use_batch',
          arguments: { testCase: { operation: 'list' } } });
        assert.equal(JSON.parse(library.content[0].text).ok, true);
        await http.endSession();
        httpSessions++;
        const current = holder.attached.brokerGeneration;
        if (generation !== undefined && current > generation) reelections++;
        generation = current;
        const lease = await holder.request('desktop', 'lease.acquire', desktopLease, { browserSession: 'owner' });
        assert.ok(lease?.ticket);
        const controller = new AbortController();
        const reader = { ...desktopLease, mode: 'read' };
        const queued = waiter.request('desktop', 'lease.acquire', reader,
          { browserSession: 'waiter', signal: controller.signal });
        const cancelled = assert.rejects(queued, { code: 'COMPUTER_USE_CANCELLED' });
        void cancelled.catch(() => {});
        try {
          const end = performance.now() + 2500;
          do {
            const status = await holder.request('desktop', 'lease.status', {});
            if (status.queued) break;
            assert.ok(performance.now() < end, 'Fixture waiter never queued');
            await delay(15);
          } while (true);
          await assert.rejects(holder.request('desktop', 'lease.acquire', reader,
            { browserSession: 'overflow' }), { code: 'COMPUTER_USE_BUSY' });
        } finally { controller.abort(); }
        await cancelled;
        assert.deepEqual(await waiter.request('desktop', 'lease.release', lease, { browserSession: 'waiter' }), { released: false });
        assert.equal((await holder.request('desktop', 'lease.release', lease, { browserSession: 'owner' })).released, true);
        const expired = await holder.request('desktop', 'lease.acquire', desktopLease, { timeout: 500, browserSession: 'expiry' });
        assert.ok(expired?.ticket);
        await delay(575);
        assert.equal((await holder.request('desktop', 'lease.status', {})).busy, false);
        expiries++;
        if (cycleIndex % 3 === 0) {
          client.child.kill('SIGKILL');
          hardKills++;
        }
      } finally {
        await Promise.allSettled([holder.adapter.close(), waiter.adapter.close(), client.closeAsync(4000)]);
        clients.delete(client);
      }
      if (cycleIndex === 0) await fixture.shutdown();
      return { hardKills, cancellations: 1, quotaSaturations: 1 };
    },
    async shutdown() {
      await http.close();
      await fixture.shutdown();
    },
  });
  assert.ok(result.hardKills && result.cancellations && result.quotaSaturations && expiries);
  if (durationMs >= 60000) assert.ok(reelections, 'Broker must re-elect during the soak');
  console.log(JSON.stringify({ ...result, expiries, reelections, httpSessions }));
} finally {
  await Promise.allSettled([...clients].map(client => client.closeAsync(4000)));
  await http?.close();
  await fixture.shutdown();
  await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
}
