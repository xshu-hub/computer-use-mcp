// M1 W1 Acceptance Test: same-user control channel, instance discovery/selection,
// auth token & userHash enforcement, per-session toggles with global config ceiling,
// trusted turn boundaries, resume generation validation, global vs scoped stop,
// CLI pre-authorization store, HostPortRegistry + policy.mjs integration, and
// control directory self-healing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createControlDirectoryManager } from '../mcp/control-directory.mjs';
import {
  createControlChannelServer,
  createHostPortRegistry,
  createPreAuthStore,
  listControlInstances,
  resolveTargetInstance,
  sendControlCommand,
} from '../mcp/control-channel.mjs';
import { isBlockedRuntimeRequestUrl } from '../mcp/policy.mjs';
import { currentPidNamespace } from '../mcp/browser-wsl.mjs';
import { DEFAULT_CONFIG } from '../mcp/settings-schema.mjs';
import { createLocalUiServer, createManagementService, runCli } from '../mcp/cli.mjs';
import { saveCase } from '../mcp/test-cases.mjs';
import { saveNote } from '../mcp/experience.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const startedAt = Date.now();
const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-m1-control-'));
const checks = [];

async function check(name, matrixIds, fn) {
  const t0 = Date.now();
  await fn();
  checks.push({ name, matrixIds, passed: true, durationMs: Date.now() - t0 });
}

try {
  if (process.platform === 'win32') {
    await check('control-directory-refuses-redirects-and-foreign-owner', ['C-154'], async () => {
      const controlRoot = path.join(scratch, 'redirect');
      const destination = path.join(scratch, 'other-files');
      mkdirSync(controlRoot);
      mkdirSync(destination);
      symlinkSync(destination, path.join(controlRoot, 'instances'), 'junction');
      await assert.rejects(listControlInstances({ controlRoot }), /Invalid control instances directory/);

      // Elevated Windows runners may create files owned by Administrators.
      // Exercise genuine owner mismatch whenever the token can set that SID.
      const otherRoot = path.join(scratch, 'other-owner');
      const dir = path.join(otherRoot, 'instances');
      mkdirSync(dir, { recursive: true });
      const command = [
        "$ErrorActionPreference='Stop'",
        '$id=[Security.Principal.WindowsIdentity]::GetCurrent()',
        '$admin=[Security.Principal.SecurityIdentifier]::new("S-1-5-32-544")',
        'if ([Security.Principal.WindowsPrincipal]::new($id).IsInRole($admin)) {',
        '$item=[IO.DirectoryInfo]::new($env:FIXTURE_DIR)',
        '$acl=$item.GetAccessControl()',
        '$acl.SetOwner($admin)',
        '$item.SetAccessControl($acl)',
        'Write-Output "foreign"',
        '}',
      ].join('\n');
      const result = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
        { windowsHide: true, encoding: 'utf8', env: { ...process.env, FIXTURE_DIR: dir } });
      if (result.trim() === 'foreign') {
        await assert.rejects(listControlInstances({ controlRoot: otherRoot }), /belongs to a different user/);
      }
    });
  }

  // 1. Single-instance auto-select, multi-instance ambiguity + explicit --instance, dead pruning
  await check('instance-discovery-auto-select-ambiguity-and-pruning', ['C-154', 'C-176', 'C-182'], async () => {
    const controlRoot = path.join(scratch, 'instances-test');
    const first = await createControlChannelServer({ controlRoot, instanceId: 'provision', version: pkg.version });
    await first.close();

    // Stale dead descriptor is pruned cleanly
    const deadFile = path.join(controlRoot, 'instances', 'dead-999999.json');
    const deadToken = path.join(controlRoot, 'instances', 'dead-999999.token');
    writeFileSync(deadFile, JSON.stringify({
      instanceId: 'dead-999999',
      pid: 999999,
      pipePath: '\\\\.\\pipe\\wcu-nonexistent-dead-pipe',
      tokenFile: deadToken,
      startedAt: 1,
    }), 'utf8');
    writeFileSync(deadToken, 'dead-token', 'utf8');

    const empty = await listControlInstances({ controlRoot });
    assert.equal(empty.length, 0);
    assert.equal(existsSync(deadFile), false, 'dead instance descriptor pruned');
    assert.equal(existsSync(deadToken), false, 'dead instance token pruned');
    await assert.rejects(() => resolveTargetInstance({ controlRoot }), err => err.code === 'WCU_INSTANCE_NOT_FOUND');

    const srv1 = await createControlChannelServer({ controlRoot, instanceId: 'inst-alpha', version: pkg.version });
    try {
      // Single live instance auto-selects without --instance
      const auto = await resolveTargetInstance({ controlRoot });
      assert.equal(auto.instanceId, 'inst-alpha');
      const ping = await sendControlCommand({ controlRoot, action: 'ping' });
      assert.equal(ping.instanceId, 'inst-alpha');
      assert.equal(ping.result.pong, true);

      // Two live instances require explicit --instance
      const srv2 = await createControlChannelServer({ controlRoot, instanceId: 'inst-beta', version: pkg.version });
      try {
        await assert.rejects(
          () => resolveTargetInstance({ controlRoot }),
          err => err.code === 'WCU_INSTANCE_AMBIGUOUS' && err.instances.length === 2,
        );
        const pingBeta = await sendControlCommand({ controlRoot, instanceId: 'inst-beta', action: 'ping' });
        assert.equal(pingBeta.instanceId, 'inst-beta');
        assert.equal(pingBeta.result.instanceId, 'inst-beta');
      } finally {
        await srv2.close();
      }
    } finally {
      await srv1.close();
    }
  });

  // 2. Authentication: missing/wrong token or mismatched userHash rejected
  await check('same-user-auth-enforcement', ['C-176', 'C-185'], async () => {
    const controlRoot = path.join(scratch, 'auth-test');
    const srv = await createControlChannelServer({ controlRoot, instanceId: 'inst-auth' });
    try {
      await assert.rejects(
        () => sendControlCommand({ pipePath: srv.pipePath, token: 'wrong-token', action: 'ping' }),
        err => err.code === 'WCU_CONTROL_UNAUTHORIZED',
      );
      await assert.rejects(
        () => sendControlCommand({ pipePath: srv.pipePath, token: '', action: 'ping' }),
        err => err.code === 'WCU_CONTROL_UNAUTHORIZED',
      );
      const validToken = readFileSync(srv.tokenFile, 'utf8').trim();
      await assert.rejects(
        () => sendControlCommand({ pipePath: srv.pipePath, token: validToken, userHash: 'other-user-hash', action: 'ping' }),
        err => err.code === 'WCU_CONTROL_UNAUTHORIZED',
      );
      await assert.rejects(
        () => sendControlCommand({ controlRoot, action: 'unknown.action' }),
        err => err.code === 'WCU_CONTROL_UNKNOWN_ACTION',
      );
    } finally {
      await srv.close();
    }
  });

  // 3. Per-session toggles respect global config ceiling, trigger toolsChanged, and track trusted turns
  await check('session-toggles-global-ceiling-and-trusted-turns', ['C-176', 'CFG-001', 'CFG-003', 'CFG-013'], async () => {
    const controlRoot = path.join(scratch, 'session-test');
    let liveConfig = structuredClone(DEFAULT_CONFIG);
    liveConfig.computerUseEnabled = false; // global ceiling disables desktop!
    const changedEvents = [];

    const srv = await createControlChannelServer({
      controlRoot,
      instanceId: 'inst-session',
      getConfig: () => liveConfig,
      onToolsChanged: ev => changedEvents.push(ev),
    });
    try {
      // Requesting computerUse=true while globally disabled is capped to false
      const setRes = await sendControlCommand({
        controlRoot,
        action: 'session.set',
        params: { sessionId: 'conn-1', computerUse: true, browser: false },
      });
      assert.equal(setRes.result.computerUse, false);
      assert.equal(setRes.result.browser, false);
      assert.equal(setRes.result.cappedByGlobal, true);
      assert.equal(changedEvents.length, 1);

      // Independent second session stays unaffected
      const conn2 = await sendControlCommand({
        controlRoot,
        action: 'session.status',
        params: { sessionId: 'conn-2' },
      });
      assert.equal(conn2.result.browser, true);
      assert.equal(conn2.result.computerUse, false, 'global ceiling applies to every session');

      // Trusted turn begin/end carry source='control-channel'
      const begin = await sendControlCommand({
        controlRoot,
        action: 'session.begin',
        params: { sessionId: 'conn-1' },
      });
      assert.equal(begin.result.turn, 1);
      assert.equal(begin.result.turnActive, true);
      assert.equal(begin.result.source, 'control-channel');

      const end = await sendControlCommand({
        controlRoot,
        action: 'session.end',
        params: { sessionId: 'conn-1' },
      });
      assert.equal(end.result.turnActive, false);
      assert.equal(end.result.source, 'control-channel');
    } finally {
      await srv.close();
    }
  });

  // 4. Stop (global vs scoped browserSession) & resume generation validation
  await check('stop-scoped-vs-global-and-resume-generation', ['C-154', 'C-165', 'C-176'], async () => {
    const controlRoot = path.join(scratch, 'stop-test');
    const srv = await createControlChannelServer({ controlRoot, instanceId: 'inst-stop' });
    try {
      // Scoped browserSession stop does NOT increment global StopBus generation
      const scoped = await sendControlCommand({
        controlRoot,
        action: 'stop',
        params: { browserSession: 'worker-1' },
      });
      assert.equal(scoped.result.scope, 'browserSession');
      assert.equal(scoped.result.browserSession, 'worker-1');
      assert.equal(scoped.result.generation, 0);

      // Global stop advances generation
      const globalStop = await sendControlCommand({ controlRoot, action: 'stop' });
      assert.equal(globalStop.result.scope, 'global');
      assert.equal(globalStop.result.generation, 1);

      // Resume with stale expectedGeneration is rejected
      await assert.rejects(
        () => sendControlCommand({ controlRoot, action: 'resume', params: { expectedGeneration: 0 } }),
        err => err.code === 'WCU_STOP_GENERATION_MISMATCH',
      );

      // Resume with matching generation succeeds with trusted source
      const resumed = await sendControlCommand({
        controlRoot,
        action: 'resume',
        params: { expectedGeneration: 1 },
      });
      assert.equal(resumed.result.resumed, true);
      assert.equal(resumed.result.generation, 1);
      assert.equal(resumed.result.source, 'control-channel');
    } finally {
      await srv.close();
    }
  });

  // 5. CLI pre-authorization submission + exact single-use consumption + stop invalidation
  await check('cli-preauth-exact-match-single-use-and-stop-invalidation', ['C-169', 'C-176'], async () => {
    const controlRoot = path.join(scratch, 'preauth-test');
    let now = 10000;
    const preAuthStore = createPreAuthStore({ now: () => now });
    const srv = await createControlChannelServer({ controlRoot, instanceId: 'inst-preauth', preAuthStore });
    try {
      const submitted = await sendControlCommand({
        controlRoot,
        action: 'approve',
        params: {
          tool: 'launch_app',
          args: { target: 'notepad.exe', arguments: ['a.txt'] },
          sessionId: 'conn-A',
          browserSession: 'default',
          ttlMs: 30000,
        },
      });
      assert.equal(submitted.result.approved, true);

      // Mismatched args or session cannot consume
      assert.equal(
        preAuthStore.consume({ tool: 'launch_app', args: { target: 'calc.exe' }, sessionId: 'conn-A' }),
        null,
      );
      assert.equal(
        preAuthStore.consume({ tool: 'launch_app', args: { target: 'notepad.exe', arguments: ['a.txt'] }, sessionId: 'conn-B' }),
        null,
      );

      // Exact match consumes ONCE
      const consumed = preAuthStore.consume({
        tool: 'launch_app',
        args: { arguments: ['a.txt'], target: 'notepad.exe' }, // key order invariant!
        sessionId: 'conn-A',
        stopGeneration: 0,
      });
      assert.ok(consumed);
      assert.equal(
        preAuthStore.consume({ tool: 'launch_app', args: { target: 'notepad.exe', arguments: ['a.txt'] }, sessionId: 'conn-A' }),
        null,
        'pre-auth must be single-use',
      );

      // StopBus generation invalidates earlier pre-auth records
      await sendControlCommand({
        controlRoot,
        action: 'approve',
        params: { tool: 'launch_app', args: { target: 'notepad.exe' } },
      });
      await sendControlCommand({ controlRoot, action: 'stop' }); // gen -> 1
      assert.equal(
        preAuthStore.consume({ tool: 'launch_app', args: { target: 'notepad.exe' }, stopGeneration: 1 }),
        null,
        'global stop invalidates older pre-auth grants',
      );
    } finally {
      await srv.close();
    }
  });

  // 6. HostPortRegistry + policy.mjs loopback SSRF protection + control dir self-healing
  await check('host-port-registry-policy-defense-and-self-healing', ['C-167', 'C-182', 'C-185'], async () => {
    const recoveries = [];
    const mgr = await createControlDirectoryManager({
      baseDir: scratch,
      initialFiles: { 'settings.json': { desktopTarget: 'quiet' } },
      onRecover: ev => recoveries.push(ev),
    });
    try {
      const registry = createHostPortRegistry({
        controlDirManager: mgr,
        extraPorts: ['48100'],
      });
      registry.registerPort(48200, 'local-ui');

      // policy.mjs blocks loopback access to registered control/UI ports
      const blockedUi = isBlockedRuntimeRequestUrl('http://127.0.0.1:48200/api/config', {
        hostPortFile: registry.filePath,
      });
      assert.equal(blockedUi.blocked, true);

      const blockedStatic = isBlockedRuntimeRequestUrl('http://localhost:48100/', {
        hostPortFile: registry.filePath,
      });
      assert.equal(blockedStatic.blocked, true);

      // Unregistered localhost app port remains allowed
      const allowedApp = isBlockedRuntimeRequestUrl('http://127.0.0.1:5173/', {
        hostPortFile: registry.filePath,
      });
      assert.equal(allowedApp.blocked, false);

      // Runtime deletion of control directory is detected and healed from memory
      rmSync(mgr.dir, { recursive: true, force: true });
      assert.equal(existsSync(registry.filePath), false);
      const healed = mgr.ensure();
      assert.equal(healed.recovered, true);
      assert.ok(existsSync(registry.filePath));
      assert.equal(recoveries.length, 1);

      const stillBlocked = isBlockedRuntimeRequestUrl('http://127.0.0.1:48200/api/config', {
        hostPortFile: registry.filePath,
      });
      assert.equal(stillBlocked.blocked, true, 'protected port remains blocked after self-healing');
    } finally {
      mgr.close({ remove: true });
    }
  });

  await check('host-port-shards-check-liveness-only-in-the-writer-namespace', ['C-167', 'C-185'], () => {
    const hostPortFile = path.join(scratch, 'cross-namespace-ports.json');
    writeFileSync(hostPortFile, JSON.stringify({ ports: [], pending: false }));
    const shards = hostPortFile + '.d';
    mkdirSync(shards);
    const deadPid = 2147483647;
    assert.throws(() => process.kill(deadPid, 0), { code: 'ESRCH' });
    const ownNs = currentPidNamespace();
    const foreignNs = ownNs === 'win32' ? 'wsl:fixture' : 'win32';
    for (const [id, port, pidNs] of [
      ['0000000000000001', 48211, foreignNs],
      ['0000000000000002', 48212, ownNs],
      ['0000000000000003', 48213, undefined],
    ]) {
      writeFileSync(path.join(shards, `${deadPid}-${id}.json`), JSON.stringify({ ports: [port], pidNs }));
    }
    const blocked = port => isBlockedRuntimeRequestUrl(`http://127.0.0.1:${port}/api/config`, { hostPortFile }).blocked;
    assert.equal(blocked(48211), true, 'foreign writer PID has no meaning in this namespace');
    assert.equal(blocked(48212), false, 'a proven dead local writer is ignored');
    assert.equal(blocked(48213), true, 'legacy shards have an unknown writer namespace');
  });

  // 7. CLI config lifecycle (show/get/set/reset/validate/migrate) & managed lock enforcement
  await check('cli-config-lifecycle-and-migrate', ['C-183', 'C-184', 'C-185'], async () => {
    const cliRoot = path.join(scratch, 'cli-config');
    const dataDir = path.join(cliRoot, 'data');
    const env = { ...process.env, WCU_DATA_DIR: dataDir };
    const managedPolicy = { policy: { lockedSettings: ['policy.allowLaunchArguments'], allowLaunchArguments: false } };

    const shown0 = await runCli(['config', 'show'], { env, managedPolicy });
    assert.equal(shown0.ok, true);
    assert.equal(shown0.configExists, false);
    assert.equal(shown0.config.desktopTarget, 'direct', 'No config.json uses direct default');
    assert.equal(shown0.workMode, 'direct');

    const set1 = await runCli(['config', 'set', 'browser.visible', 'false'], { env, managedPolicy });
    assert.equal(set1.ok, true);
    assert.equal(set1.value, false);

    const shown1 = await runCli(['config', 'show'], { env, managedPolicy });
    assert.equal(shown1.configExists, true);
    assert.equal(shown1.config.desktopTarget, 'quiet', 'Existing config.json defaults to quiet');
    const interactive = { env, managedPolicy, interactive: true };
    const summary = await runCli(['config', 'show'], interactive);
    assert.equal(summary.changed.browser.visible, false);
    assert.ok(!summary.changed.tools && !summary.changed.desktopTarget);
    assert.deepEqual((await runCli(['config', 'show', '--all'], interactive)).config, shown1.config);
    assert.ok(!Object.hasOwn(await runCli(['config', 'set', 'browser.visible', 'false'], interactive), 'config'));

    const got1 = await runCli(['config', 'get', 'browser.visible'], { env, managedPolicy });
    assert.equal(got1.ok, true);
    assert.equal(got1.value, false);

    // Locked setting rejected
    await assert.rejects(
      () => runCli(['config', 'set', 'policy.allowLaunchArguments', 'true'], { env, managedPolicy }),
      err => err.code === 'WCU_CONFIG_LOCKED'
    );

    const valid = await runCli(['config', 'validate'], { env, managedPolicy });
    assert.equal(valid.ok, true);
    assert.equal(valid.valid, true);

    const reset1 = await runCli(['config', 'reset', 'browser.visible'], { env, managedPolicy });
    assert.equal(reset1.ok, true);
    assert.equal(reset1.value, true);

    // Legacy migration (--dry-run and real)
    const legacyDir = path.join(cliRoot, 'migration-source');
    mkdirSync(path.join(legacyDir, 'experience'), { recursive: true });
    writeFileSync(path.join(legacyDir, 'settings.json'), JSON.stringify({ desktopTarget: 'fast', browserVisible: true }));
    writeFileSync(path.join(legacyDir, 'experience', 'sample.json'), JSON.stringify({ key: 'sample', notes: [] }));
    writeFileSync(path.join(legacyDir, 'approval-ledger.json'), '{}');

    const migTarget = path.join(cliRoot, 'migrated-data');
    const dry = await runCli(['config', 'migrate', '--from', legacyDir, '--to', migTarget, '--dry-run'], { env });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(existsSync(path.join(migTarget, 'config.json')), false);

    const migrated = await runCli(['config', 'migrate', '--from', legacyDir, '--to', migTarget], { env });
    assert.equal(migrated.ok, true);
    assert.ok(migrated.migrated.includes('config.json'));
    assert.ok(migrated.skippedEphemeral.includes('approval-ledger.json'));
    assert.equal(existsSync(path.join(migTarget, 'config.json')), true);
  });

  // 8. CLI session/stop/resume/approve/overlay preview over real control channel
  await check('cli-control-channel-commands', ['C-154', 'C-176', 'C-182', 'C-185'], async () => {
    // The CLI canonicalizes the data root. Exercise an alias of a directory
    // that already exists, as happens with RUNNER~1 on hosted Windows.
    mkdirSync(path.join(scratch, 'cli-ctrl-data'));
    const cliCtrlData = path.join(scratch, process.platform === 'win32' ? 'CLI-CTRL-DATA' : 'cli-ctrl-data');
    const env = { ...process.env, WCU_DATA_DIR: cliCtrlData };
    const controlRoot = path.join(cliCtrlData, 'control');
    let previewCalled = null;
    const srv = await createControlChannelServer({
      controlRoot,
      instanceId: 'cli-inst-1',
      getConfig: () => ({ ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, stopLatchUntilResume: true } }),
      onOverlayPreview: (params) => { previewCalled = params; return { triggered: true, progress: Boolean(params.progress) }; },
    });
    try {
      const st = await runCli(['session', 'status'], { env });
      assert.equal(st.ok, true);
      assert.equal(st.instanceId, 'cli-inst-1');

      const setRes = await runCli(['session', 'set', '--session', 'tab-1', '--desktop', 'off', '--browser', 'on'], { env });
      assert.equal(setRes.ok, true);
      assert.equal(setRes.computerUse, false);
      assert.equal(setRes.browser, true);

      const beg = await runCli(['session', 'begin', '--session', 'tab-1', '--turn', '3'], { env });
      assert.equal(beg.turn, 3);
      assert.equal(beg.turnActive, true);

      const end = await runCli(['session', 'end', '--session', 'tab-1', '--turn', '3'], { env });
      assert.equal(end.turnActive, false);

      // Scoped stop does not bump global generation
      const scopedStop = await runCli(['stop', '--session', 'browser-s2'], { env });
      assert.equal(scopedStop.scope, 'browserSession');
      assert.equal(scopedStop.generation, 0);

      // Global stop bumps generation; stale resume generation rejected; exact generation resumes
      const globalStop = await runCli(['stop'], { env });
      assert.equal(globalStop.scope, 'global');
      assert.equal(globalStop.generation, 1);

      await assert.rejects(
        () => runCli(['resume', '--generation', '0'], { env }),
        err => err.code === 'WCU_STOP_GENERATION_MISMATCH'
      );
      const resumed = await runCli(['resume', '--generation', '1'], { env });
      assert.equal(resumed.resumed, true);

      // Pre-auth approve via CLI
      const approved = await runCli(['approve', '--tool', 'launch_app', '--args', '{"target":"calc.exe"}', '--ttl', '20000'], { env });
      assert.equal(approved.approved, true);
      assert.ok(srv.preAuthStore.consume({ tool: 'launch_app', args: { target: 'calc.exe' }, stopGeneration: 1 }));

      // Overlay preview
      const preview = await runCli(['overlay', 'preview', '--progress'], { env });
      assert.equal(preview.triggered, true);
      assert.equal(previewCalled.progress, true);
    } finally {
      await srv.close();
    }
  });

  // 9. CLI workflows & notes management: optimistic locking + single-use two-step delete
  await check('cli-workflows-and-notes-optimistic-lock-and-delete', ['C-101', 'C-123', 'C-124', 'C-129', 'C-185'], async () => {
    const mgmtDir = path.join(scratch, 'mgmt-data');
    const env = {
      ...process.env,
      WCU_DATA_DIR: mgmtDir,
      WCU_TEST_CASE_DIR: path.join(mgmtDir, 'test-cases'),
      WCU_EXPERIENCE_DIR: path.join(mgmtDir, 'experience'),
      WCU_LEARNED_INDEX_FILE: path.join(mgmtDir, 'learned-index.json'),
    };

    // Seed one real workflow and one real note
    await saveCase({
      name: 'demo-flow',
      version: 2,
      kind: 'browser_workflow',
      description: 'Demo workflow',
      target: { kind: 'browser', origin: 'https://example.com' },
      steps: [{ type: 'navigate', urlTemplate: 'https://example.com/' }],
    }, true, env);

    const prevExp = process.env.WCU_EXPERIENCE_DIR;
    process.env.WCU_EXPERIENCE_DIR = env.WCU_EXPERIENCE_DIR;
    let seededNote;
    try {
      seededNote = await saveNote({ key: 'web:example.com', label: 'example.com', kind: 'site' }, {
        text: 'Use the primary search button.',
        kind: 'do',
        source: 'user',
      });
    } finally {
      if (prevExp === undefined) delete process.env.WCU_EXPERIENCE_DIR; else process.env.WCU_EXPERIENCE_DIR = prevExp;
    }

    // Workflows: list, show, stale conflict, edit, disable, enable, two-step delete + replay failure
    const wfList = await runCli(['workflows', 'list'], { env });
    assert.equal(wfList.workflows.length, 1);
    const wf0 = (await runCli(['workflows', 'show', 'demo-flow'], { env })).workflow;

    await assert.rejects(
      () => runCli(['workflows', 'edit', 'demo-flow', '--aliases', 'alias1', '--revision', 'stale', '--digest', wf0.digest], { env }),
      err => err.code === 'WCU_VERSION_CONFLICT'
    );

    const wfEdited = (await runCli(['workflows', 'edit', 'demo-flow', '--aliases', 'demo,example', '--revision', wf0.revision, '--digest', wf0.digest], { env })).workflow;
    assert.deepEqual(wfEdited.aliases, ['demo', 'example']);

    const wfDis = (await runCli(['workflows', 'disable', 'demo-flow', '--revision', wfEdited.revision, '--digest', wfEdited.digest], { env })).workflow;
    assert.equal(wfDis.disabled, true);

    const wfPrep = await runCli(['workflows', 'prepare-delete', 'demo-flow', '--revision', wfDis.revision, '--digest', wfDis.digest], { env });
    assert.ok(wfPrep.token.startsWith('wcu-del-'));

    const wfDel = await runCli(['workflows', 'delete', 'demo-flow', '--token', wfPrep.token], { env });
    assert.equal(wfDel.deleted, true);

    // Replaying the same delete token must fail
    await assert.rejects(
      () => runCli(['workflows', 'delete', 'demo-flow', '--token', wfPrep.token], { env }),
      err => err.code === 'WCU_CONFIRMATION_REQUIRED'
    );

    // Notes: list, show, disable, enable, two-step delete + replay failure
    const noteList = await runCli(['notes', 'list'], { env });
    assert.equal(noteList.totalNotes, 1);
    const appKey = noteList.apps[0].key;
    const noteId = seededNote.note.id;
    const rev0 = noteList.apps[0].revision;

    const noteDis = await runCli(['notes', 'disable', appKey, noteId, '--revision', rev0], { env });
    assert.equal(noteDis.off, true);
    const noteEn = await runCli(['notes', 'enable', appKey, noteId, '--revision', noteDis.revision], { env });
    assert.equal(noteEn.off, false);

    const notePrep = await runCli(['notes', 'prepare-delete', appKey, noteId, '--revision', noteEn.revision], { env });
    assert.ok(notePrep.token.startsWith('wcu-del-'));
    const noteDel = await runCli(['notes', 'delete', appKey, noteId, '--token', notePrep.token], { env });
    assert.equal(noteDel.deleted, true);

    await assert.rejects(
      () => runCli(['notes', 'delete', appKey, noteId, '--token', notePrep.token], { env }),
      err => err.code === 'WCU_CONFIRMATION_REQUIRED'
    );
  });

  // 10. CLI doctor --export & update --check
  await check('cli-doctor-and-update-check', ['C-138', 'C-186', 'C-189'], async () => {
    const docDir = path.join(scratch, 'doctor-data');
    const env = { ...process.env, WCU_DATA_DIR: docDir };
    const outPath = path.join(docDir, 'report.txt');
    const doc = await runCli(['doctor', '--export', outPath], {
      env,
      givenFacts: { system: { platform: 'win32' }, browsers: { edge: '132.0' }, logs: [] },
      extensionStore: { extensionHostState: async () => ({ installed: false }) },
    });
    assert.equal(doc.ok, true);
    assert.equal(doc.broker.state, 'inactive');
    assert.equal(doc.exported.file, outPath);
    assert.ok(existsSync(outPath));
    assert.ok(readFileSync(outPath, 'utf8').includes('computer-use-mcp 诊断信息 / diagnostics'));

    const upd = await runCli(['update', '--check'], {
      env,
      version: '0.1.0',
      registries: ['https://m1.invalid', 'https://m2.invalid'],
      fetchImpl: async (url) => {
        if (url.startsWith('https://m1.invalid')) return { ok: false, status: 503, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ name: '@xshu/computer-use-mcp', version: '0.1.5', repository: 'git+https://github.com/xshu-hub/computer-use-mcp.git' }) };
      },
    });
    assert.equal(upd.ok, true);
    assert.equal(upd.updateAvailable, true);
    assert.equal(upd.latestVersion, '0.1.5');
  });

  // 11. Loopback management UI security, HostPortRegistry registration, and shared API
  await check('local-ui-loopback-security-and-shared-api', ['C-167', 'C-185', 'C-188'], async () => {
    const uiDir = path.join(scratch, 'ui-data');
    const env = { ...process.env, WCU_DATA_DIR: uiDir };
    const hostPortFile = path.join(uiDir, 'control', 'host-ports.json');
    const service = createManagementService({ env });

    // Non-loopback bind is strictly refused
    await assert.rejects(
      () => createLocalUiServer({ service, host: '0.0.0.0', hostPortFile }),
      err => err.code === 'WCU_NON_LOOPBACK_FORBIDDEN'
    );

    let previewHits = 0;
    const ui = await createLocalUiServer({
      service,
      host: '127.0.0.1',
      hostPortFile,
      onOverlayPreview: async () => ({ ok: true, triggered: ++previewHits }),
    });
    try {
      // Bound port is registered in HostPortRegistry and blocked by policy.mjs
      assert.equal(isBlockedRuntimeRequestUrl(`${ui.url}/api/config`, { hostPortFile }).blocked, true);

      const untrustedPage = await fetch(ui.url);
      assert.equal(untrustedPage.status, 200);
      assert.equal((await untrustedPage.text()).includes(ui.sessionToken), false);
      // Missing x-wcu-request, wrong session token, evil Origin, and x-forwarded-for all rejected
      assert.equal((await fetch(`${ui.url}/api/config`)).status, 403);
      assert.equal((await fetch(`${ui.url}/api/config`, { headers: { 'x-wcu-request': '1', 'x-wcu-session': 'wrong' } })).status, 403);
      assert.equal((await fetch(`${ui.url}/api/config`, {
        headers: { 'x-wcu-request': '1', 'x-wcu-session': ui.sessionToken, origin: 'https://evil.example' },
      })).status, 403);
      assert.equal((await fetch(`${ui.url}/api/config`, {
        headers: { 'x-wcu-request': '1', 'x-wcu-session': ui.sessionToken, 'x-forwarded-for': '203.0.113.5' },
      })).status, 403);

      const second = await createLocalUiServer({ service, hostPortFile });
      try {
        for (const server of [ui, second]) {
          assert.equal(isBlockedRuntimeRequestUrl(server.url, { hostPortFile }).blocked, true);
        }
      } finally { await second.close(); }
      assert.equal(isBlockedRuntimeRequestUrl(ui.url, { hostPortFile }).blocked, true);
      assert.equal(isBlockedRuntimeRequestUrl(second.url, { hostPortFile }).blocked, false);

      const bootstrap = new URL(ui.launchUrl).hash.slice(1);
      const exchange = { method: 'POST', headers: { 'x-wcu-request': '1', 'x-wcu-session': bootstrap } };
      const authenticated = await fetch(ui.url + '/ui/session', exchange);
      assert.equal(authenticated.status, 200);
      assert.equal(authenticated.headers.get('x-wcu-session'), ui.sessionToken);
      assert.equal((await fetch(ui.url + '/ui/session', exchange)).status, 403);

      // Valid API mutations go through the shared management service
      const apiHeaders = { 'x-wcu-request': '1', 'x-wcu-session': ui.sessionToken, 'content-type': 'application/json' };
      const setRes = await fetch(`${ui.url}/api/config`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({ op: 'set', path: 'browser.visible', value: true }),
      });
      assert.equal(setRes.status, 200);
      assert.equal((await setRes.json()).value, true);

      const prevRes = await fetch(`${ui.url}/api/overlay/preview`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({ progress: true }),
      });
      assert.equal(prevRes.status, 200);
      assert.equal(previewHits, 1);
    } finally {
      await ui.close();
    }

    // Closing UI unregisters the port from HostPortRegistry
    assert.equal(isBlockedRuntimeRequestUrl(`${ui.url}/api/config`, { hostPortFile }).blocked, false);
  });

  const report = {
    suite: 'm1-control',
    passed: true,
    version: pkg.version,
    env: { platform: process.platform, node: process.version },
    durationMs: Date.now() - startedAt,
    checks,
  };
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  const report = {
    suite: 'm1-control',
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
