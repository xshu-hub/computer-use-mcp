import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { brokerFiles, createConfiguredDomainAdapter, posixProcess, probeWindowsProcess, resolveBrokerIdentity } from '../../../mcp/broker-client.mjs';
import { loadStartup } from '../../../mcp/config.mjs';

export async function brokerFixture(env, cwd) {
  const startup = loadStartup({ env, argv: [], cwd });
  const identity = await resolveBrokerIdentity({ env });
  const files = brokerFiles(startup.paths, identity);
  const principal = 'local-user:' + identity.identityKey;
  const attach = async ({ transport = 'stdio-legacy', existingOnly = false } = {}) => {
    const connectionId = randomUUID();
    const adapter = createConfiguredDomainAdapter({ startup, identity, env, existingOnly,
      transportInfo: { principal, connectionId, transport } });
    try {
      const attached = await adapter.attach();
      const { snapshot } = transport === 'local-control' ? { snapshot: { stopGeneration: 0 } }
        : await adapter.subscribeStop(() => {});
      const context = ({ browserSession = null, timeout = 15000, signal } = {}) => ({
        ...attached, principal, connectionId, browserSession, requestId: randomUUID(), turnId: null, trustedTurn: false,
        stopGeneration: snapshot.stopGeneration, deadlineMs: Date.now() + timeout,
        deadlineMonoMs: performance.now() + timeout, signal,
      });
      return { adapter, attached, context, request: (domain, op, payload, options) =>
        adapter.request(domain, op, payload, context(options)) };
    } catch (error) {
      await adapter.close();
      throw error;
    }
  };
  return {
    startup, identity, files, attach,
    async shutdown() {
      const readOwner = async () => {
        try { return JSON.parse(await readFile(files.descriptor, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      };
      const owner = await readOwner();
      if (!owner) return;
      assert.equal(owner.identityKey, identity.identityKey);
      const exited = async () => {
        const probe = identity.platform === 'win32'
          ? await probeWindowsProcess({ ...owner, env }) : posixProcess(owner.pid);
        return probe.state === 'dead' || (probe.state === 'alive' && probe.pidNs === owner.pidNs &&
          probe.processStarted !== owner.processStarted);
      };
      // A CLI may kill its whole process tree, leaving ready.json behind.
      // Only retire that generation in this fixture's private directory.
      const retireExited = async () => {
        if (!await exited()) return false;
        const current = await readOwner();
        if (!current) return true;
        for (const key of ['identityKey', 'brokerGeneration', 'pid', 'pidNs', 'processStarted']) {
          assert.equal(current[key], owner[key], 'Fixture Broker was replaced during cleanup');
        }
        try { await unlink(files.descriptor); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        return true;
      };
      if (await retireExited()) return;
      try {
        const { adapter, attached } = await attach({ transport: 'local-control', existingOnly: true });
        try {
          assert.equal(attached.brokerPid, owner.pid);
          assert.equal(attached.brokerGeneration, owner.brokerGeneration);
          assert.equal((await adapter.shutdown()).closed, true);
        }
        finally { await adapter.close(); }
      } catch (error) {
        if (!['WCU_BROKER_DISCONNECTED', 'WCU_BROKER_DEADLINE'].includes(error.code)) throw error;
        if (!await retireExited()) throw error;
        return;
      }
      const end = performance.now() + 12000;
      do {
        if (!existsSync(files.descriptor) && await exited()) return;
        await delay(50);
      } while (performance.now() < end);
      throw new Error('Fixture Broker retained its process or descriptor.');
    },
  };
}
