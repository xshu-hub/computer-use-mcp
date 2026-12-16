// Standalone CLI command module for `doctor` diagnostics & bounded redacted
// multi-instance `diagnostics.recent` aggregation (M2 D2, contracts-m2 §1/§5).
// Supports:
//   cu-mcp doctor [--instance <id>] [--vision] [--export <path>]
import { redactedConfigSummary } from '../config.mjs';
import {
  browserVersions,
  exportDiagnostics,
  makeRedactor,
  pluginLogLines,
  redactRecentDiagnostics,
  standaloneLogDirs,
  systemFacts,
} from '../diagnostics.mjs';
import { invokeManagement } from '../management-ui.mjs';

function cliError(code, message, status = 400) {
  return Object.assign(new Error(`${code}: ${message}`), { code, status });
}

function isOfflineTestEnv(env) {
  return env?.WCU_RUN_LIVE_DESKTOP === '0'
    || process.env.WCU_RUN_LIVE_DESKTOP === '0'
    || env?.NODE_ENV === 'test'
    || process.env.NODE_ENV === 'test'
    || env?.WCU_OFFLINE_FACTS === '1';
}

export async function run({
  managementService,
  startup,
  paths,
  flags = {},
  env = process.env,
  signal,
} = {}) {
  if (flags.instance === true) {
    throw cliError('INVALID_ARGUMENTS', '--instance requires an instance ID.');
  }
  if (flags.export === true) {
    throw cliError('INVALID_ARGUMENTS', '--export requires a target file path.');
  }
  const instanceId = typeof flags.instance === 'string' && flags.instance.trim()
    ? flags.instance.trim()
    : null;
  const exportPath = typeof flags.export === 'string' && flags.export.trim()
    ? flags.export.trim()
    : null;
  const includeVision = Boolean(flags.vision);

  const redact = makeRedactor({ secrets: [env.WCU_APPROVAL_SECRET].filter(Boolean) });
  const invoke = (command, payload = {}) => invokeManagement(managementService, {
    command,
    payload,
    source: 'cli',
    signal,
    startup,
    env,
  });

  const resolvedPaths = paths ?? startup?.paths ?? managementService?.paths;
  const version = managementService?.version ?? '0.1.0';
  const configSummary = startup?.config ? redactedConfigSummary(startup.config) : (await invoke('config.show', {})).config;
  const configNotices = (Array.isArray(startup?.configNotices) ? startup.configNotices : []).map(notice => redact(notice));

  const [rawRecent, extState, visionState, broker] = await Promise.all([
    invoke('diagnostics.recent', instanceId ? { instanceId } : {}),
    invoke('browser.extension', { action: 'status' }).catch(error => ({
      ok: false,
      error: redact(error?.message ?? String(error)),
    })),
    includeVision
      ? import('../vision-check.mjs')
        .then(m => m.checkVisionEnvironment({ settings: startup?.settings ?? {}, env }))
        .catch(error => ({ ok: false, error: redact(error?.message ?? String(error)) }))
      : Promise.resolve(null),
    import('../broker-client.mjs').then(m => m.inspectBrokerVersion(resolvedPaths, env)),
  ]);

  // Second-pass redaction + deterministic sorting + strict bounds (<=30 calls, <=200 logs)
  // before either stdout JSON or --export output.
  const recent = redactRecentDiagnostics(rawRecent, { redact });
  const browsers = browserVersions(env);
  const selfTest = { ok: true, skipped: true, reason: 'pass --self-test for a live backend self-test' };
  const resolvedConfigPath = startup?.source?.path ?? startup?.source?.defaultPath ?? managementService?.configFile ?? '';

  const report = {
    ok: true,
    version,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    paths: {
      dataRoot: resolvedPaths?.dataRoot ?? '',
      configFile: resolvedConfigPath,
    },
    workMode: startup?.workMode ?? 'quiet',
    configNotices,
    configSummary,
    browsers,
    extension: extState,
    broker,
    ...(visionState ? { vision: visionState } : {}),
    selfTest,
    ...(instanceId ? { instanceId } : {}),
    recent,
  };

  if (exportPath) {
    const offline = isOfflineTestEnv(env);
    const system = offline ? { platform: process.platform } : await systemFacts().catch(() => ({}));
    const combinedLogs = recent.logs.length
      ? recent.logs
      : pluginLogLines(standaloneLogDirs(env));

    const exported = await exportDiagnostics({
      standalone: true,
      version,
      settings: startup?.settings ?? {},
      configSummary,
      extension: extState,
      vision: visionState ?? undefined,
      calls: recent.calls,
      recentFailures: recent.failures,
      host: 'computer-use-mcp',
      hostLocale: env.WCU_LOCALE || 'en',
      env,
      exportPath,
      selfTest,
      facts: {
        system,
        browsers,
        logs: combinedLogs,
      },
      saveAs: null,
    });
    return { ...report, exported };
  }

  return report;
}
