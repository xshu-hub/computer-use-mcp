// Node validation, CLI commands, and the local UI share these settings.
import { TOOL_NAMES } from './catalog.mjs';
import { isDefaultIndicatorText } from './overlay-strings.mjs';
import {
  BROWSER_SIGNIN_MODES,
  BROWSER_SIGNIN_MATCH_MODES,
  BROWSER_SIGNIN_ISOLATIONS,
  MAX_SIGNIN_SITES,
  MAX_SIGNIN_SITE_LENGTH,
  normalizeSignInSites,
} from './browser-signin-policy.mjs';

// Default activity indicators by locale (CFG-045).
export const STANDALONE_INDICATOR_DEFAULTS = Object.freeze({
  zh: 'Computer Use MCP 正在使用你的电脑',
  en: 'Computer Use MCP is using your computer',
  ru: 'Computer Use MCP использует ваш компьютер',
});

// Custom browsers use a Firefox or Chromium executable from browserPath.
export const BROWSER_APPS = Object.freeze(['default', 'edge', 'chrome', 'firefox', 'custom']);
export const STOP_SHORTCUT_PATTERN = /^(?:(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?(?:Win\+)?(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Enter|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Up|Down|Left|Right|Pause|CapsLock|NumLock|ScrollLock))?$/;
export const BROWSER_SESSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const toggle = (value, description) => ({ type: 'boolean', default: value, description });
const choice = (values, value, description, extra = {}) => ({ type: 'enum', values: Object.freeze(values), default: value, description, ...extra });
const integer = (min, max, value, description, extra = {}) => ({ type: 'integer', min, max, default: value, description, ...extra });
const shortcut = description => ({ type: 'shortcut', default: '', description });
const command = () => integer(0, Number.MAX_SAFE_INTEGER, 0, undefined, { draft: false, command: true });
const stringList = (description, extra = {}) => ({ type: 'stringArray', default: Object.freeze([]), description, ...extra });

// Flat settings include persistent options and transient command tokens.
export const SETTINGS_SCHEMA = Object.freeze(Object.fromEntries(Object.entries({
  computerUseEnabled: toggle(true, '启用桌面操控 / Enable Computer Use'),
  chatDefault: choice(['on', 'off'], 'on', '新会话默认 / New sessions start'),
  visualControlsEnabled: toggle(false, '本地视觉控件识别 / Local visual controls'),
  visualFallbackMode: choice(['auto', 'explicit'], 'auto', '视觉识别触发方式 / Visual recognition trigger'),
  visualPython: { type: 'text', default: '', maxLength: 1024, allowEmpty: true, description: '视觉模型 Python 路径 / Visual model Python executable' },
  desktopTarget: choice(['quiet', 'fast'], 'quiet', '工作方式 / Work mode'),
  browserEnabled: toggle(true, '启用浏览器操控 / Enable Browser Use'),
  browserFirst: toggle(true, '网页优先使用浏览器通道 / Prefer browser use for web pages'),
  browserVisible: toggle(true, '显示专用浏览器窗口 / Show the dedicated browser'),
  browserApp: choice(BROWSER_APPS, 'default', '使用的浏览器 / Browser'),
  browserPath: { type: 'text', default: '', maxLength: 1024, allowEmpty: true, description: '自定义浏览器路径 / Custom browser executable' },
  browserSignIn: toggle(false, '记住登录 / Keep sign-ins'),
  browserSignInMode: choice(BROWSER_SIGNIN_MODES, 'all', '保留登录范围 / Keep sign-ins scope'),
  browserSignInMatch: choice(BROWSER_SIGNIN_MATCH_MODES, 'subdomains', '网站域名匹配方式 / Site domain matching'),
  browserSignInIsolation: choice(BROWSER_SIGNIN_ISOLATIONS, 'isolated', '白名单登录数据隔离方式 / Selected-sites sign-in isolation'),
  browserSignInSites: { type: 'domains', default: Object.freeze([]), maxItems: MAX_SIGNIN_SITES, maxLength: MAX_SIGNIN_SITE_LENGTH, description: '允许保留登录的网站 / Sites allowed to keep sign-ins' },
  browserAttachUser: toggle(false, '远程调试连接 / Remote debugging'),
  browserAttachApp: choice(['default', 'chrome', 'edge'], 'default', '远程调试的浏览器 / Remote debugging browser'),
  browserExtension: toggle(true, '浏览器扩展 / Browser extension'),
  taskListMode: choice(['plan', 'auto'], 'auto', '任务清单：调用方计划或自动分组 / Task list: client plan or automatic grouping'),
  progressOverlayEnabled: toggle(true, '思考与操作浮窗 / Progress overlay'),
  progressOverlayMode: choice(['source', 'summary'], 'source', '浮窗内容：原文或 AI 总结 / Overlay content: source or AI summary'),
  progressOverlayOpacity: integer(20, 100, 60, '浮窗不透明度（%） / Overlay opacity (%)'),
  progressOverlayWidth: integer(240, 1600, 360, '浮窗宽度 / Overlay width'),
  progressOverlayHeight: integer(160, 1600, 240, '浮窗高度 / Overlay height'),
  progressOverlayPosition: choice(['top-right', 'top-left', 'bottom-right', 'bottom-left', 'custom'], 'top-right', '浮窗位置 / Overlay position'),
  progressOverlayX: integer(-32768, 32767, 80, '浮窗 X / Overlay X'),
  progressOverlayY: integer(-32768, 32767, 80, '浮窗 Y / Overlay Y'),
  progressOverlayLocked: toggle(true, '锁定浮窗并穿透鼠标 / Lock overlay and pass through input'),
  progressLockShortcut: shortcut('浮窗锁定快捷键 / Overlay lock shortcut'),
  progressPreviewToken: command(),
  mode: choice(['lite', 'full', 'lazy'], 'full', '启动工具模式 / Startup tool mode', { draft: false }),
  toolPreset: choice(['auto', 'full', 'lite', 'lazy', 'custom'], 'auto', '工具加载方案 / Tool preset', { clientDefault: 'full' }),
  enabledTools: { type: 'tools', default: TOOL_NAMES, description: '启用的工具 / Enabled tools' },
  indicatorEnabled: toggle(true, '接管提示 / Takeover indicator'),
  cursorIndicatorEnabled: toggle(true, '鼠标指示 / Pointer indicator'),
  remoteIndicatorVisible: toggle(true, '远程与录屏可见 / Visible in remote sessions and recordings'),
  indicatorStopHint: toggle(true, '在提示条上显示停止键 / Show the stop key on the banner'),
  indicatorText: { type: 'text', default: STANDALONE_INDICATOR_DEFAULTS.zh, maxLength: 120, description: '提示文字 / Banner text' },
  indicatorPosition: choice(['top', 'bottom'], 'top', '提示位置 / Banner position'),
  indicatorIdleMs: integer(200, 3000, 800, '结束后隐藏延时（毫秒） / Hide delay (ms)'),
  stopShortcut: shortcut('自定义停止快捷键 / Custom stop shortcut'),
  updateCheck: toggle(true, '自动检查更新 / Auto-check for updates'),
  autoUpdate: toggle(false, '启动时自动更新 / Auto-update at startup'),
  learningMode: choice(['off', 'explicit', 'auto'], 'explicit', '自我学习 / Self-learning'),
  learningFrequency: choice(['daily', 'weekly', 'tasks20'], 'weekly', '整理频率 / Review frequency'),
  previewToken: command(),
}).map(([key, field]) => [key, Object.freeze({ draft: true, ...field })])));

export const DEFAULT_SETTINGS = Object.freeze(Object.fromEntries(Object.entries(SETTINGS_SCHEMA).map(([key, field]) => [key, field.default])));
export const CLIENT_DEFAULT_SETTINGS = Object.freeze(Object.fromEntries(Object.entries(SETTINGS_SCHEMA).filter(([, field]) => field.draft).map(([key, field]) => [key, field.clientDefault ?? field.default])));
export const SETTING_CHOICES = Object.freeze(Object.fromEntries(Object.entries(SETTINGS_SCHEMA).filter(([, field]) => field.type === 'enum').map(([key, field]) => [key, field.values])));
export const SETTING_SWITCHES = Object.freeze(Object.keys(SETTINGS_SCHEMA).filter(key => SETTINGS_SCHEMA[key].type === 'boolean'));

// Map flat settings to their canonical nested config paths.
export const FLAT_TO_NESTED_PATH = Object.freeze({
  computerUseEnabled: 'computerUseEnabled',
  chatDefault: 'session.defaultEnabled',
  visualControlsEnabled: 'vision.enabled',
  visualFallbackMode: 'vision.fallbackMode',
  visualPython: 'vision.python',
  desktopTarget: 'desktopTarget',
  browserEnabled: 'browser.enabled',
  browserFirst: 'browser.first',
  browserVisible: 'browser.visible',
  browserApp: 'browser.app',
  browserPath: 'browser.path',
  browserSignIn: 'browser.signIn',
  browserSignInMode: 'browser.signInMode',
  browserSignInMatch: 'browser.signInMatch',
  browserSignInIsolation: 'browser.signInIsolation',
  browserSignInSites: 'browser.signInSites',
  browserAttachUser: 'browser.attachUser',
  browserAttachApp: 'browser.attachApp',
  browserExtension: 'browser.extension',
  taskListMode: 'taskListMode',
  progressOverlayEnabled: 'overlay.progressEnabled',
  progressOverlayMode: 'overlay.progressMode',
  progressOverlayOpacity: 'overlay.progressOpacity',
  progressOverlayWidth: 'overlay.progressWidth',
  progressOverlayHeight: 'overlay.progressHeight',
  progressOverlayPosition: 'overlay.progressPosition',
  progressOverlayX: 'overlay.progressX',
  progressOverlayY: 'overlay.progressY',
  progressOverlayLocked: 'overlay.progressLocked',
  progressLockShortcut: 'overlay.progressLockShortcut',
  mode: 'tools.mode',
  toolPreset: 'tools.preset',
  enabledTools: 'tools.enabledTools',
  indicatorEnabled: 'indicator.enabled',
  cursorIndicatorEnabled: 'indicator.cursorEnabled',
  remoteIndicatorVisible: 'indicator.remoteVisible',
  indicatorStopHint: 'indicator.stopHint',
  indicatorText: 'indicator.text',
  indicatorPosition: 'indicator.position',
  indicatorIdleMs: 'indicator.idleMs',
  stopShortcut: 'control.stopShortcut',
  updateCheck: 'update.check',
  autoUpdate: 'update.auto',
  learningMode: 'learning.mode',
  learningFrequency: 'learning.frequency',
});

export const NESTED_TO_FLAT_KEY = Object.freeze(
  Object.fromEntries(Object.entries(FLAT_TO_NESTED_PATH).map(([flat, nested]) => [nested, flat])),
);

// Map concurrency environment variables to config paths.
export const CONCURRENCY_ENV_MAP = Object.freeze({
  WCU_BROWSER_SESSION: 'concurrency.defaultBrowserSession',
  WCU_MAX_BROWSER_SESSIONS: 'concurrency.maxBrowserSessions',
  WCU_MAX_TABS_PER_SESSION: 'concurrency.maxTabsPerSession',
  WCU_MAX_TOTAL_TABS: 'concurrency.maxTotalTabs',
  WCU_MAX_BROWSER_PROCESSES: 'concurrency.maxBrowserProcesses',
  WCU_MAX_INFLIGHT_BROWSER: 'concurrency.maxInFlightBrowserCalls',
  WCU_MAX_CONCURRENT_SCREENSHOTS: 'concurrency.maxConcurrentScreenshots',
  WCU_BROWSER_SESSION_IDLE_MS: 'concurrency.browserSessionIdleMs',
  WCU_NAMED_BROWSER_VISIBILITY: 'concurrency.namedBrowserVisibility',
  WCU_CONCURRENT_SIGNIN_POLICY: 'concurrency.signInPolicy',
  WCU_DESKTOP_CONTENTION: 'concurrency.desktopContentionMode',
  WCU_DESKTOP_QUEUE_TIMEOUT_MS: 'concurrency.desktopQueueTimeoutMs',
  WCU_DESKTOP_MAX_WAITERS: 'concurrency.desktopMaxWaiters',
  WCU_ARM_ESC_FOR_BROWSER: 'failsafe.armEscForBrowser',
  WCU_BROKER_MODE: 'concurrency.brokerMode',
});

export function llmConfigError(detail) {
  return Object.assign(new Error(`WCU_LLM_CONFIG_INVALID: ${detail}`), { code: 'WCU_LLM_CONFIG_INVALID' });
}

// Check the literal authority before WHATWG URL parsing can canonicalize an
// alternate numeric address to a loopback address.
export function parseLlmEndpoint(value) {
  if (value === '') return null;
  const authority = typeof value === 'string' && !/[\s\\?#\x00-\x1f\x7f]/u.test(value)
    && /^https?:\/\/([^/]+)/i.exec(value)?.[1];
  const url = authority && !authority.includes('@') && URL.parse(value);
  const loopback = Boolean(authority && /^(?:127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(authority));
  if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw llmConfigError('llm.endpoint must use HTTPS or literal loopback HTTP without user information, query or fragment.');
  }
  return { url, loopback };
}

// Configuration registry.
const rawConfigSchema = {};
for (const [flatKey, nestedPath] of Object.entries(FLAT_TO_NESTED_PATH)) {
  const base = SETTINGS_SCHEMA[flatKey];
  if (nestedPath === 'desktopTarget') {
    rawConfigSchema[nestedPath] = {
      ...base,
      values: Object.freeze(['quiet', 'fast', 'direct']),
      legacyKey: flatKey,
    };
  } else {
    rawConfigSchema[nestedPath] = { ...base, legacyKey: flatKey };
  }
}

Object.assign(rawConfigSchema, {
  imageMode: choice(['inline', 'file'], 'inline', '图像回传模式 / Image return mode'),
  'policy.mode': choice(['standard', 'guarded', 'strict'], 'standard', '策略模式 / Policy mode'),
  'policy.approvalMode': choice(['prompt', 'full-access'], 'prompt', '审批模式 / Approval mode'),
  'policy.approvalChannel': choice(['auto', 'elicitation', 'native'], 'auto', '审批渠道 / Approval channel'),
  'policy.approvalTimeoutMs': integer(1, 3600000, 45000, '审批超时（毫秒） / Approval timeout (ms)'),
  'policy.allowLaunchArguments': toggle(false, '允许启动带参数 / Allow launch arguments'),
  'policy.allowedLaunchPrograms': stringList('免审批启动程序 / Allowed launch programs'),
  'policy.allowedApps': stringList('允许操作的应用 / Allowed apps'),
  'policy.blockedHotkeys': stringList('额外禁用快捷键 / Blocked hotkeys'),
  'policy.allowTemporaryPaste': toggle(true, '允许临时剪贴板粘贴 / Allow temporary clipboard paste'),
  'policy.stopLatchUntilResume': toggle(false, '急停后锁定直到显式恢复 / Latch stop until explicit resume'),
  'policy.lockedSettings': stringList('受管策略锁定的配置路径 / Managed locked config paths'),
  'privacy.discovery': choice(['native', 'anonymous'], 'native', '窗口发现隐私模式 / Window discovery privacy mode'),
  'privacy.windowCapture': choice(['standard', 'no-occluded-fallback', 'print-window-only'], 'standard', '窗口截图隐私模式 / Window capture privacy mode'),
  'guard.protectParentHost': toggle(false, '保护父宿主进程 / Protect parent host process'),
  'guard.hostPid': { type: 'nullableInteger', min: 1, max: 2147483647, default: null, description: '受保护宿主 PID / Protected host PID' },
  'guard.hostExecutable': { type: 'text', default: '', maxLength: 1024, allowEmpty: true, description: '受保护宿主可执行路径 / Protected host executable' },
  'session.requireInitialPlan': toggle(false, '可信轮次要求首调计划 / Require initial plan on trusted turns'),
  'learning.requireExplicitIntent': toggle(false, 'experience.recent 需要显式意图 / Require explicit intent for experience.recent'),
  'failsafe.cornerEnabled': toggle(true, '启用角落急停 / Enable corner failsafe'),
  'browser.allowedFileRoots': stringList('允许浏览器读取的本地目录 / Allowed local file roots'),
  'browser.allowedUploadRoots': stringList('允许上传的本地目录 / Allowed local upload roots'),
  'browser.profileDir': { type: 'text', default: '', maxLength: 1024, allowEmpty: true, description: '浏览器 profile 根目录 / Browser profile root' },
  'browser.downloadsDir': { type: 'text', default: '', maxLength: 1024, allowEmpty: true, description: '浏览器下载目录 / Browser downloads directory' },
  'browser.cdpUrl': { type: 'url', protocols: Object.freeze(['http:', 'https:', 'ws:', 'wss:']), default: '', maxLength: 2048, allowEmpty: true, description: '外部 CDP 端点 / External CDP endpoint' },
  'browser.bidiUrl': { type: 'url', protocols: Object.freeze(['ws:', 'wss:']), default: '', maxLength: 2048, allowEmpty: true, description: '外部 WebDriver BiDi 端点 / External WebDriver BiDi endpoint' },
  'concurrency.defaultBrowserSession': { type: 'browserSession', default: '', allowEmpty: true, description: '默认具名浏览器工作区 / Default named browser session' },
  'concurrency.maxBrowserSessions': integer(1, 32, 8, '每连接最大具名工作区 / Max named browser sessions per connection'),
  'concurrency.maxTabsPerSession': integer(1, 32, 8, '每工作区最大标签数 / Max tabs per session'),
  'concurrency.maxTotalTabs': integer(1, 128, 32, '每控制器最大总标签数 / Max total tabs per controller'),
  'concurrency.maxBrowserProcesses': integer(1, 16, 4, '最大临时专用浏览器进程数 / Max ephemeral browser processes'),
  'concurrency.maxInFlightBrowserCalls': integer(1, 64, 16, '最大在途具名浏览器调用数 / Max in-flight browser calls'),
  'concurrency.maxConcurrentScreenshots': integer(1, 8, 4, '最大并发具名截图数 / Max concurrent screenshots'),
  'concurrency.browserSessionIdleMs': integer(60000, 7200000, 600000, '具名工作区空闲回收时间（毫秒） / Idle session TTL (ms)'),
  'concurrency.namedBrowserVisibility': choice(['headless', 'inherit'], 'headless', '具名临时浏览器可见性 / Named browser visibility'),
  'concurrency.signInPolicy': choice(['share_tabs', 'ephemeral_context'], 'share_tabs', '并发持久登录策略 / Concurrent sign-in policy'),
  'concurrency.desktopContentionMode': choice(['smart_queue', 'fail_fast'], 'smart_queue', '桌面争用排队模式 / Desktop contention mode'),
  'concurrency.desktopQueueTimeoutMs': integer(0, 60000, 15000, '桌面排队最长等待（毫秒） / Desktop queue timeout (ms)'),
  'concurrency.desktopMaxWaiters': integer(0, 32, 8, '桌面最大排队数 / Max desktop waiters'),
  'failsafe.armEscForBrowser': toggle(false, '仅后台浏览器活动时武装 Esc / Arm Esc for background browser activity'),
  'concurrency.brokerMode': choice(['auto', 'off'], 'auto', '本机 Broker 模式 / Local broker mode'),
  'llm.provider': choice(['off', 'openai-compatible'], 'off', '外部文本模型提供者 / External text model provider'),
  'llm.endpoint': { type: 'url', default: '', allowEmpty: true, description: '完整模型端点 / Full chat completions endpoint' },
  'llm.model': { type: 'text', default: '', allowEmpty: true, maxLength: 128, description: '模型名称 / Model name' },
  'llm.credentialRef': choice(['', 'env:WCU_LLM_API_KEY', 'file:llm-key'], '', '凭据引用 / Credential reference'),
  'llm.maxTokens': integer(1, 4096, 512, '模型输出 token 上限 / Model output token limit'),
  'llm.timeoutMs': integer(100, 30000, 8000, '模型超时（毫秒） / Model timeout (ms)'),
});

export const CONFIG_SCHEMA = Object.freeze(
  Object.fromEntries(Object.entries(rawConfigSchema).map(([p, def]) => [p, Object.freeze({ path: p, ...def })])),
);

export const CONFIG_PATHS = Object.freeze(Object.keys(CONFIG_SCHEMA));

function setNested(target, dotPath, value) {
  const parts = dotPath.split('.');
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!cur[seg] || typeof cur[seg] !== 'object' || Array.isArray(cur[seg])) cur[seg] = {};
    cur = cur[seg];
  }
  cur[parts[parts.length - 1]] = value;
}

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  for (const val of Object.values(obj)) deepFreeze(val);
  return Object.freeze(obj);
}

function buildDefaultConfig() {
  const root = {};
  for (const [dotPath, field] of Object.entries(CONFIG_SCHEMA)) {
    const val = Array.isArray(field.default) ? [...field.default] : field.default;
    setNested(root, dotPath, val);
  }
  return deepFreeze(root);
}

export const DEFAULT_CONFIG = buildDefaultConfig();

export function isKnownDefaultIndicatorText(text) {
  const trimmed = String(text ?? '').trim();
  return isDefaultIndicatorText(trimmed) || Object.values(STANDALONE_INDICATOR_DEFAULTS).includes(trimmed);
}

export function validateFieldDefinition(name, field, value) {
  if (!field) throw new Error('Unknown setting: ' + name);
  if (field.type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`${name} must be boolean`);
    return;
  }
  if (field.type === 'enum') {
    if (!field.values.includes(value)) throw new Error(`${name} must be ${field.values.join(', ')}`);
    return;
  }
  if (field.type === 'integer') {
    if (!Number.isSafeInteger(value) || value < field.min || value > field.max) {
      throw new Error(`${name} must be an integer between ${field.min} and ${field.max}`);
    }
    return;
  }
  if (field.type === 'nullableInteger') {
    if (value === null) return;
    if (!Number.isSafeInteger(value) || value < field.min || value > field.max) {
      throw new Error(`${name} must be null or an integer between ${field.min} and ${field.max}`);
    }
    return;
  }
  if (field.type === 'text') {
    if (typeof value !== 'string' || (!field.allowEmpty && !value.trim()) || value.length > field.maxLength || /[\r\n\x00-\x1f]/.test(value)) {
      throw new Error(`${name} must be one line of ${field.allowEmpty ? 0 : 1}–${field.maxLength} characters`);
    }
    return;
  }
  if (field.type === 'url') {
    if (typeof value !== 'string' || value.length > (field.maxLength ?? Infinity) || /[\r\n\x00-\x1f]/.test(value)) {
      throw new Error(`${name} must be a valid URL string`);
    }
    const trimmed = value.trim();
    if (!trimmed) {
      if (!field.allowEmpty) throw new Error(`${name} cannot be empty`);
      return;
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`${name} must be a valid URL`);
    }
    if (field.protocols && !field.protocols.includes(parsed.protocol.toLowerCase())) {
      throw new Error(`${name} protocol must be one of ${field.protocols.join(', ')}`);
    }
    return;
  }
  if (field.type === 'browserSession') {
    if (typeof value !== 'string') throw new Error(`${name} must be a string`);
    const trimmed = value.trim();
    if (!trimmed) {
      if (!field.allowEmpty) throw new Error(`${name} cannot be empty`);
      return;
    }
    if (!BROWSER_SESSION_PATTERN.test(trimmed)) {
      throw new Error(`${name} must match ${BROWSER_SESSION_PATTERN}`);
    }
    return;
  }
  if (field.type === 'domains') {
    normalizeSignInSites(value);
    return;
  }
  if (field.type === 'stringArray') {
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || /[\r\n\x00-\x1f]/.test(item))) {
      throw new Error(`${name} must be an array of single-line strings`);
    }
    return;
  }
  if (field.type === 'shortcut') {
    if (typeof value !== 'string' || !STOP_SHORTCUT_PATTERN.test(value)) {
      throw new Error(`${name} must be a supported shortcut`);
    }
    return;
  }
  if (field.type === 'tools') {
    if (!Array.isArray(value) || value.length > TOOL_NAMES.length || value.some(item => typeof item !== 'string' || !TOOL_NAMES.includes(item))) {
      throw new Error(`${name} must be an array of known tool names`);
    }
  }
}

export function validateSetting(key, value) {
  const field = SETTINGS_SCHEMA[key];
  if (!field) throw new Error('Unknown setting: ' + key);
  // settings.mjs normalizes flat values via normalizeStopShortcut and normalizeEnabledTools.
  if (field.type === 'shortcut' || field.type === 'tools') return;
  validateFieldDefinition(key, field, value);
}

export function validateConfigField(dotPath, value) {
  const field = CONFIG_SCHEMA[dotPath];
  if (!field) throw new Error('Unknown config path: ' + dotPath);
  try {
    validateFieldDefinition(dotPath, field, value);
    if (dotPath === 'llm.endpoint') parseLlmEndpoint(value.trim());
  } catch (error) {
    if (!dotPath.startsWith('llm.') || error.code === 'WCU_LLM_CONFIG_INVALID') throw error;
    throw llmConfigError(error.message);
  }
}
