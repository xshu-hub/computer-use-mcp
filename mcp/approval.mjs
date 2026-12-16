// Route policy checks through CLI pre-authorization, MCP elicitation or a
// native Windows/WSL2 prompt. All paths share one deadline and recheck the
// operation after approval before issuing a grant.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as defaultPolicy from './policy.mjs';
import { overlayLocale, overlayStrings, systemLocale } from './overlay-strings.mjs';
import { backendEnv, isWsl } from './data-paths.mjs';
import { DEFAULT_CONFIG } from './settings-schema.mjs';
import { stableStringify } from './control-channel.mjs';
import { USER_CONNECT } from './catalog.mjs';
import { STOPPED } from './stop-ledger.mjs';

const SHORT_TOOL = name => String(name ?? '').replace(/^(?:mcp__[^_]+__|web:)?windows_computer_use_/, '');
const WRITE_TOOLS = new Set([
  'click', 'double_click', 'move', 'drag', 'scroll', 'type_text', 'keypress',
  'focus', 'invoke', 'set_value', 'activate_window', 'close_window', 'move_window',
  'launch_app', 'batch',
]);

export const APPROVAL_UI_STRINGS = Object.freeze({
  zh: Object.freeze({
    title: 'Computer Use MCP · 操作确认',
    allow: '允许',
    deny: '拒绝',
    guardedWrite: '受保护模式：允许执行以下操作吗？',
    strictWrite: '严格模式：允许执行以下受限操作吗？',
    waitingProgress: '等待用户确认操作…',
  }),
  en: Object.freeze({
    title: 'Computer Use MCP · Action Approval',
    allow: 'Allow',
    deny: 'Deny',
    guardedWrite: 'Guarded mode: allow running this action?',
    strictWrite: 'Strict mode: allow running this restricted action?',
    waitingProgress: 'Waiting for user approval…',
  }),
  ru: Object.freeze({
    title: 'Computer Use MCP · Подтверждение действия',
    allow: 'Разрешить',
    deny: 'Отклонить',
    guardedWrite: 'Защищённый режим: разрешить выполнение этого действия?',
    strictWrite: 'Строгий режим: разрешить выполнение этого ограниченного действия?',
    waitingProgress: 'Ожидание подтверждения пользователя…',
  }),
});

export function approvalPromptStrings(locale) {
  const key = overlayLocale(locale);
  return {
    locale: key,
    ...(APPROVAL_UI_STRINGS[key] ?? APPROVAL_UI_STRINGS.en),
    overlay: overlayStrings(key),
  };
}

export function computeApprovalDeadline({
  now = Date.now(),
  approvalTimeoutMs = 45000,
  callDeadlineMs = Infinity,
  clientDeadlineMs = Infinity,
} = {}) {
  const timeout = Math.max(1, Number(approvalTimeoutMs) || 45000);
  const candidates = [now + timeout];
  if (Number.isFinite(callDeadlineMs)) candidates.push(callDeadlineMs);
  if (Number.isFinite(clientDeadlineMs)) candidates.push(clientDeadlineMs);
  return Math.min(...candidates);
}

export function isInteractiveDesktopAvailable(env = process.env, { platform = process.platform } = {}) {
  if (env.NODE_ENV === 'test' && env.WCU_TEST_NO_TAKEOVER === '1') return false;
  if (env.WCU_HEADLESS === '1' || env.CI === 'true' || env.CI === '1') return false;
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return false;
  if (platform === 'win32') {
    const session = String(env.SESSIONNAME ?? '').trim().toLowerCase();
    if (session === 'services') return false;
    return true;
  }
  if (isWsl(env, platform)) {
    return Boolean(env.WSL_INTEROP);
  }
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

// PowerShell STA WinForms approval dialog script communicating JSON via stdin/stdout.
export function buildNativeApprovalScript({ fixture = false } = {}) {
  const bootstrap = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$started = [Diagnostics.Process]::GetCurrentProcess().StartTime.ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture)",
    "[Console]::WriteLine((ConvertTo-Json -Compress @{ pid = $PID; started = $started }))",
    "$inputPipe = New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)",
    "$raw = $inputPipe.ReadLine()",
    "if ($null -eq $raw) { exit }",
    "$req = ConvertFrom-Json -InputObject $raw",
  ];
  if (fixture) return [...bootstrap,
    "$prefix = Join-Path $env:WCU_APPROVAL_FIXTURE_ROOT ('consent-' + [guid]::Parse($req.attemptId).ToString('N'))",
    "$mutex = New-Object Threading.Mutex($false, [string]$req.legacyInputMutex)",
    "try { $owned = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned = $true }",
    "if (!$owned) { [Console]::WriteLine('{\"decision\":\"busy\"}'); exit }",
    "$cancel = $inputPipe.ReadLineAsync()",
    "$end = [DateTime]::UtcNow.AddMilliseconds([int]$req.timeoutMs)",
    "$decision = 'timeout'",
    "try { [IO.File]::WriteAllText($prefix + '.shown', [string]$PID); [Console]::WriteLine('{\"status\":\"shown\"}'); " +
      "while ([DateTime]::UtcNow -lt $end) { if ([IO.File]::Exists($prefix + '.decision')) { $decision = [IO.File]::ReadAllText($prefix + '.decision').Trim(); break }; " +
      "if ($cancel.IsCompleted) { $decision = 'allow'; break }; Start-Sleep -Milliseconds 10 }; " +
      "[Console]::WriteLine((ConvertTo-Json -Compress @{ decision = $decision })); " +
      "if ($cancel.IsCompleted) { Start-Sleep -Milliseconds 350 }; " +
      "[IO.File]::WriteAllText($prefix + '.closed', [string]$PID) } finally { $mutex.ReleaseMutex(); $mutex.Dispose() }",
  ].join('; ');
  return [...bootstrap,
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$form = New-Object System.Windows.Forms.Form",
    "$form.Text = [string]$req.title",
    "$form.Width = 520",
    "$form.Height = 280",
    "$form.StartPosition = 'CenterScreen'",
    "$form.TopMost = $true",
    "$form.FormBorderStyle = 'FixedDialog'",
    "$form.MaximizeBox = $false",
    "$form.MinimizeBox = $false",
    "$label = New-Object System.Windows.Forms.TextBox",
    "$label.Multiline = $true",
    "$label.ReadOnly = $true",
    "$label.ScrollBars = 'Vertical'",
    "$label.Left = 16; $label.Top = 16; $label.Width = 472; $label.Height = 164",
    "$label.Text = [string]$req.message",
    "$allowBtn = New-Object System.Windows.Forms.Button",
    "$allowBtn.Text = [string]$req.allowLabel",
    "$allowBtn.Left = 296; $allowBtn.Top = 196; $allowBtn.Width = 90; $allowBtn.Height = 32",
    "$allowBtn.DialogResult = [System.Windows.Forms.DialogResult]::OK",
    "$denyBtn = New-Object System.Windows.Forms.Button",
    "$denyBtn.Text = [string]$req.denyLabel",
    "$denyBtn.Left = 398; $denyBtn.Top = 196; $denyBtn.Width = 90; $denyBtn.Height = 32",
    "$denyBtn.DialogResult = [System.Windows.Forms.DialogResult]::Cancel",
    "$form.AcceptButton = $denyBtn",
    "$form.CancelButton = $denyBtn",
    "$form.Controls.AddRange(@($label, $allowBtn, $denyBtn))",
    "$timer = New-Object System.Windows.Forms.Timer",
    "$timer.Interval = 50",
    "$end = [DateTime]::UtcNow.AddMilliseconds([int]$req.timeoutMs)",
    "$cancel = $inputPipe.ReadLineAsync()",
    "$script:reason = $null",
    "$timer.Add_Tick({ if ($cancel.IsCompleted -or [DateTime]::UtcNow -ge $end) { $script:reason = if ($cancel.IsCompleted) { 'cancelled' } else { 'timeout' }; $form.Close() } })",
    "$form.Add_Shown({ [Console]::WriteLine('{\"status\":\"shown\"}') })",
    "$mutex = if ($req.legacyInputMutex) { New-Object Threading.Mutex($false, [string]$req.legacyInputMutex) }",
    "if ($mutex) { try { $owned = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned = $true }; if (!$owned) { [Console]::WriteLine('{\"decision\":\"busy\"}'); exit } }",
    "try { if ($cancel.IsCompleted) { $script:reason = 'cancelled' } else { $timer.Start(); $dialogResult = $form.ShowDialog() } } finally { $timer.Dispose(); $form.Dispose(); if ($mutex) { $mutex.ReleaseMutex(); $mutex.Dispose() } }",
    "$decision = if ($script:reason) { $script:reason } elseif ($dialogResult -eq [System.Windows.Forms.DialogResult]::OK) { 'allow' } else { 'deny' }",
    "ConvertTo-Json -Compress @{ decision = $decision }",
  ].join('; ');
}

function defaultSpawnNativeHelper(payload, { env = process.env, platform = process.platform, signal, deferDisplay = false, fixtureRoot }) {
  const exe = env.WINDOWS_CU_POWERSHELL || (platform === 'win32' || isWsl(env, platform) ? 'powershell.exe' : 'pwsh');
  const script = buildNativeApprovalScript({ fixture: Boolean(fixtureRoot) });
  const childEnv = backendEnv(env, [], { platform });
  if (fixtureRoot) childEnv.WCU_APPROVAL_FIXTURE_ROOT = fixtureRoot;
  const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const identity = Promise.withResolvers();
  const shown = Promise.withResolvers();
  const result = Promise.withResolvers();
  identity.promise.catch(() => {});
  shown.promise.catch(() => {});
  let forceTimer, exited = false, stdout = '', stderr = '', decision;
  const closed = new Promise(resolve => child.once('close', () => {
    exited = true;
    clearTimeout(forceTimer);
    signal?.removeEventListener('abort', cancel);
    resolve();
  }));
  const cancel = () => {
    if (exited || forceTimer) return;
    child.stdin.end();
    // Closing the pipe lets the dialog thread release the Windows mutex.
    forceTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* exited */ } }, 1500);
    forceTimer.unref();
  };
  const show = legacyInputMutex => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    child.stdin.write(JSON.stringify({ ...payload, legacyInputMutex }) + '\n');
    return shown.promise;
  };
  const fail = error => {
    identity.reject(error);
    shown.reject(error);
    result.reject(error);
  };
  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk;
    for (let end; (end = stdout.indexOf('\n')) !== -1;) {
      const line = stdout.slice(0, end);
      stdout = stdout.slice(end + 1);
      try {
        const message = JSON.parse(line);
        if (message.pid) identity.resolve(message);
        if (message.status === 'shown') shown.resolve(true);
        if (message.decision) decision = message.decision;
      } catch { /* stderr and exit status are used for diagnostics */ }
    }
  });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', error => { if (!forceTimer) fail(error); });
  child.once('error', fail);
  child.once('close', code => {
    const error = new Error(`Native approval helper exited (${code}): ${stderr.trim() || 'no JSON decision'}`);
    identity.reject(error);
    if (decision || signal?.aborted) {
      shown.resolve(false);
      result.resolve({ decision: signal?.aborted ? 'cancelled' : decision, exitCode: code });
    } else fail(error);
  });
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  if (!deferDisplay && !signal?.aborted) show().catch(fail);
  return { pid: child.pid, promise: result.promise, identity: identity.promise, closed, show, kill: cancel };
}

export function showBrokerApproval({ native, ctx, attemptId, prompt, env }) {
  const fixtureRoot = env.NODE_ENV === 'test' && native.native?.fixture && native.native.root;
  if (!fixtureRoot && !isInteractiveDesktopAvailable(env)) return { outcome: 'unavailable' };
  const deadline = Date.now() + Math.min(prompt.timeoutMs, Math.floor(ctx.deadlineMonoMs - performance.now()));
  const context = { ...ctx, deadline, attemptId };
  return native.runDesktopApprovalSlot(context, () => defaultSpawnNativeHelper({
    ...prompt, timeoutMs: Math.max(1, deadline - Date.now()), attemptId,
  }, { env, signal: ctx.signal, deferDisplay: true, fixtureRoot })).then(
    reply => ({ outcome: ['allow', 'deny', 'timeout', 'cancelled'].includes(reply?.decision) ? reply.decision : 'unavailable' }),
    () => ({ outcome: ctx.signal.aborted ? 'cancelled' : 'unavailable' }),
  );
}

function normalizeHotkeyChord(keys) {
  if (!Array.isArray(keys)) return '';
  return keys.map(k => String(k ?? '').trim().toLowerCase()).filter(Boolean).sort().join('+');
}

function checkBlockedHotkeys(toolName, args, blockedHotkeys) {
  if (!Array.isArray(blockedHotkeys) || !blockedHotkeys.length) return null;
  const blockedSet = new Set(
    blockedHotkeys.map(chord =>
      String(chord ?? '')
        .split('+')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean)
        .sort()
        .join('+'),
    ).filter(Boolean),
  );
  if (!blockedSet.size) return null;

  const inspectKeypress = input => {
    const chords = [];
    if (Array.isArray(input?.keys)) chords.push(input.keys);
    if (Array.isArray(input?.thenKeys)) {
      for (const next of input.thenKeys) if (Array.isArray(next)) chords.push(next);
    }
    for (const chord of chords) {
      const normalized = normalizeHotkeyChord(chord);
      if (blockedSet.has(normalized)) {
        return `WCU_POLICY_DENIED: hotkey "${chord.join('+')}" is blocked by policy.blockedHotkeys.`;
      }
    }
    return null;
  };

  const action = SHORT_TOOL(toolName);
  if (action === 'keypress') return inspectKeypress(args);
  if (action === 'batch' && Array.isArray(args?.steps)) {
    for (const step of args.steps) {
      if (SHORT_TOOL(step?.action) === 'keypress') {
        const denied = inspectKeypress(step?.arguments);
        if (denied) return denied;
      }
    }
  }
  return null;
}

function pathWithinRoots(filePath, roots, realpath = realpathSync) {
  if (!Array.isArray(roots) || !roots.length) return false;
  let fReal;
  try { fReal = realpath(filePath); } catch { return false; }
  for (const root of roots) {
    try {
      const rReal = realpath(root);
      const impl = /^[a-z]:/i.test(fReal) || /^[a-z]:/i.test(rReal) ? path.win32 : path;
      const rel = impl.relative(impl.resolve(rReal), impl.resolve(fReal));
      if (rel === '' || (!rel.startsWith('..' + impl.sep) && rel !== '..' && !impl.isAbsolute(rel))) {
        return true;
      }
    } catch { /* ignore */ }
  }
  return false;
}

function fileUrlToLocalPath(fileUrl) {
  try {
    return fileURLToPath(new URL(fileUrl));
  } catch {
    return null;
  }
}

// Apply each whitelist independently. A match waives approval only for the
// matching requirement.
export function filterUnwhitelistedRequirements(reqs, { config, env = process.env, realpath = realpathSync } = {}) {
  const allowLaunchArgs = Boolean(config?.policy?.allowLaunchArguments) || env.WCU_ALLOW_LAUNCH_ARGUMENTS === '1';
  const allowedPrograms = new Set([
    ...(config?.policy?.allowedLaunchPrograms ?? []),
    ...String(env.WCU_ALLOWED_LAUNCH_PROGRAMS ?? '').split('|'),
  ].map(s => s.trim().toLowerCase()).filter(Boolean));
  const allowedFileRoots = [
    ...(config?.browser?.allowedFileRoots ?? []),
    ...String(env.WCU_ALLOWED_FILE_ROOTS ?? '').split('|'),
  ].map(s => s.trim()).filter(Boolean);
  const allowedUploadRoots = [
    ...(config?.browser?.allowedUploadRoots ?? []),
    ...String(env.WCU_ALLOWED_UPLOAD_ROOTS ?? '').split('|'),
  ].map(s => s.trim()).filter(Boolean);

  const remaining = {
    launches: [],
    fileUrls: [],
    uploads: [],
    connectTargets: [...(reqs?.connectTargets ?? [])],
    userTabs: [],
    workflowRunEntries: [...(reqs?.workflowRunEntries ?? [])],
    workflowActionEntries: [...(reqs?.workflowActionEntries ?? [])],
  };

  // Only treat userTabs as unwhitelisted requirements when they actually appear
  // in an unapproved user-tabs registry entry (policy.mjs populates reqs.userTabs
  // for every tabKey seen, even dedicated agent tabs).
  const userTabsFile = env?.WCU_USER_TABS_FILE;
  if (userTabsFile && reqs?.userTabs?.size) {
    try {
      const parsed = JSON.parse(readFileSync(userTabsFile, 'utf8'));
      const tabs = parsed?.tabs ?? {};
      for (const tabKey of reqs.userTabs) {
        const entry = tabs[tabKey];
        if (entry?.requiresApproval && !entry.approved) remaining.userTabs.push(tabKey);
      }
    } catch {
      // If user-tabs file cannot be read, fail safe and keep them in remaining.
      remaining.userTabs.push(...reqs.userTabs);
    }
  }

  for (const launchKey of reqs?.launches ?? []) {
    // policy.mjs launchKey format: `${target.toLowerCase()}\0${arguments}`
    const rawKey = String(launchKey);
    const nulIdx = rawKey.indexOf('\0');
    const targetName = nulIdx !== -1 ? rawKey.slice(0, nulIdx) : rawKey;
    const lowerTarget = targetName.trim().toLowerCase();
    const whitelisted = allowLaunchArgs || allowedPrograms.has(lowerTarget);
    if (!whitelisted) remaining.launches.push(launchKey);
  }

  for (const fileUrl of reqs?.fileUrls ?? []) {
    const local = fileUrlToLocalPath(fileUrl);
    if (!local || !pathWithinRoots(local, allowedFileRoots, realpath)) {
      remaining.fileUrls.push(fileUrl);
    }
  }

  for (const entry of reqs?.uploadEntries ?? []) {
    const checkTarget = entry?.realPath || entry?.path;
    if (!checkTarget || !pathWithinRoots(checkTarget, allowedUploadRoots, realpath)) {
      remaining.uploads.push(entry);
    }
  }

  const totalRemaining =
    remaining.launches.length +
    remaining.fileUrls.length +
    remaining.uploads.length +
    remaining.connectTargets.length +
    remaining.userTabs.length +
    remaining.workflowRunEntries.length +
    remaining.workflowActionEntries.length;

  return { remaining, totalRemaining, allWhitelisted: totalRemaining === 0 };
}

function isConnectOperation(toolName, args) {
  return SHORT_TOOL(toolName) === 'set_value' &&
    typeof args?.elementId === 'string' &&
    USER_CONNECT.test(args.elementId.trim().replace(/^web:/, ''));
}

// Serialize native consent dialogs locally when no desktop arbiter is supplied.
function createFallbackDisplayArbiter() {
  let chain = Promise.resolve();
  return {
    async runTransaction(_target, _mode, context, execute) {
      let release;
      const prev = chain;
      chain = new Promise(resolve => { release = resolve; });
      try {
        await prev;
        if (context?.signal?.aborted) {
          const err = new Error('COMPUTER_USE_CANCELLED');
          err.code = 'COMPUTER_USE_CANCELLED';
          throw err;
        }
        return await execute({ slot: 'fallback-display-slot' });
      } finally {
        release();
      }
    },
  };
}

export function createApprovalManager({
  getConfig = () => DEFAULT_CONFIG,
  policy = defaultPolicy,
  approvalSecret = randomBytes(32).toString('hex'),
  stopBus = null,
  desktopArbiter = null,
  preAuthStore = null,
  spawnHelper = defaultSpawnNativeHelper,
  isDesktopInteractive = isInteractiveDesktopAvailable,
  brokerConsent,
  onConsentStateChange = () => {},
  getBaseEnv = () => process.env,
  now = Date.now,
  progressHeartbeatMs = 5000,
  platform = process.platform,
} = {}) {
  const arbiter = desktopArbiter ?? createFallbackDisplayArbiter();
  const activeConsent = { current: null };

  function buildPolicyEnv(config, extraEnv = {}) {
    const base = { ...getBaseEnv(), ...extraEnv };
    if (config?.policy?.allowLaunchArguments) base.WCU_ALLOW_LAUNCH_ARGUMENTS = '1';
    if (config?.policy?.allowedLaunchPrograms?.length) {
      base.WCU_ALLOWED_LAUNCH_PROGRAMS = config.policy.allowedLaunchPrograms.join('|');
    }
    if (config?.browser?.allowedFileRoots?.length) {
      base.WCU_ALLOWED_FILE_ROOTS = config.browser.allowedFileRoots.join('|');
    }
    if (config?.browser?.allowedUploadRoots?.length) {
      base.WCU_ALLOWED_UPLOAD_ROOTS = config.browser.allowedUploadRoots.join('|');
    }
    return base;
  }

  function currentStopGeneration() {
    if (!stopBus) return 0;
    if (typeof stopBus.getGeneration === 'function') return stopBus.getGeneration();
    if (Number.isInteger(stopBus.generation)) return stopBus.generation;
    return 0;
  }

  function isStopped() {
    if (!stopBus) return false;
    if (typeof stopBus.isStopped === 'function') return Boolean(stopBus.isStopped());
    return Boolean(stopBus.stopped);
  }

  function setConsentState(record) {
    activeConsent.current = record;
    onConsentStateChange(record ? { ...record } : null);
  }

  async function requestApproval({
    toolName,
    args = {},
    context = {},
    env = {},
    locale,
  } = {}) {
    const config = getConfig() ?? DEFAULT_CONFIG;
    const effectiveLocale = locale ?? env.WCU_LOCALE ?? getBaseEnv().WCU_LOCALE ?? systemLocale();
    const strings = approvalPromptStrings(effectiveLocale);
    const shortName = SHORT_TOOL(toolName);
    const inputArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};

    // Reject forged internal credentials supplied in tool arguments.
    if (
      Object.hasOwn(inputArgs, '_wcuApproval') ||
      Object.hasOwn(inputArgs, '_wcuSessionTools') ||
      Object.hasOwn(inputArgs, '_wcuTraceScope')
    ) {
      return {
        approved: false,
        status: 'denied',
        code: 'WCU_POLICY_DENIED',
        reason: 'WCU_POLICY_DENIED: approval credentials cannot be supplied by a tool caller.',
      };
    }

    // Check the configured blocked hotkeys.
    const blockedHotkeyReason = checkBlockedHotkeys(toolName, inputArgs, config.policy?.blockedHotkeys);
    if (blockedHotkeyReason) {
      return {
        approved: false,
        status: 'denied',
        code: 'WCU_POLICY_DENIED',
        reason: blockedHotkeyReason,
      };
    }

    const policyEnv = buildPolicyEnv(config, env);
    const fsOptions = { policy: config.policy, refScope: context.refScope };
    const prepared = policy.prepareApprovalCheck(toolName, inputArgs, policyEnv, strings.locale, undefined, fsOptions);
    const { decision, isWorkflowGate } = prepared;
    let reqs = prepared.reqs;

    // 1. Policy denials apply even in full-access mode.
    if (decision.kind === 'deny') {
      return {
        approved: false,
        status: 'denied',
        code: 'WCU_POLICY_DENIED',
        reason: decision.reason,
        displayReason: decision.displayReason,
      };
    }

    // 2. Guarded and strict modes may require additional approval for writes.
    let extraPolicyPrompt = null;
    const policyMode = config.policy?.mode ?? 'standard';
    const isWriteAction = WRITE_TOOLS.has(shortName);
    const allowedApps = (config.policy?.allowedApps ?? []).map(a => a.toLowerCase());

    if (policyMode === 'strict' && isWriteAction) {
      const targetHint = String(inputArgs.target ?? inputArgs.windowTitle ?? inputArgs.browserTab ?? '').toLowerCase();
      const matchedAllowed = allowedApps.length > 0 && allowedApps.some(app => targetHint.includes(app));
      if (!matchedAllowed) {
        extraPolicyPrompt = `${strings.strictWrite}\n${shortName}: ${JSON.stringify(inputArgs)}`;
      }
    } else if (policyMode === 'guarded' && isWriteAction && decision.kind === 'allow') {
      const targetHint = String(inputArgs.target ?? inputArgs.windowTitle ?? inputArgs.browserTab ?? '').toLowerCase();
      const matchedAllowed = allowedApps.length > 0 && allowedApps.some(app => targetHint.includes(app));
      if (!matchedAllowed) {
        extraPolicyPrompt = `${strings.guardedWrite}\n${shortName}: ${JSON.stringify(inputArgs)}`;
      }
    }

    // A fully whitelisted operation can be sealed to its approved file or
    // program. A prompt for a separate requirement must only grant that requirement.
    if (decision.kind === 'allow' && !extraPolicyPrompt) {
      if (['launch_app', 'set_value', 'batch'].includes(shortName)) {
        const whitelisted = policy.collectApprovalRequirements(toolName, inputArgs, policyEnv, { ...fsOptions, collectWhitelisted: true });
        if ((whitelisted.launches.size || whitelisted.fileUrls.size || whitelisted.uploadEntries.length) &&
            filterUnwhitelistedRequirements(whitelisted, { config, env: policyEnv }).allWhitelisted) {
          fsOptions.collectWhitelisted = true;
          reqs = whitelisted;
        }
      }
      if (!fsOptions.collectWhitelisted) {
        return {
          approved: true,
          status: 'allowed',
          channel: 'policy-allow',
          grant: null,
          reqs,
        };
      }
    }

    // 3. Per-requirement whitelist filtering (independent of WCU_APPROVAL_SECRET!).
    const whitelistCheck = filterUnwhitelistedRequirements(reqs, { config, env: policyEnv });
    const hardened = Boolean(extraPolicyPrompt || reqs.guardedActions?.size);
    const needsPrompt = hardened || (decision.kind === 'ask' && !whitelistCheck.allWhitelisted);

    const snapshotBefore = {
      args: stableStringify(inputArgs),
      uploads: stableStringify(reqs.uploadEntries ?? []),
      workflows: stableStringify(reqs.workflowRunEntries ?? []),
      workflowActions: stableStringify(reqs.workflowActionEntries ?? []),
    };

    const stopGenAtStart = currentStopGeneration();
    if (isStopped()) {
      return {
        approved: false,
        status: 'stopped',
        code: 'COMPUTER_USE_STOPPED_BY_USER',
        reason: STOPPED,
      };
    }

    // Helper: post-approval TOCTOU re-verification & single-use HMAC grant minting.
    const finalizeGrant = async (channel, consentAttemptId = null) => {
      if (context.signal?.aborted) {
        return { approved: false, status: 'cancelled', code: 'COMPUTER_USE_CANCELLED', reason: 'COMPUTER_USE_CANCELLED' };
      }
      if (isStopped() || currentStopGeneration() !== stopGenAtStart) {
        return { approved: false, status: 'stopped', code: 'COMPUTER_USE_STOPPED_BY_USER', reason: STOPPED };
      }
      if (stableStringify(inputArgs) !== snapshotBefore.args) {
        return {
          approved: false,
          status: 'target-changed',
          code: 'WCU_APPROVAL_REQUIRED',
          reason: 'WCU_APPROVAL_REQUIRED: arguments changed after approval request.',
        };
      }
      const liveReqs = policy.collectApprovalRequirements(toolName, inputArgs, policyEnv, fsOptions);
      if (
        stableStringify(liveReqs.uploadEntries ?? []) !== snapshotBefore.uploads ||
        stableStringify(liveReqs.workflowRunEntries ?? []) !== snapshotBefore.workflows ||
        stableStringify(liveReqs.workflowActionEntries ?? []) !== snapshotBefore.workflowActions
      ) {
        return {
          approved: false,
          status: 'target-changed',
          code: 'WCU_APPROVAL_REQUIRED',
          reason: 'WCU_APPROVAL_REQUIRED: target file, workflow, or tab changed after approval request.',
        };
      }
      if (typeof context.reverifyTarget === 'function') {
        const verified = await context.reverifyTarget({ before: snapshotBefore, after: liveReqs });
        if (verified === false || (verified && verified.ok === false)) {
          return {
            approved: false,
            status: 'target-changed',
            code: 'WCU_APPROVAL_REQUIRED',
            reason: verified?.reason || 'WCU_APPROVAL_REQUIRED: target identity verification failed after approval.',
          };
        }
      }
      const grant = policy.mintGrant(toolName, inputArgs, approvalSecret, now(), {
        env: policyEnv,
        reqs: liveReqs,
        scope: context.scope,
      });
      return {
        approved: true,
        status: 'approved',
        channel,
        grant,
        reqs: liveReqs,
        consentAttemptId,
      };
    };

    // 3a. All requirements individually whitelisted -> skip prompt, still mint verified grant.
    if (!needsPrompt) {
      return finalizeGrant('whitelist');
    }

    // 4. policy.approvalMode === 'full-access' skips prompt ONLY for non-workflow gates.
    if (config.policy?.approvalMode === 'full-access' && !isWorkflowGate && !hardened) {
      return finalizeGrant('full-access');
    }

    // 5. Shared single deadline across all channels.
    const deadlineMs = computeApprovalDeadline({
      now: now(),
      approvalTimeoutMs: config.policy?.approvalTimeoutMs ?? 45000,
      callDeadlineMs: context.callDeadlineMs,
      clientDeadlineMs: context.clientDeadlineMs,
    });
    if (deadlineMs <= now()) {
      return {
        approved: false,
        status: 'timeout',
        code: 'WCU_APPROVAL_REQUIRED',
        reason: 'WCU_APPROVAL_REQUIRED: approval deadline expired before prompting.',
      };
    }

    // 6. Check trusted CLI pre-authorization store before prompting.
    if (preAuthStore) {
      const preAuth = preAuthStore.consume({
        tool: shortName,
        args: inputArgs,
        principal: context.principal || 'local-user',
        sessionId: context.sessionId || '',
        browserSession: context.browserSession || 'default',
        targetFingerprint: context.targetFingerprint || '',
        stopGeneration: stopGenAtStart,
      });
      if (preAuth) {
        return finalizeGrant('cli-preauth');
      }
    }

    // Wire a unified AbortController driven by caller signal, stopBus, and shared deadline.
    const ac = new AbortController();
    let abortReason = null;
    const triggerAbort = kind => {
      if (ac.signal.aborted) return;
      abortReason = kind;
      ac.abort(kind);
    };

    const onCallerAbort = () => triggerAbort('cancelled');
    if (context.signal) {
      if (context.signal.aborted) {
        return { approved: false, status: 'cancelled', code: 'COMPUTER_USE_CANCELLED', reason: 'COMPUTER_USE_CANCELLED' };
      }
      context.signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    let unsubscribeStop = null;
    if (stopBus && typeof stopBus.subscribe === 'function') {
      unsubscribeStop = stopBus.subscribe(() => triggerAbort('stopped'));
    }

    const remainingBeforeStart = Math.max(1, deadlineMs - now());
    const deadlineTimer = setTimeout(() => triggerAbort('timeout'), remainingBeforeStart);

    let heartbeatTimer = null;
    if (typeof context.notifyProgress === 'function' && progressHeartbeatMs > 0) {
      let tick = 0;
      heartbeatTimer = setInterval(() => {
        if (ac.signal.aborted) return;
        tick++;
        try {
          context.notifyProgress({
            progress: tick,
            message: strings.waitingProgress,
          });
        } catch { /* ignore */ }
      }, progressHeartbeatMs);
      heartbeatTimer.unref?.();
    }

    const displayMessage = extraPolicyPrompt && decision.kind === 'ask'
      ? `${decision.displayReason || decision.reason}\n\n${extraPolicyPrompt}`
      : (decision.kind === 'ask' ? (decision.displayReason || decision.reason) : extraPolicyPrompt);

    const channelPref = config.policy?.approvalChannel ?? 'auto';
    const canElicit = Boolean(context.capabilities?.elicitation && typeof context.elicit === 'function');
    const canNative = Boolean(brokerConsent || isDesktopInteractive(policyEnv, { platform }));

    const tryElicitation = async () => {
      if (!canElicit) return { status: 'unavailable' };
      try {
        const res = await context.elicit(
          {
            title: strings.title,
            message: displayMessage,
            tool: shortName,
            args: inputArgs,
            locale: strings.locale,
            deadlineMs,
          },
          { signal: ac.signal, deadlineMs },
        );
        if (ac.signal.aborted) return { status: abortReason || 'cancelled' };
        if (res?.unavailable) return { status: 'unavailable' };
        if (res?.approved === true || (res?.action === 'accept' && res?.content?.approved !== false)) {
          return { status: 'approved' };
        }
        if (res?.action === 'decline' || res?.action === 'cancel' || res?.approved === false) {
          return { status: 'declined' };
        }
        return { status: 'declined' };
      } catch (error) {
        if (ac.signal.aborted) return { status: abortReason || 'cancelled' };
        if (error?.code === -32601 || error?.code === 'WCU_ELICITATION_UNSUPPORTED' || /Method not found|unsupported/i.test(String(error?.message))) {
          return { status: 'unavailable' };
        }
        return { status: 'error', error };
      }
    };

    const tryNative = async () => {
      if (!canNative) return { status: 'unavailable' };
      const attemptId = randomUUID();
      if (brokerConsent) {
        try {
          const reply = await brokerConsent(context, { attemptId, channel: 'native', prompt: {
            title: strings.title, message: displayMessage, allowLabel: strings.allow, denyLabel: strings.deny,
            locale: strings.locale, timeoutMs: Math.max(1, deadlineMs - now()),
          } }, ac.signal);
          if (ac.signal.aborted) return { status: abortReason || 'cancelled', attemptId };
          return { status: { allow: 'approved', timeout: 'timeout', deny: 'declined' }[reply?.outcome] ?? 'unavailable', attemptId };
        } catch (error) {
          return { status: ac.signal.aborted ? abortReason || 'cancelled' : 'unavailable', error, attemptId };
        }
      }
      if (typeof arbiter.runDesktopApprovalSlot === 'function') {
        try {
          const reply = await arbiter.runDesktopApprovalSlot({ signal: ac.signal, deadline: deadlineMs,
            stopGeneration: stopGenAtStart, connectionId: context.connectionId, attemptId }, () => spawnHelper({
            title: strings.title, message: displayMessage, allowLabel: strings.allow, denyLabel: strings.deny,
            locale: strings.locale, timeoutMs: Math.max(1, deadlineMs - now()), attemptId,
          }, { env: policyEnv, platform, signal: ac.signal, deferDisplay: true }));
          if (ac.signal.aborted) return { status: abortReason || 'cancelled', attemptId };
          return { status: { allow: 'approved', timeout: 'timeout', deny: 'declined' }[reply?.decision] ?? 'unavailable', attemptId };
        } catch (error) {
          return { status: ac.signal.aborted ? abortReason || 'cancelled' : 'unavailable', error, attemptId };
        }
      }
      try {
        return await arbiter.runTransaction(
          'desktop',
          'approval',
          {
            signal: ac.signal,
            deadlineMs,
            stopGeneration: stopGenAtStart,
            requestId: context.requestId ?? attemptId,
            attemptId,
          },
          async () => {
            if (ac.signal.aborted) return { status: abortReason || 'cancelled' };
            const rem = Math.max(1, deadlineMs - now());
            setConsentState({
              attemptId,
              requestId: context.requestId ?? null,
              state: 'starting',
              pid: null,
              deadlineMs,
              startedAt: now(),
            });

            let handle;
            try {
              handle = spawnHelper(
                {
                  title: strings.title,
                  message: displayMessage,
                  allowLabel: strings.allow,
                  denyLabel: strings.deny,
                  locale: strings.locale,
                  timeoutMs: rem,
                  attemptId,
                },
                { env: policyEnv, platform, signal: ac.signal },
              );
            } catch (error) {
              setConsentState(null);
              return { status: 'unavailable', error };
            }

            setConsentState({
              attemptId,
              requestId: context.requestId ?? null,
              state: 'waiting',
              pid: handle?.pid ?? null,
              deadlineMs,
              startedAt: now(),
            });

            const onAbortKill = () => {
              try { handle?.kill?.(); } catch { /* ignore */ }
            };
            ac.signal.addEventListener('abort', onAbortKill, { once: true });

            try {
              const reply = await handle.promise;
              setConsentState({
                attemptId,
                requestId: context.requestId ?? null,
                state: 'closing',
                pid: handle?.pid ?? null,
                deadlineMs,
              });
              // Discard late replies after cancel/stop/timeout!
              if (ac.signal.aborted) {
                return { status: abortReason || 'cancelled', attemptId };
              }
              if (reply?.decision === 'allow') return { status: 'approved', attemptId };
              if (reply?.decision === 'timeout') return { status: 'timeout', attemptId };
              return { status: 'declined', attemptId };
            } catch (error) {
              if (ac.signal.aborted) return { status: abortReason || 'cancelled', attemptId };
              return { status: 'unavailable', error, attemptId };
            } finally {
              ac.signal.removeEventListener('abort', onAbortKill);
              setConsentState(null);
            }
          },
        );
      } catch (error) {
        setConsentState(null);
        if (ac.signal.aborted) return { status: abortReason || 'cancelled', attemptId };
        return { status: 'unavailable', error, attemptId };
      }
    };

    try {
      let outcome;
      let usedChannel = null;

      if (channelPref === 'elicitation') {
        usedChannel = 'elicitation';
        outcome = await tryElicitation();
      } else if (channelPref === 'native') {
        usedChannel = 'native';
        outcome = await tryNative();
      } else {
        // auto: prefer elicitation if supported; fall back to native ONLY when
        // elicitation is unavailable (NEVER retry on native after explicit decline!).
        if (canElicit) {
          usedChannel = 'elicitation';
          outcome = await tryElicitation();
          if (outcome.status === 'unavailable' && !ac.signal.aborted) {
            usedChannel = 'native';
            outcome = await tryNative();
          }
        } else {
          usedChannel = 'native';
          outcome = await tryNative();
        }
      }

      if (outcome.status === 'approved') {
        return finalizeGrant(usedChannel, outcome.attemptId ?? null);
      }
      if (outcome.status === 'declined') {
        return {
          approved: false,
          status: 'declined',
          channel: usedChannel,
          code: 'WCU_APPROVAL_DENIED',
          reason: 'WCU_APPROVAL_DENIED: user declined the operation.',
        };
      }
      if (outcome.status === 'stopped') {
        return {
          approved: false,
          status: 'stopped',
          channel: usedChannel,
          code: 'COMPUTER_USE_STOPPED_BY_USER',
          reason: STOPPED,
        };
      }
      if (outcome.status === 'cancelled') {
        return {
          approved: false,
          status: 'cancelled',
          channel: usedChannel,
          code: 'COMPUTER_USE_CANCELLED',
          reason: 'COMPUTER_USE_CANCELLED',
        };
      }
      if (outcome.status === 'timeout') {
        return {
          approved: false,
          status: 'timeout',
          channel: usedChannel,
          code: 'WCU_APPROVAL_REQUIRED',
          reason: 'WCU_APPROVAL_REQUIRED: approval timed out.',
        };
      }

      // Special fallback for b…:connect when attachUser is enabled and neither
      // elicitation nor native dialog is available.
      if (isConnectOperation(toolName, inputArgs) && config.browser?.attachUser) {
        return {
          approved: true,
          status: 'browser-native-allow',
          channel: 'browser-native',
          grant: null,
          reqs,
        };
      }

      return {
        approved: false,
        status: 'unavailable',
        channel: usedChannel,
        code: 'WCU_APPROVAL_REQUIRED',
        reason: `WCU_APPROVAL_REQUIRED: no interactive approval channel is available (${decision.reason}).`,
      };
    } finally {
      clearTimeout(deadlineTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (context.signal) context.signal.removeEventListener('abort', onCallerAbort);
      if (unsubscribeStop) unsubscribeStop();
    }
  }

  return {
    approvalSecret,
    requestApproval,
    getActiveConsent: () => (activeConsent.current ? { ...activeConsent.current } : null),
  };
}
