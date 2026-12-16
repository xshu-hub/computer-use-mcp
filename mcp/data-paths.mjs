import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const APP_DIR_NAME = 'computer-use-mcp';
export const SITE_PROFILE_META_FILE = 'wcu-site-profile.json';

export function isWsl(env = process.env, platform = process.platform) {
  return platform === 'linux' && Boolean(env?.WSL_INTEROP || env?.WSL_DISTRO_NAME);
}

export const IN_WSL = isWsl();

// Only path variables consumed by Windows child processes (PowerShell backend,
// takeover helper, approval helper, browser launchers) are converted in WSL2.
// IPC names, secrets, JSON payloads, and plain strings stay untouched.
export const WSL_PATH_ENV_WHITELIST = Object.freeze([
  'WCU_DATA_DIR',
  'WCU_CONFIG_FILE',
  'WCU_STATE_FILE',
  'WCU_ACTIVITY_FILE',
  'WCU_LAYOUT_FILE',
  'WCU_INPUT_RECOVERY_FILE',
  'WCU_BACKGROUND_FILE',
  'WCU_APPROVAL_LEDGER',
  'WCU_HOST_PORT_FILE',
  'WCU_USER_TABS_FILE',
  'WCU_BROWSER_EXE',
  'WCU_BROWSER_PATH',
  'WCU_BROWSER_PROFILE',
  'WCU_BROWSER_DOWNLOADS',
  'WCU_BROWSER_EXTENSION_SECRET_FILE',
  'WCU_BROWSER_EXTENSION_STATE_FILE',
  'WCU_BROWSER_EXTENSION_SEEN_FILE',
  'WCU_TEST_CASE_DIR',
  'WCU_EXPERIENCE_DIR',
  'WCU_LEARNED_INDEX_FILE',
  'WCU_VISION_PYTHON',
  'WCU_VISION_MODELS',
  'WCU_HOST_EXECUTABLE',
]);

const WSL_PATH_WHITELIST_SET = new Set(WSL_PATH_ENV_WHITELIST);
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_RE = /^\\\\[^\\]+\\[^\\]+/;
const WSL_MNT_RE = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/;

export function isWindowsPathString(value) {
  const text = String(value ?? '').trim();
  return WINDOWS_DRIVE_RE.test(text) || WINDOWS_UNC_RE.test(text);
}

export function isAbsolutePath(value, platform = process.platform) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (platform === 'win32') {
    if (WINDOWS_UNC_RE.test(trimmed)) return true;
    return path.win32.isAbsolute(trimmed) && path.win32.parse(trimmed).root.length > 2;
  }
  return path.posix.isAbsolute(trimmed);
}

function defaultWslPathRunner(flag, targetPath) {
  return execFileSync('wslpath', [flag, targetPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
  }).trim();
}

export function windowsPath(inputPath, opts = {}) {
  const raw = String(inputPath ?? '').trim();
  if (!raw) return '';
  if (isWindowsPathString(raw)) return raw.replace(/\//g, '\\');
  const wsl = opts.wsl ?? isWsl(opts.env ?? process.env, opts.platform ?? process.platform);
  if (!wsl && (opts.platform ?? process.platform) === 'win32') {
    return path.win32.resolve(raw);
  }
  const mnt = WSL_MNT_RE.exec(raw);
  if (mnt) {
    const drive = mnt[1].toUpperCase();
    const rest = (mnt[2] || '').replace(/\//g, '\\');
    return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
  }
  if (wsl) {
    const runner = opts.wslpathRunner ?? defaultWslPathRunner;
    try {
      const converted = runner('-w', raw);
      if (converted) return converted;
    } catch {
      const distro = (opts.env ?? process.env)?.WSL_DISTRO_NAME;
      if (distro && raw.startsWith('/')) {
        return `\\\\wsl.localhost\\${distro}${raw.replace(/\//g, '\\')}`;
      }
    }
  }
  return raw;
}

export function linuxPath(inputPath, opts = {}) {
  const raw = String(inputPath ?? '').trim();
  if (!raw) return '';
  if (raw.startsWith('/')) return raw;
  const drive = /^([A-Za-z]):[\\/]?(.*)$/.exec(raw);
  if (drive) {
    const letter = drive[1].toLowerCase();
    const rest = drive[2].replace(/\\/g, '/').replace(/^\/+/, '');
    return rest ? `/mnt/${letter}/${rest}` : `/mnt/${letter}`;
  }
  const wslUnc = /^\\\\(?:wsl\.localhost|wsl\$)\\[^\\]+\\(.*)$/i.exec(raw);
  if (wslUnc) {
    return '/' + wslUnc[1].replace(/\\/g, '/').replace(/^\/+/, '');
  }
  const wsl = opts.wsl ?? isWsl(opts.env ?? process.env, opts.platform ?? process.platform);
  if (wsl) {
    const runner = opts.wslpathRunner ?? defaultWslPathRunner;
    try {
      const converted = runner('-u', raw);
      if (converted) return converted;
    } catch {
      // Fall through to raw path.
    }
  }
  return raw;
}

// Convert whitelisted Windows-consumed path env vars for WSL2 interop children,
// stripping stale /p flags in WSLENV and adding /w to prevent double conversion.
// Native Windows returns a clean shallow copy without modifying values.
export function backendEnv(env = process.env, extraNames = [], opts = {}) {
  const result = { ...env };
  const wsl = opts.wsl ?? isWsl(env, opts.platform ?? process.platform);
  if (!wsl) return result;

  const targets = new Set(WSL_PATH_WHITELIST_SET);
  for (const name of extraNames ?? []) {
    if (typeof name === 'string' && name.trim()) targets.add(name.trim());
  }

  const convertedNames = new Set();
  for (const name of targets) {
    const value = result[name];
    if (typeof value !== 'string' || !value.trim()) continue;
    result[name] = windowsPath(value, { ...opts, env: opts.env ?? env, wsl: true });
    convertedNames.add(name);
  }

  const existingEntries = String(result.WSLENV ?? '')
    .split(':')
    .map(entry => entry.trim())
    .filter(Boolean);
  const nextEntries = [];
  const seen = new Set();

  for (const entry of existingEntries) {
    const slash = entry.indexOf('/');
    const name = slash === -1 ? entry : entry.slice(0, slash);
    const flags = slash === -1 ? '' : entry.slice(slash + 1);
    if (convertedNames.has(name)) {
      // Strip /p and /l (path/list translation) because we already converted
      // the value to Windows form; force /w so WSL forwards it to Win32 cleanly.
      const cleaned = flags.replace(/[plu]/gi, '');
      const nextFlags = cleaned.includes('w') ? cleaned : `w${cleaned}`;
      if (!seen.has(name)) {
        seen.add(name);
        nextEntries.push(`${name}/${nextFlags}`);
      }
    } else if (!seen.has(name)) {
      seen.add(name);
      nextEntries.push(entry);
    }
  }

  for (const name of convertedNames) {
    if (!seen.has(name)) {
      seen.add(name);
      nextEntries.push(`${name}/w`);
    }
  }

  if (nextEntries.length) {
    result.WSLENV = nextEntries.join(':');
  }
  return result;
}

// Windows can read through a cross-volume junction but refuse mkdir through it.
// Resolve the existing prefix even on the very first write without creating dirs.
export function resolveRealPath(logical) {
  let prefix = logical;
  for (;;) {
    try {
      return path.join(realpathSync.native(prefix), path.relative(prefix, logical));
    } catch (error) {
      const parent = path.dirname(prefix);
      if (error.code !== 'ENOENT' || parent === prefix) throw error;
      if (lstatSync(prefix, { throwIfNoEntry: false })) return logical;
      prefix = parent;
    }
  }
}

function resolveHomeDir(env = process.env, platform = process.platform) {
  if (platform === 'win32') return env.USERPROFILE || os.homedir();
  return env.HOME || os.homedir();
}

let interopLocalAppData;
export function windowsLocalAppData(env = process.env, opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') {
    const home = resolveHomeDir(env, 'win32');
    return env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
  }
  if (env.WCU_WIN_LOCALAPPDATA && isWindowsPathString(env.WCU_WIN_LOCALAPPDATA)) {
    return env.WCU_WIN_LOCALAPPDATA.replace(/\//g, '\\');
  }
  if (env.LOCALAPPDATA && isWindowsPathString(env.LOCALAPPDATA)) {
    return env.LOCALAPPDATA.replace(/\//g, '\\');
  }
  if (env.USERPROFILE && isWindowsPathString(env.USERPROFILE)) {
    return path.win32.join(env.USERPROFILE.replace(/\//g, '\\'), 'AppData', 'Local');
  }
  if (isWsl(env, platform) && IN_WSL) {
    if (interopLocalAppData === undefined) {
      try {
        const value = execFileSync(env.WINDOWS_CU_POWERSHELL || 'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetFolderPath('LocalApplicationData')"],
          { encoding: 'utf8', windowsHide: true, timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        interopLocalAppData = WINDOWS_DRIVE_RE.test(value) ? value : '';
      } catch { interopLocalAppData = ''; }
    }
    return interopLocalAppData;
  }
  return '';
}

// The explicit data directory takes precedence over the standalone platform default.
export function defaultDataPath(env = process.env, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const configured = env?.WCU_DATA_DIR;
  if (typeof configured === 'string' && isAbsolutePath(configured, platform)) {
    return configured.trim();
  }
  const home = resolveHomeDir(env, platform);
  if (platform === 'win32') {
    const local = env?.LOCALAPPDATA || p.join(home, 'AppData', 'Local');
    return p.join(local, APP_DIR_NAME);
  }
  return p.join(home, '.local', 'share', APP_DIR_NAME);
}

export function resolveDataRoot(env = process.env, opts = {}) {
  const logical = defaultDataPath(env, opts);
  if (opts.resolveReal === false) return logical;
  return resolveRealPath(logical);
}

// Native .NET compilation cache always resides on Windows local NTFS so
// native-loader.ps1 can enforce private ACLs even when running under WSL2.
export function nativeCachePath(env = process.env, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const winLocal = windowsLocalAppData(env, opts);
  if (platform === 'win32') {
    return path.win32.join(winLocal, APP_DIR_NAME, 'native-cache');
  }
  if (winLocal) {
    const winCache = path.win32.join(winLocal, APP_DIR_NAME, 'native-cache');
    return opts.asWindows ? winCache : linuxPath(winCache, { ...opts, env });
  }
  return path.posix.join(resolveDataRoot(env, opts), 'native-cache');
}

export function controlRootPath(env = process.env, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const wsl = opts.wsl ?? isWsl(env, platform);
  const dataRoot = opts.dataRoot ?? resolveDataRoot(env, opts);
  if (wsl) {
    // Control files that depend on Windows ACLs live under a Windows user
    // directory when the Linux data root is outside /mnt/<drive>.
    const winLocal = windowsLocalAppData(env, opts);
    if (winLocal && !WSL_MNT_RE.test(dataRoot)) {
      return linuxPath(path.win32.join(winLocal, APP_DIR_NAME, 'control'), { ...opts, env, wsl: true });
    }
  }
  const p = platform === 'win32' ? path.win32 : path.posix;
  return p.join(dataRoot, 'control');
}

export function resolveDataPaths(env = process.env, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const wsl = opts.wsl ?? isWsl(env, platform);
  const dataDir = defaultDataPath(env, opts);
  const dataRoot = opts.resolveReal === false ? dataDir : resolveRealPath(dataDir);
  const controlRoot = controlRootPath(env, { ...opts, dataRoot, platform, wsl });
  const envPath = (name, fallback) => {
    const raw = env?.[name];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
  };
  return {
    dataDir,
    dataRoot,
    configFile: p.join(dataRoot, 'config.json'),
    controlRoot,
    instancesDir: p.join(controlRoot, 'instances'),
    nativeCacheDir: nativeCachePath(env, { ...opts, platform, wsl }),
    approvalLedger: envPath('WCU_APPROVAL_LEDGER', p.join(dataRoot, 'approval-ledger.json')),
    hostPortFile: envPath('WCU_HOST_PORT_FILE', p.join(controlRoot, 'host-ports.json')),
    userTabsFile: envPath('WCU_USER_TABS_FILE', p.join(dataRoot, 'user-tabs.json')),
    testCasesDir: envPath('WCU_TEST_CASE_DIR', p.join(dataRoot, 'test-cases')),
    experienceDir: envPath('WCU_EXPERIENCE_DIR', p.join(dataRoot, 'experience')),
    learnedIndexFile: envPath('WCU_LEARNED_INDEX_FILE', p.join(dataRoot, 'learned-index.json')),
    browserDir: p.join(dataRoot, 'agent-browser'),
    browserProfileDir: envPath('WCU_BROWSER_PROFILE', p.join(dataRoot, 'agent-browser')),
    browserDownloadsDir: envPath('WCU_BROWSER_DOWNLOADS', p.join(dataRoot, 'downloads')),
    visionDir: envPath('WCU_VISION_MODELS', p.join(dataRoot, 'vision')),
    overlayLayoutFile: envPath('WCU_LAYOUT_FILE', p.join(dataRoot, 'overlay-layout.json')),
    stateFile: envPath('WCU_STATE_FILE', p.join(controlRoot, 'state.json')),
    activityFile: envPath('WCU_ACTIVITY_FILE', p.join(controlRoot, 'activity.json')),
    logsDir: p.join(dataRoot, 'logs'),
    isWsl: wsl,
  };
}

// Migration is opt-in. Never probe unrelated application or user directories.
// This setting is only read by the migration command.
export function detectLegacyDataRoots(env = process.env, opts = {}) {
  const source = 'WCU_LEGACY_DATA_DIR';
  const configured = env?.[source];
  if (!isAbsolutePath(configured, opts.platform ?? process.platform)) return [];
  const dir = configured.trim();
  const exists = statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
  return [{ source, path: dir, exists }];
}

// Older call sites and the standalone server share the same path resolution.
export { defaultDataPath as pluginDataPath, resolveDataRoot as pluginDataRoot };
