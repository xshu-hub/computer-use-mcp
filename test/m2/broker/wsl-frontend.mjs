import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createBrokerAdapter, probeWindowsIdentity } from '../../../mcp/broker-client.mjs';
import { loadStartup } from '../../../mcp/config.mjs';

assert.equal(process.platform, 'linux');
assert.ok(process.env.WSL_INTEROP);
const [root, expectedPid, expectedGeneration, expectedCache, fixture] = process.argv.slice(2);
assert.match(fixture, /^[a-f0-9]{32}$/);
const env = { ...process.env, NODE_ENV: 'test', WCU_DATA_DIR: path.join(root, 'unused-linux-data'),
  WCU_TEST_NATIVE_FIXTURE: fixture, WCU_TEST_STOP_GROUP: 'wcu-broker-contract-' + fixture,
  WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '0', WCU_DESKTOP_MAX_WAITERS: '25',
  WCU_DESKTOP_QUEUE_TIMEOUT_MS: '3000',
};
const identity = await probeWindowsIdentity({ env });
const startup = loadStartup({ argv: [], env });
startup.paths.controlRoot = path.join(root, 'control');
startup.paths.nativeCacheDir = expectedCache;
startup.explicitSharedKeys = ['computerUseEnabled', 'browser.enabled'];
const scope = { principal: 'local-user:' + identity.identityKey, connectionId: randomUUID(), browserSession: null };
const snapshot = { config: startup.config, settings: startup.settings, workMode: startup.workMode, env: startup.toStdioEnv(), revision: 1 };
const adapter = createBrokerAdapter({ startup, identity, env, transportInfo: { ...scope, transport: 'stdio-legacy' },
  configProvider: { current: () => snapshot, subscribe: () => () => {} },
});
try {
  const info = await adapter.attach();
  assert.equal(info.brokerPid, Number(expectedPid));
  assert.equal(info.brokerGeneration, Number(expectedGeneration));
  const state = await adapter.subscribeStop(() => {});
  assert.deepEqual(await adapter.request('desktop', 'lease.status', {}, {
    ...scope, requestId: 'wsl', turnId: null, trustedTurn: false, stopGeneration: state.snapshot.stopGeneration,
    configRevision: info.configRevision, deadlineMs: Date.now() + 5000, deadlineMonoMs: performance.now() + 5000,
    signal: new AbortController().signal,
  }), { busy: false, queued: 0, writeGeneration: 0 });
  state.unsubscribe();
  console.log(JSON.stringify({ gateId: 'M2-BROKER-WSL-IPC', brokerPid: info.brokerPid, brokerGeneration: info.brokerGeneration, passed: true }));
} finally { await adapter.close(); }
