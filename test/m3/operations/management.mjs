// Offline real-loopback operations test suite for M3 D2 (C-188, contracts-m2 §8).
// Covers:
//   1. Real loopback Management UI (port 0): zh/en bilingual switching, schema-driven per-key
//      validation/save/debounced batch-set/reset, Browser/Vision/Extension/LLM/Overlay
//      wizards, overlay layout preview endpoint, and strict MCP HTTP cross-token isolation.
//   2. Legacy HTTP SSE reverse sampling/createMessage (normal reply, cross-principal rejection,
//      WCU_SAMPLING_DENIED, WCU_SAMPLING_TIMEOUT, parent cancel COMPUTER_USE_CANCELLED, stale
//      handle cleanup, absent capability) and Modern HTTP multi-round sampleMessage forwarding.
//
// Safety: WCU_RUN_LIVE_DESKTOP=0, port 0, unique temp dirs, zero external network, zero desktop calls.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import { createApplication } from '../../../mcp/app-runtime.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { createHostPortRegistry } from '../../../mcp/control-channel.mjs';
import { createManagementService } from '../../../mcp/management-service.mjs';
import { createLocalUiServer } from '../../../mcp/management-ui.mjs';
import { createHttpPairingStore, serveHttp } from '../../../mcp/mcp-http.mjs';
import { createModernHttpAdapter } from '../../../mcp/mcp-http-modern.mjs';
import { isBlockedRuntimeRequestUrl } from '../../../mcp/policy.mjs';
import { run as runUiCommand } from '../../../mcp/cli-commands/ui.mjs';

const scratch = await mkdtemp(path.join(os.tmpdir(), 'wcu-m3-d2-ops-'));
const checks = [];

async function check(name, fn) {
  const t0 = Date.now();
  await fn();
  checks.push({ name, passed: true, durationMs: Date.now() - t0 });
}

function makeEnv(dir, extra = {}) {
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
    WCU_TEST_DIRECT_ADAPTER: '1',
    ...extra,
  };
}

function rawRequest({ port, path: reqPath = '/mcp', method = 'POST', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

function openSseStream({ port, path: reqPath = '/mcp', method = 'POST', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, res => {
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
          const data = dataLines.join('\n');
          let json = null;
          if (data) {
            try { json = JSON.parse(data); } catch {}
          }
          events.push({ id, event, data, json });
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
        waitFor(predicate, timeoutMs = 5000) {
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

try {
  // =========================================================================
  // 1. Real Loopback Bilingual Schema-Driven Management UI (C-188, port 0)
  // =========================================================================
  await check('bilingual-schema-driven-wizard-ui-and-token-isolation', async () => {
    const dir = path.join(scratch, 'ui-wizard');
    const env = makeEnv(dir);
    const startup = loadStartup({ argv: [], env });
    const identity = { identityKey: 'm3-ui-owner' };
    const hostPorts = createHostPortRegistry({ hostPortFile: startup.paths.hostPortFile });
    const mgmt = createManagementService({
      startup,
      identity,
      hostPorts,
      env,
      extensionStore: {
        extensionHostState: async () => ({ installed: true, browsers: ['edge', 'chrome'] }),
        installExtensionHost: async () => ({ installed: true }),
        uninstallExtensionHost: async () => true,
      },
    });

    // Seed persisted overlay layout file with negative multi-monitor coordinates
    mkdirSync(path.dirname(startup.paths.overlayLayoutFile), { recursive: true });
    writeFileSync(startup.paths.overlayLayoutFile, JSON.stringify({ x: -320, y: 40, width: 420, height: 280, position: 'custom' }));

    // Verify cli-commands/ui.mjs validates invalid locale and starts cleanly with --locale zh
    await assert.rejects(
      () => runUiCommand({ managementService: mgmt, startup, hostPorts, flags: { port: '0', locale: 'fr' }, env, identity }),
      { code: 'INVALID_ARGUMENTS' },
    );

    const cliUi = await runUiCommand({
      managementService: mgmt,
      startup,
      hostPorts,
      flags: { port: '0', locale: 'zh', offline: true },
      env,
      identity,
    });
    try {
      assert.equal(cliUi.result.ok, true);
      assert.equal(cliUi.result.locale, 'zh');
      assert.equal(isBlockedRuntimeRequestUrl(cliUi.result.baseUrl, { hostPortFile: startup.paths.hostPortFile }).blocked, true);
    } finally {
      await cliUi.close();
    }
    assert.equal(isBlockedRuntimeRequestUrl(cliUi.result.baseUrl, { hostPortFile: startup.paths.hostPortFile }).blocked, false);

    // Pair an HTTP Bearer token to prove cross-token rejection
    const pairingStore = createHttpPairingStore({ controlRoot: startup.paths.controlRoot, env });
    const paired = await pairingStore.pair({ label: 'Cross-Token Test' });

    const previewEvents = [];
    const ui = await createLocalUiServer({
      managementService: mgmt,
      startup,
      host: '127.0.0.1',
      port: 0,
      locale: 'zh',
      hostPorts,
      identity,
      env,
      onOverlayPreview: async opts => {
        previewEvents.push(opts);
        return { ok: true, triggered: true, progress: Boolean(opts.progress) };
      },
      onVisionCheck: async () => ({ ok: true, python: '3.11.9', modelsReady: false }),
    });

    try {
      const apiHeaders = { 'x-wcu-request': '1', 'x-wcu-session': ui.sessionToken, 'content-type': 'application/json' };

      // Strict MCP isolation: /mcp -> 404, Authorization header -> 403 WCU_CROSS_TOKEN_REJECTED
      assert.equal((await fetch(`${ui.url}/mcp`, { method: 'POST', body: '{}' })).status, 404);
      assert.equal((await fetch(`${ui.url}/mcp/stream`, { method: 'GET' })).status, 404);
      for (const endpoint of ['/api/config', '/api/schema', '/api/wizards/llm', '/api/overlay/layout']) {
        const cross = await fetch(`${ui.url}${endpoint}`, {
          headers: { ...apiHeaders, authorization: `Bearer ${paired.token}` },
        });
        assert.equal(cross.status, 403, `Expected 403 on ${endpoint} with Authorization header`);
        assert.equal((await cross.json()).error, 'WCU_CROSS_TOKEN_REJECTED');
      }

      // Single-use bootstrap exchange renders localized zh SPA with zero token leak on GET /
      const landing = await fetch(ui.url);
      assert.equal(landing.status, 200);
      assert.equal(landing.headers.get('x-frame-options'), 'DENY');
      assert.equal((await landing.text()).includes(ui.sessionToken), false);

      const bootstrap = new URL(ui.launchUrl).hash.slice(1);
      const sessRes = await fetch(`${ui.url}/ui/session`, {
        method: 'POST',
        headers: { 'x-wcu-request': '1', 'x-wcu-session': bootstrap },
      });
      assert.equal(sessRes.status, 200);
      assert.equal(sessRes.headers.get('x-wcu-session'), ui.sessionToken);
      const htmlZh = await sessRes.text();
      assert.ok(htmlZh.includes('lang="zh-CN"'));
      assert.ok(htmlZh.includes('电脑操控'));

      // Replay of bootstrap token is rejected
      const replayRes = await fetch(`${ui.url}/ui/session`, {
        method: 'POST',
        headers: { 'x-wcu-request': '1', 'x-wcu-session': bootstrap },
      });
      assert.equal(replayRes.status, 403);

      // Bilingual locale switch zh -> en and bilingual schema comparison
      const loc0 = await (await fetch(`${ui.url}/api/locale`, { headers: apiHeaders })).json();
      assert.equal(loc0.locale, 'zh');
      const schemaZh = await (await fetch(`${ui.url}/api/schema?locale=zh`, { headers: apiHeaders })).json();
      assert.equal(schemaZh.ok, true);
      assert.ok(schemaZh.count === 75, `Expected full schema + 4 llm.* keys, got ${schemaZh.count}`);

      const locSwitched = await (await fetch(`${ui.url}/api/locale`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({ locale: 'en' }),
      })).json();
      assert.equal(locSwitched.ok, true);
      assert.equal(locSwitched.locale, 'en');

      const schemaEn = await (await fetch(`${ui.url}/api/schema?locale=en`, { headers: apiHeaders })).json();
      assert.equal(schemaEn.count, schemaZh.count);
      const zhProgMode = schemaZh.fields.find(f => f.path === 'overlay.progressMode');
      const enProgMode = schemaEn.fields.find(f => f.path === 'overlay.progressMode');
      assert.deepEqual(enProgMode.values, ['source', 'summary']);
      assert.notEqual(zhProgMode.label, enProgMode.label, 'Schema labels must localize between zh and en');
      for (const llmPath of ['llm.provider', 'llm.endpoint', 'llm.model', 'llm.credentialRef']) {
        assert.ok(schemaEn.fields.some(f => f.path === llmPath), `Schema must expose ${llmPath}`);
      }

      // Per-key validation (positive & negative cases including overlay.progressMode and llm.* §8 rules)
      const valOk = await fetch(`${ui.url}/api/config`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({ op: 'validate-field', path: 'overlay.progressMode', value: 'summary' }),
      });
      assert.equal(valOk.status, 200);

      const valBadMode = await fetch(`${ui.url}/api/config`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({ op: 'validate-field', path: 'overlay.progressMode', value: 'unsupported-mode' }),
      });
      assert.equal(valBadMode.status, 400);

      const valBadOpacity = await fetch(`${ui.url}/api/config`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({ op: 'validate-field', path: 'overlay.progressOpacity', value: 150 }),
      });
      assert.equal(valBadOpacity.status, 400);

      const valShortcutConflict = await fetch(`${ui.url}/api/config`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          op: 'validate-field',
          path: 'overlay.progressLockShortcut',
          value: 'Ctrl+Alt+K',
          draft: { 'control.stopShortcut': 'Ctrl+Alt+K' },
        }),
      });
      assert.equal(valShortcutConflict.status, 400);

      // LLM §8 rules via validate-field & /api/wizards/llm
      for (const [label, llm, expectStatus] of [
        ['loopback-http-empty-cred', { provider: 'openai-compatible', endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: 'local-qwen', credentialRef: '' }, 200],
        ['loopback-ipv6-empty-cred', { provider: 'openai-compatible', endpoint: 'http://[::1]:8080/v1/chat/completions', model: 'local-qwen', credentialRef: '' }, 200],
        ['remote-http-rejected', { provider: 'openai-compatible', endpoint: 'http://api.example.com/v1/chat/completions', model: 'm1', credentialRef: 'file:llm-key' }, 400],
        ['query-string-rejected', { provider: 'openai-compatible', endpoint: 'https://api.example.com/v1/chat?key=1', model: 'm1', credentialRef: 'file:llm-key' }, 400],
        ['userinfo-rejected', { provider: 'openai-compatible', endpoint: 'https://user:pass@api.example.com/v1/chat', model: 'm1', credentialRef: 'file:llm-key' }, 400],
        ['remote-https-missing-cred', { provider: 'openai-compatible', endpoint: 'https://api.example.com/v1/chat/completions', model: 'm1', credentialRef: '' }, 400],
        ['remote-https-with-file-cred', { provider: 'openai-compatible', endpoint: 'https://api.example.com/v1/chat/completions', model: 'm1', credentialRef: 'file:llm-key' }, 200],
      ]) {
        const res = await fetch(`${ui.url}/api/wizards/llm`, {
          method: 'POST',
          headers: apiHeaders,
          body: JSON.stringify({ op: 'validate', llm }),
        });
        assert.equal(res.status, expectStatus, `LLM validation case "${label}" failed`);
      }

      // Debounced batch-set: atomic rejection on invalid entry (zero partial writes)
      const badBatch = await fetch(`${ui.url}/api/config`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          op: 'batch-set',
          entries: [
            { path: 'overlay.progressMode', value: 'summary' },
            { path: 'overlay.progressOpacity', value: 999 },
          ],
        }),
      });
      assert.equal(badBatch.status, 400);
      const afterBadBatch = await (await fetch(`${ui.url}/api/config`, { headers: apiHeaders })).json();
      assert.equal(afterBadBatch.config.overlay.progressMode, 'source', 'Failed batch-set must not apply partial mutations');

      // Valid batch-set persists multiple keys across Overlay, Browser, Vision
      const goodBatch = await fetch(`${ui.url}/api/config`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          op: 'batch-set',
          entries: [
            { path: 'overlay.progressMode', value: 'summary' },
            { path: 'overlay.progressX', value: -120 },
            { path: 'overlay.progressY', value: 64 },
            { path: 'browser.app', value: 'edge' },
            { path: 'vision.enabled', value: true },
          ],
        }),
      });
      assert.equal(goodBatch.status, 200);
      const batchJson = await goodBatch.json();
      assert.equal(batchJson.ok, true);
      assert.equal(batchJson.config.overlay.progressMode, 'summary');
      assert.equal(batchJson.config.overlay.progressX, -120);
      assert.equal(batchJson.config.browser.app, 'edge');
      assert.equal(batchJson.config.vision.enabled, true);

      // Single-key reset restores ONLY overlay.progressMode while keeping overlay.progressX
      const resetOne = await fetch(`${ui.url}/api/config`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({ op: 'reset', path: 'overlay.progressMode' }),
      });
      assert.equal(resetOne.status, 200);
      const afterResetOne = await (await fetch(`${ui.url}/api/config`, { headers: apiHeaders })).json();
      assert.equal(afterResetOne.config.overlay.progressMode, 'source');
      assert.equal(afterResetOne.config.overlay.progressX, -120);

      // All wizard endpoints & overlay layout preview endpoint
      assert.equal((await fetch(ui.url + '/api/wizards/unknown', { headers: apiHeaders })).status, 404);
      const brWiz = await (await fetch(`${ui.url}/api/wizards/browser`, { headers: apiHeaders })).json();
      assert.equal(brWiz.ok, true);
      assert.equal(brWiz.browser.app, 'edge');

      const extWiz = await (await fetch(`${ui.url}/api/wizards/extension`, { headers: apiHeaders })).json();
      assert.equal(extWiz.ok, true);
      assert.equal(extWiz.status.installed, true);

      const visWiz = await (await fetch(`${ui.url}/api/wizards/vision?check=1`, { headers: apiHeaders })).json();
      assert.equal(visWiz.ok, true);
      assert.equal(visWiz.check.python, '3.11.9');

      const llmWiz = await (await fetch(`${ui.url}/api/wizards/llm`, { headers: apiHeaders })).json();
      assert.equal(llmWiz.ok, true);
      assert.equal(llmWiz.llm.provider, 'off');

      const layoutGet = await (await fetch(`${ui.url}/api/overlay/layout`, { headers: apiHeaders })).json();
      assert.equal(layoutGet.ok, true);
      assert.equal(layoutGet.overlay.progressX, -120);
      assert.equal(layoutGet.persistedLayout.x, -320);

      const layoutPost = await fetch(`${ui.url}/api/overlay/layout`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          progressMode: 'summary',
          progressPosition: 'custom',
          progressX: -240,
          progressY: 96,
          persist: true,
          triggerOverlay: true,
        }),
      });
      assert.equal(layoutPost.status, 200);
      const layoutPostJson = await layoutPost.json();
      assert.equal(layoutPostJson.persisted, true);
      assert.equal(layoutPostJson.previewTriggered, true);
      assert.equal(layoutPostJson.overlay.progressMode, 'summary');
      assert.equal(layoutPostJson.overlay.progressX, -240);
      assert.equal(previewEvents.length, 1);

      // Full reset restores defaults without retired settings.
      const resetAll = await fetch(`${ui.url}/api/config`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({ op: 'reset' }),
      });
      assert.equal(resetAll.status, 200);
      const afterResetAll = await (await fetch(`${ui.url}/api/config`, { headers: apiHeaders })).json();
      assert.equal(Object.hasOwn(afterResetAll.config, 'update'), false);
      assert.equal(afterResetAll.config.overlay.progressMode, 'source');

      for (const endpoint of ['/api/update', '/api/update/status', '/api/update-ready']) {
        const removed = await fetch(ui.url + endpoint, { headers: apiHeaders });
        assert.equal(removed.status, 404, endpoint);
      }
    } finally {
      await ui.close();
      await mgmt.close();
      hostPorts.close();
    }
  });

  // =========================================================================
  // 2. HTTP Reverse sampleMessage Channel (Legacy SSE + Modern SDK, §8)
  // =========================================================================
  await check('legacy-http-sse-reverse-sampling-reply-deny-timeout-cancel-and-modern-forwarding', async () => {
    const dir = path.join(scratch, 'http-sampling');
    const env = makeEnv(dir);
    const startup = loadStartup({ argv: [], env });
    const identity = { identityKey: 'm3-sampling-owner' };
    const store = createHttpPairingStore({ controlRoot: startup.paths.controlRoot, env });
    const clientA = await store.pair({ label: 'Sampling Client A' });
    const clientB = await store.pair({ label: 'Sampling Client B' });

    let capturedStaleSampleMessage = null;
    const scenarioResults = new Map();

    // Wrap real createApplication sessions so tools/call exercises context.sampleMessage
    // across the genuine Legacy HTTP SSE transport and POST response handler.
    const appFactory = async () => {
      const baseApp = createApplication({ startup, identity });
      return {
        createSession(opts) {
          const baseSession = baseApp.createSession(opts);
          const wrappedExecutor = {
            ...baseSession.executor,
            async callTool(context, name, args) {
              const mode = args?.query;
              if (name === 'find' && typeof mode === 'string' && mode.startsWith('sample:')) {
                if (mode === 'sample:absent') {
                  return { content: [{ type: 'text', text: JSON.stringify({ hasSampleMessage: typeof context.sampleMessage === 'function' }) }] };
                }
                assert.equal(typeof context.sampleMessage, 'function', 'Expected sampleMessage when client negotiated sampling');
                capturedStaleSampleMessage = context.sampleMessage;
                try {
                  const res = await context.sampleMessage({
                    systemPrompt: 'Summarize desktop progress in one line.',
                    messages: [{ role: 'user', content: { type: 'text', text: `Scenario ${mode}` } }],
                    maxTokens: 128,
                    signal: context.signal,
                    ...(mode === 'sample:timeout' ? { timeoutMs: 120 } : {}),
                  });
                  scenarioResults.set(mode, { ok: true, res });
                  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, sampled: res }) }] };
                } catch (error) {
                  scenarioResults.set(mode, { ok: false, code: error.code, message: error.message });
                  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, code: error.code, message: error.message }) }] };
                }
              }
              return baseSession.executor.callTool(context, name, args);
            },
          };
          return { ...baseSession, executor: wrappedExecutor };
        },
        close: () => baseApp.close(),
      };
    };

    const listener = await serveHttp({
      startup,
      host: '127.0.0.1',
      port: 0,
      protocol: 'legacy',
      appFactory,
      env,
    });

    try {
      const baseHeadersA = {
        host: `127.0.0.1:${listener.port}`,
        authorization: `Bearer ${clientA.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      const baseHeadersB = {
        host: `127.0.0.1:${listener.port}`,
        authorization: `Bearer ${clientB.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };

      // Session A WITH sampling capability
      const initA = await rawRequest({
        port: listener.port,
        headers: baseHeadersA,
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: { sampling: {} }, clientInfo: { name: 'sampling-a', version: '1' } },
        },
      });
      assert.equal(initA.status, 200);
      const sidA = initA.headers['mcp-session-id'];
      const sessHeadersA = { ...baseHeadersA, 'mcp-session-id': sidA, 'mcp-protocol-version': '2025-11-25' };

      // Session B WITHOUT sampling capability
      const initB = await rawRequest({
        port: listener.port,
        headers: baseHeadersB,
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'no-sampling-b', version: '1' } },
        },
      });
      assert.equal(initB.status, 200);
      const sidB = initB.headers['mcp-session-id'];
      const sessHeadersB = { ...baseHeadersB, 'mcp-session-id': sidB, 'mcp-protocol-version': '2025-11-25' };

      // 3a. Client without sampling capability gets NO sampleMessage on context
      const noCapStream = await openSseStream({
        port: listener.port,
        headers: sessHeadersB,
        body: { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'find', arguments: { query: 'sample:absent' } } },
      });
      await noCapStream.waitFor(ev => ev.some(e => e.json?.id === 10));
      const noCapPayload = JSON.parse(noCapStream.events.find(e => e.json?.id === 10).json.result.content[0].text);
      assert.equal(noCapPayload.hasSampleMessage, false);

      // 3b. Normal sampling/createMessage SSE request -> cross-principal hijack rejected (404) -> valid client POST 202 reply!
      const okStream = await openSseStream({
        port: listener.port,
        headers: sessHeadersA,
        body: { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'find', arguments: { query: 'sample:ok' } } },
      });
      await okStream.waitFor(ev => ev.some(e => e.json?.method === 'sampling/createMessage'));
      const samplingReq = okStream.events.find(e => e.json?.method === 'sampling/createMessage').json;
      assert.ok(typeof samplingReq.id === 'string' && samplingReq.id.startsWith('wcu-http-sampling-'));
      assert.equal(samplingReq.params.maxTokens, 128);
      assert.equal(samplingReq.params.systemPrompt, 'Summarize desktop progress in one line.');

      // Cross-principal attempt with Client B Bearer on Client A's session MUST return 404
      const hijack = await rawRequest({
        port: listener.port,
        headers: { ...baseHeadersB, 'mcp-session-id': sidA, 'mcp-protocol-version': '2025-11-25' },
        body: { jsonrpc: '2.0', id: samplingReq.id, result: { role: 'assistant', content: { type: 'text', text: 'hijacked' } } },
      });
      assert.equal(hijack.status, 404);

      // Legitimate Client A response POST -> 202 -> tool finishes with sampled text
      const replyOk = await rawRequest({
        port: listener.port,
        headers: sessHeadersA,
        body: {
          jsonrpc: '2.0',
          id: samplingReq.id,
          result: { role: 'assistant', content: { type: 'text', text: 'Clicked Save button.' }, model: 'mock-sampling-v1' },
        },
      });
      assert.equal(replyOk.status, 202);
      await okStream.waitFor(ev => ev.some(e => e.json?.id === 20));
      const toolOk = JSON.parse(okStream.events.find(e => e.json?.id === 20).json.result.content[0].text);
      assert.equal(toolOk.ok, true);
      assert.deepEqual(toolOk.sampled, {
        role: 'assistant',
        content: { type: 'text', text: 'Clicked Save button.' },
        model: 'mock-sampling-v1',
      });

      // Stale sampleMessage handle called after parent request finished immediately rejects with COMPUTER_USE_CANCELLED
      await assert.rejects(
        () => capturedStaleSampleMessage({
          messages: [{ role: 'user', content: { type: 'text', text: 'after end' } }],
          maxTokens: 32,
          signal: new AbortController().signal,
        }),
        { code: 'COMPUTER_USE_CANCELLED' },
      );

      // 3c. Client denial -> mapped to WCU_SAMPLING_DENIED
      const denyStream = await openSseStream({
        port: listener.port,
        headers: sessHeadersA,
        body: { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'find', arguments: { query: 'sample:deny' } } },
      });
      await denyStream.waitFor(ev => ev.some(e => e.json?.method === 'sampling/createMessage'));
      const denyReq = denyStream.events.find(e => e.json?.method === 'sampling/createMessage').json;
      const denyPost = await rawRequest({
        port: listener.port,
        headers: sessHeadersA,
        body: { jsonrpc: '2.0', id: denyReq.id, error: { code: -1, message: 'User rejected sampling' } },
      });
      assert.equal(denyPost.status, 202);
      await denyStream.waitFor(ev => ev.some(e => e.json?.id === 21));
      assert.equal(scenarioResults.get('sample:deny')?.code, 'WCU_SAMPLING_DENIED');

      // 3d. Timeout -> mapped to WCU_SAMPLING_TIMEOUT + server emits notifications/cancelled
      const toStream = await openSseStream({
        port: listener.port,
        headers: sessHeadersA,
        body: { jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'find', arguments: { query: 'sample:timeout' } } },
      });
      await toStream.waitFor(ev => ev.some(e => e.json?.id === 22));
      const toReq = toStream.events.find(e => e.json?.method === 'sampling/createMessage').json;
      assert.ok(
        toStream.events.some(e => e.json?.method === 'notifications/cancelled' && e.json?.params?.requestId === toReq.id),
        'Timeout must emit notifications/cancelled for the pending sampling request',
      );
      assert.equal(scenarioResults.get('sample:timeout')?.code, 'WCU_SAMPLING_TIMEOUT');

      // 3e. Parent request cancelled -> immediately cancels pending sampling with COMPUTER_USE_CANCELLED
      const cancelStream = await openSseStream({
        port: listener.port,
        headers: sessHeadersA,
        body: { jsonrpc: '2.0', id: 'parent-cancel-1', method: 'tools/call', params: { name: 'find', arguments: { query: 'sample:cancel' } } },
      });
      await cancelStream.waitFor(ev => ev.some(e => e.json?.method === 'sampling/createMessage'));
      const cancelSampReq = cancelStream.events.find(e => e.json?.method === 'sampling/createMessage').json;
      const cancelNotif = await rawRequest({
        port: listener.port,
        headers: sessHeadersA,
        body: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'parent-cancel-1', reason: 'user-stop' } },
      });
      assert.equal(cancelNotif.status, 202);
      await cancelStream.closedPromise;
      assert.equal(scenarioResults.get('sample:cancel')?.code, 'COMPUTER_USE_CANCELLED');
      assert.ok(
        cancelStream.events.some(e => e.json?.method === 'notifications/cancelled' && e.json?.params?.requestId === cancelSampReq.id),
        'Parent cancellation must emit notifications/cancelled for pending sampling request',
      );
    } finally {
      await listener.close();
    }

    // 3f. Modern HTTP adapter multi-round sampleMessage forwarding (offline mock SDK, zero third-party deps)
    let seenModernSampling = [];
    let modernStaleHandle = null;
    const mockModernSdk = {
      Server: class MockServer {
        constructor() { this.handlers = new Map(); }
        setRequestHandler(method, fn) { this.handlers.set(method, fn); }
      },
      ProtocolError: class MockProtocolError extends Error {
        constructor(code, message) { super(message); this.code = code; }
      },
      inputRequired: { elicit: p => p },
      createMcpHandler(factory) {
        const srv = factory();
        return {
          notify: { toolsChanged() {} },
          async fetch(webReq) {
            const payload = JSON.parse(await webReq.text());
            const caps = payload.params?._meta?.['io.modelcontextprotocol/clientCapabilities'] ?? {};
            const ac = new AbortController();
            const handler = srv.handlers.get(payload.method);
            const result = await handler(payload, {
              mcpReq: {
                id: payload.id,
                signal: ac.signal,
                _meta: payload.params?._meta,
                envelope: { 'io.modelcontextprotocol/clientCapabilities': caps },
                notify: async () => {},
                createMessage: async (params, { signal }) => {
                  seenModernSampling.push({ params, aborted: signal.aborted });
                  const promptText = params.messages?.[0]?.content?.text ?? '';
                  if (promptText === 'deny-me') {
                    throw new Error('User declined modern sampling');
                  }
                  if (promptText === 'timeout-me') {
                    return new Promise((_resolve, reject) => {
                      signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
                    });
                  }
                  return { role: 'assistant', content: { type: 'text', text: 'Modern SDK sampled text' }, model: 'modern-v2' };
                },
              },
            });
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
          async close() {},
        };
      },
    };

    const modernAdapter = await createModernHttpAdapter({
      createSession() {
        return {
          serverInfo: { name: 'cu-mcp', version: '0.1.0' },
          getInstructions: () => '',
          onCatalogChanged: () => () => {},
          useRuntime() {},
          createContext: opts => ({ ...opts }),
          executor: {
            listTools: () => [],
            listResources: () => ({ resources: [] }),
            readResource: async () => ({ contents: [] }),
            async callTool(ctx, _name, args) {
              if (args.checkAbsent) {
                return { content: [{ type: 'text', text: JSON.stringify({ hasSample: typeof ctx.sampleMessage === 'function' }) }] };
              }
              modernStaleHandle = ctx.sampleMessage;
              try {
                const sampled = await ctx.sampleMessage({
                  systemPrompt: 'Modern summary',
                  messages: [{ role: 'user', content: { type: 'text', text: args.prompt ?? 'hello modern' } }],
                  maxTokens: 64,
                  signal: ctx.signal,
                  ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
                });
                return { content: [{ type: 'text', text: JSON.stringify({ ok: true, sampled }) }] };
              } catch (error) {
                return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, code: error.code, message: error.message }) }] };
              }
            },
          },
          async close() {},
        };
      },
    }, { load: async () => mockModernSdk });

    try {
      const invokeModern = async (id, caps, args = {}) => {
        const body = JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: 'find',
            arguments: args,
            _meta: { 'io.modelcontextprotocol/clientCapabilities': caps },
          },
        });
        const chunks = [];
        const req = Object.assign(Readable.from([Buffer.from(body)]), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          rawHeaders: ['content-type', 'application/json'],
        });
        let statusCode = 0;
        let ended = false;
        const res = {
          get writableEnded() { return ended; },
          destroyed: false,
          writeHead(s) { statusCode = s; },
          write(c) { chunks.push(Buffer.from(c)); return true; },
          end(c) { if (c) chunks.push(Buffer.from(c)); ended = true; },
          once() { return this; },
          off() { return this; },
        };
        await modernAdapter.handleRequest(req, res, {
          clientId: 'modern-client',
          principal: 'http-client:modern-client',
          url: new URL('http://127.0.0.1:1/mcp'),
        });
        return { status: statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
      };

      // Without sampling capability -> sampleMessage is NOT injected
      const noCapModern = await invokeModern(1, {}, { checkAbsent: true });
      assert.equal(noCapModern.status, 200);
      assert.equal(JSON.parse(noCapModern.json.result.content[0].text).hasSample, false);

      // With sampling capability -> forwarded to SDK multi-round handle & cleaned up after request ends
      const okModern = await invokeModern(2, { sampling: {} }, {});
      assert.equal(okModern.status, 200);
      const parsedModern = JSON.parse(okModern.json.result.content[0].text);
      assert.equal(parsedModern.sampled.content.text, 'Modern SDK sampled text');
      assert.equal(seenModernSampling.length, 1);

      // Modern HTTP denial -> WCU_SAMPLING_DENIED
      const denyModern = await invokeModern(3, { sampling: {} }, { prompt: 'deny-me' });
      assert.equal(JSON.parse(denyModern.json.result.content[0].text).code, 'WCU_SAMPLING_DENIED');

      // Modern HTTP timeout -> WCU_SAMPLING_TIMEOUT
      const toModern = await invokeModern(4, { sampling: {} }, { prompt: 'timeout-me', timeoutMs: 80 });
      assert.equal(JSON.parse(toModern.json.result.content[0].text).code, 'WCU_SAMPLING_TIMEOUT');

      await assert.rejects(
        () => modernStaleHandle({
          messages: [{ role: 'user', content: { type: 'text', text: 'late call' } }],
          maxTokens: 16,
          signal: new AbortController().signal,
        }),
        { code: 'COMPUTER_USE_CANCELLED' },
      );
    } finally {
      await modernAdapter.close();
    }
  });

  console.log(JSON.stringify({ suite: 'm3-operations-management', passed: true, checks }, null, 2));
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
