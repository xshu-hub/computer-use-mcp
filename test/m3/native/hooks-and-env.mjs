import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isInteractiveDesktopAvailable } from '../../../mcp/approval.mjs';
import { createBrokerAdapter, probeWindowsIdentity } from '../../../mcp/broker-client.mjs';
import { BrowserLane } from '../../../mcp/browser.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { DesktopArbiter, inputWaitLimits } from '../../../mcp/desktop-arbiter.mjs';
import { StopLedger } from '../../../mcp/stop-ledger.mjs';
import { previewProgress, TakeoverControl } from '../../../mcp/takeover.mjs';
import { createFakeUiaRoot, createSamplePngBuffer, McpTestClient, parseToolJson, until } from '../../e2e/helpers.mjs';

const gateId = 'M3-NATIVE-HOOKS';
if (process.platform !== 'win32') {
  console.log(JSON.stringify({ gateId, skipped: 'platform', platform: process.platform }));
  process.exit(0);
}
assert.notEqual(process.env.WCU_RUN_LIVE_DESKTOP, '1', 'The native fixture is offline only');
process.env.WCU_RUN_LIVE_DESKTOP = '0';
process.env.NODE_ENV = 'test';

const run = promisify(execFile);
const repo = path.resolve(import.meta.dirname, '../../..');
const scripts = path.join(repo, 'scripts');
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wcu-m3-native-')));
const shell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^WCU_/i.test(name))),
  NODE_ENV: 'test', WCU_RUN_LIVE_DESKTOP: '0', WCU_DATA_DIR: root, WINDOWS_CU_POWERSHELL: shell,
  LOCALAPPDATA: root, TEMP: root, TMP: root, WCU_TEST_NO_TAKEOVER: '1',
  WCU_TEST_STOP_GROUP: 'Local\\WCU-M3-Stop-' + randomUUID(),
};
process.env.WCU_TEST_STOP_GROUP = env.WCU_TEST_STOP_GROUP;
const psArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];
const runPS = (script, args = [], extra = {}) => run(shell, [...psArgs, script, ...args], {
  cwd: root, env: { ...env, ...extra }, windowsHide: true, timeout: 30000,
});
const psProbe = (probe, extra) => runPS(path.join(import.meta.dirname, 'powershell-probes.ps1'),
  ['-Probe', probe, '-Repository', repo], extra);
const alive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
};
const assertExit = async pid => until(() => !alive(pid), 5000, 'fixture process exit');

async function integrityAndFallback() {
  const integrity = JSON.parse((await runPS(path.join(scripts, 'build-native.ps1'), ['-Check'])).stdout);
  assert.equal(integrity.passed, true);
  assert.equal(integrity.integrity, true);
  assert.deepEqual([...integrity.helpers].sort(), ['clipboard', 'native', 'ocr', 'takeover']);
  const data = path.join(root, 'data with space');
  await mkdir(data);
  const results = {};
  for (const NODE_ENV of ['production', 'test']) {
    for (const disable of ['0', '1']) {
      const local = path.join(root, 'loader-' + NODE_ENV + '-' + disable);
      const { stdout, stderr } = await psProbe('loader', {
        NODE_ENV, LOCALAPPDATA: local, WCU_DATA_DIR: data, WCU_DISABLE_PRECOMPILED: disable, WCU_BACKEND_TRACE: '1',
      });
      const result = JSON.parse(stdout);
      assert.equal(result.loaded, true);
      assert.equal(result.dataRoot, data);
      assert.equal(result.nativeCache, path.join(local, 'computer-use-mcp', 'native-cache'));
      assert.equal(/precompiled=native/.test(stderr), disable === '0');
      if (disable === '1') {
        assert.ok((await readdir(result.nativeCache)).some(name => /^wcu-native-desktop-clr4-[a-f0-9]+\.dll$/.test(name)));
      }
    }
    results[NODE_ENV] = { packaged: true, sourceFallback: true };
  }
  return { integrity, fallback: results };
}

async function ocr() {
  const folder = path.join(root, 'OCR bridge fixture (with spaces)');
  await mkdir(folder);
  const script = path.join(folder, 'windows-uia fixture.ps1');
  const png = createSamplePngBuffer();
  const pngPath = path.join(folder, 'synthetic image.png');
  const cleanExit = path.join(folder, 'exit.log');
  const hardReady = path.join(folder, 'hard-ready');
  await Promise.all([
    runPS(path.join(import.meta.dirname, 'prepare-ocr.ps1'), ['-Source', path.join(scripts, 'windows-uia.ps1'), '-Destination', script]),
    copyFile(new URL('./fake-ocr.cs', import.meta.url), path.join(folder, 'fake-ocr.cs')),
    copyFile(path.join(scripts, 'native-loader.ps1'), path.join(folder, 'native-loader.ps1')),
    copyFile(path.join(scripts, 'wcu-data-paths.ps1'), path.join(folder, 'wcu-data-paths.ps1')),
    mkdir(path.join(folder, 'native')),
    writeFile(pngPath, png),
  ]);
  for (const name of ['manifest.json', 'wcu-native-netfx.dll']) {
    await copyFile(path.join(scripts, 'native', name), path.join(folder, 'native', name));
  }
  const text = '\u6587\u5b57';
  const io = { ...env, WCU_OCR_CLEAN_EXIT: cleanExit, WCU_OCR_HARD_READY: hardReady };
  const readerPids = new Set();
  const expectReaderExit = async pid => {
    await assertExit(pid);
    readerPids.delete(pid);
  };
  async function withBackend(args, exercise, expectedExit = [0, null]) {
    const child = spawn('pwsh.exe', [...psArgs, script, ...args], { env: io, cwd: root, windowsHide: true });
    const closed = once(child, 'close');
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', () => {});
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async () => {
      const line = await lines.next();
      assert.equal(line.done, false, stderr);
      return JSON.parse(line.value);
    };
    const watchdog = setTimeout(() => child.kill(), 25000);
    try {
      await exercise(child, next);
      assert.deepEqual(await closed, expectedExit, stderr);
      assert.equal(stderr, '');
    } finally {
      clearTimeout(watchdog);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  }
  function verify(reply) {
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.edition, 'Core');
    assert.ok(Number.isSafeInteger(reply.readerPid) && reply.readerPid > 0);
    readerPids.add(reply.readerPid);
    assert.equal(reply.ocr.text, text);
    assert.equal(reply.ocr.language, 'ja-JP');
    assert.equal(reply.ocr.readScale, 1.5);
    assert.deepEqual(reply.ocr.lines, [{ text, words: [{ text, x: 1, y: 2, width: 3, height: 4 }] }]);
    return reply.readerPid;
  }
  const memory = { language: 'ja-JP', png: png.toString('base64') };
  const file = { language: 'ja-JP', pngPath };
  try {
    await withBackend(['-Persistent'], async (child, next) => {
      const ready = await next();
      assert.equal(ready.type, 'ready');
      let id = 0;
      const request = async args => {
        child.stdin.write(JSON.stringify({ id: ++id, action: 'ocr', args }) + '\n');
        const reply = await next();
        assert.equal(reply.id, id);
        return reply;
      };
      const first = verify(await request(memory));
      assert.equal(verify(await request(file)), first);
      assert.match((await request({ ...memory, language: 'error' })).error, /Synthetic OCR recognition failure/);
      assert.equal(verify(await request(memory)), first);
      const start = performance.now();
      assert.match((await request({ ...memory, language: 'cancel' })).error, /COMPUTER_USE_STOPPED_BY_USER/);
      assert.ok(performance.now() - start < 5000, 'Cancellation must interrupt an in-flight OCR response');
      await expectReaderExit(first);
      const restarted = verify(await request(memory));
      assert.notEqual(restarted, first);
      assert.match((await request({ ...memory, language: 'exit' })).error, /OCR reader exited/);
      await expectReaderExit(restarted);
      const clean = verify(await request(memory));
      assert.notEqual(clean, restarted);
      child.stdin.end();
      await expectReaderExit(clean);
      const exits = (await readFile(cleanExit, 'utf8')).trim().split(/\s+/).map(Number);
      assert.ok(exits.includes(clean), 'Persistent EOF must let the reader exit normally');
      assert.ok(!exits.includes(first), 'The cancelled reader must be terminated');
    });
    await withBackend(['-Action', 'ocr'], async (child, next) => {
      child.stdin.end(JSON.stringify(file));
      const pid = verify(await next());
      await expectReaderExit(pid);
      assert.ok((await readFile(cleanExit, 'utf8')).trim().split(/\s+/).map(Number).includes(pid));
    });
    await withBackend(['-Persistent'], async (child, next) => {
      assert.equal((await next()).type, 'ready');
      child.stdin.write(JSON.stringify({ id: 1, action: 'ocr', args: { ...memory, language: 'hang' } }) + '\n');
      const pid = await until(async () => Number(await readFile(hardReady, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return 0;
        throw error;
      })), 5000, 'OCR reader in the synthetic recognition call');
      readerPids.add(pid);
      assert.equal(alive(pid), true);
      assert.equal(child.kill('SIGKILL'), true);
      await expectReaderExit(pid);
    }, [null, 'SIGKILL']);
    return { ps7To51: true, spacePaths: true, unicode: true, bytesAndFile: true, reused: true, cancelled: true,
      recognitionError: true, readerExitAndRestart: true, persistentEof: true, oneShotExit: true, parentHardExit: true };
  } finally {
    for (const pid of readerPids) if (alive(pid)) process.kill(pid, 'SIGKILL');
  }
}

async function backendIdle() {
  const fake = await createFakeUiaRoot();
  const modes = {};
  try {
    const entry = path.join(fake.root, 'stdio-fixture.mjs');
    await writeFile(entry, "import { startStdio } from './mcp/server.mjs';\nawait startStdio({ protocol: 'legacy' });\n");
    for (const NODE_ENV of ['production', 'test']) {
      const counter = path.join(fake.root, 'spawn-' + NODE_ENV + '.log');
      const data = path.join(fake.root, NODE_ENV);
      await mkdir(data);
      const client = new McpTestClient(process.execPath, [entry], {
        env: { ...env, NODE_ENV, WCU_DATA_DIR: data, LOCALAPPDATA: data, SESSIONNAME: 'Console',
          WCU_TEST_BACKEND_IDLE_MS: '150', WCU_FAKE_SPAWN_LOG: counter,
          WCU_SETTINGS_JSON: JSON.stringify({ computerUseEnabled: true, browser: { enabled: false } }) },
      });
      const pids = async () => (await readFile(counter, 'utf8')).trim().split(/\s+/).map(item => Number(item.slice(6)));
      const probe = async () => parseToolJson(await client.call('windows_computer_use_list_windows', {}));
      try {
        await client.init();
        await probe();
        const [first] = await pids();
        assert.ok(first > 0);
        if (NODE_ENV === 'test') await assertExit(first);
        else { await delay(600); assert.equal(alive(first), true); }
        await probe();
        const actual = await pids();
        assert.equal(actual.length, NODE_ENV === 'test' ? 2 : 1);
        modes[NODE_ENV] = { workerReclaimed: actual.length === 2, workerSpawns: actual.length };
      } finally { await client.close(); }
    }
    return modes;
  } finally { await fake.cleanup(); }
}

async function modeGuards() {
  const metrics = Object.fromEntries(['ENV-088', 'ENV-089', 'ENV-090', 'ENV-091', 'ENV-092'].map(id => [id, {}]));
  const takeoverScript = path.join(scripts, 'windows-takeover.ps1');
  const fixture = randomUUID().replaceAll('-', '');
  await assert.rejects(runPS(takeoverScript, ['-IsolatedProgress', '-Fixture', fixture, '-SharedLedger'],
    { NODE_ENV: 'production' }), /A native fixture requires NODE_ENV=test/);
  await assert.rejects(runPS(takeoverScript, ['-IsolatedProgress', '-SharedLedger']),
    /The isolated progress helper requires a test fixture/);
  for (const NODE_ENV of ['production', 'test']) {
    const test = NODE_ENV === 'test';
    const scoped = { ...env, NODE_ENV };
    const limits = { ...scoped, WCU_TEST_HELD_LIMIT_MS: '13', WCU_TEST_FULLSCREEN_LIMIT_MS: '27' };
    const previous = process.env.WCU_TEST_NO_TAKEOVER;
    process.env.NODE_ENV = NODE_ENV;
    process.env.WCU_TEST_NO_TAKEOVER = '1';
    const takeover = new TakeoverControl({ configFile: null, stateFile: null, activityFile: null, layoutFile: null });
    try {
      assert.equal(takeover.disabledForTest, test);
      assert.equal(isInteractiveDesktopAvailable({ NODE_ENV, WCU_TEST_NO_TAKEOVER: '1', SESSIONNAME: 'Console' }), !test);
      metrics['ENV-088'][NODE_ENV] = { takeoverDisabled: test, approvalAvailable: !test };
    } finally {
      if (previous === undefined) delete process.env.WCU_TEST_NO_TAKEOVER;
      else process.env.WCU_TEST_NO_TAKEOVER = previous;
      process.env.NODE_ENV = 'test';
      await takeover.close();
    }

    const { stdout } = await psProbe('stop-group', { NODE_ENV });
    const groups = JSON.parse(stdout);
    assert.match(groups.normal, /^Local\\WCU-AllStop-v1-S-/);
    assert.equal(groups.withTestMode, test ? env.WCU_TEST_STOP_GROUP : 'fixture-event-test-stop');
    metrics['ENV-089'][NODE_ENV] = { testGroupUsed: groups.withTestMode === env.WCU_TEST_STOP_GROUP };

    // Node rejects Chromium's flags before evaluating a script. The actual
    // BrowserLane launch argument vector is observable without a browser.
    const lane = new BrowserLane({ env: { ...scoped, WCU_BROWSER_EXE: process.execPath, WCU_BROWSER_HEADLESS: '1',
      WCU_BROWSER_SIGNIN: '0', WCU_BROWSER_PROFILE: path.join(root, 'browser-' + NODE_ENV), WCU_TEST_WINDOW_X: '2468' } });
    let args;
    lane.connect = async ({ child }) => {
      args = child.spawnargs;
      throw new Error('End fixture at the CDP boundary');
    };
    try {
      await assert.rejects(lane.launchAgent(), /BROWSER_LANE_UNAVAILABLE/);
      assert.ok(args.includes('--headless=new'));
      assert.equal(args.includes('--window-position=2468,80'), test);
      metrics['ENV-090'][NODE_ENV] = { testPositionUsed: test };
    } finally { await lane.close(); }

    const arbiter = new DesktopArbiter({ env: limits });
    const expected = test ? { heldMs: 13, fullscreenMs: 27 } : { heldMs: 10000, fullscreenMs: 20000 };
    assert.deepEqual(inputWaitLimits(limits), expected);
    try {
      for (const [id, key, state, error] of [
        ['ENV-091', 'heldMs', 'held', /WCU_USER_INPUT_HELD/],
        ['ENV-092', 'fullscreenMs', 'fullscreen', /WCU_USER_FULLSCREEN/],
      ]) {
        let probes = 0;
        arbiter.inputState = async () => ({ [state]: ++probes === 1 });
        const options = { started: Date.now() - 50 };
        if (test) await assert.rejects(arbiter.waitForSafeMoment(options), error);
        else assert.ok(await arbiter.waitForSafeMoment(options) >= 50);
        assert.equal(probes, test ? 1 : 2);
        metrics[id][NODE_ENV] = { limitMs: expected[key], probes };
      }
    } finally { await arbiter.close(); }
  }
  return metrics;
}

async function previewIdle() {
  const fixture = randomUUID().replaceAll('-', '');
  const ledger = new StopLedger({ fixture, controlRoot: path.join(root, 'overlay-idle'), powershell: shell, env });
  const takeover = new TakeoverControl({ powershell: shell, brokerOwned: true, stopLedger: ledger, helperIdleMs: 25,
    configFile: null, activityFile: null, layoutFile: null, stateFile: null });
  try {
    await takeover.preview();
    const pid = takeover.helperProcessId;
    assert.ok(pid > 0 && alive(pid));
    assert.equal(takeover.helperInUse(), true);
    await until(() => takeover.helperProcessId === 0, 5000, 'standalone preview helper idle reap');
    await assertExit(pid);
    return true;
  } finally {
    await takeover.close();
    await ledger.close();
  }
}

async function sharedPreview() {
  const fixture = randomUUID().replaceAll('-', '');
  const brokerEnv = { ...env, WCU_TEST_NATIVE_FIXTURE: fixture, WCU_LOCALE: 'ru-RU',
    WCU_SETTINGS_JSON: JSON.stringify({ computerUseEnabled: true, browser: { enabled: false },
      overlay: { progressPosition: 'custom', progressX: -500, progressY: -125, progressEnabled: false } }) };
  // Only the PowerShell probes above need a pinned interpreter. For the real
  // multi-client path use the packaged helpers unless the caller opted out.
  if (process.env.WINDOWS_CU_POWERSHELL) brokerEnv.WINDOWS_CU_POWERSHELL = process.env.WINDOWS_CU_POWERSHELL;
  else delete brokerEnv.WINDOWS_CU_POWERSHELL;
  if (process.env.WCU_DISABLE_PRECOMPILED === '1') brokerEnv.WCU_DISABLE_PRECOMPILED = '1';
  const startup = loadStartup({ argv: [], env: brokerEnv });
  const identity = await probeWindowsIdentity({ env: brokerEnv });
  assert.equal(identity.platform, 'win32');
  const principal = 'local-user:' + identity.identityKey;
  const configProvider = { current: () => ({ config: startup.config, settings: startup.settings,
    workMode: startup.workMode, explicitSharedKeys: startup.explicitSharedKeys, env: brokerEnv, revision: 1 }),
    subscribe: () => () => {} };
  const adapters = [];
  function create(transport) {
    const connectionId = randomUUID();
    const adapter = createBrokerAdapter({ startup, identity, env: brokerEnv, configProvider,
      transportInfo: { transport, principal, connectionId }, existingOnly: transport === 'local-control' });
    adapters.push(adapter);
    return { adapter, connectionId };
  }
  const a = create('stdio-legacy');
  const b = create('stdio-legacy');
  const admin = create('local-control');
  let brokerPid;
  let helperPid;
  let requestId = 0;
  async function request({ adapter, connectionId }, domain, op, payload = {}) {
    return adapter.request(domain, op, payload, { principal, connectionId, browserSession: null, requestId: ++requestId,
      turnId: null, trustedTurn: false, stopGeneration: 0, configRevision: 1, deadlineMs: Date.now() + 10000,
      deadlineMonoMs: performance.now() + 10000, signal: new AbortController().signal });
  }
  const status = client => request(client, 'activity', 'fixture.status');
  const displays = (client, list) => request(client, 'activity', 'fixture.displays', { displays: list });
  const advance = (client, milliseconds) => request(client, 'activity', 'fixture.advance', { milliseconds });
  const primary = { left: 0, top: 0, width: 1280, height: 720 };
  const secondary = { left: -1024, top: -240, width: 1024, height: 768 };
  try {
    const attached = await a.adapter.attach();
    brokerPid = attached.brokerPid;
    assert.ok(brokerPid > 0);
    assert.equal((await b.adapter.attach()).brokerPid, brokerPid);
    assert.deepEqual(await request(a, 'desktop', 'overlay.preview', { progress: false }), { triggered: true, progress: false });
    const state = await status(b);
    helperPid = state.helperPid;
    assert.ok(helperPid > 0 && helperPid !== brokerPid && alive(helperPid));
    assert.equal(state.isolatedProgress, true);
    assert.equal(state.indicatorVisible, true);
    assert.equal(state.keyboardInstalls, 0);
    assert.equal(state.uiWindowCount, 0);
    assert.equal((await advance(a, 1799)).indicatorVisible, true);
    assert.deepEqual(await request(b, 'desktop', 'overlay.preview', { progress: false }), { triggered: true, progress: false });
    assert.equal((await advance(a, 1799)).indicatorVisible, true);
    assert.equal((await advance(b, 1)).indicatorVisible, false);

    await displays(b, [primary, secondary]);
    assert.deepEqual(await request(a, 'desktop', 'overlay.preview', { progress: true }), { triggered: true, progress: true });
    const layout = await status(b);
    assert.equal(layout.helperPid, helperPid);
    assert.equal(layout.progressVisible, true);
    assert.deepEqual(layout.progressBounds, { x: -500, y: -125, width: 360, height: 240 });
    assert.deepEqual(JSON.parse(layout.progressContent), previewProgress('ru'));
    const unplugged = await displays(a, [primary]);
    assert.equal(unplugged.displayRevision, layout.displayRevision + 1);
    assert.equal(unplugged.progressContent, layout.progressContent);
    assert.deepEqual(unplugged.progressBounds, { x: 900, y: 70, width: 360, height: 240 });
    assert.equal((await displays(a, [primary])).displayRevision, unplugged.displayRevision);
    const returned = await displays(b, [primary, secondary]);
    assert.deepEqual(returned.progressBounds, layout.progressBounds);
    assert.equal(returned.helperPid, helperPid);
    assert.equal(returned.keyboardInstalls + returned.uiWindowCount, 0);
    assert.equal((await advance(a, 59999)).progressVisible, true);
    assert.equal((await advance(b, 1)).progressVisible, false);

    const ledgers = [fixture, randomUUID().replaceAll('-', '')].map(id =>
      new StopLedger({ fixture: id, controlRoot: startup.paths.controlRoot, powershell: brokerEnv.WINDOWS_CU_POWERSHELL, env: brokerEnv }));
    try {
      const [first, isolated] = ledgers;
      await Promise.all(ledgers.map(ledger => ledger.start()));
      assert.equal((await first.publish()).stopGeneration, 1);
      assert.equal((await isolated.read()).stopGeneration, 0);
    } finally {
      await Promise.all(ledgers.map(ledger => ledger.close()));
    }
    assert.deepEqual(await admin.adapter.shutdown(), { closed: true });
    await Promise.all([assertExit(helperPid), assertExit(brokerPid)]);
    return { clients: 2, helperProcesses: 1, indicatorMs: 1800, progressMs: 60000,
      displayChanges: returned.displayRevision - state.displayRevision, keyboardInstalls: 0, uiWindowCount: 0,
      independentStopLedgers: true, cleanShutdown: true };
  } finally {
    if (brokerPid && alive(brokerPid)) {
      try { await admin.adapter.shutdown(); } catch { if (alive(brokerPid)) process.kill(brokerPid, 'SIGKILL'); }
      await assertExit(brokerPid);
    }
    await Promise.allSettled(adapters.map(adapter => adapter.close()));
  }
}

try {
  const { integrity, fallback } = await integrityAndFallback();
  const ocrBridge = await ocr();
  const envHooks = { ...await modeGuards(), 'ENV-087': await backendIdle() };
  const preview = await sharedPreview();
  preview.helperIdleReclaimed = await previewIdle();
  console.log(JSON.stringify({ gateId, passed: true, nativeIntegrity: integrity, ocrBridge, preview,
    envHooks: { 'ENV-041': fallback, ...envHooks } }));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
