// Offline real-loopback tests for Legacy Streamable HTTP (M2 D2, contracts-m2 §5).
// Exercises real 127.0.0.1:0 HTTP servers with real createApplication and mock offline domain adapter.
// Zero desktop input, zero real browser windows, unique temp directory per run.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadStartup } from '../../../mcp/config.mjs';
import {
  createHostPortRegistry,
  resolveControlTransport,
  sendControlCommand,
} from '../../../mcp/control-channel.mjs';
import { createManagementService } from '../../../mcp/management-service.mjs';
import { isBlockedRuntimeRequestUrl } from '../../../mcp/policy.mjs';
import { createApplication } from '../../../mcp/app-runtime.mjs';
import { createHttpPairingStore, serveHttp } from '../../../mcp/mcp-http.mjs';
import { createLocalUiServer } from '../../../mcp/management-ui.mjs';

const scratch = await mkdtemp(path.join(os.tmpdir(), 'wcu-d2-http-legacy-'));
const checks = [];

async function check(name, fn) {
  const t0 = Date.now();
  await fn();
  checks.push({ name, passed: true, durationMs: Date.now() - t0 });
}

// Raw Node http.request helper so we can test custom Host/Origin/Sec-Fetch-Site/proxy headers
// and inspect streaming SSE responses + mid-stream disconnects cleanly.
function rawRequest({ port, path: reqPath = '/mcp', method = 'POST', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

function openSseStream({ port, path: reqPath = '/mcp', method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers,
    }, res => {
      const events = [];
      let buffer = '';
      let closed = false;
      const waiters = [];
      let closeResolve;
      const closedPromise = new Promise(r => { closeResolve = r; });

      const notify = () => {
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].predicate(events)) {
            const w = waiters.splice(i, 1)[0];
            w.resolve(events.slice());
          }
        }
      };

      res.setEncoding('utf8');
      res.on('data', chunk => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!block.trim() || block.startsWith(':')) continue;
          let id = null;
          let event = 'message';
          const dataLines = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('id:')) id = line.slice(3).trim();
            else if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
          }
          events.push({ id, event, data: dataLines.join('\n') });
          notify();
        }
      });
      const markClosed = () => {
        if (closed) return;
        closed = true;
        closeResolve();
        for (const w of waiters.splice(0)) w.reject(new Error('SSE stream closed before predicate matched'));
      };
      res.on('end', markClosed);
      res.on('close', markClosed);
      res.on('error', markClosed);

      resolve({
        status: res.statusCode,
        headers: res.headers,
        events,
        isClosed: () => closed,
        closedPromise,
        waitFor(predicate, timeoutMs = 4000) {
          if (predicate(events)) return Promise.resolve(events.slice());
          if (closed) return Promise.reject(new Error('SSE stream already closed'));
          return new Promise((resW, rejW) => {
            const timer = setTimeout(() => {
              const i = waiters.findIndex(w => w.resolve === wrappedResolve);
              if (i >= 0) waiters.splice(i, 1);
              rejW(new Error(`Timed out waiting for SSE event (seen ${events.length})`));
            }, timeoutMs);
            const wrappedResolve = val => { clearTimeout(timer); resW(val); };
            const wrappedReject = err => { clearTimeout(timer); rejW(err); };
            waiters.push({ predicate, resolve: wrappedResolve, reject: wrappedReject });
          });
        },
        abort() {
          req.destroy();
          res.destroy();
        },
      });
    });
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

function parseMcpResponse(res, id) {
  if (/application\/json/i.test(String(res.headers['content-type'] ?? ''))) {
    return JSON.parse(res.text);
  }
  return parseSseData(res.text).find(e => e.json?.id === id)?.json;
}

function parseSseData(text) {
  const out = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    if (!block.trim() || block.startsWith(':')) continue;
    let id = null;
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    const data = dataLines.join('\n');
    out.push({ id, data, json: data ? JSON.parse(data) : null });
  }
  return out;
}

function createOfflineDomainFixture({ onRequest, onCloseScope } = {}) {
  const closedScopes = [];
  const closedAdapters = [];
  const calls = [];
  const createDomainAdapter = transportInfo => ({
    async attach() {
      return { brokerPid: null, brokerGeneration: 1, configRevision: 1 };
    },
    async subscribeStop() {
      return { snapshot: { seq: 1, stopGeneration: 0, latched: false, cooldownUntilMs: 0 }, unsubscribe() {} };
    },
    async subscribeConfig() {
      return () => {};
    },
    onDomainEvent() {
      return () => {};
    },
    async request(domain, op, payload, ctx) {
      calls.push({ domain, op, payload, ctx, transportInfo });
      if (onRequest) return onRequest(domain, op, payload, ctx, transportInfo);
      if (domain === 'desktop' && op === 'tool.call') {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              tool: payload.name,
              principal: ctx.principal,
              connectionId: ctx.connectionId,
              browserSession: ctx.browserSession,
              trustedTurn: ctx.trustedTurn,
            }),
          }],
        };
      }
      return { ok: true };
    },
    async closeScope(scope, reason) {
      closedScopes.push({ scope, reason, transportInfo });
      if (onCloseScope) await onCloseScope(scope, reason, transportInfo);
    },
    async diagnostics() {
      return { ok: true };
    },
    async close() {
      closedAdapters.push(transportInfo);
    },
  });
  return { createDomainAdapter, calls, closedScopes, closedAdapters };
}

function makeEnv(dir, extra = {}) {
  return {
    ...process.env,
    NODE_ENV: 'test',
    WCU_DATA_DIR: dir,
    WCU_RUN_LIVE_DESKTOP: '0',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_INDICATOR: '0',
    WCU_BROWSER_LANE: 'off',
    ...extra,
  };
}

try {
  // 1. Boundary, hostPorts ordering, cross-token isolation with Management UI, version negotiation, 406/415/405/404/403/401/400
  await check('legacy-http-boundaries-auth-versions-and-ui-isolation', async () => {
    const dir = path.join(scratch, 's1');
    const env = makeEnv(dir, {
      WCU_ADAPTER_NOTICES: JSON.stringify(['Legacy HTTP test config notice']),
    });
    const startup = loadStartup({ argv: [], env });
    const identity = { identityKey: 'legacy-test-owner' };
    const hostPorts = createHostPortRegistry({ hostPortFile: startup.paths.hostPortFile });
    const portEvents = [];
    const trackedHostPorts = {
      setPending(v) { portEvents.push(['pending', v]); return hostPorts.setPending(v); },
      registerPort(p, label) { portEvents.push(['register', p, label]); return hostPorts.registerPort(p, label); },
      unregisterPort(p) { portEvents.push(['unregister', p]); return hostPorts.unregisterPort(p); },
      close() { return hostPorts.close(); },
    };

    // Non-loopback host is strictly refused
    await assert.rejects(
      () => serveHttp({
        startup,
        host: '0.0.0.0',
        port: 0,
        protocol: 'legacy',
        appFactory: async () => { throw new Error('should not run'); },
        hostPorts: trackedHostPorts,
        env,
      }),
      { code: 'WCU_NON_LOOPBACK_FORBIDDEN' }
    );

    const store = createHttpPairingStore({ controlRoot: startup.paths.controlRoot, env });
    const clientA = await store.pair({ label: 'Client A' });
    const clientB = await store.pair({ label: 'Client B' });

    const fixture = createOfflineDomainFixture();
    const mgmt = createManagementService({ startup, identity, hostPorts, env });
    const ui = await createLocalUiServer({
      managementService: mgmt,
      startup,
      host: '127.0.0.1',
      port: 0,
      hostPorts,
      identity,
      env,
    });
    const listener = await serveHttp({
      startup,
      host: '127.0.0.1',
      port: 0,
      protocol: 'legacy',
      appFactory: async () => createApplication({ startup, identity, createDomainAdapter: fixture.createDomainAdapter }),
      managementService: mgmt,
      hostPorts: trackedHostPorts,
      env,
    });

    try {
      // Verify strict hostPorts ordering: setPending(true) -> registerPort -> setPending(false)
      assert.deepEqual(portEvents.slice(0, 3), [
        ['pending', true],
        ['register', listener.port, 'mcp-http'],
        ['pending', false],
      ]);
      assert.equal(isBlockedRuntimeRequestUrl(listener.url, { hostPortFile: startup.paths.hostPortFile }).blocked, true);

      const authA = {
        authorization: `Bearer ${clientA.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };

      // Unknown path -> 404
      assert.equal((await rawRequest({ port: listener.port, path: '/', method: 'GET', headers: { host: `127.0.0.1:${listener.port}` } })).status, 404);
      assert.equal((await rawRequest({ port: listener.port, path: '/api/config', method: 'GET', headers: { host: `127.0.0.1:${listener.port}` } })).status, 404);

      // Boundary failures -> 403
      assert.equal((await rawRequest({ port: listener.port, headers: { host: `evil.example:${listener.port}`, ...authA }, body: '{}' })).status, 403);
      assert.equal((await rawRequest({ port: listener.port, headers: { host: `127.0.0.1:${listener.port + 1}`, ...authA }, body: '{}' })).status, 403);
      assert.equal((await rawRequest({ port: listener.port, headers: { host: `127.0.0.1:${listener.port}`, origin: 'https://evil.example', ...authA }, body: '{}' })).status, 403);
      assert.equal((await rawRequest({ port: listener.port, headers: { host: `127.0.0.1:${listener.port}`, 'sec-fetch-site': 'cross-site', ...authA }, body: '{}' })).status, 403);
      assert.equal((await rawRequest({ port: listener.port, headers: { host: `127.0.0.1:${listener.port}`, 'x-forwarded-for': '127.0.0.1', ...authA }, body: '{}' })).status, 403);
      assert.equal((await rawRequest({ port: listener.port, headers: { host: `127.0.0.1:${listener.port}`, forwarded: 'for=127.0.0.1', ...authA }, body: '{}' })).status, 403);

      // Auth failures -> 401 with WWW-Authenticate: Bearer (URL, Cookie, UI token all rejected)
      const noAuth = await rawRequest({ port: listener.port, headers: { host: `127.0.0.1:${listener.port}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
      assert.equal(noAuth.status, 401);
      assert.equal(noAuth.headers['www-authenticate'], 'Bearer');
      assert.equal((await rawRequest({ port: listener.port, path: `/mcp?token=${clientA.token}`, headers: { host: `127.0.0.1:${listener.port}` }, body: '{}' })).status, 401);
      assert.equal((await rawRequest({ port: listener.port, headers: { host: `127.0.0.1:${listener.port}`, cookie: `token=${clientA.token}` }, body: '{}' })).status, 401);
      assert.equal((await rawRequest({ port: listener.port, headers: { host: `127.0.0.1:${listener.port}`, authorization: `Bearer ${ui.sessionToken}`, 'x-wcu-session': ui.sessionToken }, body: '{}' })).status, 401);

      // Cross-token isolation on Management UI: MCP Bearer rejected with 403, /mcp is 404
      assert.equal((await fetch(`${ui.url}/mcp`, { method: 'POST', headers: authA, body: '{}' })).status, 404);
      const crossUi = await fetch(`${ui.url}/api/config`, {
        headers: { 'x-wcu-request': '1', 'x-wcu-session': ui.sessionToken, authorization: `Bearer ${clientA.token}` },
      });
      assert.equal(crossUi.status, 403);
      assert.equal((await crossUi.json()).error, 'WCU_CROSS_TOKEN_REJECTED');

      // Method 405, Media 415, Accept 406
      assert.equal((await rawRequest({ port: listener.port, method: 'PUT', headers: { host: `127.0.0.1:${listener.port}`, ...authA }, body: '{}' })).status, 405);
      assert.equal((await rawRequest({ port: listener.port, headers: { host: `127.0.0.1:${listener.port}`, authorization: `Bearer ${clientA.token}`, 'content-type': 'text/plain', accept: 'application/json, text/event-stream' }, body: '{}' })).status, 415);
      assert.equal((await rawRequest({ port: listener.port, headers: { host: `127.0.0.1:${listener.port}`, authorization: `Bearer ${clientA.token}`, 'content-type': 'application/json' }, body: '{}' })).status, 406);
      assert.equal((await rawRequest({ port: listener.port, headers: { host: `127.0.0.1:${listener.port}`, authorization: `Bearer ${clientA.token}`, 'content-type': 'application/json', accept: 'application/json' }, body: '{}' })).status, 406);
      assert.equal((await rawRequest({ port: listener.port, headers: { host: `127.0.0.1:${listener.port}`, authorization: `Bearer ${clientA.token}`, 'content-type': 'application/json', accept: 'text/event-stream' }, body: '{}' })).status, 406);
      assert.equal((await rawRequest({ port: listener.port, method: 'GET', headers: { host: `127.0.0.1:${listener.port}`, authorization: `Bearer ${clientA.token}`, accept: 'application/json' } })).status, 406);

      // Initialize with 2024-11-05 MUST exclude 2024-11-05 and negotiate 2025-11-25!
      const init2024 = await rawRequest({
        port: listener.port,
        headers: { host: `127.0.0.1:${listener.port}`, ...authA },
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'old-client', version: '1.0' } },
        },
      });
      assert.equal(init2024.status, 200);
      const sidA = init2024.headers['mcp-session-id'];
      assert.ok(sidA && sidA.length >= 16);
      const initPayload = parseMcpResponse(init2024, 1);
      assert.equal(initPayload.result.protocolVersion, '2025-11-25');

      // Initialize with 2025-03-26 negotiates 2025-03-26
      const init202503 = await rawRequest({
        port: listener.port,
        headers: { host: `127.0.0.1:${listener.port}`, authorization: `Bearer ${clientB.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'client-b', version: '1.0' } },
        },
      });
      assert.equal(init202503.status, 200);
      const sidB = init202503.headers['mcp-session-id'];
      assert.equal(parseMcpResponse(init202503, 1)?.result?.protocolVersion, '2025-03-26');

      // Mismatched MCP-Protocol-Version header on 2025-11-25 session -> 400
      const badVer = await rawRequest({
        port: listener.port,
        headers: { host: `127.0.0.1:${listener.port}`, ...authA, 'mcp-session-id': sidA, 'mcp-protocol-version': '2024-11-05' },
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      });
      assert.equal(badVer.status, 400);

      // Notification POST -> 202 empty body
      const notif = await rawRequest({
        port: listener.port,
        headers: { host: `127.0.0.1:${listener.port}`, ...authA, 'mcp-session-id': sidA, 'mcp-protocol-version': '2025-11-25' },
        body: { jsonrpc: '2.0', method: 'notifications/initialized' },
      });
      assert.equal(notif.status, 202);

      // Unknown session vs other-principal session return identical 404
      const unknownSess = await rawRequest({
        port: listener.port,
        headers: { host: `127.0.0.1:${listener.port}`, ...authA, 'mcp-session-id': 'does-not-exist', 'mcp-protocol-version': '2025-11-25' },
        body: { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      });
      const foreignSess = await rawRequest({
        port: listener.port,
        headers: { host: `127.0.0.1:${listener.port}`, ...authA, 'mcp-session-id': sidB, 'mcp-protocol-version': '2025-11-25' },
        body: { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      });
      assert.equal(unknownSess.status, 404);
      assert.equal(foreignSess.status, 404);
      assert.equal(unknownSess.text, foreignSess.text);

      // tools/list returns 26 tools, health includes startup.configNotices (getConfigNotices wiring)
      const listRes = await rawRequest({
        port: listener.port,
        headers: { host: `127.0.0.1:${listener.port}`, ...authA, 'mcp-session-id': sidA, 'mcp-protocol-version': '2025-11-25' },
        body: { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
      });
      assert.equal(listRes.status, 200);
      assert.equal(parseSseData(listRes.text).find(e => e.json?.id === 4)?.json?.result?.tools?.length, 26);

      // Attempt to spoof principal via arguments is rejected by strict schema validation
      const spoofArgRes = await rawRequest({
        port: listener.port,
        headers: {
          host: `127.0.0.1:${listener.port}`,
          ...authA,
          'mcp-session-id': sidA,
          'mcp-protocol-version': '2025-11-25',
        },
        body: {
          jsonrpc: '2.0',
          id: 50,
          method: 'tools/call',
          params: {
            name: 'windows_computer_use_health',
            arguments: { principal: 'local-user:spoofed' },
          },
        },
      });
      assert.equal(parseMcpResponse(spoofArgRes, 50)?.result?.isError, true);

      // Attempt to spoof principal via custom header and _meta — must be ignored
      const domainRes = await rawRequest({
        port: listener.port,
        headers: {
          host: `127.0.0.1:${listener.port}`,
          ...authA,
          'mcp-session-id': sidA,
          'mcp-protocol-version': '2025-11-25',
          'x-wcu-principal': 'local-user:spoofed',
        },
        body: {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'windows_computer_use_find',
            arguments: { query: 'probe', browserSession: 'same-label' },
            _meta: { principal: 'local-user:spoofed', trustedTurn: true },
          },
        },
      });
      assert.equal(domainRes.status, 200);
      const callAJson = JSON.parse(parseMcpResponse(domainRes, 5).result.content[0].text);
      assert.equal(callAJson.principal, `http-client:${clientA.clientId}`);
      assert.equal(callAJson.browserSession, 'same-label');
      assert.equal(callAJson.trustedTurn, false);

      // Client B using the exact same browserSession label gets a distinct principal & connectionId
      const callBRes = await rawRequest({
        port: listener.port,
        headers: {
          host: `127.0.0.1:${listener.port}`,
          authorization: `Bearer ${clientB.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sidB,
        },
        body: {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'windows_computer_use_find', arguments: { query: 'probe', browserSession: 'same-label' } },
        },
      });
      const callBJson = JSON.parse(parseMcpResponse(callBRes, 6).result.content[0].text);
      assert.equal(callBJson.principal, `http-client:${clientB.clientId}`);
      assert.notEqual(callBJson.connectionId, callAJson.connectionId);
      assert.equal(callBJson.browserSession, 'same-label');

      // Verify real getConfigNotices wiring through local offline health() (zero desktop calls)
      const noticeDir = path.join(scratch, 's1-notices');
      const noticeEnv = makeEnv(noticeDir, {
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_ADAPTER_NOTICES: JSON.stringify(['Legacy HTTP test config notice']),
      });
      const noticeStartup = loadStartup({ argv: [], env: noticeEnv });
      const noticeStore = createHttpPairingStore({ controlRoot: noticeStartup.paths.controlRoot, env: noticeEnv });
      const noticeClient = await noticeStore.pair({ label: 'Notice Client' });
      const noticeListener = await serveHttp({
        startup: noticeStartup,
        host: '127.0.0.1',
        port: 0,
        protocol: 'legacy',
        appFactory: async () => createApplication({ startup: noticeStartup, identity }),
        env: noticeEnv,
      });
      try {
        const nh = {
          host: `127.0.0.1:${noticeListener.port}`,
          authorization: `Bearer ${noticeClient.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        };
        const nInit = await rawRequest({
          port: noticeListener.port,
          headers: nh,
          body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'n', version: '1' } } },
        });
        const nSid = nInit.headers['mcp-session-id'];
        const nHealth = await rawRequest({
          port: noticeListener.port,
          headers: { ...nh, 'mcp-session-id': nSid, 'mcp-protocol-version': '2025-11-25' },
          body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'windows_computer_use_health', arguments: {} } },
        });
        const nHealthJson = JSON.parse(parseMcpResponse(nHealth, 2).result.content[0].text);
        assert.equal(nHealthJson.ok, true);
        assert.ok(Array.isArray(nHealthJson.configNotices) && nHealthJson.configNotices.includes('Legacy HTTP test config notice'));
      } finally {
        await noticeListener.close();
      }

      // DELETE /mcp -> 204, releases scopes, subsequent requests get 404 identical to unknown session
      const delRes = await rawRequest({
        port: listener.port,
        method: 'DELETE',
        headers: { host: `127.0.0.1:${listener.port}`, authorization: `Bearer ${clientA.token}`, 'mcp-session-id': sidA, 'mcp-protocol-version': '2025-11-25' },
      });
      assert.equal(delRes.status, 204);
      assert.ok(fixture.closedAdapters.some(info => info.principal === `http-client:${clientA.clientId}`));
      const afterDel = await rawRequest({
        port: listener.port,
        headers: { host: `127.0.0.1:${listener.port}`, ...authA, 'mcp-session-id': sidA, 'mcp-protocol-version': '2025-11-25' },
        body: { jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} },
      });
      assert.equal(afterDel.status, 404);
      assert.equal(afterDel.text, unknownSess.text);
    } finally {
      await listener.close();
      await ui.close();
      await mgmt.close();
      hostPorts.close();
    }
    assert.equal(isBlockedRuntimeRequestUrl(listener.url, { hostPortFile: startup.paths.hostPortFile }).blocked, false);
  });

  // 2. Session defaultEnabled=off initial state & per-client isolation + typed notifications/cancelled
  await check('legacy-http-session-default-off-and-typed-cancel', async () => {
    const dir = path.join(scratch, 's2');
    const env = makeEnv(dir, {
      WCU_SETTINGS_JSON: JSON.stringify({ session: { defaultEnabled: 'off' } }),
    });
    const startup = loadStartup({ argv: [], env });
    const identity = { identityKey: 'legacy-cancel-owner' };
    const store = createHttpPairingStore({ controlRoot: startup.paths.controlRoot, env });
    const clientA = await store.pair({ label: 'Cancel Client A' });

    const inFlight = new Map();
    const fixture = createOfflineDomainFixture({
      async onRequest(domain, op, payload, ctx) {
        const key = `${typeof ctx.requestId}:${ctx.requestId}`;
        const deferred = Promise.withResolvers();
        inFlight.set(key, { ctx, deferred });
        ctx.signal.addEventListener('abort', () => {
          deferred.reject(Object.assign(new Error('COMPUTER_USE_CANCELLED: cancelled'), { code: 'COMPUTER_USE_CANCELLED' }));
        }, { once: true });
        return deferred.promise;
      },
    });

    const listener = await serveHttp({
      startup,
      host: '127.0.0.1',
      port: 0,
      protocol: 'legacy',
      appFactory: async () => createApplication({ startup, identity, createDomainAdapter: fixture.createDomainAdapter }),
      env,
    });
    try {
      const baseHeaders = {
        host: `127.0.0.1:${listener.port}`,
        authorization: `Bearer ${clientA.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      const init = await rawRequest({
        port: listener.port,
        headers: baseHeaders,
        body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } } },
      });
      const sid = init.headers['mcp-session-id'];
      const sessHeaders = { ...baseHeaders, 'mcp-session-id': sid, 'mcp-protocol-version': '2025-11-25' };

      // Initially session.defaultEnabled=off -> tools/call blocked until enabled
      const blocked = await rawRequest({
        port: listener.port,
        headers: sessHeaders,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'windows_computer_use_find', arguments: { query: 'blocked' } } },
      });
      const blockedPayload = parseSseData(blocked.text).find(e => e.json?.id === 2)?.json;
      assert.equal(blockedPayload.result.isError, true);
      assert.match(blockedPayload.result.content[0].text, /disabled|session/i);

      // Now test typed cancel ("1" vs 1) on an enabled server
      await listener.close();
    } finally {
      await listener.close().catch(() => {});
    }

    const dir2 = path.join(scratch, 's2-cancel');
    const env2 = makeEnv(dir2);
    const startup2 = loadStartup({ argv: [], env: env2 });
    const store2 = createHttpPairingStore({ controlRoot: startup2.paths.controlRoot, env: env2 });
    const clientC = await store2.pair({ label: 'Typed Cancel' });
    const listener2 = await serveHttp({
      startup: startup2,
      host: '127.0.0.1',
      port: 0,
      protocol: 'legacy',
      appFactory: async () => createApplication({ startup: startup2, identity, createDomainAdapter: fixture.createDomainAdapter }),
      env: env2,
    });
    try {
      const baseHeaders = {
        host: `127.0.0.1:${listener2.port}`,
        authorization: `Bearer ${clientC.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      const init = await rawRequest({
        port: listener2.port,
        headers: baseHeaders,
        body: { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } } },
      });
      const sid = init.headers['mcp-session-id'];
      const sessHeaders = { ...baseHeaders, 'mcp-session-id': sid, 'mcp-protocol-version': '2025-11-25' };

      const reqNumP = rawRequest({
        port: listener2.port,
        headers: sessHeaders,
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'windows_computer_use_find', arguments: { query: 'num-1' } } },
      });
      const reqStrP = rawRequest({
        port: listener2.port,
        headers: sessHeaders,
        body: { jsonrpc: '2.0', id: '1', method: 'tools/call', params: { name: 'windows_computer_use_find', arguments: { query: 'str-1' } } },
      });

      const deadline = Date.now() + 3000;
      while ((!inFlight.has('number:1') || !inFlight.has('string:1')) && Date.now() < deadline) {
        await delay(10);
      }
      assert.ok(inFlight.has('number:1') && inFlight.has('string:1'));

      // Cancel ONLY string "1"; numeric 1 MUST stay alive!
      const cancelRes = await rawRequest({
        port: listener2.port,
        headers: sessHeaders,
        body: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: '1', reason: 'user' } },
      });
      assert.equal(cancelRes.status, 202);
      await delay(30);
      assert.equal(inFlight.get('string:1').ctx.signal.aborted, true);
      assert.equal(inFlight.get('number:1').ctx.signal.aborted, false);

      // Complete numeric 1
      inFlight.get('number:1').deferred.resolve({ content: [{ type: 'text', text: JSON.stringify({ ok: true, id: 1 }) }] });
      const [numRes, strRes] = await Promise.all([reqNumP, reqStrP]);
      const numJson = parseSseData(numRes.text).find(e => e.json?.id === 1)?.json;
      assert.equal(JSON.parse(numJson.result.content[0].text).id, 1);
      // String "1" was cancelled (either no response or cancelled error)
      const strMsgs = parseSseData(strRes.text).filter(e => e.json);
      assert.ok(strMsgs.length === 0 || strMsgs.some(m => m.json.result?.isError || m.json.error));
    } finally {
      await listener2.close();
    }
  });

  // 3. Brief SSE disconnect + GET Last-Event-ID replay (zero re-dispatch) + 410 Gone cursor expiry
  await check('legacy-http-sse-disconnect-replay-and-410-expiry', async () => {
    const dir = path.join(scratch, 's3');
    const env = makeEnv(dir);
    const startup = loadStartup({ argv: [], env });
    const identity = { identityKey: 'legacy-replay-owner' };
    const store = createHttpPairingStore({ controlRoot: startup.paths.controlRoot, env });
    const clientA = await store.pair({ label: 'Replay A' });
    const clientB = await store.pair({ label: 'Replay B' });

    let slowDispatches = 0;
    let slowAborted = false;
    const slowGate = Promise.withResolvers();
    const slowStarted = Promise.withResolvers();
    const activeGate = Promise.withResolvers();
    const activeStarted = Promise.withResolvers();
    const fixture = createOfflineDomainFixture({
      async onRequest(domain, op, payload, ctx) {
        if (payload.arguments?.query === 'active-replay') {
          activeStarted.resolve();
          await activeGate.promise;
        }
        if (payload.arguments?.query === 'slow-replay') {
          slowDispatches++;
          ctx.signal.addEventListener('abort', () => { slowAborted = true; }, { once: true });
          slowStarted.resolve();
          await slowGate.promise;
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, dispatches: slowDispatches }) }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
      },
    });

    const listener = await serveHttp({
      startup,
      host: '127.0.0.1',
      port: 0,
      protocol: 'legacy',
      appFactory: async () => createApplication({ startup, identity, createDomainAdapter: fixture.createDomainAdapter }),
      maxReplayEvents: 4,
      replayTtlMs: 250,
      env,
    });
    try {
      const headersA = {
        host: `127.0.0.1:${listener.port}`,
        authorization: `Bearer ${clientA.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      const init = await rawRequest({
        port: listener.port,
        headers: headersA,
        body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'r', version: '1' } } },
      });
      const sid = init.headers['mcp-session-id'];

      // Open POST SSE for slow tool call, capture priming event ID, then disconnect mid-flight!
      const ssePost = await openSseStream({
        port: listener.port,
        method: 'POST',
        headers: { ...headersA, 'mcp-session-id': sid, 'mcp-protocol-version': '2025-11-25' },
        body: { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'windows_computer_use_find', arguments: { query: 'slow-replay' } } },
      });
      assert.equal(ssePost.status, 200);
      await ssePost.waitFor(ev => ev.length >= 1 && ev[0].id);
      const primingId = ssePost.events[0].id;
      await slowStarted.promise;

      // Drop SSE connection briefly — tool MUST NOT abort!
      ssePost.abort();
      await delay(40);
      assert.equal(slowAborted, false, 'Brief SSE disconnect must not cancel in-flight legacy tool');

      // Complete tool while disconnected
      slowGate.resolve();
      await delay(40);
      assert.equal(slowDispatches, 1);

      // Cross-principal replay on same session -> 404
      const foreignReplay = await rawRequest({
        port: listener.port,
        method: 'GET',
        headers: {
          host: `127.0.0.1:${listener.port}`,
          authorization: `Bearer ${clientB.token}`,
          accept: 'text/event-stream',
          'mcp-session-id': sid,
          'mcp-protocol-version': '2025-11-25',
          'last-event-id': primingId,
        },
      });
      assert.equal(foreignReplay.status, 404);

      // Same-principal GET + Last-Event-ID replays missed tool result without re-dispatching
      const replayStream = await openSseStream({
        port: listener.port,
        method: 'GET',
        headers: {
          host: `127.0.0.1:${listener.port}`,
          authorization: `Bearer ${clientA.token}`,
          accept: 'text/event-stream',
          'mcp-session-id': sid,
          'mcp-protocol-version': '2025-11-25',
          'last-event-id': primingId,
        },
      });
      assert.equal(replayStream.status, 200);
      await replayStream.waitFor(ev => ev.some(e => e.data && JSON.parse(e.data).id === 42));
      const replayed = replayStream.events.find(e => e.data && JSON.parse(e.data).id === 42);
      assert.equal(JSON.parse(JSON.parse(replayed.data).result.content[0].text).dispatches, 1);
      assert.equal(slowDispatches, 1, 'Replay must never re-dispatch tool');
      replayStream.abort();

      // After replayTtlMs (250ms), stale Last-Event-ID returns 410 Gone
      await delay(320);
      const expiredReplay = await rawRequest({
        port: listener.port,
        method: 'GET',
        headers: {
          host: `127.0.0.1:${listener.port}`,
          authorization: `Bearer ${clientA.token}`,
          accept: 'text/event-stream',
          'mcp-session-id': sid,
          'mcp-protocol-version': '2025-11-25',
          'last-event-id': primingId,
        },
      });
      assert.equal(expiredReplay.status, 410);
      assert.equal(slowDispatches, 1);
      const headers = { ...headersA, 'mcp-session-id': sid, 'mcp-protocol-version': '2025-11-25' };
      const standalone = await openSseStream({ port: listener.port, method: 'GET', headers });
      await standalone.waitFor(events => events[0]?.id);
      const staleStandalone = standalone.events[0].id;
      standalone.abort();

      const inFlight = await openSseStream({ port: listener.port, method: 'POST', headers,
        body: { jsonrpc: '2.0', id: 43, method: 'tools/call', params: {
          name: 'windows_computer_use_find', arguments: { query: 'active-replay' },
        } },
      });
      await activeStarted.promise;
      await inFlight.waitFor(events => events[0]?.id);
      const staleActive = inFlight.events[0].id;
      inFlight.abort();
      await delay(320);
      for (const id of [staleActive, staleStandalone]) {
        const expired = await openSseStream({ port: listener.port, method: 'GET', headers: { ...headers, 'last-event-id': id } });
        try { assert.equal(expired.status, 410, 'Expired cursor must fail even while its request is active: ' + id); }
        finally { expired.abort(); }
      }
    } finally {
      activeGate.resolve();
      slowGate.resolve();
      await listener.close();
    }
  });

  // 4. Idle timeout expiry, real-time http.revoke, lost-notification <=1s fallback, and http.stop
  await check('legacy-http-idle-revoke-cascade-fallback-and-stop', async () => {
    const dir = path.join(scratch, 's4');
    const env = makeEnv(dir);
    const startup = loadStartup({ argv: [], env });
    const controlTransport = await resolveControlTransport({ env, powershell: startup.powershell || undefined });
    const identity = controlTransport.identity;
    const hostPorts = createHostPortRegistry({ hostPortFile: startup.paths.hostPortFile });
    const store = createHttpPairingStore({ controlRoot: startup.paths.controlRoot, env });
    const clientIdle = await store.pair({ label: 'Idle Client' });
    const clientDirect = await store.pair({ label: 'Revoke Direct Control' });
    const clientA = await store.pair({ label: 'Revoke Live A' });
    const clientB = await store.pair({ label: 'Revoke Fallback B' });

    const abortedTools = new Set();
    const startedTools = new Map();
    const fixture = createOfflineDomainFixture({
      async onRequest(domain, op, payload, ctx) {
        const tag = payload.arguments?.query;
        if (tag === 'revoke-direct' || tag === 'revoke-inflight') {
          startedTools.get(tag)?.resolve();
          return new Promise((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => {
              abortedTools.add(tag);
              reject(Object.assign(new Error('COMPUTER_USE_CANCELLED: revoked'), { code: 'COMPUTER_USE_CANCELLED' }));
            }, { once: true });
          });
        }
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
      },
    });
    startedTools.set('revoke-direct', Promise.withResolvers());
    startedTools.set('revoke-inflight', Promise.withResolvers());

    // Short idleTimeoutMs test on separate listener
    const idleListener = await serveHttp({
      startup,
      host: '127.0.0.1',
      port: 0,
      protocol: 'legacy',
      appFactory: async () => createApplication({ startup, identity, createDomainAdapter: fixture.createDomainAdapter }),
      idleTimeoutMs: 180,
      controlTransport,
      env,
    });
    try {
      const h = {
        host: `127.0.0.1:${idleListener.port}`,
        authorization: `Bearer ${clientIdle.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      const init = await rawRequest({
        port: idleListener.port,
        headers: h,
        body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'idle', version: '1' } } },
      });
      const sid = init.headers['mcp-session-id'];
      await delay(280);
      const afterIdle = await rawRequest({
        port: idleListener.port,
        headers: { ...h, 'mcp-session-id': sid, 'mcp-protocol-version': '2025-11-25' },
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      });
      assert.equal(afterIdle.status, 404, 'Idle expired session must return 404');
    } finally {
      await idleListener.close();
    }

    // Revocation cascade + lost-notification fallback + http.stop
    const mgmt = createManagementService({ startup, identity, controlTransport, hostPorts, env });
    const listener = await serveHttp({
      startup,
      host: '127.0.0.1',
      port: 0,
      protocol: 'legacy',
      appFactory: async () => createApplication({ startup, identity, createDomainAdapter: fixture.createDomainAdapter }),
      managementService: mgmt,
      hostPorts,
      controlTransport,
      revocationPollMs: 500,
      env,
    });

    try {
      const initClient = async client => {
        const res = await rawRequest({
          port: listener.port,
          headers: {
            host: `127.0.0.1:${listener.port}`,
            authorization: `Bearer ${client.token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: client.label, version: '1' } } },
        });
        assert.equal(res.status, 200);
        return res.headers['mcp-session-id'];
      };
      const sidDirect = await initClient(clientDirect);
      const sidA = await initClient(clientA);
      const sidB = await initClient(clientB);

      // 4a. Direct control-channel http.revoke deterministically reports closedSessions === 1
      // and immediately terminates SSE stream + in-flight tool call.
      const sseDirect = await openSseStream({
        port: listener.port,
        method: 'GET',
        headers: { host: `127.0.0.1:${listener.port}`, authorization: `Bearer ${clientDirect.token}`, accept: 'text/event-stream', 'mcp-session-id': sidDirect, 'mcp-protocol-version': '2025-11-25' },
      });
      const callDirectP = rawRequest({
        port: listener.port,
        headers: {
          host: `127.0.0.1:${listener.port}`,
          authorization: `Bearer ${clientDirect.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sidDirect,
          'mcp-protocol-version': '2025-11-25',
        },
        body: { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'windows_computer_use_find', arguments: { query: 'revoke-direct' } } },
      }).catch(() => null);
      await startedTools.get('revoke-direct').promise;

      const directCtrl = await sendControlCommand({
        ...controlTransport,
        controlRoot: startup.paths.controlRoot,
        instanceId: listener.instanceId,
        action: 'http.revoke',
        params: { clientId: clientDirect.clientId },
        env,
      });
      assert.equal(directCtrl.result.closedSessions, 1);
      await Promise.race([sseDirect.closedPromise, delay(1500).then(() => { throw new Error('Direct-revoked SSE did not close'); })]);
      await callDirectP;
      assert.equal(abortedTools.has('revoke-direct'), true);

      // Open standalone SSE streams for Client A & Client B + in-flight tool call for Client A
      const sseA = await openSseStream({
        port: listener.port,
        method: 'GET',
        headers: { host: `127.0.0.1:${listener.port}`, authorization: `Bearer ${clientA.token}`, accept: 'text/event-stream', 'mcp-session-id': sidA, 'mcp-protocol-version': '2025-11-25' },
      });
      const sseB = await openSseStream({
        port: listener.port,
        method: 'GET',
        headers: { host: `127.0.0.1:${listener.port}`, authorization: `Bearer ${clientB.token}`, accept: 'text/event-stream', 'mcp-session-id': sidB, 'mcp-protocol-version': '2025-11-25' },
      });
      const callAP = rawRequest({
        port: listener.port,
        headers: {
          host: `127.0.0.1:${listener.port}`,
          authorization: `Bearer ${clientA.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sidA,
          'mcp-protocol-version': '2025-11-25',
        },
        body: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'windows_computer_use_find', arguments: { query: 'revoke-inflight' } } },
      }).catch(() => null);
      await startedTools.get('revoke-inflight').promise;

      // 4b. Full managementService http.revoke commits ledger + notifies HTTP listener
      const revA = await mgmt.invoke({
        command: 'http.revoke',
        payload: { clientId: clientA.clientId },
        actor: { principal: `local-user:${identity.identityKey}`, source: 'cli' },
      });
      assert.equal(revA.clientId, clientA.clientId);
      assert.equal(typeof revA.revokedAt, 'number');
      assert.equal(revA.failedNotifications, 0, `Unexpected notification failures: ${JSON.stringify(revA)}`);
      await Promise.race([sseA.closedPromise, delay(1500).then(() => { throw new Error('Client A SSE did not close on revoke'); })]);
      await callAP;
      assert.equal(abortedTools.has('revoke-inflight'), true, 'Client A in-flight tool call must be cancelled on revoke');

      // Client A's next HTTP request immediately returns 401
      const deniedA = await rawRequest({
        port: listener.port,
        headers: {
          host: `127.0.0.1:${listener.port}`,
          authorization: `Bearer ${clientA.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sidA,
          'mcp-protocol-version': '2025-11-25',
        },
        body: { jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} },
      });
      assert.equal(deniedA.status, 401);

      // Client B is completely undisturbed!
      assert.equal(sseB.isClosed(), false);
      const okB = await rawRequest({
        port: listener.port,
        headers: {
          host: `127.0.0.1:${listener.port}`,
          authorization: `Bearer ${clientB.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sidB,
          'mcp-protocol-version': '2025-11-25',
        },
        body: { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} },
      });
      assert.equal(okB.status, 200);

      // 4b. Lost-notification fallback: revoke Client B directly in ledger WITHOUT control-channel notify
      await store.revoke({ clientId: clientB.clientId });
      await Promise.race([
        sseB.closedPromise,
        delay(2500).then(() => { throw new Error('Client B SSE was not closed by <=1s ledger fallback'); }),
      ]);
      const deniedB = await rawRequest({
        port: listener.port,
        headers: {
          host: `127.0.0.1:${listener.port}`,
          authorization: `Bearer ${clientB.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sidB,
          'mcp-protocol-version': '2025-11-25',
        },
        body: { jsonrpc: '2.0', id: 12, method: 'tools/list', params: {} },
      });
      assert.equal(deniedB.status, 401);

      // 4c. http.stop via control channel shuts down listener and unregisters port
      const stopped = await mgmt.invoke({
        command: 'http.stop',
        payload: { instanceId: listener.instanceId },
        actor: { principal: `local-user:${identity.identityKey}`, source: 'cli' },
      });
      assert.equal(stopped.stopped, true);
      assert.equal(isBlockedRuntimeRequestUrl(listener.url, { hostPortFile: startup.paths.hostPortFile }).blocked, false);
    } finally {
      await listener.close().catch(() => {});
      await mgmt.close();
      hostPorts.close();
    }
  });

  console.log(JSON.stringify({ suite: 'm2-transport-http-legacy', passed: true, checks }, null, 2));
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
