// Offline real-loopback tests for Modern 2026-07-28 Streamable HTTP (M2 D2, contracts-m2 §5).
// Verifies zero static third-party imports, missing-SDK diagnostics, and full real
// @modelcontextprotocol/server@2.5.0 loopback HTTP lifecycle when the optional SDK is available
// (resolved from standard node_modules or WCU_TEST_SDK_ROOT).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadStartup } from '../../../mcp/config.mjs';
import {
  createHostPortRegistry,
  resolveControlTransport,
  sendControlCommand,
} from '../../../mcp/control-channel.mjs';
import { createManagementService } from '../../../mcp/management-service.mjs';
import { isBlockedRuntimeRequestUrl } from '../../../mcp/policy.mjs';
import { createApplication } from '../../../mcp/app-runtime.mjs';
import { createStandaloneRuntime } from '../../../mcp/standalone-runtime.mjs';
import { createHttpPairingStore, serveHttp } from '../../../mcp/mcp-http.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const scratch = await mkdtemp(path.join(os.tmpdir(), 'wcu-d2-http-modern-'));
const checks = [];

async function check(name, fn) {
  const t0 = Date.now();
  const extra = await fn();
  checks.push({ name, passed: true, durationMs: Date.now() - t0, ...(extra && typeof extra === 'object' ? extra : {}) });
}

async function resolveOptionalModernSdk() {
  const entries = [];
  try { entries.push(new URL(import.meta.resolve('@modelcontextprotocol/server'))); }
  catch { /* A standalone install may use the offline cache below. */ }
  if (process.env.WCU_TEST_SDK_ROOT) {
    entries.push(pathToFileURL(path.join(process.env.WCU_TEST_SDK_ROOT, 'node_modules',
      '@modelcontextprotocol', 'server', 'dist', 'index.mjs')));
  }
  for (const entry of entries) {
    try {
      const version = JSON.parse(readFileSync(new URL('../package.json', entry), 'utf8')).version;
      if (version !== '2.5.0') continue;
      const mod = await import(entry.href);
      if (typeof mod?.createMcpHandler === 'function') return () => Promise.resolve(mod);
    } catch { /* Try the next candidate. */ }
  }
  return null;
}

function modernHeaders({ port, token, method, name = null, extra = {} }) {
  return {
    host: `127.0.0.1:${port}`,
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2026-07-28',
    'mcp-method': method,
    ...(name ? { 'mcp-name': name } : {}),
    ...extra,
  };
}

function modernParams(params = {}) {
  return {
    ...params,
    _meta: {
      ...(params._meta ?? {}),
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'modern-http-test', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    },
  };
}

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

function parseModernResponse(res, id) {
  const ct = String(res.headers['content-type'] ?? '');
  if (/application\/json/i.test(ct)) {
    return JSON.parse(res.text);
  }
  for (const block of res.text.split(/\r?\n\r?\n/)) {
    if (!block.trim() || block.startsWith(':')) continue;
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) continue;
    const parsed = JSON.parse(dataLines.join('\n'));
    if (id === undefined || parsed?.id === id) return parsed;
  }
  return null;
}

function createOfflineDomainFixture({ onRequest } = {}) {
  const closedAdapters = [];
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
    async closeScope() {},
    async diagnostics() {
      return { ok: true };
    },
    async close() {
      closedAdapters.push(transportInfo);
    },
  });
  return { createDomainAdapter, closedAdapters };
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
  // 1. Static import graph audit: zero static third-party dependencies in all D2 & default stdio modules
  await check('zero-static-external-deps-audit', async () => {
    const files = [
      'mcp/mcp-http.mjs',
      'mcp/mcp-http-legacy.mjs',
      'mcp/mcp-http-modern.mjs',
      'mcp/management-ui.mjs',
      'mcp/diagnostics.mjs',
      'mcp/cli-commands/http.mjs',
      'mcp/cli-commands/ui.mjs',
      'mcp/cli-commands/doctor.mjs',
      'mcp/server.mjs',
      'mcp/cli.mjs',
    ];
    const staticImportRe = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
    for (const rel of files) {
      const source = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      for (const match of source.matchAll(staticImportRe)) {
        const spec = match[1];
        assert.ok(
          spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'),
          `Unexpected static external import "${spec}" in ${rel}`
        );
      }
    }
  });

  // 2. Missing optional @modelcontextprotocol/server fails fast with clear diagnostic and zero leaked ports
  await check('modern-http-missing-sdk-diagnostic', async () => {
    const dir = path.join(scratch, 'missing-sdk');
    const env = makeEnv(dir);
    const startup = loadStartup({ argv: [], env });
    const hostPorts = createHostPortRegistry({ hostPortFile: startup.paths.hostPortFile });
    try {
      await assert.rejects(
        () => serveHttp({
          startup,
          host: '127.0.0.1',
          port: 0,
          protocol: 'modern',
          appFactory: async () => ({ createSession: () => { throw new Error('unused'); }, close: async () => {} }),
          hostPorts,
          env,
          loadModernSdk: async () => {
            throw Object.assign(new Error("Cannot find package '@modelcontextprotocol/server'"), { code: 'ERR_MODULE_NOT_FOUND' });
          },
        }),
        err => err.code === 'WCU_MODERN_SDK_MISSING' && /@modelcontextprotocol\/server@2\.5\.0/.test(err.message)
      );
      assert.equal(isBlockedRuntimeRequestUrl('http://127.0.0.1:49999', { hostPortFile: startup.paths.hostPortFile }).blocked, false);
    } finally {
      hostPorts.close();
    }
  });

  const loadSdk = await resolveOptionalModernSdk();
  if (!loadSdk) {
    const required = process.env.WCU_REQUIRE_MODERN_SDK === '1';
    checks.push({ name: 'modern-http-sdk-2026-07-28-suite', status: 'SKIP',
      reason: '@modelcontextprotocol/server@2.5.0 could not be resolved (set WCU_TEST_SDK_ROOT)' });
    console.log(JSON.stringify({ suite: 'm2-transport-http-modern', status: required ? 'FAIL' : 'SKIP', checks }, null, 2));
    if (required) process.exitCode = 1;
  } else {
    await check('modern-http-elicitation-binds-client-grant-and-publishes-activity', async () => {
      const env = makeEnv(path.join(scratch, 'approval'), { WCU_SETTINGS_JSON: JSON.stringify({
        computerUseEnabled: true, policy: { approvalMode: 'prompt', approvalChannel: 'elicitation' },
      }) });
      const readStartup = () => loadStartup({ argv: [], env });
      const startup = readStartup();
      const store = createHttpPairingStore({ controlRoot: startup.paths.controlRoot, env });
      const client = await store.pair({ label: 'Approval client' });
      const other = await store.pair({ label: 'Separate principal' });
      const frames = [];
      const dispatches = [];
      const fixture = createOfflineDomainFixture({ onRequest(domain, op, payload, ctx) {
        if (domain === 'activity') {
          frames.push({ op, payload, ctx });
          return { accepted: true, seq: payload.seq };
        }
        assert.equal(domain, 'desktop');
        if (op === 'stop.admit') return { stopGeneration: 0, latched: false };
        assert.equal(op, 'tool.call');
        dispatches.push(payload);
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
      } });
      const listener = await serveHttp({
        startup, env, host: '127.0.0.1', port: 0, protocol: 'modern', loadModernSdk: loadSdk,
        appFactory: async () => createApplication({ startup, identity: { identityKey: 'approval-owner' },
          createDomainAdapter: fixture.createDomainAdapter,
        }, {
          mixDiscovery: true,
          createHttpRuntime: options => createStandaloneRuntime({ ...options, startup, readStartup, env, http: true }),
        }),
      });
      try {
        const method = 'tools/call';
        const name = 'windows_computer_use_launch_app';
        const args = { target: path.join(scratch, 'synthetic-missing.exe'), arguments: '--fixture' };
        const invoke = async (id, pairing, retry = {}) => {
          const params = modernParams({ name, arguments: args, ...retry });
          params._meta['io.modelcontextprotocol/clientCapabilities'] = { elicitation: { form: {} } };
          const response = await rawRequest({ port: listener.port,
            headers: modernHeaders({ port: listener.port, token: pairing.token, method, name }),
            body: { jsonrpc: '2.0', id, method, params },
          });
          return parseModernResponse(response, id);
        };
        const offered = (await invoke(1, client)).result;
        assert.equal(offered?.resultType, 'input_required');
        assert.equal(offered.inputRequests.approval.method, 'elicitation/create');
        assert.equal(dispatches.length, 0);
        const retry = { requestState: offered.requestState, inputResponses: { approval: { action: 'accept', content: {} } } };
        assert.ok((await invoke(2, other, retry)).error);
        assert.equal(dispatches.length, 0);
        assert.equal((await invoke(3, client, retry)).result?.isError, undefined);
        assert.equal(dispatches.length, 1);
        assert.equal(dispatches[0].grants.launches.length, 1);
        assert.ok((await invoke(4, client, retry)).error);
        assert.equal(dispatches.length, 1);
        const batch = 'windows_computer_use_batch';
        for (const [id, args] of [[5, { testCase: { operation: 'list' } }], [6, { experience: { operation: 'recent' } }]]) {
          const result = parseModernResponse(await rawRequest({ port: listener.port,
            headers: modernHeaders({ port: listener.port, token: client.token, method, name: batch }),
            body: { jsonrpc: '2.0', id, method, params: modernParams({ name: batch, arguments: args }) },
          }), id).result;
          assert.equal(result?.isError, undefined, result?.content?.[0]?.text);
        }
        assert.equal(dispatches.length, 1, 'HTTP library batches stay in the frontend while both components are enabled');
      } finally { await listener.close(); }
      assert.ok(frames.some(({ op, payload, ctx }) => op === 'publish' &&
        payload.status === 'running' && ctx.principal === 'http-client:' + client.clientId));
      assert.ok(frames.some(({ payload }) => payload.status === 'done'));
    });

    // 3. Full 2026-07-28 lifecycle, no legacy session ID, 400 on Mcp-Session-Id, 405 on DELETE/GET,
    //    per-client single active appSession reuse, principal & browserSession isolation, getConfigNotices
    await check('modern-http-2026-07-28-lifecycle-and-isolation', async () => {
      const dir = path.join(scratch, 'm1');
      const env = makeEnv(dir);
      const startup = loadStartup({ argv: [], env });
      const identity = { identityKey: 'modern-test-owner' };
      const hostPorts = createHostPortRegistry({ hostPortFile: startup.paths.hostPortFile });
      const store = createHttpPairingStore({ controlRoot: startup.paths.controlRoot, env });
      const clientA = await store.pair({ label: 'Modern A' });
      const clientB = await store.pair({ label: 'Modern B' });

      const fixture = createOfflineDomainFixture();
      const createdSessions = [];
      const listener = await serveHttp({
        startup,
        host: '127.0.0.1',
        port: 0,
        protocol: 'modern',
        appFactory: async () => {
          const app = createApplication({ startup, identity, createDomainAdapter: fixture.createDomainAdapter });
          return {
            createSession(opts) {
              createdSessions.push(opts);
              return app.createSession(opts);
            },
            close: () => app.close(),
          };
        },
        hostPorts,
        loadModernSdk: loadSdk,
        env,
      });

      try {
        // Boundary & auth rejections
        assert.equal((await rawRequest({ port: listener.port, headers: modernHeaders({ port: listener.port, token: 'bad', method: 'server/discover' }), body: '{}' })).status, 401);
        assert.equal((await rawRequest({ port: listener.port, headers: modernHeaders({ port: listener.port, token: clientA.token, method: 'server/discover', extra: { host: `evil.example:${listener.port}` } }), body: '{}' })).status, 403);
        assert.equal((await rawRequest({ port: listener.port, headers: modernHeaders({ port: listener.port, token: clientA.token, method: 'server/discover', extra: { origin: 'https://evil.example' } }), body: '{}' })).status, 403);
        assert.equal((await rawRequest({ port: listener.port, headers: modernHeaders({ port: listener.port, token: clientA.token, method: 'server/discover', extra: { 'x-forwarded-for': '127.0.0.1' } }), body: '{}' })).status, 403);

        // Legacy Mcp-Session-Id header rejected with 400; DELETE & GET rejected with 405 Allow: POST
        const legacyHeaderRes = await rawRequest({
          port: listener.port,
          headers: modernHeaders({ port: listener.port, token: clientA.token, method: 'tools/list', extra: { 'mcp-session-id': 'legacy-sid' } }),
          body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: modernParams() },
        });
        assert.equal(legacyHeaderRes.status, 400);

        const delRes = await rawRequest({
          port: listener.port,
          method: 'DELETE',
          headers: { host: `127.0.0.1:${listener.port}`, authorization: `Bearer ${clientA.token}` },
        });
        assert.equal(delRes.status, 405);
        assert.equal(delRes.headers.allow, 'POST');

        const getRes = await rawRequest({
          port: listener.port,
          method: 'GET',
          headers: { host: `127.0.0.1:${listener.port}`, authorization: `Bearer ${clientA.token}`, accept: 'text/event-stream' },
        });
        assert.equal(getRes.status, 405);
        assert.equal(getRes.headers.allow, 'POST');

        // server/discover -> 2026-07-28, no Mcp-Session-Id header emitted
        const discover = await rawRequest({
          port: listener.port,
          headers: modernHeaders({ port: listener.port, token: clientA.token, method: 'server/discover' }),
          body: { jsonrpc: '2.0', id: 1, method: 'server/discover', params: modernParams() },
        });
        assert.equal(discover.status, 200, discover.text);
        assert.equal(discover.headers['mcp-session-id'], undefined, 'Modern HTTP must never emit Mcp-Session-Id');
        const discoverJson = parseModernResponse(discover, 1);
        assert.deepEqual(discoverJson.result.supportedVersions, ['2026-07-28']);

        // tools/list -> 26 tools, reuses Client A's single active appSession!
        const listRes = await rawRequest({
          port: listener.port,
          headers: modernHeaders({ port: listener.port, token: clientA.token, method: 'tools/list' }),
          body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: modernParams() },
        });
        assert.equal(listRes.status, 200, listRes.text);
        assert.equal(listRes.headers['mcp-session-id'], undefined);
        assert.equal(parseModernResponse(listRes, 2).result.tools.length, 26);

        // resources/list + resources/read
        const resList = await rawRequest({
          port: listener.port,
          headers: modernHeaders({ port: listener.port, token: clientA.token, method: 'resources/list' }),
          body: { jsonrpc: '2.0', id: 3, method: 'resources/list', params: modernParams() },
        });
        assert.equal(resList.status, 200, resList.text);
        const resources = parseModernResponse(resList, 3).result.resources;
        const wikiResources = resources.filter(r => r.uri.startsWith('computer-use-mcp://wiki/'));
        assert.equal(wikiResources.length, 6);
        const firstWikiUri = wikiResources[0].uri;

        const resRead = await rawRequest({
          port: listener.port,
          headers: modernHeaders({ port: listener.port, token: clientA.token, method: 'resources/read', name: firstWikiUri }),
          body: { jsonrpc: '2.0', id: 4, method: 'resources/read', params: modernParams({ uri: firstWikiUri }) },
        });
        assert.equal(resRead.status, 200, resRead.text);
        assert.ok(parseModernResponse(resRead, 4).result.contents[0].text.length > 50);

        // tools/call on Client A and Client B: distinct principal & connectionId, <=1 appSession per clientId
        const callA = await rawRequest({
          port: listener.port,
          headers: modernHeaders({
            port: listener.port,
            token: clientA.token,
            method: 'tools/call',
            name: 'windows_computer_use_find',
            extra: { 'x-wcu-principal': 'local-user:spoofed' },
          }),
          body: {
            jsonrpc: '2.0',
            id: 5,
            method: 'tools/call',
            params: modernParams({ name: 'windows_computer_use_find', arguments: { query: 'modern-a', browserSession: 'same-label' } }),
          },
        });
        assert.equal(callA.status, 200, callA.text);
        const dataA = JSON.parse(parseModernResponse(callA, 5).result.content[0].text);
        assert.equal(dataA.principal, `http-client:${clientA.clientId}`);
        assert.equal(dataA.browserSession, 'same-label');
        assert.equal(dataA.trustedTurn, false);

        const callB = await rawRequest({
          port: listener.port,
          headers: modernHeaders({ port: listener.port, token: clientB.token, method: 'tools/call', name: 'windows_computer_use_find' }),
          body: {
            jsonrpc: '2.0',
            id: 5,
            method: 'tools/call',
            params: modernParams({ name: 'windows_computer_use_find', arguments: { query: 'modern-b', browserSession: 'same-label' } }),
          },
        });
        assert.equal(callB.status, 200, callB.text);
        const dataB = JSON.parse(parseModernResponse(callB, 5).result.content[0].text);
        assert.equal(dataB.principal, `http-client:${clientB.clientId}`);
        assert.notEqual(dataB.connectionId, dataA.connectionId);

        // Exactly 1 appSession created for Client A (despite 5 requests!) and 1 for Client B
        assert.equal(createdSessions.filter(s => s.principal === `http-client:${clientA.clientId}`).length, 1);
        assert.equal(createdSessions.filter(s => s.principal === `http-client:${clientB.clientId}`).length, 1);
      } finally {
        await listener.close();
        hostPorts.close();
      }

      // Verify real getConfigNotices wiring over modern HTTP via offline local health()
      const noticeDir = path.join(scratch, 'm1-notices');
      const noticeEnv = makeEnv(noticeDir, {
        WCU_COMPUTER_USE_ENABLED: '0',
        WCU_ADAPTER_NOTICES: JSON.stringify(['Modern HTTP test config notice']),
      });
      const noticeStartup = loadStartup({ argv: [], env: noticeEnv });
      const noticeStore = createHttpPairingStore({ controlRoot: noticeStartup.paths.controlRoot, env: noticeEnv });
      const noticeClient = await noticeStore.pair({ label: 'Modern Notice' });
      const noticeListener = await serveHttp({
        startup: noticeStartup,
        host: '127.0.0.1',
        port: 0,
        protocol: 'modern',
        appFactory: async () => createApplication({ startup: noticeStartup, identity }),
        loadModernSdk: loadSdk,
        env: noticeEnv,
      });
      try {
        const hRes = await rawRequest({
          port: noticeListener.port,
          headers: modernHeaders({ port: noticeListener.port, token: noticeClient.token, method: 'tools/call', name: 'windows_computer_use_health' }),
          body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: modernParams({ name: 'windows_computer_use_health', arguments: {} }) },
        });
        assert.equal(hRes.status, 200, hRes.text);
        const hJson = JSON.parse(parseModernResponse(hRes, 1).result.content[0].text);
        assert.equal(hJson.ok, true);
        assert.ok(Array.isArray(hJson.configNotices) && hJson.configNotices.includes('Modern HTTP test config notice'));
      } finally {
        await noticeListener.close();
      }

      // Verify session.defaultEnabled=off initial state over modern HTTP
      const offDir = path.join(scratch, 'm1-default-off');
      const offEnv = makeEnv(offDir, {
        WCU_SETTINGS_JSON: JSON.stringify({ session: { defaultEnabled: 'off' } }),
      });
      const offStartup = loadStartup({ argv: [], env: offEnv });
      const offStore = createHttpPairingStore({ controlRoot: offStartup.paths.controlRoot, env: offEnv });
      const offClient = await offStore.pair({ label: 'Modern Default Off' });
      const offFixture = createOfflineDomainFixture();
      const offListener = await serveHttp({
        startup: offStartup,
        host: '127.0.0.1',
        port: 0,
        protocol: 'modern',
        appFactory: async () => createApplication({ startup: offStartup, identity, createDomainAdapter: offFixture.createDomainAdapter }),
        loadModernSdk: loadSdk,
        env: offEnv,
      });
      try {
        const blocked = await rawRequest({
          port: offListener.port,
          headers: modernHeaders({ port: offListener.port, token: offClient.token, method: 'tools/call', name: 'windows_computer_use_find' }),
          body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: modernParams({ name: 'windows_computer_use_find', arguments: { query: 'blocked' } }) },
        });
        assert.equal(blocked.status, 200);
        const blockedMsg = parseModernResponse(blocked, 1);
        assert.equal(blockedMsg.result.isError, true);
        assert.match(blockedMsg.result.content[0].text, /disabled|session/i);
      } finally {
        await offListener.close();
      }
    });

    // 4. Per-request stream disconnect cancels ONLY that request while preserving sibling request & appSession,
    //    plus idle expiry, real-time http.revoke, and lost-notification <=1s fallback
    await check('modern-http-stream-cancel-vs-session-expiry-and-revoke', async () => {
      const dir = path.join(scratch, 'm2');
      const env = makeEnv(dir);
      const startup = loadStartup({ argv: [], env });
      const controlTransport = await resolveControlTransport({ env, powershell: startup.powershell || undefined });
      const identity = controlTransport.identity;
      const hostPorts = createHostPortRegistry({ hostPortFile: startup.paths.hostPortFile });
      const store = createHttpPairingStore({ controlRoot: startup.paths.controlRoot, env });
      const clientA = await store.pair({ label: 'Modern Stream A' });
      const clientB = await store.pair({ label: 'Modern Fallback B' });

      const aborted = new Set();
      const started = new Map();
      const gates = new Map();
      for (const tag of ['cancel-me', 'keep-me', 'revoke-direct', 'revoke-fallback']) {
        started.set(tag, Promise.withResolvers());
        gates.set(tag, Promise.withResolvers());
      }
      const fixture = createOfflineDomainFixture({
        async onRequest(domain, op, payload, ctx) {
          const tag = payload.arguments?.query;
          if (started.has(tag)) {
            started.get(tag).resolve();
            return new Promise((resolve, reject) => {
              ctx.signal.addEventListener('abort', () => {
                aborted.add(tag);
                reject(Object.assign(new Error('COMPUTER_USE_CANCELLED: stream aborted'), { code: 'COMPUTER_USE_CANCELLED' }));
              }, { once: true });
              gates.get(tag).promise.then(
                () => resolve({ content: [{ type: 'text', text: JSON.stringify({ ok: true, tag, connectionId: ctx.connectionId }) }] }),
                reject,
              );
            });
          }
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, connectionId: ctx.connectionId }) }] };
        },
      });

      let sessionCount = 0;
      const mgmt = createManagementService({ startup, identity, controlTransport, hostPorts, env });
      const listener = await serveHttp({
        startup,
        host: '127.0.0.1',
        port: 0,
        protocol: 'modern',
        appFactory: async () => {
          const app = createApplication({ startup, identity, createDomainAdapter: fixture.createDomainAdapter });
          return {
            createSession(opts) {
              sessionCount++;
              return app.createSession(opts);
            },
            close: () => app.close(),
          };
        },
        managementService: mgmt,
        hostPorts,
        controlTransport,
        revocationPollMs: 400,
        loadModernSdk: loadSdk,
        env,
      });

      try {
        // Start two concurrent requests on Client A: abort 'cancel-me' mid-flight; 'keep-me' must finish cleanly
        const abortReq = http.request({
          host: '127.0.0.1',
          port: listener.port,
          path: '/mcp',
          method: 'POST',
          headers: modernHeaders({ port: listener.port, token: clientA.token, method: 'tools/call', name: 'windows_computer_use_find' }),
        });
        abortReq.on('error', () => {});
        abortReq.end(JSON.stringify({
          jsonrpc: '2.0',
          id: 'c1',
          method: 'tools/call',
          params: modernParams({ name: 'windows_computer_use_find', arguments: { query: 'cancel-me' } }),
        }));

        const keepP = rawRequest({
          port: listener.port,
          headers: modernHeaders({ port: listener.port, token: clientA.token, method: 'tools/call', name: 'windows_computer_use_find' }),
          body: {
            jsonrpc: '2.0',
            id: 'k1',
            method: 'tools/call',
            params: modernParams({ name: 'windows_computer_use_find', arguments: { query: 'keep-me' } }),
          },
        });

        await Promise.all([started.get('cancel-me').promise, started.get('keep-me').promise]);
        abortReq.destroy(); // Disconnect ONLY the 'cancel-me' request stream!
        const cancelDeadline = Date.now() + 2500;
        while (!aborted.has('cancel-me') && Date.now() < cancelDeadline) await delay(20);
        assert.equal(aborted.has('cancel-me'), true, 'Disconnected modern request stream must cancel its tool call');
        assert.equal(aborted.has('keep-me'), false, 'Sibling concurrent request must NOT be cancelled');

        gates.get('keep-me').resolve();
        const keepRes = await keepP;
        assert.equal(keepRes.status, 200);
        const keepData = JSON.parse(parseModernResponse(keepRes, 'k1').result.content[0].text);
        assert.equal(keepData.tag, 'keep-me');

        // Verify Client A's appSession survived and is reused (same connectionId!)
        const afterRes = await rawRequest({
          port: listener.port,
          headers: modernHeaders({ port: listener.port, token: clientA.token, method: 'tools/call', name: 'windows_computer_use_find' }),
          body: { jsonrpc: '2.0', id: 'a2', method: 'tools/call', params: modernParams({ name: 'windows_computer_use_find', arguments: { query: 'after' } }) },
        });
        assert.equal(JSON.parse(parseModernResponse(afterRes, 'a2').result.content[0].text).connectionId, keepData.connectionId);

        // Direct control-channel http.revoke on Client A aborts its active stream and reports closedSessions === 1
        const revDirectP = rawRequest({
          port: listener.port,
          headers: modernHeaders({ port: listener.port, token: clientA.token, method: 'tools/call', name: 'windows_computer_use_find' }),
          body: { jsonrpc: '2.0', id: 'rd', method: 'tools/call', params: modernParams({ name: 'windows_computer_use_find', arguments: { query: 'revoke-direct' } }) },
        }).catch(() => null);
        await started.get('revoke-direct').promise;

        const ctrlRes = await sendControlCommand({
          ...controlTransport,
          controlRoot: startup.paths.controlRoot,
          instanceId: listener.instanceId,
          action: 'http.revoke',
          params: { clientId: clientA.clientId },
          env,
        });
        assert.equal(ctrlRes.result.closedSessions, 1);
        await revDirectP;
        assert.equal(aborted.has('revoke-direct'), true);

        // Persist revocation of Client A -> next request returns 401
        await mgmt.invoke({
          command: 'http.revoke',
          payload: { clientId: clientA.clientId },
          actor: { principal: `local-user:${identity.identityKey}`, source: 'cli' },
        });
        const deniedA = await rawRequest({
          port: listener.port,
          headers: modernHeaders({ port: listener.port, token: clientA.token, method: 'tools/list' }),
          body: { jsonrpc: '2.0', id: 'd1', method: 'tools/list', params: modernParams() },
        });
        assert.equal(deniedA.status, 401);

        // Lost-notification fallback for Client B: revoke directly in ledger without control notify
        const fallbackP = rawRequest({
          port: listener.port,
          headers: modernHeaders({ port: listener.port, token: clientB.token, method: 'tools/call', name: 'windows_computer_use_find' }),
          body: { jsonrpc: '2.0', id: 'rf', method: 'tools/call', params: modernParams({ name: 'windows_computer_use_find', arguments: { query: 'revoke-fallback' } }) },
        }).catch(() => null);
        await started.get('revoke-fallback').promise;

        await store.revoke({ clientId: clientB.clientId });
        const fbDeadline = Date.now() + 2500;
        while (!aborted.has('revoke-fallback') && Date.now() < fbDeadline) await delay(30);
        assert.equal(aborted.has('revoke-fallback'), true, 'Lost-notification <=1s fallback must abort active modern stream');
        await fallbackP;

        const deniedB = await rawRequest({
          port: listener.port,
          headers: modernHeaders({ port: listener.port, token: clientB.token, method: 'tools/list' }),
          body: { jsonrpc: '2.0', id: 'd2', method: 'tools/list', params: modernParams() },
        });
        assert.equal(deniedB.status, 401);
      } finally {
        await listener.close();
        await mgmt.close();
        hostPorts.close();
      }

      // Idle expiry test on dedicated short-idle modern listener
      const idleDir = path.join(scratch, 'm2-idle');
      const idleEnv = makeEnv(idleDir);
      const idleStartup = loadStartup({ argv: [], env: idleEnv });
      const idleStore = createHttpPairingStore({ controlRoot: idleStartup.paths.controlRoot, env: idleEnv });
      const idleClient = await idleStore.pair({ label: 'Modern Idle' });
      const idleFixture = createOfflineDomainFixture();
      const idleListener = await serveHttp({
        startup: idleStartup,
        host: '127.0.0.1',
        port: 0,
        protocol: 'modern',
        appFactory: async () => createApplication({ startup: idleStartup, identity, createDomainAdapter: idleFixture.createDomainAdapter }),
        idleTimeoutMs: 180,
        loadModernSdk: loadSdk,
        env: idleEnv,
      });
      try {
        const first = await rawRequest({
          port: idleListener.port,
          headers: modernHeaders({ port: idleListener.port, token: idleClient.token, method: 'tools/call', name: 'windows_computer_use_find' }),
          body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: modernParams({ name: 'windows_computer_use_find', arguments: { query: 'first' } }) },
        });
        const firstConn = JSON.parse(parseModernResponse(first, 1).result.content[0].text).connectionId;
        await delay(300);
        assert.ok(idleFixture.closedAdapters.length >= 1, 'Idle modern appSession must close after idleTimeoutMs');
        const second = await rawRequest({
          port: idleListener.port,
          headers: modernHeaders({ port: idleListener.port, token: idleClient.token, method: 'tools/call', name: 'windows_computer_use_find' }),
          body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: modernParams({ name: 'windows_computer_use_find', arguments: { query: 'second' } }) },
        });
        const secondConn = JSON.parse(parseModernResponse(second, 2).result.content[0].text).connectionId;
        assert.notEqual(secondConn, firstConn, 'Fresh appSession must be created after idle expiry');
      } finally {
        await idleListener.close();
      }
    });

    console.log(JSON.stringify({ suite: 'm2-transport-http-modern', status: 'PASS', sdkVersion: '2.5.0', checks }, null, 2));
  }
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
