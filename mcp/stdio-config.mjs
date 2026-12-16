import { fileURLToPath } from 'node:url';
import { backendEnv } from './data-paths.mjs';
import {
  CONCURRENCY_ENV_MAP,
  enabledToolsForSettings,
  getConfigByPath,
  nestedToFlatSettings,
  normalizeConfig,
} from './settings.mjs';

// Project flat or nested config and trusted local runtime paths to a stdio child.
export function stdioLaunchConfig(config = {}, runtime = {}) {
  const fullConfig = normalizeConfig(config);
  const settings = nestedToFlatSettings(fullConfig);
  const entry = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const toolMode = settings.toolPreset === 'lazy' ? 'lazy' : settings.mode === 'lite' ? 'lite' : 'full';
  const env = {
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
    // The six llm fields travel as config metadata. The child resolves any
    // credential reference locally, using its own environment and control root.
    WCU_SETTINGS_JSON: JSON.stringify(fullConfig),
  };

  if (runtime.dataDir) env.WCU_DATA_DIR = runtime.dataDir;
  if (runtime.workMode && ['quiet', 'fast', 'direct'].includes(runtime.workMode)) {
    env.WCU_WORK_MODE = runtime.workMode;
  }
  if (settings.browserApp === 'custom' && settings.browserPath) env.WCU_BROWSER_EXE = settings.browserPath;
  if (runtime.imageMode || fullConfig?.imageMode) env.WCU_IMAGE_MODE = runtime.imageMode || fullConfig.imageMode;
  if (runtime.backgroundFile) env.WCU_BACKGROUND_FILE = runtime.backgroundFile;

  if (fullConfig) {
    if (fullConfig.browser.profileDir) env.WCU_BROWSER_PROFILE = fullConfig.browser.profileDir;
    if (fullConfig.browser.downloadsDir) env.WCU_BROWSER_DOWNLOADS = fullConfig.browser.downloadsDir;
    if (fullConfig.browser.cdpUrl) env.WCU_BROWSER_CDP_URL = fullConfig.browser.cdpUrl;
    if (fullConfig.browser.bidiUrl) env.WCU_BROWSER_BIDI_URL = fullConfig.browser.bidiUrl;
    if (fullConfig.policy.allowLaunchArguments) env.WCU_ALLOW_LAUNCH_ARGUMENTS = '1';
    if (fullConfig.policy.allowedLaunchPrograms.length) {
      env.WCU_ALLOWED_LAUNCH_PROGRAMS = fullConfig.policy.allowedLaunchPrograms.join('|');
    }
    if (fullConfig.browser.allowedFileRoots.length) {
      env.WCU_ALLOWED_FILE_ROOTS = fullConfig.browser.allowedFileRoots.join('|');
    }
    if (fullConfig.browser.allowedUploadRoots.length) {
      env.WCU_ALLOWED_UPLOAD_ROOTS = fullConfig.browser.allowedUploadRoots.join('|');
    }
    env.WCU_FAILSAFE = fullConfig.failsafe.cornerEnabled ? '1' : '0';
    if (fullConfig.guard.hostPid) env.WCU_HOST_PID = String(fullConfig.guard.hostPid);
    if (fullConfig.guard.hostExecutable) env.WCU_HOST_EXECUTABLE = fullConfig.guard.hostExecutable;
    for (const [envName, dotPath] of Object.entries(CONCURRENCY_ENV_MAP)) {
      const val = getConfigByPath(fullConfig, dotPath);
      if (typeof val === 'boolean') env[envName] = val ? '1' : '0';
      else if (val !== undefined && val !== '') env[envName] = String(val);
    }
  }

  if (runtime.approvalSecret) {
    Object.assign(env, {
      WCU_APPROVAL_SECRET: runtime.approvalSecret,
      WCU_APPROVAL_LEDGER: runtime.approvalLedger,
      WCU_HOST_PID: String(runtime.hostPid ?? process.pid),
      WCU_HOST_EXECUTABLE: runtime.hostExecutable ?? process.execPath,
      WCU_HOST_PORTS: (runtime.hostPorts ?? []).join('|'),
      WCU_HOST_PORT_FILE: runtime.hostPortFile,
      WCU_USER_TABS_FILE: runtime.userTabsFile,
    });
  }
  if (runtime.configFile) {
    env.WCU_CONFIG_FILE = runtime.configFile;
    if (runtime.stateFile) env.WCU_STATE_FILE = runtime.stateFile;
  }
  if (settings.visualControlsEnabled) {
    for (const key of ['WCU_VISION_PYTHON', 'WCU_VISION_MODELS', 'WCU_VISION_DEVICE', 'WCU_VISION_FALLBACK_MODE']) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  if (runtime.activityFile) env.WCU_ACTIVITY_FILE = runtime.activityFile;
  if (runtime.layoutFile) env.WCU_LAYOUT_FILE = runtime.layoutFile;
  if (runtime.notices) env.WCU_ADAPTER_NOTICES = JSON.stringify(runtime.notices);

  // The user's browser connects independently from a dedicated browser.
  const extension = runtime.browserExtension;
  if (extension && settings.browserEnabled && settings.browserExtension) {
    env.WCU_BROWSER_EXTENSION_PIPE = extension.pipe;
    env.WCU_BROWSER_EXTENSION_SECRET_FILE = extension.secretFile;
    if (extension.stateFile) env.WCU_BROWSER_EXTENSION_STATE_FILE = extension.stateFile;
    if (extension.seenFile) env.WCU_BROWSER_EXTENSION_SEEN_FILE = extension.seenFile;
  }

  const finalEnv = runtime.wsl ? backendEnv(env, [], { wsl: true }) : env;
  const args = [entry];
  if (runtime.protocol && ['legacy', 'modern'].includes(runtime.protocol)) {
    args.push(`--protocol=${runtime.protocol}`);
  }
  if (runtime.schemaCompat && ['native', 'relaxed'].includes(runtime.schemaCompat)) {
    args.push(`--schema-compat=${runtime.schemaCompat}`);
  }
  return { command: process.execPath, args, env: finalEnv };
}
