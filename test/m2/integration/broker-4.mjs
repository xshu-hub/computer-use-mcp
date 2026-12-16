import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brokerFiles, createBrokerAdapter, createConfiguredDomainAdapter, posixProcess, probeWindowsProcess,
  resolveBrokerIdentity, revokeExistingBroker } from '../../../mcp/broker-client.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { listControlInstances, sendControlCommand } from '../../../mcp/control-channel.mjs';
import { McpTestClient } from '../../mcp-test-client.mjs';
import { brokerFixture } from './broker-fixture.mjs';
import { assertOffModeIsomorphism, assertSharedBrokerIdentity,
  assertSurvivesFrontendHardKill } from './broker-pid-framework.mjs';
import { assertBrokerProcess } from '../broker/process-identity.mjs';
import { assertZeroInjectionEnv } from './prod-entry-framework.mjs';

const server = fileURLToPath(new URL('../../../mcp/server.mjs', import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-broker-production-'));
const configFile = path.join(root, 'explicit config.json');
const base = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !/^(?:WCU_|NODE_OPTIONS$|NODE_ENV$|ELECTRON_RUN_AS_NODE$)/i.test(name)));
const env = { ...base, NODE_ENV: 'test', WCU_DATA_DIR: root, WCU_RUN_LIVE_DESKTOP: '0',
  WCU_TEST_NATIVE_FIXTURE: randomBytes(16).toString('hex'), WCU_TEST_NO_TAKEOVER: '1' };
assertZeroInjectionEnv(env);
await writeFile(configFile, JSON.stringify({ computerUseEnabled: false, browser: { enabled: false },
  privacy: { discovery: 'anonymous' } }));
const argv = ['--config', configFile];
const startup = loadStartup({ argv, env });
const { controlRoot } = startup.paths;
const identity = await resolveBrokerIdentity({ env });
const files = brokerFiles(startup.paths, identity);
const probeProcess = descriptor => identity.platform === 'win32'
  ? probeWindowsProcess({ ...descriptor, env }) : posixProcess(descriptor.pid);
const frontends = [];
let admin;
let pairedAdapter;
const run = promisify(execFile);

function manageExistingBroker() {
  return createBrokerAdapter({ startup, identity, env, existingOnly: true,
    configProvider: { current: () => ({ config: startup.config, workMode: startup.workMode, env, revision: 1 }) },
    transportInfo: { transport: 'local-control', principal: `local-user:${identity.identityKey}`, connectionId: randomUUID() } });
}

function start(extra = {}) {
  const client = new McpTestClient(process.execPath, [server, ...argv], { env: { ...env, ...extra }, cwd: root });
  const frontend = { client, child: client.child };
  frontends.push(frontend);
  return frontend;
}

async function discover({ client }) {
  const { serverInfo } = await client.init(15000);
  const { tools } = await client.request('tools/list', {});
  const { resources } = await client.request('resources/list', {});
  assert.equal(serverInfo.name, 'computer-use-mcp');
  assert.deepEqual(tools.map(tool => tool.name), ['windows_computer_use_tools']);
  assert.equal(resources.filter(resource => resource.uri.includes('://wiki/')).length, 6);
  assert.ok((await client.request('resources/read', { uri: resources[0].uri })).contents.length);
  assert.equal(client.invalidStdoutLines, 0);
  return tools;
}

async function findDescriptor(frontend, authoritative) {
  const until = performance.now() + 10000;
  do {
    const instances = await listControlInstances({ controlRoot, identity, env, pruneDead: false });
    const instance = instances.find(entry => entry.instanceId.startsWith(`wcu-${frontend.child.pid}-`));
    if (instance) {
      if (authoritative) assert.equal(instance.v, 1);
      return instance;
    }
    await delay(75);
  } while (performance.now() < until);
  throw new Error(`Production control descriptor missing for ${frontend.child.pid}: ${frontend.client.stderr}`);
}

async function status({ descriptor }) {
  return (await sendControlCommand({ instanceId: descriptor.instanceId, pipePath: descriptor.pipePath,
    userHash: descriptor.userHash, token: (await readFile(descriptor.tokenFile, 'utf8')).trim(),
    action: 'diagnostics.broker', timeoutMs: 12000, env, controlRoot })).result;
}

async function toolProbe({ client }) {
  const directory = await client.call('windows_computer_use_tools', { operation: 'list' });
  const health = await client.call('windows_computer_use_health');
  assert.equal(directory.isError, undefined, directory.content[0].text);
  assert.equal(health.isError, true);
  assert.match(health.content[0].text, /^WCU_COMPUTER_USE_DISABLED\b/);
  return { directory, health, toolResultOk: directory.isError !== true };
}

try {
  const auto = Array.from({ length: 4 }, () => start());
  const catalogs = await Promise.all(auto.map(discover));
  await Promise.all(auto.map(async entry => {
    entry.descriptor = await findDescriptor(entry, true);
    assert.equal(entry.descriptor.identityKey, identity.identityKey);
    const actual = await probeProcess(entry.descriptor);
    assert.equal(actual.state, 'alive');
    assert.equal(actual.pidNs, entry.descriptor.pidNs);
    assert.equal(actual.processStarted, entry.descriptor.processStarted);
    if (identity.platform === 'win32') assert.notEqual(entry.descriptor.pid, entry.child.pid, 'Use the Windows pipe owner PID');
  }));
  assert.equal(existsSync(files.generation), false, 'Discovery and control startup must leave Broker lazy');
  const principal = 'http-client:broker-4-revoke';
  assert.deepEqual(await revokeExistingBroker({ startup, identity, env, principal }), { closedChannels: 0 });
  assert.equal(existsSync(files.generation), false, 'Revocation must not elect a Broker');
  const beforeTools = await Promise.all(auto.map(toolProbe));
  assert.equal(existsSync(files.generation), false, 'Local tool calls must leave Broker lazy');
  const sharedProbes = await Promise.all(auto.map(status));
  const shared = assertSharedBrokerIdentity(sharedProbes);
  assert.equal(shared.brokerGeneration, 1);
  const ready = JSON.parse(await readFile(files.descriptor, 'utf8'));
  assertBrokerProcess(sharedProbes[0], ready, await probeProcess(ready));
  const survivors = await assertSurvivesFrontendHardKill({ frontends: auto, queryStatus: status });

  const off = start({ WCU_BROKER_MODE: 'off' });
  assert.deepEqual(await discover(off), catalogs[0]);
  off.descriptor = await findDescriptor(off, false);
  const offTools = await toolProbe(off);
  assert.deepEqual(offTools, beforeTools[0]);
  assertOffModeIsomorphism({ offProbe: { ...await status(off), toolResultOk: offTools.toolResultOk },
    brokerProbe: { ...sharedProbes[0], toolResultOk: beforeTools[0].toolResultOk } });

  const conflict = start({ WCU_SETTINGS_JSON: '{"privacy":{"discovery":"native"},"policy":{"stopLatchUntilResume":true}}' });
  await discover(conflict);
  conflict.descriptor = await findDescriptor(conflict, true);
  await assert.rejects(status(conflict), /WCU_BROKER_CONFIG_CONFLICT/);

  // D2 owns the pairing store writer. Exercise the same ledger and immediate
  // notification that its management service uses without opening an HTTP port.
  const pair = { clientId: 'broker-4-revoke', tokenDigest: 'a'.repeat(64), createdAt: Date.now(), revokedAt: null };
  const pairingFile = path.join(controlRoot, 'http-pairings.json');
  const writePair = () => writeFile(pairingFile, JSON.stringify({ v: 1, pairings: [pair] }), { mode: 0o600 });
  await writePair();
  const connectPair = () => createConfiguredDomainAdapter({ startup, identity, env, existingOnly: true,
    transportInfo: { transport: 'http-legacy', principal, connectionId: randomUUID() } });
  if (identity.platform === 'win32') {
    const wide = connectPair();
    try { await assert.rejects(wide.attach(), /WCU_BROKER_SCOPE/); } finally { await wide.close(); }
    await unlink(pairingFile);
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      "$ErrorActionPreference = 'Stop'",
      '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User',
      '$acl = New-Object Security.AccessControl.FileSecurity',
      '$acl.SetAccessRuleProtection($true, $false)',
      '$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, "FullControl", "Allow"))',
      '[IO.File]::Create($env:WCU_FIXTURE_PAIRING_FILE, 4096, [IO.FileOptions]::None, $acl).Dispose()',
    ].join("\n")], { env: { ...env, WCU_FIXTURE_PAIRING_FILE: pairingFile }, windowsHide: true });
    await writePair();
  }
  pairedAdapter = connectPair();
  assert.equal((await pairedAdapter.attach()).brokerPid, shared.sharedBrokerPid);
  pair.revokedAt = Date.now();
  await writePair();
  const revoked = connectPair();
  try { await assert.rejects(revoked.attach(), /WCU_BROKER_SCOPE/); } finally { await revoked.close(); }
  const { closedChannels } = await revokeExistingBroker({ startup, identity, env, principal });
  assert.ok(closedChannels === 1 || closedChannels === 0, 'The periodic ledger check may race the explicit notification');
  assert.equal((await status(auto[1])).brokerPid, shared.sharedBrokerPid);

  admin = manageExistingBroker();
  assert.equal((await admin.shutdown()).closed, true);
  await admin.close();
  admin = undefined;
  const stopDeadline = performance.now() + 8000;
  while ((existsSync(files.descriptor) || (await probeProcess(ready)).state !== 'dead') && performance.now() < stopDeadline) {
    await delay(100);
  }
  assert.equal(existsSync(files.descriptor), false);
  assert.equal((await probeProcess(ready)).state, 'dead');
  // Recreate the stale descriptor left by a CLI that terminated its tree.
  // Cleanup must finish without starting a replacement or waiting for IPC.
  const fixture = await brokerFixture({ ...env, WCU_CONFIG_FILE: configFile }, root);
  assert.equal(fixture.files.descriptor, files.descriptor);
  await writeFile(files.descriptor, JSON.stringify(ready), { flag: 'wx', mode: 0o600 });
  await fixture.shutdown();
  assert.equal(existsSync(files.descriptor), false);
  const baseConfig = { computerUseEnabled: false, browser: { enabled: false } };
  await writeFile(configFile, JSON.stringify({ ...baseConfig, policy: { stopLatchUntilResume: false } }));
  const restarted = await status(conflict);
  const replacement = JSON.parse(await readFile(files.descriptor, 'utf8'));
  assertBrokerProcess(restarted, replacement, await probeProcess(replacement), ready);
  await assert.rejects(status(auto[1]), /WCU_BROKER_CONFIG_CONFLICT/, 'New explicit key must be compared at reconnect');
  await writeFile(configFile, JSON.stringify(baseConfig));
  const rejoined = await status(auto[1]);
  assertBrokerProcess(rejoined, replacement, await probeProcess(replacement));

  console.log(JSON.stringify({ passed: true, lazyVerified: true, toolsCallVerified: true, sharedProbes, survivors,
    controlOwnerVerified: true, explicitConfigConflict: true, offBrokerPid: null, revocationVerified: true,
    closedChannels, restartAfterFileChange: restarted }));
} finally {
  await pairedAdapter?.close();
  if (!admin && existsSync(files.descriptor)) admin = manageExistingBroker();
  try {
    if (admin && existsSync(files.descriptor)) {
      const owner = JSON.parse(await readFile(files.descriptor, 'utf8'));
      assert.equal((await admin.shutdown()).closed, true);
      const deadline = performance.now() + 8000;
      while ((await probeProcess(owner)).state !== 'dead' && performance.now() < deadline) await delay(75);
      assert.equal((await probeProcess(owner)).state, 'dead');
    }
  } finally {
    await admin?.close();
    await Promise.allSettled(frontends.map(({ client }) => client.closeAsync(5000)));
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}
