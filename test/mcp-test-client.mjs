import { spawn } from 'node:child_process';
import { RpcFramer } from '../mcp/protocol.mjs';
import { setTimeout as delay } from 'node:timers/promises';

export async function disableDesktopForOfflineHealth(client, env, { requireSameProcess = false } = {}) {
  const [{ resolveDataPaths }, { listControlInstances, sendControlCommand }] = await Promise.all([
    import('../mcp/data-paths.mjs'), import('../mcp/control-channel.mjs'),
  ]);
  const wait = await client.call('windows_computer_use_wait', { milliseconds: 1 });
  if (wait.isError) throw new Error(wait.content[0].text);
  const scope = { env, controlRoot: resolveDataPaths(env).controlRoot };
  for (let attempt = 0; attempt < 50; attempt++) {
    const instances = await listControlInstances(scope);
    const instance = instances.find(item => item.instanceId.startsWith(`wcu-${client.child.pid}-`)) ??
      (instances.length === 1 ? instances[0] : undefined);
    if (instance) {
      if (requireSameProcess && !instance.instanceId.startsWith(`wcu-${client.child.pid}-`)) {
        throw new Error('The package entry must serve stdio in its own process');
      }
      const setDesktop = computerUse => sendControlCommand({ ...scope, instanceId: instance.instanceId,
        action: 'session.set', params: { computerUse } });
      const { result } = await setDesktop(false);
      if (result.computerUse !== false) throw new Error('Offline smoke could not disable the desktop component');
      return () => setDesktop(true);
    }
    await delay(50);
  }
  throw new Error('Offline smoke requires the stdio session control channel');
}

function encodeFrame(payload, framing = 'ndjson') {
  const json = JSON.stringify(payload);
  if (framing === 'content-length') {
    const body = Buffer.from(json, 'utf8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
    return Buffer.concat([header, body]);
  }
  return `${json}\n`;
}

export class McpTestClient {
  constructor(command, args = [], options = {}) {
    const {
      framing = 'ndjson',
      onServerRequest = null,
      ...spawnOptions
    } = options;
    this.framing = framing;
    this.onServerRequest = onServerRequest;
    this.child = spawn(command, args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...spawnOptions,
    });
    this.next = 1;
    this.pending = new Map();
    this.stderr = '';
    this.buffer = '';
    this.invalidStdoutLines = 0;
    this.transcript = [];
    this.notifications = [];
    this.progressNotifications = [];
    this.serverRequests = [];
    this._notificationWaiters = [];
    this.exited = new Promise((resolve) => {
      this.child.once('exit', (code, signal) => resolve({ code, signal }));
    });

    this.child.stdin.on('error', () => {});
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (data) => {
      this.stderr += data;
    });

    const dispatchIncoming = (message) => {
      if (message.method && !Object.hasOwn(message, 'id')) {
        this.notifications.push(message);
        if (message.method === 'notifications/progress') {
          this.progressNotifications.push(message);
        }
        this._resolveNotificationWaiters(message);
        return;
      }
      if (message.method && Object.hasOwn(message, 'id')) {
        this.serverRequests.push(message);
        this._handleServerRequest(message);
        return;
      }
      const wait = this.pending.get(message.id);
      if (wait) {
        clearTimeout(wait.timer);
        this.pending.delete(message.id);
        if (message.error) wait.reject(new Error(JSON.stringify(message.error)));
        else wait.resolve(message.result);
      }
    };

    if (this.framing === 'content-length') {
      const framer = new RpcFramer({
        allowHeaders: true,
        onMessage: dispatchIncoming,
        onError: () => {
          this.invalidStdoutLines++;
        },
      });
      this.child.stdout.on('data', (chunk) => {
        framer.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      });
    } else {
      this.child.stdout.setEncoding('utf8');
      this.child.stdout.on('data', (data) => {
        this.buffer += data;
        let end;
        while ((end = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, end);
          this.buffer = this.buffer.slice(end + 1);
          if (!line.trim()) continue;
          let message;
          try {
            message = JSON.parse(line);
          } catch {
            this.invalidStdoutLines++;
            continue;
          }
          dispatchIncoming(message);
        }
      });
    }
    this.child.on('error', (error) => this.fail(error));
    this.child.on('exit', (code) => this.fail(new Error('MCP exited: ' + code)));
  }

  _resolveNotificationWaiters(message) {
    for (let i = this._notificationWaiters.length - 1; i >= 0; i--) {
      const waiter = this._notificationWaiters[i];
      let matched = false;
      try {
        matched = waiter.predicate(message);
      } catch {
        matched = false;
      }
      if (matched) {
        clearTimeout(waiter.timer);
        this._notificationWaiters.splice(i, 1);
        waiter.resolve(message);
      }
    }
  }

  _handleServerRequest(message) {
    if (typeof this.onServerRequest !== 'function') return;
    Promise.resolve(this.onServerRequest(message))
      .then((response) => {
        if (!this.child.stdin.writable) return;
        const payload = response && Object.hasOwn(response, 'error')
          ? { jsonrpc: '2.0', id: message.id, error: response.error }
          : { jsonrpc: '2.0', id: message.id, result: response ?? {} };
        this.sendRaw(payload);
      })
      .catch((error) => {
        if (!this.child.stdin.writable) return;
        this.sendRaw({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32000, message: error?.message || String(error) },
        });
      });
  }

  fail(error) {
    for (const wait of this.pending.values()) {
      clearTimeout(wait.timer);
      wait.reject(error);
    }
    this.pending.clear();
    for (const waiter of this._notificationWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this._notificationWaiters = [];
  }

  sendRaw(payload, framing = this.framing) {
    this.child.stdin.write(encodeFrame(payload, framing));
  }

  sendContentLength(payload) {
    this.sendRaw(payload, 'content-length');
  }

  notify(method, params = undefined, framing = this.framing) {
    const message = params === undefined
      ? { jsonrpc: '2.0', method }
      : { jsonrpc: '2.0', method, params };
    this.sendRaw(message, framing);
  }

  cancel(requestId, reason = 'client_cancelled', framing = this.framing) {
    this.notify('notifications/cancelled', { requestId, reason }, framing);
  }

  requestWithId(id, method, params = {}, timeout = 60000, framing = this.framing) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('MCP timeout: ' + method));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.sendRaw({ jsonrpc: '2.0', id, method, params }, framing);
    });
  }

  request(method, params = {}, timeout = 60000) {
    const id = this.next++;
    return this.requestWithId(id, method, params, timeout, this.framing);
  }

  async init(timeoutOrOptions, maybeOptions = {}) {
    const isObject = timeoutOrOptions && typeof timeoutOrOptions === 'object';
    const timeout = isObject ? timeoutOrOptions.timeout : timeoutOrOptions;
    const options = isObject ? timeoutOrOptions : maybeOptions;
    const protocolVersion = options.protocolVersion || '2025-06-18';
    const capabilities = options.capabilities || {};
    const clientInfo = options.clientInfo || { name: 'computer-use-mcp-test', version: '1.0.0' };
    const framing = options.framing || this.framing;
    const id = this.next++;
    const result = await this.requestWithId(
      id,
      'initialize',
      { protocolVersion, capabilities, clientInfo },
      timeout ?? 60000,
      framing,
    );
    this.notify('notifications/initialized', undefined, framing);
    return result;
  }

  async call(name, args = {}) {
    const result = await this.request('tools/call', { name, arguments: args });
    this.transcript.push({ at: new Date().toISOString(), name, args, result });
    return result;
  }

  async callWithMeta(name, args = {}, meta = undefined, options = {}) {
    const {
      id = this.next++,
      timeout = 60000,
      framing = this.framing,
    } = options;
    const params = { name, arguments: args };
    if (meta !== undefined) params._meta = meta;
    const result = await this.requestWithId(id, 'tools/call', params, timeout, framing);
    this.transcript.push({ at: new Date().toISOString(), id, name, args, meta, result });
    return result;
  }

  waitForNotification(predicate, timeout = 5000) {
    const existing = this.notifications.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this._notificationWaiters.indexOf(waiter);
          if (idx >= 0) this._notificationWaiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for MCP notification after ${timeout}ms`));
        }, timeout),
      };
      this._notificationWaiters.push(waiter);
    });
  }

  close() {
    try {
      this.child.stdin.end();
    } catch {}
    try {
      this.child.kill();
    } catch {}
  }

  async closeAsync(timeout = 2000) {
    try {
      this.child.stdin.end();
    } catch {}
    const waitForExit = async ms => {
      let timer;
      try {
        return await Promise.race([
          this.exited.then(() => true),
          new Promise(resolve => { timer = setTimeout(() => resolve(false), ms); }),
        ]);
      } finally { clearTimeout(timer); }
    };
    if (!await waitForExit(timeout)) {
      try {
        this.child.kill();
      } catch {}
      await waitForExit(1000);
    }
  }
}
