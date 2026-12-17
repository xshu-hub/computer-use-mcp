import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { formatText, overlayStrings } from './overlay-strings.mjs';

export const SUMMARY_INTERVAL_MS = 10000;
export const SUMMARY_FIRST_DELAY_MS = 1500;
export const SUMMARY_TIMEOUT_MS = 8000;
export const SUMMARY_MAX_TOKENS = 192;
export const SUMMARY_INPUT_CHARS = 2400;
export const SUMMARY_HISTORY = 8;
export const SUMMARY_MAX_OUTPUT_CHARS = 240;

export const LLM_PROVIDERS = Object.freeze(['off', 'openai-compatible']);
export const LLM_DEFAULT_MAX_TOKENS = 512;
export const LLM_MIN_MAX_TOKENS = 1;
export const LLM_MAX_TOKENS_LIMIT = 4096;
export const LLM_DEFAULT_TIMEOUT_MS = 8000;
export const LLM_MIN_TIMEOUT_MS = 100;
export const LLM_MAX_TIMEOUT_MS = 30000;
export const LLM_MAX_MODEL_CHARS = 128;
export const LLM_MAX_RESPONSE_BYTES = 256 * 1024;
export const LLM_MAX_TEXT_CHARS = 32 * 1024;

export const LLM_ERROR_CODES = Object.freeze({
  CONFIG_INVALID: 'WCU_LLM_CONFIG_INVALID',
  UNAVAILABLE: 'WCU_LLM_UNAVAILABLE',
  SAMPLING_DENIED: 'WCU_SAMPLING_DENIED',
  SAMPLING_TIMEOUT: 'WCU_SAMPLING_TIMEOUT',
  SAMPLING_UNAVAILABLE: 'WCU_SAMPLING_UNAVAILABLE',
  CANCELLED: 'COMPUTER_USE_CANCELLED',
});

const NO_FALLBACK_CODES = new Set([
  LLM_ERROR_CODES.SAMPLING_DENIED,
  LLM_ERROR_CODES.CANCELLED,
]);

const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const STRICT_CONTROL_RE = /[\x00-\x1f\x7f]/;
const LITERAL_LOOPBACK_AUTHORITY_RE = /^(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/;
const ENDED = { done: 'summaryDone', stopped: 'summaryStopped', failed: 'summaryFailed' };

const clean = (text) => String(text ?? '').replace(CONTROL_CHAR_RE, '');

export function sanitizeModelText(raw) {
  if (raw === null || raw === undefined) return '';
  let text = String(raw).normalize('NFC').replace(CONTROL_CHAR_RE, '');
  if (!text) return '';
  text = text
    .replace(/data:image\/[^\s,;]+;base64,[A-Za-z0-9+/=_-]+/gi, '[redacted]')
    .replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s<>"']+/gi, (candidate) => {
      try {
        const url = new URL(candidate);
        url.username = '';
        url.password = '';
        url.search = '';
        url.hash = '';
        return url.href;
      } catch {
        return '[redacted]';
      }
    })
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '[redacted]')
    .replace(
      /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|session[_-]?id|x-api-key)\s*[:=]\s*\S+/gi,
      '[redacted]',
    )
    .replace(/\bwcu-(?:ref|del)-[A-Za-z0-9_-]+/gi, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,})\b/g, '[redacted]');
  return text;
}

const tail = (text, limit) => {
  const sanitized = sanitizeModelText(text).trim();
  return sanitized.length > limit ? '…' + sanitized.slice(-(limit - 1)) : sanitized;
};

export const isEnded = (progress) => Object.hasOwn(ENDED, progress?.status ?? '');

function createLlmError(code, message, { retryable = false, noFallback = false, details } = {}) {
  return Object.assign(new Error(`${code}: ${message}`), {
    code,
    retryable: Boolean(retryable),
    ...(noFallback ? { noFallback: true } : {}),
    ...(details ? { details } : {}),
  });
}

function extractErrorCode(error) {
  if (!error) return null;
  if (typeof error.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(error.code)) return error.code;
  const match = /^(?:Error:\s*)?([A-Z][A-Z0-9_]{2,60})\b/.exec(String(error.message ?? error));
  return match?.[1] ?? null;
}

export function isNoFallbackError(error) {
  if (!error) return false;
  if (error.noFallback === true) return true;
  const code = extractErrorCode(error);
  return code !== null && NO_FALLBACK_CODES.has(code);
}

export function normalizeLlmError(error, fallbackCode = LLM_ERROR_CODES.UNAVAILABLE) {
  const code = extractErrorCode(error);
  if (code === LLM_ERROR_CODES.SAMPLING_DENIED) {
    return createLlmError(LLM_ERROR_CODES.SAMPLING_DENIED, 'Client denied sampling request.', {
      retryable: false,
      noFallback: true,
      details: { category: 'denied' },
    });
  }
  if (code === LLM_ERROR_CODES.CANCELLED) {
    return createLlmError(LLM_ERROR_CODES.CANCELLED, 'Request was cancelled.', {
      retryable: false,
      noFallback: true,
      details: { category: 'cancelled' },
    });
  }
  if (code === LLM_ERROR_CODES.SAMPLING_TIMEOUT) {
    return createLlmError(LLM_ERROR_CODES.SAMPLING_TIMEOUT, 'Sampling request timed out.', {
      retryable: true,
      details: { category: 'timeout' },
    });
  }
  if (code === LLM_ERROR_CODES.SAMPLING_UNAVAILABLE) {
    return createLlmError(LLM_ERROR_CODES.SAMPLING_UNAVAILABLE, 'Sampling is unavailable for this request.', {
      retryable: false,
      details: error?.details && typeof error.details === 'object' ? error.details : { category: 'unavailable' },
    });
  }
  if (code === LLM_ERROR_CODES.CONFIG_INVALID) {
    return createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'Invalid LLM configuration.', {
      retryable: false,
      details: error?.details && typeof error.details === 'object' ? error.details : { category: 'config_invalid' },
    });
  }
  if (code === LLM_ERROR_CODES.UNAVAILABLE) {
    return createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM provider is unavailable.', {
      retryable: Boolean(error?.retryable),
      details: error?.details && typeof error.details === 'object' ? error.details : { category: 'unavailable' },
    });
  }
  return createLlmError(fallbackCode, 'Model provider is unavailable.', {
    retryable: fallbackCode === LLM_ERROR_CODES.SAMPLING_TIMEOUT,
    details: { category: 'unavailable' },
  });
}

// Only literal 127.0.0.1 and [::1] qualify as loopback endpoints.
export function isLiteralLoopbackEndpoint(rawEndpoint) {
  if (typeof rawEndpoint !== 'string') return false;
  const trimmed = rawEndpoint.trim();
  if (!trimmed || STRICT_CONTROL_RE.test(trimmed) || /\s/.test(trimmed)) return false;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(trimmed)?.[1] ?? '';
  if (!LITERAL_LOOPBACK_AUTHORITY_RE.test(authority)) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]' || parsed.hostname === '::1';
}

export function validateLlmConfig(rawConfig) {
  if (rawConfig === null || rawConfig === undefined) {
    return { enabled: false, provider: 'off' };
  }
  if (typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM configuration must be an object.', {
      details: { category: 'invalid_shape' },
    });
  }

  const rawProvider = rawConfig.provider;
  const hasEndpointOrModel = Boolean(
    (typeof rawConfig.endpoint === 'string' && rawConfig.endpoint.trim()) ||
    (typeof rawConfig.model === 'string' && rawConfig.model.trim()),
  );

  let provider;
  if (rawProvider === undefined || rawProvider === '') {
    if (!hasEndpointOrModel) return { enabled: false, provider: 'off' };
    provider = 'openai-compatible';
  } else if (rawProvider === 'off') {
    return { enabled: false, provider: 'off' };
  } else if (rawProvider === 'openai-compatible' || rawProvider === 'http') {
    provider = 'openai-compatible';
  } else {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'Unsupported LLM provider.', {
      details: { category: 'invalid_provider' },
    });
  }

  const endpoint = typeof rawConfig.endpoint === 'string' ? rawConfig.endpoint.trim() : '';
  if (!endpoint || STRICT_CONTROL_RE.test(endpoint) || /\s/.test(endpoint)) {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM endpoint must be a valid URL.', {
      details: { category: 'invalid_endpoint' },
    });
  }
  if (endpoint.includes('?') || endpoint.includes('#')) {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM endpoint must not contain query or fragment.', {
      details: { category: 'invalid_endpoint' },
    });
  }
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM endpoint is not a valid URL.', {
      details: { category: 'invalid_endpoint' },
    });
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM endpoint must not contain userinfo.', {
      details: { category: 'invalid_endpoint' },
    });
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM endpoint must not contain query or fragment.', {
      details: { category: 'invalid_endpoint' },
    });
  }
  const loopback = isLiteralLoopbackEndpoint(endpoint);
  if (parsed.protocol === 'http:') {
    if (!loopback) {
      throw createLlmError(
        LLM_ERROR_CODES.CONFIG_INVALID,
        'HTTP LLM endpoints are only permitted on literal loopback 127.0.0.1 or [::1].',
        { details: { category: 'insecure_endpoint' } },
      );
    }
  } else if (parsed.protocol !== 'https:') {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM endpoint must use HTTPS (or loopback HTTP).', {
      details: { category: 'invalid_endpoint' },
    });
  }

  const model = typeof rawConfig.model === 'string' ? rawConfig.model.trim() : '';
  if (!model || [...model].length > LLM_MAX_MODEL_CHARS || STRICT_CONTROL_RE.test(model)) {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM model must be 1–128 characters.', {
      details: { category: 'invalid_model' },
    });
  }

  const maxTokens = rawConfig.maxTokens === undefined ? LLM_DEFAULT_MAX_TOKENS : rawConfig.maxTokens;
  if (!Number.isSafeInteger(maxTokens) || maxTokens < LLM_MIN_MAX_TOKENS || maxTokens > LLM_MAX_TOKENS_LIMIT) {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM maxTokens must be an integer between 1 and 4096.', {
      details: { category: 'invalid_max_tokens' },
    });
  }

  const timeoutMs = rawConfig.timeoutMs === undefined ? LLM_DEFAULT_TIMEOUT_MS : rawConfig.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < LLM_MIN_TIMEOUT_MS || timeoutMs > LLM_MAX_TIMEOUT_MS) {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM timeoutMs must be an integer between 100 and 30000.', {
      details: { category: 'invalid_timeout' },
    });
  }

  const hasGetCredential = rawConfig.getCredential !== undefined && rawConfig.getCredential !== null;
  if (hasGetCredential && typeof rawConfig.getCredential !== 'function') {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM getCredential must be a function.', {
      details: { category: 'invalid_credential' },
    });
  }
  const hasApiKey = rawConfig.apiKey !== undefined && rawConfig.apiKey !== null;
  if (hasApiKey && typeof rawConfig.apiKey !== 'string') {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM apiKey must be a string.', {
      details: { category: 'invalid_credential' },
    });
  }

  const staticApiKey = hasApiKey ? rawConfig.apiKey.trim() : '';
  if (hasApiKey && STRICT_CONTROL_RE.test(staticApiKey)) {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM credential contains invalid characters.', {
      details: { category: 'invalid_credential' },
    });
  }
  if (!loopback && !hasGetCredential && !staticApiKey) {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'Remote HTTPS LLM endpoint requires a non-empty credential.', {
      details: { category: 'missing_credential' },
    });
  }

  const getCredential = hasGetCredential
    ? rawConfig.getCredential
    : () => staticApiKey;

  return {
    enabled: true,
    provider,
    endpoint,
    loopback,
    model,
    maxTokens,
    timeoutMs,
    getCredential,
  };
}

async function resolveValidatedCredential(config) {
  let raw;
  try {
    raw = await config.getCredential();
  } catch {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM credential could not be resolved.', {
      details: { category: 'credential_unavailable' },
    });
  }
  if (raw === null || raw === undefined) raw = '';
  if (typeof raw !== 'string') {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'Resolved LLM credential must be a string.', {
      details: { category: 'invalid_credential' },
    });
  }
  const credential = raw.trim();
  if (STRICT_CONTROL_RE.test(credential)) {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'Resolved LLM credential contains invalid characters.', {
      details: { category: 'invalid_credential' },
    });
  }
  if (!config.loopback && !credential) {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'Remote HTTPS LLM endpoint requires a non-empty credential.', {
      details: { category: 'missing_credential' },
    });
  }
  return credential;
}

function normalizeHttpMessages(systemPrompt, messages) {
  const out = [];
  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    out.push({ role: 'system', content: sanitizeModelText(systemPrompt) });
  }
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    const text = typeof msg.content === 'string'
      ? msg.content
      : msg.content?.type === 'text' && typeof msg.content.text === 'string'
        ? msg.content.text
        : '';
    if (!text) continue;
    out.push({ role, content: sanitizeModelText(text) });
  }
  return out;
}

function extractStrictTextContent(content) {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    if (content.type === 'text' && typeof content.text === 'string') return content.text;
    return null;
  }
  if (Array.isArray(content) && content.length > 0) {
    const parts = [];
    for (const part of content) {
      if (!part || typeof part !== 'object' || part.type !== 'text' || typeof part.text !== 'string') {
        return null;
      }
      parts.push(part.text);
    }
    return parts.join('');
  }
  return null;
}

async function readBoundedResponseText(response, maxBytes) {
  const rawLength = response.headers?.get?.('content-length');
  if (rawLength !== null && rawLength !== undefined && rawLength !== '') {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM response exceeded maximum size.', {
        retryable: false,
        details: { category: 'response_too_large' },
      });
    }
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const buf = value instanceof Uint8Array ? value : Buffer.from(value);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM response exceeded maximum size.', {
            retryable: false,
            details: { category: 'response_too_large' },
          });
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  }
  if (typeof response.text === 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM response exceeded maximum size.', {
        retryable: false,
        details: { category: 'response_too_large' },
      });
    }
    return text;
  }
  if (typeof response.json === 'function') {
    const data = await response.json();
    const serialized = JSON.stringify(data);
    if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
      throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM response exceeded maximum size.', {
        retryable: false,
        details: { category: 'response_too_large' },
      });
    }
    return serialized;
  }
  throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM response body could not be read.', {
    retryable: false,
    details: { category: 'invalid_response' },
  });
}

function classifyHttpStatus(status) {
  if (status === 401 || status === 403) return { category: 'auth_error', retryable: false };
  if (status === 429) return { category: 'rate_limited', retryable: true };
  if (status >= 500) return { category: 'provider_error', retryable: true };
  return { category: 'http_error', retryable: false };
}

export function isDeepSeekReviewModel(config) {
  return new URL(config.endpoint).origin === 'https://api.deepseek.com' &&
    /^deepseek-(?:flash|v4-flash|v4-pro)$/.test(config.model);
}

export function createHttpLlmClient(
  llmConfig,
  {
    fetchImpl = fetch,
    maxResponseBytes = LLM_MAX_RESPONSE_BYTES,
    maxTextChars = LLM_MAX_TEXT_CHARS,
    nowMono = () => performance.now(),
  } = {},
) {
  const validated = validateLlmConfig(llmConfig);
  if (!validated.enabled) {
    throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'LLM provider is disabled.', {
      details: { category: 'provider_off' },
    });
  }
  const boundResponseBytes = Number.isSafeInteger(maxResponseBytes) && maxResponseBytes > 0
    ? Math.min(maxResponseBytes, LLM_MAX_RESPONSE_BYTES)
    : LLM_MAX_RESPONSE_BYTES;
  const boundTextChars = Number.isSafeInteger(maxTextChars) && maxTextChars > 0
    ? Math.min(maxTextChars, LLM_MAX_TEXT_CHARS)
    : LLM_MAX_TEXT_CHARS;

  async function complete({
    review = false,
    systemPrompt = '',
    messages = [],
    maxTokens,
    timeoutMs,
    deadlineMonoMs,
    signal,
    maxResponseBytes: callResponseBytes,
    maxTextChars: callTextChars,
  } = {}) {
    if (signal?.aborted) {
      throw createLlmError(LLM_ERROR_CODES.CANCELLED, 'LLM request was cancelled.', {
        retryable: false,
        noFallback: true,
        details: { category: 'cancelled' },
      });
    }

    const effectiveMaxTokens = Math.max(
      LLM_MIN_MAX_TOKENS,
      Math.min(
        validated.maxTokens,
        Number.isSafeInteger(maxTokens) && maxTokens > 0 ? maxTokens : validated.maxTokens,
      ),
    );
    let effectiveTimeoutMs = Math.min(
      validated.timeoutMs,
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : validated.timeoutMs,
    );
    if (Number.isFinite(deadlineMonoMs)) {
      const remainingMs = Math.floor(deadlineMonoMs - nowMono());
      if (remainingMs <= 0) {
        throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM request deadline expired.', {
          retryable: true,
          details: { category: 'timeout' },
        });
      }
      effectiveTimeoutMs = Math.min(effectiveTimeoutMs, remainingMs);
    }
    const maxBytes = Number.isSafeInteger(callResponseBytes) && callResponseBytes > 0
      ? Math.min(callResponseBytes, boundResponseBytes)
      : boundResponseBytes;
    const maxChars = Number.isSafeInteger(callTextChars) && callTextChars > 0
      ? Math.min(callTextChars, boundTextChars)
      : boundTextChars;

    const credential = await resolveValidatedCredential(validated);
    if (signal?.aborted) {
      throw createLlmError(LLM_ERROR_CODES.CANCELLED, 'LLM request was cancelled.', {
        retryable: false,
        noFallback: true,
        details: { category: 'cancelled' },
      });
    }

    const reqHeaders = {
      'content-type': 'application/json',
      accept: 'application/json',
    };
    if (credential) {
      reqHeaders.authorization = `Bearer ${credential}`;
    }

    const deepSeekReview = review && isDeepSeekReviewModel(validated);
    const body = JSON.stringify({
      model: validated.model,
      // Review output and reasoning share the provider’s allowance.
      ...(!review ? { max_tokens: effectiveMaxTokens } : {}),
      ...(deepSeekReview ? { thinking: { type: 'enabled' }, reasoning_effort: 'high' } : {}),
      messages: normalizeHttpMessages(systemPrompt, messages),
    });

    const controller = new AbortController();
    let abortCause = null;
    const onCallerAbort = () => {
      abortCause = 'cancelled';
      controller.abort();
    };
    signal?.addEventListener?.('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      if (!abortCause) abortCause = 'timeout';
      controller.abort();
    }, Math.max(1, effectiveTimeoutMs));
    timer.unref?.();

    let response;
    try {
      response = await fetchImpl(validated.endpoint, {
        method: 'POST',
        headers: reqHeaders,
        body,
        signal: controller.signal,
        redirect: 'manual',
      });
    } catch (error) {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onCallerAbort);
      if (abortCause === 'cancelled' || signal?.aborted) {
        throw createLlmError(LLM_ERROR_CODES.CANCELLED, 'LLM request was cancelled.', {
          retryable: false,
          noFallback: true,
          details: { category: 'cancelled' },
        });
      }
      if (abortCause === 'timeout') {
        throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM request timed out.', {
          retryable: true,
          details: { category: 'timeout' },
        });
      }
      const existingCode = extractErrorCode(error);
      if (existingCode === LLM_ERROR_CODES.CONFIG_INVALID) throw error;
      throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM network request failed.', {
        retryable: true,
        details: { category: 'network_error' },
      });
    }

    try {
      if (abortCause === 'cancelled' || signal?.aborted) {
        await response.body?.cancel?.().catch(() => {});
        throw createLlmError(LLM_ERROR_CODES.CANCELLED, 'LLM request was cancelled.', {
          retryable: false,
          noFallback: true,
          details: { category: 'cancelled' },
        });
      }
      if (abortCause === 'timeout') {
        await response.body?.cancel?.().catch(() => {});
        throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM request timed out.', {
          retryable: true,
          details: { category: 'timeout' },
        });
      }
      if (response.redirected === true || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel?.().catch(() => {});
        throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM redirects are forbidden.', {
          retryable: false,
          details: { category: 'redirect_rejected', status: response.status },
        });
      }
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        const { category, retryable } = classifyHttpStatus(response.status);
        throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, `LLM request failed (${category}).`, {
          retryable,
          details: { category, status: response.status },
        });
      }

      const rawText = review ? await response.text() : await readBoundedResponseText(response, maxBytes);
      if (abortCause === 'cancelled' || signal?.aborted) {
        throw createLlmError(LLM_ERROR_CODES.CANCELLED, 'LLM request was cancelled.', {
          retryable: false,
          noFallback: true,
          details: { category: 'cancelled' },
        });
      }
      if (abortCause === 'timeout') {
        throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM request timed out.', {
          retryable: true,
          details: { category: 'timeout' },
        });
      }

      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM returned invalid JSON.', {
          retryable: false,
          details: { category: 'invalid_response' },
        });
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM returned an invalid payload.', {
          retryable: false,
          details: { category: 'invalid_response' },
        });
      }

      let extracted = null;
      const choice = Array.isArray(data.choices) ? data.choices[0] : null;
      if (choice && typeof choice === 'object') {
        if (choice.message && typeof choice.message === 'object' && choice.message.content !== undefined) {
          extracted = extractStrictTextContent(choice.message.content);
        } else if (typeof choice.text === 'string') {
          extracted = choice.text;
        }
      } else if (typeof data.output_text === 'string') {
        extracted = data.output_text;
      }

      if (review && choice?.finish_reason === 'length') {
        return { text: '', model: validated.model, truncated: true };
      }
      if (typeof extracted !== 'string') {
        throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM did not return a text response.', {
          retryable: false,
          details: { category: 'non_text_response' },
        });
      }
      if (!review && extracted.length > maxChars) {
        throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM response text exceeded maximum size.', {
          retryable: false,
          details: { category: 'response_too_large' },
        });
      }
      if (!clean(extracted).trim()) {
        throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM returned an empty response.', {
          retryable: false,
          details: { category: 'empty_response' },
        });
      }

      return {
        text: extracted,
        model: typeof data.model === 'string' && data.model ? data.model : validated.model,
      };
    } catch (error) {
      if (abortCause === 'cancelled' || signal?.aborted) {
        throw createLlmError(LLM_ERROR_CODES.CANCELLED, 'LLM request was cancelled.', {
          retryable: false,
          noFallback: true,
          details: { category: 'cancelled' },
        });
      }
      if (abortCause === 'timeout') {
        throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM request timed out.', {
          retryable: true,
          details: { category: 'timeout' },
        });
      }
      if (extractErrorCode(error)) throw error;
      throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'LLM response processing failed.', {
        retryable: false,
        details: { category: 'invalid_response' },
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onCallerAbort);
    }
  }

  complete.config = Object.freeze({
    provider: validated.provider,
    endpoint: validated.endpoint,
    loopback: validated.loopback,
    model: validated.model,
    maxTokens: validated.maxTokens,
    timeoutMs: validated.timeoutMs,
  });
  return complete;
}

function normalizeScopeSession(raw) {
  if (raw === undefined || raw === null || raw === '' || raw === 'default') return null;
  return String(raw);
}

// Restrict Sampling to the associated request.
// - Binds strictly to one authenticated (principal, connectionId, browserSession, typed requestId).
// - Invalidates immediately when the parent request ends or aborts.
// - Bounds timeout to min(parentRemainingMs, budgetMs) via local monotonic clock.
// - Accepts text-only assistant content and preserves denial/cancellation error codes.
export function createScopedSampler(requestContext, { nowMono = () => performance.now() } = {}) {
  if (!requestContext || typeof requestContext.sampleMessage !== 'function') return null;
  const sampleMessage = requestContext.sampleMessage;
  const boundPrincipal = typeof requestContext.principal === 'string' && requestContext.principal.trim()
    ? requestContext.principal.trim()
    : null;
  const boundConnectionId = typeof requestContext.connectionId === 'string' && requestContext.connectionId.trim()
    ? requestContext.connectionId.trim()
    : null;
  const boundBrowserSession = normalizeScopeSession(requestContext.browserSession);
  const hasRequestId = requestContext.requestId !== undefined;
  const boundRequestIdType = typeof requestContext.requestId;
  const boundRequestIdValue = requestContext.requestId;
  const parentSignal = requestContext.signal ?? null;
  const parentDeadlineMonoMs = Number.isFinite(requestContext.deadlineMonoMs)
    ? requestContext.deadlineMonoMs
    : Infinity;

  let active = !parentSignal?.aborted;
  let denied = false;
  let used = false;
  const inFlight = new Set();

  const onParentAbort = () => {
    active = false;
    for (const item of inFlight) {
      if (!item.abortCause) item.abortCause = 'cancelled';
      item.controller.abort();
    }
  };
  if (parentSignal && !parentSignal.aborted) {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  function end() {
    active = false;
    parentSignal?.removeEventListener?.('abort', onParentAbort);
    for (const item of inFlight) {
      if (!item.abortCause) item.abortCause = 'ended';
      item.controller.abort();
    }
    inFlight.clear();
  }

  function matchesScope(expectedScope) {
    if (!expectedScope || typeof expectedScope !== 'object') return true;
    if (boundPrincipal !== null && expectedScope.principal !== undefined && expectedScope.principal !== boundPrincipal) {
      return false;
    }
    if (boundConnectionId !== null && expectedScope.connectionId !== undefined && expectedScope.connectionId !== boundConnectionId) {
      return false;
    }
    if (expectedScope.browserSession !== undefined && normalizeScopeSession(expectedScope.browserSession) !== boundBrowserSession) {
      return false;
    }
    if (hasRequestId && expectedScope.requestId !== undefined) {
      if (typeof expectedScope.requestId !== boundRequestIdType || expectedScope.requestId !== boundRequestIdValue) {
        return false;
      }
    }
    return true;
  }

  function remainingParentMs() {
    if (!Number.isFinite(parentDeadlineMonoMs)) return Infinity;
    return Math.floor(parentDeadlineMonoMs - nowMono());
  }

  function isAlive(expectedScope = null) {
    if (!active || denied || parentSignal?.aborted) return false;
    if (remainingParentMs() <= 0) return false;
    if (expectedScope && !matchesScope(expectedScope)) return false;
    return true;
  }

  async function sample({
    systemPrompt,
    messages,
    review = false,
    maxTokens = SUMMARY_MAX_TOKENS,
    timeoutMs = SUMMARY_TIMEOUT_MS,
    deadlineMonoMs,
    signal,
    expectedScope,
    maxTextChars = LLM_MAX_TEXT_CHARS,
  } = {}) {
    if (expectedScope && !matchesScope(expectedScope)) {
      throw createLlmError(LLM_ERROR_CODES.SAMPLING_UNAVAILABLE, 'Sampling handle does not match caller scope.', {
        retryable: false,
        details: { category: 'scope_mismatch' },
      });
    }
    if (denied) {
      throw createLlmError(LLM_ERROR_CODES.SAMPLING_DENIED, 'Client denied sampling for this request.', {
        retryable: false,
        noFallback: true,
        details: { category: 'denied' },
      });
    }
    if (parentSignal?.aborted || signal?.aborted) {
      throw createLlmError(LLM_ERROR_CODES.CANCELLED, 'Sampling request was cancelled.', {
        retryable: false,
        noFallback: true,
        details: { category: 'cancelled' },
      });
    }
    if (!active) {
      throw createLlmError(LLM_ERROR_CODES.SAMPLING_UNAVAILABLE, 'Parent request has already ended.', {
        retryable: false,
        details: { category: 'parent_request_ended' },
      });
    }

    const parentRem = remainingParentMs();
    if (parentRem <= 0) {
      throw createLlmError(LLM_ERROR_CODES.SAMPLING_TIMEOUT, 'Parent request deadline expired.', {
        retryable: false,
        details: { category: 'parent_deadline_expired' },
      });
    }
    const callDeadlineRem = Number.isFinite(deadlineMonoMs) ? Math.floor(deadlineMonoMs - nowMono()) : Infinity;
    if (callDeadlineRem <= 0) {
      throw createLlmError(LLM_ERROR_CODES.SAMPLING_TIMEOUT, 'Sampling budget deadline expired.', {
        retryable: true,
        details: { category: 'timeout' },
      });
    }
    const budgetRem = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : Infinity;
    const effectiveTimeoutMs = Math.min(parentRem, callDeadlineRem, budgetRem);
    if (effectiveTimeoutMs <= 0) {
      throw createLlmError(LLM_ERROR_CODES.SAMPLING_TIMEOUT, 'Sampling budget expired.', {
        retryable: true,
        details: { category: 'timeout' },
      });
    }

    const sanitizedMessages = (Array.isArray(messages) ? messages : [])
      .map((msg) => {
        if (!msg || typeof msg !== 'object') return null;
        const role = msg.role === 'assistant' ? 'assistant' : 'user';
        const text = typeof msg.content === 'string'
          ? msg.content
          : msg.content?.type === 'text' && typeof msg.content.text === 'string'
            ? msg.content.text
            : '';
        if (!text) return null;
        return { role, content: { type: 'text', text: sanitizeModelText(text) } };
      })
      .filter(Boolean);

    const controller = new AbortController();
    const ticket = { controller, abortCause: null };
    used = true;
    inFlight.add(ticket);

    const onCallerAbort = () => {
      if (!ticket.abortCause) ticket.abortCause = 'cancelled';
      controller.abort();
    };
    signal?.addEventListener?.('abort', onCallerAbort, { once: true });

    let timer;
    if (Number.isFinite(effectiveTimeoutMs)) {
      timer = setTimeout(() => {
        if (!ticket.abortCause) ticket.abortCause = 'timeout';
        controller.abort();
      }, Math.max(1, effectiveTimeoutMs));
      timer.unref?.();
    }

    const abortedPromise = new Promise((_, reject) => {
      controller.signal.addEventListener(
        'abort',
        () => {
          if (ticket.abortCause === 'cancelled') {
            reject(createLlmError(LLM_ERROR_CODES.CANCELLED, 'Sampling request was cancelled.', {
              retryable: false,
              noFallback: true,
              details: { category: 'cancelled' },
            }));
          } else if (ticket.abortCause === 'timeout') {
            reject(createLlmError(LLM_ERROR_CODES.SAMPLING_TIMEOUT, 'Sampling request timed out.', {
              retryable: true,
              details: { category: 'timeout' },
            }));
          } else {
            reject(createLlmError(LLM_ERROR_CODES.SAMPLING_UNAVAILABLE, 'Parent request ended before sampling completed.', {
              retryable: false,
              details: { category: 'parent_request_ended' },
            }));
          }
        },
        { once: true },
      );
    });

    try {
      const payload = {
        ...(typeof systemPrompt === 'string' && systemPrompt.trim() ? { systemPrompt: sanitizeModelText(systemPrompt) } : {}),
        messages: sanitizedMessages,
        // MCP requires maxTokens. Use the full range supported by both transports for review.
        maxTokens: review ? 65536 : Math.max(1, Math.min(LLM_MAX_TOKENS_LIMIT, Math.trunc(maxTokens))),
        signal: controller.signal,
      };
      const result = await Promise.race([
        Promise.resolve().then(() => sampleMessage(payload)),
        abortedPromise,
      ]);

      if (ticket.abortCause === 'cancelled' || parentSignal?.aborted || signal?.aborted) {
        throw createLlmError(LLM_ERROR_CODES.CANCELLED, 'Sampling request was cancelled.', {
          retryable: false,
          noFallback: true,
          details: { category: 'cancelled' },
        });
      }
      if (ticket.abortCause === 'timeout') {
        throw createLlmError(LLM_ERROR_CODES.SAMPLING_TIMEOUT, 'Sampling request timed out.', {
          retryable: true,
          details: { category: 'timeout' },
        });
      }
      if (!active) {
        throw createLlmError(LLM_ERROR_CODES.SAMPLING_UNAVAILABLE, 'Parent request ended before sampling result arrived.', {
          retryable: false,
          details: { category: 'parent_request_ended' },
        });
      }

      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw createLlmError(LLM_ERROR_CODES.SAMPLING_UNAVAILABLE, 'Sampling returned a non-object response.', {
          retryable: false,
          details: { category: 'non_text_response' },
        });
      }
      if (result.role !== undefined && result.role !== 'assistant') {
        throw createLlmError(LLM_ERROR_CODES.SAMPLING_UNAVAILABLE, 'Sampling response role must be assistant.', {
          retryable: false,
          details: { category: 'invalid_response' },
        });
      }
      if (review && result.stopReason === 'maxTokens') {
        throw createLlmError(LLM_ERROR_CODES.SAMPLING_UNAVAILABLE, 'Client truncated the review.', {
          retryable: true, details: { category: 'truncated' },
        });
      }
      const extracted = extractStrictTextContent(result.content);
      if (typeof extracted !== 'string') {
        throw createLlmError(LLM_ERROR_CODES.SAMPLING_UNAVAILABLE, 'Sampling accepts text-only responses.', {
          retryable: false,
          details: { category: 'non_text_response' },
        });
      }
      if (!review && extracted.length > maxTextChars) {
        throw createLlmError(LLM_ERROR_CODES.SAMPLING_UNAVAILABLE, 'Sampling response exceeded maximum text size.', {
          retryable: false,
          details: { category: 'response_too_large' },
        });
      }
      if (!clean(extracted).trim()) {
        throw createLlmError(LLM_ERROR_CODES.SAMPLING_UNAVAILABLE, 'Sampling returned an empty text response.', {
          retryable: false,
          details: { category: 'empty_response' },
        });
      }

      return {
        role: 'assistant',
        content: { type: 'text', text: extracted },
        ...(typeof result.model === 'string' && result.model ? { model: result.model } : {}),
      };
    } catch (error) {
      const code = extractErrorCode(error);
      if (code === LLM_ERROR_CODES.SAMPLING_DENIED) {
        denied = true;
        throw createLlmError(LLM_ERROR_CODES.SAMPLING_DENIED, 'Client denied sampling request.', {
          retryable: false,
          noFallback: true,
          details: { category: 'denied' },
        });
      }
      if (code === LLM_ERROR_CODES.CANCELLED || ticket.abortCause === 'cancelled' || parentSignal?.aborted || signal?.aborted) {
        throw createLlmError(LLM_ERROR_CODES.CANCELLED, 'Sampling request was cancelled.', {
          retryable: false,
          noFallback: true,
          details: { category: 'cancelled' },
        });
      }
      if (code === LLM_ERROR_CODES.SAMPLING_TIMEOUT || ticket.abortCause === 'timeout') {
        throw createLlmError(LLM_ERROR_CODES.SAMPLING_TIMEOUT, 'Sampling request timed out.', {
          retryable: true,
          details: { category: 'timeout' },
        });
      }
      if (code === LLM_ERROR_CODES.SAMPLING_UNAVAILABLE) throw error;
      throw createLlmError(LLM_ERROR_CODES.SAMPLING_UNAVAILABLE, 'Sampling request failed.', {
        retryable: false,
        details: { category: 'sampling_error' },
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onCallerAbort);
      inFlight.delete(ticket);
    }
  }

  return {
    get used() { return used; },
    scope: Object.freeze({
      principal: boundPrincipal,
      connectionId: boundConnectionId,
      browserSession: boundBrowserSession,
      ...(hasRequestId ? { requestId: boundRequestIdValue } : {}),
    }),
    matchesScope,
    isAlive,
    isDenied: () => denied,
    remainingParentMs,
    sample,
    end,
    dispose: end,
  };
}

export function createSamplingLlmClient({
  requestContext = null,
  sampleMessage = null,
  scopedSampler = null,
  expectedScope = null,
  nowMono = () => performance.now(),
} = {}) {
  const sampler = scopedSampler
    ?? (requestContext ? createScopedSampler(requestContext, { nowMono }) : null)
    ?? (typeof sampleMessage === 'function' ? createScopedSampler({ sampleMessage }, { nowMono }) : null);
  if (!sampler) return null;

  async function complete({
    systemPrompt = '',
    messages = [],
    review = false,
    maxTokens = SUMMARY_MAX_TOKENS,
    timeoutMs = SUMMARY_TIMEOUT_MS,
    deadlineMonoMs,
    signal,
    expectedScope: callScope,
    maxTextChars = LLM_MAX_TEXT_CHARS,
  } = {}) {
    const res = await sampler.sample({
      systemPrompt,
      messages,
      review,
      maxTokens,
      timeoutMs,
      deadlineMonoMs,
      signal,
      expectedScope: callScope ?? expectedScope,
      maxTextChars,
    });
    return {
      text: res.content.text,
      ...(res.model ? { model: res.model } : {}),
    };
  }
  complete.sampler = sampler;
  return complete;
}

// The model sees only short sanitized action labels and text already emitted,
// never tool arguments, screenshots, credentials, URL queries, or raw user prompts.
// Oldest material is dropped first to stay within the bound.
export function summaryInput(progress, limit = SUMMARY_INPUT_CHARS, locale = 'zh') {
  const words = overlayStrings(locale);
  const steps = Array.isArray(progress?.steps) ? progress.steps : [];
  const state = words[ENDED[progress?.status] ?? 'summaryRunning'];
  const intent = tail(progress?.intent ?? '', 300);
  const head =
    formatText(words.summaryHead, state, progress?.step || 1) +
    (intent ? '\n' + formatText(words.summaryIntent, intent) : '');
  const stepLine = (step, actions, said) =>
    (actions ? formatText(words.summaryStepActions, step, actions) : formatText(words.summaryStepLine, step)) +
    (said ? '\n  ' + formatText(words.summarySaid, said) : '');
  const lines = steps.map((entry, index) => {
    const last = index === steps.length - 1;
    const actions = (entry.actions ?? [])
      .map((action) => {
        const label = sanitizeModelText(action?.label ?? '').trim();
        return action?.state === 'error'
          ? formatText(words.actionError, label)
          : action?.state === 'running'
            ? formatText(words.actionRunning, label)
            : label;
      })
      .filter(Boolean)
      .join(words.listSeparator);
    return stepLine(entry.step, actions, tail(entry.reasoning, last ? 500 : 160));
  });
  if (!steps.length && (progress?.reasoning || progress?.tool)) {
    lines.push(
      stepLine(
        progress.step || 1,
        sanitizeModelText(progress.tool || '').trim(),
        progress.reasoning ? tail(progress.reasoning, 500) : '',
      ),
    );
  }
  const reply = tail(progress?.reply || steps.at(-1)?.reply || '', 600);
  const foot = reply ? '\n' + formatText(words.summaryReply, reply) : '';
  let body = lines.join('\n');
  while (body.length + head.length + foot.length + 2 > limit && lines.length > 1) {
    lines.shift();
    body = '…\n' + lines.join('\n');
  }
  return `${head}\n${body}${foot}`.slice(-limit);
}

const hasMaterial = (progress) =>
  Boolean(
    progress?.steps?.some((entry) => entry.actions?.length || entry.reasoning || entry.reply) ||
      progress?.tool ||
      progress?.reasoning ||
      progress?.reply,
  );

// Use the model selected for this host session.
export async function summarizeProgress(ctx, session, input, signal, locale = 'zh') {
  signal.throwIfAborted();
  const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : ctx?.llm;
  const route = session?.requestHeader?.()?.config;
  if (!llm?.prepareCall || !route?.provider || !route?.model) throw Error('Progress summary model is unavailable');
  const call = await llm.prepareCall(
    { provider: route.provider, model: route.model, maxTokens: SUMMARY_MAX_TOKENS },
    signal,
    (controls, model) => {
      const effort = model.reasoning?.efforts?.[0]?.id;
      return { ...controls, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
    },
  );
  signal.throwIfAborted();
  const options = {
    ...call.config,
    sessionId: session.id,
    purpose: 'computer-use-progress',
    signal,
    system: overlayStrings(locale).summarySystem,
    messages: [
      {
        id: randomUUID(),
        role: 'user',
        source: { kind: 'computer-use-progress' },
        content: [{ type: 'text', text: sanitizeModelText(input) }],
      },
    ],
  };
  let text = '';
  let finish;
  for await (const chunk of call.stream(options)) {
    signal.throwIfAborted();
    if (chunk.type === 'text-delta') text = (text + clean(chunk.text)).slice(0, SUMMARY_MAX_OUTPUT_CHARS);
    if (chunk.type === 'finish') finish = chunk.reason?.kind;
  }
  signal.throwIfAborted();
  if (!text.trim() || !['stop', 'max-tokens'].includes(finish)) {
    throw Error('Progress summary did not produce a usable answer');
  }
  return text.trim();
}

// Standalone MCP Sampling summary provider (uses client sampling/createMessage).
export function createSamplingSummaryProvider({
  requestContext = null,
  sampleMessage = null,
  scopedSampler = null,
  expectedScope = null,
  maxTokens = SUMMARY_MAX_TOKENS,
  timeoutMs = SUMMARY_TIMEOUT_MS,
  nowMono = () => performance.now(),
} = {}) {
  const client = createSamplingLlmClient({ requestContext, sampleMessage, scopedSampler, expectedScope, nowMono });
  if (!client) return null;
  const cappedMaxTokens = Math.max(1, Math.min(SUMMARY_MAX_TOKENS, Math.trunc(maxTokens)));
  const provider = async (_ctx, _session, input, signal, locale = 'zh') => {
    const res = await client({
      systemPrompt: overlayStrings(locale).summarySystem,
      messages: [{ role: 'user', content: { type: 'text', text: sanitizeModelText(input) } }],
      maxTokens: cappedMaxTokens,
      timeoutMs,
      signal,
      expectedScope,
    });
    const text = clean(res.text).trim().slice(0, SUMMARY_MAX_OUTPUT_CHARS);
    if (!text) {
      throw createLlmError(LLM_ERROR_CODES.SAMPLING_UNAVAILABLE, 'Progress summary did not produce a usable answer.', {
        retryable: false,
        details: { category: 'empty_response' },
      });
    }
    return text;
  };
  provider.kind = 'sampling';
  provider.timeoutMs = timeoutMs;
  provider.noFallback = true;
  provider.sampler = client.sampler;
  return provider;
}

// Standalone user-configured HTTP LLM summary provider (OpenAI-compatible chat completions).
export function createHttpSummaryProvider({
  provider = 'openai-compatible',
  endpoint,
  apiKey,
  getCredential,
  model = '',
  maxTokens = SUMMARY_MAX_TOKENS,
  timeoutMs = SUMMARY_TIMEOUT_MS,
  maxResponseBytes = LLM_MAX_RESPONSE_BYTES,
  maxTextChars = LLM_MAX_TEXT_CHARS,
  fetchImpl = fetch,
  nowMono = () => performance.now(),
} = {}) {
  if (provider === 'off') return null;
  const client = createHttpLlmClient(
    {
      provider,
      endpoint,
      model,
      maxTokens,
      timeoutMs,
      ...(getCredential !== undefined ? { getCredential } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
    },
    { fetchImpl, maxResponseBytes, maxTextChars, nowMono },
  );
  const cappedMaxTokens = Math.max(1, Math.min(SUMMARY_MAX_TOKENS, client.config.maxTokens));
  const cappedTimeoutMs = Math.min(SUMMARY_TIMEOUT_MS, client.config.timeoutMs);

  const fn = async (_ctx, _session, input, signal, locale = 'zh') => {
    const res = await client({
      systemPrompt: overlayStrings(locale).summarySystem,
      messages: [{ role: 'user', content: sanitizeModelText(input) }],
      maxTokens: cappedMaxTokens,
      timeoutMs: cappedTimeoutMs,
      signal,
    });
    const text = clean(res.text).trim().slice(0, SUMMARY_MAX_OUTPUT_CHARS);
    if (!text) {
      throw createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'Progress summary did not produce a usable answer.', {
        retryable: false,
        details: { category: 'empty_response' },
      });
    }
    return text;
  };
  fn.kind = 'openai-compatible';
  fn.timeoutMs = cappedTimeoutMs;
  fn.noFallback = true;
  fn.config = client.config;
  return fn;
}

// Select the summary provider in priority order.
// 1. Explicit configured HTTP LLM provider (llm.provider === 'openai-compatible' or legacy 'http').
//    Invalid config throws WCU_LLM_CONFIG_INVALID and NEVER falls back to Sampling.
// 2. Associated live request's Sampling (when allowSampling !== false).
// 3. Otherwise null (overlay cleanly falls back to source mode).
export function resolveSummaryProvider({
  llm = null,
  summaryConfig = {},
  requestContext = null,
  sampleMessage = null,
  scopedSampler = null,
  expectedScope = null,
  allowSampling = true,
  fetchImpl = fetch,
  maxResponseBytes = LLM_MAX_RESPONSE_BYTES,
  maxTextChars = LLM_MAX_TEXT_CHARS,
  nowMono = () => performance.now(),
} = {}) {
  // 1. Unified llm config takes precedence when supplied.
  if (llm !== null && llm !== undefined) {
    const validated = validateLlmConfig(llm);
    if (validated.enabled) {
      return createHttpSummaryProvider({
        provider: validated.provider,
        endpoint: validated.endpoint,
        model: validated.model,
        maxTokens: validated.maxTokens,
        timeoutMs: validated.timeoutMs,
        getCredential: validated.getCredential,
        maxResponseBytes,
        maxTextChars,
        fetchImpl,
        nowMono,
      });
    }
  } else if (summaryConfig && typeof summaryConfig === 'object' && !Array.isArray(summaryConfig)) {
    const legacyProvider = summaryConfig.provider;
    const hasLegacyHttp =
      legacyProvider === 'openai-compatible' ||
      legacyProvider === 'http' ||
      ((legacyProvider === undefined || legacyProvider === '') &&
        Boolean(
          (typeof summaryConfig.endpoint === 'string' && summaryConfig.endpoint.trim()) ||
          (typeof summaryConfig.model === 'string' && summaryConfig.model.trim()),
        ));
    if (hasLegacyHttp) {
      const validated = validateLlmConfig(summaryConfig);
      if (validated.enabled) {
        return createHttpSummaryProvider({
          provider: validated.provider,
          endpoint: validated.endpoint,
          model: validated.model,
          maxTokens: validated.maxTokens,
          timeoutMs: validated.timeoutMs,
          getCredential: validated.getCredential,
          maxResponseBytes,
          maxTextChars,
          fetchImpl,
          nowMono,
        });
      }
    } else if (legacyProvider !== undefined && legacyProvider !== '' && legacyProvider !== 'off' && legacyProvider !== 'sampling') {
      throw createLlmError(LLM_ERROR_CODES.CONFIG_INVALID, 'Unsupported summary provider.', {
        details: { category: 'invalid_provider' },
      });
    }
  }

  // 2. Associated request's Sampling handle (only when allowed).
  if (allowSampling !== false) {
    const requestedMaxTokens = Number.isSafeInteger(summaryConfig?.maxTokens)
      ? summaryConfig.maxTokens
      : SUMMARY_MAX_TOKENS;
    const requestedTimeoutMs = Number.isSafeInteger(summaryConfig?.timeoutMs)
      ? Math.min(SUMMARY_TIMEOUT_MS, summaryConfig.timeoutMs)
      : SUMMARY_TIMEOUT_MS;
    const samplingProvider = createSamplingSummaryProvider({
      requestContext,
      sampleMessage,
      scopedSampler,
      expectedScope,
      maxTokens: requestedMaxTokens,
      timeoutMs: requestedTimeoutMs,
      nowMono,
    });
    if (samplingProvider) return samplingProvider;
  }

  // 3. No provider available -> fall back to source mode.
  return null;
}

// Driven by the activity heartbeat, never another agent turn. One request per
// turn is in flight at a time; a new step does not cancel it, so a fast
// sequence of short steps still gets summaries. The interval bounds calls;
// when the turn ends one final summary describes the result.
export function createProgressSummarizer(
  ctx,
  {
    getSettings = () => ({}),
    getLocale = () => 'zh',
    getLlmConfig = null,
    getSampler = null,
    resolveProvider = null,
    onChange = () => {},
    intervalMs = SUMMARY_INTERVAL_MS,
    timeoutMs = SUMMARY_TIMEOUT_MS,
    initialDelayMs = SUMMARY_FIRST_DELAY_MS,
    now = Date.now,
    nowMono = () => performance.now(),
    fetchImpl = fetch,
    request = undefined,
  } = {},
) {
  const dynamicProviderMode =
    request === undefined &&
    (typeof resolveProvider === 'function' ||
      typeof getLlmConfig === 'function' ||
      typeof getSampler === 'function');
  const staticRequest = request === undefined && !dynamicProviderMode ? summarizeProgress : request;

  let current;
  let key = '';
  let firstSeen = 0;
  let lastStarted = -Infinity;
  let lastInput = '';
  let inFlight;
  let finalDone = false;
  const blockedTurns = new Set();

  const abort = () => {
    if (inFlight) {
      inFlight.controller.abort();
      inFlight = undefined;
    }
  };
  const clear = () => {
    abort();
    current = undefined;
    key = '';
    lastInput = '';
    finalDone = false;
    lastStarted = -Infinity;
  };
  const markBlockedTurn = (turnKey) => {
    blockedTurns.add(turnKey);
    while (blockedTurns.size > 32) {
      blockedTurns.delete(blockedTurns.values().next().value);
    }
  };

  const resolveActiveProvider = (owner) => {
    if (!dynamicProviderMode) {
      return { fn: typeof staticRequest === 'function' ? staticRequest : null, errorCode: null };
    }
    try {
      if (typeof resolveProvider === 'function') {
        const fn = resolveProvider(owner);
        return { fn: typeof fn === 'function' ? fn : null, errorCode: null };
      }
      const llm = typeof getLlmConfig === 'function' ? getLlmConfig() : null;
      const sampler = typeof getSampler === 'function' ? getSampler(owner) : null;
      const fn = resolveSummaryProvider({
        llm,
        scopedSampler: sampler && sampler.isAlive?.() !== false ? sampler : null,
        fetchImpl,
        nowMono,
      });
      return { fn, errorCode: null };
    } catch (error) {
      const code = extractErrorCode(error) || LLM_ERROR_CODES.CONFIG_INVALID;
      try {
        ctx?.logger?.warn?.('Progress summary provider unavailable: %s', code);
      } catch {}
      return { fn: null, errorCode: code };
    }
  };

  const update = (owner) => {
    const settings = getSettings();
    if (!owner || settings.progressOverlayEnabled === false || settings.progressOverlayMode !== 'summary') {
      clear();
      if (owner) {
        owner.progress.displayMode = 'source';
        owner.progress.summary = '';
        owner.progress.summaryStatus = '';
        owner.progress.summaries = [];
      }
      return;
    }

    const nextKey = JSON.stringify([owner.id, owner.turnId ?? owner.turn]);
    if (current !== owner || key !== nextKey) {
      clear();
      current = owner;
      key = nextKey;
      firstSeen = now();
      Object.assign(owner.progress, { summary: '', summaryStatus: 'waiting', summaries: [] });
    }

    if (blockedTurns.has(nextKey)) {
      if (!owner.progress.summary) owner.progress.displayMode = 'source';
      owner.progress.summaryStatus = 'unavailable';
      return;
    }

    const { fn: activeRequest, errorCode: resolveErrorCode } = resolveActiveProvider(owner);
    if (typeof activeRequest !== 'function') {
      if (!inFlight) {
        if (!owner.progress.summary) {
          owner.progress.displayMode = 'source';
          owner.progress.summary = '';
        }
        owner.progress.summaryStatus = 'unavailable';
        if (resolveErrorCode) owner.progress.summaryErrorCode = resolveErrorCode;
        owner.progress.summaries = owner.progress.summaries ?? [];
      }
      return;
    }

    const progress = owner.progress;
    const ended = isEnded(progress);
    progress.displayMode = 'summary';
    if (inFlight) {
      // The result of a running request would be superseded by the final one.
      if (!ended || inFlight.final) return;
      abort();
    }
    if (ended ? finalDone : !hasMaterial(progress) || now() - firstSeen < initialDelayMs || now() - lastStarted < intervalMs) {
      return;
    }
    const locale = getLocale();
    const input = summaryInput(progress, SUMMARY_INPUT_CHARS, locale);
    if (!ended && input === lastInput) return;

    const controller = new AbortController();
    let timedOut = false;
    const ticket = { controller, key: nextKey, owner, final: ended, step: progress.step || 1 };
    inFlight = ticket;
    lastStarted = now();
    lastInput = input;
    if (ended) finalDone = true;
    progress.summaryStatus = 'working';

    const effectiveTimeoutMs = Math.min(
      timeoutMs,
      Number.isFinite(activeRequest.timeoutMs) && activeRequest.timeoutMs > 0 ? activeRequest.timeoutMs : timeoutMs,
    );
    const expired = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1, effectiveTimeoutMs));
    expired.unref?.();
    const cancelled = new Promise((_, reject) =>
      controller.signal.addEventListener(
        'abort',
        () =>
          reject(
            timedOut
              ? createLlmError(LLM_ERROR_CODES.UNAVAILABLE, 'Progress summary timed out.', {
                  retryable: true,
                  details: { category: 'timeout' },
                })
              : createLlmError(LLM_ERROR_CODES.CANCELLED, 'Progress summary cancelled.', { noFallback: true }),
          ),
        { once: true },
      ),
    );

    Promise.race([
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return activeRequest(ctx, owner.session, input, controller.signal, locale);
      }),
      cancelled,
    ])
      .then(
        (text) => {
          if (inFlight !== ticket || controller.signal.aborted) return;
          const value = clean(text).trim().slice(0, SUMMARY_MAX_OUTPUT_CHARS);
          if (!value) {
            progress.summaryStatus = 'unavailable';
            if (!progress.summary) progress.displayMode = 'source';
            return;
          }
          progress.summary = value;
          progress.summaryStatus = 'ready';
          progress.summaryStep = ticket.step;
          progress.summaryFinal = ticket.final;
          delete progress.summaryErrorCode;
          const history = (progress.summaries ??= []);
          if (history.at(-1)?.text !== value) history.push({ step: ticket.step, text: value, final: ticket.final });
          if (history.length > SUMMARY_HISTORY) history.splice(0, history.length - SUMMARY_HISTORY);
        },
        (error) => {
          if (inFlight !== ticket) return;
          const code = extractErrorCode(error);
          if (isNoFallbackError(error)) {
            markBlockedTurn(ticket.key);
          }
          progress.summaryStatus = 'unavailable';
          if (code) progress.summaryErrorCode = code;
          if (!progress.summary) progress.displayMode = 'source';
        },
      )
      .finally(() => {
        clearTimeout(expired);
        if (inFlight === ticket) {
          inFlight = undefined;
          try {
            onChange(ticket.owner);
          } catch (error) {
            ctx?.logger?.warn?.('Progress summary display update failed: %s', error.message);
          }
        }
      });
  };

  return { update, close: clear };
}
