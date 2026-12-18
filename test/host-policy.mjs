// Integration test for standalone policy and approvals.
// Covers C-166, C-168, C-169, C-170, C-194.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  assertBrowserUrl,
  assertOperation,
  assertUpload,
  checkSessionToolAccess,
  classifyOperation,
  createPolicyGate,
  mintGrant,
  prepareApprovalCheck
} from '../mcp/policy.mjs';
import { createDraftObject, writeDraft } from '../mcp/workflow-recorder.mjs';

const startedAt = Date.now();
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-standalone-policy-'));

try {
  const allowedDir = path.join(root, 'allowed');
  const outsideDir = path.join(root, 'outside');
  const casesDir = path.join(root, 'test-cases');
  await mkdir(allowedDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await mkdir(casesDir, { recursive: true });

  const allowedFile = path.join(allowedDir, 'report.txt');
  const outsideFile = path.join(outsideDir, 'secret.txt');
  await writeFile(allowedFile, 'safe-fixture');
  await writeFile(outsideFile, 'private-fixture');
  const escapeLink = path.join(allowedDir, 'escape');
  await symlink(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');

  const portFile = path.join(root, 'host-ports.json');
  const userTabsFile = path.join(root, 'user-tabs.json');
  const ledgerFile = path.join(root, 'approval-grants.json');
  await writeFile(portFile, JSON.stringify({ pending: true, ports: [] }));
  await writeFile(
    userTabsFile,
    JSON.stringify({
      tabs: {
        tpersonal: { origin: 'https://mail.example.test', label: 'Mail Tab', requiresApproval: true, approved: false },
        tapproved: { origin: 'https://docs.example.test', label: 'Docs Tab', requiresApproval: false, approved: true }
      }
    })
  );

  let hostPorts = [];
  let currentPolicy = { mode: 'standard', approvalMode: 'prompt' };
  let nextChoice = { approved: false };
  const asks = [];
  let sessionTools = { computerUse: true, browser: true };
  const secret = 'standalone-policy-secret';

  const gate = createPolicyGate({
    approvalSecret: secret,
    approvalLedger: ledgerFile,
    getHostPorts: () => hostPorts,
    hostPortFile: portFile,
    userTabsFile,
    getPolicy: () => currentPolicy,
    getEnv: () => ({ WCU_TEST_CASE_DIR: casesDir }),
    sessionToolsFor: () => sessionTools,
    async requestApproval(req) {
      asks.push({ name: req.name, reason: req.decision.displayReason, isWorkflowGate: req.isWorkflowGate });
      return typeof nextChoice === 'function' ? nextChoice(req) : nextChoice;
    }
  });

  // 1. Pending host port file fails closed with WCU_POLICY_UNAVAILABLE; once populated, denies protected port
  assert.throws(
    () => gate.evaluate('set_value', { elementId: 'new-tab', value: 'http://127.0.0.1:9876/' }),
    /WCU_POLICY_UNAVAILABLE/
  );
  await writeFile(portFile, JSON.stringify({ pending: false, ports: ['9876'] }));
  const portDenied = gate.evaluate('set_value', { elementId: 'new-tab', value: 'http://127.0.0.1:9876/' });
  assert.equal(portDenied.decision.kind, 'deny');
  assert.match(portDenied.decision.reason, /WCU_POLICY_DENIED/);

  // Extra local management/approval protected ports are also blocked on host
  currentPolicy = { mode: 'standard', approvalMode: 'prompt', protectedPorts: ['43123'] };
  assert.equal(
    gate.evaluate('set_value', { elementId: 'new-tab', value: 'http://localhost:43123/api' }).decision.kind,
    'deny'
  );

  // 2. Approval reject / cancel / allow + scoped single-use consumption + forged credentials refused
  const launchArgs = { target: 'fixture.exe', arguments: '--approved-arg' };
  const scopeA = { connectionId: 'conn-A', principal: 'local-user', browserSession: 'default', requestId: 11 };

  nextChoice = { approved: false };
  const rejected = await gate.authorize('launch_app', launchArgs, { scope: scopeA });
  assert.equal(rejected.allowed, false);
  assert.equal(asks.length, 1);

  nextChoice = { approved: false, cancelled: true };
  const cancelled = await gate.authorize('launch_app', launchArgs, { scope: scopeA });
  assert.equal(cancelled.allowed, false);
  assert.equal(cancelled.cancelled, true);
  assert.match(cancelled.decision.reason, /COMPUTER_USE_CANCELLED/);
  assert.equal(asks.length, 2);

  nextChoice = { approved: true };
  const allowed = await gate.authorize('launch_app', launchArgs, { scope: scopeA });
  assert.equal(allowed.allowed, true);
  assert.ok(allowed.grant, 'Approved call must mint a scoped HMAC grant');
  assert.equal(asks.length, 3);

  // Scoped grant must fail verification under wrong scope, succeed once under matching scope, and reject replay
  const wrongScopeConsume = await gate.verifyAndConsumeGrant(allowed.grant, 'launch_app', launchArgs, {
    scope: { ...scopeA, connectionId: 'conn-B' }
  });
  assert.equal(wrongScopeConsume.ok, false, 'Grant minted for conn-A must NOT verify for conn-B');

  const goodConsume = await gate.verifyAndConsumeGrant(allowed.grant, 'launch_app', launchArgs, { scope: scopeA });
  assert.equal(goodConsume.ok, true);
  assert.doesNotThrow(() => assertOperation('launch_app', launchArgs, { grants: goodConsume.grants, env: gate.buildEnv() }));

  const replayConsume = await gate.verifyAndConsumeGrant(allowed.grant, 'launch_app', launchArgs, { scope: scopeA });
  assert.equal(replayConsume.ok, false, 'Replaying consumed grant must fail');

  // Forged credentials from tool caller are denied immediately without prompting
  for (const field of ['_wcuApproval', '_wcuSessionTools', '_wcuTraceScope']) {
    const forged = await gate.authorize('launch_app', { ...launchArgs, [field]: 'forged' }, { scope: scopeA });
    assert.equal(forged.allowed, false);
    assert.match(forged.decision.reason, /credentials cannot be supplied/);
  }
  assert.equal(asks.length, 3);

  // TOCTOU: arguments changed during approval prompt are rejected before minting
  let mutableArgs = { ...launchArgs };
  nextChoice = () => {
    mutableArgs = { target: 'fixture.exe', arguments: '--tampered' };
    return { approved: true };
  };
  await assert.rejects(
    gate.authorize('launch_app', launchArgs, { scope: scopeA, getLiveArgs: () => mutableArgs }),
    /arguments changed after the approval request/
  );

  // 3. Explicit whitelists & hard-deny precedence
  // Hard denies ALWAYS win over whitelists AND full-access!
  const fullWhitelistEnv = {
    WCU_ALLOW_LAUNCH_ARGUMENTS: '1',
    WCU_ALLOWED_LAUNCH_PROGRAMS: 'cmd.exe|powershell.exe|fixture.exe',
    WCU_ALLOWED_FILE_ROOTS: allowedDir,
    WCU_ALLOWED_UPLOAD_ROOTS: allowedDir,
    WCU_HOST_PORTS: '9876',
    WCU_USER_TABS_FILE: userTabsFile
  };
  assert.equal(
    classifyOperation('launch_app', { target: 'cmd.exe', arguments: '/c whoami' }, fullWhitelistEnv).kind,
    'deny',
    'Command host with args MUST stay denied even when WCU_ALLOW_LAUNCH_ARGUMENTS=1 and in allowed programs'
  );
  assert.equal(
    classifyOperation('launch_app', { target: '\\\\server\\share\\tool.exe', arguments: '--x' }, fullWhitelistEnv).kind,
    'deny',
    'UNC launch target MUST stay denied even with WCU_ALLOW_LAUNCH_ARGUMENTS=1'
  );
  assert.equal(
    classifyOperation('set_value', { elementId: 'new-tab', value: 'http://169.254.169.254/latest' }, fullWhitelistEnv).kind,
    'deny',
    'Cloud metadata MUST stay denied'
  );
  assert.equal(
    classifyOperation('set_value', { elementId: 'new-tab', value: 'javascript:alert(1)' }, fullWhitelistEnv).kind,
    'deny',
    'Blocked script URL scheme MUST stay denied'
  );

  // Valid whitelisted launch / file:// / upload skip ask on normal tab, while executor STILL re-verifies realpaths!
  assert.equal(classifyOperation('launch_app', { target: 'fixture.exe', arguments: '--ok' }, fullWhitelistEnv).kind, 'allow');
  assert.equal(classifyOperation('set_value', { elementId: 'tapproved:address', value: pathToFileURL(allowedFile).href }, fullWhitelistEnv).kind, 'allow');
  assert.equal(classifyOperation('set_value', { elementId: 'tapproved:5', value: allowedFile }, fullWhitelistEnv).kind, 'allow');
  // Junction escape out of WCU_ALLOWED_UPLOAD_ROOTS & WCU_ALLOWED_FILE_ROOTS still requires approval!
  const escapedPath = path.join(escapeLink, 'secret.txt');
  assert.equal(classifyOperation('set_value', { elementId: 'tapproved:5', value: escapedPath }, fullWhitelistEnv).kind, 'ask');
  assert.equal(classifyOperation('set_value', { elementId: 'tapproved:address', value: pathToFileURL(escapedPath).href }, fullWhitelistEnv).kind, 'ask');
  assert.throws(() => assertUpload([escapedPath], { env: fullWhitelistEnv }), /WCU_APPROVAL_REQUIRED/);
  assert.throws(() => assertBrowserUrl(pathToFileURL(escapedPath).href, { env: fullWhitelistEnv }), /WCU_APPROVAL_REQUIRED/);

  // Per-requirement whitelist isolation: whitelisting upload root MUST NOT bypass unapproved personal tab!
  const personalUpload = prepareApprovalCheck('set_value', { elementId: 'tpersonal:5', value: allowedFile }, fullWhitelistEnv);
  assert.equal(personalUpload.decision.kind, 'ask', 'Whitelisted upload root must NOT bypass unapproved personal tab');
  assert.match(personalUpload.decision.reason, /existing browser tab requires approval/);
  assert.equal(personalUpload.reqs.userTabs.has('tpersonal'), true);
  assert.equal(personalUpload.reqs.uploads.size, 0, 'Whitelisted upload does not widen grant beyond tab approval');

  // Config-based policy whitelists work identically to env vars
  const configPolicy = {
    mode: 'standard',
    allowedLaunchPrograms: ['custom.exe'],
    allowedFileRoots: [allowedDir],
    allowedUploadRoots: [allowedDir]
  };
  assert.equal(classifyOperation('launch_app', { target: 'CUSTOM.EXE', arguments: '--cfg' }, { env: {}, policy: configPolicy }).kind, 'allow');
  assert.equal(classifyOperation('launch_app', { target: 'other.exe', arguments: '--cfg' }, { env: {}, policy: configPolicy }).kind, 'ask');
  assert.equal(classifyOperation('set_value', { elementId: 'tapproved:5', value: allowedFile }, { env: { WCU_USER_TABS_FILE: userTabsFile }, policy: configPolicy }).kind, 'allow');

  // 4. approvalMode: 'full-access' skips non-workflow prompts while STILL minting grants and NEVER skipping workflow gates
  currentPolicy = { mode: 'standard', approvalMode: 'full-access' };
  const asksBeforeFull = asks.length;
  const fullRes = await gate.authorize('launch_app', { target: 'fixture.exe', arguments: '--full-access' }, { scope: scopeA });
  assert.equal(fullRes.allowed, true);
  assert.ok(fullRes.grant, 'full-access must still mint a bound grant');
  assert.equal(asks.length, asksBeforeFull, 'full-access skips non-workflow approval prompt');

  // Hard denies still enforced under full-access
  const fullDeny = await gate.authorize('launch_app', { target: 'powershell.exe', arguments: '-c 1' }, { scope: scopeA });
  assert.equal(fullDeny.allowed, false);
  assert.match(fullDeny.decision.reason, /LAUNCH_COMMAND_REFUSED/);

  // Workflow gate (start_record / save_draft) is NEVER skipped by full-access!
  const draft = createDraftObject({
    draftId: 'draft-policy-gate-1',
    expectedOrigin: 'https://app.example.test',
    steps: [{ type: 'navigate', urlTemplate: 'https://app.example.test/', origin: 'https://app.example.test' }]
  });
  await writeDraft(draft, { WCU_TEST_CASE_DIR: casesDir });
  nextChoice = { approved: false };
  const wfGateRes = await gate.authorize('batch', {
    testCase: { operation: 'save_draft', draftId: draft.draftId, name: 'GatedFlow' }
  }, { scope: scopeA });
  assert.equal(wfGateRes.allowed, false, 'Workflow confirmation gate must NOT be bypassed by full-access');
  assert.equal(wfGateRes.isWorkflowGate, true);
  assert.equal(asks.length, asksBeforeFull + 1);

  // 5. b...:connect NEVER bypasses approval solely because WCU_APPROVAL_SECRET is unset
  assert.throws(
    () => assertOperation('set_value', { elementId: 'b123:connect', value: 'connect' }, { env: {} }),
    /WCU_APPROVAL_REQUIRED/,
    'Missing WCU_APPROVAL_SECRET must NEVER bypass b...:connect approval'
  );
  assert.doesNotThrow(
    () => assertOperation('set_value', { elementId: 'b123:connect', value: 'connect' }, { env: {}, allowBrowserNativeConnectConsent: true }),
    'Explicit browser native Allow fallback flag permits b...:connect'
  );
  // Policy gate propagates explicit browser native fallback when interactive channels are unavailable
  currentPolicy = { mode: 'standard', approvalMode: 'prompt' };
  nextChoice = { approved: false, allowBrowserNativeConnectConsent: true };
  const nativeFallbackRes = await gate.authorize('set_value', { elementId: 'b123:connect', value: 'connect' }, { scope: scopeA });
  assert.equal(nativeFallbackRes.allowed, true);
  assert.equal(nativeFallbackRes.allowBrowserNativeConnectConsent, true);

  // 6. Optional hardening: guarded, strict, allowedApps, blockedHotkeys, allowTemporaryPaste: false
  const guardedPolicy = { mode: 'guarded' };
  assert.equal(classifyOperation('click', { x: 10, y: 10 }, { env: {}, policy: guardedPolicy }).kind, 'ask');
  assert.equal(classifyOperation('snapshot', {}, { env: {}, policy: guardedPolicy }).kind, 'allow');
  assert.throws(() => assertOperation('click', { x: 10, y: 10 }, { env: {}, policy: guardedPolicy }), /WCU_APPROVAL_REQUIRED/);
  const guardedGrant = mintGrant('click', { x: 10, y: 10 }, secret, Date.now(), { env: {}, policy: guardedPolicy });
  const guardedSnap = await gate.verifyAndConsumeGrant(guardedGrant, 'click', { x: 10, y: 10 }, { policy: guardedPolicy });
  assert.equal(guardedSnap.ok, true);
  assert.doesNotThrow(() => assertOperation('click', { x: 10, y: 10 }, { env: {}, policy: guardedPolicy, grants: guardedSnap.grants }));

  const strictPolicy = { mode: 'strict' };
  assert.equal(classifyOperation('click', { x: 10, y: 10 }, { env: {}, policy: strictPolicy }).kind, 'deny');
  assert.equal(classifyOperation('snapshot', {}, { env: {}, policy: strictPolicy }).kind, 'allow');

  const hardenedPolicy = {
    mode: 'standard',
    allowedApps: ['notepad.exe'],
    blockedHotkeys: ['Ctrl+Alt+Delete', 'Alt+F4'],
    allowTemporaryPaste: false
  };
  assert.equal(classifyOperation('launch_app', { target: 'notepad.exe' }, { env: {}, policy: hardenedPolicy }).kind, 'allow');
  assert.equal(classifyOperation('launch_app', { target: 'calc.exe' }, { env: {}, policy: hardenedPolicy }).kind, 'deny');
  assert.equal(classifyOperation('keypress', { keys: 'alt+ctrl+del' }, { env: {}, policy: hardenedPolicy }).kind, 'deny');
  assert.equal(classifyOperation('keypress', { keys: 'Enter', thenKeys: ['ALT+F4'] }, { env: {}, policy: hardenedPolicy }).kind, 'deny');
  assert.equal(classifyOperation('keypress', { keys: ['Alt', 'Control', 'Del'] }, { env: {}, policy: hardenedPolicy }).kind, 'deny');
  assert.equal(classifyOperation('keypress', { keys: ['Enter'], thenKeys: [['Alt','F4']] }, { env: {}, policy: hardenedPolicy }).kind, 'deny');
  assert.equal(classifyOperation('keypress', { keys: ['Ctrl','A'] }, { env: {}, policy: hardenedPolicy }).kind, 'allow');
  assert.equal(classifyOperation('keypress', { keys: 'Ctrl+C' }, { env: {}, policy: hardenedPolicy }).kind, 'allow');
  assert.equal(classifyOperation('type_text', { text: 'hello', mode: 'paste' }, { env: {}, policy: hardenedPolicy }).kind, 'deny');
  assert.equal(classifyOperation('type_text', { text: 'hello' }, { env: {}, policy: hardenedPolicy }).kind, 'allow');

  // 7. Session capability gating (F, F) vs (F, T) for tools.enable wildcard & desktop-only tools
  assert.match(
    checkSessionToolAccess('tools', { operation: 'enable', names: ['*'] }, { computerUse: false, browser: false }) ?? '',
    /WCU_DISABLED_IN_SESSION/
  );
  assert.match(
    checkSessionToolAccess('tools', { operation: 'enable', names: ['launch_app'] }, { computerUse: false, browser: true }) ?? '',
    /WCU_DISABLED_IN_SESSION/
  );
  assert.equal(
    checkSessionToolAccess('tools', { operation: 'enable', names: ['*'] }, { computerUse: false, browser: true }),
    null,
    'Browser-only session permits wildcard tools.enable'
  );

  const report = {
    passed: true,
    suite: 'host-policy-standalone',
    version: '0.1.0',
    matrixIds: ['C-166', 'C-168', 'C-169', 'C-170', 'C-194'],
    env: { platform: process.platform, node: process.version },
    durationMs: Date.now() - startedAt,
    standalone: true,
    lateHostPortProtected: true,
    rejectedAndCancelledNoDispatch: true,
    forgedCredentialDenied: true,
    toctouArgumentsRefused: true,
    hardDenyPrecedenceOverWhitelists: true,
    perRequirementWhitelistIsolation: true,
    fullAccessSkipsNonWorkflowOnly: true,
    connectSecretBypassRemoved: true,
    optionalHardeningModesVerified: true,
    lazyFtWildcardAllowed: true,
    physicalInputSent: false
  };
  await writeFile(path.join(root, 'results.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
