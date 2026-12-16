// Manual acceptance contracts mirror workplan-m2m3 section 5. A true value is an
// operator observation backed by a file, never a default in a generated form.
const facts = (...keys) => Object.fromEntries(keys.map(key => [key, { equals: true }]));
const repeat = (variants, checks) => Object.fromEntries(variants.flatMap(variant =>
  Object.entries(checks).map(([key, expected]) => [variant + '.' + key, expected])));
const exactly = equals => ({ equals });
const atLeast = min => ({ min, integer: true });
const atMost = max => ({ max });
const text = { description: true };
const none = exactly(0);

export const manualRequirements = Object.freeze({
  'M2-LIVE-BROWSER': {
    ...repeat(['chrome', 'edge'], facts('unpackedMv3', 'consent', 'revoke', 'reconnect', 'detached')),
    ...repeat(['chrome', 'edge', 'brave', 'chromium'], { executableAndVersion: text }),
    ...facts('recordReplay', 'librarySingleConsumption', 'downloadsAttributed', 'distinctApprovedTabs', 'agentPageMarkersMatch'),
    approvedFrontends: atLeast(4), mv3Listeners: exactly(1), worstDiscoveryMsWithoutConfirmation: atMost(5000),
    agentConnections: exactly(1), overlappingSubagents: atLeast(4), concurrentDesktopTransactions: exactly(1),
    crossTabWrites: none, orphanSessions: none,
  },
  'M2-LIVE-CLIENTS': {
    ...repeat(['claudeDesktop', 'claudeCode', 'codex', 'cursor', 'antigravity', 'geminiCli'], {
      clientAndProtocol: text, processCount: atLeast(1), concurrency: text,
      ...facts('health', 'listWindows', 'filePng', 'validatedDynamicCall', 'batchArguments', 'caseParametersAndValues',
        'thenKeys', 'schemaRelaxed', 'noElicitationFallback'),
      wikiRead: exactly(6), inlinePngOrFallback: text, elicitationOrFallback: text, nativeSchemaOrFallback: text,
    }),
    ...repeat(['legacyHttp', 'modernHttp'], facts('authenticated', 'session', 'cancel', 'reconnect', 'uiTokenRejected')),
    ...facts('sameWindowsWsl2Broker', 'sidAndSessionIsolation', 'otherUserRejected', 'crossControl', 'spaceCjkDriveLinuxRoot',
      'wslgBrowserRouted', 'stopBusShared'),
  },
  'M2-LIVE-DESKTOP': {
    ...repeat(['directNoConfig', 'quietEmptyConfig'], facts('realInput', 'hiddenDesktop')),
    ...facts('mixedDpi', 'negativeMonitorLayoutRestart', 'nameAndPermissionRecheck', 'oneOverlayLockShortcut',
      'oneBrokerAndTakeover', 'hiddenSurvivesFrontendKill', 'approvalShownAndClosed', 'focusRecovered',
      'officeClipboard', 'editClipboard', 'chromiumClipboard', 'keysAndMouseReleased'),
    frontends: atLeast(4), healthyAfterKill: atLeast(3),
    ...repeat(['windowsEsc', 'windowsMv3', 'wsl2Esc', 'wsl2Mv3'], {
      warmSamples: atLeast(30), stopP95Ms: atMost(150), healthyWorkerMs: atMost(2000), dispatchAfterStop: none,
    }),
    busyDesktopSeconds: atLeast(5), warmCdpTargets: atLeast(4), backgroundP95IncreasePercent: { min: -100, max: 15 },
    soakSeconds: atLeast(1800), orphanSessions: none, orphanPipes: none, orphanTickets: none, orphanContexts: none, orphanLeases: none,
  },
  'M2-LIVE-VISION': {
    ...facts('pythonCpu', 'pythonCuda', 'segoeGlyphs', 'ocrCjk', 'smallText', 'mixedDpi', 'occluded', 'translationRechecked',
      'defaultThreeStageCapture', 'anonymousReferenceOperable'),
    verifiedModelHashes: exactly(5), leakedDiscoveryFields: none,
    ...repeat(['noOccludedFallback', 'printWindowOnly'], facts('screenshotRejects', 'snapshotRejects', 'ocrRejects', 'confirmVisualPointRejects')),
  },
  'M2-LIVE-COEXIST': {
    ...facts('sharedBrokerIsolatedFrontends', 'inputV1Mutex', 'allStopV1', 'legacyHostIntact', 'legacyExtensionIntact',
      'migrationSourceIntact', 'chromeAndEdgeHostRegistration', 'unpackedExtension', 'configMigrationIdempotent', 'activeProfileMigrationRefused'),
    overwrittenLegacyFiles: none,
  },
  'M3-LIVE-NATIVE': {
    ...repeat(['powershell51', 'pwsh7'], facts('ocr', 'languagePacks', 'pathsWithSpaces', 'cancelExit')),
    ...facts('preview1800ms', 'preview60000ms', 'dragPersists', 'clickThrough', 'shortcutRestored'),
    stuckInputOrOverlay: none,
  },
  'M3-LIVE-OPS': {
    ...repeat(['zh', 'en'], facts('localWizard', 'preview', 'savedSettings')),
    ...facts('isolatedManagedRoot', 'busyRefusal', 'offlineRecovery', 'checkDisabledNoNetwork',
      'officialMirror', 'tencentMirror', 'taobaoMirror', 'verifiedRollback', 'oldVersionUsable'),
    writesOutsideFixture: none,
  },
  'M3-LIVE-LEARNING': {
    clientVersion: text, selectedProviderAndModel: text, samplingTurns: atLeast(2),
    ...facts('realClientSampling', 'samplingRequestBound', 'providerSelectedByUser', 'outOfRequestReview',
      'manualLearn', 'manualReview', 'rawFallback', 'redacted'),
    postCancelSampling: none, leakedFields: none, duplicateNotes: none,
  },
});
