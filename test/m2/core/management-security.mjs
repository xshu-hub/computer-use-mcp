import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadStartup } from '../../../mcp/config.mjs';
import { createControlChannelServer, createHostPortRegistry, listControlInstances, sendControlCommand } from '../../../mcp/control-channel.mjs';
import { publishFileLock } from '../../../mcp/file-lock.mjs';
import { createManagementService } from '../../../mcp/management-service.mjs';
import { defaultObservationBudget, validateDomainToolResult } from '../../../mcp/observation-budget.mjs';
import { deserializeApprovalGrants, isBlockedRuntimeRequestUrl, serializeApprovalGrants } from '../../../mcp/policy.mjs';
import { appForUrl, saveNote } from '../../../mcp/experience.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-d1-management-'));
const env = { ...process.env, WCU_DATA_DIR: root, WCU_EXPERIENCE_DIR: path.join(root, 'notes-fixture') };
const identity = { identityKey: 'owner' };
const actor = { principal: 'local-user:owner', source: 'ui' };
const startup = loadStartup({ argv: [], env });
const { controlRoot, hostPortFile } = startup.paths;
const service = createManagementService({ startup, env, identity });
const command = (command, payload) => service.invoke({ command, payload, actor });
const denied = error => error.code === 'WCU_MANAGEMENT_UNAUTHORIZED';
const channels = [];
const ports = [];
try {
  await assert.rejects(service.invoke({ command: 'config.show', actor: { ...actor, principal: 'http-client:owner' } }), denied);
  await assert.rejects(service.invoke({ command: 'config.show', actor: { ...actor, source: 'mcp' } }), denied);
  await assert.rejects(command('__proto__'), { code: 'UNKNOWN_COMMAND' });
  await assert.rejects(command('config.set', []), { code: 'INVALID_ARGUMENTS' });
  await assert.rejects(service.invoke({ command: 'config.show', actor, signal: AbortSignal.abort(new Error('cancelled')) }), /cancelled/);
  await command('config.set', { path: 'session.defaultEnabled', value: 'off' });
  assert.equal((await command('config.get', { path: 'session.defaultEnabled' })).value, 'off');

  const app = appForUrl('https://example.test');
  const { note } = await saveNote(app, { text: 'fixture' }, env);
  const view = await command('notes.showApp', { appKey: app.key });
  await assert.rejects(command('notes.edit', { appKey: app.key, id: note.id, text: 'new', revision: '0'.repeat(16) }), error => {
    assert.equal(error.causeCode, 'EXPERIENCE_CONFLICT');
    assert.equal(error.status, 409);
    assert.equal(error.details.actualRevision, view.app.revision);
    return true;
  });
  const { token } = await command('notes.prepareDelete', { appKey: app.key, id: note.id, revision: view.app.revision });
  const other = createManagementService({ startup, env, identity: { identityKey: 'other' } });
  try {
    await assert.rejects(other.invoke({ command: 'notes.confirmDelete',
      actor: { ...actor, principal: 'local-user:other' }, payload: { appKey: app.key, id: note.id, token } }),
    { code: 'WCU_CONFIRMATION_REQUIRED' });
  } finally { await other.close(); }
  const deletion = await command('notes.confirmDelete', { appKey: app.key, id: note.id, token });
  assert.equal(deletion.deleted, true);
  await assert.rejects(command('notes.confirmDelete', { appKey: app.key, id: note.id, token }));

  let revocations = 0;
  const http = await createControlChannelServer({ controlRoot, onHttpRevoke: async ({ clientId }) => {
    assert.equal(clientId, 'a');
    return { closedSessions: ++revocations };
  }, onDiagnosticsRecent: () => ({
    calls: Array.from({ length: 45 }, (_, i) => ({
      tool: 'windows_computer_use_wait', completedAt: i, durationMs: 1, outcome: 'ok',
    })),
    logs: Array.from({ length: 220 }, (_, i) => ({ loggedAt: i, line: '汉'.repeat(1024) })),
  }) });
  channels.push(http);
  const send = (action, params) => sendControlCommand({ controlRoot, instanceId: http.instanceId, action, params, env });
  await assert.rejects(sendControlCommand({ pipePath: http.pipePath, token: 'invalid', action: 'http.revoke', params: { clientId: 'a' } }),
    { code: 'WCU_CONTROL_UNAUTHORIZED' });
  await assert.rejects(send('http.revoke', { clientId: '../a' }), { code: 'INVALID_ARGUMENTS' });
  assert.deepEqual((await send('http.revoke', { clientId: 'a' })).result, { closedSessions: 1 });
  assert.equal(revocations, 1);
  await assert.rejects(send('session.begin', { turn: Number.MAX_SAFE_INTEGER + 1 }), { code: 'INVALID_ARGUMENTS' });
  const diagnostics = (await send('diagnostics.recent')).result;
  assert.ok(diagnostics.calls.length <= 30 && diagnostics.logs.length < 200);
  assert.equal(diagnostics.logs.at(-1).loggedAt, 219);
  assert.ok(Buffer.byteLength(JSON.stringify(diagnostics)) < 256 * 1024);
  const aggregate = await command('diagnostics.recent', { instanceId: http.instanceId });
  assert.equal(aggregate.logs.at(-1).instanceId, http.instanceId);

  const bridgeKey = '1'.repeat(32);
  let acceptPeer, bridgeClosed = false;
  const bridge = await createControlChannelServer({ controlRoot, instanceId: 'bridge-fixture',
    identity: { platform: 'win32', identityKey: bridgeKey },
    async listenWindowsEndpoint(options, onConnection) {
      assert.equal(options.kind, 'control');
      assert.equal(options.maxFrameBytes, 256 * 1024);
      acceptPeer = onConnection;
      return { endpoint: '\\\\.\\pipe\\wcu-control-v1-' + bridgeKey + '-bridge-fixture',
        processIdentity: { pid: 314, pidNs: 'win:fixture', processStarted: '1' },
        async close() { bridgeClosed = true; } };
    } });
  channels.push(bridge);
  let rejectedPeer = false;
  acceptPeer({ peer: { identityKey: 'other' }, close() { rejectedPeer = true; } });
  assert.equal(rejectedPeer, true);
  const received = Promise.withResolvers();
  let onMessage;
  acceptPeer({ peer: { identityKey: bridgeKey }, onMessage(fn) { onMessage = fn; }, send: received.resolve,
    close() { assert.fail('A same-identity bridge peer should stay open'); } });
  onMessage({ id: 'test', userHash: bridge.userHash, token: readFileSync(bridge.tokenFile, 'utf8').trim(), action: 'ping' });
  assert.equal((await received.promise).result.pong, true);
  assert.equal(bridge.descriptor.pid, 314);
  await bridge.close();
  assert.equal(bridgeClosed, true);

  const identityKey = 'abc123';
  const descriptor = path.join(path.dirname(http.descFile), 'fixture-v1.json');
  const descriptorToken = path.join(path.dirname(http.descFile), 'fixture-v1.token');
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\wcu-control-v1-abc123-fixture-v1'
    : path.join(controlRoot, 'control-fixture-v1.sock');
  const owner = { v: 1, identityKey, instanceId: 'fixture-v1', pid: 314, pidNs: 'fixture-namespace', processStarted: '1', endpoint };
  writeFileSync(descriptor, JSON.stringify(owner));
  writeFileSync(descriptorToken, 'fixture');
  const list = probeProcess => listControlInstances({ controlRoot, env, probeProcess,
    identity: { identityKey, platform: process.platform === 'win32' ? 'win32' : 'posix' } });
  await list(async () => ({ state: 'dead', pidNs: 'another-namespace' }));
  assert.ok(existsSync(descriptor));
  await list(async () => {
    writeFileSync(descriptor, JSON.stringify({ ...owner, processStarted: '2' }));
    return { state: 'dead', pidNs: owner.pidNs };
  });
  assert.ok(existsSync(descriptorToken));
  await list(async () => ({ state: 'alive', pidNs: owner.pidNs, processStarted: '3' }));
  assert.equal(existsSync(descriptor), false);
  assert.equal(existsSync(descriptorToken), false);

  const listenerA = createHostPortRegistry({ hostPortFile }), listenerB = createHostPortRegistry({ hostPortFile });
  ports.push(listenerA, listenerB);
  const portEnv = { ...env, WCU_HOST_PORT_FILE: hostPortFile };
  listenerA.registerPort(49200);
  listenerB.registerPort(49201);
  assert.equal(isBlockedRuntimeRequestUrl('http://127.0.0.1:49200', portEnv).blocked, true);
  listenerA.close();
  assert.equal(isBlockedRuntimeRequestUrl('http://127.0.0.1:49201', portEnv).blocked, true);
  assert.equal(isBlockedRuntimeRequestUrl('http://127.0.0.1:49200', portEnv).blocked, false);

  const lock = path.join(root, 'fixture.lock');
  const staged = path.join(root, '.lock-generation.pending');
  writeFileSync(staged, 'foreign');
  assert.throws(() => publishFileLock(lock, { generation: 'generation' }), { code: 'EEXIST' });
  assert.equal(readFileSync(staged, 'utf8'), 'foreign');
  publishFileLock(lock, { generation: 'new-generation' });
  assert.throws(() => publishFileLock(lock, { generation: 'loser' }), { code: 'EEXIST' });
  assert.match(readFileSync(lock, 'utf8'), /new-generation/);

  const snapshot = { launches: [], fileUrls: [], connectTargets: [], userTabs: [], guardedActions: ['click'],
    uploads: [{ path: 'a', realPath: 'b' }], workflows: [{ name: 'w', digest: 'd', riskySteps: [1] }], workflowActions: [] };
  const grants = deserializeApprovalGrants(snapshot);
  assert.ok(grants.uploadRealPaths.has('b'));
  assert.ok(grants.workflowSteps.get('w').has(1));
  assert.deepEqual(serializeApprovalGrants(grants), snapshot);
  assert.throws(() => deserializeApprovalGrants({ ...snapshot, uploads: [{ path: 'a' }] }), /invalid approval snapshot/);
  assert.throws(() => deserializeApprovalGrants({ ...snapshot, workflows: [{ name: 'w', digest: 'd', riskySteps: [null] }] }), /invalid approval snapshot/);

  assert.equal(defaultObservationBudget('lazy'), 64 * 1024);
  assert.equal(defaultObservationBudget('full'), undefined);
  const image = { type: 'image', mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKb0AAAAASUVORK5CYII=' };
  const rendered = { content: [image] };
  assert.equal(validateDomainToolResult(rendered), rendered);
  assert.throws(() => validateDomainToolResult({ content: [{ ...image, data: image.data + '\n' }] }), /invalid PNG/);
  assert.throws(() => validateDomainToolResult({ content: [{ ...image, mimeType: 'image/jpeg' }] }), /invalid PNG/);

  await service.close();
  await assert.rejects(command('config.show'), { code: 'WCU_MANAGEMENT_CLOSED' });
  console.log('PASS D1 management identity, control frames, policy, locking and image budget');
} finally {
  await Promise.allSettled(channels.map(channel => channel.close()));
  await service.close().catch(() => {});
  for (const registry of ports) registry.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
