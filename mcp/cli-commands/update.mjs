// Standalone CLI command module for the Managed Updater (M3 D2, contracts-m2 §1/§3,
// C-189 / CFG-049 / CFG-050).
// Supports:
//   computer-use-mcp update --status [--install-dir <dir>] [--offline]
//   computer-use-mcp update --check [--install-dir <dir>] [--registry <url> | --registries <u1,u2>] [--offline] [--scheduled]
//   computer-use-mcp update --stage [--install-dir <dir>] [--target-version <ver>] [--registry <url> | --registries <u1,u2>]
//   computer-use-mcp update --apply [--install-dir <dir>] [--from-staged] [--target-version <ver>] [--registry <url> | --registries <u1,u2>]
//   computer-use-mcp update --rollback [--install-dir <dir>]
//   computer-use-mcp update --auto [--install-dir <dir>] [--offline]
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokeManagement } from '../management-ui.mjs';
import {
  applyStandaloneUpdate,
  checkStandaloneUpdate,
  DEFAULT_PACKAGE_NAME,
  evaluateAutoUpdatePolicy,
  getUpdateStatus,
  rollbackStandaloneUpdate,
  scheduleAutoUpdateIfAllowed,
  stageStandaloneUpdate,
  validSemver,
} from '../npm-update.mjs';

const PKG_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

function cliError(code, message, status = 400) {
  return Object.assign(new Error(`${code}: ${message}`), { code, status });
}

function readVersionFromDir(dir) {
  try {
    const manifestPath = path.join(dir, 'package.json');
    if (!existsSync(manifestPath)) return null;
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return validSemver(parsed?.version);
  } catch {
    return null;
  }
}

function parseRegistries(flags, explicitRegistries) {
  if (Array.isArray(explicitRegistries) && explicitRegistries.length > 0) {
    return explicitRegistries;
  }
  if (typeof flags.registries === 'string' && flags.registries.trim()) {
    return flags.registries.split(',').map(s => s.trim()).filter(Boolean);
  }
  if (typeof flags.registry === 'string' && flags.registry.trim()) {
    return [flags.registry.trim()];
  }
  return undefined;
}

function resolveMode(flags, positionals) {
  const sub = typeof positionals[1] === 'string' ? positionals[1].trim().toLowerCase() : '';
  const hasStatus = Boolean(flags.status) || sub === 'status';
  const hasCheck = Boolean(flags.check) || sub === 'check';
  const hasStage = Boolean(flags.stage) || sub === 'stage';
  const hasApply = Boolean(flags.apply) || sub === 'apply';
  const hasRollback = Boolean(flags.rollback) || sub === 'rollback';
  const hasAuto = Boolean(flags.auto) || sub === 'auto';

  const selected = [];
  if (hasStatus) selected.push('status');
  if (hasCheck) selected.push('check');
  if (hasStage) selected.push('stage');
  if (hasApply) selected.push('apply');
  if (hasRollback) selected.push('rollback');
  if (hasAuto) selected.push('auto');

  if (selected.length > 1) {
    // Allow `--stage --apply` together as an explicit stage-then-apply flow.
    if (selected.length === 2 && hasStage && hasApply) {
      return 'stage-apply';
    }
    throw cliError('INVALID_ARGUMENTS', `Conflicting update modes: ${selected.join(', ')}. Choose one of --status, --check, --stage, --apply, --rollback, or --auto.`);
  }
  if (selected.length === 1) return selected[0];
  if (sub && !['status', 'check', 'stage', 'apply', 'rollback', 'auto'].includes(sub)) {
    throw cliError('UNKNOWN_COMMAND', `Unknown update subcommand: ${sub}`);
  }
  // Legacy bare `update`: check + apply.
  return 'apply';
}

function resolveTargetVersion(flags, explicitTargetVersion) {
  if (typeof explicitTargetVersion === 'string' && explicitTargetVersion.trim()) {
    return explicitTargetVersion.trim();
  }
  for (const candidate of [flags['target-version'], flags.target, flags.apply, flags.stage]) {
    if (typeof candidate === 'string' && validSemver(candidate)) {
      return candidate.trim();
    }
  }
  return undefined;
}

async function resolveEffectiveConfig({ startup, managementService, identity, env, signal }) {
  if (startup?.config) return startup.config;
  if (managementService && typeof managementService.invoke === 'function') {
    try {
      const shown = await invokeManagement(managementService, {
        command: 'config.show',
        payload: {},
        source: 'cli',
        signal,
        identity,
        startup,
        env,
      });
      if (shown?.config) return shown.config;
    } catch { /* fall back to default update semantics */ }
  }
  return { update: { check: true, auto: false } };
}

export async function run({
  startup,
  managementService,
  appFactory: _appFactory,
  hostPorts: _hostPorts,
  paths: _paths,
  flags = {},
  positionals = [],
  env = process.env,
  signal,
  identity = null,
  registries,
  fetchImpl,
  stageUpdate,
  verifyInstall,
  verifyLive,
  probe,
  installDir,
  version,
  targetVersion,
  offline,
  requireIntegrity,
  now = Date.now,
} = {}) {
  signal?.throwIfAborted?.();

  const mode = resolveMode(flags, positionals);
  const resolvedInstallDir = typeof flags['install-dir'] === 'string' && flags['install-dir'].trim()
    ? path.resolve(flags['install-dir'].trim())
    : (installDir ? path.resolve(installDir) : PKG_ROOT);
  const isOffline = Boolean(
    offline ||
    flags.offline === true ||
    flags.offline === '1' ||
    flags.offline === 'true' ||
    env?.WCU_UPDATE_OFFLINE === '1',
  );
  const effectiveRegistries = parseRegistries(flags, registries);
  const config = await resolveEffectiveConfig({ startup, managementService, identity, env, signal });
  const effectiveVersion = validSemver(version)
    ?? readVersionFromDir(resolvedInstallDir)
    ?? validSemver(managementService?.version)
    ?? readVersionFromDir(PKG_ROOT)
    ?? '0.1.0';
  const packageName = (typeof flags.package === 'string' && flags.package.trim())
    ? flags.package.trim()
    : DEFAULT_PACKAGE_NAME;
  const resolvedTarget = resolveTargetVersion(flags, targetVersion);
  const effectiveRequireIntegrity = requireIntegrity ?? (flags['allow-unsigned'] ? false : true);

  if (mode === 'status') {
    return getUpdateStatus({
      installDir: resolvedInstallDir,
      config,
      env,
      offline: isOffline,
      currentVersion: effectiveVersion,
    });
  }

  if (mode === 'auto') {
    return scheduleAutoUpdateIfAllowed({
      config,
      installDir: resolvedInstallDir,
      offline: isOffline,
      packageName,
      registries: effectiveRegistries,
      fetchImpl: fetchImpl ?? fetch,
      stageUpdate,
      verifyInstall,
      verifyLive,
      probe,
      requireIntegrity: effectiveRequireIntegrity,
      signal,
      env,
      now,
    });
  }

  const policy = evaluateAutoUpdatePolicy({
    config,
    installDir: resolvedInstallDir,
    offline: isOffline,
    env,
  });

  if (mode === 'check') {
    if (isOffline) {
      return {
        ok: true,
        action: 'check',
        skipped: true,
        offline: true,
        reason: 'offline',
        packageName,
        currentVersion: effectiveVersion,
        latestVersion: effectiveVersion,
        updateAvailable: false,
        managed: policy.managed,
        installKind: policy.installKind,
        policy: { check: policy.checkEnabled, auto: policy.autoEnabled, offline: true },
        notices: policy.notices,
      };
    }
    if (flags.scheduled && !policy.checkScheduled) {
      return {
        ok: true,
        action: 'check',
        skipped: true,
        reason: policy.checkReason,
        packageName,
        currentVersion: effectiveVersion,
        latestVersion: effectiveVersion,
        updateAvailable: false,
        managed: policy.managed,
        installKind: policy.installKind,
        policy: { check: policy.checkEnabled, auto: policy.autoEnabled, offline: false },
        notices: policy.notices,
      };
    }
    const useManagementCheck = Boolean(
      managementService &&
      typeof managementService.invoke === 'function' &&
      !flags['install-dir'] &&
      !installDir &&
      !version,
    );
    const check = useManagementCheck
      ? await invokeManagement(managementService, {
        command: 'update.check',
        payload: {
          packageName,
          ...(effectiveRegistries ? { registries: effectiveRegistries } : {}),
          ...(fetchImpl ? { fetchImpl } : {}),
        },
        source: 'cli',
        signal,
        identity,
        startup,
        env,
      })
      : await checkStandaloneUpdate({
        currentVersion: effectiveVersion,
        packageName,
        registries: effectiveRegistries,
        fetchImpl: fetchImpl ?? fetch,
        signal,
      });
    return {
      ...check,
      action: 'check',
      installDir: resolvedInstallDir,
      managed: policy.managed,
      installKind: policy.installKind,
      policy: { check: policy.checkEnabled, auto: policy.autoEnabled, offline: false },
      notices: policy.notices,
    };
  }

  if (mode === 'rollback') {
    const result = await rollbackStandaloneUpdate({
      installDir: resolvedInstallDir,
      probe,
      signal,
      now,
    });
    return {
      ...result,
      installDir: resolvedInstallDir,
      notices: policy.notices,
    };
  }

  if (mode === 'stage' || mode === 'stage-apply' || mode === 'apply') {
    if (policy.installKind === 'dev-checkout') {
      throw cliError('DEV_CHECKOUT_UNSUPPORTED', 'Development git checkouts are updated via git, not standalone self-update.', 400);
    }
    if (!policy.managed) {
      throw cliError('INVALID_INSTALL_DIR', `Installation directory is not managed (${policy.installReason ?? 'invalid'}).`, 400);
    }
  }

  if (mode === 'stage') {
    if (isOffline && typeof stageUpdate !== 'function') {
      throw cliError('UPDATE_OFFLINE', 'Cannot stage update while offline without a local stageUpdate handler.', 503);
    }
    let check = null;
    if (!resolvedTarget || typeof stageUpdate !== 'function') {
      check = await checkStandaloneUpdate({
        currentVersion: effectiveVersion,
        packageName,
        registries: effectiveRegistries,
        fetchImpl: fetchImpl ?? fetch,
        signal,
      });
      if (!resolvedTarget && !check.updateAvailable) {
        return {
          ok: true,
          action: 'stage',
          staged: false,
          reason: 'up_to_date',
          ...check,
          installDir: resolvedInstallDir,
          notices: policy.notices,
        };
      }
    }
    const staged = await stageStandaloneUpdate({
      installDir: resolvedInstallDir,
      packageName,
      targetVersion: resolvedTarget ?? check.latestVersion,
      currentVersion: effectiveVersion,
      manifest: check?.manifest ?? null,
      registries: effectiveRegistries,
      fetchImpl: fetchImpl ?? fetch,
      stageUpdate,
      verifyInstall,
      requireIntegrity: effectiveRequireIntegrity,
      signal,
      now,
    });
    return {
      ...staged,
      notices: policy.notices,
    };
  }

  if (mode === 'stage-apply') {
    if (isOffline && typeof stageUpdate !== 'function') {
      throw cliError('UPDATE_OFFLINE', 'Cannot stage and apply update while offline without a local stageUpdate handler.', 503);
    }
    let check = null;
    if (!resolvedTarget || typeof stageUpdate !== 'function') {
      check = await checkStandaloneUpdate({
        currentVersion: effectiveVersion,
        packageName,
        registries: effectiveRegistries,
        fetchImpl: fetchImpl ?? fetch,
        signal,
      });
      if (!resolvedTarget && !check.updateAvailable) {
        return {
          ok: true,
          action: 'apply',
          updated: false,
          ...check,
          installDir: resolvedInstallDir,
          notices: policy.notices,
        };
      }
    }
    await stageStandaloneUpdate({
      installDir: resolvedInstallDir,
      packageName,
      targetVersion: resolvedTarget ?? check.latestVersion,
      currentVersion: effectiveVersion,
      manifest: check?.manifest ?? null,
      registries: effectiveRegistries,
      fetchImpl: fetchImpl ?? fetch,
      stageUpdate,
      verifyInstall,
      requireIntegrity: effectiveRequireIntegrity,
      signal,
      now,
    });
    const applied = await applyStandaloneUpdate({
      installDir: resolvedInstallDir,
      packageName,
      targetVersion: resolvedTarget ?? check.latestVersion,
      currentVersion: effectiveVersion,
      fromStaged: true,
      verifyInstall,
      verifyLive,
      probe,
      keepBackup: true,
      signal,
      now,
    });
    return {
      ...applied,
      installDir: resolvedInstallDir,
      notices: policy.notices,
    };
  }

  // mode === 'apply'
  const status = getUpdateStatus({
    installDir: resolvedInstallDir,
    config,
    env,
    offline: isOffline,
    currentVersion: effectiveVersion,
  });
  const wantFromStaged = Boolean(
    flags['from-staged'] ||
    (isOffline && status.staged?.available) ||
    (status.staged?.available && resolvedTarget && status.staged.version === resolvedTarget && typeof stageUpdate !== 'function'),
  );
  if (wantFromStaged) {
    const applied = await applyStandaloneUpdate({
      installDir: resolvedInstallDir,
      packageName,
      targetVersion: resolvedTarget ?? status.staged?.version,
      currentVersion: effectiveVersion,
      fromStaged: true,
      verifyInstall,
      verifyLive,
      probe,
      keepBackup: true,
      signal,
      now,
    });
    return {
      ...applied,
      installDir: resolvedInstallDir,
      notices: policy.notices,
    };
  }

  if (isOffline && typeof stageUpdate !== 'function') {
    throw cliError('UPDATE_OFFLINE', 'Cannot apply update while offline (no verified staged build available).', 503);
  }

  let check = null;
  if (!resolvedTarget || typeof stageUpdate !== 'function') {
    check = await checkStandaloneUpdate({
      currentVersion: effectiveVersion,
      packageName,
      registries: effectiveRegistries,
      fetchImpl: fetchImpl ?? fetch,
      signal,
    });
    if (!resolvedTarget && !check.updateAvailable) {
      return {
        ok: true,
        action: 'apply',
        updated: false,
        ...check,
        installDir: resolvedInstallDir,
        notices: policy.notices,
      };
    }
  }

  const applied = await applyStandaloneUpdate({
    installDir: resolvedInstallDir,
    packageName,
    targetVersion: resolvedTarget ?? check.latestVersion,
    currentVersion: effectiveVersion,
    manifest: check?.manifest ?? null,
    registries: effectiveRegistries,
    fetchImpl: fetchImpl ?? fetch,
    stageUpdate,
    verifyInstall,
    verifyLive,
    probe,
    requireIntegrity: effectiveRequireIntegrity,
    keepBackup: true,
    signal,
    now,
  });
  return {
    ...applied,
    installDir: resolvedInstallDir,
    notices: policy.notices,
  };
}
