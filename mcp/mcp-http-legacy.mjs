// Legacy Streamable HTTP transport (2025-03-26 / 2025-06-18 / 2025-11-25,
// excluding 2024-11-05) with principal-bound sessions, 406 Accept enforcement,
// DELETE lifecycle, bounded SSE Last-Event-ID replay (256 events / 60s / 410),
// 15-minute idle expiration, immediate revocation termination (M2 §5), and
// reverse sampling/createMessage channel over the active session SSE stream
// with response POST correlation and lifecycle cleanup (M3 §8).
import { randomBytes, randomUUID } from 'node:crypto';
import {
  DEFAULT_HTTP_IDLE_MS,
  MAX_HTTP_BODY_BYTES,
  readHttpBody,
  sendHttpJsonError,
} from './mcp-http.mjs';
import { createLegacyProtocol, MAX_SAMPLING_TOKENS } from './protocol.mjs';

export const LEGACY_HTTP_PROTOCOL_VERSIONS = Object.freeze([
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
]);
export const DEFAULT_REPLAY_MAX_EVENTS = 256;
export const DEFAULT_REPLAY_TTL_MS = 60_000;
export const DEFAULT_SSE_KEEPALIVE_MS = 15_000;

const SESSION_ID_RE = /^[\x21-\x7e]{1,256}$/;
const EVENT_ID_RE = /^(standalone|s-[0-9a-f]{16}):(\d+)$/;
const MAX_STREAMS_PER_SESSION = 256;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isRpcId = id => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
const requestIdKey = id => (isRpcId(id) ? `${typeof id}:${String(id)}` : null);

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

function mapSamplingRpcError(err) {
  const rawMessage = String(err?.message ?? 'Client denied sampling request.');
  const rawCode = err?.code;
  if (rawCode === 'WCU_SAMPLING_TIMEOUT' || /\bWCU_SAMPLING_TIMEOUT\b/i.test(rawMessage)) {
    return samplingError('WCU_SAMPLING_TIMEOUT', rawMessage, { rpcCode: rawCode });
  }
  if (rawCode === 'COMPUTER_USE_CANCELLED' || /\bCOMPUTER_USE_CANCELLED\b/i.test(rawMessage)) {
    return samplingError('COMPUTER_USE_CANCELLED', rawMessage, { rpcCode: rawCode });
  }
  if (rawCode === 'WCU_SAMPLING_UNAVAILABLE' || /\bWCU_SAMPLING_UNAVAILABLE\b/i.test(rawMessage)) {
    return samplingError('WCU_SAMPLING_UNAVAILABLE', rawMessage, { rpcCode: rawCode });
  }
  return samplingError('WCU_SAMPLING_DENIED', rawMessage, { rpcCode: rawCode });
}

export function isJsonMediaType(contentType) {
  if (typeof contentType !== 'string' || !contentType.trim()) return false;
  const essence = contentType.split(';', 1)[0].trim().toLowerCase();
  return essence === 'application/json';
}

export function acceptsMediaType(acceptHeader, targetType) {
  if (typeof acceptHeader !== 'string' || !acceptHeader.trim()) return false;
  const target = targetType.toLowerCase();
  const [targetMain] = target.split('/');
  let bestSpecificity = -1;
  let bestQ = 0;

  for (const part of acceptHeader.split(',')) {
    const segments = part.trim().split(';').map(s => s.trim()).filter(Boolean);
    if (!segments.length) continue;
    const range = segments[0].toLowerCase();
    let q = 1;
    let validQ = true;
    for (let i = 1; i < segments.length; i++) {
      const m = /^q\s*=\s*(.+)$/i.exec(segments[i]);
      if (!m) continue;
      const parsed = Number(m[1]);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        validQ = false;
        break;
      }
      q = parsed;
    }
    if (!validQ) continue;
    let specificity = -1;
    if (range === target) specificity = 3;
    else if (range === `${targetMain}/*`) specificity = 2;
    else if (range === '*/*') specificity = 1;
    if (specificity > bestSpecificity || (specificity === bestSpecificity && q > bestQ)) {
      bestSpecificity = specificity;
      bestQ = q;
    }
  }
  return bestSpecificity >= 3 && bestQ > 0;
}

function formatSseFrame(event) {
  if (event.priming) {
    return `id: ${event.id}\ndata: \n\n`;
  }
  return `id: ${event.id}\nevent: message\ndata: ${JSON.stringify(event.payload)}\n\n`;
}

function createReplayStream({ streamId, maxEvents, replayTtlMs, keepAliveMs, standalone = false }) {
  const events = [];
  let nextSeq = 1;
  let expiredSeq = 0;
  let latestSeq = 0;
  let completed = false;
  let lastEventMonoMs = performance.now();
  let activeRes = null;
  let keepAliveTimer;

  const clearKeepAlive = () => {
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = undefined;
    }
  };

  const detachRes = res => {
    if (activeRes !== res) return;
    clearKeepAlive();
    activeRes = null;
  };

  const writeToActive = chunk => {
    if (!activeRes || activeRes.writableEnded || activeRes.destroyed) {
      clearKeepAlive();
      activeRes = null;
      return;
    }
    try {
      activeRes.write(chunk);
    } catch {
      clearKeepAlive();
      activeRes = null;
    }
  };

  const prune = now => {
    while (events.length && now - events[0].recordedMonoMs >= replayTtlMs) {
      expiredSeq = events.shift().seq;
    }
  };

  const record = ({ payload = null, priming = false }) => {
    const seq = nextSeq++;
    const id = `${streamId}:${seq}`;
    const entry = { seq, id, payload, priming, recordedMonoMs: performance.now() };
    latestSeq = seq;
    lastEventMonoMs = entry.recordedMonoMs;
    prune(entry.recordedMonoMs);
    events.push(entry);
    if (events.length > maxEvents) expiredSeq = events.shift().seq;
    writeToActive(formatSseFrame(entry));
    return entry;
  };

  const attach = (res, { replayAfterSeq = null, comment = null } = {}) => {
    activeRes = res;
    res.once('close', () => detachRes(res));
    res.once('error', () => detachRes(res));
    if (comment) writeToActive(`: ${comment}\n\n`);
    if (replayAfterSeq !== null) {
      for (const entry of events) {
        if (entry.seq > replayAfterSeq) writeToActive(formatSseFrame(entry));
      }
    }
    if (completed) {
      clearKeepAlive();
      if (activeRes === res && !res.writableEnded) res.end();
      activeRes = null;
      return;
    }
    if (keepAliveMs > 0) {
      clearKeepAlive();
      keepAliveTimer = setInterval(() => {
        writeToActive(': keepalive\n\n');
      }, keepAliveMs);
      keepAliveTimer.unref?.();
    }
  };

  const complete = () => {
    completed = true;
    lastEventMonoMs = performance.now();
    clearKeepAlive();
    if (activeRes && !activeRes.writableEnded) {
      try { activeRes.end(); } catch {}
    }
    activeRes = null;
  };

  const forceClose = () => {
    completed = true;
    clearKeepAlive();
    if (activeRes && !activeRes.writableEnded) {
      try { activeRes.end(); } catch {}
    }
    activeRes = null;
  };

  return {
    streamId,
    standalone,
    get expiredSeq() { return expiredSeq; },
    prune,
    get latestSeq() { return latestSeq; },
    get completed() { return completed; },
    get lastEventMonoMs() { return lastEventMonoMs; },
    get activeRes() { return activeRes; },
    emitPriming: () => record({ priming: true }),
    emitMessage: payload => record({ payload, priming: false }),
    attach,
    complete,
    forceClose,
  };
}

export function createLegacyHttpAdapter(app, {
  getConfigNotices = () => [],
  recordCall = null,
  logLine = () => {},
  idleTimeoutMs = DEFAULT_HTTP_IDLE_MS,
  replayTtlMs = DEFAULT_REPLAY_TTL_MS,
  maxReplayEvents = DEFAULT_REPLAY_MAX_EVENTS,
  keepAliveMs = DEFAULT_SSE_KEEPALIVE_MS,
} = {}) {
  const sessions = new Map(); // sessionId -> sessionRecord
  const draining = new Set(); // expired sessions awaiting in-flight completion
  const boundedEvents = Math.max(1, Math.min(DEFAULT_REPLAY_MAX_EVENTS, Number(maxReplayEvents) || DEFAULT_REPLAY_MAX_EVENTS));
  const boundedReplayTtl = Math.max(50, Math.min(DEFAULT_REPLAY_TTL_MS, Number(replayTtlMs) || DEFAULT_REPLAY_TTL_MS));
  const boundedIdleMs = Math.max(50, Number(idleTimeoutMs) || DEFAULT_HTTP_IDLE_MS);
  const effectiveKeepAlive = keepAliveMs === 0 ? 0 : Math.max(200, Number(keepAliveMs) || DEFAULT_SSE_KEEPALIVE_MS);

  function pruneSessionStreams(session, nowMono) {
    for (const [id, stream] of session.streams) {
      stream.prune(nowMono);
      if (stream.standalone) continue;
      if (stream.completed && !stream.activeRes && nowMono - stream.lastEventMonoMs > boundedReplayTtl) {
        session.streams.delete(id);
      }
    }
    while (session.streams.size > MAX_STREAMS_PER_SESSION) {
      let oldestKey = null;
      let oldestTime = Infinity;
      for (const [id, stream] of session.streams) {
        if (stream.standalone || !stream.completed || stream.activeRes) continue;
        if (stream.lastEventMonoMs < oldestTime) {
          oldestTime = stream.lastEventMonoMs;
          oldestKey = id;
        }
      }
      if (!oldestKey) break;
      session.streams.delete(oldestKey);
    }
  }

  function createParentSamplingBinding(session, stream, parentRequestId) {
    const controller = new AbortController();
    const pendingEntries = new Set();
    const binding = {
      parentRequestId,
      controller,
      ended: false,
      abortPending(reason = 'cancelled', { notifyClient = true } = {}) {
        for (const entry of [...pendingEntries]) {
          entry.cancel(reason, { notifyClient });
        }
        pendingEntries.clear();
        if (!controller.signal.aborted) {
          controller.abort(samplingError('COMPUTER_USE_CANCELLED', `Parent request ${reason}.`));
        }
      },
      sampleMessage: null,
    };

    if (session.supportsSampling) {
      binding.sampleMessage = async ({ systemPrompt, messages, maxTokens, signal, timeoutMs } = {}) => {
        if (!session.supportsSampling) {
          throw samplingError('WCU_SAMPLING_UNAVAILABLE', 'Client did not negotiate MCP sampling capability.');
        }
        if (binding.ended || session.closed || session.expired || stream.completed) {
          throw samplingError('COMPUTER_USE_CANCELLED', 'Parent request or HTTP session is no longer active.');
        }
        if (controller.signal.aborted) {
          throw samplingError('COMPUTER_USE_CANCELLED', 'Parent request was cancelled.');
        }
        if (signal?.aborted) {
          throw isTimeoutReason(signal.reason)
            ? samplingError('WCU_SAMPLING_TIMEOUT', 'Sampling request timed out.')
            : samplingError('COMPUTER_USE_CANCELLED', 'Sampling request was cancelled.');
        }
        const params = normalizeSamplingInput({ systemPrompt, messages, maxTokens });
        const samplingId = `wcu-http-sampling-${randomUUID()}`;
        const samplingKey = requestIdKey(samplingId);

        return new Promise((resolve, reject) => {
          let settled = false;
          let timer = null;

          const cleanup = () => {
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            session.samplingOutbound.delete(samplingKey);
            pendingEntries.delete(entry);
            signal?.removeEventListener('abort', onCallerAbort);
            controller.signal.removeEventListener('abort', onParentAbort);
          };

          const sendCancelNotification = reasonText => {
            if (!session.closed && !stream.completed) {
              stream.emitMessage({
                jsonrpc: '2.0',
                method: 'notifications/cancelled',
                params: { requestId: samplingId, reason: reasonText },
              });
            }
          };

          const cancel = (reason = 'cancelled', { notifyClient = true } = {}) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (notifyClient) sendCancelNotification(reason);
            if (reason === 'timeout') {
              reject(samplingError('WCU_SAMPLING_TIMEOUT', 'Sampling request timed out.'));
            } else {
              reject(samplingError('COMPUTER_USE_CANCELLED', 'Sampling request was cancelled.'));
            }
          };

          const onCallerAbort = () => {
            const timedOut = isTimeoutReason(signal?.reason);
            cancel(timedOut ? 'timeout' : 'cancelled', { notifyClient: true });
          };

          const onParentAbort = () => {
            cancel('parent_cancelled', { notifyClient: true });
          };

          const settleResponse = message => {
            if (settled) return;
            settled = true;
            cleanup();
            if (Object.hasOwn(message, 'error')) {
              reject(mapSamplingRpcError(message.error));
              return;
            }
            try {
              resolve(normalizeSamplingResult(message.result));
            } catch (error) {
              reject(error);
            }
          };

          const entry = { samplingId, samplingKey, binding, cancel, settleResponse };
          session.samplingOutbound.set(samplingKey, entry);
          pendingEntries.add(entry);

          if (signal) {
            if (signal.aborted) {
              onCallerAbort();
              return;
            }
            signal.addEventListener('abort', onCallerAbort, { once: true });
          }
          controller.signal.addEventListener('abort', onParentAbort, { once: true });

          if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
            timer = setTimeout(() => cancel('timeout', { notifyClient: true }), Math.ceil(timeoutMs));
          }

          session.touch();
          stream.emitMessage({
            jsonrpc: '2.0',
            id: samplingId,
            method: 'sampling/createMessage',
            params,
          });
        });
      };
    }

    return binding;
  }

  async function closeSessionNow(session) {
    if (session.closing) return session.closing;
    session.closed = true;
    sessions.delete(session.sessionId);
    draining.delete(session);
    session.closing = (async () => {
      for (const binding of [...session.activeRequestMap.values()]) {
        binding.ended = true;
        binding.abortPending('session_closed', { notifyClient: false });
      }
      session.activeRequestMap.clear();
      for (const entry of [...session.samplingOutbound.values()]) {
        entry.cancel('session_closed', { notifyClient: false });
      }
      session.samplingOutbound.clear();
      for (const stream of session.streams.values()) {
        stream.forceClose();
      }
      session.streams.clear();
      try {
        session.protocol?.close?.();
      } catch { /* ignore */ }
      try {
        await session.appSession.close();
      } catch (error) {
        logLine(`legacy session close error: ${error?.message ?? error}`);
      }
    })();
    return session.closing;
  }

  function expireSession(session) {
    if (session.expired || session.closed) return;
    session.expired = true;
    sessions.delete(session.sessionId);
    const standalone = session.streams.get('standalone');
    if (standalone) standalone.forceClose();
    if (session.activeRequests.size === 0) {
      void closeSessionNow(session);
    } else {
      // Contract §5: let in-flight requests finish or hit their request deadline,
      // then close the application session cleanly.
      draining.add(session);
    }
  }

  const sweepIntervalMs = Math.max(25, Math.min(5000, Math.floor(Math.min(boundedIdleMs, boundedReplayTtl) / 2)));
  const sweepTimer = setInterval(() => {
    const nowMono = performance.now();
    for (const session of [...sessions.values()]) {
      pruneSessionStreams(session, nowMono);
      if (nowMono - session.lastActivityMonoMs >= boundedIdleMs) {
        expireSession(session);
      }
    }
  }, sweepIntervalMs);
  sweepTimer.unref?.();

  function openSseHeaders(res, session) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'mcp-session-id': session.sessionId,
      'mcp-protocol-version': session.negotiatedVersion,
    });
    res.flushHeaders?.();
  }

  function lookupSession(req, res, clientId) {
    const rawSessionId = req.headers['mcp-session-id'];
    if (rawSessionId === undefined) {
      sendHttpJsonError(res, 400, -32600, 'Bad Request: Mcp-Session-Id header is required.');
      return null;
    }
    const sessionId = Array.isArray(rawSessionId) ? '' : String(rawSessionId).trim();
    if (!SESSION_ID_RE.test(sessionId)) {
      sendHttpJsonError(res, 400, -32600, 'Bad Request: Invalid Mcp-Session-Id header.');
      return null;
    }
    const session = sessions.get(sessionId);
    // Identical 404 for unknown, expired, closed, or other-principal sessions.
    if (!session || session.closed || session.expired || session.clientId !== clientId) {
      sendHttpJsonError(res, 404, -32001, 'Session not found.');
      return null;
    }
    if (performance.now() - session.lastActivityMonoMs >= boundedIdleMs) {
      expireSession(session);
      sendHttpJsonError(res, 404, -32001, 'Session not found.');
      return null;
    }
    const rawVersion = req.headers['mcp-protocol-version'];
    if (Array.isArray(rawVersion)) {
      sendHttpJsonError(res, 400, -32600, 'Bad Request: Duplicate MCP-Protocol-Version header.');
      return null;
    }
    const version = rawVersion === undefined ? undefined : String(rawVersion).trim();
    const versionRequired = session.negotiatedVersion >= '2025-06-18';
    if (versionRequired) {
      if (!version || version !== session.negotiatedVersion) {
        sendHttpJsonError(res, 400, -32600, `Bad Request: MCP-Protocol-Version must match negotiated version ${session.negotiatedVersion}.`);
        return null;
      }
    } else if (version !== undefined && version !== session.negotiatedVersion) {
      sendHttpJsonError(res, 400, -32600, `Bad Request: MCP-Protocol-Version must match negotiated version ${session.negotiatedVersion}.`);
      return null;
    }
    return session;
  }

  async function handleInitialize(req, res, message, { clientId, principal }) {
    const rawSessionId = req.headers['mcp-session-id'];
    if (rawSessionId !== undefined) {
      const sid = Array.isArray(rawSessionId) ? '' : String(rawSessionId).trim();
      if (!SESSION_ID_RE.test(sid)) {
        sendHttpJsonError(res, 400, -32600, 'Bad Request: Invalid Mcp-Session-Id header.', { id: message.id });
        return;
      }
      const existing = sessions.get(sid);
      if (!existing || existing.closed || existing.expired || existing.clientId !== clientId) {
        sendHttpJsonError(res, 404, -32001, 'Session not found.', { id: message.id });
        return;
      }
      sendHttpJsonError(res, 400, -32600, 'Invalid Request: Session already initialized.', { id: message.id });
      return;
    }
    if (!Object.hasOwn(message, 'id') || !isRpcId(message.id)) {
      sendHttpJsonError(res, 400, -32600, 'Invalid Request: initialize requires a valid JSON-RPC id.');
      return;
    }

    const sessionId = randomBytes(24).toString('base64url');
    const connectionId = randomUUID();
    const appSession = app.createSession({
      principal,
      connectionId,
      transport: 'http-legacy',
      supportedVersions: LEGACY_HTTP_PROTOCOL_VERSIONS,
    });
    appSession.useRuntime?.({ getConfigNotices });

    const standaloneStream = createReplayStream({
      streamId: 'standalone',
      maxEvents: boundedEvents,
      replayTtlMs: boundedReplayTtl,
      keepAliveMs: effectiveKeepAlive,
      standalone: true,
    });
    const clientCapabilities = isObject(message.params?.capabilities) ? { ...message.params.capabilities } : {};
    const supportsSampling = isObject(clientCapabilities.sampling);

    const session = {
      sessionId,
      connectionId,
      clientId,
      principal,
      clientCapabilities,
      supportsSampling,
      negotiatedVersion: LEGACY_HTTP_PROTOCOL_VERSIONS.at(-1),
      appSession,
      protocol: null,
      streams: new Map([['standalone', standaloneStream]]),
      activeRequests: new Set(),
      activeRequestMap: new Map(), // requestIdKey -> parentSamplingBinding
      samplingOutbound: new Map(), // requestIdKey(samplingId) -> pendingSamplingEntry
      lastActivityMonoMs: performance.now(),
      closed: false,
      expired: false,
      closing: null,
      touch() {
        this.lastActivityMonoMs = performance.now();
      },
      emitStandalone(notification) {
        if (this.closed) return;
        this.touch();
        standaloneStream.emitMessage(notification);
      },
    };

    // Wrap createContext via createLegacyProtocol when executor & createContext
    // are present so per-request HTTP reverse sampleMessage is injected cleanly
    // into RequestContext (contracts-m2 §8).
    if (typeof appSession.createContext === 'function' && appSession.executor) {
      const wrappedCreateContext = ctxOptions => {
        const reqKey = requestIdKey(ctxOptions?.requestId);
        const activeBinding = reqKey ? session.activeRequestMap.get(reqKey) : null;
        const sampleMessage = activeBinding?.sampleMessage ?? undefined;
        const nextOptions = sampleMessage
          ? { ...ctxOptions, sampleMessage }
          : ctxOptions;
        const context = appSession.createContext(nextOptions);
        if (sampleMessage) {
          context.sampleMessage = sampleMessage;
        }
        if (activeBinding && ctxOptions?.signal) {
          if (ctxOptions.signal.aborted) {
            activeBinding.abortPending('cancelled');
          } else {
            ctxOptions.signal.addEventListener('abort', () => activeBinding.abortPending('cancelled'), { once: true });
          }
        }
        return context;
      };
      session.protocol = createLegacyProtocol({
        ...appSession,
        createContext: wrappedCreateContext,
        supportedVersions: LEGACY_HTTP_PROTOCOL_VERSIONS,
      });
    } else {
      session.protocol = appSession.legacy;
    }

    let response;
    try {
      response = await session.protocol.handle(message, notification => session.emitStandalone(notification));
    } catch (error) {
      session.protocol?.close?.();
      await appSession.close().catch(() => {});
      throw error;
    }
    if (!response || response.error || !response.result?.protocolVersion) {
      session.protocol?.close?.();
      await appSession.close().catch(() => {});
      res.writeHead(400, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify(response ?? { jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Initialize failed.' } }));
      return;
    }

    session.negotiatedVersion = response.result.protocolVersion;
    sessions.set(sessionId, session);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'mcp-session-id': sessionId,
      'mcp-protocol-version': session.negotiatedVersion,
    });
    res.end(JSON.stringify(response));
  }

  async function handlePost(req, res, auth) {
    const accept = req.headers.accept;
    if (!acceptsMediaType(accept, 'application/json') || !acceptsMediaType(accept, 'text/event-stream')) {
      sendHttpJsonError(res, 406, -32000, 'Not Acceptable: Client must accept both application/json and text/event-stream.');
      return;
    }
    if (!isJsonMediaType(req.headers['content-type'])) {
      sendHttpJsonError(res, 415, -32000, 'Unsupported Media Type: Content-Type must be application/json.');
      return;
    }
    const rawBody = await readHttpBody(req, MAX_HTTP_BODY_BYTES);
    let message;
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
      message = JSON.parse(text);
    } catch {
      sendHttpJsonError(res, 400, -32700, 'Parse error: Invalid JSON.');
      return;
    }
    if (!isObject(message) || message.jsonrpc !== '2.0') {
      sendHttpJsonError(res, 400, -32600, 'Invalid Request: Expected a single JSON-RPC 2.0 object.');
      return;
    }

    const isInit = message.method === 'initialize' && Object.hasOwn(message, 'id');
    if (isInit) {
      await handleInitialize(req, res, message, auth);
      return;
    }

    const session = lookupSession(req, res, auth.clientId);
    if (!session) return;
    session.touch();

    const isNotification = typeof message.method === 'string' && !Object.hasOwn(message, 'id');
    const isClientResponse = !Object.hasOwn(message, 'method') && isRpcId(message.id) &&
      (Object.hasOwn(message, 'result') !== Object.hasOwn(message, 'error'));
    if (isClientResponse) {
      const respKey = requestIdKey(message.id);
      const pendingSampling = respKey ? session.samplingOutbound.get(respKey) : null;
      if (pendingSampling) {
        pendingSampling.settleResponse(message);
      } else {
        await session.protocol.handle(message, notification => session.emitStandalone(notification));
      }
      res.writeHead(202, {
        'cache-control': 'no-store',
        'mcp-session-id': session.sessionId,
        'mcp-protocol-version': session.negotiatedVersion,
      });
      res.end();
      return;
    }
    if (isNotification) {
      if (message.method === 'notifications/cancelled') {
        const cancelKey = requestIdKey(message.params?.requestId);
        const parentBinding = cancelKey ? session.activeRequestMap.get(cancelKey) : null;
        if (parentBinding) {
          parentBinding.abortPending('cancelled', { notifyClient: true });
        }
      }
      await session.protocol.handle(message, notification => session.emitStandalone(notification));
      res.writeHead(202, {
        'cache-control': 'no-store',
        'mcp-session-id': session.sessionId,
        'mcp-protocol-version': session.negotiatedVersion,
      });
      res.end();
      return;
    }

    if (typeof message.method !== 'string' || !Object.hasOwn(message, 'id') || !isRpcId(message.id)) {
      sendHttpJsonError(res, 400, -32600, 'Invalid JSON-RPC request.');
      return;
    }

    const streamId = `s-${randomBytes(8).toString('hex')}`;
    const stream = createReplayStream({
      streamId,
      maxEvents: boundedEvents,
      replayTtlMs: boundedReplayTtl,
      keepAliveMs: effectiveKeepAlive,
      standalone: false,
    });
    pruneSessionStreams(session, performance.now());
    session.streams.set(streamId, stream);
    openSseHeaders(res, session);
    stream.attach(res);
    if (session.negotiatedVersion >= '2025-11-25') {
      stream.emitPriming();
    }

    const isToolCall = message.method === 'tools/call';
    const startedMonoMs = isToolCall ? performance.now() : 0;
    const token = Symbol('req');
    const reqKey = requestIdKey(message.id);
    const parentBinding = createParentSamplingBinding(session, stream, message.id);
    const hadExistingKey = Boolean(reqKey && session.activeRequestMap.has(reqKey));
    if (reqKey && !hadExistingKey) {
      session.activeRequestMap.set(reqKey, parentBinding);
    }
    session.activeRequests.add(token);

    try {
      const response = await session.protocol.handle(message, event => {
        session.touch();
        stream.emitMessage(event);
      });
      if (isToolCall && recordCall) {
        recordCall({
          name: message.params?.name,
          result: response?.result,
          error: response?.error ? new Error(response.error.message) : undefined,
          context: { startedMonoMs },
        });
      }
      if (response && !session.closed) {
        stream.emitMessage(response);
      }
      stream.complete();
    } catch (error) {
      if (isToolCall && recordCall) {
        recordCall({
          name: message.params?.name,
          error,
          context: { startedMonoMs },
        });
      }
      if (!session.closed) {
        stream.emitMessage({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: error?.rpcCode ?? -32603, message: error?.message ?? String(error) },
        });
      }
      stream.complete();
    } finally {
      parentBinding.ended = true;
      parentBinding.abortPending('parent_ended', { notifyClient: true });
      if (reqKey && !hadExistingKey && session.activeRequestMap.get(reqKey) === parentBinding) {
        session.activeRequestMap.delete(reqKey);
      }
      session.activeRequests.delete(token);
      session.touch();
      if (session.expired && session.activeRequests.size === 0) {
        void closeSessionNow(session);
      }
    }
  }

  function handleGet(req, res, auth) {
    if (!acceptsMediaType(req.headers.accept, 'text/event-stream')) {
      sendHttpJsonError(res, 406, -32000, 'Not Acceptable: Client must accept text/event-stream.');
      return;
    }
    const session = lookupSession(req, res, auth.clientId);
    if (!session) return;
    session.touch();
    const nowMono = performance.now();
    pruneSessionStreams(session, nowMono);

    const rawLastEventId = req.headers['last-event-id'];
    if (rawLastEventId !== undefined) {
      if (Array.isArray(rawLastEventId)) {
        sendHttpJsonError(res, 400, -32600, 'Bad Request: Duplicate Last-Event-ID header.');
        return;
      }
      const trimmed = String(rawLastEventId).trim();
      const match = EVENT_ID_RE.exec(trimmed);
      if (!match) {
        sendHttpJsonError(res, 400, -32600, 'Bad Request: Invalid Last-Event-ID format.');
        return;
      }
      const streamId = match[1];
      const seq = Number(match[2]);
      const stream = session.streams.get(streamId);
      if (!stream) {
        sendHttpJsonError(res, 410, -32000, 'Gone: Replay cursor has expired or is no longer available.');
        return;
      }
      const tooOld = seq <= stream.expiredSeq || seq > stream.latestSeq;
      if (tooOld) {
        sendHttpJsonError(res, 410, -32000, 'Gone: Replay cursor is outside the retained event window.');
        return;
      }
      if (stream.activeRes && !stream.activeRes.writableEnded && !stream.activeRes.destroyed) {
        sendHttpJsonError(res, 409, -32000, 'Conflict: Stream already has an active SSE connection.');
        return;
      }
      openSseHeaders(res, session);
      stream.attach(res, { replayAfterSeq: seq });
      return;
    }

    const standalone = session.streams.get('standalone');
    if (standalone.activeRes && !standalone.activeRes.writableEnded && !standalone.activeRes.destroyed) {
      sendHttpJsonError(res, 409, -32000, 'Conflict: Only one standalone SSE stream is allowed per session.');
      return;
    }
    openSseHeaders(res, session);
    standalone.attach(res, { comment: 'connected' });
    if (session.negotiatedVersion >= '2025-11-25') {
      standalone.emitPriming();
    }
  }

  async function handleDelete(req, res, auth) {
    const session = lookupSession(req, res, auth.clientId);
    if (!session) return;
    await closeSessionNow(session);
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
  }

  return {
    async handleRequest(req, res, auth) {
      const method = String(req.method || '').toUpperCase();
      if (method === 'POST') return handlePost(req, res, auth);
      if (method === 'GET') return handleGet(req, res, auth);
      if (method === 'DELETE') return handleDelete(req, res, auth);
      sendHttpJsonError(res, 405, -32000, 'Method not allowed.', {
        headers: { allow: 'POST, GET, DELETE' },
      });
    },

    activeClientIds() {
      const ids = new Set();
      for (const session of sessions.values()) ids.add(session.clientId);
      for (const session of draining) ids.add(session.clientId);
      return [...ids];
    },

    async revokeClient(clientId) {
      const targets = [];
      for (const session of sessions.values()) {
        if (session.clientId === clientId) targets.push(session);
      }
      for (const session of draining) {
        if (session.clientId === clientId) targets.push(session);
      }
      await Promise.allSettled(targets.map(session => closeSessionNow(session)));
      return targets.length;
    },

    async close() {
      clearInterval(sweepTimer);
      const all = [...sessions.values(), ...draining];
      await Promise.allSettled(all.map(session => closeSessionNow(session)));
    },
  };
}
