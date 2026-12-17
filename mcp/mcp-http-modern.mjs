// Modern Streamable HTTP transport (2026-07-28) backed by the optional locked
// @modelcontextprotocol/server@2.5.0 SDK v2. Dynamically imports the SDK so
// default stdio and legacy HTTP remain zero-dependency (M2 §5 / M3 §8).
// Forwards per-request SDK multi-round sampling handles into RequestContext
// as `sampleMessage` only when the client negotiates `sampling` capability and
// the parent request remains active.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { MAX_SAMPLING_TOKENS } from './protocol.mjs';
import {
  DEFAULT_HTTP_IDLE_MS,
  MAX_HTTP_BODY_BYTES,
  readHttpBody,
  sendHttpJsonError,
} from './mcp-http.mjs';

export const MODERN_HTTP_PROTOCOL_VERSION = '2026-07-28';
const DEFAULT_SSE_KEEPALIVE_MS = 15_000;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function samplingError(code, message, extra = {}) {
  return Object.assign(new Error(`${code}: ${message}`), { code, ...extra });
}

function isTimeoutReason(reason) {
  if (!reason) return false;
  if (reason?.code === 'WCU_SAMPLING_TIMEOUT' || reason?.name === 'TimeoutError') return true;
  return /\b(?:WCU_SAMPLING_TIMEOUT|timed?\s*out)\b/i.test(String(reason?.message ?? reason));
}

function normalizeSamplingInput({ systemPrompt, messages, maxTokens = MAX_SAMPLING_TOKENS } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw samplingError('INVALID_ARGUMENTS', 'messages must be a non-empty array.');
  }
  const normalizedMessages = messages.map((msg, idx) => {
    if (!isObject(msg) || (msg.role !== 'user' && msg.role !== 'assistant')) {
      throw samplingError('INVALID_ARGUMENTS', `messages[${idx}].role must be "user" or "assistant".`);
    }
    if (!isObject(msg.content) || msg.content.type !== 'text' || typeof msg.content.text !== 'string') {
      throw samplingError('INVALID_ARGUMENTS', `messages[${idx}].content must be { type: "text", text: string }.`);
    }
    return {
      role: msg.role,
      content: { type: 'text', text: msg.content.text },
    };
  });
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > MAX_SAMPLING_TOKENS) {
    throw samplingError('INVALID_ARGUMENTS', `maxTokens must be an integer in 1..${MAX_SAMPLING_TOKENS}.`);
  }
  if (systemPrompt !== undefined && typeof systemPrompt !== 'string') {
    throw samplingError('INVALID_ARGUMENTS', 'systemPrompt must be a string when provided.');
  }
  return {
    messages: normalizedMessages,
    maxTokens,
    ...(typeof systemPrompt === 'string' && systemPrompt.length > 0 ? { systemPrompt } : {}),
  };
}

function normalizeSamplingResult(result) {
  if (!isObject(result)) {
    throw samplingError('WCU_SAMPLING_DENIED', 'Client returned an invalid sampling result.');
  }
  let text = null;
  if (isObject(result.content) && result.content.type === 'text' && typeof result.content.text === 'string') {
    text = result.content.text;
  } else if (Array.isArray(result.content) && result.content.length > 0) {
    const parts = [];
    for (const item of result.content) {
      if (!isObject(item) || item.type !== 'text' || typeof item.text !== 'string') {
        throw samplingError('WCU_SAMPLING_DENIED', 'Sampling response must contain text content only.');
      }
      parts.push(item.text);
    }
    text = parts.join('');
  }
  if (typeof text !== 'string') {
    throw samplingError('WCU_SAMPLING_DENIED', 'Sampling response did not contain text content.');
  }
  return {
    role: 'assistant',
    content: { type: 'text', text },
    ...(typeof result.model === 'string' && result.model ? { model: result.model } : {}),
  };
}

function mapModernSamplingError(error, { timedOut = false, cancelled = false } = {}) {
  if (error?.code === 'WCU_SAMPLING_TIMEOUT' || timedOut || isTimeoutReason(error)) {
    return samplingError('WCU_SAMPLING_TIMEOUT', error?.message ?? 'Sampling request timed out.');
  }
  if (error?.code === 'COMPUTER_USE_CANCELLED' || cancelled || error?.name === 'AbortError') {
    return samplingError('COMPUTER_USE_CANCELLED', error?.message ?? 'Sampling request was cancelled.');
  }
  if (error?.code === 'WCU_SAMPLING_UNAVAILABLE') {
    return error;
  }
  if (error?.code === 'WCU_SAMPLING_DENIED') {
    return error;
  }
  return samplingError('WCU_SAMPLING_DENIED', String(error?.message ?? error ?? 'Client denied sampling request.'));
}

function resolveModernSamplingInvoker({ mcpReq, server }) {
  if (typeof mcpReq?.sampleMessage === 'function') {
    return (params, signal) => mcpReq.sampleMessage({ ...params, signal });
  }
  if (typeof mcpReq?.createMessage === 'function') {
    return (params, signal) => mcpReq.createMessage(params, { signal });
  }
  if (typeof mcpReq?.request === 'function') {
    return (params, signal) => mcpReq.request({ method: 'sampling/createMessage', params }, { signal });
  }
  if (typeof mcpReq?.send === 'function') {
    return (params, signal) => mcpReq.send({ method: 'sampling/createMessage', params }, { signal });
  }
  if (typeof server?.createMessage === 'function') {
    return (params, signal) => server.createMessage(params, { signal });
  }
  return null;
}

function createModernSampleMessage({ session, mcpReq, server, clientCapabilities, parentState }) {
  if (!isObject(clientCapabilities) || !isObject(clientCapabilities.sampling)) {
    return undefined;
  }
  const invokeRaw = resolveModernSamplingInvoker({ mcpReq, server });
  if (!invokeRaw) return undefined;

  return async function sampleMessage({ systemPrompt, messages, maxTokens, signal, timeoutMs } = {}) {
    if (parentState.ended || session.closed || session.expired || mcpReq?.signal?.aborted) {
      throw samplingError('COMPUTER_USE_CANCELLED', 'Parent request or HTTP session is no longer active.');
    }
    if (signal?.aborted) {
      throw isTimeoutReason(signal.reason)
        ? samplingError('WCU_SAMPLING_TIMEOUT', 'Sampling request timed out.')
        : samplingError('COMPUTER_USE_CANCELLED', 'Sampling request was cancelled.');
    }
    const params = normalizeSamplingInput({ systemPrompt, messages, maxTokens });
    const callAbort = new AbortController();
    parentState.controllers.add(callAbort);

    let timedOut = false;
    let cancelled = false;
    let timer = null;

    const onParentAbort = () => {
      cancelled = true;
      callAbort.abort(samplingError('COMPUTER_USE_CANCELLED', 'Parent request was cancelled.'));
    };
    const onCallerAbort = () => {
      if (isTimeoutReason(signal?.reason)) {
        timedOut = true;
        callAbort.abort(samplingError('WCU_SAMPLING_TIMEOUT', 'Sampling request timed out.'));
      } else {
        cancelled = true;
        callAbort.abort(samplingError('COMPUTER_USE_CANCELLED', 'Sampling request was cancelled.'));
      }
    };

    mcpReq?.signal?.addEventListener('abort', onParentAbort, { once: true });
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        callAbort.abort(samplingError('WCU_SAMPLING_TIMEOUT', 'Sampling request timed out.'));
      }, Math.ceil(timeoutMs));
    }

    try {
      session.touch();
      const rawResult = await invokeRaw(params, callAbort.signal);
      if (parentState.ended || session.closed || callAbort.signal.aborted) {
        throw mapModernSamplingError(callAbort.signal.reason, { timedOut, cancelled: true });
      }
      return normalizeSamplingResult(rawResult);
    } catch (error) {
      throw mapModernSamplingError(error, { timedOut, cancelled });
    } finally {
      if (timer) clearTimeout(timer);
      mcpReq?.signal?.removeEventListener('abort', onParentAbort);
      signal?.removeEventListener('abort', onCallerAbort);
      parentState.controllers.delete(callAbort);
    }
  };
}

async function defaultLoadSdk() {
  try {
    return await import('@modelcontextprotocol/server');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      throw Object.assign(
        new Error(
          'WCU_MODERN_SDK_MISSING: Modern Streamable HTTP (--protocol=modern) requires optional dependency ' +
          '@modelcontextprotocol/server@2.5.0. Install it (`npm install @modelcontextprotocol/server@2.5.0`) ' +
          'or run with the default --protocol=legacy.',
        ),
        { code: 'WCU_MODERN_SDK_MISSING', cause: error },
      );
    }
    throw error;
  }
}

function isJsonContentType(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  return value.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

function buildWebHeaders(req) {
  const headers = new Headers();
  if (Array.isArray(req.rawHeaders)) {
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
    }
    return headers;
  }
  for (const [key, value] of Object.entries(req.headers ?? {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, String(item));
    } else {
      headers.set(key, String(value));
    }
  }
  return headers;
}

async function pipeWebResponseToNode(webRes, res, requestAbort) {
  const headers = {};
  webRes.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    // Contract §5: modern 2026-07-28 never emits legacy Mcp-Session-Id.
    if (lower === 'mcp-session-id') return;
    headers[lower] = value;
  });
  if (!headers['cache-control']) {
    headers['cache-control'] = String(headers['content-type'] ?? '').includes('text/event-stream')
      ? 'no-cache, no-transform'
      : 'no-store';
  }
  headers['x-content-type-options'] = 'nosniff';

  if (res.writableEnded || res.destroyed) {
    await webRes.body?.cancel?.().catch(() => {});
    return;
  }

  res.writeHead(webRes.status, headers);
  if (String(headers['content-type'] ?? '').includes('text/event-stream')) {
    res.flushHeaders?.();
  }
  if (!webRes.body) {
    res.end();
    return;
  }

  const reader = webRes.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  requestAbort.signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      if (res.writableEnded || res.destroyed) {
        await reader.cancel().catch(() => {});
        break;
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (res.writableEnded || res.destroyed) {
        await reader.cancel().catch(() => {});
        break;
      }
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (!res.write(chunk)) {
        await Promise.race([once(res, 'drain'), once(res, 'close')]);
      }
    }
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  } catch (error) {
    if (!requestAbort.signal.aborted && !res.writableEnded && !res.destroyed) {
      res.destroy(error);
    }
  } finally {
    requestAbort.signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

export async function createModernHttpAdapter(app, {
  load = defaultLoadSdk,
  getConfigNotices = () => [],
  recordCall = null,
  logLine = () => {},
  idleTimeoutMs = DEFAULT_HTTP_IDLE_MS,
  keepAliveMs = DEFAULT_SSE_KEEPALIVE_MS,
} = {}) {
  let sdk;
  try {
    sdk = await load();
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      throw Object.assign(
        new Error(
          'WCU_MODERN_SDK_MISSING: Modern Streamable HTTP (--protocol=modern) requires optional dependency ' +
          '@modelcontextprotocol/server@2.5.0. Install it (`npm install @modelcontextprotocol/server@2.5.0`) ' +
          'or run with the default --protocol=legacy.',
        ),
        { code: 'WCU_MODERN_SDK_MISSING', cause: error },
      );
    }
    throw error;
  }
  const {
    Server,
    ProtocolError,
    InMemoryServerEventBus,
    createMcpHandler,
    inputRequired,
  } = sdk;
  if (typeof Server !== 'function' || typeof createMcpHandler !== 'function') {
    throw Object.assign(
      new Error('WCU_MODERN_SDK_INVALID: Loaded @modelcontextprotocol/server does not export Server and createMcpHandler.'),
      { code: 'WCU_MODERN_SDK_INVALID' },
    );
  }

  const clientSessions = new Map(); // clientId -> sessionRecord (at most one active per paired installation)
  const draining = new Set();
  const boundedIdleMs = Math.max(50, Number(idleTimeoutMs) || DEFAULT_HTTP_IDLE_MS);
  const effectiveKeepAlive = keepAliveMs === 0 ? 0 : Math.max(200, Number(keepAliveMs) || DEFAULT_SSE_KEEPALIVE_MS);

  async function closeClientSessionNow(session) {
    if (session.closing) return session.closing;
    session.closed = true;
    if (clientSessions.get(session.clientId) === session) {
      clientSessions.delete(session.clientId);
    }
    draining.delete(session);
    session.closing = (async () => {
      session.unsubscribeCatalog?.();
      for (const abortController of session.activeAborts) {
        abortController.abort(new Error('HTTP client session closed or revoked.'));
      }
      session.activeAborts.clear();
      try { await session.handler.close(); } catch (error) {
        logLine(`modern handler close error: ${error?.message ?? error}`);
      }
      try { await session.appSession.close(); } catch (error) {
        logLine(`modern appSession close error: ${error?.message ?? error}`);
      }
    })();
    return session.closing;
  }

  function expireClientSession(session) {
    if (session.expired || session.closed) return;
    session.expired = true;
    if (clientSessions.get(session.clientId) === session) {
      clientSessions.delete(session.clientId);
    }
    if (session.activeRequests.size === 0) {
      void closeClientSessionNow(session);
    } else {
      draining.add(session);
    }
  }

  const sweepIntervalMs = Math.max(25, Math.min(5000, Math.floor(boundedIdleMs / 2)));
  const sweepTimer = setInterval(() => {
    const nowMono = performance.now();
    for (const session of [...clientSessions.values()]) {
      if (nowMono - session.lastActivityMonoMs >= boundedIdleMs) {
        expireClientSession(session);
      }
    }
  }, sweepIntervalMs);
  sweepTimer.unref?.();

  function getOrCreateClientSession({ clientId, principal }) {
    const existing = clientSessions.get(clientId);
    if (existing && !existing.closed && !existing.expired) {
      if (performance.now() - existing.lastActivityMonoMs < boundedIdleMs) {
        existing.touch();
        return existing;
      }
      expireClientSession(existing);
    }

    const connectionId = randomUUID();
    const appSession = app.createSession({
      principal,
      connectionId,
      transport: 'http-modern',
    });
    appSession.useRuntime?.({ getConfigNotices });

    const inFlightIds = new Set();
    const activeAborts = new Set();
    const activeRequests = new Set();
    const reportError = error => logLine(`modern HTTP SDK: ${error?.message ?? error}`);
    const bus = InMemoryServerEventBus ? new InMemoryServerEventBus(reportError) : undefined;

    const session = {
      clientId,
      principal,
      connectionId,
      appSession,
      handler: null,
      unsubscribeCatalog: null,
      activeAborts,
      activeRequests,
      lastActivityMonoMs: performance.now(),
      closed: false,
      expired: false,
      closing: null,
      touch() {
        this.lastActivityMonoMs = performance.now();
      },
    };

    const handler = createMcpHandler(() => {
      const server = new Server(appSession.serverInfo, {
        capabilities: {
          tools: { listChanged: true },
          resources: {},
          ...(appSession.executor.listPrompts ? { prompts: {} } : {}),
        },
        instructions: appSession.getInstructions(),
        ...(appSession.verifyRequestState ? { requestState: { verify: appSession.verifyRequestState } } : {}),
      });

      const toolListChanged = () => handler.notify.toolsChanged();

      const bind = (execute, { isToolCall = false } = {}) => async (request, { mcpReq }) => {
        session.touch();
        const rawId = mcpReq.id;
        const idKey = `${typeof rawId}:${String(rawId)}`;
        const uniqueId = inFlightIds.has(idKey) ? `${idKey}:${randomUUID()}` : rawId;
        const trackedKey = uniqueId === rawId ? idKey : `${typeof uniqueId}:${String(uniqueId)}`;
        inFlightIds.add(trackedKey);

        const notify = notification => {
          session.touch();
          return mcpReq.notify(notification).catch(reportError);
        };
        const clientCapabilities =
          mcpReq.envelope?.['io.modelcontextprotocol/clientCapabilities'] ??
          mcpReq.envelope?.clientCapabilities;
        const parentState = { ended: false, controllers: new Set() };
        const sampleMessage = createModernSampleMessage({
          session,
          mcpReq,
          server,
          clientCapabilities,
          parentState,
        });

        const context = appSession.createContext({
          requestId: uniqueId,
          signal: mcpReq.signal,
          meta: mcpReq._meta,
          notify,
          clientCapabilities,
          ...(sampleMessage ? { sampleMessage } : {}),
          onToolListChanged: toolListChanged,
          approvalInput: {
            kind: 'multi-round',
            responses: mcpReq.inputResponses,
            droppedInputResponseKeys: mcpReq.droppedInputResponseKeys,
            state: mcpReq.requestState,
            require: inputRequired,
          },
        });
        if (sampleMessage && typeof context.sampleMessage !== 'function') {
          context.sampleMessage = sampleMessage;
        }
        const startedMonoMs = isToolCall ? performance.now() : 0;
        try {
          const result = await execute(context, request.params ?? {});
          if (isToolCall && recordCall) {
            recordCall({ name: request.params?.name, result, context: { startedMonoMs } });
          }
          return result;
        } catch (error) {
          if (isToolCall && recordCall) {
            recordCall({ name: request.params?.name, error, context: { startedMonoMs } });
          }
          if (error?.rpcCode !== undefined && ProtocolError) {
            throw new ProtocolError(error.rpcCode, error.message);
          }
          throw error;
        } finally {
          parentState.ended = true;
          for (const ctrl of parentState.controllers) {
            ctrl.abort(samplingError('COMPUTER_USE_CANCELLED', 'Parent request has ended.'));
          }
          parentState.controllers.clear();
          inFlightIds.delete(trackedKey);
          session.touch();
        }
      };

      server.setRequestHandler('tools/list', bind(context => ({ tools: appSession.executor.listTools(context) })));
      server.setRequestHandler(
        'tools/call',
        bind((context, params) => appSession.executor.callTool(context, params.name, params.arguments ?? {}), {
          isToolCall: true,
        }),
      );
      server.setRequestHandler('resources/list', bind(context => appSession.executor.listResources(context)));
      server.setRequestHandler('resources/read', bind((context, params) => appSession.executor.readResource(context, params.uri)));
      if (appSession.executor.listPrompts) {
        server.setRequestHandler('prompts/list', bind(context => appSession.executor.listPrompts(context)));
        server.setRequestHandler('prompts/get', bind((context, params) => appSession.executor.getPrompt(context, params.name, params.arguments)));
      }
      return server;
    }, {
      legacy: 'reject',
      ...(bus ? { bus } : {}),
      keepAliveMs: effectiveKeepAlive,
      maxRequestBodySize: MAX_HTTP_BODY_BYTES,
      onerror: reportError,
    });

    session.handler = handler;
    session.unsubscribeCatalog = appSession.onCatalogChanged(() => handler.notify.toolsChanged());
    clientSessions.set(clientId, session);
    return session;
  }

  return {
    async handleRequest(req, res, auth) {
      const method = String(req.method || '').toUpperCase();
      // Contract §5: legacy Mcp-Session-Id header rejected with 400; legacy DELETE returns 405.
      if (method !== 'POST') {
        sendHttpJsonError(res, 405, -32000, 'Method not allowed.', {
          headers: { allow: 'POST' },
        });
        return;
      }
      if (req.headers['mcp-session-id'] !== undefined) {
        sendHttpJsonError(res, 400, -32600, 'Bad Request: Legacy Mcp-Session-Id header is not accepted on modern 2026-07-28 endpoints.');
        return;
      }
      if (!isJsonContentType(req.headers['content-type'])) {
        sendHttpJsonError(res, 415, -32000, 'Unsupported Media Type: Content-Type must be application/json.');
        return;
      }

      const bodyBytes = await readHttpBody(req, MAX_HTTP_BODY_BYTES);
      const session = getOrCreateClientSession(auth);
      const requestAbort = new AbortController();
      const token = Symbol('modern-req');
      session.activeRequests.add(token);
      session.activeAborts.add(requestAbort);

      // In Node http, `res` 'close' with `!res.writableEnded` detects an early
      // client disconnect without false-firing when the request body finishes.
      const onDisconnect = () => {
        if (!res.writableEnded) {
          requestAbort.abort(new Error('HTTP request stream disconnected.'));
        }
      };
      req.once('aborted', onDisconnect);
      res.once('close', onDisconnect);

      try {
        const webRequest = new Request(auth.url.href, {
          method: 'POST',
          headers: buildWebHeaders(req),
          body: bodyBytes,
          signal: requestAbort.signal,
        });
        const webRes = await session.handler.fetch(webRequest, {
          authInfo: {
            token: 'redacted',
            clientId: auth.clientId,
            scopes: ['mcp'],
            extra: { principal: auth.principal, connectionId: session.connectionId },
          },
        });
        await pipeWebResponseToNode(webRes, res, requestAbort);
      } finally {
        req.off('aborted', onDisconnect);
        res.off('close', onDisconnect);
        session.activeAborts.delete(requestAbort);
        session.activeRequests.delete(token);
        session.touch();
        if (session.expired && session.activeRequests.size === 0) {
          void closeClientSessionNow(session);
        }
      }
    },

    activeClientIds() {
      const ids = new Set();
      for (const session of clientSessions.values()) ids.add(session.clientId);
      for (const session of draining) ids.add(session.clientId);
      return [...ids];
    },

    async revokeClient(clientId) {
      const targets = [];
      const active = clientSessions.get(clientId);
      if (active) targets.push(active);
      for (const session of draining) {
        if (session.clientId === clientId && !targets.includes(session)) targets.push(session);
      }
      await Promise.allSettled(targets.map(session => closeClientSessionNow(session)));
      return targets.length;
    },

    async close() {
      clearInterval(sweepTimer);
      const all = [...clientSessions.values(), ...draining];
      await Promise.allSettled(all.map(session => closeClientSessionNow(session)));
    },
  };
}
