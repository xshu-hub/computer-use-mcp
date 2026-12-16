// Offline protocol doubles and Broker test harness for M2 browser domain tests.
// Uses unique temp dirs, loopback port 0, unique named pipes, and zero real
// desktop / mouse / keyboard / foreground / clipboard / real registry access.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { createDomain } from '../../../mcp/browser-broker-domain.mjs';
import { handshakeMac } from '../../../mcp/browser-extension.mjs';
import { EXTENSION_IDS } from '../../../mcp/browser-extension-install.mjs';
import { normalizeConfig, nestedToFlatSettings } from '../../../mcp/settings.mjs';

// Valid 1x1 transparent PNG (67 bytes) for screenshot assertions & validateDomainToolResult.
export const MINIMAL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

export function makeScope(connectionId, browserSession = null, principal = 'local-user:test-identity') {
  return { principal, connectionId, browserSession };
}

export function makeCtx(scope, overrides = {}) {
  const budgetMs = overrides.budgetMs ?? 15000;
  const now = performance.now();
  return {
    principal: scope.principal,
    connectionId: scope.connectionId,
    browserSession: scope.browserSession ?? null,
    requestId: overrides.requestId ?? randomUUID(),
    turnId: overrides.turnId ?? null,
    trustedTurn: overrides.trustedTurn === true,
    configRevision: overrides.configRevision ?? 1,
    stopGeneration: overrides.stopGeneration ?? 0,
    deadlineMs: Date.now() + budgetMs,
    deadlineMonoMs: now + budgetMs,
    signal: overrides.signal ?? new AbortController().signal,
    ...overrides,
  };
}

// Create a mock StopBus matching BrokerServices.stopBus contract.
export function createMockStopBus() {
  let seq = 1;
  let stopGeneration = 0;
  let latched = false;
  let cooldownUntilMs = 0;
  const listeners = new Set();
  const snap = () => ({ seq, stopGeneration, latched, cooldownUntilMs });
  return {
    snapshot: snap,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async admit() { return snap(); },
    async check(expected) {
      if (latched || (expected !== undefined && expected !== stopGeneration)) {
        throw new Error('COMPUTER_USE_STOPPED_BY_USER: stopped in test');
      }
      return snap();
    },
    trip() {
      seq++;
      stopGeneration++;
      latched = true;
      cooldownUntilMs = Date.now() + 30000;
      const current = snap();
      for (const fn of listeners) fn(current);
      return current;
    },
    resume() {
      seq++;
      latched = false;
      cooldownUntilMs = 0;
      const current = snap();
      for (const fn of listeners) fn(current);
      return current;
    },
  };
}

// Create a mock desktop service tracking lock ordering & tryAcquire contention.
export function createMockDesktopService({ busy = false } = {}) {
  let isBusy = busy;
  let activeLeases = 0;
  const events = [];
  return {
    events,
    setBusy(value) { isBusy = Boolean(value); },
    get activeLeases() { return activeLeases; },
    async runTransaction(options, run) {
      events.push({ op: 'runTransaction:enter', mode: options.mode, target: options.target });
      activeLeases++;
      const lease = {
        ticket: `dt-${randomBytes(6).toString('hex')}`,
        writeGeneration: 1,
        signal: options.ctx?.signal ?? new AbortController().signal,
        async dispatch() { return {}; },
      };
      try {
        return await run(lease);
      } finally {
        activeLeases--;
        events.push({ op: 'runTransaction:exit', mode: options.mode });
      }
    },
    async tryAcquire(options) {
      events.push({ op: 'tryAcquire', mode: options.mode, busy: isBusy });
      if (isBusy) return null;
      activeLeases++;
      let released = false;
      return {
        ticket: `dt-${randomBytes(6).toString('hex')}`,
        writeGeneration: 1,
        signal: options.ctx?.signal ?? new AbortController().signal,
        async release() {
          if (released) return;
          released = true;
          activeLeases--;
          events.push({ op: 'tryAcquire:release' });
        },
      };
    },
    async runBrowserConsent(ctx, { pid, app, trigger }) {
      events.push({ op: 'runBrowserConsent', pid, app });
      return trigger(() => {}, ctx.signal);
    },
    async queryBusy() {
      return { busy: isBusy || activeLeases > 0, queued: 0, writeGeneration: 1 };
    },
  };
}

// Create a Broker-like DomainAdapter wrapper around createDomain(services, options).
export async function createTestBrowserDomain({
  config = {},
  env = {},
  paths,
  workMode = 'quiet',
  desktop = createMockDesktopService(),
  stopBus = createMockStopBus(),
  armEscHook,
  options = {},
} = {}) {
  let revision = 1;
  const makeSnapshot = (rawCfg, nextEnv = env, nextWorkMode = workMode) => {
    const normalized = normalizeConfig(rawCfg);
    const settings = nestedToFlatSettings(normalized);
    return {
      config: normalized,
      settings,
      workMode: nextWorkMode,
      env: { ...nextEnv },
      revision,
    };
  };
  let current = makeSnapshot(config);
  const configListeners = new Set();
  const emitted = [];

  const services = {
    identity: { platform: process.platform, identityKey: 'test-identity-0123456789abcdef' },
    paths,
    config: {
      current: () => current,
      revision: () => current.revision,
      subscribe(fn) {
        configListeners.add(fn);
        return () => configListeners.delete(fn);
      },
    },
    stopBus,
    desktop,
    emit(scope, event) { emitted.push({ scope, event }); },
    now: () => performance.now(),
  };

  const handler = await createDomain(services, {
    disableAutoExtensionPipe: true,
    armEscHook,
    ...options,
  });

  const adapter = {
    async request(domain, op, payload, ctx) {
      if (domain !== 'browser') throw new Error(`Unexpected domain ${domain}`);
      const prepared = await handler.prepare(op, payload, ctx);
      let result;
      let err;
      try {
        result = await prepared.invoke();
      } catch (e) { err = e; }
      try { await prepared.release(); } catch (e) { err ??= e; }
      if (err) throw err;
      return result;
    },
    closeScope: (scope, reason) => handler.closeScope(scope, reason),
    async applyConfig(nextCfg, nextEnv = env, nextWorkMode = workMode) {
      revision++;
      const next = makeSnapshot(nextCfg, nextEnv, nextWorkMode);
      const res = await handler.applyConfig(next);
      current = next;
      for (const fn of configListeners) fn(current);
      return res;
    },
    snapshot: () => handler.snapshot(),
    close: () => handler.close(),
  };

  return { handler, adapter, services, stopBus, desktop, emitted };
}

// Protocol double for an MV3 browser extension connecting over the REAL named pipe
// with the new B-5 wcu-browser-v1 HMAC handshake.
export function connectMockMv3Extension({
  pipe,
  secret,
  profile = `profile-${randomBytes(4).toString('hex')}`,
  product = 'Chrome/134.0.0.0',
  version = '0.1.3',
  extensionId = EXTENSION_IDS[0],
  initialTabs = [],
  onCommand,
} = {}) {
  const tabs = new Map();
  for (const t of initialTabs) {
    tabs.set(t.targetId, {
      targetId: t.targetId,
      type: 'page',
      title: t.title ?? 'Mock Page',
      url: t.url ?? 'https://example.test/',
      attached: false,
      canAccessOpener: false,
      browserContextId: 'default',
      documentVersion: t.documentVersion ?? 0,
      mainFrameId: t.mainFrameId ?? `frame-${t.targetId}`,
      axNodes: t.axNodes ?? null,
    });
  }
  const sessions = new Map(); // sessionId -> targetId
  const detached = [];
  const workflowCalls = [];
  const libraryRequests = new Map();
  let nextSession = 0;
  let recording = null;
  let ready = false;
  let serverNonce = null;
  let clientNonce = null;
  let lines = '';

  const connected = Promise.withResolvers();
  const socket = net.connect(pipe);
  socket.setEncoding('utf8');

  const sendLine = obj => {
    if (!socket.destroyed) socket.write(JSON.stringify(obj) + '\n');
  };
  const emit = (method, params, sessionId) => {
    sendLine(sessionId ? { method, params, sessionId } : { method, params });
  };

  async function handleRpc(msg) {
    const { id, method, params = {}, sessionId } = msg;
    const reply = result => sendLine({ id, result });
    const replyErr = message => sendLine({ id, error: { code: -32000, message } });

    try {
      if (typeof onCommand === 'function') {
        const custom = await onCommand({ method, params, sessionId, tabs, sessions, emit });
        if (custom !== undefined) return reply(custom);
      }

      if (!sessionId) {
        switch (method) {
          case 'Browser.getVersion':
            return reply({ protocolVersion: '1.3', product, revision: '', userAgent: product, jsVersion: '', workspaceCreateMarker: 1 });
          case 'Browser.setDownloadBehavior':
            return reply({});
          case 'Target.setDiscoverTargets':
            return reply({});
          case 'Target.getTargets':
            return reply({ targetInfos: [...tabs.values()].map(({ mainFrameId, axNodes, ...info }) => ({ ...info })) });
          case 'Target.attachToTarget': {
            const tab = tabs.get(params.targetId);
            if (!tab) return replyErr('No target with given id found');
            const sid = `ext-sess-${++nextSession}`;
            sessions.set(sid, tab.targetId);
            tab.attached = true;
            return reply({ sessionId: sid });
          }
          case 'Target.detachFromTarget': {
            const targetId = sessions.get(params.sessionId) ?? null;
            sessions.delete(params.sessionId);
            if (targetId && tabs.has(targetId)) tabs.get(targetId).attached = false;
            detached.push({ sessionId: params.sessionId, targetId });
            emit('Target.detachedFromTarget', { sessionId: params.sessionId, reason: 'requested' });
            return reply({});
          }
          case 'Target.createTarget': {
            const targetId = `target-created-${randomBytes(4).toString('hex')}`;
            tabs.set(targetId, {
              targetId,
              type: 'page',
              title: 'New Tab',
              url: params.url || 'about:blank',
              attached: false,
              canAccessOpener: false,
              browserContextId: 'default',
              documentVersion: 0,
              mainFrameId: `frame-${targetId}`,
              axNodes: null,
            });
            return reply({ targetId });
          }
          case 'Target.closeTarget': {
            tabs.delete(params.targetId);
            emit('Target.targetDestroyed', { targetId: params.targetId });
            return reply({ success: true });
          }
          case 'WCU.findInLibrary': {
            if (params.requestId) {
              const entry = libraryRequests.get(params.requestId);
              if (!entry) return reply({ status: 'expired' });
              libraryRequests.delete(params.requestId);
              return reply({ status: 'ready', requestId: params.requestId, results: entry.results });
            }
            const requestId = randomUUID();
            libraryRequests.set(requestId, {
              source: params.source,
              query: params.query,
              results: [{ title: `Match for ${params.query}`, url: `https://example.test/${encodeURIComponent(params.query)}` }],
            });
            return reply({ status: 'pending', requestId });
          }
          case 'WCU.recordStart': {
            const tab = tabs.get(params.targetId);
            if (!tab) return replyErr('No target with given id found');
            if (recording) return replyErr('WORKFLOW_RECORDING_ALREADY_ACTIVE');
            const parsed = new URL(tab.url);
            recording = { targetId: params.targetId, recordingId: params.recordingId, origin: parsed.origin };
            return reply({
              recording: true,
              recordingId: params.recordingId,
              origin: parsed.origin,
              urlTemplate: `${parsed.origin}${parsed.pathname}`,
              queryOrHashRedacted: false,
              pathRedacted: false,
              unsafeUrl: false,
              deadline: Date.now() + 60000,
            });
          }
          case 'WCU.recordStop': {
            const prev = recording;
            recording = null;
            return reply({ stopped: Boolean(prev), recordingId: prev?.recordingId ?? params.recordingId, reason: 'requested' });
          }
          default:
            return replyErr(`${method} is not available through the browser connector extension`);
        }
      }

      const targetId = sessions.get(sessionId);
      const tab = targetId ? tabs.get(targetId) : null;
      if (!tab) return replyErr('Session with given id not found');

      switch (method) {
        case 'Page.enable':
        case 'DOM.enable':
        case 'Network.enable':
        case 'Network.disable':
        case 'WCU.indicator':
        case 'Page.setInterceptFileChooserDialog':
          return reply({});
        case 'Page.getFrameTree':
          return reply({ frameTree: { frame: { id: tab.mainFrameId, loaderId: `loader-${tab.documentVersion}`, url: tab.url }, childFrames: [] } });
        case 'Page.getLayoutMetrics':
          return reply({ cssLayoutViewport: { clientWidth: 1024, clientHeight: 768, pageX: 0, pageY: 0 }, cssVisualViewport: { clientWidth: 1024, clientHeight: 768, pageX: 0, pageY: 0 } });
        case 'Page.captureScreenshot':
          return reply({ data: MINIMAL_PNG_BASE64 });
        case 'Page.navigate': {
          tab.url = params.url;
          tab.documentVersion++;
          emit('Page.frameNavigated', { frame: { id: tab.mainFrameId, loaderId: `loader-${tab.documentVersion}`, url: tab.url } }, sessionId);
          emit('Page.loadEventFired', {}, sessionId);
          return reply({ frameId: tab.mainFrameId, loaderId: `loader-${tab.documentVersion}` });
        }
        case 'WCU.expression':
          if (params.operation === 'dpr') return reply({ result: { value: 1 } });
          if (params.operation === 'viewport') return reply({ result: { value: { width: 1024, height: 768 } } });
          if (params.operation === 'location' || params.operation === 'href') return reply({ result: { value: tab.url } });
          if (params.operation === 'title') return reply({ result: { value: tab.title } });
          if (params.operation === 'scroll') return reply({ result: { value: { x: 0, y: 0, width: 1024, height: 768 } } });
          return reply({ result: { value: true } });
        case 'Accessibility.getFullAXTree':
          return reply({
            nodes: tab.axNodes ?? [
              { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, name: { type: 'string', value: tab.title }, childIds: ['2'] },
              { nodeId: '2', parentId: '1', backendDOMNodeId: 101, role: { type: 'role', value: 'button' }, name: { type: 'string', value: `Action on ${tab.title}` } },
            ],
          });
        case 'WCU.workflowTabState':
          workflowCalls.push({ method, params, targetId });
          return reply({ url: tab.url, origin: new URL(tab.url).origin, documentVersion: tab.documentVersion });
        case 'WCU.workflowResolveSelector':
          workflowCalls.push({ method, params, targetId });
          return reply({ status: 'found', backendNodeId: 777, documentVersion: tab.documentVersion });
        case 'WCU.workflowInspectInput':
          workflowCalls.push({ method, params, targetId });
          return reply({ sensitive: false, documentVersion: tab.documentVersion });
        case 'WCU.workflowInspectClick':
          workflowCalls.push({ method, params, targetId });
          return reply({ risky: true, reason: 'submit_button', documentVersion: tab.documentVersion });
        case 'WCU.workflowClick':
        case 'WCU.workflowKeypress':
          workflowCalls.push({ method, params, targetId });
          if (params.expectedDocVersion !== tab.documentVersion) {
            return reply({ ok: false, reason: 'document_changed', documentVersion: tab.documentVersion });
          }
          if (params.allowRisky !== true) {
            return reply({ ok: false, reason: 'unapproved_risky_click', documentVersion: tab.documentVersion });
          }
          return reply({ ok: true, documentVersion: tab.documentVersion });
        case 'WCU.workflowSetValue':
          workflowCalls.push({ method, params, targetId });
          if (params.expectedDocVersion !== tab.documentVersion) {
            return reply({ ok: false, reason: 'document_changed', documentVersion: tab.documentVersion });
          }
          return reply({ ok: true, documentVersion: tab.documentVersion });
        case 'WCU.workflowNavigate':
          workflowCalls.push({ method, params, targetId });
          if (params.expectedDocVersion !== tab.documentVersion) {
            return reply({ ok: false, reason: 'document_changed', documentVersion: tab.documentVersion });
          }
          tab.url = params.url;
          tab.documentVersion++;
          return reply({ ok: true, loaderId: `loader-${tab.documentVersion}`, documentVersion: tab.documentVersion });
        default:
          return replyErr(`${method} is not available through the browser connector extension`);
      }
    } catch (error) {
      return replyErr(error?.message ?? String(error));
    }
  }

  socket.on('data', chunk => {
    lines += chunk;
    for (let at = lines.indexOf('\n'); at >= 0; at = lines.indexOf('\n')) {
      const line = lines.slice(0, at);
      lines = lines.slice(at + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (!ready && msg.type === 'challenge') {
        serverNonce = msg.nonce;
        clientNonce = randomBytes(32).toString('hex');
        sendLine({
          type: 'hello',
          nonce: clientNonce,
          mac: handshakeMac(secret, 'host', serverNonce, clientNonce),
          extension: {
            id: extensionId,
            version,
            tabPolicy: 2,
            librarySearch: 1,
            workflowRecording: 1,
            workflowReplay: 1,
            product,
            profile,
          },
          hostPid: process.pid,
        });
      } else if (!ready && msg.type === 'welcome') {
        ready = true;
        connected.resolve();
      } else if (ready && msg.id !== undefined) {
        void handleRpc(msg);
      }
    }
  });
  socket.on('error', err => connected.reject(err));

  return {
    connected: connected.promise,
    tabs,
    sessions,
    detached,
    workflowCalls,
    emit,
    emitRecordingEvent(event) {
      if (!recording) return;
      emit('WCU.recordingEvent', { recordingId: recording.recordingId, targetId: recording.targetId, event });
    },
    navigateTab(targetId, nextUrl) {
      const tab = tabs.get(targetId);
      if (!tab) return;
      tab.url = nextUrl;
      tab.documentVersion++;
      emit('Target.targetInfoChanged', {
        targetInfo: { ...tab, mainFrameId: undefined, axNodes: undefined },
      });
    },
    close() { socket.destroy(); },
  };
}

// Minimal RFC 6455 loopback WebSocket CDP server on 127.0.0.1:0 for personal/dedicated CDP protocol doubles.
function encodeWsText(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function attachWsDecoder(socket, onText) {
  let buf = Buffer.alloc(0);
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = Boolean(buf[1] & 0x80);
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2); offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2)); offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      const data = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
      buf = buf.subarray(offset + maskLen + len);
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      if (opcode === 8) { socket.end(); return; }
      if (opcode === 9) { socket.write(Buffer.from([0x8a, 0])); continue; }
      if (opcode === 1) onText(data.toString('utf8'));
    }
  });
}

export async function createMockCdpServer({
  headless = true,
  product = 'Chrome/134.0.0.0',
  initialTabs = [],
  onCommand,
} = {}) {
  const tabs = new Map();
  for (const t of initialTabs) {
    tabs.set(t.targetId, {
      targetId: t.targetId,
      type: 'page',
      title: t.title ?? 'CDP Page',
      url: t.url ?? 'https://cdp.example.test/',
      attached: false,
      canAccessOpener: false,
      browserContextId: t.browserContextId ?? 'default',
      mainFrameId: t.mainFrameId ?? `frame-${t.targetId}`,
      loaderId: t.loaderId ?? 'loader-0',
    });
  }
  const sockets = new Set();
  const sessions = new Map();
  const detached = [];
  const commands = [];
  let nextSession = 0;
  let nextContext = 0;
  let connectionCount = 0;

  const broadcast = (method, params, sessionId) => {
    const frame = encodeWsText(JSON.stringify(sessionId ? { method, params, sessionId } : { method, params }));
    for (const sock of sockets) {
      if (!sock.destroyed) sock.write(frame);
    }
  };

  const server = http.createServer((_req, res) => {
    res.writeHead(404).end();
  });

  server.on('upgrade', (req, socket) => {
    connectionCount++;
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));

    const sendObj = obj => {
      if (!socket.destroyed) socket.write(encodeWsText(JSON.stringify(obj)));
    };

    attachWsDecoder(socket, async raw => {
      const msg = JSON.parse(raw);
      const { id, method, params = {}, sessionId } = msg;
      commands.push({ method, params, sessionId });
      const reply = result => sendObj({ id, result });
      const replyErr = message => sendObj({ id, error: { code: -32000, message } });
      try {
        if (typeof onCommand === 'function') {
          const custom = await onCommand({ method, params, sessionId, tabs, sessions, broadcast });
          if (custom !== undefined) return reply(custom);
        }
        if (!sessionId) {
          switch (method) {
            case 'Browser.getVersion':
              return reply({
                protocolVersion: '1.3',
                product,
                revision: '',
                userAgent: headless ? `HeadlessChrome/134.0.0.0` : `Chrome/134.0.0.0`,
                jsVersion: '',
              });
            case 'SystemInfo.getProcessInfo':
              return reply({ processInfo: [{ type: 'browser', id: process.pid }] });
            case 'Browser.setDownloadBehavior':
            case 'Target.setDiscoverTargets':
              return reply({});
            case 'Target.createBrowserContext':
              return reply({ browserContextId: `ctx-${++nextContext}` });
            case 'Target.disposeBrowserContext':
              return reply({});
            case 'Target.getTargets':
              return reply({ targetInfos: [...tabs.values()].map(({ mainFrameId, loaderId, ...info }) => ({ ...info })) });
            case 'Target.attachToTarget': {
              const tab = tabs.get(params.targetId);
              if (!tab) return replyErr('No target with given id found');
              const sid = `cdp-sess-${++nextSession}`;
              sessions.set(sid, tab.targetId);
              return reply({ sessionId: sid });
            }
            case 'Target.detachFromTarget': {
              const targetId = sessions.get(params.sessionId) ?? null;
              sessions.delete(params.sessionId);
              detached.push({ sessionId: params.sessionId, targetId });
              sendObj({ method: 'Target.detachedFromTarget', params: { sessionId: params.sessionId, reason: 'requested' } });
              return reply({});
            }
            case 'Target.createTarget': {
              const targetId = `cdp-target-${randomBytes(4).toString('hex')}`;
              tabs.set(targetId, {
                targetId,
                type: 'page',
                title: 'New CDP Tab',
                url: params.url || 'about:blank',
                attached: false,
                canAccessOpener: false,
                browserContextId: params.browserContextId ?? 'default',
                mainFrameId: `frame-${targetId}`,
                loaderId: 'loader-0',
              });
              return reply({ targetId });
            }
            case 'Target.activateTarget':
              return reply({});
            case 'Target.closeTarget': {
              tabs.delete(params.targetId);
              broadcast('Target.targetDestroyed', { targetId: params.targetId });
              return reply({ success: true });
            }
            case 'Browser.close':
              reply({});
              for (const s of sockets) s.destroy();
              return;
            default:
              return reply({});
          }
        }
        const targetId = sessions.get(sessionId);
        const tab = targetId ? tabs.get(targetId) : null;
        if (!tab) return replyErr('Session not found');
        switch (method) {
          case 'Page.enable':
          case 'DOM.enable':
          case 'Runtime.enable':
          case 'Network.enable':
          case 'Network.disable':
          case 'Page.setInterceptFileChooserDialog':
          case 'Page.addScriptToEvaluateOnNewDocument':
          case 'Runtime.addBinding':
          case 'Runtime.removeBinding':
          case 'Runtime.releaseObject':
          case 'Runtime.releaseObjectGroup':
          case 'DOM.scrollIntoViewIfNeeded':
          case 'DOM.focus':
          case 'Input.dispatchMouseEvent':
          case 'Input.dispatchKeyEvent':
          case 'Input.insertText':
            return reply({});
          case 'Page.createIsolatedWorld':
            return reply({ executionContextId: 42 });
          case 'Page.getFrameTree':
            return reply({ frameTree: { frame: { id: tab.mainFrameId, loaderId: tab.loaderId, url: tab.url }, childFrames: [] } });
          case 'Page.getLayoutMetrics':
            return reply({ cssLayoutViewport: { clientWidth: 1024, clientHeight: 768, pageX: 0, pageY: 0 }, cssVisualViewport: { clientWidth: 1024, clientHeight: 768, pageX: 0, pageY: 0 } });
          case 'Page.captureScreenshot':
            return reply({ data: MINIMAL_PNG_BASE64 });
          case 'Page.navigate': {
            tab.url = params.url;
            tab.loaderId = `loader-${randomBytes(3).toString('hex')}`;
            broadcast('Page.frameNavigated', { frame: { id: tab.mainFrameId, loaderId: tab.loaderId, url: tab.url } }, sessionId);
            broadcast('Page.loadEventFired', {}, sessionId);
            return reply({ frameId: tab.mainFrameId, loaderId: tab.loaderId });
          }
          case 'Accessibility.getFullAXTree':
            return reply({
              nodes: [
                { nodeId: '1', role: { type: 'role', value: 'RootWebArea' }, name: { type: 'string', value: tab.title }, childIds: ['2'] },
                { nodeId: '2', parentId: '1', backendDOMNodeId: 201, role: { type: 'role', value: 'button' }, name: { type: 'string', value: `CDP Button ${tab.title}` } },
              ],
            });
          case 'DOM.describeNode':
            return reply({ node: { nodeType: 1, nodeName: 'BUTTON', localName: 'button', backendNodeId: params.backendNodeId ?? 201, frameId: tab.mainFrameId, attributes: ['type', 'text'] } });
          case 'DOM.requestNode':
            return reply({ nodeId: 11 });
          case 'DOM.resolveNode':
            return reply({ object: { type: 'object', objectId: `obj-${params.backendNodeId ?? 201}` } });
          case 'DOM.getContentQuads':
            return reply({ quads: [[10, 10, 110, 10, 110, 50, 10, 50]] });
          case 'DOM.getNodeForLocation':
            return reply({ backendNodeId: 201, frameId: tab.mainFrameId });
          case 'Runtime.evaluate':
            if (params.expression === 'location.href') return reply({ result: { value: tab.url } });
            if (params.expression === 'document.title') return reply({ result: { value: tab.title } });
            if (params.expression === 'devicePixelRatio') return reply({ result: { value: 1 } });
            if (String(params.expression).includes('innerWidth')) return reply({ result: { value: { width: 1024, height: 768 } } });
            if (String(params.expression).includes('querySelectorAll')) {
              return reply({ result: { value: { found: true, count: 1, ambiguous: false, tagName: 'input', inputType: 'text', textHint: 'Search' } } });
            }
            if (String(params.expression).includes('document.querySelector(')) {
              return reply({ result: { objectId: 'obj-201' } });
            }
            return reply({ result: { value: true } });
          case 'Runtime.callFunctionOn':
            if (String(params.functionDeclaration).includes('live_sensitive_field')) {
              return reply({ result: { value: { sensitive: false } } });
            }
            if (String(params.functionDeclaration).includes('unverified_click_target')) {
              return reply({ result: { value: { risky: false } } });
            }
            return reply({ result: { value: true } });
          default:
            return reply({});
        }
      } catch (error) {
        return replyErr(error?.message ?? String(error));
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const wsPath = `/devtools/browser/${randomUUID()}`;
  const wsUrl = `ws://127.0.0.1:${port}${wsPath}`;

  return {
    port,
    wsPath,
    wsUrl,
    tabs,
    sessions,
    detached,
    commands,
    get connectionCount() { return connectionCount; },
    broadcast,
    dropConnections() {
      for (const s of [...sockets]) s.destroy();
    },
    emitDownload(targetId, { guid, suggestedFilename, url, finalPath }) {
      const tab = tabs.get(targetId);
      if (!tab) return;
      broadcast('Browser.downloadWillBegin', { frameId: tab.mainFrameId, guid, suggestedFilename, url });
      broadcast('Browser.downloadProgress', { guid, state: 'completed', receivedBytes: 128, filePath: finalPath });
    },
    navigateWithinDocument(targetId, nextUrl) {
      const tab = tabs.get(targetId);
      if (!tab) return;
      tab.url = nextUrl;
      for (const [sid, tid] of sessions) {
        if (tid === targetId) {
          broadcast('Page.navigatedWithinDocument', { frameId: tab.mainFrameId, url: nextUrl }, sid);
        }
      }
    },
    async close() {
      for (const s of [...sockets]) s.destroy();
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
