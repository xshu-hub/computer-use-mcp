#!/usr/bin/env node
import { isBrowserCall } from './catalog.mjs';
// CLI and loopback management UI for computer-use-mcp.
// The CLI and UI use the same management service and configuration paths.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { entryModule, cliStartsServer, cliRoute, interactiveHelp, parseCliArgs } from './entrypoint.mjs';
import { spawn } from 'node:child_process';
import {
  atomicWriteJson,
  createConfigWatcher,
  loadStartup,
  migrateLegacyData,
  redactedConfigSummary,
  resolveLlmConfig,
  resetConfig,
  setConfigValue,
  validateConfigObject,
  withoutLlmCredential,
} from './config.mjs';
import { getConfigByPath, normalizeConfigPathAlias } from './settings.mjs';
import {
  createHostPortRegistry,
  listControlInstances,
  resolveTargetInstance,
  resolveControlTransport,
  sendControlCommand,
  userIdentityHash,
} from './control-channel.mjs';
import { resolveDataPaths } from './data-paths.mjs';
import {
  browserVersions,
  exportDiagnostics,
  pluginLogLines,
  runSelfTest,
  standaloneLogDirs,
  systemFacts,
  trustedRequest,
} from './diagnostics.mjs';
import {
  applyStandaloneUpdate,
  checkStandaloneUpdate,
  DEFAULT_PACKAGE_NAME,
} from './npm-update.mjs';
import { withLock } from './experience.mjs';

export { parseCliArgs };

const PKG_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const DELETE_TOKEN_TTL_MS = 60_000;
const MAX_UI_BODY_BYTES = 64 * 1024;
const MAX_PENDING_TOKENS = 64;

function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')).version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function loadUiStrings(locale = 'en') {
  const lang = /^zh\b/i.test(String(locale ?? '')) ? 'zh' : 'en';
  try {
    return JSON.parse(readFileSync(path.join(PKG_ROOT, 'client', 'strings', `${lang}.json`), 'utf8'));
  } catch {
    return {};
  }
}

function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function cliError(code, message, status = 400, extra = {}) {
  return Object.assign(new Error(`${code}: ${message}`), { code, status, ...extra });
}

function mapStoreError(error) {
  const raw = String(error?.message ?? error);
  const code = error?.code || (/^([A-Z][A-Z0-9_]+):/.exec(raw)?.[1] ?? 'INTERNAL_ERROR');
  if (['WORKFLOW_CONFLICT', 'EXPERIENCE_CONFLICT', 'WCU_VERSION_CONFLICT'].includes(code)) {
    return cliError('WCU_VERSION_CONFLICT', raw, 409, { causeCode: code,
      ...(error.revision !== undefined && { revision: error.revision, details: { actualRevision: error.revision } }) });
  }
  if (['TEST_CASE_NOT_FOUND', 'NOTE_NOT_FOUND', 'EXPERIENCE_NOT_FOUND'].includes(code)) {
    return cliError(code === 'EXPERIENCE_NOT_FOUND' ? 'NOTE_NOT_FOUND' : code, raw, 404);
  }
  if (code === 'WORKFLOW_REF_INVALID') return cliError('WCU_CONFIRMATION_REQUIRED', raw, 403);
  if (code === 'INVALID_TEST_CASE' || code === 'INVALID_EXPERIENCE') {
    return cliError(code, raw, 400);
  }
  return error;
}

// ---------------------------------------------------------------------------
// Single-use confirmation token store (works both across CLI invocations via
// a 0o600 file in dataRoot and in-memory within the loopback UI server).

export function createDeleteTokenStore({ tokenFile = null, ttlMs = DELETE_TOKEN_TTL_MS, now = Date.now } = {}) {
  const memory = new Map();
  const update = fn => tokenFile ? withLock(tokenFile, fn) : fn();

  const loadAll = () => {
    if (!tokenFile) return memory;
    const map = new Map();
    if (!existsSync(tokenFile)) return map;
    try {
      const parsed = JSON.parse(readFileSync(tokenFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.tokens)) {
        for (const rec of parsed.tokens) {
          if (rec && typeof rec.tokenHash === 'string' && Number.isFinite(rec.expiresAt)) {
            map.set(rec.tokenHash, rec);
          }
        }
      }
    } catch { }
    return map;
  };

  const saveAll = (map) => {
    if (!tokenFile) return;
    mkdirSync(path.dirname(tokenFile), { recursive: true });
    atomicWriteJson(tokenFile, { version: 1, tokens: [...map.values()] });
  };

  const prune = (map, ts) => {
    for (const [hash, rec] of map) {
      if (rec.expiresAt <= ts) map.delete(hash);
    }
    while (map.size >= MAX_PENDING_TOKENS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  return {
    issue: ({ kind, target, revision = null, digest = null, meta = null }) => update(() => {
      const ts = now();
      const map = loadAll();
      prune(map, ts);
      const token = `wcu-del-${randomBytes(24).toString('hex')}`;
      const tokenHash = sha256Hex(token);
      const expiresAt = ts + ttlMs;
      map.set(tokenHash, {
        tokenHash,
        kind: String(kind),
        target: String(target),
        revision: revision == null ? null : String(revision),
        digest: digest == null ? null : String(digest),
        meta,
        expiresAt,
      });
      saveAll(map);
      return { token, expiresAt: new Date(expiresAt).toISOString(), expiresAtMs: expiresAt };
    }),

    consume: (token, { kind, target }) => update(() => {
      const ts = now();
      if (typeof token !== 'string' || !token.startsWith('wcu-del-')) {
        throw cliError('WCU_CONFIRMATION_REQUIRED', 'A valid single-use delete token from prepare-delete is required.', 403);
      }
      const tokenHash = sha256Hex(token);
      const map = loadAll();
      prune(map, ts);
      const record = map.get(tokenHash);
      if (!record || record.kind !== String(kind) || record.target !== String(target)) {
        saveAll(map);
        throw cliError('WCU_CONFIRMATION_REQUIRED', 'Delete token is missing, expired, already used, or does not match target.', 403);
      }
      // Single-use: remove atomically before performing deletion.
      map.delete(tokenHash);
      saveAll(map);
      return record;
    }),
  };
}

// ---------------------------------------------------------------------------
// Default workflow and note stores. Tests can inject their own stores.

function formatCliWorkflow(workflow) {
  const origin = workflow.version === 2 ? String(workflow.target?.origin ?? '') : '';
  return { ...workflow, origin, appKey: workflow.appKey ?? '', appLabel: workflow.appLabel ?? origin,
    description: workflow.description ?? '', lastFailureReason: workflow.lastFailureReason ?? '',
    lastSuccessAt: workflow.lastSuccessAt ?? '' };
}

const wrapDeleteRef = token => `wcu-del-${token}`;
const unwrapDeleteRef = token => /^wcu-del-wcu-ref-[a-f0-9]+$/.test(token ?? '') ? token.slice(8) : token;
const isLegacyDeleteToken = token => /^wcu-del-[a-f0-9]{48}$/.test(token ?? '');

// ---------------------------------------------------------------------------
// Shared management service (consumed identically by CLI and loopback `ui`).

export function createManagementService({
  env = process.env,
  llmEnv = env,
  startup,
  identity = { identityKey: userIdentityHash({}) },
  controlTransport,
  configFile = null,
  managedPolicy = null,
  controlRoot = null,
  workflowStore = null,
  notesStore = null,
  tokenStore = null,
  sendControl = sendControlCommand,
  resolveInstance = resolveTargetInstance,
  listInstances = listControlInstances,
  checkBrowserImpl = null,
  signInStore = null,
  extensionStore = null,
  visionCheck = null,
  visionPrepare = null,
  selfTestImpl = null,
  updateCheckImpl = checkStandaloneUpdate,
  updateApplyImpl = applyStandaloneUpdate,
  registries: updateRegistries,
  fetchImpl: updateFetch,
  installDir: updateInstallDir,
  stageUpdate: updateStage,
  verifyInstall: updateVerifyInstall,
  probe: updateProbe,
  learnReviewImpl = null,
  version = readPackageVersion(),
  now = Date.now,
} = {}) {
  env = withoutLlmCredential(env);
  if (!identity || typeof identity.identityKey !== 'string' || !identity.identityKey) {
    throw new TypeError('Management requires a local identity');
  }
  const principal = `local-user:${identity.identityKey}`;
  const paths = startup?.paths ?? resolveDataPaths(env);
  const resolvedControlRoot = controlRoot || paths.controlRoot;
  const resolvedConfigFile = configFile || startup?.source.watchPath || paths.configFile;
  const tokens = tokenStore || createDeleteTokenStore({
    tokenFile: path.join(paths.dataRoot, 'cli-delete-tokens.json'),
    now,
  });

  let handlers, legacyHandlers;
  const getLlmConfig = () => resolveLlmConfig(getStartup().config, { env: llmEnv, controlRoot: resolvedControlRoot });
  const buildHandlers = owner => import('./management-service.mjs').then(({ createManagementLearningHandlers }) =>
    createManagementLearningHandlers({ env, paths, now, owner, getSettings: () => getStartup().settings, getLlmConfig }));
  const management = () => handlers ??= buildHandlers({ principal });
  async function confirmDelete(domain, ...args) {
    try { return await (await management())[domain].confirmDelete(...args); }
    catch (error) {
      if (!String(error.message).includes('reference does not belong to this caller scope')) throw error;
      // Older unscoped refs remain valid. Scoped refs fail the unscoped lookup.
      legacyHandlers ??= buildHandlers();
      return (await legacyHandlers)[domain].confirmDelete(...args);
    }
  }
  const getWorkflowStore = async () => workflowStore ?? {
    async list() {
      const { workflows } = await management();
      const result = await workflows.list();
      return { ...result, workflows: result.workflows.map(formatCliWorkflow) };
    },
    async get(name) { return formatCliWorkflow(await (await management()).workflows.show(name)); },
    async updateMeta(name, patch) {
      const { workflows } = await management();
      const handler = patch.disabled === undefined
        ? patch.needsRecheck === false ? workflows.clearRecheck : workflows.edit
        : patch.disabled ? workflows.disable : workflows.enable;
      return formatCliWorkflow(await handler(name, patch));
    },
    async remove(name, options) {
      return (await management()).workflows.deleteLegacy(name, options);
    },
  };
  const getNotesStore = async () => notesStore ?? {
    async list() { return (await (await management()).notes.list()).apps; },
    async get(key) { return (await management()).notes.showApp(key); },
    async edit(appKey, id, options) {
      const note = await (await management()).notes.edit(appKey, id, { ...options, requireExpectedVersion: false });
      return { appKey, note, revision: note.appRevision };
    },
    async setOff(appKey, id, off, options) {
      const { notes } = await management();
      const note = await (off ? notes.disable : notes.enable)(appKey, id, { ...options, requireExpectedVersion: false });
      return { ok: true, appKey, id, off, revision: note.appRevision };
    },
  };

  const getStartup = (extraArgv = []) =>
    loadStartup({
      argv: resolvedConfigFile ? ['--config', resolvedConfigFile, ...extraArgv] : extraArgv,
      env,
      managedPolicy,
    });

  const controlOptions = { ...controlTransport, controlRoot: resolvedControlRoot, env };
  const dispatchControl = async (action, params = {}, { instanceId = null, timeoutMs = 5000, instance } = {}) => {
    const target = instance ?? await resolveInstance({ ...controlOptions, instanceId });
    const token = target.token ?? (target.tokenFile ? readFileSync(target.tokenFile, 'utf8').trim() : null);
    const res = await sendControl({
      ...controlOptions,
      instanceId: target.instanceId,
      pipePath: target.pipePath,
      token,
      userHash: target.userHash,
      action,
      params,
      timeoutMs,
    });
    const payload = res?.result && typeof res.result === 'object' ? res.result : { result: res?.result };
    return { ok: true, instanceId: res?.instanceId ?? target.instanceId, ...payload };
  };

  const service = {
    paths,
    configFile: resolvedConfigFile,
    controlRoot: resolvedControlRoot,
    version,

    // --- Config ---
    configShow({ flat = false, raw = false } = {}) {
      const startup = getStartup();
      return {
        ok: true,
        configFile: startup.source.path ?? startup.source.defaultPath,
        configExists: startup.hasConfigFile,
        workMode: startup.workMode,
        configSource: startup.source,
        configNotices: startup.configNotices,
        config: raw ? startup.config : (flat ? startup.settings : redactedConfigSummary(startup.config)),
      };
    },

    configGet(keyPath) {
      if (!keyPath) throw cliError('INVALID_ARGUMENTS', 'Specify a config path to read.');
      const canonical = normalizeConfigPathAlias(keyPath);
      if (!canonical) throw cliError('UNKNOWN_CONFIG_KEY', `Unknown config key: ${keyPath}`, 400);
      const startup = getStartup();
      const value = getConfigByPath(startup.config, canonical);
      return {
        ok: true,
        path: canonical,
        value,
        configFile: startup.source.path ?? startup.source.defaultPath,
      };
    },

    configSet(keyPath, value) {
      if (!keyPath) throw cliError('INVALID_ARGUMENTS', 'Specify a config path to update.');
      const result = setConfigValue(resolvedConfigFile, keyPath, value, {
        managedPolicy,
      });
      return { ok: true, ...result, configFile: resolvedConfigFile };
    },

    configReset(keyPath = null) {
      const result = resetConfig(resolvedConfigFile, keyPath || null, {
        managedPolicy,
      });
      return { ok: true, ...result, configFile: resolvedConfigFile };
    },

    configValidate({ file = null, object = null } = {}) {
      if (object !== null) {
        const res = validateConfigObject(object);
        return { ok: Boolean(res.valid), ...res };
      }
      const targetFile = file ? path.resolve(file) : resolvedConfigFile;
      if (!existsSync(targetFile)) {
        return { ok: true, valid: true, exists: false, file: targetFile, errors: [] };
      }
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(targetFile, 'utf8'));
      } catch (error) {
        return { ok: false, valid: false, exists: true, file: targetFile, errors: [`Invalid JSON: ${error.message}`] };
      }
      const res = validateConfigObject(parsed);
      return { ok: Boolean(res.valid), ...res, exists: true, file: targetFile };
    },

    configMigrate({ from = null, to = null, dryRun = false } = {}) {
      return migrateLegacyData({
        from: from || null,
        to: to || paths.dataRoot,
        env,
        dryRun,
      });
    },

    // --- Session & Control Channel ---
    async listInstances() {
      return { ok: true, instances: await listInstances(controlOptions) };
    },

    async sessionStatus({ instanceId = null, sessionId = null } = {}) {
      return dispatchControl('session.status', { ...(sessionId ? { sessionId } : {}) }, { instanceId });
    },

    async sessionSet({ instanceId = null, sessionId = null, desktop, computerUse, browser } = {}) {
      const cu = computerUse !== undefined ? computerUse : desktop;
      const payload = {
        ...(sessionId ? { sessionId } : {}),
        ...(cu !== undefined ? { computerUse: Boolean(cu) } : {}),
        ...(browser !== undefined ? { browser: Boolean(browser) } : {}),
      };
      return dispatchControl('session.set', payload, { instanceId });
    },

    async sessionBegin({ instanceId = null, sessionId = 'default', turn, learningIntent = false } = {}) {
      return dispatchControl('session.begin', { sessionId, turn, learningIntent, source: 'cli' }, { instanceId });
    },

    async sessionEnd({ instanceId = null, sessionId = 'default', turn, reason = 'completed' } = {}) {
      return dispatchControl('session.end', { sessionId, ...(turn !== undefined ? { turn } : {}), reason }, { instanceId });
    },

    async resume({ instanceId = null, generation } = {}) {
      const payload = { source: 'cli', ...(generation !== undefined ? { expectedGeneration: Number(generation) } : {}) };
      return dispatchControl('resume', payload, { instanceId });
    },

    async stop({ instanceId = null, browserSession = '', reason = 'cli-stop' } = {}) {
      const payload = {
        reason,
        ...(browserSession ? { browserSession } : { scope: 'global' }),
      };
      return dispatchControl('stop', payload, { instanceId });
    },

    async approve({ instanceId = null, tool, args = {}, ttlMs = 30000, sessionId = null, browserSession = '' } = {}) {
      if (!tool) throw cliError('INVALID_ARGUMENTS', 'approve requires --tool <name>.');
      return dispatchControl(
        'approve',
        {
          tool,
          args,
          ttlMs,
          ...(sessionId ? { sessionId } : {}),
          ...(browserSession ? { browserSession } : {}),
        },
        { instanceId }
      );
    },

    async overlayPreview({ instanceId = null, progress = false } = {}) {
      return dispatchControl('overlay.preview', { kind: progress ? 'progress' : 'indicator', progress: Boolean(progress) }, { instanceId });
    },

    // --- Workflows (C-101 / C-123) ---
    async workflowsList() {
      const store = await getWorkflowStore();
      return { ok: true, ...(await store.list()) };
    },

    async workflowsShow(name) {
      if (!name) throw cliError('INVALID_ARGUMENTS', 'Workflow name is required.');
      const store = await getWorkflowStore();
      try {
        return { ok: true, workflow: await store.get(name) };
      } catch (error) {
        throw mapStoreError(error);
      }
    },

    async workflowsEdit(name, { aliases, description, revision, digest } = {}) {
      if (!name) throw cliError('INVALID_ARGUMENTS', 'Workflow name is required.');
      if (!revision || !digest) {
        throw cliError('WCU_VERSION_CONFLICT', 'Workflow update requires --revision and --digest.', 409);
      }
      const { normalizeWorkflowAliases } = await import('./test-cases.mjs');
      const normalized = normalizeWorkflowAliases(Array.isArray(aliases) ? aliases : String(aliases ?? '').split(','));
      const store = await getWorkflowStore();
      try {
        const workflow = await store.updateMeta(name, {
          aliases: normalized,
          ...(description !== undefined ? { description } : {}),
          expectedRevision: revision,
          expectedDigest: digest,
        });
        return { ok: true, workflow };
      } catch (error) {
        throw mapStoreError(error);
      }
    },

    async workflowsSetDisabled(name, disabled, { revision, digest } = {}) {
      if (!name) throw cliError('INVALID_ARGUMENTS', 'Workflow name is required.');
      if (!revision || !digest) {
        throw cliError('WCU_VERSION_CONFLICT', 'Workflow toggle requires --revision and --digest.', 409);
      }
      const store = await getWorkflowStore();
      try {
        const workflow = await store.updateMeta(name, {
          disabled: Boolean(disabled),
          expectedRevision: revision,
          expectedDigest: digest,
        });
        return { ok: true, workflow };
      } catch (error) {
        throw mapStoreError(error);
      }
    },

    async workflowsRecheck(name, { revision, digest } = {}) {
      if (!name) throw cliError('INVALID_ARGUMENTS', 'Workflow name is required.');
      if (!revision || !digest) {
        throw cliError('WCU_VERSION_CONFLICT', 'Clearing needsRecheck requires --revision and --digest.', 409);
      }
      const store = await getWorkflowStore();
      try {
        const workflow = await store.updateMeta(name, {
          needsRecheck: false,
          expectedRevision: revision,
          expectedDigest: digest,
        });
        return { ok: true, workflow };
      } catch (error) {
        throw mapStoreError(error);
      }
    },

    async workflowsPrepareDelete(name, { revision, digest } = {}) {
      if (!name) throw cliError('INVALID_ARGUMENTS', 'Workflow name is required.');
      if (!workflowStore && !tokenStore) {
        try {
          const { deleteToken: token, ...item } = await (await management()).workflows.prepareDelete(name,
            { expectedRevision: revision, expectedDigest: digest });
          return { ok: true, ...item, token: wrapDeleteRef(token) };
        } catch (error) { throw mapStoreError(error); }
      }
      const store = await getWorkflowStore();
      let current;
      try {
        current = await store.get(name);
      } catch (error) {
        throw mapStoreError(error);
      }
      if (revision !== undefined && String(revision) !== current.revision) {
        throw cliError('WCU_VERSION_CONFLICT', 'Workflow revision changed before prepare-delete.', 409);
      }
      if (digest !== undefined && String(digest) !== current.digest) {
        throw cliError('WCU_VERSION_CONFLICT', 'Workflow digest changed before prepare-delete.', 409);
      }
      const issued = await tokens.issue({
        kind: 'workflow-delete',
        target: name,
        revision: current.revision,
        digest: current.digest,
      });
      return {
        ok: true,
        name,
        revision: current.revision,
        digest: current.digest,
        token: issued.token,
        expiresAt: issued.expiresAt,
      };
    },

    async workflowsDelete(name, { token } = {}) {
      if (!name) throw cliError('INVALID_ARGUMENTS', 'Workflow name is required.');
      if (!workflowStore && !tokenStore && !isLegacyDeleteToken(token)) {
        try {
          const { deleted } = await confirmDelete('workflows', name, { token: unwrapDeleteRef(token) });
          return { ok: true, name, deleted };
        } catch (error) { throw mapStoreError(error); }
      }
      const rec = await tokens.consume(token, { kind: 'workflow-delete', target: name });
      const store = await getWorkflowStore();
      try {
        const removed = await store.remove(name, {
          expectedRevision: rec.revision,
          expectedDigest: rec.digest,
        });
        return { ok: true, name, deleted: Boolean(removed) };
      } catch (error) {
        throw mapStoreError(error);
      }
    },

    // --- Notes (C-124 / C-129) ---
    async notesList() {
      const store = await getNotesStore();
      const apps = await store.list();
      return {
        ok: true,
        apps,
        totalNotes: apps.reduce((sum, app) => sum + (app.notes?.length ?? 0), 0),
      };
    },

    async notesShow(appKey) {
      if (!appKey) throw cliError('INVALID_ARGUMENTS', 'App key is required.');
      const store = await getNotesStore();
      try { return { ok: true, app: await store.get(appKey) }; }
      catch (error) { throw mapStoreError(error); }
    },

    async notesEdit(appKey, id, { text, kind, revision } = {}) {
      if (!appKey || !id) throw cliError('INVALID_ARGUMENTS', 'App key and note id are required.');
      const store = await getNotesStore();
      try { return { ok: true, ...(await store.edit(appKey, id, { text, kind, expectedRevision: revision })) }; }
      catch (error) { throw mapStoreError(error); }
    },

    async notesSetOff(appKey, id, off, { revision } = {}) {
      if (!appKey || !id) throw cliError('INVALID_ARGUMENTS', 'App key and note id are required.');
      const store = await getNotesStore();
      try { return await store.setOff(appKey, id, Boolean(off), { expectedRevision: revision }); }
      catch (error) { throw mapStoreError(error); }
    },

    async notesPrepareDelete(appKey, id, { revision } = {}) {
      if (!appKey || !id) throw cliError('INVALID_ARGUMENTS', 'App key and note id are required.');
      if (!notesStore && !tokenStore) {
        try {
          const prepared = await (await management()).notes.prepareDelete(appKey, id, { expectedRevision: revision });
          return { ok: true, appKey, id, revision: prepared.appRevision, token: wrapDeleteRef(prepared.deleteToken), expiresAt: prepared.expiresAt };
        } catch (error) { throw mapStoreError(error); }
      }
      const store = await getNotesStore();
      const app = await store.get(appKey);
      if (!app.notes.some(n => n.id === id)) {
        throw cliError('NOTE_NOT_FOUND', `Note not found: ${id}`, 404);
      }
      if (revision !== undefined && String(revision) !== app.revision) {
        throw cliError('WCU_VERSION_CONFLICT', 'Notes changed before prepare-delete.', 409);
      }
      const issued = await tokens.issue({
        kind: 'note-delete',
        target: `${appKey}:${id}`,
        revision: app.revision,
      });
      return {
        ok: true,
        appKey,
        id,
        revision: app.revision,
        token: issued.token,
        expiresAt: issued.expiresAt,
      };
    },

    async notesDelete(appKey, id, { token } = {}) {
      if (!appKey || !id) throw cliError('INVALID_ARGUMENTS', 'App key and note id are required.');
      const consume = () => tokens.consume(token, { kind: 'note-delete', target: `${appKey}:${id}` });
      try {
        if (!notesStore) {
          const { notes } = await management();
          const result = !tokenStore && !isLegacyDeleteToken(token)
            ? await confirmDelete('notes', appKey, id, { token: unwrapDeleteRef(token) }) : await notes.deleteLegacy(appKey, id, consume);
          return { ok: true, appKey, id, deleted: result.deleted };
        }
        const rec = await consume();
        const deleted = await notesStore.remove(appKey, id, { expectedRevision: rec.revision });
        return { ok: true, appKey, id, deleted: Boolean(deleted) };
      } catch (error) { throw mapStoreError(error); }
    },

    // --- Workflow Local Refs (C-119 / C-120) ---
    async workflowImport({ file, title, description } = {}) {
      if (!file) throw cliError('INVALID_ARGUMENTS', 'Provide a DevTools recording JSON file path.');
      const { createImportRef } = await import('./workflow-refs.mjs');
      return { ok: true, ...(await createImportRef({ devtoolsPath: path.resolve(file), title, description, env })) };
    },

    async workflowValues({ name, file, values } = {}) {
      if (!name) throw cliError('INVALID_ARGUMENTS', 'Workflow name is required.');
      const { createValuesRef } = await import('./workflow-refs.mjs');
      const res = file
        ? await createValuesRef({ name, valuesPath: path.resolve(file), env })
        : await createValuesRef({ name, values, env });
      return { ok: true, ...res };
    },

    async workflowIntent({ operation, tab, draft, name } = {}) {
      const { createIntentRef } = await import('./workflow-refs.mjs');
      return {
        ok: true,
        ...(await createIntentRef({ operation, browserTab: tab, draftId: draft, name, env })),
      };
    },

    async workflowInspectDraft(draftId) {
      if (!draftId) throw cliError('INVALID_ARGUMENTS', 'Draft ID is required.');
      const { getDraft } = await import('./workflow-recorder.mjs');
      return { ok: true, draft: await getDraft(draftId, env) };
    },

    // --- Browser ---
    async browserCheck(executable) {
      if (!executable) throw cliError('INVALID_ARGUMENTS', 'Browser executable path is required.');
      const checker = checkBrowserImpl ?? (await import('./browser-check.mjs')).checkBrowser;
      return checker({ executable, env });
    },

    async browserSigninsList() {
      const startup = getStartup();
      const store = signInStore ?? await import('./browser-signin-store.mjs');
      return store.inspectKeptProfiles({ settings: startup.settings, env });
    },

    async browserSigninsPrepareClear({ id = '', all = false, revision } = {}) {
      const target = all ? 'every' : 'single';
      if (typeof all !== 'boolean' || (all ? Boolean(id) : !id || id === 'every')) {
        throw cliError('INVALID_ARGUMENTS', 'Provide a profile id or --all.');
      }
      const listing = await service.browserSigninsList();
      const current = all ? listing.revision : listing.profiles.find(item => item.id === id)?.revision;
      if (!current || (revision !== undefined && revision !== current)) {
        throw cliError('WCU_VERSION_CONFLICT', 'Saved profiles changed. Refresh before clearing.', 409);
      }
      const issued = await tokens.issue({
        kind: 'browser-signin-clear', revision: current,
        target: all ? 'every' : id,
      });
      return { ok: true, target, id: all ? '' : id, token: issued.token, expiresAt: issued.expiresAt };
    },

    async browserSigninsClear({ id = '', all = false, token } = {}) {
      const target = all ? 'every' : 'single';
      if (typeof all !== 'boolean' || (all ? Boolean(id) : !id || id === 'every')) {
        throw cliError('INVALID_ARGUMENTS', 'Provide a profile id or --all.');
      }
      const approved = await tokens.consume(token, { kind: 'browser-signin-clear', target: all ? 'every' : id });
      if (!approved.revision) throw cliError('WCU_CONFIRMATION_REQUIRED', 'Prepare a new confirmation.', 403);
      const startup = getStartup();
      const store = signInStore ?? await import('./browser-signin-store.mjs');
      return store.clearKeptProfiles({ target, id, expectedRevision: approved.revision, settings: startup.settings, env });
    },

    async browserExtension(action = 'status') {
      const ext = extensionStore ?? await import('./browser-extension-install.mjs');
      if (action === 'status') {
        const state = await ext.extensionHostState();
        const paths = ext.extensionPaths?.(undefined, { env, controlRoot: getStartup().paths.controlRoot });
        const { browserExtensionDiagnostics } = await import('./diagnostics.mjs');
        return { ok: true, ...state, ...(paths && { diagnostics: browserExtensionDiagnostics({
          hostDir: paths.host, stateFile: paths.stateFile, nativeHostIssue: state.nativeHostIssue,
        }) }) };
      }
      if (action === 'install') {
        return { ok: true, ...(await ext.installExtensionHost({ pluginRoot: PKG_ROOT, browsers: ext.extensionBrowsersFor?.(getStartup().settings, env) })) };
      }
      if (action === 'uninstall') {
        return { ok: true, removed: await ext.uninstallExtensionHost() };
      }
      throw cliError('INVALID_ARGUMENTS', `Unknown browser extension action: ${action}`);
    },

    // --- Vision ---
    async visionPrepare(dir, { python } = {}) {
      if (!dir) throw cliError('INVALID_ARGUMENTS', 'Target directory is required for vision prepare.');
      const resolvedDir = path.resolve(dir);
      if (typeof visionPrepare === 'function') {
        return visionPrepare({ dir: resolvedDir, python, env });
      }
      const { visionPaths, visionPython } = await import('./visual-controls.mjs');
      const startup = getStartup();
      const py = python || visionPython(startup.config.vision?.python, env);
      const { worker } = visionPaths(env);
      return new Promise((resolve, reject) => {
        const child = spawn(py, [worker, '--prepare', resolvedDir], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...env, HF_HUB_DISABLE_IMPLICIT_TOKEN: '1', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
        });
        let stdout = '', stderr = '';
        child.stdout.setEncoding('utf8').on('data', d => { stdout = (stdout + d).slice(-16384); });
        child.stderr.setEncoding('utf8').on('data', d => { stderr = (stderr + d).slice(-16384); });
        child.once('error', reject);
        child.once('close', code => {
          if (code === 0) resolve({ ok: true, dir: resolvedDir, output: stdout.trim() });
          else reject(cliError('VISION_PREPARE_FAILED', stderr.trim() || `Exit ${code}`, 500));
        });
      });
    },

    // --- Doctor & Diagnostics (C-138 / C-186) ---
    async doctor({ vision = false, exportPath = null, calls = [], givenFacts = null } = {}) {
      const startup = getStartup();
      const configSummary = redactedConfigSummary(startup.config);
      const [extState, visionState, selfTest, broker] = await Promise.all([
        service.browserExtension('status').catch(err => ({ ok: false, error: err?.message ?? String(err) })),
        vision
          ? (visionCheck
              ? visionCheck({ settings: startup.settings, env })
              : import('./vision-check.mjs').then(m => m.checkVisionEnvironment({ settings: startup.settings, env }))
            ).catch(err => ({ ok: false, error: err?.message ?? String(err) }))
          : Promise.resolve(null),
        selfTestImpl
          ? selfTestImpl({ env, startup })
          : Promise.resolve({ ok: true, skipped: true, reason: 'pass server selfTestImpl or run --self-test' }),
        import('./broker-client.mjs').then(m => m.inspectBrokerVersion(paths, env)),
      ]);

      const resolvedConfigPath = startup.source.path ?? startup.source.defaultPath;
      const report = {
        ok: true,
        version,
        node: process.versions.node,
        platform: process.platform,
        arch: process.arch,
        paths: { dataRoot: paths.dataRoot, configFile: resolvedConfigPath },
        workMode: startup.workMode,
        configNotices: startup.configNotices,
        configSummary,
        browsers: givenFacts?.browsers ?? browserVersions(env),
        extension: extState,
        broker,
        ...(visionState ? { vision: visionState } : {}),
        selfTest,
      };

      if (exportPath) {
        const exported = await exportDiagnostics({
          standalone: true,
          version,
          settings: startup.settings,
          configSummary,
          extension: extState,
          vision: visionState ?? undefined,
          calls,
          host: 'computer-use-mcp',
          hostLocale: env.WCU_LOCALE || 'en',
          env,
          exportPath,
          selfTest,
          facts: givenFacts ?? {
            system: await systemFacts().catch(() => ({})),
            browsers: report.browsers,
            logs: pluginLogLines(standaloneLogDirs(env)),
          },
          saveAs: null,
        });
        return { ...report, exported };
      }

      return report;
    },

    // --- Update (C-189) ---
    async updateCheck({ packageName = DEFAULT_PACKAGE_NAME, registries = updateRegistries, fetchImpl = updateFetch } = {}) {
      return updateCheckImpl({
        currentVersion: version,
        packageName,
        ...(registries ? { registries } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
      });
    },

    async updateApply({ installDir = updateInstallDir ?? PKG_ROOT, targetVersion, stageUpdate = updateStage,
      verifyInstall = updateVerifyInstall, probe = updateProbe, signal } = {}) {
      return updateApplyImpl({
        installDir,
        targetVersion,
        currentVersion: version,
        stageUpdate,
        verifyInstall,
        ...(probe ? { probe } : {}),
        signal,
      });
    },

    // --- Learn Review (C-128) ---
    async learnReview({ reviewer, signal } = {}) {
      if (typeof learnReviewImpl === 'function') return learnReviewImpl({ env });
      const llm = getLlmConfig();
      if (reviewer || llm.provider !== 'off') {
        const { reviewerFromModule } = await import('./experience-learner.mjs');
        const { learn } = await management();
        const result = await learn.reviewNow({ allowExplicit: true, llm, signal,
          ...(reviewer && { review: reviewerFromModule(reviewer) }) });
        await learn.settled();
        return { ok: true, ...result, status: await learn.status() };
      }
      const learning = await import('./experience.mjs');
      const [apps, state, traces] = await Promise.all([
        learning.listApps(env),
        learning.readLearningState(env),
        learning.readTraces(env),
      ]);
      const pending = learning.pendingTraces(traces, state);
      return {
        ok: true,
        pendingCount: pending.length,
        appsCount: apps.length,
        lastRun: state.lastRun || null,
        lastResult: state.lastResult ?? null,
        reviewReady: pending.length > 0,
      };
    },
  };
  const pairingStore = async () => {
    const { createHttpPairingStore } = await importD2('./mcp-http.mjs');
    return createHttpPairingStore({ controlRoot: resolvedControlRoot, now });
  };
  async function diagnosticsRecent({ instanceId } = {}) {
    const instances = instanceId
      ? [await resolveInstance({ ...controlOptions, instanceId })]
      : await listInstances(controlOptions);
    // Each Windows control connection starts a separate PowerShell bridge.
    const timeoutMs = controlOptions.identity?.platform === 'win32' ? 2000 : 1000;
    const results = await Promise.allSettled(instances.map(target =>
      dispatchControl('diagnostics.recent', {}, { instance: target, timeoutMs })));
    const calls = [], logs = [], failures = [];
    results.forEach((result, index) => {
      const instanceId = instances[index].instanceId;
      if (result.status === 'fulfilled') {
        calls.push(...result.value.calls.map(item => ({ ...item, instanceId })));
        logs.push(...result.value.logs.map(item => ({ ...item, instanceId })));
      } else failures.push({ instanceId, code: result.reason.code ?? 'WCU_CONTROL_ERROR' });
    });
    calls.sort((a, b) => a.completedAt - b.completedAt || a.instanceId.localeCompare(b.instanceId));
    logs.sort((a, b) => a.loggedAt - b.loggedAt || a.instanceId.localeCompare(b.instanceId));
    return { calls: calls.slice(-30), logs: logs.slice(-200), failures };
  }
  const commands = {
    'config.show': payload => service.configShow(payload),
    'config.get': ({ path }) => service.configGet(path),
    'config.set': ({ path, value }) => service.configSet(path, value),
    'config.reset': ({ path }) => service.configReset(path),
    'config.validate': payload => service.configValidate(payload),
    'config.migrate': payload => service.configMigrate(payload),
    'session.status': payload => service.sessionStatus(payload),
    'session.set': payload => service.sessionSet(payload),
    'session.begin': payload => service.sessionBegin(payload),
    'session.end': payload => service.sessionEnd(payload),
    stop: payload => service.stop(payload),
    resume: payload => service.resume(payload),
    approve: payload => service.approve(payload),
    'overlay.preview': payload => service.overlayPreview(payload),
    'workflows.list': () => service.workflowsList(),
    'workflows.show': ({ name }) => service.workflowsShow(name),
    'workflows.edit': ({ name, ...options }) => service.workflowsEdit(name, options),
    'workflows.enable': ({ name, ...options }) => service.workflowsSetDisabled(name, false, options),
    'workflows.disable': ({ name, ...options }) => service.workflowsSetDisabled(name, true, options),
    'workflows.clearRecheck': ({ name, ...options }) => service.workflowsRecheck(name, options),
    'workflows.prepareDelete': ({ name, ...options }) => service.workflowsPrepareDelete(name, options),
    'workflows.confirmDelete': ({ name, token }) => service.workflowsDelete(name, { token }),
    'notes.list': () => service.notesList(),
    'notes.showApp': ({ appKey }) => service.notesShow(appKey),
    async 'notes.show'({ appKey, id }) {
      if (!appKey || !id) throw cliError('INVALID_ARGUMENTS', 'App key and note id are required.');
      try { return { ok: true, ...(await (await management()).notes.show(appKey, id)) }; }
      catch (error) { throw mapStoreError(error); }
    },
    'notes.edit': ({ appKey, id, ...options }) => service.notesEdit(appKey, id, options),
    'notes.enable': ({ appKey, id, revision }) => service.notesSetOff(appKey, id, false, { revision }),
    'notes.disable': ({ appKey, id, revision }) => service.notesSetOff(appKey, id, true, { revision }),
    'notes.prepareDelete': ({ appKey, id, revision }) => service.notesPrepareDelete(appKey, id, { revision }),
    'notes.confirmDelete': ({ appKey, id, token }) => service.notesDelete(appKey, id, { token }),
    'learn.status': async () => (await management()).learn.status(),
    'learn.reviewNow': (payload, signal) => service.learnReview({ ...payload, signal }),
    'workflow.import': payload => service.workflowImport(payload),
    'workflow.values': payload => service.workflowValues(payload),
    'workflow.intent': payload => service.workflowIntent(payload),
    'workflow.inspectDraft': ({ draftId }) => service.workflowInspectDraft(draftId),
    'browser.check': ({ executable }) => service.browserCheck(executable),
    'browser.extension': ({ action }) => service.browserExtension(action),
    'browser.signins.list': () => service.browserSigninsList(),
    'browser.signins.prepareClear': payload => service.browserSigninsPrepareClear(payload),
    'browser.signins.clear': payload => service.browserSigninsClear(payload),
    'vision.prepare': ({ dir, python }) => service.visionPrepare(dir, { python }),
    'diagnostics.recent': diagnosticsRecent,
    'http.pair': async ({ label, out }) => (await pairingStore()).pair({ label, out }),
    'http.list': async () => (await pairingStore()).list(),
    async 'http.revoke'({ clientId }) {
      const persisted = await (await pairingStore()).revoke({ clientId });
      const [http, broker] = await Promise.allSettled([
        (async () => {
          const instances = await listInstances(controlOptions);
          return Promise.allSettled(instances.filter(instance => instance.kind === 'http').map(instance =>
            dispatchControl('http.revoke', { clientId }, { instance, timeoutMs: process.platform === 'win32' ? 2500 : 1000 })));
        })(),
        (async () => {
          const brokerStartup = startup ?? getStartup();
          const { resolveBrokerIdentity, revokeExistingBroker } = await import('./broker-client.mjs');
          const localIdentity = identity.platform ? identity : await resolveBrokerIdentity({ env, powershell: brokerStartup.powershell || undefined });
          return revokeExistingBroker({ startup: { ...brokerStartup, paths: { ...paths, controlRoot: resolvedControlRoot } },
            identity: localIdentity, env, principal: `http-client:${clientId}` });
        })(),
      ]);
      const notified = http.status === 'fulfilled' ? http.value : [http];
      return { ...persisted, closedSessions: notified.reduce((count, entry) =>
        count + (entry.status === 'fulfilled' ? entry.value.closedSessions : 0), 0),
      closedBrokerChannels: broker.status === 'fulfilled' ? broker.value.closedChannels : 0,
      failedNotifications: notified.filter(entry => entry.status === 'rejected').length + Number(broker.status === 'rejected') };
    },
    'http.stop': ({ instanceId }) => dispatchControl('http.stop', {}, { instanceId }),
    'update.check': payload => service.updateCheck(payload),
    'update.apply': (payload, signal) => service.updateApply({ ...payload, signal }),
  };
  const pending = new Set();
  let closing;
  Object.defineProperty(service, 'principal', { value: principal, enumerable: true });
  return Object.assign(service, {
    async invoke({ command, payload = {}, actor, signal } = {}) {
      if (actor?.principal !== principal || !['cli', 'ui', 'http'].includes(actor.source)) {
        throw cliError('WCU_MANAGEMENT_UNAUTHORIZED', 'Local management authentication is required.', 403);
      }
      if (closing) throw cliError('WCU_MANAGEMENT_CLOSED', 'Management service is closed.', 503);
      signal?.throwIfAborted();
      if (!payload || Array.isArray(payload) || typeof payload !== 'object') {
        throw cliError('INVALID_ARGUMENTS', 'Management payload must be an object.');
      }
      if (!Object.hasOwn(commands, command)) throw cliError('UNKNOWN_COMMAND', 'Unknown management command.');
      const operation = Promise.resolve().then(() => {
        signal?.throwIfAborted();
        return commands[command](payload, signal);
      });
      pending.add(operation);
      try { return await operation; }
      finally { pending.delete(operation); }
    },
    close() {
      return closing ??= (async () => {
        await Promise.allSettled([...pending]);
        await Promise.all([handlers, legacyHandlers].filter(Boolean).map(async handler => (await handler).learn.close()));
      })();
    },
  });
}

async function importD2(specifier) {
  const url = new URL(specifier, import.meta.url);
  if (!existsSync(url)) throw cliError('WCU_MANAGEMENT_UNAVAILABLE', 'The requested listener or command is unavailable.', 503);
  return import(url);
}

async function runD2Command(command, { argv, env, flags, positionals, deps }, module) {
  const { run } = module ?? await importD2(`./cli-commands/${command}.mjs`);
  const llmEnv = env;
  env = withoutLlmCredential(env);
  const startup = loadStartup({ argv, env, managedPolicy: deps.managedPolicy });
  const { paths } = startup;
  const controlTransport = deps.controlTransport ?? (!deps.identity
    ? await resolveControlTransport({ env, powershell: startup.powershell || undefined }) : undefined);
  const identity = deps.identity ?? controlTransport?.identity ?? { identityKey: userIdentityHash({}) };
  const hostPorts = createHostPortRegistry({ hostPortFile: paths.hostPortFile });
  const managementService = createManagementService({ ...deps, startup, identity, controlTransport, hostPorts, env, llmEnv });
  const lifecycle = new AbortController();
  const signal = deps.signal ? AbortSignal.any([deps.signal, lifecycle.signal]) : lifecycle.signal;
  let configWatcher;
  let localConfig = startup.config;
  let configNotices = startup.configNotices;
  const getConfigNotices = () => configNotices;
  const readStartup = () => loadStartup({ argv, env, managedPolicy: deps.managedPolicy });
  const appFactory = async () => {
    const [{ createApplication, createProductionDomainAdapter }, { createStandaloneRuntime }] = await Promise.all([
      import('./server.mjs'), import('./standalone-runtime.mjs'),
    ]);
    const runtimeEnv = { ...env, ...startup.toStdioEnv() };
    if (!configWatcher) {
      configWatcher = createConfigWatcher({
        configFile: startup.source.watchPath ?? startup.source.path ?? startup.source.defaultPath,
        initialConfig: localConfig, readCandidate: readStartup,
        onApply(next, metadata) {
          localConfig = next;
          configNotices = metadata.configNotices ?? readStartup().configNotices;
          return { restartRequired: [] };
        },
      });
      configWatcher.start();
    }
    const createDomainAdapter = deps.createDomainAdapter ?? (transportInfo => createProductionDomainAdapter({
      startup, identity, env, transportInfo, readStartup,
    }));
    return createApplication({ startup, identity, createDomainAdapter, llmEnv }, {
      getLocalConfig: () => localConfig,
      getConfigNotices,
      mixDiscovery: true,
      browserLaneDisabled: runtimeEnv.WCU_BROWSER_LANE === 'off',
      checkConfig: (_action, args) => configWatcher.assertAllowed(
        isBrowserCall(args) || ['start_record', 'stop_record'].includes(args.testCase?.operation) ? 'browser' : 'desktop'),
      createHttpRuntime: options => createStandaloneRuntime({
        ...options, startup, readStartup, env: runtimeEnv, http: true,
      }),
    });
  };
  let handedOff = false;
  try {
    const { registries, fetchImpl, installDir, stageUpdate, verifyInstall, probe, version } = deps;
    const output = await run({ managementService, startup, appFactory, hostPorts, paths, flags, positionals, env, signal, identity,
      getConfigNotices, controlTransport, registries, fetchImpl, installDir, stageUpdate, verifyInstall, probe, version });
    if (typeof output?.close !== 'function' || !Object.hasOwn(output, 'result')) return output;
    handedOff = true;
    let closing;
    const close = () => closing ??= (async () => {
      lifecycle.abort();
      try { await output.close(); }
      finally {
        configWatcher?.close();
        hostPorts.close();
        await managementService.close();
      }
    })();
    const shutdown = () => {
      void close().catch(error => process.stderr.write(`${error.message}\n`));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    if (command === 'http' && output.result?.url) process.stderr.write(`MCP HTTP ready at ${output.result.url}\n`);
    return output.result;
  } finally {
    if (!handedOff) {
      configWatcher?.close();
      hostPorts.close();
      await managementService.close();
    }
  }
}

// ---------------------------------------------------------------------------
// Loopback management UI server (C-185 / C-188)

function readJsonBody(request, limit = MAX_UI_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on('data', chunk => {
      total += chunk.length;
      if (total > limit) {
        reject(cliError('PAYLOAD_TOO_LARGE', 'Request body exceeds limit.', 413));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(cliError('INVALID_BODY', 'Invalid JSON body.', 400));
      }
    });
    request.on('error', reject);
  });
}

function renderUiHtml({ sessionToken, locale, version, strings }) {
  const title = strings.title || 'Computer Use MCP';
  const intro = strings.intro || 'Configure computer-use-mcp settings, workflows, learned notes, and diagnostics.';
  const resetLabel = strings.resetDefaults || 'Restore defaults';
  const reportLabel = strings.report || 'Export diagnostics';
  const previewLabel = strings.preview || 'Preview overlay';
  const lang = /^zh\b/i.test(String(locale ?? '')) ? 'zh-CN' : 'en';
  const safeToken = JSON.stringify(sessionToken);
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} v${version}</title>
<style>
  body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;max-width:760px;margin:24px auto;padding:0 16px;color:#111;background:#fafafa}
  header{display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #ddd;padding-bottom:12px;margin-bottom:16px}
  .card{background:#fff;border:1px solid #e2e2e2;border-radius:10px;padding:16px;margin-bottom:14px}
  button{padding:6px 12px;border-radius:6px;border:1px solid #ccc;background:#fff;cursor:pointer;margin-right:8px}
  pre{background:#f4f4f6;padding:10px;border-radius:6px;overflow:auto;font-size:12px}
</style>
</head>
<body>
<header>
  <div><h1>${title}</h1><p>${intro}</p></div>
  <span>v${version}</span>
</header>
<div class="card">
  <button id="btn-preview">${previewLabel}</button>
  <button id="btn-reset">${resetLabel}</button>
  <button id="btn-diag">${reportLabel}</button>
  <span id="status"></span>
</div>
<div class="card">
  <h2>Configuration</h2>
  <pre id="config-view">Loading...</pre>
</div>
<div class="card">
  <h2>Workflows &amp; Notes</h2>
  <pre id="learned-view">Loading...</pre>
</div>
<script>
const TOKEN = ${safeToken};
async function api(url, opts = {}) {
  const headers = { 'x-wcu-request': '1', 'x-wcu-session': TOKEN, ...(opts.body ? { 'content-type': 'application/json' } : {}) };
  const res = await fetch(url, { ...opts, headers });
  return res.json();
}
async function refresh() {
  const [cfg, wf, notes] = await Promise.all([api('/api/config'), api('/api/workflows'), api('/api/notes')]);
  document.getElementById('config-view').textContent = JSON.stringify(cfg, null, 2);
  document.getElementById('learned-view').textContent = JSON.stringify({ workflows: wf.workflows, notes: notes.apps }, null, 2);
}
document.getElementById('btn-preview').onclick = () => api('/api/overlay/preview', { method: 'POST', body: '{}' }).then(r => { document.getElementById('status').textContent = r.ok ? 'OK' : (r.error || 'Error'); });
document.getElementById('btn-reset').onclick = () => api('/api/config', { method: 'POST', body: JSON.stringify({ op: 'reset' }) }).then(refresh);
document.getElementById('btn-diag').onclick = () => api('/api/diagnostics', { method: 'POST', body: '{}' }).then(r => { document.getElementById('status').textContent = r.exported?.fileName || r.error || 'Done'; });
refresh();
</script>
</body>
</html>`;
}

export async function createLocalUiServer({
  service,
  host = '127.0.0.1',
  port = 0,
  locale = 'en',
  hostPortRegistry = null,
  hostPortFile = null,
  onOverlayPreview = null,
} = {}) {
  const normalizedHost = String(host ?? '127.0.0.1').trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalizedHost)) {
    throw cliError('WCU_NON_LOOPBACK_FORBIDDEN', `Local UI may only bind to loopback (127.0.0.1 / ::1), got: ${host}`, 403);
  }
  const mgmt = service || createManagementService();
  const sessionToken = randomBytes(24).toString('hex');
  let bootstrapToken = randomBytes(24).toString('hex');
  const strings = loadUiStrings(locale);
  const portRegistry = hostPortRegistry || (hostPortFile ? createHostPortRegistry({ hostPortFile }) : null);

  const sendJson = (res, status, data) => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(JSON.stringify(data));
  };

  const isLoopbackPeer = (req) => {
    const remote = req?.socket?.remoteAddress;
    if (!remote) return false;
    return LOOPBACK_ADDRS.has(String(remote));
  };

  const checkApiTrust = (req, { requireSession = true } = {}) => {
    if (!isLoopbackPeer(req)) return false;
    if (!trustedRequest(req)) return false;
    if (requireSession) {
      const provided = req?.headers?.['x-wcu-session'];
      if (!safeTokenEqual(String(provided ?? ''), sessionToken)) return false;
    }
    return true;
  };

  const server = createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = parsedUrl.pathname;

      if (pathname === '/' && req.method === 'GET') {
        if (!isLoopbackPeer(req)) return sendJson(res, 403, { ok: false, error: 'FORBIDDEN' });
        const headers = req.headers ?? {};
        if (headers['x-forwarded-for'] !== undefined || headers.forwarded !== undefined || headers['x-forwarded-host'] !== undefined) {
          return sendJson(res, 403, { ok: false, error: 'FORBIDDEN' });
        }
        const hostHeader = headers.host;
        if (hostHeader !== undefined && !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(String(hostHeader))) {
          return sendJson(res, 403, { ok: false, error: 'FORBIDDEN' });
        }
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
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
        if (!checkApiTrust(req, { requireSession: false })) return sendJson(res, 403, { ok: false, error: 'UNTRUSTED_REQUEST' });
        const offered = String(req.headers['x-wcu-session'] ?? '');
        if (bootstrapToken && safeTokenEqual(offered, bootstrapToken)) bootstrapToken = null;
        else if (!safeTokenEqual(offered, sessionToken)) return sendJson(res, 403, { ok: false, error: 'UNTRUSTED_REQUEST' });
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-wcu-session': sessionToken,
        });
        res.end(renderUiHtml({ sessionToken, locale, version: mgmt.version, strings }));
        return;
      }

      if (!pathname.startsWith('/api/')) {
        return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
      }

      if (!checkApiTrust(req, { requireSession: true })) {
        return sendJson(res, 403, { ok: false, error: 'UNTRUSTED_REQUEST' });
      }

      if (pathname === '/api/config') {
        if (req.method === 'GET') return sendJson(res, 200, mgmt.configShow());
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
        const body = await readJsonBody(req);
        if (body.op === 'set') return sendJson(res, 200, mgmt.configSet(body.path, body.value));
        if (body.op === 'reset') return sendJson(res, 200, mgmt.configReset(body.path ?? null));
        if (body.op === 'validate') return sendJson(res, 200, mgmt.configValidate({ object: body.config ?? null }));
        if (body.op === 'migrate') return sendJson(res, 200, mgmt.configMigrate({ from: body.from, to: body.to, dryRun: Boolean(body.dryRun) }));
        return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
      }

      if (pathname === '/api/workflows') {
        if (req.method === 'GET') return sendJson(res, 200, await mgmt.workflowsList());
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
        const body = await readJsonBody(req);
        if (body.op === 'edit') return sendJson(res, 200, await mgmt.workflowsEdit(body.name, body));
        if (body.op === 'enable') return sendJson(res, 200, await mgmt.workflowsSetDisabled(body.name, false, body));
        if (body.op === 'disable') return sendJson(res, 200, await mgmt.workflowsSetDisabled(body.name, true, body));
        if (body.op === 'recheck') return sendJson(res, 200, await mgmt.workflowsRecheck(body.name, body));
        if (body.op === 'prepare-delete') return sendJson(res, 200, await mgmt.workflowsPrepareDelete(body.name, body));
        if (body.op === 'delete') return sendJson(res, 200, await mgmt.workflowsDelete(body.name, body));
        return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
      }

      if (pathname === '/api/notes') {
        if (req.method === 'GET') return sendJson(res, 200, await mgmt.notesList());
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
        const body = await readJsonBody(req);
        if (body.op === 'edit') return sendJson(res, 200, await mgmt.notesEdit(body.appKey, body.id, body));
        if (body.op === 'enable') return sendJson(res, 200, await mgmt.notesSetOff(body.appKey, body.id, false, body));
        if (body.op === 'disable') return sendJson(res, 200, await mgmt.notesSetOff(body.appKey, body.id, true, body));
        if (body.op === 'prepare-delete') return sendJson(res, 200, await mgmt.notesPrepareDelete(body.appKey, body.id, body));
        if (body.op === 'delete') return sendJson(res, 200, await mgmt.notesDelete(body.appKey, body.id, body));
        return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
      }

      if (pathname === '/api/browser/signins') {
        if (req.method === 'GET') return sendJson(res, 200, await mgmt.browserSigninsList());
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
        const body = await readJsonBody(req);
        if (body.op === 'prepare-clear') return sendJson(res, 200, await mgmt.browserSigninsPrepareClear(body));
        if (body.op === 'clear') return sendJson(res, 200, await mgmt.browserSigninsClear(body));
        return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
      }

      if (pathname === '/api/overlay/preview') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
        const body = await readJsonBody(req);
        const result = typeof onOverlayPreview === 'function'
          ? await onOverlayPreview({ progress: Boolean(body.progress) })
          : await mgmt.overlayPreview({ progress: Boolean(body.progress), instanceId: body.instanceId ?? null });
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/diagnostics') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
        const body = await readJsonBody(req);
        const result = await mgmt.doctor({
          vision: Boolean(body.vision),
          exportPath: body.exportPath ?? null,
        });
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/session') {
        if (req.method === 'GET') return sendJson(res, 200, await mgmt.sessionStatus({ instanceId: parsedUrl.searchParams.get('instance') }));
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
        const body = await readJsonBody(req);
        if (body.op === 'set') return sendJson(res, 200, await mgmt.sessionSet(body));
        if (body.op === 'resume') return sendJson(res, 200, await mgmt.resume(body));
        if (body.op === 'stop') return sendJson(res, 200, await mgmt.stop(body));
        if (body.op === 'approve') return sendJson(res, 200, await mgmt.approve(body));
        return sendJson(res, 400, { ok: false, error: 'UNSUPPORTED_OP' });
      }

      if (pathname === '/api/update') {
        if (req.method === 'GET') return sendJson(res, 200, await mgmt.updateCheck());
        return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
      }

      return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      const code = error?.code || 'INTERNAL_ERROR';
      sendJson(res, status, { ok: false, error: code, message: String(error?.message ?? error) });
    }
  });

  server.listen(port, normalizedHost);
  await once(server, 'listening');
  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;
  const hostLiteral = normalizedHost === '::1' ? '[::1]' : normalizedHost;
  const url = `http://${hostLiteral}:${boundPort}`;

  if (portRegistry) {
    portRegistry.registerPort(boundPort, 'ui');
  }

  return {
    server,
    host: normalizedHost,
    port: boundPort,
    url,
    launchUrl: url + '#' + bootstrapToken,
    sessionToken,
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
      if (portRegistry) portRegistry.unregisterPort(boundPort);
    },
  };
}

// ---------------------------------------------------------------------------
// Argument Parsing & CLI Runner

function parseConfigCliValue(raw) {
  if (raw === undefined) throw cliError('INVALID_ARGUMENTS', 'Value is required for config set.');
  const trimmed = String(raw).trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    try { return JSON.parse(trimmed); } catch { }
  }
  return raw;
}

function parseOnOff(raw, flagName) {
  if (raw === undefined) return undefined;
  const v = String(raw).toLowerCase();
  if (['on', 'true', '1', 'yes'].includes(v)) return true;
  if (['off', 'false', '0', 'no'].includes(v)) return false;
  throw cliError('INVALID_ARGUMENTS', `--${flagName} must be on or off.`);
}

async function setupClient(positionals, flags) {
  const [, client = 'json'] = positionals;
  if (positionals.length > 2 || !['json', 'opencode', 'codex'].includes(client)
      || Object.keys(flags).some(key => key !== 'out')
      || (flags.out !== undefined && (typeof flags.out !== 'string' || !flags.out.trim()))) {
    throw cliError('INVALID_ARGUMENTS', 'Usage: cu-mcp setup [json|opencode|codex] [--out <new-file>]');
  }
  const { clientConfig } = await import('./cli-commands/install.mjs');
  const config = clientConfig(client, PKG_ROOT);
  const text = typeof config === 'string' ? config : JSON.stringify(config, null, 2);
  if (!flags.out) return { ok: true, action: 'setup', text };
  const file = path.resolve(flags.out);
  try {
    writeFileSync(file, text + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw cliError('CONFIG_EXISTS', `${file} already exists. Run setup ${client} without --out to copy the entry.`);
  }
  return { ok: true, action: 'setup', text: file };
}

export function cliHelpText({ topic, all, locale } = {}) {
  const zh = /^zh/i.test(locale || Intl.DateTimeFormat().resolvedOptions().locale);
  if (!all && topic === 'install') return [
    'cu-mcp install [client] [--dry-run]',
    '',
    zh ? '不填客户端名称即可从菜单选择。' : 'Omit the client to choose from a menu.',
    '  opencode   codex   cursor   claude-desktop   gemini   antigravity',
    zh ? '个人浏览器扩展（可选）  chrome   edge' : 'Optional browser extension   chrome   edge',
    '',
    zh ? '  --dry-run    只预览安装位置' : '  --dry-run    Preview install paths',
  ].join('\n');
  const full = [
    'cu-mcp — Computer Use MCP server and CLI for Windows',
    '',
    'Usage:',
    '  cu-mcp install [opencode|codex|cursor|claude-desktop|gemini|antigravity|chrome|edge] [--dry-run]',
    '  cu-mcp setup [json|opencode|codex] [--out <new-file>]',
    '  cu-mcp [--config <path>] [--protocol legacy|modern] [--schema-compat native|relaxed]',
    '  cu-mcp --self-test | --backend <action> [json]',
    '  cu-mcp serve --http [--host 127.0.0.1|::1] [--port 0..65535] [--protocol=legacy|modern]',
    '  cu-mcp http pair --name <label> [--out <private-file>]',
    '  cu-mcp http list | http revoke <clientId> | http stop [--instance <id>]',
    '  cu-mcp config show|get|set|reset|validate ...',
    '  cu-mcp config migrate [--from <data-root>] [--to <target>] [--dry-run]',
    '    Point --from or WCU_LEGACY_DATA_DIR at the directory containing settings.json.',
    '    The destination defaults to WCU_DATA_DIR or the standard Computer Use MCP data directory.',
    '  cu-mcp session status|set|begin|end ...',
    '  cu-mcp resume [--instance <id>] [--generation <n>]',
    '  cu-mcp stop [--instance <id>] [--session <browserSession>]',
    '  cu-mcp approve --tool <name> [--args <json>] [--ttl <ms>] [--instance <id>]',
    '  cu-mcp overlay preview [--progress] [--instance <id>]',
    '  cu-mcp workflows list|show|edit|enable|disable|recheck|prepare-delete|delete ...',
    '  cu-mcp notes list|show|edit|enable|disable|prepare-delete|delete ...',
    '  cu-mcp workflow import|values|intent|inspect-draft ...',
    '  cu-mcp browser check <exe> | signins list|prepare-clear|clear | extension status|install|uninstall',
    '  cu-mcp vision prepare <dir>',
    '  cu-mcp doctor [--vision] [--export <path>]',
    '  cu-mcp update [--check | --status | --stage | --apply | --rollback] [--offline]',
    '  cu-mcp learn review [--reviewer <esm-module>]',
    '  cu-mcp ui [--host 127.0.0.1] [--port <port>]',
    '',
    'Agents can use MCP tools/list and tools/call over stdio (default) or paired HTTP.',
    'Use a local build if the registry reports a different project (UPDATE_PROJECT_MISMATCH).',
  ];
  if (all) return full.join('\n');
  if (topic) {
    const lines = full.filter(line => line.startsWith('  cu-mcp ' + topic + ' '));
    if (lines.length) return lines.join('\n');
  }
  return [
    'Computer Use MCP',
    '',
    zh ? '  cu-mcp install   选择客户端并安装' : '  cu-mcp install   Choose a client and install',
    zh ? '  cu-mcp ui        启动管理页' : '  cu-mcp ui        Start the management UI',
    zh ? '  cu-mcp doctor    排查连接问题' : '  cu-mcp doctor    Diagnose connection issues',
    zh ? '  cu-mcp stop      停止操作' : '  cu-mcp stop      Stop automation',
    '',
    zh ? '安装选项用 install -h，完整命令用 --help --all。' : 'Use install -h for setup options or --help --all for all commands.',
  ].join('\n');
}

export async function runCli(argv = [], deps = {}) {
  const env = deps.env ?? process.env;
  const { positionals, flags } = parseCliArgs(argv);
  const cmd = positionals[0];
  const route = cliRoute({ positionals, flags });

  if (route === 'help') {
    return { ok: true, action: 'help', text: cliHelpText({ topic: cmd === 'help' ? positionals[1] : cmd,
      all: flags.all === true, locale: env.WCU_LOCALE }) };
  }
  if (route === 'version') {
    return { ok: true, action: 'version', version: deps.version ?? readPackageVersion() };
  }
  if (cmd === 'setup') return setupClient(positionals, flags);
  if (cmd === 'install') {
    const { install } = await import('./cli-commands/install.mjs');
    return install({ positionals, flags, env, root: PKG_ROOT });
  }
  if (route === 'http') {
    if (flags.http && (flags.stdio || (cmd && cmd !== 'serve'))) {
      throw cliError('INVALID_ARGUMENTS', 'Use --http with serve, without --stdio.');
    }
    if (flags.http && flags.http !== true) throw cliError('INVALID_ARGUMENTS', '--http is a flag.');
    if (flags.http && flags.host !== undefined && !['127.0.0.1', '::1'].includes(flags.host)) {
      throw cliError('INVALID_ARGUMENTS', '--host must be 127.0.0.1 or ::1.');
    }
    if (flags.http && flags.port !== undefined &&
        (typeof flags.port !== 'string' || !/^\d+$/.test(flags.port) || Number(flags.port) > 65535)) {
      throw cliError('INVALID_ARGUMENTS', '--port must be an integer in 0..65535.');
    }
    if (flags.http && flags.protocol !== undefined && !['legacy', 'modern'].includes(flags.protocol)) {
      throw cliError('INVALID_ARGUMENTS', '--protocol must be legacy or modern.');
    }
    return runD2Command('http', { argv, env, flags, positionals: cmd ? positionals : ['serve'], deps });
  }
  if (['ui', 'doctor', 'update'].includes(cmd)) {
    const url = new URL(`./cli-commands/${cmd}.mjs`, import.meta.url);
    if (existsSync(url)) return runD2Command(cmd, { argv, env, flags, positionals, deps }, await import(url));
  }

  // Default / stdio pass-through when no subcommand is given.
  if (route === 'unknown') {
    throw cliError('UNKNOWN_COMMAND', `Unknown command: ${cmd}. Run with --help for usage.`);
  }
  if (route === 'server') {
    if (deps.startStdioEntry) return deps.startStdioEntry(argv);
    const startup = loadStartup({ argv, env, managedPolicy: deps.managedPolicy ?? null });
    if (typeof deps.startServer === 'function') {
      return deps.startServer(startup, argv);
    }
    return { ok: true, action: 'serve', startup };
  }

  const identity = deps.identity ?? { identityKey: userIdentityHash({}) };
  const service = deps.service ?? createManagementService({
    ...deps,
    env,
    identity,
    configFile: typeof flags.config === 'string' ? path.resolve(flags.config) : deps.configFile,
  });
  const invoke = (command, payload) => service.invoke({
    command, payload, actor: { principal: `local-user:${identity.identityKey}`, source: 'cli' }, signal: deps.signal,
  });

  if (cmd === 'config') {
    const sub = positionals[1];
    if (sub === 'show') return invoke('config.show', { flat: Boolean(flags.flat), raw: Boolean(flags.raw) });
    if (sub === 'get') return invoke('config.get', { path: positionals[2] });
    if (sub === 'set') return invoke('config.set', { path: positionals[2], value: parseConfigCliValue(positionals[3]) });
    if (sub === 'reset') return invoke('config.reset', { path: positionals[2] ?? null });
    if (sub === 'validate') return invoke('config.validate', { file: typeof flags.file === 'string' ? flags.file : null });
    if (sub === 'migrate') {
      return invoke('config.migrate', {
        from: typeof flags.from === 'string' ? flags.from : null,
        to: typeof flags.to === 'string' ? flags.to : null,
        dryRun: Boolean(flags['dry-run']),
      });
    }
    throw cliError('UNKNOWN_COMMAND', `Unknown config subcommand: ${sub ?? '(none)'}`);
  }

  if (cmd === 'session') {
    const sub = positionals[1];
    const instanceId = typeof flags.instance === 'string' ? flags.instance : null;
    const sessionId = typeof flags.session === 'string' ? flags.session : null;
    if (sub === 'status') return invoke('session.status', { instanceId, sessionId });
    if (sub === 'set') {
      return invoke('session.set', {
        instanceId,
        sessionId,
        desktop: parseOnOff(flags.desktop, 'desktop'),
        browser: parseOnOff(flags.browser, 'browser'),
      });
    }
    if (sub === 'begin') {
      return invoke('session.begin', {
        instanceId,
        sessionId: sessionId ?? 'default',
        turn: flags.turn !== undefined ? Number(flags.turn) : undefined,
        learningIntent: flags.learning === true,
      });
    }
    if (sub === 'end') {
      return invoke('session.end', {
        instanceId,
        sessionId: sessionId ?? 'default',
        turn: flags.turn !== undefined ? Number(flags.turn) : undefined,
        reason: typeof flags.reason === 'string' ? flags.reason : 'completed',
      });
    }
    throw cliError('UNKNOWN_COMMAND', `Unknown session subcommand: ${sub ?? '(none)'}`);
  }

  if (cmd === 'resume') {
    return invoke('resume', {
      instanceId: typeof flags.instance === 'string' ? flags.instance : null,
      generation: flags.generation !== undefined ? Number(flags.generation) : undefined,
    });
  }

  if (cmd === 'stop') {
    return invoke('stop', {
      instanceId: typeof flags.instance === 'string' ? flags.instance : null,
      browserSession: typeof flags.session === 'string' ? flags.session : '',
      reason: typeof flags.reason === 'string' ? flags.reason : 'cli-stop',
    });
  }

  if (cmd === 'approve') {
    let parsedArgs = {};
    if (typeof flags.args === 'string') {
      try { parsedArgs = JSON.parse(flags.args); }
      catch { throw cliError('INVALID_ARGUMENTS', '--args must be valid JSON.'); }
    }
    return invoke('approve', {
      instanceId: typeof flags.instance === 'string' ? flags.instance : null,
      tool: typeof flags.tool === 'string' ? flags.tool : '',
      args: parsedArgs,
      ttlMs: flags.ttl !== undefined ? Number(flags.ttl) : 30000,
      sessionId: typeof flags.session === 'string' ? flags.session : null,
      browserSession: typeof flags['browser-session'] === 'string' ? flags['browser-session'] : '',
    });
  }

  if (cmd === 'overlay') {
    if (positionals[1] === 'preview') {
      return invoke('overlay.preview', {
        instanceId: typeof flags.instance === 'string' ? flags.instance : null,
        progress: Boolean(flags.progress),
      });
    }
    throw cliError('UNKNOWN_COMMAND', `Unknown overlay subcommand: ${positionals[1] ?? '(none)'}`);
  }

  if (cmd === 'workflows') {
    const sub = positionals[1];
    const name = positionals[2];
    const ver = {
      revision: typeof flags.revision === 'string' ? flags.revision : undefined,
      digest: typeof flags.digest === 'string' ? flags.digest : undefined,
    };
    if (sub === 'list') return invoke('workflows.list');
    if (sub === 'show') return invoke('workflows.show', { name });
    if (sub === 'edit') return invoke('workflows.edit', { name, aliases: flags.aliases, ...ver });
    if (sub === 'enable') return invoke('workflows.enable', { name, ...ver });
    if (sub === 'disable') return invoke('workflows.disable', { name, ...ver });
    if (sub === 'recheck') return invoke('workflows.clearRecheck', { name, ...ver });
    if (sub === 'prepare-delete') return invoke('workflows.prepareDelete', { name, ...ver });
    if (sub === 'delete') return invoke('workflows.confirmDelete', { name, token: typeof flags.token === 'string' ? flags.token : '' });
    throw cliError('UNKNOWN_COMMAND', `Unknown workflows subcommand: ${sub ?? '(none)'}`);
  }

  if (cmd === 'notes') {
    const sub = positionals[1];
    const appKey = positionals[2];
    const id = positionals[3];
    const revision = typeof flags.revision === 'string' ? flags.revision : undefined;
    if (sub === 'list') return invoke('notes.list');
    if (sub === 'show') return invoke('notes.showApp', { appKey });
    if (sub === 'edit') {
      return invoke('notes.edit', { appKey, id,
        text: typeof flags.text === 'string' ? flags.text : undefined,
        kind: typeof flags.kind === 'string' ? flags.kind : undefined,
        revision,
      });
    }
    if (sub === 'enable') return invoke('notes.enable', { appKey, id, revision });
    if (sub === 'disable') return invoke('notes.disable', { appKey, id, revision });
    if (sub === 'prepare-delete') return invoke('notes.prepareDelete', { appKey, id, revision });
    if (sub === 'delete') return invoke('notes.confirmDelete', { appKey, id, token: typeof flags.token === 'string' ? flags.token : '' });
    throw cliError('UNKNOWN_COMMAND', `Unknown notes subcommand: ${sub ?? '(none)'}`);
  }

  if (cmd === 'workflow') {
    const sub = positionals[1];
    if (sub === 'import') {
      return invoke('workflow.import', {
        file: positionals[2],
        title: typeof flags.name === 'string' ? flags.name : undefined,
        description: typeof flags.description === 'string' ? flags.description : undefined,
      });
    }
    if (sub === 'values') {
      const name = positionals[2];
      if (flags.stdin) {
        const raw = typeof deps.readStdin === 'function' ? await deps.readStdin() : readFileSync(0, 'utf8');
        return invoke('workflow.values', { name, values: JSON.parse(raw) });
      }
      return invoke('workflow.values', { name, file: typeof flags.file === 'string' ? flags.file : undefined });
    }
    if (sub === 'intent') {
      return invoke('workflow.intent', {
        operation: positionals[2],
        tab: typeof flags.tab === 'string' ? flags.tab : undefined,
        draft: typeof flags.draft === 'string' ? flags.draft : undefined,
        name: typeof flags.name === 'string' ? flags.name : undefined,
      });
    }
    if (sub === 'inspect-draft') return invoke('workflow.inspectDraft', { draftId: positionals[2] });
    throw cliError('UNKNOWN_COMMAND', `Unknown workflow subcommand: ${sub ?? '(none)'}`);
  }

  if (cmd === 'browser') {
    const sub = positionals[1];
    if (sub === 'check') return invoke('browser.check', { executable: positionals[2] });
    if (sub === 'signins') {
      const action = positionals[2];
      if (action === 'list') return invoke('browser.signins.list');
      if (action === 'prepare-clear') return invoke('browser.signins.prepareClear', { id: positionals[3] ?? '', all: Boolean(flags.all) });
      if (action === 'clear') return invoke('browser.signins.clear', { id: positionals[3] ?? '', all: Boolean(flags.all), token: typeof flags.token === 'string' ? flags.token : '' });
      throw cliError('UNKNOWN_COMMAND', `Unknown browser signins action: ${action ?? '(none)'}`);
    }
    if (sub === 'extension') return invoke('browser.extension', { action: positionals[2] ?? 'status' });
    throw cliError('UNKNOWN_COMMAND', `Unknown browser subcommand: ${sub ?? '(none)'}`);
  }

  if (cmd === 'vision') {
    if (positionals[1] === 'prepare') {
      return invoke('vision.prepare', { dir: positionals[2], python: typeof flags.python === 'string' ? flags.python : undefined });
    }
    throw cliError('UNKNOWN_COMMAND', `Unknown vision subcommand: ${positionals[1] ?? '(none)'}`);
  }

  if (cmd === 'doctor') {
    return service.doctor({
      vision: Boolean(flags.vision),
      exportPath: typeof flags.export === 'string' ? flags.export : null,
      givenFacts: deps.givenFacts ?? null,
    });
  }

  if (cmd === 'update') {
    if (flags.check) {
      return service.updateCheck({ registries: deps.registries, fetchImpl: deps.fetchImpl });
    }
    const check = await service.updateCheck({ registries: deps.registries, fetchImpl: deps.fetchImpl });
    if (!check.updateAvailable) return { ok: true, updated: false, ...check };
    return service.updateApply({
      installDir: typeof flags['install-dir'] === 'string' ? path.resolve(flags['install-dir']) : deps.installDir,
      targetVersion: check.latestVersion,
      stageUpdate: deps.stageUpdate,
      verifyInstall: deps.verifyInstall,
      probe: deps.probe,
    });
  }

  if (cmd === 'learn') {
    if (positionals[1] === 'review') return invoke('learn.reviewNow', { reviewer: typeof flags.reviewer === 'string' ? flags.reviewer : undefined });
    throw cliError('UNKNOWN_COMMAND', `Unknown learn subcommand: ${positionals[1] ?? '(none)'}`);
  }

  if (cmd === 'ui') {
    const uiServer = await createLocalUiServer({
      service,
      host: typeof flags.host === 'string' ? flags.host : '127.0.0.1',
      port: flags.port !== undefined ? Number(flags.port) : 0,
      locale: env.WCU_LOCALE || 'en',
      hostPortRegistry: deps.hostPortRegistry ?? null,
      hostPortFile: deps.hostPortFile ?? path.join(service.paths.controlRoot, 'host-ports.json'),
      onOverlayPreview: deps.onOverlayPreview ?? null,
    });
    return { ok: true, action: 'ui', url: uiServer.launchUrl, port: uiServer.port, sessionToken: uiServer.sessionToken, server: uiServer };
  }

  throw cliError('UNKNOWN_COMMAND', `Unknown command: ${cmd}`);
}

// Direct CLI entrypoint when invoked as `node mcp/cli.mjs ...` or via package bin.
if (cliStartsServer) {
  await import('./server.mjs');
} else if (entryModule === 'cli') {
  const llmKey = process.env.WCU_LLM_API_KEY;
  const cliEnv = { ...withoutLlmCredential(process.env), ...(llmKey === undefined ? {} : { WCU_LLM_API_KEY: llmKey }) };
  delete process.env.WCU_LLM_API_KEY;
  runCli(interactiveHelp ? ['--help'] : process.argv.slice(2), { env: cliEnv })
    .then(result => {
      if (['help', 'setup', 'install'].includes(result?.action)) {
        console.log(result.text);
        return;
      }
      if (result?.action === 'ui') {
        console.log(JSON.stringify({ ok: true, url: result.url, port: result.port }));
        return;
      }
      console.log(JSON.stringify(result, null, 2));
    })
    .catch(error => {
      console.error(JSON.stringify({ ok: false, error: error?.code ?? 'CLI_ERROR', message: error?.message ?? String(error) }));
      process.exit(1);
    });
}
