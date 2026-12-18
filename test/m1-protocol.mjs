import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { createStandaloneRuntime } from '../mcp/standalone-runtime.mjs';
import { loadStartup } from '../mcp/config.mjs';
import { createDraftObject, writeDraft } from '../mcp/workflow-recorder.mjs';
import { getCase } from '../mcp/test-cases.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createLegacyProtocol, RpcFramer } from '../mcp/protocol.mjs';
import { BROWSER_SESSION_META } from '../mcp/mcp-request-context.mjs';
import { createServerConnection } from '../mcp/server.mjs';
import { startModernStdio } from '../mcp/mcp-stdio-modern.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const tool = (id, name, args, _meta) => request(id, 'tools/call', { name: name, arguments: args, _meta });
const json = result => JSON.parse(result.content[0].text);
const cancelled = requestId => ({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } });
const start = performance.now();

test('C-171–C-177 legacy handshake, typed cancellation, framing and connection directory', async () => {
  const left = createLegacyProtocol(createServerConnection());
  const right = createLegacyProtocol(createServerConnection());
  const events = [];
  const send = message => events.push(message);
  for (const protocolVersion of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
    assert.equal((await left.handle(request(1, 'initialize', { protocolVersion }))).result.protocolVersion, protocolVersion);
  }
  const old = Buffer.from(JSON.stringify(request('framed', 'ping')));
  const replies = [];
  const frames = new RpcFramer({ onMessage: (message, mode) => replies.push([message.id, mode]), onError: assert.fail });
  frames.push(Buffer.concat([Buffer.from(`Content-Length: ${old.length}\r\n\r\n`), old, Buffer.from(JSON.stringify(request('line', 'ping')) + '\n')]));
  assert.deepEqual(replies, [['framed', 'headers'], ['line', 'line']]);

  const number = left.handle(tool(7, 'wait', { milliseconds: 250 }, { progressToken: 0 }), send);
  const string = left.handle(tool('7', 'wait', { milliseconds: 1 }, { progressToken: '7' }), send);
  assert.equal((await left.handle(request(7, 'ping'))).error.code, -32600);
  await right.handle(cancelled('7'));
  await left.handle(cancelled(7));
  assert.match((await number).result.content[0].text, /^COMPUTER_USE_CANCELLED/);
  assert.equal(json((await string).result).milliseconds, 1);
  assert.deepEqual(events.filter(e => e.method === 'notifications/progress').map(e => [e.params.progressToken, e.params.progress]), [[0, 0], ['7', 0], ['7', 1]]);

  const initial = (await right.handle(request(2, 'tools/list'))).result.tools.length;
  await left.handle(tool(8, 'tools', { operation: 'disable', names: ['wait'] }), send);
  await left.handle(tool(8, 'tools', { operation: 'disable', names: ['wait'] }), send);
  assert.equal(events.filter(e => e.method === 'notifications/tools/list_changed').length, 1);
  assert.equal((await left.handle(request(3, 'tools/list'))).result.tools.length, initial - 1);
  assert.equal((await right.handle(request(3, 'tools/list'))).result.tools.length, initial);
  assert.equal((await left.handle(request(4, 'resources/list'))).result.resources.length, 6);
  assert.equal((await left.handle(request(5, 'resources/read', { uri: 'unknown' }))).error.code, -32602);
  assert.equal((await left.handle(tool(5, 'wait', { milliseconds: '1' }))).result.isError, true);
  const closing = right.handle(tool(6, 'wait', { milliseconds: 250 }));
  right.close();
  assert.equal((await closing).result.isError, true);
});

test('C-173/C-179 standalone legacy stdio replies in the request frame format without loading the SDK', { timeout: 5000 }, async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../mcp/server.mjs', import.meta.url))], {
    env: { ...process.env, NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1', WCU_BROWSER_ENABLED: '0' }, windowsHide: true,
  });
  const received = [];
  const parser = new RpcFramer({ onMessage: (reply, mode) => received.push([reply, mode]), onError: assert.fail });
  child.stdout.on('data', chunk => parser.push(chunk));
  child.stderr.resume();
  const end = once(child, 'close');
  const kill = setTimeout(() => child.kill(), 4000);
  try {
    const headerRequest = Buffer.from(JSON.stringify(request(2, 'initialize', { protocolVersion: '2024-11-05' })));
    child.stdin.end(Buffer.concat([
      Buffer.from(`Content-Length: ${headerRequest.length}\r\n\r\n`), headerRequest,
      Buffer.from(JSON.stringify(request('2', 'ping')) + '\n'),
    ]));
    assert.deepEqual(await end, [0, null]);
    assert.deepEqual(received.map(([reply, mode]) => [reply.id, mode]), [[2, 'headers'], ['2', 'line']]);
    assert.equal(received[0][0].result.protocolVersion, '2024-11-05');
  } finally { clearTimeout(kill); }
});

test('C-174 / CFG-026 relaxed discovery keeps canonical describe, nested arrays and validation', async () => {
  const protocol = createLegacyProtocol(createServerConnection({ schemaCompat: 'relaxed' }));
  const tools = (await protocol.handle(request(1, 'tools/list'))).result.tools;
  const schema = name => tools.find(tool => tool.name === name).inputSchema;
  assert.equal(Object.hasOwn(schema('health'), 'properties'), false);
  const description = json((await protocol.handle(tool(2, 'tools', { operation: 'describe', names: ['health'] }))).result);
  assert.deepEqual(description.inputSchema.properties, {});
  const { steps, testCase } = schema('batch').properties;
  assert.equal(steps.items.properties.arguments.additionalProperties, undefined);
  assert.equal(testCase.properties.parameters.additionalProperties, undefined);
  assert.equal(testCase.properties.values.additionalProperties, undefined);
  assert.equal(schema('keypress').properties.thenKeys.items.type, 'array');
  for (const name of ['accessibility_tree', 'close_window', 'set_value', 'batch']) {
    assert.equal(schema(name).properties.windowId.type, 'string');
  }
  for (const args of [
    { windowId: 'wrong' }, { windowId: 'uia:hwnd:1:pid:2', processId: 3 },
    { windowId: 'uia:hwnd:1:pid:2', nativeWindowHandle: 3 },
    { windowId: 'uia:hwnd:1:pid:2', scope: 'desktop' },
    { windowId: 'uia:hwnd:1:pid:2', browserTab: 'tab' },
    { windowId: 'uia:hwnd:9007199254740992:pid:2' }, { windowTitle: '   ' },
  ]) {
    const result = (await protocol.handle(tool(42, 'accessibility_tree', args))).result;
    assert.match(result.content[0].text, /INVALID_ARGUMENTS/);
  }
  assert.match((await protocol.handle(tool(3, 'health', { unexpected: true }))).result.content[0].text, /INVALID_ARGUMENTS/);
});

test('C-172/C-194 legacy elicitation is negotiated and bound to one call', async () => {
  const app = createServerConnection({ approval: { async authorize(context) {
    assert.equal(context.approvalInput.kind, 'elicitation');
    const answer = await context.approvalInput.request({ message: 'Fixture prompt', requestedSchema: { type: 'object', properties: {} } });
    if (answer.action !== 'accept') throw new Error('WCU_APPROVAL_DENIED');
  } } });
  const protocol = createLegacyProtocol(app);
  await protocol.handle(request(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: { elicitation: {} } }));
  const reply = await protocol.handle(tool(2, 'wait', { milliseconds: 1 }), message => {
    if (message.method === 'elicitation/create') {
      void protocol.handle({ jsonrpc: '2.0', id: message.id, result: { action: 'decline' } });
    }
  });
  assert.match(reply.result.content[0].text, /^WCU_APPROVAL_DENIED/);
});

async function installedSdk() {
  const require = createRequire(process.env.WCU_TEST_SDK_ROOT
    ? resolve(process.env.WCU_TEST_SDK_ROOT, 'package.json') : import.meta.url);
  if (!process.env.WCU_TEST_SDK_ROOT) {
    try { require.resolve('@modelcontextprotocol/server'); }
    catch (error) { if (error.code === 'MODULE_NOT_FOUND') return undefined; throw error; }
    return { ...await import('@modelcontextprotocol/server'), ...await import('@modelcontextprotocol/server/stdio') };
  }
  const imported = async specifier => import(pathToFileURL(require.resolve(specifier).replace(/\.cjs$/, '.mjs')));
  return { ...await imported('@modelcontextprotocol/server'), ...await imported('@modelcontextprotocol/server/stdio') };
}

test('C-172–C-177 modern SDK discovers, subscribes and calls the same executor', async t => {
  const sdk = await installedSdk();
  if (!sdk) return t.skip('Optional @modelcontextprotocol/server@2.5.0 is absent');
  const input = new PassThrough(), output = new PassThrough();
  const errors = [], messages = [];
  const parser = new RpcFramer({ onMessage: value => messages.push(value), onError: error => errors.push(error) });
  output.on('data', chunk => parser.push(chunk));
  const approvedContext = [], rounds = new Map();
  const waiting = Promise.withResolvers();
  const app = createServerConnection({ schemaCompat: 'relaxed', approval: {
    verifyRequestState(token) {
      const round = rounds.get(token);
      if (!round) throw new Error('Unknown fixture approval');
      return round;
    },
    authorize(context, name, args) {
      approvedContext.push(context);
      if (args.milliseconds === 200) waiting.resolve();
      if (args.milliseconds !== 2) return;
      const round = context.approvalInput.state();
      if (round) {
        assert.equal(round.connection, context.connectionId);
        assert.equal(round.name, name);
        assert.equal(round.workspace, context.browserSession);
        assert.equal(context.approvalInput.responses.approval.action, 'accept');
        rounds.delete(round.token);
        return;
      }
      const token = randomUUID();
      rounds.set(token, { token, connection: context.connectionId, name, workspace: context.browserSession });
      return { inputRequired: { requestState: token, inputRequests: { approval: sdk.inputRequired.elicit({
        message: 'Fixture approval', requestedSchema: { type: 'object', properties: {} },
      }) } } };
    },
  } });
  const handle = await startModernStdio(app, { input, output, load: () => sdk, reportError: error => errors.push(error) });
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'm1-fixture', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
  };
  const write = value => input.write(JSON.stringify({ ...value, params: { ...value.params, _meta: { ...meta, ...value.params?._meta } } }) + '\n');
  async function receive(predicate) {
    const deadline = Date.now() + 3000;
    let message;
    while (!(message = messages.find(predicate)) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(message, JSON.stringify(messages));
    assert.equal(message.error, undefined, JSON.stringify(message));
    return message;
  }
  try {
    write(request(1, 'server/discover'));
    assert.deepEqual((await receive(m => m.id === 1)).result.supportedVersions, ['2026-07-28']);
    write(request(2, 'subscriptions/listen', { notifications: { toolsListChanged: true } }));
    await receive(m => m.method === 'notifications/subscriptions/acknowledged');
    write(request(3, 'tools/list'));
    const listing = (await receive(m => m.id === 3)).result.tools;
    assert.equal(listing.length, 26);
    assert.equal(listing.find(t => t.name === 'health').inputSchema.properties, undefined);
    write(tool(4, 'tools', { operation: 'disable', names: ['wait'] }));
    await receive(m => m.method === 'notifications/tools/list_changed');
    await receive(m => m.id === 4);
    write(tool(5, 'wait', { milliseconds: 1 }, { progressToken: 'modern', [BROWSER_SESSION_META]: 'modern-worker' }));
    assert.equal(json((await receive(m => m.id === 5)).result).milliseconds, 1);
    assert.equal((await receive(m => m.method === 'notifications/progress')).params.progressToken, 'modern');
    assert.equal(approvedContext.at(-1).browserSession, 'modern-worker');
    write(request(6, 'resources/list'));
    assert.equal((await receive(m => m.id === 6)).result.resources.length, 6);

    write(tool(7, 'wait', { milliseconds: 200 }));
    await waiting.promise;
    write(request(7, 'tools/list'));
    write(tool('7', 'wait', { milliseconds: 1 }));
    write(cancelled(7));
    await receive(m => m.id === '7');
    assert.equal(messages.find(m => m.id === 7).error.code, -32600);
    assert.equal(approvedContext.find(context => context.requestId === 7).signal.aborted, true);
    assert.equal(messages.filter(m => m.id === 7).length, 1);

    const firstRound = tool(8, 'wait', { milliseconds: 2 }, { [BROWSER_SESSION_META]: 'modern-worker' });
    write(firstRound);
    const { result: required } = await receive(m => m.id === 8);
    assert.equal(required.resultType, 'input_required', JSON.stringify(required));
    assert.ok(required.inputRequests.approval);
    write({ ...firstRound, id: 9, params: { ...firstRound.params,
      requestState: required.requestState, inputResponses: { approval: { action: 'accept', content: {} } },
    } });
    assert.equal(json((await receive(m => m.id === 9)).result).milliseconds, 2);
    assert.equal(rounds.size, 0);
    assert.deepEqual(errors, []);
  } finally {
    await handle.close();
    await app.close();
  }
  console.log(JSON.stringify({ matrix: 'C-171–C-177/C-194', versions: ['2025-11-25', '2026-07-28'], platform: process.platform, node: process.version, elapsedMs: Math.round(performance.now() - start) }));
});

test('FIX1 Codex B1 · modern approval rejects a draft replaced between rounds', { timeout: 10000 }, async t => {
  const sdk = await installedSdk();
  if (!sdk) return t.skip('Optional @modelcontextprotocol/server@2.5.0 is absent');
  const root = await mkdtemp(join(os.tmpdir(), 'wcu-review-round-'));
  const previous = Object.fromEntries(['NODE_ENV', 'WCU_TEST_LEGACY_BACKEND', 'WCU_TEST_CASE_DIR', 'WCU_TEST_NO_TAKEOVER']
    .map(name => [name, process.env[name]]));
  Object.assign(process.env, { NODE_ENV: 'test', WCU_TEST_LEGACY_BACKEND: '1',
    WCU_TEST_CASE_DIR: join(root, 'workflows'), WCU_TEST_NO_TAKEOVER: '1' });
  const config = join(root, 'config.json');
  await writeFile(config, JSON.stringify({ policy: { approvalChannel: 'elicitation' } }));
  const readStartup = () => loadStartup({ argv: ['--config', config], env: { ...process.env, WCU_DATA_DIR: root } });
  const runtime = createStandaloneRuntime({ startup: readStartup(), readStartup, version: 'fixture',
    getBrowser: () => { throw new Error('This regression must not enter browser dispatch'); }, getLoadedBrowser: () => null,
    updateDesktop: async () => {} });
  const app = createServerConnection(runtime.connection);
  runtime.start(app);
  const input = new PassThrough(), output = new PassThrough();
  const messages = [];
  const parser = new RpcFramer({ onMessage: message => messages.push(message), onError: error => { throw error; } });
  output.on('data', chunk => parser.push(chunk));
  const handle = await startModernStdio(app, { input, output, load: () => sdk });
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'm1-fix1', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
  };
  async function send(rpc) {
    input.write(JSON.stringify({ ...rpc, params: { ...rpc.params, _meta: meta } }) + '\n');
    const expires = Date.now() + 5000;
    while (!messages.some(message => message.id === rpc.id) && Date.now() < expires) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const message = messages.find(message => message.id === rpc.id);
    assert.ok(message, JSON.stringify(messages));
    assert.equal(message.error, undefined, JSON.stringify(message));
    return message.result;
  }
  const draftId = 'draft-fix1-approval';
  const draft = suffix => createDraftObject({
    draftId, expectedOrigin: 'https://example.test', expectedRoute: 'https://example.test/' + suffix,
    steps: [{ type: 'navigate', urlTemplate: 'https://example.test/' + suffix, origin: 'https://example.test' }],
  });
  const args = { testCase: { operation: 'save_draft', draftId, name: 'Approval regression' } };
  try {
    await writeDraft(draft('first'));
    const required = await send(tool(41, 'batch', args));
    assert.equal(required.resultType, 'input_required', JSON.stringify(required));
    await writeDraft(draft('replacement'));
    const next = tool(42, 'batch', args);
    Object.assign(next.params, { requestState: required.requestState, inputResponses: { approval: { action: 'accept', content: {} } } });
    const outcome = await send(next);
    assert.equal(outcome.isError, true, JSON.stringify(outcome));
    assert.match(outcome.content[0].text, /WCU_APPROVAL_REQUIRED/);
    await assert.rejects(getCase(args.testCase.name), /TEST_CASE_NOT_FOUND/);
  } finally {
    await handle.close();
    await app.close();
    await runtime.close();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});


test('FIX2: the first stdio call is settled even when it initializes the runtime', { timeout: 10000 }, async () => {
  const root = await mkdtemp(join(os.tmpdir(), 'wcu-first-turn-'));
  const config = join(root, 'config.json'), channel = join(root, 'calls.jsonl');
  await writeFile(config, JSON.stringify({ learning: { mode: 'auto' } }));
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WCU_)/i.test(key)));
  const client = new McpTestClient(process.execPath, [
    fileURLToPath(new URL('../mcp/server.mjs', import.meta.url)), '--config', config, '--protocol', 'legacy',
  ], { env: { ...clean, NODE_ENV: 'test', WCU_DATA_DIR: root, WCU_EXPERIENCE_DIR: root,
    WCU_TEST_NO_TAKEOVER: '1', WCU_TEST_LEGACY_BACKEND: '1', WCU_TEST_DIRECT_ADAPTER: '1' } });
  try {
    const [, result] = await Promise.all([client.init(), client.call('batch', { testCase: { operation: 'list_drafts' } })]);
    assert.equal(result.isError, undefined, JSON.stringify(result));
    client.child.stdin.end();
    const exit = await Promise.race([client.exited, delay(5000, null, { ref: false })]);
    assert.equal(exit?.code, 0, client.stderr);
    assert.equal((await readFile(channel, 'utf8')).trim(), '');
  } finally {
    if (client.child.exitCode === null) await client.closeAsync();
    await rm(root, { recursive: true, force: true });
  }
});

test('FIX2: disconnect settles notes shown in an already closed workspace', async () => {
  const root = await mkdtemp(join(os.tmpdir(), 'wcu-closed-turn-'));
  const previous = Object.fromEntries(['NODE_ENV', 'WCU_TEST_LEGACY_BACKEND', 'WCU_EXPERIENCE_DIR']
    .map(key => [key, process.env[key]]));
  Object.assign(process.env, { NODE_ENV: 'test', WCU_TEST_LEGACY_BACKEND: '1', WCU_EXPERIENCE_DIR: root });
  const config = join(root, 'config.json'), channel = join(root, 'calls.jsonl');
  await writeFile(config, JSON.stringify({ learning: { mode: 'auto' } }));
  const readStartup = () => loadStartup({ argv: ['--config', config], env: { ...process.env, WCU_DATA_DIR: root } });
  const runtime = createStandaloneRuntime({ startup: readStartup(), readStartup, version: 'fixture',
    getBrowser: () => { throw new Error('Only the workspace fixture can execute'); }, getLoadedBrowser: () => null,
    updateDesktop: async () => {} });
  const app = createServerConnection({ ...runtime.connection, browser: {
    closeWorkspace: async () => ({ ok: true, workspaceClosed: true }),
  } });
  const protocol = createLegacyProtocol(app);
  runtime.start(app);
  let closed = false;
  try {
    const context = { ...app.createContext({}), browserSession: 'worker' };
    await runtime.connection.state.recordShownNotes(context, 'web:example.test', ['fixture-note']);
    await protocol.handle(request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} }));
    const result = (await protocol.handle(tool(2, 'close_window', { browserSession: 'worker' }))).result;
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(json(result).workspaceClosed, true);
    assert.equal(runtime.connection.state.hasScope(context), false);
    assert.match(await readFile(channel, 'utf8'), /fixture-note/);
    protocol.close();
    await app.close();
    closed = true;
    assert.equal((await readFile(channel, 'utf8')).trim(), '');
  } finally {
    protocol.close();
    if (!closed) await app.close();
    await runtime.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
