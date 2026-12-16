import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveDataPaths } from '../../../mcp/data-paths.mjs';
import { CONFIG_PATHS } from '../../../mcp/settings-schema.mjs';
import { appendTrace, readLearningState, readApp } from '../../../mcp/experience.mjs';
import { acquireUpdateLock } from '../../../mcp/update-guard.mjs';
import { McpTestClient } from '../../mcp-test-client.mjs';
import { REPO_ROOT, hashFileSha256, packTarballTo, runSubprocess } from './gate-lib.mjs';
import { startHttpFixture } from './http-fixture.mjs';
import { assertTarballZeroNodeModules, buildZeroInjectionEnv } from './prod-entry-framework.mjs';

const scratch = await mkdtemp(path.join(os.tmpdir(), 'wcu-m3-prod-'));
const waitTool = 'windows_computer_use_wait';
const summaryText = 'Synthetic progress from the associated client.';
const answer = { role: 'assistant', content: { type: 'text', text: summaryText }, model: 'offline-client' };
const reviewApp = 'win:notepad';
const noteText = 'Use the toolbar label to locate the document control.';
const rpc = (id, method, params) => ({ jsonrpc: '2.0', ...(id !== undefined && { id }), method, params });
const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
const waitParams = milliseconds => ({ name: waitTool, arguments: { milliseconds } });
const versionLegacy = '2025-11-25';
const versionModern = '2026-07-28';
const tarCommand = process.platform === 'win32' ? 'tar.exe' : 'tar';
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const writeJson = (file, value) => writeFile(file, JSON.stringify(value));

async function fixtureEnv(dir, config = {}, overrides = {}) {
  await mkdir(dir, { recursive: true });
  const env = buildZeroInjectionEnv(dir, { WCU_BROKER_MODE: 'off', ...overrides });
  await writeJson(path.join(dir, 'config.json'), {
    computerUseEnabled: false,
    browser: { enabled: true, visible: false, extension: false, attachUser: false },
    overlay: { progressMode: 'summary', progressEnabled: true },
    ...config,
  });
  return env;
}

async function until(probe, label, timeoutMs = 7000, signal) {
  const limit = performance.now() + timeoutMs;
  do {
    const found = await probe();
    if (found) return found;
    await delay(40, undefined, { signal });
  } while (performance.now() < limit);
  assert.fail(`Timed out waiting for ${label}`);
}

async function activityProgress(env, match, timeoutMs) {
  const { controlRoot } = resolveDataPaths(env);
  return until(async () => {
    for (const dir of await readdir(controlRoot).catch(() => [])) {
      const data = await readJson(path.join(controlRoot, dir, 'activity.json')).catch(() => null);
      if (data?.progress && match(data.progress)) return data.progress;
    }
  }, 'production activity ' + match.toString(), timeoutMs);
}

function cliCommand(cli, env, args) {
  const proc = runSubprocess(process.execPath, [cli, ...args], { cwd: env.WCU_DATA_DIR, env, timeout: 30000 });
  assert.ok(proc.ok, `${args.join(' ')}: ${proc.stderr || proc.stdout}`);
  return JSON.parse(proc.stdout);
}

async function startUi(cli, env) {
  const child = spawn(process.execPath, [cli, 'ui', '--port', '0', '--locale', 'zh', '--offline'], {
    cwd: env.WCU_DATA_DIR, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const close = async () => { lines.close(); child.kill(); await exited; };
  try {
    const [line] = await Promise.race([once(lines, 'line', { signal: AbortSignal.timeout(15000) }),
      exited.then(() => { throw new Error(`UI exited before ready: ${stderr}`); })]);
    return { ...JSON.parse(line), close };
  } catch (error) { await close(); throw error; }
}

async function verifyUi(cli, dir, endpoint) {
  const key = `synthetic-ui-key-${randomUUID()}`;
  const env = await fixtureEnv(dir, {}, { WCU_LLM_API_KEY: key });
  const paired = cliCommand(cli, env, ['http', 'pair', '--name', 'UI isolation fixture']);
  const ui = await startUi(cli, env);
  try {
    const launch = new URL(ui.url);
    const bootstrapToken = launch.hash.slice(1);
    const send = (route, init = {}) => fetch(launch.origin + route, { signal: AbortSignal.timeout(8000), ...init });
    const session = () => send('/ui/session', { method: 'POST', headers: { 'x-wcu-request': '1', 'x-wcu-session': bootstrapToken } });
    const page = await session();
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    const sessionToken = page.headers.get('x-wcu-session');
    assert.ok(sessionToken && sessionToken !== bootstrapToken);
    const auth = { 'x-wcu-request': '1', 'x-wcu-session': sessionToken, 'content-type': 'application/json' };
    assert.match(await page.text(), /lang="zh-CN"/);
    assert.equal((await session()).status, 403);
    assert.equal((await send('/mcp', { method: 'POST', body: '{}' })).status, 404);
    const cross = await send('/api/config', { headers: { ...auth, authorization: 'Bearer ' + paired.token } });
    assert.equal(cross.status, 403);
    assert.equal((await cross.json()).error, 'WCU_CROSS_TOKEN_REJECTED');
    const api = async (route, body) => {
      const response = await send(route, { headers: auth, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
      const raw = await response.text();
      assert.ok(response.ok, `${route}: ${raw}`);
      for (const secret of [key, paired.token, sessionToken, bootstrapToken]) assert.ok(!raw.includes(secret));
      return JSON.parse(raw);
    };
    const zh = await api('/api/schema');
    assert.equal((await api('/api/locale', { locale: 'en' })).locale, 'en');
    const en = await api('/api/schema');
    for (const schema of [zh, en]) {
      assert.equal(schema.count, CONFIG_PATHS.length);
      assert.deepEqual(schema.fields.map(field => field.path).sort(), [...CONFIG_PATHS].sort());
      assert.equal(schema.fields.find(field => field.path === 'browser.signInIsolation')?.writable, true);
    }
    assert.notEqual(en.fields.find(f => f.path === 'overlay.progressMode').label,
      zh.fields.find(f => f.path === 'overlay.progressMode').label);
    const llm = { endpoint, model: 'offline-ui', credentialRef: 'env:WCU_LLM_API_KEY', maxTokens: 768,
      timeoutMs: 5000, provider: 'openai-compatible' };
    const entries = Object.entries(llm).map(([name, value]) => ({ path: 'llm.' + name, value }));
    for (const entry of entries) assert.equal(en.fields.find(f => f.path === entry.path)?.writable, true, entry.path);
    assert.equal((await api('/api/wizards/llm', { op: 'validate', llm })).ok, true);
    assert.equal((await api('/api/config', { op: 'batch-set', entries })).applied.length, 6);
    assert.deepEqual((await api('/api/config')).config.llm, llm);
    assert.deepEqual((await readJson(path.join(dir, 'config.json'))).llm, llm);
    assert.deepEqual(cliCommand(cli, env, ['config', 'show']).config.llm, llm);
    return { locales: ['zh', 'en'], configPaths: en.count, llmPersisted: entries.length, tokenIsolation: true };
  } finally { await ui.close(); }
}

async function listen(handle) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => server.close(resolve)) };
}

async function makeManagedInstall(dir, version) {
  await mkdir(path.join(dir, 'mcp'), { recursive: true });
  await writeJson(path.join(dir, 'package.json'), { name: '@xshu/computer-use-mcp', version, repository: 'git+https://github.com/xshu-hub/computer-use-mcp.git' });
  await writeFile(path.join(dir, 'mcp', 'marker.txt'), version);
}

async function verifyUpdate(cli, dir) {
  const env = await fixtureEnv(dir);
  const install = path.join(dir, 'managed');
  const packageRoot = path.join(dir, 'mirror');
  const archive = path.join(dir, 'mirror.tgz');
  await makeManagedInstall(install, '0.1.0');
  await makeManagedInstall(path.join(packageRoot, 'package'), '0.2.0');
  const tar = runSubprocess(tarCommand, ['-czf', archive, '-C', packageRoot, 'package']);
  assert.ok(tar.ok, tar.stderr);
  const bytes = await readFile(archive);
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const requests = [];
  const down = [];
  for (const status of [503, 502]) {
    down.push(await listen((req, res) => { requests.push([status, req.url]); res.writeHead(status).end(); }));
  }
  const mirror = await listen((req, res) => {
    requests.push([200, req.url]);
    if (req.url === '/%40xshu%2Fcomputer-use-mcp/latest') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        name: '@xshu/computer-use-mcp', version: '0.2.0', repository: 'git+https://github.com/xshu-hub/computer-use-mcp.git', dist: { integrity, tarball: mirror.url + '/release.tgz' },
      }));
    } else if (req.url === '/release.tgz') res.writeHead(200).end(bytes);
    else res.writeHead(404).end();
  });
  const registryArgs = ['--registries', [...down, mirror].map(item => item.url).join(',')];
  const args = ['update', '--install-dir', install, ...registryArgs];
  try {
    const auto = await captureCommand(cli, env, [...args, '--auto']);
    assert.equal(auto.reason, 'disabled_by_config');
    assert.equal(auto.scheduled, false);
    assert.deepEqual(requests, []);
    const staged = await captureCommand(cli, env, [...args, '--stage']);
    assert.equal(staged.staged, true);
    const status = cliCommand(cli, env, [...args, '--status']);
    assert.equal(status.staged?.version, '0.2.0');
    assert.match(status.staged.contentDigest, /^[a-f0-9]{64}$/);
    assert.deepEqual(requests.filter(([, url]) => url.endsWith('/latest')).map(([code]) => code), [503, 502, 200]);
    assert.equal(requests.filter(([, url]) => url === '/release.tgz').length, 1);
    const lock = acquireUpdateLock(install);
    try { await captureCommand(cli, env, [...args, '--apply', '--from-staged', '--offline'], /UPDATE_LOCKED/); }
    finally { lock.release(); }
    const count = requests.length;
    assert.equal((await captureCommand(cli, env, [...args, '--apply', '--from-staged', '--offline'])).installedVersion, '0.2.0');
    assert.equal(await readFile(path.join(install, 'mcp', 'marker.txt'), 'utf8'), '0.2.0');
    assert.equal((await captureCommand(cli, env, [...args, '--rollback', '--offline'])).restoredVersion, '0.1.0');
    assert.equal(await readFile(path.join(install, 'mcp', 'marker.txt'), 'utf8'), '0.1.0');
    assert.equal(requests.length, count);
    return { mirrors: [503, 502, 200], staged: true, locked: true, offlineRollback: true, autoNetworkRequests: 0 };
  } finally { await Promise.all([...down, mirror].map(server => server.close())); }
}

// A child doing loopback I/O must leave this process free to service the fixture.
async function captureCommand(cli, env, args, expectedError) {
  const child = spawn(process.execPath, [cli, ...args], { cwd: env.WCU_DATA_DIR, env, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill(), 25000);
  try {
    const [code] = await once(child, 'close');
    if (expectedError) {
      assert.notEqual(code, 0);
      assert.match(stderr + stdout, expectedError);
      return;
    }
    assert.equal(code, 0, `${args.join(' ')}: ${stderr || stdout}`);
    return JSON.parse(stdout);
  } finally { clearTimeout(timer); }
}

function modernParams(params, sampling = true) {
  return { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': versionModern,
    'io.modelcontextprotocol/clientInfo': { name: 'm3-production-probe', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': sampling ? { sampling: {} } : {} } };
}

function modernRetry(offered, params, response) {
  assert.equal(offered?.resultType, 'input_required');
  const [[key, input]] = Object.entries(offered.inputRequests);
  assert.equal(input.method, 'sampling/createMessage');
  assert.ok(input.params.messages.some(message => message.content.type === 'text' && message.content.text));
  return { ...params, requestState: offered.requestState, inputResponses: { [key]: response } };
}

function assertWait(result) {
  assert.equal(result?.isError, undefined, result?.content?.[0]?.text);
  assert.equal(JSON.parse(result.content[0].text).action, 'wait');
}

async function verifyStdio(pkg, dir, protocol) {
  const env = await fixtureEnv(dir);
  const client = new McpTestClient(process.execPath, [path.join(pkg, 'mcp', 'server.mjs'), '--protocol', protocol], {
    cwd: dir, env, onServerRequest(frame) {
      assert.equal(frame.method, 'sampling/createMessage');
      assert.ok(frame.params.messages.length);
      return answer;
    },
  });
  try {
    if (protocol === 'legacy') {
      await client.init({ protocolVersion: versionLegacy, capabilities: { sampling: {} }, timeout: 15000 });
      const result = await client.request('tools/call', waitParams(3500), 15000);
      assertWait(result);
      assert.equal(client.serverRequests.length, 1);
      await activityProgress(env, progress => progress.summary === summaryText);
      client.sendRaw(reply(client.serverRequests[0].id, { ...answer, content: { type: 'text', text: 'Late reply' } }));
      assertWait(await client.request('tools/call', waitParams(20), 5000));
      assert.equal(client.serverRequests.length, 1);
      await activityProgress(env, progress => progress.summary === summaryText);
    } else {
      const params = modernParams(waitParams(3500));
      const offer = await client.request('tools/call', params, 15000);
      const retry = modernRetry(offer, params, answer);
      assertWait(await client.request('tools/call', retry, 15000));
      await activityProgress(env, progress => progress.summary === summaryText);
      await assert.rejects(() => client.request('tools/call', retry, 10000));
    }
    assert.equal(client.invalidStdoutLines, 0);
    return { correlatedSampling: true, postParentReplayIgnored: true };
  } finally { await client.closeAsync(10000); }
}

async function httpMessages(response, onMessage) {
  assert.equal(response.status, 200, `MCP HTTP ${response.status}`);
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return onMessage(await response.json());
  const lines = createInterface({ input: Readable.fromWeb(response.body) });
  for await (const line of lines) if (line.startsWith('data: ') && line.slice(6).trim()) {
    await onMessage(JSON.parse(line.slice(6)));
  }
}

async function verifyHttp(pkg, dir, protocol) {
  const cli = path.join(pkg, 'mcp', 'cli.mjs');
  const env = await fixtureEnv(dir);
  const http = await startHttpFixture({ cli, env, cwd: dir, protocol });
  const modern = protocol === 'modern';
  const version = modern ? versionModern : versionLegacy;
  function connection(pairing) {
    let sessionId;
    return async (message, token = pairing.token) => {
      const response = await fetch(http.url, { method: 'POST', signal: AbortSignal.timeout(18000),
        headers: { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream',
          'content-type': 'application/json', 'mcp-protocol-version': version,
          ...(sessionId && { 'mcp-session-id': sessionId }),
          ...(modern && { 'mcp-method': message.method, 'mcp-name': waitTool }) },
        body: JSON.stringify(message) });
      sessionId ??= response.headers.get('mcp-session-id');
      return response;
    };
  }
  async function initialize(send, sampling) {
    if (modern) return;
    const init = await send(rpc(1, 'initialize', { protocolVersion: version,
      clientInfo: { name: 'm3-prod', version: '1' }, capabilities: sampling ? { sampling: {} } : {} }));
    assert.equal(init.status, 200);
    assert.ok(init.headers.get('mcp-session-id'));
    await init.json();
    assert.equal((await send(rpc(undefined, 'notifications/initialized', {}))).status, 202);
  }
  async function modernCall(send, id, params) {
    let terminal;
    await httpMessages(await send(rpc(id, 'tools/call', params)), frame => { if (frame.id === id) terminal = frame; });
    assert.ok(terminal, `Missing HTTP response for ${id}`);
    return terminal;
  }
  try {
    const send = connection(http.pairing);
    const other = cliCommand(cli, env, ['http', 'pair', '--name', 'Second Sampling client']);
    const cancel = connection(other);
    const clientWithoutSampling = cliCommand(cli, env, ['http', 'pair', '--name', 'Client without Sampling']);
    const unavailable = connection(clientWithoutSampling);
    await initialize(send, true);
    await initialize(cancel, true);
    await initialize(unavailable, false);

    if (modern) {
      const params = modernParams(waitParams(3500));
      const { result } = await modernCall(send, 2, params);
      const retry = modernRetry(result, params, answer);
      // A parked state from this paired identity cannot resume in another.
      assert.ok((await modernCall(cancel, 2, retry)).error);
      assertWait((await modernCall(send, 3, retry)).result);
      assert.ok((await modernCall(send, 4, retry)).error);

      const pending = modernParams(waitParams(3500));
      const offered = (await modernCall(cancel, 5, pending)).result;
      const cancelled = await modernCall(cancel, 6, modernRetry(offered, pending, { action: 'cancel' }));
      assertWait(cancelled.result);
      assert.ok((await modernCall(cancel, 7, modernRetry(offered, pending, answer))).error);
      assertWait((await modernCall(unavailable, 8, modernParams(waitParams(2500), false))).result);
    } else {
      let sampleId, completed;
      await httpMessages(await send(rpc(2, 'tools/call', waitParams(3500))), async frame => {
        if (frame.method === 'sampling/createMessage') {
          assert.equal(sampleId, undefined);
          sampleId = frame.id;
          assert.equal((await send(reply(sampleId, answer), other.token)).status, 404);
          assert.equal((await send(reply(sampleId, answer))).status, 202);
        } else if (frame.id === 2) completed = frame.result;
      });
      assert.ok(sampleId);
      assertWait(completed);
      const late = await send(reply(sampleId, { ...answer, content: { type: 'text', text: 'Late reply' } }));
      assert.equal(late.status, 202);

      let cancelledId, observedCancellation = false;
      await httpMessages(await cancel(rpc(3, 'tools/call', waitParams(5000))), async frame => {
        if (frame.method === 'sampling/createMessage') {
          cancelledId = frame.id;
          assert.equal((await cancel(rpc(undefined, 'notifications/cancelled', { requestId: 3 }))).status, 202);
        } else if (frame.method === 'notifications/cancelled' && frame.params.requestId === cancelledId) {
          observedCancellation = true;
        }
      });
      assert.ok(cancelledId && observedCancellation, 'Cancel the reverse request with its typed parent ID');
      let fallback;
      await httpMessages(await unavailable(rpc(4, 'tools/call', waitParams(2500))), frame => {
        assert.notEqual(frame.method, 'sampling/createMessage');
        if (frame.id === 4) fallback = frame.result;
      });
      assertWait(fallback);
    }
    return { correlatedSampling: true, crossPrincipalRejected: true, cancellation: true,
      expiredReply: true, noSamplingWithoutCapability: true };
  } finally { await http.close(); }
}

async function fakeLlm() {
  const summaryCalls = [];
  const reviews = new Map();
  const externalText = 'Synthetic progress from the loopback provider.';
  const model = await listen(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers['content-type'], 'application/json');
      assert.equal(req.headers.authorization, undefined);
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      assert.ok(body.messages.every(message => typeof message.content === 'string'));
      let result = externalText;
      if (req.url.startsWith('/review/')) {
        const review = reviews.get(req.url);
        assert.ok(review, req.url);
        assert.match(raw, /Notepad|win:notepad/);
        assert.doesNotMatch(raw, /synthetic-review-secret/);
        review.calls++;
        // Keep the winning reviewer in flight while its peer starts.
        await delay(300);
        result = JSON.stringify({ notes: [{ app: reviewApp, kind: 'do', text: noteText }], retire: [] });
      } else {
        assert.equal(req.url, '/summary');
        summaryCalls.push(body.model);
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: result } }] }));
    } catch (error) {
      process.stderr.write(error.stack + '\n');
      res.writeHead(500).end();
    }
  });
  return { ...model, summaryCalls, externalText, reviews };
}

async function verifyExternalLlm(pkg, dir, model, label) {
  const server = path.join(pkg, 'mcp', 'server.mjs');
  const llm = { provider: 'openai-compatible', endpoint: model.url + '/summary', model: label, timeoutMs: 8000 };
  const env = await fixtureEnv(dir, { llm });
  const client = new McpTestClient(process.execPath, [server], { cwd: dir, env });
  try {
    await client.init({ capabilities: { sampling: {} }, timeout: 15000 });
    assertWait(await client.request('tools/call', waitParams(3200), 15000));
    await activityProgress(env, progress => progress.summary === model.externalText);
    assert.equal(client.serverRequests.length, 0);
    assert.ok(model.summaryCalls.includes(label));
    return { loopback: true, explicitProviderPriority: true, authorizationOmitted: true };
  } finally { await client.closeAsync(10000); }
}

async function verifySourceFallback(pkg, dir) {
  const env = await fixtureEnv(dir);
  const client = new McpTestClient(process.execPath, [path.join(pkg, 'mcp', 'server.mjs')], { cwd: dir, env });
  try {
    await client.init(15000);
    assertWait(await client.request('tools/call', waitParams(50), 10000));
    await activityProgress(env, progress => progress.displayMode === 'source' && progress.summaryStatus === 'unavailable');
    assert.equal(client.serverRequests.length, 0);
    return 'source';
  } finally { await client.closeAsync(10000); }
}

async function seedReview(env) {
  const base = Date.now() - 1000;
  for (let i = 1; i <= 5; i++) await appendTrace({ at: base + i, outcome: 'done', apps: [reviewApp],
    labels: { [reviewApp]: 'Notepad' }, steps: [{ tool: 'find', ok: true, control: 'Document toolbar Bearer synthetic-review-secret' }] }, env);
  return base + 5;
}

async function verifySampledReview(pkg, dir) {
  const env = await fixtureEnv(dir, { learning: { mode: 'auto', frequency: 'daily' } });
  const reviewedUntil = await seedReview(env);
  const client = new McpTestClient(process.execPath, [path.join(pkg, 'mcp', 'server.mjs')], {
    cwd: dir, env, onServerRequest(frame) {
      assert.equal(frame.method, 'sampling/createMessage');
      assert.match(frame.params.messages[0].content.text, /App win:notepad/);
      assert.doesNotMatch(frame.params.messages[0].content.text, /synthetic-review-secret/);
      return { ...answer, content: { type: 'text', text: JSON.stringify({ notes: [{ app: reviewApp, kind: 'do', text: noteText }], retire: [] }) } };
    },
  });
  try {
    await client.init({ capabilities: { sampling: {} }, timeout: 15000 });
    assertWait(await client.request('tools/call', waitParams(50), 15000));
    assert.equal(client.serverRequests.length, 1);
    const state = await readLearningState(env);
    assert.equal(state.reviewedUntil, reviewedUntil);
    assert.equal(state.settledReviews.length, 1);
    assert.deepEqual((await readApp(reviewApp, env)).notes.map(note => note.text), [noteText]);
    return { associatedSampling: true, committedReviews: 1 };
  } finally { await client.closeAsync(10000); }
}

async function verifyReview(pkg, dir, model, label, signal) {
  const server = path.join(pkg, 'mcp', 'server.mjs');
  const cli = path.join(pkg, 'mcp', 'cli.mjs');
  const route = '/review/' + label;
  const review = { calls: 0 };
  model.reviews.set(route, review);
  const env = await fixtureEnv(dir, { overlay: { progressEnabled: false }, learning: { mode: 'auto', frequency: 'daily' },
    llm: { provider: 'openai-compatible', endpoint: model.url + route, model: 'production-review', timeoutMs: 10000 } });
  const reviewedUntil = await seedReview(env);
  const clients = Array.from({ length: 2 }, () => new McpTestClient(process.execPath, [server], { cwd: dir, env }));
  try {
    assert.equal(new Set(clients.map(client => client.child.pid)).size, 2);
    await Promise.all(clients.map(async client => {
      await client.init({ capabilities: { sampling: {} }, timeout: 15000 });
      assertWait(await client.request('tools/call', waitParams(10), 10000));
    }));
    const state = await until(async () => {
      const current = await readLearningState(env);
      return current.reviewedUntil === reviewedUntil && current;
    }, 'two production schedulers to settle the same five traces', 85000, signal);
    assert.equal(review.calls, 1, 'Only one scheduler may send these traces to the model');
    assert.equal(state.settledReviews.length, 1);
    assert.equal(state.lastResult.added, 1);
    assert.deepEqual((await readApp(reviewApp, env)).notes.map(note => note.text), [noteText]);
    for (const client of clients) assert.equal(client.serverRequests.length, 0);
    const manual = cliCommand(cli, env, ['learn', 'review']);
    assert.equal(manual.reason, 'nothingNew');
    assert.equal(manual.status.pending, 0);
    return { schedulerProcesses: 2, concurrentModelCalls: review.calls, committedReviews: state.settledReviews.length, notes: 1 };
  } finally { await Promise.all(clients.map(client => client.closeAsync(10000))); }
}

async function withOptionalSdk(source, dist) {
  const sdk = process.env.WCU_TEST_SDK_ROOT;
  const modules = path.join(sdk ?? source, 'node_modules');
  const manifest = path.join(modules, '@modelcontextprotocol', 'server', 'package.json');
  if (!existsSync(manifest)) {
    assert.ok(!sdk, 'WCU_TEST_SDK_ROOT must contain the optional production SDK');
    return null;
  }
  assert.equal((await readJson(manifest)).version, '2.5.0');
  const parent = path.join(scratch, 'optional-sdk');
  await mkdir(parent);
  await symlink(modules, path.join(parent, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const sourceCopy = path.join(parent, 'source');
  const distCopy = path.join(parent, 'dist');
  await mkdir(sourceCopy);
  for (const file of ['mcp', 'scripts', 'client', 'assets', 'docs/wiki', 'extension', 'package.json']) {
    await cp(path.join(source, file), path.join(sourceCopy, file), { recursive: true });
  }
  await cp(dist, distCopy, { recursive: true });
  assertTarballZeroNodeModules(distCopy);
  return { source: sourceCopy, tarball: distCopy };
}

async function run() {
  const supplied = process.argv.find(arg => arg.startsWith('--tarball='))?.slice('--tarball='.length);
  const tarball = supplied ? path.resolve(supplied) : (await packTarballTo(scratch)).tarballPath;
  const extract = path.join(scratch, 'extracted');
  await mkdir(extract);
  const unpacked = runSubprocess(tarCommand, ['-xzf', tarball, '-C', extract]);
  assert.ok(unpacked.ok, unpacked.stderr);
  const dist = path.join(extract, 'package');
  assertTarballZeroNodeModules(dist);
  const sdkRoots = await withOptionalSdk(REPO_ROOT, dist);
  const model = await fakeLlm();
  try {
    const checks = {};
    // Schedule the actual 60-second tick alongside the shorter, isolated probes.
    const abortReviews = new AbortController();
    const reviews = Promise.allSettled(Object.entries({ source: REPO_ROOT, tarball: dist }).map(([label, pkg]) =>
      verifyReview(pkg, path.join(scratch, label + '-review'), model, label, abortReviews.signal)));
    try {
      for (const [label, pkg] of Object.entries({ source: REPO_ROOT, tarball: dist })) {
        const cli = path.join(pkg, 'mcp', 'cli.mjs');
        const dir = suffix => path.join(scratch, `${label}-${suffix}`);
        checks[label] = {
          llm: await verifyExternalLlm(pkg, dir('llm'), model, label),
          stdioLegacy: await verifyStdio(pkg, dir('stdio-legacy'), 'legacy'),
          noProvider: await verifySourceFallback(pkg, dir('no-provider')),
          sampledReview: await verifySampledReview(pkg, dir('sampled-review')),
          httpLegacy: await verifyHttp(pkg, dir('http-legacy'), 'legacy'),
          ui: await verifyUi(cli, dir('ui'), model.url + '/summary'),
          update: await verifyUpdate(cli, dir('update')),
        };
        if (sdkRoots) {
          checks[label].stdioModern = await verifyStdio(sdkRoots[label], dir('stdio-modern'), 'modern');
          checks[label].httpModern = await verifyHttp(sdkRoots[label], dir('http-modern'), 'modern');
        }
      }
    } catch (error) {
      abortReviews.abort();
      await reviews;
      throw error;
    }
    for (const [index, entry] of (await reviews).entries()) {
      if (entry.status === 'rejected') throw entry.reason;
      checks[['source', 'tarball'][index]].scheduledReview = entry.value;
    }
    return { passed: true, zeroInjection: true, zeroNodeModules: true, packageSha256: await hashFileSha256(tarball),
      modernSdk: sdkRoots ? '2.5.0' : 'optional SDK absent', checks };
  } finally { await model.close(); }
}

try {
  console.log(JSON.stringify(await run()));
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
