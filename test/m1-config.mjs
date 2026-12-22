// M1 W1 Acceptance Test: standalone configuration precedence, dual startup mode,
// explicit data migration (including conflict/active-profile/retry semantics),
// hot reload debouncing, zero-debounce tightening & desktop-switch gates,
// managed lockedSettings, and WSL2 backendEnv conversion.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  backendEnv,
  defaultDataPath,
  detectLegacyDataRoots,
  linuxPath,
  nativeCachePath,
  resolveDataPaths,
  windowsPath,
} from '../mcp/data-paths.mjs';
import {
  CONFIG_PATHS,
  CONCURRENCY_ENV_MAP,
  DEFAULT_CONFIG,
} from '../mcp/settings-schema.mjs';
import {
  atomicWriteJson,
  createConfigWatcher,
  getConfigValue,
  loadStartup,
  migrateLegacyData,
  projectConfigToEnv,
  redactedConfigSummary,
  resetConfig,
  setConfigValue,
  validateConfigObject,
} from '../mcp/config.mjs';
import { validateUiConfigField } from '../mcp/management-ui.mjs';
import { stdioLaunchConfig } from '../mcp/stdio-config.mjs';
import { listControlInstances, sendControlCommand } from '../mcp/control-channel.mjs';
import { McpTestClient } from './mcp-test-client.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const startedAt = Date.now();
const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-m1-config-'));
const checks = [];

async function check(name, matrixIds, fn) {
  const t0 = Date.now();
  await fn();
  checks.push({ name, matrixIds, passed: true, durationMs: Date.now() - t0 });
}

try {
  // 1. Registry completeness (75 declared config paths + 6 concurrency envs)
  await check('registry-75-paths-and-6-concurrency-envs', ['CFG-001', 'CFG-055', 'ENV-001'], () => {
    assert.equal(CONFIG_PATHS.length, 75, `expected 75 declared config paths, got ${CONFIG_PATHS.length}`);
    assert.equal(Object.keys(CONCURRENCY_ENV_MAP).length, 6, 'expected 6 concurrency env mappings');
    assert.equal(DEFAULT_CONFIG.indicator.text, undefined);
    assert.equal(DEFAULT_CONFIG.taskListMode, 'auto');
    assert.equal(DEFAULT_CONFIG.policy.mode, 'standard');
    assert.equal(DEFAULT_CONFIG.policy.approvalMode, 'prompt');
    assert.equal(DEFAULT_CONFIG.policy.approvalChannel, 'auto');
    assert.equal(DEFAULT_CONFIG.policy.approvalTimeoutMs, 45000);
    assert.equal(DEFAULT_CONFIG.concurrency.maxBrowserSessions, 16);
    assert.equal(DEFAULT_CONFIG.concurrency.desktopContentionMode, 'smart_queue');
  });

  await check('retired-settings-are-inert', ['CFG-001'], () => {
    const file = path.join(scratch, 'retired.json');
    const retired = [
      'indicator.text', 'indicator.idleMs', 'guard.hostPid', 'guard.hostExecutable',
      'concurrency.maxTabsPerSession', 'concurrency.maxTotalTabs', 'concurrency.maxBrowserProcesses',
      'concurrency.maxInFlightBrowserCalls', 'concurrency.maxConcurrentScreenshots',
      'concurrency.browserSessionIdleMs', 'concurrency.desktopQueueTimeoutMs',
      'concurrency.desktopMaxWaiters', 'concurrency.brokerMode', 'llm.maxTokens', 'llm.timeoutMs',
    ];
    const stale = { policy: { lockedSettings: ['guard.protectParentHost', 'concurrency.brokerMode'] } };
    for (const key of retired) {
      const [section, name] = key.split('.');
      (stale[section] ??= {})[name] = name === 'brokerMode' ? 'off' : 1;
      assert.ok(!CONFIG_PATHS.includes(key), key);
      assert.equal(validateUiConfigField(key, 1).error, 'UNKNOWN_CONFIG_PATH', key);
      assert.throws(() => getConfigValue(file, key), /Unknown config key/);
      assert.throws(() => setConfigValue(file, key, '1'), /Unknown config key/);
      assert.equal(validateConfigObject({ [section]: { [name]: 1 } }).valid, false, key);
    }
    atomicWriteJson(file, stale);
    const env = { WCU_DATA_DIR: scratch, WCU_SETTINGS_JSON: JSON.stringify(stale), WCU_BROKER_MODE: 'off' };
    const cli = (...args) => spawnSync(process.execPath, [path.join(import.meta.dirname, '../mcp/cli.mjs'), 'config', ...args], {
      encoding: 'utf8', env: { ...process.env, WCU_DATA_DIR: scratch, WCU_CONFIG_FILE: file },
    });
    const invalid = cli('validate');
    assert.equal(invalid.status, 1);
    assert.equal(JSON.parse(invalid.stdout).valid, false);
    const rejected = cli('set', 'concurrency.brokerMode', 'off');
    assert.equal(rejected.status, 1);
    assert.equal(JSON.parse(rejected.stderr).error, 'UNKNOWN_CONFIG_KEY');
    const startup = loadStartup({ argv: ['--config', file], env });
    assert.deepEqual(startup.config.policy.lockedSettings, ['guard.protectParentHost']);
    assert.throws(() => setConfigValue(file, 'guard.protectParentHost', 'false'), /WCU_CONFIG_LOCKED/);
    setConfigValue(file, 'browser.app', 'edge');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.browser.app, 'edge');
    assert.equal(cli('validate').status, 0);
    assert.deepEqual(saved.policy.lockedSettings, ['guard.protectParentHost']);
    for (const obj of [startup.config, JSON.parse(startup.toStdioEnv().WCU_SETTINGS_JSON), saved]) {
      for (const key of retired) {
        const [section, name] = key.split('.');
        assert.ok(!Object.hasOwn(obj[section] ?? {}, name), key);
      }
    }
  });

  // 2. Dual startup mode: no config file -> direct (and NEVER creates config.json); empty {} -> quiet
  await check('dual-startup-no-config-vs-empty-config', ['C-054', 'CFG-008', 'ENV-009'], () => {
    const cleanData = path.join(scratch, 'dual-clean');
    const noCfg = loadStartup({
      argv: [],
      env: { WCU_DATA_DIR: cleanData },
    });
    assert.equal(noCfg.hasConfigFile, false);
    assert.equal(noCfg.source.kind, 'none');
    assert.equal(noCfg.workMode, 'direct');
    assert.equal(noCfg.config.desktopTarget, 'direct');
    assert.equal(existsSync(path.join(cleanData, 'config.json')), false, 'must not create dummy config.json');

    // Empty {} config file -> quiet mode
    const emptyData = path.join(scratch, 'dual-empty');
    mkdirSync(emptyData, { recursive: true });
    const emptyCfgPath = path.join(emptyData, 'config.json');
    writeFileSync(emptyCfgPath, '{}\n', 'utf8');
    const emptyCfg = loadStartup({
      argv: [],
      env: { WCU_DATA_DIR: emptyData },
    });
    assert.equal(emptyCfg.hasConfigFile, true);
    assert.equal(emptyCfg.source.kind, 'default');
    assert.equal(emptyCfg.workMode, 'quiet');
    assert.equal(emptyCfg.config.desktopTarget, 'quiet');

    // Unsupported targets must never turn into implicit local actions.
    const invalidTarget = JSON.stringify({ desktopTarget: 'unsupported' });
    const env = { WCU_DATA_DIR: emptyData };
    assert.throws(() => loadStartup({ env, argv: ['--desktop-target', 'unsupported'] }), /Unsupported --desktop-target/);
    assert.throws(() => loadStartup({ env: { ...env, WCU_SETTINGS_JSON: invalidTarget }, argv: [] }),
      { code: 'WCU_INVALID_DESKTOP_TARGET' });
    writeFileSync(emptyCfgPath, invalidTarget);
    assert.throws(() => loadStartup({ env, argv: [] }), { code: 'WCU_INVALID_DESKTOP_TARGET' });
    writeFileSync(emptyCfgPath, '{}');

    // Unsupported WCU_WORK_MODE must be rejected with notice
    const badWorkMode = loadStartup({
      argv: [],
      env: { WCU_DATA_DIR: emptyData, WCU_WORK_MODE: 'invalid' },
    });
    assert.equal(badWorkMode.workMode, 'quiet');
    assert.ok(badWorkMode.configNotices.some(n => n.includes('WCU_WORK_MODE')));
  });

  // 3. Precedence chain: defaults < config file < WCU_SETTINGS_JSON < dedicated WCU_* < CLI < managed lockedSettings
  await check('precedence-nested-over-flat-and-locks', ['C-182', 'CFG-013', 'ENV-005', 'ENV-011', 'ENV-012', 'ENV-017'], () => {
    const dir = path.join(scratch, 'precedence');
    mkdirSync(dir, { recursive: true });
    const envCfgFile = path.join(dir, 'env-config.json');
    const cliCfgFile = path.join(dir, 'cli-config.json');

    // Within the same layer, nested canonical key overrides legacy flat alias.
    atomicWriteJson(envCfgFile, {
      browserVisible: true,
      browser: { visible: false, app: 'edge' },
      desktopTarget: 'background', // legacy -> quiet
    });
    atomicWriteJson(cliCfgFile, {
      browserVisible: true,
      browser: { visible: false, app: 'chrome' },
      imageMode: 'file',
      concurrency: { maxBrowserSessions: 4 },
      policy: { approvalChannel: 'native' },
    });

    const loaded = loadStartup({
      argv: [
        '--config', cliCfgFile,
        '--protocol=modern',
        '--schema-compat=relaxed',
        '--approval-channel=elicitation',
        '--policy-mode=guarded',
      ],
      env: {
        WCU_DATA_DIR: dir,
        WCU_CONFIG_FILE: envCfgFile, // overridden by --config
        WCU_SETTINGS_JSON: JSON.stringify({
          browserApp: 'firefox',
          browser: { app: 'edge' }, // nested beats flat in same layer
          progressOverlayWidth: 520,
        }),
        WCU_BROWSER_APP: 'chrome', // dedicated env beats WCU_SETTINGS_JSON
        WCU_MAX_BROWSER_SESSIONS: '12',
        WCU_MAX_TABS_PER_SESSION: '6',
        WCU_MAX_TOTAL_TABS: '24',
        WCU_MAX_BROWSER_PROCESSES: '2',
        WCU_MAX_INFLIGHT_BROWSER: '8',
        WCU_MAX_CONCURRENT_SCREENSHOTS: '2',
        WCU_BROWSER_SESSION_IDLE_MS: '120000',
        WCU_NAMED_BROWSER_VISIBILITY: 'inherit',
        WCU_CONCURRENT_SIGNIN_POLICY: 'ephemeral_context',
        WCU_DESKTOP_CONTENTION: 'fail_fast',
        WCU_DESKTOP_QUEUE_TIMEOUT_MS: '5000',
        WCU_DESKTOP_MAX_WAITERS: '4',
        WCU_ARM_ESC_FOR_BROWSER: '1',
        WCU_BROKER_MODE: 'off',
        WCU_BROWSER_SESSION: 'worker.alpha-1',
        WCU_ADAPTER_NOTICES: JSON.stringify(['adapter notice']),
      },
      managedPolicy: {
        imageMode: 'inline',
        policy: {
          mode: 'standard',
          lockedSettings: ['imageMode', 'policy.mode'],
        },
      },
    });

    assert.equal(loaded.source.kind, 'cli');
    assert.equal(loaded.source.path, cliCfgFile);
    assert.equal(loaded.config.browser.visible, false, 'nested overrides flat alias in config file');
    assert.equal(loaded.config.browser.app, 'chrome', 'dedicated WCU_BROWSER_APP overrides WCU_SETTINGS_JSON');
    assert.equal(loaded.config.overlay.progressWidth, 520, 'WCU_SETTINGS_JSON applied');
    assert.equal(loaded.config.policy.approvalChannel, 'elicitation', 'CLI flag overrides config file');
    assert.equal(loaded.protocol.mode, 'modern');
    assert.equal(loaded.protocol.schemaCompat, 'relaxed');

    // All 6 concurrency env overrides verified
    assert.equal(loaded.config.concurrency.defaultBrowserSession, 'worker.alpha-1');
    assert.equal(loaded.config.concurrency.maxBrowserSessions, 12);
    assert.equal(loaded.config.concurrency.maxTabsPerSession, undefined);
    assert.equal(loaded.config.concurrency.maxTotalTabs, undefined);
    assert.equal(loaded.config.concurrency.maxBrowserProcesses, undefined);
    assert.equal(loaded.config.concurrency.maxInFlightBrowserCalls, undefined);
    assert.equal(loaded.config.concurrency.maxConcurrentScreenshots, undefined);
    assert.equal(loaded.config.concurrency.browserSessionIdleMs, undefined);
    assert.equal(loaded.config.concurrency.namedBrowserVisibility, 'inherit');
    assert.equal(loaded.config.concurrency.signInPolicy, 'ephemeral_context');
    assert.equal(loaded.config.concurrency.desktopContentionMode, 'fail_fast');
    assert.equal(loaded.config.concurrency.desktopQueueTimeoutMs, undefined);
    assert.equal(loaded.config.concurrency.desktopMaxWaiters, undefined);
    assert.equal(loaded.config.failsafe.armEscForBrowser, true);
    assert.equal(loaded.config.concurrency.brokerMode, undefined);

    // Managed locks enforced over both config file and CLI flags
    assert.equal(loaded.config.imageMode, 'inline', 'locked imageMode enforced');
    assert.equal(loaded.config.policy.mode, 'standard', 'locked policy.mode enforced over --policy-mode=guarded');
    assert.ok(loaded.configNotices.includes('adapter notice'));
    assert.ok(loaded.configNotices.some(n => n.includes('Enforced locked setting imageMode')));
    assert.ok(loaded.configNotices.some(n => n.includes('Enforced locked setting policy.mode')));

    // Stdio env projection includes concurrency env vars and WCU_DATA_DIR
    const projected = loaded.toStdioEnv();
    assert.equal(projected.WCU_DATA_DIR, dir);
    assert.equal(projected.WCU_MAX_BROWSER_SESSIONS, '12');
    assert.equal(projected.WCU_ARM_ESC_FOR_BROWSER, '1');
    assert.equal(projected.WCU_BROKER_MODE, undefined);
  });

  // 4. Stale setting repair + configNotices + CRUD (get/set/reset/validate/redact)
  await check('stale-repair-and-crud-locked-writes', ['C-182', 'CFG-008', 'CFG-021', 'CFG-040'], () => {
    const dir = path.join(scratch, 'crud');
    const cfgFile = path.join(dir, 'config.json');
    atomicWriteJson(cfgFile, {
      desktopTarget: 'current',
      browserApp: 'retired-browser',
      enabledTools: ['health', 'removed_tool'],
      browserSignInSites: ['github.com', 'http://insecure.example'],
      policy: { lockedSettings: ['browser.signIn'] },
    });

    const loaded = loadStartup({ argv: ['--config', cfgFile], env: { WCU_DATA_DIR: dir } });
    assert.equal(loaded.config.desktopTarget, 'quiet');
    assert.equal(loaded.config.browser.app, 'default');
    assert.deepEqual(loaded.config.tools.enabledTools, ['health']);
    assert.deepEqual(loaded.config.browser.signInSites, ['github.com']);
    assert.ok(loaded.configNotices.some(n => n.includes('Repaired stale config values')));

    // Set/get/reset and locked write rejection
    const cleanFile = path.join(dir, 'clean.json');
    setConfigValue(cleanFile, 'browser.app', 'edge');
    const persisted = () => JSON.parse(readFileSync(cleanFile, 'utf8'));
    assert.deepEqual(persisted(), { browser: { app: 'edge' } });
    setConfigValue(cleanFile, 'learning.mode', 'auto');
    assert.deepEqual(persisted(), { browser: { app: 'edge' }, learning: { mode: 'auto' } });
    resetConfig(cleanFile, 'learning.mode');
    assert.deepEqual(persisted(), { browser: { app: 'edge' } });
    resetConfig(cleanFile);
    assert.deepEqual(persisted(), {});
    setConfigValue(cleanFile, 'browserApp', 'edge');
    assert.equal(getConfigValue(cleanFile, 'browserApp', { env: { WCU_DATA_DIR: dir } }).value, 'edge');
    setConfigValue(cleanFile, 'policy.lockedSettings', '["browser.app"]');
    assert.throws(() => setConfigValue(cleanFile, 'browser.app', 'chrome'), /WCU_CONFIG_LOCKED/);
    assert.equal(validateConfigObject({ imageMode: 'file' }).valid, true);
    assert.equal(validateConfigObject({ imageMode: 'invalid' }).valid, false);
    resetConfig(cleanFile);
    assert.deepEqual(persisted(), { browser: { app: 'edge' }, policy: { lockedSettings: ['browser.app'] } });
    assert.equal(getConfigValue(cleanFile, 'browser.app', { env: { WCU_DATA_DIR: dir } }).value, 'edge');
    assert.throws(() => setConfigValue(cleanFile, 'policy.lockedSettings', '[]'), /WCU_CONFIG_LOCKED/);

    // Redaction summary never leaks tokens/secrets
    const summary = redactedConfigSummary({
      browser: { cdpUrl: 'https://user:supersecrettoken12345@example.com/cdp?token=abc123' },
      apiKey: 'sk-live-secret',
    });
    assert.equal(summary.apiKey, '[redacted]');
    assert.ok(!JSON.stringify(summary).includes('abc123'));
  });

  // 5. Data migration: success, conflicts skipped, source preserved, ephemeral excluded,
  //    active profile refused, retryable after injected partial failure.
  await check('legacy-migration-conflicts-active-profile-retry', ['C-183', 'ENV-001'], () => {
    const legacyRoot = path.join(scratch, 'previous-data');
    mkdirSync(path.join(legacyRoot, 'test-cases'), { recursive: true });
    mkdirSync(path.join(legacyRoot, 'experience', 'apps'), { recursive: true });
    mkdirSync(path.join(legacyRoot, 'agent-browser', 'kept-edge'), { recursive: true });

    writeFileSync(path.join(legacyRoot, 'settings.json'), JSON.stringify({
      desktopTarget: 'background',
      browserApp: 'edge',
      browserSignIn: true,
      browserSignInMode: 'allowlist',
      browserSignInSites: ['github.com'],
      showChatControls: true, // retired preference
      indicatorText: 'Computer Use MCP is using your computer',
    }), 'utf8');
    writeFileSync(path.join(legacyRoot, 'test-cases', 'login.md'), '# workflow\n', 'utf8');
    writeFileSync(path.join(legacyRoot, 'experience', 'apps', 'notepad.json'), '{"notes":[]}\n', 'utf8');
    writeFileSync(path.join(legacyRoot, 'learned-index.json'), '{"version":1}\n', 'utf8');
    writeFileSync(path.join(legacyRoot, 'overlay-layout.json'), '{"x":10,"y":20}\n', 'utf8');
    writeFileSync(path.join(legacyRoot, 'agent-browser', 'kept-edge', 'Preferences'), '{"ok":true}\n', 'utf8');
    // Ephemeral artifacts that MUST NOT be migrated
    writeFileSync(path.join(legacyRoot, 'approval-ledger.json'), '{"grants":[]}\n', 'utf8');
    writeFileSync(path.join(legacyRoot, 'calls.jsonl'), '{}\n', 'utf8');
    writeFileSync(path.join(legacyRoot, 'secret'), 'top-secret\n', 'utf8');

    const targetDir = path.join(scratch, 'standalone-target');
    const env = { WCU_DATA_DIR: targetDir, USERPROFILE: scratch, LOCALAPPDATA: path.join(scratch, 'local') };
    assert.deepEqual(detectLegacyDataRoots(env), []);
    for (const from of [null, path.join(legacyRoot, 'missing'), path.join(legacyRoot, 'settings.json')]) {
      assert.throws(() => migrateLegacyData({ env, from }), { code: 'WCU_MIGRATE_SOURCE_NOT_FOUND' });
    }
    assert.equal(existsSync(targetDir), false);
    // A command-line source takes precedence over a migration environment setting.
    const preview = migrateLegacyData({ env: { ...env, WCU_LEGACY_DATA_DIR: scratch }, from: legacyRoot, dryRun: true });
    assert.ok(preview.migrated.includes('config.json'));
    assert.equal(existsSync(targetDir), false);

    const profile = path.join(legacyRoot, 'agent-browser', 'kept-edge');
    const assertActive = () => assert.throws(() => migrateLegacyData({ from: legacyRoot, to: targetDir }),
      { code: 'WCU_MIGRATE_PROFILE_ACTIVE' });
    for (const [name, contents] of [
      ['lockfile', 'locked'],
      ['wcu-server-pid', String(process.pid)],
      ['wcu-host-meta.json', JSON.stringify({ chromePid: process.pid })],
      ['wcu-profile-lease.json', JSON.stringify({ holders: [{ pid: process.pid }] })],
      ['wcu-bidi-owner.json', JSON.stringify({ pid: process.pid })],
      ['wcu-bidi-owner.json', '{'],
      ['older-bidi-owner.json', '{}'],
      ['older-bidi-owner', String(process.pid)],
      ['older-client-' + process.pid, 'test-lease'],
    ]) {
      const file = path.join(profile, name);
      writeFileSync(file, contents, 'utf8');
      assertActive();
      rmSync(file);
    }
    for (const dir of [profile + '.wcu-lock', path.join(profile, 'wcu-bidi-owner')]) {
      mkdirSync(dir);
      assertActive();
      writeFileSync(path.join(dir, 'owner-' + process.pid + '-0123456789abcdef'), '');
      assertActive();
      rmSync(dir, { recursive: true });
    }
    assert.equal(existsSync(targetDir), false, 'no writes before the active-profile check');
    const destination = path.join(targetDir, 'agent-browser', 'kept-edge');
    mkdirSync(destination, { recursive: true });
    const targetLease = path.join(destination, 'wcu-client-' + process.pid);
    writeFileSync(targetLease, 'test-lease');
    assertActive();
    rmSync(targetLease);
    const otherProfile = path.join(targetDir, 'agent-browser', 'kept-chrome');
    mkdirSync(otherProfile);
    writeFileSync(path.join(otherProfile, 'wcu-client-' + process.pid), 'unrelated active profile');

    // Stale lease and port information must never get copied to another directory.
    writeFileSync(path.join(profile, 'wcu-client-0'), 'old-lease');
    writeFileSync(path.join(profile, 'DevToolsActivePort'), 'old-port');
    writeFileSync(path.join(profile, 'previous-site-profile.json'), '{"site":"example.com"}');

    // Pre-existing conflict file in target is preserved and reported
    mkdirSync(path.join(targetDir, 'test-cases'), { recursive: true });
    writeFileSync(path.join(targetDir, 'test-cases', 'login.md'), '# newer-standalone\n', 'utf8');

    // Injected mid-migration failure followed by clean retry
    let failCount = 0;
    assert.throws(() => {
      migrateLegacyData({
        from: legacyRoot,
        to: targetDir,
        copyHook: (_src, dst) => {
          if (dst.endsWith('Preferences') && failCount++ === 0) {
            throw new Error('simulated disk error');
          }
        },
      });
    }, /simulated disk error/);

    // Prefer current site metadata if the source holds both file versions.
    const currentMeta = path.join(profile, 'wcu-site-profile.json');
    writeFileSync(currentMeta, '{"site":"updated.example"}');
    const concurrentTarget = path.join(scratch, 'concurrent-migration');
    const race = migrateLegacyData({ from: legacyRoot, to: concurrentTarget,
      copyHook(_source, destination) {
        if (!destination.endsWith('config.json') && !destination.endsWith('Preferences')) return;
        mkdirSync(path.dirname(destination), { recursive: true });
        writeFileSync(destination, '{"concurrent":true}');
      } });
    assert.ok(race.conflicts.some(conflict => conflict.item.endsWith('previous-site-profile.json')));
    const importedMeta = path.join(concurrentTarget, 'agent-browser', 'kept-edge', 'wcu-site-profile.json');
    assert.equal(readFileSync(importedMeta, 'utf8'), '{"site":"updated.example"}');
    rmSync(currentMeta);
    assert.ok(race.conflicts.some(conflict => conflict.item === 'config.json'));
    assert.ok(race.conflicts.some(conflict => conflict.item.endsWith('Preferences')));
    assert.equal(readFileSync(path.join(concurrentTarget, 'config.json'), 'utf8'), '{"concurrent":true}');
    assert.equal(readFileSync(path.join(concurrentTarget, 'agent-browser', 'kept-edge', 'Preferences'), 'utf8'), '{"concurrent":true}');

    // Retry completes remaining items without corrupting already-migrated items
    const report = migrateLegacyData({ from: legacyRoot, to: targetDir });
    assert.equal(report.ok, true);
    assert.equal(report.sourcePreserved, true);
    assert.ok(existsSync(path.join(legacyRoot, 'settings.json')), 'source preserved untouched');
    assert.equal(readFileSync(path.join(targetDir, 'test-cases', 'login.md'), 'utf8'), '# newer-standalone\n', 'existing target file never overwritten');
    assert.ok(report.conflicts.some(c => c.item.includes('login.md')));
    assert.ok(report.conflicts.some(c => c.item === 'config.json'), 'already-migrated config.json skipped cleanly on retry');
    assert.ok(existsSync(path.join(targetDir, 'agent-browser', 'kept-edge', 'Preferences')), 'retry copied remaining file');
    assert.equal(existsSync(path.join(targetDir, 'approval-ledger.json')), false, 'ephemeral ledger excluded');
    assert.equal(existsSync(path.join(targetDir, 'calls.jsonl')), false, 'ephemeral calls excluded');
    assert.equal(existsSync(path.join(targetDir, 'secret')), false, 'ephemeral secret excluded');
    assert.equal(existsSync(path.join(destination, 'wcu-client-0')), false);
    assert.equal(existsSync(path.join(destination, 'DevToolsActivePort')), false);
    assert.equal(existsSync(path.join(destination, 'previous-site-profile.json')), false);
    assert.equal(readFileSync(path.join(destination, 'wcu-site-profile.json'), 'utf8'), '{"site":"example.com"}');

    const migratedConfig = JSON.parse(readFileSync(path.join(targetDir, 'config.json'), 'utf8'));
    assert.equal(migratedConfig.desktopTarget, 'quiet');
    assert.equal(migratedConfig.browser.app, 'edge');
    assert.equal(migratedConfig.browser.signIn, true);
    assert.deepEqual(migratedConfig.browser.signInSites, ['github.com']);
    assert.equal(migratedConfig.indicator.text, undefined);
  });

  // 6. Hot reload: 700ms debounce, zero-debounce tightening gate + failure recovery,
  //    zero-debounce desktop switching gate + failure recovery.
  await check('hot-reload-debounce-tightening-and-recovery', ['C-184', 'CFG-018', 'CFG-021'], async () => {
    const dir = path.join(scratch, 'reload');
    const cfgFile = path.join(dir, 'config.json');
    const initial = {
      desktopTarget: 'quiet',
      browser: { signIn: true, signInMode: 'all', signInSites: [] },
    };
    atomicWriteJson(cfgFile, initial);

    let releaseApply;
    let shouldFailNext = false;
    const applied = [];

    const watcher = createConfigWatcher({
      configFile: cfgFile,
      initialConfig: initial,
      debounceMs: 80,
      watchFile: false,
      onApply: async (next, meta) => {
        if (releaseApply) {
          await new Promise(resolve => {
            const done = releaseApply;
            releaseApply = null;
            done(resolve);
          });
        }
        if (shouldFailNext) {
          shouldFailNext = false;
          throw new Error('simulated bridge reload error');
        }
        applied.push({ next, meta });
      },
    });

    try {
      // Ordinary change is debounced (not immediate)
      const ordinary = watcher.submitCandidate({ ...initial, overlay: { progressWidth: 500 } });
      assert.equal(ordinary.immediate, false);
      assert.equal(watcher.getState().gates.browserSignInApplying, false);
      await ordinary.promise;
      assert.equal(watcher.getState().committed.overlay.progressWidth, 500);

      // Sign-in tightening sets WCU_BROWSER_SIGNIN_APPLYING synchronously (zero debounce)
      let unblock;
      releaseApply = resolve => { unblock = resolve; };
      const tightened = watcher.submitCandidate({
        ...initial,
        browser: { signIn: true, signInMode: 'allowlist', signInSites: ['github.com'] },
      });
      assert.equal(tightened.immediate, true);
      assert.equal(tightened.tightening, true);
      assert.equal(watcher.getState().gates.browserSignInApplying, true);
      assert.throws(() => watcher.assertAllowed('browser'), /WCU_BROWSER_SIGNIN_APPLYING/);

      // Inject failure on tightening commit -> gate clears cleanly and committed state stays intact,
      // then a subsequent retry succeeds.
      shouldFailNext = true;
      unblock();
      await tightened.promise;
      assert.equal(watcher.getState().gates.browserSignInApplying, false, 'gate must clear after failed tightening apply');
      assert.equal(watcher.getState().committed.browser.signInMode, 'all', 'failed apply preserves committed config');
      assert.match(watcher.getState().lastError, /simulated bridge reload error/);

      // Retry tightening succeeds and clears gate after commit
      const retryTighten = watcher.submitCandidate({
        ...initial,
        browser: { signIn: true, signInMode: 'allowlist', signInSites: ['github.com'] },
      });
      assert.equal(retryTighten.immediate, true);
      await retryTighten.promise;
      assert.equal(watcher.getState().gates.browserSignInApplying, false);
      assert.equal(watcher.getState().committed.browser.signInMode, 'allowlist');
      assert.equal(watcher.getState().lastError, null);

      // Desktop switch sets WCU_DESKTOP_SWITCHING immediately and recovers on failure
      let unblockSwitch;
      releaseApply = resolve => { unblockSwitch = resolve; };
      const switched = watcher.submitCandidate({
        ...watcher.getState().committed,
        desktopTarget: 'fast',
      });
      assert.equal(switched.immediate, true);
      assert.equal(switched.desktopSwitch, true);
      assert.equal(watcher.getState().gates.desktopSwitching, true);
      assert.throws(() => watcher.assertAllowed('desktop'), /WCU_DESKTOP_SWITCHING/);
      unblockSwitch();
      await switched.promise;
      assert.equal(watcher.getState().gates.desktopSwitching, false);
      assert.equal(watcher.getState().committed.desktopTarget, 'fast');

      // A's completion cannot settle B's still-debounced acknowledgement.
      let finishA;
      releaseApply = resolve => { finishA = resolve; };
      const changingDesktop = watcher.submitCandidate(initial);
      const followingChange = watcher.submitCandidate({ desktopTarget: 'fast', overlay: { progressWidth: 510 } });
      finishA();
      await changingDesktop.promise;
      assert.equal((await followingChange.promise).config.overlay.progressWidth, 510);
      rmSync(cfgFile);
      assert.equal((await watcher.reloadFromDisk().promise).ok, true);
    } finally {
      watcher.close();
    }
  });

  await check('stdio-reloads-browser-from-disabled-and-acknowledges-applied-directory', ['C-182', 'C-184', 'CFG-001'], async () => {
    const root = path.join(scratch, 'stdio-reload');
    const configFile = path.join(root, 'config.json');
    atomicWriteJson(configFile, { computerUseEnabled: false, browser: { enabled: false } });
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^WCU_/.test(name)));
    Object.assign(env, { NODE_ENV: 'test', WCU_DATA_DIR: root, WCU_TEST_LEGACY_BACKEND: '1',
      WCU_TEST_NO_TAKEOVER: '1', WCU_BROWSER_HEADLESS: '1' });
    const { controlRoot } = resolveDataPaths(env);
    const client = new McpTestClient(process.execPath, ['mcp/server.mjs', '--config', configFile], { env });
    try {
      await client.init();
      assert.deepEqual((await client.request('tools/list')).tools.map(tool => tool.name), ['tools']);
      let instanceId;
      for (const until = Date.now() + 5000; !instanceId && Date.now() < until;) {
        [{ instanceId } = {}] = await listControlInstances({ controlRoot, env });
        if (!instanceId) await delay(50);
      }
      assert.ok(instanceId, client.stderr);
      atomicWriteJson(configFile, { computerUseEnabled: false, browser: { enabled: true } });
      const reload = await sendControlCommand({ controlRoot, instanceId, env, action: 'config.reload' });
      assert.equal(reload.result.config.browser.enabled, true);
      const tools = (await client.request('tools/list')).tools;
      assert.ok(tools.find(tool => tool.name === 'snapshot')?.inputSchema.properties.browserTab);
      assert.ok(!tools.some(tool => tool.name === 'launch_app'));
    } finally {
      await client.closeAsync();
    }
  });

  // 7. WSL2 path conversion, backendEnv /w + /p stripping, non-path untouched, native-cache on Windows NTFS
  await check('wsl2-path-interop-and-backend-env', ['C-182', 'ENV-001', 'ENV-070'], () => {
    const projection = projectConfigToEnv(DEFAULT_CONFIG, { platform: 'linux',
      paths: { dataDir: '/mnt/c/wcu' }, env: { WSL_DISTRO_NAME: 'Ubuntu', WSLENV: 'WCU_DATA_DIR/p:OTHER' } });
    assert.equal(projection.WCU_DATA_DIR, 'C:\\wcu');
    assert.equal(projection.WSLENV, 'WCU_DATA_DIR/w:OTHER');
    assert.equal(projection.WCU_ALLOWED_LAUNCH_PROGRAMS, '');
    const mockWslPath = (flag, value) => {
      if (flag === '-w' && value.startsWith('/home/')) return `\\\\wsl.localhost\\Ubuntu${value.replace(/\//g, '\\')}`;
      return value;
    };
    assert.equal(windowsPath('/mnt/c/Users/Alice/测试 目录/file.txt', { wsl: true }), 'C:\\Users\\Alice\\测试 目录\\file.txt');
    assert.equal(windowsPath('/home/alice/工作/cfg.json', { wsl: true, wslpathRunner: mockWslPath }), '\\\\wsl.localhost\\Ubuntu\\home\\alice\\工作\\cfg.json');
    assert.equal(linuxPath('C:\\Users\\Alice\\测试 目录\\file.txt'), '/mnt/c/Users/Alice/测试 目录/file.txt');
    assert.equal(linuxPath('\\\\wsl.localhost\\Ubuntu\\home\\alice\\work'), '/home/alice/work');

    const wslInput = {
      WCU_DATA_DIR: '/mnt/c/Users/Alice/AppData/Local/computer-use-mcp',
      WCU_CONFIG_FILE: '/home/alice/config.json',
      WCU_APPROVAL_SECRET: 'keep-raw-secret-1234',
      WCU_BROWSER_EXTENSION_PIPE: '\\\\.\\pipe\\wcu-ext-1',
      WCU_LOCALE: 'zh-CN',
      WSLENV: 'WCU_DATA_DIR/p:WCU_CONFIG_FILE/p:OTHER_VAR/u',
    };
    const converted = backendEnv(wslInput, [], { wsl: true, wslpathRunner: mockWslPath });
    assert.equal(converted.WCU_DATA_DIR, 'C:\\Users\\Alice\\AppData\\Local\\computer-use-mcp');
    assert.equal(converted.WCU_CONFIG_FILE, '\\\\wsl.localhost\\Ubuntu\\home\\alice\\config.json');
    assert.equal(converted.WCU_APPROVAL_SECRET, 'keep-raw-secret-1234', 'secrets never converted');
    assert.equal(converted.WCU_BROWSER_EXTENSION_PIPE, '\\\\.\\pipe\\wcu-ext-1', 'IPC pipe names never converted');
    assert.equal(converted.WCU_LOCALE, 'zh-CN');
    assert.ok(converted.WSLENV.includes('WCU_DATA_DIR/w'), 'WCU_DATA_DIR uses /w');
    assert.ok(!converted.WSLENV.includes('WCU_DATA_DIR/p'), 'stale /p stripped');
    assert.ok(converted.WSLENV.includes('WCU_CONFIG_FILE/w'), 'WCU_CONFIG_FILE uses /w');
    assert.ok(converted.WSLENV.includes('OTHER_VAR/u'), 'unrelated WSLENV preserved');

    // Native Windows leaves env untouched
    const native = backendEnv({ WCU_DATA_DIR: 'C:\\data', WSLENV: 'FOO/p' }, [], { wsl: false });
    assert.equal(native.WCU_DATA_DIR, 'C:\\data');
    assert.equal(native.WSLENV, 'FOO/p');

    // Native cache stays on Windows NTFS even when invoked in WSL
    const wslCache = nativeCachePath(
      { WCU_WIN_LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local', HOME: '/home/alice', WSL_DISTRO_NAME: 'Ubuntu' },
      { platform: 'linux', asWindows: true },
    );
    assert.equal(wslCache, 'C:\\Users\\Alice\\AppData\\Local\\computer-use-mcp\\native-cache');
    assert.equal(
      defaultDataPath({ HOME: '/home/alice' }, { platform: 'linux' }),
      '/home/alice/.local/share/computer-use-mcp',
    );
    const wslPaths = resolveDataPaths(
      { HOME: '/home/alice', WCU_WIN_LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local', WSL_DISTRO_NAME: 'Ubuntu' },
      { platform: 'linux', resolveReal: false, wsl: true },
    );
    assert.equal(wslPaths.controlRoot, '/mnt/c/Users/Alice/AppData/Local/computer-use-mcp/control');

    // stdioLaunchConfig supports nested config + concurrency env + protocol flags
    const launch = stdioLaunchConfig(
      { imageMode: 'file', concurrency: { maxBrowserSessions: 6 }, policy: { allowLaunchArguments: true } },
      { dataDir: '/mnt/c/data', protocol: 'modern', schemaCompat: 'relaxed', wsl: true },
    );
    assert.ok(launch.args.includes('--protocol=modern'));
    assert.ok(launch.args.includes('--schema-compat=relaxed'));
    assert.equal(launch.env.WCU_DATA_DIR, 'C:\\data');
    assert.equal(launch.env.WCU_MAX_BROWSER_SESSIONS, '6');
    assert.equal(launch.env.WCU_ALLOW_LAUNCH_ARGUMENTS, '1');
  });

  const report = {
    suite: 'm1-config',
    passed: true,
    version: pkg.version,
    env: { platform: process.platform, node: process.version },
    durationMs: Date.now() - startedAt,
    checks,
  };
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  const report = {
    suite: 'm1-config',
    passed: false,
    version: pkg.version,
    env: { platform: process.platform, node: process.version },
    durationMs: Date.now() - startedAt,
    error: error instanceof Error ? error.stack || error.message : String(error),
    checks,
  };
  console.error(JSON.stringify(report, null, 2));
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
