import { TOOL_NAMES, LITE_TOOL_NAMES, isToolAvailableForComponents } from './catalog.mjs';
export { TOOL_NAMES, LITE_TOOL_NAMES } from './catalog.mjs';

export function normalizeEnabledTools(value) {
  if (!Array.isArray(value) || value.length > TOOL_NAMES.length || value.some(name => typeof name !== 'string' || !TOOL_NAMES.includes(name))) {
    throw new Error('enabledTools must be an array of known tool names');
  }
  const selected = new Set(value);
  return TOOL_NAMES.filter(name => selected.has(name));
}

import {
  DEFAULT_SETTINGS,
  SETTINGS_SCHEMA,
  BROWSER_APPS,
  SETTING_CHOICES,
  SETTING_SWITCHES,
  validateSetting,
  CONFIG_SCHEMA,
  CONFIG_PATHS,
  DEFAULT_CONFIG,
  FLAT_TO_NESTED_PATH,
  NESTED_TO_FLAT_KEY,
  CONCURRENCY_ENV_MAP,
  BROWSER_SESSION_PATTERN,
  llmConfigError,
  validateConfigField,
} from './settings-schema.mjs';
import {
  effectiveSignInPolicy,
  effectiveSignInPolicyKey,
  isSignInPolicyTightening,
  normalizeSignInSites,
  repairSignInSites,
} from './browser-signin-policy.mjs';

export {
  DEFAULT_SETTINGS,
  BROWSER_APPS,
  STOP_SHORTCUT_PATTERN,
  CONFIG_SCHEMA,
  CONFIG_PATHS,
  DEFAULT_CONFIG,
  FLAT_TO_NESTED_PATH,
  NESTED_TO_FLAT_KEY,
  CONCURRENCY_ENV_MAP,
  BROWSER_SESSION_PATTERN,
} from './settings-schema.mjs';
export {
  BROWSER_SIGNIN_MODES,
  BROWSER_SIGNIN_MATCH_MODES,
  BROWSER_SIGNIN_ISOLATIONS,
  MAX_SIGNIN_SITES,
  effectiveSignInPolicy,
  effectiveSignInPolicyKey,
  isSignInPolicyTightening,
  normalizeSignInSite,
  normalizeSignInSites,
  parseSignInSitesInput,
  matchSignInSite,
  isUrlAllowedInSiteScope,
} from './browser-signin-policy.mjs';

export function normalizeStopShortcut(value) {
  if (typeof value !== 'string') throw new Error('stopShortcut must be a string');
  if (!value) return '';
  const parts = value.split('+'), key = parts.pop();
  const modifiers = ['Ctrl', 'Alt', 'Shift', 'Win'];
  if (
    parts.some(part => !modifiers.includes(part)) ||
    new Set(parts).size !== parts.length ||
    !/^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Enter|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Up|Down|Left|Right|Pause|CapsLock|NumLock|ScrollLock)$/.test(key)
  ) {
    throw new Error('stopShortcut must be a supported key with optional Ctrl, Alt, Shift, Win modifiers; Esc is always reserved');
  }
  return [...modifiers.filter(part => parts.includes(part)), key].join('+');
}

// Legacy local desktopTarget aliases ("current" / "background") migrate to "quiet" without a reset notice.
export const LEGACY_DESKTOP_TARGETS = Object.freeze({ current: 'quiet', background: 'quiet' });

// Retired host-only flat keys ignored cleanly during migration / normalization.
export const REMOVED_LEGACY_KEYS = Object.freeze([
  'showChatControls',
  'chatDefaultSince',
  'compactWindowEnabled',
  'communityNote',
  'resumeToken',
]);

export function repairStaleSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { value: input, repaired: [], migrated: false };
  const value = { ...input }, repaired = [];
  const read = key => typeof value[key]?.get === 'function' ? value[key].get() : value[key];
  const migrated = Object.hasOwn(LEGACY_DESKTOP_TARGETS, String(read('desktopTarget')));
  if (migrated) value.desktopTarget = LEGACY_DESKTOP_TARGETS[read('desktopTarget')];
  const reset = key => { repaired.push(`${key}: ${JSON.stringify(read(key))}`); delete value[key]; };
  for (const [key, allowed] of Object.entries(SETTING_CHOICES)) {
    if (Object.hasOwn(value, key) && read(key) !== undefined && !allowed.includes(read(key))) reset(key);
  }
  for (const key of SETTING_SWITCHES) {
    if (Object.hasOwn(value, key) && read(key) !== undefined && typeof read(key) !== 'boolean') reset(key);
  }
  const tools = read('enabledTools');
  if (Object.hasOwn(value, 'enabledTools') && tools !== undefined && !Array.isArray(tools)) reset('enabledTools');
  else if (tools?.some(name => !TOOL_NAMES.includes(name))) {
    const known = [...new Set(tools.filter(name => TOOL_NAMES.includes(name)))];
    repaired.push(`enabledTools: ${tools.filter(name => !TOOL_NAMES.includes(name)).map(name => JSON.stringify(name)).join(', ')}`);
    if (known.length) value.enabledTools = known;
    else delete value.enabledTools;
  }
  const signInSites = read('browserSignInSites');
  if (Object.hasOwn(value, 'browserSignInSites') && signInSites !== undefined) {
    const fixed = repairSignInSites(signInSites);
    if (fixed.invalidType) {
      reset('browserSignInSites');
    } else if (fixed.dropped.length) {
      repaired.push(`browserSignInSites: ${fixed.dropped.map(item => JSON.stringify(item)).join(', ')}`);
      value.browserSignInSites = fixed.value;
    }
  }
  return { value, repaired, migrated };
}

export function normalizeSettings(input = {}) {
  const value = {
    ...DEFAULT_SETTINGS,
    ...Object.fromEntries(
      Object.entries(input)
        .map(([key, v]) => [key, typeof v?.get === 'function' ? v.get() : v])
        .filter(([key, v]) => Object.hasOwn(SETTINGS_SCHEMA, key) && v !== undefined),
    ),
  };
  value.desktopTarget = LEGACY_DESKTOP_TARGETS[value.desktopTarget] ?? value.desktopTarget;
  for (const key of Object.keys(SETTINGS_SCHEMA)) validateSetting(key, value[key]);
  value.enabledTools = normalizeEnabledTools(value.enabledTools);
  value.browserSignInSites = normalizeSignInSites(value.browserSignInSites);
  if (value.toolPreset === 'auto') {
    value.toolPreset = value.enabledTools.length === TOOL_NAMES.length
      ? (value.mode === 'lazy' ? 'lazy' : 'full')
      : 'custom';
  }
  value.browserPath = value.browserPath.trim();
  value.stopShortcut = normalizeStopShortcut(value.stopShortcut);
  value.progressLockShortcut = normalizeStopShortcut(value.progressLockShortcut);
  if (value.progressLockShortcut && value.progressLockShortcut === value.stopShortcut) {
    throw new Error('progressLockShortcut must differ from the stop shortcut');
  }
  return Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(key => [key, value[key]]));
}

// Nested config path helpers (shared by config.mjs, cli.mjs, approval.mjs).
export function getConfigByPath(obj, dotPath) {
  if (!obj || typeof obj !== 'object') return undefined;
  const parts = String(dotPath).split('.');
  let cur = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function hasConfigPath(obj, dotPath) {
  if (!obj || typeof obj !== 'object') return false;
  const parts = String(dotPath).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return false;
    cur = cur[part];
  }
  return cur !== undefined;
}

export function setConfigByPath(obj, dotPath, value) {
  const parts = String(dotPath).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!cur[part] || typeof cur[part] !== 'object' || Array.isArray(cur[part])) {
      cur[part] = {};
    }
    cur = cur[part];
  }
  cur[parts[parts.length - 1]] = value;
  return obj;
}

export function cloneConfig(config) {
  return structuredClone(config);
}

// Extract flat and nested keys from a single input layer. Standard nested keys
// always take precedence over legacy flat aliases within the same layer.
export function extractConfigLayer(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  if (Object.hasOwn(raw, 'llm') && (!raw.llm || typeof raw.llm !== 'object' || Array.isArray(raw.llm))) {
    throw llmConfigError('llm must be a configuration object.');
  }
  const entries = {};
  const unwrap = v => (typeof v?.get === 'function' ? v.get() : v);

  // First pass: legacy flat keys (lower precedence within same layer).
  for (const [flatKey, nestedPath] of Object.entries(FLAT_TO_NESTED_PATH)) {
    if (Object.hasOwn(raw, flatKey)) {
      const val = unwrap(raw[flatKey]);
      if (val !== undefined) entries[nestedPath] = val;
    }
  }

  // Second pass: canonical nested paths (override flat aliases in same layer).
  for (const dotPath of CONFIG_PATHS) {
    if (hasConfigPath(raw, dotPath)) {
      const val = unwrap(getConfigByPath(raw, dotPath));
      if (val !== undefined) entries[dotPath] = val;
    }
  }
  // Never redirect an unsupported execution target to this desktop during repair.
  if (Object.hasOwn(entries, 'desktopTarget') && !CONFIG_SCHEMA.desktopTarget.values.includes(entries.desktopTarget)
      && !Object.hasOwn(LEGACY_DESKTOP_TARGETS, entries.desktopTarget)) {
    throw Object.assign(new Error('Unsupported desktopTarget. Choose quiet, fast or direct.'), { code: 'WCU_INVALID_DESKTOP_TARGET' });
  }
  return entries;
}

export function normalizeConfigPathAlias(key) {
  if (Object.hasOwn(CONFIG_SCHEMA, key)) return key;
  if (Object.hasOwn(FLAT_TO_NESTED_PATH, key)) return FLAT_TO_NESTED_PATH[key];
  if (key.startsWith('config.')) {
    const stripped = key.slice('config.'.length);
    if (Object.hasOwn(CONFIG_SCHEMA, stripped)) return stripped;
  }
  return null;
}

export function isLockedPath(lockedSettings, dotPath) {
  if (!Array.isArray(lockedSettings) || !lockedSettings.length) return false;
  const canonical = normalizeConfigPathAlias(dotPath) ?? dotPath;
  for (const raw of lockedSettings) {
    const entry = normalizeConfigPathAlias(String(raw ?? '').trim()) ?? String(raw ?? '').trim().replace(/^config\./, '');
    if (!entry) continue;
    if (entry === '*' || entry === canonical || canonical.startsWith(entry + '.')) return true;
  }
  return false;
}

// Repair stale enum, boolean, tool-list, and sign-in-site values in a nested/flat
// config input layer without discarding valid sibling settings.
export function repairStaleConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { entries: {}, repaired: [], migrated: false, droppedLegacyKeys: [] };
  }
  const entries = extractConfigLayer(raw);
  const repaired = [];
  const droppedLegacyKeys = REMOVED_LEGACY_KEYS.filter(key => Object.hasOwn(raw, key));
  let migrated = false;

  if (Object.hasOwn(entries, 'desktopTarget') && Object.hasOwn(LEGACY_DESKTOP_TARGETS, String(entries.desktopTarget))) {
    entries.desktopTarget = LEGACY_DESKTOP_TARGETS[entries.desktopTarget];
    migrated = true;
  }

  const reset = (dotPath, val) => {
    repaired.push(`${dotPath}: ${JSON.stringify(val)}`);
    delete entries[dotPath];
  };

  for (const [dotPath, value] of Object.entries({ ...entries })) {
    const field = CONFIG_SCHEMA[dotPath];
    // LLM fields must reach strict validation. A pasted credential in an enum
    // value must never appear in a stale-setting repair notice.
    if (!field || dotPath.startsWith('llm.')) continue;
    if (field.type === 'enum' && !field.values.includes(value)) {
      reset(dotPath, value);
    } else if (field.type === 'boolean' && typeof value !== 'boolean') {
      reset(dotPath, value);
    } else if (field.type === 'tools') {
      if (!Array.isArray(value)) {
        reset(dotPath, value);
      } else if (value.some(name => !TOOL_NAMES.includes(name))) {
        const known = [...new Set(value.filter(name => TOOL_NAMES.includes(name)))];
        repaired.push(`${dotPath}: ${value.filter(name => !TOOL_NAMES.includes(name)).map(name => JSON.stringify(name)).join(', ')}`);
        if (known.length) entries[dotPath] = known;
        else delete entries[dotPath];
      }
    } else if (field.type === 'domains') {
      const fixed = repairSignInSites(value);
      if (fixed.invalidType) {
        reset(dotPath, value);
      } else if (fixed.dropped.length) {
        repaired.push(`${dotPath}: ${fixed.dropped.map(item => JSON.stringify(item)).join(', ')}`);
        entries[dotPath] = fixed.value;
      }
    }
  }

  return { entries, repaired, migrated, droppedLegacyKeys };
}

function normalizeStringList(items, { trim = true, dedupe = true } = {}) {
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    const item = trim ? raw.trim() : raw;
    if (!item) continue;
    if (dedupe) {
      if (seen.has(item)) continue;
      seen.add(item);
    }
    out.push(item);
  }
  return out;
}

// An obsolete lock must not invalidate the other locks in an existing policy.
const RETIRED_LOCK_PATHS = new Set([
  'update.check', 'update.auto', 'updateCheck', 'autoUpdate',
  'indicator.text', 'indicator.idleMs', 'indicatorText', 'indicatorIdleMs',
  'guard.hostPid', 'guard.hostExecutable', 'llm.maxTokens', 'llm.timeoutMs',
  'concurrency.maxTabsPerSession', 'concurrency.maxTotalTabs', 'concurrency.maxBrowserProcesses',
  'concurrency.maxInFlightBrowserCalls', 'concurrency.maxConcurrentScreenshots',
  'concurrency.browserSessionIdleMs', 'concurrency.desktopQueueTimeoutMs',
  'concurrency.desktopMaxWaiters', 'concurrency.brokerMode',
]);

// Explicit installation can clean an older file. Do not normalize or re-serialize
// unrelated preferences, including administrator-defined sections.
export function removeRetiredSettings(raw) {
  let changed = false;
  for (const key of RETIRED_LOCK_PATHS) {
    const [group, field] = key.split('.');
    if (field && raw[group] && Object.hasOwn(raw[group], field)) {
      delete raw[group][field];
      changed = true;
    }
    if (Object.hasOwn(raw, key)) { delete raw[key]; changed = true; }
  }
  if (raw.update && typeof raw.update === 'object' && !Array.isArray(raw.update) && !Object.keys(raw.update).length) {
    delete raw.update;
    changed = true;
  }
  if (raw.learning?.mode === 'explicit') { raw.learning.mode = 'off'; changed = true; }
  if (raw.learningMode === 'explicit') { raw.learningMode = 'off'; changed = true; }
  const locks = raw.policy?.lockedSettings;
  if (Array.isArray(locks)) {
    const active = locks.filter(key => typeof key !== 'string' || !RETIRED_LOCK_PATHS.has(key.replace(/^config\./, '')));
    if (active.length !== locks.length) { raw.policy.lockedSettings = active; changed = true; }
  }
  return changed;
}

// Convert flat or nested config input into a validated canonical nested config object.
export function normalizeConfig(input = {}, { defaultDesktopTarget = 'quiet', preserveAutoPreset = false } = {}) {
  const base = cloneConfig(DEFAULT_CONFIG);
  base.desktopTarget = defaultDesktopTarget;
  const entries = extractConfigLayer(input);

  for (const [dotPath, rawValue] of Object.entries(entries)) {
    let val = rawValue;
    if (dotPath === 'desktopTarget' && Object.hasOwn(LEGACY_DESKTOP_TARGETS, String(val))) {
      val = LEGACY_DESKTOP_TARGETS[val];
    }
    setConfigByPath(base, dotPath, val);
  }

  for (const dotPath of CONFIG_PATHS) {
    const field = CONFIG_SCHEMA[dotPath];
    const value = getConfigByPath(base, dotPath);
    if (field.type === 'shortcut') {
      const normalized = normalizeStopShortcut(value);
      setConfigByPath(base, dotPath, normalized);
      continue;
    }
    if (field.type === 'tools') {
      setConfigByPath(base, dotPath, normalizeEnabledTools(value));
      continue;
    }
    if (field.type === 'domains') {
      setConfigByPath(base, dotPath, [...normalizeSignInSites(value)]);
      continue;
    }
    validateConfigField(dotPath, value);
    if (field.type === 'text' || field.type === 'url' || field.type === 'browserSession') {
      setConfigByPath(base, dotPath, value.trim());
    } else if (field.type === 'stringArray') {
      setConfigByPath(base, dotPath, normalizeStringList(value));
    }
  }

  // Validate lockedSettings entries are known config paths or section prefixes.
  if (base.policy.lockedSettings.length) {
    const normalizedLocks = [];
    for (const rawLock of base.policy.lockedSettings) {
      const cleaned = rawLock.replace(/^config\./, '');
      if (RETIRED_LOCK_PATHS.has(cleaned)) continue;
      const mapped = normalizeConfigPathAlias(cleaned);
      const isSectionPrefix = CONFIG_PATHS.some(p => p.startsWith(cleaned + '.'));
      if (cleaned === '*' || mapped || isSectionPrefix) {
        normalizedLocks.push(mapped ?? cleaned);
      } else {
        throw new Error(`policy.lockedSettings contains unknown config path: ${rawLock}`);
      }
    }
    base.policy.lockedSettings = normalizeStringList(normalizedLocks);
  }

  if (!preserveAutoPreset && base.tools.preset === 'auto') {
    base.tools.preset = base.tools.enabledTools.length === TOOL_NAMES.length
      ? (base.tools.mode === 'lazy' ? 'lazy' : 'full')
      : 'custom';
  }
  if (base.overlay.progressLockShortcut && base.overlay.progressLockShortcut === base.control.stopShortcut) {
    throw new Error('overlay.progressLockShortcut must differ from control.stopShortcut');
  }
  return base;
}

export function flatToNestedConfig(flat = {}, options = {}) {
  return normalizeConfig(flat, options);
}

// Project canonical nested config back to the legacy flat SETTINGS_SCHEMA shape
// consumed by takeover.mjs, C# helpers, and WCU_SETTINGS_JSON.
export function nestedToFlatSettings(config = {}) {
  const flat = {};
  for (const [flatKey, nestedPath] of Object.entries(FLAT_TO_NESTED_PATH)) {
    const val = getConfigByPath(config, nestedPath);
    if (val !== undefined) {
      flat[flatKey] = flatKey === 'desktopTarget' && val === 'direct' ? 'quiet' : val;
    }
  }
  return normalizeSettings(flat);
}

export function enabledToolsForSettings(input = {}) {
  const settings = input?.tools ? nestedToFlatSettings(input) : normalizeSettings(input);
  const selected = ['full', 'lazy'].includes(settings.toolPreset)
    ? TOOL_NAMES
    : settings.toolPreset === 'lite'
      ? LITE_TOOL_NAMES
      : settings.enabledTools;
  return selected.filter(name => isToolAvailableForComponents(name, settings));
}

// Both permission and startup state matter when deciding whether to reconnect.
// Low disruption and Foreground share one server, which reads the mode live.
export function toolSelectionKey(input = {}) {
  const settings = input?.tools ? nestedToFlatSettings(input) : normalizeSettings(input);
  return JSON.stringify({
    allowed: enabledToolsForSettings(settings),
    lazy: settings.toolPreset === 'lazy',
    learningMode: settings.learningMode,
    taskListMode: settings.taskListMode,
    computerUseEnabled: settings.computerUseEnabled,
    visualControlsEnabled: settings.computerUseEnabled && settings.visualControlsEnabled,
    visualFallbackMode: settings.computerUseEnabled && settings.visualControlsEnabled ? settings.visualFallbackMode : null,
    visualPython: settings.computerUseEnabled && settings.visualControlsEnabled ? settings.visualPython : '',
    browserEnabled: settings.browserEnabled,
    browserFirst: settings.browserEnabled ? settings.browserFirst : null,
    browserVisible: settings.browserEnabled ? settings.browserVisible : null,
    browserApp: settings.browserEnabled ? settings.browserApp : null,
    browserPath: settings.browserEnabled && settings.browserApp === 'custom' ? settings.browserPath : null,
    browserSignInPolicy: effectiveSignInPolicyKey(settings),
    browserAttachUser: settings.browserEnabled ? settings.browserAttachUser : null,
    browserAttachApp: settings.browserEnabled && settings.browserAttachUser ? settings.browserAttachApp : null,
    browserExtension: settings.browserEnabled ? settings.browserExtension : null,
  });
}

export function browserRoutingInstructions(settings = {}, allowed = enabledToolsForSettings(settings)) {
  const normalized = settings?.tools ? nestedToFlatSettings(settings) : normalizeSettings(settings);
  const {
    computerUseEnabled,
    browserEnabled,
    browserFirst,
    browserVisible,
    browserSignIn,
    browserSignInMode,
    browserSignInMatch,
    browserSignInIsolation,
    browserSignInSites,
    browserApp,
    browserAttachUser,
    browserExtension,
  } = normalized;
  if (!browserEnabled) return '';
  const local = browserExtension || browserAttachUser;
  const dedicatedTab = local ? '"agent:new-tab" always opens the dedicated browser. Use it for independent tasks that do not need the user’s current browser. ' : '';
  const views = ['snapshot', 'screenshot'].filter(name => allowed.includes(name));
  const pageGuidance = [
    views.length && `Start with the current viewport image. Use ${views.join(' or ')} with browserTab for a fresh view.`,
    views.length && allowed.includes('click') && 'For visible icons or layout targets in Chromium, click({browserTab,x,y}) directly in CSS viewport pixels (image pixels divided by cssScale). Firefox BiDi clicks need elementId.',
    views.length && allowed.includes('click') && 'If an ID is covered, inspect the same tab again. Click an exposed part of the target or scroll past an ad and recheck. Verify the effect before repeating.',
    (allowed.includes('accessibility_tree') || allowed.includes('snapshot')) && `Use the ${allowed.includes('accessibility_tree') ? 'accessibility_tree' : 'snapshot'} outline for field IDs, lists and exact values, or when you cannot see images.`,
  ].filter(Boolean).join(' ');
  if (browserApp === 'firefox') {
    const firefoxFallback = computerUseEnabled
      ? 'Headless pages have no desktop window, so do not fall back to an unrelated user window.'
      : 'Desktop Computer Use is disabled, so only browser page operations are available.';
    return `Experimental Firefox-family browser lane: the Firefox it starts runs headless, with no window; a configured WCU_BROWSER_BIDI_URL may connect a separately started browser. There is one controlling session per endpoint and no cross-MCP sharing. Use list_windows for current tab IDs and set_value elementId "new-tab" to open a URL when those tools are enabled.${local ? ' While the user\'s own Chrome or Edge is connected (list_windows lists it first), a plain "new-tab" opens there with their sign-ins; "agent:new-tab" opens Firefox.' : ''} ${pageGuidance} The outline uses DOM heuristics, not an accessibility tree. Page IDs route through WebDriver BiDi. Read the resulting page to verify each action. Automatic visible sign-in and the Chromium activity indicator are unavailable; never ask the user to turn on automatic visible launch for this backend, and never enter passwords or codes. Use an authenticated endpoint only when authorized. Honor enabled-tool restrictions and user stop/cancellation. Do not replay uncertain actions; observe first. ${firefoxFallback} Before sending, posting, buying, deleting or changing account settings, ask the user unless they asked for exactly that step.`;
  }
  const policyIntro = !computerUseEnabled
    ? 'Browser-only policy: Desktop Computer Use is disabled; use the browser lane exclusively for web-page tasks. '
    : browserFirst
      ? 'Browser-first policy: for web-page tasks, use the browser lane whenever it can handle the requested step; Computer Use is the fallback. '
      : 'Choose the browser lane or desktop tools according to the user\'s request. ';
  const windowDiscovery = allowed.includes('list_windows')
    ? (computerUseEnabled
      ? 'Use list_windows for existing Windows targets and browser tab IDs. An empty browser list before the first new-tab is normal. '
      : 'Use list_windows for connected browser tab IDs. An empty browser list before the first new-tab is normal. ')
    : 'Window discovery is disabled in this selection; do not invent browser/tab IDs. ';
  const tailGuidance = computerUseEnabled
    ? 'Fall back to desktop UIA, then screenshots/OCR and coordinates, for native applications, browser chrome/native dialogs, missing CDP connections or content the page lane cannot handle. Before falling back, identify the same intended visible window and read fresh desktop state; never reuse page IDs or page pixels as desktop coordinates. Do not silently replay an action whose outcome is unknown: observe its result first. Stale IDs require re-reading the page; dialogs require handling the dialog; cancellation, user stop, permission refusal, disabled/read-only controls and invalid values are not reasons to bypass a refusal with desktop input. If the browser page is headless and desktop fallback is needed, explain that there is no visible window; do not operate an unrelated user window. Respect explicit user requests for a particular method, enabled-tool restrictions and approvals. Visible dedicated browsers must not be activated or brought to the foreground unless the user asks; background page operations leave the user\'s mouse and foreground window alone during ordinary page actions. A browser-native JavaScript dialog may temporarily activate its window; report this limitation instead of promising that visible browser work can never affect focus.'
    : 'Desktop Computer Use is disabled. Use browserTab for page images and page input. If a step needs a native dialog or desktop tools, explain that limitation. Do not silently replay an action whose outcome is unknown: observe its result first. Stale IDs require re-reading the page; dialogs require handling the dialog; cancellation, user stop, permission refusal, disabled/read-only controls and invalid values are reasons to stop rather than bypass. Respect explicit user requests, enabled-tool restrictions and approvals. Visible dedicated browsers must not be activated or brought to the foreground unless the user asks; background page operations leave the user\'s mouse and foreground window alone during ordinary page actions. A browser-native JavaScript dialog may temporarily activate its window; report this limitation instead of promising that visible browser work can never affect focus.';
  return (browserAttachUser ? 'User-browser attachment is enabled. list_windows only lists the user\'s browser in which remote debugging is on, never connects. A browser listed with status "connected" is ready, also when an earlier conversation connected it: use it without connecting or asking again. Otherwise, before explicitly connecting through set_value elementId "<browser id>:connect" value "connect", ask the user to click Allow in their browser. Do not automatically retry a refusal or timeout. Only operate tabs the user mentioned or the agent opened. Before sending, posting, buying, deleting or changing account settings, ask the user unless they asked for exactly that step. ' : '') +
    policyIntro +
    (pageGuidance ? pageGuidance + ' ' : '') +
    'Use a connected user tab only when the task needs that existing session and the user authorized it. Never substitute an unsigned-in agent tab for an authenticated workflow. ' +
    'Continue authorized work when the goal and target are clear. Re-observe after page changes and verify uncertain effects before any replay. Ask only for missing decisions or required human input. ' +
    (allowed.includes('extract_table') ? 'Read tables with extract_table and follow next_offset. ' : '') +
    (allowed.includes('evidence_bundle') ? 'For CSV use evidence_bundle with a fresh name. Keep the same tab and pass checkpoint and offset until committed. ' : '') +
    windowDiscovery +
    (!allowed.includes('set_value') ? 'Opening a new browser tab is unavailable because set_value is disabled; explain this limitation instead of calling a disabled tool. '
      : browserSignIn && browserSignInMode === 'allowlist'
        ? (browserSignInSites.length
          ? 'For a new web task use set_value elementId "new-tab" with the URL. ' + (local ? 'While the user\'s own browser is connected (list_windows lists it first, source "extension" or "user"), it opens there with their sign-ins; otherwise it opens ' : 'It opens ') +
            (browserSignInIsolation === 'shared'
              ? `a background tab in the dedicated browser: user-selected sites (matching ${browserSignInMatch === 'exact' ? 'exact domain only' : 'domain and subdomains'}) share one persistent profile so cross-domain sign-in redirects (OAuth/SSO) between listed sites work, while all other sites open in a separate temporary profile without sign-ins. Inside the shared selected-sites browser, navigating outside your selected sites is blocked; open non-listed URLs in an isolated dedicated tab with set_value elementId "agent:new-tab" instead. `
              : `a background tab in the dedicated browser: only user-selected sites (matching ${browserSignInMatch === 'exact' ? 'exact domain only' : 'domain and subdomains'}) use their own isolated persistent profiles, while all other sites open in a separate temporary profile without sign-ins. Inside a persistent site tab, navigating outside that site is blocked; open external URLs in an isolated dedicated tab with set_value elementId "agent:new-tab" instead. `) +
            dedicatedTab + 'When a page asks to sign in, never type passwords or codes yourself: ask the user to sign in once in the dedicated browser window (look for the light blue theme where supported), wait until they say they are done, then read the page again. ' +
            (browserVisible ? '' : 'The dedicated browser window is hidden now, so first ask the user to turn on "Show window" (显示浏览器窗口) under Web and browser (网页与浏览器) in the browser settings. ') +
            'Signed in, you act as the user: before sending, posting, buying, deleting or changing account settings, ask the user unless they asked for exactly that step. '
          : 'For a new web task use set_value elementId "new-tab" with the URL. ' + (local ? 'While the user\'s own browser is connected (list_windows lists it first, source "extension" or "user"), it opens there with their sign-ins; otherwise it opens ' : 'It opens ') + 'a temporary isolated dedicated browser without sign-ins (Keep sign-ins is restricted to selected sites and none are selected yet). ' + dedicatedTab)
      : browserSignIn ? 'For a new web task use set_value elementId "new-tab" with the URL. ' + (local ? 'While the user\'s own browser is connected (list_windows lists it first, source "extension" or "user"), it opens there with their sign-ins; otherwise it opens ' : 'It opens ') + 'a background tab in the dedicated browser, whose profile is kept: sites the user signed in to there are still signed in. ' + dedicatedTab + 'When a page asks to sign in, never type passwords or codes yourself: ask the user to sign in once in the dedicated browser window (look for the light blue theme where supported), wait until they say they are done, then read the page again. ' +
        (browserVisible ? '' : 'The dedicated browser window is hidden now, so first ask the user to turn on "Show window" (显示浏览器窗口) under Web and browser (网页与浏览器) in the browser settings. ') +
        'Signed in, you act as the user: before sending, posting, buying, deleting or changing account settings, ask the user unless they asked for exactly that step. '
      : 'For a new web task use set_value elementId "new-tab" with the URL. ' + (local ? 'While the user\'s own browser is connected (list_windows lists it first, source "extension" or "user"), it opens there with their sign-ins; otherwise it opens ' : 'It opens ') + 'an isolated dedicated browser without the user\'s sign-ins. ' + dedicatedTab) +
    (allowed.includes('set_value') ? 'For new-tab pass elementId and value with the URL and optional browserSession. Use opened.id as browserTab. ' : '') +
    (computerUseEnabled ? 'For desktop fallback, omit browserTab or use "desktop" with an explicit Windows target. ' : '') +
    tailGuidance;
}

export function buildServerInstructions(settings = {}, allowed = enabledToolsForSettings(settings), { managementOnly, requireInitialPlan = false, hasTrustedTurns = false } = {}) {
  const normalized = settings?.tools ? nestedToFlatSettings(settings) : normalizeSettings(settings);
  const { computerUseEnabled, browserEnabled, toolPreset } = normalized;
  const allowedList = Array.isArray(allowed) ? allowed : [...allowed];
  const allowedSet = new Set(allowedList);
  const hasActionTools = allowedList.some(name => name !== 'tools');
  if (!hasActionTools) return undefined;
  const isManagementOnly = managementOnly !== undefined ? Boolean(managementOnly) : (toolPreset === 'lazy');
  const capabilityInstructions = !computerUseEnabled && browserEnabled
    ? 'Computer Use MCP is running in browser-only mode (desktop Computer Use is disabled). Browser pages run in background via browserTab (listed under browserLane in list_windows) and set_value elementId "new-tab". Tools start unloaded: call tools with operation "enable" and needed names (or ["*"] for all allowed browser tools), or "describe" for full arguments.'
    : computerUseEnabled && !browserEnabled
      ? 'Computer Use MCP reads and operates Windows apps (window lists, UI Automation, screenshots, OCR, input, window management). Browser Use is disabled. Tools start unloaded: call tools with operation "enable" and needed names (or ["*"] for all allowed desktop tools), or "describe" for full arguments. Prefer UIA elements over screen coordinates, then observe again to verify.'
      : 'Computer Use MCP reads and operates Windows apps (window lists, UI Automation, screenshots, OCR, input, window management). Tools start unloaded: call tools with operation "enable" and needed names (or ["*"] for all allowed tools), or "describe" for full arguments. For Windows apps prefer UIA elements over screen coordinates, then observe again to verify. Chromium browser pages also run in background via browserTab (listed under browserLane in list_windows).';
  const routingInstructions = browserEnabled
    ? browserRoutingInstructions(normalized, allowedList)
    : '';
  const workspaceInstructions = browserEnabled && allowedSet.has('set_value')
    ? 'Open independent pages via set_value elementId "agent:new-tab". Use opened.id as browserTab. Reuse one distinct browserSession per task across tabs, list_windows and batch. Kept profiles can share sign-ins. Do not retry a blind click. For browserTab send one key chord per call without thenKeys.' +
      (allowedSet.has('close_window') ? ' Release a finished workspace with close_window({browserSession}).' : '') +
      (allowedSet.has('activate_window') ? ' To bring a visible page forward, use activate_window with browserTab and the same browserSession.' : '')
    : '';
  const observeInstructions = computerUseEnabled && allowedSet.has('accessibility_tree')
    ? 'For Windows apps start with accessibility_tree on the selected window. Prefer fresh UIA IDs. Check actual checked, selected, expanded and readOnly states. A supported pattern alone proves no state. Missing means unknown. Use available OCR or screenshots for missing content.'
    : '';
  const desktopInstructions = computerUseEnabled && allowedSet.has('keypress')
    ? 'Excel: select an exact range with Ctrl+G and enter its address in the observed Go To dialog, not a worksheet cell or formula bar. For Ribbon key tips use one keypress with keys and thenKeys, e.g. keys:["alt","h"], thenKeys:[["o"],["w"]] opens Column Width without returning focus between chords; type a value such as the width only after the dialog is observed, since keys sent while a key tip did not engage land in the cell. Prefer numeric column widths or AutoFit to dragging boundaries. For long text, set bounded widths, enable Wrap Text in Format Cells > Alignment, then AutoFit Row Height; inspect the saved result.'
    : '';
  const planGateRequired = normalized.taskListMode === 'plan' && Boolean(requireInitialPlan) && Boolean(hasTrustedTurns);
  const taskInstructions = normalized.taskListMode === 'auto'
    ? ''
    : (planGateRequired
      ? "Computer Use MCP accepts two display-only arguments. plan: the turn's main tasks, short and in the user's language (e.g. [\"Open a new Edge window\",\"Search Bing for 晴天\",\"Scroll to the bottom\"]); send plan on the first action call of each turn and again only when the plan changes. task: the 1-based number of the plan task for this call. They do not change the action."
      : "Computer Use MCP accepts two optional display-only arguments. plan: the turn's main tasks, short and in the user's language (e.g. [\"Open a new Edge window\",\"Search Bing for 晴天\",\"Scroll to the bottom\"]); send it again only when the plan changes. task: the 1-based number of the plan task for this call. They do not change the action.");
  const officeInstructions = computerUseEnabled && allowedSet.has('launch_app')
    ? 'Office edits that need real keys: if foreground input is allowed, open a separate copy with launch_app desktop:"current", preserve unsaved work on the hidden desktop, and verify the saved file.'
    : '';
  const targetInstructions = [
    browserEnabled && allowedSet.has('accessibility_tree') && 'For exact page text use accessibility_tree({browserTab}), never read or an empty batch.',
    computerUseEnabled && allowedSet.has('list_windows') && 'For Windows, copy the id from list_windows as windowId on every call. Refresh the list if a target closes.',
  ].filter(Boolean).join(' ');
  const learningInstructions = allowedSet.has('batch') ? [
    normalized.learningMode === 'auto' ? 'Each batch requires exactly one of steps, testCase, experience. For saving a note use batch({browserTab,experience:{operation:"save",kind:"do",note:"..."}}).' : 'Each batch requires steps or testCase.',
    normalized.learningMode === 'auto' && 'When the goal has an observable result, finish with a batch expect for that result. Never infer success from a click or closing a window.',
    'Find workflows with batch testCase.operation=list or show. These work without Resources or Prompts. The learned-recall prompt/resource is optional.',
    normalized.learningMode !== 'off' && 'For notes use batch experience.operation=list. For list or recent put only operation inside experience and the target on batch. Use batch experience.operation=recent only for authorized redacted actions. Results enter conversation history. Never save private data or reconstruct unseen manual steps.',
    browserEnabled && 'When asked to watch a demonstration ("看我做一遍"), record one authorized tab with batch testCase.operation=start_record in a dedicated browser or compatible extension. Save only after explicit confirmation.',
  ].filter(Boolean).join(' ') : '';
  const availability = 'Use your host tool discovery to check exact cu-mcp names before calling them. cu-mcp has no search or read method. With lazy loading, enable allowed tools first. If a required tool is disabled, explain the limitation. Stop on user cancellation or refusal.';
  const verification = 'Check each tool result including nested errors. actionStatus applies to one action: executed means dispatched, verified means observed, uncertain needs readback, failed means an error. Verify the expected effect with a fresh observation or condition wait before claiming success. Never repeat a submission to resolve uncertainty. Report failed checks and unverified effects separately.';
  const parts = [isManagementOnly ? capabilityInstructions : '', availability, verification, routingInstructions, workspaceInstructions, observeInstructions, desktopInstructions, officeInstructions, targetInstructions, learningInstructions, taskInstructions].filter(Boolean);
  return parts.length ? parts.join('\n\n') : undefined;
}
