// Standalone configuration loader, schema-backed CRUD, explicit data migration,
// and live reload with immediate checks for stricter rules and desktop switches.
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  linkSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  SITE_PROFILE_META_FILE,
  backendEnv,
  detectLegacyDataRoots,
  isWsl,
  resolveDataPaths,
  resolveRealPath,
  windowsPath,
} from './data-paths.mjs';
import {
  CONFIG_PATHS,
  CONFIG_SCHEMA,
  CONCURRENCY_ENV_MAP,
  DEFAULT_CONFIG,
  cloneConfig,
  effectiveSignInPolicy,
  enabledToolsForSettings,
  extractConfigLayer,
  getConfigByPath,
  isLockedPath,
  isSignInPolicyTightening,
  nestedToFlatSettings,
  normalizeConfig,
  normalizeConfigPathAlias,
  repairStaleConfig,
  setConfigByPath,
} from './settings.mjs';
import { llmConfigError, parseLlmEndpoint, validateConfigField } from './settings-schema.mjs';
import { parseSignInSitesEnv } from './browser-signin-policy.mjs';

export const VALID_WORK_MODES = Object.freeze(['quiet', 'fast', 'direct']);
export const VALID_PROTOCOLS = Object.freeze(['legacy', 'modern']);
export const VALID_SCHEMA_COMPAT = Object.freeze(['native', 'relaxed']);
export const DEFAULT_RELOAD_DEBOUNCE_MS = 700;

const LLM_PATHS = CONFIG_PATHS.filter(key => key.startsWith('llm.'));
const MAX_LLM_CREDENTIAL_BYTES = 64 * 1024;

const READ_WINDOWS_LLM_KEY = `
$ErrorActionPreference = 'Stop'
$file = $env:WCU_LLM_KEY_PATH
$cursor = $file
for ($i = 0; $i -lt 3; $i++) {
  if ([IO.File]::GetAttributes($cursor) -band [IO.FileAttributes]::ReparsePoint) { throw 'REPARSE_POINT' }
  $cursor = [IO.Path]::GetDirectoryName($cursor)
}
$stream = [IO.File]::Open($file, 'Open', 'Read', 'Read')
try {
  if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) { throw 'REPARSE_POINT' }
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $type = [Security.Principal.SecurityIdentifier]
  $acl = $stream.GetAccessControl()
  $owner = $acl.GetOwner($type)
  if (-not $sid.Equals($owner) -and -not $owner.IsWellKnown([Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid)) { throw 'OWNER' }
  foreach ($rule in $acl.GetAccessRules($true, $true, $type)) {
    if ($rule.AccessControlType -eq 'Allow' -and -not $sid.Equals($rule.IdentityReference)) { throw 'ACL' }
  }
  if ($stream.Length -gt ${MAX_LLM_CREDENTIAL_BYTES}) { throw 'LENGTH' }
  $stream.CopyTo([Console]::OpenStandardOutput())
} finally {
  $stream.Dispose()
}
`;

function readLlmKeyFile(controlRoot, env) {
  if (typeof controlRoot !== 'string' || !path.isAbsolute(controlRoot)) throw new Error();
  const directory = path.join(controlRoot, 'credentials');
  const file = path.join(directory, 'llm-key');
  for (const parent of [controlRoot, directory]) {
    const stat = lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error();
  }
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1) throw new Error();

  const wsl = isWsl(env);
  const windowsFile = wsl ? windowsPath(file, { env, wsl }) : file;
  if (process.platform === 'win32' || wsl && /^[a-z]:[\\/]/i.test(windowsFile)) {
    const powershell = wsl ? 'powershell.exe'
      : path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(READ_WINDOWS_LLM_KEY, 'utf16le').toString('base64')], {
      env: backendEnv({ ...withoutLlmCredential(process.env), WCU_LLM_KEY_PATH: windowsFile }, ['WCU_LLM_KEY_PATH'], { wsl }),
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 5_000, maxBuffer: MAX_LLM_CREDENTIAL_BYTES,
    });
  }

  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== info.ino || stat.dev !== info.dev ||
        stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw new Error();
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_LLM_CREDENTIAL_BYTES) + 1);
    const bytes = readSync(fd, buffer);
    if (bytes > MAX_LLM_CREDENTIAL_BYTES || bytes !== stat.size || fstatSync(fd).size !== stat.size) throw new Error();
    return buffer.subarray(0, bytes);
  } finally {
    closeSync(fd);
  }
}

function llmConfigFields(config) {
  const entries = extractConfigLayer(config?.llm === undefined ? {} : { llm: config.llm });
  const values = {};
  for (const key of LLM_PATHS) {
    const value = Object.hasOwn(entries, key) ? entries[key] : CONFIG_SCHEMA[key].default;
    validateConfigField(key, value);
    values[key.slice(4)] = typeof value === 'string' ? value.trim() : value;
  }
  return values;
}

export function resolveLlmConfig(config, { env = process.env, controlRoot } = {}) {
  const { provider, endpoint, model, credentialRef } = llmConfigFields(config);
  const parsed = parseLlmEndpoint(endpoint);
  const result = { provider, endpoint, model, getCredential: () => '' };
  if (provider === 'off') return Object.freeze(result);
  if (!parsed || !model) throw llmConfigError('llm.endpoint and llm.model are required for the selected provider.');
  if (!credentialRef && !parsed.loopback) throw llmConfigError('A credential reference is required for a remote endpoint.');
  if (credentialRef) {
    result.getCredential = () => {
      try {
        const raw = credentialRef === 'file:llm-key'
          ? new TextDecoder('utf-8', { fatal: true }).decode(readLlmKeyFile(controlRoot, env)).replace(/\r?\n$/, '')
          : env.WCU_LLM_API_KEY;
        const value = raw?.trim();
        if (!value || /[\r\n\x00]/.test(raw) || /[\x00-\x1f\x7f]/.test(value)) throw new Error();
        return value;
      } catch {
        throw llmConfigError('The selected credential is missing, unreadable, or invalid.');
      }
    };
    result.getCredential();
  }
  return Object.freeze(result);
}

// Host provider credentials are consumed by the frontend only.
export function withoutLlmCredential(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== 'WCU_LLM_API_KEY'));
}

const REDACTED_KEYS = new Set([
  'secret',
  'token',
  'password',
  'apikey',
  'api_key',
  'authorization',
  'cookie',
  'credential',
]);

// Atomic same-volume JSON write (temp file in target directory + rename).
export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

export function parseBoolFlag(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const text = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return null;
}

export function parsePipeList(raw) {
  if (raw === undefined || raw === null) return undefined;
  return String(raw)
    .split('|')
    .map(item => item.trim())
    .filter(Boolean);
}

// Parse startup CLI flags without consuming subcommands.
export function parseStartupFlags(argv = []) {
  const flags = {
    config: null,
    protocol: null,
    schemaCompat: null,
    workMode: null,
    desktopTarget: null,
    policyMode: null,
    approvalMode: null,
    approvalChannel: null,
    imageMode: null,
    toolMode: null,
    browserSession: null,
    selfTest: false,
    backendAction: null,
    backendJson: null,
  };
  const rest = [];
  const takeValue = (args, idx, inlineVal) => {
    if (inlineVal !== undefined) return { value: inlineVal, nextIndex: idx };
    if (idx + 1 < args.length) return { value: args[idx + 1], nextIndex: idx + 1 };
    return { value: '', nextIndex: idx };
  };

  for (let i = 0; i < argv.length; i++) {
    const token = String(argv[i]);
    if (token === '--') {
      rest.push(...argv.slice(i + 1));
      break;
    }
    const eq = token.indexOf('=');
    const name = eq === -1 ? token : token.slice(0, eq);
    const inlineVal = eq === -1 ? undefined : token.slice(eq + 1);

    if (name === '--config') {
      const r = takeValue(argv, i, inlineVal);
      flags.config = r.value;
      i = r.nextIndex;
    } else if (name === '--protocol') {
      const r = takeValue(argv, i, inlineVal);
      flags.protocol = r.value;
      i = r.nextIndex;
    } else if (name === '--schema-compat') {
      const r = takeValue(argv, i, inlineVal);
      flags.schemaCompat = r.value;
      i = r.nextIndex;
    } else if (name === '--work-mode') {
      const r = takeValue(argv, i, inlineVal);
      flags.workMode = r.value;
      i = r.nextIndex;
    } else if (name === '--desktop-target') {
      const r = takeValue(argv, i, inlineVal);
      flags.desktopTarget = r.value;
      i = r.nextIndex;
    } else if (name === '--policy-mode') {
      const r = takeValue(argv, i, inlineVal);
      flags.policyMode = r.value;
      i = r.nextIndex;
    } else if (name === '--approval-mode') {
      const r = takeValue(argv, i, inlineVal);
      flags.approvalMode = r.value;
      i = r.nextIndex;
    } else if (name === '--approval-channel') {
      const r = takeValue(argv, i, inlineVal);
      flags.approvalChannel = r.value;
      i = r.nextIndex;
    } else if (name === '--image-mode') {
      const r = takeValue(argv, i, inlineVal);
      flags.imageMode = r.value;
      i = r.nextIndex;
    } else if (name === '--tool-mode') {
      const r = takeValue(argv, i, inlineVal);
      flags.toolMode = r.value;
      i = r.nextIndex;
    } else if (name === '--browser-session') {
      const r = takeValue(argv, i, inlineVal);
      flags.browserSession = r.value;
      i = r.nextIndex;
    } else if (name === '--self-test') {
      flags.selfTest = true;
    } else if (name === '--backend') {
      const r = takeValue(argv, i, inlineVal);
      flags.backendAction = r.value;
      i = r.nextIndex;
      if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) {
        flags.backendJson = argv[++i];
      }
    } else {
      rest.push(token);
    }
  }
  return { flags, rest };
}

export function readConfigFile(filePath) {
  if (!filePath || !existsSync(filePath)) return { exists: false, data: null, error: null };
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, data: null, error: 'Config file must contain a JSON object' };
    }
    return { exists: true, data: parsed, error: null };
  } catch (error) {
    return { exists: true, data: null, error: error instanceof SyntaxError
      ? 'Config file contains invalid JSON' : error instanceof Error ? error.message : String(error) };
  }
}

function parseAdapterNotices(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
    if (typeof parsed === 'string' && parsed.trim()) return [parsed.trim()];
  } catch {
    if (typeof raw === 'string' && raw.trim()) return [raw.trim()];
  }
  return [];
}

function extractDedicatedEnvOverrides(env = {}, notices = []) {
  const entries = {};
  let explicitWorkMode = null;

  const setBool = (envName, dotPath, invert = false) => {
    if (!Object.hasOwn(env, envName) || env[envName] === '' || env[envName] === undefined) return;
    const parsed = parseBoolFlag(env[envName]);
    if (parsed === null) {
      notices.push(`Ignored invalid boolean ${envName}=${JSON.stringify(env[envName])}`);
      return;
    }
    entries[dotPath] = invert ? !parsed : parsed;
  };

  const setEnum = (envName, dotPath) => {
    const raw = env[envName];
    if (raw === undefined || raw === '') return;
    const field = CONFIG_SCHEMA[dotPath];
    const trimmed = String(raw).trim();
    if (!field.values.includes(trimmed)) {
      notices.push(`Ignored invalid ${envName}=${JSON.stringify(raw)} (expected ${field.values.join('|')})`);
      return;
    }
    entries[dotPath] = trimmed;
  };

  const setInt = (envName, dotPath) => {
    const raw = env[envName];
    if (raw === undefined || raw === '') return;
    const num = Number(String(raw).trim());
    const field = CONFIG_SCHEMA[dotPath];
    if (!Number.isSafeInteger(num) || num < field.min || num > field.max) {
      notices.push(`Ignored invalid ${envName}=${JSON.stringify(raw)} (expected integer ${field.min}..${field.max})`);
      return;
    }
    entries[dotPath] = num;
  };

  const setText = (envName, dotPath) => {
    const raw = env[envName];
    if (raw === undefined || raw === '') return;
    entries[dotPath] = String(raw).trim();
  };

  // Dedicated WCU_* environment overrides.
  setBool('WCU_COMPUTER_USE_ENABLED', 'computerUseEnabled');
  setBool('WCU_BROWSER_ENABLED', 'browser.enabled');
  setEnum('WCU_IMAGE_MODE', 'imageMode');

  if (env.WCU_WORK_MODE !== undefined && env.WCU_WORK_MODE !== '') {
    const wm = String(env.WCU_WORK_MODE).trim();
    if (VALID_WORK_MODES.includes(wm)) {
      explicitWorkMode = wm;
    } else {
      notices.push(`Ignored invalid WCU_WORK_MODE=${JSON.stringify(env.WCU_WORK_MODE)} (allowed: ${VALID_WORK_MODES.join('|')})`);
    }
  }

  if (env.WCU_TOOL_MODE !== undefined && env.WCU_TOOL_MODE !== '') {
    const tm = String(env.WCU_TOOL_MODE).trim();
    if (['full', 'lite', 'lazy'].includes(tm)) {
      entries['tools.mode'] = tm;
      entries['tools.preset'] = tm;
    } else {
      notices.push(`Ignored invalid WCU_TOOL_MODE=${JSON.stringify(env.WCU_TOOL_MODE)}`);
    }
  }

  if (env.WCU_ENABLED_TOOLS !== undefined && env.WCU_ENABLED_TOOLS !== '') {
    try {
      const parsed = JSON.parse(env.WCU_ENABLED_TOOLS);
      if (Array.isArray(parsed)) {
        const repaired = repairStaleConfig({ enabledTools: parsed });
        if (repaired.repaired.length) notices.push(`Repaired WCU_ENABLED_TOOLS (${repaired.repaired.join('; ')})`);
        if (repaired.entries['tools.enabledTools']) {
          entries['tools.enabledTools'] = repaired.entries['tools.enabledTools'];
          // An explicit allowlist also limits lite and on-demand startup.
          entries['tools.preset'] = 'auto';
        }
      } else {
        notices.push('Ignored non-array WCU_ENABLED_TOOLS');
      }
    } catch {
      notices.push('Ignored malformed JSON in WCU_ENABLED_TOOLS');
    }
  }

  // Policy & guard overrides.
  setBool('WCU_ALLOW_LAUNCH_ARGUMENTS', 'policy.allowLaunchArguments');
  if (env.WCU_ALLOWED_LAUNCH_PROGRAMS !== undefined && env.WCU_ALLOWED_LAUNCH_PROGRAMS !== '') {
    entries['policy.allowedLaunchPrograms'] = parsePipeList(env.WCU_ALLOWED_LAUNCH_PROGRAMS);
  }
  if (env.WCU_ALLOWED_FILE_ROOTS !== undefined && env.WCU_ALLOWED_FILE_ROOTS !== '') {
    entries['browser.allowedFileRoots'] = parsePipeList(env.WCU_ALLOWED_FILE_ROOTS);
  }
  if (env.WCU_ALLOWED_UPLOAD_ROOTS !== undefined && env.WCU_ALLOWED_UPLOAD_ROOTS !== '') {
    entries['browser.allowedUploadRoots'] = parsePipeList(env.WCU_ALLOWED_UPLOAD_ROOTS);
  }

  // Browser overrides.
  setEnum('WCU_BROWSER_APP', 'browser.app');
  if (env.WCU_BROWSER_EXE) entries['browser.path'] = String(env.WCU_BROWSER_EXE).trim();
  else if (env.WCU_BROWSER_PATH) entries['browser.path'] = String(env.WCU_BROWSER_PATH).trim();
  setBool('WCU_BROWSER_HEADLESS', 'browser.visible', true);
  setText('WCU_BROWSER_PROFILE', 'browser.profileDir');
  setText('WCU_BROWSER_DOWNLOADS', 'browser.downloadsDir');
  setText('WCU_BROWSER_CDP_URL', 'browser.cdpUrl');
  setText('WCU_BROWSER_BIDI_URL', 'browser.bidiUrl');
  setBool('WCU_BROWSER_SIGNIN', 'browser.signIn');
  setEnum('WCU_BROWSER_SIGNIN_MODE', 'browser.signInMode');
  setEnum('WCU_BROWSER_SIGNIN_MATCH', 'browser.signInMatch');
  setEnum('WCU_BROWSER_SIGNIN_ISOLATION', 'browser.signInIsolation');
  if (env.WCU_BROWSER_SIGNIN_SITES !== undefined && env.WCU_BROWSER_SIGNIN_SITES !== '') {
    entries['browser.signInSites'] = parseSignInSitesEnv(env.WCU_BROWSER_SIGNIN_SITES);
  }
  setBool('WCU_BROWSER_ATTACH_USER', 'browser.attachUser');
  setEnum('WCU_BROWSER_ATTACH_APP', 'browser.attachApp');

  // Learning, Vision, Failsafe overrides.
  setEnum('WCU_LEARNING_MODE', 'learning.mode');
  setText('WCU_VISION_PYTHON', 'vision.python');
  setEnum('WCU_VISION_FALLBACK_MODE', 'vision.fallbackMode');
  if (env.WCU_FAILSAFE !== undefined && env.WCU_FAILSAFE !== '') {
    const parsed = parseBoolFlag(env.WCU_FAILSAFE);
    if (parsed !== null) entries['failsafe.cornerEnabled'] = parsed;
  }

  // Apply the concurrency environment overrides.
  for (const [envName, dotPath] of Object.entries(CONCURRENCY_ENV_MAP)) {
    const field = CONFIG_SCHEMA[dotPath];
    if (field.type === 'integer') setInt(envName, dotPath);
    else if (field.type === 'enum') setEnum(envName, dotPath);
    else if (field.type === 'boolean') setBool(envName, dotPath);
    else if (field.type === 'browserSession') {
      const raw = env[envName];
      if (raw !== undefined && raw !== '') {
        const trimmed = String(raw).trim();
        try {
          normalizeConfig({ concurrency: { defaultBrowserSession: trimmed } });
          entries[dotPath] = trimmed;
        } catch {
          notices.push(`Ignored invalid ${envName}=${JSON.stringify(raw)}`);
        }
      }
    }
  }

  return { entries, explicitWorkMode };
}

function extractCliOverrides(flags, notices = []) {
  const entries = {};
  let explicitWorkMode = null;

  if (flags.workMode) {
    if (VALID_WORK_MODES.includes(flags.workMode)) {
      explicitWorkMode = flags.workMode;
      entries.desktopTarget = flags.workMode;
    } else {
      notices.push(`Ignored invalid --work-mode=${JSON.stringify(flags.workMode)}`);
    }
  }
  if (flags.desktopTarget) {
    if (CONFIG_SCHEMA.desktopTarget.values.includes(flags.desktopTarget)) {
      entries.desktopTarget = flags.desktopTarget;
      if (VALID_WORK_MODES.includes(flags.desktopTarget)) explicitWorkMode = flags.desktopTarget;
    } else {
      throw new Error('Unsupported --desktop-target. Choose quiet, fast or direct.');
    }
  }
  if (flags.policyMode) {
    if (CONFIG_SCHEMA['policy.mode'].values.includes(flags.policyMode)) {
      entries['policy.mode'] = flags.policyMode;
    } else {
      notices.push(`Ignored invalid --policy-mode=${JSON.stringify(flags.policyMode)}`);
    }
  }
  if (flags.approvalMode) {
    if (CONFIG_SCHEMA['policy.approvalMode'].values.includes(flags.approvalMode)) {
      entries['policy.approvalMode'] = flags.approvalMode;
    } else {
      notices.push(`Ignored invalid --approval-mode=${JSON.stringify(flags.approvalMode)}`);
    }
  }
  if (flags.approvalChannel) {
    if (CONFIG_SCHEMA['policy.approvalChannel'].values.includes(flags.approvalChannel)) {
      entries['policy.approvalChannel'] = flags.approvalChannel;
    } else {
      notices.push(`Ignored invalid --approval-channel=${JSON.stringify(flags.approvalChannel)}`);
    }
  }
  if (flags.imageMode) {
    if (CONFIG_SCHEMA.imageMode.values.includes(flags.imageMode)) {
      entries.imageMode = flags.imageMode;
    } else {
      notices.push(`Ignored invalid --image-mode=${JSON.stringify(flags.imageMode)}`);
    }
  }
  if (flags.toolMode) {
    if (['full', 'lite', 'lazy'].includes(flags.toolMode)) {
      entries['tools.mode'] = flags.toolMode;
      entries['tools.preset'] = flags.toolMode;
    } else {
      notices.push(`Ignored invalid --tool-mode=${JSON.stringify(flags.toolMode)}`);
    }
  }
  if (flags.browserSession) {
    try {
      normalizeConfig({ concurrency: { defaultBrowserSession: flags.browserSession } });
      entries['concurrency.defaultBrowserSession'] = flags.browserSession.trim();
    } catch {
      notices.push(`Ignored invalid --browser-session=${JSON.stringify(flags.browserSession)}`);
    }
  }

  return { entries, explicitWorkMode };
}

function applyLayer(target, layerEntries) {
  for (const [dotPath, value] of Object.entries(layerEntries)) {
    setConfigByPath(target, dotPath, value);
  }
}

// Startup settings shared by the MCP server and CLI.
// Precedence (low -> high):
//   1. Schema defaults
//   2. Config file (--config > WCU_CONFIG_FILE > <dataRoot>/config.json)
//   3. WCU_SETTINGS_JSON startup override
//   4. Dedicated WCU_* & concurrency env vars (+ WINDOWS_CU_POWERSHELL)
//   5. Explicit CLI flags
//   6. Managed policy lockedSettings enforcement
export function loadStartup({ argv = process.argv.slice(2), env = process.env, managedPolicy = null,
  brokerOverrides = null, platform = process.platform } = {}) {
  const notices = parseAdapterNotices(env.WCU_ADAPTER_NOTICES);
  const { flags, rest } = parseStartupFlags(argv);
  const paths = resolveDataPaths(env, { platform });

  // Resolve config file path (--config > WCU_CONFIG_FILE > default) without creating it.
  let sourceKind = 'none';
  let configPath = paths.configFile;
  if (flags.config) {
    configPath = path.resolve(flags.config);
    sourceKind = 'cli';
  } else if (env.WCU_CONFIG_FILE && String(env.WCU_CONFIG_FILE).trim()) {
    configPath = path.resolve(String(env.WCU_CONFIG_FILE).trim());
    sourceKind = 'env';
  } else if (existsSync(paths.configFile)) {
    configPath = paths.configFile;
    sourceKind = 'default';
  }

  const fileResult = readConfigFile(configPath);
  const hasConfigFile = fileResult.exists;
  if (fileResult.error) {
    notices.push(`Failed to read config file ${configPath}: ${fileResult.error}; falling back to defaults`);
  } else if (sourceKind === 'cli' && !hasConfigFile) {
    notices.push(`Config file not found at --config path: ${configPath}; running with defaults`);
  }

  // Layer 2: Config file
  let fileEntries = {};
  if (fileResult.data) {
    const repairedFile = repairStaleConfig(fileResult.data);
    fileEntries = repairedFile.entries;
    if (repairedFile.repaired.length) {
      notices.push(`Repaired stale config values (${repairedFile.repaired.join('; ')})`);
    }
  }

  // Layer 3: WCU_SETTINGS_JSON
  let jsonEnvEntries = {};
  let hasExplicitDesktopTargetInJson = false;
  if (env.WCU_SETTINGS_JSON && String(env.WCU_SETTINGS_JSON).trim()) {
    try {
      const parsed = JSON.parse(env.WCU_SETTINGS_JSON);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const repairedJson = repairStaleConfig(parsed);
        jsonEnvEntries = repairedJson.entries;
        hasExplicitDesktopTargetInJson = Object.hasOwn(jsonEnvEntries, 'desktopTarget');
        if (repairedJson.repaired.length) {
          notices.push(`Repaired WCU_SETTINGS_JSON (${repairedJson.repaired.join('; ')})`);
        }
      } else {
        notices.push('Ignored non-object WCU_SETTINGS_JSON');
      }
    } catch (error) {
      if (error.code === 'WCU_LLM_CONFIG_INVALID' || error.code === 'WCU_INVALID_DESKTOP_TARGET') throw error;
      notices.push('Ignored malformed JSON in WCU_SETTINGS_JSON');
    }
  }

  // Layer 4: Dedicated WCU_* & concurrency environment variables
  const dedicatedEnv = extractDedicatedEnvOverrides(env, notices);

  // Layer 5: Explicit CLI flags
  const cli = extractCliOverrides(flags, notices);
  const forwardedEntries = brokerOverrides ? extractConfigLayer(brokerOverrides) : {};
  for (const key of LLM_PATHS) delete forwardedEntries[key];

  // Dual startup mode (CFG-008 / C-054):
  // - No config file & no explicit desktopTarget/WCU_WORK_MODE -> direct
  // - Config file present (even empty {}) or explicit desktopTarget -> default quiet
  const hasExplicitModeOrTarget =
    hasConfigFile ||
    hasExplicitDesktopTargetInJson ||
    Boolean(dedicatedEnv.explicitWorkMode) ||
    Boolean(cli.explicitWorkMode) ||
    Object.hasOwn(forwardedEntries, 'desktopTarget') ||
    Object.hasOwn(cli.entries, 'desktopTarget');
  const defaultDesktopTarget = hasExplicitModeOrTarget ? 'quiet' : 'direct';

  // Assemble layers in strict order.
  const assembled = cloneConfig(DEFAULT_CONFIG);
  assembled.desktopTarget = defaultDesktopTarget;

  applyLayer(assembled, fileEntries);
  applyLayer(assembled, jsonEnvEntries);
  applyLayer(assembled, dedicatedEnv.entries);
  if (dedicatedEnv.explicitWorkMode) {
    assembled.desktopTarget = dedicatedEnv.explicitWorkMode;
  }
  applyLayer(assembled, cli.entries);
  applyLayer(assembled, forwardedEntries);

  // Layer 6: Managed policy enforcement (policy.lockedSettings).
  const managedEntries = managedPolicy ? extractConfigLayer(managedPolicy) : {};
  const lockedFromManaged = Array.isArray(managedEntries['policy.lockedSettings']) ? managedEntries['policy.lockedSettings'] : [];
  const lockedFromFile = Array.isArray(fileEntries['policy.lockedSettings']) ? fileEntries['policy.lockedSettings'] : [];
  const activeLocks = [...new Set([...lockedFromManaged, ...lockedFromFile])];

  if (activeLocks.length) {
    // Compute baseline locked values from managedPolicy (if present) else config file else defaults.
    const lockBaseline = cloneConfig(DEFAULT_CONFIG);
    lockBaseline.desktopTarget = defaultDesktopTarget;
    applyLayer(lockBaseline, fileEntries);
    applyLayer(lockBaseline, managedEntries);
    lockBaseline.policy.lockedSettings = activeLocks;

    for (const dotPath of CONFIG_PATHS) {
      if (dotPath === 'policy.lockedSettings') continue;
      if (!isLockedPath(activeLocks, dotPath)) continue;
      const lockedVal = getConfigByPath(lockBaseline, dotPath);
      const currentVal = getConfigByPath(assembled, dotPath);
      if (JSON.stringify(lockedVal) !== JSON.stringify(currentVal)) {
        setConfigByPath(assembled, dotPath, structuredClone(lockedVal));
        notices.push(`Enforced locked setting ${dotPath}`);
      }
    }
    assembled.policy.lockedSettings = activeLocks;
  }

  // Final validation and normalization; if a strict field in an override failed,
  // re-validate field-by-field and surface notice instead of crashing on bad user edits
  // when safe, or throw if caller explicitly validates via validateConfig().
  let config;
  try {
    config = normalizeConfig(assembled, { defaultDesktopTarget });
  } catch (error) {
    if (error.code === 'WCU_LLM_CONFIG_INVALID' || error.code === 'WCU_INVALID_DESKTOP_TARGET') throw error;
    // Fallback: re-normalize from defaults + valid fields and emit a clear notice.
    notices.push(`Configuration normalization warning: ${error instanceof Error ? error.message : String(error)}`);
    const safe = cloneConfig(DEFAULT_CONFIG);
    safe.desktopTarget = defaultDesktopTarget;
    for (const dotPath of CONFIG_PATHS) {
      const candidate = getConfigByPath(assembled, dotPath);
      try {
        const probe = cloneConfig(safe);
        setConfigByPath(probe, dotPath, candidate);
        normalizeConfig(probe, { defaultDesktopTarget });
        setConfigByPath(safe, dotPath, candidate);
      } catch (error) {
        if (error.code === 'WCU_LLM_CONFIG_INVALID' || error.code === 'WCU_INVALID_DESKTOP_TARGET') throw error;
        notices.push(`Reset invalid config value at ${dotPath}`);
      }
    }
    config = normalizeConfig(safe, { defaultDesktopTarget });
  }


  // Derive effective workMode (quiet | fast | direct) for local desktop execution.
  let workMode;
  if (VALID_WORK_MODES.includes(brokerOverrides?.workMode)) {
    workMode = brokerOverrides.workMode;
  } else if (cli.explicitWorkMode) {
    workMode = cli.explicitWorkMode;
  } else if (dedicatedEnv.explicitWorkMode && !Object.hasOwn(cli.entries, 'desktopTarget')) {
    workMode = dedicatedEnv.explicitWorkMode;
  } else if (!hasExplicitModeOrTarget) {
    workMode = 'direct';
  } else if (config.desktopTarget === 'direct') {
    workMode = 'direct';
  } else if (config.desktopTarget === 'fast') {
    workMode = 'fast';
  } else {
    workMode = 'quiet';
  }

  // Re-apply locked desktopTarget onto effective workMode if desktopTarget is locked.
  if (activeLocks.length && isLockedPath(activeLocks, 'desktopTarget')) {
    workMode = config.desktopTarget === 'direct'
      ? 'direct'
      : (config.desktopTarget === 'fast' ? 'fast' : 'quiet');
  }

  // Protocol and schema options for the MCP server.
  let protocolMode = 'legacy';
  if (flags.protocol) {
    if (VALID_PROTOCOLS.includes(flags.protocol)) protocolMode = flags.protocol;
    else notices.push(`Ignored invalid --protocol=${JSON.stringify(flags.protocol)} (expected legacy|modern)`);
  }
  let schemaCompat = 'native';
  if (flags.schemaCompat) {
    if (VALID_SCHEMA_COMPAT.includes(flags.schemaCompat)) schemaCompat = flags.schemaCompat;
    else notices.push(`Ignored invalid --schema-compat=${JSON.stringify(flags.schemaCompat)} (expected native|relaxed)`);
  }

  const settings = nestedToFlatSettings(config);
  const powershell = env.WINDOWS_CU_POWERSHELL ? String(env.WINDOWS_CU_POWERSHELL).trim() : '';

  const launchMode = flags.selfTest
    ? 'self-test'
    : flags.backendAction
      ? 'backend'
      : 'stdio';

  const toStdioEnv = (runtime = {}) => projectConfigToEnv(config, {
    settings,
    paths,
    workMode,
    hasConfigFile,
    configPath: hasConfigFile ? configPath : null,
    configNotices: notices,
    powershell,
    runtime,
    env,
    platform,
    windowsBackend: false,
  });

  const brokerStartupOverrideKeys = [...new Set([
    ...Object.keys(jsonEnvEntries), ...Object.keys(dedicatedEnv.entries), ...Object.keys(cli.entries),
    ...(dedicatedEnv.explicitWorkMode || cli.explicitWorkMode ? ['desktopTarget', 'workMode'] : []),
    ...Object.keys(managedEntries).filter(key => isLockedPath(activeLocks, key)),
  ])].filter(key => key !== 'llm' && !key.startsWith('llm.')).sort();
  const explicitSharedKeys = [...new Set([
    ...Object.keys(fileEntries), ...brokerStartupOverrideKeys, ...activeLocks,
    ...(activeLocks.length ? ['policy.lockedSettings'] : []),
    ...((hasConfigFile || Object.hasOwn(cli.entries, 'desktopTarget') ||
      Object.hasOwn(fileEntries, 'desktopTarget') || Object.hasOwn(jsonEnvEntries, 'desktopTarget') ||
      Object.hasOwn(dedicatedEnv.entries, 'desktopTarget')) ? ['workMode'] : []),
  ])].filter(key => key !== 'llm' && !key.startsWith('llm.')).sort();

  return {
    config,
    settings,
    workMode,
    hasConfigFile,
    explicitVisionEnabled: [fileEntries, jsonEnvEntries, dedicatedEnv.entries, cli.entries]
      .some(entries => Object.hasOwn(entries, 'vision.enabled')) || isLockedPath(activeLocks, 'vision.enabled'),
    source: {
      kind: hasConfigFile ? sourceKind : 'none',
      path: hasConfigFile ? configPath : null,
      watchPath: configPath,
      defaultPath: paths.configFile,
      hasConfigFile,
    },
    configNotices: notices,
    explicitSharedKeys,
    brokerStartupOverrideKeys,
    ...(managedPolicy ? { brokerManagedPolicy: managedPolicy } : {}),
    paths,
    protocol: {
      mode: protocolMode,
      schemaCompat,
    },
    powershell,
    launchMode,
    cliFlags: flags,
    restArgs: rest,
    toStdioEnv,
  };
}

// Project canonical config + runtime paths into environment variables for child
// processes (server.mjs, WSL2 interop helpers).
export function projectConfigToEnv(config, {
  settings: projectedSettings,
  paths,
  workMode = 'quiet',
  hasConfigFile = false,
  configPath = null,
  configNotices = [],
  powershell = '',
  runtime = {},
  env = process.env,
  platform = process.platform,
  windowsBackend = true,
} = {}) {
  const normalized = normalizeConfig(config, { preserveAutoPreset: true });
  const settings = projectedSettings ?? nestedToFlatSettings(normalized);
  const toolMode = settings.toolPreset === 'lazy' || (settings.toolPreset === 'custom' && settings.mode === 'lazy' && env.WCU_ENABLED_TOOLS && env.WCU_TOOL_MODE === 'lazy')
    ? 'lazy' : settings.mode === 'lite' ? 'lite' : 'full';
  const out = {
    ELECTRON_RUN_AS_NODE: '1',
    WCU_COMPUTER_USE_ENABLED: settings.computerUseEnabled ? '1' : '0',
    WCU_BROWSER_ENABLED: settings.browserEnabled ? '1' : '0',
    WCU_BROWSER_ATTACH_USER: settings.browserAttachUser ? '1' : '0',
    WCU_BROWSER_ATTACH_APP: settings.browserAttachApp,
    WCU_BROWSER_HEADLESS: settings.browserVisible ? '0' : '1',
    WCU_BROWSER_APP: settings.browserApp,
    WCU_BROWSER_SIGNIN: settings.browserSignIn ? '1' : '0',
    WCU_BROWSER_SIGNIN_MODE: settings.browserSignInMode,
    WCU_BROWSER_SIGNIN_MATCH: settings.browserSignInMatch,
    WCU_BROWSER_SIGNIN_ISOLATION: settings.browserSignInIsolation,
    WCU_BROWSER_SIGNIN_SITES: JSON.stringify(settings.browserSignInSites),
    WCU_TOOL_MODE: toolMode,
    WCU_ENABLED_TOOLS: JSON.stringify(enabledToolsForSettings({ ...settings, computerUseEnabled: true, browserEnabled: true })),
    WCU_SETTINGS_JSON: JSON.stringify({ ...normalized, llm: llmConfigFields(normalized) }),
    WCU_IMAGE_MODE: normalized.imageMode,
    WCU_LEARNING_MODE: normalized.learning.mode,
    WCU_WORK_MODE: VALID_WORK_MODES.includes(workMode) ? workMode : 'quiet',
    WCU_ALLOW_LAUNCH_ARGUMENTS: normalized.policy.allowLaunchArguments ? '1' : '0',
    WCU_FAILSAFE: normalized.failsafe.cornerEnabled ? '1' : '0',
    WCU_ALLOWED_LAUNCH_PROGRAMS: normalized.policy.allowedLaunchPrograms.join('|'),
    WCU_ALLOWED_FILE_ROOTS: normalized.browser.allowedFileRoots.join('|'),
    WCU_ALLOWED_UPLOAD_ROOTS: normalized.browser.allowedUploadRoots.join('|'),
  };

  if (paths?.dataDir) out.WCU_DATA_DIR = paths.dataDir;
  if (powershell) out.WINDOWS_CU_POWERSHELL = powershell;
  if (hasConfigFile && configPath) out.WCU_CONFIG_FILE = configPath;
  if (settings.browserApp === 'custom' && settings.browserPath) out.WCU_BROWSER_EXE = settings.browserPath;
  if (normalized.browser.profileDir) out.WCU_BROWSER_PROFILE = normalized.browser.profileDir;
  if (normalized.browser.downloadsDir) out.WCU_BROWSER_DOWNLOADS = normalized.browser.downloadsDir;
  if (normalized.browser.cdpUrl) out.WCU_BROWSER_CDP_URL = normalized.browser.cdpUrl;
  if (normalized.browser.bidiUrl) out.WCU_BROWSER_BIDI_URL = normalized.browser.bidiUrl;
  if (normalized.guard.protectParentHost) out.WCU_HOST_PID = String(runtime.hostPid ?? process.ppid);
  if (runtime.hostExecutable) out.WCU_HOST_EXECUTABLE = runtime.hostExecutable;
  if (normalized.vision.python) out.WCU_VISION_PYTHON = normalized.vision.python;
  if (normalized.vision.fallbackMode) out.WCU_VISION_FALLBACK_MODE = normalized.vision.fallbackMode;

  // Concurrency environment overrides.
  for (const [envName, dotPath] of Object.entries(CONCURRENCY_ENV_MAP)) {
    const val = getConfigByPath(normalized, dotPath);
    if (typeof val === 'boolean') out[envName] = val ? '1' : '0';
    else if (val !== undefined && val !== '') out[envName] = String(val);
  }

  if (runtime.stateFile) out.WCU_STATE_FILE = runtime.stateFile;
  if (runtime.activityFile) out.WCU_ACTIVITY_FILE = runtime.activityFile;
  if (runtime.layoutFile || paths?.overlayLayoutFile) out.WCU_LAYOUT_FILE = runtime.layoutFile ?? paths.overlayLayoutFile;
  if (runtime.backgroundFile) out.WCU_BACKGROUND_FILE = runtime.backgroundFile;
  if (runtime.approvalSecret) out.WCU_APPROVAL_SECRET = runtime.approvalSecret;
  if (runtime.approvalLedger) out.WCU_APPROVAL_LEDGER = runtime.approvalLedger;
  const inheritedHostPorts = String(env.WCU_HOST_PORTS ?? '').split('|').map(value => value.trim()).filter(Boolean);
  const projectedHostPorts = [...new Set([...(runtime.hostPorts ?? []).map(String), ...inheritedHostPorts])];
  if (projectedHostPorts.length) out.WCU_HOST_PORTS = projectedHostPorts.join('|');
  if (runtime.hostPortFile) out.WCU_HOST_PORT_FILE = runtime.hostPortFile;
  if (runtime.userTabsFile) out.WCU_USER_TABS_FILE = runtime.userTabsFile;
  if (configNotices.length) out.WCU_ADAPTER_NOTICES = JSON.stringify(configNotices);

  return windowsBackend ? backendEnv({ ...out, ...(env.WSLENV ? { WSLENV: env.WSLENV } : {}) }, [],
    { env, platform, wsl: isWsl(env, platform) }) : out;
}

// Strict validation of a raw config object (for `config validate`).
export function validateConfigObject(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['Configuration must be a JSON object'], config: null };
  }
  try {
    for (const [key, value] of Object.entries(raw)) {
      if (normalizeConfigPathAlias(key)) continue;
      if (!CONFIG_PATHS.some(path => path.startsWith(key + '.')) ||
          !value || typeof value !== 'object' || Array.isArray(value)) {
        errors.push('Unknown configuration key: ' + key);
        continue;
      }
      for (const name of Object.keys(value)) {
        const path = key + '.' + name;
        if (!Object.hasOwn(CONFIG_SCHEMA, path)) errors.push('Unknown configuration key: ' + path);
      }
    }
    if (errors.length) return { valid: false, errors, config: null };
    const config = normalizeConfig(raw);
    return { valid: true, errors: [], config };
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return { valid: false, errors, config: null };
  }
}

export function coerceConfigValue(dotPath, rawValue) {
  const field = CONFIG_SCHEMA[dotPath];
  if (!field) throw new Error(`Unknown config path: ${dotPath}`);
  if (typeof rawValue !== 'string') return rawValue;
  const trimmed = rawValue.trim();
  if (field.type === 'boolean') {
    const parsed = parseBoolFlag(trimmed);
    if (parsed === null || parsed === undefined) throw new Error(`${dotPath} must be true/false`);
    return parsed;
  }
  if (field.type === 'integer') {
    if (!/^-?\d+$/.test(trimmed)) throw new Error(`${dotPath} must be an integer`);
    return Number(trimmed);
  }
  if (field.type === 'nullableInteger') {
    if (trimmed === '' || trimmed.toLowerCase() === 'null') return null;
    if (!/^-?\d+$/.test(trimmed)) throw new Error(`${dotPath} must be null or an integer`);
    return Number(trimmed);
  }
  if (field.type === 'domains' || field.type === 'tools' || field.type === 'stringArray') {
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) throw new Error(`${dotPath} must be an array`);
      return parsed;
    }
    if (!trimmed) return [];
    return trimmed.split(/[,\n|]+/).map(s => s.trim()).filter(Boolean);
  }
  return rawValue;
}

export function getConfigValue(configFile, key, { env = process.env } = {}) {
  const canonical = normalizeConfigPathAlias(key);
  if (!canonical) throw new Error(`Unknown config key: ${key}`);
  const loaded = loadStartup({ argv: configFile ? ['--config', configFile] : [], env });
  return {
    path: canonical,
    value: getConfigByPath(loaded.config, canonical),
    source: loaded.source,
  };
}

// Store user choices, including explicitly selected defaults, without freezing
// unrelated defaults. Keep derived settings only if reloading would change them.
function writeConfigChoices(file, normalized, paths) {
  const saved = {};
  for (const key of paths) setConfigByPath(saved, key, getConfigByPath(normalized, key));
  const restored = normalizeConfig(saved);
  for (const key of CONFIG_PATHS) {
    const value = getConfigByPath(normalized, key);
    if (JSON.stringify(getConfigByPath(restored, key)) !== JSON.stringify(value)) setConfigByPath(saved, key, value);
  }
  atomicWriteJson(file, saved);
}

export function setConfigValue(configFile, key, rawValue, { managedPolicy = null, reset = false } = {}) {
  const canonical = normalizeConfigPathAlias(key);
  if (!canonical) throw new Error(`Unknown config key: ${key}`);
  const existing = readConfigFile(configFile);
  if (existing.error) throw new Error(`Cannot read ${configFile}: ${existing.error}`);
  const current = existing.data ? normalizeConfig(existing.data) : cloneConfig(DEFAULT_CONFIG);

  const locked = [
    ...(Array.isArray(current.policy?.lockedSettings) ? current.policy.lockedSettings : []),
    ...(Array.isArray(managedPolicy?.policy?.lockedSettings) ? managedPolicy.policy.lockedSettings : []),
  ];
  if (isLockedPath(locked, canonical) || canonical === 'policy.lockedSettings' && locked.length) {
    const err = new Error(`WCU_CONFIG_LOCKED: ${canonical} is locked by policy.lockedSettings`);
    err.code = 'WCU_CONFIG_LOCKED';
    throw err;
  }

  const next = cloneConfig(current);
  const coerced = coerceConfigValue(canonical, rawValue);
  setConfigByPath(next, canonical, coerced);
  const normalized = normalizeConfig(next);
  const choices = new Set(Object.keys(extractConfigLayer(existing.data)));
  if (reset) choices.delete(canonical);
  else choices.add(canonical);
  writeConfigChoices(configFile, normalized, choices);
  return { path: canonical, value: getConfigByPath(normalized, canonical), config: normalized };
}

export function resetConfig(configFile, key = null, { managedPolicy = null } = {}) {
  if (!key) {
    const existing = readConfigFile(configFile);
    if (existing.error) throw new Error(`Cannot read ${configFile}: ${existing.error}`);
    const fresh = cloneConfig(DEFAULT_CONFIG);
    const base = existing.data ? normalizeConfig(existing.data) : fresh;
    const locked = [...new Set([...base.policy.lockedSettings, ...(managedPolicy?.policy?.lockedSettings ?? [])])];
    if (locked.length) {
      for (const dotPath of CONFIG_PATHS) {
        if (isLockedPath(locked, dotPath)) {
          setConfigByPath(fresh, dotPath, getConfigByPath(managedPolicy ?? {}, dotPath) ?? getConfigByPath(base, dotPath));
        }
      }
      fresh.policy.lockedSettings = locked;
    }
    const retained = locked.length
      ? CONFIG_PATHS.filter(key => key === 'policy.lockedSettings' || isLockedPath(locked, key)) : [];
    writeConfigChoices(configFile, normalizeConfig(fresh), retained);
    return { reset: 'all', config: fresh };
  }
  const canonical = normalizeConfigPathAlias(key);
  if (!canonical) throw new Error(`Unknown config key: ${key}`);
  return setConfigValue(configFile, canonical, structuredClone(getConfigByPath(DEFAULT_CONFIG, canonical)), { managedPolicy, reset: true });
}

export function redactedConfigSummary(config) {
  const redact = (node, keys = []) => {
    const keyName = keys.at(-1) ?? '';
    if (keys.length === 2 && keys[0] === 'llm') {
      // The reference is a fixed schema selector. Credential contents are never in config.
      if (keyName === 'credentialRef' && ['', 'env:WCU_LLM_API_KEY', 'file:llm-key'].includes(node)) return node;
    }
    const lower = keyName.toLowerCase();
    for (const token of REDACTED_KEYS) {
      if (lower.includes(token)) return '[redacted]';
    }
    if (typeof node === 'string') {
      return node
        .replace(/([A-Za-z0-9_-]{12,})@([^\s/]+)/g, '[redacted]@$2')
        .replace(/((?:token|secret|password|key|auth)[=:]\s*)[^\s&;,]+/gi, '$1[redacted]');
    }
    if (Array.isArray(node)) return node.map(item => redact(item, keys));
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, redact(v, [...keys, k])]));
    }
    return node;
  };
  return redact(config);
}

// ============================================================================
// Data migration via `config migrate --from <dir>` (C-183)
// ============================================================================

const EPHEMERAL_NAME_PATTERNS = [
  /^approval-ledger/i,
  /^calls\.jsonl$/i,
  /^traces\.jsonl$/i,
  /^secret$/i,
  /\.lock$/i,
  /^host-ports\.json$/i,
  /^activity\.json$/i,
  /^state\.json$/i,
  /^user-tabs\.json$/i,
  /\.tmp$/i,
];

// Kept profiles can be imported from installations with a different prefix.
// Runtime ownership markers never belong to the destination profile.
const BROWSER_LOCK = /^(?:lockfile|SingletonLock|parent\.lock|\.parentlock)$/i;
const PROFILE_LOCK = /^(.+)\.[a-z][\w-]*-lock(?:\.pending-[\w-]+)?$/i;
const BROWSER_CLIENT = /^[\w-]+-client-(\d+)(?:-[0-9a-f]+\.pending)?$/i;
const BROWSER_OWNER = /^[\w-]+-(?:server-pid|host-meta\.json|bidi-owner(?:\.json)?|profile-lease\.json|browser-owner\.json)$/i;
const SITE_METADATA = /^[\w-]+-site-profile\.json$/i;

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function hasLiveOwner(file) {
  try {
    const stat = lstatSync(file);
    if (stat.isDirectory()) {
      // Browser launch and Firefox locks are directories with a PID marker.
      // An empty lock may still be in the process of being acquired.
      const markers = readdirSync(file);
      return !markers.length || markers.some(name => {
        const match = /^owner-(\d+)-[a-f0-9]{16}$/i.exec(name);
        return !match || isProcessAlive(Number(match[1]));
      });
    }
    if (!stat.isFile()) return true;
    const record = JSON.parse(readFileSync(file, 'utf8'));
    const pids = typeof record === 'object' ? [
      record?.pid, record?.browserPid, record?.hostPid, record?.chromePid,
      ...(Array.isArray(record?.holders) ? record.holders.map(holder => holder?.pid) : []),
    ] : [record];
    const valid = pids.map(Number).filter(pid => Number.isSafeInteger(pid) && pid > 0);
    // Unknown owner formats must not open a profile for migration.
    return valid.length ? valid.some(isProcessAlive) : record?.holders?.length !== 0;
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}

export function detectActiveBrowserProfileLocks(browserDir) {
  const active = [];
  if (!browserDir || !existsSync(browserDir)) return active;
  for (const entry of readdirSync(browserDir, { withFileTypes: true })) {
    const profile = entry.name;
    const profilePath = path.join(browserDir, profile);
    const sibling = PROFILE_LOCK.exec(profile);
    if (sibling) {
      if (hasLiveOwner(profilePath)) active.push({ profile: sibling[1], reason: 'profile lock' });
      continue;
    }
    if (!entry.isDirectory()) continue;
    for (const name of readdirSync(profilePath)) {
      const client = BROWSER_CLIENT.exec(name);
      if (BROWSER_LOCK.test(name) || (client && isProcessAlive(Number(client[1]))) ||
          (BROWSER_OWNER.test(name) && hasLiveOwner(path.join(profilePath, name)))) {
        active.push({ profile, reason: name });
      }
    }
  }
  return active;
}

function isEphemeralEntry(name) {
  return EPHEMERAL_NAME_PATTERNS.some(re => re.test(name));
}

function publishMigratedFile(dst, write) {
  const dir = path.dirname(dst);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(dst)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    write(tmp);
    linkSync(tmp, dst);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    try { unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function atomicCopyFile(src, dst, copyHook) {
  copyHook?.(src, dst);
  return publishMigratedFile(dst, tmp => copyFileSync(src, tmp));
}

function copyTreeSkippingConflicts(srcDir, dstDir, relBase, report, { dryRun = false, copyHook = null } = {}) {
  const entries = readdirSync(srcDir, { withFileTypes: true });
  const inProfile = path.dirname(relBase) === 'agent-browser';
  const hasSiteMetadata = inProfile && entries.some(entry => entry.name === SITE_PROFILE_META_FILE);
  for (const entry of entries) {
    if (isEphemeralEntry(entry.name) || (relBase === 'agent-browser' && PROFILE_LOCK.test(entry.name)) ||
        (inProfile && (BROWSER_CLIENT.test(entry.name) || BROWSER_OWNER.test(entry.name) ||
          /^DevToolsActivePort(?:\.\d+\.pending)?$/i.test(entry.name)))) {
      report.skippedEphemeral.push(path.join(relBase, entry.name));
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destName = inProfile && entry.isFile() && SITE_METADATA.test(entry.name) ? SITE_PROFILE_META_FILE : entry.name;
    const dstPath = path.join(dstDir, destName);
    const relPath = path.join(relBase, destName);
    if (hasSiteMetadata && destName !== entry.name) {
      report.conflicts.push({ item: path.join(relBase, entry.name), target: dstPath, reason: 'newer site metadata exists' });
      continue;
    }

    if (entry.isSymbolicLink()) {
      report.skippedEphemeral.push(relPath);
      continue;
    }
    if (entry.isDirectory()) {
      if (resolveRealPath(dstPath) !== path.resolve(dstPath)) {
        report.conflicts.push({ item: relPath, target: dstPath, reason: 'redirected directory' });
        continue;
      }
      if (!dryRun) mkdirSync(dstPath, { recursive: true });
      copyTreeSkippingConflicts(srcPath, dstPath, relPath, report, { dryRun, copyHook });
      continue;
    }
    if (entry.isFile()) {
      if (existsSync(dstPath) || !dryRun && !atomicCopyFile(srcPath, dstPath, copyHook)) {
        report.conflicts.push({ item: relPath, target: dstPath, reason: 'already exists' });
        continue;
      }
      report.migrated.push(relPath);
    }
  }
}

function resolveLegacySourceDir(from, env) {
  const source = from || detectLegacyDataRoots(env)[0]?.path;
  const resolved = source && path.resolve(source);
  if (!resolved || !statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
    const detail = resolved ? 'data directory not found: ' + resolved : 'specify --from <data-directory> or WCU_LEGACY_DATA_DIR';
    const err = new Error('WCU_MIGRATE_SOURCE_NOT_FOUND: ' + detail);
    err.code = 'WCU_MIGRATE_SOURCE_NOT_FOUND';
    throw err;
  }
  return resolveRealPath(resolved);
}

export function migrateLegacyData({
  from = null,
  to = null,
  env = process.env,
  dryRun = false,
  copyHook = null,
} = {}) {
  const sourceDir = resolveLegacySourceDir(from, env);
  const targetDir = to ? resolveRealPath(path.resolve(to)) : resolveDataPaths(env).dataRoot;

  const withinSource = path.relative(sourceDir, targetDir);
  if (!withinSource || !path.isAbsolute(withinSource) && withinSource !== '..' && !withinSource.startsWith('..' + path.sep)) {
    const err = new Error('WCU_MIGRATE_SAME_DIRECTORY: source and target directories are identical');
    err.code = 'WCU_MIGRATE_SAME_DIRECTORY';
    throw err;
  }

  // Pre-validate: refuse if any kept browser profile is actively in use.
  const srcBrowserDir = path.join(sourceDir, 'agent-browser');
  const activeProfiles = detectActiveBrowserProfileLocks(srcBrowserDir);
  if (existsSync(srcBrowserDir)) {
    // A different destination profile can stay active throughout the import.
    const destinationLocks = detectActiveBrowserProfileLocks(path.join(targetDir, 'agent-browser'));
    activeProfiles.push(...destinationLocks.filter(lock => existsSync(path.join(srcBrowserDir, lock.profile))));
  }
  if (activeProfiles.length) {
    const desc = activeProfiles.map(p => `${p.profile} (${p.reason})`).join(', ');
    const err = new Error(`WCU_MIGRATE_PROFILE_ACTIVE: close active browsers before migrating: ${desc}`);
    err.code = 'WCU_MIGRATE_PROFILE_ACTIVE';
    err.activeProfiles = activeProfiles;
    throw err;
  }

  const report = {
    ok: true,
    dryRun: Boolean(dryRun),
    source: sourceDir,
    target: targetDir,
    migrated: [],
    conflicts: [],
    skippedEphemeral: [],
    configNotices: [],
    sourcePreserved: true,
  };

  if (!dryRun) mkdirSync(targetDir, { recursive: true });

  // 1. Settings -> config.json (support settings.json or config.json in legacy root)
  const legacySettingsCandidates = [
    path.join(sourceDir, 'settings.json'),
    path.join(sourceDir, 'config.json'),
  ];
  const srcSettingsFile = legacySettingsCandidates.find(p => existsSync(p));
  const dstConfigFile = path.join(targetDir, 'config.json');
  if (srcSettingsFile) {
    if (existsSync(dstConfigFile)) {
      report.conflicts.push({ item: 'config.json', target: dstConfigFile, reason: 'already exists' });
    } else {
      const parsed = readConfigFile(srcSettingsFile);
      if (parsed.error) {
        const err = new Error(`WCU_MIGRATE_INVALID_SETTINGS: ${parsed.error}`);
        err.code = 'WCU_MIGRATE_INVALID_SETTINGS';
        throw err;
      }
      const repaired = repairStaleConfig(parsed.data);
      if (repaired.repaired.length) {
        report.configNotices.push(`Repaired migrated settings (${repaired.repaired.join('; ')})`);
      }
      if (repaired.droppedLegacyKeys.length) {
        report.configNotices.push(`Dropped retired settings (${repaired.droppedLegacyKeys.join(', ')})`);
      }
      const assembled = cloneConfig(DEFAULT_CONFIG);
      applyLayer(assembled, repaired.entries);
      const normalized = normalizeConfig(assembled);
      if (!dryRun) {
        if (copyHook) copyHook(srcSettingsFile, dstConfigFile);
        if (publishMigratedFile(dstConfigFile, tmp => writeFileSync(tmp, JSON.stringify(normalized, null, 2) + '\n', { mode: 0o600 }))) {
          report.migrated.push('config.json');
        } else report.conflicts.push({ item: 'config.json', target: dstConfigFile, reason: 'already exists' });
      } else report.migrated.push('config.json');
    }
  }

  // 2. Single-file artifacts: learned-index.json, overlay-layout.json
  for (const fileName of ['learned-index.json', 'overlay-layout.json']) {
    const srcFile = path.join(sourceDir, fileName);
    const dstFile = path.join(targetDir, fileName);
    if (!existsSync(srcFile)) continue;
    if (existsSync(dstFile) || !dryRun && !atomicCopyFile(srcFile, dstFile, copyHook)) {
      report.conflicts.push({ item: fileName, target: dstFile, reason: 'already exists' });
      continue;
    }
    report.migrated.push(fileName);
  }

  // 3. Directory trees: test-cases, experience, agent-browser
  for (const dirName of ['test-cases', 'experience', 'agent-browser']) {
    const srcSub = path.join(sourceDir, dirName);
    if (!existsSync(srcSub) || !statSync(srcSub).isDirectory()) continue;
    const dstSub = path.join(targetDir, dirName);
    if (resolveRealPath(srcSub) !== path.resolve(srcSub) || resolveRealPath(dstSub) !== path.resolve(dstSub)) {
      report.conflicts.push({ item: dirName, target: dstSub, reason: 'redirected directory' });
      continue;
    }
    if (!dryRun) mkdirSync(dstSub, { recursive: true });
    copyTreeSkippingConflicts(srcSub, dstSub, dirName, report, { dryRun, copyHook });
  }

  // Record any top-level ephemeral files explicitly skipped so audit is transparent.
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (isEphemeralEntry(entry.name)) {
      report.skippedEphemeral.push(entry.name);
    }
  }

  return report;
}

// ============================================================================
// Live reload with immediate checks on stricter rules and desktop switches (C-184)
// ============================================================================

export function isDesktopSwitchChange(prevConfig, nextConfig) {
  if (!prevConfig || !nextConfig) return false;
  return prevConfig.desktopTarget !== nextConfig.desktopTarget;
}

export function createConfigWatcher({
  configFile,
  initialConfig = DEFAULT_CONFIG,
  debounceMs = DEFAULT_RELOAD_DEBOUNCE_MS,
  onApply,
  readCandidate = data => data,
  onStateChange = () => {},
  onError = () => {},
  watchFile = true,
} = {}) {
  let committed = normalizeConfig(initialConfig);
  let generation = 0;
  let timer = null;
  let watcher = null;
  let closed = false;
  let applying = null;
  let pending = null;
  let debounced = null;
  let lastError = null;

  function finish(candidate, result) {
    for (const resolve of candidate?.resolvers ?? []) resolve(result);
  }

  const gates = {
    browserSignInApplying: false,
    desktopSwitching: false,
  };

  function emitState() {
    onStateChange({
      generation,
      gates: { ...gates },
      lastError,
      committed,
    });
  }

  function gateError() {
    if (gates.browserSignInApplying) {
      const err = new Error('WCU_BROWSER_SIGNIN_APPLYING: sign-in policy tightening is being applied; retry after reload completes');
      err.code = 'WCU_BROWSER_SIGNIN_APPLYING';
      return err;
    }
    if (gates.desktopSwitching) {
      const err = new Error('WCU_DESKTOP_SWITCHING: desktop target switch is in progress; retry after switch completes');
      err.code = 'WCU_DESKTOP_SWITCHING';
      return err;
    }
    return null;
  }

  function assertAllowed(category = 'any') {
    if ((category === 'any' || category === 'browser') && gates.browserSignInApplying) {
      throw gateError();
    }
    if ((category === 'any' || category === 'desktop') && gates.desktopSwitching) {
      throw gateError();
    }
  }

  async function commitNow(nextConfig, meta) {
    const prev = committed;
    const nextGen = generation + 1;
    try {
      let applied;
      if (onApply) {
        applied = await onApply(nextConfig, {
          previous: prev,
          generation: nextGen,
          tightening: meta.tightening,
          desktopSwitch: meta.desktopSwitch,
          workMode: meta.workMode,
        });
      }
      committed = nextConfig;
      generation = nextGen;
      lastError = null;
      gates.browserSignInApplying = false;
      gates.desktopSwitching = false;
      emitState();
      return { ok: true, generation, config: committed, ...applied };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      // Clear transient gates after recording failure and restoring committed
      // snapshot so subsequent retries or reloads are never permanently wedged.
      gates.browserSignInApplying = false;
      gates.desktopSwitching = false;
      emitState();
      onError(error, { previous: prev, attempted: nextConfig, meta });
      return { ok: false, error: lastError, generation, config: committed };
    }
  }

  function triggerApply(candidate) {
    candidate.resolvers.unshift(...(pending?.resolvers ?? []));
    pending = candidate;
    if (applying) return;
    applying = Promise.resolve();
    applying = (async () => {
      while (pending && !closed) {
        const target = pending;
        pending = null;
        const runMeta = {
          workMode: target.workMode,
          tightening: isSignInPolicyTightening(nestedToFlatSettings(committed), nestedToFlatSettings(target.config)),
          desktopSwitch: isDesktopSwitchChange(committed, target.config),
        };
        if (runMeta.tightening) gates.browserSignInApplying = true;
        if (runMeta.desktopSwitch) gates.desktopSwitching = true;
        emitState();
        const result = await commitNow(target.config, runMeta);
        if (!pending || closed) applying = null;
        finish(target, result);
      }
    })();
  }

  function submitCandidate(rawCandidate, { workMode } = {}) {
    if (closed) return { scheduled: false, reason: 'closed' };
    const repaired = repairStaleConfig(rawCandidate);
    const assembled = cloneConfig(DEFAULT_CONFIG);
    applyLayer(assembled, repaired.entries);
    const nextConfig = normalizeConfig(assembled);

    const prevFlat = nestedToFlatSettings(committed);
    const nextFlat = nestedToFlatSettings(nextConfig);
    const tightening = isSignInPolicyTightening(prevFlat, nextFlat);
    const desktopSwitch = isDesktopSwitchChange(committed, nextConfig);

    const { promise, resolve } = Promise.withResolvers();
    const candidate = { config: nextConfig, workMode, resolvers: [...(debounced?.resolvers ?? []), resolve] };
    if (timer) clearTimeout(timer);
    timer = null;
    debounced = null;
    if (tightening || desktopSwitch) {
      if (tightening) gates.browserSignInApplying = true;
      if (desktopSwitch) gates.desktopSwitching = true;
      emitState();
      triggerApply(candidate);
      return { scheduled: true, immediate: true, tightening, desktopSwitch, promise };
    }
    debounced = candidate;
    timer = setTimeout(() => {
      timer = null;
      debounced = null;
      triggerApply(candidate);
    }, debounceMs);
    return { scheduled: true, immediate: false, tightening, desktopSwitch, promise };
  }

  function reloadFromDisk() {
    try {
      const read = readConfigFile(configFile);
      if (read.error) throw new Error(read.error);
      const candidate = readCandidate(read.data ?? {});
      return candidate?.config ? submitCandidate(candidate.config, candidate) : submitCandidate(candidate);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      onError(error, { source: 'disk' });
      return { scheduled: false, error: lastError };
    }
  }

  function start() {
    if (!watchFile || watcher || !configFile) return;
    const dir = path.dirname(configFile);
    const base = path.basename(configFile);
    if (!existsSync(dir)) return;
    watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
      if (closed) return;
      if (filename && String(filename) !== base) return;
      reloadFromDisk();
    });
  }

  function close() {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const result = { ok: false, error: 'closed', generation, config: committed };
    finish(pending, result);
    finish(debounced, result);
    if (watcher) {
      try { watcher.close(); } catch { /* ignore */ }
      watcher = null;
    }
  }

  return {
    start,
    close,
    reloadFromDisk,
    submitCandidate,
    assertAllowed,
    getState: () => ({
      generation,
      gates: { ...gates },
      lastError,
      committed,
      signInPolicy: effectiveSignInPolicy(nestedToFlatSettings(committed)),
    }),
    waitIdle: async () => {
      while (applying) await applying;
    },
  };
}
