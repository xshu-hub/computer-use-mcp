// Offline real-loopback tests for multi-instance diagnostics.recent bounded redacted
// aggregation, CLI command modules (http/ui/doctor), management-ui.mjs isolation, and
// zero-injection subprocess production entrypoints (node mcp/cli.mjs & node mcp/server.mjs --http).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadStartup } from '../../../mcp/config.mjs';
import { listenInheritedEndpoint } from '../../../mcp/broker-client.mjs';
import { encodeBrokerFrame, sendBrokerResponse } from '../../../mcp/broker-protocol.mjs';
import {
  createControlChannelServer,
  resolveControlTransport,
} from '../../../mcp/control-channel.mjs';
import { runCli } from '../../../mcp/cli.mjs';
import { isBlockedRuntimeRequestUrl } from '../../../mcp/policy.mjs';
import { createHttpPairingStore } from '../../../mcp/mcp-http.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const CLI_PATH = path.join(REPO_ROOT, 'mcp', 'cli.mjs');
const SERVER_PATH = path.join(REPO_ROOT, 'mcp', 'server.mjs');
const scratch = await mkdtemp(path.join(os.tmpdir(), 'wcu-d2-diag-ops-'));
const checks = [];

async function check(name, fn) {
  const t0 = Date.now();
  await fn();
  checks.push({ name, passed: true, durationMs: Date.now() - t0 });
}

function makeSubprocessEnv(dir, extra = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(?:WCU_|NODE_OPTIONS$|ELECTRON_RUN_AS_NODE$)/i.test(k)),
  );
  return {
    ...base,
    NODE_ENV: 'test',
    WCU_DATA_DIR: dir,
    WCU_RUN_LIVE_DESKTOP: '0',
    WCU_COMPUTER_USE_ENABLED: '0',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_INDICATOR: '0',
    WCU_BROWSER_LANE: 'off',
    WCU_BROKER_MODE: 'off',
    ...extra,
  };
}

function runCliSubprocess(args, env) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 30000,
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function rawPost({ port, token, body, sessionId = null, protocolVersion = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      // Synchronous CLI invocations between requests may outlast the server's
      // keep-alive timeout. Use the MCP session id on a fresh transport.
      agent: false,
      host: '127.0.0.1',
      port,
      path: '/mcp',
      method: 'POST',
      headers: {
        host: `127.0.0.1:${port}`,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

async function spawnHttpEntry(entryPath, args, env) {
  const child = spawn(process.execPath, [entryPath, ...args], {
    cwd: REPO_ROOT,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const ready = Promise.withResolvers();
  const exited = new Promise(resolve => {
    child.once('exit', (code, sig) => resolve({ code, sig }));
  });
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr += chunk;
    const m = /MCP HTTP ready at (http:\/\/127\.0\.0\.1:(\d+)\/mcp)/.exec(stderr);
    if (m) ready.resolve({ url: m[1], port: Number(m[2]) });
  });
  child.once('exit', (code, sig) => {
    ready.reject(new Error(`HTTP entry exited early (code=${code}, sig=${sig}): ${stderr || stdout}`));
  });

  const info = await Promise.race([
    ready.promise,
    delay(15000).then(() => { throw new Error(`Timed out waiting for MCP HTTP ready: ${stderr}`); }),
  ]);
  return {
    ...info,
    child,
    exited,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

try {
  await check('bad-reply-isolated-from-other-requests', async () => {
    const input = new PassThrough(), output = new PassThrough();
    let wire;
    const bridge = listenInheritedEndpoint({ input, output }, channel => { wire = channel; }, error => assert.fail(error));
    try {
      const channelId = 'a'.repeat(32);
      input.write(encodeBrokerFrame({ type: 'open', channelId }));
      const result = { v: 1, bg: 8, type: 'result', rid: 'bad', value: { optional: undefined } };
      assert.throws(() => encodeBrokerFrame(result), /Invalid broker JSON/);
      sendBrokerResponse(wire, result);
      sendBrokerResponse(wire, { ...result, type: 'error', rid: 'bad-error',
        error: { message: 'private detail\ud800', dispatch: 'not-started' } });
      sendBrokerResponse(wire, { ...result, rid: 'ok', value: { completed: true } });
      const replies = output.read().toString().trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(replies.map(reply => reply.channelId), [channelId, channelId, channelId]);
      const [first, second, last] = replies.map(reply => reply.value);
      for (const [reply, rid, dispatch] of [[first, 'bad', 'started'], [second, 'bad-error', 'not-started']]) {
        assert.equal(reply.rid, rid);
        assert.equal(reply.bg, 8);
        assert.equal(reply.type, 'error');
        assert.equal(reply.error.code, 'WCU_BROKER_OPERATION_FAILED');
        assert.equal(reply.error.dispatch, dispatch);
        assert.equal(reply.error.retryable, false);
        assert.doesNotMatch(reply.error.message, /private detail/);
      }
      assert.deepEqual(last, { v: 1, bg: 8, type: 'result', rid: 'ok', value: { completed: true } });
      assert.throws(() => sendBrokerResponse(wire, { ...result, type: 'push' }), /Invalid broker JSON/);
      let attempts = 0;
      assert.throws(() => sendBrokerResponse({ send() { attempts++; throw new Error('write failed'); } }, result), /write failed/);
      assert.equal(attempts, 1);
    } finally { bridge.close(); input.end(); output.end(); }
  });

  await check('broker-probes-control-owners-on-its-private-stream', async () => {
    const input = new PassThrough(), output = new PassThrough();
    const bridge = listenInheritedEndpoint({ input, output }, () => assert.fail('unexpected channel'), error => assert.fail(error));
    const frames = [];
    output.on('data', frame => frames.push(JSON.parse(frame.toString())));
    const owner = { pid: 68, pidNs: 'win:01234567-abcd-1234-aaaa-0123456789ab', processStarted: '100' };
    const unknown = { state: 'unknown', pidNs: owner.pidNs };
    const reply = (request, result) => input.write(encodeBrokerFrame({ type: 'control-owner', rid: request.rid, result }));
    try {
      for (const invalid of [{ pid: 0 }, { pidNs: null }, { processStarted: '100abc' }]) {
        assert.equal((await bridge.probeControlOwner({ ...owner, ...invalid })).state, 'unknown');
      }
      assert.equal(frames.length, 0);
      const first = bridge.probeControlOwner(owner);
      const pairings = bridge.readPairings();
      const second = bridge.probeControlOwner({ ...owner, pid: 70 });
      const [a, b, c] = frames;
      assert.deepEqual(a, { ...owner, rid: a.rid, type: 'probe-control-owner' });
      assert.equal(b.type, 'read-pairings');
      assert.equal(c.pid, 70);
      assert.equal(new Set([a.rid, b.rid, c.rid]).size, 3);
      // Interleave replies, including an unrelated response with the right id.
      input.write(encodeBrokerFrame({ type: 'pairings', rid: a.rid, bytes: 'YQ==' }));
      reply(c, { state: 'dead', pidNs: owner.pidNs, processStarted: '200' });
      input.write(encodeBrokerFrame({ type: 'pairings', rid: b.rid, bytes: 'Yg==' }));
      reply(a, { state: 'alive', pidNs: owner.pidNs, processStarted: '100' });
      assert.equal((await first).state, 'alive');
      assert.equal((await pairings).toString(), 'b');
      assert.equal((await second).state, 'dead');
      for (const invalid of [null, { state: 'dead', pidNs: 'other' }, { state: 'dead', ...owner },
        { state: 'alive', ...owner, processStarted: '200' }]) {
        const checkOwner = bridge.probeControlOwner(owner);
        reply(frames.at(-1), invalid);
        assert.deepEqual(await checkOwner, unknown);
      }
      const pending = bridge.probeControlOwner(owner);
      bridge.close();
      assert.deepEqual(await pending, unknown);
      assert.deepEqual(await bridge.probeControlOwner(owner), unknown);
    } finally { bridge.close(); input.end(); output.end(); }
  });

  await check('late-control-reply-during-bridge-shutdown', async () => {
    const input = new PassThrough(), output = new PassThrough();
    const connections = [], closed = [];
    const bridge = listenInheritedEndpoint({ input, output }, connection => {
      connections.push(connection);
      connection.onClose(() => closed.push(connection));
    }, error => assert.fail(error));
    const open = id => input.write(encodeBrokerFrame({ type: 'open', channelId: id.repeat(32) }));
    open('a');
    open('b');
    output.end();
    // The response failed after shutdown. Closing its channel must not
    // try to send another frame over the same disconnected stream.
    assert.throws(() => connections[0].send({ ok: true }), { code: 'WCU_BROKER_DISCONNECTED' });
    connections[0].close();
    bridge.close();
    connections[0].close();
    open('c');
    assert.equal(connections.length, 2);
    assert.deepEqual(closed, connections);
    input.end();
  });

  // 1. Multi-instance diagnostics.recent bounded redacted aggregation + partial failure retention + --instance
  await check('multi-instance-diagnostics-recent-bounded-redacted-aggregation', async () => {
    const dir = path.join(scratch, 'diag-multi');
    const env = makeSubprocessEnv(dir);
    const startup = loadStartup({ argv: [], env });
    const controlTransport = await resolveControlTransport({ env, powershell: startup.powershell || undefined });
    const controlRoot = startup.paths.controlRoot;

    // Seed 3 live control instances:
    //   instA: 45 calls (>30) + 220 logs (>200) with raw PII/secrets that MUST be double-redacted
    //   instB: 15 calls + 25 logs sharing timestamps with instA to verify deterministic code-unit tie-breaking
    //   instC: fails on diagnostics.recent to verify partial-failure tracking while keeping instA & instB
    const baseTs = 1700000100000;
    const instA = await createControlChannelServer({
      controlRoot,
      instanceId: 'inst-alpha',
      env,
      ...controlTransport,
      onDiagnosticsRecent: () => ({
        calls: Array.from({ length: 45 }, (_, i) => ({
          tool: 'windows_computer_use_wait',
          completedAt: baseTs + i * 10,
          durationMs: i + 1,
          outcome: i === 44 ? 'error' : 'ok',
          ...(i === 44 ? { errorCode: 'Bearer superSecretToken999999 C:\\Users\\Alice\\Desktop\\secret.txt' } : {}),
        })),
        logs: Array.from({ length: 220 }, (_, i) => ({
          loggedAt: baseTs + i * 10,
          line: i === 219
            ? 'Leak check: Bearer secretTok1234567890 sk-abcdef1234567890123456 alice@example.com C:\\Users\\Alice\\secrets.env'
            : `alpha log entry #${i}`,
        })),
      }),
    });
    const instB = await createControlChannelServer({
      controlRoot,
      instanceId: 'inst-beta',
      env,
      ...controlTransport,
      onDiagnosticsRecent: () => ({
        calls: Array.from({ length: 15 }, (_, i) => ({
          tool: 'windows_computer_use_health',
          completedAt: baseTs + (30 + i) * 10, // exact timestamp ties with inst-alpha!
          durationMs: 2,
          outcome: 'ok',
        })),
        logs: Array.from({ length: 25 }, (_, i) => ({
          loggedAt: baseTs + (195 + i) * 10, // exact timestamp ties with inst-alpha!
          line: `beta log entry #${i}`,
        })),
      }),
    });
    const instC = await createControlChannelServer({
      controlRoot,
      instanceId: 'inst-gamma-fail',
      env,
      ...controlTransport,
      onDiagnosticsRecent: () => {
        throw Object.assign(new Error('WCU_DIAG_BROKEN: Bearer leakInError123456'), { code: 'WCU_DIAG_BROKEN' });
      },
    });

    try {
      const exportPath = path.join(dir, 'exported-doctor.txt');
      const report = await runCli(['doctor', '--export', exportPath], {
        env,
        controlTransport,
        extensionStore: { extensionHostState: async () => ({ installed: false }) },
      });

      assert.equal(report.ok, true);
      assert.equal(report.exported.file, exportPath);
      assert.ok(existsSync(exportPath));

      // Strict global bounds: <= 30 calls, <= 200 logs
      assert.equal(report.recent.calls.length, 30);
      assert.equal(report.recent.logs.length, 200);

      // Every entry carries its originating instanceId
      assert.ok(report.recent.calls.every(c => c.instanceId === 'inst-alpha' || c.instanceId === 'inst-beta'));
      assert.ok(report.recent.logs.every(l => l.instanceId === 'inst-alpha' || l.instanceId === 'inst-beta'));
      assert.ok(report.recent.calls.some(c => c.instanceId === 'inst-alpha'));
      assert.ok(report.recent.calls.some(c => c.instanceId === 'inst-beta'));

      // Deterministic code-unit ordering on tied timestamps ('inst-alpha' < 'inst-beta')
      for (let i = 1; i < report.recent.calls.length; i++) {
        const prev = report.recent.calls[i - 1];
        const curr = report.recent.calls[i];
        assert.ok(
          prev.completedAt < curr.completedAt ||
          (prev.completedAt === curr.completedAt && prev.instanceId <= curr.instanceId),
          `Non-deterministic call order at ${i}: ${JSON.stringify([prev, curr])}`
        );
      }
      for (let i = 1; i < report.recent.logs.length; i++) {
        const prev = report.recent.logs[i - 1];
        const curr = report.recent.logs[i];
        assert.ok(
          prev.loggedAt < curr.loggedAt ||
          (prev.loggedAt === curr.loggedAt && prev.instanceId <= curr.instanceId),
          `Non-deterministic log order at ${i}`
        );
      }

      // Partial failure retained for inst-gamma-fail
      assert.equal(report.recent.failures.length, 1);
      assert.equal(report.recent.failures[0].instanceId, 'inst-gamma-fail');
      assert.equal(report.recent.failures[0].code, 'WCU_DIAG_BROKEN');

      // Second-pass redaction verified on BOTH stdout JSON AND exported plain-text report
      const jsonDump = JSON.stringify(report);
      const fileDump = readFileSync(exportPath, 'utf8');
      for (const secret of ['superSecretToken999999', 'secretTok1234567890', 'sk-abcdef1234567890123456', 'alice@example.com', 'C:\\Users\\Alice', 'leakInError123456']) {
        assert.equal(jsonDump.includes(secret), false, `Secret leaked into doctor JSON: ${secret}`);
        assert.equal(fileDump.includes(secret), false, `Secret leaked into exported diagnostics file: ${secret}`);
      }
      assert.ok(fileDump.includes('[inst-alpha]'), 'Exported report should identify source instance');
      assert.ok(fileDump.includes('inst-gamma-fail'), 'Exported report should list unreachable/failed instance');

      // doctor --instance filters to a single same-user instance
      const single = await runCli(['doctor', '--instance', 'inst-beta'], {
        env,
        controlTransport,
        extensionStore: { extensionHostState: async () => ({ installed: false }) },
      });
      assert.equal(single.instanceId, 'inst-beta');
      assert.equal(single.recent.calls.length, 15);
      assert.ok(single.recent.calls.every(c => c.instanceId === 'inst-beta'));
      assert.equal(single.recent.failures.length, 0);

      // doctor --instance for missing instance rejects with WCU_INSTANCE_NOT_FOUND
      await assert.rejects(
        () => runCli(['doctor', '--instance', 'does-not-exist'], { env, controlTransport }),
        { code: 'WCU_INSTANCE_NOT_FOUND' }
      );
    } finally {
      await instA.close();
      await instB.close();
      await instC.close();
    }
  });

  // 2. Zero-injection subprocess production entry: cli.mjs (pair/list/serve/doctor/revoke/stop) + server.mjs --http
  await check('cli-and-server-http-subprocess-prod-entry', async () => {
    const dir = path.join(scratch, 'subproc-http');
    const env = makeSubprocessEnv(dir);
    const startup = loadStartup({ argv: [], env });

    // http pair -> stdout single-shot token
    const pairA = runCliSubprocess(['http', 'pair', '--name', 'Subproc Alpha'], env);
    assert.equal(pairA.ok, true, pairA.stderr || pairA.stdout);
    const parsedA = JSON.parse(pairA.stdout);
    assert.equal(parsedA.ok, true);
    assert.match(parsedA.token, /^[A-Za-z0-9_-]{43}$/);

    // http pair --out -> private file, NO token on stdout, refuses overwrite
    const outFile = path.join(dir, 'subproc-beta.json');
    const pairB = runCliSubprocess(['http', 'pair', '--name', 'Subproc Beta', '--out', outFile], env);
    assert.equal(pairB.ok, true, pairB.stderr || pairB.stdout);
    const parsedB = JSON.parse(pairB.stdout);
    assert.equal('token' in parsedB, false);
    assert.equal(parsedB.out, outFile);
    const tokenB = JSON.parse(readFileSync(outFile, 'utf8')).token;
    assert.match(tokenB, /^[A-Za-z0-9_-]{43}$/);

    const pairBOverwrite = runCliSubprocess(['http', 'pair', '--name', 'Dup', '--out', outFile], env);
    assert.equal(pairBOverwrite.ok, false, 'Must refuse overwriting existing --out file');

    // http list -> metadata only (no tokens/digests)
    const listed = runCliSubprocess(['http', 'list'], env);
    assert.equal(listed.ok, true, listed.stderr);
    assert.equal(listed.stdout.includes(parsedA.token), false);
    assert.equal(listed.stdout.includes(tokenB), false);
    const listedJson = JSON.parse(listed.stdout);
    assert.equal(listedJson.pairings.length, 2);

    // Launch real `node mcp/cli.mjs serve --http --port 0`
    const proc1 = await spawnHttpEntry(CLI_PATH, ['serve', '--http', '--port', '0'], env);
    try {
      assert.equal(isBlockedRuntimeRequestUrl(proc1.url, { hostPortFile: startup.paths.hostPortFile }).blocked, true);

      // Initialize & call health over real loopback HTTP
      const init = await rawPost({
        port: proc1.port,
        token: parsedA.token,
        body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'subproc-client', version: '1' } } },
      });
      assert.equal(init.status, 200);
      const sid = init.headers['mcp-session-id'];
      assert.ok(sid);

      const health = await rawPost({
        port: proc1.port,
        token: parsedA.token,
        sessionId: sid,
        protocolVersion: '2025-11-25',
        body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'windows_computer_use_health', arguments: {} } },
      });
      assert.equal(health.status, 200);

      // `node mcp/cli.mjs doctor` aggregates completed call from the live HTTP subprocess!
      const docSub = runCliSubprocess(['doctor'], env);
      assert.equal(docSub.ok, true, docSub.stderr);
      const docJson = JSON.parse(docSub.stdout);
      const liveCall = docJson.recent.calls.find(c => c.tool === 'windows_computer_use_health');
      assert.ok(liveCall && liveCall.instanceId.startsWith('wcu-http-'), `Expected live HTTP call in doctor output, got: ${JSON.stringify(docJson.recent)}`);

      // `node mcp/cli.mjs http revoke <clientA>` terminates live client -> next HTTP request gets 401
      const revSub = runCliSubprocess(['http', 'revoke', parsedA.clientId], env);
      assert.equal(revSub.ok, true, revSub.stderr);
      const denied = await rawPost({
        port: proc1.port,
        token: parsedA.token,
        sessionId: sid,
        protocolVersion: '2025-11-25',
        body: { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      });
      assert.equal(denied.status, 401);

      // `node mcp/cli.mjs http stop --instance <id>` cleanly stops subprocess (exit code 0) and unregisters port
      const stopSub = runCliSubprocess(['http', 'stop', '--instance', liveCall.instanceId], env);
      assert.equal(stopSub.ok, true, stopSub.stderr || stopSub.stdout);
      const exit1 = await Promise.race([
        proc1.exited,
        delay(5000).then(() => { throw new Error('cli.mjs serve --http did not exit after http stop'); }),
      ]);
      assert.equal(exit1.code, 0);
      assert.equal(isBlockedRuntimeRequestUrl(proc1.url, { hostPortFile: startup.paths.hostPortFile }).blocked, false);
    } finally {
      if (proc1.child.exitCode === null) proc1.child.kill();
    }

    // Launch real `node mcp/server.mjs --http --port 0` and verify parity + clean stop
    const proc2 = await spawnHttpEntry(SERVER_PATH, ['--http', '--port', '0'], env);
    try {
      const init2 = await rawPost({
        port: proc2.port,
        token: tokenB,
        body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'server-http', version: '1' } } },
      });
      assert.equal(init2.status, 200);
      assert.equal(JSON.parse(init2.text).result.protocolVersion, '2025-11-25');

      const stop2 = runCliSubprocess(['http', 'stop'], env);
      assert.equal(stop2.ok, true, stop2.stderr || stop2.stdout);
      const exit2 = await Promise.race([
        proc2.exited,
        delay(5000).then(() => { throw new Error('server.mjs --http did not exit after http stop'); }),
      ]);
      assert.equal(exit2.code, 0);
    } finally {
      if (proc2.child.exitCode === null) proc2.child.kill();
    }
  });

  // 3. cli-commands/ui.mjs + management-ui.mjs isolation, API routing, signal shutdown, and update.auto=false
  await check('cli-ui-command-isolation-and-update-semantics', async () => {
    const dir = path.join(scratch, 'ui-ops');
    const env = makeSubprocessEnv(dir);
    const startup = loadStartup({ argv: [], env });
    assert.equal(startup.config.update.auto, false, 'update.auto must remain false by default');

    const store = createHttpPairingStore({ controlRoot: startup.paths.controlRoot, env });
    const paired = await store.pair({ label: 'UI Cross-Token Check' });

    const ac = new AbortController();
    const uiRes = await runCli(['ui', '--port', '0'], { env, signal: ac.signal });
    try {
      assert.equal(uiRes.ok, true);
      assert.equal(uiRes.action, 'ui');
      assert.equal(isBlockedRuntimeRequestUrl(uiRes.baseUrl, { hostPortFile: startup.paths.hostPortFile }).blocked, true);

      // GET / has security headers and NEVER leaks sessionToken
      const landing = await fetch(uiRes.baseUrl);
      assert.equal(landing.status, 200);
      assert.equal(landing.headers.get('x-frame-options'), 'DENY');
      assert.match(String(landing.headers.get('content-security-policy')), /frame-ancestors 'none'/);
      assert.equal((await landing.text()).includes(uiRes.sessionToken), false);

      // /mcp on UI returns 404
      assert.equal((await fetch(`${uiRes.baseUrl}/mcp`, { method: 'POST', body: '{}' })).status, 404);

      // Single-use bootstrap exchange
      const bootstrap = new URL(uiRes.url).hash.slice(1);
      const ex1 = await fetch(`${uiRes.baseUrl}/ui/session`, {
        method: 'POST',
        headers: { 'x-wcu-request': '1', 'x-wcu-session': bootstrap },
      });
      assert.equal(ex1.status, 200);
      assert.equal(ex1.headers.get('x-wcu-session'), uiRes.sessionToken);
      const ex2 = await fetch(`${uiRes.baseUrl}/ui/session`, {
        method: 'POST',
        headers: { 'x-wcu-request': '1', 'x-wcu-session': bootstrap },
      });
      assert.equal(ex2.status, 403);

      // MCP Bearer token rejected with 403 WCU_CROSS_TOKEN_REJECTED on UI API
      const cross = await fetch(`${uiRes.baseUrl}/api/http`, {
        headers: { 'x-wcu-request': '1', 'x-wcu-session': uiRes.sessionToken, authorization: `Bearer ${paired.token}` },
      });
      assert.equal(cross.status, 403);
      assert.equal((await cross.json()).error, 'WCU_CROSS_TOKEN_REJECTED');

      // Legitimate UI API calls work via managementService.invoke
      const apiHeaders = { 'x-wcu-request': '1', 'x-wcu-session': uiRes.sessionToken, 'content-type': 'application/json' };
      const httpList = await (await fetch(`${uiRes.baseUrl}/api/http`, { headers: apiHeaders })).json();
      assert.equal(httpList.pairings.length, 1);
      assert.equal(httpList.pairings[0].clientId, paired.clientId);

      const diag = await (await fetch(`${uiRes.baseUrl}/api/diagnostics`, { headers: apiHeaders })).json();
      assert.equal(diag.ok, true);
      assert.deepEqual(diag.recent.calls, []);
    } finally {
      ac.abort();
      await delay(100);
    }
    assert.equal(isBlockedRuntimeRequestUrl(uiRes.baseUrl, { hostPortFile: startup.paths.hostPortFile }).blocked, false);

    // update --check semantics remain intact
    const upd = await runCli(['update', '--check'], {
      env,
      version: '0.1.0',
      registries: ['https://offline.invalid'],
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ name: '@xshu/computer-use-mcp', version: '0.1.9', repository: 'git+https://github.com/xshu-hub/computer-use-mcp.git' }) }),
    });
    assert.equal(upd.ok, true);
    assert.equal(upd.updateAvailable, true);
    assert.equal(upd.latestVersion, '0.1.9');
  });

  console.log(JSON.stringify({ suite: 'm2-transport-diagnostics-ops', passed: true, checks }, null, 2));
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
