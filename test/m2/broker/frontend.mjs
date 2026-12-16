import { randomUUID } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import path from 'node:path';
import { createBrokerAdapter, createDirectAdapter, posixIdentity, probeWindowsIdentity } from '../../../mcp/broker-client.mjs';
import { loadStartup } from '../../../mcp/config.mjs';

const env = process.argv.includes('--posix') ? Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !['WSL_DISTRO_NAME', 'WSL_INTEROP'].includes(name))) : process.env;
const identity = process.platform === 'win32' || (!process.argv.includes('--posix') && env.WSL_DISTRO_NAME)
  ? await probeWindowsIdentity({ env }) : posixIdentity();
const startup = loadStartup({ argv: [], env });
if (env.WCU_BROKER_FIXTURE_ROOT) startup.paths.controlRoot = path.join(env.WCU_BROKER_FIXTURE_ROOT, 'control');
startup.explicitSharedKeys = ['computerUseEnabled', 'browser.enabled', 'concurrency.desktopMaxWaiters', 'concurrency.desktopQueueTimeoutMs'];
if (env.WCU_BROKER_FIXTURE_CONFLICT === '1') startup.explicitSharedKeys.push('privacy.discovery');
const transportInfo = {
  transport: process.argv.includes('--management') ? 'local-control' : 'stdio-legacy',
  principal: 'local-user:' + identity.identityKey, connectionId: randomUUID(),
};
const snapshot = { config: startup.config, settings: startup.settings, workMode: startup.workMode, revision: 1, env: startup.toStdioEnv() };
const adapter = (process.argv.includes('--direct') ? createDirectAdapter : createBrokerAdapter)({
  startup, identity, env, transportInfo, configProvider: { current: () => snapshot, subscribe: () => () => {} },
});
const active = new Map();
let configRevision = 1;
let stopGeneration = 0;
const send = message => { if (process.connected) process.send(message); };
// Observe actual launcher spawns without adding hooks to the production path.
if (process.platform === 'win32') subscribe('child_process', ({ process: child }) => {
  child.once('spawn', () => {
    if (child.spawnargs?.includes('--launch-bridge') || child.spawnargs?.includes('ensure-broker')) send({ event: 'launch-bridge' });
  });
});
process.on('message', async ({ id, method, payload, scope, budget, dispatchId }) => {
  if (method === 'cancel') { active.get(dispatchId)?.abort(); return; }
  const controller = new AbortController();
  active.set(id, controller);
  try {
    let value;
    if (method === 'attach') value = await adapter.attach();
    else if (method === 'watch') {
      const stop = await adapter.subscribeStop(state => {
        stopGeneration = state.stopGeneration;
        send({ event: 'stop', value: state });
      });
      stopGeneration = stop.snapshot.stopGeneration;
      await adapter.subscribeConfig(state => {
        configRevision = state.revision;
        send({ event: 'config', value: state });
      });
      value = stop.snapshot;
    } else if (method === 'diagnostics') value = await adapter.diagnostics();
    else if (method === 'shutdown') value = await adapter.shutdown();
    else if (method === 'close') {
      await adapter.close();
      send({ id, value: true });
      process.disconnect();
      return;
    } else {
      const ctx = {
        principal: transportInfo.principal, connectionId: transportInfo.connectionId, browserSession: scope ?? null,
        requestId: id, turnId: '1', trustedTurn: true, stopGeneration, configRevision,
        deadlineMs: Date.now() + (budget ?? 10000), deadlineMonoMs: performance.now() + (budget ?? 10000), signal: controller.signal,
      };
      const [domain, op] = method.split(':');
      const data = method === 'activity:publish' ? { ...payload, principal: ctx.principal, connectionId: ctx.connectionId,
        browserSession: ctx.browserSession, turnId: ctx.turnId } : payload;
      value = await adapter.request(domain, op, data, ctx);
    }
    send({ id, value });
  } catch (error) {
    send({ id, error: { code: error.code ?? String(error.message).split(':')[0],
      message: error.message, dispatch: error.dispatch, retryable: error.retryable, details: error.details } });
  } finally { active.delete(id); }
});
process.on('disconnect', () => { void adapter.close(); });
send({ ready: true, identity, scope: transportInfo.connectionId });
