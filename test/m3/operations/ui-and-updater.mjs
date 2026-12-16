// Offline real-loopback operations test suite for M3 D2 (C-188, C-189, CFG-049, CFG-050, contracts-m2 §8).
// Covers:
//   1. Real loopback Management UI (port 0): zh/en bilingual switching, schema-driven per-key
//      validation/save/debounced batch-set/reset, Browser/Vision/Extension/LLM/Overlay/Update
//      wizards, overlay layout preview endpoint, and strict MCP HTTP cross-token isolation.
//   2. Real temporary managed install directory + local loopback mock mirror HTTP servers:
//      3-mirror fallback (503 -> 502 -> 200), SRI/SHA-1 integrity & path-traversal rejection,
//      stage/sign-off/tamper detection/apply, explicit rollback, running occupancy lock refusal,
//      post-swap failure automatic rollback, real zero-injection CLI subprocess, and
//      update.check=false / update.auto=false / offline / dev-checkout guards.
//   3. Legacy HTTP SSE reverse sampling/createMessage (normal reply, cross-principal rejection,
//      WCU_SAMPLING_DENIED, WCU_SAMPLING_TIMEOUT, parent cancel COMPUTER_USE_CANCELLED, stale
//      handle cleanup, absent capability) and Modern HTTP multi-round sampleMessage forwarding.
//
// Safety: WCU_RUN_LIVE_DESKTOP=0, port 0, unique temp dirs, zero external network, zero desktop calls.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { createApplication } from '../../../mcp/app-runtime.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { createHostPortRegistry } from '../../../mcp/control-channel.mjs';
import { createManagementService } from '../../../mcp/management-service.mjs';
import { createLocalUiServer } from '../../../mcp/management-ui.mjs';
import { createHttpPairingStore, serveHttp } from '../../../mcp/mcp-http.mjs';
import { createModernHttpAdapter } from '../../../mcp/mcp-http-modern.mjs';
import {
  applyStandaloneUpdate,
  extractTarballTgz,
} from '../../../mcp/npm-update.mjs';
import { isBlockedRuntimeRequestUrl } from '../../../mcp/policy.mjs';
import { acquireUpdateLock } from '../../../mcp/update-guard.mjs';
import { run as runUiCommand } from '../../../mcp/cli-commands/ui.mjs';
import { run as runUpdateCommand } from '../../../mcp/cli-commands/update.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const CLI_PATH = path.join(REPO_ROOT, 'mcp', 'cli.mjs');
const scratch = await mkdtemp(path.join(os.tmpdir(), 'wcu-m3-d2-ops-'));
const checks = [];

async function check(name, fn) {
  const t0 = Date.now();
  await fn();
  checks.push({ name, passed: true, durationMs: Date.now() - t0 });
}

function runCliAsync(args, env, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI subprocess timed out: ${args.join(' ')}`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', status => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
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
    WCU_BROKER_MODE: 'off',
    ...extra,
  };
}

// Pure-JS POSIX ustar .tgz builder for real offline tarball integrity & extraction tests.
function buildTgz(files) {
  const blocks = [];
  for (const [entryName, content] of Object.entries(files)) {
    const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(entryName, 0, Math.min(100, Buffer.byteLength(entryName)), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156); // checksum placeholder spaces
    header[156] = '0'.charCodeAt(0);
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(header);
    if (body.length > 0) {
      blocks.push(body);
      const rem = body.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0)); // EOF markers
  return gzipSync(Buffer.concat(blocks));
}

async function startMockRegistryServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    handler(req, res, server.address().port);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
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
      updateOptions: { offline: true },
    });

    try {
      const apiHeaders = { 'x-wcu-request': '1', 'x-wcu-session': ui.sessionToken, 'content-type': 'application/json' };

      // Strict MCP isolation: /mcp -> 404, Authorization header -> 403 WCU_CROSS_TOKEN_REJECTED
      assert.equal((await fetch(`${ui.url}/mcp`, { method: 'POST', body: '{}' })).status, 404);
      assert.equal((await fetch(`${ui.url}/mcp/stream`, { method: 'GET' })).status, 404);
      for (const endpoint of ['/api/config', '/api/schema', '/api/wizards/llm', '/api/overlay/layout', '/api/update/status']) {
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
      assert.ok(schemaZh.count === 92, `Expected full schema + 6 llm.* keys, got ${schemaZh.count}`);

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
      for (const llmPath of ['llm.provider', 'llm.endpoint', 'llm.model', 'llm.credentialRef', 'llm.maxTokens', 'llm.timeoutMs']) {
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
        ['remote-https-with-file-cred', { provider: 'openai-compatible', endpoint: 'https://api.example.com/v1/chat/completions', model: 'm1', credentialRef: 'file:llm-key', maxTokens: 512, timeoutMs: 8000 }, 200],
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

      // Full reset restores defaults including update.check=true and update.auto=false
      const resetAll = await fetch(`${ui.url}/api/config`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({ op: 'reset' }),
      });
      assert.equal(resetAll.status, 200);
      const afterResetAll = await (await fetch(`${ui.url}/api/config`, { headers: apiHeaders })).json();
      assert.equal(afterResetAll.config.update.check, true);
      assert.equal(afterResetAll.config.update.auto, false);
      assert.equal(afterResetAll.config.overlay.progressMode, 'source');

      const updStatus = await (await fetch(`${ui.url}/api/update/status`, { headers: apiHeaders })).json();
      assert.equal(updStatus.ok, true);
      assert.equal(updStatus.policy.check, true);
      assert.equal(updStatus.policy.auto, false);
      assert.equal(updStatus.autoSchedule.autoUpdateScheduled, false);
    } finally {
      await ui.close();
      await mgmt.close();
      hostPorts.close();
    }
  });

  // =========================================================================
  // 2. Managed Updater + Real Temp Managed Dir + Loopback Mock Mirror Servers
  //    (C-189, CFG-049, CFG-050)
  // =========================================================================
  await check('managed-updater-mirror-fallback-stage-apply-lock-rollback-and-policy-guards', async () => {
    const work = path.join(scratch, 'updater');
    const dataDir = path.join(work, 'data');
    const managedDir = path.join(work, 'managed-install');
    mkdirSync(path.join(managedDir, 'mcp'), { recursive: true });
    writeFileSync(path.join(managedDir, 'package.json'), JSON.stringify({ name: '@xshu/computer-use-mcp', version: '0.1.0' }, null, 2));
    writeFileSync(path.join(managedDir, 'mcp', 'marker.txt'), 'release-0.1.0');

    // Build real .tgz for v0.2.0 with valid SRI sha512 and SHA-1 shasum
    const v2Tgz = buildTgz({
      'package/package.json': JSON.stringify({ name: '@xshu/computer-use-mcp', version: '0.2.0', repository: 'git+https://github.com/xshu-hub/computer-use-mcp.git' }, null, 2),
      'package/mcp/marker.txt': 'release-0.2.0',
    });
    const v2Sri = 'sha512-' + createHash('sha512').update(v2Tgz).digest('base64');
    const v2Shasum = createHash('sha1').update(v2Tgz).digest('hex');

    // Verify path-traversal tarball is strictly rejected before anything touches disk
    const traversalTgz = buildTgz({
      'package/../escape.txt': 'pwned',
      'package/package.json': JSON.stringify({ name: '@xshu/computer-use-mcp', version: '0.2.0', repository: 'git+https://github.com/xshu-hub/computer-use-mcp.git' }),
    });
    assert.throws(
      () => extractTarballTgz(traversalTgz, path.join(work, 'traversal-check')),
      err => err.code === 'UPDATE_INTEGRITY_FAILED',
    );

    // 3 loopback mock mirror HTTP servers:
    //   Mirror 1 -> always 503
    //   Mirror 2 -> always 502
    //   Mirror 3 -> healthy 200 serving manifest + tarball (with tamper toggle for negative check)
    let serveTamperedTarball = false;
    const mirror1 = await startMockRegistryServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'mirror1-down' }));
    });
    const mirror2 = await startMockRegistryServer((_req, res) => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'mirror2-down' }));
    });
    const mirror3 = await startMockRegistryServer((req, res, port) => {
      if (req.url === '/%40xshu%2Fcomputer-use-mcp/latest') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          name: '@xshu/computer-use-mcp',
          version: '0.2.0',
          repository: 'git+https://github.com/xshu-hub/computer-use-mcp.git',
          dist: {
            tarball: `http://127.0.0.1:${port}/@xshu/computer-use-mcp/-/computer-use-mcp-0.2.0.tgz`,
            integrity: v2Sri,
            shasum: v2Shasum,
          },
        }));
        return;
      }
      if (req.url === '/@xshu/computer-use-mcp/-/computer-use-mcp-0.2.0.tgz') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(serveTamperedTarball ? Buffer.from('corrupted-tarball-bytes') : v2Tgz);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const registries = [mirror1.url, mirror2.url, mirror3.url];
    const env = makeEnv(dataDir);
    const startup = loadStartup({ argv: [], env });

    try {
      // 2a. Status on managed install shows default CFG-049/CFG-050 policy (check=true, auto=false)
      const status0 = await runUpdateCommand({
        startup,
        flags: { status: true, 'install-dir': managedDir },
        env,
      });
      assert.equal(status0.ok, true);
      assert.equal(status0.managed, true);
      assert.equal(status0.currentVersion, '0.1.0');
      assert.equal(status0.policy.check, true);
      assert.equal(status0.policy.auto, false);
      assert.equal(status0.autoSchedule.autoUpdateScheduled, false);
      assert.equal(status0.rollback.available, false);

      // 2b. Mirror fallback across 3 loopback HTTP mirrors (503 -> 502 -> 200)
      const checked = await runUpdateCommand({
        startup,
        flags: { check: true, 'install-dir': managedDir },
        registries,
        env,
      });
      assert.equal(checked.ok, true);
      assert.equal(checked.updateAvailable, true);
      assert.equal(checked.currentVersion, '0.1.0');
      assert.equal(checked.latestVersion, '0.2.0');
      assert.equal(checked.source, mirror3.url);
      assert.equal(checked.attemptedSources.length, 3);
      assert.equal(mirror1.requests.length, 1);
      assert.equal(mirror2.requests.length, 1);
      assert.equal(mirror3.requests.length, 1);

      // 2c. Integrity mismatch rejects before staging commits
      serveTamperedTarball = true;
      await assert.rejects(
        () => runUpdateCommand({
          startup,
          flags: { stage: true, 'install-dir': managedDir },
          registries,
          env,
        }),
        err => err.code === 'UPDATE_INTEGRITY_FAILED',
      );
      serveTamperedTarball = false;
      assert.equal(JSON.parse(readFileSync(path.join(managedDir, 'package.json'), 'utf8')).version, '0.1.0');

      // 2d. Stage with SRI sign-off -> tamper staged dir -> apply detects tampering!
      const staged = await runUpdateCommand({
        startup,
        flags: { stage: true, 'install-dir': managedDir },
        registries,
        env,
      });
      assert.equal(staged.ok, true);
      assert.equal(staged.staged, true);
      assert.equal(staged.targetVersion, '0.2.0');
      assert.ok(staged.contentDigest && staged.contentDigest.length === 64);

      const statusStaged = await runUpdateCommand({ startup, flags: { status: true, 'install-dir': managedDir }, env });
      assert.equal(statusStaged.staged?.available, true);
      assert.equal(statusStaged.staged?.version, '0.2.0');

      writeFileSync(path.join(staged.stagedDir, 'mcp', 'marker.txt'), 'tampered-after-signoff');
      await assert.rejects(
        () => runUpdateCommand({
          startup,
          flags: { apply: true, 'from-staged': true, 'install-dir': managedDir },
          env,
        }),
        err => err.code === 'UPDATE_INTEGRITY_FAILED',
      );
      assert.equal(JSON.parse(readFileSync(path.join(managedDir, 'package.json'), 'utf8')).version, '0.1.0');

      // 2e. Re-stage cleanly & apply atomically -> rollback backup retained -> explicit rollback restores 0.1.0
      await runUpdateCommand({
        startup,
        flags: { stage: true, 'install-dir': managedDir },
        registries,
        env,
      });
      const applied = await runUpdateCommand({
        startup,
        flags: { apply: true, 'from-staged': true, 'install-dir': managedDir },
        env,
      });
      assert.equal(applied.ok, true);
      assert.equal(applied.installedVersion, '0.2.0');
      assert.equal(applied.rollbackAvailable, true);
      assert.equal(JSON.parse(readFileSync(path.join(managedDir, 'package.json'), 'utf8')).version, '0.2.0');
      assert.equal(readFileSync(path.join(managedDir, 'mcp', 'marker.txt'), 'utf8'), 'release-0.2.0');

      const rolled = await runUpdateCommand({
        startup,
        flags: { rollback: true, 'install-dir': managedDir },
        env,
      });
      assert.equal(rolled.ok, true);
      assert.equal(rolled.rolledBack, true);
      assert.equal(rolled.restoredVersion, '0.1.0');
      assert.equal(JSON.parse(readFileSync(path.join(managedDir, 'package.json'), 'utf8')).version, '0.1.0');
      assert.equal(readFileSync(path.join(managedDir, 'mcp', 'marker.txt'), 'utf8'), 'release-0.1.0');

      // 2f. Running occupancy lock (both exclusive update lock and probeReplaceable EBUSY) refuses update
      const heldLock = acquireUpdateLock(managedDir);
      try {
        await assert.rejects(
          () => runUpdateCommand({
            startup,
            flags: { apply: true, 'install-dir': managedDir },
            registries,
            env,
          }),
          err => err.code === 'UPDATE_LOCKED',
        );
      } finally {
        heldLock.release();
      }

      await assert.rejects(
        () => runUpdateCommand({
          startup,
          flags: { apply: true, 'install-dir': managedDir },
          registries,
          probe: async () => ({ ready: false, checked: true, code: 'EBUSY' }),
          env,
        }),
        err => err.code === 'UPDATE_LOCKED',
      );
      assert.equal(JSON.parse(readFileSync(path.join(managedDir, 'package.json'), 'utf8')).version, '0.1.0');

      // 2g. Post-swap verification failure automatically rolls back to original 0.1.0 intact
      await assert.rejects(
        () => applyStandaloneUpdate({
          installDir: managedDir,
          targetVersion: '0.2.0',
          registries,
          keepBackup: true,
          verifyLive: async () => { throw new Error('post-swap smoke check failed'); },
        }),
        /post-swap smoke check failed/,
      );
      assert.equal(JSON.parse(readFileSync(path.join(managedDir, 'package.json'), 'utf8')).version, '0.1.0');
      assert.equal(readFileSync(path.join(managedDir, 'mcp', 'marker.txt'), 'utf8'), 'release-0.1.0');

      // 2h. Real zero-injection CLI subprocess (`node mcp/cli.mjs update --apply ...` & `--rollback`)
      const subApply = await runCliAsync(
        ['update', '--apply', '--install-dir', managedDir, '--registries', registries.join(',')],
        env,
      );
      assert.equal(subApply.status, 0, subApply.stderr || subApply.stdout);
      const subApplyJson = JSON.parse(subApply.stdout);
      assert.equal(subApplyJson.ok, true);
      assert.equal(subApplyJson.installedVersion, '0.2.0');
      assert.equal(JSON.parse(readFileSync(path.join(managedDir, 'package.json'), 'utf8')).version, '0.2.0');

      const subRollback = await runCliAsync(
        ['update', '--rollback', '--install-dir', managedDir],
        env,
      );
      assert.equal(subRollback.status, 0, subRollback.stderr || subRollback.stdout);
      assert.equal(JSON.parse(subRollback.stdout).restoredVersion, '0.1.0');
      assert.equal(JSON.parse(readFileSync(path.join(managedDir, 'package.json'), 'utf8')).version, '0.1.0');

      // 2i. CFG-049 (update.check=false) & CFG-050 (update.auto=false) & offline & dev-checkout guards
      const reqCountBefore = mirror3.requests.length;

      // Default update.auto=false blocks auto-scheduling with ZERO network calls
      const autoOff = await runUpdateCommand({
        startup: { ...startup, config: { ...startup.config, update: { check: true, auto: false } } },
        flags: { auto: true, 'install-dir': managedDir },
        registries,
        env,
      });
      assert.equal(autoOff.scheduled, false);
      assert.equal(autoOff.reason, 'disabled_by_config');
      assert.equal(mirror3.requests.length, reqCountBefore);

      // update.check=false blocks scheduled check AND auto-update with ZERO network calls
      const checkOffStartup = { ...startup, config: { ...startup.config, update: { check: false, auto: true } } };
      const schedCheckOff = await runUpdateCommand({
        startup: checkOffStartup,
        flags: { check: true, scheduled: true, 'install-dir': managedDir },
        registries,
        env,
      });
      assert.equal(schedCheckOff.skipped, true);
      assert.equal(schedCheckOff.reason, 'check_disabled');

      const autoCheckOff = await runUpdateCommand({
        startup: checkOffStartup,
        flags: { auto: true, 'install-dir': managedDir },
        registries,
        env,
      });
      assert.equal(autoCheckOff.scheduled, false);
      assert.equal(autoCheckOff.reason, 'check_disabled');
      assert.equal(mirror3.requests.length, reqCountBefore);

      // Offline flag disables auto-update with ZERO network calls
      const autoEnabledStartup = { ...startup, config: { ...startup.config, update: { check: true, auto: true } } };
      const autoOffline = await runUpdateCommand({
        startup: autoEnabledStartup,
        flags: { auto: true, offline: true, 'install-dir': managedDir },
        registries,
        env,
      });
      assert.equal(autoOffline.scheduled, false);
      assert.equal(autoOffline.reason, 'offline');
      assert.equal(mirror3.requests.length, reqCountBefore);

      // Dev .git checkout disables auto-update and refuses --apply with ZERO network calls
      const devDir = path.join(work, 'dev-repo');
      mkdirSync(path.join(devDir, '.git'), { recursive: true });
      writeFileSync(path.join(devDir, 'package.json'), JSON.stringify({ name: '@xshu/computer-use-mcp', version: '0.1.0' }));
      const autoDev = await runUpdateCommand({
        startup: autoEnabledStartup,
        flags: { auto: true, 'install-dir': devDir },
        registries,
        env,
      });
      assert.equal(autoDev.scheduled, false);
      assert.equal(autoDev.reason, 'dev_checkout');
      await assert.rejects(
        () => runUpdateCommand({ startup: autoEnabledStartup, flags: { apply: true, 'install-dir': devDir }, registries, env }),
        err => err.code === 'DEV_CHECKOUT_UNSUPPORTED',
      );
      assert.equal(mirror3.requests.length, reqCountBefore);

      // Explicit update.check=true + update.auto=true on managed install schedules & applies!
      const autoOn = await runUpdateCommand({
        startup: autoEnabledStartup,
        flags: { auto: true, 'install-dir': managedDir },
        registries,
        env,
      });
      assert.equal(autoOn.ok, true);
      assert.equal(autoOn.scheduled, true);
      assert.equal(autoOn.updated, true);
      assert.equal(autoOn.installedVersion, '0.2.0');

      // Roll back via Management UI /api/update endpoint!
      const mgmt = createManagementService({ startup, env });
      const ui = await createLocalUiServer({
        managementService: mgmt,
        startup,
        env,
        updateOptions: { installDir: managedDir, registries },
      });
      try {
        const headers = { 'x-wcu-request': '1', 'x-wcu-session': ui.sessionToken, 'content-type': 'application/json' };
        const uiStatus = await (await fetch(`${ui.url}/api/update/status`, { headers })).json();
        assert.equal(uiStatus.currentVersion, '0.2.0');
        assert.equal(uiStatus.rollback.available, true);

        const uiRb = await (await fetch(`${ui.url}/api/update`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ op: 'rollback' }),
        })).json();
        assert.equal(uiRb.ok, true);
        assert.equal(uiRb.restoredVersion, '0.1.0');
      } finally {
        await ui.close();
        await mgmt.close();
      }
    } finally {
      await Promise.all([mirror1.close(), mirror2.close(), mirror3.close()]);
    }
  });

  // =========================================================================
  // 3. HTTP Reverse sampleMessage Channel (Legacy SSE + Modern SDK, §8)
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
              if (name === 'windows_computer_use_find' && typeof mode === 'string' && mode.startsWith('sample:')) {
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
        body: { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'windows_computer_use_find', arguments: { query: 'sample:absent' } } },
      });
      await noCapStream.waitFor(ev => ev.some(e => e.json?.id === 10));
      const noCapPayload = JSON.parse(noCapStream.events.find(e => e.json?.id === 10).json.result.content[0].text);
      assert.equal(noCapPayload.hasSampleMessage, false);

      // 3b. Normal sampling/createMessage SSE request -> cross-principal hijack rejected (404) -> valid client POST 202 reply!
      const okStream = await openSseStream({
        port: listener.port,
        headers: sessHeadersA,
        body: { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'windows_computer_use_find', arguments: { query: 'sample:ok' } } },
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
        body: { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'windows_computer_use_find', arguments: { query: 'sample:deny' } } },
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
        body: { jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'windows_computer_use_find', arguments: { query: 'sample:timeout' } } },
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
        body: { jsonrpc: '2.0', id: 'parent-cancel-1', method: 'tools/call', params: { name: 'windows_computer_use_find', arguments: { query: 'sample:cancel' } } },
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
          serverInfo: { name: 'computer-use-mcp', version: '0.1.0' },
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
            name: 'windows_computer_use_find',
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

  console.log(JSON.stringify({ suite: 'm3-operations-ui-and-updater', passed: true, checks }, null, 2));
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
