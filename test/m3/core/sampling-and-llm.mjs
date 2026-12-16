import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Readable } from 'node:stream';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createApplication, resolveLlmConfig } from '../../../mcp/app-runtime.mjs';
import { createConfigWatcher, loadStartup, projectConfigToEnv, redactedConfigSummary, validateConfigObject } from '../../../mcp/config.mjs';
import { createManagementService } from '../../../mcp/management-service.mjs';
import { createHttpPairingStore, serveHttp } from '../../../mcp/mcp-http.mjs';
import { startModernStdio } from '../../../mcp/mcp-stdio-modern.mjs';
import { createLegacyProtocol, createModernSampling, RpcFramer } from '../../../mcp/protocol.mjs';
import { stdioLaunchConfig } from '../../../mcp/stdio-config.mjs';

process.env.WCU_RUN_LIVE_DESKTOP = '0';
const root = mkdtempSync(path.join(tmpdir(), 'wcu-d1-core-'));
after(() => rmSync(root, { recursive: true, force: true }));

const configInvalid = { code: 'WCU_LLM_CONFIG_INVALID' };
const loopback = { provider: 'openai-compatible', endpoint: 'http://127.0.0.1/v1/chat/completions', model: 'fixture-model' };
const remote = { ...loopback, endpoint: 'https://model.invalid/v1/chat/completions' };
const fauxCredential = 'fixture-key-for-unit-test';

test('six validated schema paths and off by default', () => {
  const env = { WCU_DATA_DIR: root, WCU_RUN_LIVE_DESKTOP: '0', WCU_LLM_API_KEY: fauxCredential };
  const startup = loadStartup({ argv: [], env });
  const defaults = { provider: 'off', endpoint: '', model: '', credentialRef: '', maxTokens: 512, timeoutMs: 8000 };
  assert.deepEqual(startup.config.llm, defaults);
  assert.equal(startup.config.concurrency.brokerMode, 'auto');
  assert.equal(resolveLlmConfig(startup.config).getCredential(), '');
  assert.equal(loadStartup({ argv: [], env: { ...env, WCU_BROKER_MODE: 'off' } }).config.concurrency.brokerMode, 'off');
  const config = { llm: { ...remote, credentialRef: 'env:WCU_LLM_API_KEY', maxTokens: 4096, timeoutMs: 30000 } };
  for (const projected of [
    startup.toStdioEnv(), stdioLaunchConfig(config).env,
    loadStartup({ argv: [], env: { ...env, WCU_SETTINGS_JSON: JSON.stringify(config) } }).toStdioEnv(),
    projectConfigToEnv({ ...startup.config, llm: { ...config.llm, apiKey: fauxCredential } }, { env }),
  ]) assert.ok(!JSON.stringify(projected).includes(fauxCredential));
  assert.deepEqual(JSON.parse(stdioLaunchConfig(config).env.WCU_SETTINGS_JSON).llm, config.llm);
  assert.ok(!JSON.stringify(redactedConfigSummary(config)).includes(fauxCredential));
  for (const [key, value] of [
    ['provider', 'http'], ['endpoint', 'http://model.invalid'], ['model', 'x'.repeat(129)],
    ['credentialRef', fauxCredential], ['maxTokens', 0], ['maxTokens', 4097], ['maxTokens', 1.5],
    ['timeoutMs', 99], ['timeoutMs', 30001],
  ]) {
    const invalid = { llm: { [key]: value } };
    assert.equal(validateConfigObject(invalid).valid, false);
    assert.throws(() => resolveLlmConfig(invalid), configInvalid);
  }
  assert.throws(() => loadStartup({ argv: [], env: { ...env,
    WCU_SETTINGS_JSON: JSON.stringify({ llm: { credentialRef: fauxCredential } }),
  } }), error => error.code === configInvalid.code && !error.message.includes(fauxCredential));
});

test('endpoints require literal loopback for HTTP and credential-free access', () => {
  for (const endpoint of [loopback.endpoint, 'http://[::1]:321/v1/chat/completions', 'https://127.0.0.1/v1/chat/completions']) {
    assert.equal(resolveLlmConfig({ llm: { ...loopback, endpoint } }).getCredential(), '');
  }
  for (const endpoint of ['http://localhost/v1', 'http://127.1/v1', 'http://2130706433/v1', 'http://[0:0:0:0:0:0:0:1]/v1',
    'http://127.0.0.2/v1', 'https://model.invalid/v1?', 'https://model.invalid/v1#', 'https://@model.invalid/v1',
    'https://user:pass@model.invalid/v1', 'https://model.invalid\\v1', 'ws://127.0.0.1/v1']) {
    assert.throws(() => resolveLlmConfig({ llm: { ...loopback, endpoint } }), configInvalid);
  }
  for (const llm of [remote, { ...remote, endpoint: 'https://127.1/v1' }, { ...loopback, model: '  ' }, { ...loopback, endpoint: '' }]) {
    assert.throws(() => resolveLlmConfig({ llm }), configInvalid);
  }
  const config = { llm: { ...remote, credentialRef: 'env:WCU_LLM_API_KEY' } };
  for (const value of [undefined, '', 'x\r\ny']) {
    assert.throws(() => resolveLlmConfig(config, { env: { WCU_LLM_API_KEY: value } }), configInvalid);
  }
  const resolved = resolveLlmConfig(config, { env: { WCU_LLM_API_KEY: `  ${fauxCredential}  ` } });
  assert.equal(resolved.getCredential(), fauxCredential);
  assert.ok(!JSON.stringify(resolved).includes(fauxCredential));
});

test('invalid LLM hot reload keeps the committed snapshot and redacts field values', () => {
  const configFile = path.join(root, 'config.json');
  writeFileSync(configFile, JSON.stringify({ llm: { ...loopback, credentialRef: fauxCredential } }));
  const watcher = createConfigWatcher({ configFile, initialConfig: { llm: loopback }, watchFile: false });
  try {
    const rejected = watcher.reloadFromDisk();
    assert.match(rejected.error, /^WCU_LLM_CONFIG_INVALID/);
    assert.ok(!rejected.error.includes(fauxCredential));
    assert.equal(watcher.getState().committed.llm.endpoint, loopback.endpoint);
  } finally {
    watcher.close();
    rmSync(configFile);
  }
});

test('management update commands keep injected check and staging dependencies', async t => {
  const env = { WCU_DATA_DIR: root, WCU_RUN_LIVE_DESKTOP: '0' };
  const registries = ['https://registry.invalid'];
  const fetchImpl = () => assert.fail('Unexpected network request');
  const stageUpdate = () => {};
  const verifyInstall = () => {};
  const probe = () => {};
  const check = async options => {
    assert.equal(options.registries, registries);
    assert.equal(options.fetchImpl, fetchImpl);
    return { updateAvailable: true, latestVersion: '2.0.0' };
  };
  const apply = async options => {
    assert.equal(options.installDir, root);
    assert.equal(options.targetVersion, '2.0.0');
    assert.equal(options.stageUpdate, stageUpdate);
    assert.equal(options.verifyInstall, verifyInstall);
    assert.equal(options.probe, probe);
    return { ok: true, updated: true };
  };
  const service = createManagementService({ env, registries, fetchImpl, stageUpdate, verifyInstall, probe, installDir: root,
    updateCheckImpl: check, updateApplyImpl: apply, identity: { identityKey: 'fixture' } });
  t.after(() => service.close());
  const invoke = (command, payload) => service.invoke({ command, payload,
    actor: { principal: 'local-user:fixture', source: 'cli' } });
  assert.equal((await invoke('update.check')).latestVersion, '2.0.0');
  assert.deepEqual(await invoke('update.apply', { targetVersion: '2.0.0' }), { ok: true, updated: true });
});

test('CLI update dynamically dispatches to the D2 command when present', async () => {
  const checkout = path.join(root, 'update-routing');
  mkdirSync(checkout);
  cpSync(new URL('../../../mcp', import.meta.url), path.join(checkout, 'mcp'), { recursive: true });
  cpSync(new URL('../../../package.json', import.meta.url), path.join(checkout, 'package.json'));
  writeFileSync(path.join(checkout, 'mcp', 'cli-commands', 'update.mjs'), `
    export async function run(options) {
      const { startup, managementService, appFactory, hostPorts, registries, fetchImpl,
        installDir, stageUpdate, verifyInstall, probe, flags } = options;
      return {
        brokerMode: startup.config.concurrency.brokerMode,
        wired: [typeof appFactory, typeof hostPorts.getPorts, typeof fetchImpl, typeof stageUpdate, typeof verifyInstall, typeof probe],
        registries, installDir, check: flags.check,
        result: await managementService.updateCheck(),
      };
    }
  `);
  const { runCli } = await import(pathToFileURL(path.join(checkout, 'mcp', 'cli.mjs')));
  const registries = ['https://registry.invalid'];
  const fetchImpl = () => assert.fail('Unexpected network request');
  const result = await runCli(['update', '--check'], {
    env: { WCU_DATA_DIR: checkout, WCU_RUN_LIVE_DESKTOP: '0' }, identity: { identityKey: 'fixture' },
    registries, fetchImpl, installDir: checkout, stageUpdate() {}, verifyInstall() {}, probe() {},
    updateCheckImpl: async options => {
      assert.equal(options.registries, registries);
      assert.equal(options.fetchImpl, fetchImpl);
      return { updateAvailable: false };
    },
  });
  assert.deepEqual(result, { brokerMode: 'auto', wired: Array(6).fill('function'),
    registries, installDir: checkout, check: true, result: { updateAvailable: false } });
});

function setWindowsAcl(file, wide) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $file = $env:WCU_D1_TEST_KEY_PATH
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [Security.AccessControl.FileSecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
    if ($env:WCU_D1_TEST_WIDE_ACL -eq '1') {
      $everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone, 'Read', 'Allow'))
    }
    [IO.File]::SetAccessControl($file, $acl)
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], {
    env: { ...process.env, WCU_D1_TEST_KEY_PATH: file, WCU_D1_TEST_WIDE_ACL: wide ? '1' : '0' },
    windowsHide: true, stdio: 'pipe',
  });
}

test('file credential must be private, single-line UTF-8, and reached without links', () => {
  const controlRoot = path.join(root, 'control');
  const credentials = path.join(controlRoot, 'credentials');
  const key = path.join(credentials, 'llm-key');
  mkdirSync(credentials, { recursive: true, mode: 0o700 });
  writeFileSync(key, `  ${fauxCredential}  \r\n`);
  if (process.platform === 'win32') setWindowsAcl(key, true);
  else chmodSync(key, 0o644);
  const config = { llm: { ...remote, credentialRef: 'file:llm-key' } };
  const resolve = () => resolveLlmConfig(config, { controlRoot, env: {} });
  assert.throws(resolve, configInvalid);
  if (process.platform === 'win32') setWindowsAcl(key, false);
  else chmodSync(key, 0o600);
  const resolved = resolve();
  assert.equal(resolved.getCredential(), fauxCredential);
  for (const bytes of ['one\ntwo', 'one\n\n', Buffer.from([255]), '']) {
    writeFileSync(key, bytes);
    assert.throws(resolved.getCredential, configInvalid);
  }
  writeFileSync(key, fauxCredential);
  const original = key + '.original';
  renameSync(key, original);
  try {
    symlinkSync(original, key, 'file');
    assert.throws(resolve, configInvalid);
    rmSync(key);
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
  }
  renameSync(original, key);
  const otherDirectory = credentials + '.original';
  renameSync(credentials, otherDirectory);
  symlinkSync(otherDirectory, credentials, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(resolve, configInvalid);
});

const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
const cancel = requestId => ({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } });
const prompt = { messages: [{ role: 'user', content: { type: 'text', text: 'Summarize fixture.' } }], maxTokens: 16 };
const answer = { role: 'assistant', content: { type: 'text', text: 'fixture summary' }, model: 'fake' };

async function samplingFixture(t, sample = ctx => ctx.sampleMessage(prompt), options = {}) {
  const events = [];
  const protocol = createLegacyProtocol({
    ...options, serverInfo: { name: 'fixture', version: '1' }, createContext: ctx => ctx,
    executor: { callTool: ctx => {
      if (!ctx.sampleMessage) throw new Error('WCU_SAMPLING_UNAVAILABLE');
      return sample(ctx);
    } },
  });
  t.after(() => protocol.close());
  const send = event => events.push(event);
  const init = capabilities => protocol.handle(rpc(0, 'initialize', { protocolVersion: '2025-11-25', capabilities }), send);
  const call = id => protocol.handle(rpc(id, 'tools/call', { name: 'fake' }), send);
  await init({ sampling: {} });
  return { protocol, events, init, call };
}

test('legacy sampling uses independent IDs and accepts only scoped text results', async t => {
  const { protocol, events, call } = await samplingFixture(t);
  const other = await samplingFixture(t);
  const left = call(7), right = call('7');
  const [first, second] = events;
  assert.match(first.id, /^wcu-sampling-/);
  assert.notEqual(first.id, second.id);
  assert.deepEqual(first.params, prompt);
  assert.equal(first.method, 'sampling/createMessage');
  assert.equal(await other.protocol.handle(reply(first.id, answer)), null);
  assert.equal(await protocol.handle(reply(second.id, answer)), null);
  assert.deepEqual(await right, reply('7', answer));
  await protocol.handle(reply(first.id, { ...answer, content: { type: 'image', data: 'bad' } }));
  assert.equal((await left).error.message, 'WCU_SAMPLING_UNAVAILABLE');
});

test('legacy sampling maps refusal, typed parent or sample cancellation, and expiry', async t => {
  const { protocol, events, call } = await samplingFixture(t, undefined, { samplingTimeoutMs: 100 });
  const denied = call(1);
  await protocol.handle({ jsonrpc: '2.0', id: events.at(-1).id, error: { code: -32000, message: 'private denial text' } });
  assert.equal((await denied).error.message, 'WCU_SAMPLING_DENIED');
  const parentCancelled = call(2);
  const childId = events.at(-1).id;
  await protocol.handle(cancel('2'));
  assert.equal(events.at(-1).id, childId);
  await protocol.handle(cancel(2));
  assert.equal((await parentCancelled).error.message, 'COMPUTER_USE_CANCELLED');
  assert.deepEqual(events.at(-1), cancel(childId));
  await protocol.handle(reply(childId, answer));
  const childCancelled = call(3);
  await protocol.handle(cancel(events.at(-1).id));
  assert.equal((await childCancelled).error.message, 'COMPUTER_USE_CANCELLED');
  const expired = call(4);
  const expiredId = events.at(-1).id;
  const [expiredResult] = await Promise.all([expired, delay(120)]);
  assert.equal(expiredResult.error.message, 'WCU_SAMPLING_TIMEOUT');
  assert.deepEqual(events.at(-1), cancel(expiredId));
});

test('legacy sampling aborts unfinished children on parent exit and requires a capable transport', async t => {
  let captured, unfinished;
  const { protocol, events, call, init } = await samplingFixture(t, ctx => {
    captured = ctx.sampleMessage;
    unfinished = captured(prompt).catch(error => error.code);
    return {};
  });
  await call(1);
  assert.equal(await unfinished, 'WCU_SAMPLING_UNAVAILABLE');
  assert.deepEqual(events.at(-1), cancel(events[0].id));
  await assert.rejects(captured(prompt), { code: 'WCU_SAMPLING_UNAVAILABLE' });
  assert.equal((await protocol.handle(rpc(2, 'tools/call', { name: 'fake' }))).error.message, 'WCU_SAMPLING_UNAVAILABLE');
  await init({});
  assert.equal((await call(3)).error.message, 'WCU_SAMPLING_UNAVAILABLE');
});

const sdkInputRequired = Object.assign(spec => ({ resultType: 'input_required', ...spec }), {
  createMessage: params => ({ method: 'sampling/createMessage', params }),
});
function sdkRequest(id, { state, responses, capability = true } = {}) {
  return { id, signal: new AbortController().signal, envelope: {
    clientCapabilities: capability ? { sampling: {} } : {},
  }, requestState: () => state, inputResponses: responses };
}

test('modern sampling resumes one execution and rejects replay and mismatched request scope', async t => {
  const sampling = createModernSampling({ inputRequired: sdkInputRequired });
  t.after(() => sampling.close());
  const request = { method: 'tools/call', params: { name: 'fixture', _meta: { 'computer-use-mcp/browserSession': 'scope' } } };
  let executions = 0, captured;
  const execute = async (context, sample) => {
    executions++;
    assert.equal(context.id, 7);
    captured = sample;
    return sample(prompt);
  };
  const offered = await sampling.run(request, sdkRequest(7), execute);
  const key = Object.keys(offered.inputRequests)[0];
  assert.deepEqual(offered.inputRequests[key], sdkInputRequired.createMessage(prompt));
  const followup = sdkRequest('7', { state: offered.requestState, responses: { [key]: answer } });
  const different = { ...request, params: { name: request.params.name } };
  await assert.rejects(sampling.run(different, followup, execute), { code: 'WCU_SAMPLING_UNAVAILABLE' });
  const otherConnection = createModernSampling({ inputRequired: sdkInputRequired });
  await assert.rejects(otherConnection.run(request, followup, execute), { code: 'WCU_SAMPLING_UNAVAILABLE' });
  assert.deepEqual(await sampling.run(request, followup, execute), answer);
  assert.equal(executions, 1);
  await assert.rejects(sampling.run(request, followup, execute), { code: 'WCU_SAMPLING_UNAVAILABLE' });
  await assert.rejects(captured(prompt), { code: 'WCU_SAMPLING_UNAVAILABLE' });
  await sampling.run(request, sdkRequest(8, { capability: false }), (_, sample) => assert.equal(sample, undefined));
});

test('modern sampling maps denial, cancellation and budget expiry back to the original execution', async t => {
  const sampling = createModernSampling({ inputRequired: sdkInputRequired, timeoutMs: 100 });
  t.after(() => sampling.close());
  const request = { method: 'tools/call', params: { name: 'fixture' } };
  const execute = (_, sample) => sample(prompt).catch(error => error.code);
  const denied = await sampling.run(request, sdkRequest(9), execute);
  assert.equal(await sampling.run(request, sdkRequest(10, { state: denied.requestState }), execute), 'WCU_SAMPLING_DENIED');
  const cancelled = await sampling.run(request, sdkRequest(11), execute);
  const key = Object.keys(cancelled.inputRequests)[0];
  const responses = { [key]: { action: 'cancel' } };
  assert.equal(await sampling.run(request, sdkRequest(12, { state: cancelled.requestState, responses }), execute),
    'COMPUTER_USE_CANCELLED');
  const expired = await sampling.run(request, sdkRequest(13), execute);
  await delay(120);
  assert.equal(await sampling.run(request, sdkRequest(14, { state: expired.requestState }), execute), 'WCU_SAMPLING_TIMEOUT');
});

test('application HTTP session carries parsed LLM and request-local sampling for F', async t => {
  const env = { WCU_DATA_DIR: root, WCU_SETTINGS_JSON: JSON.stringify({ llm: loopback }) };
  const startup = loadStartup({ argv: [], env });
  const seen = [];
  const app = createApplication({ startup, identity: { identityKey: 'fixture' }, llmEnv: env }, { onCompletedCall: event => seen.push(event.context) });
  t.after(() => app.close());
  const session = app.createSession({ principal: 'http-client:fixture', connectionId: 'http-fixture', transport: 'http-modern' });
  const context = session.createContext({
    requestId: 20, signal: new AbortController().signal, notify() {}, clientCapabilities: { sampling: {} },
    approvalInput: { kind: 'multi-round', state: () => undefined, require: sdkInputRequired },
  });
  assert.equal(context.llm.endpoint, loopback.endpoint);
  assert.equal(context.llm.getCredential(), '');
  await session.executor.callTool(context, 'windows_computer_use_wait', { milliseconds: 1 });
  assert.equal(seen.at(-1).llm.provider, 'openai-compatible');
  assert.equal(seen.at(-1).requestId, 20);
  await assert.rejects(seen.at(-1).sampleMessage(prompt), { code: 'WCU_SAMPLING_UNAVAILABLE' });
});

const sdkRequire = createRequire(process.env.WCU_TEST_SDK_ROOT
  ? path.resolve(process.env.WCU_TEST_SDK_ROOT, 'package.json') : import.meta.url);
const sdkAvailable = (() => {
  try { return sdkRequire.resolve('@modelcontextprotocol/server'); }
  catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; return null; }
})();
const importSdk = specifier => import(pathToFileURL(sdkRequire.resolve(specifier).replace(/\.cjs$/, '.mjs')));

test('modern stdio uses the installed SDK multi-round seam', { skip: !sdkAvailable }, async t => {
  const sdk = { ...await importSdk('@modelcontextprotocol/server'), ...await importSdk('@modelcontextprotocol/server/stdio') };
  const input = new PassThrough(), output = new PassThrough();
  const frames = [], errors = [];
  const parser = new RpcFramer({ onMessage: frame => frames.push(frame), onError: error => errors.push(error) });
  output.on('data', chunk => parser.push(chunk));
  let executionCount = 0;
  const transport = await startModernStdio({
    serverInfo: { name: 'fixture', version: '1' }, getInstructions: () => '', onCatalogChanged: () => () => {},
    createContext: options => options,
    executor: { async callTool(context) {
      executionCount++;
      assert.equal(context.requestId, 50);
      const result = await context.sampleMessage(prompt);
      return { content: [result.content] };
    } },
  }, { input, output, load: () => sdk, reportError: error => errors.push(error) });
  t.after(() => transport.close());
  const receive = async id => {
    for (let i = 0; i < 300; i++) {
      const event = frames.find(frame => frame.id === id);
      if (event) return event;
      await delay(10);
    }
    assert.fail(`No frame for ${id}`);
  };
  const parent = { name: 'fixture', _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': { sampling: {} },
  } };
  const send = (id, params) => input.write(JSON.stringify(rpc(id, 'tools/call', params)) + '\n');
  send(50, parent);
  const offered = (await receive(50)).result;
  assert.equal(offered.resultType, 'input_required');
  const key = Object.keys(offered.inputRequests)[0];
  send('50', { ...parent, requestState: offered.requestState, inputResponses: { [key]: answer } });
  assert.deepEqual((await receive('50')).result.content, [answer.content]);
  assert.equal(executionCount, 1);
  assert.deepEqual(errors, []);
});

for (const protocol of ['legacy', 'modern']) {
  test(`${protocol} HTTP sampling round trips within one authenticated loopback session`, {
    skip: protocol === 'modern' && !sdkAvailable, timeout: 45_000,
  }, async t => {
    // Preserve the Windows runtime environment (SystemRoot, TEMP, module
    // paths) needed by the private pairing store, excluding product overrides.
    const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WCU_|DSH_|NODE_OPTIONS$)/i.test(key)));
    const env = { ...base, WCU_DATA_DIR: path.join(root, protocol), WCU_SETTINGS_JSON: JSON.stringify({ llm: loopback }) };
    const startup = loadStartup({ argv: [], env });
    const store = createHttpPairingStore({ controlRoot: startup.paths.controlRoot, env });
    const client = await store.pair({ label: 'Sampling test' });
    const other = await store.pair({ label: 'Other principal' });
    const name = 'windows_computer_use_wait';
    let executions = 0;
    const listener = await serveHttp({ startup, env, protocol, port: 0,
      ...(protocol === 'modern' && { loadModernSdk: () => importSdk('@modelcontextprotocol/server') }),
      appFactory: () => createApplication({ startup, identity: { identityKey: 'fixture' } }, {
        approval: {
          prepare: () => ({ decision: { kind: 'allow' } }),
          async authorize(context) {
            executions++;
            assert.equal(context.llm.endpoint, loopback.endpoint);
            assert.deepEqual(await context.sampleMessage({ ...prompt, signal: AbortSignal.timeout(4_000) }), answer);
          },
        },
      }),
    });
    t.after(() => listener.close());
    const headers = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
    const send = (message, extra = {}, pairing = client) => fetch(listener.url, {
      method: 'POST', headers: { ...headers, authorization: `Bearer ${pairing.token}`, ...extra },
      body: JSON.stringify(message), signal: AbortSignal.timeout(5_000), redirect: 'error',
    });
    const params = { name, arguments: { milliseconds: 1 } };

    if (protocol === 'legacy') {
      const init = await send(rpc(300, 'initialize', { protocolVersion: '2025-11-25', capabilities: { sampling: {} } }));
      assert.equal(init.status, 200);
      await init.json();
      const session = { 'mcp-session-id': init.headers.get('mcp-session-id'), 'mcp-protocol-version': '2025-11-25' };
      const response = await send(rpc(301, 'tools/call', params), session);
      const lines = createInterface({ input: Readable.fromWeb(response.body) });
      let completed;
      for await (const line of lines) {
        if (!line.startsWith('data: ') || !line.slice(6).trim()) continue;
        const frame = JSON.parse(line.slice(6));
        if (frame.method === 'sampling/createMessage') {
          assert.equal((await send(reply(frame.id, answer), session, other)).status, 404);
          assert.equal((await send(reply(frame.id, answer), session)).status, 202);
        } else if (frame.id === 301) {
          completed = frame.result;
        }
      }
      assert.equal(completed?.isError, undefined);
      assert.equal(JSON.parse(completed.content[0].text).milliseconds, 1);
    } else {
      params._meta = {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': { sampling: {} },
      };
      const route = { 'mcp-method': 'tools/call', 'mcp-name': name, 'mcp-protocol-version': '2026-07-28' };
      const read = async (id, retry, pairing) => {
        const response = await send(rpc(id, 'tools/call', { ...params, ...retry }), route, pairing);
        const raw = await response.text();
        const frame = raw.split('\n').find(line => line.startsWith('data: ') && line.slice(6).trim());
        return JSON.parse(frame ? frame.slice(6) : raw);
      };
      const offered = (await read(301)).result;
      assert.equal(offered.resultType, 'input_required');
      const key = Object.keys(offered.inputRequests)[0];
      const retry = { requestState: offered.requestState, inputResponses: { [key]: answer } };
      assert.ok((await read(302, retry, other)).error);
      const completed = (await read(303, retry)).result;
      assert.equal(completed.isError, undefined, completed.content?.[0]?.text);
      assert.equal(JSON.parse(completed.content[0].text).milliseconds, 1);
    }
    assert.equal(executions, 1);
  });
}
