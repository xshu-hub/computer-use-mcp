// JSON-RPC framing and version negotiation; no backend or host dependencies.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
export const BACKEND_PROTOCOL_VERSION = 1;
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2024-11-05','2025-03-26','2025-06-18','2025-11-25'
]);
export function negotiateProtocolVersion(requested, supportedVersions = SUPPORTED_PROTOCOL_VERSIONS) {
  return supportedVersions.includes(requested)
    ? requested : supportedVersions.at(-1);
}
export function validateRpcEnvelope(message) {
  if(!message||typeof message!=='object'||Array.isArray(message)||message.jsonrpc!=='2.0'||typeof message.method!=='string')return false;
  if(Object.hasOwn(message,'id')&&!isRpcId(message.id))return false;
  return true;
}

const isRpcId = id => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
export const REQUEST_CANCELLED = 'COMPUTER_USE_CANCELLED';

export const SAMPLING_UNAVAILABLE = 'WCU_SAMPLING_UNAVAILABLE';
export const SAMPLING_DENIED = 'WCU_SAMPLING_DENIED';
export const SAMPLING_TIMEOUT = 'WCU_SAMPLING_TIMEOUT';
export const samplingError = code => Object.assign(new Error(code), { code });
const DEFAULT_SAMPLING_TIMEOUT_MS = 120_000;
const SAMPLING_RETRY_GRACE_MS = 8_000;

export function samplingAbortError(reason) {
  if (reason?.code === SAMPLING_UNAVAILABLE) return samplingError(SAMPLING_UNAVAILABLE);
  return samplingError(reason?.name === 'TimeoutError' || reason?.code === SAMPLING_TIMEOUT
    ? SAMPLING_TIMEOUT : REQUEST_CANCELLED);
}

const isText = content => isObject(content) && content.type === 'text' && typeof content.text === 'string';

// Only the MCP wire format requires maxTokens. Host callbacks may omit it
// to let their model choose. Use the transport's full range in that case.
export const MAX_SAMPLING_TOKENS = 65536;
export function samplingParams({ messages, systemPrompt, maxTokens = MAX_SAMPLING_TOKENS } = {}) {
  if (!Array.isArray(messages) || !messages.length || !messages.every(message =>
    (message?.role === 'user' || message?.role === 'assistant') && isText(message.content)) ||
    !Number.isSafeInteger(maxTokens) || maxTokens < 1 ||
    (systemPrompt !== undefined && typeof systemPrompt !== 'string')) {
    throw samplingError(SAMPLING_UNAVAILABLE);
  }
  return { messages: messages.map(({ role, content }) => ({ role, content: { type: 'text', text: content.text } })),
    ...(systemPrompt === undefined ? {} : { systemPrompt }), maxTokens };
}

export function normalizeSamplingResult(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [result?.content];
  if (result?.role !== 'assistant' || !blocks.length || !blocks.every(isText) ||
      (result.model !== undefined && typeof result.model !== 'string')) {
    throw samplingError(SAMPLING_UNAVAILABLE);
  }
  return { role: 'assistant', content: { type: 'text', text: blocks.map(block => block.text).join('') },
    ...(result.model === undefined ? {} : { model: result.model }) };
}

export function samplingSignal(input, context, parent, timeoutMs) {
  const remaining = Number.isFinite(context?.deadlineMonoMs) ? context.deadlineMonoMs - performance.now() : timeoutMs;
  const ms = Math.max(0, Math.ceil(Math.min(remaining, timeoutMs)));
  return AbortSignal.any([parent, context?.signal, input?.signal,
    ms ? AbortSignal.timeout(ms) : AbortSignal.abort(samplingError(SAMPLING_TIMEOUT))].filter(Boolean));
}

const samplingStatePrefix = 'wcu-sampling-';
const roundTripMethods = new Set(['tools/call', 'resources/read', 'prompts/get']);
export const clientCapabilitiesOf = mcpReq =>
  mcpReq.envelope?.['io.modelcontextprotocol/clientCapabilities'] ?? mcpReq.envelope?.clientCapabilities;
const supportsSampling = mcpReq => {
  const capability = clientCapabilitiesOf(mcpReq)?.sampling;
  return capability && typeof capability === 'object' && !Array.isArray(capability);
};

// One instance per authenticated connection. The SDK ends each physical round
// at input_required. Keep the original execution suspended so a retry cannot
// re-dispatch work that ran before it requested a sample.
export function createModernSampling({ inputRequired, verifyRequestState, timeoutMs = DEFAULT_SAMPLING_TIMEOUT_MS }) {
  const parked = new Map();
  const running = new Set();
  let closed = false;

  function remove(token, entry) {
    clearTimeout(entry.expiry);
    parked.delete(token);
  }

  return {
    verify(state, sdkContext) {
      if (!state.startsWith(samplingStatePrefix)) return verifyRequestState?.(state, sdkContext);
      if (!parked.has(state)) throw samplingError(SAMPLING_UNAVAILABLE);
      return state;
    },
    cancel(id) {
      for (const entry of parked.values()) {
        if (entry.id === id) entry.controller.abort(samplingError(REQUEST_CANCELLED));
      }
    },
    reserves(id, state) {
      for (const [token, entry] of parked) {
        if (entry.id === id && token !== state) return true;
      }
      return false;
    },
    close() {
      closed = true;
      for (const controller of running) controller.abort(samplingError(REQUEST_CANCELLED));
      running.clear();
      for (const [token, entry] of parked) remove(token, entry);
    },
    async run(request, mcpReq, execute, buildInputRequired = inputRequired) {
      if (closed) throw samplingError(SAMPLING_UNAVAILABLE);
      const scope = { method: request.method, params: request.params };
      const state = mcpReq.requestState?.();
      if (typeof state === 'string' && state.startsWith(samplingStatePrefix)) {
        const entry = parked.get(state);
        if (!entry || !supportsSampling(mcpReq) || !isDeepStrictEqual(scope, entry.scope)) {
          throw samplingError(SAMPLING_UNAVAILABLE);
        }
        remove(state, entry);
        return entry.resume(mcpReq);
      }
      if (!roundTripMethods.has(request.method) || !supportsSampling(mcpReq) || typeof buildInputRequired?.createMessage !== 'function') {
        return execute(mcpReq);
      }

      const controller = new AbortController();
      running.add(controller);
      let round;
      let current = mcpReq;
      let completed;
      const attach = next => {
        round?.detach();
        current = next;
        const abort = () => controller.abort(next.signal.reason);
        if (next.signal.aborted) abort();
        else next.signal.addEventListener('abort', abort, { once: true });
        round = { offer: Promise.withResolvers(), detach: () => next.signal.removeEventListener('abort', abort) };
        return round;
      };
      async function finishRound(active) {
        let offered = false;
        try {
          const result = await Promise.race([active.offer.promise, completed]);
          offered = result.offered === true;
          return result.value;
        } finally {
          // The per-round transport can close immediately after handing off
          // input_required, even though the logical request is still active.
          active.detach();
          if (!offered) {
            running.delete(controller);
            controller.abort(samplingError(SAMPLING_UNAVAILABLE));
            const entry = parked.get(active.token);
            if (entry) remove(active.token, entry);
          }
        }
      }
      async function sampleMessage(input, context) {
        const signal = samplingSignal(input, context, controller.signal, timeoutMs);
        if (signal.aborted) throw samplingAbortError(signal.reason);
        if (round.token || parked.size >= 128) throw samplingError(SAMPLING_UNAVAILABLE);
        const token = samplingStatePrefix + randomUUID();
        const key = randomUUID();
        const value = buildInputRequired({ requestState: token, inputRequests: {
          [key]: buildInputRequired.createMessage(samplingParams(input)),
        } });
        const sample = Promise.withResolvers();
        const abort = () => {
          sample.reject(samplingAbortError(signal.reason));
          // A client already processing the offer can still collect the parent
          // result for one round after the sample expires.
          entry.expiry = setTimeout(() => {
            remove(token, entry);
            running.delete(controller);
            round.detach();
            controller.abort(samplingError(SAMPLING_UNAVAILABLE));
          }, SAMPLING_RETRY_GRACE_MS);
          entry.expiry.unref?.();
        };
        const entry = { id: mcpReq.id, scope: structuredClone(scope), controller, resume(next) {
          signal.removeEventListener('abort', abort);
          const active = attach(next);
          try {
            if (signal.aborted) throw samplingAbortError(signal.reason);
            const response = next.inputResponses?.[key];
            if (response?.action === 'cancel') throw samplingError(REQUEST_CANCELLED);
            if (response?.action === 'decline' || response === undefined && !next.droppedInputResponseKeys?.includes(key)) {
              throw samplingError(SAMPLING_DENIED);
            }
            sample.resolve(normalizeSamplingResult(response));
          } catch (error) { sample.reject(error); }
          return finishRound(active);
        } };
        round.token = token;
        parked.set(token, entry);
        signal.addEventListener('abort', abort, { once: true });
        round.offer.resolve({ offered: true, value });
        return sample.promise;
      }

      const firstRound = attach(mcpReq);
      completed = Promise.resolve().then(() => execute({
        ...mcpReq, signal: controller.signal, notify: notification => current.notify(notification),
      }, sampleMessage)).then(value => ({ value }));
      return finishRound(firstRound);
    },
  };
}

export function createLegacyProtocol({ executor, serverInfo, getInstructions, createContext, onCatalogChanged, manageDirectory,
  supportedVersions = SUPPORTED_PROTOCOL_VERSIONS, samplingTimeoutMs = DEFAULT_SAMPLING_TIMEOUT_MS }) {
  if (!Array.isArray(supportedVersions) || !supportedVersions.length ||
      Array.from(supportedVersions).some(version => typeof version !== 'string' || !version)) {
    throw new TypeError('supportedVersions must be a nonempty list of protocol versions');
  }
  const versions = [...supportedVersions];
  const pending = new Map();
  const outbound = new Map();
  let closed = false;
  let clientCapabilities = {};
  let unsubscribeDirectory;

  function elicit(params, notify, signal) {
    signal.throwIfAborted();
    const id = `wcu-elicitation-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const abort = () => {
        outbound.delete(id);
        notify({ method: 'notifications/cancelled', params: { requestId: id } });
        reject(signal.reason);
      };
      outbound.set(id, { complete: message => {
        signal.removeEventListener('abort', abort);
        if (message.error) reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
        else resolve(message.result);
      } });
      signal.addEventListener('abort', abort, { once: true });
      notify({ id, method: 'elicitation/create', params });
    });
  }

  async function sample(input, context, parent, notify) {
    const signal = samplingSignal(input, context, parent, samplingTimeoutMs);
    if (signal.aborted) throw samplingAbortError(signal.reason);
    const params = samplingParams(input);
    const id = `wcu-sampling-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const finish = () => {
        outbound.delete(id);
        signal.removeEventListener('abort', abort);
      };
      const unavailable = () => {
        finish();
        reject(samplingError(SAMPLING_UNAVAILABLE));
      };
      const abort = () => {
        finish();
        reject(samplingAbortError(signal.reason));
        try { Promise.resolve(notify({ method: 'notifications/cancelled', params: { requestId: id } })).catch(() => {}); }
        catch { /* The transport can already be closed. */ }
      };
      outbound.set(id, {
        invalid: unavailable,
        cancel() { finish(); reject(samplingError(REQUEST_CANCELLED)); },
        complete(message) {
          finish();
          try {
            if (Object.hasOwn(message, 'error')) {
              const { error } = message;
              if (!isObject(error) || !Number.isInteger(error.code) || typeof error.message !== 'string') {
                throw samplingError(SAMPLING_UNAVAILABLE);
              }
              if (error.code === -32800) throw samplingError(REQUEST_CANCELLED);
              throw samplingError(error.code === -32601 ? SAMPLING_UNAVAILABLE : SAMPLING_DENIED);
            }
            resolve(normalizeSamplingResult(message.result));
          } catch (error) { reject(error); }
        },
      });
      signal.addEventListener('abort', abort, { once: true });
      try { Promise.resolve(notify({ id, method: 'sampling/createMessage', params })).catch(unavailable); }
      catch { unavailable(); }
    });
  }

  async function handle(message, send) {
    if (closed) return null;
    if (isObject(message) && !Object.hasOwn(message, 'method') && isRpcId(message.id)) {
      const entry = outbound.get(message.id);
      if (message.jsonrpc === '2.0' && Object.hasOwn(message, 'result') !== Object.hasOwn(message, 'error')) {
        outbound.delete(message.id);
        entry?.complete(message);
        return null;
      }
      if (entry?.invalid) {
        entry.invalid();
        return null;
      }
    }
    if (!validateRpcEnvelope(message)) return rpcError(null, -32600, 'Invalid JSON-RPC request');
    const { id, method, params } = message;
    if (!Object.hasOwn(message, 'id')) {
      if (method === 'notifications/cancelled') {
        const controller = pending.get(params?.requestId);
        if (controller) controller.abort(samplingError(REQUEST_CANCELLED));
        else outbound.get(params?.requestId)?.cancel?.();
      }
      return null;
    }
    if (method.startsWith('notifications/')) return rpcError(id, -32601, 'Notifications do not take a request id.');
    if (params !== undefined && !isObject(params)) return rpcError(id, -32602, 'params must be an object');
    if (pending.has(id) || outbound.has(id)) return rpcError(id, -32600, 'Duplicate in-flight request id');
    const notify = message => send?.({ jsonrpc: '2.0', ...message });
    if (manageDirectory && method === 'tools/call' && params?.name === 'tools' &&
        params._meta === undefined && (params.arguments === undefined || isObject(params.arguments))) {
      return rpcResult(id, manageDirectory(params.arguments ?? {}, notify));
    }
    const controller = new AbortController();
    const lifetime = new AbortController();
    pending.set(id, controller);
    try {
      if (method === 'initialize') {
        const protocolVersion = negotiateProtocolVersion(params?.protocolVersion, versions);
        const instructions = getInstructions?.();
        unsubscribeDirectory?.();
        unsubscribeDirectory = onCatalogChanged?.(() => notify({ method: 'notifications/tools/list_changed' }));
        clientCapabilities = isObject(params?.capabilities) ? { ...params.capabilities } : {};
        if (protocolVersion < '2025-06-18') delete clientCapabilities.elicitation;
        return rpcResult(id, {
          protocolVersion, capabilities: { tools: { listChanged: true }, resources: {}, ...(executor.listPrompts ? { prompts: {} } : {}) }, serverInfo,
          ...(instructions === undefined ? {} : { instructions }),
        });
      }
      if (method === 'ping') return rpcResult(id, {});
      const signal = controller.signal;
      let context;
      const sampleMessage = typeof send === 'function' && isObject(clientCapabilities.sampling)
        ? input => sample(input, context, AbortSignal.any([signal, lifetime.signal]), notify) : undefined;
      context = createContext({ requestId: id, signal, notify, meta: params?._meta, clientCapabilities, sampleMessage,
        approvalInput: isObject(clientCapabilities.elicitation)
          ? { kind: 'elicitation', request: (input, { signal: approvalSignal, timeoutMs = 45000 } = {}) => {
            const signals = [signal, AbortSignal.timeout(timeoutMs)];
            if (approvalSignal) signals.push(approvalSignal);
            return elicit(input, notify, AbortSignal.any(signals));
          } } : undefined });
      if (method === 'tools/list') return rpcResult(id, { tools: executor.listTools(context) });
      if (method === 'tools/call') {
        return rpcResult(id, await executor.callTool(context, params?.name, params?.arguments === undefined ? {} : params.arguments));
      }
      if (method === 'resources/list') return rpcResult(id, executor.listResources(context));
      if (method === 'resources/read') return rpcResult(id, await executor.readResource(context, params?.uri));
      if (method === 'prompts/list' && executor.listPrompts) return rpcResult(id, executor.listPrompts(context));
      if (method === 'prompts/get' && executor.getPrompt) return rpcResult(id, await executor.getPrompt(context, params?.name, params?.arguments));
      return rpcError(id, -32601, `Method not found: ${method}`);
    } catch (error) {
      return rpcError(id, error?.rpcCode ?? -32603, error?.message ?? String(error));
    } finally {
      lifetime.abort(samplingError(SAMPLING_UNAVAILABLE));
      pending.delete(id);
    }
  }

  return { handle, close() {
    closed = true;
    unsubscribeDirectory?.();
    for (const controller of pending.values()) controller.abort(new Error(REQUEST_CANCELLED));
  } };
}

const MAX_HEADER_BYTES = 8192;

export class RpcFramer {
  constructor({onMessage,onError,maxBytes=16*1024*1024,allowHeaders=true}) {
    this.onMessage=onMessage;this.onError=onError;this.maxBytes=maxBytes;
    this.allowHeaders=allowHeaders;
    this.mode='line';
    this.parts=[];
    this.size=0;
    this.headers=null;
    this.headerSize=0;
    this.headerPrefix=0;
    this.remaining=0;
    this.discardLine=false;
    this.decoder=new TextDecoder('utf-8',{fatal:true});
  }
  parse(body) {
    try { this.onMessage(JSON.parse(this.decoder.decode(body)), this.mode); }
    catch(error) { this.onError(error); }
  }
  append(part) {
    if (part.length) { this.parts.push(part); this.size += part.length; }
  }
  take() {
    const body=this.parts.length===1 ? this.parts[0] : Buffer.concat(this.parts,this.size);
    this.parts=[];
    this.size=0;
    return body;
  }
  finishLine() {
    const line=this.take();
    if (this.headers!==null) {
      if (line.length===1 && line[0]===13) {
        const header=this.headers.join('\n');
        this.headers=null;
        this.headerSize=0;
        const lengths=[...header.matchAll(/^Content-Length:[ \t]*(\d+)[ \t]*\r$/gim)];
        const length=lengths.length===1 ? Number(lengths[0][1]) : NaN;
        if (!Number.isSafeInteger(length)||length<1||length>this.maxBytes) {
          this.onError(Error('Invalid MCP Content-Length'));
        } else { this.remaining=length; }
        return;
      }
      this.headerSize+=line.length+1;
      if (this.headerSize>MAX_HEADER_BYTES+2 || line.at(-1)!==13) {
        this.headers=null;
        this.headerSize=0;
        this.onError(Error('Invalid or oversized MCP headers'));
      } else { this.headers.push(line.toString('latin1')); }
      return;
    }
    if (line.length>this.maxBytes) {
      this.onError(Error('MCP message exceeds the size limit'));
      return;
    }
    this.mode='line';
    if (line.some(byte=>byte!==9 && byte!==13 && byte!==32)) this.parse(line);
  }
  push(chunk) {
    for (let offset=0;offset<chunk.length;) {
      if (this.remaining) {
        const count=Math.min(this.remaining,chunk.length-offset);
        this.append(chunk.subarray(offset,offset+count));
        offset+=count;
        this.remaining-=count;
        if (!this.remaining) this.parse(this.take());
        continue;
      }
      const newline=chunk.indexOf(10,offset);
      const end=newline===-1 ? chunk.length : newline;
      if (!this.discardLine) {
        if (this.allowHeaders && this.headers===null && this.headerPrefix>=0) {
          for(let index=offset;index<end;index++) {
            const byte=chunk[index];
            const letter=byte>=65&&byte<=90 || byte>=97&&byte<=122;
            if (letter || (this.headerPrefix>0 && (byte>=48&&byte<=57 || byte===45))) {
              this.headerPrefix++;
              continue;
            }
            if (byte===58 && this.headerPrefix>0) {
              this.headers=[];
              this.mode='headers';
            }
            this.headerPrefix=-1;
            break;
          }
        }
        const limit=this.headers!==null ? MAX_HEADER_BYTES+2-this.headerSize :
          this.allowHeaders && this.headerPrefix>=0 ? Math.max(this.maxBytes,MAX_HEADER_BYTES) : this.maxBytes;
        if (this.size+end-offset>limit) {
          const wasHeader=this.headers!==null;
          this.take();
          this.headers=null;
          this.headerSize=0;
          this.headerPrefix=0;
          if (wasHeader) {
            this.onError(Error('MCP headers exceed the size limit'));
            return;
          }
          this.discardLine=true;
          this.onError(Error('MCP message or headers exceed the size limit'));
        } else { this.append(chunk.subarray(offset,end)); }
      }
      if (newline===-1) break;
      offset=newline+1;
      if (this.discardLine) this.discardLine=false;
      else this.finishLine();
      if (this.headers===null) this.headerPrefix=0;
    }
  }
}
