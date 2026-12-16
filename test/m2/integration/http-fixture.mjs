import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { loadStartup } from '../../../mcp/config.mjs';
import { sendControlCommand } from '../../../mcp/control-channel.mjs';
import { runSubprocess } from './gate-lib.mjs';

export async function startHttpFixture({ cli, entry = cli, env, cwd, protocol = 'legacy', pairing, stopByControl = false }) {
  const command = args => {
    const result = runSubprocess(process.execPath, [cli, ...args], { env, cwd, timeout: 30000 });
    assert.equal(result.ok, true, result.stderr || 'HTTP fixture CLI command failed');
    return JSON.parse(result.stdout);
  };
  const paired = pairing ?? command(['http', 'pair', '--name', 'Offline integration']);
  assert.ok(paired.token);
  const ready = Promise.withResolvers();
  const child = spawn(process.execPath, [entry, '--http', '--port', '0', '--protocol', protocol], {
    cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  let stderr = '';
  let stdout = '';
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr += chunk;
    const url = /MCP HTTP ready at (http:\/\/127\.0\.0\.1:\d+\/mcp)/.exec(stderr)?.[1];
    if (url) ready.resolve({ url });
  });
  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk;
    if (!stdout.endsWith('\n')) return;
    try {
      const info = JSON.parse(stdout);
      if (info.url && info.instanceId) ready.resolve(info);
    } catch (error) { ready.reject(error); }
  });
  exited.then(() => ready.reject(new Error('HTTP entry exited before ready: ' + stderr)), ready.reject);
  const timer = setTimeout(() => ready.reject(new Error('HTTP entry startup timed out: ' + stderr)), 20000);
  let url, instanceId;
  try {
    ({ url, instanceId } = await ready.promise);
    if (!instanceId) {
      const paths = loadStartup({ argv: [], env, cwd }).paths;
      const descriptor = (await readdir(paths.instancesDir)).find(name =>
        name.startsWith('wcu-http-' + child.pid + '-') && name.endsWith('.json'));
      assert.ok(descriptor, 'HTTP control descriptor is missing');
      instanceId = descriptor.slice(0, -'.json'.length);
    }
  }
  catch (error) { child.kill('SIGKILL'); await exited.catch(() => {}); throw error; }
  finally { clearTimeout(timer); }

  let id = 0;
  let sessionId;
  const modern = protocol === 'modern';
  const version = modern ? '2026-07-28' : '2025-11-25';
  const clientInfo = { name: 'm2-offline', version: '1.0.0' };
  async function post(method, params = {}, notify = false, streamSignal) {
    const requestId = notify ? undefined : ++id;
    const timeout = AbortSignal.timeout(20000);
    const res = await fetch(url, {
      method: 'POST', signal: streamSignal ? AbortSignal.any([streamSignal, timeout]) : timeout,
      headers: {
        authorization: 'Bearer ' + paired.token, accept: 'application/json, text/event-stream',
        'content-type': 'application/json', 'mcp-protocol-version': version,
        ...(sessionId && { 'mcp-session-id': sessionId }),
        ...(modern && { 'mcp-method': method, ...(params.name && { 'mcp-name': params.name }) }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...(!notify && { id: requestId }), method,
        params: modern ? { ...params, _meta: { ...params._meta, 'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientInfo': clientInfo, 'io.modelcontextprotocol/clientCapabilities': {} } } : params }),
    });
    const returnedId = res.headers.get('mcp-session-id');
    if (modern) assert.equal(returnedId, null);
    if (sessionId && returnedId) assert.ok(sessionId === returnedId, 'MCP session changed between requests');
    sessionId ??= returnedId;
    const payload = await res.text();
    assert.equal(res.status, notify ? 202 : 200, method + ' ' + payload);
    if (notify) return;
    const lines = payload.trim().split(/\r?\n/);
    const messages = res.headers.get('content-type')?.includes('text/event-stream')
      ? lines.filter(line => line.startsWith('data: ') && line.length > 6).map(line => JSON.parse(line.slice(6)))
      : [JSON.parse(payload)];
    const response = messages.find(message => message.id === requestId);
    assert.ok(response && !response.error, method + ' ' + payload);
    return response.result;
  }
  return {
    child, url, pairing: paired, command, request: post,
    get next() { return id + 1; },
    cancel(requestId) {
      assert.ok(!modern, 'Typed notifications/cancelled is a legacy HTTP transport operation');
      return post('notifications/cancelled', { requestId, reason: 'client_cancelled' }, true);
    },
    async initialize() {
      if (modern) return post('server/discover');
      const result = await post('initialize', { protocolVersion: version, capabilities: {}, clientInfo });
      assert.ok(sessionId);
      await post('notifications/initialized', {}, true);
      return result;
    },
    async endSession() {
      const response = await fetch(url, { method: 'DELETE', signal: AbortSignal.timeout(10000),
        headers: { authorization: 'Bearer ' + paired.token, 'mcp-session-id': sessionId, 'mcp-protocol-version': version } });
      assert.equal(response.status, 204);
      sessionId = undefined;
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      let timeout;
      try {
        if (stopByControl) {
          // Benchmarks repeatedly restart independent servers. Use the same
          // control operation without a second CLI process per measured launch.
          const { controlRoot } = loadStartup({ argv: [], env, cwd }).paths;
          const { result } = await sendControlCommand({ env, controlRoot, instanceId, action: 'http.stop' });
          assert.equal(result.stopped, true);
          assert.equal(result.instanceId, instanceId);
        } else {
          command(['http', 'stop', '--instance', instanceId]);
        }
        const [code] = await Promise.race([exited, new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('HTTP entry did not exit after http stop: ' + stderr)), 10000);
        })]);
        assert.equal(code, 0, stderr);
      } finally {
        clearTimeout(timeout);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      }
    },
  };
}
