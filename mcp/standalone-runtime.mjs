import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ACTIVITY_IDLE_MS, createActivityTracker } from './activity.mjs';
import { createApprovalManager } from './approval.mjs';
import { isBrowserCall } from './catalog.mjs';
import { createConfigWatcher, resolveLlmConfig, withoutLlmCredential } from './config.mjs';
import { createControlChannelServer, createPreAuthStore, createHostPortRegistry, stableStringify } from './control-channel.mjs';
import { createControlDirectoryManager } from './control-directory.mjs';
import { createDesktopArbiter } from './desktop-arbiter.mjs';
import { createStandaloneLearner, reviewerFromModule } from './experience-learner.mjs';
import { recoverInterruptedTurns, targetScope } from './experience.mjs';
import { createPolicyGate, withBrowserPolicyTabs } from './policy.mjs';
import { createScopedStateStore, normalizeContext } from './scoped-state.mjs';
import { nestedToFlatSettings } from './settings.mjs';
import { systemLocale } from './overlay-strings.mjs';
import { StopLedger } from './stop-ledger.mjs';
import { IN_WSL, STOPPED } from './takeover.mjs';

function errorWithCode(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

export function createStandaloneRuntime({ startup, readStartup, powershell, getBrowser, getLoadedBrowser, version, updateDesktop,
  previewOverlay, finishLocalTurn, diagnostics, controlTransport, onDiagnosticsBroker, getEffectiveConfig, getLlmConfig, activityAdapter, initialImplicitTurn = randomUUID(),
  env = process.env, http = false, state = createScopedStateStore({ env }), brokerStop }) {
  let config = startup.config;
  getEffectiveConfig ??= () => config;
  getLlmConfig ??= () => resolveLlmConfig(getEffectiveConfig(), { env, controlRoot: startup.paths.controlRoot });
  let configRevision = 1;
  let runtimeWorkMode = startup.workMode;
  let app, channel, directory, controlReady, unsubscribeActivity;
  let turn = 0, closing = false;
  let implicitTurn = initialImplicitTurn, idleTimer;
  const turnScopes = new Map(), pendingSettlements = new Map();
  let turnTransition = Promise.resolve();
  let binding = {};
  const instanceId = `wcu-${process.pid}-${randomBytes(4).toString('hex')}`;
  const directoryPath = path.join(startup.paths.controlRoot, instanceId);
  const useExternalActivity = Boolean(process.env.WCU_ACTIVITY_FILE);
  const activityFile = process.env.WCU_ACTIVITY_FILE || path.join(directoryPath, 'activity.json');
  const stateFile = process.env.WCU_STATE_FILE || path.join(directoryPath, 'state.json');
  const fixture = process.env.NODE_ENV === 'test' ? process.env.WCU_TEST_NATIVE_FIXTURE : undefined;
  const nativeOptions = { powershell, stopLatchUntilResume: config.policy.stopLatchUntilResume,
    ...((controlTransport || fixture) && { controlRoot: startup.paths.controlRoot }),
    ...(fixture && { fixture }) };
  const fakeDesktop = process.env.NODE_ENV === 'test' && process.env.WCU_TEST_LEGACY_BACKEND === '1';
  const nativeSupported = !http && !fakeDesktop && (process.platform === 'win32' || IN_WSL);
  const stop = nativeSupported ? new StopLedger(nativeOptions) : null;
  const desktop = nativeSupported ? createDesktopArbiter({ ...nativeOptions, ...config.concurrency, stopLedger: stop }) : null;
  const preAuthStore = createPreAuthStore();
  const defaultLocale = systemLocale();
  const getLocale = () => process.env.WCU_LOCALE || defaultLocale;
  const activity = createActivityTracker({ getLocale, activityFile: useExternalActivity || activityAdapter ? undefined : activityFile,
    externalActivityFile: process.env.WCU_ACTIVITY_FILE, adapter: useExternalActivity ? null : activityAdapter,
    enforceInitialPlan: false, getLlmConfig,
    getSettings: () => {
      const effective = getEffectiveConfig();
      return { ...nestedToFlatSettings(effective), ...effective.session };
    } });
  const lease = new Set();
  if (desktop) unsubscribeActivity = desktop.subscribeActivity(event => {
    if (event.phase === 'acquired') lease.add(event.ticket);
    else lease.delete(event.ticket);
    activity.setDesktopLease({ active: lease.size !== 0, holder: lease.size ? event.ticket : null,
      indicator: lease.size !== 0 && event.mode !== 'read' });
  });

  const stopBus = brokerStop ?? (stop && {
    getGeneration: () => stop.snapshot?.stopGeneration ?? 0,
    isStopped: () => stop.snapshot?.latched === true,
    subscribe(listener) {
      let previous = stop.snapshot?.stopGeneration;
      return stop.subscribe((snapshot, error) => {
        if (error || snapshot?.latched || (previous !== undefined && previous !== snapshot?.stopGeneration)) listener(snapshot, error);
        previous = snapshot?.stopGeneration;
      });
    },
  });
  const unsubscribeStop = stopBus?.subscribe(snapshot => {
    if (snapshot) preAuthStore.clearForStopGeneration(snapshot.stopGeneration);
  });

  function managedPolicyEnv(current) {
    return {
      WCU_ALLOW_LAUNCH_ARGUMENTS: current.policy.allowLaunchArguments ? '1' : '0',
      WCU_ALLOWED_LAUNCH_PROGRAMS: current.policy.allowedLaunchPrograms.join('|'),
      WCU_ALLOWED_FILE_ROOTS: current.browser.allowedFileRoots.join('|'),
      WCU_ALLOWED_UPLOAD_ROOTS: current.browser.allowedUploadRoots.join('|'),
    };
  }

  const chromiumApp = app => ['default', 'chrome', 'edge'].includes(app);
  const canSwitchApp = browser => chromiumApp(startup.config.browser.app) && chromiumApp(browser.app);
  const watcher = createConfigWatcher({
    configFile: startup.source.watchPath ?? startup.source.path ?? startup.source.defaultPath,
    initialConfig: config,
    readCandidate: readStartup,
    onApply: async (next, { desktopSwitch, workMode, generation }) => {
      const restartRequired = ['path', 'visible', 'attachUser', 'attachApp', 'profileDir', 'downloadsDir', 'cdpUrl', 'bidiUrl']
        .filter(field => next.browser[field] !== startup.config.browser[field]).map(field => 'browser.' + field);
      if (!canSwitchApp(next.browser) && next.browser.app !== startup.config.browser.app) restartRequired.push('browser.app');
      for (const field of ['enabled', 'fallbackMode']) {
        if (next.vision[field] === startup.config.vision[field] || field === 'fallbackMode' && !startup.config.vision.enabled) continue;
        restartRequired.push('vision.' + field);
        next.vision[field] = config.vision[field];
      }
      if (stableStringify(next.tools) !== stableStringify(startup.config.tools)) restartRequired.push('tools');
      await updateDesktop(next, { desktopSwitch, workMode: workMode ?? runtimeWorkMode });
      runtimeWorkMode = workMode ?? runtimeWorkMode;
      const loaded = getLoadedBrowser();
      if (loaded && canSwitchApp(next.browser) && loaded.env.WCU_BROWSER_APP !== next.browser.app) {
        loaded.env.WCU_BROWSER_APP = next.browser.app;
        loaded.refreshBrowserSelection();
      }
      loaded?.applySignInPolicy(next.browser);
      if (loaded) Object.assign(loaded.env, managedPolicyEnv(next));
      config = next;
      configRevision = generation + 1;
      if (desktop) {
        desktop.contentionMode = config.concurrency.desktopContentionMode;
      }
      if (stop) stop.latch = config.policy.stopLatchUntilResume === true;
      app?.notifyCatalogChanged();
      activity.refresh();
      return { restartRequired };
    },
    onError: error => process.stderr.write(`Configuration reload: ${error.message}\n`),
  });

  const approvalSecret = randomBytes(32).toString('hex');
  const approvalLedger = path.join(directoryPath, 'approvals.json');
  const userTabsFile = process.env.WCU_USER_TABS_FILE ?? path.join(directoryPath, 'user-tabs.json');
  if (!process.env.WCU_HOST_PORT_FILE) {
    mkdirSync(path.dirname(startup.paths.hostPortFile), { recursive: true });
    try {
      writeFileSync(startup.paths.hostPortFile, JSON.stringify({ ports: [], pending: false }), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const hostPorts = createHostPortRegistry({ hostPortFile: startup.paths.hostPortFile });
  // Enumerating process.env crosses the native boundary for every key on
  // Windows. Snapshot the process defaults once per runtime. The live policy,
  // ports and per-request tab scope are still resolved for every check.
  const policyDefaults = env === process.env ? withoutLlmCredential(env) : env;
  const policy = createPolicyGate({ approvalSecret, approvalLedger, locale: defaultLocale,
    getEnv: () => ({ ...policyDefaults, ...managedPolicyEnv(getEffectiveConfig()) }), getPolicy: getEffectiveConfig, getHostPorts: () => hostPorts.getPorts(),
    getHostPortFile: () => startup.paths.hostPortFile, getUserTabsFile: () => userTabsFile });
  const manager = createApprovalManager({ approvalSecret, getConfig: getEffectiveConfig, stopBus, desktopArbiter: desktop,
    ...(http && { isDesktopInteractive: () => false }),
    ...(activityAdapter && { brokerConsent: (context, payload, signal) =>
      context.domainRequest?.('desktop', 'consent.show', payload, undefined, signal) }),
    preAuthStore, getBaseEnv: () => policy.buildEnv() });
  const reviewer = process.env.WCU_LEARNING_REVIEWER;
  const learner = createStandaloneLearner({ env, getLocale, getLlmConfig, getSettings: () => nestedToFlatSettings(getEffectiveConfig()),
    ...(reviewer ? { review: reviewerFromModule(reviewer), logger: console } : {}) });
  const requestsForInput = new Map();

  function targetFingerprint(target) {
    if (!target) return '';
    if (target.targetFingerprint) return target.targetFingerprint;
    return stableStringify({ kind: target.kind, browser: target.browser, browserTab: target.browserTab,
      document: target.document, generation: target.generation, elementId: target.elementId,
      workspaceGeneration: target.workspaceGeneration, url: target.url, documentVersion: target.documentVersion });
  }

  function authorizationFingerprint(target, checked) {
    return stableStringify({ target: targetFingerprint(target),
      uploads: checked.reqs?.uploadEntries, workflows: checked.reqs?.workflowRunEntries,
      workflowActions: checked.reqs?.workflowActionEntries, policy: getEffectiveConfig().policy });
  }

  const approval = {
    env: () => policy.buildEnv(),
    prepare: (name, args, { refScope, env }) => policy.evaluate(name, args, { env, fsOptions: { refScope } }),
    verifyRequestState(token) {
      const saved = requestsForInput.get(token);
      if (!saved || saved.deadlineMs <= Date.now()) throw errorWithCode('WCU_APPROVAL_REQUIRED', 'Approval expired.');
      return saved;
    },
    async authorize(context, name, args) {
      const scope = { connectionId: context.connectionId, principal: context.principal,
        browserSession: context.browserSession ?? 'default', stopGeneration: context.stopGeneration };
      const refScope = scope.browserSession === 'default' ? undefined : scope;
      const env = withBrowserPolicyTabs(policy.buildEnv(), context.approvalTarget?.policyTabs);
      const checked = policy.evaluate(name, args, { scope, env, fsOptions: { refScope } });
      if (checked.decision.kind === 'deny') throw new Error(checked.decision.reason);
      const fingerprint = targetFingerprint(context.approvalTarget);
      const approvalContext = {
        ...context, scope, refScope, sessionId: 'default', targetFingerprint: authorizationFingerprint(context.approvalTarget, checked),
        reverifyTarget: context.approvalTarget ? async () => targetFingerprint(await context.resolveApprovalTarget()) === fingerprint : undefined,
        notifyProgress: ({ progress, total, message }) => context.notifyProgress(progress, { total, message }),
      };
      const response = context.approvalInput;
      const schema = { type: 'object', properties: {} };
      const elicit = payload => ({ mode: 'form', message: payload.message, requestedSchema: schema });
      if (response?.kind === 'elicitation') {
        approvalContext.capabilities = context.clientCapabilities;
        approvalContext.elicit = (payload, options) => response.request(elicit(payload), options);
      } else if (response?.kind === 'multi-round' && context.clientCapabilities?.elicitation) {
        approvalContext.capabilities = context.clientCapabilities;
        const saved = response.state();
        const requirements = checked.reqs;
        const bindingKey = stableStringify({ name, args, scope, fingerprint, decision: checked.decision, trustedTurn: context.trustedTurn ? context.turnId : null,
          uploads: requirements?.uploadEntries, workflows: requirements?.workflowRunEntries,
          workflowActions: requirements?.workflowActionEntries });
        if (saved && (!requestsForInput.delete(saved.token) || saved.deadlineMs <= Date.now() ||
            saved.bindingKey !== bindingKey || saved.config !== getEffectiveConfig())) {
          throw errorWithCode('WCU_APPROVAL_REQUIRED', 'The operation changed while approval was pending. Retry to approve the current target.');
        }
        if (saved) approvalContext.clientDeadlineMs = saved.deadlineMs;
        approvalContext.elicit = async payload => {
          if (saved) {
            return response.responses?.approval ?? { action: 'decline' };
          }
          const inputRequired = response.require;
          for (const [token, item] of requestsForInput) if (item.deadlineMs <= Date.now()) requestsForInput.delete(token);
          if (requestsForInput.size >= 128) throw errorWithCode('WCU_APPROVAL_REQUIRED', 'Too many pending approvals.');
          const token = randomUUID();
          requestsForInput.set(token, { token, deadlineMs: payload.deadlineMs, bindingKey, config: getEffectiveConfig() });
          approvalContext.inputRequired = { requestState: token, inputRequests: { approval: inputRequired.elicit(elicit(payload)) } };
          return { action: 'decline' };
        };
      }
      const approvalConfig = getEffectiveConfig();
      const outcome = await manager.requestApproval({ toolName: name, args, context: approvalContext, env });
      if (approvalConfig !== getEffectiveConfig()) throw errorWithCode('WCU_APPROVAL_REQUIRED', 'Configuration changed during approval. Retry the operation.');
      if (approvalContext.inputRequired) return { inputRequired: approvalContext.inputRequired };
      if (!outcome.approved) throw errorWithCode(outcome.code, outcome.reason.replace(`${outcome.code}: `, ''));
      if (outcome.channel === 'browser-native') context.browserNativeConsent = true;
      if (!outcome.grant) return;
      await controlReady;
      const claim = await policy.verifyAndConsumeGrant(outcome.grant, name, args, { scope, env, signal: context.signal,
        fsOptions: { refScope, collectWhitelisted: outcome.channel === 'whitelist' && checked.decision.kind === 'allow' } });
      if (!claim.ok) throw errorWithCode('WCU_APPROVAL_REQUIRED', 'The approval no longer matches the operation.');
      return { grants: claim.grants };
    },
  };

  const browser = new Proxy({}, { get(_target, method) {
    if (method === 'closeConnection') return context => getLoadedBrowser()?.closeConnection(context);
    if (method === 'sessionForReference') return (context, key) => getLoadedBrowser()?.workspaces?.sessionForReference?.(context, key);
    if (method === 'workflowLane') return async context => {
      const lane = await getBrowser();
      return new Proxy(lane, { get(target, key) {
        if (key === 'findTab') return async tab => target.findWorkspaceTab(tab, context);
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    };
    return async (...args) => (await getBrowser())[method](...args);
  } });

  const checkConfig = (tool, args, workspaceClose = false) => {
    if (['health', 'list_windows', 'tools', 'wait'].includes(tool)) return;
    watcher.assertAllowed(workspaceClose || isBrowserCall(args) ? 'browser' : 'desktop');
  };

  async function settle(turnId, hostOutcome) {
    let activityOutcome;
    if (turnId) {
      try {
        await app.drainTurn(turnId);
        const current = turnScopes.get(turnId);
        if (!hostOutcome) activityOutcome = current?.activityOutcome;
        // The activity overlay aggregates workspaces. Its final call cannot
        // determine the outcome of another concurrent browserSession.
        app.finishRunTurn?.(turnId, hostOutcome);
        for (const scope of current?.scopes.values() ?? []) {
          const key = JSON.stringify([scope.scopeKey, scope.turn]);
          const nextSurface = hostOutcome === 'done' && !current.interleaved ? scope.nextSurface : undefined;
          pendingSettlements.set(key, { ...scope, nextSurface, outcome: hostOutcome ?? scope.outcome, allowLegacyTimeWindow: false });
        }
      } finally {
        turnScopes.delete(turnId);
      }
    }
    try {
      for (const [key, pending] of pendingSettlements) {
        await learner.settleTurn(pending);
        pendingSettlements.delete(key);
      }
    } finally {
      if (activityOutcome) finishLocalTurn?.(turnId);
      if (activityOutcome) activity.endTurn({ ...app.createContext({}), turnId, reason: activityOutcome });
    }
  }

  function transitionTurn(change) {
    const next = turnTransition.then(change);
    turnTransition = next.catch(() => {});
    return next;
  }

  async function settleImplicit() {
    clearTimeout(idleTimer);
    const previous = implicitTurn;
    implicitTurn = randomUUID();
    await settle(previous);
  }

  async function finishActivity(turnId, reason) {
    if (!turnId) return;
    const context = { ...app.createContext({}), turnId, reason };
    finishLocalTurn?.(turnId);
    activity.endTurn(context);
    if (useExternalActivity && activityAdapter) {
      await activity.clearTurn(context, { adapter: activityAdapter }).catch(() => {});
    }
  }

  function noteImplicitCall(context, entry) {
    if (context.turnId == null || !entry.tool) return;
    let current = turnScopes.get(context.turnId);
    if (!current) turnScopes.set(context.turnId, current = { scopes: new Map() });
    const { scopeKey: baseScope, principal } = context.state?.scopeKey ? context.state : normalizeContext(context);
    const scopeKey = targetScope(baseScope, context.learningTarget);
    let scope = current.scopes.get(scopeKey);
    if (!scope) {
      // The principal and connection can change before the turn drains.
      scope = { scopeKey, principal, turn: state.effectiveTurnKey(context) };
      current.scopes.set(scopeKey, scope);
    }
    // Only a host-confirmed, non-interleaved task may connect surfaces.
    if (context.trustedTurn && context.learningTarget && !entry.passive) {
      const surface = context.learningTarget.startsWith('tab:') ? 'page' : 'window';
      if (scope !== current.last) {
        if (scope.surface) current.interleaved = true;
        if (current.last && current.last.principal === principal && current.last.surface !== surface) {
          current.last.nextSurface = surface;
        }
        current.last = scope;
        scope.surface = surface;
      }
      if (!entry.ok) current.interleaved = true;
    }
    if (context.trustedTurn || typeof context.turnId !== 'string') return;
    const stopped = entry.error === 'COMPUTER_USE_STOPPED_BY_USER' || context.stoppedByUser;
    const outcome = stopped ? 'stopped' : entry.ok ? 'done' : 'failed';
    // A successful transport call is not a successful task. Only a final
    // checked assertion or explicit host settlement can award a win.
    if (scope.outcome !== 'stopped') {
      if (stopped) scope.outcome = 'stopped';
      else if (!entry.passive) {
        if (entry.target != null) {
          scope.target ??= entry.target;
          if (scope.target !== entry.target) scope.multipleTargets = true;
        }
        scope.outcome = scope.multipleTargets ? 'unknown' :
          !entry.ok ? 'failed' : entry.verified ? 'done' : 'unknown';
      } else scope.outcome ??= 'unknown';
    }
    // Activity still finishes once per turn. Only learning has a per-scope outcome.
    if (current.activityOutcome !== 'stopped') current.activityOutcome = outcome;
    context.learningOutcome = scope.outcome;
    if (context.turnId !== implicitTurn || closing) return;
    scheduleSettlement(context.turnId);
  }

  function scheduleSettlement(turnId) {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      const scheduled = idleTimer;
      void transitionTurn(async () => {
        if (closing || turnId !== implicitTurn || scheduled !== idleTimer) return;
        // A previous completion cannot end a turn while a later call is running.
        // Recheck inside the transition, before replacing the turn id.
        if (app.hasPendingTurn?.(turnId)) return scheduleSettlement(turnId);
        await settleImplicit();
      }).catch(error => process.stderr.write('Turn settlement: ' + error.message + '\n'));
    }, ACTIVITY_IDLE_MS);
    idleTimer.unref();
  }

  const controlSession = params => {
    const current = app.getSessionTools();
    const sessionId = params.sessionId || 'default';
    if (sessionId !== 'default' && sessionId !== current.connectionId) throw errorWithCode('WCU_CONTROL_SESSION_NOT_FOUND', 'Unknown MCP connection.');
    return { ...current, sessionId, turn, turnActive: binding.turnId !== undefined };
  };
  const stopSnapshot = async () => brokerStop ? { stopGeneration: brokerStop.getGeneration(), latched: brokerStop.isStopped() }
    : stop ? await stop.read() : { stopGeneration: 0, latched: false };

  async function approve(params) {
    const request = controlSession(params);
    const stopState = await stopSnapshot();
    const canonical = await app.canonicalPreAuth(params.tool, params.args ?? {}, params.browserSession);
    const refScope = canonical.browserSession === 'default' ? undefined : { ...canonical,
      connectionId: request.connectionId, stopGeneration: stopState.stopGeneration };
    const checked = policy.evaluate(params.tool, canonical.args, { fsOptions: { refScope } });
    if (checked.decision.kind === 'deny') throw new Error(checked.decision.reason);
    return { approved: true, preAuth: preAuthStore.submit({ ...params, ...canonical, sessionId: 'default',
      targetFingerprint: authorizationFingerprint(canonical.target, checked),
      stopGeneration: stopState.stopGeneration, source: 'control-channel' }),
      connectionId: request.connectionId };
  }

  return {
    stop, activityFile, stateFile, userTabsFile, approve,
    connection: { desktop, browser, stop, approval, state, activity: useExternalActivity && !activityAdapter ? undefined : activity,
      externalActivityFile: activityAdapter && useExternalActivity ? activityFile : undefined,
      onDisconnect: () => transitionTurn(async () => {
        await settleImplicit();
        await settle(binding.turnId, 'unknown');
        await finishActivity(binding.turnId, 'done');
        await activity.flush();
      }),
      onImplicitCall: noteImplicitCall, getLlmConfig,
      reviewForRequest: context => {
        if (getEffectiveConfig().llm?.provider === 'off') {
          return learner.runRequestReview(context, () => activity.takeUnusedSampler(context.activityCall.callKey));
        }
      },
      getBinding: () => ({ turnId: implicitTurn, configRevision, ...binding }), checkConfig, getConfig: () => config,
      defaultBrowserSession: config.concurrency.defaultBrowserSession },
    browserPolicyEnv: () => ({ ...managedPolicyEnv(config),
      ...(canSwitchApp(config.browser) && { WCU_BROWSER_APP: config.browser.app }) }),
    browserOptions: () => ({ concurrency: () => config.concurrency, stopBus, controlDirectory: startup.paths.controlRoot,
      withNativeBrowserConsent: desktop && ((context, connect) => desktop.runBrowserConsent(context, connect)),
      onWorkspaceClosed: ({ connectionId, principal, name }) => state.closeWorkspace(connectionId, name, principal),
      desktop: desktop && { runTransaction: (_target, mode, context, execute) => desktop.runTransaction('current', mode, {
        ...context, deadline: Number.isFinite(context.deadline) ? context.deadline : undefined,
        immediate: context.nonBlocking === true,
        revalidate: () => !context.signal?.aborted && (stop?.snapshot?.stopGeneration ?? 0) === (context.stopGeneration ?? 0),
      }, execute) },
      revalidate: (context, target) => {
        checkConfig('browser', { browserTab: target.browserTab });
        context.signal?.throwIfAborted();
        if (context.stopGeneration !== undefined && stop?.snapshot &&
            (stop.snapshot.latched || stop.snapshot.stopGeneration !== context.stopGeneration)) throw new Error(STOPPED);
      } }),
    start(connection) {
      app = connection;
      learner.startScheduler();
      controlReady = (async () => {
        directory = await createControlDirectoryManager({ dir: directoryPath });
        await recoverInterruptedTurns(env, config.learning.mode).catch(error =>
          process.stderr.write('Learning recovery: ' + error.message + '\n'));
        if (http) return;
        directory.startSelfHealing();
        const configDir = path.dirname(startup.source.watchPath ?? startup.source.path ?? startup.source.defaultPath);
        if (configDir === startup.paths.dataDir) await import('node:fs/promises').then(fs => fs.mkdir(configDir, { recursive: true }));
        watcher.start();
        channel = await createControlChannelServer({
          instanceId, version, controlRoot: startup.paths.controlRoot, workMode: startup.workMode, preAuthStore, getConfig: () => config,
          ...controlTransport, onDiagnosticsBroker,
          onSessionGet: controlSession,
          onSessionSet(params) {
            controlSession(params);
            const patch = Object.fromEntries(['computerUse', 'browser'].flatMap(key => params[key] === undefined ? [] : [[key, params[key]]]));
            app.setSessionTools(patch);
            return controlSession(params);
          },
          onSessionBegin: params => transitionTurn(async () => {
            controlSession(params);
            if (params.turn !== undefined && params.turn === turn && binding.trustedTurn) return controlSession(params);
            if (params.turn !== undefined && params.turn < turn) throw errorWithCode('INVALID_ARGUMENTS', 'Turn has already been settled.');
            const previous = binding.turnId;
            await settle(previous, 'unknown');
            await finishActivity(previous, 'done');
            turn = params.turn ?? turn + 1;
            binding = { turnId: String(turn), trustedTurn: true,
              ...(params.learningIntent ? { learningIntent: { granted: true, turnId: String(turn), expiresAt: Date.now() + 300000 } } : {}) };
            await settleImplicit();
            activity.beginTurn({ ...app.createContext({}), turnId: String(turn), trustedTurn: true });
            const stopped = await stopSnapshot();
            if (stopped.latched) await stop.resume(stopped.stopGeneration, { trustedTurn: true, source: params.source });
            return controlSession(params);
          }),
          onSessionEnd: params => transitionTurn(async () => {
            controlSession(params);
            if (!binding.turnId && params.turn === turn) {
              await settle();
              return controlSession(params);
            }
            if (params.turn !== undefined && String(params.turn) !== binding.turnId) throw errorWithCode('INVALID_ARGUMENTS', 'Turn does not match the active turn.');
            const previous = binding.turnId;
            binding = {};
            try {
              await settle(previous, params.reason === 'stopped' ? 'stopped' : params.reason === 'failed' ? 'failed' : 'done');
            } finally {
              app.clearPlannedTurn(previous);
              await finishActivity(previous, params.reason);
            }
            return controlSession(params);
          }),
          async onResume({ expectedGeneration }) {
            if (!stop) throw errorWithCode('WCU_STOP_UNAVAILABLE', 'Windows stop ledger is unavailable.');
            const generation = expectedGeneration ?? (await stop.read()).stopGeneration;
            const result = await stop.resume(generation);
            if (!result.accepted) throw errorWithCode('WCU_STOP_GENERATION_MISMATCH', 'Stop generation changed.');
            return { resumed: true, generation: result.state.stopGeneration };
          },
          async onStop({ browserSession, scope }) {
            if (browserSession) app.cancelWorkspace(browserSession);
            else if (stop) await stop.publish('local-stop');
            else throw errorWithCode('WCU_STOP_UNAVAILABLE', 'Windows stop ledger is unavailable.');
            return { stopped: true, scope, browserSession, generation: (await stopSnapshot()).stopGeneration };
          },
          onApprove: approve,
          async onConfigReload() {
            const reload = watcher.reloadFromDisk();
            return reload.promise ? await reload.promise : reload;
          },
          onOverlayPreview: previewOverlay,
          onDiagnosticsRecent: diagnostics?.recent,
          async onHealth(params) {
            const snapshot = await stopSnapshot();
            return { instanceId, version, workMode: runtimeWorkMode, session: controlSession(params),
              stop: { ...snapshot, generation: snapshot.stopGeneration, stopped: snapshot.latched }, configNotices: startup.configNotices };
          },
        });
      })();
      controlReady.catch(error => process.stderr.write(`Local control: ${error.message}\n`));
    },
    async close() {
      if (closing) return;
      closing = true;
      clearTimeout(idleTimer);
      learner.stopScheduler();
      await controlReady?.catch(() => {});
      watcher.close();
      await channel?.close();
      hostPorts.close();
      activity.close();
      unsubscribeStop?.();
      unsubscribeActivity?.();
      await Promise.allSettled([desktop?.close(), stop?.close(), learner.close()]);
      directory?.close({ remove: true });
    },
  };
}
