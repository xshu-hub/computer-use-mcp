import { renderLibrary } from './management-library.mjs';
// Loopback Management UI Server for computer-use-mcp (M2/M3 D2, contracts-m2 §1/§5/§8, C-188).
// Runs on a dedicated loopback listener and routes management operations through
// managementService.invoke({ command, payload, actor: { principal, source: 'ui' } }).
// Provides bilingual (zh/en) schema-driven per-key editing, validation, debounced
// batch save, reset, Browser/Vision/Extension/LLM/Overlay/Update wizards, and
// overlay layout preview endpoints.
// Strictly isolated from MCP Streamable HTTP: /mcp is 404, Authorization: Bearer
// headers are rejected with 403 WCU_CROSS_TOKEN_REJECTED, and UI tokens are never
// accepted by MCP HTTP.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createHostPortRegistry,
  resolveControlTransport,
  userIdentityHash,
} from './control-channel.mjs';
import { resolveDataPaths } from './data-paths.mjs';
import {
  browserVersions,
  exportDiagnostics,
  makeRedactor,
  pluginLogLines,
  redactRecentDiagnostics,
  standaloneLogDirs,
  systemFacts,
  trustedRequest,
} from './diagnostics.mjs';
import { createManagementService } from './management-service.mjs';
import {
  applyStandaloneUpdate,
  checkStandaloneUpdate,
  evaluateAutoUpdatePolicy,
  getUpdateStatus,
  rollbackStandaloneUpdate,
  stageStandaloneUpdate,
} from './npm-update.mjs';
import {
  CONFIG_SCHEMA,
  DEFAULT_CONFIG,
  validateFieldDefinition,
} from './settings-schema.mjs';
import { isUpdateLocked, probeReplaceable } from './update-guard.mjs';

const PKG_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LLM_LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]']);
const PROXY_HEADERS = ['x-forwarded-for', 'forwarded', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'via'];
const MAX_UI_BODY_BYTES = 128 * 1024;
const SUPPORTED_LOCALES = Object.freeze(['en', 'zh']);

// M3 contracts-m2 §8 external LLM schema entries (used seamlessly both before
// and after D1 lands llm.* into settings-schema.mjs).
export const M3_LLM_SCHEMA = Object.freeze({
  'llm.provider': Object.freeze({
    path: 'llm.provider',
    type: 'enum',
    values: Object.freeze(['off', 'openai-compatible']),
    default: 'off',
    description: '外部 LLM 提供者 / External LLM provider',
  }),
  'llm.endpoint': Object.freeze({
    path: 'llm.endpoint',
    type: 'url',
    protocols: Object.freeze(['https:', 'http:']),
    default: '',
    maxLength: 2048,
    allowEmpty: true,
    loopbackHttpOnly: true,
    description: '外部 LLM 接口地址 / External LLM chat-completions URL',
  }),
  'llm.model': Object.freeze({
    path: 'llm.model',
    type: 'text',
    default: '',
    maxLength: 128,
    allowEmpty: true,
    description: '外部 LLM 模型名 / External LLM model name',
  }),
  'llm.credentialRef': Object.freeze({
    path: 'llm.credentialRef',
    type: 'enum',
    values: Object.freeze(['', 'env:WCU_LLM_API_KEY', 'file:llm-key']),
    default: '',
    description: '外部 LLM 凭据引用 / External LLM credential reference',
  }),
  'llm.maxTokens': Object.freeze({
    path: 'llm.maxTokens',
    type: 'integer',
    min: 1,
    max: 4096,
    default: 512,
    description: '外部 LLM 最大输出 token / External LLM max tokens',
  }),
  'llm.timeoutMs': Object.freeze({
    path: 'llm.timeoutMs',
    type: 'integer',
    min: 100,
    max: 30000,
    default: 8000,
    description: '外部 LLM 超时（毫秒） / External LLM timeout (ms)',
  }),
});

const SECTION_ORDER = Object.freeze([
  'general',
  'browser',
  'extension',
  'vision',
  'llm',
  'overlay',
  'update',
  'tools',
  'policy',
  'privacy',
  'concurrency',
  'learning',
  'failsafe',
  'guard',
]);

const FIELD_HELP_KEYS = Object.freeze({
  'browser.signInIsolation': 'signInIsolationHelp',
  'concurrency.defaultBrowserSession': 'browserSessionHelp',
  'concurrency.maxTabsPerSession': 'sessionTabsHelp',
  'concurrency.maxConcurrentScreenshots': 'screenshotLimitHelp',
  'concurrency.desktopContentionMode': 'desktopQueueHelp',
});

const resolvedPrincipals = new WeakMap();

function uiError(code, message, status = 400, extra = {}) {
  return Object.assign(new Error(`${code}: ${message}`), { code, status, ...extra });
}

function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeUiLocale(locale, { strict = false } = {}) {
  if (locale === undefined || locale === null || String(locale).trim() === '') return 'en';
  const raw = String(locale).trim();
  if (/^zh(?:[-_][A-Za-z0-9]+)*$/i.test(raw)) return 'zh';
  if (/^en(?:[-_][A-Za-z0-9]+)*$/i.test(raw)) return 'en';
  if (strict) {
    throw uiError('INVALID_ARGUMENTS', `Unsupported locale "${raw}". Expected en or zh.`, 400);
  }
  return 'en';
}

function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')).version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

// Reuse the two package dictionaries across status requests and schema refreshes.
const uiDictionaries = new Map();
export function loadUiStrings(locale = 'en') {
  const lang = normalizeUiLocale(locale);
  if (uiDictionaries.has(lang)) return uiDictionaries.get(lang);
  try {
    const file = path.join(PKG_ROOT, 'client', 'strings', lang + '.json');
    const strings = Object.freeze(JSON.parse(readFileSync(file, 'utf8')));
    uiDictionaries.set(lang, strings);
    return strings;
  } catch {
    return {};
  }
}

function splitBilingualDescription(description, locale) {
  if (typeof description !== 'string' || !description.trim()) return '';
  const parts = description.split(/\s+\/\s+/);
  if (parts.length >= 2) {
    return locale === 'zh' ? parts[0].trim() : parts.slice(1).join(' / ').trim();
  }
  return description.trim();
}

function sectionForPath(dotPath) {
  if (dotPath === 'browser.extension' || dotPath === 'browser.attachUser' || dotPath === 'browser.attachApp') {
    return 'extension';
  }
  if (dotPath.startsWith('browser.')) return 'browser';
  if (dotPath.startsWith('vision.')) return 'vision';
  if (dotPath.startsWith('llm.')) return 'llm';
  if (dotPath.startsWith('overlay.') || dotPath.startsWith('indicator.') || dotPath === 'control.stopShortcut') return 'overlay';
  if (dotPath.startsWith('update.')) return 'update';
  if (dotPath.startsWith('tools.')) return 'tools';
  if (dotPath.startsWith('policy.')) return 'policy';
  if (dotPath.startsWith('privacy.')) return 'privacy';
  if (dotPath.startsWith('concurrency.')) return 'concurrency';
  if (dotPath.startsWith('learning.')) return 'learning';
  if (dotPath.startsWith('failsafe.')) return 'failsafe';
  if (dotPath.startsWith('guard.')) return 'guard';
  return 'general';
}

function getMergedSchema() {
  const merged = { ...CONFIG_SCHEMA };
  for (const [key, def] of Object.entries(M3_LLM_SCHEMA)) {
    if (!Object.hasOwn(merged, key)) {
      merged[key] = def;
    }
  }
  return merged;
}

function getNestedValue(obj, dotPath) {
  const parts = String(dotPath).split('.');
  let cur = obj;
  for (const seg of parts) {
    if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

export function buildUiSchemaDescriptor(locale = 'en') {
  const lang = normalizeUiLocale(locale);
  const strings = loadUiStrings(lang);
  const merged = getMergedSchema();
  const fields = [];
  const bySection = Object.fromEntries(SECTION_ORDER.map(s => [s, []]));

  for (const [dotPath, def] of Object.entries(merged)) {
    const section = sectionForPath(dotPath);
    const label = splitBilingualDescription(def.description, lang) || dotPath;
    const help = strings[FIELD_HELP_KEYS[dotPath]];
    const item = {
      path: dotPath,
      section,
      type: def.type,
      default: Array.isArray(def.default) ? [...def.default] : def.default,
      ...(def.values ? { values: [...def.values] } : {}),
      ...(def.min !== undefined ? { min: def.min } : {}),
      ...(def.max !== undefined ? { max: def.max } : {}),
      ...(def.maxLength !== undefined ? { maxLength: def.maxLength } : {}),
      ...(def.maxItems !== undefined ? { maxItems: def.maxItems } : {}),
      ...(def.allowEmpty !== undefined ? { allowEmpty: def.allowEmpty } : {}),
      ...(def.protocols ? { protocols: [...def.protocols] } : {}),
      ...(def.legacyKey ? { legacyKey: def.legacyKey } : {}),
      label,
      ...(help && { help }),
      description: def.description ?? dotPath,
      writable: Object.hasOwn(CONFIG_SCHEMA, dotPath),
    };
    fields.push(item);
    (bySection[section] ??= []).push(item);
  }

  const sectionLabels = {
    general: strings.sectionGeneral || 'General',
    browser: strings.sectionBrowser || 'Browser Wizard',
    extension: strings.sectionExtension || 'Extension Wizard',
    vision: strings.sectionVision || 'Vision Wizard',
    llm: strings.sectionLlm || 'LLM & Summary',
    overlay: strings.sectionOverlay || 'Overlay & Preview',
    update: strings.sectionUpdate || 'Managed Updater',
    tools: strings.sectionTools || 'Tool selection',
    policy: strings.sectionPolicy || 'Permissions & approvals',
    privacy: strings.sectionPrivacy || 'Window privacy',
    concurrency: strings.sectionConcurrency || 'Concurrency & queuing',
    learning: strings.sectionLearned || 'Workflows & Notes',
    failsafe: strings.sectionFailsafe || 'Emergency stop',
    guard: strings.sectionGuard || 'Host protection',
  };

  const sections = SECTION_ORDER.map(id => ({
    id,
    title: sectionLabels[id] || id,
    fieldCount: bySection[id]?.length ?? 0,
    fields: bySection[id] ?? [],
  }));

  return {
    locale: lang,
    count: fields.length,
    sections,
    fields,
  };
}

// Validate external LLM config against contracts-m2.md §8 strictly.
export function validateLlmConfig(raw = {}) {
  const issues = [];
  const cfg = {
    provider: raw.provider ?? 'off',
    endpoint: raw.endpoint ?? '',
    model: raw.model ?? '',
    credentialRef: raw.credentialRef ?? '',
    maxTokens: raw.maxTokens ?? 512,
    timeoutMs: raw.timeoutMs ?? 8000,
  };

  for (const [shortKey, fullPath] of [
    ['provider', 'llm.provider'],
    ['endpoint', 'llm.endpoint'],
    ['model', 'llm.model'],
    ['credentialRef', 'llm.credentialRef'],
    ['maxTokens', 'llm.maxTokens'],
    ['timeoutMs', 'llm.timeoutMs'],
  ]) {
    try {
      validateFieldDefinition(fullPath, M3_LLM_SCHEMA[fullPath], cfg[shortKey]);
    } catch (error) {
      issues.push({ path: fullPath, message: error.message });
    }
  }

  const trimmedEndpoint = typeof cfg.endpoint === 'string' ? cfg.endpoint.trim() : '';
  let parsedUrl = null;
  let isLoopback = false;
  if (trimmedEndpoint) {
    try {
      parsedUrl = new URL(trimmedEndpoint);
      if (parsedUrl.username || parsedUrl.password) {
        issues.push({ path: 'llm.endpoint', message: 'llm.endpoint must not include userinfo credentials.' });
      }
      if (parsedUrl.search || parsedUrl.hash) {
        issues.push({ path: 'llm.endpoint', message: 'llm.endpoint must not include query string or fragment.' });
      }
      const host = parsedUrl.hostname.toLowerCase();
      isLoopback = LLM_LOOPBACK_HOSTS.has(host);
      if (parsedUrl.protocol === 'http:' && !isLoopback) {
        issues.push({ path: 'llm.endpoint', message: 'HTTP is only allowed for literal loopback 127.0.0.1 or [::1]; use HTTPS for remote endpoints.' });
      }
    } catch {
      // Already caught by validateFieldDefinition above.
    }
  }

  if (cfg.provider === 'openai-compatible') {
    if (!trimmedEndpoint) {
      issues.push({ path: 'llm.endpoint', message: 'llm.endpoint is required when llm.provider is openai-compatible.' });
    }
    const trimmedModel = typeof cfg.model === 'string' ? cfg.model.trim() : '';
    if (!trimmedModel) {
      issues.push({ path: 'llm.model', message: 'llm.model is required (1–128 chars) when llm.provider is openai-compatible.' });
    }
    if (parsedUrl && !isLoopback && !String(cfg.credentialRef || '').trim()) {
      issues.push({ path: 'llm.credentialRef', message: 'Remote HTTPS llm.endpoint requires a non-empty llm.credentialRef (env:WCU_LLM_API_KEY or file:llm-key).' });
    }
  }

  return {
    valid: issues.length === 0,
    issues,
    summary: {
      provider: cfg.provider,
      endpoint: trimmedEndpoint,
      isLoopback,
      model: typeof cfg.model === 'string' ? cfg.model.trim() : '',
      credentialRef: cfg.credentialRef,
      maxTokens: cfg.maxTokens,
      timeoutMs: cfg.timeoutMs,
    },
  };
}

export function validateUiConfigField(dotPath, value, { currentConfig = null, draft = null } = {}) {
  const merged = getMergedSchema();
  const field = merged[dotPath];
  if (!field) {
    return {
      ok: false,
      valid: false,
      error: 'UNKNOWN_CONFIG_PATH',
      path: dotPath,
      message: `Unknown config path: ${dotPath}`,
    };
  }
  try {
    validateFieldDefinition(dotPath, field, value);
  } catch (error) {
    return {
      ok: false,
      valid: false,
      error: dotPath.startsWith('llm.') ? 'WCU_LLM_CONFIG_INVALID' : 'WCU_VALIDATION_ERROR',
      path: dotPath,
      message: error.message,
    };
  }

  // Cross-field validation for llm.* (§8)
  if (dotPath.startsWith('llm.')) {
    const base = {
      provider: getNestedValue(currentConfig, 'llm.provider') ?? 'off',
      endpoint: getNestedValue(currentConfig, 'llm.endpoint') ?? '',
      model: getNestedValue(currentConfig, 'llm.model') ?? '',
      credentialRef: getNestedValue(currentConfig, 'llm.credentialRef') ?? '',
      maxTokens: getNestedValue(currentConfig, 'llm.maxTokens') ?? 512,
      timeoutMs: getNestedValue(currentConfig, 'llm.timeoutMs') ?? 8000,
      ...(draft && typeof draft === 'object' ? draft : {}),
    };
    const prop = dotPath.slice('llm.'.length);
    base[prop] = value;
    const llmCheck = validateLlmConfig(base);
    const matchingIssue = llmCheck.issues.find(i => i.path === dotPath) ?? (dotPath === 'llm.provider' ? llmCheck.issues[0] : null);
    if (matchingIssue) {
      return {
        ok: false,
        valid: false,
        error: 'WCU_LLM_CONFIG_INVALID',
        path: matchingIssue.path,
        message: matchingIssue.message,
        issues: llmCheck.issues,
      };
    }
  }

  // Shortcut conflict check between stopShortcut and overlay.progressLockShortcut
  if (dotPath === 'overlay.progressLockShortcut' || dotPath === 'control.stopShortcut') {
    const otherPath = dotPath === 'overlay.progressLockShortcut' ? 'control.stopShortcut' : 'overlay.progressLockShortcut';
    const otherVal = draft?.[otherPath] ?? getNestedValue(currentConfig, otherPath) ?? '';
    if (typeof value === 'string' && value && otherVal && value.toLowerCase() === String(otherVal).toLowerCase()) {
      return {
        ok: false,
        valid: false,
        error: 'WCU_VALIDATION_ERROR',
        path: dotPath,
        message: 'overlay.progressLockShortcut cannot match control.stopShortcut.',
      };
    }
  }

  return {
    ok: true,
    valid: true,
    path: dotPath,
    value,
    writable: Object.hasOwn(CONFIG_SCHEMA, dotPath),
  };
}

function readJsonBody(request, limit = MAX_UI_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    request.on('data', chunk => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        settled = true;
        reject(uiError('PAYLOAD_TOO_LARGE', 'Request body exceeds limit.', 413));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) { resolve({}); return; }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(uiError('INVALID_BODY', 'JSON body must be an object.', 400));
          return;
        }
        resolve(parsed);
      } catch {
        reject(uiError('INVALID_BODY', 'Invalid JSON body.', 400));
      }
    });
    request.on('error', error => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function normalizeHostPort(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return null;
  const value = hostHeader.trim().toLowerCase();
  const match = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(value);
  if (!match) return null;
  const port = Number(match[2]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  return { host: match[1], port };
}

function hasProxyHeaders(headers) {
  return PROXY_HEADERS.some(name => headers[name] !== undefined);
}

// Shared local management invocation helper used by management-ui.mjs and
// cli-commands/{http,ui,doctor,update}.mjs. Resolves the local-user:<identityKey>
// principal expected by D1's managementService.invoke(...) without loosening
// any authentication boundary.
export async function invokeManagement(managementService, {
  command,
  payload = {},
  source = 'cli',
  signal,
  identity = null,
  actor = null,
  startup = null,
  env = process.env,
} = {}) {
  if (!managementService || typeof managementService.invoke !== 'function') {
    throw uiError('WCU_MANAGEMENT_UNAVAILABLE', 'Management service is unavailable.', 503);
  }
  const explicitPrincipal = actor?.principal
    ?? (identity?.identityKey ? `local-user:${identity.identityKey}` : null)
    ?? (typeof managementService.principal === 'string' ? managementService.principal : null)
    ?? (managementService.identity?.identityKey ? `local-user:${managementService.identity.identityKey}` : null);

  if (explicitPrincipal) {
    return managementService.invoke({
      command,
      payload,
      actor: { principal: explicitPrincipal, source },
      signal,
    });
  }

  const cached = resolvedPrincipals.get(managementService);
  if (cached) {
    return managementService.invoke({
      command,
      payload,
      actor: { principal: cached, source },
      signal,
    });
  }

  const candidates = [];
  const addKey = key => {
    if (typeof key !== 'string' || !key) return;
    const p = `local-user:${key}`;
    if (!candidates.includes(p)) candidates.push(p);
  };

  try {
    const transport = await resolveControlTransport({ env, powershell: startup?.powershell || undefined });
    addKey(transport?.identity?.identityKey);
  } catch { /* fall through to local hash candidates */ }
  addKey(userIdentityHash(env));
  addKey(userIdentityHash({}));

  let lastAuthError = null;
  for (const principal of candidates) {
    try {
      const result = await managementService.invoke({
        command,
        payload,
        actor: { principal, source },
        signal,
      });
      resolvedPrincipals.set(managementService, principal);
      return result;
    } catch (error) {
      if (error?.code === 'WCU_MANAGEMENT_UNAUTHORIZED') {
        lastAuthError = error;
        continue;
      }
      resolvedPrincipals.set(managementService, principal);
      throw error;
    }
  }
  throw lastAuthError ?? uiError('WCU_MANAGEMENT_UNAUTHORIZED', 'Local management authentication is required.', 403);
}

function readPersistedOverlayLayout(layoutFile) {
  if (!layoutFile || !existsSync(layoutFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(layoutFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function buildOverlayLayoutSnapshot(config, layoutFile) {
  const overlay = config?.overlay ?? DEFAULT_CONFIG.overlay;
  const indicator = config?.indicator ?? DEFAULT_CONFIG.indicator;
  const persistedLayout = readPersistedOverlayLayout(layoutFile);
  return {
    overlay: {
      progressEnabled: Boolean(overlay.progressEnabled),
      progressMode: overlay.progressMode ?? 'source',
      progressOpacity: overlay.progressOpacity ?? 60,
      progressWidth: overlay.progressWidth ?? 360,
      progressHeight: overlay.progressHeight ?? 240,
      progressPosition: overlay.progressPosition ?? 'top-right',
      progressX: overlay.progressX ?? 80,
      progressY: overlay.progressY ?? 80,
      progressLocked: Boolean(overlay.progressLocked),
      progressLockShortcut: overlay.progressLockShortcut ?? '',
    },
    indicator: {
      enabled: Boolean(indicator.enabled),
      cursorEnabled: Boolean(indicator.cursorEnabled),
      remoteVisible: Boolean(indicator.remoteVisible),
      stopHint: Boolean(indicator.stopHint),
      text: indicator.text ?? '',
      position: indicator.position ?? 'top',
      idleMs: indicator.idleMs ?? 800,
    },
    stopShortcut: config?.control?.stopShortcut ?? '',
    layoutFile: layoutFile ?? null,
    persistedLayout,
  };
}

function renderUiHtml({ sessionToken, locale, version, strings }) {
  const lang = normalizeUiLocale(locale);
  const htmlLang = lang === 'zh' ? 'zh-CN' : 'en';
  const title = escapeHtml(strings.title || 'Computer Use MCP');
  const intro = escapeHtml(strings.intro || 'Configure Computer Use MCP settings, wizards, workflows, and updates.');
  const safeVersion = escapeHtml(version);
  const safeToken = JSON.stringify(sessionToken);
  const safeLocale = JSON.stringify(lang);
  const safeStrings = JSON.stringify(strings).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="${htmlLang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · v${safeVersion}</title>
<style>
  :root{--bg:#f5f9fe;--card:#fff;--fg:#102f53;--muted:#496481;--line:#d5e3f0;--accent:#1265a5;--danger:#b83232;--ok:#066c61;--soft:#d9eeff}
  *{box-sizing:border-box}
  [hidden]{display:none!important}
  body{margin:0;font:15px/1.55 'Segoe UI','Microsoft YaHei UI',system-ui,sans-serif;background:var(--bg);color:var(--fg)}
  h1,h2,h3,p{margin:0}
  header{background:#dcefff;color:#0b2c56;border-bottom:1px solid #b4d6f5}
  header .brand p,header .status-bar{color:#395e83}
  header .status-bar.ok{color:#146752}
  header .status-bar.err{color:#a12327}
  header button{background:#ffffffba;color:#123f70;border-color:#85b5e1}
  header button.danger{color:#a12327}
  header button:hover{border-color:#1473bc}
  .header-wrap,.layout{max-width:1140px;margin:auto;padding-inline:28px}
  .header-wrap,.brand,.hdr-actions,nav button,.advanced-bar,.row-actions{display:flex;align-items:center}
  .header-wrap{justify-content:space-between;gap:12px;min-height:76px;padding-block:12px}
  .brand{gap:11px}
  .brand svg{width:38px;height:38px}
  .brand h1{font-size:18px;line-height:1.35;letter-spacing:-.02em}
  .brand p{font-size:12px;color:var(--muted)}
  .hdr-actions,.row-actions{gap:10px;flex-wrap:wrap}
  .hdr-actions{justify-content:flex-end}
  button,select,input,textarea{font:inherit;color:var(--fg)}
  button,input:not([type=checkbox]),select,textarea{background:white;border:1px solid #c8d3de;border-radius:8px;padding:8px 12px;font-size:14px;min-width:0;max-width:100%}
  select,input:not([type=checkbox]),textarea{width:100%}
  select,button,input[type=checkbox]{cursor:pointer}
  button:hover,select:hover{border-color:var(--accent)}
  :focus-visible{outline:3px solid #419ce5;outline-offset:2px}
  :disabled{opacity:.63;cursor:not-allowed}
  button.primary{background:var(--accent);border-color:var(--accent);color:white}
  button.danger{color:var(--danger)}
  .status-bar{font-size:13px;color:var(--muted);max-width:38vw;overflow-wrap:anywhere}
  .status-bar.ok{color:var(--ok)}
  .status-bar.err,.field-err{color:var(--danger)}
  .layout{display:grid;grid-template-columns:224px minmax(0,1fr);gap:44px;padding-block:36px 48px}
  nav{position:sticky;top:24px;align-self:start;display:grid;gap:5px}
  nav button{width:100%;text-align:left;gap:12px;padding:12px 14px;border:none;border-radius:9px;background:transparent;font-size:15px;font-weight:500}
  nav button:hover{background:#e9edf3}
  nav button.active{background:var(--soft);color:#0e508a;font-weight:650}
  nav svg{width:20px;height:20px;flex-shrink:0}
  nav button[data-tab=advanced]{margin-top:16px}
  main{min-width:0}
  h2{font-size:25px;letter-spacing:-.02em}
  h3{font-size:16px;margin:22px 0 10px}
  .section-note{color:var(--muted);margin:5px 0 20px;font-size:14px}
  .advanced-bar{flex-wrap:wrap;gap:12px;margin-bottom:22px}
  .advanced-bar input{flex:1 1 260px}
  .advanced-bar select{flex:0 1 230px}
  .card{background:white;border:1px solid var(--line);border-radius:14px;padding:0 24px;margin-bottom:16px;box-shadow:0 2px 4px #101e3004}
  .extra{padding-block:18px;font-size:14px}
  .extra h3{margin-top:0}
  .field-row{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(160px,1fr) auto;column-gap:14px;align-items:center;padding:16px 0;border-bottom:1px solid #e8edf2}
  .simple .field-row{grid-template-columns:minmax(0,1fr) minmax(132px,30%);padding-block:22px}
  .field-row:last-child{border-bottom:none}
  .field-row strong{font-size:15px;font-weight:600;overflow-wrap:anywhere}
  .simple .field-row strong{font-size:16px}
  .field-key{font:12px/1.55 ui-monospace,Consolas,monospace;color:var(--muted);overflow-wrap:anywhere;margin-top:2px}
  .field-help{font-size:13px;color:var(--muted);margin-top:5px;overflow-wrap:anywhere}
  .simple .field-help{font-size:14px;max-width:510px}
  .field-err{grid-column:1/-1;font-size:13px;overflow-wrap:anywhere;margin-top:7px}
  .field-err:empty,pre:empty{display:none}
  .field-row[data-path="indicator.text"]{grid-template-columns:minmax(150px,1fr) minmax(0,2fr) auto}
  .field-row.tool-list{grid-template-columns:minmax(0,1fr) auto}
  .tool-list textarea{grid-column:1/-1;grid-row:2;margin-top:12px;min-height:6em;field-sizing:content;resize:vertical;overflow-wrap:anywhere;font:14px/1.6 ui-monospace,Consolas,monospace}
  input[type=checkbox]{appearance:none;position:relative;margin:0;justify-self:end;width:44px;height:25px;background:#8e9aaa;border-radius:999px}
  input[type=checkbox]::after{content:"";position:absolute;top:3px;left:3px;width:19px;height:19px;border-radius:50%;background:white;box-shadow:0 1px 3px #11233f33}
  input[type=checkbox]:checked{background:var(--accent)}
  input[type=checkbox]:checked::after{left:22px}
  @media (forced-colors:active){input[type=checkbox]{appearance:auto}input[type=checkbox]::after{display:none}}
  .preview-stage{position:relative;height:180px;border:1px dashed #a8b6c6;border-radius:8px;background:#eef2f7;overflow:hidden;margin:12px 0}
  .preview-box{position:absolute;border:2px solid var(--accent);background:var(--soft);border-radius:6px;padding:8px;font-size:12px;max-width:90%}
  pre{background:#f4f6f9;padding:12px;border-radius:8px;overflow:auto;font-size:12px;max-height:260px}
  .row-actions{margin-top:10px}
  .extra .row-actions:first-child{margin:0}
  @media(max-width:900px){
    .header-wrap,.layout{padding-inline:18px}
    .layout{grid-template-columns:1fr;padding-block:18px 32px;gap:22px}
    nav{position:static;display:flex;flex-wrap:wrap}
    nav button,nav button[data-tab=advanced]{width:auto;gap:7px;padding:9px 12px;margin:0}
    .status-bar{max-width:100%}
  }
  @media(max-width:590px){
    .header-wrap{flex-wrap:wrap}
    .hdr-actions{display:contents}
    #save-status:not(:empty){order:3;flex-basis:100%}
    #btn-reset-all{order:4}
    #btn-locale{margin-left:auto}
    nav svg{display:none}
    nav button{font-size:14px;padding:8px 10px}
    h2{font-size:22px}
    .card{padding-inline:17px}
    .field-row,.simple .field-row,.field-row.tool-list,.field-row[data-path="indicator.text"]{grid-template-columns:minmax(0,1fr);padding-block:16px;gap:9px}
    .field-row:has(input[type=checkbox]){grid-template-columns:minmax(0,1fr) auto}
    .field-row button{justify-self:start;grid-column:1/-1}
    .tool-list textarea{margin-top:0}
    .advanced-bar select{flex-grow:1}
  }
  .library,.library-dialog{overflow-wrap:anywhere}
  .library h2,.library h3{margin:0;font-size:18px}
  .library h3{font-size:16px;flex:1 1 160px}
  .library p{margin:8px 0;line-height:1.6}
  .library-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:space-between}
  .library-meta{color:var(--muted);font-size:13px;margin:6px 0}
  .library-status{min-height:1.4em;font-size:14px;scroll-margin-top:110px}
  .library-status.err{color:var(--danger)}
  .library-status.ok{color:var(--ok)}
  .library-item{padding:16px 0 10px;border-top:1px solid var(--line)}
  .library .pill.on{background:#e7f6ee;color:#15603a}
  .library .pill.warn{background:#fff2db;color:#85480c}
  .library-field{display:grid;gap:6px;margin:12px 0;font-size:14px}
  .library textarea{resize:vertical;min-height:76px}
  .library-detail:not(:empty){padding:2px 14px 8px;background:var(--bg);border-radius:8px}
  .library pre{white-space:pre-wrap;background:var(--card)}
  .library summary{font-size:13px;color:var(--accent);cursor:pointer}
  .library ol{padding-left:22px;line-height:1.6;font-size:14px;margin:8px 0}
  .library li::marker{color:var(--muted)}
  .library-dialog{width:min(420px,92vw);border:1px solid var(--line);border-radius:12px;padding:22px}
  .library-dialog::backdrop{background:#15223866}
  .library-dialog .row-actions{justify-content:flex-end;margin-top:20px}
  .library .pill{display:inline-block;border-radius:8px;padding:3px 8px;font-size:13px;background:var(--bg)}
  .library .library-meta{font-size:13px}
  .library pre{overflow-wrap:anywhere}
  @media (min-width:821px){nav{max-height:calc(100vh - 48px);overflow:auto}}
</style>
</head>
<body>
<header>
  <div class="header-wrap">
    <div class="brand">
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <rect width="64" height="64" rx="14" fill="#bce2ff"/>
        <path d="M50 18v4H26l-5 5v10l5 5h24v4l-6 6H22L10 40V24l12-12h22Z" fill="#0b2e62"/>
        <rect x="42" y="26" width="12" height="12" rx="1.5" fill="#008fed"/>
      </svg>
      <div><h1 id="ui-title">${title}</h1><p id="ui-intro" title="${intro}">v${safeVersion}</p></div>
    </div>
    <div class="hdr-actions">
      <span id="save-status" class="status-bar" role="status" aria-live="polite"></span>
      <button id="btn-locale" type="button"></button>
      <button id="btn-reset-all" type="button" class="danger" hidden></button>
    </div>
  </div>
</header>
<dialog id="reset-dialog" class="library-dialog" aria-labelledby="reset-question">
  <h3 id="reset-question"></h3>
  <div class="row-actions">
    <button id="reset-cancel" type="button" autofocus></button>
    <button id="reset-confirm" type="button" class="danger"></button>
  </div>
</dialog>
<div class="layout">
  <nav id="wizard-nav" aria-label="Settings"></nav>
  <main id="wizard-main"></main>
</div>
<script>
const TOKEN = ${safeToken};
let currentLocale = ${safeLocale};
let STRINGS = ${safeStrings};
let SCHEMA = null;
let CONFIG_DATA = null;
const renderLibrary = ${renderLibrary.toString()};
let ACTIVE_TAB = sessionStorage.getItem('wcu-tab') || 'general';
// Keep unsaved values across renders. Identity distinguishes a pending edit
// from an older request for the same field, even if their values are equal.
const drafts = new Map();
let configQueue = Promise.resolve();
let debounceTimer = null;
const t = (k, vars = {}) => String(STRINGS[k] ?? k).replace(/\\{(\\w+)\\}/g, (_, n) => vars[n] ?? '');

async function api(url, opts = {}) {
  const headers = { 'x-wcu-request': '1', 'x-wcu-session': TOKEN, ...(opts.body ? { 'content-type': 'application/json' } : {}) };
  const res = await fetch(url, { ...opts, headers });
  const data = await res.json().catch(() => ({ ok: false, error: 'INVALID_RESPONSE' }));
  return { status: res.status, data };
}

function getByPath(obj, dotPath) {
  return dotPath.split('.').reduce((acc, s) => (acc && typeof acc === 'object' ? acc[s] : undefined), obj);
}

function setStatus(text, kind = '') {
  const el = document.getElementById('save-status');
  el.textContent = text;
  el.className = 'status-bar ' + kind;
}

let advancedSection = 'general';
let searchText = '';
const pages = [
  ['general', 'basicGeneral', 'M3 4h7v7H3zM14 4h7v7h-7zM3 15h7v5H3zM14 15h7v5h-7z'],
  ['browser', 'basicBrowser', 'M3 5h18v14H3zM3 10h18M7 7.5h.1M10 7.5h.1'],
  ['tools', 'basicTools', 'M12 6C9 4 6 4 2 5v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1zm0 0v14'],
  ['failsafe', 'basicSafety', 'M12 2 4 5v6c0 5 4 9 8 11 4-2 8-6 8-11V5zM8.5 12l2.5 2.5 5-5'],
  ['workflows', 'learnedWorkflowsHeading', 'M4 4h6v6H4zM14 14h6v6h-6zM10 7h7v7'],
  ['notes', 'learnedTitle', 'M5 3h14v14l-4 4H5zM9 8h6M9 12h6M15 21v-4h4'],
  ['signins', 'signInStoredTitle', 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3'],
  ['advanced', 'basicAdvanced', 'M3 6h5m4 0h9M3 12h11m4 0h3M3 18h3m4 0h11M8 4h4v4H8zM14 10h4v4h-4zM6 16h4v4H6z'],
];
const basicFields = {
  general: ['computerUseEnabled', 'desktopTarget', 'browser.enabled', 'overlay.progressEnabled'],
  browser: ['browser.app', 'browser.path', 'browser.visible', 'browser.signIn', 'browser.signInMode',
    'browser.signInSites', 'browser.signInIsolation', 'browser.extension'],
  tools: ['tools.preset', 'tools.enabledTools', 'learning.mode', 'learning.frequency'],
  failsafe: ['policy.approvalMode', 'indicator.enabled', 'failsafe.cornerEnabled', 'control.stopShortcut'],
};
const displayOptions = {
  desktopTarget: { quiet: 'modeQuiet', fast: 'modeFast', direct: 'basicDirect' },
  'browser.signInMode': { all: 'signInModeAll', allowlist: 'signInModeAllowlist' },
  'browser.signInIsolation': { isolated: 'basicIsolated', shared: 'basicShared' },
  'tools.preset': { auto: 'basicAuto', full: 'full', lite: 'lite', lazy: 'lazy', custom: 'custom' },
  'policy.approvalMode': { prompt: 'basicAsk', 'full-access': 'basicFullAccess' },
};
function basicOption(path, opt) {
  const prefix = { 'browser.app': 'browserApp_', 'learning.mode': 'learning_', 'learning.frequency': 'frequency_' }[path];
  const key = prefix ? prefix + opt : displayOptions[path]?.[opt];
  return key ? t(key) : opt;
}
function showField(path) {
  switch (path) {
    case 'desktopTarget': return valueOfField('computerUseEnabled');
    case 'browser.path': return valueOfField('browser.app') === 'custom';
    case 'browser.signInMode': return valueOfField('browser.signIn');
    case 'browser.signInSites':
    case 'browser.signInIsolation': return valueOfField('browser.signIn') && valueOfField('browser.signInMode') === 'allowlist';
    case 'tools.enabledTools': return valueOfField('tools.preset') === 'custom';
    case 'learning.frequency': return valueOfField('learning.mode') === 'auto';
    default: return true;
  }
}
function simpleHelp(field) {
  const value = valueOfField(field.path);
  const key = {
    computerUseEnabled: 'computerUseEnabledHint',
    desktopTarget: value === 'fast' ? 'basicForeground' : 'basicDesktopMode',
    'browser.enabled': 'browserEnabledHint',
    'overlay.progressEnabled': 'basicProgress',
    'browser.app': 'basicBrowserApp',
    'browser.visible': 'basicBrowserVisible',
    'browser.signIn': 'basicSignIn',
    'browser.signInSites': 'basicSiteList',
    'browser.extension': 'browserExtensionHint',
    'learning.mode': { explicit: 'basicLearning', auto: 'basicAutoLearning', off: 'learningInfo_off' }[value],
    'learning.frequency': 'learningFrequencyInfo',
    'tools.preset': { auto: 'toolsInfo', full: 'basicToolFull', lite: 'basicToolLite', lazy: 'basicToolLazy', custom: 'basicToolCustom' }[value],
    'tools.enabledTools': 'basicToolList',
    'policy.approvalMode': 'basicApproval',
    'indicator.enabled': 'indicatorHint',
    'failsafe.cornerEnabled': 'basicCorner',
    'control.stopShortcut': 'basicShortcut',
  }[field.path];
  return key ? t(key) : field.help;
}

function valueOfField(path) {
  return drafts.has(path) ? drafts.get(path).value : getByPath(CONFIG_DATA, path);
}
function enqueueConfig(operation) {
  configQueue = configQueue.then(operation).catch(error => {
    setStatus(error.message || t('failed'), 'err');
  });
  return configQueue;
}

function showSaveState(done) {
  for (const row of document.querySelectorAll('.field-row')) {
    row.querySelector('.field-err').textContent = drafts.get(row.dataset.path)?.error || '';
  }
  const error = [...drafts.values()].find(draft => draft.error)?.error;
  if (error) setStatus(t('schemaValidationError', { error }), 'err');
  else if (drafts.size) setStatus(t('schemaDirtyCount', { count: drafts.size }));
  else setStatus(done, 'ok');
}

function flushDrafts() {
  clearTimeout(debounceTimer);
  const batch = [...drafts];
  return enqueueConfig(async () => {
    // A queued reset or newer edit supersedes writes that have not started.
    const current = batch.filter(([path, draft]) => drafts.get(path) === draft);
    if (!current.length) return;
    setStatus(t('saving'));
    const entries = current.map(([path, draft]) => ({ path, value: draft.value }));
    const { status, data } = await api('/api/config', { method: 'POST', body: JSON.stringify({ op: 'batch-set', entries }) });
    if (status === 200 && data.ok) {
      CONFIG_DATA = data.config;
      for (const [path, draft] of current) if (drafts.get(path) === draft) drafts.delete(path);
      updateOverlayLayout(document.querySelector('.preview-box'));
    } else {
      // Validation rejects the whole batch. Keep valid siblings for resubmission.
      for (const [path, draft] of current) {
        const issue = data.errors?.length ? data.errors.find(item => item.path === path) : data;
        draft.error = issue ? issue.message || issue.error || t('failed') : '';
      }
    }
    showSaveState(t('schemaSavedOk'));
  });
}

function queueDebouncedSave(path, value) {
  drafts.set(path, { value });
  showSaveState();
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(flushDrafts, 350);
  // Only redraw for controls that govern other fields or their explanations.
  if (ACTIVE_TAB !== 'advanced' && ['computerUseEnabled', 'desktopTarget', 'browser.app', 'browser.signIn',
    'browser.signInMode', 'tools.preset', 'learning.mode'].includes(path)) {
    renderFields();
    document.getElementById('setting-' + path)?.focus({ preventScroll: true });
  }
}

function resetConfig(path) {
  clearTimeout(debounceTimer);
  if (path) drafts.delete(path);
  else drafts.clear();
  setStatus(t('saving'));
  enqueueConfig(async () => {
    const { status, data } = await api('/api/config', { method: 'POST', body: JSON.stringify({ op: 'reset', path }) });
    // Read back the committed value even when the server refused a reset.
    await loadAll();
    if (status !== 200 || !data.ok) throw new Error(data.message || data.error || t('failed'));
    showSaveState(t('resetDone'));
    if (drafts.size) flushDrafts();
  });
}

function renderFieldRow(field, simple) {
  const locked = !field.writable || CONFIG_DATA?.policy?.lockedSettings?.includes(field.path);
  const help = locked ? t('basicManaged') : simple ? simpleHelp(field) : field.help;
  const row = document.createElement('div');
  row.className = 'field-row';
  const info = document.createElement('div');
  row.dataset.path = field.path;
  const label = document.createElement('strong');
  label.textContent = field.label;
  info.append(label);
  if (!simple) {
    const key = document.createElement('div');
    key.className = 'field-key';
    key.textContent = field.path;
    info.append(key);
  }
  if (help) {
    const hint = document.createElement('p');
    hint.id = 'help-' + field.path;
    hint.className = 'field-help';
    hint.textContent = help;
    info.append(hint);
  }
  const val = valueOfField(field.path);
  const errEl = document.createElement('div');
  errEl.className = 'field-err';
  errEl.id = 'error-' + field.path;
  errEl.textContent = drafts.get(field.path)?.error ?? '';

  let input;
  if (field.type === 'boolean') {
    input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    input.checked = Boolean(val);
    input.onchange = () => queueDebouncedSave(field.path, input.checked);
  } else if (field.type === 'enum') {
    input = document.createElement('select');
    for (const opt of field.values || []) {
      const o = document.createElement('option');
      o.value = opt;
      o.textContent = simple ? basicOption(field.path, opt) : (opt === '' ? t('basicDefault') : opt);
      if (opt === val) o.selected = true;
      input.appendChild(o);
    }
    input.onchange = () => queueDebouncedSave(field.path, input.value);
  } else if (field.type === 'integer' || field.type === 'nullableInteger') {
    input = document.createElement('input');
    input.type = 'number';
    if (field.min !== undefined) input.min = String(field.min);
    if (field.max !== undefined) input.max = String(field.max);
    input.value = val ?? '';
    input.oninput = () => {
      const raw = input.value.trim();
      const parsed = raw === '' && field.type === 'nullableInteger' ? null : Number(raw);
      queueDebouncedSave(field.path, parsed);
    };
  } else if (field.type === 'tools') {
    row.classList.add('tool-list');
    input = document.createElement('textarea');
    input.rows = 5;
    input.spellcheck = false;
    input.value = Array.isArray(val) ? val.join(', ') : '';
    input.onchange = () => {
      const list = input.value.split(/[,\\r\\n]+/).map(s => s.trim()).filter(Boolean);
      queueDebouncedSave(field.path, list);
    };
  } else if (field.type === 'stringArray' || field.type === 'domains') {
    input = document.createElement('input');
    input.type = 'text';
    input.value = Array.isArray(val) ? val.join(', ') : '';
    input.onchange = () => {
      const list = input.value.split(',').map(s => s.trim()).filter(Boolean);
      queueDebouncedSave(field.path, list);
    };
  } else {
    input = document.createElement('input');
    input.type = 'text';
    input.value = val ?? '';
    input.oninput = () => queueDebouncedSave(field.path, input.value);
  }
  input.setAttribute('aria-label', field.label);
  input.id = 'setting-' + field.path;
  if (help) input.setAttribute('aria-describedby', 'help-' + field.path);
  input.disabled = !!locked;
  if (simple) {
    row.append(info, input, errEl);
    return row;
  }

  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.textContent = t('schemaResetKeyBtn');
  resetBtn.disabled = !!locked;
  resetBtn.onclick = () => resetConfig(field.path);
  row.append(info, input, resetBtn, errEl);
  return row;
}

function updateOverlayLayout(box) {
  if (!box) return;
  const ov = CONFIG_DATA?.overlay ?? {};
  box.textContent = t('overlayLayoutCoords', {
    position: ov.progressPosition ?? 'top-right',
    x: ov.progressX ?? 80,
    y: ov.progressY ?? 80,
    width: ov.progressWidth ?? 360,
    height: ov.progressHeight ?? 240,
    opacity: ov.progressOpacity ?? 98,
  });
}

function renderWizardExtra(container, tab) {
  const card = document.createElement('div');
  card.className = 'card extra';
  const out = document.createElement('pre');
  out.textContent = '';

  if (tab === 'extension') {
    if (CONFIG_DATA?.browser?.app === 'custom') {
      const note = document.createElement('p');
      note.textContent = t('extensionCustomHelp');
      card.append(note);
    }
    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const guidance = document.createElement('p');
    guidance.setAttribute('role', 'status');
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = t('libraryStepDetails');
    details.append(summary, out);
    async function checkExtension(action) {
      const buttons = actions.querySelectorAll('button');
      for (const btn of buttons) btn.disabled = true;
      guidance.textContent = t('extensionChecking');
      try {
        const options = action === 'status' ? {} : { method: 'POST', body: JSON.stringify({ action }) };
        const { data } = await api('/api/browser/extension', options);
        const { guidance: message, connectionLabel, ...status } = data;
        guidance.textContent = [connectionLabel, message].filter(Boolean).join(' ') || (data.ok ? '' : t('extensionHostUnavailable'));
        details.open = action !== 'status' || !data.ok;
        out.textContent = JSON.stringify(status, null, 2);
      } catch {
        guidance.textContent = t('extensionHostUnavailable');
        out.textContent = '';
      } finally {
        for (const btn of buttons) btn.disabled = false;
      }
    }
    for (const [label, action] of [[t('extensionWizardStatusBtn'), 'status'], [t('extensionWizardInstallBtn'), 'install'], [t('extensionWizardUninstallBtn'), 'uninstall']]) {
      const btn = document.createElement('button');
      btn.textContent = label;
      btn.onclick = () => checkExtension(action);
      actions.append(btn);
    }
    card.append(guidance, actions, details);
    container.append(card);
    void checkExtension('status');
  } else if (tab === 'vision') {
    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const chk = document.createElement('button');
    chk.textContent = t('visionWizardCheckBtn');
    chk.onclick = async () => {
      const res = await api('/api/vision', { method: 'POST', body: JSON.stringify({ op: 'check' }) });
      out.textContent = JSON.stringify(res.data, null, 2);
    };
    actions.append(chk);
    card.append(actions, out);
    container.append(card);
  } else if (tab === 'llm') {
    const note = document.createElement('p');
    note.textContent = t('llmLoopbackHttpNote');
    const btn = document.createElement('button');
    btn.className = 'primary';
    btn.textContent = t('llmValidateBtn');
    btn.onclick = async () => {
      const res = await api('/api/wizards/llm', { method: 'POST', body: JSON.stringify({ op: 'validate', llm: CONFIG_DATA?.llm ?? {} }) });
      out.textContent = JSON.stringify(res.data, null, 2);
    };
    card.append(note, btn, out);
    container.append(card);
  } else if (tab === 'overlay') {
    const heading = document.createElement('h3');
    heading.textContent = t('overlayLayoutTitle');
    const stage = document.createElement('div');
    stage.className = 'preview-stage';
    const box = document.createElement('div');
    box.className = 'preview-box';
    updateOverlayLayout(box);
    box.style.right = '12px';
    box.style.top = '12px';
    stage.append(box);
    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const b1 = document.createElement('button');
    b1.textContent = t('overlayLayoutPreviewBtn');
    b1.onclick = () => preview(false);
    const b2 = document.createElement('button');
    b2.className = 'primary';
    b2.textContent = t('overlayProgressPreviewBtn');
    b2.onclick = () => preview(true);
    async function preview(progress) {
      await flushDrafts();
      if (drafts.size) return;
      const result = await api('/api/overlay/preview', { method: 'POST', body: JSON.stringify({ progress }) });
      out.textContent = JSON.stringify(result.data, null, 2);
    }
    actions.append(b1, b2);
    card.append(heading, stage, actions, out);
    container.append(card);
  } else if (tab === 'update') {
    const note = document.createElement('p');
    note.textContent = t('updateAutoDisabledNote');
    const actions = document.createElement('div');
    actions.className = 'row-actions';
    for (const [label, op] of [[t('updateStatusBtn'), 'status'], [t('updateCheck'), 'check'], [t('updateStageBtn'), 'stage'], [t('updateApplyBtn'), 'apply'], [t('updateRollbackBtn'), 'rollback']]) {
      const btn = document.createElement('button');
      btn.textContent = label;
      btn.onclick = async () => {
        const res = await api('/api/update', { method: 'POST', body: JSON.stringify({ op }) });
        out.textContent = JSON.stringify(res.data, null, 2);
      };
      actions.append(btn);
    }
    card.append(note, actions, out);
    container.append(card);
  }
}

function renderFields() {
  const simple = ACTIVE_TAB !== 'advanced';
  const host = document.getElementById('settings-content');
  host.className = simple ? 'simple' : '';
  host.replaceChildren();
  const page = pages.find(entry => entry[0] === ACTIVE_TAB);
  const section = SCHEMA.sections.find(item => item.id === advancedSection);
  const query = simple ? '' : searchText.trim().toLowerCase();
  const h2 = document.createElement('h2');
  h2.textContent = simple ? t(page[1]) : query ? t('basicSearchResult') : section.title;
  const desc = document.createElement('p');
  desc.className = 'section-note';
  desc.textContent = simple ? t(page[1] + 'Intro') : t('basicAdvancedIntro');
  if (ACTIVE_TAB === 'browser' && !valueOfField('browser.enabled')) desc.textContent = t('basicBrowserOff');
  host.append(h2, desc);
  const fields = simple
    ? basicFields[ACTIVE_TAB].filter(showField).map(key => SCHEMA.fields.find(field => field.path === key))
    : query ? SCHEMA.fields.filter(field => [field.label, field.path, field.description, field.help].some(
        text => text && text.toLowerCase().includes(query))) : section.fields;
  const card = document.createElement('div');
  card.className = 'card';
  for (const field of fields) card.append(renderFieldRow(field, simple));
  if (fields.length) host.append(card);
  else desc.textContent = t('basicNoResults');
  if (!simple && !query) renderWizardExtra(host, section.id);
}

function renderApp() {
  document.documentElement.lang = currentLocale === 'zh' ? 'zh-CN' : 'en';
  document.getElementById('ui-title').textContent = t('title');
  document.getElementById('ui-intro').title = t('intro');
  document.getElementById('btn-locale').textContent = currentLocale === 'zh' ? 'English' : '中文';
  const reset = document.getElementById('btn-reset-all');
  reset.hidden = ACTIVE_TAB !== 'advanced';
  reset.textContent = t('resetDefaults');
  document.getElementById('reset-question').textContent = t('resetConfirm');
  document.getElementById('reset-cancel').textContent = t('cancelRecord');
  document.getElementById('reset-confirm').textContent = t('resetConfirmYes');
  if (!pages.some(([id]) => id === ACTIVE_TAB)) ACTIVE_TAB = 'general';
  const nav = document.getElementById('wizard-nav');
  nav.setAttribute('aria-label', t('wizardNavLabel'));
  nav.replaceChildren();
  for (const [id, title, path] of pages) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.tab = id;
    btn.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round"><path d="' + path + '"/></svg>';
    btn.append(t(title));
    if (id === ACTIVE_TAB) {
      btn.className = 'active';
      btn.setAttribute('aria-current', 'page');
    }
    btn.onclick = () => {
      searchText = '';
      ACTIVE_TAB = id;
      sessionStorage.setItem('wcu-tab', id);
      renderApp();
      nav.querySelector('.active').focus({ preventScroll: true });
      window.scrollTo(0, 0);
    };
    nav.append(btn);
  }

  const main = document.getElementById('wizard-main');
  main.replaceChildren();
  if (['workflows', 'notes', 'signins'].includes(ACTIVE_TAB)) {
    const title = t(pages.find(([id]) => id === ACTIVE_TAB)[1]);
    renderLibrary({ main, tab: ACTIVE_TAB, title, api, t, locale: currentLocale });
    return;
  }
  if (ACTIVE_TAB === 'advanced') {
    const bar = document.createElement('div');
    bar.className = 'advanced-bar';
    const select = document.createElement('select');
    select.id = 'advanced-section';
    select.setAttribute('aria-label', t('wizardNavLabel'));
    for (const section of SCHEMA.sections) {
      if (section.fieldCount) select.add(new Option(section.title, section.id));
    }
    select.value = advancedSection;
    const search = document.createElement('input');
    search.type = 'search';
    search.id = 'settings-search';
    search.placeholder = t('basicSearch');
    search.setAttribute('aria-label', search.placeholder);
    search.value = searchText;
    select.onchange = () => {
      searchText = search.value = '';
      advancedSection = select.value;
      renderFields();
    };
    search.oninput = () => {
      searchText = search.value;
      renderFields();
    };
    bar.append(select, search);
    main.append(bar);
  }
  const host = document.createElement('div');
  host.id = 'settings-content';
  main.append(host);
  renderFields();
}

async function loadAll() {
  const [schemaRes, cfgRes] = await Promise.all([api('/api/schema?locale=' + currentLocale), api('/api/config')]);
  if (schemaRes.status !== 200 || !Array.isArray(schemaRes.data.sections)) throw new Error(schemaRes.data.message || t('failed'));
  if (cfgRes.status !== 200 || !cfgRes.data.config) throw new Error(cfgRes.data.message || t('failed'));
  SCHEMA = schemaRes.data;
  CONFIG_DATA = cfgRes.data.config;
  renderApp();
}

document.getElementById('btn-locale').onclick = () => enqueueConfig(async () => {
  const next = currentLocale === 'zh' ? 'en' : 'zh';
  const { status, data } = await api('/api/locale', { method: 'POST', body: JSON.stringify({ locale: next }) });
  if (status !== 200 || !data.ok) throw new Error(data.message || data.error || t('failed'));
  currentLocale = data.locale;
  STRINGS = data.strings;
  await loadAll();
  showSaveState(t('localeSwitched', { locale: currentLocale }));
});

const resetDialog = document.getElementById('reset-dialog');
document.getElementById('btn-reset-all').onclick = () => resetDialog.showModal();
document.getElementById('reset-cancel').onclick = () => resetDialog.close();
document.getElementById('reset-confirm').onclick = () => {
  resetDialog.close();
  resetConfig();
};

enqueueConfig(loadAll);
</script>
</body>
</html>`;
}

// A successful reconnect can coexist with the previous handshake error.
function withExtensionGuidance(status, strings) {
  const diagnostics = status?.diagnostics;
  if (!diagnostics) return status;
  const connected = Array.isArray(diagnostics.connectedBrowsers) ? diagnostics.connectedBrowsers : [];
  const pending = connected.find(browser => browser.updatePending);
  if (connected.length) {
    const name = browser => strings['browserApp_' + browser.app] || browser.app;
    const names = [...new Set(connected.map(name))].join(' / ');
    return { ...status, connectionLabel: strings.extensionConnected.replace('{browser}', names),
      ...(pending && { guidance: strings.extensionUpdatePending.replace('{browser}', name(pending)) }) };
  }
  if (diagnostics.nativeHostIssue === 'policy-blocked') return { ...status, guidance: strings.extensionHostBlockedHint };
  if (diagnostics.nativeHostIssue === 'launch-failed') return { ...status, guidance: strings.extensionHostFailedHint };
  if (diagnostics.lastHandshakeError?.reason === 'policy_unsupported') {
    return { ...status, guidance: strings.extensionNeedsUpdate };
  }
  if (diagnostics.hostStatus?.state === 'waiting' && diagnostics.hostStatus.reason === 'waiting_for_server') {
    return { ...status, guidance: strings.extensionNeedsServer };
  }
  if (diagnostics.connectionState === 'error' || diagnostics.hostStatus?.state === 'waiting') {
    return { ...status, guidance: strings.extensionHostFailedHint };
  }
  return { ...status, guidance: strings.extensionDisconnected };
}

export async function createLocalUiServer({
  managementService,
  service,
  startup = null,
  host = '127.0.0.1',
  port = 0,
  locale = 'en',
  hostPorts = null,
  hostPortRegistry = null,
  hostPortFile = null,
  signal = null,
  env = process.env,
  identity = null,
  actor = null,
  onOverlayPreview = null,
  onVisionCheck = null,
  updateOptions = null,
} = {}) {
  const normalizedHost = String(host ?? '127.0.0.1').trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalizedHost)) {
    throw uiError('WCU_NON_LOOPBACK_FORBIDDEN', `Local UI may only bind to loopback (127.0.0.1 / ::1 / localhost), got: ${host}`, 403);
  }
  const numericPort = Number(port ?? 0);
  if (!Number.isSafeInteger(numericPort) || numericPort < 0 || numericPort > 65535) {
    throw uiError('INVALID_ARGUMENTS', `Local UI port must be an integer in 0..65535, got: ${port}`, 400);
  }
  if (signal?.aborted) {
    throw signal.reason ?? uiError('COMPUTER_USE_CANCELLED', 'Local UI server start aborted.', 499);
  }

  let ownManagement = false;
  const mgmt = managementService ?? service ?? (() => {
    ownManagement = true;
    return createManagementService({ startup: startup ?? undefined, env, ...(identity ? { identity } : {}) });
  })();

  let ownPortRegistry = false;
  const portRegistry = hostPorts ?? hostPortRegistry ?? (hostPortFile ? (() => {
    ownPortRegistry = true;
    return createHostPortRegistry({ hostPortFile });
  })() : null);

  const sessionToken = randomBytes(24).toString('hex');
  let bootstrapToken = randomBytes(24).toString('hex');
  let currentLocale = normalizeUiLocale(locale);
  const version = mgmt.version ?? readPackageVersion();
  const redact = makeRedactor({ secrets: [env.WCU_APPROVAL_SECRET, sessionToken].filter(Boolean) });
  const dataPaths = startup?.paths ?? mgmt.paths ?? resolveDataPaths(env);
  const updaterInstallDir = updateOptions?.installDir ? path.resolve(updateOptions.installDir) : PKG_ROOT;
  const updaterOffline = Boolean(updateOptions?.offline || env?.WCU_UPDATE_OFFLINE === '1');

  let boundPort = null;
  let registeredPort = false;
  let accepting = false;
  let closing;
  let server;

  const invoke = (command, payload = {}) => invokeManagement(mgmt, {
    command,
    payload,
    source: 'ui',
    signal: signal ?? undefined,
    identity,
    actor,
    startup,
    env,
  });

  const sendJson = (res, status, data) => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(JSON.stringify(data));
  };

  const isLoopbackPeer = req => {
    const remote = req?.socket?.remoteAddress;
    return Boolean(remote && LOOPBACK_ADDRS.has(String(remote)));
  };

  const hasExactLoopbackHost = req => {
    const parsed = normalizeHostPort(req?.headers?.host);
    return Boolean(parsed && boundPort !== null && parsed.port === boundPort);
  };

  const checkApiTrust = (req, { requireSession = true } = {}) => {
    const headers = req?.headers ?? {};
    if (!isLoopbackPeer(req)) return { ok: false, code: 'UNTRUSTED_REQUEST' };
    if (hasProxyHeaders(headers)) return { ok: false, code: 'UNTRUSTED_REQUEST' };
    if (!hasExactLoopbackHost(req)) return { ok: false, code: 'UNTRUSTED_REQUEST' };
    // Strong isolation from MCP HTTP: never accept Authorization/Bearer tokens on UI endpoints.
    if (headers.authorization !== undefined) {
      return { ok: false, code: 'WCU_CROSS_TOKEN_REJECTED' };
    }
    if (!trustedRequest(req)) return { ok: false, code: 'UNTRUSTED_REQUEST' };
    if (requireSession) {
      const provided = headers['x-wcu-session'];
      if (!safeTokenEqual(String(provided ?? ''), sessionToken)) {
        return { ok: false, code: 'UNTRUSTED_REQUEST' };
      }
    }
    return { ok: true };
  };

  const close = () => closing ??= (async () => {
    accepting = false;
    if (signal) signal.removeEventListener('abort', onAbortSignal);
    if (server) {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
    }
    if (registeredPort && boundPort !== null) {
      try { portRegistry?.unregisterPort(boundPort); } catch { /* ignore */ }
      registeredPort = false;
    }
    try { portRegistry?.setPending?.(false); } catch { /* ignore */ }
    if (ownPortRegistry) {
      try { portRegistry?.close?.(); } catch { /* ignore */ }
    }
    if (ownManagement) {
      await mgmt.close?.().catch(() => {});
    }
  })();

  const onAbortSignal = () => { void close().catch(() => {}); };

  try {
    portRegistry?.setPending?.(true);

    server = createServer(async (req, res) => {
      try {
        if (!accepting) {
          return sendJson(res, 503, { ok: false, error: 'WCU_UI_UNAVAILABLE' });
        }
        const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
        const pathname = parsedUrl.pathname;

        // MCP HTTP endpoint is strictly absent on the Management UI listener.
        if (pathname === '/mcp' || pathname.startsWith('/mcp/')) {
          return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
        }

        if (pathname === '/' && req.method === 'GET') {
          if (!isLoopbackPeer(req) || hasProxyHeaders(req.headers ?? {}) || !hasExactLoopbackHost(req)) {
            return sendJson(res, 403, { ok: false, error: 'FORBIDDEN' });
          }
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'x-frame-options': 'DENY',
            'content-security-policy': "default-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
          });
          res.end(`<!doctype html><meta charset="utf-8"><title>Computer Use MCP</title>
<p id="status">Open the management URL printed by the Computer Use MCP CLI.</p>
<script>
(async () => {
  const token = location.hash.slice(1) || sessionStorage.getItem('wcu-session');
  history.replaceState(null, '', location.pathname);
  if (!token) return;
  const auth = await fetch('/ui/session', { method: 'POST', headers: {
    'x-wcu-request': '1', 'x-wcu-session': token
  } });
  if (!auth.ok) return;
  const session = auth.headers.get('x-wcu-session');
  sessionStorage.setItem('wcu-session', session);
  document.open();
  document.write(await auth.text());
  document.close();
})().catch(() => {});
</script>`);
          return;
        }

        if (pathname === '/ui/session' && req.method === 'POST') {
          const trust = checkApiTrust(req, { requireSession: false });
          if (!trust.ok) return sendJson(res, 403, { ok: false, error: trust.code });
          const offered = String(req.headers['x-wcu-session'] ?? '');
          if (bootstrapToken && safeTokenEqual(offered, bootstrapToken)) bootstrapToken = null;
          else if (!safeTokenEqual(offered, sessionToken)) {
            return sendJson(res, 403, { ok: false, error: 'UNTRUSTED_REQUEST' });
          }
          const reqLocale = parsedUrl.searchParams.get('locale');
          const effectiveLocale = reqLocale ? normalizeUiLocale(reqLocale, { strict: true }) : currentLocale;
          const strings = loadUiStrings(effectiveLocale);
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'x-frame-options': 'DENY',
            'content-security-policy': "default-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
            'x-wcu-session': sessionToken,
          });
          res.end(renderUiHtml({ sessionToken, locale: effectiveLocale, version, strings }));
          return;
        }

        if (!pathname.startsWith('/api/')) {
          return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
        }

        const trust = checkApiTrust(req, { requireSession: true });
        if (!trust.ok) {
          return sendJson(res, 403, { ok: false, error: trust.code });
        }

        // --- Bilingual Locale & Schema Endpoints (C-188) ---
        if (pathname === '/api/locale') {
          if (req.method === 'GET') {
            return sendJson(res, 200, {
              ok: true,
              locale: currentLocale,
              supported: [...SUPPORTED_LOCALES],
              strings: loadUiStrings(currentLocale),
            });
          }
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          currentLocale = normalizeUiLocale(body.locale, { strict: true });
          return sendJson(res, 200, {
            ok: true,
            locale: currentLocale,
            supported: [...SUPPORTED_LOCALES],
            strings: loadUiStrings(currentLocale),
          });
        }

        if (pathname === '/api/i18n') {
          if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const rawLocale = parsedUrl.searchParams.get('locale');
          const resolved = rawLocale ? normalizeUiLocale(rawLocale, { strict: true }) : currentLocale;
          return sendJson(res, 200, { ok: true, locale: resolved, strings: loadUiStrings(resolved) });
        }

        if (pathname === '/api/schema') {
          if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const rawLocale = parsedUrl.searchParams.get('locale');
          const resolved = rawLocale ? normalizeUiLocale(rawLocale, { strict: true }) : currentLocale;
          return sendJson(res, 200, { ok: true, ...buildUiSchemaDescriptor(resolved) });
        }

        // --- Schema-Driven Config Editing, Validation, Debounced Batch Save & Reset ---
        if (pathname === '/api/config') {
          if (req.method === 'GET') return sendJson(res, 200, await invoke('config.show', {}));
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          if (body.op === 'get') return sendJson(res, 200, await invoke('config.get', { path: body.path }));
          if (body.op === 'validate-field') {
            const current = await invoke('config.show', {});
            const checked = validateUiConfigField(body.path, body.value, {
              currentConfig: current?.config ?? null,
              draft: body.draft ?? null,
            });
            return sendJson(res, checked.valid ? 200 : 400, checked);
          }
          if (body.op === 'set') {
            const current = await invoke('config.show', {});
            const checked = validateUiConfigField(body.path, body.value, {
              currentConfig: current?.config ?? null,
              draft: body.draft ?? null,
            });
            if (!checked.valid) return sendJson(res, 400, checked);
            if (!checked.writable) {
              return sendJson(res, 400, {
                ok: false,
                error: 'WCU_SCHEMA_KEY_UNREGISTERED',
                path: body.path,
                message: `Config key "${body.path}" is validated by M3 UI schema but not yet registered in runtime CONFIG_SCHEMA.`,
              });
            }
            return sendJson(res, 200, await invoke('config.set', { path: body.path, value: body.value }));
          }
          if (body.op === 'batch-set') {
            if (!Array.isArray(body.entries) || body.entries.length === 0 || body.entries.length > 64) {
              return sendJson(res, 400, { ok: false, error: 'INVALID_ARGUMENTS', message: 'entries must be a non-empty array of at most 64 {path, value} pairs.' });
            }
            const current = await invoke('config.show', {});
            const draft = {};
            for (const entry of body.entries) {
              if (!entry || typeof entry.path !== 'string') {
                return sendJson(res, 400, { ok: false, error: 'INVALID_ARGUMENTS', message: 'Each batch-set entry requires a string path.' });
              }
              if (entry.path.startsWith('llm.')) draft[entry.path.slice('llm.'.length)] = entry.value;
              else draft[entry.path] = entry.value;
            }
            const errors = [];
            for (const entry of body.entries) {
              const checked = validateUiConfigField(entry.path, entry.value, {
                currentConfig: current?.config ?? null,
                draft,
              });
              if (!checked.valid) {
                errors.push({ path: entry.path, error: checked.error, message: checked.message });
              } else if (!checked.writable) {
                errors.push({
                  path: entry.path,
                  error: 'WCU_SCHEMA_KEY_UNREGISTERED',
                  message: `Config key "${entry.path}" is not yet registered in runtime CONFIG_SCHEMA.`,
                });
              }
            }
            if (errors.length > 0) {
              return sendJson(res, 400, {
                ok: false,
                error: errors[0].error,
                message: errors[0].message,
                errors,
              });
            }
            const applied = [];
            let latest = null;
            for (const entry of body.entries) {
              latest = await invoke('config.set', { path: entry.path, value: entry.value });
              applied.push({ path: entry.path, value: latest.value });
            }
            const shown = await invoke('config.show', {});
            return sendJson(res, 200, { ok: true, applied, config: shown.config, workMode: shown.workMode });
          }
          if (body.op === 'reset') return sendJson(res, 200, await invoke('config.reset', { path: body.path ?? null }));
          if (body.op === 'validate') return sendJson(res, 200, await invoke('config.validate', { object: body.config ?? null, file: body.file ?? null }));
          if (body.op === 'migrate') return sendJson(res, 200, await invoke('config.migrate', { from: body.from ?? null, to: body.to ?? null, dryRun: Boolean(body.dryRun) }));
          return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
        }

        // --- Wizard Aggregator Endpoints (Browser / Extension / Vision / LLM) ---
        if (pathname === '/api/wizards/browser') {
          if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const [cfg, signins] = await Promise.all([
            invoke('config.show', {}),
            invoke('browser.signins.list', {}).catch(err => ({ ok: false, error: err?.message ?? String(err) })),
          ]);
          return sendJson(res, 200, {
            ok: true,
            locale: currentLocale,
            browser: cfg.config?.browser,
            detectedBrowsers: browserVersions(env),
            signins,
          });
        }

        if (pathname === '/api/wizards/extension') {
          if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const [cfg, status] = await Promise.all([
            invoke('config.show', {}),
            invoke('browser.extension', { action: 'status' }).catch(err => ({ ok: false, error: err?.message ?? String(err) })),
          ]);
          const strings = loadUiStrings(currentLocale);
          return sendJson(res, 200, {
            ok: true,
            locale: currentLocale,
            browserExtension: cfg.config?.browser?.extension ?? true,
            browserAttachUser: cfg.config?.browser?.attachUser ?? false,
            browserAttachApp: cfg.config?.browser?.attachApp ?? 'default',
            status: withExtensionGuidance(status, strings),
            steps: [strings.extensionStep1, strings.extensionStep2, strings.extensionStep3].filter(Boolean),
          });
        }

        if (pathname === '/api/wizards/vision' || pathname === '/api/vision') {
          if (req.method === 'GET') {
            const cfg = await invoke('config.show', {});
            const strings = loadUiStrings(currentLocale);
            const wantCheck = parsedUrl.searchParams.get('check') === '1';
            let check = null;
            if (wantCheck) {
              check = typeof onVisionCheck === 'function'
                ? await onVisionCheck({ config: cfg.config, env })
                : await import('./vision-check.mjs').then(m => m.checkVisionEnvironment({ settings: startup?.settings ?? {}, env }));
            }
            return sendJson(res, 200, {
              ok: true,
              locale: currentLocale,
              vision: cfg.config?.vision,
              visionDir: dataPaths.visionDir,
              steps: [strings.visionEnvironment, strings.visionInstall, strings.visionPath, strings.visionTry].filter(Boolean),
              ...(check ? { check } : {}),
            });
          }
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          if (body.op === 'check') {
            const cfg = await invoke('config.show', {});
            const check = typeof onVisionCheck === 'function'
              ? await onVisionCheck({ config: cfg.config, env })
              : await import('./vision-check.mjs').then(m => m.checkVisionEnvironment({ settings: startup?.settings ?? {}, env }));
            return sendJson(res, 200, { ok: true, check });
          }
          if (body.op === 'prepare') {
            return sendJson(res, 200, await invoke('vision.prepare', { dir: body.dir ?? dataPaths.visionDir, python: body.python }));
          }
          return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
        }

        if (pathname === '/api/wizards/llm') {
          if (req.method === 'GET') {
            const cfg = await invoke('config.show', {});
            const llm = {
              provider: cfg.config?.llm?.provider ?? 'off',
              endpoint: cfg.config?.llm?.endpoint ?? '',
              model: cfg.config?.llm?.model ?? '',
              credentialRef: cfg.config?.llm?.credentialRef ?? '',
              maxTokens: cfg.config?.llm?.maxTokens ?? 512,
              timeoutMs: cfg.config?.llm?.timeoutMs ?? 8000,
            };
            const validation = validateLlmConfig(llm);
            return sendJson(res, 200, {
              ok: true,
              locale: currentLocale,
              llm,
              overlayProgressMode: cfg.config?.overlay?.progressMode ?? 'source',
              learning: cfg.config?.learning ?? DEFAULT_CONFIG.learning,
              validation,
              writable: Object.hasOwn(CONFIG_SCHEMA, 'llm.provider'),
              schema: Object.values(M3_LLM_SCHEMA),
            });
          }
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          if (body.op === 'validate') {
            const validation = validateLlmConfig(body.llm ?? {});
            return sendJson(res, validation.valid ? 200 : 400, {
              ok: validation.valid,
              ...validation,
              ...(validation.valid ? {} : { error: 'WCU_LLM_CONFIG_INVALID', message: validation.issues[0]?.message ?? 'Invalid LLM configuration.' }),
            });
          }
          return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
        }

        // --- Overlay Preview & Layout Endpoints ---
        if (pathname === '/api/overlay/layout') {
          if (req.method === 'GET') {
            const cfg = await invoke('config.show', {});
            return sendJson(res, 200, {
              ok: true,
              locale: currentLocale,
              ...buildOverlayLayoutSnapshot(cfg.config, dataPaths.overlayLayoutFile),
            });
          }
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          const allowedKeys = [
            'progressEnabled', 'progressMode', 'progressOpacity', 'progressWidth',
            'progressHeight', 'progressPosition', 'progressX', 'progressY',
            'progressLocked', 'progressLockShortcut',
          ];
          const current = await invoke('config.show', {});
          const patches = [];
          for (const key of allowedKeys) {
            if (!Object.hasOwn(body, key)) continue;
            const dotPath = `overlay.${key}`;
            const checked = validateUiConfigField(dotPath, body[key], { currentConfig: current?.config ?? null });
            if (!checked.valid) {
              return sendJson(res, 400, checked);
            }
            patches.push({ path: dotPath, value: body[key] });
          }
          let persisted = false;
          if (body.persist === true && patches.length > 0) {
            for (const patch of patches) {
              await invoke('config.set', patch);
            }
            persisted = true;
          }
          const refreshed = persisted ? await invoke('config.show', {}) : current;
          const snapshot = buildOverlayLayoutSnapshot(refreshed.config, dataPaths.overlayLayoutFile);
          // Apply non-persisted preview draft values into returned preview geometry
          if (!persisted && patches.length > 0) {
            for (const patch of patches) {
              snapshot.overlay[patch.path.slice('overlay.'.length)] = patch.value;
            }
          }
          let previewResult = null;
          if (body.triggerOverlay === true) {
            previewResult = typeof onOverlayPreview === 'function'
              ? await onOverlayPreview({ progress: true, layout: snapshot.overlay })
              : await invoke('overlay.preview', { progress: true, instanceId: body.instanceId ?? null });
          }
          return sendJson(res, 200, {
            ok: true,
            persisted,
            previewTriggered: Boolean(previewResult),
            ...(previewResult ? { preview: previewResult } : {}),
            ...snapshot,
          });
        }

        if (pathname === '/api/overlay/preview') {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          const result = typeof onOverlayPreview === 'function'
            ? await onOverlayPreview({ progress: Boolean(body.progress) })
            : await invoke('overlay.preview', { progress: Boolean(body.progress), instanceId: body.instanceId ?? null });
          return sendJson(res, 200, result);
        }

        // --- Managed Updater & Readiness Endpoints (C-189 / CFG-049 / CFG-050) ---
        if (pathname === '/api/update/status') {
          if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const cfg = await invoke('config.show', {});
          return sendJson(res, 200, getUpdateStatus({
            installDir: updaterInstallDir,
            config: cfg.config,
            env,
            offline: updaterOffline,
            currentVersion: updateOptions?.currentVersion ?? null,
          }));
        }

        if (pathname === '/api/update-ready') {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          if (isUpdateLocked(updaterInstallDir)) {
            return sendJson(res, 200, { ok: true, ready: false, checked: false, code: 'OPERATION_BUSY' });
          }
          const probeFn = updateOptions?.probe ?? probeReplaceable;
          const probeRes = await probeFn(updaterInstallDir, { managed: Boolean(updateOptions?.installDir) });
          return sendJson(res, 200, { ok: true, ...probeRes });
        }

        if (pathname === '/api/update') {
          const cfg = await invoke('config.show', {});
          const policy = evaluateAutoUpdatePolicy({
            config: cfg.config,
            installDir: updaterInstallDir,
            offline: updaterOffline,
            env,
          });
          if (req.method === 'GET') {
            if (parsedUrl.searchParams.get('mode') === 'status') {
              return sendJson(res, 200, getUpdateStatus({
                installDir: updaterInstallDir,
                config: cfg.config,
                env,
                offline: updaterOffline,
                currentVersion: updateOptions?.currentVersion ?? null,
              }));
            }
            if (updaterOffline) {
              return sendJson(res, 200, {
                ok: true,
                skipped: true,
                offline: true,
                updateAvailable: false,
                currentVersion: updateOptions?.currentVersion ?? policy.currentVersion ?? version,
                notices: policy.notices,
              });
            }
            const resCheck = (updateOptions?.registries || updateOptions?.fetchImpl || updateOptions?.installDir)
              ? await checkStandaloneUpdate({
                currentVersion: updateOptions?.currentVersion ?? policy.currentVersion ?? version,
                registries: updateOptions?.registries,
                fetchImpl: updateOptions?.fetchImpl ?? fetch,
              })
              : await invoke('update.check', {});
            return sendJson(res, 200, { ...resCheck, managed: policy.managed, notices: policy.notices });
          }
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          const op = body.op ?? 'status';
          const effectiveOffline = Boolean(updaterOffline || body.offline);
          if (op === 'status') {
            return sendJson(res, 200, getUpdateStatus({
              installDir: updaterInstallDir,
              config: cfg.config,
              env,
              offline: effectiveOffline,
              currentVersion: updateOptions?.currentVersion ?? null,
            }));
          }
          if (op === 'auto-policy') {
            return sendJson(res, 200, {
              ok: true,
              ...evaluateAutoUpdatePolicy({
                config: cfg.config,
                installDir: updaterInstallDir,
                offline: effectiveOffline,
                env,
              }),
            });
          }
          if (op === 'check') {
            if (effectiveOffline) {
              return sendJson(res, 200, { ok: true, skipped: true, offline: true, updateAvailable: false, notices: policy.notices });
            }
            const resCheck = (updateOptions?.registries || updateOptions?.fetchImpl || updateOptions?.installDir)
              ? await checkStandaloneUpdate({
                currentVersion: updateOptions?.currentVersion ?? policy.currentVersion ?? version,
                registries: updateOptions?.registries,
                fetchImpl: updateOptions?.fetchImpl ?? fetch,
              })
              : await invoke('update.check', {});
            return sendJson(res, 200, { ...resCheck, managed: policy.managed, notices: policy.notices });
          }
          if (op === 'stage') {
            if (effectiveOffline && typeof updateOptions?.stageUpdate !== 'function') {
              return sendJson(res, 503, { ok: false, error: 'UPDATE_OFFLINE', message: 'Cannot stage update while offline.' });
            }
            const check = await checkStandaloneUpdate({
              currentVersion: updateOptions?.currentVersion ?? policy.currentVersion ?? version,
              registries: updateOptions?.registries,
              fetchImpl: updateOptions?.fetchImpl ?? fetch,
            });
            const staged = await stageStandaloneUpdate({
              installDir: updaterInstallDir,
              targetVersion: body.targetVersion ?? check.latestVersion,
              currentVersion: updateOptions?.currentVersion ?? policy.currentVersion ?? version,
              manifest: check.manifest,
              registries: updateOptions?.registries,
              fetchImpl: updateOptions?.fetchImpl ?? fetch,
              stageUpdate: updateOptions?.stageUpdate,
              verifyInstall: updateOptions?.verifyInstall,
            });
            return sendJson(res, 200, staged);
          }
          if (op === 'apply') {
            const status = getUpdateStatus({
              installDir: updaterInstallDir,
              config: cfg.config,
              env,
              offline: effectiveOffline,
              currentVersion: updateOptions?.currentVersion ?? null,
            });
            if (body.fromStaged || (effectiveOffline && status.staged?.available)) {
              const applied = await applyStandaloneUpdate({
                installDir: updaterInstallDir,
                targetVersion: body.targetVersion ?? status.staged?.version,
                currentVersion: updateOptions?.currentVersion ?? policy.currentVersion ?? version,
                fromStaged: true,
                probe: updateOptions?.probe,
                verifyInstall: updateOptions?.verifyInstall,
                keepBackup: true,
              });
              return sendJson(res, 200, applied);
            }
            if (effectiveOffline && typeof updateOptions?.stageUpdate !== 'function') {
              return sendJson(res, 503, { ok: false, error: 'UPDATE_OFFLINE', message: 'Cannot apply update while offline.' });
            }
            const check = await checkStandaloneUpdate({
              currentVersion: updateOptions?.currentVersion ?? policy.currentVersion ?? version,
              registries: updateOptions?.registries,
              fetchImpl: updateOptions?.fetchImpl ?? fetch,
            });
            const applied = await applyStandaloneUpdate({
              installDir: updaterInstallDir,
              targetVersion: body.targetVersion ?? check.latestVersion,
              currentVersion: updateOptions?.currentVersion ?? policy.currentVersion ?? version,
              manifest: check.manifest,
              registries: updateOptions?.registries,
              fetchImpl: updateOptions?.fetchImpl ?? fetch,
              stageUpdate: updateOptions?.stageUpdate,
              verifyInstall: updateOptions?.verifyInstall,
              probe: updateOptions?.probe,
              keepBackup: true,
            });
            return sendJson(res, 200, applied);
          }
          if (op === 'rollback') {
            const rolled = await rollbackStandaloneUpdate({
              installDir: updaterInstallDir,
              probe: updateOptions?.probe,
            });
            return sendJson(res, 200, rolled);
          }
          return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
        }

        // --- Workflows, Notes, Browser, Diagnostics, Session, HTTP, Learn ---
        if (pathname === '/api/workflows') {
          if (req.method === 'GET') return sendJson(res, 200, await invoke('workflows.list', {}));
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          if (body.op === 'show') return sendJson(res, 200, await invoke('workflows.show', { name: body.name }));
          if (body.op === 'edit') return sendJson(res, 200, await invoke('workflows.edit', body));
          if (body.op === 'enable') return sendJson(res, 200, await invoke('workflows.enable', body));
          if (body.op === 'disable') return sendJson(res, 200, await invoke('workflows.disable', body));
          if (body.op === 'recheck') return sendJson(res, 200, await invoke('workflows.clearRecheck', body));
          if (body.op === 'prepare-delete') return sendJson(res, 200, await invoke('workflows.prepareDelete', body));
          if (body.op === 'delete') return sendJson(res, 200, await invoke('workflows.confirmDelete', { name: body.name, token: body.token }));
          return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
        }

        if (pathname === '/api/notes') {
          if (req.method === 'GET') return sendJson(res, 200, await invoke('notes.list', {}));
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          if (['enable', 'disable', 'edit', 'prepare-delete'].includes(body.op) && !body.revision) {
            throw uiError('WCU_VERSION_CONFLICT', 'Refresh the note before changing it.', 409);
          }
          if (body.op === 'show-app') return sendJson(res, 200, await invoke('notes.showApp', { appKey: body.appKey }));
          if (body.op === 'show') return sendJson(res, 200, await invoke('notes.show', { appKey: body.appKey, id: body.id }));
          if (body.op === 'edit') return sendJson(res, 200, await invoke('notes.edit', body));
          if (body.op === 'enable') return sendJson(res, 200, await invoke('notes.enable', { appKey: body.appKey, id: body.id, revision: body.revision }));
          if (body.op === 'disable') return sendJson(res, 200, await invoke('notes.disable', { appKey: body.appKey, id: body.id, revision: body.revision }));
          if (body.op === 'prepare-delete') return sendJson(res, 200, await invoke('notes.prepareDelete', { appKey: body.appKey, id: body.id, revision: body.revision }));
          if (body.op === 'delete') return sendJson(res, 200, await invoke('notes.confirmDelete', { appKey: body.appKey, id: body.id, token: body.token }));
          return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
        }

        if (pathname === '/api/browser/signins') {
          if (req.method === 'GET') return sendJson(res, 200, await invoke('browser.signins.list', {}));
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          if (body.op === 'prepare-clear' && !body.revision) {
            throw uiError('WCU_VERSION_CONFLICT', 'Refresh profiles before clearing.', 409);
          }
          if (body.op === 'prepare-clear') return sendJson(res, 200, await invoke('browser.signins.prepareClear', body));
          if (body.op === 'clear') return sendJson(res, 200, await invoke('browser.signins.clear', body));
          return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
        }

        if (pathname === '/api/browser/extension') {
          if (!['GET', 'POST'].includes(req.method)) return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const action = req.method === 'GET' ? 'status' : (await readJsonBody(req)).action ?? 'status';
          const result = await invoke('browser.extension', { action });
          return sendJson(res, 200, action === 'status' ? withExtensionGuidance(result, loadUiStrings(currentLocale)) : result);
        }

        if (pathname === '/api/browser/check') {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          return sendJson(res, 200, await invoke('browser.check', { executable: body.executable }));
        }

        if (pathname === '/api/diagnostics') {
          if (req.method === 'GET') {
            const instanceId = parsedUrl.searchParams.get('instance') || undefined;
            const rawRecent = await invoke('diagnostics.recent', instanceId ? { instanceId } : {});
            const recent = redactRecentDiagnostics(rawRecent, { redact });
            return sendJson(res, 200, { ok: true, recent });
          }
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          const instanceId = typeof body.instanceId === 'string' && body.instanceId ? body.instanceId : undefined;
          const [cfg, rawRecent, ext] = await Promise.all([
            invoke('config.show', {}),
            invoke('diagnostics.recent', instanceId ? { instanceId } : {}),
            invoke('browser.extension', { action: 'status' }).catch(err => ({ ok: false, error: redact(err?.message ?? String(err)) })),
          ]);
          const recent = redactRecentDiagnostics(rawRecent, { redact });
          const report = {
            ok: true,
            version,
            workMode: cfg.workMode,
            configNotices: cfg.configNotices ?? [],
            configSummary: cfg.config,
            extension: ext,
            recent,
          };
          if (typeof body.exportPath === 'string' && body.exportPath.trim()) {
            const offline = env.WCU_RUN_LIVE_DESKTOP === '0' || process.env.WCU_RUN_LIVE_DESKTOP === '0' || env.NODE_ENV === 'test';
            const exported = await exportDiagnostics({
              standalone: true,
              version,
              settings: startup?.settings ?? {},
              configSummary: cfg.config,
              extension: ext,
              calls: recent.calls,
              recentFailures: recent.failures,
              host: 'computer-use-mcp',
              hostLocale: env.WCU_LOCALE || currentLocale || 'en',
              env,
              exportPath: body.exportPath,
              facts: {
                system: offline ? { platform: process.platform } : await systemFacts().catch(() => ({})),
                browsers: browserVersions(env),
                logs: recent.logs.length ? recent.logs : pluginLogLines(standaloneLogDirs(env)),
              },
              saveAs: null,
            });
            return sendJson(res, 200, { ...report, exported });
          }
          return sendJson(res, 200, report);
        }

        if (pathname === '/api/session') {
          if (req.method === 'GET') {
            return sendJson(res, 200, await invoke('session.status', { instanceId: parsedUrl.searchParams.get('instance') ?? null }));
          }
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          if (body.op === 'set') return sendJson(res, 200, await invoke('session.set', body));
          if (body.op === 'begin') return sendJson(res, 200, await invoke('session.begin', body));
          if (body.op === 'end') return sendJson(res, 200, await invoke('session.end', body));
          if (body.op === 'resume') return sendJson(res, 200, await invoke('resume', body));
          if (body.op === 'stop') return sendJson(res, 200, await invoke('stop', body));
          if (body.op === 'approve') return sendJson(res, 200, await invoke('approve', body));
          return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
        }

        if (pathname === '/api/http') {
          if (req.method === 'GET') return sendJson(res, 200, await invoke('http.list', {}));
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          if (body.op === 'pair') return sendJson(res, 200, await invoke('http.pair', { label: body.label, out: body.out }));
          if (body.op === 'revoke') return sendJson(res, 200, await invoke('http.revoke', { clientId: body.clientId }));
          if (body.op === 'stop') return sendJson(res, 200, await invoke('http.stop', { instanceId: body.instanceId ?? null }));
          return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
        }

        if (pathname === '/api/learn') {
          if (req.method === 'GET') return sendJson(res, 200, await invoke('learn.status', {}));
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
          const body = await readJsonBody(req);
          if (body.op === 'review') return sendJson(res, 200, await invoke('learn.reviewNow', { reviewer: body.reviewer }));
          return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
        }

        return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
      } catch (error) {
        const status = Number.isInteger(error?.status) ? error.status : 500;
        const code = error?.code || 'INTERNAL_ERROR';
        sendJson(res, status, { ok: false, error: code, message: String(error?.message ?? error) });
      }
    });

    server.listen(numericPort, normalizedHost);
    await once(server, 'listening');
    const addr = server.address();
    boundPort = typeof addr === 'object' && addr ? addr.port : numericPort;

    if (portRegistry) {
      portRegistry.registerPort(boundPort, 'ui');
      registeredPort = true;
    }

    if (signal) {
      if (signal.aborted) {
        await close();
        throw signal.reason ?? uiError('COMPUTER_USE_CANCELLED', 'Local UI server aborted during startup.', 499);
      }
      signal.addEventListener('abort', onAbortSignal, { once: true });
    }

    portRegistry?.setPending?.(false);
    accepting = true;

    const hostLiteral = normalizedHost === '::1' ? '[::1]' : normalizedHost;
    const url = `http://${hostLiteral}:${boundPort}`;

    return {
      server,
      host: normalizedHost,
      port: boundPort,
      locale: currentLocale,
      url,
      launchUrl: url + '#' + bootstrapToken,
      sessionToken,
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
