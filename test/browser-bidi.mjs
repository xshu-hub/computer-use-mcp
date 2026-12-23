// No packages required. Default: offline unit tests. --live additionally starts
// one owned headless Gecko instance; no registered Gecko => explicit skip.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, utimesSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { McpTestClient } from './mcp-test-client.mjs';
import { browserFixture } from './browser-fixture.mjs';
import { testPng, viewportBase64 } from './png-fixture.mjs';
import { bidiViewportPng } from '../mcp/browser-png.mjs';
import { windowPixels, decodeVisionPngBase64 } from '../mcp/visual-controls.mjs';
import { encodeBrokerFrame } from '../mcp/broker-protocol.mjs';
import { BidiConnection, BidiBrowserLane, FIREFOX_PREFS, GECKO_APP_ID, geckoApplication, geckoPolicyBlock, geckoProfileBusy, geckoProfileName, discoverGecko, oemText, remoteValue, localValue, keyActions, bidiUrl, launchGecko } from '../mcp/browser-bidi.mjs';
import { domElement, domOutline } from '../mcp/browser-bidi-dom.mjs';
import { BrowserLane, appForProgId, isBrowserCall, isQuietCall } from '../mcp/browser.mjs';
import { normalizeSettings } from '../mcp/settings.mjs';
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('PASS ' + name); }
const remote = value => value?.sharedId ? { type: 'node', ...value } : Array.isArray(value) ? { type: 'array', value: value.map(remote) } :
  value === null ? { type: 'null' } : typeof value === 'object' ? { type: 'object', value: Object.entries(value).map(([key, v]) => [key, remote(v)]) } : localValue(value);

class FakeSocket extends EventTarget {
  sent = []; closed = false;
  send(message) { this.sent.push(JSON.parse(message)); }
  close() { this.closed = true; this.dispatchEvent(new Event('close')); }
  receive(data) { this.dispatchEvent(new MessageEvent('message', { data: typeof data === 'string' ? data : JSON.stringify(data) })); }
}
await test('BiDi out-of-order correlation, events and protocol errors', async () => {
  const socket = new FakeSocket(), c = new BidiConnection(socket); let event;
  c.listeners.add(e => { event = e; });
  const a = c.send('a'), b = c.send('b');
  socket.receive({ type: 'event', method: 'browsingContext.load', params: { context: 'c' } });
  socket.receive({ type: 'success', id: 2, result: { second: true } });
  socket.receive({ type: 'success', id: 1, result: { first: true } });
  assert.deepEqual(await b, { second: true }); assert.deepEqual(await a, { first: true }); assert.equal(event.method, 'browsingContext.load');
  const rejected = assert.rejects(c.send('session.new'), /session not created/);
  socket.receive({ type: 'error', id: 3, error: 'session not created', message: 'Maximum number of active sessions' });
  await rejected; assert.equal(c.pending.size, 0); c.close();
});
await test('timeout rejects once, never retries mutation, late reply ignored', async () => {
  const s = new FakeSocket(), c = new BidiConnection(s);
  await assert.rejects(c.send('input.performActions', {}, 10), /outcome unknown/);
  s.receive({ type: 'success', id: 1, result: {} }); assert.equal(s.sent.length, 1); assert.equal(c.pending.size, 0); c.close();
});
await test('close, malformed JSON and send failure reject pending work', async () => {
  for (const kind of ['close', 'malformed', 'send']) {
    const s = new FakeSocket(), c = new BidiConnection(s);
    if (kind === 'send') s.send = () => { throw new Error('write failed'); };
    const rejected = assert.rejects(c.send('pending'), /DISCONNECTED|PROTOCOL|write failed/);
    if (kind === 'close') s.close(); if (kind === 'malformed') s.receive('{');
    await rejected; assert.equal(c.pending.size, 0); c.close();
  }
});
await test('loopback restriction and endpoint /session normalization', async () => {
  await assert.rejects(BidiConnection.open('ws://example.com/session'), /BROWSER_ENDPOINT/);
  await assert.rejects(BidiConnection.open('ws://user:secret@127.0.0.1/session'), /BROWSER_ENDPOINT/);
  await assert.rejects(BidiConnection.open('ws://127.0.0.1/session#fragment'), /BROWSER_ENDPOINT/);
  class OpeningSocket extends FakeSocket { constructor(url) { super(); assert.equal(url, 'ws://127.0.0.1:1234/session'); queueMicrotask(() => this.dispatchEvent(new Event('open'))); } }
  const c = await BidiConnection.open('ws://127.0.0.1:1234', { WebSocketImpl: OpeningSocket }); c.close();
});
await test('BiDi retries only a failed upgrade, once within the original budget, before any command', async () => {
  const endpoint = 'ws://127.0.0.1:7777';
  const sockets = [];
  class Handshake extends FakeSocket {
    constructor(url) {
      super();
      assert.equal(url, endpoint + '/session');
      sockets.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event(sockets.length === 1 ? 'error' : 'open')));
    }
  }
  const connection = await BidiConnection.open(endpoint, { WebSocketImpl: Handshake });
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0].closed, true);
  assert.deepEqual(sockets[0].sent, []);
  const pending = connection.send('session.new');
  sockets[1].close();
  await assert.rejects(pending, /BROWSER_DISCONNECTED/);
  assert.equal(sockets[1].sent.length, 1);
  assert.equal(sockets.length, 2);

  class Closed extends FakeSocket {
    constructor() {
      super();
      sockets.push(this);
      queueMicrotask(() => this.close());
    }
  }
  for (const [opts, count] of [[{}, 2], [{ timeoutMs: 100 }, 1], [{ canRetry: () => false }, 1]]) {
    sockets.length = 0;
    await assert.rejects(BidiConnection.open(endpoint, { WebSocketImpl: Closed, ...opts }), /BiDi upgrade failed/);
    assert.equal(sockets.length, count);
    assert.ok(sockets.every(s => s.closed && !s.sent.length));
  }
});
await test('remote/local value conversion preserves node references and Unicode', () => {
  const value = { entries: [{ node: { sharedId: 'document-node' }, name: '中文' }], nil: null, values: [true, 2] };
  assert.equal(remoteValue(remote(value)).entries[0].node.sharedId, 'document-node');
  assert.deepEqual(remoteValue(localValue({ value: '中文', array: [false, null, 3] })), { value: '中文', array: [false, null, 3] });
});
const fixtureDir = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-bidi-unit-'));
try {
  await test('engine detection accepts renamed branch exe and rejects wrong App.ID', async () => {
    const exe = path.join(fixtureDir, 'vantage-custom.exe'); writeFileSync(exe, 'fixture');
    writeFileSync(path.join(fixtureDir, 'application.ini'), `[App]\nName=Vantage\nVersion=153.5.1\nID=${GECKO_APP_ID}\n[Gecko]\nID=other\n`);
    assert.equal(geckoApplication(exe).name, 'Vantage'); assert.equal((await discoverGecko({ WCU_BROWSER_EXE: exe })).version, '153.5.1');
    assert.equal(appForProgId('FirefoxURL-variant123'), 'firefox'); assert.equal(appForProgId('VantageURL-unknown'), null);
    const lane = new BrowserLane({ env: { WCU_BROWSER_APP: 'chrome', WCU_BROWSER_EXE: exe, WCU_BROWSER_HEADLESS: '1' } });
    assert.equal((await lane.health()).backend, 'bidi'); assert.ok(!lane.bidi.owned); await lane.shutdown();
    writeFileSync(path.join(fixtureDir, 'application.ini'), '[App]\nName=Firefox\nID=wrong\n');
    assert.equal(geckoApplication(exe), null); await assert.rejects(discoverGecko({ WCU_BROWSER_EXE: exe }), /ENGINE_MISMATCH/);
    const explicit = new BrowserLane({ env: { WCU_BROWSER_APP: 'firefox', WCU_BROWSER_EXE: exe } });
    assert.equal(await explicit.bidiBackend(), null, 'Explicit non-Gecko exe keeps the CDP route'); await explicit.shutdown();
  });
  await test('the Windows default Firefox-family browser wins over App Paths order', async () => {
    const install = (folder, name) => {
      const dir = path.join(fixtureDir, folder); mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'application.ini'), `[App]\nName=${name}\nID=${GECKO_APP_ID}\n`);
      const exe = path.join(dir, name.toLowerCase() + '.exe'); writeFileSync(exe, 'fixture'); return exe;
    };
    const firefox = install('Mozilla Firefox', 'Firefox'), vantage = install('浏览器\\Vantage Browser', 'Vantage'), queries = [];
    const query = async args => {
      queries.push(args[1]);
      if (args[1] === 'HKCR\\FirefoxURL-194E8716761A8849\\shell\\open\\command') return `\r\nHKEY_CLASSES_ROOT\\FirefoxURL-194E8716761A8849\\shell\\open\\command\r\n    (Default)    REG_SZ    "${vantage}" -osint -url "%1"\r\n`;
      if (args[1].startsWith('HKLM')) return [firefox, vantage].map(exe => `\r\nHKEY_LOCAL_MACHINE\\...\\App Paths\\${path.basename(exe)}\r\n    (Default)    REG_SZ    ${exe}\r\n`).join('');
      return '';
    };
    assert.equal((await discoverGecko({}, undefined, query)).name, 'Firefox', 'Without a default, App Paths order decides');
    assert.equal((await discoverGecko({}, 'FirefoxURL-194E8716761A8849', query)).path, vantage, 'The default ProgId comes first');
    assert.equal(queries[2], 'HKCR\\FirefoxURL-194E8716761A8849\\shell\\open\\command');
    const lane = new BrowserLane({ env: { WCU_BROWSER_APP: 'firefox', WCU_BROWSER_HEADLESS: '1' } }); lane.progId = 'FirefoxURL-194E8716761A8849';
    assert.equal((await lane.bidiBackend()).progId, 'FirefoxURL-194E8716761A8849', 'Choosing Firefox passes the default ProgId on'); await lane.shutdown();
  });
} finally { rmSync(fixtureDir, { recursive: true, force: true }); }
await test('reg.exe output in the OEM code page keeps Chinese paths', () => {
  const gbk = Buffer.concat([Buffer.from('D:\\'), Buffer.from('c8edbcfe', 'hex'), Buffer.from('\\Vantage Browser\\vantage.exe')]);
  assert.equal(oemText(gbk, '936'), 'D:\\软件\\Vantage Browser\\vantage.exe');
  assert.equal(oemText(Buffer.from('C:\\Program Files'), '437'), 'C:\\Program Files', 'An OEM page TextDecoder lacks falls back to UTF-8');
});
await test('settings and existing browser/quiet routing accept Gecko without new tools', () => {
  assert.equal(normalizeSettings({ browserApp: 'firefox' }).browserApp, 'firefox');
  assert.ok(isBrowserCall({ elementId: 't123abc:42' })); assert.ok(isQuietCall('click', { browserTab: 't123abc' }));
  assert.equal(isQuietCall('launch_app', { target: 'notepad.exe' }), true);
  assert.equal(isQuietCall('launch_app', { target: 'notepad.exe', activate: true }), false, 'Bringing the app forward shows the takeover indicator, as activate_window does');
  assert.equal(appForProgId('MSEdgeHTM'), 'edge'); assert.equal(appForProgId('ChromeHTML'), 'chrome');
});
await test('Firefox OS default retains Chromium fallback until explicitly selected', async () => {
  const lane = new BrowserLane({ env: {} }); lane.resolveApp = async () => (lane.resolvedApp = 'firefox');
  assert.equal(await lane.bidiBackend(), null);
  assert.equal((await lane.health()).backend, undefined); assert.equal(lane.bidi, undefined);
  await lane.shutdown();
});
await test('visible launch refuses before profile or process side effects', async () => {
  await assert.rejects(launchGecko({ headless: false }), /VISIBLE_UNVERIFIED/);
});
await test('kept profiles are executable-specific; a live owner blocks, a dead owner\'s lock is taken over', async () => {
  assert.notEqual(geckoProfileName('C:/Firefox/browser.exe'), geckoProfileName('C:/Vantage/browser.exe'));
  const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-bidi-lock-'));
  try {
    const executable = path.join(root, 'fixture.exe'), profile = path.join(root, geckoProfileName(executable)), lock = path.join(profile, 'wcu-bidi-owner');
    let spawned = 0;
    const spawnImpl = () => {
      spawned++; const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 99996;
      child.kill = () => child.emit('exit', null, 'SIGTERM');
      queueMicrotask(() => child.stderr.emit('data', 'WebDriver BiDi listening on ws://127.0.0.1:1234\n')); return child;
    };
    mkdirSync(profile); writeFileSync(lock, String(process.ppid));
    await assert.rejects(launchGecko({ executable, root, keep: true, spawnImpl }), /BROWSER_PROFILE_BUSY.*running process/);
    assert.equal(spawned, 0, 'A second owner never spawns');
    // Windows process ids are multiples of 4, so 99999 is never a live process:
    // the lock of a server that crashed or was killed.
    writeFileSync(lock, '99999');
    const owned = await launchGecko({ executable, root, keep: true, spawnImpl });
    assert.equal(spawned, 1);
    await assert.rejects(launchGecko({ executable, root, keep: true, spawnImpl }), /BROWSER_PROFILE_BUSY.*running process/);
    assert.equal(spawned, 1, 'An active directory lock cannot be reaped or bypassed');
    await owned.stop(); assert.equal(existsSync(lock), false); assert.equal(existsSync(profile), true, 'The kept profile stays');
    writeFileSync(lock, '');
    await assert.rejects(launchGecko({ executable, root, keep: true, spawnImpl }), /BROWSER_PROFILE_BUSY/);
    const stale = new Date(Date.now() - 60_000);
    utimesSync(lock, stale, stale);
    const recovered = await launchGecko({ executable, root, keep:true, spawnImpl });
    await recovered.stop();
    assert.equal(spawned,2,'A stale empty PID file cannot permanently block the kept profile');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
await test('owned launch has isolated flags, parses split stderr and cleanup is idempotent', async () => {
  const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-bidi-launch-')), traces = [];
  try {
    assert.equal(FIREFOX_PREFS['app.update.disabledForTesting'], true);
    let capturedEnv;
    const owned = await launchGecko({ executable: path.join(root, 'fixture.exe'), root,
      env: { ...process.env, moz_disable_update_processing: '', WCU_APPROVAL_SECRET: 'must-strip' },
      trace: (kind, data) => traces.push({ kind, data }),
      spawnImpl: (exe, args, options) => {
        assert.ok(args.includes('-no-remote')); assert.ok(args.includes('-new-instance')); assert.ok(args.includes('-headless')); assert.equal(options.windowsHide, true);
        capturedEnv = options.env;
        const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 99999;
        child.kill = () => child.emit('exit', null, 'SIGTERM');
        queueMicrotask(() => { child.stderr.emit('data', 'WebDriver BiDi listen'); child.stderr.emit('data', 'ing on ws://127.0.0.1:1234\n'); }); return child;
      } });
    assert.equal(capturedEnv.MOZ_DISABLE_UPDATE_PROCESSING, '1');
    assert.equal(Object.keys(capturedEnv).filter(k => k.toUpperCase() === 'MOZ_DISABLE_UPDATE_PROCESSING').length, 1);
    assert.equal(capturedEnv.WCU_APPROVAL_SECRET, undefined);
    assert.match(readFileSync(path.join(owned.profile, 'user.js'), 'utf8'), /user_pref\("app\.update\.disabledForTesting", true\);/);
    assert.equal(owned.endpoint, 'ws://127.0.0.1:1234'); assert.equal(existsSync(owned.profile), true);
    await owned.stop(); await owned.stop(); assert.equal(existsSync(owned.profile), false); assert.ok(!traces.some(t => t.kind === 'cleanupError'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
await test('profile initialization failure releases only the newly acquired owner lock', async () => {
  const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-bidi-init-'));
  try {
    const executable = path.join(root, 'never-spawn.exe'), profile = path.join(root, geckoProfileName(executable));
    mkdirSync(profile); mkdirSync(path.join(profile, 'user.js'));
    await assert.rejects(launchGecko({ executable, root, keep: true }), /EISDIR|EPERM|EACCES/);
    assert.equal(existsSync(path.join(profile, 'wcu-bidi-owner')), false); assert.equal(existsSync(profile), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
// A second Firefox on a profile another one still has open
// waits without an error. The kept profile is checked first, and the launch
// stops at once with the reason instead of a 20 s timeout.
await test('a kept profile another Firefox still has open stops at once with the reason', async () => {
  const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-bidi-busy-'));
  try {
    const executable = path.join(root, 'fixture.exe'), profile = path.join(root, geckoProfileName(executable));
    let spawned = 0;
    const spawnImpl = () => {
      spawned++; const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 99996;
      child.kill = () => child.emit('exit', null, 'SIGTERM');
      queueMicrotask(() => child.stderr.emit('data', 'WebDriver BiDi listening on ws://127.0.0.1:1234\n')); return child;
    };
    const started = Date.now();
    await assert.rejects(launchGecko({ executable, root, keep: true, spawnImpl, profileBusy: async () => true }),
      error => /^BROWSER_PROFILE_IN_USE: the kept sign-in profile .* is open in another Firefox process.*end the fixture\.exe processes/s.test(error.message) && error.reason === 'profileInUse');
    assert.ok(Date.now() - started < 1500, 'It does not wait for the startup timeout');
    assert.equal(spawned, 0, 'No second browser is started on a busy profile');
    assert.equal(existsSync(path.join(profile, 'wcu-bidi-owner')), false, 'The owner lock is given back');
    const owned = await launchGecko({ executable, root, keep: true, spawnImpl, profileBusy: async () => false });
    assert.equal(spawned, 1); await owned.stop();
    let asked = 0;
    const temp = await launchGecko({ executable, root, spawnImpl, profileBusy: async () => { asked++; return true; } });
    assert.equal(asked, 0, 'A throwaway profile is new, so it is not checked'); await temp.stop();
    // parent.lock answers EBUSY while a browser has it open; one that is
    // closing lets go within the wait.
    const refuse = code => () => { throw Object.assign(new Error(code), { code }); };
    assert.equal(await geckoProfileBusy(profile), false, 'No parent.lock: not busy');
    assert.equal(await geckoProfileBusy(profile, { waitMs: 250, open: refuse('EBUSY') }), true);
    let tries = 0;
    assert.equal(await geckoProfileBusy(profile, { open: () => { if (++tries < 3) refuse('EBUSY')(); return 7; }, close: () => {} }), false, 'A lock let go within the wait is not busy');
    assert.equal(tries, 3);
    assert.equal(await geckoProfileBusy(profile, { waitMs: 250, open: refuse('EPERM') }), false, 'Only EBUSY means another process has it open');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
// Why a Firefox-family program did not start, said at once and in
// words the user can act on.
await test('a developer-tools policy stops the launch before it waits; failures name their cause', async () => {
  const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-bidi-start-'));
  try {
    const app = path.join(root, 'App'), exe = path.join(app, 'Iceweasel.exe');
    mkdirSync(path.join(app, 'distribution'), { recursive: true }); writeFileSync(exe, 'fixture');
    writeFileSync(path.join(app, 'application.ini'), `[App]\nName=Firefox\nVersion=161.0\nID=${GECKO_APP_ID}\n`);
    const noRegistry = async () => '';
    assert.equal(await geckoPolicyBlock(exe, { query: noRegistry }), null, 'No policy, no block');
    assert.equal(await geckoPolicyBlock(path.join(root, 'missing.exe'), { query: async () => { throw new Error('a non-Gecko program reads no policy'); } }), null);
    const policies = path.join(app, 'distribution', 'policies.json');
    writeFileSync(policies, '﻿{"policies":{"DisableDeveloperTools":false}}');
    assert.equal(await geckoPolicyBlock(exe, { query: noRegistry }), null, 'The policy set to false allows BiDi');
    writeFileSync(policies, '{"policies":{"DisableDeveloperTools":true}}');
    assert.deepEqual(await geckoPolicyBlock(exe, { query: noRegistry }), { source: policies });
    rmSync(policies);
    const asked = [];
    const registry = async args => { asked.push(args[1]); return args[1].startsWith('HKCU') ? '\r\nHKEY_CURRENT_USER\\SOFTWARE\\Policies\\Mozilla\\Firefox\r\n    DisableDeveloperTools    REG_DWORD    0x1\r\n' : ''; };
    assert.deepEqual(await geckoPolicyBlock(exe, { query: registry }), { source: 'HKCU\\SOFTWARE\\Policies\\Mozilla\\Firefox' });
    assert.deepEqual(asked, ['HKLM\\SOFTWARE\\Policies\\Mozilla\\Firefox', 'HKCU\\SOFTWARE\\Policies\\Mozilla\\Firefox'], 'Machine policies first; Iceweasel keeps Name=Firefox');
    assert.equal(await geckoPolicyBlock(exe, { query: async () => '    DisableDeveloperTools    REG_DWORD    0x0\r\n' }), null);
    let spawned = 0;
    // A program that never started has no pid and emits only 'error', as Node's does.
    const child = (behave, { started = true } = {}) => () => {
      spawned++; const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); if (started) c.pid = 99992;
      c.kill = () => c.emit('exit', null, 'SIGTERM'); queueMicrotask(() => behave(c)); return c;
    };
    await assert.rejects(launchGecko({ executable: exe, root, policy: async () => ({ source: 'HKLM\\SOFTWARE\\Policies\\Mozilla\\Firefox' }), spawnImpl: child(() => {}) }),
      /BROWSER_POLICY_BLOCKED: an enterprise policy \(DisableDeveloperTools, in HKLM\\SOFTWARE\\Policies\\Mozilla\\Firefox\) .*Firefox cannot start WebDriver BiDi.*about:policies/);
    assert.equal(spawned, 0, 'A blocked browser is not started and not waited for');
    const none = async () => null;
    await assert.rejects(launchGecko({ executable: exe, root, policy: none, spawnImpl: child(c => c.emit('exit', 3221225781, null)) }),
      /Firefox exited 3221225781 \(0xC0000135: a DLL it needs is missing\)\. Install the Microsoft Visual C\+\+ 2015-2022 x64 runtime/);
    await assert.rejects(launchGecko({ executable: exe, root, policy: none, spawnImpl: child(c => c.emit('exit', 1, null)) }), /Firefox exited 1; $/);
    const refused = Date.now();
    await assert.rejects(launchGecko({ executable: exe, root, policy: none, spawnImpl: child(c => c.emit('error', Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN', errno: -4094 })), { started: false }) }),
      /Windows refused to start .*Iceweasel\.exe \(spawn UNKNOWN\)\. Smart App Control or an application control policy/);
    assert.ok(Date.now() - refused < 1500, 'A program that never started is not waited for');
    await assert.rejects(launchGecko({ executable: exe, root, policy: none, spawnImpl: child(c => c.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })), { started: false }) }), /Iceweasel\.exe was not found/);
    await assert.rejects(launchGecko({ executable: exe, root, policy: none, timeoutMs: 60, spawnImpl: child(c => c.stderr.emit('data', '*** You are running in headless mode.\r\n')) }),
      /BROWSER_TIMEOUT: Firefox startup; .*Only the headless notice appeared: an enterprise policy \(DisableDeveloperTools\) may have turned off developer tools; about:policies/s);
    await assert.rejects(launchGecko({ executable: exe, root, policy: none, timeoutMs: 60, spawnImpl: child(c => c.stderr.emit('data', '*** You are running in headless mode.\r\nJavaScript error: x\r\n')) }),
      error => /BROWSER_TIMEOUT/.test(error.message) && !/about:policies/.test(error.message));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
await test('URLs and keys reject desktop shortcuts and ambiguous input', () => {
  assert.equal(bidiUrl('example.com/a'), 'https://example.com/a');
  assert.throws(() => bidiUrl('搜索词'), /search URL/); assert.throws(() => bidiUrl('javascript:alert(1)'), /INVALID_ARGUMENTS/);
  assert.throws(() => keyActions(['ctrl', 'l']), /BROWSER_UI_SHORTCUT/); assert.throws(() => keyActions(['a', 'b']), /one non-modifier/);
  assert.deepEqual(keyActions(['ctrl', 'a']).map(e => e.type), ['keyDown', 'keyDown', 'keyUp', 'keyUp']);
  assert.equal(keyActions(['Enter'])[0].value, '\uE007'); assert.equal(keyActions(['中'])[0].value, '中');
});

class FakeBidi {
  listeners = new Set(); calls = []; closed = false; value = ''; next = 0;
  emit(method, params) { for (const listener of this.listeners) listener({ type: 'event', method, params }); }
  async send(method, params) {
    this.calls.push({ method, params });
    if (method === 'browsingContext.create') return { context: `context-${++this.next}` };
    if (method === 'browsingContext.navigate') { this.emit('browsingContext.navigationStarted', { context: params.context, url: params.url }); return { navigation: 'n', url: params.url }; }
    if (method === 'browsingContext.getTree') return { contexts: Array.from({ length: this.next }, (_, i) => ({ context: `context-${i + 1}`, url: 'https://fixture.test' })) };
    if (method === 'script.callFunction') {
      if (params.functionDeclaration.includes(domOutline.toString())) return { type: 'success', result: remote({ title: 'Fixture', url: 'https://fixture.test', entries: [
        { node: { sharedId: 'field' }, role: 'textbox', name: '关键词', value: this.value, states: [] },
        { node: { sharedId: 'button' }, role: 'button', name: '提交', value: '', states: [] }], iframes: 0, truncated: false }) };
      if (params.arguments?.[0]?.value === 'set') this.value = params.arguments[1].value;
      return { type: 'success', result: remote(this.value) };
    }
    if (method === 'browsingContext.captureScreenshot') {
      return { data: viewportBase64 };
    }
    return {};
  }
  close() { this.closed = true; }
}
function fixture() { const connection = new FakeBidi(); const lane = new BidiBrowserLane({ env: {}, connection }); const tab = lane.tabFor({ context: 'context-1', url: 'https://fixture.test' }); connection.next = 1; return { connection, lane, tab }; }
await test('explicit endpoint health is cold and does not require a local executable', async () => {
  const lane = new BrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234', WCU_BROWSER_APP: 'edge', WCU_BROWSER_EXE: 'missing.exe' } });
  const health = await lane.health(); assert.equal(health.backend, 'bidi'); assert.equal(health.configuredEndpoint, true);
  assert.equal(health.agentBrowser, null); assert.equal(lane.bidi.connection, undefined); await lane.shutdown();
});
await test('configured endpoint ends only its own session and permits retry after busy', async () => {
  const open = BidiConnection.open;
  try {
    const rejected = new FakeBidi(); rejected.send = async function(method) { this.calls.push({ method }); throw new Error('Maximum number of active sessions'); };
    BidiConnection.open = async () => rejected;
    const lane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    await assert.rejects(lane.ensure(), /Maximum number/); assert.deepEqual(rejected.calls.map(c => c.method), ['session.new']);
    assert.equal(lane.connection, null); assert.equal(lane.owned, null);
    const accepted = new FakeBidi(); BidiConnection.open = async () => accepted;
    await lane.ensure(); assert.equal(lane.sessionOwned, true); await lane.shutdown();
    assert.ok(accepted.calls.some(c => c.method === 'session.end')); assert.ok(!accepted.calls.some(c => c.method === 'browser.close'));
  } finally { BidiConnection.open = open; }
});
await test('legacy Gecko negotiates the string prompt form only after a typed rejection', async () => {
  const open = BidiConnection.open;
  const connection = new FakeBidi();
  const send = connection.send.bind(connection), attempts = [];
  const lane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
  try {
    connection.send = async (method, params) => {
      if (method === 'session.new') {
        attempts.push(params.capabilities.alwaysMatch.unhandledPromptBehavior);
        if (attempts.length === 1) throw Error('BROWSER_BIDI_ERROR: invalid argument: Expected "unhandledPromptBehavior" to be a string');
        return { sessionId: 'legacy', capabilities: { browserVersion: '127.0.2' } };
      }
      return send(method, params);
    };
    BidiConnection.open = async () => connection;
    await lane.ensure();
    assert.deepEqual(attempts, [{ default: 'ignore' }, 'ignore']);
    assert.equal(lane.capabilities.perTabConcurrency, false);
    assert.equal(lane.sessionCreateCount, 1);
  } finally { BidiConnection.open = open; await lane.shutdown(); }
});
await test('failed configured session subscription releases its created session', async () => {
  const open = BidiConnection.open;
  try {
    const connection = new FakeBidi(), send = connection.send.bind(connection);
    connection.send = async (method, params) => { if (method === 'session.subscribe') throw new Error('subscription failed'); return send(method, params); };
    BidiConnection.open = async () => connection;
    const lane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    await assert.rejects(lane.ensure(), /subscription failed/);
    assert.ok(connection.calls.some(c => c.method === 'session.end')); assert.ok(!connection.calls.some(c => c.method === 'browser.close'));
  } finally { BidiConnection.open = open; }
});
await test('an early clean Gecko exit permits one fresh temporary launch before connection', async () => {
  const open = BidiConnection.open;
  const root = mkdtempSync(path.join(os.tmpdir(), 'wcu-bidi-start-'));
  try {
    for (const mode of ['recover', 'repeat', 'nonzero', 'signal', 'kept', 'cancelled', 'shutdown', 'policy']) {
      const controller = new AbortController();
      const profiles = [], traces = [], connections = [];
      let policies = 0;
      const lane = new BidiBrowserLane({
        env: { WCU_BROWSER_PROFILE: root, WCU_BROWSER_SIGNIN: mode === 'kept' ? '1' : '0' },
        executable: { path: path.join(root, 'firefox.exe') },
        trace: kind => traces.push(kind),
        profileBusy: async () => false,
        policy: async () => ++policies === 2 && mode === 'policy' ? { source: 'fixture' } : null,
        spawnImpl: (_exe, args) => {
          const profile = args[args.indexOf('-profile') + 1];
          assert.ok(profiles.every(previous => previous !== profile && !existsSync(previous)));
          profiles.push(profile);
          const child = Object.assign(new EventEmitter(), { pid: 99992, stdout: new EventEmitter(), stderr: new EventEmitter() });
          child.kill = () => child.emit('exit', null, 'SIGTERM');
          queueMicrotask(() => {
            if (mode === 'cancelled') controller.abort();
            if (mode === 'shutdown') lane.close();
            if (mode === 'recover' && profiles.length === 2) {
              child.stderr.emit('data', 'WebDriver BiDi listening on ws://127.0.0.1:1234');
            } else if (mode === 'signal') child.kill();
            else child.emit('exit', mode === 'nonzero' ? 1 : 0, null);
          });
          return child;
        },
      });
      BidiConnection.open = async () => {
        const connection = new FakeBidi();
        connections.push(connection);
        return connection;
      };
      try {
        if (mode === 'recover') {
          const [first, second] = await Promise.all([lane.ensure(), lane.ensure()]);
          assert.equal(first, second);
          assert.equal(connections.length, 1);
          assert.equal(first.calls.filter(c => c.method === 'session.new').length, 1);
        } else {
          await assert.rejects(lane.ensure({ signal: controller.signal }),
            mode === 'cancelled' ? /CANCELLED/ : mode === 'policy' ? /POLICY_BLOCKED/ : /exited/);
          assert.equal(connections.length, 0);
        }
      } finally { lane.close(); await lane.shutdown(); }
      assert.equal(profiles.length, mode === 'recover' || mode === 'repeat' ? 2 : 1, mode);
      const retried = ['recover', 'repeat', 'policy'].includes(mode);
      assert.equal(traces.filter(kind => kind === 'restartAfterEarlyExit').length, Number(retried), mode);
      assert.equal(policies, retried ? 2 : 1, mode);
      assert.ok(profiles.every(profile => existsSync(profile) === (mode === 'kept')), mode);
    }
  } finally {
    BidiConnection.open = open;
    rmSync(root, { recursive: true, force: true });
  }
});
await test('only a confirmed dead disposable Gecko can restart once after a subscribe timeout', async () => {
  const open = BidiConnection.open;
  try {
    for (const mode of ['recover', 'peer', 'repeat', 'kept', 'external', 'still-running', 'cancelled', 'later', 'protocol']) {
      const connections = [], children = [], traces = [];
      const controller = new AbortController();
      const env = mode === 'kept' ? { WCU_BROWSER_SIGNIN: '1' } :
        mode === 'external' ? { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } : {};
      const lane = new BidiBrowserLane({ env, executable: { path: 'fixture' },
        trace: kind => traces.push(kind),
        launchImpl: async () => {
          assert.ok(children.every(child => child.exited));
          const child = { endpoint: 'ws://127.0.0.1:1234', exited: false, exit: Promise.resolve(),
            async stop() {
              this.exited = mode !== 'still-running';
              if (mode === 'cancelled' || mode === 'peer') controller.abort();
            } };
          children.push(child);
          return child;
        },
      });
      BidiConnection.open = async () => {
        const connection = new FakeBidi();
        connections.push(connection);
        const send = connection.send.bind(connection);
        connection.send = async (method, params) => {
          const res = await send(method, params);
          if (method === (mode === 'later' ? 'network.addIntercept' : 'session.subscribe') &&
              (connections.length === 1 || mode === 'repeat')) {
            connection.emit('browsingContext.contextCreated', { context: 'partial' });
            if (mode === 'protocol') throw Error('subscription failed');
            const slow = new BidiConnection(new FakeSocket());
            try { return await slow.send(method, params, 5); } finally { slow.close(); }
          }
          return res;
        };
        return connection;
      };
      try {
        if (mode === 'peer') {
          const first = assert.rejects(lane.ensure({ signal: controller.signal }), /CANCELLED/);
          const second = lane.ensure();
          const [, connection] = await Promise.all([first, second]);
          assert.equal(connection, connections[1]);
        } else if (mode === 'recover') {
          const [one, two] = await Promise.all([lane.ensure(), lane.ensure()]);
          assert.equal(one, two);
          assert.equal(one, connections[1]);
          connections[0].emit('browsingContext.contextCreated', { context: 'late' });
          assert.equal(lane.contexts.size, 0);
        } else {
          await assert.rejects(lane.ensure({ signal: controller.signal }),
            mode === 'protocol' ? /subscription failed/ : mode === 'cancelled' ? /CANCELLED/ : /BROWSER_TIMEOUT/);
        }
        assert.equal(lane.launchWaiters.size, 0);
        const retry = ['recover', 'peer', 'repeat'].includes(mode);
        assert.equal(connections.length, retry ? 2 : 1, mode);
        assert.equal(children.length, mode === 'external' ? 0 : connections.length, mode);
        assert.equal(traces.filter(k => k === 'restartAfterSubscriptionTimeout').length, Number(retry), mode);
        assert.equal(connections[0].closed, true);
        assert.equal(connections[0].calls.filter(c => c.method === 'session.end').length, 1);
        assert.ok(connections.every(c => c.calls.every(({ method }) => !['browsingContext.create',
          'browsingContext.navigate', 'input.performActions'].includes(method))));
      } finally { await lane.shutdown(); }
    }
  } finally { BidiConnection.open = open; }
});
await test('concurrent endpoint callers wait for session initialization', async () => {
  const open = BidiConnection.open;
  try {
    const connection = new FakeBidi(), send = connection.send.bind(connection); let release;
    const initialized = new Promise(resolve => { release = resolve; }); let ready = false;
    connection.send = async (method, params) => {
      if (method === 'session.new') { await initialized; ready = true; }
      if (method === 'browsingContext.getTree') assert.equal(ready, true);
      return send(method, params);
    };
    BidiConnection.open = async () => connection;
    const lane = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: 'ws://127.0.0.1:1234' } });
    const first = lane.ensure(); await Promise.resolve();
    const second = lane.annotateWindows({ windows: [] }); release();
    const [, listing] = await Promise.all([first, second]);
    assert.equal(connection.calls.filter(c => c.method === 'session.new').length, 1);
    assert.equal(Object.hasOwn(listing.browserLane.browsers[0], 'processId'), false);
    assert.doesNotThrow(() => encodeBrokerFrame(listing));
    await lane.shutdown();
  } finally { BidiConnection.open = open; }
});
await test('invalid browser context is diagnosed instead of issuing page commands', async () => {
  const { lane, connection } = fixture(); connection.send = async () => ({ contexts: [{ context: null }] });
  await assert.rejects(lane.refresh(), /BROWSER_BIDI_CONTEXT.*content-process/);
});
await test('DOM outline IDs stable, navigation IDs invalidated and never reused', async () => {
  const { connection, lane, tab } = fixture();
  const a = await lane.outline(tab), b = await lane.outline(tab); assert.equal(a.rows[0].id, b.rows[0].id);
  connection.emit('browsingContext.navigationStarted', { context: tab.context, url: 'https://other.test' });
  await assert.rejects(lane.run('click', { elementId: a.rows[0].id }), /BROWSER_ELEMENT_STALE/);
  const c = await lane.outline(tab); assert.notEqual(c.rows[0].id, a.rows[0].id);
  const other = fixture(); assert.notEqual(other.lane.idFor(other.tab, 'field'), c.rows[0].id);
});
await test('new-tab routing, address navigation, full/diff and field verification', async () => {
  const { lane } = fixture(); const r = await lane.run('set_value', { elementId: 'new-tab', value: 'https://fixture.test' });
  assert.equal(r.meta.opened.id, r.meta.tab.id); assert.equal(r.meta.channel, 'browser'); assert.match(r.text, /textbox "关键词"/);
  const tab = lane.tabs.get(r.meta.opened.id); const id = (await lane.outline(tab)).rows[0].id;
  const edit = await lane.run('set_value', { elementId: id, value: '中文' }); assert.equal(edit.meta.verifyValue, '中文'); assert.match(edit.text, /^\+ .*value="中文"/m);
  assert.equal((await lane.run('set_value', { elementId: `${tab.key}:address`, value: 'https://other.test' })).meta.pageChange, 'full');
});
await test('click modifiers and locate fail explicitly on Firefox BiDi tabs', async () => {
  const { lane, tab } = fixture();
  const btnId = (await lane.outline(tab)).rows[1].id;
  await assert.rejects(lane.run('click', { elementId: btnId, modifiers: ['Control'] }), /BROWSER_BIDI_UNSUPPORTED:.*modifiers/);
  await assert.rejects(lane.run('locate', { browserTab: tab.key, locator: { text: '提交' } }), /BROWSER_BIDI_UNSUPPORTED/);
});
// As in the Chromium lane, a navigation that is not
// interactive within 15 s keeps loading in its tab and the call says so.
await test('a navigation slower than 15 s keeps loading in its tab instead of failing', async () => {
  const { connection, lane, tab } = fixture(); lane.navigateAnswerMs = 40;
  const send = connection.send.bind(connection); let finishNav, failNav;
  connection.send = (method, params, timeoutMs) => {
    if (method !== 'browsingContext.navigate') return send(method, params);
    connection.calls.push({ method, params, timeoutMs });
    connection.emit('browsingContext.navigationStarted', { context: params.context, url: params.url });
    return new Promise((resolve, reject) => { finishNav = () => resolve({ navigation: 'n', url: params.url }); failNav = reject; });
  };
  const slow = await lane.run('set_value', { elementId: `${tab.key}:address`, value: 'https://slow.test/issues' });
  assert.equal(slow.meta.ok, true); assert.equal(slow.meta.stillLoading, true); assert.equal(slow.meta.navigatingTo, 'https://slow.test/issues');
  assert.match(slow.meta.verificationNote, /has not answered within 15 s; the tab keeps loading it/);
  assert.ok(connection.calls.at(-1).timeoutMs > 15000, 'The command stays pending past the 15 s answer');
  const read = await lane.run('snapshot', { browserTab: tab.key });
  assert.equal(read.meta.stillLoading, true, 'A read while it loads says so'); assert.equal(read.meta.navigatingTo, 'https://slow.test/issues');
  finishNav(); await delay(0);
  assert.equal(tab.navigatingTo, null, 'The late answer clears the mark');
  assert.equal((await lane.run('snapshot', { browserTab: tab.key })).meta.stillLoading, undefined);
  const opened = await lane.run('set_value', { elementId: 'new-tab', value: 'https://slow.test/new' });
  assert.equal(opened.meta.stillLoading, true, 'A slow new tab is opened and reported the same way'); assert.equal(opened.meta.opened.id, opened.meta.tab.id);
  failNav(new Error('BROWSER_TIMEOUT: browsingContext.navigate; outcome unknown')); await delay(0);
  assert.equal(lane.tabs.get(opened.meta.opened.id).navigatingTo, null, 'A late failure only clears the mark');
  connection.send = (method, params) => method === 'browsingContext.navigate' ? Promise.reject(new Error('BROWSER_BIDI_ERROR: unknown error: NS_ERROR_UNKNOWN_HOST')) : send(method, params);
  await assert.rejects(lane.run('set_value', { elementId: `${tab.key}:address`, value: 'https://nohost.test/' }), /NS_ERROR_UNKNOWN_HOST/, 'A navigation that fails within the 15 s still fails');
});
await test('invalid mixed targets, mismatched tabs and address misuse send no commands', async () => {
  const { connection, lane, tab } = fixture();
  for (const args of [{ browserTab: tab.key, x: 10 }, { elementId: `${tab.key}:1`, browserTab: 'tab-other' }, { elementId: `${tab.key}:address` }])
    await assert.rejects(lane.run('click', args), /INVALID_ARGUMENTS/);
  assert.equal(connection.calls.length, 0);
});
await test('queued cancellation prevents writes and queue survives rejected call', async () => {
  const { lane, connection, tab } = fixture(); const id = (await lane.outline(tab)).rows[0].id;
  let release; lane.queue = new Promise(resolve => { release = resolve; });
  const request = { cancelled: false }, pending = lane.run('set_value', { elementId: id, value: 'must-not-write' }, request);
  request.cancelled = true; release(); await assert.rejects(pending, /COMPUTER_USE_CANCELLED/); assert.equal(connection.value, '');
  assert.equal((await lane.run('set_value', { elementId: id, value: 'ok' })).meta.verifyValue, 'ok');
});
await test('click uses sharedId element origin and always releases virtual inputs', async () => {
  const { lane, connection, tab } = fixture(); const id = (await lane.outline(tab)).rows[1].id;
  await lane.run('click', { elementId: id });
  const sent = connection.calls.find(call => call.method === 'input.performActions');
  assert.deepEqual(sent.params.actions[0].actions[0].origin, { type: 'element', element: { sharedId: 'button' } });
  assert.ok(connection.calls.some(call => call.method === 'input.releaseActions'));
});
await test('a BiDi receipt can appear after input without another click', async () => {
  const { lane, connection, tab } = fixture();
  const elementId = (await lane.outline(tab)).rows[1].id;
  const outline = lane.outline.bind(lane);
  let reads = 0;
  lane.outline = async (...args) => {
    const page = await outline(...args);
    if (++reads >= 3) page.rows.push({ role: 'heading', name: 'Order received' });
    return page;
  };
  const result = await lane.run('click', { elementId, expectText: 'order received' });
  assert.equal(result.meta.textCheck, 'appeared');
  assert.equal(result.meta.verification, 'sent');
  assert.equal(connection.calls.filter(c => c.method === 'input.performActions').length, 1);
});
await test('prompt race returns promptly; blocks reads, stages Unicode answer, handles Enter', async () => {
  const { lane, connection, tab } = fixture();
  const pending = lane.untilPrompt(tab, () => new Promise(() => {}));
  connection.emit('browsingContext.userPromptOpened', { context: tab.context, type: 'prompt', message: '名字', defaultValue: '默认' });
  assert.equal(await pending, undefined); assert.equal(tab.promptWaiters.size, 0);
  await assert.rejects(lane.run('tree', { browserTab: tab.key }), /BROWSER_DIALOG_OPEN/);
  await lane.run('type_text', { browserTab: tab.key, text: '张三' });
  const r = await lane.run('keypress', { browserTab: tab.key, keys: ['Enter'] }); assert.equal(r.meta.handledDialog, 'accepted');
  assert.equal(connection.calls.find(call => call.method === 'browsingContext.handleUserPrompt').params.userText, '张三');
});
await test('Gecko publishes only requested references and bounds them across dynamic updates', async () => {
  const { lane, tab } = fixture();
  const preview = await lane.outline(tab, 1);
  assert.equal(preview.rows.length, 1);
  assert.equal(preview.truncated, true);
  assert.equal(tab.ids.size, 1);
  const found = await lane.run('find', { browserTab: tab.key, query: '提交', maxResults: 1, controlType: 'button' });
  assert.equal(found.meta.count, 1);
  assert.equal(tab.ids.size, 2);
  const [field, button] = [...tab.ids.keys()];
  for (let i = 0; i < 19998; i++) lane.idFor(tab, 'dynamic-' + i);
  assert.equal(lane.idFor(tab, 'field'), preview.rows[0].id);
  lane.idFor(tab, 'replacement');
  assert.equal(tab.ids.size, 20000);
  assert.equal(tab.byShared.size, 20000);
  assert.equal(tab.ids.get(field), 'field');
  assert.equal(tab.ids.has(button), false);
  assert.equal(tab.byShared.has('button'), false);
  await assert.rejects(lane.run('click', { elementId: found.meta.results[0].id }), /STALE/);
});
await test('wait_for observes, times out, validates query and honours cancellation', async () => {
  const { lane, tab } = fixture();
  assert.equal((await lane.run('wait_for', { browserTab: tab.key, condition: 'text', query: '关键词' })).meta.verification, 'observed');
  assert.equal((await lane.run('wait_for', { browserTab: tab.key, condition: 'text', query: 'missing', timeoutMs: 0 })).meta.verification, 'timeout');
  await assert.rejects(lane.run('wait_for', { browserTab: tab.key, condition: 'text' }), /requires query/);
  await assert.rejects(lane.run('wait_for', { browserTab: tab.key, condition: 'text', query: 'missing' }, { cancelled: true }), /CANCELLED/);
});
await test('Gecko waits never verify disappearance from a partial DOM scan', async () => {
  const { lane, tab } = fixture();
  const args = { browserTab: tab.key, condition: 'element', query: 'Pending', timeoutMs: 0 };
  let count = 0, truncated = true;
  lane.find = async () => ({ meta: { count, truncated } });
  assert.equal((await lane.run('wait_for', { ...args, appear: false })).meta.verification, 'timeout');
  count = 1;
  assert.equal((await lane.run('wait_for', args)).meta.verification, 'observed');
  count = 0;
  truncated = false;
  assert.equal((await lane.run('wait_for', { ...args, appear: false })).meta.verification, 'observed');
});
await test('wait_for yields the tab or shared session between polls and rechecks the page', async () => {
  for (const perTabConcurrency of [true, false]) {
    const { lane, tab } = fixture();
    lane.capabilities.perTabConcurrency = perTabConcurrency;
    const sampled = Promise.withResolvers();
    let changed = false;
    lane.find = async () => { sampled.resolve(); return { meta: { count: Number(changed) } }; };
    const args = { browserTab: tab.key, condition: 'text', query: 'ready', intervalMs: 30, timeoutMs: 1200 };
    const pending = lane.run('wait_for', args);
    await sampled.promise;
    await lane.runOnTab(tab, {}, () => { changed = true; });
    assert.equal((await pending).meta.verification, 'observed');
    assert.equal(tab.promptWaiters.size, 0);
  }
});
await test('wait_for caps waits, removes listeners and respects cancellation, close and external deadlines', async () => {
  const { lane, tab } = fixture();
  const args = { browserTab: tab.key, condition: 'text', query: 'missing', timeoutMs: 60, intervalMs: 2000 };
  const result = await lane.run('wait_for', args);
  assert.equal(result.meta.verification, 'timeout');
  assert.ok(result.meta.elapsedMs < 1000);
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  const holder = lane.runOnTab(tab, {}, () => { held.resolve(); return release.promise; });
  await held.promise;
  try {
    const queued = await lane.run('wait_for', args, { deadlineAt: Date.now() + 1000 });
    assert.equal(queued.meta.verification, 'timeout');
    await assert.rejects(lane.run('wait_for', { ...args, timeoutMs: 1000 }, { deadlineAt: Date.now() + 50 }), /BROWSER_TIMEOUT/);
  } finally { release.resolve(); await holder; }
  const controller = new AbortController();
  const waiting = lane.run('wait_for', { ...args, timeoutMs: 5000 }, { signal: controller.signal });
  await delay(0);
  assert.equal(tab.promptWaiters.size, 1);
  controller.abort();
  await assert.rejects(waiting, /CANCELLED/);
  assert.equal(tab.promptWaiters.size, 0);
  const closing = lane.run('wait_for', { ...args, timeoutMs: 5000 }, { deadlineAt: Date.now() + 1000 });
  await delay(0);
  lane.forgetTab(tab);
  await assert.rejects(closing, /BROWSER_TAB_NOT_FOUND/);
  assert.equal(tab.promptWaiters.size, 0);
});
await test('screenshot and snapshot honor maxWidth without changing the page', async () => {
  const { lane, tab, connection } = fixture();
  const { screenshot } = await lane.run('screenshot', { browserTab: tab.key, maxWidth: 640 });
  const png = decodeVisionPngBase64(screenshot.base64);
  assert.deepEqual([screenshot.width, screenshot.height, png.width, png.height], [640, 360, 640, 360]);
  assert.match(screenshot.note, /scaled from 1280/);
  const snap = await lane.run('snapshot', { browserTab: tab.key, maxWidth: 321, includeScreenshot: true });
  assert.deepEqual([snap.screenshot.width, snap.screenshot.height], [321, 181]);
  for (const maxWidth of [0, 1280, 2000]) {
    const original = await lane.run('screenshot', { browserTab: tab.key, maxWidth });
    assert.equal(original.screenshot.base64, viewportBase64);
  }
  assert.ok(!connection.calls.some(call => call.method === 'browsingContext.setViewport'));
});
await test('PNG scaling preserves colors and opacity at fractional boundaries', async () => {
  const scaled = async (data, w) => {
    const result = await bidiViewportPng(data.toString('base64'), w);
    return windowPixels(decodeVisionPngBase64(result.base64).bytes);
  };
  // Three RGB columns, one red, one green, one blue. Identical second row uses Up.
  const rgb = testPng(3, 2, 3, Buffer.from([0, 255,0,0, 0,255,0, 0,0,255, 2, 0,0,0, 0,0,0, 0,0,0]));
  const two = await scaled(rgb, 2);
  assert.deepEqual([...two.rows], [0, 170,85,0, 0,85,170]);
  // Each filter encodes the same four gray pixels [10, 60] and [30, 100].
  const deltas = [[10,60,30,100], [10,50,30,70], [10,60,20,40], [10,55,25,55], [10,50,20,40]];
  const pixel = n => [n, n, n];
  for (const [filter, [a, b, c, d]] of deltas.entries()) {
    const rows = Buffer.from([filter, ...pixel(a), ...pixel(b), filter, ...pixel(c), ...pixel(d)]);
    assert.deepEqual([...(await scaled(testPng(2, 2, 3, rows), 1)).rows], [0, 50, 50, 50]);
  }
  const rgba = testPng(2, 2, 4, Buffer.from([0, 255,0,0,255, 0,0,255,0, 0, 0,255,0,255, 255,0,0,0]));
  const one = await scaled(rgba, 1);
  assert.deepEqual([...one.rows], [0, 128,128,0,128]);
  const vertical = await scaled(testPng(5, 3, 3, Buffer.from([0,...Array(15).fill(0), 0,...Array(15).fill(120), 0,...Array(15).fill(240)])), 3);
  assert.deepEqual([...vertical.rows], [0, ...Array(9).fill(40), 0, ...Array(9).fill(200)]);
});
await test('PNG processing rejects invalid rows, checksums and dimensions and propagates cancellation', async () => {
  const broken = testPng(10, 2);
  broken[20] ^= 1;
  for (const png of [broken, testPng(10, 2, 3, Buffer.alloc(61)), testPng(10, 2, 3, Buffer.alloc(63)),
      testPng(10, 2, 3, Buffer.alloc(62, 5)), testPng(10000, 10000, 3, Buffer.alloc(1))]) {
    await assert.rejects(bidiViewportPng(png.toString('base64'), 5), /BROWSER_PROTOCOL/);
  }
  await assert.rejects(bidiViewportPng(viewportBase64, -1), /INVALID_ARGUMENTS/);
  let polls = 0;
  await assert.rejects(bidiViewportPng(viewportBase64, 640, {
    get cancelled() { return ++polls > 8; },
  }), /COMPUTER_USE_CANCELLED/);
  const controller = new AbortController();
  const pending = bidiViewportPng(viewportBase64, 640, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /COMPUTER_USE_CANCELLED/);
});
await test('disabled lane and disconnected session reject before mutation', async () => {
  const { lane, connection, tab } = fixture(); lane.env.WCU_BROWSER_LANE = 'off';
  await assert.rejects(lane.run('set_value', { elementId: 'new-tab', value: 'https://fixture.test' }), /UNAVAILABLE/);
  delete lane.env.WCU_BROWSER_LANE; connection.closed = true;
  await assert.rejects(lane.run('tree', { browserTab: tab.key }), /DISCONNECTED/); assert.equal(connection.calls.length, 0);
});
await test('DOM setters reject detached/disabled/readonly without side effects', () => {
  const base = { isConnected: true, tagName: 'INPUT', type: 'text', matches: () => false, closest: () => null, getAttribute: () => null };
  assert.throws(() => domElement.call({ ...base, isConnected: false }, 'set', 'x'), /STALE/);
  assert.throws(() => domElement.call({ ...base, matches: () => true }, 'set', 'x'), /disabled/);
  assert.throws(() => domElement.call({ ...base, readOnly: true }, 'set', 'x'), /read-only/);
  assert.throws(() => domElement.call({ ...base, type: 'checkbox' }, 'set', 'maybe'), /true or false/);
  assert.throws(() => domElement.call({ ...base, type: 'radio', checked: true }, 'set', 'false'), /radio/);
  assert.equal(domElement.call({ ...base, type: 'password', value: 'secret' }, 'read'), '[redacted; length=6]');
});
await test('select options validate atomically and checkbox uses one click', () => {
  const base = { isConnected: true, matches: () => false, closest: () => null, getAttribute: () => null };
  const a = { value: 'a', text: '北京', selected: true }, b = { value: 'b', text: '上海', disabled: true };
  const select = { ...base, tagName: 'SELECT', options: [a, b] };
  assert.throws(() => domElement.call(select, 'set', '上海'), /OPTION_DISABLED/); assert.equal(a.selected, true);
  assert.throws(() => domElement.call(select, 'set', '不存在'), /OPTION_NOT_FOUND/);
  let clicks = 0; const box = { ...base, tagName: 'INPUT', type: 'checkbox', checked: false, click() { this.checked = !this.checked; clicks++; } };
  assert.equal(domElement.call(box, 'set', 'true'), 'checked'); domElement.call(box, 'set', 'true'); assert.equal(clicks, 1);
});
await test('DOM value validation preserves invalid number and dispatches setter events', () => {
  const saved = { document: globalThis.document, HTMLInputElement: globalThis.HTMLInputElement, InputEvent: globalThis.InputEvent };
  class Input { set value(value) { this.actual = value; } get value() { return this.actual; } }
  try {
    globalThis.HTMLInputElement = Input; globalThis.InputEvent = class extends Event {};
    globalThis.document = { createElement: () => ({ set value(v) { this.actual = this.type === 'number' && Number.isNaN(Number(v)) ? '' : v; }, get value() { return this.actual; } }) };
    const events = [], el = Object.assign(new Input(), { isConnected: true, tagName: 'INPUT', type: 'number', actual: '12', matches: () => false, closest: () => null, getAttribute: () => null, dispatchEvent: e => events.push(e.type) });
    assert.throws(() => domElement.call(el, 'set', 'abc'), /VALUE_REJECTED/); assert.equal(el.value, '12'); assert.deepEqual(events, []);
    assert.equal(domElement.call(el, 'set', '25'), '25'); assert.deepEqual(events, ['input', 'change']);
  } finally { Object.assign(globalThis, saved); }
});
await test('DOM outline heuristics label fields, omit hidden nodes, walk open shadow roots and flag frames', () => {
  const saved = { document: globalThis.document, location: globalThis.location, getComputedStyle: globalThis.getComputedStyle };
  const root = { activeElement: null, getElementById: () => null };
  const el = (tagName, text = '', attrs = {}, children = []) => ({ nodeType: 1, tagName, textContent: text, innerText: text,
    childNodes: [...(text ? [{ nodeType: 3, data: text }] : []), ...children],
    type: tagName === 'INPUT' ? 'text' : undefined, value: tagName === 'INPUT' ? '内容' : undefined,
    tabIndex: -1, getAttribute: name => attrs[name] ?? null, hasAttribute: name => name in attrs,
    getRootNode: () => root, getClientRects: () => [1], matches: () => false });
  const field = el('INPUT'); field.labels = [{ textContent: '姓名' }];
  const shadow = el('DIV'); shadow.shadowRoot = { childNodes: [el('BUTTON', '影子按钮')] };
  // A container keeps only the text no listed element inside it shows, and a
  // label's text stays with its control.
  const wrapped = el('INPUT'); wrapped.labels = [{ textContent: '城市' }];
  const label = el('LABEL', '城市', {}, [wrapped]); label.control = wrapped;
  const main = el('MAIN', '开头的说明', {}, [el('UL', '', {}, [el('LI', '', {}, [el('A', '链接一')]), el('LI', '纯文字')]), label,
    el('TABLE', '', {}, [el('TR', '', {}, [el('TD', '单元格')])])]);
  try {
    globalThis.location = { href: 'https://fixture.test' }; globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible' });
    globalThis.document = { title: '测试页', childNodes: [el('H1', '标题'), field, el('BUTTON', '隐藏', { 'aria-hidden': 'true' }), shadow, el('IFRAME'), main] };
    const outline = domOutline(); assert.deepEqual(outline.entries.map(e => [e.role, e.name]), [['heading', '标题'], ['textbox', '姓名'], ['button', '影子按钮'],
      ['main', '开头的说明'], ['list', ''], ['listitem', ''], ['link', '链接一'], ['listitem', '纯文字'], ['textbox', '城市'], ['table', ''], ['row', ''], ['cell', '单元格']]);
    assert.ok(outline.entries.every(e => !('own' in e)));
    assert.equal(outline.entries[1].value, '内容'); assert.equal(outline.iframes, 1); assert.equal(domOutline(1).truncated, true);
    const clipped = domOutline(10000, { maxEntries: 2 });
    assert.deepEqual(clipped.entries, outline.entries.slice(0, 2));
    assert.equal(clipped.iframes, 1);
    assert.equal(clipped.truncated, true);
    for (const [query, role, expected] of [['内容', 'textbox', '姓名'], ['开头', 'main', '开头的说明'], ['影子', 'button', '影子按钮']]) {
      const subset = domOutline(10000, { maxEntries: 1, query, role });
      assert.deepEqual(subset.entries, outline.entries.filter(item => item.name === expected));
      assert.equal(subset.truncated, false);
    }
    assert.equal(domOutline(10000, { query: '单元格', role: 'main' }).entries.length, 0);
    Object.defineProperty(field, 'value', { get() { throw new Error('unrelated field was read'); } });
    assert.equal(domOutline(10000, { query: '影子', role: 'button' }).entries.length, 1);
    assert.equal(domOutline(10000, { maxEntries: 1 }).entries.length, 1);
    const long = el('INPUT', '', { 'aria-label': 'N'.repeat(999) + '📐' });
    long.value = 'v'.repeat(998) + '🙂';
    globalThis.document.childNodes = [long];
    const [entry] = domOutline().entries;
    assert.equal(entry.name, 'N'.repeat(999));
    assert.equal(entry.value, long.value);
    let deep = el('BUTTON', 'Deep');
    for (let i = 0; i < 9000; i++) deep = el('DIV', '', {}, [deep]);
    globalThis.document.childNodes = [deep];
    assert.equal(domOutline().entries[0].name, 'Deep');
    assert.equal(domOutline(8000).truncated, true);
  } finally { Object.assign(globalThis, saved); }
});
await test('tab ids are short and the started Firefox is reported headless', async () => {
  const { tab } = fixture(); assert.match(tab.key, /^t[0-9a-f]{16}$/);
  const lane = new BidiBrowserLane({ env: {}, executable: { path: 'C:/fixture/firefox.exe', name: 'Firefox' } });
  const health = await lane.health();
  assert.equal(health.visible, false, 'Show the browser window does not apply to Firefox launched by MCP');
  assert.ok(health.limitations.some(text => text.includes('keyboard focus')));
});
await test('window annotation only associates owned Gecko PID and Mozilla class', async () => {
  const { lane } = fixture(); lane.owned = { child: { pid: 123 } };
  const result = await lane.annotateWindows({ windows: [{ processId: 123, className: 'MozillaWindowClass' }, { processId: 456, className: 'MozillaWindowClass' }, { processId: 123, className: 'OtherClass' }] });
  assert.equal(result.windows[0].browser, lane.key); assert.equal(result.windows[1].browser, undefined); assert.equal(result.windows[2].browser, undefined);
});
await test('configured BiDi listings filter by workspace before limiting tabs and clipping Unicode', async () => {
  const { lane, tab } = fixture();
  lane.refresh = async () => {};
  // The first tab is hidden. The other 41 tabs belong to this workspace.
  const visible = Array.from({ length: 41 }, (_, i) => lane.tabFor({ context: 'list-' + i,
    url: 'https://fixture.test/' + 'x'.repeat(240) }));
  visible[0].title = 'A'.repeat(118) + '🦊 end';
  Object.defineProperty(visible.at(-1), 'title', { get() { throw new Error('unlisted tab inspected'); } });
  const listing = await lane.annotateWindows({ windows: [] }, { filter: item => item !== tab });
  const [browser] = listing.browserLane.browsers;
  assert.equal(browser.tabs.length, 40);
  assert.equal(browser.moreTabs, 1);
  assert.equal(browser.tabs[0].id, visible[0].key);
  assert.equal(browser.tabs[0].title, 'A'.repeat(118) + '…');
  assert.equal(browser.tabs[0].url.length, 200);
  assert.ok(visible[0].url.length > 200);
  assert.doesNotThrow(() => encodeBrokerFrame(listing));
});
console.log(JSON.stringify({ offline: 'passed', tests: passed }));

if (!process.argv.includes('--live')) console.log('SKIP live Gecko: pass --live to execute real-browser checks');
else {
  const executable = await discoverGecko(process.env);
  if (!executable) console.log('SKIP live Gecko: no registered Firefox-family executable found');
  else {
    const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-bidi-live-'));
    // Show the browser window stays on (HEADLESS 0): the started Firefox must
    // still run headless instead of failing every call.
    const lane = new BidiBrowserLane({ executable, env: { ...process.env, WCU_BROWSER_HEADLESS: '0', WCU_BROWSER_PROFILE: root },
      trace: (kind, data) => {
        if (kind === 'restartAfterEarlyExit') console.warn('Gecko exited cleanly before connection. Starting a fresh disposable process once.');
        if (kind === 'restartAfterSubscriptionTimeout') console.warn('Gecko subscription timed out before any page operation. Restarting a disposable process once.');
        if (process.env.WCU_BIDI_TRACE) console.log(JSON.stringify({ kind, data }));
      } });
    try {
      const html = '<meta charset="utf-8"><title>BiDi Fixture</title><h1>测试标题</h1><label>关键词<input></label><button onclick="document.querySelector(\'p\').textContent=\'已点击\'">提交</button><p>未点击</p><label>记住<input type="checkbox"></label><select aria-label="城市"><option value="bj">北京</option><option value="sh">上海</option></select><div contenteditable="true" aria-label="编辑器">原文</div><button onclick="alert(\'你好\')">弹窗</button><ul><li><a href="#one">链接一</a></li><li>纯文字</li></ul><div style="height:2000px"></div>';
      const r = await lane.run('set_value', { elementId: 'new-tab', value: 'data:text/html;charset=utf-8,' + encodeURIComponent(html) });
      const tab = r.meta.opened.id, element = async query => (await lane.run('find', { browserTab: tab, query })).meta.results[0].id;
      assert.match(r.text, /heading "测试标题"/); assert.match(tab, /^t[0-9a-f]{16}$/);
      assert.match(r.text, /list ""/); assert.match(r.text, /link "链接一"/); assert.match(r.text, /listitem "纯文字"/);
      assert.equal((r.text.match(/链接一/g) ?? []).length, 1, 'A link text appears once, not again in its list and list item');
      assert.equal((r.text.match(/关键词/g) ?? []).length, 1, 'A label text appears once, as its field name');
      const field = await element('关键词');
      assert.equal((await lane.run('set_value', { elementId: field, value: '中文' })).meta.verifyValue, '中文');
      await lane.run('focus', { elementId: field }); await lane.run('keypress', { browserTab: tab, keys: ['ctrl', 'a'] });
      assert.equal((await lane.run('type_text', { browserTab: tab, text: '键盘中文' })).meta.verifyValue, '键盘中文');
      const submit = await element('提交');
      const [observed] = await Promise.all([
        lane.run('wait_for', { browserTab: tab, condition: 'text', query: '已点击', intervalMs: 100, timeoutMs: 3000 }),
        delay(100).then(() => lane.run('click', { elementId: submit })),
      ]);
      assert.equal(observed.meta.verification, 'observed');
      assert.equal((await lane.run('set_value', { elementId: await element('记住'), value: 'true' })).meta.verifyValue, 'checked');
      assert.equal((await lane.run('set_value', { elementId: await element('城市'), value: '上海' })).meta.verifyValue, '上海');
      assert.equal((await lane.run('set_value', { elementId: await element('编辑器'), value: '新文本' })).meta.verifyValue, '新文本');
      const original = (await lane.run('screenshot', { browserTab: tab, maxWidth: 0 })).screenshot;
      assert.ok(original.width > 320);
      for (const action of ['screenshot', 'snapshot']) {
        const { screenshot } = await lane.run(action, { browserTab: tab, maxWidth: 320, ...(action === 'snapshot' && { includeScreenshot: true }) });
        const png = decodeVisionPngBase64(screenshot.base64);
        assert.equal(png.width, 320);
        assert.equal(png.height, Math.round(original.height * 320 / original.width));
        assert.equal(screenshot.width, png.width);
        assert.equal(screenshot.height, png.height);
        assert.ok(windowPixels(png.bytes));
      }
      const full = (await lane.run('screenshot', { browserTab: tab, maxWidth: 0 })).screenshot;
      assert.deepEqual([full.width, full.height], [original.width, original.height]);
      const scroll = await lane.run('scroll', { browserTab: tab, deltaY: 300 }); assert.ok(scroll.meta.pageScroll.after[1] > 0);
      assert.equal((await lane.run('click', { elementId: await element('弹窗') })).meta.dialog.type, 'alert');
      await lane.run('keypress', { browserTab: tab, keys: ['Enter'] });
      const second = await lane.run('set_value', { elementId: 'new-tab', value: 'about:blank' });
      assert.notEqual(second.meta.opened.id, tab);
      await lane.run('set_value', { elementId: `${tab}:address`, value: 'about:blank' });
      await assert.rejects(lane.run('click', { elementId: field }), /STALE/);
      const large = '<!doctype html><title>Large</title><script>' +
        'for(let i=0;i<2000;i++){const b=document.createElement("button");b.textContent="Choice "+i;document.documentElement.append(b)}</script>';
      const wide = await lane.run('set_value', { elementId: `${tab}:address`, value: 'data:text/html,' + encodeURIComponent(large) });
      assert.equal(wide.meta.truncated, true);
      const last = await element('Choice 1999');
      const firstPage = await lane.run('tree', { browserTab: tab, maxNodes: 50 });
      assert.equal(firstPage.meta.lines, 50);
      assert.equal(firstPage.meta.truncated, true);
      assert.equal((await lane.run('wait_for', { browserTab: tab, condition: 'element', query: 'Choice 1999', controlType: 'button' })).meta.verification, 'observed');
      assert.equal(await element('Choice 1999'), last);
      assert.equal(lane.tabs.get(tab).ids.size, 501);
      await lane.run('close_window', { browserTab: second.meta.opened.id });
      await lane.run('close_window', { browserTab: tab }); console.log('PASS live Gecko core lane workflow');
    } finally { await lane.shutdown(); }
    // Emulate a caller-provided endpoint using another test-owned browser.
    // The lane must leave this browser alive and release only its own session.
    const owned = await launchGecko({ executable: executable.path, root, headless: true });
    const external = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: owned.endpoint } });
    const competing = new BidiBrowserLane({ env: { WCU_BROWSER_BIDI_URL: owned.endpoint } });
    let verify, client, serverFixture;
    try {
      const listing = await external.annotateWindows({ windows: [] });
      assert.equal(listing.browserLane.browsers[0].source, 'configured'); assert.equal(external.owned, undefined);
      const opened = await external.run('set_value', { elementId: 'new-tab', value: 'data:text/html,<h1>External fixture</h1>' });
      await assert.rejects(competing.ensure(), /Maximum number of active sessions/);
      assert.match((await external.run('tree', { browserTab: opened.meta.opened.id })).text, /External fixture/);
      await external.shutdown(); assert.equal(owned.exited, false);
      await competing.ensure();
      assert.ok([...competing.tabs.values()].some(t => /External%20fixture|External fixture/.test(t.url)));
      await competing.shutdown(); assert.equal(owned.exited, false);
      serverFixture = await browserFixture(process.env.WCU_TEST_DIRECT_ADAPTER === '0' ? 'auto' : 'off', {
        WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_BIDI_URL: owned.endpoint,
      });
      client = new McpTestClient(process.execPath, [path.join(import.meta.dirname, '../mcp/server.mjs')], { env: serverFixture.env });
      const call = async (name, args) => {
        const result = await client.call(name, args);
        assert.ok(!result.isError, JSON.stringify(result)); return result;
      };
      await client.init();
      const mcpPage = await call('set_value', { elementId: 'new-tab', value: 'data:text/html,<h1>MCP BiDi fixture</h1><label>Name<input></label>' });
      const mcpMeta = JSON.parse(mcpPage.content.find(c => c.type === 'text').text);
      assert.equal(mcpMeta.backend, 'bidi');
      const windows = await call('list_windows', {});
      const browser = JSON.parse(windows.content[0].text).browserLane.browsers.find(b => b.backend === 'bidi');
      assert.equal(browser.source, 'configured');
      assert.equal(Object.hasOwn(browser, 'processId'), false);
      assert.ok(browser.tabs.some(tab => tab.id === mcpMeta.opened.id));
      const found = await call('find', { browserTab: mcpMeta.opened.id, query: 'Name' });
      const field = JSON.parse(found.content.find(c => c.type === 'text').text).results[0].id;
      const set = await call('set_value', { elementId: field, value: 'MCP 中文' });
      assert.equal(JSON.parse(set.content.find(c => c.type === 'text').text).verifyValue, 'MCP 中文');
      const pageShot = await call('screenshot', { browserTab: mcpMeta.opened.id, maxWidth: 320 });
      const image = pageShot.content.find(c => c.type === 'image' && c.mimeType === 'image/png');
      const dimensions = decodeVisionPngBase64(image.data);
      const screenshot = JSON.parse(pageShot.content.find(c => c.type === 'text').text).screenshot;
      assert.equal(dimensions.width, 320);
      assert.equal(screenshot.width, dimensions.width);
      assert.equal(screenshot.height, dimensions.height);
      client.child.stdin.end();
      for (let i = 0; client.child.exitCode === null && i < 50; i++) await delay(100);
      assert.equal(client.child.exitCode, 0, client.stderr); assert.equal(owned.exited, false);
      await serverFixture.close();
      serverFixture = undefined;
      verify = await BidiConnection.open(owned.endpoint);
      await verify.send('session.new', { capabilities: {} });
      assert.ok((await verify.send('browsingContext.getTree')).contexts.length >= 2);
      await verify.send('browser.close'); console.log('PASS configured BiDi endpoint: existing tabs, busy-session isolation, browser survives shutdown and reconnect; real MCP list/read/write/screenshot and graceful exit');
    } finally {
      try {
        if (client?.child.exitCode === null) await client.closeAsync();
        await serverFixture?.close();
      } finally {
        await external.shutdown();
        await competing.shutdown();
        verify?.close();
        await owned.stop();
      }
    }
  }
}
