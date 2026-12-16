// Offline RFC 6455 WebDriver BiDi protocol server fixture (port 0, zero external deps).
// Supports both in-process usage (with barrier/telemetry hooks) and standalone child-process
// execution emulating `firefox -headless --remote-debugging-port 0 -profile <dir>`.
import { createHash, randomUUID } from 'node:crypto';
import { viewportBase64 } from '../../png-fixture.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function createWsClient(socket, onMessage, onClose) {
  let buffer = Buffer.alloc(0);
  let closed = false;
  const closeNow = () => {
    if (closed) return;
    closed = true;
    try { socket.end(); } catch {}
    onClose();
  };
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const opcode = b0 & 0x0f;
      const masked = Boolean(b1 & 0x80);
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + length) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : null;
      const raw = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + length));
      buffer = buffer.subarray(offset + maskLen + length);
      if (mask) {
        for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i & 3];
      }
      if (opcode === 0x8) {
        try { socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
        closeNow();
        return;
      }
      if (opcode === 0x9) {
        try { socket.write(encodeWsFrame(0xA, raw)); } catch {}
        continue;
      }
      if (opcode === 0x1) {
        onMessage(raw.toString('utf8'));
      }
    }
  });
  socket.on('close', closeNow);
  socket.on('error', closeNow);
  return {
    get closed() { return closed; },
    send(obj) {
      if (closed || socket.destroyed) return;
      try { socket.write(encodeWsFrame(0x1, JSON.stringify(obj))); } catch {}
    },
    close() {
      if (closed) return;
      try { socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
      closeNow();
    },
  };
}

function toRemoteValue(value) {
  if (value === null) return { type: 'null' };
  if (value === undefined) return { type: 'undefined' };
  if (typeof value === 'object' && value.sharedId && Object.keys(value).length === 1) {
    return { type: 'node', sharedId: value.sharedId };
  }
  if (Array.isArray(value)) return { type: 'array', value: value.map(toRemoteValue) };
  if (typeof value === 'object') {
    return { type: 'object', value: Object.entries(value).map(([k, v]) => [k, toRemoteValue(v)]) };
  }
  return { type: typeof value, value };
}

function fromLocalValue(arg) {
  if (!arg || typeof arg !== 'object') return undefined;
  if (arg.type === 'null') return null;
  if (arg.type === 'array') return (arg.value ?? []).map(fromLocalValue);
  if (arg.type === 'object') return Object.fromEntries((arg.value ?? []).map(([k, v]) => [k, fromLocalValue(v)]));
  return arg.value;
}

export class FakeBidiServer {
  constructor(options = {}) {
    this.browserName = options.browserName ?? 'firefox';
    this.browserVersion = options.browserVersion ?? '158.0';
    this.supportsGetUserContexts = options.supportsGetUserContexts ?? true;
    this.supportsCreateUserContext = options.supportsCreateUserContext ?? true;
    this.supportsRemoveUserContext = options.supportsRemoveUserContext ?? true;
    this.rejectConcurrentCommands = options.rejectConcurrentCommands ?? false;
    this.pageOpDelayMs = options.pageOpDelayMs ?? 0;
    this.performDelayMs = options.performDelayMs ?? 0;
    this.releaseDelayMs = options.releaseDelayMs ?? 0;
    this.profileDir = options.profileDir ?? null;
    this.onBrowserClose = options.onBrowserClose ?? null;

    this.clients = new Set();
    this.activeSession = null; // { id, client }
    this.userContexts = new Set(['default']);
    this.storageByUserContext = new Map([['default', new Map()]]);
    this.contexts = new Map();
    this.nextContextSeq = 0;
    this.nextUserContextSeq = 0;

    for (const tab of options.initialTabs ?? []) {
      const ctxId = tab.context || `ext-ctx-${++this.nextContextSeq}`;
      const uc = tab.userContext || 'default';
      this.userContexts.add(uc);
      if (!this.storageByUserContext.has(uc)) this.storageByUserContext.set(uc, new Map());
      this.contexts.set(ctxId, {
        context: ctxId,
        userContext: uc,
        url: tab.url ?? 'about:blank',
        title: tab.title ?? 'External Tab',
        fieldValue: tab.fieldValue ?? '',
        clicks: 0,
        keys: [],
      });
    }

    // Telemetry & synchronization hooks
    this.calls = [];
    this.sessionNewCount = 0;
    this.sessionEndCount = 0;
    this.browserCloseCount = 0;
    this.rejectedSessionNewCount = 0;
    this.inFlightCommands = 0;
    this.inFlightPageOps = 0;
    this.peakConcurrentPageOps = 0;
    this.inFlightByContext = new Map();
    this.maxInFlightByContext = new Map();
    this.pageOpTimeline = [];
    this.activeInputOps = 0;
    this.peakConcurrentInputOps = 0;
    this.inputTimeline = [];
    this.failNextPerformForContext = new Set();
    this.barrier = null;
    this.heldContexts = new Map(); // context -> { entered: PromiseWithResolvers, release: PromiseWithResolvers }

    this.server = http.createServer((_req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain' });
      res.end('WebSocket upgrade required');
    });
    this.server.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      if (!key) { socket.destroy(); return; }
      const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const client = createWsClient(
        socket,
        raw => { void this.handleMessage(client, raw); },
        () => {
          this.clients.delete(client);
          if (this.activeSession?.client === client) {
            this.activeSession = null;
          }
        },
      );
      this.clients.add(client);
    });
  }

  async listen() {
    await new Promise(resolve => this.server.listen(0, '127.0.0.1', resolve));
    const { port } = this.server.address();
    this.port = port;
    this.endpoint = `ws://127.0.0.1:${port}/session`;
    return this.endpoint;
  }

  async close() {
    for (const hold of this.heldContexts.values()) hold.release.resolve();
    this.heldContexts.clear();
    if (this.barrier) {
      this.barrier.gate.resolve();
      this.barrier = null;
    }
    for (const client of [...this.clients]) client.close();
    this.clients.clear();
    this.activeSession = null;
    await new Promise(resolve => this.server.close(() => resolve()));
  }

  setBarrier({ count = 2, filter = () => true, timeoutMs = 5000 } = {}) {
    const gate = Promise.withResolvers();
    const entered = [];
    const timer = setTimeout(() => {
      gate.reject(new Error(`Sync barrier timed out with ${entered.length}/${count} participants`));
    }, timeoutMs);
    timer.unref?.();
    this.barrier = { count, filter, gate, entered, timer };
    return {
      entered,
      promise: gate.promise,
      clear: () => {
        clearTimeout(timer);
        if (this.barrier?.gate === gate) this.barrier = null;
      },
    };
  }

  holdContext(context) {
    const entry = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    this.heldContexts.set(context, entry);
    return {
      entered: entry.entered.promise,
      release: () => {
        this.heldContexts.delete(context);
        entry.release.resolve();
      },
    };
  }

  emitEvent(method, params) {
    const client = this.activeSession?.client;
    if (!client || client.closed) return;
    client.send({ type: 'event', method, params });
  }

  storageFor(userContext) {
    let map = this.storageByUserContext.get(userContext);
    if (!map) {
      map = new Map();
      this.storageByUserContext.set(userContext, map);
    }
    if (this.profileDir) {
      const file = path.join(this.profileDir, `mock-storage-${userContext}.json`);
      if (existsSync(file)) {
        try {
          const parsed = JSON.parse(readFileSync(file, 'utf8'));
          for (const [k, v] of Object.entries(parsed)) map.set(k, v);
        } catch {}
      }
    }
    return map;
  }

  persistStorage(userContext) {
    if (!this.profileDir) return;
    try {
      mkdirSync(this.profileDir, { recursive: true });
      const file = path.join(this.profileDir, `mock-storage-${userContext}.json`);
      writeFileSync(file, JSON.stringify(Object.fromEntries(this.storageFor(userContext))), 'utf8');
    } catch {}
  }

  async handleMessage(client, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const { id, method, params = {} } = msg;
    this.calls.push({ id, method, params, atMs: performance.now() });

    const replySuccess = result => client.send({ type: 'success', id, result });
    const replyError = (error, message) => client.send({ type: 'error', id, error, message });

    if (method === 'session.new') {
      if (this.activeSession) {
        this.rejectedSessionNewCount++;
        return replyError('session not created', 'Maximum number of active sessions');
      }
      this.sessionNewCount++;
      const sessionId = randomUUID();
      this.activeSession = { id: sessionId, client };
      return replySuccess({
        sessionId,
        capabilities: {
          browserName: this.browserName,
          browserVersion: this.browserVersion,
          platformName: process.platform,
        },
      });
    }

    if (method === 'session.end') {
      if (this.activeSession?.client === client) {
        this.sessionEndCount++;
        this.activeSession = null;
      }
      return replySuccess({});
    }

    if (method === 'browser.close') {
      this.browserCloseCount++;
      if (this.activeSession?.client === client) this.activeSession = null;
      replySuccess({});
      this.onBrowserClose?.();
      return;
    }

    if (this.rejectConcurrentCommands && this.inFlightCommands > 0) {
      return replyError('unsupported operation', 'concurrent BiDi commands are unsupported on this legacy endpoint');
    }

    this.inFlightCommands++;
    try {
      const result = await this.dispatch(method, params, id);
      replySuccess(result);
    } catch (error) {
      replyError(error.bidiError || 'unknown error', error.message || String(error));
    } finally {
      this.inFlightCommands--;
    }
  }

  bidiFail(bidiError, message) {
    const err = new Error(message);
    err.bidiError = bidiError;
    throw err;
  }

  async dispatch(method, params, id) {
    if (method === 'session.subscribe' || method === 'network.addIntercept' ||
        method === 'network.continueRequest' || method === 'network.failRequest') {
      return {};
    }

    if (method === 'browser.getUserContexts') {
      if (!this.supportsGetUserContexts) {
        this.bidiFail('unknown command', 'browser.getUserContexts is not supported');
      }
      return { userContexts: [...this.userContexts].map(userContext => ({ userContext })) };
    }

    if (method === 'browser.createUserContext') {
      if (!this.supportsCreateUserContext) {
        this.bidiFail('unknown command', 'browser.createUserContext is not supported');
      }
      const userContext = `uc-${++this.nextUserContextSeq}`;
      this.userContexts.add(userContext);
      this.storageByUserContext.set(userContext, new Map());
      return { userContext };
    }

    if (method === 'browser.removeUserContext') {
      if (!this.supportsRemoveUserContext) {
        this.bidiFail('unknown command', 'browser.removeUserContext is not supported');
      }
      const uc = params.userContext;
      if (!uc || uc === 'default' || !this.userContexts.has(uc)) {
        this.bidiFail('no such user context', `unknown userContext ${uc}`);
      }
      this.userContexts.delete(uc);
      this.storageByUserContext.delete(uc);
      for (const [ctxId, ctx] of [...this.contexts]) {
        if (ctx.userContext === uc) {
          this.contexts.delete(ctxId);
          this.emitEvent('browsingContext.contextDestroyed', { context: ctxId, url: ctx.url, userContext: uc });
        }
      }
      return {};
    }

    if (method === 'browsingContext.getTree') {
      if (this.rejectConcurrentCommands) await delay(25);
      if (params.root) {
        const ctx = this.contexts.get(params.root);
        if (!ctx) this.bidiFail('no such frame', `unknown context ${params.root}`);
        return { contexts: [{ context: ctx.context, url: ctx.url, userContext: ctx.userContext, children: [] }] };
      }
      return {
        contexts: [...this.contexts.values()].map(ctx => ({
          context: ctx.context,
          url: ctx.url,
          userContext: ctx.userContext,
          children: [],
        })),
      };
    }

    if (method === 'browsingContext.create') {
      const uc = params.userContext ?? 'default';
      if (params.userContext && !this.userContexts.has(uc)) {
        this.bidiFail('no such user context', `unknown userContext ${uc}`);
      }
      const ctxId = `ctx-${++this.nextContextSeq}`;
      const record = {
        context: ctxId,
        userContext: uc,
        url: 'about:blank',
        title: '',
        fieldValue: '',
        clicks: 0,
        keys: [],
      };
      this.contexts.set(ctxId, record);
      this.emitEvent('browsingContext.contextCreated', { context: ctxId, url: 'about:blank', userContext: uc, parent: null });
      return { context: ctxId, userContext: uc };
    }

    if (method === 'browsingContext.close') {
      const ctx = this.contexts.get(params.context);
      if (!ctx) this.bidiFail('no such frame', `unknown context ${params.context}`);
      this.contexts.delete(params.context);
      this.emitEvent('browsingContext.contextDestroyed', { context: ctx.context, url: ctx.url, userContext: ctx.userContext });
      return {};
    }

    if (method === 'browsingContext.navigate') {
      const ctx = this.contexts.get(params.context);
      if (!ctx) this.bidiFail('no such frame', `unknown context ${params.context}`);
      ctx.url = params.url;
      try {
        const parsed = new URL(params.url);
        const setCookie = parsed.searchParams.get('setCookie');
        const store = this.storageFor(ctx.userContext);
        if (setCookie !== null) {
          store.set(parsed.origin, setCookie);
          this.persistStorage(ctx.userContext);
        }
        ctx.title = parsed.searchParams.get('title') || `Page ${ctx.context}`;
      } catch {
        ctx.title = `Page ${ctx.context}`;
      }
      this.emitEvent('browsingContext.navigationStarted', { context: ctx.context, url: ctx.url });
      return { navigation: `nav-${id}`, url: ctx.url };
    }

    if (method === 'script.callFunction' || method === 'browsingContext.captureScreenshot') {
      const ctxId = params.target?.context ?? params.context;
      const ctx = this.contexts.get(ctxId);
      if (!ctx) this.bidiFail('no such frame', `unknown context ${ctxId}`);
      return this.trackPageOp(ctx, method, id, async () => {
        if (method === 'browsingContext.captureScreenshot') {
          return { data: viewportBase64 };
        }
        return this.executeScript(ctx, params);
      });
    }

    if (method === 'input.performActions') {
      const ctx = this.contexts.get(params.context);
      if (!ctx) this.bidiFail('no such frame', `unknown context ${params.context}`);
      const startMs = performance.now();
      this.activeInputOps++;
      this.peakConcurrentInputOps = Math.max(this.peakConcurrentInputOps, this.activeInputOps);
      const entry = { method, context: ctx.context, startMs, endMs: null, failed: false };
      this.inputTimeline.push(entry);
      try {
        if (this.performDelayMs > 0) await delay(this.performDelayMs);
        if (this.failNextPerformForContext.delete(ctx.context)) {
          entry.failed = true;
          this.bidiFail('unknown error', 'simulated input.performActions failure');
        }
        for (const source of params.actions ?? []) {
          if (source.type === 'pointer') ctx.clicks++;
          if (source.type === 'key') {
            for (const step of source.actions ?? []) {
              if (step.type === 'keyDown') ctx.keys.push(step.value);
            }
          }
        }
        return {};
      } finally {
        entry.endMs = performance.now();
        this.activeInputOps--;
      }
    }

    if (method === 'input.releaseActions') {
      const ctx = this.contexts.get(params.context);
      const startMs = performance.now();
      this.activeInputOps++;
      this.peakConcurrentInputOps = Math.max(this.peakConcurrentInputOps, this.activeInputOps);
      const entry = { method, context: params.context, startMs, endMs: null };
      this.inputTimeline.push(entry);
      try {
        if (this.releaseDelayMs > 0) await delay(this.releaseDelayMs);
        return {};
      } finally {
        entry.endMs = performance.now();
        this.activeInputOps--;
      }
    }

    return {};
  }

  async trackPageOp(ctx, method, id, run) {
    const startMs = performance.now();
    this.inFlightPageOps++;
    this.peakConcurrentPageOps = Math.max(this.peakConcurrentPageOps, this.inFlightPageOps);
    const ctxCount = (this.inFlightByContext.get(ctx.context) ?? 0) + 1;
    this.inFlightByContext.set(ctx.context, ctxCount);
    this.maxInFlightByContext.set(ctx.context, Math.max(this.maxInFlightByContext.get(ctx.context) ?? 0, ctxCount));

    const record = { id, method, context: ctx.context, userContext: ctx.userContext, startMs, endMs: null, inFlightAtStart: this.inFlightPageOps };
    this.pageOpTimeline.push(record);
    try {
      const hold = this.heldContexts.get(ctx.context);
      if (hold) {
        hold.entered.resolve({ context: ctx.context, method, atMs: performance.now() });
        await hold.release.promise;
      }
      if (this.barrier && this.barrier.filter({ context: ctx.context, method, userContext: ctx.userContext })) {
        const b = this.barrier;
        b.entered.push({ context: ctx.context, method, atMs: performance.now(), inFlightPageOps: this.inFlightPageOps });
        if (new Set(b.entered.map(item => item.context)).size >= b.count) {
          clearTimeout(b.timer);
          if (this.barrier === b) this.barrier = null;
          b.gate.resolve(b.entered);
        }
        await b.gate.promise;
      }
      if (this.pageOpDelayMs > 0) await delay(this.pageOpDelayMs);
      return await run();
    } finally {
      record.endMs = performance.now();
      this.inFlightPageOps--;
      this.inFlightByContext.set(ctx.context, Math.max(0, (this.inFlightByContext.get(ctx.context) ?? 1) - 1));
    }
  }

  executeScript(ctx, params) {
    const fnSrc = String(params.functionDeclaration ?? '');
    const args = (params.arguments ?? []).map(fromLocalValue);
    if (fnSrc.includes('domOutline')) {
      let origin = '';
      try { origin = new URL(ctx.url).origin; } catch {}
      const cookieVal = this.storageFor(ctx.userContext).get(origin) ?? 'none';
      return {
        type: 'success',
        result: toRemoteValue({
          title: ctx.title || `Tab ${ctx.context}`,
          url: ctx.url,
          entries: [
            { node: { sharedId: `${ctx.context}-heading` }, role: 'heading', name: `ctx=${ctx.context} uc=${ctx.userContext} cookie=${cookieVal} pid=${process.pid}`, value: '', states: [] },
            { node: { sharedId: `${ctx.context}-field` }, role: 'textbox', name: 'Input', value: ctx.fieldValue, states: [] },
            { node: { sharedId: `${ctx.context}-btn` }, role: 'button', name: 'Action', value: `clicks=${ctx.clicks}`, states: [] },
          ],
          iframes: 0,
          truncated: false,
        }),
      };
    }
    if (fnSrc.includes('domFocused')) {
      return { type: 'success', result: { type: 'node', sharedId: `${ctx.context}-field` } };
    }
    if (fnSrc.includes('scrollPageBy')) {
      const [dx = 0, dy = 0] = args;
      return { type: 'success', result: toRemoteValue({ before: [0, 0], after: [dx, dy] }) };
    }
    // domElement(op, value)
    const op = args[0];
    if (op === 'set') {
      ctx.fieldValue = String(args[1] ?? '');
      return { type: 'success', result: toRemoteValue(ctx.fieldValue) };
    }
    if (op === 'read') {
      return { type: 'success', result: toRemoteValue(ctx.fieldValue) };
    }
    if (op === 'info') {
      return { type: 'success', result: toRemoteValue({ tag: 'button', role: 'button', name: 'Action', value: ctx.fieldValue, states: [] }) };
    }
    if (op === 'scroll') {
      return { type: 'success', result: toRemoteValue({ before: [0, 0], after: args[1] ?? [0, 0] }) };
    }
    return { type: 'success', result: toRemoteValue(true) };
  }
}

// Standalone child-process CLI entry (invoked via spawnImpl for real process-fallback & kept-profile tests)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const flag = name => argv.includes(name);
  const valueOf = name => {
    const idx = argv.indexOf(name);
    if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
    const prefixed = argv.find(item => item.startsWith(`${name}=`));
    return prefixed ? prefixed.slice(name.length + 1) : undefined;
  };
  const profileDir = valueOf('-profile') ?? null;
  const server = new FakeBidiServer({
    browserName: valueOf('--browser-name') ?? 'firefox',
    browserVersion: valueOf('--version') ?? '158.0',
    supportsGetUserContexts: !flag('--no-get-user-contexts'),
    supportsCreateUserContext: !flag('--no-create-user-context'),
    supportsRemoveUserContext: !flag('--no-remove-user-context'),
    rejectConcurrentCommands: flag('--reject-concurrent'),
    profileDir,
    onBrowserClose: () => {
      setTimeout(async () => {
        await server.close().catch(() => {});
        process.exit(0);
      }, 20);
    },
  });
  const endpoint = await server.listen();
  process.stderr.write(`WebDriver BiDi listening on ${endpoint}\n`);
  const shutdown = async () => {
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
