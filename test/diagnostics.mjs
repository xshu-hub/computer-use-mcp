// Problem reports: redaction, the call log, the text file, the two windows it
// opens, the route. No desktop input; the export runs on given facts in a
// temporary folder, and the windows are recorded, not opened.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ISSUE_URL, aggregateRecentDiagnostics, createDiagnosticsHandler, describeArgs, diagnosticsText, environmentSummary, exportDiagnostics,
  browserExtensionDiagnostics, installCallLog, makeRedactor, pluginLogLines, readInstallSpec, redactRecentDiagnostics, revealAndOpen, sanitizeBrowserExtensionDiagnostics, trustedRequest,
} from '../mcp/diagnostics.mjs';

assert.doesNotMatch(JSON.stringify(describeArgs({testCase:{values:{city:'private test input'}}})),/private test input/);

// Absolute paths, credential headers and direct identifiers are redacted.
const redact = makeRedactor({ user: 'Alice', host: 'DESK-42', secrets: ['approval-secret-123456'] });
assert.equal(redact('"C:\\Users\\Alice\\AppData\\x.log" "c:/users/alice/y" "C:\\Users\\ALICE~1\\Temp\\z"'), '"<path>" "<path>" "<path>"');
assert.equal(redact('ENOENT: D:\\Private projects\\name\\notes.txt\nRead \\'+ '\\server\\shared folder\\secret.txt'), 'ENOENT: <path>\nRead <path>');
assert.equal(redact('Cookie: sid=SAMPLE-1; session=SAMPLE-2\nSet-Cookie: key=SAMPLE-3; SameSite=Lax\nProxy-Authorization: Basic SAMPLE-4'), 'Cookie: <secret>\nSet-Cookie: <secret>\nProxy-Authorization: <secret>');
assert.deepEqual(JSON.parse(redact('{"Cookie":"sid=SAMPLE-1; session=SAMPLE-2","status":403}')), {Cookie:'<secret>',status:403});
const sensitiveLogs = [
  JSON.stringify({ headers: { 'Set-Cookie': ['sid=fixture-private-array', 'session=fixture-private-array2'] }, status: 403 }),
  JSON.stringify({ message: JSON.stringify({ Authorization: { value: 'fixture-private-nested' } }) }),
  JSON.stringify({ headers: [['Cookie', 'sid=fixture-private-pair'], ['Accept', 'text/plain']] }),
  JSON.stringify({ headers: [{ name: 'Proxy-Authorization', value: 'fixture-private-header-object' }] }),
  JSON.stringify({ password: ['fixture-private-multiline'] }, null, 2),
  'Authorization: Basic fold\r\n  fixture-private-header-folded',
  String.raw`wincu: {"message":"Read D:\u005cPrivate folder\u005cfixture-private-path.txt"}`,
  String.raw`wincu: {"message":"Read D:\/Private folder\/fixture-private-slash.txt"}`,
  JSON.stringify({ token: 'fixture-private-bare-token' }),
  JSON.stringify({ auth: { idToken: 'fixture-private-id-token', csrftoken: 'fixture-private-csrf' } }),
  'wincu: request failed for key sk-fixture-private-0123456789abcdef',
];
for (const line of sensitiveLogs) assert.doesNotMatch(redact(line), /fixture-private/);
// Counts and ordinary words that merely contain "token" or "sk-" stay readable.
assert.equal(redact('{"maxTokens":4096,"tokenCount":12} Unexpected token } task-abcdefghijklmnopqrstu'), '{"maxTokens":4096,"tokenCount":12} Unexpected token } task-abcdefghijklmnopqrstu');
assert.equal(redact('Alice on DESK-42; Malice and Alice2 stay'), '<user> on <computer>; Malice and Alice2 stay');
assert.equal(redact('token approval-secret-123456 end'), 'token <secret> end');
assert.equal(redact('https://example.test/private?q=123 alice@example.test Bearer abc.123 api_key="private data"'), '<url> <email> <secret> api_key=<secret>');
assert.equal(makeRedactor({ user: 'li', host: '' })('li liang'), 'li liang', 'Names shorter than three characters are left alone');

// A call's shape, never what it typed.
assert.deepEqual(describeArgs({ text: '我的密码是 hunter2', elementId: 'uia:rt:42', x: 10, submit: true, title: 'Secret chat' }),
  { text: '<13 chars>', elementId: 'uia:rt:42', x: 10, submit: true, title: '<11 chars>' });
assert.deepEqual(describeArgs('{"steps":[{"action":"type_text","arguments":{"text":"abc"}}],"browserTab":"t1a2b"}'),
  { steps: [{ action: 'type_text', arguments: { text: '<3 chars>' } }], browserTab: 't1a2b' });
assert.deepEqual(describeArgs({ keys: ['ctrl', 'v'] }), { keys: '<2 items>' });
assert.deepEqual(describeArgs({ unexpectedText: 'private', nested: { clipboardText: 'too' } }), { unexpectedText: '<7 chars>', nested: { clipboardText: '<3 chars>' } });

// The call log keeps desktop calls only, the last thirty, errors redacted.
const handlers = [];
const fakeCtx = { on: (name, handler) => { assert.equal(name, 'tools/execute'); handlers.push(handler); } };
const log = installCallLog(fakeCtx, { redact });
assert.equal(handlers.length, 1);
const execute = (name, args, result, error) => handlers[0]({ name, arguments: args }, async () => { if (error) throw error; return result; });
assert.deepEqual(await execute('bash', {}, { ok: 1 }), { ok: 1 });
assert.equal(log.list().length, 0, 'Other tools are not recorded');
await execute('mcp__cu-mcp__click', { elementId: 'uia:rt:1' }, { isError: true, content: [{ type: 'text', text: 'Error: denied at C:\\Users\\Alice\\file' }] });
await assert.rejects(execute('type_text', { text: 'hello' }, null, new Error('COMPUTER_USE_STOPPED by Alice')));
let [first, second] = log.list();
assert.deepEqual([first.tool, first.ok, first.error, first.args], ['click', false, 'Error: denied at <path>', { elementId: 'uia:rt:1' }]);
assert.deepEqual([second.tool, second.ok, second.error, second.args], ['type_text', false, 'COMPUTER_USE_STOPPED by <user>', { text: '<5 chars>' }]);
for (let i = 0; i < 31; i++) await execute('screenshot', {}, { content: [] });
assert.equal(log.list().length, 30, 'Only the last thirty calls stay');
assert.ok(log.list().every(call => call.tool === 'screenshot' && call.ok && Number.isFinite(call.ms)));

// The environment block at the top of the file.
const facts = {
  version: '0.1.0', installSpec: 'file:C:/Users/Alice/x.tgz', host: 'Fixture MCP client', mcpClient: '0.2.1-rc.2', node: '24.15.0', electron: '44.0.0',
  windows: { product: 'Windows 11 Pro', display: '25H2', build: '26200', ubr: 8655 }, powershell: '5.1.26100.8655', pwsh: false,
  screens: [{ primary: true, bounds: '2560x1440@0,0' }], systemDpi: 144, culture: 'zh-CN', uiCulture: 'zh-CN', hostLocale: 'zh-CN',
  browsers: { edge: '157.0.4341.60' }, defaultBrowser: 'MSEdgeHTM', compatLayer: 'RunAsInvoker',
  settings: { toolPreset: 'full', browserApp: 'default', browserVisible: true, browserSignIn: false, browserAttachUser: false, progressOverlayEnabled: true },
  selfTest: { ok: true, backend: { powershell: '5.1.26100.8655', uiAutomation: true }, inputDesktopAvailable: true },
};
const summary = environmentSummary(facts);
assert.match(summary, /服务 \/ MCP server:/);
assert.match(summary, /Windows 11 Pro 25H2 build 26200\.8655/);
assert.match(summary, /__COMPAT_LAYER: RunAsInvoker/);
assert.equal(ISSUE_URL, 'https://github.com/xshu-hub/computer-use-mcp/issues/new', 'The plain new-issue page');

const extension = sanitizeBrowserExtensionDiagnostics({
  lastHandshakeError: { reason: 'policy_unsupported' },
  hostStatusByBrowser: { edge: { state: 'waiting', reason: 'waiting_for_server', extra: 'private' } },
});
assert.deepEqual(extension.hostStatusByBrowser.edge, { state: 'waiting', reason: 'waiting_for_server' });
assert.match(diagnosticsText({ ...facts, extension }), /Update the browser extension and reload it/);

// The file is plain text: sections in order, one call per line, no Markdown.
const text = diagnosticsText(facts, { calls: [{ at: 't', tool: 'find', ms: 5, ok: false, error: 'a | b\nsecond line', args: { query: '<3 chars>' } }], logs: ['l1'] });
const headings = ['== 环境 / Environment ==', '== 设置 / Settings ==', '== 自检 / Self-test ==', '== 最近的电脑操控调用 / Recent computer-use calls (1) ==', '== 服务日志 / Server log lines (1) =='];
assert.deepEqual(headings.map(heading => text.indexOf(heading)).every((at, i, all) => at > 0 && (i === 0 || at > all[i - 1])), true, 'Every section, in order');
assert.ok(text.split('\n').includes('t  find  5 ms  error: a | b second line  {"query":"<3 chars>"}'), 'One call per line');
assert.ok(!/```|^#|^\|/m.test(text), 'No Markdown fences, headings or tables');

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-diagnostics-'));
try {
  const hostDir = path.join(root, 'extension-host');
  await mkdir(hostDir);
  const stateFile = path.join(root, 'browser-extension.json');
  const statusFile = path.join(hostDir, 'host-status-chrome.json');
  const at = '2020-01-01T00:00:00.000Z';
  const event = { at, state: 'connected', browser: 'chrome', pid: process.pid };
  const snapshot = { ownerPlatform: process.platform, ownerPid: process.pid, browsers: [{ app: 'chrome', product: 'private' }] };
  const inspect = () => browserExtensionDiagnostics({ hostDir, stateFile });
  await writeFile(statusFile, JSON.stringify({ ...event, extra: 'private' }));
  assert.equal(inspect().hostStatus.state, 'disconnected', 'Missing service snapshot is not a live connection');
  await writeFile(stateFile, JSON.stringify(snapshot));
  const live = inspect();
  assert.equal(live.connectionState, 'connected', 'Long-lived connections do not expire by age');
  assert.deepEqual(live.connectedBrowsers, [{ app: 'chrome' }]);
  assert.doesNotMatch(JSON.stringify(live), /private/);
  await writeFile(stateFile, JSON.stringify({ ...snapshot, browsers: [] }));
  const closed = inspect();
  assert.equal(closed.connectionState, 'disconnected');
  assert.equal(closed.hostStatus.state, 'disconnected');
  assert.equal(closed.hostStatusByBrowser.chrome.state, 'disconnected');
  assert.deepEqual(closed.lastHostEventByBrowser.chrome, event);
  await writeFile(stateFile, JSON.stringify({ ...snapshot, ownerPid: 0x7fffffff }));
  assert.deepEqual(inspect().connectedBrowsers, [], 'An exited service cannot report live browsers');
  await writeFile(statusFile, JSON.stringify({ ...event, state: 'waiting', reason: 'waiting_for_server' }));
  assert.equal(inspect().connectionState, 'disconnected', 'Expired waiting event is only history');
  await writeFile(statusFile, JSON.stringify({ ...event, at: new Date().toISOString(), state: 'waiting', reason: 'waiting_for_server' }));
  assert.equal(inspect().connectionState, 'waiting');
  await writeFile(stateFile, JSON.stringify(snapshot));
  assert.equal(inspect().hostStatus.state, 'connected', 'The current roster supersedes a stale waiting event');

  // The export writes one .txt file (BOM, CRLF) and redacts it as a whole.
  const out = path.join(root, 'Downloads');
  const env = { ...process.env, WCU_APPROVAL_SECRET: 'approval-secret-abcdef', __COMPAT_LAYER: 'RunAsInvoker' };
  const result = await exportDiagnostics({
    bridge: { state: 'reconnecting', configuredToolCount: 26, registeredToolCount: 0, lastError: JSON.stringify({ Authorization: ['fixture-private-bridge'] }), peerMismatches: [{ name: 'fixture-tools', expected: '0.2.2-rc.5', actual: '0.2.2-rc.3' }] },
    version: '0.1.0', settings: { ...facts.settings, indicatorText: 'WCU 正在控制电脑', unknownField: 'private' }, calls: log.list().slice(-2), host: facts.host, mcpClient: facts.mcpClient, hostLocale: 'zh-CN',
    installSpec: `file:${os.homedir()}\\x.tgz`, env, outDir: out, at: new Date(2026, 10, 18, 2, 3, 4),
    selfTest: { ok: true, backend: { powershell: '5.1', error: 'Read failed: D:\\Private project\\record.txt' } }, facts: { system: { windows: facts.windows, powershell: '5.1', screens: facts.screens, desktopVersions: ['2.0.18'] }, browsers: facts.browsers, logs: [`wcu.log: windows-computer-use ready at ${os.homedir()}\\a approval-secret-abcdef`, 'wincu: Cookie: first=fixture-private-a; second=fixture-private-b', ...sensitiveLogs] },
  });
  assert.equal(result.fileName, 'computer-use-mcp-diagnostics-20261118-020304.txt');
  assert.equal(path.dirname(result.file), out);
  const saved = await readFile(result.file, 'utf8');
  assert.equal(saved.charCodeAt(0), 0xfeff, 'A BOM, so Notepad reads the Chinese right');
  assert.ok(!/(?<!\r)\n/.test(saved), 'CRLF line ends only');
  assert.ok(!saved.includes(os.homedir()), 'No home path in the file');
  assert.ok(!saved.includes('approval-secret-abcdef'), 'No secret in the file');
  assert.ok(!/fixture-private|Private project|record\.txt/.test(saved), 'Secondary cookie values and paths are absent from the full TXT');
  assert.ok(saved.includes('"indicatorText": "<10 chars>"'), 'The banner text is kept as a length');
  assert.ok(saved.includes('__COMPAT_LAYER: RunAsInvoker'));
  assert.ok(saved.includes('Windows: Windows 11 Pro 25H2'));
  assert.ok(saved.includes('Fixture MCP client, MCP 0.2.1-rc.2'));
  assert.ok(saved.includes('0.1.0 (local)'));
  assert.match(saved, /Host MCP registration[\s\S]+"state": "reconnecting"[\s\S]+"registeredToolCount": 0[\s\S]+"fixture-tools"[\s\S]+Self-test/);
  assert.ok(!saved.includes('unknownField') && !saved.includes('x.tgz'));

  const concurrent = await Promise.all([1, 2].map(() => exportDiagnostics({
    outDir: out, at: new Date(2026, 10, 18, 2, 3, 4),
    facts: { system: {}, browsers: {}, logs: [] },
    saveAs: () => assert.fail('An existing file should not open Save As'),
  })));
  assert.deepEqual(concurrent.map(report => report.fileName).sort(), [
    'computer-use-mcp-diagnostics-20261118-020304-2.txt', 'computer-use-mcp-diagnostics-20261118-020304-3.txt',
  ]);
  assert.equal(await readFile(result.file, 'utf8'), saved);

  // Explorer selects the TXT. The browser launcher reports ShellExecute's
  // result rather than treating the helper process starting as success.
  const runs = [];
  const shown = await revealAndOpen(result, (command, args, options) => { runs.push([path.basename(command).toLowerCase(),args,options]); return true; });
  if (process.platform === 'win32') {
    assert.deepEqual(shown, { folderOpened: true, issueOpened: true });
    assert.equal(runs.length,2);
    assert.deepEqual(runs[0], ['explorer.exe', ['/select,', result.file], undefined]);
    assert.equal(runs[1][0], 'powershell.exe');
    assert.deepEqual(runs[1][1].slice(0,3), ['-NoProfile', '-NonInteractive', '-Command']);
    assert.ok(runs[1][1][3].includes(ISSUE_URL) && runs[1][1][3].includes('UseShellExecute=$true'));
    assert.deepEqual(runs[1][2], {waitForExit:true});
    assert.deepEqual(await revealAndOpen(result, cmd => !cmd.endsWith('explorer.exe')), { folderOpened: false, issueOpened: true });
    assert.deepEqual(await revealAndOpen(result, cmd => !cmd.endsWith('powershell.exe')), { folderOpened: true, issueOpened: false });
  } else assert.deepEqual([shown, runs], [{ folderOpened: false, issueOpened: false }, []]);

  // The profile that lists the plugin is found from pnpm's nested folder.
  const profile = path.join(root, 'profile'), nested = path.join(profile, 'node_modules', '.pnpm', '@xshu+computer-use-mcp@file+x', 'node_modules', '@xshu', 'computer-use-mcp');
  await mkdir(nested, { recursive: true });
  await writeFile(path.join(profile, 'package.json'), JSON.stringify({ dependencies: { '@xshu/computer-use-mcp': '0.1.0' } }));
  await writeFile(path.join(nested, 'package.json'), JSON.stringify({ name: '@xshu/computer-use-mcp' }));
  assert.equal(readInstallSpec(nested), '0.1.0');

  // Keep server log lines in chronological order. A line the client wrote to
  // both its main and its error log only once.
  const logs = path.join(root, 'logs');
  await mkdir(logs);
  await writeFile(path.join(logs, 'wcu-2026-11-18.error.log'), 'windows-computer-use MCP server 0.1.0 ready\n');
  await new Promise(resolve => setTimeout(resolve, 20));
  await writeFile(path.join(logs, 'wcu-2026-11-18.log'), 'other line\nwindows-computer-use MCP server 0.1.0 ready\nwincu: second\nanother\n');
  assert.deepEqual(pluginLogLines([logs]), ['logs/wcu-2026-11-18.error.log: windows-computer-use MCP server 0.1.0 ready', 'logs/wcu-2026-11-18.log: wincu: second']);

  // Settings in the file: no button tokens, and a tool list only for a custom preset.
  const second = await exportDiagnostics({ version: '0.1.0', settings: { toolPreset: 'full', enabledTools: ['click'], previewToken: 5, progressPreviewToken: 6 }, env, outDir: out, at: new Date(2026, 10, 18, 2, 3, 5), selfTest: { ok: true }, facts: { system: {}, browsers: {}, logs: [] } });
  const secondText = await readFile(second.file, 'utf8');
  assert.ok(!/Token|enabledTools/.test(secondText), 'Tokens and an unused tool list stay out');
  const custom = await exportDiagnostics({ version: '0.1.0', settings: { toolPreset: 'custom', enabledTools: ['click'] }, env, outDir: out, at: new Date(2026, 10, 18, 2, 3, 6), selfTest: { ok: true }, facts: { system: {}, browsers: {}, logs: [] } });
  assert.ok((await readFile(custom.file, 'utf8')).includes('"enabledTools"'), 'A custom tool list is kept');

  // A file where a directory should be makes automatic saving fail without
  // depending on the test runner's permissions or touching its Downloads.
  const rejectedFolder = path.join(root, 'blocked');
  const chosenFile = path.join(root, '用户选择.txt');
  await writeFile(rejectedFolder, 'unchanged');
  const fallbackOptions = { version: '0.1.0', hostLocale: 'zh-CN', outDir: rejectedFolder, facts: { system: {}, browsers: {}, logs: [] } };
  let shownSaveAs = 0;
  const savedAs = await exportDiagnostics({ ...fallbackOptions, saveAs: async ({ fileName, contents, hostLocale }) => {
    shownSaveAs++;
    assert.match(fileName, /^computer-use-mcp-diagnostics-.*\.txt$/);
    assert.equal(hostLocale, 'zh-CN');
    await writeFile(chosenFile, contents, 'utf8');
    return chosenFile;
  } });
  assert.deepEqual(savedAs, { file: chosenFile, fileName: '用户选择.txt' });
  assert.equal(shownSaveAs, 1);
  assert.equal(await readFile(rejectedFolder, 'utf8'), 'unchanged');
  assert.equal((await readFile(chosenFile, 'utf8')).charCodeAt(0), 0xfeff);
  assert.deepEqual(await exportDiagnostics({ ...fallbackOptions, saveAs: () => null }), { cancelled: true });
} finally {
  await rm(root, { recursive: true, force: true });
}

// The route answers only the local settings page.
const page = { host: '127.0.0.1:43120', origin: 'http://127.0.0.1:43120', 'x-wcu-request': '1', 'sec-fetch-site': 'same-origin' };
assert.equal(trustedRequest({ headers: page }), true);
assert.equal(trustedRequest({ headers: { ...page, 'x-wcu-request': undefined } }), false, 'Our header is required');
assert.equal(trustedRequest({ headers: { ...page, 'sec-fetch-site': 'cross-site' } }), false);
assert.equal(trustedRequest({ headers: { ...page, origin: 'https://evil.example' } }), false);
assert.equal(trustedRequest({ headers: { ...page, host: 'evil.example' } }), false, 'DNS rebinding');
assert.equal(trustedRequest({ headers: { 'x-wcu-request': '1' } }), true, 'A proxy that strips Host and Origin');
assert.equal(trustedRequest({ headers: { host:'LOCALHOST:80',origin:'http://localhost','x-wcu-request':'1' } }), true);
assert.equal(trustedRequest({ headers: { origin:'http://localhost','x-wcu-request':'1' } }), false);
assert.equal(trustedRequest({ headers: { ...page, 'x-forwarded-for': '203.0.113.10' } }), false, 'Rejects x-forwarded-for proxy header');
assert.equal(trustedRequest({ headers: { ...page, forwarded: 'for=203.0.113.10' } }), false, 'Rejects forwarded proxy header');
assert.equal(trustedRequest({ headers: { ...page, 'x-forwarded-host': 'evil.example' } }), false, 'Rejects x-forwarded-host');
assert.equal(trustedRequest({ headers: { ...page, 'x-real-ip': '203.0.113.10' } }), false, 'Rejects x-real-ip');
assert.equal(trustedRequest({ headers: { ...page, 'sec-fetch-site': 'same-site' } }), false, 'Rejects same-site');

// Standalone exportDiagnostics writes directly to exportPath without GUI or Downloads fallback.
const standaloneRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-diag-standalone-'));
try {
  const directPath = path.join(standaloneRoot, 'out', 'doctor-report.txt');
  const exported = await exportDiagnostics({
    standalone: true,
    exportPath: directPath,
    version: '0.1.0-standalone',
    settings: { desktopTarget: 'quiet', browserApp: 'edge', apiToken: 'sk-12345678901234567890' },
    configSummary: { desktopTarget: 'quiet', policy: { lockedSettings: [] } },
    extension: { installed: true },
    vision: { ready: false },
    calls: [{ at: '2026-12-01T00:00:00Z', tool: 'screenshot', ok: true, ms: 42 }],
    facts: { system: { platform: 'win32', windows: 'Windows 11' }, browsers: { edge: '132.0' }, logs: [] },
    host: 'computer-use-mcp',
  });
  assert.equal(exported.file, directPath);
  const content = await readFile(directPath, 'utf8');
  assert.ok(content.includes('computer-use-mcp 诊断信息 / diagnostics'), 'Standalone title');
  assert.ok(!content.includes('sk-12345678901234567890'), 'Redacts secret tokens in standalone report');
  assert.ok(content.includes('Browser extension'), 'Includes extension diagnostics');
} finally {
  await rm(standaloneRoot, { recursive: true, force: true });
}

const response = () => { const r = { status: 0, headers: {}, body: '' }; r.writeHead = (status, headers) => { r.status = status; r.headers = headers ?? {}; }; r.end = body => { r.body = body ?? ''; }; return r; };
let collected = 0, opened = [];
const handler = createDiagnosticsHandler({ collect: async () => { collected++; await new Promise(resolve => setTimeout(resolve, 30)); return { file: 'C:/x/wincu.txt', fileName: 'wincu.txt' }; }, open: result => { opened.push(result.fileName); return { folderOpened: true, issueOpened: true }; } });
let r = response(); await handler({ method: 'GET', headers: page }, r); assert.equal(r.status, 405);
r = response(); await handler({ method: 'POST', headers: { ...page, 'x-wcu-request': undefined } }, r); assert.equal(r.status, 403); assert.equal(collected, 0);
const [a, b] = [response(), response()];
await Promise.all([handler({ method: 'POST', headers: page }, a), handler({ method: 'POST', headers: page }, b)]);
assert.deepEqual([a.status, b.status].sort(), [200, 409], 'One export at a time');
const ok = JSON.parse([a, b].find(x => x.status === 200).body);
assert.deepEqual(ok, { ok: true, fileName: 'wincu.txt', filePath: 'C:/x/wincu.txt', folderOpened: true, issueOpened: true });
assert.deepEqual(opened, ['wincu.txt']);
const failing = createDiagnosticsHandler({ collect: async () => { throw new Error('disk full at C:\\Users\\Alice'); }, open: ({ file }) => { assert.equal(file, undefined); return { folderOpened: false, issueOpened: true }; } });
r = response(); await failing({ method: 'POST', headers: page }, r);
assert.equal(r.status, 500); assert.deepEqual(JSON.parse(r.body), { ok: false, folderOpened: false, issueOpened: true });
const cancelled = createDiagnosticsHandler({ collect: () => ({ cancelled: true }), open: () => assert.fail('Cancelling Save As must not open the browser') });
r = response(); await cancelled({ method: 'POST', headers: page }, r);
assert.equal(r.status, 200); assert.deepEqual(JSON.parse(r.body), { ok: false, cancelled: true });
const notWindows = createDiagnosticsHandler({ collect: async () => ({ fileName: 'f.txt' }), open: () => ({ folderOpened: false, issueOpened: false }) });
r = response(); await notWindows({ method: 'POST', headers: page }, r);
assert.equal(JSON.parse(r.body).issueOpened, false, 'The page can offer the issue link when the plugin could not open it');

// Multi-instance bounded redacted diagnostics.recent aggregation (M2 §5)
const mergedRecent = aggregateRecentDiagnostics([
  {
    instanceId: 'inst-b',
    calls: Array.from({ length: 40 }, (_, i) => ({
      tool: 'wait',
      completedAt: 1000 + i,
      durationMs: 3,
      outcome: 'ok',
    })),
    logs: Array.from({ length: 220 }, (_, i) => ({
      loggedAt: 2000 + i,
      line: `inst-b log ${i} Bearer leakToken1234567890`,
    })),
  },
  {
    instanceId: 'inst-a',
    calls: [
      { tool: 'health', completedAt: 1039, durationMs: 2, outcome: 'error', errorCode: 'WCU_ERR C:\\Users\\Alice\\x' },
    ],
    logs: [
      { loggedAt: 2219, line: 'inst-a tied timestamp alice@example.test' },
    ],
  },
  { instanceId: 'inst-c', ok: false, code: 'WCU_CONTROL_TIMEOUT', message: 'timed out reading C:\\Users\\Alice\\pipe' },
], { redact });
assert.equal(mergedRecent.calls.length, 30);
assert.equal(mergedRecent.logs.length, 200);
assert.equal(mergedRecent.failures.length, 1);
assert.equal(mergedRecent.failures[0].instanceId, 'inst-c');
assert.doesNotMatch(JSON.stringify(mergedRecent), /leakToken1234567890|Users\\Alice|alice@example\.test/);
// Deterministic code-unit tie-break: inst-a precedes inst-b on identical timestamp 1039 / 2219
assert.deepEqual(mergedRecent.calls.slice(-2).map(c => c.instanceId), ['inst-a', 'inst-b']);
assert.deepEqual(mergedRecent.logs.slice(-2).map(l => l.instanceId), ['inst-a', 'inst-b']);

// Second-pass redaction helper preserves bounds and redacts any raw secrets
const reRedacted = redactRecentDiagnostics({
  calls: [{ instanceId: 'inst-x', tool: 'wait', completedAt: 5000, durationMs: 4, outcome: 'error', errorCode: 'sk-1234567890abcdefghij' }],
  logs: [{ instanceId: 'inst-x', loggedAt: 5000, line: 'Bearer secondPassSecret9999' }],
  failures: [{ instanceId: 'inst-y', code: 'WCU_FAIL', message: 'C:\\Users\\Alice\\secret' }],
}, { redact });
assert.doesNotMatch(JSON.stringify(reRedacted), /sk-1234567890|secondPassSecret9999|Users\\Alice/);
const m2Text = diagnosticsText(facts, { calls: reRedacted.calls, logs: reRedacted.logs, recentFailures: reRedacted.failures });
assert.ok(m2Text.includes('[inst-x]'));
assert.ok(m2Text.includes('inst-y'));

console.log(JSON.stringify({ passed: true, redaction: true, callLog: true, textFile: true, windows: true, export: true, route: true, recentAggregation: true }));
